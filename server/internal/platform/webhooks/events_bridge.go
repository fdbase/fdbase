package webhooks

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

// Canonical system update event types bridged from drivers.EventBus to outbound HMAC webhooks.
const (
	EventSystemUpdateAvailable        = "system.update.available"
	EventSystemUpdateSecurityAdvisory = "system.update.security_advisory"
	EventSystemUpdateVersionYanked    = "system.update.version_yanked"
	EventSystemUpdateCompleted        = "system.update.completed"
	EventSystemUpdateRolledBack       = "system.update.rolled_back"
)

// SystemUpdateEventTypes enumerates all system update CloudEvents bridged to outbound webhooks.
var SystemUpdateEventTypes = []string{
	EventSystemUpdateAvailable,
	EventSystemUpdateSecurityAdvisory,
	EventSystemUpdateVersionYanked,
	EventSystemUpdateCompleted,
	EventSystemUpdateRolledBack,
}

// IsSystemUpdateEvent reports whether eventType is one of the 5 canonical system update events.
func IsSystemUpdateEvent(eventType string) bool {
	t := strings.TrimSpace(eventType)
	for _, ev := range SystemUpdateEventTypes {
		if t == ev {
			return true
		}
	}
	return false
}

// MatchesEventFilter reports whether an endpoint's subscribed event patterns match eventType.
// Supports exact match, "*" wildcard, and trailing ".*" prefix wildcards (e.g. "system.update.*").
func MatchesEventFilter(patterns []string, eventType string) bool {
	et := strings.TrimSpace(eventType)
	if et == "" {
		return false
	}
	for _, raw := range patterns {
		p := strings.TrimSpace(raw)
		if p == "" {
			continue
		}
		if p == "*" || p == et {
			return true
		}
		if strings.HasSuffix(p, ".*") {
			prefix := strings.TrimSuffix(p, "*")
			if strings.HasPrefix(et, prefix) {
				return true
			}
		}
	}
	return false
}

// DirectWebhookTarget describes a resolved webhook target for direct/in-memory fan-out (used by DispatchEventToTargets).
type DirectWebhookTarget struct {
	OrgID         string
	EndpointID    string
	URL           string
	Events        []string
	SigningSecret string
	Enabled       bool
}

// SubscribeSystemUpdateEvents attaches this webhooks.Service to bus so that all 5 system update
// CloudEvents (system.update.available, security_advisory, version_yanked, completed, rolled_back)
// automatically fan out to all matching enabled webhook endpoints with HMAC-SHA256 signing and
// X-FDBase-Delivery-ID headers.
func (s *Service) SubscribeSystemUpdateEvents(bus drivers.EventBus) (drivers.Subscription, error) {
	if s == nil {
		return nil, errors.New("webhooks: service is nil")
	}
	if bus == nil {
		return nil, errors.New("webhooks: event bus is required")
	}
	return bus.Subscribe("system.update.*", func(ctx context.Context, evt drivers.Event) {
		if !IsSystemUpdateEvent(evt.Type) {
			return
		}
		_, _ = s.DispatchEvent(ctx, evt)
	})
}

// DispatchEvent queries all enabled PG17 webhook_endpoints subscribed to evt.Type (scoped to
// evt.OrgID when present, or across all organizations for instance-wide system events) and
// dispatches signed HMAC-SHA256 deliveries with deterministic idempotent X-FDBase-Delivery-Id headers.
func (s *Service) DispatchEvent(ctx context.Context, evt drivers.Event) ([]*WebhookDelivery, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	norm, err := evt.Normalize()
	if err != nil {
		return nil, err
	}

	payload, err := buildEventWebhookPayload(norm)
	if err != nil {
		return nil, err
	}

	endpoints, err := s.listMatchingEnabledEndpoints(ctx, norm.OrgID, norm.Type)
	if err != nil {
		return nil, err
	}

	deliveries := make([]*WebhookDelivery, 0, len(endpoints))
	for _, ep := range endpoints {
		del, dErr := s.DeliverToEndpoint(ctx, ep.OrgID, ep.ID, norm.Type, "system_update", norm.ID, payload, "")
		if dErr != nil {
			continue
		}
		deliveries = append(deliveries, del)
	}
	return deliveries, nil
}

// DispatchEventToTargets sends signed HMAC-SHA256 webhook deliveries to an explicit list of targets
// without requiring a PostgreSQL pool (useful for standalone mode and deterministic unit tests).
func (s *Service) DispatchEventToTargets(ctx context.Context, targets []DirectWebhookTarget, evt drivers.Event) ([]*WebhookDelivery, error) {
	if s == nil {
		return nil, errors.New("webhooks: service is nil")
	}
	norm, err := evt.Normalize()
	if err != nil {
		return nil, err
	}
	payload, err := buildEventWebhookPayload(norm)
	if err != nil {
		return nil, err
	}

	results := make([]*WebhookDelivery, 0, len(targets))
	for _, tgt := range targets {
		if !tgt.Enabled || !MatchesEventFilter(tgt.Events, norm.Type) {
			continue
		}
		deliveryID := uuid.NewString()
		ts := strconv.FormatInt(time.Now().UTC().Unix(), 10)
		headers := map[string]string{
			"Content-Type":         "application/json",
			"User-Agent":           "FDBase-Webhooks/1.0",
			"X-FDBase-Event":       norm.Type,
			"X-FDBase-Delivery-ID": deliveryID,
			"X-FDBase-Timestamp":   ts,
		}
		if strings.TrimSpace(tgt.SigningSecret) != "" {
			headers["X-FDBase-Signature"] = ComputeHMAC(tgt.SigningSecret, ts, payload)
		}
		rec := RecordDeliveryInput{
			OrgID:              tgt.OrgID,
			EndpointID:         tgt.EndpointID,
			Direction:          "outbound",
			SourceKind:         "system_update",
			SourceID:           norm.ID,
			EventType:          norm.Type,
			TargetURL:          tgt.URL,
			RequestHeaders:     headers,
			RequestBodyPreview: truncatePreview(string(payload), maxWebhookPreviewBytes),
			Attempt:            1,
		}
		del := s.dispatchWithoutDB(ctx, rec, payload)
		results = append(results, del)
	}
	return results, nil
}

func (s *Service) dispatchWithoutDB(ctx context.Context, rec RecordDeliveryInput, payload []byte) *WebhookDelivery {
	del := &WebhookDelivery{
		ID:                 uuid.NewString(),
		OrgID:              rec.OrgID,
		EndpointID:         rec.EndpointID,
		Direction:          rec.Direction,
		SourceKind:         rec.SourceKind,
		SourceID:           rec.SourceID,
		EventType:          rec.EventType,
		TargetURL:          rec.TargetURL,
		RequestHeaders:     rec.RequestHeaders,
		RequestBodyPreview: rec.RequestBodyPreview,
		Attempt:            rec.Attempt,
		CreatedAt:          time.Now().UTC(),
	}
	start := time.Now()
	if _, err := s.ValidateURL(rec.TargetURL); err != nil {
		del.DurationMS = int(time.Since(start).Milliseconds())
		del.Status = "failed"
		del.Error = err.Error()
		return del
	}

	reqCtx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()

	req, err := buildSignedHTTPRequest(reqCtx, rec.TargetURL, rec.RequestHeaders, payload)
	if err != nil {
		del.DurationMS = int(time.Since(start).Milliseconds())
		del.Status = "failed"
		del.Error = err.Error()
		return del
	}
	resp, doErr := s.httpClient.Do(req)
	del.DurationMS = int(time.Since(start).Milliseconds())
	if doErr != nil {
		del.Status = "failed"
		del.Error = doErr.Error()
		return del
	}
	defer resp.Body.Close()

	del.ResponseStatus = resp.StatusCode
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		del.Status = "succeeded"
	} else {
		del.Status = "failed"
		del.Error = fmt.Sprintf("HTTP %d", resp.StatusCode)
	}
	return del
}

func (s *Service) listMatchingEnabledEndpoints(ctx context.Context, orgID, eventType string) ([]WebhookEndpoint, error) {
	var (
		q    string
		args []any
	)
	if trimmedOrg := strings.TrimSpace(orgID); trimmedOrg != "" {
		if _, err := uuid.Parse(trimmedOrg); err != nil {
			return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
		q = `
			SELECT id::text, org_id::text, COALESCE(space_id::text, ''), name, url, events,
				(signing_secret_enc <> ''), description, enabled, created_at, updated_at
			FROM webhook_endpoints
			WHERE enabled = true AND org_id = $1::uuid
			ORDER BY created_at ASC
			LIMIT 200
		`
		args = []any{trimmedOrg}
	} else {
		q = `
			SELECT id::text, org_id::text, COALESCE(space_id::text, ''), name, url, events,
				(signing_secret_enc <> ''), description, enabled, created_at, updated_at
			FROM webhook_endpoints
			WHERE enabled = true
			ORDER BY created_at ASC
			LIMIT 200
		`
	}

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("webhooks: list matching endpoints: %w", err)
	}
	defer rows.Close()

	var matched []WebhookEndpoint
	for rows.Next() {
		ep, err := scanWebhookEndpoint(rows)
		if err != nil {
			return nil, err
		}
		if MatchesEventFilter(ep.Events, eventType) {
			matched = append(matched, *ep)
		}
	}
	return matched, rows.Err()
}

func buildSignedHTTPRequest(ctx context.Context, targetURL string, headers map[string]string, payload []byte) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	return req, nil
}

func buildEventWebhookPayload(evt drivers.Event) ([]byte, error) {
	envelope := map[string]any{
		"specversion": evt.SpecVersion,
		"id":          evt.ID,
		"type":        evt.Type,
		"source":      evt.Source,
		"time":        evt.Time.UTC().Format(time.RFC3339),
	}
	if evt.OrgID != "" {
		envelope["org_id"] = evt.OrgID
	}
	if len(evt.Data) > 0 {
		var dataAny any
		if err := json.Unmarshal(evt.Data, &dataAny); err == nil {
			envelope["data"] = dataAny
		}
	}
	return json.Marshal(envelope)
}
