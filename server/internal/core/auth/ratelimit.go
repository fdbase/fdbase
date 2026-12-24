package auth

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultLoginIPMaxAttempts allows at most 20 attempts per IP in a 5-minute window.
	DefaultLoginIPMaxAttempts = 20
	DefaultLoginIPWindow      = 5 * time.Minute

	// DefaultAccountMaxFailures triggers exponential backoff after 5 consecutive failures within 15 minutes.
	DefaultAccountMaxFailures = 5
	DefaultAccountWindow      = 15 * time.Minute
	DefaultAccountBaseBackoff = 30 * time.Second
	DefaultAccountMaxBackoff  = 15 * time.Minute

	// DefaultMaxTrackedIPs and DefaultMaxTrackedAccounts bound in-memory maps against flood DoS.
	DefaultMaxTrackedIPs      = 16384
	DefaultMaxTrackedAccounts = 16384

	periodicGCInterval = time.Minute
	minGCInterval      = 10 * time.Second
	evictSampleLimit   = 64
)

// RateLimitConfig tunes IP and per-account login/password throttling.
type RateLimitConfig struct {
	Disabled           bool
	IPMaxAttempts      int
	IPWindow           time.Duration
	AccountMaxFailures int
	AccountWindow      time.Duration
	AccountBaseBackoff time.Duration
	AccountMaxBackoff  time.Duration
	MaxTrackedIPs      int
	MaxTrackedAccounts int
	Now                func() time.Time
}

type ipBucket struct {
	hits   []time.Time
	sorted bool
}

type accountBucket struct {
	failures    int
	windowStart time.Time
	lockedUntil time.Time
}

// LoginRateLimiter provides pure-stdlib dual-dimension (IP sliding window + account failure
// exponential backoff) rate limiting executed BEFORE Argon2id verification.
type LoginRateLimiter struct {
	cfg RateLimitConfig
	now func() time.Time

	mu       sync.Mutex
	ips      map[string]*ipBucket
	accounts map[string]*accountBucket
	lastGC   time.Time
}

// NewLoginRateLimiter creates a LoginRateLimiter with production defaults for any zero fields.
func NewLoginRateLimiter(cfg RateLimitConfig) *LoginRateLimiter {
	if cfg.IPMaxAttempts <= 0 {
		cfg.IPMaxAttempts = DefaultLoginIPMaxAttempts
	}
	if cfg.IPWindow <= 0 {
		cfg.IPWindow = DefaultLoginIPWindow
	}
	if cfg.AccountMaxFailures <= 0 {
		cfg.AccountMaxFailures = DefaultAccountMaxFailures
	}
	if cfg.AccountWindow <= 0 {
		cfg.AccountWindow = DefaultAccountWindow
	}
	if cfg.AccountBaseBackoff <= 0 {
		cfg.AccountBaseBackoff = DefaultAccountBaseBackoff
	}
	if cfg.AccountMaxBackoff <= 0 {
		cfg.AccountMaxBackoff = DefaultAccountMaxBackoff
	}
	if cfg.MaxTrackedIPs <= 0 {
		cfg.MaxTrackedIPs = DefaultMaxTrackedIPs
	}
	if cfg.MaxTrackedAccounts <= 0 {
		cfg.MaxTrackedAccounts = DefaultMaxTrackedAccounts
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	return &LoginRateLimiter{
		cfg:      cfg,
		now:      nowFn,
		ips:      make(map[string]*ipBucket),
		accounts: make(map[string]*accountBucket),
		lastGC:   nowFn(),
	}
}

// Allow checks IP sliding window (consuming 1 IP slot) and whether the account is currently
// in exponential failure backoff. Returns (allowed, retryAfter).
func (l *LoginRateLimiter) Allow(ip, account string) (bool, time.Duration) {
	if l == nil || l.cfg.Disabled {
		return true, 0
	}
	now := l.now()
	normIP := normalizeRateLimitIP(ip)
	normAcct := strings.ToLower(strings.TrimSpace(account))

	l.mu.Lock()
	defer l.mu.Unlock()
	l.maybeGCLocked(now)

	// 1. Check account lockout before consuming or running Argon2id.
	if normAcct != "" {
		if ab, ok := l.accounts[normAcct]; ok {
			if now.Sub(ab.windowStart) > l.cfg.AccountWindow && !now.Before(ab.lockedUntil) {
				delete(l.accounts, normAcct)
			} else if now.Before(ab.lockedUntil) {
				return false, ab.lockedUntil.Sub(now)
			}
		}
	}

	// 2. Check & record IP sliding window.
	if normIP != "" {
		b, ok := l.ips[normIP]
		if !ok {
			if len(l.ips) >= l.cfg.MaxTrackedIPs {
				l.evictOneIPLocked(now)
			}
			b = &ipBucket{
				hits:   make([]time.Time, 0, min(l.cfg.IPMaxAttempts, 32)),
				sorted: true,
			}
			l.ips[normIP] = b
		}
		cutoff := now.Add(-l.cfg.IPWindow)
		if b.sorted {
			if len(b.hits) > 0 && !b.hits[0].After(cutoff) {
				first := 1
				for first < len(b.hits) && !b.hits[first].After(cutoff) {
					first++
				}
				if first >= len(b.hits) {
					b.hits = b.hits[:0]
				} else {
					n := copy(b.hits, b.hits[first:])
					b.hits = b.hits[:n]
				}
			}
		} else {
			keep := b.hits[:0]
			for _, ts := range b.hits {
				if ts.After(cutoff) {
					keep = append(keep, ts)
				}
			}
			b.hits = keep
		}
		if len(b.hits) >= l.cfg.IPMaxAttempts {
			retryAfter := b.hits[0].Add(l.cfg.IPWindow).Sub(now)
			if retryAfter < time.Second {
				retryAfter = time.Second
			}
			return false, retryAfter
		}
		if len(b.hits) > 0 && now.Before(b.hits[len(b.hits)-1]) {
			b.sorted = false
		}
		b.hits = append(b.hits, now)
	}

	return true, 0
}

// AllowIP checks and consumes 1 attempt on the IP sliding window only (useful for public pair-code endpoints).
func (l *LoginRateLimiter) AllowIP(ip string) (bool, time.Duration) {
	return l.Allow(ip, "")
}

// RecordFailure records an authentication failure for account, applying exponential backoff
// once AccountMaxFailures is reached within AccountWindow.
func (l *LoginRateLimiter) RecordFailure(account string) {
	if l == nil || l.cfg.Disabled {
		return
	}
	normAcct := strings.ToLower(strings.TrimSpace(account))
	if normAcct == "" {
		return
	}
	now := l.now()

	l.mu.Lock()
	defer l.mu.Unlock()
	l.maybeGCLocked(now)

	ab, ok := l.accounts[normAcct]
	if !ok {
		if len(l.accounts) >= l.cfg.MaxTrackedAccounts {
			l.evictOneAccountLocked(now)
		}
		ab = &accountBucket{windowStart: now}
		l.accounts[normAcct] = ab
	} else if now.Sub(ab.windowStart) > l.cfg.AccountWindow && !now.Before(ab.lockedUntil) {
		ab = &accountBucket{windowStart: now}
		l.accounts[normAcct] = ab
	}
	ab.failures++
	if ab.failures >= l.cfg.AccountMaxFailures {
		shift := ab.failures - l.cfg.AccountMaxFailures
		if shift > 6 {
			shift = 6
		}
		backoff := l.cfg.AccountBaseBackoff << shift
		if backoff > l.cfg.AccountMaxBackoff || backoff <= 0 {
			backoff = l.cfg.AccountMaxBackoff
		}
		ab.lockedUntil = now.Add(backoff)
	}
}

// RecordSuccess clears any accumulated failure backoff for account.
func (l *LoginRateLimiter) RecordSuccess(account string) {
	if l == nil || l.cfg.Disabled {
		return
	}
	normAcct := strings.ToLower(strings.TrimSpace(account))
	if normAcct == "" {
		return
	}
	l.mu.Lock()
	delete(l.accounts, normAcct)
	l.mu.Unlock()
}

// Reset clears all tracked IP and account state (intended for tests).
func (l *LoginRateLimiter) Reset() {
	if l == nil {
		return
	}
	l.mu.Lock()
	clear(l.ips)
	clear(l.accounts)
	l.mu.Unlock()
}

// TrackedCounts returns the current number of tracked IP and account buckets.
func (l *LoginRateLimiter) TrackedCounts() (ips int, accounts int) {
	if l == nil {
		return 0, 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.ips), len(l.accounts)
}

func (l *LoginRateLimiter) maybeGCLocked(now time.Time) {
	elapsed := now.Sub(l.lastGC)
	if elapsed < periodicGCInterval {
		atCapacity := len(l.ips) >= l.cfg.MaxTrackedIPs || len(l.accounts) >= l.cfg.MaxTrackedAccounts
		if !atCapacity || elapsed < minGCInterval {
			return
		}
	}
	l.lastGC = now
	cutoff := now.Add(-l.cfg.IPWindow)
	for k, b := range l.ips {
		keep := b.hits[:0]
		for _, ts := range b.hits {
			if ts.After(cutoff) {
				keep = append(keep, ts)
			}
		}
		if len(keep) == 0 {
			delete(l.ips, k)
		} else {
			b.hits = keep
		}
	}
	for k, ab := range l.accounts {
		if now.Sub(ab.windowStart) > l.cfg.AccountWindow && !now.Before(ab.lockedUntil) {
			delete(l.accounts, k)
		}
	}
}

// evictOneIPLocked performs O(1) bounded eviction (sampling at most evictSampleLimit entries)
// so flood traffic with >MaxTrackedIPs unique IPs cannot grow memory unboundedly or trigger O(N) scans per request.
func (l *LoginRateLimiter) evictOneIPLocked(now time.Time) {
	cutoff := now.Add(-l.cfg.IPWindow)
	var (
		victimKey string
		victimTS  time.Time
		evicted   int
		sampled   int
	)
	for k, b := range l.ips {
		sampled++
		latest := time.Time{}
		active := false
		for _, ts := range b.hits {
			if ts.After(cutoff) {
				active = true
				if ts.After(latest) {
					latest = ts
				}
			}
		}
		if !active {
			delete(l.ips, k)
			evicted++
		} else if victimKey == "" || latest.Before(victimTS) {
			victimKey = k
			victimTS = latest
		}
		if sampled >= evictSampleLimit {
			break
		}
	}
	if evicted == 0 && victimKey != "" {
		delete(l.ips, victimKey)
	}
}

// evictOneAccountLocked performs O(1) bounded eviction on l.accounts, preferring expired
// or unlocked entries before evicting the oldest locked entry.
func (l *LoginRateLimiter) evictOneAccountLocked(now time.Time) {
	var (
		unlockedKey string
		unlockedTS  time.Time
		lockedKey   string
		lockedTS    time.Time
		evicted     int
		sampled     int
	)
	for k, ab := range l.accounts {
		sampled++
		if now.Sub(ab.windowStart) > l.cfg.AccountWindow && !now.Before(ab.lockedUntil) {
			delete(l.accounts, k)
			evicted++
		} else if now.Before(ab.lockedUntil) {
			if lockedKey == "" || ab.windowStart.Before(lockedTS) {
				lockedKey = k
				lockedTS = ab.windowStart
			}
		} else {
			if unlockedKey == "" || ab.windowStart.Before(unlockedTS) {
				unlockedKey = k
				unlockedTS = ab.windowStart
			}
		}
		if sampled >= evictSampleLimit {
			break
		}
	}
	if evicted > 0 {
		return
	}
	if unlockedKey != "" {
		delete(l.accounts, unlockedKey)
	} else if lockedKey != "" {
		delete(l.accounts, lockedKey)
	}
}

// parseRateLimitAddr extracts a stripped host string and parsed netip.Addr without
// allocating net.AddrError on bare IPs. When ok is true, addr is valid and caller can
// format addr.String() only if needed.
func parseRateLimitAddr(raw string) (host string, addr netip.Addr, ok bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", netip.Addr{}, false
	}
	if strings.IndexByte(s, '%') < 0 {
		if a, err := netip.ParseAddr(s); err == nil {
			return s, a, true
		}
		if ap, err := netip.ParseAddrPort(s); err == nil {
			return s, ap.Addr(), true
		}
	}
	if h, _, err := net.SplitHostPort(s); err == nil {
		s = h
	}
	if idx := strings.IndexByte(s, '%'); idx >= 0 {
		s = s[:idx]
	}
	if a, err := netip.ParseAddr(s); err == nil {
		return s, a, true
	}
	return s, netip.Addr{}, false
}

func normalizeRateLimitIP(raw string) string {
	host, addr, ok := parseRateLimitAddr(raw)
	if !ok {
		return host
	}
	return addr.String()
}

type trustedProxyMatcher struct {
	hasWildcard bool
	prefixes    []netip.Prefix
	addrs       []netip.Addr
}

func newTrustedProxyMatcher(entries []string) trustedProxyMatcher {
	var m trustedProxyMatcher
	for _, raw := range entries {
		e := strings.TrimSpace(raw)
		if e == "" {
			continue
		}
		if e == "*" {
			m.hasWildcard = true
			continue
		}
		if strings.IndexByte(e, '/') >= 0 {
			if prefix, err := netip.ParsePrefix(e); err == nil {
				m.prefixes = append(m.prefixes, prefix)
			}
			continue
		}
		if ip, err := netip.ParseAddr(e); err == nil {
			m.addrs = append(m.addrs, ip)
		}
	}
	return m
}

func (m *trustedProxyMatcher) empty() bool {
	return !m.hasWildcard && len(m.prefixes) == 0 && len(m.addrs) == 0
}

func (m *trustedProxyMatcher) matchesPeer(addr netip.Addr) bool {
	if m.hasWildcard {
		return true
	}
	return m.matchesExplicit(addr)
}

func (m *trustedProxyMatcher) matchesExplicit(addr netip.Addr) bool {
	for _, ip := range m.addrs {
		if ip == addr {
			return true
		}
	}
	for _, prefix := range m.prefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func (m *trustedProxyMatcher) isTrustedRequest(r *http.Request) bool {
	if r == nil || m.empty() {
		return false
	}
	_, peerAddr, ok := parseRateLimitAddr(r.RemoteAddr)
	if !ok {
		return false
	}
	return m.matchesPeer(peerAddr)
}

// IsTrustedProxyRequest reports whether the direct peer IP of r matches trustedProxies.
func IsTrustedProxyRequest(r *http.Request, trustedProxies []string) bool {
	if r == nil || len(trustedProxies) == 0 {
		return false
	}
	_, peerAddr, ok := parseRateLimitAddr(r.RemoteAddr)
	if !ok {
		return false
	}
	return ipInTrustedProxies(peerAddr, trustedProxies)
}

// TrustedClientIP resolves the effective client IP from r, honoring X-Forwarded-For ONLY when
// the direct peer IP is matched by trustedProxies (CIDRs or exact IPs).
// X-Forwarded-For is parsed right-to-left, skipping trusted proxy hops so clients cannot spoof
// leftmost X-Forwarded-For entries to evade rate limiting.
func TrustedClientIP(r *http.Request, trustedProxies []string) string {
	if r == nil {
		return ""
	}
	peerHost, peerAddr, peerValid := parseRateLimitAddr(r.RemoteAddr)
	if len(trustedProxies) == 0 || !peerValid || !ipInTrustedProxies(peerAddr, trustedProxies) {
		if peerValid {
			return peerAddr.String()
		}
		return peerHost
	}

	xffHeaders := r.Header.Values("X-Forwarded-For")
	if len(xffHeaders) > 0 {
		var (
			hasLastValid bool
			lastValidStr string
			lastValidIP  netip.Addr
			lastIsAddr   bool
		)
		for hi := len(xffHeaders) - 1; hi >= 0; hi-- {
			hdr := xffHeaders[hi]
			for hdr != "" {
				var part string
				if comma := strings.LastIndexByte(hdr, ','); comma >= 0 {
					part = hdr[comma+1:]
					hdr = hdr[:comma]
				} else {
					part = hdr
					hdr = ""
				}
				candHost, candAddr, candValid := parseRateLimitAddr(part)
				if candHost == "" {
					continue
				}
				if !candValid {
					return candHost
				}
				hasLastValid = true
				lastValidIP = candAddr
				lastIsAddr = true
				lastValidStr = ""
				if !ipInExplicitTrustedProxies(candAddr, trustedProxies) {
					return candAddr.String()
				}
			}
		}
		if hasLastValid {
			if lastIsAddr {
				return lastValidIP.String()
			}
			return lastValidStr
		}
	}
	if xri := normalizeRateLimitIP(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	return peerAddr.String()
}

func ipInTrustedProxies(addr netip.Addr, entries []string) bool {
	for _, raw := range entries {
		e := strings.TrimSpace(raw)
		if e == "" {
			continue
		}
		if e == "*" {
			return true
		}
		if strings.IndexByte(e, '/') >= 0 {
			if prefix, err := netip.ParsePrefix(e); err == nil && prefix.Contains(addr) {
				return true
			}
			continue
		}
		if ip, err := netip.ParseAddr(e); err == nil && ip == addr {
			return true
		}
	}
	return false
}

func ipInExplicitTrustedProxies(addr netip.Addr, entries []string) bool {
	for _, raw := range entries {
		e := strings.TrimSpace(raw)
		if e == "" || e == "*" {
			continue
		}
		if strings.IndexByte(e, '/') >= 0 {
			if prefix, err := netip.ParsePrefix(e); err == nil && prefix.Contains(addr) {
				return true
			}
			continue
		}
		if ip, err := netip.ParseAddr(e); err == nil && ip == addr {
			return true
		}
	}
	return false
}
