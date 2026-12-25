package connectors

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var _ extsdk.Extension = (*Module)(nil)

// Module is the Tier B in-process FDBase extension wrapper for mod-connectors.
type Module struct {
	pool          *pgxpool.Pool
	migrationPool *pgxpool.Pool
	service       *Service

	mu      sync.RWMutex
	started bool
}

// NewModule constructs the official mod-connectors Extension instance.
func NewModule(cfg ServiceConfig) *Module {
	return &Module{
		pool:          cfg.Pool,
		migrationPool: cfg.DirectPool,
		service:       NewService(cfg),
	}
}

// SetMigrationPool configures the Direct() PostgreSQL pool used by Init() for DDL migrations.
func (m *Module) SetMigrationPool(directPool *pgxpool.Pool) {
	if m != nil {
		m.migrationPool = directPool
	}
}

// Service returns the underlying connectors service.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest returns the authoritative v1 extension manifest for mod-connectors.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-connectors.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides,
		"cap.connectors",
		"ext-connectors",
		"mod.connectors.projection_reader",
		"mod.connectors.writeback_enqueuer",
	)
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Enterprise Data Connectors",
			"zh-CN": "企业数据连接器",
		},
		Description: map[string]string{
			"en":    "Incremental materialized projection engine and HITL-gated writeback outbox for external Postgres, REST APIs, S3, WebDAV, and ext/wire v2 sidecars with L1 Vault secret encryption and netsec SSRF protection.",
			"zh-CN": "面向外部 PostgreSQL、REST API、S3、WebDAV 与 ext/wire v2 边车的增量物化投影与人工审批回写 Outbox 引擎，内置 L1 Vault 密钥加密与 netsec SSRF 防护。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		ConfigSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"secrets": map[string]any{
					"type":     "object",
					"x-secret": true,
				},
			},
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation:   extsdk.IsolationModuleNamespace,
			MigrationsDir: "./migrations",
		},
		Events: &extsdk.EventHooks{
			Emits: []string{
				EventProjectionSynced,
				EventWritebackCompleted,
				EventWritebackFailed,
				EventSyncPaused,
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

// Init runs idempotent module-namespaced PostgreSQL migrations for mod-connectors.
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: connectors module is nil", ErrInvalidInput)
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

// Start marks the module as started.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return fmt.Errorf("%w: connectors module is nil", ErrInvalidInput)
	}
	m.mu.Lock()
	m.started = true
	m.mu.Unlock()
	return nil
}

// Stop marks the module as stopped.
func (m *Module) Stop(_ context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	m.started = false
	m.mu.Unlock()
	return nil
}

// Health reports the live health status of mod-connectors.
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
