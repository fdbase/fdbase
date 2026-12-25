package connectors

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// WebhookTokenPrefix prefixes high-entropy inbound connector webhook URL tokens.
	WebhookTokenPrefix = "cwhk_"

	// MaxWebhookBodyBytes is the hard 1 MiB ceiling on inbound connector webhook payloads.
	MaxWebhookBodyBytes = extsdk.MaxConnectorWebhookBodyBytes

	// DefaultWebhookReplayWindow is the ±300s timestamp replay tolerance.
	DefaultWebhookReplayWindow = 300 * time.Second

	// DefaultWebhookDeliveryDedupTTL retains seen delivery_ids for anti-replay deduplication.
	DefaultWebhookDeliveryDedupTTL = 24 * time.Hour
)

// RotateWebhookTokenResult returns the freshly generated inbound connector webhook URL token.
type RotateWebhookTokenResult struct {
	ConnectorID  string `json:"connector_id"`
	WebhookToken string `json:"webhook_token"`
	WebhookPath  string `json:"webhook_path"`
}

// IngestWebhookInput carries an inbound HTTP webhook request for replay checks, sidecar verification,
// echo suppression, checksum short-circuiting, and materialized projection upsert.
type IngestWebhookInput struct {
	Token           string
	Method          string
	Query           map[string]string
	DeliveryID      string
	TimestampHeader string
	Headers         map[string]string
	RawBody         []byte
	SpaceSlug       string
	SourceTable     string
}

// IngestWebhookResult summarizes the outcome of processing an inbound connector webhook.
type IngestWebhookResult struct {
	Accepted              bool   `json:"accepted"`
	ConnectorID           string `json:"connector_id"`
	ConnectorSlug         string `json:"connector_slug"`
	DeliveryID            string `json:"delivery_id,omitempty"`
	EventType             string `json:"event_type,omitempty"`
	Duplicate             bool   `json:"duplicate,omitempty"`
	Ignored               bool   `json:"ignored,omitempty"`
	RecordsReceived       int    `json:"records_received"`
	RecordsUpserted       int    `json:"records_upserted"`
	RecordsDeleted        int    `json:"records_deleted"`
	RecordsEchoSuppressed int    `json:"records_echo_suppressed"`
	RecordsShortCircuited int    `json:"records_short_circuited"`
	CircuitBreakerTripped bool   `json:"circuit_breaker_tripped,omitempty"`
	SyncPaused            bool   `json:"sync_paused,omitempty"`
	ChallengePlaintext    string `json:"challenge_plaintext,omitempty"`
	ResponseContentType   string `json:"response_content_type,omitempty"`
	ResponseBody          string `json:"response_body,omitempty"`
}

// RotateWebhookToken generates and persists a fresh high-entropy webhook_token for connectorID.
func (s *Service) RotateWebhookToken(ctx context.Context, orgID, connectorID string) (*RotateWebhookTokenResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	src, err := s.GetSource(ctx, orgID, connectorID)
	if err != nil {
		return nil, err
	}
	var rnd [18]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return nil, fmt.Errorf("connectors: generate webhook token: %w", err)
	}
	token := WebhookTokenPrefix + hex.EncodeToString(rnd[:])
	_, err = s.pool.Exec(ctx, `
		UPDATE connector_sources
		SET webhook_token = $1, updated_at = now()
		WHERE id = $2::uuid AND org_id = $3::uuid
	`, token, src.ID, src.OrgID)
	if err != nil {
		return nil, err
	}
	return &RotateWebhookTokenResult{
		ConnectorID:  src.ID,
		WebhookToken: token,
		WebhookPath:  "/api/v1/webhooks/connectors/" + token,
	}, nil
}

func (s *Service) lookupSourceByWebhookToken(ctx context.Context, token string) (*ConnectorSource, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return nil, ErrWebhookUnauthorized
	}
	const q = `
		SELECT ` + connectorSourceSelectCols + `
		FROM connector_sources
		WHERE webhook_token = $1
	`
	src, err := scanConnectorSource(s.pool.QueryRow(ctx, q, token))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrWebhookUnauthorized
		}
		return nil, err
	}
	return src, nil
}

// IngestWebhook processes an inbound connector CDC webhook with:
//   - Hard <= 1 MiB body limit
//   - ±300s timestamp replay window validation
//   - Vault secret decryption -> transient in-memory envelope -> sidecar signature verification (401 on forgery)
//   - Persisted delivery_id anti-replay deduplication
//   - Echo suppression cache (10m TTL), normalized checksum short-circuit, and >3/60s ping-pong circuit breaker.
func (s *Service) IngestWebhook(ctx context.Context, in IngestWebhookInput) (*IngestWebhookResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if len(in.RawBody) > MaxWebhookBodyBytes {
		return nil, ErrWebhookPayloadTooLarge
	}
	src, err := s.lookupSourceByWebhookToken(ctx, in.Token)
	if err != nil {
		return nil, err
	}
	if src.SyncPaused {
		return nil, fmt.Errorf("%w: %s", ErrSyncPaused, firstNonEmpty(src.SyncPausedReason, "connector sync is paused"))
	}

	tsHeader := resolveWebhookTimestampHeader(in.TimestampHeader, in.Headers)
	if err := validateWebhookTimestampWindow(tsHeader, s.now(), DefaultWebhookReplayWindow); err != nil {
		return nil, err
	}

	driver, err := s.getDriverForSource(src)
	if err != nil {
		return nil, err
	}
	whDriver, ok := driver.(WebhookDriver)
	if !ok || whDriver == nil {
		return nil, fmt.Errorf("%w: driver %q does not support inbound webhook ingestion", ErrUnsupportedDriver, src.Driver)
	}

	secrets, err := s.decryptSecrets(ctx, src.OrgID, src.ID)
	if err != nil {
		return nil, err
	}
	defer extsdk.ClearSecrets(secrets)

	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = "space-" + src.SpaceID[:8]
	}
	sourceTable := strings.TrimSpace(in.SourceTable)
	if sourceTable == "" {
		sourceTable = src.SourceTable
	}
	deliveryID := resolveWebhookDeliveryID(in.DeliveryID, in.Headers)

	method := strings.ToUpper(strings.TrimSpace(in.Method))
	if method == "" {
		method = http.MethodPost
	}

	rpcReq := extsdk.IngestWebhookRequest{
		ConnectorID: src.ID,
		SpaceSlug:   spaceSlug,
		SourceTable: sourceTable,
		Method:      method,
		Query:       in.Query,
		DeliveryID:  deliveryID,
		Timestamp:   tsHeader,
		Headers:     in.Headers,
		RawBody:     in.RawBody,
		Config:      src.Config,
	}
	principal := extsdk.Principal{OrgID: src.OrgID}

	// Verify signature via sidecar/driver BEFORE recording delivery_id so unauthenticated callers
	// cannot poison the delivery_id deduplication ledger.
	resp, err := whDriver.IngestWebhook(ctx, src, secrets, principal, rpcReq)
	if err != nil {
		if errors.Is(err, ErrWebhookUnauthorized) || errors.Is(err, ErrWebhookReplay) {
			return nil, err
		}
		return nil, fmt.Errorf("%w: %s", ErrWebhookUnauthorized, scrubSecrets(err.Error(), secrets))
	}
	if resp == nil || !resp.Verified || resp.Rejected {
		reason := "signature verification failed"
		if resp != nil && strings.TrimSpace(resp.Reason) != "" {
			reason = scrubSecrets(resp.Reason, secrets)
		}
		return nil, fmt.Errorf("%w: %s", ErrWebhookUnauthorized, reason)
	}

	if method == http.MethodGet {
		return &IngestWebhookResult{
			Accepted:            true,
			ConnectorID:         src.ID,
			ConnectorSlug:       src.Slug,
			DeliveryID:          deliveryID,
			EventType:           resp.EventType,
			Ignored:             resp.Ignored,
			ChallengePlaintext:  resp.ChallengePlaintext,
			ResponseContentType: resp.ResponseContentType,
			ResponseBody:        resp.ResponseBody,
		}, nil
	}

	if deliveryID == "" {
		deliveryID = strings.TrimSpace(resp.DeliveryID)
	}
	if deliveryID != "" {
		fresh, dedupErr := s.recordWebhookDeliveryID(ctx, src.ID, deliveryID)
		if dedupErr != nil {
			return nil, dedupErr
		}
		if !fresh {
			return &IngestWebhookResult{
				Accepted:      true,
				ConnectorID:   src.ID,
				ConnectorSlug: src.Slug,
				DeliveryID:    deliveryID,
				EventType:     resp.EventType,
				Duplicate:     true,
			}, nil
		}
	}

	res := &IngestWebhookResult{
		Accepted:            true,
		ConnectorID:         src.ID,
		ConnectorSlug:       src.Slug,
		DeliveryID:          deliveryID,
		EventType:           resp.EventType,
		Ignored:             resp.Ignored,
		RecordsReceived:     len(resp.Records),
		ChallengePlaintext:  resp.ChallengePlaintext,
		ResponseContentType: resp.ResponseContentType,
		ResponseBody:        resp.ResponseBody,
	}
	if resp.Ignored || len(resp.Records) == 0 {
		return res, nil
	}

	runID := uuid.NewString()
	applied, err := s.applyProjectedRecords(ctx, src, runID, sourceTable, resp.Records, resp.OriginTag, true)
	if err != nil {
		return nil, err
	}
	res.RecordsUpserted = applied.upserted
	res.RecordsDeleted = applied.deleted
	res.RecordsEchoSuppressed = applied.echoSuppressed
	res.RecordsShortCircuited = applied.shortCircuited
	res.CircuitBreakerTripped = applied.circuitBreakerTripped
	res.SyncPaused = applied.circuitBreakerTripped

	if applied.upserted > 0 || applied.deleted > 0 {
		subjectURI := fmt.Sprintf("fdb://%s/connectors/source/%s", spaceSlug, src.Slug)
		if _, uErr := extsdk.ParseURI(subjectURI); uErr != nil {
			subjectURI = ""
		}
		s.emitCloudEvent(ctx, EventProjectionSynced, src.OrgID, src.SpaceID, subjectURI, map[string]any{
			"connector_id":   src.ID,
			"connector_slug": src.Slug,
			"source_table":   sourceTable,
			"sync_mode":      extsdk.SyncModeWebhookCDC,
			"delivery_id":    deliveryID,
			"event_type":     resp.EventType,
			"rows_upserted":  applied.upserted,
			"rows_deleted":   applied.deleted,
		})
	}
	return res, nil
}

func (s *Service) recordWebhookDeliveryID(ctx context.Context, connectorID, deliveryID string) (fresh bool, err error) {
	now := s.now()
	expiresAt := now.Add(DefaultWebhookDeliveryDedupTTL)
	_, _ = s.pool.Exec(ctx, `
		DELETE FROM connector_webhook_deliveries
		WHERE connector_id = $1::uuid AND expires_at <= $2
	`, connectorID, now)

	tag, err := s.pool.Exec(ctx, `
		INSERT INTO connector_webhook_deliveries (connector_id, delivery_id, received_at, expires_at)
		VALUES ($1::uuid, $2, $3, $4)
		ON CONFLICT (connector_id, delivery_id) DO NOTHING
	`, connectorID, deliveryID, now, expiresAt)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

func resolveWebhookTimestampHeader(explicit string, headers map[string]string) string {
	if s := strings.TrimSpace(explicit); s != "" {
		return s
	}
	for _, key := range []string{
		"X-FDBase-Timestamp",
		"X-Webhook-Timestamp",
		"X-Signature-Timestamp",
		"X-Lark-Request-Timestamp",
	} {
		if v := lookupHeaderCI(headers, key); v != "" {
			return v
		}
	}
	return ""
}

func resolveWebhookDeliveryID(explicit string, headers map[string]string) string {
	if s := strings.TrimSpace(explicit); s != "" {
		return s
	}
	for _, key := range []string{
		"X-FDBase-Delivery-Id",
		"X-GitHub-Delivery",
		"X-Linear-Delivery",
		"X-Webhook-Delivery-Id",
		"X-Request-Id",
	} {
		if v := lookupHeaderCI(headers, key); v != "" {
			return v
		}
	}
	return ""
}

func lookupHeaderCI(headers map[string]string, target string) string {
	if len(headers) == 0 {
		return ""
	}
	if v, ok := headers[target]; ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	for k, v := range headers {
		if strings.EqualFold(strings.TrimSpace(k), target) && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func validateWebhookTimestampWindow(raw string, now time.Time, window time.Duration) error {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var parsed time.Time
	if unixVal, err := strconv.ParseInt(raw, 10, 64); err == nil {
		if unixVal > 1_000_000_000_000 {
			parsed = time.UnixMilli(unixVal).UTC()
		} else {
			parsed = time.Unix(unixVal, 0).UTC()
		}
	} else if t, err := time.Parse(time.RFC3339, raw); err == nil {
		parsed = t.UTC()
	} else {
		return fmt.Errorf("%w: malformed webhook timestamp %q", ErrWebhookReplay, raw)
	}
	skew := math.Abs(now.Sub(parsed).Seconds())
	if skew > window.Seconds() {
		return fmt.Errorf("%w: webhook timestamp skew %.0fs exceeds ±%.0fs replay window", ErrWebhookReplay, skew, window.Seconds())
	}
	return nil
}

type projectedBatchOutcome struct {
	upserted              int
	deleted               int
	echoSuppressed        int
	shortCircuited        int
	circuitBreakerTripped bool
}

func (s *Service) applyProjectedRecords(
	ctx context.Context,
	src *ConnectorSource,
	runID string,
	defaultTable string,
	records []extsdk.ProjectedRecord,
	envelopeOriginTag string,
	enforceLoopGuard bool,
) (projectedBatchOutcome, error) {
	var outcome projectedBatchOutcome
	if len(records) == 0 {
		return outcome, nil
	}

	const upsertSQL = `
		INSERT INTO connector_projections (
			org_id, space_id, connector_id, source_system, source_table, source_pk,
			payload_jsonb, last_base_payload_jsonb, cursor_value, source_checksum, source_etag,
			sync_run_id, synced_at, deleted_at, updated_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
			$7::jsonb, $7::jsonb, $8, $9, $10,
			$11::uuid, $12, $13, now()
		)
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
			deleted_at              = EXCLUDED.deleted_at,
			updated_at              = now()
	`

	cursorCol := strings.TrimSpace(src.CursorColumn)
	type preparedRow struct {
		sourceSystem string
		table        string
		sourcePK     string
		payloadJSON  []byte
		cursorVal    string
		checksum     string
		etag         string
		syncedAt     time.Time
		deletedAt    *time.Time
		deleted      bool
	}
	toWrite := make([]preparedRow, 0, len(records))

	for _, rec := range records {
		if rec.Lineage.SyncedAt.IsZero() {
			rec.Lineage.SyncedAt = s.now()
		}
		if strings.TrimSpace(rec.Lineage.SourceSystem) == "" {
			rec.Lineage.SourceSystem = string(src.Driver) + ":" + src.Slug
		}
		if strings.TrimSpace(rec.Lineage.SourcePK) == "" {
			rec.Lineage.SourcePK = rec.SourcePK
		}
		if err := rec.Validate(); err != nil {
			return outcome, fmt.Errorf("%w: invalid projected record: %v", ErrInvalidInput, err)
		}
		tbl := strings.TrimSpace(rec.Lineage.SourceTable)
		if tbl == "" {
			tbl = defaultTable
		}
		data := rec.Data
		if data == nil {
			data = map[string]any{}
		}
		etag := strings.TrimSpace(rec.Lineage.SourceETag)
		if etag == "" {
			if rawETag, ok := data["source_etag"].(string); ok {
				etag = strings.TrimSpace(rawETag)
			}
		}
		// Always compute normalized checksum for deterministic echo/short-circuit matching.
		normChecksum := ComputeRecordChecksum(data, rec.Deleted)
		storedChecksum := strings.TrimSpace(rec.Lineage.SourceChecksum)
		if storedChecksum == "" {
			storedChecksum = normChecksum
		}

		// Layer 1: Echo suppression cache (10m TTL)
		originTag := extractOriginTag(data, envelopeOriginTag)
		suppressed, echoErr := s.isEchoSuppressed(ctx, src.ID, tbl, rec.SourcePK, originTag, etag, normChecksum)
		if echoErr != nil {
			return outcome, echoErr
		}
		if suppressed {
			outcome.echoSuppressed++
			continue
		}

		// Layer 3: Normalized checksum hash short-circuit (0 DB writes, 0 events)
		snap, snapErr := s.lookupProjectionSnapshot(ctx, src.ID, tbl, rec.SourcePK)
		if snapErr != nil {
			return outcome, snapErr
		}
		if snap.Exists && snap.Deleted == rec.Deleted {
			existingNorm := ComputeRecordChecksum(snap.Payload, snap.Deleted)
			if existingNorm == normChecksum && (etag == "" || snap.SourceETag == etag) {
				outcome.shortCircuited++
				continue
			}
		}

		// Layer 4: Per-object 60s >3 round-trip ping-pong circuit breaker
		if enforceLoopGuard {
			tripped, _, bErr := s.recordObjectRoundTrip(ctx, src, tbl, rec.SourcePK)
			if bErr != nil {
				return outcome, bErr
			}
			if tripped {
				outcome.circuitBreakerTripped = true
				break
			}
		}

		payloadJSON, mErr := json.Marshal(data)
		if mErr != nil {
			return outcome, mErr
		}
		curVal := ""
		if cursorCol != "" {
			if v, ok := data[cursorCol]; ok && v != nil {
				curVal = strings.TrimSpace(fmt.Sprintf("%v", v))
			}
		}
		var deletedAt *time.Time
		if rec.Deleted {
			now := rec.Lineage.SyncedAt
			deletedAt = &now
		}
		toWrite = append(toWrite, preparedRow{
			sourceSystem: rec.Lineage.SourceSystem,
			table:        tbl,
			sourcePK:     rec.SourcePK,
			payloadJSON:  payloadJSON,
			cursorVal:    curVal,
			checksum:     storedChecksum,
			etag:         etag,
			syncedAt:     rec.Lineage.SyncedAt,
			deletedAt:    deletedAt,
			deleted:      rec.Deleted,
		})
	}

	if len(toWrite) == 0 {
		return outcome, nil
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return outcome, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	batch := &pgx.Batch{}
	for _, row := range toWrite {
		if row.deleted {
			outcome.deleted++
		} else {
			outcome.upserted++
		}
		batch.Queue(upsertSQL,
			src.OrgID, src.SpaceID, src.ID,
			row.sourceSystem, row.table, row.sourcePK,
			row.payloadJSON, row.cursorVal, row.checksum, row.etag,
			runID, row.syncedAt, row.deletedAt,
		)
	}

	br := tx.SendBatch(ctx, batch)
	for i := 0; i < batch.Len(); i++ {
		if _, execErr := br.Exec(); execErr != nil {
			_ = br.Close()
			return outcome, execErr
		}
	}
	if closeErr := br.Close(); closeErr != nil {
		return outcome, closeErr
	}
	if err := tx.Commit(ctx); err != nil {
		return outcome, err
	}
	return outcome, nil
}
