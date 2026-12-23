package conversations

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestHub_HighConcurrencyMultiConversationNonBlocking(t *testing.T) {
	hub := NewHub(16 * 1024)

	const (
		numConvs       = 24
		pubsPerConv    = 3
		eventsPerPub   = 40
		subsPerConv    = 3
		numUsers       = 6
		expectedPerSeq = pubsPerConv * eventsPerPub
	)

	var (
		wg            sync.WaitGroup
		totalReceived atomic.Int64
	)

	// Attach one intentionally stalled (unread) subscriber on conv-0 to verify slow
	// consumers never block publishes on conv-0 or any other conversation.
	_, _, cancelStalled := hub.Subscribe("conv-0", 0, WithUserID("user-stalled"))
	defer cancelStalled()

	// Start active subscribers across all conversations.
	for c := 0; c < numConvs; c++ {
		convID := fmt.Sprintf("conv-%d", c)
		for s := 0; s < subsPerConv; s++ {
			userID := fmt.Sprintf("user-%d", (c+s)%numUsers)
			missed, ch, cancel := hub.Subscribe(convID, 0, WithUserID(userID))
			wg.Add(1)
			go func(cid string, initMissed []StreamEvent, evCh <-chan StreamEvent, unsub func()) {
				defer wg.Done()
				defer unsub()
				var lastSeq int64
				for _, ev := range initMissed {
					if ev.Seq <= lastSeq {
						t.Errorf("conv %s: non-monotonic missed seq %d <= %d", cid, ev.Seq, lastSeq)
					}
					lastSeq = ev.Seq
					totalReceived.Add(1)
				}
				timeout := time.NewTimer(5 * time.Second)
				defer timeout.Stop()
				for {
					select {
					case ev, ok := <-evCh:
						if !ok {
							return
						}
						if ev.Type == EventAuthRevoked {
							return
						}
						if ev.Seq <= lastSeq {
							t.Errorf("conv %s: non-monotonic live seq %d <= %d", cid, ev.Seq, lastSeq)
						}
						lastSeq = ev.Seq
						totalReceived.Add(1)
						if lastSeq >= expectedPerSeq {
							return
						}
					case <-timeout.C:
						return
					}
				}
			}(convID, missed, ch, cancel)
		}
	}

	// Concurrently publish across all conversations + interleave reads & auth revocations.
	var pubWG sync.WaitGroup
	for c := 0; c < numConvs; c++ {
		convID := fmt.Sprintf("conv-%d", c)
		for p := 0; p < pubsPerConv; p++ {
			pubWG.Add(1)
			go func(cid string, pubIdx int) {
				defer pubWG.Done()
				for i := 0; i < eventsPerPub; i++ {
					ev := hub.Publish(cid, "text_delta", map[string]any{
						"pub": pubIdx,
						"idx": i,
					})
					if ev.Seq <= 0 {
						t.Errorf("conv %s: invalid seq %d", cid, ev.Seq)
					}
					if i%10 == 0 {
						_ = hub.LastSeq(cid)
						_ = hub.BufferBytes(cid)
						_ = hub.ActiveSubscribers(cid)
					}
				}
			}(convID, p)
		}
	}

	// Concurrently subscribe/unsubscribe churn and revoke one user's sessions mid-flight.
	pubWG.Add(2)
	go func() {
		defer pubWG.Done()
		for i := 0; i < 60; i++ {
			cid := fmt.Sprintf("conv-%d", i%numConvs)
			_, _, cancel := hub.Subscribe(cid, int64(i%10), WithUserID("user-churn"))
			cancel()
			cancel() // idempotent double cancel
		}
	}()
	go func() {
		defer pubWG.Done()
		time.Sleep(5 * time.Millisecond)
		hub.BroadcastAuthRevoked("user-0")
	}()

	pubWG.Wait()

	// Verify stalled subscriber can be revoked cleanly even with a full channel buffer.
	if n := hub.BroadcastAuthRevoked("user-stalled"); n != 1 {
		t.Fatalf("expected 1 stalled subscriber disconnected, got %d", n)
	}

	// Revoke remaining users so any subscribers that dropped frames under load exit cleanly.
	for u := 1; u < numUsers; u++ {
		hub.BroadcastAuthRevoked(fmt.Sprintf("user-%d", u))
	}
	wg.Wait()

	// Verify exact final sequence number per conversation and zero leaked subscribers.
	for c := 0; c < numConvs; c++ {
		convID := fmt.Sprintf("conv-%d", c)
		if got := hub.LastSeq(convID); got != expectedPerSeq {
			t.Fatalf("conv %s: LastSeq = %d, want %d", convID, got, expectedPerSeq)
		}
		if got := hub.ActiveSubscribers(convID); got != 0 {
			t.Fatalf("conv %s: ActiveSubscribers = %d, want 0", convID, got)
		}
		if got := hub.BufferBytes(convID); got <= 0 || got > hub.MaxBufferBytes() {
			t.Fatalf("conv %s: BufferBytes = %d out of (0, %d]", convID, got, hub.MaxBufferBytes())
		}
	}
	if totalReceived.Load() == 0 {
		t.Fatalf("expected subscribers to receive published events")
	}
}

func TestHub_PerStreamLockIndependence(t *testing.T) {
	hub := NewHub(DefaultReplayBufferBytes)
	stA := hub.getOrCreateStream("conv-lock-a")

	// Hold conv-lock-a's per-stream lock and prove operations on conv-lock-b do not block.
	stA.mu.Lock()
	defer stA.mu.Unlock()

	done := make(chan struct{})
	go func() {
		defer close(done)
		_, ch, cancel := hub.Subscribe("conv-lock-b", 0)
		defer cancel()
		ev := hub.Publish("conv-lock-b", "text_delta", map[string]string{"delta": "ok"})
		got := <-ch
		if got.Seq != ev.Seq || got.ConversationID != "conv-lock-b" {
			t.Errorf("unexpected event on conv-lock-b: %+v", got)
		}
		if hub.LastSeq("conv-lock-b") != 1 {
			t.Errorf("expected LastSeq(conv-lock-b)=1, got %d", hub.LastSeq("conv-lock-b"))
		}
	}()

	select {
	case <-done:
	case <-time.After(1 * time.Second):
		t.Fatalf("operations on conv-lock-b blocked while conv-lock-a lock was held")
	}
}
