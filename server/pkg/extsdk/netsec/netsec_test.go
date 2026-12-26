package netsec

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestIsForbiddenIPAndHost(t *testing.T) {
	forbiddenIPs := []string{
		"127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1",
		"169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
		"::1", "fe80::1", "fc00::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:169.254.169.254",
	}
	for _, raw := range forbiddenIPs {
		ip := netip.MustParseAddr(raw)
		if !IsForbiddenIP(ip) {
			t.Errorf("expected IP %s to be forbidden", raw)
		}
	}
	allowedIPs := []string{"1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"}
	for _, raw := range allowedIPs {
		ip := netip.MustParseAddr(raw)
		if IsForbiddenIP(ip) {
			t.Errorf("expected public IP %s to be allowed", raw)
		}
	}

	forbiddenHosts := []string{"localhost", "sub.localhost", "metadata.google.internal", "svc.internal", "printer.local", "169.254.169.254", "127.0.0.1"}
	for _, h := range forbiddenHosts {
		if !IsForbiddenHost(h) {
			t.Errorf("expected host %q to be forbidden", h)
		}
	}
	if IsForbiddenHost("api.github.com") {
		t.Error("expected api.github.com to be allowed")
	}
}

func TestSafeDialContext_ProxyExemptAndDNSRebindingBlocked(t *testing.T) {
	// 1. Proxy on loopback MUST be exempted so CONNECT proxy never deadlocks!
	proxyURL, _ := url.Parse("http://127.0.0.1:18080")
	var dialedAddrs []string
	dial := SafeDialContext(DialOptions{
		ProxyURL:        proxyURL,
		DisableEnvProxy: true,
		AllowDomains:    []string{"api.notion.com", "*.slack.com"},
		LookupIPAddr: func(_ context.Context, host string) ([]net.IPAddr, error) {
			switch host {
			case "api.notion.com":
				return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
			case "rebind.slack.com":
				// DNS rebinding returns one public + one IMDS IP -> MUST reject!
				return []net.IPAddr{
					{IP: net.ParseIP("93.184.216.34")},
					{IP: net.ParseIP("169.254.169.254")},
				}, nil
			default:
				return nil, errors.New("nxdomain")
			}
		},
		BaseDialContext: func(_ context.Context, _ string, addr string) (net.Conn, error) {
			dialedAddrs = append(dialedAddrs, addr)
			c1, c2 := net.Pipe()
			_ = c2.Close()
			return c1, nil
		},
	})

	// Proxy dial succeeds despite 127.0.0.1!
	conn, err := dial(context.Background(), "tcp", "127.0.0.1:18080")
	if err != nil {
		t.Fatalf("expected configured proxy dial to succeed, got %v", err)
	}
	_ = conn.Close()

	// Unconfigured loopback port is STILL blocked!
	if _, err := dial(context.Background(), "tcp", "127.0.0.1:8080"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected non-proxy loopback to be blocked, got %v", err)
	}

	// Direct dial to allowed public domain pins to resolved IP!
	conn, err = dial(context.Background(), "tcp", "api.notion.com:443")
	if err != nil {
		t.Fatalf("expected api.notion.com dial to succeed, got %v", err)
	}
	_ = conn.Close()
	if dialedAddrs[len(dialedAddrs)-1] != "93.184.216.34:443" {
		t.Fatalf("expected pinned IP dial 93.184.216.34:443, got %q", dialedAddrs[len(dialedAddrs)-1])
	}

	// DNS rebinding to IMDS MUST fail closed!
	if _, err := dial(context.Background(), "tcp", "rebind.slack.com:443"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected DNS rebinding to IMDS to fail with ErrSSRFBlocked, got %v", err)
	}

	// Unlisted egress domain denied.
	if _, err := dial(context.Background(), "tcp", "evil.example.com:443"); !errors.Is(err, ErrEgressDenied) {
		t.Fatalf("expected unlisted domain to fail with ErrEgressDenied, got %v", err)
	}

	// Bare wildcard "*" in AllowDomains never matches anything.
	if MatchesEgressDomains("api.github.com", []string{"*"}) {
		t.Fatal("bare '*' must never match")
	}
}

func TestHardenedHTTPClient_ProxyEnforcesEgressAndBlocksSSRFWithoutDeadlock(t *testing.T) {
	var proxyHits []string
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits = append(proxyHits, r.Host)
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "proxied-ok")
	}))
	defer proxySrv.Close()

	proxyURL, err := url.Parse(proxySrv.URL)
	if err != nil {
		t.Fatal(err)
	}
	client := NewHardenedHTTPClient(DialOptions{
		ProxyURL:        proxyURL,
		DisableEnvProxy: true,
		AllowDomains:    []string{"api.notion.com"},
	}, 5*time.Second)

	// 1. Allowlisted public domain tunnels through the loopback proxy cleanly (zero deadlock!).
	resp, err := client.Get("http://api.notion.com/v1/pages")
	if err != nil {
		t.Fatalf("expected allowlisted domain through proxy to succeed, got %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "proxied-ok" || len(proxyHits) != 1 {
		t.Fatalf("unexpected proxied response: body=%q hits=%v", body, proxyHits)
	}

	// 2. Disallowed domain MUST be blocked BEFORE reaching the proxy!
	if _, err := client.Get("http://evil.example.com/exfil"); !errors.Is(err, ErrEgressDenied) {
		t.Fatalf("expected ErrEgressDenied for unlisted domain with proxy, got %v", err)
	}

	// 3. IMDS & localhost MUST be blocked BEFORE reaching the proxy!
	if _, err := client.Get("http://169.254.169.254/latest/meta-data/"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for IMDS with proxy, got %v", err)
	}
	if _, err := client.Get("http://localhost:8080/internal"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked for localhost with proxy, got %v", err)
	}

	// 4. Direct request targeting the proxy's own host:port MUST be blocked!
	if _, err := client.Get(proxySrv.URL + "/proxy-self"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked when targeting proxy's own host:port, got %v", err)
	}

	if len(proxyHits) != 1 {
		t.Fatalf("blocked requests must never hit the proxy, got hits=%v", proxyHits)
	}

	// 5. Same enforcement when configured via ambient HTTP_PROXY env var!
	t.Setenv("HTTP_PROXY", proxySrv.URL)
	t.Setenv("NO_PROXY", "")
	envClient := NewHardenedHTTPClient(DialOptions{
		AllowDomains: []string{"api.notion.com"},
	}, 5*time.Second)
	if resp2, err := envClient.Get("http://api.notion.com/env-ok"); err != nil {
		t.Fatalf("expected HTTP_PROXY allowlisted domain to succeed, got %v", err)
	} else {
		resp2.Body.Close()
	}
	if _, err := envClient.Get("http://169.254.169.254/latest/meta-data/"); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected HTTP_PROXY IMDS target to be blocked, got %v", err)
	}
	if _, err := envClient.Get("http://evil.example.com/nope"); !errors.Is(err, ErrEgressDenied) {
		t.Fatalf("expected HTTP_PROXY unlisted domain to be blocked, got %v", err)
	}
	if len(proxyHits) != 2 {
		t.Fatalf("expected exactly 2 allowlisted proxy hits total, got %v", proxyHits)
	}
}

func TestVFSStreamClient_OriginPinnedAndNoCrossOriginRedirect(t *testing.T) {
	var evilHit bool
	evil := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHit = true
		if tok := r.Header.Get("X-FDBase-Plugin-Token"); tok != "" {
			t.Errorf("X-FDBase-Plugin-Token leaked to evil server: %q", tok)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer evil.Close()

	var gotToken, gotSHA, gotIfMatch string
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotToken = r.Header.Get("X-FDBase-Plugin-Token")
		gotSHA = r.Header.Get("X-Expected-SHA256")
		gotIfMatch = r.Header.Get("If-Match")
		switch r.URL.Path {
		case "/api/v1/ext/vfs-stream/t1":
			if r.Method == http.MethodGet {
				_, _ = io.WriteString(w, "doc-bytes")
				return
			}
			w.WriteHeader(http.StatusNoContent)
		case "/api/v1/ext/vfs-stream/redirect":
			http.Redirect(w, r, evil.URL+"/steal", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer host.Close()

	// Set a bogus ambient HTTP_PROXY to confirm VFSStreamClient ignores it!
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")

	cli, err := NewVFSStreamClient(VFSStreamConfig{
		FDBaseInternalURL: host.URL,
		PluginToken:       "top-secret-plugin-token",
		Timeout:           5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewVFSStreamClient: %v", err)
	}

	// 1. Pinned origin GET succeeds and sends token.
	resp, err := cli.GetStream(context.Background(), host.URL+"/api/v1/ext/vfs-stream/t1")
	if err != nil {
		t.Fatalf("GetStream pinned origin failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "doc-bytes" || gotToken != "top-secret-plugin-token" {
		t.Fatalf("unexpected GetStream result: body=%q token=%q", body, gotToken)
	}

	// 2. PutStream sends optimistic lock headers.
	putResp, err := cli.PutStream(context.Background(), host.URL+"/api/v1/ext/vfs-stream/t1", "application/pdf", "deadbeef", `"etag-1"`, strings.NewReader("pdf"))
	if err != nil {
		t.Fatalf("PutStream failed: %v", err)
	}
	putResp.Body.Close()
	if gotSHA != "deadbeef" || gotIfMatch != `"etag-1"` {
		t.Fatalf("expected lock headers, got sha=%q if-match=%q", gotSHA, gotIfMatch)
	}

	// 3. Unpinned external URL is rejected BEFORE any network call!
	if _, err := cli.GetStream(context.Background(), evil.URL+"/api/v1/ext/vfs-stream/t1"); !errors.Is(err, ErrOriginMismatch) {
		t.Fatalf("expected ErrOriginMismatch for evil URL, got %v", err)
	}

	// 4. Cross-origin redirect from host is blocked!
	if _, err := cli.GetStream(context.Background(), host.URL+"/api/v1/ext/vfs-stream/redirect"); err == nil {
		t.Fatal("expected cross-origin redirect to be blocked")
	}
	if evilHit {
		t.Fatal("evil server must never be reached via cross-origin redirect")
	}
}
