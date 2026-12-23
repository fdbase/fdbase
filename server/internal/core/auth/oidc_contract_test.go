package auth

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeECJWKContract(pub *ecdsa.PublicKey, kid string) jwkKey {
	pad32 := func(b []byte) []byte {
		if len(b) >= 32 {
			return b[len(b)-32:]
		}
		out := make([]byte, 32)
		copy(out[32-len(b):], b)
		return out
	}
	return jwkKey{
		Kty: "EC",
		Use: "sig",
		Alg: "ES256",
		Kid: kid,
		Crv: "P-256",
		X:   base64.RawURLEncoding.EncodeToString(pad32(pub.X.Bytes())),
		Y:   base64.RawURLEncoding.EncodeToString(pad32(pub.Y.Bytes())),
	}
}

func signES256ContractJWT(t *testing.T, priv *ecdsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	pad32 := func(b []byte) []byte {
		if len(b) >= 32 {
			return b[len(b)-32:]
		}
		out := make([]byte, 32)
		copy(out[32-len(b):], b)
		return out
	}
	hdrBytes, _ := json.Marshal(map[string]any{"alg": "ES256", "typ": "JWT", "kid": kid})
	payBytes, _ := json.Marshal(claims)
	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(payBytes)
	sum := sha256.Sum256([]byte(signingInput))
	rVal, sVal, err := ecdsa.Sign(rand.Reader, priv, sum[:])
	if err != nil {
		t.Fatalf("ecdsa.Sign: %v", err)
	}
	sig := append(pad32(rVal.Bytes()), pad32(sVal.Bytes())...)
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func signHS256JWT(secret []byte, kid string, claims map[string]any) string {
	hdr := map[string]any{"alg": "HS256", "typ": "JWT"}
	if kid != "" {
		hdr["kid"] = kid
	}
	hdrBytes, _ := json.Marshal(hdr)
	payBytes, _ := json.Marshal(claims)
	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(payBytes)
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(signingInput))
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func signCustomHeaderRS256JWT(t *testing.T, priv *rsa.PrivateKey, hdr map[string]any, claims map[string]any) string {
	t.Helper()
	hdrBytes, _ := json.Marshal(hdr)
	payBytes, _ := json.Marshal(claims)
	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(payBytes)
	sum := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatalf("rsa.SignPKCS1v15: %v", err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

// ============================================================================
// 1. OIDC Discovery 1.0 Contract Suite
// ============================================================================

func TestOIDC_Contract_Discovery(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}

	var (
		mu       sync.Mutex
		discHits atomic.Int32
		docFn    func(base string) (int, []byte)
	)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			discHits.Add(1)
			mu.Lock()
			fn := docFn
			mu.Unlock()
			status, body := fn(srv.URL)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = w.Write(body)
		case "/jwks":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(jwksDocument{Keys: []jwkKey{makeRSAJWK(t, &rsaKey.PublicKey, "k1")}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	setDoc := func(status int, doc map[string]any) {
		mu.Lock()
		docFn = func(base string) (int, []byte) {
			cp := make(map[string]any, len(doc))
			for k, v := range doc {
				if s, ok := v.(string); ok {
					cp[k] = strings.ReplaceAll(s, "$BASE", base)
				} else {
					cp[k] = v
				}
			}
			b, _ := json.Marshal(cp)
			return status, b
		}
		mu.Unlock()
	}

	svc := NewOIDCService(nil, nil, nil,
		WithOIDCHTTPClient(srv.Client()),
		WithOIDCClock(func() time.Time { return now }),
		WithOIDCDiscoveryTTL(5*time.Minute),
	)

	// 1. Valid discovery + cache hit + trailing-slash canonicalization + TTL expiry refresh.
	setDoc(http.StatusOK, map[string]any{
		"issuer":                           "$BASE/",
		"authorization_endpoint":           "$BASE/authorize",
		"token_endpoint":                   "$BASE/token",
		"jwks_uri":                         "$BASE/jwks",
		"code_challenge_methods_supported": []string{"S256"},
	})
	doc, err := svc.Discover(ctx, srv.URL)
	if err != nil {
		t.Fatalf("Discover valid: %v", err)
	}
	if doc.TokenEndpoint != srv.URL+"/token" || doc.JWKSURI != srv.URL+"/jwks" {
		t.Fatalf("unexpected discovery doc: %+v", doc)
	}
	if _, err := svc.Discover(ctx, srv.URL+"/"); err != nil {
		t.Fatalf("Discover cached trailing slash: %v", err)
	}
	if discHits.Load() != 1 {
		t.Fatalf("expected 1 discovery hit with caching, got %d", discHits.Load())
	}
	now = now.Add(6 * time.Minute)
	if _, err := svc.Discover(ctx, srv.URL); err != nil {
		t.Fatalf("Discover after TTL expiry: %v", err)
	}
	if discHits.Load() != 2 {
		t.Fatalf("expected 2 discovery hits after TTL expiry, got %d", discHits.Load())
	}

	// 2. Malicious / malformed discovery documents MUST be rejected.
	badDocs := []struct {
		name   string
		status int
		doc    map[string]any
		wantIs error
	}{
		{
			name:   "http_500",
			status: http.StatusInternalServerError,
			doc:    map[string]any{"error": "down"},
		},
		{
			name:   "issuer_mismatch",
			status: http.StatusOK,
			doc: map[string]any{
				"issuer":                 "https://other-idp.example.com",
				"authorization_endpoint": "$BASE/authorize",
				"token_endpoint":         "$BASE/token",
				"jwks_uri":               "$BASE/jwks",
			},
			wantIs: ErrOIDCInvalidToken,
		},
		{
			name:   "missing_jwks_uri",
			status: http.StatusOK,
			doc: map[string]any{
				"issuer":                 "$BASE",
				"authorization_endpoint": "$BASE/authorize",
				"token_endpoint":         "$BASE/token",
			},
			wantIs: ErrOIDCInvalidToken,
		},
		{
			name:   "javascript_authorization_endpoint_xss",
			status: http.StatusOK,
			doc: map[string]any{
				"issuer":                 "$BASE",
				"authorization_endpoint": "javascript:alert(1)",
				"token_endpoint":         "$BASE/token",
				"jwks_uri":               "$BASE/jwks",
			},
			wantIs: ErrOIDCInvalidToken,
		},
		{
			name:   "file_token_endpoint",
			status: http.StatusOK,
			doc: map[string]any{
				"issuer":                 "$BASE",
				"authorization_endpoint": "$BASE/authorize",
				"token_endpoint":         "file:///etc/passwd",
				"jwks_uri":               "$BASE/jwks",
			},
			wantIs: ErrOIDCInvalidToken,
		},
		{
			name:   "data_jwks_uri",
			status: http.StatusOK,
			doc: map[string]any{
				"issuer":                 "$BASE",
				"authorization_endpoint": "$BASE/authorize",
				"token_endpoint":         "$BASE/token",
				"jwks_uri":               "data:application/json,{}",
			},
			wantIs: ErrOIDCInvalidToken,
		},
	}

	for _, tc := range badDocs {
		t.Run(tc.name, func(t *testing.T) {
			svc.mu.Lock()
			delete(svc.discoveryCache, srv.URL)
			svc.mu.Unlock()
			setDoc(tc.status, tc.doc)
			_, err := svc.Discover(ctx, srv.URL)
			if err == nil {
				t.Fatalf("Discover(%s) expected error, got nil", tc.name)
			}
			if tc.wantIs != nil && !errors.Is(err, tc.wantIs) {
				t.Fatalf("Discover(%s) err = %v, want %v", tc.name, err, tc.wantIs)
			}
		})
	}
}

// ============================================================================
// 2. PKCE S256 (RFC 7636) Contract Suite
// ============================================================================

func TestOIDC_Contract_PKCE_S256(t *testing.T) {
	// RFC 7636 Appendix B official test vector:
	const (
		rfcVerifier  = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
		rfcChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
	)
	if got := pkceChallengeS256(rfcVerifier); got != rfcChallenge {
		t.Fatalf("pkceChallengeS256 RFC 7636 vector = %q, want %q", got, rfcChallenge)
	}
	if !VerifyPKCES256(rfcVerifier, rfcChallenge) {
		t.Fatalf("VerifyPKCES256 failed on official RFC 7636 vector")
	}
	// Plain method (challenge == verifier) MUST fail S256 verification.
	if VerifyPKCES256(rfcVerifier, rfcVerifier) {
		t.Fatalf("VerifyPKCES256 must reject plain challenge == verifier")
	}
	// Wrong verifier / tampered challenge / empty inputs MUST fail.
	for _, tc := range [][2]string{
		{"", rfcChallenge},
		{rfcVerifier, ""},
		{"   ", rfcChallenge},
		{rfcVerifier + "x", rfcChallenge},
		{rfcVerifier, strings.ToLower(rfcChallenge)},
		{rfcVerifier, rfcChallenge + "="}, // base64url MUST be unpadded
	} {
		if VerifyPKCES256(tc[0], tc[1]) {
			t.Fatalf("VerifyPKCES256(%q, %q) unexpectedly succeeded", tc[0], tc[1])
		}
	}

	// Generated verifiers via randomURLToken(32) satisfy RFC 7636 length [43..128] & unpadded base64url charset.
	ver, err := randomURLToken(32)
	if err != nil {
		t.Fatalf("randomURLToken(32): %v", err)
	}
	if len(ver) != 43 || strings.ContainsAny(ver, "+/=") {
		t.Fatalf("generated PKCE verifier %q violates RFC 7636 format (len=%d)", ver, len(ver))
	}
	if !VerifyPKCES256(ver, pkceChallengeS256(ver)) {
		t.Fatalf("generated PKCE round-trip failed")
	}
}

// ============================================================================
// 3. JWKS Rotation + Claims + Algorithm Confusion + Weak RSA (<2048) Contract Suite
// ============================================================================

func TestOIDC_Contract_JWKS_Rotation_Claims_And_CryptoHardening(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	const (
		clientID = "fdbase-oidc-client"
		nonce    = "nonce-contract-0123456789"
		skew     = 30 * time.Second
	)

	rsaKey1, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa2048 #1: %v", err)
	}
	rsaKey2, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa2048 #2: %v", err)
	}
	rsaWeak1024, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatalf("generate rsa1024: %v", err)
	}
	ecKey1, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ec p256 #1: %v", err)
	}
	ecKey2, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ec p256 #2: %v", err)
	}

	var (
		mu       sync.RWMutex
		jwksHits atomic.Int32
		curKeys  []jwkKey
	)
	setJWKS := func(keys ...jwkKey) {
		mu.Lock()
		curKeys = append([]jwkKey(nil), keys...)
		mu.Unlock()
	}

	// Start with rsa-v1, ec-v1, a weak 1024-bit RSA key (MUST NEVER be accepted!), and an encryption-only key.
	weakJWK := jwkKey{
		Kty: "RSA",
		Use: "sig",
		Alg: "RS256",
		Kid: "rsa-weak-1024",
		N:   base64.RawURLEncoding.EncodeToString(rsaWeak1024.PublicKey.N.Bytes()),
		E:   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsaWeak1024.PublicKey.E)).Bytes()),
	}
	encOnlyJWK := makeRSAJWK(t, &rsaKey1.PublicKey, "rsa-enc-only")
	encOnlyJWK.Use = "enc"

	setJWKS(
		makeRSAJWK(t, &rsaKey1.PublicKey, "rsa-v1"),
		makeECJWKContract(&ecKey1.PublicKey, "ec-v1"),
		weakJWK,
		encOnlyJWK,
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/jwks" {
			jwksHits.Add(1)
			mu.RLock()
			keys := append([]jwkKey(nil), curKeys...)
			mu.RUnlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(jwksDocument{Keys: keys})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	doc := OIDCDiscoveryDoc{
		Issuer:                srv.URL,
		AuthorizationEndpoint: srv.URL + "/authorize",
		TokenEndpoint:         srv.URL + "/token",
		JWKSURI:               srv.URL + "/jwks",
	}

	svc := NewOIDCService(nil, nil, nil,
		WithOIDCHTTPClient(srv.Client()),
		WithOIDCClock(func() time.Time { return now }),
		WithOIDCJWKSTTL(15*time.Minute),
		WithOIDCClockSkew(skew),
	)

	baseClaims := func(overrides map[string]any) map[string]any {
		m := map[string]any{
			"iss":   srv.URL,
			"sub":   "user-sub-001",
			"aud":   clientID,
			"exp":   now.Add(10 * time.Minute).Unix(),
			"nbf":   now.Add(-1 * time.Minute).Unix(),
			"iat":   now.Unix(),
			"nonce": nonce,
		}
		for k, v := range overrides {
			if v == nil {
				delete(m, k)
			} else {
				m[k] = v
			}
		}
		return m
	}

	t.Run("JWKS_CacheHit_And_KeyRotation_KidMissRefresh", func(t *testing.T) {
		tokRSA1 := signRS256JWT(t, rsaKey1, "rsa-v1", baseClaims(nil))
		tokEC1 := signES256ContractJWT(t, ecKey1, "ec-v1", baseClaims(nil))

		if cl, err := svc.verifyIDToken(ctx, doc, clientID, nonce, tokRSA1); err != nil || cl.Subject != "user-sub-001" {
			t.Fatalf("verify rsa-v1: claims=%+v err=%v", cl, err)
		}
		if cl, err := svc.verifyIDToken(ctx, doc, clientID, nonce, tokEC1); err != nil || cl.Subject != "user-sub-001" {
			t.Fatalf("verify ec-v1 (cached JWKS): claims=%+v err=%v", cl, err)
		}
		if jwksHits.Load() != 1 {
			t.Fatalf("expected 1 JWKS fetch (cached), got %d", jwksHits.Load())
		}

		// Rotate IdP keys to rsa-v2 + ec-v2 (dropping v1 keys).
		setJWKS(
			makeRSAJWK(t, &rsaKey2.PublicKey, "rsa-v2"),
			makeECJWKContract(&ecKey2.PublicKey, "ec-v2"),
			weakJWK,
		)

		// Present token signed by rsa-v2 -> cache miss forces single refresh -> succeeds!
		tokRSA2 := signRS256JWT(t, rsaKey2, "rsa-v2", baseClaims(nil))
		if cl, err := svc.verifyIDToken(ctx, doc, clientID, nonce, tokRSA2); err != nil || cl.Subject != "user-sub-001" {
			t.Fatalf("verify rsa-v2 after rotation: claims=%+v err=%v", cl, err)
		}
		if jwksHits.Load() != 2 {
			t.Fatalf("expected exactly 2 JWKS fetches after rotation refresh, got %d", jwksHits.Load())
		}

		// Next token signed by ec-v2 MUST hit the refreshed cache with zero additional HTTP calls.
		tokEC2 := signES256ContractJWT(t, ecKey2, "ec-v2", baseClaims(nil))
		if cl, err := svc.verifyIDToken(ctx, doc, clientID, nonce, tokEC2); err != nil || cl.Subject != "user-sub-001" {
			t.Fatalf("verify ec-v2 from refreshed cache: claims=%+v err=%v", cl, err)
		}
		if jwksHits.Load() != 2 {
			t.Fatalf("expected JWKS hits to stay 2, got %d", jwksHits.Load())
		}

		// Concurrent verification under -race after rotation.
		var wg sync.WaitGroup
		errCh := make(chan error, 16)
		for i := 0; i < 16; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				tok := tokRSA2
				if idx%2 == 1 {
					tok = tokEC2
				}
				if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, tok); err != nil {
					errCh <- err
				}
			}(i)
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatalf("concurrent verifyIDToken error: %v", err)
		}
	})

	t.Run("Claims_Iss_Aud_Azp_Exp_Nbf_Iat_Nonce_ClockSkew", func(t *testing.T) {
		// Exact inclusive clock-skew boundaries MUST succeed:
		accepted := []struct {
			name      string
			overrides map[string]any
		}{
			{"issuer_trailing_slash", map[string]any{"iss": srv.URL + "/"}},
			{"multi_aud_with_matching_azp", map[string]any{"aud": []string{"other-app", clientID}, "azp": clientID}},
			{"exp_at_exact_skew_boundary", map[string]any{"exp": now.Add(-skew).Unix()}},
			{"nbf_at_exact_skew_boundary", map[string]any{"nbf": now.Add(skew).Unix()}},
			{"iat_within_skew_plus_5m", map[string]any{"iat": now.Add(skew + 5*time.Minute).Unix()}},
		}
		for _, tc := range accepted {
			tok := signRS256JWT(t, rsaKey2, "rsa-v2", baseClaims(tc.overrides))
			if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, tok); err != nil {
				t.Errorf("expected %s to be accepted, got %v", tc.name, err)
			}
		}

		// 1 second past skew boundary or invalid claims MUST fail with ErrOIDCInvalidToken:
		rejected := []struct {
			name      string
			overrides map[string]any
		}{
			{"iss_mismatch", map[string]any{"iss": "https://evil.example.com"}},
			{"iss_subdomain_confusion", map[string]any{"iss": srv.URL + ".evil.example.com"}},
			{"sub_empty", map[string]any{"sub": "   "}},
			{"aud_missing", map[string]any{"aud": nil}},
			{"aud_empty_string", map[string]any{"aud": ""}},
			{"aud_empty_array", map[string]any{"aud": []string{}}},
			{"aud_wrong_client", map[string]any{"aud": []string{"other-a", "other-b"}}},
			{"azp_mismatch_even_when_aud_matches", map[string]any{"aud": []string{clientID, "other"}, "azp": "other"}},
			{"exp_missing", map[string]any{"exp": nil}},
			{"exp_1s_past_skew", map[string]any{"exp": now.Add(-skew - time.Second).Unix()}},
			{"nbf_1s_past_skew", map[string]any{"nbf": now.Add(skew + time.Second).Unix()}},
			{"iat_1s_past_skew_plus_5m", map[string]any{"iat": now.Add(skew + 5*time.Minute + time.Second).Unix()}},
			{"nonce_missing", map[string]any{"nonce": nil}},
			{"nonce_wrong", map[string]any{"nonce": "wrong-nonce"}},
			{"nonce_case_diff", map[string]any{"nonce": strings.ToUpper(nonce)}},
		}
		for _, tc := range rejected {
			tok := signRS256JWT(t, rsaKey2, "rsa-v2", baseClaims(tc.overrides))
			if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, tok); !errors.Is(err, ErrOIDCInvalidToken) {
				t.Errorf("expected %s to fail with ErrOIDCInvalidToken, got %v", tc.name, err)
			}
		}
	})

	t.Run("CryptoHardening_AlgNone_HS256Confusion_WeakRSA_Crit_KeyUse", func(t *testing.T) {
		claims := baseClaims(nil)

		// 1. alg:none (empty signature & non-empty signature & mixed case).
		for _, alg := range []string{"none", "NONE", "None", "", "RS384", "RS512", "PS256", "EdDSA"} {
			hdrB, _ := json.Marshal(map[string]any{"alg": alg, "typ": "JWT"})
			payB, _ := json.Marshal(claims)
			base := base64.RawURLEncoding.EncodeToString(hdrB) + "." + base64.RawURLEncoding.EncodeToString(payB)
			for _, tok := range []string{base + ".", base + ".fakesig"} {
				if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, tok); !errors.Is(err, ErrOIDCInvalidToken) {
					t.Errorf("alg=%q tok rejected? err=%v, want ErrOIDCInvalidToken", alg, err)
				}
			}
		}

		// 2. HS256 algorithm confusion using RSA public key DER bytes and modulus bytes as HMAC secret!
		pubDER, _ := x509.MarshalPKIXPublicKey(&rsaKey2.PublicKey)
		for _, secret := range [][]byte{pubDER, rsaKey2.PublicKey.N.Bytes(), []byte("client-secret")} {
			hsTok := signHS256JWT(secret, "rsa-v2", claims)
			if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, hsTok); !errors.Is(err, ErrOIDCInvalidToken) {
				t.Fatalf("HS256 confusion attack MUST be rejected with ErrOIDCInvalidToken, got %v", err)
			}
		}

		// 3. RSA < 2048 bits (1024-bit RSA key genuinely present in JWKS and validly signing the JWT!) MUST be rejected!
		weakTok := signRS256JWT(t, rsaWeak1024, "rsa-weak-1024", claims)
		if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, weakTok); !errors.Is(err, ErrOIDCInvalidToken) {
			t.Fatalf("RSA-1024 (<2048) token MUST be rejected with ErrOIDCInvalidToken, got %v", err)
		}

		// 4. Unsupported RFC 7515 `crit` critical header extension MUST be rejected even with valid RS256 signature!
		critTok := signCustomHeaderRS256JWT(t, rsaKey2, map[string]any{
			"alg":  "RS256",
			"typ":  "JWT",
			"kid":  "rsa-v2",
			"crit": []string{"b64"},
		}, claims)
		if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, critTok); !errors.Is(err, ErrOIDCInvalidToken) {
			t.Fatalf("JWS with unsupported crit header MUST be rejected with ErrOIDCInvalidToken, got %v", err)
		}

		// 5. Key-type / key-use mismatch: JWK with use="enc" MUST NOT verify signatures; RS256 header referencing EC kid MUST fail.
		setJWKS(encOnlyJWK, makeECJWKContract(&ecKey2.PublicKey, "ec-v2"))
		encTok := signRS256JWT(t, rsaKey1, "rsa-enc-only", claims)
		if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, encTok); !errors.Is(err, ErrOIDCInvalidToken) {
			t.Fatalf("use=enc key MUST be rejected for signature verification, got %v", err)
		}
		crossAlgTok := signRS256JWT(t, rsaKey2, "ec-v2", claims)
		if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, crossAlgTok); !errors.Is(err, ErrOIDCInvalidToken) {
			t.Fatalf("RS256 token pointing to EC kid MUST fail, got %v", err)
		}

		// 6. Compact JWT structural corruption (padded base64, 4 segments, truncated signature).
		validTok := signES256ContractJWT(t, ecKey2, "ec-v2", claims)
		for _, malformed := range []string{
			"",
			"only-one-part",
			"a.b",
			validTok + ".extra",
			validTok + "=",
			validTok[:len(validTok)-4],
		} {
			if _, err := svc.verifyIDToken(ctx, doc, clientID, nonce, malformed); !errors.Is(err, ErrOIDCInvalidToken) {
				t.Errorf("malformed JWT %q err=%v, want ErrOIDCInvalidToken", malformed, err)
			}
		}
	})
}

// ============================================================================
// 4. Native Go Fuzz Target for OIDC JWT Verification
// ============================================================================

func FuzzOIDCVerifyIDToken(f *testing.F) {
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		f.Fatalf("rsa.GenerateKey: %v", err)
	}
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		f.Fatalf("ecdsa.GenerateKey: %v", err)
	}
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(jwksDocument{Keys: []jwkKey{
			{
				Kty: "RSA", Use: "sig", Alg: "RS256", Kid: "k1",
				N: base64.RawURLEncoding.EncodeToString(rsaKey.PublicKey.N.Bytes()),
				E: base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsaKey.PublicKey.E)).Bytes()),
			},
			makeECJWKContract(&ecKey.PublicKey, "e1"),
		}})
	}))
	f.Cleanup(srv.Close)

	doc := OIDCDiscoveryDoc{Issuer: srv.URL, JWKSURI: srv.URL + "/jwks"}
	svc := NewOIDCService(nil, nil, nil,
		WithOIDCHTTPClient(srv.Client()),
		WithOIDCClock(func() time.Time { return now }),
		WithOIDCJWKSTTL(time.Hour),
	)
	// Prime cache once.
	_, _ = svc.fetchJWKS(context.Background(), doc.JWKSURI, true)

	f.Add("eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.")
	f.Add("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc")
	f.Add("eyJhbGciOiJSUzI1NiIsImtpZCI6ImsxIn0.eyJpc3MiOiJ4In0.bad")
	f.Add("eyJhbGciOiJFUzI1NiIsImtpZCI6ImUxIn0.eyJpc3MiOiJ4In0.bad")
	f.Add("not.a.valid.jwt.at.all")

	f.Fuzz(func(t *testing.T, rawJWT string) {
		if _, err := svc.verifyIDToken(context.Background(), doc, "cid", "nonce-1", rawJWT); err == nil {
			t.Fatalf("fuzzer unexpectedly forged valid JWT: %q", rawJWT)
		}
	})
}
