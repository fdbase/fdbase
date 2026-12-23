package netsec

import (
	"net/netip"
	"net/url"
	"testing"
)

func TestOptimizedNetsecEdgeCases(t *testing.T) {
	// ParseIPOrObfuscated edge cases: invalid IPv6 with colon, >4 dotted parts, empty part, uppercase hostname.
	for _, host := range []string{"", "api.OPENAI.com.", "not:an:ipv6", "1.2.3.4.5", "1..2.3"} {
		if _, ok := ParseIPOrObfuscated(host); ok {
			t.Fatalf("ParseIPOrObfuscated(%q) unexpectedly succeeded", host)
		}
	}
	if addr, ok := ParseIPOrObfuscated("1.2.3."); !ok || addr.String() != "1.2.0.3" {
		t.Fatalf("expected 1.2.3. to normalize to 1.2.0.3, got (%v, %v)", addr, ok)
	}
	if addr, ok := ParseIPOrObfuscated("2001:db8::1"); !ok || addr.String() != "2001:db8::1" {
		t.Fatalf("expected valid IPv6 parse, got (%v, %v)", addr, ok)
	}
	if addr, ok := ParseIPOrObfuscated("0177.0.0.1"); !ok || addr.String() != "127.0.0.1" {
		t.Fatalf("expected 127.0.0.1, got (%v, %v)", addr, ok)
	}

	// effectiveURLPort edge cases (nil, uppercase HTTP, unsupported scheme).
	if _, err := effectiveURLPort(nil); err == nil {
		t.Fatalf("expected error for nil URL")
	}
	uHTTP, _ := url.Parse("HTTP://example.com/path")
	if port, err := effectiveURLPort(uHTTP); err != nil || port != 80 {
		t.Fatalf("expected port 80 for HTTP, got (%d, %v)", port, err)
	}
	uFTP, _ := url.Parse("ftp://example.com/path")
	if _, err := effectiveURLPort(uFTP); err == nil {
		t.Fatalf("expected error for ftp scheme")
	}

	// IPv6 permanent block branches (unspecified, link-local multicast, multicast, site-local, compat, NAT64).
	p := Policy{AllowPrivateLocal: true, AllowPrivateLAN: true}
	for _, raw := range []string{"::", "fe80::1", "fd00:ec2::254", "ff02::1", "ff0e::1", "64:ff9b::1.2.3.4", "64:ff9b:1::1", "fec0::1", "::1.2.3.4"} {
		if err := p.ValidateAddr(netip.MustParseAddr(raw)); err == nil {
			t.Fatalf("expected %s to be permanently blocked", raw)
		}
	}

	// SameOrigin mixed case, trailing dot, default ports, nil/invalid cases.
	u1, _ := url.Parse("HTTPS://API.Example.COM.:443/a")
	u2, _ := url.Parse("https://api.example.com/b")
	if !SameOrigin(u1, u2) {
		t.Fatalf("expected SameOrigin to match case-insensitively with default port")
	}
	u3, _ := url.Parse("http://api.example.com:80/a")
	if SameOrigin(u1, u3) {
		t.Fatalf("expected different schemes not to share origin")
	}
	if SameOrigin(nil, u1) {
		t.Fatalf("expected nil URL not to share origin")
	}
	if p := (Policy{MaxRedirects: 2, DialTimeout: 2, KeepAlive: 2}); p.effectiveMaxRedirects() != 2 || p.effectiveDialTimeout() != 2 || p.effectiveKeepAlive() != 2 {
		t.Fatalf("expected custom policy overrides to apply")
	}
}
