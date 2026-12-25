package server_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/server"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

type countingSpacesStore struct {
	storage.Store
	listCalls atomic.Int32
}

func (c *countingSpacesStore) ListSpaces(ctx context.Context) ([]storage.Space, error) {
	c.listCalls.Add(1)
	return c.Store.ListSpaces(ctx)
}

func TestMetricsIsolation_And_ShellBootstrapHardening_P2(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// --- 1. /metrics Bearer token protection ---
	rToken, _ := server.NewRouter(server.ShellConfig{
		Store:        tk.Store,
		Metrics:      tk.Metrics,
		MetricsToken: "scrape-secret-2026",
	})
	rec := httptest.NewRecorder()
	rToken.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("/metrics without Bearer token expected 401, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	badReq := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	badReq.Header.Set("Authorization", "Bearer wrong-token")
	rToken.ServeHTTP(rec, badReq)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("/metrics with wrong Bearer token expected 401, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	okReq := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	okReq.Header.Set("Authorization", "Bearer scrape-secret-2026")
	rToken.ServeHTTP(rec, okReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("/metrics with valid Bearer token expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	// --- 2. /metrics isolated on dedicated internal port (404 on main router when MetricsListenAddr set without token) ---
	rIso, _ := server.NewRouter(server.ShellConfig{
		Store:             tk.Store,
		Metrics:           tk.Metrics,
		MetricsListenAddr: "127.0.0.1:19090",
	})
	rec = httptest.NewRecorder()
	rIso.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("/metrics on main router with MetricsListenAddr expected 404, got %d", rec.Code)
	}
	dedicatedSrv := server.NewDedicatedMetricsServer("127.0.0.1:0", server.ShellConfig{
		Metrics: tk.Metrics,
	})
	rec = httptest.NewRecorder()
	dedicatedSrv.Handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("dedicated metrics server /metrics expected 200, got %d", rec.Code)
	}

	// --- 3. ShellBootstrap: MustChangePassword=true returns empty Spaces, 0 pending approvals, nil UpdateStatus ---
	spPublic := tk.CreateSpace(t, "boot-pub-p2", "Bootstrap Public")
	spSecret := tk.CreateSpace(t, "boot-sec-p2", "Bootstrap Secret")

	// Create 1 pending approval in spSecret (inaccessible to member) and 1 in spPublic.
	if _, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          tk.Org.ID,
		SpaceID:        spSecret.ID,
		Kind:           "kb:doc_publish",
		ContextSummary: json.RawMessage(`{"summary":"Secret space approval"}`),
	}); err != nil {
		t.Fatalf("create secret approval: %v", err)
	}
	if _, err := tk.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          tk.Org.ID,
		SpaceID:        spPublic.ID,
		Kind:           "kb:doc_publish",
		ContextSummary: json.RawMessage(`{"summary":"Public space approval"}`),
	}); err != nil {
		t.Fatalf("create public approval: %v", err)
	}

	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		CurrentVersion: "0.6.0",
		DataDir:        tk.DataDir,
		OfflineMode:    true,
	})
	if err != nil {
		t.Fatalf("NewUpdateService: %v", err)
	}

	// Force Admin MustChangePassword = true in DB and invalidate cache.
	mustChangeAdmin := tk.CreateUser(t, "mustchange-admin", "mcadmin@test.local", "StrongPass!123", auth.RoleAdmin)
	if _, err := tk.Pool.Exec(ctx, `UPDATE users SET must_change_password = true WHERE id = $1::uuid`, mustChangeAdmin.User.ID); err != nil {
		t.Fatalf("set must_change_password: %v", err)
	}
	tk.Auth.InvalidateUser(mustChangeAdmin.User.ID)

	countingStore := &countingSpacesStore{Store: tk.Store}
	rBoot, _ := server.NewRouter(server.ShellConfig{
		Store:     countingStore,
		Auth:      tk.Auth,
		Approvals: tk.Approvals, // Intentionally omit CountPendingApprovals to exercise Approvals fallback!
		Updates:   updateSvc,
		Container: tk.Container,
	})

	mcReq := httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil)
	mcReq.AddCookie(mustChangeAdmin.Cookie)
	rec = httptest.NewRecorder()
	rBoot.ServeHTTP(rec, mcReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("must_change_password shell/bootstrap expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var mcBoot server.ShellBootstrapResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &mcBoot); err != nil {
		t.Fatalf("decode mcBoot: %v", err)
	}
	if mcBoot.Me == nil || !mcBoot.Me.MustChangePassword {
		t.Fatalf("expected Me.MustChangePassword=true, got %+v", mcBoot.Me)
	}
	if len(mcBoot.Spaces) != 0 {
		t.Fatalf("MustChangePassword=true must return empty Spaces, got %d", len(mcBoot.Spaces))
	}
	if mcBoot.PendingApprovalsCount != 0 {
		t.Fatalf("MustChangePassword=true must return PendingApprovalsCount=0, got %d", mcBoot.PendingApprovalsCount)
	}
	if mcBoot.UpdateStatus != nil {
		t.Fatalf("MustChangePassword=true must return nil UpdateStatus, got %+v", mcBoot.UpdateStatus)
	}

	// --- 4. Non-admin fallback pending approvals filtering + single ListAccessibleSpaces call ---
	member := tk.CreateUser(t, "boot-member-p2", "bootmem@test.local", "StrongPass!123", auth.RoleMember)
	tk.GrantSpaceAccess(t, spPublic.Slug, member.User.ID, auth.PermRead)

	// 4a. Fallback path (CountPendingApprovals == nil, Approvals != nil):
	//     member MUST only see 1 pending approval (from spPublic), NOT 2 (spSecret leaked)!
	countingStore.listCalls.Store(0)
	memReq := httptest.NewRequest(http.MethodGet, "/api/v1/shell/bootstrap", nil)
	memReq.AddCookie(member.Cookie)
	rec = httptest.NewRecorder()
	rBoot.ServeHTTP(rec, memReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("member shell/bootstrap expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var memBoot server.ShellBootstrapResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &memBoot); err != nil {
		t.Fatalf("decode memBoot: %v", err)
	}
	if memBoot.PendingApprovalsCount != 1 {
		t.Fatalf("member fallback PendingApprovalsCount expected 1 (only spPublic), got %d (spSecret leaked!)", memBoot.PendingApprovalsCount)
	}
	if calls := countingStore.listCalls.Load(); calls > 1 {
		t.Fatalf("ListAccessibleSpaces/ListSpaces called %d times, expected <= 1", calls)
	}

	// 4b. CountPendingApprovals callback path: also must call ListSpaces at most once!
	rBootCb, _ := server.NewRouter(server.ShellConfig{
		Store:                 countingStore,
		Auth:                  tk.Auth,
		Approvals:             tk.Approvals,
		CountPendingApprovals: tk.Approvals.CountPending,
		Container:             tk.Container,
	})
	countingStore.listCalls.Store(0)
	rec = httptest.NewRecorder()
	rBootCb.ServeHTTP(rec, memReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("member callback shell/bootstrap expected 200, got %d", rec.Code)
	}
	if calls := countingStore.listCalls.Load(); calls > 1 {
		t.Fatalf("callback path called ListAccessibleSpaces/ListSpaces %d times, expected <= 1", calls)
	}
}
