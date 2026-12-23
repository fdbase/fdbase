package extensions

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	coreauth "github.com/realchendahuang/fdbase/server/internal/core/auth"
	corechannels "github.com/realchendahuang/fdbase/server/internal/core/channels"

	extmanifest "github.com/realchendahuang/fdbase/server/internal/ext/manifest"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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
	Manifest     *extsdk.Manifest `json:"manifest,omitempty"`
	Errors       []string         `json:"errors,omitempty"`
	Warnings     []string         `json:"warnings,omitempty"`
}

type ValidateExtensionManifestOutput struct {
	Body ValidateExtensionManifestResult
}

type ExtensionCatalogItem struct {
	Slug            string         `json:"slug"`
	ID              string         `json:"id,omitempty"`
	Name            string         `json:"name"`
	NameZH          string         `json:"name_zh,omitempty"`
	Description     string         `json:"description,omitempty"`
	DescriptionZH   string         `json:"description_zh,omitempty"`
	Version         string         `json:"version,omitempty"`
	Category        string         `json:"category"` // module | channel | pack | skill | mcp
	Tier            string         `json:"tier,omitempty"`
	Profile         string         `json:"profile,omitempty"`
	Driver          string         `json:"driver,omitempty"`
	Transport       string         `json:"transport,omitempty"`
	RiskLevel       string         `json:"risk_level,omitempty"`
	Provider        string         `json:"provider,omitempty"`
	CardTier        string         `json:"card_tier,omitempty"`
	Badge           string         `json:"badge,omitempty"`
	InstallKitSlug  string         `json:"install_kit_slug,omitempty"`
	Highlights      []string       `json:"highlights,omitempty"`
	Slots           []string       `json:"slots"`
	Permissions     []string       `json:"permissions"`
	SecretFields    []string       `json:"secret_fields"`
	ConfigSchema    map[string]any `json:"config_schema,omitempty"`
	Installed       bool           `json:"installed"`
	Enabled         bool           `json:"enabled"`
	Connected       bool           `json:"connected"`
	ConfiguredCount int            `json:"configured_count,omitempty"`
	ConnectedCount  int            `json:"connected_count,omitempty"`
	Health          any            `json:"health,omitempty"`
	Manifest        any            `json:"manifest,omitempty"`
}

type ExtensionCatalogSummary struct {
	ModulesCount       int `json:"modules_count"`
	ChannelsCount      int `json:"channels_count"`
	ChannelsConfigured int `json:"channels_configured"`
	ChannelsConnected  int `json:"channels_connected"`
	SkillsCount        int `json:"skills_count"`
	SkillsEnabled      int `json:"skills_enabled"`
	MCPServersCount    int `json:"mcp_servers_count"`
	MCPServersEnabled  int `json:"mcp_servers_enabled"`
	PacksCount         int `json:"packs_count"`
	AppsCount          int `json:"apps_count"`
}

type ExtensionCatalogOutput struct {
	Body struct {
		Items    []ExtensionCatalogItem  `json:"items"`
		Modules  []ExtensionCatalogItem  `json:"modules"`
		Channels []ExtensionCatalogItem  `json:"channels"`
		Packs    []ExtensionCatalogItem  `json:"packs"`
		Summary  ExtensionCatalogSummary `json:"summary"`
	}
}

type ExtensionCatalogChannelItem struct {
	Manifest     *extsdk.Manifest
	Provider     string
	CardTier     string
	Badge        string
	SecretFields []string
}

type ExtensionCatalogPackItem struct {
	Manifest       *extsdk.Manifest
	InstallKitSlug string
	Category       string
	Highlights     []string
}

type ScaffoldExtensionManifestInput struct {
	Body struct {
		Template    string `json:"template" default:"channel_sidecar"` // channel_sidecar | declarative_pack | mcp_bridge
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

// Handler exposes Extension Registry, UI Manifest, Wire v2 WS Bus, Manifest Validation, and Unified Extension Catalog endpoints.
type Handler struct {
	Auth            *coreauth.Service
	ExtRegistry     *registry.Registry
	Container       *extruntime.Container
	WireHub         *extwire.Hub
	Channels        *corechannels.Service
	DevStudio       *devstudio.Service
	Profile         string
	HasPGVector     bool
	RefineryEnabled bool
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(r chi.Router, _ httpx.StreamingMounter) {
	// Dynamic RBAC-filtered UI slot & capability manifest with ETag + 304 Not Modified caching.
	r.Get("/api/v1/extensions/ui-manifest", h.handleUIManifest)

	// Unified ext/wire v2 out-of-process Framed JSON-RPC 2.0 Reverse WebSocket bus.
	r.Handle("/api/v1/ext/wire/ws", extwire.WSHandler(h.WireHub, h.authenticateWireWS, extwire.PeerOptions{}))
}

func (h *Handler) RegisterHuma(api huma.API) {
	h.registerExtensionRoutes(api)
	h.registerExtensionCatalogAndValidationRoutes(api)
	h.registerRawOpenAPIOperations(api)
}

func (h *Handler) handleUIManifest(w http.ResponseWriter, r *http.Request) {
	p, authed := httpx.AuthenticateOptional(r, h.Auth)
	extPrincipal := httpx.ExtsdkPrincipalFromAuth(p, authed, h.Auth != nil)
	manifest := httpx.BuildUIManifest(r.Context(), httpx.UIManifestOptions{
		Profile:         h.Profile,
		Container:       h.Container,
		ExtRegistry:     h.ExtRegistry,
		HasPGVector:     h.HasPGVector,
		RefineryEnabled: h.RefineryEnabled,
		Principal:       extPrincipal,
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
	slug := strings.TrimSpace(r.URL.Query().Get("slug"))
	if slug == "" {
		slug = strings.TrimSpace(r.Header.Get("X-FDBase-Plugin-Slug"))
	}
	if h.Auth == nil {
		return slug, nil
	}
	tok := strings.TrimSpace(r.Header.Get(extwire.HeaderPluginToken))
	if tok == "" {
		tok = httpx.ExtractBearerToken(r)
	}
	if tok == "" {
		return "", http.ErrNoCookie
	}
	if _, err := h.Auth.AuthenticateAPIToken(r.Context(), tok); err != nil {
		return "", err
	}
	return slug, nil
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
		Summary:     "List all registered FDBase Extension Architecture v1.0 modules with manifests and live health",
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
		Summary:     "Generate a validated fdbase.ext/v1 manifest scaffold and runtime conformance checklist",
		Tags:        []string{"Extensions"},
	}, func(_ context.Context, in *ScaffoldExtensionManifestInput) (*ScaffoldExtensionManifestOutput, error) {
		tpl := strings.ToLower(strings.TrimSpace(in.Body.Template))
		if tpl == "" {
			tpl = "channel_sidecar"
		}
		slug := strings.ToLower(strings.TrimSpace(in.Body.Slug))
		if slug == "" {
			switch tpl {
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
		descEN := firstNonEmptyExtString(in.Body.Description, "Custom FDBase extension built on fdbase.ext/v1.")
		endpoint := strings.TrimSpace(in.Body.EndpointURL)

		var manifestObj map[string]any
		var checklist []string

		switch tpl {
		case "declarative_pack":
			manifestObj = map[string]any{
				"schemaVersion": "fdbase.ext/v1",
				"id":            "custom." + slug,
				"slug":          slug,
				"version":       "1.0.0",
				"name":          map[string]string{"en": nameEN, "zh-CN": nameZH},
				"description":   map[string]string{"en": descEN, "zh-CN": descEN},
				"license":       "Apache-2.0",
				"runtime":       map[string]any{"tier": "declarative", "transport": "none"},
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
				"contributes": map[string]any{
					"tools": []map[string]any{
						{"protocol": "skill_md", "skillFile": "./SKILL.md", "defaultRiskLevel": "L1"},
					},
				},
				"permissions": map[string]any{
					"requiredRole": "member",
					"scopes":       []string{"space:read", "table:read"},
				},
			}
			checklist = []string{
				"Ensure SKILL.md passes static anti-social-engineering security scan",
				"Use immutable fld_* field keys in bundled SQPKG table schemas",
				"Verify zero binary files or shell scripts in declarative archive",
			}
		case "mcp_bridge":
			if endpoint == "" {
				endpoint = "http://127.0.0.1:9095/mcp"
			}
			manifestObj = map[string]any{
				"schemaVersion": "fdbase.ext/v1",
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
				"contributes": map[string]any{
					"tools": []map[string]any{
						{"protocol": "mcp_streamable_http", "path": "/mcp", "defaultRiskLevel": "L1"},
					},
				},
				"permissions": map[string]any{
					"requiredRole": "member",
					"scopes":       []string{"space:read"},
				},
			}
			checklist = []string{
				"Implement JSON-RPC 2.0 initialize, tools/list, and tools/call on Streamable HTTP endpoint",
				"Mark all credential fields with x-secret: true so Vault encrypts them at rest",
				"Verify tool discovery and live invocation in Dev Studio API & MCP Playground",
			}
		default:
			if endpoint == "" {
				endpoint = "ws://127.0.0.1:8080/api/v1/ext/channels/" + slug + "/ws"
			}
			manifestObj = map[string]any{
				"schemaVersion": "fdbase.ext/v1",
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
				"configSchema": map[string]any{
					"type":     "object",
					"required": []string{"app_id", "app_secret"},
					"properties": map[string]any{
						"app_id": map[string]any{
							"type":  "string",
							"title": "App / Bot ID",
						},
						"app_secret": map[string]any{
							"type":      "string",
							"title":     "App Secret",
							"format":    "password",
							"writeOnly": true,
							"x-secret":  true,
						},
					},
				},
				"contributes": map[string]any{
					"channels": []map[string]any{
						{
							"driver":                strings.TrimPrefix(slug, "channel-"),
							"supportsCards":         true,
							"supportsButtons":       true,
							"maxCallbackTokenBytes": 32,
							"unofficial":            false,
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
			}
			checklist = []string{
				"Connect out-of-process sidecar over Reverse WS with X-FDBase-Signature HMAC handshake",
				"Keep interactive button callback tokens <= 32 bytes for cross-IM compatibility",
				"Run fdbase-conformance manifest before publishing to Plugin Center",
			}
		}

		rawBytes, _ := json.MarshalIndent(manifestObj, "", "  ")
		valRes := ValidateExtensionManifestResult{
			Slots:        []string{},
			Permissions:  []string{},
			SecretFields: []string{},
		}
		if m, err := extmanifest.ValidateBytes(rawBytes); err != nil {
			valRes.Valid = false
			valRes.Errors = []string{err.Error()}
		} else {
			valRes.Valid = true
			valRes.Slug = m.Slug
			valRes.ID = m.ID
			valRes.Name = firstNonEmptyExtString(m.Name["en"], m.Name["zh-CN"], m.Slug)
			valRes.Version = m.Version
			valRes.APIVersion = m.SchemaVersion
			valRes.Profile = string(m.Runtime.Tier)
			valRes.Slots = manifestSlotsStrings(m)
			valRes.Permissions = append([]string(nil), m.Permissions.Scopes...)
			for _, sf := range extmanifest.ExtractSecretFields(m.ConfigSchema) {
				valRes.SecretFields = append(valRes.SecretFields, sf.Path)
			}
			valRes.ConfigSchema = m.ConfigSchema
			valRes.Manifest = m
		}

		out := &ScaffoldExtensionManifestOutput{}
		out.Body.Template = tpl
		out.Body.ManifestJSON = string(rawBytes)
		out.Body.Validation = valRes
		out.Body.Checklist = checklist
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "validate-extension-manifest",
		Method:      http.MethodPost,
		Path:        "/api/v1/extensions/validate-manifest",
		Summary:     "Validate an fdbase-extension.json (fdbase.ext/v1) manifest and extract slots, permissions, and x-secret fields",
		Tags:        []string{"Extensions"},
	}, func(_ context.Context, in *ValidateExtensionManifestInput) (*ValidateExtensionManifestOutput, error) {
		out := &ValidateExtensionManifestOutput{}
		out.Body.Slots = []string{}
		out.Body.Permissions = []string{}
		out.Body.SecretFields = []string{}

		var raw []byte
		if trimmed := strings.TrimSpace(in.Body.ManifestJSON); trimmed != "" {
			raw = []byte(trimmed)
		} else if len(in.Body.Manifest) > 0 {
			b, err := json.Marshal(in.Body.Manifest)
			if err != nil {
				out.Body.Valid = false
				out.Body.Errors = []string{"failed to encode manifest object: " + err.Error()}
				return out, nil
			}
			raw = b
		} else {
			out.Body.Valid = false
			out.Body.Errors = []string{"manifest_json or manifest payload is required"}
			return out, nil
		}

		m, err := extmanifest.ValidateBytes(raw)
		if err != nil {
			out.Body.Valid = false
			out.Body.Errors = []string{err.Error()}
			return out, nil
		}

		rawSlots := m.ContributedSlots()
		slots := make([]string, 0, len(rawSlots))
		for _, sl := range rawSlots {
			slots = append(slots, string(sl))
		}
		rawSecrets := extmanifest.ExtractSecretFields(m.ConfigSchema)
		secretPaths := make([]string, 0, len(rawSecrets))
		for _, sf := range rawSecrets {
			secretPaths = append(secretPaths, sf.Path)
		}
		perms := append([]string(nil), m.Permissions.Scopes...)
		if perms == nil {
			perms = []string{}
		}

		var warnings []string
		if len(m.ConfigSchema) == 0 {
			warnings = append(warnings, "no configSchema declared (zero-config extension)")
		}

		out.Body.Valid = true
		out.Body.Slug = m.Slug
		out.Body.ID = m.ID
		out.Body.Name = firstNonEmptyExtString(m.Name["en"], m.Name["zh-CN"], m.Slug)
		out.Body.Version = m.Version
		out.Body.APIVersion = m.SchemaVersion
		out.Body.Profile = string(m.Runtime.Tier)
		out.Body.Slots = slots
		out.Body.Permissions = perms
		out.Body.SecretFields = secretPaths
		out.Body.ConfigSchema = m.ConfigSchema
		out.Body.Manifest = m
		out.Body.Warnings = warnings
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-extensions-catalog",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/catalog",
		Summary:     "Return unified Plugin & Extension Center catalog (8 builtin modules, 7 official channel plugins with full configSchema, 2 official packs, and live org runtime stats)",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, _ *struct{}) (*ExtensionCatalogOutput, error) {
		out := &ExtensionCatalogOutput{}
		orgID := httpx.CurrentOrgID(ctx)

		items := make([]ExtensionCatalogItem, 0, 24)
		modules := make([]ExtensionCatalogItem, 0, 8)
		channelsOut := make([]ExtensionCatalogItem, 0, 7)
		packsOut := make([]ExtensionCatalogItem, 0, 2)

		// 1. Live Tier-B builtin modules from registry.
		if h.ExtRegistry != nil {
			_ = h.ExtRegistry.CheckAllHealth(ctx)
			for _, snap := range h.ExtRegistry.List() {
				item := snapshotToCatalogItem(snap)
				modules = append(modules, item)
				items = append(items, item)
			}
		}

		// 2. Official Tier-C channel plugins enriched with live per-org configured/connected counts.
		officialChannels := loadOfficialChannelCatalog()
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

		if h.Channels != nil && h.Channels.Store() != nil {
			if chList, err := h.Channels.Store().List(ctx, orgID); err == nil {
				hub := h.Channels.Hub()
				channelsConfigured = len(chList)
				for _, ch := range chList {
					connected := hub != nil && hub.IsConnected(ch.Slug)
					if connected {
						channelsConnected++
					}
					var manifestMeta map[string]any
					if len(ch.ManifestJSON) > 0 {
						_ = json.Unmarshal(ch.ManifestJSON, &manifestMeta)
					}
					provider, _ := manifestMeta["provider"].(string)
					pluginID, _ := manifestMeta["plugin_id"].(string)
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
							break
						}
					}
				}
			}
		}

		for _, cp := range officialChannels {
			m := cp.Manifest
			agg := aggBySlug[m.Slug]
			slots := manifestSlotsStrings(m)
			perms := append([]string(nil), m.Permissions.Scopes...)
			if perms == nil {
				perms = []string{}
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
				Tier:            string(m.Runtime.Tier),
				Driver:          "plugin",
				Transport:       string(m.Runtime.Transport),
				RiskLevel:       "official_api",
				Provider:        cp.Provider,
				CardTier:        cp.CardTier,
				Badge:           cp.Badge,
				Slots:           slots,
				Permissions:     perms,
				SecretFields:    append([]string(nil), cp.SecretFields...),
				ConfigSchema:    m.ConfigSchema,
				Installed:       agg.configured > 0,
				Enabled:         agg.enabled > 0,
				Connected:       agg.connected > 0,
				ConfiguredCount: agg.configured,
				ConnectedCount:  agg.connected,
				Manifest:        m,
			}
			channelsOut = append(channelsOut, item)
			items = append(items, item)
		}

		// 3. Official declarative starter packs.
		for _, pk := range loadOfficialPackCatalog() {
			m := pk.Manifest
			perms := append([]string(nil), m.Permissions.Scopes...)
			if perms == nil {
				perms = []string{}
			}
			item := ExtensionCatalogItem{
				Slug:           m.Slug,
				ID:             m.ID,
				Name:           firstNonEmptyExtString(m.Name["en"], m.Slug),
				NameZH:         firstNonEmptyExtString(m.Name["zh-CN"], m.Name["en"], m.Slug),
				Description:    m.Description["en"],
				DescriptionZH:  firstNonEmptyExtString(m.Description["zh-CN"], m.Description["en"]),
				Version:        m.Version,
				Category:       "pack",
				Tier:           string(m.Runtime.Tier),
				Transport:      string(m.Runtime.Transport),
				InstallKitSlug: pk.InstallKitSlug,
				Highlights:     append([]string(nil), pk.Highlights...),
				Slots:          manifestSlotsStrings(m),
				Permissions:    perms,
				SecretFields:   []string{},
				ConfigSchema:   m.ConfigSchema,
				Installed:      false,
				Enabled:        true,
				Manifest:       m,
			}
			packsOut = append(packsOut, item)
			items = append(items, item)
		}

		// 4. Live Skills / MCP / Apps summaries & catalog entries.
		skillsCount, skillsEnabled := 0, 0
		mcpCount, mcpEnabled := 0, 0
		appsCount := 0
		if h.DevStudio != nil {
			if skList, err := h.DevStudio.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: orgID, Limit: 200}); err == nil {
				skillsCount = len(skList)
				for _, sk := range skList {
					if sk.Enabled {
						skillsEnabled++
					}
					items = append(items, ExtensionCatalogItem{
						Slug:         sk.Slug,
						ID:           sk.ID,
						Name:         firstNonEmptyExtString(sk.Name, sk.Slug),
						NameZH:       firstNonEmptyExtString(sk.Name, sk.Slug),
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
			if mcpList, err := h.DevStudio.ListMCPServers(ctx, devstudio.ListMCPServersFilter{OrgID: orgID, Limit: 200}); err == nil {
				mcpCount = len(mcpList)
				for _, srv := range mcpList {
					if srv.Enabled {
						mcpEnabled++
					}
					items = append(items, ExtensionCatalogItem{
						Slug:         srv.Slug,
						ID:           srv.ID,
						Name:         firstNonEmptyExtString(srv.Name, srv.Slug),
						NameZH:       firstNonEmptyExtString(srv.Name, srv.Slug),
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
			if appList, err := h.DevStudio.ListApps(ctx, devstudio.ListAppsFilter{OrgID: orgID}); err == nil {
				appsCount = len(appList)
			}
		}

		out.Body.Items = items
		out.Body.Modules = modules
		out.Body.Channels = channelsOut
		out.Body.Packs = packsOut
		out.Body.Summary = ExtensionCatalogSummary{
			ModulesCount:       len(modules),
			ChannelsCount:      len(channelsOut),
			ChannelsConfigured: channelsConfigured,
			ChannelsConnected:  channelsConnected,
			SkillsCount:        skillsCount,
			SkillsEnabled:      skillsEnabled,
			MCPServersCount:    mcpCount,
			MCPServersEnabled:  mcpEnabled,
			PacksCount:         len(packsOut),
			AppsCount:          appsCount,
		}
		return out, nil
	})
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
	if perms == nil {
		perms = []string{}
	}
	slots := make([]string, 0, len(snap.Slots))
	for _, sl := range snap.Slots {
		slots = append(slots, string(sl))
	}
	return ExtensionCatalogItem{
		Slug:         snap.Slug,
		ID:           snap.ID,
		Name:         nameEn,
		NameZH:       nameZh,
		Description:  descEn,
		DescriptionZH: descZh,
		Version:      snap.Version,
		Category:     "module",
		Tier:         string(snap.Tier),
		Transport:    transport,
		Slots:        slots,
		Permissions:  perms,
		SecretFields: []string{},
		ConfigSchema: configSchema,
		Installed:    true,
		Enabled:      true,
		Connected:    snap.Health.Healthy,
		Health:       snap.Health,
		Manifest:     m,
	}
}

func manifestSlotsStrings(m *extsdk.Manifest) []string {
	if m == nil {
		return []string{}
	}
	raw := m.ContributedSlots()
	out := make([]string, 0, len(raw))
	for _, sl := range raw {
		out = append(out, string(sl))
	}
	return out
}

func firstNonEmptyExtString(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

type officialChannelSeed struct {
	provider string
	cardTier string
	badge    string
	rawJSON  string
}

type officialPackSeed struct {
	installKitSlug string
	category       string
	highlights     []string
	rawJSON        string
}

var (
	officialCatalogOnce    sync.Once
	officialChannelCatalog []ExtensionCatalogChannelItem
	officialPackCatalog    []ExtensionCatalogPackItem
)

func initOfficialCatalogs() {
	officialCatalogOnce.Do(func() {
		officialChannelCatalog = make([]ExtensionCatalogChannelItem, 0, len(officialChannelManifestSeeds))
		for _, seed := range officialChannelManifestSeeds {
			m, err := extmanifest.ValidateBytes([]byte(seed.rawJSON))
			if err != nil {
				continue
			}
			rawSecrets := extmanifest.ExtractSecretFields(m.ConfigSchema)
			secretPaths := make([]string, 0, len(rawSecrets))
			for _, sf := range rawSecrets {
				secretPaths = append(secretPaths, sf.Path)
			}
			officialChannelCatalog = append(officialChannelCatalog, ExtensionCatalogChannelItem{
				Manifest:     m,
				Provider:     seed.provider,
				CardTier:     seed.cardTier,
				Badge:        seed.badge,
				SecretFields: secretPaths,
			})
		}

		officialPackCatalog = make([]ExtensionCatalogPackItem, 0, len(officialPackManifestSeeds))
		for _, seed := range officialPackManifestSeeds {
			m, err := extmanifest.ValidateBytes([]byte(seed.rawJSON))
			if err != nil {
				continue
			}
			officialPackCatalog = append(officialPackCatalog, ExtensionCatalogPackItem{
				Manifest:       m,
				InstallKitSlug: seed.installKitSlug,
				Category:       seed.category,
				Highlights:     append([]string(nil), seed.highlights...),
			})
		}
	})
}

func loadOfficialChannelCatalog() []ExtensionCatalogChannelItem {
	initOfficialCatalogs()
	out := make([]ExtensionCatalogChannelItem, len(officialChannelCatalog))
	copy(out, officialChannelCatalog)
	return out
}

func loadOfficialPackCatalog() []ExtensionCatalogPackItem {
	initOfficialCatalogs()
	out := make([]ExtensionCatalogPackItem, len(officialPackCatalog))
	copy(out, officialPackCatalog)
	return out
}

// Canonical compiled mirrors of plugins/channel-*/fdbase-extension.json (7 official Tier-C Sidecars)
// so single-binary / systemd / Helm / Docker / OEM deployments serve identical manifests with zero
// runtime dependency on source tree files.
var officialChannelManifestSeeds = []officialChannelSeed{
	{
		provider: "dingtalk",
		cardTier: "native",
		badge:    "ActionCard",
		rawJSON: `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.channel-dingtalk",
  "slug": "channel-dingtalk",
  "version": "1.0.0",
  "name": {
    "en": "DingTalk Channel Plugin",
    "zh-CN": "钉钉官方通道插件"
  },
  "description": {
    "en": "Official out-of-process FDBase Channel Plugin for DingTalk Open Platform with ActionCard interactive approval cards, <=32B callback tokens, and HMAC webhook verification.",
    "zh-CN": "FDBase 官方钉钉独立进程通道插件，对接钉钉开放平台，支持 ActionCard 交互审批卡片、<=32 字节回调 Token 与签名回包校验。"
  },
  "license": "Apache-2.0",
  "runtime": {
    "tier": "sidecar",
    "transport": "reverse_ws",
    "endpoint": "ws://127.0.0.1:8080/api/v1/ext/channels/channel-dingtalk/ws",
    "healthcheck": "/healthz"
  },
  "configSchema": {
    "type": "object",
    "required": ["app_key", "app_secret"],
    "properties": {
      "app_key": {
        "type": "string",
        "title": "DingTalk AppKey / Client ID",
        "description": "Official DingTalk enterprise application Client ID (AppKey)."
      },
      "app_secret": {
        "type": "string",
        "title": "DingTalk AppSecret / Client Secret",
        "description": "Official DingTalk enterprise application Client Secret.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "robot_webhook_url": {
        "type": "string",
        "format": "uri",
        "title": "Custom Robot Webhook URL",
        "description": "Optional DingTalk custom robot webhook URL (https://oapi.dingtalk.com/robot/send)."
      },
      "robot_sign_secret": {
        "type": "string",
        "title": "Robot Signing Secret",
        "description": "Optional SEC... HMAC-SHA256 signing secret for DingTalk robot webhook verification.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "pwa_base_url": {
        "type": "string",
        "format": "uri",
        "title": "FDBase ActionCard Callback Base URL",
        "description": "Base URL for ActionCard button links carrying <=32B callback tokens."
      },
      "dry_run": {
        "type": "boolean",
        "default": false,
        "title": "Dry-Run Mode",
        "description": "When true, renders DingTalk ActionCard payloads without performing outbound HTTP calls."
      }
    }
  },
  "contributes": {
    "channels": [{"driver": "dingtalk", "supportsCards": true, "supportsButtons": true, "maxCallbackTokenBytes": 32, "unofficial": false}]
  },
  "events": {
    "subscribes": ["approval.created", "approval.decided", "conv.message.created"],
    "emits": ["ext.channel-dingtalk.message.received", "ext.channel-dingtalk.card.action"]
  },
  "permissions": {
    "requiredRole": "member",
    "scopes": ["channel:send", "channel:receive", "approval:decide", "conv:write"],
    "egressDomains": ["oapi.dingtalk.com", "api.dingtalk.com"]
  }
}`,
	},
	{
		provider: "discord",
		cardTier: "native",
		badge:    "Embed",
		rawJSON: `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.channel-discord",
  "slug": "channel-discord",
  "version": "1.0.0",
  "name": {
    "en": "Discord Channel Plugin",
    "zh-CN": "Discord 官方通道插件"
  },
  "description": {
    "en": "Official out-of-process FDBase Channel Plugin for Discord Bot API and Interactions Webhooks with Embed + ActionRow Button approval cards, <=32B custom_id callback tokens, and Reverse WebSocket / stdio sidecar transport.",
    "zh-CN": "FDBase 官方 Discord 独立进程通道插件，对接官方 Bot API 与 Interactions Webhook，支持 Embed + ActionRow 交互审批按钮、<=32 字节 custom_id 回调 Token 与 Reverse WebSocket / stdio Sidecar 双向通信。"
  },
  "license": "Apache-2.0",
  "runtime": {
    "tier": "sidecar",
    "transport": "reverse_ws",
    "endpoint": "ws://127.0.0.1:8080/api/v1/ext/channels/channel-discord/ws",
    "healthcheck": "/healthz"
  },
  "configSchema": {
    "type": "object",
    "required": ["bot_token", "public_key"],
    "properties": {
      "bot_token": {
        "type": "string",
        "title": "Discord Bot Token",
        "description": "Official Discord Bot token used for REST v10 channel message delivery.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "public_key": {
        "type": "string",
        "title": "Discord Application Public Key",
        "description": "Ed25519 application public key used to verify X-Signature-Ed25519 headers on Discord Interactions webhooks.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "application_id": {
        "type": "string",
        "title": "Discord Application ID",
        "description": "Optional Discord Application snowflake ID for interaction follow-up endpoints."
      },
      "webhook_url": {
        "type": "string",
        "format": "uri",
        "title": "Discord Incoming Webhook URL",
        "description": "Optional Discord channel webhook URL for outbound Embed + Component delivery."
      },
      "api_base_url": {
        "type": "string",
        "format": "uri",
        "default": "https://discord.com/api/v10",
        "title": "Discord REST API Base URL",
        "description": "Official Discord REST API v10 base endpoint."
      },
      "default_channel_id": {
        "type": "string",
        "title": "Default Channel ID",
        "description": "Fallback Discord text channel snowflake ID when thread_key is omitted."
      },
      "pwa_base_url": {
        "type": "string",
        "format": "uri",
        "title": "FDBase Mobile PWA Base URL",
        "description": "Base URL used for fallback approval link buttons in Discord cards."
      },
      "dry_run": {
        "type": "boolean",
        "default": false,
        "title": "Dry-Run Mode",
        "description": "When true, renders Discord Embed + ActionRow payloads and returns deterministic receipts without calling Discord API."
      }
    }
  },
  "contributes": {
    "channels": [{"driver": "discord", "supportsCards": true, "supportsButtons": true, "maxCallbackTokenBytes": 32, "unofficial": false}]
  },
  "events": {
    "subscribes": ["approval.created", "approval.decided", "conv.message.created"],
    "emits": ["ext.channel-discord.message.received", "ext.channel-discord.card.action"]
  },
  "permissions": {
    "requiredRole": "member",
    "scopes": ["channel:send", "channel:receive", "approval:decide", "conv:write"],
    "egressDomains": ["discord.com", "gateway.discord.gg", "cdn.discordapp.com"]
  }
}`,
	},
	{
		provider: "slack",
		cardTier: "native",
		badge:    "Block Kit",
		rawJSON: `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.channel-slack",
  "slug": "channel-slack",
  "version": "1.0.0",
  "name": {
    "en": "Slack Channel Plugin",
    "zh-CN": "Slack 官方通道插件"
  },
  "description": {
    "en": "Official out-of-process FDBase Channel Plugin for Slack workspaces with Block Kit interactive approval cards, <=32B callback tokens, and Reverse WebSocket / stdio sidecar transport.",
    "zh-CN": "FDBase 官方 Slack 独立进程通道插件，支持 Block Kit 交互审批卡片、<=32 字节回调 Token 与 Reverse WebSocket / stdio Sidecar 双向通信。"
  },
  "license": "Apache-2.0",
  "runtime": {
    "tier": "sidecar",
    "transport": "reverse_ws",
    "endpoint": "ws://127.0.0.1:8080/api/v1/ext/channels/channel-slack/ws",
    "healthcheck": "/healthz"
  },
  "configSchema": {
    "type": "object",
    "required": ["bot_token", "signing_secret"],
    "properties": {
      "bot_token": {
        "type": "string",
        "title": "Slack Bot User OAuth Token",
        "description": "Slack Bot token (xoxb-...) used for chat.postMessage and chat.update.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "signing_secret": {
        "type": "string",
        "title": "Slack Signing Secret",
        "description": "HMAC-SHA256 signing secret for verifying Slack Events API and Block Actions webhooks.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "app_token": {
        "type": "string",
        "title": "Slack App-Level Token (Socket Mode)",
        "description": "Optional xapp-... token for Socket Mode without public inbound URL.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "webhook_url": {
        "type": "string",
        "format": "uri",
        "title": "Incoming Webhook URL",
        "description": "Optional Slack Incoming Webhook URL for simple outbound notifications."
      },
      "default_channel": {
        "type": "string",
        "title": "Default Channel ID",
        "description": "Fallback Slack channel ID (e.g. C01234567) when thread_key is omitted."
      },
      "pwa_base_url": {
        "type": "string",
        "format": "uri",
        "title": "FDBase Mobile PWA Base URL",
        "description": "Base URL used for fallback approval links in card footers."
      },
      "dry_run": {
        "type": "boolean",
        "default": false,
        "title": "Dry-Run Mode",
        "description": "When true, renders Slack Block Kit cards and returns synthetic receipts without calling external APIs."
      }
    }
  },
  "contributes": {
    "channels": [{"driver": "slack", "supportsCards": true, "supportsButtons": true, "maxCallbackTokenBytes": 32, "unofficial": false}]
  },
  "events": {
    "subscribes": ["approval.created", "approval.decided", "conv.message.created"],
    "emits": ["ext.channel-slack.message.received", "ext.channel-slack.card.action"]
  },
  "permissions": {
    "requiredRole": "member",
    "scopes": ["channel:send", "channel:receive", "approval:decide", "conv:write"],
    "egressDomains": ["slack.com", "hooks.slack.com", "files.slack.com"]
  }
}`,
	},
	{
		provider: "teams",
		cardTier: "native",
		badge:    "Adaptive 1.5",
		rawJSON: `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.channel-teams",
  "slug": "channel-teams",
  "version": "1.0.0",
  "name": {
    "en": "Microsoft Teams Channel Plugin",
    "zh-CN": "Microsoft Teams 官方通道插件"
  },
  "description": {
    "en": "Official out-of-process FDBase Channel Plugin for Microsoft Teams Bot Framework with Adaptive Cards 1.5 interactive approvals, <=32B Action.Submit callback tokens, and Reverse WebSocket / stdio sidecar transport.",
    "zh-CN": "FDBase 官方 Microsoft Teams 独立进程通道插件，基于官方 Bot Framework 与 Adaptive Cards 1.5 交互审批卡片，支持 <=32 字节 Action.Submit 回调 Token 与 Reverse WebSocket / stdio Sidecar 双向通信。"
  },
  "license": "Apache-2.0",
  "runtime": {
    "tier": "sidecar",
    "transport": "reverse_ws",
    "endpoint": "ws://127.0.0.1:8080/api/v1/ext/channels/channel-teams/ws",
    "healthcheck": "/healthz"
  },
  "configSchema": {
    "type": "object",
    "required": ["app_id", "app_password", "tenant_id"],
    "properties": {
      "app_id": {
        "type": "string",
        "title": "Microsoft App ID",
        "description": "Azure Bot / Microsoft Entra Application (client) ID."
      },
      "app_password": {
        "type": "string",
        "title": "Microsoft App Password",
        "description": "Azure Bot client secret used to authenticate Bot Framework activities.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "tenant_id": {
        "type": "string",
        "title": "Microsoft Entra Tenant ID",
        "description": "Microsoft 365 / Entra ID directory tenant identifier for single-tenant Teams bots."
      },
      "webhook_url": {
        "type": "string",
        "format": "uri",
        "title": "Teams Workflows / Incoming Webhook URL",
        "description": "Optional Microsoft Teams Power Automate Workflows or Incoming Webhook URL for outbound Adaptive Cards."
      },
      "service_url": {
        "type": "string",
        "format": "uri",
        "default": "https://smba.trafficmanager.net/teams",
        "title": "Bot Framework Service URL",
        "description": "Official Microsoft Teams Bot Framework serviceUrl used for proactive conversation activity delivery."
      },
      "default_conversation_id": {
        "type": "string",
        "title": "Default Conversation ID",
        "description": "Fallback Microsoft Teams conversation ID when thread_key is omitted."
      },
      "pwa_base_url": {
        "type": "string",
        "format": "uri",
        "title": "FDBase Mobile PWA Base URL",
        "description": "Base URL used for Action.OpenUrl fallback links in Adaptive Cards."
      },
      "dry_run": {
        "type": "boolean",
        "default": false,
        "title": "Dry-Run Mode",
        "description": "When true, renders Teams Adaptive Card 1.5 payloads without calling Bot Framework or Webhook APIs."
      }
    }
  },
  "contributes": {
    "channels": [{"driver": "teams", "supportsCards": true, "supportsButtons": true, "maxCallbackTokenBytes": 32, "unofficial": false}]
  },
  "events": {
    "subscribes": ["approval.created", "approval.decided", "conv.message.created"],
    "emits": ["ext.channel-teams.message.received", "ext.channel-teams.card.action"]
  },
  "permissions": {
    "requiredRole": "member",
    "scopes": ["channel:send", "channel:receive", "approval:decide", "conv:write"],
    "egressDomains": ["login.microsoftonline.com", "smba.trafficmanager.net", "api.botframework.com"]
  }
}`,
	},
	{
		provider: "telegram",
		cardTier: "inline",
		badge:    "InlineBtn",
		rawJSON: `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.channel-telegram",
  "slug": "channel-telegram",
  "version": "1.0.0",
  "name": {
    "en": "Telegram Channel Plugin",
    "zh-CN": "Telegram 官方通道插件"
  },
  "description": {
    "en": "Official out-of-process FDBase Channel Plugin for Telegram Bot API supporting InlineKeyboard approval buttons with strict <=32B callback_data tokens and bidirectional webhook/long-polling parsing.",
    "zh-CN": "FDBase 官方 Telegram 独立进程通道插件，基于官方 Bot API 支持 InlineKeyboard 交互审批按钮、严格 <=32 字节 callback_data 约束与双向消息解析。"
  },
  "license": "Apache-2.0",
  "runtime": {
    "tier": "sidecar",
    "transport": "reverse_ws",
    "endpoint": "ws://127.0.0.1:8080/api/v1/ext/channels/channel-telegram/ws",
    "healthcheck": "/healthz"
  },
  "configSchema": {
    "type": "object",
    "required": ["bot_token"],
    "properties": {
      "bot_token": {
        "type": "string",
        "title": "Telegram Bot Token",
        "description": "Bot token issued by @BotFather for api.telegram.org requests.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "webhook_secret_token": {
        "type": "string",
        "title": "Telegram Webhook Secret Token",
        "description": "Optional X-Telegram-Bot-Api-Secret-Token value used to verify inbound webhook updates.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "api_base_url": {
        "type": "string",
        "format": "uri",
        "default": "https://api.telegram.org",
        "title": "Telegram Bot API Base URL",
        "description": "Official Telegram Bot API endpoint or self-hosted Local Bot API server."
      },
      "default_chat_id": {
        "type": "string",
        "title": "Default Chat ID",
        "description": "Fallback Telegram chat_id when thread_key is omitted."
      },
      "parse_mode": {
        "type": "string",
        "enum": ["Markdown", "HTML"],
        "default": "Markdown",
        "title": "Message Parse Mode"
      },
      "dry_run": {
        "type": "boolean",
        "default": false,
        "title": "Dry-Run Mode",
        "description": "When true, renders InlineKeyboard payloads and returns deterministic receipts without calling Telegram API."
      }
    }
  },
  "contributes": {
    "channels": [{"driver": "telegram", "supportsCards": false, "supportsButtons": true, "maxCallbackTokenBytes": 32, "unofficial": false}]
  },
  "events": {
    "subscribes": ["approval.created", "approval.decided", "conv.message.created"],
    "emits": ["ext.channel-telegram.message.received", "ext.channel-telegram.card.action"]
  },
  "permissions": {
    "requiredRole": "member",
    "scopes": ["channel:send", "channel:receive", "approval:decide", "conv:write"],
    "egressDomains": ["api.telegram.org"]
  }
}`,
	},
	{
		provider: "wechat_clawbot",
		cardTier: "degraded",
		badge:    "1v1 ClawBot",
		rawJSON: `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.channel-wechat-clawbot",
  "slug": "channel-wechat-clawbot",
  "version": "1.0.0",
  "name": {
    "en": "WeChat ClawBot Official 1v1 Channel Plugin",
    "zh-CN": "微信 ClawBot 官方 1v1 合规通道插件"
  },
  "description": {
    "en": "Official compliant out-of-process FDBase Channel Plugin for WeChat ClawBot 1v1 messaging. Uses official ClawBot bot APIs only (zero reverse-engineering or unofficial hooks), with 3-tier card degradation (/批准 /驳回 reply commands + HMAC-signed mobile PWA approval links) and <=32B callback tokens.",
    "zh-CN": "FDBase 官方合规微信 ClawBot 1v1 独立进程通道插件。仅对接官方 ClawBot 机器人接口（零逆向、零非官方 Hook），支持三级卡片优雅降级（/批准 /驳回 文本口令 + HMAC 签名移动端 PWA 审批直链）及 <=32 字节回调 Token 守卫。"
  },
  "license": "Apache-2.0",
  "runtime": {
    "tier": "sidecar",
    "transport": "reverse_ws",
    "endpoint": "ws://127.0.0.1:8080/api/v1/ext/channels/channel-wechat-clawbot/ws",
    "healthcheck": "/healthz"
  },
  "configSchema": {
    "type": "object",
    "required": ["clawbot_app_id", "clawbot_api_token", "pwa_sign_secret"],
    "properties": {
      "clawbot_app_id": {
        "type": "string",
        "title": "Official ClawBot App ID",
        "description": "Authorized WeChat ClawBot 1v1 application identifier."
      },
      "clawbot_api_token": {
        "type": "string",
        "title": "ClawBot API Access Token",
        "description": "Official ClawBot API bearer credential for 1v1 outbound delivery.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "webhook_signing_secret": {
        "type": "string",
        "title": "Webhook HMAC Signing Secret",
        "description": "Shared secret used to authenticate official ClawBot inbound event callbacks.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "pwa_sign_secret": {
        "type": "string",
        "title": "Mobile PWA Link HMAC Secret",
        "description": "Secret key used to sign time-limited Mobile PWA approval direct links in 1v1 fallback cards.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "pwa_base_url": {
        "type": "string",
        "format": "uri",
        "default": "https://fdbase.local",
        "title": "FDBase Mobile PWA Base URL",
        "description": "Public or LAN URL of the FDBase Mobile PWA approval screen."
      },
      "api_endpoint": {
        "type": "string",
        "format": "uri",
        "title": "Official ClawBot API Endpoint",
        "description": "Official WeChat ClawBot 1v1 message dispatch endpoint."
      },
      "dry_run": {
        "type": "boolean",
        "default": false,
        "title": "Dry-Run Mode",
        "description": "When true, renders 1v1 degraded approval messages without external HTTP dispatch."
      }
    }
  },
  "contributes": {
    "channels": [{"driver": "wechat_clawbot", "supportsCards": true, "supportsButtons": false, "maxCallbackTokenBytes": 32, "unofficial": false}]
  },
  "events": {
    "subscribes": ["approval.created", "approval.decided", "conv.message.created"],
    "emits": ["ext.channel-wechat-clawbot.message.received", "ext.channel-wechat-clawbot.card.action"]
  },
  "permissions": {
    "requiredRole": "member",
    "scopes": ["channel:send", "channel:receive", "approval:decide", "conv:write"],
    "egressDomains": ["api.weixin.qq.com", "qyapi.weixin.qq.com"]
  }
}`,
	},
	{
		provider: "whatsapp_cloud",
		cardTier: "inline",
		badge:    "Cloud API",
		rawJSON: `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.channel-whatsapp-cloud",
  "slug": "channel-whatsapp-cloud",
  "version": "1.0.0",
  "name": {
    "en": "WhatsApp Business Cloud Channel Plugin",
    "zh-CN": "WhatsApp Business Cloud 官方通道插件"
  },
  "description": {
    "en": "Official compliant out-of-process FDBase Channel Plugin for the Meta WhatsApp Business Cloud API. Uses official Graph API endpoints only (zero unofficial or reverse-engineered libraries), with Interactive Reply Buttons carrying <=32B callback tokens.",
    "zh-CN": "FDBase 官方合规 WhatsApp Business Cloud 独立进程通道插件。仅对接 Meta 官方 Graph API（零非官方逆向库），支持 Interactive Reply Buttons 交互审批按钮与严格 <=32 字节回调 Token 守卫。"
  },
  "license": "Apache-2.0",
  "runtime": {
    "tier": "sidecar",
    "transport": "reverse_ws",
    "endpoint": "ws://127.0.0.1:8080/api/v1/ext/channels/channel-whatsapp-cloud/ws",
    "healthcheck": "/healthz"
  },
  "configSchema": {
    "type": "object",
    "required": ["access_token", "app_secret", "verify_token", "phone_number_id"],
    "properties": {
      "access_token": {
        "type": "string",
        "title": "Meta Graph API Access Token",
        "description": "Permanent System User bearer token authorized for whatsapp_business_messaging.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "app_secret": {
        "type": "string",
        "title": "Meta App Secret",
        "description": "App secret used to verify X-Hub-Signature-256 HMAC signatures on incoming WhatsApp Cloud webhooks.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "verify_token": {
        "type": "string",
        "title": "Webhook Verify Token",
        "description": "Shared secret used to complete Meta webhook hub.verify_token subscription challenges.",
        "format": "password",
        "writeOnly": true,
        "x-secret": true
      },
      "phone_number_id": {
        "type": "string",
        "title": "WhatsApp Phone Number ID",
        "description": "Official Meta WhatsApp Business Cloud Phone Number ID used in /{phone_number_id}/messages."
      },
      "api_base_url": {
        "type": "string",
        "format": "uri",
        "default": "https://graph.facebook.com/v21.0",
        "title": "Meta Graph API Base URL",
        "description": "Official Meta WhatsApp Business Cloud Graph API endpoint."
      },
      "default_recipient": {
        "type": "string",
        "title": "Default Recipient (E.164)",
        "description": "Fallback WhatsApp recipient phone number in E.164 digits when thread_key is omitted."
      },
      "pwa_base_url": {
        "type": "string",
        "format": "uri",
        "title": "FDBase Mobile PWA Base URL",
        "description": "Base URL appended in card footers for mobile approval fallback."
      },
      "dry_run": {
        "type": "boolean",
        "default": false,
        "title": "Dry-Run Mode",
        "description": "When true, renders WhatsApp Interactive Reply Button payloads without calling Meta Graph API."
      }
    }
  },
  "contributes": {
    "channels": [{"driver": "whatsapp_cloud", "supportsCards": true, "supportsButtons": true, "maxCallbackTokenBytes": 32, "unofficial": false}]
  },
  "events": {
    "subscribes": ["approval.created", "approval.decided", "conv.message.created"],
    "emits": ["ext.channel-whatsapp-cloud.message.received", "ext.channel-whatsapp-cloud.card.action"]
  },
  "permissions": {
    "requiredRole": "member",
    "scopes": ["channel:send", "channel:receive", "approval:decide", "conv:write"],
    "egressDomains": ["graph.facebook.com"]
  }
}`,
	},
}

var officialPackManifestSeeds = []officialPackSeed{
	{
		installKitSlug: "trade-quote-starter",
		category:       "foreign_trade",
		highlights:     []string{"Incoterms 2020", "HS Code", "Proforma Invoice", "HITL Margin Gate"},
		rawJSON: `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.pack-trade-quote-starter",
  "slug": "trade-quote-starter",
  "version": "1.0.0",
  "name": {
    "en": "Trade Quote & Export Docs Starter Pack",
    "zh-CN": "外贸全链路报价与单证套件"
  },
  "description": {
    "en": "Pure-declarative SQPKG industry starter pack for export quotation, Incoterms 2020 margin guardrails, HS tariff lookup, Proforma Invoice generation, and HITL discount approval.",
    "zh-CN": "纯声明式外贸行业 SQPKG 样板套件，涵盖询盘建档、Incoterms 2020 报价毛利测算、HS 编码台账、形式发票 (PI) 导出与低毛利 HITL 人工审批工作台。"
  },
  "license": "Apache-2.0",
  "runtime": {"tier": "declarative", "transport": "none"},
  "configSchema": {
    "type": "object",
    "properties": {
      "default_incoterm": {"type": "string", "enum": ["EXW", "FOB", "CFR", "CIF", "DDP"], "default": "FOB", "title": "Default Incoterm (2020)"},
      "base_currency": {"type": "string", "default": "USD", "title": "Base Quotation Currency"},
      "min_margin_pct": {"type": "number", "default": 15, "minimum": 0, "maximum": 100, "title": "Minimum Gross Margin (%) Before HITL Approval"},
      "quote_validity_days": {"type": "integer", "default": 14, "minimum": 1, "title": "Default Quote Validity (Days)"}
    }
  },
  "contributes": {
    "tools": [{"protocol": "skill_md", "skillFile": "./SKILL.md", "defaultRiskLevel": "L1"}],
    "ui": {
      "blocks": [{"id": "trade-quote-cockpit", "kind": "tone_blocks_ir", "entry": "./tone-blocks.json"}],
      "actions": [{"id": "export-proforma-invoice", "target": "fdb://*/base/record/trade_quotes/*", "label": {"en": "Export Proforma Invoice (PDF)", "zh-CN": "导出形式发票 (PI)"}, "icon": "file-text"}]
    }
  },
  "events": {
    "subscribes": ["base.record.upserted", "approval.decided"],
    "emits": ["ext.trade-quote-starter.quote.prepared"]
  },
  "permissions": {
    "requiredRole": "member",
    "scopes": ["space:read", "table:read", "table:write", "approval:create"]
  }
}`,
	},
	{
		installKitSlug: "sales-crm-starter",
		category:       "sales_crm",
		highlights:     []string{"Lead Intake", "Kanban Pipeline", "AI BANT Scoring", "Discount HITL"},
		rawJSON: `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.pack-sales-crm-starter",
  "slug": "sales-crm-starter",
  "version": "1.0.0",
  "name": {
    "en": "SMB Sales Leads & Pipeline CRM Starter Pack",
    "zh-CN": "SMB 销售线索与商机漏斗套件"
  },
  "description": {
    "en": "Pure-declarative SQPKG starter pack for SMB sales teams featuring lead intake, Kanban deal pipeline, SVG funnel analytics, AI deal qualification, and HITL special-discount approval.",
    "zh-CN": "纯声明式 SMB 销售线索与商机漏斗 SQPKG 套件，内置线索录入、多维表看板漏斗、SVG 转化分析、AI 商机评分与特价折扣 HITL 审批流程。"
  },
  "license": "Apache-2.0",
  "runtime": {"tier": "declarative", "transport": "none"},
  "configSchema": {
    "type": "object",
    "properties": {
      "default_currency": {"type": "string", "default": "USD", "title": "Default Pipeline Currency"},
      "stale_lead_days": {"type": "integer", "default": 7, "minimum": 1, "title": "Stale Lead Follow-Up Reminder (Days)"},
      "discount_hitl_threshold_pct": {"type": "number", "default": 12, "minimum": 0, "maximum": 100, "title": "Discount Threshold (%) Requiring Manager HITL Approval"},
      "qualification_framework": {"type": "string", "enum": ["BANT", "MEDDPICC", "SPICED"], "default": "BANT", "title": "Lead Qualification Framework"}
    }
  },
  "contributes": {
    "tools": [{"protocol": "skill_md", "skillFile": "./SKILL.md", "defaultRiskLevel": "L1"}],
    "ui": {
      "blocks": [{"id": "sales-pipeline-workbench", "kind": "tone_blocks_ir", "entry": "./tone-blocks.json"}],
      "actions": [{"id": "qualify-opportunity", "target": "fdb://*/base/record/sales_opportunities/*", "label": {"en": "AI Qualify Opportunity", "zh-CN": "AI 商机评分与跟进建议"}, "icon": "sparkles"}]
    }
  },
  "events": {
    "subscribes": ["base.record.upserted", "conv.message.created"],
    "emits": ["ext.sales-crm-starter.deal.qualified"]
  },
  "permissions": {
    "requiredRole": "member",
    "scopes": ["space:read", "table:read", "table:write", "approval:create"]
  }
}`,
	},
}
