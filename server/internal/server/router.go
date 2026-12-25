package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// nodeTokenPrefix references Layer 1 compute.NodeTokenPrefix (zero optional module imports).
const nodeTokenPrefix = compute.NodeTokenPrefix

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

// HACallbacks decouples control-bus signal handling from domain services and optional modules.
type HACallbacks struct {
	OnAuthRevoked func(sig ha.ControlSignal)
	OnNodeRevoked func(sig ha.ControlSignal)
	OnRunRevoked  func(sig ha.ControlSignal)
	OnRunCancel   func(sig ha.ControlSignal)
	OnKillSwitch  func(sig ha.ControlSignal)
}

// ShellConfig holds ONLY core HTTP shell collaborators needed for middleware, Auth Gate,
// system/brand/cluster endpoints, Gateway proxy mount, and Zero-FOUC SPA hosting.
// Domain routes are injected cleanly via httpx.RouteRegistrar (zero God Struct, zero pgxpool, zero modules/*).
type ShellConfig struct {
	Config       config.Config
	Store        storage.Store
	HarnessInfo  func(ctx context.Context) HarnessProbeStatus
	Ops          drivers.OpsProbe
	Auth         *auth.Service
	OIDC         *auth.OIDCService
	Brand        *brand.Manager
	GatewayProxy http.Handler
	Metrics      *coreops.MetricsCollector
	Updates      *coreops.UpdateService
	HA           *ha.ControlBus
	EventBus     drivers.EventBus
	HACallbacks  HACallbacks

	// Cordis runtime & 1-RTT shell bootstrap collaborators.
	Approvals             *approvals.Service
	ExtRegistry           *registry.Registry
	Container             *extruntime.Container
	CountPendingApprovals func(ctx context.Context, orgID string, allowedSpaceIDs []string, isAdmin bool) (int64, error)
	HasPGVector           bool
	RefineryEnabled       bool
	AllowedEntryOrigins   []string
	StrictSlots           bool

	// Optional /metrics isolation controls:
	//   - MetricsToken (or FDBASE_METRICS_TOKEN): requires Authorization: Bearer <token> to scrape /metrics.
	//   - MetricsListenAddr (or FDBASE_METRICS_LISTEN_ADDR): isolates /metrics to a dedicated internal port
	//     (when set without MetricsToken, /metrics is omitted from the main public router).
	MetricsToken      string
	MetricsListenAddr string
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
		Name               string             `json:"name"`
		Version            string             `json:"version"`
		Commit             string             `json:"commit"`
		BuildTime          string             `json:"build_time"`
		ImageVariant       string             `json:"image_variant"`
		DeployMode         string             `json:"deploy_mode"`
		OfflineMode        bool               `json:"offline_mode"`
		BootID             string             `json:"boot_id"`
		UpdateCheckEnabled bool               `json:"update_check_enabled"`
		UpdateChannel      string             `json:"update_channel"`
		ExternalDBBackup   bool               `json:"external_db_backup"`
		ControlBase        string             `json:"control_base"`
		StorageBackend     string             `json:"storage_backend"`
		DataDir            string             `json:"data_dir"`
		DatabaseSet        bool               `json:"database_configured"`
		AuthEnabled        bool               `json:"auth_enabled"`
		Harness            HarnessProbeStatus `json:"harness"`
		Modules            []string           `json:"modules"`
	}
}

type CapabilitiesOutput struct {
	Body struct {
		ServerVersion        string   `json:"server_version"`
		APIVersion           string   `json:"api_version"`
		MinDesktopVersion    string   `json:"min_desktop_version"`
		HardBlockBelow       string   `json:"hard_block_below,omitempty"`
		DesktopUpdateFeedURL string   `json:"desktop_update_feed_url,omitempty"`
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

// NewRouter builds the Chi router shell, mounts core observability/gateway/HA/SPA infrastructure,
// registers system endpoints, and attaches all supplied domain httpx.RouteRegistrars.
func NewRouter(cfg ShellConfig, registrars ...httpx.RouteRegistrar) (chi.Router, huma.API) {
	r := chi.NewRouter()
	r.Use(middleware.RequestID)
	r.Use(middleware.Recoverer)
	r.Use(bootIDMiddleware())
	r.Use(securityHeadersMiddleware())
	r.Use(httpx.CaptureRequestMeta(cfg.Config.TrustedProxies, cfg.Config.PublicURL))
	r.Use(httpx.ServerErrorLogger())
	if cfg.Metrics != nil {
		r.Use(cfg.Metrics.MiddlewareWithPattern(chiRoutePattern))
	}

	probe := cfg.HarnessInfo
	if probe == nil {
		probe = func(ctx context.Context) HarnessProbeStatus {
			return ProbePiRuntime(ctx, cfg.Config.PiBin)
		}
	}

	ops := cfg.Ops
	if ops == nil {
		defaultOps := drivers.NewStandardOpsProbe(drivers.DefaultProbeTimeout)
		defaultOps.RegisterLiveness("process", func(_ context.Context) drivers.CheckResult {
			return drivers.CheckResult{Name: "process", Status: drivers.StatusOK, CheckedAt: time.Now().UTC()}
		})
		ops = defaultOps
	}

	// L1 observability probes, 1-RTT shell bootstrap, & Prometheus /metrics.
	r.Get("/api/v1/healthz", ops.HealthzHandler())
	r.Get("/api/v1/readyz", ops.ReadyzHandler())
	r.Get("/api/v1/shell/bootstrap", shellBootstrapHandler(cfg))
	r.Get("/api/v1/desktop/releases/{filename}", desktopReleaseProxyHandler(cfg.Config))
	metricsToken := resolveMetricsToken(cfg)
	metricsListenAddr := resolveMetricsListenAddr(cfg)
	if metricsListenAddr == "" || metricsToken != "" {
		r.Handle("/metrics", NewMetricsHandler(cfg))
	}

	// Multi-protocol zero-buffer LLM gateway proxy (bypasses 60s timeout, compression, and cookie auth).
	if cfg.GatewayProxy != nil {
		r.Handle(gateway.OpenAIGatewayPrefix, cfg.GatewayProxy)
		r.Handle(gateway.OpenAIGatewayPrefix+"/*", cfg.GatewayProxy)
		r.Handle(gateway.AnthropicGatewayPrefix, cfg.GatewayProxy)
		r.Handle(gateway.AnthropicGatewayPrefix+"/*", cfg.GatewayProxy)
		r.Handle(gateway.GeminiGatewayPrefix, cfg.GatewayProxy)
		r.Handle(gateway.GeminiGatewayPrefix+"/*", cfg.GatewayProxy)
	}

	// Multi-node HA control-bus subscriptions.
	if cfg.HA != nil {
		bindHAControlHandlers(cfg)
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

	var pluginPublicRoutes []httpx.PublicRoute
	for _, reg := range registrars {
		if decl, ok := reg.(httpx.PublicRouteDeclarer); ok && decl != nil {
			pluginPublicRoutes = append(pluginPublicRoutes, decl.PublicRoutes()...)
		}
	}

	var api huma.API
	r.Group(func(apiRouter chi.Router) {
		apiRouter.Use(middleware.Timeout(60 * time.Second))
		apiRouter.Use(middleware.Compress(5, compressibleMIME...))
		apiRouter.Use(httpx.CaptureServerErrorBody())
		if cfg.Auth != nil {
			apiRouter.Use(apiAuthGate(cfg.Auth, cfg.Config.PublicURL, cfg.Config.SetupToken, cfg.Config.TrustedProxies, pluginPublicRoutes))
		}

		humaCfg := huma.DefaultConfig("FDBase Control Plane API", config.Version)
		humaCfg.Info.Description = "The Open-Source AI Box for FDB, FDO & FDE."
		if humaCfg.Components == nil {
			humaCfg.Components = &huma.Components{}
		}
		humaCfg.Components.SecuritySchemes = map[string]*huma.SecurityScheme{
			"bearerAuth": {
				Type:         "http",
				Scheme:       "bearer",
				BearerFormat: "FDBase API Token (fdb_...)",
				Description:  "Personal Access Token (PAT) or Run Token supplied via Authorization: Bearer <token>",
			},
			"cookieAuth": {
				Type:        "apiKey",
				In:          "cookie",
				Name:        auth.SessionCookieName,
				Description: "HttpOnly SameSite session cookie issued by /api/v1/auth/login or OIDC callback",
			},
		}
		api = humachi.New(apiRouter, humaCfg)

		registerSystemRoutes(api, cfg, probe)
		registerShellBootstrapOpenAPI(api)
		for _, reg := range registrars {
			if reg != nil {
				reg.RegisterHuma(api)
			}
		}
	})

	// Timeout-free, uncompressed streaming & raw routes (SSE, WS, uploads, downloads, MCP, OIDC, sandbox apps).
	mountStreaming := func(method, pattern string, handler http.HandlerFunc) {
		if cfg.Auth != nil {
			r.With(auth.RequireAuth(cfg.Auth, cfg.Config.PublicURL, cfg.Config.TrustedProxies...)).MethodFunc(method, pattern, handler)
		} else {
			r.MethodFunc(method, pattern, handler)
		}
	}
	for _, reg := range registrars {
		if reg != nil {
			reg.RegisterRaw(r, mountStreaming)
		}
	}

	// Cookieless same-origin OLAP compute sandbox (isolated localized CSP for DuckDB-Wasm).
	mountTablesOLAPSandbox(r)

	// Dynamic Cordis plugin HTTP routes mounted via Scope.MountRoute (unmounting immediately returns 404).
	if cfg.Container != nil {
		var extHandler http.Handler = cfg.Container.Router()
		if cfg.Auth != nil {
			extHandler = auth.RequireAuth(cfg.Auth, cfg.Config.PublicURL, cfg.Config.TrustedProxies...)(extHandler)
		}
		r.Handle("/api/v1/ext/routes/*", extHandler)
	}

	mountProviderIcons(r, cfg.Config.WebDistDir)
	if cfg.Config.WebDistDir != "" {
		mountSPA(r, cfg.Config.WebDistDir, cfg.Brand, cfg.AllowedEntryOrigins)
	}

	return r, api
}

func chiRoutePattern(r *http.Request) string {
	if r == nil {
		return ""
	}
	if rctx := chi.RouteContext(r.Context()); rctx != nil {
		return rctx.RoutePattern()
	}
	return ""
}

type apiRouteKey struct {
	method string
	path   string
}

func apiAuthGate(authSvc *auth.Service, publicURL, setupToken string, trustedProxies []string, pluginPublicRoutes []httpx.PublicRoute) func(http.Handler) http.Handler {
	requireAuth := auth.RequireAuth(authSvc, publicURL, trustedProxies...)
	expectedSetupToken := strings.TrimSpace(setupToken)
	var publicPluginMap map[apiRouteKey]struct{}
	var nodeTokenPluginMap map[apiRouteKey]struct{}
	for _, pr := range pluginPublicRoutes {
		k := apiRouteKey{method: pr.Method, path: pr.Path}
		if pr.RequireNodeToken {
			if nodeTokenPluginMap == nil {
				nodeTokenPluginMap = make(map[apiRouteKey]struct{})
			}
			nodeTokenPluginMap[k] = struct{}{}
		} else {
			if publicPluginMap == nil {
				publicPluginMap = make(map[apiRouteKey]struct{})
			}
			publicPluginMap[k] = struct{}{}
		}
	}
	return func(next http.Handler) http.Handler {
		protected := requireAuth(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Cookie-authenticated logout must still enforce same-origin CSRF while allowing
			// idempotent logout when no session cookie is present.
			if r.URL.Path == "/api/v1/auth/logout" && r.Method == http.MethodPost {
				if _, hasBearer := auth.ExtractBearerToken(r); !hasBearer {
					if c, err := r.Cookie(auth.SessionCookieName); err == nil && strings.TrimSpace(c.Value) != "" {
						if csrfErr := auth.VerifySameOriginCSRF(r, publicURL, trustedProxies...); csrfErr != nil {
							httpx.WriteCodedStatusError(w, http.StatusForbidden, "AUTH_CSRF_MISMATCH", "csrf_forbidden: cross-origin state-changing request rejected")
							return
						}
					}
				}
				next.ServeHTTP(w, r)
				return
			}
			if isPublicAPIRequestIndexed(r, publicPluginMap) {
				if isPublicFormAPIPath(r.Method, r.URL.Path) {
					sanitized := r.Clone(r.Context())
					sanitized.Header = r.Header.Clone()
					sanitized.Header.Del("Cookie")
					sanitized.Header.Del("Authorization")
					next.ServeHTTP(w, sanitized)
					return
				}
				next.ServeHTTP(w, r)
				return
			}
			if isComputeNodeTokenHeartbeatRequestIndexed(r, nodeTokenPluginMap) {
				next.ServeHTTP(w, r)
				return
			}
			if isUninitializedAllowedRequest(r) {
				if st, err := authSvc.SetupStatus(r.Context()); err == nil && !st.Initialized {
					meta := httpx.MetaFromContext(r.Context())
					if allowed, _ := authSvc.RateLimiter().AllowIP(meta.ClientIP); !allowed {
						httpx.WriteJSONStatusError(w, http.StatusTooManyRequests, "too many pre-setup requests; please retry later")
						return
					}
					if expectedSetupToken != "" {
						provided := strings.TrimSpace(r.Header.Get("X-FDBase-Setup-Token"))
						if subtle.ConstantTimeCompare([]byte(provided), []byte(expectedSetupToken)) != 1 {
							httpx.WriteJSONStatusError(w, http.StatusForbidden, "valid setup token required")
							return
						}
					}
					next.ServeHTTP(w, r)
					return
				}
			}
			protected.ServeHTTP(w, r)
		})
	}
}

func isComputeNodeTokenHeartbeatRequest(r *http.Request, pluginPublicRoutes []httpx.PublicRoute) bool {
	if r.Method != http.MethodPost {
		return false
	}
	matched := r.URL.Path == "/api/v1/compute-nodes/heartbeat"
	if !matched {
		for _, pr := range pluginPublicRoutes {
			if pr.RequireNodeToken && pr.Method == r.Method && pr.Path == r.URL.Path {
				matched = true
				break
			}
		}
	}
	if !matched {
		return false
	}
	return strings.HasPrefix(httpx.ExtractBearerToken(r), nodeTokenPrefix)
}

func isComputeNodeTokenHeartbeatRequestIndexed(r *http.Request, nodeTokenPluginMap map[apiRouteKey]struct{}) bool {
	if r.Method != http.MethodPost {
		return false
	}
	if r.URL.Path != "/api/v1/compute-nodes/heartbeat" {
		if len(nodeTokenPluginMap) == 0 {
			return false
		}
		if _, ok := nodeTokenPluginMap[apiRouteKey{method: r.Method, path: r.URL.Path}]; !ok {
			return false
		}
	}
	return strings.HasPrefix(httpx.ExtractBearerToken(r), nodeTokenPrefix)
}

func isUninitializedAllowedRequest(r *http.Request) bool {
	switch r.URL.Path {
	case "/api/v1/gateway/providers/parse-paste",
		"/api/v1/gateway/providers/probe",
		"/api/v1/gateway/providers/discover":
		return r.Method == http.MethodPost
	case "/api/v1/runtimes":
		return r.Method == http.MethodGet
	default:
		return false
	}
}

func isPublicAPIRequestCore(r *http.Request) bool {
	method := r.Method
	path := r.URL.Path
	if path == "/api/v1/auth/oidc/providers" && method == http.MethodGet {
		if r.URL.RawQuery == "" {
			return true
		}
		allFlag := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("all")))
		return allFlag != "1" && allFlag != "true"
	}
	switch path {
	case "/openapi.json", "/openapi.yaml", "/docs":
		return true
	case "/api/v1/health", "/api/v1/healthz", "/api/v1/readyz", "/api/v1/capabilities",
		"/api/v1/shell/bootstrap", "/api/v1/extensions/ui-manifest":
		return method == http.MethodGet
	case "/api/v1/brand":
		return method == http.MethodGet
	case "/api/v1/setup/status":
		return method == http.MethodGet
	case "/api/v1/setup/bootstrap":
		return method == http.MethodPost
	case "/api/v1/auth/login",
		"/api/v1/auth/desktop/exchange",
		"/api/v1/auth/web-ticket/exchange",
		"/api/v1/auth/pair-codes/preview",
		"/api/v1/auth/pair-codes/redeem":
		return method == http.MethodPost
	case "/api/v1/gateway/presets", "/api/v1/gateway/catalog":
		return method == http.MethodGet
	}
	if isPublicFormAPIPath(method, path) {
		return true
	}
	return strings.HasPrefix(path, "/schemas/") && method == http.MethodGet
}

func isPublicFormAPIPath(method, path string) bool {
	if method != http.MethodGet && method != http.MethodPost {
		return false
	}
	rest, ok := strings.CutPrefix(path, "/api/v1/public/forms/")
	if !ok || rest == "" || strings.Contains(rest, "..") || strings.Contains(rest, "\\") {
		return false
	}
	token := rest
	if tok, suffix, hasSlash := strings.Cut(rest, "/"); hasSlash {
		if suffix != "submit" {
			return false
		}
		token = tok
	}
	if len(token) == 0 || len(token) > 128 || token[0] == '.' {
		return false
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.') {
			return false
		}
	}
	return true
}

func isPublicAPIRequest(r *http.Request, pluginPublicRoutes []httpx.PublicRoute) bool {
	if isPublicAPIRequestCore(r) {
		return true
	}
	method := r.Method
	path := r.URL.Path
	for _, pr := range pluginPublicRoutes {
		if !pr.RequireNodeToken && pr.Method == method && pr.Path == path {
			return true
		}
	}
	return false
}

func isPublicAPIRequestIndexed(r *http.Request, publicPluginMap map[apiRouteKey]struct{}) bool {
	if isPublicAPIRequestCore(r) {
		return true
	}
	if len(publicPluginMap) == 0 {
		return false
	}
	_, ok := publicPluginMap[apiRouteKey{method: r.Method, path: r.URL.Path}]
	return ok
}

// activeSystemModules derives `/api/v1/system/info` Modules dynamically from the immutable
// Layer 1 core primitives plus currently active Cordis plugins (0 L3 modules in minimal profile).
func activeSystemModules(cfg ShellConfig) []string {
	coreModules := []string{"auth", "brand", "gateway", "approvals", "spaces", "ops"}
	seen := make(map[string]struct{}, len(coreModules)+16)
	out := make([]string, 0, len(coreModules)+16)
	for _, m := range coreModules {
		seen[m] = struct{}{}
		out = append(out, m)
	}
	var extras []string
	if cfg.Container != nil {
		for _, slug := range cfg.Container.ActivePlugins() {
			s := strings.TrimSpace(slug)
			if s == "" {
				continue
			}
			if _, ok := seen[s]; !ok {
				seen[s] = struct{}{}
				extras = append(extras, s)
			}
		}
	}
	if cfg.ExtRegistry != nil {
		for _, ext := range cfg.ExtRegistry.List() {
			if ext.Manifest == nil {
				continue
			}
			s := strings.TrimSpace(ext.Manifest.Slug)
			if s == "" {
				continue
			}
			if _, ok := seen[s]; !ok {
				seen[s] = struct{}{}
				extras = append(extras, s)
			}
		}
	}
	sort.Strings(extras)
	return append(out, extras...)
}

func currentBrand(mgr *brand.Manager) brand.Config {
	if mgr != nil {
		return mgr.Current()
	}
	return brand.DefaultConfig()
}

func registerSystemRoutes(api huma.API, cfg ShellConfig, probe func(context.Context) HarnessProbeStatus) {
	huma.Register(api, huma.Operation{
		OperationID: "get-health",
		Method:      http.MethodGet,
		Path:        "/api/v1/health",
		Summary:     "Health check",
		Tags:        []string{"System"},
	}, func(_ context.Context, _ *struct{}) (*HealthOutput, error) {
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
		if cfg.Updates != nil {
			if dynMin, dynHardBlock, _ := cfg.Updates.DesktopCompat(); dynMin != "" || dynHardBlock != "" {
				if dynMin != "" {
					out.Body.MinDesktopVersion = dynMin
				}
				out.Body.HardBlockBelow = dynHardBlock
			}
		}
		if hasCachedDesktopReleases(cfg.Config) {
			origin := strings.TrimRight(httpx.MetaFromContext(ctx).Origin, "/")
			if origin == "" {
				origin = strings.TrimRight(strings.TrimSpace(cfg.Config.PublicURL), "/")
			}
			out.Body.DesktopUpdateFeedURL = origin + "/api/v1/desktop/releases"
		}
		out.Body.WSProtocolVersion = 1
		out.Body.SetupTokenRequired = strings.TrimSpace(cfg.Config.SetupToken) != ""
		out.Body.PasswordLoginEnabled = true
		if cfg.Auth != nil {
			if st, err := cfg.Auth.SetupStatus(ctx); err == nil {
				out.Body.SetupRequired = !st.Initialized
			}
			out.Body.PasswordLoginEnabled = cfg.Auth.PasswordLoginEnabled(ctx)
		}
		if cfg.OIDC != nil {
			if providers, err := cfg.OIDC.ListProviders(ctx, "", true); err == nil && len(providers) > 0 {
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
			"system_updates",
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
		if _, err := httpx.RequireAdminOrOwner(ctx, cfg.Auth); err != nil {
			return nil, err
		}
		deployMode := strings.TrimSpace(cfg.Config.DeployMode)
		if deployMode == "" {
			deployMode = config.DetectDeployMode()
		}
		updateChannel := strings.TrimSpace(cfg.Config.UpdateChannel)
		if updateChannel == "" {
			updateChannel = config.DefaultUpdateChannel
		}
		updateCheckEnabled := cfg.Config.EffectiveUpdateCheckEnabled()
		if cfg.Updates != nil {
			st := cfg.Updates.Status(ctx)
			if st.Channel != "" {
				updateChannel = st.Channel
			}
			updateCheckEnabled = st.UpdateCheckEnabled
		}
		out := &SystemInfoOutput{}
		out.Body.Name = "FDBase"
		out.Body.Version = config.Version
		out.Body.Commit = config.Commit
		out.Body.BuildTime = config.BuildTime
		out.Body.ImageVariant = config.ImageVariant
		out.Body.DeployMode = deployMode
		out.Body.OfflineMode = cfg.Config.OfflineMode
		out.Body.BootID = config.CurrentBootID()
		out.Body.UpdateCheckEnabled = updateCheckEnabled
		out.Body.UpdateChannel = updateChannel
		out.Body.ExternalDBBackup = cfg.Config.ExternalDBBackup
		out.Body.ControlBase = "go-chi-huma"
		if cfg.Store != nil {
			out.Body.StorageBackend = cfg.Store.BackendName()
		} else {
			out.Body.StorageBackend = "postgresql"
		}
		out.Body.DataDir = cfg.Config.DataDir
		out.Body.DatabaseSet = cfg.Config.DatabaseURL != ""
		out.Body.AuthEnabled = cfg.Auth != nil
		out.Body.Harness = probe(ctx)
		out.Body.Modules = activeSystemModules(cfg)
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-brand",
		Method:      http.MethodGet,
		Path:        "/api/v1/brand",
		Summary:     "Get active white-label brand configuration",
		Tags:        []string{"System"},
	}, func(_ context.Context, _ *struct{}) (*BrandOutput, error) {
		return &BrandOutput{Body: currentBrand(cfg.Brand)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reload-brand",
		Method:      http.MethodPost,
		Path:        "/api/v1/brand/reload",
		Summary:     "Reload white-label brand cache and broadcast reload signal across HA peers",
		Tags:        []string{"System"},
	}, func(ctx context.Context, _ *struct{}) (*BrandReloadOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, cfg.Auth); err != nil {
			return nil, err
		}
		brandCfg := currentBrand(cfg.Brand)
		if cfg.HA != nil {
			if err := cfg.HA.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventBrandReloaded,
				OrgID:  httpx.CurrentOrgID(ctx),
				Reason: "brand_reloaded",
			}); err != nil {
				slog.Warn("failed to broadcast brand_reloaded control signal", "error", err)
			}
		}
		out := &BrandReloadOutput{}
		out.Body.Reloaded = true
		out.Body.Brand = brandCfg
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-system-cluster",
		Method:      http.MethodGet,
		Path:        "/api/v1/system/cluster",
		Summary:     "Get sanitized multi-node HA cluster status and online peer inventory",
		Tags:        []string{"System"},
	}, func(ctx context.Context, _ *struct{}) (*ClusterStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, cfg.Auth); err != nil {
			return nil, err
		}
		out := &ClusterStatusOutput{}
		if cfg.HA == nil {
			nodeID := strings.TrimSpace(cfg.Config.NodeID)
			if nodeID == "" {
				nodeID = "fdbase-node-local"
			}
			out.Body.HAEnabled = false
			out.Body.NodeID = nodeID
			out.Body.BusConnected = false
			out.Body.PeerURL = strings.TrimSpace(cfg.Config.NodePeerURL)
			out.Body.Nodes = []ha.PeerInfo{{
				NodeID:   nodeID,
				PeerURL:  strings.TrimSpace(cfg.Config.NodePeerURL),
				Status:   "online",
				Self:     true,
				LastSeen: time.Now().UTC(),
			}}
			return out, nil
		}
		out.Body.HAEnabled = true
		out.Body.NodeID = cfg.HA.NodeID()
		out.Body.Channel = cfg.HA.Channel()
		out.Body.BusConnected = cfg.HA.Connected()
		if peers := cfg.HA.Peers(); peers != nil {
			out.Body.PeerURL = peers.SelfURL()
			out.Body.Nodes = peers.Snapshot()
		} else {
			out.Body.Nodes = []ha.PeerInfo{}
		}
		return out, nil
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "get-desktop-release-artifact",
		Method:      http.MethodGet,
		Path:        "/api/v1/desktop/releases/{filename}",
		Summary:     "Serve cached signed desktop release feed files (.yml, .blockmap, installers) for enterprise intranet auto-update",
		Tags:        []string{"System"},
		Parameters: []*huma.Param{
			{Name: "filename", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Cached signed desktop release file"},
			"400": {Description: "Invalid filename"},
			"404": {Description: "Desktop release artifact not found"},
		},
	})
}

var desktopReleaseFilenameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$`)

func bootIDMiddleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.URL.Path, "/api/") {
				if bid := config.CurrentBootID(); bid != "" {
					w.Header().Set("X-FDBase-Boot-Id", bid)
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

// securityHeadersMiddleware applies standard defense-in-depth HTTP response headers across
// all routes (including /api/v1/* JSON/SSE endpoints), while preserving route-specific framing
// and Referrer-Policy overrides for sandboxed iframe previews under /apps/*.
func securityHeadersMiddleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			h := w.Header()
			h.Set("X-Content-Type-Options", "nosniff")
			h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
			if strings.HasPrefix(r.URL.Path, "/api/v1/ext/tables-olap-sandbox/") {
				h.Set("X-Frame-Options", "SAMEORIGIN")
			} else if !strings.HasPrefix(r.URL.Path, "/apps/") {
				h.Set("X-Frame-Options", "DENY")
			}
			next.ServeHTTP(w, r)
		})
	}
}

func desktopReleasesCacheDir(cfg config.Config) string {
	if strings.TrimSpace(cfg.DataDir) == "" {
		return ""
	}
	return filepath.Join(cfg.EffectiveUpdatesCacheDir(), "desktop")
}

func hasCachedDesktopReleases(cfg config.Config) bool {
	dir := desktopReleasesCacheDir(cfg)
	if dir == "" {
		return false
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return false
	}
	defer root.Close()

	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || strings.HasPrefix(name, ".") || !validateDesktopReleaseFilename(name) {
			continue
		}
		if info, statErr := root.Lstat(name); statErr == nil && info.Mode()&os.ModeSymlink == 0 && info.Mode().IsRegular() {
			return true
		}
	}
	return false
}

func validateDesktopReleaseFilename(name string) bool {
	if name == "" || len(name) > 255 {
		return false
	}
	if strings.Contains(name, "/") || strings.Contains(name, "\\") || strings.Contains(name, "..") || strings.ContainsRune(name, '\x00') {
		return false
	}
	if filepath.Base(name) != name {
		return false
	}
	return desktopReleaseFilenameRe.MatchString(name)
}

func desktopReleaseProxyHandler(cfg config.Config) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		filename := chi.URLParam(req, "filename")
		if !validateDesktopReleaseFilename(filename) {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid desktop release filename")
			return
		}
		dir := desktopReleasesCacheDir(cfg)
		if dir == "" {
			httpx.WriteJSONStatusError(w, http.StatusNotFound, "desktop release artifact not found")
			return
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			httpx.WriteJSONStatusError(w, http.StatusNotFound, "desktop release artifact not found")
			return
		}
		defer root.Close()

		linfo, err := root.Lstat(filename)
		if err != nil || linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
			httpx.WriteJSONStatusError(w, http.StatusNotFound, "desktop release artifact not found")
			return
		}
		f, err := root.Open(filename)
		if err != nil {
			httpx.WriteJSONStatusError(w, http.StatusNotFound, "desktop release artifact not found")
			return
		}
		defer f.Close()

		finfo, err := f.Stat()
		if err != nil || !finfo.Mode().IsRegular() {
			httpx.WriteJSONStatusError(w, http.StatusNotFound, "desktop release artifact not found")
			return
		}

		w.Header().Set("X-Content-Type-Options", "nosniff")
		lower := strings.ToLower(filename)
		if strings.HasSuffix(lower, ".yml") || strings.HasSuffix(lower, ".yaml") {
			w.Header().Set("Cache-Control", "public, max-age=300")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=86400")
		}
		http.ServeContent(w, req, filename, finfo.ModTime(), f)
	}
}

func bindHAControlHandlers(cfg ShellConfig) {
	if cfg.HA == nil {
		return
	}
	nodeID := cfg.HA.NodeID()

	cfg.HA.Subscribe(ha.EventAuthRevoked, func(_ context.Context, sig ha.ControlSignal) {
		if sig.UserID == "" {
			return
		}
		if cfg.Auth != nil {
			cfg.Auth.InvalidateUser(sig.UserID)
		}
		if cfg.HACallbacks.OnAuthRevoked != nil {
			cfg.HACallbacks.OnAuthRevoked(sig)
		}
	})

	cfg.HA.Subscribe(ha.EventNodeRevoked, func(_ context.Context, sig ha.ControlSignal) {
		if sig.NodeSlug == "" || cfg.HACallbacks.OnNodeRevoked == nil {
			return
		}
		cfg.HACallbacks.OnNodeRevoked(sig)
	})

	cfg.HA.Subscribe(ha.EventRunRevoked, func(_ context.Context, sig ha.ControlSignal) {
		if sig.RunID == "" || cfg.HACallbacks.OnRunRevoked == nil {
			return
		}
		cfg.HACallbacks.OnRunRevoked(sig)
	})

	cfg.HA.Subscribe(ha.EventRunCancel, func(_ context.Context, sig ha.ControlSignal) {
		if sig.ConvID == "" || cfg.HACallbacks.OnRunCancel == nil {
			return
		}
		if sig.TargetNode != "" && sig.TargetNode != nodeID {
			return
		}
		cfg.HACallbacks.OnRunCancel(sig)
	})

	cfg.HA.Subscribe(ha.EventKillSwitch, func(_ context.Context, sig ha.ControlSignal) {
		if cfg.HACallbacks.OnKillSwitch == nil {
			return
		}
		cfg.HACallbacks.OnKillSwitch(sig)
	})

	cfg.HA.Subscribe(ha.EventApprovalDecided, func(_ context.Context, sig ha.ControlSignal) {
		if cfg.EventBus == nil {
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
		_ = cfg.EventBus.Publish(pubCtx, drivers.Event{
			Type:   approvals.EventApprovalDecided,
			Source: "ha:" + sig.Origin,
			OrgID:  sig.OrgID,
			Data:   data,
		})
	})

	cfg.HA.Subscribe(ha.EventBrandReloaded, func(_ context.Context, _ ha.ControlSignal) {
		if cfg.Brand != nil {
			_ = cfg.Brand.Current()
		}
	})
}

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
		if rel == "" || strings.Contains(rel, "/") || strings.Contains(rel, "\\") || strings.Contains(rel, "..") || strings.ContainsRune(rel, '\x00') {
			http.NotFound(w, req)
			return
		}
		iconDir := resolveIconDir()
		if iconDir == "" {
			http.NotFound(w, req)
			return
		}
		root, err := os.OpenRoot(iconDir)
		if err != nil {
			http.NotFound(w, req)
			return
		}
		defer root.Close()

		linfo, err := root.Lstat(rel)
		if err != nil || linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
			http.NotFound(w, req)
			return
		}
		f, err := root.Open(rel)
		if err != nil {
			http.NotFound(w, req)
			return
		}
		defer f.Close()

		finfo, err := f.Stat()
		if err != nil || !finfo.Mode().IsRegular() {
			http.NotFound(w, req)
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		http.ServeContent(w, req, rel, finfo.ModTime(), f)
	})
}

func validateCSPFrameOrigin(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 255 {
		return "", false
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c <= 0x20 || c >= 0x7f {
			return "", false
		}
		switch c {
		case ';', ',', '*', '\'', '"', '\\', '`', '<', '>', '?', '#', '%':
			return "", false
		}
	}
	u, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.User != nil || u.Opaque != "" {
		return "", false
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", false
	}
	if u.Path != "" && u.Path != "/" {
		return "", false
	}
	if u.Host == "" || strings.HasSuffix(u.Host, ":") {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	if strings.ContainsAny(u.Host, "[]") {
		ip := net.ParseIP(host)
		if ip == nil || strings.IndexByte(host, ':') < 0 {
			return "", false
		}
	}
	if !isValidCSPOriginHost(host) {
		return "", false
	}
	port := u.Port()
	if port != "" {
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 || strconv.Itoa(p) != port {
			return "", false
		}
		if p == 443 {
			port = ""
		}
	}
	formattedHost := host
	if strings.IndexByte(host, ':') >= 0 {
		formattedHost = "[" + host + "]"
	}
	if port != "" {
		return "https://" + formattedHost + ":" + port, true
	}
	return "https://" + formattedHost, true
}

func isValidCSPOriginHost(host string) bool {
	if host == "" || len(host) > 253 {
		return false
	}
	if ip := net.ParseIP(host); ip != nil {
		return true
	}
	if strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") {
		return false
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	return true
}

func buildSPAFrameSrcDirective(configured []string) string {
	var rawCandidates []string
	if len(configured) > 0 {
		rawCandidates = configured
	} else if rawEnv := strings.TrimSpace(os.Getenv("FDBASE_ALLOWED_UI_ENTRY_ORIGINS")); rawEnv != "" {
		rawCandidates = strings.Split(rawEnv, ",")
	}
	if len(rawCandidates) == 0 {
		return "frame-src 'self'"
	}
	seen := make(map[string]struct{}, len(rawCandidates))
	origins := make([]string, 0, len(rawCandidates))
	for _, raw := range rawCandidates {
		norm, ok := validateCSPFrameOrigin(raw)
		if !ok {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		origins = append(origins, norm)
	}
	if len(origins) == 0 {
		return "frame-src 'self'"
	}
	sort.Strings(origins)
	return "frame-src 'self' " + strings.Join(origins, " ")
}

func mountSPA(r chi.Router, distDir string, brandMgr *brand.Manager, allowedEntryOrigins []string) {
	absDist, err := filepath.Abs(distDir)
	if err != nil {
		return
	}
	indexPath := filepath.Join(absDist, "index.html")
	if _, err := os.Stat(indexPath); err != nil {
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

	generateCSPNonce := func() string {
		var buf [16]byte
		if _, err := rand.Read(buf[:]); err != nil {
			return ""
		}
		return base64.RawStdEncoding.EncodeToString(buf[:])
	}

	const (
		spaCSPPrefix = "default-src 'self'; script-src 'self' 'nonce-"
		spaCSPMid    = "'; style-src 'self' 'nonce-"
	)
	spaCSPSuffix := "'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self' blob:; " +
		buildSPAFrameSrcDirective(allowedEntryOrigins) +
		"; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
	setSPASecurityHeaders := func(w http.ResponseWriter, nonce string) {
		h := w.Header()
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		if nonce != "" {
			var sb strings.Builder
			sb.Grow(len(spaCSPPrefix) + len(spaCSPMid) + len(spaCSPSuffix) + 2*len(nonce))
			sb.WriteString(spaCSPPrefix)
			sb.WriteString(nonce)
			sb.WriteString(spaCSPMid)
			sb.WriteString(nonce)
			sb.WriteString(spaCSPSuffix)
			h.Set("Content-Security-Policy", sb.String())
		}
	}

	serveIndex := func(w http.ResponseWriter, req *http.Request) {
		rawHTML, readErr := loadIndexHTML()
		if readErr != nil {
			httpx.WriteJSONStatusError(w, http.StatusInternalServerError, "failed to load index.html")
			return
		}
		var locale string
		if req.URL.RawQuery != "" {
			locale = strings.TrimSpace(req.URL.Query().Get("locale"))
		}
		if locale == "" {
			locale = brand.LocaleFromAcceptLanguage(req.Header.Get("Accept-Language"))
		}
		nonce := generateCSPNonce()
		var rendered []byte
		if brandMgr != nil {
			rendered = brandMgr.InjectHTMLWithNonce(rawHTML, locale, nonce)
		} else {
			rendered = brand.InjectHTMLWithNonce(brand.DefaultConfig(), rawHTML, locale, nonce)
		}
		rendered = injectTrustedESMImportMap(rendered, nonce)
		setSPASecurityHeaders(w, nonce)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(rendered)
	}

	compressStatic := middleware.Compress(5)
	fileServer := http.FileServer(http.Dir(absDist))
	compressedFileServer := compressStatic(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		setSPASecurityHeaders(w, "")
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
			req.URL.Path == "/metrics" ||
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

func resolveMetricsToken(cfg ShellConfig) string {
	if tok := strings.TrimSpace(cfg.MetricsToken); tok != "" {
		return tok
	}
	return strings.TrimSpace(os.Getenv("FDBASE_METRICS_TOKEN"))
}

func resolveMetricsListenAddr(cfg ShellConfig) string {
	if addr := strings.TrimSpace(cfg.MetricsListenAddr); addr != "" {
		return addr
	}
	return strings.TrimSpace(os.Getenv("FDBASE_METRICS_LISTEN_ADDR"))
}

// NewMetricsHandler returns the Prometheus /metrics HTTP handler, enforcing constant-time
// Bearer scrape token authentication whenever MetricsToken / FDBASE_METRICS_TOKEN is set.
func NewMetricsHandler(cfg ShellConfig) http.Handler {
	var base http.Handler
	if cfg.Metrics != nil {
		base = cfg.Metrics.Handler()
	} else {
		base = coreops.NewMetricsCollector(coreops.MetricsConfig{DataDir: cfg.Config.DataDir}).Handler()
	}
	token := resolveMetricsToken(cfg)
	if token == "" {
		return base
	}
	expected := []byte(token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bearer := httpx.ExtractBearerToken(r)
		if bearer == "" || subtle.ConstantTimeCompare([]byte(bearer), expected) != 1 {
			w.Header().Set("WWW-Authenticate", `Bearer realm="metrics"`)
			httpx.WriteJSONStatusError(w, http.StatusUnauthorized, "unauthorized metrics scrape")
			return
		}
		base.ServeHTTP(w, r)
	})
}

// NewDedicatedMetricsServer creates an isolated internal-only HTTP server serving solely /metrics
// (optionally protected by MetricsToken / FDBASE_METRICS_TOKEN) on addr (e.g. "127.0.0.1:9090").
func NewDedicatedMetricsServer(addr string, cfg ShellConfig) *http.Server {
	mux := http.NewServeMux()
	mux.Handle("/metrics", NewMetricsHandler(cfg))
	return &http.Server{
		Addr:              strings.TrimSpace(addr),
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
}

const (
	TablesOLAPSandboxPrefix        = "/api/v1/ext/tables-olap-sandbox/"
	TablesOLAPSandboxCSP           = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'none'; img-src 'none'; style-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
	defaultTrustedESMImportMapJSON = `{"imports":{"@fdbase/shell-sdk":"/assets/shell-sdk-bridge.js","@fdbase/tone-ui":"/assets/tone-ui-bridge.js"}}`
	olapSandboxIndexHTML           = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>FDBase OLAP Sandbox</title></head><body><script type="module" src="/api/v1/ext/tables-olap-sandbox/worker-host.js"></script></body></html>`
	olapSandboxWorkerHostJS        = `globalThis.addEventListener("message",function(ev){if(!ev.data||ev.data.type!=="fdbase:olap:ping")return;if(ev.source&&typeof ev.source.postMessage==="function"){ev.source.postMessage({type:"fdbase:olap:pong",sandbox:"tables-olap-sandbox"},ev.origin||"*");}});`
)

var moduleScriptTagRe = regexp.MustCompile(`(?i)<script\b[^>]*\btype\s*=\s*["']?module["']?`)

// injectTrustedESMImportMap injects <script type="importmap" nonce="..."> before any module script.
func injectTrustedESMImportMap(rendered []byte, nonce string) []byte {
	if len(rendered) == 0 {
		return rendered
	}
	nonceAttr := ""
	if n := strings.TrimSpace(nonce); n != "" {
		nonceAttr = ` nonce="` + n + `"`
	}
	snippet := []byte(`<script type="importmap"` + nonceAttr + `>` + defaultTrustedESMImportMapJSON + "</script>\n")
	insertIdx := -1
	if loc := moduleScriptTagRe.FindIndex(rendered); loc != nil {
		insertIdx = loc[0]
	}
	if headEnd := bytes.Index(bytes.ToLower(rendered), []byte("</head>")); headEnd >= 0 && (insertIdx < 0 || headEnd < insertIdx) {
		insertIdx = headEnd
	}
	if insertIdx < 0 {
		return append(snippet, rendered...)
	}
	out := make([]byte, 0, len(rendered)+len(snippet))
	return append(append(append(out, rendered[:insertIdx]...), snippet...), rendered[insertIdx:]...)
}

func mountTablesOLAPSandbox(r chi.Router) {
	handle := func(w http.ResponseWriter, req *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", TablesOLAPSandboxCSP)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "SAMEORIGIN")
		h.Set("Cache-Control", "no-store")
		h.Set("Vary", "Cookie, Authorization")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("X-FDBase-Sandbox-Auth", "none")
		if strings.TrimSpace(req.Header.Get("Cookie")) != "" || strings.TrimSpace(req.Header.Get("Authorization")) != "" {
			httpx.WriteCodedStatusError(w, http.StatusForbidden, "SANDBOX_AUTH_CREDENTIALS_FORBIDDEN", "cookieless OLAP sandbox rejects cookies and authorization credentials")
			return
		}
		switch strings.TrimSpace(chi.URLParam(req, "asset")) {
		case "", "index.html":
			h.Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(olapSandboxIndexHTML))
		case "worker-host.js":
			h.Set("Content-Type", "application/javascript; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(olapSandboxWorkerHostJS))
		default:
			http.NotFound(w, req)
		}
	}
	r.Get("/api/v1/ext/tables-olap-sandbox/", handle)
	r.Get("/api/v1/ext/tables-olap-sandbox/{asset}", handle)
}
