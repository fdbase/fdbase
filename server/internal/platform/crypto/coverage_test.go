package crypto

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestArgon2AndHMACEdgeCases(t *testing.T) {
	ctx := context.Background()

	// NewPasswordHasher(<=0) defaults concurrency.
	h := NewPasswordHasher(0)
	if _, err := h.Hash(ctx, ""); !errors.Is(err, ErrEmptyPassword) {
		t.Fatalf("empty password Hash expected ErrEmptyPassword, got %v", err)
	}
	if _, err := h.Verify(ctx, "", "$argon2id$v=19$m=32768,t=3,p=2$aa$bb"); !errors.Is(err, ErrEmptyPassword) {
		t.Fatalf("empty password Verify expected ErrEmptyPassword, got %v", err)
	}
	// Canceled ctx while semaphore full.
	h1 := NewPasswordHasher(1)
	if err := h1.sem.Acquire(ctx, 1); err != nil {
		t.Fatal(err)
	}
	cCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := h1.Hash(cCtx, "secret"); err == nil {
		t.Fatalf("Hash with canceled ctx on full semaphore must fail")
	}
	validHash, err := h.Hash(ctx, "pass1234")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h1.Verify(cCtx, "pass1234", validHash); err == nil {
		t.Fatalf("Verify with canceled ctx on full semaphore must fail")
	}
	h1.sem.Release(1)

	// parseArgon2PHC invalid cases.
	badPHCs := []string{
		"not-phc",
		"$argon2i$v=19$m=32768,t=3,p=2$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbb",
		"$argon2id$v=18$m=32768,t=3,p=2$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbb",
		"$argon2id$v=19$badparam$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbb",
		"$argon2id$v=19$m=0,t=3,p=2$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbb",
		"$argon2id$v=19$m=32768,t=3,p=300$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbb",
		"$argon2id$v=19$m=32768,t=3,p=2,x=1$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbb",
		"$argon2id$v=19$m=32768,t=3$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbb",
		"$argon2id$v=19$m=99999999,t=3,p=2$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbb",
		"$argon2id$v=19$m=32768,t=3,p=2$***$bbbbbbbbbbbbbbbbbbbbbb",
		"$argon2id$v=19$m=32768,t=3,p=2$aaaaaaaaaaaaaaaa$***",
	}
	for _, phc := range badPHCs {
		if _, _, _, _, _, err := parseArgon2PHC(phc); !errors.Is(err, ErrInvalidPasswordPHC) {
			t.Fatalf("parseArgon2PHC(%q) expected ErrInvalidPasswordPHC, got %v", phc, err)
		}
	}

	// VerifyWebhookHMAC error & edge branches.
	now := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	ts := strconv.FormatInt(now.Unix(), 10)
	body := []byte(`{"ok":true}`)
	sig := SignWebhookHMAC("sec", ts, body, "v1=")
	bare := strings.TrimPrefix(sig, "v1=")

	if err := VerifyWebhookHMAC(" ", ts, sig, body, "v1=", false, now, time.Minute); !errors.Is(err, ErrWebhookEmptySecret) {
		t.Fatalf("empty secret: %v", err)
	}
	if err := VerifyWebhookHMAC("sec", " ", sig, body, "v1=", false, now, time.Minute); !errors.Is(err, ErrWebhookMissingTimestamp) {
		t.Fatalf("missing ts: %v", err)
	}
	if err := VerifyWebhookHMAC("sec", "abc", sig, body, "v1=", false, now, time.Minute); !errors.Is(err, ErrWebhookInvalidTimestamp) {
		t.Fatalf("invalid ts: %v", err)
	}
	// Future timestamp beyond replay window exercises negative delta branch.
	futureTS := strconv.FormatInt(now.Add(10*time.Minute).Unix(), 10)
	if err := VerifyWebhookHMAC("sec", futureTS, sig, body, "v1=", false, now, time.Minute); !errors.Is(err, ErrWebhookTimestampSkew) {
		t.Fatalf("future skew expected ErrWebhookTimestampSkew, got %v", err)
	}
	if err := VerifyWebhookHMAC("sec", ts, " ", body, "v1=", false, now, time.Minute); !errors.Is(err, ErrWebhookMissingSignature) {
		t.Fatalf("missing sig: %v", err)
	}
	if err := VerifyWebhookHMAC("sec", ts, bare, body, "v1=", false, now, time.Minute); !errors.Is(err, ErrWebhookInvalidSignature) {
		t.Fatalf("bare hex with allowBareHex=false must fail, got %v", err)
	}
	if err := VerifyWebhookHMAC("sec", ts, bare, body, "v1=", true, now, time.Minute); err != nil {
		t.Fatalf("bare hex with allowBareHex=true should pass, got %v", err)
	}
	if err := VerifyWebhookHMAC("sec", ts, bare, body, "", false, time.Time{}, 0); err != nil {
		t.Fatalf("empty prefix + zero now + zero window should pass, got %v", err)
	}
	if err := VerifyWebhookHMAC("sec", ts, "v1=nothex", body, "v1=", false, now, time.Minute); !errors.Is(err, ErrWebhookInvalidSignature) {
		t.Fatalf("non-hex sig expected ErrWebhookInvalidSignature, got %v", err)
	}
}

func TestVaultEdgeCasesKeyFileSecurityAndRotation(t *testing.T) {
	// TenantRowAAD format.
	if got := string(TenantRowAAD("org-1", "secrets", "row-9", "val")); got != "v2:org-1:secrets:row-9:val" {
		t.Fatalf("unexpected TenantRowAAD: %q", got)
	}

	raw1 := make([]byte, MasterKeySize)
	raw2 := make([]byte, MasterKeySize)
	for i := range raw1 {
		raw1[i] = byte(i + 1)
		raw2[i] = byte(i + 101)
	}

	// ParseMasterKey across raw, hex, base64url, rawstd, std, and invalid.
	for _, tc := range [][]byte{
		raw1,
		[]byte(hex.EncodeToString(raw1)),
		[]byte(base64.RawURLEncoding.EncodeToString(raw1)),
		[]byte(base64.URLEncoding.EncodeToString(raw1)),
		[]byte(base64.RawStdEncoding.EncodeToString(raw1)),
		[]byte(base64.StdEncoding.EncodeToString(raw1)),
	} {
		if parsed, err := ParseMasterKey(tc); err != nil || len(parsed) != MasterKeySize {
			t.Fatalf("ParseMasterKey failed: %v", err)
		}
	}
	if _, err := ParseMasterKey([]byte("too-short")); !errors.Is(err, ErrInvalidMasterKey) {
		t.Fatalf("expected ErrInvalidMasterKey, got %v", err)
	}

	// Vault error branches: derive, HMAC, encrypt, decrypt, reencrypt.
	vOld, err := NewVault(VaultConfig{MasterKey: hex.EncodeToString(raw1)})
	if err != nil {
		t.Fatal(err)
	}
	vNew, err := NewVault(VaultConfig{
		MasterKey:     hex.EncodeToString(raw2),
		MasterKeyPrev: hex.EncodeToString(raw1),
	})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := vNew.DeriveKey("  ", 32); !errors.Is(err, ErrEmptyDomain) {
		t.Fatalf("empty domain DeriveKey expected ErrEmptyDomain, got %v", err)
	}
	if _, err := vNew.DeriveKey("d", 0); err == nil {
		t.Fatalf("non-positive length DeriveKey must fail")
	}
	if _, err := vNew.DeriveKeyByKID("unknown-kid", "d", 32); !errors.Is(err, ErrUnknownKeyID) {
		t.Fatalf("unknown KID expected ErrUnknownKeyID, got %v", err)
	}

	if _, err := vNew.HMACSign(" ", []byte("hi")); !errors.Is(err, ErrEmptyDomain) {
		t.Fatalf("empty domain HMACSign expected ErrEmptyDomain, got %v", err)
	}
	tagOld, err := vOld.HMACSign("webhook:v1", []byte("msg"))
	if err != nil {
		t.Fatal(err)
	}
	if !vNew.HMACVerify("webhook:v1", []byte("msg"), tagOld) {
		t.Fatalf("HMACVerify must accept previous key tag")
	}
	if vNew.HMACVerify("webhook:v1", []byte("msg"), []byte("short")) || vNew.HMACVerify("", []byte("msg"), tagOld) || vNew.HMACVerify("webhook:v1", []byte("tampered"), tagOld) {
		t.Fatalf("HMACVerify must reject invalid/tampered/empty-domain tags")
	}

	aad := TenantRowAAD("org-1", "t", "1", "c")
	if _, err := vNew.Encrypt("d", []byte("p"), nil); !errors.Is(err, ErrEmptyAAD) {
		t.Fatalf("Encrypt empty AAD: %v", err)
	}
	if _, err := vNew.Encrypt(" ", []byte("p"), aad); !errors.Is(err, ErrEmptyDomain) {
		t.Fatalf("Encrypt empty domain: %v", err)
	}
	if _, err := vNew.Decrypt("d", "enc:v1:abc:def", nil); !errors.Is(err, ErrEmptyAAD) {
		t.Fatalf("Decrypt empty AAD: %v", err)
	}
	for _, badCT := range []string{
		"badprefix",
		CiphertextPrefix + "nocolon",
		CiphertextPrefix + ":emptykid",
		CiphertextPrefix + "kid:**invalid-b64**",
		CiphertextPrefix + vNew.PrimaryKeyID() + ":" + base64.RawURLEncoding.EncodeToString([]byte("short")),
	} {
		if _, err := vNew.Decrypt(DomainSecrets, badCT, aad); !errors.Is(err, ErrInvalidCiphertext) {
			t.Fatalf("Decrypt(%q) expected ErrInvalidCiphertext, got %v", badCT, err)
		}
	}
	if _, err := vNew.Decrypt(DomainSecrets, CiphertextPrefix+"deadbeefdead:"+base64.RawURLEncoding.EncodeToString(make([]byte, 40)), aad); !errors.Is(err, ErrUnknownKeyID) {
		t.Fatalf("Decrypt unknown KID expected ErrUnknownKeyID, got %v", err)
	}

	// Reencrypt: empty AAD, invalid ct, wrong AAD, already-primary (changed=false), rotated (changed=true).
	ctOld, err := vOld.EncryptSecret([]byte("secret-val"), aad)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := vNew.Reencrypt(DomainSecrets, ctOld, nil); !errors.Is(err, ErrEmptyAAD) {
		t.Fatalf("Reencrypt empty AAD: %v", err)
	}
	if _, _, err := vNew.Reencrypt(DomainSecrets, "bad", aad); !errors.Is(err, ErrInvalidCiphertext) {
		t.Fatalf("Reencrypt bad ct: %v", err)
	}
	if _, _, err := vNew.Reencrypt(DomainSecrets, ctOld, []byte("wrong-aad")); !errors.Is(err, ErrDecryptFailed) {
		t.Fatalf("Reencrypt wrong AAD: %v", err)
	}
	rotCT, changed, err := vNew.Reencrypt(DomainSecrets, ctOld, aad)
	if err != nil || !changed || rotCT == ctOld {
		t.Fatalf("Reencrypt from prev key failed: changed=%v err=%v", changed, err)
	}
	sameCT, changed2, err := vNew.Reencrypt(DomainSecrets, rotCT, aad)
	if err != nil || changed2 || sameCT != rotCT {
		t.Fatalf("Reencrypt already-primary should be no-op: changed=%v err=%v", changed2, err)
	}

	// Key file security checks & loadOrCreateKeyFile.
	if runtime.GOOS != "windows" {
		dir := t.TempDir()
		keyPath := filepath.Join(dir, "sub", ".master.key")
		k1, err := loadOrCreateKeyFile(keyPath)
		if err != nil || len(k1) != MasterKeySize {
			t.Fatalf("loadOrCreateKeyFile create: %v", err)
		}
		k2, err := loadOrCreateKeyFile(keyPath)
		if err != nil || string(k1) != string(k2) {
			t.Fatalf("loadOrCreateKeyFile reload mismatch: %v", err)
		}

		// Overly permissive mode 0644 must be rejected with ErrInsecureMasterKey.
		badModePath := filepath.Join(dir, "loose.key")
		_ = os.WriteFile(badModePath, []byte(hex.EncodeToString(raw1)), 0o644)
		if _, err := readVerifiedKeyFile(badModePath); !errors.Is(err, ErrInsecureMasterKey) {
			t.Fatalf("0644 key file expected ErrInsecureMasterKey, got %v", err)
		}

		// Symlink must be rejected with ErrInsecureMasterKey.
		symPath := filepath.Join(dir, "link.key")
		_ = os.Symlink(keyPath, symPath)
		if _, err := readVerifiedKeyFile(symPath); !errors.Is(err, ErrInsecureMasterKey) {
			t.Fatalf("symlink key file expected ErrInsecureMasterKey, got %v", err)
		}
	}
}
