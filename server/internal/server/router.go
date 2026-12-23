package server

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/core/channels"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/core/samples"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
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
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/jackc/pgx/v5/pgxpool"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"sync"
	"path/filepath"
	"strings"
	"time"
)

const (
	defaultOrgID = "00000000-0000-0000-0000-000000000001"
)

// HarnessProbeStatus describes local pi runtime availability for /api/v1/system/info.
type HarnessProbeStatus struct {
	Engine     string `json:"engine"`
	BinaryPath string `json:"binary_path,omitempty"`
	Available  bool   `json:"available"`
	Version    string `json:"version,omitempty"`
	Error      string `json:"error,omitempty"`
}

// ProbePiRuntime checks whether the configured pi CLI binary is available on PATH.
func ProbePiRuntime(ctx context.Context, piBin string) HarnessProbeStatus {
	bin := strings.TrimSpace(piBin)
	if bin == "" {
		bin = "pi"
	}
	st := HarnessProbeStatus{Engine: "pi"}
	path, err := exec.LookPath(bin)
	if err != nil {
		st.Error = err.Error()
		return st
	}
	st.BinaryPath = path
	st.Available = true
	pCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if out, vErr := exec.CommandContext(pCtx, path, "--version").Output(); vErr == nil {
		st.Version = strings.TrimSpace(string(out))
	}
	return st
}

type requestMetaKey struct{}

type requestMeta struct {
	isSecure      bool
	clientIP      string
	userAgent     string
	sessionCookie string
	bearerToken   string
	origin        string
}

// Dependencies groups runtime collaborators needed by the HTTP control plane.
// Optional M2/M3 dependencies gracefully degrade when nil so existing local-only tests pass.
type Dependencies struct {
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
	Collab              *collab.Service
	CloudAssets         *cloudassets.Service
	DevStudio           *devstudio.Service
	Channels            *channels.Service
	Metrics             *coreops.MetricsCollector
	DualLedger          *coreops.DualLedgerService
	SupportBundle       *coreops.SupportBundleService
	GDPR                *coreops.GDPRService
	Backups             *coreops.BackupManager
	HA                  *ha.ControlBus
	Jobs                *platformjobs.WorkerPool
	EventBus            drivers.EventBus
	SetSpaceModelPolicy func(ctx context.Context, spaceID, policy string) error
}

// --- System & Brand Schemas ---

type HealthOutput struct {
	Body struct {
		Status    string `json:"status" example:"ok"`
		Service   string `json:"service" example:"fdbase"`
		Version   string `json:"version" example:"0.3.0-dev"`
		Timestamp string `json:"timestamp"`
	}
}

type SystemInfoOutput struct {
	Body struct {
		Name           string             `json:"name"`
		Version        string             `json:"version"`
		ControlBase    string             `json:"control_base"`
		StorageBackend string             `json:"storage_backend"`
		DataDir        string             `json:"data_dir"`
		DatabaseSet    bool               `json:"database_configured"`
		AuthEnabled    bool               `json:"auth_enabled"`
		Harness        HarnessProbeStatus `json:"harness"`
		Modules        []string           `json:"modules"`
	}
}

type CapabilitiesOutput struct {
	Body struct {
		ServerVersion        string   `json:"server_version"`
		APIVersion           string   `json:"api_version"`
		MinDesktopVersion    string   `json:"min_desktop_version"`
		WSProtocolVersion    int      `json:"ws_protocol_version"`
		SetupRequired        bool     `json:"setup_required"`
		SetupTokenRequired   bool     `json:"setup_token_required"`
		PasswordLoginEnabled bool     `json:"password_login_enabled"`
		OIDCEnabled          bool     `json:"oidc_enabled"`
		Features             []string `json:"features"`
	}
}

type BrandOutput struct {
	Body brand.Config
}

type BrandReloadOutput struct {
	Body struct {
		Reloaded bool         `json:"reloaded"`
		Brand    brand.Config `json:"brand"`
	}
}

type ClusterStatusOutput struct {
	Body struct {
		HAEnabled    bool          `json:"ha_enabled"`
		NodeID       string        `json:"node_id"`
		Channel      string        `json:"channel,omitempty"`
		BusConnected bool          `json:"bus_connected"`
		PeerURL      string        `json:"peer_url,omitempty"`
		Nodes        []ha.PeerInfo `json:"nodes"`
	}
}

type IDPathInput struct {
	ID string `path:"id"`
}

type DeletedOutput struct {
	Body struct {
		Deleted string `json:"deleted"`
	}
}

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

type AbortOutput struct {
	Body struct {
		Aborted bool `json:"aborted"`
	}
}

// NewRouter builds the Chi router, registers Huma OpenAPI endpoints, attaches
// timeout-free/uncompressed streaming routes (SSE, dual-protocol model gateway,
// chunked uploads, Range downloads, streaming XLSX export), and mounts the
// Zero-FOUC brand-injected SPA fallback.
func NewRouter(deps Dependencies) (chi.Router, huma.API) {
	if deps.AuthEvents == nil {
		deps.AuthEvents = auth.NewEventHub()
	}

	r := chi.NewRouter()
	r.Use(middleware.RequestID)
	r.Use(middleware.Recoverer)
	r.Use(captureRequestMeta(deps.Config.TrustedProxies, deps.Config.PublicURL))
	if deps.Metrics != nil {
		r.Use(deps.Metrics.Middleware)
	}

	probe := deps.HarnessInfo
	if probe == nil {
		probe = func(ctx context.Context) HarnessProbeStatus {
			return ProbePiRuntime(ctx, deps.Config.PiBin)
		}
	}

	ops := deps.Ops
	if ops == nil {
		defaultOps := drivers.NewStandardOpsProbe(drivers.DefaultProbeTimeout)
		defaultOps.RegisterLiveness("process", func(_ context.Context) drivers.CheckResult {
			return drivers.CheckResult{Name: "process", Status: drivers.StatusOK, CheckedAt: time.Now().UTC()}
		})
		ops = defaultOps
	}

	// L1 observability probes & Prometheus /metrics (no 60s timeout or cookie auth gate)
	r.Get("/api/v1/healthz", ops.HealthzHandler())
	r.Get("/api/v1/readyz", ops.ReadyzHandler())
	if deps.Metrics != nil {
		r.Handle("/metrics", deps.Metrics.Handler())
	} else {
		fallbackMetrics := coreops.NewMetricsCollector(coreops.MetricsConfig{DataDir: deps.Config.DataDir})
		r.Handle("/metrics", fallbackMetrics.Handler())
	}

	// Multi-protocol zero-buffer LLM gateway proxy (MUST bypass 60s timeout, compression, and cookie auth;
	// enforces short-lived HMAC RunToken & space local_only policy inside ProxyHandler).
	if deps.GatewayProxy != nil {
		r.Handle(gateway.OpenAIGatewayPrefix, deps.GatewayProxy)
		r.Handle(gateway.OpenAIGatewayPrefix+"/*", deps.GatewayProxy)
		r.Handle(gateway.AnthropicGatewayPrefix, deps.GatewayProxy)
		r.Handle(gateway.AnthropicGatewayPrefix+"/*", deps.GatewayProxy)
		r.Handle(gateway.GeminiGatewayPrefix, deps.GatewayProxy)
		r.Handle(gateway.GeminiGatewayPrefix+"/*", deps.GatewayProxy)
	}

	// FDBase Channel Plugin Protocol v1.0 transport endpoints (Mode A Reverse WebSocket + Mode B HMAC Webhook;
	// bypass 60s timeout, compression, and browser cookie auth — authenticated via channel webhook_secret).
	r.Get("/api/v1/channels/plugins/{slug}/ws", handleChannelPluginWS(deps))
	r.Post("/api/v1/channels/plugins/{slug}/events", handleChannelPluginWebhook(deps))

	// Unified Intelligence Fabric: Compute Node Reverse WebSocket tunnel
	// (MUST bypass chi 60s timeout and browser cookie auth — authenticated via Bearer <node_token>).
	r.Get("/api/v1/compute-nodes/{slug}/ws", handleComputeNodeWS(deps))

	// P2: Enterprise OIDC SSO public login & callback redirect endpoints (bypass API auth gate & timeout).
	r.Get("/api/v1/auth/oidc/{slug}/login", handleOIDCLogin(deps))
	r.Get("/api/v1/auth/oidc/{slug}/callback", handleOIDCCallback(deps))

	// P2: Dev Studio L2 sandboxed microapp static hosting (authenticated + org-isolated + strict CSP sandbox).
	// Uses OptionalAuth so authenticated user requests carry Principal and opaque-origin sandboxed subresources
	// can authenticate strictly via short-lived HMAC-signed per-(org,slug,version) asset tokens.
	appAssetTokens := newAppAssetTokenSigner()
	if deps.Auth != nil {
		r.With(auth.OptionalAuth(deps.Auth, deps.Config.PublicURL)).Get("/apps/{slug}", handleAppSandboxAsset(deps, appAssetTokens))
		r.With(auth.OptionalAuth(deps.Auth, deps.Config.PublicURL)).Get("/apps/{slug}/*", handleAppSandboxAsset(deps, appAssetTokens))
	} else {
		r.Get("/apps/{slug}", handleAppSandboxAsset(deps, appAssetTokens))
		r.Get("/apps/{slug}/*", handleAppSandboxAsset(deps, appAssetTokens))
	}

	// Multi-node HA control-bus subscribers and HMAC-authenticated internal peer endpoints.
	if deps.HA != nil {
		bindHAControlHandlers(deps)
		r.Post(ha.InternalRunCancelPath, handleInternalClusterRunCancel(deps))
		if deps.ComputeNodeHub != nil {
			r.Post(ha.InternalNodeDispatchPath, handleInternalNodeDispatch(deps))
			r.Post(ha.InternalNodeCancelPath, handleInternalNodeCancel(deps))
			r.Post(ha.InternalNodeLocalLLMPath, handleInternalNodeLocalLLM(deps))
		}
	}

	compressibleMIME := []string{
		"text/html",
		"text/css",
		"text/plain",
		"text/javascript",
		"application/javascript",
		"application/json",
		"application/problem+json",
		"application/openapi+json",
		"application/vnd.oai.openapi+json",
		"image/svg+xml",
	}

	var api huma.API
	r.Group(func(apiRouter chi.Router) {
		apiRouter.Use(middleware.Timeout(60 * time.Second))
		apiRouter.Use(middleware.Compress(5, compressibleMIME...))
		if deps.Auth != nil {
			apiRouter.Use(apiAuthGate(deps.Auth, deps.Config.PublicURL))
		}

		humaCfg := huma.DefaultConfig("FDBase Control Plane API", config.Version)
		humaCfg.Info.Description = "The Open-Source AI Box for FDB, FDO & FDE."
		api = humachi.New(apiRouter, humaCfg)

		registerSystemRoutes(api, deps, probe)
		registerAuthAndSetupRoutes(api, deps)
		registerGatewayRoutes(api, deps)
		registerFabricRoutes(api, deps)
		registerConversationRoutes(api, deps)
		registerKBRoutes(api, deps)
		registerTableRoutes(api, deps)
		registerApprovalAndSampleRoutes(api, deps)
		registerWorkflowRoutes(api, deps)
		registerProjectRoutes(api, deps)
		registerAgentRoomRoutes(api, deps)
		registerGitKBRoutes(api, deps)
		registerMeetingRoutes(api, deps)
		registerExtensionRoutes(api, deps)
		registerExtensionCatalogAndValidationRoutes(api, deps)
		registerCollabRoutes(api, deps)
		registerCloudAssetsRoutes(api, deps)
		registerDevStudioRoutes(api, deps)
		registerChannelRoutes(api, deps)
		registerOpsAndGDPRRoutes(api, deps)
		registerSpaceRoutes(api, deps)
		registerSearchAndResolveRoutes(api, deps)
	})

	// Timeout-free, uncompressed streaming routes (SSE, chunked binary upload part, Range download, XLSX export, Support Bundle ZIP).
	mountStreamingRoute := func(method, pattern string, handler http.HandlerFunc) {
		if deps.Auth != nil {
			r.With(auth.RequireAuth(deps.Auth, deps.Config.PublicURL)).MethodFunc(method, pattern, handler)
		} else {
			r.MethodFunc(method, pattern, handler)
		}
	}
	mountStreamingRoute(http.MethodGet, "/api/v1/auth/events", handleAuthEvents(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/conversations/{id}/events", handleConversationEvents(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/conversations/{id}/stream", handleConversationEvents(deps))
	mountStreamingRoute(http.MethodPut, "/api/v1/spaces/{slug}/uploads/{upload_id}/parts/{part}", handleUploadPart(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/spaces/{slug}/download", handleSpaceDownload(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/tables/{id}/export.xlsx", handleTableExportXLSX(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/tables/{id}/export/csv", handleTableExportCSV(deps))
	mountStreamingRoute(http.MethodPost, "/api/v1/tables/{id}/import/preview", handleTableImportPreview(deps))
	mountStreamingRoute(http.MethodPost, "/api/v1/tables/{id}/import/commit", handleTableImportCommit(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/ops/support-bundle", handleSupportBundleDownload(deps))
	mountStreamingRoute(http.MethodPost, "/api/v1/spaces/{slug}/sqpkg/export", handleSQPKGExport(deps))
	mountStreamingRoute(http.MethodPost, "/api/v1/spaces/{slug}/sqpkg/import", handleSQPKGImport(deps))
	mountStreamingRoute(http.MethodPost, "/api/v1/spaces/{slug}/meetings/transcribe", handleTranscribeMeeting(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/meetings/{id}/audio", handleMeetingAudioStream(deps))
	mountStreamingRoute(http.MethodPost, "/api/v1/meetings/{id}/audio", handleUploadMeetingAudio(deps))
	mountStreamingRoute(http.MethodPost, "/api/v1/meetings/{id}/attachments", handleUploadMeetingAttachment(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/meetings/{id}/export", handleExportMeeting(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/apps/{id}/logs", handleAppLogs(deps))

	// Unified Intelligence Fabric: standard MCP Streamable HTTP server (POST/GET/DELETE /api/v1/mcp).
	// Authenticated via Bearer fdb_... PAT or session cookie, bypasses 60s timeout for SSE keepalive.
	mountStreamingRoute(http.MethodPost, "/api/v1/mcp", handleMCPPost(deps))
	mountStreamingRoute(http.MethodGet, "/api/v1/mcp", handleMCPGet())
	mountStreamingRoute(http.MethodDelete, "/api/v1/mcp", handleMCPDelete())

	mountProviderIcons(r, deps.Config.WebDistDir)

	if deps.Config.WebDistDir != "" {
		mountSPA(r, deps.Config.WebDistDir, deps.Brand)
	}

	return r, api
}

func captureRequestMeta(trustedProxies []string, publicURL string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var cookieVal string
			if c, err := r.Cookie(auth.SessionCookieName); err == nil {
				cookieVal = strings.TrimSpace(c.Value)
			}
			meta := requestMeta{
				isSecure:      auth.IsRequestSecure(r),
				clientIP:      auth.TrustedClientIP(r, trustedProxies),
				userAgent:     r.UserAgent(),
				sessionCookie: cookieVal,
				bearerToken:   extractBearerToken(r),
				origin:        resolveCanonicalOrigin(r, publicURL),
			}
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestMetaKey{}, meta)))
		})
	}
}

func resolveCanonicalOrigin(r *http.Request, publicURL string) string {
	if r != nil {
		host := strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
		if host == "" {
			host = strings.TrimSpace(r.Host)
		}
		if host != "" {
			scheme := "http"
			if auth.IsRequestSecure(r) {
				scheme = "https"
			}
			return scheme + "://" + host
		}
	}
	base := strings.TrimRight(strings.TrimSpace(publicURL), "/")
	if base == "" {
		return "http://localhost:8080"
	}
	return base
}

func extractBearerToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	raw := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(raw) >= 7 && strings.EqualFold(raw[:7], "Bearer ") {
		return strings.TrimSpace(raw[7:])
	}
	return ""
}

func metaFromContext(ctx context.Context) requestMeta {
	if ctx == nil {
		return requestMeta{}
	}
	m, _ := ctx.Value(requestMetaKey{}).(requestMeta)
	return m
}

func extractClientIP(r *http.Request) string {
	host := strings.TrimSpace(r.RemoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		return h
	}
	return host
}

// apiAuthGate protects all /api/v1/* Huma routes except explicitly public bootstrap/login/health/brand/docs paths,
// pre-bootstrap setup helper endpoints when uninitialized, and compute-node Bearer token heartbeats.
func apiAuthGate(authSvc *auth.Service, publicURL string) func(http.Handler) http.Handler {
	requireAuth := auth.RequireAuth(authSvc, publicURL)
	return func(next http.Handler) http.Handler {
		protected := requireAuth(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if isPublicAPIRequest(r) {
				next.ServeHTTP(w, r)
				return
			}
			if isComputeNodeTokenHeartbeatRequest(r) {
				next.ServeHTTP(w, r)
				return
			}
			if isUninitializedAllowedRequest(r) {
				if st, err := authSvc.SetupStatus(r.Context()); err == nil && !st.Initialized {
					next.ServeHTTP(w, r)
					return
				}
			}
			protected.ServeHTTP(w, r)
		})
	}
}

func isComputeNodeTokenHeartbeatRequest(r *http.Request) bool {
	if r.Method != http.MethodPost {
		return false
	}
	if r.URL.Path != "/api/v1/compute-nodes/heartbeat" && r.URL.Path != "/api/v1/devstudio/compute-nodes/heartbeat" {
		return false
	}
	tok := extractBearerToken(r)
	return strings.HasPrefix(tok, devstudio.NodeTokenPrefix)
}

func isUninitializedAllowedRequest(r *http.Request) bool {
	method := r.Method
	path := r.URL.Path
	switch path {
	case "/api/v1/gateway/providers/parse-paste",
		"/api/v1/gateway/providers/probe",
		"/api/v1/gateway/providers/discover":
		return method == http.MethodPost
	case "/api/v1/runtimes":
		return method == http.MethodGet
	default:
		return false
	}
}

func isSystemUninitialized(ctx context.Context, deps Dependencies) bool {
	if deps.Auth == nil {
		return false
	}
	st, err := deps.Auth.SetupStatus(ctx)
	if err != nil {
		return false
	}
	return !st.Initialized
}

func isPublicAPIRequest(r *http.Request) bool {
	method := r.Method
	path := r.URL.Path
	if path == "/api/v1/auth/oidc/providers" && method == http.MethodGet {
		allFlag := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("all")))
		return allFlag != "1" && allFlag != "true"
	}
	switch path {
	case "/openapi.json", "/openapi.yaml", "/docs":
		return true
	case "/api/v1/health", "/api/v1/healthz", "/api/v1/readyz", "/api/v1/capabilities":
		return method == http.MethodGet
	case "/api/v1/brand":
		return method == http.MethodGet
	case "/api/v1/setup/status":
		return method == http.MethodGet
	case "/api/v1/setup/bootstrap":
		return method == http.MethodPost
	case "/api/v1/auth/login", "/api/v1/auth/logout",
		"/api/v1/auth/desktop/exchange",
		"/api/v1/auth/web-ticket/exchange",
		"/api/v1/auth/pair-codes/preview",
		"/api/v1/auth/pair-codes/redeem":
		return method == http.MethodPost
	case "/api/v1/gateway/presets", "/api/v1/gateway/catalog", "/api/v1/samples":
		return method == http.MethodGet
	}
	if strings.HasPrefix(path, "/schemas/") && method == http.MethodGet {
		return true
	}
	return false
}

func buildSessionCookieHeader(rawToken string, expiresAt time.Time, isSecure bool) string {
	maxAge := int(time.Until(expiresAt).Seconds())
	if maxAge < 0 {
		maxAge = 0
	}
	return (&http.Cookie{
		Name:     auth.SessionCookieName,
		Value:    rawToken,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   isSecure,
		Expires:  expiresAt.UTC(),
		MaxAge:   maxAge,
	}).String()
}

func buildClearSessionCookieHeader(isSecure bool) string {
	return (&http.Cookie{
		Name:     auth.SessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   isSecure,
		Expires:  time.Unix(0, 0).UTC(),
		MaxAge:   -1,
	}).String()
}

func currentBrand(deps Dependencies) brand.Config {
	if deps.Brand != nil {
		return deps.Brand.Current()
	}
	return brand.DefaultConfig()
}

func currentOrgID(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.Org.ID) != "" {
		return p.Org.ID
	}
	return defaultOrgID
}

func currentUserID(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.User.ID) != "" {
		return p.User.ID
	}
	return ""
}

func canViewSensitiveColumns(ctx context.Context, deps Dependencies) bool {
	if deps.Auth == nil {
		return true
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return false
	}
	return p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
}

func currentTableActor(ctx context.Context) tables.Actor {
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		return tables.Actor{
			Type: tables.ActorUser,
			ID:   p.User.ID,
		}
	}
	return tables.Actor{
		Type: tables.ActorUser,
		ID:   "local-dev",
	}
}

func requireAdminOrOwner(ctx context.Context, deps Dependencies) (auth.Principal, error) {
	if deps.Auth == nil {
		return auth.Principal{
			Org:  auth.Organization{ID: defaultOrgID},
			User: auth.User{Role: auth.RoleOwner, Status: auth.StatusActive, OrgID: defaultOrgID},
		}, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return auth.Principal{}, huma.Error401Unauthorized("authentication required")
	}
	if p.User.Role != auth.RoleOwner && p.User.Role != auth.RoleAdmin {
		return auth.Principal{}, huma.Error403Forbidden("owner or admin role required")
	}
	return p, nil
}

// requireSessionCookie enforces interactive cookie authentication and rejects Bearer PATs on
// sensitive account/security routes (password changes, user management, sessions, pair codes, PAT issuance, OIDC config).
func requireSessionCookie(ctx context.Context, deps Dependencies) (auth.Principal, error) {
	if deps.Auth == nil {
		return auth.Principal{
			Org:        auth.Organization{ID: defaultOrgID},
			User:       auth.User{Role: auth.RoleOwner, Status: auth.StatusActive, OrgID: defaultOrgID},
			AuthMethod: auth.AuthMethodCookie,
		}, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return auth.Principal{}, huma.Error401Unauthorized("authentication required")
	}
	if p.AuthMethod != auth.AuthMethodCookie {
		return auth.Principal{}, huma.Error403Forbidden("interactive session cookie required for this endpoint")
	}
	return p, nil
}

// executeUserRevocationCascade immediately terminates RunTokens, Conversation SSE streams,
// control-plane Auth Events SSE streams, personal ComputeNode DB tokens & live WS tunnels,
// and broadcasts ha.EventAuthRevoked across HA peers (<= 3s offboarding invariant).
func executeUserRevocationCascade(ctx context.Context, deps Dependencies, orgID, userID, reason string, closeCode int) {
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return
	}
	if deps.RunTokens != nil {
		deps.RunTokens.RevokeUser(userID)
	}
	if deps.Conversations != nil {
		deps.Conversations.BroadcastAuthRevoked(userID)
	}
	if deps.AuthEvents != nil {
		deps.AuthEvents.BroadcastAuthRevoked(userID, reason)
	}
	if deps.DevStudio != nil {
		if _, err := deps.DevStudio.RevokeNodesByOwner(ctx, orgID, userID); err != nil {
			slog.Warn("failed to revoke user compute nodes during auth cascade", "user_id", userID, "error", err)
		}
	}
	if deps.ComputeNodeHub != nil {
		deps.ComputeNodeHub.DisconnectUser(userID, closeCode, reason)
	}
	if deps.HA != nil {
		if pubErr := deps.HA.Publish(ctx, ha.ControlSignal{
			Type:   ha.EventAuthRevoked,
			OrgID:  orgID,
			UserID: userID,
			Reason: reason,
		}); pubErr != nil {
			slog.Warn("failed to broadcast auth_revoked control signal", "user_id", userID, "error", pubErr)
		}
	}
}

func checkSpacePermission(ctx context.Context, deps Dependencies, spaceID, requiredPerm string) error {
	if deps.Auth == nil {
		return nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return huma.Error401Unauthorized("authentication required")
	}
	allowed, err := deps.Auth.CanAccessSpace(ctx, p.User, spaceID, requiredPerm)
	if err != nil {
		return mapErr(err)
	}
	if !allowed {
		return huma.Error403Forbidden("insufficient space permission")
	}
	return nil
}

func pgPoolFromDeps(deps Dependencies) *pgxpool.Pool {
	if deps.DBPool != nil {
		return deps.DBPool
	}
	if deps.Tables != nil {
		if p := deps.Tables.Pool(); p != nil {
			return p
		}
	}
	if deps.KBVFS != nil {
		if p := deps.KBVFS.Pool(); p != nil {
			return p
		}
	}
	if deps.Approvals != nil {
		if p := deps.Approvals.Pool(); p != nil {
			return p
		}
	}
	return nil
}

// resolveSpaceID resolves a space ID from either an explicit spaceID or spaceSlug.
func resolveSpaceID(ctx context.Context, deps Dependencies, spaceID, spaceSlug string) (string, error) {
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)
	if spaceID != "" {
		return spaceID, nil
	}
	if spaceSlug != "" && deps.Store != nil {
		sp, err := deps.Store.GetSpaceBySlug(ctx, spaceSlug)
		if err != nil {
			return "", err
		}
		return sp.ID, nil
	}
	return "", nil
}

// listAccessibleSpaces returns all spaces the caller can access at requiredPerm in a single batch query (no N+1).
func listAccessibleSpaces(ctx context.Context, deps Dependencies, requiredPerm string) ([]storage.Space, error) {
	if deps.Auth == nil {
		if deps.Store == nil {
			return []storage.Space{}, nil
		}
		return deps.Store.ListSpaces(ctx)
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return nil, huma.Error401Unauthorized("authentication required")
	}
	if p.User.Status != auth.StatusActive {
		return []storage.Space{}, nil
	}
	requiredRank := auth.PermissionRank(strings.ToLower(strings.TrimSpace(requiredPerm)))
	if requiredRank == 0 {
		requiredRank = auth.PermissionRank(auth.PermRead)
	}

	if pool := pgPoolFromDeps(deps); pool != nil {
		if p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin {
			rows, err := pool.Query(ctx, `
				SELECT id::text, slug, name, kind, COALESCE(description, ''), COALESCE(mount_path, ''), created_at
				FROM spaces
				WHERE org_id = $1::uuid
				ORDER BY created_at ASC
			`, p.Org.ID)
			if err != nil {
				return nil, mapErr(err)
			}
			defer rows.Close()
			var out []storage.Space
			for rows.Next() {
				var sp storage.Space
				if err := rows.Scan(&sp.ID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt); err != nil {
					return nil, mapErr(err)
				}
				out = append(out, sp)
			}
			return out, rows.Err()
		}

		var deptID any
		if p.User.DepartmentID != nil && strings.TrimSpace(*p.User.DepartmentID) != "" {
			deptID = *p.User.DepartmentID
		}
		rows, err := pool.Query(ctx, `
			SELECT s.id::text, s.slug, s.name, s.kind, COALESCE(s.description, ''), COALESCE(s.mount_path, ''), s.created_at
			FROM spaces s
			WHERE s.org_id = $1::uuid
			  AND EXISTS (
			      SELECT 1
			      FROM space_grants g
			      WHERE g.space_id = s.id
			        AND (
			            (g.subject_type = 'user' AND g.subject_id = $2::uuid)
			            OR (g.subject_type = 'org' AND g.subject_id = $1::uuid)
			            OR ($3::uuid IS NOT NULL AND g.subject_type = 'department' AND g.subject_id = $3::uuid)
			        )
			        AND (
			            CASE g.permission
			                WHEN 'admin' THEN 3
			                WHEN 'write' THEN 2
			                WHEN 'read' THEN 1
			                ELSE 0
			            END
			        ) >= $4
			  )
			ORDER BY s.created_at ASC
		`, p.Org.ID, p.User.ID, deptID, requiredRank)
		if err != nil {
			return nil, mapErr(err)
		}
		defer rows.Close()
		var out []storage.Space
		for rows.Next() {
			var sp storage.Space
			if err := rows.Scan(&sp.ID, &sp.Slug, &sp.Name, &sp.Kind, &sp.Description, &sp.MountPath, &sp.CreatedAt); err != nil {
				return nil, mapErr(err)
			}
			out = append(out, sp)
		}
		return out, rows.Err()
	}

	if deps.Store == nil {
		return []storage.Space{}, nil
	}
	spList, err := deps.Store.ListSpaces(ctx)
	if err != nil {
		return nil, mapErr(err)
	}
	out := make([]storage.Space, 0, len(spList))
	for _, sp := range spList {
		if err := checkSpacePermission(ctx, deps, sp.ID, requiredPerm); err == nil {
			out = append(out, sp)
		}
	}
	return out, nil
}

// requireMemberOrWriteAccess requires an authenticated active user who is owner/admin/fde,
// or a member who holds write permission on at least one org space (blocks read-only viewers).
func requireMemberOrWriteAccess(ctx context.Context, deps Dependencies) (auth.Principal, error) {
	if deps.Auth == nil {
		return auth.Principal{
			Org:  auth.Organization{ID: defaultOrgID},
			User: auth.User{Role: auth.RoleOwner, Status: auth.StatusActive, OrgID: defaultOrgID},
		}, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return auth.Principal{}, huma.Error401Unauthorized("authentication required")
	}
	if p.User.Status != auth.StatusActive {
		return auth.Principal{}, huma.Error403Forbidden("inactive user account")
	}
	switch p.User.Role {
	case auth.RoleOwner, auth.RoleAdmin, auth.RoleFDE:
		return p, nil
	case auth.RoleMember:
		writable, err := listAccessibleSpaces(ctx, deps, auth.PermWrite)
		if err != nil {
			return auth.Principal{}, err
		}
		hasSharedWrite := false
		for _, sp := range writable {
			if sp.Kind != "personal" {
				hasSharedWrite = true
				break
			}
		}
		if !hasSharedWrite {
			return auth.Principal{}, huma.Error403Forbidden("shared space write permission or admin/fde role required")
		}
		return p, nil
	default:
		return auth.Principal{}, huma.Error403Forbidden("insufficient role permission")
	}
}

func registerSystemRoutes(api huma.API, deps Dependencies, probe func(context.Context) HarnessProbeStatus) {
	huma.Register(api, huma.Operation{
		OperationID: "get-health",
		Method:      http.MethodGet,
		Path:        "/api/v1/health",
		Summary:     "Health check",
		Tags:        []string{"System"},
	}, func(ctx context.Context, _ *struct{}) (*HealthOutput, error) {
		out := &HealthOutput{}
		out.Body.Status = "ok"
		out.Body.Service = "fdbase"
		out.Body.Version = config.Version
		out.Body.Timestamp = time.Now().UTC().Format(time.RFC3339)
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-capabilities",
		Method:      http.MethodGet,
		Path:        "/api/v1/capabilities",
		Summary:     "Public version, protocol, and feature capability handshake for Desktop, Web, and CLI clients",
		Tags:        []string{"System"},
	}, func(ctx context.Context, _ *struct{}) (*CapabilitiesOutput, error) {
		out := &CapabilitiesOutput{}
		out.Body.ServerVersion = config.Version
		out.Body.APIVersion = "v1"
		out.Body.MinDesktopVersion = "0.2.0"
		out.Body.WSProtocolVersion = 1
		out.Body.SetupTokenRequired = strings.TrimSpace(deps.Config.SetupToken) != ""
		out.Body.PasswordLoginEnabled = true
		if deps.Auth != nil {
			if st, err := deps.Auth.SetupStatus(ctx); err == nil {
				out.Body.SetupRequired = !st.Initialized
			}
			out.Body.PasswordLoginEnabled = deps.Auth.PasswordLoginEnabled(ctx)
		}
		if deps.OIDC != nil {
			if providers, err := deps.OIDC.ListProviders(ctx, "", true); err == nil && len(providers) > 0 {
				out.Body.OIDCEnabled = true
			}
		}
		out.Body.Features = []string{
			"capabilities",
			"password_lifecycle",
			"sessions",
			"desktop_oidc_exchange",
			"pair_codes",
			"auth_events",
			"desktop_local_sync",
			"desktop_bearer_token",
			"web_session_ticket",
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-system-info",
		Method:      http.MethodGet,
		Path:        "/api/v1/system/info",
		Summary:     "System and harness status (admin/owner only)",
		Tags:        []string{"System"},
	}, func(ctx context.Context, _ *struct{}) (*SystemInfoOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		out := &SystemInfoOutput{}
		out.Body.Name = "FDBase"
		out.Body.Version = config.Version
		out.Body.ControlBase = "go-chi-huma"
		if deps.Store != nil {
			out.Body.StorageBackend = deps.Store.BackendName()
		} else {
			out.Body.StorageBackend = "postgresql"
		}
		out.Body.DataDir = deps.Config.DataDir
		out.Body.DatabaseSet = deps.Config.DatabaseURL != ""
		out.Body.AuthEnabled = deps.Auth != nil
		out.Body.Harness = probe(ctx)
		out.Body.Modules = []string{
			"auth",
			"brand",
			"gateway",
			"conversations",
			"kb",
			"tables",
			"approvals",
			"samples",
			"spaces",
			"hub",
			"workflows",
			"channels",
			"ops",
			"projects",
			"agent-rooms",
			"git-kb",
			"meetings",
			"collab",
			"cloud-assets",
			"dev-studio",
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-brand",
		Method:      http.MethodGet,
		Path:        "/api/v1/brand",
		Summary:     "Get active white-label brand configuration",
		Tags:        []string{"System"},
	}, func(_ context.Context, _ *struct{}) (*BrandOutput, error) {
		return &BrandOutput{Body: currentBrand(deps)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reload-brand",
		Method:      http.MethodPost,
		Path:        "/api/v1/brand/reload",
		Summary:     "Reload white-label brand cache and broadcast reload signal across HA peers",
		Tags:        []string{"System"},
	}, func(ctx context.Context, _ *struct{}) (*BrandReloadOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		cfg := currentBrand(deps)
		if deps.HA != nil {
			if err := deps.HA.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventBrandReloaded,
				OrgID:  currentOrgID(ctx),
				Reason: "brand_reloaded",
			}); err != nil {
				slog.Warn("failed to broadcast brand_reloaded control signal", "error", err)
			}
		}
		out := &BrandReloadOutput{}
		out.Body.Reloaded = true
		out.Body.Brand = cfg
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-system-cluster",
		Method:      http.MethodGet,
		Path:        "/api/v1/system/cluster",
		Summary:     "Get sanitized multi-node HA cluster status and online peer inventory",
		Tags:        []string{"System"},
	}, func(ctx context.Context, _ *struct{}) (*ClusterStatusOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		out := &ClusterStatusOutput{}
		if deps.HA == nil {
			nodeID := strings.TrimSpace(deps.Config.NodeID)
			if nodeID == "" {
				nodeID = "fdbase-node-local"
			}
			out.Body.HAEnabled = false
			out.Body.NodeID = nodeID
			out.Body.BusConnected = false
			out.Body.PeerURL = strings.TrimSpace(deps.Config.NodePeerURL)
			out.Body.Nodes = []ha.PeerInfo{
				{
					NodeID:   nodeID,
					PeerURL:  strings.TrimSpace(deps.Config.NodePeerURL),
					Status:   "online",
					Self:     true,
					LastSeen: time.Now().UTC(),
				},
			}
			return out, nil
		}
		out.Body.HAEnabled = true
		out.Body.NodeID = deps.HA.NodeID()
		out.Body.Channel = deps.HA.Channel()
		out.Body.BusConnected = deps.HA.Connected()
		if peers := deps.HA.Peers(); peers != nil {
			out.Body.PeerURL = peers.SelfURL()
			out.Body.Nodes = peers.Snapshot()
		} else {
			out.Body.Nodes = []ha.PeerInfo{}
		}
		return out, nil
	})
}

func mapErrStatus(err error) int {
	var ge *gateway.GatewayError
	if errors.As(err, &ge) && ge != nil {
		return ge.HTTPStatus()
	}
	switch {
	case errors.Is(err, auth.ErrAlreadyInitialized):
		return http.StatusGone
	case errors.Is(err, auth.ErrInvalidCredentials),
		errors.Is(err, auth.ErrUserDisabled),
		errors.Is(err, auth.ErrUnauthorized),
		errors.Is(err, auth.ErrInvalidChallenge),
		errors.Is(err, auth.ErrOIDCInvalidToken),
		errors.Is(err, gateway.ErrRunTokenInvalid),
		errors.Is(err, gateway.ErrRunTokenExpired),
		errors.Is(err, gateway.ErrRunTokenRevoked),
		errors.Is(err, bridge.ErrInvalidSignature),
		errors.Is(err, bridge.ErrTimestampOutOfWindow),
		errors.Is(err, cloudassets.ErrAuthFailed),
		errors.Is(err, devstudio.ErrInvalidNodeToken):
		return http.StatusUnauthorized
	case errors.Is(err, auth.ErrForbidden),
		errors.Is(err, auth.ErrCSRFMismatch),
		errors.Is(err, auth.ErrPasswordChangeRequired),
		errors.Is(err, auth.ErrOIDCProviderDisabled),
		errors.Is(err, auth.ErrOIDCProvisionDisabled),
		errors.Is(err, gateway.ErrLocalOnlyViolation),
		errors.Is(err, gateway.ErrSSRFBlocked),
		errors.Is(err, conversations.ErrLocalOnlyViolation),
		errors.Is(err, tables.ErrForbidden),
		errors.Is(err, projects.ErrForbidden),
		errors.Is(err, agentrooms.ErrExternalAgentBlocked),
		errors.Is(err, gitkb.ErrSSRFBlocked),
		errors.Is(err, meetings.ErrPersonalIsolationRequired),
		errors.Is(err, meetings.ErrVoiceprintForbidden),
		errors.Is(err, cloudassets.ErrPublicCloudForbidden),
		errors.Is(err, cloudassets.ErrSSRFBlocked),
		errors.Is(err, devstudio.ErrTableNotAllowed),
		errors.Is(err, devstudio.ErrPermissionDenied):
		return http.StatusForbidden
	case errors.Is(err, gateway.ErrQuotaExceeded):
		return http.StatusPaymentRequired
	case errors.Is(err, gateway.ErrPIIBlocked):
		return http.StatusUnprocessableEntity
	case errors.Is(err, gateway.ErrRateLimited),
		errors.Is(err, auth.ErrRateLimited):
		return http.StatusTooManyRequests
	case errors.Is(err, conversations.ErrHITLTimeout):
		return http.StatusGatewayTimeout
	case errors.Is(err, storage.ErrNotFound),
		errors.Is(err, os.ErrNotExist),
		errors.Is(err, auth.ErrNotFound),
		errors.Is(err, gateway.ErrNotFound),
		errors.Is(err, gateway.ErrModelNotFound),
		errors.Is(err, conversations.ErrNotFound),
		errors.Is(err, kb.ErrSpaceNotFound),
		errors.Is(err, kb.ErrFileNotFound),
		errors.Is(err, kb.ErrUploadNotFound),
		errors.Is(err, kb.ErrSheetNotFound),
		errors.Is(err, tables.ErrNotFound),
		errors.Is(err, approvals.ErrNotFound),
		errors.Is(err, samples.ErrUnknownKit),
		errors.Is(err, workflows.ErrNotFound),
		errors.Is(err, projects.ErrNotFound),
		errors.Is(err, agentrooms.ErrNotFound),
		errors.Is(err, gitkb.ErrNotFound),
		errors.Is(err, meetings.ErrNotFound),
		errors.Is(err, collab.ErrNotFound),
		errors.Is(err, cloudassets.ErrNotFound),
		errors.Is(err, devstudio.ErrNotFound),
		errors.Is(err, devstudio.ErrReleaseNotFound),
		errors.Is(err, channels.ErrNotFound),
		errors.Is(err, coreops.ErrNotFound),
		errors.Is(err, platformjobs.ErrJobNotFound):
		return http.StatusNotFound
	case errors.Is(err, storage.ErrConflict),
		errors.Is(err, auth.ErrConflict),
		errors.Is(err, gateway.ErrConflict),
		errors.Is(err, gateway.ErrSettingsConflict),
		errors.Is(err, conversations.ErrConflict),
		errors.Is(err, kb.ErrPathConflict),
		errors.Is(err, tables.ErrConflict),
		errors.Is(err, tables.ErrVersionConflict),
		errors.Is(err, tables.ErrFieldHasDependents),
		errors.Is(err, tables.ErrIndexLimitExceeded),
		errors.Is(err, tables.ErrRecordLocked),
		errors.Is(err, approvals.ErrAlreadyDecided),
		errors.Is(err, approvals.ErrExpired),
		errors.Is(err, workflows.ErrRunNotWaiting),
		errors.Is(err, workflows.ErrWorkflowDisabled),
		errors.Is(err, projects.ErrConflict),
		errors.Is(err, projects.ErrInvalidState),
		errors.Is(err, agentrooms.ErrConflict),
		errors.Is(err, agentrooms.ErrRoomStopped),
		errors.Is(err, gitkb.ErrConflict),
		errors.Is(err, collab.ErrConflict),
		errors.Is(err, cloudassets.ErrConflict),
		errors.Is(err, devstudio.ErrConflict),
		errors.Is(err, devstudio.ErrReleaseExists),
		errors.Is(err, channels.ErrConflict),
		errors.Is(err, bridge.ErrDuplicateDelivery),
		errors.Is(err, platformjobs.ErrNotDiscarded),
		errors.Is(err, platformjobs.ErrDuplicateJob):
		return http.StatusConflict
	case errors.Is(err, kb.ErrDiskFull),
		errors.Is(err, kb.ErrQuotaExceeded),
		errors.Is(err, gitkb.ErrQuotaExceeded):
		return http.StatusInsufficientStorage
	case errors.Is(err, agentrooms.ErrLoopCircuitTripped),
		errors.Is(err, agentrooms.ErrBudgetExceeded):
		return http.StatusTooManyRequests
	case errors.Is(err, agentrooms.ErrImportTooLarge):
		return http.StatusRequestEntityTooLarge
	case errors.Is(err, storage.ErrInvalid),
		errors.Is(err, kb.ErrPathEscape),
		errors.Is(err, kb.ErrIsDir),
		errors.Is(err, kb.ErrTooLarge),
		errors.Is(err, auth.ErrInvalidInput),
		errors.Is(err, auth.ErrPasswordNotConfigured),
		errors.Is(err, auth.ErrOIDCInvalidState),
		errors.Is(err, gateway.ErrInvalid),
		errors.Is(err, conversations.ErrInvalid),
		errors.Is(err, kb.ErrInvalidPath),
		errors.Is(err, kb.ErrInvalidSpaceSlug),
		errors.Is(err, kb.ErrInvalidPartIndex),
		errors.Is(err, kb.ErrInvalidInput),
		errors.Is(err, kb.ErrUploadIncomplete),
		errors.Is(err, kb.ErrUploadSizeMismatch),
		errors.Is(err, kb.ErrPartTooLarge),
		errors.Is(err, kb.ErrUnsupportedFormat),
		errors.Is(err, kb.ErrUnsafeRefineryURL),
		errors.Is(err, tables.ErrInvalid),
		errors.Is(err, tables.ErrCellValueTooLarge),
		errors.Is(err, tables.ErrCyclicFormula),
		errors.Is(err, tables.ErrFormulaInvalid),
		errors.Is(err, tables.ErrFormulaTooComplex),
		errors.Is(err, approvals.ErrInvalidInput),
		errors.Is(err, samples.ErrInvalidInput),
		errors.Is(err, workflows.ErrInvalidInput),
		errors.Is(err, workflows.ErrMaxDepthExceeded),
		errors.Is(err, workflows.ErrInvalidCron),
		errors.Is(err, projects.ErrInvalidInput),
		errors.Is(err, agentrooms.ErrInvalidInput),
		errors.Is(err, agentrooms.ErrUnsupportedFormat),
		errors.Is(err, gitkb.ErrInvalidInput),
		errors.Is(err, gitkb.ErrCommitUnreachable),
		errors.Is(err, meetings.ErrInvalidInput),
		errors.Is(err, meetings.ErrConsentRequired),
		errors.Is(err, meetings.ErrUnsafeASRURL),
		errors.Is(err, collab.ErrInvalidInput),
		errors.Is(err, cloudassets.ErrInvalidInput),
		errors.Is(err, cloudassets.ErrUnsupportedExport),
		errors.Is(err, devstudio.ErrInvalidInput),
		errors.Is(err, devstudio.ErrInvalidToneBlocks),
		errors.Is(err, devstudio.ErrMaliciousSkill),
		errors.Is(err, devstudio.ErrUnsafeSQL),
		errors.Is(err, devstudio.ErrUnsupportedDriver),
		errors.Is(err, devstudio.ErrUnsafeSQPKG),
		errors.Is(err, devstudio.ErrUnsafeArtifact),
		errors.Is(err, channels.ErrInvalidInput),
		errors.Is(err, channels.ErrRiskAckRequired),
		errors.Is(err, coreops.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidChannel):
		return http.StatusBadRequest
	case errors.Is(err, gitkb.ErrInvalidWebhookSignature):
		return http.StatusUnauthorized
	case errors.Is(err, meetings.ErrRawPurged):
		return http.StatusGone
	case errors.Is(err, meetings.ErrASRFailed),
		errors.Is(err, kb.ErrExternalRefineryFailed),
		errors.Is(err, devstudio.ErrHealthCheckFailed):
		return http.StatusBadGateway
	case errors.Is(err, conversations.ErrAdmissionDenied),
		errors.Is(err, auth.ErrOIDCVaultRequired),
		errors.Is(err, channels.ErrVaultRequired),
		errors.Is(err, gitkb.ErrDatabaseRequired),
		errors.Is(err, gitkb.ErrVaultRequired),
		errors.Is(err, meetings.ErrDatabaseRequired),
		errors.Is(err, meetings.ErrASRNotConfigured),
		errors.Is(err, collab.ErrDatabaseRequired),
		errors.Is(err, cloudassets.ErrDatabaseRequired),
		errors.Is(err, cloudassets.ErrVaultRequired),
		errors.Is(err, devstudio.ErrDatabaseRequired),
		errors.Is(err, devstudio.ErrVaultRequired),
		errors.Is(err, coreops.ErrDatabaseRequired),
		errors.Is(err, platformjobs.ErrNilPool),
		errors.Is(err, platformjobs.ErrNilTx),
		errors.Is(err, platformjobs.ErrPoolClosed):
		return http.StatusServiceUnavailable
	default:
		return http.StatusInternalServerError
	}
}

// gatewayStatusError implements huma.StatusError + huma.ContentTypeFilter so Huma serializes
// gateway errors into the frozen JSON envelope {ok:false, code, message, params, detail}.
type gatewayStatusError struct {
	OK      bool           `json:"ok"`
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Params  map[string]any `json:"params,omitempty"`
	Detail  string         `json:"detail,omitempty"`

	status int
}

func (e *gatewayStatusError) GetStatus() int {
	if e == nil || e.status <= 0 {
		return http.StatusInternalServerError
	}
	return e.status
}

func (e *gatewayStatusError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

func (e *gatewayStatusError) ContentType(_ string) string {
	return "application/json"
}

func gatewayErrorToHuma(ge *gateway.GatewayError) error {
	if ge == nil {
		return nil
	}
	return &gatewayStatusError{
		OK:      false,
		Code:    ge.Code,
		Message: ge.Message,
		Params:  ge.Params,
		Detail:  ge.Detail,
		status:  ge.HTTPStatus(),
	}
}

func mapGatewayErr(err error) error {
	if err == nil {
		return nil
	}
	if ge, ok := gateway.AsGatewayError(err); ok {
		return gatewayErrorToHuma(ge)
	}
	return mapErr(err)
}

func gatewayNetworkPolicy(deps Dependencies) gateway.NetworkPolicyConfig {
	if deps.Gateway != nil {
		return deps.Gateway.NetworkPolicy()
	}
	var blocked []int
	if p := netsec.ParseListenPort(deps.Config.Port); p > 0 {
		blocked = []int{p}
	}
	return gateway.NetworkPolicyConfig{
		AllowPrivateLAN: deps.Config.GatewayAllowPrivateLAN,
		BlockedPorts:    blocked,
	}
}

func mapErr(err error) error {
	var ge *gateway.GatewayError
	if errors.As(err, &ge) && ge != nil {
		return gatewayErrorToHuma(ge)
	}
	status := mapErrStatus(err)
	return huma.NewError(status, err.Error())
}

func writeRawErr(w http.ResponseWriter, err error) {
	status := mapErrStatus(err)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
}

func writeHumaOrPlainErr(w http.ResponseWriter, err error) {
	var se huma.StatusError
	status := http.StatusInternalServerError
	if errors.As(err, &se) {
		status = se.GetStatus()
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
}

// mountProviderIcons serves static brand icons for the 200+ provider catalog at /provider-icons/*
// with long-lived immutable cache headers and strict 404 semantics (never swallowed into SPA index.html).
func mountProviderIcons(r chi.Router, distDir string) {
	resolveIconDir := func() string {
		var candidates []string
		if strings.TrimSpace(distDir) != "" {
			if absDist, err := filepath.Abs(distDir); err == nil {
				candidates = append(candidates,
					filepath.Join(absDist, "provider-icons"),
					filepath.Join(filepath.Dir(absDist), "public", "provider-icons"),
				)
			}
		}
		for _, rel := range []string{
			"web/dist/provider-icons",
			"web/public/provider-icons",
			"../web/dist/provider-icons",
			"../web/public/provider-icons",
		} {
			if abs, err := filepath.Abs(rel); err == nil {
				candidates = append(candidates, abs)
			}
		}
		for _, dir := range candidates {
			if info, err := os.Stat(dir); err == nil && info.IsDir() {
				return dir
			}
		}
		return ""
	}

	r.Get("/provider-icons/*", func(w http.ResponseWriter, req *http.Request) {
		rel := strings.TrimPrefix(req.URL.Path, "/provider-icons/")
		if rel == "" || strings.Contains(rel, "/") || strings.Contains(rel, "\\") || strings.Contains(rel, "..") {
			http.NotFound(w, req)
			return
		}
		iconDir := resolveIconDir()
		if iconDir == "" {
			http.NotFound(w, req)
			return
		}
		target := filepath.Join(iconDir, rel)
		info, err := os.Stat(target)
		if err != nil || info.IsDir() {
			http.NotFound(w, req)
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		http.ServeFile(w, req, target)
	})
}

// mountSPA serves static Web OS assets and dynamically injects Zero-FOUC brand.json
// metadata into index.html (replacing <!--FDBASE_BRAND--> on every HTML shell response).
func mountSPA(r chi.Router, distDir string, brandMgr *brand.Manager) {
	absDist, err := filepath.Abs(distDir)
	if err != nil {
		return
	}
	indexPath := filepath.Join(absDist, "index.html")
	if _, err := os.Stat(indexPath); err != nil {
		// Fallback to ./web/dist when launched from repository root while WebDistDir defaulted to ../web/dist.
		if alt, altErr := filepath.Abs("web/dist"); altErr == nil {
			if _, statErr := os.Stat(filepath.Join(alt, "index.html")); statErr == nil {
				absDist = alt
				indexPath = filepath.Join(absDist, "index.html")
			} else {
				return
			}
		} else {
			return
		}
	}

	var (
		indexMu       sync.RWMutex
		cachedHTML    []byte
		cachedModTime time.Time
	)
	loadIndexHTML := func() ([]byte, error) {
		st, err := os.Stat(indexPath)
		if err != nil {
			return nil, err
		}
		indexMu.RLock()
		if len(cachedHTML) > 0 && st.ModTime().Equal(cachedModTime) {
			out := cachedHTML
			indexMu.RUnlock()
			return out, nil
		}
		indexMu.RUnlock()

		raw, err := os.ReadFile(indexPath)
		if err != nil {
			return nil, err
		}
		indexMu.Lock()
		cachedHTML = raw
		cachedModTime = st.ModTime()
		indexMu.Unlock()
		return raw, nil
	}

	serveIndex := func(w http.ResponseWriter, req *http.Request) {
		rawHTML, readErr := loadIndexHTML()
		if readErr != nil {
			http.Error(w, "failed to load index.html", http.StatusInternalServerError)
			return
		}
		locale := strings.TrimSpace(req.URL.Query().Get("locale"))
		if locale == "" {
			locale = brand.LocaleFromAcceptLanguage(req.Header.Get("Accept-Language"))
		}
		var rendered []byte
		if brandMgr != nil {
			rendered = brandMgr.InjectHTML(rawHTML, locale)
		} else {
			rendered = brand.InjectHTML(brand.DefaultConfig(), rawHTML, locale)
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(rendered)
	}

	compressStatic := middleware.Compress(5)
	fileServer := http.FileServer(http.Dir(absDist))
	compressedFileServer := compressStatic(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasPrefix(req.URL.Path, "/assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=3600")
		}
		fileServer.ServeHTTP(w, req)
	}))
	compressedIndex := compressStatic(http.HandlerFunc(serveIndex))

	r.NotFound(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasPrefix(req.URL.Path, "/api/") ||
			strings.HasPrefix(req.URL.Path, "/gateway/") ||
			strings.HasPrefix(req.URL.Path, "/apps/") ||
			strings.HasPrefix(req.URL.Path, "/provider-icons/") ||
			req.URL.Path == "/openapi.json" ||
			req.URL.Path == "/docs" {
			http.NotFound(w, req)
			return
		}
		if req.URL.Path == "/" || req.URL.Path == "/index.html" {
			compressedIndex.ServeHTTP(w, req)
			return
		}
		candidate := filepath.Join(absDist, filepath.Clean(req.URL.Path))
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			compressedFileServer.ServeHTTP(w, req)
			return
		}
		compressedIndex.ServeHTTP(w, req)
	})
}

func resolveCallerSpacePerm(ctx context.Context, deps Dependencies, spaceID string) (userID, userRole, spacePerm string, err error) {
	if deps.Auth == nil {
		return "local-dev", auth.RoleOwner, auth.PermAdmin, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return "", "", "", huma.Error401Unauthorized("authentication required")
	}
	userID = p.User.ID
	userRole = p.User.Role
	for _, perm := range []string{auth.PermAdmin, auth.PermWrite, auth.PermRead} {
		allowed, aErr := deps.Auth.CanAccessSpace(ctx, p.User, spaceID, perm)
		if aErr != nil {
			return "", "", "", mapErr(aErr)
		}
		if allowed {
			return userID, userRole, perm, nil
		}
	}
	return userID, userRole, "", huma.Error403Forbidden("insufficient space permission")
}

// --- M7: Multi-Node HA Control-Plane & Owner-Node SSE Routing Helpers ---

func bindHAControlHandlers(deps Dependencies) {
	if deps.HA == nil {
		return
	}
	nodeID := deps.HA.NodeID()

	deps.HA.Subscribe(ha.EventAuthRevoked, func(_ context.Context, sig ha.ControlSignal) {
		if sig.UserID == "" {
			return
		}
		if deps.RunTokens != nil {
			deps.RunTokens.RevokeUser(sig.UserID)
		}
		if deps.Conversations != nil {
			deps.Conversations.BroadcastAuthRevoked(sig.UserID)
		}
		if deps.AuthEvents != nil {
			deps.AuthEvents.BroadcastAuthRevoked(sig.UserID, sig.Reason)
		}
		if deps.DevStudio != nil {
			go func(orgID, userID string) {
				rCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				_, _ = deps.DevStudio.RevokeNodesByOwner(rCtx, orgID, userID)
			}(sig.OrgID, sig.UserID)
		}
		if deps.ComputeNodeHub != nil {
			closeCode := int(bridge.StatusCodeAuthRevoked)
			if sig.Reason == "user_disabled" {
				closeCode = int(bridge.StatusCodeUserDisabled)
			}
			deps.ComputeNodeHub.DisconnectUser(sig.UserID, closeCode, sig.Reason)
		}
	})

	deps.HA.Subscribe(ha.EventNodeRevoked, func(_ context.Context, sig ha.ControlSignal) {
		if sig.NodeSlug == "" || deps.ComputeNodeHub == nil {
			return
		}
		deps.ComputeNodeHub.DisconnectNode(sig.NodeSlug, int(bridge.StatusCodeAuthRevoked), sig.Reason)
	})

	deps.HA.Subscribe(ha.EventRunCancel, func(_ context.Context, sig ha.ControlSignal) {
		if deps.Conversations == nil || sig.ConvID == "" {
			return
		}
		if sig.TargetNode != "" && sig.TargetNode != nodeID {
			return
		}
		go func(convID string) {
			abortCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := deps.Conversations.AbortConversation(abortCtx, convID); err != nil {
				slog.Warn("ha remote run_cancel local abort failed", "node_id", nodeID, "conversation_id", convID, "error", err)
			}
		}(sig.ConvID)
	})

	deps.HA.Subscribe(ha.EventKillSwitch, func(_ context.Context, sig ha.ControlSignal) {
		if deps.Conversations == nil {
			return
		}
		go func(orgID string) {
			ksCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if _, err := deps.Conversations.KillSwitchAll(ksCtx, orgID); err != nil {
				slog.Warn("ha remote kill_switch local execution failed", "node_id", nodeID, "org_id", orgID, "error", err)
			}
		}(sig.OrgID)
	})

	deps.HA.Subscribe(ha.EventApprovalDecided, func(_ context.Context, sig ha.ControlSignal) {
		if deps.EventBus == nil {
			return
		}
		data := sig.Data
		if len(data) == 0 {
			data, _ = json.Marshal(approvals.ApprovalEventData{
				ApprovalID: sig.ApprovalID,
				OrgID:      sig.OrgID,
				Status:     sig.Decision,
			})
		}
		pubCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = deps.EventBus.Publish(pubCtx, drivers.Event{
			Type:   approvals.EventApprovalDecided,
			Source: "ha:" + sig.Origin,
			OrgID:  sig.OrgID,
			Data:   data,
		})
	})

	deps.HA.Subscribe(ha.EventBrandReloaded, func(_ context.Context, _ ha.ControlSignal) {
		if deps.Brand != nil {
			_ = deps.Brand.Current()
		}
	})
}

func isActiveAgentRunStatus(status string) bool {
	switch status {
	case conversations.RunStatusQueued,
		conversations.RunStatusRunning,
		conversations.RunStatusWaitingApproval:
		return true
	default:
		return false
	}
}

func resolveRemoteRunOwnerNode(ctx context.Context, deps Dependencies, convID, runID string) string {
	if deps.HA == nil || deps.Conversations == nil {
		return ""
	}
	runs, err := deps.Conversations.ListRuns(ctx, convID)
	if err != nil || len(runs) == 0 {
		return ""
	}
	selfID := deps.HA.NodeID()
	for _, run := range runs {
		if runID != "" && run.ID != runID {
			continue
		}
		if !isActiveAgentRunStatus(run.Status) {
			if runID != "" {
				return ""
			}
			continue
		}
		owner := strings.TrimSpace(run.OwnerNode)
		if owner != "" && owner != selfID {
			return owner
		}
		if owner == selfID {
			return ""
		}
	}
	return ""
}

func abortConversationWithHA(ctx context.Context, deps Dependencies, conv conversations.Conversation) error {
	if deps.HA == nil {
		return deps.Conversations.AbortConversation(ctx, conv.ID)
	}
	selfID := deps.HA.NodeID()
	runs, err := deps.Conversations.ListRuns(ctx, conv.ID)
	if err != nil {
		return deps.Conversations.AbortConversation(ctx, conv.ID)
	}

	remoteOwners := make(map[string]string) // owner_node -> latest run_id
	hasLocalActive := false
	for _, run := range runs {
		if !isActiveAgentRunStatus(run.Status) {
			continue
		}
		owner := strings.TrimSpace(run.OwnerNode)
		if owner != "" && owner != selfID {
			if _, exists := remoteOwners[owner]; !exists {
				remoteOwners[owner] = run.ID
			}
		} else {
			hasLocalActive = true
		}
	}

	if len(remoteOwners) == 0 {
		return deps.Conversations.AbortConversation(ctx, conv.ID)
	}

	for ownerNode, runID := range remoteOwners {
		pubErr := deps.HA.Publish(ctx, ha.ControlSignal{
			Type:       ha.EventRunCancel,
			OrgID:      conv.OrgID,
			ConvID:     conv.ID,
			RunID:      runID,
			TargetNode: ownerNode,
			Reason:     "remote_stop",
		})
		if pubErr != nil {
			slog.Warn("ha run_cancel PG NOTIFY failed; attempting direct peer cancel fallback",
				"node_id", selfID,
				"owner_node", ownerNode,
				"conversation_id", conv.ID,
				"error", pubErr,
			)
			if peerURL, ok := deps.HA.ResolvePeerURL(ownerNode); ok {
				if directErr := ha.SendInternalCancel(ctx, peerURL, ha.InternalCancelRequest{
					ConversationID: conv.ID,
					RunID:          runID,
					Reason:         "remote_stop_fallback",
				}, selfID, deps.HA.ClusterSecret(), nil); directErr != nil {
					slog.Warn("ha direct peer cancel fallback failed", "owner_node", ownerNode, "error", directErr)
				}
			}
		}
	}

	if hasLocalActive {
		return deps.Conversations.AbortConversation(ctx, conv.ID)
	}
	return nil
}

func handleInternalClusterRunCancel(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.HA == nil || deps.Conversations == nil {
			http.Error(w, "ha cluster cancel unavailable", http.StatusServiceUnavailable)
			return
		}
		if secret := deps.HA.ClusterSecret(); secret != "" {
			if _, ok := ha.VerifyRequest(r, secret, time.Now().UTC(), ha.DefaultSignatureMaxSkew); !ok {
				http.Error(w, "invalid cluster HMAC signature", http.StatusUnauthorized)
				return
			}
		}
		var req ha.InternalCancelRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil || strings.TrimSpace(req.ConversationID) == "" {
			http.Error(w, "invalid cancel request", http.StatusBadRequest)
			return
		}
		if err := deps.Conversations.AbortConversation(r.Context(), strings.TrimSpace(req.ConversationID)); err != nil {
			writeRawErr(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"aborted":         true,
			"conversation_id": strings.TrimSpace(req.ConversationID),
			"node_id":         deps.HA.NodeID(),
		})
	}
}

// serveConversationDBTailSSE provides graceful SSE degradation via DB cursor polling when
// a run's owner_node peer URL is unconfigured, unreachable, or guarded against proxy loops.

func writeJSONStatusError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg, "detail": msg})
}
