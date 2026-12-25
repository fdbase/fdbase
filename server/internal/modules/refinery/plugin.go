package refinery

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Typed Cordis capability tokens provided and consumed by ext-refinery (`internal/modules/refinery`).
var (
	CapRefineryService   = extruntime.NewToken[*RefineryService]("mod.svc.refinery", "v2")
	CapVFSRefineryBridge = extruntime.NewToken[contracts.VFSRefineryBridge]("mod.svc.vfs_refinery_bridge", "v2")
	CapChunkIndex        = extruntime.NewToken[contracts.ChunkIndexStore]("mod.svc.chunk_index", "v2")
	CapRefineryTrigger   = extruntime.NewToken[contracts.RefineryTrigger]("mod.svc.refinery_trigger", "v2")
	CapQueryEmbedder     = extruntime.NewToken[contracts.QueryEmbedder]("mod.svc.query_embedder", "v2")
)

// PluginConfig configures the self-contained vertical ext-refinery Cordis plugin.
type PluginConfig struct {
	// Version sets the reported manifest version (defaults to "1.0.0").
	Version string

	DataDir         string
	VFS             contracts.VFSRefineryBridge
	EventBus        drivers.EventBus
	Admission       *memory.Admission
	ExternalClient  *ExternalRefineryClient
	ExternalParsers []ExternalParser
	Embedder        Embedder
	QueryEmbedder   contracts.QueryEmbedder
	ChunkIndex      contracts.ChunkIndexStore
	ChunkMaxRunes   int

	// Optional pre-constructed service instance; when nil, Apply creates and LIFO-manages it.
	Service *RefineryService

	// AutoRefineOnEvents controls whether ext-refinery unilaterally triggers refinement
	// upon receiving vfs.file.upserted / vfs.file.restored CloudEvents.
	AutoRefineOnEvents bool

	// JobPool optionally registers PG17 background job queue handlers for refinery/refinery_fast/refinery_heavy.
	JobPool *platformjobs.WorkerPool

	// MountHTTP optionally binds HTTP route registrars (e.g. internal/api/refinery.Handler) onto the plugin Scope
	// without causing internal/modules/refinery to import huma/chi or internal/api/*.
	MountHTTP func(s *extruntime.Scope, svc *RefineryService, emb contracts.QueryEmbedder) error
}

// Plugin is the golden self-contained vertical Layer 3 brick for ext-refinery
// (`internal/modules/refinery`), encapsulating 3-tier document parsing, Canonical IR v1 cache,
// GatewayEmbedder, unilateral CloudEvents subscriptions, reactive VFSRefineryBridge & ChunkIndex
// injection, background job handlers, Agent/MCP tools, dynamic HTTP probe routes, and UI slots.
//
// Zero import of internal/modules/kb; zero SQL against space_files.
type Plugin struct {
	cfg      PluginConfig
	manifest extsdk.ManifestV2

	mu  sync.RWMutex
	svc *RefineryService
}

var _ extruntime.Plugin = (*Plugin)(nil)

// NewPlugin constructs the self-contained vertical ext-refinery Cordis plugin.
func NewPlugin(cfg PluginConfig) *Plugin {
	ver := strings.TrimSpace(cfg.Version)
	if ver == "" {
		ver = "1.0.0"
	}
	return &Plugin{
		cfg: cfg,
		manifest: extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            ModuleID,
			Slug:          ModuleSlug,
			Version:       ver,
			Name: map[string]string{
				"en":    "Document Refinery",
				"zh-CN": "文档精炼解析",
			},
			Description: map[string]string{
				"en":    "Optional 3-tier document OCR/layout parsing (pure-Go Tier-0 + Kreuzberg/Docling/MarkItDown sidecar), Canonical IR v1 cache, and Gateway embeddings.",
				"zh-CN": "可选三层文档精炼解析积木（纯 Go Tier-0 + Kreuzberg/Docling/MarkItDown 边车）、Canonical IR v1 缓存与向量化。",
			},
			License: "Apache-2.0",
			Runtime: extsdk.RuntimeSpec{
				Tier:      extsdk.TierInProcess,
				Transport: extsdk.TransportBuiltin,
			},
			Provides: []string{"cap.refinery", "ext-refinery"},
			Events: &extsdk.EventHooks{
				Subscribes: []string{
					extsdk.EventVFSFileDeleted,
					extsdk.EventVFSFileUpserted,
					"vfs.file.restored",
				},
			},
		},
	}
}

// Manifest returns the authoritative v1 extension manifest for ext-refinery.
func Manifest() extsdk.Manifest {
	v2 := ManifestV2()
	return *v2.ToManifestV1()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for ext-refinery.
func ManifestV2() extsdk.ManifestV2 {
	return NewPlugin(PluginConfig{}).Manifest()
}

// Manifest returns the canonical v2 manifest for ext-refinery.
func (p *Plugin) Manifest() extsdk.ManifestV2 { return p.manifest }

// Service returns the active *RefineryService bound by this plugin (or nil if inactive/disposed).
func (p *Plugin) Service() *RefineryService {
	if p == nil {
		return nil
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.svc
}

// Apply activates ext-refinery inside its Cordis plugin Scope with strict LIFO disposal.
func (p *Plugin) Apply(s *extruntime.Scope) error {
	if s == nil {
		return fmt.Errorf("%w: nil scope", ErrInvalidInput)
	}

	svc := p.cfg.Service
	ownedSvc := false
	if svc == nil {
		created, err := NewRefineryService(RefineryConfig{
			DataDir:         p.cfg.DataDir,
			VFS:             p.cfg.VFS,
			Admission:       p.cfg.Admission,
			EventBus:        p.cfg.EventBus,
			ExternalParsers: p.cfg.ExternalParsers,
			ExternalClient:  p.cfg.ExternalClient,
			Embedder:        p.cfg.Embedder,
			ChunkMaxRunes:   p.cfg.ChunkMaxRunes,
			ChunkIndex:      p.cfg.ChunkIndex,
		})
		if err != nil {
			return fmt.Errorf("refinery plugin init RefineryService: %w", err)
		}
		svc = created
		ownedSvc = true
	}

	p.mu.Lock()
	p.svc = svc
	p.mu.Unlock()

	s.Defer(func(context.Context) error {
		p.mu.Lock()
		p.svc = nil
		p.mu.Unlock()
		if ownedSvc && svc != nil {
			return svc.Close()
		}
		return nil
	})

	// 1. Provide typed service & neutral Layer 2 tokens.
	extruntime.Provide(s, CapRefineryService, svc)
	extruntime.Provide(s, CapRefineryTrigger, contracts.RefineryTrigger(svc))
	extruntime.Provide(s, CapMarkdownExtractor, contracts.MarkdownExtractor(svc))

	qEmb := p.cfg.QueryEmbedder
	if qEmb == nil && p.cfg.Embedder != nil {
		if qe, ok := p.cfg.Embedder.(contracts.QueryEmbedder); ok {
			qEmb = qe
		}
	}
	if qEmb != nil {
		extruntime.Provide(s, CapQueryEmbedder, qEmb)
	}

	// 2. Reactively inject optional VFSRefineryBridge (from ext-vfs) and ChunkIndexStore (from ext-rag-pgvector).
	// Works in EITHER activation order and cleanly detaches on LIFO disposal.
	extruntime.Inject(s, CapVFSRefineryBridge, func(child *extruntime.Scope, bridge contracts.VFSRefineryBridge) error {
		svc.SetVFSBridge(bridge)
		child.Defer(func(context.Context) error {
			svc.SetVFSBridge(p.cfg.VFS)
			return nil
		})
		return nil
	})
	extruntime.Inject(s, CapChunkIndex, func(child *extruntime.Scope, ci contracts.ChunkIndexStore) error {
		svc.SetChunkIndex(ci)
		child.Defer(func(context.Context) error {
			svc.SetChunkIndex(p.cfg.ChunkIndex)
			return nil
		})
		return nil
	})

	// 3. Unilateral CloudEvents subscriptions (EventBus + Cordis Scope EventBus).
	p.bindEventSubscriptions(s, svc)

	// 4. Background job handlers (Cordis JobRegistry + optional PG17 WorkerPool queues).
	p.bindJobHandlers(s, svc)

	// 5. Unified Agent + MCP tools on Cordis ToolRegistry.
	p.registerTools(s, svc)

	// 6. Canonical UI Manifest Slots gated on capability="refinery".
	// Automatically removed from /api/v1/extensions/ui-manifest when ext-refinery is disabled or unmounted.
	s.RegisterUISlot(extsdk.UISlotContribution{
		ID:         "refinery-status-badge",
		PluginSlug: ModuleSlug,
		Slot:       extsdk.UISlotSpaceFileBadge,
		Title:      map[string]string{"en": "Refinery Status", "zh-CN": "解析状态"},
		Order:      20,
		Props: map[string]any{
			"capability":  "refinery",
			"render_tier": "l1_native",
		},
	})
	s.RegisterUISlot(extsdk.UISlotContribution{
		ID:         "refinery-refined-preview",
		PluginSlug: ModuleSlug,
		Slot:       extsdk.UISlotSpacePreviewTab,
		Title:      map[string]string{"en": "Refined Preview", "zh-CN": "精炼视图"},
		Order:      30,
		Props: map[string]any{
			"capability":  "refinery",
			"render_tier": "l1_native",
		},
	})
	s.RegisterUISlot(extsdk.UISlotContribution{
		ID:         "refinery-reindex-action",
		PluginSlug: ModuleSlug,
		Slot:       extsdk.UISlotSpaceFileAction,
		Title:      map[string]string{"en": "Re-parse Document", "zh-CN": "重新解析"},
		Order:      40,
		Props: map[string]any{
			"capability":  "refinery",
			"render_tier": "l1_native",
		},
	})
	s.RegisterUISlot(extsdk.UISlotContribution{
		ID:         "refinery-ops-health",
		PluginSlug: ModuleSlug,
		Slot:       extsdk.UISlotSettingsOpsSection,
		Title:      map[string]string{"en": "Document Refinery", "zh-CN": "文档精炼引擎"},
		Order:      50,
		Props: map[string]any{
			"capability":  "refinery",
			"render_tier": "l1_native",
		},
	})

	// 7. Dynamic plugin probe route under /api/v1/ext/routes/ext-refinery (auto-unmounts to 404).
	s.MountRoute("/api/v1/ext/routes/"+ModuleSlug, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		configured, healthy := svc.SidecarStatus(r.Context())
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"plugin":             ModuleSlug,
			"status":             "active",
			"sidecar_configured": configured,
			"sidecar_healthy":    healthy,
		})
	}))

	// 8. Optional HTTP Huma route registrar hook supplied by composition root (keeps modules/refinery huma-free).
	if p.cfg.MountHTTP != nil {
		if err := p.cfg.MountHTTP(s, svc, qEmb); err != nil {
			return fmt.Errorf("refinery plugin mount HTTP: %w", err)
		}
	}
	return nil
}

func (p *Plugin) bindEventSubscriptions(s *extruntime.Scope, svc *RefineryService) {
	type fileEventPayload struct {
		SpaceSlug string `json:"space_slug"`
		RelPath   string `json:"rel_path"`
	}

	handleDeleted := func(ctx context.Context, raw []byte) {
		var payload fileEventPayload
		if json.Unmarshal(raw, &payload) != nil || strings.TrimSpace(payload.SpaceSlug) == "" || strings.TrimSpace(payload.RelPath) == "" {
			return
		}
		_ = svc.DeleteRefinedMirror(ctx, payload.SpaceSlug, payload.RelPath)
	}

	handleUpserted := func(ctx context.Context, raw []byte) {
		if !p.cfg.AutoRefineOnEvents {
			return
		}
		var payload fileEventPayload
		if json.Unmarshal(raw, &payload) != nil || strings.TrimSpace(payload.SpaceSlug) == "" || strings.TrimSpace(payload.RelPath) == "" {
			return
		}
		if svc.resolveVFSBridge() == nil {
			return
		}
		rCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		if _, err := svc.RefineFile(rCtx, payload.SpaceSlug, payload.RelPath); err != nil {
			slog.Warn("ext-refinery event-driven refine failed", "space", payload.SpaceSlug, "path", payload.RelPath, "error", err)
		}
	}

	// Subscribe on Cordis Scope EventBus (automatically disposed in LIFO).
	s.OnEvent(extsdk.EventVFSFileDeleted, func(ctx context.Context, evt *extsdk.DomainEvent) error {
		if evt != nil {
			handleDeleted(ctx, evt.Data)
		}
		return nil
	})
	if p.cfg.AutoRefineOnEvents {
		s.OnEvent(extsdk.EventVFSFileUpserted, func(ctx context.Context, evt *extsdk.DomainEvent) error {
			if evt != nil {
				handleUpserted(ctx, evt.Data)
			}
			return nil
		})
		s.OnEvent("vfs.file.restored", func(ctx context.Context, evt *extsdk.DomainEvent) error {
			if evt != nil {
				handleUpserted(ctx, evt.Data)
			}
			return nil
		})
	}

	// Subscribe on platform EventBus only when the Cordis EventBus is not already bridged to it
	// (avoids duplicate delivery once the host unifies drivers.EventBus <-> Container.Events()).
	if p.cfg.EventBus != nil && (s.Container() == nil || !s.Container().Events().IsBridgedTo(p.cfg.EventBus)) {
		if sub, err := p.cfg.EventBus.Subscribe(extsdk.EventVFSFileDeleted, func(eCtx context.Context, ev drivers.Event) {
			handleDeleted(eCtx, ev.Data)
		}); err == nil && sub != nil {
			s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
		}
		if p.cfg.AutoRefineOnEvents {
			for _, topic := range []string{extsdk.EventVFSFileUpserted, "vfs.file.restored"} {
				if sub, err := p.cfg.EventBus.Subscribe(topic, func(eCtx context.Context, ev drivers.Event) {
					handleUpserted(eCtx, ev.Data)
				}); err == nil && sub != nil {
					s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
				}
			}
		}
	}
}

func (p *Plugin) bindJobHandlers(s *extruntime.Scope, svc *RefineryService) {
	handlePayload := func(jCtx context.Context, jobID string, raw json.RawMessage) error {
		var payload struct {
			SpaceSlug      string          `json:"space_slug"`
			RelPath        string          `json:"rel_path"`
			SpaceID        string          `json:"space_id"`
			Tier           string          `json:"tier"`
			Force          bool            `json:"force"`
			OCR            bool            `json:"ocr"`
			SourceProvider string          `json:"source_provider"`
			SourceKind     string          `json:"source_kind"`
			SourceURI      string          `json:"source_uri"`
			SourceRev      string          `json:"source_rev"`
			RelPathHint    string          `json:"rel_path_hint"`
			Chunks         []DocumentChunk `json:"chunks"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return fmt.Errorf("refinery: invalid payload: %w", err)
		}
		if strings.TrimSpace(payload.SpaceSlug) != "" && strings.TrimSpace(payload.RelPath) != "" {
			_, err := svc.RefineFileWithOptions(jCtx, strings.TrimSpace(payload.SpaceSlug), strings.TrimSpace(payload.RelPath), RefineOptions{
				Tier:  strings.TrimSpace(payload.Tier),
				Force: payload.Force,
				OCR:   payload.OCR,
				JobID: jobID,
			})
			return err
		}
		if strings.TrimSpace(payload.SpaceID) != "" && strings.TrimSpace(payload.SourceURI) != "" {
			return svc.IndexPolymorphicChunks(jCtx, PolymorphicIndexInput{
				SpaceID:        strings.TrimSpace(payload.SpaceID),
				SourceProvider: strings.TrimSpace(payload.SourceProvider),
				SourceKind:     strings.TrimSpace(payload.SourceKind),
				SourceURI:      strings.TrimSpace(payload.SourceURI),
				SourceRev:      strings.TrimSpace(payload.SourceRev),
				RelPathHint:    strings.TrimSpace(payload.RelPathHint),
				Chunks:         payload.Chunks,
			})
		}
		return fmt.Errorf("refinery: payload requires (space_slug, rel_path) or (space_id, source_uri)")
	}

	s.RegisterJob("default", "kb.refine_file", func(jCtx context.Context, job extsdk.JobMessage) error {
		return handlePayload(jCtx, job.ID, job.Payload)
	})

	if p.cfg.JobPool != nil {
		qHandler := func(jCtx context.Context, job *platformjobs.Job) error {
			return handlePayload(jCtx, job.ID, job.Payload)
		}
		p.cfg.JobPool.RegisterQueue(platformjobs.QueueRefinery, qHandler)
		p.cfg.JobPool.RegisterQueue("refinery_fast", qHandler)
		p.cfg.JobPool.RegisterQueue("refinery_heavy", qHandler)
	}
}

func (p *Plugin) registerTools(s *extruntime.Scope, svc *RefineryService) {
	s.RegisterTool(extsdk.ToolSpec{
		Name:           "refinery.status",
		Title:          "Refinery Status",
		Description:    "Check document refinery sidecar health and optional per-space indexing counts.",
		PluginSlug:     ModuleSlug,
		RiskLevel:      extsdk.RiskL0,
		ReadOnly:       true,
		RequiredScopes: []string{"space:read"},
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"space_slug": map[string]any{"type": "string"},
			},
		},
	}, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		var args struct {
			SpaceSlug string `json:"space_slug"`
		}
		_ = json.Unmarshal(req.Arguments, &args)
		spaceSlug := strings.TrimSpace(args.SpaceSlug)
		if spaceSlug == "" {
			spaceSlug = strings.TrimSpace(req.SpaceSlug)
		}
		if spaceSlug != "" && svc.resolveVFSBridge() != nil {
			st, err := svc.GetRefineryStatus(ctx, spaceSlug)
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			raw, _ := json.Marshal(st)
			return &extsdk.ToolResult{Content: fmt.Sprintf("Refinery status for %s: indexed=%d pending=%d failed=%d", st.SpaceSlug, st.Counts.Indexed, st.Counts.Pending, st.Counts.Failed), Data: raw}, nil
		}
		configured, healthy := svc.SidecarStatus(ctx)
		raw, _ := json.Marshal(map[string]any{
			"sidecar_configured": configured,
			"sidecar_healthy":    healthy,
		})
		return &extsdk.ToolResult{Content: fmt.Sprintf("Refinery sidecar configured=%v healthy=%v", configured, healthy), Data: raw}, nil
	})

	s.RegisterTool(extsdk.ToolSpec{
		Name:           "refinery.extract_markdown",
		Title:          "Extract Document Markdown",
		Description:    "Parse inline text/HTML/CSV/JSON or a VFS file into clean Canonical IR v1 Markdown.",
		PluginSlug:     ModuleSlug,
		RiskLevel:      extsdk.RiskL0,
		ReadOnly:       true,
		RequiredScopes: []string{"space:read"},
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"space_slug": map[string]any{"type": "string"},
				"path":       map[string]any{"type": "string"},
				"content":    map[string]any{"type": "string"},
				"mime_type":  map[string]any{"type": "string"},
			},
		},
	}, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		var args struct {
			SpaceSlug string `json:"space_slug"`
			Path      string `json:"path"`
			Content   string `json:"content"`
			MimeType  string `json:"mime_type"`
		}
		_ = json.Unmarshal(req.Arguments, &args)
		if args.Content != "" {
			relPath := strings.TrimSpace(args.Path)
			if relPath == "" {
				relPath = "inline.txt"
			}
			res, err := svc.ExtractDocument(ctx, ParseRequest{
				SpaceSlug: strings.TrimSpace(args.SpaceSlug),
				RelPath:   relPath,
				MimeType:  strings.TrimSpace(args.MimeType),
				Data:      []byte(args.Content),
			}, RefineOptions{})
			if err != nil {
				return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
			}
			md := ""
			if res.IR != nil {
				md = res.IR.RenderMarkdown()
			}
			raw, _ := json.Marshal(res)
			return &extsdk.ToolResult{Content: md, Data: raw}, nil
		}
		spaceSlug := strings.TrimSpace(args.SpaceSlug)
		if spaceSlug == "" {
			spaceSlug = strings.TrimSpace(req.SpaceSlug)
		}
		if spaceSlug == "" || strings.TrimSpace(args.Path) == "" {
			return &extsdk.ToolResult{IsError: true, Content: "content or (space_slug, path) is required"}, nil
		}
		view, err := svc.GetRefinedFile(ctx, spaceSlug, strings.TrimSpace(args.Path), "markdown")
		if err != nil {
			return &extsdk.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		raw, _ := json.Marshal(view)
		return &extsdk.ToolResult{Content: view.Markdown, Data: raw}, nil
	})
}
