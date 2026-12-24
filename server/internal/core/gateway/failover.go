package gateway

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ============================================================================
// L1: Multi-Key Pool with per-key error cooldown (429 Retry-After / 401/402 circuit trip)
// L2: Provider EWMA health scoring & half-open circuit breaker
// L3: Candidate ordering & pre-first-chunk failover coordinator
// ============================================================================

type keyCooldownState struct {
	cooldownUntil time.Time
	failCount     int
	lastStatus    int
}

type providerHealthState struct {
	ewmaLatencyMS    float64
	consecutiveFails int
	recentSuccesses  int
	recentFailures   int
	recentRateLimits int
	windowStart      time.Time
	circuitOpenUntil time.Time
	halfOpenInFlight bool
}

// FailoverManager coordinates L1 multi-key pooling & cooldowns, L2 provider health scoring
// and half-open circuit breaking, and in-memory sliding-window RPM/TPM rate limiting.
// All state lives cleanly in Go memory (zero mandatory Redis dependency).
type FailoverManager struct {
	mu           sync.Mutex
	nowFn        func() time.Time
	keyStates    map[string]*keyCooldownState // "<providerID>:<keyHash>" -> state
	keyCursor    map[string]uint64            // providerID -> round-robin cursor
	healthStates map[string]*providerHealthState
	rrCounter    atomic.Uint64
	rateLimiter  *RateLimiter
}

// NewFailoverManager creates a new in-memory FailoverManager.
func NewFailoverManager() *FailoverManager {
	return &FailoverManager{
		nowFn:        time.Now,
		keyStates:    make(map[string]*keyCooldownState),
		keyCursor:    make(map[string]uint64),
		healthStates: make(map[string]*providerHealthState),
		rateLimiter:  NewRateLimiter(),
	}
}

// SetClock overrides the internal clock (intended for deterministic unit tests).
func (f *FailoverManager) SetClock(fn func() time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if fn == nil {
		f.nowFn = time.Now
		f.rateLimiter.SetClock(time.Now)
		return
	}
	f.nowFn = fn
	f.rateLimiter.SetClock(fn)
}

func (f *FailoverManager) now() time.Time {
	if f.nowFn != nil {
		return f.nowFn()
	}
	return time.Now()
}

func keyFingerprint(providerID, apiKey string) string {
	sum := sha256.Sum256([]byte(apiKey))
	return providerID + ":" + hex.EncodeToString(sum[:8])
}

// PickKeys returns an ordered list of keys to try for providerID, prioritizing non-cooled keys
// in round-robin order. If every key is currently cooling down, returns the single key whose
// cooldown expires earliest as a last-resort probe.
func (f *FailoverManager) PickKeys(providerID, rawKeyPool string) []string {
	keys := SplitAPIKeys(rawKeyPool)
	if len(keys) <= 1 {
		if len(keys) == 0 {
			return []string{""}
		}
		return keys
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	start := int(f.keyCursor[providerID] % uint64(len(keys)))
	f.keyCursor[providerID]++

	available := make([]string, 0, len(keys))
	var earliestKey string
	var earliestTime time.Time

	for i := 0; i < len(keys); i++ {
		k := keys[(start+i)%len(keys)]
		st := f.keyStates[keyFingerprint(providerID, k)]
		if st == nil || !now.Before(st.cooldownUntil) {
			available = append(available, k)
			continue
		}
		if earliestKey == "" || st.cooldownUntil.Before(earliestTime) {
			earliestKey = k
			earliestTime = st.cooldownUntil
		}
	}

	if len(available) > 0 {
		return available
	}
	return []string{earliestKey}
}

// ReportKeyError records an upstream key failure (429 / 401 / 402 / 5xx) and applies cooldown.
func (f *FailoverManager) ReportKeyError(providerID, apiKey string, statusCode int, retryAfter time.Duration) {
	if strings.TrimSpace(apiKey) == "" {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	fp := keyFingerprint(providerID, apiKey)
	st := f.keyStates[fp]
	if st == nil {
		st = &keyCooldownState{}
		f.keyStates[fp] = st
	}
	st.failCount++
	st.lastStatus = statusCode

	var cooldown time.Duration
	switch statusCode {
	case http.StatusUnauthorized, http.StatusPaymentRequired, http.StatusForbidden:
		// Hard credential/billing failure: immediate 5-minute cooldown.
		cooldown = 5 * time.Minute
	case http.StatusTooManyRequests:
		if retryAfter > 0 {
			cooldown = retryAfter
		} else {
			cooldown = backoffCooldown(st.failCount)
		}
	default:
		cooldown = backoffCooldown(st.failCount)
	}
	st.cooldownUntil = now.Add(cooldown)
}

// ReportKeySuccess clears cooldown state for a key after a successful upstream response.
func (f *FailoverManager) ReportKeySuccess(providerID, apiKey string) {
	if strings.TrimSpace(apiKey) == "" {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.keyStates, keyFingerprint(providerID, apiKey))
}

func backoffCooldown(failCount int) time.Duration {
	switch {
	case failCount <= 1:
		return 30 * time.Second
	case failCount == 2:
		return 60 * time.Second
	default:
		return 300 * time.Second
	}
}

// ParseRetryAfter parses an HTTP Retry-After header (delta-seconds or HTTP-date).
func ParseRetryAfter(headerVal string) time.Duration {
	trimmed := strings.TrimSpace(headerVal)
	if trimmed == "" {
		return 0
	}
	if secs, err := strconv.Atoi(trimmed); err == nil && secs > 0 {
		if secs > 600 {
			secs = 600
		}
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(trimmed); err == nil {
		if d := time.Until(t); d > 0 {
			if d > 10*time.Minute {
				return 10 * time.Minute
			}
			return d
		}
	}
	return 0
}

// AllowProvider checks the L2 circuit breaker for providerID.
// When closed, returns true. When open and cooldown has elapsed, transitions to half-open
// and allows a single probe request through.
func (f *FailoverManager) AllowProvider(providerID string) bool {
	if providerID == "" {
		return true
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.healthStates[providerID]
	if st == nil || st.circuitOpenUntil.IsZero() {
		return true
	}
	now := f.now()
	if now.Before(st.circuitOpenUntil) {
		return false
	}
	// Half-open: permit one concurrent probe request.
	if st.halfOpenInFlight {
		return false
	}
	st.halfOpenInFlight = true
	return true
}

// ReportProviderSuccess updates EWMA latency and closes any half-open circuit breaker.
func (f *FailoverManager) ReportProviderSuccess(providerID string, latencyMS float64) {
	if providerID == "" {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	st := f.getOrResetHealthLocked(providerID, now)
	st.consecutiveFails = 0
	st.circuitOpenUntil = time.Time{}
	st.halfOpenInFlight = false
	st.recentSuccesses++
	if latencyMS > 0 {
		if st.ewmaLatencyMS <= 0 {
			st.ewmaLatencyMS = latencyMS
		} else {
			st.ewmaLatencyMS = 0.3*latencyMS + 0.7*st.ewmaLatencyMS
		}
	}
}

// ReportProviderFailure updates failure counters and opens the circuit after 3 consecutive
// upstream errors (with exponential cooldown 30s -> 60s -> 300s).
func (f *FailoverManager) ReportProviderFailure(providerID string, statusCode int) {
	if providerID == "" {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	st := f.getOrResetHealthLocked(providerID, now)
	st.consecutiveFails++
	st.recentFailures++
	if statusCode == http.StatusTooManyRequests {
		st.recentRateLimits++
	}
	st.halfOpenInFlight = false
	if st.consecutiveFails >= 3 {
		st.circuitOpenUntil = now.Add(backoffCooldown(st.consecutiveFails - 2))
	}
}

// ProviderCircuitState returns "closed", "half_open", or "open" for observability/testing.
func (f *FailoverManager) ProviderCircuitState(providerID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.healthStates[providerID]
	if st == nil || st.circuitOpenUntil.IsZero() {
		return "closed"
	}
	if f.now().Before(st.circuitOpenUntil) {
		return "open"
	}
	return "half_open"
}

func (f *FailoverManager) getOrResetHealthLocked(providerID string, now time.Time) *providerHealthState {
	st := f.healthStates[providerID]
	if st == nil {
		st = &providerHealthState{windowStart: now}
		f.healthStates[providerID] = st
		return st
	}
	if now.Sub(st.windowStart) >= 5*time.Minute {
		st.recentSuccesses = 0
		st.recentFailures = 0
		st.recentRateLimits = 0
		st.windowStart = now
	}
	return st
}

// OrderCandidates orders candidate ResolvedModels according to routing strategy
// ("priority" | "failover" | "latency" | "cost" | "round_robin") while placing
// healthy/closed-circuit candidates before open-circuit candidates.
func (f *FailoverManager) OrderCandidates(candidates []*ResolvedModel, strategy string) []*ResolvedModel {
	if len(candidates) <= 1 {
		return candidates
	}
	ordered := make([]*ResolvedModel, len(candidates))
	copy(ordered, candidates)

	switch strings.ToLower(strings.TrimSpace(strategy)) {
	case RoutingStrategyRoundRobin:
		shift := int(f.rrCounter.Add(1)-1) % len(ordered)
		rotated := make([]*ResolvedModel, 0, len(ordered))
		rotated = append(rotated, ordered[shift:]...)
		rotated = append(rotated, ordered[:shift]...)
		ordered = rotated
	case RoutingStrategyLatency:
		f.mu.Lock()
		latScore := func(pID string) float64 {
			st := f.healthStates[pID]
			if st == nil || st.ewmaLatencyMS <= 0 {
				return 500.0 // neutral baseline for unmeasured providers
			}
			return st.ewmaLatencyMS
		}
		sort.SliceStable(ordered, func(i, j int) bool {
			return latScore(ordered[i].Provider.ID) < latScore(ordered[j].Provider.ID)
		})
		f.mu.Unlock()
	case RoutingStrategyCost:
		sort.SliceStable(ordered, func(i, j int) bool {
			ci := ordered[i].InputPricePer1MCents + ordered[i].OutputPricePer1MCents
			cj := ordered[j].InputPricePer1MCents + ordered[j].OutputPricePer1MCents
			return ci < cj
		})
	}

	// Partition: allowed (closed or half-open) candidates first, open-circuit candidates last.
	allowed := make([]*ResolvedModel, 0, len(ordered))
	blocked := make([]*ResolvedModel, 0)
	for _, c := range ordered {
		if f.AllowProvider(c.Provider.ID) {
			allowed = append(allowed, c)
		} else {
			blocked = append(blocked, c)
		}
	}
	return append(allowed, blocked...)
}

// CheckRateLimit evaluates the in-memory sliding 60s window RPM & TPM limits.
func (f *FailoverManager) CheckRateLimit(scopeKey string, rpmLimit, tpmLimit, estimatedTokens int) error {
	if rpmLimit <= 0 && tpmLimit <= 0 {
		return nil
	}
	ok, retryAfter := f.rateLimiter.Allow(scopeKey, rpmLimit, tpmLimit, estimatedTokens)
	if ok {
		return nil
	}
	return NewGatewayError(ErrCodeRateLimited, "rate limit exceeded").
		WithParams(map[string]any{
			"retry_after_seconds": int(math.Ceil(retryAfter.Seconds())),
			"rpm_limit":           rpmLimit,
			"tpm_limit":           tpmLimit,
		})
}

// IsRetryableUpstreamStatus reports whether an HTTP status code may trigger pre-first-chunk
// key rotation or fallback_chain failover.
func IsRetryableUpstreamStatus(status int) bool {
	switch status {
	case http.StatusUnauthorized,
		http.StatusPaymentRequired,
		http.StatusTooManyRequests,
		http.StatusInternalServerError,
		http.StatusBadGateway,
		http.StatusServiceUnavailable,
		http.StatusGatewayTimeout:
		return true
	default:
		return false
	}
}

// ============================================================================
// In-Memory Sliding Window RPM / TPM Rate Limiter (Zero Redis)
// ============================================================================

type rateEvent struct {
	ts     time.Time
	tokens int
}

const (
	// maxRateLimiterBuckets bounds in-memory scope keys tracked by RateLimiter to prevent
	// unbounded map growth over long daemon lifetimes under high-cardinality traffic.
	maxRateLimiterBuckets = 4096
)

// RateLimiter implements a thread-safe 60-second sliding-window RPM and TPM rate limiter.
type RateLimiter struct {
	mu          sync.Mutex
	nowFn       func() time.Time
	buckets     map[string][]rateEvent
	maxBuckets  int
	lastPruneAt time.Time
}

// NewRateLimiter constructs a new in-memory sliding-window RateLimiter.
func NewRateLimiter() *RateLimiter {
	return &RateLimiter{
		nowFn:      time.Now,
		buckets:    make(map[string][]rateEvent),
		maxBuckets: maxRateLimiterBuckets,
	}
}

// SetClock overrides the clock for deterministic tests.
func (r *RateLimiter) SetClock(fn func() time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if fn == nil {
		r.nowFn = time.Now
		return
	}
	r.nowFn = fn
}

// BucketCount returns the current number of tracked scope keys (primarily for telemetry and tests).
func (r *RateLimiter) BucketCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.buckets)
}

// PruneStale removes all tracked scope keys whose events have expired beyond the 60s window.
// Returns the number of evicted scope keys.
func (r *RateLimiter) PruneStale() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pruneStaleLocked(r.nowFn())
}

func (r *RateLimiter) pruneStaleLocked(now time.Time) int {
	cutoff := now.Add(-time.Minute)
	evicted := 0
	for key, events := range r.buckets {
		if len(events) == 0 || events[len(events)-1].ts.Before(cutoff) {
			delete(r.buckets, key)
			evicted++
		}
	}
	r.lastPruneAt = now
	return evicted
}

// Allow checks and records a request with estimatedTokens against rpmLimit and tpmLimit over a 60s window.
func (r *RateLimiter) Allow(scopeKey string, rpmLimit, tpmLimit, estimatedTokens int) (bool, time.Duration) {
	if rpmLimit <= 0 && tpmLimit <= 0 {
		return true, 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()

	now := r.nowFn()
	cutoff := now.Add(-time.Minute)
	maxKeys := r.maxBuckets
	if maxKeys <= 0 {
		maxKeys = maxRateLimiterBuckets
	}
	if len(r.buckets) >= maxKeys || (!r.lastPruneAt.IsZero() && now.Sub(r.lastPruneAt) >= 5*time.Minute && len(r.buckets) > 256) {
		r.pruneStaleLocked(now)
	} else if r.lastPruneAt.IsZero() {
		r.lastPruneAt = now
	}

	events := r.buckets[scopeKey]

	// Prune events older than 60s.
	pruned := events[:0]
	totalTokens := 0
	for _, ev := range events {
		if !ev.ts.Before(cutoff) {
			pruned = append(pruned, ev)
			totalTokens += ev.tokens
		}
	}

	reqTokens := max(1, estimatedTokens)
	if rpmLimit > 0 && len(pruned) >= rpmLimit {
		retryAfter := time.Second
		if len(pruned) > 0 {
			if d := pruned[0].ts.Add(time.Minute).Sub(now); d > 0 {
				retryAfter = d
			}
			r.buckets[scopeKey] = pruned
		} else {
			delete(r.buckets, scopeKey)
		}
		return false, retryAfter
	}
	if tpmLimit > 0 && totalTokens+reqTokens > tpmLimit {
		retryAfter := time.Second
		if len(pruned) > 0 {
			if d := pruned[0].ts.Add(time.Minute).Sub(now); d > 0 {
				retryAfter = d
			}
			r.buckets[scopeKey] = pruned
		} else {
			delete(r.buckets, scopeKey)
		}
		return false, retryAfter
	}

	pruned = append(pruned, rateEvent{ts: now, tokens: reqTokens})
	r.buckets[scopeKey] = pruned
	return true, 0
}

// ============================================================================
// L0 Pure-Go PII & Secret Guard (Sub-millisecond, zero external dependencies)
// Modes: "off" | "block" | "redact" | "route_local"
// ============================================================================

// PIIFinding describes a detected secret or PII match without logging raw sensitive text.
type PIIFinding struct {
	Kind        string `json:"kind"` // "api_key" | "aws_key" | "jwt" | "private_key" | "phone_cn" | "id_card_cn" | "bank_card" | "email"
	Placeholder string `json:"placeholder,omitempty"`
}

var (
	rePEMPrivateKey = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	reJWT           = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)
	reAWSKey        = regexp.MustCompile(`\b(AKIA|ASIA)[0-9A-Z]{16}\b`)
	reAPIKeySecret  = regexp.MustCompile(`\b(sk-ant-api03-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-or-v1-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,}|AIzaSy[A-Za-z0-9_-]{20,})\b`)
	reEmail         = regexp.MustCompile(`\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b`)
	reCNPhone       = regexp.MustCompile(`(^|[^0-9])(1[3-9]\d{9})($|[^0-9])`)
	reCNIDCard      = regexp.MustCompile(`(^|[^0-9A-Za-z])([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])($|[^0-9A-Za-z])`)
	reBankCard      = regexp.MustCompile(`(^|[^0-9])([3-6]\d{12,18})($|[^0-9])`)
)

func normalizePIIPolicy(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "block":
		return PIIPolicyBlock
	case "redact", "mask", "strict":
		return PIIPolicyRedact
	case "route_local", "local":
		return PIIPolicyRouteLocal
	default:
		return PIIPolicyOff
	}
}

// ScanAndRedactText scans text for secrets and PII (with MOD11-2 checksum for CN ID cards
// and Luhn checksum for bank cards). When redact=true, replaces matches with deterministic
// placeholders and returns a restoreMap for optional response restoration.
func ScanAndRedactText(text string, redact bool) (out string, findings []PIIFinding, restoreMap map[string]string) {
	if text == "" {
		return text, nil, nil
	}
	out = text
	var counts map[string]int
	record := func(kind, tag, matched string) string {
		if counts == nil {
			counts = make(map[string]int, 4)
		}
		counts[kind]++
		ph := fmt.Sprintf("[REDACTED_%s_%d]", tag, counts[kind])
		findings = append(findings, PIIFinding{Kind: kind, Placeholder: ph})
		if redact {
			if restoreMap == nil {
				restoreMap = make(map[string]string, 4)
			}
			restoreMap[ph] = matched
			return ph
		}
		return matched
	}

	// 1. PEM Private Keys
	if strings.Contains(out, "-----BEGIN ") {
		out = rePEMPrivateKey.ReplaceAllStringFunc(out, func(m string) string {
			return record("private_key", "PRIVATE_KEY", m)
		})
	}
	// 2. JWT
	if strings.Contains(out, "eyJ") {
		out = reJWT.ReplaceAllStringFunc(out, func(m string) string {
			return record("jwt", "JWT", m)
		})
	}
	// 3. AWS Access Key ID
	if strings.Contains(out, "AKIA") || strings.Contains(out, "ASIA") {
		out = reAWSKey.ReplaceAllStringFunc(out, func(m string) string {
			return record("aws_key", "AWS_KEY", m)
		})
	}
	// 4. LLM API Keys
	if strings.Contains(out, "sk-") || strings.Contains(out, "gsk_") || strings.Contains(out, "xai-") || strings.Contains(out, "AIzaSy") {
		out = reAPIKeySecret.ReplaceAllStringFunc(out, func(m string) string {
			return record("api_key", "API_KEY", m)
		})
	}
	// 5. Email
	if strings.IndexByte(out, '@') >= 0 {
		out = reEmail.ReplaceAllStringFunc(out, func(m string) string {
			return record("email", "EMAIL", m)
		})
	}
	// 6–8. Digit-run PII (CN ID card: 17+ digits, Bank card: 13+ digits, CN phone: 11+ digits).
	maxDigits := maxASCIIDigitRun(out)
	if maxDigits >= 17 {
		// 6. Chinese 18-digit Resident ID Card (ISO 7064 MOD 11-2 validated)
		out = replaceCapturedGroup(reCNIDCard, out, func(val string) (string, bool) {
			if !validChineseIDCard(val) {
				return val, false
			}
			return record("id_card_cn", "ID_CARD", val), true
		})
	}
	if maxDigits >= 13 {
		// 7. Bank card numbers (13-19 digits, Luhn validated)
		out = replaceCapturedGroup(reBankCard, out, func(val string) (string, bool) {
			if !validLuhn(val) {
				return val, false
			}
			return record("bank_card", "BANK_CARD", val), true
		})
	}
	if maxDigits >= 11 {
		// 8. Chinese mobile phone numbers (1[3-9]xxxxxxxxx)
		out = replaceCapturedGroup(reCNPhone, out, func(val string) (string, bool) {
			return record("phone_cn", "PHONE", val), true
		})
	}

	if len(restoreMap) == 0 {
		restoreMap = nil
	}
	return out, findings, restoreMap
}

func maxASCIIDigitRun(s string) int {
	maxRun := 0
	cur := 0
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			cur++
			if cur > maxRun {
				maxRun = cur
			}
		} else {
			cur = 0
		}
	}
	return maxRun
}

func replaceCapturedGroup(re *regexp.Regexp, s string, fn func(val string) (string, bool)) string {
	loc := re.FindStringSubmatchIndex(s)
	if loc == nil {
		return s
	}
	// Iteratively match with boundary preservation so adjacent matches are handled cleanly.
	var sb strings.Builder
	sb.Grow(len(s))
	pos := 0
	for {
		// Group 2 is the actual sensitive token; group 1 is prefix boundary, group 3 is suffix boundary.
		g2Start := pos + loc[4]
		g2End := pos + loc[5]
		val := s[g2Start:g2End]
		repl, ok := fn(val)
		sb.WriteString(s[pos:g2Start])
		if ok {
			sb.WriteString(repl)
		} else {
			sb.WriteString(val)
		}
		pos = g2End
		if pos >= len(s) {
			break
		}
		loc = re.FindStringSubmatchIndex(s[pos:])
		if loc == nil {
			sb.WriteString(s[pos:])
			break
		}
	}
	return sb.String()
}

// validChineseIDCard verifies the 18-character PRC resident ID checksum (GB 11643-1999 / ISO 7064 MOD 11-2).
func validChineseIDCard(id string) bool {
	if len(id) != 18 {
		return false
	}
	weights := [17]int{7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2}
	checkChars := "10X98765432"
	sum := 0
	for i := 0; i < 17; i++ {
		if id[i] < '0' || id[i] > '9' {
			return false
		}
		sum += int(id[i]-'0') * weights[i]
	}
	expected := checkChars[sum%11]
	last := id[17]
	if last == 'x' {
		last = 'X'
	}
	return last == expected
}

// validLuhn verifies a numeric string using the Luhn checksum algorithm (ISO/IEC 7812).
func validLuhn(digits string) bool {
	if len(digits) < 13 || len(digits) > 19 {
		return false
	}
	sum := 0
	double := false
	for i := len(digits) - 1; i >= 0; i-- {
		ch := digits[i]
		if ch < '0' || ch > '9' {
			return false
		}
		d := int(ch - '0')
		if double {
			d *= 2
			if d > 9 {
				d -= 9
			}
		}
		sum += d
		double = !double
	}
	return sum%10 == 0
}

// ApplyPIIGuard inspects an LLM JSON request payload (messages / input / system / contents)
// under the configured mode ("off" | "block" | "redact" | "route_local").
func ApplyPIIGuard(body []byte, mode string) (outBody []byte, findings []PIIFinding, restoreMap map[string]string, routeLocal bool, err error) {
	normMode := normalizePIIPolicy(mode)
	if normMode == PIIPolicyOff || len(body) == 0 {
		return body, nil, nil, false, nil
	}

	payload, decErr := decodeJSONMap(body)
	if decErr != nil {
		return body, nil, nil, false, nil
	}

	redacted, findings, restoreMap, routeLocal, err := applyPIIGuardMap(payload, normMode)
	if err != nil {
		return nil, findings, nil, false, err
	}
	if !redacted {
		return body, findings, restoreMap, routeLocal, nil
	}
	encoded, mErr := json.Marshal(payload)
	if mErr != nil {
		return body, findings, nil, false, mErr
	}
	return encoded, findings, restoreMap, false, nil
}

// applyPIIGuardMap scans and optionally redacts an already-decoded LLM JSON payload map in place.
func applyPIIGuardMap(payload map[string]any, mode string) (redacted bool, findings []PIIFinding, restoreMap map[string]string, routeLocal bool, err error) {
	normMode := normalizePIIPolicy(mode)
	if normMode == PIIPolicyOff || payload == nil {
		return false, nil, nil, false, nil
	}

	doRedact := normMode == PIIPolicyRedact
	var mergedRestore map[string]string

	var walk func(v any) any
	walk = func(v any) any {
		switch typed := v.(type) {
		case string:
			redactedText, f, rm := ScanAndRedactText(typed, doRedact)
			if len(f) > 0 {
				findings = append(findings, f...)
				if len(rm) > 0 {
					if mergedRestore == nil {
						mergedRestore = make(map[string]string, len(rm))
					}
					for k, orig := range rm {
						mergedRestore[k] = orig
					}
				}
			}
			if doRedact {
				return redactedText
			}
			return typed
		case []any:
			for i, item := range typed {
				typed[i] = walk(item)
			}
			return typed
		case map[string]any:
			for k, val := range typed {
				// Only scan user-facing text/prompt fields to avoid mutating model names or IDs.
				switch k {
				case "content", "text", "system", "instructions", "input", "prompt", "messages", "contents", "parts":
					typed[k] = walk(val)
				}
			}
			return typed
		default:
			return v
		}
	}

	walk(payload)

	if len(findings) == 0 {
		return false, nil, nil, false, nil
	}

	switch normMode {
	case PIIPolicyBlock:
		kinds := uniqueFindingKinds(findings)
		return false, findings, nil, false, NewGatewayError(ErrCodePIIBlocked, "request blocked by PII guard").
			WithParams(map[string]any{"kinds": kinds, "count": len(findings)})
	case PIIPolicyRouteLocal:
		return false, findings, nil, true, nil
	case PIIPolicyRedact:
		return true, findings, mergedRestore, false, nil
	default:
		return false, findings, nil, false, nil
	}
}

func uniqueFindingKinds(findings []PIIFinding) []string {
	seen := make(map[string]struct{}, len(findings))
	out := make([]string, 0, len(findings))
	for _, f := range findings {
		if _, ok := seen[f.Kind]; ok {
			continue
		}
		seen[f.Kind] = struct{}{}
		out = append(out, f.Kind)
	}
	sort.Strings(out)
	return out
}
