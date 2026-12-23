package crypto

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

func TestOptimizedCryptoEdgeCases(t *testing.T) {
	v, err := NewVault(VaultConfig{
		MasterKey:     "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		MasterKeyPrev: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
		DisableEnv:    true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// RowAAD & TenantRowAAD canonical formatting.
	if got := string(RowAAD("tbl", "id-1", "col")); got != "tbl:id-1:col" {
		t.Fatalf("RowAAD = %q", got)
	}
	if got := string(TenantRowAAD("org-1", "tbl", "id-1", "col")); got != "v2:org-1:tbl:id-1:col" {
		t.Fatalf("TenantRowAAD = %q", got)
	}

	// Large payload (> 64 KiB) bypasses buffer pool safely and round-trips cleanly.
	large := bytes.Repeat([]byte("A"), 70<<10)
	aad := TenantRowAAD("org-1", "secrets", "big-1", "val")
	ct, err := v.EncryptSecret(large, aad)
	if err != nil {
		t.Fatalf("Encrypt large failed: %v", err)
	}
	pt, err := v.DecryptSecret(ct, aad)
	if err != nil || !bytes.Equal(pt, large) {
		t.Fatalf("Decrypt large mismatch: err=%v len=%d", err, len(pt))
	}

	// DeriveKey returns defensive copy (mutating returned slice cannot corrupt cache).
	k1, err := v.DeriveKey(DomainSecrets, 32)
	if err != nil {
		t.Fatal(err)
	}
	orig0 := k1[0]
	k1[0] ^= 0xff
	k2, err := v.DeriveKey(DomainSecrets, 32)
	if err != nil || k2[0] != orig0 {
		t.Fatalf("DeriveKey cache corrupted by caller mutation")
	}

	// Non-32-byte key derivation & error paths.
	if k16, err := v.DeriveKey(DomainSecrets, 16); err != nil || len(k16) != 16 {
		t.Fatalf("DeriveKey(16) = (%d, %v)", len(k16), err)
	}
	if _, err := v.DeriveKey(DomainSecrets, 0); err == nil {
		t.Fatalf("expected error for non-positive key length")
	}
	if _, err := v.DeriveKey("   ", 32); err == nil {
		t.Fatalf("expected error for empty domain")
	}
	if v.HMACVerify("   ", []byte("x"), make([]byte, 32)) {
		t.Fatalf("expected empty domain HMACVerify to return false")
	}

	// HMACVerify with previous key.
	prevVault, err := NewVault(VaultConfig{
		MasterKey:  "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
		DisableEnv: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	prevTag, err := prevVault.HMACSign(DomainAppHMAC, []byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	if !v.HMACVerify(DomainAppHMAC, []byte("hello"), prevTag) {
		t.Fatalf("expected HMACVerify to accept previous key tag")
	}

	// SignWebhookHMAC & VerifyWebhookHMAC with long prefix (>32 bytes) and long timestamp (>32 bytes).
	longPrefix := strings.Repeat("p", 40) + "="
	longTS := "0000000000000000000000001700000000"
	sig := SignWebhookHMAC("secret", longTS, []byte("payload"), longPrefix)
	if !strings.HasPrefix(sig, longPrefix) {
		t.Fatalf("expected long prefix on signature: %q", sig)
	}
	if err := VerifyWebhookHMAC("secret", longTS, sig, []byte("payload"), longPrefix, false, time.Unix(1700000005, 0).UTC(), time.Minute); err != nil {
		t.Fatalf("VerifyWebhookHMAC long prefix/ts failed: %v", err)
	}
	if err := VerifyWebhookHMAC("secret", "1700000000", "short", []byte("payload"), "", false, time.Unix(1700000005, 0).UTC(), time.Minute); err != ErrWebhookInvalidSignature {
		t.Fatalf("expected ErrWebhookInvalidSignature for short hex, got %v", err)
	}
}
