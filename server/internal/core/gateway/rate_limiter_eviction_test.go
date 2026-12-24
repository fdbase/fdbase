package gateway

import (
	"fmt"
	"testing"
	"time"
)

func TestRateLimiter_EvictsStaleBucketsAndBoundsMemory(t *testing.T) {
	rl := NewRateLimiter()
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	rl.SetClock(func() time.Time { return now })

	// Populate more than maxRateLimiterBuckets unique scope keys.
	const totalKeys = maxRateLimiterBuckets + 256
	for i := 0; i < totalKeys; i++ {
		ok, _ := rl.Allow(fmt.Sprintf("user:%d", i), 10, 1000, 10)
		if !ok {
			t.Fatalf("expected first request for user:%d to be allowed", i)
		}
	}
	if got := rl.BucketCount(); got != totalKeys {
		t.Fatalf("expected %d active buckets before expiry, got %d", totalKeys, got)
	}

	// Advance clock beyond the 60s window and send one new request: lazy eviction must reclaim all stale keys.
	now = now.Add(2 * time.Minute)
	ok, _ := rl.Allow("fresh:user", 10, 1000, 10)
	if !ok {
		t.Fatal("expected fresh request to be allowed")
	}
	if got := rl.BucketCount(); got != 1 {
		t.Fatalf("expected lazy eviction to shrink buckets to 1, got %d", got)
	}

	// Advance clock again and verify explicit PruneStale removes the final expired bucket.
	now = now.Add(2 * time.Minute)
	if evicted := rl.PruneStale(); evicted != 1 {
		t.Fatalf("expected PruneStale()=1, got %d", evicted)
	}
	if got := rl.BucketCount(); got != 0 {
		t.Fatalf("expected 0 buckets after PruneStale, got %d", got)
	}
}
