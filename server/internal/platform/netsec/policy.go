// Package netsec provides L0 stdlib-only network security primitives for outbound HTTP/TCP
// connections across FDBase (SSRF protection, DNS-rebinding-resistant DialContext,
// same-origin redirect guards, and streaming response body caps).
package netsec

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	// DefaultMaxRedirects is the default maximum number of same-origin HTTP 3xx hops allowed.
	DefaultMaxRedirects = 5

	// DefaultDialTimeout is the default TCP connection establishment timeout.
	DefaultDialTimeout = 10 * time.Second

	// DefaultKeepAlive is the default TCP keep-alive probe interval.
	DefaultKeepAlive = 30 * time.Second

	// MaxProbeBodyBytes caps provider probe responses at 1 MiB.
	MaxProbeBodyBytes int64 = 1 << 20

	// MaxDiscoverBodyBytes caps upstream model discovery responses at 4 MiB.
	MaxDiscoverBodyBytes int64 = 4 << 20
)

var (
	// ErrSSRFBlocked indicates a target host, resolved IP, or port violated the SSRF policy.
	ErrSSRFBlocked = errors.New("netsec: ssrf blocked")

	// ErrCrossOriginRedirect indicates an HTTP 3xx redirect attempted to change scheme, host, or port.
	ErrCrossOriginRedirect = errors.New("netsec: cross-origin redirect blocked")

	// ErrTooManyRedirects indicates an HTTP request exceeded the configured maximum redirect hops.
	ErrTooManyRedirects = errors.New("netsec: too many redirects")

	// ErrBodyTooLarge indicates a response body exceeded the configured byte ceiling.
	ErrBodyTooLarge = errors.New("netsec: response body too large")

	// ErrInvalidURL indicates a target URL failed structural or scheme validation.
	ErrInvalidURL = errors.New("netsec: invalid url")
)

var (
	prefixIPv4LinkLocal   = netip.MustParsePrefix("169.254.0.0/16")
	prefixIPv6LinkLocal   = netip.MustParsePrefix("fe80::/10")
	prefixAWSIPv6Meta     = netip.MustParsePrefix("fd00:ec2::254/128")
	prefixAliyunMeta      = netip.MustParsePrefix("100.100.100.200/32")
	prefixIPv4ThisNetwork = netip.MustParsePrefix("0.0.0.0/8")
	prefixIPv6Unspecified = netip.MustParsePrefix("::/128")
	prefixIPv4Broadcast   = netip.MustParsePrefix("255.255.255.255/32")
	prefixIPv4Reserved    = netip.MustParsePrefix("240.0.0.0/4")
	prefixNAT64WellKnown  = netip.MustParsePrefix("64:ff9b::/96")
	prefixNAT64Local      = netip.MustParsePrefix("64:ff9b:1::/48")
	prefixIPv6SixToFour   = netip.MustParsePrefix("2002::/16")
	prefixIPv6Teredo      = netip.MustParsePrefix("2001::/32")
	prefixIPv6SiteLocal   = netip.MustParsePrefix("fec0::/10")
	prefixIPv6Compat      = netip.MustParsePrefix("::/96")
	prefixIPv4IETFProto   = netip.MustParsePrefix("192.0.0.0/24")
	prefixIPv4Benchmark   = netip.MustParsePrefix("198.18.0.0/15")
	prefixTailnetCGNAT    = netip.MustParsePrefix("100.64.0.0/10")

	prefixRFC1918_10  = netip.MustParsePrefix("10.0.0.0/8")
	prefixRFC1918_172 = netip.MustParsePrefix("172.16.0.0/12")
	prefixRFC1918_192 = netip.MustParsePrefix("192.168.0.0/16")
	prefixIPv6ULA     = netip.MustParsePrefix("fc00::/7")
)

// LookupNetIPFunc resolves a hostname to netip.Addr records (compatible with net.Resolver.LookupNetIP).
type LookupNetIPFunc func(ctx context.Context, network, host string) ([]netip.Addr, error)

// Policy defines outbound network SSRF boundaries for dialers and HTTP clients.
//
// Invariants enforced unconditionally regardless of policy flags:
//   - Cloud metadata & link-local ranges: 169.254.0.0/16, fe80::/10, fd00:ec2::254/128, 100.100.100.200/32
//   - Unspecified / this-network / multicast / broadcast: 0.0.0.0/8, ::/128, 224.0.0.0/4, ff00::/8, 255.255.255.255/32
//   - Cloud metadata hostnames: metadata.google.internal, metadata.goog, metadata, instance-data
type Policy struct {
	// AllowPrivateLocal permits loopback (127.0.0.0/8, ::1), RFC1918/ULA private LAN,
	// and Tailnet/CGNAT (100.64.0.0/10) destinations for local providers (is_local=true).
	// Unconditionally blocked metadata ranges and BlockedPorts remain enforced.
	AllowPrivateLocal bool

	// AllowLoopback permits loopback (127.0.0.0/8, ::1, localhost) destinations independently
	// of RFC1918/ULA private LAN access (useful for local loopback test servers without
	// opening private LAN ranges).
	AllowLoopback bool

	// AllowPrivateLAN permits RFC1918/ULA private LAN (10/8, 172.16/12, 192.168/16, fc00::/7)
	// and Tailnet/CGNAT (100.64.0.0/10) destinations even when AllowPrivateLocal is false
	// (controlled by FDBASE_GATEWAY_ALLOW_PRIVATE_LAN). Loopback remains blocked unless
	// AllowPrivateLocal or AllowLoopback is true.
	AllowPrivateLAN bool

	// LocalOnly restricts destinations strictly to loopback / private LAN / Tailnet addresses
	// (rejecting all public internet IPs) so is_local=true providers cannot exfiltrate data
	// to external cloud endpoints while passing local_only space policies.
	LocalOnly bool

	// DisableProxy clears http.Transport.Proxy (default behavior of NewSafeTransport).
	// Retained for explicit caller intent; NewSafeTransport disables env proxies unless AllowProxy is true.
	DisableProxy bool

	// AllowProxy explicitly opts into http.ProxyFromEnvironment when DisableProxy is false.
	// Defaults to false to prevent HTTP_PROXY environment variables from bypassing SafeDialContext.
	AllowProxy bool

	// BlockedPorts lists TCP destination ports denied on loopback and private/Tailnet targets
	// (such as fdbased's own listening port) to prevent self-loop DoS.
	BlockedPorts []int

	// MaxRedirects overrides DefaultMaxRedirects (5) when > 0.
	MaxRedirects int

	// DialTimeout overrides DefaultDialTimeout (10s) when > 0.
	DialTimeout time.Duration

	// KeepAlive overrides DefaultKeepAlive (30s) when > 0.
	KeepAlive time.Duration

	// LookupNetIP optionally overrides net.DefaultResolver.LookupNetIP (useful in tests).
	LookupNetIP LookupNetIPFunc
}

// PolicyForProvider builds a Policy for a gateway provider based on its is_local flag,
// the global FDBASE_GATEWAY_ALLOW_PRIVATE_LAN setting, and optional self-loop blocked ports.
// Always sets DisableProxy=true, and enforces LocalOnly=true when isLocal is true so
// local providers cannot dial public internet IPs.
func PolicyForProvider(isLocal, allowPrivateLAN bool, blockedPorts ...int) Policy {
	var ports []int
	for _, p := range blockedPorts {
		if p > 0 && p <= 65535 {
			ports = append(ports, p)
		}
	}
	return Policy{
		AllowPrivateLocal: isLocal,
		LocalOnly:         isLocal,
		AllowPrivateLAN:   allowPrivateLAN,
		DisableProxy:      true,
		BlockedPorts:      ports,
	}
}

// PolicyForDraftProvider builds a Policy for unsaved draft probe/discover requests.
// When allowPrivateLAN is false and isLocal is true, only loopback targets are permitted
// (preventing RFC1918/Tailnet LAN scanning via draft endpoints while keeping localhost engines working).
func PolicyForDraftProvider(isLocal, allowPrivateLAN bool, blockedPorts ...int) Policy {
	var ports []int
	for _, p := range blockedPorts {
		if p > 0 && p <= 65535 {
			ports = append(ports, p)
		}
	}
	if isLocal {
		return Policy{
			AllowPrivateLocal: allowPrivateLAN,
			AllowLoopback:     true,
			AllowPrivateLAN:   allowPrivateLAN,
			LocalOnly:         true,
			DisableProxy:      true,
			BlockedPorts:      ports,
		}
	}
	return Policy{
		AllowPrivateLAN: allowPrivateLAN,
		DisableProxy:    true,
		BlockedPorts:    ports,
	}
}

// ParseListenPort parses a port string (e.g. "8080" or ":8080") into a TCP port number.
// Returns 0 if the input cannot be parsed as a valid port in [1, 65535].
func ParseListenPort(raw string) int {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0
	}
	if strings.Contains(trimmed, ":") {
		if _, portPart, err := net.SplitHostPort(trimmed); err == nil {
			trimmed = portPart
		} else {
			trimmed = strings.TrimPrefix(trimmed, ":")
		}
	}
	p, err := strconv.Atoi(trimmed)
	if err != nil || p <= 0 || p > 65535 {
		return 0
	}
	return p
}

// IsBlockedMetadataHost reports whether host matches a permanently banned cloud metadata hostname.
func IsBlockedMetadataHost(host string) bool {
	return isBlockedMetadataHostNormalized(normalizeHost(host))
}

func isBlockedMetadataHostNormalized(h string) bool {
	if h == "" {
		return false
	}
	switch h {
	case "metadata.google.internal",
		"metadata.goog",
		"metadata.azure.internal",
		"metadata",
		"instance-data",
		"169.254.169.254",
		"169.254.170.2",
		"100.100.100.200",
		"fd00:ec2::254":
		return true
	}
	if strings.HasSuffix(h, ".metadata.google.internal") || strings.HasSuffix(h, ".metadata.goog") {
		return true
	}
	return false
}

// IsLoopbackHost reports whether host is a standard loopback hostname alias.
func IsLoopbackHost(host string) bool {
	return isLoopbackHostname(normalizeHost(host))
}

// ParseIPOrObfuscated parses standard IP literals as well as integer/octal/hex/shortened IPv4 forms
// (e.g. 2130706433, 0x7f000001, 0177.0.0.1, 127.1) to block SSRF parser differentials.
func ParseIPOrObfuscated(host string) (netip.Addr, bool) {
	return parseIPOrObfuscatedNormalized(normalizeHost(host))
}

func parseIPOrObfuscatedNormalized(h string) (netip.Addr, bool) {
	if h == "" {
		return netip.Addr{}, false
	}
	hasColon := strings.IndexByte(h, ':') >= 0
	// Fast reject non-IP hostnames (e.g. "api.openai.com"): standard/obfuscated IPv4 literals
	// always start with an ASCII digit (decimal, octal, or 0x hex), and IPv6 literals contain ':'.
	if !hasColon && (h[0] < '0' || h[0] > '9') {
		return netip.Addr{}, false
	}
	if hasColon {
		if addr, err := netip.ParseAddr(h); err == nil {
			return addr.WithZone("").Unmap(), true
		}
		return netip.Addr{}, false
	}
	var vals [4]uint64
	count := 0
	rem := h
	for {
		if count >= 4 {
			return netip.Addr{}, false
		}
		dot := strings.IndexByte(rem, '.')
		var part string
		if dot >= 0 {
			part = rem[:dot]
			rem = rem[dot+1:]
		} else {
			part = rem
		}
		if part == "" {
			return netip.Addr{}, false
		}
		v, err := strconv.ParseUint(part, 0, 32)
		if err != nil {
			return netip.Addr{}, false
		}
		vals[count] = v
		count++
		if dot < 0 {
			break
		}
	}
	var combined uint32
	switch count {
	case 1:
		combined = uint32(vals[0])
	case 2:
		if vals[0] > 0xff || vals[1] > 0xffffff {
			return netip.Addr{}, false
		}
		combined = uint32(vals[0]<<24 | vals[1])
	case 3:
		if vals[0] > 0xff || vals[1] > 0xff || vals[2] > 0xffff {
			return netip.Addr{}, false
		}
		combined = uint32(vals[0]<<24 | vals[1]<<16 | vals[2])
	case 4:
		if vals[0] > 0xff || vals[1] > 0xff || vals[2] > 0xff || vals[3] > 0xff {
			return netip.Addr{}, false
		}
		combined = uint32(vals[0]<<24 | vals[1]<<16 | vals[2]<<8 | vals[3])
	}
	return netip.AddrFrom4([4]byte{
		byte(combined >> 24),
		byte(combined >> 16),
		byte(combined >> 8),
		byte(combined),
	}), true
}

// ValidateAddr checks whether addr is allowed by p without checking a destination port.
func (p Policy) ValidateAddr(addr netip.Addr) error {
	return p.ValidateIPPort(addr, 0)
}

// ValidateIPPort checks whether connecting to (addr, port) is permitted by p.
// IPv4-mapped IPv6 addresses (e.g. ::ffff:169.254.169.254) are unmapped prior to classification.
func (p Policy) ValidateIPPort(addr netip.Addr, port int) error {
	if !addr.IsValid() {
		return fmt.Errorf("%w: invalid IP address", ErrSSRFBlocked)
	}
	// Strip IPv6 zone if present and unmap ::ffff:a.b.c.d into pure IPv4.
	addr = addr.WithZone("").Unmap()

	// 1. Unconditionally blocked ranges (metadata, link-local, unspecified, multicast, broadcast).
	if reason := permanentBlockReason(addr); reason != "" {
		return fmt.Errorf("%w: %s (%s)", ErrSSRFBlocked, reason, addr)
	}

	// 2. Loopback: allowed ONLY when AllowPrivateLocal or AllowLoopback is true.
	if addr.IsLoopback() {
		if !p.AllowPrivateLocal && !p.AllowLoopback {
			return fmt.Errorf("%w: loopback address %s is blocked", ErrSSRFBlocked, addr)
		}
		if p.isBlockedPort(port) {
			return fmt.Errorf("%w: loopback port %d on %s is blocked", ErrSSRFBlocked, port, addr)
		}
		return nil
	}

	// 3. RFC1918 / IPv6 ULA / Tailnet CGNAT (100.64.0.0/10):
	//    allowed when AllowPrivateLocal=true or AllowPrivateLAN=true.
	if isPrivateOrTailnet(addr) {
		if !p.AllowPrivateLocal && !p.AllowPrivateLAN {
			return fmt.Errorf("%w: private/tailnet address %s is blocked", ErrSSRFBlocked, addr)
		}
		if p.isBlockedPort(port) {
			return fmt.Errorf("%w: private port %d on %s is blocked", ErrSSRFBlocked, port, addr)
		}
		return nil
	}

	// 4. Public internet IP: blocked when LocalOnly is enabled (is_local=true providers).
	if p.LocalOnly {
		return fmt.Errorf("%w: public address %s is blocked for local-only policy", ErrSSRFBlocked, addr)
	}

	return nil
}

// ValidateURL performs pre-flight validation of scheme, credentials, host, IP literal, and blocked port.
// Note: DNS-rebinding defense is additionally enforced inside SafeDialContext after DNS resolution.
func (p Policy) ValidateURL(rawURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: empty url", ErrInvalidURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidURL, err)
	}
	if u.Scheme != "http" && u.Scheme != "https" && !strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https") {
		return nil, fmt.Errorf("%w: unsupported scheme %q", ErrInvalidURL, u.Scheme)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: embedded userinfo is not allowed", ErrInvalidURL)
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return nil, fmt.Errorf("%w: missing host", ErrInvalidURL)
	}
	lowerHost := normalizeHost(host)
	if isBlockedMetadataHostNormalized(lowerHost) {
		return nil, fmt.Errorf("%w: metadata host %q is blocked", ErrSSRFBlocked, host)
	}

	port, err := effectiveURLPort(u)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidURL, err)
	}

	if addr, ok := parseIPOrObfuscatedNormalized(lowerHost); ok {
		if err := p.ValidateIPPort(addr, port); err != nil {
			return nil, err
		}
		return u, nil
	}

	if isLoopbackHostname(lowerHost) {
		if !p.AllowPrivateLocal && !p.AllowLoopback {
			return nil, fmt.Errorf("%w: loopback host %q is blocked", ErrSSRFBlocked, host)
		}
		if p.isBlockedPort(port) {
			return nil, fmt.Errorf("%w: loopback port %d on %q is blocked", ErrSSRFBlocked, port, host)
		}
	}

	return u, nil
}

func (p Policy) isBlockedPort(port int) bool {
	if port <= 0 || len(p.BlockedPorts) == 0 {
		return false
	}
	for _, bp := range p.BlockedPorts {
		if bp > 0 && bp == port {
			return true
		}
	}
	return false
}

func (p Policy) effectiveMaxRedirects() int {
	if p.MaxRedirects > 0 {
		return p.MaxRedirects
	}
	return DefaultMaxRedirects
}

func (p Policy) effectiveDialTimeout() time.Duration {
	if p.DialTimeout > 0 {
		return p.DialTimeout
	}
	return DefaultDialTimeout
}

func (p Policy) effectiveKeepAlive() time.Duration {
	if p.KeepAlive > 0 {
		return p.KeepAlive
	}
	return DefaultKeepAlive
}

func (p Policy) lookupIP(ctx context.Context, network, host string) ([]netip.Addr, error) {
	if p.LookupNetIP != nil {
		return p.LookupNetIP(ctx, network, host)
	}
	return net.DefaultResolver.LookupNetIP(ctx, network, host)
}

func permanentBlockReason(addr netip.Addr) string {
	if addr.Is4() {
		switch {
		case prefixIPv4LinkLocal.Contains(addr):
			return "ipv4 link-local/metadata range 169.254.0.0/16 is permanently blocked"
		case prefixAliyunMeta.Contains(addr):
			return "cloud metadata address 100.100.100.200 is permanently blocked"
		case prefixIPv4ThisNetwork.Contains(addr):
			return "ipv4 unspecified range 0.0.0.0/8 is permanently blocked"
		case addr.IsMulticast() || prefixIPv4Broadcast.Contains(addr):
			return "multicast/broadcast address is permanently blocked"
		case prefixIPv4Reserved.Contains(addr):
			return "reserved ipv4 range 240.0.0.0/4 is permanently blocked"
		case prefixIPv4IETFProto.Contains(addr):
			return "ietf protocol assignments range 192.0.0.0/24 is permanently blocked"
		case prefixIPv4Benchmark.Contains(addr):
			return "benchmarking range 198.18.0.0/15 is permanently blocked"
		default:
			return ""
		}
	}
	switch {
	case prefixIPv6LinkLocal.Contains(addr):
		return "ipv6 link-local range fe80::/10 is permanently blocked"
	case prefixAWSIPv6Meta.Contains(addr):
		return "aws ipv6 metadata address fd00:ec2::254 is permanently blocked"
	case prefixIPv6Unspecified.Contains(addr) || addr.IsUnspecified():
		return "unspecified address is permanently blocked"
	case addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast():
		return "link-local address is permanently blocked"
	case addr.IsMulticast():
		return "multicast/broadcast address is permanently blocked"
	case prefixNAT64WellKnown.Contains(addr):
		return "ipv6 nat64 well-known range 64:ff9b::/96 is permanently blocked"
	case prefixNAT64Local.Contains(addr):
		return "ipv6 nat64 local-use range 64:ff9b:1::/48 is permanently blocked"
	case prefixIPv6SixToFour.Contains(addr):
		return "ipv6 6to4 tunneling range 2002::/16 is permanently blocked"
	case prefixIPv6Teredo.Contains(addr):
		return "ipv6 teredo tunneling range 2001::/32 is permanently blocked"
	case prefixIPv6SiteLocal.Contains(addr):
		return "deprecated ipv6 site-local range fec0::/10 is permanently blocked"
	case !addr.IsLoopback() && prefixIPv6Compat.Contains(addr):
		return "deprecated ipv4-compatible ipv6 range ::/96 is permanently blocked"
	default:
		return ""
	}
}

func isPrivateOrTailnet(addr netip.Addr) bool {
	if addr.IsPrivate() {
		return true
	}
	return addr.Is4() && prefixTailnetCGNAT.Contains(addr)
}

func normalizeHost(host string) string {
	h := strings.TrimSpace(host)
	h = strings.TrimSuffix(h, ".")
	for i := 0; i < len(h); i++ {
		if h[i] >= 'A' && h[i] <= 'Z' || h[i] >= 0x80 {
			return strings.ToLower(h)
		}
	}
	return h
}

func equalNormalizedHost(a, b string) bool {
	ha := strings.TrimSuffix(strings.TrimSpace(a), ".")
	hb := strings.TrimSuffix(strings.TrimSpace(b), ".")
	return ha != "" && strings.EqualFold(ha, hb)
}

func isLoopbackHostname(lowerHost string) bool {
	switch lowerHost {
	case "localhost", "ip6-localhost", "ip6-loopback":
		return true
	}
	return strings.HasSuffix(lowerHost, ".localhost")
}

func effectiveURLPort(u *url.URL) (int, error) {
	if u == nil {
		return 0, errors.New("nil url")
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n <= 0 || n > 65535 {
			return 0, fmt.Errorf("invalid port %q", p)
		}
		return n, nil
	}
	switch {
	case u.Scheme == "http" || strings.EqualFold(u.Scheme, "http"):
		return 80, nil
	case u.Scheme == "https" || strings.EqualFold(u.Scheme, "https"):
		return 443, nil
	default:
		return 0, fmt.Errorf("cannot determine default port for scheme %q", u.Scheme)
	}
}
