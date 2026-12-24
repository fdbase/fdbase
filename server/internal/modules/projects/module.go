package projects

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Compile-time assertions proving mod-projects satisfies the FDBase Extension Architecture v1.0
// universal Extension and EventHandler contracts with zero private microkernel backdoors.
var (
	_ extsdk.Extension    = (*Module)(nil)
	_ extsdk.EventHandler = (*Module)(nil)
)

// Module is the official Tier B in-process FDBase extension wrapper for mod-projects.
type Module struct {
	pool          *pgxpool.Pool
	migrationPool *pgxpool.Pool
	bus           drivers.EventBus
	service       *Service

	mu      sync.RWMutex
	started bool
	subs    []drivers.Subscription
}

// SetMigrationPool configures the Direct() PostgreSQL pool used by Init() for DDL migrations.
func (m *Module) SetMigrationPool(directPool *pgxpool.Pool) {
	if m != nil {
		m.migrationPool = directPool
	}
}

// NewModule constructs the official mod-projects Extension instance.
// It can be registered directly into internal/ext/registry.Registry.
func NewModule(pool *pgxpool.Pool, bus drivers.EventBus) *Module {
	return &Module{
		pool:    pool,
		bus:     bus,
		service: NewService(pool, bus),
	}
}

// Service returns the underlying project context & memory governance service for HTTP mounting.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest declares the canonical fdbase-extension.json v1.0 manifest for mod-projects.
// Manifest returns the authoritative v1 extension manifest for mod-projects.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-projects.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides, "cap.projects")
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Project Context Hub",
			"zh-CN": "项目上下文中心",
		},
		Description: map[string]string{
			"en":    "First-class project context boundaries with space_grants ∩ project_members ACL, loosely-coupled fdb:// links, 7-section deterministic Context Pack IR, and propose-approve-supersede memory governance with automatic stale marking.",
			"zh-CN": "项目一等上下文边界：私有项目交集权限、松耦合 fdb:// 资源挂载、7 段可复现 Context Pack IR 装配器，以及 propose→Diff→approve→supersede 记忆治理与源变更自动标 stale。",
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
			App: &extsdk.AppContribution{
				BasePath: "/api/v1/projects",
			},
			UI: &extsdk.UIContributions{
				Nav: []extsdk.UINavContribution{
					{
						ID:   "projects",
						Path: "/projects",
						Label: map[string]string{
							"en":    "Projects",
							"zh-CN": "项目空间",
						},
						Icon:  "folder-kanban",
						Order: 30,
					},
				},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				extsdk.EventVFSFileUpserted,
				extsdk.EventKBSourceIndexed,
				"vfs.file.moved",
				extsdk.EventVFSFileDeleted,
				"vfs.entry.deleted",
				"vfs.entry.moved",
			},
			Emits: []string{
				"ext.projects.project.created",
				"ext.projects.memory.proposed",
				"ext.projects.memory.approved",
				"ext.projects.memory.archived",
				"ext.projects.memory.stale",
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes: []string{
				"space:read",
				"kb:read",
			},
		},
	}
}

// Init runs idempotent module-namespaced PostgreSQL migrations for mod-projects.
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: projects module is nil", ErrInvalidInput)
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

// Start subscribes to vfs.file.upserted and kb.source.indexed on drivers.EventBus
// and forwards them to Module.OnEvent so referencing project memories auto-mark stale.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return fmt.Errorf("%w: projects module is nil", ErrInvalidInput)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.started {
		return nil
	}

	if m.bus != nil {
		patterns := m.Manifest().Events.Subscribes
		subs := make([]drivers.Subscription, 0, len(patterns))
		for _, pattern := range patterns {
			sub, err := m.bus.Subscribe(pattern, func(ctx context.Context, evt drivers.Event) {
				t := evt.Time
				domainEvt := &extsdk.DomainEvent{
					SpecVersion:     evt.SpecVersion,
					ID:              evt.ID,
					Type:            evt.Type,
					Source:          evt.Source,
					DataContentType: "application/json",
					OrgID:           evt.OrgID,
					SpaceID:         evt.SpaceID,
					SubjectURI:      evt.SubjectURI,
					Subject:         evt.SubjectURI,
					OccurredAt:      evt.Time,
					Time:            &t,
					Data:            evt.Data,
				}
				_ = m.OnEvent(ctx, domainEvt)
			})
			if err != nil {
				for _, existing := range subs {
					existing.Unsubscribe()
				}
				return fmt.Errorf("projects: subscribe event %q: %w", pattern, err)
			}
			subs = append(subs, sub)
		}
		m.subs = subs
	}

	m.started = true
	return nil
}

// Stop unsubscribes all EventBus listeners cleanly.
func (m *Module) Stop(_ context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	subs := m.subs
	m.subs = nil
	m.started = false
	m.mu.Unlock()

	for _, sub := range subs {
		sub.Unsubscribe()
	}
	return nil
}

// Health reports the live health status of mod-projects for ext/registry health probing.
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

// OnEvent implements extsdk.EventHandler for CloudEvents v1.0 delivery.
func (m *Module) OnEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if m == nil || m.service == nil {
		return nil
	}
	return m.service.HandleDomainEvent(ctx, evt)
}
