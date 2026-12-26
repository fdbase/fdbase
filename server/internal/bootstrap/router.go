package bootstrap

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	apiagent "github.com/fdbase/fdbase/server/internal/api/agent"
	apiapprovals "github.com/fdbase/fdbase/server/internal/api/approvals"
	apiauth "github.com/fdbase/fdbase/server/internal/api/auth"
	apiext "github.com/fdbase/fdbase/server/internal/api/extensions"
	apifabric "github.com/fdbase/fdbase/server/internal/api/fabric"
	apigateway "github.com/fdbase/fdbase/server/internal/api/gateway"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	apimcp "github.com/fdbase/fdbase/server/internal/api/mcp"
	apiops "github.com/fdbase/fdbase/server/internal/api/ops"
	apisearch "github.com/fdbase/fdbase/server/internal/api/search"
	apispaces "github.com/fdbase/fdbase/server/internal/api/spaces"
	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/compose/fitoutwire"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	runtimeagent "github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/server"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// ControlPlaneRuntime aggregates ONLY Layer 1/2 microkernel dependencies passed to
// BuildControlPlaneRouter. All active Layer 3 modules and hooks are discovered dynamically
// through CordisContainer capability tokens (zero concrete L3 module fields).
type ControlPlaneRuntime struct {
	Cfg                  config.Config
	Pool                 *pgxpool.Pool
	DirectPool           *pgxpool.Pool
	Store                storage.Store
	OpsProbe             drivers.OpsProbe
	AuthSvc              *auth.Service
	AuthEvents           *auth.EventHub
	OIDCSvc              *auth.OIDCService
	BrandMgr             *brand.Manager
	GWStore              *gateway.Store
	RunTokens            *gateway.RunTokenManager
	GWProxy              http.Handler
	ComputeSvc           *compute.Service
	ComputeNodeHub       *bridge.ComputeNodeWSHub
	ApprovalSvc          *approvals.Service
	ExtRegistry          *registry.Registry
	CordisContainer      *extruntime.Container
	WireHub              *extwire.Hub
	HasPGVector          bool
	RefineryEnabled      bool
	Metrics              *coreops.MetricsCollector
	DualLedger           *coreops.DualLedgerService
	SupportBundle        *coreops.SupportBundleService
	GDPRSvc              *coreops.GDPRService
	BackupMgr            *coreops.BackupManager
	UpdateSvc            *coreops.UpdateService
	Diagnostics          *coreops.DiagnosticsService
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
		if err := PublishCoreUserRevoked(ctx, rt.CordisContainer, rt.EventBus, orgID, userID, reason); err != nil {
			slog.Warn("core.auth.user_revoked fanout reported error", "user_id", userID, "error", err)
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
			return &apiauth.EnrollPairNodeResult{Node: res.Node, NodeToken: res.NodeToken}, nil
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
		Auth:        rt.AuthSvc,
		Store:       rt.Store,
		ExtRegistry: rt.ExtRegistry,
		Container:   rt.CordisContainer,
	}
	var (
		toolReg           *extruntime.ToolRegistry
		resolverReg       *extruntime.ResolverRegistry
		runtimeLister     drivers.RuntimeLister
		agentSvc          *runtimeagent.Service
		probeASR          apiops.ASRStatusProbe
		probeChannels     apiops.ChannelStatusProbe
		listExtChannels   func(ctx context.Context, orgID string) ([]apiext.ChannelCatalogEntry, error)
		listExtDevStudio  func(ctx context.Context, orgID string) (apiext.DevStudioCatalogSnapshot, error)
		listStagedBatches apiapprovals.StagedBatchLister
		onSpaceProvision  func(ctx context.Context, mountPath, orgID, spaceID, slug, name, description string)
		onSpaceCreated    func(ctx context.Context, sp storage.Space) error
	)
	if rt.CordisContainer != nil {
		toolReg, resolverReg = rt.CordisContainer.Tools(), rt.CordisContainer.Resolvers()
		for _, enrich := range extruntime.Lookup(rt.CordisContainer, CapSearchEnricher) {
			if enrich != nil {
				enrich(searchSvc)
			}
		}
		runtimeLister, _ = extruntime.LookupOne(rt.CordisContainer, CapRuntimeLister)
		agentSvc, _ = extruntime.LookupOne(rt.CordisContainer, CapAgentService)
		probeASR, _ = extruntime.LookupOne(rt.CordisContainer, CapASRStatusProbe)
		probeChannels, _ = extruntime.LookupOne(rt.CordisContainer, CapChannelStatusProbe)
		listExtChannels, _ = extruntime.LookupOne(rt.CordisContainer, CapExtChannelLister)
		listExtDevStudio, _ = extruntime.LookupOne(rt.CordisContainer, CapExtDevStudioLister)
		listStagedBatches, _ = extruntime.LookupOne(rt.CordisContainer, CapStagedBatchLister)
		if ensurer, ok := extruntime.LookupOne(rt.CordisContainer, CapSpaceRootEnsurer); ok && ensurer != nil {
			onSpaceProvision = func(_ context.Context, mountPath, orgID, spaceID, slug, name, description string) {
				_, _ = ensurer.EnsureSpaceRootForMount(mountPath, orgID, spaceID, slug, name, description)
			}
			onSpaceCreated = func(_ context.Context, sp storage.Space) error {
				_, err := ensurer.EnsureSpaceRootForMount(sp.MountPath, sp.OrgID, sp.ID, sp.Slug, sp.Name, sp.Description)
				return err
			}
		}
	}

	mcpTables, _ := extruntime.LookupOne(rt.CordisContainer, CapTablesStore)
	WireTablesAIExecutor(rt.CordisContainer, rt.GWStore)
	mcpSvc := compose.NewMCPService(compose.MCPService{
		Auth: rt.AuthSvc, Store: rt.Store, Gateway: rt.GWStore, Tables: mcpTables, Approvals: rt.ApprovalSvc,
		ToolRegistry: toolReg, ResolverRegistry: resolverReg, Container: rt.CordisContainer, CoreToolsOnly: rt.CordisContainer != nil,
	})
	if rt.CordisContainer != nil {
		rt.CordisContainer.RootScope().Defer(func(context.Context) error { mcpSvc.Close(); return nil })
	}

	onOpsAuthRevoked := func(userID string) {
		_ = PublishCoreUserRevoked(context.Background(), rt.CordisContainer, rt.EventBus, "", userID, "ops_revoked")
	}

	builtinCtrl, _ := extruntime.LookupOne(rt.CordisContainer, extruntime.CapBuiltinModuleController)
	agentHandler := &apiagent.Handler{Auth: rt.AuthSvc, Store: rt.Store, Gateway: rt.GWStore, Audit: auditSvc, Agent: agentSvc, Compute: computeSvc, HA: rt.HABus}
	registrars := []httpx.RouteRegistrar{
		&apiauth.Handler{
			SetupToken: rt.Cfg.SetupToken, PublicURL: rt.Cfg.PublicURL, TrustedProxies: rt.Cfg.TrustedProxies,
			Auth: rt.AuthSvc, AuthEvents: authEvents, OIDC: rt.OIDCSvc, Brand: rt.BrandMgr, Store: rt.Store,
			OnSpaceProvisioned: onSpaceProvision, Gateway: rt.GWStore, Audit: auditSvc,
			OnRevokeUser: revokeUserCascade, OnRevokeUserNodes: revokeUserNodes, OnRoleUpdated: broadcastRoleUpdated,
			EnrollPairNode: enrollPairNode, OnDiagnosticsConsent: rt.Diagnostics.ApplyConsentCallback(),
		},
		&apigateway.Handler{
			Auth: rt.AuthSvc, Store: rt.Store, Gateway: rt.GWStore, RunTokens: rt.RunTokens, Audit: auditSvc,
			SetupToken: rt.Cfg.SetupToken, ListenPort: rt.Cfg.Port, AllowPrivateLAN: rt.Cfg.GatewayAllowPrivateLAN,
		},
		&apifabric.Handler{
			Port: rt.Cfg.Port, Auth: rt.AuthSvc, Store: rt.Store, Gateway: rt.GWStore, Audit: auditSvc,
			Compute: computeSvc, RunnerRegistry: runtimeLister, ComputeNodeHub: rt.ComputeNodeHub, HA: rt.HABus,
		},
		&apispaces.Handler{
			Auth: rt.AuthSvc, Store: rt.Store, Audit: auditSvc, SetSpaceModelPolicy: rt.SetSpacePolicy, OnSpaceCreated: onSpaceCreated,
		},
		&apiapprovals.Handler{
			PublicURL: rt.Cfg.PublicURL, Auth: rt.AuthSvc, Store: rt.Store, Approvals: rt.ApprovalSvc,
			ListStagedBatches: listStagedBatches, HA: rt.HABus, Jobs: rt.JobPool,
		},
		buildExtensionsHandler(rt, listExtChannels, listExtDevStudio),
		&apiext.BuiltinToggleHandler{Auth: rt.AuthSvc, Audit: auditSvc, Controller: builtinCtrl, Container: rt.CordisContainer},
		&apiops.Handler{
			DataDir: rt.Cfg.DataDir, Auth: rt.AuthSvc, Audit: auditSvc, DualLedger: rt.DualLedger, Dashboard: dashboardSvc,
			GDPR: rt.GDPRSvc, Backups: rt.BackupMgr, Updates: rt.UpdateSvc, SupportBundle: rt.SupportBundle,
			Diagnostics: rt.Diagnostics, Jobs: rt.JobPool, HA: rt.HABus, Gateway: rt.GWStore, RunTokens: rt.RunTokens,
			OnAuthRevoked: onOpsAuthRevoked, ProbeChannels: probeChannels, ProbeASR: probeASR,
		},
		&apisearch.Handler{Service: searchSvc},
		&apimcp.Handler{Service: mcpSvc},
		agentHandler,
	}

	if rt.CordisContainer != nil && builtinCtrl == nil {
		registrars = append(registrars, extruntime.Lookup(rt.CordisContainer, CapRouteRegistrar)...)
	} else if rt.CordisContainer == nil && rt.IncludeAllForOpenAPI {
		registrars = append(registrars, OpenAPIRouteRegistrars()...)
	}

	var countPendingApprovals func(ctx context.Context, orgID string, allowedSpaceIDs []string, isAdmin bool) (int64, error)
	if rt.ApprovalSvc != nil {
		countPendingApprovals = rt.ApprovalSvc.CountPending
	}

	shellCfg := server.ShellConfig{
		Config: rt.Cfg, Store: rt.Store, Ops: rt.OpsProbe, Auth: rt.AuthSvc, OIDC: rt.OIDCSvc, Brand: rt.BrandMgr,
		GatewayProxy: rt.GWProxy, Metrics: rt.Metrics, Updates: rt.UpdateSvc, Diagnostics: rt.Diagnostics, HA: rt.HABus, EventBus: rt.EventBus,
		Approvals: rt.ApprovalSvc, ExtRegistry: rt.ExtRegistry, Container: rt.CordisContainer,
		CountPendingApprovals: countPendingApprovals, HasPGVector: rt.HasPGVector, RefineryEnabled: rt.RefineryEnabled,
		HACallbacks: buildHACallbacks(rt, authEvents, computeSvc),
	}
	if builtinCtrl != nil && rt.CordisContainer != nil {
		shellCfg.BuiltinModules = builtinCtrl
		shellCfg.BuiltinModuleRoutes = BuiltinRouteSpecs()
		shellCfg.ActiveModuleRegistrars = func() []httpx.RouteRegistrar {
			return extruntime.Lookup(rt.CordisContainer, CapRouteRegistrar)
		}
	}

	return server.NewRouter(shellCfg, registrars...)
}

func buildExtensionsHandler(
	rt ControlPlaneRuntime,
	listExtChannels func(ctx context.Context, orgID string) ([]apiext.ChannelCatalogEntry, error),
	listExtDevStudio func(ctx context.Context, orgID string) (apiext.DevStudioCatalogSnapshot, error),
) *apiext.Handler {
	fitoutPool := rt.DirectPool
	if fitoutPool == nil {
		fitoutPool = rt.Pool
	}
	ovStore := overlay.NewStore(fitoutPool)
	tablesStore, _ := extruntime.LookupOne(rt.CordisContainer, CapTablesStore)
	wfSvc, _ := extruntime.LookupOne(rt.CordisContainer, CapWorkflowsService)
	dsSvc, _ := extruntime.LookupOne(rt.CordisContainer, CapDevStudioService)
	ontSvc, _ := extruntime.LookupOne(rt.CordisContainer, CapOntologyService)
	lifecycle := fitout.NewLifecycleStore(fitoutPool, ovStore).
		WithCoreVersion(config.Version).
		WithCapabilityResolver(func() map[string]bool {
			return fitoutwire.ResolveActiveCapabilities(rt.CordisContainer, rt.ExtRegistry)
		}).
		WithMaterializer(fitoutwire.NewMaterializer(fitoutwire.Deps{
			Store: rt.Store, Tables: tablesStore, Workflows: wfSvc, DevStudio: dsSvc, Ontology: ontSvc, Container: rt.CordisContainer, ExtRegistry: rt.ExtRegistry,
		}))
	deployMode := strings.TrimSpace(rt.Cfg.DeployMode)
	if deployMode == "" {
		deployMode = config.DetectDeployMode()
	}
	allowUnsigned := strings.EqualFold(strings.TrimSpace(os.Getenv("FDBASE_ALLOW_UNSIGNED_FITOUT")), "true") || strings.TrimSpace(os.Getenv("FDBASE_ALLOW_UNSIGNED_FITOUT")) == "1"
	trustedKeys := resolveDefaultTrustedPublicKeys(os.Getenv("FDBASE_FITOUT_TRUSTED_PUBKEYS"), allowUnsigned)
	auditSvc := coreops.NewAuditService(rt.Pool)
	supOpts := supervisor.HostOptions{
		Cfg: rt.Cfg, Auth: rt.AuthSvc, Audit: auditSvc, WireHub: rt.WireHub, OverlayStore: ovStore, DirectPool: fitoutPool,
		TrustedPublicKeys: trustedKeys, AllowUnsigned: allowUnsigned,
	}
	if proxyStore, ok := extruntime.LookupOne(rt.CordisContainer, capProxyTokenStore); ok && proxyStore != nil {
		supOpts.OnProxyTokenIssued = proxyStore.Register
		supOpts.OnProxyTokenRevoked = proxyStore.Revoke
	}
	pluginSup := supervisor.NewFromHost(supOpts)
	if rt.CordisContainer != nil {
		extruntime.Provide(rt.CordisContainer.RootScope(), capPluginSupervisor, pluginSup)
		rt.CordisContainer.RootScope().Defer(pluginSup.Close)
	}
	if !rt.IncludeAllForOpenAPI && pluginSup.LocalExecEnabled() && strings.TrimSpace(rt.Cfg.DataDir) != "" {
		restoreCtx, restoreCancel := context.WithCancel(context.Background())
		if rt.CordisContainer != nil {
			rt.CordisContainer.RootScope().Defer(func(context.Context) error {
				restoreCancel()
				return nil
			})
		}
		go runPluginSupervisorStartupRestore(restoreCtx, restoreCancel, pluginSup)
	}
	blobStore, _ := extruntime.LookupOne(rt.CordisContainer, CapBlobStore)
	var blobDataDir string
	if strings.TrimSpace(rt.Cfg.DataDir) != "" {
		blobDataDir = filepath.Join(rt.Cfg.DataDir, "blobs")
	}
	bindCordisWireRuntime(rt)
	extHandler := &apiext.Handler{
		Auth: rt.AuthSvc, Audit: auditSvc, ExtRegistry: rt.ExtRegistry,
		Container: rt.CordisContainer, WireHub: rt.WireHub, OverlayStore: ovStore, FitoutLifecycle: lifecycle,
		PluginSupervisor: pluginSup, FitoutTrustedPublicKeys: trustedKeys, DeployMode: deployMode, AllowUnsignedFitout: allowUnsigned,
		DatabaseURL: rt.Cfg.EffectiveDirectDatabaseURL(), ListChannels: listExtChannels, ListDevStudio: listExtDevStudio,
		Profile: rt.Cfg.Profile, HasPGVector: rt.HasPGVector, RefineryEnabled: rt.RefineryEnabled,
		BlobStore: blobStore, BlobDataDir: blobDataDir, TrustedESMDir: rt.Cfg.EffectiveTrustedESMDir(),
	}
	extHandler.SetCASReferenceChecker(buildCASReferenceChecker(rt))
	if builtinCtrl, ok := extruntime.LookupOne(rt.CordisContainer, extruntime.CapBuiltinModuleController); ok && builtinCtrl != nil {
		extHandler.BuiltinToggler = builtinPresetTogglerAdapter{ctrl: builtinCtrl}
	}
	if rt.CordisContainer != nil {
		extHandler.OnUIManifestChanged = func(ctx context.Context, reason string, slugs []string) {
			enabled := !strings.Contains(strings.ToLower(reason), "uninstall") && !strings.Contains(strings.ToLower(reason), "disable")
			rt.CordisContainer.NotifyUIManifestChanged(ctx, strings.Join(slugs, ","), enabled, reason)
		}
		rt.CordisContainer.RootScope().Defer(func(context.Context) error { return extHandler.Close() })
	}
	return extHandler
}

// resolveDefaultTrustedPublicKeys trusts manifest.OfficialRootPublicKeys() by default across
// all 4 deployment modes unless FDBASE_ALLOW_UNSIGNED_FITOUT=true, merged with FDBASE_FITOUT_TRUSTED_PUBKEYS.
func resolveDefaultTrustedPublicKeys(envCSV string, allowUnsigned bool) []ed25519.PublicKey {
	envKeys := supervisor.ParseTrustedPublicKeysCSV(envCSV)
	if allowUnsigned {
		return envKeys
	}
	merged := manifest.OfficialRootPublicKeys()
	for _, k := range envKeys {
		if len(k) == ed25519.PublicKeySize && !slices.ContainsFunc(merged, func(existing ed25519.PublicKey) bool { return bytes.Equal(existing, k) }) {
			merged = append(merged, k)
		}
	}
	return merged
}

func runPluginSupervisorStartupRestore(parent context.Context, parentCancel context.CancelFunc, pluginSup *supervisor.PluginProcessSupervisor) {
	defer parentCancel()
	if pluginSup == nil {
		return
	}
	ctx, cancel := context.WithTimeout(parent, 60*time.Second)
	defer cancel()
	if err := pluginSup.RestoreFromDisk(ctx); err != nil && !errors.Is(err, context.Canceled) {
		slog.Warn("bootstrap: managed Tier 2 plugin startup recovery completed with warnings", "error", err)
	}
}

func buildHACallbacks(rt ControlPlaneRuntime, authEvents *auth.EventHub, computeSvc *compute.Service) server.HACallbacks {
	return server.HACallbacks{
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
			_ = PublishCoreUserRevoked(context.Background(), rt.CordisContainer, nil, sig.OrgID, sig.UserID, sig.Reason)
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
			go func() {
				cCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				if ag, ok := extruntime.LookupOne(rt.CordisContainer, CapAgentService); ok && ag != nil && sig.RunID != "" {
					_, _ = ag.CancelRun(cCtx, sig.RunID, sig.Reason)
				}
			}()
		},
		OnKillSwitch: func(sig ha.ControlSignal) {
			go func() {
				ksCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				if ag, ok := extruntime.LookupOne(rt.CordisContainer, CapAgentService); ok && ag != nil {
					_, _ = ag.KillSwitchAll(ksCtx, sig.OrgID)
				}
			}()
		},
	}
}
