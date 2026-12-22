package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformnetmesh "github.com/realchendahuang/fdbase/server/internal/platform/netmesh"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/spaces"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestPlatformSettingsOpsE2E(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("DATABASE_URL"))
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 settings control plane E2E test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_settings_e2e_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		if _, dropErr := adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB)); dropErr != nil {
			t.Errorf("drop isolated test db %s: %v", tempDB, dropErr)
		}
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	testDSN := u.String()

	pool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("connect test pool: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("migrate temp db: %v", err)
	}
	if err := storage.EnsureMonthlyPartitions(ctx, pool, time.Now().UTC()); err != nil {
		t.Fatalf("ensure monthly partitions: %v", err)
	}
	if err := auth.EnsureOIDCSchema(ctx, pool); err != nil {
		t.Fatalf("ensure oidc schema: %v", err)
	}

	dataDir := t.TempDir()
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		DataDir:   dataDir,
	})
	if err != nil {
		t.Fatalf("init vault: %v", err)
	}

	evBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = evBus.Close() })

	pgStore := storage.NewPostgresStore(pool)
	authSvc := auth.NewService(pool, evBus)
	oidcSvc := auth.NewOIDCService(pool, authSvc, vault)
	brandMgr := brand.NewManager(dataDir)
	gwStore, err := gateway.NewStore(pool, vault)
	if err != nil {
		t.Fatalf("init gateway store: %v", err)
	}
	backupMgr, err := coreops.NewBackupManager(coreops.BackupConfig{
		DataDir:   dataDir,
		Pool:      pool,
		DirectDSN: testDSN,
	})
	if err != nil {
		t.Fatalf("init backup manager: %v", err)
	}
	netMeshCtrl := platformnetmesh.NewMeshController()
	t.Cleanup(func() { _ = netMeshCtrl.Stop(context.Background()) })
	gdprSvc := coreops.NewGDPRService(pool, evBus)

	// Mock ASR HTTP endpoint (OpenAI-compatible /audio/transcriptions)
	var asrReceivedBytes int
	mockASR := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		body, _ := io.ReadAll(r.Body)
		asrReceivedBytes = len(body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":"probe ok","language":"en","duration":0.3,"segments":[]}`))
	}))
	t.Cleanup(mockASR.Close)

	asrClient, err := meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
		BaseURL: mockASR.URL,
		APIKey:  "test-asr-key",
		Model:   "whisper-probe",
	})
	if err != nil {
		t.Fatalf("init mock asr client: %v", err)
	}
	meetingsSvc := meetings.NewService(pool, evBus, meetings.WithASRClient(asrClient))

	// Mock OIDC IdP with discovery + JWKS
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}
	var mockOIDC *httptest.Server
	mockOIDC = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"issuer":                           mockOIDC.URL,
				"authorization_endpoint":           mockOIDC.URL + "/authorize",
				"token_endpoint":                   mockOIDC.URL + "/token",
				"jwks_uri":                         mockOIDC.URL + "/jwks.json",
				"code_challenge_methods_supported": []string{"S256", "plain"},
			})
		case "/jwks.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"keys": []map[string]any{
					{
						"kty": "RSA",
						"kid": "k1",
						"use": "sig",
						"alg": "RS256",
						"n":   base64.RawURLEncoding.EncodeToString(rsaKey.N.Bytes()),
						"e":   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsaKey.E)).Bytes()),
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(mockOIDC.Close)

	router, _ := server.NewRouter(server.Dependencies{
		Config:   config.Config{DataDir: dataDir},
		DBPool:   pool,
		Store:    pgStore,
		VFS:      spaces.NewVFS(dataDir),
		Auth:     authSvc,
		OIDC:     oidcSvc,
		Brand:    brandMgr,
		Gateway:  gwStore,
		Backups:  backupMgr,
		NetMesh:  netMeshCtrl,
		GDPR:     gdprSvc,
		Meetings: meetingsSvc,
		EventBus: evBus,
	})
	ts := httptest.NewServer(router)
	t.Cleanup(ts.Close)

	doReq := func(method, path, cookie, bearer string, body any) (*http.Response, []byte) {
		t.Helper()
		var reader io.Reader
		if body != nil {
			b, mErr := json.Marshal(body)
			if mErr != nil {
				t.Fatalf("marshal body: %v", mErr)
			}
			reader = bytes.NewReader(b)
		}
		req, rErr := http.NewRequest(method, ts.URL+path, reader)
		if rErr != nil {
			t.Fatalf("new req: %v", rErr)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if cookie != "" {
			req.Header.Set("Cookie", cookie)
			req.Header.Set("Origin", ts.URL)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do req %s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		return resp, raw
	}

	// Bootstrap org A owner
	bootRes, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:         "Org Alpha",
		Mode:            auth.ModeEnterprise,
		BaseCurrency:    "CNY",
		DefaultLocale:   "zh-CN",
		DefaultTimezone: "Asia/Shanghai",
		Username:        "owner_alpha",
		DisplayName:     "Owner Alpha",
		Password:        "AlphaPass123!",
	})
	if err != nil {
		t.Fatalf("bootstrap org alpha: %v", err)
	}
	ownerCookie := fmt.Sprintf("%s=%s", auth.SessionCookieName, bootRes.SessionToken)

	// Create a member in Org A and log them in
	resp, raw := doReq(http.MethodPost, "/api/v1/users", ownerCookie, "", map[string]any{
		"username":     "member_one",
		"display_name": "Member One",
		"password":     "MemberPass123!",
		"role":         "member",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create member: status=%d body=%s", resp.StatusCode, raw)
	}
	var memberUser auth.User
	_ = json.Unmarshal(raw, &memberUser)

	memberLogin, err := authSvc.LoginWithUserAgent(ctx, "member_one", "MemberPass123!", "127.0.0.1", "Chrome/120 Macintosh")
	if err != nil {
		t.Fatalf("login member: %v", err)
	}
	memberCookie := fmt.Sprintf("%s=%s", auth.SessionCookieName, memberLogin.SessionToken)

	// 1. OIDC cross-tenant delete protection & live discovery test
	t.Run("OIDC_TenantIsolation_And_DiscoveryTest", func(t *testing.T) {
		// Seed a second organization + its OIDC provider directly in DB
		orgBID := uuid.NewString()
		_, err := pool.Exec(ctx, `
			INSERT INTO organizations (id, slug, name, mode, base_currency, default_locale, default_timezone)
			VALUES ($1::uuid, 'org-beta', 'Org Beta', 'enterprise', 'USD', 'en', 'UTC')
		`, orgBID)
		if err != nil {
			t.Fatalf("seed org beta: %v", err)
		}
		_, err = oidcSvc.UpsertProvider(ctx, auth.UpsertOIDCProviderInput{
			OrgID:       orgBID,
			Slug:        "beta-sso",
			DisplayName: "Beta SSO",
			IssuerURL:   mockOIDC.URL,
			ClientID:    "beta-client",
		})
		if err != nil {
			t.Fatalf("upsert org beta oidc: %v", err)
		}

		// Org A owner attempting to delete Org B's OIDC provider MUST fail with 404
		resp, raw := doReq(http.MethodDelete, "/api/v1/auth/oidc/providers/beta-sso", ownerCookie, "", nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 for cross-tenant OIDC delete, got %d body=%s", resp.StatusCode, raw)
		}

		// Live discovery test
		resp, raw = doReq(http.MethodPost, "/api/v1/auth/oidc/providers/test", ownerCookie, "", map[string]any{
			"issuer_url": mockOIDC.URL,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("oidc discovery test status=%d body=%s", resp.StatusCode, raw)
		}
		var disc auth.OIDCDiscoveryTestResult
		_ = json.Unmarshal(raw, &disc)
		if !disc.OK || disc.JWKSKeyCount != 1 || !disc.PKCES256Supported {
			t.Fatalf("unexpected oidc discovery result: %+v", disc)
		}
	})

	// 2. Role update & active sessions list + force revoke
	t.Run("RoleUpdate_And_SessionGovernance", func(t *testing.T) {
		resp, raw := doReq(http.MethodPatch, "/api/v1/users/"+memberUser.ID+"/role", ownerCookie, "", map[string]any{
			"role": "fde",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("update role status=%d body=%s", resp.StatusCode, raw)
		}
		var roleRes struct {
			OK   bool      `json:"ok"`
			User auth.User `json:"user"`
		}
		_ = json.Unmarshal(raw, &roleRes)
		if !roleRes.OK || roleRes.User.Role != "fde" {
			t.Fatalf("expected role=fde, got %+v", roleRes)
		}

		// List member sessions
		resp, raw = doReq(http.MethodGet, "/api/v1/users/"+memberUser.ID+"/sessions", ownerCookie, "", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("list user sessions status=%d body=%s", resp.StatusCode, raw)
		}
		var sessList struct {
			Items []auth.OrgSessionInfo `json:"items"`
		}
		_ = json.Unmarshal(raw, &sessList)
		if len(sessList.Items) == 0 {
			t.Fatalf("expected active session for member_one")
		}
		if strings.Contains(string(raw), "token_hash") {
			t.Fatalf("session response must never expose token_hash")
		}

		// Force revoke all sessions for member
		resp, raw = doReq(http.MethodPost, "/api/v1/users/"+memberUser.ID+"/sessions/revoke-all", ownerCookie, "", map[string]any{})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("revoke-all sessions status=%d body=%s", resp.StatusCode, raw)
		}

		// Member's old cookie is now 401
		resp, _ = doReq(http.MethodGet, "/api/v1/auth/me", memberCookie, "", nil)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 after force session revoke, got %d", resp.StatusCode)
		}
	})

	// 3. PAT Scopes, Rotate & Cookie-only Guard on High-Risk Ops Mutations
	t.Run("PAT_Scopes_Rotate_And_CookieGuard", func(t *testing.T) {
		resp, raw := doReq(http.MethodGet, "/api/v1/auth/api-tokens/scopes", ownerCookie, "", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("list scopes status=%d body=%s", resp.StatusCode, raw)
		}
		if !strings.Contains(string(raw), `"mcp"`) {
			t.Fatalf("expected mcp scope in catalog: %s", raw)
		}

		// Create PAT
		resp, raw = doReq(http.MethodPost, "/api/v1/auth/api-tokens", ownerCookie, "", map[string]any{
			"name":            "ci-runner",
			"scopes":          []string{"cli", "mcp"},
			"expires_in_days": 30,
		})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create pat status=%d body=%s", resp.StatusCode, raw)
		}
		var created auth.CreatedAPIToken
		_ = json.Unmarshal(raw, &created)

		// Rotate PAT
		resp, raw = doReq(http.MethodPost, "/api/v1/auth/api-tokens/"+created.Token.ID+"/rotate", ownerCookie, "", map[string]any{
			"expires_in_days": 60,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("rotate pat status=%d body=%s", resp.StatusCode, raw)
		}
		var rotated auth.CreatedAPIToken
		_ = json.Unmarshal(raw, &rotated)
		if rotated.RawToken == "" || rotated.RawToken == created.RawToken {
			t.Fatalf("expected fresh raw_token after rotate")
		}

		// Old PAT must fail 401
		resp, _ = doReq(http.MethodGet, "/api/v1/auth/me", "", created.RawToken, nil)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 for revoked pre-rotation PAT, got %d", resp.StatusCode)
		}

		// New PAT works on read endpoint
		resp, _ = doReq(http.MethodGet, "/api/v1/auth/me", "", rotated.RawToken, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 for rotated PAT, got %d", resp.StatusCode)
		}

		// High-risk ops mutations MUST reject Bearer PAT with 403 (cookie-only)
		for _, tc := range []struct {
			method string
			path   string
			body   any
		}{
			{http.MethodPost, "/api/v1/ops/backups", map[string]any{"label": "pat-blocked"}},
			{http.MethodPut, "/api/v1/ops/netmesh", map[string]any{"enabled": false}},
			{http.MethodPost, "/api/v1/gdpr/dsar/erase", map[string]any{"user_id": memberUser.ID}},
			{http.MethodGet, "/api/v1/ops/audit-logs/export?format=csv", nil},
		} {
			resp, raw = doReq(tc.method, tc.path, "", rotated.RawToken, tc.body)
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("expected 403 cookie-only guard on %s %s with PAT, got %d body=%s", tc.method, tc.path, resp.StatusCode, raw)
			}
		}
	})

	// 4. ASR Live Probe
	t.Run("ASR_LiveProbe", func(t *testing.T) {
		resp, raw := doReq(http.MethodPost, "/api/v1/meetings/asr/test", ownerCookie, "", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("asr test status=%d body=%s", resp.StatusCode, raw)
		}
		var res struct {
			OK         bool   `json:"ok"`
			Configured bool   `json:"configured"`
			Source     string `json:"source"`
			Model      string `json:"model"`
		}
		_ = json.Unmarshal(raw, &res)
		if !res.OK || !res.Configured || res.Source != "env" || asrReceivedBytes < 9600 {
			t.Fatalf("unexpected ASR test result: %+v receivedBytes=%d", res, asrReceivedBytes)
		}
	})

	// 5. Audit Logs Query, Redaction & CSV/JSON Export + Health Overview + Backup Delete
	t.Run("AuditLogs_HealthOverview_And_BackupLifecycle", func(t *testing.T) {
		// Seed a sensitive detail audit row to verify recursive redaction & CSV formula neutralization
		coreops.RecordAudit(ctx, pool, coreops.AuditWriteInput{
			OrgID:      bootRes.Org.ID,
			ActorType:  "user",
			ActorID:    bootRes.User.ID,
			Action:     "test.sensitive_check",
			TargetType: "secret_test",
			TargetID:   "=HYPERLINK(\"http://evil\")",
			Detail: map[string]any{
				"api_key": "sk-super-secret-value-123456",
				"note":    "safe",
			},
		})

		resp, raw := doReq(http.MethodGet, "/api/v1/ops/audit-logs?limit=20", ownerCookie, "", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("list audit logs status=%d body=%s", resp.StatusCode, raw)
		}
		if strings.Contains(string(raw), "sk-super-secret-value-123456") {
			t.Fatalf("audit logs MUST redact sensitive detail values!")
		}
		if !strings.Contains(string(raw), "user.role_updated") {
			t.Fatalf("expected user.role_updated in audit logs: %s", raw)
		}

		// Export CSV
		resp, raw = doReq(http.MethodGet, "/api/v1/ops/audit-logs/export?format=csv", ownerCookie, "", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("export audit csv status=%d body=%s", resp.StatusCode, raw)
		}
		if strings.Contains(string(raw), "sk-super-secret-value-123456") {
			t.Fatalf("exported CSV MUST redact sensitive values")
		}
		if !strings.Contains(string(raw), "'=HYPERLINK") {
			t.Fatalf("exported CSV MUST neutralize formula injection: %s", raw)
		}

		// Health Overview
		resp, raw = doReq(http.MethodGet, "/api/v1/ops/health-overview", ownerCookie, "", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("health overview status=%d body=%s", resp.StatusCode, raw)
		}
		var health struct {
			OverallStatus string `json:"overall_status"`
			Database      struct {
				Connected bool `json:"connected"`
			} `json:"database"`
			Storage struct {
				TotalBytes uint64 `json:"total_bytes"`
			} `json:"storage"`
		}
		_ = json.Unmarshal(raw, &health)
		if !health.Database.Connected || health.Storage.TotalBytes == 0 {
			t.Fatalf("expected live PG17 & real disk storage stats, got %+v", health)
		}

		// Diagnostics snapshot
		resp, raw = doReq(http.MethodGet, "/api/v1/ops/diagnostics-snapshot", ownerCookie, "", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("diagnostics snapshot status=%d body=%s", resp.StatusCode, raw)
		}
		if !strings.Contains(string(raw), "fdbase-diagnostics/v1") {
			t.Fatalf("unexpected diagnostics snapshot: %s", raw)
		}

		// Backup create + delete
		resp, raw = doReq(http.MethodPost, "/api/v1/ops/backups", ownerCookie, "", map[string]any{"label": "e2e-snap"})
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create backup status=%d body=%s", resp.StatusCode, raw)
		}
		var bk coreops.BackupRecord
		_ = json.Unmarshal(raw, &bk)
		resp, raw = doReq(http.MethodDelete, "/api/v1/ops/backups/"+bk.ID, ownerCookie, "", nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("delete backup status=%d body=%s", resp.StatusCode, raw)
		}
	})
}
