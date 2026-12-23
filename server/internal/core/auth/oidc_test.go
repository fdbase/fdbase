package auth_test

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	fdcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
)

type mockOIDCIdP struct {
	server *httptest.Server

	rsaKey *rsa.PrivateKey
	rsaKid string
	ecKey  *ecdsa.PrivateKey
	ecKid  string

	mu                  sync.Mutex
	expectedClientID    string
	expectedSecret      string
	expectedChallenge   string
	nextTokenBuilder    func(nonce, clientID, issuer string) string
	discoveryHits       int
	jwksHits            int
	lastCodeVerifier    string
	lastClientSecret    string
	verifyPKCEOnToken   bool
	verifySecretOnToken bool
}

func newMockOIDCIdP(t *testing.T) *mockOIDCIdP {
	t.Helper()
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa2048 key: %v", err)
	}
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ecdsa p256 key: %v", err)
	}

	idp := &mockOIDCIdP{
		rsaKey:              rsaKey,
		rsaKid:              "rsa-key-1",
		ecKey:               ecKey,
		ecKid:               "ec-key-1",
		verifyPKCEOnToken:   true,
		verifySecretOnToken: true,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		idp.mu.Lock()
		idp.discoveryHits++
		issuer := idp.server.URL
		idp.mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":                 issuer,
			"authorization_endpoint": issuer + "/authorize",
			"token_endpoint":         issuer + "/token",
			"jwks_uri":               issuer + "/jwks.json",
		})
	})

	mux.HandleFunc("/jwks.json", func(w http.ResponseWriter, r *http.Request) {
		idp.mu.Lock()
		idp.jwksHits++
		rk := idp.rsaKey
		rkid := idp.rsaKid
		ek := idp.ecKey
		ekid := idp.ecKid
		idp.mu.Unlock()

		rsaJWK := map[string]any{
			"kty": "RSA",
			"use": "sig",
			"alg": "RS256",
			"kid": rkid,
			"n":   base64.RawURLEncoding.EncodeToString(rk.PublicKey.N.Bytes()),
			"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rk.PublicKey.E)).Bytes()),
		}
		ecJWK := map[string]any{
			"kty": "EC",
			"use": "sig",
			"alg": "ES256",
			"kid": ekid,
			"crv": "P-256",
			"x":   base64.RawURLEncoding.EncodeToString(pad32(ek.PublicKey.X.Bytes())),
			"y":   base64.RawURLEncoding.EncodeToString(pad32(ek.PublicKey.Y.Bytes())),
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []any{rsaJWK, ecJWK},
		})
	})

	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		code := r.FormValue("code")
		clientID := r.FormValue("client_id")
		clientSecret := r.FormValue("client_secret")
		codeVerifier := r.FormValue("code_verifier")

		idp.mu.Lock()
		idp.lastCodeVerifier = codeVerifier
		idp.lastClientSecret = clientSecret
		expClientID := idp.expectedClientID
		expSecret := idp.expectedSecret
		expChallenge := idp.expectedChallenge
		verifyPKCE := idp.verifyPKCEOnToken
		verifySecret := idp.verifySecretOnToken
		builder := idp.nextTokenBuilder
		issuer := idp.server.URL
		idp.mu.Unlock()

		if expClientID != "" && clientID != expClientID {
			http.Error(w, `{"error":"invalid_client"}`, http.StatusUnauthorized)
			return
		}
		if verifySecret && expSecret != "" && clientSecret != expSecret {
			http.Error(w, `{"error":"invalid_client"}`, http.StatusUnauthorized)
			return
		}
		if verifyPKCE && expChallenge != "" {
			sum := sha256.Sum256([]byte(codeVerifier))
			gotChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
			if gotChallenge != expChallenge {
				http.Error(w, `{"error":"invalid_grant","error_description":"pkce mismatch"}`, http.StatusBadRequest)
				return
			}
		}

		// Extract nonce from authorization code convention "code:<nonce>" for mock tests.
		nonce := strings.TrimPrefix(code, "code:")
		idToken := builder(nonce, clientID, issuer)

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": "mock-access-token",
			"token_type":   "Bearer",
			"id_token":     idToken,
		})
	})

	idp.server = httptest.NewServer(mux)
	t.Cleanup(idp.server.Close)
	return idp
}

func pad32(b []byte) []byte {
	if len(b) >= 32 {
		return b[len(b)-32:]
	}
	out := make([]byte, 32)
	copy(out[32-len(b):], b)
	return out
}

func signRS256JWT(t *testing.T, key *rsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	hdrBytes, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": kid})
	pldBytes, _ := json.Marshal(claims)
	h := base64.RawURLEncoding.EncodeToString(hdrBytes)
	p := base64.RawURLEncoding.EncodeToString(pldBytes)
	signingInput := h + "." + p
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatalf("sign RS256: %v", err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func signES256JWT(t *testing.T, key *ecdsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	hdrBytes, _ := json.Marshal(map[string]any{"alg": "ES256", "typ": "JWT", "kid": kid})
	pldBytes, _ := json.Marshal(claims)
	h := base64.RawURLEncoding.EncodeToString(hdrBytes)
	p := base64.RawURLEncoding.EncodeToString(pldBytes)
	signingInput := h + "." + p
	digest := sha256.Sum256([]byte(signingInput))
	rVal, sVal, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		t.Fatalf("sign ES256: %v", err)
	}
	sig := append(pad32(rVal.Bytes()), pad32(sVal.Bytes())...)
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func signNoneJWT(claims map[string]any) string {
	hdrBytes, _ := json.Marshal(map[string]any{"alg": "none", "typ": "JWT"})
	pldBytes, _ := json.Marshal(claims)
	return base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(pldBytes) + ".fake"
}

func TestOIDC_DiscoveryCaching(t *testing.T) {
	idp := newMockOIDCIdP(t)
	now := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	svc := auth.NewOIDCService(nil, nil, nil,
		auth.WithOIDCHTTPClient(idp.server.Client()),
		auth.WithOIDCClock(func() time.Time { return now }),
		auth.WithOIDCDiscoveryTTL(5*time.Minute),
	)

	doc1, err := svc.Discover(context.Background(), idp.server.URL)
	if err != nil {
		t.Fatalf("Discover #1: %v", err)
	}
	if doc1.TokenEndpoint != idp.server.URL+"/token" || doc1.JWKSURI != idp.server.URL+"/jwks.json" {
		t.Fatalf("unexpected discovery doc: %+v", doc1)
	}

	// Second call within TTL must hit cache.
	if _, err := svc.Discover(context.Background(), idp.server.URL+"/"); err != nil {
		t.Fatalf("Discover #2: %v", err)
	}
	if idp.discoveryHits != 1 {
		t.Fatalf("expected 1 discovery hit due to caching, got %d", idp.discoveryHits)
	}

	// Advance clock past TTL -> refreshes.
	now = now.Add(6 * time.Minute)
	if _, err := svc.Discover(context.Background(), idp.server.URL); err != nil {
		t.Fatalf("Discover #3: %v", err)
	}
	if idp.discoveryHits != 2 {
		t.Fatalf("expected 2 discovery hits after TTL expiry, got %d", idp.discoveryHits)
	}
}

func TestOIDC_PG17_EndToEnd_RS256_ES256_SecurityGuards(t *testing.T) {
	pool := openTestPG(t)
	ctx := context.Background()

	// EnsureOIDCSchema must be idempotent.
	if err := auth.EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureOIDCSchema #1: %v", err)
	}
	if err := auth.EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureOIDCSchema #2: %v", err)
	}

	// Seed an isolated org so tests never collide with shared state.
	orgID := uuid.NewString()
	orgSlug := "oidc-org-" + orgID[:8]
	if _, err := pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1::uuid, $2, 'OIDC Enterprise Org', 'enterprise', 'USD', 'en', 'UTC')
	`, orgID, orgSlug); err != nil {
		t.Fatalf("insert test org: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM oidc_providers WHERE org_id = $1::uuid`, orgID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM users WHERE org_id = $1::uuid`, orgID)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	vault, err := fdcrypto.NewVault(fdcrypto.VaultConfig{
		DataDir:    t.TempDir(),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}

	now := time.Date(2026, 12, 17, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	idp := newMockOIDCIdP(t)
	idp.expectedClientID = "fdbase-enterprise-client"
	idp.expectedSecret = "super-secret-oidc-client-value-991"

	authSvc := auth.NewService(pool, nil, auth.WithClock(clock))
	oidcSvc := auth.NewOIDCService(pool, authSvc, vault,
		auth.WithOIDCHTTPClient(idp.server.Client()),
		auth.WithOIDCClock(clock),
		auth.WithOIDCStateTTL(10*time.Minute),
		auth.WithOIDCClockSkew(30*time.Second),
	)

	slug := "okta-" + orgID[:8]
	autoProv := true
	enabled := true
	provider, err := oidcSvc.UpsertProvider(ctx, auth.UpsertOIDCProviderInput{
		OrgID:         orgID,
		Slug:          slug,
		DisplayName:   "Okta Enterprise",
		IssuerURL:     idp.server.URL,
		ClientID:      idp.expectedClientID,
		ClientSecret:  idp.expectedSecret,
		Scopes:        []string{"profile", "email"}, // openid must be auto-prepended
		AutoProvision: &autoProv,
		DefaultRole:   auth.RoleFDE,
		Enabled:       &enabled,
	})
	if err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	if !provider.HasClientSecret {
		t.Fatalf("expected HasClientSecret=true")
	}
	if len(provider.Scopes) < 3 || provider.Scopes[0] != "openid" {
		t.Fatalf("expected openid scope prepended, got %v", provider.Scopes)
	}

	// Verify Vault AAD ciphertext in DB and ensure DTO JSON never leaks secret plaintext.
	var storedCiphertext string
	if err := pool.QueryRow(ctx, `SELECT client_secret_enc FROM oidc_providers WHERE id = $1`, provider.ID).Scan(&storedCiphertext); err != nil {
		t.Fatalf("query stored ciphertext: %v", err)
	}
	if !strings.HasPrefix(storedCiphertext, fdcrypto.CiphertextPrefix) {
		t.Fatalf("expected enc:v1: ciphertext in DB, got %q", storedCiphertext)
	}
	if strings.Contains(storedCiphertext, idp.expectedSecret) {
		t.Fatalf("ciphertext unexpectedly contains plaintext secret")
	}
	dtoBytes, _ := json.Marshal(provider)
	if strings.Contains(string(dtoBytes), idp.expectedSecret) || strings.Contains(string(dtoBytes), storedCiphertext) {
		t.Fatalf("provider DTO leaked client secret: %s", string(dtoBytes))
	}

	// ListProviders must return non-nil slice containing our provider.
	listed, err := oidcSvc.ListProviders(ctx, orgID, true)
	if err != nil || len(listed) != 1 || listed[0].Slug != slug {
		t.Fatalf("ListProviders mismatch: len=%d err=%v", len(listed), err)
	}

	redirectURI := "https://fdbase.example.com/api/v1/auth/oidc/" + slug + "/callback"

	// Helper to run StartLogin and capture nonce & PKCE challenge from the authorization URL.
	startFlow := func() (auth.OIDCStartResult, string, string) {
		t.Helper()
		res, err := oidcSvc.StartLogin(ctx, slug, redirectURI)
		if err != nil {
			t.Fatalf("StartLogin: %v", err)
		}
		parsed, err := url.Parse(res.AuthorizationURL)
		if err != nil {
			t.Fatalf("parse authorization URL: %v", err)
		}
		q := parsed.Query()
		if q.Get("response_type") != "code" || q.Get("code_challenge_method") != "S256" {
			t.Fatalf("missing OIDC/PKCE params in %s", res.AuthorizationURL)
		}
		nonce := q.Get("nonce")
		challenge := q.Get("code_challenge")
		if nonce == "" || challenge == "" || q.Get("state") != res.State {
			t.Fatalf("incomplete start parameters: %v", q)
		}
		idp.mu.Lock()
		idp.expectedChallenge = challenge
		idp.mu.Unlock()
		return res, nonce, challenge
	}

	// 1. Happy path: RS256 + PKCE S256 + JIT user provisioning + FDBase Session Cookie verification.
	start1, nonce1, _ := startFlow()
	idp.mu.Lock()
	idp.nextTokenBuilder = func(nonce, clientID, issuer string) string {
		return signRS256JWT(t, idp.rsaKey, idp.rsaKid, map[string]any{
			"iss":                issuer,
			"sub":                "okta-sub-alice-001",
			"aud":                clientID,
			"exp":                now.Add(15 * time.Minute).Unix(),
			"iat":                now.Unix(),
			"nonce":              nonce,
			"email":              "alice.sso@enterprise.test",
			"email_verified":     true,
			"name":               "Alice Enterprise",
			"preferred_username": "alice.sso",
		})
	}
	idp.mu.Unlock()

	cb1, err := oidcSvc.HandleCallbackWithMeta(ctx, slug, "code:"+nonce1, start1.State, redirectURI, "10.0.0.5", "FDBaseTest/1.0")
	if err != nil {
		t.Fatalf("HandleCallback RS256: %v", err)
	}
	if !cb1.Provisioned {
		t.Fatalf("expected JIT Provisioned=true on first login")
	}
	if cb1.User.Role != auth.RoleFDE || cb1.User.Email != "alice.sso@enterprise.test" {
		t.Fatalf("unexpected provisioned user: %+v", cb1.User)
	}
	if cb1.SessionToken == "" {
		t.Fatalf("expected non-empty session token")
	}
	if idp.lastClientSecret != idp.expectedSecret {
		t.Fatalf("expected decrypted client_secret sent to token endpoint")
	}

	// Verify issued session token works seamlessly with FDBase core auth.Service + HTTP cookie middleware.
	principal, err := authSvc.AuthenticateSession(ctx, cb1.SessionToken)
	if err != nil {
		t.Fatalf("AuthenticateSession on OIDC-issued token: %v", err)
	}
	if principal.User.ID != cb1.User.ID || principal.AuthMethod != auth.AuthMethodCookie {
		t.Fatalf("unexpected authenticated principal: %+v", principal)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/auth/me", nil)
	auth.SetSessionCookie(rec, req, cb1.SessionToken, cb1.ExpiresAt)
	cookies := rec.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != auth.SessionCookieName || cookies[0].Value != cb1.SessionToken {
		t.Fatalf("unexpected session cookie: %+v", cookies)
	}

	// 2. Replay attack: reusing the same state MUST be hard-rejected.
	if _, err := oidcSvc.HandleCallback(ctx, slug, "code:"+nonce1, start1.State, redirectURI); !errors.Is(err, auth.ErrOIDCInvalidState) {
		t.Fatalf("expected ErrOIDCInvalidState on replayed state, got %v", err)
	}

	// 3. Second login for same sub reuses existing user (Provisioned=false) and works with ES256!
	start2, nonce2, _ := startFlow()
	idp.mu.Lock()
	idp.nextTokenBuilder = func(nonce, clientID, issuer string) string {
		return signES256JWT(t, idp.ecKey, idp.ecKid, map[string]any{
			"iss":   issuer,
			"sub":   "okta-sub-alice-001",
			"aud":   []string{clientID, "other-aud"},
			"azp":   clientID,
			"exp":   now.Add(10 * time.Minute).Unix(),
			"iat":   now.Unix(),
			"nonce": nonce,
			"email": "alice.sso@enterprise.test",
		})
	}
	idp.mu.Unlock()

	cb2, err := oidcSvc.HandleCallback(ctx, slug, "code:"+nonce2, start2.State, redirectURI)
	if err != nil {
		t.Fatalf("HandleCallback ES256 returning user: %v", err)
	}
	if cb2.Provisioned {
		t.Fatalf("expected Provisioned=false for existing OIDC identity")
	}
	if cb2.User.ID != cb1.User.ID {
		t.Fatalf("expected same user ID %s, got %s", cb1.User.ID, cb2.User.ID)
	}

	// 4. Security Guard: Wrong RSA signature MUST fail.
	rogueRSA, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rogue rsa: %v", err)
	}
	startBadSig, nonceBadSig, _ := startFlow()
	idp.mu.Lock()
	idp.nextTokenBuilder = func(nonce, clientID, issuer string) string {
		return signRS256JWT(t, rogueRSA, idp.rsaKid, map[string]any{
			"iss":   issuer,
			"sub":   "attacker-01",
			"aud":   clientID,
			"exp":   now.Add(10 * time.Minute).Unix(),
			"nonce": nonce,
		})
	}
	idp.mu.Unlock()
	if _, err := oidcSvc.HandleCallback(ctx, slug, "code:"+nonceBadSig, startBadSig.State, redirectURI); !errors.Is(err, auth.ErrOIDCInvalidToken) {
		t.Fatalf("expected ErrOIDCInvalidToken for forged signature, got %v", err)
	}

	// 5. Security Guard: Expired ID token MUST fail.
	startExp, nonceExp, _ := startFlow()
	idp.mu.Lock()
	idp.nextTokenBuilder = func(nonce, clientID, issuer string) string {
		return signRS256JWT(t, idp.rsaKey, idp.rsaKid, map[string]any{
			"iss":   issuer,
			"sub":   "expired-user",
			"aud":   clientID,
			"exp":   now.Add(-2 * time.Minute).Unix(),
			"nonce": nonce,
		})
	}
	idp.mu.Unlock()
	if _, err := oidcSvc.HandleCallback(ctx, slug, "code:"+nonceExp, startExp.State, redirectURI); !errors.Is(err, auth.ErrOIDCInvalidToken) {
		t.Fatalf("expected ErrOIDCInvalidToken for expired JWT, got %v", err)
	}

	// 6. Security Guard: Wrong nonce MUST fail.
	startBadNonce, nonceGood, _ := startFlow()
	idp.mu.Lock()
	idp.nextTokenBuilder = func(nonce, clientID, issuer string) string {
		return signRS256JWT(t, idp.rsaKey, idp.rsaKid, map[string]any{
			"iss":   issuer,
			"sub":   "nonce-mismatch-user",
			"aud":   clientID,
			"exp":   now.Add(10 * time.Minute).Unix(),
			"nonce": "tampered-nonce-value",
		})
	}
	idp.mu.Unlock()
	if _, err := oidcSvc.HandleCallback(ctx, slug, "code:"+nonceGood, startBadNonce.State, redirectURI); !errors.Is(err, auth.ErrOIDCInvalidToken) {
		t.Fatalf("expected ErrOIDCInvalidToken for wrong nonce, got %v", err)
	}

	// 7. Security Guard: alg=none downgrade MUST fail.
	startAlgNone, nonceAlgNone, _ := startFlow()
	idp.mu.Lock()
	idp.nextTokenBuilder = func(nonce, clientID, issuer string) string {
		return signNoneJWT(map[string]any{
			"iss":   issuer,
			"sub":   "alg-none-attacker",
			"aud":   clientID,
			"exp":   now.Add(10 * time.Minute).Unix(),
			"nonce": nonce,
		})
	}
	idp.mu.Unlock()
	if _, err := oidcSvc.HandleCallback(ctx, slug, "code:"+nonceAlgNone, startAlgNone.State, redirectURI); !errors.Is(err, auth.ErrOIDCInvalidToken) {
		t.Fatalf("expected ErrOIDCInvalidToken for alg=none, got %v", err)
	}

	// 8. Security Guard: Wrong aud MUST fail.
	startBadAud, nonceBadAud, _ := startFlow()
	idp.mu.Lock()
	idp.nextTokenBuilder = func(nonce, clientID, issuer string) string {
		return signRS256JWT(t, idp.rsaKey, idp.rsaKid, map[string]any{
			"iss":   issuer,
			"sub":   "wrong-aud-user",
			"aud":   "some-other-client-id",
			"exp":   now.Add(10 * time.Minute).Unix(),
			"nonce": nonce,
		})
	}
	idp.mu.Unlock()
	if _, err := oidcSvc.HandleCallback(ctx, slug, "code:"+nonceBadAud, startBadAud.State, redirectURI); !errors.Is(err, auth.ErrOIDCInvalidToken) {
		t.Fatalf("expected ErrOIDCInvalidToken for wrong aud, got %v", err)
	}

	// 9. Security Guard: auto_provision=false blocks unknown user.
	autoProvFalse := false
	if _, err := oidcSvc.UpsertProvider(ctx, auth.UpsertOIDCProviderInput{
		OrgID:         orgID,
		Slug:          slug,
		DisplayName:   "Okta Enterprise",
		IssuerURL:     idp.server.URL,
		ClientID:      idp.expectedClientID,
		AutoProvision: &autoProvFalse, // preserves existing encrypted client_secret!
		DefaultRole:   auth.RoleMember,
		Enabled:       &enabled,
	}); err != nil {
		t.Fatalf("UpsertProvider disable auto_provision: %v", err)
	}
	startNoJIT, nonceNoJIT, _ := startFlow()
	idp.mu.Lock()
	idp.nextTokenBuilder = func(nonce, clientID, issuer string) string {
		return signRS256JWT(t, idp.rsaKey, idp.rsaKid, map[string]any{
			"iss":   issuer,
			"sub":   "brand-new-blocked-sub",
			"aud":   clientID,
			"exp":   now.Add(10 * time.Minute).Unix(),
			"iat":   now.Unix(),
			"nonce": nonce,
			"email": "blocked@enterprise.test",
		})
	}
	idp.mu.Unlock()
	if _, err := oidcSvc.HandleCallback(ctx, slug, "code:"+nonceNoJIT, startNoJIT.State, redirectURI); !errors.Is(err, auth.ErrOIDCProvisionDisabled) {
		t.Fatalf("expected ErrOIDCProvisionDisabled, got %v", err)
	}

	// 10. Security Guard: expired state TTL MUST fail.
	startTTL, nonceTTL, _ := startFlow()
	now = now.Add(11 * time.Minute)
	if _, err := oidcSvc.HandleCallback(ctx, slug, "code:"+nonceTTL, startTTL.State, redirectURI); !errors.Is(err, auth.ErrOIDCInvalidState) {
		t.Fatalf("expected ErrOIDCInvalidState after TTL expiry, got %v", err)
	}
}
