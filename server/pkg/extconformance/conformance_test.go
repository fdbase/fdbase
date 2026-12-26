package extconformance

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestValidateEgressDomains_UniversalSSRFGuard(t *testing.T) {
	good := []string{"api.github.com", "*.slack.com", "open.feishu.cn"}
	if errs := ValidateEgressDomains(good); len(errs) != 0 {
		t.Fatalf("expected valid egressDomains, got %v", errs)
	}

	badCases := []string{
		"*",
		"*.com",
		"*.co.uk",
		"localhost",
		"foo.localhost",
		"metadata.google.internal",
		"svc.internal",
		"printer.local",
		"169.254.169.254",
		"127.0.0.1",
		"10.0.0.1",
		"::1",
		"https://api.github.com",
		"api.github.com:443",
		"api.*.github.com",
	}
	for _, bad := range badCases {
		if errs := ValidateEgressDomains([]string{bad}); len(errs) == 0 {
			t.Errorf("expected egressDomain %q to be rejected", bad)
		}
	}
}

func TestValidateConfigSchemaSecrets_RecursiveHardFail(t *testing.T) {
	// Nested properties, array items, allOf, anyOf, oneOf must ALL be inspected!
	badSchema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"oauth": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"client_secret": map[string]any{"type": "string"}, // missing x-secret!
				},
			},
			"accounts": map[string]any{
				"type": "array",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"api_token": map[string]any{"type": "string"}, // missing x-secret!
					},
				},
			},
			"bad_type": map[string]any{
				"type":     "integer",
				"x-secret": true, // non-string x-secret!
			},
		},
		"allOf": []any{
			map[string]any{
				"properties": map[string]any{
					"webhook_secret": map[string]any{"type": "string"}, // missing x-secret!
				},
			},
		},
		"anyOf": []any{
			map[string]any{
				"properties": map[string]any{
					"private_key": map[string]any{"type": "string"}, // missing x-secret!
				},
			},
		},
		"oneOf": []any{
			map[string]any{
				"properties": map[string]any{
					"access_key": map[string]any{"type": "string"}, // missing x-secret!
				},
			},
		},
	}
	errs := ValidateConfigSchemaSecrets(badSchema)
	if len(errs) != 6 {
		t.Fatalf("expected 6 recursive x-secret errors, got %d: %v", len(errs), errs)
	}

	// Manifest containing nested unannotated secret MUST FAIL (not warn!).
	raw := `{
		"schemaVersion": "fdbase.ext/v2",
		"id": "fdbase.ext-test",
		"slug": "ext-test",
		"version": "0.1.0",
		"name": {"en": "Test", "zh-CN": "测试"},
		"license": "Apache-2.0",
		"runtime": {"tier": "sidecar", "transport": "unix_socket"},
		"provides": ["ext:ext-test"],
		"configSchema": {
			"type": "object",
			"oneOf": [{"properties": {"bot_token": {"type": "string"}}}]
		}
	}`
	rep := ValidateManifestBytes("test", []byte(raw))
	if rep.Passed {
		t.Fatalf("expected manifest with unannotated nested secret to FAIL, got %+v", rep)
	}
}

func TestValidateCapabilityDAG_DetectsCycles(t *testing.T) {
	a := &extsdk.ManifestV2{Slug: "ext-a", Provides: []string{"cap.a/v1"}, Requires: []string{"cap.b/v1"}}
	b := &extsdk.ManifestV2{Slug: "ext-b", Provides: []string{"cap.b/v1"}, Requires: []string{"cap.a/v1"}}
	if err := ValidateCapabilityDAG([]*extsdk.ManifestV2{a, b}); err == nil {
		t.Fatal("expected cycle error between ext-a and ext-b")
	}

	c := &extsdk.ManifestV2{Slug: "ext-c", Provides: []string{"cap.c/v1"}}
	d := &extsdk.ManifestV2{Slug: "ext-d", Provides: []string{"cap.d/v1"}, Requires: []string{"cap.c/v1"}}
	if err := ValidateCapabilityDAG([]*extsdk.ManifestV2{c, d}); err != nil {
		t.Fatalf("expected acyclic DAG to pass, got %v", err)
	}
}

func TestValidateIconSVG_XSSAndSizeLimit(t *testing.T) {
	good := []byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="11" fill="#111"/></svg>`)
	if err := ValidateIconSVG(good); err != nil {
		t.Fatalf("expected valid icon.svg to pass, got %v", err)
	}
	for _, bad := range []string{
		`<svg><script>alert(1)</script></svg>`,
		`<svg><foreignObject><div>hi</div></foreignObject></svg>`,
		`<svg onload="alert(1)"></svg>`,
		`<svg><a href="javascript:alert(1)"></a></svg>`,
		`<svg><image href="https://evil.example/x.png"/></svg>`,
		`<svg>` + strings.Repeat("a", MaxIconSVGBytes+10) + `</svg>`,
	} {
		if err := ValidateIconSVG([]byte(bad)); err == nil {
			t.Errorf("expected bad icon.svg %q to fail", bad[:min(40, len(bad))])
		}
	}
}

func TestPackVerifyAndTUFLiteRevocation(t *testing.T) {
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	delPub, delPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	// Build a valid Tier 2 plugin directory.
	dir := t.TempDir()
	manifest := `{
		"schemaVersion": "fdbase.ext/v2",
		"id": "fdbase.ext-demo",
		"slug": "ext-demo",
		"version": "0.12.0",
		"name": {"en": "Demo", "zh-CN": "示例"},
		"license": "Apache-2.0",
		"runtime": {"tier": "sidecar", "transport": "unix_socket", "healthcheck": "/healthz"},
		"provides": ["ext:ext-demo"],
		"permissions": {"egressDomains": ["api.github.com"]},
		"uiSlots": [{
			"id": "demo-nav",
			"slot": "nav.workspace",
			"entry": "/apps/ext-demo/index.html",
			"props": {"nav_key": "demo-app"}
		}]
	}`
	_ = os.WriteFile(filepath.Join(dir, "fdbase-extension.json"), []byte(manifest), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "icon.svg"), []byte(`<svg viewBox="0 0 48 48"><rect width="48" height="48"/></svg>`), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "README.md"), []byte("# Demo\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "bin"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "bin", "ext-demo"), []byte("#!/usr/bin/env sh\necho hi\n"), 0o755)

	// Directory conformance check passes!
	dirRep := ValidatePluginDir(dir)
	if !dirRep.Passed {
		t.Fatalf("ValidatePluginDir failed: %+v", dirRep.Checks)
	}

	// Deterministic PAX pack + Ed25519 sign!
	var buf1, buf2 bytes.Buffer
	packOpts := PackOptions{
		OS:               "linux",
		Arch:             "amd64",
		Entrypoint:       "bin/ext-demo",
		PrivateKey:       delPriv,
		Role:             TUFRoleTier2Official,
		RequireSignature: true,
	}
	res1, err := PackDir(dir, &buf1, packOpts)
	if err != nil {
		t.Fatalf("PackDir #1 failed: %v", err)
	}
	res2, err := PackDir(dir, &buf2, packOpts)
	if err != nil {
		t.Fatalf("PackDir #2 failed: %v", err)
	}
	if res1.SHA256 != res2.SHA256 || !bytes.Equal(buf1.Bytes(), buf2.Bytes()) {
		t.Fatal("expected byte-identical deterministic .fdbpkg output")
	}

	// Create signed TUF-Lite root.json delegating delPub!
	root := &TUFTrustRoot{
		SchemaVersion: "fdbase.tuf-root/v1",
		Version:       1,
		GeneratedAt:   time.Now().UTC().Format(time.RFC3339),
		ExpiresAt:     time.Now().UTC().Add(24 * time.Hour).Format(time.RFC3339),
		Keys: []TUFKeyEntry{{
			KeyID:        KeyIDFromPublicKey(delPub),
			PublicKeyB64: base64.StdEncoding.EncodeToString(delPub),
			Role:         TUFRoleTier2Official,
		}},
	}
	if err := root.SignRoot(rootPriv); err != nil {
		t.Fatalf("SignRoot failed: %v", err)
	}

	// Verify with TUF-Lite root succeeds!
	verRep, err := VerifyPackage(bytes.NewReader(buf1.Bytes()), "ext-demo.fdbpkg", VerifyPackageOptions{
		TUFRoot:          root,
		ColdRootKeys:     []ed25519.PublicKey{rootPub},
		RequireSignature: true,
		TargetOS:         "linux",
		TargetArch:       "amd64",
	})
	if err != nil || !verRep.SignatureVerified || !verRep.Report.Passed {
		t.Fatalf("VerifyPackage with TUF root failed: err=%v rep=%+v", err, verRep.Report.Checks)
	}

	// Revoking the package slug@version MUST fail verification!
	rev := &TUFRevocations{
		SchemaVersion:   "fdbase.tuf-revocations/v1",
		Version:         1,
		RevokedPackages: []string{"ext-demo@0.12.0"},
	}
	if _, err := VerifyPackage(bytes.NewReader(buf1.Bytes()), "ext-demo.fdbpkg", VerifyPackageOptions{
		TUFRoot:          root,
		ColdRootKeys:     []ed25519.PublicKey{rootPub},
		Revocations:      rev,
		RequireSignature: true,
		TargetOS:         "linux",
		TargetArch:       "amd64",
	}); err == nil {
		t.Fatal("expected revoked package to fail verification")
	}

	// Wrong target arch MUST fail!
	if _, err := VerifyPackage(bytes.NewReader(buf1.Bytes()), "ext-demo.fdbpkg", VerifyPackageOptions{
		TrustedPublicKeys: []ed25519.PublicKey{delPub},
		RequireSignature:  true,
		TargetOS:          "darwin",
		TargetArch:        "arm64",
	}); err == nil {
		t.Fatal("expected os/arch mismatch to fail verification")
	}
}
