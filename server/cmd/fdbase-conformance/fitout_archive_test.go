package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

type testKeyPair struct {
	PublicKey    ed25519.PublicKey
	PrivateKey   ed25519.PrivateKey
	KeyID        string
	PublicKeyB64 string
}

func generateTestKeyPair(t *testing.T) testKeyPair {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(pub)
	return testKeyPair{
		PublicKey:    pub,
		PrivateKey:   priv,
		KeyID:        hex.EncodeToString(sum[:8]),
		PublicKeyB64: base64.StdEncoding.EncodeToString(pub),
	}
}

func createGoldFitoutBundleDir(t *testing.T, slug string) string {
	t.Helper()
	dir := t.TempDir()
	schemaName := "app_" + strings.ReplaceAll(slug, "-", "_")

	files := map[string]string{
		"fdbase-extension.json": `{
  "schemaVersion": "fdbase.ext/v2",
  "id": "fitout.` + slug + `",
  "slug": "` + slug + `",
  "version": "0.1.0",
  "name": {"en": "Sample Fit-Out", "zh-CN": "示例精装套件"},
  "description": {"en": "Domain-agnostic fit-out bundle.", "zh-CN": "行业中立精装套件。"},
  "license": "Apache-2.0",
  "runtime": {"tier": "declarative", "transport": "none"},
  "storage": {"pgIsolation": "app_schema", "schemaName": "` + schemaName + `"},
  "provides": ["ext.` + slug + `.ui"],
  "declaredScopes": ["space:read", "table:read"],
  "uiSlots": [
    {
      "id": "` + slug + `-overview",
      "slot": "nav.workspace",
      "title": {"en": "Overview", "zh-CN": "总览"},
      "entry": "./views/overview.tone.json",
      "order": 20,
      "requiredRole": "member"
    }
  ],
  "configSchema": {
    "type": "object",
    "properties": {
      "default_locale": {"type": "string", "default": "en"},
      "webhook_secret": {"type": "string", "format": "password", "writeOnly": true, "x-secret": true}
    }
  },
  "permissions": {"requiredRole": "member", "scopes": ["space:read", "table:read"]}
}`,
		"fitout.json": `{
  "schema_version": "fdbase.fitout/v1",
  "slug": "` + slug + `",
  "version": "0.1.0",
  "name": {"en": "Sample Fit-Out", "zh-CN": "示例精装套件"},
  "description": {"en": "Domain-agnostic fit-out bundle.", "zh-CN": "行业中立精装套件。"},
  "requires_core_version": ">=0.6.0",
  "required_capabilities": ["space:read", "table:read"],
  "storage_isolation": "app_schema",
  "schema_name": "` + schemaName + `",
  "defaults_file": "defaults.json",
  "assets": {
    "tables": ["tables/starter.json"],
    "workflows": ["workflows/starter.json"],
    "skills": ["skills/starter/SKILL.md"],
    "tone_blocks": ["views/overview.tone.json"]
  }
}`,
		"defaults.json": `{"locale": "en", "currency": "USD"}`,
		"README.md":     "# Sample Fit-Out\n",
		"skills/starter/SKILL.md": `---
name: starter-skill
version: 0.1.0
description: Safe starter skill.
scopes:
  - space:read
---

# Starter Assistant
Inspect records via declared tools and require HITL approval before external actions.
`,
		"tables/starter.json":    `{"id": "tbl_items", "fields": [{"key": "fld_item_code", "type": "text"}]}`,
		"workflows/starter.json": `{"id": "wf_starter", "nodes": [{"id": "n1", "type": "approval_gate"}]}`,
		"views/overview.tone.json": `{
  "schema_version": "tone.blocks/v1",
  "id": "overview-board",
  "title": "Overview",
  "root": {
    "id": "page-1",
    "type": "AppPage",
    "children": [
      {"id": "m1", "type": "MetricStrip", "binding": {"table_id": "tbl_items", "metrics": [{"field_key": "fld_item_code"}]}},
      {"id": "g1", "type": "DataGridBlock", "binding": {"table_id": "tbl_items", "columns": [{"field_key": "fld_item_code"}]}},
      {"id": "a1", "type": "ApprovalActionCard", "action": {"approval_kind": "starter.approve", "context_fields": ["fld_item_code"]}}
    ]
  }
}`,
	}

	for rel, content := range files {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func packFitoutArchiveForTest(t *testing.T, srcDir string, privKey ed25519.PrivateKey, keyID string) string {
	t.Helper()
	entries := make(map[string][]byte)
	checksums := make(map[string]string)

	if err := filepath.WalkDir(srcDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(srcDir, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == fitoutChecksumsFile || rel == fitoutSignatureFile {
			return nil
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		entries[rel] = data
		sum := sha256.Sum256(data)
		checksums[rel] = hex.EncodeToString(sum[:])
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	checksumsRaw, err := json.MarshalIndent(checksums, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	checksumsRaw = append(checksumsRaw, '\n')
	entries[fitoutChecksumsFile] = checksumsRaw

	if len(privKey) == ed25519.PrivateKeySize {
		sig := ed25519.Sign(privKey, checksumsRaw)
		doc := fitoutSignatureDoc{
			Algorithm:    "ed25519",
			KeyID:        keyID,
			SignatureB64: base64.StdEncoding.EncodeToString(sig),
			SignedAt:     time.Unix(0, 0).UTC().Format(time.RFC3339),
		}
		sigRaw, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		sigRaw = append(sigRaw, '\n')
		entries[fitoutSignatureFile] = sigRaw
	}

	return writeCustomTarGz(t, entries, false)
}

func TestFitoutArchiveGoldCertificationSignedAndUnsigned(t *testing.T) {
	bundleDir := createGoldFitoutBundleDir(t, "gold-demo")
	kp := generateTestKeyPair(t)
	pubPath := filepath.Join(t.TempDir(), "signing.pub")
	if err := os.WriteFile(pubPath, []byte(kp.PublicKeyB64+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	signedArchive := packFitoutArchiveForTest(t, bundleDir, kp.PrivateKey, kp.KeyID)
	unsignedArchive := packFitoutArchiveForTest(t, bundleDir, nil, "")

	// 1. Directory passes Gold
	var out, errBuf bytes.Buffer
	code := run(context.Background(), []string{"fitout", bundleDir, "--json"}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitPass {
		t.Fatalf("dir fitout failed: code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}
	var dirRep Report
	if err := json.Unmarshal(out.Bytes(), &dirRep); err != nil {
		t.Fatal(err)
	}
	if !dirRep.Passed || dirRep.Certification != TierGold {
		t.Fatalf("expected dir Gold, got passed=%v tier=%s checks=%+v", dirRep.Passed, dirRep.Certification, dirRep.Checks)
	}

	// 2. Signed .fdbpkg with --pubkey file + --require-signature passes Gold
	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{
		"fitout", signedArchive,
		"--pubkey", pubPath,
		"--require-signature",
		"--json",
	}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitPass {
		t.Fatalf("signed archive fitout failed: code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}
	var signedRep Report
	if err := json.Unmarshal(out.Bytes(), &signedRep); err != nil {
		t.Fatal(err)
	}
	if !signedRep.Passed || signedRep.Certification != TierGold {
		t.Fatalf("expected signed archive Gold, got passed=%v tier=%s checks=%+v", signedRep.Passed, signedRep.Certification, signedRep.Checks)
	}
	checkIDs := map[string]CheckStatus{}
	for _, c := range signedRep.Checks {
		checkIDs[c.ID] = c.Status
	}
	for _, requiredID := range []string{
		"fitout.archive_safety",
		"fitout.archive_checksums",
		"fitout.archive_signature",
		"fitout.spec_validate",
		"fitout.manifest",
		"fitout.bundle_secrets",
		"fitout.skill_safety",
		"fitout.tone_ir",
		"fitout.gold_readiness",
	} {
		if st, ok := checkIDs[requiredID]; !ok || st != StatusPass {
			t.Fatalf("expected check %q=pass, got ok=%v status=%q", requiredID, ok, st)
		}
	}

	// 3. Signed .fdbpkg with raw base64 --pubkey also passes Gold
	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{
		"fitout", "--pubkey", kp.PublicKeyB64, "--require-signature", "--json", signedArchive,
	}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitPass {
		t.Fatalf("signed archive (raw b64 pubkey) failed: code=%d err=%s", code, errBuf.String())
	}

	// 4. Unsigned .fdbpkg without --require-signature passes Gold
	out.Reset()
	errBuf.Reset()
	code = run(context.Background(), []string{"fitout", unsignedArchive, "--json"}, cliEnv{stdout: &out, stderr: &errBuf})
	if code != exitPass {
		t.Fatalf("unsigned archive fitout failed: code=%d out=%s err=%s", code, out.String(), errBuf.String())
	}
	var unsignedRep Report
	_ = json.Unmarshal(out.Bytes(), &unsignedRep)
	if !unsignedRep.Passed || unsignedRep.Certification != TierGold {
		t.Fatalf("expected unsigned archive Gold, got passed=%v tier=%s", unsignedRep.Passed, unsignedRep.Certification)
	}

	// 5. Signed .fdbpkg without --pubkey (signature present, not required) passes Gold
	noPubRep := runFitoutTargetSuite(signedArchive, fitoutSuiteOptions{})
	if !noPubRep.Passed || noPubRep.Certification != TierGold {
		t.Fatalf("expected signed archive without --pubkey Gold, got passed=%v tier=%s", noPubRep.Passed, noPubRep.Certification)
	}

	// 6. Gzip archive with non-.fdbpkg filename is detected via magic bytes
	altPath := filepath.Join(t.TempDir(), "bundle.tar.gz")
	rawPkg, err := os.ReadFile(signedArchive)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(altPath, rawPkg, 0o644); err != nil {
		t.Fatal(err)
	}
	if !isFitoutArchiveTarget(altPath) {
		t.Fatal("expected gzip magic bytes to detect archive target")
	}
	if isFitoutArchiveTarget("") {
		t.Fatal("empty path must not be archive target")
	}
	if _, err := loadFitoutPublicKey(""); err == nil {
		t.Fatal("empty pubkey must fail")
	}
}

func TestFitoutArchiveAdversarialFailures(t *testing.T) {
	bundleDir := createGoldFitoutBundleDir(t, "adv-demo")
	kp := generateTestKeyPair(t)
	otherKP := generateTestKeyPair(t)

	signedArchive := packFitoutArchiveForTest(t, bundleDir, kp.PrivateKey, kp.KeyID)
	unsignedArchive := packFitoutArchiveForTest(t, bundleDir, nil, "")

	// 1. Unsigned archive with --require-signature MUST fail
	rep := runFitoutTargetSuite(unsignedArchive, fitoutSuiteOptions{
		PubKey:           kp.PublicKeyB64,
		RequireSignature: true,
	})
	if rep.Passed || rep.Certification != TierFail {
		t.Fatalf("expected unsigned archive with --require-signature to fail, got %+v", rep)
	}

	// 2. Signed archive with wrong pubkey MUST fail
	rep = runFitoutTargetSuite(signedArchive, fitoutSuiteOptions{
		PubKey:           otherKP.PublicKeyB64,
		RequireSignature: true,
	})
	if rep.Passed || rep.Certification != TierFail {
		t.Fatalf("expected wrong pubkey to fail, got %+v", rep)
	}

	// 3. Invalid --pubkey base64 MUST fail
	rep = runFitoutTargetSuite(signedArchive, fitoutSuiteOptions{
		PubKey: "not-valid-base64!!!",
	})
	if rep.Passed {
		t.Fatal("expected invalid pubkey to fail")
	}

	// 4. Missing .fdbpkg file MUST fail
	rep = runFitoutTargetSuite(filepath.Join(t.TempDir(), "missing.fdbpkg"), fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected missing archive to fail")
	}

	// 5. Tampered checksums archive MUST fail with fitout.archive_checksums=fail
	tamperedArchive := writeCustomTarGz(t, map[string][]byte{
		"fitout.json":    []byte(`{"schema_version":"fdbase.fitout/v1","slug":"adv-demo","version":"0.1.0","name":{"en":"A"}}`),
		"checksums.json": []byte(`{"fitout.json":"0000000000000000000000000000000000000000000000000000000000000000"}`),
	}, false)
	rep = runFitoutTargetSuite(tamperedArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected tampered checksums archive to fail")
	}
	foundChecksumFail := false
	for _, c := range rep.Checks {
		if c.ID == "fitout.archive_checksums" && c.Status == StatusFail {
			foundChecksumFail = true
		}
	}
	if !foundChecksumFail {
		t.Fatalf("expected fitout.archive_checksums=fail, got checks=%+v", rep.Checks)
	}

	// 6. Zip-slip archive MUST fail with fitout.archive_safety=fail
	zipSlipArchive := writeCustomTarGz(t, map[string][]byte{
		"../escape.txt": []byte("evil"),
	}, true)
	rep = runFitoutTargetSuite(zipSlipArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected zip-slip archive to fail")
	}

	// 7. Archive with plaintext secret leak MUST fail certification
	secretDir := createGoldFitoutBundleDir(t, "secret-demo")
	_ = os.WriteFile(filepath.Join(secretDir, "leaked.txt"), []byte("token = ghp_1234567890abcdef1234567890abcdef\n"), 0o644)
	secretArchive := packFitoutArchiveForTest(t, secretDir, nil, "")
	rep = runFitoutTargetSuite(secretArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected secret leak inside archive to fail certification")
	}

	// 8. Archive missing fitout.json MUST fail spec_validate
	noSpecDir := createGoldFitoutBundleDir(t, "nospec-demo")
	_ = os.Remove(filepath.Join(noSpecDir, "fitout.json"))
	noSpecArchive := packFitoutArchiveForTest(t, noSpecDir, nil, "")
	rep = runFitoutTargetSuite(noSpecArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected archive missing fitout.json to fail")
	}

	// 9. Archive missing fdbase-extension.json MUST fail resolve
	noManifestDir := createGoldFitoutBundleDir(t, "nomanifest-demo")
	_ = os.Remove(filepath.Join(noManifestDir, "fdbase-extension.json"))
	noManifestArchive := packFitoutArchiveForTest(t, noManifestDir, nil, "")
	rep = runFitoutTargetSuite(noManifestArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected archive missing fdbase-extension.json to fail")
	}

	// 10. Unsigned archive with --pubkey (even WITHOUT --require-signature) MUST fail closed
	rep = runFitoutTargetSuite(unsignedArchive, fitoutSuiteOptions{
		PubKey:           kp.PublicKeyB64,
		RequireSignature: false,
	})
	if rep.Passed || rep.Certification != TierFail {
		t.Fatalf("expected unsigned archive with --pubkey to fail closed, got %+v", rep)
	}
	assertCheckStatus(t, rep, "fitout.archive_signature", StatusFail)

	// 11. Signed archive with --require-signature WITHOUT --pubkey MUST fail closed
	rep = runFitoutTargetSuite(signedArchive, fitoutSuiteOptions{
		RequireSignature: true,
	})
	if rep.Passed || rep.Certification != TierFail {
		t.Fatalf("expected --require-signature without --pubkey to fail closed, got %+v", rep)
	}
	assertCheckStatus(t, rep, "fitout.archive_signature", StatusFail)

	// 12. 0-byte signature.ed25519 MUST fail closed even without --require-signature
	zeroSigRaw := map[string][]byte{
		"fitout.json":       []byte(`{"schema_version":"fdbase.fitout/v1","slug":"adv-demo","version":"0.1.0","name":{"en":"A"}}`),
		"signature.ed25519": []byte{},
	}
	sumFitout := sha256.Sum256(zeroSigRaw["fitout.json"])
	zeroSigRaw["checksums.json"] = []byte(`{"fitout.json":"` + hex.EncodeToString(sumFitout[:]) + `"}`)
	zeroSigArchive := writeCustomTarGz(t, zeroSigRaw, false)
	rep = runFitoutTargetSuite(zeroSigArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected 0-byte signature.ed25519 to fail closed")
	}
	assertCheckStatus(t, rep, "fitout.archive_signature", StatusFail)

	// 13. Symlink entry MUST fail fitout.archive_safety
	symlinkArchive := writeRawTarGzHeaders(t, []rawTarEntry{
		{hdr: &tar.Header{Typeflag: tar.TypeSymlink, Name: "evil-link", Linkname: "/etc/passwd", Mode: 0o777}},
	})
	rep = runFitoutTargetSuite(symlinkArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected symlink entry to fail")
	}
	assertCheckStatus(t, rep, "fitout.archive_safety", StatusFail)

	// 14. Hardlink entry MUST fail fitout.archive_safety
	hardlinkArchive := writeRawTarGzHeaders(t, []rawTarEntry{
		{hdr: &tar.Header{Typeflag: tar.TypeLink, Name: "evil-hard", Linkname: "/etc/passwd", Mode: 0o644}},
	})
	rep = runFitoutTargetSuite(hardlinkArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected hardlink entry to fail")
	}
	assertCheckStatus(t, rep, "fitout.archive_safety", StatusFail)

	// 15. Duplicate tar entry (including duplicate checksums.json) MUST fail fitout.archive_safety
	dupArchive := writeRawTarGzHeaders(t, []rawTarEntry{
		{hdr: &tar.Header{Typeflag: tar.TypeReg, Name: "checksums.json", Mode: 0o644, Size: 2}, data: []byte("{}")},
		{hdr: &tar.Header{Typeflag: tar.TypeReg, Name: "checksums.json", Mode: 0o644, Size: 2}, data: []byte("{}")},
	})
	rep = runFitoutTargetSuite(dupArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected duplicate checksums.json to fail")
	}
	assertCheckStatus(t, rep, "fitout.archive_safety", StatusFail)

	// 16. Windows drive-letter path MUST fail fitout.archive_safety
	winDriveArchive := writeCustomTarGz(t, map[string][]byte{
		"C:evil.txt": []byte("evil"),
	}, true)
	rep = runFitoutTargetSuite(winDriveArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected Windows drive-letter path to fail")
	}
	assertCheckStatus(t, rep, "fitout.archive_safety", StatusFail)

	// 17. Unlisted extra payload file MUST fail fitout.archive_checksums
	unlistedRaw := map[string][]byte{
		"fitout.json":    zeroSigRaw["fitout.json"],
		"checksums.json": zeroSigRaw["checksums.json"],
		"extra.txt":      []byte("sneaky"),
	}
	unlistedArchive := writeCustomTarGz(t, unlistedRaw, false)
	rep = runFitoutTargetSuite(unlistedArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected unlisted payload file to fail checksums")
	}
	assertCheckStatus(t, rep, "fitout.archive_checksums", StatusFail)

	// 18. Missing checksummed file MUST fail fitout.archive_checksums
	missingFileArchive := writeCustomTarGz(t, map[string][]byte{
		"checksums.json": []byte(`{"ghost.txt":"0000000000000000000000000000000000000000000000000000000000000000"}`),
	}, false)
	rep = runFitoutTargetSuite(missingFileArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected missing checksummed file to fail checksums")
	}
	assertCheckStatus(t, rep, "fitout.archive_checksums", StatusFail)

	// 19. storage_isolation="none" MUST PASS Gold; invalid "shared_rls" MUST FAIL spec_validate
	noneDir := createGoldFitoutBundleDir(t, "none-iso")
	noneSpec := `{
  "schema_version": "fdbase.fitout/v1",
  "slug": "none-iso",
  "version": "0.1.0",
  "name": {"en": "None Isolation", "zh-CN": "无独立 Schema"},
  "storage_isolation": "none",
  "defaults_file": "defaults.json"
}`
	if err := os.WriteFile(filepath.Join(noneDir, "fitout.json"), []byte(noneSpec), 0o644); err != nil {
		t.Fatal(err)
	}
	noneArchive := packFitoutArchiveForTest(t, noneDir, nil, "")
	rep = runFitoutTargetSuite(noneArchive, fitoutSuiteOptions{})
	if !rep.Passed || rep.Certification != TierGold {
		t.Fatalf("expected storage_isolation=none archive to pass Gold, got passed=%v tier=%s checks=%+v", rep.Passed, rep.Certification, rep.Checks)
	}

	badIsoDir := createGoldFitoutBundleDir(t, "bad-iso")
	badSpec := `{
  "schema_version": "fdbase.fitout/v1",
  "slug": "bad-iso",
  "version": "0.1.0",
  "name": {"en": "Bad Isolation", "zh-CN": "非法隔离"},
  "storage_isolation": "shared_rls",
  "defaults_file": "defaults.json"
}`
	if err := os.WriteFile(filepath.Join(badIsoDir, "fitout.json"), []byte(badSpec), 0o644); err != nil {
		t.Fatal(err)
	}
	badIsoArchive := packFitoutArchiveForTest(t, badIsoDir, nil, "")
	rep = runFitoutTargetSuite(badIsoArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected storage_isolation=shared_rls to fail fitout.spec_validate")
	}
	assertCheckStatus(t, rep, "fitout.spec_validate", StatusFail)
}

type rawTarEntry struct {
	hdr  *tar.Header
	data []byte
}

func writeRawTarGzHeaders(t *testing.T, entries []rawTarEntry) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "raw.fdbpkg")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		if err := tw.WriteHeader(e.hdr); err != nil {
			t.Fatal(err)
		}
		if len(e.data) > 0 {
			if _, err := tw.Write(e.data); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return p
}

func assertCheckStatus(t *testing.T, rep *Report, id string, want CheckStatus) {
	t.Helper()
	for _, c := range rep.Checks {
		if c.ID == id {
			if c.Status != want {
				t.Fatalf("check %q: want status %q, got %q (detail=%s)", id, want, c.Status, c.Detail)
			}
			return
		}
	}
	t.Fatalf("check %q not found in report checks=%+v", id, rep.Checks)
}

func writeCustomTarGz(t *testing.T, entries map[string][]byte, rawNames bool) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "custom.fdbpkg")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	names := make([]string, 0, len(entries))
	for name := range entries {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		_ = rawNames
		data := entries[name]
		hdr := &tar.Header{
			Typeflag: tar.TypeReg,
			Name:     name,
			Mode:     0o644,
			Size:     int64(len(data)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return p
}
