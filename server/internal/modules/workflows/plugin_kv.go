package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

const (
	// MaxPluginKVValueBytes caps a single workflow_plugin_kv value at 1 MiB.
	MaxPluginKVValueBytes = 1 << 20
	// DefaultPluginKVQuotaBytes caps total active bytes per (org, space, plugin_slug) at 16 MiB.
	DefaultPluginKVQuotaBytes = 16 << 20
	// MaxPluginKVKeyLength caps kv_key length.
	MaxPluginKVKeyLength = 512
	// MaxPluginKVTTL caps maximum TTL to 365 days.
	MaxPluginKVTTL = 365 * 24 * time.Hour

	oauthRefreshExpirySkew    = 60 * time.Second
	maxOAuthTokenResponseBody = 256 << 10 // 256 KiB
)

var (
	// ErrPluginKVTooLarge is returned when a single KV value exceeds MaxPluginKVValueBytes (1 MiB).
	ErrPluginKVTooLarge = errors.New("workflows: plugin kv value exceeds 1 MiB limit")
	// ErrPluginKVQuotaExceeded is returned when total plugin KV bytes exceed DefaultPluginKVQuotaBytes.
	ErrPluginKVQuotaExceeded = errors.New("workflows: plugin kv storage quota exceeded")
	// ErrOAuth2RefreshFailed is returned when upstream OAuth2 token refresh fails or lacks required fields.
	ErrOAuth2RefreshFailed = errors.New("workflows: oauth2 credential refresh failed")

	validPluginKVSlugRe = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}[a-z0-9]$|^[a-z]$`)
)

// PluginKVEntry represents a single space-isolated key/value entry in workflow_plugin_kv.
type PluginKVEntry struct {
	OrgID      string     `json:"org_id"`
	SpaceID    string     `json:"space_id,omitempty"`
	PluginSlug string     `json:"plugin_slug"`
	Key        string     `json:"key"`
	Value      []byte     `json:"value"`
	ExpiresAt  *time.Time `json:"expires_at,omitempty"`
	UpdatedAt  time.Time  `json:"updated_at"`
}

// OAuth2RefreshedToken carries ONLY the short-lived access token returned to out-of-process sidecars.
// Sidecars never receive client_secret or refresh_token.
type OAuth2RefreshedToken struct {
	CredentialID string    `json:"credential_id"`
	AccessToken  string    `json:"access_token"`
	TokenType    string    `json:"token_type"`
	ExpiresAt    time.Time `json:"expires_at"`
	Scope        string    `json:"scope,omitempty"`
}

func validatePluginKVScope(orgID, spaceID, pluginSlug, key string) (string, string, string, string, error) {
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	pluginSlug = strings.TrimSpace(pluginSlug)
	key = strings.TrimSpace(key)
	if _, err := uuid.Parse(orgID); err != nil {
		return "", "", "", "", fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return "", "", "", "", fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
		}
	}
	if !validPluginKVSlugRe.MatchString(pluginSlug) || strings.Contains(pluginSlug, "--") {
		return "", "", "", "", fmt.Errorf("%w: invalid plugin_slug %q", ErrInvalidInput, pluginSlug)
	}
	if key == "" || len(key) > MaxPluginKVKeyLength || strings.IndexByte(key, 0) >= 0 {
		return "", "", "", "", fmt.Errorf("%w: invalid kv key", ErrInvalidInput)
	}
	return orgID, spaceID, pluginSlug, key, nil
}

// PluginKVGet retrieves a non-expired value from workflow_plugin_kv strictly isolated by
// (org_id, space_id, plugin_slug, kv_key). Returns (nil, false, nil) when missing or expired.
func (s *Service) PluginKVGet(ctx context.Context, orgID, spaceID, pluginSlug, key string) (*PluginKVEntry, bool, error) {
	if s == nil || s.pool == nil {
		return nil, false, fmt.Errorf("%w: workflows service pool unavailable", ErrInvalidInput)
	}
	orgID, spaceID, pluginSlug, key, err := validatePluginKVScope(orgID, spaceID, pluginSlug, key)
	if err != nil {
		return nil, false, err
	}
	now := s.now().UTC()

	var (
		entry     PluginKVEntry
		expiresAt *time.Time
		row       pgx.Row
	)
	if spaceID == "" {
		row = s.pool.QueryRow(ctx, `
			SELECT org_id::text, COALESCE(space_id::text, ''), plugin_slug, kv_key, value_bytes, expires_at, updated_at
			FROM workflow_plugin_kv
			WHERE org_id = $1::uuid
			  AND space_id IS NULL
			  AND plugin_slug = $2
			  AND kv_key = $3
			  AND (expires_at IS NULL OR expires_at > $4)
		`, orgID, pluginSlug, key, now)
	} else {
		row = s.pool.QueryRow(ctx, `
			SELECT org_id::text, COALESCE(space_id::text, ''), plugin_slug, kv_key, value_bytes, expires_at, updated_at
			FROM workflow_plugin_kv
			WHERE org_id = $1::uuid
			  AND space_id = $2::uuid
			  AND plugin_slug = $3
			  AND kv_key = $4
			  AND (expires_at IS NULL OR expires_at > $5)
		`, orgID, spaceID, pluginSlug, key, now)
	}
	if err := row.Scan(
		&entry.OrgID, &entry.SpaceID, &entry.PluginSlug, &entry.Key,
		&entry.Value, &expiresAt, &entry.UpdatedAt,
	); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, false, nil
		}
		return nil, false, fmt.Errorf("workflows: get plugin kv: %w", err)
	}
	if expiresAt != nil {
		t := expiresAt.UTC()
		entry.ExpiresAt = &t
	}
	return &entry, true, nil
}

// PluginKVSet stores or replaces a space-isolated value in workflow_plugin_kv, enforcing the
// 1 MiB single-value cap, 16 MiB per-plugin scope quota, and optional TTL.
func (s *Service) PluginKVSet(
	ctx context.Context,
	orgID, spaceID, pluginSlug, key string,
	value []byte,
	ttl time.Duration,
) (*PluginKVEntry, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: workflows service pool unavailable", ErrInvalidInput)
	}
	orgID, spaceID, pluginSlug, key, err := validatePluginKVScope(orgID, spaceID, pluginSlug, key)
	if err != nil {
		return nil, err
	}
	if len(value) > MaxPluginKVValueBytes {
		return nil, fmt.Errorf("%w: %d bytes > %d", ErrPluginKVTooLarge, len(value), MaxPluginKVValueBytes)
	}
	if ttl < 0 || ttl > MaxPluginKVTTL {
		return nil, fmt.Errorf("%w: ttl must be between 0 and %s", ErrInvalidInput, MaxPluginKVTTL)
	}
	if value == nil {
		value = []byte{}
	}

	now := s.now().UTC()
	var expiresAt *time.Time
	if ttl > 0 {
		exp := now.Add(ttl)
		expiresAt = &exp
	}

	// Enforce per-(org, space, plugin_slug) active storage quota excluding the overwritten key.
	var usedBytes int64
	if spaceID == "" {
		err = s.pool.QueryRow(ctx, `
			SELECT COALESCE(SUM(octet_length(value_bytes)), 0)
			FROM workflow_plugin_kv
			WHERE org_id = $1::uuid
			  AND space_id IS NULL
			  AND plugin_slug = $2
			  AND kv_key <> $3
			  AND (expires_at IS NULL OR expires_at > $4)
		`, orgID, pluginSlug, key, now).Scan(&usedBytes)
	} else {
		err = s.pool.QueryRow(ctx, `
			SELECT COALESCE(SUM(octet_length(value_bytes)), 0)
			FROM workflow_plugin_kv
			WHERE org_id = $1::uuid
			  AND space_id = $2::uuid
			  AND plugin_slug = $3
			  AND kv_key <> $4
			  AND (expires_at IS NULL OR expires_at > $5)
		`, orgID, spaceID, pluginSlug, key, now).Scan(&usedBytes)
	}
	if err != nil {
		return nil, fmt.Errorf("workflows: check plugin kv quota: %w", err)
	}
	if usedBytes+int64(len(value)) > DefaultPluginKVQuotaBytes {
		return nil, fmt.Errorf("%w: used=%d + new=%d > %d", ErrPluginKVQuotaExceeded, usedBytes, len(value), DefaultPluginKVQuotaBytes)
	}

	var spaceArg any
	if spaceID != "" {
		spaceArg = spaceID
	}

	var entry PluginKVEntry
	var retExp *time.Time
	err = s.pool.QueryRow(ctx, `
		INSERT INTO workflow_plugin_kv (
			org_id, space_id, plugin_slug, kv_key, value_bytes, expires_at, updated_at
		) VALUES (
			$1::uuid, $2::uuid, $3, $4, $5, $6, $7
		)
		ON CONFLICT (org_id, COALESCE(space_id, '00000000-0000-0000-0000-000000000000'::uuid), plugin_slug, kv_key)
		DO UPDATE SET
			value_bytes = EXCLUDED.value_bytes,
			expires_at  = EXCLUDED.expires_at,
			updated_at  = EXCLUDED.updated_at
		RETURNING org_id::text, COALESCE(space_id::text, ''), plugin_slug, kv_key, value_bytes, expires_at, updated_at
	`, orgID, spaceArg, pluginSlug, key, value, expiresAt, now).Scan(
		&entry.OrgID, &entry.SpaceID, &entry.PluginSlug, &entry.Key,
		&entry.Value, &retExp, &entry.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("workflows: upsert plugin kv: %w", err)
	}
	if retExp != nil {
		t := retExp.UTC()
		entry.ExpiresAt = &t
	}
	return &entry, nil
}

// PluginKVDelete removes a single entry from workflow_plugin_kv within (org_id, space_id, plugin_slug).
// Returns true if a row was deleted.
func (s *Service) PluginKVDelete(ctx context.Context, orgID, spaceID, pluginSlug, key string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, fmt.Errorf("%w: workflows service pool unavailable", ErrInvalidInput)
	}
	orgID, spaceID, pluginSlug, key, err := validatePluginKVScope(orgID, spaceID, pluginSlug, key)
	if err != nil {
		return false, err
	}
	var rowsAffected int64
	if spaceID == "" {
		tag, err := s.pool.Exec(ctx, `
			DELETE FROM workflow_plugin_kv
			WHERE org_id = $1::uuid AND space_id IS NULL AND plugin_slug = $2 AND kv_key = $3
		`, orgID, pluginSlug, key)
		if err != nil {
			return false, fmt.Errorf("workflows: delete plugin kv: %w", err)
		}
		rowsAffected = tag.RowsAffected()
	} else {
		tag, err := s.pool.Exec(ctx, `
			DELETE FROM workflow_plugin_kv
			WHERE org_id = $1::uuid AND space_id = $2::uuid AND plugin_slug = $3 AND kv_key = $4
		`, orgID, spaceID, pluginSlug, key)
		if err != nil {
			return false, fmt.Errorf("workflows: delete plugin kv: %w", err)
		}
		rowsAffected = tag.RowsAffected()
	}
	return rowsAffected > 0, nil
}

// PluginKVPurgeExpired deletes expired workflow_plugin_kv rows. When limit > 0, at most limit
// oldest expired rows are deleted in a single batch.
func (s *Service) PluginKVPurgeExpired(ctx context.Context, limit int) (int64, error) {
	if s == nil || s.pool == nil {
		return 0, fmt.Errorf("%w: workflows service pool unavailable", ErrInvalidInput)
	}
	now := s.now().UTC()
	if limit > 0 {
		tag, err := s.pool.Exec(ctx, `
			DELETE FROM workflow_plugin_kv
			WHERE id IN (
				SELECT id
				FROM workflow_plugin_kv
				WHERE expires_at IS NOT NULL AND expires_at <= $1
				ORDER BY expires_at ASC
				LIMIT $2
			)
		`, now, limit)
		if err != nil {
			return 0, fmt.Errorf("workflows: purge expired plugin kv: %w", err)
		}
		return tag.RowsAffected(), nil
	}
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM workflow_plugin_kv
		WHERE expires_at IS NOT NULL AND expires_at <= $1
	`, now)
	if err != nil {
		return 0, fmt.Errorf("workflows: purge expired plugin kv: %w", err)
	}
	return tag.RowsAffected(), nil
}

// RefreshOAuth2Credential refreshes an OAuth2 workflow credential in the L1 control plane,
// re-encrypts rotated tokens into workflow_credentials, and returns ONLY a short-lived
// access_token + expires_at. client_secret and refresh_token never leave L1.
func (s *Service) RefreshOAuth2Credential(
	ctx context.Context,
	orgID, spaceID, credRef string,
	force bool,
	httpClient *http.Client,
) (*OAuth2RefreshedToken, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: workflows service pool unavailable", ErrInvalidInput)
	}
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	credRef = strings.TrimSpace(credRef)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, orgID)
	}
	if credRef == "" {
		return nil, fmt.Errorf("%w: credential reference is required", ErrInvalidInput)
	}

	var (
		cred      Credential
		secretEnc string
		rawMeta   []byte
		err       error
	)
	if _, parseErr := uuid.Parse(credRef); parseErr == nil {
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind,
			       secret_enc, allowed_domains, oauth_meta_json, created_by, created_at, updated_at
			FROM workflow_credentials
			WHERE id = $1::uuid AND org_id = $2::uuid AND (space_id IS NULL OR space_id::text = $3)
		`, credRef, orgID, spaceID).Scan(
			&cred.ID, &cred.OrgID, &cred.SpaceID, &cred.Slug, &cred.Name, &cred.Kind,
			&secretEnc, &cred.AllowedDomains, &rawMeta, &cred.CreatedBy, &cred.CreatedAt, &cred.UpdatedAt,
		)
	} else {
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind,
			       secret_enc, allowed_domains, oauth_meta_json, created_by, created_at, updated_at
			FROM workflow_credentials
			WHERE org_id = $1::uuid AND slug = $2 AND (space_id IS NULL OR space_id::text = $3)
			ORDER BY (space_id IS NOT NULL) DESC
			LIMIT 1
		`, orgID, strings.ToLower(credRef), spaceID).Scan(
			&cred.ID, &cred.OrgID, &cred.SpaceID, &cred.Slug, &cred.Name, &cred.Kind,
			&secretEnc, &cred.AllowedDomains, &rawMeta, &cred.CreatedBy, &cred.CreatedAt, &cred.UpdatedAt,
		)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("workflows: lookup oauth2 credential: %w", err)
	}

	plainBytes, err := s.decryptCredentialSecret(cred.ID, secretEnc)
	if err != nil {
		return nil, fmt.Errorf("workflows: decrypt oauth2 credential: %w", err)
	}
	secretMap := make(map[string]any)
	if err := json.Unmarshal(plainBytes, &secretMap); err != nil {
		return nil, fmt.Errorf("%w: credential secret is not a JSON object", ErrOAuth2RefreshFailed)
	}
	metaMap := make(map[string]any)
	if len(rawMeta) > 0 {
		_ = json.Unmarshal(rawMeta, &metaMap)
	}

	now := s.now().UTC()
	existingToken := firstStringField(secretMap, "access_token", "token")
	existingType := firstStringField(metaMap, "token_type")
	if existingType == "" {
		existingType = firstStringField(secretMap, "token_type")
	}
	if existingType == "" {
		existingType = "Bearer"
	}
	existingScope := firstStringField(metaMap, "scope")
	if existingScope == "" {
		existingScope = firstStringField(secretMap, "scope")
	}
	if !force && existingToken != "" {
		if expStr := firstStringField(metaMap, "expires_at"); expStr != "" {
			if expTime, parseErr := time.Parse(time.RFC3339, expStr); parseErr == nil && expTime.After(now.Add(oauthRefreshExpirySkew)) {
				return &OAuth2RefreshedToken{
					CredentialID: cred.ID,
					AccessToken:  existingToken,
					TokenType:    existingType,
					ExpiresAt:    expTime.UTC(),
					Scope:        existingScope,
				}, nil
			}
		}
	}

	tokenURL := firstStringField(metaMap, "token_url")
	if tokenURL == "" {
		tokenURL = firstStringField(secretMap, "token_url")
	}
	refreshToken := firstStringField(secretMap, "refresh_token")
	clientID := firstStringField(secretMap, "client_id")
	if clientID == "" {
		clientID = firstStringField(metaMap, "client_id")
	}
	clientSecret := firstStringField(secretMap, "client_secret")
	if tokenURL == "" || refreshToken == "" {
		return nil, fmt.Errorf("%w: credential missing token_url or refresh_token", ErrOAuth2RefreshFailed)
	}
	if err := ValidateCredentialDomain(cred.AllowedDomains, tokenURL); err != nil {
		return nil, err
	}

	form := url.Values{}
	form.Set("grant_type", "refresh_token")
	form.Set("refresh_token", refreshToken)
	if clientID != "" {
		form.Set("client_id", clientID)
	}
	if clientSecret != "" {
		form.Set("client_secret", clientSecret)
	}
	if existingScope != "" {
		form.Set("scope", existingScope)
	}

	client := httpClient
	if client == nil {
		client = netsec.NewSafeHTTPClient(netsec.Policy{DisableProxy: true}, 15*time.Second)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("%w: build refresh request: %v", ErrOAuth2RefreshFailed, err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: upstream token request failed: %v", ErrOAuth2RefreshFailed, err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOAuthTokenResponseBody))
	if err != nil {
		return nil, fmt.Errorf("%w: read token response: %v", ErrOAuth2RefreshFailed, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("%w: upstream returned HTTP %d", ErrOAuth2RefreshFailed, resp.StatusCode)
	}

	var tokenResp struct {
		AccessToken  string `json:"access_token"`
		TokenType    string `json:"token_type"`
		ExpiresIn    int64  `json:"expires_in"`
		RefreshToken string `json:"refresh_token"`
		Scope        string `json:"scope"`
	}
	if err := json.Unmarshal(body, &tokenResp); err != nil {
		return nil, fmt.Errorf("%w: decode token response: %v", ErrOAuth2RefreshFailed, err)
	}
	tokenResp.AccessToken = strings.TrimSpace(tokenResp.AccessToken)
	if tokenResp.AccessToken == "" {
		return nil, fmt.Errorf("%w: upstream response missing access_token", ErrOAuth2RefreshFailed)
	}

	tokenType := strings.TrimSpace(tokenResp.TokenType)
	if tokenType == "" {
		tokenType = existingType
	}
	scope := strings.TrimSpace(tokenResp.Scope)
	if scope == "" {
		scope = existingScope
	}
	ttlSec := tokenResp.ExpiresIn
	if ttlSec <= 0 {
		ttlSec = 3600
	}
	newExpiresAt := now.Add(time.Duration(ttlSec) * time.Second).UTC()

	// Persist rotated access_token (and optional new refresh_token) encrypted in Vault.
	secretMap["access_token"] = tokenResp.AccessToken
	if rt := strings.TrimSpace(tokenResp.RefreshToken); rt != "" {
		secretMap["refresh_token"] = rt
	}
	updatedSecretJSON, err := json.Marshal(secretMap)
	if err != nil {
		return nil, fmt.Errorf("workflows: marshal updated oauth2 secret: %w", err)
	}
	newSecretEnc, err := s.encryptCredentialSecret(cred.ID, updatedSecretJSON)
	if err != nil {
		return nil, fmt.Errorf("workflows: encrypt updated oauth2 secret: %w", err)
	}

	// oauth_meta_json stores ONLY non-secret metadata (never access_token/refresh_token/client_secret).
	metaMap["token_url"] = tokenURL
	metaMap["token_type"] = tokenType
	metaMap["expires_at"] = newExpiresAt.Format(time.RFC3339)
	if scope != "" {
		metaMap["scope"] = scope
	}
	delete(metaMap, "access_token")
	delete(metaMap, "refresh_token")
	delete(metaMap, "client_secret")
	updatedMetaJSON, err := json.Marshal(metaMap)
	if err != nil {
		return nil, fmt.Errorf("workflows: marshal oauth_meta_json: %w", err)
	}

	if _, err := s.pool.Exec(ctx, `
		UPDATE workflow_credentials
		SET secret_enc = $1, oauth_meta_json = $2::jsonb, updated_at = $3
		WHERE id = $4::uuid AND org_id = $5::uuid
	`, newSecretEnc, string(updatedMetaJSON), now, cred.ID, orgID); err != nil {
		return nil, fmt.Errorf("workflows: persist refreshed oauth2 credential: %w", err)
	}

	return &OAuth2RefreshedToken{
		CredentialID: cred.ID,
		AccessToken:  tokenResp.AccessToken,
		TokenType:    tokenType,
		ExpiresAt:    newExpiresAt,
		Scope:        scope,
	}, nil
}

func firstStringField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if raw, ok := m[k]; ok {
			if s, ok := raw.(string); ok {
				if trimmed := strings.TrimSpace(s); trimmed != "" {
					return trimmed
				}
			}
		}
	}
	return ""
}
