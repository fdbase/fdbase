package connectors

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// DefaultEchoCacheTTL is the 10-minute TTL for writeback echo suppression entries.
	DefaultEchoCacheTTL = 10 * time.Minute

	// DefaultBounceWindow is the rolling window for per-object ping-pong loop detection.
	DefaultBounceWindow = 60 * time.Second

	// DefaultBounceMaxRoundTrips caps per-object round-trips within DefaultBounceWindow;
	// exceeding this (> 3 in 60s) trips the circuit breaker and sets sync_paused = true.
	DefaultBounceMaxRoundTrips = 3
)

// SetNowFunc overrides the service clock (primarily for deterministic unit testing of TTLs,
// replay windows, rate limiters, and circuit-breaker windows).
func (s *Service) SetNowFunc(fn func() time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.nowFn = fn
	s.mu.Unlock()
}

func (s *Service) now() time.Time {
	if s != nil {
		s.mu.RLock()
		fn := s.nowFn
		s.mu.RUnlock()
		if fn != nil {
			return fn().UTC()
		}
	}
	return time.Now().UTC()
}

func generateOriginTag(outboxID string) string {
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	prefix := strings.TrimSpace(outboxID)
	if len(prefix) > 8 {
		prefix = prefix[:8]
	}
	if prefix == "" {
		prefix = "wb"
	}
	return "fdb-wb-" + prefix + "-" + hex.EncodeToString(rnd[:])
}

type projectionSnapshot struct {
	Exists      bool
	SourceETag  string
	Checksum    string
	Payload     map[string]any
	BasePayload map[string]any
	Deleted     bool
}

func (s *Service) lookupProjectionSnapshot(
	ctx context.Context,
	connectorID, sourceTable, sourcePK string,
) (projectionSnapshot, error) {
	var (
		etag       string
		checksum   string
		payloadRaw []byte
		baseRaw    []byte
		deletedAt  *time.Time
	)
	err := s.pool.QueryRow(ctx, `
		SELECT source_etag, source_checksum, payload_jsonb, last_base_payload_jsonb, deleted_at
		FROM connector_projections
		WHERE connector_id = $1::uuid AND source_table = $2 AND source_pk = $3
	`, connectorID, sourceTable, sourcePK).Scan(&etag, &checksum, &payloadRaw, &baseRaw, &deletedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return projectionSnapshot{Exists: false}, nil
		}
		return projectionSnapshot{}, err
	}
	snap := projectionSnapshot{
		Exists:     true,
		SourceETag: etag,
		Checksum:   checksum,
		Deleted:    deletedAt != nil,
		Payload:    map[string]any{},
	}
	if len(payloadRaw) > 0 {
		_ = json.Unmarshal(payloadRaw, &snap.Payload)
	}
	if len(baseRaw) > 0 && string(baseRaw) != "{}" && string(baseRaw) != "null" {
		snap.BasePayload = map[string]any{}
		_ = json.Unmarshal(baseRaw, &snap.BasePayload)
	}
	return snap, nil
}

func (s *Service) recordWritebackEcho(
	ctx context.Context,
	src *ConnectorSource,
	sourceTable, sourcePK, originTag, expectedETag, expectedChecksum, outboxID string,
) error {
	if s == nil || s.pool == nil || src == nil || strings.TrimSpace(sourcePK) == "" {
		return nil
	}
	now := s.now()
	expiresAt := now.Add(DefaultEchoCacheTTL)
	if strings.TrimSpace(originTag) == "" {
		originTag = generateOriginTag(outboxID)
	}
	var outboxUUID *string
	if _, err := uuid.Parse(strings.TrimSpace(outboxID)); err == nil {
		v := strings.TrimSpace(outboxID)
		outboxUUID = &v
	}

	_, _ = s.pool.Exec(ctx, `
		DELETE FROM connector_writeback_echo_cache
		WHERE connector_id = $1::uuid AND expires_at <= $2
	`, src.ID, now)

	_, err := s.pool.Exec(ctx, `
		INSERT INTO connector_writeback_echo_cache (
			org_id, space_id, connector_id, source_table, source_pk,
			origin_tag, expected_etag, expected_checksum, outbox_id, created_at, expires_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5,
			$6, $7, $8, $9::uuid, $10, $11
		)
	`, src.OrgID, src.SpaceID, src.ID, sourceTable, sourcePK,
		originTag, strings.TrimSpace(expectedETag), strings.TrimSpace(expectedChecksum),
		outboxUUID, now, expiresAt)
	return err
}

func (s *Service) isEchoSuppressed(
	ctx context.Context,
	connectorID, sourceTable, sourcePK, originTag, incomingETag, incomingChecksum string,
) (bool, error) {
	if s == nil || s.pool == nil {
		return false, nil
	}
	now := s.now()
	rows, err := s.pool.Query(ctx, `
		SELECT origin_tag, expected_etag, expected_checksum
		FROM connector_writeback_echo_cache
		WHERE connector_id = $1::uuid
		  AND source_table = $2
		  AND source_pk = $3
		  AND expires_at > $4
		ORDER BY created_at DESC
		LIMIT 20
	`, connectorID, sourceTable, sourcePK, now)
	if err != nil {
		return false, err
	}
	defer rows.Close()

	originTag = strings.TrimSpace(originTag)
	incomingETag = strings.TrimSpace(incomingETag)
	incomingChecksum = strings.TrimSpace(incomingChecksum)

	for rows.Next() {
		var cachedOrigin, cachedETag, cachedChecksum string
		if scanErr := rows.Scan(&cachedOrigin, &cachedETag, &cachedChecksum); scanErr != nil {
			return false, scanErr
		}
		if originTag != "" && cachedOrigin != "" && originTag == cachedOrigin {
			return true, nil
		}
		if incomingETag != "" && cachedETag != "" && incomingETag == cachedETag {
			return true, nil
		}
		if incomingChecksum != "" && cachedChecksum != "" && incomingChecksum == cachedChecksum {
			return true, nil
		}
	}
	return false, rows.Err()
}

// pushForwardProjection immediately advances the local materialized projection and source_etag
// upon writeback success so subsequent reads see fresh state and echoing webhooks short-circuit.
func (s *Service) pushForwardProjection(
	ctx context.Context,
	src *ConnectorSource,
	sourceTable, sourcePK, newETag string,
	patch map[string]any,
) (checksum string, err error) {
	if s == nil || s.pool == nil || src == nil || strings.TrimSpace(sourcePK) == "" {
		return "", nil
	}
	if strings.TrimSpace(sourceTable) == "" {
		sourceTable = src.SourceTable
	}
	snap, err := s.lookupProjectionSnapshot(ctx, src.ID, sourceTable, sourcePK)
	if err != nil {
		return "", err
	}
	merged := make(map[string]any, len(snap.Payload)+len(patch))
	for k, v := range snap.Payload {
		merged[k] = v
	}
	for k, v := range patch {
		merged[k] = v
	}
	etag := strings.TrimSpace(newETag)
	if etag == "" {
		etag = snap.SourceETag
	}
	if etag != "" {
		merged["source_etag"] = etag
	}
	checksum = ComputeRecordChecksum(merged, false)
	payloadJSON, mErr := json.Marshal(merged)
	if mErr != nil {
		return "", mErr
	}
	now := s.now()
	sourceSystem := string(src.Driver) + ":" + src.Slug

	_, err = s.pool.Exec(ctx, `
		INSERT INTO connector_projections (
			org_id, space_id, connector_id, source_system, source_table, source_pk,
			payload_jsonb, last_base_payload_jsonb, source_checksum, source_etag, synced_at, deleted_at, updated_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
			$7::jsonb, $7::jsonb, $8, $9, $10, NULL, $10
		)
		ON CONFLICT (connector_id, source_table, source_pk)
		DO UPDATE SET
			payload_jsonb           = EXCLUDED.payload_jsonb,
			last_base_payload_jsonb = EXCLUDED.last_base_payload_jsonb,
			source_checksum         = EXCLUDED.source_checksum,
			source_etag             = CASE WHEN EXCLUDED.source_etag <> '' THEN EXCLUDED.source_etag ELSE connector_projections.source_etag END,
			synced_at               = EXCLUDED.synced_at,
			deleted_at              = NULL,
			updated_at              = EXCLUDED.updated_at
	`, src.OrgID, src.SpaceID, src.ID, sourceSystem, sourceTable, sourcePK, payloadJSON, checksum, etag, now)
	return checksum, err
}

// recordObjectRoundTrip tracks per-object mutations within a rolling 60-second window.
// When round-trips exceed DefaultBounceMaxRoundTrips (> 3 in 60s), it automatically trips
// the circuit breaker (`sync_paused = true`), persists an audit event, and emits EventSyncPaused.
func (s *Service) recordObjectRoundTrip(
	ctx context.Context,
	src *ConnectorSource,
	sourceTable, sourcePK string,
) (tripped bool, count int, err error) {
	if s == nil || src == nil || strings.TrimSpace(sourcePK) == "" {
		return false, 0, nil
	}
	now := s.now()
	cutoff := now.Add(-DefaultBounceWindow)
	key := src.ID + "|" + strings.TrimSpace(sourceTable) + "|" + strings.TrimSpace(sourcePK)

	s.bounceMu.Lock()
	if s.bounceHistory == nil {
		s.bounceHistory = make(map[string][]time.Time)
	}
	existing := s.bounceHistory[key]
	pruned := existing[:0]
	for _, ts := range existing {
		if ts.After(cutoff) {
			pruned = append(pruned, ts)
		}
	}
	pruned = append(pruned, now)
	s.bounceHistory[key] = pruned
	count = len(pruned)
	s.bounceMu.Unlock()

	if count > DefaultBounceMaxRoundTrips {
		reason := fmt.Sprintf("loop_circuit_breaker: %d round-trips in %ds for %s:%s (threshold >%d)",
			count, int(DefaultBounceWindow.Seconds()), sourceTable, sourcePK, DefaultBounceMaxRoundTrips)
		if tripErr := s.tripLoopCircuitBreaker(ctx, src, sourceTable, sourcePK, count, reason); tripErr != nil {
			return true, count, tripErr
		}
		return true, count, nil
	}
	return false, count, nil
}

func (s *Service) tripLoopCircuitBreaker(
	ctx context.Context,
	src *ConnectorSource,
	sourceTable, sourcePK string,
	roundTrips int,
	reason string,
) error {
	now := s.now()
	if s.pool != nil {
		_, err := s.pool.Exec(ctx, `
			UPDATE connector_sources
			SET sync_paused = TRUE,
			    sync_paused_reason = $1,
			    sync_paused_at = $2,
			    status = $3,
			    last_error = $1,
			    updated_at = $2
			WHERE id = $4::uuid AND org_id = $5::uuid
		`, reason, now, SourceStatusPaused, src.ID, src.OrgID)
		if err != nil {
			return err
		}
	}
	src.SyncPaused = true
	src.SyncPausedReason = reason
	src.SyncPausedAt = &now
	src.Status = SourceStatusPaused

	s.mu.RLock()
	verifier := s.approvals
	s.mu.RUnlock()
	if verifier != nil {
		_ = verifier.RecordAudit(ctx, approvals.AuditEntry{
			OrgID:      src.OrgID,
			SpaceID:    src.SpaceID,
			ActorType:  "system",
			ActorID:    "connectors-circuit-breaker",
			Action:     "connectors.sync.circuit_breaker_tripped",
			TargetType: "connector_source",
			TargetID:   src.ID,
			Detail: map[string]any{
				"connector_id":   src.ID,
				"connector_slug": src.Slug,
				"source_table":   sourceTable,
				"source_pk":      sourcePK,
				"round_trips":    roundTrips,
				"window_sec":     int(DefaultBounceWindow.Seconds()),
				"reason":         reason,
			},
		})
	}
	s.emitCloudEvent(ctx, EventSyncPaused, src.OrgID, src.SpaceID, "", map[string]any{
		"connector_id":   src.ID,
		"connector_slug": src.Slug,
		"source_table":   sourceTable,
		"source_pk":      sourcePK,
		"round_trips":    roundTrips,
		"reason":         reason,
	})
	return nil
}

// ResumeSync clears the sync_paused circuit-breaker flag and resets bounce counters for connectorID.
func (s *Service) ResumeSync(ctx context.Context, orgID, connectorID, actorID string) (*ConnectorSource, error) {
	src, err := s.GetSource(ctx, orgID, connectorID)
	if err != nil {
		return nil, err
	}
	now := s.now()
	_, err = s.pool.Exec(ctx, `
		UPDATE connector_sources
		SET sync_paused = FALSE,
		    sync_paused_reason = '',
		    sync_paused_at = NULL,
		    status = $1,
		    updated_at = $2
		WHERE id = $3::uuid AND org_id = $4::uuid
	`, SourceStatusReady, now, src.ID, src.OrgID)
	if err != nil {
		return nil, err
	}

	prefix := src.ID + "|"
	s.bounceMu.Lock()
	for k := range s.bounceHistory {
		if strings.HasPrefix(k, prefix) {
			delete(s.bounceHistory, k)
		}
	}
	s.bounceMu.Unlock()

	s.mu.RLock()
	verifier := s.approvals
	s.mu.RUnlock()
	if verifier != nil {
		_ = verifier.RecordAudit(ctx, approvals.AuditEntry{
			OrgID:      src.OrgID,
			SpaceID:    src.SpaceID,
			ActorType:  "user",
			ActorID:    firstNonEmpty(actorID, "operator"),
			Action:     "connectors.sync.resumed",
			TargetType: "connector_source",
			TargetID:   src.ID,
			Detail: map[string]any{
				"connector_id":   src.ID,
				"connector_slug": src.Slug,
			},
		})
	}
	return s.GetSource(ctx, src.OrgID, src.ID)
}

func extractOriginTag(payload map[string]any, fallback string) string {
	if payload != nil {
		for _, k := range []string{"_origin_tag", "origin_tag"} {
			if v, ok := payload[k].(string); ok && strings.TrimSpace(v) != "" {
				return strings.TrimSpace(v)
			}
		}
	}
	return strings.TrimSpace(fallback)
}

func extractIfMatchETag(payload map[string]any) string {
	if payload == nil {
		return ""
	}
	for _, k := range []string{"if_match_etag", "expected_etag"} {
		if v := extractPayloadString(payload, k); v != "" {
			return v
		}
	}
	return ""
}

func extractPayloadString(payload map[string]any, key string) string {
	if payload == nil {
		return ""
	}
	raw, ok := payload[key]
	if !ok || raw == nil {
		return ""
	}
	if s, ok := raw.(string); ok {
		return strings.TrimSpace(s)
	}
	return ""
}

func (s *Service) checkWritebackETagPrecondition(ctx context.Context, src *ConnectorSource, payload map[string]any) error {
	ifMatch := extractIfMatchETag(payload)
	if ifMatch == "" {
		return nil
	}
	sourcePK := extractPayloadString(payload, "source_pk")
	if sourcePK == "" {
		return nil
	}
	sourceTable := firstNonEmpty(extractPayloadString(payload, "source_table"), src.SourceTable)
	snap, err := s.lookupProjectionSnapshot(ctx, src.ID, sourceTable, sourcePK)
	if err != nil {
		return err
	}
	if snap.Exists && snap.SourceETag != "" && snap.SourceETag != ifMatch {
		return fmt.Errorf("%w: if_match_etag %q does not match current source_etag %q for %s:%s",
			ErrStaleETag, ifMatch, snap.SourceETag, sourceTable, sourcePK)
	}
	return nil
}

func extractWritebackProjectionPatch(reqPayload map[string]any, resp *extsdk.WritebackResponse) map[string]any {
	patch := make(map[string]any)
	if resp != nil {
		for k, v := range resp.UpdatedData {
			patch[k] = v
		}
		if resp.Result != nil {
			for _, key := range []string{"updated_fields", "projection_patch", "updated_data"} {
				if sub, ok := resp.Result[key].(map[string]any); ok {
					for k, v := range sub {
						patch[k] = v
					}
				}
			}
		}
	}
	if len(patch) == 0 && reqPayload != nil {
		if sub, ok := reqPayload["projection_patch"].(map[string]any); ok {
			for k, v := range sub {
				patch[k] = v
			}
		}
	}
	return patch
}
