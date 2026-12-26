package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestCLI_ExtInitConformanceKeygenPackSignVerifyRegistrySync(t *testing.T) {
	tmp := t.TempDir()
	pluginDir := filepath.Join(tmp, "ext-demo")
	runCLI := func(args ...string) (int, string, string) {
		var out, errBuf bytes.Buffer
		code := run(context.Background(), args, cliEnv{
			stdout: &out,
			stderr: &errBuf,
			getenv: func(string) string { return "" },
			tmpDir: tmp,
		})
		return code, out.String(), errBuf.String()
	}

	// 1. fdbase ext init
	code, out, errOut := runCLI("ext", "init", "ext-demo", "--dir", pluginDir, "--kind", "app", "--json")
	if code != ExitOK {
		t.Fatalf("ext init failed (code=%d): out=%s err=%s", code, out, errOut)
	}

	// 2. fdbase ext conformance on scaffolded directory MUST pass Gold!
	code, out, errOut = runCLI("ext", "conformance", pluginDir, "--json")
	if code != ExitOK {
		t.Fatalf("ext conformance dir failed (code=%d): out=%s err=%s", code, out, errOut)
	}

	// 3. fdbase ext keygen with TUF-Lite root.json & revocations.json
	privPath := filepath.Join(tmp, "signing.key")
	pubPath := filepath.Join(tmp, "signing.pub")
	rootPath := filepath.Join(tmp, "root.json")
	revPath := filepath.Join(tmp, "revocations.json")
	code, out, errOut = runCLI("ext", "keygen", "--out-priv", privPath, "--out-pub", pubPath, "--tuf-root", rootPath, "--revocations", revPath, "--json")
	if code != ExitOK {
		t.Fatalf("ext keygen failed (code=%d): out=%s err=%s", code, out, errOut)
	}

	// Add executable stub for Tier 2 sidecar pack.
	binPath := filepath.Join(pluginDir, "bin", "ext-demo")
	_ = os.MkdirAll(filepath.Dir(binPath), 0o755)
	_ = os.WriteFile(binPath, []byte("#!/usr/bin/env sh\necho ok\n"), 0o755)

	// 4. fdbase ext pack --require-signature without key MUST fail closed!
	pkgPath := filepath.Join(tmp, "ext-demo.fdbpkg")
	if code, _, _ := runCLI("ext", "pack", pluginDir, "--out", pkgPath, "--os", "linux", "--arch", "amd64", "--entrypoint", "bin/ext-demo", "--require-signature"); code == ExitOK {
		t.Fatal("expected ext pack --require-signature without key to fail closed")
	}

	// 5. fdbase ext pack unsigned, then sign via fdbase ext sign!
	code, out, errOut = runCLI("ext", "pack", pluginDir, "--out", pkgPath, "--os", "linux", "--arch", "amd64", "--entrypoint", "bin/ext-demo", "--json")
	if code != ExitOK {
		t.Fatalf("ext pack failed (code=%d): out=%s err=%s", code, out, errOut)
	}
	signedPkg := filepath.Join(tmp, "ext-demo-signed.fdbpkg")
	code, out, errOut = runCLI("ext", "sign", pkgPath, "--out", signedPkg, "--sign-key", privPath, "--json")
	if code != ExitOK {
		t.Fatalf("ext sign failed (code=%d): out=%s err=%s", code, out, errOut)
	}

	// 6. fdbase ext verify against TUF-Lite root.json + cold-root-pub + revocations.json!
	code, out, errOut = runCLI("ext", "verify", signedPkg, "--tuf-root", rootPath, "--cold-root-pub", pubPath, "--revocations", revPath, "--require-signature", "--os", "linux", "--arch", "amd64", "--json")
	if code != ExitOK {
		t.Fatalf("ext verify failed (code=%d): out=%s err=%s", code, out, errOut)
	}

	// 7. fdbase ext registry-sync generates canonical registry entry JSON!
	entryPath := filepath.Join(tmp, "entry.json")
	code, out, errOut = runCLI("ext", "registry-sync", pluginDir, "--pkg", signedPkg, "--oci", "ghcr.io/fdbase/ext-demo:0.1.0@sha256:deadbeef", "--out", entryPath, "--json")
	if code != ExitOK {
		t.Fatalf("ext registry-sync failed (code=%d): out=%s err=%s", code, out, errOut)
	}
	if !strings.Contains(out, `"slug": "ext-demo"`) || !strings.Contains(out, `"fdbpkg"`) {
		t.Fatalf("unexpected registry-sync output: %s", out)
	}
}

func TestExtDevMockHost_UDS_KV_CAS_RBAC_Egress_AppsProxy_WatchReload(t *testing.T) {
	tmp := t.TempDir()
	pluginDir := filepath.Join(tmp, "ext-live")
	_ = os.MkdirAll(pluginDir, 0o755)
	manifest := `{
		"schemaVersion": "fdbase.ext/v2",
		"id": "fdbase.ext-live",
		"slug": "ext-live",
		"version": "0.1.0",
		"name": {"en": "Live", "zh-CN": "实时"},
		"license": "Apache-2.0",
		"runtime": {"tier": "sidecar", "transport": "unix_socket"},
		"provides": ["ext:ext-live"],
		"permissions": {"egressDomains": ["api.github.com"]}
	}`
	_ = os.WriteFile(filepath.Join(pluginDir, "fdbase-extension.json"), []byte(manifest), 0o644)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	host, err := newExtDevMockHost(pluginDir, filepath.Join(tmp, "cas"), extsdk.RoleAdmin)
	if err != nil {
		t.Fatalf("newExtDevMockHost: %v", err)
	}
	if err := host.start(ctx, "127.0.0.1:0", ""); err != nil {
		t.Fatalf("host.start: %v", err)
	}
	defer host.Close()

	// Connect a real wireclient over UDS!
	wc := wireclient.New(wireclient.Config{
		Slug:              "ext-live",
		Version:           "0.1.0",
		SocketPath:        host.udsPath,
		HeartbeatInterval: -1,
		DisableReconnect:  true,
	})
	wc.HandleHTTP(func(_ context.Context, req wireclient.HTTPInvokeParams) (wireclient.HTTPInvokeResult, error) {
		return wireclient.JSONResponse(http.StatusOK, map[string]any{
			"path": req.Path,
			"role": req.Principal.Role,
		}), nil
	})
	go func() { _ = wc.Run(ctx) }()
	select {
	case <-wc.Ready():
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for wireclient UDS handshake with ext dev host")
	}

	// 1. Test host.kv.set / get / delete over UDS!
	valB64 := base64.StdEncoding.EncodeToString([]byte("hello-kv"))
	if _, err := wc.HostKVSet(ctx, extsdk.WireHostKVParams{Key: "k1", ValueB64: valB64}); err != nil {
		t.Fatalf("HostKVSet: %v", err)
	}
	kvRes, err := wc.HostKVGet(ctx, extsdk.WireHostKVParams{Key: "k1"})
	if err != nil || !kvRes.Found || kvRes.ValueB64 != valB64 {
		t.Fatalf("HostKVGet mismatch: %+v err=%v", kvRes, err)
	}

	// 2. Test temp-dir CAS via CASClient!
	casCli, err := wireclient.NewCASClient(wireclient.CASClientConfig{BaseURL: "http://" + host.httpAddr, Token: host.wireToken})
	if err != nil {
		t.Fatal(err)
	}
	blob := []byte("dev-cas-blob")
	sum := sha256.Sum256(blob)
	hexSum := hex.EncodeToString(sum[:])
	if _, err := casCli.Put(ctx, "dev-org", hexSum, "text/plain", bytes.NewReader(blob)); err != nil {
		t.Fatalf("CAS Put: %v", err)
	}
	rc, _, err := casCli.Get(ctx, "dev-org", hexSum)
	if err != nil {
		t.Fatalf("CAS Get: %v", err)
	}
	gotBlob, _ := io.ReadAll(rc)
	rc.Close()
	if string(gotBlob) != "dev-cas-blob" {
		t.Fatalf("CAS Get mismatch: %q", gotBlob)
	}

	// 3. Test RBAC Principal toggle & /apps/<slug> proxy!
	resp, err := http.Post("http://"+host.httpAddr+"/_dev/principal", "application/json", strings.NewReader(`{"user_id":"u2","org_id":"dev-org","role":"viewer","space_slug":"ops"}`))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("toggle principal failed: %v", err)
	}
	resp.Body.Close()

	appResp, err := http.Get("http://" + host.httpAddr + "/apps/ext-live/dashboard")
	if err != nil {
		t.Fatalf("/apps proxy failed: %v", err)
	}
	appBody, _ := io.ReadAll(appResp.Body)
	appResp.Body.Close()
	if !strings.Contains(string(appBody), `"role":"viewer"`) || !strings.Contains(string(appBody), `"/dashboard"`) {
		t.Fatalf("unexpected /apps proxy body: %s", appBody)
	}

	// 4. Test simulated netsec egress check!
	egAllow, err := http.Post("http://"+host.httpAddr+"/_dev/egress-check", "application/json", strings.NewReader(`{"host":"api.github.com"}`))
	if err != nil {
		t.Fatal(err)
	}
	bAllow, _ := io.ReadAll(egAllow.Body)
	egAllow.Body.Close()
	if !strings.Contains(string(bAllow), `"allowed":true`) {
		t.Fatalf("expected api.github.com allowed: %s", bAllow)
	}
	egDeny, err := http.Post("http://"+host.httpAddr+"/_dev/egress-check", "application/json", strings.NewReader(`{"host":"169.254.169.254"}`))
	if err != nil {
		t.Fatal(err)
	}
	bDeny, _ := io.ReadAll(egDeny.Body)
	egDeny.Body.Close()
	if !strings.Contains(string(bDeny), `"allowed":false`) {
		t.Fatalf("expected 169.254.169.254 denied: %s", bDeny)
	}

	// 5. Test Tone IR v2 validation endpoint!
	toneResp, err := http.Post("http://"+host.httpAddr+"/_dev/tone-ir", "application/json", strings.NewReader(`{"schema_version":"tone.blocks/v2","root":{"type":"AppPage"}}`))
	if err != nil || toneResp.StatusCode != http.StatusOK {
		t.Fatalf("tone-ir validate failed: %v", err)
	}
	toneResp.Body.Close()

	// 6. Test <300ms file-watch reload trigger!
	reloaded := make(chan struct{}, 1)
	go watchDirFingerprint(ctx, pluginDir, 50*time.Millisecond, func() {
		select {
		case reloaded <- struct{}{}:
		default:
		}
	})
	time.Sleep(80 * time.Millisecond)
	start := time.Now()
	_ = os.WriteFile(filepath.Join(pluginDir, "touch.txt"), []byte("changed"), 0o644)
	select {
	case <-reloaded:
		if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
			t.Fatalf("file-watch reload exceeded 300ms budget: %v", elapsed)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("file-watch reload did not trigger")
	}
}
