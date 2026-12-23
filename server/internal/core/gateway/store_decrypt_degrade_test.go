package gateway

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"

	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
)

type stubProviderScanner struct {
	vals []any
}

func (s stubProviderScanner) Scan(dest ...any) error {
	if len(dest) != len(s.vals) {
		return fmt.Errorf("scan dest len %d != vals len %d", len(dest), len(s.vals))
	}
	for i := range dest {
		switch d := dest[i].(type) {
		case *string:
			*d = s.vals[i].(string)
		case **string:
			*d = s.vals[i].(*string)
		case *bool:
			*d = s.vals[i].(bool)
		case *[]byte:
			*d = s.vals[i].([]byte)
		case **time.Time:
			*d = s.vals[i].(*time.Time)
		case **int:
			*d = s.vals[i].(*int)
		case *int64:
			*d = s.vals[i].(int64)
		case *time.Time:
			*d = s.vals[i].(time.Time)
		default:
			return fmt.Errorf("unsupported scan dest %T at index %d", dest[i], i)
		}
	}
	return nil
}

func TestScanProviderRowGracefulDecryptDegradation(t *testing.T) {
	dir := t.TempDir()
	oldVault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    filepath.Join(dir, "old"),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("create old vault: %v", err)
	}
	newVault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    filepath.Join(dir, "new"),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("create new vault: %v", err)
	}

	providerID := "a5052ef2-dce2-491d-8207-4975a19d3efb"
	encKey, err := oldVault.EncryptSecret([]byte("sk-stale-secret"), platformcrypto.RowAAD("model_providers", providerID, "api_key_enc"))
	if err != nil {
		t.Fatalf("encrypt with old vault: %v", err)
	}

	now := time.Now().UTC()
	var nilTime *time.Time
	var nilInt *int
	var nilStr *string
	row := stubProviderScanner{
		vals: []any{
			providerID, "org-1", "openai", "OpenAI", "openai", "openai", "bearer",
			"USD", "https://api.openai.com/v1", &encKey, nilStr, false,
			"", []byte("{}"), []byte("{}"), []byte("{}"),
			"healthy", nilTime, nilInt, "",
			[]byte("[]"), int64(1), true, now, now,
		},
	}

	store := &Store{vault: newVault}

	// Metadata listing (keepPlaintext=false) degrades gracefully instead of breaking the whole list.
	p, plain, _, err := store.scanProviderRow(row, false)
	if err != nil {
		t.Fatalf("expected graceful degradation for keepPlaintext=false, got err: %v", err)
	}
	if plain != "" {
		t.Fatalf("expected empty plaintext, got %q", plain)
	}
	if !p.HasAPIKey {
		t.Fatalf("expected HasAPIKey=true")
	}
	if p.HealthStatus != "unhealthy" || p.LastProbeError != "credential_decrypt_failed" {
		t.Fatalf("unexpected degraded health: status=%q err=%q", p.HealthStatus, p.LastProbeError)
	}

	// Runtime secret resolution (keepPlaintext=true) must still return a hard decrypt error.
	if _, _, _, err := store.scanProviderRow(row, true); err == nil {
		t.Fatalf("expected decrypt error when keepPlaintext=true")
	}
}
