package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestCLIRunDispatchAndFlags(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name     string
		args     []string
		wantCode int
		wantOut  string
		wantErr  string
	}{
		{"empty_args", nil, exitFail, "", "Usage:"},
		{"help_flag", []string{"--help"}, exitPass, "Usage:", ""},
		{"version_flag", []string{"--version"}, exitPass, "fdbase-conformance", ""},
		{"help_cmd", []string{"help"}, exitPass, "Usage:", ""},
		{"version_cmd", []string{"version"}, exitPass, "fdbase-conformance", ""},
		{"unknown_global_flag", []string{"--bogus"}, exitFail, "", "unknown global flag"},
		{"unknown_subcmd", []string{"wat"}, exitFail, "", "unknown subcommand"},
		{"host_help", []string{"host", "--help"}, exitPass, "", ""},
		{"host_bad_flag", []string{"host", "--nope"}, exitFail, "", ""},
		{"host_missing_url", []string{"host"}, exitFail, "", "--url is required"},
		{"host_bad_scheme", []string{"host", "--url", "ftp://example.com"}, exitFail, "", "scheme must be http or https"},
		{"host_missing_host", []string{"host", "--url", "http://"}, exitFail, "", "host is required"},
		{"host_bad_profile", []string{"host", "--url", "http://127.0.0.1:8080", "--profile", "mars"}, exitFail, "", "invalid --profile"},
		{"manifest_help", []string{"manifest", "--help"}, exitPass, "", ""},
		{"manifest_bad_flag", []string{"manifest", "--nope"}, exitFail, "", ""},
		{"manifest_missing_arg", []string{"manifest"}, exitFail, "", "requires exactly one path"},
		{"manifest_missing_file", []string{"--json", "manifest", "/nonexistent/ext.json"}, exitFail, `"passed": false`, ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var out, errBuf bytes.Buffer
			code := run(ctx, tc.args, cliEnv{stdout: &out, stderr: &errBuf})
			if code != tc.wantCode {
				t.Fatalf("run(%v) = %d, want %d (out=%q err=%q)", tc.args, code, tc.wantCode, out.String(), errBuf.String())
			}
			if tc.wantOut != "" && !strings.Contains(out.String(), tc.wantOut) {
				t.Fatalf("stdout missing %q: %q", tc.wantOut, out.String())
			}
			if tc.wantErr != "" && !strings.Contains(errBuf.String(), tc.wantErr) {
				t.Fatalf("stderr missing %q: %q", tc.wantErr, errBuf.String())
			}
		})
	}

	// reorderFlagsFirst with "--" terminator.
	reordered := reorderFlagsFirst([]string{"pos1", "--json", "--", "--not-a-flag"}, nil)
	if len(reordered) != 3 || reordered[0] != "--json" || reordered[1] != "pos1" || reordered[2] != "--not-a-flag" {
		t.Fatalf("unexpected reorderFlagsFirst: %v", reordered)
	}

	// Manifest command table output on a valid temp file.
	tmpManifest := filepath.Join(t.TempDir(), "ext.json")
	_ = os.WriteFile(tmpManifest, []byte(`{
		"schemaVersion":"fdbase.ext/v2",
		"id":"com.test.ext",
		"slug":"test-ext",
		"version":"1.0.0",
		"name":{"en":"Test Ext","zh-CN":"测试扩展"},
		"description":{"en":"Test","zh-CN":"测试"},
		"license":"Apache-2.0",
		"runtime":{"tier":"declarative"},
		"provides":["tool:skill_md"]
	}`), 0o644)
	var out, errBuf bytes.Buffer
	if code := run(ctx, []string{"manifest", tmpManifest}, cliEnv{stdout: &out, stderr: &errBuf}); code != exitPass {
		t.Fatalf("expected valid manifest pass, got code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}
}

func TestManifestChecksComprehensiveFailuresAndWarnings(t *testing.T) {
	// 1. checkManifestV2Slots: empty slots, unknown slot, duplicate IDs, unsafe entries.
	if res := checkManifestV2Slots(&extsdk.ManifestV2{}); res.Status != StatusFail {
		t.Fatalf("expected fail on empty provides/uiSlots")
	}

	dupCases := []struct {
		name string
		m    extsdk.ManifestV2
	}{
		{"unknown_slot", extsdk.ManifestV2{UISlots: []extsdk.UISlotContribution{{ID: "u1", Slot: "non.standard"}}}},
		{"dup_ui_slot", extsdk.ManifestV2{UISlots: []extsdk.UISlotContribution{{ID: "s1", Slot: extsdk.UISlotNavWorkspace}, {ID: "s1", Slot: extsdk.UISlotNavOperations}}}},
		{"unsafe_traversal", extsdk.ManifestV2{UISlots: []extsdk.UISlotContribution{{ID: "b1", Slot: extsdk.UISlotSpaceRightPanel, Entry: "../evil.js"}}}},
		{"unsafe_js", extsdk.ManifestV2{UISlots: []extsdk.UISlotContribution{{ID: "p1", Slot: extsdk.UISlotSpaceRightPanel, Entry: "javascript:alert(1)"}}}},
		{"unsafe_data", extsdk.ManifestV2{UISlots: []extsdk.UISlotContribution{{ID: "v1", Slot: extsdk.UISlotViewRoute, Entry: "data:text/html,hi"}}}},
		{"unsafe_backslash", extsdk.ManifestV2{UISlots: []extsdk.UISlotContribution{{ID: "w1", Slot: extsdk.UISlotResourceDrawer, Entry: `a\b`}}}},
	}
	for _, tc := range dupCases {
		if res := checkManifestV2Slots(&tc.m); res.Status != StatusFail {
			t.Fatalf("%s: expected StatusFail, got %+v", tc.name, res)
		}
	}

	// 2. checkManifestURIPatterns: bad panel pattern, bad action target, valid patterns.
	if res := checkManifestURIPatterns(&extsdk.ManifestV2{
		UISlots: []extsdk.UISlotContribution{{ID: "p1", Slot: extsdk.UISlotSpaceRightPanel, URIPattern: "http://not-fdb"}},
	}); res.Status != StatusFail {
		t.Fatalf("expected bad panel URIPattern to fail")
	}
	if res := checkManifestURIPatterns(&extsdk.ManifestV2{
		UISlots: []extsdk.UISlotContribution{{ID: "a1", Slot: extsdk.UISlotSpaceFileAction, URIPattern: "fdb://../escape"}},
	}); res.Status != StatusFail {
		t.Fatalf("expected bad action uriPattern to fail")
	}
	if res := checkManifestURIPatterns(&extsdk.ManifestV2{
		UISlots: []extsdk.UISlotContribution{
			{ID: "p1", Slot: extsdk.UISlotSpaceRightPanel, URIPattern: "fdb://*/vfs/file/*"},
			{ID: "a1", Slot: extsdk.UISlotSpaceFileAction, URIPattern: "fdb://*/vfs/file/*"},
		},
	}); res.Status != StatusPass {
		t.Fatalf("expected valid URI patterns to pass, got %+v", res)
	}

	// 3. checkManifestLicenseBoundary: empty license, GPL in_process, bad app_schema name.
	if res := checkManifestLicenseBoundary(&extsdk.ManifestV2{}); res.Status != StatusFail {
		t.Fatalf("empty license must fail")
	}
	if res := checkManifestLicenseBoundary(&extsdk.ManifestV2{License: "GPL-3.0", Runtime: extsdk.RuntimeSpec{Tier: extsdk.TierInProcess}}); res.Status != StatusFail {
		t.Fatalf("non-permissive license on in_process must fail")
	}
	if res := checkManifestLicenseBoundary(&extsdk.ManifestV2{
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{Tier: extsdk.TierSidecar},
		Storage: &extsdk.StorageSpec{PGIsolation: extsdk.IsolationAppSchema, SchemaName: "public"},
	}); res.Status != StatusFail {
		t.Fatalf("app_schema without app_ prefix must fail")
	}

	// 4. checkManifestChannelTokenLimit: reverse_ws channel pass.
	if res := checkManifestChannelTokenLimit(&extsdk.ManifestV2{
		Runtime:  extsdk.RuntimeSpec{Transport: extsdk.TransportReverseWS},
		Provides: []string{"channel:tg"},
	}); res.Status != StatusPass {
		t.Fatalf("expected pass for reverse_ws channel, got %+v", res)
	}

	// 5. checkGoldOperationalReadiness: missing perms, missing healthcheck, reverse_ws endpoint variants.
	for _, ep := range []string{"", "ws://host/api/v1/channels/plugins/ch1/ws", "ws://host/wrong/path"} {
		res := checkGoldOperationalReadiness(&extsdk.ManifestV2{
			Slug:     "ch1",
			Runtime:  extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS, Endpoint: ep},
			Provides: []string{"channel:ch1"},
		})
		if res.Status != StatusWarn {
			t.Fatalf("endpoint %q: expected StatusWarn, got %+v", ep, res)
		}
	}

	// 6. checkGoldConfigSchemaSecrets: missing properties, unannotated secret, non-map prop, properly annotated secret.
	if res := checkGoldConfigSchemaSecrets(&extsdk.ManifestV2{ConfigSchema: map[string]any{"type": "object"}}); res.Status != StatusWarn {
		t.Fatalf("expected StatusWarn when properties missing")
	}
	if res := checkGoldConfigSchemaSecrets(&extsdk.ManifestV2{ConfigSchema: map[string]any{
		"properties": map[string]any{
			"api_token":   "not-a-map",
			"client_key":  map[string]any{"type": "string"},
			"public_name": map[string]any{"type": "string"},
		},
	}}); res.Status != StatusFail || !strings.Contains(res.Detail, "api_token") {
		t.Fatalf("expected StatusFail for unannotated secret fields, got %+v", res)
	}
	if res := checkGoldConfigSchemaSecrets(&extsdk.ManifestV2{ConfigSchema: map[string]any{
		"properties": map[string]any{
			"api_token": map[string]any{"type": "string", "x-secret": true},
		},
	}}); res.Status != StatusPass {
		t.Fatalf("expected StatusPass when secret annotated with x-secret:true, got %+v", res)
	}
}

func TestHostChecksFailureAndEdgePaths(t *testing.T) {
	ctx := context.Background()
	makeRunner := func(h http.HandlerFunc) (*hostRunner, *httptest.Server) {
		srv := httptest.NewServer(h)
		return &hostRunner{
			cfg:    hostConfig{BaseURL: srv.URL, Profile: HostProfileFlagship, Timeout: 2 * time.Second},
			client: srv.Client(),
		}, srv
	}

	// checkHealthz failures: 500, empty body, status=down.
	for _, tc := range []struct {
		code int
		body string
	}{
		{500, "err"},
		{200, "   "},
		{200, `{"status":"down"}`},
	} {
		r, srv := makeRunner(func(w http.ResponseWriter, req *http.Request) {
			w.WriteHeader(tc.code)
			_, _ = w.Write([]byte(tc.body))
		})
		if res := r.checkHealthz(ctx); res.Status != StatusFail {
			t.Fatalf("checkHealthz(%d, %q) expected fail, got %+v", tc.code, tc.body, res)
		}
		srv.Close()
	}

	// checkReadyz failures: 503, empty, ready=false, status=down.
	for _, tc := range []struct {
		code int
		body string
	}{
		{503, "down"},
		{200, ""},
		{200, `{"ready":false,"migrating":true}`},
		{200, `{"status":"down"}`},
	} {
		r, srv := makeRunner(func(w http.ResponseWriter, req *http.Request) {
			w.WriteHeader(tc.code)
			_, _ = w.Write([]byte(tc.body))
		})
		if res := r.checkReadyz(ctx); res.Status != StatusFail {
			t.Fatalf("checkReadyz(%d, %q) expected fail, got %+v", tc.code, tc.body, res)
		}
		srv.Close()
	}

	// checkMetrics failures: 500, wrong content-type, empty samples, bad lines.
	for _, tc := range []struct {
		code int
		ct   string
		body string
	}{
		{500, "text/plain", ""},
		{200, "text/html", "<html></html>"},
		{200, "text/plain", "# HELP x y\n"},
		{200, "text/plain", "# TYPE x counter\nx 1\n123bad line not-a-float\n"},
	} {
		r, srv := makeRunner(func(w http.ResponseWriter, req *http.Request) {
			w.Header().Set("Content-Type", tc.ct)
			w.WriteHeader(tc.code)
			_, _ = w.Write([]byte(tc.body))
		})
		if res := r.checkMetrics(ctx); res.Status != StatusFail {
			t.Fatalf("checkMetrics(%d, %q) expected fail, got %+v", tc.code, tc.ct, res)
		}
		srv.Close()
	}

	// checkOpenAPI failures: 404, bad JSON, wrong version, missing required path.
	for _, tc := range []struct {
		code int
		body string
	}{
		{404, ""},
		{200, "{bad"},
		{200, `{"openapi":"2.0","paths":{}}`},
		{200, `{"openapi":"3.1.0","info":{"title":"T","version":"1"},"paths":{"/api/v1/brand":{}}}`},
	} {
		r, srv := makeRunner(func(w http.ResponseWriter, req *http.Request) {
			w.WriteHeader(tc.code)
			_, _ = w.Write([]byte(tc.body))
		})
		if res := r.checkOpenAPI(ctx); res.Status != StatusFail {
			t.Fatalf("checkOpenAPI(%d, %q) expected fail, got %+v", tc.code, tc.body, res)
		}
		srv.Close()
	}

	// checkBrandConfig failures across every validation branch.
	brandBodies := []string{
		"{bad",
		`{}`,
		`{"brandName":"X"}`,
		`{"brandName":"X","defaultLocale":"en"}`,
		`{"brandName":"X","defaultLocale":"en","tagline":"T","locales":{"en":{"brandName":"X","tagline":"T"}}}`,
		`{"brandName":"X","defaultLocale":"en","tagline":"T","locales":{"en":{"brandName":"","tagline":"T"},"zh-CN":{"brandName":"X","tagline":"T"}}}`,
		`{"brandName":"X","defaultLocale":"en","tagline":"T","locales":{"en":{"brandName":"X","tagline":"T"},"fr":{"brandName":"X","tagline":"T"}}}`,
		`{"brandName":"X","defaultLocale":"en","tagline":"T","locales":{"en":{"brandName":"X","tagline":"T"},"zh-CN":{"brandName":"X","tagline":"T"}}}`,
		`{"brandName":"X","defaultLocale":"en","tagline":"T","locales":{"en":{"brandName":"X","tagline":"T"},"zh-CN":{"brandName":"X","tagline":"T"}},"designSystem":{"name":"Tone"}}`,
	}
	for i, body := range brandBodies {
		r, srv := makeRunner(func(w http.ResponseWriter, req *http.Request) {
			_, _ = w.Write([]byte(body))
		})
		if res := r.checkBrandConfig(ctx); res.Status != StatusFail {
			t.Fatalf("brand case %d expected fail, got %+v", i, res)
		}
		srv.Close()
	}

	// checkZeroFOUC failures: 500, non-HTML, placeholder still present, missing brandWindowVar.
	for _, tc := range []struct {
		code int
		ct   string
		body string
	}{
		{500, "text/html", ""},
		{200, "application/json", "{}"},
		{200, "text/html", "<html>" + brandPlaceholder + "</html>"},
		{200, "text/html", "<html>no brand script</html>"},
	} {
		r, srv := makeRunner(func(w http.ResponseWriter, req *http.Request) {
			w.Header().Set("Content-Type", tc.ct)
			w.WriteHeader(tc.code)
			_, _ = w.Write([]byte(tc.body))
		})
		if res := r.checkZeroFOUC(ctx); res.Status != StatusFail {
			t.Fatalf("checkZeroFOUC(%d, %q) expected fail, got %+v", tc.code, tc.ct, res)
		}
		srv.Close()
	}

	// checkSetupStatus failures.
	for _, body := range []string{
		"{bad",
		`{}`,
		`{"initialized":true}`,
		`{"initialized":true,"mode":"single","base_currency":"USD","default_locale":"en","default_timezone":"UTC"}`,
	} {
		r, srv := makeRunner(func(w http.ResponseWriter, req *http.Request) {
			_, _ = w.Write([]byte(body))
		})
		if res := r.checkSetupStatus(ctx); res.Status != StatusFail {
			t.Fatalf("checkSetupStatus(%q) expected fail, got %+v", body, res)
		}
		srv.Close()
	}

	// checkAuthBoundary: auth_enabled=false pass, unauth=200 fail, auth with cookie pass & fail.
	rNoAuth, srvNoAuth := makeRunner(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/api/v1/system/info" {
			_, _ = w.Write([]byte(`{"auth_enabled":false}`))
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	if res := rNoAuth.checkAuthBoundary(ctx, newReport("host", "s", "t")); res.Status != StatusPass {
		t.Fatalf("auth_enabled=false should pass, got %+v", res)
	}
	srvNoAuth.Close()

	rLeak, srvLeak := makeRunner(func(w http.ResponseWriter, req *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	if res := rLeak.checkAuthBoundary(ctx, newReport("host", "s", "t")); res.Status != StatusFail {
		t.Fatalf("unauthenticated 200 on /api/v1/auth/me must fail")
	}
	srvLeak.Close()

	rCookie, srvCookie := makeRunner(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/api/v1/auth/me" {
			if strings.Contains(req.Header.Get("Cookie"), "fdbase_session=rawtok") {
				w.WriteHeader(http.StatusOK)
				return
			}
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	})
	rCookie.cfg.Cookie = "rawtok"
	if res := rCookie.checkAuthBoundary(ctx, newReport("host", "s", "t")); res.Status != StatusPass {
		t.Fatalf("cookie auth boundary expected pass, got %+v", res)
	}
	rCookie.cfg.Cookie = "wrongtok"
	if res := rCookie.checkAuthBoundary(ctx, newReport("host", "s", "t")); res.Status != StatusFail {
		t.Fatalf("wrong cookie auth boundary expected fail, got %+v", res)
	}
	srvCookie.Close()

	// checkExtensionsRegistry & extractExtensionItems & decodeExtensionEntry edge cases.
	validExt := `{"schemaVersion":"fdbase.ext/v2","id":"com.test.a","slug":"ext-a","version":"1.0.0","name":{"en":"A"},"license":"Apache-2.0","runtime":{"tier":"declarative"},"provides":["tool:skill_md"]}`
	extCases := []struct {
		name     string
		body     string
		minExt   int
		wantPass bool
	}{
		{"bare_array_pass", `[` + validExt + `]`, 1, true},
		{"extensions_key_pass", `{"extensions":[` + validExt + `]}`, 1, true},
		{"min_extensions_fail", `[]`, 2, false},
		{"empty_body_fail", ``, 0, false},
		{"bad_object_fail", `{"other":1}`, 0, false},
		{"slug_mismatch_fail", `{"items":[{"slug":"wrong","manifest":` + validExt + `}]}`, 0, false},
		{"id_mismatch_fail", `{"items":[{"id":"wrong","manifest":` + validExt + `}]}`, 0, false},
		{"ver_mismatch_fail", `{"items":[{"version":"9.9.9","manifest":` + validExt + `}]}`, 0, false},
		{"unhealthy_fail", `{"items":[{"health":{"state":"degraded","healthy":false,"message":"oom"},"manifest":` + validExt + `}]}`, 0, false},
		{"dup_slug_fail", `[` + validExt + `,` + validExt + `]`, 0, false},
		{"missing_manifest_fail", `[{"foo":"bar"}]`, 0, false},
	}
	for _, tc := range extCases {
		r, srv := makeRunner(func(w http.ResponseWriter, req *http.Request) {
			_, _ = w.Write([]byte(tc.body))
		})
		r.cfg.MinExtensions = tc.minExt
		res := r.checkExtensionsRegistry(ctx, newReport("host", "s", "t"))
		if (res.Status == StatusPass) != tc.wantPass {
			t.Fatalf("ext case %s: pass=%v want %v (detail=%s)", tc.name, res.Status == StatusPass, tc.wantPass, res.Detail)
		}
		srv.Close()
	}

	// checkUIManifest failures: missing ETag, non-304 on If-None-Match.
	rNoETag, srvNoETag := makeRunner(func(w http.ResponseWriter, req *http.Request) {
		_, _ = w.Write([]byte(`{"profile":"core"}`))
	})
	if res := rNoETag.checkUIManifest(ctx, newReport("host", "s", "t")); res.Status != StatusFail {
		t.Fatalf("missing ETag must fail")
	}
	srvNoETag.Close()

	rNo304, srvNo304 := makeRunner(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("ETag", `"e1"`)
		_, _ = w.Write([]byte(`{"profile":"core","etag":"e1"}`))
	})
	rNo304.cfg.Token = "tok1"
	rNo304.cfg.Cookie = "ck1"
	if res := rNo304.checkUIManifest(ctx, newReport("host", "s", "t")); res.Status != StatusFail {
		t.Fatalf("non-304 on matching If-None-Match must fail")
	}
	srvNo304.Close()

	// validateReverseWSRPCFrame error cases.
	if _, err := validateReverseWSRPCFrame([]byte(`{bad`)); err == nil {
		t.Fatalf("expected error on malformed JSON-RPC frame")
	}
	if _, err := validateReverseWSRPCFrame([]byte(`{"jsonrpc":"1.0","method":"x"}`)); err == nil {
		t.Fatalf("expected error on wrong jsonrpc version")
	}
	if _, err := validateReverseWSRPCFrame([]byte(`{"jsonrpc":"2.0"}`)); err == nil {
		t.Fatalf("expected error on missing method")
	}
	if _, err := validateReverseWSRPCFrame([]byte(`{"jsonrpc":"2.0","method":"x"}`)); err != nil {
		t.Fatalf("valid JSON-RPC notification frame failed: %v", err)
	}
}
