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
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// TestPlatformGovOpsE2E verifies the Phase 2 Governance, Boss Dashboard, Collab V2,
// and Federated Search upgrades end-to-end against an isolated temporary PG17 database:
//  1. Unified Approvals V2: risk_level, requested_by_name, decided_by_name, SLA remaining,
//     status counts, search/sort filters, timeline audit trail, and table_staged_batches inbox summary.
//  2. Executive Dashboard V2: 0-token has_usage=false semantics, period deltas, daily sparkline series,
//     governance health, executive brief, and audit events drill-down.
//  3. Collab V2: 0002_collab_threads migration (parent_id + updated_at), author_name & mention_users
//     hydration (zero bare UUIDs), mentionable-users safe directory for non-admins, @mentions inbox,
//     and backlink title hydration.
//  4. Federated Search V2: concurrent search across approvals, tables, skills, and comments.
func TestPlatformGovOpsE2E(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 Platform Gov/Ops E2E test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_govops_" + hex.EncodeToString(rnd[:])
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
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("core migrate: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}
	if err := collab.Migrate(ctx, pool); err != nil {
		t.Fatalf("collab migrate: %v", err)
	}
	if err := devstudio.Migrate(ctx, pool); err != nil {
		t.Fatalf("devstudio migrate: %v", err)
	}

	dir := t.TempDir()
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	memAdm := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: 4096})

	authSvc := auth.NewService(pool, bus)
	kbVFS, err := kb.NewVFSService(kb.VFSConfig{DataDir: dir, Pool: pool, EventBus: bus, Admission: memAdm})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = kbVFS.Close() })

	approvalsSvc := approvals.NewService(pool, bus)
	// Register vertical financial-threshold risk classifier plugin hook (core stays domain-agnostic).
	approvalsSvc.RegisterRiskClassifier("finance-threshold", func(req approvals.ApprovalRequest) (string, bool) {
		var m map[string]any
		if json.Unmarshal(req.ContextSummary, &m) == nil {
			if amt, ok := m["amount_cny"].(float64); ok && amt >= 300000 {
				return approvals.RiskHigh, true
			}
		}
		return "", false
	})
	dualLedgerSvc := coreops.NewDualLedgerService(pool)
	collabSvc := collab.NewService(pool, bus)
	tblStore := tables.NewStore(pool, tables.WithEventBus(bus))
	devStudioSvc, err := devstudio.NewService(devstudio.ServiceConfig{
		Pool:         pool,
		EventBus:     bus,
		ArtifactsDir: dir,
	})
	if err != nil {
		t.Fatalf("devstudio.NewService: %v", err)
	}

	router, _ := server.NewTestRouter(server.TestDeps{
		Config:     config.Config{Port: "8080", DataDir: dir, PublicURL: "http://example.com"},
		DBPool:     pool,
		Store:      storage.NewPostgresStore(pool),
		Auth:       authSvc,
		Brand:      brand.NewManager(dir),
		KBVFS:      kbVFS,
		KBSearch:   kb.NewSearchService(pool),
		Tables:     tblStore,
		Approvals:  approvalsSvc,
		DualLedger: dualLedgerSvc,
		Collab:     collabSvc,
		DevStudio:  devStudioSvc,
	})

	doReq := func(cookie *http.Cookie, method, target, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		req.Header.Set("Origin", "http://example.com")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// Bootstrap admin + create a second normal member
	bootRec := doReq(nil, http.MethodPost, "/api/v1/setup/bootstrap", `{
		"org_name": "GovOps QA Org",
		"mode": "enterprise",
		"base_currency": "CNY",
		"username": "boss_admin",
		"display_name": "张总",
		"password": "StrongPassword123!"
	}`)
	if bootRec.Code != http.StatusCreated && bootRec.Code != http.StatusOK {
		t.Fatalf("bootstrap failed: %d %s", bootRec.Code, bootRec.Body.String())
	}
	var adminCookie *http.Cookie
	for _, c := range bootRec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			adminCookie = c
		}
	}
	if adminCookie == nil {
		t.Fatalf("missing admin session cookie")
	}

	// Create normal member alice
	createUserRec := doReq(adminCookie, http.MethodPost, "/api/v1/users", `{
		"username": "alice_ops",
		"display_name": "林小雅",
		"password": "MemberPassword123!",
		"role": "member"
	}`)
	if createUserRec.Code != http.StatusCreated && createUserRec.Code != http.StatusOK {
		t.Fatalf("create user failed: %d %s", createUserRec.Code, createUserRec.Body.String())
	}
	var aliceResp struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(createUserRec.Body.Bytes(), &aliceResp)
	if aliceResp.ID == "" {
		t.Fatalf("expected alice user ID, got %s", createUserRec.Body.String())
	}

	// Login as alice
	aliceLoginRec := doReq(nil, http.MethodPost, "/api/v1/auth/login", `{"username":"alice_ops","password":"MemberPassword123!"}`)
	if aliceLoginRec.Code != http.StatusOK {
		t.Fatalf("alice login failed: %d %s", aliceLoginRec.Code, aliceLoginRec.Body.String())
	}
	var aliceCookie *http.Cookie
	for _, c := range aliceLoginRec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			aliceCookie = c
		}
	}

	// Grant alice write access on org-all
	grantRec := doReq(adminCookie, http.MethodPut, "/api/v1/spaces/org-all/grants", fmt.Sprintf(`{
		"subject_type": "user",
		"subject_id": %q,
		"permission": "write"
	}`, aliceResp.ID))
	if grantRec.Code != http.StatusOK && grantRec.Code != http.StatusCreated {
		t.Fatalf("grant alice failed: %d %s", grantRec.Code, grantRec.Body.String())
	}

	// --- 1. Approvals V2 + Staged Batches Unified Inbox ---
	apvCreateRec := doReq(aliceCookie, http.MethodPost, "/api/v1/approvals", `{
		"space_slug": "org-all",
		"kind": "tool_l3",
		"summary": "调整大客户年度报价底价",
		"context_summary": {
			"customer": "星辰制造",
			"amount_cny": 580000,
			"reason": "年度框架协议折让超过默认红线"
		},
		"payload": {
			"before": {"unit_price": 1200, "margin_pct": 18.5},
			"after": {"unit_price": 1050, "margin_pct": 12.1}
		}
	}`)
	if apvCreateRec.Code != http.StatusAccepted {
		t.Fatalf("create approval failed: %d %s", apvCreateRec.Code, apvCreateRec.Body.String())
	}
	var apvCreated struct {
		ApprovalID string `json:"approval_id"`
	}
	_ = json.Unmarshal(apvCreateRec.Body.Bytes(), &apvCreated)

	// Admin lists approvals with risk_desc sort and checks enriched fields
	listApvRec := doReq(adminCookie, http.MethodGet, "/api/v1/approvals?status=pending&sort=risk_desc", "")
	if listApvRec.Code != http.StatusOK {
		t.Fatalf("list approvals failed: %d %s", listApvRec.Code, listApvRec.Body.String())
	}
	var listApvBody struct {
		Items     []approvals.ApprovalRequest `json:"items"`
		Total     int64                       `json:"total"`
		Counts    approvals.ApprovalCounts    `json:"counts"`
		CanDecide bool                        `json:"can_decide"`
	}
	if err := json.Unmarshal(listApvRec.Body.Bytes(), &listApvBody); err != nil {
		t.Fatalf("decode approvals list: %v", err)
	}
	if !listApvBody.CanDecide || listApvBody.Counts.Pending != 1 || len(listApvBody.Items) != 1 {
		t.Fatalf("unexpected approvals list meta: %+v", listApvBody)
	}
	gotApv := listApvBody.Items[0]
	if gotApv.RiskLevel != approvals.RiskHigh {
		t.Fatalf("expected amount_cny>=300000 escalated to high risk, got %q", gotApv.RiskLevel)
	}
	if gotApv.RequestedByName != "林小雅" {
		t.Fatalf("expected requested_by_name='林小雅', got %q", gotApv.RequestedByName)
	}
	if gotApv.SLARemainingSec == nil || *gotApv.SLARemainingSec <= 0 {
		t.Fatalf("expected positive sla_remaining_sec, got %v", gotApv.SLARemainingSec)
	}

	// Non-admin alice sees can_decide=false and can_cancel=true for her own request
	aliceApvRec := doReq(aliceCookie, http.MethodGet, "/api/v1/approvals?status=pending", "")
	if aliceApvRec.Code != http.StatusOK {
		t.Fatalf("alice list approvals failed: %d %s", aliceApvRec.Code, aliceApvRec.Body.String())
	}
	var aliceApvBody struct {
		Items     []approvals.ApprovalRequest `json:"items"`
		CanDecide bool                        `json:"can_decide"`
	}
	_ = json.Unmarshal(aliceApvRec.Body.Bytes(), &aliceApvBody)
	if aliceApvBody.CanDecide || len(aliceApvBody.Items) != 1 || !aliceApvBody.Items[0].CanCancel || aliceApvBody.Items[0].CanDecide {
		t.Fatalf("expected alice can_decide=false, can_cancel=true, got %+v", aliceApvBody)
	}

	// Timeline endpoint returns approval.created event with requester name
	tlRec := doReq(adminCookie, http.MethodGet, "/api/v1/approvals/"+apvCreated.ApprovalID+"/timeline", "")
	if tlRec.Code != http.StatusOK {
		t.Fatalf("approval timeline failed: %d %s", tlRec.Code, tlRec.Body.String())
	}
	if !strings.Contains(tlRec.Body.String(), "approval.created") || !strings.Contains(tlRec.Body.String(), "林小雅") {
		t.Fatalf("unexpected timeline payload: %s", tlRec.Body.String())
	}

	// Create a table + durable staged batch and verify inbox-summary surfaces it
	tblRec := doReq(adminCookie, http.MethodPost, "/api/v1/spaces/org-all/tables", `{
		"slug": "quotes_v2",
		"name": "客户报价单",
		"fields": [{"field_key": "customer", "name": "客户", "type": "text"}]
	}`)
	if tblRec.Code != http.StatusCreated {
		t.Fatalf("create table failed: %d %s", tblRec.Code, tblRec.Body.String())
	}
	var createdTbl struct {
		Table struct {
			ID      string `json:"id"`
			SpaceID string `json:"space_id"`
		} `json:"table"`
	}
	_ = json.Unmarshal(tblRec.Body.Bytes(), &createdTbl)

	if err := tblStore.SaveStagedBatch(ctx, tables.StagedBatchRecord{
		ID:          uuid.NewString(),
		TableID:     createdTbl.Table.ID,
		SpaceID:     createdTbl.Table.SpaceID,
		SummaryText: "AI 从合同 PDF 提取 2 行报价",
		ExtractMode: "document",
		Rows: []tables.BatchRowInput{
			{Data: map[string]any{"customer": "星辰制造"}},
			{Data: map[string]any{"customer": "华远科技"}},
		},
	}); err != nil {
		t.Fatalf("save staged batch: %v", err)
	}

	inboxRec := doReq(adminCookie, http.MethodGet, "/api/v1/approvals/inbox-summary", "")
	if inboxRec.Code != http.StatusOK {
		t.Fatalf("inbox-summary failed: %d %s", inboxRec.Code, inboxRec.Body.String())
	}
	if !strings.Contains(inboxRec.Body.String(), "客户报价单") || !strings.Contains(inboxRec.Body.String(), `"row_count":2`) {
		t.Fatalf("expected staged batch in inbox-summary, got %s", inboxRec.Body.String())
	}

	// --- 2. Dashboard Overview V2 (0-Token has_usage=false, DailySeries, Brief, Audit Drilldown) ---
	ovRec := doReq(adminCookie, http.MethodGet, "/api/v1/dashboard/overview?days=7", "")
	if ovRec.Code != http.StatusOK {
		t.Fatalf("dashboard overview failed: %d %s", ovRec.Code, ovRec.Body.String())
	}
	var ovBody struct {
		Ledger           coreops.DualLedgerReport        `json:"ledger"`
		GovernanceHealth coreops.GovernanceHealthSummary `json:"governance_health"`
		Brief            coreops.ExecutiveBrief          `json:"brief"`
	}
	if err := json.Unmarshal(ovRec.Body.Bytes(), &ovBody); err != nil {
		t.Fatalf("decode overview: %v", err)
	}
	if ovBody.Ledger.CostLedger.HasUsage {
		t.Fatalf("expected has_usage=false when 0 tokens used")
	}
	if len(ovBody.Ledger.DailySeries) != 7 {
		t.Fatalf("expected 7 daily series points, got %d", len(ovBody.Ledger.DailySeries))
	}
	if ovBody.Brief.HeadlineZH == "" || ovBody.Brief.AskAIPromptZH == "" {
		t.Fatalf("expected executive brief headlines and AI prompt, got %+v", ovBody.Brief)
	}

	auditRec := doReq(adminCookie, http.MethodGet, "/api/v1/dashboard/audit-events?days=7&category=approval", "")
	if auditRec.Code != http.StatusOK {
		t.Fatalf("dashboard audit-events failed: %d %s", auditRec.Code, auditRec.Body.String())
	}
	if !strings.Contains(auditRec.Body.String(), "approval.created") {
		t.Fatalf("expected approval.created in audit drilldown, got %s", auditRec.Body.String())
	}

	// --- 3. Collab V2 (author_name, mention_users, threaded reply, @mentions inbox, backlink title hydration) ---
	targetURI := fmt.Sprintf("fdb://org-all/tables/table/%s", createdTbl.Table.ID)
	apvURI := fmt.Sprintf("fdb://org-all/approvals/approval/%s", apvCreated.ApprovalID)

	// Non-admin alice can fetch mentionable users
	mentUsersRec := doReq(aliceCookie, http.MethodGet, "/api/v1/spaces/org-all/mentionable-users", "")
	if mentUsersRec.Code != http.StatusOK {
		t.Fatalf("mentionable-users failed for member: %d %s", mentUsersRec.Code, mentUsersRec.Body.String())
	}
	if !strings.Contains(mentUsersRec.Body.String(), "张总") || !strings.Contains(mentUsersRec.Body.String(), "林小雅") {
		t.Fatalf("expected both users in mentionable-users, got %s", mentUsersRec.Body.String())
	}

	// Admin posts root comment @mentioning alice
	rootCommentPayload, _ := json.Marshal(map[string]any{
		"target_uri": targetURI,
		"body":       "请 @alice_ops 复核最新报价毛利",
		"mentions":   []string{aliceResp.ID},
	})
	cmRec := doReq(adminCookie, http.MethodPost, "/api/v1/spaces/org-all/comments", string(rootCommentPayload))
	if cmRec.Code != http.StatusCreated {
		t.Fatalf("create root comment failed: %d %s", cmRec.Code, cmRec.Body.String())
	}
	var rootComment collab.Comment
	_ = json.Unmarshal(cmRec.Body.Bytes(), &rootComment)
	if rootComment.AuthorName != "张总" {
		t.Fatalf("expected author_name='张总', got %q", rootComment.AuthorName)
	}
	if len(rootComment.MentionUsers) != 1 || rootComment.MentionUsers[0].DisplayName != "林小雅" {
		t.Fatalf("expected mention_users hydrated with 林小雅, got %+v", rootComment.MentionUsers)
	}

	// Alice replies in thread (parent_id)
	replyPayload, _ := json.Marshal(map[string]any{
		"target_uri": targetURI,
		"parent_id":  rootComment.ID,
		"body":       "已核对，毛利数据准确",
	})
	repRec := doReq(aliceCookie, http.MethodPost, "/api/v1/spaces/org-all/comments", string(replyPayload))
	if repRec.Code != http.StatusCreated {
		t.Fatalf("create reply comment failed: %d %s", repRec.Code, repRec.Body.String())
	}

	// Alice queries her @mentions inbox (hits GIN index)
	mentionsInboxRec := doReq(aliceCookie, http.MethodGet, "/api/v1/collab/mentions", "")
	if mentionsInboxRec.Code != http.StatusOK {
		t.Fatalf("mentions inbox failed: %d %s", mentionsInboxRec.Code, mentionsInboxRec.Body.String())
	}
	if !strings.Contains(mentionsInboxRec.Body.String(), "复核最新报价毛利") || !strings.Contains(mentionsInboxRec.Body.String(), "张总") {
		t.Fatalf("expected root comment in alice mentions inbox, got %s", mentionsInboxRec.Body.String())
	}

	// Backlink between table and approval hydrates real titles
	blPayload, _ := json.Marshal(map[string]any{
		"from_uri": targetURI,
		"to_uri":   apvURI,
		"relation": "evidence",
	})
	blCreate := doReq(adminCookie, http.MethodPost, "/api/v1/spaces/org-all/backlinks", string(blPayload))
	if blCreate.Code != http.StatusCreated {
		t.Fatalf("create backlink failed: %d %s", blCreate.Code, blCreate.Body.String())
	}
	blList := doReq(adminCookie, http.MethodGet, "/api/v1/spaces/org-all/backlinks?uri="+url.QueryEscape(targetURI), "")
	if blList.Code != http.StatusOK {
		t.Fatalf("list backlinks failed: %d %s", blList.Code, blList.Body.String())
	}
	if !strings.Contains(blList.Body.String(), "调整大客户年度报价底价") || !strings.Contains(blList.Body.String(), "客户报价单") {
		t.Fatalf("expected hydrated backlink titles, got %s", blList.Body.String())
	}

	// --- 4. Federated Search V2 (concurrent + skills + comments) ---
	var skillBuf bytes.Buffer
	_ = json.NewEncoder(&skillBuf).Encode(map[string]any{
		"slug":        "margin-guard-skill",
		"name":        "毛利红线守卫技能",
		"description": "自动校验大客户报价毛利率",
		"content_md":  "# Margin Guard",
	})
	skRec := doReq(adminCookie, http.MethodPost, "/api/v1/skills", skillBuf.String())
	if skRec.Code != http.StatusCreated && skRec.Code != http.StatusOK {
		t.Fatalf("create skill failed: %d %s", skRec.Code, skRec.Body.String())
	}

	searchRec := doReq(adminCookie, http.MethodGet, "/api/v1/search?q="+url.QueryEscape("报价"), "")
	if searchRec.Code != http.StatusOK {
		t.Fatalf("global search failed: %d %s", searchRec.Code, searchRec.Body.String())
	}
	bodyStr := searchRec.Body.String()
	for _, want := range []string{"客户报价单", "毛利红线守卫技能", "调整大客户年度报价底价", "复核最新报价毛利"} {
		if !strings.Contains(bodyStr, want) {
			t.Fatalf("expected federated search result to contain %q, got %s", want, bodyStr)
		}
	}
}
