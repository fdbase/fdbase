// Package netsecproxy implements a dedicated HTTP/HTTPS CONNECT egress proxy for
// out-of-process plugins (Tier 2 binaries and Tier D sidecars).
//
// Security invariants:
//   - Authenticates every request via Proxy-Authorization (Basic <slug>:<token> or Bearer <token>)
//     before performing any DNS lookup or outbound dial.
//   - Enforces the authenticated plugin's declared Manifest.Permissions.EgressDomains allowlist
//     (fail-closed: plugins without declared egressDomains are denied all outbound traffic).
//   - Dials every upstream exclusively through DNS-pinned netsec.SafeDialContext, blocking
//     loopback, RFC1918/ULA private LAN, CGNAT/Tailnet, link-local, and cloud IMDS endpoints.
//   - Strips Proxy-Authorization and hop-by-hop headers before forwarding plain HTTP requests,
//     and never follows redirects internally (3xx responses return to the caller so every hop
//     is re-evaluated against EgressDomains and SafeDialContext).
package netsecproxy

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

const (
	// DefaultListenAddr is the default loopback address for the netsec HTTP CONNECT egress proxy.
	DefaultListenAddr = "127.0.0.1:8081"

	defaultDialTimeout      = 10 * time.Second
	defaultReadHeaderTime   = 10 * time.Second
	defaultMaxActiveTunnels = 512
)

// TokenAuthenticator verifies proxy credentials and resolves the authenticated plugin slug.
type TokenAuthenticator interface {
	AuthenticateProxyToken(ctx context.Context, slugHint, rawToken string) (pluginSlug string, ok bool)
}

// TokenAuthenticatorFunc adapts a plain function to TokenAuthenticator.
type TokenAuthenticatorFunc func(ctx context.Context, slugHint, rawToken string) (string, bool)

// AuthenticateProxyToken implements TokenAuthenticator.
func (f TokenAuthenticatorFunc) AuthenticateProxyToken(ctx context.Context, slugHint, rawToken string) (string, bool) {
	if f == nil {
		return "", false
	}
	return f(ctx, slugHint, rawToken)
}

// EgressPolicyResolver resolves the declared Manifest.Permissions.EgressDomains allowlist
// for an authenticated plugin slug.
type EgressPolicyResolver interface {
	AllowedEgressDomains(slug string) (domains []string, found bool)
}

// EgressPolicyResolverFunc adapts a plain function to EgressPolicyResolver.
type EgressPolicyResolverFunc func(slug string) ([]string, bool)

// AllowedEgressDomains implements EgressPolicyResolver.
func (f EgressPolicyResolverFunc) AllowedEgressDomains(slug string) ([]string, bool) {
	if f == nil {
		return nil, false
	}
	return f(slug)
}

// MemoryTokenStore is a thread-safe in-memory token registry for supervised plugins and tests.
type MemoryTokenStore struct {
	mu     sync.RWMutex
	tokens map[string]string // slug -> raw token
}

// NewMemoryTokenStore constructs an empty MemoryTokenStore.
func NewMemoryTokenStore() *MemoryTokenStore {
	return &MemoryTokenStore{tokens: make(map[string]string)}
}

// Register binds rawToken to pluginSlug.
func (s *MemoryTokenStore) Register(pluginSlug, rawToken string) {
	if s == nil {
		return
	}
	slug := strings.TrimSpace(pluginSlug)
	tok := strings.TrimSpace(rawToken)
	if slug == "" || tok == "" {
		return
	}
	s.mu.Lock()
	s.tokens[slug] = tok
	s.mu.Unlock()
}

// Revoke removes the proxy token for pluginSlug.
func (s *MemoryTokenStore) Revoke(pluginSlug string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	delete(s.tokens, strings.TrimSpace(pluginSlug))
	s.mu.Unlock()
}

// AuthenticateProxyToken validates rawToken using constant-time comparison.
func (s *MemoryTokenStore) AuthenticateProxyToken(_ context.Context, slugHint, rawToken string) (string, bool) {
	if s == nil {
		return "", false
	}
	tok := strings.TrimSpace(rawToken)
	if tok == "" {
		return "", false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if hint := strings.TrimSpace(slugHint); hint != "" {
		expected, ok := s.tokens[hint]
		if !ok || expected == "" {
			return "", false
		}
		if subtle.ConstantTimeCompare([]byte(expected), []byte(tok)) == 1 {
			return hint, true
		}
		return "", false
	}
	for slug, expected := range s.tokens {
		if expected != "" && subtle.ConstantTimeCompare([]byte(expected), []byte(tok)) == 1 {
			return slug, true
		}
	}
	return "", false
}

// ChainAuthenticator tries authenticators in order until one succeeds.
type ChainAuthenticator []TokenAuthenticator

// AuthenticateProxyToken implements TokenAuthenticator.
func (c ChainAuthenticator) AuthenticateProxyToken(ctx context.Context, slugHint, rawToken string) (string, bool) {
	for _, a := range c {
		if a == nil {
			continue
		}
		if slug, ok := a.AuthenticateProxyToken(ctx, slugHint, rawToken); ok && strings.TrimSpace(slug) != "" {
			return strings.TrimSpace(slug), true
		}
	}
	return "", false
}

// Config configures the HTTP/HTTPS CONNECT egress proxy server.
type Config struct {
	// ListenAddr is the TCP address to bind (e.g. "127.0.0.1:8081" or "0.0.0.0:8081").
	ListenAddr string
	// Authenticator verifies Proxy-Authorization credentials (required; fail-closed if nil).
	Authenticator TokenAuthenticator
	// PolicyResolver looks up allowed egressDomains per plugin slug (required; fail-closed if nil).
	PolicyResolver EgressPolicyResolver
	// NetsecPolicy configures DNS-pinned SafeDialContext. Private/loopback/metadata ranges
	// are always denied by default unless explicitly overridden for isolated unit tests.
	NetsecPolicy netsec.Policy
	// AllowedPorts restricts destination ports (default: 80, 443 when empty).
	AllowedPorts []int
	// MaxActiveTunnels bounds concurrent CONNECT tunnels (default 512).
	MaxActiveTunnels int
	// DialTimeout bounds upstream TCP dial latency (default 10s).
	DialTimeout time.Duration
}

// StatsSnapshot captures live proxy counters for diagnostics & observability.
type StatsSnapshot struct {
	AllowedTotal      int64 `json:"allowed_total"`
	DeniedAuthTotal   int64 `json:"denied_auth_total"`
	DeniedDomainTotal int64 `json:"denied_domain_total"`
	DeniedSSRFTotal   int64 `json:"denied_ssrf_total"`
	ActiveTunnels     int64 `json:"active_tunnels"`
}

// Server is a real HTTP/HTTPS CONNECT egress proxy enforcing per-plugin egressDomains
// and DNS-pinned netsec.SafeDialContext.
type Server struct {
	cfg           Config
	allowedPorts  map[int]struct{}
	dialContext   func(ctx context.Context, network, address string) (net.Conn, error)
	httpTransport *http.Transport
	tunnelSem     chan struct{}

	httpSrv  *http.Server
	listener net.Listener
	mu       sync.Mutex
	closed   bool

	allowedTotal      atomic.Int64
	deniedAuthTotal   atomic.Int64
	deniedDomainTotal atomic.Int64
	deniedSSRFTotal   atomic.Int64
	activeTunnels     atomic.Int64
}

// New constructs a netsecproxy Server without binding a network socket yet.
func New(cfg Config) *Server {
	if cfg.DialTimeout <= 0 {
		cfg.DialTimeout = defaultDialTimeout
	}
	if cfg.MaxActiveTunnels <= 0 {
		cfg.MaxActiveTunnels = defaultMaxActiveTunnels
	}
	policy := cfg.NetsecPolicy
	policy.DisableProxy = true
	policy.AllowProxy = false
	if policy.DialTimeout <= 0 {
		policy.DialTimeout = cfg.DialTimeout
	}

	ports := make(map[int]struct{})
	if len(cfg.AllowedPorts) == 0 {
		ports[80] = struct{}{}
		ports[443] = struct{}{}
	} else {
		for _, p := range cfg.AllowedPorts {
			if p > 0 && p <= 65535 {
				ports[p] = struct{}{}
			}
		}
	}

	dialFn := netsec.SafeDialContext(policy)
	tr := &http.Transport{
		Proxy:                 nil,
		DialContext:           dialFn,
		MaxIdleConns:          100,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}

	s := &Server{
		cfg:           cfg,
		allowedPorts:  ports,
		dialContext:   dialFn,
		httpTransport: tr,
		tunnelSem:     make(chan struct{}, cfg.MaxActiveTunnels),
	}
	s.httpSrv = &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           s,
		ReadHeaderTimeout: defaultReadHeaderTime,
	}
	return s
}

// ListenAndServe binds cfg.ListenAddr and starts serving HTTP/CONNECT proxy traffic in the background.
func (s *Server) ListenAndServe() (string, error) {
	addr := strings.TrimSpace(s.cfg.ListenAddr)
	if addr == "" {
		addr = DefaultListenAddr
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return "", fmt.Errorf("netsecproxy: listen %q: %w", addr, err)
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		_ = ln.Close()
		return "", errors.New("netsecproxy: server closed")
	}
	s.listener = ln
	s.mu.Unlock()

	go func() {
		_ = s.httpSrv.Serve(ln)
	}()
	return ln.Addr().String(), nil
}

// Addr returns the bound listener address, or empty if not listening.
func (s *Server) Addr() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.listener == nil {
		return ""
	}
	return s.listener.Addr().String()
}

// Close gracefully shuts down the proxy server and closes idle upstream connections.
func (s *Server) Close(ctx context.Context) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.mu.Unlock()

	if ctx == nil {
		ctx = context.Background()
	}
	err := s.httpSrv.Shutdown(ctx)
	s.httpTransport.CloseIdleConnections()
	return err
}

// Stats returns a point-in-time snapshot of proxy authorization and enforcement counters.
func (s *Server) Stats() StatsSnapshot {
	return StatsSnapshot{
		AllowedTotal:      s.allowedTotal.Load(),
		DeniedAuthTotal:   s.deniedAuthTotal.Load(),
		DeniedDomainTotal: s.deniedDomainTotal.Load(),
		DeniedSSRFTotal:   s.deniedSSRFTotal.Load(),
		ActiveTunnels:     s.activeTunnels.Load(),
	}
}

// ServeHTTP handles both HTTPS CONNECT tunnel requests and plain HTTP forward proxy requests.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	slug, ok := s.authenticateRequest(r)
	if !ok {
		s.deniedAuthTotal.Add(1)
		w.Header().Set("Proxy-Authenticate", `Basic realm="fdbase-netsec"`)
		http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}

	if r.Method == http.MethodConnect {
		s.handleConnect(w, r, slug)
		return
	}
	s.handleForwardHTTP(w, r, slug)
}

func (s *Server) authenticateRequest(r *http.Request) (string, bool) {
	if s.cfg.Authenticator == nil || r == nil {
		return "", false
	}
	if authHdr := strings.TrimSpace(r.Header.Get("Proxy-Authorization")); authHdr != "" {
		if len(authHdr) > 6 && strings.EqualFold(authHdr[:6], "Basic ") {
			decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(authHdr[6:]))
			if err != nil {
				return "", false
			}
			user, pass, hasColon := strings.Cut(string(decoded), ":")
			if !hasColon {
				return "", false
			}
			return s.cfg.Authenticator.AuthenticateProxyToken(r.Context(), strings.TrimSpace(user), strings.TrimSpace(pass))
		}
		if len(authHdr) > 7 && strings.EqualFold(authHdr[:7], "Bearer ") {
			return s.cfg.Authenticator.AuthenticateProxyToken(r.Context(), "", strings.TrimSpace(authHdr[7:]))
		}
		return "", false
	}
	if tok := strings.TrimSpace(r.Header.Get("X-FDBase-Plugin-Token")); tok != "" {
		return s.cfg.Authenticator.AuthenticateProxyToken(r.Context(), "", tok)
	}
	return "", false
}

func (s *Server) authorizeTarget(slug, rawHostPort string, defaultPort int) (targetHost string, targetPort int, status int, reason string) {
	host, port, err := parseHostPort(rawHostPort, defaultPort)
	if err != nil {
		return "", 0, http.StatusBadRequest, "invalid target host:port"
	}
	if _, portOK := s.allowedPorts[port]; !portOK {
		return "", 0, http.StatusForbidden, fmt.Sprintf("destination port %d is not permitted", port)
	}
	if netsec.IsBlockedMetadataHost(host) {
		s.deniedSSRFTotal.Add(1)
		return "", 0, http.StatusForbidden, "cloud metadata host is blocked"
	}
	// Reject raw IP literals unconditionally unless netsec policy explicitly allows loopback for local test mocks
	// AND the plugin explicitly allowlisted the literal (in production, egressDomains are DNS names only).
	if ip, ipErr := netip.ParseAddr(host); ipErr == nil {
		if err := s.cfg.NetsecPolicy.ValidateIPPort(ip, port); err != nil {
			s.deniedSSRFTotal.Add(1)
			return "", 0, http.StatusForbidden, "direct IP egress blocked by netsec policy"
		}
	}

	if s.cfg.PolicyResolver == nil {
		s.deniedDomainTotal.Add(1)
		return "", 0, http.StatusForbidden, "egress policy resolver unavailable"
	}
	allowedDomains, found := s.cfg.PolicyResolver.AllowedEgressDomains(slug)
	if !found || len(allowedDomains) == 0 {
		s.deniedDomainTotal.Add(1)
		return "", 0, http.StatusForbidden, fmt.Sprintf("plugin %q has no declared egressDomains", slug)
	}
	if !HostMatchesEgressDomains(host, allowedDomains) {
		s.deniedDomainTotal.Add(1)
		return "", 0, http.StatusForbidden, fmt.Sprintf("egress host %q is not in plugin %q allowlist", host, slug)
	}
	return host, port, 0, ""
}

func (s *Server) handleConnect(w http.ResponseWriter, r *http.Request, slug string) {
	host, port, denyStatus, denyReason := s.authorizeTarget(slug, r.Host, 443)
	if denyStatus != 0 {
		http.Error(w, denyReason, denyStatus)
		return
	}

	select {
	case s.tunnelSem <- struct{}{}:
		defer func() { <-s.tunnelSem }()
	default:
		http.Error(w, "proxy tunnel capacity reached", http.StatusServiceUnavailable)
		return
	}

	dialCtx, cancel := context.WithTimeout(r.Context(), s.cfg.DialTimeout)
	targetAddr := net.JoinHostPort(host, strconv.Itoa(port))
	upstream, err := s.dialContext(dialCtx, "tcp", targetAddr)
	cancel()
	if err != nil {
		if errors.Is(err, netsec.ErrSSRFBlocked) {
			s.deniedSSRFTotal.Add(1)
			http.Error(w, "egress blocked by netsec ssrf policy", http.StatusForbidden)
			return
		}
		http.Error(w, "upstream dial failed", http.StatusBadGateway)
		return
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = upstream.Close()
		http.Error(w, "proxy hijacking unsupported", http.StatusInternalServerError)
		return
	}
	clientConn, clientRW, err := hj.Hijack()
	if err != nil {
		_ = upstream.Close()
		return
	}

	s.allowedTotal.Add(1)
	s.activeTunnels.Add(1)
	defer func() {
		s.activeTunnels.Add(-1)
		_ = upstream.Close()
		_ = clientConn.Close()
	}()

	if _, err := clientConn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n")); err != nil {
		return
	}

	var clientReader io.Reader = clientConn
	if clientRW != nil && clientRW.Reader != nil && clientRW.Reader.Buffered() > 0 {
		clientReader = io.MultiReader(&bufferedPrefixReader{br: clientRW.Reader}, clientConn)
	}

	errCh := make(chan error, 2)
	go func() {
		_, cpErr := io.Copy(upstream, clientReader)
		closeWrite(upstream)
		errCh <- cpErr
	}()
	go func() {
		_, cpErr := io.Copy(clientConn, upstream)
		closeWrite(clientConn)
		errCh <- cpErr
	}()
	<-errCh
}

func (s *Server) handleForwardHTTP(w http.ResponseWriter, r *http.Request, slug string) {
	if r.URL == nil || r.URL.Host == "" {
		http.Error(w, "absolute proxy URL required", http.StatusBadRequest)
		return
	}
	scheme := strings.ToLower(strings.TrimSpace(r.URL.Scheme))
	if scheme != "http" && scheme != "https" {
		http.Error(w, "unsupported proxy scheme", http.StatusForbidden)
		return
	}
	defaultPort := 80
	if scheme == "https" {
		defaultPort = 443
	}
	host, port, denyStatus, denyReason := s.authorizeTarget(slug, r.URL.Host, defaultPort)
	if denyStatus != 0 {
		http.Error(w, denyReason, denyStatus)
		return
	}

	outURL := *r.URL
	outURL.Scheme = scheme
	if (scheme == "http" && port == 80) || (scheme == "https" && port == 443) {
		outURL.Host = host
	} else {
		outURL.Host = net.JoinHostPort(host, strconv.Itoa(port))
	}

	outReq := r.Clone(r.Context())
	outReq.URL = &outURL
	outReq.RequestURI = ""
	outReq.Host = outURL.Host
	stripHopByHopHeaders(outReq.Header)
	outReq.Header.Del("Proxy-Authorization")
	outReq.Header.Del("X-FDBase-Plugin-Token")

	resp, err := s.httpTransport.RoundTrip(outReq)
	if err != nil {
		if errors.Is(err, netsec.ErrSSRFBlocked) {
			s.deniedSSRFTotal.Add(1)
			http.Error(w, "egress blocked by netsec ssrf policy", http.StatusForbidden)
			return
		}
		http.Error(w, "upstream request failed", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	s.allowedTotal.Add(1)
	stripHopByHopHeaders(resp.Header)
	for k, vals := range resp.Header {
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

// HostMatchesEgressDomains checks whether host matches at least one declared egressDomain
// entry. Supports exact domain match ("api.github.com") and single/multi-label subdomain
// wildcards ("*.slack.com"). Bare wildcards ("*") and empty patterns are always rejected.
func HostMatchesEgressDomains(host string, domains []string) bool {
	h := normalizeDomain(host)
	if h == "" {
		return false
	}
	for _, raw := range domains {
		pattern := normalizeDomain(raw)
		if pattern == "" || pattern == "*" || pattern == "*." {
			continue
		}
		// Strip optional scheme or path if a manifest mistakenly supplied a URL-like prefix.
		if strings.Contains(pattern, "://") {
			if u, err := url.Parse(pattern); err == nil && u.Hostname() != "" {
				pattern = normalizeDomain(u.Hostname())
			} else {
				continue
			}
		}
		if strings.HasPrefix(pattern, "*.") {
			suffix := pattern[1:] // ".example.com"
			if len(suffix) <= 1 || strings.Contains(suffix, "*") {
				continue
			}
			// Require at least one non-empty label before the dot; do not match apex itself.
			if strings.HasSuffix(h, suffix) && len(h) > len(suffix) {
				return true
			}
			continue
		}
		if strings.Contains(pattern, "*") {
			continue
		}
		if h == pattern {
			return true
		}
	}
	return false
}

func normalizeDomain(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimSuffix(s, ".")
	return s
}

func parseHostPort(raw string, defaultPort int) (string, int, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", 0, errors.New("empty host")
	}
	if strings.ContainsAny(raw, "/\\@ \t\r\n") {
		return "", 0, errors.New("illegal characters in host")
	}
	host, portStr, err := net.SplitHostPort(raw)
	if err != nil {
		// No port supplied; accept bare host or bracketed IPv6 literal.
		host = strings.TrimPrefix(strings.TrimSuffix(raw, "]"), "[")
		if host == "" {
			return "", 0, errors.New("empty host")
		}
		return host, defaultPort, nil
	}
	port, pErr := strconv.Atoi(portStr)
	if pErr != nil || port <= 0 || port > 65535 {
		return "", 0, fmt.Errorf("invalid port %q", portStr)
	}
	return host, port, nil
}

func stripHopByHopHeaders(h http.Header) {
	if h == nil {
		return
	}
	for _, connVal := range h.Values("Connection") {
		for _, field := range strings.Split(connVal, ",") {
			if name := strings.TrimSpace(field); name != "" {
				h.Del(name)
			}
		}
	}
	for _, key := range []string{
		"Connection",
		"Proxy-Connection",
		"Keep-Alive",
		"Proxy-Authenticate",
		"Proxy-Authorization",
		"Te",
		"Trailer",
		"Transfer-Encoding",
		"Upgrade",
	} {
		h.Del(key)
	}
}

func closeWrite(c net.Conn) {
	type halfCloser interface {
		CloseWrite() error
	}
	if hc, ok := c.(halfCloser); ok {
		_ = hc.CloseWrite()
	}
}

type bufferedPrefixReader struct {
	br *bufio.Reader
}

func (b *bufferedPrefixReader) Read(p []byte) (int, error) {
	n := b.br.Buffered()
	if n <= 0 {
		return 0, io.EOF
	}
	if len(p) > n {
		p = p[:n]
	}
	return b.br.Read(p)
}
