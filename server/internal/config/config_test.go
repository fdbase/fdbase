package config

import (
	"os"
	"path/filepath"
	"testing"
)

func clearConfigEnv(t *testing.T) {
	t.Helper()
	keys := []string{
		"FDBASE_PORT", "STELLQORE_PORT",
		"FDBASE_DATA_DIR", "STELLQORE_DATA_DIR",
		"FDBASE_WEB_DIST_DIR", "STELLQORE_WEB_DIST_DIR",
		"FDBASE_PI_BIN", "STELLQORE_PI_BIN",
		"FDBASE_DATABASE_URL", "STELLQORE_DATABASE_URL", "DATABASE_URL",
		"FDBASE_DATABASE_DIRECT_URL", "STELLQORE_DATABASE_DIRECT_URL", "DATABASE_DIRECT_URL",
		"FDBASE_PUBLIC_URL", "STELLQORE_PUBLIC_URL",
		"FDBASE_MASTER_KEY", "STELLQORE_MASTER_KEY",
		"FDBASE_MASTER_KEY_PREV", "STELLQORE_MASTER_KEY_PREV",
		"FDBASE_HOST_MEMORY_LIMIT_MB",
		"FDBASE_AGENT_UID", "FDBASE_AGENT_GID",
		"FDBASE_GATEWAY_ALLOW_PRIVATE_LAN",
		"FDBASE_ACP_ALLOWED_BINS",
		"FDBASE_CATALOG_REFRESH_URL",
	}
	for _, k := range keys {
		t.Setenv(k, "")
	}
}

func TestLoadDefaults(t *testing.T) {
	clearConfigEnv(t)

	cfg := Load()
	if cfg.Port != "8080" {
		t.Fatalf("expected default Port 8080, got %q", cfg.Port)
	}
	if cfg.DataDir != "./data/fdbase" {
		t.Fatalf("expected default DataDir ./data/fdbase, got %q", cfg.DataDir)
	}
	if cfg.WebDistDir != "../web/dist" {
		t.Fatalf("expected default WebDistDir ../web/dist, got %q", cfg.WebDistDir)
	}
	if cfg.PiBin != "pi" {
		t.Fatalf("expected default PiBin pi, got %q", cfg.PiBin)
	}
	if cfg.PublicURL != "http://localhost:8080" {
		t.Fatalf("expected default PublicURL http://localhost:8080, got %q", cfg.PublicURL)
	}
	if cfg.HostMemoryLimitMB != 0 {
		t.Fatalf("expected default HostMemoryLimitMB 0, got %d", cfg.HostMemoryLimitMB)
	}
	if cfg.AgentUID != DefaultAgentUID || cfg.AgentGID != DefaultAgentGID {
		t.Fatalf("expected default AgentUID/GID %d/%d, got %d/%d", DefaultAgentUID, DefaultAgentGID, cfg.AgentUID, cfg.AgentGID)
	}
	if cfg.GatewayAllowPrivateLAN {
		t.Fatalf("expected default GatewayAllowPrivateLAN false, got true")
	}
	if cfg.EffectiveDirectDatabaseURL() != "" {
		t.Fatalf("expected empty EffectiveDirectDatabaseURL, got %q", cfg.EffectiveDirectDatabaseURL())
	}
}

func TestLoadPrecedenceAndDualDSN(t *testing.T) {
	clearConfigEnv(t)

	t.Setenv("STELLQORE_PORT", "9000")
	t.Setenv("FDBASE_PORT", "8090")
	t.Setenv("DATABASE_URL", "postgres://legacy@localhost:5432/db")
	t.Setenv("FDBASE_DATABASE_URL", "postgres://pooled@localhost:6432/fdbase")
	t.Setenv("FDBASE_MASTER_KEY", "cur-key-material")
	t.Setenv("FDBASE_MASTER_KEY_PREV", "prev-key-material")
	t.Setenv("FDBASE_HOST_MEMORY_LIMIT_MB", "8192")
	t.Setenv("FDBASE_AGENT_UID", "20001")
	t.Setenv("FDBASE_AGENT_GID", "20002")
	t.Setenv("FDBASE_GATEWAY_ALLOW_PRIVATE_LAN", "true")
	t.Setenv("FDBASE_ACP_ALLOWED_BINS", "opencode, custom-acp , opencode, ")
	t.Setenv("FDBASE_CATALOG_REFRESH_URL", "https://catalog.example.com/v1/providers.json")

	cfg := Load()
	if cfg.Port != "8090" {
		t.Fatalf("expected FDBASE_PORT precedence 8090, got %q", cfg.Port)
	}
	if cfg.DatabaseURL != "postgres://pooled@localhost:6432/fdbase" {
		t.Fatalf("expected FDBASE_DATABASE_URL precedence, got %q", cfg.DatabaseURL)
	}
	if cfg.EffectiveDirectDatabaseURL() != cfg.DatabaseURL {
		t.Fatalf("expected EffectiveDirectDatabaseURL fallback to pooled DSN, got %q", cfg.EffectiveDirectDatabaseURL())
	}
	if cfg.MasterKey != "cur-key-material" || cfg.MasterKeyPrev != "prev-key-material" {
		t.Fatalf("unexpected master keys: %q / %q", cfg.MasterKey, cfg.MasterKeyPrev)
	}
	if cfg.HostMemoryLimitMB != 8192 {
		t.Fatalf("expected HostMemoryLimitMB 8192, got %d", cfg.HostMemoryLimitMB)
	}
	if cfg.AgentUID != 20001 || cfg.AgentGID != 20002 {
		t.Fatalf("expected AgentUID/GID 20001/20002, got %d/%d", cfg.AgentUID, cfg.AgentGID)
	}
	if !cfg.GatewayAllowPrivateLAN {
		t.Fatalf("expected GatewayAllowPrivateLAN true when FDBASE_GATEWAY_ALLOW_PRIVATE_LAN=true")
	}
	if len(cfg.ACPAllowedBins) != 2 || cfg.ACPAllowedBins[0] != "opencode" || cfg.ACPAllowedBins[1] != "custom-acp" {
		t.Fatalf("expected trimmed deduplicated ACPAllowedBins, got %+v", cfg.ACPAllowedBins)
	}
	if cfg.CatalogRefreshURL != "https://catalog.example.com/v1/providers.json" {
		t.Fatalf("unexpected CatalogRefreshURL: %q", cfg.CatalogRefreshURL)
	}

	t.Setenv("FDBASE_DATABASE_DIRECT_URL", "postgres://direct@localhost:5432/fdbase")
	cfg2 := Load()
	if cfg2.EffectiveDirectDatabaseURL() != "postgres://direct@localhost:5432/fdbase" {
		t.Fatalf("expected explicit direct DSN, got %q", cfg2.EffectiveDirectDatabaseURL())
	}
}

func TestLoadInvalidIntsFallbackToDefault(t *testing.T) {
	clearConfigEnv(t)

	t.Setenv("FDBASE_HOST_MEMORY_LIMIT_MB", "-100")
	t.Setenv("FDBASE_AGENT_UID", "not-a-number")
	t.Setenv("FDBASE_AGENT_GID", "-1")

	cfg := Load()
	if cfg.HostMemoryLimitMB != 0 {
		t.Fatalf("expected invalid memory limit fallback 0, got %d", cfg.HostMemoryLimitMB)
	}
	if cfg.AgentUID != DefaultAgentUID || cfg.AgentGID != DefaultAgentGID {
		t.Fatalf("expected invalid UID/GID fallback %d/%d, got %d/%d", DefaultAgentUID, DefaultAgentGID, cfg.AgentUID, cfg.AgentGID)
	}
}

func TestEnsureDataDirs(t *testing.T) {
	root := filepath.Join(t.TempDir(), "fdbase")
	cfg := Config{DataDir: root}

	if err := cfg.EnsureDataDirs(); err != nil {
		t.Fatalf("EnsureDataDirs failed: %v", err)
	}

	required := []string{
		"brand",
		"spaces",
		"git",
		"cache",
		"cache/assets",
		"refinery",
		"refinery/.cache",
		"meetings",
		"sessions",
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
	for _, sub := range required {
		p := filepath.Join(root, sub)
		info, err := os.Stat(p)
		if err != nil {
			t.Fatalf("expected directory %s to exist: %v", sub, err)
		}
		if !info.IsDir() {
			t.Fatalf("expected %s to be a directory", sub)
		}
	}
}
