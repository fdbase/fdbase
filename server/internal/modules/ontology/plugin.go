package ontology

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5/pgxpool"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// PluginConfig configures the self-contained vertical L3 Ontology Cordis plugin.
type PluginConfig struct {
	Version            string
	Pool               *pgxpool.Pool
	DirectPool         *pgxpool.Pool
	EventBus           drivers.EventBus
	SkipMigrate        bool
	NativeTables       NativeTableBackend
	VFSAssets          VFSAssetBackend
	ExternalProjection ExternalProjectionBackend
	CollabLinks        CollabLinkBackend
	WireActions        WireActionExecutor
	WireObjects        WireObjectBackend
	Approvals          ApprovalBridge
	Audit              AuditBridge
	Spaces             SpaceResolver
	HABus              SchemaInvalidationBus

	// MountHTTP optionally binds HTTP route registrars onto the plugin Scope without
	// causing internal/modules/ontology to import huma/chi or internal/api/*.
	MountHTTP func(s *extruntime.Scope, svc *Service) error
}

// Plugin is the vertical self-contained L3 brick for FDBase Open Enterprise Ontology.
// Zero imports of sibling internal/modules/*; zero cross-module SQL.
type Plugin struct {
	cfg      PluginConfig
	manifest extsdk.ManifestV2

	mu  sync.RWMutex
	svc *Service
}

var _ extruntime.Plugin = (*Plugin)(nil)

// NewPlugin constructs the self-contained vertical L3 Ontology Cordis plugin.
func NewPlugin(cfg PluginConfig) *Plugin {
	ver := strings.TrimSpace(cfg.Version)
	if ver == "" {
		ver = "1.0.0"
	}
	return &Plugin{
		cfg: cfg,
		manifest: extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            ModuleID,
			Slug:          ModuleSlug,
			Version:       ver,
			Name: map[string]string{
				"en":    "Enterprise Ontology",
				"zh-CN": "企业数据本体",
			},
			Description: map[string]string{
				"en":    "Semantic Object/Link Graph, Dynamic OSP/PSP Security, Kinetic HITL ActionTypes, and Ontology-as-MCP.",
				"zh-CN": "统一语义对象与关系图谱、OSP/PSP 动态安全策略、HITL 行动引擎与动态 Ontology-as-MCP 工具。",
			},
			License: "Apache-2.0",
			Runtime: extsdk.RuntimeSpec{
				Tier:      extsdk.TierInProcess,
				Transport: extsdk.TransportBuiltin,
			},
			Provides: []string{"cap.ontology", "ontology"},
			Events: &extsdk.EventHooks{
				Emits: []string{
					EventOntologySchemaDeployed,
					EventOntologyActionExecuted,
					EventOntologyActionPending,
					EventOntologyActionRejected,
					EventConnectorWritebackReq,
				},
				Subscribes: []string{
					extsdk.EventApprovalDecided,
					extsdk.EventSpaceDeleted,
					extsdk.EventBaseFieldSchemaChanged,
				},
			},
		},
	}
}

// Manifest returns the authoritative v1 extension manifest for modules/ontology.
func Manifest() extsdk.Manifest {
	v2 := ManifestV2()
	return *v2.ToManifestV1()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for modules/ontology.
func ManifestV2() extsdk.ManifestV2 {
	return NewPlugin(PluginConfig{}).Manifest()
}

// Manifest returns this plugin instance's canonical ManifestV2.
func (p *Plugin) Manifest() extsdk.ManifestV2 { return p.manifest }

// Service returns the live *Service while active, or nil after LIFO disposal.
func (p *Plugin) Service() *Service {
	if p == nil {
		return nil
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.svc
}

// Apply activates modules/ontology inside its isolated Cordis Scope with strict LIFO disposal.
func (p *Plugin) Apply(s *extruntime.Scope) error {
	if s == nil {
		return fmt.Errorf("%w: nil scope", ErrInvalidInput)
	}
	directPool := p.cfg.DirectPool
	if directPool == nil {
		directPool = p.cfg.Pool
	}
	if !p.cfg.SkipMigrate && directPool != nil {
		if err := Migrate(s.Context(), directPool); err != nil {
			return fmt.Errorf("ontology migrate: %w", err)
		}
	}

	var resolvers *extruntime.ResolverRegistry
	if s.Container() != nil {
		resolvers = s.Container().Resolvers()
	}

	wireObjects := p.cfg.WireObjects
	if wireObjects == nil {
		if wb, ok := p.cfg.WireActions.(WireObjectBackend); ok {
			wireObjects = wb
		}
	}

	svc := NewService(ServiceConfig{
		Pool:               p.cfg.Pool,
		DirectPool:         directPool,
		EventBus:           p.cfg.EventBus,
		NativeTables:       p.cfg.NativeTables,
		VFSAssets:          p.cfg.VFSAssets,
		ExternalProjection: p.cfg.ExternalProjection,
		CollabLinks:        p.cfg.CollabLinks,
		WireActions:        p.cfg.WireActions,
		WireObjects:        wireObjects,
		Approvals:          p.cfg.Approvals,
		Audit:              p.cfg.Audit,
		Spaces:             p.cfg.Spaces,
		Resolvers:          resolvers,
	})
	if p.cfg.HABus != nil {
		unsubHA := svc.AttachHABroadcaster(p.cfg.HABus)
		s.Defer(func(context.Context) error {
			unsubHA()
			return nil
		})
	}
	svc.AttachPluginScope(s)

	p.mu.Lock()
	p.svc = svc
	p.mu.Unlock()
	s.Defer(func(context.Context) error {
		svc.disposeAllNamespaceTools()
		svc.AttachPluginScope(nil)
		p.mu.Lock()
		if p.svc == svc {
			p.svc = nil
		}
		p.mu.Unlock()
		return nil
	})

	// Reactive Cordis DI for optional backing source providers (zero sibling module imports).
	extruntime.Inject(s, CapNativeTableBackend, func(child *extruntime.Scope, b NativeTableBackend) error {
		svc.SetNativeTableBackend(b)
		child.Defer(func(context.Context) error { svc.SetNativeTableBackend(nil); return nil })
		return nil
	})
	extruntime.Inject(s, CapVFSAssetBackend, func(child *extruntime.Scope, b VFSAssetBackend) error {
		svc.SetVFSAssetBackend(b)
		child.Defer(func(context.Context) error { svc.SetVFSAssetBackend(nil); return nil })
		return nil
	})
	extruntime.Inject(s, CapExternalProjectionBackend, func(child *extruntime.Scope, b ExternalProjectionBackend) error {
		svc.SetExternalProjectionBackend(b)
		child.Defer(func(context.Context) error { svc.SetExternalProjectionBackend(nil); return nil })
		return nil
	})
	extruntime.Inject(s, CapCollabLinkBackend, func(child *extruntime.Scope, b CollabLinkBackend) error {
		svc.SetCollabLinkBackend(b)
		child.Defer(func(context.Context) error { svc.SetCollabLinkBackend(nil); return nil })
		return nil
	})
	extruntime.Inject(s, CapWireActionExecutor, func(child *extruntime.Scope, w WireActionExecutor) error {
		svc.SetWireActionExecutor(w)
		child.Defer(func(context.Context) error { svc.SetWireActionExecutor(nil); return nil })
		return nil
	})
	extruntime.Inject(s, CapWireObjectBackend, func(child *extruntime.Scope, b WireObjectBackend) error {
		svc.SetWireObjectBackend(b)
		child.Defer(func(context.Context) error { svc.SetWireObjectBackend(nil); return nil })
		return nil
	})

	// Register first-class Cordis contracts: Resolver, ApprovalHook, SpaceDeleteHook, Capability Token.
	s.RegisterResolver([]string{ModuleSlug, "ext:" + ModuleSlug}, svc)
	s.RegisterApprovalHook(svc)
	s.RegisterSpaceDeleteHook(svc)
	extruntime.Provide(s, CapService, svc)

	// Subscribe to L1 approval.decided on EventBus as a redundant, idempotent resume channel
	// (PG atomic status transition ensures double-delivery is a safe no-op).
	if p.cfg.EventBus != nil {
		if sub, subErr := p.cfg.EventBus.Subscribe(extsdk.EventApprovalDecided, func(evtCtx context.Context, evt drivers.Event) {
			var payload struct {
				ApprovalID string `json:"approval_id"`
				Kind       string `json:"kind"`
				SpaceID    string `json:"space_id"`
				Status     string `json:"status"`
				DecidedBy  string `json:"decided_by"`
			}
			if json.Unmarshal(evt.Data, &payload) != nil || !svc.HandlesApprovalKind(payload.Kind) {
				return
			}
			_ = svc.OnApprovalDecided(evtCtx, extsdk.ApprovalEvent{
				ApprovalID: payload.ApprovalID,
				Kind:       payload.Kind,
				SpaceID:    payload.SpaceID,
				SubjectURI: evt.SubjectURI,
				Status:     payload.Status,
				ActorID:    payload.DecidedBy,
			})
		}); subErr == nil && sub != nil {
			s.Defer(func(context.Context) error {
				sub.Unsubscribe()
				return nil
			})
		}
		if subSchema, subErr := p.cfg.EventBus.Subscribe(extsdk.EventBaseFieldSchemaChanged, func(evtCtx context.Context, evt drivers.Event) {
			_ = svc.HandleTableFieldSchemaChanged(evtCtx, evt)
		}); subErr == nil && subSchema != nil {
			s.Defer(func(context.Context) error {
				subSchema.Unsubscribe()
				return nil
			})
		}
	}

	// Mount plugin status probe route (unmounted automatically on Dispose).
	s.MountRoute("/api/v1/ext/routes/"+ModuleSlug, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{"plugin": ModuleSlug, "status": "active"})
	}))

	// Register AIP composite read-only L0 MCP tools (`ontology_graph_query`, `ontology_scenario_simulate`).
	svc.registerAIPCompositeTools(s)

	// Load any pre-existing active schemas and publish their Ontology-as-MCP tools.
	if err := svc.SyncAllActiveNamespaceTools(s.Context()); err != nil {
		return fmt.Errorf("ontology sync active MCP tools: %w", err)
	}

	if p.cfg.MountHTTP != nil {
		if err := p.cfg.MountHTTP(s, svc); err != nil {
			return err
		}
	}
	return nil
}
