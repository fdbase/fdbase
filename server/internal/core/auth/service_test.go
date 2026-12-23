package auth_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func openTestPG(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 auth integration tests")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("pg ping: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	return pool
}

type orgSnapshot struct {
	id              string
	name            string
	mode            string
	baseCurrency    string
	defaultLocale   string
	defaultTimezone string
}

type ownerSnapshot struct {
	id           string
	username     string
	email        string
	displayName  string
	locale       string
	timezone     string
	passwordHash *string
	status       string
	authVersion  int
}

// isolateBootstrapState snapshots the default org and any existing owner rows so that
// tests can exercise fresh /setup cold-start and restore the shared PG17 database cleanly.
func isolateBootstrapState(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := context.Background()

	var org orgSnapshot
	if err := pool.QueryRow(ctx, `
		SELECT id::text, name, mode, base_currency, default_locale, default_timezone
		FROM organizations
		WHERE slug = 'default'
	`).Scan(&org.id, &org.name, &org.mode, &org.baseCurrency, &org.defaultLocale, &org.defaultTimezone); err != nil {
		t.Fatalf("snapshot default org: %v", err)
	}

	rows, err := pool.Query(ctx, `
		SELECT id::text, username, email, display_name, locale, timezone, password_hash, status, auth_version
		FROM users
		WHERE role = 'owner'
	`)
	if err != nil {
		t.Fatalf("snapshot owners: %v", err)
	}
	var owners []ownerSnapshot
	for rows.Next() {
		var o ownerSnapshot
		if err := rows.Scan(&o.id, &o.username, &o.email, &o.displayName, &o.locale, &o.timezone, &o.passwordHash, &o.status, &o.authVersion); err != nil {
			rows.Close()
			t.Fatalf("scan owner snapshot: %v", err)
		}
		owners = append(owners, o)
	}
	rows.Close()

	// Temporarily clear password_hash on existing owners so SetupStatus reports uninitialized.
	if _, err := pool.Exec(ctx, `UPDATE users SET password_hash = NULL WHERE role = 'owner'`); err != nil {
		t.Fatalf("reset owner password_hash: %v", err)
	}

	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		_, _ = pool.Exec(cleanCtx, `
			UPDATE organizations
			SET name = $2, mode = $3, base_currency = $4, default_locale = $5, default_timezone = $6, updated_at = now()
			WHERE id = $1
		`, org.id, org.name, org.mode, org.baseCurrency, org.defaultLocale, org.defaultTimezone)

		for _, o := range owners {
			_, _ = pool.Exec(cleanCtx, `
				UPDATE users
				SET username = $2, email = $3, display_name = $4, locale = $5, timezone = $6,
				    password_hash = $7, status = $8, auth_version = $9, updated_at = now()
				WHERE id = $1
			`, o.id, o.username, o.email, o.displayName, o.locale, o.timezone, o.passwordHash, o.status, o.authVersion)
		}
	})
}

func TestAuthService_PG17_EndToEnd(t *testing.T) {
	pool := openTestPG(t)
	isolateBootstrapState(t, pool)

	ctx := context.Background()
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	now := time.Now().UTC().Truncate(time.Second)
	var nowMu sync.RWMutex
	clockFn := func() time.Time {
		nowMu.RLock()
		defer nowMu.RUnlock()
		return now
	}
	advanceClock := func(d time.Duration) {
		nowMu.Lock()
		now = now.Add(d)
		nowMu.Unlock()
	}

	svc := auth.NewService(pool, bus, auth.WithClock(clockFn), auth.WithSessionTTL(2*time.Hour))

	runSuffix := strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	ownerUsername := "boss_" + runSuffix
	memberUsername := "alice_" + runSuffix
	adminUsername := "ops_" + runSuffix
	fdeUsername := "fde_" + runSuffix

	var cleanupUserIDs []string
	var cleanupSpaceIDs []string
	var cleanupDeptIDs []string
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		for _, sid := range cleanupSpaceIDs {
			_, _ = pool.Exec(cleanCtx, `DELETE FROM spaces WHERE id = $1`, sid)
		}
		for _, uid := range cleanupUserIDs {
			_, _ = pool.Exec(cleanCtx, `DELETE FROM users WHERE id = $1`, uid)
		}
		for _, did := range cleanupDeptIDs {
			_, _ = pool.Exec(cleanCtx, `DELETE FROM departments WHERE id = $1`, did)
		}
		_, _ = pool.Exec(cleanCtx, `DELETE FROM auth_sessions WHERE user_id IN (SELECT id FROM users WHERE role = 'owner')`)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM api_tokens WHERE user_id IN (SELECT id FROM users WHERE role = 'owner')`)
	})

	// 1. Cold-start SetupStatus must report initialized=false.
	st0, err := svc.SetupStatus(ctx)
	if err != nil {
		t.Fatalf("SetupStatus (before bootstrap): %v", err)
	}
	if st0.Initialized {
		t.Fatalf("expected Initialized=false before bootstrap")
	}

	// 2. Bootstrap initializes default org, Argon2id owner, personal-<username> space, admin grant, and initial session.
	boot, err := svc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:         "StellQore Trade Co.",
		Mode:            auth.ModeEnterprise,
		BaseCurrency:    "CNY",
		DefaultLocale:   "zh-CN",
		DefaultTimezone: "Asia/Shanghai",
		Username:        ownerUsername,
		DisplayName:     "陈老板",
		Password:        "StrongPass!2026",
		IP:              "127.0.0.1:54321",
		UserAgent:       "fdbase-test/1.0",
	})
	if err != nil {
		t.Fatalf("Bootstrap failed: %v", err)
	}
	cleanupSpaceIDs = append(cleanupSpaceIDs, boot.PersonalSpaceID)

	if boot.Org.Mode != auth.ModeEnterprise || boot.Org.BaseCurrency != "CNY" || boot.Org.DefaultLocale != "zh-CN" {
		t.Fatalf("unexpected bootstrapped org: %+v", boot.Org)
	}
	if boot.User.Role != auth.RoleOwner || boot.User.Username != ownerUsername {
		t.Fatalf("unexpected bootstrapped user: %+v", boot.User)
	}
	if boot.PersonalSpaceSlug != "personal-"+ownerUsername {
		t.Fatalf("PersonalSpaceSlug = %q, want personal-%s", boot.PersonalSpaceSlug, ownerUsername)
	}
	if boot.SessionToken == "" {
		t.Fatalf("expected non-empty bootstrap session token")
	}

	// SetupStatus now reports initialized=true with updated org metadata.
	st1, err := svc.SetupStatus(ctx)
	if err != nil {
		t.Fatalf("SetupStatus (after bootstrap): %v", err)
	}
	if !st1.Initialized || st1.BaseCurrency != "CNY" || st1.DefaultLocale != "zh-CN" || st1.Mode != auth.ModeEnterprise {
		t.Fatalf("unexpected post-bootstrap SetupStatus: %+v", st1)
	}

	// Second Bootstrap MUST return ErrAlreadyInitialized (mapped to HTTP 410 Gone).
	if _, err := svc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:  "Hijack Org",
		Username: "hacker",
		Password: "AnotherPassword123",
	}); !errors.Is(err, auth.ErrAlreadyInitialized) {
		t.Fatalf("second Bootstrap err = %v, want ErrAlreadyInitialized", err)
	}

	// Initial bootstrap session token must authenticate immediately.
	pBoot, err := svc.AuthenticateSession(ctx, boot.SessionToken)
	if err != nil {
		t.Fatalf("AuthenticateSession(bootstrap token): %v", err)
	}
	if pBoot.User.ID != boot.User.ID || pBoot.AuthMethod != auth.AuthMethodCookie {
		t.Fatalf("unexpected bootstrap principal: %+v", pBoot)
	}

	// Verify personal space grant was persisted as admin.
	ownerGrants, err := svc.ListSpaceGrants(ctx, boot.PersonalSpaceID)
	if err != nil {
		t.Fatalf("ListSpaceGrants: %v", err)
	}
	if len(ownerGrants) != 1 || ownerGrants[0].SubjectID != boot.User.ID || ownerGrants[0].Permission != auth.PermAdmin {
		t.Fatalf("unexpected personal space grants: %+v", ownerGrants)
	}

	// 3. Login + Logout + Session Expiration.
	if _, err := svc.Login(ctx, ownerUsername, "WrongPassword!", "10.0.0.2"); !errors.Is(err, auth.ErrInvalidCredentials) {
		t.Fatalf("wrong password err = %v, want ErrInvalidCredentials", err)
	}
	loginRes, err := svc.Login(ctx, ownerUsername, "StrongPass!2026", "10.0.0.2")
	if err != nil {
		t.Fatalf("Login failed: %v", err)
	}
	if loginRes.SessionToken == "" || loginRes.User.ID != boot.User.ID || loginRes.Org.ID != boot.Org.ID {
		t.Fatalf("unexpected login result: %+v", loginRes)
	}

	// Verify auth_sessions stores SHA-256 hash (32 bytes), never raw token.
	var storedHashLen int
	if err := pool.QueryRow(ctx, `SELECT octet_length(token_hash) FROM auth_sessions WHERE id = $1`, loginRes.SessionID).Scan(&storedHashLen); err != nil {
		t.Fatalf("query stored session hash len: %v", err)
	}
	if storedHashLen != 32 {
		t.Fatalf("stored token_hash length = %d, want 32 (SHA-256)", storedHashLen)
	}

	if err := svc.Logout(ctx, loginRes.SessionToken); err != nil {
		t.Fatalf("Logout failed: %v", err)
	}
	if _, err := svc.AuthenticateSession(ctx, loginRes.SessionToken); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("revoked session err = %v, want ErrUnauthorized", err)
	}

	// 4. CreateUser & Role guards + ListUsers.
	deptID := uuid.NewString()
	if _, err := pool.Exec(ctx, `INSERT INTO departments (id, org_id, name) VALUES ($1, $2, $3)`, deptID, boot.Org.ID, "Sales-"+runSuffix); err != nil {
		t.Fatalf("create test department: %v", err)
	}
	cleanupDeptIDs = append(cleanupDeptIDs, deptID)

	adminUser, err := svc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username:    adminUsername,
		DisplayName: "Ops Admin",
		Role:        auth.RoleAdmin,
		Password:    "AdminPass!2026",
	})
	if err != nil {
		t.Fatalf("CreateUser(admin): %v", err)
	}
	cleanupUserIDs = append(cleanupUserIDs, adminUser.ID)
	cleanupSpaceIDs = append(cleanupSpaceIDs, mustSpaceID(t, pool, boot.Org.ID, "personal-"+adminUsername))

	// Admin cannot create an owner.
	if _, err := svc.CreateUser(ctx, adminUser, auth.CreateUserInput{
		Username: "rogue_owner_" + runSuffix,
		Role:     auth.RoleOwner,
		Password: "RoguePassword123",
	}); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("admin creating owner err = %v, want ErrForbidden", err)
	}

	memberUser, err := svc.CreateUser(ctx, adminUser, auth.CreateUserInput{
		DepartmentID: &deptID,
		Username:     memberUsername,
		DisplayName:  "Alice Sales",
		Role:         auth.RoleMember,
		Password:     "MemberPass!2026",
	})
	if err != nil {
		t.Fatalf("CreateUser(member): %v", err)
	}
	cleanupUserIDs = append(cleanupUserIDs, memberUser.ID)
	cleanupSpaceIDs = append(cleanupSpaceIDs, mustSpaceID(t, pool, boot.Org.ID, "personal-"+memberUsername))

	// Duplicate username returns ErrConflict.
	if _, err := svc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username: memberUsername,
		Role:     auth.RoleMember,
		Password: "MemberPass!2026",
	}); !errors.Is(err, auth.ErrConflict) {
		t.Fatalf("duplicate username err = %v, want ErrConflict", err)
	}

	// Member cannot create users.
	if _, err := svc.CreateUser(ctx, memberUser, auth.CreateUserInput{
		Username: "unauth_" + runSuffix,
		Role:     auth.RoleMember,
		Password: "Password1234",
	}); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("member creating user err = %v, want ErrForbidden", err)
	}

	fdeUser, err := svc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username:    fdeUsername,
		DisplayName: "Field Engineer",
		Role:        auth.RoleFDE,
		Password:    "FdePass!2026",
	})
	if err != nil {
		t.Fatalf("CreateUser(fde): %v", err)
	}
	cleanupUserIDs = append(cleanupUserIDs, fdeUser.ID)
	cleanupSpaceIDs = append(cleanupSpaceIDs, mustSpaceID(t, pool, boot.Org.ID, "personal-"+fdeUsername))

	users, err := svc.ListUsers(ctx, boot.Org.ID)
	if err != nil {
		t.Fatalf("ListUsers: %v", err)
	}
	if len(users) < 4 {
		t.Fatalf("expected at least 4 users, got %d", len(users))
	}

	// 5. Space Grants & RBAC hierarchy (read < write < admin).
	sharedSpaceID := uuid.NewString()
	sharedSlug := "dept-sales-" + runSuffix
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1, $2, $3, 'department', $4, 'Sales Vault', $4)
	`, sharedSpaceID, boot.Org.ID, boot.User.ID, sharedSlug); err != nil {
		t.Fatalf("insert test space: %v", err)
	}
	cleanupSpaceIDs = append(cleanupSpaceIDs, sharedSpaceID)

	// Owner and Admin have implicit access to org spaces.
	for _, u := range []auth.User{boot.User, adminUser} {
		ok, err := svc.CanAccessSpace(ctx, u, sharedSpaceID, auth.PermAdmin)
		if err != nil || !ok {
			t.Fatalf("expected %s (%s) to have implicit admin access, ok=%v err=%v", u.Username, u.Role, ok, err)
		}
	}

	// Member & FDE have no access before grants.
	if ok, err := svc.CanAccessSpace(ctx, memberUser, sharedSpaceID, auth.PermRead); err != nil || ok {
		t.Fatalf("member should not have access before grant: ok=%v err=%v", ok, err)
	}
	// Member cannot grant permissions.
	if _, err := svc.UpsertSpaceGrant(ctx, memberUser, auth.UpsertSpaceGrantInput{
		SpaceID:     sharedSpaceID,
		SubjectType: auth.SubjectUser,
		SubjectID:   memberUser.ID,
		Permission:  auth.PermAdmin,
	}); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("non-admin UpsertSpaceGrant err = %v, want ErrForbidden", err)
	}

	// Grant department read -> member inherits read, not write.
	if _, err := svc.UpsertSpaceGrant(ctx, adminUser, auth.UpsertSpaceGrantInput{
		SpaceID:     sharedSpaceID,
		SubjectType: auth.SubjectDepartment,
		SubjectID:   deptID,
		Permission:  auth.PermRead,
	}); err != nil {
		t.Fatalf("UpsertSpaceGrant(dept read): %v", err)
	}
	if ok, _ := svc.CanAccessSpace(ctx, memberUser, sharedSpaceID, auth.PermRead); !ok {
		t.Fatalf("member should inherit department read grant")
	}
	if ok, _ := svc.CanAccessSpace(ctx, memberUser, sharedSpaceID, auth.PermWrite); ok {
		t.Fatalf("member with read grant must not satisfy write")
	}

	// Grant user write -> supersedes department read (max rank wins).
	if _, err := svc.UpsertSpaceGrant(ctx, boot.User, auth.UpsertSpaceGrantInput{
		SpaceID:     sharedSpaceID,
		SubjectType: auth.SubjectUser,
		SubjectID:   memberUser.ID,
		Permission:  auth.PermWrite,
	}); err != nil {
		t.Fatalf("UpsertSpaceGrant(user write): %v", err)
	}
	if ok, _ := svc.CanAccessSpace(ctx, memberUser, sharedSpaceID, auth.PermWrite); !ok {
		t.Fatalf("member should now satisfy write")
	}
	if ok, _ := svc.CanAccessSpace(ctx, memberUser, sharedSpaceID, auth.PermAdmin); ok {
		t.Fatalf("member with write grant must not satisfy admin")
	}

	grants, err := svc.ListSpaceGrants(ctx, sharedSpaceID)
	if err != nil || len(grants) != 2 {
		t.Fatalf("ListSpaceGrants = (%d, %v), want 2", len(grants), err)
	}

	// 6. API Tokens + Middleware (Cookie + CSRF + Bearer + RequireRole).
	tokenExp := clockFn().Add(time.Hour)
	createdTok, err := svc.CreateAPIToken(ctx, memberUser, "cli-sync", []string{"spaces:read"}, &tokenExp)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	if !strings.HasPrefix(createdTok.RawToken, auth.APITokenPrefix) {
		t.Fatalf("RawToken %q missing fdb_ prefix", createdTok.RawToken)
	}
	pTok, err := svc.AuthenticateAPIToken(ctx, createdTok.RawToken)
	if err != nil || pTok.User.ID != memberUser.ID || pTok.AuthMethod != auth.AuthMethodBearer {
		t.Fatalf("AuthenticateAPIToken failed: p=%+v err=%v", pTok, err)
	}

	memberLogin, err := svc.Login(ctx, memberUsername, "MemberPass!2026", "192.168.1.99")
	if err != nil {
		t.Fatalf("member Login: %v", err)
	}

	protected := auth.RequireAuth(svc, "https://app.fdbase.com")(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p, _ := auth.PrincipalFromContext(r.Context())
			w.WriteHeader(http.StatusOK)
			_, _ = fmt.Fprintf(w, "%s:%s", p.User.Username, p.AuthMethod)
		}),
	)

	// Cookie GET succeeds without Origin.
	reqGet := httptest.NewRequest(http.MethodGet, "http://localhost:8080/api/v1/auth/me", nil)
	reqGet.Host = "localhost:8080"
	reqGet.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: memberLogin.SessionToken})
	recGet := httptest.NewRecorder()
	protected.ServeHTTP(recGet, reqGet)
	if recGet.Code != http.StatusOK || recGet.Body.String() != memberUsername+":cookie" {
		t.Fatalf("cookie GET = (%d, %q), want 200 %s:cookie", recGet.Code, recGet.Body.String(), memberUsername)
	}

	// Cookie POST without Origin -> 403 CSRF.
	reqCSRF := httptest.NewRequest(http.MethodPost, "http://localhost:8080/api/v1/spaces", nil)
	reqCSRF.Host = "localhost:8080"
	reqCSRF.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: memberLogin.SessionToken})
	recCSRF := httptest.NewRecorder()
	protected.ServeHTTP(recCSRF, reqCSRF)
	if recCSRF.Code != http.StatusForbidden {
		t.Fatalf("cookie POST without Origin status = %d, want 403", recCSRF.Code)
	}

	// Cookie POST with matching Origin -> 200.
	reqSameOrigin := httptest.NewRequest(http.MethodPost, "http://localhost:8080/api/v1/spaces", nil)
	reqSameOrigin.Host = "localhost:8080"
	reqSameOrigin.Header.Set("Origin", "http://localhost:8080")
	reqSameOrigin.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: memberLogin.SessionToken})
	recSameOrigin := httptest.NewRecorder()
	protected.ServeHTTP(recSameOrigin, reqSameOrigin)
	if recSameOrigin.Code != http.StatusOK {
		t.Fatalf("cookie POST same-origin status = %d, want 200", recSameOrigin.Code)
	}

	// Bearer POST succeeds without Origin (exempt from cookie CSRF).
	reqBearer := httptest.NewRequest(http.MethodPost, "http://localhost:8080/api/v1/spaces", nil)
	reqBearer.Host = "localhost:8080"
	reqBearer.Header.Set("Authorization", "Bearer "+createdTok.RawToken)
	recBearer := httptest.NewRecorder()
	protected.ServeHTTP(recBearer, reqBearer)
	if recBearer.Code != http.StatusOK || recBearer.Body.String() != memberUsername+":bearer" {
		t.Fatalf("bearer POST = (%d, %q), want 200 %s:bearer", recBearer.Code, recBearer.Body.String(), memberUsername)
	}

	// 7. DisableUser immediate circuit breaker + auth.revoked EventBus broadcast.
	var (
		revokedMu  sync.Mutex
		revokedEvt *drivers.Event
	)
	sub, err := bus.Subscribe(auth.EventTypeAuthRevoked, func(_ context.Context, evt drivers.Event) {
		revokedMu.Lock()
		e := evt
		revokedEvt = &e
		revokedMu.Unlock()
	})
	if err != nil {
		t.Fatalf("subscribe auth.revoked: %v", err)
	}
	defer sub.Unsubscribe()

	// Admin cannot disable owner; user cannot disable self.
	if err := svc.DisableUser(ctx, adminUser, boot.User.ID); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("admin disabling owner err = %v, want ErrForbidden", err)
	}
	if err := svc.DisableUser(ctx, boot.User, boot.User.ID); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("owner disabling self err = %v, want ErrForbidden", err)
	}

	if err := svc.DisableUser(ctx, boot.User, memberUser.ID); err != nil {
		t.Fatalf("DisableUser(member): %v", err)
	}

	// Verify user status=disabled and auth_version incremented.
	disabledUser, err := svc.GetUser(ctx, memberUser.ID)
	if err != nil {
		t.Fatalf("GetUser(disabled): %v", err)
	}
	if disabledUser.Status != auth.StatusDisabled || disabledUser.AuthVersion != memberUser.AuthVersion+1 {
		t.Fatalf("disabled user = %+v, want status=disabled auth_version=%d", disabledUser, memberUser.AuthVersion+1)
	}

	// Old session cookie & API token immediately return 401 / ErrUnauthorized.
	if _, err := svc.AuthenticateSession(ctx, memberLogin.SessionToken); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("disabled user session err = %v, want ErrUnauthorized", err)
	}
	if _, err := svc.AuthenticateAPIToken(ctx, createdTok.RawToken); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("disabled user api token err = %v, want ErrUnauthorized", err)
	}
	if _, err := svc.Login(ctx, memberUsername, "MemberPass!2026", "192.168.1.99"); !errors.Is(err, auth.ErrUserDisabled) {
		t.Fatalf("disabled user login err = %v, want ErrUserDisabled", err)
	}

	// Middleware rejects revoked cookie immediately with 401.
	recAfterDisable := httptest.NewRecorder()
	protected.ServeHTTP(recAfterDisable, reqGet)
	if recAfterDisable.Code != http.StatusUnauthorized {
		t.Fatalf("middleware after DisableUser status = %d, want 401", recAfterDisable.Code)
	}

	// Verify EventBus delivered auth.revoked CloudEvent.
	revokedMu.Lock()
	evt := revokedEvt
	revokedMu.Unlock()
	if evt == nil {
		t.Fatalf("expected auth.revoked event on EventBus, got nil")
	}
	if evt.Type != auth.EventTypeAuthRevoked || evt.OrgID != boot.Org.ID {
		t.Fatalf("unexpected auth.revoked event metadata: %+v", evt)
	}
	var payload auth.AuthRevokedPayload
	if err := json.Unmarshal(evt.Data, &payload); err != nil {
		t.Fatalf("unmarshal auth.revoked data: %v", err)
	}
	if payload.UserID != memberUser.ID || payload.AuthVersion != disabledUser.AuthVersion || payload.RevokedBy != boot.User.ID {
		t.Fatalf("unexpected auth.revoked payload: %+v", payload)
	}

	// 8. Verify session expiry using controlled clock.
	advanceClock(3 * time.Hour)
	if _, err := svc.AuthenticateSession(ctx, boot.SessionToken); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("expired bootstrap session err = %v, want ErrUnauthorized", err)
	}
}

func mustSpaceID(t *testing.T, pool *pgxpool.Pool, orgID, slug string) string {
	t.Helper()
	var id string
	if err := pool.QueryRow(context.Background(), `SELECT id::text FROM spaces WHERE org_id = $1 AND slug = $2`, orgID, slug).Scan(&id); err != nil {
		t.Fatalf("lookup space %s: %v", slug, err)
	}
	return id
}
