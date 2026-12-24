package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
)

type handlerRoundTripper struct {
	handler http.Handler
}

func (rt handlerRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	rec := httptest.NewRecorder()
	rt.handler.ServeHTTP(rec, req)
	resp := rec.Result()
	resp.Request = req
	return resp, nil
}

func newFitoutTestEnv(t *testing.T, handler http.Handler, token string) (cliEnv, *bytes.Buffer, *bytes.Buffer) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	baseURL := "http://127.0.0.1:8080"
	var client *http.Client
	if handler != nil {
		client = &http.Client{Transport: handlerRoundTripper{handler: handler}}
	}
	envMap := map[string]string{
		"FDBASE_GATEWAY_URL": baseURL,
		"FDBASE_API_TOKEN":   token,
	}
	env := cliEnv{
		getenv:     func(k string) string { return envMap[k] },
		stdin:      strings.NewReader(""),
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: client,
		tmpDir:     t.TempDir(),
	}
	return env, &stdout, &stderr
}

func TestFitoutHelpAndInvalidArgs(t *testing.T) {
	cases := []struct {
		name     string
		args     []string
		wantCode int
	}{
		{"no_args", []string{"fitout"}, ExitBadArgs},
		{"help_word", []string{"fitout", "help"}, ExitOK},
		{"help_flag", []string{"fitout", "--help"}, ExitOK},
		{"unknown_sub", []string{"fitout", "bogus"}, ExitBadArgs},
		{"init_help", []string{"fitout", "init", "--help"}, ExitOK},
		{"init_no_slug", []string{"fitout", "init"}, ExitBadArgs},
		{"init_bad_slug", []string{"fitout", "init", "BAD_SLUG!"}, ExitBadArgs},
		{"keygen_help", []string{"fitout", "keygen", "--help"}, ExitOK},
		{"pack_help", []string{"fitout", "pack", "--help"}, ExitOK},
		{"pack_no_args", []string{"fitout", "pack"}, ExitBadArgs},
		{"verify_help", []string{"fitout", "verify", "--help"}, ExitOK},
		{"verify_no_args", []string{"fitout", "verify"}, ExitBadArgs},
		{"list_help", []string{"fitout", "list", "--help"}, ExitOK},
		{"plan_help", []string{"fitout", "plan", "--help"}, ExitOK},
		{"plan_no_args", []string{"fitout", "plan"}, ExitBadArgs},
		{"install_help", []string{"fitout", "install", "--help"}, ExitOK},
		{"install_no_args", []string{"fitout", "install"}, ExitBadArgs},
		{"releases_help", []string{"fitout", "releases", "--help"}, ExitOK},
		{"releases_no_slug", []string{"fitout", "releases"}, ExitBadArgs},
		{"releases_bad_slug", []string{"fitout", "releases", "INVALID!"}, ExitBadArgs},
		{"rollback_help", []string{"fitout", "rollback", "--help"}, ExitOK},
		{"rollback_no_slug", []string{"fitout", "rollback"}, ExitBadArgs},
		{"rollback_neg_rev", []string{"fitout", "rollback", "acme-ops", "--revision", "-1"}, ExitBadArgs},
		{"rollback_bad_slug", []string{"fitout", "rollback", "INVALID!"}, ExitBadArgs},
		{"uninstall_help", []string{"fitout", "uninstall", "--help"}, ExitOK},
		{"uninstall_no_slug", []string{"fitout", "uninstall"}, ExitBadArgs},
		{"uninstall_bad_slug", []string{"fitout", "uninstall", "INVALID!"}, ExitBadArgs},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env, _, _ := newFitoutTestEnv(t, nil, "")
			code := run(context.Background(), tc.args, env)
			if code != tc.wantCode {
				t.Fatalf("args=%v: got exit=%d want=%d", tc.args, code, tc.wantCode)
			}
		})
	}
}

func TestFitoutOfflineRoundTripInitKeygenPackVerify(t *testing.T) {
	workDir := t.TempDir()
	bundleDir := filepath.Join(workDir, "my-ops")
	privPath := filepath.Join(workDir, "keys", "signing.key")
	pubPath := filepath.Join(workDir, "keys", "signing.pub")
	signedPkg := filepath.Join(workDir, "dist", "my-ops-signed.fdbpkg")
	signedPkg2 := filepath.Join(workDir, "dist", "my-ops-signed-2.fdbpkg")
	unsignedPkg := filepath.Join(workDir, "dist", "my-ops-unsigned.fdbpkg")

	// 1. init with --with-sidecar and --json
	env, out, errBuf := newFitoutTestEnv(t, nil, "")
	code := run(context.Background(), []string{
		"fitout", "init", "my-ops",
		"--dir", bundleDir,
		"--display-name", "My Operations",
		"--with-sidecar",
		"--json",
	}, env)
	if code != ExitOK {
		t.Fatalf("fitout init failed: code=%d stderr=%s", code, errBuf.String())
	}
	var initRes fitoutInitResult
	if err := json.Unmarshal(out.Bytes(), &initRes); err != nil {
		t.Fatalf("decode init json: %v (raw=%s)", err, out.String())
	}
	if initRes.Slug != "my-ops" || initRes.SchemaName != "app_my_ops" || !initRes.WithSidecar {
		t.Fatalf("unexpected init result: %+v", initRes)
	}
	for _, expected := range []string{
		"fdbase-extension.json",
		"fitout.json",
		"defaults.json",
		"README.md",
		"skills/starter/SKILL.md",
		"tables/starter.json",
		"workflows/starter.json",
		"views/overview.tone.json",
		"sidecar/sidecar-manifest.json",
		"sidecar/README.md",
	} {
		if _, err := os.Stat(filepath.Join(bundleDir, filepath.FromSlash(expected))); err != nil {
			t.Fatalf("expected scaffolded file %s: %v", expected, err)
		}
	}

	// Refusing to overwrite non-empty dir
	env, _, errBuf = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "init", "my-ops", "--dir", bundleDir}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs when overwriting non-empty dir, got %d (stderr=%s)", code, errBuf.String())
	}

	// Human-readable init into a fresh dir
	humanDir := filepath.Join(workDir, "human-ops")
	env, out, errBuf = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "init", "human-ops", "--dir", humanDir}, env); code != ExitOK {
		t.Fatalf("human init failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "Initialized Fit-Out bundle") {
		t.Fatalf("expected human init summary, got: %s", out.String())
	}

	// 2. keygen to files with permissions check
	env, out, errBuf = newFitoutTestEnv(t, nil, "")
	code = run(context.Background(), []string{
		"fitout", "keygen",
		"--out-priv", privPath,
		"--out-pub", pubPath,
		"--json",
	}, env)
	if code != ExitOK {
		t.Fatalf("keygen failed: code=%d stderr=%s", code, errBuf.String())
	}
	var kgRes fitoutKeygenResult
	if err := json.Unmarshal(out.Bytes(), &kgRes); err != nil {
		t.Fatalf("decode keygen json: %v", err)
	}
	if kgRes.KeyID == "" || kgRes.PublicKeyB64 == "" || kgRes.PrivateKeyPath != privPath || kgRes.PublicKeyPath != pubPath {
		t.Fatalf("unexpected keygen result: %+v", kgRes)
	}
	if runtime.GOOS != "windows" {
		if fi, err := os.Stat(privPath); err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("expected private key mode 0600, got err=%v mode=%04o", err, fi.Mode().Perm())
		}
		if fi, err := os.Stat(pubPath); err != nil || fi.Mode().Perm() != 0o644 {
			t.Fatalf("expected public key mode 0644, got err=%v mode=%04o", err, fi.Mode().Perm())
		}
	}

	// keygen stdout-only (no files) human mode
	env, out, errBuf = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "keygen", "--key-id", "custom-kid"}, env); code != ExitOK {
		t.Fatalf("keygen stdout failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "custom-kid") || !strings.Contains(out.String(), "Priv Key:") {
		t.Fatalf("unexpected human keygen output: %s", out.String())
	}

	// 3. pack signed (deterministic across two runs)
	env, out, errBuf = newFitoutTestEnv(t, nil, "")
	code = run(context.Background(), []string{
		"fitout", "pack", bundleDir,
		"--out", signedPkg,
		"--sign-key", privPath,
		"--json",
	}, env)
	if code != ExitOK {
		t.Fatalf("pack signed failed: code=%d stderr=%s", code, errBuf.String())
	}
	var packRes1 fitoutPackOutput
	if err := json.Unmarshal(out.Bytes(), &packRes1); err != nil {
		t.Fatalf("decode pack json: %v", err)
	}
	if !packRes1.Signed || packRes1.KeyID != kgRes.KeyID || packRes1.FileCount < 8 || packRes1.SHA256 == "" {
		t.Fatalf("unexpected pack result: %+v", packRes1)
	}

	env, out, errBuf = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", bundleDir, "--out", signedPkg2, "--sign-key", privPath, "--json"}, env); code != ExitOK {
		t.Fatalf("pack signed #2 failed: code=%d stderr=%s", code, errBuf.String())
	}
	var packRes2 fitoutPackOutput
	_ = json.Unmarshal(out.Bytes(), &packRes2)
	if packRes1.SHA256 != packRes2.SHA256 {
		t.Fatalf("expected deterministic pack SHA-256: %s != %s", packRes1.SHA256, packRes2.SHA256)
	}

	// pack unsigned human mode
	env, out, errBuf = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", bundleDir, "-o", unsignedPkg}, env); code != ExitOK {
		t.Fatalf("pack unsigned failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "unsigned") {
		t.Fatalf("expected unsigned pack summary, got: %s", out.String())
	}

	// 4. verify signed archive with pubkey file + --require-signature
	env, out, errBuf = newFitoutTestEnv(t, nil, "")
	code = run(context.Background(), []string{
		"fitout", "verify", signedPkg,
		"--pubkey", pubPath,
		"--require-signature",
		"--json",
	}, env)
	if code != ExitOK {
		t.Fatalf("verify signed (file pubkey) failed: code=%d stderr=%s", code, errBuf.String())
	}
	var verRes fitoutVerifyOutput
	if err := json.Unmarshal(out.Bytes(), &verRes); err != nil {
		t.Fatalf("decode verify json: %v", err)
	}
	if !verRes.Valid || !verRes.SignatureVerified || verRes.Slug != "my-ops" || verRes.SignatureKeyID != kgRes.KeyID {
		t.Fatalf("unexpected verify result: %+v", verRes)
	}

	// verify signed archive with raw base64 pubkey (human output)
	env, out, errBuf = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "verify", signedPkg, "--pubkey", kgRes.PublicKeyB64, "--require-signature"}, env); code != ExitOK {
		t.Fatalf("verify signed (b64 pubkey) failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "VERIFIED") {
		t.Fatalf("expected VERIFIED in human verify output, got: %s", out.String())
	}

	// verify unsigned archive without --require-signature succeeds
	env, out, errBuf = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "verify", unsignedPkg}, env); code != ExitOK {
		t.Fatalf("verify unsigned failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "unsigned") {
		t.Fatalf("expected unsigned in output, got: %s", out.String())
	}

	// Adversarial negative cases:
	// a) unsigned archive WITH --require-signature MUST fail
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "verify", unsignedPkg, "--pubkey", pubPath, "--require-signature"}, env); code == ExitOK {
		t.Fatal("expected verify to fail on unsigned archive with --require-signature")
	}

	// b) signed archive with WRONG pubkey MUST fail
	otherKP, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "verify", signedPkg, "--pubkey", otherKP.PublicKeyB64, "--require-signature"}, env); code == ExitOK {
		t.Fatal("expected verify to fail with wrong pubkey")
	}

	// c) tampered archive bytes MUST fail
	tamperedPkg := filepath.Join(workDir, "tampered.fdbpkg")
	origBytes, err := os.ReadFile(signedPkg)
	if err != nil {
		t.Fatal(err)
	}
	origBytes[len(origBytes)/2] ^= 0xff
	_ = os.WriteFile(tamperedPkg, origBytes, 0o644)
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "verify", tamperedPkg}, env); code == ExitOK {
		t.Fatal("expected verify to fail on tampered archive")
	}

	// d) invalid --pubkey & missing file
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "verify", signedPkg, "--pubkey", "not-valid-base64!!!"}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs for invalid pubkey, got %d", code)
	}
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "verify", filepath.Join(workDir, "missing.fdbpkg")}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs for missing archive, got %d", code)
	}
}

func TestFitoutOnlineLifecycleCommands(t *testing.T) {
	// Prepare a real packed archive for plan/install tests
	workDir := t.TempDir()
	bundleDir := filepath.Join(workDir, "acme-ops")
	pkgPath := filepath.Join(workDir, "acme-ops.fdbpkg")
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	privPath := filepath.Join(workDir, "priv.key")
	_ = os.WriteFile(privPath, []byte(kp.PrivateKeyB64+"\n"), 0o600)

	env, _, errBuf := newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "init", "acme-ops", "--dir", bundleDir}, env); code != ExitOK {
		t.Fatalf("init failed: %s", errBuf.String())
	}
	env, _, errBuf = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", bundleDir, "--out", pkgPath, "--sign-key", privPath}, env); code != ExitOK {
		t.Fatalf("pack failed: %s", errBuf.String())
	}

	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	var lastImportBody map[string]any
	var lastRollbackBody map[string]any
	var lastRollbackSpace string
	var lastUninstallPurge string

	srv := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok_admin" {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"forbidden"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/extensions/fitouts":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []overlay.FitoutBundle{
					{
						Slug:        "acme-ops",
						Version:     "0.1.0",
						DisplayName: "Acme Ops Fit-Out",
						SchemaName:  "app_acme_ops",
						UpdatedAt:   now,
					},
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/extensions/fitouts/import":
			lastImportBody = nil
			_ = json.NewDecoder(r.Body).Decode(&lastImportBody)
			dryRun, _ := lastImportBody["dry_run"].(bool)
			resp := map[string]any{
				"dry_run":            dryRun,
				"sha256":             "deadbeef1234",
				"signature_verified": true,
				"signature_key_id":   kp.KeyID,
				"spec": map[string]any{
					"schema_version": "fdbase.fitout/v1",
					"slug":           "acme-ops",
					"version":        "0.2.0",
				},
				"plan": map[string]any{
					"slug":                         "acme-ops",
					"action":                       "upgrade",
					"from_version":                 "0.1.0",
					"to_version":                   "0.2.0",
					"added_keys":                   []string{"features.audit"},
					"updated_keys":                 []string{"currency"},
					"removed_keys":                 []string{"legacy.flag"},
					"preserved_tenant_overrides":   []string{"brand.title", "currency"},
					"conflicting_with_overlay":     []string{},
					"conflicting_tenant_overrides": []string{"currency"},
				},
			}
			if !dryRun {
				resp["release"] = map[string]any{
					"id":                 "rel_2",
					"fitout_slug":        "acme-ops",
					"revision":           2,
					"version":            "0.2.0",
					"action":             "upgrade",
					"signature_verified": true,
					"signature_key_id":   kp.KeyID,
					"schema_name":        "app_acme_ops",
					"created_at":         now,
				}
			}
			_ = json.NewEncoder(w).Encode(resp)

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/extensions/fitouts/acme-ops/releases":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []fitout.Release{
					{
						ID:                "rel_2",
						FitoutSlug:        "acme-ops",
						Revision:          2,
						Version:           "0.2.0",
						Action:            "upgrade",
						SignatureVerified: true,
						SignatureKeyID:    kp.KeyID,
						SchemaName:        "app_acme_ops",
						CreatedAt:         now,
					},
					{
						ID:         "rel_1",
						FitoutSlug: "acme-ops",
						Revision:   1,
						Version:    "0.1.0",
						Action:     "install",
						SchemaName: "app_acme_ops",
						CreatedAt:  now.Add(-time.Hour),
					},
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/extensions/fitouts/acme-ops/rollback":
			lastRollbackSpace = r.URL.Query().Get("space_id")
			lastRollbackBody = nil
			_ = json.NewDecoder(r.Body).Decode(&lastRollbackBody)
			_ = json.NewEncoder(w).Encode(fitout.RollbackResult{
				TargetRevision: 1,
				Release: fitout.Release{
					ID:         "rel_3",
					FitoutSlug: "acme-ops",
					Revision:   3,
					Version:    "0.1.0",
					Action:     "rollback",
					SchemaName: "app_acme_ops",
					CreatedAt:  now,
				},
				Plan: fitout.TransitionPlan{
					Slug:                     "acme-ops",
					Action:                   "rollback",
					FromVersion:              "0.2.0",
					ToVersion:                "0.1.0",
					UpdatedKeys:              []string{"currency"},
					PreservedTenantOverrides: []string{"brand.title"},
				},
			})

		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/extensions/fitouts/acme-ops":
			lastUninstallPurge = r.URL.Query().Get("purge_overlays")
			_ = json.NewEncoder(w).Encode(fitout.UninstallResult{
				Slug:           "acme-ops",
				Removed:        true,
				OverlaysPurged: 1,
			})

		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		}
	})

	// 1. list (table + json)
	var out *bytes.Buffer
	env, out, errBuf = newFitoutTestEnv(t, srv, "tok_admin")
	if code := run(context.Background(), []string{"fitout", "list"}, env); code != ExitOK {
		t.Fatalf("list table failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "acme-ops") || !strings.Contains(out.String(), "app_acme_ops") {
		t.Fatalf("unexpected list table output: %s", out.String())
	}
	env, out, errBuf = newFitoutTestEnv(t, srv, "tok_admin")
	if code := run(context.Background(), []string{"fitout", "list", "--json"}, env); code != ExitOK {
		t.Fatalf("list json failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !json.Valid(out.Bytes()) {
		t.Fatalf("expected valid JSON from list --json, got: %s", out.String())
	}

	// 2. plan (table displays added/changed/removed/preserved_by_overlay/conflicting_with_overlay)
	env, out, errBuf = newFitoutTestEnv(t, srv, "tok_admin")
	if code := run(context.Background(), []string{
		"fitout", "plan", pkgPath,
		"--pubkey", kp.PublicKeyB64,
		"--require-signature",
		"--space", "spc_123",
	}, env); code != ExitOK {
		t.Fatalf("plan failed: code=%d stderr=%s", code, errBuf.String())
	}
	if dry, _ := lastImportBody["dry_run"].(bool); !dry {
		t.Fatalf("expected dry_run=true in plan request, got %+v", lastImportBody)
	}
	if lastImportBody["space_id"] != "spc_123" || lastImportBody["pubkey_b64"] != kp.PublicKeyB64 {
		t.Fatalf("unexpected plan payload: %+v", lastImportBody)
	}
	if rawB64, ok := lastImportBody["archive_b64"].(string); !ok || len(rawB64) == 0 {
		t.Fatalf("expected non-empty archive_b64")
	} else if _, err := base64.StdEncoding.DecodeString(rawB64); err != nil {
		t.Fatalf("invalid archive_b64: %v", err)
	}
	for _, label := range []string{"added", "changed", "removed", "preserved_by_overlay", "conflicting_with_overlay", "features.audit", "brand.title"} {
		if !strings.Contains(out.String(), label) {
			t.Fatalf("expected plan output to contain %q, got:\n%s", label, out.String())
		}
	}

	// 3. install (--provision-schema + --json)
	env, out, errBuf = newFitoutTestEnv(t, srv, "tok_admin")
	if code := run(context.Background(), []string{
		"fitout", "install", pkgPath,
		"--provision-schema",
		"--space", "spc_123",
		"--json",
	}, env); code != ExitOK {
		t.Fatalf("install failed: code=%d stderr=%s", code, errBuf.String())
	}
	if prov, _ := lastImportBody["provision_schema"].(bool); !prov {
		t.Fatalf("expected provision_schema=true, got %+v", lastImportBody)
	}
	if dry, _ := lastImportBody["dry_run"].(bool); dry {
		t.Fatalf("expected dry_run=false on install, got %+v", lastImportBody)
	}
	if !json.Valid(out.Bytes()) {
		t.Fatalf("expected valid json on install --json")
	}

	// 3b. install table output
	env, out, errBuf = newFitoutTestEnv(t, srv, "tok_admin")
	if code := run(context.Background(), []string{"fitout", "install", pkgPath}, env); code != ExitOK {
		t.Fatalf("install table failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "INSTALL") || !strings.Contains(out.String(), "rev=2") {
		t.Fatalf("unexpected install table output: %s", out.String())
	}

	// 4. releases (table)
	env, out, errBuf = newFitoutTestEnv(t, srv, "tok_admin")
	if code := run(context.Background(), []string{"fitout", "releases", "acme-ops"}, env); code != ExitOK {
		t.Fatalf("releases failed: code=%d stderr=%s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "0.2.0") || !strings.Contains(out.String(), "upgrade") {
		t.Fatalf("unexpected releases table: %s", out.String())
	}

	// 5. rollback (--revision 1 --space spc_123)
	env, out, errBuf = newFitoutTestEnv(t, srv, "tok_admin")
	if code := run(context.Background(), []string{"fitout", "rollback", "acme-ops", "--revision", "1", "--space", "spc_123"}, env); code != ExitOK {
		t.Fatalf("rollback failed: code=%d stderr=%s", code, errBuf.String())
	}
	if lastRollbackSpace != "spc_123" || lastRollbackBody["target_revision"] != float64(1) {
		t.Fatalf("unexpected rollback request: space=%q body=%+v", lastRollbackSpace, lastRollbackBody)
	}
	if !strings.Contains(out.String(), "Rolled back acme-ops to revision 1") {
		t.Fatalf("unexpected rollback output: %s", out.String())
	}

	// 6. uninstall (--purge-overlays)
	env, out, errBuf = newFitoutTestEnv(t, srv, "tok_admin")
	if code := run(context.Background(), []string{"fitout", "uninstall", "acme-ops", "--purge-overlays"}, env); code != ExitOK {
		t.Fatalf("uninstall failed: code=%d stderr=%s", code, errBuf.String())
	}
	if lastUninstallPurge != "true" {
		t.Fatalf("expected purge_overlays=true, got %q", lastUninstallPurge)
	}
	if !strings.Contains(out.String(), "acme-ops") || !strings.Contains(out.String(), "true") {
		t.Fatalf("unexpected uninstall output: %s", out.String())
	}

	// 7. Adversarial HTTP errors: 403 -> ExitForbidden, 404 -> ExitNotFound
	env, _, _ = newFitoutTestEnv(t, srv, "wrong_tok")
	if code := run(context.Background(), []string{"fitout", "list"}, env); code != ExitForbidden {
		t.Fatalf("expected ExitForbidden (3) on 403, got %d", code)
	}
	env, _, _ = newFitoutTestEnv(t, srv, "tok_admin")
	if code := run(context.Background(), []string{"fitout", "releases", "unknown-slug"}, env); code != ExitNotFound {
		t.Fatalf("expected ExitNotFound (4) on 404, got %d", code)
	}
}

func TestFitoutEdgeCasesAndCoverage(t *testing.T) {
	tmp := t.TempDir()

	// ensureEmptyOrNewDir against existing regular file
	filePath := filepath.Join(tmp, "not-a-dir")
	_ = os.WriteFile(filePath, []byte("x"), 0o644)
	env, _, _ := newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "init", "edge-ops", "--dir", filePath}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs when --dir is a file, got %d", code)
	}

	// pack error paths: missing fitout.json, invalid fitout.json, bad --sign-key
	emptyDir := filepath.Join(tmp, "empty")
	_ = os.MkdirAll(emptyDir, 0o755)
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", emptyDir, "--out", filepath.Join(tmp, "a.fdbpkg")}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs when fitout.json missing, got %d", code)
	}
	_ = os.WriteFile(filepath.Join(emptyDir, "fitout.json"), []byte(`{"schema_version":"bad"}`), 0o644)
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", emptyDir, "--out", filepath.Join(tmp, "a.fdbpkg")}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs when fitout.json invalid, got %d", code)
	}

	validDir := filepath.Join(tmp, "valid-ops")
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "init", "valid-ops", "--dir", validDir}, env); code != ExitOK {
		t.Fatalf("init valid-ops failed: %d", code)
	}
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", validDir, "--out", filepath.Join(tmp, "b.fdbpkg"), "--sign-key", emptyDir}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs when --sign-key is a dir, got %d", code)
	}
	badKey := filepath.Join(tmp, "bad.key")
	_ = os.WriteFile(badKey, []byte("not-base64!!!"), 0o644)
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", validDir, "--out", filepath.Join(tmp, "b.fdbpkg"), "--sign-key", badKey}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs for invalid signing key, got %d", code)
	}
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", validDir, "--out", filepath.Join(tmp, "b.fdbpkg"), "--sign-key", filepath.Join(tmp, "missing.key")}, env); code != ExitBadArgs {
		t.Fatalf("expected ExitBadArgs for missing signing key, got %d", code)
	}

	// plan/install payload error paths (missing file, empty file, directory, bad pubkey)
	emptyFile := filepath.Join(tmp, "empty.fdbpkg")
	_ = os.WriteFile(emptyFile, nil, 0o644)
	for _, args := range [][]string{
		{"fitout", "plan", filepath.Join(tmp, "missing.fdbpkg")},
		{"fitout", "plan", emptyDir},
		{"fitout", "plan", emptyFile},
		{"fitout", "install", filePath, "--pubkey", "bad!!!"},
	} {
		env, _, _ = newFitoutTestEnv(t, nil, "")
		if code := run(context.Background(), args, env); code != ExitBadArgs {
			t.Fatalf("args=%v: expected ExitBadArgs, got %d", args, code)
		}
	}

	// Renderers fallback on invalid JSON
	if _, ok := renderFitoutListTable([]byte("{bad")); ok {
		t.Fatal("renderFitoutListTable should return false on invalid JSON")
	}
	if _, ok := renderFitoutImportTable([]byte("{bad")); ok {
		t.Fatal("renderFitoutImportTable should return false on invalid JSON")
	}
	if _, ok := renderFitoutReleasesTable([]byte("{bad")); ok {
		t.Fatal("renderFitoutReleasesTable should return false on invalid JSON")
	}
	if _, ok := renderFitoutRollbackTable([]byte("{bad")); ok {
		t.Fatal("renderFitoutRollbackTable should return false on invalid JSON")
	}
	if _, ok := renderFitoutUninstallTable([]byte("{bad")); ok {
		t.Fatal("renderFitoutUninstallTable should return false on invalid JSON")
	}
	if got := joinKeysOrDash(nil); got != "-" {
		t.Fatalf("expected '-', got %q", got)
	}
	if _, _, err := loadPublicKeyInput(""); err == nil {
		t.Fatal("expected error for empty public key")
	}

	// Regression guards from adversarial audit:
	// 1. init rejects underscore & consecutive/trailing hyphens (ManifestV2 compliance)
	for _, badSlug := range []string{"my_ops", "my--ops", "my-ops-"} {
		env, _, _ = newFitoutTestEnv(t, nil, "")
		if code := run(context.Background(), []string{"fitout", "init", badSlug, "--dir", filepath.Join(tmp, "bad-"+badSlug)}, env); code != ExitBadArgs {
			t.Fatalf("init bad slug %q: want ExitBadArgs, got %d", badSlug, code)
		}
	}
	// 2. keygen refuses overwriting existing private key without --force, succeeds with --force
	dupKeyPath := filepath.Join(tmp, "dup.key")
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "keygen", "--out-priv", dupKeyPath}, env); code != ExitOK {
		t.Fatalf("initial keygen failed: %d", code)
	}
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "keygen", "--out-priv", dupKeyPath}, env); code != ExitBadArgs {
		t.Fatalf("expected keygen overwrite without --force to fail with ExitBadArgs, got %d", code)
	}
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "keygen", "--out-priv", dupKeyPath, "--force"}, env); code != ExitOK {
		t.Fatalf("expected keygen --force to succeed, got %d", code)
	}
	// 3. pack refuses writing --out inside srcDir or reading --sign-key from inside srcDir
	guardDir := filepath.Join(tmp, "pack-guard-bundle")
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "init", "pack-guard", "--dir", guardDir}, env); code != ExitOK {
		t.Fatalf("init pack-guard failed: %d", code)
	}
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", guardDir, "--out", filepath.Join(guardDir, "inside.fdbpkg")}, env); code != ExitBadArgs {
		t.Fatalf("expected pack --out inside srcDir to fail with ExitBadArgs, got %d", code)
	}
	insideKey := filepath.Join(guardDir, "leaked.key")
	if err := os.WriteFile(insideKey, []byte("dummy"), 0o600); err != nil {
		t.Fatal(err)
	}
	env, _, _ = newFitoutTestEnv(t, nil, "")
	if code := run(context.Background(), []string{"fitout", "pack", guardDir, "--out", filepath.Join(tmp, "out.fdbpkg"), "--sign-key", insideKey}, env); code != ExitBadArgs {
		t.Fatalf("expected pack --sign-key inside srcDir to fail with ExitBadArgs, got %d", code)
	}
}
