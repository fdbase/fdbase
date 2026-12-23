package conversations

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultReplayBufferBytes bounds each conversation's SSE replay buffer to 256 KiB.
	DefaultReplayBufferBytes = 256 * 1024

	// DefaultSubscriberQueueSize is the buffered channel capacity per live SSE subscriber.
	DefaultSubscriberQueueSize = 64

	// DefaultSSEHeartbeatInterval is the keep-alive comment interval for SSE streams.
	DefaultSSEHeartbeatInterval = 15 * time.Second
)

type bufferedEvent struct {
	event StreamEvent
	bytes int
}

type convStream struct {
	mu       sync.Mutex // protects seq, buf, bufBytes, subs, and subscriber lifecycle for this conversation
	seq      int64
	buf      []bufferedEvent
	bufBytes int
	subs     map[*subscriber]struct{}
}

type subscriber struct {
	convID string
	userID string
	stream *convStream
	ch     chan StreamEvent
	closed bool // protected by stream.mu
}

// SubscribeOption configures a Hub.Subscribe call.
type SubscribeOption func(*subscribeConfig)

type subscribeConfig struct {
	userID string
}

// WithUserID associates an SSE subscription with a user ID so BroadcastAuthRevoked(userID)
// can immediately deliver event: auth_revoked and close the stream.
func WithUserID(userID string) SubscribeOption {
	return func(cfg *subscribeConfig) {
		cfg.userID = strings.TrimSpace(userID)
	}
}

// Hub is the in-process SSE event broadcast center maintaining per-conversation
// monotonic sequence numbers, a 256 KB ring replay buffer for Last-Event-ID resumption,
// and user-indexed active stream tracking for immediate auth_revoked kickout.
//
// Locking discipline (no nested locks anywhere):
//   - mu (sync.RWMutex) ONLY protects lookups/insertions on the streams map.
//   - convStream.mu (sync.Mutex) protects per-conversation seq, replay buffer, subscribers, and channel sends/closes.
//   - userMu (sync.Mutex) ONLY protects the userSubs index map.
type Hub struct {
	maxBufferBytes int
	heartbeat      time.Duration

	mu      sync.RWMutex
	streams map[string]*convStream

	userMu   sync.Mutex
	userSubs map[string]map[*subscriber]struct{}
}

// NewHub initializes a Hub with maxBufferBytes per conversation (defaults to 256 KiB).
func NewHub(maxBufferBytes int) *Hub {
	if maxBufferBytes <= 0 {
		maxBufferBytes = DefaultReplayBufferBytes
	}
	return &Hub{
		maxBufferBytes: maxBufferBytes,
		heartbeat:      DefaultSSEHeartbeatInterval,
		streams:        make(map[string]*convStream),
		userSubs:       make(map[string]map[*subscriber]struct{}),
	}
}

// MaxBufferBytes returns the configured per-conversation replay buffer ceiling in bytes.
func (h *Hub) MaxBufferBytes() int {
	return h.maxBufferBytes
}

// Publish allocates the next monotonic seq for convID, appends the event to the 256 KB
// replay buffer (evicting oldest entries when over budget), and fans out to live subscribers.
func (h *Hub) Publish(convID, eventType string, payload any) StreamEvent {
	var raw json.RawMessage
	switch v := payload.(type) {
	case nil:
		raw = json.RawMessage(`{}`)
	case json.RawMessage:
		if len(v) == 0 {
			raw = json.RawMessage(`{}`)
		} else {
			raw = append(json.RawMessage(nil), v...)
		}
	case []byte:
		if len(v) == 0 {
			raw = json.RawMessage(`{}`)
		} else {
			raw = append(json.RawMessage(nil), v...)
		}
	default:
		b, err := json.Marshal(v)
		if err != nil {
			raw = json.RawMessage(`{}`)
		} else {
			raw = b
		}
	}

	st := h.getOrCreateStream(convID)

	st.mu.Lock()
	st.seq++
	ev := StreamEvent{
		Seq:            st.seq,
		ConversationID: convID,
		Type:           eventType,
		Timestamp:      time.Now().UTC(),
		Data:           raw,
	}

	evBytes := estimateEventBytes(ev)
	if evBytes <= h.maxBufferBytes {
		for len(st.buf) > 0 && st.bufBytes+evBytes > h.maxBufferBytes {
			st.bufBytes -= st.buf[0].bytes
			st.buf = st.buf[1:]
		}
		// Compact backing array when leading space accumulates.
		if cap(st.buf) > 64 && len(st.buf)*2 < cap(st.buf) {
			compacted := make([]bufferedEvent, len(st.buf), len(st.buf)+16)
			copy(compacted, st.buf)
			st.buf = compacted
		}
		st.buf = append(st.buf, bufferedEvent{event: ev, bytes: evBytes})
		st.bufBytes += evBytes
	} else {
		// Oversized single event exceeds the entire ring budget: flush stale replay entries
		// so subscribers don't see pre-gap stale events, while still delivering live.
		st.buf = nil
		st.bufBytes = 0
	}

	for sub := range st.subs {
		if sub.closed {
			continue
		}
		select {
		case sub.ch <- ev:
		default:
			// Slow subscribers recover via Last-Event-ID replay buffer.
		}
	}
	st.mu.Unlock()

	return ev
}

// Subscribe returns buffered events with Seq > lastEventID plus a live event channel
// and an idempotent unsubscribe callback. Pass WithUserID(userID) to enable user-targeted
// BroadcastAuthRevoked disconnection.
func (h *Hub) Subscribe(convID string, lastEventID int64, opts ...SubscribeOption) ([]StreamEvent, <-chan StreamEvent, func()) {
	var cfg subscribeConfig
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}

	st := h.getOrCreateStream(convID)
	sub := &subscriber{
		convID: convID,
		userID: cfg.userID,
		stream: st,
		ch:     make(chan StreamEvent, DefaultSubscriberQueueSize),
	}

	st.mu.Lock()
	missed := make([]StreamEvent, 0)
	for _, item := range st.buf {
		if item.event.Seq > lastEventID {
			missed = append(missed, item.event)
		}
	}
	st.subs[sub] = struct{}{}
	st.mu.Unlock()

	if sub.userID != "" {
		h.userMu.Lock()
		if h.userSubs[sub.userID] == nil {
			h.userSubs[sub.userID] = make(map[*subscriber]struct{})
		}
		h.userSubs[sub.userID][sub] = struct{}{}
		h.userMu.Unlock()
	}

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			if sub.userID != "" {
				h.userMu.Lock()
				if set := h.userSubs[sub.userID]; set != nil {
					delete(set, sub)
					if len(set) == 0 {
						delete(h.userSubs, sub.userID)
					}
				}
				h.userMu.Unlock()
			}

			st.mu.Lock()
			delete(st.subs, sub)
			if !sub.closed {
				sub.closed = true
				close(sub.ch)
			}
			st.mu.Unlock()
		})
	}

	return missed, sub.ch, cancel
}

// SubscribeWithUser is a convenience wrapper around Subscribe(..., WithUserID(userID)).
func (h *Hub) SubscribeWithUser(convID, userID string, lastEventID int64) ([]StreamEvent, <-chan StreamEvent, func()) {
	return h.Subscribe(convID, lastEventID, WithUserID(userID))
}

// BroadcastAuthRevoked immediately delivers an `event: auth_revoked` frame to every active
// SSE subscription belonging to userID and closes those streams so frontends log out cleanly
// without entering a 401 reconnect loop. Returns the number of streams disconnected.
func (h *Hub) BroadcastAuthRevoked(userID string) int {
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return 0
	}

	payload, _ := json.Marshal(map[string]string{
		"user_id": userID,
		"reason":  "auth_revoked",
	})
	now := time.Now().UTC()

	h.userMu.Lock()
	subsMap := h.userSubs[userID]
	if len(subsMap) == 0 {
		h.userMu.Unlock()
		return 0
	}
	delete(h.userSubs, userID)
	h.userMu.Unlock()

	disconnected := 0
	for sub := range subsMap {
		st := sub.stream
		st.mu.Lock()
		if sub.closed {
			st.mu.Unlock()
			continue
		}
		delete(st.subs, sub)
		seq := st.seq

		revokedEv := StreamEvent{
			Seq:            seq,
			ConversationID: sub.convID,
			Type:           EventAuthRevoked,
			Timestamp:      now,
			Data:           payload,
		}

		// Guarantee delivery of auth_revoked even if the subscriber buffer is full.
		select {
		case sub.ch <- revokedEv:
		default:
			select {
			case <-sub.ch:
			default:
			}
			select {
			case sub.ch <- revokedEv:
			default:
			}
		}

		sub.closed = true
		close(sub.ch)
		disconnected++
		st.mu.Unlock()
	}
	return disconnected
}

// LastSeq returns the highest published SSE sequence number for convID (0 if none).
func (h *Hub) LastSeq(convID string) int64 {
	st := h.getStream(convID)
	if st == nil {
		return 0
	}
	st.mu.Lock()
	seq := st.seq
	st.mu.Unlock()
	return seq
}

// BufferBytes returns the current byte size of convID's replay ring buffer.
func (h *Hub) BufferBytes(convID string) int {
	st := h.getStream(convID)
	if st == nil {
		return 0
	}
	st.mu.Lock()
	n := st.bufBytes
	st.mu.Unlock()
	return n
}

// ActiveSubscribers returns the number of live SSE subscribers attached to convID.
func (h *Hub) ActiveSubscribers(convID string) int {
	st := h.getStream(convID)
	if st == nil {
		return 0
	}
	st.mu.Lock()
	n := len(st.subs)
	st.mu.Unlock()
	return n
}

// ParseLastEventID parses an SSE Last-Event-ID header or query value (non-negative int64).
func ParseLastEventID(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

// WriteSSEEvent serializes a single StreamEvent in standard Server-Sent Events wire format.
func WriteSSEEvent(w io.Writer, ev StreamEvent) error {
	payload, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", ev.Seq, ev.Type, payload)
	return err
}

// ServeSSE streams missed replay events (based on Last-Event-ID header or after_seq query param)
// followed by live events for convID until client disconnect or auth_revoked termination.
func (h *Hub) ServeSSE(w http.ResponseWriter, r *http.Request, convID, userID string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	lastEventID := ParseLastEventID(r.Header.Get("Last-Event-ID"))
	if lastEventID == 0 {
		lastEventID = ParseLastEventID(r.URL.Query().Get("after_seq"))
	}

	missed, ch, cancel := h.Subscribe(convID, lastEventID, WithUserID(userID))
	defer cancel()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	// Flush headers immediately so clients receive SSE readiness without waiting for the first event.
	flusher.Flush()

	for _, ev := range missed {
		if err := WriteSSEEvent(w, ev); err != nil {
			return
		}
		flusher.Flush()
	}

	heartbeat := time.NewTicker(h.heartbeat)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				return
			}
			if err := WriteSSEEvent(w, ev); err != nil {
				return
			}
			flusher.Flush()
			if ev.Type == EventAuthRevoked {
				return
			}
		}
	}
}

func (h *Hub) getStream(convID string) *convStream {
	h.mu.RLock()
	st := h.streams[convID]
	h.mu.RUnlock()
	return st
}

func (h *Hub) getOrCreateStream(convID string) *convStream {
	h.mu.RLock()
	st := h.streams[convID]
	h.mu.RUnlock()
	if st != nil {
		return st
	}

	h.mu.Lock()
	st = h.streams[convID]
	if st == nil {
		st = &convStream{
			subs: make(map[*subscriber]struct{}),
		}
		h.streams[convID] = st
	}
	h.mu.Unlock()
	return st
}

func estimateEventBytes(ev StreamEvent) int {
	// Account for SSE envelope overhead (seq, conversation_id, type, timestamp, framing).
	return len(ev.Data) + len(ev.Type) + len(ev.ConversationID) + 96
}
