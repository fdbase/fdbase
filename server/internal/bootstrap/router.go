package bootstrap

import (
	"context"
	"crypto/ed25519"
	"fmt"
	"log/slog"
	"net/http"
	"os"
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
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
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
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// ControlPlaneRuntime aggregates the active services passed to BuildControlPlaneRouter.
type ControlPlaneRuntime struct {
	Cfg                  config.Config
	Pool                 *pgxpool.Pool
	Store                storage.Store
	OpsProbe             drivers.OpsProbe
	AuthSvc              *auth.Service
	AuthEvents           *auth.EventHub
	OIDCSvc              *auth.OIDCService
	BrandMgr             *brand.Manager
	GWStore              *gateway.Store
	RunTokens            *gateway.RunTokenManager
	GWProxy              http.Handler
	ConvSvc              *conversations.Service
	RunnerRegistry       *conversations.RunnerRegistry
	ComputeSvc           *compute.Service
	ComputeNodeHub       *bridge.ComputeNodeWSHub
	KBVFS                *kb.VFSService
	KBRefinery           *refinery.RefineryService
	KBSearch             *kb.SearchService
	KBEmbedder           *refinery.GatewayEmbedder
	TablesStore          *tables.Store
	ApprovalSvc          *approvals.Service
	WFSvc                *workflows.Service
	ProjectsSvc          *projects.Service
	AgentRoomsSvc        *agentrooms.Service
	GitKBSvc             *gitkb.Service
	MeetingsSvc          *meetings.Service
	ExtRegistry          *registry.Registry
	CordisContainer      *extruntime.Container
	WireHub              *extwire.Hub
	HasPGVector          bool
	RefineryEnabled      bool
	CollabSvc            *collab.Service
	CloudAssetsSvc       *cloudassets.Service
	DevStudioSvc         *devstudio.Service
	ChannelsSvc          *channels.Service
	Metrics              *coreops.MetricsCollector
	DualLedger           *coreops.DualLedgerService
	SupportBundle        *coreops.SupportBundleService
	GDPRSvc              *coreops.GDPRService
	BackupMgr            *coreops.BackupManager
	UpdateSvc            *coreops.UpdateService
	HABus                *ha.ControlBus
	JobPool              *platformjobs.WorkerPool
	EventBus             drivers.EventBus
	SetSpacePolicy       func(ctx context.Context, spaceID, policy string) error
	IncludeAllForOpenAPI bool
}

// BuildControlPlaneRouter constructs the Chi router and Huma OpenAPI 3.1 API for fdbased.
func BuildControlPlaneRouter(rt ControlPlaneRuntime) (chi.Router, huma.API) {
	authEvents := rt.AuthEvents
	if authEvents == nil {
		authEvents = auth.NewEventHub()
	}
	auditSvc := coreops.NewAuditService(rt.Pool)

	computeSvc := rt.ComputeSvc
	if computeSvc == nil && rt.DevStudioSvc != nil {
		computeSvc = rt.DevStudioSvc.Compute()
	}
	if computeSvc == nil && rt.Pool != nil {
		computeSvc = compute.NewService(compute.Config{Pool: rt.Pool, EventBus: rt.EventBus})
	}

	revokeUserNodes := func(ctx context.Context, orgID, userID, reason string, closeCode int) {
		userID = strings.TrimSpace(userID)
		if userID == "" {
			return
		}
		if rt.RunTokens != nil {
			rt.RunTokens.RevokeUser(userID)
		}
		if computeSvc != nil {
			if _, err := computeSvc.RevokeNodesByOwner(ctx, orgID, userID); err != nil {
				slog.Warn("failed to revoke user compute nodes during auth cascade", "user_id", userID, "error", err)
			}
		}
		if rt.ComputeNodeHub != nil {
			rt.ComputeNodeHub.DisconnectUser(userID, closeCode, reason)
		}
	}

	revokeUserCascade := func(ctx context.Context, orgID, userID, reason string, closeCode int) {
		userID = strings.TrimSpace(userID)
		if userID == "" {
			return
		}
		revokeUserNodes(ctx, orgID, userID, reason, closeCode)
		if rt.ConvSvc != nil {
			rt.ConvSvc.BroadcastAuthRevoked(userID)
		}
		authEvents.BroadcastAuthRevoked(userID, reason)
		if rt.HABus != nil {
			if pubErr := rt.HABus.Publish(ctx, ha.ControlSignal{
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
		if userID == "" || rt.HABus == nil {
			return
		}
		if pubErr := rt.HABus.Publish(ctx, ha.ControlSignal{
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
				if rt.ComputeNodeHub != nil {
					rt.ComputeNodeHub.DisconnectNode(res.Node.Slug, int(bridge.StatusCodeAuthRevoked), "node_token_rotated")
				}
				if rt.HABus != nil {
					_ = rt.HABus.Publish(ctx, ha.ControlSignal{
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
		Auth:       rt.AuthSvc,
		Store:      rt.Store,
		DualLedger: rt.DualLedger,
		Jobs:       rt.JobPool,
		Backups:    rt.BackupMgr,
		Container:  rt.CordisContainer,
	}
	searchSvc := &compose.SearchService{
		Auth:          rt.AuthSvc,
		Store:         rt.Store,
		Collab:        rt.CollabSvc,
		Meetings:      rt.MeetingsSvc,
		Conversations: rt.ConvSvc,
		ExtRegistry:   rt.ExtRegistry,
		Container:     rt.CordisContainer,
	}
	var toolReg *extruntime.ToolRegistry
	var resolverReg *extruntime.ResolverRegistry
	if rt.CordisContainer != nil {
		toolReg = rt.CordisContainer.Tools()
		resolverReg = rt.CordisContainer.Resolvers()
	}
	mcpSvc := compose.NewMCPService(compose.MCPService{
		Auth:             rt.AuthSvc,
		Store:            rt.Store,
		Gateway:          rt.GWStore,
		KBSearch:         rt.KBSearch,
		Tables:           rt.TablesStore,
		Approvals:        rt.ApprovalSvc,
		RunnerRegistry:   rt.RunnerRegistry,
		ToolRegistry:     toolReg,
		ResolverRegistry: resolverReg,
		Container:        rt.CordisContainer,
	})
	if rt.CordisContainer != nil {
		rt.CordisContainer.RootScope().Defer(func(context.Context) error {
			mcpSvc.Close()
			return nil
		})
	}

	var probeASR apiops.ASRStatusProbe
	if rt.MeetingsSvc != nil {
		probeASR = func(ctx context.Context, orgID string) (bool, string, string) {
			_, st := rt.MeetingsSvc.ResolveASR(ctx, orgID)
			return st.Configured, st.Source, st.Model
		}
	}
	var onSpaceProvisioned func(ctx context.Context, mountPath, orgID, spaceID, slug, name, description string)
	var onSpaceCreated func(ctx context.Context, sp storage.Space) error
	if rt.KBVFS != nil {
		vfs := rt.KBVFS
		onSpaceProvisioned = func(_ context.Context, mountPath, orgID, spaceID, slug, name, description string) {
			_, _ = vfs.EnsureSpaceRootForMount(mountPath, orgID, spaceID, slug, name, description)
		}
		onSpaceCreated = func(_ context.Context, sp storage.Space) error {
			_, err := vfs.EnsureSpaceRootForMount(sp.MountPath, sp.OrgID, sp.ID, sp.Slug, sp.Name, sp.Description)
			return err
		}
	}
	var listStagedBatches apiapprovals.StagedBatchLister
	if rt.TablesStore != nil {
		tblStore := rt.TablesStore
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
	if rt.ConvSvc != nil {
		cs := rt.ConvSvc
		onOpsAuthRevoked = func(userID string) { _ = cs.BroadcastAuthRevoked(userID) }
	}
	var probeChannels apiops.ChannelStatusProbe
	var listExtChannels func(ctx context.Context, orgID string) ([]apiext.ChannelCatalogEntry, error)
	if rt.ChannelsSvc != nil && rt.ChannelsSvc.Store() != nil {
		chSvc := rt.ChannelsSvc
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
	if rt.DevStudioSvc != nil {
		ds := rt.DevStudioSvc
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

	registrars := []httpx.RouteRegistrar{
		&apiauth.Handler{
			SetupToken:         rt.Cfg.SetupToken,
			PublicURL:          rt.Cfg.PublicURL,
			TrustedProxies:     rt.Cfg.TrustedProxies,
			Auth:               rt.AuthSvc,
			AuthEvents:         authEvents,
			OIDC:               rt.OIDCSvc,
			Brand:              rt.BrandMgr,
			Store:              rt.Store,
			OnSpaceProvisioned: onSpaceProvisioned,
			Gateway:            rt.GWStore,
			Audit:              auditSvc,
			OnRevokeUser:       revokeUserCascade,
			OnRevokeUserNodes:  revokeUserNodes,
			OnRoleUpdated:      broadcastRoleUpdated,
			EnrollPairNode:     enrollPairNode,
		},
		&apigateway.Handler{
			Auth:            rt.AuthSvc,
			Store:           rt.Store,
			Gateway:         rt.GWStore,
			RunTokens:       rt.RunTokens,
			Audit:           auditSvc,
			SetupToken:      rt.Cfg.SetupToken,
			ListenPort:      rt.Cfg.Port,
			AllowPrivateLAN: rt.Cfg.GatewayAllowPrivateLAN,
		},
		&apifabric.Handler{
			Port:           rt.Cfg.Port,
			Auth:           rt.AuthSvc,
			Store:          rt.Store,
			Gateway:        rt.GWStore,
			Audit:          auditSvc,
			Compute:        computeSvc,
			RunnerRegistry: rt.RunnerRegistry,
			ComputeNodeHub: rt.ComputeNodeHub,
			HA:             rt.HABus,
		},
		&apispaces.Handler{
			Auth:                rt.AuthSvc,
			Store:               rt.Store,
			Audit:               auditSvc,
			SetSpaceModelPolicy: rt.SetSpacePolicy,
			OnSpaceCreated:      onSpaceCreated,
		},
		&apiapprovals.Handler{
			PublicURL:         rt.Cfg.PublicURL,
			Auth:              rt.AuthSvc,
			Store:             rt.Store,
			Approvals:         rt.ApprovalSvc,
			ListStagedBatches: listStagedBatches,
			HA:                rt.HABus,
			Jobs:              rt.JobPool,
		},
		func() *apiext.Handler {
			ovStore := overlay.NewStore(rt.Pool)
			var trustedKeys []ed25519.PublicKey
			for _, raw := range strings.Split(strings.TrimSpace(os.Getenv("FDBASE_FITOUT_TRUSTED_PUBKEYS")), ",") {
				raw = strings.TrimSpace(raw)
				if raw == "" {
					continue
				}
				if pub, err := fitout.ParsePublicKeyBase64(raw); err == nil {
					trustedKeys = append(trustedKeys, pub)
				} else {
					slog.Warn("ignoring invalid FDBASE_FITOUT_TRUSTED_PUBKEYS entry", "err", err)
				}
			}
			return &apiext.Handler{
				Auth:                    rt.AuthSvc,
				ExtRegistry:             rt.ExtRegistry,
				Container:               rt.CordisContainer,
				WireHub:                 rt.WireHub,
				OverlayStore:            ovStore,
				FitoutLifecycle:         fitout.NewLifecycleStore(rt.Pool, ovStore),
				FitoutTrustedPublicKeys: trustedKeys,
				DatabaseURL:             rt.Cfg.DatabaseURL,
				ListChannels:            listExtChannels,
				ListDevStudio:   listExtDevStudio,
				Profile:         rt.Cfg.Profile,
				HasPGVector:     rt.HasPGVector,
				RefineryEnabled: rt.RefineryEnabled,
			}
		}(),
		&apiops.Handler{
			DataDir:       rt.Cfg.DataDir,
			Auth:          rt.AuthSvc,
			Audit:         auditSvc,
			DualLedger:    rt.DualLedger,
			Dashboard:     dashboardSvc,
			GDPR:          rt.GDPRSvc,
			Backups:       rt.BackupMgr,
			Updates:       rt.UpdateSvc,
			SupportBundle: rt.SupportBundle,
			Jobs:          rt.JobPool,
			HA:            rt.HABus,
			Gateway:       rt.GWStore,
			RunTokens:     rt.RunTokens,
			OnAuthRevoked: onOpsAuthRevoked,
			ProbeChannels: probeChannels,
			ProbeASR:      probeASR,
		},
		&apisearch.Handler{Service: searchSvc},
		&apimcp.Handler{Service: mcpSvc},
	}

	if rt.CordisContainer != nil {
		registrars = append(registrars, extruntime.Lookup(rt.CordisContainer, CapRouteRegistrar)...)
	} else if rt.IncludeAllForOpenAPI {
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
	if rt.ApprovalSvc != nil {
		countPendingApprovals = rt.ApprovalSvc.CountPending
	}

	shellCfg := server.ShellConfig{
		Config:                rt.Cfg,
		Store:                 rt.Store,
		Ops:                   rt.OpsProbe,
		Auth:                  rt.AuthSvc,
		OIDC:                  rt.OIDCSvc,
		Brand:                 rt.BrandMgr,
		GatewayProxy:          rt.GWProxy,
		Metrics:               rt.Metrics,
		Updates:               rt.UpdateSvc,
		HA:                    rt.HABus,
		EventBus:              rt.EventBus,
		Approvals:             rt.ApprovalSvc,
		ExtRegistry:           rt.ExtRegistry,
		Container:             rt.CordisContainer,
		CountPendingApprovals: countPendingApprovals,
		HasPGVector:           rt.HasPGVector,
		RefineryEnabled:       rt.RefineryEnabled,
		HACallbacks: server.HACallbacks{
			OnAuthRevoked: func(sig ha.ControlSignal) {
				if rt.AuthSvc != nil {
					rt.AuthSvc.InvalidateUser(sig.UserID)
				}
				if sig.Reason == "role_updated" {
					return
				}
				if rt.RunTokens != nil {
					rt.RunTokens.RevokeUser(sig.UserID)
				}
				if rt.ConvSvc != nil {
					rt.ConvSvc.BroadcastAuthRevoked(sig.UserID)
				}
				authEvents.BroadcastAuthRevoked(sig.UserID, sig.Reason)
				if computeSvc != nil {
					go func(orgID, userID string) {
						rCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
						defer cancel()
						_, _ = computeSvc.RevokeNodesByOwner(rCtx, orgID, userID)
					}(sig.OrgID, sig.UserID)
				}
				if rt.ComputeNodeHub != nil {
					closeCode := int(bridge.StatusCodeAuthRevoked)
					if sig.Reason == "user_disabled" {
						closeCode = int(bridge.StatusCodeUserDisabled)
					}
					rt.ComputeNodeHub.DisconnectUser(sig.UserID, closeCode, sig.Reason)
				}
			},
			OnNodeRevoked: func(sig ha.ControlSignal) {
				if rt.ComputeNodeHub != nil {
					rt.ComputeNodeHub.DisconnectNode(sig.NodeSlug, int(bridge.StatusCodeAuthRevoked), sig.Reason)
				}
			},
			OnRunRevoked: func(sig ha.ControlSignal) {
				if rt.RunTokens != nil {
					rt.RunTokens.RevokeRunLocal(sig.RunID)
				}
			},
			OnRunCancel: func(sig ha.ControlSignal) {
				if rt.ConvSvc == nil {
					return
				}
				go func(convID string) {
					abortCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
					defer cancel()
					if err := rt.ConvSvc.AbortConversation(abortCtx, convID); err != nil {
						slog.Warn("ha remote run_cancel local abort failed", "conversation_id", convID, "error", err)
					}
				}(sig.ConvID)
			},
			OnKillSwitch: func(sig ha.ControlSignal) {
				if rt.ConvSvc == nil {
					return
				}
				go func(orgID string) {
					ksCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
					defer cancel()
					if _, err := rt.ConvSvc.KillSwitchAll(ksCtx, orgID); err != nil {
						slog.Warn("ha remote kill_switch local execution failed", "org_id", orgID, "error", err)
					}
				}(sig.OrgID)
			},
		},
	}

	return server.NewRouter(shellCfg, registrars...)
}
