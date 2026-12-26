package supervisor

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func waitForSupervisorSocket(ctx context.Context, sockPath string, timeout time.Duration) {
	if _, err := os.Stat(sockPath); err == nil {
		return
	}
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-deadline.C:
			return
		case <-ticker.C:
			if _, err := os.Stat(sockPath); err == nil {
				return
			}
		}
	}
}

func normalizeDesiredState(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case StateRunning:
		return StateRunning
	case StateStopped:
		return StateStopped
	default:
		return StateInstalled
	}
}

func buildPersistedInstallMeta(mp *managedPlugin) persistedInstallMeta {
	if mp == nil || mp.pkg == nil {
		return persistedInstallMeta{}
	}
	meta := persistedInstallMeta{
		Slug:              mp.pkg.Slug,
		Version:           mp.pkg.Version,
		PlatformOS:        mp.pkg.PlatformOS,
		PlatformArch:      mp.pkg.PlatformArch,
		EntrypointRel:     mp.pkg.EntrypointRel,
		Args:              append([]string(nil), mp.pkg.Args...),
		PackageSHA256:     mp.pkg.SHA256,
		FileChecksums:     cloneStringMap(mp.pkg.FileChecksums),
		SignatureVerified: mp.pkg.SignatureVerified,
		SignatureKeyID:    mp.pkg.SignatureKeyID,
		PGIsolation:       mp.status.PGIsolation,
		SchemaName:        mp.schemaTarget,
		DesiredState:      normalizeDesiredState(mp.desiredState),
		ExtraEnv:          sanitizePersistedExtraEnv(mp.extraEnv),
		InstalledAt:       mp.status.InstalledAt,
	}
	if mp.prevRev != nil {
		meta.PrevVersion = mp.prevRev.Version
		meta.PrevEntrypointRel = mp.prevRev.EntrypointRel
		meta.PrevArgs = append([]string(nil), mp.prevRev.Args...)
		meta.PrevPackageSHA256 = mp.prevRev.PackageSHA256
		meta.PrevFileChecksums = cloneStringMap(mp.prevRev.FileChecksums)
	}
	return meta
}

func sanitizePersistedExtraEnv(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for rawKey, val := range in {
		key := strings.TrimSpace(rawKey)
		if key == "" || IsForbiddenPluginEnvKey(key) {
			continue
		}
		switch strings.ToUpper(key) {
		case PluginWireTokenEnvKey,
			PluginDatabaseURLEnvKey,
			PluginSlugEnvKey,
			PluginWireURLEnvKey,
			PluginWireEndpointEnvKey,
			PluginWireTransportEnvKey,
			PluginWireSocketEnvKey:
			continue
		}
		out[key] = val
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func cloneStringMap(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func writeInstallMetaAtomic(pluginBaseDir string, meta persistedInstallMeta) error {
	raw, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmpPath := filepath.Join(pluginBaseDir, ".installed.json.tmp")
	finalPath := filepath.Join(pluginBaseDir, "installed.json")
	if err := os.WriteFile(tmpPath, raw, 0o640); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func readInstallMetaConfined(pluginBaseDir string) (persistedInstallMeta, error) {
	root, err := os.OpenRoot(pluginBaseDir)
	if err != nil {
		return persistedInstallMeta{}, fmt.Errorf("%w: open plugin dir: %v", ErrInvalidPackage, err)
	}
	defer root.Close()

	lfi, err := root.Lstat("installed.json")
	if err != nil {
		return persistedInstallMeta{}, fmt.Errorf("%w: stat installed.json: %v", ErrInvalidPackage, err)
	}
	if lfi.Mode()&os.ModeSymlink != 0 || !lfi.Mode().IsRegular() {
		return persistedInstallMeta{}, fmt.Errorf("%w: installed.json must be a regular file", ErrUnsafePath)
	}
	f, err := root.Open("installed.json")
	if err != nil {
		return persistedInstallMeta{}, fmt.Errorf("%w: open installed.json: %v", ErrInvalidPackage, err)
	}
	defer f.Close()

	raw, err := io.ReadAll(io.LimitReader(f, 1<<20))
	if err != nil {
		return persistedInstallMeta{}, fmt.Errorf("%w: read installed.json: %v", ErrInvalidPackage, err)
	}
	var meta persistedInstallMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return persistedInstallMeta{}, fmt.Errorf("%w: parse installed.json: %v", ErrInvalidPackage, err)
	}
	return meta, nil
}

func ensurePluginDirPermissions(pluginBaseDir, currentDir, runtimeDir, dataDir, tmpDir string, agentGID int) error {
	return ensurePluginDirPermissionsWithMode(pluginBaseDir, currentDir, runtimeDir, dataDir, tmpDir, -1, agentGID, false)
}

func ensurePluginDirPermissionsWithMode(pluginBaseDir, currentDir, runtimeDir, dataDir, tmpDir string, pluginUID, pluginGID int, privatePerPluginMode bool) error {
	// Ensure pluginBaseDir & staged currentDir are readable/executable by pluginGID (0750),
	// never writable by unprivileged plugin UIDs so plugins cannot tamper with their own verified binaries.
	if pluginBaseDir != "" {
		if err := os.MkdirAll(pluginBaseDir, 0o750); err != nil {
			return fmt.Errorf("supervisor: create plugin base dir: %w", err)
		}
		_ = os.Chmod(pluginBaseDir, 0o750)
		if pluginGID > 0 {
			_ = os.Chown(pluginBaseDir, -1, pluginGID)
		}
	}
	if currentDir != "" && pluginGID > 0 {
		_ = filepath.WalkDir(currentDir, func(p string, d os.DirEntry, wErr error) error {
			if wErr != nil || d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			_ = os.Chown(p, -1, pluginGID)
			return nil
		})
	}
	// When per-plugin dynamic UID isolation (100000+slot) is active, lock runtime/{data,tmp}
	// strictly to 0700 owned by pluginUID:pluginGID so co-tenant plugins have zero cross-access.
	// Otherwise fall back to 0770 group-scoped for shared Dual-UID 10002 supervisor.
	dirPerm := os.FileMode(0o770)
	if privatePerPluginMode {
		dirPerm = 0o700
	}
	for _, dir := range []string{runtimeDir, dataDir, tmpDir} {
		if err := os.MkdirAll(dir, dirPerm); err != nil {
			return fmt.Errorf("supervisor: create plugin runtime dir: %w", err)
		}
		if err := os.Chmod(dir, dirPerm); err != nil && !os.IsPermission(err) {
			return fmt.Errorf("supervisor: chmod plugin runtime dir: %w", err)
		}
		if privatePerPluginMode && pluginUID > 0 && pluginGID > 0 {
			_ = os.Chown(dir, pluginUID, pluginGID)
		} else if pluginGID > 0 {
			_ = os.Chown(dir, -1, pluginGID)
		}
	}
	return nil
}
