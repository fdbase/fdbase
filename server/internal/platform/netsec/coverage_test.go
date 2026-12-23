package netsec

import (
	"context"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"testing"
)

func TestNetsecPolicyHelpersAndParsing(t *testing.T) {
	// PolicyForDraftProvider: local vs non-local, allowPrivateLAN, valid/invalid blocked ports.
	pLocal := PolicyForDraftProvider(true, false, 8080, 0, 70000, 5432)
	if !pLocal.AllowLoopback || !pLocal.LocalOnly || pLocal.AllowPrivateLAN || !pLocal.DisableProxy || len(pLocal.BlockedPorts) != 2 {
		t.Fatalf("unexpected local draft policy: %+v", pLocal)
	}
	pRemote := PolicyForDraftProvider(false, true, 22)
	if pRemote.AllowLoopback || pRemote.LocalOnly || !pRemote.AllowPrivateLAN || len(pRemote.BlockedPorts) != 1 {
		t.Fatalf("unexpected remote draft policy: %+v", pRemote)
	}

	// ParseListenPort edge cases.
	for _, tc := range []struct {
		in   string
		want int
	}{
		{"", 0},
		{"8080", 8080},
		{":9090", 9090},
		{"127.0.0.1:5435", 5435},
		{":0", 0},
		{"70000", 0},
		{"abc", 0},
		{":notaport", 0},
	} {
		if got := ParseListenPort(tc.in); got != tc.want {
			t.Fatalf("ParseListenPort(%q) = %d, want %d", tc.in, got, tc.want)
		}
	}

	// IsBlockedMetadataHost & IsLoopbackHost.
	if IsBlockedMetadataHost("") || !IsBlockedMetadataHost("sub.metadata.google.internal") || !IsBlockedMetadataHost("x.metadata.goog") || !IsBlockedMetadataHost("169.254.169.254") {
		t.Fatalf("unexpected IsBlockedMetadataHost behavior")
	}
	if !IsLoopbackHost("localhost") || !IsLoopbackHost("localhost.") || IsLoopbackHost("example.com") {
		t.Fatalf("unexpected IsLoopbackHost behavior")
	}

	// ParseIPOrObfuscated: 1/2/3/4-part valid & invalid forms.
	for _, tc := range []struct {
		in     string
		wantIP string
		ok     bool
	}{
		{"", "", false},
		{"1.2.3.4.5", "", false},
		{"127..1", "", false},
		{"not.an.ip", "", false},
		{"2130706433", "127.0.0.1", true},
		{"0x7f000001", "127.0.0.1", true},
		{"127.1", "127.0.0.1", true},
		{"256.1", "", false},
		{"127.0.1", "127.0.0.1", true},
		{"127.256.1", "", false},
		{"0177.0.0.1", "127.0.0.1", true},
		{"0177.0.0.256", "", false},
		{"::ffff:127.0.0.1", "127.0.0.1", true},
	} {
		addr, ok := ParseIPOrObfuscated(tc.in)
		if ok != tc.ok || (ok && addr.String() != tc.wantIP) {
			t.Fatalf("ParseIPOrObfuscated(%q) = (%v, %v), want (%q, %v)", tc.in, addr, ok, tc.wantIP, tc.ok)
		}
	}

	// ValidateIPPort with invalid netip.Addr{}.
	if err := (Policy{}).ValidateIPPort(netip.Addr{}, 80); !IsSSRFBlocked(err) {
		t.Fatalf("invalid netip.Addr must fail with ErrSSRFBlocked, got %v", err)
	}
	// Policy effective defaults & Transport with DisableProxy=false.
	pDef := Policy{}
	if pDef.effectiveMaxRedirects() != DefaultMaxRedirects || pDef.effectiveDialTimeout() != DefaultDialTimeout || pDef.effectiveKeepAlive() != DefaultKeepAlive {
		t.Fatalf("unexpected effective Policy defaults")
	}
	trProxy := NewSafeTransport(Policy{AllowProxy: true})
	if trProxy.Proxy == nil {
		t.Fatalf("expected non-nil Proxy when AllowProxy=true")
	}
	if _, err := (Policy{}).ValidateURL("https://example.com:99999/badport"); err == nil {
		t.Fatalf("expected invalid port error in ValidateURL")
	}
}

func TestNetsecDialerRedirectAndBodyCapping(t *testing.T) {
	// SameOrigin & formatOrigin.
	uHTTP80, _ := url.Parse("http://example.com:80/a")
	uHTTPDef, _ := url.Parse("http://example.com/b")
	uHTTPS, _ := url.Parse("https://example.com/a")
	uOtherHost, _ := url.Parse("http://other.example.com/a")
	uBadPort, _ := url.Parse("http://example.com:99999/a")

	if !SameOrigin(uHTTP80, uHTTPDef) {
		t.Fatalf("http:80 and http default must share origin")
	}
	if SameOrigin(nil, uHTTPDef) || SameOrigin(uHTTPDef, nil) || SameOrigin(uHTTPDef, uHTTPS) || SameOrigin(uHTTPDef, uOtherHost) || SameOrigin(uHTTPDef, uBadPort) {
		t.Fatalf("unexpected SameOrigin positive match")
	}
	if formatOrigin(nil) != "<nil>" || formatOrigin(uBadPort) != "http://example.com" || formatOrigin(uHTTPS) != "https://example.com:443" {
		t.Fatalf("unexpected formatOrigin outputs: nil=%q bad=%q https=%q", formatOrigin(nil), formatOrigin(uBadPort), formatOrigin(uHTTPS))
	}

	// SameOriginCheckRedirect.
	chk := SameOriginCheckRedirect(0) // defaults to DefaultMaxRedirects
	reqA, _ := http.NewRequest(http.MethodGet, "https://example.com/1", nil)
	reqB, _ := http.NewRequest(http.MethodGet, "https://example.com/2", nil)
	reqC, _ := http.NewRequest(http.MethodGet, "https://evil.example.com/2", nil)
	if err := chk(reqB, nil); err != nil {
		t.Fatalf("empty via must pass: %v", err)
	}
	if err := chk(reqB, []*http.Request{reqA}); err != nil {
		t.Fatalf("same-origin redirect must pass: %v", err)
	}
	if err := chk(reqC, []*http.Request{reqA}); !errors.Is(err, ErrCrossOriginRedirect) {
		t.Fatalf("cross-origin redirect expected ErrCrossOriginRedirect, got %v", err)
	}
	viaTooMany := make([]*http.Request, DefaultMaxRedirects+1)
	for i := range viaTooMany {
		viaTooMany[i] = reqA
	}
	if err := chk(reqB, viaTooMany); !errors.Is(err, ErrTooManyRedirects) {
		t.Fatalf("excessive redirects expected ErrTooManyRedirects, got %v", err)
	}

	// ReadBodyCapped edge cases.
	if b, err := ReadBodyCapped(nil, 10); err != nil || b != nil {
		t.Fatalf("nil reader ReadBodyCapped = (%v, %v)", b, err)
	}
	if _, err := ReadBodyCapped(strings.NewReader("abc"), -1); !errors.Is(err, ErrBodyTooLarge) {
		t.Fatalf("negative cap expected ErrBodyTooLarge, got %v", err)
	}
	if b, err := ReadBodyCapped(strings.NewReader("abcde"), 3); !errors.Is(err, ErrBodyTooLarge) || string(b) != "abc" {
		t.Fatalf("over cap expected ErrBodyTooLarge + first 3 bytes, got (%q, %v)", string(b), err)
	}
	if b, err := ReadBodyCapped(strings.NewReader("abc"), 3); err != nil || string(b) != "abc" {
		t.Fatalf("exact cap expected success, got (%q, %v)", string(b), err)
	}

	// SafeDialContext error paths: invalid host:port, invalid port, blocked IP via custom LookupNetIP.
	dial := SafeDialContext(Policy{
		LookupNetIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
			if host == "fail.resolve" {
				return nil, errors.New("dns down")
			}
			if host == "empty.resolve" {
				return nil, nil
			}
			return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
		},
	})
	ctx := context.Background()
	if _, err := dial(ctx, "tcp", "no-port-here"); err == nil {
		t.Fatalf("expected invalid address error")
	}
	if _, err := dial(ctx, "tcp", "example.com:99999"); err == nil {
		t.Fatalf("expected invalid port error")
	}
	if _, err := dial(ctx, "tcp", "fail.resolve:443"); err == nil {
		t.Fatalf("expected dns error")
	}
	if _, err := dial(ctx, "tcp", "empty.resolve:443"); err == nil {
		t.Fatalf("expected empty resolution error")
	}
	if _, err := dial(ctx, "tcp", "meta.example:80"); !IsSSRFBlocked(err) {
		t.Fatalf("expected SSRF block for resolved metadata IP, got %v", err)
	}
}
