package server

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

	apiagentrooms "github.com/fdbase/fdbase/server/internal/api/agentrooms"
	apiapprovals "github.com/fdbase/fdbase/server/internal/api/approvals"
	apiauth "github.com/fdbase/fdbase/server/internal/api/auth"
	apichannels "github.com/fdbase/fdbase/server/internal/api/channels"
	apicloudassets "github.com/fdbase/fdbase/server/internal/api/cloudassets"
	apicollab "github.com/fdbase/fdbase/server/internal/api/collab"
	apiconv "github.com/fdbase/fdbase/server/internal/api/conversations"
	apidevstudio "github.com/fdbase/fdbase/server/internal/api/devstudio"
	apiext "github.com/fdbase/fdbase/server/internal/api/extensions"
	apifabric "github.com/fdbase/fdbase/server/internal/api/fabric"
	apigateway "github.com/fdbase/fdbase/server/internal/api/gateway"
	apigitkb "github.com/fdbase/fdbase/server/internal/api/gitkb"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	apikb "github.com/fdbase/fdbase/server/internal/api/kb"
	apimcp "github.com/fdbase/fdbase/server/internal/api/mcp"
	apimeetings "github.com/fdbase/fdbase/server/internal/api/meetings"
	apiops "github.com/fdbase/fdbase/server/internal/api/ops"
	apiprojects "github.com/fdbase/fdbase/server/internal/api/projects"
	apirefinery "github.com/fdbase/fdbase/server/internal/api/refinery"
	apisamples "github.com/fdbase/fdbase/server/internal/api/samples"
	apisearch "github.com/fdbase/fdbase/server/internal/api/search"
	apispaces "github.com/fdbase/fdbase/server/internal/api/spaces"
	apitables "github.com/fdbase/fdbase/server/internal/api/tables"
	apiworkflows "github.com/fdbase/fdbase/server/internal/api/workflows"
	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	"github.com/fdbase/fdbase/server/internal/modules/cloudassets"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/gitkb"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/projects"
	"github.com/fdbase/fdbase/server/internal/modules/ragpgvector"
	"github.com/fdbase/fdbase/server/internal/modules/refinery"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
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
	RunnerRegistry      *agent.RunnerRegistry
	Compute             *compute.Service
	ComputeNodeHub      *bridge.ComputeNodeWSHub
	LocalModelProbe     func(ctx context.Context) []contracts.RemoteLocalModel
	KBVFS               *kb.VFSService
	KBRefinery          *refinery.RefineryService
	KBSearch            *kb.SearchService
	KBEmbedder          *refinery.GatewayEmbedder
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

// MigrateTestFoundationModules applies the 5 extracted Layer 3 foundation module migrations
// (kb, tables, channels, conversations, rag-pgvector) in dependency order for full-stack server E2E tests.
// Bare-kernel tests MUST NOT call this helper.
func MigrateTestFoundationModules(ctx context.Context, pool *pgxpool.Pool) error {
	if err := kb.Migrate(ctx, pool); err != nil {
		return fmt.Errorf("kb.Migrate: %w", err)
	}
	if err := tables.Migrate(ctx, pool); err != nil {
		return fmt.Errorf("tables.Migrate: %w", err)
	}
	if err := channels.Migrate(ctx, pool); err != nil {
		return fmt.Errorf("channels.Migrate: %w", err)
	}
	if err := conversations.Migrate(ctx, pool); err != nil {
		return fmt.Errorf("conversations.Migrate: %w", err)
	}
	if err := ragpgvector.Migrate(ctx, pool); err != nil {
		return fmt.Errorf("ragpgvector.Migrate: %w", err)
	}
	return nil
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

	if pool != nil {
		// Wire optional Layer 3 RAG ChunkIndex, CloudFileWriter, DSAR hook, and SupportBundle hook
		// explicitly for full-stack test harnesses (zero package-global init() backdoors).
		if d.KBVFS != nil || d.KBRefinery != nil || d.KBSearch != nil || d.Meetings != nil || d.GitKB != nil || d.AgentRooms != nil {
			chunkIdx := ragpgvector.NewStore(pool, nil)
			if d.KBVFS != nil {
				d.KBVFS.SetChunkIndex(chunkIdx)
			}
			if d.KBRefinery != nil {
				d.KBRefinery.SetChunkIndex(chunkIdx)
			}
			if d.KBSearch != nil {
				d.KBSearch.SetChunkIndex(chunkIdx)
			}
			if d.Meetings != nil {
				d.Meetings.SetChunkIndex(chunkIdx)
				if d.Container != nil {
					d.Meetings.SetResolverRegistry(d.Container.Resolvers())
				}
			}
			if d.GitKB != nil {
				d.GitKB.SetChunkIndex(chunkIdx)
			}
			if d.AgentRooms != nil {
				d.AgentRooms.SetChunkIndex(chunkIdx)
			}
		}
		if d.AgentRooms != nil && !d.AgentRooms.HasConversationRoomBridge() {
			d.AgentRooms.SetConversationRoomBridge(conversations.NewPGRoomBridge(pool))
		}
		if d.Projects != nil {
			if !d.Projects.HasVFSBridge() {
				if d.KBVFS != nil {
					d.Projects.SetVFSBridge(d.KBVFS)
				} else {
					d.Projects.SetVFSBridge(kb.NewPGProjectVFSBridge(pool))
				}
			}
			if !d.Projects.HasConversationBridge() {
				d.Projects.SetConversationBridge(conversations.NewPGProjectConversationBridge(pool))
			}
			if !d.Projects.HasApprovalBridge() {
				if d.Approvals != nil {
					d.Projects.SetApprovalBridge(d.Approvals)
				} else {
					d.Projects.SetApprovalBridge(approvals.NewService(pool, nil))
				}
			}
			if d.Container != nil {
				d.Projects.SetResolverRegistry(d.Container.Resolvers())
			}
		}
		if d.CloudAssets != nil {
			d.CloudAssets.SetVFSFileWriter(kb.NewPGCloudFileWriter(pool))
		}
		if d.GDPR != nil && d.Conversations != nil {
			d.GDPR.RegisterDSARHook(conversations.ModuleSlug, conversations.NewDSARHook(pool))
		}
		if d.SupportBundle != nil && d.Channels != nil {
			d.SupportBundle.RegisterSectionProvider("channels_sanitized.json", channels.NewSupportBundleSectionProvider(pool))
		}
		if d.KBVFS != nil {
			if d.DualLedger != nil {
				d.DualLedger.RegisterMetricCollector(d.KBVFS)
			}
			if d.Approvals != nil {
				d.Approvals.RegisterMetricCollector(d.KBVFS)
			}
		}
		if d.Workflows != nil {
			if d.DualLedger != nil {
				d.DualLedger.RegisterMetricCollector(d.Workflows)
			}
			if d.Approvals != nil {
				d.Approvals.RegisterMetricCollector(d.Workflows)
			}
		}
	}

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

	var onOpsAuthRevoked func(userID string)
	if d.Conversations != nil {
		cs := d.Conversations
		onOpsAuthRevoked = func(userID string) { _ = cs.BroadcastAuthRevoked(userID) }
	}
	var probeChannels apiops.ChannelStatusProbe
	var listExtChannels func(ctx context.Context, orgID string) ([]apiext.ChannelCatalogEntry, error)
	if d.Channels != nil && d.Channels.Store() != nil {
		chSvc := d.Channels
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
	if d.DevStudio != nil {
		ds := d.DevStudio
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

	var onSpaceProvisioned func(ctx context.Context, mountPath, orgID, spaceID, slug, name, description string)
	var onSpaceCreated func(ctx context.Context, sp storage.Space) error
	if d.KBVFS != nil {
		vfs := d.KBVFS
		onSpaceProvisioned = func(_ context.Context, mountPath, orgID, spaceID, slug, name, description string) {
			_, _ = vfs.EnsureSpaceRootForMount(mountPath, orgID, spaceID, slug, name, description)
		}
		onSpaceCreated = func(_ context.Context, sp storage.Space) error {
			_, err := vfs.EnsureSpaceRootForMount(sp.MountPath, sp.OrgID, sp.ID, sp.Slug, sp.Name, sp.Description)
			return err
		}
	}
	var listStagedBatches apiapprovals.StagedBatchLister
	if d.Tables != nil {
		tblStore := d.Tables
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

	var gwProxyHandler http.Handler
	if d.GatewayProxy != nil {
		gwProxyHandler = d.GatewayProxy
	}

	registrars := []httpx.RouteRegistrar{
		&apiauth.Handler{
			SetupToken:         d.Config.SetupToken,
			PublicURL:          d.Config.PublicURL,
			TrustedProxies:     d.Config.TrustedProxies,
			Auth:               d.Auth,
			AuthEvents:         authEvents,
			OIDC:               d.OIDC,
			Brand:              d.Brand,
			Store:              d.Store,
			OnSpaceProvisioned: onSpaceProvisioned,
			Gateway:            d.Gateway,
			Audit:              auditSvc,
			OnRevokeUser:       revokeUserCascade,
			OnRevokeUserNodes:  revokeUserNodes,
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
			AgentRooms:    apibridge.NewAgentProfiles(d.AgentRooms),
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
			Conversations: apibridge.NewRoomConversations(d.Conversations),
		},
		&apispaces.Handler{
			Auth:                d.Auth,
			Store:               d.Store,
			Audit:               auditSvc,
			SetSpaceModelPolicy: d.SetSpaceModelPolicy,
			OnSpaceCreated:      onSpaceCreated,
		},
		&apikb.Handler{
			Auth:            d.Auth,
			Store:           d.Store,
			Audit:           auditSvc,
			ExtRegistry:     d.ExtRegistry,
			Container:       d.Container,
			KBVFS:           d.KBVFS,
			RefineryTrigger: d.KBRefinery,
			KBSearch:        d.KBSearch,
			KBEmbedder:      d.KBEmbedder,
			Jobs:            d.Jobs,
		},
		&apirefinery.Handler{
			Auth:     d.Auth,
			Store:    d.Store,
			Refinery: d.KBRefinery,
			Jobs:     d.Jobs,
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
			KBVFS:    apibridge.NewKBVFS(d.KBVFS),
			KBSearch: apibridge.NewKBSearch(d.KBSearch),
		},
		&apiapprovals.Handler{
			PublicURL:         d.Config.PublicURL,
			Auth:              d.Auth,
			Store:             d.Store,
			Approvals:         d.Approvals,
			ListStagedBatches: listStagedBatches,
			HA:                d.HA,
			Jobs:              d.Jobs,
		},
		&apisamples.Handler{
			Auth:       d.Auth,
			Store:      d.Store,
			Approvals:  d.Approvals,
			Tables:     apibridge.NewTables(d.Tables),
			KBVFS:      apibridge.NewKBVFS(d.KBVFS),
			KBRefinery: d.KBRefinery,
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
			KBSearch:   apibridge.NewKBSearch(d.KBSearch),
			KBEmbedder: d.KBEmbedder,
		},
		&apimeetings.Handler{
			Auth:     d.Auth,
			Store:    d.Store,
			Meetings: d.Meetings,
			KBVFS:    apibridge.NewKBVFS(d.KBVFS),
			Tables:   apibridge.NewTables(d.Tables),
			Projects: apibridge.NewProjects(d.Projects),
			CheckProjectAccess: func(ctx context.Context, projectID string, write bool) error {
				if d.Projects == nil {
					return nil
				}
				proj, err := d.Projects.GetProject(ctx, projectID)
				if err != nil {
					return httpx.MapErr(err)
				}
				return apiprojects.CheckProjectAccess(ctx, d.Auth, d.Projects, proj, write)
			},
		},
		&apicollab.Handler{
			Auth:      d.Auth,
			Store:     d.Store,
			Collab:    d.Collab,
			Approvals: d.Approvals,
			CheckURIProjectAccess: func(ctx context.Context, rawURI string, write bool) error {
				return apiprojects.CheckCollabURIProjectAccess(ctx, d.Auth, d.Projects, rawURI, write)
			},
			ResolveURITitle: func(ctx context.Context, parsed extsdk.ResourceURI) string {
				if parsed.Kind == "table" && d.Tables != nil {
					if tws, err := d.Tables.GetTableWithSchema(ctx, parsed.ResourceID); err == nil {
						return tws.Table.Name
					}
				}
				if parsed.Kind == "conversation" && d.Conversations != nil {
					if cv, err := d.Conversations.GetConversation(ctx, parsed.ResourceID); err == nil {
						return cv.Title
					}
				}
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
			ListChannels:    listExtChannels,
			ListDevStudio:   listExtDevStudio,
			Profile:         d.Config.Profile,
			HasPGVector:     d.HasPGVector,
			RefineryEnabled: d.RefineryEnabled,
		},
		&apidevstudio.Handler{
			PublicURL:      d.Config.PublicURL,
			TrustedProxies: d.Config.TrustedProxies,
			Auth:           d.Auth,
			Store:          d.Store,
			DevStudio:      d.DevStudio,
			Tables:         apibridge.NewTables(d.Tables),
			KBVFS:          apibridge.NewKBVFS(d.KBVFS),
			Workflows:      apibridge.NewWorkflowExport(d.Workflows),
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
			OnAuthRevoked: onOpsAuthRevoked,
			ProbeChannels: probeChannels,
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
