package tables

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	// Edge types persisted in table_field_deps.
	DepEdgeSameRow           = "same_row"
	DepEdgeViaLink           = "via_link"
	DepEdgeConditionalRollup = "conditional_rollup"
	DepEdgeAIInput           = "ai_input"

	// Thresholds for synchronous vs async PG17 SKIP LOCKED recalculation routing.
	SyncCalcRowThreshold = 200
	SyncCalcMaxDepth     = 2
	MaxDAGHopDepth       = 10

	// CalcJobFullScanFoldThreshold collapses dirty_record_ids into full_table_scan=true
	// whenever coalesced dirty rows exceed 5,000, preventing UUID[] TOAST write amplification.
	CalcJobFullScanFoldThreshold = 5000
)

// FieldDepEdge represents one directed dependency edge in table_field_deps:
// (TableID, FieldKey) depends on (DependsOnTableID, DependsOnFieldKey).
type FieldDepEdge struct {
	TableID           string `json:"table_id"`
	FieldKey          string `json:"field_key"`
	DependsOnTableID  string `json:"depends_on_table_id"`
	DependsOnFieldKey string `json:"depends_on_field_key"`
	EdgeType          string `json:"edge_type"`
}

// DownstreamDirtyTarget identifies a downstream table/field and exact pruned record IDs
// affected by an upstream table mutation.
type DownstreamDirtyTarget struct {
	TableID        string
	FieldKey       string
	DirtyRecordIDs []string
	FullTableScan  bool
}

// ExtractFieldDepEdges inspects all formula, lookup, rollup, and AI fields in a table
// and emits their normalized directed dependency edges for table_field_deps.
func ExtractFieldDepEdges(tableID string, fields []Field) []FieldDepEdge {
	byKey := make(map[string]Field, len(fields))
	byName := make(map[string]Field, len(fields))
	for _, f := range fields {
		byKey[f.FieldKey] = f
		if f.Name != "" {
			if _, exists := byName[f.Name]; !exists {
				byName[f.Name] = f
			}
		}
	}

	seen := make(map[string]struct{})
	var edges []FieldDepEdge
	addEdge := func(fieldKey, depTableID, depFieldKey, edgeType string) {
		if fieldKey == "" || depTableID == "" || depFieldKey == "" {
			return
		}
		k := tableID + "|" + fieldKey + "|" + depTableID + "|" + depFieldKey
		if _, dup := seen[k]; dup {
			return
		}
		seen[k] = struct{}{}
		edges = append(edges, FieldDepEdge{
			TableID:           tableID,
			FieldKey:          fieldKey,
			DependsOnTableID:  depTableID,
			DependsOnFieldKey: depFieldKey,
			EdgeType:          edgeType,
		})
	}

	for _, f := range fields {
		switch f.Type {
		case FieldTypeFormula:
			exprStr := GetFormulaExpression(f)
			idents, err := ExtractExpressionIdentifiers(exprStr)
			if err != nil {
				continue
			}
			for _, ident := range idents {
				if ident == "auto_number" {
					continue
				}
				if dep, ok := byKey[ident]; ok {
					addEdge(f.FieldKey, tableID, dep.FieldKey, DepEdgeSameRow)
				} else if dep, ok := byName[ident]; ok {
					addEdge(f.FieldKey, tableID, dep.FieldKey, DepEdgeSameRow)
				} else if strings.HasSuffix(ident, "_currency") {
					base := strings.TrimSuffix(ident, "_currency")
					if dep, ok := byKey[base]; ok && dep.Type == FieldTypeCurrency {
						addEdge(f.FieldKey, tableID, dep.FieldKey, DepEdgeSameRow)
					}
				}
			}

		case FieldTypeLookup, FieldTypeRollup:
			if f.Options == nil {
				continue
			}
			linkKey, _ := f.Options["link_field_key"].(string)
			targetFieldKey, _ := f.Options["target_field_key"].(string)
			linkKey = strings.TrimSpace(linkKey)
			targetFieldKey = strings.TrimSpace(targetFieldKey)
			if linkKey != "" {
				if linkField, ok := byKey[linkKey]; ok {
					addEdge(f.FieldKey, tableID, linkField.FieldKey, DepEdgeSameRow)
					targetTableID, _ := linkField.Options["target_table_id"].(string)
					targetTableID = strings.TrimSpace(targetTableID)
					if _, uErr := uuid.Parse(targetTableID); uErr == nil && targetFieldKey != "" {
						edgeType := DepEdgeViaLink
						if f.Type == FieldTypeRollup {
							if _, hasCond := f.Options["filter"]; hasCond {
								edgeType = DepEdgeConditionalRollup
							} else if _, hasCond := f.Options["condition"]; hasCond {
								edgeType = DepEdgeConditionalRollup
							}
						}
						addEdge(f.FieldKey, targetTableID, targetFieldKey, edgeType)
					}
				}
			}

		case FieldTypeAI:
			if f.Options == nil {
				continue
			}
			for _, optKey := range []string{"input_fields", "source_fields", "input_field_keys"} {
				for _, ref := range extractStringSlice(f.Options[optKey]) {
					if dep, ok := byKey[ref]; ok {
						addEdge(f.FieldKey, tableID, dep.FieldKey, DepEdgeAIInput)
					}
				}
			}
		}
	}
	return edges
}

// DetectFieldGraphCycle runs Kahn's topological sort across all field dependency edges
// (both same-table and cross-table) and returns ErrCyclicFormula listing the offending nodes
// if any field-level cycle exists.
//
// Legitimate self-referencing tables (e.g., table A's rollup field `children_sum` reading
// table A's base numeric field `amount` via a self-link) have NO field-level cycle
// (`A.children_sum -> A.amount`) and are cleanly permitted (guarded at runtime by MaxDAGHopDepth=10).
func DetectFieldGraphCycle(edges []FieldDepEdge) ([]string, error) {
	if len(edges) == 0 {
		return nil, nil
	}
	nodeKey := func(tid, fkey string) string { return tid + "." + fkey }

	// Directed graph: upstream -> downstream (so downstream has in-degree from its dependencies).
	nodes := make(map[string]struct{})
	adj := make(map[string][]string)
	inDegree := make(map[string]int)

	for _, e := range edges {
		down := nodeKey(e.TableID, e.FieldKey)
		up := nodeKey(e.DependsOnTableID, e.DependsOnFieldKey)
		if down == up {
			return []string{down}, fmt.Errorf("%w: self-referencing field cycle on %s", ErrCyclicFormula, down)
		}
		nodes[down] = struct{}{}
		nodes[up] = struct{}{}
		adj[up] = append(adj[up], down)
		inDegree[down]++
		if _, ok := inDegree[up]; !ok {
			inDegree[up] = 0
		}
	}

	queue := make([]string, 0, len(nodes))
	for n := range nodes {
		if inDegree[n] == 0 {
			queue = append(queue, n)
		}
	}
	sort.Strings(queue)

	visited := 0
	for len(queue) > 0 {
		curr := queue[0]
		queue = queue[1:]
		visited++
		for _, nxt := range adj[curr] {
			inDegree[nxt]--
			if inDegree[nxt] == 0 {
				queue = append(queue, nxt)
			}
		}
	}

	if visited == len(nodes) {
		return nil, nil
	}

	var cycleNodes []string
	for n, deg := range inDegree {
		if deg > 0 {
			cycleNodes = append(cycleNodes, n)
		}
	}
	sort.Strings(cycleNodes)
	return cycleNodes, fmt.Errorf("%w: cycle involving fields [%s]", ErrCyclicFormula, strings.Join(cycleNodes, ", "))
}

// SyncFieldDependenciesTx validates the full cross-table DAG via Kahn's algorithm and atomically
// persists tableID's outgoing dependency edges into `table_field_deps`.
func (s *Store) SyncFieldDependenciesTx(ctx context.Context, tx pgx.Tx, tableID string, fields []Field) error {
	newEdges := ExtractFieldDepEdges(tableID, fields)

	// Load all existing edges belonging to OTHER tables so cross-table cycles (A -> B -> A) are caught.
	rows, err := tx.Query(ctx, `
		SELECT table_id::text, field_key, depends_on_table_id::text, depends_on_field_key, edge_type
		FROM table_field_deps
		WHERE table_id <> $1::uuid
	`, tableID)
	if err != nil {
		return mapPGError(err)
	}
	combined := make([]FieldDepEdge, 0, len(newEdges)+16)
	combined = append(combined, newEdges...)
	for rows.Next() {
		var e FieldDepEdge
		if scanErr := rows.Scan(&e.TableID, &e.FieldKey, &e.DependsOnTableID, &e.DependsOnFieldKey, &e.EdgeType); scanErr != nil {
			rows.Close()
			return scanErr
		}
		combined = append(combined, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	if _, err := DetectFieldGraphCycle(combined); err != nil {
		return err
	}

	if _, err := tx.Exec(ctx, `DELETE FROM table_field_deps WHERE table_id = $1::uuid`, tableID); err != nil {
		return mapPGError(err)
	}
	for _, e := range newEdges {
		if _, err := tx.Exec(ctx, `
			INSERT INTO table_field_deps (table_id, field_key, depends_on_table_id, depends_on_field_key, edge_type)
			VALUES ($1::uuid, $2, $3::uuid, $4, $5)
			ON CONFLICT (table_id, field_key, depends_on_table_id, depends_on_field_key)
			DO UPDATE SET edge_type = EXCLUDED.edge_type
		`, e.TableID, e.FieldKey, e.DependsOnTableID, e.DependsOnFieldKey, e.EdgeType); err != nil {
			return mapPGError(err)
		}
	}
	return nil
}

// EnqueueCalcJob inserts or coalesces an async recalculation job in `table_calc_jobs`.
// Guarantees:
//   - Bounded anti-starvation coalescing: `available_at = LEAST(created_at + 2s, now() + 300ms)`
//     so continuous bursts never starve recalculation beyond 2 seconds.
//   - Dirty-row overflow folding: once dirty_record_ids exceeds 5,000 rows, collapses to
//     `full_table_scan = TRUE` and clears `dirty_record_ids = '{}'` to avoid TOAST bloat.
func (s *Store) EnqueueCalcJob(
	ctx context.Context,
	tableID string,
	fieldKey string,
	dirtyRecordIDs []string,
	fullTableScan bool,
	hopCount int,
) error {
	if s == nil || s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if hopCount > MaxDAGHopDepth {
		return nil // Hard hop ceiling reached; prevent infinite cascade.
	}
	fk := strings.TrimSpace(fieldKey)
	if fk == "" {
		fk = "*"
	}

	deduped := deduplicateValidUUIDs(dirtyRecordIDs)
	if fullTableScan || len(deduped) > CalcJobFullScanFoldThreshold {
		fullTableScan = true
		deduped = []string{}
	}

	_, err := s.pooled.Exec(ctx, `
		INSERT INTO table_calc_jobs (
			table_id, field_key, dirty_record_ids, full_table_scan, hop_count, status, available_at
		)
		VALUES ($1::uuid, $2, $3::uuid[], $4, $5, 'pending', now() + interval '300 milliseconds')
		ON CONFLICT (table_id, field_key) WHERE status = 'pending'
		DO UPDATE SET
			dirty_record_ids = CASE
				WHEN table_calc_jobs.full_table_scan
				  OR EXCLUDED.full_table_scan
				  OR cardinality(table_calc_jobs.dirty_record_ids) + cardinality(EXCLUDED.dirty_record_ids) > $6
				THEN '{}'::uuid[]
				ELSE (
					SELECT COALESCE(array_agg(DISTINCT u), '{}'::uuid[])
					FROM unnest(array_cat(table_calc_jobs.dirty_record_ids, EXCLUDED.dirty_record_ids)) AS u
				)
			END,
			full_table_scan = (
				table_calc_jobs.full_table_scan
				OR EXCLUDED.full_table_scan
				OR cardinality(table_calc_jobs.dirty_record_ids) + cardinality(EXCLUDED.dirty_record_ids) > $6
			),
			hop_count = GREATEST(table_calc_jobs.hop_count, EXCLUDED.hop_count),
			available_at = LEAST(
				table_calc_jobs.created_at + interval '2 seconds',
				now() + interval '300 milliseconds'
			),
			updated_at = now()
	`, tableID, fk, deduped, fullTableScan, hopCount, CalcJobFullScanFoldThreshold)
	return mapPGError(err)
}

// FindAffectedDownstream performs precise dirty-row pruning using the covering index
// `idx_table_record_links_to_cover` on `table_record_links` and persistent `table_field_deps`.
// Legitimate self-referencing tables are included (no longer silently skipped) and bounded by MaxDAGHopDepth.
func (s *Store) FindAffectedDownstream(
	ctx context.Context,
	sourceTableID string,
	dirtyRecordIDs []string,
) ([]DownstreamDirtyTarget, error) {
	if s == nil || s.pooled == nil || len(dirtyRecordIDs) == 0 {
		return nil, nil
	}
	validIDs := deduplicateValidUUIDs(dirtyRecordIDs)
	if len(validIDs) == 0 {
		return nil, nil
	}

	// Precise dirty-row pruning via idx_table_record_links_to_cover (to_table_id, to_record_id, field_id INCLUDE from_record_id).
	rows, err := s.pooled.Query(ctx, `
		SELECT DISTINCT from_table_id::text, from_record_id::text
		FROM table_record_links
		WHERE to_table_id = $1::uuid
		  AND to_record_id = ANY($2::uuid[])
	`, sourceTableID, validIDs)
	if err != nil {
		return nil, mapPGError(err)
	}
	dirtyByTable := make(map[string][]string)
	for rows.Next() {
		var fromTableID, fromRecordID string
		if rows.Scan(&fromTableID, &fromRecordID) == nil {
			dirtyByTable[fromTableID] = append(dirtyByTable[fromTableID], fromRecordID)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(dirtyByTable) == 0 {
		return nil, nil
	}

	// Map downstream tables to their primary dependent field_key from table_field_deps (fallback "*").
	depFieldByTable := make(map[string]string)
	depRows, err := s.pooled.Query(ctx, `
		SELECT DISTINCT table_id::text, field_key
		FROM table_field_deps
		WHERE depends_on_table_id = $1::uuid
		  AND edge_type IN ('via_link', 'conditional_rollup')
		ORDER BY table_id::text, field_key ASC
	`, sourceTableID)
	if err == nil {
		for depRows.Next() {
			var tid, fk string
			if depRows.Scan(&tid, &fk) == nil {
				if _, exists := depFieldByTable[tid]; !exists {
					depFieldByTable[tid] = fk
				}
			}
		}
		depRows.Close()
	}

	targets := make([]DownstreamDirtyTarget, 0, len(dirtyByTable))
	for downTableID, recIDs := range dirtyByTable {
		dedupRecs := deduplicateValidUUIDs(recIDs)
		if len(dedupRecs) == 0 {
			continue
		}
		fk := depFieldByTable[downTableID]
		if fk == "" {
			fk = "*"
		}
		fullScan := len(dedupRecs) > CalcJobFullScanFoldThreshold
		if fullScan {
			dedupRecs = nil
		}
		targets = append(targets, DownstreamDirtyTarget{
			TableID:        downTableID,
			FieldKey:       fk,
			DirtyRecordIDs: dedupRecs,
			FullTableScan:  fullScan,
		})
	}
	return targets, nil
}

// PropagateRecordChanges routes downstream recalculations based on impact size and hop depth:
//   - <= 200 dirty rows AND hop depth <= 2: synchronous recalculation (instant WYSIWYG feedback),
//     continuing recursively along the dependency graph.
//   - > 200 dirty rows OR hop depth > 2 (up to MaxDAGHopDepth=10): enqueues bounded-coalesced
//     async jobs in `table_calc_jobs` for CalcWorker multi-hop relay (fixing A->B->C broken chains).
func (s *Store) PropagateRecordChanges(
	ctx context.Context,
	sourceTableID string,
	dirtyRecordIDs []string,
	currentHop int,
) {
	if s == nil || s.pooled == nil || len(dirtyRecordIDs) == 0 || currentHop >= MaxDAGHopDepth {
		return
	}
	nextHop := currentHop + 1
	targets, err := s.FindAffectedDownstream(ctx, sourceTableID, dirtyRecordIDs)
	if err != nil || len(targets) == 0 {
		return
	}

	for _, target := range targets {
		// Prevent infinite direct self-loop on the exact same records when a row links to itself.
		if target.TableID == sourceTableID {
			filtered := subtractRecordIDs(target.DirtyRecordIDs, dirtyRecordIDs)
			if len(filtered) == 0 && !target.FullTableScan {
				continue
			}
			target.DirtyRecordIDs = filtered
		}

		if !target.FullTableScan && len(target.DirtyRecordIDs) <= SyncCalcRowThreshold && nextHop <= SyncCalcMaxDepth {
			if _, err := s.RecalculateRecords(ctx, target.TableID, target.DirtyRecordIDs); err == nil {
				s.PropagateRecordChanges(ctx, target.TableID, target.DirtyRecordIDs, nextHop)
			}
			continue
		}
		_ = s.EnqueueCalcJob(ctx, target.TableID, target.FieldKey, target.DirtyRecordIDs, target.FullTableScan, nextHop)
	}
}

func deduplicateValidUUIDs(ids []string) []string {
	if len(ids) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(ids))
	out := make([]string, 0, len(ids))
	for _, raw := range ids {
		trimmed := strings.TrimSpace(raw)
		if _, err := uuid.Parse(trimmed); err != nil {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out
}

func subtractRecordIDs(all, exclude []string) []string {
	if len(all) == 0 || len(exclude) == 0 {
		return all
	}
	ex := make(map[string]struct{}, len(exclude))
	for _, id := range exclude {
		ex[id] = struct{}{}
	}
	out := make([]string, 0, len(all))
	for _, id := range all {
		if _, skip := ex[id]; !skip {
			out = append(out, id)
		}
	}
	return out
}
