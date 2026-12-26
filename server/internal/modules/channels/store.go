package channels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
)

// Channel kinds matching 0003_kernel_core.sql im_channels CHECK constraint.
const (
	KindOfficialBuiltin = "official_builtin"
	KindOfficialPlugin  = "official_plugin"
	KindExternalPlugin  = "external_plugin"
)

// Channel drivers matching 0003_kernel_core.sql im_channels CHECK constraint.
const (
	DriverFeishuLarkWS  = "feishu_larkws"
	DriverWeComOpenWS   = "wecom_openws"
	DriverWeComApp      = "wecom_app"
	DriverEmailIMAPSMTP = "email_imap_smtp"
	DriverEmailOAuth2   = "email_oauth2"
	DriverPlugin        = "plugin"
)

// Channel transports matching 0003_kernel_core.sql im_channels CHECK constraint.
const (
	TransportBuiltin   = "builtin"
	TransportReverseWS = "reverse_ws"
	TransportWebhook   = "webhook"
)

// Channel risk levels matching 0003_kernel_core.sql im_channels CHECK constraint.
const (
	RiskOfficialAPI      = "official_api"
	RiskUnofficialBridge = "unofficial_bridge"
)

var (
	ErrNotFound        = errors.New("channels: channel not found")
	ErrConflict        = errors.New("channels: channel slug already exists")
	ErrInvalidInput    = errors.New("channels: invalid input")
	ErrRiskAckRequired = errors.New("channels: explicit risk_ack=true is required for unofficial_bridge channels")
	ErrVaultRequired   = errors.New("channels: crypto vault is required to store encrypted channel secrets")
)

var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)

// Channel is the safe external view of an im_channels row.
// Encrypted ciphertexts and plaintext credentials/secrets are never exposed in JSON.
type Channel struct {
	ID                  string          `json:"id"`
	OrgID               string          `json:"org_id"`
	Kind                string          `json:"kind"`
	Driver              string          `json:"driver"`
	Transport           string          `json:"transport"`
	Slug                string          `json:"slug"`
	Name                string          `json:"name"`
	PluginEndpointURL   string          `json:"plugin_endpoint_url"`
	ManifestJSON        json.RawMessage `json:"manifest_json"`
	HasCredentials      bool            `json:"has_credentials"`
	CredentialsMasked   string          `json:"credentials_masked"`
	HasWebhookSecret    bool            `json:"has_webhook_secret"`
	WebhookSecretMasked string          `json:"webhook_secret_masked"`
	RiskLevel           string          `json:"risk_level"`
	Enabled             bool               `json:"enabled"`
	RiskAckAt           *time.Time         `json:"risk_ack_at,omitempty"`
	Connected           bool               `json:"connected,omitempty"`
	LastCheck           *ChannelTestResult `json:"last_check,omitempty"`
	CreatedAt           time.Time          `json:"created_at"`
	UpdatedAt           time.Time          `json:"updated_at"`
}

// ChannelSecrets holds decrypted channel credentials and webhook secret for control-plane-only use.
type ChannelSecrets struct {
	Channel        Channel         `json:"channel"`
	Credentials    map[string]any  `json:"-"`
	CredentialsRaw json.RawMessage `json:"-"`
	WebhookSecret  string          `json:"-"`
}

// CreateChannelInput defines parameters for registering a builtin or plugin channel.
type CreateChannelInput struct {
	OrgID             string          `json:"org_id"`
	Kind              string          `json:"kind"`
	Driver            string          `json:"driver"`
	Transport         string          `json:"transport"`
	Slug              string          `json:"slug"`
	Name              string          `json:"name"`
	PluginEndpointURL string          `json:"plugin_endpoint_url,omitempty"`
	ManifestJSON      json.RawMessage `json:"manifest_json,omitempty"`
	Credentials       map[string]any  `json:"credentials,omitempty"`
	WebhookSecret     string          `json:"webhook_secret,omitempty"`
	RiskLevel         string          `json:"risk_level,omitempty"`
	RiskAck           bool            `json:"risk_ack,omitempty"`
	Enabled           bool            `json:"enabled,omitempty"`
}

// UpdateChannelInput defines partial update fields for an existing channel.
type UpdateChannelInput struct {
	OrgID             string           `json:"org_id"`
	ID                string           `json:"id"`
	Name              *string          `json:"name,omitempty"`
	PluginEndpointURL *string          `json:"plugin_endpoint_url,omitempty"`
	ManifestJSON      *json.RawMessage `json:"manifest_json,omitempty"`
	Credentials       map[string]any   `json:"credentials,omitempty"`
	ClearCredentials  bool             `json:"clear_credentials,omitempty"`
	WebhookSecret     *string          `json:"webhook_secret,omitempty"`
	RiskLevel         *string          `json:"risk_level,omitempty"`
	RiskAck           *bool            `json:"risk_ack,omitempty"`
	Enabled           *bool            `json:"enabled,omitempty"`
}

// Store manages PostgreSQL 17 persistence for im_channels with Vault AES-256-GCM + row-level AAD encryption.
type Store struct {
	pool  *pgxpool.Pool
	vault *platformcrypto.Vault

	checkMu    sync.RWMutex
	lastChecks map[string]ChannelTestResult
}

// RecordLastCheck caches the latest diagnostic self-check result for channelID in memory.
func (s *Store) RecordLastCheck(channelID string, res ChannelTestResult) {
	if s == nil || strings.TrimSpace(channelID) == "" {
		return
	}
	s.checkMu.Lock()
	if s.lastChecks == nil {
		s.lastChecks = make(map[string]ChannelTestResult)
	}
	s.lastChecks[channelID] = res
	s.checkMu.Unlock()
}

// LastCheck returns the most recent cached diagnostic result for channelID, if available.
func (s *Store) LastCheck(channelID string) *ChannelTestResult {
	if s == nil || strings.TrimSpace(channelID) == "" {
		return nil
	}
	s.checkMu.RLock()
	res, ok := s.lastChecks[channelID]
	s.checkMu.RUnlock()
	if !ok {
		return nil
	}
	cp := res
	return &cp
}

// NewStore creates a channel Store backed by PostgreSQL and a Vault for secret encryption.
func NewStore(pool *pgxpool.Pool, vault *platformcrypto.Vault) *Store {
	return &Store{
		pool:  pool,
		vault: vault,
	}
}

// IsValidKind checks whether kind matches im_channels CHECK constraint.
func IsValidKind(kind string) bool {
	switch kind {
	case KindOfficialBuiltin, KindOfficialPlugin, KindExternalPlugin:
		return true
	default:
		return false
	}
}

// IsValidDriver checks whether driver matches im_channels CHECK constraint.
func IsValidDriver(driver string) bool {
	switch driver {
	case DriverFeishuLarkWS, DriverWeComOpenWS, DriverWeComApp, DriverEmailIMAPSMTP, DriverEmailOAuth2, DriverPlugin:
		return true
	default:
		return false
	}
}

// IsValidTransport checks whether transport matches im_channels CHECK constraint.
func IsValidTransport(transport string) bool {
	switch transport {
	case TransportBuiltin, TransportReverseWS, TransportWebhook:
		return true
	default:
		return false
	}
}

// IsValidRiskLevel checks whether riskLevel matches im_channels CHECK constraint.
func IsValidRiskLevel(riskLevel string) bool {
	return riskLevel == RiskOfficialAPI || riskLevel == RiskUnofficialBridge
}

// Create validates input, enforces mandatory risk_ack for unofficial_bridge, encrypts
// credentials_enc and webhook_secret_enc with row-level AAD, and persists the im_channels row.
func (s *Store) Create(ctx context.Context, in CreateChannelInput) (Channel, error) {

	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return Channel{}, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, in.OrgID)
	}
	kind := strings.TrimSpace(in.Kind)
	if !IsValidKind(kind) {
		return Channel{}, fmt.Errorf("%w: unsupported kind %q", ErrInvalidInput, in.Kind)
	}
	driver := strings.TrimSpace(in.Driver)
	if !IsValidDriver(driver) {
		return Channel{}, fmt.Errorf("%w: unsupported driver %q", ErrInvalidInput, in.Driver)
	}
	transport := strings.TrimSpace(in.Transport)
	if !IsValidTransport(transport) {
		return Channel{}, fmt.Errorf("%w: unsupported transport %q", ErrInvalidInput, in.Transport)
	}
	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if !slugPattern.MatchString(slug) {
		return Channel{}, fmt.Errorf("%w: invalid channel slug %q", ErrInvalidInput, in.Slug)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}

	riskLevel := strings.TrimSpace(in.RiskLevel)
	if riskLevel == "" {
		riskLevel = RiskOfficialAPI
	}
	if !IsValidRiskLevel(riskLevel) {
		return Channel{}, fmt.Errorf("%w: unsupported risk_level %q", ErrInvalidInput, in.RiskLevel)
	}

	// Hard compliance guard: unofficial_bridge channels MUST have explicit risk_ack=true.
	var riskAckAt *time.Time
	if riskLevel == RiskUnofficialBridge {
		if !in.RiskAck {
			return Channel{}, ErrRiskAckRequired
		}
		now := time.Now().UTC()
		riskAckAt = &now
	} else if in.RiskAck {
		now := time.Now().UTC()
		riskAckAt = &now
	}

	manifestJSON, err := normalizeManifestJSON(in.ManifestJSON)
	if err != nil {
		return Channel{}, err
	}

	// Pre-generate row UUID so row-level AAD cryptographically binds ciphertext to this exact row.
	id := uuid.NewString()

	var credEnc *string
	if len(in.Credentials) > 0 {
		if s.vault == nil {
			return Channel{}, ErrVaultRequired
		}
		plain, err := json.Marshal(in.Credentials)
		if err != nil {
			return Channel{}, fmt.Errorf("%w: marshal credentials: %v", ErrInvalidInput, err)
		}
		enc, err := s.vault.EncryptSecret(plain, platformcrypto.RowAAD("im_channels", id, "credentials_enc"))
		if err != nil {
			return Channel{}, fmt.Errorf("channels: encrypt credentials_enc: %w", err)
		}
		credEnc = &enc
	}

	var webhookSecretEnc *string
	if trimmedSecret := strings.TrimSpace(in.WebhookSecret); trimmedSecret != "" {
		if s.vault == nil {
			return Channel{}, ErrVaultRequired
		}
		enc, err := s.vault.EncryptSecret([]byte(trimmedSecret), platformcrypto.RowAAD("im_channels", id, "webhook_secret_enc"))
		if err != nil {
			return Channel{}, fmt.Errorf("channels: encrypt webhook_secret_enc: %w", err)
		}
		webhookSecretEnc = &enc
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO im_channels (
			id, org_id, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at
		) VALUES (
			$1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8,
			$9::jsonb, $10, $11, $12, $13, $14
		)
		RETURNING
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
	`, id, orgID, kind, driver, transport, slug, name, strings.TrimSpace(in.PluginEndpointURL),
		string(manifestJSON), credEnc, webhookSecretEnc, riskLevel, in.Enabled, riskAckAt)

	ch, _, _, err := s.scanChannelRow(row, false)
	if err != nil {
		return Channel{}, mapPGError(err)
	}
	return ch, nil
}

// Get retrieves a single masked Channel by orgID and id.
func (s *Store) Get(ctx context.Context, orgID, id string) (Channel, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return Channel{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return Channel{}, fmt.Errorf("%w: invalid channel id", ErrInvalidInput)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
		FROM im_channels
		WHERE org_id = $1::uuid AND id = $2::uuid
	`, strings.TrimSpace(orgID), strings.TrimSpace(id))

	ch, _, _, err := s.scanChannelRow(row, false)
	if err != nil {
		return Channel{}, mapPGError(err)
	}
	return ch, nil
}

// GetBySlug retrieves a single masked Channel by orgID and slug.
func (s *Store) GetBySlug(ctx context.Context, orgID, slug string) (Channel, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return Channel{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return Channel{}, fmt.Errorf("%w: slug is required", ErrInvalidInput)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
		FROM im_channels
		WHERE org_id = $1::uuid AND slug = $2
	`, strings.TrimSpace(orgID), slug)

	ch, _, _, err := s.scanChannelRow(row, false)
	if err != nil {
		return Channel{}, mapPGError(err)
	}
	return ch, nil
}

// GetSecrets decrypts and returns credentials and webhook secret for control-plane use only.
func (s *Store) GetSecrets(ctx context.Context, orgID, id string) (ChannelSecrets, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return ChannelSecrets{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return ChannelSecrets{}, fmt.Errorf("%w: invalid channel id", ErrInvalidInput)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
		FROM im_channels
		WHERE org_id = $1::uuid AND id = $2::uuid
	`, strings.TrimSpace(orgID), strings.TrimSpace(id))

	return s.scanChannelSecrets(row)
}

// GetSecretsBySlug looks up a channel by slug across the database (preferring enabled rows)
// and decrypts its credentials and webhook secret for Reverse WS / Mode B Webhook verification.
func (s *Store) GetSecretsBySlug(ctx context.Context, slug string) (ChannelSecrets, error) {
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return ChannelSecrets{}, fmt.Errorf("%w: slug is required", ErrInvalidInput)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
		FROM im_channels
		WHERE slug = $1
		ORDER BY enabled DESC, updated_at DESC
		LIMIT 1
	`, slug)

	return s.scanChannelSecrets(row)
}

// ListSecretsBySlug returns decrypted ChannelSecrets for all channels matching slug (optionally
// restricted to orgID when non-empty), ordered with enabled rows first so multi-tenant webhook
// and Reverse WS authenticators can cryptographically disambiguate identical slugs across orgs.
func (s *Store) ListSecretsBySlug(ctx context.Context, orgID, slug string) ([]ChannelSecrets, error) {
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return nil, fmt.Errorf("%w: slug is required", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
		FROM im_channels
		WHERE slug = $1 AND ($2 = '' OR org_id = $2::uuid)
		ORDER BY enabled DESC, updated_at DESC, created_at ASC
	`, slug, orgID)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]ChannelSecrets, 0, 2)
	var firstDecErr error
	for rows.Next() {
		sec, scanErr := s.scanChannelSecrets(rows)
		if scanErr != nil {
			if firstDecErr == nil {
				firstDecErr = scanErr
			}
			continue
		}
		out = append(out, sec)
	}
	if err := rows.Err(); err != nil {
		return nil, mapPGError(err)
	}
	if len(out) == 0 {
		if firstDecErr != nil {
			return nil, firstDecErr
		}
		return nil, ErrNotFound
	}
	return out, nil
}

// ListBySlugAnyOrg returns all masked channels matching slug across organizations (enabled first).
func (s *Store) ListBySlugAnyOrg(ctx context.Context, slug string) ([]Channel, error) {
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return nil, fmt.Errorf("%w: slug is required", ErrInvalidInput)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
		FROM im_channels
		WHERE slug = $1
		ORDER BY enabled DESC, updated_at DESC
	`, slug)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]Channel, 0, 2)
	for rows.Next() {
		ch, _, _, scanErr := s.scanChannelRow(rows, false)
		if scanErr != nil {
			return nil, mapPGError(scanErr)
		}
		out = append(out, ch)
	}
	if err := rows.Err(); err != nil {
		return nil, mapPGError(err)
	}
	return out, nil
}

// ClaimInboundDelivery atomically records deliveryID under im_channels.inbound_dedupe with
// inline pruning of expired keys, returning (true, nil) on first claim and (false, nil) on duplicate.
func (s *Store) ClaimInboundDelivery(ctx context.Context, channelID, deliveryID string, now time.Time, ttl time.Duration) (bool, error) {
	if s == nil || s.pool == nil {
		return true, nil
	}
	channelID = strings.TrimSpace(channelID)
	deliveryID = strings.TrimSpace(deliveryID)
	if channelID == "" || deliveryID == "" {
		return true, nil
	}
	if _, err := uuid.Parse(channelID); err != nil {
		return true, nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if ttl <= 0 {
		ttl = defaultIdempotencyTTL
	}
	nowMS := now.UTC().UnixMilli()
	expMS := now.UTC().Add(ttl).UnixMilli()

	tag, err := s.pool.Exec(ctx, `
		UPDATE im_channels
		SET inbound_dedupe = COALESCE((
		        SELECT jsonb_object_agg(k, v)
		        FROM jsonb_each(COALESCE(inbound_dedupe, '{}'::jsonb)) AS e(k, v)
		        WHERE k <> $2 AND (v #>> '{}')::bigint > $3
		    ), '{}'::jsonb) || jsonb_build_object($2::text, $4::bigint)
		WHERE id = $1::uuid
		  AND (
		      NOT (COALESCE(inbound_dedupe, '{}'::jsonb) ? $2)
		      OR COALESCE((inbound_dedupe->>$2)::bigint, 0) <= $3
		  )
	`, channelID, deliveryID, nowMS, expMS)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "42703" {
			// Graceful fallback if 0002_channels_inbound_dedupe.sql has not been applied yet.
			return true, nil
		}
		return false, mapPGError(err)
	}
	return tag.RowsAffected() > 0, nil
}

// ReleaseInboundDelivery removes deliveryID from im_channels.inbound_dedupe when processing fails
// transiently so upstream retries can re-deliver.
func (s *Store) ReleaseInboundDelivery(ctx context.Context, channelID, deliveryID string) error {
	if s == nil || s.pool == nil {
		return nil
	}
	channelID = strings.TrimSpace(channelID)
	deliveryID = strings.TrimSpace(deliveryID)
	if channelID == "" || deliveryID == "" {
		return nil
	}
	if _, err := uuid.Parse(channelID); err != nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE im_channels
		SET inbound_dedupe = COALESCE(inbound_dedupe, '{}'::jsonb) - $2::text
		WHERE id = $1::uuid
	`, channelID, deliveryID)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "42703" {
		return nil
	}
	return mapPGError(err)
}

// FindBySlugAnyOrg looks up a masked channel row by slug across organizations (preferring enabled rows)
// without decrypting stored secrets. Used to resolve org_id and channel_id UUIDs for inbound messages.
func (s *Store) FindBySlugAnyOrg(ctx context.Context, slug string) (Channel, error) {
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return Channel{}, fmt.Errorf("%w: slug is required", ErrInvalidInput)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
		FROM im_channels
		WHERE slug = $1
		ORDER BY enabled DESC, updated_at DESC
		LIMIT 1
	`, slug)

	ch, _, _, err := s.scanChannelRow(row, false)
	if err != nil {
		return Channel{}, mapPGError(err)
	}
	return ch, nil
}

// List returns all masked channels belonging to orgID ordered by created_at ASC.
func (s *Store) List(ctx context.Context, orgID string) ([]Channel, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
		FROM im_channels
		WHERE org_id = $1::uuid
		ORDER BY created_at ASC, slug ASC
	`, strings.TrimSpace(orgID))
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]Channel, 0)
	for rows.Next() {
		ch, _, _, err := s.scanChannelRow(rows, false)
		if err != nil {
			return nil, mapPGError(err)
		}
		ch.LastCheck = s.LastCheck(ch.ID)
		out = append(out, ch)
	}
	if err := rows.Err(); err != nil {
		return nil, mapPGError(err)
	}
	return out, nil
}

// ListEnabled returns all enabled masked channels for orgID (or across all orgs when orgID is empty).
func (s *Store) ListEnabled(ctx context.Context, orgID string) ([]Channel, error) {

	var (
		rows pgx.Rows
		err  error
	)
	orgID = strings.TrimSpace(orgID)
	if orgID == "" {
		rows, err = s.pool.Query(ctx, `
			SELECT
				id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
				manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
				created_at, updated_at
			FROM im_channels
			WHERE enabled = true
			ORDER BY created_at ASC, slug ASC
		`)
	} else {
		if _, parseErr := uuid.Parse(orgID); parseErr != nil {
			return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
		rows, err = s.pool.Query(ctx, `
			SELECT
				id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
				manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
				created_at, updated_at
			FROM im_channels
			WHERE org_id = $1::uuid AND enabled = true
			ORDER BY created_at ASC, slug ASC
		`, orgID)
	}
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]Channel, 0)
	for rows.Next() {
		ch, _, _, err := s.scanChannelRow(rows, false)
		if err != nil {
			return nil, mapPGError(err)
		}
		ch.LastCheck = s.LastCheck(ch.ID)
		out = append(out, ch)
	}
	if err := rows.Err(); err != nil {
		return nil, mapPGError(err)
	}
	return out, nil
}

// Update modifies an existing channel, re-encrypting secrets under row-level AAD if changed
// and enforcing ErrRiskAckRequired whenever risk_level is unofficial_bridge without prior or explicit ack.
func (s *Store) Update(ctx context.Context, in UpdateChannelInput) (Channel, error) {
	orgID := strings.TrimSpace(in.OrgID)
	id := strings.TrimSpace(in.ID)
	if _, err := uuid.Parse(orgID); err != nil {
		return Channel{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(id); err != nil {
		return Channel{}, fmt.Errorf("%w: invalid channel id", ErrInvalidInput)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Channel{}, fmt.Errorf("channels: begin update tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		curName        string
		curEndpoint    string
		curManifest    []byte
		curCredEnc     *string
		curSecretEnc   *string
		curRiskLevel   string
		curEnabled     bool
		curRiskAckAt   *time.Time
	)
	err = tx.QueryRow(ctx, `
		SELECT name, plugin_endpoint_url, manifest_json, credentials_enc, webhook_secret_enc,
		       risk_level, enabled, risk_ack_at
		FROM im_channels
		WHERE org_id = $1::uuid AND id = $2::uuid
		FOR UPDATE
	`, orgID, id).Scan(
		&curName, &curEndpoint, &curManifest, &curCredEnc, &curSecretEnc,
		&curRiskLevel, &curEnabled, &curRiskAckAt,
	)
	if err != nil {
		return Channel{}, mapPGError(err)
	}

	if in.Name != nil {
		trimmed := strings.TrimSpace(*in.Name)
		if trimmed == "" {
			return Channel{}, fmt.Errorf("%w: name cannot be empty", ErrInvalidInput)
		}
		curName = trimmed
	}
	if in.PluginEndpointURL != nil {
		curEndpoint = strings.TrimSpace(*in.PluginEndpointURL)
	}
	if in.ManifestJSON != nil {
		norm, err := normalizeManifestJSON(*in.ManifestJSON)
		if err != nil {
			return Channel{}, err
		}
		curManifest = norm
	}
	if in.RiskLevel != nil {
		rl := strings.TrimSpace(*in.RiskLevel)
		if !IsValidRiskLevel(rl) {
			return Channel{}, fmt.Errorf("%w: unsupported risk_level %q", ErrInvalidInput, rl)
		}
		curRiskLevel = rl
	}
	if in.RiskAck != nil && *in.RiskAck {
		now := time.Now().UTC()
		curRiskAckAt = &now
	}
	if curRiskLevel == RiskUnofficialBridge && curRiskAckAt == nil {
		return Channel{}, ErrRiskAckRequired
	}
	if in.Enabled != nil {
		curEnabled = *in.Enabled
	}

	if in.ClearCredentials {
		curCredEnc = nil
	} else if len(in.Credentials) > 0 {
		if s.vault == nil {
			return Channel{}, ErrVaultRequired
		}
		plain, err := json.Marshal(in.Credentials)
		if err != nil {
			return Channel{}, fmt.Errorf("%w: marshal credentials: %v", ErrInvalidInput, err)
		}
		enc, err := s.vault.EncryptSecret(plain, platformcrypto.RowAAD("im_channels", id, "credentials_enc"))
		if err != nil {
			return Channel{}, fmt.Errorf("channels: encrypt credentials_enc: %w", err)
		}
		curCredEnc = &enc
	}

	if in.WebhookSecret != nil {
		trimmed := strings.TrimSpace(*in.WebhookSecret)
		if trimmed == "" {
			curSecretEnc = nil
		} else {
			if s.vault == nil {
				return Channel{}, ErrVaultRequired
			}
			enc, err := s.vault.EncryptSecret([]byte(trimmed), platformcrypto.RowAAD("im_channels", id, "webhook_secret_enc"))
			if err != nil {
				return Channel{}, fmt.Errorf("channels: encrypt webhook_secret_enc: %w", err)
			}
			curSecretEnc = &enc
		}
	}

	row := tx.QueryRow(ctx, `
		UPDATE im_channels
		SET name = $3,
		    plugin_endpoint_url = $4,
		    manifest_json = $5::jsonb,
		    credentials_enc = $6,
		    webhook_secret_enc = $7,
		    risk_level = $8,
		    enabled = $9,
		    risk_ack_at = $10,
		    updated_at = now()
		WHERE org_id = $1::uuid AND id = $2::uuid
		RETURNING
			id::text, org_id::text, kind, driver, transport, slug, name, plugin_endpoint_url,
			manifest_json, credentials_enc, webhook_secret_enc, risk_level, enabled, risk_ack_at,
			created_at, updated_at
	`, orgID, id, curName, curEndpoint, string(curManifest), curCredEnc, curSecretEnc, curRiskLevel, curEnabled, curRiskAckAt)

	ch, _, _, err := s.scanChannelRow(row, false)
	if err != nil {
		return Channel{}, mapPGError(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return Channel{}, fmt.Errorf("channels: commit update tx: %w", err)
	}
	return ch, nil
}

// Delete removes a channel row by orgID and id.
func (s *Store) Delete(ctx context.Context, orgID, id string) error {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return fmt.Errorf("%w: invalid channel id", ErrInvalidInput)
	}

	tag, err := s.pool.Exec(ctx, `
		DELETE FROM im_channels
		WHERE org_id = $1::uuid AND id = $2::uuid
	`, strings.TrimSpace(orgID), strings.TrimSpace(id))
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func (s *Store) scanChannelRow(row rowScanner, decryptSecrets bool) (Channel, []byte, string, error) {
	var (
		ch           Channel
		manifestRaw  []byte
		credEnc      *string
		secretEnc    *string
	)
	err := row.Scan(
		&ch.ID, &ch.OrgID, &ch.Kind, &ch.Driver, &ch.Transport,
		&ch.Slug, &ch.Name, &ch.PluginEndpointURL,
		&manifestRaw, &credEnc, &secretEnc,
		&ch.RiskLevel, &ch.Enabled, &ch.RiskAckAt,
		&ch.CreatedAt, &ch.UpdatedAt,
	)
	if err != nil {
		return Channel{}, nil, "", err
	}
	if len(manifestRaw) == 0 {
		ch.ManifestJSON = json.RawMessage(`{}`)
	} else {
		ch.ManifestJSON = json.RawMessage(manifestRaw)
	}

	var credPlain []byte
	if credEnc != nil && strings.TrimSpace(*credEnc) != "" {
		ch.HasCredentials = true
		if s.vault != nil {
			plain, decErr := s.vault.DecryptSecret(*credEnc, platformcrypto.RowAAD("im_channels", ch.ID, "credentials_enc"))
			if decErr != nil {
				if decryptSecrets {
					return Channel{}, nil, "", fmt.Errorf("channels: decrypt credentials_enc: %w", decErr)
				}
				ch.CredentialsMasked = "encrypted"
			} else {
				ch.CredentialsMasked = maskCredentialsJSON(plain)
				if decryptSecrets {
					credPlain = plain
				}
			}
		} else {
			if decryptSecrets {
				return Channel{}, nil, "", ErrVaultRequired
			}
			ch.CredentialsMasked = "encrypted"
		}
	}

	var webhookPlain string
	if secretEnc != nil && strings.TrimSpace(*secretEnc) != "" {
		ch.HasWebhookSecret = true
		if s.vault != nil {
			plain, decErr := s.vault.DecryptSecret(*secretEnc, platformcrypto.RowAAD("im_channels", ch.ID, "webhook_secret_enc"))
			if decErr != nil {
				if decryptSecrets {
					return Channel{}, nil, "", fmt.Errorf("channels: decrypt webhook_secret_enc: %w", decErr)
				}
				ch.WebhookSecretMasked = "****"
			} else {
				sPlain := string(plain)
				ch.WebhookSecretMasked = MaskSecret(sPlain)
				if decryptSecrets {
					webhookPlain = sPlain
				}
			}
		} else {
			if decryptSecrets {
				return Channel{}, nil, "", ErrVaultRequired
			}
			ch.WebhookSecretMasked = "****"
		}
	}

	return ch, credPlain, webhookPlain, nil
}

func (s *Store) scanChannelSecrets(row rowScanner) (ChannelSecrets, error) {
	ch, credPlain, webhookPlain, err := s.scanChannelRow(row, true)
	if err != nil {
		return ChannelSecrets{}, mapPGError(err)
	}
	out := ChannelSecrets{
		Channel:       ch,
		WebhookSecret: webhookPlain,
	}
	if len(credPlain) > 0 {
		out.CredentialsRaw = json.RawMessage(credPlain)
		var m map[string]any
		if err := json.Unmarshal(credPlain, &m); err == nil {
			out.Credentials = m
		}
	}
	return out, nil
}

// MaskSecret returns a redacted display string (never revealing full secret material).
func MaskSecret(plain string) string {
	s := strings.TrimSpace(plain)
	if s == "" {
		return ""
	}
	if len(s) <= 4 {
		return "****"
	}
	if len(s) <= 8 {
		return "***" + s[len(s)-2:]
	}
	return "***" + s[len(s)-4:]
}

func maskCredentialsJSON(plain []byte) string {
	var m map[string]any
	if err := json.Unmarshal(plain, &m); err != nil || len(m) == 0 {
		return "configured"
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, k+"=***")
	}
	return strings.Join(parts, ", ")
}

func normalizeManifestJSON(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return json.RawMessage(`{}`), nil
	}
	if !json.Valid([]byte(trimmed)) {
		return nil, fmt.Errorf("%w: manifest_json must be valid JSON", ErrInvalidInput)
	}
	if trimmed[0] != '{' {
		return nil, fmt.Errorf("%w: manifest_json must be a JSON object", ErrInvalidInput)
	}
	return json.RawMessage(trimmed), nil
}

func mapPGError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s", ErrConflict, pgErr.ConstraintName)
		case "23503", "23514", "22P02":
			return fmt.Errorf("%w: %s", ErrInvalidInput, pgErr.Message)
		}
	}
	return err
}
