package calendar

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Compile-time assertions proving mod-calendar implements FDBase Extension Architecture contracts.
var (
	_ extsdk.Extension    = (*Module)(nil)
	_ extsdk.EventHandler = (*Module)(nil)
)

// Module is the official Tier B optional in-process FDBase extension wrapper for mod-calendar.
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

// NewModule constructs the official mod-calendar Extension instance.
func NewModule(pool *pgxpool.Pool, bus drivers.EventBus, opts ...ServiceOption) *Module {
	return &Module{
		pool:    pool,
		bus:     bus,
		service: NewService(pool, bus, opts...),
	}
}

// Service returns the underlying calendar service for HTTP route mounting and providers.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest returns the authoritative v1 extension manifest for mod-calendar.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-calendar.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.SchemaVersion = extsdk.SchemaVersionV2
	v2.Provides = []string{
		"cap.calendar",
		"fdb.search.provider",
		"fdb.resource.resolver",
		"fdb.tool.provider",
	}
	v2.DeclaredScopes = []string{
		"calendar:read",
		"calendar:write",
		"space:read",
		"space:write",
	}
	v2.UISlots = []extsdk.UISlotContribution{
		{
			ID:           "calendar-nav",
			PluginSlug:   ModuleSlug,
			Slot:         "nav.workspace",
			Title:        map[string]string{"en": "Calendar", "zh-CN": "日历"},
			Icon:         "calendar",
			Path:         "/calendar",
			Order:        46,
			RequiredRole: extsdk.RoleMember,
			Props: map[string]any{
				"nav_key": "calendar",
			},
		},
		{
			ID:           "calendar-view",
			PluginSlug:   ModuleSlug,
			Slot:         "view.route",
			Title:        map[string]string{"en": "Calendar", "zh-CN": "日历"},
			Path:         "/calendar",
			URIPattern:   "fdb://*/ext:calendar/*/*",
			Order:        46,
			RequiredRole: extsdk.RoleMember,
			Props: map[string]any{
				"nav_key": "calendar",
			},
		},
		{
			ID:           "calendar-commands",
			PluginSlug:   ModuleSlug,
			Slot:         "command.provider",
			Title:        map[string]string{"en": "Calendar Commands", "zh-CN": "日历快捷指令"},
			RequiredRole: extsdk.RoleMember,
		},
		{
			ID:           "calendar-hub-context",
			PluginSlug:   ModuleSlug,
			Slot:         "hub.contextProvider",
			Title:        map[string]string{"en": "Upcoming Schedule", "zh-CN": "近期日程上下文"},
			RequiredRole: extsdk.RoleMember,
		},
	}
	return v2
}

// Manifest returns the v1.0 manifest for mod-calendar.
func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Workspace Calendar",
			"zh-CN": "空间日历与排期中心",
		},
		Description: map[string]string{
			"en":    "Optional Tier B calendar brick: PG17 recurrence expansion, DST-safe wall-clock scheduling, FreeBusy & deterministic slot finding, RFC 5545 .ics import/export, fdb:// linking, CloudEvents reminders, and HITL-guarded Agent tools.",
			"zh-CN": "可选 Tier B 日历模块：标准 PG17 重复日程展开、夏令时安全排期、忙闲查询与确定性空档计算、RFC 5545 .ics 导入导出、fdb:// 关联、CloudEvents 会前提醒与 HITL 审批护栏工具。",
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
				BasePath: "/api/v1/calendar",
			},
			UI: &extsdk.UIContributions{
				Nav: []extsdk.UINavContribution{
					{
						ID:   "calendar",
						Path: "/calendar",
						Label: map[string]string{
							"en":    "Calendar",
							"zh-CN": "日历",
						},
						Icon:  "calendar",
						Order: 46,
					},
				},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				extsdk.EventSpaceDeleted,
			},
			Emits: []string{
				EventCreated,
				EventUpdated,
				EventDeleted,
				EventUpcoming,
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

// Init runs idempotent module-namespaced PostgreSQL migrations unless skip_migrate is set.
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: calendar module is nil", ErrInvalidInput)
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

// Start subscribes to declared CloudEvents on drivers.EventBus.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return fmt.Errorf("%w: calendar module is nil", ErrInvalidInput)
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
				_ = m.OnEvent(ctx, &extsdk.DomainEvent{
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
				})
			})
			if err != nil {
				for _, existing := range subs {
					existing.Unsubscribe()
				}
				return fmt.Errorf("calendar: subscribe event %q: %w", pattern, err)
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

// Health reports the live health status of mod-calendar.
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
			"module_slug":     ModuleSlug,
			"source_provider": SourceProvider,
			"isolation":       string(extsdk.IsolationModuleNamespace),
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
