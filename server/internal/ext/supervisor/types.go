package supervisor

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// MaxPackageBytes caps compressed Tier 2 .fdbpkg uploads at 50 MiB.
	MaxPackageBytes int64 = 50 << 20
	// MaxDecompressedBytes caps total decompressed archive bytes against gzip/tar bombs.
	MaxDecompressedBytes int64 = 128 << 20
	// MaxSingleFileBytes caps any single regular file inside a Tier 2 .fdbpkg archive.
	MaxSingleFileBytes int64 = 64 << 20
	// MaxArchiveFiles caps the number of payload files in a Tier 2 .fdbpkg archive.
	MaxArchiveFiles = 512

	// ManifestFileName is the canonical extension manifest path at the archive root.
	ManifestFileName = "fdbase-extension.json"
	// PackageMetaFileName is the optional Tier 2 package descriptor at the archive root.
	PackageMetaFileName = "package.json"

	// DefaultGracefulStopTimeout is the SIGTERM grace period before escalating to SIGKILL.
	DefaultGracefulStopTimeout = 5 * time.Second
	// DefaultHealthStartupGrace gives a newly started plugin time to connect before watchdog checks fail.
	DefaultHealthStartupGrace = 10 * time.Second
	// DefaultHealthCheckInterval is the watchdog health probe cadence.
	DefaultHealthCheckInterval = 15 * time.Second
	// DefaultHealthCheckTimeout caps each individual wire health probe.
	DefaultHealthCheckTimeout = 3 * time.Second
	// DefaultHealthFailThreshold is the consecutive unhealthy probes before forcing a restart.
	DefaultHealthFailThreshold = 3
	// DefaultRestartInitialBackoff is the starting delay for exponential crash restart backoff.
	DefaultRestartInitialBackoff = 1 * time.Second
	// DefaultRestartMaxBackoff caps exponential crash restart backoff.
	DefaultRestartMaxBackoff = 60 * time.Second
	// DefaultStableUptimeReset resets exponential backoff after running stably for this duration.
	DefaultStableUptimeReset = 30 * time.Second
	// DefaultMaxRestartAttempts caps consecutive crash restarts by default to prevent tight crash loops.
	DefaultMaxRestartAttempts = 10

	// Scoped in-memory environment variables injected into managed Tier 2 plugin subprocesses.
	PluginSlugEnvKey          = "FDBASE_PLUGIN_SLUG"
	PluginDataDirEnvKey       = "FDBASE_PLUGIN_DATA_DIR"
	PluginWireTokenEnvKey     = "FDBASE_PLUGIN_TOKEN"
	PluginWireURLEnvKey       = "FDBASE_WIRE_URL"
	PluginWireEndpointEnvKey  = "FDBASE_WIRE_ENDPOINT"
	PluginWireTransportEnvKey = "FDBASE_WIRE_TRANSPORT"
	PluginWireSocketEnvKey    = "FDBASE_WIRE_SOCKET"
	PluginDatabaseURLEnvKey   = "FDBASE_PLUGIN_DATABASE_URL"
)

// Plugin lifecycle states reported by ManagedPluginStatus.
const (
	StateInstalled  = "installed"
	StateStarting   = "starting"
	StateRunning    = "running"
	StateUnhealthy  = "unhealthy"
	StateRestarting = "restarting"
	StateStopping   = "stopping"
	StateStopped    = "stopped"
	StateFailed     = "failed"
)

// Sentinel errors returned by PluginProcessSupervisor and .fdbpkg verification.
var (
	ErrLocalExecDisabled          = errors.New("supervisor: local binary plugin execution is disabled (pure-container mode; set FDBASE_PLUGIN_LOCAL_EXEC_ENABLED=true or deploy as Tier 3 container)")
	ErrPackageTooLarge            = errors.New("supervisor: .fdbpkg archive exceeds size or entry limit")
	ErrInvalidPackage             = errors.New("supervisor: invalid .fdbpkg plugin package")
	ErrUnsafePath                 = errors.New("supervisor: unsafe path or link entry inside .fdbpkg")
	ErrMultiArchFatPackage        = errors.New("supervisor: multi-architecture fat packages are forbidden; upload a single-arch .fdbpkg matching host GOOS/GOARCH")
	ErrArchMismatch               = errors.New("supervisor: package target platform does not match host GOOS/GOARCH")
	ErrSignatureRequired          = errors.New("supervisor: signed .fdbpkg archive is required")
	ErrInvalidSignature           = errors.New("supervisor: invalid ed25519 package signature")
	ErrUntrustedKey               = errors.New("supervisor: package signing key is not in trusted key set")
	ErrChecksumMismatch           = errors.New("supervisor: package file checksum verification failed")
	ErrInvalidManifest            = errors.New("supervisor: invalid code plugin manifest")
	ErrVersionDowngrade           = errors.New("supervisor: plugin version downgrade is forbidden without AllowDowngrade")
	ErrPluginNotFound             = errors.New("supervisor: managed plugin not found")
	ErrPluginAlreadyRunning       = errors.New("supervisor: managed plugin is already running")
	ErrDualUIDViolation           = errors.New("supervisor: dual-UID isolation policy violated")
	ErrSchemaProvisionUnavailable = errors.New("supervisor: app_schema isolation requested but schema isolator is unavailable")
	ErrTokenIssuerUnavailable     = errors.New("supervisor: wire token issuer is unavailable")
	ErrNoPreviousRevision         = errors.New("supervisor: no previous plugin revision available for rollback")
)

// IssuedToken represents a single-plugin bound wire API token (`ext:manage:<slug>`).
// RawToken is strictly memory-only and must never be logged or written to disk.
type IssuedToken struct {
	ID       string
	RawToken string
	Scope    string
	IssuedAt time.Time
}

// WireTokenIssuer issues and revokes single-plugin bound `ext:manage:<slug>` Wire API tokens.
type WireTokenIssuer interface {
	IssuePluginToken(ctx context.Context, slug string) (IssuedToken, error)
	RevokePluginToken(ctx context.Context, tokenID string) error
}

// SystemWireTokenIssuer is an optional extension of WireTokenIssuer used during headless
// control-plane startup recovery (RestoreFromDisk) when no HTTP user Principal exists.
// Implementations MUST restrict issued tokens strictly to the single-plugin scope `ext:manage:<slug>`.
type SystemWireTokenIssuer interface {
	WireTokenIssuer
	IssueSystemPluginToken(ctx context.Context, slug string) (IssuedToken, error)
}

// SchemaIsolator provisions and revokes kernel-enforced `app_<slug>` PostgreSQL schema credentials.
type SchemaIsolator interface {
	ProvisionAppSchemaCredentials(ctx context.Context, schemaTarget string) (*overlay.AppSchemaCredentials, error)
	RevokeAppSchemaLogin(ctx context.Context, schemaTarget string) error
}

// WirePeerController checks plugin health and disconnects wire peers to trigger Cordis LIFO disposal.
type WirePeerController interface {
	CheckHealth(ctx context.Context, slug string) extsdk.HealthStatus
	DisconnectPeer(slug string)
}

// WirePeerDrainer is optionally implemented by WirePeerController to drain in-flight RPCs
// cleanly before closing the wire transport on stop/upgrade/rollback.
type WirePeerDrainer interface {
	DrainAndDisconnectPeer(ctx context.Context, slug string, grace time.Duration)
}

// KnownWirePeerMarker is an optional extension implemented by *wire.Hub so supervised plugins
// return HTTP 503 Retry-After during transient crash restarts and HTTP 404 immediately after Stop/Uninstall.
type KnownWirePeerMarker interface {
	MarkKnownPlugin(slug string, graceWindow time.Duration)
	UnmarkKnownPlugin(slug string)
}

// WireApprovalOwnerCleaner is an optional extension implemented by *wire.Hub to purge persisted
// approval ownership rows when a plugin is permanently uninstalled.
type WireApprovalOwnerCleaner interface {
	ClearPluginApprovalOwners(ctx context.Context, pluginSlug string) error
}

// Config configures a PluginProcessSupervisor instance.
// Zero value is fail-closed (LocalExecEnabled=false).
type Config struct {
	// PluginsDir is the persistent directory storing extracted Tier 2 plugin binaries (<DataDir>/runtime/plugins).
	PluginsDir string
	// LocalExecEnabled toggles local Tier 2 binary execution (FDBASE_PLUGIN_LOCAL_EXEC_ENABLED).
	// When false (pure-container mode), install/start of local binaries is strictly rejected.
	LocalExecEnabled bool
	// AgentUID / AgentGID are the target unprivileged credentials (default 10002:10002).
	AgentUID int
	AgentGID int
	// PluginSupervisorSocket optionally delegates Tier 2 plugin process execution to the dedicated
	// UID 10002 plugin supervisor UDS (FDBASE_PLUGIN_SUPERVISOR_SOCKET). When empty, falls back to
	// AgentSupervisorSocket for backwards compatibility.
	PluginSupervisorSocket string
	// AgentSupervisorSocket optionally delegates process execution to the UID 10002 supervisor UDS.
	AgentSupervisorSocket string
	// RequireDualUID enforces strict non-root Dual-UID separation (fail-closed if UID switch is impossible).
	RequireDualUID bool
	// EnforceNoNewPrivs applies PR_SET_NO_NEW_PRIVS on Linux child processes (default true).
	EnforceNoNewPrivs *bool
	// WireURL is the control plane ext/wire v2 endpoint URL injected as FDBASE_WIRE_URL
	// (and FDBASE_WIRE_ENDPOINT, plus FDBASE_WIRE_TRANSPORT=reverse_ws for ws/wss URLs).
	WireURL string
	// WireSocketPath is an optional local ext/wire v2 UDS path injected as FDBASE_WIRE_SOCKET.
	WireSocketPath string
	// NetsecProxyURL is the real HTTP/HTTPS CONNECT egress proxy URL injected as HTTP_PROXY/HTTPS_PROXY.
	NetsecProxyURL string
	// DynamicUIDEnabled enables per-plugin dynamic UID allocation (`DynamicUIDBase + slot`, `0700` dirs).
	DynamicUIDEnabled bool
	// DynamicUIDBase is the starting UID for dynamic per-plugin UID slots (defaults to 100000).
	DynamicUIDBase int
	// OnProxyTokenIssued / OnProxyTokenRevoked optionally register/revoke each managed plugin's
	// active wire token with the host netsecproxy authenticator.
	OnProxyTokenIssued  func(slug, rawToken string)
	OnProxyTokenRevoked func(slug string)
	// HostDatabaseURL is used ONLY for leak-detection assertions so the host DSN can never enter child env.
	HostDatabaseURL string
	// HostMasterKey is used ONLY for leak-detection assertions so the host master key can never enter child env.
	HostMasterKey string
	// TrustedPublicKeys is the default Ed25519 trust root for .fdbpkg verification.
	TrustedPublicKeys []ed25519.PublicKey
	// RevokedKeyIDs lists revoked release or signing key IDs rejected fail-closed.
	RevokedKeyIDs []string
	// RequireSignature enforces Ed25519 signatures on all installed .fdbpkg archives.
	RequireSignature bool
	// TargetGOOS / TargetGOARCH override runtime.GOOS/GOARCH (primarily for deterministic tests).
	TargetGOOS   string
	TargetGOARCH string

	// Lifecycle dependencies.
	TokenIssuer    WireTokenIssuer
	SchemaIsolator SchemaIsolator
	WirePeers      WirePeerController

	// Watchdog & restart backoff tuning.
	GracefulStopTimeout   time.Duration
	HealthStartupGrace    time.Duration
	HealthCheckInterval   time.Duration
	HealthCheckTimeout    time.Duration
	HealthFailThreshold   int
	RestartInitialBackoff time.Duration
	RestartMaxBackoff     time.Duration
	StableUptimeReset     time.Duration
	// MaxRestartAttempts caps consecutive restarts (0 defaults to DefaultMaxRestartAttempts=10; <0 disables cap).
	MaxRestartAttempts int
	// LogRingBytes caps per-plugin stdout/stderr ring buffer size (defaults to DefaultLogRingBytes = 64 KiB).
	LogRingBytes int
}

// InstallOptions controls a single .fdbpkg streaming install call.
type InstallOptions struct {
	TrustedPublicKeys []ed25519.PublicKey
	RevokedKeyIDs     []string
	RequireSignature  bool
	AutoStart         bool
	AllowDowngrade    bool
	ExtraEnv          map[string]string
}

// PackageMetadata represents optional package.json metadata at the root of a Tier 2 .fdbpkg archive.
type PackageMetadata struct {
	OS         string   `json:"os,omitempty"`
	GOOS       string   `json:"goos,omitempty"`
	Arch       string   `json:"arch,omitempty"`
	GOARCH     string   `json:"goarch,omitempty"`
	Entrypoint string   `json:"entrypoint,omitempty"`
	Args       []string `json:"args,omitempty"`
}

// ResolvedOS returns the normalized lowercase target OS declared in package.json.
func (m PackageMetadata) ResolvedOS() string {
	if v := strings.ToLower(strings.TrimSpace(m.OS)); v != "" {
		return v
	}
	return strings.ToLower(strings.TrimSpace(m.GOOS))
}

// ResolvedArch returns the normalized lowercase target CPU architecture declared in package.json.
func (m PackageMetadata) ResolvedArch() string {
	if v := strings.ToLower(strings.TrimSpace(m.Arch)); v != "" {
		return v
	}
	return strings.ToLower(strings.TrimSpace(m.GOARCH))
}

// VerifiedPackage captures the validated metadata and staged location of a verified Tier 2 .fdbpkg.
type VerifiedPackage struct {
	Slug              string             `json:"slug"`
	Version           string             `json:"version"`
	Manifest          *extsdk.ManifestV2 `json:"manifest"`
	ManifestRaw       []byte             `json:"-"`
	PlatformOS        string             `json:"platform_os"`
	PlatformArch      string             `json:"platform_arch"`
	EntrypointRel     string             `json:"entrypoint_rel"`
	Args              []string           `json:"args,omitempty"`
	SHA256            string             `json:"sha256"`
	FileCount         int                `json:"file_count"`
	TotalBytes        int64              `json:"total_bytes"`
	SignatureVerified bool               `json:"signature_verified"`
	SignatureKeyID    string             `json:"signature_key_id,omitempty"`
	InstallDir        string             `json:"install_dir,omitempty"`
	EntrypointAbs     string             `json:"entrypoint_abs,omitempty"`
	FileChecksums     map[string]string  `json:"file_checksums,omitempty"`
}

// ManagedPluginStatus is the secret-free operational view of a supervised Tier 2 plugin.
// Raw Wire tokens and scoped PostgreSQL DSNs are NEVER stored or serialized here.
type ManagedPluginStatus struct {
	Slug              string     `json:"slug"`
	Version           string     `json:"version"`
	State             string     `json:"state"`
	PID               int        `json:"pid,omitempty"`
	UID               int        `json:"uid,omitempty"`
	GID               int        `json:"gid,omitempty"`
	RestartCount      int        `json:"restart_count"`
	LastError         string     `json:"last_error,omitempty"`
	PreviousVersion   string     `json:"previous_version,omitempty"`
	RollbackAvailable bool       `json:"rollback_available,omitempty"`
	PlatformOS        string     `json:"platform_os"`
	PlatformArch      string     `json:"platform_arch"`
	PackageSHA256     string     `json:"package_sha256"`
	SignatureVerified bool       `json:"signature_verified"`
	SignatureKeyID    string     `json:"signature_key_id,omitempty"`
	PGIsolation       string     `json:"pg_isolation,omitempty"`
	SchemaName        string     `json:"schema_name,omitempty"`
	SchemaRole        string     `json:"schema_role,omitempty"`
	WireTokenID       string     `json:"wire_token_id,omitempty"`
	WireTokenScope    string     `json:"wire_token_scope,omitempty"`
	InstalledAt       time.Time  `json:"installed_at"`
	StartedAt         *time.Time `json:"started_at,omitempty"`
	StoppedAt         *time.Time `json:"stopped_at,omitempty"`
	LastHealthAt      *time.Time `json:"last_health_at,omitempty"`
	Healthy           bool       `json:"healthy"`
}

// ValidateAppSchemaOwnership enforces strict per-plugin PG schema ownership so a plugin
// cannot hijack another plugin's `app_<slug>` schema. Allowed targets for `slug` are:
//   - overlay.AppSchemaNameForSlug(slug) (e.g. "ext-demo" -> "app_ext_demo", "demo" -> "app_demo")
//   - when slug begins with "ext-", overlay.AppSchemaNameForSlug(strings.TrimPrefix(slug, "ext-"))
//     (e.g. "ext-demo" -> "app_demo")
//
// An empty schemaName defaults to the canonical primary schema derived from slug.
func ValidateAppSchemaOwnership(slug, schemaName string) (string, error) {
	normSlug := strings.ToLower(strings.TrimSpace(slug))
	if normSlug == "" {
		return "", fmt.Errorf("%w: plugin slug is required for app_schema ownership check", ErrInvalidManifest)
	}
	var spec *extsdk.StorageSpec
	if strings.TrimSpace(schemaName) != "" {
		spec = &extsdk.StorageSpec{
			PGIsolation: extsdk.IsolationAppSchema,
			SchemaName:  schemaName,
		}
	}
	target, err := overlay.ResolveManifestSchemaName(normSlug, spec)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidManifest, err)
	}
	return target, nil
}

// ResolveAppSchemaTarget determines whether manifest requests `app_schema` PostgreSQL isolation
// and returns the validated canonical `app_<slug>` schema name owned by manifest.Slug.
func ResolveAppSchemaTarget(manifest *extsdk.ManifestV2) (string, bool, error) {
	if manifest == nil || manifest.Storage == nil {
		return "", false, nil
	}
	if manifest.Storage.PGIsolation != extsdk.IsolationAppSchema {
		return "", false, nil
	}
	target, err := ValidateAppSchemaOwnership(manifest.Slug, manifest.Storage.SchemaName)
	if err != nil {
		return "", true, err
	}
	return target, true, nil
}

func (c Config) effectiveSupervisorSocket() string {
	if v := strings.TrimSpace(c.PluginSupervisorSocket); v != "" {
		return v
	}
	return strings.TrimSpace(c.AgentSupervisorSocket)
}

func defaultAgentUID(uid int) int {
	if uid > 0 {
		return uid
	}
	return config.DefaultAgentUID
}

func defaultAgentGID(gid int) int {
	if gid > 0 {
		return gid
	}
	return config.DefaultAgentGID
}
