package gitkb

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// WebhookReplayWindow is the ±300s replay-protection window for signed webhook timestamps.
	WebhookReplayWindow = 300 * time.Second

	gitLFSPointerPrefix = "version https://git-lfs.github.com/spec/v1"
)

var (
	// Always-blocked networks (even when allowLAN is true):
	// unspecified, loopback, link-local / cloud metadata, multicast, reserved.
	alwaysBlockedPrefixes = mustParsePrefixes(
		"0.0.0.0/8",
		"127.0.0.0/8",
		"169.254.0.0/16", // includes AWS/GCP/Azure metadata 169.254.169.254
		"224.0.0.0/4",
		"240.0.0.0/4",
		"::/128",
		"::1/128",
		"fe80::/10",
		"ff00::/8",
	)

	// Private/LAN networks blocked by default unless allowLAN is explicitly enabled.
	lanPrefixes = mustParsePrefixes(
		"10.0.0.0/8",
		"172.16.0.0/12",
		"192.168.0.0/16",
		"100.64.0.0/10", // CGNAT / Tailscale
		"fc00::/7",      // IPv6 ULA
	)

	// Pre-index secret detection regular expressions.
	rePrivateKeyBlock = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)
	reGitHubToken     = regexp.MustCompile(`(?:^|[^A-Za-z0-9_])(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})`)
	reOpenAISKToken   = regexp.MustCompile(`(?:^|[^A-Za-z0-9_-])(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})`)
	reAWSAccessKey    = regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)
	reGitLabPAT       = regexp.MustCompile(`(?:^|[^A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{16,}`)
	reSlackToken      = regexp.MustCompile(`(?:^|[^A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}`)

	secretKeyFileExts = map[string]bool{
		".pem": true,
		".key": true,
		".p12": true,
		".pfx": true,
		".jks": true,
	}

	secretKeyFileNames = map[string]bool{
		"id_rsa":     true,
		"id_dsa":     true,
		"id_ecdsa":   true,
		"id_ed25519": true,
	}
)

func mustParsePrefixes(cidrs ...string) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(cidrs))
	for _, c := range cidrs {
		out = append(out, netip.MustParsePrefix(c))
	}
	return out
}

// URLValidationOptions configures SSRF validation for ValidateRemoteURLWithOptions.
type URLValidationOptions struct {
	// AllowLAN permits RFC1918/ULA private addresses (10/8, 172.16/12, 192.168/16, fc00::/7)
	// for self-hosted LAN Git servers. Loopback and 169.254.0.0/16 metadata are ALWAYS blocked.
	AllowLAN bool
	// AllowLocalForTest is a non-production testing option that permits local filesystem
	// paths / file:// URLs and loopback Git test servers. Cloud metadata (169.254.0.0/16)
	// remains unconditionally blocked.
	AllowLocalForTest bool
	// LookupIP optionally overrides DNS resolution (useful for deterministic SSRF tests).
	LookupIP func(ctx context.Context, host string) ([]net.IP, error)
}

// ValidateRemoteURL validates a Git remote URL against SSRF policy:
//   - Permits only https:// and ssh:// schemes by default.
//   - Hard-blocks loopback (127.0.0.0/8, ::1, localhost), link-local & cloud metadata
//     (169.254.0.0/16 including 169.254.169.254, fe80::/10), unspecified, and multicast IPs.
//   - Blocks RFC1918 / RFC4193 private networks (10/8, 172.16/12, 192.168/16, fc00::/7)
//     unless allowLAN is explicitly true.
func ValidateRemoteURL(rawURL string, allowLAN bool) error {
	return ValidateRemoteURLWithOptions(rawURL, URLValidationOptions{AllowLAN: allowLAN})
}

// ValidateRemoteURLWithOptions validates a Git remote URL with explicit SSRF options.
func ValidateRemoteURLWithOptions(rawURL string, opts URLValidationOptions) error {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return fmt.Errorf("%w: remote_url is required", ErrInvalidInput)
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] <= 0x20 || trimmed[i] == 0x7f {
			return fmt.Errorf("%w: remote_url contains whitespace or control characters", ErrSSRFBlocked)
		}
	}
	// Block git argument injection (e.g. --upload-pack=...).
	if strings.HasPrefix(trimmed, "-") {
		return fmt.Errorf("%w: remote_url must not start with '-'", ErrSSRFBlocked)
	}
	// Block git ext:: / fd:: remote helper execution vectors unconditionally.
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "ext::") || strings.HasPrefix(lower, "fd::") {
		return fmt.Errorf("%w: disallowed git remote helper syntax", ErrSSRFBlocked)
	}

	// Non-production test mode: allow absolute local filesystem paths or file:// URLs.
	if opts.AllowLocalForTest && isLocalFilesystemPath(trimmed) {
		if strings.Contains(trimmed, "..") {
			return fmt.Errorf("%w: local test path must not contain '..'", ErrSSRFBlocked)
		}
		return nil
	}

	parsed, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("%w: malformed remote_url: %v", ErrInvalidInput, err)
	}

	scheme := strings.ToLower(parsed.Scheme)
	switch scheme {
	case "https", "ssh":
		// Allowed default schemes.
	case "file":
		if !opts.AllowLocalForTest {
			return fmt.Errorf("%w: file:// protocol is forbidden", ErrSSRFBlocked)
		}
		if parsed.Host != "" && parsed.Host != "localhost" {
			return fmt.Errorf("%w: remote file:// host is forbidden", ErrSSRFBlocked)
		}
		if strings.Contains(parsed.Path, "..") {
			return fmt.Errorf("%w: file:// path traversal is forbidden", ErrSSRFBlocked)
		}
		return nil
	case "http":
		if !opts.AllowLocalForTest {
			return fmt.Errorf("%w: cleartext http:// scheme is blocked (use https:// or ssh://)", ErrSSRFBlocked)
		}
	default:
		return fmt.Errorf("%w: unsupported scheme %q (only https:// and ssh:// are allowed)", ErrSSRFBlocked, scheme)
	}

	host := strings.TrimSpace(parsed.Hostname())
	if host == "" {
		return fmt.Errorf("%w: missing host in remote_url", ErrSSRFBlocked)
	}
	hostLower := strings.ToLower(strings.TrimSuffix(host, "."))

	// Unconditionally block cloud metadata hostnames.
	if isCloudMetadataHost(hostLower) {
		return fmt.Errorf("%w: cloud metadata host %q is forbidden", ErrSSRFBlocked, host)
	}

	// Block localhost aliases unless explicitly allowed for non-production local testing.
	if isLoopbackHost(hostLower) {
		if !opts.AllowLocalForTest {
			return fmt.Errorf("%w: loopback host %q is forbidden", ErrSSRFBlocked, host)
		}
		return nil
	}

	if strings.HasSuffix(hostLower, ".local") && !opts.AllowLAN && !opts.AllowLocalForTest {
		return fmt.Errorf("%w: mDNS .local host %q is forbidden without allowLAN", ErrSSRFBlocked, host)
	}

	// Direct IP literal (including IPv4-mapped IPv6 and integer/octal/hex obfuscated IPv4).
	if addr, ok := parseIPOrObfuscated(hostLower); ok {
		return checkIPAddress(addr, opts.AllowLAN, opts.AllowLocalForTest)
	}

	// DNS resolution check to catch domains pointing to internal/metadata IPs.
	lookup := opts.LookupIP
	if lookup == nil {
		lookup = defaultLookupIP
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	ips, lookupErr := lookup(ctx, hostLower)
	if lookupErr == nil && len(ips) > 0 {
		for _, ip := range ips {
			if addr, ok := netip.AddrFromSlice(ip); ok {
				if err := checkIPAddress(addr, opts.AllowLAN, opts.AllowLocalForTest); err != nil {
					return fmt.Errorf("%w: host %q resolved to blocked IP %s", err, host, addr.Unmap())
				}
			}
		}
	}

	return nil
}

func defaultLookupIP(ctx context.Context, host string) ([]net.IP, error) {
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	out := make([]net.IP, 0, len(addrs))
	for _, a := range addrs {
		out = append(out, a.IP)
	}
	return out, nil
}

func isLocalFilesystemPath(raw string) bool {
	if strings.HasPrefix(raw, "/") {
		return true
	}
	return false
}

func isCloudMetadataHost(host string) bool {
	switch host {
	case "metadata", "metadata.google.internal", "metadata.goog", "instance-data", "169.254.169.254":
		return true
	}
	return strings.HasSuffix(host, ".metadata.google.internal")
}

func isLoopbackHost(host string) bool {
	switch host {
	case "localhost", "ip6-localhost", "ip6-loopback":
		return true
	}
	return strings.HasSuffix(host, ".localhost")
}

func parseIPOrObfuscated(host string) (netip.Addr, bool) {
	if addr, err := netip.ParseAddr(host); err == nil {
		return addr.Unmap(), true
	}
	// Handle single integer IPv4 (e.g. 2130706433 or 0x7f000001) and dotted octal/hex IPv4 (e.g. 0177.0.0.1, 127.1).
	if ip, ok := parseObfuscatedIPv4(host); ok {
		return ip, true
	}
	return netip.Addr{}, false
}

func parseObfuscatedIPv4(host string) (netip.Addr, bool) {
	parts := strings.Split(host, ".")
	if len(parts) == 0 || len(parts) > 4 {
		return netip.Addr{}, false
	}
	vals := make([]uint64, len(parts))
	for i, p := range parts {
		if p == "" {
			return netip.Addr{}, false
		}
		v, err := strconv.ParseUint(p, 0, 32)
		if err != nil {
			return netip.Addr{}, false
		}
		vals[i] = v
	}

	var combined uint32
	switch len(vals) {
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

func checkIPAddress(addr netip.Addr, allowLAN, allowLocalForTest bool) error {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return fmt.Errorf("%w: invalid IP address", ErrSSRFBlocked)
	}

	// Cloud metadata / link-local is ALWAYS blocked, even in test mode.
	if addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() {
		return fmt.Errorf("%w: link-local / cloud metadata IP %s is forbidden", ErrSSRFBlocked, addr)
	}

	// Loopback is blocked unless explicitly enabled for non-production tests.
	if addr.IsLoopback() {
		if allowLocalForTest {
			return nil
		}
		return fmt.Errorf("%w: loopback IP %s is forbidden", ErrSSRFBlocked, addr)
	}

	for _, pfx := range alwaysBlockedPrefixes {
		if pfx.Contains(addr) {
			return fmt.Errorf("%w: reserved/blocked IP %s is forbidden", ErrSSRFBlocked, addr)
		}
	}

	if !allowLAN {
		for _, pfx := range lanPrefixes {
			if pfx.Contains(addr) {
				return fmt.Errorf("%w: private/LAN IP %s is forbidden without allowLAN", ErrSSRFBlocked, addr)
			}
		}
	}

	return nil
}

// ShouldSkipFile runs the pre-index security, binary, LFS pointer, and default size (1 MiB) scan.
// Skipped files are recorded in git_sync_runs.stats and never written to document_chunks.
func ShouldSkipFile(filePath string, content []byte) (skip bool, reason string) {
	return ShouldSkipFileWithLimit(filePath, content, DefaultMaxFileBytes)
}

// ShouldSkipFileWithLimit runs the pre-index scanner with a custom maxFileBytes threshold.
func ShouldSkipFileWithLimit(filePath string, content []byte, maxFileBytes int64) (skip bool, reason string) {
	normalized := strings.ReplaceAll(strings.TrimSpace(filePath), "\\", "/")
	base := strings.ToLower(path.Base(normalized))

	// 1. Sensitive environment files (.env, .env.local, .env.production, etc.).
	if strings.HasPrefix(base, ".env") {
		return true, "secret_env_file"
	}

	// 2. Private key / keystore filenames & extensions.
	if secretKeyFileNames[base] || secretKeyFileExts[strings.ToLower(path.Ext(base))] {
		return true, "secret_key_file"
	}

	// 3. Oversized files (> max_file_bytes).
	if maxFileBytes <= 0 {
		maxFileBytes = DefaultMaxFileBytes
	}
	if int64(len(content)) > maxFileBytes {
		return true, "file_too_large"
	}

	// 4. Empty or whitespace-only files.
	if len(bytes.TrimSpace(content)) == 0 {
		return true, "empty_file"
	}

	// 5. Binary files (NUL byte or invalid UTF-8).
	if bytes.IndexByte(content, 0) >= 0 || !utf8.Valid(content) {
		return true, "binary_file"
	}

	text := string(content)

	// 6. Git LFS pointer files.
	if strings.HasPrefix(strings.TrimSpace(text), gitLFSPointerPrefix) {
		return true, "git_lfs_pointer"
	}

	// 7. Embedded private key blocks (RSA/EC/OPENSSH/PGP/PKCS8).
	if rePrivateKeyBlock.MatchString(text) {
		return true, "secret_private_key"
	}

	// 8. Cloud credentials & PAT patterns (ghp_/github_pat_/sk-/AKIA/ASIA/glpat-/xox*).
	if reGitHubToken.MatchString(text) ||
		reOpenAISKToken.MatchString(text) ||
		reAWSAccessKey.MatchString(text) ||
		reGitLabPAT.MatchString(text) ||
		reSlackToken.MatchString(text) {
		return true, "secret_credential_pattern"
	}

	return false, ""
}

// VerifyWebhookSignature verifies incoming Git provider webhook signatures in constant time.
// Supported providers:
//   - github:  X-Hub-Signature-256: sha256=<hex(HMAC-SHA256(secret, body))>
//   - gitlab:  X-Gitlab-Token: <secret>
//   - gitee:   X-Gitee-Timestamp (±300s) + X-Gitee-Token = base64(HMAC-SHA256(secret, ts+"\n"+secret)),
//     or X-Gitee-Token = sha256=<hex>/base64/hex HMAC-SHA256 over body
//   - generic: X-Hub-Signature-256 or X-FDBase-Signature (sha256=<hex>), with optional X-FDBase-Timestamp (±300s)
func VerifyWebhookSignature(provider, secret string, headers http.Header, body []byte) error {
	return verifyWebhookSignatureAt(provider, secret, headers, body, time.Now().UTC())
}

func verifyWebhookSignatureAt(provider, secret string, headers http.Header, body []byte, now time.Time) error {
	if secret == "" {
		return fmt.Errorf("%w: webhook secret is empty", ErrInvalidWebhookSignature)
	}
	if headers == nil {
		return fmt.Errorf("%w: missing webhook headers", ErrInvalidWebhookSignature)
	}

	switch strings.ToLower(strings.TrimSpace(provider)) {
	case ProviderGitHub:
		sig := strings.TrimSpace(headers.Get("X-Hub-Signature-256"))
		return verifyHexHMACSHA256(sig, secret, body, "sha256=")

	case ProviderGitLab:
		token := strings.TrimSpace(headers.Get("X-Gitlab-Token"))
		if token == "" {
			return fmt.Errorf("%w: missing X-Gitlab-Token header", ErrInvalidWebhookSignature)
		}
		if subtle.ConstantTimeCompare([]byte(token), []byte(secret)) != 1 {
			return fmt.Errorf("%w: X-Gitlab-Token mismatch", ErrInvalidWebhookSignature)
		}
		return nil

	case ProviderGitee:
		return verifyGiteeWebhook(secret, headers, body, now)

	case ProviderGeneric:
		if ts := strings.TrimSpace(headers.Get("X-FDBase-Timestamp")); ts != "" {
			if err := verifyReplayTimestamp(ts, now); err != nil {
				return err
			}
		}
		sig := strings.TrimSpace(headers.Get("X-Hub-Signature-256"))
		if sig == "" {
			sig = strings.TrimSpace(headers.Get("X-FDBase-Signature"))
		}
		return verifyHexHMACSHA256(sig, secret, body, "sha256=")

	default:
		return fmt.Errorf("%w: unsupported webhook provider %q", ErrInvalidWebhookSignature, provider)
	}
}

func verifyGiteeWebhook(secret string, headers http.Header, body []byte, now time.Time) error {
	tsStr := strings.TrimSpace(headers.Get("X-Gitee-Timestamp"))
	token := strings.TrimSpace(headers.Get("X-Gitee-Token"))

	// Official Gitee HMAC mode: X-Gitee-Timestamp (ms) + X-Gitee-Token = base64(HMAC-SHA256(secret, ts+"\n"+secret)).
	if tsStr != "" {
		if err := verifyReplayTimestamp(tsStr, now); err != nil {
			return err
		}
		if token == "" {
			return fmt.Errorf("%w: missing X-Gitee-Token header", ErrInvalidWebhookSignature)
		}

		// Standard Gitee HMAC over "<timestamp>\n<secret>".
		macSecret := hmacSHA256([]byte(secret), []byte(tsStr+"\n"+secret))
		expectedB64 := base64.StdEncoding.EncodeToString(macSecret)
		if subtle.ConstantTimeCompare([]byte(token), []byte(expectedB64)) == 1 {
			return nil
		}

		// Also accept HMAC over "<timestamp>\n<body>" (hex or base64) for body-bound clients.
		macBody := hmacSHA256([]byte(secret), append([]byte(tsStr+"\n"), body...))
		if subtle.ConstantTimeCompare([]byte(token), []byte(base64.StdEncoding.EncodeToString(macBody))) == 1 ||
			subtle.ConstantTimeCompare([]byte(strings.ToLower(token)), []byte(hex.EncodeToString(macBody))) == 1 {
			return nil
		}
		return fmt.Errorf("%w: Gitee HMAC signature mismatch", ErrInvalidWebhookSignature)
	}

	// Body-HMAC fallback when X-Gitee-Timestamp is omitted.
	if hubSig := strings.TrimSpace(headers.Get("X-Hub-Signature-256")); hubSig != "" {
		return verifyHexHMACSHA256(hubSig, secret, body, "sha256=")
	}
	if token == "" {
		return fmt.Errorf("%w: missing X-Gitee-Token header", ErrInvalidWebhookSignature)
	}
	macBody := hmacSHA256([]byte(secret), body)
	expectedHex := hex.EncodeToString(macBody)
	expectedB64 := base64.StdEncoding.EncodeToString(macBody)
	if subtle.ConstantTimeCompare([]byte(strings.ToLower(token)), []byte("sha256="+expectedHex)) == 1 ||
		subtle.ConstantTimeCompare([]byte(strings.ToLower(token)), []byte(expectedHex)) == 1 ||
		subtle.ConstantTimeCompare([]byte(token), []byte(expectedB64)) == 1 {
		return nil
	}
	return fmt.Errorf("%w: Gitee token/HMAC verification failed", ErrInvalidWebhookSignature)
}

func verifyHexHMACSHA256(sigHeader, secret string, body []byte, prefix string) error {
	if sigHeader == "" {
		return fmt.Errorf("%w: missing signature header", ErrInvalidWebhookSignature)
	}
	if !strings.HasPrefix(strings.ToLower(sigHeader), prefix) {
		return fmt.Errorf("%w: signature must start with %q", ErrInvalidWebhookSignature, prefix)
	}
	rawHex := strings.TrimSpace(sigHeader[len(prefix):])
	gotMAC, err := hex.DecodeString(rawHex)
	if err != nil || len(gotMAC) != sha256.Size {
		return fmt.Errorf("%w: malformed hex HMAC signature", ErrInvalidWebhookSignature)
	}
	expectedMAC := hmacSHA256([]byte(secret), body)
	if !hmac.Equal(gotMAC, expectedMAC) {
		return fmt.Errorf("%w: HMAC-SHA256 mismatch", ErrInvalidWebhookSignature)
	}
	return nil
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

func verifyReplayTimestamp(raw string, now time.Time) error {
	val, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil {
		return fmt.Errorf("%w: invalid timestamp %q", ErrInvalidWebhookSignature, raw)
	}
	var ts time.Time
	// Heuristic: >= 1e12 is Unix milliseconds (Gitee uses ms); otherwise Unix seconds.
	if val >= 1_000_000_000_000 || val <= -1_000_000_000_000 {
		ts = time.UnixMilli(val).UTC()
	} else {
		ts = time.Unix(val, 0).UTC()
	}
	delta := math.Abs(now.Sub(ts).Seconds())
	if delta > WebhookReplayWindow.Seconds() {
		return fmt.Errorf("%w: webhook timestamp outside ±%ds replay window", ErrInvalidWebhookSignature, int(WebhookReplayWindow.Seconds()))
	}
	return nil
}
