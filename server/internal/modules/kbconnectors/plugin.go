package kbconnectors

import (
	"context"
	"embed"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	// ModuleSlug is the canonical extension slug and migration namespace key for ext-kb-connectors.
	ModuleSlug = "kb-connectors"
	// ModuleID is the globally unique extension ID for ext-kb-connectors.
	ModuleID = "fdbase.kb-connectors"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// EmbeddedMigrations returns the sorted list of embedded SQL migration filenames for ext-kb-connectors.
func EmbeddedMigrations() []string {
	files, _ := storage.ListEmbeddedSQLFiles(migrationsFS, "migrations")
	return files
}

// Migrate idempotently applies ext-kb-connectors SQL migrations tracked in `module_schema_migrations`.
func Migrate(ctx context.Context, directPool *pgxpool.Pool) error {
	return storage.ApplyModuleMigrations(ctx, directPool, ModuleSlug, migrationsFS, "migrations")
}

// Compile-time assertions proving ext-kb-connectors implements universal extension & search/resolver contracts.
var (
	_ extsdk.Extension        = (*Module)(nil)
	_ extsdk.SearchProvider   = (*MirrorSearchProvider)(nil)
	_ extsdk.ResourceResolver = (*MirrorResourceResolver)(nil)
)

// Module is the official Layer 3 Tier B in-process coordinator for cap.kb.connector/v1 external connectors.
type Module struct {
	pool          *pgxpool.Pool
	migrationPool *pgxpool.Pool
	service       *Service

	mu      sync.RWMutex
	started bool
}

// NewModule constructs the ext-kb-connectors coordinator Module.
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

// Service returns the underlying KB connector coordinator service.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest returns the authoritative v1 extension manifest for ext-kb-connectors.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for ext-kb-connectors.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = []string{"cap.kb.connectors"}
	v2.UISlots = []extsdk.UISlotContribution{
		{
			ID:           "spaces.kb-connectors",
			PluginSlug:   ModuleSlug,
			Slot:         extsdk.UISlotSpaceRightPanel,
			Title:        map[string]string{"en": "External KB Connectors", "zh-CN": "外部知识库连接器"},
			Icon:         "plug-zap",
			Order:        30,
			RequiredRole: extsdk.RoleMember,
		},
	}
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Enterprise KB Connector Coordinator",
			"zh-CN": "企业外部知识库连接器协调器",
		},
		Description: map[string]string{
			"en":    "Coordinates ext/wire v2 cap.kb.connector/v1 sidecar connectors (Feishu Docs, Notion, Confluence) with incremental cursors, BlobStore mirroring, Vault x-secret encryption, SSRF egress guards, and external ACL intersection.",
			"zh-CN": "基于 ext/wire v2 cap.kb.connector/v1 协议协调飞书文档、Notion、Confluence 等企业知识库连接器，提供增量游标同步、BlobStore 镜像、Vault 凭据托管、SSRF 出网防护与外部文档级 ACL 交集投影。",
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
			},
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation:   extsdk.IsolationModuleNamespace,
			MigrationsDir: "./migrations",
		},
		Contributes: extsdk.Contributes{
			Sources: []extsdk.SourceContribution{
				{
					Provider:            "ext:" + ModuleSlug,
					Kinds:               []string{"doc"},
					SupportsIncremental: true,
				},
			},
		},
		Events: &extsdk.EventHooks{
			Emits: []string{
				extsdk.EventResourceUpserted,
				extsdk.EventResourceDeleted,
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

// Init runs idempotent module-namespaced PostgreSQL migrations for ext-kb-connectors.
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: kbconnectors module is nil", ErrInvalidInput)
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
		return fmt.Errorf("%w: kbconnectors module is nil", ErrInvalidInput)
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

// Health reports the live health status of ext-kb-connectors.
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

// MirrorSearchProvider implements extsdk.SearchProvider over mirrored kb_connector_documents
// with mandatory `allowed_principals && $caller_principals` ACL isolation.
type MirrorSearchProvider struct {
	Service *Service
}

func (p *MirrorSearchProvider) SearchProviderName() string {
	return "ext:" + ModuleSlug
}

func (p *MirrorSearchProvider) Search(ctx context.Context, principal extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Service == nil {
		return &extsdk.SearchResponse{Hits: []extsdk.SearchHit{}}, nil
	}
	return p.Service.SearchMirroredDocuments(ctx, principal, q)
}

// MirrorResourceResolver implements extsdk.ResourceResolver for `fdb://<space>/ext:<slug>/doc/<id>`
// documents tracked in kb_connector_documents with mandatory caller ACL filtering.
type MirrorResourceResolver struct {
	Service *Service
}

func (r *MirrorResourceResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Kind == "doc" && strings.HasPrefix(strings.ToLower(strings.TrimSpace(uri.Provider)), "ext:ext-conn-")
}

func (r *MirrorResourceResolver) ResolveResource(ctx context.Context, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.Service == nil {
		return nil, ErrNotFound
	}
	return r.Service.ResolveMirroredDocument(ctx, principal, uri)
}
