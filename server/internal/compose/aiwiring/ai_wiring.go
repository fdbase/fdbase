package aiwiring

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/compose/toolproviders"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

// Deps groups all microkernel and optional module dependencies needed to construct
// FDBase's native Go AI runtime, tool registry, Agent Rooms turn executor, and KB embedder.
// Any optional module field may be nil or attached after initialization via AttachModules.
type Deps struct {
	mu sync.RWMutex

	ResolveDefaultOrgID func(ctx context.Context) string
	ResolveSpaceSlug    func(ctx context.Context, spaceID string) string

	DataDir        string
	GatewayStore   *gateway.Store
	GatewayClient  *gateway.Client
	ConvStore      conversations.Store
	ConvHub        *conversations.Hub
	PiRunner       conversations.Runner
	RunnerRegistry *conversations.RunnerRegistry
	KBVFS          *kb.VFSService
	KBSearch       *kb.SearchService
	KBEmbedder     *refinery.GatewayEmbedder
	TablesStore    *tables.Store
	ApprovalsSvc   *approvals.Service
	ExtRegistry    *registry.Registry
	Container      *extruntime.Container
	ToolRegistry   *extruntime.ToolRegistry
	CompositeTools *compose.CompositeToolRegistry
	EventBus       drivers.EventBus

	// Optional Tier-B modules (may be supplied upfront or bound later via AttachModules / AttachNativeModules).
	ProjectsSvc  *projects.Service
	MeetingsSvc  *meetings.Service
	WorkflowsSvc *workflows.Service
	DevStudioSvc *devstudio.Service
	GitKBSvc     *gitkb.Service
	CollabSvc    *collab.Service
}

// AttachModules safely binds optional Tier-B module services after microkernel bootstrap
// (useful when conversations.Service is initialized before optional modules finish Start).
func (d *Deps) AttachModules(
	projectsSvc *projects.Service,
	meetingsSvc *meetings.Service,
	workflowsSvc *workflows.Service,
	devStudioSvc *devstudio.Service,
) {
	if d == nil {
		return
	}
	d.mu.Lock()
	if projectsSvc != nil {
		d.ProjectsSvc = projectsSvc
	}
	if meetingsSvc != nil {
		d.MeetingsSvc = meetingsSvc
	}
	if workflowsSvc != nil {
		d.WorkflowsSvc = workflowsSvc
	}
	if devStudioSvc != nil {
		d.DevStudioSvc = devStudioSvc
	}
	d.mu.Unlock()
}

// AttachNativeModules binds native Git and Collab services for zero-vector native tool access.
func (d *Deps) AttachNativeModules(gitKBSvc *gitkb.Service, collabSvc *collab.Service) {
	if d == nil {
		return
	}
	d.mu.Lock()
	if gitKBSvc != nil {
		d.GitKBSvc = gitKBSvc
	}
	if collabSvc != nil {
		d.CollabSvc = collabSvc
	}
	d.mu.Unlock()
}

func (d *Deps) snapshotNativeModules() (*gitkb.Service, *collab.Service) {
	if d == nil {
		return nil, nil
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.GitKBSvc, d.CollabSvc
}

func (d *Deps) runtimeToolRegistry() *extruntime.ToolRegistry {
	if d == nil {
		return nil
	}
	if d.ToolRegistry != nil {
		return d.ToolRegistry
	}
	if d.Container != nil {
		return d.Container.Tools()
	}
	return nil
}

// SetKBEmbedder attaches the GatewayEmbedder after construction so kb_search automatically
// activates PG17 RRF hybrid search whenever an embedding model is configured.
func (d *Deps) SetKBEmbedder(emb *refinery.GatewayEmbedder) {
	if d == nil {
		return
	}
	d.mu.Lock()
	d.KBEmbedder = emb
	d.mu.Unlock()
}

func (d *Deps) gatewayClient() *gateway.Client {
	if d == nil {
		return nil
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.GatewayClient == nil && d.GatewayStore != nil {
		d.GatewayClient = gateway.NewClient(d.GatewayStore)
	}
	return d.GatewayClient
}

func (d *Deps) snapshotModules() (*projects.Service, *meetings.Service, *workflows.Service, *devstudio.Service, *refinery.GatewayEmbedder) {
	if d == nil {
		return nil, nil, nil, nil, nil
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.ProjectsSvc, d.MeetingsSvc, d.WorkflowsSvc, d.DevStudioSvc, d.KBEmbedder
}

// BuildKBEmbedder creates an optional OpenAI-compatible GatewayEmbedder for refinery.RefineryService
// and hybrid RRF search. Gracefully degrades to FTS-only no-op when no embedding provider is configured.
func BuildKBEmbedder(deps *Deps) *refinery.GatewayEmbedder {
	if deps == nil {
		return refinery.NewGatewayEmbedder(refinery.GatewayEmbedderConfig{})
	}
	client := deps.gatewayClient()
	orgResolver := deps.ResolveDefaultOrgID
	emb := refinery.NewGatewayEmbedder(refinery.GatewayEmbedderConfig{
		Client:     client,
		ModelAlias: "embedding",
		OrgIDResolver: func(ctx context.Context) string {
			if orgResolver == nil {
				return ""
			}
			return orgResolver(ctx)
		},
	})
	deps.SetKBEmbedder(emb)
	return emb
}

// BuildSmartConversationRunner constructs FDBase's universal native Go GatewayRunner wired with
// the full 9-tool FDBase Tool Registry, multi-turn ContextProvider (history + Project Context Pack
// + enabled Skills + workspace summary), grounded zero-key local fallback, auto-summary persistence,
// and optional PiRPCRunner delegation for explicit engine="pi_rpc".
func BuildSmartConversationRunner(deps *Deps) conversations.Runner {
	if deps == nil {
		return conversations.NewGatewayRunner(conversations.GatewayRunnerConfig{})
	}
	sessionBase := ""
	if strings.TrimSpace(deps.DataDir) != "" {
		sessionBase = filepath.Join(deps.DataDir, "runtime", "sessions")
	}
	return conversations.NewGatewayRunner(conversations.GatewayRunnerConfig{
		Client:         deps.gatewayClient(),
		Tools:          BuildToolRegistry(deps),
		Context:        &fdbaseContextProvider{deps: deps},
		Store:          deps.ConvStore,
		PiRunner:       deps.PiRunner,
		SessionBaseDir: sessionBase,
	})
}

// BuildUnifiedConversationRunner wraps BuildSmartConversationRunner with RunnerRegistry dispatch
// so requests targeting a remote compute node or an explicit ACP/CLI engine route through
// RunnerRegistry (with space local_only enforcement), while default/native turns keep the full
// Go GatewayRunner + 9-tool registry + zero-key local fallback behavior.
func BuildUnifiedConversationRunner(deps *Deps) conversations.Runner {
	smart := BuildSmartConversationRunner(deps)
	if deps == nil || deps.RunnerRegistry == nil {
		return smart
	}
	reg := deps.RunnerRegistry
	approver := BuildTierAHITLApprover(deps.ApprovalsSvc, deps.EventBus)
	return conversations.RunnerFunc(func(ctx context.Context, req conversations.RunRequest, emit func(conversations.RunEvent)) (conversations.RunResult, error) {
		if approver != nil && conversations.HITLApprovalFromContext(ctx) == nil {
			ctx = conversations.WithHITLApproval(ctx, approver)
		}
		nodeSlug := strings.TrimSpace(req.ComputeNodeSlug)
		if nodeSlug == "" {
			nodeSlug = strings.TrimSpace(req.Actor.ComputeNodeSlug)
		}
		if nodeSlug == "" {
			nodeSlug = strings.TrimSpace(req.Run.ComputeNodeID)
		}
		engine := strings.ToLower(strings.TrimSpace(req.Run.Engine))
		if engine == "" {
			engine = strings.ToLower(strings.TrimSpace(req.Actor.Engine))
		}
		if nodeSlug != "" || strings.HasPrefix(engine, "acp:") || strings.HasPrefix(engine, "cli:") {
			return reg.Run(ctx, req, emit)
		}
		return smart.Run(ctx, req, emit)
	})
}

// BuildToolRegistry assembles FDBase's O(1) CompositeToolRegistry backed by Cordis ToolRegistry.
// Core microkernel tools are registered immediately; optional module tools are registered ONLY when
// their module plugin activates (either via Cordis plugin Scopes or when already present on deps).
func BuildToolRegistry(deps *Deps) *compose.CompositeToolRegistry {
	if deps != nil && deps.CompositeTools != nil {
		return deps.CompositeTools
	}
	reg := compose.NewCompositeToolRegistryWithRuntime(deps.runtimeToolRegistry())
	if deps == nil {
		return reg
	}
	resolveSpaceSlug := func(ctx context.Context, inv conversations.ToolInvocation) string {
		if s := strings.TrimSpace(inv.SpaceSlug); s != "" {
			return s
		}
		if deps.ResolveSpaceSlug != nil && strings.TrimSpace(inv.SpaceID) != "" {
			if slug := strings.TrimSpace(deps.ResolveSpaceSlug(ctx, inv.SpaceID)); slug != "" {
				return slug
			}
		}
		return "org-all"
	}
	normalizeURI := func(ctx context.Context, rawURI string, anchorMeta map[string]any) string {
		return normalizeVFSFileCitationURI(ctx, deps.KBVFS, rawURI, anchorMeta)
	}

	reg.Register(&toolproviders.KBProvider{
		Search: deps.KBSearch,
		VFS:    deps.KBVFS,
		GetEmbedder: func() contracts.QueryEmbedder {
			_, _, _, _, emb := deps.snapshotModules()
			if emb == nil {
				return nil
			}
			return emb
		},
		ResolveSpaceSlug: resolveSpaceSlug,
		NormalizeURI:     normalizeURI,
	})
	reg.Register(&toolproviders.TablesProvider{
		Store:            deps.TablesStore,
		ResolveSpaceSlug: resolveSpaceSlug,
	})
	reg.Register(&toolproviders.ConversationsProvider{
		Store:            deps.ConvStore,
		ResolveSpaceSlug: resolveSpaceSlug,
	})
	reg.Register(&toolproviders.ApprovalsProvider{
		Service:          deps.ApprovalsSvc,
		ResolveSpaceSlug: resolveSpaceSlug,
	})
	reg.Register(&toolproviders.ResourceResolveProvider{
		KBVFS:       deps.KBVFS,
		Tables:      deps.TablesStore,
		Approvals:   deps.ApprovalsSvc,
		ConvStore:   deps.ConvStore,
		ExtRegistry: deps.ExtRegistry,
		GetProjects: func() *projects.Service { p, _, _, _, _ := deps.snapshotModules(); return p },
		GetMeetings: func() *meetings.Service { _, m, _, _, _ := deps.snapshotModules(); return m },
		GetWorkflow: func() *workflows.Service { _, _, w, _, _ := deps.snapshotModules(); return w },
	})

	projSvc, meetSvc, wfSvc, devSvc, _ := deps.snapshotModules()
	gitSvc, collabSvc := deps.snapshotNativeModules()
	if gitSvc != nil {
		reg.Register(&toolproviders.GitProvider{
			GetService:       func() *gitkb.Service { g, _ := deps.snapshotNativeModules(); return g },
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if meetSvc != nil {
		reg.Register(&toolproviders.MeetingsProvider{
			GetService:       func() *meetings.Service { _, m, _, _, _ := deps.snapshotModules(); return m },
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if projSvc != nil {
		reg.Register(&toolproviders.ProjectsProvider{
			GetService:       func() *projects.Service { p, _, _, _, _ := deps.snapshotModules(); return p },
			EvidenceFetcher:  deps.BuildProjectEvidenceFetcher,
			RenderPack:       RenderContextPackMarkdown,
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if collabSvc != nil {
		reg.Register(&toolproviders.CollabProvider{
			GetService:       func() *collab.Service { _, c := deps.snapshotNativeModules(); return c },
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if wfSvc != nil {
		reg.Register(&toolproviders.WorkflowsProvider{
			GetService:       func() *workflows.Service { _, _, w, _, _ := deps.snapshotModules(); return w },
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if devSvc != nil {
		reg.Register(&toolproviders.ExternalMCPProvider{
			GetService: func() *devstudio.Service { _, _, _, ds, _ := deps.snapshotModules(); return ds },
		})
	}

	deps.mu.Lock()
	deps.CompositeTools = reg
	deps.mu.Unlock()
	return reg
}

func normalizeLowerTrim(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= utf8.RuneSelf || (c >= 'A' && c <= 'Z') {
			return strings.ToLower(s)
		}
	}
	return s
}

func collapseWhitespace(s string) string {
	return strings.TrimSpace(strings.Join(strings.Fields(s), " "))
}

func clipRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}
