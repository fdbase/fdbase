package providers

import (
	"context"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const DefaultOrgID = "00000000-0000-0000-0000-000000000010"

// Internal projection keys carried inside SearchHit.Metadata / ResolvedResource.Metadata
// and stripped by compose.SearchService before serializing public JSON payloads.
const (
	MetaKeyGroup     = "__fdb_group"
	MetaKeyItemID    = "__fdb_item_id"
	MetaKeySpaceID   = "__fdb_space_id"
	MetaKeyRouteHint = "__fdb_route_hint"
	MetaKeyKBChunk   = "__fdb_kb_chunk"
	MetaKeyHeading   = "__fdb_heading_path"
	MetaKeySrcProv   = "__fdb_source_provider"
	MetaKeySrcKind   = "__fdb_source_kind"
	MetaKeyRelPath   = "__fdb_rel_path"
	MetaKeyAnchor    = "__fdb_anchor_meta"
)

// SearchScope holds pre-authorized space & caller metadata shared across concurrent
// builtin SearchProviders within a single SearchService.Search call (zero redundant DB lookups).
type SearchScope struct {
	AllowedSpaceIDs  []string
	SpaceByID        map[string]storage.Space
	SpaceBySlug      map[string]storage.Space
	DefaultSpaceSlug string
	OrgID            string
	CanViewSensitive bool
	IsAdminOrOwner   bool
	ExplicitSpace    bool
	PerTypeLimit     int
	EnabledTypes     map[string]bool
}

type searchScopeCtxKey struct{}

// WithSearchScope attaches a pre-resolved SearchScope to ctx.
func WithSearchScope(ctx context.Context, sc *SearchScope) context.Context {
	return context.WithValue(ctx, searchScopeCtxKey{}, sc)
}

// SearchScopeFromContext retrieves the pre-resolved SearchScope from ctx, if present.
func SearchScopeFromContext(ctx context.Context) (*SearchScope, bool) {
	if ctx == nil {
		return nil, false
	}
	sc, ok := ctx.Value(searchScopeCtxKey{}).(*SearchScope)
	return sc, ok && sc != nil
}

// ResolveScope holds pre-authorized space metadata for a single SearchService.Resolve call.
type ResolveScope struct {
	Space            storage.Space
	OrgID            string
	CanViewSensitive bool
}

type resolveScopeCtxKey struct{}

// WithResolveScope attaches a pre-resolved ResolveScope to ctx.
func WithResolveScope(ctx context.Context, sc *ResolveScope) context.Context {
	return context.WithValue(ctx, resolveScopeCtxKey{}, sc)
}

// ResolveScopeFromContext retrieves the pre-resolved ResolveScope from ctx, if present.
func ResolveScopeFromContext(ctx context.Context) (*ResolveScope, bool) {
	if ctx == nil {
		return nil, false
	}
	sc, ok := ctx.Value(resolveScopeCtxKey{}).(*ResolveScope)
	return sc, ok && sc != nil
}

// LookupSpaceForResolve returns the target space from ResolveScope or falls back to Store lookup.
func LookupSpaceForResolve(ctx context.Context, store storage.Store, spaceSlug string) (storage.Space, bool) {
	if sc, ok := ResolveScopeFromContext(ctx); ok && sc.Space.ID != "" {
		return sc.Space, true
	}
	if store == nil || strings.TrimSpace(spaceSlug) == "" {
		return storage.Space{}, false
	}
	sp, err := store.GetSpaceBySlug(ctx, CurrentOrgID(ctx), spaceSlug)
	if err != nil {
		return storage.Space{}, false
	}
	return sp, true
}

// SetHitHints attaches internal compose projection fields to a SearchHit metadata map.
func SetHitHints(meta map[string]any, groupKey, itemID, spaceID, routeHint string) map[string]any {
	if meta == nil {
		meta = make(map[string]any, 4)
	}
	if groupKey != "" {
		meta[MetaKeyGroup] = groupKey
	}
	if itemID != "" {
		meta[MetaKeyItemID] = itemID
	}
	if spaceID != "" {
		meta[MetaKeySpaceID] = spaceID
	}
	if routeHint != "" {
		meta[MetaKeyRouteHint] = routeHint
	}
	return meta
}

// SetResolveRouteHint attaches an internal route_hint to a ResolvedResource metadata map.
func SetResolveRouteHint(meta map[string]any, routeHint string) map[string]any {
	if meta == nil {
		meta = make(map[string]any, 1)
	}
	if routeHint != "" {
		meta[MetaKeyRouteHint] = routeHint
	}
	return meta
}

// CanonicalURI formats a canonical fdb:// resource URI.
func CanonicalURI(spaceSlug, provider, kind, resourceID string) string {
	return (extsdk.ResourceURI{
		Space:      spaceSlug,
		Provider:   provider,
		Kind:       kind,
		ResourceID: resourceID,
	}).Format()
}

// MatchesAny reports whether any field contains qLower (case-insensitive substring).
func MatchesAny(qLower string, fields ...string) bool {
	for _, f := range fields {
		if f != "" && strings.Contains(strings.ToLower(f), qLower) {
			return true
		}
	}
	return false
}

var (
	reMDLink             = regexp.MustCompile(`\[([^\]]+)\]\([^)]+\)`)
	reMDCodeFence        = regexp.MustCompile("(?s)```[a-zA-Z0-9_-]*\\s*")
	reMDHeading          = regexp.MustCompile(`(?m)^\s{0,3}#{1,6}\s+`)
	reMDInlineHead       = regexp.MustCompile(`(?:^|\s)#{1,6}\s+`)
	reMDBullet           = regexp.MustCompile(`(?m)^\s*([-*+]|>)\s+`)
	reMDDecorators       = regexp.MustCompile("(\\*\\*|__|~~|`|\\*)")
	reHTMLComment        = regexp.MustCompile(`<!--[\s\S]*?-->`)
	reTemplateMetaLine   = regexp.MustCompile(`(?im)^\s*_?Template:\s*[^\n_]+_?\s*$`)
	reTemplateMetaInline = regexp.MustCompile(`(?i)_Template:\s*[^_\n]+_`)
	reMDUnderscoreItalic = regexp.MustCompile(`(^|[\s(\[“"']+)_([^_\n]+)_($|[\s)\]”"'.,;:!?]+)`)
	reMDTableSep         = regexp.MustCompile(`(?m)^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*$`)
)

// StripMarkdown removes common markdown syntax for clean search snippets.
func StripMarkdown(s string) string {
	out := reHTMLComment.ReplaceAllString(s, " ")
	out = reTemplateMetaLine.ReplaceAllString(out, " ")
	out = reTemplateMetaInline.ReplaceAllString(out, " ")
	out = reMDTableSep.ReplaceAllString(out, " ")
	out = reMDCodeFence.ReplaceAllString(out, " ")
	out = reMDLink.ReplaceAllString(out, "$1")
	out = reMDHeading.ReplaceAllString(out, "")
	out = reMDInlineHead.ReplaceAllString(out, " ")
	out = reMDBullet.ReplaceAllString(out, "")
	out = reMDDecorators.ReplaceAllString(out, "")
	out = reMDUnderscoreItalic.ReplaceAllString(out, "$1$2$3")
	return strings.Join(strings.Fields(strings.TrimSpace(out)), " ")
}

// TruncateSnippet cleans markdown and truncates to maxRunes runes.
func TruncateSnippet(s string, maxRunes int) string {
	cleaned := StripMarkdown(s)
	runes := []rune(cleaned)
	if len(runes) <= maxRunes {
		return cleaned
	}
	return string(runes[:maxRunes]) + "..."
}

// SummarizeRecordData formats table record fields into a clean search snippet.
func SummarizeRecordData(data map[string]any, maxRunes int) string {
	if len(data) == 0 {
		return ""
	}
	parts := make([]string, 0, len(data))
	for k, v := range data {
		if v == nil {
			continue
		}
		vs := strings.TrimSpace(fmt.Sprintf("%v", v))
		if vs == "" {
			continue
		}
		parts = append(parts, fmt.Sprintf("%s: %s", k, vs))
	}
	return TruncateSnippet(strings.Join(parts, " · "), maxRunes)
}

// IsInternalMeetingPath reports whether a relative VFS path belongs to internal .meetings storage.
func IsInternalMeetingPath(relPath string) bool {
	p := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(relPath), "/"))
	return strings.HasPrefix(p, ".meetings/") || strings.Contains(p, "/.meetings/")
}

// NormalizeDedupeKey builds a normalized (spaceID, title) deduplication key.
func NormalizeDedupeKey(spaceID, title string) string {
	clean := strings.ToLower(strings.TrimSpace(StripMarkdown(title)))
	if clean == "" {
		return ""
	}
	return spaceID + "\x00" + clean
}

// DocumentDedupeKey builds a canonical deduplication key for a space document hit.
func DocumentDedupeKey(spaceID, relPath, sourceURI string) string {
	if rp := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(relPath), "/")); rp != "" {
		return spaceID + "\x00path:" + rp
	}
	u := strings.TrimSpace(sourceURI)
	if idx := strings.IndexByte(u, '#'); idx >= 0 {
		u = u[:idx]
	}
	if u == "" {
		return ""
	}
	return spaceID + "\x00uri:" + strings.ToLower(u)
}

// ExtractMeetingIDFromRelPath parses a meeting UUID from an internal `.meetings/<id>.*` path.
func ExtractMeetingIDFromRelPath(relPath string) string {
	if !IsInternalMeetingPath(relPath) {
		return ""
	}
	trimmed := strings.TrimPrefix(strings.TrimSpace(relPath), "/")
	parts := strings.Split(trimmed, "/")
	for i, seg := range parts {
		if strings.EqualFold(seg, ".meetings") && i+1 < len(parts) {
			cand := strings.TrimSuffix(parts[i+1], filepath.Ext(parts[i+1]))
			if _, err := uuid.Parse(cand); err == nil {
				return cand
			}
		}
	}
	return ""
}

// ShortToken truncates an identifier to at most 8 characters for display.
func ShortToken(id string) string {
	id = strings.TrimSpace(id)
	if len(id) <= 8 {
		return id
	}
	return id[:8]
}

// CurrentOrgID extracts the caller org ID from auth context or falls back to DefaultOrgID.
func CurrentOrgID(ctx context.Context) string {
	if sc, ok := ResolveScopeFromContext(ctx); ok && sc.OrgID != "" {
		return sc.OrgID
	}
	if sc, ok := SearchScopeFromContext(ctx); ok && sc.OrgID != "" {
		return sc.OrgID
	}
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.Org.ID) != "" {
		return p.Org.ID
	}
	return DefaultOrgID
}

// CanViewSensitive reports whether the caller may inspect sensitive table fields.
func CanViewSensitive(ctx context.Context, authSvc *auth.Service) bool {
	if sc, ok := ResolveScopeFromContext(ctx); ok {
		return sc.CanViewSensitive
	}
	if sc, ok := SearchScopeFromContext(ctx); ok {
		return sc.CanViewSensitive
	}
	if authSvc == nil {
		return true
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return false
	}
	return p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
}

// ResolveCallerSpacePerm resolves the caller's effective permission on spaceID.
func ResolveCallerSpacePerm(ctx context.Context, authSvc *auth.Service, spaceID string) (string, string, string, error) {
	if authSvc == nil {
		return "local-dev", auth.RoleOwner, auth.PermAdmin, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return "", "", "", auth.ErrUnauthorized
	}
	perm, err := authSvc.EffectiveSpacePerm(ctx, p.User.ID, spaceID)
	if err != nil {
		return "", "", "", err
	}
	if perm == "" || perm == auth.PermNone {
		return p.User.ID, p.User.Role, "", auth.ErrForbidden
	}
	return p.User.ID, p.User.Role, perm, nil
}
