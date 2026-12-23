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
	Now                func() time.Time
}

type ipBucket struct {
	hits []time.Time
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
			b = &ipBucket{}
			l.ips[normIP] = b
		}
		cutoff := now.Add(-l.cfg.IPWindow)
		keep := b.hits[:0]
		for _, ts := range b.hits {
			if ts.After(cutoff) {
				keep = append(keep, ts)
			}
		}
		b.hits = keep
		if len(b.hits) >= l.cfg.IPMaxAttempts {
			retryAfter := b.hits[0].Add(l.cfg.IPWindow).Sub(now)
			if retryAfter < time.Second {
				retryAfter = time.Second
			}
			return false, retryAfter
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

	ab, ok := l.accounts[normAcct]
	if !ok || (now.Sub(ab.windowStart) > l.cfg.AccountWindow && !now.Before(ab.lockedUntil)) {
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

func (l *LoginRateLimiter) maybeGCLocked(now time.Time) {
	if now.Sub(l.lastGC) < time.Minute && len(l.ips) < 2048 && len(l.accounts) < 2048 {
		return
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

func normalizeRateLimitIP(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if host, _, err := net.SplitHostPort(s); err == nil {
		s = host
	}
	if idx := strings.IndexByte(s, '%'); idx >= 0 {
		s = s[:idx]
	}
	if addr, err := netip.ParseAddr(s); err == nil {
		return addr.String()
	}
	return s
}

// IsTrustedProxyRequest reports whether the direct peer IP of r matches trustedProxies.
func IsTrustedProxyRequest(r *http.Request, trustedProxies []string) bool {
	if r == nil || len(trustedProxies) == 0 {
		return false
	}
	peerIP := normalizeRateLimitIP(r.RemoteAddr)
	if peerIP == "" {
		return false
	}
	peerAddr, err := netip.ParseAddr(peerIP)
	if err != nil {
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
	peerIP := normalizeRateLimitIP(r.RemoteAddr)
	if !IsTrustedProxyRequest(r, trustedProxies) {
		return peerIP
	}
	var allParts []string
	for _, hdr := range r.Header.Values("X-Forwarded-For") {
		if strings.TrimSpace(hdr) == "" {
			continue
		}
		allParts = append(allParts, strings.Split(hdr, ",")...)
	}
	if len(allParts) > 0 {
		lastValid := ""
		for i := len(allParts) - 1; i >= 0; i-- {
			cand := normalizeRateLimitIP(allParts[i])
			if cand == "" {
				continue
			}
			lastValid = cand
			addr, err := netip.ParseAddr(cand)
			if err != nil {
				return cand
			}
			if !ipInExplicitTrustedProxies(addr, trustedProxies) {
				return cand
			}
		}
		if lastValid != "" {
			return lastValid
		}
	}
	if xri := normalizeRateLimitIP(r.Header.Get("X-Real-IP")); xri != "" {
		return xri
	}
	return peerIP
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
		if prefix, err := netip.ParsePrefix(e); err == nil {
			if prefix.Contains(addr) {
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
		if prefix, err := netip.ParsePrefix(e); err == nil {
			if prefix.Contains(addr) {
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
