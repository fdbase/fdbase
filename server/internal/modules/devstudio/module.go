package devstudio

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Compile-time assertions proving mod-dev-studio satisfies FDBase Extension Architecture v1.0
// universal Extension and EventHandler contracts cleanly.
var (
	_ extsdk.Extension    = (*Module)(nil)
	_ extsdk.EventHandler = (*Module)(nil)
)

// Module is the official Tier B in-process FDBase extension wrapper for mod-dev-studio.
type Module struct {
	pool          *pgxpool.Pool
	migrationPool *pgxpool.Pool
	bus           drivers.EventBus
	service       *Service

	mu      sync.RWMutex
	started bool
}

// NewModule constructs the official mod-dev-studio Extension instance ready for ext/registry.Registry.
func NewModule(cfg ServiceConfig) (*Module, error) {
	svc, err := NewService(cfg)
	if err != nil {
		return nil, err
	}
	return &Module{
		pool:          cfg.Pool,
		migrationPool: cfg.DirectPool,
		bus:           cfg.EventBus,
		service:       svc,
	}, nil
}

// SetMigrationPool configures the Direct() PostgreSQL pool used by Init() for DDL migrations.
func (m *Module) SetMigrationPool(directPool *pgxpool.Pool) {
	if m != nil {
		m.migrationPool = directPool
	}
}

// Service returns the underlying Dev Studio service for HTTP mounting.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest declares the canonical fdbase-extension.json v1.0 manifest for mod-dev-studio.
// Manifest returns the authoritative v1 extension manifest for mod-dev-studio.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-dev-studio.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides, "cap.devstudio")
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Dev Studio & Ecosystem Host",
			"zh-CN": "全栈开发平台与生态宿主",
		},
		Description: map[string]string{
			"en":    "Self-hosted full-stack L1/L2/L3 application host with Tone Blocks IR validation, least-privilege PG17 role isolation (fdbase_app_<slug>), immutable releases & 1-second rollback, vetted AI skills, MCP connectors, read-only ERP SQL guard, declarative SQPKG suites, and heterogeneous compute node scheduling.",
			"zh-CN": "自托管全栈 L1/L2/L3 应用宿主：Tone Blocks IR 校验、独立最小权限 PG17 角色隔离（fdbase_app_<slug>）、不可变发布与 1 秒回滚、SKILL.md 安检、MCP 连接器、只读 ERP 查询护栏、纯声明式 SQPKG 行业套件及异构算力节点心跳调度。",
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
				BasePath: "/api/v1/apps",
				SSOMode:  "hmac_header",
				HostBridges: []string{
					"ssoHmac",
					"brandThemeSync",
					"aiGatewayScope",
					"spaceBridge",
					"hitlApprovals",
				},
			},
			Tools: []extsdk.ToolContribution{
				{
					Protocol:         "mcp_streamable_http",
					Path:             "/api/v1/mcp-servers",
					DefaultRiskLevel: extsdk.RiskL0,
				},
			},
			UI: &extsdk.UIContributions{
				Nav: []extsdk.UINavContribution{
					{
						ID:   "dev-studio",
						Path: "/dev-studio",
						Label: map[string]string{
							"en":    "Dev Studio",
							"zh-CN": "开发平台",
						},
						Icon:  "blocks",
						Order: 70,
					},
				},
				Blocks: []extsdk.UIBlockContribution{
					{
						ID:   "tone-blocks-ir",
						Kind: "ToneBlocksIR",
					},
				},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				extsdk.EventApprovalDecided,
			},
			Emits: []string{
				"ext.dev-studio.app.registered",
				"ext.dev-studio.app.published",
				"ext.dev-studio.app.rolled_back",
				"ext.dev-studio.skill.installed",
				"ext.dev-studio.compute_node.reaped",
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes: []string{
				"space:read",
				"app:manage",
				"approval:create",
			},
		},
	}
}

// Init runs idempotent module-namespaced PostgreSQL migrations for mod-dev-studio.
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: devstudio module is nil", ErrInvalidInput)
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

// Start marks mod-dev-studio active.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return fmt.Errorf("%w: devstudio module is nil", ErrInvalidInput)
	}
	m.mu.Lock()
	m.started = true
	m.mu.Unlock()
	return nil
}

// Stop marks mod-dev-studio stopped cleanly.
func (m *Module) Stop(_ context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	m.started = false
	m.mu.Unlock()
	return nil
}

// Health reports the live health status of mod-dev-studio for ext/registry health probing.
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
func (m *Module) OnEvent(_ context.Context, _ *extsdk.DomainEvent) error {
	return nil
}
