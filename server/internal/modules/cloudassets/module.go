package cloudassets

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Compile-time assertions proving mod-cloud-assets implements FDBase Extension Architecture v1.0
// universal Extension and StorageExtension contracts.
var (
	_ extsdk.Extension        = (*Module)(nil)
	_ extsdk.StorageExtension = (*Module)(nil)
)

// Module is the official Tier B in-process FDBase extension wrapper for mod-cloud-assets.
type Module struct {
	pool          *pgxpool.Pool
	migrationPool *pgxpool.Pool
	service       *Service

	mu      sync.RWMutex
	started bool
}

// NewModule constructs the official mod-cloud-assets Extension instance for ext/registry.Registry.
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

// Service returns the underlying cloud assets service for HTTP route mounting.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest declares the canonical fdbase-extension.json v1.0 manifest for mod-cloud-assets.
// Manifest returns the authoritative v1 extension manifest for mod-cloud-assets.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-cloud-assets.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides, "cap.cloudassets")
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	caps := []string{"list_delta", "stat", "range_read", "resumable_write", "export_native"}
	storages := make([]extsdk.StorageContribution, 0, len(AllProviders))
	for _, provider := range AllProviders {
		storages = append(storages, extsdk.StorageContribution{
			Provider:      provider,
			Capabilities:  caps,
			SupportsDelta: true,
		})
	}

	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Cloud Asset Storage Layer",
			"zh-CN": "多后端云盘资产存储层",
		},
		Description: map[string]string{
			"en":    "Multi-backend virtual filesystem for Google Drive, Feishu Drive, OneDrive, SharePoint, S3, and WebDAV with local_only public-cloud enforcement, Vault-encrypted credentials, audited delta sync, and zero-silent-overwrite conflict copies.",
			"zh-CN": "统一挂载 Google Drive / 飞书云盘 / OneDrive / SharePoint / S3 / WebDAV 的虚拟文件系统层，内置 local_only 硬禁公有云、Vault 行级 AAD 凭据加密、增量同步审计与零静默覆盖冲突副本中心。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		ConfigSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"credentials": map[string]any{
					"type":     "string",
					"x-secret": true,
				},
				"webhook_secret": map[string]any{
					"type":     "string",
					"x-secret": true,
				},
			},
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation:   extsdk.IsolationModuleNamespace,
			MigrationsDir: "./migrations",
		},
		Contributes: extsdk.Contributes{
			Storages: storages,
		},
		Events: &extsdk.EventHooks{
			Emits: []string{
				EventStoreCreated,
				EventStoreSynced,
				EventConflictDetected,
				EventConflictResolved,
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

// Init runs idempotent module-namespaced PostgreSQL migrations for mod-cloud-assets.
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: cloudassets module is nil", ErrInvalidInput)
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
		return fmt.Errorf("%w: cloudassets module is nil", ErrInvalidInput)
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

// Health reports the live health status of mod-cloud-assets.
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

// List implements extsdk.StorageExtension by listing synced cloud asset entries matching prefix.
func (m *Module) List(ctx context.Context, prefix string) ([]extsdk.StorageEntry, error) {
	if m == nil || m.service == nil {
		return make([]extsdk.StorageEntry, 0), nil
	}
	return m.service.ListStorageEntries(ctx, prefix)
}

// Stat implements extsdk.StorageExtension by fetching metadata for an external cloud asset ID.
func (m *Module) Stat(ctx context.Context, externalID string) (*extsdk.StorageEntry, error) {
	if m == nil || m.service == nil {
		return nil, ErrNotFound
	}
	return m.service.StatStorageEntry(ctx, externalID)
}
