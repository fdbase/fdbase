package extensions_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/api/extensions"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/supervisor"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type mockBuiltinToggler struct {
	mu       sync.Mutex
	enabled  map[string]bool
	history  []string
}

func newMockBuiltinToggler(initial map[string]bool) *mockBuiltinToggler {
	cp := make(map[string]bool, len(initial))
	for k, v := range initial {
		cp[k] = v
	}
	return &mockBuiltinToggler{enabled: cp}
}

func (m *mockBuiltinToggler) EnableBuiltinModule(_ context.Context, slug string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.enabled[slug] = true
	m.history = append(m.history, "+"+slug)
	return nil
}

func (m *mockBuiltinToggler) DisableBuiltinModule(_ context.Context, slug string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.enabled[slug] = false
	m.history = append(m.history, "-"+slug)
	return nil
}

func (m *mockBuiltinToggler) IsBuiltinModuleEnabled(_ context.Context, slug string) (bool, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.enabled[slug]
	return v, ok
}

func buildFitoutTestPackage(t *testing.T, kp *fitout.KeyPair, slug, version string, requiresPlugins []string) []byte {
	t.Helper()
	srcDir := t.TempDir()
	spec := fitout.Spec{
		SchemaVersion:   fitout.SpecSchemaVersion,
		Slug:            slug,
		Version:         version,
		Name:            fitout.LocalizedText{EN: "Template " + slug, ZH: "模板 " + slug},
		RequiresPlugins: requiresPlugins,
		Defaults:        map[string]any{"welcome": true, "slug": slug},
	}
	specRaw, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		t.Fatalf("marshal fitout spec: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, fitout.SpecFileName), specRaw, 0o644); err != nil {
		t.Fatalf("write fitout.json: %v", err)
	}
	var out bytes.Buffer
	var opts fitout.PackOptions
	if kp != nil {
		opts.PrivateKey = kp.PrivateKey
		opts.KeyID = kp.KeyID
	}
	if _, err := fitout.PackDir(srcDir, &out, opts); err != nil {
		t.Fatalf("fitout.PackDir: %v", err)
	}
	return out.Bytes()
}

func encodeEd25519SPKIPEM(t *testing.T, pub ed25519.PublicKey) string {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func sha256HexBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func TestRegistryRoutes_OfflinePresetsFallbackAndModeFilter(t *testing.T) {
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "true")
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", "")
	extensions.ResetCatalogCacheForTest()
	t.Cleanup(extensions.ResetCatalogCacheForTest)

	tk := testkernel.NewTestKernel(t)

	// 1. All presets returned from built-in offline fallback (4 official presets).
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/presets", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /presets expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var allRes struct {
		Items []extensions.PresetCatalogItem `json:"items"`
	}
	if err := json.Unmarshal(raw, &allRes); err != nil {
		t.Fatalf("unmarshal /presets: %v", err)
	}
	if len(allRes.Items) != 4 {
		t.Fatalf("expected 4 offline built-in presets, got %d", len(allRes.Items))
	}
	for _, it := range allRes.Items {
		if it.Source != "builtin_fallback" {
			t.Fatalf("expected source=builtin_fallback for %s, got %q", it.ID, it.Source)
		}
		if it.Name["en"] == "" || it.Name["zh-CN"] == "" {
			t.Fatalf("preset %s missing bilingual name: %+v", it.ID, it.Name)
		}
	}

	// 2. Mode filter ?mode=opc returns 2 opc presets; ?mode=enterprise returns 2 enterprise presets.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/presets?mode=opc", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /presets?mode=opc expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var opcRes struct {
		Items []extensions.PresetCatalogItem `json:"items"`
	}
	_ = json.Unmarshal(raw, &opcRes)
	if len(opcRes.Items) != 2 {
		t.Fatalf("expected 2 opc presets, got %d", len(opcRes.Items))
	}
	for _, it := range opcRes.Items {
		if it.Mode != "opc" {
			t.Fatalf("expected mode=opc, got %q", it.Mode)
		}
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/presets?mode=enterprise", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /presets?mode=enterprise expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var entRes struct {
		Items []extensions.PresetCatalogItem `json:"items"`
	}
	_ = json.Unmarshal(raw, &entRes)
	if len(entRes.Items) != 2 {
		t.Fatalf("expected 2 enterprise presets, got %d", len(entRes.Items))
	}

	// 3. Invalid mode rejected with 400.
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/presets?mode=invalid", nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("GET /presets?mode=invalid expected 400, got %d", resp.StatusCode)
	}
}

func TestRegistryInstallAndPresetApply_KahnOrderTamperSSRFAndDataPreservation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX script test requires Unix")
	}

	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Generate Ed25519 keys for registry index signing & package signing.
	regPub, regPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey registry: %v", err)
	}
	pkgKP, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair package: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	suffix := hex.EncodeToString(rnd[:])
	pluginBaseSlug := "ext-reg-base-" + suffix
	pluginMidSlug := "ext-reg-mid-" + suffix
	templateSlug := "tpl-reg-app-" + suffix
	themeSlug := "theme-reg-lite-" + suffix
	schemaBase := "app_reg_base_" + suffix
	roleBase := "role_" + schemaBase

	t.Cleanup(func() {
		cCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = tk.Pool.Exec(cCtx, `DROP SCHEMA IF EXISTS `+schemaBase+` CASCADE`)
		_, _ = tk.Pool.Exec(cCtx, `DROP ROLE IF EXISTS `+roleBase)
	})

	archKey := runtime.GOOS + "-" + runtime.GOARCH
	pkgBaseBytes := buildSupervisorTestPackage(t, pkgKP, pluginBaseSlug, runtime.GOOS, runtime.GOARCH, schemaBase, "#!/bin/sh\nsleep 30\n")
	pkgMidBytes := buildSupervisorTestPackage(t, pkgKP, pluginMidSlug, runtime.GOOS, runtime.GOARCH, "", "#!/bin/sh\nsleep 30\n")
	tplBytes := buildFitoutTestPackage(t, pkgKP, templateSlug, "1.0.0", []string{pluginMidSlug})
	themeBytes := buildFitoutTestPackage(t, pkgKP, themeSlug, "1.0.0", nil)
	tamperedBytes := append([]byte(nil), pkgMidBytes...)
	tamperedBytes[len(tamperedBytes)-1] ^= 0xFF

	var srvURL string
	var indexBytes []byte
	var indexSig []byte
	var mu sync.RWMutex

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.RLock()
		idx := indexBytes
		sig := indexSig
		mu.RUnlock()
		switch r.URL.Path {
		case "/registry/index.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(idx)
		case "/registry/index.json.sig":
			_, _ = w.Write(sig)
		case "/pkg/" + pluginBaseSlug + ".fdbpkg":
			_, _ = w.Write(pkgBaseBytes)
		case "/pkg/" + pluginMidSlug + ".fdbpkg":
			_, _ = w.Write(pkgMidBytes)
		case "/pkg/tampered.fdbpkg":
			_, _ = w.Write(tamperedBytes)
		case "/pkg/" + templateSlug + ".fdbpkg":
			_, _ = w.Write(tplBytes)
		case "/pkg/" + themeSlug + ".fdbpkg":
			_, _ = w.Write(themeBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	indexDoc := map[string]any{
		"schemaVersion": "fdbase.registry.index/v1",
		"plugins": []map[string]any{
			{
				"schemaVersion": "fdbase.registry.entry/v1",
				"slug":          pluginBaseSlug,
				"id":            "fdbase." + pluginBaseSlug,
				"species":       "plugin",
				"category":      "tool",
				"tier":          "tier2",
				"status":        "published",
				"version":       "1.0.0",
				"name":          map[string]string{"en": "Base Plugin", "zh-CN": "基础插件"},
				"description":   map[string]string{"en": "Base dependency", "zh-CN": "基础依赖"},
				"artifacts": map[string]any{
					"fdbpkg": map[string]any{
						archKey: map[string]any{
							"url":       srvURL + "/pkg/" + pluginBaseSlug + ".fdbpkg",
							"sha256":    sha256HexBytes(pkgBaseBytes),
							"sizeBytes": len(pkgBaseBytes),
						},
					},
				},
			},
			{
				"schemaVersion":   "fdbase.registry.entry/v1",
				"slug":            pluginMidSlug,
				"id":              "fdbase." + pluginMidSlug,
				"species":         "plugin",
				"category":        "tool",
				"tier":            "tier2",
				"status":          "published",
				"version":         "1.0.0",
				"requiresPlugins": []string{pluginBaseSlug},
				"name":            map[string]string{"en": "Mid Plugin", "zh-CN": "中间插件"},
				"description":     map[string]string{"en": "Depends on base", "zh-CN": "依赖基础插件"},
				"artifacts": map[string]any{
					"fdbpkg": map[string]any{
						archKey: map[string]any{
							"url":       srvURL + "/pkg/" + pluginMidSlug + ".fdbpkg",
							"sha256":    sha256HexBytes(pkgMidBytes),
							"sizeBytes": len(pkgMidBytes),
						},
					},
				},
			},
			{
				"schemaVersion": "fdbase.registry.entry/v1",
				"slug":          "ext-tampered",
				"id":            "fdbase.ext-tampered",
				"species":       "plugin",
				"category":      "tool",
				"tier":          "tier2",
				"status":        "published",
				"version":       "1.0.0",
				"name":          map[string]string{"en": "Tampered", "zh-CN": "篡改包"},
				"artifacts": map[string]any{
					"fdbpkg": map[string]any{
						archKey: map[string]any{
							"url":       srvURL + "/pkg/tampered.fdbpkg",
							"sha256":    sha256HexBytes(pkgMidBytes), // expected != actual!
							"sizeBytes": len(tamperedBytes),
						},
					},
				},
			},
			{
				"schemaVersion":   "fdbase.registry.entry/v1",
				"slug":            "ext-cycle-a",
				"id":              "fdbase.ext-cycle-a",
				"species":         "plugin",
				"category":        "tool",
				"tier":            "tier2",
				"status":          "published",
				"version":         "1.0.0",
				"requiresPlugins": []string{"ext-cycle-b"},
				"name":            map[string]string{"en": "Cycle A", "zh-CN": "循环A"},
				"artifacts": map[string]any{
					"fdbpkg": map[string]any{
						archKey: map[string]any{
							"url":       srvURL + "/pkg/" + pluginBaseSlug + ".fdbpkg",
							"sha256":    sha256HexBytes(pkgBaseBytes),
							"sizeBytes": len(pkgBaseBytes),
						},
					},
				},
			},
			{
				"schemaVersion":   "fdbase.registry.entry/v1",
				"slug":            "ext-cycle-b",
				"id":              "fdbase.ext-cycle-b",
				"species":         "plugin",
				"category":        "tool",
				"tier":            "tier2",
				"status":          "published",
				"version":         "1.0.0",
				"requiresPlugins": []string{"ext-cycle-a"},
				"name":            map[string]string{"en": "Cycle B", "zh-CN": "循环B"},
				"artifacts": map[string]any{
					"fdbpkg": map[string]any{
						archKey: map[string]any{
							"url":       srvURL + "/pkg/" + pluginMidSlug + ".fdbpkg",
							"sha256":    sha256HexBytes(pkgMidBytes),
							"sizeBytes": len(pkgMidBytes),
						},
					},
				},
			},
			{
				"schemaVersion": "fdbase.registry.entry/v1",
				"slug":          "ext-ssrf-meta",
				"id":            "fdbase.ext-ssrf-meta",
				"species":       "plugin",
				"category":      "tool",
				"tier":          "tier2",
				"status":        "published",
				"version":       "1.0.0",
				"name":          map[string]string{"en": "SSRF Metadata", "zh-CN": "SSRF测试"},
				"artifacts": map[string]any{
					"fdbpkg": map[string]any{
						archKey: map[string]any{
							"url":       "http://169.254.169.254/latest/meta-data/evil.fdbpkg",
							"sha256":    sha256HexBytes(pkgBaseBytes),
							"sizeBytes": len(pkgBaseBytes),
						},
					},
				},
			},
		},
		"templates": []map[string]any{
			{
				"schemaVersion":   "fdbase.registry.entry/v1",
				"slug":            templateSlug,
				"id":              "fdbase." + templateSlug,
				"species":         "template",
				"tier":            "tier1",
				"status":          "published",
				"version":         "1.0.0",
				"requiresPlugins": []string{pluginMidSlug},
				"name":            map[string]string{"en": "Demo Template", "zh-CN": "示例模板"},
				"description":     map[string]string{"en": "Depends on mid->base", "zh-CN": "依赖中间和基础插件"},
				"artifacts": map[string]any{
					"fdbpkg": map[string]any{
						"url":       srvURL + "/pkg/" + templateSlug + ".fdbpkg",
						"sha256":    sha256HexBytes(tplBytes),
						"sizeBytes": len(tplBytes),
					},
				},
			},
		},
		"themes": []map[string]any{
			{
				"schemaVersion": "fdbase.registry.entry/v1",
				"slug":          themeSlug,
				"id":            "fdbase." + themeSlug,
				"species":       "theme",
				"tier":          "tier1",
				"scope":         "both",
				"status":        "published",
				"version":       "1.0.0",
				"name":          map[string]string{"en": "Demo Theme", "zh-CN": "示例主题"},
				"artifacts": map[string]any{
					"fdbpkg": map[string]any{
						"url":       srvURL + "/pkg/" + themeSlug + ".fdbpkg",
						"sha256":    sha256HexBytes(themeBytes),
						"sizeBytes": len(themeBytes),
					},
				},
			},
		},
		"presets": []map[string]any{
			{
				"schemaVersion": "fdbase.registry.preset/v1",
				"id":            "preset-kahn-e2e",
				"version":       "1.0.0",
				"mode":          "enterprise",
				"name":          map[string]string{"en": "E2E Preset", "zh-CN": "端到端预设"},
				"description":   map[string]string{"en": "Tests preset dry-run and apply", "zh-CN": "测试预设预演与应用"},
				"builtin_modules": map[string]any{
					"enable":  []string{"kb", "tables", "workflows"},
					"disable": []string{"meetings"},
				},
				"plugins":   []string{pluginMidSlug},
				"templates": []string{templateSlug},
				"theme":     themeSlug,
			},
		},
	}

	rawIdx, err := json.MarshalIndent(indexDoc, "", "  ")
	if err != nil {
		t.Fatalf("marshal indexDoc: %v", err)
	}
	sigRaw := ed25519.Sign(regPriv, rawIdx)
	mu.Lock()
	indexBytes = rawIdx
	indexSig = []byte(base64.StdEncoding.EncodeToString(sigRaw) + "\n")
	mu.Unlock()

	restorePolicy := extensions.SetCatalogNetsecPolicyForTest(netsec.Policy{AllowLoopback: true, DisableProxy: true})
	t.Cleanup(restorePolicy)
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "false")
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", srvURL+"/registry/index.json")
	t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", encodeEd25519SPKIPEM(t, regPub))
	extensions.ResetCatalogCacheForTest()
	t.Cleanup(extensions.ResetCatalogCacheForTest)

	sup := supervisor.New(supervisor.Config{
		PluginsDir:          filepath.Join(tk.DataDir, "runtime", "plugins"),
		LocalExecEnabled:    true,
		RequireDualUID:      false,
		HostDatabaseURL:     tk.DSN,
		TrustedPublicKeys:   []ed25519.PublicKey{pkgKP.PublicKey},
		RequireSignature:    true,
		TokenIssuer:         supervisor.NewAuthTokenIssuer(tk.Auth),
		SchemaIsolator:      supervisor.NewPGSchemaIsolator(tk.ExtHandler.OverlayStore, tk.Pool, tk.DSN),
		WirePeers:           supervisor.NewWireHubPeerController(tk.WireHub),
		GracefulStopTimeout: 250 * time.Millisecond,
		HealthStartupGrace:  time.Hour,
	})
	t.Cleanup(func() { _ = sup.Close(context.Background()) })

	var uiEventsMu sync.Mutex
	var uiEvents []string
	var busUIEvents []string
	if tk.ExtHandler.Container != nil && tk.ExtHandler.Container.Events() != nil {
		subID := tk.ExtHandler.Container.Events().Subscribe("", "ui_manifest_changed", func(_ context.Context, evt *extsdk.DomainEvent) error {
			uiEventsMu.Lock()
			busUIEvents = append(busUIEvents, evt.Type)
			uiEventsMu.Unlock()
			return nil
		})
		t.Cleanup(func() { tk.ExtHandler.Container.Events().Unsubscribe(subID) })
	}
	tk.ExtHandler.DeployMode = config.DeployModeDocker
	tk.ExtHandler.FitoutTrustedPublicKeys = []ed25519.PublicKey{pkgKP.PublicKey}
	tk.ExtHandler.AllowUnsignedFitout = false
	tk.ExtHandler.PluginSupervisor = sup
	tk.ExtHandler.OnUIManifestChanged = func(_ context.Context, reason string, slugs []string) {
		uiEventsMu.Lock()
		uiEvents = append(uiEvents, reason+":"+strings.Join(slugs, ","))
		uiEventsMu.Unlock()
	}

	// 1. Verify GET /api/v1/extensions/catalog serializes requires_plugins without dropping it!
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/catalog", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /catalog expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if !strings.Contains(string(raw), `"requires_plugins":["`+pluginMidSlug+`"]`) {
		t.Fatalf("expected requires_plugins in /catalog response, got: %s", string(raw))
	}

	// 2. RBAC: Member user and Owner PAT MUST be rejected with 403.
	member := tk.CreateUser(t, "reg-member", "regmember@test.local", "StrongPass!123", auth.RoleMember)
	resp, _ = tk.AuthRequest(t, member, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{"slug": pluginBaseSlug})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("member registry/install expected 403, got %d", resp.StatusCode)
	}
	ownerPAT, err := tk.Auth.CreateAPIToken(ctx, tk.Owner.User, "pat-reg", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken: %v", err)
	}
	patBody, _ := json.Marshal(map[string]any{"slug": pluginBaseSlug})
	patReq, _ := http.NewRequest(http.MethodPost, tk.Server.URL+"/api/v1/extensions/registry/install", bytes.NewReader(patBody))
	patReq.Header.Set("Content-Type", "application/json")
	patReq.Header.Set("Authorization", "Bearer "+ownerPAT.RawToken)
	patResp, err := tk.Server.Client().Do(patReq)
	if err != nil {
		t.Fatalf("PAT install req: %v", err)
	}
	_, _ = io.ReadAll(patResp.Body)
	_ = patResp.Body.Close()
	if patResp.StatusCode != http.StatusForbidden {
		t.Fatalf("PAT registry/install expected 403, got %d", patResp.StatusCode)
	}

	// 3. Cyclic dependency MUST be rejected with 400 CYCLIC_DEPENDENCY.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{
		"slug": "ext-cycle-a",
	})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(raw), "CYCLIC_DEPENDENCY") {
		t.Fatalf("cyclic dependency expected 400 CYCLIC_DEPENDENCY, got %d: %s", resp.StatusCode, raw)
	}

	// 4. SHA-256 tamper MUST be rejected with 400 CHECKSUM_MISMATCH.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{
		"slug": "ext-tampered",
	})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(raw), "CHECKSUM_MISMATCH") {
		t.Fatalf("tampered artifact expected 400 CHECKSUM_MISMATCH, got %d: %s", resp.StatusCode, raw)
	}

	// 5. SSRF metadata IP (169.254.169.254) MUST be blocked with 400 SSRF_BLOCKED even when AllowLoopback=true!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{
		"slug": "ext-ssrf-meta",
	})
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(raw), "SSRF_BLOCKED") {
		t.Fatalf("SSRF metadata URL expected 400 SSRF_BLOCKED, got %d: %s", resp.StatusCode, raw)
	}

	// 6. Preset dry_run=true returns human-readable plan (Kahn order: base -> mid -> template) with ZERO mutation!
	toggler := newMockBuiltinToggler(map[string]bool{
		"kb":        true,
		"tables":    false,
		"workflows": false,
		"meetings":  true,
	})
	tk.ExtHandler.BuiltinToggler = toggler

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/presets/apply", map[string]any{
		"preset_id": "preset-kahn-e2e",
		"dry_run":   true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("presets/apply dry_run expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var dryRes struct {
		DryRun  bool                       `json:"dry_run"`
		Applied bool                       `json:"applied"`
		Plan    extensions.PresetApplyPlan `json:"plan"`
	}
	if err := json.Unmarshal(raw, &dryRes); err != nil {
		t.Fatalf("unmarshal dry_run: %v", err)
	}
	if !dryRes.DryRun || dryRes.Applied {
		t.Fatalf("expected dry_run=true applied=false, got %+v", dryRes)
	}
	wantOrder := []string{pluginBaseSlug, pluginMidSlug, templateSlug}
	if strings.Join(dryRes.Plan.InstallOrder, ",") != strings.Join(wantOrder, ",") {
		t.Fatalf("expected Kahn install_order=%v, got %v", wantOrder, dryRes.Plan.InstallOrder)
	}
	if len(dryRes.Plan.EnableBuiltinModules) != 2 || len(dryRes.Plan.DisableBuiltinModules) != 1 {
		t.Fatalf("unexpected builtin diff in dry_run plan: enable=%v disable=%v", dryRes.Plan.EnableBuiltinModules, dryRes.Plan.DisableBuiltinModules)
	}
	if dryRes.Plan.Summary["en"] == "" || dryRes.Plan.Summary["zh-CN"] == "" {
		t.Fatalf("expected bilingual summary in dry_run plan: %+v", dryRes.Plan.Summary)
	}
	// Verify zero side effects from dry_run!
	if _, ok := sup.Get(pluginBaseSlug); ok {
		t.Fatalf("dry_run must not install plugin %s", pluginBaseSlug)
	}

	// 7. Preset apply with BuiltinToggler == nil MUST record skipped_builtin and NOT crash!
	tk.ExtHandler.BuiltinToggler = nil
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/presets/apply", map[string]any{
		"preset_id": "preset-kahn-e2e",
		"dry_run":   false,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("presets/apply (nil toggler) expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var applyRes struct {
		Applied         bool                               `json:"applied"`
		SkippedBuiltin  []string                           `json:"skipped_builtin"`
		Installed       []extensions.RegistryInstalledStep `json:"installed"`
		ThemeApplied    string                             `json:"theme_applied"`
	}
	if err := json.Unmarshal(raw, &applyRes); err != nil {
		t.Fatalf("unmarshal applyRes: %v", err)
	}
	if !applyRes.Applied || len(applyRes.SkippedBuiltin) != 4 {
		t.Fatalf("expected applied=true and 4 skipped_builtin when toggler is nil, got %+v", applyRes)
	}
	if len(applyRes.Installed) < 4 || applyRes.Installed[0].Slug != pluginBaseSlug || applyRes.Installed[1].Slug != pluginMidSlug || applyRes.Installed[2].Slug != templateSlug {
		t.Fatalf("expected Kahn install sequence [%s, %s, %s, %s], got %+v", pluginBaseSlug, pluginMidSlug, templateSlug, themeSlug, applyRes.Installed)
	}
	if applyRes.ThemeApplied != themeSlug {
		t.Fatalf("expected theme_applied=%q, got %q", themeSlug, applyRes.ThemeApplied)
	}

	// 8. Re-apply with BuiltinToggler injected -> enables/disables built-in modules cleanly and marks packages already_installed!
	tk.ExtHandler.BuiltinToggler = toggler
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/presets/apply", map[string]any{
		"preset_id": "preset-kahn-e2e",
		"dry_run":   false,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("presets/apply (with toggler) expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if enabled, _ := toggler.IsBuiltinModuleEnabled(ctx, "workflows"); !enabled {
		t.Fatalf("expected workflows enabled by BuiltinToggler")
	}
	if enabled, _ := toggler.IsBuiltinModuleEnabled(ctx, "meetings"); enabled {
		t.Fatalf("expected meetings disabled by BuiltinToggler")
	}

	// 9. Verify Uninstall NEVER drops database tables in app_<slug> schema (ADR-0014 data sovereignty redline)!
	// Create a real table and row inside app_<slug> schema, then uninstall via POST /api/v1/extensions/registry/uninstall.
	if _, err := tk.Pool.Exec(ctx, `CREATE TABLE `+schemaBase+`.user_records (id INT PRIMARY KEY, label TEXT)`); err != nil {
		t.Fatalf("create table in %s: %v", schemaBase, err)
	}
	if _, err := tk.Pool.Exec(ctx, `INSERT INTO `+schemaBase+`.user_records (id, label) VALUES (1, 'keep-me')`); err != nil {
		t.Fatalf("insert row in %s: %v", schemaBase, err)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/uninstall", map[string]any{
		"slug": pluginBaseSlug,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"schema_preserved":true`) {
		t.Fatalf("registry/uninstall tier2 expected 200 schema_preserved=true, got %d: %s", resp.StatusCode, raw)
	}

	// Confirm the table and data inside app_<slug> STILL EXIST intact!
	var preservedLabel string
	if err := tk.Pool.QueryRow(ctx, `SELECT label FROM `+schemaBase+`.user_records WHERE id = 1`).Scan(&preservedLabel); err != nil {
		t.Fatalf("DATA LOSS VIOLATION: table/row in %s was dropped on uninstall: %v", schemaBase, err)
	}
	if preservedLabel != "keep-me" {
		t.Fatalf("unexpected preserved row value: %q", preservedLabel)
	}

	// Also uninstall Tier 1 Fit-Out template via POST /api/v1/extensions/registry/uninstall.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/uninstall", map[string]any{
		"slug": templateSlug,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"kind":"fitout"`) {
		t.Fatalf("registry/uninstall tier1 expected 200 kind=fitout, got %d: %s", resp.StatusCode, raw)
	}

	// 10. Re-install template via POST /api/v1/extensions/registry/install -> automatically resolves Kahn dep (base -> mid -> template)
	//     and re-installs missing pluginBaseSlug while skipping already-installed pluginMidSlug!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/registry/install", map[string]any{
		"slug": templateSlug,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("registry/install template with transitive deps expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var instOut struct {
		Slug         string                             `json:"slug"`
		InstallOrder []string                           `json:"install_order"`
		Steps        []extensions.RegistryInstalledStep `json:"steps"`
	}
	if err := json.Unmarshal(raw, &instOut); err != nil {
		t.Fatalf("unmarshal instOut: %v", err)
	}
	if strings.Join(instOut.InstallOrder, ",") != strings.Join(wantOrder, ",") {
		t.Fatalf("expected install_order=%v, got %v", wantOrder, instOut.InstallOrder)
	}
	if len(instOut.Steps) != 3 || instOut.Steps[0].Action != "installed" || instOut.Steps[1].Action != "already_installed" || instOut.Steps[2].Action != "installed" {
		t.Fatalf("unexpected transitive install steps: %+v", instOut.Steps)
	}

	// 11. Verify ui_manifest_changed notifications (both callback and Container EventBus) and audit_logs recorded.
	uiEventsMu.Lock()
	gotUIEvents := append([]string(nil), uiEvents...)
	gotBusEvents := append([]string(nil), busUIEvents...)
	uiEventsMu.Unlock()
	if len(gotUIEvents) < 3 {
		t.Fatalf("expected >= 3 ui_manifest_changed events (preset_applied, registry_uninstall, registry_install), got %v", gotUIEvents)
	}
	if tk.ExtHandler.Container != nil && len(gotBusEvents) < 3 {
		t.Fatalf("expected >= 3 ui_manifest_changed events on Container.Events(), got %v", gotBusEvents)
	}

	auditRes, err := tk.Audit.List(ctx, coreops.AuditListFilter{OrgID: tk.Org.ID, Limit: 50})
	if err != nil {
		t.Fatalf("Audit.List: %v", err)
	}
	seenActions := make(map[string]bool)
	for _, ev := range auditRes.Items {
		seenActions[ev.Action] = true
	}
	for _, want := range []string{"preset.applied", "registry.extension_installed", "registry.extension_uninstalled"} {
		if !seenActions[want] {
			t.Fatalf("missing required audit action %q (seen=%v)", want, seenActions)
		}
	}
}

func TestRegistryArtifactDownload_ProductionSSRFBlocksLoopbackAndPrivateIPs(t *testing.T) {
	// With default production policy (AllowLoopback=false, AllowPrivateLocal=false),
	// loopback, private RFC1918, cloud metadata, and plaintext HTTP are ALL fail-closed blocked.
	policy := netsec.Policy{DisableProxy: true}
	cases := []string{
		"http://127.0.0.1:8080/evil.fdbpkg",
		"https://127.0.0.1/evil.fdbpkg",
		"http://169.254.169.254/latest/meta-data/",
		"https://10.0.0.1/internal.fdbpkg",
		"http://github.com/fdbase/plugins/releases/download/v1.0.0/plain.fdbpkg",
	}
	for _, rawURL := range cases {
		_, _, err := extensions.DownloadVerifiedRegistryArtifactForTest(
			context.Background(),
			&extensions.RegistryArtifactFile{URL: rawURL},
			1024*1024,
			policy,
		)
		if err == nil || (!errors.Is(err, netsec.ErrSSRFBlocked) && !errors.Is(err, netsec.ErrInvalidURL)) {
			t.Fatalf("expected SSRF block for %s, got %v", rawURL, err)
		}
	}
}

type strictStage3ABuiltinToggler struct {
	mu      sync.Mutex
	allowed map[string]bool
	enabled map[string]bool
}

func newStrictStage3ABuiltinToggler() *strictStage3ABuiltinToggler {
	compiled := []string{
		"kb", "tables", "ontology", "connectors", "collab",
		"dev-studio", "workflows", "git-kb", "kb-connectors",
		"ext-refinery", "rag-pgvector", "channels",
	}
	allowed := make(map[string]bool, len(compiled))
	enabled := make(map[string]bool, len(compiled))
	for _, s := range compiled {
		allowed[s] = true
		enabled[s] = true
	}
	return &strictStage3ABuiltinToggler{allowed: allowed, enabled: enabled}
}

func (s *strictStage3ABuiltinToggler) EnableBuiltinModule(_ context.Context, slug string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.allowed[slug] {
		return errors.New("unknown or retired builtin module: " + slug)
	}
	s.enabled[slug] = true
	return nil
}

func (s *strictStage3ABuiltinToggler) DisableBuiltinModule(_ context.Context, slug string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.allowed[slug] {
		return errors.New("unknown or retired builtin module: " + slug)
	}
	s.enabled[slug] = false
	return nil
}

func (s *strictStage3ABuiltinToggler) IsBuiltinModuleEnabled(_ context.Context, slug string) (bool, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.allowed[slug] {
		return false, false
	}
	return s.enabled[slug], true
}

func TestBuiltinDefaultPresets_Stage3AAlignedDryRunAndApplyAllFour(t *testing.T) {
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "true")
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", "")
	extensions.ResetCatalogCacheForTest()
	t.Cleanup(extensions.ResetCatalogCacheForTest)

	retired := map[string]bool{
		"conversations": true,
		"meetings":      true,
		"mod-calendar":  true,
		"projects":      true,
		"agent-rooms":   true,
		"cloud-assets":  true,
	}
	presets := extensions.BuiltinDefaultPresets()
	if len(presets) != 4 {
		t.Fatalf("expected 4 builtin default presets, got %d", len(presets))
	}
	for _, p := range presets {
		for _, slug := range append(append([]string(nil), p.BuiltinModules.Enable...), p.BuiltinModules.Disable...) {
			if retired[slug] {
				t.Fatalf("preset %q still references retired Stage 3A/3B built-in module %q", p.ID, slug)
			}
		}
		if p.ID == "enterprise-collab-suite" {
			wantPlugins := []string{"workspace-hub-chat", "workspace-calendar", "workspace-meetings", "workspace-projects", "ext-approval-flow", "ext-pm"}
			if strings.Join(p.Plugins, ",") != strings.Join(wantPlugins, ",") {
				t.Fatalf("enterprise-collab-suite plugins = %v, want %v", p.Plugins, wantPlugins)
			}
		}
	}

	tk := testkernel.NewTestKernel(t)
	strictToggler := newStrictStage3ABuiltinToggler()
	tk.ExtHandler.BuiltinToggler = strictToggler

	// Verify BOTH dry_run=true and dry_run=false return 200 with zero errors for ALL 4 offline presets!
	for _, p := range presets {
		for _, dryRun := range []bool{true, false} {
			resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/presets/apply", map[string]any{
				"preset_id": p.ID,
				"dry_run":   dryRun,
			})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("POST /presets/apply (%s, dry_run=%v) expected 200, got %d: %s", p.ID, dryRun, resp.StatusCode, raw)
			}
			var out struct {
				PresetID       string   `json:"preset_id"`
				DryRun         bool     `json:"dry_run"`
				Applied        bool     `json:"applied"`
				SkippedBuiltin []string `json:"skipped_builtin"`
			}
			if err := json.Unmarshal(raw, &out); err != nil {
				t.Fatalf("decode preset apply (%s): %v", p.ID, err)
			}
			if out.PresetID != p.ID || out.DryRun != dryRun || out.Applied != !dryRun {
				t.Fatalf("unexpected preset apply output (%s, dry_run=%v): %+v", p.ID, dryRun, out)
			}
			if len(out.SkippedBuiltin) != 0 {
				t.Fatalf("expected 0 skipped_builtin for %s, got %v", p.ID, out.SkippedBuiltin)
			}
		}
	}

	// Verify online signed catalog with status="upcoming" workspace-* plugins also applies with 0 errors (skipped gracefully).
	regPub, regPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	indexDoc := map[string]any{
		"schemaVersion": "fdbase.registry.index/v1",
		"plugins": []map[string]any{
			{
				"schemaVersion": "fdbase.registry.entry/v1",
				"slug":          "workspace-hub-chat",
				"id":            "fdbase.workspace-hub-chat",
				"species":       "plugin",
				"category":      "workspace",
				"tier":          "tier2",
				"status":        "upcoming",
				"version":       "0.9.0",
				"name":          map[string]string{"en": "Workspace Hub Chat", "zh-CN": "协作对话"},
			},
			{
				"schemaVersion": "fdbase.registry.entry/v1",
				"slug":          "workspace-calendar",
				"id":            "fdbase.workspace-calendar",
				"species":       "plugin",
				"category":      "workspace",
				"tier":          "tier2",
				"status":        "upcoming",
				"version":       "0.9.0",
				"name":          map[string]string{"en": "Workspace Calendar", "zh-CN": "协作日历"},
			},
		},
		"presets": []map[string]any{
			{
				"schemaVersion": "fdbase.registry.preset/v1",
				"id":            "enterprise-collab-suite",
				"version":       "1.0.0",
				"mode":          "enterprise",
				"name":          map[string]string{"en": "Enterprise Collaboration Suite", "zh-CN": "企业团队协作台"},
				"description":   map[string]string{"en": "Collab suite", "zh-CN": "协作台"},
				"builtin_modules": map[string]any{
					"enable":  []string{"kb", "tables", "collab", "workflows", "channels", "dev-studio"},
					"disable": []string{},
				},
				"plugins":   []string{"workspace-hub-chat", "workspace-calendar"},
				"templates": []string{},
			},
		},
	}
	rawIdx, _ := json.Marshal(indexDoc)
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(regPriv, rawIdx)) + "\n"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/index.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(rawIdx)
		case "/index.json.sig":
			_, _ = w.Write([]byte(sig))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	restorePolicy := extensions.SetCatalogNetsecPolicyForTest(netsec.Policy{AllowLoopback: true, DisableProxy: true})
	t.Cleanup(restorePolicy)
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "false")
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", srv.URL+"/index.json")
	t.Setenv("FDBASE_REGISTRY_PUBLIC_KEY", encodeEd25519SPKIPEM(t, regPub))
	extensions.ResetCatalogCacheForTest()

	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/extensions/presets/apply", map[string]any{
		"preset_id": "enterprise-collab-suite",
		"dry_run":   false,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("online preset apply with upcoming plugins expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var onlineOut struct {
		Applied      bool                           `json:"applied"`
		SkippedItems []extensions.PresetSkippedItem `json:"skipped_items"`
	}
	if err := json.Unmarshal(raw, &onlineOut); err != nil {
		t.Fatalf("decode online preset apply: %v", err)
	}
	if !onlineOut.Applied || len(onlineOut.SkippedItems) != 2 {
		t.Fatalf("expected applied=true and 2 skipped upcoming items, got %+v", onlineOut)
	}
}
