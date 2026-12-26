package auth

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	platformha "github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func openW0AAuthPG(t *testing.T) *pgxpool.Pool {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{
			"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable",
			"postgres://fdbox:fdbox_change_me@127.0.0.1:5435/fdbox?sslmode=disable",
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	var adminPool *pgxpool.Pool
	var baseDSN string
	var lastErr error
	for _, cand := range candidates {
		p, err := pgxpool.New(ctx, cand)
		if err != nil {
			lastErr = err
			continue
		}
		if err := p.Ping(ctx); err != nil {
			lastErr = err
			p.Close()
			continue
		}
		adminPool = p
		baseDSN = cand
		break
	}
	if adminPool == nil {
		t.Skipf("PG17 unreachable: %v", lastErr)
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_w0a_auth_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cCancel()
		_, _ = adminPool.Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse dsn: %v", err)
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
	return pool
}

func TestBearerScopeExactDomainIsolation_NoSuffixReadBypass(t *testing.T) {
	// 1. Empty scopes MUST fail closed even on safe GET endpoints.
	emptyPrincipal := Principal{
		AuthMethod: AuthMethodBearer,
		Scopes:     []string{},
		User:       User{ID: "u1", Role: RoleMember, Status: StatusActive},
	}
	req := httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil)
	if checkBearerTokenScope(emptyPrincipal, req) {
		t.Fatalf("expected empty-scope Bearer token to be denied on GET /api/v1/spaces")
	}

	// 2. tables:read MUST authorize GET on tables endpoints ONLY and NEVER grant global GET access!
	tablesReadPrincipal := Principal{
		AuthMethod: AuthMethodBearer,
		Scopes:     []string{"tables:read"},
		User:       User{ID: "u1", Role: RoleMember, Status: StatusActive},
	}
	allowedReq := httptest.NewRequest(http.MethodGet, "/api/v1/spaces/demo/tables/tbl_1/records", nil)
	if !checkBearerTokenScope(tablesReadPrincipal, allowedReq) {
		t.Fatalf("expected tables:read to allow GET /api/v1/spaces/demo/tables/tbl_1/records")
	}
	for _, forbiddenPath := range []string{
		"/api/v1/spaces",
		"/api/v1/users",
		"/api/v1/ops/audit-logs",
		"/api/v1/approvals",
		"/api/v1/spaces/demo/files",
		"/api/v1/gateway/providers",
	} {
		r := httptest.NewRequest(http.MethodGet, forbiddenPath, nil)
		if checkBearerTokenScope(tablesReadPrincipal, r) {
			t.Fatalf("tables:read must NOT bypass domain isolation on GET %s", forbiddenPath)
		}
	}
	writeReq := httptest.NewRequest(http.MethodPost, "/api/v1/spaces/demo/tables", nil)
	if checkBearerTokenScope(tablesReadPrincipal, writeReq) {
		t.Fatalf("tables:read must NOT allow POST /api/v1/spaces/demo/tables")
	}
}

func TestValidateAPITokenScopes_RoleAllowlistAndTrustedClientIP(t *testing.T) {
	if _, err := ValidateAPITokenScopes(RoleOwner, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected empty scopes to fail with ErrInvalidInput, got %v", err)
	}
	for _, adminOnly := range []string{"ops:read", "ops:write", "users:write", "ext:manage", "ext:manage:workspace-projects"} {
		if _, err := ValidateAPITokenScopes(RoleMember, []string{adminOnly}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("expected member role to be forbidden from minting %q scope, got %v", adminOnly, err)
		}
		if _, err := ValidateAPITokenScopes(RoleAdmin, []string{adminOnly}); err != nil {
			t.Fatalf("expected admin role to mint %q scope, got %v", adminOnly, err)
		}
	}

	// Malformed X-Forwarded-For tokens must be skipped rather than collapsing onto proxy RemoteAddr.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("X-Forwarded-For", "malformed-garbage, 198.51.100.77, 127.0.0.1")
	gotIP := TrustedClientIP(req, []string{"127.0.0.1/8"})
	if gotIP != "198.51.100.77" {
		t.Fatalf("expected TrustedClientIP to skip malformed XFF entry and extract 198.51.100.77, got %q", gotIP)
	}
}

func TestAuthPG17_ABACBusinessRolesPasswordResetPATRevokeAndHACacheInvalidation(t *testing.T) {
	pool := openW0AAuthPG(t)
	ctx := context.Background()
	secret := "w0a-auth-ha-hmac-secret"
	chName := "fdb_w0a_auth"

	busA, err := platformha.NewControlBus(platformha.BusConfig{DirectPool: pool, NodeID: "auth-a", Channel: chName, ClusterSecret: secret})
	if err != nil {
		t.Fatalf("NewControlBus A: %v", err)
	}
	defer func() { _ = busA.Close() }()
	busB, err := platformha.NewControlBus(platformha.BusConfig{DirectPool: pool, NodeID: "auth-b", Channel: chName, ClusterSecret: secret})
	if err != nil {
		t.Fatalf("NewControlBus B: %v", err)
	}
	defer func() { _ = busB.Close() }()
	if err := busA.Start(ctx); err != nil {
		t.Fatalf("busA.Start: %v", err)
	}
	if err := busB.Start(ctx); err != nil {
		t.Fatalf("busB.Start: %v", err)
	}
	waitCtx, waitCancel := context.WithTimeout(ctx, 5*time.Second)
	defer waitCancel()
	_ = busA.WaitReady(waitCtx)
	_ = busB.WaitReady(waitCtx)

	svcA := NewService(pool, nil)
	defer func() { _ = svcA.Close(ctx) }()
	svcB := NewService(pool, nil)
	defer func() { _ = svcB.Close(ctx) }()
	svcA.SetControlBus(busA)
	svcB.SetControlBus(busB)
	defer svcA.SetControlBus(nil)
	defer svcB.SetControlBus(nil)

	boot, err := svcA.Bootstrap(ctx, BootstrapInput{
		OrgName:     "W0A Enterprise",
		Mode:        ModeEnterprise,
		Username:    "owner_w0a",
		DisplayName: "Owner W0A",
		Password:    "StrongOwnerPass!2026",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	member, err := svcA.CreateUser(ctx, boot.User, CreateUserInput{
		OrgID:       boot.Org.ID,
		Username:    "trade_lead",
		Email:       "trade_lead@example.com",
		DisplayName: "Trade Lead",
		Role:        RoleMember,
		Password:    "InitialMemberPass!1",
	})
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	// 1. Register declarative Fit-Out business role & bind ABAC department + business_roles.
	_, err = svcA.UpsertBusinessRole(ctx, boot.User, UpsertBusinessRoleInput{
		Slug:        "foreign_trade_director",
		Name:        "Foreign Trade Director",
		PackSlug:    "fitout-foreign-trade",
		Description: "Approves export customs & high-value trade orders",
	})
	if err != nil {
		t.Fatalf("UpsertBusinessRole: %v", err)
	}

	// Attempt user-controlled preferences.attrs spoofing of roles & department.
	_, err = pool.Exec(ctx, `UPDATE users SET preferences = '{"attrs":{"roles":["ceo"],"department":"hijacked","theme":"dark"}}' WHERE id = $1::uuid`, member.ID)
	if err != nil {
		t.Fatalf("seed spoofed preferences: %v", err)
	}

	roles := []string{"foreign_trade_director"}
	updatedMember, err := svcA.UpdateUserABAC(ctx, boot.User, member.ID, UpdateUserABACInput{
		ABACAttrs: map[string]any{
			"department":       "intl-sales",
			"clearance_level":  "tier-2",
		},
		BusinessRoles: &roles,
	})
	if err != nil {
		t.Fatalf("UpdateUserABAC: %v", err)
	}
	if !slices.Contains(updatedMember.BusinessRoles, "foreign_trade_director") {
		t.Fatalf("expected foreign_trade_director in BusinessRoles, got %+v", updatedMember.BusinessRoles)
	}

	// Mint scoped PAT, authenticate on replica B (populating replica B's L1 cache), and verify ABAC attrs parity.
	pat, err := svcA.CreateAPIToken(ctx, updatedMember, "trade-cli", []string{"tables:read"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	pB, err := svcB.AuthenticateAPIToken(ctx, pat.RawToken)
	if err != nil {
		t.Fatalf("svcB.AuthenticateAPIToken: %v", err)
	}
	if pB.Attrs["department"] != "intl-sales" || pB.Attrs["dept"] != "intl-sales" {
		t.Fatalf("expected unified department/dept='intl-sales' (ignoring spoofed preferences), got %+v", pB.Attrs)
	}
	attrRoles, _ := pB.Attrs["roles"].([]string)
	if slices.Contains(attrRoles, "ceo") || !slices.Contains(attrRoles, "foreign_trade_director") || !slices.Contains(attrRoles, RoleMember) {
		t.Fatalf("expected non-spoofable roles [member foreign_trade_director], got %+v", pB.Attrs["roles"])
	}

	resolvedIDs, err := svcA.ResolveUsersByBusinessRoles(ctx, boot.Org.ID, []string{"foreign_trade_director"})
	if err != nil || !slices.Contains(resolvedIDs, member.ID) {
		t.Fatalf("expected ResolveUsersByBusinessRoles to resolve %s, got %v (err=%v)", member.ID, resolvedIDs, err)
	}

	// 2. AdminResetPassword on replica A MUST revoke active PATs AND broadcast HA L1 cache eviction to replica B!
	resetRes, err := svcA.AdminResetPassword(ctx, boot.User, member.ID, AdminResetPasswordInput{
		NewPassword: "RotatedMemberPass!2",
	})
	if err != nil {
		t.Fatalf("AdminResetPassword: %v", err)
	}
	if resetRes.RevokedTokens < 1 {
		t.Fatalf("expected AdminResetPassword to revoke >= 1 active PAT, got %d", resetRes.RevokedTokens)
	}

	deadline := time.Now().Add(3 * time.Second)
	for {
		_, authErr := svcB.AuthenticateAPIToken(ctx, pat.RawToken)
		if authErr != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("replica B continued accepting revoked PAT from stale L1 cache after AdminResetPassword on replica A")
		}
		time.Sleep(25 * time.Millisecond)
	}
}
