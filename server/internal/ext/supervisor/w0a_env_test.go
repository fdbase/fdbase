package supervisor

import (
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"

	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
)

func TestBuildPluginEnv_BlocksFileLoadedMasterKeyFingerprint(t *testing.T) {
	tmpDir := t.TempDir()
	_, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    tmpDir,
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	keyFileRaw, err := os.ReadFile(filepath.Join(tmpDir, platformcrypto.MasterKeyFilename))
	if err != nil {
		t.Fatalf("read .master.key: %v", err)
	}
	parsed, err := platformcrypto.ParseMasterKey(keyFileRaw)
	if err != nil {
		t.Fatalf("ParseMasterKey: %v", err)
	}

	// Even when ForbiddenHostMasterKey is empty (FDBASE_MASTER_KEY unset; loaded from .master.key),
	// BuildPluginEnv MUST block raw/hex/base64 master key material via Vault fingerprint registry.
	for name, leakedVal := range map[string]string{
		"hex":        hex.EncodeToString(parsed),
		"base64_std": base64.StdEncoding.EncodeToString(parsed),
		"embedded":   "token=" + base64.RawURLEncoding.EncodeToString(parsed),
	} {
		_, _, bErr := BuildPluginEnv(PluginEnvInput{
			Slug:       "workspace-projects",
			RuntimeDir: filepath.Join(tmpDir, "rt"),
			DataDir:    filepath.Join(tmpDir, "data"),
			TmpDir:     filepath.Join(tmpDir, "tmp"),
			ExtraEnv: map[string]string{
				"CUSTOM_PLUGIN_OPT": leakedVal,
			},
		})
		if !errors.Is(bErr, ErrForbiddenEnvLeak) {
			t.Fatalf("case %s: expected ErrForbiddenEnvLeak for file-loaded .master.key leak, got %v", name, bErr)
		}
	}
}
