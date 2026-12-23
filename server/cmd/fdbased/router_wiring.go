package main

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
	"github.com/realchendahuang/fdbase/server/internal/core/channels"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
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
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type controlPlaneRuntime struct {
	cfg            config.Config
	pool           *pgxpool.Pool
	store          storage.Store
	opsProbe       drivers.OpsProbe
	authSvc        *auth.Service
	authEvents     *auth.EventHub
	oidcSvc        *auth.OIDCService
	brandMgr       *brand.Manager
	gwStore        *gateway.Store
	runTokens      *gateway.RunTokenManager
	gwProxy        http.Handler
	convSvc        *conversations.Service
	runnerRegistry *conversations.RunnerRegistry
	computeNodeHub *bridge.ComputeNodeWSHub
	kbVFS          *kb.VFSService
	kbRefinery     *kb.RefineryService
	kbSearch       *kb.SearchService
	kbEmbedder     *kb.GatewayEmbedder
	tablesStore    *tables.Store
	approvalSvc    *approvals.Service
	wfSvc          *workflows.Service
	projectsSvc    *projects.Service
	agentRoomsSvc  *agentrooms.Service
	gitKBSvc       *gitkb.Service
	meetingsSvc    *meetings.Service
	extRegistry     *registry.Registry
	cordisContainer *extruntime.Container
	wireHub         *extwire.Hub
	hasPGVector     bool
	refineryEnabled bool
	collabSvc       *collab.Service
	cloudAssetsSvc *cloudassets.Service
	devStudioSvc   *devstudio.Service
	channelsSvc    *channels.Service
	metrics        *coreops.MetricsCollector
	dualLedger     *coreops.DualLedgerService
	supportBundle  *coreops.SupportBundleService
	gdprSvc        *coreops.GDPRService
	backupMgr      *coreops.BackupManager
	updateSvc      *coreops.UpdateService
	haBus          *ha.ControlBus
	jobPool        *platformjobs.WorkerPool
	eventBus       drivers.EventBus
	setSpacePolicy func(ctx context.Context, spaceID, policy string) error
}

func buildControlPlaneRouter(rt controlPlaneRuntime) (chi.Router, huma.API) {
	authEvents := rt.authEvents
	if authEvents == nil {
		authEvents = auth.NewEventHub()
	}
	auditSvc := coreops.NewAuditService(rt.pool)

	revokeUserNodes := func(ctx context.Context, orgID, userID, reason string, closeCode int) {
		userID = strings.TrimSpace(userID)
		if userID == "" {
			return
		}
		if rt.runTokens != nil {
			rt.runTokens.RevokeUser(userID)
		}
		if rt.devStudioSvc != nil {
			if _, err := rt.devStudioSvc.RevokeNodesByOwner(ctx, orgID, userID); err != nil {
				slog.Warn("failed to revoke user compute nodes during auth cascade", "user_id", userID, "error", err)
			}
		}
		if rt.computeNodeHub != nil {
			rt.computeNodeHub.DisconnectUser(userID, closeCode, reason)
		}
	}

	revokeUserCascade := func(ctx context.Context, orgID, userID, reason string, closeCode int) {
		userID = strings.TrimSpace(userID)
		if userID == "" {
			return
		}
		revokeUserNodes(ctx, orgID, userID, reason, closeCode)
		if rt.convSvc != nil {
			rt.convSvc.BroadcastAuthRevoked(userID)
		}
		authEvents.BroadcastAuthRevoked(userID, reason)
		if rt.haBus != nil {
			if pubErr := rt.haBus.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventAuthRevoked,
				OrgID:  orgID,
				UserID: userID,
				Reason: reason,
			}); pubErr != nil {
				slog.Warn("failed to broadcast auth_revoked control signal", "user_id", userID, "error", pubErr)
			}
		}
	}

	var enrollPairNode func(ctx context.Context, in apiauth.EnrollPairNodeInput) (*apiauth.EnrollPairNodeResult, error)
	if rt.devStudioSvc != nil {
		enrollPairNode = func(ctx context.Context, in apiauth.EnrollPairNodeInput) (*apiauth.EnrollPairNodeResult, error) {
			res, err := rt.devStudioSvc.EnrollComputeNode(ctx, devstudio.EnrollComputeNodeInput{
				OrgID:        in.OrgID,
				ActorUserID:  in.ActorUserID,
				ActorRole:    in.ActorRole,
				Scope:        devstudio.NodeScopePersonal,
				Slug:         in.Slug,
				Name:         in.Name,
				Kind:         "desktop_local",
				Transport:    "reverse_ws",
				Capabilities: in.Capabilities,
			})
			if err != nil {
				return nil, err
			}
			return &apiauth.EnrollPairNodeResult{
				Node:      res.Node,
				NodeToken: res.NodeToken,
			}, nil
		}
	}

	// Cross-domain Compose services (zero pgxpool, zero huma/chi).
	dashboardSvc := &compose.DashboardService{
		Auth:       rt.authSvc,
		Store:      rt.store,
		DualLedger: rt.dualLedger,
		Jobs:       rt.jobPool,
		Backups:    rt.backupMgr,
	}
	searchSvc := &compose.SearchService{
		Auth:          rt.authSvc,
		Store:         rt.store,
		KBVFS:         rt.kbVFS,
		KBSearch:      rt.kbSearch,
		KBEmbedder:    rt.kbEmbedder,
		Tables:        rt.tablesStore,
		Approvals:     rt.approvalSvc,
		Conversations: rt.convSvc,
		Projects:      rt.projectsSvc,
		Meetings:      rt.meetingsSvc,
		Workflows:     rt.wfSvc,
		DevStudio:     rt.devStudioSvc,
		Collab:        rt.collabSvc,
		ExtRegistry:   rt.extRegistry,
		Container:     rt.cordisContainer,
	}
	var toolReg *extruntime.ToolRegistry
	if rt.cordisContainer != nil {
		toolReg = rt.cordisContainer.Tools()
	}
	mcpSvc := compose.NewMCPService(compose.MCPService{
		Auth:           rt.authSvc,
		Store:          rt.store,
		Gateway:        rt.gwStore,
		KBSearch:       rt.kbSearch,
		Tables:         rt.tablesStore,
		Approvals:      rt.approvalSvc,
		RunnerRegistry: rt.runnerRegistry,
		ToolRegistry:   toolReg,
	})
	if rt.cordisContainer != nil {
		rt.cordisContainer.RootScope().Defer(func(context.Context) error {
			mcpSvc.Close()
			return nil
		})
	}

	// Assemble all 20 domain HTTP adapters explicitly (no God Struct).
	var probeASR apiops.ASRStatusProbe
	if rt.meetingsSvc != nil {
		probeASR = func(ctx context.Context, orgID string) (bool, string, string) {
			_, st := rt.meetingsSvc.ResolveASR(ctx, orgID)
			return st.Configured, st.Source, st.Model
		}
	}

	registrars := []httpx.RouteRegistrar{
		&apiauth.Handler{
			SetupToken:        rt.cfg.SetupToken,
			PublicURL:         rt.cfg.PublicURL,
			Auth:              rt.authSvc,
			AuthEvents:        authEvents,
			OIDC:              rt.oidcSvc,
			Brand:             rt.brandMgr,
			Store:             rt.store,
			KBVFS:             rt.kbVFS,
			Gateway:           rt.gwStore,
			Audit:             auditSvc,
			OnRevokeUser:      revokeUserCascade,
			OnRevokeUserNodes: revokeUserNodes,
			EnrollPairNode:    enrollPairNode,
		},
		&apigateway.Handler{
			Auth:            rt.authSvc,
			Store:           rt.store,
			Gateway:         rt.gwStore,
			RunTokens:       rt.runTokens,
			Audit:           auditSvc,
			ListenPort:      rt.cfg.Port,
			AllowPrivateLAN: rt.cfg.GatewayAllowPrivateLAN,
		},
		&apifabric.Handler{
			Port:           rt.cfg.Port,
			Auth:           rt.authSvc,
			Store:          rt.store,
			Gateway:        rt.gwStore,
			DevStudio:      rt.devStudioSvc,
			RunnerRegistry: rt.runnerRegistry,
			ComputeNodeHub: rt.computeNodeHub,
			HA:             rt.haBus,
		},
		&apiconv.Handler{
			Auth:          rt.authSvc,
			Store:         rt.store,
			Gateway:       rt.gwStore,
			Conversations: rt.convSvc,
			AgentRooms:    rt.agentRoomsSvc,
			DevStudio:     rt.devStudioSvc,
			HA:            rt.haBus,
			CheckProjectAccess: func(ctx context.Context, projectID, spaceID string) error {
				return apiprojects.CheckProjectIDAccess(ctx, rt.authSvc, rt.projectsSvc, projectID, spaceID)
			},
		},
		&apiagentrooms.Handler{
			Auth:          rt.authSvc,
			Store:         rt.store,
			AgentRooms:    rt.agentRoomsSvc,
			Conversations: rt.convSvc,
		},
		&apispaces.Handler{
			Auth:                rt.authSvc,
			Store:               rt.store,
			KBVFS:               rt.kbVFS,
			KBRefinery:          rt.kbRefinery,
			KBSearch:            rt.kbSearch,
			KBEmbedder:          rt.kbEmbedder,
			Jobs:                rt.jobPool,
			SetSpaceModelPolicy: rt.setSpacePolicy,
		},
		&apigitkb.Handler{
			Auth:  rt.authSvc,
			Store: rt.store,
			GitKB: rt.gitKBSvc,
		},
		&apicloudassets.Handler{
			Auth:        rt.authSvc,
			Store:       rt.store,
			CloudAssets: rt.cloudAssetsSvc,
		},
		&apitables.Handler{
			Auth:     rt.authSvc,
			Store:    rt.store,
			Tables:   rt.tablesStore,
			Gateway:  rt.gwStore,
			KBVFS:    rt.kbVFS,
			KBSearch: rt.kbSearch,
		},
		&apiapprovals.Handler{
			PublicURL:  rt.cfg.PublicURL,
			Auth:       rt.authSvc,
			Store:      rt.store,
			Approvals:  rt.approvalSvc,
			Tables:     rt.tablesStore,
			KBVFS:      rt.kbVFS,
			KBRefinery: rt.kbRefinery,
			HA:         rt.haBus,
			Jobs:       rt.jobPool,
		},
		&apiworkflows.Handler{
			Auth:      rt.authSvc,
			Store:     rt.store,
			Workflows: rt.wfSvc,
			DevStudio: rt.devStudioSvc,
		},
		&apichannels.Handler{
			Auth:     rt.authSvc,
			Channels: rt.channelsSvc,
		},
		&apiprojects.Handler{
			Auth:       rt.authSvc,
			Store:      rt.store,
			Projects:   rt.projectsSvc,
			KBSearch:   rt.kbSearch,
			KBEmbedder: rt.kbEmbedder,
		},
		&apimeetings.Handler{
			Auth:     rt.authSvc,
			Store:    rt.store,
			Meetings: rt.meetingsSvc,
			KBVFS:    rt.kbVFS,
			Tables:   rt.tablesStore,
			Projects: rt.projectsSvc,
		},
		&apicollab.Handler{
			Auth:          rt.authSvc,
			Store:         rt.store,
			Collab:        rt.collabSvc,
			Tables:        rt.tablesStore,
			Conversations: rt.convSvc,
			Approvals:     rt.approvalSvc,
			CheckURIProjectAccess: func(ctx context.Context, rawURI string, write bool) error {
				return apiprojects.CheckCollabURIProjectAccess(ctx, rt.authSvc, rt.projectsSvc, rawURI, write)
			},
			ResolveURITitle: func(ctx context.Context, parsed extsdk.ResourceURI) string {
				if (parsed.Provider == "projects" || parsed.Provider == "ext:projects") && parsed.Kind == "project" && rt.projectsSvc != nil {
					if proj, err := rt.projectsSvc.GetProject(ctx, parsed.ResourceID); err == nil {
						return proj.Name
					}
				}
				if (parsed.Provider == "meetings" || parsed.Provider == "ext:meetings") && parsed.Kind == "meeting" && rt.meetingsSvc != nil {
					if m, err := rt.meetingsSvc.GetMeeting(ctx, parsed.ResourceID); err == nil {
						return m.Title
					}
				}
				return ""
			},
		},
		&apiext.Handler{
			Auth:            rt.authSvc,
			ExtRegistry:     rt.extRegistry,
			Container:       rt.cordisContainer,
			WireHub:         rt.wireHub,
			Channels:        rt.channelsSvc,
			DevStudio:       rt.devStudioSvc,
			Profile:         rt.cfg.Profile,
			HasPGVector:     rt.hasPGVector,
			RefineryEnabled: rt.refineryEnabled,
		},
		&apidevstudio.Handler{
			PublicURL: rt.cfg.PublicURL,
			Auth:      rt.authSvc,
			Store:     rt.store,
			DevStudio: rt.devStudioSvc,
			Tables:    rt.tablesStore,
			KBVFS:     rt.kbVFS,
			Workflows: rt.wfSvc,
		},
		&apiops.Handler{
			DataDir:       rt.cfg.DataDir,
			Auth:          rt.authSvc,
			Audit:         auditSvc,
			DualLedger:    rt.dualLedger,
			Dashboard:     dashboardSvc,
			GDPR:          rt.gdprSvc,
			Backups:       rt.backupMgr,
			Updates:       rt.updateSvc,
			SupportBundle: rt.supportBundle,
			Jobs:          rt.jobPool,
			HA:            rt.haBus,
			Gateway:       rt.gwStore,
			RunTokens:     rt.runTokens,
			Conversations: rt.convSvc,
			Channels:      rt.channelsSvc,
			ProbeASR:      probeASR,
		},
		&apisearch.Handler{Service: searchSvc},
		&apimcp.Handler{Service: mcpSvc},
	}

	var countPendingApprovals func(ctx context.Context, orgID string, allowedSpaceIDs []string, isAdmin bool) (int64, error)
	if rt.pool != nil {
		countPendingApprovals = func(ctx context.Context, orgID string, allowedSpaceIDs []string, isAdmin bool) (int64, error) {
			var count int64
			if isAdmin {
				err := rt.pool.QueryRow(ctx, `
					SELECT COUNT(*) FROM approval_requests
					WHERE org_id = $1::uuid AND status = 'pending'
				`, orgID).Scan(&count)
				return count, err
			}
			if len(allowedSpaceIDs) == 0 {
				return 0, nil
			}
			err := rt.pool.QueryRow(ctx, `
				SELECT COUNT(*) FROM approval_requests
				WHERE org_id = $1::uuid AND status = 'pending' AND space_id = ANY($2::uuid[])
			`, orgID, allowedSpaceIDs).Scan(&count)
			return count, err
		}
	}

	shellCfg := server.ShellConfig{
		Config:                rt.cfg,
		Store:                 rt.store,
		Ops:                   rt.opsProbe,
		Auth:                  rt.authSvc,
		OIDC:                  rt.oidcSvc,
		Brand:                 rt.brandMgr,
		GatewayProxy:          rt.gwProxy,
		Metrics:               rt.metrics,
		Updates:               rt.updateSvc,
		HA:                    rt.haBus,
		EventBus:              rt.eventBus,
		Approvals:             rt.approvalSvc,
		ExtRegistry:           rt.extRegistry,
		Container:             rt.cordisContainer,
		CountPendingApprovals: countPendingApprovals,
		HasPGVector:           rt.hasPGVector,
		RefineryEnabled:       rt.refineryEnabled,
		HACallbacks: server.HACallbacks{
			OnAuthRevoked: func(sig ha.ControlSignal) {
				if rt.runTokens != nil {
					rt.runTokens.RevokeUser(sig.UserID)
				}
				if rt.convSvc != nil {
					rt.convSvc.BroadcastAuthRevoked(sig.UserID)
				}
				authEvents.BroadcastAuthRevoked(sig.UserID, sig.Reason)
				if rt.devStudioSvc != nil {
					go func(orgID, userID string) {
						rCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
						defer cancel()
						_, _ = rt.devStudioSvc.RevokeNodesByOwner(rCtx, orgID, userID)
					}(sig.OrgID, sig.UserID)
				}
				if rt.computeNodeHub != nil {
					closeCode := int(bridge.StatusCodeAuthRevoked)
					if sig.Reason == "user_disabled" {
						closeCode = int(bridge.StatusCodeUserDisabled)
					}
					rt.computeNodeHub.DisconnectUser(sig.UserID, closeCode, sig.Reason)
				}
			},
			OnNodeRevoked: func(sig ha.ControlSignal) {
				if rt.computeNodeHub != nil {
					rt.computeNodeHub.DisconnectNode(sig.NodeSlug, int(bridge.StatusCodeAuthRevoked), sig.Reason)
				}
			},
			OnRunCancel: func(sig ha.ControlSignal) {
				if rt.convSvc == nil {
					return
				}
				go func(convID string) {
					abortCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
					defer cancel()
					if err := rt.convSvc.AbortConversation(abortCtx, convID); err != nil {
						slog.Warn("ha remote run_cancel local abort failed", "conversation_id", convID, "error", err)
					}
				}(sig.ConvID)
			},
			OnKillSwitch: func(sig ha.ControlSignal) {
				if rt.convSvc == nil {
					return
				}
				go func(orgID string) {
					ksCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
					defer cancel()
					if _, err := rt.convSvc.KillSwitchAll(ksCtx, orgID); err != nil {
						slog.Warn("ha remote kill_switch local execution failed", "org_id", orgID, "error", err)
					}
				}(sig.OrgID)
			},
		},
	}

	return server.NewRouter(shellCfg, registrars...)
}
