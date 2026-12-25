package updater

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

var (
	ErrMissingSignature  = errors.New("updater: missing manifest or signature")
	ErrInvalidEnvelope   = errors.New("updater: invalid signature envelope")
	ErrUnknownRootKey    = errors.New("updater: unknown root signing key")
	ErrRevokedKey        = errors.New("updater: signing key is revoked")
	ErrInvalidKeyCert    = errors.New("updater: release key certificate verification failed")
	ErrKeyCertExpired    = errors.New("updater: release key certificate is expired or not yet valid")
	ErrInvalidSignature  = errors.New("updater: ed25519 manifest signature verification failed")
	ErrInvalidManifest   = errors.New("updater: invalid release manifest")
	ErrRollbackDetected  = errors.New("updater: manifest sequence rollback detected")
	ErrManifestExpired   = errors.New("updater: manifest has expired (anti-freeze check)")
	ErrChecksumMismatch  = errors.New("updater: sha256 checksum mismatch")
	ErrMissingChecksum   = errors.New("updater: expected sha256 checksum is required (fail-closed)")
)

// RootKey represents a compiled-in offline Ed25519 root trust anchor.
type RootKey struct {
	ID        string
	PublicKey ed25519.PublicKey
}

// DefaultRootKeys returns the compiled-in offline Ed25519 Root public keys.
// Production releases sign short-lived CI release key certificates using these offline root keys.
func DefaultRootKeys() []RootKey {
	// Embedded FDBase v1 production offline Ed25519 root public keys (32-byte hex).
	// Operators/tests may override or append root keys via VerifierConfig.RootKeys.
	k1, _ := hex.DecodeString("3f3ca1221b09df4f3fff51bc1aeee9de6e1c2ba4ac955f0571778e15fc43adc4")
	k2, _ := hex.DecodeString("7c7875767cc310245dfc9188404cdbae62d8e2594bc021626d27c51a4f2d9812")
	return []RootKey{
		{ID: "fdbase-root-2026-primary", PublicKey: ed25519.PublicKey(k1)},
		{ID: "fdbase-root-2026-backup", PublicKey: ed25519.PublicKey(k2)},
	}
}

// VerifierConfig configures the fail-closed Ed25519 manifest & artifact verifier.
type VerifierConfig struct {
	// RootKeys overrides the default compiled-in offline root public keys when non-empty.
	RootKeys []RootKey
	// RevokedKeyIDs lists locally revoked release key IDs (merged with manifest.RevokedKeyIDs).
	RevokedKeyIDs []string
	// LastSeenSeq enforces strictly monotonic manifest sequence anti-rollback protection.
	LastSeenSeq uint64
	// AllowExpired relaxes manifest expires_at (used only for air-gapped offline bundles;
	// cryptographic signature and monotonic seq anti-rollback are ALWAYS enforced).
	AllowExpired bool
	// Now overrides time.Now for deterministic unit testing.
	Now func() time.Time
}

// Verifier implements two-tier Root -> Release Ed25519 verification with anti-rollback and anti-freeze checks.
type Verifier struct {
	rootKeys      map[string]ed25519.PublicKey
	revokedKeys   map[string]bool
	lastSeenSeq   uint64
	allowExpired  bool
	nowFn         func() time.Time
}

// NewVerifier constructs a fail-closed Verifier.
func NewVerifier(cfg VerifierConfig) *Verifier {
	roots := cfg.RootKeys
	if len(roots) == 0 {
		roots = DefaultRootKeys()
	}
	rootMap := make(map[string]ed25519.PublicKey, len(roots))
	for _, rk := range roots {
		id := strings.TrimSpace(rk.ID)
		if id != "" && len(rk.PublicKey) == ed25519.PublicKeySize {
			cp := make(ed25519.PublicKey, ed25519.PublicKeySize)
			copy(cp, rk.PublicKey)
			rootMap[id] = cp
		}
	}
	revoked := make(map[string]bool, len(cfg.RevokedKeyIDs))
	for _, id := range cfg.RevokedKeyIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			revoked[trimmed] = true
		}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	return &Verifier{
		rootKeys:     rootMap,
		revokedKeys:  revoked,
		lastSeenSeq:  cfg.LastSeenSeq,
		allowExpired: cfg.AllowExpired,
		nowFn:        nowFn,
	}
}

// VerifyManifest verifies the two-tier Ed25519 signature over manifestBytes, validates the
// release key certificate against a trusted Root key, enforces key revocation, anti-rollback
// (seq >= lastSeenSeq), and anti-freeze (expires_at > now), and parses the verified Manifest.
func (v *Verifier) VerifyManifest(manifestBytes, sigBytes []byte) (*Manifest, error) {
	env, err := v.verifyEnvelopeAndPayload(manifestBytes, sigBytes, nil)
	if err != nil {
		return nil, err
	}
	keyID := strings.TrimSpace(env.KeyID)
	rootID := strings.TrimSpace(env.KeyCert.RootKeyID)
	now := v.nowFn().UTC()

	// Parse manifest ONLY after signature verification succeeds.
	var m Manifest
	if err := json.Unmarshal(manifestBytes, &m); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidManifest, err)
	}
	if m.SchemaVersion != ManifestSchemaVersionV1 {
		return nil, fmt.Errorf("%w: unsupported schema_version %d", ErrInvalidManifest, m.SchemaVersion)
	}
	if m.Seq == 0 {
		return nil, fmt.Errorf("%w: seq must be > 0", ErrInvalidManifest)
	}
	if m.SigningKeyID != "" && strings.TrimSpace(m.SigningKeyID) != keyID {
		return nil, fmt.Errorf("%w: manifest signing_key_id %q != envelope key_id %q", ErrInvalidManifest, m.SigningKeyID, keyID)
	}
	for _, rev := range m.RevokedKeyIDs {
		revID := strings.TrimSpace(rev)
		if revID == keyID || revID == rootID {
			return nil, fmt.Errorf("%w: %s listed in manifest revoked_key_ids", ErrRevokedKey, revID)
		}
	}

	// Anti-rollback check: strictly reject seq < lastSeenSeq.
	if v.lastSeenSeq > 0 && m.Seq < v.lastSeenSeq {
		return nil, fmt.Errorf("%w: manifest seq %d < last_seen_seq %d", ErrRollbackDetected, m.Seq, v.lastSeenSeq)
	}

	// Anti-freeze check: reject expired or missing expires_at in online mode.
	// In air-gap mode (allowExpired=true), verify the cryptographically signed timestamp inside
	// manifestBytes (published_at / generated_at) also falls inside [KeyCert.NotBefore, KeyCert.NotAfter]
	// so an attacker cannot bypass certificate expiry by forging the unsigned envelope signed_at field.
	if !v.allowExpired {
		if m.ExpiresAt.IsZero() {
			return nil, fmt.Errorf("%w: missing expires_at", ErrManifestExpired)
		}
		if now.After(m.ExpiresAt.UTC()) {
			return nil, fmt.Errorf("%w: expired at %s (now %s)", ErrManifestExpired, m.ExpiresAt.UTC().Format(time.RFC3339), now.Format(time.RFC3339))
		}
	} else {
		manifestTS := m.EffectivePublishedAt()
		if manifestTS.IsZero() {
			return nil, fmt.Errorf("%w: manifest published_at or generated_at is required in air-gap mode", ErrKeyCertExpired)
		}
		notBefore := env.KeyCert.NotBefore.UTC()
		notAfter := env.KeyCert.NotAfter.UTC()
		if manifestTS.Before(notBefore) || manifestTS.After(notAfter) {
			return nil, fmt.Errorf("%w: manifest timestamp %s outside certificate window [%s, %s]", ErrKeyCertExpired, manifestTS.Format(time.RFC3339), notBefore.Format(time.RFC3339), notAfter.Format(time.RFC3339))
		}
	}

	if m.PublishedAt.IsZero() && !m.GeneratedAt.IsZero() {
		m.PublishedAt = m.GeneratedAt
	}
	return &m, nil
}

// VerifyDetachedFile verifies a detached two-tier Ed25519 signature envelope over arbitrary payload bytes
// (such as SHA256SUMS + SHA256SUMS.sig) against the verifier's pinned Root keys and revocation list.
func (v *Verifier) VerifyDetachedFile(payloadBytes, sigBytes []byte) (*SignatureEnvelope, error) {
	return v.verifyEnvelopeAndPayload(payloadBytes, sigBytes, nil)
}

// VerifyDetachedFileWithRevoked verifies a detached signature while additionally enforcing extraRevoked key IDs
// (for example, manifest.RevokedKeyIDs when verifying SHA256SUMS.sig inside a .fdbpkg bundle).
func (v *Verifier) VerifyDetachedFileWithRevoked(payloadBytes, sigBytes []byte, extraRevoked []string) (*SignatureEnvelope, error) {
	return v.verifyEnvelopeAndPayload(payloadBytes, sigBytes, extraRevoked)
}

func (v *Verifier) verifyEnvelopeAndPayload(payloadBytes, sigBytes []byte, extraRevoked []string) (*SignatureEnvelope, error) {
	if len(payloadBytes) == 0 || len(sigBytes) == 0 {
		return nil, ErrMissingSignature
	}

	var env SignatureEnvelope
	if err := json.Unmarshal(sigBytes, &env); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidEnvelope, err)
	}
	if env.SchemaVersion != 0 && env.SchemaVersion != ManifestSchemaVersionV1 {
		return nil, fmt.Errorf("%w: unsupported signature schema_version %d", ErrInvalidEnvelope, env.SchemaVersion)
	}
	if env.KeyCert == nil {
		return nil, fmt.Errorf("%w: missing key_cert", ErrInvalidEnvelope)
	}
	keyID := strings.TrimSpace(env.KeyID)
	certKeyID := strings.TrimSpace(env.KeyCert.KeyID)
	if keyID == "" || certKeyID == "" || keyID != certKeyID {
		return nil, fmt.Errorf("%w: key_id mismatch (%q vs %q)", ErrInvalidEnvelope, keyID, certKeyID)
	}
	isRevoked := func(id string) bool {
		if v.revokedKeys[id] {
			return true
		}
		for _, r := range extraRevoked {
			if strings.TrimSpace(r) == id {
				return true
			}
		}
		return false
	}
	if isRevoked(keyID) {
		return nil, fmt.Errorf("%w: %s", ErrRevokedKey, keyID)
	}

	// Tier 1: Verify Root -> Release key certificate.
	rootID := strings.TrimSpace(env.KeyCert.RootKeyID)
	rootPub, ok := v.rootKeys[rootID]
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrUnknownRootKey, rootID)
	}
	if isRevoked(rootID) {
		return nil, fmt.Errorf("%w: root %s", ErrRevokedKey, rootID)
	}
	releasePub, err := decodeKeyOrSig(env.KeyCert.PublicKey, ed25519.PublicKeySize)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid release public_key: %v", ErrInvalidKeyCert, err)
	}
	rootSig, err := decodeKeyOrSig(env.KeyCert.RootSignature, ed25519.SignatureSize)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid root_signature: %v", ErrInvalidKeyCert, err)
	}
	certPayload := CanonicalKeyCertPayload(*env.KeyCert)
	if !ed25519.Verify(rootPub, certPayload, rootSig) {
		return nil, ErrInvalidKeyCert
	}

	if env.KeyCert.NotBefore.IsZero() || env.KeyCert.NotAfter.IsZero() || env.KeyCert.NotAfter.Before(env.KeyCert.NotBefore) {
		return nil, fmt.Errorf("%w: certificate missing or inverted validity window", ErrKeyCertExpired)
	}
	notBefore := env.KeyCert.NotBefore.UTC()
	notAfter := env.KeyCert.NotAfter.UTC()
	now := v.nowFn().UTC()

	if now.Before(notBefore) {
		return nil, fmt.Errorf("%w: certificate not valid before %s", ErrKeyCertExpired, notBefore.Format(time.RFC3339))
	}
	if !v.allowExpired {
		if now.After(notAfter) {
			return nil, fmt.Errorf("%w: certificate expired at %s", ErrKeyCertExpired, notAfter.Format(time.RFC3339))
		}
		if !env.SignedAt.IsZero() {
			signedAt := env.SignedAt.UTC()
			if signedAt.Before(notBefore) || signedAt.After(notAfter) {
				return nil, fmt.Errorf("%w: signed_at %s outside certificate window [%s, %s]", ErrKeyCertExpired, signedAt.Format(time.RFC3339), notBefore.Format(time.RFC3339), notAfter.Format(time.RFC3339))
			}
		}
	} else {
		// Air-gap mode: signing time MUST fall inside [KeyCert.NotBefore, KeyCert.NotAfter] (fail-closed).
		if env.SignedAt.IsZero() {
			return nil, fmt.Errorf("%w: signed_at is required in air-gap mode", ErrKeyCertExpired)
		}
		signedAt := env.SignedAt.UTC()
		if signedAt.Before(notBefore) || signedAt.After(notAfter) {
			return nil, fmt.Errorf("%w: signed_at %s outside certificate window [%s, %s]", ErrKeyCertExpired, signedAt.Format(time.RFC3339), notBefore.Format(time.RFC3339), notAfter.Format(time.RFC3339))
		}
	}

	// Tier 2: Verify Release key signature over the exact raw payload bytes.
	payloadSig, err := decodeKeyOrSig(env.Signature, ed25519.SignatureSize)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid signature encoding: %v", ErrInvalidSignature, err)
	}
	if !ed25519.Verify(ed25519.PublicKey(releasePub), payloadBytes, payloadSig) {
		return nil, ErrInvalidSignature
	}
	return &env, nil
}

// SignKeyCert signs a ReleaseKeyCert using an offline Root Ed25519 private key.
func SignKeyCert(rootKeyID string, rootPriv ed25519.PrivateKey, cert ReleaseKeyCert) (ReleaseKeyCert, error) {
	if len(rootPriv) != ed25519.PrivateKeySize {
		return ReleaseKeyCert{}, errors.New("updater: invalid root private key size")
	}
	cert.RootKeyID = strings.TrimSpace(rootKeyID)
	cert.KeyID = strings.TrimSpace(cert.KeyID)
	cert.PublicKey = strings.ToLower(strings.TrimSpace(cert.PublicKey))
	if cert.RootKeyID == "" || cert.KeyID == "" || cert.PublicKey == "" {
		return ReleaseKeyCert{}, errors.New("updater: root_key_id, key_id, and public_key are required")
	}
	sig := ed25519.Sign(rootPriv, CanonicalKeyCertPayload(cert))
	cert.RootSignature = hex.EncodeToString(sig)
	return cert, nil
}

// SignManifest creates a JSON-encoded detached SignatureEnvelope over raw manifestBytes.
func SignManifest(manifestBytes []byte, releasePriv ed25519.PrivateKey, cert ReleaseKeyCert, signedAt time.Time) ([]byte, error) {
	if len(releasePriv) != ed25519.PrivateKeySize {
		return nil, errors.New("updater: invalid release private key size")
	}
	if len(manifestBytes) == 0 {
		return nil, errors.New("updater: manifestBytes is empty")
	}
	if signedAt.IsZero() {
		signedAt = time.Now().UTC()
	}
	sig := ed25519.Sign(releasePriv, manifestBytes)
	env := SignatureEnvelope{
		SchemaVersion: ManifestSchemaVersionV1,
		KeyID:         cert.KeyID,
		KeyCert:       &cert,
		Signature:     hex.EncodeToString(sig),
		SignedAt:      signedAt.UTC(),
	}
	return json.MarshalIndent(env, "", "  ")
}

// VerifySHA256 streams r, computes its SHA-256 hex digest, and compares it in constant time
// against expectedHex. Fails closed if expectedHex is empty or invalid.
func VerifySHA256(r io.Reader, expectedHex string) (string, int64, error) {
	expected := normalizeSHA256Hex(expectedHex)
	if len(expected) != 64 {
		return "", 0, ErrMissingChecksum
	}
	h := sha256.New()
	n, err := io.Copy(h, r)
	if err != nil {
		return "", n, err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(got), []byte(expected)) != 1 {
		return got, n, fmt.Errorf("%w: got %s, want %s", ErrChecksumMismatch, got, expected)
	}
	return got, n, nil
}

// VerifyFileSHA256 opens path and verifies its SHA-256 checksum against expectedHex (fail-closed).
func VerifyFileSHA256(path, expectedHex string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	_, _, err = VerifySHA256(f, expectedHex)
	return err
}

func normalizeSHA256Hex(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimPrefix(s, "sha256:")
	if len(s) != 64 {
		return ""
	}
	if _, err := hex.DecodeString(s); err != nil {
		return ""
	}
	return s
}

func decodeKeyOrSig(raw string, expectedLen int) ([]byte, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, errors.New("empty value")
	}
	if b, err := hex.DecodeString(s); err == nil && len(b) == expectedLen {
		return b, nil
	}
	if b, err := base64.StdEncoding.DecodeString(s); err == nil && len(b) == expectedLen {
		return b, nil
	}
	if b, err := base64.RawStdEncoding.DecodeString(s); err == nil && len(b) == expectedLen {
		return b, nil
	}
	return nil, fmt.Errorf("expected %d-byte hex or base64", expectedLen)
}
