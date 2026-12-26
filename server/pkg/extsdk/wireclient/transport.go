package wireclient

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const udsInlineAllocThreshold = 128 * 1024

// Transport abstracts a framed full-duplex wire v2 physical transport
// (unix_socket, reverse_ws, or streamable_http).
type Transport interface {
	Kind() extsdk.TransportType
	ReadFrame(ctx context.Context) ([]byte, error)
	WriteFrame(ctx context.Context, payload []byte) error
	Close() error
}

// deadlineWriter is optionally implemented by transports that apply a write deadline
// directly without allocating a per-frame context.WithTimeout timer.
type deadlineWriter interface {
	WriteFrameDeadline(deadline time.Time, payload []byte) error
}

// UDSTransport implements length-prefixed Framed JSON-RPC 2.0 over a Unix Domain Socket
// (4-byte big-endian uint32 length prefix followed by raw UTF-8 JSON bytes).
type UDSTransport struct {
	conn        net.Conn
	maxBytes    uint32
	readTimeout time.Duration

	readMu        sync.Mutex
	r             *bufio.Reader
	rdHdr         [4]byte
	hasRdDeadline bool
	watchCtx      context.Context
	stopWatch     func() bool
	watchDone     chan struct{}

	writeMu       sync.Mutex
	hasWrDeadline bool
	hdrBuf        [4]byte
	smallWrBuf    [4096]byte
}

// NewUDSTransport wraps an existing net.Conn in a length-prefixed wire v2 transport.
func NewUDSTransport(conn net.Conn, maxBytes uint32, readTimeout time.Duration) *UDSTransport {
	if maxBytes == 0 {
		maxBytes = DefaultMaxFrameBytes
	}
	if readTimeout <= 0 {
		readTimeout = DefaultReadTimeout
	}
	return &UDSTransport{
		conn:        conn,
		maxBytes:    maxBytes,
		readTimeout: readTimeout,
		r:           bufio.NewReaderSize(conn, 64*1024),
	}
}

// DialUDS connects to an FDBase host wire v2 Unix Domain Socket.
func DialUDS(ctx context.Context, socketPath string, maxBytes uint32, readTimeout time.Duration) (*UDSTransport, error) {
	if strings.TrimSpace(socketPath) == "" {
		return nil, errors.New("wireclient/uds: socketPath is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", socketPath)
	if err != nil {
		return nil, fmt.Errorf("wireclient/uds: dial %q: %w", socketPath, err)
	}
	return NewUDSTransport(conn, maxBytes, readTimeout), nil
}

// Kind returns extsdk.TransportUnixSocket.
func (t *UDSTransport) Kind() extsdk.TransportType { return extsdk.TransportUnixSocket }

func (t *UDSTransport) stopConnWatcherLocked() {
	if t.stopWatch != nil {
		if !t.stopWatch() && t.watchDone != nil {
			<-t.watchDone
		}
		t.stopWatch = nil
		t.watchDone = nil
		t.watchCtx = nil
		t.hasRdDeadline = true
	}
}

// ReadFrame reads a single length-prefixed JSON-RPC frame honoring ctx deadlines and cancellation.
func (t *UDSTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	t.readMu.Lock()
	defer t.readMu.Unlock()

	dl, hasDL := ctx.Deadline()
	if hasDL {
		t.stopConnWatcherLocked()
		_ = t.conn.SetReadDeadline(dl)
		t.hasRdDeadline = true
		defer func() {
			_ = t.conn.SetReadDeadline(time.Time{})
			t.hasRdDeadline = false
		}()
		if ctx.Done() != nil {
			cancelDone := make(chan struct{})
			stopCancel := context.AfterFunc(ctx, func() {
				defer close(cancelDone)
				_ = t.conn.SetReadDeadline(time.Now())
			})
			defer func() {
				if !stopCancel() {
					<-cancelDone
				}
			}()
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
	} else {
		if ctx != t.watchCtx {
			t.stopConnWatcherLocked()
			if t.hasRdDeadline {
				_ = t.conn.SetReadDeadline(time.Time{})
				t.hasRdDeadline = false
			}
			if ctx.Done() != nil {
				doneCh := make(chan struct{})
				t.watchCtx = ctx
				t.watchDone = doneCh
				t.stopWatch = context.AfterFunc(ctx, func() {
					defer close(doneCh)
					_ = t.conn.SetReadDeadline(time.Now())
				})
				if err := ctx.Err(); err != nil {
					t.stopConnWatcherLocked()
					return nil, err
				}
			}
		} else if t.hasRdDeadline {
			_ = t.conn.SetReadDeadline(time.Time{})
			t.hasRdDeadline = false
		}
	}

	if _, err := io.ReadFull(t.r, t.rdHdr[:]); err != nil {
		if !hasDL {
			t.stopConnWatcherLocked()
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	n := binary.BigEndian.Uint32(t.rdHdr[:])
	if n == 0 || n > t.maxBytes {
		return nil, fmt.Errorf("wireclient/uds: invalid frame length %d (max %d)", n, t.maxBytes)
	}

	if t.r.Buffered() < int(n) {
		bodyDeadline := time.Now().Add(t.readTimeout)
		if hasDL && dl.Before(bodyDeadline) {
			bodyDeadline = dl
		}
		_ = t.conn.SetReadDeadline(bodyDeadline)
		t.hasRdDeadline = true
		if err := ctx.Err(); err != nil {
			if !hasDL {
				t.stopConnWatcherLocked()
			}
			return nil, err
		}
	}

	if n <= udsInlineAllocThreshold {
		buf := make([]byte, n)
		if _, err := io.ReadFull(t.r, buf); err != nil {
			if !hasDL {
				t.stopConnWatcherLocked()
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		if t.hasRdDeadline && !hasDL {
			_ = t.conn.SetReadDeadline(time.Time{})
			t.hasRdDeadline = false
		}
		return buf, nil
	}

	// Large frames: read incrementally to avoid pinning maxBytes before bytes arrive.
	var buf bytes.Buffer
	buf.Grow(udsInlineAllocThreshold)
	if _, err := io.CopyN(&buf, t.r, int64(n)); err != nil {
		if !hasDL {
			t.stopConnWatcherLocked()
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	if t.hasRdDeadline && !hasDL {
		_ = t.conn.SetReadDeadline(time.Time{})
		t.hasRdDeadline = false
	}
	return buf.Bytes(), nil
}

// WriteFrame writes a single length-prefixed JSON-RPC frame honoring ctx deadlines.
func (t *UDSTransport) WriteFrame(ctx context.Context, payload []byte) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	var dl time.Time
	if ctx != nil {
		dl, _ = ctx.Deadline()
	}
	return t.WriteFrameDeadline(dl, payload)
}

// WriteFrameDeadline writes a single length-prefixed JSON-RPC frame using a direct socket
// deadline without per-frame context.WithTimeout allocations.
func (t *UDSTransport) WriteFrameDeadline(deadline time.Time, payload []byte) error {
	if uint32(len(payload)) > t.maxBytes {
		return fmt.Errorf("wireclient/uds: frame exceeds max bytes (%d > %d)", len(payload), t.maxBytes)
	}
	t.writeMu.Lock()
	defer t.writeMu.Unlock()

	if !deadline.IsZero() {
		_ = t.conn.SetWriteDeadline(deadline)
		t.hasWrDeadline = true
	} else if t.hasWrDeadline {
		_ = t.conn.SetWriteDeadline(time.Time{})
		t.hasWrDeadline = false
	}

	if len(payload) <= len(t.smallWrBuf)-4 {
		binary.BigEndian.PutUint32(t.smallWrBuf[:4], uint32(len(payload)))
		copy(t.smallWrBuf[4:], payload)
		_, err := t.conn.Write(t.smallWrBuf[:4+len(payload)])
		return err
	}

	binary.BigEndian.PutUint32(t.hdrBuf[:], uint32(len(payload)))
	bufs := net.Buffers{t.hdrBuf[:], payload}
	_, err := bufs.WriteTo(t.conn)
	return err
}

// Close closes the underlying Unix socket connection.
func (t *UDSTransport) Close() error {
	err := t.conn.Close()
	if t.readMu.TryLock() {
		t.stopConnWatcherLocked()
		t.readMu.Unlock()
	}
	return err
}

// WSTransport implements Framed JSON-RPC 2.0 over Reverse WebSocket.
type WSTransport struct {
	conn     *websocket.Conn
	maxBytes uint32
}

// NewWSTransport wraps an already-established websocket.Conn.
func NewWSTransport(conn *websocket.Conn, maxBytes uint32) *WSTransport {
	if maxBytes == 0 {
		maxBytes = DefaultMaxFrameBytes
	}
	conn.SetReadLimit(int64(maxBytes))
	return &WSTransport{conn: conn, maxBytes: maxBytes}
}

// DialWS connects to an FDBase host wire v2 Reverse WebSocket endpoint.
func DialWS(ctx context.Context, wsURL, pluginToken string, maxBytes uint32) (*WSTransport, error) {
	if strings.TrimSpace(wsURL) == "" {
		return nil, errors.New("wireclient/ws: endpoint URL is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	opts := &websocket.DialOptions{}
	if tok := strings.TrimSpace(pluginToken); tok != "" {
		opts.HTTPHeader = http.Header{HeaderPluginToken: []string{tok}}
	}
	conn, _, err := websocket.Dial(ctx, wsURL, opts)
	if err != nil {
		return nil, fmt.Errorf("wireclient/ws: dial %q: %w", wsURL, err)
	}
	return NewWSTransport(conn, maxBytes), nil
}

// Kind returns extsdk.TransportReverseWS.
func (t *WSTransport) Kind() extsdk.TransportType { return extsdk.TransportReverseWS }

// ReadFrame reads the next WebSocket message payload.
func (t *WSTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	_, data, err := t.conn.Read(ctx)
	return data, err
}

// WriteFrame sends payload as a WebSocket text frame.
func (t *WSTransport) WriteFrame(ctx context.Context, payload []byte) error {
	if uint32(len(payload)) > t.maxBytes {
		return fmt.Errorf("wireclient/ws: frame exceeds max bytes (%d > %d)", len(payload), t.maxBytes)
	}
	return t.conn.Write(ctx, websocket.MessageText, payload)
}

// Close closes the underlying WebSocket connection immediately.
func (t *WSTransport) Close() error { return t.conn.CloseNow() }

// ErrStreamIdleTimeout is returned when a Streamable HTTP SSE downlink receives no bytes
// (neither data frames nor server pings) within the configured idle watchdog window.
var ErrStreamIdleTimeout = errors.New("wireclient/http: downlink stream idle timeout")

type activityReadCloser struct {
	io.ReadCloser
	lastReadNano *atomic.Int64
}

func (a *activityReadCloser) Read(p []byte) (int, error) {
	n, err := a.ReadCloser.Read(p)
	if n > 0 {
		a.lastReadNano.Store(time.Now().UnixNano())
	}
	return n, err
}

// HTTPStreamTransport implements full-duplex Framed JSON-RPC 2.0 over Streamable HTTP
// (GET SSE for host -> plugin frames, POST for plugin -> host frames, DELETE on close).
type HTTPStreamTransport struct {
	endpointURL  string
	pluginToken  string
	sessionID    string
	maxBytes     int
	idleTimeout  time.Duration
	lastReadNano atomic.Int64
	idleTimedOut atomic.Bool
	client       *http.Client
	httpTr       *http.Transport
	streamCancel context.CancelFunc
	streamBody   io.ReadCloser
	reader       *bufio.Reader
	readMu       sync.Mutex
	closeOnce    sync.Once
	closed       chan struct{}
}

// DialHTTPStream connects to an FDBase host wire v2 Streamable HTTP endpoint using DefaultStreamIdleTimeout.
func DialHTTPStream(ctx context.Context, endpointURL, pluginToken string, maxBytes uint32) (*HTTPStreamTransport, error) {
	return DialHTTPStreamWithIdleTimeout(ctx, endpointURL, pluginToken, maxBytes, DefaultStreamIdleTimeout)
}

// DialHTTPStreamWithIdleTimeout connects to an FDBase host wire v2 Streamable HTTP endpoint
// and monitors the SSE downlink with an idle watchdog (disabled if idleTimeout <= 0).
func DialHTTPStreamWithIdleTimeout(ctx context.Context, endpointURL, pluginToken string, maxBytes uint32, idleTimeout time.Duration) (*HTTPStreamTransport, error) {
	if strings.TrimSpace(endpointURL) == "" {
		return nil, errors.New("wireclient/http: endpoint URL is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if maxBytes == 0 {
		maxBytes = DefaultMaxFrameBytes
	}

	httpTr := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   DefaultHandshakeTimeout,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		TLSHandshakeTimeout:   DefaultHandshakeTimeout,
		ResponseHeaderTimeout: DefaultReadTimeout,
		MaxIdleConns:          16,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       60 * time.Second,
	}
	client := &http.Client{Transport: httpTr}
	streamCtx, streamCancel := context.WithCancel(context.Background())
	stopDialCancel := context.AfterFunc(ctx, streamCancel)

	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, endpointURL, nil)
	if err != nil {
		stopDialCancel()
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, fmt.Errorf("wireclient/http: build request %q: %w", endpointURL, err)
	}
	req.Header.Set("Accept", "text/event-stream")
	if tok := strings.TrimSpace(pluginToken); tok != "" {
		req.Header.Set(HeaderPluginToken, tok)
	}
	resp, err := client.Do(req)
	stopDialCancel()
	if err != nil {
		streamCancel()
		httpTr.CloseIdleConnections()
		if ctx.Err() != nil {
			return nil, fmt.Errorf("wireclient/http: dial %q: %w", endpointURL, ctx.Err())
		}
		return nil, fmt.Errorf("wireclient/http: dial %q: %w", endpointURL, err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, fmt.Errorf("wireclient/http: dial %q returned HTTP %d: %s", endpointURL, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	sessionID := strings.TrimSpace(resp.Header.Get(HeaderWireSession))
	if sessionID == "" {
		_ = resp.Body.Close()
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, errors.New("wireclient/http: response missing " + HeaderWireSession)
	}
	tr := &HTTPStreamTransport{
		endpointURL:  endpointURL,
		pluginToken:  strings.TrimSpace(pluginToken),
		sessionID:    sessionID,
		maxBytes:     int(maxBytes),
		idleTimeout:  idleTimeout,
		client:       client,
		httpTr:       httpTr,
		streamCancel: streamCancel,
		closed:       make(chan struct{}),
	}
	tr.lastReadNano.Store(time.Now().UnixNano())
	wrappedBody := &activityReadCloser{
		ReadCloser:   resp.Body,
		lastReadNano: &tr.lastReadNano,
	}
	tr.streamBody = wrappedBody
	tr.reader = bufio.NewReaderSize(wrappedBody, 64*1024)
	if idleTimeout > 0 {
		go tr.runIdleWatchdog()
	}
	return tr, nil
}

func (t *HTTPStreamTransport) runIdleWatchdog() {
	interval := t.idleTimeout / 3
	if interval < 10*time.Millisecond {
		interval = 10 * time.Millisecond
	}
	if interval > 5*time.Second {
		interval = 5 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-t.closed:
			return
		case <-ticker.C:
			last := time.Unix(0, t.lastReadNano.Load())
			if time.Since(last) > t.idleTimeout {
				t.idleTimedOut.Store(true)
				t.streamCancel()
				_ = t.streamBody.Close()
				return
			}
		}
	}
}

// Kind returns extsdk.TransportStreamableHTTP.
func (t *HTTPStreamTransport) Kind() extsdk.TransportType { return extsdk.TransportStreamableHTTP }

// ReadFrame reads the next non-ping SSE frame from the host.
func (t *HTTPStreamTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	t.readMu.Lock()
	defer t.readMu.Unlock()
	stopReadCancel := context.AfterFunc(ctx, func() {
		t.streamCancel()
		_ = t.streamBody.Close()
	})
	defer stopReadCancel()
	for {
		ev, data, err := readSSEBlock(t.reader, t.maxBytes)
		if err != nil {
			if t.idleTimedOut.Load() {
				return nil, ErrStreamIdleTimeout
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		if ev == "ping" || len(data) == 0 {
			continue
		}
		return data, nil
	}
}

// WriteFrame delivers a plugin -> host JSON-RPC frame via HTTP POST.
func (t *HTTPStreamTransport) WriteFrame(ctx context.Context, payload []byte) error {
	if len(payload) > t.maxBytes {
		return fmt.Errorf("wireclient/http: frame exceeds max bytes (%d > %d)", len(payload), t.maxBytes)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDL := ctx.Deadline(); !hasDL {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, DefaultWriteTimeout)
		defer cancel()
	}
	select {
	case <-t.closed:
		return io.EOF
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
		return fmt.Errorf("wireclient/http: POST returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// Close shuts down the SSE stream and issues a best-effort HTTP DELETE to release the host session.
func (t *HTTPStreamTransport) Close() error {
	t.closeOnce.Do(func() {
		close(t.closed)
		t.streamCancel()
		_ = t.streamBody.Close()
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

func readSSEBlock(r *bufio.Reader, maxBytes int) (string, []byte, error) {
	var (
		event     string
		dataBuf   bytes.Buffer
		dataLines int
	)
	for {
		line, err := readBoundedSSELine(r, maxBytes+64)
		if err != nil && !errors.Is(err, io.EOF) {
			return "", nil, err
		}
		line = bytes.TrimSuffix(line, []byte("\n"))
		line = bytes.TrimSuffix(line, []byte("\r"))
		if len(line) == 0 {
			if dataLines > 0 || event != "" {
				return event, append([]byte(nil), dataBuf.Bytes()...), nil
			}
			if errors.Is(err, io.EOF) {
				return "", nil, io.EOF
			}
			continue
		}
		if line[0] == ':' {
			if errors.Is(err, io.EOF) {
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
					return "", nil, fmt.Errorf("wireclient/http: sse frame exceeds max bytes (%d)", maxBytes)
				}
				dataBuf.WriteByte('\n')
			} else if len(chunk) > maxBytes {
				return "", nil, fmt.Errorf("wireclient/http: sse frame exceeds max bytes (%d)", maxBytes)
			}
			dataBuf.Write(chunk)
			dataLines++
		}
		if errors.Is(err, io.EOF) {
			if dataLines > 0 {
				return event, append([]byte(nil), dataBuf.Bytes()...), nil
			}
			return "", nil, io.EOF
		}
	}
}

func readBoundedSSELine(r *bufio.Reader, maxLine int) ([]byte, error) {
	var out []byte
	for {
		frag, err := r.ReadSlice('\n')
		if len(out)+len(frag) > maxLine {
			return nil, fmt.Errorf("wireclient/http: sse line exceeds max bytes (%d)", maxLine)
		}
		if err == nil {
			if len(out) == 0 {
				return frag, nil
			}
			return append(out, frag...), nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			out = append(out, frag...)
			continue
		}
		if len(out) == 0 {
			return frag, err
		}
		return append(out, frag...), err
	}
}
