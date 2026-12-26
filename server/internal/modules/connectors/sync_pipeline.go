package connectors

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	copyStageTableName = "_fdb_conn_proj_stage"
)

var copyStageColumns = []string{
	"source_system",
	"source_table",
	"source_pk",
	"payload_jsonb",
	"cursor_value",
	"source_checksum",
	"source_etag",
	"synced_at",
	"deleted_at",
}

type syncPipelineConfig struct {
	src                   *ConnectorSource
	driver                Driver
	session               SyncSession
	secrets               map[string]string
	principal             extsdk.Principal
	runID                 string
	spaceSlug             string
	sourceTable           string
	syncMode              extsdk.SyncMode
	cursorBefore          *extsdk.SyncCursor
	batchSize             int
	maxBatches            int
	checkpointEvery       int
	pipelineBuffer        int
	coldBackfill          bool
	coldBackfillThreshold int
	forcePruneMissing     bool
}

type syncPipelineBatch struct {
	batchIdx        int
	records         []extsdk.ProjectedRecord
	nextCursor      *extsdk.SyncCursor
	completedStream bool
	err             error
}

type syncPipelineResult struct {
	cursorAfter      *extsdk.SyncCursor
	rowsFetched      int
	rowsUpserted     int
	rowsDeleted      int
	batchesIngested  int
	checkpointsSaved int
	usedCopyFastPath bool
}

func cloneSyncCursor(c *extsdk.SyncCursor) *extsdk.SyncCursor {
	if c == nil {
		return nil
	}
	cp := *c
	return &cp
}

func syncCursorKey(c *extsdk.SyncCursor) string {
	if c == nil {
		return ""
	}
	return c.Value + "|" + c.OpaqueToken
}

// prepareProjectedBatchRows validates, extracts zero-decode RawJSON payloads and cursor values,
// computes deterministic checksums, and deduplicates by (source_table, source_pk) keeping last-write-wins
// so PG ON CONFLICT DO UPDATE never hits SQLSTATE 21000 on duplicate keys within one batch.
func prepareProjectedBatchRows(
	src *ConnectorSource,
	defaultTable string,
	records []extsdk.ProjectedRecord,
) ([]projectedBatchRow, error) {
	if len(records) == 0 {
		return nil, nil
	}
	cursorCol := strings.TrimSpace(src.CursorColumn)
	defaultSourceSystem := string(src.Driver) + ":" + src.Slug
	fallbackNow := time.Now().UTC()

	rows := make([]projectedBatchRow, 0, len(records))
	seen := make(map[projectedBatchKey]int, len(records))

	for _, rec := range records {
		if rec.Lineage.SyncedAt.IsZero() {
			rec.Lineage.SyncedAt = fallbackNow
		}
		if strings.TrimSpace(rec.Lineage.SourceSystem) == "" {
			rec.Lineage.SourceSystem = defaultSourceSystem
		}
		if strings.TrimSpace(rec.Lineage.SourcePK) == "" {
			rec.Lineage.SourcePK = rec.SourcePK
		}
		if err := rec.Validate(); err != nil {
			return nil, fmt.Errorf("%w: invalid projected record: %v", ErrInvalidInput, err)
		}
		tbl := strings.TrimSpace(rec.Lineage.SourceTable)
		if tbl == "" {
			tbl = defaultTable
		}

		var payloadJSON json.RawMessage
		if len(rec.RawJSON) > 0 {
			payloadJSON = bytes.TrimSpace(rec.RawJSON)
		} else {
			data := rec.Data
			if data == nil {
				data = map[string]any{}
			}
			marshaled, mErr := json.Marshal(data)
			if mErr != nil {
				return nil, mErr
			}
			payloadJSON = marshaled
		}

		etag := strings.TrimSpace(rec.Lineage.SourceETag)
		if etag == "" {
			if rec.Data != nil {
				if rawETag, ok := rec.Data["source_etag"].(string); ok {
					etag = strings.TrimSpace(rawETag)
				}
			} else if len(payloadJSON) > 0 {
				etag = extractTopLevelJSONString(payloadJSON, "source_etag")
			}
		}

		checksum := strings.TrimSpace(rec.Lineage.SourceChecksum)
		if checksum == "" {
			if len(rec.RawJSON) > 0 {
				checksum = ComputeRecordChecksumRaw(payloadJSON, rec.Deleted)
			} else {
				checksum = ComputeRecordChecksum(rec.Data, rec.Deleted)
			}
		}

		curVal := ""
		if cursorCol != "" {
			if rec.Data != nil {
				if v, ok := rec.Data[cursorCol]; ok && v != nil {
					curVal = strings.TrimSpace(fmt.Sprintf("%v", v))
				}
			} else if len(payloadJSON) > 0 {
				curVal = extractTopLevelJSONString(payloadJSON, cursorCol)
			}
		}

		var deletedAt pgtype.Timestamptz
		if rec.Deleted {
			deletedAt = pgtype.Timestamptz{Time: rec.Lineage.SyncedAt, Valid: true}
		}

		row := projectedBatchRow{
			sourceSystem: rec.Lineage.SourceSystem,
			sourceTable:  tbl,
			sourcePK:     rec.SourcePK,
			payloadJSON:  payloadJSON,
			cursorValue:  curVal,
			checksum:     checksum,
			sourceETag:   etag,
			syncedAt:     rec.Lineage.SyncedAt,
			deletedAt:    deletedAt,
		}
		key := projectedBatchKey{table: tbl, pk: rec.SourcePK}
		if idx, dup := seen[key]; dup {
			rows[idx] = row
		} else {
			seen[key] = len(rows)
			rows = append(rows, row)
		}
	}
	return rows, nil
}

// runSyncPipeline executes a double-buffered producer-consumer streaming sync:
//   - Producer goroutine prefetches batch k+1 (bounded channel of size 1-2, strictly bounded RAM)
//     while the consumer ingests batch k into PG17 via UNNEST + IS DISTINCT FROM (or optional
//     session-reused Direct-DSN COPY for bulk cold backfills).
//   - Streaming checkpoints periodically persist committed cursors & telemetry so large runs (>50k rows)
//     recover cleanly without infinite loops or cursor skew.
func (s *Service) runSyncPipeline(ctx context.Context, cfg syncPipelineConfig) (syncPipelineResult, error) {
	bufSize := cfg.pipelineBuffer
	if bufSize <= 0 {
		bufSize = defaultSyncPipelineBuffer
	}
	if bufSize > maxSyncPipelineBuffer {
		bufSize = maxSyncPipelineBuffer
	}

	pipeCtx, cancelPipe := context.WithCancel(ctx)
	defer cancelPipe()

	batchCh := make(chan syncPipelineBatch, bufSize)
	prodDone := make(chan struct{})

	go func() {
		defer close(prodDone)
		defer close(batchCh)

		fetchCursor := cloneSyncCursor(cfg.cursorBefore)
		for batchIdx := 0; cfg.maxBatches <= 0 || batchIdx < cfg.maxBatches; batchIdx++ {
			if pipeCtx.Err() != nil {
				return
			}
			batchReq := extsdk.SyncBatchRequest{
				ConnectorID: cfg.src.ID,
				SpaceSlug:   cfg.spaceSlug,
				SourceTable: cfg.sourceTable,
				SyncMode:    cfg.syncMode,
				Cursor:      cloneSyncCursor(fetchCursor),
				BatchSize:   cfg.batchSize,
				Config:      cfg.src.Config,
			}
			var (
				resp     *extsdk.SyncBatchResponse
				batchErr error
			)
			if cfg.session != nil {
				resp, batchErr = cfg.session.SyncBatch(pipeCtx, batchReq)
			} else {
				resp, batchErr = cfg.driver.SyncBatch(pipeCtx, cfg.src, cfg.secrets, cfg.principal, batchReq)
			}
			if batchErr != nil {
				select {
				case batchCh <- syncPipelineBatch{batchIdx: batchIdx, err: batchErr}:
				case <-pipeCtx.Done():
				}
				return
			}
			if resp == nil {
				return
			}

			prevCursorVal := syncCursorKey(fetchCursor)
			nextCursor := fetchCursor
			if resp.NextCursor != nil {
				nextCursor = cloneSyncCursor(resp.NextCursor)
			}
			nextCursorVal := syncCursorKey(nextCursor)

			item := syncPipelineBatch{
				batchIdx:        batchIdx,
				records:         resp.Records,
				nextCursor:      cloneSyncCursor(nextCursor),
				completedStream: !resp.HasMore,
			}
			select {
			case batchCh <- item:
			case <-pipeCtx.Done():
				return
			}

			fetchCursor = nextCursor
			if !resp.HasMore {
				return
			}
			// Guard 1: empty batch with non-advancing cursor stops immediately.
			if len(resp.Records) == 0 && nextCursorVal == prevCursorVal {
				return
			}
			// Guard 2: incremental_cursor sync whose non-empty cursor failed to advance stops safely
			// so a buggy upstream driver can never cause an infinite loop.
			if cfg.syncMode == extsdk.SyncModeIncrementalCursor && prevCursorVal != "" && nextCursorVal == prevCursorVal {
				return
			}
		}
	}()

	res := syncPipelineResult{
		cursorAfter: cloneSyncCursor(cfg.cursorBefore),
	}

	var (
		copySess              *copyColdBackfillSession
		copyUnavailable       bool
		completedFullStream   bool
		hasExplicitTombstones bool
		seenFullRefreshPKs    map[string]map[string]struct{}
		seenOverflow          bool
		runErr                error
	)
	const maxInMemoryFullRefreshPKs = 500000
	seenCount := 0
	if cfg.syncMode == extsdk.SyncModeFullRefresh && !configBool(cfg.src.Config, "disable_full_refresh_prune") {
		seenFullRefreshPKs = map[string]map[string]struct{}{
			cfg.sourceTable: {},
		}
	}

	for item := range batchCh {
		if item.err != nil {
			runErr = item.err
			cancelPipe()
			break
		}

		if seenFullRefreshPKs != nil && !seenOverflow {
			for _, rec := range item.records {
				if rec.Deleted {
					hasExplicitTombstones = true
					continue
				}
				pk := strings.TrimSpace(rec.SourcePK)
				if pk == "" {
					pk = strings.TrimSpace(rec.Lineage.SourcePK)
				}
				if pk == "" {
					continue
				}
				tbl := strings.TrimSpace(rec.Lineage.SourceTable)
				if tbl == "" {
					tbl = cfg.sourceTable
				}
				tblMap, ok := seenFullRefreshPKs[tbl]
				if !ok {
					tblMap = make(map[string]struct{}, len(item.records))
					seenFullRefreshPKs[tbl] = tblMap
				}
				if _, exists := tblMap[pk]; !exists {
					seenCount++
					if seenCount > maxInMemoryFullRefreshPKs {
						seenOverflow = true
						seenFullRefreshPKs = nil
						break
					}
					tblMap[pk] = struct{}{}
				}
			}
		}

		var (
			upserted  int
			deleted   int
			upsertErr error
		)

		useCopy := s.directPool != nil &&
			!copyUnavailable &&
			cfg.syncMode == extsdk.SyncModeFullRefresh &&
			len(item.records) > 0 &&
			(cfg.coldBackfill || (cfg.coldBackfillThreshold > 0 && res.rowsFetched+len(item.records) > cfg.coldBackfillThreshold))

		if useCopy {
			if copySess == nil {
				opened, openErr := s.openCopyColdBackfillSession(ctx)
				if openErr != nil {
					// Direct-DSN temp table unavailable (e.g. pooled proxy); transparently fall back to UNNEST.
					copyUnavailable = true
				} else {
					copySess = opened
				}
			}
			if copySess != nil {
				upserted, deleted, upsertErr = copySess.upsertBatch(ctx, cfg.src, cfg.runID, cfg.sourceTable, item.records)
				if upsertErr == nil {
					res.usedCopyFastPath = true
				}
			} else {
				upserted, deleted, upsertErr = s.upsertProjectedBatch(ctx, cfg.src, cfg.runID, cfg.sourceTable, item.records)
			}
		} else {
			upserted, deleted, upsertErr = s.upsertProjectedBatch(ctx, cfg.src, cfg.runID, cfg.sourceTable, item.records)
		}

		if upsertErr != nil {
			runErr = upsertErr
			cancelPipe()
			break
		}

		res.rowsFetched += len(item.records)
		res.rowsUpserted += upserted
		res.rowsDeleted += deleted
		res.batchesIngested++
		res.cursorAfter = item.nextCursor
		if item.completedStream {
			completedFullStream = true
		}

		if cfg.checkpointEvery > 0 && res.batchesIngested%cfg.checkpointEvery == 0 {
			if cpErr := s.checkpointSyncProgress(ctx, cfg.src.ID, cfg.runID, res.cursorAfter, res.rowsFetched, res.rowsUpserted, res.rowsDeleted, cfg.syncMode); cpErr != nil {
				runErr = cpErr
				cancelPipe()
				break
			}
			res.checkpointsSaved++
		}
	}

	// Always stop and join producer BEFORE releasing COPY session or closing driver SyncSession.
	cancelPipe()
	<-prodDone

	if copySess != nil {
		copySess.Close(ctx)
	}

	if runErr == nil && ctx.Err() != nil {
		runErr = ctx.Err()
	}
	if runErr == nil && cfg.syncMode == extsdk.SyncModeFullRefresh && completedFullStream && !seenOverflow && seenFullRefreshPKs != nil && (!hasExplicitTombstones || cfg.forcePruneMissing) {
		tombstoned, tombErr := s.sweepFullRefreshTombstones(ctx, cfg.src.ID, cfg.runID, seenFullRefreshPKs)
		if tombErr != nil {
			return res, tombErr
		}
		res.rowsDeleted += tombstoned
	}
	return res, runErr
}

// sweepFullRefreshTombstones soft-deletes active rows in connector_projections that disappeared
// from the upstream dataset during a completed full_refresh stream, without rewriting any unchanged
// rows (preserving 100% HOT/IS DISTINCT FROM WAL suppression) and respecting unexpired writeback echoes.
func (s *Service) sweepFullRefreshTombstones(
	ctx context.Context,
	connectorID, runID string,
	seenByTable map[string]map[string]struct{},
) (int, error) {
	if s == nil || s.pool == nil || len(seenByTable) == 0 {
		return 0, nil
	}
	tables := make([]string, 0, len(seenByTable))
	for tbl := range seenByTable {
		if strings.TrimSpace(tbl) != "" {
			tables = append(tables, tbl)
		}
	}
	if len(tables) == 0 {
		return 0, nil
	}

	rows, err := s.pool.Query(ctx, `
		SELECT p.source_table, p.source_pk
		FROM connector_projections p
		WHERE p.connector_id = $1::uuid
		  AND p.source_table = ANY($2::text[])
		  AND p.deleted_at IS NULL
		  AND NOT EXISTS (
		      SELECT 1 FROM connector_writeback_echo_cache e
		      WHERE e.connector_id = p.connector_id
		        AND e.source_table = p.source_table
		        AND e.source_pk = p.source_pk
		        AND e.expires_at > now()
		  )
	`, connectorID, tables)
	if err != nil {
		return 0, err
	}
	missingByTable := make(map[string][]string)
	for rows.Next() {
		var tbl, pk string
		if scanErr := rows.Scan(&tbl, &pk); scanErr != nil {
			rows.Close()
			return 0, scanErr
		}
		if seenSet := seenByTable[tbl]; seenSet != nil {
			if _, ok := seenSet[pk]; ok {
				continue
			}
		}
		missingByTable[tbl] = append(missingByTable[tbl], pk)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	totalTombstoned := 0
	const chunkSize = 2000
	for tbl, pks := range missingByTable {
		for start := 0; start < len(pks); start += chunkSize {
			end := min(start+chunkSize, len(pks))
			tag, uErr := s.pool.Exec(ctx, `
				UPDATE connector_projections
				SET deleted_at = now(),
				    sync_run_id = $2::uuid,
				    updated_at = now()
				WHERE connector_id = $1::uuid
				  AND source_table = $3
				  AND source_pk = ANY($4::text[])
				  AND deleted_at IS NULL
			`, connectorID, runID, tbl, pks[start:end])
			if uErr != nil {
				return totalTombstoned, uErr
			}
			totalTombstoned += int(tag.RowsAffected())
		}
	}
	return totalTombstoned, nil
}

// checkpointSyncProgress persists incremental cursor progress and telemetry mid-run so long
// streaming syncs (>50k rows) can resume safely from the last committed batch on crash/timeout.
func (s *Service) checkpointSyncProgress(
	ctx context.Context,
	connectorID, runID string,
	committedCursor *extsdk.SyncCursor,
	fetched, upserted, deleted int,
	syncMode extsdk.SyncMode,
) error {
	cursorJSON, _ := json.Marshal(committedCursor)
	if len(cursorJSON) == 0 || string(cursorJSON) == "null" {
		cursorJSON = []byte(`{}`)
	}

	if _, err := s.pool.Exec(ctx, `
		UPDATE connector_sync_runs
		SET cursor_after = $1::jsonb,
		    rows_fetched = $2,
		    rows_upserted = $3,
		    rows_deleted = $4
		WHERE id = $5::uuid AND status = 'running'
	`, cursorJSON, fetched, upserted, deleted, runID); err != nil {
		return err
	}

	if syncMode == extsdk.SyncModeIncrementalCursor && committedCursor != nil {
		if _, err := s.pool.Exec(ctx, `
			UPDATE connector_sources
			SET cursor_state = $1::jsonb, updated_at = now()
			WHERE id = $2::uuid AND status = $3
		`, cursorJSON, connectorID, SourceStatusSyncing); err != nil {
			return err
		}
	} else {
		// Refresh updated_at lease heartbeat even for long full_refresh runs so active syncs
		// are never mistaken for crashed stale leases.
		if _, err := s.pool.Exec(ctx, `
			UPDATE connector_sources
			SET updated_at = now()
			WHERE id = $1::uuid AND status = $2
		`, connectorID, SourceStatusSyncing); err != nil {
			return err
		}
	}
	return nil
}

// copyColdBackfillSession pins one Direct-DSN connection for the duration of a bulk cold backfill
// and reuses a single ON COMMIT DELETE ROWS temp table across all batches (zero per-batch pg_class bloat).
type copyColdBackfillSession struct {
	conn     *pgxpool.Conn
	errored  bool
	tableSet bool
}

func (s *Service) openCopyColdBackfillSession(ctx context.Context) (*copyColdBackfillSession, error) {
	if s == nil || s.directPool == nil {
		return nil, ErrDatabaseRequired
	}
	conn, err := s.directPool.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	const createTempSQL = `
		CREATE TEMP TABLE IF NOT EXISTS pg_temp._fdb_conn_proj_stage (
			source_system   TEXT NOT NULL,
			source_table    TEXT NOT NULL,
			source_pk       TEXT NOT NULL,
			payload_jsonb   JSONB NOT NULL,
			cursor_value    TEXT NOT NULL,
			source_checksum TEXT NOT NULL,
			source_etag     TEXT NOT NULL DEFAULT '',
			synced_at       TIMESTAMPTZ NOT NULL,
			deleted_at      TIMESTAMPTZ
		) ON COMMIT DELETE ROWS
	`
	if _, err := conn.Exec(ctx, createTempSQL); err != nil {
		conn.Release()
		return nil, err
	}
	return &copyColdBackfillSession{
		conn:     conn,
		tableSet: true,
	}, nil
}

func (c *copyColdBackfillSession) upsertBatch(
	ctx context.Context,
	src *ConnectorSource,
	runID string,
	defaultTable string,
	records []extsdk.ProjectedRecord,
) (upserted int, deleted int, err error) {
	rows, err := prepareProjectedBatchRows(src, defaultTable, records)
	if err != nil {
		return 0, 0, err
	}
	if len(rows) == 0 {
		return 0, 0, nil
	}

	tx, err := c.conn.Begin(ctx)
	if err != nil {
		c.errored = true
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.CopyFrom(
		ctx,
		pgx.Identifier{"pg_temp", copyStageTableName},
		copyStageColumns,
		pgx.CopyFromSlice(len(rows), func(i int) ([]any, error) {
			r := rows[i]
			return []any{
				r.sourceSystem,
				r.sourceTable,
				r.sourcePK,
				[]byte(r.payloadJSON),
				r.cursorValue,
				r.checksum,
				r.sourceETag,
				r.syncedAt,
				r.deletedAt,
			}, nil
		}),
	); err != nil {
		c.errored = true
		return 0, 0, err
	}

	const mergeFromCopySQL = `
		WITH upserted AS (
			INSERT INTO connector_projections (
				org_id, space_id, connector_id, source_system, source_table, source_pk,
				payload_jsonb, last_base_payload_jsonb, cursor_value, source_checksum, source_etag,
				sync_run_id, synced_at, deleted_at, updated_at
			)
			SELECT
				$1::uuid, $2::uuid, $3::uuid,
				st.source_system, st.source_table, st.source_pk,
				st.payload_jsonb, st.payload_jsonb, st.cursor_value, st.source_checksum, st.source_etag,
				$4::uuid, st.synced_at, st.deleted_at, now()
			FROM pg_temp._fdb_conn_proj_stage AS st
			ON CONFLICT (connector_id, source_table, source_pk)
			DO UPDATE SET
				source_system           = EXCLUDED.source_system,
				payload_jsonb           = EXCLUDED.payload_jsonb,
				last_base_payload_jsonb = EXCLUDED.last_base_payload_jsonb,
				cursor_value            = EXCLUDED.cursor_value,
				source_checksum         = EXCLUDED.source_checksum,
				source_etag             = CASE WHEN EXCLUDED.source_etag <> '' THEN EXCLUDED.source_etag ELSE connector_projections.source_etag END,
				sync_run_id             = EXCLUDED.sync_run_id,
				synced_at               = EXCLUDED.synced_at,
				deleted_at              = CASE
					WHEN EXCLUDED.deleted_at IS NULL THEN NULL
					ELSE COALESCE(connector_projections.deleted_at, EXCLUDED.deleted_at)
				END,
				updated_at              = now()
			WHERE connector_projections.source_checksum IS DISTINCT FROM EXCLUDED.source_checksum
			   OR (EXCLUDED.source_etag <> '' AND connector_projections.source_etag IS DISTINCT FROM EXCLUDED.source_etag)
			   OR (connector_projections.deleted_at IS NULL) IS DISTINCT FROM (EXCLUDED.deleted_at IS NULL)
			RETURNING deleted_at
		)
		SELECT
			COALESCE(COUNT(*) FILTER (WHERE deleted_at IS NULL), 0)::int,
			COALESCE(COUNT(*) FILTER (WHERE deleted_at IS NOT NULL), 0)::int
		FROM upserted
	`
	if err := tx.QueryRow(ctx, mergeFromCopySQL, src.OrgID, src.SpaceID, src.ID, runID).Scan(&upserted, &deleted); err != nil {
		c.errored = true
		return 0, 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		c.errored = true
		return 0, 0, err
	}
	return upserted, deleted, nil
}

func (c *copyColdBackfillSession) Close(ctx context.Context) {
	if c == nil || c.conn == nil {
		return
	}
	conn := c.conn
	c.conn = nil

	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()

	needClose := c.errored || conn.Conn().IsClosed()
	if c.tableSet && !needClose {
		if _, err := conn.Exec(cleanupCtx, `DROP TABLE IF EXISTS pg_temp._fdb_conn_proj_stage`); err != nil {
			needClose = true
		}
	}
	if needClose {
		_ = conn.Conn().Close(cleanupCtx)
	}
	conn.Release()
}
