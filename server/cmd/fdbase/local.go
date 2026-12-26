package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
)

const (
	localComposeFilename     = "docker-compose.personal.yml"
	localEnvFilename         = ".env"
	localSeedPluginsDirname  = "seed-plugins"
	defaultLocalBindIP       = "127.0.0.1"
	defaultLocalPort         = 8080
	defaultLocalWaitTimeout  = 90 * time.Second
	defaultLocalPollInterval = 1 * time.Second
	localEnvSecretBytes      = 32
)

// personalComposeYAML is embedded verbatim so `fdbase local up` can bootstrap a standalone
// personal deployment anywhere without needing a git checkout.
// Parity with deploy/compose/docker-compose.personal.yml is enforced by TestEmbeddedPersonalComposeParity.
const personalComposeYAML = `# FDBase Personal & Lightweight Docker Compose Deployment (Mac / Windows / NAS / 2C4G)
# ==============================================================================
# Minimal personal footprint with zero RustFS overhead + Dual-Supervisor isolation:
#   - postgres:17               Standard PostgreSQL 17 (swap FDBASE_POSTGRES_IMAGE=pgvector/pgvector:pg17 if using RAG)
#   - fdbase                    Control plane (UID 10001, FDBASE_STORAGE_BACKEND=local, /api/v1/readyz probe)
#   - fdbase-agent-supervisor   Isolated UID 10002 agent runtime on internal-only ` + "`" + `fdbase-agent` + "`" + ` network (zero PG access)
#   - fdbase-plugin-supervisor  Dedicated UID 10002 Tier-2 ` + "`" + `.fdbpkg` + "`" + ` plugin supervisor on ` + "`" + `fdbase-sandbox-net` + "`" + ` (isolated UDS volume)
#
# Quick start via CLI (auto-generates 0600 .env with strong random secrets):
#   fdbase local up
#   fdbase local up --workspace
#   fdbase local status
#   fdbase local down
#
# Or manually with Docker / OrbStack / Podman:
#   POSTGRES_PASSWORD="$(openssl rand -hex 32)" docker compose -f deploy/compose/docker-compose.personal.yml up -d
#
# Security & Dual-UID Hardening (ARCHITECTURE.md §1.1 & §7):
#   - Control plane runs as non-root ` + "`" + `fdbased` + "`" + ` (UID/GID 10001), sole owner of ` + "`" + `/data/.master.key` + "`" + ` (0600).
#   - Agent & plugin supervisors drop privileges to ` + "`" + `fdbase-agent` + "`" + ` (UID/GID 10002), ` + "`" + `read_only: true` + "`" + `,
#     ` + "`" + `cap_drop: [ALL]` + "`" + `, ` + "`" + `no-new-privileges:true` + "`" + `, using separate UDS socket volumes to prevent cross-hijacking.
#   - Fails closed when POSTGRES_PASSWORD is unset; binds to 127.0.0.1 by default (set FDBASE_BIND_IP=0.0.0.0 for LAN/NAS).
# ==============================================================================

name: fdbase-personal

services:
  postgres:
    image: ${FDBASE_POSTGRES_IMAGE:-postgres:17}
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-fdbase}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?POSTGRES_PASSWORD must be set}
      POSTGRES_DB: ${POSTGRES_DB:-fdbase}
      PGDATA: /var/lib/postgresql/data/pgdata
    command:
      - postgres
      - -c
      - shared_buffers=${PG_SHARED_BUFFERS:-128MB}
      - -c
      - max_connections=${PG_MAX_CONNECTIONS:-100}
      - -c
      - work_mem=${PG_WORK_MEM:-4MB}
    volumes:
      - fdbase_personal_pgdata:/var/lib/postgresql/data
    networks:
      - fdbase-internal
      - fdbase-sandbox-net
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER:-fdbase} -d ${POSTGRES_DB:-fdbase}"]
      interval: 5s
      timeout: 5s
      retries: 12
      start_period: 10s
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

  fdbase:
    image: ${FDBASE_IMAGE:-ghcr.io/fdbase/fdbase:${FDBASE_VERSION:-0.10.0}}
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    group_add:
      - "10002"
    init: true
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      FDBASE_PORT: "8080"
      FDBASE_DATA_DIR: /data
      FDBASE_WEB_DIST_DIR: /app/web/dist
      FDBASE_PI_BIN: pi
      FDBASE_PROFILE: ${FDBASE_PROFILE:-fde}
      FDBASE_PATCH_FILE: ${FDBASE_PATCH_FILE:-}
      FDBASE_PUBLIC_URL: ${FDBASE_PUBLIC_URL:-http://127.0.0.1:8080}
      FDBASE_TRUSTED_PROXIES: ${FDBASE_TRUSTED_PROXIES:-}
      FDBASE_ALLOWED_UI_ENTRY_ORIGINS: ${FDBASE_ALLOWED_UI_ENTRY_ORIGINS:-}
      FDBASE_GATEWAY_URL: http://fdbase:8080
      FDBASE_DATABASE_URL: ${FDBASE_DATABASE_URL:-postgres://${POSTGRES_USER:-fdbase}:${POSTGRES_PASSWORD:?POSTGRES_PASSWORD must be set}@postgres:5432/${POSTGRES_DB:-fdbase}?sslmode=disable}
      FDBASE_DATABASE_DIRECT_URL: ${FDBASE_DATABASE_DIRECT_URL:-postgres://${POSTGRES_USER:-fdbase}:${POSTGRES_PASSWORD:?POSTGRES_PASSWORD must be set}@postgres:5432/${POSTGRES_DB:-fdbase}?sslmode=disable}
      # Personal lightweight profile defaults to local POSIX storage (omits RustFS to save RAM on 2C4G/Mac/NAS).
      # Switch to ` + "`" + `s3` + "`" + ` and configure FDBASE_S3_* anytime when scaling out.
      FDBASE_STORAGE_BACKEND: ${FDBASE_STORAGE_BACKEND:-local}
      FDBASE_S3_ENDPOINT: ${FDBASE_S3_ENDPOINT:-}
      FDBASE_MASTER_KEY: ${FDBASE_MASTER_KEY:-}
      FDBASE_MASTER_KEY_PREV: ${FDBASE_MASTER_KEY_PREV:-}
      FDBASE_HOST_MEMORY_LIMIT_MB: ${FDBASE_HOST_MEMORY_LIMIT_MB:-0}
      FDBASE_AGENT_UID: ${FDBASE_AGENT_UID:-10002}
      FDBASE_AGENT_GID: ${FDBASE_AGENT_GID:-10002}
      FDBASE_AGENT_SUPERVISOR_SOCKET: /run/fdbase-agent/agent-supervisor.sock
      FDBASE_PLUGIN_SUPERVISOR_SOCKET: /run/fdbase-plugin/plugin-supervisor.sock
      FDBASE_WIRE_SOCKET_PATH: /run/fdbase-plugin/wire.sock
      FDBASE_NETSEC_PROXY_ADDR: ${FDBASE_NETSEC_PROXY_ADDR:-0.0.0.0:8081}
      FDBASE_NETSEC_PROXY_URL: ${FDBASE_NETSEC_PROXY_URL:-http://fdbase:8081}
      FDBASE_REQUIRE_DUAL_UID: ${FDBASE_REQUIRE_DUAL_UID:-true}
      FDBASE_SIDECAR_BOOTSTRAP_SECRET: ${FDBASE_SIDECAR_BOOTSTRAP_SECRET:-}
      FDBASE_SEED_PLUGINS_DIR: ${FDBASE_SEED_PLUGINS_DIR:-/opt/fdbase/seed-plugins}
      FDBASE_GATEWAY_ALLOW_PRIVATE_LAN: ${FDBASE_GATEWAY_ALLOW_PRIVATE_LAN:-false}
      FDBASE_REFINERY_URL: ${FDBASE_REFINERY_URL:-}
      FDBASE_REFINERY_ENGINE: ${FDBASE_REFINERY_ENGINE:-auto}
      FDBASE_REFINERY_API_KEY: ${FDBASE_REFINERY_API_KEY:-}
      FDBASE_DEPLOY_MODE: ${FDBASE_DEPLOY_MODE:-docker}
      FDBASE_OFFLINE_MODE: ${FDBASE_OFFLINE_MODE:-false}
      FDBASE_UPDATE_CHECK_ENABLED: ${FDBASE_UPDATE_CHECK_ENABLED:-true}
      FDBASE_UPDATE_CHANNEL: ${FDBASE_UPDATE_CHANNEL:-stable}
      OPENAI_API_KEY: ${OPENAI_API_KEY:-}
      ANTHROPIC_API_KEY: ${ANTHROPIC_API_KEY:-}
      MINIMAX_API_KEY: ${MINIMAX_API_KEY:-}
    volumes:
      - fdbase_personal_data:/data
      - fdbase_personal_plugins_runtime:/data/runtime/plugins
      - fdbase_personal_agent_sock:/run/fdbase-agent
      - fdbase_personal_plugin_sock:/run/fdbase-plugin
      - ./seed-plugins:/opt/fdbase/seed-plugins:ro
    ports:
      - "${FDBASE_BIND_IP:-127.0.0.1}:${FDBASE_PORT:-8080}:8080"
    healthcheck:
      test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:8080/api/v1/healthz >/dev/null && curl -fsS http://127.0.0.1:8080/api/v1/readyz >/dev/null || exit 1"]
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 20s
    networks:
      - fdbase-internal
      - fdbase-edge
      - fdbase-agent
      - fdbase-sandbox-net
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

  fdbase-agent-supervisor:
    image: ${FDBASE_IMAGE:-ghcr.io/fdbase/fdbase:${FDBASE_VERSION:-0.10.0}}
    user: "10002:10002"
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    read_only: true
    pids_limit: 256
    tmpfs:
      - /tmp:size=256M,noexec,nosuid,nodev
    init: true
    # Isolated on ` + "`" + `fdbase-agent` + "`" + ` (internal: true): only reaches control-plane gateway fdbase:8080,
    # never joins ` + "`" + `fdbase-internal` + "`" + ` (no direct PG17 access) and cannot read ` + "`" + `/data/.master.key` + "`" + ` (0600 UID 10001).
    depends_on:
      fdbase:
        condition: service_healthy
    command:
      - /usr/local/bin/fdbased
      - --agent-supervisor
      - --supervisor-socket
      - /run/fdbase-agent/agent-supervisor.sock
    environment:
      FDBASE_DATA_DIR: /data
      FDBASE_PI_BIN: pi
      FDBASE_GATEWAY_URL: http://fdbase:8080
      FDBASE_AGENT_UID: ${FDBASE_AGENT_UID:-10002}
      FDBASE_AGENT_GID: ${FDBASE_AGENT_GID:-10002}
      FDBASE_AGENT_SUPERVISOR_SOCKET: /run/fdbase-agent/agent-supervisor.sock
    volumes:
      - fdbase_personal_data:/data
      - fdbase_personal_agent_sock:/run/fdbase-agent
    networks:
      - fdbase-agent
    healthcheck:
      test: ["CMD-SHELL", "test -S /run/fdbase-agent/agent-supervisor.sock"]
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 10s
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

  # ----------------------------------------------------------------------------
  # Dedicated UID 10002 Tier-2 External ` + "`" + `.fdbpkg` + "`" + ` Plugin Supervisor
  # Joins ` + "`" + `fdbase-sandbox-net` + "`" + ` (internal: true) so outbound internet egress is
  # forced through the HTTP CONNECT netsec proxy on fdbase:8081 while using isolated
  # ` + "`" + `/run/fdbase-plugin` + "`" + ` and ` + "`" + `/data/runtime/plugins` + "`" + ` volumes (zero UDS overlap).
  # ----------------------------------------------------------------------------
  fdbase-plugin-supervisor:
    image: ${FDBASE_IMAGE:-ghcr.io/fdbase/fdbase:${FDBASE_VERSION:-0.10.0}}
    user: "10002:10002"
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    read_only: true
    pids_limit: 1024
    tmpfs:
      - /tmp:size=256M,noexec,nosuid,nodev
    init: true
    depends_on:
      fdbase:
        condition: service_healthy
    command:
      - /usr/local/bin/fdbased
      - --agent-supervisor
      - --supervisor-socket
      - /run/fdbase-plugin/plugin-supervisor.sock
    environment:
      FDBASE_DATA_DIR: /data
      FDBASE_GATEWAY_URL: http://fdbase:8080
      FDBASE_AGENT_UID: ${FDBASE_AGENT_UID:-10002}
      FDBASE_AGENT_GID: ${FDBASE_AGENT_GID:-10002}
      FDBASE_PLUGIN_SUPERVISOR_SOCKET: /run/fdbase-plugin/plugin-supervisor.sock
    volumes:
      - fdbase_personal_plugins_runtime:/data/runtime/plugins
      - fdbase_personal_plugin_sock:/run/fdbase-plugin
    networks:
      - fdbase-sandbox-net
    healthcheck:
      test: ["CMD-SHELL", "test -S /run/fdbase-plugin/plugin-supervisor.sock"]
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 10s
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

  # ----------------------------------------------------------------------------
  # Optional Profile: --profile workspace (` + "`" + `fdbase local up --workspace` + "`" + `)
  # Official 4-sidecar Workspace Suite (locked in deploy/workspace-suite.lock.json).
  # ----------------------------------------------------------------------------
  workspace-calendar:
    image: ${WORKSPACE_CALENDAR_IMAGE:-ghcr.io/fdbase/workspace-calendar:0.9.0}
    profiles: ["workspace"]
    user: "10002:10002"
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    read_only: true
    pids_limit: 256
    tmpfs:
      - /tmp:noexec,nosuid,nodev,size=16m
    depends_on:
      fdbase:
        condition: service_healthy
    environment:
      FDBASE_PLUGIN_SLUG: workspace-calendar
      FDBASE_GATEWAY_URL: http://fdbase:8080
      FDBASE_WIRE_TRANSPORT: ${FDBASE_WIRE_TRANSPORT:-reverse_ws}
      FDBASE_WIRE_ENDPOINT: ${FDBASE_WIRE_ENDPOINT:-ws://fdbase:8080/api/v1/ext/wire/ws}
      FDBASE_SIDECAR_BOOTSTRAP_SECRET: ${FDBASE_SIDECAR_BOOTSTRAP_SECRET:-}
      FDBASE_PLUGIN_TOKEN: ${WORKSPACE_CALENDAR_PLUGIN_TOKEN:-}
      FDBASE_APP_SCHEMA_DSN: ${WORKSPACE_CALENDAR_APP_SCHEMA_DSN:-}
      FDBASE_PLUGIN_DATABASE_URL: ${WORKSPACE_CALENDAR_APP_SCHEMA_DSN:-}
      WORKSPACE_HEALTH_ADDR: ":18101"
    healthcheck:
      test: ["CMD", "/usr/local/bin/fdbase-plugin", "-healthcheck-url", "http://127.0.0.1:18101/healthz"]
      interval: 15s
      timeout: 5s
      retries: 3
      start_period: 10s
    networks:
      - fdbase-internal

  workspace-meetings:
    image: ${WORKSPACE_MEETINGS_IMAGE:-ghcr.io/fdbase/workspace-meetings:0.9.0}
    profiles: ["workspace"]
    user: "10002:10002"
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    read_only: true
    pids_limit: 256
    tmpfs:
      - /tmp:noexec,nosuid,nodev,size=16m
    depends_on:
      fdbase:
        condition: service_healthy
    environment:
      FDBASE_PLUGIN_SLUG: workspace-meetings
      FDBASE_GATEWAY_URL: http://fdbase:8080
      FDBASE_WIRE_TRANSPORT: ${FDBASE_WIRE_TRANSPORT:-reverse_ws}
      FDBASE_WIRE_ENDPOINT: ${FDBASE_WIRE_ENDPOINT:-ws://fdbase:8080/api/v1/ext/wire/ws}
      FDBASE_SIDECAR_BOOTSTRAP_SECRET: ${FDBASE_SIDECAR_BOOTSTRAP_SECRET:-}
      FDBASE_PLUGIN_TOKEN: ${WORKSPACE_MEETINGS_PLUGIN_TOKEN:-}
      FDBASE_APP_SCHEMA_DSN: ${WORKSPACE_MEETINGS_APP_SCHEMA_DSN:-}
      FDBASE_PLUGIN_DATABASE_URL: ${WORKSPACE_MEETINGS_APP_SCHEMA_DSN:-}
      MEETINGS_VFS_BASE_URL: ${MEETINGS_VFS_BASE_URL:-http://fdbase:8080}
      MEETINGS_TICKET_SECRET: ${MEETINGS_TICKET_SECRET:-}
      WORKSPACE_HEALTH_ADDR: ":18102"
    healthcheck:
      test: ["CMD", "/usr/local/bin/fdbase-plugin", "-healthcheck-url", "http://127.0.0.1:18102/healthz"]
      interval: 15s
      timeout: 5s
      retries: 3
      start_period: 10s
    networks:
      - fdbase-internal

  workspace-projects:
    image: ${WORKSPACE_PROJECTS_IMAGE:-ghcr.io/fdbase/workspace-projects:0.9.0}
    profiles: ["workspace"]
    user: "10002:10002"
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    read_only: true
    pids_limit: 256
    tmpfs:
      - /tmp:noexec,nosuid,nodev,size=16m
    depends_on:
      fdbase:
        condition: service_healthy
    environment:
      FDBASE_PLUGIN_SLUG: workspace-projects
      FDBASE_GATEWAY_URL: http://fdbase:8080
      FDBASE_WIRE_TRANSPORT: ${FDBASE_WIRE_TRANSPORT:-reverse_ws}
      FDBASE_WIRE_ENDPOINT: ${FDBASE_WIRE_ENDPOINT:-ws://fdbase:8080/api/v1/ext/wire/ws}
      FDBASE_SIDECAR_BOOTSTRAP_SECRET: ${FDBASE_SIDECAR_BOOTSTRAP_SECRET:-}
      FDBASE_PLUGIN_TOKEN: ${WORKSPACE_PROJECTS_PLUGIN_TOKEN:-}
      FDBASE_APP_SCHEMA_DSN: ${WORKSPACE_PROJECTS_APP_SCHEMA_DSN:-}
      FDBASE_PLUGIN_DATABASE_URL: ${WORKSPACE_PROJECTS_APP_SCHEMA_DSN:-}
      WORKSPACE_HEALTH_ADDR: ":18103"
    healthcheck:
      test: ["CMD", "/usr/local/bin/fdbase-plugin", "-healthcheck-url", "http://127.0.0.1:18103/healthz"]
      interval: 15s
      timeout: 5s
      retries: 3
      start_period: 10s
    networks:
      - fdbase-internal

  workspace-hub-chat:
    image: ${WORKSPACE_HUB_CHAT_IMAGE:-ghcr.io/fdbase/workspace-hub-chat:0.9.0}
    profiles: ["workspace"]
    user: "10002:10002"
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    read_only: true
    pids_limit: 256
    tmpfs:
      - /tmp:noexec,nosuid,nodev,size=16m
    depends_on:
      fdbase:
        condition: service_healthy
    environment:
      FDBASE_PLUGIN_SLUG: workspace-hub-chat
      FDBASE_GATEWAY_URL: http://fdbase:8080
      FDBASE_WIRE_TRANSPORT: ${FDBASE_WIRE_TRANSPORT:-reverse_ws}
      FDBASE_WIRE_ENDPOINT: ${FDBASE_WIRE_ENDPOINT:-ws://fdbase:8080/api/v1/ext/wire/ws}
      FDBASE_SIDECAR_BOOTSTRAP_SECRET: ${FDBASE_SIDECAR_BOOTSTRAP_SECRET:-}
      FDBASE_PLUGIN_TOKEN: ${WORKSPACE_HUB_CHAT_PLUGIN_TOKEN:-}
      FDBASE_APP_SCHEMA_DSN: ${WORKSPACE_HUB_CHAT_APP_SCHEMA_DSN:-}
      FDBASE_PLUGIN_DATABASE_URL: ${WORKSPACE_HUB_CHAT_APP_SCHEMA_DSN:-}
      FDBASE_HOST_API_URL: ${FDBASE_HOST_API_URL:-http://fdbase:8080}
      WORKSPACE_HEALTH_ADDR: ":18104"
    healthcheck:
      test: ["CMD", "/usr/local/bin/fdbase-plugin", "-healthcheck-url", "http://127.0.0.1:18104/healthz"]
      interval: 15s
      timeout: 5s
      retries: 3
      start_period: 10s
    networks:
      - fdbase-internal

networks:
  fdbase-internal:
    driver: bridge
    internal: true
  fdbase-edge:
    driver: bridge
  fdbase-agent:
    driver: bridge
    internal: true
  fdbase-sandbox-net:
    driver: bridge
    internal: true

volumes:
  fdbase_personal_pgdata:
  fdbase_personal_data:
  fdbase_personal_plugins_runtime:
  fdbase_personal_agent_sock:
  fdbase_personal_plugin_sock:
`

type localRuntimeInfo struct {
	Name       string   `json:"runtime"`     // orbstack | docker | podman | docker-compose | podman-compose
	ComposeCmd []string `json:"compose_cmd"` // e.g. ["docker", "compose"]
}

type localEnvConfig struct {
	BindIP    string
	Port      int
	PublicURL string
	Version   string
}

type localBootstrapResult struct {
	Dir               string
	EnvPath           string
	ComposePath       string
	SeedPluginsDir    string
	SeedPluginsStaged int
	EnvCreated        bool
	ComposeCreated    bool
	Config            localEnvConfig
}

type localContainerStatus struct {
	Name    string `json:"name"`
	Service string `json:"service"`
	State   string `json:"state"`
	Health  string `json:"health,omitempty"`
	Status  string `json:"status,omitempty"`
}

type localStatusReport struct {
	Status      string                 `json:"status"` // running | starting | degraded | stopped | not_initialized
	Runtime     string                 `json:"runtime"`
	Dir         string                 `json:"dir"`
	URL         string                 `json:"url"`
	ReadyzURL   string                 `json:"readyz_url"`
	Ready       bool                   `json:"ready"`
	ReadyStatus int                    `json:"ready_http_status,omitempty"`
	ReadyDetail string                 `json:"ready_detail,omitempty"`
	Containers  []localContainerStatus `json:"containers"`
}

// Injectable seams for deterministic unit tests (zero live Docker required in tests).
var (
	localLookPath = exec.LookPath
	localExecCmd  = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, name, args...)
		return cmd.CombinedOutput()
	}
	localPollInterval = defaultLocalPollInterval
)

func cmdLocal(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		writeErrJSON(env.stderr, "usage: fdbase local <up|down|status> [flags]")
		return ExitBadArgs
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	subArgs := args[1:]
	switch sub {
	case "up":
		return cmdLocalUp(ctx, env, opts, subArgs)
	case "down":
		return cmdLocalDown(ctx, env, opts, subArgs)
	case "status":
		return cmdLocalStatus(ctx, env, opts, subArgs)
	case "help", "-h", "--help":
		fmt.Fprintln(env.stdout, `fdbase local - One-command personal local FDBase deployment (zero RustFS)

Usage:
  fdbase local up [--dir <path>] [--port 8080] [--bind 127.0.0.1] [--workspace] [--seed-plugins-dir <path>] [--wait 90s] [--no-wait]
  fdbase local status [--dir <path>] [--port 8080] [--json|--table]
  fdbase local down [--dir <path>]`)
		return ExitOK
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown local subcommand: %s (expected up, down, or status)", sub))
		return ExitBadArgs
	}
}

func resolveLocalStackDir(flagDir string, getenv func(string) string) (string, error) {
	if d := strings.TrimSpace(flagDir); d != "" {
		return filepath.Clean(d), nil
	}
	if getenv != nil {
		if d := strings.TrimSpace(getenv("FDBASE_LOCAL_DIR")); d != "" {
			return filepath.Clean(d), nil
		}
	}
	home := resolveHomeDir(getenv)
	if home == "" && getenv == nil {
		if h, err := os.UserHomeDir(); err == nil {
			home = strings.TrimSpace(h)
		}
	}
	if home == "" {
		return "", errors.New("cannot resolve home directory; specify --dir explicitly")
	}
	return filepath.Join(home, ".fdbase", "local"), nil
}

func normalizeLocalVersion(raw string) string {
	v := strings.TrimSpace(strings.TrimPrefix(raw, "v"))
	if idx := strings.Index(v, "-dev"); idx > 0 {
		v = v[:idx]
	}
	if v == "" {
		return "0.10.0"
	}
	return v
}

func generateRandomHexSecret(numBytes int) (string, error) {
	if numBytes <= 0 {
		return "", errors.New("secret length must be positive")
	}
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate random secret: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

func writeFileAtomic(path string, content []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if existing, err := os.Lstat(path); err == nil {
		if existing.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing to write symlink %s", path)
		}
		if !existing.Mode().IsRegular() {
			return fmt.Errorf("refusing to write non-regular file %s", path)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	tmp, err := os.CreateTemp(dir, ".fdbase-local-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(perm); err != nil {
			_ = tmp.Close()
			return err
		}
	}
	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// readLocalEnvPublicConfig parses ONLY non-secret endpoint settings from .env.
// Secrets such as POSTGRES_PASSWORD and FDBASE_MASTER_KEY are intentionally ignored and never stored in memory.
func readLocalEnvPublicConfig(envPath string) (localEnvConfig, error) {
	cfg := localEnvConfig{
		BindIP:    defaultLocalBindIP,
		Port:      defaultLocalPort,
		PublicURL: fmt.Sprintf("http://%s:%d", defaultLocalBindIP, defaultLocalPort),
		Version:   normalizeLocalVersion(config.Version),
	}
	info, err := os.Lstat(envPath)
	if err != nil {
		return cfg, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return cfg, fmt.Errorf("local env file %s must be a regular non-symlink file", envPath)
	}
	raw, err := readBoundedRegularFile(envPath, info, 256*1024)
	if err != nil {
		return cfg, err
	}
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:eq])
		val := strings.Trim(strings.TrimSpace(line[eq+1:]), `"'`)
		switch key {
		case "FDBASE_BIND_IP":
			if val != "" {
				cfg.BindIP = val
			}
		case "FDBASE_PORT":
			if p, convErr := strconv.Atoi(val); convErr == nil && p > 0 && p <= 65535 {
				cfg.Port = p
			}
		case "FDBASE_PUBLIC_URL":
			if val != "" {
				cfg.PublicURL = strings.TrimRight(val, "/")
			}
		case "FDBASE_VERSION":
			if val != "" {
				cfg.Version = val
			}
		}
	}
	if cfg.PublicURL == "" {
		cfg.PublicURL = fmt.Sprintf("http://%s:%d", defaultLocalBindIP, cfg.Port)
	}
	return cfg, nil
}

func formatLocalEnvContent(cfg localEnvConfig, pgPassword, masterKey, bootstrapSecret string) string {
	bindIP := strings.TrimSpace(cfg.BindIP)
	if bindIP == "" {
		bindIP = defaultLocalBindIP
	}
	port := cfg.Port
	if port <= 0 || port > 65535 {
		port = defaultLocalPort
	}
	pubURL := strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
	if pubURL == "" {
		host := bindIP
		if host == "0.0.0.0" || host == "::" {
			host = "127.0.0.1"
		}
		pubURL = fmt.Sprintf("http://%s:%d", host, port)
	}
	ver := normalizeLocalVersion(cfg.Version)
	return fmt.Sprintf(`# FDBase Personal Local Deployment Configuration (mode 0600 — keep private)
FDBASE_VERSION=%s
FDBASE_BIND_IP=%s
FDBASE_PORT=%d
FDBASE_PUBLIC_URL=%s
FDBASE_STORAGE_BACKEND=local
FDBASE_REQUIRE_DUAL_UID=true
POSTGRES_USER=fdbase
POSTGRES_DB=fdbase
POSTGRES_PASSWORD=%s
FDBASE_MASTER_KEY=%s
FDBASE_SIDECAR_BOOTSTRAP_SECRET=%s
`, ver, bindIP, port, pubURL, pgPassword, masterKey, bootstrapSecret)
}

func stageSeedPluginsDir(seedDir, srcDir string) (int, error) {
	if err := os.MkdirAll(seedDir, 0o755); err != nil {
		return 0, fmt.Errorf("create seed-plugins directory %s: %w", seedDir, err)
	}
	seedInfo, err := os.Lstat(seedDir)
	if err != nil {
		return 0, fmt.Errorf("stat seed-plugins directory %s: %w", seedDir, err)
	}
	if seedInfo.Mode()&os.ModeSymlink != 0 || !seedInfo.IsDir() {
		return 0, fmt.Errorf("seed-plugins path %s must be a real directory (not a symlink)", seedDir)
	}
	src := strings.TrimSpace(srcDir)
	if src == "" {
		return 0, nil
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return 0, fmt.Errorf("read --seed-plugins-dir %s: %w", src, err)
	}
	staged := 0
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if !strings.HasSuffix(name, ".fdbpkg") && name != "workspace-suite.lock.json" {
			continue
		}
		srcPath := filepath.Join(src, name)
		srcInfo, lErr := os.Lstat(srcPath)
		if lErr != nil {
			return staged, lErr
		}
		if srcInfo.Mode()&os.ModeSymlink != 0 || !srcInfo.Mode().IsRegular() {
			return staged, fmt.Errorf("refusing non-regular seed file %s", srcPath)
		}
		raw, rErr := os.ReadFile(srcPath)
		if rErr != nil {
			return staged, rErr
		}
		if err := writeFileAtomic(filepath.Join(seedDir, name), raw, 0o644); err != nil {
			return staged, err
		}
		if strings.HasSuffix(name, ".fdbpkg") {
			staged++
		}
	}
	return staged, nil
}

func ensureLocalStackFiles(dir string, req localEnvConfig, refreshCompose bool, seedPluginsSrc ...string) (localBootstrapResult, error) {
	res := localBootstrapResult{
		Dir:            dir,
		EnvPath:        filepath.Join(dir, localEnvFilename),
		ComposePath:    filepath.Join(dir, localComposeFilename),
		SeedPluginsDir: filepath.Join(dir, localSeedPluginsDirname),
	}

	if err := os.MkdirAll(dir, 0o700); err != nil {
		return res, fmt.Errorf("create local stack directory %s: %w", dir, err)
	}
	dirInfo, err := os.Lstat(dir)
	if err != nil {
		return res, fmt.Errorf("stat local stack directory %s: %w", dir, err)
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
		return res, fmt.Errorf("local stack directory %s must be a real directory (not a symlink)", dir)
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(dir, 0o700); err != nil {
			return res, fmt.Errorf("chmod %s: %w", dir, err)
		}
	}

	// 1. Idempotently create .env (0600) with cryptographically random secrets; never overwrite an existing .env.
	if info, statErr := os.Lstat(res.EnvPath); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return res, fmt.Errorf("local env file %s must not be a symlink", res.EnvPath)
		}
		if !info.Mode().IsRegular() {
			return res, fmt.Errorf("local env file %s must be a regular file", res.EnvPath)
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
			if chErr := os.Chmod(res.EnvPath, 0o600); chErr != nil {
				return res, fmt.Errorf("tighten mode on %s: %w", res.EnvPath, chErr)
			}
		}
		existingCfg, readErr := readLocalEnvPublicConfig(res.EnvPath)
		if readErr != nil {
			return res, readErr
		}
		res.Config = existingCfg
		res.EnvCreated = false
	} else if errors.Is(statErr, os.ErrNotExist) {
		pgPass, err := generateRandomHexSecret(localEnvSecretBytes)
		if err != nil {
			return res, err
		}
		masterKey, err := generateRandomHexSecret(localEnvSecretBytes)
		if err != nil {
			return res, err
		}
		bootstrapSecret, err := generateRandomHexSecret(localEnvSecretBytes)
		if err != nil {
			return res, err
		}
		if req.BindIP == "" {
			req.BindIP = defaultLocalBindIP
		}
		if req.Port <= 0 || req.Port > 65535 {
			req.Port = defaultLocalPort
		}
		if req.Version == "" {
			req.Version = normalizeLocalVersion(config.Version)
		}
		if req.PublicURL == "" {
			host := req.BindIP
			if host == "0.0.0.0" || host == "::" {
				host = "127.0.0.1"
			}
			req.PublicURL = fmt.Sprintf("http://%s:%d", host, req.Port)
		}
		content := formatLocalEnvContent(req, pgPass, masterKey, bootstrapSecret)
		if err := writeFileAtomic(res.EnvPath, []byte(content), 0o600); err != nil {
			return res, fmt.Errorf("write %s: %w", res.EnvPath, err)
		}
		res.Config = req
		res.EnvCreated = true
	} else {
		return res, fmt.Errorf("stat %s: %w", res.EnvPath, statErr)
	}

	// 2. Write embedded docker-compose.personal.yml if absent or explicitly refreshed.
	if info, statErr := os.Lstat(res.ComposePath); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return res, fmt.Errorf("compose file %s must be a regular non-symlink file", res.ComposePath)
		}
		if refreshCompose {
			if err := writeFileAtomic(res.ComposePath, []byte(personalComposeYAML), 0o644); err != nil {
				return res, fmt.Errorf("refresh %s: %w", res.ComposePath, err)
			}
			res.ComposeCreated = true
		}
	} else if errors.Is(statErr, os.ErrNotExist) {
		if err := writeFileAtomic(res.ComposePath, []byte(personalComposeYAML), 0o644); err != nil {
			return res, fmt.Errorf("write %s: %w", res.ComposePath, err)
		}
		res.ComposeCreated = true
	} else {
		return res, fmt.Errorf("stat %s: %w", res.ComposePath, statErr)
	}

	// 3. Ensure <dir>/seed-plugins exists (for ./seed-plugins:/opt/fdbase/seed-plugins:ro mount)
	// and optionally stage pre-downloaded workspace-*.fdbpkg bundles.
	srcSeed := ""
	if len(seedPluginsSrc) > 0 {
		srcSeed = seedPluginsSrc[0]
	}
	stagedCount, seedErr := stageSeedPluginsDir(res.SeedPluginsDir, srcSeed)
	if seedErr != nil {
		return res, seedErr
	}
	res.SeedPluginsStaged = stagedCount

	return res, nil
}

func detectLocalRuntime(ctx context.Context) (localRuntimeInfo, error) {
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	// 1. Docker / OrbStack (`docker compose version`)
	if _, err := localLookPath("docker"); err == nil {
		if _, verErr := localExecCmd(probeCtx, "docker", "compose", "version"); verErr == nil {
			name := "docker"
			if _, orbErr := localLookPath("orbctl"); orbErr == nil {
				name = "orbstack"
			} else if ctxOut, ctxErr := localExecCmd(probeCtx, "docker", "context", "show"); ctxErr == nil {
				if strings.Contains(strings.ToLower(string(ctxOut)), "orbstack") {
					name = "orbstack"
				}
			}
			return localRuntimeInfo{Name: name, ComposeCmd: []string{"docker", "compose"}}, nil
		}
	}

	// 2. Podman (`podman compose version`)
	if _, err := localLookPath("podman"); err == nil {
		if _, verErr := localExecCmd(probeCtx, "podman", "compose", "version"); verErr == nil {
			return localRuntimeInfo{Name: "podman", ComposeCmd: []string{"podman", "compose"}}, nil
		}
	}

	// 3. Legacy standalone `docker-compose`
	if _, err := localLookPath("docker-compose"); err == nil {
		if _, verErr := localExecCmd(probeCtx, "docker-compose", "version"); verErr == nil {
			return localRuntimeInfo{Name: "docker-compose", ComposeCmd: []string{"docker-compose"}}, nil
		}
	}

	// 4. Standalone `podman-compose`
	if _, err := localLookPath("podman-compose"); err == nil {
		if _, verErr := localExecCmd(probeCtx, "podman-compose", "version"); verErr == nil {
			return localRuntimeInfo{Name: "podman-compose", ComposeCmd: []string{"podman-compose"}}, nil
		}
	}

	return localRuntimeInfo{}, errors.New("no supported container runtime found (install OrbStack, Docker Desktop, or Podman with compose support)")
}

func buildComposeArgs(rt localRuntimeInfo, dir, envPath, composePath string, tail ...string) (string, []string) {
	args := make([]string, 0, len(rt.ComposeCmd)+6+len(tail))
	args = append(args, rt.ComposeCmd[1:]...)
	args = append(args,
		"--project-directory", dir,
		"--env-file", envPath,
		"-f", composePath,
	)
	args = append(args, tail...)
	return rt.ComposeCmd[0], args
}

func probeLocalReadyz(ctx context.Context, client *http.Client, readyzURL string) (ready bool, httpStatus int, detail string) {
	if client == nil {
		client = &http.Client{Timeout: 3 * time.Second}
	}
	reqCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, readyzURL, nil)
	if err != nil {
		return false, 0, err.Error()
	}
	resp, err := client.Do(req)
	if err != nil {
		return false, 0, err.Error()
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		return true, resp.StatusCode, "ready"
	}
	return false, resp.StatusCode, fmt.Sprintf("HTTP %d", resp.StatusCode)
}

func waitForLocalReadyz(ctx context.Context, client *http.Client, readyzURL string, timeout time.Duration) (bool, int, string) {
	if timeout <= 0 {
		timeout = defaultLocalWaitTimeout
	}
	deadline := time.Now().Add(timeout)
	interval := localPollInterval
	if interval <= 0 {
		interval = defaultLocalPollInterval
	}

	var lastStatus int
	var lastDetail string
	for {
		ready, status, detail := probeLocalReadyz(ctx, client, readyzURL)
		if ready {
			return true, status, detail
		}
		lastStatus = status
		lastDetail = detail
		if time.Now().After(deadline) {
			return false, lastStatus, lastDetail
		}
		select {
		case <-ctx.Done():
			return false, lastStatus, ctx.Err().Error()
		case <-time.After(interval):
		}
	}
}

func parseComposePSJSON(raw []byte) []localContainerStatus {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}

	type rawEntry struct {
		Name    string `json:"Name"`
		Service string `json:"Service"`
		State   string `json:"State"`
		Health  string `json:"Health"`
		Status  string `json:"Status"`
	}

	toStatus := func(e rawEntry) localContainerStatus {
		state := strings.ToLower(strings.TrimSpace(e.State))
		if state == "" && e.Status != "" {
			low := strings.ToLower(e.Status)
			switch {
			case strings.HasPrefix(low, "up"):
				state = "running"
			case strings.HasPrefix(low, "exited"):
				state = "exited"
			default:
				state = low
			}
		}
		return localContainerStatus{
			Name:    strings.TrimSpace(e.Name),
			Service: strings.TrimSpace(e.Service),
			State:   state,
			Health:  strings.ToLower(strings.TrimSpace(e.Health)),
			Status:  strings.TrimSpace(e.Status),
		}
	}

	// Case 1: JSON array (Docker Compose v2.0-v2.20 / Podman Compose)
	if trimmed[0] == '[' {
		var arr []rawEntry
		if err := json.Unmarshal(trimmed, &arr); err == nil {
			out := make([]localContainerStatus, 0, len(arr))
			for _, e := range arr {
				if e.Name == "" && e.Service == "" {
					continue
				}
				out = append(out, toStatus(e))
			}
			return out
		}
	}

	// Case 2: NDJSON (Docker Compose v2.21+, one JSON object per line)
	out := make([]localContainerStatus, 0, 4)
	scanner := bufio.NewScanner(bytes.NewReader(trimmed))
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var e rawEntry
		if err := json.Unmarshal(line, &e); err == nil && (e.Name != "" || e.Service != "") {
			out = append(out, toStatus(e))
		}
	}
	return out
}

func computeLocalOverallStatus(containers []localContainerStatus, ready bool) string {
	running := 0
	for _, c := range containers {
		if c.State == "running" {
			running++
		}
	}
	switch {
	case ready && running > 0:
		return "running"
	case ready && len(containers) == 0:
		return "running"
	case running > 0 && !ready:
		return "starting"
	case len(containers) == 0:
		return "stopped"
	default:
		return "degraded"
	}
}

func localProbeBaseURL(cfg localEnvConfig) string {
	host := strings.TrimSpace(cfg.BindIP)
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 || port > 65535 {
		port = defaultLocalPort
	}
	return fmt.Sprintf("http://%s:%d", host, port)
}

func cmdLocalUp(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("local up", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	dirFlag := fs.String("dir", "", "Local deployment directory (default: ~/.fdbase/local)")
	portFlag := fs.Int("port", defaultLocalPort, "Host HTTP port to bind FDBase")
	bindFlag := fs.String("bind", defaultLocalBindIP, "Host bind IP (default: 127.0.0.1)")
	waitDur := fs.Duration("wait", defaultLocalWaitTimeout, "Maximum wait duration for /api/v1/readyz")
	noWait := fs.Bool("no-wait", false, "Return immediately after starting containers without waiting for /api/v1/readyz")
	refreshCompose := fs.Bool("refresh-compose", false, "Overwrite local docker-compose.personal.yml with the latest embedded template")
	withWorkspace := fs.Bool("workspace", false, "Enable official 4-sidecar Workspace Suite (--profile workspace)")
	seedPluginsFlag := fs.String("seed-plugins-dir", "", "Optional directory containing workspace-*.fdbpkg seed bundles to stage into <dir>/seed-plugins")
	if _, err := parseInterspersedFlags(fs, args); err != nil {
		return ExitBadArgs
	}
	var err error
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if *portFlag <= 0 || *portFlag > 65535 {
		writeErrJSON(env.stderr, fmt.Sprintf("invalid --port %d (must be 1..65535)", *portFlag))
		return ExitBadArgs
	}

	dir, err := resolveLocalStackDir(*dirFlag, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	rt, err := detectLocalRuntime(ctx)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}

	boot, err := ensureLocalStackFiles(dir, localEnvConfig{
		BindIP:  strings.TrimSpace(*bindFlag),
		Port:    *portFlag,
		Version: normalizeLocalVersion(config.Version),
	}, *refreshCompose, *seedPluginsFlag)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}

	composeTail := []string{"up", "-d"}
	if *withWorkspace {
		composeTail = []string{"--profile", "workspace", "up", "-d"}
	}
	bin, cArgs := buildComposeArgs(rt, boot.Dir, boot.EnvPath, boot.ComposePath, composeTail...)
	if out, execErr := localExecCmd(ctx, bin, cArgs...); execErr != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("%s up failed: %v (%s)", strings.Join(rt.ComposeCmd, " "), execErr, truncateString(strings.TrimSpace(string(out)), 300)))
		return ExitServerError
	}

	baseURL := localProbeBaseURL(boot.Config)
	readyzURL := baseURL + "/api/v1/readyz"
	openURL := boot.Config.PublicURL
	if openURL == "" {
		openURL = baseURL
	}

	ready := false
	readyStatus := 0
	readyDetail := "skipped (--no-wait)"
	exitCode := ExitOK
	if !*noWait {
		ready, readyStatus, readyDetail = waitForLocalReadyz(ctx, env.httpClient, readyzURL, *waitDur)
		if !ready {
			exitCode = ExitServerError
		}
	}

	if opts.format == "table" {
		var buf bytes.Buffer
		tw := tabwriter.NewWriter(&buf, 0, 2, 2, ' ', 0)
		fmt.Fprintf(tw, "STATUS\t%s\n", map[bool]string{true: "ready", false: readyDetail}[ready])
		fmt.Fprintf(tw, "URL\t%s\n", openURL)
		fmt.Fprintf(tw, "READYZ\t%s\n", readyzURL)
		fmt.Fprintf(tw, "RUNTIME\t%s\n", rt.Name)
		fmt.Fprintf(tw, "DIR\t%s\n", boot.Dir)
		_ = tw.Flush()
		_ = writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir)
		return exitCode
	}

	return emitJSON(env, map[string]any{
		"ok":                exitCode == ExitOK,
		"runtime":           rt.Name,
		"dir":               boot.Dir,
		"compose_file":      boot.ComposePath,
		"env_file":          boot.EnvPath,
		"env_created":       boot.EnvCreated,
		"compose_created":     boot.ComposeCreated,
		"seed_plugins_dir":    boot.SeedPluginsDir,
		"seed_plugins_staged": boot.SeedPluginsStaged,
		"workspace_enabled":   *withWorkspace,
		"url":                 openURL,
		"readyz_url":        readyzURL,
		"ready":             ready,
		"ready_http_status": readyStatus,
		"ready_detail":      readyDetail,
	}, exitCode)
}

func cmdLocalStatus(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("local status", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	dirFlag := fs.String("dir", "", "Local deployment directory (default: ~/.fdbase/local)")
	portFlag := fs.Int("port", 0, "Override local HTTP port to probe")
	if _, err := parseInterspersedFlags(fs, args); err != nil {
		return ExitBadArgs
	}
	var err error
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	dir, err := resolveLocalStackDir(*dirFlag, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	envPath := filepath.Join(dir, localEnvFilename)
	composePath := filepath.Join(dir, localComposeFilename)

	rt, rtErr := detectLocalRuntime(ctx)
	runtimeName := "none"
	if rtErr == nil {
		runtimeName = rt.Name
	}

	cfg, cfgErr := readLocalEnvPublicConfig(envPath)
	if *portFlag > 0 && *portFlag <= 65535 {
		cfg.Port = *portFlag
		cfg.PublicURL = fmt.Sprintf("http://%s:%d", defaultLocalBindIP, cfg.Port)
	}
	baseURL := localProbeBaseURL(cfg)
	readyzURL := baseURL + "/api/v1/readyz"
	openURL := cfg.PublicURL
	if openURL == "" {
		openURL = baseURL
	}

	if _, cErr := os.Stat(composePath); errors.Is(cErr, os.ErrNotExist) || errors.Is(cfgErr, os.ErrNotExist) {
		report := localStatusReport{
			Status:     "not_initialized",
			Runtime:    runtimeName,
			Dir:        dir,
			URL:        openURL,
			ReadyzURL:  readyzURL,
			Ready:      false,
			Containers: []localContainerStatus{},
		}
		return emitLocalStatus(env, opts, report)
	}

	var containers []localContainerStatus
	if rtErr == nil {
		bin, cArgs := buildComposeArgs(rt, dir, envPath, composePath, "ps", "--all", "--format", "json")
		if out, psErr := localExecCmd(ctx, bin, cArgs...); psErr == nil {
			containers = parseComposePSJSON(out)
		}
	}
	if containers == nil {
		containers = []localContainerStatus{}
	}

	ready, readyStatus, readyDetail := probeLocalReadyz(ctx, env.httpClient, readyzURL)
	report := localStatusReport{
		Status:      computeLocalOverallStatus(containers, ready),
		Runtime:     runtimeName,
		Dir:         dir,
		URL:         openURL,
		ReadyzURL:   readyzURL,
		Ready:       ready,
		ReadyStatus: readyStatus,
		ReadyDetail: readyDetail,
		Containers:  containers,
	}
	return emitLocalStatus(env, opts, report)
}

func emitLocalStatus(env cliEnv, opts cliOptions, report localStatusReport) int {
	if opts.format == "table" {
		var buf bytes.Buffer
		tw := tabwriter.NewWriter(&buf, 0, 2, 2, ' ', 0)
		fmt.Fprintf(tw, "STATUS\t%s\n", report.Status)
		fmt.Fprintf(tw, "RUNTIME\t%s\n", report.Runtime)
		fmt.Fprintf(tw, "URL\t%s\n", report.URL)
		fmt.Fprintf(tw, "READY\t%t (%s)\n", report.Ready, dashOr(report.ReadyDetail))
		fmt.Fprintf(tw, "DIR\t%s\n", report.Dir)
		if len(report.Containers) > 0 {
			fmt.Fprintln(tw, "\nSERVICE\tSTATE\tHEALTH\tNAME")
			for _, c := range report.Containers {
				fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", dashOr(c.Service), dashOr(c.State), dashOr(c.Health), dashOr(c.Name))
			}
		}
		_ = tw.Flush()
		_ = writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir)
		return ExitOK
	}
	return emitJSON(env, report, ExitOK)
}

func cmdLocalDown(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("local down", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	dirFlag := fs.String("dir", "", "Local deployment directory (default: ~/.fdbase/local)")
	if _, err := parseInterspersedFlags(fs, args); err != nil {
		return ExitBadArgs
	}
	var err error
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	dir, err := resolveLocalStackDir(*dirFlag, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	envPath := filepath.Join(dir, localEnvFilename)
	composePath := filepath.Join(dir, localComposeFilename)
	if _, statErr := os.Stat(composePath); errors.Is(statErr, os.ErrNotExist) {
		return emitJSON(env, map[string]any{
			"ok":                true,
			"dir":               dir,
			"status":            "not_initialized",
			"volumes_preserved": true,
		}, ExitOK)
	}

	rt, err := detectLocalRuntime(ctx)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}

	// Never pass -v / --volumes: stopping containers always preserves persistent PG17 & /data volumes.
	bin, cArgs := buildComposeArgs(rt, dir, envPath, composePath, "down")
	if out, execErr := localExecCmd(ctx, bin, cArgs...); execErr != nil {
		writeErrJSON(env.stderr, fmt.Sprintf("%s down failed: %v (%s)", strings.Join(rt.ComposeCmd, " "), execErr, truncateString(strings.TrimSpace(string(out)), 300)))
		return ExitServerError
	}

	return emitJSON(env, map[string]any{
		"ok":                true,
		"runtime":           rt.Name,
		"dir":               dir,
		"status":            "stopped",
		"volumes_preserved": true,
	}, ExitOK)
}
