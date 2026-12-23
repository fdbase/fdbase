package auth

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	fdcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func openIssue10PG(t *testing.T) *pgxpool.Pool {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 Issue #10 regression test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_iss10_auth_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db: %v", err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp db: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureOIDCSchema: %v", err)
	}
	return pool
}

func TestTrustedClientIP_RightToLeftAntiSpoof(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	req.RemoteAddr = "10.0.0.5:44321"
	// Attacker injected 1.2.3.4 on the left; edge proxy appended real client 198.51.100.77,
	// internal LB appended 10.0.0.2 before forwarding to app at 10.0.0.5.
	req.Header.Set("X-Forwarded-For", "1.2.3.4, 198.51.100.77, 10.0.0.2")

	got := TrustedClientIP(req, []string{"10.0.0.0/8"})
	if got != "198.51.100.77" {
		t.Fatalf("TrustedClientIP right-to-left = %q, want %q (must ignore spoofed leftmost IP)", got, "198.51.100.77")
	}

	// Single trusted proxy appending real client behind attacker spoofed header.
	req2 := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	req2.RemoteAddr = "10.0.0.5:44321"
	req2.Header.Set("X-Forwarded-For", "203.0.113.99, 198.51.100.88")
	if got2 := TrustedClientIP(req2, []string{"10.0.0.0/8"}); got2 != "198.51.100.88" {
		t.Fatalf("TrustedClientIP single proxy = %q, want %q", got2, "198.51.100.88")
	}
}

func TestIsRequestSecure_UntrustedProxyIgnored(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "http://box.example.com/api/v1/auth/login", nil)
	req.RemoteAddr = "198.51.100.10:55555"
	req.Header.Set("X-Forwarded-Proto", "https")

	// No trusted proxies configured -> spoofed X-Forwarded-Proto MUST be ignored.
	if IsRequestSecure(req) {
		t.Fatalf("IsRequestSecure returned true for untrusted X-Forwarded-Proto without TrustedProxies")
	}
}

func TestOIDC_SingleAudAZPMismatchAndRSA1024Rejected(t *testing.T) {
	// 1. RSA-1024 JWK MUST be rejected (< 2048 bits).
	rsa1024, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatalf("generate RSA-1024 key: %v", err)
	}
	weakJWK := jwkKey{
		Kty: "RSA",
		Kid: "weak-1024",
		Use: "sig",
		Alg: "RS256",
		N:   base64.RawURLEncoding.EncodeToString(rsa1024.PublicKey.N.Bytes()),
		E:   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsa1024.PublicKey.E)).Bytes()),
	}
	if _, err := parseRSAPublicKeyJWK(weakJWK); err == nil {
		t.Fatalf("expected parseRSAPublicKeyJWK to reject 1024-bit RSA key, got nil error")
	}

	// 2. Single-audience ID token with mismatched azp MUST be rejected.
	rsa2048, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA-2048 key: %v", err)
	}
	strongJWK := jwkKey{
		Kty: "RSA",
		Kid: "strong-2048",
		Use: "sig",
		Alg: "RS256",
		N:   base64.RawURLEncoding.EncodeToString(rsa2048.PublicKey.N.Bytes()),
		E:   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsa2048.PublicKey.E)).Bytes()),
	}

	jwksSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(jwksDocument{Keys: []jwkKey{strongJWK}})
	}))
	defer jwksSrv.Close()

	now := time.Now().UTC()
	oidcSvc := NewOIDCService(nil, nil, nil, WithOIDCClock(func() time.Time { return now }), WithOIDCHTTPClient(jwksSrv.Client()))

	signRS256 := func(claims map[string]any) string {
		hdrJSON, _ := json.Marshal(map[string]any{"alg": "RS256", "kid": "strong-2048", "typ": "JWT"})
		payJSON, _ := json.Marshal(claims)
		signingInput := base64.RawURLEncoding.EncodeToString(hdrJSON) + "." + base64.RawURLEncoding.EncodeToString(payJSON)
		digest := sha256.Sum256([]byte(signingInput))
		sig, signErr := rsa.SignPKCS1v15(rand.Reader, rsa2048, crypto.SHA256, digest[:])
		if signErr != nil {
			t.Fatalf("sign RS256: %v", signErr)
		}
		return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
	}

	doc := OIDCDiscoveryDoc{
		Issuer:  "https://idp.example.com",
		JWKSURI: jwksSrv.URL + "/jwks.json",
	}
	tokWrongAZP := signRS256(map[string]any{
		"iss":   doc.Issuer,
		"sub":   "user-1",
		"aud":   "fdbase-client",
		"azp":   "different-client",
		"exp":   now.Add(10 * time.Minute).Unix(),
		"iat":   now.Unix(),
		"nonce": "nonce-123",
	})
	if _, err := oidcSvc.verifyIDToken(context.Background(), doc, "fdbase-client", "nonce-123", tokWrongAZP); !errors.Is(err, ErrOIDCInvalidToken) {
		t.Fatalf("expected ErrOIDCInvalidToken for single-aud azp mismatch, got %v", err)
	}
}

func TestIssue10_RBAC_OwnerGuards_SSOOnly_Grants_OptionalAuth_PG17(t *testing.T) {
	pool := openIssue10PG(t)
	ctx := context.Background()

	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	svc := NewService(pool, bus, WithRateLimitDisabled())
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	boot, err := svc.Bootstrap(ctx, BootstrapInput{
		OrgName:  "Org Alpha",
		Mode:     ModeEnterprise,
		Username: "owner_a",
		Email:    "owner_a@alpha.test",
		Password: "OwnerPassword123!",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	adminA, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
		Username: "admin_a",
		Email:    "admin_a@alpha.test",
		Role:     RoleAdmin,
		Password: "AdminPassword123!",
	})
	if err != nil {
		t.Fatalf("CreateUser admin_a: %v", err)
	}
	memberA, err := svc.CreateUser(ctx, boot.User, CreateUserInput{
		Username: "member_a",
		Email:    "member_a@alpha.test",
		Role:     RoleMember,
		Password: "MemberPassword123!",
	})
	if err != nil {
		t.Fatalf("CreateUser member_a: %v", err)
	}

	// 1. Admin CANNOT rotate or revoke Owner's API token; Owner CANNOT rotate another user's PAT.
	ownerPAT, err := svc.CreateAPIToken(ctx, boot.User, "owner-secret-pat", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken owner: %v", err)
	}
	memberPAT, err := svc.CreateAPIToken(ctx, memberA, "member-pat", []string{"cli"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken member: %v", err)
	}
	if _, err := svc.RotateAPIToken(ctx, adminA, ownerPAT.Token.ID, 30); !errors.Is(err, ErrForbidden) {
		t.Fatalf("admin RotateAPIToken(owner) err = %v, want ErrForbidden", err)
	}
	if _, err := svc.RotateAPIToken(ctx, boot.User, memberPAT.Token.ID, 30); !errors.Is(err, ErrForbidden) {
		t.Fatalf("owner RotateAPIToken(member) err = %v, want ErrForbidden (strictly ownerID == actor.ID)", err)
	}
	if err := svc.RevokeAPIToken(ctx, adminA, ownerPAT.Token.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("admin RevokeAPIToken(owner) err = %v, want ErrForbidden", err)
	}

	// 2. Admin CANNOT revoke Owner's session via RevokeSession.
	if _, err := svc.RevokeSession(ctx, adminA, boot.SessionID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("admin RevokeSession(owner) err = %v, want ErrForbidden", err)
	}

	// 3. UpdateUserRole MUST publish EventTypeAuthRevoked for HA cache invalidation.
	var (
		evtMu     sync.Mutex
		roleEvts  []drivers.Event
	)
	sub, err := bus.Subscribe(EventTypeAuthRevoked, func(_ context.Context, evt drivers.Event) {
		evtMu.Lock()
		roleEvts = append(roleEvts, evt)
		evtMu.Unlock()
	})
	if err != nil {
		t.Fatalf("subscribe auth.revoked: %v", err)
	}
	defer sub.Unsubscribe()

	if _, err := svc.UpdateUserRole(ctx, boot.User, memberA.ID, RoleFDE); err != nil {
		t.Fatalf("UpdateUserRole: %v", err)
	}
	time.Sleep(50 * time.Millisecond)
	evtMu.Lock()
	gotRoleEvt := false
	for _, ev := range roleEvts {
		if strings.Contains(string(ev.Data), memberA.ID) {
			gotRoleEvt = true
			break
		}
	}
	evtMu.Unlock()
	if !gotRoleEvt {
		t.Fatalf("expected UpdateUserRole to publish EventTypeAuthRevoked for user %s", memberA.ID)
	}

	// 4. UpsertSpaceGrant MUST validate SubjectID org membership (reject cross-org user/dept/org).
	var orgBID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode)
		VALUES ('org-beta', 'Org Beta', 'enterprise')
		RETURNING id::text
	`).Scan(&orgBID); err != nil {
		t.Fatalf("insert org beta: %v", err)
	}
	var userBID, deptBID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, 'bob_b', 'bob@beta.test', 'Bob Beta', 'member', 'active')
		RETURNING id::text
	`, orgBID).Scan(&userBID); err != nil {
		t.Fatalf("insert user beta: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO departments (org_id, name)
		VALUES ($1::uuid, 'Beta Engineering')
		RETURNING id::text
	`, orgBID).Scan(&deptBID); err != nil {
		t.Fatalf("insert dept beta: %v", err)
	}

	if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{
		SpaceID:     boot.PersonalSpaceID,
		SubjectType: SubjectUser,
		SubjectID:   userBID,
		Permission:  PermRead,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("cross-org user UpsertSpaceGrant err = %v, want ErrForbidden", err)
	}
	if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{
		SpaceID:     boot.PersonalSpaceID,
		SubjectType: SubjectDepartment,
		SubjectID:   deptBID,
		Permission:  PermRead,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("cross-org dept UpsertSpaceGrant err = %v, want ErrForbidden", err)
	}
	if _, err := svc.UpsertSpaceGrant(ctx, boot.User, UpsertSpaceGrantInput{
		SpaceID:     boot.PersonalSpaceID,
		SubjectType: SubjectOrg,
		SubjectID:   orgBID,
		Permission:  PermRead,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("cross-org org UpsertSpaceGrant err = %v, want ErrForbidden", err)
	}

	// 5. OptionalAuth MUST enforce MustChangePassword=true -> 403.
	resetRes, err := svc.AdminResetPassword(ctx, boot.User, memberA.ID, AdminResetPasswordInput{
		NewPassword: "TempPassword123!",
	})
	if err != nil || !resetRes.MustChangePassword {
		t.Fatalf("AdminResetPassword: %v (must_change=%v)", err, resetRes.MustChangePassword)
	}
	memberLogin, err := svc.LoginWithUserAgent(ctx, "member_a", "TempPassword123!", "127.0.0.1", "test")
	if err != nil {
		t.Fatalf("member login with temp password: %v", err)
	}
	optHandler := OptionalAuth(svc, "http://example.com")(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	optReq := httptest.NewRequest(http.MethodGet, "http://example.com/apps/demo", nil)
	optReq.AddCookie(&http.Cookie{Name: SessionCookieName, Value: memberLogin.SessionToken})
	optRec := httptest.NewRecorder()
	optHandler.ServeHTTP(optRec, optReq)
	if optRec.Code != http.StatusForbidden {
		t.Fatalf("OptionalAuth with MustChangePassword=true status = %d, want 403", optRec.Code)
	}

	// 6. Per-org allow_password_login = false MUST block LoginWithUserAgent.
	if _, err := pool.Exec(ctx, `
		UPDATE organizations
		SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{allow_password_login}', 'false'::jsonb)
		WHERE id = $1::uuid
	`, boot.Org.ID); err != nil {
		t.Fatalf("disable allow_password_login: %v", err)
	}
	if _, err := svc.LoginWithUserAgent(ctx, "owner_a", "OwnerPassword123!", "127.0.0.1", "test"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("LoginWithUserAgent with allow_password_login=false err = %v, want ErrForbidden", err)
	}
}

func TestIssue10_OIDCMultiTenantIsolation_PG17(t *testing.T) {
	pool := openIssue10PG(t)
	ctx := context.Background()

	vault, err := fdcrypto.NewVault(fdcrypto.VaultConfig{DataDir: t.TempDir(), DisableEnv: true})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	authSvc := NewService(pool, nil, WithRateLimitDisabled())
	t.Cleanup(func() { _ = authSvc.Close(context.Background()) })
	oidcSvc := NewOIDCService(pool, authSvc, vault)

	boot, err := authSvc.Bootstrap(ctx, BootstrapInput{
		OrgName:  "Org Alpha",
		Mode:     ModeEnterprise,
		Username: "owner_oidc_a",
		Password: "OwnerPassword123!",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	var orgBID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode)
		VALUES ('org-oidc-b', 'Org Beta', 'enterprise')
		RETURNING id::text
	`).Scan(&orgBID); err != nil {
		t.Fatalf("insert org B: %v", err)
	}

	// Org A registers slug "corp-sso" with a secret.
	provA, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{
		OrgID:        boot.Org.ID,
		Slug:         "corp-sso",
		DisplayName:  "Alpha SSO",
		IssuerURL:    "https://idp.alpha.example.com",
		ClientID:     "alpha-client",
		ClientSecret: "alpha-top-secret",
	})
	if err != nil {
		t.Fatalf("Org A UpsertProvider: %v", err)
	}
	if !provA.HasClientSecret {
		t.Fatalf("expected Org A provider to have client_secret")
	}

	// Org B attempts to hijack Org A's slug "corp-sso" pointing to attacker issuer with empty secret.
	if _, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{
		OrgID:       orgBID,
		Slug:        "corp-sso",
		DisplayName: "Hijacked SSO",
		IssuerURL:   "https://evil.attacker.example.com",
		ClientID:    "evil-client",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("Org B hijacking Org A OIDC slug err = %v, want ErrConflict", err)
	}

	// Verify Org A's provider is untouched.
	afterHijack, err := oidcSvc.GetProvider(ctx, "corp-sso")
	if err != nil {
		t.Fatalf("GetProvider after hijack attempt: %v", err)
	}
	if afterHijack.OrgID != boot.Org.ID || afterHijack.IssuerURL != "https://idp.alpha.example.com" || !afterHijack.HasClientSecret {
		t.Fatalf("Org A provider was mutated by Org B hijack attempt: %+v", afterHijack)
	}

	// Verify Org A's secret cannot be decrypted without Org A's org_id in AAD.
	var encSecret string
	if err := pool.QueryRow(ctx, `SELECT client_secret_enc FROM oidc_providers WHERE id = $1::uuid`, provA.ID).Scan(&encSecret); err != nil {
		t.Fatalf("query client_secret_enc: %v", err)
	}
	if _, decErr := vault.DecryptSecret(encSecret, fdcrypto.RowAAD("oidc_providers", provA.ID, "client_secret_enc")); decErr == nil {
		t.Fatalf("SECURITY: client_secret_enc still decryptable with org-less legacy RowAAD (must bind org_id)")
	}

	// Org A changes issuer_url WITHOUT re-supplying client_secret -> stored secret MUST be cleared.
	updatedA, err := oidcSvc.UpsertProvider(ctx, UpsertOIDCProviderInput{
		OrgID:       boot.Org.ID,
		Slug:        "corp-sso",
		DisplayName: "Alpha SSO v2",
		IssuerURL:   "https://idp2.alpha.example.com",
		ClientID:    "alpha-client",
	})
	if err != nil {
		t.Fatalf("Org A update issuer_url: %v", err)
	}
	if updatedA.HasClientSecret {
		t.Fatalf("expected changing issuer_url without re-supplying client_secret to clear stored secret")
	}
	if err := pool.QueryRow(ctx, `SELECT client_secret_enc FROM oidc_providers WHERE id = $1::uuid`, provA.ID).Scan(&encSecret); err != nil {
		t.Fatalf("query client_secret_enc after issuer change: %v", err)
	}
	if encSecret != "" {
		t.Fatalf("expected empty client_secret_enc in DB after issuer_url change, got %q", encSecret)
	}
}
