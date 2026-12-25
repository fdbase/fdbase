//go:build e2e

package e2e_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type overlayBundleFixture struct {
	SchemaVersion string         `json:"schema_version"`
	FitoutSlug    string         `json:"fitout_slug"`
	Version       string         `json:"version"`
	BaseDefaults  map[string]any `json:"base_defaults"`
	BundleConfig  map[string]any `json:"bundle_config"`
}

func loadOverlayFixture(t *testing.T, path string) overlayBundleFixture {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read overlay fixture %s: %v", path, err)
	}
	var out overlayBundleFixture
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal overlay fixture %s: %v", path, err)
	}
	return out
}

func doAuthedJSON(t *testing.T, ctx context.Context, client *http.Client, method, url, token string, body any) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request body: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, reader)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, url, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, url, err)
	}
	defer resp.Body.Close()
	rawResp, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response %s %s: %v", method, url, err)
	}
	return resp.StatusCode, rawResp
}

func doCookieJSON(t *testing.T, ctx context.Context, client *http.Client, method, targetURL, origin string, cookie *http.Cookie, body any) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request body: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, reader)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, targetURL, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, targetURL, err)
	}
	defer resp.Body.Close()
	rawResp, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response %s %s: %v", method, targetURL, err)
	}
	return resp.StatusCode, rawResp
}

func nestedMap(t *testing.T, m map[string]any, key string) map[string]any {
	t.Helper()
	v, ok := m[key]
	if !ok {
		t.Fatalf("missing key %q in map %+v", key, m)
	}
	sub, ok := v.(map[string]any)
	if !ok {
		t.Fatalf("key %q expected map[string]any, got %T (%v)", key, v, v)
	}
	return sub
}

// TestFitout_ExternalPlugin_OverlayUpgrade_SchemaIsolation_LIFO_E2E verifies Issue #9 end-to-end
// using real compiled binaries (`fdbased`, `plugins/ext-fitout-acme`, `fdbase-conformance`)
// against an isolated live PostgreSQL 17 database.
func TestFitout_ExternalPlugin_OverlayUpgrade_SchemaIsolation_LIFO_E2E(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	h := bootMinimalE2EHarness(t, ctx)

	pluginsDir := filepath.Join(h.repoRoot, "plugins")
	fitoutPackDir := filepath.Join(pluginsDir, "packs", "fitout-starter-acme")
	extFitoutBin := filepath.Join(h.binDir, "ext-fitout-acme")
	buildGoBinary(t, ctx, pluginsDir, "./ext-fitout-acme", extFitoutBin, true)

	v10 := loadOverlayFixture(t, filepath.Join(fitoutPackDir, "overlay-v1.0.json"))
	v11 := loadOverlayFixture(t, filepath.Join(fitoutPackDir, "overlay-v1.1.json"))

	t.Run("OverlayAPI_InstallV10_TenantPatch_UpgradeV11_And_Reset", func(t *testing.T) {
		// 1. Install Fit-Out v1.0 with isolated app_acme_fitout PG17 schema provisioning.
		status, body := doAuthedJSON(t, ctx, h.httpClient, http.MethodPut,
			h.baseURL+"/api/v1/extensions/fitouts/acme-fitout", h.conformancePAT,
			map[string]any{
				"version":          v10.Version,
				"display_name":     "Acme Operations Fit-Out",
				"base_defaults":    v10.BaseDefaults,
				"bundle_config":    v10.BundleConfig,
				"provision_schema": true,
			},
		)
		if status != http.StatusOK {
			t.Fatalf("install v1.0 expected 200, got %d: %s", status, string(body))
		}
		var installed struct {
			Slug       string `json:"slug"`
			Version    string `json:"version"`
			SchemaName string `json:"schema_name"`
		}
		if err := json.Unmarshal(body, &installed); err != nil {
			t.Fatalf("decode install v1.0 response: %v (%s)", err, string(body))
		}
		if installed.Slug != "acme-fitout" || installed.Version != "v1.0" || installed.SchemaName != "app_acme_fitout" {
			t.Fatalf("unexpected installed bundle: %+v", installed)
		}

		// 2. Apply Layer 3 Tenant Overlay customizations (Creator Mode patch).
		status, body = doAuthedJSON(t, ctx, h.httpClient, http.MethodPatch,
			h.baseURL+"/api/v1/extensions/fitouts/acme-fitout/overlay", h.conformancePAT,
			map[string]any{
				"patch": map[string]any{
					"theme": map[string]any{
						"accent": "#ff5500",
					},
					"prompts": map[string]any{
						"greeting": "Welcome to Acme Corp Custom Portal",
					},
					"custom_tenant_flag": true,
				},
			},
		)
		if status != http.StatusOK {
			t.Fatalf("patch tenant overlay expected 200, got %d: %s", status, string(body))
		}

		// 3. Upgrade Fit-Out v1.0 -> v1.1 and verify ALL Tenant Overlay customizations survive intact
		// while all new v1.1 defaults take effect.
		status, body = doAuthedJSON(t, ctx, h.httpClient, http.MethodPut,
			h.baseURL+"/api/v1/extensions/fitouts/acme-fitout", h.conformancePAT,
			map[string]any{
				"version":          v11.Version,
				"display_name":     "Acme Operations Fit-Out",
				"base_defaults":    v11.BaseDefaults,
				"bundle_config":    v11.BundleConfig,
				"provision_schema": true,
			},
		)
		if status != http.StatusOK {
			t.Fatalf("upgrade v1.1 expected 200, got %d: %s", status, string(body))
		}

		status, body = doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/extensions/fitouts/acme-fitout/effective", h.conformancePAT, nil)
		if status != http.StatusOK {
			t.Fatalf("GET effective after v1.1 upgrade expected 200, got %d: %s", status, string(body))
		}
		var effAfterUpgrade struct {
			Version       string         `json:"version"`
			SchemaName    string         `json:"schema_name"`
			OverlayActive bool           `json:"overlay_active"`
			Effective     map[string]any `json:"effective"`
		}
		if err := json.Unmarshal(body, &effAfterUpgrade); err != nil {
			t.Fatalf("decode effective after upgrade: %v (%s)", err, string(body))
		}
		if effAfterUpgrade.Version != "v1.1" || !effAfterUpgrade.OverlayActive || effAfterUpgrade.SchemaName != "app_acme_fitout" {
			t.Fatalf("unexpected effective metadata after upgrade: %+v", effAfterUpgrade)
		}
		theme := nestedMap(t, effAfterUpgrade.Effective, "theme")
		if theme["accent"] != "#ff5500" {
			t.Fatalf("tenant theme.accent override lost on v1.1 upgrade: got %v", theme["accent"])
		}
		if theme["density"] != "comfortable" {
			t.Fatalf("expected base theme.density=comfortable, got %v", theme["density"])
		}
		prompts := nestedMap(t, effAfterUpgrade.Effective, "prompts")
		if prompts["greeting"] != "Welcome to Acme Corp Custom Portal" {
			t.Fatalf("tenant prompts.greeting override lost on v1.1 upgrade: got %v", prompts["greeting"])
		}
		if prompts["system"] != "You are the Acme Operations Assistant (v1.1)." {
			t.Fatalf("new v1.1 prompts.system did not take effect: got %v", prompts["system"])
		}
		if effAfterUpgrade.Effective["custom_tenant_flag"] != true {
			t.Fatalf("tenant custom_tenant_flag lost on v1.1 upgrade: got %v", effAfterUpgrade.Effective["custom_tenant_flag"])
		}
		uiSlots := nestedMap(t, effAfterUpgrade.Effective, "ui_slots")
		if uiSlots["sla_panel"] != "acme-sla-monitor" {
			t.Fatalf("new v1.1 ui_slots.sla_panel missing: got %+v", uiSlots)
		}
		slaAlerts := nestedMap(t, effAfterUpgrade.Effective, "sla_alerts")
		if slaAlerts["enabled"] != true || slaAlerts["threshold_hours"] != float64(24) {
			t.Fatalf("new v1.1 sla_alerts did not take effect: got %+v", slaAlerts)
		}

		// 4. 1-click reset (DELETE .../overlay) cleanly reverts to v1.1 defaults.
		status, body = doAuthedJSON(t, ctx, h.httpClient, http.MethodDelete,
			h.baseURL+"/api/v1/extensions/fitouts/acme-fitout/overlay", h.conformancePAT, nil)
		if status != http.StatusOK {
			t.Fatalf("DELETE overlay reset expected 200, got %d: %s", status, string(body))
		}
		var resetResp struct {
			Reset     bool `json:"reset"`
			Effective struct {
				Version       string         `json:"version"`
				OverlayActive bool           `json:"overlay_active"`
				Effective     map[string]any `json:"effective"`
			} `json:"effective"`
		}
		if err := json.Unmarshal(body, &resetResp); err != nil {
			t.Fatalf("decode reset response: %v (%s)", err, string(body))
		}
		if !resetResp.Reset || resetResp.Effective.OverlayActive || resetResp.Effective.Version != "v1.1" {
			t.Fatalf("unexpected reset response: %+v", resetResp)
		}
		resetTheme := nestedMap(t, resetResp.Effective.Effective, "theme")
		if resetTheme["accent"] != "#0066cc" {
			t.Fatalf("expected v1.1 default theme.accent=#0066cc after reset, got %v", resetTheme["accent"])
		}
		resetPrompts := nestedMap(t, resetResp.Effective.Effective, "prompts")
		if resetPrompts["greeting"] != "Welcome to Acme Operations v1.1 with SLA Insights" {
			t.Fatalf("expected v1.1 default greeting after reset, got %v", resetPrompts["greeting"])
		}
		if _, exists := resetResp.Effective.Effective["custom_tenant_flag"]; exists {
			t.Fatalf("expected custom_tenant_flag removed after reset")
		}
	})

	t.Run("WireV2_ExternalPlugin_SchemaIsolation_CRUD_And_LIFOUnwind", func(t *testing.T) {
		// 0. Provision kernel-enforced least-privilege LOGIN credentials for app_acme_fitout (cookie-gated high-risk endpoint).
		credStatus, credBody := doCookieJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/extensions/fitouts/acme-fitout/schema-credentials/rotate", h.baseURL, h.ownerCookie, nil)
		if credStatus != http.StatusOK {
			t.Fatalf("rotate schema credentials expected 200, got %d: %s", credStatus, string(credBody))
		}
		var credResp struct {
			Slug              string `json:"slug"`
			SchemaName        string `json:"schema_name"`
			RoleName          string `json:"role_name"`
			ScopedDatabaseURL string `json:"scoped_database_url"`
		}
		if err := json.Unmarshal(credBody, &credResp); err != nil {
			t.Fatalf("decode rotate schema credentials response: %v (%s)", err, string(credBody))
		}
		if credResp.ScopedDatabaseURL == "" || credResp.ScopedDatabaseURL == h.tempDSN {
			t.Fatalf("expected distinct non-empty scoped_database_url (must never reuse control-plane DSN)")
		}
		if !strings.Contains(credResp.ScopedDatabaseURL, "role_app_acme_fitout") {
			t.Fatalf("expected scoped_database_url to authenticate as role_app_acme_fitout")
		}

		var pluginOut, pluginErr lockedBuffer
		pluginProc := exec.CommandContext(ctx, extFitoutBin,
			"--slug", "acme-fitout",
			"--version", "1.1.0",
			"--schema", "app_acme_fitout",
			"--transport", "reverse_ws",
			"--endpoint", h.wsBaseURL+"/api/v1/ext/wire/ws",
			"--token", h.conformancePAT,
			"--database-url", credResp.ScopedDatabaseURL,
		)
		pluginProc.Stdout = &pluginOut
		pluginProc.Stderr = &pluginErr
		if err := pluginProc.Start(); err != nil {
			t.Fatalf("start compiled ext-fitout-acme: %v", err)
		}
		t.Cleanup(func() { stopProcessCleanly(pluginProc) })

		// 1. Poll plugin HTTP route until registered over ext/wire v2.
		pingURL := h.baseURL + "/api/v1/ext/routes/acme-fitout/ping"
		registered := false
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			status, body := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, pingURL, h.conformancePAT, nil)
			if status == http.StatusOK && strings.Contains(string(body), `"app_acme_fitout"`) {
				registered = true
				break
			}
			time.Sleep(150 * time.Millisecond)
		}
		if !registered {
			t.Fatalf("ext-fitout-acme did not mount /api/v1/ext/routes/acme-fitout/ping.\nSTDOUT:\n%s\nSTDERR:\n%s",
				pluginOut.String(), pluginErr.String())
		}

		// 2. Verify UI slot registration in /api/v1/extensions/ui-manifest.
		status, uiBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/extensions/ui-manifest", h.conformancePAT, nil)
		if status != http.StatusOK || !strings.Contains(string(uiBody), `"acme-fitout-panel"`) {
			t.Fatalf("expected acme-fitout-panel in ui-manifest, status=%d body=%s", status, string(uiBody))
		}

		// 3. Verify Tool registration in MCP tools/list.
		status, mcpListBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/mcp", h.conformancePAT,
			map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": map[string]any{}},
		)
		if status != http.StatusOK || !strings.Contains(string(mcpListBody), `"acme_fitout_summary"`) {
			t.Fatalf("expected acme_fitout_summary in MCP tools/list, status=%d body=%s", status, string(mcpListBody))
		}

		// 4. Verify isolated app_acme_fitout schema CRUD via plugin HTTP routes.
		status, createBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/ext/routes/acme-fitout/records", h.conformancePAT,
			map[string]any{"title": "Order #ACME-1001", "stage": "approved"},
		)
		if status != http.StatusCreated || !strings.Contains(string(createBody), `"Order #ACME-1001"`) {
			t.Fatalf("POST /records expected 201, got %d: %s", status, string(createBody))
		}
		status, listBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
			h.baseURL+"/api/v1/ext/routes/acme-fitout/records", h.conformancePAT, nil)
		if status != http.StatusOK || !strings.Contains(string(listBody), `"Order #ACME-1001"`) {
			t.Fatalf("GET /records expected 200 with created record, got %d: %s", status, string(listBody))
		}

		// Invoke registered tool via MCP tools/call and verify it reads the isolated schema record.
		status, callBody := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
			h.baseURL+"/api/v1/mcp", h.conformancePAT,
			map[string]any{
				"jsonrpc": "2.0",
				"id":      2,
				"method":  "tools/call",
				"params":  map[string]any{"name": "acme_fitout_summary", "arguments": map[string]any{}},
			},
		)
		if status != http.StatusOK || !strings.Contains(string(callBody), `schema=app_acme_fitout records=1`) {
			t.Fatalf("MCP tools/call acme_fitout_summary expected records=1, got %d: %s", status, string(callBody))
		}

		// 5. Verify kernel-enforced PostgreSQL least-privilege isolation directly via scoped_database_url:
		//    authenticates as role_app_acme_fitout, reads app_acme_fitout.acme_records without SET LOCAL ROLE,
		//    and CANNOT escape via RESET ROLE or query public.users / public.audit_logs.
		scopedPool, err := pgxpool.New(ctx, credResp.ScopedDatabaseURL)
		if err != nil {
			t.Fatalf("connect scoped PG17 DB: %v", err)
		}
		defer scopedPool.Close()

		var currentUser string
		if err := scopedPool.QueryRow(ctx, `SELECT current_user`).Scan(&currentUser); err != nil || currentUser != "role_app_acme_fitout" {
			t.Fatalf("expected scoped connection current_user=role_app_acme_fitout, got %q err=%v", currentUser, err)
		}
		var cnt int
		if err := scopedPool.QueryRow(ctx, `SELECT count(*) FROM acme_records`).Scan(&cnt); err != nil || cnt != 1 {
			t.Fatalf("role_app_acme_fitout expected 1 row in app_acme_fitout.acme_records, got cnt=%d err=%v", cnt, err)
		}

		conn, err := scopedPool.Acquire(ctx)
		if err != nil {
			t.Fatalf("acquire scoped conn: %v", err)
		}
		if _, err := conn.Exec(ctx, `RESET ROLE`); err != nil {
			conn.Release()
			t.Fatalf("RESET ROLE failed unexpectedly: %v", err)
		}
		var afterReset string
		if err := conn.QueryRow(ctx, `SELECT current_user`).Scan(&afterReset); err != nil || afterReset != "role_app_acme_fitout" {
			conn.Release()
			t.Fatalf("SECURITY VIOLATION: RESET ROLE escaped to %q (err=%v)", afterReset, err)
		}
		for _, coreTable := range []string{"public.users", "public.audit_logs"} {
			var dummy int
			if err := conn.QueryRow(ctx, `SELECT 1 FROM `+coreTable+` LIMIT 1`).Scan(&dummy); err == nil {
				conn.Release()
				t.Fatalf("SECURITY VIOLATION: role_app_acme_fitout was able to query core table %s after RESET ROLE", coreTable)
			}
		}
		conn.Release()

		// 6. Stop ext-fitout-acme and verify clean LIFO unwind (routes 404, UI slots & tools removed, host healthy).
		stopProcessCleanly(pluginProc)

		unwound := false
		unwindDeadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(unwindDeadline) {
			pingStatus, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, pingURL, h.conformancePAT, nil)
			uiStatus, uiAfter := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet,
				h.baseURL+"/api/v1/extensions/ui-manifest", h.conformancePAT, nil)
			mcpStatus, mcpAfter := doAuthedJSON(t, ctx, h.httpClient, http.MethodPost,
				h.baseURL+"/api/v1/mcp", h.conformancePAT,
				map[string]any{"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": map[string]any{}},
			)
			if pingStatus == http.StatusNotFound &&
				uiStatus == http.StatusOK && !strings.Contains(string(uiAfter), `"acme-fitout-panel"`) &&
				mcpStatus == http.StatusOK && !strings.Contains(string(mcpAfter), `"acme_fitout_summary"`) {
				unwound = true
				break
			}
			time.Sleep(150 * time.Millisecond)
		}
		if !unwound {
			t.Fatalf("ext-fitout-acme did not cleanly LIFO-unwind routes/slots/tools after disconnect")
		}

		// Host remains healthy after plugin disconnect.
		hzStatus, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/healthz", "", nil)
		rzStatus, _ := doAuthedJSON(t, ctx, h.httpClient, http.MethodGet, h.baseURL+"/api/v1/readyz", "", nil)
		if hzStatus != http.StatusOK || rzStatus != http.StatusOK {
			t.Fatalf("host unhealthy after plugin disconnect: healthz=%d readyz=%d", hzStatus, rzStatus)
		}
	})

	t.Run("Conformance_CoreHost_And_AcmeFitoutStarter_Gold", func(t *testing.T) {
		type confReport struct {
			Passed        bool   `json:"passed"`
			Certification string `json:"certification"`
		}

		code, stdout, stderr, err := runBinary(ctx, h.conformanceBin, []string{
			"host", "--url", h.baseURL, "--token", h.conformancePAT, "--profile", "core", "--json",
		}, os.Environ(), nil)
		if err != nil || code != 0 {
			t.Fatalf("fdbase-conformance host --profile core failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		var hostRep confReport
		if uErr := json.Unmarshal([]byte(stdout), &hostRep); uErr != nil || !hostRep.Passed {
			t.Fatalf("expected core host conformance pass, got %+v err=%v", hostRep, uErr)
		}

		code, stdout, stderr, err = runBinary(ctx, h.conformanceBin, []string{
			"fitout", fitoutPackDir, "--json",
		}, os.Environ(), nil)
		if err != nil || code != 0 {
			t.Fatalf("fdbase-conformance fitout fitout-starter-acme failed: code=%d err=%v stdout=%s stderr=%s", code, err, stdout, stderr)
		}
		var fitRep confReport
		if uErr := json.Unmarshal([]byte(stdout), &fitRep); uErr != nil || !fitRep.Passed || fitRep.Certification != "Gold" {
			t.Fatalf("expected Gold certification for fitout-starter-acme, got %+v err=%v", fitRep, uErr)
		}
	})
}
