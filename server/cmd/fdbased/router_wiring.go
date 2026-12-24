package main

import (
	"context"
	"fmt"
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
	apikb "github.com/realchendahuang/fdbase/server/internal/api/kb"
	apimcp "github.com/realchendahuang/fdbase/server/internal/api/mcp"
	apimeetings "github.com/realchendahuang/fdbase/server/internal/api/meetings"
	apiops "github.com/realchendahuang/fdbase/server/internal/api/ops"
	apiprojects "github.com/realchendahuang/fdbase/server/internal/api/projects"
	apirefinery "github.com/realchendahuang/fdbase/server/internal/api/refinery"
	apisamples "github.com/realchendahuang/fdbase/server/internal/api/samples"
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
	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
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
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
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
	computeSvc     *compute.Service
	computeNodeHub *bridge.ComputeNodeWSHub
	kbVFS          *kb.VFSService
	kbRefinery     *refinery.RefineryService
	kbSearch       *kb.SearchService
	kbEmbedder     *refinery.GatewayEmbedder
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
	eventBus             drivers.EventBus
	setSpacePolicy       func(ctx context.Context, spaceID, policy string) error
	includeAllForOpenAPI bool
}

func buildControlPlaneRouter(rt controlPlaneRuntime) (chi.Router, huma.API) {
	authEvents := rt.authEvents
	if authEvents == nil {
		authEvents = auth.NewEventHub()
	}
	auditSvc := coreops.NewAuditService(rt.pool)

	computeSvc := rt.computeSvc
	if computeSvc == nil && rt.devStudioSvc != nil {
		computeSvc = rt.devStudioSvc.Compute()
	}
	if computeSvc == nil && rt.pool != nil {
		computeSvc = compute.NewService(compute.Config{Pool: rt.pool, EventBus: rt.eventBus})
	}

	revokeUserNodes := func(ctx context.Context, orgID, userID, reason string, closeCode int) {
		userID = strings.TrimSpace(userID)
		if userID == "" {
			return
		}
		if rt.runTokens != nil {
			rt.runTokens.RevokeUser(userID)
		}
		if computeSvc != nil {
			if _, err := computeSvc.RevokeNodesByOwner(ctx, orgID, userID); err != nil {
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

	broadcastRoleUpdated := func(ctx context.Context, orgID, userID, _ string) {
		userID = strings.TrimSpace(userID)
		if userID == "" || rt.haBus == nil {
			return
		}
		if pubErr := rt.haBus.Publish(ctx, ha.ControlSignal{
			Type:   ha.EventAuthRevoked,
			OrgID:  orgID,
			UserID: userID,
			Reason: "role_updated",
		}); pubErr != nil {
			slog.Warn("failed to broadcast role_updated control signal", "user_id", userID, "error", pubErr)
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
				if rt.computeNodeHub != nil {
					rt.computeNodeHub.DisconnectNode(res.Node.Slug, int(bridge.StatusCodeAuthRevoked), "node_token_rotated")
				}
				if rt.haBus != nil {
					_ = rt.haBus.Publish(ctx, ha.ControlSignal{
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

	// Cross-domain Compose services (zero pgxpool, zero huma/chi, backed by Cordis lock-free registries).
	dashboardSvc := &compose.DashboardService{
		Auth:       rt.authSvc,
		Store:      rt.store,
		DualLedger: rt.dualLedger,
		Jobs:       rt.jobPool,
		Backups:    rt.backupMgr,
		Container:  rt.cordisContainer,
	}
	searchSvc := &compose.SearchService{
		Auth:          rt.authSvc,
		Store:         rt.store,
		Collab:        rt.collabSvc,
		Meetings:      rt.meetingsSvc,
		Conversations: rt.convSvc,
		ExtRegistry:   rt.extRegistry,
		Container:     rt.cordisContainer,
	}
	var toolReg *extruntime.ToolRegistry
	var resolverReg *extruntime.ResolverRegistry
	if rt.cordisContainer != nil {
		toolReg = rt.cordisContainer.Tools()
		resolverReg = rt.cordisContainer.Resolvers()
	}
	mcpSvc := compose.NewMCPService(compose.MCPService{
		Auth:             rt.authSvc,
		Store:            rt.store,
		Gateway:          rt.gwStore,
		KBSearch:         rt.kbSearch,
		Tables:           rt.tablesStore,
		Approvals:        rt.approvalSvc,
		RunnerRegistry:   rt.runnerRegistry,
		ToolRegistry:     toolReg,
		ResolverRegistry: resolverReg,
		Container:        rt.cordisContainer,
	})
	if rt.cordisContainer != nil {
		rt.cordisContainer.RootScope().Defer(func(context.Context) error {
			mcpSvc.Close()
			return nil
		})
	}

	// Optional Layer 3 callbacks projected cleanly onto Layer 1 core HTTP adapters (nil when disabled).
	var probeASR apiops.ASRStatusProbe
	if rt.meetingsSvc != nil {
		probeASR = func(ctx context.Context, orgID string) (bool, string, string) {
			_, st := rt.meetingsSvc.ResolveASR(ctx, orgID)
			return st.Configured, st.Source, st.Model
		}
	}
	var onSpaceProvisioned func(ctx context.Context, mountPath, orgID, spaceID, slug, name, description string)
	var onSpaceCreated func(ctx context.Context, sp storage.Space) error
	if rt.kbVFS != nil {
		vfs := rt.kbVFS
		onSpaceProvisioned = func(_ context.Context, mountPath, orgID, spaceID, slug, name, description string) {
			_, _ = vfs.EnsureSpaceRootForMount(mountPath, orgID, spaceID, slug, name, description)
		}
		onSpaceCreated = func(_ context.Context, sp storage.Space) error {
			_, err := vfs.EnsureSpaceRootForMount(sp.MountPath, sp.OrgID, sp.ID, sp.Slug, sp.Name, sp.Description)
			return err
		}
	}
	var listStagedBatches apiapprovals.StagedBatchLister
	if rt.tablesStore != nil {
		tblStore := rt.tablesStore
		listStagedBatches = func(ctx context.Context, orgID string, spaceByID map[string]string, limit int) []apiapprovals.StagedBatchInboxItem {
			if limit <= 0 {
				limit = 20
			}
			var items []apiapprovals.StagedBatchInboxItem
			tbls, err := tblStore.ListTables(ctx, tables.ListTablesFilter{OrgID: orgID})
			if err != nil {
				return nil
			}
			for _, tbl := range tbls {
				spSlug, ok := spaceByID[tbl.SpaceID]
				if !ok {
					continue
				}
				batches, bErr := tblStore.ListStagedBatches(ctx, tbl.ID)
				if bErr != nil {
					continue
				}
				for _, b := range batches {
					items = append(items, apiapprovals.StagedBatchInboxItem{
						ID:          b.ID,
						TableID:     tbl.ID,
						TableName:   tbl.Name,
						TableSlug:   tbl.Slug,
						SpaceID:     tbl.SpaceID,
						SpaceSlug:   spSlug,
						SummaryText: b.SummaryText,
						ExtractMode: b.ExtractMode,
						RowCount:    len(b.Rows),
						CreatedAt:   b.CreatedAt,
						ExpiresAt:   b.ExpiresAt,
						URI:         fmt.Sprintf("fdb://%s/tables/table/%s", spSlug, tbl.ID),
					})
					if len(items) >= limit {
						return items
					}
				}
			}
			return items
		}
	}
	var onOpsAuthRevoked func(userID string)
	if rt.convSvc != nil {
		cs := rt.convSvc
		onOpsAuthRevoked = func(userID string) { _ = cs.BroadcastAuthRevoked(userID) }
	}
	var probeChannels apiops.ChannelStatusProbe
	var listExtChannels func(ctx context.Context, orgID string) ([]apiext.ChannelCatalogEntry, error)
	if rt.channelsSvc != nil && rt.channelsSvc.Store() != nil {
		chSvc := rt.channelsSvc
		probeChannels = func(ctx context.Context, orgID string) ([]apiops.ChannelDiagSummary, error) {
			chs, err := chSvc.Store().List(ctx, orgID)
			if err != nil {
				return nil, err
			}
			hub := chSvc.Hub()
			out := make([]apiops.ChannelDiagSummary, 0, len(chs))
			for _, ch := range chs {
				connected := hub != nil && hub.IsConnected(ch.Slug)
				out = append(out, apiops.ChannelDiagSummary{
					Slug:           ch.Slug,
					Driver:         ch.Driver,
					Transport:      ch.Transport,
					Enabled:        ch.Enabled,
					HasCredentials: ch.HasCredentials,
					Connected:      connected,
					LastCheck:      ch.LastCheck,
				})
			}
			return out, nil
		}
		listExtChannels = func(ctx context.Context, orgID string) ([]apiext.ChannelCatalogEntry, error) {
			chs, err := chSvc.Store().List(ctx, orgID)
			if err != nil {
				return nil, err
			}
			hub := chSvc.Hub()
			out := make([]apiext.ChannelCatalogEntry, 0, len(chs))
			for _, ch := range chs {
				out = append(out, apiext.ChannelCatalogEntry{
					Slug:         ch.Slug,
					Enabled:      ch.Enabled,
					Connected:    hub != nil && hub.IsConnected(ch.Slug),
					ManifestJSON: ch.ManifestJSON,
				})
			}
			return out, nil
		}
	}
	var listExtDevStudio func(ctx context.Context, orgID string) (apiext.DevStudioCatalogSnapshot, error)
	if rt.devStudioSvc != nil {
		ds := rt.devStudioSvc
		listExtDevStudio = func(ctx context.Context, orgID string) (apiext.DevStudioCatalogSnapshot, error) {
			var snap apiext.DevStudioCatalogSnapshot
			if skList, err := ds.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: orgID, Limit: 200}); err == nil {
				snap.SkillsCount = len(skList)
				for _, sk := range skList {
					if sk.Enabled {
						snap.SkillsEnabled++
					}
					name := strings.TrimSpace(sk.Name)
					if name == "" {
						name = sk.Slug
					}
					snap.Items = append(snap.Items, apiext.ExtensionCatalogItem{
						Slug:         sk.Slug,
						ID:           sk.ID,
						Name:         name,
						NameZH:       name,
						Description:  sk.Description,
						Version:      sk.Version,
						Category:     "skill",
						Tier:         "declarative",
						Slots:        []string{"tool"},
						Permissions:  []string{},
						SecretFields: []string{},
						Installed:    true,
						Enabled:      sk.Enabled,
					})
				}
			}
			if mcpList, err := ds.ListMCPServers(ctx, devstudio.ListMCPServersFilter{OrgID: orgID, Limit: 200}); err == nil {
				snap.MCPCount = len(mcpList)
				for _, srv := range mcpList {
					if srv.Enabled {
						snap.MCPEnabled++
					}
					name := strings.TrimSpace(srv.Name)
					if name == "" {
						name = srv.Slug
					}
					snap.Items = append(snap.Items, apiext.ExtensionCatalogItem{
						Slug:         srv.Slug,
						ID:           srv.ID,
						Name:         name,
						NameZH:       name,
						Description:  srv.EndpointURL,
						Version:      "1.0.0",
						Category:     "mcp",
						Tier:         "sidecar",
						Transport:    srv.Transport,
						Slots:        []string{"tool"},
						Permissions:  []string{},
						SecretFields: []string{},
						Installed:    true,
						Enabled:      srv.Enabled,
					})
				}
			}
			if appList, err := ds.ListApps(ctx, devstudio.ListAppsFilter{OrgID: orgID}); err == nil {
				snap.AppsCount = len(appList)
			}
			return snap, nil
		}
	}

	// Core Layer 1/2 microkernel HTTP adapters (always mounted; ZERO L3 business routes).
	registrars := []httpx.RouteRegistrar{
		&apiauth.Handler{
			SetupToken:         rt.cfg.SetupToken,
			PublicURL:          rt.cfg.PublicURL,
			TrustedProxies:     rt.cfg.TrustedProxies,
			Auth:               rt.authSvc,
			AuthEvents:         authEvents,
			OIDC:               rt.oidcSvc,
			Brand:              rt.brandMgr,
			Store:              rt.store,
			OnSpaceProvisioned: onSpaceProvisioned,
			Gateway:            rt.gwStore,
			Audit:              auditSvc,
			OnRevokeUser:       revokeUserCascade,
			OnRevokeUserNodes:  revokeUserNodes,
			OnRoleUpdated:      broadcastRoleUpdated,
			EnrollPairNode:     enrollPairNode,
		},
		&apigateway.Handler{
			Auth:            rt.authSvc,
			Store:           rt.store,
			Gateway:         rt.gwStore,
			RunTokens:       rt.runTokens,
			Audit:           auditSvc,
			SetupToken:      rt.cfg.SetupToken,
			ListenPort:      rt.cfg.Port,
			AllowPrivateLAN: rt.cfg.GatewayAllowPrivateLAN,
		},
		&apifabric.Handler{
			Port:           rt.cfg.Port,
			Auth:           rt.authSvc,
			Store:          rt.store,
			Gateway:        rt.gwStore,
			Audit:          auditSvc,
			Compute:        computeSvc,
			RunnerRegistry: rt.runnerRegistry,
			ComputeNodeHub: rt.computeNodeHub,
			HA:             rt.haBus,
		},
		&apispaces.Handler{
			Auth:                rt.authSvc,
			Store:               rt.store,
			Audit:               auditSvc,
			SetSpaceModelPolicy: rt.setSpacePolicy,
			OnSpaceCreated:      onSpaceCreated,
		},
		&apiapprovals.Handler{
			PublicURL:         rt.cfg.PublicURL,
			Auth:              rt.authSvc,
			Store:             rt.store,
			Approvals:         rt.approvalSvc,
			ListStagedBatches: listStagedBatches,
			HA:                rt.haBus,
			Jobs:              rt.jobPool,
		},
		&apiext.Handler{
			Auth:            rt.authSvc,
			ExtRegistry:     rt.extRegistry,
			Container:       rt.cordisContainer,
			WireHub:         rt.wireHub,
			OverlayStore:    overlay.NewStore(rt.pool),
			ListChannels:    listExtChannels,
			ListDevStudio:   listExtDevStudio,
			Profile:         rt.cfg.Profile,
			HasPGVector:     rt.hasPGVector,
			RefineryEnabled: rt.refineryEnabled,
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
			OnAuthRevoked: onOpsAuthRevoked,
			ProbeChannels: probeChannels,
			ProbeASR:      probeASR,
		},
		&apisearch.Handler{Service: searchSvc},
		&apimcp.Handler{Service: mcpSvc},
	}

	// ALL Layer 3 module HTTP adapters (kb, tables, conversations, channels, samples, + 8 vertical modules)
	// are dynamically injected ONLY from active Cordis plugin Scopes.
	// When disabled in Profile/Patch (e.g. FDBASE_PROFILE=minimal), routes are never mounted and return 404 Not Found.
	if rt.cordisContainer != nil {
		registrars = append(registrars, extruntime.Lookup(rt.cordisContainer, CapRouteRegistrar)...)
	} else if rt.includeAllForOpenAPI {
		registrars = append(registrars,
			&apikb.Handler{},
			&apirefinery.Handler{},
			&apitables.Handler{},
			&apiconv.Handler{},
			&apichannels.Handler{},
			&apisamples.Handler{},
			&apiagentrooms.Handler{},
			&apigitkb.Handler{},
			&apicloudassets.Handler{},
			&apiworkflows.Handler{},
			&apiprojects.Handler{},
			&apimeetings.Handler{},
			&apicollab.Handler{},
			&apidevstudio.Handler{},
		)
	}

	var countPendingApprovals func(ctx context.Context, orgID string, allowedSpaceIDs []string, isAdmin bool) (int64, error)
	if rt.approvalSvc != nil {
		countPendingApprovals = rt.approvalSvc.CountPending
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
				if rt.authSvc != nil {
					rt.authSvc.InvalidateUser(sig.UserID)
				}
				if sig.Reason == "role_updated" {
					return
				}
				if rt.runTokens != nil {
					rt.runTokens.RevokeUser(sig.UserID)
				}
				if rt.convSvc != nil {
					rt.convSvc.BroadcastAuthRevoked(sig.UserID)
				}
				authEvents.BroadcastAuthRevoked(sig.UserID, sig.Reason)
				if computeSvc != nil {
					go func(orgID, userID string) {
						rCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
						defer cancel()
						_, _ = computeSvc.RevokeNodesByOwner(rCtx, orgID, userID)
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
			OnRunRevoked: func(sig ha.ControlSignal) {
				if rt.runTokens != nil {
					rt.runTokens.RevokeRunLocal(sig.RunID)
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
