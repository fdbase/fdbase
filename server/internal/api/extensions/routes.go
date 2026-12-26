package extensions

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// --- Unified Plugin & Extension Center APIs (/api/v1/extensions/validate-manifest & /api/v1/extensions/catalog) ---

type ValidateExtensionManifestInput struct {
	Body struct {
		ManifestJSON string         `json:"manifest_json,omitempty"`
		Manifest     map[string]any `json:"manifest,omitempty"`
	}
}

type ValidateExtensionManifestResult struct {
	Valid        bool             `json:"valid"`
	Slug         string           `json:"slug,omitempty"`
	ID           string           `json:"id,omitempty"`
	Name         string           `json:"name,omitempty"`
	Version      string           `json:"version,omitempty"`
	APIVersion   string           `json:"api_version,omitempty"`
	Profile      string           `json:"profile,omitempty"`
	Slots        []string         `json:"slots"`
	Permissions  []string         `json:"permissions"`
	SecretFields []string         `json:"secret_fields"`
	ConfigSchema map[string]any   `json:"config_schema,omitempty"`
	Manifest     *extsdk.ManifestV2 `json:"manifest,omitempty"`
	Errors       []string         `json:"errors,omitempty"`
	Warnings     []string         `json:"warnings,omitempty"`
}

type ValidateExtensionManifestOutput struct {
	Body ValidateExtensionManifestResult
}

type ExtensionCatalogItem struct {
	Slug            string             `json:"slug"`
	ID              string             `json:"id,omitempty"`
	Name            string             `json:"name"`
	NameZH          string             `json:"name_zh,omitempty"`
	Description     string             `json:"description,omitempty"`
	DescriptionZH   string             `json:"description_zh,omitempty"`
	Version         string             `json:"version,omitempty"`
	Category        string             `json:"category"` // module | channel | connector | sidecar | pack | theme | skill | mcp
	Species         string             `json:"species,omitempty"`
	Tier            string             `json:"tier,omitempty"`
	Profile         string             `json:"profile,omitempty"`
	Driver          string             `json:"driver,omitempty"`
	Transport       string             `json:"transport,omitempty"`
	RiskLevel       string             `json:"risk_level,omitempty"`
	Provider        string             `json:"provider,omitempty"`
	CardTier        string             `json:"card_tier,omitempty"`
	Badge           string             `json:"badge,omitempty"`
	InstallKitSlug  string             `json:"install_kit_slug,omitempty"`
	Highlights      []string           `json:"highlights,omitempty"`
	Certification   string             `json:"certification,omitempty"`
	MinHostVersion  string             `json:"min_host_version,omitempty"`
	Repository      string             `json:"repository,omitempty"`
	License         string             `json:"license,omitempty"`
	Platforms       []string           `json:"platforms,omitempty"`
	EgressDomains   []string           `json:"egress_domains,omitempty"`
	RequiresPlugins []string           `json:"requires_plugins,omitempty"`
	Artifacts       *RegistryArtifacts `json:"artifacts,omitempty"`
	Status          string             `json:"status,omitempty"`
	Scope           string             `json:"scope,omitempty"`
	Slots           []string           `json:"slots"`
	Permissions     []string           `json:"permissions"`
	SecretFields    []string           `json:"secret_fields"`
	ConfigSchema    map[string]any     `json:"config_schema,omitempty"`
	Installed       bool               `json:"installed"`
	Enabled         bool               `json:"enabled"`
	Connected       bool               `json:"connected"`
	ConfiguredCount int                `json:"configured_count,omitempty"`
	ConnectedCount  int                `json:"connected_count,omitempty"`
	Health          any                `json:"health,omitempty"`
	Manifest        any                `json:"manifest,omitempty"`
}

type ExtensionCatalogSummary struct {
	ModulesCount       int `json:"modules_count"`
	ChannelsCount      int `json:"channels_count"`
	ChannelsConfigured int `json:"channels_configured"`
	ChannelsConnected  int `json:"channels_connected"`
	ConnectorsCount    int `json:"connectors_count,omitempty"`
	SkillsCount        int `json:"skills_count"`
	SkillsEnabled      int `json:"skills_enabled"`
	MCPServersCount    int `json:"mcp_servers_count"`
	MCPServersEnabled  int `json:"mcp_servers_enabled"`
	PacksCount         int `json:"packs_count"`
	ThemesCount        int `json:"themes_count,omitempty"`
	AppsCount          int `json:"apps_count"`
}

type ExtensionCatalogOutput struct {
	Body struct {
		Items    []ExtensionCatalogItem  `json:"items"`
		Modules  []ExtensionCatalogItem  `json:"modules"`
		Channels []ExtensionCatalogItem  `json:"channels"`
		Packs    []ExtensionCatalogItem  `json:"packs"`
		Themes   []ExtensionCatalogItem  `json:"themes,omitempty"`
		Summary  ExtensionCatalogSummary `json:"summary"`
	}
}

type ExtensionCatalogChannelItem struct {
	Manifest     *extsdk.ManifestV2
	Provider     string
	CardTier     string
	Badge        string
	SecretFields []string
	Meta         RegistryEntryMeta
}

type ExtensionCatalogPackItem struct {
	Manifest       *extsdk.ManifestV2
	InstallKitSlug string
	Category       string
	Highlights     []string
	Meta           RegistryEntryMeta
}

type ScaffoldExtensionManifestInput struct {
	Body struct {
		Template    string `json:"template" default:"channel_sidecar"` // wire_sidecar | channel_sidecar | declarative_pack | mcp_bridge
		Slug        string `json:"slug,omitempty"`
		Name        string `json:"name,omitempty"`
		NameZH      string `json:"name_zh,omitempty"`
		Description string `json:"description,omitempty"`
		EndpointURL string `json:"endpoint_url,omitempty"`
	}
}

type ScaffoldExtensionManifestOutput struct {
	Body struct {
		Template     string                          `json:"template"`
		ManifestJSON string                          `json:"manifest_json"`
		Validation   ValidateExtensionManifestResult `json:"validation"`
		Checklist    []string                        `json:"checklist"`
	}
}

// ChannelCatalogEntry is a Layer 1/2 projection of an active channel supplied by optional mod-channels.
type ChannelCatalogEntry struct {
	Slug         string
	Enabled      bool
	Connected    bool
	ManifestJSON []byte
}

// DevStudioCatalogSnapshot summarizes optional mod-dev-studio Skills/MCP/Apps for the unified catalog.
type DevStudioCatalogSnapshot struct {
	SkillsCount   int
	SkillsEnabled int
	MCPCount      int
	MCPEnabled    int
	AppsCount     int
	Items         []ExtensionCatalogItem
}

// Handler exposes Extension Registry, UI Manifest, Wire v2 WS/HTTP-Stream Bus, Manifest Validation, and Unified Extension Catalog endpoints.
type Handler struct {
	Auth                    *coreauth.Service
	Audit                   *coreops.AuditService
	ExtRegistry             *registry.Registry
	Container               *extruntime.Container
	WireHub                 *extwire.Hub
	OverlayStore            *overlay.Store
	FitoutLifecycle         *fitout.LifecycleStore
	PluginSupervisor        *supervisor.PluginProcessSupervisor
	BuiltinToggler          BuiltinModuleToggler
	ThemeApplier            func(ctx context.Context, orgID, themeSlug string) error
	OnUIManifestChanged     func(ctx context.Context, reason string, slugs []string)
	FitoutTrustedPublicKeys  []ed25519.PublicKey
	TrustedESMRootKeys       []ed25519.PublicKey
	TrustedESMEnterpriseKeys []ed25519.PublicKey
	TrustedESM               *TrustedESMStore
	TrustedESMDir            string
	DeployMode               string
	HostVersion              string
	AllowUnsignedFitout     bool
	DatabaseURL             string // Never serialized or logged; used strictly to derive least-privilege scoped DSNs.
	ListChannels            func(ctx context.Context, orgID string) ([]ChannelCatalogEntry, error)
	ListDevStudio       func(ctx context.Context, orgID string) (DevStudioCatalogSnapshot, error)
	Profile             string
	HasPGVector         bool
	RefineryEnabled     bool
	AllowedEntryOrigins []string
	StrictSlots         bool
	BlobStore           drivers.BlobStore
	BlobDataDir         string
	PluginCASMaxBytes         int64
	PluginTokenVerifier       func(ctx context.Context, rawToken string) (coreauth.Principal, error)
	EdgeWebhookResolver       EdgeWebhookBindingResolver
	EdgeWebhookEnqueueOffline EdgeWebhookOfflineEnqueuer
	SidecarBootstrapSecret    string
	SidecarBootstrapAllowlist string

	casMu            sync.Mutex
	lazyBlobStore    drivers.BlobStore
	casLimiter       *casRateLimiter
	edgeWebhookDedup *edgeWebhookDedupCache
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(r chi.Router, mountStreaming httpx.StreamingMounter) {
	r.Get("/api/v1/extensions/ui-manifest", h.handleUIManifest)
	r.Get("/api/v1/ext/trusted-esm/{plugin_id}/{sha256}/{asset}", h.handleTrustedESMAsset)
	r.Handle("/api/v1/ext/wire/ws", extwire.WSHandler(h.WireHub, h.authenticateWireWS, extwire.PeerOptions{}))
	r.Handle("/api/v1/ext/wire/stream", extwire.HTTPStreamHandler(h.WireHub, h.authenticateWireWS, extwire.PeerOptions{}))
	r.Post("/api/v1/ext/wire/bootstrap", h.handleWireSidecarBootstrap)
	if h.WireHub != nil {
		r.Post(extwire.InternalClusterWireRPCPath, h.WireHub.ClusterRPCHandler())
	}
	h.registerCASRawRoutes(r)
	h.registerEdgeWebhookRawRoutes(r)
	h.registerSupervisorRawRoutes(r, mountStreaming)
}

func (h *Handler) RegisterHuma(api huma.API) {
	h.registerExtensionRoutes(api)
	h.registerExtensionCatalogAndValidationRoutes(api)
	h.registerFederatedOpenAPIRoutes(api)
	h.registerFitoutOverlayRoutes(api)
	h.registerFitoutLifecycleRoutes(api)
	h.registerTrustedESMLifecycleRoutes(api)
	h.registerSupervisorHumaRoutes(api)
	h.registerRegistryInstallAndPresetRoutes(api)
	h.registerRawOpenAPIOperations(api)
}

func (h *Handler) handleUIManifest(w http.ResponseWriter, r *http.Request) {
	p, authed := httpx.AuthenticateOptional(r, h.Auth)
	extPrincipal := httpx.ExtsdkPrincipalFromAuth(p, authed, h.Auth != nil)
	manifest := httpx.BuildUIManifest(r.Context(), httpx.UIManifestOptions{
		Profile:             h.Profile,
		Container:           h.Container,
		ExtRegistry:         h.ExtRegistry,
		HasPGVector:         h.HasPGVector,
		RefineryEnabled:     h.RefineryEnabled,
		Principal:           extPrincipal,
		AllowedEntryOrigins: httpx.ResolveAllowedEntryOrigins(h.AllowedEntryOrigins),
		StrictSlots:         h.StrictSlots,
		TrustedESM:          h.listTrustedESMDescriptors(),
	})

	w.Header().Set("ETag", manifest.ETag)
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("Vary", "Authorization, Cookie")

	if httpx.ETagMatches(r.Header.Get("If-None-Match"), manifest.ETag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(manifest)
}

func (h *Handler) authenticateWireWS(r *http.Request) (string, error) {
	reqSlug := strings.TrimSpace(r.URL.Query().Get("slug"))
	if reqSlug == "" {
		reqSlug = strings.TrimSpace(r.Header.Get("X-FDBase-Plugin-Slug"))
	}
	if reqSlug != "" && (strings.Contains(reqSlug, "..") || strings.ContainsAny(reqSlug, "/\\ \t\r\n")) {
		return "", fmt.Errorf("%w: invalid plugin slug %q", extwire.ErrForbidden, reqSlug)
	}
	if h.Auth == nil {
		return reqSlug, nil
	}
	tok := extwire.ExtractPluginToken(r)
	if tok == "" {
		tok = httpx.ExtractBearerToken(r)
	}
	if tok == "" {
		return "", fmt.Errorf("%w: missing plugin token", extwire.ErrUnauthorized)
	}
	p, err := h.Auth.AuthenticateAPIToken(r.Context(), tok)
	if err != nil {
		return "", fmt.Errorf("%w: %v", extwire.ErrUnauthorized, err)
	}
	return authorizeWireWSPrincipal(p, reqSlug)
}

func authorizeWireWSPrincipal(p coreauth.Principal, reqSlug string) (string, error) {
	if reqSlug != "" && (strings.Contains(reqSlug, "..") || strings.ContainsAny(reqSlug, "/\\ \t\r\n")) {
		return "", fmt.Errorf("%w: invalid plugin slug %q", extwire.ErrForbidden, reqSlug)
	}
	if p.User.Status != coreauth.StatusActive {
		return "", fmt.Errorf("%w: user account disabled", extwire.ErrUnauthorized)
	}
	if p.User.MustChangePassword {
		return "", fmt.Errorf("%w: password change required", extwire.ErrForbidden)
	}
	if p.User.Role != coreauth.RoleOwner && p.User.Role != coreauth.RoleAdmin {
		return "", fmt.Errorf("%w: owner or admin role required for wire ws", extwire.ErrForbidden)
	}

	hasGlobalManage := false
	var boundSlugs []string
	for _, rawScope := range p.Scopes {
		sc := strings.TrimSpace(rawScope)
		switch {
		case sc == "*" || sc == "ext:manage":
			hasGlobalManage = true
		case strings.HasPrefix(sc, "ext:manage:"):
			if s := strings.TrimSpace(strings.TrimPrefix(sc, "ext:manage:")); s != "" {
				boundSlugs = append(boundSlugs, s)
			}
		}
	}
	if !hasGlobalManage && len(boundSlugs) == 0 {
		return "", fmt.Errorf("%w: token lacks ext:manage scope", extwire.ErrForbidden)
	}

	if len(boundSlugs) > 0 && !hasGlobalManage {
		if reqSlug == "" {
			if len(boundSlugs) == 1 {
				return boundSlugs[0], nil
			}
			return "", fmt.Errorf("%w: plugin slug required for multi-bound token", extwire.ErrForbidden)
		}
		for _, allowed := range boundSlugs {
			if allowed == reqSlug {
				return reqSlug, nil
			}
		}
		return "", fmt.Errorf("%w: token not authorized for plugin slug %q", extwire.ErrForbidden, reqSlug)
	}

	return reqSlug, nil
}

func (h *Handler) registerRawOpenAPIOperations(api huma.API) {
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "get-extensions-ui-manifest",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/ui-manifest",
		Summary:     "Dynamic RBAC-filtered extension UI slot & capability manifest with ETag/304 caching",
		Tags:        []string{"Extensions"},
		Responses: map[string]*huma.Response{
			"200": {Description: "Dynamic UI manifest payload"},
			"304": {Description: "Not Modified (matching If-None-Match ETag)"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "get-ext-trusted-esm-asset",
		Method:      http.MethodGet,
		Path:        "/api/v1/ext/trusted-esm/{plugin_id}/{sha256}/{asset}",
		Summary:     "Serve SHA-256 verified official Tier 1.5 Trusted ESM plugin bundle assets from os.Root jail",
		Tags:        []string{"Extensions"},
		Parameters: []*huma.Param{
			{Name: "plugin_id", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "sha256", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "asset", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Verified immutable ESM asset"},
			"304": {Description: "Not Modified (matching If-None-Match ETag)"},
			"400": {Description: "Invalid plugin_id, sha256, or asset name"},
			"404": {Description: "Trusted ESM asset not found"},
			"409": {Description: "SHA-256 integrity verification failed"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "connect-ext-wire-v2-ws",
		Method:      http.MethodGet,
		Path:        "/api/v1/ext/wire/ws",
		Summary:     "Unified ext/wire v2 Framed JSON-RPC 2.0 Reverse WebSocket transport for out-of-process plugins",
		Tags:        []string{"Extensions"},
		Responses: map[string]*huma.Response{
			"101": {Description: "Switching Protocols to Framed JSON-RPC 2.0 wire v2 WebSocket"},
			"401": {Description: "Missing or invalid plugin token"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "connect-ext-wire-v2-stream",
		Method:      http.MethodPost,
		Path:        "/api/v1/ext/wire/stream",
		Summary:     "Unified ext/wire v2 Streamable HTTP (POST JSON-RPC + SSE GET + DELETE session) transport for out-of-process plugins",
		Tags:        []string{"Extensions"},
		Responses: map[string]*huma.Response{
			"200": {Description: "JSON-RPC 2.0 response or Streamable HTTP session accepted"},
			"401": {Description: "Missing or invalid plugin token"},
			"403": {Description: "Token lacks ext:manage scope or slug binding"},
		},
	})
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "bootstrap-ext-wire-sidecar",
		Method:      http.MethodPost,
		Path:        "/api/v1/ext/wire/bootstrap",
		Summary:     "Zero-secret sidecar bootstrap authenticated via HMAC-SHA256 headers to provision plugin token and scoped app_schema DSN",
		Tags:        []string{"Extensions"},
		Parameters: []*huma.Param{
			{Name: "X-FDBase-Bootstrap-Timestamp", In: "header", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "X-FDBase-Bootstrap-Nonce", In: "header", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "X-FDBase-Bootstrap-Signature", In: "header", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		RequestBody: &huma.RequestBody{
			Required: true,
			Content: map[string]*huma.MediaType{
				"application/json": {
					Schema: &huma.Schema{
						Type:     huma.TypeObject,
						Required: []string{"slug", "manifest"},
						Properties: map[string]*huma.Schema{
							"slug":     {Type: huma.TypeString, Description: "Allowlisted external sidecar plugin slug"},
							"manifest": {Type: huma.TypeObject, Description: "Validated fdbase.ext/v2 plugin manifest"},
						},
					},
				},
			},
		},
		Responses: map[string]*huma.Response{
			"200": {
				Description: "Provisioned plugin token, wire endpoints, and optional scoped database credentials",
				Content: map[string]*huma.MediaType{
					"application/json": {
						Schema: &huma.Schema{
							Type:     huma.TypeObject,
							Required: []string{"slug", "plugin_token", "token_expires_at", "wire_ws_endpoint", "wire_http_endpoint"},
							Properties: map[string]*huma.Schema{
								"slug":                {Type: huma.TypeString},
								"plugin_token":        {Type: huma.TypeString},
								"token_expires_at":    {Type: huma.TypeString, Format: "date-time"},
								"wire_ws_endpoint":    {Type: huma.TypeString},
								"wire_http_endpoint":  {Type: huma.TypeString},
								"schema_name":         {Type: huma.TypeString},
								"role_name":           {Type: huma.TypeString},
								"scoped_database_url": {Type: huma.TypeString},
							},
						},
					},
				},
			},
			"400": {Description: "Invalid JSON payload or missing slug/manifest"},
			"401": {Description: "Missing, invalid, expired, or replayed bootstrap HMAC signature"},
			"403": {Description: "Sidecar bootstrap disabled or plugin slug not allowlisted"},
			"413": {Description: "Bootstrap payload exceeds 512 KiB limit"},
			"422": {Description: "Manifest validation failed, slug mismatch, reserved event, or invalid schema ownership"},
			"500": {Description: "Failed to provision schema or issue plugin token"},
			"503": {Description: "Host auth or database schema provisioner unavailable"},
		},
	})
	h.registerCASRawOpenAPI(api)
	h.registerSupervisorRawOpenAPI(api)
}

type ListExtensionsOutput struct {
	Body struct {
		Items []registry.EntrySnapshot `json:"items"`
	}
}

func (h *Handler) registerExtensionRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-extensions",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions",
		Summary:     "List all registered FDBase Extension Architecture modules with manifests and live health",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, _ *struct{}) (*ListExtensionsOutput, error) {
		out := &ListExtensionsOutput{}
		if h.ExtRegistry == nil {
			out.Body.Items = []registry.EntrySnapshot{}
			return out, nil
		}
		_ = h.ExtRegistry.CheckAllHealth(ctx)
		items := h.ExtRegistry.List()
		if items == nil {
			items = []registry.EntrySnapshot{}
		}
		out.Body.Items = items
		return out, nil
	})
}

func (h *Handler) registerExtensionCatalogAndValidationRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "scaffold-extension-manifest",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/scaffold",
		Summary:     "Generate a validated fdbase.ext/v2 manifest scaffold and conformance checklist",
		Tags:        []string{"Extensions"},
	}, func(_ context.Context, in *ScaffoldExtensionManifestInput) (*ScaffoldExtensionManifestOutput, error) {
		tpl := strings.ToLower(strings.TrimSpace(in.Body.Template))
		if tpl == "" {
			tpl = "channel_sidecar"
		}
		slug := strings.ToLower(strings.TrimSpace(in.Body.Slug))
		if slug == "" {
			switch tpl {
			case "wire_sidecar", "ext_v2":
				slug = "ext-custom-sidecar"
			case "declarative_pack":
				slug = "custom-ops-pack"
			case "mcp_bridge":
				slug = "custom-mcp-bridge"
			default:
				slug = "channel-custom-bot"
			}
		}
		nameEN := firstNonEmptyExtString(in.Body.Name, slug)
		nameZH := firstNonEmptyExtString(in.Body.NameZH, nameEN)
		descEN := firstNonEmptyExtString(in.Body.Description, "Custom FDBase extension.")
		endpoint := strings.TrimSpace(in.Body.EndpointURL)

		manifestObj, checklist := buildScaffoldManifest(tpl, slug, nameEN, nameZH, descEN, endpoint)
		rawBytes, _ := json.MarshalIndent(manifestObj, "", "  ")

		out := &ScaffoldExtensionManifestOutput{}
		out.Body.Template = tpl
		out.Body.ManifestJSON = string(rawBytes)
		out.Body.Validation = validateManifestBytes(rawBytes)
		out.Body.Checklist = checklist
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "validate-extension-manifest",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/validate-manifest",
		Summary:     "Validate an fdbase-extension.json (fdbase.ext/v2 or fdbase.ext/v1) manifest and extract slots, permissions, and x-secret fields",
		Tags:        []string{"Extensions"},
	}, func(_ context.Context, in *ValidateExtensionManifestInput) (*ValidateExtensionManifestOutput, error) {
		out := &ValidateExtensionManifestOutput{}
		var raw []byte
		if trimmed := strings.TrimSpace(in.Body.ManifestJSON); trimmed != "" {
			raw = []byte(trimmed)
		} else if len(in.Body.Manifest) > 0 {
			b, err := json.Marshal(in.Body.Manifest)
			if err != nil {
				out.Body = ValidateExtensionManifestResult{
					Valid:        false,
					Slots:        []string{},
					Permissions:  []string{},
					SecretFields: []string{},
					Errors:       []string{"failed to encode manifest object: " + err.Error()},
				}
				return out, nil
			}
			raw = b
		} else {
			out.Body = ValidateExtensionManifestResult{
				Valid:        false,
				Slots:        []string{},
				Permissions:  []string{},
				SecretFields: []string{},
				Errors:       []string{"manifest_json or manifest payload is required"},
			}
			return out, nil
		}

		out.Body = validateManifestBytes(raw)
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-extensions-catalog",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/catalog",
		Summary:     "Return unified Plugin & Extension Center catalog backed by live extRegistry, WireHub, and discovered plugins/ manifests",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, _ *struct{}) (*ExtensionCatalogOutput, error) {
		out := &ExtensionCatalogOutput{}
		orgID := httpx.CurrentOrgID(ctx)

		items := make([]ExtensionCatalogItem, 0, 24)
		modules := make([]ExtensionCatalogItem, 0, 8)
		channelsOut := make([]ExtensionCatalogItem, 0, 8)
		packsOut := make([]ExtensionCatalogItem, 0, 4)
		themesOut := make([]ExtensionCatalogItem, 0, 4)
		seenSlugs := make(map[string]bool, 24)

		// Single lock-free cached catalog snapshot read per request (zero slice copies).
		catSnap := loadDiscoveredPluginCatalogSnapshot()

		// 1. Live registered extensions from extRegistry.
		if h.ExtRegistry != nil {
			_ = h.ExtRegistry.CheckAllHealth(ctx)
			for _, snap := range h.ExtRegistry.List() {
				item := snapshotToCatalogItem(snap)
				modules = append(modules, item)
				items = append(items, item)
				seenSlugs[item.Slug] = true
			}
		}

		// 2. Official Tier-C channel plugins discovered dynamically from plugins/ or registry,
		// plus live DB-configured channels and connected WireHub channel peers (post-split external plugins).
		officialChannels := catSnap.channels
		channelsConfigured := 0
		channelsConnected := 0
		type chAgg struct {
			configured int
			enabled    int
			connected  int
		}
		aggBySlug := make(map[string]*chAgg, len(officialChannels))
		for _, cp := range officialChannels {
			aggBySlug[cp.Manifest.Slug] = &chAgg{}
		}
		type dynamicChannelAgg struct {
			slug       string
			provider   string
			pluginID   string
			name       string
			cardTier   string
			badge      string
			configured int
			enabled    int
			connected  int
		}
		dynamicChannels := make(map[string]*dynamicChannelAgg)
		var dynamicChannelOrder []string

		if h.ListChannels != nil {
			if chList, err := h.ListChannels(ctx, orgID); err == nil {
				channelsConfigured = len(chList)
				for _, ch := range chList {
					connected := ch.Connected || (h.WireHub != nil && func() bool { _, ok := h.WireHub.GetPeer(ch.Slug); return ok }())
					if connected {
						channelsConnected++
					}
					var manifestMeta map[string]any
					if len(ch.ManifestJSON) > 0 {
						_ = json.Unmarshal(ch.ManifestJSON, &manifestMeta)
					}
					provider, _ := manifestMeta["provider"].(string)
					pluginID, _ := manifestMeta["plugin_id"].(string)
					matchedOfficial := false
					for _, cp := range officialChannels {
						matched := (provider != "" && strings.EqualFold(provider, cp.Provider)) ||
							(pluginID != "" && pluginID == cp.Manifest.ID) ||
							ch.Slug == cp.Manifest.Slug ||
							strings.HasPrefix(ch.Slug, cp.Manifest.Slug+"-")
						if matched {
							a := aggBySlug[cp.Manifest.Slug]
							a.configured++
							if ch.Enabled {
								a.enabled++
							}
							if connected {
								a.connected++
							}
							matchedOfficial = true
							break
						}
					}
					if !matchedOfficial {
						dynSlug := strings.TrimSpace(ch.Slug)
						if provider != "" {
							normProv := strings.ToLower(strings.TrimSpace(provider))
							if !strings.HasPrefix(normProv, "channel-") {
								dynSlug = "channel-" + normProv
							} else {
								dynSlug = normProv
							}
						}
						if dynSlug == "" {
							continue
						}
						da, exists := dynamicChannels[dynSlug]
						if !exists {
							prov := strings.TrimSpace(provider)
							if prov == "" {
								prov = strings.TrimPrefix(dynSlug, "channel-")
							}
							name, _ := manifestMeta["name"].(string)
							if strings.TrimSpace(name) == "" {
								name = dynSlug
							}
							cardTier, _ := manifestMeta["card_tier"].(string)
							if cardTier == "" {
								cardTier = "native"
							}
							badge, _ := manifestMeta["badge"].(string)
							if badge == "" {
								badge = "External Plugin"
							}
							da = &dynamicChannelAgg{
								slug:     dynSlug,
								provider: prov,
								pluginID: pluginID,
								name:     name,
								cardTier: cardTier,
								badge:    badge,
							}
							dynamicChannels[dynSlug] = da
							dynamicChannelOrder = append(dynamicChannelOrder, dynSlug)
						}
						da.configured++
						if ch.Enabled {
							da.enabled++
						}
						if connected {
							da.connected++
						}
					}
				}
			}
		}

		for _, cp := range officialChannels {
			m := cp.Manifest
			agg := aggBySlug[m.Slug]
			perms := nonNilStringSlice(m.Permissions.Scopes)
			connected := agg.connected > 0
			if !connected && h.WireHub != nil {
				_, connected = h.WireHub.GetPeer(m.Slug)
			}
			slots := manifestSlotsStrings(m)
			if len(slots) == 0 {
				slots = []string{"channel"}
			}
			item := ExtensionCatalogItem{
				Slug:            m.Slug,
				ID:              m.ID,
				Name:            firstNonEmptyExtString(m.Name["en"], m.Slug),
				NameZH:          firstNonEmptyExtString(m.Name["zh-CN"], m.Name["en"], m.Slug),
				Description:     m.Description["en"],
				DescriptionZH:   firstNonEmptyExtString(m.Description["zh-CN"], m.Description["en"]),
				Version:         m.Version,
				Category:        "channel",
				Species:         cp.Meta.Species,
				Tier:            string(m.Runtime.Tier),
				Driver:          "plugin",
				Transport:       string(m.Runtime.Transport),
				RiskLevel:       "official_api",
				Provider:        cp.Provider,
				CardTier:        cp.CardTier,
				Badge:           cp.Badge,
				Certification:   cp.Meta.Certification,
				MinHostVersion:  cp.Meta.MinHostVersion,
				Repository:      cp.Meta.Repository,
				License:         firstNonEmptyExtString(cp.Meta.License, m.License),
				Platforms:       cloneNonEmptyStrings(cp.Meta.Platforms),
				EgressDomains:   firstNonEmptyStrings(cp.Meta.EgressDomains, m.Permissions.EgressDomains),
				RequiresPlugins: cloneNonEmptyStrings(cp.Meta.RequiresPlugins),
				Artifacts:       cp.Meta.Artifacts,
				Status:          cp.Meta.Status,
				Slots:           slots,
				Permissions:     perms,
				SecretFields:    append([]string(nil), cp.SecretFields...),
				ConfigSchema:    m.ConfigSchema,
				Installed:       agg.configured > 0,
				Enabled:         agg.enabled > 0,
				Connected:       connected,
				ConfiguredCount: agg.configured,
				ConnectedCount:  agg.connected,
				Manifest:        m,
			}
			channelsOut = append(channelsOut, item)
			items = append(items, item)
			seenSlugs[item.Slug] = true
		}

		// Synthesize live external/DB-configured channels that were not covered by local manifests.
		for _, dynSlug := range dynamicChannelOrder {
			if seenSlugs[dynSlug] {
				continue
			}
			da := dynamicChannels[dynSlug]
			connected := da.connected > 0
			if !connected && h.WireHub != nil {
				_, connected = h.WireHub.GetPeer(dynSlug)
			}
			item := ExtensionCatalogItem{
				Slug:            da.slug,
				ID:              firstNonEmptyExtString(da.pluginID, "fdbase."+da.slug),
				Name:            da.name,
				NameZH:          da.name,
				Category:        "channel",
				Tier:            string(extsdk.TierSidecar),
				Driver:          "plugin",
				Transport:       "http_stream",
				RiskLevel:       "official_api",
				Provider:        da.provider,
				CardTier:        da.cardTier,
				Badge:           da.badge,
				Slots:           []string{"channel"},
				Permissions:     []string{},
				SecretFields:    []string{},
				Installed:       true,
				Enabled:         da.enabled > 0,
				Connected:       connected,
				ConfiguredCount: da.configured,
				ConnectedCount:  da.connected,
			}
			channelsOut = append(channelsOut, item)
			items = append(items, item)
			seenSlugs[item.Slug] = true
		}

		// Also surface any live connected WireHub channel peers not yet present in channelsOut.
		if h.WireHub != nil {
			for _, slug := range h.WireHub.ConnectedSlugs() {
				if seenSlugs[slug] {
					continue
				}
				regParams, _ := h.WireHub.PeerRegistration(slug)
				isChannelPeer := strings.HasPrefix(slug, "channel-") || strings.Contains(slug, "channel-plugin")
				if !isChannelPeer {
					for _, capStr := range regParams.Capabilities {
						if strings.Contains(strings.ToLower(capStr), "channel") {
							isChannelPeer = true
							break
						}
					}
				}
				if !isChannelPeer {
					continue
				}
				item := ExtensionCatalogItem{
					Slug:           slug,
					ID:             "fdbase." + slug,
					Name:           slug,
					NameZH:         slug,
					Version:        regParams.Version,
					Category:       "channel",
					Tier:           string(extsdk.TierSidecar),
					Driver:         "plugin",
					Transport:      regParams.Transport,
					RiskLevel:      "official_api",
					Provider:       strings.TrimPrefix(slug, "channel-"),
					CardTier:       "native",
					Badge:          "External Plugin",
					Slots:          nonNilStringSlice(regParams.Capabilities),
					Permissions:    []string{},
					SecretFields:   []string{},
					Installed:      true,
					Enabled:        true,
					Connected:      true,
					ConnectedCount: 1,
				}
				channelsOut = append(channelsOut, item)
				items = append(items, item)
				seenSlugs[slug] = true
			}
		}

		// 3. Official declarative starter packs & templates discovered from plugins/packs/ or registry.
		for _, pk := range catSnap.packs {
			m := pk.Manifest
			item := ExtensionCatalogItem{
				Slug:           m.Slug,
				ID:             m.ID,
				Name:           firstNonEmptyExtString(m.Name["en"], m.Slug),
				NameZH:         firstNonEmptyExtString(m.Name["zh-CN"], m.Name["en"], m.Slug),
				Description:    m.Description["en"],
				DescriptionZH:  firstNonEmptyExtString(m.Description["zh-CN"], m.Description["en"]),
				Version:        m.Version,
				Category:       "pack",
				Species:        pk.Meta.Species,
				Tier:           string(m.Runtime.Tier),
				Transport:      string(m.Runtime.Transport),
				InstallKitSlug: pk.InstallKitSlug,
				Highlights:     append([]string(nil), pk.Highlights...),
				Certification:  pk.Meta.Certification,
				MinHostVersion: pk.Meta.MinHostVersion,
				Repository:     pk.Meta.Repository,
				License:         firstNonEmptyExtString(pk.Meta.License, m.License),
				Platforms:       cloneNonEmptyStrings(pk.Meta.Platforms),
				RequiresPlugins: cloneNonEmptyStrings(pk.Meta.RequiresPlugins),
				Artifacts:       pk.Meta.Artifacts,
				Status:         pk.Meta.Status,
				Slots:          manifestSlotsStrings(m),
				Permissions:    nonNilStringSlice(m.Permissions.Scopes),
				SecretFields:   []string{},
				ConfigSchema:   m.ConfigSchema,
				Installed:      false,
				Enabled:        true,
				Manifest:       m,
			}
			packsOut = append(packsOut, item)
			items = append(items, item)
			seenSlugs[item.Slug] = true
		}

		// 3b. Official declarative themes discovered from the signed registry.
		for _, th := range catSnap.themes {
			m := th.Manifest
			if seenSlugs[m.Slug] {
				continue
			}
			item := ExtensionCatalogItem{
				Slug:           m.Slug,
				ID:             m.ID,
				Name:           firstNonEmptyExtString(m.Name["en"], m.Slug),
				NameZH:         firstNonEmptyExtString(m.Name["zh-CN"], m.Name["en"], m.Slug),
				Description:    m.Description["en"],
				DescriptionZH:  firstNonEmptyExtString(m.Description["zh-CN"], m.Description["en"]),
				Version:        m.Version,
				Category:       "theme",
				Species:        firstNonEmptyExtString(th.Meta.Species, "theme"),
				Tier:           string(m.Runtime.Tier),
				Transport:      string(m.Runtime.Transport),
				Certification:  th.Meta.Certification,
				MinHostVersion: th.Meta.MinHostVersion,
				Repository:     th.Meta.Repository,
				License:         firstNonEmptyExtString(th.Meta.License, m.License),
				Platforms:       cloneNonEmptyStrings(th.Meta.Platforms),
				RequiresPlugins: cloneNonEmptyStrings(th.Meta.RequiresPlugins),
				Artifacts:       th.Meta.Artifacts,
				Status:         th.Meta.Status,
				Scope:          th.Meta.Scope,
				Slots:          []string{"theme"},
				Permissions:    nonNilStringSlice(m.Permissions.Scopes),
				SecretFields:   []string{},
				ConfigSchema:   m.ConfigSchema,
				Installed:      false,
				Enabled:        true,
				Manifest:       m,
			}
			themesOut = append(themesOut, item)
			items = append(items, item)
			seenSlugs[item.Slug] = true
		}

		// 4. Non-channel Tier-C sidecars & KB connectors discovered from plugins/ or registry + live WireHub peers.
		connectorsCount := 0
		for _, sc := range catSnap.sidecars {
			m := sc.Manifest
			if seenSlugs[m.Slug] {
				continue
			}
			connected := false
			if h.WireHub != nil {
				_, connected = h.WireHub.GetPeer(m.Slug)
			}
			catName := firstNonEmptyExtString(sc.Meta.Category, "sidecar")
			if catName == "connector" {
				connectorsCount++
			}
			slots := manifestSlotsStrings(m)
			if len(slots) == 0 && catName == "connector" {
				slots = []string{"connector"}
			}
			items = append(items, ExtensionCatalogItem{
				Slug:           m.Slug,
				ID:             m.ID,
				Name:           firstNonEmptyExtString(m.Name["en"], m.Slug),
				NameZH:         firstNonEmptyExtString(m.Name["zh-CN"], m.Name["en"], m.Slug),
				Description:    m.Description["en"],
				DescriptionZH:  firstNonEmptyExtString(m.Description["zh-CN"], m.Description["en"]),
				Version:        m.Version,
				Category:       catName,
				Species:        sc.Meta.Species,
				Tier:           string(m.Runtime.Tier),
				Transport:      string(m.Runtime.Transport),
				Certification:  sc.Meta.Certification,
				MinHostVersion: sc.Meta.MinHostVersion,
				Repository:     sc.Meta.Repository,
				License:        firstNonEmptyExtString(sc.Meta.License, m.License),
				Platforms:       cloneNonEmptyStrings(sc.Meta.Platforms),
				EgressDomains:   firstNonEmptyStrings(sc.Meta.EgressDomains, m.Permissions.EgressDomains),
				RequiresPlugins: cloneNonEmptyStrings(sc.Meta.RequiresPlugins),
				Artifacts:       sc.Meta.Artifacts,
				Status:         sc.Meta.Status,
				Slots:          slots,
				Permissions:    nonNilStringSlice(m.Permissions.Scopes),
				SecretFields:   append([]string(nil), sc.SecretFields...),
				ConfigSchema:   m.ConfigSchema,
				Installed:      connected,
				Enabled:        connected,
				Connected:      connected,
				Manifest:       m,
			})
			seenSlugs[m.Slug] = true
		}

		if h.WireHub != nil {
			for _, slug := range h.WireHub.ConnectedSlugs() {
				if seenSlugs[slug] {
					continue
				}
				regParams, _ := h.WireHub.PeerRegistration(slug)
				items = append(items, ExtensionCatalogItem{
					Slug:         slug,
					Name:         slug,
					NameZH:       slug,
					Version:      regParams.Version,
					Category:     "sidecar",
					Tier:         string(extsdk.TierSidecar),
					Transport:    regParams.Transport,
					Slots:        nonNilStringSlice(regParams.Capabilities),
					Permissions:  []string{},
					SecretFields: []string{},
					Installed:    true,
					Enabled:      true,
					Connected:    true,
				})
				seenSlugs[slug] = true
			}
		}

		// 5. Live Skills / MCP / Apps summaries & catalog entries (contributed by optional mod-dev-studio).
		skillsCount, skillsEnabled := 0, 0
		mcpCount, mcpEnabled := 0, 0
		appsCount := 0
		if h.ListDevStudio != nil {
			if snap, err := h.ListDevStudio(ctx, orgID); err == nil {
				skillsCount = snap.SkillsCount
				skillsEnabled = snap.SkillsEnabled
				mcpCount = snap.MCPCount
				mcpEnabled = snap.MCPEnabled
				appsCount = snap.AppsCount
				items = append(items, snap.Items...)
			}
		}

		out.Body.Items = items
		out.Body.Modules = modules
		out.Body.Channels = channelsOut
		out.Body.Packs = packsOut
		if len(themesOut) > 0 {
			out.Body.Themes = themesOut
		}
		out.Body.Summary = ExtensionCatalogSummary{
			ModulesCount:       len(modules),
			ChannelsCount:      len(channelsOut),
			ChannelsConfigured: channelsConfigured,
			ChannelsConnected:  channelsConnected,
			ConnectorsCount:    connectorsCount,
			SkillsCount:        skillsCount,
			SkillsEnabled:      skillsEnabled,
			MCPServersCount:    mcpCount,
			MCPServersEnabled:  mcpEnabled,
			PacksCount:         len(packsOut),
			ThemesCount:        len(themesOut),
			AppsCount:          appsCount,
		}
		return out, nil
	})
}

func buildScaffoldManifest(tpl, slug, nameEN, nameZH, descEN, endpoint string) (map[string]any, []string) {
	switch tpl {
	case "wire_sidecar", "ext_v2":
		if endpoint == "" {
			endpoint = "ws://127.0.0.1:8080/api/v1/ext/wire/ws"
		}
		return map[string]any{
				"schemaVersion": extsdk.SchemaVersionV2,
				"id":            "custom." + slug,
				"slug":          slug,
				"version":       "1.0.0",
				"name":          map[string]string{"en": nameEN, "zh-CN": nameZH},
				"description":   map[string]string{"en": descEN, "zh-CN": descEN},
				"license":       "Apache-2.0",
				"runtime": map[string]any{
					"tier":        "sidecar",
					"transport":   "reverse_ws",
					"endpoint":    endpoint,
					"healthcheck": "/healthz",
				},
				"provides":       []string{"ext." + slug + ".tool", "ext." + slug + ".search", "ext." + slug + ".resolver"},
				"declaredScopes": []string{"space:read"},
				"configSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"api_token": map[string]any{
							"type":      "string",
							"title":     "Plugin API Token",
							"format":    "password",
							"writeOnly": true,
							"x-secret":  true,
						},
					},
				},
				"events": map[string]any{
					"subscribes": []string{"resource.upserted"},
					"emits":      []string{"ext." + slug + ".synced"},
				},
				"permissions": map[string]any{
					"requiredRole": "member",
					"scopes":       []string{"space:read"},
				},
			}, []string{
				"Connect out-of-process sidecar via ext/wire v2 (UDS or Reverse WS /api/v1/ext/wire/ws)",
				"Implement plugin.register, plugin.health, tool.invoke, search.query, resource.resolve, and rpc.cancel",
				"Mark all credential fields with x-secret: true so Vault encrypts them at rest",
			}

	case "declarative_pack":
		return map[string]any{
				"schemaVersion": extsdk.SchemaVersionV2,
				"id":            "custom." + slug,
				"slug":          slug,
				"version":       "1.0.0",
				"name":          map[string]string{"en": nameEN, "zh-CN": nameZH},
				"description":   map[string]string{"en": descEN, "zh-CN": descEN},
				"license":       "Apache-2.0",
				"runtime":       map[string]any{"tier": "declarative", "transport": "none"},
				"provides":      []string{"ext." + slug + ".skill"},
				"configSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"alert_threshold": map[string]any{
							"type":    "string",
							"enum":    []string{"low", "medium", "high"},
							"default": "medium",
							"title":   "Alert Threshold",
						},
					},
				},
				"permissions": map[string]any{
					"requiredRole": "member",
					"scopes":       []string{"space:read", "table:read"},
				},
			}, []string{
				"Ensure SKILL.md passes static anti-social-engineering security scan",
				"Use immutable fld_* field keys in bundled table schemas",
				"Verify zero binary files or shell scripts in declarative archive",
			}

	case "mcp_bridge":
		if endpoint == "" {
			endpoint = "http://127.0.0.1:9095/mcp"
		}
		return map[string]any{
				"schemaVersion": extsdk.SchemaVersionV2,
				"id":            "custom." + slug,
				"slug":          slug,
				"version":       "1.0.0",
				"name":          map[string]string{"en": nameEN, "zh-CN": nameZH},
				"description":   map[string]string{"en": descEN, "zh-CN": descEN},
				"license":       "Apache-2.0",
				"runtime": map[string]any{
					"tier":        "sidecar",
					"transport":   "streamable_http",
					"endpoint":    endpoint,
					"healthcheck": "/healthz",
				},
				"provides": []string{"ext." + slug + ".mcp"},
				"configSchema": map[string]any{
					"type":     "object",
					"required": []string{"api_token"},
					"properties": map[string]any{
						"api_token": map[string]any{
							"type":      "string",
							"title":     "Upstream API Token",
							"format":    "password",
							"writeOnly": true,
							"x-secret":  true,
						},
					},
				},
				"permissions": map[string]any{
					"requiredRole": "member",
					"scopes":       []string{"space:read"},
				},
			}, []string{
				"Implement JSON-RPC 2.0 initialize, tools/list, and tools/call on Streamable HTTP endpoint",
				"Mark all credential fields with x-secret: true so Vault encrypts them at rest",
				"Verify tool discovery and live invocation in Dev Studio API & MCP Playground",
			}

	default:
		if endpoint == "" {
			endpoint = "ws://127.0.0.1:8080/api/v1/ext/channels/" + slug + "/ws"
		}
		return map[string]any{
				"schemaVersion": extsdk.SchemaVersionV2,
				"id":            "custom." + slug,
				"slug":          slug,
				"version":       "1.0.0",
				"name":          map[string]string{"en": nameEN, "zh-CN": nameZH},
				"description":   map[string]string{"en": descEN, "zh-CN": descEN},
				"license":       "Apache-2.0",
				"runtime": map[string]any{
					"tier":        "sidecar",
					"transport":   "reverse_ws",
					"endpoint":    endpoint,
					"healthcheck": "/healthz",
				},
				"provides": []string{
					"channel.cards",
					"channel.buttons",
					"channel.driver:" + strings.TrimPrefix(slug, "channel-"),
				},
				"configSchema": map[string]any{
					"type":     "object",
					"required": []string{"app_id", "app_secret"},
					"properties": map[string]any{
						"app_id": map[string]any{"type": "string", "title": "App / Bot ID"},
						"app_secret": map[string]any{
							"type":      "string",
							"title":     "App Secret",
							"format":    "password",
							"writeOnly": true,
							"x-secret":  true,
						},
					},
				},
				"events": map[string]any{
					"subscribes": []string{"approval.created", "approval.decided"},
					"emits":      []string{"ext." + slug + ".message.received"},
				},
				"permissions": map[string]any{
					"requiredRole": "member",
					"scopes":       []string{"channel:send", "channel:receive", "approval:decide"},
				},
			}, []string{
				"Connect out-of-process sidecar over ext/wire v2 (/api/v1/ext/wire/ws) or /api/v1/ext/channels/{slug}/ws",
				"Keep interactive button callback tokens <= 32 bytes for cross-IM compatibility",
				"Run fdbase-conformance manifest before publishing to Plugin Center",
			}
	}
}

func validateManifestBytes(raw []byte) ValidateExtensionManifestResult {
	res := ValidateExtensionManifestResult{
		Slots:        []string{},
		Permissions:  []string{},
		SecretFields: []string{},
	}

	m2, err := extmanifest.ValidateBytes(raw)
	if err != nil {
		res.Errors = []string{err.Error()}
		return res
	}
	for _, sf := range extmanifest.ExtractSecretFields(m2.ConfigSchema) {
		res.SecretFields = append(res.SecretFields, sf.Path)
	}
	res.Valid = true
	res.Slug = m2.Slug
	res.ID = m2.ID
	res.Name = firstNonEmptyExtString(m2.Name["en"], m2.Name["zh-CN"], m2.Slug)
	res.Version = m2.Version
	res.APIVersion = m2.SchemaVersion
	res.Profile = string(m2.Runtime.Tier)
	res.Slots = manifestSlotsStrings(m2)
	res.Permissions = nonNilStringSlice(m2.Permissions.Scopes)
	res.ConfigSchema = m2.ConfigSchema
	res.Manifest = m2
	if len(m2.ConfigSchema) == 0 {
		res.Warnings = append(res.Warnings, "no configSchema declared (zero-config extension)")
	}
	return res
}

func snapshotToCatalogItem(snap registry.EntrySnapshot) ExtensionCatalogItem {
	m := snap.Manifest
	nameEn, nameZh, descEn, descZh := snap.Slug, snap.Slug, "", ""
	var perms []string
	var configSchema map[string]any
	transport := "builtin"
	if m != nil {
		nameEn = firstNonEmptyExtString(m.Name["en"], m.Name["zh-CN"], snap.Slug)
		nameZh = firstNonEmptyExtString(m.Name["zh-CN"], m.Name["en"], snap.Slug)
		descEn = m.Description["en"]
		descZh = firstNonEmptyExtString(m.Description["zh-CN"], m.Description["en"])
		perms = append([]string(nil), m.Permissions.Scopes...)
		configSchema = m.ConfigSchema
		if m.Runtime.Transport != "" {
			transport = string(m.Runtime.Transport)
		}
	}
	slots := make([]string, 0, len(snap.Slots))
	for _, sl := range snap.Slots {
		slots = append(slots, string(sl))
	}
	return ExtensionCatalogItem{
		Slug:          snap.Slug,
		ID:            snap.ID,
		Name:          nameEn,
		NameZH:        nameZh,
		Description:   descEn,
		DescriptionZH: descZh,
		Version:       snap.Version,
		Category:      "module",
		Tier:          string(snap.Tier),
		Transport:     transport,
		Slots:         slots,
		Permissions:   nonNilStringSlice(perms),
		SecretFields:  []string{},
		ConfigSchema:  configSchema,
		Installed:     true,
		Enabled:       true,
		Connected:     snap.Health.Healthy,
		Health:        snap.Health,
		Manifest:      m,
	}
}

func manifestSlotsStrings(m *extsdk.ManifestV2) []string {
	if m == nil || len(m.Provides) == 0 {
		return []string{}
	}
	return append([]string(nil), m.Provides...)
}

func nonNilStringSlice(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	return append([]string(nil), in...)
}

func firstNonEmptyExtString(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func firstNonEmptyStrings(a, b []string) []string {
	if out := cloneNonEmptyStrings(a); len(out) > 0 {
		return out
	}
	return cloneNonEmptyStrings(b)
}
