package workflows

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	defaultAsyncEventTimeout    = 5 * time.Minute
	defaultMaxAsyncEventWorkers = 16
)

// Compile-time assertions proving mod-workflows satisfies the FDBase Extension Architecture v1.0
// universal Extension and EventHandler contracts with zero private microkernel backdoors.
var (
	_ extsdk.Extension    = (*Module)(nil)
	_ extsdk.EventHandler = (*Module)(nil)
)

// Module is the official Tier B in-process FDBase extension wrapper for mod-workflows.
type Module struct {
	pool            *pgxpool.Pool
	migrationPool   *pgxpool.Pool
	bus             drivers.EventBus
	service         *Service
	eventTimeout    time.Duration
	maxAsyncWorkers int

	mu          sync.RWMutex
	started     bool
	subs        []drivers.Subscription
	asyncWG     sync.WaitGroup
	eventSem    chan struct{}
	eventSemMux sync.Mutex
}

// SetMigrationPool configures the Direct() PostgreSQL pool used by Init() for DDL migrations.
func (m *Module) SetMigrationPool(directPool *pgxpool.Pool) {
	if m != nil {
		m.migrationPool = directPool
	}
}

// NewModule constructs the official mod-workflows Extension instance.
// It can be registered directly into internal/ext/registry.Registry.
func NewModule(pool *pgxpool.Pool, executor ActionExecutor, bus drivers.EventBus) *Module {
	return &Module{
		pool:            pool,
		bus:             bus,
		service:         NewService(pool, executor, bus),
		eventTimeout:    defaultAsyncEventTimeout,
		maxAsyncWorkers: defaultMaxAsyncEventWorkers,
		eventSem:        make(chan struct{}, defaultMaxAsyncEventWorkers),
	}
}

func (m *Module) getEventSem() chan struct{} {
	m.eventSemMux.Lock()
	defer m.eventSemMux.Unlock()
	if m.eventSem == nil {
		limit := m.maxAsyncWorkers
		if limit <= 0 {
			limit = defaultMaxAsyncEventWorkers
		}
		m.eventSem = make(chan struct{}, limit)
	}
	return m.eventSem
}

// Service returns the underlying workflow & holiday engine for HTTP route mounting.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest declares the canonical fdbase-extension.json v1.0 manifest for mod-workflows.
// Manifest returns the authoritative v1 extension manifest for mod-workflows.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-workflows.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides, "cap.workflows")
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Workflows & Global Holidays",
			"zh-CN": "自动化规则流与多国节假日",
		},
		Description: map[string]string{
			"en":    "Space service-principal sequential workflows, global multi-country holiday calendars with CN makeup workdays, 3 anti-storm guardrails, and 0-RAM HITL approval gates.",
			"zh-CN": "空间服务主体顺序规则流、含中国调休补班与组织覆盖的全球多国节假日引擎、3 道防炸群护栏及 0 内存人工审批挂起唤醒。",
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
				BasePath: "/api/v1/workflows",
			},
			UI: &extsdk.UIContributions{
				Nav: []extsdk.UINavContribution{
					{
						ID:   "workflows",
						Path: "/workflows",
						Label: map[string]string{
							"en":    "Workflows",
							"zh-CN": "自动化流程",
						},
						Icon:  "workflow",
						Order: 50,
					},
				},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				extsdk.EventVFSFileUpserted,
				"vfs.entry.moved",
				extsdk.EventBaseRecordUpserted,
				extsdk.EventKBSourceIndexed,
				extsdk.EventKBDocDraftCreated,
				extsdk.EventKBDocReviewRequested,
				extsdk.EventKBDocPublished,
				extsdk.EventKBDocDeprecated,
				extsdk.EventKBDocACLChanged,
				extsdk.EventKBDocReviewDue,
				extsdk.EventKBDocReviewOverdue,
				extsdk.EventKBGapDetected,
				extsdk.EventAgentRunFinished,
				extsdk.EventApprovalDecided,
				"ext.meetings.ingested",
				"ext.meetings.enhanced",
				"ext.meetings.action_item.updated",
			},
			Emits: []string{
				"ext.workflows.run.started",
				"ext.workflows.run.waiting_approval",
				"ext.workflows.run.completed",
				"ext.workflows.run.failed",
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes: []string{
				"space:read",
				"approval:create",
				"table:write",
			},
		},
	}
}

// Init runs idempotent module-namespaced PostgreSQL migrations and seeds 2026-2027 holiday calendars.
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: workflows module is nil", ErrInvalidInput)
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

// Start bridges subscribed CloudEvents on drivers.EventBus (including approval.decided)
// to Module.OnEvent so suspended approval_gate runs wake up automatically.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return fmt.Errorf("%w: workflows module is nil", ErrInvalidInput)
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
			sub, err := m.bus.Subscribe(pattern, func(evtCtx context.Context, evt drivers.Event) {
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
				m.dispatchEventAsync(evtCtx, domainEvt)
			})
			if err != nil {
				for _, existing := range subs {
					existing.Unsubscribe()
				}
				return fmt.Errorf("workflows: subscribe event %q: %w", pattern, err)
			}
			subs = append(subs, sub)
		}
		m.subs = subs
	}

	m.started = true
	return nil
}

func (m *Module) dispatchEventAsync(evtCtx context.Context, domainEvt *extsdk.DomainEvent) {
	if m == nil || domainEvt == nil {
		return
	}
	baseCtx := context.Background()
	if evtCtx != nil {
		baseCtx = context.WithoutCancel(evtCtx)
	}
	timeout := m.eventTimeout
	if timeout <= 0 {
		timeout = defaultAsyncEventTimeout
	}
	sem := m.getEventSem()
	m.asyncWG.Add(1)
	go func() {
		defer m.asyncWG.Done()
		runCtx, cancel := context.WithTimeout(baseCtx, timeout)
		defer cancel()

		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		case <-runCtx.Done():
			slog.Warn("workflows: async domain event timed out waiting for worker slot",
				"event_type", domainEvt.Type, "event_id", domainEvt.ID, "error", runCtx.Err())
			return
		}

		defer func() {
			if r := recover(); r != nil {
				slog.Error("workflows: panic in async domain event handler",
					"event_type", domainEvt.Type, "event_id", domainEvt.ID, "panic", r)
			}
		}()
		if err := m.OnEvent(runCtx, domainEvt); err != nil {
			slog.Warn("workflows: async domain event handler failed",
				"event_type", domainEvt.Type, "event_id", domainEvt.ID, "error", err)
		}
	}()
}

// Stop unsubscribes all EventBus listeners cleanly and waits for in-flight async event handlers.
func (m *Module) Stop(ctx context.Context) error {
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

	done := make(chan struct{})
	go func() {
		m.asyncWG.Wait()
		close(done)
	}()
	if ctx == nil {
		<-done
		return nil
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Health reports the live health status of mod-workflows for ext/registry health probing.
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
