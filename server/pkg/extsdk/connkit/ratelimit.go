package connkit

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// TenantRateLimiter provides adaptive per-tenant QPS throttling (multiplicative decrease on 429,
// additive recovery on 2xx) and full-jitter exponential backoff honoring HTTP Retry-After.
type TenantRateLimiter struct {
	mu         sync.Mutex
	baseQPS    float64
	minQPS     float64
	maxQPS     float64
	burst      float64
	buckets    map[string]*tenantBucket
	maxTenants int
	now        func() time.Time
}

type tenantBucket struct {
	qps        float64
	tokens     float64
	lastRefill time.Time
	lastUsed   time.Time
}

// RateLimiterConfig configures TenantRateLimiter.
type RateLimiterConfig struct {
	BaseQPS    float64 // Default 5 req/s
	MinQPS     float64 // Default 0.5 req/s
	MaxQPS     float64 // Default 20 req/s
	Burst      float64 // Default max(1, BaseQPS)
	MaxTenants int     // Default 1024 bounded LRU map
	Now        func() time.Time
}

// NewTenantRateLimiter creates an adaptive per-tenant rate limiter.
func NewTenantRateLimiter(cfg RateLimiterConfig) *TenantRateLimiter {
	if cfg.BaseQPS <= 0 {
		cfg.BaseQPS = 5
	}
	if cfg.MinQPS <= 0 {
		cfg.MinQPS = 0.5
	}
	if cfg.MaxQPS < cfg.BaseQPS {
		cfg.MaxQPS = cfg.BaseQPS * 2
	}
	if cfg.Burst < 1 {
		cfg.Burst = max(1, cfg.BaseQPS)
	}
	if cfg.MaxTenants <= 0 {
		cfg.MaxTenants = 1024
	}
	if cfg.Now == nil {
		cfg.Now = func() time.Time { return time.Now().UTC() }
	}
	return &TenantRateLimiter{
		baseQPS:    cfg.BaseQPS,
		minQPS:     cfg.MinQPS,
		maxQPS:     cfg.MaxQPS,
		burst:      cfg.Burst,
		buckets:    make(map[string]*tenantBucket),
		maxTenants: cfg.MaxTenants,
		now:        cfg.Now,
	}
}

// Wait blocks until one token is available for tenantID or ctx is canceled.
func (l *TenantRateLimiter) Wait(ctx context.Context, tenantID string) error {
	for {
		wait := l.reserve(tenantID)
		if wait <= 0 {
			return nil
		}
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			t.Stop()
			return ctx.Err()
		case <-t.C:
		}
	}
}

func (l *TenantRateLimiter) reserve(tenantID string) time.Duration {
	if tenantID == "" {
		tenantID = "_default"
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	b := l.getOrCreateLocked(tenantID, now)
	elapsed := now.Sub(b.lastRefill).Seconds()
	if elapsed > 0 {
		b.tokens += elapsed * b.qps
		if b.tokens > l.burst {
			b.tokens = l.burst
		}
		b.lastRefill = now
	}
	b.lastUsed = now
	if b.tokens >= 1 {
		b.tokens -= 1
		return 0
	}
	needed := (1 - b.tokens) / b.qps
	return time.Duration(needed * float64(time.Second))
}

// ObserveResponse adapts the tenant's QPS based on upstream HTTP status codes
// (halves QPS on 429/503 down to MinQPS; gently recovers +5% on 2xx up to MaxQPS).
func (l *TenantRateLimiter) ObserveResponse(tenantID string, statusCode int) {
	if tenantID == "" {
		tenantID = "_default"
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	b := l.getOrCreateLocked(tenantID, now)
	if statusCode == http.StatusTooManyRequests || statusCode == http.StatusServiceUnavailable {
		b.qps *= 0.5
		if b.qps < l.minQPS {
			b.qps = l.minQPS
		}
		if b.tokens > 0 {
			b.tokens = 0
		}
	} else if statusCode >= 200 && statusCode < 300 {
		b.qps *= 1.05
		if b.qps > l.maxQPS {
			b.qps = l.maxQPS
		}
	}
}

// CurrentQPS returns the current effective QPS for tenantID.
func (l *TenantRateLimiter) CurrentQPS(tenantID string) float64 {
	if tenantID == "" {
		tenantID = "_default"
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if b, ok := l.buckets[tenantID]; ok {
		return b.qps
	}
	return l.baseQPS
}

func (l *TenantRateLimiter) getOrCreateLocked(tenantID string, now time.Time) *tenantBucket {
	if b, ok := l.buckets[tenantID]; ok {
		return b
	}
	if len(l.buckets) >= l.maxTenants {
		var oldestKey string
		var oldestTime time.Time
		for k, v := range l.buckets {
			if oldestKey == "" || v.lastUsed.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.lastUsed
			}
		}
		if oldestKey != "" {
			delete(l.buckets, oldestKey)
		}
	}
	b := &tenantBucket{
		qps:        l.baseQPS,
		tokens:     l.burst,
		lastRefill: now,
		lastUsed:   now,
	}
	l.buckets[tenantID] = b
	return b
}

// ParseRetryAfter parses an HTTP Retry-After header (delta-seconds or RFC1123/RFC850/ANSIC date).
func ParseRetryAfter(header string, now time.Time) (time.Duration, bool) {
	h := strings.TrimSpace(header)
	if h == "" {
		return 0, false
	}
	if secs, err := strconv.ParseFloat(h, 64); err == nil && secs >= 0 {
		return time.Duration(secs * float64(time.Second)), true
	}
	if t, err := http.ParseTime(h); err == nil {
		d := t.Sub(now)
		if d < 0 {
			d = 0
		}
		return d, true
	}
	return 0, false
}

// FullJitterBackoff computes AWS-style full-jitter exponential backoff, respecting retryAfter if larger.
func FullJitterBackoff(attempt int, base, maxDelay, retryAfter time.Duration) time.Duration {
	if base <= 0 {
		base = 200 * time.Millisecond
	}
	if maxDelay < base {
		maxDelay = 30 * time.Second
	}
	if attempt < 0 {
		attempt = 0
	}
	capDelay := base
	for i := 0; i < attempt && capDelay < maxDelay; i++ {
		capDelay *= 2
		if capDelay > maxDelay {
			capDelay = maxDelay
		}
	}
	jittered := cryptoRandDuration(capDelay)
	if retryAfter > jittered {
		if retryAfter > maxDelay {
			return maxDelay
		}
		return retryAfter
	}
	return jittered
}

func cryptoRandDuration(maxD time.Duration) time.Duration {
	if maxD <= 1 {
		return maxD
	}
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return maxD / 2
	}
	n := binary.BigEndian.Uint64(b[:])
	return time.Duration(n % uint64(maxD))
}
