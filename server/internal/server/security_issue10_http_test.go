package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	fdcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestIssue10_HTTP_AuthTenancyHardening_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 Issue #10 HTTP regression test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_iss10_http_" + hex.EncodeToString(rnd[:])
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
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}
	if err := auth.EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureOIDCSchema: %v", err)
	}

	dataDir := t.TempDir()
	vault, err := fdcrypto.NewVault(fdcrypto.VaultConfig{DataDir: dataDir, DisableEnv: true})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	authSvc := auth.NewService(pool, bus, auth.WithRateLimitDisabled())
	t.Cleanup(func() { _ = authSvc.Close(context.Background()) })
	oidcSvc := auth.NewOIDCService(pool, authSvc, vault)
	pgStore := storage.NewPostgresStore(pool)
	vfsSvc, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:  dataDir,
		Pool:     pool,
		EventBus: bus,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}

	router, _ := server.NewTestRouter(server.TestDeps{
		Config: config.Config{
			DataDir:        dataDir,
			PublicURL:      "https://app.fdbase.test",
			TrustedProxies: []string{"10.0.0.0/8"},
		},
		DBPool:   pool,
		Store:    pgStore,
		Auth:     authSvc,
		OIDC:     oidcSvc,
		KBVFS:    vfsSvc,
		EventBus: bus,
	})

	doReq := func(method, path string, cookie *http.Cookie, bearer string, body any, extraHeaders map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		var rdr *bytes.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			rdr = bytes.NewReader(raw)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, "https://app.fdbase.test"+path, rdr)
		req.RemoteAddr = "198.51.100.20:41234"
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if cookie != nil {
			req.AddCookie(cookie)
			req.Header.Set("Origin", "https://app.fdbase.test")
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		for k, v := range extraHeaders {
			if v == "" {
				req.Header.Del(k)
			} else {
				req.Header.Set(k, v)
			}
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	extractSessionCookie := func(rec *httptest.ResponseRecorder) *http.Cookie {
		for _, c := range rec.Result().Cookies() {
			if c.Name == auth.SessionCookieName && c.Value != "" {
				return c
			}
		}
		return nil
	}

	// Bootstrap Org A + Owner A.
	bootRec := doReq(http.MethodPost, "/api/v1/setup/bootstrap", nil, "", map[string]any{
		"org_name": "Org Alpha",
		"mode":     "enterprise",
		"username": "owner_a",
		"password": "OwnerPassword123!",
	}, nil)
	if bootRec.Code != http.StatusCreated {
		t.Fatalf("bootstrap failed: %d %s", bootRec.Code, bootRec.Body.String())
	}
	ownerACookie := extractSessionCookie(bootRec)
	var bootOut struct {
		Org  auth.Organization `json:"org"`
		User auth.User         `json:"user"`
	}
	_ = json.Unmarshal(bootRec.Body.Bytes(), &bootOut)

	// Create Admin A in Org A.
	adminARec := doReq(http.MethodPost, "/api/v1/users", ownerACookie, "", map[string]any{
		"username": "admin_a",
		"role":     "admin",
		"password": "AdminPassword123!",
	}, nil)
	if adminARec.Code != http.StatusCreated {
		t.Fatalf("create admin_a failed: %d %s", adminARec.Code, adminARec.Body.String())
	}
	adminALogin := doReq(http.MethodPost, "/api/v1/auth/login", nil, "", map[string]any{
		"username": "admin_a",
		"password": "AdminPassword123!",
	}, nil)
	if adminALogin.Code != http.StatusOK {
		t.Fatalf("login admin_a failed: %d %s", adminALogin.Code, adminALogin.Body.String())
	}
	adminACookie := extractSessionCookie(adminALogin)

	// Create Org B + Owner B directly in DB and log in as Owner B.
	var orgBID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode)
		VALUES ('org-beta', 'Org Beta', 'enterprise')
		RETURNING id::text
	`).Scan(&orgBID); err != nil {
		t.Fatalf("insert org beta: %v", err)
	}
	ownerBHash, err := fdcrypto.NewPasswordHasher(0).Hash(ctx, "OwnerBPassword123!")
	if err != nil {
		t.Fatalf("hash owner_b: %v", err)
	}
	var ownerBID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, password_hash, role, status)
		VALUES ($1::uuid, 'owner_b', 'owner_b@beta.test', 'Owner Beta', $2, 'owner', 'active')
		RETURNING id::text
	`, orgBID, ownerBHash).Scan(&ownerBID); err != nil {
		t.Fatalf("insert owner_b: %v", err)
	}
	ownerBLogin := doReq(http.MethodPost, "/api/v1/auth/login", nil, "", map[string]any{
		"username": "owner_b",
		"password": "OwnerBPassword123!",
	}, nil)
	if ownerBLogin.Code != http.StatusOK {
		t.Fatalf("login owner_b failed: %d %s", ownerBLogin.Code, ownerBLogin.Body.String())
	}
	ownerBCookie := extractSessionCookie(ownerBLogin)

	// -------------------------------------------------------------------------
	// 1. PAT-to-Cookie /web-ticket escalation & PAT Scope enforcement
	// -------------------------------------------------------------------------
	t.Run("PAT_Scopes_And_WebTicket_Guard", func(t *testing.T) {
		readPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "read-only-pat", []string{"read"}, nil)
		if err != nil {
			t.Fatalf("CreateAPIToken read: %v", err)
		}
		fullPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "full-pat", []string{"*"}, nil)
		if err != nil {
			t.Fatalf("CreateAPIToken full: %v", err)
		}
		fakeDesktopPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "fake-desktop-pat", []string{"desktop"}, nil)
		if err != nil {
			t.Fatalf("CreateAPIToken fake desktop: %v", err)
		}

		// ["read"] PAT can call GET /api/v1/spaces -> 200.
		if rec := doReq(http.MethodGet, "/api/v1/spaces", nil, readPAT.RawToken, nil, nil); rec.Code != http.StatusOK {
			t.Fatalf("read PAT GET /spaces = %d, want 200: %s", rec.Code, rec.Body.String())
		}
		// ["read"] PAT MUST get 403 on POST /api/v1/auth/web-ticket.
		if rec := doReq(http.MethodPost, "/api/v1/auth/web-ticket", nil, readPAT.RawToken, nil, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("read PAT POST /web-ticket = %d, want 403: %s", rec.Code, rec.Body.String())
		}
		// ["read"] PAT MUST get 403 on mutating endpoint POST /api/v1/spaces.
		if rec := doReq(http.MethodPost, "/api/v1/spaces", nil, readPAT.RawToken, map[string]any{
			"slug": "read-pat-blocked",
			"name": "Should Fail",
		}, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("read PAT POST /spaces = %d, want 403: %s", rec.Code, rec.Body.String())
		}
		// Non-desktop ["*"] PAT MUST get 403 on POST /api/v1/auth/web-ticket.
		if rec := doReq(http.MethodPost, "/api/v1/auth/web-ticket", nil, fullPAT.RawToken, nil, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("wildcard non-desktop PAT POST /web-ticket = %d, want 403: %s", rec.Code, rec.Body.String())
		}
		// Regular fdb_ PAT with ["desktop"] scope (not fdb_dt_) MUST get 403 on POST /api/v1/auth/web-ticket.
		if rec := doReq(http.MethodPost, "/api/v1/auth/web-ticket", nil, fakeDesktopPAT.RawToken, nil, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("non-fdb_dt_ PAT with desktop scope POST /web-ticket = %d, want 403: %s", rec.Code, rec.Body.String())
		}
	})

	// -------------------------------------------------------------------------
	// 2. Admin->Owner PAT rotation / revocation & session revocation HTTP guards
	// -------------------------------------------------------------------------
	t.Run("Admin_Cannot_Rotate_Or_Revoke_Owner_Credentials", func(t *testing.T) {
		ownerPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "owner-http-pat", []string{"cli"}, nil)
		if err != nil {
			t.Fatalf("CreateAPIToken owner: %v", err)
		}
		if rec := doReq(http.MethodPost, "/api/v1/auth/tokens/"+ownerPAT.Token.ID+"/rotate", adminACookie, "", map[string]any{"expires_in_days": 30}, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("admin rotate owner PAT status = %d, want 403: %s", rec.Code, rec.Body.String())
		}
		if rec := doReq(http.MethodDelete, "/api/v1/auth/tokens/"+ownerPAT.Token.ID, adminACookie, "", nil, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("admin revoke owner PAT status = %d, want 403: %s", rec.Code, rec.Body.String())
		}
		// Grab owner's session ID and verify admin gets 403 on DELETE /api/v1/auth/sessions/{id}.
		sessRec := doReq(http.MethodGet, "/api/v1/auth/sessions", ownerACookie, "", nil, nil)
		var sessOut struct {
			Items []auth.SessionInfo `json:"items"`
		}
		_ = json.Unmarshal(sessRec.Body.Bytes(), &sessOut)
		if len(sessOut.Items) == 0 {
			t.Fatalf("expected owner to have >=1 session")
		}
		if rec := doReq(http.MethodDelete, "/api/v1/auth/sessions/"+sessOut.Items[0].ID, adminACookie, "", nil, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("admin revoke owner session status = %d, want 403: %s", rec.Code, rec.Body.String())
		}
	})

	// -------------------------------------------------------------------------
	// 3. Cross-Org Space Enumeration, Same-Slug Isolation, Upload IDOR & DeleteSpace Cookie
	// -------------------------------------------------------------------------
	t.Run("CrossOrg_Spaces_SameSlug_UploadIDOR_DeleteSpace", func(t *testing.T) {
		// Org A creates space "finance" and "alpha-only".
		recA := doReq(http.MethodPost, "/api/v1/spaces", ownerACookie, "", map[string]any{
			"slug": "finance",
			"name": "Alpha Finance",
		}, nil)
		if recA.Code != http.StatusCreated {
			t.Fatalf("Org A create finance space: %d %s", recA.Code, recA.Body.String())
		}
		recA2 := doReq(http.MethodPost, "/api/v1/spaces", ownerACookie, "", map[string]any{
			"slug": "alpha-only",
			"name": "Alpha Only",
		}, nil)
		if recA2.Code != http.StatusCreated {
			t.Fatalf("Org A create alpha-only space: %d %s", recA2.Code, recA2.Body.String())
		}

		// Org B creates space with IDENTICAL slug "finance".
		recB := doReq(http.MethodPost, "/api/v1/spaces", ownerBCookie, "", map[string]any{
			"slug": "finance",
			"name": "Beta Finance",
		}, nil)
		if recB.Code != http.StatusCreated {
			t.Fatalf("Org B create finance space: %d %s", recB.Code, recB.Body.String())
		}
		var spA, spB storage.Space
		_ = json.Unmarshal(recA.Body.Bytes(), &spA)
		_ = json.Unmarshal(recB.Body.Bytes(), &spB)
		if spA.ID == spB.ID || spA.MountPath == spB.MountPath {
			t.Fatalf("expected distinct space IDs and mount paths across orgs: A=%+v B=%+v", spA, spB)
		}

		// Org B admin listing spaces MUST see 0 Org A spaces!
		listBRec := doReq(http.MethodGet, "/api/v1/spaces", ownerBCookie, "", nil, nil)
		if listBRec.Code != http.StatusOK {
			t.Fatalf("Org B GET /spaces: %d %s", listBRec.Code, listBRec.Body.String())
		}
		var listB struct {
			Items []storage.Space `json:"items"`
		}
		_ = json.Unmarshal(listBRec.Body.Bytes(), &listB)
		for _, sp := range listB.Items {
			if sp.Slug == "alpha-only" || sp.ID == spA.ID || (sp.OrgID != "" && sp.OrgID != orgBID) {
				t.Fatalf("SECURITY LEAK: Org B GET /spaces returned Org A space: %+v", sp)
			}
		}

		// Same-slug GET /api/v1/spaces/finance resolves independently for Org A vs Org B!
		getARec := doReq(http.MethodGet, "/api/v1/spaces/finance", ownerACookie, "", nil, nil)
		getBRec := doReq(http.MethodGet, "/api/v1/spaces/finance", ownerBCookie, "", nil, nil)
		if getARec.Code != http.StatusOK || getBRec.Code != http.StatusOK {
			t.Fatalf("GET /spaces/finance A=%d (%s), B=%d (%s)", getARec.Code, getARec.Body.String(), getBRec.Code, getBRec.Body.String())
		}
		if !strings.Contains(getARec.Body.String(), "Alpha Finance") || !strings.Contains(getBRec.Body.String(), "Beta Finance") {
			t.Fatalf("same-slug resolution collided: A=%s B=%s", getARec.Body.String(), getBRec.Body.String())
		}

		// Same-slug file write & read on disk MUST be completely isolated!
		putA := doReq(http.MethodPut, "/api/v1/spaces/finance/file", ownerACookie, "", map[string]any{
			"path":    "report.md",
			"content": "ALPHA_CONFIDENTIAL_DATA",
		}, nil)
		if putA.Code != http.StatusOK {
			t.Fatalf("Org A write report.md: %d %s", putA.Code, putA.Body.String())
		}
		putB := doReq(http.MethodPut, "/api/v1/spaces/finance/file", ownerBCookie, "", map[string]any{
			"path":    "report.md",
			"content": "BETA_CONFIDENTIAL_DATA",
		}, nil)
		if putB.Code != http.StatusOK {
			t.Fatalf("Org B write report.md: %d %s", putB.Code, putB.Body.String())
		}
		readA := doReq(http.MethodGet, "/api/v1/spaces/finance/file?path=report.md", ownerACookie, "", nil, nil)
		readB := doReq(http.MethodGet, "/api/v1/spaces/finance/file?path=report.md", ownerBCookie, "", nil, nil)
		if !strings.Contains(readA.Body.String(), "ALPHA_CONFIDENTIAL_DATA") || strings.Contains(readA.Body.String(), "BETA_CONFIDENTIAL_DATA") {
			t.Fatalf("Org A read corrupted/leaked: %d %s", readA.Code, readA.Body.String())
		}
		if !strings.Contains(readB.Body.String(), "BETA_CONFIDENTIAL_DATA") || strings.Contains(readB.Body.String(), "ALPHA_CONFIDENTIAL_DATA") {
			t.Fatalf("Org B read corrupted/leaked: %d %s", readB.Code, readB.Body.String())
		}
		if filepath.Clean(spA.MountPath) == filepath.Clean(spB.MountPath) {
			t.Fatalf("expected distinct mount paths, got %q", spA.MountPath)
		}

		// Cross-space upload /complete IDOR: init upload in "finance", upload part 1, try completing under "alpha-only" -> 403/404!
		payload := []byte("hello-upload-idor")
		initRec := doReq(http.MethodPost, "/api/v1/spaces/finance/uploads/init", ownerACookie, "", map[string]any{
			"path":       "idor.txt",
			"total_size": len(payload),
			"mime_type":  "text/plain",
		}, nil)
		if initRec.Code != http.StatusOK && initRec.Code != http.StatusCreated {
			t.Fatalf("init upload failed: %d %s", initRec.Code, initRec.Body.String())
		}
		var initOut struct {
			UploadID string `json:"upload_id"`
		}
		_ = json.Unmarshal(initRec.Body.Bytes(), &initOut)

		partReq := httptest.NewRequest(http.MethodPut, "https://app.fdbase.test/api/v1/spaces/finance/uploads/"+initOut.UploadID+"/parts/1", bytes.NewReader(payload))
		partReq.AddCookie(ownerACookie)
		partReq.Header.Set("Origin", "https://app.fdbase.test")
		partRec := httptest.NewRecorder()
		router.ServeHTTP(partRec, partReq)
		if partRec.Code != http.StatusOK {
			t.Fatalf("upload part failed: %d %s", partRec.Code, partRec.Body.String())
		}

		// Attempt cross-space /complete under alpha-only -> MUST return 403 or 404!
		idorRec := doReq(http.MethodPost, "/api/v1/spaces/alpha-only/uploads/"+initOut.UploadID+"/complete", ownerACookie, "", nil, nil)
		if idorRec.Code != http.StatusForbidden && idorRec.Code != http.StatusNotFound {
			t.Fatalf("cross-space upload /complete status = %d, want 403 or 404: %s", idorRec.Code, idorRec.Body.String())
		}

		// DeleteSpace MUST require interactive session cookie (Bearer PAT rejected with 403).
		ownerFullPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "owner-delete-pat", []string{"*"}, nil)
		if err != nil {
			t.Fatalf("CreateAPIToken: %v", err)
		}
		if delPATRec := doReq(http.MethodDelete, "/api/v1/spaces/alpha-only", nil, ownerFullPAT.RawToken, nil, nil); delPATRec.Code != http.StatusForbidden {
			t.Fatalf("DELETE /spaces with Bearer PAT status = %d, want 403: %s", delPATRec.Code, delPATRec.Body.String())
		}
	})

	// -------------------------------------------------------------------------
	// 4. Logout CSRF, Untrusted X-Forwarded-Host, and allow_password_login=false -> 403
	// -------------------------------------------------------------------------
	t.Run("LogoutCSRF_UntrustedXFH_And_SSOOnlyLogin", func(t *testing.T) {
		// Cookie logout WITHOUT Origin header MUST be rejected with 403!
		csrfLogout := doReq(http.MethodPost, "/api/v1/auth/logout", ownerBCookie, "", nil, map[string]string{
			"Origin": "",
		})
		if csrfLogout.Code != http.StatusForbidden {
			t.Fatalf("cookie POST /auth/logout without Origin status = %d, want 403: %s", csrfLogout.Code, csrfLogout.Body.String())
		}

		// Untrusted X-Forwarded-Host MUST NOT poison pair-code origin!
		pairRec := doReq(http.MethodPost, "/api/v1/auth/pair-codes", ownerACookie, "", nil, map[string]string{
			"X-Forwarded-Host":  "evil.attacker.com",
			"X-Forwarded-Proto": "http",
		})
		if pairRec.Code != http.StatusCreated {
			t.Fatalf("create pair code: %d %s", pairRec.Code, pairRec.Body.String())
		}
		if strings.Contains(pairRec.Body.String(), "evil.attacker.com") {
			t.Fatalf("SECURITY: untrusted X-Forwarded-Host poisoned pair_uri: %s", pairRec.Body.String())
		}

		// Disable allow_password_login on Org B -> POST /api/v1/auth/login returns 403!
		if _, err := pool.Exec(ctx, `
			UPDATE organizations
			SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{allow_password_login}', 'false'::jsonb)
			WHERE id = $1::uuid
		`, orgBID); err != nil {
			t.Fatalf("disable allow_password_login on org B: %v", err)
		}
		ssoOnlyLogin := doReq(http.MethodPost, "/api/v1/auth/login", nil, "", map[string]any{
			"username": "owner_b",
			"password": "OwnerBPassword123!",
		}, nil)
		if ssoOnlyLogin.Code != http.StatusForbidden {
			t.Fatalf("POST /auth/login when allow_password_login=false status = %d, want 403: %s", ssoOnlyLogin.Code, ssoOnlyLogin.Body.String())
		}
	})
}
