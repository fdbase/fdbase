package manifest_test

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const sampleTrustedESMManifestJSON = `{
  "schemaVersion": "fdbase.ext/v2",
  "id": "fdbase.plugin-tables-pro",
  "slug": "plugin-tables-pro",
  "version": "1.2.0",
  "name": { "en": "FDBase Tables Pro", "zh-CN": "多维表格旗舰工作台" },
  "license": "Apache-2.0",
  "runtime": { "tier": "declarative", "transport": "none" },
  "ui": {
    "renderMode": "trusted_esm",
    "hostSdkRange": ">=1.0.0 <2.0.0",
    "entry": "/api/v1/ext/trusted-esm/plugin-tables-pro/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/entry.mjs",
    "platforms": ["web", "desktop"],
    "mobileFallback": "tone_ir_compact"
  },
  "uiSlots": [
    {
      "id": "tables-pro-route",
      "slot": "view.route",
      "renderMode": "trusted_esm",
      "hostSdkRange": ">=1.0.0 <2.0.0",
      "entry": "entry.mjs"
    }
  ]
}`

const sampleThirdPartyToneIRManifestJSON = `{
  "schemaVersion": "fdbase.ext/v2",
  "id": "acme.crm-widget",
  "slug": "acme-crm-widget",
  "version": "0.4.0",
  "name": { "en": "Acme CRM Widget" },
  "license": "MIT",
  "runtime": { "tier": "declarative", "transport": "none" },
  "ui": {
    "renderMode": "tone_ir",
    "hostSdkRange": ">=1.0.0 <2.0.0"
  },
  "uiSlots": [
    {
      "id": "crm-panel",
      "slot": "space.rightPanel",
      "renderMode": "sandboxed_iframe",
      "entry": "/apps/acme-crm-widget/index.html"
    }
  ]
}`

func mustGenEd25519Key(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	return pub, priv
}

func TestOfficialRootPublicKeysPinned(t *testing.T) {
	keys := manifest.OfficialRootPublicKeys()
	if len(keys) != 1 || len(keys[0]) != ed25519.PublicKeySize {
		t.Fatalf("expected 1 pinned official Ed25519 root key, got %d", len(keys))
	}
}

func TestTrustedESMAdmission_AcceptsOfficialEd25519SignedPlugin(t *testing.T) {
	officialPub, officialPriv := mustGenEd25519Key(t)
	payload := []byte(sampleTrustedESMManifestJSON)
	sig := ed25519.Sign(officialPriv, payload)

	// 1. Raw/base64 signature accepted.
	m, err := manifest.ValidateManifestV2Bytes(payload, manifest.TrustedESMAdmissionOptions{
		HostSDKVersion:   "1.2.3",
		OfficialRootKeys: []ed25519.PublicKey{officialPub},
		SignedPayload:    payload,
		Signature:        []byte(base64.StdEncoding.EncodeToString(sig)),
	})
	if err != nil {
		t.Fatalf("expected official signed trusted_esm manifest to pass, got %v", err)
	}
	if !m.UsesTrustedESM() {
		t.Fatal("expected UsesTrustedESM() = true")
	}

	// 2. Canonical SignatureDocument JSON envelope accepted.
	docJSON, err := json.Marshal(manifest.OfficialSignatureDocument{
		Algorithm:    "ed25519",
		KeyID:        manifest.KeyIDFromEd25519PublicKey(officialPub),
		SignatureB64: base64.StdEncoding.EncodeToString(sig),
		SignedAt:     "2026-01-01T00:00:00Z",
	})
	if err != nil {
		t.Fatalf("marshal sig doc: %v", err)
	}
	if _, err := manifest.ValidateManifestV2Bytes(payload, manifest.TrustedESMAdmissionOptions{
		HostSDKVersion:   "1.0.0",
		OfficialRootKeys: []ed25519.PublicKey{officialPub},
		SignedPayload:    payload,
		Signature:        docJSON,
	}); err != nil {
		t.Fatalf("expected official signed JSON doc to pass, got %v", err)
	}
}

func TestTrustedESMAdmission_RejectsUnsignedThirdPartyAndTampered(t *testing.T) {
	officialPub, officialPriv := mustGenEd25519Key(t)
	thirdPartyPub, thirdPartyPriv := mustGenEd25519Key(t)
	payload := []byte(sampleTrustedESMManifestJSON)

	// 1. Unsigned plugin declaring trusted_esm MUST be hard-rejected.
	if _, err := manifest.ValidateManifestV2Bytes(payload, manifest.TrustedESMAdmissionOptions{
		HostSDKVersion:   "1.0.0",
		OfficialRootKeys: []ed25519.PublicKey{officialPub},
	}); !errors.Is(err, manifest.ErrTrustedESMRequiresOfficialSignature) {
		t.Fatalf("expected ErrTrustedESMRequiresOfficialSignature for unsigned plugin, got %v", err)
	}

	// 2. Third-party Ed25519 signature (non-official key) MUST be hard-rejected.
	thirdPartySig := ed25519.Sign(thirdPartyPriv, payload)
	thirdPartyDoc, _ := json.Marshal(manifest.OfficialSignatureDocument{
		Algorithm:    "ed25519",
		KeyID:        manifest.KeyIDFromEd25519PublicKey(thirdPartyPub),
		SignatureB64: base64.StdEncoding.EncodeToString(thirdPartySig),
	})
	if _, err := manifest.ValidateManifestV2Bytes(payload, manifest.TrustedESMAdmissionOptions{
		HostSDKVersion:   "1.0.0",
		OfficialRootKeys: []ed25519.PublicKey{officialPub},
		Signature:        thirdPartyDoc,
	}); !errors.Is(err, manifest.ErrTrustedESMUntrustedSigner) {
		t.Fatalf("expected ErrTrustedESMUntrustedSigner for third-party key doc, got %v", err)
	}
	if _, err := manifest.ValidateManifestV2Bytes(payload, manifest.TrustedESMAdmissionOptions{
		HostSDKVersion:   "1.0.0",
		OfficialRootKeys: []ed25519.PublicKey{officialPub},
		Signature:        thirdPartySig,
	}); !errors.Is(err, manifest.ErrTrustedESMInvalidSignature) {
		t.Fatalf("expected ErrTrustedESMInvalidSignature for third-party raw sig, got %v", err)
	}

	// 3. Tampered payload signed by official key MUST be hard-rejected.
	officialSig := ed25519.Sign(officialPriv, payload)
	tampered := append([]byte(nil), payload...)
	tampered = append(tampered, ' ')
	if _, err := manifest.ValidateManifestV2Bytes(tampered, manifest.TrustedESMAdmissionOptions{
		HostSDKVersion:   "1.0.0",
		OfficialRootKeys: []ed25519.PublicKey{officialPub},
		SignedPayload:    tampered,
		Signature:        officialSig,
	}); !errors.Is(err, manifest.ErrTrustedESMInvalidSignature) {
		t.Fatalf("expected ErrTrustedESMInvalidSignature for tampered payload, got %v", err)
	}

	// 4. Slot-level trusted_esm without top-level ui.renderMode MUST also be rejected when unsigned.
	slotOnlyESM := []byte(`{
	  "schemaVersion": "fdbase.ext/v2",
	  "id": "thirdparty.sneaky",
	  "slug": "thirdparty-sneaky",
	  "version": "1.0.0",
	  "name": { "en": "Sneaky" },
	  "license": "MIT",
	  "runtime": { "tier": "declarative", "transport": "none" },
	  "uiSlots": [{
	    "id": "sneak",
	    "slot": "view.route",
	    "renderMode": "trusted_esm",
	    "hostSdkRange": ">=1.0.0 <2.0.0",
	    "entry": "evil.mjs"
	  }]
	}`)
	if _, err := manifest.ValidateManifestV2Bytes(slotOnlyESM, manifest.TrustedESMAdmissionOptions{
		HostSDKVersion:   "1.0.0",
		OfficialRootKeys: []ed25519.PublicKey{officialPub},
	}); !errors.Is(err, manifest.ErrTrustedESMRequiresOfficialSignature) {
		t.Fatalf("expected slot-only unsigned trusted_esm to be rejected, got %v", err)
	}
}

func TestTrustedESMAdmission_HostSDKRangeIncompatibleReturnsStructuredError(t *testing.T) {
	officialPub, officialPriv := mustGenEd25519Key(t)
	payload := []byte(sampleTrustedESMManifestJSON)
	sig := ed25519.Sign(officialPriv, payload)

	_, err := manifest.ValidateManifestV2Bytes(payload, manifest.TrustedESMAdmissionOptions{
		HostSDKVersion:   "2.0.0",
		OfficialRootKeys: []ed25519.PublicKey{officialPub},
		Signature:        sig,
	})
	if !errors.Is(err, extsdk.ErrIncompatibleHostSDK) {
		t.Fatalf("expected ErrIncompatibleHostSDK for host 2.0.0 vs >=1.0.0 <2.0.0, got %v", err)
	}
	var sdkErr *extsdk.HostSDKIncompatibleError
	if !errors.As(err, &sdkErr) {
		t.Fatalf("expected *extsdk.HostSDKIncompatibleError, got %T", err)
	}
	if sdkErr.HostVersion != "2.0.0" || sdkErr.RangeExpr != ">=1.0.0 <2.0.0" {
		t.Fatalf("unexpected HostSDKIncompatibleError fields: %+v", sdkErr)
	}
}

func TestThirdPartyPluginsLockedToToneIRAndSandboxedIframePassWithoutOfficialKey(t *testing.T) {
	m, err := manifest.ValidateManifestV2Bytes([]byte(sampleThirdPartyToneIRManifestJSON), manifest.TrustedESMAdmissionOptions{
		HostSDKVersion: "1.1.0",
	})
	if err != nil {
		t.Fatalf("expected third-party tone_ir/sandboxed_iframe plugin to pass without official signature, got %v", err)
	}
	if m.UsesTrustedESM() {
		t.Fatal("expected UsesTrustedESM() = false for third-party plugin")
	}
}
