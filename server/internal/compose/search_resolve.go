package compose

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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

// SearchService orchestrates permission-first federated search and universal fdb:// resolution
// across core and optional modules with zero direct pgxpool SQL.
type SearchService struct {
	Auth          *auth.Service
	Store         storage.Store
	KBVFS         *kb.VFSService
	KBSearch      *kb.SearchService
	KBEmbedder    *kb.GatewayEmbedder
	Tables        *tables.Store
	Approvals     *approvals.Service
	Conversations *conversations.Service
	Projects      *projects.Service
	Meetings      *meetings.Service
	Workflows     *workflows.Service
	DevStudio     *devstudio.Service
	Collab        *collab.Service
	ExtRegistry   *registry.Registry
	Container     *extruntime.Container
}

func (s *SearchService) Search(ctx context.Context, rawQuery, typesFilter, spaceSlug string, limit int) (GlobalSearchResult, error) {
	q := strings.TrimSpace(rawQuery)
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}

	var accessible []storage.Space
	if slug := strings.TrimSpace(spaceSlug); slug != "" {
		if s.Store == nil {
			return emptyGlobalSearchResult(q), nil
		}
		sp, err := s.Store.GetSpaceBySlug(ctx, slug)
		if err != nil {
			return GlobalSearchResult{}, err
		}
		if err := checkSpacePermCompose(ctx, s.Auth, sp.ID, auth.PermRead); err != nil {
			return GlobalSearchResult{}, err
		}
		accessible = []storage.Space{sp}
	} else {
		spList, err := listAccessibleSpacesCompose(ctx, s.Auth, s.Store, auth.PermRead)
		if err != nil {
			return GlobalSearchResult{}, err
		}
		accessible = spList
	}

	if len(accessible) == 0 {
		return emptyGlobalSearchResult(q), nil
	}

	allowedIDs := make([]string, 0, len(accessible))
	spaceByID := make(map[string]storage.Space, len(accessible))
	for _, sp := range accessible {
		allowedIDs = append(allowedIDs, sp.ID)
		spaceByID[sp.ID] = sp
	}
	defaultSpaceSlug := accessible[0].Slug

	enabledTypes := parseSearchTypes(typesFilter)
	perTypeLimit := limit
	if perTypeLimit > 12 {
		perTypeLimit = 12
	}

	orgID := currentOrgIDCompose(ctx)
	qLower := strings.ToLower(q)
	groups := make(map[string][]GlobalSearchItem)
	counts := make(map[string]int)

	var mu sync.Mutex
	addItem := func(groupKey string, item GlobalSearchItem) {
		mu.Lock()
		groups[groupKey] = append(groups[groupKey], item)
		counts[groupKey]++
		mu.Unlock()
	}

	// Single concurrent fan-out across ALL native sources + dynamic Cordis SearchProviders (zero Phase A/B barrier).
	var (
		wg          sync.WaitGroup
		rawKBHits   []kb.SearchHit
		meetingHits []GlobalSearchItem
		convHits    []GlobalSearchItem
		extHits     []GlobalSearchItem
	)

	// 1. Meetings (compact SQL projection with LIMIT — never transfers multi-MB transcripts/segments)
	if enabledTypes["meetings"] && s.Meetings != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			compactHits, err := s.Meetings.SearchMeetingsCompact(ctx, allowedIDs, q, perTypeLimit)
			if err != nil {
				return
			}
			local := make([]GlobalSearchItem, 0, len(compactHits))
			for _, m := range compactHits {
				spSlug := m.SpaceSlug
				if spSlug == "" {
					spSlug = spaceByID[m.SpaceID].Slug
				}
				uri := canonicalURI(spSlug, "meetings", "meeting", m.ID)
				ts := m.UpdatedAt
				local = append(local, GlobalSearchItem{
					Type:      "meeting",
					ID:        m.ID,
					URI:       uri,
					Title:     m.Title,
					Snippet:   truncateSnippet(m.Snippet, 180),
					SpaceID:   m.SpaceID,
					SpaceSlug: spSlug,
					RouteHint: fmt.Sprintf("/meetings/%s", m.ID),
					UpdatedAt: &ts,
					Meta:      map[string]any{"source": m.Source, "duration_sec": m.DurationSec},
				})
			}
			mu.Lock()
			meetingHits = local
			mu.Unlock()
		}()
	}

	// 2. Conversations (bounded window, single-space pushdown when scoped)
	if enabledTypes["conversations"] && s.Conversations != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			convLimit := perTypeLimit * 4
			if convLimit > 60 {
				convLimit = 60
			}
			filter := conversations.ListConversationsFilter{
				OrgID: orgID,
				Limit: convLimit,
			}
			if len(allowedIDs) == 1 {
				filter.SpaceID = allowedIDs[0]
			}
			convs, err := s.Conversations.ListConversations(ctx, filter)
			if err != nil {
				return
			}
			local := make([]GlobalSearchItem, 0, perTypeLimit)
			for _, c := range convs {
				sp, ok := spaceByID[c.SpaceID]
				if !ok {
					continue
				}
				if qLower != "" && !matchesAny(qLower, c.Title, c.SummaryText) {
					continue
				}
				uri := canonicalURI(sp.Slug, "conversations", "conversation", c.ID)
				ts := c.UpdatedAt
				local = append(local, GlobalSearchItem{
					Type:      "conversation",
					ID:        c.ID,
					URI:       uri,
					Title:     c.Title,
					Snippet:   truncateSnippet(c.SummaryText, 180),
					SpaceID:   c.SpaceID,
					SpaceSlug: sp.Slug,
					RouteHint: fmt.Sprintf("/chat/%s", c.ID),
					UpdatedAt: &ts,
					Meta:      map[string]any{"kind": c.Kind, "mode": c.Mode},
				})
				if len(local) >= perTypeLimit {
					break
				}
			}
			mu.Lock()
			convHits = local
			mu.Unlock()
		}()
	}

	// 3. Documents / KB chunks (concurrent with Meetings & Conversations; skips 400ms EmbedQuery when pgvector is absent)
	if enabledTypes["documents"] && s.KBSearch != nil && q != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			searchIn := kb.SearchInput{
				AllowedSpaceIDs: allowedIDs,
				Query:           q,
				TopK:            perTypeLimit * 2,
			}
			if s.KBEmbedder != nil && s.KBSearch.HasPGVector(ctx) {
				scopeSpace := ""
				if len(allowedIDs) == 1 {
					scopeSpace = allowedIDs[0]
				}
				embCtx, cancelEmb := context.WithTimeout(ctx, 400*time.Millisecond)
				vec, model, dim, ok := s.KBEmbedder.EmbedQuery(embCtx, orgID, scopeSpace, q)
				cancelEmb()
				if ok {
					searchIn.QueryEmbedding = vec
					searchIn.EmbeddingModel = model
					searchIn.EmbeddingDim = dim
				}
			}
			if hits, err := s.KBSearch.Search(ctx, searchIn); err == nil {
				mu.Lock()
				rawKBHits = hits
				mu.Unlock()
			}
		}()
	}

	// 4. Tables
	if enabledTypes["tables"] && s.Tables != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			filter := tables.ListTablesFilter{OrgID: orgID}
			if len(allowedIDs) == 1 {
				filter.SpaceID = allowedIDs[0]
			}
			if tbls, err := s.Tables.ListTables(ctx, filter); err == nil {
				n := 0
				for _, t := range tbls {
					sp, ok := spaceByID[t.SpaceID]
					if !ok {
						continue
					}
					if qLower != "" && !matchesAny(qLower, t.Name, t.Slug, t.Description) {
						continue
					}
					uri := canonicalURI(sp.Slug, "tables", "table", t.ID)
					ts := t.UpdatedAt
					addItem("tables", GlobalSearchItem{
						Type:      "table",
						ID:        t.ID,
						URI:       uri,
						Title:     t.Name,
						Snippet:   truncateSnippet(t.Description, 180),
						SpaceID:   t.SpaceID,
						SpaceSlug: sp.Slug,
						RouteHint: fmt.Sprintf("/tables/%s", t.ID),
						UpdatedAt: &ts,
						Meta:      map[string]any{"slug": t.Slug},
					})
					n++
					if n >= perTypeLimit {
						break
					}
				}
			}
		}()
	}

	// 5. Table records (via storage.ExtendedStore — zero direct pgxpool in compose)
	if enabledTypes["records"] && q != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if ext, ok := s.Store.(storage.ExtendedStore); ok {
				canSensitive := canViewSensitiveCompose(ctx, s.Auth)
				if hits, err := ext.SearchTableRecords(ctx, allowedIDs, q, perTypeLimit, canSensitive); err == nil {
					for _, h := range hits {
						sp := spaceByID[h.SpaceID]
						snippet := summarizeRecordData(h.Data, 180)
						if !canSensitive && !strings.Contains(strings.ToLower(snippet), qLower) {
							continue
						}
						uri := canonicalURI(sp.Slug, "tables", "record", h.TableID+"/"+h.RecordID)
						ts := h.UpdatedAt
						addItem("records", GlobalSearchItem{
							Type:      "record",
							ID:        h.RecordID,
							URI:       uri,
							Title:     fmt.Sprintf("%s #%d", h.TableName, h.AutoNumber),
							Snippet:   snippet,
							SpaceID:   h.SpaceID,
							SpaceSlug: sp.Slug,
							RouteHint: fmt.Sprintf("/tables/%s?record=%s", h.TableID, h.RecordID),
							UpdatedAt: &ts,
							Meta:      map[string]any{"table_id": h.TableID, "table_slug": h.TableSlug, "auto_number": h.AutoNumber},
						})
					}
				}
			}
		}()
	}

	// 6. Projects
	if enabledTypes["projects"] && s.Projects != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			projFilter := projects.ListProjectsFilter{OrgID: orgID}
			if s.Auth != nil {
				if p, ok := auth.PrincipalFromContext(ctx); ok {
					projFilter.UserID = p.User.ID
					projFilter.UserRole = p.User.Role
					projFilter.SpacePerm = auth.PermRead
				}
			}
			if projs, err := s.Projects.ListProjects(ctx, projFilter); err == nil {
				n := 0
				for _, p := range projs {
					sp, ok := spaceByID[p.SpaceID]
					if !ok {
						continue
					}
					if qLower != "" && !matchesAny(qLower, p.Name, p.Slug, p.BriefMD) {
						continue
					}
					uri := canonicalURI(sp.Slug, "projects", "project", p.ID)
					ts := p.UpdatedAt
					addItem("projects", GlobalSearchItem{
						Type:      "project",
						ID:        p.ID,
						URI:       uri,
						Title:     p.Name,
						Snippet:   truncateSnippet(p.BriefMD, 180),
						SpaceID:   p.SpaceID,
						SpaceSlug: sp.Slug,
						RouteHint: fmt.Sprintf("/projects/%s", p.ID),
						UpdatedAt: &ts,
						Meta:      map[string]any{"slug": p.Slug, "status": p.Status, "visibility": p.Visibility},
					})
					n++
					if n >= perTypeLimit {
						break
					}
				}
			}
		}()
	}

	// 7. Workflows
	if enabledTypes["workflows"] && s.Workflows != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if wfs, err := s.Workflows.ListWorkflows(ctx, workflows.ListWorkflowsFilter{OrgID: orgID}); err == nil {
				n := 0
				for _, w := range wfs {
					spSlug := defaultSpaceSlug
					if w.SpaceID != "" {
						sp, ok := spaceByID[w.SpaceID]
						if !ok {
							continue
						}
						spSlug = sp.Slug
					}
					if qLower != "" && !matchesAny(qLower, w.Name, w.Description, w.TriggerType) {
						continue
					}
					uri := canonicalURI(spSlug, "workflows", "workflow", w.ID)
					ts := w.UpdatedAt
					addItem("workflows", GlobalSearchItem{
						Type:      "workflow",
						ID:        w.ID,
						URI:       uri,
						Title:     w.Name,
						Snippet:   truncateSnippet(w.Description, 180),
						SpaceID:   w.SpaceID,
						SpaceSlug: spSlug,
						RouteHint: fmt.Sprintf("/workflows/%s", w.ID),
						UpdatedAt: &ts,
						Meta:      map[string]any{"enabled": w.Enabled, "trigger_type": w.TriggerType},
					})
					n++
					if n >= perTypeLimit {
						break
					}
				}
			}
		}()
	}

	// 8. Apps, Skills & MCP Servers (Dev Studio)
	if s.DevStudio != nil && (enabledTypes["apps"] || enabledTypes["skills"] || enabledTypes["mcp_servers"]) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if enabledTypes["apps"] {
				if apps, err := s.DevStudio.ListApps(ctx, devstudio.ListAppsFilter{OrgID: orgID}); err == nil {
					n := 0
					for _, a := range apps {
						spSlug := defaultSpaceSlug
						if a.SpaceID != "" {
							sp, ok := spaceByID[a.SpaceID]
							if !ok {
								continue
							}
							spSlug = sp.Slug
						}
						appDesc := ""
						if a.Manifest != nil {
							if d, ok := a.Manifest["description"].(string); ok {
								appDesc = d
							}
						}
						if qLower != "" && !matchesAny(qLower, a.Name, a.Slug, appDesc, a.Kind) {
							continue
						}
						uri := canonicalURI(spSlug, "devstudio", "app", a.ID)
						ts := a.UpdatedAt
						addItem("apps", GlobalSearchItem{
							Type:      "app",
							ID:        a.ID,
							URI:       uri,
							Title:     a.Name,
							Snippet:   truncateSnippet(appDesc, 180),
							SpaceID:   a.SpaceID,
							SpaceSlug: spSlug,
							RouteHint: fmt.Sprintf("/dev-studio?app=%s", a.ID),
							UpdatedAt: &ts,
							Meta:      map[string]any{"slug": a.Slug, "kind": a.Kind, "enabled": a.Enabled},
						})
						n++
						if n >= perTypeLimit {
							break
						}
					}
				}
			}
			if enabledTypes["skills"] {
				if skills, err := s.DevStudio.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: orgID, Limit: 100}); err == nil {
					n := 0
					for _, sk := range skills {
						if qLower != "" && !matchesAny(qLower, sk.Name, sk.Slug, sk.Description) {
							continue
						}
						uri := canonicalURI(defaultSpaceSlug, "devstudio", "skill", sk.ID)
						ts := sk.UpdatedAt
						addItem("skills", GlobalSearchItem{
							Type:      "skill",
							ID:        sk.ID,
							URI:       uri,
							Title:     sk.Name,
							Snippet:   truncateSnippet(sk.Description, 180),
							SpaceSlug: defaultSpaceSlug,
							RouteHint: fmt.Sprintf("/dev-studio?tab=skills&skill=%s", sk.ID),
							UpdatedAt: &ts,
							Meta:      map[string]any{"slug": sk.Slug, "version": sk.Version, "enabled": sk.Enabled},
						})
						n++
						if n >= perTypeLimit {
							break
						}
					}
				}
			}
			if enabledTypes["mcp_servers"] {
				if srvs, err := s.DevStudio.ListMCPServers(ctx, devstudio.ListMCPServersFilter{OrgID: orgID, Limit: 100}); err == nil {
					n := 0
					for _, srv := range srvs {
						if qLower != "" && !matchesAny(qLower, srv.Name, srv.Slug, srv.EndpointURL, srv.Transport) {
							continue
						}
						uri := canonicalURI(defaultSpaceSlug, "devstudio", "mcp", srv.ID)
						ts := srv.UpdatedAt
						addItem("mcp_servers", GlobalSearchItem{
							Type:      "mcp_server",
							ID:        srv.ID,
							URI:       uri,
							Title:     srv.Name,
							Snippet:   truncateSnippet(srv.EndpointURL, 180),
							SpaceSlug: defaultSpaceSlug,
							RouteHint: fmt.Sprintf("/dev-studio?tab=skills&mcp=%s", srv.ID),
							UpdatedAt: &ts,
							Meta:      map[string]any{"slug": srv.Slug, "transport": srv.Transport, "enabled": srv.Enabled},
						})
						n++
						if n >= perTypeLimit {
							break
						}
					}
				}
			}
		}()
	}

	// 9. Approvals
	if enabledTypes["approvals"] && s.Approvals != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			isAdminOrOwner := s.Auth == nil
			if !isAdminOrOwner {
				if p, ok := auth.PrincipalFromContext(ctx); ok && (p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin) {
					isAdminOrOwner = true
				}
			}
			explicitSpace := strings.TrimSpace(spaceSlug) != ""
			if apvs, err := s.Approvals.List(ctx, approvals.ListFilter{
				OrgID: orgID,
				Limit: 100,
			}); err == nil {
				n := 0
				for _, apv := range apvs {
					spSlug := defaultSpaceSlug
					if apv.SpaceID != "" {
						sp, ok := spaceByID[apv.SpaceID]
						if !ok {
							continue
						}
						spSlug = sp.Slug
					} else if explicitSpace || !isAdminOrOwner {
						continue
					}
					title, snippet, searchText := extractApprovalSearchText(apv)
					if qLower != "" && !matchesAny(qLower, title, apv.Kind, apv.Status, snippet, searchText, apv.DecisionNote) {
						continue
					}
					uri := canonicalURI(spSlug, "approvals", "approval", apv.ID)
					ts := apv.UpdatedAt
					if ts.IsZero() {
						ts = apv.CreatedAt
					}
					addItem("approvals", GlobalSearchItem{
						Type:      "approval",
						ID:        apv.ID,
						URI:       uri,
						Title:     title,
						Snippet:   snippet,
						SpaceID:   apv.SpaceID,
						SpaceSlug: spSlug,
						RouteHint: fmt.Sprintf("/approvals/%s", apv.ID),
						UpdatedAt: &ts,
						Meta:      map[string]any{"kind": apv.Kind, "status": apv.Status, "risk_level": apv.RiskLevel},
					})
					n++
					if n >= perTypeLimit {
						break
					}
				}
			}
		}()
	}

	// 10. Comments (bounded SQL search across allowed spaces — zero unbounded per-space scans)
	if enabledTypes["comments"] && s.Collab != nil && q != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cms, err := s.Collab.SearchComments(ctx, allowedIDs, q, perTypeLimit*2)
			if err != nil {
				return
			}
			n := 0
			for _, cm := range cms {
				sp, ok := spaceByID[cm.SpaceID]
				if !ok {
					continue
				}
				if s.Projects != nil && s.Auth != nil && s.checkCollabURIProjectAccess(ctx, cm.TargetURI, false) != nil {
					continue
				}
				ts := cm.CreatedAt
				authorLabel := cm.AuthorName
				if authorLabel == "" {
					authorLabel = "Member"
				}
				addItem("comments", GlobalSearchItem{
					Type:      "comment",
					ID:        cm.ID,
					URI:       cm.TargetURI,
					Title:     fmt.Sprintf("%s: %s", authorLabel, truncateSnippet(cm.Body, 64)),
					Snippet:   truncateSnippet(cm.Body, 180),
					SpaceID:   cm.SpaceID,
					SpaceSlug: sp.Slug,
					UpdatedAt: &ts,
					Meta:      map[string]any{"author_name": authorLabel, "resolved": cm.ResolvedAt != nil},
				})
				n++
				if n >= perTypeLimit {
					break
				}
			}
		}()
	}

	// 11. Dynamic Cordis CapSearchProvider plugins (concurrent fan-out)
	if s.Container != nil && q != "" {
		if providers := extruntime.Lookup(s.Container, extruntime.CapSearchProvider); len(providers) > 0 {
			allowedSlugs := make([]string, 0, len(accessible))
			spaceBySlug := make(map[string]storage.Space, len(accessible))
			for _, sp := range accessible {
				allowedSlugs = append(allowedSlugs, sp.Slug)
				spaceBySlug[sp.Slug] = sp
			}
			extPrincipal := extsdkPrincipalFromContext(ctx, s.Auth)
			searchQ := extsdk.SearchQuery{
				Query:      q,
				SpaceSlugs: allowedSlugs,
				Limit:      perTypeLimit,
			}
			for _, prov := range providers {
				provider := prov
				wg.Add(1)
				go func() {
					defer wg.Done()
					resp, err := provider.Search(ctx, extPrincipal, searchQ)
					if err != nil || resp == nil {
						return
					}
					local := make([]GlobalSearchItem, 0, len(resp.Hits))
					for _, h := range resp.Hits {
						if h.SpaceSlug != "" {
							if _, ok := spaceBySlug[h.SpaceSlug]; !ok {
								continue
							}
						}
						sp := spaceBySlug[h.SpaceSlug]
						var ts *time.Time
						if !h.UpdatedAt.IsZero() {
							t := h.UpdatedAt
							ts = &t
						}
						kind := h.Kind
						if kind == "" {
							kind = "extension"
						}
						meta := h.Metadata
						if meta == nil {
							meta = map[string]any{}
						}
						meta["provider"] = h.Provider
						local = append(local, GlobalSearchItem{
							Type:      kind,
							ID:        h.URI,
							URI:       h.URI,
							Title:     h.Title,
							Snippet:   truncateSnippet(h.Snippet, 200),
							SpaceID:   sp.ID,
							SpaceSlug: h.SpaceSlug,
							Score:     h.Score,
							UpdatedAt: ts,
							Meta:      meta,
						})
					}
					if len(local) > 0 {
						mu.Lock()
						extHits = append(extHits, local...)
						mu.Unlock()
					}
				}()
			}
		}
	}

	wg.Wait()

	// Post-merge deduplication pass (zero serial I/O barrier): record direct meetings & conversations first,
	// then merge KB hits & dynamic plugin hits while deduping cross-referenced meeting/conversation chunks.
	seenMeetingIDs := make(map[string]bool, len(meetingHits))
	seenMeetingTitles := make(map[string]bool, len(meetingHits))
	for _, m := range meetingHits {
		seenMeetingIDs[m.ID] = true
		if titleKey := normalizeDedupeKey(m.SpaceID, m.Title); titleKey != "" {
			seenMeetingTitles[titleKey] = true
		}
		groups["meetings"] = append(groups["meetings"], m)
		counts["meetings"]++
	}
	seenConvIDs := make(map[string]bool, len(convHits))
	for _, c := range convHits {
		seenConvIDs[c.ID] = true
		groups["conversations"] = append(groups["conversations"], c)
		counts["conversations"]++
	}

	seenDocKeys := make(map[string]bool, len(rawKBHits))
	if len(rawKBHits) > 0 {
		meetingTitleCache := make(map[string]string)
		convTitleCache := make(map[string]string)
		docAdded := 0
		for _, h := range rawKBHits {
			if docAdded >= perTypeLimit {
				break
			}
			sp := spaceByID[h.SpaceID]
			relPath := ""
			metaTitle := ""
			metaMeetingID := ""
			if h.AnchorMeta != nil {
				if rp, ok := h.AnchorMeta["rel_path"].(string); ok {
					relPath = strings.TrimSpace(rp)
				}
				if mt, ok := h.AnchorMeta["title"].(string); ok && strings.TrimSpace(mt) != "" {
					metaTitle = strings.TrimSpace(mt)
				} else if mt, ok := h.AnchorMeta["meeting_title"].(string); ok && strings.TrimSpace(mt) != "" {
					metaTitle = strings.TrimSpace(mt)
				}
				if mid, ok := h.AnchorMeta["meeting_id"].(string); ok && strings.TrimSpace(mid) != "" {
					metaMeetingID = strings.TrimSpace(mid)
				}
			}
			title, routeHint := s.resolveChunkTitleAndRoute(ctx, sp.Slug, h, relPath, metaTitle, meetingTitleCache, convTitleCache)
			parsed, parseErr := extsdk.ParseURI(h.SourceURI)

			if isMeetingChunkHit(h, relPath, parsed, parseErr) {
				meetingID := extractMeetingIDFromHit(metaMeetingID, relPath, parsed, parseErr)
				titleKey := normalizeDedupeKey(h.SpaceID, title)
				dupMeeting := (meetingID != "" && seenMeetingIDs[meetingID]) || (titleKey != "" && seenMeetingTitles[titleKey])
				if !dupMeeting {
					if meetingID != "" {
						seenMeetingIDs[meetingID] = true
					}
					if titleKey != "" {
						seenMeetingTitles[titleKey] = true
					}
				}
				if dupMeeting {
					continue
				}
				if enabledTypes["meetings"] && meetingID != "" && counts["meetings"] < perTypeLimit {
					uri := canonicalURI(sp.Slug, "meetings", "meeting", meetingID)
					mRouteHint := fmt.Sprintf("/meetings/%s", meetingID)
					var startMS int64
					if h.AnchorMeta != nil {
						switch v := h.AnchorMeta["start_ms"].(type) {
						case float64:
							if v > 0 {
								startMS = int64(v)
							}
						case int64:
							if v > 0 {
								startMS = v
							}
						}
						if startMS == 0 {
							if tStr, ok := h.AnchorMeta["t"].(string); ok {
								if ms, ok2 := meetings.ParseAnchorTimeMS(tStr); ok2 && ms > 0 {
									startMS = ms
								}
							}
						}
					}
					if startMS > 0 {
						uri = fmt.Sprintf("%s#t=%d", uri, startMS)
						mRouteHint = fmt.Sprintf("/meetings/%s?t=%d", meetingID, startMS)
					}
					groups["meetings"] = append(groups["meetings"], GlobalSearchItem{
						Type:      "meeting",
						ID:        meetingID,
						URI:       uri,
						Title:     title,
						Snippet:   truncateSnippet(h.Snippet, 180),
						SpaceID:   h.SpaceID,
						SpaceSlug: sp.Slug,
						RouteHint: mRouteHint,
						Score:     h.Score,
						Meta: map[string]any{
							"source_provider": h.SourceProvider,
							"source_kind":     h.SourceKind,
							"start_ms":        startMS,
						},
					})
					counts["meetings"]++
					continue
				}
				if isInternalMeetingPath(relPath) && enabledTypes["meetings"] {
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

			docKey := documentDedupeKey(h.SpaceID, relPath, h.SourceURI)
			if docKey != "" {
				if seenDocKeys[docKey] {
					continue
				}
				seenDocKeys[docKey] = true
			}

			groups["documents"] = append(groups["documents"], GlobalSearchItem{
				Type:      "document",
				ID:        h.ChunkID,
				URI:       h.SourceURI,
				Title:     title,
				Snippet:   truncateSnippet(h.Snippet, 200),
				SpaceID:   h.SpaceID,
				SpaceSlug: sp.Slug,
				RouteHint: routeHint,
				Score:     h.Score,
				Meta: map[string]any{
					"source_provider": h.SourceProvider,
					"source_kind":     h.SourceKind,
					"rel_path":        relPath,
					"anchor_meta":     h.AnchorMeta,
				},
			})
			counts["documents"]++
			docAdded++
		}
	}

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
	}, nil
}

// Resolve resolves a canonical fdb:// URI across all domains.
func (s *SearchService) Resolve(ctx context.Context, rawURI string) (ResolvedResource, error) {
	parsed, err := extsdk.ParseURI(strings.TrimSpace(rawURI))
	if err != nil {
		return ResolvedResource{}, fmt.Errorf("%w: %v", storage.ErrInvalid, err)
	}
	if s.Store == nil {
		return ResolvedResource{}, errors.New("storage service unavailable")
	}
	sp, err := s.Store.GetSpaceBySlug(ctx, parsed.Space)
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
	orgID := currentOrgIDCompose(ctx)

	switch {
	case (parsed.Provider == "vfs" || parsed.Provider == "kb") && parsed.Kind == "file":
		s.resolveVFSFile(ctx, sp, parsed, &out)
	case parsed.Provider == "tables" && parsed.Kind == "table":
		if s.Tables != nil {
			if tws, tErr := s.Tables.GetTableWithSchema(ctx, parsed.ResourceID); tErr == nil && tws.Table.SpaceID == sp.ID {
				out.Found = true
				out.Title = tws.Table.Name
				out.Snippet = truncateSnippet(tws.Table.Description, 220)
				out.RouteHint = fmt.Sprintf("/tables/%s", tws.Table.ID)
				out.Metadata = map[string]any{
					"table_id":    tws.Table.ID,
					"slug":        tws.Table.Slug,
					"field_count": len(tws.Fields),
					"view_count":  len(tws.Views),
				}
			}
		}
	case parsed.Provider == "tables" && parsed.Kind == "record":
		if s.Tables != nil {
			parts := strings.SplitN(parsed.ResourceID, "/", 2)
			if len(parts) == 2 {
				if rec, rErr := s.Tables.GetRecord(ctx, parts[0], parts[1], canViewSensitiveCompose(ctx, s.Auth)); rErr == nil && rec.SpaceID == sp.ID {
					out.Found = true
					out.Title = fmt.Sprintf("Record #%d", rec.AutoNumber)
					out.Snippet = summarizeRecordData(rec.Data, 220)
					out.RouteHint = fmt.Sprintf("/tables/%s?record=%s", rec.TableID, rec.ID)
					out.Metadata = map[string]any{
						"table_id":    rec.TableID,
						"record_id":   rec.ID,
						"auto_number": rec.AutoNumber,
						"data":        rec.Data,
						"computed":    rec.Computed,
					}
				}
			}
		}
	case (parsed.Provider == "projects" || parsed.Provider == "ext:projects") && parsed.Kind == "project":
		if s.Projects != nil {
			if proj, pErr := s.Projects.GetProject(ctx, parsed.ResourceID); pErr == nil && proj.SpaceID == sp.ID {
				if err := s.checkProjectAccess(ctx, proj, false); err != nil {
					return ResolvedResource{}, err
				}
				out.Found = true
				out.Title = proj.Name
				out.Snippet = truncateSnippet(proj.BriefMD, 220)
				out.RouteHint = fmt.Sprintf("/projects/%s", proj.ID)
				out.Metadata = map[string]any{
					"project_id": proj.ID,
					"slug":       proj.Slug,
					"status":     proj.Status,
					"visibility": proj.Visibility,
				}
			}
		}
	case (parsed.Provider == "projects" || parsed.Provider == "ext:projects") && parsed.Kind == "memory":
		if s.Projects != nil {
			if mem, mErr := s.Projects.GetMemoryByID(ctx, parsed.ResourceID); mErr == nil {
				if proj, pErr := s.Projects.GetProject(ctx, mem.ProjectID); pErr == nil && proj.SpaceID == sp.ID {
					if err := s.checkProjectAccess(ctx, proj, false); err != nil {
						return ResolvedResource{}, err
					}
					out.Found = true
					out.Title = mem.Title
					out.Snippet = truncateSnippet(mem.ContentMD, 220)
					out.RouteHint = fmt.Sprintf("/projects/%s?tab=memories&memory=%s", proj.ID, mem.ID)
					out.Metadata = map[string]any{
						"project_id": proj.ID,
						"memory_id":  mem.ID,
						"kind":       mem.Kind,
						"status":     mem.Status,
						"stale":      mem.Stale,
						"version":    mem.Version,
					}
				}
			}
		}
	case (parsed.Provider == "meetings" || parsed.Provider == "ext:meetings") && parsed.Kind == "meeting":
		if s.Meetings != nil {
			if m, mErr := s.Meetings.GetMeeting(ctx, parsed.ResourceID); mErr == nil && m.SpaceID == sp.ID {
				out.Found = true
				out.Title = m.Title
				snip := m.EnhancedMD
				if snip == "" {
					snip = m.UserNotesMD
				}
				if snip == "" {
					snip = m.TranscriptMD
				}
				out.Snippet = truncateSnippet(snip, 220)
				routeHint := fmt.Sprintf("/meetings/%s", m.ID)
				meta := map[string]any{
					"meeting_id":   m.ID,
					"source":       m.Source,
					"status":       m.Status,
					"duration_sec": m.DurationSec,
				}
				if parsed.Anchor != "" {
					meta["anchor"] = parsed.Anchor
					if ms, ok := meetings.ParseAnchorTimeMS(parsed.Anchor); ok {
						meta["t_ms"] = ms
						routeHint = fmt.Sprintf("/meetings/%s?t=%d", m.ID, ms)
					}
				}
				out.RouteHint = routeHint
				out.Metadata = meta
			}
		}
	case (parsed.Provider == "conversations" || parsed.Provider == "chat" || parsed.Provider == "conv") && parsed.Kind == "conversation":
		if s.Conversations != nil {
			if c, cErr := s.Conversations.GetConversation(ctx, parsed.ResourceID); cErr == nil && c.SpaceID == sp.ID {
				if c.ProjectID != "" && s.Projects != nil {
					if proj, pErr := s.Projects.GetProject(ctx, c.ProjectID); pErr == nil {
						if err := s.checkProjectAccess(ctx, proj, false); err != nil {
							return ResolvedResource{}, err
						}
					}
				}
				out.Found = true
				out.Title = c.Title
				out.Snippet = truncateSnippet(c.SummaryText, 220)
				out.RouteHint = fmt.Sprintf("/chat/%s", c.ID)
				out.Metadata = map[string]any{
					"conversation_id": c.ID,
					"project_id":      c.ProjectID,
					"kind":            c.Kind,
					"mode":            c.Mode,
				}
			}
		}
	case parsed.Provider == "workflows" && parsed.Kind == "workflow":
		if s.Workflows != nil {
			if wf, wErr := s.Workflows.GetWorkflow(ctx, parsed.ResourceID); wErr == nil && wf.OrgID == orgID {
				out.Found = true
				out.Title = wf.Name
				out.Snippet = truncateSnippet(wf.Description, 220)
				out.RouteHint = fmt.Sprintf("/workflows/%s", wf.ID)
				out.Metadata = map[string]any{
					"workflow_id":  wf.ID,
					"enabled":      wf.Enabled,
					"trigger_type": wf.TriggerType,
				}
			}
		}
	case parsed.Provider == "approvals" && (parsed.Kind == "approval" || parsed.Kind == "request"):
		if s.Approvals != nil {
			if apv, aErr := s.Approvals.Get(ctx, parsed.ResourceID); aErr == nil && apv.OrgID == orgID && (apv.SpaceID == "" || apv.SpaceID == sp.ID) {
				apvTitle, apvSnippet, _ := extractApprovalSearchText(apv)
				out.Found = true
				out.Title = apvTitle
				out.Snippet = apvSnippet
				out.RouteHint = fmt.Sprintf("/approvals/%s", apv.ID)
				out.Metadata = map[string]any{
					"approval_id": apv.ID,
					"kind":        apv.Kind,
					"status":      apv.Status,
				}
			}
		}
	case (parsed.Provider == "devstudio" || parsed.Provider == "apps") && parsed.Kind == "app":
		if s.DevStudio != nil {
			if app, aErr := s.DevStudio.GetApp(ctx, orgID, parsed.ResourceID); aErr == nil {
				appDesc := ""
				if app.Manifest != nil {
					if d, ok := app.Manifest["description"].(string); ok {
						appDesc = d
					}
				}
				out.Found = true
				out.Title = app.Name
				out.Snippet = truncateSnippet(appDesc, 220)
				out.RouteHint = fmt.Sprintf("/dev-studio?app=%s", app.ID)
				out.Metadata = map[string]any{
					"app_id":  app.ID,
					"slug":    app.Slug,
					"kind":    app.Kind,
					"enabled": app.Enabled,
				}
			}
		}
	default:
		// Check dynamically provided Cordis CapResourceResolver plugins first.
		if s.Container != nil {
			extPrincipal := extsdkPrincipalFromContext(ctx, s.Auth)
			for _, resolver := range extruntime.Lookup(s.Container, extruntime.CapResourceResolver) {
				if !resolver.CanResolve(parsed) {
					continue
				}
				if rr, rErr := resolver.ResolveResource(ctx, extPrincipal, parsed); rErr == nil && rr != nil {
					out.Found = true
					out.Title = rr.Title
					out.Snippet = truncateSnippet(rr.Summary, 220)
					if rr.Kind != "" {
						out.Kind = rr.Kind
					}
					if rr.Metadata != nil {
						out.Metadata = rr.Metadata
					}
					break
				}
			}
		}
		if !out.Found {
			if ext, ok := s.Store.(storage.ExtendedStore); ok {
				baseURI := canonical
				if idx := strings.IndexByte(baseURI, '#'); idx >= 0 {
					baseURI = baseURI[:idx]
				}
				if content, meta, found := ext.LookupDocumentChunkByURI(ctx, sp.ID, canonical, baseURI); found {
					out.Found = true
					out.Title = parsed.ResourceID
					out.Snippet = truncateSnippet(content, 220)
					out.RouteHint = fmt.Sprintf("/spaces/%s", sp.Slug)
					if meta != nil {
						out.Metadata = meta
					}
				}
			}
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

func (s *SearchService) resolveVFSFile(ctx context.Context, sp storage.Space, parsed extsdk.ResourceURI, out *ResolvedResource) {
	var fileID, relPath, mimeType, sha, refStatus string
	var sizeBytes int64
	found := false

	if ext, ok := s.Store.(storage.ExtendedStore); ok {
		if meta, ok2 := ext.LookupSpaceFile(ctx, sp.ID, parsed.ResourceID); ok2 && meta != nil {
			found = true
			fileID = meta.ID
			relPath = meta.RelPath
			mimeType = meta.MimeType
			sizeBytes = meta.SizeBytes
			sha = meta.SHA256
			refStatus = meta.RefineryStatus
		}
	}

	if !found && s.KBVFS != nil {
		vfsTarget := parsed.ResourceID
		if unesc, uErr := url.PathUnescape(vfsTarget); uErr == nil && unesc != "" {
			vfsTarget = unesc
		}
		if fc, err := s.KBVFS.ReadTextFile(ctx, sp.Slug, vfsTarget); err == nil {
			found = true
			relPath = fc.RelPath
			mimeType = fc.MimeType
			sizeBytes = fc.SizeBytes
			out.Snippet = truncateSnippet(fc.Content, 240)
		}
	}

	if !found {
		return
	}

	out.Found = true
	out.Title = filepath.Base(relPath)
	route := fmt.Sprintf("/spaces/%s?file=%s", sp.Slug, relPath)
	if parsed.Anchor != "" {
		route += "#" + parsed.Anchor
	}
	out.RouteHint = route
	out.Metadata = map[string]any{
		"file_id":         fileID,
		"rel_path":        relPath,
		"mime_type":       mimeType,
		"size_bytes":      sizeBytes,
		"sha256":          sha,
		"refinery_status": refStatus,
		"anchor":          parsed.Anchor,
	}

	if out.Snippet == "" && s.KBVFS != nil && strings.HasPrefix(mimeType, "text/") && sizeBytes <= 256*1024 {
		if raw, _, err := s.KBVFS.ReadFile(ctx, sp.Slug, relPath); err == nil {
			out.Snippet = truncateSnippet(string(raw), 240)
		}
	}
}

func (s *SearchService) resolveCallerSpacePerm(ctx context.Context, spaceID string) (string, string, string, error) {
	if s.Auth == nil {
		return "local-dev", auth.RoleOwner, auth.PermAdmin, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return "", "", "", auth.ErrUnauthorized
	}
	perm, err := s.Auth.EffectiveSpacePerm(ctx, p.User.ID, spaceID)
	if err != nil {
		return "", "", "", err
	}
	if perm == "" || perm == auth.PermNone {
		return p.User.ID, p.User.Role, "", auth.ErrForbidden
	}
	return p.User.ID, p.User.Role, perm, nil
}

func extsdkPrincipalFromContext(ctx context.Context, authSvc *auth.Service) extsdk.Principal {
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		return extsdk.Principal{
			UserID: p.User.ID,
			OrgID:  p.Org.ID,
			Role:   p.User.Role,
			Scopes: append([]string(nil), p.Scopes...),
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

func (s *SearchService) checkProjectAccess(ctx context.Context, proj *projects.Project, write bool) error {
	if proj == nil {
		return projects.ErrNotFound
	}
	userID, userRole, spacePerm, err := s.resolveCallerSpacePerm(ctx, proj.SpaceID)
	if err != nil {
		return err
	}
	if s.Auth == nil {
		return nil
	}
	var allowed bool
	if write {
		allowed, err = s.Projects.CanWriteProject(ctx, userID, userRole, spacePerm, proj.ID)
	} else {
		allowed, err = s.Projects.CanReadProject(ctx, userID, userRole, spacePerm, proj.ID)
	}
	if err != nil {
		return err
	}
	if !allowed {
		return auth.ErrForbidden
	}
	return nil
}

func (s *SearchService) checkCollabURIProjectAccess(ctx context.Context, rawURI string, write bool) error {
	if s.Projects == nil || strings.TrimSpace(rawURI) == "" {
		return nil
	}
	parsed, err := extsdk.ParseURI(strings.TrimSpace(rawURI))
	if err != nil {
		return nil
	}
	if parsed.Provider != "projects" && parsed.Provider != "ext:projects" {
		return nil
	}
	switch parsed.Kind {
	case "project":
		proj, pErr := s.Projects.GetProject(ctx, parsed.ResourceID)
		if pErr != nil {
			if errors.Is(pErr, projects.ErrNotFound) {
				return nil
			}
			return pErr
		}
		return s.checkProjectAccess(ctx, proj, write)
	case "memory":
		mem, mErr := s.Projects.GetMemoryByID(ctx, parsed.ResourceID)
		if mErr != nil {
			if errors.Is(mErr, projects.ErrNotFound) {
				return nil
			}
			return mErr
		}
		proj, pErr := s.Projects.GetProject(ctx, mem.ProjectID)
		if pErr != nil {
			if errors.Is(pErr, projects.ErrNotFound) {
				return nil
			}
			return pErr
		}
		return s.checkProjectAccess(ctx, proj, write)
	default:
		return nil
	}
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

func matchesAny(qLower string, fields ...string) bool {
	for _, f := range fields {
		if f != "" && strings.Contains(strings.ToLower(f), qLower) {
			return true
		}
	}
	return false
}

func canonicalURI(spaceSlug, provider, kind, resourceID string) string {
	return (extsdk.ResourceURI{
		Space:      spaceSlug,
		Provider:   provider,
		Kind:       kind,
		ResourceID: resourceID,
	}).Format()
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

// ParseSearchTypes normalizes a comma-separated search types filter.
func ParseSearchTypes(raw string) map[string]bool { return parseSearchTypes(raw) }

// IsInternalMeetingPath reports whether a relative VFS path belongs to internal .meetings storage.
func IsInternalMeetingPath(relPath string) bool { return isInternalMeetingPath(relPath) }

// DocumentDedupeKey builds a canonical deduplication key for a space document hit.
func DocumentDedupeKey(spaceID, relPath, sourceURI string) string {
	return documentDedupeKey(spaceID, relPath, sourceURI)
}

// StripMarkdown removes common markdown syntax for clean search snippets.
func StripMarkdown(s string) string { return stripMarkdown(s) }

func stripMarkdown(s string) string {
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

func isInternalMeetingPath(relPath string) bool {
	p := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(relPath), "/"))
	return strings.HasPrefix(p, ".meetings/") || strings.Contains(p, "/.meetings/")
}

func isMeetingChunkHit(h kb.SearchHit, relPath string, parsed extsdk.ResourceURI, parseErr error) bool {
	if isInternalMeetingPath(relPath) {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(h.SourceKind), "meeting") ||
		strings.Contains(strings.ToLower(strings.TrimSpace(h.SourceProvider)), "meeting") {
		return true
	}
	if parseErr == nil && (parsed.Kind == "meeting" || strings.Contains(strings.ToLower(parsed.Provider), "meeting")) {
		return true
	}
	return false
}

func extractMeetingIDFromHit(metaMeetingID, relPath string, parsed extsdk.ResourceURI, parseErr error) string {
	if metaMeetingID != "" {
		return metaMeetingID
	}
	if parseErr == nil && (parsed.Kind == "meeting" || strings.Contains(strings.ToLower(parsed.Provider), "meeting")) {
		if id := strings.TrimSpace(strings.SplitN(parsed.ResourceID, "/", 2)[0]); id != "" {
			return id
		}
	}
	if isInternalMeetingPath(relPath) {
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
	}
	return ""
}

func normalizeDedupeKey(spaceID, title string) string {
	clean := strings.ToLower(strings.TrimSpace(stripMarkdown(title)))
	if clean == "" {
		return ""
	}
	return spaceID + "\x00" + clean
}

func documentDedupeKey(spaceID, relPath, sourceURI string) string {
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

func extractApprovalSearchText(apv approvals.ApprovalRequest) (title, snippet, fullText string) {
	var ctxMap map[string]any
	if len(apv.ContextSummary) > 0 {
		_ = json.Unmarshal(apv.ContextSummary, &ctxMap)
	}
	pickStr := func(keys ...string) string {
		for _, k := range keys {
			if ctxMap == nil {
				break
			}
			if raw, ok := ctxMap[k]; ok && raw != nil {
				if s := strings.TrimSpace(fmt.Sprintf("%v", raw)); s != "" {
					return s
				}
			}
		}
		return ""
	}
	title = pickStr("title", "summary", "action")
	if title == "" {
		title = fmt.Sprintf("Approval (%s)", apv.Kind)
	}
	parts := make([]string, 0, 5)
	for _, k := range []string{"summary", "action", "customer", "customer_name", "reason", "delta", "table_slug"} {
		if ctxMap == nil {
			break
		}
		if raw, ok := ctxMap[k]; ok && raw != nil {
			s := strings.TrimSpace(fmt.Sprintf("%v", raw))
			if s != "" && s != title {
				parts = append(parts, s)
			}
		}
	}
	snippet = truncateSnippet(strings.Join(parts, " · "), 180)
	if snippet == "" {
		snippet = apv.Status
	}
	allVals := make([]string, 0, len(ctxMap))
	for _, v := range ctxMap {
		if v != nil {
			allVals = append(allVals, fmt.Sprintf("%v", v))
		}
	}
	fullText = strings.Join(allVals, " ")
	return title, snippet, fullText
}

func (s *SearchService) resolveChunkTitleAndRoute(
	ctx context.Context,
	spaceSlug string,
	h kb.SearchHit,
	relPath string,
	metaTitle string,
	meetingCache map[string]string,
	convCache map[string]string,
) (string, string) {
	routeHint := fmt.Sprintf("/spaces/%s", spaceSlug)
	if relPath != "" {
		routeHint = fmt.Sprintf("/spaces/%s?file=%s", spaceSlug, relPath)
	}
	parsed, parseErr := extsdk.ParseURI(h.SourceURI)

	if parseErr == nil && (parsed.Kind == "meeting" || strings.Contains(parsed.Provider, "meeting")) {
		meetingID := strings.SplitN(parsed.ResourceID, "/", 2)[0]
		routeHint = fmt.Sprintf("/meetings/%s", meetingID)
		if title, ok := meetingCache[meetingID]; ok && title != "" {
			return title, routeHint
		}
		if s.Meetings != nil && meetingID != "" {
			if m, err := s.Meetings.GetMeeting(ctx, meetingID); err == nil && strings.TrimSpace(m.Title) != "" {
				meetingCache[meetingID] = strings.TrimSpace(m.Title)
				return meetingCache[meetingID], routeHint
			}
		}
		if metaTitle != "" {
			return metaTitle, routeHint
		}
		if hp := strings.TrimSpace(h.HeadingPath); hp != "" {
			return stripMarkdown(hp), routeHint
		}
		return "Meeting " + shortToken(meetingID), routeHint
	}

	if parseErr == nil && (parsed.Kind == "conversation" || parsed.Kind == "message" || strings.Contains(parsed.Provider, "chat") || strings.Contains(parsed.Provider, "conversation")) {
		convID := strings.SplitN(parsed.ResourceID, "/", 2)[0]
		routeHint = fmt.Sprintf("/chat/%s", convID)
		if title, ok := convCache[convID]; ok && title != "" {
			return title, routeHint
		}
		if s.Conversations != nil && convID != "" {
			if c, err := s.Conversations.GetConversation(ctx, convID); err == nil && strings.TrimSpace(c.Title) != "" {
				convCache[convID] = strings.TrimSpace(c.Title)
				return convCache[convID], routeHint
			}
		}
	}

	if metaTitle != "" {
		return stripMarkdown(metaTitle), routeHint
	}
	if relPath != "" {
		if base := filepath.Base(relPath); base != "" && base != "." {
			return base, routeHint
		}
	}
	if hp := strings.TrimSpace(h.HeadingPath); hp != "" {
		return stripMarkdown(hp), routeHint
	}
	if parseErr == nil && parsed.ResourceID != "" {
		if base := filepath.Base(parsed.ResourceID); base != "" && base != "." && base != "/" {
			if _, uuidErr := uuid.Parse(base); uuidErr != nil {
				return base, routeHint
			}
			return strings.ToUpper(parsed.Kind[:1]) + parsed.Kind[1:] + " " + shortToken(base), routeHint
		}
	}
	return "Document", routeHint
}

func shortToken(id string) string {
	id = strings.TrimSpace(id)
	if len(id) <= 8 {
		return id
	}
	return id[:8]
}

func truncateSnippet(s string, maxRunes int) string {
	cleaned := stripMarkdown(s)
	runes := []rune(cleaned)
	if len(runes) <= maxRunes {
		return cleaned
	}
	return string(runes[:maxRunes]) + "..."
}

func summarizeRecordData(data map[string]any, maxRunes int) string {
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
	return truncateSnippet(strings.Join(parts, " · "), maxRunes)
}
