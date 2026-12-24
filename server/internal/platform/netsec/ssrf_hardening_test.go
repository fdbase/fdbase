package netsec

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"
)

func TestPolicy_Issue11_PermanentNAT64AndSpecialRanges(t *testing.T) {
	permissive := Policy{
		AllowPrivateLocal: true,
		AllowPrivateLAN:   true,
	}

	blocked := []string{
		"64:ff9b::a9fe:a9fe",     // RFC 6052 NAT64 -> 169.254.169.254
		"64:ff9b::7f00:1",        // RFC 6052 NAT64 -> 127.0.0.1
		"64:ff9b:1::a9fe:a9fe",   // RFC 8215 local-use NAT64
		"fec0::1",                // RFC 3879 deprecated IPv6 site-local
		"::169.254.169.254",      // RFC 4291 deprecated IPv4-compatible IPv6 (::/96)
		"192.0.0.1",              // RFC 6890 IETF protocol assignments
		"198.18.0.1",             // RFC 2544 benchmarking
		"198.19.255.254",         // RFC 2544 benchmarking upper bound
	}
	for _, raw := range blocked {
		addr := netip.MustParseAddr(raw)
		if err := permissive.ValidateAddr(addr); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("expected ErrSSRFBlocked for %s, got %v", raw, err)
		}
	}

	// Ensure IPv6 loopback ::1 is NOT accidentally blocked by ::/96 when loopback is allowed.
	if err := permissive.ValidateAddr(netip.MustParseAddr("::1")); err != nil {
		t.Fatalf("expected ::1 allowed under AllowPrivateLocal=true, got %v", err)
	}
}

func TestPolicy_Issue11_DisableProxyBlocksHTTPProxyBypass(t *testing.T) {
	var proxyHits atomic.Int32
	evilProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("proxied-secret-imds"))
	}))
	defer evilProxy.Close()

	t.Setenv("HTTP_PROXY", evilProxy.URL)
	t.Setenv("http_proxy", evilProxy.URL)
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")

	cases := []struct {
		name   string
		policy Policy
	}{
		{"PolicyForProvider", PolicyForProvider(false, false)},
		{"PolicyForProviderLocal", PolicyForProvider(true, false)},
		{"DefaultSafeClient", Policy{AllowLoopback: true}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tr := NewSafeTransport(tc.policy)
			if tr.Proxy != nil {
				t.Fatalf("expected SafeTransport.Proxy to be nil to prevent HTTP_PROXY SSRF bypass")
			}
			client := NewSafeHTTPClient(tc.policy, 2*time.Second)
			resp, err := client.Get("http://169.254.169.254/latest/meta-data/")
			if resp != nil {
				_ = resp.Body.Close()
			}
			if !errors.Is(err, ErrSSRFBlocked) {
				t.Fatalf("expected ErrSSRFBlocked despite HTTP_PROXY, got resp=%v err=%v", resp, err)
			}
			if proxyHits.Load() != 0 {
				t.Fatalf("HTTP_PROXY bypass: evil proxy received %d hits", proxyHits.Load())
			}
		})
	}
}

func TestPolicy_Issue11_LocalProviderRejectsPublicIPs(t *testing.T) {
	localPolicy := PolicyForProvider(true, false, 8080)

	publicIPs := []string{
		"1.1.1.1",
		"8.8.8.8",
		"93.184.216.34",
		"2606:4700:4700::1111",
	}
	for _, raw := range publicIPs {
		if err := localPolicy.ValidateIPPort(netip.MustParseAddr(raw), 443); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("is_local=true MUST block public IP %s, got %v", raw, err)
		}
	}

	// DNS resolving to a public IP must also be blocked by SafeDialContext when is_local=true.
	localPolicy.LookupNetIP = func(_ context.Context, _, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("104.18.7.192")}, nil
	}
	dial := SafeDialContext(localPolicy)
	conn, err := dial(context.Background(), "tcp", "api.openai.com:443")
	if conn != nil {
		_ = conn.Close()
	}
	if !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("is_local=true SafeDialContext must reject api.openai.com public IP, got %v", err)
	}
}

func TestPolicy_Issue84_Permanent6to4AndTeredo(t *testing.T) {
	permissive := Policy{
		AllowPrivateLocal: true,
		AllowPrivateLAN:   true,
		AllowLoopback:     true,
	}

	blocked := []string{
		"2002::1",                                 // 6to4 base
		"2002:7f00:0001::1",                       // 6to4 embedding 127.0.0.1
		"2002:a9fe:a9fe::1",                       // 6to4 embedding 169.254.169.254
		"2002:0a00:0001::1",                       // 6to4 embedding 10.0.0.1
		"2001::1",                                 // Teredo base (2001:0000::/32)
		"2001:0000:4136:e378:8000:63bf:3fff:fdd2", // Teredo tunnel address
	}
	for _, raw := range blocked {
		addr := netip.MustParseAddr(raw)
		if err := permissive.ValidateAddr(addr); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("expected ErrSSRFBlocked for %s, got %v", raw, err)
		}
		if _, err := permissive.ValidateURL("http://[" + raw + "]/meta"); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("expected ValidateURL ErrSSRFBlocked for %s, got %v", raw, err)
		}
	}

	// Legitimate public IPv6 outside 2001::/32 and 2002::/16 must remain allowed.
	publicPolicy := Policy{DisableProxy: true}
	for _, okIP := range []string{"2001:4860:4860::8888", "2606:4700:4700::1111"} {
		if err := publicPolicy.ValidateAddr(netip.MustParseAddr(okIP)); err != nil {
			t.Errorf("expected legitimate public IPv6 %s to be allowed, got %v", okIP, err)
		}
	}
}
