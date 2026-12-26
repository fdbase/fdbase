package manifest

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// DefaultHostSDKVersion is the current canonical FDBase shell host SDK version.
	DefaultHostSDKVersion = "1.0.0"

	// OfficialRootPublicKeyPEM pins the official FDBase first-party Ed25519 SPKI root public key.
	// Only first-party bundles signed by this official root key may declare ui.renderMode="trusted_esm".
	OfficialRootPublicKeyPEM = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAxhBFruGS9/M7uPjR3jxFaMFGpMcl0N7BuRGupbsRelc=\n-----END PUBLIC KEY-----\n"
)

// Sentinel errors for Tier 1.5 Trusted ESM admission control.
var (
	ErrTrustedESMRequiresOfficialSignature = errors.New("manifest: trusted_esm renderMode is restricted to official Ed25519-signed first-party plugins")
	ErrTrustedESMInvalidSignature          = errors.New("manifest: invalid official Ed25519 signature for trusted_esm plugin")
	ErrTrustedESMUntrustedSigner           = errors.New("manifest: signer key is not in the official FDBase Ed25519 root key set")
	ErrTrustedESMMissingHostSDKRange       = errors.New("manifest: trusted_esm plugin must declare a valid hostSdkRange")
)

// OfficialSignatureDocument matches the canonical signature.ed25519 JSON envelope.
type OfficialSignatureDocument struct {
	Algorithm    string `json:"algorithm"`
	KeyID        string `json:"key_id"`
	SignatureB64 string `json:"signature_b64"`
	SignedAt     string `json:"signed_at,omitempty"`
}

// TrustedESMAdmissionOptions configures cryptographic admission checks for ManifestV2.
type TrustedESMAdmissionOptions struct {
	// HostSDKVersion is the running shell SDK version (defaults to DefaultHostSDKVersion when empty).
	HostSDKVersion string
	// OfficialRootKeys overrides the compiled-in official Ed25519 root public keys (intended for key rotation/tests).
	// When empty, OfficialRootPublicKeys() is always enforced.
	OfficialRootKeys []ed25519.PublicKey
	// SignedPayload is the exact byte payload covered by Signature (e.g. manifest JSON or checksums.json).
	SignedPayload []byte
	// Signature carries raw 64-byte Ed25519 signature, base64/hex string, or OfficialSignatureDocument JSON.
	Signature []byte
	// TUFVerifier optionally enables offline TUF-Lite delegated key & revocation verification
	// anchored on OfficialRootPublicKeys(). When nil, direct OfficialRootKeys verification is used.
	TUFVerifier *TUFLiteVerifier
}

// OfficialRootPublicKeys returns a fresh copy of the compiled-in official FDBase Ed25519 root keys.
func OfficialRootPublicKeys() []ed25519.PublicKey {
	block, _ := pem.Decode([]byte(OfficialRootPublicKeyPEM))
	if block == nil {
		return nil
	}
	pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil
	}
	pub, ok := pubAny.(ed25519.PublicKey)
	if !ok || len(pub) != ed25519.PublicKeySize {
		return nil
	}
	cp := make(ed25519.PublicKey, len(pub))
	copy(cp, pub)
	return []ed25519.PublicKey{cp}
}

// KeyIDFromEd25519PublicKey returns the canonical 16-hex-char key fingerprint (first 8 bytes of SHA-256).
func KeyIDFromEd25519PublicKey(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:8])
}

// ValidateHostSDKRange checks hostVer against rangeExpr and returns a structured
// *extsdk.HostSDKIncompatibleError (wrapping extsdk.ErrIncompatibleHostSDK) on mismatch.
func ValidateHostSDKRange(hostVer, rangeExpr string) error {
	return extsdk.ValidateHostSDKRange(hostVer, rangeExpr)
}

// ValidateManifestV2Bytes parses a v2 extension manifest and enforces kernel-level
// Tier 1.5 Trusted ESM Ed25519 signature and HostSDKRange admission rules.
func ValidateManifestV2Bytes(data []byte, opts TrustedESMAdmissionOptions) (*extsdk.ManifestV2, error) {
	m, err := extsdk.ParseManifestV2(data)
	if err != nil {
		return nil, err
	}
	if len(opts.SignedPayload) == 0 {
		opts.SignedPayload = data
	}
	if err := ValidateManifestV2(m, opts); err != nil {
		return nil, err
	}
	return m, nil
}

// ValidateManifestV2 enforces microkernel-level invariants on ManifestV2:
//  1. Standard ManifestV2 schema & x-secret string schema checks.
//  2. Unbypassable Tier 1.5 Trusted ESM security boundary: any plugin declaring
//     renderMode="trusted_esm" MUST pass Ed25519 signature verification against the
//     official FDBase root public key set. Unsigned or third-party signed plugins
//     are hard-rejected (third-party plugins remain locked to Tier 1 tone_ir and
//     Tier 2 sandboxed_iframe).
//  3. HostSDKRange compatibility check against the running host SDK version.
func ValidateManifestV2(m *extsdk.ManifestV2, opts TrustedESMAdmissionOptions) error {
	if err := m.Validate(); err != nil {
		return err
	}
	if len(m.ConfigSchema) > 0 {
		if badPath, badType := findInvalidSecretFieldType(m.ConfigSchema); badType != "" {
			return fmt.Errorf("configSchema secret field %q must have type \"string\", got %q", badPath, badType)
		}
	}
	if m.Storage != nil && m.Storage.PGIsolation == extsdk.IsolationAppSchema && m.Storage.SchemaName != "" {
		if !matchesAppSchemaName(m.Storage.SchemaName, m.Slug) {
			expected := "app_" + strings.ReplaceAll(m.Slug, "-", "_")
			return fmt.Errorf("storage.schemaName %q does not match slug %q (expected %q)", m.Storage.SchemaName, m.Slug, expected)
		}
	}

	hostVer := strings.TrimSpace(opts.HostSDKVersion)
	if hostVer == "" {
		hostVer = DefaultHostSDKVersion
	}

	if m.UsesTrustedESM() {
		if opts.TUFVerifier != nil {
			if _, err := opts.TUFVerifier.Verify(TUFRoleTier15FirstParty, m.Slug, m.Version, "", opts.SignedPayload, opts.Signature); err != nil {
				return err
			}
		} else if _, err := VerifyOfficialTrustedESMSignature(opts.SignedPayload, opts.Signature, opts.OfficialRootKeys); err != nil {
			return err
		}
		sdkRange := m.EffectiveHostSDKRange()
		if strings.TrimSpace(sdkRange) == "" {
			return ErrTrustedESMMissingHostSDKRange
		}
		if err := ValidateHostSDKRange(hostVer, sdkRange); err != nil {
			return err
		}
		for i := range m.UISlots {
			if slotRange := strings.TrimSpace(m.UISlots[i].HostSDKRange); slotRange != "" {
				if err := ValidateHostSDKRange(hostVer, slotRange); err != nil {
					return fmt.Errorf("uiSlots[%d]: %w", i, err)
				}
			}
		}
		return nil
	}

	// Non-trusted_esm plugins (Tier 1 tone_ir / Tier 2 sandboxed_iframe) that voluntarily
	// declare a hostSdkRange still get compatibility enforcement without needing an official signature.
	if sdkRange := m.EffectiveHostSDKRange(); sdkRange != "" {
		if err := ValidateHostSDKRange(hostVer, sdkRange); err != nil {
			return err
		}
	}
	return nil
}

// VerifyOfficialTrustedESMSignature verifies that sig is a valid Ed25519 signature over payload
// produced by one of officialKeys (defaults to OfficialRootPublicKeys() when empty).
func VerifyOfficialTrustedESMSignature(payload, sig []byte, officialKeys []ed25519.PublicKey) (string, error) {
	if len(strings.TrimSpace(string(sig))) == 0 {
		return "", ErrTrustedESMRequiresOfficialSignature
	}
	if len(payload) == 0 {
		return "", fmt.Errorf("%w: signed payload is empty", ErrTrustedESMInvalidSignature)
	}
	keys := officialKeys
	if len(keys) == 0 {
		keys = OfficialRootPublicKeys()
	}
	if len(keys) == 0 {
		return "", fmt.Errorf("%w: no official Ed25519 root keys available", ErrTrustedESMUntrustedSigner)
	}

	sigBytes, keyIDHint, err := decodeEd25519Signature(sig)
	if err != nil {
		return "", err
	}

	var matchedKeyID bool
	for _, pub := range keys {
		if len(pub) != ed25519.PublicKeySize {
			continue
		}
		derivedID := KeyIDFromEd25519PublicKey(pub)
		if keyIDHint != "" && keyIDHint != derivedID {
			continue
		}
		matchedKeyID = true
		if ed25519.Verify(pub, payload, sigBytes) {
			return derivedID, nil
		}
	}
	if keyIDHint != "" && !matchedKeyID {
		return "", fmt.Errorf("%w: key_id %q is not an official FDBase root key", ErrTrustedESMUntrustedSigner, keyIDHint)
	}
	return "", fmt.Errorf("%w: signature does not verify against any official FDBase root key", ErrTrustedESMInvalidSignature)
}

func decodeEd25519Signature(raw []byte) (sigBytes []byte, keyIDHint string, err error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil, "", ErrTrustedESMRequiresOfficialSignature
	}

	// 1. Canonical JSON SignatureDocument envelope.
	if strings.HasPrefix(trimmed, "{") {
		var doc OfficialSignatureDocument
		if err := json.Unmarshal([]byte(trimmed), &doc); err != nil {
			return nil, "", fmt.Errorf("%w: malformed signature json: %v", ErrTrustedESMInvalidSignature, err)
		}
		if strings.ToLower(strings.TrimSpace(doc.Algorithm)) != "ed25519" {
			return nil, "", fmt.Errorf("%w: unsupported signature algorithm %q", ErrTrustedESMInvalidSignature, doc.Algorithm)
		}
		dec, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(doc.SignatureB64))
		if decErr != nil || len(dec) != ed25519.SignatureSize {
			return nil, "", fmt.Errorf("%w: invalid base64 signature in document", ErrTrustedESMInvalidSignature)
		}
		return dec, strings.TrimSpace(doc.KeyID), nil
	}

	// 2. Raw 64-byte Ed25519 signature.
	if len(raw) == ed25519.SignatureSize {
		out := make([]byte, ed25519.SignatureSize)
		copy(out, raw)
		return out, "", nil
	}

	// 3. Standard or raw base64 encoded signature.
	if dec, decErr := base64.StdEncoding.DecodeString(trimmed); decErr == nil && len(dec) == ed25519.SignatureSize {
		return dec, "", nil
	}
	if dec, decErr := base64.RawStdEncoding.DecodeString(trimmed); decErr == nil && len(dec) == ed25519.SignatureSize {
		return dec, "", nil
	}

	// 4. 128-character hex encoded signature.
	if len(trimmed) == ed25519.SignatureSize*2 {
		if dec, decErr := hex.DecodeString(trimmed); decErr == nil && len(dec) == ed25519.SignatureSize {
			return dec, "", nil
		}
	}

	return nil, "", fmt.Errorf("%w: expected 64-byte Ed25519 signature", ErrTrustedESMInvalidSignature)
}
