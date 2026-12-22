package netsec

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func TestPolicy_PermanentMetadataAndSpecialBlocks(t *testing.T) {
	// Even with both AllowPrivateLocal and AllowPrivateLAN enabled, metadata / link-local / unspecified MUST be blocked.
	permissive := Policy{
		AllowPrivateLocal: true,
		AllowPrivateLAN:   true,
	}

	blockedIPs := []string{
		"169.254.169.254",
		"169.254.170.2",
		"169.254.0.1",
		"169.254.255.254",
		"fe80::1",
		"fe80::1%en0",
		"febf::dead:beef",
		"fd00:ec2::254",
		"100.100.100.200", // Alibaba Cloud ECS metadata inside 100.64.0.0/10
		"0.0.0.0",
		"0.1.2.3",
		"::",
		"::ffff:169.254.169.254",
		"::ffff:0.0.0.0",
		"::ffff:100.100.100.200",
		"224.0.0.1",
		"ff02::1",
		"255.255.255.255",
	}

	for _, raw := range blockedIPs {
		addr := netip.MustParseAddr(raw)
		err := permissive.ValidateAddr(addr)
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("expected ErrSSRFBlocked for %s even under permissive policy, got %v", raw, err)
		}
	}

	blockedHosts := []string{
		"http://metadata.google.internal/computeMetadata/v1/",
		"https://metadata.goog/computeMetadata/v1/",
		"http://sub.metadata.google.internal./v1",
		"http://metadata/latest/meta-data/",
		"http://instance-data/latest/meta-data/",
		"http://169.254.169.254/latest/meta-data/",
		"http://[fd00:ec2::254]/latest/meta-data/",
		"http://[fe80::1]/",
		"http://0.0.0.0:80/",
		"http://[::]:80/",
	}
	for _, rawURL := range blockedHosts {
		_, err := permissive.ValidateURL(rawURL)
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("ValidateURL(%q) expected ErrSSRFBlocked, got %v", rawURL, err)
		}
	}
}

func TestPolicy_TieredLoopbackPrivateAndTailnet(t *testing.T) {
	cloudStrict := PolicyForProvider(false, false, 8080)
	cloudWithLAN := PolicyForProvider(false, true, 8080)
	localProvider := PolicyForProvider(true, false, 8080)

	cases := []struct {
		name      string
		policy    Policy
		ip        string
		port      int
		wantBlock bool
	}{
		// Public IPs always allowed
		{"cloud strict allows public ipv4", cloudStrict, "1.1.1.1", 443, false},
		{"cloud strict allows public ipv6", cloudStrict, "2606:4700:4700::1111", 443, false},
		{"cloud strict allows public port 8080", cloudStrict, "93.184.216.34", 8080, false},

		// is_local=false, allowPrivateLAN=false -> blocks loopback, RFC1918, ULA, Tailnet
		{"cloud strict blocks loopback ipv4", cloudStrict, "127.0.0.1", 11434, true},
		{"cloud strict blocks loopback ipv4-mapped", cloudStrict, "::ffff:127.0.0.1", 11434, true},
		{"cloud strict blocks loopback ipv6", cloudStrict, "::1", 11434, true},
		{"cloud strict blocks rfc1918 10/8", cloudStrict, "10.0.0.5", 8000, true},
		{"cloud strict blocks rfc1918 172.16/12", cloudStrict, "172.16.0.10", 8000, true},
		{"cloud strict blocks rfc1918 192.168/16", cloudStrict, "192.168.1.20", 8000, true},
		{"cloud strict blocks ipv6 ula", cloudStrict, "fd12:3456:789a::1", 8000, true},
		{"cloud strict blocks tailnet cgnat", cloudStrict, "100.64.0.10", 11434, true},

		// is_local=false, allowPrivateLAN=true -> allows RFC1918/ULA/Tailnet, still blocks loopback & blocked port
		{"cloud+lan blocks loopback ipv4", cloudWithLAN, "127.0.0.1", 11434, true},
		{"cloud+lan blocks loopback ipv6", cloudWithLAN, "::1", 11434, true},
		{"cloud+lan allows rfc1918 10/8", cloudWithLAN, "10.0.0.5", 8000, false},
		{"cloud+lan allows rfc1918 172.16/12", cloudWithLAN, "172.16.0.10", 8000, false},
		{"cloud+lan allows rfc1918 192.168/16", cloudWithLAN, "192.168.1.20", 8000, false},
		{"cloud+lan allows ipv6 ula", cloudWithLAN, "fc00::1", 8000, false},
		{"cloud+lan allows tailnet cgnat", cloudWithLAN, "100.100.1.5", 11434, false},
		{"cloud+lan blocks self port on private ip", cloudWithLAN, "192.168.1.20", 8080, true},
		{"cloud+lan still blocks aliyun meta in 100.64/10", cloudWithLAN, "100.100.100.200", 80, true},

		// is_local=true -> allows loopback, RFC1918, ULA, Tailnet; still blocks BlockedPorts & metadata
		{"local allows loopback ipv4", localProvider, "127.0.0.1", 11434, false},
		{"local allows loopback ipv6", localProvider, "::1", 11434, false},
		{"local allows rfc1918", localProvider, "192.168.1.50", 11434, false},
		{"local allows tailnet", localProvider, "100.64.10.2", 11434, false},
		{"local blocks self-loop port on loopback", localProvider, "127.0.0.1", 8080, true},
		{"local blocks self-loop port on ipv6 loopback", localProvider, "::1", 8080, true},
		{"local blocks self-loop port on private lan", localProvider, "10.0.0.8", 8080, true},
		{"local still blocks aws ipv6 metadata", localProvider, "fd00:ec2::254", 80, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := tc.policy.ValidateIPPort(netip.MustParseAddr(tc.ip), tc.port)
			if tc.wantBlock {
				if !errors.Is(err, ErrSSRFBlocked) {
					t.Fatalf("expected ErrSSRFBlocked, got %v", err)
				}
			} else if err != nil {
				t.Fatalf("expected allowed, got %v", err)
			}
		})
	}
}

func TestSafeDialContext_DNSRebindingAndSelfLoopProtection(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("pong"))
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse httptest url: %v", err)
	}
	srvPort, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatalf("parse port: %v", err)
	}

	t.Run("dns_resolving_to_metadata_blocked_even_when_local", func(t *testing.T) {
		dial := SafeDialContext(Policy{
			AllowPrivateLocal: true,
			AllowPrivateLAN:   true,
			LookupNetIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
			},
		})
		conn, err := dial(context.Background(), "tcp", "rebind.example.com:80")
		if conn != nil {
			_ = conn.Close()
		}
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked for DNS -> 169.254.169.254, got %v", err)
		}
	})

	t.Run("dns_resolving_to_mixed_public_and_private_blocked", func(t *testing.T) {
		dial := SafeDialContext(Policy{
			AllowPrivateLocal: false,
			AllowPrivateLAN:   false,
			LookupNetIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
				return []netip.Addr{
					netip.MustParseAddr("93.184.216.34"),
					netip.MustParseAddr("10.0.0.1"),
				}, nil
			},
		})
		conn, err := dial(context.Background(), "tcp", "mixed.example.com:443")
		if conn != nil {
			_ = conn.Close()
		}
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked for mixed DNS answer, got %v", err)
		}
	})

	t.Run("dns_resolving_to_loopback_blocked_when_not_local", func(t *testing.T) {
		client := NewSafeHTTPClient(Policy{
			AllowPrivateLocal: false,
			LookupNetIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			},
		}, 5*time.Second)

		resp, err := client.Get(fmt.Sprintf("http://local-rebind.example.com:%d/", srvPort))
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked when DNS resolves to 127.0.0.1 under is_local=false, got %v", err)
		}
	})

	t.Run("local_policy_blocks_self_listen_port_prevents_self_loop", func(t *testing.T) {
		client := NewSafeHTTPClient(Policy{
			AllowPrivateLocal: true,
			BlockedPorts:      []int{srvPort},
		}, 5*time.Second)

		resp, err := client.Get(srv.URL)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked for BlockedPorts=%d, got %v", srvPort, err)
		}
	})

	t.Run("local_policy_allows_valid_loopback_via_dns", func(t *testing.T) {
		client := NewSafeHTTPClient(Policy{
			AllowPrivateLocal: true,
			BlockedPorts:      []int{srvPort + 1},
			LookupNetIP: func(ctx context.Context, network, host string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			},
		}, 5*time.Second)

		resp, err := client.Get(fmt.Sprintf("http://ollama.internal:%d/", srvPort))
		if err != nil {
			t.Fatalf("expected request to succeed, got %v", err)
		}
		defer resp.Body.Close()
		body, err := ReadBodyCapped(resp.Body, 1024)
		if err != nil {
			t.Fatalf("ReadBodyCapped: %v", err)
		}
		if string(body) != "pong" {
			t.Fatalf("body = %q, want %q", string(body), "pong")
		}
	})
}

func TestSameOriginCheckRedirect(t *testing.T) {
	var targetHits atomic.Int32
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("leaked"))
	}))
	defer targetSrv.Close()

	originSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cross-origin":
			http.Redirect(w, r, targetSrv.URL+"/steal", http.StatusFound)
		case "/hop-1":
			http.Redirect(w, r, "/hop-2", http.StatusFound)
		case "/hop-2":
			http.Redirect(w, r, "/hop-3", http.StatusTemporaryRedirect)
		case "/hop-3":
			http.Redirect(w, r, "/hop-4", http.StatusFound)
		case "/hop-4":
			http.Redirect(w, r, "/hop-5", http.StatusFound)
		case "/hop-5":
			http.Redirect(w, r, "/final", http.StatusFound)
		case "/too-many-0":
			http.Redirect(w, r, "/hop-1", http.StatusFound)
		case "/final":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("same-origin-ok"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer originSrv.Close()

	client := NewSafeHTTPClient(Policy{AllowPrivateLocal: true}, 5*time.Second)

	t.Run("cross_origin_302_blocked_without_sending_headers", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, originSrv.URL+"/cross-origin", nil)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("x-api-key", "sk-secret-do-not-leak")

		resp, err := client.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrCrossOriginRedirect) {
			t.Fatalf("expected ErrCrossOriginRedirect, got %v", err)
		}
		if targetHits.Load() != 0 {
			t.Fatalf("cross-origin target should never be contacted, hits=%d", targetHits.Load())
		}
	})

	t.Run("same_origin_5_hops_allowed", func(t *testing.T) {
		resp, err := client.Get(originSrv.URL + "/hop-1")
		if err != nil {
			t.Fatalf("expected 5 same-origin hops to succeed, got %v", err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("read body: %v", err)
		}
		if string(body) != "same-origin-ok" {
			t.Fatalf("body = %q, want %q", string(body), "same-origin-ok")
		}
	})

	t.Run("same_origin_6_hops_blocked_by_max_hops", func(t *testing.T) {
		resp, err := client.Get(originSrv.URL + "/too-many-0")
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrTooManyRedirects) {
			t.Fatalf("expected ErrTooManyRedirects on 6th hop, got %v", err)
		}
	})

	t.Run("same_origin_helper_default_ports_and_scheme_downgrade", func(t *testing.T) {
		mustURL := func(raw string) *url.URL {
			u, err := url.Parse(raw)
			if err != nil {
				t.Fatalf("parse %q: %v", raw, err)
			}
			return u
		}
		if !SameOrigin(mustURL("https://api.example.com/v1"), mustURL("https://API.EXAMPLE.COM:443/v2")) {
			t.Fatal("expected explicit :443 and implicit https to be same origin")
		}
		if !SameOrigin(mustURL("http://example.com/a"), mustURL("http://example.com.:80/b")) {
			t.Fatal("expected trailing dot and explicit :80 to be same origin")
		}
		if SameOrigin(mustURL("https://api.example.com/v1"), mustURL("http://api.example.com/v1")) {
			t.Fatal("expected https -> http downgrade to be cross-origin")
		}
		if SameOrigin(mustURL("https://api.example.com:443/v1"), mustURL("https://api.example.com:8443/v1")) {
			t.Fatal("expected port change to be cross-origin")
		}
	})
}

type countingZeroReader struct {
	remaining int64
	readBytes int64
}

func (r *countingZeroReader) Read(p []byte) (int, error) {
	if r.remaining <= 0 {
		return 0, io.EOF
	}
	n := int64(len(p))
	if n > r.remaining {
		n = r.remaining
	}
	for i := int64(0); i < n; i++ {
		p[i] = 'a'
	}
	r.remaining -= n
	r.readBytes += n
	return int(n), nil
}

func TestReadBodyCapped(t *testing.T) {
	t.Run("exact_limit_succeeds", func(t *testing.T) {
		payload := bytes.Repeat([]byte("x"), 1024)
		got, err := ReadBodyCapped(bytes.NewReader(payload), 1024)
		if err != nil {
			t.Fatalf("expected nil err at exact cap, got %v", err)
		}
		if !bytes.Equal(got, payload) {
			t.Fatalf("got %d bytes, want %d", len(got), len(payload))
		}
	})

	t.Run("exceeds_limit_stops_streaming_and_returns_sentinel", func(t *testing.T) {
		src := &countingZeroReader{remaining: 10 << 20} // 10 MiB stream
		const capBytes int64 = 4096

		got, err := ReadBodyCapped(src, capBytes)
		if !errors.Is(err, ErrBodyTooLarge) {
			t.Fatalf("expected ErrBodyTooLarge, got %v", err)
		}
		if int64(len(got)) != capBytes {
			t.Fatalf("returned truncated len = %d, want %d", len(got), capBytes)
		}
		if src.readBytes > capBytes+1 {
			t.Fatalf("reader consumed %d bytes, expected streaming stop at <= %d", src.readBytes, capBytes+1)
		}
	})

	t.Run("negative_cap_rejected", func(t *testing.T) {
		_, err := ReadBodyCapped(bytes.NewReader([]byte("a")), -1)
		if !errors.Is(err, ErrBodyTooLarge) {
			t.Fatalf("expected ErrBodyTooLarge for negative cap, got %v", err)
		}
	})
}

func TestParseListenPortAndValidateURL(t *testing.T) {
	if got := ParseListenPort("8080"); got != 8080 {
		t.Fatalf("ParseListenPort(8080) = %d, want 8080", got)
	}
	if got := ParseListenPort(":8080"); got != 8080 {
		t.Fatalf("ParseListenPort(:8080) = %d, want 8080", got)
	}
	if got := ParseListenPort("127.0.0.1:9090"); got != 9090 {
		t.Fatalf("ParseListenPort(127.0.0.1:9090) = %d, want 9090", got)
	}
	if got := ParseListenPort("invalid"); got != 0 {
		t.Fatalf("ParseListenPort(invalid) = %d, want 0", got)
	}

	p := Policy{}
	for _, bad := range []string{"", "ftp://example.com", "https://user:pass@api.example.com", "https:///no-host"} {
		if _, err := p.ValidateURL(bad); !errors.Is(err, ErrInvalidURL) {
			t.Errorf("ValidateURL(%q) expected ErrInvalidURL, got %v", bad, err)
		}
	}
	if _, err := p.ValidateURL("http://localhost:11434"); !errors.Is(err, ErrSSRFBlocked) {
		t.Errorf("expected ErrSSRFBlocked for localhost when AllowPrivateLocal=false, got %v", err)
	}
	localP := PolicyForProvider(true, false, 8080)
	if _, err := localP.ValidateURL("http://localhost:8080/gateway"); !errors.Is(err, ErrSSRFBlocked) {
		t.Errorf("expected ErrSSRFBlocked for localhost:8080 when blocked, got %v", err)
	}
	if _, err := localP.ValidateURL("http://localhost:11434/v1"); err != nil {
		t.Errorf("expected localhost:11434 allowed for local policy, got %v", err)
	}
}

func TestNetsecStdlibOnlyLookupNetworkHelper(t *testing.T) {
	// Sanity-check lookupNetworkForDial mapping and IsSSRFBlocked helper.
	if lookupNetworkForDial("tcp4") != "ip4" || lookupNetworkForDial("tcp6") != "ip6" || lookupNetworkForDial("tcp") != "ip" {
		t.Fatal("unexpected lookupNetworkForDial mapping")
	}
	if !IsSSRFBlocked(fmt.Errorf("wrapped: %w", ErrSSRFBlocked)) {
		t.Fatal("IsSSRFBlocked failed on wrapped ErrSSRFBlocked")
	}
	if IsSSRFBlocked(net.ErrClosed) {
		t.Fatal("IsSSRFBlocked matched unrelated error")
	}
}
