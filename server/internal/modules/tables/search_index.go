package tables

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

const (
	// MaxSearchIndexTextBytes caps per-row indexed search text to avoid GIN bloat on oversized rows.
	MaxSearchIndexTextBytes = 64 * 1024
	// searchIndexRebuildBatchSize controls keyset batch size during full-table index rebuilds.
	searchIndexRebuildBatchSize = 500
	// defaultTrgmSimilarityThreshold balances typo tolerance against false positives for word_similarity.
	defaultTrgmSimilarityThreshold = 0.35
)

// SearchIndexRebuildResult reports statistics from a full-table search index rebuild.
type SearchIndexRebuildResult struct {
	TableID      string `json:"table_id"`
	IndexedRows  int    `json:"indexed_rows"`
	PrunedRows   int64  `json:"pruned_rows"`
	StorageTier  string `json:"storage_tier"`
	DurationMs   int64  `json:"duration_ms"`
	ErrorMessage string `json:"error,omitempty"`
	Err          error  `json:"-"`
}

// pgTrgmCache caches positive pg_trgm extension detection per pgxpool.Pool.
var pgTrgmCache sync.Map // map[*pgxpool.Pool]bool

func (s *Store) hasPGTrgm(ctx context.Context) bool {
	if s == nil || s.pooled == nil {
		return false
	}
	if v, ok := pgTrgmCache.Load(s.pooled); ok {
		if b, _ := v.(bool); b {
			return true
		}
	}
	var installed bool
	if err := s.pooled.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm')`).Scan(&installed); err != nil {
		return false
	}
	if installed {
		pgTrgmCache.Store(s.pooled, true)
	}
	return installed
}

// resolveGovernanceForIndexing fetches the table's governance policy unconditionally (ignoring
// WithSystemGovernanceBypass) so background indexers NEVER index PSP-governed columns into the
// shared table_search_index. Fails closed if the governance provider returns an error.
func (s *Store) resolveGovernanceForIndexing(
	ctx context.Context,
	schema TableWithSchema,
) (*contracts.TableGovernancePolicy, error) {
	if s == nil {
		return nil, nil
	}
	prov := s.resolveGovernanceProvider()
	if prov == nil {
		return nil, nil
	}
	pol, err := prov.GetTableGovernancePolicy(ctx, schema.Table.SpaceID, schema.Table.Slug)
	if err != nil {
		return nil, fmt.Errorf("%w: resolve governance policy for search index: %v", ErrForbidden, err)
	}
	return pol, nil
}

// BuildRecordSearchText builds a normalized, bounded plain-text representation of rec strictly
// from non-sensitive and non-PSP-masked fields. Sensitive fields and any field referenced by
// pol.PropertyMasks are unconditionally excluded to prevent blind-injection oracles.
func BuildRecordSearchText(
	fields []Field,
	rec Record,
	pol *contracts.TableGovernancePolicy,
) string {
	if len(fields) == 0 {
		return ""
	}
	pspProtected := make(map[string]struct{})
	if pol != nil && len(pol.PropertyMasks) > 0 {
		for _, m := range pol.PropertyMasks {
			prop := strings.TrimSpace(m.Property)
			if prop != "" {
				pspProtected[prop] = struct{}{}
			}
		}
	}

	parts := make([]string, 0, len(fields))
	for _, f := range fields {
		if !IsValidFieldKey(f.FieldKey) {
			continue
		}
		if f.Sensitive {
			continue
		}
		if _, protected := pspProtected[f.FieldKey]; protected {
			continue
		}

		var rawVal any
		switch {
		case f.Type == FieldTypeAutoNumber:
			if rec.AutoNumber > 0 {
				rawVal = strconv.FormatInt(rec.AutoNumber, 10)
			}
		case IsComputedFieldType(f.Type):
			rawVal = rec.Computed[f.FieldKey]
		default:
			rawVal = rec.Data[f.FieldKey]
		}
		if rawVal == nil {
			continue
		}
		text := normalizeIndexFragment(toStringVal(rawVal))
		if text != "" {
			parts = append(parts, text)
		}
	}

	joined := strings.Join(parts, " ")
	return truncateUTF8Bytes(joined, MaxSearchIndexTextBytes)
}

func normalizeIndexFragment(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	return strings.Join(strings.Fields(trimmed), " ")
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return strings.TrimSpace(s[:cut])
}

// upsertRecordSearchIndexTx incrementally upserts a single record's sanitized search text
// (and optional embedding vector JSON) inside an active transaction.
func upsertRecordSearchIndexTx(
	ctx context.Context,
	tx pgx.Tx,
	schema TableWithSchema,
	pol *contracts.TableGovernancePolicy,
	rec Record,
	embedding []float32,
) error {
	if tx == nil || strings.TrimSpace(rec.ID) == "" || strings.TrimSpace(schema.Table.ID) == "" {
		return nil
	}
	searchText := BuildRecordSearchText(schema.Fields, rec, pol)

	var embArg any
	if len(embedding) > 0 {
		raw, err := json.Marshal(embedding)
		if err != nil {
			return fmt.Errorf("%w: marshal embedding: %v", ErrInvalid, err)
		}
		embArg = string(raw)
	}

	_, err := tx.Exec(ctx, `
		INSERT INTO table_search_index (table_id, record_id, space_id, search_text, embedding_json, updated_at)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, now())
		ON CONFLICT (table_id, record_id) DO UPDATE SET
			space_id = EXCLUDED.space_id,
			search_text = EXCLUDED.search_text,
			embedding_json = COALESCE(EXCLUDED.embedding_json, table_search_index.embedding_json),
			updated_at = now()
	`, schema.Table.ID, rec.ID, schema.Table.SpaceID, searchText, embArg)
	return mapPGError(err)
}

// UpsertRecordSearchIndex incrementally refreshes a single active record in table_search_index
// across either Tier-1 JSONB or Tier-2 physical storage, with optional embedding storage.
func (s *Store) UpsertRecordSearchIndex(
	ctx context.Context,
	tableID, recordID string,
	embedding []float32,
) error {
	if s == nil || s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return err
	}
	pol, err := s.resolveGovernanceForIndexing(ctx, schema)
	if err != nil {
		return err
	}
	rec, err := s.driverFor(schema.Table).GetRecord(ctx, schema, recordID)
	if err != nil {
		return err
	}
	StripSensitiveRecord(schema.Fields, &rec, false)

	return s.WithRLSTx(ctx, schema.Table.SpaceID, func(tx pgx.Tx) error {
		return upsertRecordSearchIndexTx(ctx, tx, schema, pol, rec, embedding)
	})
}

// DeleteRecordSearchIndexTx removes a deleted record from table_search_index inside tx.
func DeleteRecordSearchIndexTx(ctx context.Context, tx pgx.Tx, tableID, recordID string) error {
	if tx == nil || strings.TrimSpace(tableID) == "" || strings.TrimSpace(recordID) == "" {
		return nil
	}
	_, err := tx.Exec(ctx, `
		DELETE FROM table_search_index
		WHERE table_id = $1::uuid AND record_id = $2::uuid
	`, tableID, recordID)
	return mapPGError(err)
}

// DeleteRecordSearchIndex removes a record entry from table_search_index.
func (s *Store) DeleteRecordSearchIndex(ctx context.Context, tableID, recordID string) error {
	if s == nil || s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return err
	}
	return s.WithRLSTx(ctx, schema.Table.SpaceID, func(tx pgx.Tx) error {
		return DeleteRecordSearchIndexTx(ctx, tx, schema.Table.ID, recordID)
	})
}

// RebuildTableSearchIndex synchronously rebuilds table_search_index for all active records of
// tableID (covering both Tier-1 JSONB and Tier-2 physical tables via keyset pagination) and
// prunes any stale/deleted entries while preserving existing embeddings on active rows.
func (s *Store) RebuildTableSearchIndex(ctx context.Context, tableID string) (SearchIndexRebuildResult, error) {
	started := time.Now()
	res := SearchIndexRebuildResult{TableID: tableID}
	if s == nil || s.pooled == nil {
		err := fmt.Errorf("%w: database pool is nil", ErrInvalid)
		res.Err = err
		res.ErrorMessage = err.Error()
		return res, err
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		res.Err = err
		res.ErrorMessage = err.Error()
		return res, err
	}
	res.StorageTier = schema.Table.StorageTier

	pol, err := s.resolveGovernanceForIndexing(ctx, schema)
	if err != nil {
		res.Err = err
		res.ErrorMessage = err.Error()
		return res, err
	}

	driver := s.driverFor(schema.Table)
	activeIDs := make([]string, 0, 256)
	cursor := ""

	for {
		if ctx.Err() != nil {
			res.Err = ctx.Err()
			res.ErrorMessage = ctx.Err().Error()
			return res, ctx.Err()
		}
		page, qErr := driver.QueryRecords(ctx, schema, QueryRecordsInput{
			Limit:            searchIndexRebuildBatchSize,
			Cursor:           cursor,
			Sorts:            []QuerySort{{Field: "auto_number", Desc: false}},
			CanViewSensitive: false,
			SkipTotal:        true,
		})
		if qErr != nil {
			res.Err = qErr
			res.ErrorMessage = qErr.Error()
			return res, qErr
		}
		if len(page.Items) == 0 {
			break
		}

		batchIDs := make([]string, 0, len(page.Items))
		batchTexts := make([]string, 0, len(page.Items))
		for _, rec := range page.Items {
			batchIDs = append(batchIDs, rec.ID)
			batchTexts = append(batchTexts, BuildRecordSearchText(schema.Fields, rec, pol))
		}
		activeIDs = append(activeIDs, batchIDs...)

		if err := s.WithRLSTx(ctx, schema.Table.SpaceID, func(tx pgx.Tx) error {
			_, execErr := tx.Exec(ctx, `
				INSERT INTO table_search_index (table_id, record_id, space_id, search_text, updated_at)
				SELECT $1::uuid, u.record_id, $2::uuid, u.search_text, now()
				FROM unnest($3::uuid[], $4::text[]) AS u(record_id, search_text)
				ON CONFLICT (table_id, record_id) DO UPDATE SET
					space_id = EXCLUDED.space_id,
					search_text = EXCLUDED.search_text,
					updated_at = now()
			`, schema.Table.ID, schema.Table.SpaceID, batchIDs, batchTexts)
			return mapPGError(execErr)
		}); err != nil {
			res.Err = err
			res.ErrorMessage = err.Error()
			return res, err
		}
		res.IndexedRows += len(batchIDs)

		if page.NextCursor == "" || len(page.Items) < searchIndexRebuildBatchSize {
			break
		}
		cursor = page.NextCursor
	}

	// Prune stale index entries whose records were deleted.
	if err := s.WithRLSTx(ctx, schema.Table.SpaceID, func(tx pgx.Tx) error {
		var tagRows int64
		if len(activeIDs) == 0 {
			tag, execErr := tx.Exec(ctx, `DELETE FROM table_search_index WHERE table_id = $1::uuid`, schema.Table.ID)
			if execErr != nil {
				return mapPGError(execErr)
			}
			tagRows = tag.RowsAffected()
		} else {
			tag, execErr := tx.Exec(ctx, `
				DELETE FROM table_search_index
				WHERE table_id = $1::uuid AND NOT (record_id = ANY($2::uuid[]))
			`, schema.Table.ID, activeIDs)
			if execErr != nil {
				return mapPGError(execErr)
			}
			tagRows = tag.RowsAffected()
		}
		res.PrunedRows = tagRows
		return nil
	}); err != nil {
		res.Err = err
		res.ErrorMessage = err.Error()
		return res, err
	}

	res.DurationMs = time.Since(started).Milliseconds()
	return res, nil
}

// RebuildTableSearchIndexAsync runs RebuildTableSearchIndex asynchronously in a background
// goroutine and delivers the final SearchIndexRebuildResult on the returned buffered channel.
func (s *Store) RebuildTableSearchIndexAsync(ctx context.Context, tableID string) <-chan SearchIndexRebuildResult {
	ch := make(chan SearchIndexRebuildResult, 1)
	go func() {
		defer close(ch)
		res, _ := s.RebuildTableSearchIndex(ctx, tableID)
		ch <- res
	}()
	return ch
}

// CosineSimilarity computes the cosine similarity between two embedding vectors in [-1, 1].
// Returns 0 when vectors are empty, mismatched in length, or contain non-finite values.
func CosineSimilarity(a, b []float32) float64 {
	if len(a) == 0 || len(a) != len(b) {
		return 0
	}
	var dot, normA, normB float64
	for i := range a {
		fa := float64(a[i])
		fb := float64(b[i])
		if math.IsNaN(fa) || math.IsInf(fa, 0) || math.IsNaN(fb) || math.IsInf(fb, 0) {
			return 0
		}
		dot += fa * fb
		normA += fa * fa
		normB += fb * fb
	}
	if normA <= 0 || normB <= 0 {
		return 0
	}
	return dot / (math.Sqrt(normA) * math.Sqrt(normB))
}

func decodeEmbeddingJSON(raw []byte) []float32 {
	if len(raw) == 0 {
		return nil
	}
	var vec []float32
	if err := json.Unmarshal(raw, &vec); err != nil {
		return nil
	}
	return vec
}

// buildVisibleRecordSnippet extracts a compact match snippet strictly from already-authorized,
// visible unmasked field values of rec.
func buildVisibleRecordSnippet(rec Record, allowedKeys map[string]struct{}, lowerNeedle string, maxLen int) string {
	if maxLen <= 0 {
		maxLen = 160
	}
	keys := make([]string, 0, len(rec.Data)+len(rec.Computed))
	seen := make(map[string]struct{}, len(rec.Data)+len(rec.Computed))
	for k := range rec.Data {
		if _, ok := allowedKeys[k]; ok {
			keys = append(keys, k)
			seen[k] = struct{}{}
		}
	}
	for k := range rec.Computed {
		if _, ok := allowedKeys[k]; ok {
			if _, dup := seen[k]; !dup {
				keys = append(keys, k)
			}
		}
	}
	sort.Strings(keys)

	var bestMatch string
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		v, ok := rec.Data[k]
		if !ok || v == nil {
			v = rec.Computed[k]
		}
		if v == nil {
			continue
		}
		s := normalizeIndexFragment(toStringVal(v))
		if s == "" {
			continue
		}
		parts = append(parts, s)
		if bestMatch == "" && lowerNeedle != "" && strings.Contains(strings.ToLower(s), lowerNeedle) {
			bestMatch = s
		}
	}
	if bestMatch != "" {
		return truncateUTF8Bytes(bestMatch, maxLen)
	}
	return truncateUTF8Bytes(strings.Join(parts, " · "), maxLen)
}

// trigramSimilarity computes a pure-Go word-coverage trigram similarity over lowercased runes
// (mirroring PostgreSQL pg_trgm `word_similarity`) so fuzzy hits can be secondary-verified against
// visible unmasked fields without creating a blind-injection oracle on masked/sensitive fields.
func trigramSimilarity(text, query string) float64 {
	ta := runeTrigrams(text)
	tb := runeTrigrams(query)
	if len(ta) == 0 || len(tb) == 0 {
		return 0
	}
	inter := 0
	for g := range tb {
		if _, ok := ta[g]; ok {
			inter++
		}
	}
	return float64(inter) / float64(len(tb))
}

func runeTrigrams(s string) map[string]struct{} {
	words := strings.Fields(strings.ToLower(strings.TrimSpace(s)))
	if len(words) == 0 {
		return nil
	}
	out := make(map[string]struct{}, 16)
	for _, w := range words {
		padded := []rune("  " + w + " ")
		if len(padded) < 3 {
			continue
		}
		for i := 0; i <= len(padded)-3; i++ {
			out[string(padded[i:i+3])] = struct{}{}
		}
	}
	return out
}
