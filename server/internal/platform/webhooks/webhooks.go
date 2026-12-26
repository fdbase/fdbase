// Package webhooks provides a platform-level outbound webhook delivery service with
// Vault-encrypted signing secrets, HMAC-SHA256 signing, SSRF-hardened HTTP delivery,
// delivery audit persistence, and one-click replay.
package webhooks

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

const (
	webhookSecretPrefix    = "whsec_"
	maxWebhookPreviewBytes = 4096
	defaultWebhookTimeout  = 10 * time.Second
	defaultMaxRedirects    = 3
)

// Sentinel errors returned by platform/webhooks.
var (
	ErrNotFound         = errors.New("webhooks: not found")
	ErrInvalidInput     = errors.New("webhooks: invalid input")
	ErrConflict         = errors.New("webhooks: conflict")
	ErrDatabaseRequired = errors.New("webhooks: postgresql pool is required")
	ErrVaultRequired    = errors.New("webhooks: crypto vault is required for encrypted secrets")
	ErrSSRFBlocked      = errors.New("webhooks: ssrf blocked")
	ErrOutboundPaused   = errors.New("webhooks: outbound paused by restore fence")
)

// OutboundPauseChecker reports whether outbound deliveries are currently paused by a restore safety fence.
type OutboundPauseChecker func(ctx context.Context) (paused bool, reason string)

// Config configures the platform outbound webhook Service.
type Config struct {
	Pool                 *pgxpool.Pool
	Vault                *crypto.Vault
	AllowPrivateWebhooks bool
	AllowLoopback        bool
	BlockedPorts         []int
	Timeout              time.Duration
	Policy               *netsec.Policy
	HTTPClient           *http.Client
	OutboundPauseChecker OutboundPauseChecker
}

// Service manages outbound webhook endpoints, SSRF-hardened signed deliveries,
// delivery audit records, and delivery replays.
type Service struct {
	pool       *pgxpool.Pool
	vault      *crypto.Vault
	policy     netsec.Policy
	timeout    time.Duration
	httpClient *http.Client

	pauseMu              sync.RWMutex
	outboundPauseChecker OutboundPauseChecker
}

// NewService constructs a platform webhooks.Service with SSRF-hardened HTTP delivery by default.
func NewService(cfg Config) *Service {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultWebhookTimeout
	}

	var policy netsec.Policy
	if cfg.Policy != nil {
		policy = *cfg.Policy
	} else {
		policy = netsec.Policy{
			AllowPrivateLocal: cfg.AllowPrivateWebhooks,
			AllowLoopback:     cfg.AllowLoopback || cfg.AllowPrivateWebhooks,
			DisableProxy:      true,
			BlockedPorts:      append([]int(nil), cfg.BlockedPorts...),
			MaxRedirects:      defaultMaxRedirects,
			DialTimeout:       5 * time.Second,
			KeepAlive:         30 * time.Second,
		}
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = netsec.NewSafeHTTPClient(policy, timeout)
	}

	return &Service{
		pool:                 cfg.Pool,
		vault:                cfg.Vault,
		policy:               policy,
		timeout:              timeout,
		httpClient:           httpClient,
		outboundPauseChecker: cfg.OutboundPauseChecker,
	}
}

// SetOutboundPauseChecker installs (or clears when nil) a post-restore outbound safety fence checker.
func (s *Service) SetOutboundPauseChecker(fn OutboundPauseChecker) {
	if s == nil {
		return
	}
	s.pauseMu.Lock()
	s.outboundPauseChecker = fn
	s.pauseMu.Unlock()
}

func (s *Service) checkOutboundPaused(ctx context.Context) error {
	if s == nil {
		return nil
	}
	s.pauseMu.RLock()
	fn := s.outboundPauseChecker
	s.pauseMu.RUnlock()
	if fn == nil {
		return nil
	}
	if paused, reason := fn(ctx); paused {
		reason = strings.TrimSpace(reason)
		slog.Warn("outbound webhook blocked by restore fence", "reason", reason)
		if reason != "" {
			return fmt.Errorf("%w: %s", ErrOutboundPaused, reason)
		}
		return ErrOutboundPaused
	}
	return nil
}

// Policy returns the active SSRF netsec.Policy enforced by this service.
func (s *Service) Policy() netsec.Policy {
	if s == nil {
		return netsec.Policy{DisableProxy: true}
	}
	return s.policy
}

// WebhookEndpoint represents an org/space-scoped outbound event subscription webhook endpoint.
type WebhookEndpoint struct {
	ID               string    `json:"id"`
	OrgID            string    `json:"org_id"`
	SpaceID          string    `json:"space_id,omitempty"`
	Name             string    `json:"name"`
	URL              string    `json:"url"`
	Events           []string  `json:"events"`
	HasSigningSecret bool      `json:"has_signing_secret"`
	Description      string    `json:"description,omitempty"`
	Enabled          bool      `json:"enabled"`
	CreatedAt        time.Time `json:"created_at"`
	UpdatedAt        time.Time `json:"updated_at"`
}

// CreatedWebhookEndpoint includes the one-time plaintext signing secret on creation or rotation.
type CreatedWebhookEndpoint struct {
	WebhookEndpoint
	SigningSecret string `json:"signing_secret,omitempty"`
}

// WebhookDelivery records a single outbound or inbound webhook attempt for inspection & replay.
type WebhookDelivery struct {
	ID                  string            `json:"id"`
	OrgID               string            `json:"org_id"`
	EndpointID          string            `json:"endpoint_id,omitempty"`
	Direction           string            `json:"direction"`
	SourceKind          string            `json:"source_kind"`
	SourceID            string            `json:"source_id,omitempty"`
	EventType           string            `json:"event_type"`
	TargetURL           string            `json:"target_url"`
	RequestHeaders      map[string]string `json:"request_headers"`
	RequestBodyPreview  string            `json:"request_body_preview"`
	ResponseStatus      int               `json:"response_status"`
	ResponseBodyPreview string            `json:"response_body_preview"`
	DurationMS          int               `json:"duration_ms"`
	Attempt             int               `json:"attempt"`
	Status              string            `json:"status"`
	Error               string            `json:"error,omitempty"`
	ReplayedFromID      string            `json:"replayed_from_id,omitempty"`
	CreatedAt           time.Time         `json:"created_at"`
}

// CreateEndpointInput defines parameters for creating an outbound webhook endpoint.
type CreateEndpointInput struct {
	OrgID       string   `json:"org_id"`
	SpaceID     string   `json:"space_id,omitempty"`
	Name        string   `json:"name,omitempty"`
	URL         string   `json:"url"`
	Events      []string `json:"events"`
	Description string   `json:"description,omitempty"`
	Enabled     *bool    `json:"enabled,omitempty"`
}

// UpdateEndpointInput defines mutable fields for patching an outbound webhook endpoint.
type UpdateEndpointInput struct {
	Name        *string   `json:"name,omitempty"`
	URL         *string   `json:"url,omitempty"`
	Events      *[]string `json:"events,omitempty"`
	Description *string   `json:"description,omitempty"`
	Enabled     *bool     `json:"enabled,omitempty"`
}

// ListDeliveriesFilter filters delivery audit records.
type ListDeliveriesFilter struct {
	OrgID      string
	EndpointID string
	Direction  string
	Status     string
	Limit      int
}

// RecordDeliveryInput records an inbound/outbound delivery snapshot without performing HTTP IO.
type RecordDeliveryInput struct {
	OrgID               string
	EndpointID          string
	Direction           string
	SourceKind          string
	SourceID            string
	EventType           string
	TargetURL           string
	RequestHeaders      map[string]string
	RequestBodyPreview  string
	ResponseStatus      int
	ResponseBodyPreview string
	DurationMS          int
	Attempt             int
	Status              string
	Error               string
	ReplayedFromID      string
}

// ComputeHMAC computes `v1=<hex>` HMAC-SHA256 over `<timestamp>.<body>`.
func ComputeHMAC(secret, timestamp string, body []byte) string {
	return crypto.SignWebhookHMAC(secret, timestamp, body, "v1=")
}

// ValidateURL checks that raw is a well-formed http(s) URL permitted by the service SSRF policy.
func (s *Service) ValidateURL(raw string) (string, error) {
	uStr := strings.TrimSpace(raw)
	u, err := s.policy.ValidateURL(uStr)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return "", fmt.Errorf("%w: %w", ErrSSRFBlocked, err)
		}
		return "", fmt.Errorf("%w: webhook url must be a valid http(s) URL: %v", ErrInvalidInput, err)
	}
	if !s.policy.AllowPrivateLocal && !s.policy.AllowPrivateLAN {
		host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(u.Hostname()), "."))
		if strings.HasSuffix(host, ".internal") {
			return "", fmt.Errorf("%w: %w: internal hostname %q is blocked", ErrSSRFBlocked, netsec.ErrSSRFBlocked, host)
		}
	}
	return uStr, nil
}

func generateWebhookSecret() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return webhookSecretPrefix + hex.EncodeToString(buf), nil
}

func (s *Service) encryptWebhookSecret(endpointID, secret string) (string, error) {
	if strings.TrimSpace(secret) == "" {
		return "", nil
	}
	if s.vault == nil {
		return "", ErrVaultRequired
	}
	return s.vault.EncryptSecret([]byte(secret), crypto.RowAAD("webhook_endpoints", endpointID, "signing_secret_enc"))
}

func (s *Service) decryptWebhookSecret(endpointID, stored string) (string, error) {
	stored = strings.TrimSpace(stored)
	if stored == "" {
		return "", nil
	}
	if s.vault == nil {
		return "", ErrVaultRequired
	}
	plain, err := s.vault.DecryptSecret(stored, crypto.RowAAD("webhook_endpoints", endpointID, "signing_secret_enc"))
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

func normalizeWebhookEvents(events []string) []string {
	seen := make(map[string]bool, len(events))
	out := make([]string, 0, len(events))
	for _, ev := range events {
		clean := strings.TrimSpace(ev)
		if clean == "" || seen[clean] {
			continue
		}
		seen[clean] = true
		out = append(out, clean)
	}
	if len(out) == 0 {
		out = []string{"*"}
	}
	return out
}

func truncatePreview(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	return s[:maxBytes] + "...(truncated)"
}

// CreateEndpoint creates an outbound event subscription webhook endpoint with a Vault-encrypted signing secret.
func (s *Service) CreateEndpoint(ctx context.Context, in CreateEndpointInput) (*CreatedWebhookEndpoint, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	targetURL, err := s.ValidateURL(in.URL)
	if err != nil {
		return nil, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		if u, uErr := url.Parse(targetURL); uErr == nil && u.Host != "" {
			name = u.Host
		} else {
			name = "Webhook Endpoint"
		}
	}
	events := normalizeWebhookEvents(in.Events)
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	spaceArg, err := nullableUUID(in.SpaceID)
	if err != nil {
		return nil, fmt.Errorf("%w: space_id: %v", ErrInvalidInput, err)
	}

	epID := uuid.NewString()
	secretPlain, err := generateWebhookSecret()
	if err != nil {
		return nil, fmt.Errorf("webhooks: generate signing secret: %w", err)
	}
	secretEnc, err := s.encryptWebhookSecret(epID, secretPlain)
	if err != nil {
		return nil, fmt.Errorf("webhooks: encrypt signing secret: %w", err)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO webhook_endpoints (
			id, org_id, space_id, name, url, events, signing_secret_enc, description, enabled
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9
		)
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), name, url, events,
			(signing_secret_enc <> ''), description, enabled, created_at, updated_at
	`, epID, orgID, spaceArg, name, targetURL, events, secretEnc, strings.TrimSpace(in.Description), enabled)

	ep, err := scanWebhookEndpoint(row)
	if err != nil {
		return nil, mapPGError(err, "webhook_endpoint")
	}
	return &CreatedWebhookEndpoint{
		WebhookEndpoint: *ep,
		SigningSecret:   secretPlain,
	}, nil
}

// ListEndpoints lists all configured outbound webhook endpoints for orgID.
func (s *Service) ListEndpoints(ctx context.Context, orgID string) ([]WebhookEndpoint, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), name, url, events,
			(signing_secret_enc <> ''), description, enabled, created_at, updated_at
		FROM webhook_endpoints
		WHERE org_id = $1::uuid
		ORDER BY updated_at DESC, created_at DESC
		LIMIT 200
	`, orgID)
	if err != nil {
		return nil, fmt.Errorf("webhooks: list endpoints: %w", err)
	}
	defer rows.Close()

	items := make([]WebhookEndpoint, 0)
	for rows.Next() {
		ep, err := scanWebhookEndpoint(rows)
		if err != nil {
			return nil, fmt.Errorf("webhooks: scan endpoint: %w", err)
		}
		items = append(items, *ep)
	}
	return items, rows.Err()
}

// UpdateEndpoint patches mutable fields on an outbound webhook endpoint.
func (s *Service) UpdateEndpoint(ctx context.Context, orgID, endpointID string, in UpdateEndpointInput) (*WebhookEndpoint, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	endpointID = strings.TrimSpace(endpointID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	if _, err := uuid.Parse(endpointID); err != nil {
		return nil, fmt.Errorf("%w: valid endpoint_id is required", ErrInvalidInput)
	}

	cur, err := scanWebhookEndpoint(s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), name, url, events,
			(signing_secret_enc <> ''), description, enabled, created_at, updated_at
		FROM webhook_endpoints
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, endpointID, orgID))
	if err != nil {
		return nil, mapPGError(err, "webhook_endpoint")
	}

	name := cur.Name
	if in.Name != nil && strings.TrimSpace(*in.Name) != "" {
		name = strings.TrimSpace(*in.Name)
	}
	targetURL := cur.URL
	if in.URL != nil {
		targetURL, err = s.ValidateURL(*in.URL)
		if err != nil {
			return nil, err
		}
	}
	events := cur.Events
	if in.Events != nil {
		events = normalizeWebhookEvents(*in.Events)
	}
	desc := cur.Description
	if in.Description != nil {
		desc = strings.TrimSpace(*in.Description)
	}
	enabled := cur.Enabled
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	updated, err := scanWebhookEndpoint(s.pool.QueryRow(ctx, `
		UPDATE webhook_endpoints
		SET name = $3, url = $4, events = $5, description = $6, enabled = $7, updated_at = now()
		WHERE id = $1::uuid AND org_id = $2::uuid
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), name, url, events,
			(signing_secret_enc <> ''), description, enabled, created_at, updated_at
	`, endpointID, orgID, name, targetURL, events, desc, enabled))
	if err != nil {
		return nil, mapPGError(err, "webhook_endpoint")
	}
	return updated, nil
}

// DeleteEndpoint removes an outbound webhook endpoint owned by orgID.
func (s *Service) DeleteEndpoint(ctx context.Context, orgID, endpointID string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM webhook_endpoints WHERE id = $1::uuid AND org_id = $2::uuid`,
		strings.TrimSpace(endpointID), strings.TrimSpace(orgID))
	if err != nil {
		return fmt.Errorf("webhooks: delete endpoint: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// RotateEndpointSecret issues a new signing secret for endpointID and returns it once.
func (s *Service) RotateEndpointSecret(ctx context.Context, orgID, endpointID string) (*CreatedWebhookEndpoint, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	endpointID = strings.TrimSpace(endpointID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	if _, err := uuid.Parse(endpointID); err != nil {
		return nil, fmt.Errorf("%w: valid endpoint_id is required", ErrInvalidInput)
	}

	secretPlain, err := generateWebhookSecret()
	if err != nil {
		return nil, fmt.Errorf("webhooks: generate signing secret: %w", err)
	}
	secretEnc, err := s.encryptWebhookSecret(endpointID, secretPlain)
	if err != nil {
		return nil, fmt.Errorf("webhooks: encrypt signing secret: %w", err)
	}

	ep, err := scanWebhookEndpoint(s.pool.QueryRow(ctx, `
		UPDATE webhook_endpoints
		SET signing_secret_enc = $3, updated_at = now()
		WHERE id = $1::uuid AND org_id = $2::uuid
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), name, url, events,
			(signing_secret_enc <> ''), description, enabled, created_at, updated_at
	`, endpointID, orgID, secretEnc))
	if err != nil {
		return nil, mapPGError(err, "webhook_endpoint")
	}
	return &CreatedWebhookEndpoint{
		WebhookEndpoint: *ep,
		SigningSecret:   secretPlain,
	}, nil
}

// TestEndpoint dispatches a signed `fdbase.webhook.ping` test event and records the delivery.
func (s *Service) TestEndpoint(ctx context.Context, orgID, endpointID string, customPayload map[string]any) (*WebhookDelivery, error) {
	if customPayload == nil {
		customPayload = map[string]any{
			"event":   "fdbase.webhook.ping",
			"sent_at": time.Now().UTC().Format(time.RFC3339),
			"message": "FDBase Developer Portal webhook connectivity test",
		}
	}
	body, err := json.Marshal(customPayload)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal payload: %v", ErrInvalidInput, err)
	}
	return s.DeliverToEndpoint(ctx, orgID, endpointID, "fdbase.webhook.ping", "developer_portal_test", endpointID, body, "")
}

// DeliverToEndpoint sends a signed POST request to endpointID via the SSRF-hardened HTTP client
// and persists the WebhookDelivery audit record.
func (s *Service) DeliverToEndpoint(
	ctx context.Context,
	orgID, endpointID, eventType, sourceKind, sourceID string,
	payload []byte,
	replayedFromID string,
) (*WebhookDelivery, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	endpointID = strings.TrimSpace(endpointID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	if _, err := uuid.Parse(endpointID); err != nil {
		return nil, fmt.Errorf("%w: valid endpoint_id is required", ErrInvalidInput)
	}

	var targetURL, secretEnc string
	if err := s.pool.QueryRow(ctx, `
		SELECT url, signing_secret_enc
		FROM webhook_endpoints
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, endpointID, orgID).Scan(&targetURL, &secretEnc); err != nil {
		return nil, mapPGError(err, "webhook_endpoint")
	}

	var secret string
	if strings.TrimSpace(secretEnc) != "" {
		var decErr error
		secret, decErr = s.decryptWebhookSecret(endpointID, secretEnc)
		if decErr != nil {
			del, _ := s.RecordDelivery(ctx, RecordDeliveryInput{
				OrgID:              orgID,
				EndpointID:         endpointID,
				Direction:          "outbound",
				SourceKind:         sourceKind,
				SourceID:           sourceID,
				EventType:          eventType,
				TargetURL:          targetURL,
				RequestHeaders:     map[string]string{},
				RequestBodyPreview: truncatePreview(string(payload), maxWebhookPreviewBytes),
				Attempt:            1,
				Status:             "failed",
				Error:              fmt.Sprintf("decrypt webhook signing secret: %v", decErr),
				ReplayedFromID:     replayedFromID,
			})
			return del, fmt.Errorf("webhooks: decrypt signing secret: %w", decErr)
		}
	}
	deliveryID := uuid.NewString()
	ts := strconv.FormatInt(time.Now().UTC().Unix(), 10)
	sig := ""
	if secret != "" {
		sig = ComputeHMAC(secret, ts, payload)
	}

	headers := map[string]string{
		"Content-Type":         "application/json",
		"User-Agent":           "FDBase-Webhooks/1.0",
		"X-FDBase-Event":       eventType,
		"X-FDBase-Delivery-Id": deliveryID,
		"X-FDBase-Timestamp":   ts,
	}
	if sig != "" {
		headers["X-FDBase-Signature"] = sig
	}

	return s.dispatchAndRecord(ctx, RecordDeliveryInput{
		OrgID:              orgID,
		EndpointID:         endpointID,
		Direction:          "outbound",
		SourceKind:         sourceKind,
		SourceID:           sourceID,
		EventType:          eventType,
		TargetURL:          targetURL,
		RequestHeaders:     headers,
		RequestBodyPreview: truncatePreview(string(payload), maxWebhookPreviewBytes),
		Attempt:            1,
		ReplayedFromID:     replayedFromID,
	}, payload)
}

func (s *Service) dispatchAndRecord(ctx context.Context, rec RecordDeliveryInput, payload []byte) (*WebhookDelivery, error) {
	start := time.Now()

	if pauseErr := s.checkOutboundPaused(ctx); pauseErr != nil {
		rec.DurationMS = int(time.Since(start).Milliseconds())
		rec.Status = "failed"
		rec.Error = pauseErr.Error()
		if s.pool != nil {
			del, _ := s.RecordDelivery(ctx, rec)
			return del, pauseErr
		}
		return nil, pauseErr
	}

	if _, err := s.ValidateURL(rec.TargetURL); err != nil {
		rec.DurationMS = int(time.Since(start).Milliseconds())
		rec.Status = "failed"
		rec.Error = err.Error()
		return s.RecordDelivery(ctx, rec)
	}

	reqCtx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, rec.TargetURL, bytes.NewReader(payload))
	if err != nil {
		rec.DurationMS = int(time.Since(start).Milliseconds())
		rec.Status = "failed"
		rec.Error = err.Error()
		return s.RecordDelivery(ctx, rec)
	}
	for k, v := range rec.RequestHeaders {
		req.Header.Set(k, v)
	}

	resp, doErr := s.httpClient.Do(req)
	rec.DurationMS = int(time.Since(start).Milliseconds())
	if doErr != nil {
		rec.Status = "failed"
		rec.Error = doErr.Error()
		return s.RecordDelivery(ctx, rec)
	}
	defer resp.Body.Close()

	respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, maxWebhookPreviewBytes+256))
	rec.ResponseStatus = resp.StatusCode
	rec.ResponseBodyPreview = truncatePreview(string(respBytes), maxWebhookPreviewBytes)
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		rec.Status = "succeeded"
	} else {
		rec.Status = "failed"
		rec.Error = fmt.Sprintf("HTTP %d", resp.StatusCode)
	}
	return s.RecordDelivery(ctx, rec)
}

// RecordDelivery persists a webhook delivery snapshot in `webhook_deliveries`.
func (s *Service) RecordDelivery(ctx context.Context, in RecordDeliveryInput) (*WebhookDelivery, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	direction := strings.TrimSpace(in.Direction)
	if direction != "inbound" {
		direction = "outbound"
	}
	status := strings.TrimSpace(in.Status)
	if status != "pending" && status != "succeeded" && status != "failed" {
		status = "failed"
	}
	attempt := in.Attempt
	if attempt <= 0 {
		attempt = 1
	}
	hdrs := in.RequestHeaders
	if hdrs == nil {
		hdrs = map[string]string{}
	}
	hdrsJSON, _ := json.Marshal(hdrs)
	epArg, _ := nullableUUID(in.EndpointID)
	replayArg, _ := nullableUUID(in.ReplayedFromID)

	row := s.pool.QueryRow(ctx, `
		INSERT INTO webhook_deliveries (
			org_id, endpoint_id, direction, source_kind, source_id, event_type,
			target_url, request_headers_json, request_body_preview,
			response_status, response_body_preview, duration_ms, attempt,
			status, error, replayed_from_id
		) VALUES (
			$1::uuid, $2::uuid, $3, $4, $5, $6,
			$7, $8::jsonb, $9,
			$10, $11, $12, $13,
			$14, $15, $16::uuid
		)
		RETURNING id::text, org_id::text, COALESCE(endpoint_id::text, ''), direction, source_kind,
			source_id, event_type, target_url, request_headers_json, request_body_preview,
			response_status, response_body_preview, duration_ms, attempt,
			status, error, COALESCE(replayed_from_id::text, ''), created_at
	`, orgID, epArg, direction, strings.TrimSpace(in.SourceKind), strings.TrimSpace(in.SourceID),
		strings.TrimSpace(in.EventType), strings.TrimSpace(in.TargetURL), string(hdrsJSON),
		truncatePreview(in.RequestBodyPreview, maxWebhookPreviewBytes),
		in.ResponseStatus, truncatePreview(in.ResponseBodyPreview, maxWebhookPreviewBytes),
		in.DurationMS, attempt, status, strings.TrimSpace(in.Error), replayArg)

	del, err := scanWebhookDelivery(row)
	if err != nil {
		return nil, mapPGError(err, "webhook_delivery")
	}
	return del, nil
}

// ListDeliveries returns recent webhook deliveries matching filter.
func (s *Service) ListDeliveries(ctx context.Context, filter ListDeliveriesFilter) ([]WebhookDelivery, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(filter.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	limit := clampLimit(filter.Limit, 50, 200)
	conds := []string{"org_id = $1::uuid"}
	args := []any{orgID}
	if epID := strings.TrimSpace(filter.EndpointID); epID != "" {
		if _, err := uuid.Parse(epID); err != nil {
			return nil, fmt.Errorf("%w: invalid endpoint_id", ErrInvalidInput)
		}
		args = append(args, epID)
		conds = append(conds, fmt.Sprintf("endpoint_id = $%d::uuid", len(args)))
	}
	if dir := strings.TrimSpace(filter.Direction); dir != "" {
		args = append(args, dir)
		conds = append(conds, fmt.Sprintf("direction = $%d", len(args)))
	}
	if st := strings.TrimSpace(filter.Status); st != "" {
		args = append(args, st)
		conds = append(conds, fmt.Sprintf("status = $%d", len(args)))
	}
	args = append(args, limit)

	q := fmt.Sprintf(`
		SELECT id::text, org_id::text, COALESCE(endpoint_id::text, ''), direction, source_kind,
			source_id, event_type, target_url, request_headers_json, request_body_preview,
			response_status, response_body_preview, duration_ms, attempt,
			status, error, COALESCE(replayed_from_id::text, ''), created_at
		FROM webhook_deliveries
		WHERE %s
		ORDER BY created_at DESC
		LIMIT $%d
	`, strings.Join(conds, " AND "), len(args))

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("webhooks: list deliveries: %w", err)
	}
	defer rows.Close()

	out := make([]WebhookDelivery, 0)
	for rows.Next() {
		d, err := scanWebhookDelivery(rows)
		if err != nil {
			return nil, fmt.Errorf("webhooks: scan delivery: %w", err)
		}
		out = append(out, *d)
	}
	return out, rows.Err()
}

// ReplayDelivery re-sends a prior outbound webhook delivery with a fresh signature and timestamp.
func (s *Service) ReplayDelivery(ctx context.Context, orgID, deliveryID string) (*WebhookDelivery, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	deliveryID = strings.TrimSpace(deliveryID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	if _, err := uuid.Parse(deliveryID); err != nil {
		return nil, fmt.Errorf("%w: valid delivery_id is required", ErrInvalidInput)
	}

	orig, err := scanWebhookDelivery(s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(endpoint_id::text, ''), direction, source_kind,
			source_id, event_type, target_url, request_headers_json, request_body_preview,
			response_status, response_body_preview, duration_ms, attempt,
			status, error, COALESCE(replayed_from_id::text, ''), created_at
		FROM webhook_deliveries
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, deliveryID, orgID))
	if err != nil {
		return nil, mapPGError(err, "webhook_delivery")
	}
	if orig.Direction != "outbound" {
		return nil, fmt.Errorf("%w: only outbound deliveries can be replayed via HTTP", ErrInvalidInput)
	}

	payload := []byte(orig.RequestBodyPreview)
	if orig.EndpointID != "" {
		return s.DeliverToEndpoint(ctx, orgID, orig.EndpointID, orig.EventType, "replay", orig.SourceID, payload, orig.ID)
	}
	if strings.TrimSpace(orig.TargetURL) == "" {
		return nil, fmt.Errorf("%w: delivery has no target_url to replay", ErrInvalidInput)
	}

	headers := map[string]string{
		"Content-Type":           "application/json",
		"User-Agent":             "FDBase-Webhooks/1.0",
		"X-FDBase-Event":         orig.EventType,
		"X-FDBase-Delivery-Id":   uuid.NewString(),
		"X-FDBase-Replayed-From": orig.ID,
	}
	return s.dispatchAndRecord(ctx, RecordDeliveryInput{
		OrgID:              orgID,
		Direction:          "outbound",
		SourceKind:         "replay",
		SourceID:           orig.SourceID,
		EventType:          orig.EventType,
		TargetURL:          orig.TargetURL,
		RequestHeaders:     headers,
		RequestBodyPreview: orig.RequestBodyPreview,
		Attempt:            orig.Attempt + 1,
		ReplayedFromID:     orig.ID,
	}, payload)
}

// --- internal DB helpers ---

type rowScanner interface {
	Scan(dest ...any) error
}

func scanWebhookEndpoint(r rowScanner) (*WebhookEndpoint, error) {
	var ep WebhookEndpoint
	if err := r.Scan(
		&ep.ID, &ep.OrgID, &ep.SpaceID, &ep.Name, &ep.URL, &ep.Events,
		&ep.HasSigningSecret, &ep.Description, &ep.Enabled, &ep.CreatedAt, &ep.UpdatedAt,
	); err != nil {
		return nil, err
	}
	if ep.Events == nil {
		ep.Events = []string{}
	}
	return &ep, nil
}

func scanWebhookDelivery(r rowScanner) (*WebhookDelivery, error) {
	var (
		d       WebhookDelivery
		hdrsRaw []byte
	)
	if err := r.Scan(
		&d.ID, &d.OrgID, &d.EndpointID, &d.Direction, &d.SourceKind,
		&d.SourceID, &d.EventType, &d.TargetURL, &hdrsRaw, &d.RequestBodyPreview,
		&d.ResponseStatus, &d.ResponseBodyPreview, &d.DurationMS, &d.Attempt,
		&d.Status, &d.Error, &d.ReplayedFromID, &d.CreatedAt,
	); err != nil {
		return nil, err
	}
	d.RequestHeaders = map[string]string{}
	if len(hdrsRaw) > 0 {
		_ = json.Unmarshal(hdrsRaw, &d.RequestHeaders)
	}
	return &d, nil
}

func nullableUUID(raw string) (sql.NullString, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return sql.NullString{}, nil
	}
	if _, err := uuid.Parse(trimmed); err != nil {
		return sql.NullString{}, err
	}
	return sql.NullString{String: trimmed, Valid: true}, nil
}

func clampLimit(limit, def, max int) int {
	if limit <= 0 {
		return def
	}
	if limit > max {
		return max
	}
	return limit
}

func mapPGError(err error, entity string) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: %s", ErrNotFound, entity)
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s already exists (%s)", ErrConflict, entity, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: foreign key violation on %s (%s)", ErrInvalidInput, entity, pgErr.ConstraintName)
		case "23514":
			return fmt.Errorf("%w: constraint violation on %s (%s)", ErrInvalidInput, entity, pgErr.ConstraintName)
		}
	}
	return fmt.Errorf("webhooks: %s: %w", entity, err)
}
