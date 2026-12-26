package extensions

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type stubBuiltinPlugin struct{ slug string }

func (p stubBuiltinPlugin) Manifest() extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "test.ext." + p.slug,
		Slug:          p.slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": p.slug},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
	}
}

func (p stubBuiltinPlugin) Apply(*extruntime.Scope) error { return nil }

func newBuiltinToggleTestRouter(t *testing.T, authSvc *coreauth.Service) (*chi.Mux, *extruntime.Container, *extruntime.BuiltinModuleController) {
	t.Helper()
	ctx := context.Background()
	c := extruntime.NewContainer()
	t.Cleanup(func() { _ = c.Shutdown(context.Background()) })

	for _, slug := range []string{"workflows", "meetings", "mod-calendar"} {
		if err := c.Register(stubBuiltinPlugin{slug: slug}); err != nil {
			t.Fatalf("register %s: %v", slug, err)
		}
	}
	if err := c.ActivatePlugin(ctx, "workflows"); err != nil {
		t.Fatalf("activate workflows: %v", err)
	}
	ctrl := extruntime.NewBuiltinModuleController(extruntime.BuiltinModuleControllerConfig{Container: c})
	if _, err := ctrl.LoadOrSeed(ctx, "fde", map[string]bool{"workflows": true}); err != nil {
		t.Fatalf("LoadOrSeed: %v", err)
	}

	r := chi.NewRouter()
	humaAPI := humachi.New(r, huma.DefaultConfig("Builtin Toggle Test", "0.0.0"))
	h := &BuiltinToggleHandler{
		Auth:       authSvc,
		Controller: ctrl,
		Container:  c,
		Heartbeat:  50 * time.Millisecond,
	}
	h.RegisterHuma(humaAPI)
	h.RegisterRaw(r, nil)
	return r, c, ctrl
}

func TestBuiltinToggleRoutes_ListToggleCoreLockedAndRBAC(t *testing.T) {
	// Non-nil auth service enforces RequireAdminOrOwner via principal in request context.
	authSvc := &coreauth.Service{}
	r, c, _ := newBuiltinToggleTestRouter(t, authSvc)

	withRole := func(req *http.Request, role string) *http.Request {
		p := coreauth.Principal{
			User: coreauth.User{ID: "user-" + role, Role: role, Status: coreauth.StatusActive},
			Org:  coreauth.Organization{ID: "org-1"},
		}
		return req.WithContext(coreauth.WithPrincipal(req.Context(), p))
	}

	// 1. GET /api/v1/extensions/builtin returns catalog with workflows=true, auth=core_locked.
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, withRole(httptest.NewRequest(http.MethodGet, "/api/v1/extensions/builtin", nil), coreauth.RoleMember))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /builtin = %d body=%s", rec.Code, rec.Body.String())
	}
	var listBody struct {
		Items []extruntime.BuiltinModuleState `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listBody); err != nil {
		t.Fatalf("unmarshal list: %v", err)
	}
	bySlug := map[string]extruntime.BuiltinModuleState{}
	for _, it := range listBody.Items {
		bySlug[it.Slug] = it
	}
	if !bySlug["auth"].CoreLocked || !bySlug["auth"].Enabled {
		t.Fatalf("expected auth core_locked & enabled, got %+v", bySlug["auth"])
	}
	if !bySlug["workflows"].Enabled || bySlug["workflows"].CoreLocked {
		t.Fatalf("expected workflows enabled & toggleable, got %+v", bySlug["workflows"])
	}
	if bySlug["meetings"].Enabled {
		t.Fatalf("expected meetings initially disabled, got %+v", bySlug["meetings"])
	}

	// 2. Non-admin (member) attempting enable/disable gets 403 Forbidden.
	for _, ep := range []string{"/api/v1/extensions/builtin/workflows/disable", "/api/v1/extensions/builtin/meetings/enable"} {
		rec = httptest.NewRecorder()
		r.ServeHTTP(rec, withRole(httptest.NewRequest(http.MethodPost, ep, nil), coreauth.RoleMember))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("member POST %s = %d, want 403 (body=%s)", ep, rec.Code, rec.Body.String())
		}
	}

	// 3. Owner attempting to disable core_locked module gets 409 MODULE_CORE_LOCKED.
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, withRole(httptest.NewRequest(http.MethodPost, "/api/v1/extensions/builtin/auth/disable", nil), coreauth.RoleOwner))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "MODULE_CORE_LOCKED") {
		t.Fatalf("disable core_locked auth = %d body=%s, want 409 MODULE_CORE_LOCKED", rec.Code, rec.Body.String())
	}

	// 4. Owner attempting to toggle unknown slug gets 404 MODULE_NOT_FOUND.
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, withRole(httptest.NewRequest(http.MethodPost, "/api/v1/extensions/builtin/nonexistent/enable", nil), coreauth.RoleOwner))
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "MODULE_NOT_FOUND") {
		t.Fatalf("enable unknown = %d body=%s, want 404 MODULE_NOT_FOUND", rec.Code, rec.Body.String())
	}

	// 5. Admin disables workflows -> 200 & deactivated in Cordis container.
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, withRole(httptest.NewRequest(http.MethodPost, "/api/v1/extensions/builtin/workflows/disable", nil), coreauth.RoleAdmin))
	if rec.Code != http.StatusOK {
		t.Fatalf("admin disable workflows = %d body=%s", rec.Code, rec.Body.String())
	}
	if c.IsActive("workflows") {
		t.Fatalf("expected workflows inactive after disable")
	}

	// 6. Owner enables calendar via alias -> 200 & mod-calendar active in container.
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, withRole(httptest.NewRequest(http.MethodPost, "/api/v1/extensions/builtin/calendar/enable", nil), coreauth.RoleOwner))
	if rec.Code != http.StatusOK {
		t.Fatalf("owner enable calendar = %d body=%s", rec.Code, rec.Body.String())
	}
	if !c.IsActive("mod-calendar") {
		t.Fatalf("expected mod-calendar active after enable via alias")
	}
}

func TestBuiltinToggleRoutes_SSEUIManifestChanged(t *testing.T) {
	r, _, _ := newBuiltinToggleTestRouter(t, nil)
	ts := httptest.NewServer(r)
	defer ts.Close()

	sseCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/v1/extensions/events", nil)
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("open SSE /api/v1/extensions/events: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("unexpected SSE headers: status=%d ct=%q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}

	linesCh := make(chan string, 16)
	go func() {
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			linesCh <- scanner.Text()
		}
		close(linesCh)
	}()

	// Trigger disable -> must broadcast event: ui_manifest_changed
	postResp, err := ts.Client().Post(ts.URL+"/api/v1/extensions/builtin/workflows/disable", "application/json", nil)
	if err != nil || postResp.StatusCode != http.StatusOK {
		t.Fatalf("POST disable failed: resp=%v err=%v", postResp, err)
	}
	_ = postResp.Body.Close()

	sawEvent := false
	sawData := false
	deadline := time.After(2 * time.Second)
	for !(sawEvent && sawData) {
		select {
		case line, ok := <-linesCh:
			if !ok {
				t.Fatalf("SSE stream closed before ui_manifest_changed arrived")
			}
			if line == "event: ui_manifest_changed" {
				sawEvent = true
			}
			if strings.HasPrefix(line, "data: ") && strings.Contains(line, `"slug":"workflows"`) && strings.Contains(line, `"enabled":false`) {
				sawData = true
			}
		case <-deadline:
			t.Fatalf("timed out waiting for ui_manifest_changed SSE event (sawEvent=%v sawData=%v)", sawEvent, sawData)
		}
	}
}

func TestBuiltinToggleRoutes_SnapshotExportDryRunRestoreRBACAndSSE(t *testing.T) {
	authSvc := &coreauth.Service{}
	r, c, ctrl := newBuiltinToggleTestRouter(t, authSvc)

	if err := ctrl.SetActivePreset(context.Background(), "enterprise-ontology-fde", "owner-1"); err != nil {
		t.Fatalf("SetActivePreset: %v", err)
	}

	withRoleMode := func(req *http.Request, role, mode string) *http.Request {
		p := coreauth.Principal{
			User: coreauth.User{ID: "user-" + role, Role: role, Status: coreauth.StatusActive},
			Org:  coreauth.Organization{ID: "org-1", Mode: mode},
		}
		return req.WithContext(coreauth.WithPrincipal(req.Context(), p))
	}

	// 1. RBAC: Member cannot export or restore built-in snapshot (403 Forbidden).
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, withRoleMode(httptest.NewRequest(http.MethodGet, "/api/v1/extensions/builtin/snapshot", nil), coreauth.RoleMember, coreauth.ModeEnterprise))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member GET /builtin/snapshot = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	postReq := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/builtin/snapshot", strings.NewReader(`{"modules":[]}`))
	postReq.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, withRoleMode(postReq, coreauth.RoleMember, coreauth.ModeEnterprise))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member POST /builtin/snapshot = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}

	// 2. Owner exports snapshot -> 200 with schema_version, mode, active_preset_id, modules.
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, withRoleMode(httptest.NewRequest(http.MethodGet, "/api/v1/extensions/builtin/snapshot", nil), coreauth.RoleOwner, coreauth.ModeEnterprise))
	if rec.Code != http.StatusOK {
		t.Fatalf("owner GET /builtin/snapshot = %d body=%s", rec.Code, rec.Body.String())
	}
	var exported struct {
		SchemaVersion  string                       `json:"schema_version"`
		ExportedAt     time.Time                    `json:"exported_at"`
		Mode           string                       `json:"mode"`
		ActivePresetID string                       `json:"active_preset_id"`
		Modules        []BuiltinModuleSnapshotEntry `json:"modules"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &exported); err != nil {
		t.Fatalf("unmarshal snapshot export: %v", err)
	}
	if exported.SchemaVersion != BuiltinSnapshotSchemaVersionV1 {
		t.Fatalf("schema_version = %q, want %q", exported.SchemaVersion, BuiltinSnapshotSchemaVersionV1)
	}
	if exported.Mode != coreauth.ModeEnterprise {
		t.Fatalf("mode = %q, want %q", exported.Mode, coreauth.ModeEnterprise)
	}
	if exported.ActivePresetID != "enterprise-ontology-fde" {
		t.Fatalf("active_preset_id = %q, want enterprise-ontology-fde", exported.ActivePresetID)
	}
	if len(exported.Modules) == 0 {
		t.Fatalf("expected non-empty modules list in snapshot")
	}

	// 3. Invalid schema_version -> 400 INVALID_SNAPSHOT_SCHEMA.
	rec = httptest.NewRecorder()
	badSchemaReq := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/builtin/snapshot", strings.NewReader(`{"schema_version":"bad/v99","modules":[]}`))
	badSchemaReq.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, withRoleMode(badSchemaReq, coreauth.RoleOwner, coreauth.ModeEnterprise))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "INVALID_SNAPSHOT_SCHEMA") {
		t.Fatalf("invalid schema = %d body=%s, want 400 INVALID_SNAPSHOT_SCHEMA", rec.Code, rec.Body.String())
	}

	// 4. Attempting to disable core_locked module in snapshot -> 409 MODULE_CORE_LOCKED with zero side effects.
	rec = httptest.NewRecorder()
	coreLockedReq := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/builtin/snapshot", strings.NewReader(`{
		"schema_version": "fdbase.builtin-snapshot/v1",
		"modules": [
			{"slug": "auth", "enabled": false},
			{"slug": "workflows", "enabled": false}
		]
	}`))
	coreLockedReq.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, withRoleMode(coreLockedReq, coreauth.RoleAdmin, coreauth.ModeEnterprise))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "MODULE_CORE_LOCKED") {
		t.Fatalf("core_locked snapshot = %d body=%s, want 409 MODULE_CORE_LOCKED", rec.Code, rec.Body.String())
	}
	if !c.IsActive("workflows") {
		t.Fatalf("workflows must remain active when snapshot rejected for core_locked violation")
	}

	// 5. Dry-run computes exact diff, skips unknown/retired slugs, and performs zero mutations.
	verBefore := c.UIManifestVersion()
	restorePayload := `{
		"schema_version": "fdbase.builtin-snapshot/v1",
		"active_preset_id": "personal-workspace",
		"dry_run": true,
		"modules": [
			{"slug": "auth", "enabled": true},
			{"slug": "workflows", "enabled": false},
			{"slug": "calendar", "enabled": true},
			{"slug": "retired-legacy-samples", "enabled": true}
		]
	}`
	rec = httptest.NewRecorder()
	dryReq := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/builtin/snapshot", strings.NewReader(restorePayload))
	dryReq.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, withRoleMode(dryReq, coreauth.RoleOwner, coreauth.ModeOPC))
	if rec.Code != http.StatusOK {
		t.Fatalf("dry_run restore = %d body=%s", rec.Code, rec.Body.String())
	}
	var dryResp struct {
		DryRun            bool     `json:"dry_run"`
		Enabled           []string `json:"enabled"`
		Disabled          []string `json:"disabled"`
		Unchanged         []string `json:"unchanged"`
		SkippedUnknown    []string `json:"skipped_unknown"`
		UIManifestVersion uint64   `json:"ui_manifest_version"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &dryResp); err != nil {
		t.Fatalf("unmarshal dry_run response: %v", err)
	}
	if !dryResp.DryRun {
		t.Fatalf("expected dry_run=true")
	}
	if strings.Join(dryResp.Enabled, ",") != "mod-calendar" ||
		strings.Join(dryResp.Disabled, ",") != "workflows" ||
		strings.Join(dryResp.SkippedUnknown, ",") != "retired-legacy-samples" {
		t.Fatalf("unexpected dry_run diff: %+v", dryResp)
	}
	if !c.IsActive("workflows") || c.IsActive("mod-calendar") || c.UIManifestVersion() != verBefore {
		t.Fatalf("dry_run must not mutate runtime state or ui_manifest_version")
	}

	// 6. Live restore applies batch changes, skips unknown slugs, bumps ui-manifest & broadcasts SSE.
	ch, cancel := c.SubscribeUIManifestChanges()
	defer cancel()

	livePayload := strings.Replace(restorePayload, `"dry_run": true`, `"dry_run": false`, 1)
	rec = httptest.NewRecorder()
	liveReq := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/builtin/snapshot", strings.NewReader(livePayload))
	liveReq.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, withRoleMode(liveReq, coreauth.RoleOwner, coreauth.ModeOPC))
	if rec.Code != http.StatusOK {
		t.Fatalf("live restore = %d body=%s", rec.Code, rec.Body.String())
	}
	var liveResp struct {
		DryRun            bool     `json:"dry_run"`
		ActivePresetID    string   `json:"active_preset_id"`
		Enabled           []string `json:"enabled"`
		Disabled          []string `json:"disabled"`
		SkippedUnknown    []string `json:"skipped_unknown"`
		UIManifestVersion uint64   `json:"ui_manifest_version"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &liveResp); err != nil {
		t.Fatalf("unmarshal live restore response: %v", err)
	}
	if liveResp.DryRun || liveResp.ActivePresetID != "personal-workspace" {
		t.Fatalf("unexpected live restore metadata: %+v", liveResp)
	}
	if c.IsActive("workflows") || !c.IsActive("mod-calendar") {
		t.Fatalf("expected workflows inactive and mod-calendar active after live restore")
	}
	if liveResp.UIManifestVersion <= verBefore {
		t.Fatalf("expected ui_manifest_version > %d, got %d", verBefore, liveResp.UIManifestVersion)
	}
	if gotPreset, err := ctrl.ActivePreset(context.Background()); err != nil || gotPreset != "personal-workspace" {
		t.Fatalf("expected persisted active_preset_id=personal-workspace, got %q err=%v", gotPreset, err)
	}

	sawSnapshotBroadcast := false
	deadline := time.After(2 * time.Second)
	for !sawSnapshotBroadcast {
		select {
		case ev := <-ch:
			if ev.Reason == "snapshot_restored" {
				sawSnapshotBroadcast = true
			}
		case <-deadline:
			t.Fatalf("timed out waiting for snapshot_restored ui_manifest_changed event")
		}
	}
}
