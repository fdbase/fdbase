package config

import (
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Build-time metadata injected via -ldflags:
//
//	-X github.com/fdbase/fdbase/server/internal/config.Version=<ver>
//	-X github.com/fdbase/fdbase/server/internal/config.Commit=<sha>
//	-X github.com/fdbase/fdbase/server/internal/config.BuildTime=<rfc3339>
//	-X github.com/fdbase/fdbase/server/internal/config.ImageVariant=<native|slim|full>
var (
	Version      = "0.10.0"
	Commit       = "unknown"
	BuildTime    = ""
	ImageVariant = "native"

	// BootID is a process-lifetime random UUIDv4 generated once at package init,
	// exported via X-FDBase-Boot-Id so clients and watchdogs detect genuine restarts.
	BootID string
)

func init() {
	BootID = generateUUIDv4()
}

// CurrentBootID returns the process-lifetime random UUIDv4 for this fdbased instance.
func CurrentBootID() string {
	return BootID
}

func generateUUIDv4() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "00000000-0000-4000-8000-000000000000"
	}
	b[6] = (b[6] & 0x0f) | 0x40 // Version 4
	b[8] = (b[8] & 0x3f) | 0x80 // Variant RFC 4122
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

const (
	// DefaultUpdateManifestURL is the primary Cloudflare-hosted static release manifest URL.
	DefaultUpdateManifestURL = "https://fdbase.com/releases/manifest.json"
	// DefaultUpdateChannel is the default release channel.
	DefaultUpdateChannel = "stable"
	// DefaultUpdaterSocketPath is the default systemd socket-activated updater Unix socket.
	DefaultUpdaterSocketPath = "/run/fdbase-updater/updater.sock"
	// DefaultIngestURL is the default Cloudflare-hosted diagnostics, feedback, and opt-out telemetry endpoint (ADR-0009).
	DefaultIngestURL = "https://ingest.fdbase.com"

	DeployModeKubernetes = "kubernetes"
	DeployModeHelm       = "helm"
	DeployModeDocker     = "docker"
	DeployMode1Panel     = "1panel"
	DeployModeCasaOS     = "casaos"
	DeployModeOEM        = "oem"
	DeployModeSystemd    = "systemd"
	DeployModeBinary     = "binary"

	ProfileMinimal    = string(extsdk.ProfileMinimal)
	ProfileBase       = string(extsdk.ProfileBase)
	ProfileFDE        = string(extsdk.ProfileFDE)
	ProfileWorkspace  = string(extsdk.ProfileWorkspace)
	ProfileEnterprise = string(extsdk.ProfileEnterprise)
	DefaultProfile    = string(extsdk.DefaultProfileName)

	StorageBackendLocal = "local"
	StorageBackendS3    = "s3"
)

// DetectDeployMode identifies the active runtime deployment topology.
// Precedence: explicit FDBASE_DEPLOY_MODE override -> kubernetes -> docker -> oem -> systemd -> binary.
func DetectDeployMode() string {
	return detectDeployMode(os.Getenv, func(path string) bool {
		_, err := os.Stat(path)
		return err == nil
	})
}

func detectDeployMode(getenv func(string) string, fileExists func(string) bool) string {
	if override := normalizeDeployMode(getenv("FDBASE_DEPLOY_MODE")); override != "" {
		return override
	}
	if strings.TrimSpace(getenv("KUBERNETES_SERVICE_HOST")) != "" {
		return DeployModeKubernetes
	}
	if fileExists("/.dockerenv") {
		return DeployModeDocker
	}
	if fileExists("/etc/fdbase/appliance.json") ||
		fileExists("/etc/fdbase/oem-brand.json") ||
		fileExists("/var/lib/fdbase/.first-boot-done") {
		return DeployModeOEM
	}
	if strings.TrimSpace(getenv("INVOCATION_ID")) != "" {
		return DeployModeSystemd
	}
	return DeployModeBinary
}

func normalizeDeployMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "k8s", "kubernetes":
		return DeployModeKubernetes
	case "helm":
		return DeployModeHelm
	case "docker", "compose", "docker-compose":
		return DeployModeDocker
	case "1panel":
		return DeployMode1Panel
	case "casaos":
		return DeployModeCasaOS
	case "oem", "appliance":
		return DeployModeOEM
	case "systemd":
		return DeployModeSystemd
	case "binary", "native":
		return DeployModeBinary
	default:
		return ""
	}
}

func normalizeUpdateChannel(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "stable":
		return "stable"
	case "beta", "rc":
		return "beta"
	case "lts":
		return "lts"
	default:
		return DefaultUpdateChannel
	}
}

// NormalizeProfile validates and normalizes FDBASE_PROFILE against extsdk.NormalizeProfileName SSOT.
// Defaults to extsdk.DefaultProfileName (fde, Stage 3A DECISIONS #29) while remaining
// backward-compatible with legacy enterprise and workspace profile values.
func NormalizeProfile(raw string) string {
	if p, ok := extsdk.NormalizeProfileName(raw); ok {
		return string(p)
	}
	return DefaultProfile
}

// NormalizeStorageBackend validates and normalizes FDBASE_STORAGE_BACKEND to local or s3.
// Defaults to local for zero-dependency bare-metal & local-dev backwards compatibility.
func NormalizeStorageBackend(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case StorageBackendS3, "rustfs", "minio", "r2", "oss", "cos":
		return StorageBackendS3
	default:
		return StorageBackendLocal
	}
}

const (
	// DefaultControlPlaneUID is the dedicated non-root UID for the fdbased control plane.
	DefaultControlPlaneUID = 10001
	// DefaultAgentUID is the dedicated unprivileged UID for agent subprocesses (fdbase-agent).
	DefaultAgentUID = 10002
	// DefaultAgentGID is the dedicated unprivileged GID for agent subprocesses (fdbase-agent).
	DefaultAgentGID = 10002
)

// ErrAppSchemaRequiresPluginSupervisor is returned when a Tier 2 plugin requires app_schema
// database connectivity, FDBASE_PLUGIN_SUPERVISOR_SOCKET is unconfigured, and only the
// network-isolated FDBASE_AGENT_SUPERVISOR_SOCKET is present.
var ErrAppSchemaRequiresPluginSupervisor = errors.New("config: plugin requiring app_schema cannot fall back to DB-isolated FDBASE_AGENT_SUPERVISOR_SOCKET; configure dedicated FDBASE_PLUGIN_SUPERVISOR_SOCKET")

// StandardDataDirs lists the persistent and runtime subdirectories initialized under DataDir
// per ARCHITECTURE.md §7.
var StandardDataDirs = []string{
	"brand",
	"blobs",
	"spaces",
	"git",
	"cache",
	"cache/assets",
	"cache/blobs",
	"cache/updates",
	"refinery",
	"refinery/.cache",
	"sessions",
	"agents",
	"runtime",
	"runtime/sessions",
	"runtime/supervisor",
	"runtime/plugins",
	"runtime/git",
	"runtime/pids",
	"runtime/tokens",
	"shared-cache",
	"skills",
	"apps",
	"trusted-esm",
	"backups",
}

// Config holds runtime configuration for the FDBase control plane (fdbased).
type Config struct {
	Port                   string
	DataDir                string
	WebDistDir             string
	PiBin                  string
	DatabaseURL            string
	DatabaseDirectURL      string
	PublicURL              string
	GatewayURL             string
	SetupToken             string
	TrustedProxies         []string
	MasterKey              string
	MasterKeyPrev          string
	HostMemoryLimitMB      int
	ControlPlaneUID        int
	AgentUID               int
	AgentGID               int
	AgentSupervisorSocket  string
	PluginSupervisorSocket string
	RequireDualUID         *bool // nil = auto (true in production deploy modes, false in local binary dev)
	InsecureDevSingleUID   bool  // FDBASE_INSECURE_DEV_SINGLE_UID: explicit opt-in to allow single-UID local plugin execution
	PluginLocalExecEnabled *bool // nil = auto (false in kubernetes/helm pure-container modes, true otherwise)
	// WireSocketPath is the co-located ext/wire v2 Unix Domain Socket path (default <DataDir>/runtime/supervisor/wire.sock).
	WireSocketPath string
	// NetsecProxyAddr is the listen address for the HTTP/HTTPS CONNECT egress proxy (e.g. 127.0.0.1:8081 or 0.0.0.0:8081; "off" disables).
	NetsecProxyAddr string
	// NetsecProxyURL overrides the proxy URL injected into supervised plugins (defaults to http://127.0.0.1:<port> from NetsecProxyAddr).
	NetsecProxyURL string

	// Model gateway outbound SSRF policy: allows non-local providers to reach RFC1918/ULA/Tailnet
	// private LAN gateways when explicitly enabled (FDBASE_GATEWAY_ALLOW_PRIVATE_LAN, default false).
	GatewayAllowPrivateLAN bool
	// ConnectorsEnableMockERP explicitly opts in to registering the dev/test MockERPDriver
	// in mod-connectors (FDBASE_CONNECTORS_ENABLE_MOCK_ERP, default false — fail-closed in production).
	ConnectorsEnableMockERP bool
	// Extra allowlisted ACP CLI binaries (comma-separated, FDBASE_ACP_ALLOWED_BINS).
	ACPAllowedBins []string
	// Optional remote catalog JSON refresh URL (FDBASE_CATALOG_REFRESH_URL).
	CatalogRefreshURL string

	// Multi-node HA control-plane settings.
	NodeID         string
	NodePeerURL    string
	ClusterPeers   string
	ClusterSecret  string
	ClusterChannel string

	// Runtime isolation driver settings (process | container | docker | podman | runsc).
	RuntimeDriver       string
	RunnerImage         string
	RunnerBinary        string
	RunnerNetwork       string
	RunnerMemoryLimitMB int
	RunnerPIDsLimit     int
	RunnerCPUs          float64
	RunnerOCIRuntime    string

	// External stateless document refinery (Kreuzberg / Docling / MarkItDown) settings.
	RefineryURL    string
	RefineryAPIKey string
	RefineryEngine string

	// Dev Studio L2/L3 artifacts and PG17 backups.
	AppsDir    string
	BackupsDir string

	// System update control plane, air-gapped offline mode, and OEM socket updater settings.
	DeployMode         string
	OfflineMode        bool
	UpdateCheckEnabled bool
	UpdateManifestURL  string
	UpdateMirrorURL    string
	UpdateChannel      string
	ExternalDBBackup   bool
	UpdaterSocketPath  string

	// Diagnostics, crash reporting, feedback & transparent opt-out telemetry (ADR-0009).
	TelemetryEnabled   *bool
	CrashReportEnabled *bool
	IngestURL          string

	// Cordis declarative profile & patch overlay (minimal | base | fde | workspace | enterprise).
	Profile   string
	PatchFile string

	// Protocol-neutral BlobStore settings (ADR-0001: local | s3; default RustFS best practice in Compose/Helm).
	StorageBackend    string
	S3Endpoint        string
	S3PublicEndpoint  string
	S3Region          string
	S3Bucket          string
	S3Prefix          string
	S3AccessKeyID     string
	S3SecretAccessKey string
	S3UsePathStyle    bool
	S3AllowPrivateLAN bool
}

// Load reads configuration from FDBASE_* environment variables with Docker and local-dev defaults.
func Load() Config {
	dataDir := envFirstOrDefault("./data/fdbase", "FDBASE_DATA_DIR")
	dbURL := envFirstNonEmpty("FDBASE_DATABASE_URL", "DATABASE_URL")
	dbDirectURL := envFirstNonEmpty("FDBASE_DATABASE_DIRECT_URL", "DATABASE_DIRECT_URL")
	defaultNodeID, _ := os.Hostname()
	if strings.TrimSpace(defaultNodeID) == "" {
		defaultNodeID = "fdbase-node-local"
	}

	return Config{
		Port:                    envFirstOrDefault("8080", "FDBASE_PORT"),
		DataDir:                 dataDir,
		WebDistDir:              envFirstOrDefault("../web/dist", "FDBASE_WEB_DIST_DIR"),
		PiBin:                   envFirstOrDefault("pi", "FDBASE_PI_BIN"),
		DatabaseURL:             dbURL,
		DatabaseDirectURL:       dbDirectURL,
		PublicURL:               envFirstOrDefault("http://localhost:8080", "FDBASE_PUBLIC_URL"),
		GatewayURL:              envFirstNonEmpty("FDBASE_GATEWAY_URL"),
		SetupToken:              envFirstNonEmpty("FDBASE_SETUP_TOKEN", "FDBASE_BOOTSTRAP_TOKEN"),
		TrustedProxies:          envCSVFirst("FDBASE_TRUSTED_PROXIES"),
		MasterKey:               envFirstNonEmpty("FDBASE_MASTER_KEY"),
		MasterKeyPrev:           envFirstNonEmpty("FDBASE_MASTER_KEY_PREV"),
		HostMemoryLimitMB:       envIntOrDefaultFirst(0, 0, "FDBASE_HOST_MEMORY_LIMIT_MB"),
		ControlPlaneUID:         envIntOrDefaultFirst(DefaultControlPlaneUID, 0, "FDBASE_CONTROL_PLANE_UID"),
		AgentUID:                envIntOrDefaultFirst(DefaultAgentUID, 0, "FDBASE_AGENT_UID"),
		AgentGID:                envIntOrDefaultFirst(DefaultAgentGID, 0, "FDBASE_AGENT_GID"),
		AgentSupervisorSocket:   envFirstNonEmpty("FDBASE_AGENT_SUPERVISOR_SOCKET"),
		PluginSupervisorSocket:  envFirstNonEmpty("FDBASE_PLUGIN_SUPERVISOR_SOCKET"),
		RequireDualUID:          envOptionalBoolFirst("FDBASE_REQUIRE_DUAL_UID"),
		InsecureDevSingleUID:    envBoolOrDefaultFirst(false, "FDBASE_INSECURE_DEV_SINGLE_UID"),
		PluginLocalExecEnabled:  envOptionalBoolFirst("FDBASE_PLUGIN_LOCAL_EXEC_ENABLED"),
		WireSocketPath:          envFirstNonEmpty("FDBASE_WIRE_SOCKET_PATH", "FDBASE_WIRE_SOCKET"),
		NetsecProxyAddr:         envFirstOrDefault("127.0.0.1:8081", "FDBASE_NETSEC_PROXY_ADDR"),
		NetsecProxyURL:          envFirstNonEmpty("FDBASE_NETSEC_PROXY_URL"),
		GatewayAllowPrivateLAN:  envBoolOrDefaultFirst(false, "FDBASE_GATEWAY_ALLOW_PRIVATE_LAN"),
		ConnectorsEnableMockERP: envBoolOrDefaultFirst(false, "FDBASE_CONNECTORS_ENABLE_MOCK_ERP"),
		ACPAllowedBins:          envCSVFirst("FDBASE_ACP_ALLOWED_BINS"),
		CatalogRefreshURL:       envFirstNonEmpty("FDBASE_CATALOG_REFRESH_URL"),
		NodeID:                  envFirstOrDefault(defaultNodeID, "FDBASE_NODE_ID"),
		NodePeerURL:             envFirstNonEmpty("FDBASE_NODE_PEER_URL"),
		ClusterPeers:            envFirstNonEmpty("FDBASE_CLUSTER_PEERS"),
		ClusterSecret:           envFirstNonEmpty("FDBASE_CLUSTER_SECRET"),
		ClusterChannel:          envFirstOrDefault("fdbase_ctrl", "FDBASE_CLUSTER_CHANNEL"),
		RuntimeDriver:           strings.ToLower(envFirstOrDefault("process", "FDBASE_RUNTIME_DRIVER")),
		RunnerImage:             envFirstOrDefault("fdbase-runner:latest", "FDBASE_RUNNER_IMAGE"),
		RunnerBinary:            envFirstOrDefault("docker", "FDBASE_RUNNER_BINARY"),
		RunnerNetwork:           envFirstOrDefault("none", "FDBASE_RUNNER_NETWORK"),
		RunnerMemoryLimitMB:     envIntOrDefaultFirst(512, 64, "FDBASE_RUNNER_MEMORY_MB"),
		RunnerPIDsLimit:         envIntOrDefaultFirst(128, 16, "FDBASE_RUNNER_PIDS_LIMIT"),
		RunnerCPUs:              envFloatOrDefaultFirst(1.0, 0.1, "FDBASE_RUNNER_CPUS"),
		RunnerOCIRuntime:        envFirstNonEmpty("FDBASE_RUNNER_OCI_RUNTIME"),
		RefineryURL:             envFirstNonEmpty("FDBASE_REFINERY_URL"),
		RefineryAPIKey:          envFirstNonEmpty("FDBASE_REFINERY_API_KEY"),
		RefineryEngine:          strings.ToLower(envFirstOrDefault("auto", "FDBASE_REFINERY_ENGINE")),
		AppsDir:                 envFirstNonEmpty("FDBASE_APPS_DIR"),
		BackupsDir:              envFirstNonEmpty("FDBASE_BACKUPS_DIR"),
		DeployMode:              DetectDeployMode(),
		OfflineMode:             envBoolOrDefaultFirst(false, "FDBASE_OFFLINE_MODE"),
		UpdateCheckEnabled:      envBoolOrDefaultFirst(true, "FDBASE_UPDATE_CHECK_ENABLED"),
		UpdateManifestURL:       envFirstOrDefault(DefaultUpdateManifestURL, "FDBASE_UPDATE_MANIFEST_URL"),
		UpdateMirrorURL:         envFirstNonEmpty("FDBASE_UPDATE_MIRROR_URL"),
		UpdateChannel:           normalizeUpdateChannel(envFirstOrDefault(DefaultUpdateChannel, "FDBASE_UPDATE_CHANNEL")),
		ExternalDBBackup:        envBoolOrDefaultFirst(false, "FDBASE_EXTERNAL_DB_BACKUP"),
		UpdaterSocketPath:       envFirstOrDefault(DefaultUpdaterSocketPath, "FDBASE_UPDATER_SOCKET"),
		TelemetryEnabled:        envOptionalBoolFirst("FDBASE_TELEMETRY_ENABLED"),
		CrashReportEnabled:      envOptionalBoolFirst("FDBASE_CRASH_REPORT_ENABLED"),
		IngestURL:               envFirstOrDefault(DefaultIngestURL, "FDBASE_INGEST_URL"),
		Profile:                 NormalizeProfile(envFirstOrDefault(DefaultProfile, "FDBASE_PROFILE")),
		PatchFile:               envFirstNonEmpty("FDBASE_PATCH_FILE"),
		StorageBackend:          NormalizeStorageBackend(envFirstOrDefault(StorageBackendLocal, "FDBASE_STORAGE_BACKEND")),
		S3Endpoint:              envFirstNonEmpty("FDBASE_S3_ENDPOINT"),
		S3PublicEndpoint:        envFirstNonEmpty("FDBASE_S3_PUBLIC_ENDPOINT"),
		S3Region:                envFirstOrDefault("us-east-1", "FDBASE_S3_REGION"),
		S3Bucket:                envFirstOrDefault("fdbase", "FDBASE_S3_BUCKET"),
		S3Prefix:                envFirstNonEmpty("FDBASE_S3_PREFIX"),
		S3AccessKeyID:           envFirstNonEmpty("FDBASE_S3_ACCESS_KEY", "FDBASE_S3_ACCESS_KEY_ID"),
		S3SecretAccessKey:       envFirstNonEmpty("FDBASE_S3_SECRET_KEY", "FDBASE_S3_SECRET_ACCESS_KEY"),
		S3UsePathStyle:          envBoolOrDefaultFirst(true, "FDBASE_S3_USE_PATH_STYLE"),
		S3AllowPrivateLAN:       envBoolOrDefaultFirst(false, "FDBASE_S3_ALLOW_PRIVATE_LAN"),
	}
}

// EffectiveRequireDualUID reports whether production Dual-UID enforcement is active.
// Explicit FDBASE_REQUIRE_DUAL_UID always wins; otherwise defaults to true in all
// non-binary production deployment modes (docker, kubernetes, helm, systemd, oem, 1panel, casaos).
func (c Config) EffectiveRequireDualUID() bool {
	if c.RequireDualUID != nil {
		return *c.RequireDualUID
	}
	mode := strings.TrimSpace(c.DeployMode)
	return mode != "" && mode != DeployModeBinary
}

// EffectivePluginLocalExecEnabled reports whether local Tier 2 binary .fdbpkg plugin execution
// via PluginProcessSupervisor is permitted. Explicit FDBASE_PLUGIN_LOCAL_EXEC_ENABLED always wins;
// otherwise defaults to false in pure-container orchestrator modes (kubernetes, helm) and true elsewhere.
func (c Config) EffectivePluginLocalExecEnabled() bool {
	if c.PluginLocalExecEnabled != nil {
		return *c.PluginLocalExecEnabled
	}
	mode := strings.ToLower(strings.TrimSpace(c.DeployMode))
	return mode != DeployModeKubernetes && mode != DeployModeHelm
}

// EffectivePluginRequireDualUID reports whether Tier 2 managed plugins require Dual-UID separation.
// Fail-closed by default unless explicitly opted out via FDBASE_INSECURE_DEV_SINGLE_UID=true
// or explicit FDBASE_REQUIRE_DUAL_UID=false.
func (c Config) EffectivePluginRequireDualUID() bool {
	if c.InsecureDevSingleUID {
		return false
	}
	if c.RequireDualUID != nil {
		return *c.RequireDualUID
	}
	return true
}

// EffectiveWireSocketPath returns the Unix Domain Socket path for co-located ext/wire v2 plugins.
// Returns empty when DataDir is empty and no explicit path is configured, or when set to "off"/"disabled".
func (c Config) EffectiveWireSocketPath() string {
	v := strings.TrimSpace(c.WireSocketPath)
	if strings.EqualFold(v, "off") || strings.EqualFold(v, "disabled") || strings.EqualFold(v, "none") {
		return ""
	}
	if v != "" {
		return v
	}
	if strings.TrimSpace(c.DataDir) == "" {
		return ""
	}
	return filepath.Join(c.DataDir, "runtime", "supervisor", "wire.sock")
}

// EffectiveNetsecProxyAddr returns the listen address for the netsec HTTP CONNECT egress proxy,
// or empty when disabled ("off"/"disabled"/"none" or unset).
func (c Config) EffectiveNetsecProxyAddr() string {
	v := strings.TrimSpace(c.NetsecProxyAddr)
	if v == "" || strings.EqualFold(v, "off") || strings.EqualFold(v, "disabled") || strings.EqualFold(v, "none") {
		return ""
	}
	return v
}

// EffectiveNetsecProxyURL returns the proxy URL injected into supervised Tier 2 plugins.
func (c Config) EffectiveNetsecProxyURL() string {
	if u := strings.TrimSpace(c.NetsecProxyURL); u != "" {
		return u
	}
	addr := c.EffectiveNetsecProxyAddr()
	if addr == "" {
		return ""
	}
	if strings.HasPrefix(addr, ":") {
		return "http://127.0.0.1" + addr
	}
	if strings.HasPrefix(addr, "0.0.0.0:") {
		return "http://127.0.0.1:" + strings.TrimPrefix(addr, "0.0.0.0:")
	}
	if strings.HasPrefix(addr, "[::]:") {
		return "http://127.0.0.1:" + strings.TrimPrefix(addr, "[::]:")
	}
	if strings.HasPrefix(addr, "http://") || strings.HasPrefix(addr, "https://") {
		return addr
	}
	return "http://" + addr
}

// EffectivePluginsDir returns the persistent directory for Tier 2 managed plugin packages (<DataDir>/runtime/plugins).
func (c Config) EffectivePluginsDir() string {
	return filepath.Join(c.DataDir, "runtime", "plugins")
}

// ResolvePluginSupervisorSocket resolves the Unix Domain Socket for Tier 2 managed plugins.
// Plugins requiring app_schema database access are strictly forbidden from silently falling
// back to FDBASE_AGENT_SUPERVISOR_SOCKET (which runs in a zero-DB network sandbox).
func (c Config) ResolvePluginSupervisorSocket(hasAppSchema bool) (string, error) {
	if v := strings.TrimSpace(c.PluginSupervisorSocket); v != "" {
		return v, nil
	}
	agentSock := strings.TrimSpace(c.AgentSupervisorSocket)
	if agentSock == "" {
		return "", nil
	}
	if hasAppSchema {
		return "", ErrAppSchemaRequiresPluginSupervisor
	}
	return agentSock, nil
}

// EffectivePluginSupervisorSocket returns PluginSupervisorSocket when explicitly configured,
// otherwise falls back to AgentSupervisorSocket for stateless non-DB plugins.
func (c Config) EffectivePluginSupervisorSocket() string {
	sock, _ := c.ResolvePluginSupervisorSocket(false)
	return sock
}

// StandardDataDirMode returns the canonical least-privilege POSIX permission mode for a
// subdirectory listed in StandardDataDirs so EnsureDataDirs never loosens hardened permissions.
func StandardDataDirMode(sub string) os.FileMode {
	switch sub {
	case "blobs", "backups", "agents", "refinery", "refinery/.cache", "cache/assets", "cache/blobs":
		// Control-plane exclusive: zero group/world access for UID 10002.
		return 0o700
	case "runtime/supervisor":
		// Sticky 01750: owned by control plane (or supervisor) with group traverse/read only
		// and sticky unlink protection so unprivileged peers cannot replace or unlink sockets.
		return os.ModeSticky | 0o750
	case "spaces", "sessions", "runtime/sessions":
		// Shared with fdbase-agent group (GID 10002) for workspace/session read-write; zero world access.
		return 0o770
	default:
		// Group-scoped read/traverse (git, cache, cache/updates, runtime, runtime/tokens, runtime/git,
		// runtime/pids, shared-cache, skills, brand, apps, trusted-esm); zero world access.
		return 0o750
	}
}

// EffectiveUpdateCheckEnabled reports whether outbound update polling is permitted.
// OfflineMode acts as an absolute hard circuit breaker.
func (c Config) EffectiveUpdateCheckEnabled() bool {
	return !c.OfflineMode && c.UpdateCheckEnabled
}

// EffectiveUpdatesCacheDir returns <DataDir>/cache/updates (0750 fdbased:fdbased).
func (c Config) EffectiveUpdatesCacheDir() string {
	return filepath.Join(c.DataDir, "cache", "updates")
}

// EffectiveTrustedESMDir returns <DataDir>/trusted-esm (0750 fdbased:fdbased, isolated from UID 10002).
func (c Config) EffectiveTrustedESMDir() string {
	return filepath.Join(c.DataDir, "trusted-esm")
}

// EffectiveAppsDir returns AppsDir when configured, otherwise <DataDir>/apps.
func (c Config) EffectiveAppsDir() string {
	if v := strings.TrimSpace(c.AppsDir); v != "" {
		return v
	}
	return filepath.Join(c.DataDir, "apps")
}

// EffectiveBackupsDir returns BackupsDir when configured, otherwise <DataDir>/backups.
func (c Config) EffectiveBackupsDir() string {
	if v := strings.TrimSpace(c.BackupsDir); v != "" {
		return v
	}
	return filepath.Join(c.DataDir, "backups")
}

// EffectiveDirectDatabaseURL returns DatabaseDirectURL when configured, otherwise falls back
// to DatabaseURL so standalone deployments require only a single DSN.
func (c Config) EffectiveDirectDatabaseURL() string {
	if strings.TrimSpace(c.DatabaseDirectURL) != "" {
		return strings.TrimSpace(c.DatabaseDirectURL)
	}
	return strings.TrimSpace(c.DatabaseURL)
}

// StandardDataDirGroupShared reports whether sub is shared with fdbase-agent (GID 10002).
func StandardDataDirGroupShared(sub string) bool {
	switch sub {
	case "spaces", "sessions", "runtime", "runtime/sessions", "runtime/supervisor", "runtime/plugins", "runtime/tokens", "shared-cache", "skills":
		return true
	default:
		return false
	}
}

// EnsureDataDirs prepares the persistent and runtime directory hierarchy under DataDir
// with least-privilege Dual-UID permissions (0700 control-plane exclusive, 0750 group-scoped,
// 0770 agent workspace/sessions/supervisor; zero world-readable sensitive directories).
// For agent-shared directories, it also aligns group ownership to AgentGID when running
// with supplementary AgentGID (no root/CAP_CHOWN required on fresh PVCs or bind mounts).
func (c Config) EnsureDataDirs() error {
	if err := os.MkdirAll(c.DataDir, 0o751); err != nil {
		return err
	}
	for _, sub := range StandardDataDirs {
		perm := StandardDataDirMode(sub)
		target := filepath.Join(c.DataDir, sub)
		if err := os.MkdirAll(target, perm); err != nil {
			return err
		}
		if StandardDataDirGroupShared(sub) && c.AgentGID > 0 {
			_ = os.Chown(target, -1, c.AgentGID)
		}
		if err := os.Chmod(target, perm); err != nil {
			// If a pre-existing agent-shared directory is owned by AgentUID (e.g. concurrent
			// sidecar startup), allow it only if it is a directory with zero world permissions.
			if os.IsPermission(err) && StandardDataDirGroupShared(sub) {
				if st, sErr := os.Stat(target); sErr == nil && st.IsDir() && st.Mode().Perm()&0o007 == 0 {
					continue
				}
			}
			return err
		}
	}
	if err := os.MkdirAll(c.EffectiveAppsDir(), 0o750); err != nil {
		return err
	}
	if err := os.Chmod(c.EffectiveAppsDir(), 0o750); err != nil {
		return err
	}
	if err := os.MkdirAll(c.EffectiveBackupsDir(), 0o700); err != nil {
		return err
	}
	if err := os.Chmod(c.EffectiveBackupsDir(), 0o700); err != nil {
		return err
	}
	return nil
}

func envFirstOrDefault(fallback string, keys ...string) string {
	if v := envFirstNonEmpty(keys...); v != "" {
		return v
	}
	return fallback
}

func envFirstNonEmpty(keys ...string) string {
	for _, k := range keys {
		if k == "" {
			continue
		}
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

func envIntOrDefaultFirst(fallback, minVal int, keys ...string) int {
	raw := envFirstNonEmpty(keys...)
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < minVal {
		return fallback
	}
	return n
}

func envFloatOrDefaultFirst(fallback, minVal float64, keys ...string) float64 {
	raw := envFirstNonEmpty(keys...)
	if raw == "" {
		return fallback
	}
	v, err := strconv.ParseFloat(raw, 64)
	if err != nil || v < minVal {
		return fallback
	}
	return v
}

func envBoolOrDefaultFirst(fallback bool, keys ...string) bool {
	if v := envOptionalBoolFirst(keys...); v != nil {
		return *v
	}
	return fallback
}

func envOptionalBoolFirst(keys ...string) *bool {
	raw := strings.ToLower(envFirstNonEmpty(keys...))
	if raw == "" {
		return nil
	}
	switch raw {
	case "1", "true", "yes", "on":
		v := true
		return &v
	case "0", "false", "no", "off":
		v := false
		return &v
	default:
		return nil
	}
}

func envCSVFirst(keys ...string) []string {
	raw := envFirstNonEmpty(keys...)
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	seen := make(map[string]struct{}, len(parts))
	for _, p := range parts {
		s := strings.TrimSpace(p)
		if s == "" {
			continue
		}
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
