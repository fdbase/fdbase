package aiwiring

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/compose/toolproviders"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/refinery"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Deps groups microkernel and core runtime dependencies needed to construct FDBase's native Go
// AI runtime, composite tool registry, Agent Room runner bridge, and KB embedder.
// Optional workspace modules (projects, meetings, agentrooms, workflows, devstudio, gitkb, collab)
// are never hard-wired here; they are discovered dynamically at runtime via Cordis Container tokens,
// ToolRegistry, and ResolverRegistry.
type Deps struct {
	mu sync.RWMutex

	ResolveDefaultOrgID        func(ctx context.Context) string
	ResolveSpaceSlug           func(ctx context.Context, spaceID string) string
	PublicChannelAttrsResolver compose.PublicChannelAttrsResolver

	DataDir        string
	GatewayStore   *gateway.Store
	GatewayClient  *gateway.Client
	ConvStore      contracts.ConversationContextStore
	PiRunner       contracts.Runner
	RunnerRegistry *agent.RunnerRegistry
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

// SetConvStore attaches or replaces the optional ConversationContextStore safely after construction.
func (d *Deps) SetConvStore(store contracts.ConversationContextStore) {
	if d == nil {
		return
	}
	d.mu.Lock()
	d.ConvStore = store
	d.mu.Unlock()
}

func (d *Deps) convStore() contracts.ConversationContextStore {
	if d == nil {
		return nil
	}
	d.mu.RLock()
	s := d.ConvStore
	d.mu.RUnlock()
	return s
}

type dynamicConvSummaryStore struct{ deps *Deps }

func (s dynamicConvSummaryStore) UpdateConversationSummary(ctx context.Context, id, summaryText string) error {
	if cs := s.deps.convStore(); cs != nil {
		return cs.UpdateConversationSummary(ctx, id, summaryText)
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

func (d *Deps) kbEmbedder() *refinery.GatewayEmbedder {
	if d == nil {
		return nil
	}
	d.mu.RLock()
	emb := d.KBEmbedder
	d.mu.RUnlock()
	return emb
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
// the CompositeToolRegistry, multi-turn ContextProvider (history + dynamic ContextPackContributor
// + dynamic SkillCatalogReader + workspace summary), grounded zero-key local fallback, auto-summary
// persistence, and optional PiRPCRunner delegation for explicit engine="pi_rpc".
func BuildSmartConversationRunner(deps *Deps) contracts.Runner {
	if deps == nil {
		return agent.NewGatewayRunner(agent.GatewayRunnerConfig{})
	}
	sessionBase := ""
	if strings.TrimSpace(deps.DataDir) != "" {
		sessionBase = filepath.Join(deps.DataDir, "runtime", "sessions")
	}
	return agent.NewGatewayRunner(agent.GatewayRunnerConfig{
		Client:         deps.gatewayClient(),
		Tools:          BuildToolRegistry(deps),
		Context:        &fdbaseContextProvider{deps: deps},
		Store:          dynamicConvSummaryStore{deps: deps},
		PiRunner:       deps.PiRunner,
		SessionBaseDir: sessionBase,
	})
}

// BuildUnifiedConversationRunner wraps BuildSmartConversationRunner with RunnerRegistry dispatch
// so requests targeting a remote compute node or an explicit ACP/CLI engine route through
// RunnerRegistry (with space local_only enforcement), while default/native turns keep the full
// Go GatewayRunner + CompositeToolRegistry + zero-key local fallback behavior.
func BuildUnifiedConversationRunner(deps *Deps) contracts.Runner {
	smart := BuildSmartConversationRunner(deps)
	if deps == nil || deps.RunnerRegistry == nil {
		return smart
	}
	reg := deps.RunnerRegistry
	approver := BuildTierAHITLApprover(deps.ApprovalsSvc, deps.EventBus)
	return contracts.RunnerFunc(func(ctx context.Context, req contracts.RunRequest, emit func(contracts.RunEvent)) (contracts.RunResult, error) {
		if approver != nil && contracts.HITLApprovalFromContext(ctx) == nil {
			ctx = contracts.WithHITLApproval(ctx, approver)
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
// Core microkernel/foundation tools are registered immediately; optional workspace module tools
// (projects, meetings, workflows, gitkb, collab, devstudio, calendar) register themselves inside
// their own Cordis plugin Scopes when activated.
func BuildToolRegistry(deps *Deps) *compose.CompositeToolRegistry {
	if deps != nil && deps.CompositeTools != nil {
		return deps.CompositeTools
	}
	reg := compose.NewCompositeToolRegistryWithRuntime(deps.runtimeToolRegistry())
	if deps == nil {
		return reg
	}
	if deps.PublicChannelAttrsResolver != nil {
		reg.SetPublicChannelAttrsResolver(deps.PublicChannelAttrsResolver)
	}
	resolveSpaceSlug := func(ctx context.Context, inv contracts.ToolInvocation) string {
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
			emb := deps.kbEmbedder()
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
	reg.Register(&cordisResourceResolveProvider{
		core: &toolproviders.ResourceResolveProvider{
			KBVFS:       deps.KBVFS,
			Tables:      deps.TablesStore,
			Approvals:   deps.ApprovalsSvc,
			ConvStore:   deps.ConvStore,
			ExtRegistry: deps.ExtRegistry,
		},
		container:          deps.Container,
		extRegistry:        deps.ExtRegistry,
		publicChannelAttrs: deps.PublicChannelAttrsResolver,
	})

	deps.mu.Lock()
	deps.CompositeTools = reg
	deps.mu.Unlock()
	return reg
}

// DerivePublicChannelContext enforces DECISIONS #20 / L2-06 downgrade on both context-bound
// principals (auth.Principal and extsdk.Principal) and the returned extsdk.Principal whenever
// visibility denotes a space-wide public #channel ("space").
// For private/DM conversations it returns (ctx, base, false) unchanged.
func DerivePublicChannelContext(
	ctx context.Context,
	visibility, spaceID, spaceSlug string,
	base extsdk.Principal,
	publicScopeAttrs map[string]any,
) (context.Context, extsdk.Principal, bool) {
	if !extsdk.IsPublicChannelVisibility(visibility) {
		return ctx, base, false
	}
	if strings.TrimSpace(base.SpaceSlug) == "" && strings.TrimSpace(spaceSlug) != "" {
		base.SpaceSlug = strings.TrimSpace(spaceSlug)
	}
	derivedSDK := extsdk.DerivePublicChannelPrincipal(base, spaceID, publicScopeAttrs)
	outCtx := ctx
	if outCtx == nil {
		outCtx = context.Background()
	}
	if authP, ok := auth.PrincipalFromContext(outCtx); ok {
		outCtx = auth.WithPrincipal(outCtx, auth.DerivePublicChannelPrincipal(authP, spaceID, publicScopeAttrs))
	}
	outCtx = extsdk.WithPrincipal(outCtx, derivedSDK)
	return outCtx, derivedSDK, true
}

// cordisResourceResolveProvider wraps core ResourceResolveProvider and dynamically dispatches
// optional workspace/plugin URIs (projects, meetings, workflows, calendar, etc.) through
// Cordis Container.Resolvers() with zero compile-time module imports.
type cordisResourceResolveProvider struct {
	core               *toolproviders.ResourceResolveProvider
	container          *extruntime.Container
	extRegistry        *registry.Registry
	publicChannelAttrs compose.PublicChannelAttrsResolver
}

var _ compose.ToolProvider = (*cordisResourceResolveProvider)(nil)

func (p *cordisResourceResolveProvider) Name() string { return "resource_resolve" }
func (p *cordisResourceResolveProvider) Handles(toolName string) bool {
	return toolName == "resource_resolve"
}
func (p *cordisResourceResolveProvider) ListTools(ctx context.Context, req contracts.RunRequest) []contracts.ToolDef {
	return p.core.ListTools(ctx, req)
}

func (p *cordisResourceResolveProvider) Execute(ctx context.Context, inv contracts.ToolInvocation) (contracts.ToolResult, error) {
	if p.container != nil && p.container.Resolvers() != nil {
		var args struct {
			URI string `json:"uri"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		rawURI := strings.TrimSpace(args.URI)
		if parsed, err := extsdk.ParseURI(rawURI); err == nil {
			switch parsed.Kind {
			case "file", "table", "record", "approval", "request", "conversation":
				// Handled by core provider below.
			default:
				if p.container.Resolvers().HasProvider(parsed.Provider) {
					principal := extsdk.Principal{
						UserID:    inv.UserID,
						OrgID:     inv.OrgID,
						Role:      inv.UserRole,
						SpaceSlug: inv.SpaceSlug,
					}
					resolveCtx := ctx
					if extsdk.IsPublicChannelVisibility(inv.ConversationVisibility) {
						var publicAttrs map[string]any
						if p.publicChannelAttrs != nil {
							publicAttrs = p.publicChannelAttrs(ctx, inv.OrgID, inv.SpaceID)
						}
						resolveCtx, principal, _ = DerivePublicChannelContext(ctx, inv.ConversationVisibility, inv.SpaceID, inv.SpaceSlug, principal, publicAttrs)
					}
					res, rErr := p.container.Resolvers().Resolve(resolveCtx, principal, parsed)
					if rErr != nil && rErr != extruntime.ErrResolverNotFound {
						return contracts.ToolResult{IsError: true, Content: rErr.Error()}, nil
					}
					if res != nil {
						meta := map[string]any{
							"uri":        rawURI,
							"space_slug": parsed.Space,
							"provider":   parsed.Provider,
							"kind":       parsed.Kind,
							"target":     parsed.ResourceID,
							"resolved":   res,
						}
						if p.extRegistry != nil {
							if panels, err := p.extRegistry.PanelsForURI(rawURI); err == nil && len(panels) > 0 {
								meta["panels"] = panels
							}
							if actions, err := p.extRegistry.ActionsForURI(rawURI); err == nil && len(actions) > 0 {
								meta["actions"] = actions
							}
						}
						summary := strings.TrimSpace(res.Title)
						if summary == "" {
							summary = fmt.Sprintf("资源 `%s`", rawURI)
						}
						if snip := strings.TrimSpace(res.Summary); snip != "" {
							summary = fmt.Sprintf("%s: %s", summary, snip)
						}
						return contracts.ToolResult{
							Content:   summary,
							Citations: []contracts.CitationRef{{URI: rawURI, Title: res.Title, Kind: res.Kind, Snippet: summary}},
							Data:      contracts.FormatJSON(meta),
						}, nil
					}
				}
			}
		}
	}
	return p.core.Execute(ctx, inv)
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
