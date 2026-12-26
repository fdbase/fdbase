package extensions_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/api/extensions"
	"github.com/fdbase/fdbase/server/internal/api/httpx"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/platform/updater"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func buildTwoTierTrustedESMArchiveBytes(
	t *testing.T,
	rootID string,
	rootPriv ed25519.PrivateKey,
	releaseID string,
	releasePub ed25519.PublicKey,
	releasePriv ed25519.PrivateKey,
	version string,
	jsSource string,
) []byte {
	t.Helper()
	now := time.Now().UTC()
	cert, err := updater.SignKeyCert(rootID, rootPriv, updater.ReleaseKeyCert{
		KeyID:     releaseID,
		PublicKey: hex.EncodeToString(releasePub),
		NotBefore: now.Add(-1 * time.Hour),
		NotAfter:  now.Add(24 * time.Hour),
	})
	if err != nil {
		t.Fatalf("SignKeyCert: %v", err)
	}

	manifestObj := map[string]any{
		"schemaVersion": "fdbase.ext/v2",
		"id":            "fdbase.plugin-tables-pro",
		"slug":          "plugin-tables-pro",
		"version":       version,
		"name": map[string]string{
			"en":    "Tables Pro Workbench",
			"zh-CN": "多维表格旗舰工作台",
		},
		"license": "Apache-2.0",
		"runtime": map[string]any{
			"tier":      "declarative",
			"transport": "none",
		},
		"hostSdkRange": ">=1.0.0 <2.0.0",
		"ui": map[string]any{
			"renderMode":     "trusted_esm",
			"hostSdkRange":   ">=1.0.0 <2.0.0",
			"entry":          "index.mjs",
			"platforms":      []string{"web", "desktop"},
			"mobileFallback": "tone_ir_compact",
		},
		"provides":       []string{"cap.tables.workbench/v1"},
		"declaredScopes": []string{"table:read", "table:write"},
		"uiSlots": []map[string]any{
			{
				"id":           "tables-pro-workbench-route",
				"slot":         "view.route",
				"renderMode":   "trusted_esm",
				"hostSdkRange": ">=1.0.0 <2.0.0",
				"title":        map[string]string{"en": "Tables Pro", "zh-CN": "多维表格"},
				"path":         "/tables",
				"entry":        "index.mjs",
			},
		},
	}
	manifestRaw, err := json.MarshalIndent(manifestObj, "", "  ")
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	files := map[string][]byte{
		"fdbase-extension.json": manifestRaw,
		"index.mjs":             []byte(jsSource),
	}
	digests := make(map[string]string, len(files))
	for name, b := range files {
		digests[name] = sha256HexBytes(b)
	}
	checksumsRaw, err := json.MarshalIndent(map[string]any{
		"algorithm": "sha256",
		"files":     digests,
	}, "", "  ")
	if err != nil {
		t.Fatalf("marshal checksums: %v", err)
	}
	sigEnvRaw, err := updater.SignManifest(checksumsRaw, releasePriv, cert, now)
	if err != nil {
		t.Fatalf("SignManifest: %v", err)
	}

	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	writeEntry := func(name string, data []byte) {
		hdr := &tar.Header{
			Name:     name,
			Typeflag: tar.TypeReg,
			Mode:     0o644,
			Size:     int64(len(data)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("tar header %s: %v", name, err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatalf("tar write %s: %v", name, err)
		}
	}
	for name, data := range files {
		writeEntry(name, data)
	}
	writeEntry("checksums.json", checksumsRaw)
	writeEntry("signature.ed25519", sigEnvRaw)
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}
	return buf.Bytes()
}

func TestW0C_WireSidecarBootstrap_ZeroSecretHMAC_Replay_Allowlist_AndTokenRotation(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	secret := "w0c-zero-secret-bootstrap-hmac-key-2026-prod"
	tk.ExtHandler.SidecarBootstrapSecret = secret
	tk.ExtHandler.DatabaseURL = tk.DSN

	t.Cleanup(func() {
		cCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = tk.Pool.Exec(cCtx, `DROP SCHEMA IF EXISTS app_workspace_calendar CASCADE`)
		_, _ = tk.Pool.Exec(cCtx, `DROP ROLE IF EXISTS role_app_workspace_calendar`)
	})

	calManifest := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.workspace-calendar",
		Slug:          "workspace-calendar",
		Version:       "0.12.0",
		Name:          map[string]string{"en": "Workspace Calendar"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierContainer,
			Transport: extsdk.TransportReverseWS,
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation: extsdk.IsolationAppSchema,
			SchemaName:  "app_workspace_calendar",
		},
	}

	// 1. Valid SDK BootstrapSidecar provisions scoped token + app_workspace_calendar PG credentials.
	res1, err := wireclient.BootstrapSidecar(ctx, tk.Server.URL, secret, calManifest, tk.Server.Client())
	if err != nil {
		t.Fatalf("BootstrapSidecar #1 failed: %v", err)
	}
	if res1.Slug != "workspace-calendar" || res1.PluginToken == "" {
		t.Fatalf("unexpected bootstrap response #1: %+v", res1)
	}
	if res1.SchemaName != "app_workspace_calendar" || res1.RoleName != "role_app_workspace_calendar" || !strings.Contains(res1.ScopedDatabaseURL, "role_app_workspace_calendar") {
		t.Fatalf("expected isolated app_workspace_calendar DSN, got schema=%q role=%q", res1.SchemaName, res1.RoleName)
	}
	if !strings.Contains(res1.WireWSEndpoint, "/api/v1/ext/wire/ws?slug=workspace-calendar") {
		t.Fatalf("expected WireWSEndpoint containing /api/v1/ext/wire/ws?slug=workspace-calendar, got %q", res1.WireWSEndpoint)
	}

	// 2. Second bootstrap rotates the token and revokes the previous token in PostgreSQL.
	res2, err := wireclient.BootstrapSidecar(ctx, tk.Server.URL, secret, calManifest, tk.Server.Client())
	if err != nil {
		t.Fatalf("BootstrapSidecar #2 failed: %v", err)
	}
	if res2.PluginToken == res1.PluginToken {
		t.Fatalf("expected rotated plugin token on second bootstrap")
	}
	if _, authErr := tk.Auth.AuthenticateAPIToken(ctx, res1.PluginToken); authErr == nil {
		t.Fatalf("expected previous bootstrap token to be revoked immediately on rotation")
	}
	if _, authErr := tk.Auth.AuthenticateAPIToken(ctx, res2.PluginToken); authErr != nil {
		t.Fatalf("expected newly rotated bootstrap token to authenticate cleanly: %v", authErr)
	}

	// 3. Replay detection: sending the exact same signed request + nonce twice rejects with 401 REPLAY_DETECTED.
	bodyRaw, _ := json.Marshal(wireclient.SidecarBootstrapRequest{
		Slug:     "workspace-calendar",
		Manifest: calManifest,
	})
	tsStr := strconv.FormatInt(time.Now().UTC().Unix(), 10)
	nonce := "replay_test_nonce_0123456789abcdef"
	sig := wireclient.ComputeSidecarBootstrapHMAC(secret, "workspace-calendar", tsStr, nonce, bodyRaw)
	sendRawBootstrap := func(useSig string) (*http.Response, string) {
		req, _ := http.NewRequest(http.MethodPost, tk.Server.URL+"/api/v1/ext/wire/bootstrap", bytes.NewReader(bodyRaw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(wireclient.HeaderSidecarBootstrapTS, tsStr)
		req.Header.Set(wireclient.HeaderSidecarBootstrapNonce, nonce)
		req.Header.Set(wireclient.HeaderSidecarBootstrapSig, useSig)
		resp, doErr := tk.Server.Client().Do(req)
		if doErr != nil {
			t.Fatalf("raw bootstrap HTTP request failed: %v", doErr)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, string(b)
	}

	// 4. Tampered signature -> 401 INVALID_SIGNATURE (does NOT consume nonce).
	badResp, badBody := sendRawBootstrap("0000000000000000000000000000000000000000000000000000000000000000")
	if badResp.StatusCode != http.StatusUnauthorized || !strings.Contains(badBody, "INVALID_SIGNATURE") {
		t.Fatalf("tampered signature expected 401 INVALID_SIGNATURE, got %d: %s", badResp.StatusCode, badBody)
	}

	okResp, _ := sendRawBootstrap(sig)
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("first valid nonce use expected 200, got %d", okResp.StatusCode)
	}
	repResp, repBody := sendRawBootstrap(sig)
	if repResp.StatusCode != http.StatusUnauthorized || !strings.Contains(repBody, "REPLAY_DETECTED") {
		t.Fatalf("replayed nonce expected 401 REPLAY_DETECTED, got %d: %s", repResp.StatusCode, repBody)
	}

	// 5. Non-allowlisted slug -> 403 SLUG_NOT_ALLOWLISTED.
	rogueManifest := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "rogue.crypto-miner",
		Slug:          "rogue-miner",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Rogue"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierContainer,
			Transport: extsdk.TransportReverseWS,
		},
	}
	_, rogueErr := wireclient.BootstrapSidecar(ctx, tk.Server.URL, secret, rogueManifest, tk.Server.Client())
	if rogueErr == nil || !strings.Contains(rogueErr.Error(), "SLUG_NOT_ALLOWLISTED") {
		t.Fatalf("expected 403 SLUG_NOT_ALLOWLISTED for rogue-miner, got %v", rogueErr)
	}
}

func TestW0C_RegistryTwoTierSig_AntiRollback_MinHostVersion_Yanked_AndTier15InstallGC(t *testing.T) {
	tk := testkernel.NewTestKernel(t)

	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate root key: %v", err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate release key: %v", err)
	}
	rootID := extmanifest.KeyIDFromEd25519PublicKey(rootPub)
	relID := "fdbase-registry-rel-2026-12"

	now := time.Now().UTC()
	cert, err := updater.SignKeyCert(rootID, rootPriv, updater.ReleaseKeyCert{
		KeyID:     relID,
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: now.Add(-1 * time.Hour),
		NotAfter:  now.Add(24 * time.Hour),
	})
	if err != nil {
		t.Fatalf("SignKeyCert: %v", err)
	}

	jsV1 := `export function activate() { return "v1.0.0"; }`
	jsV2 := `export function activate() { return "v1.1.0"; }`
	pkgV1 := buildTwoTierTrustedESMArchiveBytes(t, rootID, rootPriv, relID, relPub, relPriv, "1.0.0", jsV1)
	pkgV2 := buildTwoTierTrustedESMArchiveBytes(t, rootID, rootPriv, relID, relPub, relPriv, "1.1.0", jsV2)

	var (
		mu         sync.RWMutex
		indexBytes []byte
		indexSig   []byte
		activePkg  = pkgV1
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.RLock()
		idx, sig, pkg := indexBytes, indexSig, activePkg
		mu.RUnlock()
		switch r.URL.Path {
		case "/registry/index.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(idx)
		case "/registry/index.json.sig":
			_, _ = w.Write(sig)
		case "/pkg/plugin-tables-pro.fdbpkg":
			_, _ = w.Write(pkg)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	publishSignedIndex := func(seq uint64, expiresAt time.Time, tablesVer string, pkg []byte) {
		doc := map[string]any{
			"schemaVersion": "fdbase.registry.index/v1",
			"seq":           seq,
			"expiresAt":     expiresAt.UTC().Format(time.RFC3339),
			"plugins": []map[string]any{
				{
					"schemaVersion":  "fdbase.registry.entry/v1",
					"slug":           "plugin-tables-pro",
					"id":             "fdbase.plugin-tables-pro",
					"species":        "plugin",
					"category":       "tables",
					"tier":           "tier1.5",
					"renderMode":     "trusted_esm",
					"status":         "published",
					"version":        tablesVer,
					"minHostVersion": "0.10.0",
					"name":           map[string]string{"en": "Tables Pro", "zh-CN": "多维表格旗舰"},
					"artifacts": map[string]any{
						"fdbpkg": map[string]any{
							"url":       srv.URL + "/pkg/plugin-tables-pro.fdbpkg",
							"sha256":    sha256HexBytes(pkg),
							"sizeBytes": len(pkg),
						},
					},
				},
				{
					"schemaVersion":  "fdbase.registry.entry/v1",
					"slug":           "ext-future-host",
					"id":             "fdbase.ext-future-host",
					"species":        "plugin",
					"tier":           "tier1.5",
					"renderMode":     "trusted_esm",
					"status":         "published",
					"version":        "2.0.0",
					"minHostVersion": "99.0.0",
					"name":           map[string]string{"en": "Future Host Only", "zh-CN": "高版本宿主插件"},
					"artifacts": map[string]any{
						"fdbpkg": map[string]any{
							"url":       srv.URL + "/pkg/plugin-tables-pro.fdbpkg",
							"sha256":    sha256HexBytes(pkg),
							"sizeBytes": len(pkg),
						},
					},
				},
				{
					"schemaVersion": "fdbase.registry.entry/v1",
					"slug":          "ext-yanked-bad",
					"id":            "fdbase.ext-yanked-bad",
					"species":       "plugin",
					"tier":          "tier1.5",
					"renderMode":    "trusted_esm",
					"status":        "published",
					"yanked":        true,
					"yankReason":    "CVE-2026-9999 revoked",
					"version":       "1.0.0",
					"name":          map[string]string{"en": "Yanked Plugin", "zh-CN": "已撤回插件"},
					"artifacts": map[string]any{
						"fdbpkg": map[string]any{
							"url":       srv.URL + "/pkg/plugin-tables-pro.fdbpkg",
							"sha256":    sha256HexBytes(pkg),
							"sizeBytes": len(pkg),
						},
					},
				},
			},
		}
		raw, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			t.Fatalf("marshal index: %v", err)
		}
		sigEnv, err := updater.SignManifest(raw, relPriv, cert, now)
		if err != nil {
			t.Fatalf("SignManifest index: %v", err)
		}
		mu.Lock()
		indexBytes = raw
		indexSig = sigEnv
		activePkg = pkg
		mu.Unlock()
	}

	restorePolicy := extensions.SetCatalogNetsecPolicyForTest(netsec.Policy{AllowLoopback: true, DisableProxy: true})
	t.Cleanup(restorePolicy)
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "false")
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", srv.URL+"/registry/index.json")
	t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", encodeEd25519SPKIPEM(t, rootPub))
	extensions.ResetCatalogCacheForTest()
	t.Cleanup(extensions.ResetCatalogCacheForTest)

	esmDir := filepath.Join(tk.DataDir, "trusted-esm")
	tk.ExtHandler.TrustedESM = extensions.NewTrustedESMStore(esmDir)
	tk.ExtHandler.TrustedESMRootKeys = []ed25519.PublicKey{rootPub}
	tk.ExtHandler.HostVersion = "0.10.0"

	// 1. Publish seq=10 with two-tier signature and verify incompatible minHostVersion & yanked entries fail closed.
	publishSignedIndex(10, now.Add(2*time.Hour), "1.0.0", pkgV1)

	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{
		"slug": "ext-future-host",
	})
	if resp.StatusCode != http.StatusUnprocessableEntity || !strings.Contains(string(raw), "INCOMPATIBLE_HOST_VERSION") {
		t.Fatalf("minHostVersion=99.0.0 expected 422 INCOMPATIBLE_HOST_VERSION, got %d: %s", resp.StatusCode, raw)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{
		"slug": "ext-yanked-bad",
	})
	if resp.StatusCode != http.StatusUnprocessableEntity || !strings.Contains(string(raw), "ENTRY_YANKED_OR_REVOKED") {
		t.Fatalf("yanked=true expected 422 ENTRY_YANKED_OR_REVOKED, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Install Tier 1.5 plugin-tables-pro v1.0.0 directly via /registry/install!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{
		"slug": "plugin-tables-pro",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Tier 1.5 /registry/install v1.0.0 expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Verify ui-manifest exposes trusted_esm entry and serves active digest.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /ui-manifest expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var uiMan httpx.UIManifestPayload
	if err := json.Unmarshal(raw, &uiMan); err != nil {
		t.Fatalf("decode ui-manifest: %v", err)
	}
	if len(uiMan.TrustedESM) != 1 || uiMan.TrustedESM[0].PluginID != "plugin-tables-pro" {
		t.Fatalf("expected plugin-tables-pro in ui-manifest.trusted_esm, got %+v", uiMan.TrustedESM)
	}
	shaV1 := uiMan.TrustedESM[0].SHA256
	assetResp1, assetRaw1 := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/trusted-esm/plugin-tables-pro/"+shaV1+"/index.mjs", nil)
	if assetResp1.StatusCode != http.StatusOK || !strings.Contains(string(assetRaw1), "v1.0.0") {
		t.Fatalf("expected active v1.0.0 asset 200, got %d: %s", assetResp1.StatusCode, assetRaw1)
	}

	// 3. Upgrade to seq=11 (v1.1.0) -> verify old <shaV1> returns 404 and old bundle directory is GC'd!
	publishSignedIndex(11, now.Add(2*time.Hour), "1.1.0", pkgV2)
	extensions.InvalidateCatalogSnapshotKeepSeqForTest()

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{
		"slug": "plugin-tables-pro",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Tier 1.5 /registry/install v1.1.0 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	_, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	_ = json.Unmarshal(raw, &uiMan)
	shaV2 := uiMan.TrustedESM[0].SHA256
	if shaV2 == "" || shaV2 == shaV1 {
		t.Fatalf("expected new sha256 on v1.1.0 upgrade, got shaV1=%s shaV2=%s", shaV1, shaV2)
	}
	oldAssetResp, _ := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/trusted-esm/plugin-tables-pro/"+shaV1+"/index.mjs", nil)
	if oldAssetResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected stale shaV1 asset to return 404, got %d", oldAssetResp.StatusCode)
	}
	if _, statErr := os.Stat(filepath.Join(esmDir, "plugin-tables-pro", shaV1)); !os.IsNotExist(statErr) {
		t.Fatalf("expected stale shaV1 directory to be garbage-collected on disk, statErr=%v", statErr)
	}

	// 4. Anti-Rollback (seq=9 < last_seen_seq=11) MUST fail closed (refusing to serve rolled-back remote entries).
	publishSignedIndex(9, now.Add(2*time.Hour), "1.0.0", pkgV1)
	extensions.InvalidateCatalogSnapshotKeepSeqForTest()
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{
		"slug": "plugin-tables-pro",
	})
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("expected rolled-back registry seq=9 < 11 to fail closed, but got 200: %s", raw)
	}

	// 5. Uninstall Tier 1.5 via /registry/uninstall cleans up ui-manifest.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/uninstall", map[string]any{
		"slug": "plugin-tables-pro",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Tier 1.5 /registry/uninstall expected 200, got %d: %s", resp.StatusCode, raw)
	}
	_, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	var uiManAfter httpx.UIManifestPayload
	_ = json.Unmarshal(raw, &uiManAfter)
	if len(uiManAfter.TrustedESM) != 0 {
		t.Fatalf("expected 0 trusted_esm plugins after uninstall, got %+v", uiManAfter.TrustedESM)
	}
}
