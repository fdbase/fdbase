package crypto

import (
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
)

func TestVault_ScrubMasterKeyEnvAndFileLoadedFingerprintDetection(t *testing.T) {
	tmpDir := t.TempDir()
	v, err := NewVault(VaultConfig{
		DataDir:    tmpDir,
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault file-backed: %v", err)
	}
	if v.PrimaryKeyID() == "" {
		t.Fatalf("expected non-empty PrimaryKeyID()")
	}

	rawKeyBytes, err := os.ReadFile(filepath.Join(tmpDir, MasterKeyFilename))
	if err != nil {
		t.Fatalf("read .master.key: %v", err)
	}
	parsedRaw, err := ParseMasterKey(rawKeyBytes)
	if err != nil {
		t.Fatalf("ParseMasterKey: %v", err)
	}
	hexForm := hex.EncodeToString(parsedRaw)
	b64StdForm := base64.StdEncoding.EncodeToString(parsedRaw)
	b64RawURLForm := base64.RawURLEncoding.EncodeToString(parsedRaw)

	for _, sample := range []string{
		string(rawKeyBytes),
		hexForm,
		b64StdForm,
		b64RawURLForm,
		"dsn=postgres://x&leak=" + hexForm,
		"bearer=" + b64RawURLForm,
	} {
		if !ContainsMasterKeyMaterial(sample) {
			t.Fatalf("expected ContainsMasterKeyMaterial to detect file-loaded master key representation %q", sample)
		}
	}
	if ContainsMasterKeyMaterial("benign-plugin-setting-value") {
		t.Fatalf("unexpected false positive on benign string")
	}

	// ScrubMasterKeyEnv wipes FDBASE_MASTER_KEY and FDBASE_MASTER_KEY_PREV from ambient process env.
	t.Setenv("FDBASE_MASTER_KEY", hexForm)
	t.Setenv("FDBASE_MASTER_KEY_PREV", hexForm)
	ScrubMasterKeyEnv()
	if got := os.Getenv("FDBASE_MASTER_KEY"); got != "" {
		t.Fatalf("expected FDBASE_MASTER_KEY to be scrubbed, got %q", got)
	}
	if got := os.Getenv("FDBASE_MASTER_KEY_PREV"); got != "" {
		t.Fatalf("expected FDBASE_MASTER_KEY_PREV to be scrubbed, got %q", got)
	}
}
