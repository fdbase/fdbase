package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
)

const providerSelectCols = `
	id::text, org_id::text, slug, name, provider_preset, protocol, auth_mode,
	pricing_currency, base_url, api_key_enc, extra_headers_enc, is_local,
	gateway_rewrite_profile, capabilities, compat_flags, request_options,
	health_status, last_probe_at, last_probe_latency_ms, last_probe_error,
	discovered_models, revision, enabled, created_at, updated_at
`

// ListProviders lists all providers for an organization with redacted API key and header masks only.
func (s *Store) ListProviders(ctx context.Context, orgID string) ([]Provider, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1
		ORDER BY created_at ASC, slug ASC
	`, orgID)
	if err != nil {
		return nil, fmt.Errorf("gateway: list providers: %w", err)
	}
	defer rows.Close()

	out := make([]Provider, 0)
	for rows.Next() {
		p, _, _, err := s.scanProviderRow(rows, false)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gateway: iterate providers: %w", err)
	}
	return out, nil
}

// GetProvider loads a single provider with redacted API key and header masks only.
func (s *Store) GetProvider(ctx context.Context, orgID, providerID string) (Provider, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(providerID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	row := s.pool.QueryRow(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1 AND id = $2
	`, orgID, providerID)
	p, _, _, err := s.scanProviderRow(row, false)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Provider{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found")
		}
		return Provider{}, mapPGError(err)
	}
	return p, nil
}

// CreateProvider registers a new model provider, encrypting api_key and extra_headers with Vault + row-level AAD.
// Returned Provider contains only redacted APIKeyMasked and ExtraHeaderKeys/ExtraHeadersMasked.
func (s *Store) CreateProvider(ctx context.Context, in CreateProviderInput) (Provider, error) {
	if _, err := uuid.Parse(strings.TrimSpace(in.OrgID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}

	presetSlug := strings.ToLower(strings.TrimSpace(in.ProviderPreset))
	preset, hasPreset := lookupPresetOrCatalog(presetSlug)
	if presetSlug == "" {
		presetSlug = "custom"
	}

	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if slug == "" && hasPreset {
		slug = preset.Slug
	}
	if !providerSlugPattern.MatchString(slug) {
		return Provider{}, fmt.Errorf("%w: slug must match ^[a-z0-9][a-z0-9_-]{0,62}$", ErrInvalid)
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		if hasPreset {
			name = preset.Name
		} else {
			name = slug
		}
	}

	protocol := NormalizeProtocol(in.Protocol)
	if protocol == "" && hasPreset {
		protocol = NormalizeProtocol(preset.Protocol)
	}
	if !IsValidProtocol(protocol) {
		return Provider{}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported protocol %q", in.Protocol))
	}

	authMode := strings.ToLower(strings.TrimSpace(in.AuthMode))
	if authMode == "" {
		authMode = AuthModeAPIKey
	}
	if !IsValidAuthMode(authMode) {
		return Provider{}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported auth_mode %q", in.AuthMode))
	}

	currency := strings.ToUpper(strings.TrimSpace(in.PricingCurrency))
	if currency == "" {
		if hasPreset && preset.PricingCurrency != "" {
			currency = preset.PricingCurrency
		} else {
			currency = "USD"
		}
	}

	baseURL := strings.TrimSpace(in.BaseURL)
	if !strings.HasSuffix(baseURL, "#") {
		baseURL = strings.TrimRight(baseURL, "/")
	}
	if baseURL == "" && hasPreset {
		baseURL = strings.TrimRight(preset.BaseURL, "/")
	}
	if err := validateBaseURL(baseURL); err != nil {
		return Provider{}, err
	}

	if err := validateExtraHeaders(in.ExtraHeaders); err != nil {
		return Provider{}, err
	}

	isLocal := false
	if hasPreset {
		isLocal = preset.IsLocal
	}
	if in.IsLocal != nil {
		isLocal = *in.IsLocal
	}

	rewriteProfile := ""
	if hasPreset {
		rewriteProfile = preset.GatewayRewriteProfile
	}
	if in.GatewayRewriteProfile != nil {
		rewriteProfile = strings.TrimSpace(*in.GatewayRewriteProfile)
	}

	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	caps := in.Capabilities
	if caps == nil {
		caps = map[string]any{}
	}
	capsJSON, err := json.Marshal(caps)
	if err != nil {
		return Provider{}, fmt.Errorf("%w: invalid capabilities json", ErrInvalid)
	}

	compat := SanitizeCompatFlags(protocol, in.CompatFlags)
	compatJSON, err := json.Marshal(compat)
	if err != nil {
		return Provider{}, NewGatewayError(ErrCodeInvalidCompat, "invalid compat_flags json").WithCause(err)
	}

	reqOpts := in.RequestOptions
	if reqOpts == nil {
		reqOpts = map[string]any{}
	}
	reqOptsJSON, err := json.Marshal(reqOpts)
	if err != nil {
		return Provider{}, fmt.Errorf("%w: invalid request_options json", ErrInvalid)
	}

	id := uuid.NewString()
	var apiKeyEnc *string
	plainKey := strings.TrimSpace(in.APIKey)
	if plainKey != "" {
		aad := platformcrypto.RowAAD("model_providers", id, "api_key_enc")
		enc, err := s.vault.EncryptSecret([]byte(plainKey), aad)
		if err != nil {
			return Provider{}, NewGatewayError(ErrCodeCredentialWriteFailed, "failed to encrypt api key").WithCause(err)
		}
		apiKeyEnc = &enc
	}

	extraHeadersEnc, err := s.encryptExtraHeaders(id, in.ExtraHeaders)
	if err != nil {
		return Provider{}, err
	}

	discoveredModels := in.DiscoveredModels
	if discoveredModels == nil {
		discoveredModels = []DiscoveredModel{}
	}
	discoveredJSON, err := json.Marshal(discoveredModels)
	if err != nil {
		return Provider{}, fmt.Errorf("%w: invalid discovered_models json", ErrInvalid)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO model_providers (
			id, org_id, slug, name, provider_preset, protocol, auth_mode, pricing_currency,
			base_url, api_key_enc, extra_headers_enc, is_local, gateway_rewrite_profile,
			capabilities, compat_flags, request_options, discovered_models, enabled
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
		RETURNING `+providerSelectCols,
		id, in.OrgID, slug, name, presetSlug, protocol, authMode, currency,
		baseURL, apiKeyEnc, extraHeadersEnc, isLocal, rewriteProfile,
		capsJSON, compatJSON, reqOptsJSON, discoveredJSON, enabled)

	p, _, _, err := s.scanProviderRow(row, false)
	if err != nil {
		return Provider{}, mapPGError(err)
	}
	s.InvalidateProviderCache(in.OrgID, p.ID)
	return p, nil
}

// UpdateProvider updates mutable fields of a model provider with optional revision optimistic locking.
//   - If ExpectedRevision is non-nil and does not match the stored revision, returns ErrCodeSettingsConflict (HTTP 409).
//   - Switching protocol automatically sanitizes compat_flags to remove incompatible keys.
//   - APIKey and ExtraHeaders are encrypted with Vault + row-level AAD; empty string / empty map clears them.
func (s *Store) UpdateProvider(ctx context.Context, in UpdateProviderInput) (Provider, error) {
	if _, err := uuid.Parse(strings.TrimSpace(in.OrgID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ID)); err != nil {
		return Provider{}, fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}

	var (
		name            string
		protocol        string
		authMode        string
		pricingCurrency string
		baseURL         string
		apiKeyEnc       *string
		extraHeadersEnc *string
		isLocal         bool
		rewriteProfile  string
		capsRaw         []byte
		compatRaw       []byte
		reqOptsRaw      []byte
		discoveredRaw   []byte
		currentRevision int64
		enabled         bool
	)
	err := s.pool.QueryRow(ctx, `
		SELECT name, protocol, auth_mode, pricing_currency, base_url, api_key_enc, extra_headers_enc,
		       is_local, gateway_rewrite_profile, capabilities, compat_flags, request_options, discovered_models, revision, enabled
		FROM model_providers
		WHERE org_id = $1 AND id = $2
	`, in.OrgID, in.ID).Scan(
		&name, &protocol, &authMode, &pricingCurrency, &baseURL, &apiKeyEnc, &extraHeadersEnc,
		&isLocal, &rewriteProfile, &capsRaw, &compatRaw, &reqOptsRaw, &discoveredRaw, &currentRevision, &enabled,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Provider{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found")
		}
		return Provider{}, mapPGError(err)
	}

	if in.ExpectedRevision != nil && *in.ExpectedRevision != currentRevision {
		return Provider{}, NewGatewayError(ErrCodeSettingsConflict, "provider configuration was modified concurrently").
			WithParams(map[string]any{
				"expected_revision": *in.ExpectedRevision,
				"current_revision":  currentRevision,
			})
	}

	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	}
	protocolChanged := false
	if in.Protocol != nil {
		p := NormalizeProtocol(*in.Protocol)
		if !IsValidProtocol(p) {
			return Provider{}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported protocol %q", *in.Protocol))
		}
		if p != protocol {
			protocolChanged = true
		}
		protocol = p
	}
	if in.AuthMode != nil {
		am := strings.ToLower(strings.TrimSpace(*in.AuthMode))
		if !IsValidAuthMode(am) {
			return Provider{}, NewGatewayError(ErrCodeInvalidAPI, fmt.Sprintf("unsupported auth_mode %q", *in.AuthMode))
		}
		authMode = am
	}
	if in.PricingCurrency != nil {
		c := strings.ToUpper(strings.TrimSpace(*in.PricingCurrency))
		if c == "" {
			return Provider{}, fmt.Errorf("%w: pricing_currency cannot be empty", ErrInvalid)
		}
		pricingCurrency = c
	}
	if in.BaseURL != nil {
		u := strings.TrimSpace(*in.BaseURL)
		if !strings.HasSuffix(u, "#") {
			u = strings.TrimRight(u, "/")
		}
		if err := validateBaseURL(u); err != nil {
			return Provider{}, err
		}
		baseURL = u
	}
	if in.APIKey != nil {
		plain := strings.TrimSpace(*in.APIKey)
		if plain == "" {
			apiKeyEnc = nil
		} else {
			aad := platformcrypto.RowAAD("model_providers", in.ID, "api_key_enc")
			enc, err := s.vault.EncryptSecret([]byte(plain), aad)
			if err != nil {
				return Provider{}, NewGatewayError(ErrCodeCredentialWriteFailed, "failed to encrypt api key").WithCause(err)
			}
			apiKeyEnc = &enc
		}
	}
	if in.ClearExtraHeaders {
		extraHeadersEnc = nil
	} else if in.ExtraHeaders != nil || len(in.RemoveExtraHeaderKeys) > 0 {
		// An explicit empty ExtraHeaders map with no remove keys clears all headers (backward-compatible).
		if in.ExtraHeaders != nil && len(in.ExtraHeaders) == 0 && len(in.RemoveExtraHeaderKeys) == 0 {
			extraHeadersEnc = nil
		} else {
			merged := map[string]string{}
			if extraHeadersEnc != nil && strings.TrimSpace(*extraHeadersEnc) != "" {
				aad := platformcrypto.RowAAD("model_providers", in.ID, "extra_headers_enc")
				dec, decErr := s.vault.DecryptSecret(*extraHeadersEnc, aad)
				if decErr != nil {
					return Provider{}, fmt.Errorf("gateway: decrypt existing extra_headers: %w", decErr)
				}
				_ = json.Unmarshal(dec, &merged)
				for i := range dec {
					dec[i] = 0
				}
			}
			for _, rmKey := range in.RemoveExtraHeaderKeys {
				delete(merged, strings.TrimSpace(rmKey))
			}
			for k, v := range in.ExtraHeaders {
				tk := strings.TrimSpace(k)
				tv := strings.TrimSpace(v)
				if tk == "" {
					continue
				}
				if tv == "" {
					delete(merged, tk)
				} else {
					merged[tk] = tv
				}
			}
			if len(merged) == 0 {
				extraHeadersEnc = nil
			} else {
				if err := validateExtraHeaders(merged); err != nil {
					return Provider{}, err
				}
				enc, err := s.encryptExtraHeaders(in.ID, merged)
				if err != nil {
					return Provider{}, err
				}
				extraHeadersEnc = enc
			}
		}
	}
	if in.IsLocal != nil {
		isLocal = *in.IsLocal
	}
	if in.GatewayRewriteProfile != nil {
		rewriteProfile = strings.TrimSpace(*in.GatewayRewriteProfile)
	}
	if in.Capabilities != nil {
		b, err := json.Marshal(in.Capabilities)
		if err != nil {
			return Provider{}, fmt.Errorf("%w: invalid capabilities json", ErrInvalid)
		}
		capsRaw = b
	}
	if in.CompatFlags != nil {
		sanitized := SanitizeCompatFlags(protocol, in.CompatFlags)
		b, err := json.Marshal(sanitized)
		if err != nil {
			return Provider{}, NewGatewayError(ErrCodeInvalidCompat, "invalid compat_flags json").WithCause(err)
		}
		compatRaw = b
	} else if protocolChanged && len(compatRaw) > 0 {
		var existingCompat map[string]any
		if json.Unmarshal(compatRaw, &existingCompat) == nil {
			if b, err := json.Marshal(SanitizeCompatFlags(protocol, existingCompat)); err == nil {
				compatRaw = b
			}
		}
	}
	if in.RequestOptions != nil {
		b, err := json.Marshal(in.RequestOptions)
		if err != nil {
			return Provider{}, fmt.Errorf("%w: invalid request_options json", ErrInvalid)
		}
		reqOptsRaw = b
	}
	if in.DiscoveredModels != nil {
		b, err := json.Marshal(in.DiscoveredModels)
		if err != nil {
			return Provider{}, fmt.Errorf("%w: invalid discovered_models json", ErrInvalid)
		}
		discoveredRaw = b
	}
	if len(discoveredRaw) == 0 {
		discoveredRaw = []byte("[]")
	}
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	var row pgx.Row
	if in.ExpectedRevision != nil {
		row = s.pool.QueryRow(ctx, `
			UPDATE model_providers
			SET name = $3,
			    protocol = $4,
			    auth_mode = $5,
			    pricing_currency = $6,
			    base_url = $7,
			    api_key_enc = $8,
			    extra_headers_enc = $9,
			    is_local = $10,
			    gateway_rewrite_profile = $11,
			    capabilities = $12,
			    compat_flags = $13,
			    request_options = $14,
			    discovered_models = $15,
			    enabled = $16,
			    revision = revision + 1,
			    updated_at = now()
			WHERE org_id = $1 AND id = $2 AND revision = $17
			RETURNING `+providerSelectCols,
			in.OrgID, in.ID, name, protocol, authMode, pricingCurrency, baseURL,
			apiKeyEnc, extraHeadersEnc, isLocal, rewriteProfile, capsRaw, compatRaw, reqOptsRaw, discoveredRaw, enabled, *in.ExpectedRevision)
	} else {
		row = s.pool.QueryRow(ctx, `
			UPDATE model_providers
			SET name = $3,
			    protocol = $4,
			    auth_mode = $5,
			    pricing_currency = $6,
			    base_url = $7,
			    api_key_enc = $8,
			    extra_headers_enc = $9,
			    is_local = $10,
			    gateway_rewrite_profile = $11,
			    capabilities = $12,
			    compat_flags = $13,
			    request_options = $14,
			    discovered_models = $15,
			    enabled = $16,
			    revision = revision + 1,
			    updated_at = now()
			WHERE org_id = $1 AND id = $2
			RETURNING `+providerSelectCols,
			in.OrgID, in.ID, name, protocol, authMode, pricingCurrency, baseURL,
			apiKeyEnc, extraHeadersEnc, isLocal, rewriteProfile, capsRaw, compatRaw, reqOptsRaw, discoveredRaw, enabled)
	}

	p, _, _, err := s.scanProviderRow(row, false)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) && in.ExpectedRevision != nil {
			return Provider{}, NewGatewayError(ErrCodeSettingsConflict, "provider configuration was modified concurrently").
				WithParams(map[string]any{"expected_revision": *in.ExpectedRevision})
		}
		return Provider{}, mapPGError(err)
	}
	s.InvalidateProviderCache(in.OrgID, in.ID)
	return p, nil
}

// UpdateProviderProbeHealth writes probe health metadata back to model_providers without bumping settings revision.
func (s *Store) UpdateProviderProbeHealth(ctx context.Context, orgID, providerID, healthStatus string, latencyMS int, probeErr string) error {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(providerID)); err != nil {
		return fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	status := strings.ToLower(strings.TrimSpace(healthStatus))
	if !IsValidHealthStatus(status) {
		status = HealthStatusUnknown
	}
	if latencyMS < 0 {
		latencyMS = 0
	}
	if len(probeErr) > 1000 {
		probeErr = probeErr[:1000]
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE model_providers
		SET health_status = $3,
		    last_probe_at = now(),
		    last_probe_latency_ms = $4,
		    last_probe_error = $5,
		    updated_at = now()
		WHERE org_id = $1 AND id = $2
	`, orgID, providerID, status, latencyMS, probeErr)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return NewGatewayError(ErrCodeProviderNotFound, "provider not found")
	}
	s.InvalidateProviderCache(orgID, providerID)
	return nil
}

// UpdateProviderDiscoveredModels persists discovered upstream models into model_providers.discovered_models.
func (s *Store) UpdateProviderDiscoveredModels(ctx context.Context, orgID, providerID string, models []DiscoveredModel) error {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(providerID)); err != nil {
		return fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	if models == nil {
		models = []DiscoveredModel{}
	}
	raw, err := json.Marshal(models)
	if err != nil {
		return fmt.Errorf("%w: marshal discovered_models: %v", ErrInvalid, err)
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE model_providers
		SET discovered_models = $3,
		    updated_at = now()
		WHERE org_id = $1 AND id = $2
	`, orgID, providerID, raw)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return NewGatewayError(ErrCodeProviderNotFound, "provider not found")
	}
	s.InvalidateProviderCache(orgID, providerID)
	return nil
}

// DeleteProvider deletes a provider by ID within an organization.
func (s *Store) DeleteProvider(ctx context.Context, orgID, providerID string) error {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(strings.TrimSpace(providerID)); err != nil {
		return fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM model_providers WHERE org_id = $1 AND id = $2
	`, orgID, providerID)
	if err != nil {
		return mapPGError(err)
	}
	if tag.RowsAffected() == 0 {
		return NewGatewayError(ErrCodeProviderNotFound, "provider not found")
	}
	s.InvalidateProviderCache(orgID, providerID)
	return nil
}

// GetProviderDecrypted loads a provider and decrypts its upstream API key and extra headers in control-plane memory.
// Never serialize ProviderSecret.APIKey or ProviderSecret.ExtraHeaders to external HTTP responses.
func (s *Store) GetProviderDecrypted(ctx context.Context, orgID, providerID string) (ProviderSecret, error) {
	orgID = strings.TrimSpace(orgID)
	providerID = strings.TrimSpace(providerID)
	if _, err := uuid.Parse(orgID); err != nil {
		return ProviderSecret{}, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if _, err := uuid.Parse(providerID); err != nil {
		return ProviderSecret{}, fmt.Errorf("%w: invalid provider id", ErrInvalid)
	}
	cacheKey := orgID + ":" + providerID
	if s.cache != nil {
		if hit, ok := s.cache.providersByID.get(cacheKey); ok {
			return cloneProviderSecret(hit), nil
		}
	}
	row := s.pool.QueryRow(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1 AND id = $2
	`, orgID, providerID)

	p, plain, headers, err := s.scanProviderRow(row, true)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ProviderSecret{}, NewGatewayError(ErrCodeProviderNotFound, "provider not found")
		}
		return ProviderSecret{}, mapPGError(err)
	}
	sec := ProviderSecret{
		Provider:     p,
		APIKey:       plain,
		ExtraHeaders: headers,
	}
	if s.cache != nil {
		s.cache.providersByID.put(cacheKey, cloneProviderSecret(sec))
	}
	return sec, nil
}

// ListLocalProviders returns all enabled local (is_local=true) providers with decrypted secrets
// for L0 PII route_local rerouting.
func (s *Store) ListLocalProviders(ctx context.Context, orgID string) ([]ProviderSecret, error) {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalid)
	}
	if s.cache != nil {
		if hit, ok := s.cache.localProviders.get(orgID); ok {
			return cloneProviderSecretSlice(hit), nil
		}
	}
	rows, err := s.pool.Query(ctx, `
		SELECT `+providerSelectCols+`
		FROM model_providers
		WHERE org_id = $1 AND enabled = true AND is_local = true
		ORDER BY created_at ASC, slug ASC
	`, orgID)
	if err != nil {
		return nil, fmt.Errorf("gateway: list local providers: %w", err)
	}
	defer rows.Close()

	var out []ProviderSecret
	for rows.Next() {
		p, plain, headers, err := s.scanProviderRow(rows, true)
		if err != nil {
			return nil, err
		}
		out = append(out, ProviderSecret{
			Provider:     p,
			APIKey:       plain,
			ExtraHeaders: headers,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gateway: iterate local providers: %w", err)
	}
	if s.cache != nil {
		s.cache.localProviders.put(orgID, cloneProviderSecretSlice(out))
	}
	return out, nil
}

func (s *Store) encryptExtraHeaders(providerID string, headers map[string]string) (*string, error) {
	if len(headers) == 0 {
		return nil, nil
	}
	cleaned := make(map[string]string, len(headers))
	for k, v := range headers {
		ck := strings.TrimSpace(k)
		if ck != "" {
			cleaned[ck] = v
		}
	}
	if len(cleaned) == 0 {
		return nil, nil
	}
	raw, err := json.Marshal(cleaned)
	if err != nil {
		return nil, NewGatewayError(ErrCodeInvalidHeaders, "failed to marshal extra_headers").WithCause(err)
	}
	aad := platformcrypto.RowAAD("model_providers", providerID, "extra_headers_enc")
	enc, err := s.vault.EncryptSecret(raw, aad)
	for i := range raw {
		raw[i] = 0
	}
	if err != nil {
		return nil, NewGatewayError(ErrCodeCredentialWriteFailed, "failed to encrypt extra_headers").WithCause(err)
	}
	return &enc, nil
}

func (s *Store) scanProviderRow(row rowScanner, keepPlaintext bool) (Provider, string, map[string]string, error) {
	var (
		p               Provider
		apiKeyEnc       *string
		extraHeadersEnc *string
		capsRaw         []byte
		compatRaw       []byte
		reqOptsRaw      []byte
		discoveredRaw   []byte
	)
	if err := row.Scan(
		&p.ID, &p.OrgID, &p.Slug, &p.Name, &p.ProviderPreset, &p.Protocol, &p.AuthMode,
		&p.PricingCurrency, &p.BaseURL, &apiKeyEnc, &extraHeadersEnc, &p.IsLocal,
		&p.GatewayRewriteProfile, &capsRaw, &compatRaw, &reqOptsRaw,
		&p.HealthStatus, &p.LastProbeAt, &p.LastProbeLatencyMS, &p.LastProbeError,
		&discoveredRaw, &p.Revision, &p.Enabled, &p.CreatedAt, &p.UpdatedAt,
	); err != nil {
		return Provider{}, "", nil, err
	}

	p.Capabilities = map[string]any{}
	if len(capsRaw) > 0 {
		_ = json.Unmarshal(capsRaw, &p.Capabilities)
	}
	p.CompatFlags = map[string]any{}
	if len(compatRaw) > 0 {
		_ = json.Unmarshal(compatRaw, &p.CompatFlags)
	}
	p.RequestOptions = map[string]any{}
	if len(reqOptsRaw) > 0 {
		_ = json.Unmarshal(reqOptsRaw, &p.RequestOptions)
	}
	p.DiscoveredModels = []DiscoveredModel{}
	if len(discoveredRaw) > 0 {
		_ = json.Unmarshal(discoveredRaw, &p.DiscoveredModels)
	}
	p.ExtraHeaderKeys = []string{}

	var plain string
	if apiKeyEnc != nil && strings.TrimSpace(*apiKeyEnc) != "" {
		p.HasAPIKey = true
		aad := platformcrypto.RowAAD("model_providers", p.ID, "api_key_enc")
		dec, err := s.vault.DecryptSecret(*apiKeyEnc, aad)
		if err != nil {
			if keepPlaintext {
				return Provider{}, "", nil, fmt.Errorf("gateway: decrypt provider %s key: %w", p.ID, err)
			}
			// Graceful degradation for UI metadata listing: keep the provider visible so
			// administrators can re-enter its API key or remove it after a master key change.
			p.HealthStatus = "unhealthy"
			p.LastProbeError = "credential_decrypt_failed"
		} else {
			plainStr := string(dec)
			p.APIKeyMasked = MaskAPIKey(plainStr)
			p.KeyCount = len(SplitAPIKeys(plainStr))
			if keepPlaintext {
				plain = plainStr
			}
			for i := range dec {
				dec[i] = 0
			}
		}
	}

	var decryptedHeaders map[string]string
	if extraHeadersEnc != nil && strings.TrimSpace(*extraHeadersEnc) != "" {
		aad := platformcrypto.RowAAD("model_providers", p.ID, "extra_headers_enc")
		dec, err := s.vault.DecryptSecret(*extraHeadersEnc, aad)
		if err != nil {
			if keepPlaintext {
				return Provider{}, "", nil, fmt.Errorf("gateway: decrypt provider %s extra_headers: %w", p.ID, err)
			}
			p.HealthStatus = "unhealthy"
			if p.LastProbeError == "" {
				p.LastProbeError = "credential_decrypt_failed"
			}
		} else {
			var parsed map[string]string
			if err := json.Unmarshal(dec, &parsed); err == nil && len(parsed) > 0 {
				keys := make([]string, 0, len(parsed))
				masked := make(map[string]string, len(parsed))
				for k, v := range parsed {
					keys = append(keys, k)
					masked[k] = MaskAPIKey(v)
				}
				sort.Strings(keys)
				p.ExtraHeaderKeys = keys
				p.ExtraHeadersMasked = masked
				if keepPlaintext {
					decryptedHeaders = parsed
				}
			}
			for i := range dec {
				dec[i] = 0
			}
		}
	}

	return p, plain, decryptedHeaders, nil
}
