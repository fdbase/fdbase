package bridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

// wsRPCFrame is the shared internal JSON-RPC 2.0 WebSocket frame used by both
// ReverseWSHub (channel plugins) and ComputeNodeWSHub (compute nodes).
type wsRPCFrame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *wsRPCError     `json:"error,omitempty"`
}

type wsRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// wsRPCSession encapsulates bidirectional JSON-RPC 2.0 multiplexing, ping/stale liveness,
// non-blocking outbound queueing, and clean teardown over a WebSocket connection.
type wsRPCSession struct {
	conn         *websocket.Conn
	sendCh       chan wsRPCFrame
	doneCh       chan struct{}
	closeOnce    sync.Once
	connectedAt       time.Time
	lastSeenNS        atomic.Int64
	lastPongNS        atomic.Int64
	pongRefreshesSeen bool
	reqSeq            atomic.Int64
	idPrefix     string
	errClosed    error
	errQueueFull error

	pendingMu sync.Mutex
	pending   map[string]chan wsRPCFrame
}

func newWSRPCSession(conn *websocket.Conn, queueSize int, errClosed, errQueueFull error) *wsRPCSession {
	s := &wsRPCSession{
		conn:         conn,
		sendCh:       make(chan wsRPCFrame, queueSize),
		doneCh:       make(chan struct{}),
		connectedAt:  time.Now().UTC(),
		idPrefix:     uuid.NewString()[:8],
		errClosed:    errClosed,
		errQueueFull: errQueueFull,
		pending:      make(map[string]chan wsRPCFrame),
	}
	s.touch()
	s.touchPong()
	return s
}

func (s *wsRPCSession) touch() {
	s.lastSeenNS.Store(time.Now().UTC().UnixNano())
}

func (s *wsRPCSession) lastSeen() time.Time {
	return time.Unix(0, s.lastSeenNS.Load()).UTC()
}

func (s *wsRPCSession) touchPong() {
	now := time.Now().UTC().UnixNano()
	s.lastPongNS.Store(now)
	if s.pongRefreshesSeen {
		s.lastSeenNS.Store(now)
	}
}

func (s *wsRPCSession) lastPong() time.Time {
	return time.Unix(0, s.lastPongNS.Load()).UTC()
}

func (s *wsRPCSession) closeNow(onClose func()) {
	s.closeOnce.Do(func() {
		close(s.doneCh)
		_ = s.conn.CloseNow()

		s.pendingMu.Lock()
		for k, ch := range s.pending {
			close(ch)
			delete(s.pending, k)
		}
		s.pendingMu.Unlock()

		if onClose != nil {
			onClose()
		}
	})
}

func (s *wsRPCSession) close(code websocket.StatusCode, reason string, onClose func()) {
	s.closeOnce.Do(func() {
		close(s.doneCh)
		_ = s.conn.Close(code, reason)

		s.pendingMu.Lock()
		for k, ch := range s.pending {
			close(ch)
			delete(s.pending, k)
		}
		s.pendingMu.Unlock()

		if onClose != nil {
			onClose()
		}
	})
}

func (s *wsRPCSession) enqueue(ctx context.Context, frame wsRPCFrame) error {
	select {
	case <-s.doneCh:
		return s.errClosed
	default:
	}
	select {
	case s.sendCh <- frame:
		return nil
	case <-s.doneCh:
		return s.errClosed
	case <-ctx.Done():
		return ctx.Err()
	default:
		return s.errQueueFull
	}
}

func (s *wsRPCSession) resolvePending(frame wsRPCFrame) bool {
	key := canonicalWSRPCID(frame.ID)
	s.pendingMu.Lock()
	ch, ok := s.pending[key]
	if ok {
		delete(s.pending, key)
	}
	s.pendingMu.Unlock()
	if ok {
		ch <- frame
		close(ch)
	}
	return ok
}

func (s *wsRPCSession) callRPC(ctx context.Context, method string, params any, timeoutErr error) (json.RawMessage, *wsRPCError, error) {
	seq := s.reqSeq.Add(1)
	var idBuf [40]byte
	b := append(idBuf[:0], '"', 's', 'r', 'v', '-')
	b = strconv.AppendInt(b, seq, 10)
	b = append(b, '-')
	b = append(b, s.idPrefix...)
	b = append(b, '"')
	idRaw := make(json.RawMessage, len(b))
	copy(idRaw, b)
	var keyBuf [42]byte
	kb := append(keyBuf[:0], 's', ':')
	kb = append(kb, b[1:len(b)-1]...)
	key := string(kb)

	var paramsRaw json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return nil, nil, fmt.Errorf("bridge: marshal %s params: %w", method, err)
		}
		paramsRaw = b
	} else {
		paramsRaw = json.RawMessage("{}")
	}

	respCh := make(chan wsRPCFrame, 1)
	s.pendingMu.Lock()
	select {
	case <-s.doneCh:
		s.pendingMu.Unlock()
		return nil, nil, s.errClosed
	default:
		s.pending[key] = respCh
	}
	s.pendingMu.Unlock()

	if err := s.enqueue(ctx, wsRPCFrame{
		JSONRPC: JSONRPCVersion,
		ID:      idRaw,
		Method:  method,
		Params:  paramsRaw,
	}); err != nil {
		s.pendingMu.Lock()
		delete(s.pending, key)
		s.pendingMu.Unlock()
		return nil, nil, err
	}

	select {
	case resp, ok := <-respCh:
		if !ok {
			return nil, nil, s.errClosed
		}
		if resp.Error != nil {
			return nil, resp.Error, nil
		}
		return resp.Result, nil, nil
	case <-s.doneCh:
		return nil, nil, s.errClosed
	case <-ctx.Done():
		s.pendingMu.Lock()
		delete(s.pending, key)
		s.pendingMu.Unlock()
		if timeoutErr != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, nil, fmt.Errorf("%w: %s", timeoutErr, method)
		}
		return nil, nil, ctx.Err()
	}
}

// serve runs the writer, ping/stale liveness, and reader loops until the connection ends.
func (s *wsRPCSession) serve(
	parentCtx context.Context,
	pingInterval, staleTimeout, writeTimeout time.Duration,
	onFrame func(ctx context.Context, frame wsRPCFrame),
	onClose func(),
) (disconnectReason string, readErr error) {
	var reasonMu sync.Mutex
	disconnectReason = "connection ended"
	setReason := func(r string) {
		reasonMu.Lock()
		disconnectReason = r
		reasonMu.Unlock()
	}
	getReason := func() string {
		reasonMu.Lock()
		defer reasonMu.Unlock()
		return disconnectReason
	}

	loopCtx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	var wg sync.WaitGroup
	wg.Add(2)

	// Writer goroutine.
	go func() {
		defer wg.Done()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-s.doneCh:
				return
			case frame := <-s.sendCh:
				raw, err := json.Marshal(frame)
				if err != nil {
					continue
				}
				wctx, wcancel := context.WithTimeout(loopCtx, writeTimeout)
				err = s.conn.Write(wctx, websocket.MessageText, raw)
				wcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	// Liveness ping & stale-timeout goroutine.
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(pingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-s.doneCh:
				return
			case <-ticker.C:
				if time.Since(s.lastSeen()) > staleTimeout {
					setReason("stale timeout exceeded")
					cancel()
					s.closeNow(onClose)
					return
				}
				pingTimeout := writeTimeout
				if staleTimeout < pingTimeout {
					pingTimeout = staleTimeout
				}
				pctx, pcancel := context.WithTimeout(loopCtx, pingTimeout)
				err := s.conn.Ping(pctx)
				pcancel()
				if err != nil {
					setReason("ping failed")
					cancel()
					s.closeNow(onClose)
					return
				}
				// Track transport-level Pong separately from app-level heartbeat/frame activity.
				s.touchPong()
			}
		}
	}()

	// Reader loop.
	for {
		msgType, data, err := s.conn.Read(loopCtx)
		if err != nil {
			readErr = err
			break
		}
		s.touch()
		if msgType != websocket.MessageText && msgType != websocket.MessageBinary {
			continue
		}
		var frame wsRPCFrame
		if err := json.Unmarshal(data, &frame); err != nil {
			_ = s.enqueue(loopCtx, wsRPCFrame{
				JSONRPC: JSONRPCVersion,
				Error:   &wsRPCError{Code: rpcCodeParseError, Message: "parse error: " + err.Error()},
			})
			continue
		}
		onFrame(loopCtx, frame)
	}

	cancel()
	reason := getReason()
	s.close(websocket.StatusNormalClosure, reason, onClose)
	wg.Wait()

	if errors.Is(readErr, context.Canceled) ||
		websocket.CloseStatus(readErr) == websocket.StatusNormalClosure ||
		websocket.CloseStatus(readErr) == websocket.StatusGoingAway {
		return reason, nil
	}
	return reason, readErr
}

func hasRPCID(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}

func canonicalWSRPCID(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return "r:"
	}
	if len(trimmed) >= 2 && trimmed[0] == '"' && trimmed[len(trimmed)-1] == '"' {
		inner := trimmed[1 : len(trimmed)-1]
		if bytes.IndexByte(inner, '\\') == -1 {
			var buf [64]byte
			if len(inner)+2 <= len(buf) {
				buf[0] = 's'
				buf[1] = ':'
				copy(buf[2:], inner)
				return string(buf[:2+len(inner)])
			}
			return "s:" + string(inner)
		}
		var s string
		if json.Unmarshal(trimmed, &s) == nil {
			return "s:" + s
		}
	}
	if trimmed[0] == '-' || (trimmed[0] >= '0' && trimmed[0] <= '9') {
		if n, ok := parseASCIIInt64(trimmed); ok {
			var buf [24]byte
			buf[0] = 'n'
			buf[1] = ':'
			out := strconv.AppendInt(buf[:2], n, 10)
			return string(out)
		}
	}
	return "r:" + string(trimmed)
}

func parseASCIIInt64(b []byte) (int64, bool) {
	if len(b) == 0 {
		return 0, false
	}
	i := 0
	neg := false
	if b[0] == '-' {
		neg = true
		i = 1
		if i >= len(b) {
			return 0, false
		}
	}
	var n uint64
	const maxPos = uint64(1<<63 - 1)
	const maxNeg = uint64(1 << 63)
	limit := maxPos
	if neg {
		limit = maxNeg
	}
	for ; i < len(b); i++ {
		c := b[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		d := uint64(c - '0')
		if n > (limit-d)/10 {
			return 0, false
		}
		n = n*10 + d
	}
	if neg {
		if n == maxNeg {
			return -1 << 63, true
		}
		return -int64(n), true
	}
	return int64(n), true
}
