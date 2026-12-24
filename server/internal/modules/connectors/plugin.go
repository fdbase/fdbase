package connectors

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"time"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Typed Cordis capability tokens provided by mod-connectors.
var (
	CapService           = extruntime.NewToken[*Service]("mod.svc.connectors", "v2")
	CapProjectionReader  = extruntime.CapConnectorProjectionReader
	CapWritebackEnqueuer = extruntime.CapConnectorWritebackEnqueuer
)

// PluginConfig configures the self-contained vertical mod-connectors Cordis plugin.
type PluginConfig struct {
	ServiceConfig ServiceConfig
	SkipMigrate   bool
	// DisableSchedulers disables periodic background sweeps (handy in deterministic tests).
	DisableSchedulers bool
	SyncInterval      time.Duration
	WritebackInterval time.Duration
	// MountHTTP optionally binds HTTP routes onto the plugin Scope without importing huma/chi here.
	MountHTTP func(s *extruntime.Scope, svc *Service) error
}

// Plugin is the vertical Layer 3 Cordis plugin for Enterprise Data Connectors.
// All capabilities, schedulers, routes, and event publishers are Scope-bound and 100% LIFO-cleaned on unload.
type Plugin struct {
	cfg      PluginConfig
	manifest extsdk.ManifestV2

	mu  sync.RWMutex
	mod *Module
}

var _ extruntime.Plugin = (*Plugin)(nil)

// NewPlugin constructs a self-contained Cordis Plugin for mod-connectors.
func NewPlugin(cfg PluginConfig) *Plugin {
	return &Plugin{
		cfg:      cfg,
		manifest: ManifestV2(),
	}
}

func (p *Plugin) Manifest() extsdk.ManifestV2 { return p.manifest }

// Service returns the active connectors Service (nil when plugin is inactive/unloaded).
func (p *Plugin) Service() *Service {
	if p == nil {
		return nil
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	if p.mod == nil {
		return nil
	}
	return p.mod.Service()
}

// Apply activates mod-connectors inside Cordis Scope s with full LIFO resource reclamation.
func (p *Plugin) Apply(s *extruntime.Scope) error {
	ctx := context.Background()
	mod := NewModule(p.cfg.ServiceConfig)
	initCfg := map[string]any{}
	if p.cfg.SkipMigrate {
		initCfg["skip_migrate"] = true
	}
	if err := mod.Init(ctx, initCfg); err != nil {
		return err
	}
	if err := mod.Start(ctx); err != nil {
		return err
	}
	svc := mod.Service()
	svc.SetCordisEventPublisher(func(eCtx context.Context, evt *extsdk.DomainEvent) error {
		return s.PublishEvent(eCtx, evt)
	})

	p.mu.Lock()
	p.mod = mod
	p.mu.Unlock()

	s.Defer(func(dCtx context.Context) error {
		svc.SetCordisEventPublisher(nil)
		p.mu.Lock()
		p.mod = nil
		p.mu.Unlock()
		return mod.Stop(dCtx)
	})

	// Provide narrow L2 capability tokens for zero-import cross-brick consumption (e.g. modules/ontology).
	extruntime.Provide(s, CapService, svc)
	extruntime.Provide(s, CapProjectionReader, extsdk.ProjectionReader(svc))
	extruntime.Provide(s, CapWritebackEnqueuer, extsdk.WritebackEnqueuer(svc))

	s.MountRoute("/api/v1/ext/routes/"+ModuleSlug, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"plugin": ModuleSlug,
			"status": "active",
		})
	}))

	if p.cfg.ServiceConfig.JobPool != nil {
		svc.RegisterJobHandlers(p.cfg.ServiceConfig.JobPool)
	}

	if !p.cfg.DisableSchedulers {
		syncInterval := p.cfg.SyncInterval
		if syncInterval <= 0 {
			syncInterval = 30 * time.Second
		}
		s.RegisterScheduler(extruntime.ScheduledJobSpec{
			Name:        "connectors.sync_due",
			Interval:    syncInterval,
			TickTimeout: 60 * time.Second,
		}, func(tCtx context.Context) {
			if n, err := svc.SyncDueSources(tCtx, 10); err != nil {
				slog.Warn("connectors due sync sweep failed", "error", err)
			} else if n > 0 {
				slog.Info("connectors due sync sweep triggered", "count", n)
			}
		})

		wbInterval := p.cfg.WritebackInterval
		if wbInterval <= 0 {
			wbInterval = 10 * time.Second
		}
		s.RegisterScheduler(extruntime.ScheduledJobSpec{
			Name:        "connectors.writeback_outbox",
			Interval:    wbInterval,
			TickTimeout: 30 * time.Second,
		}, func(tCtx context.Context) {
			if n, err := svc.ProcessDueWritebacks(tCtx, 20); err != nil {
				slog.Warn("connectors writeback outbox sweep failed", "error", err)
			} else if n > 0 {
				slog.Info("connectors writeback outbox processed", "count", n)
			}
		})
	}

	if p.cfg.MountHTTP != nil {
		if err := p.cfg.MountHTTP(s, svc); err != nil {
			return err
		}
	}
	return nil
}
