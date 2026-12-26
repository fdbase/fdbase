package netsecproxy

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

func TestHostMatchesEgressDomains(t *testing.T) {
	cases := []struct {
		host    string
		domains []string
		want    bool
	}{
		{"api.github.com", []string{"api.github.com"}, true},
		{"API.GITHUB.COM.", []string{"api.github.com"}, true},
		{"sub.slack.com", []string{"*.slack.com"}, true},
		{"a.b.slack.com", []string{"*.slack.com"}, true},
		{"slack.com", []string{"*.slack.com"}, false},
		{"evilslack.com", []string{"*.slack.com"}, false},
		{"api.github.com", []string{"*"}, false},
		{"api.github.com", []string{"*."}, false},
		{"api.github.com", nil, false},
	}
	for _, tc := range cases {
		if got := HostMatchesEgressDomains(tc.host, tc.domains); got != tc.want {
			t.Errorf("HostMatchesEgressDomains(%q, %v) = %v, want %v", tc.host, tc.domains, got, tc.want)
		}
	}
}

func TestNetsecProxy_AuthAllowlistAndSSRFBlocking(t *testing.T) {
	// Upstream TLS server listening on loopback.
	upstreamTLS := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Proxy-Authorization") != "" {
			t.Errorf("Proxy-Authorization leaked to upstream")
		}
		w.Header().Set("X-Upstream", "ok")
		_, _ = w.Write([]byte("hello-connect"))
	}))
	defer upstreamTLS.Close()
	tlsURL, _ := url.Parse(upstreamTLS.URL)
	_, tlsPortStr, _ := net.SplitHostPort(tlsURL.Host)
	tlsPort, _ := strconv.Atoi(tlsPortStr)

	// Upstream plain HTTP server listening on loopback.
	upstreamHTTP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Proxy-Authorization") != "" {
			http.Error(w, "leaked proxy auth", http.StatusInternalServerError)
			return
		}
		_, _ = w.Write([]byte("hello-http"))
	}))
	defer upstreamHTTP.Close()
	httpURL, _ := url.Parse(upstreamHTTP.URL)
	_, httpPortStr, _ := net.SplitHostPort(httpURL.Host)
	httpPort, _ := strconv.Atoi(httpPortStr)

	tokens := NewMemoryTokenStore()
	tokens.Register("ext-github", "secret-gh-token")
	tokens.Register("ext-offline", "secret-offline-token")

	policies := EgressPolicyResolverFunc(func(slug string) ([]string, bool) {
		switch slug {
		case "ext-github":
			return []string{"api.github.com", "*.github.com", "rebind-imds.github.com"}, true
		case "ext-offline":
			return []string{}, true
		default:
			return nil, false
		}
	})

	// DNS resolver maps api.github.com -> 127.0.0.1 (allowed only because AllowLoopback=true in this test)
	// and rebind-imds.github.com -> 169.254.169.254 (ALWAYS blocked by netsec even when AllowLoopback=true!).
	srv := New(Config{
		ListenAddr:     "127.0.0.1:0",
		Authenticator:  tokens,
		PolicyResolver: policies,
		AllowedPorts:   []int{tlsPort, httpPort, 80, 443},
		NetsecPolicy: netsec.Policy{
			AllowLoopback: true,
			LookupNetIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				switch strings.ToLower(host) {
				case "api.github.com":
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				case "rebind-imds.github.com":
					return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
				case "rfc1918.github.com":
					return []netip.Addr{netip.MustParseAddr("10.0.0.1")}, nil
				default:
					return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
				}
			},
		},
	})
	addr, err := srv.ListenAndServe()
	if err != nil {
		t.Fatalf("ListenAndServe: %v", err)
	}
	defer srv.Close(context.Background())

	// 1. Missing Proxy-Authorization -> 407
	req, _ := http.NewRequest(http.MethodGet, "http://api.github.com:"+httpPortStr+"/ping", nil)
	proxyNoAuthURL, _ := url.Parse("http://" + addr)
	clientNoAuth := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyNoAuthURL)}, Timeout: 3 * time.Second}
	resp, err := clientNoAuth.Do(req)
	if err != nil {
		t.Fatalf("no-auth request err: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusProxyAuthRequired {
		t.Fatalf("expected 407 Proxy Authentication Required, got %d", resp.StatusCode)
	}

	// 2. Valid HTTPS CONNECT to allowlisted domain -> 200 tunneled response
	authProxyURL, _ := url.Parse("http://ext-github:secret-gh-token@" + addr)
	clientAuth := &http.Client{
		Transport: &http.Transport{
			Proxy:           http.ProxyURL(authProxyURL),
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		},
		Timeout: 5 * time.Second,
	}
	resp, err = clientAuth.Get("https://api.github.com:" + tlsPortStr + "/repos")
	if err != nil {
		t.Fatalf("allowed HTTPS CONNECT failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "hello-connect" {
		t.Fatalf("unexpected CONNECT response: status=%d body=%q", resp.StatusCode, string(body))
	}

	// 3. Valid plain HTTP forward proxy -> 200 and Proxy-Authorization stripped
	resp, err = clientAuth.Get("http://api.github.com:" + httpPortStr + "/plain")
	if err != nil {
		t.Fatalf("allowed HTTP forward failed: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "hello-http" {
		t.Fatalf("unexpected HTTP forward response: status=%d body=%q", resp.StatusCode, string(body))
	}

	// 4. Non-allowlisted domain -> 403 Forbidden
	resp, err = clientAuth.Get("http://evil.example.com:" + httpPortStr + "/exfil")
	if err != nil {
		t.Fatalf("non-allowlisted HTTP error: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-allowlisted domain, got %d", resp.StatusCode)
	}

	// 5. Offline plugin (egressDomains: []) -> 403 Forbidden
	offlineProxyURL, _ := url.Parse("http://ext-offline:secret-offline-token@" + addr)
	clientOffline := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(offlineProxyURL)},
		Timeout:   3 * time.Second,
	}
	resp, err = clientOffline.Get("http://api.github.com:" + httpPortStr + "/")
	if err != nil {
		t.Fatalf("offline plugin request err: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for offline plugin, got %d", resp.StatusCode)
	}

	// 6. DNS rebinding to cloud IMDS (169.254.169.254) -> 403 SSRF blocked even though domain matched!
	resp, err = clientAuth.Get("http://rebind-imds.github.com:" + httpPortStr + "/latest/meta-data/")
	if err != nil {
		t.Fatalf("imds rebind HTTP error: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for IMDS DNS rebinding, got %d", resp.StatusCode)
	}

	// 7. DNS rebinding to RFC1918 (10.0.0.1) -> 403 SSRF blocked!
	resp, err = clientAuth.Get("http://rfc1918.github.com:" + httpPortStr + "/internal")
	if err != nil {
		t.Fatalf("rfc1918 rebind HTTP error: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for RFC1918 DNS rebinding, got %d", resp.StatusCode)
	}

	// 8. CONNECT to metadata.google.internal -> 403
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial proxy: %v", err)
	}
	defer conn.Close()
	cred := base64.StdEncoding.EncodeToString([]byte("ext-github:secret-gh-token"))
	_, _ = io.WriteString(conn, "CONNECT metadata.google.internal:80 HTTP/1.1\r\nHost: metadata.google.internal:80\r\nProxy-Authorization: Basic "+cred+"\r\n\r\n")
	rawResp := make([]byte, 256)
	n, _ := conn.Read(rawResp)
	if !strings.Contains(string(rawResp[:n]), "403") {
		t.Fatalf("expected 403 for metadata.google.internal CONNECT, got %q", string(rawResp[:n]))
	}

	st := srv.Stats()
	if st.AllowedTotal < 2 || st.DeniedAuthTotal < 1 || st.DeniedDomainTotal < 2 || st.DeniedSSRFTotal < 3 {
		t.Fatalf("unexpected stats snapshot: %+v", st)
	}
}
