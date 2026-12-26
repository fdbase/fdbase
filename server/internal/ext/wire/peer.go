package wire

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	// ErrPeerClosed is returned when sending or awaiting an RPC on a closed Peer.
	ErrPeerClosed = errors.New("wire: peer connection closed")
	// ErrInvalidMethod is returned when a caller invokes an empty or disallowed method name.
	ErrInvalidMethod = errors.New("wire: unsupported rpc method")
)

const (
	defaultOutboundQueueSize     = 256
	defaultWriteTimeout          = 5 * time.Second
	defaultRPCTimeout            = 15 * time.Second
	defaultReadTimeout           = 10 * time.Second
	defaultInboundRequestTimeout = 60 * time.Second
	defaultMaxConcurrentRequests = 64
	defaultWSPingInterval        = 25 * time.Second
	defaultWSStaleTimeout        = 90 * time.Second
)

// Transport abstracts the physical framed bidirectional link (unix_socket or reverse_ws).
type Transport interface {
	Kind() extsdk.TransportType
	ReadFrame(ctx context.Context) ([]byte, error)
	WriteFrame(ctx context.Context, payload []byte) error
	Close() error
}

// deadlineWriter is optionally implemented by transports that can apply a write deadline
// directly without allocating a per-frame context.WithTimeout timer.
type deadlineWriter interface {
	WriteFrameDeadline(deadline time.Time, payload []byte) error
}

// Pinger is optionally implemented by transports supporting transport-level ping/pong (e.g. Reverse WS).
type Pinger interface {
	Ping(ctx context.Context) error
}

// livenessReporter is optionally implemented by transports that receive transport-level heartbeats
// (such as Streamable HTTP SSE ping events) and refresh Peer liveness without an application frame.
type livenessReporter interface {
	SetOnAlive(fn func())
}

// PeerOption mutates PeerOptions functionally.
type PeerOption func(*PeerOptions)

// WithInboundRequestTimeout overrides the per-request timeout enforced on inbound RPC handlers.
// Defaults to 60s when unset (0); pass a negative duration to disable inbound request timeouts.
func WithInboundRequestTimeout(d time.Duration) PeerOption {
	return func(o *PeerOptions) {
		if o != nil {
			o.InboundRequestTimeout = d
		}
	}
}

// WithAllowedPeerUID overrides the allowed OS peer UID verified on UDS connections (defaults to os.Geteuid()).
func WithAllowedPeerUID(uid int) PeerOption {
	return func(o *PeerOptions) {
		if o != nil {
			v := uid
			o.AllowedPeerUID = &v
		}
	}
}

// Apply returns a copy of o with all non-nil PeerOptions applied.
func (o PeerOptions) Apply(opts ...PeerOption) PeerOptions {
	for _, opt := range opts {
		if opt != nil {
			opt(&o)
		}
	}
	return o
}

// HandlerFunc processes an incoming RPC request or notification on a Peer.
// Returning an *RPCError preserves its JSON-RPC error code; any other non-nil error
// is encoded as CodeInternalError.
type HandlerFunc func(ctx context.Context, method string, params json.RawMessage, attachments []AttachmentRef) (json.RawMessage, []AttachmentRef, error)

// PeerOptions configures a wire v2 Peer.
type PeerOptions struct {
	PluginSlug            string
	PinnedSlug            string
	OutboundQueueSize     int
	MaxFrameBytes         uint32
	WriteTimeout          time.Duration
	ReadTimeout           time.Duration
	DefaultRPCTimeout     time.Duration
	InboundRequestTimeout time.Duration
	PingInterval          time.Duration
	StaleTimeout          time.Duration
	MaxConcurrentRequests int
	AllowedPeerUID        *int
	AllowedPeerUIDs       []int
	AllowPeerUID          func(uid int) bool
	SocketGID             int
	Handler               HandlerFunc
	OnClose               func(*Peer)
}

type traceparentContextKey struct{}

// WithTraceparent attaches a W3C traceparent header value onto ctx for propagation across wire.Frame.
func WithTraceparent(ctx context.Context, traceparent string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if traceparent == "" {
		return ctx
	}
	return context.WithValue(ctx, traceparentContextKey{}, traceparent)
}

// TraceparentFromContext returns the W3C traceparent value carried on ctx, if any.
func TraceparentFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	v, _ := ctx.Value(traceparentContextKey{}).(string)
	return v
}

type inFlightEntry struct {
	seq    uint64
	cancel context.CancelFunc
}

type rpcOutcome struct {
	result      json.RawMessage
	attachments []AttachmentRef
	err         error
}

type peerHTTPStream struct {
	chunkCh chan HTTPStreamChunkParams
	closeCh chan string
	done    chan struct{}
	once    sync.Once
}

func newPeerHTTPStream() *peerHTTPStream {
	return &peerHTTPStream{
		chunkCh: make(chan HTTPStreamChunkParams, 64),
		closeCh: make(chan string, 1),
		done:    make(chan struct{}),
	}
}

func (s *peerHTTPStream) finish(errMsg string) {
	s.once.Do(func() {
		select {
		case s.closeCh <- errMsg:
		default:
		}
		close(s.done)
	})
}

// Peer runs a full-duplex Framed JSON-RPC 2.0 session over any Transport (UDS or Reverse WS)
// with monotonic uint64 request IDs, single-pass JSON serialization, context-aware blocking
// backpressure (never silently dropping frames), and end-to-end rpc.cancel propagation.
type Peer struct {
	transport      Transport
	poolSafe       bool
	writeTimeout   time.Duration
	defaultTimeout time.Duration
	inboundTimeout time.Duration
	pingInterval   time.Duration
	staleTimeout   time.Duration
	handler        HandlerFunc
	onClose        func(*Peer)

	slugMu     sync.RWMutex
	pluginSlug string
	pinnedSlug string

	nextID atomic.Uint64

	lastAppNS  atomic.Int64
	lastPongNS atomic.Int64

	pendingMu sync.Mutex
	pending   map[uint64]chan rpcOutcome

	inFlightMu  sync.Mutex
	inFlight    map[uint64]inFlightEntry
	inFlightSeq uint64

	streamsMu sync.Mutex
	streams   map[string]*peerHTTPStream

	reqSem      chan struct{}
	sendCh      chan outboundFrame // Control Fast-Lane (<= 16 KiB, cancels, heartbeats, control RPCs)
	dataSendCh  chan outboundFrame // Chunked Data-Lane (> 16 KiB, http.stream_chunk, bulk batches)
	closed      chan struct{}
	closeOnce   sync.Once
	onCloseOnce sync.Once
	ctx         context.Context
	cancel      context.CancelFunc
	wg          sync.WaitGroup
}

// NewPeer wraps transport in an active Peer and starts its reader and writer loops.
func NewPeer(transport Transport, opts PeerOptions) *Peer {
	p := newPeer(transport, opts)
	p.start()
	return p
}

func newPeer(transport Transport, opts PeerOptions) *Peer {
	qSize := opts.OutboundQueueSize
	if qSize <= 0 {
		qSize = defaultOutboundQueueSize
	}
	wTimeout := opts.WriteTimeout
	if wTimeout <= 0 {
		wTimeout = defaultWriteTimeout
	}
	rpcTimeout := opts.DefaultRPCTimeout
	if rpcTimeout <= 0 {
		rpcTimeout = defaultRPCTimeout
	}
	inboundTimeout := opts.InboundRequestTimeout
	if inboundTimeout == 0 {
		inboundTimeout = defaultInboundRequestTimeout
	}
	maxConc := opts.MaxConcurrentRequests
	if maxConc <= 0 {
		maxConc = defaultMaxConcurrentRequests
	}

	pinned := opts.PinnedSlug
	if pinned == "" && opts.PluginSlug != "" {
		pinned = opts.PluginSlug
	}

	poolSafe := false
	switch transport.(type) {
	case *udsTransport, *wsTransport, *httpStreamServerTransport, *httpStreamClientTransport:
		poolSafe = true
	}

	ctx, cancel := context.WithCancel(context.Background())
	nowNS := time.Now().UTC().UnixNano()
	p := &Peer{
		transport:      transport,
		poolSafe:       poolSafe,
		writeTimeout:   wTimeout,
		defaultTimeout: rpcTimeout,
		inboundTimeout: inboundTimeout,
		pingInterval:   opts.PingInterval,
		staleTimeout:   opts.StaleTimeout,
		handler:        opts.Handler,
		onClose:        opts.OnClose,
		pluginSlug:     opts.PluginSlug,
		pinnedSlug:     pinned,
		pending:        make(map[uint64]chan rpcOutcome),
		inFlight:       make(map[uint64]inFlightEntry),
		streams:        make(map[string]*peerHTTPStream),
		reqSem:         make(chan struct{}, maxConc),
		sendCh:         make(chan outboundFrame, qSize),
		dataSendCh:     make(chan outboundFrame, qSize),
		closed:         make(chan struct{}),
		ctx:            ctx,
		cancel:         cancel,
	}
	p.lastAppNS.Store(nowNS)
	p.lastPongNS.Store(nowNS)
	if lr, ok := transport.(livenessReporter); ok {
		lr.SetOnAlive(p.touchPong)
	}
	return p
}

func (p *Peer) start() {
	p.wg.Add(2)
	go p.writerLoop()
	go p.readerLoop()
	if pinger, ok := p.transport.(Pinger); ok && p.pingInterval > 0 {
		p.wg.Add(1)
		go p.pingLoop(pinger)
	}
}

func (p *Peer) touchApp() {
	p.lastAppNS.Store(time.Now().UTC().UnixNano())
}

func (p *Peer) lastApp() time.Time {
	return time.Unix(0, p.lastAppNS.Load()).UTC()
}

func (p *Peer) touchPong() {
	p.lastPongNS.Store(time.Now().UTC().UnixNano())
}

func (p *Peer) lastAlive() time.Time {
	app := p.lastAppNS.Load()
	pong := p.lastPongNS.Load()
	if pong > app {
		return time.Unix(0, pong).UTC()
	}
	return time.Unix(0, app).UTC()
}

// LastPong returns the timestamp of the last successful transport-level Pong or SSE heartbeat.
func (p *Peer) LastPong() time.Time {
	return time.Unix(0, p.lastPongNS.Load()).UTC()
}

// LastAlive returns the most recent liveness timestamp across application frames and transport heartbeats.
func (p *Peer) LastAlive() time.Time {
	return p.lastAlive()
}

// LastAppActivity returns the timestamp of the last received application-level frame.
func (p *Peer) LastAppActivity() time.Time {
	return p.lastApp()
}

// PinnedSlug returns the immutable authenticated/registered plugin slug pinned to this Peer.
func (p *Peer) PinnedSlug() string {
	p.slugMu.RLock()
	defer p.slugMu.RUnlock()
	return p.pinnedSlug
}

// PinPluginSlug binds slug to this Peer if unpinned, or verifies it matches the existing pinned slug.
func (p *Peer) PinPluginSlug(slug string) bool {
	p.slugMu.Lock()
	defer p.slugMu.Unlock()
	if p.pinnedSlug != "" && p.pinnedSlug != slug {
		return false
	}
	p.pinnedSlug = slug
	p.pluginSlug = slug
	return true
}

func (p *Peer) pingLoop(pinger Pinger) {
	defer p.wg.Done()
	ticker := time.NewTicker(p.pingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-p.closed:
			return
		case <-p.ctx.Done():
			return
		case <-ticker.C:
			if p.staleTimeout > 0 && time.Since(p.lastAlive()) > p.staleTimeout {
				p.closeAsync()
				return
			}
			pingTimeout := p.writeTimeout
			if p.staleTimeout > 0 && p.staleTimeout < pingTimeout {
				pingTimeout = p.staleTimeout
			}
			if pingTimeout <= 0 {
				pingTimeout = defaultWriteTimeout
			}
			pCtx, cancel := context.WithTimeout(p.ctx, pingTimeout)
			err := pinger.Ping(pCtx)
			cancel()
			if err != nil {
				p.closeAsync()
				return
			}
			// Successful transport-level Pong / SSE heartbeat refreshes liveness so idle healthy plugins are not falsely evicted.
			p.touchPong()
		}
	}
}

// TransportKind returns the underlying physical transport (unix_socket or reverse_ws).
func (p *Peer) TransportKind() extsdk.TransportType {
	return p.transport.Kind()
}

// PluginSlug returns the plugin slug bound to this Peer.
func (p *Peer) PluginSlug() string {
	p.slugMu.RLock()
	defer p.slugMu.RUnlock()
	return p.pluginSlug
}

// SetPluginSlug updates the bound plugin slug (called during plugin.register handshake).
func (p *Peer) SetPluginSlug(slug string) {
	p.slugMu.Lock()
	p.pluginSlug = slug
	p.slugMu.Unlock()
}

// Closed returns a channel that is closed when the Peer shuts down.
func (p *Peer) Closed() <-chan struct{} {
	return p.closed
}

// IsClosed reports whether the Peer has started closing.
func (p *Peer) IsClosed() bool {
	select {
	case <-p.closed:
		return true
	default:
		return false
	}
}

// ActiveRPCs returns the current number of pending outbound and in-flight inbound RPCs.
func (p *Peer) ActiveRPCs() int {
	if p == nil {
		return 0
	}
	p.pendingMu.Lock()
	nPending := len(p.pending)
	p.pendingMu.Unlock()
	p.inFlightMu.Lock()
	nInFlight := len(p.inFlight)
	p.inFlightMu.Unlock()
	return nPending + nInFlight
}

// Drain waits until all in-flight inbound and pending outbound RPCs complete, the peer closes,
// or ctx expires. Callers typically follow Drain with Close during upgrades or graceful hibernation.
func (p *Peer) Drain(ctx context.Context) error {
	if p == nil || p.IsClosed() {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if p.ActiveRPCs() == 0 {
		return nil
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-p.closed:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if p.ActiveRPCs() == 0 {
				return nil
			}
		}
	}
}

var rpcOutcomeChanPool = sync.Pool{
	New: func() any {
		return make(chan rpcOutcome, 1)
	},
}

// Call sends a JSON-RPC 2.0 request using a monotonic uint64 ID and waits for the response.
// If ctx is canceled before a response arrives, Call sends an `rpc.cancel` notification
// to the remote peer and returns ctx.Err().
func (p *Peer) Call(ctx context.Context, method string, params json.RawMessage, attachments ...AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
	if !IsSupportedMethod(method) {
		return nil, nil, fmt.Errorf("%w: %q", ErrInvalidMethod, method)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline && p.defaultTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, p.defaultTimeout)
		defer cancel()
	}

	id := p.nextID.Add(1)
	respCh := rpcOutcomeChanPool.Get().(chan rpcOutcome)

	p.pendingMu.Lock()
	select {
	case <-p.closed:
		p.pendingMu.Unlock()
		rpcOutcomeChanPool.Put(respCh)
		return nil, nil, ErrPeerClosed
	default:
		p.pending[id] = respCh
	}
	p.pendingMu.Unlock()

	item, err := p.encodeFrame(Frame{
		JSONRPC:     JSONRPCVersion,
		ID:          id,
		Method:      method,
		Params:      params,
		Attachments: attachments,
		Traceparent: TraceparentFromContext(ctx),
	})
	if err != nil {
		p.deletePending(id)
		return nil, nil, fmt.Errorf("wire: marshal request %q: %w", method, err)
	}

	if err := p.enqueueLane(ctx, item, isControlLaneFrame(method, len(item.data))); err != nil {
		releaseFrameBuf(item)
		p.deletePending(id)
		return nil, nil, err
	}

	select {
	case out := <-respCh:
		// Safe to recycle: dispatchResponse deleted id from p.pending before sending.
		rpcOutcomeChanPool.Put(respCh)
		return out.result, out.attachments, out.err
	case <-p.closed:
		p.deletePending(id)
		return nil, nil, ErrPeerClosed
	case <-ctx.Done():
		p.deletePending(id)
		// Propagate cancellation to remote peer so in-flight handlers abort immediately.
		cancelPayload, _ := json.Marshal(CancelParams{ID: id, Reason: ctx.Err().Error()})
		cancelCtx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		_ = p.Notify(cancelCtx, MethodRPCCancel, cancelPayload)
		cancel()
		return nil, nil, ctx.Err()
	}
}

// Notify sends a one-way JSON-RPC 2.0 notification (no ID, no response expected)
// with context-aware blocking backpressure.
func (p *Peer) Notify(ctx context.Context, method string, params json.RawMessage, attachments ...AttachmentRef) error {
	if !IsSupportedMethod(method) {
		return fmt.Errorf("%w: %q", ErrInvalidMethod, method)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	item, err := p.encodeFrame(Frame{
		JSONRPC:     JSONRPCVersion,
		Method:      method,
		Params:      params,
		Attachments: attachments,
		Traceparent: TraceparentFromContext(ctx),
	})
	if err != nil {
		return fmt.Errorf("wire: marshal notification %q: %w", method, err)
	}
	if err := p.enqueueLane(ctx, item, isControlLaneFrame(method, len(item.data))); err != nil {
		releaseFrameBuf(item)
		return err
	}
	return nil
}

func isControlLaneFrame(method string, payloadBytes int) bool {
	if method == MethodHTTPStreamChunk {
		return false
	}
	if method == MethodRPCCancel || method == MethodPluginHealth {
		return true
	}
	return payloadBytes <= ControlLaneMaxBytes
}

func (p *Peer) enqueueLane(ctx context.Context, payload outboundFrame, controlLane bool) error {
	select {
	case <-p.closed:
		return ErrPeerClosed
	default:
	}

	ch := p.dataSendCh
	if controlLane {
		ch = p.sendCh
		DefaultMetrics.ControlLaneFramesTotal.Add(1)
	} else {
		DefaultMetrics.DataLaneFramesTotal.Add(1)
	}
	select {
	case ch <- payload:
		return nil
	case <-p.closed:
		return ErrPeerClosed
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *Peer) encodeFrame(f Frame) (outboundFrame, error) {
	if p.poolSafe {
		return marshalFramePooled(f)
	}
	raw, err := marshalFrame(f)
	if err != nil {
		return outboundFrame{poolIdx: -1}, err
	}
	return outboundFrame{data: raw, poolIdx: -1}, nil
}

// enqueue pushes a serialized frame onto the appropriate priority lane based on payload size.
func (p *Peer) enqueue(ctx context.Context, payload outboundFrame) error {
	return p.enqueueLane(ctx, payload, len(payload.data) <= ControlLaneMaxBytes)
}

// tryEnqueue attempts a non-blocking send onto sendCh (used inside readerLoop to avoid deadlock).
func (p *Peer) tryEnqueue(payload []byte) bool {
	item := outboundFrame{data: payload, poolIdx: -1}
	select {
	case <-p.closed:
		return false
	default:
	}
	select {
	case p.sendCh <- item:
		return true
	default:
		return false
	}
}

// enqueueControlOrError ensures error/control frames generated on readerLoop are never
// silently dropped under outbound queue saturation: if sendCh is momentarily full, a bounded
// writer goroutine waits up to writeTimeout and closes the wedged peer on timeout.
func (p *Peer) enqueueControlOrError(payload []byte) {
	if p.tryEnqueue(payload) {
		return
	}
	select {
	case <-p.closed:
		return
	default:
	}
	timeout := p.writeTimeout
	if timeout <= 0 {
		timeout = defaultWriteTimeout
	}
	go func() {
		wCtx, cancel := context.WithTimeout(p.ctx, timeout)
		defer cancel()
		if err := p.enqueue(wCtx, outboundFrame{data: payload, poolIdx: -1}); err != nil && !p.IsClosed() {
			p.closeAsync()
		}
	}()
}

func (p *Peer) registerHTTPStream(streamID string) *peerHTTPStream {
	st := newPeerHTTPStream()
	p.streamsMu.Lock()
	if prev, exists := p.streams[streamID]; exists {
		prev.finish("replaced")
	}
	p.streams[streamID] = st
	p.streamsMu.Unlock()
	return st
}

func (p *Peer) unregisterHTTPStream(streamID string, st *peerHTTPStream) {
	p.streamsMu.Lock()
	if cur, ok := p.streams[streamID]; ok && cur == st {
		delete(p.streams, streamID)
	}
	p.streamsMu.Unlock()
}

func (p *Peer) dispatchHTTPStreamChunk(raw json.RawMessage) bool {
	var cp HTTPStreamChunkParams
	if err := json.Unmarshal(raw, &cp); err != nil || cp.StreamID == "" {
		return false
	}
	p.streamsMu.Lock()
	st := p.streams[cp.StreamID]
	p.streamsMu.Unlock()
	if st == nil {
		return false
	}
	select {
	case st.chunkCh <- cp:
	case <-st.done:
	case <-p.closed:
	}
	return true
}

func (p *Peer) dispatchHTTPStreamClose(raw json.RawMessage) bool {
	var cp HTTPStreamCloseParams
	if err := json.Unmarshal(raw, &cp); err != nil || cp.StreamID == "" {
		return false
	}
	p.streamsMu.Lock()
	st := p.streams[cp.StreamID]
	if st != nil {
		delete(p.streams, cp.StreamID)
	}
	p.streamsMu.Unlock()
	if st == nil {
		return false
	}
	st.finish(cp.Error)
	return true
}

func (p *Peer) deletePending(id uint64) {
	p.pendingMu.Lock()
	delete(p.pending, id)
	p.pendingMu.Unlock()
}

// Close shuts down the Peer, cancels all in-flight handlers, unblocks all pending calls,
// waits for all reader/writer/handler goroutines to exit (zero goroutine leaks), and only
// then invokes OnClose so teardown cannot race with in-flight registration/mounting.
func (p *Peer) Close() error {
	var closeErr error
	p.closeOnce.Do(func() {
		close(p.closed)
		p.cancel()
		closeErr = p.transport.Close()

		// Cancel all active incoming handlers.
		p.inFlightMu.Lock()
		for id, entry := range p.inFlight {
			if entry.cancel != nil {
				entry.cancel()
			}
			delete(p.inFlight, id)
		}
		p.inFlightMu.Unlock()

		// Wake all pending outbound Call waiters.
		p.pendingMu.Lock()
		for id, ch := range p.pending {
			ch <- rpcOutcome{err: ErrPeerClosed}
			delete(p.pending, id)
		}
		p.pendingMu.Unlock()

		// Terminate any open HTTP streams.
		p.streamsMu.Lock()
		for id, st := range p.streams {
			st.finish(ErrPeerClosed.Error())
			delete(p.streams, id)
		}
		p.streamsMu.Unlock()
	})
	p.wg.Wait()
	p.onCloseOnce.Do(func() {
		if p.onClose != nil {
			p.onClose(p)
		}
	})
	return closeErr
}

func (p *Peer) closeAsync() {
	go func() {
		_ = p.Close()
	}()
}

func (p *Peer) writerLoop() {
	defer p.wg.Done()
	dw, hasDW := p.transport.(deadlineWriter)
	writeItem := func(item outboundFrame) bool {
		var err error
		if hasDW {
			var dl time.Time
			if p.writeTimeout > 0 {
				dl = time.Now().Add(p.writeTimeout)
			}
			err = dw.WriteFrameDeadline(dl, item.data)
		} else {
			writeCtx := p.ctx
			var cancel context.CancelFunc
			if p.writeTimeout > 0 {
				writeCtx, cancel = context.WithTimeout(p.ctx, p.writeTimeout)
			}
			err = p.transport.WriteFrame(writeCtx, item.data)
			if cancel != nil {
				cancel()
			}
		}
		releaseFrameBuf(item)
		if err != nil {
			p.closeAsync()
			return false
		}
		DefaultMetrics.FramesSentTotal.Add(1)
		return true
	}

	for {
		// Strict priority: always drain Control Fast-Lane before scheduling Data-Lane frames.
		select {
		case <-p.closed:
			return
		case item := <-p.sendCh:
			if !writeItem(item) {
				return
			}
			continue
		default:
		}
		select {
		case <-p.closed:
			return
		case item := <-p.sendCh:
			if !writeItem(item) {
				return
			}
		case item := <-p.dataSendCh:
			if !writeItem(item) {
				return
			}
		}
	}
}

func (p *Peer) readerLoop() {
	defer p.wg.Done()
	for {
		raw, err := p.transport.ReadFrame(p.ctx)
		if err != nil {
			p.closeAsync()
			return
		}
		p.touchApp()
		DefaultMetrics.FramesRecvTotal.Add(1)

		var frame Frame
		if err := unmarshalFrame(raw, &frame); err != nil {
			errFrame, _ := json.Marshal(Frame{
				JSONRPC: JSONRPCVersion,
				Error:   &RPCError{Code: CodeParseError, Message: "invalid json frame"},
			})
			p.enqueueControlOrError(errFrame)
			continue
		}

		// Strictly enforce JSON-RPC 2.0 version on all incoming frames.
		if frame.JSONRPC != JSONRPCVersion {
			if frame.ID != 0 && frame.Method != "" {
				errFrame, _ := json.Marshal(Frame{
					JSONRPC: JSONRPCVersion,
					ID:      frame.ID,
					Error:   &RPCError{Code: CodeInvalidRequest, Message: fmt.Sprintf("invalid jsonrpc version %q", frame.JSONRPC)},
				})
				p.enqueueControlOrError(errFrame)
			}
			continue
		}

		// Response frame (no method, has ID).
		if frame.Method == "" && frame.ID != 0 {
			p.dispatchResponse(frame)
			continue
		}

		// Ignore id-less frames with no method (e.g., parse error replies from remote peer).
		if frame.Method == "" {
			continue
		}

		// Cancellation notification: immediately cancel matching in-flight handler context.
		if frame.Method == MethodRPCCancel {
			var cp CancelParams
			if err := json.Unmarshal(frame.Params, &cp); err == nil && cp.ID != 0 {
				p.inFlightMu.Lock()
				entry, ok := p.inFlight[cp.ID]
				p.inFlightMu.Unlock()
				if ok && entry.cancel != nil {
					entry.cancel()
				}
			}
			continue
		}

		// Streaming HTTP chunk/close notifications bypass reqSem so active SSE streams never starve.
		if frame.Method == MethodHTTPStreamChunk && p.dispatchHTTPStreamChunk(frame.Params) {
			if frame.ID != 0 {
				ack, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: frame.ID, Result: json.RawMessage(`{"ok":true}`)})
				p.enqueueControlOrError(ack)
			}
			continue
		}
		if frame.Method == MethodHTTPStreamClose && p.dispatchHTTPStreamClose(frame.Params) {
			if frame.ID != 0 {
				ack, _ := json.Marshal(Frame{JSONRPC: JSONRPCVersion, ID: frame.ID, Result: json.RawMessage(`{"ok":true}`)})
				p.enqueueControlOrError(ack)
			}
			continue
		}

		// Incoming RPC request or notification bounded by reqSem (non-blocking so rpc.cancel & responses keep flowing).
		select {
		case p.reqSem <- struct{}{}:
			var (
				reqCtx    context.Context
				reqCancel context.CancelFunc
			)
			if p.inboundTimeout > 0 {
				reqCtx, reqCancel = context.WithTimeout(p.ctx, p.inboundTimeout)
			} else {
				reqCtx, reqCancel = context.WithCancel(p.ctx)
			}
			if frame.Traceparent != "" {
				reqCtx = WithTraceparent(reqCtx, frame.Traceparent)
			}
			var entry inFlightEntry
			if frame.ID != 0 {
				// Register inFlight synchronously on readerLoop before spawning goroutine so
				// back-to-back rpc.cancel frames can never race ahead of registration.
				p.inFlightMu.Lock()
				if _, dup := p.inFlight[frame.ID]; dup {
					p.inFlightMu.Unlock()
					reqCancel()
					<-p.reqSem
					errFrame, _ := json.Marshal(Frame{
						JSONRPC: JSONRPCVersion,
						ID:      frame.ID,
						Error:   &RPCError{Code: CodeInvalidRequest, Message: fmt.Sprintf("duplicate in-flight request id %d", frame.ID)},
					})
					p.enqueueControlOrError(errFrame)
					continue
				}
				p.inFlightSeq++
				entry = inFlightEntry{seq: p.inFlightSeq, cancel: reqCancel}
				p.inFlight[frame.ID] = entry
				p.inFlightMu.Unlock()
			}
			p.wg.Add(1)
			go func(f Frame, rCtx context.Context, rCancel context.CancelFunc, e inFlightEntry) {
				p.handleRequest(f, rCtx, rCancel, e)
			}(frame, reqCtx, reqCancel, entry)
		default:
			if frame.ID != 0 {
				errFrame, _ := json.Marshal(Frame{
					JSONRPC: JSONRPCVersion,
					ID:      frame.ID,
					Error:   &RPCError{Code: CodeInternalError, Message: "too many concurrent requests"},
				})
				p.enqueueControlOrError(errFrame)
			}
		}
	}
}

func (p *Peer) dispatchResponse(frame Frame) {
	p.pendingMu.Lock()
	ch, ok := p.pending[frame.ID]
	if ok {
		delete(p.pending, frame.ID)
	}
	p.pendingMu.Unlock()
	if !ok {
		return
	}
	var err error
	if frame.Error != nil {
		err = frame.Error
	}
	ch <- rpcOutcome{
		result:      frame.Result,
		attachments: frame.Attachments,
		err:         err,
	}
}

func (p *Peer) handleRequest(frame Frame, reqCtx context.Context, reqCancel context.CancelFunc, entry inFlightEntry) {
	defer p.wg.Done()

	var cleanedUp bool
	cleanup := func() {
		if cleanedUp {
			return
		}
		cleanedUp = true
		if frame.ID != 0 {
			p.inFlightMu.Lock()
			if cur, ok := p.inFlight[frame.ID]; ok && cur.seq == entry.seq {
				delete(p.inFlight, frame.ID)
			}
			p.inFlightMu.Unlock()
		}
		reqCancel()
		<-p.reqSem
	}
	defer cleanup()

	var (
		res    json.RawMessage
		attach []AttachmentRef
		rpcErr *RPCError
	)

	switch {
	case !IsSupportedMethod(frame.Method):
		rpcErr = &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("unsupported method %q", frame.Method)}
	case p.handler == nil:
		rpcErr = &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", frame.Method)}
	default:
		func() {
			defer func() {
				if r := recover(); r != nil {
					res = nil
					attach = nil
					rpcErr = &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("handler panic: %v", r)}
				}
			}()
			var err error
			res, attach, err = p.handler(reqCtx, frame.Method, frame.Params, frame.Attachments)
			if err != nil {
				var typed *RPCError
				switch {
				case errors.As(err, &typed):
					rpcErr = typed
				case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
					rpcErr = &RPCError{Code: CodeCanceled, Message: err.Error()}
				default:
					rpcErr = &RPCError{Code: CodeInternalError, Message: err.Error()}
				}
			}
		}()
	}

	// Notifications (ID == 0) expect no reply.
	if frame.ID == 0 {
		return
	}

	resp := Frame{
		JSONRPC:     JSONRPCVersion,
		ID:          frame.ID,
		Result:      res,
		Error:       rpcErr,
		Attachments: attach,
		Traceparent: frame.Traceparent,
	}
	if rpcErr != nil {
		DefaultMetrics.RPCErrorsTotal.Add(1)
	}
	item, err := p.encodeFrame(resp)
	if err != nil {
		raw, err := json.Marshal(Frame{
			JSONRPC: JSONRPCVersion,
			ID:      frame.ID,
			Error:   &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("marshal response failed: %v", err)},
		})
		if err != nil {
			return
		}
		item = outboundFrame{data: raw, poolIdx: -1}
	}
	// Release inFlight tracking and reqSem slot BEFORE enqueueing the response frame
	// so a peer that immediately sends a follow-up request upon receiving the response
	// cannot race ahead of cleanup and hit spurious overload or duplicate-ID errors.
	cleanup()
	if err := p.enqueue(p.ctx, item); err != nil {
		releaseFrameBuf(item)
	}
}
