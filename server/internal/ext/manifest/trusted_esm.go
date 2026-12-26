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
	"os"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/updater"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// DefaultHostSDKVersion is the current canonical FDBase shell host SDK version.
	DefaultHostSDKVersion = "1.1.0"

	// SignerTrustOfficial indicates an official FDBase first-party signed Tier 1.5 plugin.
	SignerTrustOfficial = "official"
	// SignerTrustEnterpriseFDE indicates an enterprise FDE self-signed Tier 1.5 plugin.
	SignerTrustEnterpriseFDE = "enterprise_fde"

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
	// EnterpriseRootKeys lists optional enterprise FDE Ed25519 public keys authorized via
	// FDBASE_TRUSTED_ESM_FDE_PUBKEYS to self-sign internal Tier 1.5 Trusted ESM bundles.
	EnterpriseRootKeys []ed25519.PublicKey
	// RevokedKeyIDs lists revoked release or signing key IDs rejected fail-closed.
	RevokedKeyIDs []string
	// SignedPayload is the exact byte payload covered by Signature (e.g. manifest JSON or checksums.json).
	SignedPayload []byte
	// Signature carries raw 64-byte Ed25519 signature, base64/hex string, OfficialSignatureDocument JSON,
	// or a two-tier updater.SignatureEnvelope (Root -> ReleaseKeyCert -> payload).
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
		} else if _, _, err := VerifyTrustedESMSignatureWithOptions(opts); err != nil {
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

// ParseEnterpriseFDEPublicKeys parses optional enterprise FDE Ed25519 public keys from PEM, hex, or base64.
func ParseEnterpriseFDEPublicKeys(raw string) ([]ed25519.PublicKey, error) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return nil, nil
	}
	if strings.Contains(cleaned, `\n`) && strings.Contains(cleaned, "BEGIN PUBLIC KEY") {
		cleaned = strings.ReplaceAll(cleaned, `\n`, "\n")
	}
	var out []ed25519.PublicKey
	if strings.Contains(cleaned, "-----BEGIN ") {
		rest := []byte(cleaned)
		for {
			block, next := pem.Decode(rest)
			if block == nil {
				break
			}
			pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
			if err != nil {
				return nil, err
			}
			pub, ok := pubAny.(ed25519.PublicKey)
			if !ok || len(pub) != ed25519.PublicKeySize {
				return nil, errors.New("manifest: enterprise FDE PEM key is not Ed25519")
			}
			out = append(out, pub)
			rest = next
		}
		return out, nil
	}
	for _, part := range strings.Split(cleaned, ",") {
		tok := strings.TrimSpace(part)
		if tok == "" {
			continue
		}
		if len(tok) == ed25519.PublicKeySize*2 {
			if b, err := hex.DecodeString(tok); err == nil && len(b) == ed25519.PublicKeySize {
				out = append(out, ed25519.PublicKey(b))
				continue
			}
		}
		dec, err := base64.StdEncoding.DecodeString(tok)
		if err != nil {
			dec, err = base64.RawStdEncoding.DecodeString(tok)
		}
		if err != nil {
			return nil, err
		}
		if len(dec) == ed25519.PublicKeySize {
			out = append(out, ed25519.PublicKey(dec))
			continue
		}
		pubAny, err := x509.ParsePKIXPublicKey(dec)
		if err != nil {
			return nil, err
		}
		pub, ok := pubAny.(ed25519.PublicKey)
		if !ok || len(pub) != ed25519.PublicKeySize {
			return nil, errors.New("manifest: enterprise FDE key is not Ed25519")
		}
		out = append(out, pub)
	}
	return out, nil
}

// VerifyTrustedESMSignatureWithOptions verifies Tier 1.5 Trusted ESM signatures using either
// two-tier Root -> ReleaseKeyCert envelopes (`updater.SignatureEnvelope`) or single-tier Ed25519
// signatures against OfficialRootKeys and optional EnterpriseRootKeys (`FDBASE_TRUSTED_ESM_FDE_PUBKEYS`).
// Returns (signerKeyID, trustTier, err) where trustTier is "official" or "enterprise_fde".
func VerifyTrustedESMSignatureWithOptions(opts TrustedESMAdmissionOptions) (string, string, error) {
	if len(strings.TrimSpace(string(opts.Signature))) == 0 {
		return "", "", ErrTrustedESMRequiresOfficialSignature
	}
	if len(opts.SignedPayload) == 0 {
		return "", "", fmt.Errorf("%w: signed payload is empty", ErrTrustedESMInvalidSignature)
	}
	officialKeys := opts.OfficialRootKeys
	if len(officialKeys) == 0 {
		officialKeys = OfficialRootPublicKeys()
	}
	entKeys := opts.EnterpriseRootKeys
	if len(entKeys) == 0 {
		if rawEnv := strings.TrimSpace(os.Getenv("FDBASE_TRUSTED_ESM_FDE_PUBKEYS")); rawEnv != "" {
			if parsed, err := ParseEnterpriseFDEPublicKeys(rawEnv); err == nil {
				entKeys = parsed
			}
		}
	}

	// 1. Check for two-tier updater.SignatureEnvelope (contains "key_cert").
	trimmed := strings.TrimSpace(string(opts.Signature))
	if strings.HasPrefix(trimmed, "{") && strings.Contains(trimmed, `"key_cert"`) {
		if keyID, err := verifyTwoTierEnvelope(opts.SignedPayload, []byte(trimmed), officialKeys, opts.RevokedKeyIDs, true); err == nil {
			return keyID, SignerTrustOfficial, nil
		} else if len(entKeys) > 0 {
			if entID, entErr := verifyTwoTierEnvelope(opts.SignedPayload, []byte(trimmed), entKeys, opts.RevokedKeyIDs, false); entErr == nil {
				return entID, SignerTrustEnterpriseFDE, nil
			}
		} else {
			return "", "", err
		}
	}

	// 2. Single-tier official verification.
	if keyID, err := verifySingleTierKeys(opts.SignedPayload, opts.Signature, officialKeys, opts.RevokedKeyIDs); err == nil {
		return keyID, SignerTrustOfficial, nil
	} else if len(entKeys) == 0 {
		return "", "", err
	}

	// 3. Single-tier enterprise FDE verification.
	keyID, err := verifySingleTierKeys(opts.SignedPayload, opts.Signature, entKeys, opts.RevokedKeyIDs)
	if err != nil {
		return "", "", err
	}
	return keyID, SignerTrustEnterpriseFDE, nil
}

func verifyTwoTierEnvelope(payload, sigRaw []byte, roots []ed25519.PublicKey, revoked []string, includeUpdaterDefaultRoots bool) (string, error) {
	var updaterRoots []updater.RootKey
	for _, pub := range roots {
		if len(pub) == ed25519.PublicKeySize {
			kid := KeyIDFromEd25519PublicKey(pub)
			updaterRoots = append(updaterRoots, updater.RootKey{ID: kid, PublicKey: pub})
		}
	}
	if includeUpdaterDefaultRoots {
		updaterRoots = append(updaterRoots, updater.DefaultRootKeys()...)
	}
	// Also bind by explicitly named RootKeyID inside the envelope when a single root key is pinned.
	var probe struct {
		KeyCert *struct {
			RootKeyID string `json:"root_key_id"`
		} `json:"key_cert"`
	}
	if json.Unmarshal(sigRaw, &probe) == nil && probe.KeyCert != nil && len(roots) == 1 && len(roots[0]) == ed25519.PublicKeySize {
		if rid := strings.TrimSpace(probe.KeyCert.RootKeyID); rid != "" {
			already := false
			for _, rk := range updaterRoots {
				if rk.ID == rid {
					already = true
					break
				}
			}
			if !already {
				updaterRoots = append(updaterRoots, updater.RootKey{ID: rid, PublicKey: roots[0]})
			}
		}
	}
	v := updater.NewVerifier(updater.VerifierConfig{
		RootKeys:      updaterRoots,
		RevokedKeyIDs: revoked,
		Now:           func() time.Time { return time.Now().UTC() },
	})
	env, err := v.VerifyDetachedFile(payload, sigRaw)
	if err != nil {
		if errors.Is(err, updater.ErrUnknownRootKey) || errors.Is(err, updater.ErrRevokedKey) {
			return "", fmt.Errorf("%w: %v", ErrTrustedESMUntrustedSigner, err)
		}
		return "", fmt.Errorf("%w: %v", ErrTrustedESMInvalidSignature, err)
	}
	return strings.TrimSpace(env.KeyID), nil
}

// VerifyOfficialTrustedESMSignature verifies that sig is a valid Ed25519 signature over payload
// produced by one of officialKeys (defaults to OfficialRootPublicKeys() when empty).
func VerifyOfficialTrustedESMSignature(payload, sig []byte, officialKeys []ed25519.PublicKey) (string, error) {
	kid, _, err := VerifyTrustedESMSignatureWithOptions(TrustedESMAdmissionOptions{
		OfficialRootKeys: officialKeys,
		SignedPayload:    payload,
		Signature:        sig,
	})
	return kid, err
}

func verifySingleTierKeys(payload, sig []byte, keys []ed25519.PublicKey, revoked []string) (string, error) {
	if len(keys) == 0 {
		return "", fmt.Errorf("%w: no Ed25519 root keys available", ErrTrustedESMUntrustedSigner)
	}
	revSet := make(map[string]bool, len(revoked))
	for _, r := range revoked {
		if t := strings.TrimSpace(r); t != "" {
			revSet[t] = true
		}
	}
	sigBytes, keyIDHint, err := decodeEd25519Signature(sig)
	if err != nil {
		return "", err
	}
	if keyIDHint != "" && revSet[keyIDHint] {
		return "", fmt.Errorf("%w: key_id %q is revoked", ErrTrustedESMUntrustedSigner, keyIDHint)
	}
	var matchedKeyID bool
	for _, pub := range keys {
		if len(pub) != ed25519.PublicKeySize {
			continue
		}
		derivedID := KeyIDFromEd25519PublicKey(pub)
		if revSet[derivedID] {
			continue
		}
		if keyIDHint != "" && keyIDHint != derivedID {
			continue
		}
		matchedKeyID = true
		if ed25519.Verify(pub, payload, sigBytes) {
			return derivedID, nil
		}
	}
	if keyIDHint != "" && !matchedKeyID {
		return "", fmt.Errorf("%w: key_id %q is not in trusted root key set", ErrTrustedESMUntrustedSigner, keyIDHint)
	}
	return "", fmt.Errorf("%w: signature does not verify against any trusted root key", ErrTrustedESMInvalidSignature)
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
