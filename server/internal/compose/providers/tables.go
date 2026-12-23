package providers

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// TablesSearchProvider adapts core/tables.Store table metadata search into a Cordis SearchProvider.
type TablesSearchProvider struct {
	Tables *tables.Store
}

func (p *TablesSearchProvider) SearchProviderName() string { return "tables" }

func (p *TablesSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Tables == nil {
		return &extsdk.SearchResponse{}, nil
	}
	sc, ok := SearchScopeFromContext(ctx)
	if !ok || len(sc.AllowedSpaceIDs) == 0 {
		return &extsdk.SearchResponse{}, nil
	}
	filter := tables.ListTablesFilter{OrgID: sc.OrgID}
	if len(sc.AllowedSpaceIDs) == 1 {
		filter.SpaceID = sc.AllowedSpaceIDs[0]
	}
	tbls, err := p.Tables.ListTables(ctx, filter)
	if err != nil {
		return &extsdk.SearchResponse{}, err
	}
	qLower := strings.ToLower(strings.TrimSpace(q.Query))
	limit := sc.PerTypeLimit
	if q.Limit > 0 && q.Limit < limit {
		limit = q.Limit
	}
	if limit <= 0 {
		limit = 12
	}

	hits := make([]extsdk.SearchHit, 0, min(len(tbls), limit))
	for _, t := range tbls {
		sp, allowed := sc.SpaceByID[t.SpaceID]
		if !allowed {
			continue
		}
		if qLower != "" && !MatchesAny(qLower, t.Name, t.Slug, t.Description) {
			continue
		}
		uri := CanonicalURI(sp.Slug, "tables", "table", t.ID)
		meta := SetHitHints(map[string]any{"slug": t.Slug}, "tables", t.ID, t.SpaceID, fmt.Sprintf("/tables/%s", t.ID))
		hits = append(hits, extsdk.SearchHit{
			URI:       uri,
			Title:     t.Name,
			Snippet:   TruncateSnippet(t.Description, 180),
			Kind:      "table",
			Provider:  "tables",
			SpaceSlug: sp.Slug,
			UpdatedAt: t.UpdatedAt,
			Metadata:  meta,
		})
		if len(hits) >= limit {
			break
		}
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

// TableRecordsSearchProvider adapts storage.ExtendedStore.SearchTableRecords into a Cordis SearchProvider.
type TableRecordsSearchProvider struct {
	Store storage.Store
	Auth  *auth.Service
}

func (p *TableRecordsSearchProvider) SearchProviderName() string { return "records" }

func (p *TableRecordsSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.Store == nil || strings.TrimSpace(q.Query) == "" {
		return &extsdk.SearchResponse{}, nil
	}
	ext, ok := p.Store.(storage.ExtendedStore)
	if !ok {
		return &extsdk.SearchResponse{}, nil
	}
	sc, ok := SearchScopeFromContext(ctx)
	if !ok || len(sc.AllowedSpaceIDs) == 0 {
		return &extsdk.SearchResponse{}, nil
	}
	limit := sc.PerTypeLimit
	if q.Limit > 0 && q.Limit < limit {
		limit = q.Limit
	}
	if limit <= 0 {
		limit = 12
	}
	canSensitive := CanViewSensitive(ctx, p.Auth)
	rawHits, err := ext.SearchTableRecords(ctx, sc.AllowedSpaceIDs, q.Query, limit, canSensitive)
	if err != nil {
		return &extsdk.SearchResponse{}, err
	}
	qLower := strings.ToLower(strings.TrimSpace(q.Query))
	hits := make([]extsdk.SearchHit, 0, len(rawHits))
	for _, h := range rawHits {
		sp := sc.SpaceByID[h.SpaceID]
		snippet := SummarizeRecordData(h.Data, 180)
		if !canSensitive && !strings.Contains(strings.ToLower(snippet), qLower) {
			continue
		}
		uri := CanonicalURI(sp.Slug, "tables", "record", h.TableID+"/"+h.RecordID)
		meta := SetHitHints(map[string]any{
			"table_id":    h.TableID,
			"table_slug":  h.TableSlug,
			"auto_number": h.AutoNumber,
		}, "records", h.RecordID, h.SpaceID, fmt.Sprintf("/tables/%s?record=%s", h.TableID, h.RecordID))
		hits = append(hits, extsdk.SearchHit{
			URI:       uri,
			Title:     fmt.Sprintf("%s #%d", h.TableName, h.AutoNumber),
			Snippet:   snippet,
			Kind:      "record",
			Provider:  "tables",
			SpaceSlug: sp.Slug,
			UpdatedAt: h.UpdatedAt,
			Metadata:  meta,
		})
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

// TablesResolver resolves `fdb://<space>/tables/table/<id>` and `fdb://<space>/tables/record/<tableID>/<recordID>`.
type TablesResolver struct {
	Store  storage.Store
	Auth   *auth.Service
	Tables *tables.Store
}

func (r *TablesResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == "tables" && (uri.Kind == "table" || uri.Kind == "record")
}

func (r *TablesResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil || r.Tables == nil {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}

	switch uri.Kind {
	case "table":
		tws, err := r.Tables.GetTableWithSchema(ctx, uri.ResourceID)
		if err != nil || tws.Table.SpaceID != sp.ID {
			return nil, nil
		}
		meta := SetResolveRouteHint(map[string]any{
			"table_id":    tws.Table.ID,
			"slug":        tws.Table.Slug,
			"field_count": len(tws.Fields),
			"view_count":  len(tws.Views),
		}, fmt.Sprintf("/tables/%s", tws.Table.ID))
		return &extsdk.ResolvedResource{
			URI:       uri.Format(),
			Title:     tws.Table.Name,
			Kind:      "table",
			Provider:  uri.Provider,
			SpaceSlug: sp.Slug,
			Summary:   TruncateSnippet(tws.Table.Description, 220),
			Metadata:  meta,
		}, nil

	case "record":
		parts := strings.SplitN(uri.ResourceID, "/", 2)
		if len(parts) != 2 {
			return nil, nil
		}
		rec, err := r.Tables.GetRecord(ctx, parts[0], parts[1], CanViewSensitive(ctx, r.Auth))
		if err != nil || rec.SpaceID != sp.ID {
			return nil, nil
		}
		meta := SetResolveRouteHint(map[string]any{
			"table_id":    rec.TableID,
			"record_id":   rec.ID,
			"auto_number": rec.AutoNumber,
			"data":        rec.Data,
			"computed":    rec.Computed,
		}, fmt.Sprintf("/tables/%s?record=%s", rec.TableID, rec.ID))
		return &extsdk.ResolvedResource{
			URI:       uri.Format(),
			Title:     fmt.Sprintf("Record #%d", rec.AutoNumber),
			Kind:      "record",
			Provider:  uri.Provider,
			SpaceSlug: sp.Slug,
			Summary:   SummarizeRecordData(rec.Data, 220),
			Metadata:  meta,
		}, nil
	}
	return nil, nil
}
