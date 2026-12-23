package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	wireJSONRPCVersion      = "2.0"
	wireProtocolVersion     = "fdbase.wire/v2"
	headerPluginToken       = "X-FDBase-Plugin-Token"
	headerWireSession       = "X-FDBase-Wire-Session"
	defaultMaxFrameBytes    = 16 << 20
	defaultReadTimeout      = 10 * time.Second
	udsInlineAllocThreshold = 128 * 1024
	defaultMaxConcurrentReq = 64

	methodPluginRegister  = "plugin.register"
	methodPluginHealth    = "plugin.health"
	methodToolList        = "tool.list"
	methodToolInvoke      = "tool.invoke"
	methodToolCall        = "tool.call"
	methodSearchQuery     = "search.query"
	methodResourceResolve = "resource.resolve"
	methodEventDeliver    = "event.deliver"
	methodRPCCancel       = "rpc.cancel"

	codeParseError     = -32700
	codeInvalidRequest = -32600
	codeMethodNotFound = -32601
	codeInvalidParams  = -32602
	codeInternalError  = -32603
	codeCanceled       = -32800
)

type wireRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *wireRPCError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("wire rpc error %d: %s", e.Code, e.Message)
}

type wireFrame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      uint64          `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *wireRPCError   `json:"error,omitempty"`
}

type wireRegisterParams struct {
	PluginSlug        string             `json:"plugin_slug"`
	Version           string             `json:"version,omitempty"`
	Transport         string             `json:"transport,omitempty"`
	Capabilities      []string           `json:"capabilities,omitempty"`
	Tools             []extsdk.ToolSpec  `json:"tools,omitempty"`
	SearchProvider    string             `json:"search_provider,omitempty"`
	ResourceProviders []string           `json:"resource_providers,omitempty"`
	Manifest          *extsdk.ManifestV2 `json:"manifest,omitempty"`
}

type wireSearchQueryParams struct {
	Principal extsdk.Principal   `json:"principal,omitempty"`
	Query     extsdk.SearchQuery `json:"query"`
}

type wireResourceResolveParams struct {
	Principal extsdk.Principal `json:"principal,omitempty"`
	URI       string           `json:"uri"`
}

type wireEventDeliverParams struct {
	Event *extsdk.DomainEvent `json:"event"`
}

type wireCancelParams struct {
	ID     uint64 `json:"id"`
	Reason string `json:"reason,omitempty"`
}

type wireHealthReport struct {
	PluginSlug string            `json:"plugin_slug,omitempty"`
	Healthy    *bool             `json:"healthy,omitempty"`
	State      string            `json:"state,omitempty"`
	Message    string            `json:"message,omitempty"`
	Details    map[string]string `json:"details,omitempty"`
}

// ReferenceDoc is an indexed document served by ext-reference over search.query & resource.resolve.
type ReferenceDoc struct {
	ID        string
	SpaceSlug string
	Title     string
	Body      string
	UpdatedAt time.Time
}

// Config configures the Tier C ext-reference plugin process.
type Config struct {
	Slug              string
	Version           string
	Transport         string // "unix_socket" | "reverse_ws"
	SocketPath        string
	Endpoint          string
	Token             string
	HeartbeatInterval time.Duration
	Docs              []ReferenceDoc
}

type frameLink interface {
	ReadFrame(ctx context.Context) ([]byte, error)
	WriteFrame(ctx context.Context, payload []byte) error
	Close() error
}

type udsLink struct {
	conn net.Conn
	r    *bufio.Reader
	w    *bufio.Writer
	rmu  sync.Mutex
	wmu  sync.Mutex
}

func newUDSLink(conn net.Conn) *udsLink {
	return &udsLink{
		conn: conn,
		r:    bufio.NewReaderSize(conn, 64*1024),
		w:    bufio.NewWriterSize(conn, 64*1024),
	}
}

func (l *udsLink) ReadFrame(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	l.rmu.Lock()
	defer l.rmu.Unlock()
	defer func() { _ = l.conn.SetReadDeadline(time.Time{}) }()

	if dl, ok := ctx.Deadline(); ok {
		_ = l.conn.SetReadDeadline(dl)
	} else {
		_ = l.conn.SetReadDeadline(time.Time{})
	}
	if ctx.Done() != nil {
		stopCancel := context.AfterFunc(ctx, func() {
			_ = l.conn.SetReadDeadline(time.Now())
		})
		defer stopCancel()
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}

	var hdr [4]byte
	if _, err := io.ReadFull(l.r, hdr[:]); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	n := binary.BigEndian.Uint32(hdr[:])
	if n == 0 || n > defaultMaxFrameBytes {
		return nil, fmt.Errorf("invalid frame length %d", n)
	}

	bodyDeadline := time.Now().Add(defaultReadTimeout)
	if dl, ok := ctx.Deadline(); ok && dl.Before(bodyDeadline) {
		bodyDeadline = dl
	}
	_ = l.conn.SetReadDeadline(bodyDeadline)
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	if n <= udsInlineAllocThreshold {
		buf := make([]byte, n)
		if _, err := io.ReadFull(l.r, buf); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		return buf, nil
	}
	var buf bytes.Buffer
	buf.Grow(udsInlineAllocThreshold)
	if _, err := io.CopyN(&buf, l.r, int64(n)); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	return buf.Bytes(), nil
}

func (l *udsLink) WriteFrame(ctx context.Context, payload []byte) error {
	l.wmu.Lock()
	defer l.wmu.Unlock()
	if dl, ok := ctx.Deadline(); ok {
		_ = l.conn.SetWriteDeadline(dl)
	} else {
		_ = l.conn.SetWriteDeadline(time.Time{})
	}
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(payload)))
	if _, err := l.w.Write(hdr[:]); err != nil {
		return err
	}
	if _, err := l.w.Write(payload); err != nil {
		return err
	}
	return l.w.Flush()
}

func (l *udsLink) Close() error { return l.conn.Close() }

type wsLink struct {
	conn *websocket.Conn
}

func (l *wsLink) ReadFrame(ctx context.Context) ([]byte, error) {
	_, data, err := l.conn.Read(ctx)
	return data, err
}

func (l *wsLink) WriteFrame(ctx context.Context, payload []byte) error {
	return l.conn.Write(ctx, websocket.MessageText, payload)
}

func (l *wsLink) Close() error { return l.conn.CloseNow() }

type httpStreamLink struct {
	endpointURL  string
	pluginToken  string
	sessionID    string
	maxBytes     int
	client       *http.Client
	httpTr       *http.Transport
	streamCancel context.CancelFunc
	streamBody   io.ReadCloser
	reader       *bufio.Reader
	readMu       sync.Mutex
	closeOnce    sync.Once
	closed       chan struct{}
}

func dialHTTPStreamLink(ctx context.Context, endpointURL, token string) (*httpStreamLink, error) {
	if strings.TrimSpace(endpointURL) == "" {
		return nil, errors.New("ext-reference: --endpoint is required for streamable_http transport")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	httpTr := &http.Transport{
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     60 * time.Second,
	}
	client := &http.Client{Transport: httpTr}
	streamCtx, streamCancel := context.WithCancel(context.Background())
	stopDialCancel := context.AfterFunc(ctx, streamCancel)

	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, endpointURL, nil)
	if err != nil {
		stopDialCancel()
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, fmt.Errorf("ext-reference: build http stream request %q: %w", endpointURL, err)
	}
	req.Header.Set("Accept", "text/event-stream")
	if tok := strings.TrimSpace(token); tok != "" {
		req.Header.Set(headerPluginToken, tok)
	}
	resp, err := client.Do(req)
	stopDialCancel()
	if err != nil {
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, fmt.Errorf("ext-reference: dial streamable_http %q: %w", endpointURL, err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, fmt.Errorf("ext-reference: dial streamable_http %q returned HTTP %d: %s", endpointURL, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	sessionID := strings.TrimSpace(resp.Header.Get(headerWireSession))
	if sessionID == "" {
		_ = resp.Body.Close()
		streamCancel()
		httpTr.CloseIdleConnections()
		return nil, errors.New("ext-reference: streamable_http response missing " + headerWireSession)
	}
	return &httpStreamLink{
		endpointURL:  endpointURL,
		pluginToken:  strings.TrimSpace(token),
		sessionID:    sessionID,
		maxBytes:     defaultMaxFrameBytes,
		client:       client,
		httpTr:       httpTr,
		streamCancel: streamCancel,
		streamBody:   resp.Body,
		reader:       bufio.NewReaderSize(resp.Body, 64*1024),
		closed:       make(chan struct{}),
	}, nil
}

func (l *httpStreamLink) ReadFrame(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	l.readMu.Lock()
	defer l.readMu.Unlock()
	for {
		ev, data, err := readSSEBlock(l.reader, l.maxBytes)
		if err != nil {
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

func (l *httpStreamLink) WriteFrame(ctx context.Context, payload []byte) error {
	if len(payload) > l.maxBytes {
		return fmt.Errorf("ext-reference: frame exceeds max bytes (%d > %d)", len(payload), l.maxBytes)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case <-l.closed:
		return io.EOF
	default:
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, l.endpointURL, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(headerWireSession, l.sessionID)
	if l.pluginToken != "" {
		req.Header.Set(headerPluginToken, l.pluginToken)
	}
	resp, err := l.client.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("ext-reference: streamable_http POST returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func (l *httpStreamLink) Close() error {
	l.closeOnce.Do(func() {
		close(l.closed)
		l.streamCancel()
		_ = l.streamBody.Close()
		delCtx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		if req, err := http.NewRequestWithContext(delCtx, http.MethodDelete, l.endpointURL, nil); err == nil {
			req.Header.Set(headerWireSession, l.sessionID)
			if l.pluginToken != "" {
				req.Header.Set(headerPluginToken, l.pluginToken)
			}
			if resp, err := l.client.Do(req); err == nil {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
			}
		}
		cancel()
		l.httpTr.CloseIdleConnections()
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
					return "", nil, fmt.Errorf("ext-reference: sse frame exceeds max bytes (%d)", maxBytes)
				}
				dataBuf.WriteByte('\n')
			} else if len(chunk) > maxBytes {
				return "", nil, fmt.Errorf("ext-reference: sse frame exceeds max bytes (%d)", maxBytes)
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
			return nil, fmt.Errorf("ext-reference: sse line exceeds max bytes (%d)", maxLine)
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

type inFlightEntry struct {
	seq    uint64
	cancel context.CancelFunc
}

// ReferencePlugin is a zero-external-dep Tier C non-channel FDBase plugin speaking ext/wire v2
// over Unix Domain Socket or Reverse WebSocket.
type ReferencePlugin struct {
	cfg Config

	mu             sync.RWMutex
	docs           map[string]ReferenceDoc
	deliveredTypes []string

	nextID      atomic.Uint64
	pendingMu   sync.Mutex
	pending     map[uint64]chan wireFrame
	inFlightMu  sync.Mutex
	inFlight    map[uint64]inFlightEntry
	inFlightSeq uint64
	reqSem      chan struct{}

	readyOnce sync.Once
	readyCh   chan struct{}
}

// NewReferencePlugin creates a configured ReferencePlugin with default sample docs.
func NewReferencePlugin(cfg Config) *ReferencePlugin {
	if strings.TrimSpace(cfg.Slug) == "" {
		cfg.Slug = "ext-reference"
	}
	if strings.TrimSpace(cfg.Version) == "" {
		cfg.Version = "0.3.0"
	}
	if strings.TrimSpace(cfg.Transport) == "" {
		if strings.TrimSpace(cfg.SocketPath) != "" {
			cfg.Transport = string(extsdk.TransportUnixSocket)
		} else {
			cfg.Transport = string(extsdk.TransportReverseWS)
		}
	}
	if cfg.HeartbeatInterval <= 0 {
		cfg.HeartbeatInterval = 15 * time.Second
	}

	docs := make(map[string]ReferenceDoc)
	seedDocs := cfg.Docs
	if len(seedDocs) == 0 {
		now := time.Now().UTC()
		seedDocs = []ReferenceDoc{
			{
				ID:        "arch-overview",
				SpaceSlug: "engineering",
				Title:     "FDBase Wire v2 Architecture",
				Body:      "Unified Framed JSON-RPC 2.0 over Unix Domain Socket and Reverse WebSocket.",
				UpdatedAt: now,
			},
			{
				ID:        "runbook-ops",
				SpaceSlug: "ops",
				Title:     "Sidecar Lifecycle Runbook",
				Body:      "External plugins mount tools, search providers, and resource resolvers into Cordis Scope.",
				UpdatedAt: now,
			},
		}
	}
	for _, d := range seedDocs {
		docs[d.ID] = d
	}

	return &ReferencePlugin{
		cfg:      cfg,
		docs:     docs,
		pending:  make(map[uint64]chan wireFrame),
		inFlight: make(map[uint64]inFlightEntry),
		reqSem:   make(chan struct{}, defaultMaxConcurrentReq),
		readyCh:  make(chan struct{}),
	}
}

func (p *ReferencePlugin) searchProviderName() string {
	return "ext:" + p.cfg.Slug
}

func (p *ReferencePlugin) resourceProviderNames() []string {
	extName := "ext:" + p.cfg.Slug
	if strings.HasPrefix(p.cfg.Slug, "ext-") {
		return []string{extName, p.cfg.Slug}
	}
	return []string{extName}
}

// Ready returns a channel closed once `plugin.register` completes.
func (p *ReferencePlugin) Ready() <-chan struct{} { return p.readyCh }

// DeliveredEventTypes returns a copy of CloudEvent types delivered via `event.deliver`.
func (p *ReferencePlugin) DeliveredEventTypes() []string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return append([]string(nil), p.deliveredTypes...)
}

// Tools returns the canonical ToolSpecs exported by this reference plugin.
func (p *ReferencePlugin) Tools() []extsdk.ToolSpec {
	return []extsdk.ToolSpec{
		{
			Name:        "ext_ref_echo",
			Title:       "Reference Echo",
			Description: "Echoes a message payload over ext/wire v2 (supports optional delay_ms for cancellation tests).",
			PluginSlug:  p.cfg.Slug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"message":  map[string]any{"type": "string"},
					"delay_ms": map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "ext_ref_doc_get",
			Title:       "Reference Document Lookup",
			Description: "Fetches a document by ID from the ext-reference in-memory store.",
			PluginSlug:  p.cfg.Slug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"id"},
				"properties": map[string]any{
					"id": map[string]any{"type": "string"},
				},
			},
		},
	}
}

// ManifestV2 builds the canonical fdbase.ext/v2 manifest advertised in `plugin.register`.
func (p *ReferencePlugin) ManifestV2() *extsdk.ManifestV2 {
	tr := extsdk.TransportUnixSocket
	ep := strings.TrimSpace(p.cfg.SocketPath)
	if ep != "" && !strings.HasPrefix(ep, "unix://") {
		ep = "unix://" + ep
	}
	if p.cfg.Transport == string(extsdk.TransportReverseWS) {
		tr = extsdk.TransportReverseWS
		ep = p.cfg.Endpoint
	} else if p.cfg.Transport == string(extsdk.TransportStreamableHTTP) {
		tr = extsdk.TransportStreamableHTTP
		ep = p.cfg.Endpoint
	}
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + p.cfg.Slug,
		Slug:          p.cfg.Slug,
		Version:       p.cfg.Version,
		Name: map[string]string{
			"en":    "FDBase Reference Sidecar Plugin",
			"zh-CN": "FDBase 官方非通道参考插件",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:        extsdk.TierSidecar,
			Transport:   tr,
			Endpoint:    ep,
			Healthcheck: "/healthz",
		},
		Provides: []string{
			"ext." + p.cfg.Slug + ".tool",
			"ext." + p.cfg.Slug + ".search",
			"ext." + p.cfg.Slug + ".resolver",
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{"resource.upserted"},
			Emits:      []string{"ext." + p.cfg.Slug + ".indexed"},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes:       []string{"space:read"},
		},
	}
}

// Run dials the host over UDS or Reverse WS, registers via `plugin.register`, serves all wire v2
// RPC primitives, and exits cleanly when ctx is canceled or the link closes.
func (p *ReferencePlugin) Run(ctx context.Context) error {
	link, err := p.dial(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = link.Close() }()

	sessCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	sendCh := make(chan []byte, 128)
	var wg sync.WaitGroup

	// Writer goroutine.
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer cancel()
		for {
			select {
			case <-sessCtx.Done():
				return
			case payload := <-sendCh:
				wctx, wcancel := context.WithTimeout(sessCtx, 5*time.Second)
				wErr := link.WriteFrame(wctx, payload)
				wcancel()
				if wErr != nil {
					return
				}
			}
		}
	}()

	enqueue := func(ctx context.Context, f wireFrame) error {
		raw, err := json.Marshal(f)
		if err != nil {
			return err
		}
		select {
		case sendCh <- raw:
			return nil
		case <-sessCtx.Done():
			return sessCtx.Err()
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	tryEnqueue := func(f wireFrame) bool {
		raw, err := json.Marshal(f)
		if err != nil {
			return false
		}
		select {
		case <-sessCtx.Done():
			return false
		default:
		}
		select {
		case sendCh <- raw:
			return true
		default:
			return false
		}
	}

	callHost := func(callCtx context.Context, method string, params any) (json.RawMessage, error) {
		id := p.nextID.Add(1)
		var rawParams json.RawMessage
		if params != nil {
			b, err := json.Marshal(params)
			if err != nil {
				return nil, err
			}
			rawParams = b
		}
		ch := make(chan wireFrame, 1)
		p.pendingMu.Lock()
		p.pending[id] = ch
		p.pendingMu.Unlock()

		if err := enqueue(callCtx, wireFrame{
			JSONRPC: wireJSONRPCVersion,
			ID:      id,
			Method:  method,
			Params:  rawParams,
		}); err != nil {
			p.pendingMu.Lock()
			delete(p.pending, id)
			p.pendingMu.Unlock()
			return nil, err
		}

		select {
		case resp, ok := <-ch:
			if !ok {
				return nil, io.EOF
			}
			if resp.Error != nil {
				return nil, resp.Error
			}
			return resp.Result, nil
		case <-sessCtx.Done():
			p.pendingMu.Lock()
			delete(p.pending, id)
			p.pendingMu.Unlock()
			return nil, sessCtx.Err()
		case <-callCtx.Done():
			p.pendingMu.Lock()
			delete(p.pending, id)
			p.pendingMu.Unlock()
			return nil, callCtx.Err()
		}
	}

	// Reader goroutine.
	readErrCh := make(chan error, 1)
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer cancel()
		for {
			raw, rErr := link.ReadFrame(sessCtx)
			if rErr != nil {
				readErrCh <- rErr
				return
			}
			var frame wireFrame
			if err := json.Unmarshal(raw, &frame); err != nil {
				_ = tryEnqueue(wireFrame{
					JSONRPC: wireJSONRPCVersion,
					Error:   &wireRPCError{Code: codeParseError, Message: "invalid json"},
				})
				continue
			}
			if frame.JSONRPC != wireJSONRPCVersion {
				if frame.ID != 0 && frame.Method != "" {
					_ = tryEnqueue(wireFrame{
						JSONRPC: wireJSONRPCVersion,
						ID:      frame.ID,
						Error:   &wireRPCError{Code: codeInvalidRequest, Message: fmt.Sprintf("invalid jsonrpc version %q", frame.JSONRPC)},
					})
				}
				continue
			}
			if frame.Method == "" && frame.ID != 0 {
				p.pendingMu.Lock()
				ch, ok := p.pending[frame.ID]
				if ok {
					delete(p.pending, frame.ID)
				}
				p.pendingMu.Unlock()
				if ok {
					ch <- frame
					close(ch)
				}
				continue
			}
			if frame.Method == "" {
				continue
			}
			if frame.Method == methodRPCCancel {
				var cp wireCancelParams
				if json.Unmarshal(frame.Params, &cp) == nil && cp.ID != 0 {
					p.inFlightMu.Lock()
					entry, ok := p.inFlight[cp.ID]
					p.inFlightMu.Unlock()
					if ok && entry.cancel != nil {
						entry.cancel()
					}
				}
				continue
			}
			select {
			case p.reqSem <- struct{}{}:
				reqCtx, reqCancel := context.WithCancel(sessCtx)
				var entry inFlightEntry
				if frame.ID != 0 {
					p.inFlightMu.Lock()
					if _, dup := p.inFlight[frame.ID]; dup {
						p.inFlightMu.Unlock()
						reqCancel()
						<-p.reqSem
						_ = tryEnqueue(wireFrame{
							JSONRPC: wireJSONRPCVersion,
							ID:      frame.ID,
							Error:   &wireRPCError{Code: codeInvalidRequest, Message: fmt.Sprintf("duplicate in-flight request id %d", frame.ID)},
						})
						continue
					}
					p.inFlightSeq++
					entry = inFlightEntry{seq: p.inFlightSeq, cancel: reqCancel}
					p.inFlight[frame.ID] = entry
					p.inFlightMu.Unlock()
				}
				wg.Add(1)
				go func(f wireFrame, rCtx context.Context, rCancel context.CancelFunc, e inFlightEntry) {
					defer wg.Done()
					defer func() { <-p.reqSem }()
					p.handleRequestWithEntry(sessCtx, rCtx, rCancel, f, e, enqueue)
				}(frame, reqCtx, reqCancel, entry)
			default:
				if frame.ID != 0 {
					_ = tryEnqueue(wireFrame{
						JSONRPC: wireJSONRPCVersion,
						ID:      frame.ID,
						Error:   &wireRPCError{Code: codeInternalError, Message: "too many concurrent requests"},
					})
				}
			}
		}
	}()

	// Handshake: plugin.register
	regCtx, regCancel := context.WithTimeout(sessCtx, 5*time.Second)
	_, regErr := callHost(regCtx, methodPluginRegister, wireRegisterParams{
		PluginSlug:        p.cfg.Slug,
		Version:           p.cfg.Version,
		Transport:         p.cfg.Transport,
		Capabilities:      []string{methodToolList, methodToolInvoke, methodSearchQuery, methodResourceResolve, methodEventDeliver, methodPluginHealth, methodRPCCancel},
		Tools:             p.Tools(),
		SearchProvider:    p.searchProviderName(),
		ResourceProviders: p.resourceProviderNames(),
		Manifest:          p.ManifestV2(),
	})
	regCancel()
	if regErr != nil {
		cancel()
		_ = link.Close()
		wg.Wait()
		return fmt.Errorf("ext-reference plugin.register: %w", regErr)
	}
	p.readyOnce.Do(func() { close(p.readyCh) })

	// Periodic plugin.health heartbeat.
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(p.cfg.HeartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-sessCtx.Done():
				return
			case <-ticker.C:
				healthy := true
				hbCtx, hbCancel := context.WithTimeout(sessCtx, 3*time.Second)
				_, err := callHost(hbCtx, methodPluginHealth, wireHealthReport{
					PluginSlug: p.cfg.Slug,
					Healthy:    &healthy,
					State:      "ready",
					Message:    "ext-reference alive",
				})
				hbCancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	<-sessCtx.Done()
	p.cancelAllInFlight()
	_ = link.Close()
	wg.Wait()

	if ctx.Err() != nil {
		return nil
	}
	select {
	case err := <-readErrCh:
		if errors.Is(err, io.EOF) || errors.Is(err, context.Canceled) {
			return nil
		}
		return err
	default:
		return nil
	}
}

func (p *ReferencePlugin) dial(ctx context.Context) (frameLink, error) {
	if p.cfg.Transport == string(extsdk.TransportUnixSocket) {
		if strings.TrimSpace(p.cfg.SocketPath) == "" {
			return nil, errors.New("ext-reference: --socket is required for unix_socket transport")
		}
		var d net.Dialer
		conn, err := d.DialContext(ctx, "unix", p.cfg.SocketPath)
		if err != nil {
			return nil, fmt.Errorf("ext-reference: dial uds %q: %w", p.cfg.SocketPath, err)
		}
		return newUDSLink(conn), nil
	}

	if p.cfg.Transport == string(extsdk.TransportStreamableHTTP) {
		return dialHTTPStreamLink(ctx, p.cfg.Endpoint, p.cfg.Token)
	}

	if strings.TrimSpace(p.cfg.Endpoint) == "" {
		return nil, errors.New("ext-reference: --endpoint is required for reverse_ws transport")
	}
	opts := &websocket.DialOptions{}
	if tok := strings.TrimSpace(p.cfg.Token); tok != "" {
		opts.HTTPHeader = http.Header{headerPluginToken: []string{tok}}
	}
	conn, _, err := websocket.Dial(ctx, p.cfg.Endpoint, opts)
	if err != nil {
		return nil, fmt.Errorf("ext-reference: dial ws %q: %w", p.cfg.Endpoint, err)
	}
	conn.SetReadLimit(defaultMaxFrameBytes)
	return &wsLink{conn: conn}, nil
}

func (p *ReferencePlugin) cancelAllInFlight() {
	p.inFlightMu.Lock()
	for id, entry := range p.inFlight {
		if entry.cancel != nil {
			entry.cancel()
		}
		delete(p.inFlight, id)
	}
	p.inFlightMu.Unlock()
}

func (p *ReferencePlugin) handleRequest(parentCtx context.Context, frame wireFrame, enqueue func(context.Context, wireFrame) error) {
	reqCtx, reqCancel := context.WithCancel(parentCtx)
	var entry inFlightEntry
	if frame.ID != 0 {
		p.inFlightMu.Lock()
		p.inFlightSeq++
		entry = inFlightEntry{seq: p.inFlightSeq, cancel: reqCancel}
		p.inFlight[frame.ID] = entry
		p.inFlightMu.Unlock()
	}
	p.handleRequestWithEntry(parentCtx, reqCtx, reqCancel, frame, entry, enqueue)
}

func (p *ReferencePlugin) handleRequestWithEntry(parentCtx, reqCtx context.Context, reqCancel context.CancelFunc, frame wireFrame, entry inFlightEntry, enqueue func(context.Context, wireFrame) error) {
	if frame.ID != 0 {
		defer func() {
			p.inFlightMu.Lock()
			if cur, ok := p.inFlight[frame.ID]; ok && cur.seq == entry.seq {
				delete(p.inFlight, frame.ID)
			}
			p.inFlightMu.Unlock()
			reqCancel()
		}()
	} else {
		defer reqCancel()
	}

	res, rpcErr := p.dispatch(reqCtx, frame.Method, frame.Params)
	if frame.ID == 0 {
		return
	}
	_ = enqueue(parentCtx, wireFrame{
		JSONRPC: wireJSONRPCVersion,
		ID:      frame.ID,
		Result:  res,
		Error:   rpcErr,
	})
}

func (p *ReferencePlugin) dispatch(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, *wireRPCError) {
	switch method {
	case methodPluginHealth:
		b, _ := json.Marshal(extsdk.HealthStatus{
			Healthy:   true,
			State:     "ready",
			Message:   "ext-reference ok",
			CheckedAt: time.Now().UTC(),
			Details: map[string]string{
				"slug":      p.cfg.Slug,
				"version":   p.cfg.Version,
				"transport": p.cfg.Transport,
			},
		})
		return b, nil

	case methodToolList:
		b, _ := json.Marshal(p.Tools())
		return b, nil

	case methodToolInvoke, methodToolCall:
		var inv extsdk.ToolInvocation
		if err := json.Unmarshal(params, &inv); err != nil {
			return nil, &wireRPCError{Code: codeInvalidParams, Message: "invalid tool invocation: " + err.Error()}
		}
		res, rpcErr := p.executeTool(ctx, inv)
		if rpcErr != nil {
			return nil, rpcErr
		}
		b, _ := json.Marshal(res)
		return b, nil

	case methodSearchQuery:
		var sq wireSearchQueryParams
		if err := json.Unmarshal(params, &sq); err != nil {
			return nil, &wireRPCError{Code: codeInvalidParams, Message: "invalid search.query params: " + err.Error()}
		}
		b, _ := json.Marshal(p.handleSearch(sq.Query))
		return b, nil

	case methodResourceResolve:
		var rr wireResourceResolveParams
		if err := json.Unmarshal(params, &rr); err != nil {
			return nil, &wireRPCError{Code: codeInvalidParams, Message: "invalid resource.resolve params: " + err.Error()}
		}
		resolved, rpcErr := p.handleResolve(rr.URI)
		if rpcErr != nil {
			return nil, rpcErr
		}
		b, _ := json.Marshal(resolved)
		return b, nil

	case methodEventDeliver:
		var ed wireEventDeliverParams
		if err := json.Unmarshal(params, &ed); err != nil {
			return nil, &wireRPCError{Code: codeInvalidParams, Message: "invalid event.deliver params: " + err.Error()}
		}
		if ed.Event != nil {
			p.mu.Lock()
			p.deliveredTypes = append(p.deliveredTypes, ed.Event.Type)
			p.mu.Unlock()
		}
		return json.RawMessage(`{"ok":true}`), nil

	default:
		return nil, &wireRPCError{Code: codeMethodNotFound, Message: fmt.Sprintf("unsupported method %q", method)}
	}
}

func (p *ReferencePlugin) executeTool(ctx context.Context, inv extsdk.ToolInvocation) (*extsdk.ToolResult, *wireRPCError) {
	switch inv.ToolName {
	case "ext_ref_echo":
		var args struct {
			Message string `json:"message"`
			DelayMS int    `json:"delay_ms"`
		}
		if len(inv.Arguments) > 0 {
			_ = json.Unmarshal(inv.Arguments, &args)
		}
		if args.DelayMS > 0 {
			timer := time.NewTimer(time.Duration(args.DelayMS) * time.Millisecond)
			defer timer.Stop()
			select {
			case <-ctx.Done():
				return nil, &wireRPCError{Code: codeCanceled, Message: ctx.Err().Error()}
			case <-timer.C:
			}
		}
		data, _ := json.Marshal(map[string]any{
			"echo":       args.Message,
			"plugin":     p.cfg.Slug,
			"space_slug": inv.SpaceSlug,
		})
		return &extsdk.ToolResult{
			Content: "echo: " + args.Message,
			Data:    data,
		}, nil

	case "ext_ref_doc_get":
		var args struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(inv.Arguments, &args); err != nil || strings.TrimSpace(args.ID) == "" {
			return nil, &wireRPCError{Code: codeInvalidParams, Message: "id argument is required"}
		}
		p.mu.RLock()
		doc, ok := p.docs[strings.TrimSpace(args.ID)]
		p.mu.RUnlock()
		if !ok {
			return &extsdk.ToolResult{Content: "document not found", IsError: true}, nil
		}
		data, _ := json.Marshal(doc)
		return &extsdk.ToolResult{Content: doc.Title + "\n" + doc.Body, Data: data}, nil

	default:
		return nil, &wireRPCError{Code: codeMethodNotFound, Message: fmt.Sprintf("unknown tool %q", inv.ToolName)}
	}
}

func (p *ReferencePlugin) handleSearch(q extsdk.SearchQuery) *extsdk.SearchResponse {
	needle := strings.ToLower(strings.TrimSpace(q.Query))
	spaceFilter := make(map[string]bool, len(q.SpaceSlugs))
	for _, s := range q.SpaceSlugs {
		spaceFilter[strings.ToLower(strings.TrimSpace(s))] = true
	}

	p.mu.RLock()
	hits := make([]extsdk.SearchHit, 0, len(p.docs))
	for _, doc := range p.docs {
		if len(spaceFilter) > 0 && !spaceFilter[strings.ToLower(doc.SpaceSlug)] {
			continue
		}
		hay := strings.ToLower(doc.Title + " " + doc.Body)
		if needle == "" || strings.Contains(hay, needle) {
			prov := p.searchProviderName()
			hits = append(hits, extsdk.SearchHit{
				URI:       fmt.Sprintf("fdb://%s/%s/doc/%s", doc.SpaceSlug, prov, doc.ID),
				Title:     doc.Title,
				Snippet:   doc.Body,
				Kind:      "doc",
				Provider:  prov,
				SpaceSlug: doc.SpaceSlug,
				Score:     1.0,
				UpdatedAt: doc.UpdatedAt,
			})
		}
	}
	p.mu.RUnlock()

	sort.Slice(hits, func(i, j int) bool { return hits[i].URI < hits[j].URI })
	if q.Limit > 0 && len(hits) > q.Limit {
		hits = hits[:q.Limit]
	}
	return &extsdk.SearchResponse{
		Hits:      hits,
		TotalHint: len(hits),
	}
}

func (p *ReferencePlugin) handleResolve(rawURI string) (*extsdk.ResolvedResource, *wireRPCError) {
	uri, err := extsdk.ParseURI(rawURI)
	if err != nil {
		return nil, &wireRPCError{Code: codeInvalidParams, Message: err.Error()}
	}
	p.mu.RLock()
	doc, ok := p.docs[uri.ResourceID]
	p.mu.RUnlock()
	if !ok {
		return nil, &wireRPCError{Code: codeInvalidParams, Message: fmt.Sprintf("document %q not found", uri.ResourceID)}
	}
	return &extsdk.ResolvedResource{
		URI:       uri.String(),
		Title:     doc.Title,
		Kind:      "doc",
		Provider:  p.searchProviderName(),
		SpaceSlug: doc.SpaceSlug,
		MimeType:  "text/markdown",
		Summary:   doc.Body,
		UpdatedAt: doc.UpdatedAt,
		Metadata:  map[string]any{"plugin": p.cfg.Slug, "id": doc.ID},
	}, nil
}
