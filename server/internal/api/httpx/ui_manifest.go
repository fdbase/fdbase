package httpx

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/url"
	"sort"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// UIManifestSlotContribution matches the thin UI Shell contract (web/src/api/shell.ts).
type UIManifestSlotContribution struct {
	ID         string         `json:"id"`
	Slot       string         `json:"slot"`
	Extension  string         `json:"extension,omitempty"`
	Title      string         `json:"title,omitempty"`
	TitleZH    string         `json:"title_zh,omitempty"`
	Icon       string         `json:"icon,omitempty"`
	NavKey     string         `json:"nav_key,omitempty"`
	Order      int            `json:"order,omitempty"`
	Capability string         `json:"capability,omitempty"`
	RenderTier string         `json:"render_tier,omitempty"`
	EntryURL   string         `json:"entry_url,omitempty"`
	Meta       map[string]any `json:"meta,omitempty"`
}

// UIManifestExtension reports an extension's activation state and advertised capabilities.
type UIManifestExtension struct {
	Slug         string   `json:"slug"`
	Enabled      bool     `json:"enabled"`
	Status       string   `json:"status,omitempty"`
	Capabilities []string `json:"capabilities,omitempty"`
}

// UIManifestPayload is returned by GET /api/v1/extensions/ui-manifest and embedded in /api/v1/shell/bootstrap.
type UIManifestPayload struct {
	Version      uint64                       `json:"version"`
	Profile      string                       `json:"profile"`
	ETag         string                       `json:"etag"`
	Capabilities map[string]bool              `json:"capabilities"`
	Extensions   []UIManifestExtension        `json:"extensions"`
	Slots        []UIManifestSlotContribution `json:"slots"`
}

// UIManifestOptions carries host runtime state for computing a dynamic, RBAC-filtered UIManifestPayload.
type UIManifestOptions struct {
	Profile             string
	Container           *extruntime.Container
	ExtRegistry         *registry.Registry
	HasPGVector         bool
	RefineryEnabled     bool
	Principal           extsdk.Principal
	AllowedEntryOrigins []string
}

// ValidateUIEntryURL validates L2/L3 plugin iframe entry_url values against a strict allowlist:
// same-origin relative paths under /apps/ or /api/v1/ext/, or explicitly allowlisted HTTPS origins.
// Rejects javascript:, data:, blob:, vbscript:, file:, protocol-relative //, path traversal, and arbitrary origins.
func ValidateUIEntryURL(raw string, allowedOrigins ...string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed != raw {
		return "", false
	}
	hasPercent := false
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c <= 0x20 || c == 0x7f || c == '\\' {
			return "", false
		}
		if c == '%' {
			hasPercent = true
		}
	}
	if hasPercent {
		lower := strings.ToLower(trimmed)
		if strings.Contains(lower, "%2e") || strings.Contains(lower, "%5c") || strings.Contains(lower, "%00") {
			return "", false
		}
	}
	if strings.HasPrefix(trimmed, "/") {
		if strings.HasPrefix(trimmed, "//") {
			return "", false
		}
		parsed, err := url.Parse(trimmed)
		if err != nil || parsed.Scheme != "" || parsed.Host != "" {
			return "", false
		}
		if !strings.HasPrefix(parsed.Path, "/apps/") && !strings.HasPrefix(parsed.Path, "/api/v1/ext/") {
			return "", false
		}
		for i := 0; i < len(parsed.Path); {
			slash := strings.IndexByte(parsed.Path[i:], '/')
			var seg string
			if slash < 0 {
				seg = parsed.Path[i:]
				i = len(parsed.Path)
			} else {
				seg = parsed.Path[i : i+slash]
				i += slash + 1
			}
			if seg == ".." || seg == "." {
				return "", false
			}
		}
		return trimmed, true
	}

	parsed, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.User != nil || parsed.Host == "" {
		return "", false
	}
	for _, ao := range allowedOrigins {
		au, aErr := url.Parse(strings.TrimSpace(ao))
		if aErr != nil || !strings.EqualFold(au.Scheme, "https") || au.User != nil || au.Host == "" {
			continue
		}
		if strings.EqualFold(au.Host, parsed.Host) {
			return trimmed, true
		}
	}
	return "", false
}

// BuildUIManifest assembles the live UI slot & capability manifest with a deterministic SHA-256 ETag.
func BuildUIManifest(ctx context.Context, opts UIManifestOptions) UIManifestPayload {
	profile := config.NormalizeProfile(opts.Profile)
	hasPGVector := opts.HasPGVector
	if !hasPGVector && opts.Container != nil && opts.Container.HasPGCapability("pg.extension:vector") {
		hasPGVector = true
	}

	// Strict zero-coupling capability flags:
	// - fts & native_tools are always available on pure PG17.
	// - refinery is active only when configured/enabled and profile != minimal.
	// - rag_pgvector is active only when pgvector is actually installed and profile != minimal.
	refineryActive := opts.RefineryEnabled && profile != config.ProfileMinimal
	ragActive := hasPGVector && profile != config.ProfileMinimal

	caps := map[string]bool{
		"fts":               true,
		"native_tools":      true,
		"pgvector":          hasPGVector,
		"refinery":          refineryActive,
		"ext-refinery":      refineryActive,
		"rag_pgvector":      ragActive,
		"ext-rag-pgvector":  ragActive,
		"semantic_chunks":   ragActive,
		"wire_v2":           true,
		"cordis_container":  opts.Container != nil,
	}

	extBySlug := make(map[string]UIManifestExtension)
	if opts.ExtRegistry != nil {
		for _, snap := range opts.ExtRegistry.List() {
			status := "ready"
			if snap.Health.State != "" {
				status = snap.Health.State
			}
			extCaps := make([]string, 0, len(snap.Slots))
			for _, sl := range snap.Slots {
				extCaps = append(extCaps, string(sl))
			}
			extBySlug[snap.Slug] = UIManifestExtension{
				Slug:         snap.Slug,
				Enabled:      true,
				Status:       status,
				Capabilities: extCaps,
			}
		}
	}
	if opts.Container != nil {
		for _, slug := range opts.Container.ActivePlugins() {
			if _, exists := extBySlug[slug]; !exists {
				extBySlug[slug] = UIManifestExtension{
					Slug:    slug,
					Enabled: true,
					Status:  "active",
				}
			}
		}
	}
	extensions := make([]UIManifestExtension, 0, len(extBySlug))
	for _, e := range extBySlug {
		extensions = append(extensions, e)
	}
	sort.Slice(extensions, func(i, j int) bool {
		return extensions[i].Slug < extensions[j].Slug
	})

	slots := make([]UIManifestSlotContribution, 0)
	var version uint64 = 1
	if opts.Container != nil {
		rtManifest := opts.Container.UIManifest(ctx, opts.Principal)
		if rtManifest.Version > 0 {
			version = rtManifest.Version
		}
		slotKeys := make([]string, 0, len(rtManifest.Slots))
		for k := range rtManifest.Slots {
			slotKeys = append(slotKeys, k)
		}
		sort.Strings(slotKeys)
		for _, k := range slotKeys {
			for _, c := range rtManifest.Slots[k] {
				entryURL := ""
				if strings.TrimSpace(c.Entry) != "" {
					safeEntry, ok := ValidateUIEntryURL(c.Entry, opts.AllowedEntryOrigins...)
					if !ok {
						// Drop unsafe entry_url slots completely so untrusted schemes/origins never reach the Web Shell.
						continue
					}
					entryURL = safeEntry
				}
				item := UIManifestSlotContribution{
					ID:        c.ID,
					Slot:      c.Slot,
					Extension: c.PluginSlug,
					Title:     c.Title["en"],
					TitleZH:   c.Title["zh-CN"],
					Icon:      c.Icon,
					Order:     c.Order,
					EntryURL:  entryURL,
					Meta:      c.Props,
				}
				if item.Title == "" {
					item.Title = c.Title["zh-CN"]
				}
				if c.Props != nil {
					if nk, ok := c.Props["nav_key"].(string); ok {
						item.NavKey = nk
					}
					if capName, ok := c.Props["capability"].(string); ok {
						item.Capability = capName
					}
					if rt, ok := c.Props["render_tier"].(string); ok {
						item.RenderTier = rt
					}
				}
				slots = append(slots, item)
			}
		}
	}

	fingerprintPayload := struct {
		Version      uint64                       `json:"version"`
		Profile      string                       `json:"profile"`
		Capabilities map[string]bool              `json:"capabilities"`
		Extensions   []UIManifestExtension        `json:"extensions"`
		Slots        []UIManifestSlotContribution `json:"slots"`
	}{
		Version:      version,
		Profile:      profile,
		Capabilities: caps,
		Extensions:   extensions,
		Slots:        slots,
	}
	raw, _ := json.Marshal(fingerprintPayload)
	sum := sha256.Sum256(raw)
	etag := `"sha256:` + hex.EncodeToString(sum[:16]) + `"`

	return UIManifestPayload{
		Version:      version,
		Profile:      profile,
		ETag:         etag,
		Capabilities: caps,
		Extensions:   extensions,
		Slots:        slots,
	}
}

// ETagMatches reports whether the HTTP If-None-Match header matches etag (supporting weak/quoted lists and "*").
func ETagMatches(ifNoneMatch, etag string) bool {
	inm := strings.TrimSpace(ifNoneMatch)
	if inm == "" || etag == "" {
		return false
	}
	if inm == "*" {
		return true
	}
	norm := func(s string) string {
		s = strings.TrimSpace(s)
		s = strings.TrimPrefix(s, "W/")
		s = strings.TrimPrefix(s, "w/")
		return strings.TrimSpace(s)
	}
	target := norm(etag)
	for _, part := range strings.Split(inm, ",") {
		if norm(part) == target {
			return true
		}
	}
	return false
}

// AuthenticateOptional resolves the caller auth.Principal from an HTTP request (context, Bearer token,
// or session cookie) without rejecting unauthenticated requests.
func AuthenticateOptional(r *http.Request, authSvc *auth.Service) (auth.Principal, bool) {
	if r == nil {
		return auth.Principal{}, false
	}
	if p, ok := auth.PrincipalFromContext(r.Context()); ok {
		return p, true
	}
	if authSvc == nil {
		return auth.Principal{}, false
	}
	if bearer := ExtractBearerToken(r); bearer != "" {
		if p, err := authSvc.AuthenticateAPIToken(r.Context(), bearer); err == nil {
			return p, true
		}
	}
	if c, err := r.Cookie(auth.SessionCookieName); err == nil {
		if raw := strings.TrimSpace(c.Value); raw != "" {
			if p, err := authSvc.AuthenticateSession(r.Context(), raw); err == nil {
				return p, true
			}
		}
	}
	return auth.Principal{}, false
}

// ExtsdkPrincipalFromAuth projects an optional auth.Principal into extsdk.Principal for Cordis RBAC filtering.
func ExtsdkPrincipalFromAuth(p auth.Principal, authed bool, authEnabled bool) extsdk.Principal {
	if authed {
		scopes := append([]string(nil), p.Scopes...)
		if len(scopes) == 0 && p.AuthMethod == auth.AuthMethodCookie {
			scopes = []string{"*"}
		}
		return extsdk.Principal{
			UserID: p.User.ID,
			OrgID:  p.Org.ID,
			Role:   p.User.Role,
			Scopes: scopes,
		}
	}
	if !authEnabled {
		return extsdk.Principal{
			UserID: "local-dev",
			OrgID:  DefaultOrgID,
			Role:   auth.RoleOwner,
			Scopes: []string{"*"},
		}
	}
	return extsdk.Principal{
		Role: extsdk.RoleViewer,
	}
}
