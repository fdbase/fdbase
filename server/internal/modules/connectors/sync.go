package connectors

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type syncJobPayload struct {
	OrgID       string `json:"org_id"`
	SpaceID     string `json:"space_id"`
	SpaceSlug   string `json:"space_slug,omitempty"`
	ConnectorID string `json:"connector_id"`
	SourceTable string `json:"source_table,omitempty"`
	SyncMode    string `json:"sync_mode,omitempty"`
	ResetCursor bool   `json:"reset_cursor,omitempty"`
}

// TriggerSync executes a full_refresh or incremental_cursor synchronization run,
// idempotently materializing rows with lineage into connector_projections, advancing
// the cursor watermark, recording telemetry in connector_sync_runs, and emitting
// `ext.connectors.projection.synced`.
func (s *Service) TriggerSync(ctx context.Context, in TriggerSyncInput) (*SyncRun, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	src, err := s.GetSource(ctx, in.OrgID, in.ConnectorID)
	if err != nil {
		return nil, err
	}
	if in.SpaceID != "" && src.SpaceID != in.SpaceID {
		return nil, ErrNotFound
	}
	if src.SyncPaused {
		return nil, fmt.Errorf("%w: %s", ErrSyncPaused, firstNonEmpty(src.SyncPausedReason, "connector sync is paused"))
	}
	driver, err := s.getDriverForSource(src)
	if err != nil {
		return nil, err
	}

	syncMode := in.SyncMode
	if syncMode == "" {
		syncMode = src.SyncMode
	}
	if !extsdk.IsValidSyncMode(syncMode) {
		return nil, fmt.Errorf("%w: invalid sync_mode %q", ErrInvalidInput, syncMode)
	}
	trigger := strings.TrimSpace(in.Trigger)
	if trigger == "" {
		trigger = "manual"
	}
	switch trigger {
	case "manual", "scheduled", "job", "webhook":
	default:
		return nil, fmt.Errorf("%w: invalid trigger %q", ErrInvalidInput, trigger)
	}

	sourceTable := strings.TrimSpace(in.SourceTable)
	if sourceTable == "" {
		sourceTable = src.SourceTable
	}
	if !reSourceTableName.MatchString(sourceTable) {
		return nil, fmt.Errorf("%w: invalid source_table %q", ErrInvalidInput, sourceTable)
	}
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = "space-" + src.SpaceID[:8]
	}
	batchSize := in.BatchSize
	if batchSize <= 0 {
		batchSize = defaultSyncBatchSize
	}
	if batchSize > extsdk.MaxConnectorBatchSize {
		batchSize = extsdk.MaxConnectorBatchSize
	}

	// Acquire per-source concurrency lock to prevent concurrent in-process syncs racing on cursor_state.
	unlockSync, acquired := s.tryLockSourceSync(src.ID)
	if !acquired {
		return nil, fmt.Errorf("%w: connector %q sync already in progress", ErrConflict, src.Slug)
	}
	defer unlockSync()

	// Acquire DB-level status CAS lock to prevent cross-replica concurrent syncs overwriting cursor_state.
	prevStatus := src.Status
	casTag, casErr := s.pool.Exec(ctx, `
		UPDATE connector_sources
		SET status = $1, updated_at = now()
		WHERE id = $2::uuid AND org_id = $3::uuid AND status <> $1
	`, SourceStatusSyncing, src.ID, src.OrgID)
	if casErr != nil {
		return nil, casErr
	}
	if casTag.RowsAffected() == 0 {
		return nil, fmt.Errorf("%w: connector %q is already syncing", ErrConflict, src.Slug)
	}

	// Re-read source after acquiring both locks so cursor_state reflects the latest committed watermark.
	if fresh, fErr := s.GetSource(ctx, src.OrgID, src.ID); fErr == nil && fresh != nil {
		src = fresh
	}

	var cursorBefore *extsdk.SyncCursor
	if !in.ResetCursor && syncMode == extsdk.SyncModeIncrementalCursor && src.CursorState != nil {
		cp := *src.CursorState
		cursorBefore = &cp
	}

	startedAt := time.Now().UTC()
	runID := uuid.NewString()
	cursorBeforeJSON, _ := json.Marshal(cursorBefore)

	if _, err := s.pool.Exec(ctx, `
		INSERT INTO connector_sync_runs (
			id, org_id, space_id, connector_id, trigger, sync_mode, status, cursor_before, started_at
		) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, 'running', $7::jsonb, $8)
	`, runID, src.OrgID, src.SpaceID, src.ID, trigger, string(syncMode), cursorBeforeJSON, startedAt); err != nil {
		revertCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		if prevStatus == "" || prevStatus == SourceStatusSyncing {
			prevStatus = SourceStatusError
		}
		_, _ = s.pool.Exec(revertCtx,
			`UPDATE connector_sources SET status = $1, updated_at = now() WHERE id = $2::uuid AND status = $3`,
			prevStatus, src.ID, SourceStatusSyncing,
		)
		cancel()
		return nil, err
	}

	secrets, secErr := s.decryptSecrets(ctx, src.OrgID, src.ID)
	if secErr != nil {
		run := s.failSyncRun(ctx, src, runID, trigger, syncMode, cursorBefore, startedAt, 0, 0, 0, secErr, nil)
		return run, secErr
	}
	defer extsdk.ClearSecrets(secrets)

	var (
		currentCursor = cursorBefore
		totalFetched  int
		totalUpserted int
		totalDeleted  int
	)

	var session SyncSession
	if sd, ok := driver.(SessionDriver); ok {
		var openErr error
		session, openErr = sd.OpenSyncSession(ctx, src, secrets, in.Principal)
		if openErr != nil {
			run := s.failSyncRun(ctx, src, runID, trigger, syncMode, cursorBefore, startedAt, 0, 0, 0, openErr, secrets)
			return run, openErr
		}
		defer func() {
			closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			_ = session.Close(closeCtx)
			cancel()
		}()
	}

	for batchIdx := 0; batchIdx < maxSyncBatchesPerRun; batchIdx++ {
		batchReq := extsdk.SyncBatchRequest{
			ConnectorID: src.ID,
			SpaceSlug:   spaceSlug,
			SourceTable: sourceTable,
			SyncMode:    syncMode,
			Cursor:      currentCursor,
			BatchSize:   batchSize,
			Config:      src.Config,
		}
		var (
			resp     *extsdk.SyncBatchResponse
			batchErr error
		)
		if session != nil {
			resp, batchErr = session.SyncBatch(ctx, batchReq)
		} else {
			resp, batchErr = driver.SyncBatch(ctx, src, secrets, in.Principal, batchReq)
		}
		if batchErr != nil {
			run := s.failSyncRun(ctx, src, runID, trigger, syncMode, cursorBefore, startedAt, totalFetched, totalUpserted, totalDeleted, batchErr, secrets)
			return run, batchErr
		}
		if resp == nil {
			break
		}

		upserted, deleted, upsertErr := s.upsertProjectedBatch(ctx, src, runID, sourceTable, resp.Records)
		if upsertErr != nil {
			run := s.failSyncRun(ctx, src, runID, trigger, syncMode, cursorBefore, startedAt, totalFetched, totalUpserted, totalDeleted, upsertErr, secrets)
			return run, upsertErr
		}

		totalFetched += len(resp.Records)
		totalUpserted += upserted
		totalDeleted += deleted

		prevCursorVal := ""
		if currentCursor != nil {
			prevCursorVal = currentCursor.Value + "|" + currentCursor.OpaqueToken
		}
		if resp.NextCursor != nil {
			cp := *resp.NextCursor
			currentCursor = &cp
		}
		nextCursorVal := ""
		if currentCursor != nil {
			nextCursorVal = currentCursor.Value + "|" + currentCursor.OpaqueToken
		}

		if !resp.HasMore {
			break
		}
		// Guard against non-advancing cursor infinite loops.
		if len(resp.Records) == 0 && nextCursorVal == prevCursorVal {
			break
		}
	}

	finishedAt := time.Now().UTC()
	durationMS := finishedAt.Sub(startedAt).Milliseconds()
	cursorAfterJSON, _ := json.Marshal(currentCursor)
	if len(cursorAfterJSON) == 0 || string(cursorAfterJSON) == "null" {
		cursorAfterJSON = []byte(`{}`)
	}

	_, err = s.pool.Exec(ctx, `
		UPDATE connector_sync_runs
		SET status = 'succeeded', cursor_after = $1::jsonb,
		    rows_fetched = $2, rows_upserted = $3, rows_deleted = $4,
		    duration_ms = $5, error = '', finished_at = $6
		WHERE id = $7::uuid
	`, cursorAfterJSON, totalFetched, totalUpserted, totalDeleted, durationMS, finishedAt, runID)
	if err != nil {
		run := s.failSyncRun(ctx, src, runID, trigger, syncMode, cursorBefore, startedAt, totalFetched, totalUpserted, totalDeleted, err, secrets)
		return run, err
	}

	_, err = s.pool.Exec(ctx, `
		UPDATE connector_sources
		SET cursor_state = $1::jsonb, status = $2, last_synced_at = $3, last_error = '', updated_at = now()
		WHERE id = $4::uuid AND status = $5
	`, cursorAfterJSON, SourceStatusReady, finishedAt, src.ID, SourceStatusSyncing)
	if err != nil {
		run := s.failSyncRun(ctx, src, runID, trigger, syncMode, cursorBefore, startedAt, totalFetched, totalUpserted, totalDeleted, err, secrets)
		return run, err
	}

	run := &SyncRun{
		ID:           runID,
		OrgID:        src.OrgID,
		SpaceID:      src.SpaceID,
		ConnectorID:  src.ID,
		Trigger:      trigger,
		SyncMode:     syncMode,
		Status:       "succeeded",
		CursorBefore: cursorBefore,
		CursorAfter:  currentCursor,
		RowsFetched:  totalFetched,
		RowsUpserted: totalUpserted,
		RowsDeleted:  totalDeleted,
		DurationMS:   durationMS,
		StartedAt:    startedAt,
		FinishedAt:   &finishedAt,
	}

	subjectURI := fmt.Sprintf("fdb://%s/connectors/source/%s", spaceSlug, src.Slug)
	if _, uErr := extsdk.ParseURI(subjectURI); uErr != nil {
		subjectURI = ""
	}
	s.emitCloudEvent(ctx, EventProjectionSynced, src.OrgID, src.SpaceID, subjectURI, map[string]any{
		"connector_id":   src.ID,
		"connector_slug": src.Slug,
		"source_table":   sourceTable,
		"sync_run_id":    run.ID,
		"sync_mode":      run.SyncMode,
		"rows_fetched":   run.RowsFetched,
		"rows_upserted":  run.RowsUpserted,
		"rows_deleted":   run.RowsDeleted,
		"duration_ms":    run.DurationMS,
	})

	return run, nil
}

type projectedBatchRow struct {
	sourceSystem string
	sourceTable  string
	sourcePK     string
	payloadJSON  json.RawMessage
	cursorValue  string
	checksum     string
	sourceETag   string
	syncedAt     time.Time
	deletedAt    pgtype.Timestamptz
}

type projectedBatchKey struct {
	table string
	pk    string
}

func (s *Service) upsertProjectedBatch(
	ctx context.Context,
	src *ConnectorSource,
	runID string,
	defaultTable string,
	records []extsdk.ProjectedRecord,
) (upserted int, deleted int, err error) {
	if len(records) == 0 {
		return 0, 0, nil
	}

	cursorCol := strings.TrimSpace(src.CursorColumn)
	defaultSourceSystem := string(src.Driver) + ":" + src.Slug
	fallbackNow := time.Now().UTC()

	// Validate, prepare raw JSON payloads (zero-decode when RawJSON is provided), and
	// deduplicate by (source_table, source_pk) keeping last-write-wins so PG UNNEST
	// ON CONFLICT DO UPDATE never hits SQLSTATE 21000 on duplicate keys within one batch.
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
			return 0, 0, fmt.Errorf("%w: invalid projected record: %v", ErrInvalidInput, err)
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
				return 0, 0, mErr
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

	n := len(rows)
	sourceSystems := make([]string, n)
	sourceTables := make([]string, n)
	sourcePKs := make([]string, n)
	payloads := make([]json.RawMessage, n)
	cursorValues := make([]string, n)
	checksums := make([]string, n)
	sourceETags := make([]string, n)
	syncedAts := make([]time.Time, n)
	deletedAts := make([]pgtype.Timestamptz, n)

	for i, r := range rows {
		sourceSystems[i] = r.sourceSystem
		sourceTables[i] = r.sourceTable
		sourcePKs[i] = r.sourcePK
		payloads[i] = r.payloadJSON
		cursorValues[i] = r.cursorValue
		checksums[i] = r.checksum
		sourceETags[i] = r.sourceETag
		syncedAts[i] = r.syncedAt
		deletedAts[i] = r.deletedAt
	}

	// Single set-based UNNEST UPSERT with IS DISTINCT FROM change suppression:
	// - 100% Pooled-DSN / PgBouncer transaction-pooling safe (zero temp tables / catalog bloat).
	// - Suppresses no-op rewrites (16x-31x WAL savings on re-syncs).
	// - Preserves original deleted_at on unchanged tombstones and updates last_base_payload_jsonb / source_etag.
	const upsertUnnestSQL = `
		WITH upserted AS (
			INSERT INTO connector_projections (
				org_id, space_id, connector_id, source_system, source_table, source_pk,
				payload_jsonb, last_base_payload_jsonb, cursor_value, source_checksum, source_etag,
				sync_run_id, synced_at, deleted_at, updated_at
			)
			SELECT
				$1::uuid, $2::uuid, $3::uuid,
				u.source_system, u.source_table, u.source_pk,
				u.payload_jsonb, u.payload_jsonb, u.cursor_value, u.source_checksum, u.source_etag,
				$4::uuid, u.synced_at, u.deleted_at, now()
			FROM UNNEST(
				$5::text[],
				$6::text[],
				$7::text[],
				$8::jsonb[],
				$9::text[],
				$10::text[],
				$11::text[],
				$12::timestamptz[],
				$13::timestamptz[]
			) AS u(source_system, source_table, source_pk, payload_jsonb, cursor_value, source_checksum, source_etag, synced_at, deleted_at)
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

	if err := s.pool.QueryRow(ctx, upsertUnnestSQL,
		src.OrgID, src.SpaceID, src.ID, runID,
		sourceSystems, sourceTables, sourcePKs,
		payloads, cursorValues, checksums, sourceETags,
		syncedAts, deletedAts,
	).Scan(&upserted, &deleted); err != nil {
		return 0, 0, err
	}
	return upserted, deleted, nil
}

func (s *Service) failSyncRun(
	ctx context.Context,
	src *ConnectorSource,
	runID, trigger string,
	syncMode extsdk.SyncMode,
	cursorBefore *extsdk.SyncCursor,
	startedAt time.Time,
	fetched, upserted, deleted int,
	cause error,
	secrets map[string]string,
) *SyncRun {
	finishedAt := time.Now().UTC()
	durationMS := finishedAt.Sub(startedAt).Milliseconds()
	errMsg := scrubSecrets(cause.Error(), secrets)
	if len(errMsg) > 1024 {
		errMsg = errMsg[:1024]
	}
	// Detach from caller cancellation with an independent bounded timeout so timed-out or canceled
	// sync runs reliably persist 'failed'/'error' and never stay stuck in 'running'/'syncing'.
	failCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()

	_, _ = s.pool.Exec(failCtx, `
		UPDATE connector_sync_runs
		SET status = 'failed', rows_fetched = $1, rows_upserted = $2, rows_deleted = $3,
		    duration_ms = $4, error = $5, finished_at = $6
		WHERE id = $7::uuid
	`, fetched, upserted, deleted, durationMS, errMsg, finishedAt, runID)

	_, _ = s.pool.Exec(failCtx, `
		UPDATE connector_sources
		SET status = $1, last_error = $2, updated_at = now()
		WHERE id = $3::uuid
	`, SourceStatusError, errMsg, src.ID)

	return &SyncRun{
		ID:           runID,
		OrgID:        src.OrgID,
		SpaceID:      src.SpaceID,
		ConnectorID:  src.ID,
		Trigger:      trigger,
		SyncMode:     syncMode,
		Status:       "failed",
		CursorBefore: cursorBefore,
		RowsFetched:  fetched,
		RowsUpserted: upserted,
		RowsDeleted:  deleted,
		DurationMS:   durationMS,
		Error:        errMsg,
		StartedAt:    startedAt,
		FinishedAt:   &finishedAt,
	}
}

// ListSyncRuns lists sync telemetry runs for a connector source ordered newest first.
func (s *Service) ListSyncRuns(ctx context.Context, orgID, connectorID string, limit int) ([]SyncRun, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(connectorID)); err != nil {
		return nil, ErrNotFound
	}
	if limit <= 0 {
		limit = 20
	}
	if limit > 200 {
		limit = 200
	}
	const q = `
		SELECT id::text, org_id::text, space_id::text, connector_id::text,
		       trigger, sync_mode, status, cursor_before, cursor_after,
		       rows_fetched, rows_upserted, rows_deleted, duration_ms, error,
		       started_at, finished_at
		FROM connector_sync_runs
		WHERE connector_id = $1::uuid AND ($2 = '' OR org_id = $2::uuid)
		ORDER BY started_at DESC
		LIMIT $3
	`
	rows, err := s.pool.Query(ctx, q, strings.TrimSpace(connectorID), strings.TrimSpace(orgID), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]SyncRun, 0)
	for rows.Next() {
		var (
			r         SyncRun
			modeStr   string
			beforeRaw []byte
			afterRaw  []byte
		)
		if err := rows.Scan(
			&r.ID, &r.OrgID, &r.SpaceID, &r.ConnectorID,
			&r.Trigger, &modeStr, &r.Status, &beforeRaw, &afterRaw,
			&r.RowsFetched, &r.RowsUpserted, &r.RowsDeleted, &r.DurationMS, &r.Error,
			&r.StartedAt, &r.FinishedAt,
		); err != nil {
			return nil, err
		}
		r.SyncMode = extsdk.SyncMode(modeStr)
		if len(beforeRaw) > 0 && string(beforeRaw) != "null" && string(beforeRaw) != "{}" {
			var cur extsdk.SyncCursor
			if json.Unmarshal(beforeRaw, &cur) == nil && (cur.Value != "" || cur.OpaqueToken != "") {
				r.CursorBefore = &cur
			}
		}
		if len(afterRaw) > 0 && string(afterRaw) != "null" && string(afterRaw) != "{}" {
			var cur extsdk.SyncCursor
			if json.Unmarshal(afterRaw, &cur) == nil && (cur.Value != "" || cur.OpaqueToken != "") {
				r.CursorAfter = &cur
			}
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// SyncDueSources triggers syncs (or enqueues PG17 jobs when jobPool is attached) for sources
// whose sync_interval_sec has elapsed.
func (s *Service) SyncDueSources(ctx context.Context, limit int) (int, error) {
	if s == nil || s.pool == nil {
		return 0, nil
	}
	if limit <= 0 {
		limit = 10
	}
	const q = `
		SELECT id::text, org_id::text, space_id::text
		FROM connector_sources
		WHERE status IN ('ready', 'pending', 'error')
		  AND sync_paused = FALSE
		  AND sync_interval_sec > 0
		  AND (last_synced_at IS NULL OR last_synced_at + make_interval(secs => sync_interval_sec) <= now())
		ORDER BY COALESCE(last_synced_at, to_timestamp(0)) ASC
		LIMIT $1
	`
	rows, err := s.pool.Query(ctx, q, limit)
	if err != nil {
		return 0, err
	}
	type dueItem struct{ id, orgID, spaceID string }
	var due []dueItem
	for rows.Next() {
		var d dueItem
		if scanErr := rows.Scan(&d.id, &d.orgID, &d.spaceID); scanErr == nil {
			due = append(due, d)
		}
	}
	rows.Close()

	triggered := 0
	for _, d := range due {
		if s.jobPool != nil {
			if _, enqErr := s.EnqueueSyncJob(ctx, TriggerSyncInput{
				OrgID:       d.orgID,
				SpaceID:     d.spaceID,
				ConnectorID: d.id,
				Trigger:     "scheduled",
			}); enqErr == nil {
				triggered++
			}
			continue
		}
		if _, syncErr := s.TriggerSync(ctx, TriggerSyncInput{
			OrgID:       d.orgID,
			SpaceID:     d.spaceID,
			ConnectorID: d.id,
			Trigger:     "scheduled",
		}); syncErr == nil {
			triggered++
		}
	}
	return triggered, nil
}

// EnqueueSyncJob enqueues a deduplicated PG17 background job for asynchronous connector sync.
func (s *Service) EnqueueSyncJob(ctx context.Context, in TriggerSyncInput) (*platformjobs.Job, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	raw, err := json.Marshal(syncJobPayload{
		OrgID:       in.OrgID,
		SpaceID:     in.SpaceID,
		SpaceSlug:   in.SpaceSlug,
		ConnectorID: in.ConnectorID,
		SourceTable: in.SourceTable,
		SyncMode:    string(in.SyncMode),
		ResetCursor: in.ResetCursor,
	})
	if err != nil {
		return nil, err
	}
	job, err := platformjobs.Enqueue(ctx, s.pool, platformjobs.JobInput{
		Queue:       QueueConnectorSync,
		Kind:        JobKindConnectorSync,
		Payload:     raw,
		MaxAttempts: 3,
		DedupeKey:   "connector_sync:" + strings.TrimSpace(in.ConnectorID),
	})
	if errors.Is(err, platformjobs.ErrDuplicateJob) {
		return nil, nil
	}
	return job, err
}

// RegisterJobHandlers registers connector sync and writeback handlers on the PG17 WorkerPool.
func (s *Service) RegisterJobHandlers(wp *platformjobs.WorkerPool) {
	if s == nil || wp == nil {
		return
	}
	wp.Register(QueueConnectorSync, JobKindConnectorSync, func(ctx context.Context, job *platformjobs.Job) error {
		var p syncJobPayload
		if err := json.Unmarshal(job.Payload, &p); err != nil {
			return err
		}
		_, err := s.TriggerSync(ctx, TriggerSyncInput{
			OrgID:       p.OrgID,
			SpaceID:     p.SpaceID,
			SpaceSlug:   p.SpaceSlug,
			ConnectorID: p.ConnectorID,
			SourceTable: p.SourceTable,
			SyncMode:    extsdk.SyncMode(p.SyncMode),
			Trigger:     "job",
			ResetCursor: p.ResetCursor,
		})
		return err
	})
	wp.Register(QueueConnectorSync, JobKindWritebackFlush, func(ctx context.Context, _ *platformjobs.Job) error {
		_, err := s.ProcessDueWritebacks(ctx, 20)
		return err
	})
}
