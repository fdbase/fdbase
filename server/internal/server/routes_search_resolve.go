package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// --- Federated Global Search & Universal fdb:// Resource Resolver ---

type GlobalSearchInput struct {
	Q     string `query:"q"`
	Types string `query:"types"`
	Space string `query:"space"`
	Limit int    `query:"limit" default:"20"`
}

type GlobalSearchItem struct {
	Type      string         `json:"type"` // document | table | record | project | meeting | conversation | approval | workflow | app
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

type GlobalSearchOutput struct {
	Body struct {
		Query  string                        `json:"query"`
		Total  int                           `json:"total"`
		Counts map[string]int                `json:"counts"`
		Groups map[string][]GlobalSearchItem `json:"groups"`
		Items  []GlobalSearchItem            `json:"items"`
	}
}

type ResolveResourceInput struct {
	URI string `query:"uri" minLength:"6"`
}

type ResolveResourceOutput struct {
	Body struct {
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
}

func registerSearchAndResolveRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "global-federated-search",
		Method:      http.MethodGet,
		Path:        "/api/v1/search",
		Summary:     "Permission-first federated global search across documents, tables, records, projects, meetings, conversations, approvals, workflows, and apps",
		Tags:        []string{"Search"},
	}, func(ctx context.Context, in *GlobalSearchInput) (*GlobalSearchOutput, error) {
		q := strings.TrimSpace(in.Q)
		limit := in.Limit
		if limit <= 0 {
			limit = 20
		}
		if limit > 50 {
			limit = 50
		}

		var accessible []storage.Space
		if slug := strings.TrimSpace(in.Space); slug != "" {
			if deps.Store == nil {
				return emptyGlobalSearchOutput(q), nil
			}
			sp, err := deps.Store.GetSpaceBySlug(ctx, slug)
			if err != nil {
				return nil, mapErr(err)
			}
			if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			accessible = []storage.Space{sp}
		} else {
			spList, err := listAccessibleSpaces(ctx, deps, auth.PermRead)
			if err != nil {
				return nil, err
			}
			accessible = spList
		}

		if len(accessible) == 0 {
			return emptyGlobalSearchOutput(q), nil
		}

		allowedIDs := make([]string, 0, len(accessible))
		spaceByID := make(map[string]storage.Space, len(accessible))
		for _, sp := range accessible {
			allowedIDs = append(allowedIDs, sp.ID)
			spaceByID[sp.ID] = sp
		}
		defaultSpaceSlug := accessible[0].Slug

		enabledTypes := parseSearchTypes(in.Types)
		perTypeLimit := limit
		if perTypeLimit > 12 {
			perTypeLimit = 12
		}

		orgID := currentOrgID(ctx)
		qLower := strings.ToLower(q)
		groups := make(map[string][]GlobalSearchItem)
		counts := make(map[string]int)
		seenMeetingIDs := make(map[string]bool)
		seenMeetingTitles := make(map[string]bool)
		seenConvIDs := make(map[string]bool)
		seenDocKeys := make(map[string]bool)

		var mu sync.Mutex
		addItem := func(groupKey string, item GlobalSearchItem) {
			mu.Lock()
			groups[groupKey] = append(groups[groupKey], item)
			counts[groupKey]++
			mu.Unlock()
		}

		// Phase A: Collect canonical Meetings & Conversations first (concurrently) so KB chunks
		// referencing the same meeting (.meetings/* or ext:meetings) or conversation dedupe cleanly.
		var wgA sync.WaitGroup
		wgA.Add(2)
		go func() {
			defer wgA.Done()
			if enabledTypes["meetings"] && deps.Meetings != nil {
				n := 0
				for _, sp := range accessible {
					if n >= perTypeLimit {
						break
					}
					items, err := deps.Meetings.ListMeetings(ctx, sp.ID, perTypeLimit, 0)
					if err != nil {
						continue
					}
					for _, m := range items {
						if qLower != "" && !matchesAny(qLower, m.Title, m.EnhancedMD, m.UserNotesMD, m.TranscriptMD) {
							continue
						}
						snippet := m.EnhancedMD
						if snippet == "" {
							snippet = m.UserNotesMD
						}
						if snippet == "" {
							snippet = m.TranscriptMD
						}
						uri := canonicalURI(sp.Slug, "meetings", "meeting", m.ID)
						ts := m.UpdatedAt
						mu.Lock()
						seenMeetingIDs[m.ID] = true
						if titleKey := normalizeDedupeKey(sp.ID, m.Title); titleKey != "" {
							seenMeetingTitles[titleKey] = true
						}
						mu.Unlock()
						addItem("meetings", GlobalSearchItem{
							Type:      "meeting",
							ID:        m.ID,
							URI:       uri,
							Title:     m.Title,
							Snippet:   truncateSnippet(snippet, 180),
							SpaceID:   sp.ID,
							SpaceSlug: sp.Slug,
							RouteHint: fmt.Sprintf("/meetings/%s", m.ID),
							UpdatedAt: &ts,
							Meta:      map[string]any{"source": m.Source, "duration_sec": m.DurationSec},
						})
						n++
						if n >= perTypeLimit {
							break
						}
					}
				}
			}
		}()

		go func() {
			defer wgA.Done()
			if enabledTypes["conversations"] && deps.Conversations != nil {
				if convs, err := deps.Conversations.ListConversations(ctx, conversations.ListConversationsFilter{
					OrgID: orgID,
					Limit: 100,
				}); err == nil {
					n := 0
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
						mu.Lock()
						seenConvIDs[c.ID] = true
						mu.Unlock()
						addItem("conversations", GlobalSearchItem{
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
						n++
						if n >= perTypeLimit {
							break
						}
					}
				}
			}
		}()
		wgA.Wait()

		// Phase B: Run all remaining federated search sources concurrently.
		var wgB sync.WaitGroup

		// 1. Documents / KB chunks (with 400ms bounded embedding timeout so Cmd+K stays snappy)
		wgB.Add(1)
		go func() {
			defer wgB.Done()
			if enabledTypes["documents"] && deps.KBSearch != nil && q != "" {
				searchIn := kb.SearchInput{
					AllowedSpaceIDs: allowedIDs,
					Query:           q,
					TopK:            perTypeLimit * 2,
				}
				if deps.KBEmbedder != nil {
					scopeSpace := ""
					if len(allowedIDs) == 1 {
						scopeSpace = allowedIDs[0]
					}
					embCtx, cancelEmb := context.WithTimeout(ctx, 400*time.Millisecond)
					vec, model, dim, ok := deps.KBEmbedder.EmbedQuery(embCtx, orgID, scopeSpace, q)
					cancelEmb()
					if ok {
						searchIn.QueryEmbedding = vec
						searchIn.EmbeddingModel = model
						searchIn.EmbeddingDim = dim
					}
				}
				if hits, err := deps.KBSearch.Search(ctx, searchIn); err == nil {
					meetingTitleCache := make(map[string]string)
					convTitleCache := make(map[string]string)
					docAdded := 0
					for _, h := range hits {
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
						title, routeHint := resolveChunkTitleAndRoute(ctx, deps, sp.Slug, h, relPath, metaTitle, meetingTitleCache, convTitleCache)
						parsed, parseErr := extsdk.ParseURI(h.SourceURI)

						isMeetingChunk := isMeetingChunkHit(h, relPath, parsed, parseErr)
						if isMeetingChunk {
							meetingID := extractMeetingIDFromHit(metaMeetingID, relPath, parsed, parseErr)
							titleKey := normalizeDedupeKey(h.SpaceID, title)
							mu.Lock()
							dupMeeting := (meetingID != "" && seenMeetingIDs[meetingID]) || (titleKey != "" && seenMeetingTitles[titleKey])
							if !dupMeeting {
								if meetingID != "" {
									seenMeetingIDs[meetingID] = true
								}
								if titleKey != "" {
									seenMeetingTitles[titleKey] = true
								}
							}
							mCount := counts["meetings"]
							mu.Unlock()
							if dupMeeting {
								continue
							}
							if enabledTypes["meetings"] && meetingID != "" && mCount < perTypeLimit {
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
								addItem("meetings", GlobalSearchItem{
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
								continue
							}
							if isInternalMeetingPath(relPath) && enabledTypes["meetings"] {
								continue
							}
						}

						if parseErr == nil && (parsed.Kind == "conversation" || parsed.Kind == "message" || strings.Contains(parsed.Provider, "chat") || strings.Contains(parsed.Provider, "conversation")) {
							convID := strings.SplitN(parsed.ResourceID, "/", 2)[0]
							if convID != "" {
								mu.Lock()
								dupConv := seenConvIDs[convID]
								if !dupConv {
									seenConvIDs[convID] = true
								}
								mu.Unlock()
								if dupConv {
									continue
								}
							}
						}

						docKey := documentDedupeKey(h.SpaceID, relPath, h.SourceURI)
						if docKey != "" {
							mu.Lock()
							dupDoc := seenDocKeys[docKey]
							if !dupDoc {
								seenDocKeys[docKey] = true
							}
							mu.Unlock()
							if dupDoc {
								continue
							}
						}

						addItem("documents", GlobalSearchItem{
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
						docAdded++
					}
				}
			}
		}()

		// 2. Tables
		wgB.Add(1)
		go func() {
			defer wgB.Done()
			if enabledTypes["tables"] && deps.Tables != nil {
				if tbls, err := deps.Tables.ListTables(ctx, tables.ListTablesFilter{OrgID: orgID}); err == nil {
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
			}
		}()

		// 3. Table records
		wgB.Add(1)
		go func() {
			defer wgB.Done()
			if enabledTypes["records"] && q != "" {
				if pool := pgPoolFromDeps(deps); pool != nil {
					canSensitive := canViewSensitiveColumns(ctx, deps)
					rows, err := pool.Query(ctx, `
						SELECT r.id::text, r.table_id::text, r.space_id::text, t.name, t.slug, r.auto_number, r.data, r.updated_at
						FROM table_records r
						JOIN tables t ON t.id = r.table_id
						WHERE r.space_id = ANY($1::uuid[])
						  AND r.deleted_at IS NULL
						  AND (r.data::text ILIKE $2 OR r.computed::text ILIKE $2)
						ORDER BY r.updated_at DESC
						LIMIT $3
					`, allowedIDs, "%"+q+"%", perTypeLimit)
					if err == nil {
						type rawRecordHit struct {
							recID     string
							tableID   string
							spaceID   string
							tableName string
							tableSlug string
							autoNum   int64
							dataRaw   []byte
							updatedAt time.Time
						}
						hits := make([]rawRecordHit, 0, perTypeLimit)
						tableIDSet := make(map[string]struct{})
						for rows.Next() {
							var h rawRecordHit
							if scanErr := rows.Scan(&h.recID, &h.tableID, &h.spaceID, &h.tableName, &h.tableSlug, &h.autoNum, &h.dataRaw, &h.updatedAt); scanErr != nil {
								continue
							}
							hits = append(hits, h)
							tableIDSet[h.tableID] = struct{}{}
						}
						rows.Close()

						sensitiveByTable := make(map[string]map[string]bool, len(tableIDSet))
						if !canSensitive && len(tableIDSet) > 0 {
							tableIDs := make([]string, 0, len(tableIDSet))
							for tid := range tableIDSet {
								tableIDs = append(tableIDs, tid)
							}
							fRows, fErr := pool.Query(ctx, `
								SELECT table_id::text, field_key
								FROM table_fields
								WHERE table_id = ANY($1::uuid[])
								  AND sensitive = true
							`, tableIDs)
							if fErr == nil {
								for fRows.Next() {
									var tid, fkey string
									if fRows.Scan(&tid, &fkey) == nil {
										if sensitiveByTable[tid] == nil {
											sensitiveByTable[tid] = make(map[string]bool)
										}
										sensitiveByTable[tid][fkey] = true
									}
								}
								fRows.Close()
							} else if deps.Tables != nil {
								for _, tid := range tableIDs {
									if tws, tErr := deps.Tables.GetTableWithSchema(ctx, tid); tErr == nil {
										sens := make(map[string]bool)
										for _, f := range tws.Fields {
											if f.Sensitive {
												sens[f.FieldKey] = true
											}
										}
										sensitiveByTable[tid] = sens
									}
								}
							}
						}

						for _, h := range hits {
							sp := spaceByID[h.spaceID]
							var dataMap map[string]any
							_ = json.Unmarshal(h.dataRaw, &dataMap)
							if !canSensitive && dataMap != nil {
								for k := range sensitiveByTable[h.tableID] {
									delete(dataMap, k)
								}
							}
							snippet := summarizeRecordData(dataMap, 180)
							if !canSensitive && !strings.Contains(strings.ToLower(snippet), qLower) {
								continue
							}
							uri := canonicalURI(sp.Slug, "tables", "record", h.tableID+"/"+h.recID)
							ts := h.updatedAt
							addItem("records", GlobalSearchItem{
								Type:      "record",
								ID:        h.recID,
								URI:       uri,
								Title:     fmt.Sprintf("%s #%d", h.tableName, h.autoNum),
								Snippet:   snippet,
								SpaceID:   h.spaceID,
								SpaceSlug: sp.Slug,
								RouteHint: fmt.Sprintf("/tables/%s?record=%s", h.tableID, h.recID),
								UpdatedAt: &ts,
								Meta:      map[string]any{"table_id": h.tableID, "table_slug": h.tableSlug, "auto_number": h.autoNum},
							})
						}
					}
				}
			}
		}()

		// 4. Projects
		wgB.Add(1)
		go func() {
			defer wgB.Done()
			if enabledTypes["projects"] && deps.Projects != nil {
				projFilter := projects.ListProjectsFilter{OrgID: orgID}
				if deps.Auth != nil {
					if p, ok := auth.PrincipalFromContext(ctx); ok {
						projFilter.UserID = p.User.ID
						projFilter.UserRole = p.User.Role
						projFilter.SpacePerm = auth.PermRead
					}
				}
				if projs, err := deps.Projects.ListProjects(ctx, projFilter); err == nil {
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
			}
		}()

		// 7. Workflows
		wgB.Add(1)
		go func() {
			defer wgB.Done()
			if enabledTypes["workflows"] && deps.Workflows != nil {
				if wfs, err := deps.Workflows.ListWorkflows(ctx, workflows.ListWorkflowsFilter{OrgID: orgID}); err == nil {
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
			}
		}()

		// 8. Apps, Skills & MCP Servers (Dev Studio)
		wgB.Add(1)
		go func() {
			defer wgB.Done()
			if deps.DevStudio == nil {
				return
			}
			if enabledTypes["apps"] {
				if apps, err := deps.DevStudio.ListApps(ctx, devstudio.ListAppsFilter{OrgID: orgID}); err == nil {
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
				if skills, err := deps.DevStudio.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: orgID, Limit: 100}); err == nil {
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
				if srvs, err := deps.DevStudio.ListMCPServers(ctx, devstudio.ListMCPServersFilter{OrgID: orgID, Limit: 100}); err == nil {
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

		// 9. Approvals
		wgB.Add(1)
		go func() {
			defer wgB.Done()
			if enabledTypes["approvals"] && deps.Approvals != nil {
				isAdminOrOwner := deps.Auth == nil
				if !isAdminOrOwner {
					if p, ok := auth.PrincipalFromContext(ctx); ok && (p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin) {
						isAdminOrOwner = true
					}
				}
				explicitSpace := strings.TrimSpace(in.Space) != ""
				if apvs, err := deps.Approvals.List(ctx, approvals.ListFilter{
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
			}
		}()

		// 10. Comments (anchored discussions across accessible spaces)
		wgB.Add(1)
		go func() {
			defer wgB.Done()
			if enabledTypes["comments"] && deps.Collab != nil && q != "" {
				n := 0
				for _, sp := range accessible {
					if n >= perTypeLimit {
						break
					}
					cms, err := deps.Collab.ListComments(ctx, sp.ID, "")
					if err != nil {
						continue
					}
					for _, cm := range cms {
						if !matchesAny(qLower, cm.Body, cm.AuthorName, cm.TargetURI) {
							continue
						}
						if deps.Projects != nil && deps.Auth != nil && checkCollabURIProjectAccess(ctx, deps, cm.TargetURI, false) != nil {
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
				}
			}
		}()

		wgB.Wait()

		groupOrder := []string{
			"documents",
			"tables",
			"records",
			"projects",
			"meetings",
			"conversations",
			"approvals",
			"workflows",
			"apps",
			"skills",
			"mcp_servers",
			"comments",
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
		out := &GlobalSearchOutput{}
		out.Body.Query = q
		out.Body.Total = len(allItems)
		out.Body.Counts = counts
		out.Body.Groups = groups
		out.Body.Items = allItems
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resolve-fdb-resource",
		Method:      http.MethodGet,
		Path:        "/api/v1/resources/resolve",
		Summary:     "Universal fdb:// resource resolver returning canonical metadata, route hint, backlink/comment counts, and matching extension panels/actions",
		Tags:        []string{"Search"},
	}, func(ctx context.Context, in *ResolveResourceInput) (*ResolveResourceOutput, error) {
		rawURI := strings.TrimSpace(in.URI)
		parsed, err := extsdk.ParseURI(rawURI)
		if err != nil {
			return nil, huma.Error400BadRequest(err.Error())
		}
		if deps.Store == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "storage service unavailable")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, parsed.Space)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}

		canonical := parsed.Format()
		out := &ResolveResourceOutput{}
		out.Body.URI = canonical
		out.Body.Parsed = parsed
		out.Body.Kind = parsed.Kind
		out.Body.SpaceID = sp.ID
		out.Body.SpaceSlug = sp.Slug
		out.Body.SpaceName = sp.Name
		out.Body.Metadata = map[string]any{}
		out.Body.Panels = []registry.RegisteredPanel{}
		out.Body.Actions = []registry.RegisteredAction{}

		orgID := currentOrgID(ctx)
		pool := pgPoolFromDeps(deps)

		switch {
		case (parsed.Provider == "vfs" || parsed.Provider == "kb") && parsed.Kind == "file":
			resolveVFSFile(ctx, deps, pool, sp, parsed, out)
		case parsed.Provider == "tables" && parsed.Kind == "table":
			if deps.Tables != nil {
				if tws, tErr := deps.Tables.GetTableWithSchema(ctx, parsed.ResourceID); tErr == nil && tws.Table.SpaceID == sp.ID {
					out.Body.Found = true
					out.Body.Title = tws.Table.Name
					out.Body.Snippet = truncateSnippet(tws.Table.Description, 220)
					out.Body.RouteHint = fmt.Sprintf("/tables/%s", tws.Table.ID)
					out.Body.Metadata = map[string]any{
						"table_id":    tws.Table.ID,
						"slug":        tws.Table.Slug,
						"field_count": len(tws.Fields),
						"view_count":  len(tws.Views),
					}
				}
			}
		case parsed.Provider == "tables" && parsed.Kind == "record":
			if deps.Tables != nil {
				parts := strings.SplitN(parsed.ResourceID, "/", 2)
				if len(parts) == 2 {
					if rec, rErr := deps.Tables.GetRecord(ctx, parts[0], parts[1], canViewSensitiveColumns(ctx, deps)); rErr == nil && rec.SpaceID == sp.ID {
						out.Body.Found = true
						out.Body.Title = fmt.Sprintf("Record #%d", rec.AutoNumber)
						out.Body.Snippet = summarizeRecordData(rec.Data, 220)
						out.Body.RouteHint = fmt.Sprintf("/tables/%s?record=%s", rec.TableID, rec.ID)
						out.Body.Metadata = map[string]any{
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
			if deps.Projects != nil {
				if proj, pErr := deps.Projects.GetProject(ctx, parsed.ResourceID); pErr == nil && proj.SpaceID == sp.ID {
					if err := checkProjectAccess(ctx, deps, proj, false); err != nil {
						return nil, err
					}
					out.Body.Found = true
					out.Body.Title = proj.Name
					out.Body.Snippet = truncateSnippet(proj.BriefMD, 220)
					out.Body.RouteHint = fmt.Sprintf("/projects/%s", proj.ID)
					out.Body.Metadata = map[string]any{
						"project_id": proj.ID,
						"slug":       proj.Slug,
						"status":     proj.Status,
						"visibility": proj.Visibility,
					}
				}
			}
		case (parsed.Provider == "projects" || parsed.Provider == "ext:projects") && parsed.Kind == "memory":
			if deps.Projects != nil {
				if mem, mErr := deps.Projects.GetMemoryByID(ctx, parsed.ResourceID); mErr == nil {
					if proj, pErr := deps.Projects.GetProject(ctx, mem.ProjectID); pErr == nil && proj.SpaceID == sp.ID {
						if err := checkProjectAccess(ctx, deps, proj, false); err != nil {
							return nil, err
						}
						out.Body.Found = true
						out.Body.Title = mem.Title
						out.Body.Snippet = truncateSnippet(mem.ContentMD, 220)
						out.Body.RouteHint = fmt.Sprintf("/projects/%s?tab=memories&memory=%s", proj.ID, mem.ID)
						out.Body.Metadata = map[string]any{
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
			if deps.Meetings != nil {
				if m, mErr := deps.Meetings.GetMeeting(ctx, parsed.ResourceID); mErr == nil && m.SpaceID == sp.ID {
					out.Body.Found = true
					out.Body.Title = m.Title
					snip := m.EnhancedMD
					if snip == "" {
						snip = m.UserNotesMD
					}
					if snip == "" {
						snip = m.TranscriptMD
					}
					out.Body.Snippet = truncateSnippet(snip, 220)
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
					out.Body.RouteHint = routeHint
					out.Body.Metadata = meta
				}
			}
		case (parsed.Provider == "conversations" || parsed.Provider == "chat" || parsed.Provider == "conv") && parsed.Kind == "conversation":
			if deps.Conversations != nil {
				if c, cErr := deps.Conversations.GetConversation(ctx, parsed.ResourceID); cErr == nil && c.SpaceID == sp.ID {
					if c.ProjectID != "" && deps.Projects != nil {
						if proj, pErr := deps.Projects.GetProject(ctx, c.ProjectID); pErr == nil {
							if err := checkProjectAccess(ctx, deps, proj, false); err != nil {
								return nil, err
							}
						}
					}
					out.Body.Found = true
					out.Body.Title = c.Title
					out.Body.Snippet = truncateSnippet(c.SummaryText, 220)
					out.Body.RouteHint = fmt.Sprintf("/chat/%s", c.ID)
					out.Body.Metadata = map[string]any{
						"conversation_id": c.ID,
						"project_id":      c.ProjectID,
						"kind":            c.Kind,
						"mode":            c.Mode,
					}
				}
			}
		case parsed.Provider == "workflows" && parsed.Kind == "workflow":
			if deps.Workflows != nil {
				if wf, wErr := deps.Workflows.GetWorkflow(ctx, parsed.ResourceID); wErr == nil && wf.OrgID == orgID {
					out.Body.Found = true
					out.Body.Title = wf.Name
					out.Body.Snippet = truncateSnippet(wf.Description, 220)
					out.Body.RouteHint = fmt.Sprintf("/workflows/%s", wf.ID)
					out.Body.Metadata = map[string]any{
						"workflow_id":  wf.ID,
						"enabled":      wf.Enabled,
						"trigger_type": wf.TriggerType,
					}
				}
			}
		case parsed.Provider == "approvals" && (parsed.Kind == "approval" || parsed.Kind == "request"):
			if deps.Approvals != nil {
				if apv, aErr := deps.Approvals.Get(ctx, parsed.ResourceID); aErr == nil && apv.OrgID == orgID && (apv.SpaceID == "" || apv.SpaceID == sp.ID) {
					apvTitle, apvSnippet, _ := extractApprovalSearchText(apv)
					out.Body.Found = true
					out.Body.Title = apvTitle
					out.Body.Snippet = apvSnippet
					out.Body.RouteHint = fmt.Sprintf("/approvals/%s", apv.ID)
					out.Body.Metadata = map[string]any{
						"approval_id": apv.ID,
						"kind":        apv.Kind,
						"status":      apv.Status,
					}
				}
			}
		case (parsed.Provider == "devstudio" || parsed.Provider == "apps") && parsed.Kind == "app":
			if deps.DevStudio != nil {
				if app, aErr := deps.DevStudio.GetApp(ctx, orgID, parsed.ResourceID); aErr == nil {
					appDesc := ""
					if app.Manifest != nil {
						if d, ok := app.Manifest["description"].(string); ok {
							appDesc = d
						}
					}
					out.Body.Found = true
					out.Body.Title = app.Name
					out.Body.Snippet = truncateSnippet(appDesc, 220)
					out.Body.RouteHint = fmt.Sprintf("/dev-studio?app=%s", app.ID)
					out.Body.Metadata = map[string]any{
						"app_id":  app.ID,
						"slug":    app.Slug,
						"kind":    app.Kind,
						"enabled": app.Enabled,
					}
				}
			}
		default:
			// Generic fallback: lookup indexed chunk by canonical source_uri in this space.
			if pool != nil {
				var content string
				var anchorRaw []byte
				baseURI := canonical
				if idx := strings.IndexByte(baseURI, '#'); idx >= 0 {
					baseURI = baseURI[:idx]
				}
				if err := pool.QueryRow(ctx, `
					SELECT content, COALESCE(anchor_meta, '{}'::jsonb)
					FROM document_chunks
					WHERE space_id = $1::uuid AND (source_uri = $2 OR source_uri = $3)
					ORDER BY chunk_index ASC
					LIMIT 1
				`, sp.ID, canonical, baseURI).Scan(&content, &anchorRaw); err == nil {
					out.Body.Found = true
					out.Body.Title = parsed.ResourceID
					out.Body.Snippet = truncateSnippet(content, 220)
					out.Body.RouteHint = fmt.Sprintf("/spaces/%s", sp.Slug)
					var meta map[string]any
					if json.Unmarshal(anchorRaw, &meta) == nil && meta != nil {
						out.Body.Metadata = meta
					}
				}
			}
		}

		// Enrich with mod-collab backlinks & comments counts (ignore errors for graceful degradation).
		if deps.Collab != nil {
			baseURI := canonical
			if idx := strings.IndexByte(baseURI, '#'); idx >= 0 {
				baseURI = baseURI[:idx]
			}
			if graph, bErr := deps.Collab.ListBacklinks(ctx, sp.ID, baseURI); bErr == nil {
				out.Body.InboundBacklinks = len(graph.Inbound)
				out.Body.OutboundBacklinks = len(graph.Outbound)
				out.Body.BacklinksCount = len(graph.Inbound) + len(graph.Outbound)
			}
			if comments, cErr := deps.Collab.ListComments(ctx, sp.ID, baseURI); cErr == nil {
				out.Body.CommentsCount = len(comments)
			}
		}

		// Enrich with matching extRegistry panels and actions for this URI.
		if deps.ExtRegistry != nil {
			if panels, pErr := deps.ExtRegistry.PanelsForURI(canonical); pErr == nil && panels != nil {
				out.Body.Panels = panels
			}
			if actions, aErr := deps.ExtRegistry.ActionsForURI(canonical); aErr == nil && actions != nil {
				out.Body.Actions = actions
			}
		}

		return out, nil
	})
}

func resolveVFSFile(ctx context.Context, deps Dependencies, pool *pgxpool.Pool, sp storage.Space, parsed extsdk.ResourceURI, out *ResolveResourceOutput) {
	var fileID, relPath, mimeType, sha, refStatus string
	var sizeBytes int64
	found := false

	if pool != nil {
		if _, err := uuid.Parse(parsed.ResourceID); err == nil {
			err = pool.QueryRow(ctx, `
				SELECT id::text, rel_path, COALESCE(mime_type, ''), size_bytes, COALESCE(sha256, ''), COALESCE(refinery_status, '')
				FROM space_files
				WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
			`, sp.ID, parsed.ResourceID).Scan(&fileID, &relPath, &mimeType, &sizeBytes, &sha, &refStatus)
			if err == nil {
				found = true
			}
		} else {
			pathCandidates := []string{parsed.ResourceID}
			if unesc, uErr := url.PathUnescape(parsed.ResourceID); uErr == nil && unesc != "" && unesc != parsed.ResourceID {
				pathCandidates = append(pathCandidates, unesc)
			}
			for _, candidate := range pathCandidates {
				err = pool.QueryRow(ctx, `
					SELECT id::text, rel_path, COALESCE(mime_type, ''), size_bytes, COALESCE(sha256, ''), COALESCE(refinery_status, '')
					FROM space_files
					WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
				`, sp.ID, candidate).Scan(&fileID, &relPath, &mimeType, &sizeBytes, &sha, &refStatus)
				if err == nil {
					found = true
					break
				}
			}
		}
	}

	if !found && deps.KBVFS != nil {
		vfsTarget := parsed.ResourceID
		if unesc, uErr := url.PathUnescape(vfsTarget); uErr == nil && unesc != "" {
			vfsTarget = unesc
		}
		if fc, err := deps.KBVFS.ReadTextFile(ctx, sp.Slug, vfsTarget); err == nil {
			found = true
			relPath = fc.RelPath
			mimeType = fc.MimeType
			sizeBytes = fc.SizeBytes
			out.Body.Snippet = truncateSnippet(fc.Content, 240)
		}
	}

	if !found {
		return
	}

	out.Body.Found = true
	out.Body.Title = filepath.Base(relPath)
	route := fmt.Sprintf("/spaces/%s?file=%s", sp.Slug, relPath)
	if parsed.Anchor != "" {
		route += "#" + parsed.Anchor
	}
	out.Body.RouteHint = route
	out.Body.Metadata = map[string]any{
		"file_id":         fileID,
		"rel_path":        relPath,
		"mime_type":       mimeType,
		"size_bytes":      sizeBytes,
		"sha256":          sha,
		"refinery_status": refStatus,
		"anchor":          parsed.Anchor,
	}

	if out.Body.Snippet == "" && deps.KBVFS != nil && strings.HasPrefix(mimeType, "text/") && sizeBytes <= 256*1024 {
		if raw, _, err := deps.KBVFS.ReadFile(ctx, sp.Slug, relPath); err == nil {
			out.Body.Snippet = truncateSnippet(string(raw), 240)
		}
	}
}

func emptyGlobalSearchOutput(q string) *GlobalSearchOutput {
	out := &GlobalSearchOutput{}
	out.Body.Query = q
	out.Body.Counts = map[string]int{}
	out.Body.Groups = map[string][]GlobalSearchItem{}
	out.Body.Items = []GlobalSearchItem{}
	return out
}

func parseSearchTypes(raw string) map[string]bool {
	all := map[string]bool{
		"documents":     true,
		"tables":        true,
		"records":       true,
		"projects":      true,
		"meetings":      true,
		"conversations": true,
		"approvals":     true,
		"workflows":     true,
		"apps":          true,
		"skills":        true,
		"mcp_servers":   true,
		"comments":      true,
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "*" || strings.EqualFold(trimmed, "all") {
		return all
	}
	selected := make(map[string]bool)
	for _, part := range strings.Split(trimmed, ",") {
		p := strings.ToLower(strings.TrimSpace(part))
		switch p {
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
	u := extsdk.ResourceURI{
		Space:      spaceSlug,
		Provider:   provider,
		Kind:       kind,
		ResourceID: resourceID,
	}
	return u.Format()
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

func resolveChunkTitleAndRoute(
	ctx context.Context,
	deps Dependencies,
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

	// Resolve real meeting title when chunk originates from mod-meetings.
	if parseErr == nil && (parsed.Kind == "meeting" || strings.Contains(parsed.Provider, "meeting")) {
		meetingID := strings.SplitN(parsed.ResourceID, "/", 2)[0]
		routeHint = fmt.Sprintf("/meetings/%s", meetingID)
		if title, ok := meetingCache[meetingID]; ok && title != "" {
			return title, routeHint
		}
		if deps.Meetings != nil && meetingID != "" {
			if m, err := deps.Meetings.GetMeeting(ctx, meetingID); err == nil && strings.TrimSpace(m.Title) != "" {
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

	// Resolve real conversation title when chunk originates from chat/conversations.
	if parseErr == nil && (parsed.Kind == "conversation" || parsed.Kind == "message" || strings.Contains(parsed.Provider, "chat") || strings.Contains(parsed.Provider, "conversation")) {
		convID := strings.SplitN(parsed.ResourceID, "/", 2)[0]
		routeHint = fmt.Sprintf("/chat/%s", convID)
		if title, ok := convCache[convID]; ok && title != "" {
			return title, routeHint
		}
		if deps.Conversations != nil && convID != "" {
			if c, err := deps.Conversations.GetConversation(ctx, convID); err == nil && strings.TrimSpace(c.Title) != "" {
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
