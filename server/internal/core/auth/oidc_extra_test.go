package auth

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
	"strings"
	"sync/atomic"
	"testing"
	"time"

	fdcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
)

func makeRSAJWK(t *testing.T, pub *rsa.PublicKey, kid string) jwkKey {
	t.Helper()
	eBytes := big.NewInt(int64(pub.E)).Bytes()
	return jwkKey{
		Kty: "RSA",
		Use: "sig",
		Alg: "RS256",
		Kid: kid,
		N:   base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
		E:   base64.RawURLEncoding.EncodeToString(eBytes),
	}
}

func signRS256JWT(t *testing.T, priv *rsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	hdrBytes, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": kid})
	payBytes, _ := json.Marshal(claims)
	hdrEnc := base64.RawURLEncoding.EncodeToString(hdrBytes)
	payEnc := base64.RawURLEncoding.EncodeToString(payBytes)
	signingInput := hdrEnc + "." + payEnc
	sum := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatalf("rsa.SignPKCS1v15: %v", err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestOIDC_UnitVerificationAndHelpers(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 4, 4, 12, 0, 0, 0, time.UTC)

	rsaKey1, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key1: %v", err)
	}
	rsaKey2, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key2: %v", err)
	}
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ec key: %v", err)
	}

	var rotated atomic.Bool
	var jwksMode atomic.Int32 // 0=normal, 1=empty, 2=http500, 3=badjson
	var tokenMode atomic.Int32
	var discMode atomic.Int32

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			switch discMode.Load() {
			case 1:
				w.WriteHeader(http.StatusInternalServerError)
				return
			case 2:
				_, _ = w.Write([]byte(`{not-json`))
				return
			case 3:
				_ = json.NewEncoder(w).Encode(OIDCDiscoveryDoc{Issuer: srv.URL})
				return
			case 4:
				_ = json.NewEncoder(w).Encode(OIDCDiscoveryDoc{
					Issuer:                "https://wrong-issuer.example.com",
					AuthorizationEndpoint: srv.URL + "/auth",
					TokenEndpoint:         srv.URL + "/token",
					JWKSURI:               srv.URL + "/jwks",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(OIDCDiscoveryDoc{
				Issuer:                        srv.URL,
				AuthorizationEndpoint:         srv.URL + "/auth",
				TokenEndpoint:                 srv.URL + "/token",
				JWKSURI:                       srv.URL + "/jwks",
				UserInfoEndpoint:              srv.URL + "/userinfo",
				CodeChallengeMethodsSupported: []string{"S256"},
			})
		case "/jwks":
			switch jwksMode.Load() {
			case 1:
				_ = json.NewEncoder(w).Encode(jwksDocument{Keys: []jwkKey{}})
				return
			case 2:
				w.WriteHeader(http.StatusBadGateway)
				return
			case 3:
				_, _ = w.Write([]byte(`{bad-jwks`))
				return
			}
			keys := []jwkKey{
				{Kty: "RSA", Use: "enc", Kid: "enc-key"},
				makeRSAJWK(t, &rsaKey1.PublicKey, "k1"),
			}
			if rotated.Load() {
				keys = append(keys, makeRSAJWK(t, &rsaKey2.PublicKey, "k2"))
			}
			_ = json.NewEncoder(w).Encode(jwksDocument{Keys: keys})
		case "/token":
			switch tokenMode.Load() {
			case 1:
				w.WriteHeader(http.StatusBadRequest)
				return
			case 2:
				_, _ = w.Write([]byte(`{bad`))
				return
			case 3:
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant"})
				return
			case 4:
				_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "abc"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"id_token": "ok"})
		}
	}))
	defer srv.Close()

	oidcSvc := NewOIDCService(nil, nil, nil,
		WithOIDCHTTPClient(srv.Client()),
		WithOIDCClock(func() time.Time { return now }),
		WithOIDCJWKSTTL(5*time.Minute),
		WithOIDCDiscoveryTTL(5*time.Minute),
		WithOIDCClockSkew(30*time.Second),
	)

	// 1. TestDiscovery: nil receiver, valid, empty JWKS, JWKS error, discovery error.
	var nilOIDC *OIDCService
	if res := nilOIDC.TestDiscovery(ctx, srv.URL); res.OK || res.Error == "" {
		t.Fatalf("nil TestDiscovery = %+v", res)
	}
	resOK := oidcSvc.TestDiscovery(ctx, srv.URL)
	if !resOK.OK || !resOK.PKCES256Supported || resOK.JWKSKeyCount != 2 {
		t.Fatalf("TestDiscovery OK = %+v", resOK)
	}
	jwksMode.Store(1)
	resEmptyJWKS := oidcSvc.TestDiscovery(ctx, srv.URL)
	if resEmptyJWKS.OK || !strings.Contains(resEmptyJWKS.Error, "zero usable") {
		t.Fatalf("TestDiscovery empty JWKS = %+v", resEmptyJWKS)
	}
	jwksMode.Store(2)
	resJWKS502 := oidcSvc.TestDiscovery(ctx, srv.URL)
	if resJWKS502.OK || !strings.Contains(resJWKS502.Error, "502") {
		t.Fatalf("TestDiscovery 502 JWKS = %+v", resJWKS502)
	}
	jwksMode.Store(3)
	if _, err := oidcSvc.fetchJWKS(ctx, srv.URL+"/jwks", true); !errors.Is(err, ErrOIDCInvalidToken) {
		t.Fatalf("fetchJWKS bad json err = %v, want ErrOIDCInvalidToken", err)
	}
	jwksMode.Store(0)

	// Discover error branches.
	for _, mode := range []int32{1, 2, 3, 4} {
		discMode.Store(mode)
		oidcSvc.mu.Lock()
		delete(oidcSvc.discoveryCache, srv.URL)
		oidcSvc.mu.Unlock()
		if _, err := oidcSvc.Discover(ctx, srv.URL); err == nil {
			t.Fatalf("Discover(mode=%d) expected error", mode)
		}
	}
	discMode.Store(0)
	doc, err := oidcSvc.Discover(ctx, srv.URL)
	if err != nil {
		t.Fatalf("Discover normal: %v", err)
	}

	// 2. exchangeCode error branches.
	for _, mode := range []int32{1, 2, 3, 4} {
		tokenMode.Store(mode)
		if _, err := oidcSvc.exchangeCode(ctx, doc.TokenEndpoint, "cid", "sec", "code", "https://cb", "ver"); !errors.Is(err, ErrOIDCInvalidToken) {
			t.Fatalf("exchangeCode(mode=%d) err = %v, want ErrOIDCInvalidToken", mode, err)
		}
	}
	tokenMode.Store(0)

	// 3. verifyIDToken error branches & JWKS rotation refresh.
	for _, badJWT := range []string{
		"not-a-jwt",
		"!!!.bbb.ccc",
		base64.RawURLEncoding.EncodeToString([]byte(`{bad`)) + ".bbb.ccc",
		base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256"}`)) + ".bbb.ccc",
		base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`)) + ".!!!.ccc",
		base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`)) + "." + base64.RawURLEncoding.EncodeToString([]byte(`{}`)) + ".!!!",
	} {
		if _, err := oidcSvc.verifyIDToken(ctx, doc, "cid", "nonce", badJWT); !errors.Is(err, ErrOIDCInvalidToken) {
			t.Fatalf("verifyIDToken(%q) err = %v, want ErrOIDCInvalidToken", badJWT, err)
		}
	}

	// Prime JWKS cache with k1 only, then enable k2 on server -> verifyJWSSignature forces refresh and succeeds!
	if _, err := oidcSvc.fetchJWKS(ctx, doc.JWKSURI, true); err != nil {
		t.Fatalf("prime JWKS: %v", err)
	}
	rotated.Store(true)
	validClaims := func(override map[string]any) map[string]any {
		m := map[string]any{
			"iss":   srv.URL,
			"sub":   "sub-123",
			"aud":   []string{"other-client", "cid"},
			"azp":   "cid",
			"exp":   now.Add(5 * time.Minute).Unix(),
			"nbf":   now.Add(-time.Minute).Unix(),
			"iat":   now.Unix(),
			"nonce": "n1",
		}
		for k, v := range override {
			if v == nil {
				delete(m, k)
			} else {
				m[k] = v
			}
		}
		return m
	}
	tokRotated := signRS256JWT(t, rsaKey2, "k2", validClaims(nil))
	if cl, err := oidcSvc.verifyIDToken(ctx, doc, "cid", "n1", tokRotated); err != nil || cl.Subject != "sub-123" {
		t.Fatalf("verifyIDToken after JWKS key rotation failed: claims=%+v err=%v", cl, err)
	}

	// Claims failure checks: iss mismatch, missing sub, missing aud, wrong aud, missing exp, expired, future nbf, future iat, wrong nonce.
	claimCases := []struct {
		name     string
		override map[string]any
	}{
		{"iss_mismatch", map[string]any{"iss": "https://evil.example.com"}},
		{"missing_sub", map[string]any{"sub": ""}},
		{"missing_aud", map[string]any{"aud": nil}},
		{"aud_mismatch", map[string]any{"aud": "other"}},
		{"missing_exp", map[string]any{"exp": nil}},
		{"expired", map[string]any{"exp": now.Add(-2 * time.Minute).Unix()}},
		{"future_nbf", map[string]any{"nbf": now.Add(5 * time.Minute).Unix()}},
		{"future_iat", map[string]any{"iat": now.Add(10 * time.Minute).Unix()}},
		{"nonce_mismatch", map[string]any{"nonce": "wrong"}},
	}
	for _, tc := range claimCases {
		tok := signRS256JWT(t, rsaKey1, "k1", validClaims(tc.override))
		if _, err := oidcSvc.verifyIDToken(ctx, doc, "cid", "n1", tok); !errors.Is(err, ErrOIDCInvalidToken) {
			t.Errorf("verifyIDToken(%s) err = %v, want ErrOIDCInvalidToken", tc.name, err)
		}
	}

	// 4. JWK parsing & signature verification error branches.
	if _, err := parseRSAPublicKeyJWK(jwkKey{N: "!!!", E: "AQAB"}); err == nil {
		t.Fatalf("expected invalid RSA N error")
	}
	if _, err := parseRSAPublicKeyJWK(jwkKey{N: makeRSAJWK(t, &rsaKey1.PublicKey, "").N, E: "!!!"}); err == nil {
		t.Fatalf("expected invalid RSA E error")
	}
	if _, err := parseRSAPublicKeyJWK(jwkKey{N: makeRSAJWK(t, &rsaKey1.PublicKey, "").N, E: base64.RawURLEncoding.EncodeToString([]byte{2})}); err == nil {
		t.Fatalf("expected even RSA exponent error")
	}
	if _, err := parseECP256PublicKeyJWK(jwkKey{X: "!!!", Y: "AA"}); err == nil {
		t.Fatalf("expected invalid EC X error")
	}
	if _, err := parseECP256PublicKeyJWK(jwkKey{X: base64.RawURLEncoding.EncodeToString([]byte{1}), Y: "!!!"}); err == nil {
		t.Fatalf("expected invalid EC Y error")
	}
	if _, err := parseECP256PublicKeyJWK(jwkKey{X: base64.RawURLEncoding.EncodeToString([]byte{1}), Y: base64.RawURLEncoding.EncodeToString([]byte{1})}); err == nil {
		t.Fatalf("expected off-curve EC point error")
	}
	if verifyES256RawSignature(&ecKey.PublicKey, make([]byte, 32), []byte("short")) {
		t.Fatalf("expected short ES256 sig to fail")
	}
	if verifyES256RawSignature(&ecKey.PublicKey, make([]byte, 32), make([]byte, 64)) {
		t.Fatalf("expected all-zero ES256 sig to fail")
	}

	// parseAudienceClaim edge cases
	if _, err := parseAudienceClaim(nil); err == nil {
		t.Fatalf("expected empty aud error")
	}
	if _, err := parseAudienceClaim(json.RawMessage(`""`)); err == nil {
		t.Fatalf("expected empty aud string error")
	}
	if _, err := parseAudienceClaim(json.RawMessage(`["  "]`)); err == nil {
		t.Fatalf("expected empty aud array error")
	}
	if _, err := parseAudienceClaim(json.RawMessage(`123`)); err == nil {
		t.Fatalf("expected numeric aud error")
	}

	// 5. In-memory storeState / consumeState / pruneExpiredStatesLocked fallback (pool == nil).
	oidcSvc.storeState(ctx, "", "st-exp", oidcAuthState{Slug: "okta", ExpiresAt: now.Add(-time.Second)})
	oidcSvc.storeState(ctx, "", "st-ok", oidcAuthState{Slug: "okta", Nonce: "n", ExpiresAt: now.Add(time.Minute)})
	// Storing st-ok pruned st-exp!
	oidcSvc.mu.Lock()
	_, hasExp := oidcSvc.states["st-exp"]
	oidcSvc.mu.Unlock()
	if hasExp {
		t.Fatalf("expected expired state st-exp to be pruned")
	}
	gotState, ok := oidcSvc.consumeState(ctx, "st-ok")
	if !ok || gotState.Slug != "okta" {
		t.Fatalf("consumeState(st-ok) = (%+v, %v)", gotState, ok)
	}
	if _, ok := oidcSvc.consumeState(ctx, "st-ok"); ok {
		t.Fatalf("expected state replay to fail")
	}
	oidcSvc.storeState(ctx, "", "st-expire-later", oidcAuthState{Slug: "okta", ExpiresAt: now.Add(10 * time.Second)})
	now = now.Add(20 * time.Second)
	if _, ok := oidcSvc.consumeState(ctx, "st-expire-later"); ok {
		t.Fatalf("expected expired in-memory state to fail consumeState")
	}

	// 6. Username derivation, sanitization, randomHexSuffix.
	if got := sanitizeUsernameCandidate("   ...Alice Smith Long Username Beyond Twenty Four Chars!!!"); len(got) != 24 || !strings.HasPrefix(got, "alice_smith") {
		t.Fatalf("sanitizeUsernameCandidate = %q", got)
	}
	if got := sanitizeUsernameCandidate("a"); got != "" {
		t.Fatalf("1-char candidate should return empty, got %q", got)
	}
	baseNonASCII := deriveOIDCUsernameBase(oidcIDTokenClaims{Issuer: "https://idp", Subject: "中文"})
	if !strings.HasPrefix(baseNonASCII, "sso_") {
		t.Fatalf("deriveOIDCUsernameBase non-ASCII = %q, want sso_*", baseNonASCII)
	}
	hexSuf, err := randomHexSuffix(3)
	if err != nil || len(hexSuf) != 6 {
		t.Fatalf("randomHexSuffix(3) = (%q, %v)", hexSuf, err)
	}
}

func TestOIDC_DesktopFlowDeleteProviderAndLegacyAAD_PG(t *testing.T) {
	pool := openIsolatedAuthPG(t)
	ctx := context.Background()

	vault, err := fdcrypto.NewVault(fdcrypto.VaultConfig{DataDir: t.TempDir(), DisableEnv: true})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}

	now := time.Date(2026, 4, 4, 15, 0, 0, 0, time.UTC)
	authSvc := NewService(pool, nil,
		WithClock(func() time.Time { return now }),
		WithRateLimitDisabled(),
	)
	t.Cleanup(func() { _ = authSvc.Close(context.Background()) })

	boot, err := authSvc.Bootstrap(ctx, BootstrapInput{
		OrgName:  "OIDC Desktop Org",
		Mode:     ModeEnterprise,
		Username: "owner_oidc",
		Password: "OwnerPassword!1",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	// Second org for cross-org DeleteProvider check.
	var otherOrgID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode) VALUES ('oidc-other-org', 'Other', 'enterprise') RETURNING id::text
	`).Scan(&otherOrgID); err != nil {
		t.Fatalf("insert other org: %v", err)
	}

	var nextSub, nextEmail, nextNonce string
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(OIDCDiscoveryDoc{
				Issuer:                        srv.URL,
				AuthorizationEndpoint:         srv.URL + "/auth",
				TokenEndpoint:                 srv.URL + "/token",
				JWKSURI:                       srv.URL + "/jwks",
				CodeChallengeMethodsSupported: []string{"S256"},
			})
		case "/jwks":
			_ = json.NewEncoder(w).Encode(jwksDocument{Keys: []jwkKey{makeRSAJWK(t, &rsaKey.PublicKey, "k1")}})
		case "/token":
			tok := signRS256JWT(t, rsaKey, "k1", map[string]any{
				"iss":                srv.URL,
				"sub":                nextSub,
				"aud":                "desktop-client-id",
				"exp":                now.Add(5 * time.Minute).Unix(),
				"iat":                now.Unix(),
				"nonce":              nextNonce,
				"email":              nextEmail,
				"email_verified":     true,
				"preferred_username": "owner_oidc", // collides with existing owner_oidc to exercise allocateOIDCUsernameTx suffix!
				"name":               "Desktop SSO User",
			})
			_ = json.NewEncoder(w).Encode(map[string]string{"id_token": tok})
		}
	}))
	defer srv.Close()

	oidcSvc := NewOIDCService(pool, authSvc, vault,
		WithOIDCHTTPClient(srv.Client()),
		WithOIDCClock(func() time.Time { return now }),
	)

	// UpsertProvider validation errors & vault required check.
	oidcNoVault := NewOIDCService(pool, authSvc, nil, WithOIDCHTTPClient(srv.Client()))
	if _, err := oidcNoVault.UpsertProvider(ctx, UpsertOIDCProviderInput{
		Slug:         "no-vault",
		IssuerURL:    srv.URL,
		ClientID:     "cid",
		ClientSecret: "secret",
	}); !errors.Is(err, ErrOIDCVaultRequired) {
		t.Fatalf("UpsertProvider without vault err = %v, want ErrOIDCVaultRequired", err)
	}
	if _, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{Slug: "BAD SLUG!", IssuerURL: srv.URL, ClientID: "cid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad slug err = %v", err)
	}
	if _, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{Slug: "ok", IssuerURL: "ftp://bad", ClientID: "cid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad issuer err = %v", err)
	}
	if _, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{Slug: "ok", IssuerURL: srv.URL, ClientID: ""}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty clientID err = %v", err)
	}
	if _, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{Slug: "ok", IssuerURL: srv.URL, ClientID: "cid", DefaultRole: RoleOwner}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("owner defaultRole err = %v", err)
	}
	if _, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{OrgID: "bad-uuid", Slug: "ok", IssuerURL: srv.URL, ClientID: "cid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad orgID err = %v", err)
	}

	// Create enabled provider with client_secret, then test ClearClientSecret & issuer change.
	prov, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{
		OrgID:        boot.Org.ID,
		Slug:         "corp-sso",
		IssuerURL:    srv.URL,
		ClientID:     "desktop-client-id",
		ClientSecret: "super-secret-value",
	})
	if err != nil || !prov.HasClientSecret || prov.DisplayName != "corp-sso" {
		t.Fatalf("UpsertProvider create: prov=%+v err=%v", prov, err)
	}

	// Create a disabled provider to cover all 4 ListProviders combinations.
	disabledFlag := false
	if _, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{
		OrgID:     boot.Org.ID,
		Slug:      "disabled-sso",
		IssuerURL: srv.URL,
		ClientID:  "cid-2",
		Enabled:   &disabledFlag,
	}); err != nil {
		t.Fatalf("UpsertProvider disabled: %v", err)
	}

	if _, err := oidcSvc.ListProviders(ctx, "bad-uuid", false); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListProviders(bad uuid) err = %v", err)
	}
	if allP, err := oidcSvc.ListProviders(ctx, "", false); err != nil || len(allP) != 2 {
		t.Fatalf("ListProviders(all) = (%d, %v), want 2", len(allP), err)
	}
	if enP, err := oidcSvc.ListProviders(ctx, "", true); err != nil || len(enP) != 1 {
		t.Fatalf("ListProviders(enabled global) = (%d, %v), want 1", len(enP), err)
	}
	if orgAll, err := oidcSvc.ListProviders(ctx, boot.Org.ID, false); err != nil || len(orgAll) != 2 {
		t.Fatalf("ListProviders(org all) = (%d, %v), want 2", len(orgAll), err)
	}
	if orgEn, err := oidcSvc.ListProviders(ctx, boot.Org.ID, true); err != nil || len(orgEn) != 1 {
		t.Fatalf("ListProviders(org enabled) = (%d, %v), want 1", len(orgEn), err)
	}

	// StartLoginWithOptions validation errors.
	if _, err := oidcSvc.StartLoginWithOptions(ctx, "disabled-sso", "https://app/cb", OIDCStartOptions{}); !errors.Is(err, ErrOIDCProviderDisabled) {
		t.Fatalf("StartLogin(disabled) err = %v, want ErrOIDCProviderDisabled", err)
	}
	if _, err := oidcSvc.StartLoginWithOptions(ctx, "corp-sso", "https://app/cb", OIDCStartOptions{Client: "mobile"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("StartLogin(bad client) err = %v", err)
	}
	if _, err := oidcSvc.StartLoginWithOptions(ctx, "corp-sso", "https://app/cb", OIDCStartOptions{Client: "desktop", LoopbackPort: 80, CodeChallenge: "ch"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("StartLogin(low port) err = %v", err)
	}
	if _, err := oidcSvc.StartLoginWithOptions(ctx, "corp-sso", "https://app/cb", OIDCStartOptions{Client: "desktop"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("StartLogin(desktop missing challenge) err = %v", err)
	}

	// Overwrite corp-sso's secret with legacy v1 RowAAD to exercise Expand-and-Contract decryption fallback!
	legacyEnc, err := vault.EncryptSecret([]byte("legacy-secret"), fdcrypto.RowAAD("oidc_providers", prov.ID, "client_secret_enc"))
	if err != nil {
		t.Fatalf("EncryptSecret legacy: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE oidc_providers SET client_secret_enc = $2 WHERE id = $1`, prov.ID, legacyEnc); err != nil {
		t.Fatalf("update legacy secret: %v", err)
	}

	// Full Desktop OIDC PKCE flow: StartLoginWithOptions -> HandleCallbackWithMeta -> ExchangeDesktopCode.
	desktopVerifier := "desktop-pkce-verifier-0123456789abcdef0123456"
	desktopChallenge := pkceChallengeS256(desktopVerifier)
	startRes, err := oidcSvc.StartLoginWithOptions(ctx, "corp-sso", "https://app.example.com/oidc/cb", OIDCStartOptions{
		Client:        "desktop",
		CodeChallenge: desktopChallenge,
		LoopbackPort:  18432,
		Origin:        "https://app.example.com/",
	})
	if err != nil {
		t.Fatalf("StartLoginWithOptions(desktop): %v", err)
	}
	// Extract nonce from authorization URL so mock IdP embeds matching nonce.
	parsedAuthURL, err := http.NewRequest(http.MethodGet, startRes.AuthorizationURL, nil)
	if err != nil {
		t.Fatalf("parse auth url: %v", err)
	}
	nextNonce = parsedAuthURL.URL.Query().Get("nonce")
	nextSub = "desktop-sub-001"
	nextEmail = "desktop.user@example.com"

	cbRes, err := oidcSvc.HandleCallbackWithMeta(ctx, "corp-sso", "auth-code-1", startRes.State, "https://app.example.com/oidc/cb", "198.51.100.40", "FDBaseDesktop/1.0")
	if err != nil {
		t.Fatalf("HandleCallbackWithMeta(desktop): %v", err)
	}
	if cbRes.DesktopCode == "" || cbRes.SessionToken != "" || cbRes.Client != "desktop" || cbRes.LoopbackPort != 18432 || !cbRes.Provisioned {
		t.Fatalf("unexpected desktop callback result: %+v", cbRes)
	}
	// Username collided with owner_oidc so allocateOIDCUsernameTx allocated owner_oidc_<hex>.
	if !strings.HasPrefix(cbRes.User.Username, "owner_oidc_") {
		t.Fatalf("expected suffixed username after collision, got %q", cbRes.User.Username)
	}

	// ExchangeDesktopCode error branches + valid exchange + single-use replay.
	if _, err := oidcNoVault.ExchangeDesktopCode(ctx, "", "", "", ""); !errors.Is(err, ErrInvalidChallenge) {
		t.Fatalf("ExchangeDesktopCode(empty) err = %v", err)
	}
	nilAuthOIDC := NewOIDCService(pool, nil, vault)
	if _, err := nilAuthOIDC.ExchangeDesktopCode(ctx, "code", "ver", "", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ExchangeDesktopCode(nil authSvc) err = %v", err)
	}

	// Wrong verifier consumes the code and returns ErrUnauthorized (anti-brute-force).
	badCode, _, err := oidcSvc.createDesktopExchangeCode(ctx, boot.Org.ID, cbRes.User.ID, "https://app.example.com", desktopChallenge, "corp-sso")
	if err != nil {
		t.Fatalf("createDesktopExchangeCode: %v", err)
	}
	if _, err := oidcSvc.ExchangeDesktopCode(ctx, badCode, "wrong-verifier", "127.0.0.1", "UA"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("ExchangeDesktopCode(wrong verifier) err = %v, want ErrUnauthorized", err)
	}

	// Direct DB path of createDesktopExchangeCode when authSvc is nil.
	directCode, _, err := nilAuthOIDC.createDesktopExchangeCode(ctx, boot.Org.ID, cbRes.User.ID, "https://app.example.com", desktopChallenge, "corp-sso")
	if err != nil || directCode == "" {
		t.Fatalf("createDesktopExchangeCode(nil authSvc) code=%q err=%v", directCode, err)
	}

	// Valid ExchangeDesktopCode issues a working interactive session; replay fails.
	deskLogin, err := oidcSvc.ExchangeDesktopCode(ctx, cbRes.DesktopCode, desktopVerifier, "198.51.100.40", "FDBaseDesktop/1.0")
	if err != nil {
		t.Fatalf("ExchangeDesktopCode(valid): %v", err)
	}
	if deskLogin.User.ID != cbRes.User.ID || deskLogin.SessionToken == "" {
		t.Fatalf("unexpected desktop login result: %+v", deskLogin)
	}
	if _, err := authSvc.AuthenticateSession(ctx, deskLogin.SessionToken); err != nil {
		t.Fatalf("AuthenticateSession(desktop): %v", err)
	}
	if _, err := oidcSvc.ExchangeDesktopCode(ctx, cbRes.DesktopCode, desktopVerifier, "198.51.100.40", "UA"); !errors.Is(err, ErrInvalidChallenge) {
		t.Fatalf("ExchangeDesktopCode(replay) err = %v, want ErrInvalidChallenge", err)
	}

	// ClearClientSecret & DeleteProvider tenant isolation.
	cleared, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{
		OrgID:             boot.Org.ID,
		Slug:              "corp-sso",
		IssuerURL:         srv.URL,
		ClientID:          "desktop-client-id",
		ClearClientSecret: true,
	})
	if err != nil || cleared.HasClientSecret {
		t.Fatalf("ClearClientSecret failed: prov=%+v err=%v", cleared, err)
	}

	if err := oidcSvc.DeleteProvider(ctx, "bad-uuid", "corp-sso"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteProvider(bad org) err = %v", err)
	}
	if err := oidcSvc.DeleteProvider(ctx, boot.Org.ID, "BAD SLUG!"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DeleteProvider(bad slug) err = %v", err)
	}
	// Cross-org delete must NOT delete another org's provider.
	if err := oidcSvc.DeleteProvider(ctx, otherOrgID, "corp-sso"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("DeleteProvider(cross org) err = %v, want ErrNotFound", err)
	}
	// Same-org delete succeeds; second delete returns ErrNotFound.
	if err := oidcSvc.DeleteProvider(ctx, boot.Org.ID, "corp-sso"); err != nil {
		t.Fatalf("DeleteProvider(same org): %v", err)
	}
	if err := oidcSvc.DeleteProvider(ctx, boot.Org.ID, "corp-sso"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("DeleteProvider(second) err = %v, want ErrNotFound", err)
	}
}
