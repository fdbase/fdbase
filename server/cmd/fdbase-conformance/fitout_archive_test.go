package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/fitout"
)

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

func packFitoutArchiveForTest(t *testing.T, srcDir string, opts fitout.PackOptions) string {
	t.Helper()
	outPath := filepath.Join(t.TempDir(), "bundle.fdbpkg")
	f, err := os.Create(outPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := fitout.PackDir(srcDir, f, opts); err != nil {
		t.Fatalf("PackDir: %v", err)
	}
	return outPath
}

func TestFitoutArchiveGoldCertificationSignedAndUnsigned(t *testing.T) {
	bundleDir := createGoldFitoutBundleDir(t, "gold-demo")
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	pubPath := filepath.Join(t.TempDir(), "signing.pub")
	if err := os.WriteFile(pubPath, []byte(kp.PublicKeyB64+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	signedArchive := packFitoutArchiveForTest(t, bundleDir, fitout.PackOptions{
		PrivateKey: kp.PrivateKey,
		KeyID:      kp.KeyID,
	})
	unsignedArchive := packFitoutArchiveForTest(t, bundleDir, fitout.PackOptions{})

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
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	otherKP, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	signedArchive := packFitoutArchiveForTest(t, bundleDir, fitout.PackOptions{
		PrivateKey: kp.PrivateKey,
		KeyID:      kp.KeyID,
	})
	unsignedArchive := packFitoutArchiveForTest(t, bundleDir, fitout.PackOptions{})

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
	secretArchive := packFitoutArchiveForTest(t, secretDir, fitout.PackOptions{})
	rep = runFitoutTargetSuite(secretArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected secret leak inside archive to fail certification")
	}

	// 8. Archive missing fitout.json MUST fail spec_validate
	noSpecDir := createGoldFitoutBundleDir(t, "nospec-demo")
	_ = os.Remove(filepath.Join(noSpecDir, "fitout.json"))
	noSpecArchive := packFitoutArchiveForTest(t, noSpecDir, fitout.PackOptions{})
	rep = runFitoutTargetSuite(noSpecArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected archive missing fitout.json to fail")
	}

	// 9. Archive missing fdbase-extension.json MUST fail resolve
	noManifestDir := createGoldFitoutBundleDir(t, "nomanifest-demo")
	_ = os.Remove(filepath.Join(noManifestDir, "fdbase-extension.json"))
	noManifestArchive := packFitoutArchiveForTest(t, noManifestDir, fitout.PackOptions{})
	rep = runFitoutTargetSuite(noManifestArchive, fitoutSuiteOptions{})
	if rep.Passed {
		t.Fatal("expected archive missing fdbase-extension.json to fail")
	}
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
	for name, data := range entries {
		_ = rawNames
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
