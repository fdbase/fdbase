package gitkb

import (
	"context"
	"fmt"
	"os/exec"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Compile-time assertions proving mod-git-kb implements FDBase Extension Architecture v1.0
// universal Extension, SourceExtension, and EventHandler contracts cleanly.
var (
	_ extsdk.Extension       = (*Module)(nil)
	_ extsdk.SourceExtension = (*Module)(nil)
	_ extsdk.EventHandler    = (*Module)(nil)
)

// Module is the official Tier B in-process FDBase extension wrapper for mod-git-kb.
type Module struct {
	pool          *pgxpool.Pool
	migrationPool *pgxpool.Pool
	bus           drivers.EventBus
	service       *Service

	mu      sync.RWMutex
	started bool
	subs    []drivers.Subscription
}

// NewModule constructs the official mod-git-kb Extension instance ready for ext/registry.Registry.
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

// Service returns the underlying Git knowledge base service for HTTP route mounting.
func (m *Module) Service() *Service {
	if m == nil {
		return nil
	}
	return m.service
}

// Manifest declares the canonical fdbase-extension.json v1.0 manifest for mod-git-kb.
// Manifest returns the authoritative v1 extension manifest for mod-git-kb.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-git-kb.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides, "cap.gitkb")
	return v2
}

func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Git Knowledge Base",
			"zh-CN": "Git 代码与 Issue 知识源",
		},
		Description: map[string]string{
			"en":    "Read-only bare Git mirrors via isolated system git CLI subprocesses, SSRF & pre-index secret scanning, symbol-aware code chunking via optional RAG index, and issue mirroring.",
			"zh-CN": "基于独立系统 git 子进程的只读裸镜像、SSRF 与索引前密钥扫描、语言符号感知代码分块（按需接入可选 RAG 索引）及 Issue 镜像。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		ConfigSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"quota_mb": map[string]any{
					"type":    "integer",
					"default": 512,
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
			Sources: []extsdk.SourceContribution{
				{
					Provider:            SourceProvider,
					Kinds:               []string{SourceKindCode, SourceKindIssue},
					SupportsIncremental: true,
				},
			},
			Tools: []extsdk.ToolContribution{
				{
					Protocol:         "cli",
					Path:             "git",
					DefaultRiskLevel: extsdk.RiskL0,
				},
			},
			UI: &extsdk.UIContributions{
				Panels: []extsdk.UIPanelContribution{
					{
						ID:         "code-viewer",
						URIPattern: "fdb://*/ext:git-kb/code/*",
						Entry:      "./dist/code-viewer.js",
						Title: map[string]string{
							"en":    "Code Viewer",
							"zh-CN": "代码预览",
						},
					},
				},
				Actions: []extsdk.UIActionContribution{
					{
						ID:     "assign-issue",
						Target: "fdb://*/ext:git-kb/issue/*",
						Label: map[string]string{
							"en":    "Assign to AI",
							"zh-CN": "交给 AI 处理",
						},
					},
				},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				extsdk.EventSpaceDeleted,
			},
			Emits: []string{
				extsdk.EventKBSourceIndexed,
				"ext.git-kb.repo.synced",
				"ext.git-kb.issue.updated",
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes: []string{
				"space:read",
				"kb:write_own_provider",
				"approval:create",
			},
			EgressDomains: []string{
				"github.com",
				"gitlab.com",
				"gitee.com",
			},
		},
	}
}

// Init applies idempotent isolated module migrations (git_repositories, git_sync_runs, git_issues).
func (m *Module) Init(ctx context.Context, cfg map[string]any) error {
	if m == nil {
		return fmt.Errorf("%w: git-kb module is nil", ErrInvalidInput)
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

// Start subscribes to domain events (e.g. space.deleted) on EventBus.
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return fmt.Errorf("%w: git-kb module is nil", ErrInvalidInput)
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
				return fmt.Errorf("gitkb: subscribe event %q: %w", pattern, err)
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

// Health reports PostgreSQL connectivity and system git CLI availability.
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

	gitBin := "git"
	if m.service != nil && m.service.git != nil {
		gitBin = m.service.git.gitBin()
	}
	gitPath, lookErr := exec.LookPath(gitBin)
	if lookErr != nil {
		return extsdk.HealthStatus{
			Healthy:   false,
			State:     "degraded",
			Message:   fmt.Sprintf("system git CLI not found: %v", lookErr),
			CheckedAt: now,
		}
	}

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

	m.mu.RLock()
	started := m.started
	m.mu.RUnlock()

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
			"git_bin":         gitPath,
			"isolation":       string(extsdk.IsolationModuleNamespace),
		},
	}
}

// Sync implements extsdk.SourceExtension, triggering incremental sync across all bound
// repositories in the requested space.
func (m *Module) Sync(ctx context.Context, req extsdk.SourceSyncRequest) (*extsdk.SourceSyncResult, error) {
	if m == nil || m.service == nil {
		return nil, fmt.Errorf("%w: git-kb service not initialized", ErrInvalidInput)
	}

	repos, err := m.service.ListRepositoriesBySpaceSlug(ctx, req.SpaceSlug)
	if err != nil {
		return nil, err
	}

	docs := make([]extsdk.SourceDocument, 0, len(repos))
	var lastCursor string
	for _, repo := range repos {
		if repo.Status == RepoStatusPaused {
			continue
		}
		run, syncErr := m.service.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Trigger: TriggerPoll})
		if syncErr != nil {
			return nil, syncErr
		}
		lastCursor = run.AfterSHA
		uri := fmt.Sprintf("fdb://%s/%s/%s/%s@%s", repo.SpaceSlug, SourceProvider, SourceKindCode, repo.ID, run.Ref)
		docs = append(docs, extsdk.SourceDocument{
			SourceURI: uri,
			Provider:  SourceProvider,
			Kind:      SourceKindCode,
			Rev:       run.AfterSHA,
			Title:     repo.Name,
			Chunks:    []extsdk.SourceChunk{},
			AnchorMeta: map[string]any{
				"repo_id":        repo.ID,
				"repo_slug":      repo.Slug,
				"ref":            run.Ref,
				"commit":         run.AfterSHA,
				"files_indexed":  run.Stats.FilesIndexed,
				"chunks_written": run.Stats.ChunksWritten,
			},
			UpdatedAt: time.Now().UTC(),
		})
	}

	return &extsdk.SourceSyncResult{
		Documents:  docs,
		NextCursor: lastCursor,
		HasMore:    false,
	}, nil
}

// OnEvent implements extsdk.EventHandler for CloudEvents v1.0 delivery.
func (m *Module) OnEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if m == nil || m.service == nil {
		return nil
	}
	return m.service.HandleDomainEvent(ctx, evt)
}
