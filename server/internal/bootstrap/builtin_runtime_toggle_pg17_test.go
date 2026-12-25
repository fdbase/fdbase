package bootstrap

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

// TestBuiltinModuleRuntimeToggle_EndToEndPG17 verifies the complete ADR-0014 P0-2 / #243 loop:
//  1. First boot seeds `instance_plugin_states` from FDBASE_PROFILE=fde (workflows=on, meetings=off).
//  2. Enabled module route returns 200; disabled module routes return 404 with stable code MODULE_DISABLED.
//  3. Disabling workflows immediately blocks its HTTP route (404 MODULE_DISABLED), updates ui-manifest ETag,
//     writes immutable audit_logs, broadcasts SSE ui_manifest_changed, and NEVER executes DROP TABLE.
//  4. Re-enabling workflows restores 200 and preserves existing workflow rows intact.
//  5. Enabling a previously disabled module (meetings) idempotently runs its single-module migration and returns 200.
//  6. Non-admin member receives 403; disabling core_locked module returns 409 MODULE_CORE_LOCKED.
//  7. Rebooting a fresh Daemon on the same PG17 DB restores persisted `instance_plugin_states` over FDBASE_PROFILE.
func TestBuiltinModuleRuntimeToggle_EndToEndPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Create a non-admin member user to verify 403 RBAC enforcement.
	memberUser, err := tk.Auth.CreateUser(ctx, tk.Owner.User, auth.CreateUserInput{
		Username: "toggle-member",
		Email:    "toggle-member@test.local",
		Password: "MemberStrongPassword!2026",
		Role:     auth.RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser(member): %v", err)
	}
	createdTok, err := tk.Auth.CreateAPIToken(ctx, memberUser, "member-pat", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken(member): %v", err)
	}
	memberToken := createdTok.RawToken

	cfg := config.Config{
		DataDir:     tk.DataDir,
		DatabaseURL: tk.DSN,
		Profile:     config.ProfileFDE,
		Port:        "0",
	}

	d1, err := BootDaemon(ctx, cfg)
	if err != nil {
		t.Fatalf("BootDaemon #1: %v", err)
	}
	d1Closed := false
	closeD1 := func() {
		if d1Closed {
			return
		}
		d1Closed = true
		cCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		d1.Close(cCtx)
	}
	t.Cleanup(closeD1)

	doReq := func(router http.Handler, method, path, bearer string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, nil)
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		} else if tk.Owner.Cookie != nil {
			req.AddCookie(tk.Owner.Cookie)
			if method != http.MethodGet && method != http.MethodHead {
				req.Header.Set("Origin", "http://example.com")
			}
		} else if tk.Owner.BearerToken != "" {
			req.Header.Set("Authorization", "Bearer "+tk.Owner.BearerToken)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// 1. Verify initial FDE state: workflows enabled (200), meetings disabled (404 MODULE_DISABLED), core spaces enabled (200).
	if rec := doReq(d1.Router(), http.MethodGet, "/api/v1/workflows/templates", ""); rec.Code != http.StatusOK {
		t.Fatalf("initial GET /api/v1/workflows/templates = %d body=%s, want 200", rec.Code, rec.Body.String())
	}
	if rec := doReq(d1.Router(), http.MethodGet, "/api/v1/spaces/org-all/meetings", ""); rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "MODULE_DISABLED") {
		t.Fatalf("initial GET /api/v1/spaces/org-all/meetings = %d body=%s, want 404 MODULE_DISABLED", rec.Code, rec.Body.String())
	}
	if rec := doReq(d1.Router(), http.MethodGet, "/api/v1/spaces", ""); rec.Code != http.StatusOK {
		t.Fatalf("core GET /api/v1/spaces = %d body=%s, want 200", rec.Code, rec.Body.String())
	}

	// Verify instance_plugin_states was seeded in PG17.
	var seededCount int
	if err := tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM instance_plugin_states`).Scan(&seededCount); err != nil || seededCount < 15 {
		t.Fatalf("expected seeded instance_plugin_states rows >= 15, got count=%d err=%v", seededCount, err)
	}

	// Seed a real workflow row so we prove disable NEVER drops tables or loses data.
	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}
	wfSvc, ok := extruntime.LookupOne(d1.Container(), CapWorkflowsService)
	if !ok || wfSvc == nil {
		t.Fatalf("expected CapWorkflowsService active under fde")
	}
	createdWF, err := wfSvc.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		Name:        "Preserve On Disable",
		TriggerType: workflows.TriggerManual,
		Steps:       []workflows.WorkflowStep{},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}
	wfID := createdWF.ID

	// Capture initial ui-manifest ETag.
	manRec1 := doReq(d1.Router(), http.MethodGet, "/api/v1/extensions/ui-manifest", "")
	if manRec1.Code != http.StatusOK {
		t.Fatalf("GET /ui-manifest #1 = %d", manRec1.Code)
	}
	etag1 := manRec1.Header().Get("ETag")
	var man1 httpx.UIManifestPayload
	_ = json.Unmarshal(manRec1.Body.Bytes(), &man1)

	// 2. Non-admin member gets 403; owner disabling core_locked gets 409 MODULE_CORE_LOCKED.
	if rec := doReq(d1.Router(), http.MethodPost, "/api/v1/extensions/builtin/workflows/disable", memberToken); rec.Code != http.StatusForbidden {
		t.Fatalf("member disable workflows = %d body=%s, want 403", rec.Code, rec.Body.String())
	}
	if rec := doReq(d1.Router(), http.MethodPost, "/api/v1/extensions/builtin/auth/disable", ""); rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "MODULE_CORE_LOCKED") {
		t.Fatalf("disable core_locked auth = %d body=%s, want 409 MODULE_CORE_LOCKED", rec.Code, rec.Body.String())
	}

	// 3. Open live SSE /api/v1/extensions/events before disabling workflows.
	ts := httptest.NewServer(d1.Router())
	defer ts.Close()
	sseCtx, sseCancel := context.WithTimeout(ctx, 4*time.Second)
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/v1/extensions/events", nil)
	if tk.Owner.Cookie != nil {
		sseReq.AddCookie(tk.Owner.Cookie)
	} else {
		sseReq.Header.Set("Authorization", "Bearer "+tk.Owner.BearerToken)
	}
	sseResp, err := ts.Client().Do(sseReq)
	if err != nil {
		t.Fatalf("open SSE /api/v1/extensions/events: %v", err)
	}
	defer sseResp.Body.Close()
	sseLines := make(chan string, 32)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		for sc.Scan() {
			sseLines <- sc.Text()
		}
		close(sseLines)
	}()

	// 4. Disable workflows -> 200, route immediately returns 404 MODULE_DISABLED, table preserved, audit logged, UI manifest changed, SSE received.
	if rec := doReq(d1.Router(), http.MethodPost, "/api/v1/extensions/builtin/workflows/disable", ""); rec.Code != http.StatusOK {
		t.Fatalf("POST disable workflows = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(d1.Router(), http.MethodGet, "/api/v1/workflows/templates", ""); rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "MODULE_DISABLED") {
		t.Fatalf("after disable GET /api/v1/workflows/templates = %d body=%s, want 404 MODULE_DISABLED", rec.Code, rec.Body.String())
	}
	if rec := doReq(d1.Router(), http.MethodGet, "/api/v1/ext/routes/workflows", ""); rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "MODULE_DISABLED") {
		t.Fatalf("after disable GET /api/v1/ext/routes/workflows = %d body=%s, want 404 MODULE_DISABLED", rec.Code, rec.Body.String())
	}
	// Verify workflows table + data still exist (ZERO DROP TABLE).
	var wfName string
	if err := tk.Pool.QueryRow(ctx, `SELECT name FROM workflows WHERE id = $1::uuid`, wfID).Scan(&wfName); err != nil || wfName != "Preserve On Disable" {
		t.Fatalf("expected workflows row preserved after disable, got name=%q err=%v", wfName, err)
	}
	// Verify ui-manifest ETag changed & workflows removed from active extensions.
	manRec2 := doReq(d1.Router(), http.MethodGet, "/api/v1/extensions/ui-manifest", "")
	if etag2 := manRec2.Header().Get("ETag"); etag2 == "" || etag2 == etag1 {
		t.Fatalf("expected ui-manifest ETag change after disable: before=%q after=%q", etag1, etag2)
	}
	if strings.Contains(manRec2.Body.String(), `"slug":"workflows"`) {
		t.Fatalf("expected workflows absent from ui-manifest after disable: %s", manRec2.Body.String())
	}
	// Verify immutable audit_logs recorded the disable event.
	var auditCount int
	if err := tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_logs WHERE action = 'extension.builtin.disabled' AND target_id = 'workflows'`).Scan(&auditCount); err != nil || auditCount < 1 {
		t.Fatalf("expected audit_logs entry for extension.builtin.disabled/workflows, got count=%d err=%v", auditCount, err)
	}
	// Verify SSE ui_manifest_changed frame delivered.
	sawSSE := false
	sseDeadline := time.After(2 * time.Second)
	for !sawSSE {
		select {
		case line, ok := <-sseLines:
			if !ok {
				t.Fatalf("SSE closed before ui_manifest_changed event")
			}
			if strings.Contains(line, `"slug":"workflows"`) && strings.Contains(line, `"enabled":false`) {
				sawSSE = true
			}
		case <-sseDeadline:
			t.Fatalf("timed out waiting for SSE ui_manifest_changed on disable")
		}
	}

	// 5. Re-enable workflows -> 200 & HTTP route immediately recovers 200!
	if rec := doReq(d1.Router(), http.MethodPost, "/api/v1/extensions/builtin/workflows/enable", ""); rec.Code != http.StatusOK {
		t.Fatalf("POST re-enable workflows = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(d1.Router(), http.MethodGet, "/api/v1/workflows/templates", ""); rec.Code != http.StatusOK {
		t.Fatalf("after re-enable GET /api/v1/workflows/templates = %d body=%s, want 200", rec.Code, rec.Body.String())
	}

	// 6. Enable meetings (which was disabled at initial FDE boot!) -> runs single-module migration & activates -> 200!
	if rec := doReq(d1.Router(), http.MethodPost, "/api/v1/extensions/builtin/meetings/enable", ""); rec.Code != http.StatusOK {
		t.Fatalf("POST enable meetings = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(d1.Router(), http.MethodGet, "/api/v1/spaces/org-all/meetings", ""); rec.Code != http.StatusOK {
		t.Fatalf("after enable GET /api/v1/spaces/org-all/meetings = %d body=%s, want 200", rec.Code, rec.Body.String())
	}
	if !d1.Container().IsActive(meetings.ModuleSlug) {
		t.Fatalf("expected meetings active in Cordis container")
	}

	// 7. Disable workflows again, keep meetings enabled, close Daemon #1, boot Daemon #2 with same FDE profile ->
	//    persisted instance_plugin_states MUST override FDBASE_PROFILE=fde!
	if rec := doReq(d1.Router(), http.MethodPost, "/api/v1/extensions/builtin/workflows/disable", ""); rec.Code != http.StatusOK {
		t.Fatalf("POST second disable workflows = %d body=%s", rec.Code, rec.Body.String())
	}
	sseCancel()
	ts.Close()
	closeD1()

	d2, err := BootDaemon(ctx, cfg)
	if err != nil {
		t.Fatalf("BootDaemon #2 (restart recovery): %v", err)
	}
	t.Cleanup(func() {
		cCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		d2.Close(cCtx)
	})

	if d2.Container().IsActive(workflows.ModuleSlug) {
		t.Fatalf("restart #2: expected workflows to remain DISABLED from instance_plugin_states")
	}
	if !d2.Container().IsActive(meetings.ModuleSlug) {
		t.Fatalf("restart #2: expected meetings to remain ENABLED from instance_plugin_states")
	}
	if rec := doReq(d2.Router(), http.MethodGet, "/api/v1/workflows/templates", ""); rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "MODULE_DISABLED") {
		t.Fatalf("restart #2 GET /api/v1/workflows/templates = %d body=%s, want 404 MODULE_DISABLED", rec.Code, rec.Body.String())
	}
	if rec := doReq(d2.Router(), http.MethodGet, "/api/v1/spaces/org-all/meetings", ""); rec.Code != http.StatusOK {
		t.Fatalf("restart #2 GET /api/v1/spaces/org-all/meetings = %d body=%s, want 200", rec.Code, rec.Body.String())
	}
}
