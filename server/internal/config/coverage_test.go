package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestConfigNormalizationHelpersAndDirPaths(t *testing.T) {
	// normalizeDeployMode all branches.
	for _, tc := range []struct {
		in, want string
	}{
		{"k8s", DeployModeKubernetes},
		{"kubernetes", DeployModeKubernetes},
		{"helm", DeployModeHelm},
		{"docker-compose", DeployModeDocker},
		{"1panel", DeployMode1Panel},
		{"casaos", DeployModeCasaOS},
		{"appliance", DeployModeOEM},
		{"systemd", DeployModeSystemd},
		{"native", DeployModeBinary},
		{"unknown", ""},
	} {
		if got := normalizeDeployMode(tc.in); got != tc.want {
			t.Fatalf("normalizeDeployMode(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	// normalizeUpdateChannel all branches.
	for _, tc := range []struct {
		in, want string
	}{
		{"stable", "stable"},
		{"rc", "beta"},
		{"beta", "beta"},
		{"lts", "lts"},
		{"nightly", DefaultUpdateChannel},
	} {
		if got := normalizeUpdateChannel(tc.in); got != tc.want {
			t.Fatalf("normalizeUpdateChannel(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	// NormalizeStorageBackend all aliases.
	for _, alias := range []string{"s3", "rustfs", "minio", "r2", "oss", "cos"} {
		if got := NormalizeStorageBackend(alias); got != StorageBackendS3 {
			t.Fatalf("NormalizeStorageBackend(%q) = %q, want %q", alias, got, StorageBackendS3)
		}
	}
	if got := NormalizeStorageBackend("disk"); got != StorageBackendLocal {
		t.Fatalf("NormalizeStorageBackend default = %q, want %q", got, StorageBackendLocal)
	}

	// Effective*Dir helpers.
	c := Config{DataDir: "/var/lib/fdbase"}
	if got := c.EffectiveUpdatesCacheDir(); got != filepath.Join("/var/lib/fdbase", "cache", "updates") {
		t.Fatalf("EffectiveUpdatesCacheDir = %q", got)
	}
	if got := c.EffectiveAppsDir(); got != filepath.Join("/var/lib/fdbase", "apps") {
		t.Fatalf("EffectiveAppsDir default = %q", got)
	}
	if got := c.EffectiveBackupsDir(); got != filepath.Join("/var/lib/fdbase", "backups") {
		t.Fatalf("EffectiveBackupsDir default = %q", got)
	}
	cCustom := Config{DataDir: "/var/lib/fdbase", AppsDir: "/opt/apps", BackupsDir: "/mnt/backups"}
	if cCustom.EffectiveAppsDir() != "/opt/apps" || cCustom.EffectiveBackupsDir() != "/mnt/backups" {
		t.Fatalf("unexpected custom EffectiveAppsDir/BackupsDir")
	}

	// EnsureDataDirs happy path and error path (regular file blocking directory creation).
	tmpDir := filepath.Join(t.TempDir(), "data")
	cOK := Config{DataDir: tmpDir}
	if err := cOK.EnsureDataDirs(); err != nil {
		t.Fatalf("EnsureDataDirs valid: %v", err)
	}
	blockingFile := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(blockingFile, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := (Config{DataDir: blockingFile}).EnsureDataDirs(); err == nil {
		t.Fatalf("EnsureDataDirs expected error when DataDir is a regular file")
	}

	// env* helpers.
	t.Setenv("TEST_COV_FLOAT_OK", "2.5")
	t.Setenv("TEST_COV_FLOAT_BAD", "nope")
	t.Setenv("TEST_COV_FLOAT_LOW", "0.1")
	t.Setenv("TEST_COV_BOOL_FALSE", "off")
	t.Setenv("TEST_COV_BOOL_BAD", "maybe")
	t.Setenv("TEST_COV_CSV", " a, b , a, , c ")

	if got := envFirstNonEmpty("", "TEST_COV_MISSING", "TEST_COV_FLOAT_OK"); got != "2.5" {
		t.Fatalf("envFirstNonEmpty = %q", got)
	}
	if got := envFloatOrDefaultFirst(1.0, 0.5, "TEST_COV_FLOAT_OK"); got != 2.5 {
		t.Fatalf("envFloatOrDefaultFirst valid = %v", got)
	}
	if got := envFloatOrDefaultFirst(1.0, 0.5, "TEST_COV_FLOAT_BAD"); got != 1.0 {
		t.Fatalf("envFloatOrDefaultFirst bad = %v", got)
	}
	if got := envFloatOrDefaultFirst(1.0, 0.5, "TEST_COV_FLOAT_LOW"); got != 1.0 {
		t.Fatalf("envFloatOrDefaultFirst below min = %v", got)
	}
	if got := envFloatOrDefaultFirst(1.0, 0.5, "TEST_COV_MISSING"); got != 1.0 {
		t.Fatalf("envFloatOrDefaultFirst missing = %v", got)
	}
	if v := envOptionalBoolFirst("TEST_COV_BOOL_FALSE"); v == nil || *v {
		t.Fatalf("envOptionalBoolFirst false failed")
	}
	if v := envOptionalBoolFirst("TEST_COV_BOOL_BAD"); v != nil {
		t.Fatalf("envOptionalBoolFirst invalid should be nil")
	}
	csv := envCSVFirst("TEST_COV_CSV")
	if len(csv) != 3 || csv[0] != "a" || csv[1] != "b" || csv[2] != "c" {
		t.Fatalf("envCSVFirst = %v", csv)
	}

	// Load() with explicit deploy mode, channel, storage backend, and float/CSV settings.
	t.Setenv("FDBASE_DEPLOY_MODE", "helm")
	t.Setenv("FDBASE_UPDATE_CHANNEL", "lts")
	t.Setenv("FDBASE_STORAGE_BACKEND", "rustfs")
	t.Setenv("FDBASE_RUNNER_CPUS", "1.5")
	loaded := Load()
	if loaded.DeployMode != DeployModeHelm || loaded.UpdateChannel != "lts" || loaded.StorageBackend != StorageBackendS3 || loaded.RunnerCPUs != 1.5 {
		t.Fatalf("unexpected Load() overrides: mode=%q ch=%q storage=%q cpus=%v", loaded.DeployMode, loaded.UpdateChannel, loaded.StorageBackend, loaded.RunnerCPUs)
	}
}
