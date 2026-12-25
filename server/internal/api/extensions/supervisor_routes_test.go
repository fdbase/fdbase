package extensions_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func buildSupervisorTestPackage(t *testing.T, kp *fitout.KeyPair, slug, targetOS, targetArch, schemaName, script string) []byte {
	t.Helper()
	srcDir := t.TempDir()
	m := extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "test." + slug,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Supervised " + slug},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
	}
	if schemaName != "" {
		m.Storage = &extsdk.StorageSpec{
			PGIsolation: extsdk.IsolationAppSchema,
			SchemaName:  schemaName,
		}
	}
	mRaw, _ := json.MarshalIndent(m, "", "  ")
	metaRaw, _ := json.Marshal(supervisor.PackageMetadata{
		OS:         targetOS,
		Arch:       targetArch,
		Entrypoint: "bin/" + slug,
	})
	files := map[string][]byte{
		supervisor.ManifestFileName:    mRaw,
		supervisor.PackageMetaFileName: metaRaw,
		"bin/" + slug:                  []byte(script),
	}
	for rel, content := range files {
		full := filepath.Join(srcDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		perm := os.FileMode(0o644)
		if strings.HasPrefix(rel, "bin/") {
			perm = 0o755
		}
		if err := os.WriteFile(full, content, perm); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	var out bytes.Buffer
	var packOpts fitout.PackOptions
	if kp != nil {
		packOpts.PrivateKey = kp.PrivateKey
		packOpts.KeyID = kp.KeyID
	}
	if _, err := fitout.PackDir(srcDir, &out, packOpts); err != nil {
		t.Fatalf("fitout.PackDir: %v", err)
	}
	return out.Bytes()
}

func doMultipartPackageInstall(
	t *testing.T,
	tk *testkernel.TestKernel,
	cookie *http.Cookie,
	bearerToken string,
	pkgBytes []byte,
	fields map[string]string,
) (*http.Response, []byte) {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("WriteField %s: %v", k, err)
		}
	}
	fw, err := mw.CreateFormFile("package", "plugin.fdbpkg")
	if err != nil {
		t.Fatalf("CreateFormFile: %v", err)
	}
	if _, err := fw.Write(pkgBytes); err != nil {
		t.Fatalf("write package bytes: %v", err)
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}

	req, err := http.NewRequest(http.MethodPost, tk.Server.URL+"/api/v1/extensions/runtime/packages/install", &body)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if cookie != nil {
		req.AddCookie(cookie)
		req.Header.Set("Origin", tk.Server.URL)
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	resp, err := tk.Server.Client().Do(req)
	if err != nil {
		t.Fatalf("Do multipart install: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, raw
}

func TestSupervisorRoutes_MultipartLifecycleSecurityAndPureContainerMode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX script test requires Unix")
	}
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	suffix := hex.EncodeToString(rnd[:])
	pluginSlug := "ext-api-" + suffix
	schemaName := "app_api_" + suffix
	roleName := "role_" + schemaName
	t.Cleanup(func() {
		cCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = tk.Pool.Exec(cCtx, `DROP SCHEMA IF EXISTS `+schemaName+` CASCADE`)
		_, _ = tk.Pool.Exec(cCtx, `DROP ROLE IF EXISTS `+roleName)
	})

	supEnabled := supervisor.New(supervisor.Config{
		PluginsDir:          filepath.Join(tk.DataDir, "runtime", "plugins"),
		LocalExecEnabled:    true,
		RequireDualUID:      false,
		HostDatabaseURL:     tk.DSN,
		TrustedPublicKeys:   []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:    true,
		TokenIssuer:         supervisor.NewAuthTokenIssuer(tk.Auth),
		SchemaIsolator:      supervisor.NewPGSchemaIsolator(tk.ExtHandler.OverlayStore, tk.Pool, tk.DSN),
		WirePeers:           supervisor.NewWireHubPeerController(tk.WireHub),
		GracefulStopTimeout: 250 * time.Millisecond,
		HealthStartupGrace:  time.Hour,
	})
	t.Cleanup(func() { _ = supEnabled.Close(context.Background()) })

	tk.ExtHandler.DeployMode = config.DeployModeDocker
	tk.ExtHandler.FitoutTrustedPublicKeys = []ed25519.PublicKey{kp.PublicKey}
	tk.ExtHandler.AllowUnsignedFitout = false
	tk.ExtHandler.PluginSupervisor = supEnabled

	validPkg := buildSupervisorTestPackage(t, kp, pluginSlug, runtime.GOOS, runtime.GOARCH, schemaName, "#!/bin/sh\nsleep 30\n")
	hijackPkg := buildSupervisorTestPackage(t, kp, "ext-evil-hijack", runtime.GOOS, runtime.GOARCH, schemaName, "#!/bin/sh\nsleep 1\n")
	wrongArchPkg := buildSupervisorTestPackage(t, kp, "ext-wrong-arch", "plan9", "mips", "", "#!/bin/sh\nexit 0\n")
	unsignedPkg := buildSupervisorTestPackage(t, nil, "ext-unsigned", runtime.GOOS, runtime.GOARCH, "", "#!/bin/sh\nexit 0\n")

	// 1. High-risk package install MUST reject Bearer PAT (cookie-only!) and Member users with 403.
	ownerPAT, err := tk.Auth.CreateAPIToken(ctx, tk.Owner.User, "pat-sup", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	resp, raw := doMultipartPackageInstall(t, tk, nil, ownerPAT.RawToken, validPkg, map[string]string{"auto_start": "true"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("multipart install via PAT expected 403, got %d: %s", resp.StatusCode, raw)
	}
	member := tk.CreateUser(t, "sup-member", "supmember@test.local", "StrongPass!123", auth.RoleMember)
	resp, raw = doMultipartPackageInstall(t, tk, member.Cookie, "", validPkg, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("multipart install via member expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Unsigned & wrong-arch packages rejected with 400.
	resp, raw = doMultipartPackageInstall(t, tk, tk.Owner.Cookie, "", unsignedPkg, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unsigned package expected 400, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = doMultipartPackageInstall(t, tk, tk.Owner.Cookie, "", wrongArchPkg, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("wrong-arch package expected 400, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = doMultipartPackageInstall(t, tk, tk.Owner.Cookie, "", hijackPkg, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("cross-plugin schema hijack package expected 400, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Valid signed multipart install with auto_start=true -> 200 & running with app_<slug> schema + Wire Token!
	resp, raw = doMultipartPackageInstall(t, tk, tk.Owner.Cookie, "", validPkg, map[string]string{"auto_start": "true"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid multipart install expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var st supervisor.ManagedPluginStatus
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatalf("unmarshal install response: %v (raw=%s)", err, raw)
	}
	if st.Slug != pluginSlug || st.State != supervisor.StateRunning || st.PID <= 0 || st.SchemaName != schemaName || st.WireTokenScope != "ext:manage:"+pluginSlug {
		t.Fatalf("unexpected installed status: %+v", st)
	}

	// 4. List & Get endpoints return status cleanly.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/runtime/plugins", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"`+pluginSlug+`"`) || !strings.Contains(string(raw), `"local_exec_enabled":true`) {
		t.Fatalf("GET /runtime/plugins unexpected: %d %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/runtime/plugins/"+pluginSlug, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), schemaName) {
		t.Fatalf("GET /runtime/plugins/%s unexpected: %d %s", pluginSlug, resp.StatusCode, raw)
	}

	// 5. Rotate Wire Token -> 200 with new WireTokenID.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/runtime/plugins/"+pluginSlug+"/rotate-token", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /rotate-token expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var rotated supervisor.ManagedPluginStatus
	_ = json.Unmarshal(raw, &rotated)
	if rotated.WireTokenID == "" || rotated.WireTokenID == st.WireTokenID {
		t.Fatalf("expected rotated WireTokenID != %q, got %+v", st.WireTokenID, rotated)
	}

	// 6. Stop & Uninstall via HTTP -> 200.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/runtime/plugins/"+pluginSlug+"/stop", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"state":"stopped"`) {
		t.Fatalf("POST /stop expected 200 stopped, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/extensions/runtime/plugins/"+pluginSlug, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"schema_preserved":true`) {
		t.Fatalf("DELETE /plugins/%s expected 200, got %d: %s", pluginSlug, resp.StatusCode, raw)
	}

	// 7. Pure-container mode (LocalExecEnabled=false) MUST reject local binary install/start with 403 PLUGIN_LOCAL_EXEC_DISABLED,
	//    while allowing Tier 3 container schema credential rotation & revocation for its own schema (and rejecting hijack)!
	supContainerOnly := supervisor.New(supervisor.Config{
		PluginsDir:       filepath.Join(tk.DataDir, "runtime", "plugins"),
		LocalExecEnabled: false,
		SchemaIsolator:   supervisor.NewPGSchemaIsolator(tk.ExtHandler.OverlayStore, tk.Pool, tk.DSN),
	})
	t.Cleanup(func() { _ = supContainerOnly.Close(context.Background()) })
	tk.ExtHandler.PluginSupervisor = supContainerOnly

	resp, raw = doMultipartPackageInstall(t, tk, tk.Owner.Cookie, "", validPkg, nil)
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(raw), "PLUGIN_LOCAL_EXEC_DISABLED") {
		t.Fatalf("pure-container install expected 403 PLUGIN_LOCAL_EXEC_DISABLED, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/runtime/plugins/"+pluginSlug+"/start", nil)
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(raw), "PLUGIN_LOCAL_EXEC_DISABLED") {
		t.Fatalf("pure-container start expected 403 PLUGIN_LOCAL_EXEC_DISABLED, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/runtime/plugins/ext-evil/schema-credentials/rotate", map[string]any{
		"schema_name": schemaName,
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("cross-plugin schema-credentials/rotate hijack expected 400, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/runtime/plugins/"+pluginSlug+"/schema-credentials/rotate", map[string]any{
		"schema_name": schemaName,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), roleName) {
		t.Fatalf("pure-container schema-credentials/rotate expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/runtime/plugins/"+pluginSlug+"/schema-credentials/revoke?schema_name="+schemaName, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"revoked":true`) {
		t.Fatalf("pure-container schema-credentials/revoke expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 8. Verify AuditService captured all lifecycle events without leaking secrets.
	auditRes, err := tk.Audit.List(ctx, coreops.AuditListFilter{OrgID: tk.Org.ID, Limit: 50})
	if err != nil {
		t.Fatalf("Audit.List: %v", err)
	}
	seenActions := make(map[string]bool)
	for _, ev := range auditRes.Items {
		seenActions[ev.Action] = true
		detailBytes, _ := json.Marshal(ev.Detail)
		if strings.Contains(string(detailBytes), "scoped_database_url") || strings.Contains(string(detailBytes), "fdb_") {
			t.Fatalf("SECURITY VIOLATION: audit log %s leaked secret detail: %s", ev.Action, string(detailBytes))
		}
	}
	for _, want := range []string{
		"plugin.package_installed",
		"plugin.wire_token_rotated",
		"plugin.process_stopped",
		"plugin.package_uninstalled",
		"plugin.schema_credentials_rotated",
		"plugin.schema_login_revoked",
	} {
		if !seenActions[want] {
			t.Fatalf("missing required audit action %q (seen=%v)", want, seenActions)
		}
	}
}
