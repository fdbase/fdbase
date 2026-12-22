package config

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	// DefaultAgentUID is the dedicated unprivileged UID for agent subprocesses (fdbase-agent).
	DefaultAgentUID = 10002
	// DefaultAgentGID is the dedicated unprivileged GID for agent subprocesses (fdbase-agent).
	DefaultAgentGID = 10002
)

// StandardDataDirs lists the persistent and runtime subdirectories initialized under DataDir
// per ARCHITECTURE.md §7.
var StandardDataDirs = []string{
	"brand",
	"spaces",
	"git",
	"cache",
	"cache/assets",
	"refinery",
	"refinery/.cache",
	"meetings",
	"sessions",
	"agents",
	"runtime",
	"runtime/sessions",
	"runtime/git",
	"runtime/pids",
	"runtime/tokens",
	"shared-cache",
	"skills",
	"apps",
	"backups",
}

// Config holds runtime configuration for the FDBase control plane (fdbased).
type Config struct {
	Port              string
	DataDir           string
	WebDistDir        string
	PiBin             string
	DatabaseURL       string
	DatabaseDirectURL string
	PublicURL         string
	SetupToken        string
	TrustedProxies    []string
	MasterKey         string
	MasterKeyPrev     string
	HostMemoryLimitMB int
	AgentUID          int
	AgentGID          int

	// Model gateway outbound SSRF policy: allows non-local providers to reach RFC1918/ULA/Tailnet
	// private LAN gateways when explicitly enabled (FDBASE_GATEWAY_ALLOW_PRIVATE_LAN, default false).
	GatewayAllowPrivateLAN bool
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

	// External stateless document refinery (Docling / MarkItDown) settings.
	RefineryURL    string
	RefineryAPIKey string
	RefineryEngine string

	// External OpenAI-compatible ASR (Whisper) settings for mod-meetings.
	ASRURL    string
	ASRAPIKey string
	ASRModel  string

	// P2: Dev Studio L2/L3 artifacts, PG17 backups, and lazy NetMesh (Tailscale/Headscale) settings.
	AppsDir              string
	BackupsDir           string
	NetMeshEnabled       bool
	NetMeshControlURL    string
	NetMeshHostname      string
	NetMeshAuthKey       string
	NetMeshAdvertisePort int
}

// Load reads configuration from environment variables with Docker and local-dev defaults.
// FDBASE_* variables take precedence; legacy FDBOX_* and STELLQORE_* variables remain supported as fallback.
func Load() Config {
	dataDir := envFirstOrDefault("./data/fdbase", "FDBASE_DATA_DIR", "FDBOX_DATA_DIR", "STELLQORE_DATA_DIR")
	dbURL := envFirstNonEmpty("FDBASE_DATABASE_URL", "FDBOX_DATABASE_URL", "STELLQORE_DATABASE_URL", "DATABASE_URL")
	dbDirectURL := envFirstNonEmpty("FDBASE_DATABASE_DIRECT_URL", "FDBOX_DATABASE_DIRECT_URL", "STELLQORE_DATABASE_DIRECT_URL", "DATABASE_DIRECT_URL")
	defaultNodeID, _ := os.Hostname()
	if strings.TrimSpace(defaultNodeID) == "" {
		defaultNodeID = "fdbase-node-local"
	}

	return Config{
		Port:                   envFirstOrDefault("8080", "FDBASE_PORT", "FDBOX_PORT", "STELLQORE_PORT"),
		DataDir:                dataDir,
		WebDistDir:             envFirstOrDefault("../web/dist", "FDBASE_WEB_DIST_DIR", "FDBOX_WEB_DIST_DIR", "STELLQORE_WEB_DIST_DIR"),
		PiBin:                  envFirstOrDefault("pi", "FDBASE_PI_BIN", "FDBOX_PI_BIN", "STELLQORE_PI_BIN"),
		DatabaseURL:            dbURL,
		DatabaseDirectURL:      dbDirectURL,
		PublicURL:              envFirstOrDefault("http://localhost:8080", "FDBASE_PUBLIC_URL", "FDBOX_PUBLIC_URL", "STELLQORE_PUBLIC_URL"),
		SetupToken:             envFirstNonEmpty("FDBASE_SETUP_TOKEN", "FDBASE_BOOTSTRAP_TOKEN", "FDBOX_SETUP_TOKEN", "FDBOX_BOOTSTRAP_TOKEN"),
		TrustedProxies:         envCSVFirst("FDBASE_TRUSTED_PROXIES", "FDBOX_TRUSTED_PROXIES"),
		MasterKey:              envFirstNonEmpty("FDBASE_MASTER_KEY", "FDBOX_MASTER_KEY", "STELLQORE_MASTER_KEY"),
		MasterKeyPrev:          envFirstNonEmpty("FDBASE_MASTER_KEY_PREV", "FDBOX_MASTER_KEY_PREV", "STELLQORE_MASTER_KEY_PREV"),
		HostMemoryLimitMB:      envIntOrDefaultFirst(0, 0, "FDBASE_HOST_MEMORY_LIMIT_MB", "FDBOX_HOST_MEMORY_LIMIT_MB"),
		AgentUID:               envIntOrDefaultFirst(DefaultAgentUID, 0, "FDBASE_AGENT_UID", "FDBOX_AGENT_UID"),
		AgentGID:               envIntOrDefaultFirst(DefaultAgentGID, 0, "FDBASE_AGENT_GID", "FDBOX_AGENT_GID"),
		GatewayAllowPrivateLAN: envBoolOrDefaultFirst(false, "FDBASE_GATEWAY_ALLOW_PRIVATE_LAN", "FDBOX_GATEWAY_ALLOW_PRIVATE_LAN"),
		ACPAllowedBins:         envCSVFirst("FDBASE_ACP_ALLOWED_BINS", "FDBOX_ACP_ALLOWED_BINS"),
		CatalogRefreshURL:      envFirstNonEmpty("FDBASE_CATALOG_REFRESH_URL", "FDBOX_CATALOG_REFRESH_URL"),
		NodeID:                 envFirstOrDefault(defaultNodeID, "FDBASE_NODE_ID", "FDBOX_NODE_ID"),
		NodePeerURL:            envFirstNonEmpty("FDBASE_NODE_PEER_URL", "FDBOX_NODE_PEER_URL"),
		ClusterPeers:           envFirstNonEmpty("FDBASE_CLUSTER_PEERS", "FDBOX_CLUSTER_PEERS"),
		ClusterSecret:          envFirstNonEmpty("FDBASE_CLUSTER_SECRET", "FDBOX_CLUSTER_SECRET"),
		ClusterChannel:         envFirstOrDefault("fdbase_ctrl", "FDBASE_CLUSTER_CHANNEL", "FDBOX_CLUSTER_CHANNEL"),
		RuntimeDriver:          strings.ToLower(envFirstOrDefault("process", "FDBASE_RUNTIME_DRIVER", "FDBOX_RUNTIME_DRIVER")),
		RunnerImage:            envFirstOrDefault("fdbase-runner:latest", "FDBASE_RUNNER_IMAGE", "FDBOX_RUNNER_IMAGE"),
		RunnerBinary:           envFirstOrDefault("docker", "FDBASE_RUNNER_BINARY", "FDBOX_RUNNER_BINARY"),
		RunnerNetwork:          envFirstOrDefault("none", "FDBASE_RUNNER_NETWORK", "FDBOX_RUNNER_NETWORK"),
		RunnerMemoryLimitMB:    envIntOrDefaultFirst(512, 64, "FDBASE_RUNNER_MEMORY_MB", "FDBOX_RUNNER_MEMORY_MB"),
		RunnerPIDsLimit:        envIntOrDefaultFirst(128, 16, "FDBASE_RUNNER_PIDS_LIMIT", "FDBOX_RUNNER_PIDS_LIMIT"),
		RunnerCPUs:             envFloatOrDefaultFirst(1.0, 0.1, "FDBASE_RUNNER_CPUS", "FDBOX_RUNNER_CPUS"),
		RunnerOCIRuntime:       envFirstNonEmpty("FDBASE_RUNNER_OCI_RUNTIME", "FDBOX_RUNNER_OCI_RUNTIME"),
		RefineryURL:            envFirstNonEmpty("FDBASE_REFINERY_URL", "FDBOX_REFINERY_URL"),
		RefineryAPIKey:         envFirstNonEmpty("FDBASE_REFINERY_API_KEY", "FDBOX_REFINERY_API_KEY"),
		RefineryEngine:         strings.ToLower(envFirstOrDefault("auto", "FDBASE_REFINERY_ENGINE", "FDBOX_REFINERY_ENGINE")),
		ASRURL:                 envFirstNonEmpty("FDBASE_ASR_URL", "FDBOX_ASR_URL"),
		ASRAPIKey:              envFirstNonEmpty("FDBASE_ASR_API_KEY", "FDBOX_ASR_API_KEY"),
		ASRModel:               envFirstOrDefault("whisper-1", "FDBASE_ASR_MODEL", "FDBOX_ASR_MODEL"),
		AppsDir:                envFirstNonEmpty("FDBASE_APPS_DIR", "FDBOX_APPS_DIR"),
		BackupsDir:             envFirstNonEmpty("FDBASE_BACKUPS_DIR", "FDBOX_BACKUPS_DIR"),
		NetMeshEnabled:         envBoolOrDefaultFirst(false, "FDBASE_NETMESH_ENABLED", "FDBOX_NETMESH_ENABLED"),
		NetMeshControlURL:      envFirstNonEmpty("FDBASE_NETMESH_CONTROL_URL", "FDBOX_NETMESH_CONTROL_URL"),
		NetMeshHostname:        envFirstNonEmpty("FDBASE_NETMESH_HOSTNAME", "FDBOX_NETMESH_HOSTNAME"),
		NetMeshAuthKey:         envFirstNonEmpty("FDBASE_NETMESH_AUTH_KEY", "FDBOX_NETMESH_AUTH_KEY"),
		NetMeshAdvertisePort:   envIntOrDefaultFirst(0, 0, "FDBASE_NETMESH_ADVERTISE_PORT", "FDBOX_NETMESH_ADVERTISE_PORT"),
	}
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

// EnsureDataDirs prepares the persistent and runtime directory hierarchy under DataDir
// used by Spaces, Git mirrors, Asset cache, Refinery, Meetings, Sessions, Skills, Apps, and Backups.
func (c Config) EnsureDataDirs() error {
	if err := os.MkdirAll(c.DataDir, 0o755); err != nil {
		return err
	}
	for _, sub := range StandardDataDirs {
		perm := os.FileMode(0o755)
		if sub == "runtime/tokens" {
			perm = 0o750
		}
		if err := os.MkdirAll(filepath.Join(c.DataDir, sub), perm); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(c.EffectiveAppsDir(), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(c.EffectiveBackupsDir(), 0o700); err != nil {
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
	raw := strings.ToLower(envFirstNonEmpty(keys...))
	if raw == "" {
		return fallback
	}
	switch raw {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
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
