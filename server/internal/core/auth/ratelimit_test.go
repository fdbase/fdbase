package auth_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
)

func TestLoginRateLimiter_IPAndAccountBackoff(t *testing.T) {
	now := time.Date(2026, 12, 21, 14, 0, 0, 0, time.UTC)
	lim := auth.NewLoginRateLimiter(auth.RateLimitConfig{
		IPMaxAttempts:      20,
		IPWindow:           5 * time.Minute,
		AccountMaxFailures: 5,
		AccountWindow:      15 * time.Minute,
		AccountBaseBackoff: 30 * time.Second,
		AccountMaxBackoff:  15 * time.Minute,
		Now:                func() time.Time { return now },
	})

	// 1. Account backoff triggers after 5 consecutive failures BEFORE IP limit is hit.
	for i := 0; i < 5; i++ {
		ok, _ := lim.Allow("10.0.0.1", "alice")
		if !ok {
			t.Fatalf("attempt %d should be allowed before 5 failures", i+1)
		}
		lim.RecordFailure("alice")
	}
	ok, retry := lim.Allow("10.0.0.2", "alice")
	if ok {
		t.Fatalf("expected alice to be locked after 5 failures even from another IP")
	}
	if retry < 29*time.Second || retry > 31*time.Second {
		t.Fatalf("expected ~30s backoff, got %v", retry)
	}

	// Advance past 30s backoff -> allowed again, and success resets backoff.
	now = now.Add(31 * time.Second)
	ok, _ = lim.Allow("10.0.0.2", "alice")
	if !ok {
		t.Fatalf("expected alice to be allowed after backoff elapsed")
	}
	lim.RecordSuccess("alice")

	// 2. IP limit triggers on 21st request within 5 minutes.
	for i := 0; i < 20; i++ {
		if allowed, _ := lim.Allow("192.168.1.50", "bob"); !allowed {
			t.Fatalf("expected IP attempt %d to be allowed", i+1)
		}
	}
	if allowed, retryIP := lim.Allow("192.168.1.50", "charlie"); allowed || retryIP <= 0 {
		t.Fatalf("expected 21st IP attempt to be rejected with retryAfter > 0, got allowed=%v retry=%v", allowed, retryIP)
	}

	// Advance 5m1s -> IP window clears.
	now = now.Add(5*time.Minute + time.Second)
	if allowed, _ := lim.Allow("192.168.1.50", "charlie"); !allowed {
		t.Fatalf("expected IP attempt to succeed after 5m window elapsed")
	}
}

func TestTrustedClientIP(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	req.RemoteAddr = "203.0.113.10:54321"
	req.Header.Set("X-Forwarded-For", "198.51.100.42, 203.0.113.10")

	// Untrusted proxy -> ignore XFF.
	if got := auth.TrustedClientIP(req, nil); got != "203.0.113.10" {
		t.Fatalf("expected direct peer IP when no trusted proxies configured, got %q", got)
	}
	if got := auth.TrustedClientIP(req, []string{"10.0.0.0/8"}); got != "203.0.113.10" {
		t.Fatalf("expected direct peer IP when peer not in trusted proxies, got %q", got)
	}

	// Trusted proxy CIDR -> honor XFF.
	if got := auth.TrustedClientIP(req, []string{"203.0.113.0/24"}); got != "198.51.100.42" {
		t.Fatalf("expected XFF client IP for trusted proxy, got %q", got)
	}
}

func TestLoginRateLimiter_BoundedMemoryAndNoPerRequestScanDoS(t *testing.T) {
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	lim := auth.NewLoginRateLimiter(auth.RateLimitConfig{
		IPMaxAttempts:      20,
		IPWindow:           5 * time.Minute,
		AccountMaxFailures: 5,
		AccountWindow:      15 * time.Minute,
		Now:                func() time.Time { return now },
	})

	start := time.Now()
	const workers = 8
	const perWorker = 3000 // 24,000 unique IPs and 24,000 unique accounts (> 16384 cap & > 2048 legacy scan threshold)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(workerID int) {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				id := workerID*perWorker + i
				ip := fmt.Sprintf("10.%d.%d.%d", (id>>16)&0xff, (id>>8)&0xff, id&0xff)
				acct := fmt.Sprintf("flood-user-%d@example.com", id)
				lim.Allow(ip, acct)
				lim.RecordFailure(acct)
			}
		}(w)
	}
	wg.Wait()
	elapsed := time.Since(start)

	ipCount, acctCount := lim.TrackedCounts()
	if ipCount > auth.DefaultMaxTrackedIPs {
		t.Fatalf("IP map exceeded hard cap: got %d, max %d", ipCount, auth.DefaultMaxTrackedIPs)
	}
	if acctCount > auth.DefaultMaxTrackedAccounts {
		t.Fatalf("Account map exceeded hard cap: got %d, max %d", acctCount, auth.DefaultMaxTrackedAccounts)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("flood test took too long (%v), possible O(N) per-request scan regression", elapsed)
	}
}
