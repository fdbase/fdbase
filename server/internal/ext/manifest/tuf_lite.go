package manifest

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// TUFRole identifies a delegated signing role anchored by OfficialRootPublicKeys().
type TUFRole string

const (
	// TUFRoleTier15FirstParty signs official Tier 1.5 Trusted ESM bundles (e.g. plugin-tables-pro).
	TUFRoleTier15FirstParty TUFRole = "tier15-first-party"
	// TUFRoleTier2Official signs official first-party Tier 2 .fdbpkg binaries and templates.
	TUFRoleTier2Official TUFRole = "tier2-official"
	// TUFRoleTier2VerifiedPublisher signs verified third-party publisher Tier 2 .fdbpkg packages
	// scoped strictly to the publisher's SlugPrefixes (e.g. "com.acme.").
	TUFRoleTier2VerifiedPublisher TUFRole = "tier2-verified-publisher"
)

// Sentinel errors returned by offline TUF-Lite verification.
var (
	ErrTUFRootInvalid     = errors.New("manifest/tuf: invalid or untrusted root.json")
	ErrTUFRootExpired     = errors.New("manifest/tuf: root.json has expired")
	ErrTUFRevocationBad   = errors.New("manifest/tuf: invalid or untrusted revocations.json")
	ErrTUFKeyRevoked      = errors.New("manifest/tuf: signing key has been revoked")
	ErrTUFKeyExpired      = errors.New("manifest/tuf: delegated signing key has expired")
	ErrTUFPackageRevoked  = errors.New("manifest/tuf: package version or digest has been revoked")
	ErrTUFRoleMismatch    = errors.New("manifest/tuf: signer is not authorized for role or plugin slug")
)

// TUFDelegatedKey describes a role-scoped Ed25519 public key delegated by root.json.
type TUFDelegatedKey struct {
	KeyID        string   `json:"key_id"`
	PublicKeyB64 string   `json:"public_key_b64"`
	Role         TUFRole  `json:"role"`
	SlugPrefixes []string `json:"slug_prefixes,omitempty"`
	ExpiresAt    string   `json:"expires_at,omitempty"`
}

// TUFRootSigned is the canonical payload signed by OfficialRootPublicKeys() inside root.json.
type TUFRootSigned struct {
	SchemaVersion int                          `json:"schema_version"`
	Version       int                          `json:"version"`
	ExpiresAt     string                       `json:"expires_at"`
	Delegations   map[TUFRole][]TUFDelegatedKey `json:"delegations"`
}

// TUFRootDocument is the offline-verifiable root.json envelope anchored on OfficialRootPublicKeys().
type TUFRootDocument struct {
	Signed     json.RawMessage             `json:"signed"`
	Signatures []OfficialSignatureDocument `json:"signatures"`
}

// TUFRevokedPackage identifies a revoked plugin release (by slug+version or sha256 digest).
type TUFRevokedPackage struct {
	Slug    string `json:"slug,omitempty"`
	Version string `json:"version,omitempty"`
	SHA256  string `json:"sha256,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

// TUFRevocationsSigned is the canonical payload signed by OfficialRootPublicKeys() inside revocations.json.
type TUFRevocationsSigned struct {
	SchemaVersion   int                 `json:"schema_version"`
	Version         int                 `json:"version"`
	ExpiresAt       string              `json:"expires_at,omitempty"`
	RevokedKeyIDs   []string            `json:"revoked_key_ids,omitempty"`
	RevokedPackages []TUFRevokedPackage `json:"revoked_packages,omitempty"`
}

// TUFRevocationsDocument is the offline-verifiable revocations.json envelope.
type TUFRevocationsDocument struct {
	Signed     json.RawMessage             `json:"signed"`
	Signatures []OfficialSignatureDocument `json:"signatures"`
}

type parsedDelegatedKey struct {
	keyID        string
	pub          ed25519.PublicKey
	role         TUFRole
	slugPrefixes []string
	expiresAt    time.Time
	hasExpiry    bool
}

// TUFLiteVerifier performs 100% offline Ed25519 verification anchored on compiled-in
// OfficialRootPublicKeys() with optional root.json delegated role keys and revocations.json.
// Direct signatures by root keys remain backwards-compatible unless explicitly revoked.
type TUFLiteVerifier struct {
	rootKeys        []ed25519.PublicKey
	delegatedByRole map[TUFRole][]parsedDelegatedKey
	revokedKeyIDs   map[string]struct{}
	revokedPackages []TUFRevokedPackage
	now             func() time.Time
}

// NewTUFLiteVerifier builds an offline TUF-Lite verifier.
// rootKeys defaults to OfficialRootPublicKeys() when empty.
// rootDoc and revocations are optional (nil retains direct root-key verification).
func NewTUFLiteVerifier(
	rootKeys []ed25519.PublicKey,
	rootDoc *TUFRootDocument,
	revocations *TUFRevocationsDocument,
	now func() time.Time,
) (*TUFLiteVerifier, error) {
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	keys := rootKeys
	if len(keys) == 0 {
		keys = OfficialRootPublicKeys()
	}
	if len(keys) == 0 {
		return nil, fmt.Errorf("%w: no root Ed25519 public keys configured", ErrTUFRootInvalid)
	}
	copiedRoot := make([]ed25519.PublicKey, 0, len(keys))
	for _, k := range keys {
		if len(k) != ed25519.PublicKeySize {
			continue
		}
		cp := make(ed25519.PublicKey, len(k))
		copy(cp, k)
		copiedRoot = append(copiedRoot, cp)
	}
	if len(copiedRoot) == 0 {
		return nil, fmt.Errorf("%w: no valid 32-byte root Ed25519 public keys", ErrTUFRootInvalid)
	}

	v := &TUFLiteVerifier{
		rootKeys:        copiedRoot,
		delegatedByRole: make(map[TUFRole][]parsedDelegatedKey),
		revokedKeyIDs:   make(map[string]struct{}),
		now:             now,
	}

	if revocations != nil {
		if err := v.loadRevocations(revocations); err != nil {
			return nil, err
		}
	}
	if rootDoc != nil {
		if err := v.loadRootDoc(rootDoc); err != nil {
			return nil, err
		}
	}
	return v, nil
}

func (v *TUFLiteVerifier) verifyAnyRootSig(payload []byte, sigs []OfficialSignatureDocument) (string, error) {
	if len(payload) == 0 || len(sigs) == 0 {
		return "", ErrTUFRootInvalid
	}
	for _, s := range sigs {
		rawDoc, err := json.Marshal(s)
		if err != nil {
			continue
		}
		keyID, err := VerifyOfficialTrustedESMSignature(payload, rawDoc, v.rootKeys)
		if err == nil {
			if _, revoked := v.revokedKeyIDs[keyID]; revoked {
				continue
			}
			return keyID, nil
		}
	}
	return "", ErrTUFRootInvalid
}

func (v *TUFLiteVerifier) loadRevocations(doc *TUFRevocationsDocument) error {
	if doc == nil || len(doc.Signed) == 0 {
		return fmt.Errorf("%w: empty signed payload", ErrTUFRevocationBad)
	}
	if _, err := v.verifyAnyRootSig(doc.Signed, doc.Signatures); err != nil {
		return fmt.Errorf("%w: root signature verification failed", ErrTUFRevocationBad)
	}
	var body TUFRevocationsSigned
	if err := json.Unmarshal(doc.Signed, &body); err != nil {
		return fmt.Errorf("%w: malformed signed json: %v", ErrTUFRevocationBad, err)
	}
	for _, kid := range body.RevokedKeyIDs {
		if k := strings.TrimSpace(kid); k != "" {
			v.revokedKeyIDs[k] = struct{}{}
		}
	}
	v.revokedPackages = append(v.revokedPackages, body.RevokedPackages...)
	return nil
}

func (v *TUFLiteVerifier) loadRootDoc(doc *TUFRootDocument) error {
	if doc == nil || len(doc.Signed) == 0 {
		return fmt.Errorf("%w: empty signed payload", ErrTUFRootInvalid)
	}
	if _, err := v.verifyAnyRootSig(doc.Signed, doc.Signatures); err != nil {
		return fmt.Errorf("%w: root signature verification failed", ErrTUFRootInvalid)
	}
	var body TUFRootSigned
	if err := json.Unmarshal(doc.Signed, &body); err != nil {
		return fmt.Errorf("%w: malformed signed json: %v", ErrTUFRootInvalid, err)
	}
	if strings.TrimSpace(body.ExpiresAt) == "" {
		return fmt.Errorf("%w: expires_at is required", ErrTUFRootInvalid)
	}
	exp, err := time.Parse(time.RFC3339, strings.TrimSpace(body.ExpiresAt))
	if err != nil {
		return fmt.Errorf("%w: invalid expires_at: %v", ErrTUFRootInvalid, err)
	}
	if v.now().After(exp) {
		return fmt.Errorf("%w: expired at %s", ErrTUFRootExpired, exp.UTC().Format(time.RFC3339))
	}

	for role, list := range body.Delegations {
		switch role {
		case TUFRoleTier15FirstParty, TUFRoleTier2Official, TUFRoleTier2VerifiedPublisher:
		default:
			return fmt.Errorf("%w: unknown delegation role %q", ErrTUFRootInvalid, role)
		}
		for _, dk := range list {
			rawPub, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(dk.PublicKeyB64))
			if decErr != nil || len(rawPub) != ed25519.PublicKeySize {
				return fmt.Errorf("%w: invalid delegated public key in role %q", ErrTUFRootInvalid, role)
			}
			pub := ed25519.PublicKey(rawPub)
			derivedID := KeyIDFromEd25519PublicKey(pub)
			if dk.KeyID != "" && strings.TrimSpace(dk.KeyID) != derivedID {
				return fmt.Errorf("%w: delegated key_id %q does not match fingerprint %q", ErrTUFRootInvalid, dk.KeyID, derivedID)
			}
			parsed := parsedDelegatedKey{
				keyID:        derivedID,
				pub:          pub,
				role:         role,
				slugPrefixes: append([]string(nil), dk.SlugPrefixes...),
			}
			if strings.TrimSpace(dk.ExpiresAt) != "" {
				kExp, kErr := time.Parse(time.RFC3339, strings.TrimSpace(dk.ExpiresAt))
				if kErr != nil {
					return fmt.Errorf("%w: invalid delegated key expires_at: %v", ErrTUFRootInvalid, kErr)
				}
				parsed.expiresAt = kExp
				parsed.hasExpiry = true
			}
			v.delegatedByRole[role] = append(v.delegatedByRole[role], parsed)
		}
	}
	return nil
}

// CheckPackageRevoked returns ErrTUFPackageRevoked if slug+version or sha256 is revoked.
func (v *TUFLiteVerifier) CheckPackageRevoked(slug, version, sha256Hex string) error {
	if v == nil {
		return nil
	}
	normSlug := strings.ToLower(strings.TrimSpace(slug))
	normVer := strings.TrimSpace(version)
	normSHA := strings.ToLower(strings.TrimSpace(sha256Hex))
	for _, rp := range v.revokedPackages {
		if rSHA := strings.ToLower(strings.TrimSpace(rp.SHA256)); rSHA != "" && normSHA != "" && rSHA == normSHA {
			return fmt.Errorf("%w: sha256 %s (%s)", ErrTUFPackageRevoked, normSHA, rp.Reason)
		}
		if rSlug := strings.ToLower(strings.TrimSpace(rp.Slug)); rSlug != "" && rSlug == normSlug {
			rVer := strings.TrimSpace(rp.Version)
			if rVer == "" || rVer == "*" || rVer == normVer {
				return fmt.Errorf("%w: %s@%s (%s)", ErrTUFPackageRevoked, normSlug, normVer, rp.Reason)
			}
		}
	}
	return nil
}

// Verify checks payload against sig for the given TUF role and plugin slug.
// Verification succeeds if signed by either:
//  1. A non-revoked compiled-in OfficialRootPublicKey (full backwards compatibility), OR
//  2. A non-revoked, non-expired delegated key authorized for `role` (and matching `slug`
//     when SlugPrefixes are configured, e.g. tier2-verified-publisher).
func (v *TUFLiteVerifier) Verify(role TUFRole, slug, version, sha256Hex string, payload, sig []byte) (string, error) {
	if v == nil {
		return "", ErrTUFRootInvalid
	}
	if err := v.CheckPackageRevoked(slug, version, sha256Hex); err != nil {
		return "", err
	}
	if len(strings.TrimSpace(string(sig))) == 0 {
		return "", ErrTrustedESMRequiresOfficialSignature
	}
	if len(payload) == 0 {
		return "", fmt.Errorf("%w: signed payload is empty", ErrTrustedESMInvalidSignature)
	}

	sigBytes, keyIDHint, err := decodeEd25519Signature(sig)
	if err != nil {
		return "", err
	}
	if keyIDHint != "" {
		if _, revoked := v.revokedKeyIDs[keyIDHint]; revoked {
			return "", fmt.Errorf("%w: key_id %q", ErrTUFKeyRevoked, keyIDHint)
		}
	}

	// 1. Direct root key verification (backwards compatible with direct OfficialRootPublicKeys()).
	for _, pub := range v.rootKeys {
		kid := KeyIDFromEd25519PublicKey(pub)
		if keyIDHint != "" && keyIDHint != kid {
			continue
		}
		if ed25519.Verify(pub, payload, sigBytes) {
			if _, revoked := v.revokedKeyIDs[kid]; revoked {
				return "", fmt.Errorf("%w: root key_id %q", ErrTUFKeyRevoked, kid)
			}
			return kid, nil
		}
	}

	// 2. Role-scoped delegated key verification.
	now := v.now()
	normSlug := strings.ToLower(strings.TrimSpace(slug))
	var sawRoleMismatch bool
	var sawExpired bool
	for _, dk := range v.delegatedByRole[role] {
		if keyIDHint != "" && keyIDHint != dk.keyID {
			continue
		}
		if !ed25519.Verify(dk.pub, payload, sigBytes) {
			continue
		}
		if _, revoked := v.revokedKeyIDs[dk.keyID]; revoked {
			return "", fmt.Errorf("%w: delegated key_id %q", ErrTUFKeyRevoked, dk.keyID)
		}
		if dk.hasExpiry && now.After(dk.expiresAt) {
			sawExpired = true
			continue
		}
		if !delegatedKeyAllowsSlug(dk, normSlug) {
			sawRoleMismatch = true
			continue
		}
		return dk.keyID, nil
	}

	// Check if signature matched a delegated key belonging to a DIFFERENT role (cross-role escalation attempt).
	for otherRole, list := range v.delegatedByRole {
		if otherRole == role {
			continue
		}
		for _, dk := range list {
			if keyIDHint != "" && keyIDHint != dk.keyID {
				continue
			}
			if ed25519.Verify(dk.pub, payload, sigBytes) {
				return "", fmt.Errorf("%w: key %q belongs to role %q, not %q", ErrTUFRoleMismatch, dk.keyID, otherRole, role)
			}
		}
	}

	if sawExpired {
		return "", ErrTUFKeyExpired
	}
	if sawRoleMismatch {
		return "", fmt.Errorf("%w: slug %q not permitted by delegated key prefix", ErrTUFRoleMismatch, slug)
	}
	if keyIDHint != "" {
		return "", fmt.Errorf("%w: key_id %q is not trusted for role %q", ErrTrustedESMUntrustedSigner, keyIDHint, role)
	}
	return "", fmt.Errorf("%w: signature does not verify against root or delegated keys for role %q", ErrTrustedESMInvalidSignature, role)
}

func delegatedKeyAllowsSlug(dk parsedDelegatedKey, normSlug string) bool {
	if len(dk.slugPrefixes) == 0 {
		// tier2-verified-publisher MUST restrict slug prefixes to prevent squatting official slugs.
		return dk.role != TUFRoleTier2VerifiedPublisher
	}
	if normSlug == "" {
		return false
	}
	for _, rawPrefix := range dk.slugPrefixes {
		p := strings.ToLower(strings.TrimSpace(rawPrefix))
		if p != "" && strings.HasPrefix(normSlug, p) {
			return true
		}
	}
	return false
}

// SignOfficialDocument produces a canonical OfficialSignatureDocument JSON payload using priv.
func SignOfficialDocument(priv ed25519.PrivateKey, payload []byte) OfficialSignatureDocument {
	pub := priv.Public().(ed25519.PublicKey)
	sig := ed25519.Sign(priv, payload)
	return OfficialSignatureDocument{
		Algorithm:    "ed25519",
		KeyID:        KeyIDFromEd25519PublicKey(pub),
		SignatureB64: base64.StdEncoding.EncodeToString(sig),
		SignedAt:     time.Now().UTC().Format(time.RFC3339),
	}
}
