package extensions

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/config"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
)

const (
	federatedOpenAPIVersion        = "3.1.0"
	maxPluginOpenAPISpecBytes      = 2 << 20
	maxFederatedPathsPerPlugin     = 256
	defaultPluginOpenAPIFetchLimit = 2 * time.Second
)

var (
	reFederatedPluginSlug = regexp.MustCompile(`^[a-z][a-z0-9-]{0,46}[a-z0-9]$|^[a-z]$`)
	allowedOpenAPIMethods = map[string]bool{
		"get":     true,
		"post":    true,
		"put":     true,
		"patch":   true,
		"delete":  true,
		"head":    true,
		"options": true,
	}
)

// FederatedPluginSummary describes one external plugin discovered in the federated OpenAPI 3.1 document.
type FederatedPluginSummary struct {
	Slug       string   `json:"slug"`
	Version    string   `json:"version,omitempty"`
	Title      string   `json:"title,omitempty"`
	BasePath   string   `json:"base_path"`
	AssetsPath string   `json:"assets_path,omitempty"`
	SpecSource string   `json:"spec_source"` // inline | live | synthesized
	PathCount  int      `json:"path_count"`
	Methods    []string `json:"methods,omitempty"`
}

// FederatedOpenAPIDocument is an OpenAPI 3.1.0 document aggregating external plugin routes
// mounted under /api/v1/ext/routes/<slug>/* for Mobile, CLI, and SDK discovery.
type FederatedOpenAPIDocument struct {
	OpenAPI    string                     `json:"openapi"`
	Info       map[string]any             `json:"info"`
	Paths      map[string]map[string]any  `json:"paths"`
	Components map[string]any             `json:"components"`
	Plugins    []FederatedPluginSummary   `json:"x-fdbase-plugins"`
}

// FederatedOpenAPIOptions configures BuildFederatedOpenAPI.
type FederatedOpenAPIOptions struct {
	WireHub        *extwire.Hub
	ExtRegistry    *registry.Registry
	Container      *extruntime.Container
	FilterSlug     string
	IncludeLive    bool
	ExtraSpecs     map[string]json.RawMessage
	LiveFetchLimit time.Duration
}

type federatedOpenAPIInput struct {
	Slug string `query:"slug" required:"false" doc:"Optional plugin slug to filter federated OpenAPI paths"`
	Live bool   `query:"live" required:"false" doc:"When true, also probe connected plugins declaring openapi_path over ext/wire http.invoke"`
}

type federatedOpenAPIOutput struct {
	Body FederatedOpenAPIDocument
}

func (h *Handler) registerFederatedOpenAPIRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-federated-extensions-openapi",
		Method:      http.MethodGet,
		Path:        "/api/v1/extensions/openapi.json",
		Summary:     "Federated OpenAPI 3.1 route discovery across registered out-of-process plugins mounted under /api/v1/ext/routes/<slug>/*",
		Tags:        []string{"Extensions"},
	}, func(ctx context.Context, in *federatedOpenAPIInput) (*federatedOpenAPIOutput, error) {
		doc := BuildFederatedOpenAPI(ctx, FederatedOpenAPIOptions{
			WireHub:     h.WireHub,
			ExtRegistry: h.ExtRegistry,
			Container:   h.Container,
			FilterSlug:  strings.TrimSpace(in.Slug),
			IncludeLive: in.Live,
		})
		return &federatedOpenAPIOutput{Body: doc}, nil
	})
}

// BuildFederatedOpenAPI aggregates OpenAPI 3.1.0 path summaries and namespaced schemas for all
// active out-of-process plugins exposing /api/v1/ext/routes/<slug>/*.
// All external plugin paths are strictly namespaced under /api/v1/ext/routes/<slug>/*,
// path traversal and external $ref URLs are stripped, and output ordering is deterministic.
func BuildFederatedOpenAPI(ctx context.Context, opts FederatedOpenAPIOptions) FederatedOpenAPIDocument {
	doc := FederatedOpenAPIDocument{
		OpenAPI: federatedOpenAPIVersion,
		Info: map[string]any{
			"title":       "FDBase Federated Extensions API",
			"version":     config.Version,
			"description": "Auto-discovered OpenAPI 3.1 route catalog for active external plugins mounted under /api/v1/ext/routes/<slug>/*.",
		},
		Paths: map[string]map[string]any{},
		Components: map[string]any{
			"securitySchemes": map[string]any{
				"bearerAuth": map[string]any{
					"type":         "http",
					"scheme":       "bearer",
					"bearerFormat": "FDBase API Token (fdb_...)",
				},
				"cookieAuth": map[string]any{
					"type": "apiKey",
					"in":   "cookie",
					"name": coreauth.SessionCookieName,
				},
			},
			"schemas": map[string]any{},
		},
		Plugins: []FederatedPluginSummary{},
	}

	filterSlug := strings.TrimSpace(opts.FilterSlug)
	if filterSlug != "" && !isValidFederatedSlug(filterSlug) {
		return doc
	}

	candidates := make(map[string]*federatedPluginCandidate)
	getOrCreate := func(slug string) *federatedPluginCandidate {
		c, ok := candidates[slug]
		if !ok {
			c = &federatedPluginCandidate{slug: slug}
			candidates[slug] = c
		}
		return c
	}

	// 1. Discover mounted routes directly from Cordis DynamicRouter (/api/v1/ext/routes/<slug> & /apps/<slug>).
	if opts.Container != nil && opts.Container.Router() != nil {
		for _, pref := range opts.Container.Router().MountedPrefixes() {
			if strings.HasPrefix(pref, "/api/v1/ext/routes/") {
				rest := strings.TrimPrefix(pref, "/api/v1/ext/routes/")
				slug := rest
				if idx := strings.IndexByte(slug, '/'); idx >= 0 {
					slug = slug[:idx]
				}
				if isValidFederatedSlug(slug) {
					getOrCreate(slug).hasHTTP = true
				}
			} else if strings.HasPrefix(pref, "/apps/") {
				rest := strings.TrimPrefix(pref, "/apps/")
				slug := rest
				if idx := strings.IndexByte(slug, '/'); idx >= 0 {
					slug = slug[:idx]
				}
				if isValidFederatedSlug(slug) {
					getOrCreate(slug).hasAssets = true
				}
			}
		}
	}

	// 2. Discover connected ext/wire v2 peers and inline/declared OpenAPI metadata.
	if opts.WireHub != nil {
		for _, slug := range opts.WireHub.ConnectedSlugs() {
			if !isValidFederatedSlug(slug) {
				continue
			}
			reg, ok := opts.WireHub.PeerRegistration(slug)
			if !ok {
				continue
			}
			hasHTTP := hasWireHTTPCap(&reg)
			if !hasHTTP && !candidates[slug].hasHTTPOrNil() {
				continue
			}
			c := getOrCreate(slug)
			c.hasHTTP = true
			c.wirePeer = true
			if reg.Version != "" {
				c.version = reg.Version
			}
			if reg.Manifest != nil {
				if reg.Manifest.Version != "" {
					c.version = reg.Manifest.Version
				}
				if title := strings.TrimSpace(reg.Manifest.Name["en"]); title != "" {
					c.title = title
				}
				for _, slot := range reg.Manifest.UISlots {
					entry := strings.TrimSpace(slot.Entry)
					if entry == "/apps/"+slug || strings.HasPrefix(entry, "/apps/"+slug+"/") {
						c.hasAssets = true
						break
					}
				}
			}
			if len(reg.Metadata) > 0 {
				if rawInline := strings.TrimSpace(reg.Metadata["openapi_json"]); rawInline != "" && len(rawInline) <= maxPluginOpenAPISpecBytes {
					c.inlineSpec = json.RawMessage(rawInline)
				}
				if p := strings.TrimSpace(reg.Metadata["openapi_path"]); p != "" {
					c.openapiPath = p
				}
			}
		}
	}

	// 3. Enrich version/title from ExtRegistry for registered external plugins.
	if opts.ExtRegistry != nil {
		for _, snap := range opts.ExtRegistry.List() {
			if !snap.External || !isValidFederatedSlug(snap.Slug) {
				continue
			}
			c, exists := candidates[snap.Slug]
			if !exists {
				continue
			}
			if c.version == "" {
				c.version = snap.Version
			}
			if c.title == "" && snap.Manifest != nil {
				if title := strings.TrimSpace(snap.Manifest.Name["en"]); title != "" {
					c.title = title
				}
			}
		}
	}

	// 4. Apply explicit ExtraSpecs supplied by callers or tests.
	for slug, raw := range opts.ExtraSpecs {
		if !isValidFederatedSlug(slug) || len(raw) == 0 || len(raw) > maxPluginOpenAPISpecBytes {
			continue
		}
		c := getOrCreate(slug)
		c.hasHTTP = true
		c.inlineSpec = raw
	}

	slugs := make([]string, 0, len(candidates))
	for slug, c := range candidates {
		if !c.hasHTTP {
			continue
		}
		if filterSlug != "" && slug != filterSlug {
			continue
		}
		slugs = append(slugs, slug)
	}
	sort.Strings(slugs)

	schemas := doc.Components["schemas"].(map[string]any)
	fetchLimit := opts.LiveFetchLimit
	if fetchLimit <= 0 {
		fetchLimit = defaultPluginOpenAPIFetchLimit
	}

	for _, slug := range slugs {
		c := candidates[slug]
		basePath := "/api/v1/ext/routes/" + slug
		summary := FederatedPluginSummary{
			Slug:     slug,
			Version:  c.version,
			Title:    c.title,
			BasePath: basePath,
		}
		if c.hasAssets {
			summary.AssetsPath = "/apps/" + slug + "/"
		}

		rawSpec := c.inlineSpec
		source := "inline"
		if len(rawSpec) == 0 && opts.WireHub != nil && c.wirePeer && (opts.IncludeLive || c.openapiPath != "") {
			probePath := c.openapiPath
			if probePath == "" {
				probePath = "/openapi.json"
			}
			if fetched, ok := fetchLivePluginOpenAPI(ctx, opts.WireHub, slug, probePath, fetchLimit); ok {
				rawSpec = fetched
				source = "live"
			}
		}

		if len(rawSpec) > 0 {
			pathCount, methods, merged := mergePluginOpenAPISpec(slug, basePath, rawSpec, doc.Paths, schemas)
			if merged {
				summary.SpecSource = source
				summary.PathCount = pathCount
				summary.Methods = methods
				doc.Plugins = append(doc.Plugins, summary)
				continue
			}
		}

		// Fallback: synthesize a clean discovery summary path for the mounted external plugin prefix.
		wildcardPath := basePath + "/{path}"
		title := c.title
		if title == "" {
			title = slug
		}
		doc.Paths[wildcardPath] = map[string]any{
			"x-fdbase-plugin": slug,
			"get": map[string]any{
				"operationId":     slug + "__proxy_get",
				"summary":         fmt.Sprintf("Invoke %s plugin HTTP route", title),
				"tags":            []string{"plugin:" + slug},
				"x-fdbase-plugin": slug,
				"security":        defaultFederatedSecurity(),
				"parameters": []map[string]any{
					{
						"name":     "path",
						"in":       "path",
						"required": true,
						"schema":   map[string]any{"type": "string"},
					},
				},
				"responses": map[string]any{
					"200": map[string]any{"description": "Plugin HTTP response"},
				},
			},
		}
		summary.SpecSource = "synthesized"
		summary.PathCount = 1
		summary.Methods = []string{"GET"}
		doc.Plugins = append(doc.Plugins, summary)
	}

	return doc
}

type federatedPluginCandidate struct {
	slug        string
	version     string
	title       string
	hasHTTP     bool
	hasAssets   bool
	inlineSpec  json.RawMessage
	openapiPath string
	wirePeer    bool
}

func (c *federatedPluginCandidate) hasHTTPOrNil() bool {
	return c != nil && c.hasHTTP
}

func isValidFederatedSlug(slug string) bool {
	return slug != "" && !strings.Contains(slug, "--") && reFederatedPluginSlug.MatchString(slug)
}

func hasWireHTTPCap(reg *extwire.RegisterParams) bool {
	if reg == nil {
		return false
	}
	check := func(v string) bool {
		switch strings.ToLower(strings.TrimSpace(v)) {
		case extwire.MethodHTTPInvoke, "http.route", "http":
			return true
		default:
			return false
		}
	}
	for _, c := range reg.Capabilities {
		if check(c) {
			return true
		}
	}
	if reg.Manifest != nil {
		for _, p := range reg.Manifest.Provides {
			if check(p) {
				return true
			}
		}
	}
	return false
}

func fetchLivePluginOpenAPI(ctx context.Context, hub *extwire.Hub, slug, probePath string, timeout time.Duration) (json.RawMessage, bool) {
	if hub == nil || !strings.HasPrefix(probePath, "/") || strings.Contains(probePath, "..") {
		return nil, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	pCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	res, err := hub.InvokeHTTP(pCtx, slug, extwire.HTTPInvokeParams{
		Method: http.MethodGet,
		Path:   probePath,
		Headers: map[string]string{
			"Accept": "application/json",
		},
	})
	if err != nil || res == nil || res.StatusCode != http.StatusOK {
		return nil, false
	}
	var raw []byte
	if len(res.Body) > 0 && string(res.Body) != "null" {
		raw = res.Body
	} else if res.BodyText != "" {
		raw = []byte(res.BodyText)
	}
	if len(raw) == 0 || len(raw) > maxPluginOpenAPISpecBytes || !json.Valid(raw) {
		return nil, false
	}
	return json.RawMessage(raw), true
}

func defaultFederatedSecurity() []map[string][]string {
	return []map[string][]string{
		{"bearerAuth": {}},
		{"cookieAuth": {}},
	}
}

func normalizePluginOpenAPISubPath(raw string) (string, bool) {
	p := strings.TrimSpace(raw)
	if p == "" || !strings.HasPrefix(p, "/") || strings.ContainsAny(p, "\r\n\x00\\?#") || strings.Contains(p, "//") {
		return "", false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "." || seg == ".." {
			return "", false
		}
	}
	return p, true
}

func mergePluginOpenAPISpec(
	slug string,
	basePath string,
	rawSpec json.RawMessage,
	dstPaths map[string]map[string]any,
	dstSchemas map[string]any,
) (int, []string, bool) {
	var parsed map[string]any
	if err := json.Unmarshal(rawSpec, &parsed); err != nil {
		return 0, nil, false
	}
	rawPaths, ok := parsed["paths"].(map[string]any)
	if !ok || len(rawPaths) == 0 {
		return 0, nil, false
	}

	// Collect and namespace local component schemas first.
	if comps, ok := parsed["components"].(map[string]any); ok {
		if schs, ok := comps["schemas"].(map[string]any); ok {
			keys := make([]string, 0, len(schs))
			for name := range schs {
				keys = append(keys, name)
			}
			sort.Strings(keys)
			for _, name := range keys {
				if strings.TrimSpace(name) == "" {
					continue
				}
				dstSchemas[slug+"."+name] = rewritePluginSchemaRefs(slug, schs[name])
			}
		}
	}

	pathKeys := make([]string, 0, len(rawPaths))
	for k := range rawPaths {
		pathKeys = append(pathKeys, k)
	}
	sort.Strings(pathKeys)

	methodSet := make(map[string]struct{})
	addedPaths := 0

	for _, rawP := range pathKeys {
		if addedPaths >= maxFederatedPathsPerPlugin {
			break
		}
		subPath, ok := normalizePluginOpenAPISubPath(rawP)
		if !ok {
			continue
		}
		// Prevent double-prefixing if a plugin already wrote /api/v1/ext/routes/<slug>/...
		fullPath := basePath + subPath
		if subPath == basePath || strings.HasPrefix(subPath, basePath+"/") {
			fullPath = subPath
		} else if strings.HasPrefix(subPath, "/api/v1/ext/routes/") {
			// Reject paths attempting to declare another plugin's namespace.
			continue
		}

		pathItemRaw, ok := rawPaths[rawP].(map[string]any)
		if !ok {
			continue
		}
		cleanItem := make(map[string]any)
		for method, opVal := range pathItemRaw {
			lm := strings.ToLower(strings.TrimSpace(method))
			if !allowedOpenAPIMethods[lm] {
				continue
			}
			opMap, ok := opVal.(map[string]any)
			if !ok {
				continue
			}
			cleanOp := sanitizePluginOperation(slug, lm, subPath, opMap)
			cleanItem[lm] = cleanOp
			methodSet[strings.ToUpper(lm)] = struct{}{}
		}
		if len(cleanItem) == 0 {
			continue
		}
		cleanItem["x-fdbase-plugin"] = slug
		dstPaths[fullPath] = cleanItem
		addedPaths++
	}

	if addedPaths == 0 {
		return 0, nil, false
	}

	methods := make([]string, 0, len(methodSet))
	for m := range methodSet {
		methods = append(methods, m)
	}
	sort.Strings(methods)
	return addedPaths, methods, true
}

func sanitizePluginOperation(slug, method, subPath string, op map[string]any) map[string]any {
	out := make(map[string]any, len(op)+3)
	for k, v := range op {
		if k == "servers" || k == "callbacks" {
			// Prevent plugins from injecting external servers or webhook callbacks into the federated spec.
			continue
		}
		out[k] = rewritePluginSchemaRefs(slug, v)
	}
	opID, _ := out["operationId"].(string)
	opID = strings.TrimSpace(opID)
	if opID == "" {
		opID = slug + "__" + method + "_" + sanitizeOpIDSegment(subPath)
	} else if !strings.HasPrefix(opID, slug+"__") {
		opID = slug + "__" + opID
	}
	out["operationId"] = opID
	out["tags"] = []string{"plugin:" + slug}
	out["x-fdbase-plugin"] = slug
	out["security"] = defaultFederatedSecurity()
	if _, hasResp := out["responses"]; !hasResp {
		out["responses"] = map[string]any{
			"200": map[string]any{"description": "Plugin response"},
		}
	}
	return out
}

func sanitizeOpIDSegment(p string) string {
	var b strings.Builder
	for i := 0; i < len(p); i++ {
		c := p[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			b.WriteByte(c)
		} else {
			b.WriteByte('_')
		}
	}
	return strings.Trim(b.String(), "_")
}

// rewritePluginSchemaRefs namespaces local #/components/schemas/<Name> refs under <slug>.<Name>
// and strips external $ref URLs (blocking SSRF / remote schema injection).
func rewritePluginSchemaRefs(slug string, v any) any {
	switch node := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(node))
		for k, val := range node {
			if k == "$ref" {
				if refStr, ok := val.(string); ok {
					trimmed := strings.TrimSpace(refStr)
					if strings.HasPrefix(trimmed, "#/components/schemas/") {
						name := strings.TrimPrefix(trimmed, "#/components/schemas/")
						if !strings.HasPrefix(name, slug+".") {
							out[k] = "#/components/schemas/" + slug + "." + name
						} else {
							out[k] = trimmed
						}
					}
					// Any external or non-schema $ref is dropped fail-closed.
					continue
				}
				continue
			}
			out[k] = rewritePluginSchemaRefs(slug, val)
		}
		return out
	case []any:
		out := make([]any, len(node))
		for i, item := range node {
			out[i] = rewritePluginSchemaRefs(slug, item)
		}
		return out
	default:
		return v
	}
}
