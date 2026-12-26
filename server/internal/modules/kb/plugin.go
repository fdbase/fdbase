package kb

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	extcontracts "github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Typed Cordis capability tokens provided and consumed by ext-vfs (`internal/modules/kb`).
var (
	CapVFSService        = extruntime.NewToken[*VFSService]("mod.svc.vfs", "v2")
	CapSearchService     = extruntime.NewToken[*SearchService]("mod.svc.kb_search", "v2")
	CapVFSRefineryBridge = extruntime.NewToken[extcontracts.VFSRefineryBridge]("mod.svc.vfs_refinery_bridge", "v2")
	CapProjectVFSBridge  = extruntime.NewToken[extcontracts.ProjectVFSBridge]("mod.svc.project_vfs_bridge", "v2")
	CapCloudFileWriter   = extruntime.NewToken[extcontracts.CloudFileWriter]("mod.svc.cloud_file_writer", "v2")
	CapCloudAssetFetcher = extruntime.CapCloudAssetFetcher
	CapChunkIndex        = extruntime.NewToken[extcontracts.ChunkIndexStore]("mod.svc.chunk_index", "v2")
	CapQueryEmbedder     = extruntime.NewToken[extcontracts.QueryEmbedder]("mod.svc.query_embedder", "v2")
	CapRefineryTrigger   = extruntime.NewToken[extcontracts.RefineryTrigger]("mod.svc.refinery_trigger", "v2")
	CapMarkdownExtractor      = extruntime.NewToken[extcontracts.MarkdownExtractor](extcontracts.TokenIDMarkdownExtractor, extcontracts.LivingKBTokenVersion)
	CapTableWashWriter        = extruntime.NewToken[extcontracts.TableWashWriter](extcontracts.TokenIDTableWashWriter, extcontracts.LivingKBTokenVersion)
	CapWashLLMRunner          = extruntime.NewToken[extcontracts.WashLLMRunner](extcontracts.TokenIDWashLLMRunner, extcontracts.LivingKBTokenVersion)
	CapConnectorDocReader     = extruntime.NewToken[extcontracts.ConnectorDocReader](extcontracts.TokenIDConnectorDocReader, extcontracts.LivingKBTokenVersion)
	CapExternalBlobRefChecker = extruntime.NewToken[ExternalBlobRefChecker]("mod.hook.external_blob_ref_checker", "v2")
)

// PluginConfig configures the self-contained vertical ext-vfs (`kb`) Cordis plugin.
type PluginConfig struct {
	// Slug overrides the plugin slug (defaults to ModuleSlug "kb").
	Slug string
	// Version sets the reported manifest version (defaults to "1.0.0").
	Version string

	DataDir    string
	Pool       *pgxpool.Pool
	DirectPool *pgxpool.Pool
	Store      storage.Store
	BlobStore  drivers.BlobStore
	EventBus   drivers.EventBus
	Admission  *memory.Admission
	Approvals  *approvals.Service
	Auth       *coreauth.Service
	JobPool    *platformjobs.WorkerPool
	Now        func() time.Time

	// Optional L2 bridges for Wash-on-Ingest (also reactively injected via Cordis Tokens).
	MarkdownExtractor  extcontracts.MarkdownExtractor
	TableWashWriter    extcontracts.TableWashWriter
	WashLLMRunner      extcontracts.WashLLMRunner
	ConnectorDocReader extcontracts.ConnectorDocReader

	// SkipMigrate skips running embedded SQL migrations during Apply (e.g. when the host already migrated).
	SkipMigrate bool

	// Optional pre-constructed service instances; when nil, Apply creates and LIFO-manages them.
	VFS    *VFSService
	Search *SearchService

	// Optional static query embedder (also reactively injected from CapQueryEmbedder when ext-refinery mounts).
	Embedder extcontracts.QueryEmbedder

	// Optional dashboard metric collector registrars (e.g. DualLedgerService, ApprovalsService).
	// Each callback returns an unsubscribe function invoked automatically on Scope LIFO disposal.
	MetricRegistrars []func(extcontracts.DashboardMetricCollector) func()

	// DisableDefaultSearchProvider / DisableDefaultResolver allow host composition roots
	// to supply custom search/resolver adapters while keeping all other vertical slice bindings.
	DisableDefaultSearchProvider bool
	DisableDefaultResolver       bool

	// MountHTTP optionally binds HTTP route registrars (e.g. internal/api/kb.Handler) onto the plugin Scope
	// without causing internal/modules/kb to import huma/chi or internal/api/*.
	MountHTTP func(s *extruntime.Scope, vfs *VFSService, search *SearchService) error
}

// Plugin is the golden self-contained vertical Layer 3 brick for ext-vfs (`internal/modules/kb`),
// encapsulating migrations, VFS/Search services, neutral SPI tokens (VFSRefineryBridge & CloudFileWriter),
// reactive RAG/Embedder injection, SpaceInUseGuard & SpaceDeleteHook, SearchProvider, ResourceResolver,
// Agent/MCP tools, background upload/trash cleanup schedulers, dynamic HTTP probe routes, and UI slots.
type Plugin struct {
	cfg      PluginConfig
	manifest extsdk.ManifestV2

	mu     sync.RWMutex
	vfs    *VFSService
	search *SearchService
}

var _ extruntime.Plugin = (*Plugin)(nil)

// NewPlugin constructs the self-contained vertical ext-vfs Cordis plugin.
func NewPlugin(cfg PluginConfig) *Plugin {
	slug := strings.TrimSpace(cfg.Slug)
	if slug == "" {
		slug = ModuleSlug
	}
	ver := strings.TrimSpace(cfg.Version)
	if ver == "" {
		ver = "1.0.0"
	}
	return &Plugin{
		cfg: cfg,
		manifest: extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase." + slug,
			Slug:          slug,
			Version:       ver,
			Name: map[string]string{
				"en":    "Knowledge Base & VFS",
				"zh-CN": "知识库与文件空间",
			},
			Description: map[string]string{
				"en":    "Pure file storage, directory tree, chunked uploads, versions, trash, and native FTS search.",
				"zh-CN": "纯文件空间、目录树、分片断点上传、版本历史、回收站与原生全文检索。",
			},
			License: "Apache-2.0",
			Runtime: extsdk.RuntimeSpec{
				Tier:      extsdk.TierInProcess,
				Transport: extsdk.TransportBuiltin,
			},
			Provides: []string{"cap.kb", "cap.vfs", "ext-vfs"},
		},
	}
}

// ManifestV2 returns the authoritative Cordis v2 manifest for ext-vfs (`kb`).
func ManifestV2() extsdk.ManifestV2 {
	return NewPlugin(PluginConfig{}).Manifest()
}

// Manifest returns the canonical v2 manifest for ext-vfs.
func (p *Plugin) Manifest() extsdk.ManifestV2 { return p.manifest }

// VFS returns the active *VFSService bound by this plugin (or nil if not yet activated / disposed).
func (p *Plugin) VFS() *VFSService {
	if p == nil {
		return nil
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.vfs
}

// Search returns the active *SearchService bound by this plugin (or nil if not yet activated / disposed).
func (p *Plugin) Search() *SearchService {
	if p == nil {
		return nil
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.search
}

// Apply activates ext-vfs inside the Cordis plugin Scope with strict LIFO disposal of all side effects.
func (p *Plugin) Apply(s *extruntime.Scope) error {
	if s == nil {
		return fmt.Errorf("%w: nil scope", ErrInvalidInput)
	}
	ctx := s.Context()
	if ctx == nil {
		ctx = context.Background()
	}

	directPool := p.cfg.DirectPool
	if directPool == nil {
		directPool = p.cfg.Pool
	}
	if !p.cfg.SkipMigrate && directPool != nil {
		if err := Migrate(ctx, directPool); err != nil {
			return fmt.Errorf("kb plugin migrate: %w", err)
		}
	}

	vfsSvc := p.cfg.VFS
	ownedVFS := false
	if vfsSvc == nil && strings.TrimSpace(p.cfg.DataDir) != "" {
		created, err := NewVFSService(VFSConfig{
			DataDir:           p.cfg.DataDir,
			Pool:              p.cfg.Pool,
			EventBus:          p.cfg.EventBus,
			Admission:         p.cfg.Admission,
			BlobStore:         p.cfg.BlobStore,
			Approvals:         p.cfg.Approvals,
			Auth:              p.cfg.Auth,
			JobPool:           p.cfg.JobPool,
			MarkdownExtractor:  p.cfg.MarkdownExtractor,
			TableWashWriter:    p.cfg.TableWashWriter,
			WashLLMRunner:      p.cfg.WashLLMRunner,
			ConnectorDocReader: p.cfg.ConnectorDocReader,
			Now:               p.cfg.Now,
		})
		if err != nil {
			return fmt.Errorf("kb plugin init VFSService: %w", err)
		}
		vfsSvc = created
		ownedVFS = true
	} else if vfsSvc != nil {
		if p.cfg.Approvals != nil {
			vfsSvc.SetApprovals(p.cfg.Approvals)
		}
		if p.cfg.Auth != nil {
			vfsSvc.SetAuth(p.cfg.Auth)
		}
		if p.cfg.JobPool != nil {
			vfsSvc.SetJobPool(p.cfg.JobPool)
		}
		if p.cfg.MarkdownExtractor != nil {
			vfsSvc.SetMarkdownExtractor(p.cfg.MarkdownExtractor)
		}
		if p.cfg.TableWashWriter != nil {
			vfsSvc.SetTableWashWriter(p.cfg.TableWashWriter)
		}
		if p.cfg.WashLLMRunner != nil {
			vfsSvc.SetWashLLMRunner(p.cfg.WashLLMRunner)
		}
		if p.cfg.ConnectorDocReader != nil {
			vfsSvc.SetConnectorDocReader(p.cfg.ConnectorDocReader)
		}
		if p.cfg.Now != nil {
			vfsSvc.SetNow(p.cfg.Now)
		}
	}

	searchSvc := p.cfg.Search
	if searchSvc == nil && p.cfg.Pool != nil {
		searchSvc = NewSearchService(p.cfg.Pool)
	}

	p.mu.Lock()
	p.vfs = vfsSvc
	p.search = searchSvc
	p.mu.Unlock()

	s.Defer(func(context.Context) error {
		p.mu.Lock()
		p.vfs = nil
		p.search = nil
		p.mu.Unlock()
		if ownedVFS && vfsSvc != nil {
			return vfsSvc.Close()
		}
		return nil
	})

	// 1. Provide typed services and narrow Layer 2 SPI contracts (zero cross-module imports).
	if p.cfg.Pool != nil {
		extruntime.Provide(s, CapCloudFileWriter, extcontracts.CloudFileWriter(NewPGCloudFileWriter(p.cfg.Pool)))
		extruntime.Provide(s, CapProjectVFSBridge, extcontracts.ProjectVFSBridge(NewPGProjectVFSBridge(p.cfg.Pool)))
	}
	if vfsSvc != nil {
		extruntime.Provide(s, CapVFSService, vfsSvc)
		extruntime.Provide(s, CapVFSRefineryBridge, extcontracts.VFSRefineryBridge(vfsSvc))
	}
	if searchSvc != nil {
		extruntime.Provide(s, CapSearchService, searchSvc)
	}

	// 2. Reactive optional ChunkIndexStore injection (ext-rag-pgvector).
	if vfsSvc != nil || searchSvc != nil {
		extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci extcontracts.ChunkIndexStore) error {
			if vfsSvc != nil {
				vfsSvc.SetChunkIndex(ci)
			}
			if searchSvc != nil {
				searchSvc.SetChunkIndex(ci)
			}
			child.Defer(func(context.Context) error {
				if vfsSvc != nil {
					vfsSvc.SetChunkIndex(nil)
				}
				if searchSvc != nil {
					searchSvc.SetChunkIndex(nil)
				}
				return nil
			})
			return nil
		})
	}

	// 2b. Reactive optional CloudAssetFetcher & Living KB Wash-on-Ingest L2 bridges with LIFO zeroing on unload.
	if vfsSvc != nil {
		extruntime.Inject(s, CapCloudAssetFetcher, func(child *extruntime.Scope, fetcher extcontracts.CloudAssetFetcher) error {
			vfsSvc.SetCloudAssetFetcher(fetcher)
			child.Defer(func(context.Context) error {
				vfsSvc.SetCloudAssetFetcher(nil)
				return nil
			})
			return nil
		})
		extruntime.Inject(s, CapMarkdownExtractor, func(child *extruntime.Scope, ext extcontracts.MarkdownExtractor) error {
			vfsSvc.SetMarkdownExtractor(ext)
			child.Defer(func(context.Context) error {
				vfsSvc.SetMarkdownExtractor(p.cfg.MarkdownExtractor)
				return nil
			})
			return nil
		})
		extruntime.Inject(s, CapTableWashWriter, func(child *extruntime.Scope, w extcontracts.TableWashWriter) error {
			vfsSvc.SetTableWashWriter(w)
			child.Defer(func(context.Context) error {
				vfsSvc.SetTableWashWriter(p.cfg.TableWashWriter)
				return nil
			})
			return nil
		})
		extruntime.Inject(s, CapWashLLMRunner, func(child *extruntime.Scope, r extcontracts.WashLLMRunner) error {
			vfsSvc.SetWashLLMRunner(r)
			child.Defer(func(context.Context) error {
				vfsSvc.SetWashLLMRunner(p.cfg.WashLLMRunner)
				return nil
			})
			return nil
		})
		extruntime.Inject(s, CapConnectorDocReader, func(child *extruntime.Scope, r extcontracts.ConnectorDocReader) error {
			vfsSvc.SetConnectorDocReader(r)
			child.Defer(func(context.Context) error {
				vfsSvc.SetConnectorDocReader(p.cfg.ConnectorDocReader)
				return nil
			})
			return nil
		})
		extruntime.Inject(s, CapExternalBlobRefChecker, func(child *extruntime.Scope, checker ExternalBlobRefChecker) error {
			vfsSvc.SetExternalBlobRefChecker(checker)
			child.Defer(func(context.Context) error {
				vfsSvc.SetExternalBlobRefChecker(nil)
				return nil
			})
			return nil
		})
	}

	// 3. SpaceInUseGuard, SpaceDeleteHook, and DashboardMetricCollector bindings (all LIFO-disposed).
	if vfsSvc != nil {
		for _, reg := range p.cfg.MetricRegistrars {
			if reg == nil {
				continue
			}
			if unsub := reg(vfsSvc); unsub != nil {
				u := unsub
				s.Defer(func(context.Context) error { u(); return nil })
			}
		}

		s.RegisterSpaceDeleteHook(extsdk.SpaceDeleteHookFunc{
			Name: "ext-vfs",
			Fn: func(dCtx context.Context, spaceID, _ string) error {
				return vfsSvc.OnSpaceDelete(dCtx, spaceID)
			},
		})

		// Register L1 HITL ApprovalHook as the SOLE source of truth for kb:doc_publish, kb:doc_deprecate & kb:proposal_apply.
		s.RegisterApprovalHook(&kbApprovalHook{vfs: vfsSvc})
		if p.cfg.Approvals != nil {
			unregRisk := p.cfg.Approvals.RegisterRiskClassifier(ApprovalKindProposalApply, ProposalRiskClassifier())
			s.Defer(func(context.Context) error { unregRisk(); return nil })
		}

		// Register Knowledge Gardener PG17 job handler & EventBus trigger subscriptions (Triggers 1 & 3).
		if p.cfg.JobPool != nil {
			vfsSvc.BindGardenerJobHandler(p.cfg.JobPool)
		}
		if p.cfg.EventBus != nil {
			for _, evtType := range []string{extsdk.EventVFSFileUpserted, extsdk.EventResourceUpserted} {
				et := evtType
				if sub, subErr := p.cfg.EventBus.Subscribe(et, func(eCtx context.Context, evt drivers.Event) {
					if err := vfsSvc.HandleSourceUpsertedEvent(eCtx, evt); err != nil {
						slog.Warn("kb gardener source upserted handler failed", "event_type", et, "event_id", evt.ID, "error", err)
					}
				}); subErr == nil && sub != nil {
					s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
				}
			}
			for _, evtType := range []string{EventKBDocReviewDue, EventKBDocReviewOverdue} {
				et := evtType
				if sub, subErr := p.cfg.EventBus.Subscribe(et, func(eCtx context.Context, evt drivers.Event) {
					if err := vfsSvc.HandleReviewSLAEvent(eCtx, evt); err != nil {
						slog.Warn("kb review SLA proposal handler failed", "event_type", et, "event_id", evt.ID, "error", err)
					}
				}); subErr == nil && sub != nil {
					s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
				}
			}
			if sub, subErr := p.cfg.EventBus.Subscribe(EventKBDocACLChanged, func(_ context.Context, evt drivers.Event) {
				vfsSvc.invalidateACLPolicyCache(evt.SpaceID)
			}); subErr == nil && sub != nil {
				s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
			}
		}

		if pgStore, ok := p.cfg.Store.(*storage.PostgresStore); ok && pgStore != nil {
			unsubGuard := pgStore.RegisterSpaceInUseGuard("kb", vfsSvc.HasSpaceFiles)
			s.Defer(func(context.Context) error { unsubGuard(); return nil })

			unsubDel := pgStore.RegisterSpaceDeleteHook("kb", func(dCtx context.Context, spaceID, _ string) error {
				return vfsSvc.OnSpaceDelete(dCtx, spaceID)
			})
			s.Defer(func(context.Context) error { unsubDel(); return nil })
		}

		// 4. Background cleanup schedulers for expired chunked uploads & recycle bin entries.
		s.RegisterScheduler(extruntime.ScheduledJobSpec{
			Name:        "vfs.cleanup_uploads",
			Interval:    1 * time.Hour,
			TickTimeout: 2 * time.Minute,
		}, func(tCtx context.Context) {
			rep, err := vfsSvc.CleanupExpiredUploads(tCtx, DefaultUploadSessionTTL)
			if err != nil {
				slog.Warn("vfs expired uploads cleanup failed", "error", err)
			} else if rep.RemovedSessions > 0 {
				slog.Info("reclaimed expired upload sessions", "sessions", rep.RemovedSessions, "bytes", rep.ReclaimedBytes)
			}
		})
		s.RegisterScheduler(extruntime.ScheduledJobSpec{
			Name:        "vfs.cleanup_trash",
			Interval:    6 * time.Hour,
			TickTimeout: 5 * time.Minute,
		}, func(tCtx context.Context) {
			rep, err := vfsSvc.CleanupExpiredTrash(tCtx, DefaultTrashRetention)
			if err != nil {
				slog.Warn("vfs expired trash cleanup failed", "error", err)
			} else if rep.PurgedFiles > 0 || rep.PurgedFolders > 0 {
				slog.Info("purged expired recycle bin entries", "files", rep.PurgedFiles, "folders", rep.PurgedFolders, "bytes", rep.ReclaimedBytes)
			}
		})
		s.RegisterScheduler(extruntime.ScheduledJobSpec{
			Name:        "kb.governance_review_sweep",
			Interval:    6 * time.Hour,
			TickTimeout: 2 * time.Minute,
		}, func(tCtx context.Context) {
			rep, err := vfsSvc.SweepReviewSLA(tCtx)
			if err != nil {
				slog.Warn("kb governance review SLA sweep failed", "error", err)
			} else if rep.DueSoonCount > 0 || rep.OverdueCount > 0 {
				slog.Info("kb governance review SLA sweep completed", "due_soon", rep.DueSoonCount, "overdue", rep.OverdueCount)
			}
		})
		s.RegisterScheduler(extruntime.ScheduledJobSpec{
			Name:        "kb.proposal_approved_reaper",
			Interval:    2 * time.Minute,
			TickTimeout: 1 * time.Minute,
		}, func(tCtx context.Context) {
			recovered, err := vfsSvc.ReapStuckApprovedProposals(tCtx)
			if err != nil {
				slog.Warn("kb stuck approved proposals reaper failed", "error", err)
			} else if recovered > 0 {
				slog.Info("kb stuck approved proposals recovered", "recovered", recovered)
			}
		})
		blobDataDir := ""
		if strings.TrimSpace(p.cfg.DataDir) != "" {
			blobDataDir = filepath.Join(strings.TrimSpace(p.cfg.DataDir), "blobs")
		}
		s.RegisterScheduler(extruntime.ScheduledJobSpec{
			Name:        "vfs.gc_orphan_blobs",
			Interval:    6 * time.Hour,
			TickTimeout: 10 * time.Minute,
		}, func(tCtx context.Context) {
			var (
				rep BlobGCReport
				err error
			)
			if _, isLister := vfsSvc.blobStore.(BlobObjectLister); isLister {
				rep, err = vfsSvc.SweepOrphanBlobs(tCtx, DefaultBlobOrphanGracePeriod)
			} else if blobDataDir != "" {
				rep, err = vfsSvc.SweepOrphanLocalCASBlobs(tCtx, blobDataDir, DefaultBlobOrphanGracePeriod)
			}
			if err != nil {
				slog.Warn("vfs orphan blob GC failed", "error", err)
			} else if rep.DeletedOrphanObjects > 0 {
				slog.Info("reclaimed orphan blobs", "deleted", rep.DeletedOrphanObjects, "bytes", rep.ReclaimedBytes, "scanned", rep.ScannedObjects)
			}
		})
	}

	// 5. Built-in self-contained ResourceResolver (`fdb://<space>/(vfs|kb)/file/<id-or-path>`).
	if !p.cfg.DisableDefaultResolver && vfsSvc != nil {
		s.RegisterResolver([]string{"vfs", "kb"}, &vfsFileResolver{
			store: p.cfg.Store,
			vfs:   vfsSvc,
		})
	}

	// 6. Built-in self-contained SearchProvider (native PG17 space_files + optional RAG/QueryEmbedder).
	var embedMu sync.RWMutex
	activeEmbedder := p.cfg.Embedder
	getEmbedder := func() extcontracts.QueryEmbedder {
		embedMu.RLock()
		defer embedMu.RUnlock()
		return activeEmbedder
	}
	extruntime.Inject(s, CapQueryEmbedder, func(child *extruntime.Scope, emb extcontracts.QueryEmbedder) error {
		embedMu.Lock()
		activeEmbedder = emb
		embedMu.Unlock()
		child.Defer(func(context.Context) error {
			embedMu.Lock()
			activeEmbedder = p.cfg.Embedder
			embedMu.Unlock()
			return nil
		})
		return nil
	})

	if !p.cfg.DisableDefaultSearchProvider && searchSvc != nil {
		s.RegisterSearchProvider(&vfsSearchProvider{
			store:       p.cfg.Store,
			vfs:         vfsSvc,
			search:      searchSvc,
			getEmbedder: getEmbedder,
		}, extruntime.WithSearchKinds("documents"), extruntime.WithSearchPriority(90))
	}

	// 7. Unified Agent + MCP Tools on Cordis ToolRegistry.
	p.registerTools(s, vfsSvc, searchSvc, getEmbedder)

	// 8. Canonical UI Manifest Slot(s) for ext-vfs.
	s.RegisterUISlot(extsdk.UISlotContribution{
		ID:         "vfs-spaces-nav",
		PluginSlug: p.manifest.Slug,
		Slot:       extsdk.UISlotNavWorkspace,
		Title:      map[string]string{"en": "Spaces", "zh-CN": "知识空间"},
		Icon:       "folder",
		Path:       "/spaces",
		Order:      20,
		Props: map[string]any{
			"nav_key":     "spaces",
			"capability":  "fts",
			"render_tier": "l1_native",
		},
	})

	// 9. Dynamic plugin status route under /api/v1/ext/routes/<slug> (auto-unmounts to 404 on LIFO disposal).
	slug := p.manifest.Slug
	s.MountRoute("/api/v1/ext/routes/"+slug, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"plugin": slug,
			"status": "active",
		})
	}))

	// 10. Optional HTTP Huma route registrar hook supplied by composition root (keeps modules/kb huma-free).
	if p.cfg.MountHTTP != nil {
		if err := p.cfg.MountHTTP(s, vfsSvc, searchSvc); err != nil {
			return fmt.Errorf("kb plugin mount HTTP: %w", err)
		}
	}
	return nil
}

func (p *Plugin) registerTools(
	s *extruntime.Scope,
	vfsSvc *VFSService,
	searchSvc *SearchService,
	getEmbedder func() extcontracts.QueryEmbedder,
) {
	if vfsSvc != nil {
		s.RegisterTool(extsdk.ToolSpec{
			Name:           "vfs.list_files",
			Title:          "List Space Files",
			Description:    "List files and folders inside a space directory.",
			PluginSlug:     p.manifest.Slug,
			RiskLevel:      extsdk.RiskL0,
			ReadOnly:       true,
			RequiredScopes: []string{"space:read"},
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space_slug": map[string]any{"type": "string"},
					"path":       map[string]any{"type": "string"},
				},
			},
		}, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			var args struct {
				SpaceSlug string `json:"space_slug"`
				Path      string `json:"path"`
			}
			_ = json.Unmarshal(req.Arguments, &args)
			spaceSlug := strings.TrimSpace(args.SpaceSlug)
			if spaceSlug == "" {
				spaceSlug = strings.TrimSpace(req.SpaceSlug)
			}
			if spaceSlug == "" {
				return &extsdk.ToolResult{IsError: true, Content: "space_slug is required"}, nil
			}
			space, err := vfsSvc.lookupSpace(ctx, spaceSlug)
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			caller := vfsSvc.ResolveCallerIdentity(ctx, req.Principal)
			l1Perm, err := vfsSvc.ResolveCallerSpacePerm(ctx, space, caller)
			if err != nil || aclPermRank(l1Perm) < aclPermRank(ACLPermRead) {
				return &extsdk.ToolResult{IsError: true, Content: ErrACLForbidden.Error()}, nil
			}
			var listing *TreeListing
			if IsPublicChannelVisibility(toolInvocationVisibility(req)) {
				listing, err = vfsSvc.ListTreeChildrenForPublicChannel(ctx, spaceSlug, strings.TrimSpace(args.Path), false, l1Perm)
			} else {
				listing, err = vfsSvc.ListTreeChildrenForCaller(ctx, spaceSlug, strings.TrimSpace(args.Path), false, caller, l1Perm)
			}
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			raw, _ := json.Marshal(map[string]any{"space_slug": spaceSlug, "entries": listing.Entries})
			return &extsdk.ToolResult{Content: fmt.Sprintf("Listed %d entries in %s", len(listing.Entries), spaceSlug), Data: raw}, nil
		})

		s.RegisterTool(extsdk.ToolSpec{
			Name:           "vfs.read_file",
			Title:          "Read Space File",
			Description:    "Read a text file from a space VFS by relative path.",
			PluginSlug:     p.manifest.Slug,
			RiskLevel:      extsdk.RiskL0,
			ReadOnly:       true,
			RequiredScopes: []string{"space:read"},
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space_slug": map[string]any{"type": "string"},
					"path":       map[string]any{"type": "string"},
				},
				"required": []string{"path"},
			},
		}, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			var args struct {
				SpaceSlug string `json:"space_slug"`
				Path      string `json:"path"`
			}
			_ = json.Unmarshal(req.Arguments, &args)
			spaceSlug := strings.TrimSpace(args.SpaceSlug)
			if spaceSlug == "" {
				spaceSlug = strings.TrimSpace(req.SpaceSlug)
			}
			relPath := strings.TrimSpace(args.Path)
			if spaceSlug == "" || relPath == "" {
				return &extsdk.ToolResult{IsError: true, Content: "space_slug and path are required"}, nil
			}
			space, err := vfsSvc.lookupSpace(ctx, spaceSlug)
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			caller := vfsSvc.ResolveCallerIdentity(ctx, req.Principal)
			l1Perm, err := vfsSvc.ResolveCallerSpacePerm(ctx, space, caller)
			if err != nil || aclPermRank(l1Perm) < aclPermRank(ACLPermRead) {
				return &extsdk.ToolResult{IsError: true, Content: ErrACLForbidden.Error()}, nil
			}
			var effPerm string
			if IsPublicChannelVisibility(toolInvocationVisibility(req)) {
				effPerm, err = vfsSvc.EnforcePublicChannelPathACL(ctx, space.ID, relPath, false, l1Perm)
			} else {
				effPerm, err = vfsSvc.EnforcePathACL(ctx, space.ID, relPath, false, caller, l1Perm, ACLPermRead)
			}
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			fc, err := vfsSvc.ReadTextFileForView(ctx, spaceSlug, relPath, effPerm, "")
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			raw, _ := json.Marshal(fc)
			return &extsdk.ToolResult{Content: fc.Content, Data: raw}, nil
		})

		s.RegisterTool(extsdk.ToolSpec{
			Name:           "kb.create_proposal",
			Title:          "Create KB Update Proposal",
			Description:    "Create a governed Living KB update proposal (subject to S1 ACL dominance, S2 deterministic risk, and S5 injection guard).",
			PluginSlug:     p.manifest.Slug,
			RiskLevel:      extsdk.RiskL1,
			ReadOnly:       false,
			RequiredScopes: []string{"space:write"},
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space_slug":       map[string]any{"type": "string"},
					"proposal_type":    map[string]any{"type": "string"},
					"target_rel_path":  map[string]any{"type": "string"},
					"title":            map[string]any{"type": "string"},
					"rationale":        map[string]any{"type": "string"},
					"summary_points":   map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"proposed_content": map[string]any{"type": "string"},
					"base_sha256":      map[string]any{"type": "string"},
					"evidence_uris":    map[string]any{"type": "array"},
					"trigger_source":   map[string]any{"type": "string"},
					"gap_id":           map[string]any{"type": "string"},
					"digest_batch_key": map[string]any{"type": "string"},
				},
				"required": []string{"target_rel_path", "title", "proposed_content"},
			},
		}, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			var args struct {
				SpaceSlug       string        `json:"space_slug"`
				ProposalType    string        `json:"proposal_type"`
				TargetRelPath   string        `json:"target_rel_path"`
				Title           string        `json:"title"`
				Rationale       string        `json:"rationale"`
				SummaryPoints   []string      `json:"summary_points"`
				ProposedContent string        `json:"proposed_content"`
				BaseSHA256      string        `json:"base_sha256"`
				EvidenceURIs    []EvidenceRef `json:"evidence_uris"`
				TriggerSource   string        `json:"trigger_source"`
				GapID           string        `json:"gap_id"`
				DigestBatchKey  string        `json:"digest_batch_key"`
			}
			if err := json.Unmarshal(req.Arguments, &args); err != nil {
				return &extsdk.ToolResult{IsError: true, Content: "invalid arguments: " + err.Error()}, nil
			}
			spaceSlug := strings.TrimSpace(args.SpaceSlug)
			if spaceSlug == "" {
				spaceSlug = strings.TrimSpace(req.SpaceSlug)
			}
			if spaceSlug == "" || strings.TrimSpace(args.TargetRelPath) == "" {
				return &extsdk.ToolResult{IsError: true, Content: "space_slug and target_rel_path are required"}, nil
			}
			space, err := vfsSvc.lookupSpace(ctx, spaceSlug)
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			caller := vfsSvc.ResolveCallerIdentity(ctx, req.Principal)
			l1Perm, err := vfsSvc.ResolveCallerSpacePerm(ctx, space, caller)
			if err != nil || aclPermRank(l1Perm) < aclPermRank(ACLPermWrite) {
				return &extsdk.ToolResult{IsError: true, Content: ErrACLForbidden.Error()}, nil
			}
			if _, aclErr := vfsSvc.EnforcePathACL(ctx, space.ID, args.TargetRelPath, false, caller, l1Perm, ACLPermWrite); aclErr != nil {
				return &extsdk.ToolResult{IsError: true, Content: aclErr.Error()}, nil
			}
			prop, err := vfsSvc.CreateProposal(ctx, spaceSlug, CreateProposalInput{
				ProposalType:    args.ProposalType,
				TargetRelPath:   args.TargetRelPath,
				Title:           args.Title,
				Rationale:       args.Rationale,
				SummaryPoints:   args.SummaryPoints,
				ProposedContent: args.ProposedContent,
				BaseSHA256:      args.BaseSHA256,
				EvidenceURIs:    args.EvidenceURIs,
				TriggerSource:   args.TriggerSource,
				GapID:           args.GapID,
				DigestBatchKey:  args.DigestBatchKey,
				OriginActorID:   caller.UserID,
				CreatedBy:       caller.UserID,
				CreatedByAgent:  "tool:kb.create_proposal",
			})
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			raw, _ := json.Marshal(prop)
			return &extsdk.ToolResult{
				Content: fmt.Sprintf("Created proposal %s (%s) for %s [status=%s, risk=%s]", prop.ID, prop.Title, prop.TargetRelPath, prop.Status, prop.RiskLevel),
				Data:    raw,
			}, nil
		})
	}

	if searchSvc != nil {
		s.RegisterTool(extsdk.ToolSpec{
			Name:           "vfs.search",
			Title:          "Search Space Files",
			Description:    "Search files inside accessible spaces using native PG17 FTS or hybrid RAG when enabled.",
			PluginSlug:     p.manifest.Slug,
			RiskLevel:      extsdk.RiskL0,
			ReadOnly:       true,
			RequiredScopes: []string{"space:read"},
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query":    map[string]any{"type": "string"},
					"space_id": map[string]any{"type": "string"},
					"top_k":    map[string]any{"type": "integer"},
				},
				"required": []string{"query"},
			},
		}, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			var args struct {
				Query   string `json:"query"`
				SpaceID string `json:"space_id"`
				TopK    int    `json:"top_k"`
			}
			_ = json.Unmarshal(req.Arguments, &args)
			query := strings.TrimSpace(args.Query)
			if query == "" {
				return &extsdk.ToolResult{IsError: true, Content: "query is required"}, nil
			}
			var targetSpaces []spaceRecord
			if sid := strings.TrimSpace(args.SpaceID); sid != "" {
				if vfsSvc != nil {
					if rec, err := vfsSvc.lookupSpaceByID(ctx, sid); err == nil {
						targetSpaces = append(targetSpaces, rec)
					}
				} else if p.cfg.Store != nil {
					if spaces, err := p.cfg.Store.ListSpaces(ctx); err == nil {
						for _, sp := range spaces {
							if sp.ID == sid {
								targetSpaces = append(targetSpaces, spaceRecord{ID: sp.ID, OrgID: sp.OrgID, Slug: sp.Slug})
								break
							}
						}
					}
				}
			} else if slug := strings.TrimSpace(req.SpaceSlug); slug != "" {
				if p.cfg.Store != nil {
					if sp, err := p.cfg.Store.GetSpaceBySlug(ctx, req.Principal.OrgID, slug); err == nil {
						targetSpaces = append(targetSpaces, spaceRecord{ID: sp.ID, OrgID: sp.OrgID, Slug: sp.Slug})
					}
				} else if vfsSvc != nil {
					if rec, err := vfsSvc.lookupSpace(ctx, slug); err == nil {
						targetSpaces = append(targetSpaces, rec)
					}
				}
			}
			if len(targetSpaces) == 0 {
				return &extsdk.ToolResult{IsError: true, Content: "space_id or resolvable space_slug is required"}, nil
			}
			// Enforce L1 space permission before querying FTS/RAG; fail-closed if caller lacks read permission.
			var caller CallerIdentity
			permBySpace := make(map[string]string, len(targetSpaces))
			spaceIDs := make([]string, 0, len(targetSpaces))
			if vfsSvc != nil {
				caller = vfsSvc.ResolveCallerIdentity(ctx, req.Principal)
				for _, rec := range targetSpaces {
					l1Perm, pErr := vfsSvc.ResolveCallerSpacePerm(ctx, rec, caller)
					if pErr != nil || aclPermRank(l1Perm) < aclPermRank(ACLPermRead) {
						continue
					}
					permBySpace[rec.ID] = l1Perm
					spaceIDs = append(spaceIDs, rec.ID)
				}
				if len(spaceIDs) == 0 {
					return &extsdk.ToolResult{IsError: true, Content: ErrACLForbidden.Error()}, nil
				}
			} else {
				for _, rec := range targetSpaces {
					if req.Principal.OrgID != "" && rec.OrgID != "" && !strings.EqualFold(req.Principal.OrgID, rec.OrgID) {
						continue
					}
					spaceIDs = append(spaceIDs, rec.ID)
				}
				if len(spaceIDs) == 0 {
					return &extsdk.ToolResult{IsError: true, Content: ErrACLForbidden.Error()}, nil
				}
			}
			isPublicChannel := IsPublicChannelVisibility(toolInvocationVisibility(req))
			allowedPrincipals := make([]string, 0, len(spaceIDs)*3)
			for _, sid := range spaceIDs {
				if isPublicChannel {
					allowedPrincipals = append(allowedPrincipals, BuildPublicChannelPrincipals(sid)...)
				} else {
					allowedPrincipals = append(allowedPrincipals, BuildCallerPrincipals(sid, caller.UserID, caller.DepartmentID)...)
				}
			}
			in := SearchInput{
				AllowedSpaceIDs:   spaceIDs,
				AllowedPrincipals: allowedPrincipals,
				Query:             query,
				TopK:              args.TopK,
			}
			if emb := getEmbedder(); emb != nil && searchSvc.HasPGVector(ctx) {
				if vec, model, dim, ok := emb.EmbedQuery(ctx, req.Principal.OrgID, spaceIDs[0], query); ok {
					in.QueryEmbedding = vec
					in.EmbeddingModel = model
					in.EmbeddingDim = dim
				}
			}
			rawHits, err := searchSvc.Search(ctx, in)
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			hits := rawHits
			if vfsSvc != nil && len(rawHits) > 0 {
				filtered := make([]SearchHit, 0, len(rawHits))
				for _, h := range rawHits {
					relPath := ""
					if h.AnchorMeta != nil {
						if rp, ok := h.AnchorMeta["rel_path"].(string); ok {
							relPath = strings.TrimSpace(rp)
						}
					}
					if relPath == "" && strings.TrimSpace(h.SourceURI) != "" {
						if parsedURI, uErr := extsdk.ParseURI(h.SourceURI); uErr == nil {
							if meta, ok := vfsSvc.LookupSpaceFile(ctx, h.SpaceID, parsedURI.ResourceID); ok && meta != nil {
								relPath = strings.TrimSpace(meta.RelPath)
							}
						}
					}
					// Fail-closed: drop any hit whose path cannot be verified against intersection ACL.
					if relPath == "" {
						continue
					}
					l1Perm := permBySpace[h.SpaceID]
					if isPublicChannel {
						if _, aclErr := vfsSvc.EnforcePublicChannelPathACL(ctx, h.SpaceID, relPath, false, l1Perm); aclErr != nil {
							continue
						}
					} else {
						if _, aclErr := vfsSvc.EnforcePathACL(ctx, h.SpaceID, relPath, false, caller, l1Perm, ACLPermRead); aclErr != nil {
							continue
						}
					}
					filtered = append(filtered, h)
				}
				hits = filtered
			}
			// Red Team S3: record zero-hit gaps ONLY in public space channel context (never DMs/private)
			// and NEVER probe restricted documents to avoid existence oracles.
			if len(hits) == 0 && isPublicChannel && vfsSvc != nil && len(spaceIDs) == 1 {
				for _, rec := range targetSpaces {
					if rec.ID == spaceIDs[0] {
						_, _ = vfsSvc.RecordKnowledgeGap(ctx, RecordKnowledgeGapInput{
							OrgID:           rec.OrgID,
							SpaceID:         rec.ID,
							SpaceSlug:       rec.Slug,
							UserID:          caller.UserID,
							Query:           query,
							Reason:          GapReasonZeroHit,
							IsPublicContext: true,
						})
						break
					}
				}
			}
			raw, _ := json.Marshal(map[string]any{"query": query, "hits": hits})
			return &extsdk.ToolResult{Content: fmt.Sprintf("Found %d matches for %q", len(hits), query), Data: raw}, nil
		})
	}
}

type vfsFileResolver struct {
	store storage.Store
	vfs   *VFSService
}

func (r *vfsFileResolver) CanResolve(uri extsdk.ResourceURI) bool {
	if uri.Provider == "vfs" {
		return uri.Kind == "file"
	}
	if uri.Provider == "kb" {
		return uri.Kind == "file" || uri.Kind == "doc" || uri.Kind == "collection"
	}
	return false
}

func (r *vfsFileResolver) ResolveResource(ctx context.Context, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.vfs == nil {
		return nil, nil
	}
	var sp storage.Space
	if r.store != nil {
		foundSp, err := r.store.GetSpaceBySlug(ctx, principal.OrgID, uri.Space)
		if err != nil {
			return nil, nil
		}
		sp = foundSp
	} else {
		rec, err := r.vfs.lookupSpace(ctx, uri.Space)
		if err != nil {
			return nil, nil
		}
		sp = storage.Space{ID: rec.ID, OrgID: rec.OrgID, Slug: rec.Slug}
	}

	if uri.Kind == "collection" {
		col, ok := r.vfs.LookupCollection(ctx, sp.ID, sp.Slug, uri.ResourceID)
		if !ok || col == nil {
			return nil, nil
		}
		if col.Kind == "folder" {
			caller := r.vfs.ResolveCallerIdentity(ctx, principal)
			l1Perm, pErr := r.vfs.ResolveCallerSpacePerm(ctx, spaceRecord{ID: sp.ID, OrgID: sp.OrgID, Slug: sp.Slug}, caller)
			if pErr != nil {
				return nil, nil
			}
			if _, aclErr := r.vfs.EnforcePathACL(ctx, sp.ID, col.SlugOrPath, true, caller, l1Perm, ACLPermRead); aclErr != nil {
				return nil, nil
			}
		}
		route := fmt.Sprintf("/spaces/%s?collection=%s", sp.Slug, col.ID)
		return &extsdk.ResolvedResource{
			URI:       uri.Format(),
			Title:     col.Name,
			Kind:      "collection",
			Provider:  uri.Provider,
			SpaceSlug: sp.Slug,
			Summary:   col.Description,
			Metadata: map[string]any{
				"collection_id":   col.ID,
				"collection_kind": col.Kind,
				"slug_or_path":    col.SlugOrPath,
				"canonical_uri":   col.URI,
				"route":           route,
			},
		}, nil
	}

	var fileID, relPath, mimeType, sha, refStatus, snippet string
	var sizeBytes int64
	found := false

	if meta, ok := r.vfs.LookupSpaceFile(ctx, sp.ID, uri.ResourceID); ok && meta != nil {
		found = true
		fileID = meta.ID
		relPath = meta.RelPath
		mimeType = meta.MimeType
		sizeBytes = meta.SizeBytes
		sha = meta.SHA256
		refStatus = meta.RefineryStatus
	}
	if !found {
		target := uri.ResourceID
		if unesc, uErr := url.PathUnescape(target); uErr == nil && unesc != "" {
			target = unesc
		}
		if fc, err := r.vfs.ReadTextFile(ctx, sp.Slug, target); err == nil {
			found = true
			relPath = fc.RelPath
			mimeType = fc.MimeType
			sizeBytes = fc.SizeBytes
			snippet = truncatePluginSnippet(fc.Content, 240)
		}
	}
	if !found {
		return nil, nil
	}

	caller := r.vfs.ResolveCallerIdentity(ctx, principal)
	l1Perm, pErr := r.vfs.ResolveCallerSpacePerm(ctx, spaceRecord{ID: sp.ID, OrgID: sp.OrgID, Slug: sp.Slug}, caller)
	if pErr != nil {
		return nil, nil
	}
	effPerm, aclErr := r.vfs.EnforcePathACL(ctx, sp.ID, relPath, false, caller, l1Perm, ACLPermRead)
	if aclErr != nil {
		return nil, nil
	}
	snippet = ""
	if strings.HasPrefix(mimeType, "text/") && sizeBytes <= 256*1024 {
		if fc, err := r.vfs.ReadTextFileForView(ctx, sp.Slug, relPath, effPerm, ""); err == nil {
			snippet = truncatePluginSnippet(fc.Content, 240)
		}
	}

	route := fmt.Sprintf("/spaces/%s?file=%s", sp.Slug, relPath)
	if uri.Anchor != "" {
		route += "#" + uri.Anchor
	}
	metaMap := map[string]any{
		"file_id":         fileID,
		"rel_path":        relPath,
		"mime_type":       mimeType,
		"size_bytes":      sizeBytes,
		"sha256":          sha,
		"refinery_status": refStatus,
		"anchor":          uri.Anchor,
		"route":           route,
	}
	if fileID != "" {
		metaMap["canonical_uri"] = BuildDocSourceURI(sp.Slug, fileID)
		if gov, gErr := r.vfs.loadDocGovernanceByFileID(ctx, spaceRecord{ID: sp.ID, OrgID: sp.OrgID, Slug: sp.Slug}, fileID, relPath); gErr == nil && gov != nil {
			metaMap["lifecycle_status"] = gov.LifecycleStatus
			metaMap["review_state"] = gov.ReviewState
			metaMap["authority_tier"] = gov.AuthorityTier
			if gov.PublishedVersionNo != nil {
				metaMap["published_version_no"] = *gov.PublishedVersionNo
			}
			if gov.OwnerID != "" {
				metaMap["owner_id"] = gov.OwnerID
			}
		}
	}
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     filepath.Base(relPath),
		Kind:      uri.Kind,
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		MimeType:  mimeType,
		Summary:   snippet,
		Metadata:  metaMap,
	}, nil
}

type vfsSearchProvider struct {
	store       storage.Store
	vfs         *VFSService
	search      *SearchService
	getEmbedder func() extcontracts.QueryEmbedder
}

func (p *vfsSearchProvider) SearchProviderName() string { return "documents" }

func (p *vfsSearchProvider) Search(ctx context.Context, principal extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.search == nil || strings.TrimSpace(q.Query) == "" {
		return &extsdk.SearchResponse{}, nil
	}
	var allowedIDs []string
	spaceSlugByID := make(map[string]string)
	if p.store != nil {
		if len(q.SpaceSlugs) > 0 {
			for _, slug := range q.SpaceSlugs {
				if sp, err := p.store.GetSpaceBySlug(ctx, principal.OrgID, slug); err == nil {
					allowedIDs = append(allowedIDs, sp.ID)
					spaceSlugByID[sp.ID] = sp.Slug
				}
			}
		} else if spaces, err := p.store.ListSpaces(ctx); err == nil {
			for _, sp := range spaces {
				if principal.OrgID == "" || sp.OrgID == principal.OrgID {
					allowedIDs = append(allowedIDs, sp.ID)
					spaceSlugByID[sp.ID] = sp.Slug
				}
			}
		}
	}
	if len(allowedIDs) == 0 {
		return &extsdk.SearchResponse{}, nil
	}

	limit := q.Limit
	if limit <= 0 {
		limit = 12
	}
	caller := CallerIdentity{}
	var allowedPrincipals []string
	if p.vfs != nil {
		caller = p.vfs.ResolveCallerIdentity(ctx, principal)
		allowedPrincipals = make([]string, 0, len(allowedIDs)*3)
		for _, sid := range allowedIDs {
			allowedPrincipals = append(allowedPrincipals, BuildCallerPrincipals(sid, caller.UserID, caller.DepartmentID)...)
		}
	}
	searchIn := SearchInput{
		AllowedSpaceIDs:   allowedIDs,
		AllowedPrincipals: allowedPrincipals,
		Query:             q.Query,
		TopK:              limit,
	}
	if p.getEmbedder != nil && p.search.HasPGVector(ctx) {
		if emb := p.getEmbedder(); emb != nil {
			scopeSpace := ""
			if len(allowedIDs) == 1 {
				scopeSpace = allowedIDs[0]
			}
			embCtx, cancel := context.WithTimeout(ctx, 400*time.Millisecond)
			vec, model, dim, ok := emb.EmbedQuery(embCtx, principal.OrgID, scopeSpace, q.Query)
			cancel()
			if ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
	}

	rawHits, err := p.search.Search(ctx, searchIn)
	if err != nil || len(rawHits) == 0 {
		return &extsdk.SearchResponse{}, err
	}
	permBySpace := make(map[string]string, len(allowedIDs))
	hits := make([]extsdk.SearchHit, 0, len(rawHits))
	for _, h := range rawHits {
		if p.vfs != nil {
			relPath := ""
			if h.AnchorMeta != nil {
				if rp, ok := h.AnchorMeta["rel_path"].(string); ok {
					relPath = strings.TrimSpace(rp)
				}
			}
			if relPath == "" && strings.TrimSpace(h.SourceURI) != "" {
				if parsedURI, uErr := extsdk.ParseURI(h.SourceURI); uErr == nil {
					if meta, ok := p.vfs.LookupSpaceFile(ctx, h.SpaceID, parsedURI.ResourceID); ok && meta != nil {
						relPath = strings.TrimSpace(meta.RelPath)
					}
				}
			}
			// Fail-closed: drop any document hit whose path cannot be verified against intersection ACL.
			if relPath == "" {
				continue
			}
			l1Perm, cached := permBySpace[h.SpaceID]
			if !cached {
				var pErr error
				l1Perm, pErr = p.vfs.ResolveCallerSpacePerm(ctx, spaceRecord{ID: h.SpaceID, OrgID: principal.OrgID, Slug: spaceSlugByID[h.SpaceID]}, caller)
				if pErr != nil {
					l1Perm = ""
				}
				permBySpace[h.SpaceID] = l1Perm
			}
			if _, aclErr := p.vfs.EnforcePathACL(ctx, h.SpaceID, relPath, false, caller, l1Perm, ACLPermRead); aclErr != nil {
				continue
			}
		}
		hits = append(hits, extsdk.SearchHit{
			URI:       h.SourceURI,
			Title:     h.HeadingPath,
			Snippet:   h.Snippet,
			Kind:      "document",
			Provider:  "documents",
			SpaceSlug: spaceSlugByID[h.SpaceID],
			Score:     h.Score,
			Metadata:  h.AnchorMeta,
		})
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

func toolInvocationVisibility(req extsdk.ToolInvocation) string {
	if v := strings.TrimSpace(req.ConversationVisibility); v != "" {
		return v
	}
	if req.Principal.Attrs != nil {
		if v, ok := req.Principal.Attrs["conversation_visibility"].(string); ok {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func truncatePluginSnippet(s string, maxRunes int) string {
	clean := strings.TrimSpace(strings.Join(strings.Fields(s), " "))
	runes := []rune(clean)
	if len(runes) <= maxRunes {
		return clean
	}
	return string(runes[:maxRunes]) + "…"
}
