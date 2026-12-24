package wire

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	// HeaderWireSession identifies an active Streamable HTTP wire v2 full-duplex session.
	HeaderWireSession = "X-FDBase-Wire-Session"

	defaultHTTPInboundQueueSize  = 128
	defaultMaxHTTPStreamSessions = 256
	defaultMaxHTTPQueuedBytes    = 32 << 20 // 32 MiB per-session buffered inbound cap
	sseEventFrame                = "frame"
	sseEventPing                 = "ping"
)

var (
	errHTTPStreamQueueFull = errors.New("wire/http: session inbound queue byte limit exceeded")

	sseFramePrefix     = []byte("event: frame\ndata: ")
	ssePingFrame       = []byte("event: ping\ndata: {}\n\n")
	sseEventPrefix     = []byte("event:")
	sseDataPrefix      = []byte("data:")
	sseEventFrameBytes = []byte(sseEventFrame)
	sseEventPingBytes  = []byte(sseEventPing)
	sseDoubleNL        = []byte("\n\n")
	httpAcceptedBody   = []byte(`{"ok":true}`)
	jsonContentTypeVal = []string{"application/json"}

	sseDoneChPool = sync.Pool{
		New: func() any {
			return make(chan error, 1)
		},
	}

	sseTimerPool = sync.Pool{
		New: func() any {
			t := time.NewTimer(time.Hour)
			if !t.Stop() {
				select {
				case <-t.C:
				default:
				}
			}
			return t
		},
	}
)

func acquireSSETimer(d time.Duration) *time.Timer {
	t := sseTimerPool.Get().(*time.Timer)
	t.Reset(d)
	return t
}

func releaseSSETimer(t *time.Timer) {
	if !t.Stop() {
		select {
		case <-t.C:
		default:
		}
	}
	sseTimerPool.Put(t)
}

type sseOutboundItem struct {
	event   string
	payload []byte
	done    chan error
}

// httpStreamServerTransport implements full-duplex Framed JSON-RPC 2.0 over Streamable HTTP:
// - Host -> Plugin frames flow over the long-lived GET Server-Sent Events (SSE) stream.
// - Plugin -> Host frames arrive via authenticated POST requests bearing X-FDBase-Wire-Session.
// - Ping() writes an SSE ping event and flushes, enabling Peer.pingLoop liveness/stale checks.
type httpStreamServerTransport struct {
	sessionID      string
	authPinnedSlug string // Slug returned by WSAuthFunc at GET handshake (empty when auth returned "", nil).
	pinnedSlug     string // Effective fallback slug from auth or PeerOptions.PinnedSlug/PluginSlug.
	hasTokenHash   bool
	tokenHash      [32]byte
	maxBytes       uint32
	writeTimeout   time.Duration
	maxQueuedBytes int64
	queuedBytes    atomic.Int64

	peer atomic.Pointer[Peer]

	inboundCh  chan []byte
	outboundCh chan sseOutboundItem
	closed     chan struct{}
	closeOnce  sync.Once
}

func newHTTPStreamServerTransport(sessionID, pinnedSlug string, maxBytes uint32, writeTimeout time.Duration) *httpStreamServerTransport {
	if maxBytes == 0 {
		maxBytes = DefaultMaxFrameBytes
	}
	if writeTimeout <= 0 {
		writeTimeout = defaultWriteTimeout
	}
	maxQueued := int64(defaultMaxHTTPQueuedBytes)
	if int64(maxBytes) > maxQueued {
		maxQueued = int64(maxBytes)
	}
	trimmedPinned := strings.TrimSpace(pinnedSlug)
	return &httpStreamServerTransport{
		sessionID:      sessionID,
		authPinnedSlug: trimmedPinned,
		pinnedSlug:     trimmedPinned,
		maxBytes:       maxBytes,
		writeTimeout:   writeTimeout,
		maxQueuedBytes: maxQueued,
		inboundCh:      make(chan []byte, defaultHTTPInboundQueueSize),
		outboundCh:     make(chan sseOutboundItem, defaultHTTPInboundQueueSize),
		closed:         make(chan struct{}),
	}
}

func (t *httpStreamServerTransport) setPeer(p *Peer) {
	t.peer.Store(p)
}

func (t *httpStreamServerTransport) setTokenBinding(token string) {
	tok := strings.TrimSpace(token)
	if tok == "" {
		return
	}
	t.tokenHash = sha256.Sum256([]byte(tok))
	t.hasTokenHash = true
}

func (t *httpStreamServerTransport) effectivePinnedSlug() string {
	if p := t.peer.Load(); p != nil {
		if ps := strings.TrimSpace(p.PinnedSlug()); ps != "" {
			return ps
		}
		if ps := strings.TrimSpace(p.PluginSlug()); ps != "" {
			return ps
		}
	}
	return t.pinnedSlug
}

func (t *httpStreamServerTransport) Kind() extsdk.TransportType {
	return extsdk.TransportStreamableHTTP
}

func (t *httpStreamServerTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case data := <-t.inboundCh:
		t.queuedBytes.Add(-int64(len(data)))
		return data, nil
	case <-t.closed:
		return nil, io.EOF
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (t *httpStreamServerTransport) WriteFrame(ctx context.Context, payload []byte) error {
	if uint32(len(payload)) > t.maxBytes {
		return fmt.Errorf("wire/http: frame exceeds max bytes (%d > %d)", len(payload), t.maxBytes)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return t.sendSSE(ctx, sseEventFrame, payload)
}

// WriteFrameDeadline implements deadlineWriter so Peer.writerLoop avoids allocating
// a per-frame context.WithTimeout on the Streamable HTTP SSE hot path.
func (t *httpStreamServerTransport) WriteFrameDeadline(deadline time.Time, payload []byte) error {
	if uint32(len(payload)) > t.maxBytes {
		return fmt.Errorf("wire/http: frame exceeds max bytes (%d > %d)", len(payload), t.maxBytes)
	}
	return t.sendSSEDeadline(deadline, sseEventFrame, payload)
}

func (t *httpStreamServerTransport) Ping(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	return t.sendSSE(ctx, sseEventPing, nil)
}

func (t *httpStreamServerTransport) sendSSE(ctx context.Context, event string, payload []byte) error {
	done := sseDoneChPool.Get().(chan error)
	item := sseOutboundItem{event: event, payload: payload, done: done}
	select {
	case t.outboundCh <- item:
	case <-t.closed:
		sseDoneChPool.Put(done)
		return ErrPeerClosed
	case <-ctx.Done():
		sseDoneChPool.Put(done)
		return ctx.Err()
	}
	select {
	case err := <-done:
		sseDoneChPool.Put(done)
		return err
	case <-t.closed:
		return ErrPeerClosed
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (t *httpStreamServerTransport) sendSSEDeadline(deadline time.Time, event string, payload []byte) error {
	done := sseDoneChPool.Get().(chan error)
	item := sseOutboundItem{event: event, payload: payload, done: done}

	// Fast path: non-blocking enqueue when outboundCh has capacity and transport is open.
	select {
	case <-t.closed:
		sseDoneChPool.Put(done)
		return ErrPeerClosed
	default:
	}

	var timer *time.Timer
	var timeoutCh <-chan time.Time
	ensureTimer := func() error {
		if deadline.IsZero() || timer != nil {
			return nil
		}
		rem := time.Until(deadline)
		if rem <= 0 {
			return context.DeadlineExceeded
		}
		timer = acquireSSETimer(rem)
		timeoutCh = timer.C
		return nil
	}
	defer func() {
		if timer != nil {
			releaseSSETimer(timer)
		}
	}()

	select {
	case t.outboundCh <- item:
	default:
		if err := ensureTimer(); err != nil {
			sseDoneChPool.Put(done)
			return err
		}
		select {
		case t.outboundCh <- item:
		case <-t.closed:
			sseDoneChPool.Put(done)
			return ErrPeerClosed
		case <-timeoutCh:
			sseDoneChPool.Put(done)
			return context.DeadlineExceeded
		}
	}

	// Fast path check before arming a timer: if serveSSE is already waiting, done arrives promptly.
	select {
	case err := <-done:
		sseDoneChPool.Put(done)
		return err
	default:
	}

	if err := ensureTimer(); err != nil {
		return err
	}
	select {
	case err := <-done:
		sseDoneChPool.Put(done)
		return err
	case <-t.closed:
		return ErrPeerClosed
	case <-timeoutCh:
		return context.DeadlineExceeded
	}
}

func (t *httpStreamServerTransport) pushInbound(ctx context.Context, payload []byte) error {
	select {
	case <-t.closed:
		return ErrPeerClosed
	default:
	}
	n := int64(len(payload))
	for {
		cur := t.queuedBytes.Load()
		if cur+n > t.maxQueuedBytes {
			return errHTTPStreamQueueFull
		}
		if t.queuedBytes.CompareAndSwap(cur, cur+n) {
			break
		}
	}
	select {
	case t.inboundCh <- payload:
		return nil
	case <-t.closed:
		t.queuedBytes.Add(-n)
		return ErrPeerClosed
	case <-ctx.Done():
		t.queuedBytes.Add(-n)
		return ctx.Err()
	}
}

func (t *httpStreamServerTransport) Close() error {
	t.closeOnce.Do(func() {
		close(t.closed)
	})
	return nil
}

var sseBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 0, 4096)
		return &b
	},
}

func (t *httpStreamServerTransport) serveSSE(ctx context.Context, w http.ResponseWriter, flusher http.Flusher) {
	rc := http.NewResponseController(w)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.closed:
			return
		case item := <-t.outboundCh:
			if t.writeTimeout > 0 {
				_ = rc.SetWriteDeadline(time.Now().Add(t.writeTimeout))
			}
			err := writeSSEEvent(w, flusher, item.event, item.payload)
			if t.writeTimeout > 0 && len(t.outboundCh) == 0 {
				_ = rc.SetWriteDeadline(time.Time{})
			}
			item.done <- err
			if err != nil {
				return
			}
		}
	}
}

func writeSSEEvent(w http.ResponseWriter, flusher http.Flusher, event string, payload []byte) error {
	if event == sseEventPing && len(payload) == 0 {
		if _, err := w.Write(ssePingFrame); err != nil {
			return err
		}
		flusher.Flush()
		return nil
	}

	bp := sseBufPool.Get().(*[]byte)
	buf := (*bp)[:0]
	defer func() {
		if cap(buf) <= 256*1024 {
			*bp = buf[:0]
			sseBufPool.Put(bp)
		}
	}()

	noNewlines := bytes.IndexByte(payload, '\n') < 0 && bytes.IndexByte(payload, '\r') < 0
	if event == sseEventFrame && noNewlines {
		need := len(sseFramePrefix) + len(payload) + len(sseDoubleNL)
		if cap(buf) < need {
			buf = make([]byte, 0, need)
		}
		buf = append(buf, sseFramePrefix...)
		buf = append(buf, payload...)
		buf = append(buf, sseDoubleNL...)
	} else {
		if event != "" {
			buf = append(buf, "event: "...)
			buf = append(buf, event...)
			buf = append(buf, '\n')
		}
		if noNewlines {
			buf = append(buf, "data: "...)
			buf = append(buf, payload...)
			buf = append(buf, sseDoubleNL...)
		} else {
			// Single-pass newline splitting without intermediate ReplaceAll/Split allocations.
			for i := 0; ; {
				lineStart := i
				for i < len(payload) && payload[i] != '\n' && payload[i] != '\r' {
					i++
				}
				buf = append(buf, "data: "...)
				buf = append(buf, payload[lineStart:i]...)
				buf = append(buf, '\n')
				if i >= len(payload) {
					break
				}
				if payload[i] == '\r' && i+1 < len(payload) && payload[i+1] == '\n' {
					i += 2
				} else {
					i++
				}
			}
			buf = append(buf, '\n')
		}
	}

	if _, err := w.Write(buf); err != nil {
		return err
	}
	flusher.Flush()
	return nil
}

type httpStreamRegistry struct {
	hub  *Hub
	auth WSAuthFunc
	opts PeerOptions

	mu       sync.RWMutex
	sessions map[string]*httpStreamServerTransport
}

func newWireSessionID() string {
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	return hex.EncodeToString(raw[:])
}

// HTTPStreamHandler returns an http.Handler serving Streamable HTTP wire v2 sessions onto Hub.
//
// Protocol:
//   - GET  (Accept: text/event-stream): establishes a full-duplex session, responds 200 with
//     `X-FDBase-Wire-Session: <id>`, and streams `host -> plugin` frames as SSE `event: frame`.
//   - POST (X-FDBase-Wire-Session: <id>): delivers a `plugin -> host` JSON-RPC 2.0 frame
//     bounded by PeerOptions.MaxFrameBytes (default 16 MiB), responding 202 Accepted.
//   - DELETE (X-FDBase-Wire-Session: <id>): terminates the session immediately (204 No Content).
func HTTPStreamHandler(hub *Hub, auth WSAuthFunc, opts PeerOptions) http.Handler {
	reg := &httpStreamRegistry{
		hub:      hub,
		auth:     auth,
		opts:     opts,
		sessions: make(map[string]*httpStreamServerTransport),
	}
	return http.HandlerFunc(reg.serveHTTP)
}

func (s *httpStreamRegistry) maxFrameBytes() uint32 {
	if s.opts.MaxFrameBytes > 0 {
		return s.opts.MaxFrameBytes
	}
	return DefaultMaxFrameBytes
}

func (s *httpStreamRegistry) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if s.hub == nil {
		http.Error(w, "wire hub unavailable", http.StatusServiceUnavailable)
		return
	}

	var authedSlug string
	if s.auth != nil {
		slug, err := s.auth(r)
		if err != nil {
			status := http.StatusUnauthorized
			if errors.Is(err, ErrForbidden) {
				status = http.StatusForbidden
			}
			http.Error(w, err.Error(), status)
			return
		}
		authedSlug = strings.TrimSpace(slug)
	}

	switch r.Method {
	case http.MethodGet:
		s.handleSSE(w, r, authedSlug)
	case http.MethodPost:
		s.handlePost(w, r, authedSlug)
	case http.MethodDelete:
		s.handleDelete(w, r, authedSlug)
	default:
		w.Header().Set("Allow", "GET, POST, DELETE")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *httpStreamRegistry) authorizeSession(tr *httpStreamServerTransport, authedSlug string, reqToken string) bool {
	if s.auth == nil {
		return true
	}
	// If WSAuthFunc returned a specific slug at GET, require exact slug match on POST/DELETE
	// (rejecting both different-slug and unpinned callers).
	if tr.authPinnedSlug != "" {
		return authedSlug == tr.authPinnedSlug
	}
	// Otherwise auth returned ("", nil) at GET (e.g. shared/opaque bearer token).
	// Reject any caller presenting a different authenticated slug against opts.PinnedSlug or post-register slug.
	if eff := tr.effectivePinnedSlug(); eff != "" && authedSlug != "" && authedSlug != eff {
		return false
	}
	// Enforce exact token binding from GET so no other unpinned caller can hijack the session,
	// while the legitimate holder of the same token continues to work with opts.PinnedSlug and post-register slugs.
	if tr.hasTokenHash {
		tok := strings.TrimSpace(reqToken)
		if tok == "" {
			return false
		}
		var got [32]byte
		if len(tok) <= 256 {
			var stackBuf [256]byte
			n := copy(stackBuf[:], tok)
			got = sha256.Sum256(stackBuf[:n])
		} else {
			got = sha256.Sum256([]byte(tok))
		}
		if subtle.ConstantTimeCompare(tr.tokenHash[:], got[:]) != 1 {
			return false
		}
	}
	return true
}

func (s *httpStreamRegistry) handleSSE(w http.ResponseWriter, r *http.Request, authedSlug string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	peerOpts := s.opts
	if peerOpts.PingInterval == 0 {
		peerOpts.PingInterval = defaultWSPingInterval
	}
	if peerOpts.StaleTimeout == 0 {
		peerOpts.StaleTimeout = defaultWSStaleTimeout
	}
	if authedSlug != "" {
		peerOpts.PinnedSlug = authedSlug
	}
	initialPinned := strings.TrimSpace(peerOpts.PinnedSlug)
	if initialPinned == "" {
		initialPinned = strings.TrimSpace(peerOpts.PluginSlug)
	}

	sessionID := newWireSessionID()
	tr := newHTTPStreamServerTransport(sessionID, initialPinned, s.maxFrameBytes(), peerOpts.WriteTimeout)
	tr.authPinnedSlug = strings.TrimSpace(authedSlug)
	tr.setTokenBinding(ExtractPluginToken(r))

	s.mu.Lock()
	if len(s.sessions) >= defaultMaxHTTPStreamSessions {
		s.mu.Unlock()
		http.Error(w, "too many active wire sessions", http.StatusServiceUnavailable)
		return
	}
	s.sessions[sessionID] = tr
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.sessions, sessionID)
		s.mu.Unlock()
		_ = tr.Close()
	}()

	rc := http.NewResponseController(w)
	if tr.writeTimeout > 0 {
		_ = rc.SetWriteDeadline(time.Now().Add(tr.writeTimeout))
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set(HeaderWireSession, sessionID)
	w.WriteHeader(http.StatusOK)
	flusher.Flush()
	if tr.writeTimeout > 0 {
		_ = rc.SetWriteDeadline(time.Time{})
	}

	peer := s.hub.AttachTransport(tr, peerOpts)
	tr.setPeer(peer)
	tr.serveSSE(r.Context(), w, flusher)
	_ = peer.Close()
	<-peer.Closed()
}

func readBoundedRequestBody(r *http.Request, maxBytes int64) ([]byte, error) {
	if cl := r.ContentLength; cl > 0 && cl <= maxBytes {
		buf := make([]byte, cl)
		n, err := io.ReadFull(r.Body, buf)
		if err != nil {
			if errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) {
				return buf[:n], nil
			}
			return nil, err
		}
		// Check whether extra trailing bytes exist beyond Content-Length (defensive).
		var extra [1]byte
		m, rerr := r.Body.Read(extra[:])
		if m == 0 && (rerr == nil || errors.Is(rerr, io.EOF)) {
			return buf, nil
		}
		if m > 0 {
			rest, err := io.ReadAll(r.Body)
			if err != nil {
				return nil, err
			}
			out := make([]byte, len(buf)+m+len(rest))
			copy(out, buf)
			out[len(buf)] = extra[0]
			copy(out[len(buf)+1:], rest)
			return out, nil
		}
		return nil, rerr
	}
	return io.ReadAll(r.Body)
}

func (s *httpStreamRegistry) handlePost(w http.ResponseWriter, r *http.Request, authedSlug string) {
	sessionID := strings.TrimSpace(getHeaderFast(r.Header, canonicalHeaderWireSession, HeaderWireSession))
	if sessionID == "" {
		http.Error(w, "missing "+HeaderWireSession+" header", http.StatusBadRequest)
		return
	}

	// Validate session existence and authorization BEFORE reading any request body bytes.
	s.mu.RLock()
	tr, ok := s.sessions[sessionID]
	s.mu.RUnlock()
	if !ok {
		http.Error(w, "wire session not found", http.StatusNotFound)
		return
	}
	if s.auth != nil {
		var reqToken string
		if tr.authPinnedSlug == "" && tr.hasTokenHash {
			reqToken = ExtractPluginToken(r)
		}
		if !s.authorizeSession(tr, authedSlug, reqToken) {
			http.Error(w, "session slug mismatch", http.StatusForbidden)
			return
		}
	}

	maxBytes := int64(s.maxFrameBytes())
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	body, err := readBoundedRequestBody(r, maxBytes)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			http.Error(w, fmt.Sprintf("frame exceeds max bytes (%d)", maxBytes), http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "read request body failed", http.StatusBadRequest)
		return
	}
	if len(bytes.TrimSpace(body)) == 0 {
		http.Error(w, "empty frame payload", http.StatusBadRequest)
		return
	}

	if err := tr.pushInbound(r.Context(), body); err != nil {
		if errors.Is(err, ErrPeerClosed) {
			http.Error(w, "wire session closed", http.StatusGone)
			return
		}
		if errors.Is(err, errHTTPStreamQueueFull) {
			http.Error(w, err.Error(), http.StatusTooManyRequests)
			return
		}
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}

	w.Header()["Content-Type"] = jsonContentTypeVal
	w.WriteHeader(http.StatusAccepted)
	_, _ = w.Write(httpAcceptedBody)
}

func (s *httpStreamRegistry) handleDelete(w http.ResponseWriter, r *http.Request, authedSlug string) {
	sessionID := strings.TrimSpace(getHeaderFast(r.Header, canonicalHeaderWireSession, HeaderWireSession))
	if sessionID == "" {
		http.Error(w, "missing "+HeaderWireSession+" header", http.StatusBadRequest)
		return
	}
	var reqToken string
	if s.auth != nil {
		reqToken = ExtractPluginToken(r)
	}
	s.mu.Lock()
	tr, ok := s.sessions[sessionID]
	authorized := ok && s.authorizeSession(tr, authedSlug, reqToken)
	if authorized {
		delete(s.sessions, sessionID)
	}
	s.mu.Unlock()
	if !ok {
		http.Error(w, "wire session not found", http.StatusNotFound)
		return
	}
	if !authorized {
		http.Error(w, "session slug mismatch", http.StatusForbidden)
		return
	}
	_ = tr.Close()
	w.WriteHeader(http.StatusNoContent)
}

type sliceReadCloser struct {
	b []byte
	i int
}

func (r *sliceReadCloser) Read(p []byte) (int, error) {
	if r.i >= len(r.b) {
		return 0, io.EOF
	}
	n := copy(p, r.b[r.i:])
	r.i += n
	return n, nil
}

func (r *sliceReadCloser) Close() error { return nil }

// httpStreamClientTransport connects a plugin Peer to a wire v2 Streamable HTTP endpoint.
type httpStreamClientTransport struct {
	endpointURL string
	parsedURL   *url.URL
	pluginToken string
	sessionID   string
	maxBytes    uint32

	sessionHeaderVal []string
	tokenHeaderVal   []string

	client       *http.Client
	httpTr       *http.Transport
	streamCancel context.CancelFunc
	streamBody   io.ReadCloser
	reader       *bufio.Reader

	readMu    sync.Mutex
	onAlive   atomic.Pointer[func()]
	closeOnce sync.Once
	closed    chan struct{}
}

func (t *httpStreamClientTransport) SetOnAlive(fn func()) {
	if fn == nil {
		t.onAlive.Store(nil)
		return
	}
	t.onAlive.Store(&fn)
}

func (t *httpStreamClientTransport) notifyAlive() {
	if fn := t.onAlive.Load(); fn != nil && *fn != nil {
		(*fn)()
	}
}

// DialHTTPStream connects a plugin client to a wire v2 Streamable HTTP endpoint.
func DialHTTPStream(ctx context.Context, endpointURL string, pluginToken string, opts PeerOptions) (*Peer, error) {
	if strings.TrimSpace(endpointURL) == "" {
		return nil, errors.New("wire/http: endpointURL is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	maxBytes := opts.MaxFrameBytes
	if maxBytes == 0 {
		maxBytes = DefaultMaxFrameBytes
	}

	httpTr := &http.Transport{
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     60 * time.Second,
	}
	client := &http.Client{Transport: httpTr}

	// Stream context lives until Peer.Close(); dial cancellation is bound only to handshake.
	streamCtx, streamCancel := context.WithCancel(context.Background())
	stopDialCancel := context.AfterFunc(ctx, streamCancel)

	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, endpointURL, nil)
	if err != nil {
		stopDialCancel()
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, fmt.Errorf("wire/http: build request %q: %w", endpointURL, err)
	}
	req.Header.Set("Accept", "text/event-stream")
	if pluginToken != "" {
		req.Header.Set(HeaderPluginToken, pluginToken)
	}

	resp, err := client.Do(req)
	stopDialCancel()
	if err != nil {
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, fmt.Errorf("wire/http: dial %q: %w", endpointURL, err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, fmt.Errorf("wire/http: dial %q returned HTTP %d: %s", endpointURL, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	sessionID := strings.TrimSpace(resp.Header.Get(HeaderWireSession))
	if sessionID == "" {
		_ = resp.Body.Close()
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, errors.New("wire/http: server response missing " + HeaderWireSession)
	}

	tr := &httpStreamClientTransport{
		endpointURL:      endpointURL,
		parsedURL:        req.URL,
		pluginToken:      pluginToken,
		sessionID:        sessionID,
		maxBytes:         maxBytes,
		sessionHeaderVal: []string{sessionID},
		client:           client,
		httpTr:           httpTr,
		streamCancel:     streamCancel,
		streamBody:       resp.Body,
		reader:           bufio.NewReaderSize(resp.Body, 64*1024),
		closed:           make(chan struct{}),
	}
	if pluginToken != "" {
		tr.tokenHeaderVal = []string{pluginToken}
	}
	return NewPeer(tr, opts), nil
}

func (t *httpStreamClientTransport) Kind() extsdk.TransportType {
	return extsdk.TransportStreamableHTTP
}

func (t *httpStreamClientTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	t.readMu.Lock()
	defer t.readMu.Unlock()

	for {
		event, data, err := readSSEFrame(t.reader, int(t.maxBytes))
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		if event == sseEventPing {
			t.notifyAlive()
			continue
		}
		if len(data) == 0 {
			continue
		}
		return data, nil
	}
}

func (t *httpStreamClientTransport) WriteFrame(ctx context.Context, payload []byte) error {
	if uint32(len(payload)) > t.maxBytes {
		return fmt.Errorf("wire/http: frame exceeds max bytes (%d > %d)", len(payload), t.maxBytes)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case <-t.closed:
		return ErrPeerClosed
	default:
	}

	hdrCap := 2
	if len(t.tokenHeaderVal) > 0 {
		hdrCap = 3
	}
	hdr := make(http.Header, hdrCap)
	hdr["Content-Type"] = jsonContentTypeVal
	hdr[canonicalHeaderWireSession] = t.sessionHeaderVal
	if len(t.tokenHeaderVal) > 0 {
		hdr[canonicalHeaderPluginToken] = t.tokenHeaderVal
	}

	u := t.parsedURL
	var req *http.Request
	if u != nil {
		r := &http.Request{
			Method:        http.MethodPost,
			URL:           u,
			Proto:         "HTTP/1.1",
			ProtoMajor:    1,
			ProtoMinor:    1,
			Header:        hdr,
			Body:          &sliceReadCloser{b: payload},
			ContentLength: int64(len(payload)),
			Host:          u.Host,
		}
		if ctx != context.Background() {
			r = r.WithContext(ctx)
		}
		req = r
	} else {
		var err error
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, t.endpointURL, &sliceReadCloser{b: payload})
		if err != nil {
			return err
		}
		req.Header = hdr
		req.ContentLength = int64(len(payload))
	}

	var (
		resp *http.Response
		err  error
	)
	if t.httpTr != nil {
		resp, err = t.httpTr.RoundTrip(req)
	} else {
		resp, err = t.client.Do(req)
	}
	if err != nil {
		return err
	}
	// Drain small JSON ack body with zero heap allocations so HTTP/1.1 keep-alive reuses the conn.
	var drain [256]byte
	for total := 0; total < 4096; {
		n, rerr := resp.Body.Read(drain[:])
		total += n
		if rerr != nil {
			break
		}
	}
	_ = resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("wire/http: POST frame returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func (t *httpStreamClientTransport) Close() error {
	t.closeOnce.Do(func() {
		close(t.closed)
		t.streamCancel()
		_ = t.streamBody.Close()

		// Best-effort DELETE so server releases session immediately.
		delCtx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		if req, err := http.NewRequestWithContext(delCtx, http.MethodDelete, t.endpointURL, nil); err == nil {
			req.Header.Set(HeaderWireSession, t.sessionID)
			if t.pluginToken != "" {
				req.Header.Set(HeaderPluginToken, t.pluginToken)
			}
			if resp, err := t.client.Do(req); err == nil {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
			}
		}
		cancel()
		t.httpTr.CloseIdleConnections()
	})
	return nil
}

// readSSEFrame reads a single Server-Sent Events block (`event:` + `data:` lines terminated
// by a blank line) while strictly enforcing maxBytes against oversized lines/frames.
func readSSEFrame(r *bufio.Reader, maxBytes int) (event string, data []byte, err error) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxFrameBytes
	}
	var (
		firstData []byte
		dataBuf   bytes.Buffer
		dataLines int
	)

	finishData := func() []byte {
		if dataLines == 0 {
			return nil
		}
		if dataLines == 1 {
			return firstData
		}
		return append([]byte(nil), dataBuf.Bytes()...)
	}

	for {
		line, readErr := readBoundedLine(r, maxBytes+64)
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return "", nil, readErr
		}

		// Strip trailing \r\n or \n.
		if n := len(line); n > 0 && line[n-1] == '\n' {
			line = line[:n-1]
		}
		if n := len(line); n > 0 && line[n-1] == '\r' {
			line = line[:n-1]
		}

		if len(line) == 0 {
			if dataLines > 0 || event != "" {
				return event, finishData(), nil
			}
			if errors.Is(readErr, io.EOF) {
				return "", nil, io.EOF
			}
			continue
		}

		if line[0] == ':' {
			// SSE comment / keepalive.
			if errors.Is(readErr, io.EOF) {
				return "", nil, io.EOF
			}
			continue
		}

		switch {
		case bytes.HasPrefix(line, sseEventPrefix):
			evBytes := bytes.TrimSpace(line[len(sseEventPrefix):])
			switch {
			case bytes.Equal(evBytes, sseEventFrameBytes):
				event = sseEventFrame
			case bytes.Equal(evBytes, sseEventPingBytes):
				event = sseEventPing
			default:
				event = string(evBytes)
			}
		case bytes.HasPrefix(line, sseDataPrefix):
			chunk := line[len(sseDataPrefix):]
			if len(chunk) > 0 && chunk[0] == ' ' {
				chunk = chunk[1:]
			}
			if dataLines == 0 {
				if len(chunk) > maxBytes {
					return "", nil, fmt.Errorf("wire/http: sse frame exceeds max bytes (%d)", maxBytes)
				}
				// Fast path: single-line data frame (99.9% of frames) allocates once directly.
				firstData = make([]byte, len(chunk))
				copy(firstData, chunk)
			} else {
				if dataLines == 1 {
					if len(firstData)+1+len(chunk) > maxBytes {
						return "", nil, fmt.Errorf("wire/http: sse frame exceeds max bytes (%d)", maxBytes)
					}
					dataBuf.Grow(len(firstData) + 1 + len(chunk))
					dataBuf.Write(firstData)
					firstData = nil
				} else if dataBuf.Len()+1+len(chunk) > maxBytes {
					return "", nil, fmt.Errorf("wire/http: sse frame exceeds max bytes (%d)", maxBytes)
				}
				dataBuf.WriteByte('\n')
				dataBuf.Write(chunk)
			}
			dataLines++
		}

		if errors.Is(readErr, io.EOF) {
			if dataLines > 0 {
				return event, finishData(), nil
			}
			return "", nil, io.EOF
		}
	}
}

func readBoundedLine(r *bufio.Reader, maxLineBytes int) ([]byte, error) {
	var out []byte
	for {
		frag, err := r.ReadSlice('\n')
		if len(out)+len(frag) > maxLineBytes {
			return nil, fmt.Errorf("wire/http: sse line exceeds max bytes (%d)", maxLineBytes)
		}
		if err == nil {
			if len(out) == 0 {
				return frag, nil
			}
			out = append(out, frag...)
			return out, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			out = append(out, frag...)
			continue
		}
		if len(out) == 0 {
			return frag, err
		}
		out = append(out, frag...)
		return out, err
	}
}
