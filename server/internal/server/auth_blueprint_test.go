package server_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func setupBlueprintPGTestEnv(t *testing.T, setupToken string) (ts *httptest.Server, deps server.TestDeps, pool *pgxpool.Pool) {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 blueprint integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_bptest_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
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
	pool, err = pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect isolated db: %v", err)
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

	dir := t.TempDir()
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{DataDir: dir, DisableEnv: true})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })

	authSvc := auth.NewService(pool, bus)
	authEvents := auth.NewEventHub()
	runTokens, err := gateway.NewRunTokenManager(vault, time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}
	pgStore := storage.NewPostgresStore(pool)
	convStore := conversations.NewPGStore(pool)
	convHub := conversations.NewHub(0)
	convSvc := conversations.NewService(convStore, convHub, nil, nil)

	devMod, err := devstudio.NewModule(devstudio.ServiceConfig{
		Pool:         pool,
		DirectPool:   pool,
		Vault:        vault,
		EventBus:     bus,
		ArtifactsDir: dir,
	})
	if err != nil {
		t.Fatalf("devstudio.NewModule: %v", err)
	}
	if err := devMod.Init(ctx, nil); err != nil {
		t.Fatalf("devMod.Init: %v", err)
	}
	wsHub := bridge.NewComputeNodeWSHub()
	t.Cleanup(func() { _ = wsHub.Close() })

	deps = server.TestDeps{
		Config: config.Config{
			Port:        "8080",
			DataDir:     dir,
			DatabaseURL: u.String(),
			SetupToken:  setupToken,
		},
		DBPool:         pool,
		Store:          pgStore,
		Auth:           authSvc,
		AuthEvents:     authEvents,
		Brand:          brand.NewManager(dir),
		RunTokens:      runTokens,
		Conversations:  convSvc,
		DevStudio:      devMod.Service(),
		ComputeNodeHub: wsHub,
		EventBus:       bus,
	}

	// Placeholder OIDC service (replaced in OIDC test if mock IdP HTTP client needed).
	deps.OIDC = auth.NewOIDCService(pool, authSvc, vault)

	r, _ := server.NewTestRouter(deps)
	ts = httptest.NewServer(r)
	t.Cleanup(ts.Close)
	return ts, deps, pool
}

func doAPIReq(t *testing.T, method, rawURL string, cookie *http.Cookie, bearer string, headers map[string]string, body any) (*http.Response, []byte) {
	t.Helper()
	var bodyReader *bytes.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		bodyReader = bytes.NewReader(b)
	} else {
		bodyReader = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, rawURL, bodyReader)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
		if u, err := url.Parse(rawURL); err == nil {
			req.Header.Set("Origin", u.Scheme+"://"+u.Host)
		}
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
		Timeout: 10 * time.Second,
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("HTTP %s %s failed: %v", method, rawURL, err)
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	return resp, buf.Bytes()
}

func extractSessionCookie(resp *http.Response) *http.Cookie {
	for _, c := range resp.Cookies() {
		if c.Name == auth.SessionCookieName {
			return c
		}
	}
	return nil
}

func TestBlueprint_CapabilitiesSetupTokenSystemInfoAndLifecycle_PG17(t *testing.T) {
	ts, deps, _ := setupBlueprintPGTestEnv(t, "secret-setup-token-999")

	// 1. GET /api/v1/capabilities is public and reflects setup_required=true & setup_token_required=true.
	resp, raw := doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/capabilities", nil, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("capabilities status=%d body=%s", resp.StatusCode, raw)
	}
	var caps struct {
		ServerVersion        string   `json:"server_version"`
		APIVersion           string   `json:"api_version"`
		MinDesktopVersion    string   `json:"min_desktop_version"`
		WSProtocolVersion    int      `json:"ws_protocol_version"`
		SetupRequired        bool     `json:"setup_required"`
		SetupTokenRequired   bool     `json:"setup_token_required"`
		PasswordLoginEnabled bool     `json:"password_login_enabled"`
		OIDCEnabled          bool     `json:"oidc_enabled"`
		Features             []string `json:"features"`
	}
	if err := json.Unmarshal(raw, &caps); err != nil {
		t.Fatalf("unmarshal capabilities: %v", err)
	}
	if caps.APIVersion != "v1" || caps.MinDesktopVersion != "0.2.0" || caps.WSProtocolVersion != 1 ||
		!caps.SetupRequired || !caps.SetupTokenRequired || !caps.PasswordLoginEnabled {
		t.Fatalf("unexpected capabilities: %+v", caps)
	}
	if len(caps.Features) < 7 {
		t.Fatalf("expected all 7 features, got %v", caps.Features)
	}

	// 2. /api/v1/system/info MUST reject unauthenticated callers with 401!
	resp, _ = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/system/info", nil, "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated /api/v1/system/info, got %d", resp.StatusCode)
	}

	// 3. Setup bootstrap rejects missing/wrong setup token (403) and succeeds with valid X-FDBase-Setup-Token (201).
	bootBody := map[string]any{
		"org_name": "Acme Corp",
		"mode":     "opc",
		"username": "owner1",
		"email":    "owner1@acme.test",
		"password": "OwnerPassword123!",
	}
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/setup/bootstrap", nil, "", nil, bootBody)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 bootstrap without setup token, got %d", resp.StatusCode)
	}
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/setup/bootstrap", nil, "", map[string]string{
		"X-FDBase-Setup-Token": "secret-setup-token-999",
	}, bootBody)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 bootstrap with valid setup token, got %d: %s", resp.StatusCode, raw)
	}
	ownerCookie := extractSessionCookie(resp)
	if ownerCookie == nil {
		t.Fatalf("expected owner session cookie from bootstrap")
	}

	// Owner can access /api/v1/system/info now.
	resp, _ = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/system/info", ownerCookie, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 /api/v1/system/info for owner, got %d", resp.StatusCode)
	}

	// 4. PATCH /api/v1/auth/organization lets owner switch mode opc -> enterprise.
	resp, raw = doAPIReq(t, http.MethodPatch, ts.URL+"/api/v1/auth/organization", ownerCookie, "", nil, map[string]any{
		"mode": "enterprise",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"mode":"enterprise"`) {
		t.Fatalf("expected org mode switch to enterprise, got %d: %s", resp.StatusCode, raw)
	}

	// 5. PATCH /api/v1/auth/me updates profile.
	resp, raw = doAPIReq(t, http.MethodPatch, ts.URL+"/api/v1/auth/me", ownerCookie, "", nil, map[string]any{
		"display_name": "Chief Owner",
		"locale":       "zh-CN",
		"timezone":     "Asia/Shanghai",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"Chief Owner"`) || !strings.Contains(string(raw), `"Asia/Shanghai"`) {
		t.Fatalf("unexpected PATCH /auth/me response: %d %s", resp.StatusCode, raw)
	}

	// 6. Create member + admin users and verify PAT cookie-only enforcement.
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/users", ownerCookie, "", nil, map[string]any{
		"username":     "bob",
		"email":        "bob@acme.test",
		"display_name": "Bob",
		"role":         "member",
		"password":     "BobPassword123!",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create bob failed: %d %s", resp.StatusCode, raw)
	}
	var bob auth.User
	_ = json.Unmarshal(raw, &bob)

	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/users", ownerCookie, "", nil, map[string]any{
		"username":     "admin2",
		"email":        "admin2@acme.test",
		"display_name": "Admin Two",
		"role":         "admin",
		"password":     "Admin2Password123!",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create admin2 failed: %d %s", resp.StatusCode, raw)
	}

	// Issue a PAT for owner and confirm PAT is blocked (403) on sensitive cookie-only routes.
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/tokens", ownerCookie, "", nil, map[string]any{
		"name":   "cli-pat",
		"scopes": []string{"cli", "mcp"},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create pat failed: %d %s", resp.StatusCode, raw)
	}
	var createdPAT auth.CreatedAPIToken
	_ = json.Unmarshal(raw, &createdPAT)

	for _, check := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/api/v1/auth/password", map[string]any{"current_password": "OwnerPassword123!", "new_password": "NewOwnerPassword123!"}},
		{http.MethodGet, "/api/v1/auth/sessions", nil},
		{http.MethodPost, "/api/v1/auth/pair-codes", nil},
		{http.MethodPost, "/api/v1/auth/tokens", map[string]any{"name": "nested"}},
		{http.MethodPost, "/api/v1/users/" + bob.ID + "/disable", nil},
	} {
		resp, b := doAPIReq(t, check.method, ts.URL+check.path, nil, createdPAT.RawToken, nil, check.body)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected PAT blocked (403) on %s %s, got %d: %s", check.method, check.path, resp.StatusCode, b)
		}
	}

	// DELETE /api/v1/auth/tokens/current revokes the PAT itself.
	resp, _ = doAPIReq(t, http.MethodDelete, ts.URL+"/api/v1/auth/tokens/current", nil, createdPAT.RawToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 DELETE /auth/tokens/current, got %d", resp.StatusCode)
	}
	resp, _ = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/auth/me", nil, createdPAT.RawToken, nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected revoked PAT to return 401, got %d", resp.StatusCode)
	}

	// 7. Login by email + Sessions API + self password change rotating cookie & revoking sibling session.
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/login", nil, "", nil, map[string]any{
		"username": "bob@acme.test",
		"password": "BobPassword123!",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected bob login by email to succeed, got %d", resp.StatusCode)
	}
	bobCookie1 := extractSessionCookie(resp)

	// Member cannot access /api/v1/system/info (403).
	resp, _ = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/system/info", bobCookie1, "", nil, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 /api/v1/system/info for member, got %d", resp.StatusCode)
	}

	// Second login for bob.
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/login", nil, "", nil, map[string]any{
		"username": "bob",
		"password": "BobPassword123!",
	})
	bobCookie2 := extractSessionCookie(resp)

	resp, raw = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/auth/sessions", bobCookie2, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list sessions failed: %d %s", resp.StatusCode, raw)
	}
	var sessResp struct {
		Items []auth.SessionInfo `json:"items"`
	}
	_ = json.Unmarshal(raw, &sessResp)
	if len(sessResp.Items) != 2 {
		t.Fatalf("expected 2 sessions for bob, got %d", len(sessResp.Items))
	}

	// Bob changes password -> rotates bobCookie2, revokes bobCookie1.
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/password", bobCookie2, "", nil, map[string]any{
		"current_password": "BobPassword123!",
		"new_password":     "BobNewPass456!",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("change password failed: %d %s", resp.StatusCode, raw)
	}
	bobCookieRotated := extractSessionCookie(resp)
	if bobCookieRotated == nil || bobCookieRotated.Value == bobCookie2.Value {
		t.Fatalf("expected rotated session cookie after password change")
	}
	resp, _ = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/auth/me", bobCookie1, "", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected sibling session bobCookie1 revoked (401), got %d", resp.StatusCode)
	}
	resp, _ = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/auth/me", bobCookieRotated, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected rotated session to remain active (200), got %d", resp.StatusCode)
	}

	// 8. Admin reset password: admin2 cannot reset owner1 (403); owner resets bob with generated temp password + must_change_password gate.
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/login", nil, "", nil, map[string]any{
		"username": "admin2",
		"password": "Admin2Password123!",
	})
	admin2Cookie := extractSessionCookie(resp)

	// Lookup owner ID.
	resp, raw = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/auth/me", ownerCookie, "", nil, nil)
	var ownerMe struct {
		User auth.User `json:"user"`
	}
	_ = json.Unmarshal(raw, &ownerMe)

	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/users/"+ownerMe.User.ID+"/password", admin2Cookie, "", nil, map[string]any{})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected admin2 resetting owner password to be forbidden (403), got %d", resp.StatusCode)
	}

	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/users/"+bob.ID+"/password", ownerCookie, "", nil, map[string]any{})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner reset bob password failed: %d %s", resp.StatusCode, raw)
	}
	var resetResp struct {
		OK                 bool   `json:"ok"`
		TemporaryPassword  string `json:"temporary_password"`
		MustChangePassword bool   `json:"must_change_password"`
	}
	_ = json.Unmarshal(raw, &resetResp)
	if !resetResp.OK || len(resetResp.TemporaryPassword) != 16 || !resetResp.MustChangePassword {
		t.Fatalf("unexpected admin reset response: %+v", resetResp)
	}

	// Bob logs in with temporary password -> blocked on /api/v1/spaces with 403 password_change_required!
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/login", nil, "", nil, map[string]any{
		"username": "bob",
		"password": resetResp.TemporaryPassword,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bob login with temp password failed: %d", resp.StatusCode)
	}
	bobTempCookie := extractSessionCookie(resp)

	resp, raw = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/spaces", bobTempCookie, "", nil, nil)
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(raw), `"password_change_required"`) {
		t.Fatalf("expected 403 password_change_required on /api/v1/spaces, got %d: %s", resp.StatusCode, raw)
	}
	// /api/v1/auth/me is still allowed.
	resp, _ = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/auth/me", bobTempCookie, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected /api/v1/auth/me allowed during must_change_password, got %d", resp.StatusCode)
	}
	// Changing password clears must_change_password and unlocks /api/v1/spaces.
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/password", bobTempCookie, "", nil, map[string]any{
		"current_password": resetResp.TemporaryPassword,
		"new_password":     "BobFinalPass789!",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bob change password from temp failed: %d", resp.StatusCode)
	}
	bobFinalCookie := extractSessionCookie(resp)
	resp, _ = doAPIReq(t, http.MethodGet, ts.URL+"/api/v1/spaces", bobFinalCookie, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected /api/v1/spaces unlocked after password change, got %d", resp.StatusCode)
	}

	// 9. Login rate limiting: 5 bad attempts -> 6th returns 429 Too Many Requests.
	deps.Auth.RateLimiter().Reset()
	for i := 0; i < 5; i++ {
		r, _ := doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/login", nil, "", nil, map[string]any{
			"username": "bob",
			"password": "WrongPassword!",
		})
		if r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("bad login attempt %d expected 401, got %d", i+1, r.StatusCode)
		}
	}
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/login", nil, "", nil, map[string]any{
		"username": "bob",
		"password": "BobFinalPass789!",
	})
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on 6th attempt after 5 failures, got %d", resp.StatusCode)
	}
	deps.Auth.RateLimiter().Reset()

	// 10. Disable + Enable user + 3-second offboarding WS DisconnectUser + VerifyNodeToken rejection + /api/v1/auth/events SSE!
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/compute-nodes/enroll", bobFinalCookie, "", nil, map[string]any{
		"slug":  "bob-macbook",
		"name":  "Bob MacBook",
		"scope": "personal",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("enroll bob compute node failed: %d %s", resp.StatusCode, raw)
	}
	var enrolled devstudio.EnrollComputeNodeResult
	_ = json.Unmarshal(raw, &enrolled)

	// Connect Bob's ComputeNode Reverse WS tunnel.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/compute-nodes/bob-macbook/ws"
	wsCtx, wsCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + enrolled.NodeToken}},
	})
	if err != nil {
		t.Fatalf("dial compute node ws: %v", err)
	}
	defer wsConn.CloseNow()

	// Subscribe to GET /api/v1/auth/events as Bob.
	sseCtx, sseCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/v1/auth/events", nil)
	sseReq.AddCookie(bobFinalCookie)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil || sseResp.StatusCode != http.StatusOK {
		t.Fatalf("open /api/v1/auth/events failed: resp=%v err=%v", sseResp, err)
	}
	defer sseResp.Body.Close()
	sseReader := bufio.NewReader(sseResp.Body)
	// Read initial ": connected" comment to ensure subscription is active.
	if _, err := sseReader.ReadString('\n'); err != nil {
		t.Fatalf("read initial SSE line: %v", err)
	}

	wsCloseCh := make(chan error, 1)
	go func() {
		_, _, rErr := wsConn.Read(wsCtx)
		wsCloseCh <- rErr
	}()

	// Disable Bob -> must kick WS with 4403, emit auth_revoked on /api/v1/auth/events, and make VerifyNodeToken fail!
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/users/"+bob.ID+"/disable", ownerCookie, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("disable bob failed: %d %s", resp.StatusCode, raw)
	}

	select {
	case closeErr := <-wsCloseCh:
		status := websocket.CloseStatus(closeErr)
		if status != bridge.StatusCodeUserDisabled {
			t.Fatalf("expected ComputeNode WS close code 4403, got %d (err=%v)", status, closeErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for ComputeNode WS disconnect on DisableUser")
	}

	// Verify /api/v1/auth/events pushed event: auth_revoked.
	var sseBuf strings.Builder
	for {
		line, rErr := sseReader.ReadString('\n')
		sseBuf.WriteString(line)
		if strings.Contains(sseBuf.String(), "event: auth_revoked") {
			break
		}
		if rErr != nil {
			t.Fatalf("SSE ended before auth_revoked: %v (got %q)", rErr, sseBuf.String())
		}
	}

	// Verify VerifyNodeToken rejects disabled owner even if token somehow remained.
	if _, err := deps.DevStudio.VerifyNodeToken(context.Background(), "bob-macbook", enrolled.NodeToken); err == nil {
		t.Fatalf("expected VerifyNodeToken to reject revoked/disabled user's node token")
	}

	// Re-enable Bob and verify DELETE /api/v1/compute-nodes/{slug} disconnects WS with 4401.
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/users/"+bob.ID+"/enable", ownerCookie, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("enable bob failed: %d", resp.StatusCode)
	}
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/login", nil, "", nil, map[string]any{
		"username": "bob",
		"password": "BobFinalPass789!",
	})
	bobReenabledCookie := extractSessionCookie(resp)

	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/compute-nodes/enroll", bobReenabledCookie, "", nil, map[string]any{
		"slug":  "bob-macbook",
		"name":  "Bob MacBook",
		"scope": "personal",
	})
	_ = json.Unmarshal(raw, &enrolled)
	wsConn2, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + enrolled.NodeToken}},
	})
	if err != nil {
		t.Fatalf("re-dial compute node ws: %v", err)
	}
	defer wsConn2.CloseNow()
	wsCloseCh2 := make(chan error, 1)
	go func() {
		_, _, rErr := wsConn2.Read(wsCtx)
		wsCloseCh2 <- rErr
	}()

	resp, _ = doAPIReq(t, http.MethodDelete, ts.URL+"/api/v1/compute-nodes/bob-macbook", bobReenabledCookie, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE /api/v1/compute-nodes/bob-macbook failed: %d", resp.StatusCode)
	}
	select {
	case closeErr := <-wsCloseCh2:
		if websocket.CloseStatus(closeErr) != bridge.StatusCodeAuthRevoked {
			t.Fatalf("expected WS close code 4401 on DELETE node, got %d (err=%v)", websocket.CloseStatus(closeErr), closeErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for WS 4401 disconnect on DELETE compute node")
	}

	// 11. Run Sync Ownership Security: member cannot sync another user's run; initiator can.
	// Grant bob write access to org-all space so space permission passes and ownership guard is exercised!
	resp, _ = doAPIReq(t, http.MethodPut, ts.URL+"/api/v1/spaces/org-all/grants", ownerCookie, "", nil, map[string]any{
		"subject_type": "user",
		"subject_id":   bob.ID,
		"permission":   "write",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("grant bob write on org-all failed: %d", resp.StatusCode)
	}
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/conversations", ownerCookie, "", nil, map[string]any{
		"space_slug": "org-all",
		"title":      "Ownership Sync Test",
	})
	var conv conversations.Conversation
	_ = json.Unmarshal(raw, &conv)

	// Owner starts an desktop_local run.
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/conversations/"+conv.ID+"/messages", ownerCookie, "", nil, map[string]any{
		"content":            "run local",
		"engine":             "acp:codex",
		"execution_locality": "desktop_local",
		"billing_mode":       "byos_subscription",
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("send desktop_local message failed: %d %s", resp.StatusCode, raw)
	}
	var sendRes conversations.SendUserMessageResult
	_ = json.Unmarshal(raw, &sendRes)

	// Bob tries to sync Owner's run -> MUST be rejected with 403!
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/conversations/"+conv.ID+"/runs/"+sendRes.Run.ID+"/sync", bobReenabledCookie, "", nil, map[string]any{
		"lease_epoch": 1,
		"phase":       "final",
		"status":      "completed",
		"content_md":  "hijacked!",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when non-initiator member tries to sync run, got %d: %s", resp.StatusCode, raw)
	}
	// Owner syncs own run -> 200 OK.
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/conversations/"+conv.ID+"/runs/"+sendRes.Run.ID+"/sync", ownerCookie, "", nil, map[string]any{
		"lease_epoch": 1,
		"phase":       "final",
		"status":      "completed",
		"content_md":  "legit owner sync",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 when owner syncs own run, got %d: %s", resp.StatusCode, raw)
	}

	// 12. Pair codes: create -> preview (non-consuming) -> redeem (atomic + enroll_node) -> replay rejected (401).
	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/pair-codes", ownerCookie, "", nil, nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create pair code failed: %d %s", resp.StatusCode, raw)
	}
	var pairCreated struct {
		Code      string    `json:"code"`
		ExpiresAt time.Time `json:"expires_at"`
		PairURI   string    `json:"pair_uri"`
	}
	_ = json.Unmarshal(raw, &pairCreated)
	if pairCreated.Code == "" || !strings.HasPrefix(pairCreated.PairURI, "fdb://pair?") {
		t.Fatalf("unexpected pair code output: %+v", pairCreated)
	}

	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/pair-codes/preview", nil, "", nil, map[string]any{
		"code": pairCreated.Code,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("preview pair code failed: %d %s", resp.StatusCode, raw)
	}
	var preview auth.PairCodePreview
	_ = json.Unmarshal(raw, &preview)
	if preview.Username != "owner1" || preview.OrgName != "Acme Corp" {
		t.Fatalf("unexpected pair preview: %+v", preview)
	}

	resp, raw = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/pair-codes/redeem", nil, "", nil, map[string]any{
		"code":        pairCreated.Code,
		"device_name": "Owner Mac Studio",
		"device_id":   "mac-studio-01",
		"enroll_node": true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("redeem pair code failed: %d %s", resp.StatusCode, raw)
	}
	if extractSessionCookie(resp) == nil {
		t.Fatalf("expected Set-Cookie from pair code redeem")
	}
	var redeemOut struct {
		User      auth.User              `json:"user"`
		SessionID string                 `json:"session_id"`
		Node      *devstudio.ComputeNode `json:"node"`
		NodeToken string                 `json:"node_token"`
	}
	_ = json.Unmarshal(raw, &redeemOut)
	if redeemOut.User.Username != "owner1" || redeemOut.SessionID == "" || redeemOut.Node == nil || !strings.HasPrefix(redeemOut.NodeToken, devstudio.NodeTokenPrefix) {
		t.Fatalf("unexpected pair redeem output: %+v", redeemOut)
	}

	// Second redeem of same code MUST fail with 401!
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/pair-codes/redeem", nil, "", nil, map[string]any{
		"code": pairCreated.Code,
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected replayed pair code redeem to fail with 401, got %d", resp.StatusCode)
	}
}

func TestBlueprint_DesktopOIDCExchangePKCE_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 desktop OIDC test")
	}

	// Spin up an in-process mock OIDC IdP (RS256).
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	var idp *httptest.Server
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":                 idp.URL,
			"authorization_endpoint": idp.URL + "/authorize",
			"token_endpoint":         idp.URL + "/token",
			"jwks_uri":               idp.URL + "/jwks.json",
		})
	})
	mux.HandleFunc("/jwks.json", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []any{map[string]any{
				"kty": "RSA", "use": "sig", "alg": "RS256", "kid": "k1",
				"n": base64.RawURLEncoding.EncodeToString(rsaKey.PublicKey.N.Bytes()),
				"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsaKey.PublicKey.E)).Bytes()),
			}},
		})
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		nonce := strings.TrimPrefix(r.FormValue("code"), "code:")
		hdr, _ := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT", "kid": "k1"})
		pld, _ := json.Marshal(map[string]any{
			"iss":            idp.URL,
			"sub":            "sub-desktop-user",
			"aud":            "fdbase-client",
			"exp":            time.Now().Add(5 * time.Minute).Unix(),
			"iat":            time.Now().Unix(),
			"nonce":          nonce,
			"email":          "sso-user@acme.test",
			"email_verified": true,
			"name":           "SSO Desktop User",
		})
		signingInput := base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(pld)
		digest := sha256.Sum256([]byte(signingInput))
		sig, _ := rsa.SignPKCS1v15(rand.Reader, rsaKey, crypto.SHA256, digest[:])
		idToken := signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
		_ = json.NewEncoder(w).Encode(map[string]any{"id_token": idToken})
	})
	idp = httptest.NewServer(mux)
	defer idp.Close()

	// Setup isolated DB + router with mock IdP HTTP client.
	ctx := context.Background()
	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatal(err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_oidcbp_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		_, _ = adminPool.Exec(context.Background(), fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})
	u, _ := url.Parse(baseDSN)
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	if err := auth.EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	vault, _ := platformcrypto.NewVault(platformcrypto.VaultConfig{DataDir: dir, DisableEnv: true})
	authSvc := auth.NewService(pool, nil)
	oidcSvc := auth.NewOIDCService(pool, authSvc, vault, auth.WithOIDCHTTPClient(idp.Client()))
	if _, err := oidcSvc.UpsertProvider(ctx, auth.UpsertOIDCProviderInput{
		Slug:        "corp",
		DisplayName: "Corp SSO",
		IssuerURL:   idp.URL,
		ClientID:    "fdbase-client",
	}); err != nil {
		t.Fatalf("UpsertProvider: %v", err)
	}
	r, _ := server.NewTestRouter(server.TestDeps{
		Config: config.Config{Port: "8080", DataDir: dir, DatabaseURL: u.String()},
		DBPool: pool,
		Store:  storage.NewPostgresStore(pool),
		Auth:   authSvc,
		OIDC:   oidcSvc,
	})
	ts := httptest.NewServer(r)
	defer ts.Close()

	// PKCE verifier & challenge.
	verifier := "desktop-pkce-verifier-" + uuid.NewString()
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])

	// 1. Start desktop OIDC login with loopback_port=19876.
	loginURL := fmt.Sprintf("%s/api/v1/auth/oidc/corp/login?client=desktop&code_challenge=%s&loopback_port=19876", ts.URL, url.QueryEscape(challenge))
	resp, _ := doAPIReq(t, http.MethodGet, loginURL, nil, "", nil, nil)
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("expected 302 from oidc login, got %d", resp.StatusCode)
	}
	authzURL, err := url.Parse(resp.Header.Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	state := authzURL.Query().Get("state")
	nonce := authzURL.Query().Get("nonce")

	// 2. Callback redirects to http://127.0.0.1:19876/cb?code=...&origin=... without setting browser cookie.
	cbURL := fmt.Sprintf("%s/api/v1/auth/oidc/corp/callback?code=%s&state=%s", ts.URL, url.QueryEscape("code:"+nonce), url.QueryEscape(state))
	resp, _ = doAPIReq(t, http.MethodGet, cbURL, nil, "", nil, nil)
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("expected 302 to loopback cb, got %d", resp.StatusCode)
	}
	if extractSessionCookie(resp) != nil {
		t.Fatalf("desktop OIDC callback must NOT set session cookie in system browser")
	}
	loc, err := url.Parse(resp.Header.Get("Location"))
	if err != nil || loc.Host != "127.0.0.1:19876" || loc.Path != "/cb" {
		t.Fatalf("unexpected loopback redirect location: %q", resp.Header.Get("Location"))
	}
	desktopCode := loc.Query().Get("code")
	if desktopCode == "" {
		t.Fatalf("expected non-empty desktop exchange code in redirect")
	}

	// 3. Exchange desktop_oidc_code + PKCE verifier -> 200 OK + Set-Cookie: fdbase_session!
	resp, raw := doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/desktop/exchange", nil, "", nil, map[string]any{
		"code":          desktopCode,
		"code_verifier": verifier,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("desktop exchange failed: %d %s", resp.StatusCode, raw)
	}
	sessCookie := extractSessionCookie(resp)
	if sessCookie == nil {
		t.Fatalf("expected Set-Cookie fdbase_session from desktop exchange")
	}
	// Replay must fail (401).
	resp, _ = doAPIReq(t, http.MethodPost, ts.URL+"/api/v1/auth/desktop/exchange", nil, "", nil, map[string]any{
		"code":          desktopCode,
		"code_verifier": verifier,
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected replayed desktop exchange to return 401, got %d", resp.StatusCode)
	}

	// 4. Without loopback_port -> renders minimal HTML with fdb://auth-callback link and copyable code.
	loginURL2 := fmt.Sprintf("%s/api/v1/auth/oidc/corp/login?client=desktop&code_challenge=%s", ts.URL, url.QueryEscape(challenge))
	resp, _ = doAPIReq(t, http.MethodGet, loginURL2, nil, "", nil, nil)
	authzURL2, _ := url.Parse(resp.Header.Get("Location"))
	cbURL2 := fmt.Sprintf("%s/api/v1/auth/oidc/corp/callback?code=%s&state=%s", ts.URL, url.QueryEscape("code:"+authzURL2.Query().Get("nonce")), url.QueryEscape(authzURL2.Query().Get("state")))
	resp, raw = doAPIReq(t, http.MethodGet, cbURL2, nil, "", nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "fdb://auth-callback?") {
		t.Fatalf("expected 200 HTML fallback with fdb://auth-callback, got %d: %s", resp.StatusCode, raw)
	}
}
