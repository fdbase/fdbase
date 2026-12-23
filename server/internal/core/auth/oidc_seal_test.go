package auth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPKCE_RFC7636_StrictVerifierAndChallenge(t *testing.T) {
	valid43 := strings.Repeat("a", 43)
	valid128 := strings.Repeat("Z0-._~", 21) + "ab" // 128 chars
	if !VerifyPKCES256(valid43, pkceChallengeS256(valid43)) {
		t.Fatal("expected valid 43-char verifier to pass")
	}
	if !VerifyPKCES256(valid128, pkceChallengeS256(valid128)) {
		t.Fatal("expected valid 128-char verifier to pass")
	}

	// Length violations: 42 chars and 129 chars must fail.
	short42 := strings.Repeat("a", 42)
	long129 := strings.Repeat("a", 129)
	if VerifyPKCES256(short42, pkceChallengeS256(short42)) {
		t.Fatal("42-char verifier must be rejected per RFC 7636 §4.1")
	}
	if VerifyPKCES256(long129, pkceChallengeS256(long129)) {
		t.Fatal("129-char verifier must be rejected per RFC 7636 §4.1")
	}

	// No whitespace trimming allowed.
	validCh := pkceChallengeS256(valid43)
	if VerifyPKCES256(" "+valid43, validCh) || VerifyPKCES256(valid43+"\n", validCh) {
		t.Fatal("whitespace-padded verifier must be rejected")
	}
	if VerifyPKCES256(valid43, " "+validCh) || VerifyPKCES256(valid43, validCh+" ") {
		t.Fatal("whitespace-padded challenge must be rejected")
	}

	// Disallowed characters in verifier (+, /, =, space, !).
	for _, bad := range []string{
		strings.Repeat("a", 42) + "+",
		strings.Repeat("a", 42) + "/",
		strings.Repeat("a", 42) + "=",
		strings.Repeat("a", 42) + "!",
		strings.Repeat("a", 42) + " ",
	} {
		if VerifyPKCES256(bad, pkceChallengeS256(bad)) {
			t.Fatalf("verifier with invalid charset %q must be rejected", bad)
		}
	}

	// Invalid challenge length / chars.
	if isValidPKCES256Challenge("short") {
		t.Fatal("short challenge must be rejected")
	}
	if isValidPKCES256Challenge(strings.Repeat("a", 42) + "=") {
		t.Fatal("padded challenge with '=' must be rejected")
	}
	if !isValidPKCES256Challenge(validCh) {
		t.Fatalf("valid S256 challenge %q rejected", validCh)
	}
}

func TestOIDC_RFC7515_EmptyCrit_MultiAudAzp_RequiredIat_JWKSThrottle_URLHardening(t *testing.T) {
	// 1. normalizeOIDCURL must reject userinfo and #fragment.
	for _, badURL := range []string{
		"https://user:pass@idp.example.com",
		"https://user@idp.example.com/cb",
		"https://idp.example.com/cb#frag",
		"https://idp.example.com/cb#",
	} {
		if _, err := normalizeOIDCURL(badURL, "redirect_uri"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("normalizeOIDCURL(%q) err = %v, want ErrInvalidInput", badURL, err)
		}
	}

	// 2. Setup local JWKS server + RSA key.
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa: %v", err)
	}
	var jwksHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/jwks" {
			jwksHits.Add(1)
			time.Sleep(15 * time.Millisecond) // widen window to exercise singleflight
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(jwksDocument{Keys: []jwkKey{makeRSAJWK(t, &rsaKey.PublicKey, "k1")}})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	now := time.Now().UTC().Truncate(time.Second)
	svc := NewOIDCService(nil, nil, nil,
		WithOIDCHTTPClient(srv.Client()),
		WithOIDCClock(func() time.Time { return now }),
	)
	doc := OIDCDiscoveryDoc{Issuer: srv.URL, JWKSURI: srv.URL + "/jwks"}
	ctx := context.Background()

	// 2a. Empty "crit": [] MUST be rejected per RFC 7515 §4.1.11.
	hdrRaw, _ := json.Marshal(map[string]any{"alg": "RS256", "kid": "k1", "typ": "JWT", "crit": []string{}})
	payRaw, _ := json.Marshal(map[string]any{
		"iss":   srv.URL,
		"sub":   "u1",
		"aud":   "cid",
		"exp":   now.Add(5 * time.Minute).Unix(),
		"iat":   now.Unix(),
		"nonce": "n1",
	})
	emptyCritTok := base64.RawURLEncoding.EncodeToString(hdrRaw) + "." + base64.RawURLEncoding.EncodeToString(payRaw) + ".fakesig"
	if _, err := svc.verifyIDToken(ctx, doc, "cid", "n1", emptyCritTok); !errors.Is(err, ErrOIDCInvalidToken) {
		t.Fatalf("empty crit:[] must fail with ErrOIDCInvalidToken, got %v", err)
	}

	// 2b. Multi-aud without azp MUST be rejected per OIDC Core §3.1.3.7.
	tokMultiAudNoAzp := signRS256JWT(t, rsaKey, "k1", map[string]any{
		"iss":   srv.URL,
		"sub":   "u1",
		"aud":   []string{"cid", "other-client"},
		"exp":   now.Add(5 * time.Minute).Unix(),
		"iat":   now.Unix(),
		"nonce": "n1",
	})
	if _, err := svc.verifyIDToken(ctx, doc, "cid", "n1", tokMultiAudNoAzp); !errors.Is(err, ErrOIDCInvalidToken) {
		t.Fatalf("multi-aud without azp must fail with ErrOIDCInvalidToken, got %v", err)
	}

	// 2c. Missing iat MUST be rejected per OIDC Core §3.1.3.7.
	tokNoIat := signRS256JWT(t, rsaKey, "k1", map[string]any{
		"iss":   srv.URL,
		"sub":   "u1",
		"aud":   "cid",
		"exp":   now.Add(5 * time.Minute).Unix(),
		"nonce": "n1",
	})
	if _, err := svc.verifyIDToken(ctx, doc, "cid", "n1", tokNoIat); !errors.Is(err, ErrOIDCInvalidToken) {
		t.Fatalf("missing iat must fail with ErrOIDCInvalidToken, got %v", err)
	}

	// 2d. JWKS forceRefresh throttling + singleflight under concurrent bad signatures.
	hitsBefore := jwksHits.Load() // 1 from initial prime above
	forgedKey, _ := rsa.GenerateKey(rand.Reader, 2048)
	forgedTok := signRS256JWT(t, forgedKey, "unknown-kid", map[string]any{
		"iss":   srv.URL,
		"sub":   "attacker",
		"aud":   "cid",
		"exp":   now.Add(5 * time.Minute).Unix(),
		"iat":   now.Unix(),
		"nonce": "n1",
	})
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = svc.verifyIDToken(ctx, doc, "cid", "n1", forgedTok)
		}()
	}
	wg.Wait()
	hitsAfterBurst := jwksHits.Load()
	if hitsAfterBurst-hitsBefore > 1 {
		t.Fatalf("singleflight/throttle failed: 16 concurrent forged tokens triggered %d JWKS fetches (want <= 1)", hitsAfterBurst-hitsBefore)
	}
	// Follow-up forged requests within cooldown must trigger 0 extra JWKS fetches.
	for i := 0; i < 5; i++ {
		_, _ = svc.verifyIDToken(ctx, doc, "cid", "n1", forgedTok)
	}
	if jwksHits.Load() != hitsAfterBurst {
		t.Fatalf("JWKS forceRefresh not throttled: hits grew from %d to %d", hitsAfterBurst, jwksHits.Load())
	}
}

func TestOIDC_JITProvision_DoesNotPersistUnverifiedEmail(t *testing.T) {
	pool := openIsolatedAuthPG(t)
	ctx := context.Background()
	authSvc := NewService(pool, nil, WithRateLimitDisabled())
	t.Cleanup(func() { _ = authSvc.Close(context.Background()) })
	boot, err := authSvc.Bootstrap(ctx, BootstrapInput{
		OrgName:  "Unverified Email Org",
		Mode:     ModeEnterprise,
		Username: "owner_unver",
		Password: "StrongPassword123!",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	var nextNonce string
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
				"sub":                "unverified-email-sub",
				"aud":                "cid-unver",
				"exp":                now.Add(15 * time.Minute).Unix(),
				"iat":                now.Unix(),
				"nonce":              nextNonce,
				"email":              "spoofed.ceo@enterprise.test",
				"email_verified":     false,
				"name":               "Unverified User",
				"preferred_username": "unverified_user",
			})
			_ = json.NewEncoder(w).Encode(map[string]string{"id_token": tok})
		}
	}))
	defer srv.Close()

	oidcSvc := NewOIDCService(pool, authSvc, nil,
		WithOIDCHTTPClient(srv.Client()),
		WithOIDCClock(func() time.Time { return now }),
	)
	autoProv := true
	enabled := true
	if _, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{
		OrgID:         boot.Org.ID,
		Slug:          "unver-sso",
		DisplayName:   "Unver SSO",
		IssuerURL:     srv.URL,
		ClientID:      "cid-unver",
		AutoProvision: &autoProv,
		Enabled:       &enabled,
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}

	// Verify StartLoginWithOptions rejects non-43-char desktop PKCE challenge.
	if _, err := oidcSvc.StartLoginWithOptions(ctx, "unver-sso", "https://app.fdbase.test/cb", OIDCStartOptions{
		Client:        "desktop",
		CodeChallenge: "too-short-challenge",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for non-43-char desktop CodeChallenge, got %v", err)
	}

	startRes, err := oidcSvc.StartLogin(ctx, "unver-sso", "https://app.fdbase.test/api/v1/auth/oidc/callback")
	if err != nil {
		t.Fatalf("StartLogin: %v", err)
	}
	parsedReq, err := http.NewRequest(http.MethodGet, startRes.AuthorizationURL, nil)
	if err != nil {
		t.Fatalf("parse auth url: %v", err)
	}
	nextNonce = parsedReq.URL.Query().Get("nonce")

	cbRes, err := oidcSvc.HandleCallbackWithMeta(ctx, "unver-sso", "code-unverified", startRes.State, "https://app.fdbase.test/api/v1/auth/oidc/callback", "127.0.0.1", "test-agent")
	if err != nil {
		t.Fatalf("HandleCallbackWithMeta: %v", err)
	}
	if !cbRes.Provisioned {
		t.Fatal("expected JIT user provisioning")
	}
	if cbRes.User.Email != "" {
		t.Fatalf("unverified OIDC email MUST NOT be persisted on JIT insert, got %q", cbRes.User.Email)
	}
	var dbEmail *string
	if err := pool.QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, cbRes.User.ID).Scan(&dbEmail); err != nil {
		t.Fatalf("query persisted email: %v", err)
	}
	if dbEmail != nil && *dbEmail != "" {
		t.Fatalf("persisted user email = %q, want NULL when email_verified=false", *dbEmail)
	}
}
