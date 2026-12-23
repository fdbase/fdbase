package auth

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestEventHub_BroadcastAuthRevoked(t *testing.T) {
	// Nil receiver and empty inputs are safe no-ops.
	var nilHub *EventHub
	if n := nilHub.BroadcastAuthRevoked("u1", "reason"); n != 0 {
		t.Fatalf("nil hub BroadcastAuthRevoked = %d, want 0", n)
	}

	hub := NewEventHub()
	if n := hub.BroadcastAuthRevoked("   ", "reason"); n != 0 {
		t.Fatalf("empty userID BroadcastAuthRevoked = %d, want 0", n)
	}
	if n := hub.BroadcastAuthRevoked("missing-user", "reason"); n != 0 {
		t.Fatalf("unknown user BroadcastAuthRevoked = %d, want 0", n)
	}

	// Empty userID subscription is harmless and cancellable.
	emptyCh, cancelEmpty := hub.Subscribe("", "s0")
	cancelEmpty()
	if _, open := <-emptyCh; open {
		t.Fatalf("expected cancelled empty-user channel to be closed")
	}

	ch1, cancel1 := hub.Subscribe("user-1", "sess-a")
	ch2, cancel2 := hub.Subscribe("user-1", "sess-b")
	chOther, cancelOther := hub.Subscribe("user-2", "sess-c")
	defer cancelOther()

	// Default reason when blank.
	n := hub.BroadcastAuthRevoked("user-1", "   ")
	if n != 2 {
		t.Fatalf("BroadcastAuthRevoked count = %d, want 2", n)
	}
	// Second broadcast finds no remaining subscribers.
	if n2 := hub.BroadcastAuthRevoked("user-1", "again"); n2 != 0 {
		t.Fatalf("second BroadcastAuthRevoked count = %d, want 0", n2)
	}

	for idx, ch := range []<-chan AuthControlEvent{ch1, ch2} {
		ev, ok := <-ch
		if !ok {
			t.Fatalf("sub #%d did not receive auth_revoked event", idx)
		}
		if ev.Type != AuthEventRevoked {
			t.Fatalf("sub #%d event type = %q, want %q", idx, ev.Type, AuthEventRevoked)
		}
		var payload map[string]string
		if err := json.Unmarshal(ev.Data, &payload); err != nil {
			t.Fatalf("unmarshal payload: %v", err)
		}
		if payload["user_id"] != "user-1" || payload["reason"] != "auth_revoked" {
			t.Fatalf("unexpected payload: %+v", payload)
		}
		if _, stillOpen := <-ch; stillOpen {
			t.Fatalf("sub #%d channel should be closed after auth_revoked", idx)
		}
	}

	// Calling cancel after broadcast must be idempotent (no panic).
	cancel1()
	cancel2()

	// Unrelated user's channel must remain open and receive nothing.
	select {
	case ev, ok := <-chOther:
		t.Fatalf("user-2 should not have received event=%+v open=%v", ev, ok)
	default:
	}
}

func TestEventHub_BroadcastSessionRevoked(t *testing.T) {
	var nilHub *EventHub
	if n := nilHub.BroadcastSessionRevoked("u1", "s1", "", "r"); n != 0 {
		t.Fatalf("nil hub BroadcastSessionRevoked = %d, want 0", n)
	}

	hub := NewEventHub()
	if n := hub.BroadcastSessionRevoked("", "s1", "", ""); n != 0 {
		t.Fatalf("empty userID BroadcastSessionRevoked = %d, want 0", n)
	}
	if n := hub.BroadcastSessionRevoked("unknown", "s1", "", ""); n != 0 {
		t.Fatalf("unknown user BroadcastSessionRevoked = %d, want 0", n)
	}

	chA, cancelA := hub.Subscribe("u1", "sess-a")
	chB, cancelB := hub.Subscribe("u1", "sess-b")
	chC, cancelC := hub.Subscribe("u1", "sess-c")
	defer cancelA()
	defer cancelB()
	defer cancelC()

	// 1. Target only sess-b.
	if n := hub.BroadcastSessionRevoked("u1", "sess-b", "", "manual_kick"); n != 1 {
		t.Fatalf("target sess-b count = %d, want 1", n)
	}
	evB, ok := <-chB
	if !ok || evB.Type != AuthEventSessionRevoked {
		t.Fatalf("sess-b event = %+v ok=%v, want session_revoked", evB, ok)
	}
	var payloadB map[string]string
	if err := json.Unmarshal(evB.Data, &payloadB); err != nil {
		t.Fatalf("unmarshal payloadB: %v", err)
	}
	if payloadB["user_id"] != "u1" || payloadB["session_id"] != "sess-b" || payloadB["reason"] != "manual_kick" {
		t.Fatalf("unexpected payloadB: %+v", payloadB)
	}
	if _, open := <-chB; open {
		t.Fatalf("sess-b channel should be closed")
	}

	// 2. Revoke all sibling sessions excluding sess-a (should close sess-c, keep sess-a).
	if n := hub.BroadcastSessionRevoked("u1", "", "sess-a", ""); n != 1 {
		t.Fatalf("exclude sess-a count = %d, want 1", n)
	}
	evC, ok := <-chC
	if !ok || evC.Type != AuthEventSessionRevoked {
		t.Fatalf("sess-c event = %+v ok=%v, want session_revoked", evC, ok)
	}
	var payloadC map[string]string
	_ = json.Unmarshal(evC.Data, &payloadC)
	if payloadC["session_id"] != "sess-c" || payloadC["reason"] != "session_revoked" {
		t.Fatalf("unexpected payloadC: %+v", payloadC)
	}
	if _, open := <-chC; open {
		t.Fatalf("sess-c channel should be closed")
	}

	// sess-a must still be alive.
	select {
	case ev, open := <-chA:
		t.Fatalf("excluded sess-a unexpectedly received ev=%+v open=%v", ev, open)
	default:
	}

	// Revoking sess-a cleans up the user map entry.
	if n := hub.BroadcastSessionRevoked("u1", "sess-a", "", "done"); n != 1 {
		t.Fatalf("target sess-a count = %d, want 1", n)
	}
	hub.mu.Lock()
	_, stillPresent := hub.userSubs["u1"]
	hub.mu.Unlock()
	if stillPresent {
		t.Fatalf("expected userSubs[u1] to be deleted once empty")
	}
}

func TestEventHub_DeliverControlEventLocked_BufferFullEvictsOldest(t *testing.T) {
	sub := &authEventSub{
		userID:    "u-full",
		sessionID: "s-full",
		ch:        make(chan AuthControlEvent, 2),
	}
	sub.ch <- AuthControlEvent{Type: "filler-1"}
	sub.ch <- AuthControlEvent{Type: "filler-2"}

	// Channel is full (2/2); deliverControlEventLocked must evict oldest ("filler-1") and deliver revocation.
	deliverControlEventLocked(sub, AuthControlEvent{Type: AuthEventRevoked})

	first := <-sub.ch
	second := <-sub.ch
	if first.Type != "filler-2" || second.Type != AuthEventRevoked {
		t.Fatalf("got events [%q, %q], want [filler-2, auth_revoked]", first.Type, second.Type)
	}
}

type nonFlusherWriter struct {
	header http.Header
	code   int
	body   strings.Builder
}

func (w *nonFlusherWriter) Header() http.Header {
	if w.header == nil {
		w.header = make(http.Header)
	}
	return w.header
}

func (w *nonFlusherWriter) Write(p []byte) (int, error) {
	return w.body.Write(p)
}

func (w *nonFlusherWriter) WriteHeader(statusCode int) {
	w.code = statusCode
}

type syncRecorder struct {
	mu      sync.Mutex
	header  http.Header
	code    int
	body    strings.Builder
	flushed int
}

func newSyncRecorder() *syncRecorder {
	return &syncRecorder{header: make(http.Header)}
}

func (r *syncRecorder) Header() http.Header {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.header
}

func (r *syncRecorder) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.body.Write(p)
}

func (r *syncRecorder) WriteHeader(statusCode int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.code = statusCode
}

func (r *syncRecorder) Flush() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.flushed++
}

func (r *syncRecorder) BodyString() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.body.String()
}

func TestEventHub_ServeSSE(t *testing.T) {
	t.Run("non_flusher_returns_500", func(t *testing.T) {
		hub := NewEventHub()
		w := &nonFlusherWriter{}
		req := httptest.NewRequest(http.MethodGet, "/api/v1/auth/events", nil)
		hub.ServeSSE(w, req, "u1", "s1")
		if w.code != http.StatusInternalServerError {
			t.Fatalf("status = %d, want 500", w.code)
		}
		if !strings.Contains(w.body.String(), "streaming unsupported") {
			t.Fatalf("unexpected body: %q", w.body.String())
		}
	})

	t.Run("headers_heartbeat_and_auth_revoked_event", func(t *testing.T) {
		hub := NewEventHub()
		hub.heartbeat = 15 * time.Millisecond

		rec := newSyncRecorder()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/auth/events", nil).WithContext(ctx)

		done := make(chan struct{})
		go func() {
			defer close(done)
			hub.ServeSSE(rec, req, "user-sse", "sess-sse")
		}()

		// Wait until at least one heartbeat ping has been flushed.
		deadline := time.Now().Add(time.Second)
		for time.Now().Before(deadline) {
			if strings.Contains(rec.BodyString(), ": ping\n\n") {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if !strings.Contains(rec.BodyString(), ": connected\n\n") {
			t.Fatalf("missing : connected frame: %q", rec.BodyString())
		}
		if !strings.Contains(rec.BodyString(), ": ping\n\n") {
			t.Fatalf("missing : ping heartbeat frame: %q", rec.BodyString())
		}

		// Broadcast revocation -> ServeSSE must emit event frame and exit promptly.
		if n := hub.BroadcastAuthRevoked("user-sse", "disabled"); n != 1 {
			t.Fatalf("BroadcastAuthRevoked = %d, want 1", n)
		}
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Fatalf("ServeSSE did not exit after auth_revoked")
		}

		if got := rec.Header().Get("Content-Type"); got != "text/event-stream" {
			t.Fatalf("Content-Type = %q, want text/event-stream", got)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
			t.Fatalf("Cache-Control = %q, want no-cache", got)
		}
		if got := rec.Header().Get("X-Accel-Buffering"); got != "no" {
			t.Fatalf("X-Accel-Buffering = %q, want no", got)
		}
		body := rec.BodyString()
		if !strings.Contains(body, "event: auth_revoked\n") || !strings.Contains(body, `"reason":"disabled"`) {
			t.Fatalf("missing auth_revoked frame in SSE body: %q", body)
		}
	})

	t.Run("session_revoked_and_context_cancel", func(t *testing.T) {
		hub := NewEventHub()
		hub.heartbeat = 5 * time.Second

		// Session revoked closes stream.
		rec := newSyncRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/auth/events", nil)
		done := make(chan struct{})
		go func() {
			defer close(done)
			hub.ServeSSE(rec, req, "user-sse-2", "sess-kick")
		}()

		deadline := time.Now().Add(time.Second)
		for time.Now().Before(deadline) {
			if strings.Contains(rec.BodyString(), ": connected\n\n") {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if n := hub.BroadcastSessionRevoked("user-sse-2", "sess-kick", "", "kicked"); n != 1 {
			t.Fatalf("BroadcastSessionRevoked = %d, want 1", n)
		}
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Fatalf("ServeSSE did not exit after session_revoked")
		}
		if !strings.Contains(rec.BodyString(), "event: session_revoked\n") {
			t.Fatalf("missing session_revoked frame: %q", rec.BodyString())
		}

		// Context cancel closes stream and unsubscribes.
		rec2 := newSyncRecorder()
		ctx2, cancel2 := context.WithCancel(context.Background())
		req2 := httptest.NewRequest(http.MethodGet, "/api/v1/auth/events", nil).WithContext(ctx2)
		done2 := make(chan struct{})
		go func() {
			defer close(done2)
			hub.ServeSSE(rec2, req2, "user-sse-cancel", "sess-c")
		}()
		deadline = time.Now().Add(time.Second)
		for time.Now().Before(deadline) {
			if strings.Contains(rec2.BodyString(), ": connected\n\n") {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		cancel2()
		select {
		case <-done2:
		case <-time.After(time.Second):
			t.Fatalf("ServeSSE did not exit on context cancel")
		}
		if n := hub.BroadcastAuthRevoked("user-sse-cancel", "after-cancel"); n != 0 {
			t.Fatalf("expected 0 active subscribers after context cancel, got %d", n)
		}
	})
}
