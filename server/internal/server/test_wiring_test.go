package server

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	apiagentrooms "github.com/realchendahuang/fdbase/server/internal/api/agentrooms"
	apiapprovals "github.com/realchendahuang/fdbase/server/internal/api/approvals"
	apiauth "github.com/realchendahuang/fdbase/server/internal/api/auth"
	apichannels "github.com/realchendahuang/fdbase/server/internal/api/channels"
	apicloudassets "github.com/realchendahuang/fdbase/server/internal/api/cloudassets"
	apicollab "github.com/realchendahuang/fdbase/server/internal/api/collab"
	apiconv "github.com/realchendahuang/fdbase/server/internal/api/conversations"
	apidevstudio "github.com/realchendahuang/fdbase/server/internal/api/devstudio"
	apiext "github.com/realchendahuang/fdbase/server/internal/api/extensions"
	apifabric "github.com/realchendahuang/fdbase/server/internal/api/fabric"
	apigateway "github.com/realchendahuang/fdbase/server/internal/api/gateway"
	apigitkb "github.com/realchendahuang/fdbase/server/internal/api/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	apimcp "github.com/realchendahuang/fdbase/server/internal/api/mcp"
	apimeetings "github.com/realchendahuang/fdbase/server/internal/api/meetings"
	apiops "github.com/realchendahuang/fdbase/server/internal/api/ops"
	apiprojects "github.com/realchendahuang/fdbase/server/internal/api/projects"
	apisearch "github.com/realchendahuang/fdbase/server/internal/api/search"
	apispaces "github.com/realchendahuang/fdbase/server/internal/api/spaces"
	apitables "github.com/realchendahuang/fdbase/server/internal/api/tables"
	apiworkflows "github.com/realchendahuang/fdbase/server/internal/api/workflows"
	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// TestDeps is a test-only convenience builder used exclusively by internal/server/*_test.go
// to wire all decomposed internal/api/* handlers and internal/compose/* services into NewRouter.
type TestDeps struct {
	Config              config.Config
	DBPool              *pgxpool.Pool
	Store               storage.Store
	HarnessInfo         func(ctx context.Context) HarnessProbeStatus
	Ops                 drivers.OpsProbe
	Auth                *auth.Service
	AuthEvents          *auth.EventHub
	OIDC                *auth.OIDCService
	Brand               *brand.Manager
	Gateway             *gateway.Store
	RunTokens           *gateway.RunTokenManager
	GatewayProxy        *gateway.ProxyHandler
	Conversations       *conversations.Service
	RunnerRegistry      *conversations.RunnerRegistry
	Compute             *compute.Service
	ComputeNodeHub      *bridge.ComputeNodeWSHub
	LocalModelProbe     func(ctx context.Context) []conversations.RemoteLocalModel
	KBVFS               *kb.VFSService
	KBRefinery          *kb.RefineryService
	KBSearch            *kb.SearchService
	KBEmbedder          *kb.GatewayEmbedder
	Tables              *tables.Store
	Approvals           *approvals.Service
	Workflows           *workflows.Service
	Projects            *projects.Service
	AgentRooms          *agentrooms.Service
	GitKB               *gitkb.Service
	Meetings            *meetings.Service
	ExtRegistry         *registry.Registry
	Container           *extruntime.Container
	WireHub             *extwire.Hub
	HasPGVector         bool
	RefineryEnabled     bool
	Collab              *collab.Service
	CloudAssets         *cloudassets.Service
	DevStudio           *devstudio.Service
	Channels            *channels.Service
	Metrics             *coreops.MetricsCollector
	DualLedger          *coreops.DualLedgerService
	SupportBundle       *coreops.SupportBundleService
	GDPR                *coreops.GDPRService
	Backups             *coreops.BackupManager
	Updates             *coreops.UpdateService
	HA                  *ha.ControlBus
	Jobs                *platformjobs.WorkerPool
	EventBus            drivers.EventBus
	SetSpaceModelPolicy func(ctx context.Context, spaceID, policy string) error
}

// NewTestRouter wires all 20 domain api/* handlers and compose/* services around NewRouter for E2E tests.
func NewTestRouter(d TestDeps) (chi.Router, huma.API) {
	authEvents := d.AuthEvents
	if authEvents == nil {
		authEvents = auth.NewEventHub()
	}

	pool := d.DBPool
	if pool == nil && d.Tables != nil {
		pool = d.Tables.Pool()
	}
	if pool == nil && d.KBVFS != nil {
		pool = d.KBVFS.Pool()
	}
	if pool == nil && d.Approvals != nil {
		pool = d.Approvals.Pool()
	}
	auditSvc := coreops.NewAuditService(pool)

	if pgStore, ok := d.Store.(*storage.PostgresStore); ok && pgStore != nil {
		var hookScope *extruntime.Scope
		if d.Container != nil {
			hookScope = d.Container.RootScope().Fork("test:space-hooks", extsdk.ScopeLevelHost)
		}
		deferUnsub := func(unsub func()) {
			if hookScope != nil && unsub != nil {
				hookScope.Defer(func(context.Context) error {
					unsub()
					return nil
				})
			}
		}
		if d.KBVFS != nil {
			deferUnsub(pgStore.RegisterSpaceFileLookup(d.KBVFS))
			deferUnsub(pgStore.RegisterSpaceInUseGuard("kb", d.KBVFS.HasSpaceFiles))
		}
		if d.Conversations != nil {
			deferUnsub(pgStore.RegisterSpaceInUseGuard("conversations", d.Conversations.HasSpaceConversations))
		}
		if d.Tables != nil {
			deferUnsub(pgStore.RegisterSpaceInUseGuard("tables", d.Tables.HasSpaceTables))
			deferUnsub(pgStore.RegisterSpaceDeleteHook("tables", d.Tables.OnSpaceDelete))
		}
		if d.Projects != nil {
			deferUnsub(pgStore.RegisterSpaceInUseGuard("projects", d.Projects.HasSpaceProjects))
		}
		if d.Meetings != nil {
			deferUnsub(pgStore.RegisterSpaceInUseGuard("meetings", d.Meetings.HasSpaceMeetings))
		}
		if d.Workflows != nil {
			deferUnsub(pgStore.RegisterSpaceInUseGuard("workflows", d.Workflows.HasSpaceWorkflows))
		}
		if d.CloudAssets != nil {
			deferUnsub(pgStore.RegisterSpaceInUseGuard("cloudassets", d.CloudAssets.HasSpaceAssetStores))
		}
		if d.GitKB != nil {
			deferUnsub(pgStore.RegisterSpaceInUseGuard("gitkb", d.GitKB.HasSpaceRepositories))
		}
	}

	computeSvc := d.Compute
	if computeSvc == nil && d.DevStudio != nil {
		computeSvc = d.DevStudio.Compute()
	}
	if computeSvc == nil && pool != nil {
		computeSvc = compute.NewService(compute.Config{Pool: pool, EventBus: d.EventBus})
	}

	revokeUserNodes := func(ctx context.Context, orgID, userID, reason string, closeCode int) {
		userID = strings.TrimSpace(userID)
		if userID == "" {
			return
		}
		if d.RunTokens != nil {
			d.RunTokens.RevokeUser(userID)
		}
		if computeSvc != nil {
			if _, err := computeSvc.RevokeNodesByOwner(ctx, orgID, userID); err != nil {
				slog.Warn("failed to revoke user compute nodes during auth cascade", "user_id", userID, "error", err)
			}
		}
		if d.ComputeNodeHub != nil {
			d.ComputeNodeHub.DisconnectUser(userID, closeCode, reason)
		}
	}

	revokeUserCascade := func(ctx context.Context, orgID, userID, reason string, closeCode int) {
		userID = strings.TrimSpace(userID)
		if userID == "" {
			return
		}
		revokeUserNodes(ctx, orgID, userID, reason, closeCode)
		if d.Conversations != nil {
			d.Conversations.BroadcastAuthRevoked(userID)
		}
		authEvents.BroadcastAuthRevoked(userID, reason)
		if d.HA != nil {
			_ = d.HA.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventAuthRevoked,
				OrgID:  orgID,
				UserID: userID,
				Reason: reason,
			})
		}
	}

	var enrollPairNode func(ctx context.Context, in apiauth.EnrollPairNodeInput) (*apiauth.EnrollPairNodeResult, error)
	if computeSvc != nil {
		enrollPairNode = func(ctx context.Context, in apiauth.EnrollPairNodeInput) (*apiauth.EnrollPairNodeResult, error) {
			res, err := computeSvc.EnrollComputeNode(ctx, compute.EnrollComputeNodeInput{
				OrgID:        in.OrgID,
				ActorUserID:  in.ActorUserID,
				ActorRole:    in.ActorRole,
				Scope:        compute.NodeScopePersonal,
				Slug:         in.Slug,
				Name:         in.Name,
				Kind:         compute.NodeKindDesktopLocal,
				Transport:    compute.NodeTransportReverseWS,
				Capabilities: in.Capabilities,
			})
			if err != nil {
				return nil, err
			}
			if res.TokenRotated && res.Node != nil {
				if d.ComputeNodeHub != nil {
					d.ComputeNodeHub.DisconnectNode(res.Node.Slug, int(bridge.StatusCodeAuthRevoked), "node_token_rotated")
				}
				if d.HA != nil {
					_ = d.HA.Publish(ctx, ha.ControlSignal{
						Type:     ha.EventNodeRevoked,
						OrgID:    in.OrgID,
						NodeSlug: res.Node.Slug,
						Reason:   "node_token_rotated",
					})
				}
			}
			return &apiauth.EnrollPairNodeResult{
				Node:      res.Node,
				NodeToken: res.NodeToken,
			}, nil
		}
	}

	dashboardSvc := &compose.DashboardService{
		Auth:       d.Auth,
		Store:      d.Store,
		DualLedger: d.DualLedger,
		Jobs:       d.Jobs,
		Backups:    d.Backups,
	}
	searchSvc := &compose.SearchService{
		Auth:          d.Auth,
		Store:         d.Store,
		KBVFS:         d.KBVFS,
		KBSearch:      d.KBSearch,
		KBEmbedder:    d.KBEmbedder,
		Tables:        d.Tables,
		Approvals:     d.Approvals,
		Conversations: d.Conversations,
		Projects:      d.Projects,
		Meetings:      d.Meetings,
		Workflows:     d.Workflows,
		DevStudio:     d.DevStudio,
		Collab:        d.Collab,
		ExtRegistry:   d.ExtRegistry,
		Container:     d.Container,
	}
	var toolReg *extruntime.ToolRegistry
	if d.Container != nil {
		toolReg = d.Container.Tools()
	}
	mcpSvc := compose.NewMCPService(compose.MCPService{
		Auth:           d.Auth,
		Store:          d.Store,
		Gateway:        d.Gateway,
		KBSearch:       d.KBSearch,
		Tables:         d.Tables,
		Approvals:      d.Approvals,
		RunnerRegistry: d.RunnerRegistry,
		ToolRegistry:   toolReg,
	})

	var probeASR apiops.ASRStatusProbe
	if d.Meetings != nil {
		probeASR = func(ctx context.Context, orgID string) (bool, string, string) {
			_, st := d.Meetings.ResolveASR(ctx, orgID)
			return st.Configured, st.Source, st.Model
		}
	}

	var gwProxyHandler http.Handler
	if d.GatewayProxy != nil {
		gwProxyHandler = d.GatewayProxy
	}

	registrars := []httpx.RouteRegistrar{
		&apiauth.Handler{
			SetupToken:        d.Config.SetupToken,
			PublicURL:         d.Config.PublicURL,
			TrustedProxies:    d.Config.TrustedProxies,
			Auth:              d.Auth,
			AuthEvents:        authEvents,
			OIDC:              d.OIDC,
			Brand:             d.Brand,
			Store:             d.Store,
			KBVFS:             d.KBVFS,
			Gateway:           d.Gateway,
			Audit:             auditSvc,
			OnRevokeUser:      revokeUserCascade,
			OnRevokeUserNodes: revokeUserNodes,
			OnRoleUpdated: func(ctx context.Context, orgID, userID, _ string) {
				if d.HA != nil && strings.TrimSpace(userID) != "" {
					_ = d.HA.Publish(ctx, ha.ControlSignal{
						Type:   ha.EventAuthRevoked,
						OrgID:  orgID,
						UserID: userID,
						Reason: "role_updated",
					})
				}
			},
			EnrollPairNode: enrollPairNode,
		},
		&apigateway.Handler{
			Auth:            d.Auth,
			Store:           d.Store,
			Gateway:         d.Gateway,
			RunTokens:       d.RunTokens,
			Audit:           auditSvc,
			SetupToken:      d.Config.SetupToken,
			ListenPort:      d.Config.Port,
			AllowPrivateLAN: d.Config.GatewayAllowPrivateLAN,
		},
		&apifabric.Handler{
			Port:            d.Config.Port,
			Auth:            d.Auth,
			Store:           d.Store,
			Gateway:         d.Gateway,
			Audit:           auditSvc,
			Compute:         computeSvc,
			RunnerRegistry:  d.RunnerRegistry,
			ComputeNodeHub:  d.ComputeNodeHub,
			LocalModelProbe: d.LocalModelProbe,
			HA:              d.HA,
		},
		&apiconv.Handler{
			Auth:          d.Auth,
			Store:         d.Store,
			Gateway:       d.Gateway,
			Audit:         auditSvc,
			Conversations: d.Conversations,
			AgentRooms:    d.AgentRooms,
			Compute:       computeSvc,
			HA:            d.HA,
			CheckProjectAccess: func(ctx context.Context, projectID, spaceID string) error {
				return apiprojects.CheckProjectIDAccess(ctx, d.Auth, d.Projects, projectID, spaceID)
			},
		},
		&apiagentrooms.Handler{
			Auth:          d.Auth,
			Store:         d.Store,
			AgentRooms:    d.AgentRooms,
			Conversations: d.Conversations,
		},
		&apispaces.Handler{
			Auth:                d.Auth,
			Store:               d.Store,
			Audit:               auditSvc,
			KBVFS:               d.KBVFS,
			KBRefinery:          d.KBRefinery,
			KBSearch:            d.KBSearch,
			KBEmbedder:          d.KBEmbedder,
			Jobs:                d.Jobs,
			SetSpaceModelPolicy: d.SetSpaceModelPolicy,
		},
		&apigitkb.Handler{
			Auth:  d.Auth,
			Store: d.Store,
			GitKB: d.GitKB,
		},
		&apicloudassets.Handler{
			Auth:        d.Auth,
			Store:       d.Store,
			CloudAssets: d.CloudAssets,
		},
		&apitables.Handler{
			Auth:     d.Auth,
			Store:    d.Store,
			Tables:   d.Tables,
			Gateway:  d.Gateway,
			KBVFS:    d.KBVFS,
			KBSearch: d.KBSearch,
		},
		&apiapprovals.Handler{
			PublicURL:  d.Config.PublicURL,
			Auth:       d.Auth,
			Store:      d.Store,
			Approvals:  d.Approvals,
			Tables:     d.Tables,
			KBVFS:      d.KBVFS,
			KBRefinery: d.KBRefinery,
			HA:         d.HA,
			Jobs:       d.Jobs,
		},
		&apiworkflows.Handler{
			Auth:      d.Auth,
			Store:     d.Store,
			Workflows: d.Workflows,
			DevStudio: d.DevStudio,
		},
		&apichannels.Handler{
			Auth:     d.Auth,
			Channels: d.Channels,
		},
		&apiprojects.Handler{
			Auth:       d.Auth,
			Store:      d.Store,
			Projects:   d.Projects,
			KBSearch:   d.KBSearch,
			KBEmbedder: d.KBEmbedder,
		},
		&apimeetings.Handler{
			Auth:     d.Auth,
			Store:    d.Store,
			Meetings: d.Meetings,
			KBVFS:    d.KBVFS,
			Tables:   d.Tables,
			Projects: d.Projects,
		},
		&apicollab.Handler{
			Auth:          d.Auth,
			Store:         d.Store,
			Collab:        d.Collab,
			Tables:        d.Tables,
			Conversations: d.Conversations,
			Approvals:     d.Approvals,
			CheckURIProjectAccess: func(ctx context.Context, rawURI string, write bool) error {
				return apiprojects.CheckCollabURIProjectAccess(ctx, d.Auth, d.Projects, rawURI, write)
			},
			ResolveURITitle: func(ctx context.Context, parsed extsdk.ResourceURI) string {
				if (parsed.Provider == "projects" || parsed.Provider == "ext:projects") && parsed.Kind == "project" && d.Projects != nil {
					if proj, err := d.Projects.GetProject(ctx, parsed.ResourceID); err == nil {
						return proj.Name
					}
				}
				if (parsed.Provider == "meetings" || parsed.Provider == "ext:meetings") && parsed.Kind == "meeting" && d.Meetings != nil {
					if m, err := d.Meetings.GetMeeting(ctx, parsed.ResourceID); err == nil {
						return m.Title
					}
				}
				return ""
			},
		},
		&apiext.Handler{
			Auth:            d.Auth,
			ExtRegistry:     d.ExtRegistry,
			Container:       d.Container,
			WireHub:         d.WireHub,
			Channels:        d.Channels,
			DevStudio:       d.DevStudio,
			Profile:         d.Config.Profile,
			HasPGVector:     d.HasPGVector,
			RefineryEnabled: d.RefineryEnabled,
		},
		&apidevstudio.Handler{
			PublicURL:      d.Config.PublicURL,
			TrustedProxies: d.Config.TrustedProxies,
			Auth:           d.Auth,
			Store:     d.Store,
			DevStudio: d.DevStudio,
			Tables:    d.Tables,
			KBVFS:     d.KBVFS,
			Workflows: d.Workflows,
		},
		&apiops.Handler{
			DataDir:       d.Config.DataDir,
			Auth:          d.Auth,
			Audit:         auditSvc,
			DualLedger:    d.DualLedger,
			Dashboard:     dashboardSvc,
			GDPR:          d.GDPR,
			Backups:       d.Backups,
			Updates:       d.Updates,
			SupportBundle: d.SupportBundle,
			Jobs:          d.Jobs,
			HA:            d.HA,
			Gateway:       d.Gateway,
			RunTokens:     d.RunTokens,
			Conversations: d.Conversations,
			Channels:      d.Channels,
			ProbeASR:      probeASR,
		},
		&apisearch.Handler{Service: searchSvc},
		&apimcp.Handler{Service: mcpSvc},
	}

	shellCfg := ShellConfig{
		Config:       d.Config,
		Store:        d.Store,
		HarnessInfo:  d.HarnessInfo,
		Ops:          d.Ops,
		Auth:         d.Auth,
		OIDC:         d.OIDC,
		Brand:        d.Brand,
		GatewayProxy: gwProxyHandler,
		Metrics:      d.Metrics,
		Updates:      d.Updates,
		HA:              d.HA,
		EventBus:        d.EventBus,
		Approvals:       d.Approvals,
		ExtRegistry:     d.ExtRegistry,
		Container:       d.Container,
		HasPGVector:     d.HasPGVector,
		RefineryEnabled: d.RefineryEnabled,
		HACallbacks: HACallbacks{
			OnAuthRevoked: func(sig ha.ControlSignal) {
				if d.Auth != nil {
					d.Auth.InvalidateUser(sig.UserID)
				}
				if sig.Reason == "role_updated" {
					return
				}
				if d.RunTokens != nil {
					d.RunTokens.RevokeUser(sig.UserID)
				}
				if d.Conversations != nil {
					d.Conversations.BroadcastAuthRevoked(sig.UserID)
				}
				authEvents.BroadcastAuthRevoked(sig.UserID, sig.Reason)
				if computeSvc != nil {
					go func(orgID, userID string) {
						rCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
						defer cancel()
						_, _ = computeSvc.RevokeNodesByOwner(rCtx, orgID, userID)
					}(sig.OrgID, sig.UserID)
				}
				if d.ComputeNodeHub != nil {
					closeCode := int(bridge.StatusCodeAuthRevoked)
					if sig.Reason == "user_disabled" {
						closeCode = int(bridge.StatusCodeUserDisabled)
					}
					d.ComputeNodeHub.DisconnectUser(sig.UserID, closeCode, sig.Reason)
				}
			},
			OnNodeRevoked: func(sig ha.ControlSignal) {
				if d.ComputeNodeHub != nil {
					d.ComputeNodeHub.DisconnectNode(sig.NodeSlug, int(bridge.StatusCodeAuthRevoked), sig.Reason)
				}
			},
			OnRunCancel: func(sig ha.ControlSignal) {
				if d.Conversations == nil {
					return
				}
				go func(convID string) {
					abortCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
					defer cancel()
					_ = d.Conversations.AbortConversation(abortCtx, convID)
				}(sig.ConvID)
			},
			OnKillSwitch: func(sig ha.ControlSignal) {
				if d.Conversations == nil {
					return
				}
				go func(orgID string) {
					ksCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
					defer cancel()
					_, _ = d.Conversations.KillSwitchAll(ksCtx, orgID)
				}(sig.OrgID)
			},
		},
	}

	return NewRouter(shellCfg, registrars...)
}
