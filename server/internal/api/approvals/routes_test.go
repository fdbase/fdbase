package approvals

import (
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

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreapprovals "github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func mountApprovalsRouter(h *Handler, principal *auth.Principal) chi.Router {
	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, "https://approvals.example.com"))
	if principal != nil {
		p := *principal
		r.Use(func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				next.ServeHTTP(w, req.WithContext(auth.WithPrincipal(req.Context(), p)))
			})
		})
	}
	api := humachi.New(r, huma.DefaultConfig("Approvals Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)
	return r
}

func TestApprovalsHandler_NilServiceDegradedPaths(t *testing.T) {
	h := &Handler{PublicURL: "https://approvals.example.com"}
	router := mountApprovalsRouter(h, nil)

	// GET /api/v1/approvals -> 200 empty
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"can_decide":true`) {
		t.Fatalf("GET /approvals nil svc: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// GET /api/v1/approvals/count -> 200 zero counts
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/count", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /approvals/count nil svc: code=%d", rec.Code)
	}

	// GET /api/v1/approvals/inbox-summary -> 200
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/inbox-summary", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /inbox-summary nil svc: code=%d", rec.Code)
	}

	// GET /api/v1/approvals/{id}/timeline -> 200 empty
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/abc/timeline", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /timeline nil svc: code=%d", rec.Code)
	}

	// GET /api/v1/audit/impact-summary?days=0 -> 200 defaults to 7 days
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/audit/impact-summary?days=0", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"days":7`) {
		t.Fatalf("GET /impact-summary nil svc: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// GET /api/v1/approvals/{id}, POST create, decide, cancel, batch-decide -> 503
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/v1/approvals/abc", ""},
		{http.MethodPost, "/api/v1/approvals", `{"action":"delete","summary":"del"}`},
		{http.MethodPost, "/api/v1/approvals/abc/decide", `{"decision":"approve"}`},
		{http.MethodPost, "/api/v1/approvals/abc/cancel", ""},
		{http.MethodPost, "/api/v1/approvals/batch-decide", `{"ids":["abc"],"decision":"approve"}`},
	} {
		var req *http.Request
		if tc.body != "" {
			req = httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
		} else {
			req = httptest.NewRequest(tc.method, tc.path, nil)
		}
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s nil svc expected 503, got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestApprovalsHandler_RejectsReservedKBKindsOnExternalCreate(t *testing.T) {
	h := &Handler{
		PublicURL: "https://approvals.example.com",
		Approvals: coreapprovals.NewService(nil, nil),
	}
	router := mountApprovalsRouter(h, &auth.Principal{
		Org:        auth.Organization{ID: "org-1"},
		User:       auth.User{ID: "u-member", OrgID: "org-1", Role: auth.RoleMember, Status: auth.StatusActive},
		AuthMethod: auth.AuthMethodCookie,
	})

	for _, kind := range []string{"kb:proposal_apply", "kb:doc_publish", "KB:proposal_apply", "kb:custom"} {
		body := fmt.Sprintf(`{"kind":%q,"summary":"forged kb approval","context_summary":{"risk_level":"low"}}`, kind)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/approvals", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("POST /api/v1/approvals with kind=%q expected 403 Forbidden, got %d body=%s", kind, rec.Code, rec.Body.String())
		}
	}
}

func openIsolatedApprovalsPG(t *testing.T) (*auth.Service, *storage.PostgresStore, *coreapprovals.Service) {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var adminMgr *db.Manager
	var baseDSN string
	for _, cand := range candidates {
		m, err := db.NewManager(ctx, db.Config{PooledURL: cand, MinMaxConns: 4})
		if err != nil {
			continue
		}
		if err := m.Ping(ctx); err != nil {
			m.Close()
			continue
		}
		adminMgr = m
		baseDSN = cand
		break
	}
	if adminMgr == nil {
		t.Skip("PG17 unreachable; skipping PG-backed approvals API test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_apprv_" + hex.EncodeToString(rnd[:])
	if _, err := adminMgr.Pooled().Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminMgr.Close()
		t.Fatalf("create db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminMgr.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminMgr.Pooled().Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	u.Path = "/" + dbName
	testMgr, err := db.NewManager(ctx, db.Config{PooledURL: u.String(), MinMaxConns: 6})
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	t.Cleanup(testMgr.Close)
	if err := storage.Migrate(ctx, testMgr.Pooled()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return auth.NewService(testMgr.Pooled(), nil), storage.NewPostgresStore(testMgr.Pooled()), coreapprovals.NewService(testMgr.Pooled(), nil)
}

func TestApprovalsHandler_PG17_FullLifecycleRBACAndBatch(t *testing.T) {
	authSvc, pgStore, apprvSvc := openIsolatedApprovalsPG(t)
	ctx := context.Background()

	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "Approvals Org",
		Username:    "owner1",
		DisplayName: "Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	member1, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username:    "member1",
		DisplayName: "Member One",
		Password:    "StrongPass!1234",
		Role:        auth.RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser member1: %v", err)
	}
	member2, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username:    "member2",
		DisplayName: "Member Two",
		Password:    "StrongPass!1234",
		Role:        auth.RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser member2: %v", err)
	}

	// Create two spaces: open-space (member1 has write) and restricted-space (owner only)
	openSpace, err := pgStore.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   boot.Org.ID,
		OwnerID: boot.User.ID,
		Slug:    "open-space",
		Name:    "Open Space",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace open: %v", err)
	}
	if _, err := pgStore.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   boot.Org.ID,
		OwnerID: boot.User.ID,
		Slug:    "secret-space",
		Name:    "Secret Space",
		Kind:    "department",
	}); err != nil {
		t.Fatalf("CreateSpace restricted: %v", err)
	}
	if _, err := authSvc.UpsertSpaceGrant(ctx, boot.User, auth.UpsertSpaceGrantInput{
		SpaceID:     openSpace.ID,
		SubjectType: auth.SubjectUser,
		SubjectID:   member1.ID,
		Permission:  auth.PermWrite,
	}); err != nil {
		t.Fatalf("UpsertSpaceGrant: %v", err)
	}

	h := &Handler{
		PublicURL: "https://approvals.example.com",
		Auth:      authSvc,
		Store:     pgStore,
		Approvals: apprvSvc,
		ListStagedBatches: func(_ context.Context, orgID string, spaceByID map[string]string, _ int) []StagedBatchInboxItem {
			return []StagedBatchInboxItem{{
				ID:        "batch-1",
				TableID:   "tbl-1",
				TableName: "Orders",
				SpaceID:   openSpace.ID,
				SpaceSlug: spaceByID[openSpace.ID],
				RowCount:  3,
			}}
		},
	}

	ownerP := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodCookie}
	member1P := auth.Principal{Org: boot.Org, User: member1, AuthMethod: auth.AuthMethodCookie}
	member2P := auth.Principal{Org: boot.Org, User: member2, AuthMethod: auth.AuthMethodCookie}
	foreignP := auth.Principal{
		Org:  auth.Organization{ID: "00000000-0000-0000-0000-000000009999"},
		User: auth.User{ID: "u-foreign", OrgID: "00000000-0000-0000-0000-000000009999", Role: auth.RoleOwner, Status: auth.StatusActive},
	}

	ownerRouter := mountApprovalsRouter(h, &ownerP)
	member1Router := mountApprovalsRouter(h, &member1P)
	member2Router := mountApprovalsRouter(h, &member2P)
	foreignRouter := mountApprovalsRouter(h, &foreignP)
	anonRouter := mountApprovalsRouter(h, nil)

	// 1. Member1 creates approval in open-space -> 202 Accepted
	createBody := `{"space_slug":"open-space","kind":"tool_l3","action":"send_email","summary":"Send Q4 summary","context_summary":{"recipient":"ceo@example.com"},"payload":{"target":"q4"}}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/approvals", strings.NewReader(createBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	member1Router.ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("POST /approvals member1 expected 202, got %d body=%s", rec.Code, rec.Body.String())
	}
	var created1 struct {
		ApprovalID string                        `json:"approval_id"`
		Status     string                        `json:"status"`
		Approval   coreapprovals.ApprovalRequest `json:"approval"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created1); err != nil || created1.ApprovalID == "" || created1.Status != coreapprovals.StatusPending {
		t.Fatalf("unexpected create response: %s", rec.Body.String())
	}

	// Member1 trying to create in secret-space -> 403
	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals", strings.NewReader(`{"space_slug":"secret-space","action":"drop","summary":"bad"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 creating in secret-space, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Owner creates an approval in secret-space and another low-risk approval in open-space (with invalid kind falling back to tool_l3)
	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals", strings.NewReader(`{"space_slug":"secret-space","kind":"unknown_kind","action":"rotate_key","summary":"Rotate secret"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("owner create in secret-space expected 202, got %d body=%s", rec.Code, rec.Body.String())
	}
	var createdSecret struct {
		ApprovalID string `json:"approval_id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &createdSecret)

	// 2. GET /api/v1/approvals/{id} & /timeline: RBAC & cross-org isolation
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+created1.ApprovalID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("member1 GET own space approval expected 200, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+createdSecret.ApprovalID, nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member1 GET secret-space approval expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	foreignRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+created1.ApprovalID, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("foreign org GET approval expected 404, got %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+created1.ApprovalID+"/timeline", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("owner GET timeline expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+createdSecret.ApprovalID+"/timeline", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member1 GET secret timeline expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	foreignRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+created1.ApprovalID+"/timeline", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("foreign org GET timeline expected 404, got %d", rec.Code)
	}

	// 3. GET /api/v1/approvals (list) & /count & /inbox-summary
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals?status=pending", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("owner list expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	var listResp struct {
		Items     []coreapprovals.ApprovalRequest `json:"items"`
		Total     int64                           `json:"total"`
		CanDecide bool                            `json:"can_decide"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &listResp)
	if !listResp.CanDecide || listResp.Total < 2 {
		t.Fatalf("unexpected owner list: %+v", listResp)
	}

	// Member1 filtered list sees only accessible space and cannot query secret-space (403)
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals?space_slug=secret-space", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member1 list secret-space expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals?space_slug=open-space", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("member1 list open-space expected 200, got %d", rec.Code)
	}

	// Count endpoint across all status filter branches + space ACL check
	for _, st := range []string{"pending", "approved", "rejected", "expired", "cancelled", "all"} {
		rec = httptest.NewRecorder()
		ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/count?status="+st, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("count status=%s expected 200, got %d", st, rec.Code)
		}
	}
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/count?space_slug=secret-space", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member1 count secret-space expected 403, got %d", rec.Code)
	}

	// Inbox summary includes staged batches callback
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/inbox-summary", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"batch-1"`) {
		t.Fatalf("inbox-summary expected staged batch-1, got %d %s", rec.Code, rec.Body.String())
	}

	// 4. Decide approval: member forbidden (403), foreign org 404, owner approve -> 200, second decide -> 409 Conflict
	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+created1.ApprovalID+"/decide", strings.NewReader(`{"decision":"approve","reason":"looks good"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member decide expected 403, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+created1.ApprovalID+"/decide", strings.NewReader(`{"decision":"approve"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	foreignRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("foreign org decide expected 404, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+created1.ApprovalID+"/decide", strings.NewReader(`{"decision":"approve","reason":"ship it"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"approved"`) {
		t.Fatalf("owner decide expected 200 approved, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Duplicate decide -> 409 Conflict
	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+created1.ApprovalID+"/decide", strings.NewReader(`{"decision":"reject"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("duplicate decide expected 409, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Cancel approval: anon 401, non-requester member2 403, foreign 404, requester member1 200
	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals", strings.NewReader(`{"space_slug":"open-space","action":"draft_note","summary":"Cancelable"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, req)
	var cancelTarget struct {
		ApprovalID string `json:"approval_id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &cancelTarget)

	rec = httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+cancelTarget.ApprovalID+"/cancel", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anon cancel expected 401, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	member2Router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+cancelTarget.ApprovalID+"/cancel", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-requester member2 cancel expected 403, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	foreignRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+cancelTarget.ApprovalID+"/cancel", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("foreign cancel expected 404, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+cancelTarget.ApprovalID+"/cancel", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"cancelled"`) {
		t.Fatalf("requester cancel expected 200 cancelled, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 6. Batch decide: member 403; owner batch rejects createdSecret -> 200
	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals/batch-decide", strings.NewReader(fmt.Sprintf(`{"ids":[%q],"decision":"reject","reason":"bulk reject"}`, createdSecret.ApprovalID)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	member1Router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member batch-decide expected 403, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals/batch-decide", strings.NewReader(fmt.Sprintf(`{"ids":[%q],"decision":"reject","reason":"bulk reject"}`, createdSecret.ApprovalID)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("owner batch-decide expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 7. GET /api/v1/audit/impact-summary -> 200 with real PG metrics
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/audit/impact-summary?days=14", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("impact-summary expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	var impact struct {
		OrgID            string `json:"org_id"`
		Days             int    `json:"days"`
		ApprovalsCreated int64  `json:"approvals_created"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &impact)
	if impact.OrgID != boot.Org.ID || impact.Days != 14 {
		t.Fatalf("unexpected impact summary: %+v", impact)
	}
}

func TestApprovalsHandler_PG17_OPCSingleOwnerSelfConfirmAndEnterpriseEnforcement(t *testing.T) {
	authSvc, pgStore, apprvSvc := openIsolatedApprovalsPG(t)
	ctx := context.Background()

	// Bootstrap personal (opc) org with 1 owner.
	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "Personal Vault",
		Mode:        auth.ModeOPC,
		Username:    "solo_owner",
		DisplayName: "Solo Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	h := &Handler{
		PublicURL: "https://approvals.example.com",
		Auth:      authSvc,
		Store:     pgStore,
		Approvals: apprvSvc,
	}
	ownerP := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodCookie}
	ownerRouter := mountApprovalsRouter(h, &ownerP)

	// Create a high-risk approval (git_write) requested by the sole owner.
	createHighRisk := func(summary string) string {
		t.Helper()
		body := fmt.Sprintf(`{"space_slug":%q,"kind":"git_write","summary":%q,"context_summary":{"risk_level":"high"}}`, boot.PersonalSpaceSlug, summary)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/approvals", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		ownerRouter.ServeHTTP(rec, req)
		if rec.Code != http.StatusAccepted {
			t.Fatalf("create high-risk approval expected 202, got %d body=%s", rec.Code, rec.Body.String())
		}
		var out struct {
			ApprovalID string `json:"approval_id"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.ApprovalID == "" {
			t.Fatalf("decode create response: %s", rec.Body.String())
		}
		return out.ApprovalID
	}

	apv1 := createHighRisk("Force push release tag")

	// List approvals reports can_decide=true and requires_self_confirm=true for sole OPC owner.
	rec := httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals?status=pending", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /approvals expected 200, got %d", rec.Code)
	}
	var listResp struct {
		Items []coreapprovals.ApprovalRequest `json:"items"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &listResp)
	if len(listResp.Items) != 1 || !listResp.Items[0].CanDecide || !listResp.Items[0].RequiresSelfConfirm {
		t.Fatalf("expected sole OPC owner item can_decide=true requires_self_confirm=true, got %+v", listResp.Items)
	}

	// 1. Decide without self_confirm_ack -> 400 APPROVAL_SELF_CONFIRM_REQUIRED.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+apv1+"/decide", strings.NewReader(`{"decision":"approve","note":"no ack"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"APPROVAL_SELF_CONFIRM_REQUIRED"`) {
		t.Fatalf("OPC without ack expected 400 APPROVAL_SELF_CONFIRM_REQUIRED, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Decide with self_confirm_ack=true -> 200 approved + audit timeline carries single_owner_self_approved.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+apv1+"/decide", strings.NewReader(`{"decision":"approve","note":"confirmed","self_confirm_ack":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"approved"`) {
		t.Fatalf("OPC with ack expected 200 approved, got %d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/approvals/"+apv1+"/timeline", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"single_owner_self_approved":true`) {
		t.Fatalf("timeline expected single_owner_self_approved=true, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Upgrade org to enterprise (still 1 owner!) -> 403 APPROVAL_SELF_APPROVAL_FORBIDDEN even with self_confirm_ack=true.
	entMode := auth.ModeEnterprise
	if _, err := authSvc.UpdateOrganization(ctx, auth.UpdateOrganizationInput{OrgID: boot.Org.ID, Mode: &entMode}); err != nil {
		t.Fatalf("upgrade to enterprise: %v", err)
	}
	apv2 := createHighRisk("Enterprise high-risk op")
	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+apv2+"/decide", strings.NewReader(`{"decision":"approve","self_confirm_ack":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `"APPROVAL_SELF_APPROVAL_FORBIDDEN"`) {
		t.Fatalf("SECURITY: enterprise 1-owner self-approval expected 403 APPROVAL_SELF_APPROVAL_FORBIDDEN, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Switch back to OPC while still 1 user, then add a 2nd active admin -> 403 APPROVAL_SELF_APPROVAL_FORBIDDEN even with self_confirm_ack=true.
	opcMode := auth.ModeOPC
	if _, err := authSvc.UpdateOrganization(ctx, auth.UpdateOrganizationInput{OrgID: boot.Org.ID, Mode: &opcMode}); err != nil {
		t.Fatalf("switch back to opc: %v", err)
	}
	if _, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username:    "co_admin",
		DisplayName: "Co Admin",
		Password:    "StrongPass!1234",
		Role:        auth.RoleAdmin,
	}); err != nil {
		t.Fatalf("CreateUser co_admin: %v", err)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/v1/approvals/"+apv2+"/decide", strings.NewReader(`{"decision":"approve","self_confirm_ack":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `"APPROVAL_SELF_APPROVAL_FORBIDDEN"`) {
		t.Fatalf("SECURITY: OPC 2-approver self-approval expected 403 APPROVAL_SELF_APPROVAL_FORBIDDEN, got %d body=%s", rec.Code, rec.Body.String())
	}
}
