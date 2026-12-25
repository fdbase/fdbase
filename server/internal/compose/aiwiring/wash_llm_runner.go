package aiwiring

import (
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

// ErrUnavailable is returned when no usable model provider is configured or the circuit breaker
// is open, allowing Living KB callers to fall back cleanly to deterministic processing.
var ErrUnavailable = contracts.ErrUnavailable

// CapWashLLMRunner is the Cordis capability token matching kb.CapWashLLMRunner.
var CapWashLLMRunner = extruntime.NewToken[contracts.WashLLMRunner](contracts.TokenIDWashLLMRunner, contracts.LivingKBTokenVersion)

const (
	defaultWashLLMTimeout          = 15 * time.Second
	defaultWashLLMCircuitThreshold = 3
	defaultWashLLMCircuitOpenDur   = 60 * time.Second
	defaultWashLLMMaxConcurrency   = 8
	defaultWashLLMCacheCapacity    = 256
	defaultWashLLMCacheTTL         = 15 * time.Minute
	defaultWashLLMMaxTokens        = 2048
	maxWashLLMMaxTokens            = 4096
)

// WashChatCompleter narrows *gateway.Client for deterministic unit testing and clean wiring.
type WashChatCompleter interface {
	ChatCompletion(ctx context.Context, req gateway.ChatRequest) (gateway.ChatResponse, error)
}

// WashLLMRunnerConfig configures the production Model Gateway WashLLMRunner bridge.
type WashLLMRunnerConfig struct {
	Client                  WashChatCompleter
	ResolveDefaultOrgID     func(ctx context.Context) string
	Timeout                 time.Duration
	CircuitFailureThreshold int
	CircuitOpenDuration     time.Duration
	MaxConcurrency          int
	CacheCapacity           int
	CacheTTL                time.Duration
	Now                     func() time.Time
	Logger                  *slog.Logger
}

type washLLMCacheEntry struct {
	key       string
	value     string
	expiresAt time.Time
}

// WashLLMRunner implements contracts.WashLLMRunner backed by Model Gateway with:
//   - 15s single-call timeout;
//   - 3-consecutive-failure 60s circuit breaker;
//   - bounded concurrency semaphore;
//   - content-hashed in-memory LRU cache;
//   - graceful ErrUnavailable when no model provider is configured.
type WashLLMRunner struct {
	client       WashChatCompleter
	resolveOrgID func(ctx context.Context) string
	timeout      time.Duration
	cbThreshold  int
	cbOpenDur    time.Duration
	cacheCap     int
	cacheTTL     time.Duration
	nowFn        func() time.Time
	logger       *slog.Logger

	sem chan struct{}

	cbMu                sync.Mutex
	consecutiveFailures int
	cbOpenUntil         time.Time

	cacheMu   sync.Mutex
	cacheList *list.List
	cacheMap  map[string]*list.Element
}

var _ contracts.WashLLMRunner = (*WashLLMRunner)(nil)

// NewWashLLMRunner constructs a resilient WashLLMRunner with production defaults.
func NewWashLLMRunner(cfg WashLLMRunnerConfig) *WashLLMRunner {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultWashLLMTimeout
	}
	cbThreshold := cfg.CircuitFailureThreshold
	if cbThreshold <= 0 {
		cbThreshold = defaultWashLLMCircuitThreshold
	}
	cbOpenDur := cfg.CircuitOpenDuration
	if cbOpenDur <= 0 {
		cbOpenDur = defaultWashLLMCircuitOpenDur
	}
	maxConc := cfg.MaxConcurrency
	if maxConc <= 0 {
		maxConc = defaultWashLLMMaxConcurrency
	}
	cacheCap := cfg.CacheCapacity
	if cacheCap <= 0 {
		cacheCap = defaultWashLLMCacheCapacity
	}
	cacheTTL := cfg.CacheTTL
	if cacheTTL <= 0 {
		cacheTTL = defaultWashLLMCacheTTL
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &WashLLMRunner{
		client:       cfg.Client,
		resolveOrgID: cfg.ResolveDefaultOrgID,
		timeout:      timeout,
		cbThreshold:  cbThreshold,
		cbOpenDur:    cbOpenDur,
		cacheCap:     cacheCap,
		cacheTTL:     cacheTTL,
		nowFn:        nowFn,
		logger:       logger,
		sem:          make(chan struct{}, maxConc),
		cacheList:    list.New(),
		cacheMap:     make(map[string]*list.Element, cacheCap),
	}
}

// BuildWashLLMRunner builds the production contracts.WashLLMRunner from bootstrap AI deps
// and/or gateway.Store. Returns a runner that gracefully yields ErrUnavailable when no
// model provider is configured.
func BuildWashLLMRunner(deps *Deps, gwStore *gateway.Store, allowPrivateLAN bool) contracts.WashLLMRunner {
	var client *gateway.Client
	var resolveOrg func(ctx context.Context) string
	if deps != nil {
		client = deps.gatewayClient()
		resolveOrg = deps.ResolveDefaultOrgID
	}
	if client == nil && gwStore != nil {
		client = gateway.NewClient(gwStore, gateway.WithClientAllowPrivateLAN(allowPrivateLAN))
	}
	if client == nil {
		return NewWashLLMRunner(WashLLMRunnerConfig{ResolveDefaultOrgID: resolveOrg})
	}
	return NewWashLLMRunner(WashLLMRunnerConfig{
		Client:              client,
		ResolveDefaultOrgID: resolveOrg,
	})
}

// Complete executes a bounded, cached, circuit-broken LLM completion through Model Gateway.
func (r *WashLLMRunner) Complete(ctx context.Context, req contracts.WashLLMRequest) (string, error) {
	if r == nil || r.client == nil {
		return "", ErrUnavailable
	}
	sysPrompt := strings.TrimSpace(req.SystemPrompt)
	userPrompt := strings.TrimSpace(req.UserPrompt)
	if sysPrompt == "" && userPrompt == "" {
		return "", ErrUnavailable
	}

	orgID := strings.TrimSpace(req.OrgID)
	if orgID == "" && r.resolveOrgID != nil {
		orgID = strings.TrimSpace(r.resolveOrgID(ctx))
	}
	if orgID == "" {
		return "", ErrUnavailable
	}

	maxTokens := req.MaxTokens
	if maxTokens <= 0 {
		maxTokens = defaultWashLLMMaxTokens
	}
	if maxTokens > maxWashLLMMaxTokens {
		maxTokens = maxWashLLMMaxTokens
	}

	cacheKey := hashWashLLMRequest(orgID, strings.TrimSpace(req.SpaceID), strings.TrimSpace(req.Kind), maxTokens, sysPrompt, userPrompt)
	if cached, ok := r.getCached(cacheKey); ok {
		return cached, nil
	}

	if r.isCircuitOpen() {
		return "", fmt.Errorf("%w: wash llm circuit breaker open", ErrUnavailable)
	}

	callCtx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()

	select {
	case r.sem <- struct{}{}:
		defer func() { <-r.sem }()
	case <-callCtx.Done():
		return "", callCtx.Err()
	}

	// Re-check cache after acquiring semaphore in case a duplicate request just finished.
	if cached, ok := r.getCached(cacheKey); ok {
		return cached, nil
	}

	msgs := make([]gateway.ChatMessage, 0, 2)
	if sysPrompt != "" {
		msgs = append(msgs, gateway.ChatMessage{Role: "system", Content: sysPrompt})
	}
	if userPrompt != "" {
		msgs = append(msgs, gateway.ChatMessage{Role: "user", Content: userPrompt})
	}
	temp := 0.1
	source := "kb_wash"
	if k := strings.TrimSpace(req.Kind); k != "" {
		source = "kb_wash:" + k
	}

	resp, err := r.client.ChatCompletion(callCtx, gateway.ChatRequest{
		OrgID:       orgID,
		SpaceID:     strings.TrimSpace(req.SpaceID),
		Messages:    msgs,
		MaxTokens:   maxTokens,
		Temperature: &temp,
		Source:      source,
	})
	if err != nil {
		if isUnconfiguredModelError(err) {
			return "", fmt.Errorf("%w: %v", ErrUnavailable, err)
		}
		// Caller-initiated cancellation should not poison the global circuit breaker.
		if ctx.Err() != nil && errors.Is(err, ctx.Err()) {
			return "", err
		}
		r.recordFailure(req.Kind, err)
		return "", err
	}

	content := strings.TrimSpace(resp.Content)
	if content == "" {
		emptyErr := errors.New("wash llm runner: empty completion content")
		r.recordFailure(req.Kind, emptyErr)
		return "", emptyErr
	}

	r.recordSuccess()
	r.putCached(cacheKey, content)
	return content, nil
}

func isUnconfiguredModelError(err error) bool {
	return errors.Is(err, gateway.ErrNoUsableModel) ||
		errors.Is(err, gateway.ErrModelNotFound) ||
		errors.Is(err, gateway.ErrLocalOnlyViolation) ||
		errors.Is(err, ErrUnavailable)
}

func (r *WashLLMRunner) isCircuitOpen() bool {
	r.cbMu.Lock()
	defer r.cbMu.Unlock()
	return !r.cbOpenUntil.IsZero() && r.nowFn().Before(r.cbOpenUntil)
}

func (r *WashLLMRunner) recordSuccess() {
	r.cbMu.Lock()
	r.consecutiveFailures = 0
	r.cbOpenUntil = time.Time{}
	r.cbMu.Unlock()
}

func (r *WashLLMRunner) recordFailure(kind string, err error) {
	r.cbMu.Lock()
	r.consecutiveFailures++
	tripped := false
	if r.consecutiveFailures >= r.cbThreshold {
		r.cbOpenUntil = r.nowFn().Add(r.cbOpenDur)
		r.consecutiveFailures = 0
		tripped = true
	}
	r.cbMu.Unlock()
	if tripped {
		r.logger.Warn("wash llm runner circuit breaker opened",
			"kind", kind,
			"open_duration", r.cbOpenDur.String(),
			"last_error", err,
		)
	}
}

func (r *WashLLMRunner) getCached(key string) (string, bool) {
	r.cacheMu.Lock()
	defer r.cacheMu.Unlock()
	elem, ok := r.cacheMap[key]
	if !ok {
		return "", false
	}
	entry := elem.Value.(*washLLMCacheEntry)
	if r.nowFn().After(entry.expiresAt) {
		r.cacheList.Remove(elem)
		delete(r.cacheMap, key)
		return "", false
	}
	r.cacheList.MoveToFront(elem)
	return entry.value, true
}

func (r *WashLLMRunner) putCached(key, value string) {
	r.cacheMu.Lock()
	defer r.cacheMu.Unlock()
	exp := r.nowFn().Add(r.cacheTTL)
	if elem, ok := r.cacheMap[key]; ok {
		entry := elem.Value.(*washLLMCacheEntry)
		entry.value = value
		entry.expiresAt = exp
		r.cacheList.MoveToFront(elem)
		return
	}
	elem := r.cacheList.PushFront(&washLLMCacheEntry{
		key:       key,
		value:     value,
		expiresAt: exp,
	})
	r.cacheMap[key] = elem
	for r.cacheList.Len() > r.cacheCap {
		oldest := r.cacheList.Back()
		if oldest == nil {
			break
		}
		r.cacheList.Remove(oldest)
		delete(r.cacheMap, oldest.Value.(*washLLMCacheEntry).key)
	}
}

func hashWashLLMRequest(orgID, spaceID, kind string, maxTokens int, sysPrompt, userPrompt string) string {
	h := sha256.New()
	writePart := func(s string) {
		h.Write([]byte(strconv.Itoa(len(s))))
		h.Write([]byte{':'})
		h.Write([]byte(s))
		h.Write([]byte{'\n'})
	}
	writePart(orgID)
	writePart(spaceID)
	writePart(kind)
	writePart(strconv.Itoa(maxTokens))
	writePart(sysPrompt)
	writePart(userPrompt)
	return hex.EncodeToString(h.Sum(nil))
}
