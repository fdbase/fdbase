package netsec

import (
	"net/netip"
	"net/url"
	"testing"
)

func BenchmarkValidateIPPort_PublicIPv4(b *testing.B) {
	p := Policy{BlockedPorts: []int{8080}}
	addr := netip.MustParseAddr("93.184.216.34")
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if err := p.ValidateIPPort(addr, 443); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkValidateIPPort_PublicIPv6(b *testing.B) {
	p := Policy{BlockedPorts: []int{8080}}
	addr := netip.MustParseAddr("2606:2800:220:1:248:1893:25c8:1946")
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if err := p.ValidateIPPort(addr, 443); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkValidateIPPort_BlockedMetadata(b *testing.B) {
	p := Policy{AllowPrivateLocal: true, AllowPrivateLAN: true}
	addr := netip.MustParseAddr("169.254.169.254")
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if err := p.ValidateIPPort(addr, 80); err == nil {
			b.Fatal("expected blocked")
		}
	}
}

func BenchmarkParseIPOrObfuscated_Hostname(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if _, ok := ParseIPOrObfuscated("api.openai.com"); ok {
			b.Fatal("unexpected parse")
		}
	}
}

func BenchmarkParseIPOrObfuscated_ObfuscatedIPv4(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if _, ok := ParseIPOrObfuscated("0177.0.0.1"); !ok {
			b.Fatal("expected parse")
		}
	}
}

func BenchmarkValidateURL_PublicHost(b *testing.B) {
	p := PolicyForProvider(false, false, 8080)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := p.ValidateURL("https://api.openai.com/v1/chat/completions"); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSameOrigin(b *testing.B) {
	u1, _ := url.Parse("https://api.openai.com:443/v1/models")
	u2, _ := url.Parse("https://API.OPENAI.COM/v1/chat/completions")
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if !SameOrigin(u1, u2) {
			b.Fatal("expected same origin")
		}
	}
}
