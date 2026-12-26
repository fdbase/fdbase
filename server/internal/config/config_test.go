package config

import (
	"os"
	"path/filepath"
	"testing"
)

func clearConfigEnv(t *testing.T) {
	t.Helper()
	keys := []string{
		"FDBASE_PORT",
		"FDBASE_DATA_DIR",
		"FDBASE_WEB_DIST_DIR",
		"FDBASE_PI_BIN",
		"FDBASE_DATABASE_URL", "DATABASE_URL",
		"FDBASE_DATABASE_DIRECT_URL", "DATABASE_DIRECT_URL",
		"FDBASE_PUBLIC_URL",
		"FDBASE_MASTER_KEY",
		"FDBASE_MASTER_KEY_PREV",
		"FDBASE_HOST_MEMORY_LIMIT_MB",
		"FDBASE_CONTROL_PLANE_UID",
		"FDBASE_AGENT_UID", "FDBASE_AGENT_GID",
		"FDBASE_GATEWAY_ALLOW_PRIVATE_LAN",
		"FDBASE_ACP_ALLOWED_BINS",
		"FDBASE_CATALOG_REFRESH_URL",
		"FDBASE_DEPLOY_MODE",
		"FDBASE_OFFLINE_MODE",
		"FDBASE_UPDATE_CHECK_ENABLED",
		"FDBASE_UPDATE_MANIFEST_URL",
		"FDBASE_UPDATE_MIRROR_URL",
		"FDBASE_UPDATE_CHANNEL",
		"FDBASE_EXTERNAL_DB_BACKUP",
		"FDBASE_UPDATER_SOCKET",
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
	if cfg.ControlPlaneUID != DefaultControlPlaneUID {
		t.Fatalf("expected default ControlPlaneUID %d, got %d", DefaultControlPlaneUID, cfg.ControlPlaneUID)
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
	if cfg.OfflineMode {
		t.Fatalf("expected default OfflineMode false")
	}
	if !cfg.UpdateCheckEnabled || !cfg.EffectiveUpdateCheckEnabled() {
		t.Fatalf("expected default UpdateCheckEnabled true")
	}
	if cfg.UpdateManifestURL != DefaultUpdateManifestURL {
		t.Fatalf("expected default UpdateManifestURL %q, got %q", DefaultUpdateManifestURL, cfg.UpdateManifestURL)
	}
	if cfg.UpdateChannel != DefaultUpdateChannel {
		t.Fatalf("expected default UpdateChannel %q, got %q", DefaultUpdateChannel, cfg.UpdateChannel)
	}
	if cfg.UpdaterSocketPath != DefaultUpdaterSocketPath {
		t.Fatalf("expected default UpdaterSocketPath %q, got %q", DefaultUpdaterSocketPath, cfg.UpdaterSocketPath)
	}
	if cfg.ExternalDBBackup {
		t.Fatalf("expected default ExternalDBBackup false")
	}
}

func TestLoadPrecedenceAndDualDSN(t *testing.T) {
	clearConfigEnv(t)

	t.Setenv("FDBASE_PORT", "8090")
	t.Setenv("DATABASE_URL", "postgres://fallback@localhost:5432/db")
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
	if cfg.ControlPlaneUID != DefaultControlPlaneUID {
		t.Fatalf("expected default ControlPlaneUID %d, got %d", DefaultControlPlaneUID, cfg.ControlPlaneUID)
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

	for _, sub := range StandardDataDirs {
		p := filepath.Join(root, sub)
		info, err := os.Stat(p)
		if err != nil {
			t.Fatalf("expected directory %s to exist: %v", sub, err)
		}
		if !info.IsDir() {
			t.Fatalf("expected %s to be a directory", sub)
		}
		if sub == "cache/updates" {
			if perm := info.Mode().Perm(); perm != 0o750 {
				t.Fatalf("expected cache/updates perm 0750, got %04o", perm)
			}
		}
	}
}

func TestEnsureDataDirsPreservesStrictPermissions(t *testing.T) {
	root := filepath.Join(t.TempDir(), "fdbase")
	cfg := Config{DataDir: root}

	if err := cfg.EnsureDataDirs(); err != nil {
		t.Fatalf("EnsureDataDirs initial: %v", err)
	}
	// Run a second time to verify idempotent restart never loosens 0700/0750 back to 0755.
	if err := cfg.EnsureDataDirs(); err != nil {
		t.Fatalf("EnsureDataDirs restart: %v", err)
	}

	strictControlPlaneOnly := []string{
		"blobs",
		"backups",
		"agents",
		"refinery",
		"refinery/.cache",
		"cache/assets",
		"cache/blobs",
	}
	for _, sub := range strictControlPlaneOnly {
		info, err := os.Stat(filepath.Join(root, sub))
		if err != nil {
			t.Fatalf("stat %s: %v", sub, err)
		}
		if perm := info.Mode().Perm(); perm != 0o700 {
			t.Fatalf("sensitive dir %s perm = %04o, want 0700", sub, perm)
		}
	}

	groupScoped0750 := []string{
		"git",
		"cache",
		"cache/updates",
		"runtime",
		"runtime/tokens",
		"runtime/git",
		"runtime/pids",
		"shared-cache",
		"skills",
		"trusted-esm",
	}
	for _, sub := range groupScoped0750 {
		info, err := os.Stat(filepath.Join(root, sub))
		if err != nil {
			t.Fatalf("stat %s: %v", sub, err)
		}
		if perm := info.Mode().Perm(); perm != 0o750 {
			t.Fatalf("group-scoped dir %s perm = %04o, want 0750", sub, perm)
		}
	}
	if StandardDataDirGroupShared("trusted-esm") {
		t.Fatalf("trusted-esm must NOT be group-shared with fdbase-agent (UID 10002)")
	}
	if got := cfg.EffectiveTrustedESMDir(); got != filepath.Join(root, "trusted-esm") {
		t.Fatalf("EffectiveTrustedESMDir() = %q, want %q", got, filepath.Join(root, "trusted-esm"))
	}

	agentShared0770 := []string{
		"spaces",
		"sessions",
		"runtime/sessions",
	}
	for _, sub := range agentShared0770 {
		info, err := os.Stat(filepath.Join(root, sub))
		if err != nil {
			t.Fatalf("stat %s: %v", sub, err)
		}
		if perm := info.Mode().Perm(); perm != 0o770 {
			t.Fatalf("agent-shared dir %s perm = %04o, want 0770", sub, perm)
		}
	}

	foundSupervisorDir := false
	for _, sub := range StandardDataDirs {
		if sub == "runtime/supervisor" {
			foundSupervisorDir = true
			break
		}
	}
	if !foundSupervisorDir {
		t.Fatalf("expected runtime/supervisor in StandardDataDirs")
	}
	if got := StandardDataDirMode("runtime/supervisor"); got != (os.ModeSticky | 0o750) {
		t.Fatalf("StandardDataDirMode(runtime/supervisor) = %v, want sticky 01750", got)
	}
	supInfo, err := os.Stat(filepath.Join(root, "runtime/supervisor"))
	if err != nil {
		t.Fatalf("stat runtime/supervisor: %v", err)
	}
	if supInfo.Mode().Perm() != 0o750 || supInfo.Mode()&os.ModeSticky == 0 {
		t.Fatalf("runtime/supervisor mode = %v (perm=%04o), want sticky 01750", supInfo.Mode(), supInfo.Mode().Perm())
	}
}

func TestConfigS3AllowPrivateLANAndDualUIDSettings(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("FDBASE_DEPLOY_MODE", DeployModeBinary)
	t.Setenv("FDBASE_S3_ALLOW_PRIVATE_LAN", "")
	t.Setenv("FDBASE_AGENT_SUPERVISOR_SOCKET", "")
	t.Setenv("FDBASE_REQUIRE_DUAL_UID", "")

	cfg := Load()
	if cfg.S3AllowPrivateLAN {
		t.Fatalf("expected S3AllowPrivateLAN default false")
	}
	if cfg.AgentSupervisorSocket != "" {
		t.Fatalf("expected AgentSupervisorSocket default empty, got %q", cfg.AgentSupervisorSocket)
	}
	if cfg.EffectiveRequireDualUID() {
		t.Fatalf("expected binary dev mode EffectiveRequireDualUID()=false by default")
	}

	t.Setenv("FDBASE_DEPLOY_MODE", "docker")
	t.Setenv("FDBASE_S3_ALLOW_PRIVATE_LAN", "true")
	t.Setenv("FDBASE_AGENT_SUPERVISOR_SOCKET", "/run/fdbase-agent/supervisor.sock")
	cfgProd := Load()
	if !cfgProd.S3AllowPrivateLAN {
		t.Fatalf("expected S3AllowPrivateLAN true")
	}
	if cfgProd.AgentSupervisorSocket != "/run/fdbase-agent/supervisor.sock" {
		t.Fatalf("unexpected AgentSupervisorSocket: %q", cfgProd.AgentSupervisorSocket)
	}
	if !cfgProd.EffectiveRequireDualUID() {
		t.Fatalf("expected production docker mode EffectiveRequireDualUID()=true by default")
	}

	t.Setenv("FDBASE_REQUIRE_DUAL_UID", "false")
	if Load().EffectiveRequireDualUID() {
		t.Fatalf("expected explicit FDBASE_REQUIRE_DUAL_UID=false override to be honored")
	}
}

func TestBootIDAndBuildMetadata(t *testing.T) {
	if len(BootID) != 36 || BootID != CurrentBootID() {
		t.Fatalf("expected valid UUIDv4 BootID, got %q", BootID)
	}
	if Commit == "" {
		t.Fatalf("expected non-empty default Commit")
	}
	if ImageVariant == "" {
		t.Fatalf("expected non-empty default ImageVariant")
	}
}

func TestDetectDeployModePrecedence(t *testing.T) {
	noFiles := func(string) bool { return false }
	noEnv := func(string) string { return "" }

	// Explicit override wins over everything
	mode := detectDeployMode(
		func(k string) string {
			if k == "FDBASE_DEPLOY_MODE" {
				return "1Panel"
			}
			if k == "KUBERNETES_SERVICE_HOST" {
				return "10.96.0.1"
			}
			return ""
		},
		func(p string) bool { return p == "/.dockerenv" },
	)
	if mode != DeployMode1Panel {
		t.Fatalf("expected override 1panel, got %q", mode)
	}

	// Kubernetes detection
	mode = detectDeployMode(
		func(k string) string {
			if k == "KUBERNETES_SERVICE_HOST" {
				return "10.96.0.1"
			}
			return ""
		},
		func(p string) bool { return p == "/.dockerenv" },
	)
	if mode != DeployModeKubernetes {
		t.Fatalf("expected kubernetes, got %q", mode)
	}

	// Docker detection
	mode = detectDeployMode(noEnv, func(p string) bool { return p == "/.dockerenv" })
	if mode != DeployModeDocker {
		t.Fatalf("expected docker, got %q", mode)
	}

	// OEM detection via appliance.json, oem-brand.json, or .first-boot-done
	for _, marker := range []string{"/etc/fdbase/appliance.json", "/etc/fdbase/oem-brand.json", "/var/lib/fdbase/.first-boot-done"} {
		m := detectDeployMode(noEnv, func(p string) bool { return p == marker })
		if m != DeployModeOEM {
			t.Fatalf("expected oem for marker %s, got %q", marker, m)
		}
	}

	// systemd detection
	mode = detectDeployMode(func(k string) string {
		if k == "INVOCATION_ID" {
			return "abc123"
		}
		return ""
	}, noFiles)
	if mode != DeployModeSystemd {
		t.Fatalf("expected systemd, got %q", mode)
	}

	// Fallback binary
	if m := detectDeployMode(noEnv, noFiles); m != DeployModeBinary {
		t.Fatalf("expected binary fallback, got %q", m)
	}
}

func TestLoadUpdateAndOfflineSettings(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("FDBASE_DEPLOY_MODE", "oem")
	t.Setenv("FDBASE_OFFLINE_MODE", "true")
	t.Setenv("FDBASE_UPDATE_CHECK_ENABLED", "true")
	t.Setenv("FDBASE_UPDATE_MANIFEST_URL", "https://mirror.corp.local/releases/manifest.json")
	t.Setenv("FDBASE_UPDATE_MIRROR_URL", "https://cn-releases.fdbase.com/releases/manifest.json")
	t.Setenv("FDBASE_UPDATE_CHANNEL", "lts")
	t.Setenv("FDBASE_EXTERNAL_DB_BACKUP", "1")
	t.Setenv("FDBASE_UPDATER_SOCKET", "/tmp/custom-updater.sock")

	cfg := Load()
	if cfg.DeployMode != DeployModeOEM {
		t.Fatalf("expected DeployMode oem, got %q", cfg.DeployMode)
	}
	if !cfg.OfflineMode {
		t.Fatalf("expected OfflineMode true")
	}
	if cfg.EffectiveUpdateCheckEnabled() {
		t.Fatalf("expected EffectiveUpdateCheckEnabled false when OfflineMode=true")
	}
	if cfg.UpdateManifestURL != "https://mirror.corp.local/releases/manifest.json" {
		t.Fatalf("unexpected UpdateManifestURL: %q", cfg.UpdateManifestURL)
	}
	if cfg.UpdateMirrorURL != "https://cn-releases.fdbase.com/releases/manifest.json" {
		t.Fatalf("unexpected UpdateMirrorURL: %q", cfg.UpdateMirrorURL)
	}
	if cfg.UpdateChannel != "lts" {
		t.Fatalf("unexpected UpdateChannel: %q", cfg.UpdateChannel)
	}
	if !cfg.ExternalDBBackup {
		t.Fatalf("expected ExternalDBBackup true")
	}
	if cfg.UpdaterSocketPath != "/tmp/custom-updater.sock" {
		t.Fatalf("unexpected UpdaterSocketPath: %q", cfg.UpdaterSocketPath)
	}
}

func TestLoadProfileAndPatchFile(t *testing.T) {
	clearConfigEnv(t)
	cfg := Load()
	if cfg.Profile != DefaultProfile {
		t.Fatalf("default profile = %q, want %q", cfg.Profile, DefaultProfile)
	}
	if DefaultProfile != ProfileFDE {
		t.Fatalf("DefaultProfile = %q, want %q", DefaultProfile, ProfileFDE)
	}
	if cfg.PatchFile != "" {
		t.Fatalf("default PatchFile = %q, want empty", cfg.PatchFile)
	}

	t.Setenv("FDBASE_PROFILE", "minimal")
	t.Setenv("FDBASE_PATCH_FILE", "/etc/fdbase/fdbase.patch.yaml")
	cfg = Load()
	if cfg.Profile != ProfileMinimal {
		t.Fatalf("profile = %q, want %q", cfg.Profile, ProfileMinimal)
	}
	if cfg.PatchFile != "/etc/fdbase/fdbase.patch.yaml" {
		t.Fatalf("PatchFile = %q, want /etc/fdbase/fdbase.patch.yaml", cfg.PatchFile)
	}

	t.Setenv("FDBASE_PROFILE", "base")
	if got := Load().Profile; got != ProfileBase {
		t.Fatalf("profile = %q, want %q", got, ProfileBase)
	}

	t.Setenv("FDBASE_PROFILE", "FDE")
	if got := Load().Profile; got != ProfileFDE {
		t.Fatalf("profile = %q, want %q", got, ProfileFDE)
	}

	t.Setenv("FDBASE_PROFILE", "workspace")
	if got := Load().Profile; got != ProfileWorkspace {
		t.Fatalf("profile = %q, want %q", got, ProfileWorkspace)
	}

	t.Setenv("FDBASE_PROFILE", "enterprise")
	if got := Load().Profile; got != ProfileEnterprise {
		t.Fatalf("profile = %q, want %q", got, ProfileEnterprise)
	}

	t.Setenv("FDBASE_PROFILE", "unknown-profile")
	if got := Load().Profile; got != DefaultProfile {
		t.Fatalf("unknown profile fallback = %q, want %q", got, DefaultProfile)
	}
}

func TestPluginLocalExecEnabledAndPluginsDir(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("FDBASE_PLUGIN_LOCAL_EXEC_ENABLED", "")

	// Binary & Docker default to enabled.
	for _, mode := range []string{DeployModeBinary, DeployModeDocker, DeployModeSystemd, DeployModeOEM} {
		t.Setenv("FDBASE_DEPLOY_MODE", mode)
		if !Load().EffectivePluginLocalExecEnabled() {
			t.Fatalf("deploy mode %s expected EffectivePluginLocalExecEnabled()=true by default", mode)
		}
	}
	// Kubernetes & Helm default to pure-container mode (false).
	for _, mode := range []string{DeployModeKubernetes, DeployModeHelm} {
		t.Setenv("FDBASE_DEPLOY_MODE", mode)
		if Load().EffectivePluginLocalExecEnabled() {
			t.Fatalf("deploy mode %s expected EffectivePluginLocalExecEnabled()=false by default", mode)
		}
	}
	// Explicit override always wins.
	t.Setenv("FDBASE_DEPLOY_MODE", DeployModeDocker)
	t.Setenv("FDBASE_PLUGIN_LOCAL_EXEC_ENABLED", "false")
	if Load().EffectivePluginLocalExecEnabled() {
		t.Fatalf("explicit FDBASE_PLUGIN_LOCAL_EXEC_ENABLED=false must disable local exec")
	}
	t.Setenv("FDBASE_DEPLOY_MODE", DeployModeKubernetes)
	t.Setenv("FDBASE_PLUGIN_LOCAL_EXEC_ENABLED", "true")
	if !Load().EffectivePluginLocalExecEnabled() {
		t.Fatalf("explicit FDBASE_PLUGIN_LOCAL_EXEC_ENABLED=true must enable local exec")
	}

	// Verify runtime/plugins is registered in StandardDataDirs with 0750 group-shared permissions.
	cfg := Config{DataDir: filepath.Join(t.TempDir(), "fdbase")}
	if err := cfg.EnsureDataDirs(); err != nil {
		t.Fatalf("EnsureDataDirs: %v", err)
	}
	info, err := os.Stat(cfg.EffectivePluginsDir())
	if err != nil || !info.IsDir() {
		t.Fatalf("expected EffectivePluginsDir %s to exist as dir, err=%v", cfg.EffectivePluginsDir(), err)
	}
	if perm := info.Mode().Perm(); perm != 0o750 {
		t.Fatalf("runtime/plugins perm = %04o, want 0750", perm)
	}
	if !StandardDataDirGroupShared("runtime/plugins") {
		t.Fatalf("expected runtime/plugins to be group-shared with AgentGID")
	}
}

func TestPluginSupervisorSocketPrecedenceAndFallback(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("FDBASE_AGENT_SUPERVISOR_SOCKET", "")
	t.Setenv("FDBASE_PLUGIN_SUPERVISOR_SOCKET", "")

	cfgEmpty := Load()
	if cfgEmpty.PluginSupervisorSocket != "" || cfgEmpty.EffectivePluginSupervisorSocket() != "" {
		t.Fatalf("expected empty plugin supervisor socket by default, got %q / %q", cfgEmpty.PluginSupervisorSocket, cfgEmpty.EffectivePluginSupervisorSocket())
	}

	t.Setenv("FDBASE_AGENT_SUPERVISOR_SOCKET", "/data/runtime/supervisor/agent-supervisor.sock")
	cfgFallback := Load()
	if got := cfgFallback.EffectivePluginSupervisorSocket(); got != "/data/runtime/supervisor/agent-supervisor.sock" {
		t.Fatalf("EffectivePluginSupervisorSocket fallback = %q, want agent socket", got)
	}
	if _, err := cfgFallback.ResolvePluginSupervisorSocket(true); err == nil {
		t.Fatalf("expected ResolvePluginSupervisorSocket(hasAppSchema=true) to reject silent fallback to DB-isolated agent-supervisor")
	}

	t.Setenv("FDBASE_PLUGIN_SUPERVISOR_SOCKET", "/data/runtime/supervisor/plugin-supervisor.sock")
	cfgDedicated := Load()
	if cfgDedicated.PluginSupervisorSocket != "/data/runtime/supervisor/plugin-supervisor.sock" {
		t.Fatalf("PluginSupervisorSocket = %q, want dedicated plugin socket", cfgDedicated.PluginSupervisorSocket)
	}
	if got, err := cfgDedicated.ResolvePluginSupervisorSocket(true); err != nil || got != "/data/runtime/supervisor/plugin-supervisor.sock" {
		t.Fatalf("ResolvePluginSupervisorSocket(hasAppSchema=true) dedicated = %q err=%v, want dedicated plugin socket", got, err)
	}
}

func TestConnectorsEnableMockERPDefaultFalse(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("FDBASE_CONNECTORS_ENABLE_MOCK_ERP", "")
	if Load().ConnectorsEnableMockERP {
		t.Fatalf("expected ConnectorsEnableMockERP=false by default in production")
	}
	t.Setenv("FDBASE_CONNECTORS_ENABLE_MOCK_ERP", "true")
	if !Load().ConnectorsEnableMockERP {
		t.Fatalf("expected ConnectorsEnableMockERP=true when FDBASE_CONNECTORS_ENABLE_MOCK_ERP=true")
	}
	t.Setenv("FDBASE_CONNECTORS_ENABLE_MOCK_ERP", "false")
	if Load().ConnectorsEnableMockERP {
		t.Fatalf("expected ConnectorsEnableMockERP=false when FDBASE_CONNECTORS_ENABLE_MOCK_ERP=false")
	}
}
