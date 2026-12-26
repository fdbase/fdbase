// Package extconformance is the single unified conformance & supply-chain verification engine
// shared across fdbase-conformance, fdbase ext CLI, CI gates, and registry tooling.
//
// It depends solely on the Go standard library and server/pkg/extsdk (pure Apache-2.0, zero pgx,
// zero server/internal imports, CGO_ENABLED=0).
package extconformance

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// CheckStatus represents the outcome of one conformance check.
type CheckStatus string

const (
	StatusPass CheckStatus = "pass"
	StatusFail CheckStatus = "fail"
	StatusWarn CheckStatus = "warn"
	StatusSkip CheckStatus = "skip"
)

// CertificationTier represents the certification grade of a conformance Report.
type CertificationTier string

const (
	TierGold   CertificationTier = "Gold"
	TierSilver CertificationTier = "Silver"
	TierFail   CertificationTier = "Fail"
)

// CheckResult is a single atomic check outcome in a conformance report.
type CheckResult struct {
	ID         string      `json:"id"`
	Category   string      `json:"category"`
	Name       string      `json:"name"`
	Status     CheckStatus `json:"status"`
	Required   bool        `json:"required"`
	Detail     string      `json:"detail"`
	DurationMS int64       `json:"duration_ms"`
}

// ReportSummary aggregates check totals across a Report.
type ReportSummary struct {
	Total          int `json:"total"`
	Passed         int `json:"passed"`
	Failed         int `json:"failed"`
	RequiredFailed int `json:"required_failed"`
	Warned         int `json:"warned"`
	Skipped        int `json:"skipped"`
}

// Report is the structured machine-readable conformance result.
type Report struct {
	Suite         string            `json:"suite"`
	Target        string            `json:"target"`
	Passed        bool              `json:"passed"`
	Certification CertificationTier `json:"certification"`
	DurationMS    int64             `json:"duration_ms"`
	Summary       ReportSummary     `json:"summary"`
	Metadata      map[string]any    `json:"metadata,omitempty"`
	Checks        []CheckResult     `json:"checks"`
}

// NewReport initializes an empty Report.
func NewReport(suite, target string) *Report {
	return &Report{
		Suite:    suite,
		Target:   target,
		Metadata: make(map[string]any),
		Checks:   make([]CheckResult, 0, 12),
	}
}

// AddCheck appends a CheckResult and updates summary counters.
func (r *Report) AddCheck(c CheckResult) {
	r.Checks = append(r.Checks, c)
	r.Summary.Total++
	switch c.Status {
	case StatusPass:
		r.Summary.Passed++
	case StatusFail:
		r.Summary.Failed++
		if c.Required {
			r.Summary.RequiredFailed++
		}
	case StatusWarn:
		r.Summary.Warned++
	case StatusSkip:
		r.Summary.Skipped++
	}
}

// Finalize computes Passed, Certification tier, and total duration.
func (r *Report) Finalize(started time.Time) {
	r.DurationMS = time.Since(started).Milliseconds()
	if r.Summary.RequiredFailed > 0 || r.Summary.Failed > 0 {
		r.Passed = false
		r.Certification = TierFail
		return
	}
	r.Passed = true
	if r.Summary.Warned > 0 {
		r.Certification = TierSilver
	} else {
		r.Certification = TierGold
	}
}

// --- Offline TUF-Lite Trust Root & Revocations (Air-Gapped Ed25519 Supply Chain) ---

const (
	// TUFRoleTier15FirstParty signs official Tier 1.5 Trusted ESM bundles.
	TUFRoleTier15FirstParty = "tier15-first-party"
	// TUFRoleTier2Official signs official Tier 2 static binary .fdbpkg bundles.
	TUFRoleTier2Official = "tier2-official"
	// TUFRoleVendor signs certified third-party vendor plugins matching com.<vendor>.*.
	TUFRoleVendor = "vendor"
)

// TUFKeyEntry describes a delegated Ed25519 signing public key inside root.json.
type TUFKeyEntry struct {
	KeyID        string   `json:"key_id"`
	PublicKeyB64 string   `json:"public_key_b64"`
	Role         string   `json:"role"`
	Namespaces   []string `json:"namespaces,omitempty"` // e.g. ["fdbase.*", "com.acme.*"]
	ExpiresAt    string   `json:"expires_at,omitempty"` // RFC3339 optional expiry
}

// TUFTrustRoot is the offline TUF-Lite `root.json` trust bundle anchored by cold root public keys.
type TUFTrustRoot struct {
	SchemaVersion string        `json:"schema_version"` // "fdbase.tuf-root/v1"
	Version       int           `json:"version"`
	GeneratedAt   string        `json:"generated_at"`
	ExpiresAt     string        `json:"expires_at,omitempty"`
	Keys          []TUFKeyEntry `json:"keys"`
	SignatureB64  string        `json:"signature_b64,omitempty"`
	RootKeyID     string        `json:"root_key_id,omitempty"`
}

// TUFRevocations is the offline TUF-Lite `revocations.json` instant-revocation list.
type TUFRevocations struct {
	SchemaVersion   string   `json:"schema_version"` // "fdbase.tuf-revocations/v1"
	Version         int      `json:"version"`
	UpdatedAt       string   `json:"updated_at"`
	RevokedKeyIDs   []string `json:"revoked_key_ids,omitempty"`
	RevokedPackages []string `json:"revoked_packages,omitempty"` // "<slug>@<version>"
	RevokedSHA256   []string `json:"revoked_sha256,omitempty"`   // lowercase 64-hex archive digests
	SignatureB64    string   `json:"signature_b64,omitempty"`
	RootKeyID       string   `json:"root_key_id,omitempty"`
}

// KeyIDFromPublicKey derives the canonical 16-char lowercase hex KeyID from an Ed25519 public key.
func KeyIDFromPublicKey(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:8])
}

// ParsePublicKeyBase64 decodes a base64 Ed25519 public key.
func ParsePublicKeyBase64(b64 string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return nil, fmt.Errorf("extconformance: decode public key base64: %w", err)
	}
	if len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("extconformance: invalid ed25519 public key length %d", len(raw))
	}
	return ed25519.PublicKey(raw), nil
}

// ParsePrivateKeyBase64 decodes a base64 Ed25519 private key (64-byte key or 32-byte seed).
func ParsePrivateKeyBase64(b64 string) (ed25519.PrivateKey, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return nil, fmt.Errorf("extconformance: decode private key base64: %w", err)
	}
	switch len(raw) {
	case ed25519.PrivateKeySize:
		return ed25519.PrivateKey(raw), nil
	case ed25519.SeedSize:
		return ed25519.NewKeyFromSeed(raw), nil
	default:
		return nil, fmt.Errorf("extconformance: invalid ed25519 private key length %d", len(raw))
	}
}

// SignRoot signs a TUFTrustRoot with a cold root Ed25519 private key.
func (r *TUFTrustRoot) SignRoot(rootPriv ed25519.PrivateKey) error {
	if r == nil || len(rootPriv) != ed25519.PrivateKeySize {
		return errors.New("extconformance: invalid root or private key")
	}
	pub := rootPriv.Public().(ed25519.PublicKey)
	r.RootKeyID = KeyIDFromPublicKey(pub)
	r.SignatureB64 = ""
	canonical, err := json.Marshal(r)
	if err != nil {
		return err
	}
	r.SignatureB64 = base64.StdEncoding.EncodeToString(ed25519.Sign(rootPriv, canonical))
	return nil
}

// VerifyRoot verifies a TUFTrustRoot against one or more pinned cold root public keys and checks expiry.
func (r *TUFTrustRoot) VerifyRoot(coldRootKeys []ed25519.PublicKey, now time.Time) error {
	if r == nil {
		return errors.New("extconformance: TUF root is nil")
	}
	if r.SchemaVersion != "fdbase.tuf-root/v1" {
		return fmt.Errorf("extconformance: unsupported TUF root schema_version %q", r.SchemaVersion)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if r.ExpiresAt != "" {
		exp, err := time.Parse(time.RFC3339, r.ExpiresAt)
		if err != nil || now.After(exp) {
			return fmt.Errorf("extconformance: TUF root expired (%s)", r.ExpiresAt)
		}
	}
	if len(coldRootKeys) > 0 {
		sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(r.SignatureB64))
		if err != nil || len(sigBytes) != ed25519.SignatureSize {
			return errors.New("extconformance: malformed TUF root signature")
		}
		cp := *r
		cp.SignatureB64 = ""
		canonical, err := json.Marshal(&cp)
		if err != nil {
			return err
		}
		verified := false
		for _, pub := range coldRootKeys {
			if len(pub) == ed25519.PublicKeySize && ed25519.Verify(pub, canonical, sigBytes) {
				verified = true
				break
			}
		}
		if !verified {
			return errors.New("extconformance: TUF root signature failed verification")
		}
	}
	return nil
}

// ActivePublicKeys extracts all non-expired, non-revoked Ed25519 public keys from root.
func (r *TUFTrustRoot) ActivePublicKeys(rev *TUFRevocations, now time.Time) ([]ed25519.PublicKey, error) {
	if r == nil {
		return nil, nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	revokedKeys := map[string]bool{}
	if rev != nil {
		for _, k := range rev.RevokedKeyIDs {
			revokedKeys[strings.TrimSpace(k)] = true
		}
	}
	out := make([]ed25519.PublicKey, 0, len(r.Keys))
	for _, entry := range r.Keys {
		if revokedKeys[strings.TrimSpace(entry.KeyID)] {
			continue
		}
		if entry.ExpiresAt != "" {
			exp, err := time.Parse(time.RFC3339, entry.ExpiresAt)
			if err != nil || now.After(exp) {
				continue
			}
		}
		pub, err := ParsePublicKeyBase64(entry.PublicKeyB64)
		if err != nil {
			return nil, err
		}
		if revokedKeys[KeyIDFromPublicKey(pub)] {
			continue
		}
		out = append(out, pub)
	}
	return out, nil
}

// IsRevoked checks whether keyID, slug@version, or archiveSHA256 has been revoked.
func (rev *TUFRevocations) IsRevoked(keyID, slug, version, archiveSHA256 string) (string, bool) {
	if rev == nil {
		return "", false
	}
	for _, k := range rev.RevokedKeyIDs {
		if k != "" && strings.EqualFold(strings.TrimSpace(k), strings.TrimSpace(keyID)) {
			return fmt.Sprintf("signing key %q is revoked", keyID), true
		}
	}
	pkgRef := strings.TrimSpace(slug) + "@" + strings.TrimSpace(version)
	for _, p := range rev.RevokedPackages {
		if p != "" && strings.EqualFold(strings.TrimSpace(p), pkgRef) {
			return fmt.Sprintf("package %q is revoked", pkgRef), true
		}
	}
	for _, h := range rev.RevokedSHA256 {
		if h != "" && strings.EqualFold(strings.TrimSpace(h), strings.TrimSpace(archiveSHA256)) {
			return fmt.Sprintf("archive sha256 %q is revoked", archiveSHA256), true
		}
	}
	return "", false
}
