package compose

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	_ "github.com/fdbase/fdbase/server/internal/modules/ragpgvector"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// GlobalSearchItem represents one federated search result across domains.
type GlobalSearchItem struct {
	Type      string         `json:"type"`
	ID        string         `json:"id"`
	URI       string         `json:"uri"`
	Title     string         `json:"title"`
	Snippet   string         `json:"snippet,omitempty"`
	SpaceID   string         `json:"space_id,omitempty"`
	SpaceSlug string         `json:"space_slug,omitempty"`
	RouteHint string         `json:"route_hint,omitempty"`
	Score     float64        `json:"score,omitempty"`
	UpdatedAt *time.Time     `json:"updated_at,omitempty"`
	Meta      map[string]any `json:"meta,omitempty"`
}

// GlobalSearchResult is returned by SearchService.Search.
type GlobalSearchResult struct {
	Query  string                        `json:"query"`
	Total  int                           `json:"total"`
	Counts map[string]int                `json:"counts"`
	Groups map[string][]GlobalSearchItem `json:"groups"`
	Items  []GlobalSearchItem            `json:"items"`
}

// ResolvedResource is returned by SearchService.Resolve.
type ResolvedResource struct {
	URI               string                      `json:"uri"`
	Parsed            extsdk.ResourceURI          `json:"parsed"`
	Found             bool                        `json:"found"`
	Kind              string                      `json:"kind"`
	Title             string                      `json:"title"`
	Snippet           string                      `json:"snippet,omitempty"`
	SpaceID           string                      `json:"space_id"`
	SpaceSlug         string                      `json:"space_slug"`
	SpaceName         string                      `json:"space_name,omitempty"`
	RouteHint         string                      `json:"route_hint,omitempty"`
	Metadata          map[string]any              `json:"metadata,omitempty"`
	BacklinksCount    int                         `json:"backlinks_count"`
	InboundBacklinks  int                         `json:"inbound_backlinks"`
	OutboundBacklinks int                         `json:"outbound_backlinks"`
	CommentsCount     int                         `json:"comments_count"`
	Panels            []registry.RegisteredPanel  `json:"panels"`
	Actions           []registry.RegisteredAction `json:"actions"`
}

// SearchService is a thin, protocol-driven federated search and fdb:// resolution orchestrator
// backed by Cordis lock-free runtime.SearchRegistry and runtime.ResolverRegistry.
// Adding or removing any plugin requires zero changes to this orchestrator.
type SearchService struct {
	Auth             *auth.Service
	Store            storage.Store
	ExtRegistry      *registry.Registry
	Container        *extruntime.Container
	SearchRegistry   *extruntime.SearchRegistry
	ResolverRegistry *extruntime.ResolverRegistry

	// Optional enrichment collaborators (nil-safe when disabled).
	Collab *collab.Service

	// Legacy fields preserved solely for zero-breakage compatibility with existing test wiring.
	KBVFS      *kb.VFSService
	KBSearch   *kb.SearchService
	KBEmbedder contracts.QueryEmbedder
	Tables     *tables.Store
	Approvals  *approvals.Service
	Workflows  *workflows.Service
	DevStudio  *devstudio.Service

	legacyOnce     sync.Once
	fallbackSearch *extruntime.SearchRegistry
	fallbackResolv *extruntime.ResolverRegistry
}

func (s *SearchService) ensureRegistries() (*extruntime.SearchRegistry, *extruntime.ResolverRegistry) {
	sr := s.SearchRegistry
	if sr == nil && s.Container != nil {
		sr = s.Container.Search()
	}
	rr := s.ResolverRegistry
	if rr == nil && s.Container != nil {
		rr = s.Container.Resolvers()
	}
	s.legacyOnce.Do(func() {
		if sr == nil {
			s.fallbackSearch = extruntime.NewSearchRegistry()
			sr = s.fallbackSearch
		}
		if rr == nil {
			s.fallbackResolv = extruntime.NewResolverRegistry()
			rr = s.fallbackResolv
		}
		if s.hasLegacyFields() {
			providers.RegisterMissingIntoRegistries(sr, rr, providers.LegacyDeps{
				CoreDeps: providers.CoreDeps{
					Auth:       s.Auth,
					Store:      s.Store,
					KBVFS:      s.KBVFS,
					KBSearch:   s.KBSearch,
					KBEmbedder: s.KBEmbedder,
					Tables:     s.Tables,
					Approvals:  s.Approvals,
				},
				Workflows: s.Workflows,
				DevStudio: s.DevStudio,
				Collab:    s.Collab,
			})
		}
	})
	if sr == nil {
		sr = s.fallbackSearch
	}
	if rr == nil {
		rr = s.fallbackResolv
	}
	return sr, rr
}

func (s *SearchService) hasLegacyFields() bool {
	return s.KBVFS != nil || s.KBSearch != nil || s.Tables != nil || s.Approvals != nil ||
		s.Workflows != nil ||
		s.DevStudio != nil || s.Collab != nil
}

// Search executes permission-first federated search across all active registered SearchProviders.
func (s *SearchService) Search(ctx context.Context, rawQuery, typesFilter, spaceSlug string, limit int) (GlobalSearchResult, error) {
	q := strings.TrimSpace(rawQuery)
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}

	accessible, err := s.resolveAccessibleSpaces(ctx, spaceSlug)
	if err != nil {
		return GlobalSearchResult{}, err
	}
	if len(accessible) == 0 {
		return emptyGlobalSearchResult(q), nil
	}

	allowedIDs := make([]string, 0, len(accessible))
	allowedSlugs := make([]string, 0, len(accessible))
	spaceByID := make(map[string]storage.Space, len(accessible))
	spaceBySlug := make(map[string]storage.Space, len(accessible))
	for _, sp := range accessible {
		allowedIDs = append(allowedIDs, sp.ID)
		allowedSlugs = append(allowedSlugs, sp.Slug)
		spaceByID[sp.ID] = sp
		spaceBySlug[sp.Slug] = sp
	}

	enabledTypes := parseSearchTypes(typesFilter)
	perTypeLimit := min(limit, 12)
	isAdminOrOwner := s.Auth == nil
	if !isAdminOrOwner {
		if p, ok := auth.PrincipalFromContext(ctx); ok && (p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin) {
			isAdminOrOwner = true
		}
	}

	scope := &providers.SearchScope{
		AllowedSpaceIDs:  allowedIDs,
		SpaceByID:        spaceByID,
		SpaceBySlug:      spaceBySlug,
		DefaultSpaceSlug: accessible[0].Slug,
		OrgID:            currentOrgIDCompose(ctx),
		CanViewSensitive: canViewSensitiveCompose(ctx, s.Auth),
		IsAdminOrOwner:   isAdminOrOwner,
		ExplicitSpace:    strings.TrimSpace(spaceSlug) != "",
		PerTypeLimit:     perTypeLimit,
		EnabledTypes:     enabledTypes,
	}
	searchCtx := providers.WithSearchScope(ctx, scope)

	kinds := make([]string, 0, len(enabledTypes))
	for k, on := range enabledTypes {
		if on {
			kinds = append(kinds, k)
		}
	}
	extPrincipal := extsdkPrincipalFromContext(ctx, s.Auth)
	searchQ := extsdk.SearchQuery{
		Query:      q,
		SpaceSlugs: allowedSlugs,
		Kinds:      kinds,
		Limit:      perTypeLimit,
	}

	sr, _ := s.ensureRegistries()
	fedRes, _ := sr.Search(searchCtx, extPrincipal, searchQ)
	var allHits []extsdk.SearchHit
	if fedRes != nil {
		allHits = fedRes.Hits
	}

	// Also honor any third-party plugin registered via generic Provide(scope, CapSearchProvider, p).
	if s.Container != nil && q != "" {
		allHits = append(allHits, s.collectCapSearchHits(searchCtx, sr, extPrincipal, searchQ)...)
	}

	return s.projectAndDedupeHits(ctx, q, limit, perTypeLimit, enabledTypes, spaceByID, spaceBySlug, allHits), nil
}

func (s *SearchService) resolveAccessibleSpaces(ctx context.Context, spaceSlug string) ([]storage.Space, error) {
	if slug := strings.TrimSpace(spaceSlug); slug != "" {
		if s.Store == nil {
			return nil, nil
		}
		sp, err := s.Store.GetSpaceBySlug(ctx, currentOrgIDCompose(ctx), slug)
		if err != nil {
			return nil, err
		}
		if err := checkSpacePermCompose(ctx, s.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		return []storage.Space{sp}, nil
	}
	return listAccessibleSpacesCompose(ctx, s.Auth, s.Store, auth.PermRead)
}

func (s *SearchService) collectCapSearchHits(
	ctx context.Context,
	sr *extruntime.SearchRegistry,
	principal extsdk.Principal,
	q extsdk.SearchQuery,
) []extsdk.SearchHit {
	capProvs := extruntime.Lookup(s.Container, extruntime.CapSearchProvider)
	if len(capProvs) == 0 {
		return nil
	}
	var (
		mu   sync.Mutex
		wg   sync.WaitGroup
		hits []extsdk.SearchHit
	)
	for _, prov := range capProvs {
		if sr != nil && sr.Has(prov.SearchProviderName()) {
			continue
		}
		p := prov
		wg.Add(1)
		go func() {
			defer wg.Done()
			pCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			defer cancel()
			resp, err := p.Search(pCtx, principal, q)
			if err != nil || resp == nil || len(resp.Hits) == 0 {
				return
			}
			mu.Lock()
			hits = append(hits, resp.Hits...)
			mu.Unlock()
		}()
	}
	wg.Wait()
	return hits
}

func (s *SearchService) projectAndDedupeHits(
	ctx context.Context,
	q string,
	limit, perTypeLimit int,
	enabledTypes map[string]bool,
	spaceByID, spaceBySlug map[string]storage.Space,
	hits []extsdk.SearchHit,
) GlobalSearchResult {
	groups := make(map[string][]GlobalSearchItem)
	counts := make(map[string]int)

	var kbChunkHits []extsdk.SearchHit
	var extHits []GlobalSearchItem
	seenMeetingIDs := make(map[string]bool)
	seenMeetingTitles := make(map[string]bool)
	seenConvIDs := make(map[string]bool)

	for _, h := range hits {
		if h.Metadata != nil {
			if isKB, _ := h.Metadata[providers.MetaKeyKBChunk].(bool); isKB {
				kbChunkHits = append(kbChunkHits, h)
				continue
			}
		}

		groupKey, item := convertHitToGlobalItem(h, spaceBySlug)
		if groupKey == "extensions" {
			if h.SpaceSlug != "" {
				if _, ok := spaceBySlug[h.SpaceSlug]; !ok {
					continue
				}
			}
			extHits = append(extHits, item)
			continue
		}

		if counts[groupKey] >= perTypeLimit {
			continue
		}
		switch groupKey {
		case "meetings":
			seenMeetingIDs[item.ID] = true
			if tk := providers.NormalizeDedupeKey(item.SpaceID, item.Title); tk != "" {
				seenMeetingTitles[tk] = true
			}
		case "conversations":
			seenConvIDs[item.ID] = true
		}
		groups[groupKey] = append(groups[groupKey], item)
		counts[groupKey]++
	}

	// Merge & deduplicate KB document chunks against direct meeting & conversation hits.
	s.mergeKBChunkHits(ctx, perTypeLimit, enabledTypes, spaceByID, kbChunkHits, seenMeetingIDs, seenMeetingTitles, seenConvIDs, groups, counts)

	for _, item := range extHits {
		if counts["extensions"] >= perTypeLimit {
			break
		}
		groups["extensions"] = append(groups["extensions"], item)
		counts["extensions"]++
	}

	groupOrder := []string{
		"documents", "tables", "records", "projects", "meetings",
		"conversations", "approvals", "workflows", "apps", "skills",
		"mcp_servers", "comments", "extensions",
	}
	allItems := make([]GlobalSearchItem, 0, limit)
	for _, gKey := range groupOrder {
		for _, item := range groups[gKey] {
			if len(allItems) >= limit {
				break
			}
			allItems = append(allItems, item)
		}
		if len(allItems) >= limit {
			break
		}
	}
	return GlobalSearchResult{
		Query:  q,
		Total:  len(allItems),
		Counts: counts,
		Groups: groups,
		Items:  allItems,
	}
}

func convertHitToGlobalItem(h extsdk.SearchHit, spaceBySlug map[string]storage.Space) (string, GlobalSearchItem) {
	groupKey := "extensions"
	itemID := h.URI
	spaceID := ""
	routeHint := ""

	var meta map[string]any
	if len(h.Metadata) > 0 {
		meta = make(map[string]any, len(h.Metadata))
		for k, v := range h.Metadata {
			switch k {
			case providers.MetaKeyGroup:
				if s, ok := v.(string); ok && s != "" {
					groupKey = s
				}
			case providers.MetaKeyItemID:
				if s, ok := v.(string); ok && s != "" {
					itemID = s
				}
			case providers.MetaKeySpaceID:
				if s, ok := v.(string); ok {
					spaceID = s
				}
			case providers.MetaKeyRouteHint:
				if s, ok := v.(string); ok {
					routeHint = s
				}
			default:
				meta[k] = v
			}
		}
	}
	if spaceID == "" && h.SpaceSlug != "" {
		spaceID = spaceBySlug[h.SpaceSlug].ID
	}
	kind := h.Kind
	if kind == "" {
		kind = "extension"
	}
	if groupKey == "extensions" {
		if meta == nil {
			meta = map[string]any{}
		}
		if h.Provider != "" {
			meta["provider"] = h.Provider
		}
	}
	var ts *time.Time
	if !h.UpdatedAt.IsZero() {
		t := h.UpdatedAt
		ts = &t
	}
	return groupKey, GlobalSearchItem{
		Type:      kind,
		ID:        itemID,
		URI:       h.URI,
		Title:     h.Title,
		Snippet:   providers.TruncateSnippet(h.Snippet, 200),
		SpaceID:   spaceID,
		SpaceSlug: h.SpaceSlug,
		RouteHint: routeHint,
		Score:     h.Score,
		UpdatedAt: ts,
		Meta:      meta,
	}
}

func (s *SearchService) mergeKBChunkHits(
	ctx context.Context,
	perTypeLimit int,
	enabledTypes map[string]bool,
	spaceByID map[string]storage.Space,
	chunkHits []extsdk.SearchHit,
	seenMeetingIDs, seenMeetingTitles, seenConvIDs map[string]bool,
	groups map[string][]GlobalSearchItem,
	counts map[string]int,
) {
	if len(chunkHits) == 0 {
		return
	}
	seenDocKeys := make(map[string]bool, len(chunkHits))
	meetingCache := make(map[string]string)
	convCache := make(map[string]string)
	docAdded := 0

	for _, h := range chunkHits {
		if docAdded >= perTypeLimit {
			break
		}
		spaceID, _ := h.Metadata[providers.MetaKeySpaceID].(string)
		chunkID, _ := h.Metadata[providers.MetaKeyItemID].(string)
		sourceProvider, _ := h.Metadata[providers.MetaKeySrcProv].(string)
		sourceKind, _ := h.Metadata[providers.MetaKeySrcKind].(string)
		relPath, _ := h.Metadata[providers.MetaKeyRelPath].(string)
		headingPath, _ := h.Metadata[providers.MetaKeyHeading].(string)
		anchorMeta, _ := h.Metadata[providers.MetaKeyAnchor].(map[string]any)

		sp := spaceByID[spaceID]
		metaTitle, metaMeetingID := "", ""
		if anchorMeta != nil {
			if mt, ok := anchorMeta["title"].(string); ok && strings.TrimSpace(mt) != "" {
				metaTitle = strings.TrimSpace(mt)
			} else if mt, ok := anchorMeta["meeting_title"].(string); ok && strings.TrimSpace(mt) != "" {
				metaTitle = strings.TrimSpace(mt)
			}
			if mid, ok := anchorMeta["meeting_id"].(string); ok && strings.TrimSpace(mid) != "" {
				metaMeetingID = strings.TrimSpace(mid)
			}
		}

		title, routeHint := s.resolveChunkTitleAndRoute(ctx, sp.Slug, h.URI, headingPath, relPath, metaTitle, meetingCache, convCache)
		parsed, parseErr := extsdk.ParseURI(h.URI)

		if isMeetingChunk(sourceProvider, sourceKind, relPath, parsed, parseErr) {
			meetingID := extractMeetingID(metaMeetingID, relPath, parsed, parseErr)
			titleKey := providers.NormalizeDedupeKey(spaceID, title)
			dupMeeting := (meetingID != "" && seenMeetingIDs[meetingID]) || (titleKey != "" && seenMeetingTitles[titleKey])
			if dupMeeting {
				continue
			}
			if meetingID != "" {
				seenMeetingIDs[meetingID] = true
			}
			if titleKey != "" {
				seenMeetingTitles[titleKey] = true
			}
			if enabledTypes["meetings"] && meetingID != "" && counts["meetings"] < perTypeLimit {
				uri := providers.CanonicalURI(sp.Slug, "meetings", "meeting", meetingID)
				mRouteHint := fmt.Sprintf("/meetings/%s", meetingID)
				startMS := extractAnchorStartMS(anchorMeta)
				if startMS > 0 {
					uri = fmt.Sprintf("%s#t=%d", uri, startMS)
					mRouteHint = fmt.Sprintf("/meetings/%s?t=%d", meetingID, startMS)
				}
				groups["meetings"] = append(groups["meetings"], GlobalSearchItem{
					Type:      "meeting",
					ID:        meetingID,
					URI:       uri,
					Title:     title,
					Snippet:   providers.TruncateSnippet(h.Snippet, 180),
					SpaceID:   spaceID,
					SpaceSlug: sp.Slug,
					RouteHint: mRouteHint,
					Score:     h.Score,
					Meta: map[string]any{
						"source_provider": sourceProvider,
						"source_kind":     sourceKind,
						"start_ms":        startMS,
					},
				})
				counts["meetings"]++
				continue
			}
			if providers.IsInternalMeetingPath(relPath) && enabledTypes["meetings"] {
				continue
			}
		}

		if parseErr == nil && (parsed.Kind == "conversation" || parsed.Kind == "message" || strings.Contains(parsed.Provider, "chat") || strings.Contains(parsed.Provider, "conversation")) {
			convID := strings.SplitN(parsed.ResourceID, "/", 2)[0]
			if convID != "" {
				if seenConvIDs[convID] {
					continue
				}
				seenConvIDs[convID] = true
			}
		}

		if docKey := providers.DocumentDedupeKey(spaceID, relPath, h.URI); docKey != "" {
			if seenDocKeys[docKey] {
				continue
			}
			seenDocKeys[docKey] = true
		}

		groups["documents"] = append(groups["documents"], GlobalSearchItem{
			Type:      "document",
			ID:        chunkID,
			URI:       h.URI,
			Title:     title,
			Snippet:   providers.TruncateSnippet(h.Snippet, 200),
			SpaceID:   spaceID,
			SpaceSlug: sp.Slug,
			RouteHint: routeHint,
			Score:     h.Score,
			Meta: map[string]any{
				"source_provider": sourceProvider,
				"source_kind":     sourceKind,
				"rel_path":        relPath,
				"anchor_meta":     anchorMeta,
			},
		})
		counts["documents"]++
		docAdded++
	}
}

// Resolve resolves a canonical fdb:// URI dynamically through Cordis ResolverRegistry.
func (s *SearchService) Resolve(ctx context.Context, rawURI string) (ResolvedResource, error) {
	parsed, err := extsdk.ParseURI(strings.TrimSpace(rawURI))
	if err != nil {
		return ResolvedResource{}, fmt.Errorf("%w: %v", storage.ErrInvalid, err)
	}
	if s.Store == nil {
		return ResolvedResource{}, errors.New("storage service unavailable")
	}
	sp, err := s.Store.GetSpaceBySlug(ctx, currentOrgIDCompose(ctx), parsed.Space)
	if err != nil {
		return ResolvedResource{}, err
	}
	if err := checkSpacePermCompose(ctx, s.Auth, sp.ID, auth.PermRead); err != nil {
		return ResolvedResource{}, err
	}

	canonical := parsed.Format()
	out := ResolvedResource{
		URI:       canonical,
		Parsed:    parsed,
		Kind:      parsed.Kind,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		SpaceName: sp.Name,
		Metadata:  map[string]any{},
		Panels:    []registry.RegisteredPanel{},
		Actions:   []registry.RegisteredAction{},
	}

	resolveCtx := providers.WithResolveScope(ctx, &providers.ResolveScope{
		Space:            sp,
		OrgID:            currentOrgIDCompose(ctx),
		CanViewSensitive: canViewSensitiveCompose(ctx, s.Auth),
	})
	extPrincipal := extsdkPrincipalFromContext(ctx, s.Auth)

	_, rr := s.ensureRegistries()
	resolved, rErr := rr.Resolve(resolveCtx, extPrincipal, parsed)
	if rErr != nil && !errors.Is(rErr, extruntime.ErrResolverNotFound) {
		return ResolvedResource{}, rErr
	}
	if resolved == nil && s.Container != nil {
		for _, r := range extruntime.Lookup(s.Container, extruntime.CapResourceResolver) {
			if !r.CanResolve(parsed) {
				continue
			}
			rrRes, err2 := r.ResolveResource(resolveCtx, extPrincipal, parsed)
			if err2 != nil && !errors.Is(err2, extruntime.ErrResolverNotFound) {
				return ResolvedResource{}, err2
			}
			if rrRes != nil {
				resolved = rrRes
				break
			}
		}
	}

	if resolved != nil {
		out.Found = true
		out.Title = resolved.Title
		out.Snippet = providers.TruncateSnippet(resolved.Summary, 240)
		if resolved.Kind != "" {
			out.Kind = resolved.Kind
		}
		if len(resolved.Metadata) > 0 {
			meta := make(map[string]any, len(resolved.Metadata))
			for k, v := range resolved.Metadata {
				if k == providers.MetaKeyRouteHint {
					if rh, ok := v.(string); ok {
						out.RouteHint = rh
					}
					continue
				}
				meta[k] = v
			}
			out.Metadata = meta
		}
	}

	if s.Collab != nil {
		baseURI := canonical
		if idx := strings.IndexByte(baseURI, '#'); idx >= 0 {
			baseURI = baseURI[:idx]
		}
		if graph, bErr := s.Collab.ListBacklinks(ctx, sp.ID, baseURI); bErr == nil {
			out.InboundBacklinks = len(graph.Inbound)
			out.OutboundBacklinks = len(graph.Outbound)
			out.BacklinksCount = len(graph.Inbound) + len(graph.Outbound)
		}
		if comments, cErr := s.Collab.ListComments(ctx, sp.ID, baseURI); cErr == nil {
			out.CommentsCount = len(comments)
		}
	}

	if s.ExtRegistry != nil {
		if panels, pErr := s.ExtRegistry.PanelsForURI(canonical); pErr == nil && panels != nil {
			out.Panels = panels
		}
		if actions, aErr := s.ExtRegistry.ActionsForURI(canonical); aErr == nil && actions != nil {
			out.Actions = actions
		}
	}

	return out, nil
}

func (s *SearchService) resolveChunkTitleAndRoute(
	ctx context.Context,
	spaceSlug, sourceURI, headingPath, relPath, metaTitle string,
	meetingCache, convCache map[string]string,
) (string, string) {
	routeHint := fmt.Sprintf("/spaces/%s", spaceSlug)
	if relPath != "" {
		routeHint = fmt.Sprintf("/spaces/%s?file=%s", spaceSlug, relPath)
	}
	parsed, parseErr := extsdk.ParseURI(sourceURI)

	if parseErr == nil && (parsed.Kind == "meeting" || strings.Contains(parsed.Provider, "meeting")) {
		meetingID := strings.SplitN(parsed.ResourceID, "/", 2)[0]
		routeHint = fmt.Sprintf("/meetings/%s", meetingID)
		if title, ok := meetingCache[meetingID]; ok && title != "" {
			return title, routeHint
		}
		if metaTitle != "" {
			return metaTitle, routeHint
		}
		if hp := strings.TrimSpace(headingPath); hp != "" {
			return providers.StripMarkdown(hp), routeHint
		}
		return "Meeting " + providers.ShortToken(meetingID), routeHint
	}

	if parseErr == nil && (parsed.Kind == "conversation" || parsed.Kind == "message" || strings.Contains(parsed.Provider, "chat") || strings.Contains(parsed.Provider, "conversation")) {
		convID := strings.SplitN(parsed.ResourceID, "/", 2)[0]
		routeHint = fmt.Sprintf("/chat/%s", convID)
		if title, ok := convCache[convID]; ok && title != "" {
			return title, routeHint
		}
	}

	if metaTitle != "" {
		return providers.StripMarkdown(metaTitle), routeHint
	}
	if relPath != "" {
		if base := filepath.Base(relPath); base != "" && base != "." {
			return base, routeHint
		}
	}
	if hp := strings.TrimSpace(headingPath); hp != "" {
		return providers.StripMarkdown(hp), routeHint
	}
	if parseErr == nil && parsed.ResourceID != "" {
		if base := filepath.Base(parsed.ResourceID); base != "" && base != "." && base != "/" {
			if _, uuidErr := uuid.Parse(base); uuidErr != nil {
				return base, routeHint
			}
			if len(parsed.Kind) > 0 {
				return strings.ToUpper(parsed.Kind[:1]) + parsed.Kind[1:] + " " + providers.ShortToken(base), routeHint
			}
		}
	}
	return "Document", routeHint
}

func isMeetingChunk(sourceProvider, sourceKind, relPath string, parsed extsdk.ResourceURI, parseErr error) bool {
	if providers.IsInternalMeetingPath(relPath) {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(sourceKind), "meeting") ||
		strings.Contains(strings.ToLower(strings.TrimSpace(sourceProvider)), "meeting") {
		return true
	}
	return parseErr == nil && (parsed.Kind == "meeting" || strings.Contains(strings.ToLower(parsed.Provider), "meeting"))
}

func extractMeetingID(metaMeetingID, relPath string, parsed extsdk.ResourceURI, parseErr error) string {
	if metaMeetingID != "" {
		return metaMeetingID
	}
	if parseErr == nil && (parsed.Kind == "meeting" || strings.Contains(strings.ToLower(parsed.Provider), "meeting")) {
		if id := strings.TrimSpace(strings.SplitN(parsed.ResourceID, "/", 2)[0]); id != "" {
			return id
		}
	}
	return providers.ExtractMeetingIDFromRelPath(relPath)
}

func extractAnchorStartMS(anchorMeta map[string]any) int64 {
	if anchorMeta == nil {
		return 0
	}
	switch v := anchorMeta["start_ms"].(type) {
	case float64:
		if v > 0 {
			return int64(v)
		}
	case int64:
		if v > 0 {
			return v
		}
	}
	if tStr, ok := anchorMeta["t"].(string); ok {
		if ms, ok2 := parseAnchorTimeMS(tStr); ok2 && ms > 0 {
			return ms
		}
	}
	return 0
}

func parseAnchorTimeMS(raw string) (int64, bool) {
	s := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(raw), "t="))
	if s == "" {
		return 0, false
	}
	if !strings.Contains(s, ":") && !strings.ContainsAny(s, ".,") {
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil || v < 0 {
			return 0, false
		}
		return v, true
	}
	var fracMS int64
	if idx := strings.IndexAny(s, ".,"); idx >= 0 {
		frac := strings.TrimSpace(s[idx+1:])
		s = s[:idx]
		if frac != "" {
			if len(frac) > 3 {
				frac = frac[:3]
			}
			for len(frac) < 3 {
				frac += "0"
			}
			v, err := strconv.ParseInt(frac, 10, 64)
			if err != nil || v < 0 {
				return 0, false
			}
			fracMS = v
		}
	}
	if !strings.Contains(s, ":") {
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil || v < 0 {
			return 0, false
		}
		return v*1000 + fracMS, true
	}
	parts := strings.Split(s, ":")
	if len(parts) == 2 {
		m, err1 := strconv.ParseInt(parts[0], 10, 64)
		sec, err2 := strconv.ParseInt(parts[1], 10, 64)
		if err1 != nil || err2 != nil || m < 0 || sec < 0 || sec >= 60 {
			return 0, false
		}
		return (m*60+sec)*1000 + fracMS, true
	}
	if len(parts) == 3 {
		h, err1 := strconv.ParseInt(parts[0], 10, 64)
		m, err2 := strconv.ParseInt(parts[1], 10, 64)
		sec, err3 := strconv.ParseInt(parts[2], 10, 64)
		if err1 != nil || err2 != nil || err3 != nil || h < 0 || m < 0 || m >= 60 || sec < 0 || sec >= 60 {
			return 0, false
		}
		return (h*3600+m*60+sec)*1000 + fracMS, true
	}
	return 0, false
}

func extsdkPrincipalFromContext(ctx context.Context, authSvc *auth.Service) extsdk.Principal {
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		return extsdk.Principal{
			UserID: p.User.ID,
			OrgID:  p.Org.ID,
			Role:   p.User.Role,
			Scopes: append([]string(nil), p.Scopes...),
			Attrs:  p.CloneAttrs(),
		}
	}
	if authSvc == nil {
		return extsdk.Principal{
			UserID: "local-dev",
			OrgID:  defaultOrgID,
			Role:   auth.RoleOwner,
			Scopes: []string{"*"},
		}
	}
	return extsdk.Principal{}
}

func emptyGlobalSearchResult(q string) GlobalSearchResult {
	return GlobalSearchResult{
		Query:  q,
		Counts: map[string]int{},
		Groups: map[string][]GlobalSearchItem{},
		Items:  []GlobalSearchItem{},
	}
}

func parseSearchTypes(raw string) map[string]bool {
	all := map[string]bool{
		"documents": true, "tables": true, "records": true, "projects": true,
		"meetings": true, "conversations": true, "approvals": true, "workflows": true,
		"apps": true, "skills": true, "mcp_servers": true, "comments": true,
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "*" || strings.EqualFold(trimmed, "all") {
		return all
	}
	selected := make(map[string]bool)
	for _, part := range strings.Split(trimmed, ",") {
		switch strings.ToLower(strings.TrimSpace(part)) {
		case "document", "documents", "file", "files", "kb":
			selected["documents"] = true
		case "table", "tables":
			selected["tables"] = true
		case "record", "records", "table_records":
			selected["records"] = true
		case "project", "projects":
			selected["projects"] = true
		case "meeting", "meetings":
			selected["meetings"] = true
		case "conversation", "conversations", "chat":
			selected["conversations"] = true
		case "approval", "approvals":
			selected["approvals"] = true
		case "workflow", "workflows":
			selected["workflows"] = true
		case "app", "apps":
			selected["apps"] = true
		case "skill", "skills":
			selected["skills"] = true
		case "mcp", "mcp_server", "mcp_servers":
			selected["mcp_servers"] = true
		case "comment", "comments":
			selected["comments"] = true
		}
	}
	if len(selected) == 0 {
		return all
	}
	return selected
}

// ParseSearchTypes normalizes a comma-separated search types filter.
func ParseSearchTypes(raw string) map[string]bool { return parseSearchTypes(raw) }

// IsInternalMeetingPath reports whether a relative VFS path belongs to internal .meetings storage.
func IsInternalMeetingPath(relPath string) bool { return providers.IsInternalMeetingPath(relPath) }

// DocumentDedupeKey builds a canonical deduplication key for a space document hit.
func DocumentDedupeKey(spaceID, relPath, sourceURI string) string {
	return providers.DocumentDedupeKey(spaceID, relPath, sourceURI)
}

// StripMarkdown removes common markdown syntax for clean search snippets.
func StripMarkdown(s string) string { return providers.StripMarkdown(s) }
