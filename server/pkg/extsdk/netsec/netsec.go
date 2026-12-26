// Package netsec provides CONNECT-proxy-aware SSRF-safe dialing and origin-pinned
// internal VFS HTTP streaming clients for FDBase out-of-process plugins.
//
// It depends solely on the Go standard library (pure Apache-2.0, CGO_ENABLED=0).
package netsec

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"time"
)

var (
	// ErrSSRFBlocked is returned when a target host or resolved IP violates SSRF policy.
	ErrSSRFBlocked = errors.New("netsec: target blocked by SSRF policy")
	// ErrEgressDenied is returned when a target host is not permitted by declared egressDomains.
	ErrEgressDenied = errors.New("netsec: target host denied by egressDomains allowlist")
	// ErrOriginMismatch is returned when an internal gateway/VFS request targets an unpinned origin.
	ErrOriginMismatch = errors.New("netsec: target URL origin does not match pinned FDBase internal origin")
)

var (
	cgnatPrefix     = netip.MustParsePrefix("100.64.0.0/10")
	benchmarkPrefix = netip.MustParsePrefix("198.18.0.0/15")
	testNet1Prefix  = netip.MustParsePrefix("192.0.2.0/24")
	testNet2Prefix  = netip.MustParsePrefix("198.51.100.0/24")
	testNet3Prefix  = netip.MustParsePrefix("203.0.113.0/24")
	awsIMDSv6Addr   = netip.MustParseAddr("fd00:ec2::254")
)

// DialOptions configures CONNECT-proxy-aware SSRF-safe network dialing.
type DialOptions struct {
	// AllowPrivate permits dialing RFC1918/loopback targets (ONLY for explicit self-hosted/dev opt-in).
	AllowPrivate bool

	// AllowDomains optionally restricts outbound hosts to exact domains or "*.example.com" suffixes.
	AllowDomains []string

	// ProxyURL optionally pins a single HTTP/HTTPS CONNECT proxy URL.
	// When nil and DisableEnvProxy is false, HTTP_PROXY/HTTPS_PROXY environment variables are honored.
	ProxyURL *url.URL

	// DisableEnvProxy ignores ambient HTTP_PROXY/HTTPS_PROXY environment variables.
	DisableEnvProxy bool

	// DialTimeout bounds TCP dial latency (default 10s).
	DialTimeout time.Duration

	// KeepAlive sets TCP keepalive interval (default 30s).
	KeepAlive time.Duration

	// LookupIPAddr optionally overrides net.DefaultResolver.LookupIPAddr (for deterministic tests).
	LookupIPAddr func(ctx context.Context, host string) ([]net.IPAddr, error)

	// BaseDialContext optionally overrides the underlying raw socket dialer after IP validation.
	BaseDialContext func(ctx context.Context, network, addr string) (net.Conn, error)
}

// IsForbiddenIP reports whether ip is loopback, private (RFC1918/ULA), link-local,
// cloud IMDS (169.254.169.254 / fd00:ec2::254), CGNAT, multicast, unspecified, or reserved.
func IsForbiddenIP(ip netip.Addr) bool {
	if !ip.IsValid() {
		return true
	}
	ip = ip.Unmap()
	if ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified() {
		return true
	}
	if ip == awsIMDSv6Addr {
		return true
	}
	if ip.Is4() {
		if cgnatPrefix.Contains(ip) || benchmarkPrefix.Contains(ip) ||
			testNet1Prefix.Contains(ip) || testNet2Prefix.Contains(ip) || testNet3Prefix.Contains(ip) {
			return true
		}
		b := ip.As4()
		if b[0] == 0 || b[0] >= 240 {
			return true
		}
	}
	return false
}

// IsForbiddenHost reports whether a hostname is a known local, mDNS, or cloud metadata hostname.
func IsForbiddenHost(host string) bool {
	h := normalizeHost(host)
	if h == "" {
		return true
	}
	if h == "localhost" ||
		strings.HasSuffix(h, ".localhost") ||
		strings.HasSuffix(h, ".local") ||
		strings.HasSuffix(h, ".localdomain") ||
		strings.HasSuffix(h, ".internal") ||
		h == "metadata.google.internal" ||
		h == "metadata.goog" ||
		h == "instance-data" ||
		h == "metadata" {
		return true
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		return IsForbiddenIP(ip)
	}
	return false
}

// ValidateEgressHost verifies that host is permitted by SSRF rules and optional egressDomains.
func ValidateEgressHost(host string, allowedDomains []string, allowPrivate bool) error {
	h := normalizeHost(host)
	if h == "" {
		return fmt.Errorf("%w: empty hostname", ErrSSRFBlocked)
	}
	if !allowPrivate && IsForbiddenHost(h) {
		return fmt.Errorf("%w: host %q is forbidden", ErrSSRFBlocked, h)
	}
	if len(allowedDomains) > 0 && !MatchesEgressDomains(h, allowedDomains) {
		return fmt.Errorf("%w: host %q is not in egressDomains", ErrEgressDenied, h)
	}
	return nil
}

// MatchesEgressDomains checks whether host matches at least one entry in allowedDomains
// (exact hostname or single-level/multi-level "*.example.com" suffix; bare "*" is rejected).
func MatchesEgressDomains(host string, allowedDomains []string) bool {
	h := normalizeHost(host)
	if h == "" {
		return false
	}
	for _, raw := range allowedDomains {
		d := normalizeHost(raw)
		if d == "" || d == "*" {
			continue
		}
		if strings.HasPrefix(d, "*.") {
			suffix := d[1:] // ".example.com"
			if len(h) > len(suffix) && strings.HasSuffix(h, suffix) {
				return true
			}
			continue
		}
		if h == d {
			return true
		}
	}
	return false
}

// SafeDialContext returns a net.DialContext function that:
//  1. Exempts dialing the configured HTTP/HTTPS CONNECT proxy host:port so enterprise
//     and FDBase netsec proxies on loopback/RFC1918 never deadlock!
//  2. Strictly validates all direct targets against IsForbiddenHost, optional AllowDomains,
//     and DNS-resolved IPs (blocking loopback, RFC1918, link-local, IMDS, CGNAT, multicast).
//  3. Dials the validated resolved IP directly to eliminate TOCTOU DNS rebinding.
func SafeDialContext(opts DialOptions) func(ctx context.Context, network, addr string) (net.Conn, error) {
	dialTimeout := opts.DialTimeout
	if dialTimeout <= 0 {
		dialTimeout = 10 * time.Second
	}
	keepAlive := opts.KeepAlive
	if keepAlive <= 0 {
		keepAlive = 30 * time.Second
	}
	baseDial := opts.BaseDialContext
	if baseDial == nil {
		d := &net.Dialer{Timeout: dialTimeout, KeepAlive: keepAlive}
		baseDial = d.DialContext
	}
	lookup := opts.LookupIPAddr
	if lookup == nil {
		lookup = net.DefaultResolver.LookupIPAddr
	}
	proxyAddrs := collectConfiguredProxyAddrs(opts)

	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid dial address %q: %v", ErrSSRFBlocked, addr, err)
		}

		// Exempt dialing the configured CONNECT proxy itself so local/internal proxies work cleanly.
		// The proxy enforces egressDomains & SSRF for the tunneled destination.
		normAddr := net.JoinHostPort(normalizeHost(host), port)
		if _, isProxy := proxyAddrs[normAddr]; isProxy {
			return baseDial(ctx, network, addr)
		}

		if err := ValidateEgressHost(host, opts.AllowDomains, opts.AllowPrivate); err != nil {
			return nil, err
		}

		// If target is already an IP literal, validate and dial directly.
		if ip, parseErr := netip.ParseAddr(normalizeHost(host)); parseErr == nil {
			if !opts.AllowPrivate && IsForbiddenIP(ip) {
				return nil, fmt.Errorf("%w: ip %s is forbidden", ErrSSRFBlocked, ip.String())
			}
			return baseDial(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}

		// Resolve DNS once, validate EVERY returned IP, and pin the dial to validated IPs (anti-DNS-rebinding).
		ips, err := lookup(ctx, host)
		if err != nil {
			return nil, fmt.Errorf("netsec: dns lookup %q: %w", host, err)
		}
		if len(ips) == 0 {
			return nil, fmt.Errorf("netsec: dns lookup %q returned no addresses", host)
		}

		validAddrs := make([]netip.Addr, 0, len(ips))
		for _, ipAddr := range ips {
			parsed, ok := netip.AddrFromSlice(ipAddr.IP)
			if !ok {
				continue
			}
			parsed = parsed.Unmap()
			if !opts.AllowPrivate && IsForbiddenIP(parsed) {
				return nil, fmt.Errorf("%w: host %q resolved to forbidden IP %s", ErrSSRFBlocked, host, parsed.String())
			}
			validAddrs = append(validAddrs, parsed)
		}
		if len(validAddrs) == 0 {
			return nil, fmt.Errorf("%w: host %q resolved to no usable IP addresses", ErrSSRFBlocked, host)
		}

		var lastErr error
		for _, ip := range validAddrs {
			conn, dialErr := baseDial(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

// NewHardenedTransport returns an *http.Transport wired with CONNECT-proxy-aware SafeDialContext.
// Before delegating any request to a configured proxy, the wrapped Proxy function enforces
// ValidateEgressHost (blocking SSRF/IMDS/localhost and unlisted AllowDomains) and blocks
// direct requests aimed at the proxy's own host:port unless AllowPrivate is true.
func NewHardenedTransport(opts DialOptions) *http.Transport {
	var baseProxyFn func(*http.Request) (*url.URL, error)
	if opts.ProxyURL != nil {
		u := *opts.ProxyURL
		baseProxyFn = http.ProxyURL(&u)
	} else if !opts.DisableEnvProxy {
		baseProxyFn = http.ProxyFromEnvironment
	}
	proxyAddrs := collectConfiguredProxyAddrs(opts)

	var guardedProxyFn func(*http.Request) (*url.URL, error)
	if baseProxyFn != nil {
		guardedProxyFn = func(req *http.Request) (*url.URL, error) {
			if req == nil || req.URL == nil {
				return nil, fmt.Errorf("%w: nil request URL", ErrSSRFBlocked)
			}
			scheme := strings.ToLower(strings.TrimSpace(req.URL.Scheme))
			if scheme != "http" && scheme != "https" {
				return nil, fmt.Errorf("%w: unsupported scheme %q", ErrSSRFBlocked, req.URL.Scheme)
			}
			targetHost := normalizeHost(req.URL.Hostname())
			targetPort := req.URL.Port()
			if targetPort == "" {
				if scheme == "https" {
					targetPort = "443"
				} else {
					targetPort = "80"
				}
			}
			if !opts.AllowPrivate {
				if _, hitsProxy := proxyAddrs[net.JoinHostPort(targetHost, targetPort)]; hitsProxy {
					return nil, fmt.Errorf("%w: direct request targeting configured proxy %s:%s is forbidden", ErrSSRFBlocked, targetHost, targetPort)
				}
			}
			if err := ValidateEgressHost(targetHost, opts.AllowDomains, opts.AllowPrivate); err != nil {
				return nil, err
			}
			return baseProxyFn(req)
		}
	}

	return &http.Transport{
		Proxy:                 guardedProxyFn,
		DialContext:           SafeDialContext(opts),
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          32,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
}

// NewHardenedHTTPClient constructs an *http.Client with SafeDialContext and redirect SSRF validation.
func NewHardenedHTTPClient(opts DialOptions, timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	return &http.Client{
		Transport: NewHardenedTransport(opts),
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("netsec: stopped after 5 redirects")
			}
			scheme := strings.ToLower(req.URL.Scheme)
			if scheme != "http" && scheme != "https" {
				return fmt.Errorf("%w: redirect scheme %q forbidden", ErrSSRFBlocked, req.URL.Scheme)
			}
			if err := ValidateEgressHost(req.URL.Hostname(), opts.AllowDomains, opts.AllowPrivate); err != nil {
				return err
			}
			// Never forward Authorization or FDBase plugin tokens across different origins on redirect.
			if len(via) > 0 {
				prev := via[len(via)-1].URL
				if !sameOrigin(prev, req.URL) {
					req.Header.Del("Authorization")
					req.Header.Del("X-FDBase-Plugin-Token")
				}
			}
			return nil
		},
	}
}

func collectConfiguredProxyAddrs(opts DialOptions) map[string]struct{} {
	out := make(map[string]struct{})
	addURL := func(u *url.URL) {
		if u == nil || strings.TrimSpace(u.Host) == "" {
			return
		}
		host := normalizeHost(u.Hostname())
		port := u.Port()
		if port == "" {
			switch strings.ToLower(u.Scheme) {
			case "https":
				port = "443"
			case "socks5", "socks5h":
				port = "1080"
			default:
				port = "80"
			}
		}
		if host != "" && port != "" {
			out[net.JoinHostPort(host, port)] = struct{}{}
		}
	}
	if opts.ProxyURL != nil {
		addURL(opts.ProxyURL)
	}
	if !opts.DisableEnvProxy {
		for _, envKey := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"} {
			raw := strings.TrimSpace(os.Getenv(envKey))
			if raw == "" {
				continue
			}
			if !strings.Contains(raw, "://") {
				raw = "http://" + raw
			}
			if parsed, err := url.Parse(raw); err == nil {
				addURL(parsed)
			}
		}
	}
	return out
}

func normalizeHost(raw string) string {
	h := strings.ToLower(strings.TrimSpace(raw))
	h = strings.TrimPrefix(h, "[")
	h = strings.TrimSuffix(h, "]")
	h = strings.TrimSuffix(h, ".")
	return h
}

func canonicalOrigin(u *url.URL) string {
	if u == nil {
		return ""
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	host := normalizeHost(u.Hostname())
	port := u.Port()
	if port == "" {
		switch scheme {
		case "http":
			port = "80"
		case "https":
			port = "443"
		}
	}
	if scheme == "" || host == "" {
		return ""
	}
	return scheme + "://" + net.JoinHostPort(host, port)
}

func sameOrigin(a, b *url.URL) bool {
	oa := canonicalOrigin(a)
	return oa != "" && oa == canonicalOrigin(b)
}
