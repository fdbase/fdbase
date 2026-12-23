package netsec

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// SafeDialContext returns a DialContext function that resolves hostnames and validates every
// resolved IP address against policy BEFORE opening a TCP connection, preventing DNS rebinding
// and SSRF attacks. The socket is dialed directly to the validated IP literal.
func SafeDialContext(policy Policy) func(ctx context.Context, network, address string) (net.Conn, error) {
	baseDialer := &net.Dialer{
		Timeout:   policy.effectiveDialTimeout(),
		KeepAlive: policy.effectiveKeepAlive(),
	}

	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, portStr, err := net.SplitHostPort(address)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid address %q: %v", ErrSSRFBlocked, address, err)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port <= 0 || port > 65535 {
			return nil, fmt.Errorf("%w: invalid port %q", ErrSSRFBlocked, portStr)
		}

		if IsBlockedMetadataHost(host) {
			return nil, fmt.Errorf("%w: metadata host %q is blocked", ErrSSRFBlocked, host)
		}

		// Case 1: Host is already an IP literal.
		if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
			if err := policy.ValidateIPPort(ip, port); err != nil {
				return nil, err
			}
			target := net.JoinHostPort(ip.WithZone("").Unmap().String(), portStr)
			return baseDialer.DialContext(ctx, network, target)
		}

		// Fast-fail localhost names when loopback is disallowed.
		lowerHost := normalizeHost(host)
		if isLoopbackHostname(lowerHost) && !policy.AllowPrivateLocal && !policy.AllowLoopback {
			return nil, fmt.Errorf("%w: loopback host %q is blocked", ErrSSRFBlocked, host)
		}

		// Case 2: Resolve DNS once, validate ALL returned IPs, then dial only the validated IP literals.
		ipNet := lookupNetworkForDial(network)
		addrs, lookupErr := policy.lookupIP(ctx, ipNet, host)
		if lookupErr != nil {
			return nil, lookupErr
		}
		if len(addrs) == 0 {
			return nil, fmt.Errorf("%w: host %q resolved to no IP addresses", ErrSSRFBlocked, host)
		}

		// Validate every returned address before dialing any of them so a mixed DNS answer
		// (e.g. [public-ip, 169.254.169.254]) cannot fail over into a restricted target.
		validated := make([]netip.Addr, 0, len(addrs))
		for _, ip := range addrs {
			if err := policy.ValidateIPPort(ip, port); err != nil {
				return nil, fmt.Errorf("%w: resolved %s -> %v", ErrSSRFBlocked, host, err)
			}
			validated = append(validated, ip.WithZone("").Unmap())
		}

		var lastErr error
		for _, ip := range validated {
			target := net.JoinHostPort(ip.String(), portStr)
			conn, dialErr := baseDialer.DialContext(ctx, network, target)
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

func lookupNetworkForDial(network string) string {
	switch strings.ToLower(strings.TrimSpace(network)) {
	case "tcp4", "udp4", "ip4":
		return "ip4"
	case "tcp6", "udp6", "ip6":
		return "ip6"
	default:
		return "ip"
	}
}

// NewSafeTransport constructs an *http.Transport cloned from http.DefaultTransport
// whose DialContext enforces policy against SSRF and DNS rebinding.
func NewSafeTransport(policy Policy) *http.Transport {
	var tr *http.Transport
	if dt, ok := http.DefaultTransport.(*http.Transport); ok && dt != nil {
		tr = dt.Clone()
	} else {
		tr = &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			MaxIdleConns:          100,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ExpectContinueTimeout: 1 * time.Second,
			ForceAttemptHTTP2:     true,
		}
	}
	if !policy.AllowProxy || policy.DisableProxy {
		tr.Proxy = nil
	}
	tr.DialContext = SafeDialContext(policy)
	tr.DialTLSContext = nil
	return tr
}

// NewSafeHTTPClient constructs an *http.Client backed by NewSafeTransport(policy) and
// SameOriginCheckRedirect(policy.MaxRedirects). If timeout <= 0, no client-wide timeout
// is imposed (appropriate for long-lived streaming responses; callers should still pass a ctx).
func NewSafeHTTPClient(policy Policy, timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:       timeout,
		Transport:     NewSafeTransport(policy),
		CheckRedirect: SameOriginCheckRedirect(policy.effectiveMaxRedirects()),
	}
}

// SameOrigin reports whether two URLs share the same scheme, normalized hostname,
// and effective port (treating default ports 80/http and 443/https as equivalent).
func SameOrigin(a, b *url.URL) bool {
	if a == nil || b == nil {
		return false
	}
	schemeA := strings.ToLower(a.Scheme)
	schemeB := strings.ToLower(b.Scheme)
	if schemeA == "" || schemeA != schemeB {
		return false
	}
	hostA := normalizeHost(a.Hostname())
	hostB := normalizeHost(b.Hostname())
	if hostA == "" || hostA != hostB {
		return false
	}
	portA, errA := effectiveURLPort(a)
	portB, errB := effectiveURLPort(b)
	if errA != nil || errB != nil {
		return false
	}
	return portA == portB
}

// SameOriginCheckRedirect returns an http.Client CheckRedirect callback that allows up to
// maxHops redirects (defaulting to DefaultMaxRedirects=5 when maxHops <= 0) only when every
// hop remains on the exact same origin (scheme + host + effective port).
// Cross-origin redirects fail with ErrCrossOriginRedirect; exceeding maxHops fails with ErrTooManyRedirects.
func SameOriginCheckRedirect(maxHops int) func(req *http.Request, via []*http.Request) error {
	if maxHops <= 0 {
		maxHops = DefaultMaxRedirects
	}
	return func(req *http.Request, via []*http.Request) error {
		if len(via) > maxHops {
			return fmt.Errorf("%w: exceeded max %d redirects", ErrTooManyRedirects, maxHops)
		}
		if len(via) == 0 {
			return nil
		}
		prev := via[len(via)-1]
		if !SameOrigin(prev.URL, req.URL) {
			return fmt.Errorf("%w: %s -> %s", ErrCrossOriginRedirect, formatOrigin(prev.URL), formatOrigin(req.URL))
		}
		return nil
	}
}

func formatOrigin(u *url.URL) string {
	if u == nil {
		return "<nil>"
	}
	port, err := effectiveURLPort(u)
	if err != nil {
		return fmt.Sprintf("%s://%s", strings.ToLower(u.Scheme), normalizeHost(u.Hostname()))
	}
	return fmt.Sprintf("%s://%s:%d", strings.ToLower(u.Scheme), normalizeHost(u.Hostname()), port)
}

// ReadBodyCapped streams at most maxBytes from r into memory.
// If r yields more than maxBytes bytes, reading stops immediately without buffering the rest
// and returns the first maxBytes bytes alongside ErrBodyTooLarge.
func ReadBodyCapped(r io.Reader, maxBytes int64) ([]byte, error) {
	if r == nil {
		return nil, nil
	}
	if maxBytes < 0 {
		return nil, fmt.Errorf("%w: negative cap %d", ErrBodyTooLarge, maxBytes)
	}
	limited := io.LimitReader(r, maxBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return data[:maxBytes], fmt.Errorf("%w: response exceeded %d bytes", ErrBodyTooLarge, maxBytes)
	}
	return data, nil
}

// IsSSRFBlocked reports whether err wraps ErrSSRFBlocked.
func IsSSRFBlocked(err error) bool {
	return errors.Is(err, ErrSSRFBlocked)
}
