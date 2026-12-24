package fitout_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func TestInspectAndExtract_VerifyBeforeParseAndTrailingGarbage(t *testing.T) {
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}

	// 1. Strict Verify-Before-Parse: invalid/non-JSON checksums.json with missing or invalid signature
	// MUST fail on signature verification BEFORE attempting json.Unmarshal on checksums.json.
	malformedChecksums := []byte("{not-valid-json-at-all")
	unsignedBadJSON := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "hello.txt"}, body: []byte("hi")},
		{hdr: tar.Header{Name: fitout.ChecksumsFileName}, body: malformedChecksums},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(unsignedBadJSON), fitout.ExtractOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
	}); !errors.Is(err, fitout.ErrSignatureRequired) {
		t.Fatalf("verify-before-parse (missing sig on malformed checksums): expected ErrSignatureRequired, got %v", err)
	}

	// Forged signature over different bytes -> MUST fail ErrInvalidSignature before parsing checksums JSON.
	badSig, _, err := fitout.SignChecksums([]byte(`{}`), kp.PrivateKey, kp.KeyID)
	if err != nil {
		t.Fatalf("SignChecksums: %v", err)
	}
	forgedBadJSON := buildRawTarGz(t, []struct {
		hdr  tar.Header
		body []byte
	}{
		{hdr: tar.Header{Name: "hello.txt"}, body: []byte("hi")},
		{hdr: tar.Header{Name: fitout.ChecksumsFileName}, body: malformedChecksums},
		{hdr: tar.Header{Name: fitout.SignatureFileName}, body: badSig},
	})
	if _, err := fitout.InspectAndExtract(bytes.NewReader(forgedBadJSON), fitout.ExtractOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
	}); !errors.Is(err, fitout.ErrInvalidSignature) {
		t.Fatalf("verify-before-parse (forged sig on malformed checksums): expected ErrInvalidSignature, got %v", err)
	}

	// 2. Trailing garbage after gzip stream MUST be rejected with ErrInvalidArchive.
	spec := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          "trail-test",
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "Trail Test"},
	}
	dir := buildSampleFitoutDir(t, spec, map[string][]byte{"notes.txt": []byte("ok\n")})
	var pkgBuf bytes.Buffer
	if _, err := fitout.PackDir(dir, &pkgBuf, fitout.PackOptions{PrivateKey: kp.PrivateKey}); err != nil {
		t.Fatalf("PackDir: %v", err)
	}

	withTrailingBytes := append(append([]byte{}, pkgBuf.Bytes()...), []byte("GARBAGE")...)
	if _, err := fitout.InspectAndExtract(bytes.NewReader(withTrailingBytes), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrInvalidArchive) {
		t.Fatalf("trailing garbage after gzip expected ErrInvalidArchive, got %v", err)
	}

	// 3. Concatenated multistream gzip member MUST be rejected with ErrInvalidArchive.
	var secondGzip bytes.Buffer
	gz2 := gzip.NewWriter(&secondGzip)
	_, _ = gz2.Write([]byte("second stream"))
	_ = gz2.Close()
	concatenated := append(append([]byte{}, pkgBuf.Bytes()...), secondGzip.Bytes()...)
	if _, err := fitout.InspectAndExtract(bytes.NewReader(concatenated), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrInvalidArchive) {
		t.Fatalf("concatenated gzip multistream expected ErrInvalidArchive, got %v", err)
	}

	// 4. Non-zero trailing garbage inside gzip stream after tar EOF MUST be rejected.
	var innerGarbage bytes.Buffer
	gzInner := gzip.NewWriter(&innerGarbage)
	tw := tar.NewWriter(gzInner)
	if err := tw.WriteHeader(&tar.Header{Name: "a.txt", Mode: 0o644, Size: 2, Typeflag: tar.TypeReg}); err != nil {
		t.Fatalf("write header: %v", err)
	}
	_, _ = tw.Write([]byte("ok"))
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	_, _ = gzInner.Write([]byte("TRAILING_NON_ZERO_BYTES"))
	if err := gzInner.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}
	if _, err := fitout.InspectAndExtract(bytes.NewReader(innerGarbage.Bytes()), fitout.ExtractOptions{}); !errors.Is(err, fitout.ErrInvalidArchive) {
		t.Fatalf("non-zero bytes after tar EOF expected ErrInvalidArchive, got %v", err)
	}
}

func TestInspectAndExtract_OpenRootBlocksPreExistingSymlinkEscape(t *testing.T) {
	spec := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          "symlink-escape",
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "Symlink Escape Guard"},
	}
	dir := buildSampleFitoutDir(t, spec, map[string][]byte{
		"sub/payload.txt": []byte("should-not-escape"),
	})
	var pkgBuf bytes.Buffer
	if _, err := fitout.PackDir(dir, &pkgBuf, fitout.PackOptions{}); err != nil {
		t.Fatalf("PackDir: %v", err)
	}

	// Case A: pre-existing directory symlink in destDir pointing outside destDir.
	outsideDir := t.TempDir()
	destDir := t.TempDir()
	if err := os.Symlink(outsideDir, filepath.Join(destDir, "sub")); err != nil {
		t.Fatalf("create symlink: %v", err)
	}
	if _, err := fitout.InspectAndExtract(bytes.NewReader(pkgBuf.Bytes()), fitout.ExtractOptions{
		DestDir: destDir,
	}); !errors.Is(err, fitout.ErrUnsafePath) {
		t.Fatalf("expected ErrUnsafePath when destDir contains escaping dir symlink, got %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(outsideDir, "payload.txt")); !os.IsNotExist(statErr) {
		t.Fatalf("SECURITY VIOLATION: payload escaped destDir via pre-existing symlink!")
	}

	// Case B: pre-existing file symlink at destination file path pointing outside destDir.
	outsideFile := filepath.Join(outsideDir, "victim.txt")
	if err := os.WriteFile(outsideFile, []byte("untouched"), 0o644); err != nil {
		t.Fatalf("write victim: %v", err)
	}
	destDir2 := t.TempDir()
	if err := os.MkdirAll(filepath.Join(destDir2, "sub"), 0o750); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(destDir2, "sub", "payload.txt")); err != nil {
		t.Fatalf("create file symlink: %v", err)
	}
	if _, err := fitout.InspectAndExtract(bytes.NewReader(pkgBuf.Bytes()), fitout.ExtractOptions{
		DestDir: destDir2,
	}); !errors.Is(err, fitout.ErrUnsafePath) {
		t.Fatalf("expected ErrUnsafePath when destDir contains escaping file symlink, got %v", err)
	}
	gotVictim, _ := os.ReadFile(outsideFile)
	if string(gotVictim) != "untouched" {
		t.Fatalf("SECURITY VIOLATION: victim file overwritten via symlink: %q", string(gotVictim))
	}
}

func TestCompatibilityPrecheck_VersionAndCapabilities(t *testing.T) {
	caps := map[string]bool{"ext-tables": true, "ext-workflows": true}

	// Compatible cases (including 0.3.0-dev matching >=0.3.0).
	for _, tc := range []struct {
		host string
		req  fitout.CompatibilityInput
	}{
		{"0.3.0-dev", fitout.CompatibilityInput{RequiresCoreVersion: ">=0.3.0", RequiredCapabilities: []string{"ext-tables"}}},
		{"0.3.0", fitout.CompatibilityInput{RequiresCoreVersion: ">=0.3.0, <1.0.0", RequiredCapabilities: []string{"ext-tables", "ext-workflows"}}},
		{"0.3.5", fitout.CompatibilityInput{RequiresCoreVersion: "^0.3.0"}},
		{"0.3.5", fitout.CompatibilityInput{RequiresCoreVersion: "~0.3.0"}},
		{"1.2.3", fitout.CompatibilityInput{RequiresCoreVersion: "^1.0.0"}},
		{"0.3.0", fitout.CompatibilityInput{RequiresCoreVersion: "*"}},
	} {
		if err := fitout.CheckCompatibility(tc.host, caps, tc.req); err != nil {
			t.Fatalf("expected compatible host=%s req=%+v, got err=%v", tc.host, tc.req, err)
		}
	}

	// Incompatible cases (must fail closed with ErrIncompatibleBundle).
	for _, tc := range []struct {
		host string
		req  fitout.CompatibilityInput
	}{
		{"0.3.0-dev", fitout.CompatibilityInput{RequiresCoreVersion: ">=0.6.0"}},
		{"0.3.0", fitout.CompatibilityInput{RequiresCoreVersion: ">0.3.0"}},
		{"0.4.0", fitout.CompatibilityInput{RequiresCoreVersion: "^0.3.0"}},
		{"1.0.0", fitout.CompatibilityInput{RequiresCoreVersion: "<1.0.0"}},
		{"0.3.0", fitout.CompatibilityInput{RequiresCoreVersion: "not-a-semver"}},
		{"0.3.0", fitout.CompatibilityInput{RequiredCapabilities: []string{"ext-missing-cap"}}},
	} {
		if err := fitout.CheckCompatibility(tc.host, caps, tc.req); !errors.Is(err, fitout.ErrIncompatibleBundle) {
			t.Fatalf("expected ErrIncompatibleBundle for host=%s req=%+v, got %v", tc.host, tc.req, err)
		}
	}
}

type stubMaterializer struct {
	called       int
	unregistered []string
	failErr      error
	lastReq      fitout.MaterializeRequest
}

func (m *stubMaterializer) Materialize(_ context.Context, req fitout.MaterializeRequest) (*fitout.MaterializeReport, error) {
	m.called++
	m.lastReq = req
	if m.failErr != nil {
		return nil, m.failErr
	}
	return &fitout.MaterializeReport{
		Tables: fitout.MaterializedResourceSummary{Created: 1, IDs: []string{"tbl-001"}},
		Skills: fitout.MaterializedResourceSummary{Created: 1, IDs: []string{"skl-001"}},
	}, nil
}

func (m *stubMaterializer) UnregisterFitoutUI(_ context.Context, slug string) {
	m.unregistered = append(m.unregistered, slug)
}

func TestLifecycleStorePG17_MaterializerAndCompatibilityPrecheck(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	mat := &stubMaterializer{}
	store := fitout.NewLifecycleStore(tk.Pool, tk.OverlayStore).
		WithMaterializer(mat).
		WithCoreVersion("0.3.0").
		WithCapabilityResolver(func() map[string]bool {
			return map[string]bool{"ext-tables": true, "ext-workflows": true}
		})

	// 1. PlanWithSpec rejects incompatible core version & missing capability fail-closed.
	if _, err := store.PlanWithSpec(ctx, fitout.PlanInput{
		OrgID:               tk.Org.ID,
		Slug:                "compat-check",
		Version:             "1.0.0",
		RequiresCoreVersion: ">=9.0.0",
	}); !errors.Is(err, fitout.ErrIncompatibleBundle) {
		t.Fatalf("PlanWithSpec incompatible version expected ErrIncompatibleBundle, got %v", err)
	}
	if _, err := store.PlanWithSpec(ctx, fitout.PlanInput{
		OrgID:                tk.Org.ID,
		Slug:                 "compat-check",
		Version:              "1.0.0",
		RequiredCapabilities: []string{"ext-nonexistent"},
	}); !errors.Is(err, fitout.ErrIncompatibleBundle) {
		t.Fatalf("PlanWithSpec missing capability expected ErrIncompatibleBundle, got %v", err)
	}

	// 2. InstallOrUpgrade rejects incompatible bundle BEFORE invoking materializer.
	if _, err := store.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:               tk.Org.ID,
		Slug:                "compat-check",
		Version:             "1.0.0",
		RequiresCoreVersion: ">=9.0.0",
		ArchiveFiles:        map[string][]byte{"fitout.json": []byte(`{}`)},
	}); !errors.Is(err, fitout.ErrIncompatibleBundle) {
		t.Fatalf("InstallOrUpgrade incompatible expected ErrIncompatibleBundle, got %v", err)
	}
	if mat.called != 0 {
		t.Fatalf("materializer must not run when compatibility fails; called=%d", mat.called)
	}

	// 3. Compatible install invokes materializer, persists MaterializeReport in fitout_releases, and returns it.
	res, err := store.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:                tk.Org.ID,
		Slug:                 "compat-check",
		Version:              "1.0.0",
		DisplayName:          "Compat Check",
		RequiresCoreVersion:  ">=0.3.0",
		RequiredCapabilities: []string{"ext-tables"},
		Assets:               fitout.FitoutAssets{Tables: []string{"tables/a.json"}},
		ArchiveFiles:         map[string][]byte{"tables/a.json": []byte(`{"slug":"a"}`)},
		Actor:                tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("InstallOrUpgrade compatible: %v", err)
	}
	if mat.called != 1 || res.Materialized == nil || res.Materialized.Tables.Created != 1 || res.Release.Materialized == nil || res.Release.Materialized.Skills.Created != 1 {
		t.Fatalf("expected MaterializeReport in InstallResult and Release, got mat.called=%d res.Mat=%+v rel.Mat=%+v", mat.called, res.Materialized, res.Release.Materialized)
	}
	rawJSON, _ := json.Marshal(res.Release)
	if !bytes.Contains(rawJSON, []byte(`"tbl-001"`)) {
		t.Fatalf("expected serialized release JSON to include materialized IDs: %s", string(rawJSON))
	}

	rels, err := store.ListReleases(ctx, "compat-check")
	if err != nil || len(rels) != 1 || rels[0].Materialized == nil || rels[0].Materialized.Tables.Created != 1 {
		t.Fatalf("expected persisted MaterializeReport in ListReleases, got rels=%+v err=%v", rels, err)
	}

	// 4. Uninstall cleans up live Fit-Out UI hook.
	if _, err := store.Uninstall(ctx, tk.Org.ID, "compat-check", false, tk.Owner.User.ID); err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	if len(mat.unregistered) != 1 || mat.unregistered[0] != "compat-check" {
		t.Fatalf("expected UnregisterFitoutUI called for compat-check, got %v", mat.unregistered)
	}
}
