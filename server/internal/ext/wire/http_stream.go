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

var errHTTPStreamQueueFull = errors.New("wire/http: session inbound queue byte limit exceeded")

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

func (t *httpStreamServerTransport) Ping(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	return t.sendSSE(ctx, sseEventPing, []byte("{}"))
}

func (t *httpStreamServerTransport) sendSSE(ctx context.Context, event string, payload []byte) error {
	done := make(chan error, 1)
	item := sseOutboundItem{event: event, payload: payload, done: done}
	select {
	case t.outboundCh <- item:
	case <-t.closed:
		return ErrPeerClosed
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-done:
		return err
	case <-t.closed:
		return ErrPeerClosed
	case <-ctx.Done():
		return ctx.Err()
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
		return bytes.NewBuffer(make([]byte, 0, 4096))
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
			if t.writeTimeout > 0 {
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
	buf := sseBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	defer func() {
		if buf.Cap() <= 256*1024 {
			sseBufPool.Put(buf)
		}
	}()

	if event != "" {
		buf.WriteString("event: ")
		buf.WriteString(event)
		buf.WriteByte('\n')
	}
	// Split embedded newlines defensively so arbitrary JSON payloads stay valid SSE.
	if bytes.IndexByte(payload, '\n') < 0 && bytes.IndexByte(payload, '\r') < 0 {
		buf.WriteString("data: ")
		buf.Write(payload)
		buf.WriteString("\n\n")
	} else {
		clean := bytes.ReplaceAll(payload, []byte("\r\n"), []byte("\n"))
		clean = bytes.ReplaceAll(clean, []byte("\r"), []byte("\n"))
		for _, line := range bytes.Split(clean, []byte("\n")) {
			buf.WriteString("data: ")
			buf.Write(line)
			buf.WriteByte('\n')
		}
		buf.WriteByte('\n')
	}

	if _, err := w.Write(buf.Bytes()); err != nil {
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
		got := sha256.Sum256([]byte(tok))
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

func (s *httpStreamRegistry) handlePost(w http.ResponseWriter, r *http.Request, authedSlug string) {
	sessionID := strings.TrimSpace(r.Header.Get(HeaderWireSession))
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
	if !s.authorizeSession(tr, authedSlug, ExtractPluginToken(r)) {
		http.Error(w, "session slug mismatch", http.StatusForbidden)
		return
	}

	maxBytes := int64(s.maxFrameBytes())
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	body, err := io.ReadAll(r.Body)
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

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	_, _ = w.Write([]byte(`{"ok":true}`))
}

func (s *httpStreamRegistry) handleDelete(w http.ResponseWriter, r *http.Request, authedSlug string) {
	sessionID := strings.TrimSpace(r.Header.Get(HeaderWireSession))
	if sessionID == "" {
		http.Error(w, "missing "+HeaderWireSession+" header", http.StatusBadRequest)
		return
	}
	reqToken := ExtractPluginToken(r)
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

// httpStreamClientTransport connects a plugin Peer to a wire v2 Streamable HTTP endpoint.
type httpStreamClientTransport struct {
	endpointURL string
	pluginToken string
	sessionID   string
	maxBytes    uint32

	client       *http.Client
	httpTr       *http.Transport
	streamCancel context.CancelFunc
	streamBody   io.ReadCloser
	reader       *bufio.Reader

	readMu    sync.Mutex
	closeOnce sync.Once
	closed    chan struct{}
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
		endpointURL:  endpointURL,
		pluginToken:  pluginToken,
		sessionID:    sessionID,
		maxBytes:     maxBytes,
		client:       client,
		httpTr:       httpTr,
		streamCancel: streamCancel,
		streamBody:   resp.Body,
		reader:       bufio.NewReaderSize(resp.Body, 64*1024),
		closed:       make(chan struct{}),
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
		if event == sseEventPing || len(data) == 0 {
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

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.endpointURL, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(HeaderWireSession, t.sessionID)
	if t.pluginToken != "" {
		req.Header.Set(HeaderPluginToken, t.pluginToken)
	}

	resp, err := t.client.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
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
		dataBuf   bytes.Buffer
		dataLines int
	)

	for {
		line, readErr := readBoundedLine(r, maxBytes+64)
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return "", nil, readErr
		}

		// Strip trailing \r\n or \n.
		line = bytes.TrimSuffix(line, []byte("\n"))
		line = bytes.TrimSuffix(line, []byte("\r"))

		if len(line) == 0 {
			if dataLines > 0 || event != "" {
				return event, append([]byte(nil), dataBuf.Bytes()...), nil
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
		case bytes.HasPrefix(line, []byte("event:")):
			event = strings.TrimSpace(string(line[len("event:"):]))
		case bytes.HasPrefix(line, []byte("data:")):
			chunk := line[len("data:"):]
			if len(chunk) > 0 && chunk[0] == ' ' {
				chunk = chunk[1:]
			}
			if dataLines > 0 {
				if dataBuf.Len()+1+len(chunk) > maxBytes {
					return "", nil, fmt.Errorf("wire/http: sse frame exceeds max bytes (%d)", maxBytes)
				}
				dataBuf.WriteByte('\n')
			} else if len(chunk) > maxBytes {
				return "", nil, fmt.Errorf("wire/http: sse frame exceeds max bytes (%d)", maxBytes)
			}
			dataBuf.Write(chunk)
			dataLines++
		}

		if errors.Is(readErr, io.EOF) {
			if dataLines > 0 {
				return event, append([]byte(nil), dataBuf.Bytes()...), nil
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
