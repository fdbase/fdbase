package auth

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	// AuthEventRevoked is sent on GET /api/v1/auth/events when a user's entire auth state is revoked.
	AuthEventRevoked = "auth_revoked"
	// AuthEventSessionRevoked is sent on GET /api/v1/auth/events when a specific session is revoked.
	AuthEventSessionRevoked = "session_revoked"
)

// AuthControlEvent is a lightweight SSE frame delivered on /api/v1/auth/events.
type AuthControlEvent struct {
	Type      string          `json:"type"`
	Timestamp time.Time       `json:"timestamp"`
	Data      json.RawMessage `json:"data"`
}

type authEventSub struct {
	userID    string
	sessionID string
	ch        chan AuthControlEvent
	closed    bool
}

// EventHub manages lightweight per-user/per-session control-plane SSE streams (`GET /api/v1/auth/events`)
// so every Web/Desktop view receives instant kickout notifications even when not viewing a conversation.
type EventHub struct {
	heartbeat time.Duration

	mu       sync.Mutex
	userSubs map[string]map[*authEventSub]struct{}
}

// NewEventHub initializes an Auth EventHub.
func NewEventHub() *EventHub {
	return &EventHub{
		heartbeat: 20 * time.Second,
		userSubs:  make(map[string]map[*authEventSub]struct{}),
	}
}

// Subscribe registers a live control-plane SSE subscriber for (userID, sessionID).
func (h *EventHub) Subscribe(userID, sessionID string) (<-chan AuthControlEvent, func()) {
	sub := &authEventSub{
		userID:    strings.TrimSpace(userID),
		sessionID: strings.TrimSpace(sessionID),
		ch:        make(chan AuthControlEvent, 8),
	}
	h.mu.Lock()
	if sub.userID != "" {
		if h.userSubs[sub.userID] == nil {
			h.userSubs[sub.userID] = make(map[*authEventSub]struct{})
		}
		h.userSubs[sub.userID][sub] = struct{}{}
	}
	h.mu.Unlock()

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			h.mu.Lock()
			if set := h.userSubs[sub.userID]; set != nil {
				delete(set, sub)
				if len(set) == 0 {
					delete(h.userSubs, sub.userID)
				}
			}
			if !sub.closed {
				sub.closed = true
				close(sub.ch)
			}
			h.mu.Unlock()
		})
	}
	return sub.ch, cancel
}

// BroadcastAuthRevoked delivers `event: auth_revoked` to every active stream for userID and closes them.
func (h *EventHub) BroadcastAuthRevoked(userID, reason string) int {
	if h == nil {
		return 0
	}
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return 0
	}
	if strings.TrimSpace(reason) == "" {
		reason = "auth_revoked"
	}
	raw, _ := json.Marshal(map[string]string{
		"user_id": userID,
		"reason":  reason,
	})
	ev := AuthControlEvent{
		Type:      AuthEventRevoked,
		Timestamp: time.Now().UTC(),
		Data:      raw,
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	set := h.userSubs[userID]
	if len(set) == 0 {
		return 0
	}
	count := 0
	for sub := range set {
		delete(set, sub)
		if sub.closed {
			continue
		}
		deliverControlEventLocked(sub, ev)
		sub.closed = true
		close(sub.ch)
		count++
	}
	delete(h.userSubs, userID)
	return count
}

// BroadcastSessionRevoked delivers `event: session_revoked` to streams matching sessionID (or all
// sibling streams when excludeSessionID is set) and closes them.
func (h *EventHub) BroadcastSessionRevoked(userID, targetSessionID, excludeSessionID, reason string) int {
	if h == nil {
		return 0
	}
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return 0
	}
	targetSessionID = strings.TrimSpace(targetSessionID)
	excludeSessionID = strings.TrimSpace(excludeSessionID)
	if strings.TrimSpace(reason) == "" {
		reason = "session_revoked"
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	set := h.userSubs[userID]
	if len(set) == 0 {
		return 0
	}
	count := 0
	for sub := range set {
		if sub.closed {
			delete(set, sub)
			continue
		}
		if targetSessionID != "" && sub.sessionID != targetSessionID {
			continue
		}
		if excludeSessionID != "" && sub.sessionID == excludeSessionID {
			continue
		}
		raw, _ := json.Marshal(map[string]string{
			"user_id":    userID,
			"session_id": sub.sessionID,
			"reason":     reason,
		})
		ev := AuthControlEvent{
			Type:      AuthEventSessionRevoked,
			Timestamp: time.Now().UTC(),
			Data:      raw,
		}
		delete(set, sub)
		deliverControlEventLocked(sub, ev)
		sub.closed = true
		close(sub.ch)
		count++
	}
	if len(set) == 0 {
		delete(h.userSubs, userID)
	}
	return count
}

func deliverControlEventLocked(sub *authEventSub, ev AuthControlEvent) {
	select {
	case sub.ch <- ev:
	default:
		select {
		case <-sub.ch:
		default:
		}
		select {
		case sub.ch <- ev:
		default:
		}
	}
}

// ServeSSE serves the lightweight per-user control-plane SSE stream until disconnect or revocation.
func (h *EventHub) ServeSSE(w http.ResponseWriter, r *http.Request, userID, sessionID string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	ch, cancel := h.Subscribe(userID, sessionID)
	defer cancel()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	// Emit immediate ready comment so clients know the stream is established.
	_, _ = fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()

	ticker := time.NewTicker(h.heartbeat)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				return
			}
			if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, ev.Data); err != nil {
				return
			}
			flusher.Flush()
			if ev.Type == AuthEventRevoked || ev.Type == AuthEventSessionRevoked {
				return
			}
		}
	}
}
