package collab

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Compile-time assertion proving mod-collab implements the FDBase Extension Architecture v1.0 contract.
var _ extsdk.Extension = (*Module)(nil)

// Module is the official Tier B in-process FDBase extension wrapper for mod-collab.
type Module struct {
	pool          *pgxpool.Pool
	migrationPool *pgxpool.Pool
	bus           drivers.EventBus
	service       *Service

	mu          sync.RWMutex
	started     bool
	moveSub     drivers.Subscription
	upsertedSub drivers.Subscription
}

// SetMigrationPool configures the Direct() PostgreSQL pool used by Init() for DDL migrations.
func (m *Module) SetMigrationPool(directPool *pgxpool.Pool) {
	if m != nil {
		m.migrationPool = directPool
	}
}

// NewModule constructs the official mod-collab Extension instance for ext/registry.Registry.
func NewModule(pool *pgxpool.Pool, bus drivers.EventBus) *Module {
	return &Module{
		pool:    pool,
		bus:     bus,
		service: NewService(pool, bus),
	}
}

// Service returns the underlying collaboration service for HTTP route mounting.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest declares the canonical fdbase-extension.json v1.0 manifest for mod-collab.
// Manifest returns the authoritative v1 extension manifest for mod-collab.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-collab.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides, "cap.collab")
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Collaboration & Knowledge Graph",
			"zh-CN": "双向反链、评论与首页小组件",
		},
		Description: map[string]string{
			"en":    "Universal fdb:// URI bidirectional backlinks and lightweight graph, anchored @mention comments with CloudEvents, and customizable home dashboard widgets.",
			"zh-CN": "基于全局 fdb:// URI 的双向反链与轻量知识图谱、锚点 @同事 协同评论及首页自定义小组件。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation:   extsdk.IsolationModuleNamespace,
			MigrationsDir: "./migrations",
		},
		Contributes: extsdk.Contributes{
			UI: &extsdk.UIContributions{
				Panels: []extsdk.UIPanelContribution{
					{
						ID:         "collab-drawer",
						URIPattern: "fdb://*/*/*/*",
						Entry:      "./dist/collab-drawer.js",
						Title: map[string]string{
							"en":    "Backlinks & Comments",
							"zh-CN": "双向反链与评论",
						},
					},
				},
				Widgets: []extsdk.UIWidgetContribution{
					{
						ID:    "home-dashboard-widgets",
						Entry: "./dist/home-widgets.js",
						Title: map[string]string{
							"en":    "Custom Home Widgets",
							"zh-CN": "自定义首页小组件",
						},
						DefaultWidth:  6,
						DefaultHeight: 4,
					},
				},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				"vfs.entry.moved",
				"vfs.file.upserted",
			},
			Emits: []string{
				EventBacklinkCreated,
				EventCommentCreated,
				EventCommentResolved,
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes: []string{
				"space:read",
				"space:write",
			},
		},
	}
}

// Init runs idempotent module-namespaced PostgreSQL migrations for mod-collab.
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: collab module is nil", ErrInvalidInput)
	}
	if skip, _ := cfg["skip_migrate"].(bool); skip {
		return nil
	}
	migPool := m.migrationPool
	if migPool == nil {
		if p, ok := cfg["direct_pool"].(*pgxpool.Pool); ok && p != nil {
			migPool = p
		}
	}
	if migPool == nil {
		migPool = m.pool
	}
	if migPool != nil {
		if err := Migrate(ctx, migPool); err != nil {
			return err
		}
	}
	return nil
}

// Start marks the module as started and subscribes to vfs.entry.moved so path-based
// backlinks and comments stay consistent across file/folder renames and moves.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return fmt.Errorf("%w: collab module is nil", ErrInvalidInput)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.bus != nil && m.moveSub == nil {
		sub, err := m.bus.Subscribe("vfs.entry.moved", func(eCtx context.Context, evt drivers.Event) {
			if m.service == nil {
				return
			}
			if hErr := m.service.HandleVFSEntryMoved(eCtx, evt); hErr != nil {
				slog.Warn("collab: rewrite moved VFS URIs failed", "error", hErr)
			}
		})
		if err != nil {
			return fmt.Errorf("collab: subscribe vfs.entry.moved: %w", err)
		}
		m.moveSub = sub
	}
	if m.bus != nil && m.upsertedSub == nil {
		sub, err := m.bus.Subscribe("vfs.file.upserted", func(eCtx context.Context, evt drivers.Event) {
			if m.service == nil {
				return
			}
			if hErr := m.service.HandleVFSFileUpserted(eCtx, evt); hErr != nil {
				slog.Warn("collab: sync auto-backlinks from vfs.file.upserted failed", "error", hErr)
			}
		})
		if err != nil {
			if m.moveSub != nil {
				m.moveSub.Unsubscribe()
				m.moveSub = nil
			}
			return fmt.Errorf("collab: subscribe vfs.file.upserted: %w", err)
		}
		m.upsertedSub = sub
	}
	m.started = true
	return nil
}

// Stop marks the module as stopped and unsubscribes from the event bus.
func (m *Module) Stop(_ context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	if m.moveSub != nil {
		m.moveSub.Unsubscribe()
		m.moveSub = nil
	}
	if m.upsertedSub != nil {
		m.upsertedSub.Unsubscribe()
		m.upsertedSub = nil
	}
	m.started = false
	m.mu.Unlock()
	return nil
}

// Health reports the live health status of mod-collab.
func (m *Module) Health(ctx context.Context) extsdk.HealthStatus {
	now := time.Now().UTC()
	if m == nil {
		return extsdk.HealthStatus{
			Healthy:   false,
			State:     "unhealthy",
			Message:   "module is nil",
			CheckedAt: now,
		}
	}

	m.mu.RLock()
	started := m.started
	m.mu.RUnlock()

	if m.pool != nil {
		if err := m.pool.Ping(ctx); err != nil {
			return extsdk.HealthStatus{
				Healthy:   false,
				State:     "unhealthy",
				Message:   fmt.Sprintf("postgres ping failed: %v", err),
				CheckedAt: now,
			}
		}
	}

	state := "ready"
	if !started {
		state = "stopped"
	}
	return extsdk.HealthStatus{
		Healthy:   true,
		State:     state,
		CheckedAt: now,
		Details: map[string]string{
			"module_slug": ModuleSlug,
			"isolation":   string(extsdk.IsolationModuleNamespace),
		},
	}
}
