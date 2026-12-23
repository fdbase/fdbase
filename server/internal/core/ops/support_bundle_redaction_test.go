package ops

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCollectRuntimeSecretsIncludesAllEnvSecretsAndMasterKeyEncodings(t *testing.T) {
	secretEnvs := map[string]string{
		"FDBASE_S3_SECRET_KEY":        "s3-secret-key-alpha-999",
		"FDBASE_S3_SECRET_ACCESS_KEY": "s3-secret-access-beta-888",
		"FDBASE_CLUSTER_SECRET":       "cluster-hmac-secret-777",
		"FDBASE_SETUP_TOKEN":          "setup-bootstrap-token-666",
		"FDBASE_BOOTSTRAP_TOKEN":      "bootstrap-alias-token-555",
		"FDBASE_REFINERY_API_KEY":     "refinery-secret-key-444",
		"FDBASE_ASR_API_KEY":          "asr-whisper-secret-333",
	}
	for k, v := range secretEnvs {
		t.Setenv(k, v)
	}

	dataDir := t.TempDir()
	rawKey := bytes.Repeat([]byte{0xab, 0xcd, 0xef, 0x12}, 8) // 32 raw bytes
	if err := os.WriteFile(filepath.Join(dataDir, ".master.key"), rawKey, 0o600); err != nil {
		t.Fatalf("write .master.key: %v", err)
	}

	secrets := collectRuntimeSecrets(dataDir, nil)
	secretSet := make(map[string]struct{}, len(secrets))
	for _, s := range secrets {
		secretSet[s] = struct{}{}
	}

	for k, v := range secretEnvs {
		if _, ok := secretSet[v]; !ok {
			t.Fatalf("collectRuntimeSecrets missed %s (%q)", k, v)
		}
	}

	expectedEncodings := map[string]string{
		"hex":          hex.EncodeToString(rawKey),
		"std_base64":   base64.StdEncoding.EncodeToString(rawKey),
		"raw_std_b64":  base64.RawStdEncoding.EncodeToString(rawKey),
		"url_base64":   base64.URLEncoding.EncodeToString(rawKey),
		"raw_url_b64":  base64.RawURLEncoding.EncodeToString(rawKey),
	}
	for label, enc := range expectedEncodings {
		if _, ok := secretSet[enc]; !ok {
			t.Fatalf("collectRuntimeSecrets missed .master.key %s encoding (%q)", label, enc)
		}
		// Verify scrub actually redacts each encoding.
		scrubbed := redactWithSecrets("leaked key: "+enc, secrets)
		if strings.Contains(scrubbed, enc) {
			t.Fatalf("redaction failed to scrub .master.key %s encoding: %q", label, scrubbed)
		}
	}
}
