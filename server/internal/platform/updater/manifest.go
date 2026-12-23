// Package updater provides pure-Go stdlib, zero-CGO release manifest schema,
// two-tier Ed25519 cryptographic verification (anti-rollback & anti-freeze),
// deterministic zero-telemetry rollout bucketing, multi-hop upgrade DAG resolution,
// multi-source HTTP/Noop fetching, and air-gapped .fdbpkg bundle verification.
package updater

import (
	"encoding/json"
	"strings"
	"time"
)

const (
	// ManifestSchemaVersionV1 is the current release manifest schema version.
	ManifestSchemaVersionV1 = 1

	MigrationRiskSafe              = "safe"
	MigrationRiskBackupRecommended = "backup_recommended"
	MigrationRiskBreaking          = "breaking"

	SeverityInfo     = "info"
	SeverityLow      = "low"
	SeverityMedium   = "medium"
	SeverityHigh     = "high"
	SeverityCritical = "critical"

	UrgencyNone        = "none"
	UrgencyRoutine     = "routine"
	UrgencyRecommended = "recommended"
	UrgencyImmediate   = "immediate"
)

// Manifest represents the signed static FDBase release manifest (schema_version: 1).
type Manifest struct {
	SchemaVersion int                           `json:"schema_version"`
	Seq           uint64                        `json:"seq"`
	PublishedAt   time.Time                     `json:"published_at,omitempty"`
	GeneratedAt   time.Time                     `json:"generated_at,omitempty"`
	ExpiresAt     time.Time                     `json:"expires_at"`
	SigningKeyID  string                        `json:"signing_key_id,omitempty"`
	RevokedKeyIDs []string                      `json:"revoked_key_ids,omitempty"`
	Mirrors       ManifestMirrors               `json:"mirrors,omitempty"`
	Channels      map[string]ChannelInfo        `json:"channels"`
	Releases      map[string]ReleaseInfo        `json:"releases"`
	Desktop       map[string]DesktopChannelInfo `json:"desktop,omitempty"`
}

// EffectivePublishedAt returns PublishedAt if set, falling back to GeneratedAt.
func (m *Manifest) EffectivePublishedAt() time.Time {
	if m == nil {
		return time.Time{}
	}
	if !m.PublishedAt.IsZero() {
		return m.PublishedAt.UTC()
	}
	return m.GeneratedAt.UTC()
}

// ManifestMirrors lists canonical static distribution bases.
type ManifestMirrors struct {
	Global string `json:"global,omitempty"`
	CN     string `json:"cn,omitempty"`
	GitHub string `json:"github,omitempty"`
}

// ChannelInfo defines the target version and progressive rollout policy for a release channel.
type ChannelInfo struct {
	Latest      string         `json:"latest"`
	Recommended string         `json:"recommended,omitempty"`
	Rollout     *RolloutPolicy `json:"rollout,omitempty"`
	EOLAt       *time.Time     `json:"eol_at,omitempty"`
}

// RolloutPolicy governs deterministic zero-telemetry progressive release bucketing.
type RolloutPolicy struct {
	TargetVersion   string     `json:"target_version"`
	FallbackVersion string     `json:"fallback_version,omitempty"`
	Percentage      int        `json:"percentage"`
	BucketSalt      string     `json:"bucket_salt,omitempty"`
	PromoteAfter    *time.Time `json:"promote_after,omitempty"`
}

// ReleaseInfo captures complete metadata, upgrade graph, DB contract, advisories, notes, and artifacts for a version.
type ReleaseInfo struct {
	Version      string    `json:"version"`
	Channel      string    `json:"channel,omitempty"`
	ReleasedAt   time.Time `json:"released_at,omitempty"`
	Yanked       bool      `json:"yanked,omitempty"`
	YankReason   string    `json:"yank_reason,omitempty"`
	SupersededBy string    `json:"superseded_by,omitempty"`

	// RolloutPercent is an optional per-release rollout percentage (0..100).
	RolloutPercent *int `json:"rollout_percent,omitempty"`

	// Upgrade constraints (supported both top-level and inside UpgradeGraph).
	MinUpgradeFrom string        `json:"min_upgrade_from,omitempty"`
	UpgradeGraph   *UpgradeGraph `json:"upgrade_graph,omitempty"`

	// Database & migration metadata (supported both top-level and inside Database).
	MigrationRisk  string                `json:"migration_risk,omitempty"`
	SchemaContract *SchemaContract       `json:"schema_contract,omitempty"`
	Database       *DatabaseRequirements `json:"database,omitempty"`

	// Desktop compatibility gates (supported both top-level and inside DesktopCompat).
	MinDesktopVersion string         `json:"min_desktop_version,omitempty"`
	HardBlockBelow    string         `json:"hard_block_below,omitempty"`
	DesktopCompat     *DesktopCompat `json:"desktop_compat,omitempty"`

	SecurityAdvisories []SecurityAdvisory `json:"security_advisories,omitempty"`
	ReleaseNotes       *ReleaseNotes      `json:"release_notes,omitempty"`
	Artifacts          *ReleaseArtifacts  `json:"artifacts,omitempty"`
}

// UpgradeGraph expresses multi-hop upgrade requirements.
type UpgradeGraph struct {
	MinUpgradeFrom string         `json:"min_upgrade_from,omitempty"`
	MandatoryHops  []MandatoryHop `json:"mandatory_hops,omitempty"`
}

// MandatoryHop forces instances below WhenBelow to install MustInstall before continuing.
type MandatoryHop struct {
	WhenBelow   string `json:"when_below"`
	MustInstall string `json:"must_install"`
	ReasonZH    string `json:"reason_zh,omitempty"`
	ReasonEN    string `json:"reason_en,omitempty"`
}

// DatabaseRequirements captures PG17 compatibility and migration risk metadata.
type DatabaseRequirements struct {
	MinPGMajor         int             `json:"min_pg_major,omitempty"`
	RequiredExtensions []string        `json:"required_extensions,omitempty"`
	MigrationRisk      string          `json:"migration_risk,omitempty"`
	RollbackSafeTo     string          `json:"rollback_safe_to,omitempty"`
	SchemaContract     *SchemaContract `json:"schema_contract,omitempty"`
}

// SchemaContract describes expected core and 8-module PG17 migration heads and backward compatibility.
type SchemaContract struct {
	CoreHead                string            `json:"core_head,omitempty"`
	ModuleHeads             map[string]string `json:"module_heads,omitempty"`
	BackwardCompatibleUntil string            `json:"backward_compatible_until,omitempty"`
	DestructiveDDL          bool              `json:"destructive_ddl,omitempty"`
}

// DesktopCompat defines client-server version compatibility gates for Electron desktop + fdbase-edge.
type DesktopCompat struct {
	MinDesktopVersion         string `json:"min_desktop_version,omitempty"`
	RecommendedDesktopVersion string `json:"recommended_desktop_version,omitempty"`
	HardBlockBelow            string `json:"hard_block_below,omitempty"`
}

// SecurityAdvisory describes a CVE/GHSA fixed in a release.
type SecurityAdvisory struct {
	ID            string  `json:"id"`
	CVE           string  `json:"cve,omitempty"`
	CVSS          float64 `json:"cvss,omitempty"`
	Severity      string  `json:"severity"` // low | medium | high | critical
	Urgency       string  `json:"urgency"`  // routine | recommended | immediate
	AffectedRange string  `json:"affected_range,omitempty"`
	SummaryZH     string  `json:"summary_zh,omitempty"`
	SummaryEN     string  `json:"summary_en,omitempty"`
	URL           string  `json:"url,omitempty"`
}

// IsImmediateHighOrCritical reports whether this advisory must bypass normal snooze/dismiss rules.
func (a SecurityAdvisory) IsImmediateHighOrCritical() bool {
	sev := strings.ToLower(strings.TrimSpace(a.Severity))
	urg := strings.ToLower(strings.TrimSpace(a.Urgency))
	if sev == SeverityCritical {
		return true
	}
	return sev == SeverityHigh && (urg == UrgencyImmediate || urg == "")
}

// ReleaseNotes contains bilingual changelog highlights and URLs.
type ReleaseNotes struct {
	URL          string   `json:"url,omitempty"`
	SummaryZH    string   `json:"summary_zh,omitempty"`
	SummaryEN    string   `json:"summary_en,omitempty"`
	HighlightsZH []string `json:"highlights_zh,omitempty"`
	HighlightsEN []string `json:"highlights_en,omitempty"`
	BreakingZH   []string `json:"breaking_zh,omitempty"`
	BreakingEN   []string `json:"breaking_en,omitempty"`
}

// ReleaseArtifacts catalogs signed artifacts across all deployment modes.
type ReleaseArtifacts struct {
	Docker        map[string]DockerArtifact `json:"docker,omitempty"`
	Helm          *HelmArtifact             `json:"helm,omitempty"`
	LinuxTarball  map[string]FileArtifact   `json:"linux_tarball,omitempty"`
	OfflineBundle map[string]FileArtifact   `json:"offline_bundle,omitempty"`
}

// DockerArtifact describes an immutable OCI container image reference & digest.
type DockerArtifact struct {
	Ref       string   `json:"ref"`
	Digest    string   `json:"digest,omitempty"`
	Platforms []string `json:"platforms,omitempty"`
}

// HelmArtifact describes an OCI Helm chart reference & digest.
type HelmArtifact struct {
	ChartRef string `json:"chart_ref"`
	Version  string `json:"version"`
	Digest   string `json:"digest,omitempty"`
}

// FileArtifact describes a downloadable binary archive or offline bundle with SHA-256 verification.
type FileArtifact struct {
	Filename string `json:"filename"`
	URL      string `json:"url,omitempty"`
	Size     int64  `json:"size,omitempty"`
	SHA256   string `json:"sha256"`
}

// DesktopChannelInfo advertises Electron desktop OTA feed metadata per channel.
type DesktopChannelInfo struct {
	Version           string            `json:"version"`
	StagingPercentage int               `json:"staging_percentage,omitempty"`
	FeedURLs          map[string]string `json:"feed_urls,omitempty"`
	MinServerVersion  string            `json:"min_server_version,omitempty"`
}

// EffectiveMigrationRisk returns normalized migration_risk ("safe" | "backup_recommended" | "breaking").
func (r *ReleaseInfo) EffectiveMigrationRisk() string {
	if r == nil {
		return MigrationRiskSafe
	}
	raw := strings.TrimSpace(r.MigrationRisk)
	if raw == "" && r.Database != nil {
		raw = strings.TrimSpace(r.Database.MigrationRisk)
	}
	switch strings.ToLower(raw) {
	case MigrationRiskBreaking:
		return MigrationRiskBreaking
	case MigrationRiskBackupRecommended:
		return MigrationRiskBackupRecommended
	case MigrationRiskSafe:
		return MigrationRiskSafe
	default:
		if sc := r.EffectiveSchemaContract(); sc != nil && sc.DestructiveDDL {
			return MigrationRiskBreaking
		}
		return MigrationRiskSafe
	}
}

// EffectiveMinUpgradeFrom returns the minimum supported source version for direct upgrade.
func (r *ReleaseInfo) EffectiveMinUpgradeFrom() string {
	if r == nil {
		return ""
	}
	if r.UpgradeGraph != nil && strings.TrimSpace(r.UpgradeGraph.MinUpgradeFrom) != "" {
		return strings.TrimSpace(r.UpgradeGraph.MinUpgradeFrom)
	}
	return strings.TrimSpace(r.MinUpgradeFrom)
}

// EffectiveMandatoryHops returns mandatory intermediate hops defined on this release.
func (r *ReleaseInfo) EffectiveMandatoryHops() []MandatoryHop {
	if r == nil || r.UpgradeGraph == nil {
		return nil
	}
	return r.UpgradeGraph.MandatoryHops
}

// EffectiveSchemaContract returns the database schema contract.
func (r *ReleaseInfo) EffectiveSchemaContract() *SchemaContract {
	if r == nil {
		return nil
	}
	if r.SchemaContract != nil {
		return r.SchemaContract
	}
	if r.Database != nil {
		return r.Database.SchemaContract
	}
	return nil
}

// EffectiveMinDesktopVersion returns the minimum recommended desktop version.
func (r *ReleaseInfo) EffectiveMinDesktopVersion() string {
	if r == nil {
		return ""
	}
	if r.DesktopCompat != nil && strings.TrimSpace(r.DesktopCompat.MinDesktopVersion) != "" {
		return strings.TrimSpace(r.DesktopCompat.MinDesktopVersion)
	}
	return strings.TrimSpace(r.MinDesktopVersion)
}

// EffectiveHardBlockBelow returns the hard-block minimum desktop version.
func (r *ReleaseInfo) EffectiveHardBlockBelow() string {
	if r == nil {
		return ""
	}
	if r.DesktopCompat != nil && strings.TrimSpace(r.DesktopCompat.HardBlockBelow) != "" {
		return strings.TrimSpace(r.DesktopCompat.HardBlockBelow)
	}
	return strings.TrimSpace(r.HardBlockBelow)
}

// ReleaseKeyCert is an offline Root-signed certificate delegating signing authority to a short-lived CI Release key.
type ReleaseKeyCert struct {
	KeyID         string    `json:"key_id"`
	PublicKey     string    `json:"public_key"` // hex-encoded 32-byte Ed25519 public key
	NotBefore     time.Time `json:"not_before"`
	NotAfter      time.Time `json:"not_after"`
	RootKeyID     string    `json:"root_key_id"`
	RootSignature string    `json:"root_signature"` // hex-encoded 64-byte Ed25519 signature over CanonicalKeyCertPayload
}

// SignatureEnvelope is stored in manifest.json.sig (detached two-tier Ed25519 signature).
type SignatureEnvelope struct {
	SchemaVersion int             `json:"schema_version"`
	KeyID         string          `json:"key_id"`
	KeyCert       *ReleaseKeyCert `json:"key_cert"`
	Signature     string          `json:"signature"` // hex-encoded 64-byte Ed25519 signature over raw manifest.json bytes
	SignedAt      time.Time       `json:"signed_at,omitempty"`
}

// CanonicalKeyCertPayload builds the deterministic bytes signed by an offline Root key.
func CanonicalKeyCertPayload(cert ReleaseKeyCert) []byte {
	payload := struct {
		Domain    string `json:"domain"`
		KeyID     string `json:"key_id"`
		PublicKey string `json:"public_key"`
		NotBefore string `json:"not_before"`
		NotAfter  string `json:"not_after"`
		RootKeyID string `json:"root_key_id"`
	}{
		Domain:    "fdbase-release-key-cert-v1",
		KeyID:     strings.TrimSpace(cert.KeyID),
		PublicKey: strings.ToLower(strings.TrimSpace(cert.PublicKey)),
		NotBefore: cert.NotBefore.UTC().Format(time.RFC3339),
		NotAfter:  cert.NotAfter.UTC().Format(time.RFC3339),
		RootKeyID: strings.TrimSpace(cert.RootKeyID),
	}
	b, _ := json.Marshal(payload)
	return b
}
