package crypto

import (
	"testing"
	"time"
)

func BenchmarkRowAAD(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		_ = RowAAD("model_providers", "00000000-0000-0000-0000-000000000001", "api_key_enc")
	}
}

func BenchmarkTenantRowAAD(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		_ = TenantRowAAD("00000000-0000-0000-0000-000000000010", "model_providers", "00000000-0000-0000-0000-000000000001", "api_key_enc")
	}
}

func BenchmarkVaultEncrypt(b *testing.B) {
	v, err := NewVault(VaultConfig{
		MasterKey:  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		DisableEnv: true,
	})
	if err != nil {
		b.Fatal(err)
	}
	plaintext := []byte("sk-proj-example-secret-api-key-1234567890abcdef")
	aad := TenantRowAAD("00000000-0000-0000-0000-000000000010", "model_providers", "prov-1", "api_key_enc")
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := v.EncryptSecret(plaintext, aad); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkVaultDecrypt(b *testing.B) {
	v, err := NewVault(VaultConfig{
		MasterKey:  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		DisableEnv: true,
	})
	if err != nil {
		b.Fatal(err)
	}
	plaintext := []byte("sk-proj-example-secret-api-key-1234567890abcdef")
	aad := TenantRowAAD("00000000-0000-0000-0000-000000000010", "model_providers", "prov-1", "api_key_enc")
	ct, err := v.EncryptSecret(plaintext, aad)
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := v.DecryptSecret(ct, aad); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkVaultHMACVerify(b *testing.B) {
	v, err := NewVault(VaultConfig{
		MasterKey:  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		DisableEnv: true,
	})
	if err != nil {
		b.Fatal(err)
	}
	data := []byte(`{"event":"run.completed","run_id":"run-123"}`)
	tag, err := v.HMACSign(DomainAppHMAC, data)
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if !v.HMACVerify(DomainAppHMAC, data, tag) {
			b.Fatal("verify failed")
		}
	}
}

func BenchmarkSignWebhookHMAC(b *testing.B) {
	body := []byte(`{"id":"evt_123","type":"approval.decided","data":{"status":"approved"}}`)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		_ = SignWebhookHMAC("whsec_benchmark_secret_key", "1700000000", body, "sha256=")
	}
}

func BenchmarkVerifyWebhookHMAC(b *testing.B) {
	body := []byte(`{"id":"evt_123","type":"approval.decided","data":{"status":"approved"}}`)
	now := time.Unix(1700000010, 0).UTC()
	sig := SignWebhookHMAC("whsec_benchmark_secret_key", "1700000000", body, "sha256=")
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if err := VerifyWebhookHMAC("whsec_benchmark_secret_key", "1700000000", sig, body, "sha256=", false, now, 5*time.Minute); err != nil {
			b.Fatal(err)
		}
	}
}
