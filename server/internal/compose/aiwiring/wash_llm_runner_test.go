package aiwiring

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
)

type stubWashCompleter struct {
	fn func(ctx context.Context, req gateway.ChatRequest) (gateway.ChatResponse, error)
}

func (s *stubWashCompleter) ChatCompletion(ctx context.Context, req gateway.ChatRequest) (gateway.ChatResponse, error) {
	return s.fn(ctx, req)
}

func TestWashLLMRunner_UnavailableModelReturnsErrUnavailable(t *testing.T) {
	// 1. Nil client returns ErrUnavailable cleanly.
	rNil := NewWashLLMRunner(WashLLMRunnerConfig{})
	if _, err := rNil.Complete(context.Background(), contracts.WashLLMRequest{
		OrgID:      "org-1",
		UserPrompt: "hello",
	}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("nil client expected ErrUnavailable, got %v", err)
	}

	// 2. gateway.ErrNoUsableModel returns ErrUnavailable without tripping circuit breaker.
	var calls atomic.Int32
	rNoModel := NewWashLLMRunner(WashLLMRunnerConfig{
		Client: &stubWashCompleter{
			fn: func(context.Context, gateway.ChatRequest) (gateway.ChatResponse, error) {
				calls.Add(1)
				return gateway.ChatResponse{}, gateway.ErrNoUsableModel
			},
		},
		CircuitFailureThreshold: 2,
	})
	for i := 0; i < 4; i++ {
		_, err := rNoModel.Complete(context.Background(), contracts.WashLLMRequest{
			OrgID:      "org-1",
			Kind:       "markdown_refine",
			UserPrompt: fmt.Sprintf("doc-%d", i),
		})
		if !errors.Is(err, ErrUnavailable) {
			t.Fatalf("call %d expected ErrUnavailable, got %v", i, err)
		}
	}
	if calls.Load() != 4 {
		t.Fatalf("unconfigured model must not open circuit breaker; calls=%d want 4", calls.Load())
	}
}

func TestWashLLMRunner_LRUCacheAndEviction(t *testing.T) {
	var calls atomic.Int32
	r := NewWashLLMRunner(WashLLMRunnerConfig{
		Client: &stubWashCompleter{
			fn: func(_ context.Context, req gateway.ChatRequest) (gateway.ChatResponse, error) {
				n := calls.Add(1)
				return gateway.ChatResponse{Content: fmt.Sprintf(`{"resp":%d}`, n)}, nil
			},
		},
		CacheCapacity: 2,
	})

	reqA := contracts.WashLLMRequest{OrgID: "org-1", SpaceID: "sp-1", Kind: "markdown_refine", SystemPrompt: "sys", UserPrompt: "doc-A"}
	reqB := contracts.WashLLMRequest{OrgID: "org-1", SpaceID: "sp-1", Kind: "markdown_refine", SystemPrompt: "sys", UserPrompt: "doc-B"}
	reqC := contracts.WashLLMRequest{OrgID: "org-1", SpaceID: "sp-1", Kind: "markdown_refine", SystemPrompt: "sys", UserPrompt: "doc-C"}

	out1, err := r.Complete(context.Background(), reqA)
	if err != nil {
		t.Fatalf("reqA first call: %v", err)
	}
	out2, err := r.Complete(context.Background(), reqA)
	if err != nil || out2 != out1 {
		t.Fatalf("reqA cached call mismatch: out1=%q out2=%q err=%v", out1, out2, err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 gateway call after cache hit, got %d", calls.Load())
	}

	// Fill cache (A, B), then touch A so B becomes LRU, then insert C -> B evicted, A retained.
	if _, err := r.Complete(context.Background(), reqB); err != nil {
		t.Fatalf("reqB: %v", err)
	}
	if _, err := r.Complete(context.Background(), reqA); err != nil {
		t.Fatalf("reqA touch: %v", err)
	}
	if _, err := r.Complete(context.Background(), reqC); err != nil {
		t.Fatalf("reqC: %v", err)
	}
	if calls.Load() != 3 {
		t.Fatalf("expected 3 gateway calls after A,B,C, got %d", calls.Load())
	}

	// A should still be cached.
	if outA, err := r.Complete(context.Background(), reqA); err != nil || outA != out1 || calls.Load() != 3 {
		t.Fatalf("expected reqA still cached: out=%q calls=%d err=%v", outA, calls.Load(), err)
	}
	// B was evicted and must re-call gateway.
	if _, err := r.Complete(context.Background(), reqB); err != nil || calls.Load() != 4 {
		t.Fatalf("expected reqB evicted and refetched: calls=%d err=%v", calls.Load(), err)
	}
}

func TestWashLLMRunner_CircuitBreakerOpensAfterThreeFailuresAndRecovers(t *testing.T) {
	now := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	getNow := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	var shouldFail atomic.Bool
	shouldFail.Store(true)
	var calls atomic.Int32

	r := NewWashLLMRunner(WashLLMRunnerConfig{
		Client: &stubWashCompleter{
			fn: func(context.Context, gateway.ChatRequest) (gateway.ChatResponse, error) {
				calls.Add(1)
				if shouldFail.Load() {
					return gateway.ChatResponse{}, errors.New("upstream 502")
				}
				return gateway.ChatResponse{Content: `{"cleaned_markdown":"ok"}`}, nil
			},
		},
		CircuitFailureThreshold: 3,
		CircuitOpenDuration:     60 * time.Second,
		Now:                     getNow,
	})

	// 3 consecutive upstream failures trip the 60s circuit breaker.
	for i := 0; i < 3; i++ {
		if _, err := r.Complete(context.Background(), contracts.WashLLMRequest{
			OrgID:      "org-1",
			Kind:       "table_plan",
			UserPrompt: fmt.Sprintf("fail-%d", i),
		}); err == nil {
			t.Fatalf("failure %d expected error", i)
		}
	}
	if calls.Load() != 3 {
		t.Fatalf("expected 3 upstream calls, got %d", calls.Load())
	}

	// While open (30s later), calls fail-fast with ErrUnavailable without calling gateway.
	advance(30 * time.Second)
	_, err := r.Complete(context.Background(), contracts.WashLLMRequest{
		OrgID:      "org-1",
		Kind:       "table_plan",
		UserPrompt: "blocked-during-open",
	})
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("expected ErrUnavailable while circuit open, got %v", err)
	}
	if calls.Load() != 3 {
		t.Fatalf("expected 0 upstream calls while circuit open, got total=%d", calls.Load())
	}

	// After 60s window expires, upstream recovers and succeeds.
	advance(31 * time.Second)
	shouldFail.Store(false)
	out, err := r.Complete(context.Background(), contracts.WashLLMRequest{
		OrgID:      "org-1",
		Kind:       "table_plan",
		UserPrompt: "after-recovery",
	})
	if err != nil || out != `{"cleaned_markdown":"ok"}` {
		t.Fatalf("expected recovery success, got out=%q err=%v", out, err)
	}
	if calls.Load() != 4 {
		t.Fatalf("expected 4th upstream call after recovery, got %d", calls.Load())
	}
}

func TestWashLLMRunner_TimeoutAndBoundedConcurrency(t *testing.T) {
	// 1. Timeout enforcement.
	rTimeout := NewWashLLMRunner(WashLLMRunnerConfig{
		Client: &stubWashCompleter{
			fn: func(ctx context.Context, _ gateway.ChatRequest) (gateway.ChatResponse, error) {
				<-ctx.Done()
				return gateway.ChatResponse{}, ctx.Err()
			},
		},
		Timeout: 40 * time.Millisecond,
	})
	start := time.Now()
	_, err := rTimeout.Complete(context.Background(), contracts.WashLLMRequest{
		OrgID:      "org-1",
		Kind:       "gardener_update",
		UserPrompt: "slow",
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("timeout took too long: %v", elapsed)
	}

	// 2. Bounded concurrency semaphore.
	var inFlight atomic.Int32
	var maxObserved atomic.Int32
	rConc := NewWashLLMRunner(WashLLMRunnerConfig{
		Client: &stubWashCompleter{
			fn: func(_ context.Context, req gateway.ChatRequest) (gateway.ChatResponse, error) {
				cur := inFlight.Add(1)
				for {
					prev := maxObserved.Load()
					if cur <= prev || maxObserved.CompareAndSwap(prev, cur) {
						break
					}
				}
				time.Sleep(25 * time.Millisecond)
				inFlight.Add(-1)
				return gateway.ChatResponse{Content: "ok:" + req.Messages[0].Content}, nil
			},
		},
		MaxConcurrency: 2,
		Timeout:        5 * time.Second,
	})

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if _, err := rConc.Complete(context.Background(), contracts.WashLLMRequest{
				OrgID:      "org-1",
				Kind:       "markdown_refine",
				UserPrompt: fmt.Sprintf("item-%d", idx),
			}); err != nil {
				t.Errorf("concurrent call %d failed: %v", idx, err)
			}
		}(i)
	}
	wg.Wait()
	if peak := maxObserved.Load(); peak > 2 {
		t.Fatalf("MaxConcurrency violated: peak=%d want <= 2", peak)
	}
}

func TestCapWashLLMRunner_MatchesKBTokenIdentity(t *testing.T) {
	c := extruntime.NewContainer()
	runner := NewWashLLMRunner(WashLLMRunnerConfig{})
	extruntime.Provide(c.RootScope(), CapWashLLMRunner, contracts.WashLLMRunner(runner))

	got, ok := extruntime.LookupOne(c, kb.CapWashLLMRunner)
	if !ok || got == nil {
		t.Fatalf("expected kb.CapWashLLMRunner to resolve provider registered via aiwiring.CapWashLLMRunner")
	}
}
