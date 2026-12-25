package ontologywire

import (
	"context"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	_ contracts.RowAggregator                     = (*TablesAdapter)(nil)
	_ contracts.KeyLookupBackend                  = (*TablesAdapter)(nil)
	_ contracts.IndexEnsurer                      = (*TablesAdapter)(nil)
	_ ontology.KeyLookupExternalProjectionBackend = (*ConnectorsAdapter)(nil)
)

// AggregateRows pushes COUNT/SUM/AVG/MIN/MAX aggregations into PostgreSQL 17 inside modules/tables
// in a single RTT, eliminating the legacy 250-RTT OFFSET scan and 50k cap.
func (a *TablesAdapter) AggregateRows(
	ctx context.Context,
	spaceID, tableSlug string,
	req contracts.PushdownAggregateRequest,
) (*contracts.PushdownAggregateResult, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	extraSQL, extraArgs := ontology.CombineParameterizedWhereSQL(
		req.OSPWhereSQL, req.OSPWhereArgs,
		req.FilterWhereSQL, req.FilterWhereArgs,
	)
	specs := make([]tables.RowAggregateSpec, len(req.Aggregates))
	for i, sp := range req.Aggregates {
		specs[i] = tables.RowAggregateSpec{
			Alias:    sp.Alias,
			Op:       sp.Op,
			Property: sp.Property,
		}
	}
	res, err := a.Store.AggregateRows(ctx, tws.Table.ID, tables.AggregateRowsInput{
		Aggregates:       specs,
		ExtraWhereSQL:    extraSQL,
		ExtraWhereArgs:   extraArgs,
		CanViewSensitive: true, // PSP validation happens fail-closed inside modules/ontology before pushdown
	})
	if err != nil {
		return nil, err
	}
	return &contracts.PushdownAggregateResult{
		Aggregations: res.Aggregations,
		Total:        int(res.Total),
		Pushed:       true,
	}, nil
}

// QueryByKeys pushes indexed `WHERE id = ANY($1)` / `WHERE fdbase_jsonb_text(data -> key) = ANY($1)`
// semi-join lookups into modules/tables for zero-full-scan multi-hop graph traversal.
func (a *TablesAdapter) QueryByKeys(
	ctx context.Context,
	spaceID, tableSlug string,
	req contracts.PushdownKeysRequest,
) ([]contracts.BackingRow, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	if len(req.Keys) == 0 {
		return []contracts.BackingRow{}, nil
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	spaceSeg := strings.TrimSpace(req.SpaceSlug)
	if spaceSeg == "" {
		spaceSeg = spaceID
	}
	extraSQL, extraArgs := ontology.CombineParameterizedWhereSQL(
		req.OSPWhereSQL, req.OSPWhereArgs,
		req.FilterWhereSQL, req.FilterWhereArgs,
	)
	recs, err := a.Store.QueryRecordsByKeys(ctx, tws.Table.ID, tables.QueryRecordsByKeysInput{
		KeyProperty:      req.KeyProperty,
		PrimaryKeyProp:   req.PrimaryKeyProp,
		Keys:             req.Keys,
		ExtraWhereSQL:    extraSQL,
		ExtraWhereArgs:   extraArgs,
		CanViewSensitive: true,
		Limit:            req.Limit,
	})
	if err != nil {
		return nil, err
	}
	out := make([]contracts.BackingRow, 0, len(recs))
	for _, r := range recs {
		br := tableRecordToBacking(spaceSeg, tws.Table.ID, r)
		out = append(out, contracts.BackingRow{
			ID:         br.ID,
			BackingURI: br.BackingURI,
			Properties: br.Properties,
			UpdatedAt:  br.UpdatedAt,
		})
	}
	return out, nil
}

// EnsurePropertyIndexes best-effort provisions partial CONCURRENTLY B-Tree expression indexes
// on hot OSP, LinkType.Join, and PrimaryKey columns inside modules/tables.
func (a *TablesAdapter) EnsurePropertyIndexes(ctx context.Context, spaceID, tableSlug string, propertyKeys []string) error {
	if a == nil || a.Store == nil || len(propertyKeys) == 0 {
		return nil
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil // Best-effort: backing table may be created after schema registration
	}
	return a.Store.EnsureFieldsIndexed(ctx, tws.Table.ID, propertyKeys)
}

// QueryProjectionsByKeys pushes semi-join key lookups (`p.source_pk = ANY($1)` or
// `fdbase_jsonb_text(payload_jsonb -> key) = ANY($1)`) into modules/connectors via L2 ProjectionReader.
func (a *ConnectorsAdapter) QueryProjectionsByKeys(
	ctx context.Context,
	spaceID, connectorSlug, sourceTable string,
	req contracts.PushdownKeysRequest,
) ([]ontology.BackingRecord, error) {
	a.mu.RLock()
	reader := a.reader
	a.mu.RUnlock()
	if reader == nil {
		return nil, fmt.Errorf("%w: connectors projection reader is not active", ontology.ErrBackingUnavailable)
	}
	if len(req.Keys) == 0 {
		return []ontology.BackingRecord{}, nil
	}

	var orgID, spaceSlug string
	if a.store != nil && strings.TrimSpace(spaceID) != "" {
		if sl, oid, lErr := lookupSpaceByID(ctx, a.store, spaceID); lErr == nil {
			orgID = oid
			spaceSlug = sl
		}
	}
	spaceSeg := spaceSlug
	if spaceSeg == "" {
		spaceSeg = spaceID
	}

	keyProp := strings.TrimSpace(req.KeyProperty)
	pkProp := strings.TrimSpace(req.PrimaryKeyProp)
	if keyProp != "" && !extsdk.IsValidOntologyIdent(keyProp) {
		return nil, fmt.Errorf("%w: invalid key property %q", ontology.ErrInvalidInput, keyProp)
	}
	if pkProp != "" && !extsdk.IsValidOntologyIdent(pkProp) {
		pkProp = ""
	}

	baseExtraSQL, baseExtraArgs := ontology.CombineParameterizedWhereSQL(
		req.OSPWhereSQL, req.OSPWhereArgs,
		req.FilterWhereSQL, req.FilterWhereArgs,
	)

	// Deduplicate keys and chunk to keep each projection query bounded.
	seenKey := make(map[string]struct{}, len(req.Keys))
	dedup := make([]string, 0, len(req.Keys))
	for _, k := range req.Keys {
		if k == "" {
			continue
		}
		if _, dup := seenKey[k]; dup {
			continue
		}
		seenKey[k] = struct{}{}
		dedup = append(dedup, k)
	}
	if len(dedup) == 0 {
		return []ontology.BackingRecord{}, nil
	}

	const keyChunk = 500
	out := make([]ontology.BackingRecord, 0, min(len(dedup), 256))
	seenPK := make(map[string]struct{}, len(dedup))

	for start := 0; start < len(dedup); start += keyChunk {
		end := start + keyChunk
		if end > len(dedup) {
			end = len(dedup)
		}
		chunk := dedup[start:end]

		var keySQL string
		var keyArgs []any
		switch {
		case keyProp == "" || keyProp == "source_pk":
			if pkProp != "" && pkProp != "source_pk" {
				keySQL = fmt.Sprintf("(p.source_pk = ANY($1::text[]) OR fdbase_jsonb_text(payload_jsonb -> '%s') = ANY($1::text[]))", pkProp)
			} else {
				keySQL = "(p.source_pk = ANY($1::text[]))"
			}
			keyArgs = []any{chunk}
		case pkProp != "" && keyProp == pkProp:
			keySQL = fmt.Sprintf("(p.source_pk = ANY($1::text[]) OR fdbase_jsonb_text(payload_jsonb -> '%s') = ANY($1::text[]))", keyProp)
			keyArgs = []any{chunk}
		default:
			keySQL = fmt.Sprintf("(fdbase_jsonb_text(payload_jsonb -> '%s') = ANY($1::text[]))", keyProp)
			keyArgs = []any{chunk}
		}

		combinedSQL, combinedArgs := ontology.CombineParameterizedWhereSQL(baseExtraSQL, baseExtraArgs, keySQL, keyArgs)
		offset := 0
		for {
			pageLimit := 500
			if req.Limit > 0 {
				rem := req.Limit - len(out)
				if rem <= 0 {
					return out, nil
				}
				if rem < pageLimit {
					pageLimit = rem
				}
			}
			rows, _, err := reader.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
				OrgID:          orgID,
				SpaceID:        spaceID,
				ConnectorSlug:  connectorSlug,
				SourceTable:    sourceTable,
				Limit:          pageLimit,
				Offset:         offset,
				ExtraWhereSQL:  combinedSQL,
				ExtraWhereArgs: combinedArgs,
				Sorts:          []extsdk.ProjectionSort{{Property: "source_pk", Desc: false}},
			})
			if err != nil {
				return nil, err
			}
			for _, r := range rows {
				if _, dup := seenPK[r.SourcePK]; dup {
					continue
				}
				seenPK[r.SourcePK] = struct{}{}
				out = append(out, projectionRowToBacking(spaceSeg, r))
			}
			if len(rows) < pageLimit {
				break
			}
			offset += len(rows)
		}
	}

	return out, nil
}
