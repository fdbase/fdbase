package bootstrap

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

// TestPresetApply_WiresBuiltinTogglerAndUIManifest_EndToEndPG17 verifies Stage 2 end-to-end wiring:
//   - POST /api/v1/extensions/presets/apply delegates to P0-2 BuiltinModuleController (zero skipped_builtin)
//   - Re-enables previously disabled built-in module (dev-studio) & disables active built-in module (collab)
//   - Persists enabled/disabled rows with source='preset' in instance_plugin_states
//   - Immediately enforces 404 MODULE_DISABLED on disabled module routes
//   - Invalidates ui-manifest ETag and broadcasts SSE ui_manifest_changed (reason=preset_applied)
func TestPresetApply_WiresBuiltinTogglerAndUIManifest_EndToEndPG17(t *testing.T) {
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", "")

	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	d, err := BootDaemon(ctx, config.Config{
		DataDir:     tk.DataDir,
		DatabaseURL: tk.DSN,
		Profile:     config.ProfileFDE,
		Port:        "0",
	})
	if err != nil {
		t.Fatalf("BootDaemon: %v", err)
	}
	t.Cleanup(func() {
		cCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		d.Close(cCtx)
	})

	doReq := func(method, path string, body []byte) *httptest.ResponseRecorder {
		var rdr *bytes.Reader
		if body != nil {
			rdr = bytes.NewReader(body)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, path, rdr)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if tk.Owner.Cookie != nil {
			req.AddCookie(tk.Owner.Cookie)
			if method != http.MethodGet && method != http.MethodHead {
				req.Header.Set("Origin", "http://example.com")
			}
		} else if tk.Owner.BearerToken != "" {
			req.Header.Set("Authorization", "Bearer "+tk.Owner.BearerToken)
		}
		rec := httptest.NewRecorder()
		d.Router().ServeHTTP(rec, req)
		return rec
	}

	// Precondition: disable dev-studio so personal-ai-starter exercises BOTH enable (dev-studio) and disable (collab).
	if rec := doReq(http.MethodPost, "/api/v1/extensions/builtin/dev-studio/disable", nil); rec.Code != http.StatusOK {
		t.Fatalf("precondition disable dev-studio = %d body=%s", rec.Code, rec.Body.String())
	}
	if d.Container().IsActive(devstudio.ModuleSlug) {
		t.Fatalf("expected dev-studio inactive after precondition disable")
	}
	if !d.Container().IsActive(collab.ModuleSlug) {
		t.Fatalf("expected collab active under ProfileFDE before preset apply")
	}

	// Capture ui-manifest ETag before preset apply.
	manBefore := doReq(http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	if manBefore.Code != http.StatusOK {
		t.Fatalf("GET /ui-manifest before = %d", manBefore.Code)
	}
	etagBefore := manBefore.Header().Get("ETag")

	// Open live SSE /api/v1/extensions/events before applying preset.
	ts := httptest.NewServer(d.Router())
	defer ts.Close()
	sseCtx, sseCancel := context.WithTimeout(ctx, 15*time.Second)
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
	sseLines := make(chan string, 64)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		for sc.Scan() {
			sseLines <- sc.Text()
		}
		close(sseLines)
	}()

	// Apply personal-ai-starter preset (enables kb, tables, dev-studio; disables collab, meetings, channels, ...).
	applyRec := doReq(http.MethodPost, "/api/v1/extensions/presets/apply", []byte(`{"preset_id":"personal-ai-starter","dry_run":false}`))
	if applyRec.Code != http.StatusOK {
		t.Fatalf("POST /api/v1/extensions/presets/apply = %d body=%s", applyRec.Code, applyRec.Body.String())
	}
	var applyBody struct {
		PresetID        string   `json:"preset_id"`
		Applied         bool     `json:"applied"`
		EnabledBuiltin  []string `json:"enabled_builtin"`
		DisabledBuiltin []string `json:"disabled_builtin"`
		SkippedBuiltin  []string `json:"skipped_builtin"`
	}
	if err := json.Unmarshal(applyRec.Body.Bytes(), &applyBody); err != nil {
		t.Fatalf("unmarshal apply response: %v", err)
	}
	if !applyBody.Applied || applyBody.PresetID != "personal-ai-starter" {
		t.Fatalf("unexpected apply response: %+v", applyBody)
	}
	if len(applyBody.SkippedBuiltin) != 0 {
		t.Fatalf("expected 0 skipped_builtin when BuiltinToggler is wired, got %v", applyBody.SkippedBuiltin)
	}
	if !slices.Contains(applyBody.EnabledBuiltin, "dev-studio") || !slices.Contains(applyBody.DisabledBuiltin, "collab") {
		t.Fatalf("expected dev-studio enabled & collab disabled, got enabled=%v disabled=%v", applyBody.EnabledBuiltin, applyBody.DisabledBuiltin)
	}

	// Verify runtime Cordis activation, HTTP gate, and PostgreSQL instance_plugin_states persistence.
	if !d.Container().IsActive(devstudio.ModuleSlug) {
		t.Fatalf("expected dev-studio active in Cordis after preset apply")
	}
	if d.Container().IsActive(collab.ModuleSlug) {
		t.Fatalf("expected collab inactive in Cordis after preset apply")
	}
	if rec := doReq(http.MethodGet, "/api/v1/ext/routes/collab", nil); rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "MODULE_DISABLED") {
		t.Fatalf("expected disabled collab route to return 404 MODULE_DISABLED, got %d body=%s", rec.Code, rec.Body.String())
	}

	var devEnabled, collabEnabled bool
	var devSource, collabSource string
	if err := tk.Pool.QueryRow(ctx, `SELECT enabled, source FROM instance_plugin_states WHERE slug = 'dev-studio'`).Scan(&devEnabled, &devSource); err != nil {
		t.Fatalf("query instance_plugin_states(dev-studio): %v", err)
	}
	if !devEnabled || devSource != "preset" {
		t.Fatalf("expected dev-studio enabled=true source=preset, got enabled=%v source=%q", devEnabled, devSource)
	}
	if err := tk.Pool.QueryRow(ctx, `SELECT enabled, source FROM instance_plugin_states WHERE slug = 'collab'`).Scan(&collabEnabled, &collabSource); err != nil {
		t.Fatalf("query instance_plugin_states(collab): %v", err)
	}
	if collabEnabled || collabSource != "preset" {
		t.Fatalf("expected collab enabled=false source=preset, got enabled=%v source=%q", collabEnabled, collabSource)
	}

	// Verify ui-manifest ETag changed and SSE delivered preset_applied notification.
	manAfter := doReq(http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	if etagAfter := manAfter.Header().Get("ETag"); etagAfter == "" || etagAfter == etagBefore {
		t.Fatalf("expected ui-manifest ETag to change after preset apply: before=%q after=%q", etagBefore, etagAfter)
	}
	sawPresetSSE := false
	deadline := time.After(2 * time.Second)
	for !sawPresetSSE {
		select {
		case line, ok := <-sseLines:
			if !ok {
				t.Fatalf("SSE stream closed before preset_applied ui_manifest_changed event")
			}
			if strings.Contains(line, `"reason":"preset_applied"`) {
				sawPresetSSE = true
			}
		case <-deadline:
			t.Fatalf("timed out waiting for SSE ui_manifest_changed with reason=preset_applied")
		}
	}
}
