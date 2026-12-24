package crypto

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVaultAutoCreatesMasterKeyWith0600(t *testing.T) {
	dir := t.TempDir()
	v1, err := NewVault(VaultConfig{DataDir: dir, DisableEnv: true})
	if err != nil {
		t.Fatalf("NewVault auto-create: %v", err)
	}

	keyPath := filepath.Join(dir, MasterKeyFilename)
	info, err := os.Stat(keyPath)
	if err != nil {
		t.Fatalf("stat .master.key: %v", err)
	}
	if info.Size() != MasterKeySize {
		t.Fatalf("key file size = %d, want %d", info.Size(), MasterKeySize)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("key file perm = %04o, want 0600", perm)
	}

	// Reloading from same DataDir must produce identical key ID and decrypt prior ciphertext.
	v2, err := NewVault(VaultConfig{DataDir: dir, DisableEnv: true})
	if err != nil {
		t.Fatalf("NewVault reload: %v", err)
	}
	if v1.PrimaryKeyID() != v2.PrimaryKeyID() {
		t.Fatalf("key ID mismatch across reload: %s vs %s", v1.PrimaryKeyID(), v2.PrimaryKeyID())
	}

	aad := RowAAD("model_providers", "prov-1", "api_key_enc")
	enc, err := v1.EncryptSecret([]byte("sk-test-12345"), aad)
	if err != nil {
		t.Fatalf("EncryptSecret: %v", err)
	}
	dec, err := v2.DecryptSecret(enc, aad)
	if err != nil {
		t.Fatalf("DecryptSecret after reload: %v", err)
	}
	if string(dec) != "sk-test-12345" {
		t.Fatalf("decrypted = %q, want %q", dec, "sk-test-12345")
	}
}

func TestVaultEnvKeyAndDomainSeparation(t *testing.T) {
	keyHex := hex.EncodeToString(bytes.Repeat([]byte{0x42}, 32))
	t.Setenv("FDBASE_MASTER_KEY", keyHex)

	v, err := NewVault(VaultConfig{})
	if err != nil {
		t.Fatalf("NewVault from env: %v", err)
	}

	kSecrets, err := v.DeriveKey(DomainSecrets, 32)
	if err != nil {
		t.Fatalf("DeriveKey secrets: %v", err)
	}
	kAppHMAC, err := v.DeriveKey(DomainAppHMAC, 32)
	if err != nil {
		t.Fatalf("DeriveKey app-hmac: %v", err)
	}
	kRunToken, err := v.DeriveKey(DomainRunToken, 32)
	if err != nil {
		t.Fatalf("DeriveKey run-token: %v", err)
	}

	if bytes.Equal(kSecrets, kAppHMAC) || bytes.Equal(kSecrets, kRunToken) || bytes.Equal(kAppHMAC, kRunToken) {
		t.Fatalf("HKDF domain keys must be distinct across domains")
	}

	// Cross-domain decryption must fail
	aad := RowAAD("im_channels", "ch-1", "credentials_enc")
	enc, err := v.Encrypt(DomainSecrets, []byte("secret-payload"), aad)
	if err != nil {
		t.Fatalf("Encrypt: %v", err)
	}
	if _, err := v.Decrypt(DomainRunToken, enc, aad); !errors.Is(err, ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed on cross-domain decrypt, got %v", err)
	}
}

func TestVaultEnvelopeFormatRandomNonceAndMandatoryAAD(t *testing.T) {
	keyB64 := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x7a}, 32))
	v, err := NewVault(VaultConfig{MasterKey: keyB64, DisableEnv: true})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}

	aad := RowAAD("model_providers", "row-99", "api_key_enc")

	// Empty AAD must be rejected on both Encrypt and Decrypt
	if _, err := v.EncryptSecret([]byte("hello"), nil); !errors.Is(err, ErrEmptyAAD) {
		t.Fatalf("expected ErrEmptyAAD on Encrypt, got %v", err)
	}
	enc1, err := v.EncryptSecret([]byte("hello"), aad)
	if err != nil {
		t.Fatalf("EncryptSecret 1: %v", err)
	}
	enc2, err := v.EncryptSecret([]byte("hello"), aad)
	if err != nil {
		t.Fatalf("EncryptSecret 2: %v", err)
	}

	// Format check: enc:v1:<kid>:<base64url>
	wantPrefix := "enc:v1:" + v.PrimaryKeyID() + ":"
	if !strings.HasPrefix(enc1, wantPrefix) {
		t.Fatalf("ciphertext %q does not start with %q", enc1, wantPrefix)
	}
	// Random nonce ensures identical plaintexts produce distinct ciphertexts
	if enc1 == enc2 {
		t.Fatalf("identical plaintexts produced identical ciphertexts; random nonce broken")
	}

	if _, err := v.DecryptSecret(enc1, nil); !errors.Is(err, ErrEmptyAAD) {
		t.Fatalf("expected ErrEmptyAAD on Decrypt, got %v", err)
	}

	// Tampered row AAD (e.g. ciphertext copied to another row) must fail authentication
	wrongAAD := RowAAD("model_providers", "row-100", "api_key_enc")
	if _, err := v.DecryptSecret(enc1, wrongAAD); !errors.Is(err, ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed with mismatched row AAD, got %v", err)
	}

	// Tampered payload byte must fail authentication
	tampered := enc1[:len(enc1)-1]
	if enc1[len(enc1)-1] == 'A' {
		tampered += "B"
	} else {
		tampered += "A"
	}
	if _, err := v.DecryptSecret(tampered, aad); err == nil {
		t.Fatalf("expected error on tampered ciphertext")
	}
}

func TestVaultZeroDowntimeRotation(t *testing.T) {
	oldKey := hex.EncodeToString(bytes.Repeat([]byte{0x11}, 32))
	newKey := hex.EncodeToString(bytes.Repeat([]byte{0x22}, 32))
	aad := RowAAD("git_repositories", "repo-7", "auth_enc")

	vOld, err := NewVault(VaultConfig{MasterKey: oldKey, DisableEnv: true})
	if err != nil {
		t.Fatalf("vOld: %v", err)
	}
	encOld, err := vOld.EncryptSecret([]byte("ghp_super_secret"), aad)
	if err != nil {
		t.Fatalf("vOld EncryptSecret: %v", err)
	}
	oldMAC, err := vOld.HMACSign(DomainAppHMAC, []byte("sso-payload"))
	if err != nil {
		t.Fatalf("vOld HMACSign: %v", err)
	}

	// Rotate: newKey becomes primary, oldKey becomes FDBASE_MASTER_KEY_PREV
	t.Setenv("FDBASE_MASTER_KEY", newKey)
	t.Setenv("FDBASE_MASTER_KEY_PREV", oldKey)

	vRotated, err := NewVault(VaultConfig{})
	if err != nil {
		t.Fatalf("vRotated: %v", err)
	}
	if !vRotated.HasPreviousKey() {
		t.Fatalf("expected HasPreviousKey() == true")
	}

	// Old ciphertext still decrypts cleanly
	plain, err := vRotated.DecryptSecret(encOld, aad)
	if err != nil {
		t.Fatalf("DecryptSecret old ciphertext after rotation: %v", err)
	}
	if string(plain) != "ghp_super_secret" {
		t.Fatalf("unexpected plaintext: %q", plain)
	}

	// Old HMAC still verifies during rotation window
	if !vRotated.HMACVerify(DomainAppHMAC, []byte("sso-payload"), oldMAC) {
		t.Fatalf("expected HMACVerify to accept previous-key signature during rotation")
	}

	// Reencrypt migrates envelope to new primary kid
	encNew, changed, err := vRotated.Reencrypt(DomainSecrets, encOld, aad)
	if err != nil {
		t.Fatalf("Reencrypt: %v", err)
	}
	if !changed {
		t.Fatalf("expected changed == true when migrating from prev key")
	}
	if !strings.HasPrefix(encNew, "enc:v1:"+vRotated.PrimaryKeyID()+":") {
		t.Fatalf("reencrypted envelope %q does not use new primary kid %s", encNew, vRotated.PrimaryKeyID())
	}

	// Reencrypt on already-current envelope is a no-op
	same, changed2, err := vRotated.Reencrypt(DomainSecrets, encNew, aad)
	if err != nil || changed2 || same != encNew {
		t.Fatalf("expected no-op reencrypt, got changed=%v err=%v", changed2, err)
	}

	// After retiring prev key, new ciphertext still decrypts and old ciphertext fails with ErrUnknownKeyID
	vFinal, err := NewVault(VaultConfig{MasterKey: newKey, DisableEnv: true})
	if err != nil {
		t.Fatalf("vFinal: %v", err)
	}
	plainFinal, err := vFinal.DecryptSecret(encNew, aad)
	if err != nil || string(plainFinal) != "ghp_super_secret" {
		t.Fatalf("vFinal DecryptSecret new envelope failed: %q err=%v", plainFinal, err)
	}
	if _, err := vFinal.DecryptSecret(encOld, aad); !errors.Is(err, ErrUnknownKeyID) {
		t.Fatalf("expected ErrUnknownKeyID for retired key, got %v", err)
	}
}

func TestVaultMasterKeyConcurrentCreationNoRace(t *testing.T) {
	dir := t.TempDir()
	const workers = 16
	start := make(chan struct{})
	kids := make(chan string, workers)
	errs := make(chan error, workers)

	for i := 0; i < workers; i++ {
		go func() {
			<-start
			v, err := NewVault(VaultConfig{DataDir: dir, DisableEnv: true})
			if err != nil {
				errs <- err
				return
			}
			kids <- v.PrimaryKeyID()
		}()
	}
	close(start)

	var firstKID string
	for i := 0; i < workers; i++ {
		select {
		case err := <-errs:
			t.Fatalf("concurrent NewVault failed during .master.key creation race: %v", err)
		case kid := <-kids:
			if firstKID == "" {
				firstKID = kid
			} else if kid != firstKID {
				t.Fatalf("concurrent NewVault produced divergent key IDs: %s vs %s", firstKID, kid)
			}
		}
	}

	info, err := os.Lstat(filepath.Join(dir, MasterKeyFilename))
	if err != nil {
		t.Fatalf("lstat .master.key: %v", err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		t.Fatalf("expected regular 0600 .master.key, got mode=%v", info.Mode())
	}
}

func TestVaultMasterKeyRejectsSymlinkAndLoosePerms(t *testing.T) {
	// 1. Reject group/world readable .master.key (0644 / 0640).
	for _, badMode := range []os.FileMode{0o644, 0o640, 0o660, 0o604} {
		dir := t.TempDir()
		keyPath := filepath.Join(dir, MasterKeyFilename)
		if err := os.WriteFile(keyPath, bytes.Repeat([]byte{0x55}, MasterKeySize), badMode); err != nil {
			t.Fatalf("write key: %v", err)
		}
		if err := os.Chmod(keyPath, badMode); err != nil {
			t.Fatalf("chmod %04o: %v", badMode, err)
		}
		if _, err := NewVault(VaultConfig{DataDir: dir, DisableEnv: true}); !errors.Is(err, ErrInsecureMasterKey) {
			t.Fatalf("mode %04o: expected ErrInsecureMasterKey, got %v", badMode, err)
		}
	}

	// 2. Reject symlink .master.key even if target is a valid 0600 key file.
	dir := t.TempDir()
	outsideKey := filepath.Join(t.TempDir(), "real.key")
	if err := os.WriteFile(outsideKey, bytes.Repeat([]byte{0x33}, MasterKeySize), 0o600); err != nil {
		t.Fatalf("write outside key: %v", err)
	}
	if err := os.Symlink(outsideKey, filepath.Join(dir, MasterKeyFilename)); err != nil {
		t.Fatalf("symlink .master.key: %v", err)
	}
	if _, err := NewVault(VaultConfig{DataDir: dir, DisableEnv: true}); !errors.Is(err, ErrInsecureMasterKey) {
		t.Fatalf("symlink .master.key: expected ErrInsecureMasterKey, got %v", err)
	}
}

func TestPutVaultBuf_ZeroesBackingArrayBeforePoolOrDrop(t *testing.T) {
	// 1. Pooled buffer written via local reslice (len(*bp) == 0, matching Encrypt/Decrypt usage).
	bp := getVaultBuf(128)
	raw := (*bp)[:128]
	copy(raw, bytes.Repeat([]byte{0xAB}, 128))
	putVaultBuf(bp)
	for i, b := range raw {
		if b != 0 {
			t.Fatalf("pooled vault buffer byte %d was not zeroed: got 0x%02x", i, b)
		}
	}

	// 2. Oversized buffer (> maxPooledVaultBufBytes) is also zeroed before being dropped for GC.
	oversized := make([]byte, maxPooledVaultBufBytes+16)
	copy(oversized, bytes.Repeat([]byte{0xCD}, len(oversized)))
	bigBP := &oversized
	putVaultBuf(bigBP)
	for i, b := range oversized {
		if b != 0 {
			t.Fatalf("oversized vault buffer byte %d was not zeroed: got 0x%02x", i, b)
		}
	}
}
