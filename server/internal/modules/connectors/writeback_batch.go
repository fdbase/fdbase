package connectors

import (
	"bytes"
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type writebackConnectorGroup struct {
	connectorID string
	orgID       string
	itemIndices []int
}

type writebackOutcome struct {
	itemIdx     int
	src         *ConnectorSource
	resp        *extsdk.WritebackResponse
	originTag   string
	status      string // succeeded | pending (retry) | dead_letter
	externalRef string
	result      map[string]any
	resultJSON  json.RawMessage
	lastError   string
	nextRetryAt pgtype.Timestamptz
	completedAt pgtype.Timestamptz
	cause       error
}

// sanitizePGJSONBBytes strips PostgreSQL-illegal NUL bytes (\x00 and JSON \u0000 escapes)
// so a single external response containing NUL never aborts a set-based UNNEST JSONB UPDATE.
func sanitizePGJSONBBytes(raw []byte) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return json.RawMessage(`{}`)
	}
	cleaned := bytes.ReplaceAll(trimmed, []byte{0}, nil)
	cleaned = stripJSONUnicodeNullEscapes(cleaned)
	if !json.Valid(cleaned) {
		return json.RawMessage(`{}`)
	}
	return json.RawMessage(cleaned)
}

func stripJSONUnicodeNullEscapes(b []byte) []byte {
	if !bytes.Contains(b, []byte(`0000`)) {
		return b
	}
	out := make([]byte, 0, len(b))
	for i := 0; i < len(b); {
		if i+6 <= len(b) && b[i] == '\\' && (b[i+1] == 'u' || b[i+1] == 'U') &&
			b[i+2] == '0' && b[i+3] == '0' && b[i+4] == '0' && b[i+5] == '0' {
			// Count preceding backslashes to distinguish `\u0000` (odd count) from `\\u0000` (even count).
			bs := 0
			for j := i - 1; j >= 0 && b[j] == '\\'; j-- {
				bs++
			}
			if bs%2 == 0 {
				i += 6
				continue
			}
		}
		out = append(out, b[i])
		i++
	}
	return out
}

// executeWritebackBatch groups claimed outbox rows by connector_id so each connector performs
// exactly 1 GetSource + 1 Vault decryptSecrets + 1 reused pooled WritebackSession per batch,
// dispatches items with bounded concurrency (4-8 workers), and commits all final statuses
// (succeeded / retry pending / dead_letter) in a single set-based UNNEST UPDATE.
func (s *Service) executeWritebackBatch(ctx context.Context, claimed []extsdk.WritebackOutboxItem) (int, error) {
	if len(claimed) == 0 {
		return 0, nil
	}

	// 1. Group claimed items by connector_id preserving deterministic order.
	groupIndex := make(map[string]int, len(claimed))
	groups := make([]writebackConnectorGroup, 0, len(claimed))
	for i := range claimed {
		cid := claimed[i].ConnectorID
		if idx, ok := groupIndex[cid]; ok {
			groups[idx].itemIndices = append(groups[idx].itemIndices, i)
		} else {
			groupIndex[cid] = len(groups)
			groups = append(groups, writebackConnectorGroup{
				connectorID: cid,
				orgID:       claimed[i].OrgID,
				itemIndices: []int{i},
			})
		}
	}

	outcomes := make([]writebackOutcome, len(claimed))
	workersPerConnector := s.writebackConcurrency
	if workersPerConnector <= 0 {
		workersPerConnector = defaultWritebackConcurrency
	}
	if workersPerConnector > maxWritebackConcurrency {
		workersPerConnector = maxWritebackConcurrency
	}

	// 2. Execute each connector group with 1 GetSource + 1 decryptSecrets + 1 WritebackSession.
	for _, grp := range groups {
		s.executeWritebackConnectorGroup(ctx, grp, claimed, outcomes, workersPerConnector)
	}

	// 3. Commit all final statuses (succeeded / pending retry / dead_letter) in ONE set-based UNNEST UPDATE.
	if err := s.commitWritebackOutcomes(ctx, claimed, outcomes); err != nil {
		return 0, err
	}

	// 4. Emit post-commit audit entries, compensation hooks, and CloudEvents.
	s.finalizeWritebackSideEffects(ctx, claimed, outcomes)
	return len(claimed), nil
}

func (s *Service) executeWritebackConnectorGroup(
	ctx context.Context,
	grp writebackConnectorGroup,
	claimed []extsdk.WritebackOutboxItem,
	outcomes []writebackOutcome,
	maxWorkers int,
) {
	failAll := func(src *ConnectorSource, cause error, secrets map[string]string) {
		for _, idx := range grp.itemIndices {
			if src != nil {
				claimed[idx].ConnectorSlug = src.Slug
			}
			outcomes[idx] = s.buildWritebackFailureOutcome(idx, src, &claimed[idx], cause, secrets)
		}
	}

	s.wbGetSourceCalls.Add(1)
	src, err := s.GetSource(ctx, grp.orgID, grp.connectorID)
	if err != nil {
		failAll(nil, &DriverError{Retryable: false, Err: err}, nil)
		return
	}
	for _, idx := range grp.itemIndices {
		claimed[idx].ConnectorSlug = src.Slug
	}

	driver, err := s.getDriverForSource(src)
	if err != nil {
		failAll(src, &DriverError{Retryable: false, Err: err}, nil)
		return
	}

	s.wbDecryptCalls.Add(1)
	secrets, err := s.decryptSecrets(ctx, src.OrgID, src.ID)
	if err != nil {
		failAll(src, &DriverError{Retryable: false, Err: err}, nil)
		return
	}
	defer extsdk.ClearSecrets(secrets)

	var wbSession WritebackSession
	if sd, ok := driver.(WritebackSessionDriver); ok {
		s.wbSessionOpenCalls.Add(1)
		sess, openErr := sd.OpenWritebackSession(ctx, src, secrets)
		if openErr != nil {
			failAll(src, openErr, secrets)
			return
		}
		wbSession = sess
		defer func() {
			closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			_ = wbSession.Close(closeCtx)
			cancel()
		}()
	}

	spaceSlug := "space-" + src.SpaceID[:8]
	dispatchOne := func(idx int) {
		item := &claimed[idx]
		// Re-verify if_match_etag right before dispatch (TOCTOU protection against stale writes).
		if etagErr := s.checkWritebackETagPrecondition(ctx, src, item.Payload); etagErr != nil {
			outcomes[idx] = s.buildWritebackFailureOutcome(idx, src, item, &DriverError{Retryable: false, Err: etagErr}, secrets)
			return
		}

		ifMatchETag := extractIfMatchETag(item.Payload)
		originTag := generateOriginTag(item.ID)
		wbReq := extsdk.WritebackRequest{
			RequestID:   item.IdempotencyKey,
			ConnectorID: src.ID,
			SpaceSlug:   spaceSlug,
			Operation:   item.Operation,
			ApprovalID:  item.ApprovalID,
			ActionID:    item.ActionID,
			ActorID:     item.ActorID,
			IfMatchETag: ifMatchETag,
			OriginTag:   originTag,
			Payload:     item.Payload,
		}
		principal := extsdk.Principal{
			OrgID:  item.OrgID,
			UserID: item.ActorID,
		}

		var (
			resp  *extsdk.WritebackResponse
			wbErr error
		)
		if wbSession != nil {
			resp, wbErr = wbSession.Writeback(ctx, principal, wbReq)
		} else {
			resp, wbErr = driver.Writeback(ctx, src, secrets, principal, wbReq)
		}
		if wbErr != nil {
			outcomes[idx] = s.buildWritebackFailureOutcome(idx, src, item, wbErr, secrets)
			return
		}
		if resp == nil || resp.Status != extsdk.WritebackStatusSucceeded {
			retryable := resp == nil || resp.Retryable
			msg := "writeback did not succeed"
			if resp != nil && resp.Message != "" {
				msg = scrubSecrets(resp.Message, secrets)
			}
			outcomes[idx] = s.buildWritebackFailureOutcome(idx, src, item, &DriverError{Retryable: retryable, Message: msg}, secrets)
			return
		}

		now := s.now()
		resJSON, _ := json.Marshal(resp.Result)
		resJSON = sanitizePGJSONBBytes(resJSON)
		outcomes[idx] = writebackOutcome{
			itemIdx:     idx,
			src:         src,
			resp:        resp,
			originTag:   originTag,
			status:      OutboxStatusSucceeded,
			externalRef: resp.ExternalRef,
			result:      resp.Result,
			resultJSON:  resJSON,
			lastError:   "",
			completedAt: pgtype.Timestamptz{Time: now, Valid: true},
		}
	}

	// Single-item connector groups execute inline without goroutine overhead.
	if len(grp.itemIndices) == 1 || maxWorkers <= 1 {
		for _, idx := range grp.itemIndices {
			dispatchOne(idx)
		}
		return
	}

	workers := maxWorkers
	if workers > len(grp.itemIndices) {
		workers = len(grp.itemIndices)
	}
	jobs := make(chan int, len(grp.itemIndices))
	for _, idx := range grp.itemIndices {
		jobs <- idx
	}
	close(jobs)

	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for idx := range jobs {
				dispatchOne(idx)
			}
		}()
	}
	wg.Wait()
}

func (s *Service) buildWritebackFailureOutcome(
	idx int,
	src *ConnectorSource,
	item *extsdk.WritebackOutboxItem,
	cause error,
	secrets map[string]string,
) writebackOutcome {
	errMsg := scrubSecrets(cause.Error(), secrets)
	if len(errMsg) > 1024 {
		errMsg = errMsg[:1024]
	}
	retryable := IsRetryableDriverError(cause)
	if retryable && item.AttemptCount < item.MaxAttempts {
		delay := s.computeBackoff(item.AttemptCount)
		nextRetry := time.Now().UTC().Add(delay)
		return writebackOutcome{
			itemIdx:     idx,
			src:         src,
			status:      OutboxStatusPending,
			resultJSON:  []byte(`{}`),
			lastError:   errMsg,
			nextRetryAt: pgtype.Timestamptz{Time: nextRetry, Valid: true},
			cause:       cause,
		}
	}
	now := time.Now().UTC()
	return writebackOutcome{
		itemIdx:     idx,
		src:         src,
		status:      OutboxStatusDeadLetter,
		resultJSON:  []byte(`{}`),
		lastError:   errMsg,
		completedAt: pgtype.Timestamptz{Time: now, Valid: true},
		cause:       cause,
	}
}

func (s *Service) commitWritebackOutcomes(
	ctx context.Context,
	claimed []extsdk.WritebackOutboxItem,
	outcomes []writebackOutcome,
) error {
	n := len(outcomes)
	if n == 0 {
		return nil
	}

	ids := make([]string, n)
	statuses := make([]string, n)
	externalRefs := make([]string, n)
	resultJSONs := make([]json.RawMessage, n)
	lastErrors := make([]string, n)
	nextRetries := make([]pgtype.Timestamptz, n)
	completedAts := make([]pgtype.Timestamptz, n)

	for i, o := range outcomes {
		ids[i] = claimed[o.itemIdx].ID
		statuses[i] = o.status
		externalRefs[i] = o.externalRef
		resultJSONs[i] = sanitizePGJSONBBytes(o.resultJSON)
		lastErrors[i] = o.lastError
		nextRetries[i] = o.nextRetryAt
		completedAts[i] = o.completedAt
	}

	// Detach commit context if caller canceled after external side-effects already ran
	// so succeeded/dead-lettered rows are persisted reliably instead of stalling in 'dispatched'.
	commitCtx := ctx
	var cancel context.CancelFunc
	if ctx.Err() != nil {
		commitCtx, cancel = context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
	}

	const updateBatchSQL = `
		UPDATE connector_writeback_outbox AS o
		SET
			status        = u.status,
			external_ref  = CASE WHEN u.status = 'succeeded' THEN u.external_ref ELSE o.external_ref END,
			result_jsonb  = CASE WHEN u.status = 'succeeded' THEN u.result_jsonb ELSE o.result_jsonb END,
			last_error    = u.last_error,
			next_retry_at = COALESCE(u.next_retry_at, o.next_retry_at),
			completed_at  = CASE
				WHEN u.status IN ('succeeded', 'dead_letter') THEN u.completed_at
				ELSE o.completed_at
			END,
			updated_at    = now()
		FROM UNNEST(
			$1::uuid[],
			$2::text[],
			$3::text[],
			$4::jsonb[],
			$5::text[],
			$6::timestamptz[],
			$7::timestamptz[]
		) AS u(id, status, external_ref, result_jsonb, last_error, next_retry_at, completed_at)
		WHERE o.id = u.id
	`

	if _, err := s.pool.Exec(commitCtx, updateBatchSQL,
		ids, statuses, externalRefs, resultJSONs, lastErrors, nextRetries, completedAts,
	); err != nil {
		// Isolate per-item commit fallback so one unexpected row error never strands already-executed
		// external ERP side effects in 'dispatched'.
		var firstErr error
		for i := range outcomes {
			if _, rowErr := s.pool.Exec(commitCtx, updateBatchSQL,
				ids[i:i+1], statuses[i:i+1], externalRefs[i:i+1], resultJSONs[i:i+1],
				lastErrors[i:i+1], nextRetries[i:i+1], completedAts[i:i+1],
			); rowErr != nil {
				// Last-resort status commit with empty result_jsonb so the row cannot stall in 'dispatched'.
				if _, safeErr := s.pool.Exec(commitCtx, updateBatchSQL,
					ids[i:i+1], statuses[i:i+1], externalRefs[i:i+1], []json.RawMessage{json.RawMessage(`{}`)},
					lastErrors[i:i+1], nextRetries[i:i+1], completedAts[i:i+1],
				); safeErr != nil && firstErr == nil {
					firstErr = rowErr
				}
			}
		}
		if firstErr != nil {
			return firstErr
		}
	}
	s.wbBatchCommitCalls.Add(1)

	for _, o := range outcomes {
		item := &claimed[o.itemIdx]
		item.Status = o.status
		item.LastError = o.lastError
		if o.status == OutboxStatusSucceeded {
			item.ExternalRef = o.externalRef
			item.Result = o.result
			t := o.completedAt.Time
			item.CompletedAt = &t
		} else if o.status == OutboxStatusPending && o.nextRetryAt.Valid {
			item.NextRetryAt = o.nextRetryAt.Time
		} else if o.status == OutboxStatusDeadLetter && o.completedAt.Valid {
			t := o.completedAt.Time
			item.CompletedAt = &t
		}
	}
	return nil
}

func (s *Service) finalizeWritebackSideEffects(
	ctx context.Context,
	claimed []extsdk.WritebackOutboxItem,
	outcomes []writebackOutcome,
) {
	s.mu.RLock()
	compHook := s.compensationHook
	s.mu.RUnlock()

	for _, o := range outcomes {
		item := &claimed[o.itemIdx]
		slug := item.ConnectorSlug
		if o.src != nil && o.src.Slug != "" {
			slug = o.src.Slug
		}

		switch o.status {
		case OutboxStatusSucceeded:
			if o.src != nil && o.resp != nil {
				sourcePK := firstNonEmpty(
					extractPayloadString(item.Payload, "source_pk"),
					extractPayloadString(o.resp.Result, "source_pk"),
				)
				sourceTable := firstNonEmpty(extractPayloadString(item.Payload, "source_table"), o.src.SourceTable)
				newETag := firstNonEmpty(
					o.resp.NewETag,
					extractPayloadString(o.resp.Result, "new_etag"),
					extractPayloadString(o.resp.Result, "source_etag"),
				)
				effectiveOrigin := firstNonEmpty(o.resp.OriginTag, o.originTag, generateOriginTag(item.ID))
				if sourcePK != "" {
					patch := extractWritebackProjectionPatch(item.Payload, o.resp)
					var expectedChecksum string
					if len(patch) > 0 || newETag != "" {
						if csum, pfErr := s.pushForwardProjection(ctx, o.src, sourceTable, sourcePK, newETag, patch); pfErr == nil {
							expectedChecksum = csum
						}
					}
					_ = s.recordWritebackEcho(ctx, o.src, sourceTable, sourcePK, effectiveOrigin, newETag, expectedChecksum, item.ID)
				}
			}
			s.recordWritebackAudit(ctx, item, "connectors.writeback.succeeded", map[string]any{
				"connector_slug": slug,
				"operation":      item.Operation,
				"external_ref":   item.ExternalRef,
				"attempt_count":  item.AttemptCount,
			})
			s.emitCloudEvent(ctx, EventWritebackCompleted, item.OrgID, item.SpaceID, "", map[string]any{
				"outbox_id":       item.ID,
				"connector_id":    item.ConnectorID,
				"connector_slug":  slug,
				"idempotency_key": item.IdempotencyKey,
				"operation":       item.Operation,
				"approval_id":     item.ApprovalID,
				"external_ref":    item.ExternalRef,
				"attempt_count":   item.AttemptCount,
			})
		case OutboxStatusDeadLetter:
			if compHook != nil {
				if compErr := compHook(ctx, *item, o.cause); compErr == nil {
					s.recordWritebackAudit(ctx, item, "connectors.writeback.compensation_triggered", map[string]any{
						"operation":     item.Operation,
						"attempt_count": item.AttemptCount,
					})
				}
			}
			s.recordWritebackAudit(ctx, item, "connectors.writeback.dead_letter", map[string]any{
				"connector_slug": slug,
				"operation":      item.Operation,
				"attempt_count":  item.AttemptCount,
				"error":          item.LastError,
			})
			s.emitCloudEvent(ctx, EventWritebackFailed, item.OrgID, item.SpaceID, "", map[string]any{
				"outbox_id":       item.ID,
				"connector_id":    item.ConnectorID,
				"connector_slug":  slug,
				"idempotency_key": item.IdempotencyKey,
				"operation":       item.Operation,
				"approval_id":     item.ApprovalID,
				"status":          item.Status,
				"attempt_count":   item.AttemptCount,
				"error":           item.LastError,
			})
		}
	}
}
