package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func openIssue18TempPG(t *testing.T) (*pgxpool.Pool, string) {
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
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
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
	if _, err := rand.Read(rnd[:]); err != nil {
		adminPool.Close()
		t.Fatalf("rand: %v", err)
	}
	dbName := "fdbase_i18_e2e_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminPool.Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse dsn: %v", err)
	}
	u.Path = "/" + dbName
	tempDSN := u.String()
	pool, err := pgxpool.New(ctx, tempDSN)
	if err != nil {
		t.Fatalf("connect temp db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool, tempDSN
}

func TestIssue18_L1AuditCoverage_And_HITLGovernance_PG17(t *testing.T) {
	pool, dsn := openIssue18TempPG(t)
	ctx := context.Background()

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}
	if err := platformjobs.EnsureSchema(ctx, pool); err != nil {
		t.Fatalf("jobs.EnsureSchema: %v", err)
	}

	dataDir := t.TempDir()
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    dataDir,
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("platformcrypto.NewVault: %v", err)
	}

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	pgStore := storage.NewPostgresStore(pool)
	authSvc := auth.NewService(pool, bus, auth.WithRateLimitDisabled())
	gwStore, err := gateway.NewStore(pool, vault)
	if err != nil {
		t.Fatalf("gateway.NewStore: %v", err)
	}
	runTokens, err := gateway.NewRunTokenManager(vault, time.Hour)
	if err != nil {
		t.Fatalf("gateway.NewRunTokenManager: %v", err)
	}
	approvalsSvc := approvals.NewService(pool, bus)
	computeSvc := compute.NewService(compute.Config{Pool: pool, EventBus: bus})
	convSvc := conversations.NewService(conversations.NewPGStore(pool), conversations.NewHub(0), memory.NewAdmission(memory.Config{TotalBudgetMB: 1024}), nil)
	gdprSvc := coreops.NewGDPRService(pool, bus)

	router, _ := NewTestRouter(TestDeps{
		Config: config.Config{
			DataDir:                dataDir,
			SetupToken:             "issue18-setup-token",
			DatabaseURL:            dsn,
			GatewayAllowPrivateLAN: true,
		},
		DBPool:        pool,
		Store:         pgStore,
		Auth:          authSvc,
		EventBus:      bus,
		Gateway:       gwStore,
		RunTokens:     runTokens,
		Approvals:     approvalsSvc,
		Compute:       computeSvc,
		Conversations: convSvc,
		GDPR:          gdprSvc,
		SetSpaceModelPolicy: func(pCtx context.Context, spaceID, policy string) error {
			_, uErr := pgStore.UpdateSpace(pCtx, spaceID, storage.UpdateSpaceInput{
				ModelPolicy: &policy,
			})
			return uErr
		},
	})
	ts := httptest.NewServer(router)
	defer ts.Close()

	doJSON := func(method, path string, cookie *http.Cookie, body any) (*http.Response, []byte) {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			b, err := json.Marshal(body)
			if err != nil {
				t.Fatalf("marshal body: %v", err)
			}
			rdr = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, ts.URL+path, rdr)
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Origin", ts.URL)
		if cookie != nil {
			req.AddCookie(cookie)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, raw
	}

	loginCookie := func(username, password string) *http.Cookie {
		t.Helper()
		resp, raw := doJSON(http.MethodPost, "/api/v1/auth/login", nil, map[string]any{
			"username": username,
			"password": password,
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("login %s failed: %d %s", username, resp.StatusCode, raw)
		}
		for _, c := range resp.Cookies() {
			if c.Name == auth.SessionCookieName {
				return c
			}
		}
		t.Fatalf("login %s missing session cookie", username)
		return nil
	}

	// Bootstrap owner
	resp, raw := doJSON(http.MethodPost, "/api/v1/setup/bootstrap", nil, map[string]any{
		"setup_token": "issue18-setup-token",
		"org_name":    "Issue18 Org",
		"username":    "owner18",
		"password":    "OwnerStrong!2026",
	})
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap failed: %d %s", resp.StatusCode, raw)
	}
	var boot struct {
		Org struct {
			ID string `json:"id"`
		} `json:"org"`
	}
	_ = json.Unmarshal(raw, &boot)
	orgID := boot.Org.ID
	ownerCookie := loginCookie("owner18", "OwnerStrong!2026")

	// Create second admin (for self-approval separation test) and a regular member (for private space leak test).
	createUser := func(username, role string) string {
		t.Helper()
		r, b := doJSON(http.MethodPost, "/api/v1/users", ownerCookie, map[string]any{
			"username":     username,
			"display_name": username,
			"password":     "UserStrong!2026",
			"role":         role,
		})
		if r.StatusCode != http.StatusCreated && r.StatusCode != http.StatusOK {
			t.Fatalf("create user %s failed: %d %s", username, r.StatusCode, b)
		}
		var u struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal(b, &u)
		return u.ID
	}
	_ = createUser("admin18", auth.RoleAdmin)
	memberID := createUser("member18", auth.RoleMember)
	adminCookie := loginCookie("admin18", "UserStrong!2026")
	memberCookie := loginCookie("member18", "UserStrong!2026")

	// -------------------------------------------------------------------------
	// Part 1: Verify ALL L1 Security Mutations emit audit_logs with zero secrets
	// -------------------------------------------------------------------------
	// 1a. Space Create
	resp, raw = doJSON(http.MethodPost, "/api/v1/spaces", ownerCookie, map[string]any{
		"slug":         "sec-space-a",
		"name":         "Sec Space A",
		"kind":         "department",
		"model_policy": "any",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create space A failed: %d %s", resp.StatusCode, raw)
	}

	// Create private department space B (member will NOT have access!)
	resp, raw = doJSON(http.MethodPost, "/api/v1/spaces", ownerCookie, map[string]any{
		"slug": "sec-space-private",
		"name": "Private Space B",
		"kind": "department",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create private space B failed: %d %s", resp.StatusCode, raw)
	}

	// Create disposable space C to test delete audit
	resp, raw = doJSON(http.MethodPost, "/api/v1/spaces", ownerCookie, map[string]any{
		"slug": "sec-space-del",
		"name": "Disposable Space",
		"kind": "department",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create disposable space failed: %d %s", resp.StatusCode, raw)
	}

	// 1b. Space model_policy change (PATCH)
	resp, raw = doJSON(http.MethodPatch, "/api/v1/spaces/sec-space-a", ownerCookie, map[string]any{
		"model_policy": "local_only",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("patch space model_policy failed: %d %s", resp.StatusCode, raw)
	}

	// 1c. Space Delete
	resp, raw = doJSON(http.MethodDelete, "/api/v1/spaces/sec-space-del", ownerCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete space failed: %d %s", resp.StatusCode, raw)
	}

	// 1d. Space ACL grant upsert + delete
	resp, raw = doJSON(http.MethodPut, "/api/v1/spaces/sec-space-a/grants", ownerCookie, map[string]any{
		"subject_type": "user",
		"subject_id":   memberID,
		"permission":   "write",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("upsert space grant failed: %d %s", resp.StatusCode, raw)
	}
	resp, raw = doJSON(http.MethodDelete, fmt.Sprintf("/api/v1/spaces/sec-space-a/grants?subject_type=user&subject_id=%s", memberID), ownerCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete space grant failed: %d %s", resp.StatusCode, raw)
	}
	// Re-grant member read/write on sec-space-a for HITL tests below.
	resp, raw = doJSON(http.MethodPut, "/api/v1/spaces/sec-space-a/grants", ownerCookie, map[string]any{
		"subject_type": "user",
		"subject_id":   memberID,
		"permission":   "write",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("re-grant space A failed: %d %s", resp.StatusCode, raw)
	}

	// 1e. Compute Node enroll -> rotate -> revoke (node_token MUST NOT leak to audit_logs)
	resp, raw = doJSON(http.MethodPost, "/api/v1/compute-nodes/enroll", ownerCookie, map[string]any{
		"slug":  "node-audit-18",
		"name":  "Audit Node",
		"scope": "org",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("enroll compute node failed: %d %s", resp.StatusCode, raw)
	}
	var enroll1 struct {
		NodeToken string `json:"node_token"`
	}
	_ = json.Unmarshal(raw, &enroll1)

	resp, raw = doJSON(http.MethodPost, "/api/v1/compute-nodes/enroll", ownerCookie, map[string]any{
		"slug":  "node-audit-18",
		"name":  "Audit Node Rotated",
		"scope": "org",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("rotate compute node failed: %d %s", resp.StatusCode, raw)
	}
	var enroll2 struct {
		NodeToken string `json:"node_token"`
	}
	_ = json.Unmarshal(raw, &enroll2)

	resp, raw = doJSON(http.MethodDelete, "/api/v1/compute-nodes/node-audit-18", ownerCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("revoke compute node failed: %d %s", resp.StatusCode, raw)
	}

	// 1f. RunToken issuance (raw token MUST NOT leak to audit_logs)
	resp, raw = doJSON(http.MethodPost, "/api/v1/gateway/runtokens", ownerCookie, map[string]any{
		"space_slug": "sec-space-a",
		"scopes":     []string{"llm:chat"},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("issue runtoken failed: %d %s", resp.StatusCode, raw)
	}
	var rtResp struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(raw, &rtResp)

	// 1g. Kill-Switch
	resp, raw = doJSON(http.MethodPost, "/api/v1/conversations/kill-switch", ownerCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("kill-switch failed: %d %s", resp.StatusCode, raw)
	}

	// 1h. GDPR DSAR Export
	resp, raw = doJSON(http.MethodPost, "/api/v1/gdpr/dsar/export", ownerCookie, map[string]any{
		"user_id": memberID,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("gdpr dsar export failed: %d %s", resp.StatusCode, raw)
	}

	// Query audit logs and verify EVERY required L1 mutation is present and zero secrets leaked!
	resp, raw = doJSON(http.MethodGet, "/api/v1/ops/audit-logs?limit=200", ownerCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/ops/audit-logs failed: %d %s", resp.StatusCode, raw)
	}
	bodyStr := string(raw)
	for name, secret := range map[string]string{
		"enroll1_node_token": enroll1.NodeToken,
		"enroll2_node_token": enroll2.NodeToken,
		"run_token":          rtResp.Token,
	} {
		if secret != "" && strings.Contains(bodyStr, secret) {
			t.Fatalf("SECURITY LEAK: %s leaked into audit_logs response!", name)
		}
	}

	var auditRes coreops.AuditListResult
	if err := json.Unmarshal(raw, &auditRes); err != nil {
		t.Fatalf("decode audit logs: %v", err)
	}
	seenActions := map[string]bool{}
	for _, it := range auditRes.Items {
		seenActions[it.Action] = true
	}
	requiredActions := []string{
		"space.created",
		"space.model_policy_updated",
		"space.deleted",
		"space.grant_upserted",
		"space.grant_deleted",
		"compute_node.enrolled",
		"compute_node.token_rotated",
		"compute_node.revoked",
		"gateway.runtoken_issued",
		"kill_switch.triggered",
		"gdpr.dsar.export",
	}
	for _, act := range requiredActions {
		if !seenActions[act] {
			t.Errorf("MISSING L1 AUDIT ACTION %q (seen=%v)", act, seenActions)
		}
	}

	// -------------------------------------------------------------------------
	// Part 2: HITL Approval Governance via HTTP
	// -------------------------------------------------------------------------
	// 2a. Admin creates a high-risk approval -> cannot self-approve (403) -> Owner CAN approve (200)
	resp, raw = doJSON(http.MethodPost, "/api/v1/approvals", adminCookie, map[string]any{
		"space_slug": "sec-space-a",
		"kind":       approvals.KindGitWrite,
		"summary":    "High-risk production git push",
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("create high-risk approval: %d %s", resp.StatusCode, raw)
	}
	var highApv struct {
		ApprovalID string `json:"approval_id"`
	}
	_ = json.Unmarshal(raw, &highApv)

	resp, raw = doJSON(http.MethodPost, "/api/v1/approvals/"+highApv.ApprovalID+"/decide", adminCookie, map[string]any{
		"decision": "approved",
		"note":     "self-approve attempt",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY: admin self-approve high-risk expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// 2b. batch-decide with client allow_high_risk=true MUST NOT approve highApv
	resp, raw = doJSON(http.MethodPost, "/api/v1/approvals/batch-decide", ownerCookie, map[string]any{
		"ids":             []string{highApv.ApprovalID},
		"decision":        "approved",
		"allow_high_risk": true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("batch-decide HTTP status = %d: %s", resp.StatusCode, raw)
	}
	var bRes approvals.BatchDecideResult
	_ = json.Unmarshal(raw, &bRes)
	if bRes.Succeeded != 0 || bRes.Failed != 1 {
		t.Fatalf("SECURITY: batch-decide allow_high_risk=true bypassed high-risk guard: %+v", bRes)
	}

	// Now owner approves individually -> 200 OK
	resp, raw = doJSON(http.MethodPost, "/api/v1/approvals/"+highApv.ApprovalID+"/decide", ownerCookie, map[string]any{
		"decision": "approved",
		"note":     "verified by owner",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner individual decide failed: %d %s", resp.StatusCode, raw)
	}

	// 2c. Non-admin cross-space count leak & pagination test:
	// Create 2 pending approvals in sec-space-a (member accessible) and 3 pending in sec-space-private (member inaccessible).
	for i := 0; i < 2; i++ {
		r, b := doJSON(http.MethodPost, "/api/v1/approvals", memberCookie, map[string]any{
			"space_slug": "sec-space-a",
			"kind":       approvals.KindExtractImport,
			"summary":    fmt.Sprintf("accessible %d", i),
		})
		if r.StatusCode != http.StatusAccepted {
			t.Fatalf("create accessible approval %d: %d %s", i, r.StatusCode, b)
		}
	}
	for i := 0; i < 3; i++ {
		r, b := doJSON(http.MethodPost, "/api/v1/approvals", ownerCookie, map[string]any{
			"space_slug": "sec-space-private",
			"kind":       approvals.KindExtractImport,
			"summary":    fmt.Sprintf("secret private %d", i),
		})
		if r.StatusCode != http.StatusAccepted {
			t.Fatalf("create private approval %d: %d %s", i, r.StatusCode, b)
		}
	}

	// Member queries /approvals?status=pending&limit=1&offset=0 -> counts.pending MUST be 2 (NOT 5!)
	resp, raw = doJSON(http.MethodGet, "/api/v1/approvals?status=pending&limit=1&offset=0", memberCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("member GET /approvals failed: %d %s", resp.StatusCode, raw)
	}
	var listOut struct {
		Items  []approvals.ApprovalRequest `json:"items"`
		Total  int64                       `json:"total"`
		Counts approvals.ApprovalCounts    `json:"counts"`
	}
	_ = json.Unmarshal(raw, &listOut)
	if listOut.Counts.Pending != 2 || listOut.Total != 2 || len(listOut.Items) != 1 {
		t.Fatalf("LEAK/PAGINATION BUG on /approvals: counts.pending=%d total=%d items=%d (want 2, 2, 1)", listOut.Counts.Pending, listOut.Total, len(listOut.Items))
	}

	// Member queries /approvals/count -> pending MUST be 2 (NOT 5!)
	resp, raw = doJSON(http.MethodGet, "/api/v1/approvals/count", memberCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("member GET /approvals/count failed: %d %s", resp.StatusCode, raw)
	}
	var countOut struct {
		Count   int64 `json:"count"`
		Pending int64 `json:"pending"`
	}
	_ = json.Unmarshal(raw, &countOut)
	if countOut.Pending != 2 || countOut.Count != 2 {
		t.Fatalf("LEAK on /approvals/count: pending=%d count=%d (want 2, 2)", countOut.Pending, countOut.Count)
	}

	// Member queries /approvals/inbox-summary -> counts.pending MUST be 2 (NOT 5!)
	resp, raw = doJSON(http.MethodGet, "/api/v1/approvals/inbox-summary", memberCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("member GET /approvals/inbox-summary failed: %d %s", resp.StatusCode, raw)
	}
	var inboxOut struct {
		Counts approvals.ApprovalCounts `json:"counts"`
	}
	_ = json.Unmarshal(raw, &inboxOut)
	if inboxOut.Counts.Pending != 2 {
		t.Fatalf("LEAK on /approvals/inbox-summary: counts.pending=%d (want 2)", inboxOut.Counts.Pending)
	}

	// Finally verify entire org audit_logs hash chain is intact!
	ver, err := coreops.VerifyAuditChain(ctx, pool, orgID)
	if err != nil {
		t.Fatalf("VerifyAuditChain: %v", err)
	}
	if !ver.Valid || ver.CheckedEntries < int64(len(requiredActions)) {
		t.Fatalf("expected valid audit chain covering all L1 events, got %+v", ver)
	}
}
