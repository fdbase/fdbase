package auth

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	fdcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const (
	defaultOIDCStateTTL            = 10 * time.Minute
	defaultOIDCDiscoveryTTL        = 15 * time.Minute
	defaultOIDCJWKSTTL             = 15 * time.Minute
	defaultOIDCJWKSRefreshCooldown = 10 * time.Second
	defaultOIDCClockSkew           = 60 * time.Second
	defaultOIDCHTTPTimeout  = 15 * time.Second
	maxOIDCResponseBytes    = 1 << 20 // 1 MiB
	maxPendingOIDCStates    = 4096
)

var (
	oidcSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)

	// ErrOIDCProviderDisabled is returned when attempting login against a disabled OIDC provider.
	ErrOIDCProviderDisabled = errors.New("auth/oidc: provider is disabled")
	// ErrOIDCInvalidState is returned when the OAuth2 state is missing, expired, mismatched, or replayed.
	ErrOIDCInvalidState = errors.New("auth/oidc: invalid or expired state")
	// ErrOIDCInvalidToken is returned when ID token format, signature, or claims fail verification.
	ErrOIDCInvalidToken = errors.New("auth/oidc: invalid id_token")
	// ErrOIDCProvisionDisabled is returned when a new OIDC user logs in while auto_provision is false.
	ErrOIDCProvisionDisabled = errors.New("auth/oidc: auto-provisioning is disabled for this provider")
	// ErrOIDCVaultRequired is returned when encrypting or decrypting a client secret without a Vault.
	ErrOIDCVaultRequired = errors.New("auth/oidc: vault is required to protect client_secret")
)

// OIDCProvider represents an enterprise OIDC SSO provider configuration.
// Client secret plaintext and ciphertext are never exposed on this DTO.
type OIDCProvider struct {
	ID              string    `json:"id"`
	OrgID           string    `json:"org_id"`
	Slug            string    `json:"slug"`
	DisplayName     string    `json:"display_name"`
	IssuerURL       string    `json:"issuer_url"`
	ClientID        string    `json:"client_id"`
	HasClientSecret bool      `json:"has_client_secret"`
	Scopes          []string  `json:"scopes"`
	AutoProvision   bool      `json:"auto_provision"`
	DefaultRole     string    `json:"default_role"`
	Enabled         bool      `json:"enabled"`
	CreatedAt       time.Time `json:"created_at"`
	UpdatedAt       time.Time `json:"updated_at"`
}

// UpsertOIDCProviderInput holds parameters for creating or updating an OIDC provider.
type UpsertOIDCProviderInput struct {
	OrgID             string   `json:"org_id,omitempty"`
	Slug              string   `json:"slug"`
	DisplayName       string   `json:"display_name"`
	IssuerURL         string   `json:"issuer_url"`
	ClientID          string   `json:"client_id"`
	ClientSecret      string   `json:"client_secret,omitempty"`
	ClearClientSecret bool     `json:"clear_client_secret,omitempty"`
	Scopes            []string `json:"scopes,omitempty"`
	AutoProvision     *bool    `json:"auto_provision,omitempty"`
	DefaultRole       string   `json:"default_role,omitempty"`
	Enabled           *bool    `json:"enabled,omitempty"`
}

// OIDCDiscoveryDoc models the OpenID Connect Discovery 1.0 metadata subset required by FDBase.
type OIDCDiscoveryDoc struct {
	Issuer                        string   `json:"issuer"`
	AuthorizationEndpoint         string   `json:"authorization_endpoint"`
	TokenEndpoint                 string   `json:"token_endpoint"`
	JWKSURI                       string   `json:"jwks_uri"`
	UserInfoEndpoint              string   `json:"userinfo_endpoint,omitempty"`
	CodeChallengeMethodsSupported []string `json:"code_challenge_methods_supported,omitempty"`
}

// OIDCStartResult contains the authorization redirect URL and CSRF state returned by StartLogin.
type OIDCStartResult struct {
	ProviderSlug     string    `json:"provider_slug"`
	AuthorizationURL string    `json:"authorization_url"`
	State            string    `json:"state"`
	ExpiresAt        time.Time `json:"expires_at"`
}

// OIDCStartOptions configures optional Desktop PKCE / loopback parameters for StartLoginWithOptions.
type OIDCStartOptions struct {
	Client        string // "" (web) | "desktop"
	CodeChallenge string // Desktop PKCE S256 challenge
	LoopbackPort  int    // Optional 127.0.0.1 loopback callback port (1024..65535)
	Origin        string // Canonical server origin bound to the challenge
}

// OIDCCallbackResult wraps the issued FDBase session (or Desktop exchange code) alongside OIDC identity metadata.
type OIDCCallbackResult struct {
	LoginResult
	ProviderSlug         string    `json:"provider_slug"`
	Subject              string    `json:"subject"`
	Provisioned          bool      `json:"provisioned"`
	Client               string    `json:"client,omitempty"`
	DesktopCode          string    `json:"desktop_code,omitempty"`
	DesktopCodeExpiresAt time.Time `json:"desktop_code_expires_at,omitempty"`
	LoopbackPort         int       `json:"loopback_port,omitempty"`
	Origin               string    `json:"origin,omitempty"`
}

// OIDCOption customizes OIDCService behavior.
type OIDCOption func(*OIDCService)

// WithOIDCHTTPClient injects a custom HTTP client for OIDC discovery, token exchange, and JWKS fetches.
func WithOIDCHTTPClient(c *http.Client) OIDCOption {
	return func(s *OIDCService) {
		if c != nil {
			s.httpClient = c
			s.netsecPolicy = nil
		}
	}
}

// WithOIDCNetsecPolicy configures the netsec SSRF policy and rebuilds the outbound safe HTTP client.
func WithOIDCNetsecPolicy(policy netsec.Policy) OIDCOption {
	return func(s *OIDCService) {
		p := policy
		p.DisableProxy = true
		s.netsecPolicy = &p
		s.httpClient = netsec.NewSafeHTTPClient(p, defaultOIDCHTTPTimeout)
	}
}

// WithOIDCClock overrides time.Now for deterministic tests.
func WithOIDCClock(nowFn func() time.Time) OIDCOption {
	return func(s *OIDCService) {
		if nowFn != nil {
			s.now = nowFn
		}
	}
}

// WithOIDCStateTTL overrides the one-time CSRF/PKCE state TTL (default 10 minutes).
func WithOIDCStateTTL(ttl time.Duration) OIDCOption {
	return func(s *OIDCService) {
		if ttl > 0 {
			s.stateTTL = ttl
		}
	}
}

// WithOIDCDiscoveryTTL overrides the discovery document cache TTL (default 15 minutes).
func WithOIDCDiscoveryTTL(ttl time.Duration) OIDCOption {
	return func(s *OIDCService) {
		if ttl > 0 {
			s.discoveryTTL = ttl
		}
	}
}

// WithOIDCJWKSTTL overrides the JWKS cache TTL (default 15 minutes).
func WithOIDCJWKSTTL(ttl time.Duration) OIDCOption {
	return func(s *OIDCService) {
		if ttl > 0 {
			s.jwksTTL = ttl
		}
	}
}

// WithOIDCClockSkew overrides acceptable JWT timestamp skew (default 60 seconds).
func WithOIDCClockSkew(skew time.Duration) OIDCOption {
	return func(s *OIDCService) {
		if skew >= 0 {
			s.clockSkew = skew
		}
	}
}

type oidcProviderRow struct {
	OIDCProvider
	ClientSecretEnc string
}

type oidcAuthState struct {
	Slug                 string    `json:"slug"`
	Nonce                string    `json:"nonce"`
	CodeVerifier         string    `json:"code_verifier"`
	RedirectURI          string    `json:"redirect_uri"`
	Client               string    `json:"client,omitempty"`
	DesktopCodeChallenge string    `json:"desktop_code_challenge,omitempty"`
	LoopbackPort         int       `json:"loopback_port,omitempty"`
	Origin               string    `json:"origin,omitempty"`
	ExpiresAt            time.Time `json:"expires_at"`
}

type cachedDiscovery struct {
	doc       OIDCDiscoveryDoc
	expiresAt time.Time
}

type jwkKey struct {
	Kty string `json:"kty"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	Kid string `json:"kid"`
	N   string `json:"n"`
	E   string `json:"e"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

type jwksDocument struct {
	Keys []jwkKey `json:"keys"`
}

type cachedJWKS struct {
	keys                []jwkKey
	expiresAt           time.Time
	lastForcedRefreshAt time.Time
}

type jwksFlight struct {
	done chan struct{}
	keys []jwkKey
	err  error
}

// OIDCService implements pure-Go enterprise OpenID Connect SSO with PKCE S256,
// Discovery & JWKS caching, RS256/ES256 signature verification, Vault AAD secret storage,
// and PostgreSQL 17 JIT user provisioning.
type OIDCService struct {
	pool                *pgxpool.Pool
	authSvc             *Service
	vault               *fdcrypto.Vault
	httpClient          *http.Client
	netsecPolicy        *netsec.Policy
	now                 func() time.Time
	stateTTL            time.Duration
	discoveryTTL        time.Duration
	jwksTTL             time.Duration
	jwksRefreshCooldown time.Duration
	clockSkew           time.Duration

	mu             sync.Mutex
	states         map[string]oidcAuthState
	discoveryCache map[string]cachedDiscovery
	jwksCache      map[string]cachedJWKS
	jwksInflight   map[string]*jwksFlight
}

// NewOIDCService constructs an OIDCService backed by pool, authSvc, and vault.
func NewOIDCService(pool *pgxpool.Pool, authSvc *Service, vault *fdcrypto.Vault, opts ...OIDCOption) *OIDCService {
	defaultPolicy := netsec.Policy{DisableProxy: true}
	svc := &OIDCService{
		pool:                pool,
		authSvc:             authSvc,
		vault:               vault,
		httpClient:          netsec.NewSafeHTTPClient(defaultPolicy, defaultOIDCHTTPTimeout),
		netsecPolicy:        &defaultPolicy,
		now:                 func() time.Time { return time.Now().UTC() },
		stateTTL:            defaultOIDCStateTTL,
		discoveryTTL:        defaultOIDCDiscoveryTTL,
		jwksTTL:             defaultOIDCJWKSTTL,
		jwksRefreshCooldown: defaultOIDCJWKSRefreshCooldown,
		clockSkew:           defaultOIDCClockSkew,
		states:              make(map[string]oidcAuthState),
		discoveryCache:      make(map[string]cachedDiscovery),
		jwksCache:           make(map[string]cachedJWKS),
		jwksInflight:        make(map[string]*jwksFlight),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(svc)
		}
	}
	return svc
}

// EnsureOIDCSchema idempotently creates the oidc_providers table and its indexes.
func EnsureOIDCSchema(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS oidc_providers (
			id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
			org_id            UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			slug              TEXT NOT NULL,
			display_name      TEXT NOT NULL,
			issuer_url        TEXT NOT NULL,
			client_id         TEXT NOT NULL,
			client_secret_enc TEXT NOT NULL DEFAULT '',
			scopes            TEXT[] NOT NULL DEFAULT ARRAY['openid','profile','email'],
			auto_provision    BOOLEAN NOT NULL DEFAULT true,
			default_role      TEXT NOT NULL DEFAULT 'member' CHECK (default_role IN ('admin', 'fde', 'member')),
			enabled           BOOLEAN NOT NULL DEFAULT true,
			created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
			UNIQUE (org_id, slug)
		);
		CREATE UNIQUE INDEX IF NOT EXISTS uq_oidc_providers_slug ON oidc_providers (slug);
		CREATE INDEX IF NOT EXISTS idx_oidc_providers_org ON oidc_providers (org_id);
	`)
	if err != nil {
		return fmt.Errorf("auth/oidc: ensure schema: %w", err)
	}
	return nil
}

// UpsertProvider creates or updates an OIDC provider configuration, encrypting any supplied
// client_secret with Vault AAD bound to ("oidc_providers", id, "client_secret_enc").
func (s *OIDCService) UpsertProvider(ctx context.Context, in UpsertOIDCProviderInput) (OIDCProvider, error) {

	slug, err := normalizeOIDCSlug(in.Slug)
	if err != nil {
		return OIDCProvider{}, err
	}
	issuerURL, err := normalizeOIDCURL(in.IssuerURL, "issuer_url")
	if err != nil {
		return OIDCProvider{}, err
	}
	clientID := strings.TrimSpace(in.ClientID)
	if clientID == "" {
		return OIDCProvider{}, fmt.Errorf("%w: client_id is required", ErrInvalidInput)
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" {
		displayName = slug
	}

	defaultRole := strings.ToLower(strings.TrimSpace(in.DefaultRole))
	if defaultRole == "" {
		defaultRole = RoleMember
	}
	if defaultRole != RoleMember && defaultRole != RoleFDE && defaultRole != RoleAdmin {
		return OIDCProvider{}, fmt.Errorf("%w: default_role must be member, fde, or admin", ErrInvalidInput)
	}

	scopes := normalizeOIDCScopes(in.Scopes)
	autoProvision := true
	if in.AutoProvision != nil {
		autoProvision = *in.AutoProvision
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		if err := s.pool.QueryRow(ctx, `
			SELECT id::text
			FROM organizations
			ORDER BY (slug = 'default') DESC, created_at ASC
			LIMIT 1
		`).Scan(&orgID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return OIDCProvider{}, fmt.Errorf("%w: default organization not found", ErrNotFound)
			}
			return OIDCProvider{}, fmt.Errorf("auth/oidc: resolve default org: %w", err)
		}
	} else if _, err := uuid.Parse(orgID); err != nil {
		return OIDCProvider{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}

	// Preserve stable row ID when updating within the SAME organization so row-level AAD remains consistent.
	// Never look up or overwrite another organization's provider row; cross-org slug collisions fail with ErrConflict.
	var existingID, existingIssuerURL, existingSecretEnc string
	err = s.pool.QueryRow(ctx, `
		SELECT id::text, issuer_url, client_secret_enc
		FROM oidc_providers
		WHERE org_id = $1::uuid AND slug = $2
	`, orgID, slug).Scan(&existingID, &existingIssuerURL, &existingSecretEnc)
	exists := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return OIDCProvider{}, fmt.Errorf("auth/oidc: lookup existing provider: %w", err)
	}

	rowID := existingID
	if !exists {
		rowID = uuid.NewString()
	}

	issuerChanged := exists &&
		strings.TrimRight(strings.TrimSpace(existingIssuerURL), "/") != strings.TrimRight(strings.TrimSpace(issuerURL), "/")

	secretEnc := existingSecretEnc
	switch {
	case in.ClearClientSecret:
		secretEnc = ""
	case strings.TrimSpace(in.ClientSecret) != "":
		if s.vault == nil {
			return OIDCProvider{}, ErrOIDCVaultRequired
		}
		aad := fdcrypto.TenantRowAAD(orgID, "oidc_providers", rowID, "client_secret_enc")
		enc, encErr := s.vault.EncryptSecret([]byte(in.ClientSecret), aad)
		if encErr != nil {
			return OIDCProvider{}, fmt.Errorf("auth/oidc: encrypt client_secret: %w", encErr)
		}
		secretEnc = enc
	case issuerChanged:
		secretEnc = ""
	}

	now := s.now()
	var row oidcProviderRow
	if exists {
		err = scanOIDCProviderRow(s.pool.QueryRow(ctx, `
			UPDATE oidc_providers
			SET display_name = $3,
				issuer_url = $4,
				client_id = $5,
				client_secret_enc = $6,
				scopes = $7,
				auto_provision = $8,
				default_role = $9,
				enabled = $10,
				updated_at = $11
			WHERE id = $1 AND org_id = $2::uuid
			RETURNING id::text, org_id::text, slug, display_name, issuer_url, client_id,
			          client_secret_enc, scopes, auto_provision, default_role, enabled, created_at, updated_at
		`, rowID, orgID, displayName, issuerURL, clientID, secretEnc, scopes, autoProvision, defaultRole, enabled, now), &row)
	} else {
		err = scanOIDCProviderRow(s.pool.QueryRow(ctx, `
			INSERT INTO oidc_providers (
				id, org_id, slug, display_name, issuer_url, client_id,
				client_secret_enc, scopes, auto_provision, default_role, enabled, created_at, updated_at
			)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
			RETURNING id::text, org_id::text, slug, display_name, issuer_url, client_id,
			          client_secret_enc, scopes, auto_provision, default_role, enabled, created_at, updated_at
		`, rowID, orgID, slug, displayName, issuerURL, clientID, secretEnc, scopes, autoProvision, defaultRole, enabled, now), &row)
	}
	if err != nil {
		return OIDCProvider{}, mapPGError("upsert oidc provider", err)
	}
	return row.OIDCProvider, nil
}

// ListProviders lists configured OIDC providers (never returning client_secret plaintext/ciphertext).
// Always returns a non-nil slice.
func (s *OIDCService) ListProviders(ctx context.Context, orgID string, onlyEnabled bool) ([]OIDCProvider, error) {
	orgID = strings.TrimSpace(orgID)
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
	}

	var (
		rows pgx.Rows
		err  error
	)
	switch {
	case orgID != "" && onlyEnabled:
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, slug, display_name, issuer_url, client_id,
			       client_secret_enc, scopes, auto_provision, default_role, enabled, created_at, updated_at
			FROM oidc_providers
			WHERE org_id = $1 AND enabled = true
			ORDER BY slug ASC
		`, orgID)
	case orgID != "":
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, slug, display_name, issuer_url, client_id,
			       client_secret_enc, scopes, auto_provision, default_role, enabled, created_at, updated_at
			FROM oidc_providers
			WHERE org_id = $1
			ORDER BY slug ASC
		`, orgID)
	case onlyEnabled:
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, slug, display_name, issuer_url, client_id,
			       client_secret_enc, scopes, auto_provision, default_role, enabled, created_at, updated_at
			FROM oidc_providers
			WHERE enabled = true
			ORDER BY slug ASC
		`)
	default:
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, slug, display_name, issuer_url, client_id,
			       client_secret_enc, scopes, auto_provision, default_role, enabled, created_at, updated_at
			FROM oidc_providers
			ORDER BY slug ASC
		`)
	}
	if err != nil {
		return nil, fmt.Errorf("auth/oidc: list providers: %w", err)
	}
	defer rows.Close()

	out := make([]OIDCProvider, 0)
	for rows.Next() {
		var r oidcProviderRow
		if err := scanOIDCProviderRow(rows, &r); err != nil {
			return nil, fmt.Errorf("auth/oidc: scan provider: %w", err)
		}
		out = append(out, r.OIDCProvider)
	}
	return out, rows.Err()
}

// GetProvider fetches a sanitized OIDCProvider by slug.
func (s *OIDCService) GetProvider(ctx context.Context, slug string) (OIDCProvider, error) {
	row, err := s.loadProviderRow(ctx, slug)
	if err != nil {
		return OIDCProvider{}, err
	}
	return row.OIDCProvider, nil
}

// DeleteProvider removes an OIDC provider by orgID and slug, strictly enforcing tenant isolation.
func (s *OIDCService) DeleteProvider(ctx context.Context, orgID, slug string) error {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	normSlug, err := normalizeOIDCSlug(slug)
	if err != nil {
		return err
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM oidc_providers WHERE org_id = $1::uuid AND slug = $2`, orgID, normSlug)
	if err != nil {
		return fmt.Errorf("auth/oidc: delete provider: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// TestDiscovery probes an OIDC issuer's /.well-known/openid-configuration and JWKS endpoint
// without persisting configuration or exposing any secrets.
func (s *OIDCService) TestDiscovery(ctx context.Context, issuerURL string) OIDCDiscoveryTestResult {
	started := time.Now()
	res := OIDCDiscoveryTestResult{}
	if s == nil {
		res.Error = "oidc service not initialized"
		res.LatencyMS = time.Since(started).Milliseconds()
		return res
	}
	probeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()

	// Evict cached discovery entry so admin tests always probe live upstream state.
	if normIssuer, normErr := normalizeOIDCURL(issuerURL, "issuer_url"); normErr == nil {
		s.mu.Lock()
		delete(s.discoveryCache, normIssuer)
		s.mu.Unlock()
	}

	doc, err := s.Discover(probeCtx, issuerURL)
	if err != nil {
		res.LatencyMS = time.Since(started).Milliseconds()
		res.Error = err.Error()
		return res
	}
	res.Issuer = doc.Issuer
	res.AuthorizationEndpoint = doc.AuthorizationEndpoint
	res.TokenEndpoint = doc.TokenEndpoint
	res.JWKSURI = doc.JWKSURI
	res.UserInfoEndpoint = doc.UserInfoEndpoint
	for _, m := range doc.CodeChallengeMethodsSupported {
		if strings.EqualFold(strings.TrimSpace(m), "S256") {
			res.PKCES256Supported = true
			break
		}
	}

	var (
		keys    []jwkKey
		jwksErr error
	)
	if err := s.validateOutboundURL(doc.JWKSURI, "jwks_uri"); err != nil {
		jwksErr = err
	} else {
		keys, jwksErr = s.fetchJWKSRemote(probeCtx, doc.JWKSURI)
	}
	res.LatencyMS = time.Since(started).Milliseconds()
	if jwksErr != nil {
		res.Error = jwksErr.Error()
		return res
	}
	res.JWKSKeyCount = len(keys)
	res.OK = len(keys) > 0
	if !res.OK {
		res.Error = "jwks endpoint returned zero usable signing keys"
	}
	return res
}

// Discover fetches and caches the OpenID Connect Discovery document from
// <issuerURL>/.well-known/openid-configuration.
func (s *OIDCService) Discover(ctx context.Context, issuerURL string) (OIDCDiscoveryDoc, error) {
	normIssuer, err := normalizeOIDCURL(issuerURL, "issuer_url")
	if err != nil {
		return OIDCDiscoveryDoc{}, err
	}
	if err := s.validateOutboundURL(normIssuer, "issuer_url"); err != nil {
		return OIDCDiscoveryDoc{}, err
	}

	now := s.now()
	s.mu.Lock()
	if cached, ok := s.discoveryCache[normIssuer]; ok && now.Before(cached.expiresAt) {
		s.mu.Unlock()
		return cached.doc, nil
	}
	s.mu.Unlock()

	wellKnown := strings.TrimRight(normIssuer, "/") + "/.well-known/openid-configuration"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, wellKnown, nil)
	if err != nil {
		return OIDCDiscoveryDoc{}, fmt.Errorf("auth/oidc: build discovery request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return OIDCDiscoveryDoc{}, fmt.Errorf("auth/oidc: fetch discovery: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return OIDCDiscoveryDoc{}, fmt.Errorf("auth/oidc: discovery endpoint returned HTTP %d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOIDCResponseBytes))
	if err != nil {
		return OIDCDiscoveryDoc{}, fmt.Errorf("auth/oidc: read discovery response: %w", err)
	}

	var doc OIDCDiscoveryDoc
	if err := json.Unmarshal(body, &doc); err != nil {
		return OIDCDiscoveryDoc{}, fmt.Errorf("auth/oidc: decode discovery document: %w", err)
	}
	if strings.TrimSpace(doc.Issuer) == "" ||
		strings.TrimSpace(doc.AuthorizationEndpoint) == "" ||
		strings.TrimSpace(doc.TokenEndpoint) == "" ||
		strings.TrimSpace(doc.JWKSURI) == "" {
		return OIDCDiscoveryDoc{}, fmt.Errorf("%w: discovery document missing required endpoints", ErrOIDCInvalidToken)
	}
	if strings.TrimRight(strings.TrimSpace(doc.Issuer), "/") != strings.TrimRight(normIssuer, "/") {
		return OIDCDiscoveryDoc{}, fmt.Errorf("%w: discovery issuer %q does not match configured %q", ErrOIDCInvalidToken, doc.Issuer, normIssuer)
	}
	if err := s.validateOutboundURL(doc.TokenEndpoint, "token_endpoint"); err != nil {
		return OIDCDiscoveryDoc{}, err
	}
	if err := s.validateOutboundURL(doc.JWKSURI, "jwks_uri"); err != nil {
		return OIDCDiscoveryDoc{}, err
	}
	if _, err := normalizeOIDCURL(doc.AuthorizationEndpoint, "authorization_endpoint"); err != nil {
		return OIDCDiscoveryDoc{}, fmt.Errorf("%w: invalid authorization_endpoint: %v", ErrOIDCInvalidToken, err)
	}
	if _, err := normalizeOIDCURL(doc.TokenEndpoint, "token_endpoint"); err != nil {
		return OIDCDiscoveryDoc{}, fmt.Errorf("%w: invalid token_endpoint: %v", ErrOIDCInvalidToken, err)
	}
	if _, err := normalizeOIDCURL(doc.JWKSURI, "jwks_uri"); err != nil {
		return OIDCDiscoveryDoc{}, fmt.Errorf("%w: invalid jwks_uri: %v", ErrOIDCInvalidToken, err)
	}

	s.mu.Lock()
	s.discoveryCache[normIssuer] = cachedDiscovery{
		doc:       doc,
		expiresAt: s.now().Add(s.discoveryTTL),
	}
	s.mu.Unlock()
	return doc, nil
}

// StartLogin initiates an OIDC Authorization Code + PKCE (S256) login flow for slug,
// persisting the one-time CSRF state, nonce, and PKCE verifier in auth_challenges (HA-safe)
// with in-memory fallback when no database table is present.
func (s *OIDCService) StartLogin(ctx context.Context, slug, redirectURI string) (OIDCStartResult, error) {
	return s.StartLoginWithOptions(ctx, slug, redirectURI, OIDCStartOptions{})
}

// StartLoginWithOptions initiates an OIDC login flow with optional Desktop PKCE / loopback binding.
func (s *OIDCService) StartLoginWithOptions(ctx context.Context, slug, redirectURI string, opts OIDCStartOptions) (OIDCStartResult, error) {
	row, err := s.loadProviderRow(ctx, slug)
	if err != nil {
		return OIDCStartResult{}, err
	}
	if !row.Enabled {
		return OIDCStartResult{}, ErrOIDCProviderDisabled
	}

	normRedirect, err := normalizeOIDCURL(redirectURI, "redirect_uri")
	if err != nil {
		return OIDCStartResult{}, err
	}

	clientMode := strings.ToLower(strings.TrimSpace(opts.Client))
	if clientMode != "" && clientMode != "desktop" && clientMode != "web" {
		return OIDCStartResult{}, fmt.Errorf("%w: unsupported client %q", ErrInvalidInput, opts.Client)
	}
	if opts.LoopbackPort != 0 && (opts.LoopbackPort < 1024 || opts.LoopbackPort > 65535) {
		return OIDCStartResult{}, fmt.Errorf("%w: loopback_port must be between 1024 and 65535", ErrInvalidInput)
	}
	if clientMode == "desktop" {
		if !isValidPKCES256Challenge(opts.CodeChallenge) {
			return OIDCStartResult{}, fmt.Errorf("%w: valid 43-char base64url PKCE S256 code_challenge is required for desktop OIDC login", ErrInvalidInput)
		}
	} else if opts.CodeChallenge != "" && !isValidPKCES256Challenge(opts.CodeChallenge) {
		return OIDCStartResult{}, fmt.Errorf("%w: invalid PKCE S256 code_challenge", ErrInvalidInput)
	}

	doc, err := s.Discover(ctx, row.IssuerURL)
	if err != nil {
		return OIDCStartResult{}, err
	}

	state, err := randomURLToken(32)
	if err != nil {
		return OIDCStartResult{}, fmt.Errorf("auth/oidc: generate state: %w", err)
	}
	nonce, err := randomURLToken(32)
	if err != nil {
		return OIDCStartResult{}, fmt.Errorf("auth/oidc: generate nonce: %w", err)
	}
	verifier, err := randomURLToken(32)
	if err != nil {
		return OIDCStartResult{}, fmt.Errorf("auth/oidc: generate pkce verifier: %w", err)
	}
	challenge := pkceChallengeS256(verifier)

	now := s.now()
	expiresAt := now.Add(s.stateTTL)

	saved := oidcAuthState{
		Slug:                 row.Slug,
		Nonce:                nonce,
		CodeVerifier:         verifier,
		RedirectURI:          normRedirect,
		Client:               clientMode,
		DesktopCodeChallenge: strings.TrimSpace(opts.CodeChallenge),
		LoopbackPort:         opts.LoopbackPort,
		Origin:               strings.TrimRight(strings.TrimSpace(opts.Origin), "/"),
		ExpiresAt:            expiresAt,
	}
	s.storeState(ctx, row.OrgID, state, saved)

	authURL, err := url.Parse(doc.AuthorizationEndpoint)
	if err != nil {
		return OIDCStartResult{}, fmt.Errorf("auth/oidc: invalid authorization_endpoint: %w", err)
	}
	q := authURL.Query()
	q.Set("response_type", "code")
	q.Set("client_id", row.ClientID)
	q.Set("redirect_uri", normRedirect)
	q.Set("scope", strings.Join(normalizeOIDCScopes(row.Scopes), " "))
	q.Set("state", state)
	q.Set("nonce", nonce)
	q.Set("code_challenge", challenge)
	q.Set("code_challenge_method", "S256")
	authURL.RawQuery = q.Encode()

	return OIDCStartResult{
		ProviderSlug:     row.Slug,
		AuthorizationURL: authURL.String(),
		State:            state,
		ExpiresAt:        expiresAt,
	}, nil
}

// HandleCallback completes an OIDC login callback without extra HTTP request metadata.
func (s *OIDCService) HandleCallback(ctx context.Context, slug, code, state, redirectURI string) (OIDCCallbackResult, error) {
	return s.HandleCallbackWithMeta(ctx, slug, code, state, redirectURI, "", "")
}

// HandleCallbackWithMeta consumes the one-time CSRF state, exchanges the authorization code
// with PKCE code_verifier + Vault-decrypted client_secret, verifies the RS256/ES256 ID token
// against JWKS (including iss/aud/exp/nonce), maps or JIT-provisions the user via user_identities,
// and issues a standard FDBase session token.
func (s *OIDCService) HandleCallbackWithMeta(ctx context.Context, slug, code, state, redirectURI, ip, userAgent string) (OIDCCallbackResult, error) {
	normSlug, err := normalizeOIDCSlug(slug)
	if err != nil {
		return OIDCCallbackResult{}, err
	}
	code = strings.TrimSpace(code)
	state = strings.TrimSpace(state)
	if state == "" {
		return OIDCCallbackResult{}, ErrOIDCInvalidState
	}

	// Atomically consume one-time state BEFORE checking code so replayed states are always invalidated.
	savedState, ok := s.consumeState(ctx, state)
	if !ok || savedState.Slug != normSlug {
		return OIDCCallbackResult{}, ErrOIDCInvalidState
	}
	if strings.TrimSpace(redirectURI) != "" {
		normRedirect, err := normalizeOIDCURL(redirectURI, "redirect_uri")
		if err != nil || normRedirect != savedState.RedirectURI {
			return OIDCCallbackResult{}, ErrOIDCInvalidState
		}
	}
	if code == "" {
		return OIDCCallbackResult{}, fmt.Errorf("%w: authorization code is required", ErrInvalidInput)
	}

	row, err := s.loadProviderRow(ctx, normSlug)
	if err != nil {
		return OIDCCallbackResult{}, err
	}
	if !row.Enabled {
		return OIDCCallbackResult{}, ErrOIDCProviderDisabled
	}

	var clientSecret string
	if row.ClientSecretEnc != "" {
		if s.vault == nil {
			return OIDCCallbackResult{}, ErrOIDCVaultRequired
		}
		aad := fdcrypto.TenantRowAAD(row.OrgID, "oidc_providers", row.ID, "client_secret_enc")
		plain, decErr := s.vault.DecryptSecret(row.ClientSecretEnc, aad)
		if decErr != nil && errors.Is(decErr, fdcrypto.ErrDecryptFailed) {
			// Expand-and-Contract fallback for legacy v1 rows encrypted before org_id AAD binding.
			plain, decErr = s.vault.DecryptSecret(row.ClientSecretEnc, fdcrypto.RowAAD("oidc_providers", row.ID, "client_secret_enc"))
		}
		if decErr != nil {
			return OIDCCallbackResult{}, fmt.Errorf("auth/oidc: decrypt client_secret: %w", decErr)
		}
		clientSecret = string(plain)
	}

	doc, err := s.Discover(ctx, row.IssuerURL)
	if err != nil {
		return OIDCCallbackResult{}, err
	}

	idToken, err := s.exchangeCode(ctx, doc.TokenEndpoint, row.ClientID, clientSecret, code, savedState.RedirectURI, savedState.CodeVerifier)
	if err != nil {
		return OIDCCallbackResult{}, err
	}

	claims, err := s.verifyIDToken(ctx, doc, row.ClientID, savedState.Nonce, idToken)
	if err != nil {
		return OIDCCallbackResult{}, err
	}

	isDesktop := savedState.Client == "desktop"
	loginRes, provisioned, err := s.resolveUserAndMaybeIssueSession(ctx, row.OIDCProvider, claims, ip, userAgent, !isDesktop)
	if err != nil {
		return OIDCCallbackResult{}, err
	}

	out := OIDCCallbackResult{
		LoginResult:  loginRes,
		ProviderSlug: row.Slug,
		Subject:      claims.Subject,
		Provisioned:  provisioned,
		Client:       savedState.Client,
		LoopbackPort: savedState.LoopbackPort,
		Origin:       savedState.Origin,
	}

	if isDesktop {
		rawDesktopCode, expAt, cErr := s.createDesktopExchangeCode(ctx, loginRes.Org.ID, loginRes.User.ID, savedState.Origin, savedState.DesktopCodeChallenge, row.Slug)
		if cErr != nil {
			return OIDCCallbackResult{}, cErr
		}
		out.DesktopCode = rawDesktopCode
		out.DesktopCodeExpiresAt = expAt
	}

	return out, nil
}

// ExchangeDesktopCode atomically consumes a 60s desktop_oidc_code, verifies PKCE S256
// against the stored code_challenge, and issues a standard interactive session for Desktop.
func (s *OIDCService) ExchangeDesktopCode(ctx context.Context, code, codeVerifier, ip, userAgent string) (LoginResult, error) {
	if s == nil || s.authSvc == nil {
		return LoginResult{}, fmt.Errorf("%w: oidc auth service not initialized", ErrInvalidInput)
	}
	code = strings.TrimSpace(code)
	codeVerifier = strings.TrimSpace(codeVerifier)
	if code == "" || codeVerifier == "" {
		return LoginResult{}, ErrInvalidChallenge
	}

	ch, err := s.authSvc.ConsumeChallenge(ctx, ChallengeKindDesktopOIDCCode, code, "")
	if err != nil {
		return LoginResult{}, err
	}
	if ch.UserID == "" || !VerifyPKCES256(codeVerifier, ch.CodeChallenge) {
		return LoginResult{}, ErrUnauthorized
	}
	return s.authSvc.CreateSessionForUser(ctx, ch.UserID, ip, userAgent)
}

func (s *OIDCService) createDesktopExchangeCode(ctx context.Context, orgID, userID, origin, codeChallenge, providerSlug string) (string, time.Time, error) {
	if s.authSvc != nil {
		return s.authSvc.CreateChallenge(ctx, CreateChallengeInput{
			Kind:          ChallengeKindDesktopOIDCCode,
			OrgID:         orgID,
			UserID:        userID,
			Origin:        origin,
			CodeChallenge: codeChallenge,
			Payload: map[string]any{
				"provider_slug": providerSlug,
			},
			TTL: DefaultDesktopOIDCCodeTTL,
		})
	}
	rawCode, err := randomURLToken(24)
	if err != nil {
		return "", time.Time{}, err
	}
	exp := s.now().Add(DefaultDesktopOIDCCodeTTL)
	if s.pool != nil {
		payload, _ := json.Marshal(map[string]any{"provider_slug": providerSlug})
		if _, err := s.pool.Exec(ctx, `
			INSERT INTO auth_challenges (code_hash, kind, org_id, user_id, origin, code_challenge, payload, expires_at, created_at)
			VALUES ($1, $2, $3::uuid, $4::uuid, $5, $6, $7::jsonb, $8, $9)
		`, sha256Bytes(rawCode), ChallengeKindDesktopOIDCCode, orgID, userID, origin, codeChallenge, string(payload), exp, s.now()); err != nil {
			return "", time.Time{}, fmt.Errorf("auth/oidc: persist desktop exchange code: %w", err)
		}
	}
	return rawCode, exp, nil
}

func (s *OIDCService) storeState(ctx context.Context, orgID, state string, saved oidcAuthState) {
	if s.pool != nil {
		payloadBytes, err := json.Marshal(saved)
		if err == nil {
			var orgArg any
			if strings.TrimSpace(orgID) != "" {
				orgArg = orgID
			}
			if _, dbErr := s.pool.Exec(ctx, `
				INSERT INTO auth_challenges (code_hash, kind, org_id, origin, code_challenge, payload, expires_at, created_at)
				VALUES ($1, $2, $3::uuid, $4, $5, $6::jsonb, $7, $8)
			`, sha256Bytes(state), ChallengeKindOIDCState, orgArg, saved.Origin, saved.DesktopCodeChallenge, string(payloadBytes), saved.ExpiresAt, s.now()); dbErr == nil {
				return
			}
		}
	}
	// Fallback to in-memory map when pool is nil or auth_challenges table is absent in isolated unit mocks.
	now := s.now()
	s.mu.Lock()
	s.pruneExpiredStatesLocked(now)
	if len(s.states) >= maxPendingOIDCStates {
		var oldestKey string
		var oldestExp time.Time
		for k, v := range s.states {
			if oldestKey == "" || v.ExpiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = v.ExpiresAt
			}
		}
		if oldestKey != "" {
			delete(s.states, oldestKey)
		}
	}
	s.states[state] = saved
	s.mu.Unlock()
}

func (s *OIDCService) consumeState(ctx context.Context, state string) (oidcAuthState, bool) {
	now := s.now()
	if s.pool != nil {
		var payloadBytes []byte
		err := s.pool.QueryRow(ctx, `
			UPDATE auth_challenges
			SET consumed_at = $2
			WHERE code_hash = $1
			  AND kind = $3
			  AND consumed_at IS NULL
			  AND expires_at > $2
			RETURNING payload
		`, sha256Bytes(state), now, ChallengeKindOIDCState).Scan(&payloadBytes)
		if err == nil {
			var saved oidcAuthState
			if json.Unmarshal(payloadBytes, &saved) == nil {
				return saved, true
			}
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	saved, exists := s.states[state]
	if !exists {
		return oidcAuthState{}, false
	}
	delete(s.states, state)
	if now.After(saved.ExpiresAt) {
		return oidcAuthState{}, false
	}
	return saved, true
}

func (s *OIDCService) pruneExpiredStatesLocked(now time.Time) {
	for k, v := range s.states {
		if now.After(v.ExpiresAt) {
			delete(s.states, k)
		}
	}
}

func (s *OIDCService) exchangeCode(ctx context.Context, tokenEndpoint, clientID, clientSecret, code, redirectURI, codeVerifier string) (string, error) {
	if err := s.validateOutboundURL(tokenEndpoint, "token_endpoint"); err != nil {
		return "", err
	}
	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("redirect_uri", redirectURI)
	form.Set("client_id", clientID)
	form.Set("code_verifier", codeVerifier)
	if clientSecret != "" {
		form.Set("client_secret", clientSecret)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", fmt.Errorf("auth/oidc: build token request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("auth/oidc: token exchange failed: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOIDCResponseBytes))
	if err != nil {
		return "", fmt.Errorf("auth/oidc: read token response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("%w: token endpoint returned HTTP %d", ErrOIDCInvalidToken, resp.StatusCode)
	}

	var tokenResp struct {
		IDToken          string `json:"id_token"`
		AccessToken      string `json:"access_token"`
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	if err := json.Unmarshal(body, &tokenResp); err != nil {
		return "", fmt.Errorf("%w: decode token response: %v", ErrOIDCInvalidToken, err)
	}
	if tokenResp.Error != "" {
		return "", fmt.Errorf("%w: idp error %s", ErrOIDCInvalidToken, tokenResp.Error)
	}
	if strings.TrimSpace(tokenResp.IDToken) == "" {
		return "", fmt.Errorf("%w: token response missing id_token", ErrOIDCInvalidToken)
	}
	return tokenResp.IDToken, nil
}

type jwtHeader struct {
	Alg  string          `json:"alg"`
	Kid  string          `json:"kid"`
	Typ  string          `json:"typ"`
	Crit json.RawMessage `json:"crit,omitempty"`
}

type oidcIDTokenClaims struct {
	Issuer            string          `json:"iss"`
	Subject           string          `json:"sub"`
	RawAudience       json.RawMessage `json:"aud"`
	AuthorizedParty   string          `json:"azp"`
	ExpiresAt         *int64          `json:"exp"`
	NotBefore         *int64          `json:"nbf"`
	IssuedAt          *int64          `json:"iat"`
	Nonce             string          `json:"nonce"`
	Email             string          `json:"email"`
	EmailVerified     bool            `json:"email_verified"`
	Name              string          `json:"name"`
	PreferredUsername string          `json:"preferred_username"`
	Locale            string          `json:"locale"`
	RawJSON           json.RawMessage `json:"-"`
}

func (s *OIDCService) verifyIDToken(ctx context.Context, doc OIDCDiscoveryDoc, clientID, expectedNonce, rawJWT string) (oidcIDTokenClaims, error) {
	parts := strings.Split(rawJWT, ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: malformed JWT compact serialization", ErrOIDCInvalidToken)
	}

	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: decode header: %v", ErrOIDCInvalidToken, err)
	}
	var hdr jwtHeader
	if err := json.Unmarshal(headerBytes, &hdr); err != nil {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: parse header: %v", ErrOIDCInvalidToken, err)
	}
	if len(strings.TrimSpace(string(hdr.Crit))) > 0 {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: unsupported or empty JWS critical header extension %s", ErrOIDCInvalidToken, string(hdr.Crit))
	}
	if hdr.Alg != "RS256" && hdr.Alg != "ES256" {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: unsupported JWS alg %q (only RS256 and ES256 are accepted)", ErrOIDCInvalidToken, hdr.Alg)
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: decode payload: %v", ErrOIDCInvalidToken, err)
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: decode signature: %v", ErrOIDCInvalidToken, err)
	}

	signingInput := []byte(parts[0] + "." + parts[1])
	if err := s.verifyJWSSignature(ctx, doc.JWKSURI, hdr, signingInput, sigBytes); err != nil {
		return oidcIDTokenClaims{}, err
	}

	var claims oidcIDTokenClaims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: parse claims: %v", ErrOIDCInvalidToken, err)
	}
	claims.RawJSON = payloadBytes

	// Validate iss (strict match against discovery issuer).
	if strings.TrimRight(strings.TrimSpace(claims.Issuer), "/") != strings.TrimRight(strings.TrimSpace(doc.Issuer), "/") {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: issuer mismatch", ErrOIDCInvalidToken)
	}
	// Validate sub.
	if strings.TrimSpace(claims.Subject) == "" {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: missing sub claim", ErrOIDCInvalidToken)
	}
	// Validate aud (and azp for multi-audience tokens).
	auds, err := parseAudienceClaim(claims.RawAudience)
	if err != nil || len(auds) == 0 {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: missing or invalid aud claim", ErrOIDCInvalidToken)
	}
	audMatched := false
	for _, a := range auds {
		if a == clientID {
			audMatched = true
			break
		}
	}
	if !audMatched {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: audience mismatch", ErrOIDCInvalidToken)
	}
	azp := strings.TrimSpace(claims.AuthorizedParty)
	if len(auds) > 1 && azp == "" {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: missing azp claim for multi-audience token", ErrOIDCInvalidToken)
	}
	if azp != "" && azp != clientID {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: azp mismatch", ErrOIDCInvalidToken)
	}

	// Validate exp, nbf, iat with bounded clock skew (OIDC Core §3.1.3.7 requires exp and iat).
	now := s.now()
	if claims.ExpiresAt == nil {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: missing exp claim", ErrOIDCInvalidToken)
	}
	expTime := time.Unix(*claims.ExpiresAt, 0).UTC()
	if now.After(expTime.Add(s.clockSkew)) {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: token expired", ErrOIDCInvalidToken)
	}
	if claims.NotBefore != nil {
		nbfTime := time.Unix(*claims.NotBefore, 0).UTC()
		if now.Add(s.clockSkew).Before(nbfTime) {
			return oidcIDTokenClaims{}, fmt.Errorf("%w: token not yet valid", ErrOIDCInvalidToken)
		}
	}
	if claims.IssuedAt == nil {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: missing iat claim", ErrOIDCInvalidToken)
	}
	iatTime := time.Unix(*claims.IssuedAt, 0).UTC()
	if iatTime.After(now.Add(s.clockSkew + 5*time.Minute)) {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: token iat is too far in the future", ErrOIDCInvalidToken)
	}

	// Validate nonce (constant-time equality).
	if expectedNonce == "" || claims.Nonce == "" || subtle.ConstantTimeCompare([]byte(claims.Nonce), []byte(expectedNonce)) != 1 {
		return oidcIDTokenClaims{}, fmt.Errorf("%w: nonce mismatch", ErrOIDCInvalidToken)
	}

	return claims, nil
}

func (s *OIDCService) verifyJWSSignature(ctx context.Context, jwksURI string, hdr jwtHeader, signingInput, sigBytes []byte) error {
	keys, err := s.fetchJWKS(ctx, jwksURI, false)
	if err != nil {
		return err
	}
	if verifyWithJWKS(keys, hdr, signingInput, sigBytes) {
		return nil
	}

	// On miss (e.g. IdP rotated signing keys), force a single cache refresh before failing.
	freshKeys, err := s.fetchJWKS(ctx, jwksURI, true)
	if err != nil {
		return err
	}
	if verifyWithJWKS(freshKeys, hdr, signingInput, sigBytes) {
		return nil
	}
	return fmt.Errorf("%w: signature verification failed", ErrOIDCInvalidToken)
}

func (s *OIDCService) fetchJWKS(ctx context.Context, jwksURI string, forceRefresh bool) ([]jwkKey, error) {
	if err := s.validateOutboundURL(jwksURI, "jwks_uri"); err != nil {
		return nil, err
	}
	now := s.now()
	s.mu.Lock()
	cached, hasCached := s.jwksCache[jwksURI]
	if !forceRefresh && hasCached && now.Before(cached.expiresAt) {
		keys := cached.keys
		s.mu.Unlock()
		return keys, nil
	}
	// Throttle repeated forceRefresh calls against an already-populated cache to prevent
	// forged/unknown-kid tokens from causing outbound JWKS DoS amplification.
	if forceRefresh && hasCached && now.Before(cached.expiresAt) &&
		!cached.lastForcedRefreshAt.IsZero() && now.Sub(cached.lastForcedRefreshAt) < s.jwksRefreshCooldown {
		keys := cached.keys
		s.mu.Unlock()
		return keys, nil
	}
	if flight, ok := s.jwksInflight[jwksURI]; ok {
		s.mu.Unlock()
		select {
		case <-flight.done:
			return flight.keys, flight.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if s.jwksInflight == nil {
		s.jwksInflight = make(map[string]*jwksFlight)
	}
	flight := &jwksFlight{done: make(chan struct{})}
	s.jwksInflight[jwksURI] = flight
	s.mu.Unlock()

	keys, fetchErr := s.fetchJWKSRemote(ctx, jwksURI)

	s.mu.Lock()
	if fetchErr == nil {
		finishNow := s.now()
		entry := cachedJWKS{
			keys:      keys,
			expiresAt: finishNow.Add(s.jwksTTL),
		}
		if forceRefresh && hasCached {
			entry.lastForcedRefreshAt = finishNow
		}
		s.jwksCache[jwksURI] = entry
	}
	flight.keys = keys
	flight.err = fetchErr
	delete(s.jwksInflight, jwksURI)
	close(flight.done)
	s.mu.Unlock()

	return keys, fetchErr
}

func (s *OIDCService) fetchJWKSRemote(ctx context.Context, jwksURI string) ([]jwkKey, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, jwksURI, nil)
	if err != nil {
		return nil, fmt.Errorf("auth/oidc: build jwks request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("auth/oidc: fetch jwks: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("auth/oidc: jwks endpoint returned HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOIDCResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("auth/oidc: read jwks response: %w", err)
	}

	var doc jwksDocument
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, fmt.Errorf("%w: decode jwks: %v", ErrOIDCInvalidToken, err)
	}
	return doc.Keys, nil
}

func verifyWithJWKS(keys []jwkKey, hdr jwtHeader, signingInput, sigBytes []byte) bool {
	digest := sha256.Sum256(signingInput)
	for _, k := range keys {
		if k.Use != "" && k.Use != "sig" {
			continue
		}
		if hdr.Kid != "" && k.Kid != "" && k.Kid != hdr.Kid {
			continue
		}
		if k.Alg != "" && k.Alg != hdr.Alg {
			continue
		}

		switch hdr.Alg {
		case "RS256":
			if k.Kty != "RSA" {
				continue
			}
			pub, err := parseRSAPublicKeyJWK(k)
			if err != nil {
				continue
			}
			if rsa.VerifyPKCS1v15(pub, crypto.SHA256, digest[:], sigBytes) == nil {
				return true
			}
		case "ES256":
			if k.Kty != "EC" || k.Crv != "P-256" {
				continue
			}
			pub, err := parseECP256PublicKeyJWK(k)
			if err != nil {
				continue
			}
			if verifyES256RawSignature(pub, digest[:], sigBytes) {
				return true
			}
		}
	}
	return false
}

func parseRSAPublicKeyJWK(k jwkKey) (*rsa.PublicKey, error) {
	nBytes, err := base64.RawURLEncoding.DecodeString(k.N)
	if err != nil || len(nBytes) == 0 {
		return nil, errors.New("invalid RSA modulus")
	}
	eBytes, err := base64.RawURLEncoding.DecodeString(k.E)
	if err != nil || len(eBytes) == 0 || len(eBytes) > 8 {
		return nil, errors.New("invalid RSA exponent")
	}
	n := new(big.Int).SetBytes(nBytes)
	if n.BitLen() < 2048 {
		return nil, errors.New("RSA modulus too small")
	}
	eBig := new(big.Int).SetBytes(eBytes)
	if !eBig.IsInt64() {
		return nil, errors.New("RSA exponent overflow")
	}
	e := int(eBig.Int64())
	if e < 3 || e%2 == 0 {
		return nil, errors.New("invalid RSA public exponent")
	}
	return &rsa.PublicKey{N: n, E: e}, nil
}

func parseECP256PublicKeyJWK(k jwkKey) (*ecdsa.PublicKey, error) {
	xBytes, err := base64.RawURLEncoding.DecodeString(k.X)
	if err != nil || len(xBytes) == 0 || len(xBytes) > 32 {
		return nil, errors.New("invalid EC x coordinate")
	}
	yBytes, err := base64.RawURLEncoding.DecodeString(k.Y)
	if err != nil || len(yBytes) == 0 || len(yBytes) > 32 {
		return nil, errors.New("invalid EC y coordinate")
	}
	curve := elliptic.P256()
	x := new(big.Int).SetBytes(xBytes)
	y := new(big.Int).SetBytes(yBytes)
	if !curve.IsOnCurve(x, y) {
		return nil, errors.New("EC point not on P-256 curve")
	}
	return &ecdsa.PublicKey{Curve: curve, X: x, Y: y}, nil
}

// verifyES256RawSignature verifies RFC 7515 fixed-length 64-byte (r || s) ECDSA P-256 signatures.
func verifyES256RawSignature(pub *ecdsa.PublicKey, digest, sigBytes []byte) bool {
	if len(sigBytes) != 64 {
		return false
	}
	r := new(big.Int).SetBytes(sigBytes[:32])
	sVal := new(big.Int).SetBytes(sigBytes[32:])
	if r.Sign() <= 0 || sVal.Sign() <= 0 {
		return false
	}
	return ecdsa.Verify(pub, digest, r, sVal)
}

func parseAudienceClaim(raw json.RawMessage) ([]string, error) {
	if len(raw) == 0 {
		return nil, errors.New("empty aud")
	}
	var single string
	if err := json.Unmarshal(raw, &single); err == nil {
		if strings.TrimSpace(single) == "" {
			return nil, errors.New("empty aud string")
		}
		return []string{single}, nil
	}
	var multi []string
	if err := json.Unmarshal(raw, &multi); err == nil {
		out := make([]string, 0, len(multi))
		for _, v := range multi {
			if strings.TrimSpace(v) != "" {
				out = append(out, v)
			}
		}
		if len(out) == 0 {
			return nil, errors.New("empty aud array")
		}
		return out, nil
	}
	return nil, errors.New("unsupported aud json type")
}

func (s *OIDCService) resolveUserAndMaybeIssueSession(ctx context.Context, provider OIDCProvider, claims oidcIDTokenClaims, ip, userAgent string, issueSession bool) (LoginResult, bool, error) {
	now := s.now()
	sessionTTL := DefaultSessionTTL
	if s.authSvc != nil && s.authSvc.sessionTTL > 0 {
		sessionTTL = s.authSvc.sessionTTL
	}
	var (
		rawToken  string
		tokenHash []byte
		expiresAt time.Time
		err       error
	)
	if issueSession {
		rawToken, tokenHash, err = generateOpaqueToken("")
		if err != nil {
			return LoginResult{}, false, fmt.Errorf("auth/oidc: generate session token: %w", err)
		}
		expiresAt = now.Add(sessionTTL)
	}
	ipVal := parseNullableIP(ip)

	profileJSON, _ := json.Marshal(map[string]any{
		"iss":                claims.Issuer,
		"sub":                claims.Subject,
		"email":              claims.Email,
		"email_verified":     claims.EmailVerified,
		"name":               claims.Name,
		"preferred_username": claims.PreferredUsername,
		"provider_slug":      provider.Slug,
		"last_login_at":      now,
	})

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return LoginResult{}, false, fmt.Errorf("auth/oidc: begin tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Lookup existing external identity using microkernel user_identities(provider='oidc', tenant_key=slug, external_uid=sub).
	var (
		user        User
		org         Organization
		provisioned bool
	)
	err = tx.QueryRow(ctx, `
		SELECT
			`+userSelectColsAliased+`,
			o.id::text, o.slug, o.name, o.mode, o.base_currency, o.default_locale, o.default_timezone,
			o.settings, o.created_at, o.updated_at
		FROM user_identities ui
		JOIN users u ON u.id = ui.user_id
		JOIN organizations o ON o.id = u.org_id
		WHERE ui.provider = 'oidc'
		  AND ui.tenant_key = $1
		  AND ui.external_uid = $2
		LIMIT 1
	`, provider.Slug, claims.Subject).Scan(
		&user.ID, &user.OrgID, &user.DepartmentID, &user.Username, &user.Email, &user.DisplayName,
		&user.Role, &user.Locale, &user.Timezone, &user.Status, &user.AuthVersion,
		&user.MustChangePassword, &user.HasPassword, &user.Preferences,
		&user.MonthlyBudgetCents, &user.CreatedAt, &user.UpdatedAt,
		&org.ID, &org.Slug, &org.Name, &org.Mode, &org.BaseCurrency, &org.DefaultLocale, &org.DefaultTimezone,
		&org.Settings, &org.CreatedAt, &org.UpdatedAt,
	)

	switch {
	case err == nil:
		if user.Status != StatusActive {
			return LoginResult{}, false, ErrUserDisabled
		}
		if _, err := tx.Exec(ctx, `
			UPDATE user_identities
			SET profile = $3, updated_at = $4
			WHERE provider = 'oidc' AND tenant_key = $1 AND external_uid = $2
		`, provider.Slug, claims.Subject, profileJSON, now); err != nil {
			return LoginResult{}, false, fmt.Errorf("auth/oidc: update user identity profile: %w", err)
		}
	case errors.Is(err, pgx.ErrNoRows):
		// Load target organization for linkage / JIT provisioning.
		if orgErr := tx.QueryRow(ctx, `
			SELECT id::text, slug, name, mode, base_currency, default_locale, default_timezone, settings, created_at, updated_at
			FROM organizations
			WHERE id = $1
		`, provider.OrgID).Scan(
			&org.ID, &org.Slug, &org.Name, &org.Mode, &org.BaseCurrency,
			&org.DefaultLocale, &org.DefaultTimezone, &org.Settings, &org.CreatedAt, &org.UpdatedAt,
		); orgErr != nil {
			return LoginResult{}, false, fmt.Errorf("auth/oidc: load provider organization: %w", orgErr)
		}

		// Link to existing user in the same org ONLY when email is verified by the IdP.
		linkedExisting := false
		if claims.EmailVerified && strings.TrimSpace(claims.Email) != "" {
			emailLower := strings.ToLower(strings.TrimSpace(claims.Email))
			linkErr := scanUser(tx.QueryRow(ctx, `
				SELECT `+userSelectCols+`
				FROM users
				WHERE org_id = $1 AND lower(email) = $2
				LIMIT 1
			`, org.ID, emailLower), &user)
			if linkErr == nil {
				if user.Status != StatusActive {
					return LoginResult{}, false, ErrUserDisabled
				}
				linkedExisting = true
			} else if !errors.Is(linkErr, pgx.ErrNoRows) {
				return LoginResult{}, false, fmt.Errorf("auth/oidc: lookup user by verified email: %w", linkErr)
			}
		}

		if !linkedExisting {
			if !provider.AutoProvision {
				return LoginResult{}, false, ErrOIDCProvisionDisabled
			}
			username, uErr := allocateOIDCUsernameTx(ctx, tx, claims)
			if uErr != nil {
				return LoginResult{}, false, uErr
			}
			displayName := strings.TrimSpace(claims.Name)
			if displayName == "" {
				displayName = strings.TrimSpace(claims.PreferredUsername)
			}
			if displayName == "" {
				displayName = username
			}
			var email any
			if claims.EmailVerified {
				email = nullableEmail(claims.Email)
			}
			locale := strings.TrimSpace(claims.Locale)
			if locale == "" {
				locale = org.DefaultLocale
			}
			role := provider.DefaultRole
			if role == "" || role == RoleOwner {
				role = RoleMember
			}

			if insErr := scanUser(tx.QueryRow(ctx, `
				INSERT INTO users (org_id, username, email, display_name, role, locale, timezone, status, updated_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8)
				RETURNING `+userSelectCols+`
			`, org.ID, username, email, displayName, role, locale, org.DefaultTimezone, now), &user); insErr != nil {
				return LoginResult{}, false, mapPGError("jit provision oidc user", insErr)
			}

			if _, _, spaceErr := provisionPersonalSpaceTx(ctx, tx, org.ID, user, now); spaceErr != nil {
				return LoginResult{}, false, spaceErr
			}
			provisioned = true
		}

		if _, bindErr := tx.Exec(ctx, `
			INSERT INTO user_identities (user_id, provider, tenant_key, external_uid, profile, created_at, updated_at)
			VALUES ($1, 'oidc', $2, $3, $4, $5, $5)
			ON CONFLICT (provider, tenant_key, external_uid) DO UPDATE SET
				user_id = EXCLUDED.user_id,
				profile = EXCLUDED.profile,
				updated_at = EXCLUDED.updated_at
		`, user.ID, provider.Slug, claims.Subject, profileJSON, now); bindErr != nil {
			return LoginResult{}, false, mapPGError("bind oidc identity", bindErr)
		}
	default:
		return LoginResult{}, false, fmt.Errorf("auth/oidc: lookup user identity: %w", err)
	}

	var sessionID string
	if issueSession {
		if err := tx.QueryRow(ctx, `
			INSERT INTO auth_sessions (user_id, token_hash, ip_addr, user_agent, expires_at, last_seen_at, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $6)
			RETURNING id::text
		`, user.ID, tokenHash, ipVal, strings.TrimSpace(userAgent), expiresAt, now).Scan(&sessionID); err != nil {
			return LoginResult{}, false, fmt.Errorf("auth/oidc: insert auth session: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return LoginResult{}, false, fmt.Errorf("auth/oidc: commit oidc login tx: %w", err)
	}

	return LoginResult{
		SessionID:    sessionID,
		SessionToken: rawToken,
		ExpiresAt:    expiresAt,
		User:         user,
		Org:          org,
	}, provisioned, nil
}

func (s *OIDCService) loadProviderRow(ctx context.Context, slug string) (oidcProviderRow, error) {
	normSlug, err := normalizeOIDCSlug(slug)
	if err != nil {
		return oidcProviderRow{}, err
	}
	var row oidcProviderRow
	err = scanOIDCProviderRow(s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, slug, display_name, issuer_url, client_id,
		       client_secret_enc, scopes, auto_provision, default_role, enabled, created_at, updated_at
		FROM oidc_providers
		WHERE slug = $1
		LIMIT 1
	`, normSlug), &row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return oidcProviderRow{}, ErrNotFound
		}
		return oidcProviderRow{}, fmt.Errorf("auth/oidc: get provider: %w", err)
	}
	return row, nil
}

func scanOIDCProviderRow(row pgx.Row, out *oidcProviderRow) error {
	if err := row.Scan(
		&out.ID,
		&out.OrgID,
		&out.Slug,
		&out.DisplayName,
		&out.IssuerURL,
		&out.ClientID,
		&out.ClientSecretEnc,
		&out.Scopes,
		&out.AutoProvision,
		&out.DefaultRole,
		&out.Enabled,
		&out.CreatedAt,
		&out.UpdatedAt,
	); err != nil {
		return err
	}
	out.HasClientSecret = out.ClientSecretEnc != ""
	if out.Scopes == nil {
		out.Scopes = []string{"openid", "profile", "email"}
	}
	return nil
}

func allocateOIDCUsernameTx(ctx context.Context, tx pgx.Tx, claims oidcIDTokenClaims) (string, error) {
	base := deriveOIDCUsernameBase(claims)
	for attempt := 0; attempt < 8; attempt++ {
		candidate := base
		if attempt > 0 {
			suffix, err := randomHexSuffix(3)
			if err != nil {
				return "", fmt.Errorf("auth/oidc: generate username suffix: %w", err)
			}
			maxBase := 32 - 1 - len(suffix)
			if len(base) > maxBase {
				candidate = base[:maxBase]
			}
			candidate = candidate + "_" + suffix
		}
		var taken bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM users WHERE lower(username) = $1)`, candidate).Scan(&taken); err != nil {
			return "", fmt.Errorf("auth/oidc: check username availability: %w", err)
		}
		if !taken {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("%w: unable to allocate unique username", ErrConflict)
}

func deriveOIDCUsernameBase(claims oidcIDTokenClaims) string {
	candidates := []string{
		claims.PreferredUsername,
		strings.Split(strings.TrimSpace(claims.Email), "@")[0],
		claims.Name,
		"sso_" + claims.Subject,
	}
	for _, raw := range candidates {
		cleaned := sanitizeUsernameCandidate(raw)
		if usernameRe.MatchString(cleaned) {
			return cleaned
		}
	}
	sum := sha256.Sum256([]byte(claims.Issuer + ":" + claims.Subject))
	return fmt.Sprintf("sso_%x", sum[:6])
}

func sanitizeUsernameCandidate(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else if r == ' ' {
			b.WriteRune('_')
		}
	}
	out := strings.TrimLeft(b.String(), "._-")
	if len(out) > 24 {
		out = out[:24]
	}
	if len(out) < 2 {
		return ""
	}
	return out
}

func normalizeOIDCSlug(raw string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if !oidcSlugRe.MatchString(s) {
		return "", fmt.Errorf("%w: oidc slug must match ^[a-z0-9][a-z0-9_-]{0,62}$", ErrInvalidInput)
	}
	return s, nil
}

func (s *OIDCService) validateOutboundURL(raw, field string) error {
	if s == nil || s.netsecPolicy == nil {
		return nil
	}
	if _, err := s.netsecPolicy.ValidateURL(strings.TrimSpace(raw)); err != nil {
		return fmt.Errorf("auth/oidc: %s rejected: %w", field, err)
	}
	return nil
}

func normalizeOIDCURL(raw, field string) (string, error) {
	s := strings.TrimSpace(raw)
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", fmt.Errorf("%w: %s must be a valid http or https URL", ErrInvalidInput, field)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w: %s must not contain userinfo", ErrInvalidInput, field)
	}
	if u.Fragment != "" || strings.Contains(s, "#") {
		return "", fmt.Errorf("%w: %s must not contain fragment", ErrInvalidInput, field)
	}
	return strings.TrimRight(u.String(), "/"), nil
}

func normalizeOIDCScopes(in []string) []string {
	if len(in) == 0 {
		return []string{"openid", "profile", "email"}
	}
	seen := make(map[string]struct{}, len(in)+1)
	out := make([]string, 0, len(in)+1)
	for _, raw := range in {
		for _, tok := range strings.Fields(raw) {
			if tok == "" {
				continue
			}
			if _, ok := seen[tok]; !ok {
				seen[tok] = struct{}{}
				out = append(out, tok)
			}
		}
	}
	if _, hasOpenID := seen["openid"]; !hasOpenID {
		out = append([]string{"openid"}, out...)
	}
	return out
}

func pkceChallengeS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func randomURLToken(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func randomHexSuffix(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", buf), nil
}
