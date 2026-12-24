package gateway

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestFailover_OrderRetryAfterRateLimiterAndPIIGuard(t *testing.T) {
	// backoffCooldown
	if backoffCooldown(1) != 30*time.Second || backoffCooldown(2) != 60*time.Second || backoffCooldown(3) != 300*time.Second {
		t.Fatalf("unexpected backoffCooldown schedule")
	}

	// ParseRetryAfter
	if ParseRetryAfter("") != 0 || ParseRetryAfter("not-a-date") != 0 {
		t.Fatalf("empty/invalid Retry-After should be 0")
	}
	if ParseRetryAfter("45") != 45*time.Second {
		t.Fatalf("delta seconds mismatch")
	}
	if ParseRetryAfter("9999") != 600*time.Second {
		t.Fatalf("delta > 600 should clamp to 600s")
	}
	futureDate := time.Now().Add(20 * time.Minute).UTC().Format(http.TimeFormat)
	if d := ParseRetryAfter(futureDate); d != 10*time.Minute {
		t.Fatalf("HTTP-date > 10m should clamp to 10m, got %v", d)
	}
	nearDate := time.Now().Add(30 * time.Second).UTC().Format(http.TimeFormat)
	if d := ParseRetryAfter(nearDate); d <= 0 || d > 31*time.Second {
		t.Fatalf("near HTTP-date unexpected: %v", d)
	}

	// OrderCandidates: round_robin, latency, cost, and open-circuit partitioning
	fm := NewFailoverManager()
	fm.SetClock(nil) // resets to time.Now
	now := time.Now()
	fm.SetClock(func() time.Time { return now })

	c1 := &ResolvedModel{Provider: Provider{ID: "p1"}, InputPricePer1MCents: 300, OutputPricePer1MCents: 900}
	c2 := &ResolvedModel{Provider: Provider{ID: "p2"}, InputPricePer1MCents: 100, OutputPricePer1MCents: 200}
	c3 := &ResolvedModel{Provider: Provider{ID: "p3"}, InputPricePer1MCents: 200, OutputPricePer1MCents: 400}

	// Cost strategy: p2 (300) < p3 (600) < p1 (1200)
	byCost := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyCost)
	if byCost[0].Provider.ID != "p2" || byCost[1].Provider.ID != "p3" || byCost[2].Provider.ID != "p1" {
		t.Fatalf("cost ordering wrong: %s,%s,%s", byCost[0].Provider.ID, byCost[1].Provider.ID, byCost[2].Provider.ID)
	}

	// Latency strategy: p1=120ms, p3=80ms, p2=unmeasured(500ms)
	fm.ReportProviderSuccess("p1", 120)
	fm.ReportProviderSuccess("p3", 80)
	byLat := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyLatency)
	if byLat[0].Provider.ID != "p3" || byLat[1].Provider.ID != "p1" || byLat[2].Provider.ID != "p2" {
		t.Fatalf("latency ordering wrong: %s,%s,%s", byLat[0].Provider.ID, byLat[1].Provider.ID, byLat[2].Provider.ID)
	}

	// Round-robin strategy rotates on consecutive calls
	rr1 := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyRoundRobin)
	rr2 := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyRoundRobin)
	if rr1[0].Provider.ID == rr2[0].Provider.ID {
		t.Fatalf("round robin did not rotate: %s vs %s", rr1[0].Provider.ID, rr2[0].Provider.ID)
	}

	// Open circuit on p2 moves p2 to the end even under cost strategy
	fm.ReportProviderFailure("p2", 500)
	fm.ReportProviderFailure("p2", 500)
	fm.ReportProviderFailure("p2", 500)
	byCostOpen := fm.OrderCandidates([]*ResolvedModel{c1, c2, c3}, RoutingStrategyCost)
	if byCostOpen[len(byCostOpen)-1].Provider.ID != "p2" {
		t.Fatalf("open circuit provider should be last, got %s", byCostOpen[len(byCostOpen)-1].Provider.ID)
	}

	// RateLimiter TPM + SetClock(nil) + pruning
	rl := NewRateLimiter()
	rl.SetClock(nil)
	t0 := time.Now()
	rl.SetClock(func() time.Time { return t0 })
	if ok, _ := rl.Allow("k", 0, 0, 100); !ok {
		t.Fatalf("unlimited should allow")
	}
	if ok, _ := rl.Allow("tpm-k", 0, 100, 80); !ok {
		t.Fatalf("first TPM 80/100 should allow")
	}
	if ok, retry := rl.Allow("tpm-k", 0, 100, 30); ok || retry <= 0 {
		t.Fatalf("second TPM 110/100 should deny with positive retryAfter, got ok=%v retry=%v", ok, retry)
	}
	// Advance 61s -> old event pruned -> allowed again
	t0 = t0.Add(61 * time.Second)
	if ok, _ := rl.Allow("tpm-k", 0, 100, 50); !ok {
		t.Fatalf("after window expiry should allow again")
	}

	// ScanAndRedactText across all 8 PII/secret categories + checksum edge cases
	if validChineseIDCard("123") || validChineseIDCard("11010519491231002A") || validChineseIDCard("110105194912310029") {
		t.Fatalf("invalid CN ID cards should fail")
	}
	if !validChineseIDCard("11010519491231002x") {
		t.Fatalf("lowercase x valid CN ID should pass")
	}
	if validLuhn("123") || validLuhn("411111111111111a") {
		t.Fatalf("invalid Luhn inputs should fail")
	}
	rich := "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- " +
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk123456 " +
		"AKIAIOSFODNN7EXAMPLE " +
		"sk-ant-api03-abcdefghijklmnopqrstuv " +
		"alice@example.com " +
		"11010519491231002X " +
		"110105194912310029 " + // invalid ID checksum, left untouched
		"4111111111111111 " +
		"4111111111111112 " + // invalid Luhn, left untouched
		"13800138000"
	redacted, findings, rm := ScanAndRedactText(rich, true)
	if len(findings) != 8 || len(rm) != 8 {
		t.Fatalf("expected 8 findings/placeholders, got %d/%d (%+v)", len(findings), len(rm), findings)
	}
	if !strings.Contains(redacted, "110105194912310029") || !strings.Contains(redacted, "4111111111111112") {
		t.Fatalf("invalid checksum numbers should not be redacted: %s", redacted)
	}
	if restored := RestoreRedactedText(redacted, rm); restored != rich {
		t.Fatalf("RestoreRedactedText did not round-trip")
	}

	// ApplyPIIGuard wrapper
	if out, _, _, _, err := ApplyPIIGuard([]byte(`{"messages":[]}`), PIIPolicyOff); err != nil || string(out) != `{"messages":[]}` {
		t.Fatalf("ApplyPIIGuard off failed")
	}
	if out, _, _, _, err := ApplyPIIGuard([]byte(`{bad`), PIIPolicyBlock); err != nil || string(out) != `{bad` {
		t.Fatalf("ApplyPIIGuard bad json should pass through")
	}
	if _, _, _, _, err := ApplyPIIGuard([]byte(`{"messages":[{"role":"user","content":"call 13800138000"}]}`), PIIPolicyBlock); err == nil {
		t.Fatalf("ApplyPIIGuard block should error")
	}
	if out, _, rm2, rlFlag, err := ApplyPIIGuard([]byte(`{"messages":[{"role":"user","content":"call 13800138000"}]}`), PIIPolicyRedact); err != nil || rlFlag || len(rm2) != 1 || strings.Contains(string(out), "13800138000") {
		t.Fatalf("ApplyPIIGuard redact failed: out=%s rm=%v err=%v", string(out), rm2, err)
	}
	if _, f3, _, rlFlag, err := ApplyPIIGuard([]byte(`{"messages":[{"role":"user","content":"call 13800138000"}]}`), PIIPolicyRouteLocal); err != nil || !rlFlag || len(f3) != 1 {
		t.Fatalf("ApplyPIIGuard route_local failed: f=%v rl=%v err=%v", f3, rlFlag, err)
	}
}
