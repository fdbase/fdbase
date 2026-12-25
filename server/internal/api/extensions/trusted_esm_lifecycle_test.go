package extensions

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
)

const sampleTrustedESMTablesProManifest = `{
  "schemaVersion": "fdbase.ext/v2",
  "id": "fdbase.plugin-tables-pro",
  "slug": "plugin-tables-pro",
  "version": "1.0.0",
  "name": {
    "en": "Tables Pro Workbench",
    "zh-CN": "多维表格旗舰工作台"
  },
  "license": "Apache-2.0",
  "runtime": {
    "tier": "declarative",
    "transport": "none"
  },
  "hostSdkRange": ">=1.0.0 <2.0.0",
  "ui": {
    "renderMode": "trusted_esm",
    "hostSdkRange": ">=1.0.0 <2.0.0",
    "entry": "index.mjs",
    "platforms": ["web", "desktop"],
    "mobileFallback": "tone_ir_compact"
  },
  "provides": ["cap.tables.workbench/v1"],
  "declaredScopes": ["table:read", "table:write"],
  "uiSlots": [
    {
      "id": "tables-pro-workbench-route",
      "slot": "view.route",
      "renderMode": "trusted_esm",
      "hostSdkRange": ">=1.0.0 <2.0.0",
      "title": {"en": "Tables Pro Workbench", "zh-CN": "多维表格旗舰工作台"},
      "path": "/tables",
      "entry": "index.mjs",
      "props": {
        "table_extension_slots": [
          "table.fieldRenderer",
          "table.view",
          "table.recordSidebar",
          "table.dataSource"
        ]
      }
    }
  ]
}`

func signOfficialDoc(t *testing.T, pub ed25519.PublicKey, priv ed25519.PrivateKey, payload []byte) string {
	t.Helper()
	sig := ed25519.Sign(priv, payload)
	doc := extmanifest.OfficialSignatureDocument{
		Algorithm:    "ed25519",
		KeyID:        extmanifest.KeyIDFromEd25519PublicKey(pub),
		SignatureB64: base64.StdEncoding.EncodeToString(sig),
		SignedAt:     "2026-12-25T00:00:00Z",
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal sig doc: %v", err)
	}
	return string(raw)
}

func buildSignedTrustedESMFDBPkgB64(t *testing.T, pub ed25519.PublicKey, priv ed25519.PrivateKey, manifestJSON string, assets map[string][]byte, envelopeChecksums bool) string {
	t.Helper()
	files := map[string][]byte{
		"fdbase-extension.json": []byte(manifestJSON),
	}
	for k, v := range assets {
		files[k] = v
	}
	fileDigests := make(map[string]string, len(files))
	for k, v := range files {
		fileDigests[k] = sha256Hex(v)
	}
	var checksumsRaw []byte
	var err error
	if envelopeChecksums {
		checksumsRaw, err = json.Marshal(map[string]any{
			"algorithm": "sha256",
			"files":     fileDigests,
		})
	} else {
		checksumsRaw, err = json.Marshal(fileDigests)
	}
	if err != nil {
		t.Fatalf("marshal checksums: %v", err)
	}
	sigDoc := signOfficialDoc(t, pub, priv, checksumsRaw)

	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	writeEntry := func(name string, data []byte) {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o644,
			Size: int64(len(data)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("tar header %s: %v", name, err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatalf("tar write %s: %v", name, err)
		}
	}
	for k, v := range files {
		writeEntry(k, v)
	}
	writeEntry("checksums.json", checksumsRaw)
	writeEntry("signature.ed25519", []byte(sigDoc))
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func newTrustedESMTestRouter(t *testing.T, rootKeys []ed25519.PublicKey, authSvc *coreauth.Service) (*chi.Mux, *TrustedESMStore) {
	t.Helper()
	store := NewTrustedESMStore(t.TempDir())
	h := &Handler{
		Auth:               authSvc,
		TrustedESM:         store,
		TrustedESMRootKeys: rootKeys,
	}
	r := chi.NewRouter()
	h.RegisterRaw(r, nil)
	api := humachi.New(r, huma.DefaultConfig("Test Extensions", "0.3.0"))
	h.RegisterHuma(api)
	return r, store
}

func TestTrustedESMLifecycle_InstallUIManifestServeAndUninstall(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	r, store := newTrustedESMTestRouter(t, []ed25519.PublicKey{pub}, nil)

	// 0. Before install, ui-manifest returns empty trusted_esm array and baseline ETag.
	rec0 := httptest.NewRecorder()
	r.ServeHTTP(rec0, httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil))
	if rec0.Code != http.StatusOK {
		t.Fatalf("GET ui-manifest before install status=%d body=%s", rec0.Code, rec0.Body.String())
	}
	etagBefore := rec0.Header().Get("ETag")
	var manBefore httpx.UIManifestPayload
	if err := json.Unmarshal(rec0.Body.Bytes(), &manBefore); err != nil {
		t.Fatalf("decode ui-manifest: %v", err)
	}
	if len(manBefore.TrustedESM) != 0 {
		t.Fatalf("expected 0 trusted_esm plugins before install, got %+v", manBefore.TrustedESM)
	}

	// 1. Install signed JSON bundle via POST /api/v1/extensions/trusted-esm/install.
	sigDoc := signOfficialDoc(t, pub, priv, []byte(sampleTrustedESMTablesProManifest))
	installBody, _ := json.Marshal(map[string]any{
		"manifest_json": sampleTrustedESMTablesProManifest,
		"signature":     sigDoc,
		"assets": map[string]string{
			"index.mjs":  `import { createHost } from "@fdbase/shell-sdk"; export function activate() { return !!createHost; }`,
			"styles.css": `.tables-pro { display: grid; }`,
		},
	})
	reqInstall := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/trusted-esm/install", bytes.NewReader(installBody))
	reqInstall.Header.Set("Content-Type", "application/json")
	recInstall := httptest.NewRecorder()
	r.ServeHTTP(recInstall, reqInstall)
	if recInstall.Code != http.StatusOK {
		t.Fatalf("POST install status=%d body=%s", recInstall.Code, recInstall.Body.String())
	}

	var installResp struct {
		Plugin     TrustedESMPluginRecord `json:"plugin"`
		AssetCount int                    `json:"asset_count"`
	}
	if err := json.Unmarshal(recInstall.Body.Bytes(), &installResp); err != nil {
		t.Fatalf("decode install resp: %v", err)
	}
	if installResp.AssetCount != 2 {
		t.Fatalf("asset_count = %d, want 2", installResp.AssetCount)
	}
	if installResp.Plugin.PluginID != "plugin-tables-pro" || installResp.Plugin.Entry != "index.mjs" || !installResp.Plugin.OfficialSigned {
		t.Fatalf("unexpected plugin record: %+v", installResp.Plugin)
	}
	wantEntryURL := "/api/v1/ext/trusted-esm/plugin-tables-pro/" + installResp.Plugin.SHA256 + "/index.mjs"
	if installResp.Plugin.EntryURL != wantEntryURL {
		t.Fatalf("entry_url = %q, want %q", installResp.Plugin.EntryURL, wantEntryURL)
	}

	// 2. GET /api/v1/extensions/ui-manifest now exposes the verified trusted_esm descriptor with updated ETag.
	rec1 := httptest.NewRecorder()
	r.ServeHTTP(rec1, httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil))
	if rec1.Code != http.StatusOK {
		t.Fatalf("GET ui-manifest after install status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	etagAfter := rec1.Header().Get("ETag")
	if etagAfter == "" || etagAfter == etagBefore {
		t.Fatalf("expected ETag to change on install (before=%q, after=%q)", etagBefore, etagAfter)
	}
	var manAfter httpx.UIManifestPayload
	if err := json.Unmarshal(rec1.Body.Bytes(), &manAfter); err != nil {
		t.Fatalf("decode ui-manifest after install: %v", err)
	}
	if len(manAfter.TrustedESM) != 1 {
		t.Fatalf("expected 1 trusted_esm plugin, got %+v", manAfter.TrustedESM)
	}
	p := manAfter.TrustedESM[0]
	if p.PluginID != "plugin-tables-pro" || p.Version != "1.0.0" || p.SHA256 != installResp.Plugin.SHA256 ||
		p.Entry != "index.mjs" || p.EntryURL != wantEntryURL || p.SDKVersion != ">=1.0.0 <2.0.0" ||
		p.MobileFallback != "tone_ir_compact" || !p.OfficialSigned || p.RenderMode != "trusted_esm" {
		t.Fatalf("unexpected ui-manifest trusted_esm descriptor: %+v", p)
	}
	wantSlots := []string{"table.dataSource", "table.fieldRenderer", "table.recordSidebar", "table.view"}
	if !slices.Equal(p.Slots, wantSlots) {
		t.Fatalf("slots = %v, want %v", p.Slots, wantSlots)
	}

	// 3. Conditional ETag 304 check on ui-manifest.
	req304 := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	req304.Header.Set("If-None-Match", etagAfter)
	rec304 := httptest.NewRecorder()
	r.ServeHTTP(rec304, req304)
	if rec304.Code != http.StatusNotModified {
		t.Fatalf("ui-manifest If-None-Match status=%d, want 304", rec304.Code)
	}

	// 4. Fetching entry_url serves the verified immutable ESM asset.
	recAsset := httptest.NewRecorder()
	r.ServeHTTP(recAsset, httptest.NewRequest(http.MethodGet, p.EntryURL, nil))
	if recAsset.Code != http.StatusOK || !strings.Contains(recAsset.Body.String(), "@fdbase/shell-sdk") {
		t.Fatalf("GET %s failed: status=%d body=%s", p.EntryURL, recAsset.Code, recAsset.Body.String())
	}

	// 5. Tampering with entry.mjs on disk MUST hide the plugin fail-closed from ui-manifest.
	entryDiskPath := filepath.Join(store.BaseDir(), "plugin-tables-pro", p.SHA256, "index.mjs")
	origBytes, err := os.ReadFile(entryDiskPath)
	if err != nil {
		t.Fatalf("read disk entry: %v", err)
	}
	if err := os.WriteFile(entryDiskPath, []byte(`alert("tampered")`), 0o640); err != nil {
		t.Fatalf("tamper entry: %v", err)
	}
	recTamperedMan := httptest.NewRecorder()
	r.ServeHTTP(recTamperedMan, httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil))
	var manTampered httpx.UIManifestPayload
	_ = json.Unmarshal(recTamperedMan.Body.Bytes(), &manTampered)
	if len(manTampered.TrustedESM) != 0 {
		t.Fatalf("SECURITY FAILURE: tampered trusted_esm plugin leaked into ui-manifest: %+v", manTampered.TrustedESM)
	}
	// Restore original bytes before testing clean DELETE.
	_ = os.WriteFile(entryDiskPath, origBytes, 0o640)

	// 6. DELETE /api/v1/extensions/trusted-esm/{plugin_id} removes plugin cleanly.
	recDel := httptest.NewRecorder()
	r.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/api/v1/extensions/trusted-esm/plugin-tables-pro", nil))
	if recDel.Code != http.StatusOK {
		t.Fatalf("DELETE status=%d body=%s", recDel.Code, recDel.Body.String())
	}
	recAfterDel := httptest.NewRecorder()
	r.ServeHTTP(recAfterDel, httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil))
	var manAfterDel httpx.UIManifestPayload
	_ = json.Unmarshal(recAfterDel.Body.Bytes(), &manAfterDel)
	if len(manAfterDel.TrustedESM) != 0 {
		t.Fatalf("expected 0 trusted_esm plugins after DELETE, got %+v", manAfterDel.TrustedESM)
	}
	recAssetAfterDel := httptest.NewRecorder()
	r.ServeHTTP(recAssetAfterDel, httptest.NewRequest(http.MethodGet, p.EntryURL, nil))
	if recAssetAfterDel.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for deleted plugin asset, got %d", recAssetAfterDel.Code)
	}
	// Second DELETE returns 404.
	recDel2 := httptest.NewRecorder()
	r.ServeHTTP(recDel2, httptest.NewRequest(http.MethodDelete, "/api/v1/extensions/trusted-esm/plugin-tables-pro", nil))
	if recDel2.Code != http.StatusNotFound {
		t.Fatalf("second DELETE status=%d, want 404", recDel2.Code)
	}
}

func TestTrustedESMLifecycle_SignedArchiveBothChecksumFormatsAndSecurityRejections(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	roguePub, roguePriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate rogue key: %v", err)
	}

	r, _ := newTrustedESMTestRouter(t, []ed25519.PublicKey{pub}, nil)

	// 1. Valid .fdbpkg with {"algorithm":"sha256","files":{...}} envelope succeeds.
	for _, tc := range []struct {
		name     string
		envelope bool
	}{
		{"envelope_checksums", true},
		{"flat_checksums", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			archB64 := buildSignedTrustedESMFDBPkgB64(t, pub, priv, sampleTrustedESMTablesProManifest, map[string][]byte{
				"index.mjs": []byte(`export const ok = true;`),
			}, tc.envelope)
			body, _ := json.Marshal(map[string]any{"archive_b64": archB64})
			req := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/trusted-esm/install", bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("install %s status=%d body=%s", tc.name, rec.Code, rec.Body.String())
			}
		})
	}

	// 2. Reject unsigned bundle -> 403.
	unsignedBody, _ := json.Marshal(map[string]any{
		"manifest_json": sampleTrustedESMTablesProManifest,
		"assets":        map[string]string{"index.mjs": "export {};"},
	})
	reqUnsigned := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/trusted-esm/install", bytes.NewReader(unsignedBody))
	reqUnsigned.Header.Set("Content-Type", "application/json")
	recUnsigned := httptest.NewRecorder()
	r.ServeHTTP(recUnsigned, reqUnsigned)
	if recUnsigned.Code != http.StatusForbidden {
		t.Fatalf("unsigned bundle status=%d, want 403 (body=%s)", recUnsigned.Code, recUnsigned.Body.String())
	}

	// 3. Reject rogue/third-party Ed25519 signature -> 403.
	rogueSig := signOfficialDoc(t, roguePub, roguePriv, []byte(sampleTrustedESMTablesProManifest))
	rogueBody, _ := json.Marshal(map[string]any{
		"manifest_json": sampleTrustedESMTablesProManifest,
		"signature":     rogueSig,
		"assets":        map[string]string{"index.mjs": "export {};"},
	})
	reqRogue := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/trusted-esm/install", bytes.NewReader(rogueBody))
	reqRogue.Header.Set("Content-Type", "application/json")
	recRogue := httptest.NewRecorder()
	r.ServeHTTP(recRogue, reqRogue)
	if recRogue.Code != http.StatusForbidden {
		t.Fatalf("rogue signature status=%d, want 403 (body=%s)", recRogue.Code, recRogue.Body.String())
	}

	// 4. Reject unsafe asset filename (path traversal / slash / disallowed .html) -> 400.
	validSig := signOfficialDoc(t, pub, priv, []byte(sampleTrustedESMTablesProManifest))
	for _, badAsset := range []string{"../escape.js", "nested/index.mjs", "evil.html"} {
		badBody, _ := json.Marshal(map[string]any{
			"manifest_json": sampleTrustedESMTablesProManifest,
			"signature":     validSig,
			"assets": map[string]string{
				"index.mjs": "export {};",
				badAsset:    "bad",
			},
		})
		reqBad := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/trusted-esm/install", bytes.NewReader(badBody))
		reqBad.Header.Set("Content-Type", "application/json")
		recBad := httptest.NewRecorder()
		r.ServeHTTP(recBad, reqBad)
		if recBad.Code != http.StatusBadRequest {
			t.Fatalf("bad asset %q status=%d, want 400 (body=%s)", badAsset, recBad.Code, recBad.Body.String())
		}
	}

	// 5. Reject non-admin user when Auth is enabled -> 403.
	rAuthed, _ := newTrustedESMTestRouter(t, []ed25519.PublicKey{pub}, &coreauth.Service{})
	memberCtx := coreauth.WithPrincipal(context.Background(), coreauth.Principal{
		User: coreauth.User{ID: "u-member", Role: coreauth.RoleMember, Status: coreauth.StatusActive},
	})
	reqMember := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/trusted-esm/install", bytes.NewReader(unsignedBody)).WithContext(memberCtx)
	reqMember.Header.Set("Content-Type", "application/json")
	recMember := httptest.NewRecorder()
	rAuthed.ServeHTTP(recMember, reqMember)
	if recMember.Code != http.StatusForbidden {
		t.Fatalf("member install status=%d, want 403 (body=%s)", recMember.Code, recMember.Body.String())
	}
	reqMemberDel := httptest.NewRequest(http.MethodDelete, "/api/v1/extensions/trusted-esm/plugin-tables-pro", nil).WithContext(memberCtx)
	recMemberDel := httptest.NewRecorder()
	rAuthed.ServeHTTP(recMemberDel, reqMemberDel)
	if recMemberDel.Code != http.StatusForbidden {
		t.Fatalf("member delete status=%d, want 403 (body=%s)", recMemberDel.Code, recMemberDel.Body.String())
	}
}
