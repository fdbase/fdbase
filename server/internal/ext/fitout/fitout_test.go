package fitout_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func buildSampleFitoutDir(t *testing.T, spec fitout.Spec, extraFiles map[string][]byte) string {
	t.Helper()
	dir := t.TempDir()
	rawSpec, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		t.Fatalf("marshal spec: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, fitout.SpecFileName), rawSpec, 0o644); err != nil {
		t.Fatalf("write fitout.json: %v", err)
	}
	for rel, content := range extraFiles {
		target := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(target, content, 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	return dir
}

func buildRawTarGz(t *testing.T, entries []struct {
	hdr  tar.Header
	body []byte
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		h := e.hdr
		if h.Typeflag == 0 {
			h.Typeflag = tar.TypeReg
		}
		if h.Typeflag == tar.TypeReg {
			h.Size = int64(len(e.body))
			if h.Mode == 0 {
				h.Mode = 0o644
			}
		}
		if err := tw.WriteHeader(&h); err != nil {
			t.Fatalf("write tar header %s: %v", h.Name, err)
		}
		if len(e.body) > 0 {
			if _, err := tw.Write(e.body); err != nil {
				t.Fatalf("write tar body %s: %v", h.Name, err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}
	return buf.Bytes()
}

func TestPackDir_DeterministicSHA256AndSigning(t *testing.T) {
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	if len(kp.KeyID) != 16 {
		t.Fatalf("expected 16-char KeyID, got %q", kp.KeyID)
	}

	parsedPub, err := fitout.ParsePublicKeyBase64(kp.PublicKeyB64)
	if err != nil || !bytes.Equal(parsedPub, kp.PublicKey) {
		t.Fatalf("ParsePublicKeyBase64 failed: %v", err)
	}
	parsedPriv, err := fitout.ParsePrivateKeyBase64(kp.PrivateKeyB64)
	if err != nil || !bytes.Equal(parsedPriv, kp.PrivateKey) {
		t.Fatalf("ParsePrivateKeyBase64 failed: %v", err)
	}
	if _, err := fitout.ParsePublicKeyBase64("not-valid-base64!!!"); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad pubkey b64, got %v", err)
	}
	if _, err := fitout.ParsePrivateKeyBase64("AAAA"); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for short privkey, got %v", err)
	}

	spec := fitout.Spec{
		SchemaVersion:    fitout.SpecSchemaVersion,
		Slug:             "acme-ops",
		Version:          "1.0.0",
		Name:             fitout.LocalizedText{EN: "Acme Ops", ZH: "Acme 运营套件"},
		StorageIsolation: fitout.StorageIsolationAppSchema,
		Defaults: map[string]any{
			"theme":  map[string]any{"accent": "#1155cc"},
			"prompt": "Acme v1.0",
		},
		Assets: fitout.FitoutAssets{
			Spaces:    []string{"ops-hq"},
			Tables:    []string{"tickets"},
			Workflows: []string{"triage"},
			Skills:    []string{"runbook"},
		},
	}
	dir := buildSampleFitoutDir(t, spec, map[string][]byte{
		"skills/runbook.md":   []byte("# Runbook\n"),
		".DS_Store":           []byte("ignored"),
		".env":                []byte("SECRET=ignored"),
		".git/HEAD":           []byte("ref: refs/heads/main"),
		"node_modules/a/b.js": []byte("ignored"),
		".gemini-task/x.md":   []byte("ignored"),
	})
	if err := os.Chmod(filepath.Join(dir, "skills", "runbook.md"), 0o755); err != nil {
		t.Fatalf("chmod: %v", err)
	}

	var buf1, buf2 bytes.Buffer
	fixedTime := time.Date(2026, 12, 24, 0, 0, 0, 0, time.UTC)
	res1, err := fitout.PackDir(dir, &buf1, fitout.PackOptions{
		PrivateKey: kp.PrivateKey,
		SignedAt:   fixedTime,
	})
	if err != nil {
		t.Fatalf("PackDir 1: %v", err)
	}
	res2, err := fitout.PackDir(dir, &buf2, fitout.PackOptions{
		PrivateKey: kp.PrivateKey,
		SignedAt:   fixedTime,
	})
	if err != nil {
		t.Fatalf("PackDir 2: %v", err)
	}
	if res1.SHA256 != res2.SHA256 || !bytes.Equal(buf1.Bytes(), buf2.Bytes()) {
		t.Fatalf("expected deterministic byte-identical .fdbpkg archives: sha1=%s sha2=%s", res1.SHA256, res2.SHA256)
	}
	if !res1.Signed || res1.KeyID != kp.KeyID || res1.FileCount != 2 {
		t.Fatalf("unexpected PackResult: %+v", res1)
	}

	extractDir := filepath.Join(t.TempDir(), "extracted")
	ext, err := fitout.InspectAndExtract(bytes.NewReader(buf1.Bytes()), fitout.ExtractOptions{
		DestDir:           extractDir,
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
	})
	if err != nil {
		t.Fatalf("InspectAndExtract: %v", err)
	}
	if ext.SHA256 != res1.SHA256 || !ext.SignatureVerified || ext.FileCount != 2 {
		t.Fatalf("unexpected ExtractedArchive: %+v", ext)
	}
	if _, err := os.Stat(filepath.Join(extractDir, "skills", "runbook.md")); err != nil {
		t.Fatalf("expected extracted file on disk: %v", err)
	}
	if _, exists := ext.Files[".env"]; exists {
		t.Fatalf(".env must never be packed")
	}

	resolvedSpec, defaults, err := fitout.ResolveArchiveSpec(ext)
	if err != nil {
		t.Fatalf("ResolveArchiveSpec: %v", err)
	}
	if resolvedSpec.Slug != "acme-ops" || resolvedSpec.SchemaName != "app_acme_ops" || defaults["prompt"] != "Acme v1.0" {
		t.Fatalf("unexpected resolved spec/defaults: %+v / %#v", resolvedSpec, defaults)
	}
}

func TestInspectAndExtract_SecurityHardening(t *testing.T) {
	// 1. Zip-slip (../evil.txt)
	zipSlip := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "../evil.txt"}, body: []byte("pwn")},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(zipSlip), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrUnsafePath) {
		t.Fatalf("zip-slip expected ErrUnsafePath, got %v", err)
	}

	// 2. Absolute path (/etc/passwd)
	absTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "/etc/passwd"}, body: []byte("root:x:0:0")},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(absTar), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrUnsafePath) {
		t.Fatalf("absolute path expected ErrUnsafePath, got %v", err)
	}

	// 3. Windows drive letter, backslash, NUL byte
	for _, badPath := range []string{"C:evil.txt", "dir\\file.txt", "bad\x00name.txt", ""} {
		if _, err := fitout.ValidateArchivePath(badPath); !errors.Is(err, fitout.ErrUnsafePath) {
			t.Fatalf("ValidateArchivePath(%q) expected ErrUnsafePath, got %v", badPath, err)
		}
	}

	// 4. Symlink, hardlink, FIFO device node
	for _, tf := range []byte{tar.TypeSymlink, tar.TypeLink, tar.TypeFifo} {
		badLink := buildRawTarGz(t, []struct {
			hdr  tar.Header
			body []byte
		}{
			{hdr: tar.Header{Name: "link", Typeflag: tf, Linkname: "/etc/passwd"}},
		})
		if _, err := fitout.InspectAndExtract(bytes.NewReader(badLink), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrUnsafePath) {
			t.Fatalf("typeflag %d expected ErrUnsafePath, got %v", tf, err)
		}
	}

	// 5. Gzip decompression bomb / oversized file
	bombPayload := bytes.Repeat([]byte("A"), 256*1024)
	bombTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "huge.bin"}, body: bombPayload},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(bombTar), fitout.ExtractOptions{
		MaxFileBytes:  4096,
		MaxTotalBytes: 8192,
	}); !errors.Is(err, fitout.ErrArchiveTooLarge) {
		t.Fatalf("oversized bomb expected ErrArchiveTooLarge, got %v", err)
	}

	// 6. Tampered payload byte failing checksums.json
	goodPayload := []byte("hello-world")
	sum := sha256.Sum256(goodPayload)
	checksums, _ := json.Marshal(map[string]string{"hello.txt": hex.EncodeToString(sum[:])})
	tamperedTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "hello.txt"}, body: []byte("hello-tampered")},
		{hdr: tar.Header{Name: fitout.ChecksumsFileName}, body: checksums},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(tamperedTar), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrChecksumMismatch) {
		t.Fatalf("tampered byte expected ErrChecksumMismatch, got %v", err)
	}

	// 7. Unlisted extra file failing checksums.json
	extraFileTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "hello.txt"}, body: goodPayload},
		{hdr: tar.Header{Name: "sneaky.txt"}, body: []byte("unlisted")},
		{hdr: tar.Header{Name: fitout.ChecksumsFileName}, body: checksums},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(extraFileTar), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrChecksumMismatch) {
		t.Fatalf("unlisted file expected ErrChecksumMismatch, got %v", err)
	}

	// 8. Tampered checksums failing Ed25519 signature + untrusted Ed25519 pubkey rejected + missing signature rejected
	kpTrusted, _ := fitout.GenerateKeyPair()
	kpUntrusted, _ := fitout.GenerateKeyPair()
	sigBytes, _, err := fitout.SignChecksums(checksums, kpTrusted.PrivateKey, kpTrusted.KeyID)
	if err != nil {
		t.Fatalf("SignChecksums: %v", err)
	}

	// 8a. Untrusted key -> ErrUntrustedKey
	signedTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "hello.txt"}, body: goodPayload},
		{hdr: tar.Header{Name: fitout.ChecksumsFileName}, body: checksums},
		{hdr: tar.Header{Name: fitout.SignatureFileName}, body: sigBytes},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(signedTar), fitout.ExtractOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kpUntrusted.PublicKey},
		RequireSignature:  true,
	}); !errors.Is(err, fitout.ErrUntrustedKey) {
		t.Fatalf("untrusted key expected ErrUntrustedKey, got %v", err)
	}

	// 8b. Tampered checksums.json -> ErrInvalidSignature
	altPayload := []byte("alt-payload")
	altSum := sha256.Sum256(altPayload)
	altChecksums, _ := json.Marshal(map[string]string{"hello.txt": hex.EncodeToString(altSum[:])})
	tamperedSigTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "hello.txt"}, body: altPayload},
		{hdr: tar.Header{Name: fitout.ChecksumsFileName}, body: altChecksums},
		{hdr: tar.Header{Name: fitout.SignatureFileName}, body: sigBytes},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(tamperedSigTar), fitout.ExtractOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kpTrusted.PublicKey},
		RequireSignature:  true,
	}); !errors.Is(err, fitout.ErrInvalidSignature) {
		t.Fatalf("tampered checksums expected ErrInvalidSignature, got %v", err)
	}

	// 8c. Missing signature when RequireSignature: true -> ErrSignatureRequired
	unsignedTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "hello.txt"}, body: goodPayload},
		{hdr: tar.Header{Name: fitout.ChecksumsFileName}, body: checksums},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(unsignedTar), fitout.ExtractOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kpTrusted.PublicKey},
		RequireSignature:  true,
	}); !errors.Is(err, fitout.ErrSignatureRequired) {
		t.Fatalf("missing signature expected ErrSignatureRequired, got %v", err)
	}
}

func TestSpecValidationAndOverlayFallback(t *testing.T) {
	badSpecs := []fitout.Spec{
		{SchemaVersion: "wrong/v1", Slug: "ok-slug", Version: "1.0.0", Name: fitout.LocalizedText{EN: "X"}},
		{SchemaVersion: fitout.SpecSchemaVersion, Slug: "INVALID SLUG", Version: "1.0.0", Name: fitout.LocalizedText{EN: "X"}},
		{SchemaVersion: fitout.SpecSchemaVersion, Slug: "ok-slug", Version: "not-semver", Name: fitout.LocalizedText{EN: "X"}},
		{SchemaVersion: fitout.SpecSchemaVersion, Slug: "ok-slug", Version: "1.0.0"},
		{SchemaVersion: fitout.SpecSchemaVersion, Slug: "ok-slug", Version: "1.0.0", Name: fitout.LocalizedText{EN: "X"}, StorageIsolation: "invalid"},
		{SchemaVersion: fitout.SpecSchemaVersion, Slug: "ok-slug", Version: "1.0.0", Name: fitout.LocalizedText{EN: "X"}, StorageIsolation: fitout.StorageIsolationNone, SchemaName: "app_ok_slug"},
		{SchemaVersion: fitout.SpecSchemaVersion, Slug: "ok-slug", Version: "1.0.0", Name: fitout.LocalizedText{EN: "X"}, StorageIsolation: fitout.StorageIsolationAppSchema, SchemaName: "app_other"},
		{SchemaVersion: fitout.SpecSchemaVersion, Slug: "ok-slug", Version: "1.0.0", Name: fitout.LocalizedText{EN: "X"}, DefaultsFile: "../escape.json"},
	}
	for i, s := range badSpecs {
		if err := s.Validate(); !errors.Is(err, fitout.ErrInvalidSpec) {
			t.Fatalf("badSpec[%d] expected ErrInvalidSpec, got %v", i, err)
		}
	}

	spec := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          "auto-overlay",
		Version:       "v1.0.0",
		Name:          fitout.LocalizedText{ZH: "自动加载测试"},
	}
	dir := buildSampleFitoutDir(t, spec, map[string][]byte{
		"overlay-v1.0.json": []byte(`{"greeting": "hello-from-overlay-file"}`),
	})
	var buf bytes.Buffer
	if _, err := fitout.PackDir(dir, &buf, fitout.PackOptions{}); err != nil {
		t.Fatalf("PackDir: %v", err)
	}
	ext, err := fitout.InspectAndExtract(bytes.NewReader(buf.Bytes()), fitout.ExtractOptions{})
	if err != nil {
		t.Fatalf("InspectAndExtract: %v", err)
	}
	sp, defs, err := fitout.ResolveArchiveSpec(ext)
	if err != nil {
		t.Fatalf("ResolveArchiveSpec: %v", err)
	}
	if sp.Name.DisplayName(sp.Slug) != "自动加载测试" || defs["greeting"] != "hello-from-overlay-file" {
		t.Fatalf("unexpected spec/defaults: %+v / %#v", sp, defs)
	}
}

func TestPlanTransition_InstallUpgradeAndTenantConflicts(t *testing.T) {
	assets := fitout.FitoutAssets{
		Spaces:     []string{"ops", "ops"},
		Tables:     []string{"orders"},
		ToneBlocks: []string{"polite"},
		Brand:      map[string]any{"logo": "acme.svg"},
	}.Summary()
	if assets.TotalAssets != 4 || !assets.HasBrand || len(assets.Spaces) != 1 {
		t.Fatalf("unexpected AssetsSummary: %+v", assets)
	}

	installPlan := fitout.PlanTransition(nil, "v1.0", map[string]any{
		"theme":  map[string]any{"accent": "#0044aa"},
		"prompt": "v1.0 prompt",
	}, nil, assets)
	if installPlan.Action != fitout.ActionInstall || installPlan.ToVersion != "v1.0" {
		t.Fatalf("unexpected install plan: %+v", installPlan)
	}
	if !reflect.DeepEqual(installPlan.AddedKeys, []string{"prompt", "theme.accent"}) {
		t.Fatalf("unexpected added keys: %v", installPlan.AddedKeys)
	}

	cur := &overlay.FitoutBundle{
		Slug:    "acme-ops",
		Version: "v1.0",
		BundleConfig: map[string]any{
			"theme":  map[string]any{"accent": "#0044aa", "mode": "light"},
			"prompt": "v1.0 prompt",
			"legacy": true,
		},
	}
	incoming := map[string]any{
		"theme":    map[string]any{"accent": "#0066cc", "mode": "light"},
		"prompt":   "v1.0 prompt",
		"new_flag": true,
	}
	tenantOverlay := map[string]any{
		"theme":  map[string]any{"accent": "#ff5500"},
		"prompt": "Org custom prompt",
	}

	upPlan := fitout.PlanTransition(cur, "v1.1", incoming, tenantOverlay, assets)
	if upPlan.Action != fitout.ActionUpgrade || upPlan.FromVersion != "v1.0" || upPlan.ToVersion != "v1.1" {
		t.Fatalf("unexpected upgrade plan header: %+v", upPlan)
	}
	if !reflect.DeepEqual(upPlan.AddedKeys, []string{"new_flag"}) {
		t.Fatalf("unexpected AddedKeys: %v", upPlan.AddedKeys)
	}
	if !reflect.DeepEqual(upPlan.UpdatedKeys, []string{"theme.accent"}) {
		t.Fatalf("unexpected UpdatedKeys: %v", upPlan.UpdatedKeys)
	}
	if !reflect.DeepEqual(upPlan.RemovedKeys, []string{"legacy"}) {
		t.Fatalf("unexpected RemovedKeys: %v", upPlan.RemovedKeys)
	}
	if !reflect.DeepEqual(upPlan.PreservedTenantOverrides, []string{"prompt", "theme.accent"}) {
		t.Fatalf("unexpected PreservedTenantOverrides: %v", upPlan.PreservedTenantOverrides)
	}
	if !reflect.DeepEqual(upPlan.ConflictingTenantOverrides, []string{"theme.accent"}) {
		t.Fatalf("unexpected ConflictingTenantOverrides: %v", upPlan.ConflictingTenantOverrides)
	}

	downPlan := fitout.PlanTransition(cur, "v0.9", incoming, nil, assets)
	if downPlan.Action != fitout.ActionDowngrade {
		t.Fatalf("expected downgrade, got %s", downPlan.Action)
	}
	rePlan := fitout.PlanTransition(cur, "v1.0", cur.BundleConfig, nil, assets)
	if rePlan.Action != fitout.ActionReinstall {
		t.Fatalf("expected reinstall, got %s", rePlan.Action)
	}
}

func TestFitoutLifecyclePG17_InstallUpgradeRollbackUninstall(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	store := tk.FitoutLifecycle
	ovStore := tk.OverlayStore

	const slug = "acme-l4-fitout"

	// 1. Install v1.0 with app_<slug> schema isolation.
	inst, err := store.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:           tk.Org.ID,
		Slug:            slug,
		Version:         "v1.0",
		DisplayName:     "Acme L4 Fit-Out",
		Defaults:        map[string]any{"prompt": "v1.0 default", "theme": map[string]any{"accent": "#0044aa"}},
		Assets:          fitout.FitoutAssets{Spaces: []string{"ops-hq"}, Tables: []string{"orders"}},
		BundleSHA256:    "sha256-v10",
		ProvisionSchema: true,
		Actor:           tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("Install v1.0: %v", err)
	}
	if inst.Release.Revision != 1 || inst.Release.Action != fitout.ActionInstall || inst.Bundle.SchemaName != "app_acme_l4_fitout" {
		t.Fatalf("unexpected v1.0 install result: %+v", inst)
	}

	if _, err := store.Rollback(ctx, tk.Org.ID, "", slug, 0, tk.Owner.User.ID); !errors.Is(err, fitout.ErrNoRollbackTarget) {
		t.Fatalf("expected ErrNoRollbackTarget on single revision, got %v", err)
	}

	// 2. Tenant applies Layer 5 Overlay customization.
	if _, err := ovStore.PatchTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID:      tk.Org.ID,
		FitoutSlug: slug,
		Patch: map[string]any{
			"prompt": "Tenant Custom Prompt",
			"theme":  map[string]any{"accent": "#ff4400"},
		},
		UpdatedBy: tk.Owner.User.ID,
	}); err != nil {
		t.Fatalf("PatchTenantOverlay: %v", err)
	}

	// 3. Dry-Run Plan v1.1 (verifies preserved & conflicting keys, zero side effects).
	v11Defaults := map[string]any{
		"prompt":  "v1.0 default",
		"theme":   map[string]any{"accent": "#0077ee"},
		"new_v11": "hello-v1.1",
	}
	plan, err := store.Plan(ctx, tk.Org.ID, "", slug, "v1.1", v11Defaults, fitout.FitoutAssets{Spaces: []string{"ops-hq"}})
	if err != nil {
		t.Fatalf("Plan v1.1: %v", err)
	}
	if plan.Action != fitout.ActionUpgrade || !reflect.DeepEqual(plan.AddedKeys, []string{"new_v11"}) ||
		!reflect.DeepEqual(plan.PreservedTenantOverrides, []string{"prompt", "theme.accent"}) ||
		!reflect.DeepEqual(plan.ConflictingTenantOverrides, []string{"theme.accent"}) {
		t.Fatalf("unexpected v1.1 dry-run plan: %+v", plan)
	}

	// 4. Upgrade v1.0 -> v1.1: Layer 5 Tenant Overlay MUST remain 100% intact!
	upg, err := store.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:        tk.Org.ID,
		Slug:         slug,
		Version:      "v1.1",
		DisplayName:  "Acme L4 Fit-Out v1.1",
		Defaults:     v11Defaults,
		BundleSHA256: "sha256-v11",
		Actor:        tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("Upgrade v1.1: %v", err)
	}
	if upg.Release.Revision != 2 || upg.Release.Action != fitout.ActionUpgrade {
		t.Fatalf("unexpected v1.1 upgrade release: %+v", upg.Release)
	}

	effAfterUpgrade, err := ovStore.GetEffectiveConfig(ctx, tk.Org.ID, "", slug, nil)
	if err != nil {
		t.Fatalf("GetEffectiveConfig after upgrade: %v", err)
	}
	if effAfterUpgrade.Version != "v1.1" || !effAfterUpgrade.OverlayActive ||
		effAfterUpgrade.Effective["prompt"] != "Tenant Custom Prompt" ||
		effAfterUpgrade.Effective["new_v11"] != "hello-v1.1" {
		t.Fatalf("tenant overlay not preserved across v1.1 upgrade: %+v", effAfterUpgrade)
	}

	// 5. 1-Click Rollback to revision 1: v1.0 restored AND Tenant Overlay STILL 100% intact!
	rb, err := store.Rollback(ctx, tk.Org.ID, "", slug, 1, tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("Rollback to rev 1: %v", err)
	}
	if rb.TargetRevision != 1 || rb.Bundle.Version != "v1.0" || rb.Release.Revision != 3 || rb.Release.Action != fitout.ActionRollback {
		t.Fatalf("unexpected rollback result: %+v", rb)
	}

	effAfterRollback, err := ovStore.GetEffectiveConfig(ctx, tk.Org.ID, "", slug, nil)
	if err != nil {
		t.Fatalf("GetEffectiveConfig after rollback: %v", err)
	}
	if effAfterRollback.Version != "v1.0" || !effAfterRollback.OverlayActive ||
		effAfterRollback.Effective["prompt"] != "Tenant Custom Prompt" {
		t.Fatalf("tenant overlay not preserved across rollback: %+v", effAfterRollback)
	}
	if _, stillHasV11 := effAfterRollback.Effective["new_v11"]; stillHasV11 {
		t.Fatalf("expected v1.1-only key removed after rollback to v1.0, got %#v", effAfterRollback.Effective)
	}

	// 6. ListReleases returns rev 3, 2, 1 descending.
	rels, err := store.ListReleases(ctx, slug)
	if err != nil {
		t.Fatalf("ListReleases: %v", err)
	}
	if len(rels) != 3 || rels[0].Revision != 3 || rels[1].Revision != 2 || rels[2].Revision != 1 {
		t.Fatalf("unexpected release history: %+v", rels)
	}

	// 7. Clean Uninstall with purgeTenantOverlay=true.
	uninst, err := store.Uninstall(ctx, tk.Org.ID, slug, true, tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	if !uninst.Removed || uninst.OverlaysPurged != 1 || uninst.Release == nil || uninst.Release.Action != fitout.ActionUninstall {
		t.Fatalf("unexpected uninstall result: %+v", uninst)
	}
	if _, err := ovStore.GetBundle(ctx, slug); !errors.Is(err, overlay.ErrBundleNotFound) {
		t.Fatalf("expected ErrBundleNotFound after uninstall, got %v", err)
	}

	if _, err := store.Rollback(ctx, tk.Org.ID, "", "nonexistent-fitout", 0, tk.Owner.User.ID); !errors.Is(err, fitout.ErrReleaseNotFound) {
		t.Fatalf("expected ErrReleaseNotFound for missing slug, got %v", err)
	}
}

func TestFitoutEdgeCasesAndGuards(t *testing.T) {
	// 1. Key parsing & signature error branches
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	seedB64 := base64.StdEncoding.EncodeToString(kp.PrivateKey.Seed())
	fromSeed, err := fitout.ParsePrivateKeyBase64(seedB64)
	if err != nil || !bytes.Equal(fromSeed, kp.PrivateKey) {
		t.Fatalf("ParsePrivateKeyBase64(seed) failed: %v", err)
	}
	if _, err := fitout.ParsePrivateKeyBase64("!!!bad!!!"); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid priv b64, got %v", err)
	}
	if _, err := fitout.ParsePublicKeyBase64("AAAA"); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for short pubkey, got %v", err)
	}
	if _, _, err := fitout.SignChecksums(nil, kp.PrivateKey, ""); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty checksums, got %v", err)
	}
	if _, _, err := fitout.SignChecksums([]byte("{}"), ed25519.PrivateKey("short"), ""); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for short privkey, got %v", err)
	}
	if _, err := fitout.VerifyChecksumsSignature([]byte("{}"), nil, []ed25519.PublicKey{kp.PublicKey}); !errors.Is(err, fitout.ErrSignatureRequired) {
		t.Fatalf("expected ErrSignatureRequired, got %v", err)
	}
	if _, err := fitout.VerifyChecksumsSignature([]byte("{}"), []byte("{bad"), []ed25519.PublicKey{kp.PublicKey}); !errors.Is(err, fitout.ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for bad JSON, got %v", err)
	}
	if _, err := fitout.VerifyChecksumsSignature([]byte("{}"), []byte(`{"algorithm":"rsa","signature_b64":"AAAA"}`), []ed25519.PublicKey{kp.PublicKey}); !errors.Is(err, fitout.ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for unsupported alg, got %v", err)
	}
	if _, err := fitout.VerifyChecksumsSignature([]byte("{}"), []byte(`{"algorithm":"ed25519","signature_b64":"short"}`), []ed25519.PublicKey{kp.PublicKey}); !errors.Is(err, fitout.ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for short sig, got %v", err)
	}
	sigDoc, _, _ := fitout.SignChecksums([]byte("{}"), kp.PrivateKey, "")
	if _, err := fitout.VerifyChecksumsSignature([]byte("{}"), sigDoc, nil); !errors.Is(err, fitout.ErrUntrustedKey) {
		t.Fatalf("expected ErrUntrustedKey when trustedKeys empty, got %v", err)
	}

	// 2. PackDir & InspectAndExtract edge cases
	if _, err := fitout.PackDir("", nil, fitout.PackOptions{}); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty PackDir args, got %v", err)
	}
	notDir := filepath.Join(t.TempDir(), "file.txt")
	_ = os.WriteFile(notDir, []byte("x"), 0o644)
	if _, err := fitout.PackDir(notDir, &bytes.Buffer{}, fitout.PackOptions{}); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for non-dir PackDir, got %v", err)
	}
	symDir := t.TempDir()
	_ = os.Symlink("/etc/hosts", filepath.Join(symDir, "bad-link"))
	if _, err := fitout.PackDir(symDir, &bytes.Buffer{}, fitout.PackOptions{}); !errors.Is(err, fitout.ErrUnsafePath) {
		t.Fatalf("expected ErrUnsafePath for symlink in srcDir, got %v", err)
	}
	if _, err := fitout.InspectAndExtract(nil, fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil reader, got %v", err)
	}
	if _, err := fitout.InspectAndExtract(bytes.NewReader([]byte("not-gzip")), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrInvalidArchive) {
		t.Fatalf("expected ErrInvalidArchive for bad gzip, got %v", err)
	}

	// Archive with TypeDir, duplicate entry, missing checksums, missing declared file, and MaxFiles cap
	missingCS := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "sub/", Typeflag: tar.TypeDir, Mode: 0o755}},
		{hdr: tar.Header{Name: "sub/a.txt"}, body: []byte("a")},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(missingCS), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrChecksumMismatch) {
		t.Fatalf("expected ErrChecksumMismatch when checksums.json missing, got %v", err)
	}
	dupTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "a.txt"}, body: []byte("a")},
		{hdr: tar.Header{Name: "a.txt"}, body: []byte("a")},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(dupTar), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrInvalidArchive) {
		t.Fatalf("expected ErrInvalidArchive for duplicate entry, got %v", err)
	}
	missingFileCS, _ := json.Marshal(map[string]string{"ghost.txt": "0000"})
	missingFileTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: fitout.ChecksumsFileName}, body: missingFileCS},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(missingFileTar), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrChecksumMismatch) {
		t.Fatalf("expected ErrChecksumMismatch for missing declared file, got %v", err)
	}
	tooManyTar := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "a.txt"}, body: []byte("a")},
		{hdr: tar.Header{Name: "b.txt"}, body: []byte("b")},
		{hdr: tar.Header{Name: fitout.ChecksumsFileName}, body: []byte("{}")},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(tooManyTar), fitout.ExtractOptions{MaxFiles: 1}); !errors.Is(err, fitout.ErrArchiveTooLarge) {
		t.Fatalf("expected ErrArchiveTooLarge for MaxFiles=1, got %v", err)
	}

	// 3. Spec helpers & defaults_file resolution
	var nilSpec *fitout.Spec
	if err := nilSpec.Validate(); !errors.Is(err, fitout.ErrInvalidSpec) {
		t.Fatalf("nilSpec.Validate expected ErrInvalidSpec, got %v", err)
	}
	if len(nilSpec.ToMap()) != 0 {
		t.Fatalf("nilSpec.ToMap expected empty map")
	}
	if (fitout.LocalizedText{}).DisplayName("fallback-slug") != "fallback-slug" {
		t.Fatalf("DisplayName fallback failed")
	}
	if _, err := fitout.ParseSpec(nil); !errors.Is(err, fitout.ErrInvalidSpec) {
		t.Fatalf("ParseSpec(nil) expected ErrInvalidSpec, got %v", err)
	}
	if _, err := fitout.ParseSpec([]byte("{bad")); !errors.Is(err, fitout.ErrInvalidSpec) {
		t.Fatalf("ParseSpec(bad) expected ErrInvalidSpec, got %v", err)
	}
	if _, _, err := fitout.ResolveArchiveSpec(nil); !errors.Is(err, fitout.ErrInvalidSpec) {
		t.Fatalf("ResolveArchiveSpec(nil) expected ErrInvalidSpec, got %v", err)
	}
	if _, _, err := fitout.ResolveArchiveSpec(&fitout.ExtractedArchive{Files: map[string][]byte{}}); !errors.Is(err, fitout.ErrInvalidSpec) {
		t.Fatalf("ResolveArchiveSpec(missing fitout.json) expected ErrInvalidSpec, got %v", err)
	}
	specWithFile := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          "with-defaults-file",
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "With File"},
		DefaultsFile:  "cfg/defaults.json",
	}
	if m := specWithFile.ToMap(); m["slug"] != "with-defaults-file" {
		t.Fatalf("Spec.ToMap failed: %+v", m)
	}
	dir := buildSampleFitoutDir(t, specWithFile, map[string][]byte{
		"cfg/defaults.json": []byte(`{"mode":"strict"}`),
	})
	var buf bytes.Buffer
	if _, err := fitout.PackDir(dir, &buf, fitout.PackOptions{PrivateKey: kp.PrivateKey}); err != nil {
		t.Fatalf("PackDir with defaults_file: %v", err)
	}
	// Inspect without TrustedPublicKeys -> still parses Signature metadata with SignatureVerified=false.
	ext, err := fitout.InspectAndExtract(bytes.NewReader(buf.Bytes()), fitout.ExtractOptions{})
	if err != nil || ext.Signature == nil || ext.SignatureVerified {
		t.Fatalf("expected unverified signature metadata, got ext=%+v err=%v", ext, err)
	}
	_, defs, err := fitout.ResolveArchiveSpec(ext)
	if err != nil || defs["mode"] != "strict" {
		t.Fatalf("ResolveArchiveSpec defaults_file failed: defs=%+v err=%v", defs, err)
	}

	// 4. Planner prerelease versions, zero AssetsSummary, and parent/child conflict
	cur := &overlay.FitoutBundle{
		Slug:         "pre-test",
		Version:      "1.0.0-alpha",
		BundleConfig: map[string]any{"theme": map[string]any{"accent": "#111"}},
	}
	p1 := fitout.PlanTransition(cur, "1.0.0", map[string]any{"theme": map[string]any{"accent": "#222"}}, map[string]any{"theme": "custom"}, fitout.AssetsSummary{})
	if p1.Action != fitout.ActionUpgrade || len(p1.ConflictingTenantOverrides) != 1 {
		t.Fatalf("expected upgrade + parent/child conflict, got %+v", p1)
	}
	curRel := &overlay.FitoutBundle{Slug: "pre-test", Version: "1.0.0"}
	p2 := fitout.PlanTransition(curRel, "1.0.0-rc.1", nil, nil, fitout.AssetsSummary{})
	if p2.Action != fitout.ActionDowngrade {
		t.Fatalf("expected downgrade from 1.0.0 to 1.0.0-rc.1, got %s", p2.Action)
	}
	p3 := fitout.PlanTransition(cur, "1.0.0-beta", nil, nil, fitout.AssetsSummary{})
	if p3.Action != fitout.ActionUpgrade {
		t.Fatalf("expected upgrade from 1.0.0-alpha to 1.0.0-beta, got %s", p3.Action)
	}

	// 5. Nil LifecycleStore guards
	var nilStore *fitout.LifecycleStore
	ctx := context.Background()
	if _, err := nilStore.Plan(ctx, "org", "", "ok-slug", "1.0.0", nil, fitout.FitoutAssets{}); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("nilStore.Plan expected ErrInvalidInput, got %v", err)
	}
	if _, err := nilStore.InstallOrUpgrade(ctx, fitout.InstallInput{Slug: "ok-slug", Version: "1.0.0"}); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("nilStore.InstallOrUpgrade expected ErrInvalidInput, got %v", err)
	}
	if _, err := nilStore.ListReleases(ctx, "ok-slug"); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("nilStore.ListReleases expected ErrInvalidInput, got %v", err)
	}
	if _, err := nilStore.Rollback(ctx, "org", "", "ok-slug", 0, ""); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("nilStore.Rollback expected ErrInvalidInput, got %v", err)
	}
	if _, err := nilStore.Uninstall(ctx, "org", "ok-slug", false, ""); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("nilStore.Uninstall expected ErrInvalidInput, got %v", err)
	}

	// 6. FitoutAssets.ToMap, PackDir nonexistent dir & empty dir, ResolveArchiveSpec bad defaults_file
	assetsMap := fitout.FitoutAssets{
		Spaces: []string{"s1"},
		Tables: []string{"t1"},
		Brand:  map[string]any{"logo": "x.svg"},
	}.ToMap()
	if len(assetsMap) == 0 {
		t.Fatalf("expected non-empty FitoutAssets.ToMap()")
	}
	if _, err := fitout.PackDir(filepath.Join(t.TempDir(), "does-not-exist"), &bytes.Buffer{}, fitout.PackOptions{}); err == nil {
		t.Fatalf("expected error packing nonexistent dir")
	}
	if res, err := fitout.PackDir(t.TempDir(), &bytes.Buffer{}, fitout.PackOptions{}); err != nil || res.FileCount != 0 {
		t.Fatalf("expected empty dir pack to succeed with 0 files, got res=%+v err=%v", res, err)
	}
	badDefSpec := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          "bad-def",
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "Bad Def"},
		DefaultsFile:  "missing.json",
	}
	badDefDir := buildSampleFitoutDir(t, badDefSpec, nil)
	var badDefBuf bytes.Buffer
	if _, err := fitout.PackDir(badDefDir, &badDefBuf, fitout.PackOptions{}); err != nil {
		t.Fatalf("PackDir badDefDir: %v", err)
	}
	badDefExt, err := fitout.InspectAndExtract(bytes.NewReader(badDefBuf.Bytes()), fitout.ExtractOptions{})
	if err != nil {
		t.Fatalf("InspectAndExtract badDefDir: %v", err)
	}
	if _, _, err := fitout.ResolveArchiveSpec(badDefExt); !errors.Is(err, fitout.ErrInvalidSpec) {
		t.Fatalf("expected ErrInvalidSpec for missing defaults_file, got %v", err)
	}

	// 7. Real PG17 store negative/edge guards & default targetRevision=0 rollback
	tk := testkernel.NewTestKernel(t)
	st := tk.FitoutLifecycle
	if _, err := st.Plan(ctx, tk.Org.ID, "", "BAD SLUG", "1.0.0", nil, fitout.FitoutAssets{}); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("Plan invalid slug expected ErrInvalidInput, got %v", err)
	}
	if _, err := st.Plan(ctx, tk.Org.ID, "", "ok-slug", "", nil, fitout.FitoutAssets{}); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("Plan empty version expected ErrInvalidInput, got %v", err)
	}
	if _, err := st.InstallOrUpgrade(ctx, fitout.InstallInput{OrgID: tk.Org.ID, Slug: "BAD SLUG", Version: "1.0.0"}); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("InstallOrUpgrade invalid slug expected ErrInvalidInput, got %v", err)
	}
	if _, err := st.InstallOrUpgrade(ctx, fitout.InstallInput{OrgID: tk.Org.ID, Slug: "ok-slug", Version: ""}); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("InstallOrUpgrade empty version expected ErrInvalidInput, got %v", err)
	}
	if _, err := st.ListReleases(ctx, "BAD SLUG"); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("ListReleases invalid slug expected ErrInvalidInput, got %v", err)
	}
	if _, err := st.Rollback(ctx, tk.Org.ID, "", "BAD SLUG", 0, ""); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("Rollback invalid slug expected ErrInvalidInput, got %v", err)
	}
	if _, err := st.Uninstall(ctx, tk.Org.ID, "BAD SLUG", false, ""); !errors.Is(err, fitout.ErrInvalidInput) {
		t.Fatalf("Uninstall invalid slug expected ErrInvalidInput, got %v", err)
	}
	unMissing, err := st.Uninstall(ctx, tk.Org.ID, "never-installed-slug", false, tk.Owner.User.ID)
	if err != nil || unMissing.Removed {
		t.Fatalf("Uninstall missing slug expected Removed=false, got %+v err=%v", unMissing, err)
	}
	const rbSlug = "rb-default-slug"
	if _, err := st.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID: tk.Org.ID, Slug: rbSlug, Version: "1.0.0", Defaults: map[string]any{"k": "v1"}, Actor: tk.Owner.User.ID,
	}); err != nil {
		t.Fatalf("Install v1: %v", err)
	}
	if _, err := st.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID: tk.Org.ID, Slug: rbSlug, Version: "2.0.0", Defaults: map[string]any{"k": "v2"}, Actor: tk.Owner.User.ID,
	}); err != nil {
		t.Fatalf("Install v2: %v", err)
	}
	if _, err := st.Rollback(ctx, tk.Org.ID, "", rbSlug, 99, tk.Owner.User.ID); !errors.Is(err, fitout.ErrReleaseNotFound) {
		t.Fatalf("Rollback rev 99 expected ErrReleaseNotFound, got %v", err)
	}
	rbAuto, err := st.Rollback(ctx, tk.Org.ID, "", rbSlug, 0, tk.Owner.User.ID)
	if err != nil || rbAuto.TargetRevision != 1 || rbAuto.Bundle.Version != "1.0.0" {
		t.Fatalf("Rollback targetRevision=0 expected rev 1 / 1.0.0, got %+v err=%v", rbAuto, err)
	}
}

func TestLifecycleStorePG17_CrossTenantUninstallPreservationAndConcurrentAtomicity(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	ovStore := overlay.NewStore(tk.Pool)
	lc := fitout.NewLifecycleStore(tk.Pool, ovStore)

	orgA := tk.Org.ID
	var orgB string
	if err := tk.Pool.QueryRow(ctx, `INSERT INTO organizations (slug, name) VALUES ('org-b-l4-test', 'Org B L4') RETURNING id::text`).Scan(&orgB); err != nil {
		t.Fatalf("seed orgB: %v", err)
	}

	const slug = "acme-multi-org-fitout"
	if _, err := lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:    orgA,
		Slug:     slug,
		Version:  "1.0.0",
		Defaults: map[string]any{"theme": "blue"},
	}); err != nil {
		t.Fatalf("install v1.0.0: %v", err)
	}

	// Both Org A and Org B apply Layer 5 Tenant Overlays.
	if _, err := ovStore.PutTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID: orgA, FitoutSlug: slug, Patch: map[string]any{"brand": "Org A Custom"},
	}); err != nil {
		t.Fatalf("put orgA overlay: %v", err)
	}
	if _, err := ovStore.PutTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID: orgB, FitoutSlug: slug, Patch: map[string]any{"brand": "Org B Custom"},
	}); err != nil {
		t.Fatalf("put orgB overlay: %v", err)
	}

	// 1. Uninstall with purgeTenantOverlay=false MUST preserve BOTH Org A & Org B overlays (no ON DELETE CASCADE!).
	uninstKeep, err := lc.Uninstall(ctx, orgA, slug, false, "owner-a")
	if err != nil || !uninstKeep.Removed || uninstKeep.OverlaysPurged != 0 {
		t.Fatalf("uninstall keep overlays failed: res=%+v err=%v", uninstKeep, err)
	}
	if ovA, err := ovStore.GetTenantOverlay(ctx, orgA, "", slug); err != nil || ovA == nil || ovA.Patch["brand"] != "Org A Custom" {
		t.Fatalf("orgA overlay lost after purge=false uninstall: ov=%+v err=%v", ovA, err)
	}
	if ovB, err := ovStore.GetTenantOverlay(ctx, orgB, "", slug); err != nil || ovB == nil || ovB.Patch["brand"] != "Org B Custom" {
		t.Fatalf("orgB overlay lost after purge=false uninstall: ov=%+v err=%v", ovB, err)
	}

	// 2. Reinstall & Uninstall(orgA, purgeTenantOverlay=true): purges ONLY Org A, NEVER Org B!
	if _, err := lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:    orgA,
		Slug:     slug,
		Version:  "1.1.0",
		Defaults: map[string]any{"theme": "green"},
	}); err != nil {
		t.Fatalf("reinstall v1.1.0: %v", err)
	}
	uninstPurgeA, err := lc.Uninstall(ctx, orgA, slug, true, "owner-a")
	if err != nil || !uninstPurgeA.Removed || uninstPurgeA.OverlaysPurged != 1 {
		t.Fatalf("uninstall purge orgA failed: res=%+v err=%v", uninstPurgeA, err)
	}
	if ovA, err := ovStore.GetTenantOverlay(ctx, orgA, "", slug); !errors.Is(err, overlay.ErrOverlayNotFound) || ovA != nil {
		t.Fatalf("expected orgA overlay purged (ErrOverlayNotFound), got ov=%+v err=%v", ovA, err)
	}
	if ovB, err := ovStore.GetTenantOverlay(ctx, orgB, "", slug); err != nil || ovB == nil || ovB.Patch["brand"] != "Org B Custom" {
		t.Fatalf("orgB overlay must survive orgA purge=true uninstall: ov=%+v err=%v", ovB, err)
	}

	// 3. Concurrent InstallOrUpgrade atomicity: live fitout_bundles.version MUST always equal latest fitout_releases.version.
	const concSlug = "acme-concurrent-fitout"
	errCh := make(chan error, 8)
	for i := 0; i < 8; i++ {
		i := i
		go func() {
			_, e := lc.InstallOrUpgrade(ctx, fitout.InstallInput{
				OrgID:    orgA,
				Slug:     concSlug,
				Version:  fmt.Sprintf("1.%d.0", i),
				Defaults: map[string]any{"seq": i},
			})
			errCh <- e
		}()
	}
	for i := 0; i < 8; i++ {
		if err := <-errCh; err != nil {
			t.Fatalf("concurrent InstallOrUpgrade #%d failed: %v", i, err)
		}
	}
	liveBundle, err := ovStore.GetBundle(ctx, concSlug)
	if err != nil {
		t.Fatalf("GetBundle after concurrent installs: %v", err)
	}
	rels, err := lc.ListReleases(ctx, concSlug)
	if err != nil || len(rels) != 8 {
		t.Fatalf("ListReleases after concurrent installs: len=%d err=%v", len(rels), err)
	}
	if liveBundle.Version != rels[0].Version {
		t.Fatalf("atomic divergence: fitout_bundles.version=%q != latest fitout_releases.version=%q (rev=%d)", liveBundle.Version, rels[0].Version, rels[0].Revision)
	}
}
