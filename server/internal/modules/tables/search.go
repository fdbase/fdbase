package tables

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/policy"
)

const (
	SearchMatchKindFTS          = "fts"
	SearchMatchKindTrgm         = "trgm"
	SearchMatchKindILIKE        = "ilike"
	SearchMatchKindHybridVector = "hybrid_vector"
	SearchMatchKindScanFallback = "scan_fallback"
)

// TableRecordHit represents a federated search match across Tier-1 JSONB and Tier-2 physical tables.
type TableRecordHit struct {
	RecordID     string         `json:"record_id"`
	TableID      string         `json:"table_id"`
	SpaceID      string         `json:"space_id"`
	TableName    string         `json:"table_name"`
	TableSlug    string         `json:"table_slug"`
	AutoNumber   int64          `json:"auto_number"`
	Data         map[string]any `json:"data"`
	UpdatedAt    time.Time      `json:"updated_at"`
	Score        float64        `json:"score,omitempty"`
	MatchSnippet string         `json:"match_snippet,omitempty"`
	MatchKind    string         `json:"match_kind,omitempty"`
}

// HybridSearchOptions configures unified index-first hybrid retrieval across Tier-1 and Tier-2 tables.
type HybridSearchOptions struct {
	Query          string
	TableID        string    // optional single-table scope
	Limit          int       // defaults to 12, clamped to MaxQueryLimit
	CanSensitive   bool      // whether caller is permitted to view/search Sensitive columns
	QueryEmbedding []float32 // optional dense vector for semantic cosine reranking
	IndexOnly      bool      // skip fallback table scan when true (strictly uses table_search_index)
}

// BuildTableRecordFTSPrefixQuery builds a safe PostgreSQL 'simple' prefix tsquery
// (e.g., "sku:* & 001:*") for GIN-indexed table_search_index / table_records search.
// Returns "" when the query has no indexable tokens.
func BuildTableRecordFTSPrefixQuery(raw string) string {
	var tokens []string
	var cur strings.Builder
	flush := func() {
		if cur.Len() == 0 {
			return
		}
		tok := cur.String()
		cur.Reset()
		if len(tok) > 64 {
			tok = tok[:64]
		}
		tokens = append(tokens, tok+":*")
	}
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			cur.WriteRune(r)
		} else {
			flush()
		}
		if len(tokens) >= 8 {
			break
		}
	}
	flush()
	return strings.Join(tokens, " & ")
}

// SearchRecords executes zero-trust, permission-scoped hybrid search across both Tier-1 JSONB
// and Tier-2 physical tables in allowedSpaceIDs:
//   - Prioritizes `table_search_index` (FTS `ts_rank_cd` + `pg_trgm` fuzzy / escaped `ILIKE`);
//   - Escapes `%`, `_`, and `\` LIKE wildcards explicitly (`ESCAPE '\'`);
//   - Enforces OSP rowFilter and PSP propertyMasks identically to QueryRecords;
//   - Eliminates blind-injection oracles by confirming matches ONLY against visible unmasked fields.
func (s *Store) SearchRecords(
	ctx context.Context,
	allowedSpaceIDs []string,
	query string,
	limit int,
	canSensitive bool,
) ([]TableRecordHit, error) {
	return s.SearchRecordsHybrid(ctx, allowedSpaceIDs, HybridSearchOptions{
		Query:        query,
		Limit:        limit,
		CanSensitive: canSensitive,
	})
}

// SearchTableRecordsHybrid executes unified hybrid search scoped to a single table (Tier-1 or Tier-2).
func (s *Store) SearchTableRecordsHybrid(
	ctx context.Context,
	tableID string,
	opts HybridSearchOptions,
) ([]TableRecordHit, error) {
	if s == nil || s.pooled == nil {
		return nil, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return nil, err
	}
	opts.TableID = schema.Table.ID
	return s.SearchRecordsHybrid(ctx, []string{schema.Table.SpaceID}, opts)
}

type searchIndexCandidate struct {
	tableID       string
	recordID      string
	spaceID       string
	lexicalScore  float64
	trgmScore     float64
	vectorScore   float64
	combinedScore float64
	matchKind     string
	updatedAt     time.Time
}

// SearchRecordsHybrid executes index-first hybrid retrieval over `table_search_index` (combining
// lexical `ts_rank_cd`, fuzzy `pg_trgm`/escaped `ILIKE`, and optional cosine vector reranking),
// secondary-verified with OSP rowFilter + PSP propertyMasks + StripSensitive across Tier-1 & Tier-2.
func (s *Store) SearchRecordsHybrid(
	ctx context.Context,
	allowedSpaceIDs []string,
	opts HybridSearchOptions,
) ([]TableRecordHit, error) {
	trimmed := strings.TrimSpace(opts.Query)
	hasVector := len(opts.QueryEmbedding) > 0
	if s == nil || s.pooled == nil || len(allowedSpaceIDs) == 0 || (trimmed == "" && !hasVector) {
		return nil, nil
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 12
	}
	if limit > MaxQueryLimit {
		limit = MaxQueryLimit
	}

	escapedQuery := escapeLike(trimmed)
	likePattern := "%" + escapedQuery + "%"
	lowerNeedle := strings.ToLower(trimmed)

	hits := make([]TableRecordHit, 0, limit)
	seen := make(map[string]struct{}, limit*2)

	// Phase 1: Query unified `table_search_index` across Tier-1 + Tier-2.
	candidates, err := s.querySearchIndexCandidates(ctx, allowedSpaceIDs, opts.TableID, trimmed, likePattern, opts.QueryEmbedding, limit*4)
	if err == nil && len(candidates) > 0 {
		byTable := make(map[string][]searchIndexCandidate)
		tableOrder := make([]string, 0, 8)
		for _, c := range candidates {
			if _, ok := byTable[c.tableID]; !ok {
				tableOrder = append(tableOrder, c.tableID)
			}
			byTable[c.tableID] = append(byTable[c.tableID], c)
		}

		for _, tid := range tableOrder {
			schema, sErr := s.GetTableWithSchema(ctx, tid)
			if sErr != nil {
				continue
			}
			pol, principal, govErr := s.resolveGovernance(ctx, schema)
			if govErr != nil {
				continue
			}
			searchableFields := filterSearchableFields(schema.Fields, opts.CanSensitive, pol, principal)
			if len(searchableFields) == 0 {
				continue
			}
			allowedKeySet := make(map[string]struct{}, len(searchableFields))
			for _, f := range searchableFields {
				allowedKeySet[f.FieldKey] = struct{}{}
			}

			cands := byTable[tid]
			candByID := make(map[string]searchIndexCandidate, len(cands))
			recIDs := make([]string, 0, len(cands))
			for _, c := range cands {
				if _, dup := candByID[c.recordID]; !dup {
					candByID[c.recordID] = c
					recIDs = append(recIDs, c.recordID)
				}
			}

			qRes, qErr := s.QueryRecords(ctx, tid, QueryRecordsInput{
				RecordIDs:        recIDs,
				Limit:            len(recIDs),
				CanViewSensitive: opts.CanSensitive,
				SkipTotal:        true,
			})
			if qErr != nil {
				continue
			}

			for _, rec := range qRes.Items {
				cand := candByID[rec.ID]
				if !verifyIndexedHitVisible(rec, allowedKeySet, pol, principal, lowerNeedle, cand.matchKind, hasVector) {
					continue
				}
				key := tid + ":" + rec.ID
				if _, dup := seen[key]; dup {
					continue
				}
				seen[key] = struct{}{}
				hits = append(hits, TableRecordHit{
					RecordID:     rec.ID,
					TableID:      schema.Table.ID,
					SpaceID:      schema.Table.SpaceID,
					TableName:    schema.Table.Name,
					TableSlug:    schema.Table.Slug,
					AutoNumber:   rec.AutoNumber,
					Data:         rec.Data,
					UpdatedAt:    rec.UpdatedAt,
					Score:        cand.combinedScore,
					MatchSnippet: buildVisibleRecordSnippet(rec, allowedKeySet, lowerNeedle, 180),
					MatchKind:    cand.matchKind,
				})
			}
		}
	}

	// Phase 2: Seamless fallback for cold/unindexed tables (or owner searching Sensitive columns
	// intentionally omitted from table_search_index), skipped when IndexOnly is requested.
	if !opts.IndexOnly && trimmed != "" && len(hits) < limit {
		fallbackHits, fbErr := s.searchRecordsScanFallback(ctx, allowedSpaceIDs, opts.TableID, likePattern, lowerNeedle, limit, opts.CanSensitive, seen)
		if fbErr != nil && len(hits) == 0 {
			return nil, fbErr
		}
		hits = append(hits, fallbackHits...)
	}

	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		if !hits[i].UpdatedAt.Equal(hits[j].UpdatedAt) {
			return hits[i].UpdatedAt.After(hits[j].UpdatedAt)
		}
		return hits[i].RecordID > hits[j].RecordID
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, nil
}

func (s *Store) querySearchIndexCandidates(
	ctx context.Context,
	allowedSpaceIDs []string,
	tableID string,
	query string,
	likePattern string,
	queryEmbedding []float32,
	maxCandidates int,
) ([]searchIndexCandidate, error) {
	if maxCandidates <= 0 {
		maxCandidates = 48
	}
	if maxCandidates > MaxQueryLimit {
		maxCandidates = MaxQueryLimit
	}

	ftsQuery := BuildTableRecordFTSPrefixQuery(query)
	useTrgm := query != "" && len([]rune(query)) >= 3 && s.hasPGTrgm(ctx) && ftsQuery != ""
	hasVector := len(queryEmbedding) > 0

	var whereClauses []string
	args := []any{allowedSpaceIDs}
	whereClauses = append(whereClauses, "space_id = ANY($1::uuid[])")

	if strings.TrimSpace(tableID) != "" {
		args = append(args, strings.TrimSpace(tableID))
		whereClauses = append(whereClauses, fmt.Sprintf("table_id = $%d::uuid", len(args)))
	}

	var matchDisjuncts []string
	ftsScoreExpr := "0.0::double precision"
	trgmScoreExpr := "0.0::double precision"

	if ftsQuery != "" {
		args = append(args, ftsQuery)
		ftsIdx := len(args)
		ftsScoreExpr = fmt.Sprintf("COALESCE(ts_rank_cd(search_tsv, to_tsquery('simple', $%d)), 0)::double precision", ftsIdx)
		matchDisjuncts = append(matchDisjuncts, fmt.Sprintf("search_tsv @@ to_tsquery('simple', $%d)", ftsIdx))
	}
	if query != "" {
		args = append(args, likePattern)
		likeIdx := len(args)
		matchDisjuncts = append(matchDisjuncts, fmt.Sprintf(`search_text ILIKE $%d ESCAPE '\'`, likeIdx))
	}
	if useTrgm {
		args = append(args, query)
		trgmIdx := len(args)
		trgmScoreExpr = fmt.Sprintf("COALESCE(word_similarity($%d, search_text), 0)::double precision", trgmIdx)
		matchDisjuncts = append(matchDisjuncts, fmt.Sprintf("word_similarity($%d, search_text) >= %f", trgmIdx, defaultTrgmSimilarityThreshold))
	}
	if hasVector {
		matchDisjuncts = append(matchDisjuncts, "embedding_json IS NOT NULL")
	}
	if len(matchDisjuncts) == 0 {
		return nil, nil
	}
	whereClauses = append(whereClauses, "("+strings.Join(matchDisjuncts, " OR ")+")")

	args = append(args, maxCandidates)
	limitIdx := len(args)

	sqlStr := fmt.Sprintf(`
		SELECT table_id::text, record_id::text, space_id::text,
		       %s AS fts_score,
		       %s AS trgm_score,
		       embedding_json,
		       updated_at
		FROM table_search_index
		WHERE %s
		ORDER BY (%s * 2.0 + %s) DESC, updated_at DESC
		LIMIT $%d
	`, ftsScoreExpr, trgmScoreExpr, strings.Join(whereClauses, " AND "), ftsScoreExpr, trgmScoreExpr, limitIdx)

	rows, err := s.pooled.Query(ctx, sqlStr, args...)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]searchIndexCandidate, 0, min(maxCandidates, 32))
	for rows.Next() {
		var c searchIndexCandidate
		var embRaw []byte
		if scanErr := rows.Scan(&c.tableID, &c.recordID, &c.spaceID, &c.lexicalScore, &c.trgmScore, &embRaw, &c.updatedAt); scanErr != nil {
			return nil, scanErr
		}
		if hasVector && len(embRaw) > 0 {
			if vec := decodeEmbeddingJSON(embRaw); len(vec) > 0 {
				sim := CosineSimilarity(queryEmbedding, vec)
				if sim > 0 {
					c.vectorScore = sim
				}
			}
		}

		// Determine dominant match kind and normalized relevance score.
		switch {
		case hasVector && c.vectorScore > 0:
			c.matchKind = SearchMatchKindHybridVector
			c.combinedScore = c.lexicalScore*1.5 + c.trgmScore*0.8 + c.vectorScore*2.0
		case c.lexicalScore > 0:
			c.matchKind = SearchMatchKindFTS
			c.combinedScore = 1.0 + c.lexicalScore + c.trgmScore*0.5
		case c.trgmScore >= defaultTrgmSimilarityThreshold:
			c.matchKind = SearchMatchKindTrgm
			c.combinedScore = c.trgmScore
		default:
			c.matchKind = SearchMatchKindILIKE
			c.combinedScore = 0.5
		}

		// When queryEmbedding is provided without text matches, drop zero-similarity candidates.
		if query == "" && hasVector && c.vectorScore <= 0 {
			continue
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].combinedScore != out[j].combinedScore {
			return out[i].combinedScore > out[j].combinedScore
		}
		return out[i].updatedAt.After(out[j].updatedAt)
	})
	return out, nil
}

func (s *Store) searchRecordsScanFallback(
	ctx context.Context,
	allowedSpaceIDs []string,
	onlyTableID string,
	likePattern string,
	lowerNeedle string,
	limit int,
	canSensitive bool,
	seen map[string]struct{},
) ([]TableRecordHit, error) {
	var tableIDs []string
	if strings.TrimSpace(onlyTableID) != "" {
		tableIDs = []string{strings.TrimSpace(onlyTableID)}
	} else {
		const maxSearchTables = 200
		tblRows, err := s.pooled.Query(ctx, `
			SELECT id::text
			FROM tables
			WHERE space_id = ANY($1::uuid[])
			ORDER BY updated_at DESC, id DESC
			LIMIT $2
		`, allowedSpaceIDs, maxSearchTables)
		if err != nil {
			return nil, mapPGError(err)
		}
		for tblRows.Next() {
			var tid string
			if tblRows.Scan(&tid) == nil && tid != "" {
				tableIDs = append(tableIDs, tid)
			}
		}
		tblRows.Close()
		if err := tblRows.Err(); err != nil {
			return nil, err
		}
	}
	if len(tableIDs) == 0 {
		return nil, nil
	}

	hits := make([]TableRecordHit, 0, limit)
	for _, tid := range tableIDs {
		schema, sErr := s.GetTableWithSchema(ctx, tid)
		if sErr != nil {
			continue
		}
		pol, principal, govErr := s.resolveGovernance(ctx, schema)
		if govErr != nil {
			continue
		}

		searchableFields := filterSearchableFields(schema.Fields, canSensitive, pol, principal)
		if len(searchableFields) == 0 {
			continue
		}

		searchSQL := buildFieldScopedSearchSQL(schema.Table.StorageTier, searchableFields)
		if searchSQL == "" {
			continue
		}

		qRes, qErr := s.QueryRecords(ctx, tid, QueryRecordsInput{
			Limit:            limit,
			Sorts:            []QuerySort{{Field: "updated_at", Desc: true}},
			CanViewSensitive: canSensitive,
			SkipTotal:        true,
			ExtraWhereSQL:    searchSQL,
			ExtraWhereArgs:   []any{likePattern},
		})
		if qErr != nil {
			continue
		}

		allowedKeySet := make(map[string]struct{}, len(searchableFields))
		for _, f := range searchableFields {
			allowedKeySet[f.FieldKey] = struct{}{}
		}

		for _, rec := range qRes.Items {
			key := tid + ":" + rec.ID
			if _, dup := seen[key]; dup {
				continue
			}
			if !recordMatchesVisibleQuery(rec, allowedKeySet, pol, principal, lowerNeedle) {
				continue
			}
			seen[key] = struct{}{}
			hits = append(hits, TableRecordHit{
				RecordID:     rec.ID,
				TableID:      schema.Table.ID,
				SpaceID:      schema.Table.SpaceID,
				TableName:    schema.Table.Name,
				TableSlug:    schema.Table.Slug,
				AutoNumber:   rec.AutoNumber,
				Data:         rec.Data,
				UpdatedAt:    rec.UpdatedAt,
				Score:        0.4,
				MatchSnippet: buildVisibleRecordSnippet(rec, allowedKeySet, lowerNeedle, 180),
				MatchKind:    SearchMatchKindScanFallback,
			})
		}
	}
	return hits, nil
}

func verifyIndexedHitVisible(
	rec Record,
	allowedKeys map[string]struct{},
	pol *contracts.TableGovernancePolicy,
	principal extsdk.Principal,
	lowerNeedle string,
	matchKind string,
	hasVector bool,
) bool {
	if hasVector && matchKind == SearchMatchKindHybridVector && lowerNeedle == "" {
		return true
	}
	if lowerNeedle != "" && recordMatchesVisibleQuery(rec, allowedKeys, pol, principal, lowerNeedle) {
		return true
	}
	if matchKind == SearchMatchKindTrgm && lowerNeedle != "" {
		visibleText := buildVisibleRecordSnippet(rec, allowedKeys, "", MaxSearchIndexTextBytes)
		if trigramSimilarity(visibleText, lowerNeedle) >= 0.30 {
			return true
		}
	}
	if hasVector && matchKind == SearchMatchKindHybridVector {
		return true
	}
	return false
}

// filterSearchableFields excludes sensitive fields (when !canSensitive) and any field masked/stripped
// by PSP propertyMasks for principal so SQL search never creates a blind-injection oracle.
func filterSearchableFields(
	fields []Field,
	canSensitive bool,
	pol *contracts.TableGovernancePolicy,
	principal extsdk.Principal,
) []Field {
	var maskedByPSP map[string]policy.MaskAction
	if pol != nil && len(pol.PropertyMasks) > 0 {
		maskedByPSP = policy.EvaluatePSP(pol.PropertyMasks, principal, nil)
	}
	out := make([]Field, 0, len(fields))
	for _, f := range fields {
		if !IsValidFieldKey(f.FieldKey) {
			continue
		}
		if f.Sensitive && !canSensitive {
			continue
		}
		if act, masked := maskedByPSP[f.FieldKey]; masked && act.Masked {
			continue
		}
		out = append(out, f)
	}
	return out
}

// buildFieldScopedSearchSQL generates a parameterized predicate referencing ONLY `$1` (the escaped
// ILIKE pattern) across explicitly allowed fields for either Tier-1 JSONB or Tier-2 physical tables.
func buildFieldScopedSearchSQL(storageTier string, fields []Field) string {
	if len(fields) == 0 {
		return ""
	}
	clauses := make([]string, 0, len(fields))
	if storageTier == StorageTierPhysical {
		for _, f := range fields {
			expr, _ := physicalFieldExpr(f)
			if expr == "" {
				continue
			}
			clauses = append(clauses, fmt.Sprintf(`(%s)::text ILIKE $1 ESCAPE '\'`, expr))
		}
	} else {
		for _, f := range fields {
			if f.Type == FieldTypeAutoNumber {
				clauses = append(clauses, `auto_number::text ILIKE $1 ESCAPE '\'`)
				continue
			}
			col := "data"
			if IsComputedFieldType(f.Type) {
				col = "computed"
			}
			clauses = append(clauses, fmt.Sprintf(`COALESCE(fdbase_jsonb_text(%s -> '%s'), '') ILIKE $1 ESCAPE '\'`, col, f.FieldKey))
		}
	}
	if len(clauses) == 0 {
		return ""
	}
	return "(" + strings.Join(clauses, " OR ") + ")"
}

func recordMatchesVisibleQuery(
	rec Record,
	allowedKeys map[string]struct{},
	pol *contracts.TableGovernancePolicy,
	principal extsdk.Principal,
	lowerNeedle string,
) bool {
	if lowerNeedle == "" {
		return false
	}
	var rowPSP map[string]policy.MaskAction
	if pol != nil && len(pol.PropertyMasks) > 0 {
		rowPSP = policy.EvaluatePSPForObject(pol.PropertyMasks, principal, nil, rec.Data)
	}
	checkMap := func(m map[string]any) bool {
		for k, v := range m {
			if _, ok := allowedKeys[k]; !ok || v == nil {
				continue
			}
			if act, masked := rowPSP[k]; masked && act.Masked {
				continue
			}
			if strings.Contains(strings.ToLower(toStringVal(v)), lowerNeedle) {
				return true
			}
		}
		return false
	}
	return checkMap(rec.Data) || checkMap(rec.Computed)
}
