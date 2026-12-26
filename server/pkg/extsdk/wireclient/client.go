package wireclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ErrNotConnected is returned when Call or Notify is invoked without an active session.
var ErrNotConnected = errors.New("wireclient: not connected")

// Handler function signatures for structured wire v2 dispatch.
type (
	HTTPHandler     func(ctx context.Context, req HTTPInvokeParams) (HTTPInvokeResult, error)
	ToolHandler     func(ctx context.Context, inv extsdk.ToolInvocation) (*extsdk.ToolResult, error)
	SearchHandler   func(ctx context.Context, principal extsdk.Principal, query extsdk.SearchQuery) (*extsdk.SearchResponse, error)
	ResourceHandler func(ctx context.Context, principal extsdk.Principal, uri string) (*extsdk.ResolvedResource, error)
	CommandHandler  func(ctx context.Context, req CommandInvokeParams) (CommandInvokeResult, error)
	EventHandler              func(ctx context.Context, evt *extsdk.DomainEvent) error
	HealthHandler             func(ctx context.Context) extsdk.HealthStatus
	ConnectorSyncBatchHandler func(ctx context.Context, principal extsdk.Principal, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error)
	ConnectorWritebackHandler func(ctx context.Context, principal extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error)
	ActionExecuteHandler      func(ctx context.Context, req extsdk.ActionExecuteRequest) (*extsdk.ActionExecuteResponse, error)
	RawHandler                func(ctx context.Context, params json.RawMessage) (json.RawMessage, error)
)

// Config configures a wire v2 plugin Client.
type Config struct {
	Slug              string
	Version           string
	Transport         string // "reverse_ws" | "unix_socket" | "streamable_http"
	Endpoint          string // Reverse WS or Streamable HTTP URL
	SocketPath        string // Unix Domain Socket path
	Token             string // X-FDBase-Plugin-Token bearer secret
	Manifest          *extsdk.ManifestV2
	Capabilities      []string
	SearchProvider    string
	ResourceProviders []string
	Metadata          map[string]string

	// HeartbeatInterval controls periodic plugin.health heartbeats.
	// Zero uses DefaultHeartbeatInterval (15s); negative disables heartbeats.
	HeartbeatInterval time.Duration
	HandshakeTimeout  time.Duration
	WriteTimeout      time.Duration
	ReadTimeout       time.Duration
	MaxFrameBytes     uint32

	MaxConcurrentRequests int
	OutboundQueueSize     int

	// Reconnect enables automatic reconnect with exponential backoff when a session drops.
	// Use DefaultConfig(...) or Client.RunWithReconnect(ctx) for reconnect-by-default while
	// preserving zero-value Config{} single-session compatibility for legacy callers/tests.
	// Setting DisableReconnect to true always forces single-session execution even on RunWithReconnect.
	Reconnect             bool
	DisableReconnect      bool
	ReconnectInitialDelay time.Duration
	ReconnectMaxDelay     time.Duration

	// Dialer optionally overrides the default transport dialer (useful for loopback tests).
	Dialer func(ctx context.Context) (Transport, error)

	// Optional lifecycle callbacks.
	OnReady      func(RegisterResult)
	OnDisconnect func(error)
}

type inFlightEntry struct {
	seq    uint64
	cancel context.CancelFunc
}

type activeSession struct {
	link        Transport
	poolSafe    bool
	ctx         context.Context
	cancel      context.CancelFunc
	sendCh      chan outboundFrame
	nextID      atomic.Uint64
	pendingMu   sync.Mutex
	pending     map[uint64]chan Frame
	inFlightMu  sync.Mutex
	inFlight    map[uint64]inFlightEntry
	inFlightSeq uint64
	reqSem      chan struct{}
	wg          sync.WaitGroup
}

// Client is an ergonomic, concurrency-safe FDBase ext/wire v2 plugin client.
type Client struct {
	cfg Config

	mu              sync.RWMutex
	httpHandler     HTTPHandler
	toolOrder       []string
	toolSpecs       map[string]extsdk.ToolSpec
	toolHandlers    map[string]ToolHandler
	searchHandler   SearchHandler
	searchProvider  string
	resourceHandler ResourceHandler
	resourceProvs   []string
	commandHandlers map[string]CommandHandler
	defaultCommand  CommandHandler
	eventHandler              EventHandler
	healthHandler             HealthHandler
	connectorSyncBatchHandler ConnectorSyncBatchHandler
	connectorWritebackHandler ConnectorWritebackHandler
	actionExecuteHandler      ActionExecuteHandler
	ontologyQueryHandler      OntologyQueryHandler
	ontologyGetHandler        OntologyGetHandler
	ontologyMutateHandler         OntologyMutateHandler
	approvalDecidedHandler        ApprovalDecidedHandler
	spaceLifecycleHandler         SpaceLifecycleHandler
	connectorDiscoverSchemaHandler ConnectorDiscoverSchemaHandler
	triggerEnableHandler          TriggerLifecycleHandler
	triggerDisableHandler         TriggerLifecycleHandler
	triggerPollHandler            TriggerPollHandler
	toolOptionsHandler            ToolOptionsHandler
	rawHandlers                   map[string]RawHandler

	sessMu sync.RWMutex
	sess   *activeSession

	readyOnce sync.Once
	readyCh   chan struct{}
}

// DefaultConfig returns a recommended extsdk v0.12 wireclient.Config with automatic
// exponential-backoff reconnect enabled by default.
func DefaultConfig(slug, version string) Config {
	return Config{
		Slug:                  strings.TrimSpace(slug),
		Version:               strings.TrimSpace(version),
		Reconnect:             true,
		HeartbeatInterval:     DefaultHeartbeatInterval,
		HandshakeTimeout:      DefaultHandshakeTimeout,
		WriteTimeout:          DefaultWriteTimeout,
		ReadTimeout:           DefaultReadTimeout,
		MaxFrameBytes:         DefaultMaxFrameBytes,
		MaxConcurrentRequests: DefaultMaxConcurrentRequests,
		OutboundQueueSize:     DefaultOutboundQueueSize,
		ReconnectInitialDelay: DefaultReconnectInitial,
		ReconnectMaxDelay:     DefaultReconnectMax,
	}
}

// New constructs a configured wire v2 Client with sane defaults.
func New(cfg Config) *Client {
	cfg.Slug = strings.TrimSpace(cfg.Slug)
	cfg.Version = strings.TrimSpace(cfg.Version)
	cfg.Transport = strings.TrimSpace(cfg.Transport)
	if cfg.Transport == "" {
		if strings.TrimSpace(cfg.SocketPath) != "" {
			cfg.Transport = string(extsdk.TransportUnixSocket)
		} else {
			cfg.Transport = string(extsdk.TransportReverseWS)
		}
	}
	if cfg.HeartbeatInterval == 0 {
		cfg.HeartbeatInterval = DefaultHeartbeatInterval
	}
	if cfg.HandshakeTimeout <= 0 {
		cfg.HandshakeTimeout = DefaultHandshakeTimeout
	}
	if cfg.WriteTimeout <= 0 {
		cfg.WriteTimeout = DefaultWriteTimeout
	}
	if cfg.ReadTimeout <= 0 {
		cfg.ReadTimeout = DefaultReadTimeout
	}
	if cfg.MaxFrameBytes == 0 {
		cfg.MaxFrameBytes = DefaultMaxFrameBytes
	}
	if cfg.MaxConcurrentRequests <= 0 {
		cfg.MaxConcurrentRequests = DefaultMaxConcurrentRequests
	}
	if cfg.OutboundQueueSize <= 0 {
		cfg.OutboundQueueSize = DefaultOutboundQueueSize
	}
	if cfg.ReconnectInitialDelay <= 0 {
		cfg.ReconnectInitialDelay = DefaultReconnectInitial
	}
	if cfg.ReconnectMaxDelay <= 0 {
		cfg.ReconnectMaxDelay = DefaultReconnectMax
	}
	if cfg.ReconnectMaxDelay < cfg.ReconnectInitialDelay {
		cfg.ReconnectMaxDelay = cfg.ReconnectInitialDelay
	}

	return &Client{
		cfg:             cfg,
		toolSpecs:       make(map[string]extsdk.ToolSpec),
		toolHandlers:    make(map[string]ToolHandler),
		searchProvider:  strings.TrimSpace(cfg.SearchProvider),
		resourceProvs:   append([]string(nil), cfg.ResourceProviders...),
		commandHandlers: make(map[string]CommandHandler),
		rawHandlers:     make(map[string]RawHandler),
		readyCh:         make(chan struct{}),
	}
}

// HandleHTTP registers the plugin's `http.invoke` route handler.
func (c *Client) HandleHTTP(fn HTTPHandler) *Client {
	c.mu.Lock()
	c.httpHandler = fn
	c.mu.Unlock()
	return c
}

// HandleTool registers a ToolSpec and its `tool.invoke`/`tool.call` handler.
func (c *Client) HandleTool(spec extsdk.ToolSpec, fn ToolHandler) *Client {
	name := strings.TrimSpace(spec.Name)
	if name == "" {
		return c
	}
	if strings.TrimSpace(spec.PluginSlug) == "" && c.cfg.Slug != "" {
		spec.PluginSlug = c.cfg.Slug
	}
	c.mu.Lock()
	if _, exists := c.toolSpecs[name]; !exists {
		c.toolOrder = append(c.toolOrder, name)
	}
	c.toolSpecs[name] = spec
	c.toolHandlers[name] = fn
	c.mu.Unlock()
	return c
}

// HandleTools registers multiple ToolSpecs sharing one handler.
func (c *Client) HandleTools(specs []extsdk.ToolSpec, fn ToolHandler) *Client {
	for _, spec := range specs {
		c.HandleTool(spec, fn)
	}
	return c
}

// HandleSearch registers a `search.query` handler and optional search provider name.
func (c *Client) HandleSearch(provider string, fn SearchHandler) *Client {
	c.mu.Lock()
	if p := strings.TrimSpace(provider); p != "" {
		c.searchProvider = p
	}
	c.searchHandler = fn
	c.mu.Unlock()
	return c
}

// HandleResource registers a `resource.resolve` handler and optional provider names.
func (c *Client) HandleResource(providers []string, fn ResourceHandler) *Client {
	c.mu.Lock()
	if len(providers) > 0 {
		c.resourceProvs = append([]string(nil), providers...)
	}
	c.resourceHandler = fn
	c.mu.Unlock()
	return c
}

// HandleCommand registers a `command.invoke` handler for a specific command name,
// or for all unmatched commands when name is "".
func (c *Client) HandleCommand(name string, fn CommandHandler) *Client {
	c.mu.Lock()
	name = strings.TrimSpace(name)
	if name == "" {
		c.defaultCommand = fn
	} else {
		c.commandHandlers[name] = fn
	}
	c.mu.Unlock()
	return c
}

// HandleEvent registers an `event.deliver` CloudEvents handler.
func (c *Client) HandleEvent(fn EventHandler) *Client {
	c.mu.Lock()
	c.eventHandler = fn
	c.mu.Unlock()
	return c
}

// HandleHealth registers a custom `plugin.health` probe handler.
func (c *Client) HandleHealth(fn HealthHandler) *Client {
	c.mu.Lock()
	c.healthHandler = fn
	c.mu.Unlock()
	return c
}

// HandleConnectorSyncBatch registers a handler for `connector.sync_batch` incremental sync calls.
func (c *Client) HandleConnectorSyncBatch(fn ConnectorSyncBatchHandler) *Client {
	c.mu.Lock()
	c.connectorSyncBatchHandler = fn
	c.mu.Unlock()
	return c
}

// HandleConnectorWriteback registers a handler for `connector.writeback` approval-gated writebacks.
func (c *Client) HandleConnectorWriteback(fn ConnectorWritebackHandler) *Client {
	c.mu.Lock()
	c.connectorWritebackHandler = fn
	c.mu.Unlock()
	return c
}

// HandleActionExecute registers a handler for `action.execute` Function-Backed Action calls.
func (c *Client) HandleActionExecute(fn ActionExecuteHandler) *Client {
	c.mu.Lock()
	c.actionExecuteHandler = fn
	c.mu.Unlock()
	return c
}

// HandleMethod registers a raw JSON-RPC method handler (e.g. for custom or channel.* methods).
func (c *Client) HandleMethod(method string, fn RawHandler) *Client {
	method = strings.TrimSpace(method)
	if method == "" {
		return c
	}
	c.mu.Lock()
	c.rawHandlers[method] = fn
	c.mu.Unlock()
	return c
}

// Tools returns a snapshot of all registered ToolSpecs in registration order.
func (c *Client) Tools() []extsdk.ToolSpec {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make([]extsdk.ToolSpec, 0, len(c.toolOrder))
	for _, name := range c.toolOrder {
		out = append(out, c.toolSpecs[name])
	}
	return out
}

// Ready returns a channel that closes once the initial `plugin.register` handshake succeeds.
func (c *Client) Ready() <-chan struct{} { return c.readyCh }

// Call sends an outbound JSON-RPC 2.0 request to the host on the active session.
func (c *Client) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	c.sessMu.RLock()
	s := c.sess
	c.sessMu.RUnlock()
	if s == nil {
		return nil, ErrNotConnected
	}
	return s.call(ctx, method, params)
}

// Notify sends a one-way JSON-RPC 2.0 notification to the host on the active session.
func (c *Client) Notify(ctx context.Context, method string, params any) error {
	c.sessMu.RLock()
	s := c.sess
	c.sessMu.RUnlock()
	if s == nil {
		return ErrNotConnected
	}
	var rawParams json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return err
		}
		rawParams = b
	}
	return s.enqueue(ctx, Frame{
		JSONRPC:     JSONRPCVersion,
		Method:      method,
		Params:      rawParams,
		Traceparent: TraceparentFromContext(ctx),
	})
}

// Close terminates any active session immediately.
func (c *Client) Close() error {
	c.sessMu.RLock()
	s := c.sess
	c.sessMu.RUnlock()
	if s == nil {
		return nil
	}
	s.cancel()
	return s.link.Close()
}

// Run connects to the FDBase host, completes `plugin.register`, serves incoming wire v2 RPCs,
// emits periodic `plugin.health` heartbeats, and shuts down gracefully when ctx is canceled.
// When Config.Reconnect is true (and Config.DisableReconnect is false), Run automatically
// reconnects with exponential backoff on disconnect or transient errors, while failing fast
// on static configuration errors and permanent plugin.register rejections.
func (c *Client) Run(ctx context.Context) error {
	return c.runLoop(ctx, c.cfg.Reconnect && !c.cfg.DisableReconnect)
}

// RunWithReconnect connects to the FDBase host with automatic exponential-backoff reconnect
// enabled by default unless Config.DisableReconnect is explicitly set to true.
func (c *Client) RunWithReconnect(ctx context.Context) error {
	return c.runLoop(ctx, !c.cfg.DisableReconnect)
}

func (c *Client) runLoop(ctx context.Context, shouldReconnect bool) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := c.validateDialConfig(); err != nil {
		return err
	}
	if !shouldReconnect {
		return c.runOnce(ctx)
	}

	backoff := c.cfg.ReconnectInitialDelay
	for {
		sessionStart := time.Now()
		err := c.runOnce(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if isFatalRegisterError(err) {
			return err
		}
		if c.cfg.OnDisconnect != nil {
			c.cfg.OnDisconnect(err)
		}
		// Reset backoff if the previous session stayed healthy long enough.
		if time.Since(sessionStart) >= c.cfg.ReconnectMaxDelay {
			backoff = c.cfg.ReconnectInitialDelay
		}

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case <-timer.C:
		}
		backoff *= 2
		if backoff > c.cfg.ReconnectMaxDelay {
			backoff = c.cfg.ReconnectMaxDelay
		}
	}
}

func (c *Client) validateDialConfig() error {
	if c.cfg.Dialer != nil {
		return nil
	}
	switch c.cfg.Transport {
	case string(extsdk.TransportUnixSocket):
		if strings.TrimSpace(c.cfg.SocketPath) == "" {
			return errors.New("wireclient: unix socket path is required")
		}
		return nil
	case string(extsdk.TransportStreamableHTTP):
		if strings.TrimSpace(c.cfg.Endpoint) == "" {
			return errors.New("wireclient: http stream endpoint is required")
		}
		return nil
	case string(extsdk.TransportReverseWS), "":
		if strings.TrimSpace(c.cfg.Endpoint) == "" {
			return errors.New("wireclient: websocket endpoint is required")
		}
		return nil
	default:
		return fmt.Errorf("wireclient: unsupported transport %q", c.cfg.Transport)
	}
}

func isFatalRegisterError(err error) bool {
	if err == nil {
		return false
	}
	var rpcErr *RPCError
	if errors.As(err, &rpcErr) && strings.Contains(err.Error(), "wireclient plugin.register:") {
		return rpcErr.Code == CodeInvalidParams || rpcErr.Code == CodeInvalidRequest
	}
	return false
}

func (c *Client) runOnce(ctx context.Context) error {
	link, err := c.dial(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = link.Close() }()

	sessCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	poolSafe := false
	switch link.(type) {
	case *UDSTransport, *WSTransport, *HTTPStreamTransport:
		poolSafe = true
	}

	s := &activeSession{
		link:     link,
		poolSafe: poolSafe,
		ctx:      sessCtx,
		cancel:   cancel,
		sendCh:   make(chan outboundFrame, c.cfg.OutboundQueueSize),
		pending:  make(map[uint64]chan Frame),
		inFlight: make(map[uint64]inFlightEntry),
		reqSem:   make(chan struct{}, c.cfg.MaxConcurrentRequests),
	}

	c.sessMu.Lock()
	c.sess = s
	c.sessMu.Unlock()
	defer func() {
		c.sessMu.Lock()
		if c.sess == s {
			c.sess = nil
		}
		c.sessMu.Unlock()
	}()

	// Writer loop.
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer cancel()
		dw, hasDW := link.(deadlineWriter)
		for {
			select {
			case <-sessCtx.Done():
				return
			case item := <-s.sendCh:
				var wErr error
				if hasDW {
					var dl time.Time
					if c.cfg.WriteTimeout > 0 {
						dl = time.Now().Add(c.cfg.WriteTimeout)
					}
					wErr = dw.WriteFrameDeadline(dl, item.data)
				} else {
					wctx, wcancel := context.WithTimeout(sessCtx, c.cfg.WriteTimeout)
					wErr = link.WriteFrame(wctx, item.data)
					wcancel()
				}
				releaseFrameBuf(item)
				if wErr != nil {
					return
				}
			}
		}
	}()

	// Reader loop.
	readErrCh := make(chan error, 1)
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer cancel()
		for {
			raw, rErr := link.ReadFrame(sessCtx)
			if rErr != nil {
				readErrCh <- rErr
				return
			}
			var frame Frame
			if err := unmarshalFrame(raw, &frame); err != nil {
				_ = s.tryEnqueue(Frame{
					JSONRPC: JSONRPCVersion,
					Error:   &RPCError{Code: CodeParseError, Message: "invalid json"},
				})
				continue
			}
			if frame.JSONRPC != JSONRPCVersion {
				if frame.ID != 0 && frame.Method != "" {
					_ = s.tryEnqueue(Frame{
						JSONRPC: JSONRPCVersion,
						ID:      frame.ID,
						Error:   &RPCError{Code: CodeInvalidRequest, Message: fmt.Sprintf("invalid jsonrpc version %q", frame.JSONRPC)},
					})
				}
				continue
			}
			if frame.Method == "" && frame.ID != 0 {
				s.resolvePending(frame)
				continue
			}
			if frame.Method == "" {
				continue
			}
			if frame.Method == MethodRPCCancel {
				var cp CancelParams
				if json.Unmarshal(frame.Params, &cp) == nil && cp.ID != 0 {
					s.cancelInFlight(cp.ID)
				}
				continue
			}
			select {
			case s.reqSem <- struct{}{}:
				reqCtx, reqCancel := context.WithCancel(sessCtx)
				var entry inFlightEntry
				if frame.ID != 0 {
					if !s.registerInFlight(frame.ID, reqCancel, &entry) {
						reqCancel()
						<-s.reqSem
						_ = s.tryEnqueue(Frame{
							JSONRPC: JSONRPCVersion,
							ID:      frame.ID,
							Error:   &RPCError{Code: CodeInvalidRequest, Message: fmt.Sprintf("duplicate in-flight request id %d", frame.ID)},
						})
						continue
					}
				}
				s.wg.Add(1)
				go func(f Frame, rCtx context.Context, rCancel context.CancelFunc, e inFlightEntry) {
					defer s.wg.Done()
					defer func() { <-s.reqSem }()
					c.handleSessionRequest(s, rCtx, rCancel, f, e)
				}(frame, reqCtx, reqCancel, entry)
			default:
				if frame.ID != 0 {
					_ = s.tryEnqueue(Frame{
						JSONRPC: JSONRPCVersion,
						ID:      frame.ID,
						Error:   &RPCError{Code: CodeInternalError, Message: "too many concurrent requests"},
					})
				}
			}
		}
	}()

	// Handshake: plugin.register.
	regCtx, regCancel := context.WithTimeout(sessCtx, c.cfg.HandshakeTimeout)
	regRaw, regErr := s.call(regCtx, MethodPluginRegister, c.buildRegisterParams(link.Kind()))
	regCancel()
	if regErr != nil {
		cancel()
		s.failAllPending()
		_ = link.Close()
		s.wg.Wait()
		return fmt.Errorf("wireclient plugin.register: %w", regErr)
	}

	var regRes RegisterResult
	if len(regRaw) > 0 {
		_ = json.Unmarshal(regRaw, &regRes)
	}
	if c.cfg.OnReady != nil {
		c.cfg.OnReady(regRes)
	}
	c.readyOnce.Do(func() { close(c.readyCh) })

	// Periodic plugin.health heartbeat loop (enabled when HeartbeatInterval > 0).
	if c.cfg.HeartbeatInterval > 0 {
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			ticker := time.NewTicker(c.cfg.HeartbeatInterval)
			defer ticker.Stop()
			for {
				select {
				case <-sessCtx.Done():
					return
				case <-ticker.C:
					hbCtx, hbCancel := context.WithTimeout(sessCtx, c.cfg.HandshakeTimeout)
					status := c.currentHealth(hbCtx)
					healthy := status.Healthy
					_, err := s.call(hbCtx, MethodPluginHealth, HealthReportParams{
						PluginSlug: c.cfg.Slug,
						Healthy:    &healthy,
						State:      status.State,
						Message:    status.Message,
						Details:    status.Details,
					})
					hbCancel()
					if err != nil {
						cancel()
						return
					}
				}
			}
		}()
	}

	<-sessCtx.Done()
	s.cancelAllInFlight()
	s.failAllPending()
	_ = link.Close()
	s.wg.Wait()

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

func (c *Client) dial(ctx context.Context) (Transport, error) {
	if c.cfg.Dialer != nil {
		return c.cfg.Dialer(ctx)
	}
	switch c.cfg.Transport {
	case string(extsdk.TransportUnixSocket):
		return DialUDS(ctx, c.cfg.SocketPath, c.cfg.MaxFrameBytes, c.cfg.ReadTimeout)
	case string(extsdk.TransportStreamableHTTP):
		return DialHTTPStream(ctx, c.cfg.Endpoint, c.cfg.Token, c.cfg.MaxFrameBytes)
	case string(extsdk.TransportReverseWS), "":
		return DialWS(ctx, c.cfg.Endpoint, c.cfg.Token, c.cfg.MaxFrameBytes)
	default:
		return nil, fmt.Errorf("wireclient: unsupported transport %q", c.cfg.Transport)
	}
}

func (c *Client) buildRegisterParams(kind extsdk.TransportType) RegisterParams {
	c.mu.RLock()
	tools := make([]extsdk.ToolSpec, 0, len(c.toolOrder))
	for _, name := range c.toolOrder {
		tools = append(tools, c.toolSpecs[name])
	}
	hasHTTP := c.httpHandler != nil
	hasSearch := c.searchHandler != nil
	hasRes := c.resourceHandler != nil
	hasEvent := c.eventHandler != nil
	hasCmd := len(c.commandHandlers) > 0 || c.defaultCommand != nil
	hasOntQuery := c.ontologyQueryHandler != nil
	hasOntGet := c.ontologyGetHandler != nil
	hasOntMutate := c.ontologyMutateHandler != nil
	hasApprovalDecided := c.approvalDecidedHandler != nil
	hasSpaceLifecycle := c.spaceLifecycleHandler != nil
	hasDiscoverSchema := c.connectorDiscoverSchemaHandler != nil
	hasTriggerEnable := c.triggerEnableHandler != nil
	hasTriggerDisable := c.triggerDisableHandler != nil
	hasTriggerPoll := c.triggerPollHandler != nil
	hasToolOptions := c.toolOptionsHandler != nil
	searchProv := c.searchProvider
	resProvs := append([]string(nil), c.resourceProvs...)
	c.mu.RUnlock()

	caps := append([]string(nil), c.cfg.Capabilities...)
	if len(caps) == 0 {
		capSet := map[string]bool{
			MethodPluginHealth: true,
			MethodRPCCancel:    true,
		}
		if len(tools) > 0 {
			capSet[MethodToolList] = true
			capSet[MethodToolInvoke] = true
		}
		if hasHTTP {
			capSet[MethodHTTPInvoke] = true
		}
		if hasSearch {
			capSet[MethodSearchQuery] = true
		}
		if hasRes {
			capSet[MethodResourceResolve] = true
		}
		if hasEvent {
			capSet[MethodEventDeliver] = true
		}
		if hasCmd {
			capSet[MethodCommandInvoke] = true
		}
		if hasOntQuery {
			capSet[MethodOntologyQuery] = true
		}
		if hasOntGet {
			capSet[MethodOntologyGet] = true
		}
		if hasOntMutate {
			capSet[MethodOntologyMutate] = true
		}
		if hasApprovalDecided {
			capSet[MethodApprovalDecided] = true
		}
		if hasSpaceLifecycle {
			capSet[MethodSpaceLifecycle] = true
		}
		if hasDiscoverSchema {
			capSet[MethodConnectorDiscoverSchema] = true
		}
		if hasTriggerEnable {
			capSet[MethodTriggerEnable] = true
		}
		if hasTriggerDisable {
			capSet[MethodTriggerDisable] = true
		}
		if hasTriggerPoll {
			capSet[MethodTriggerPoll] = true
		}
		if hasToolOptions {
			capSet[MethodToolOptions] = true
		}
		for k := range capSet {
			caps = append(caps, k)
		}
		sort.Strings(caps)
	}

	transportName := c.cfg.Transport
	if transportName == "" && kind != "" {
		transportName = string(kind)
	}

	return RegisterParams{
		PluginSlug:        c.cfg.Slug,
		Version:           c.cfg.Version,
		Transport:         transportName,
		Capabilities:      caps,
		Tools:             tools,
		SearchProvider:    searchProv,
		ResourceProviders: resProvs,
		Manifest:          c.cfg.Manifest,
		Metadata:          c.cfg.Metadata,
	}
}

func (c *Client) currentHealth(ctx context.Context) extsdk.HealthStatus {
	c.mu.RLock()
	fn := c.healthHandler
	c.mu.RUnlock()
	if fn != nil {
		st := fn(ctx)
		if st.CheckedAt.IsZero() {
			st.CheckedAt = time.Now().UTC()
		}
		return st
	}
	return extsdk.HealthStatus{
		Healthy:   true,
		State:     "ready",
		Message:   c.cfg.Slug + " ready",
		CheckedAt: time.Now().UTC(),
		Details: map[string]string{
			"slug":      c.cfg.Slug,
			"version":   c.cfg.Version,
			"transport": c.cfg.Transport,
		},
	}
}

func (c *Client) handleSessionRequest(s *activeSession, reqCtx context.Context, reqCancel context.CancelFunc, frame Frame, entry inFlightEntry) {
	if frame.ID != 0 {
		defer func() {
			s.clearInFlight(frame.ID, entry.seq)
			reqCancel()
		}()
	} else {
		defer reqCancel()
	}

	res, rpcErr := c.DispatchFrame(reqCtx, frame)
	if frame.ID == 0 {
		return
	}
	_ = s.enqueue(s.ctx, Frame{
		JSONRPC:     JSONRPCVersion,
		ID:          frame.ID,
		Result:      res,
		Error:       rpcErr,
		Traceparent: frame.Traceparent,
	})
}

// DispatchFrame executes a complete incoming wire v2 Frame, propagating Frame.Attachments
// and Frame.Traceparent into ctx before invoking Dispatch.
func (c *Client) DispatchFrame(ctx context.Context, frame Frame) (json.RawMessage, *RPCError) {
	if ctx == nil {
		ctx = context.Background()
	}
	if len(frame.Attachments) > 0 {
		ctx = WithAttachments(ctx, frame.Attachments)
	}
	if frame.Traceparent != "" {
		ctx = WithTraceparent(ctx, frame.Traceparent)
	}
	return c.Dispatch(ctx, frame.Method, frame.Params)
}

// Dispatch executes a single wire v2 RPC method against the client's registered handlers.
// It is safe for concurrent use and can also be called directly in unit tests.
func (c *Client) Dispatch(ctx context.Context, method string, params json.RawMessage) (res json.RawMessage, rpcErr *RPCError) {
	defer func() {
		if r := recover(); r != nil {
			res = nil
			rpcErr = &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("handler panic: %v", r)}
		}
	}()

	switch method {
	case MethodPluginHealth:
		b, _ := json.Marshal(c.currentHealth(ctx))
		return b, nil

	case MethodToolList:
		b, _ := json.Marshal(c.Tools())
		return b, nil

	case MethodToolInvoke:
		var inv extsdk.ToolInvocation
		if err := json.Unmarshal(params, &inv); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid tool invocation: " + err.Error()}
		}
		c.mu.RLock()
		fn := c.toolHandlers[inv.ToolName]
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("unknown tool %q", inv.ToolName)}
		}
		out, err := fn(ctx, inv)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodHTTPInvoke:
		c.mu.RLock()
		fn := c.httpHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req HTTPInvokeParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid http.invoke params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodSearchQuery:
		c.mu.RLock()
		fn := c.searchHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var sq SearchQueryParams
		if err := json.Unmarshal(params, &sq); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid search.query params: " + err.Error()}
		}
		out, err := fn(ctx, sq.Principal, sq.Query)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodResourceResolve:
		c.mu.RLock()
		fn := c.resourceHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var rr ResourceResolveParams
		if err := json.Unmarshal(params, &rr); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid resource.resolve params: " + err.Error()}
		}
		out, err := fn(ctx, rr.Principal, rr.URI)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodConnectorSyncBatch:
		c.mu.RLock()
		fn := c.connectorSyncBatchHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ConnectorSyncBatchParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid connector.sync_batch params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Principal, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodConnectorWriteback:
		c.mu.RLock()
		fn := c.connectorWritebackHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ConnectorWritebackParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid connector.writeback params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Principal, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodActionExecute:
		c.mu.RLock()
		fn := c.actionExecuteHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ActionExecuteParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid action.execute params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodCommandInvoke:
		var req CommandInvokeParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid command.invoke params: " + err.Error()}
		}
		c.mu.RLock()
		fn := c.commandHandlers[strings.TrimSpace(req.Command)]
		if fn == nil {
			fn = c.defaultCommand
		}
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("unknown command %q", req.Command)}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodEventDeliver:
		c.mu.RLock()
		fn := c.eventHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var ed EventDeliverParams
		if err := json.Unmarshal(params, &ed); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid event.deliver params: " + err.Error()}
		}
		if err := fn(ctx, ed.Event); err != nil {
			return nil, toRPCError(err)
		}
		return json.RawMessage(`{"ok":true}`), nil

	case MethodOntologyQuery:
		c.mu.RLock()
		fn := c.ontologyQueryHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req OntologyQueryParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid ontology.query params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodOntologyGet:
		c.mu.RLock()
		fn := c.ontologyGetHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req OntologyGetParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid ontology.get params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodOntologyMutate:
		c.mu.RLock()
		fn := c.ontologyMutateHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req OntologyMutateParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid ontology.mutate params: " + err.Error()}
		}
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		out, err := fn(ctx, req.Request)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodApprovalDecided:
		c.mu.RLock()
		fn := c.approvalDecidedHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ApprovalDecidedParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid approval.decided params: " + err.Error()}
		}
		if err := fn(ctx, req.Notification); err != nil {
			return nil, toRPCError(err)
		}
		return json.RawMessage(`{"ok":true}`), nil

	case MethodSpaceLifecycle:
		c.mu.RLock()
		fn := c.spaceLifecycleHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req SpaceLifecycleParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid space.lifecycle params: " + err.Error()}
		}
		if err := req.Event.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
		}
		if err := fn(ctx, req.Event); err != nil {
			return nil, toRPCError(err)
		}
		return json.RawMessage(`{"ok":true}`), nil

	case MethodConnectorDiscoverSchema:
		c.mu.RLock()
		fn := c.connectorDiscoverSchemaHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req ConnectorDiscoverSchemaParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid connector.discover_schema params: " + err.Error()}
		}
		secretsSnapshot := extsdk.CloneSecrets(req.Request.Secrets)
		defer func() {
			extsdk.ClearSecrets(req.Request.Secrets)
			extsdk.ClearSecrets(secretsSnapshot)
		}()
		if err := req.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: extsdk.ScrubSecrets(err.Error(), secretsSnapshot)}
		}
		out, err := fn(ctx, req.Principal, req.Request)
		if err != nil {
			return nil, scrubRPCError(toRPCError(err), secretsSnapshot)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: extsdk.ScrubSecrets(err.Error(), secretsSnapshot)}
		}
		return b, nil

	case MethodTriggerEnable:
		c.mu.RLock()
		fn := c.triggerEnableHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req extsdk.WireTriggerLifecycleParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid trigger.enable params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodTriggerDisable:
		c.mu.RLock()
		fn := c.triggerDisableHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req extsdk.WireTriggerLifecycleParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid trigger.disable params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodTriggerPoll:
		c.mu.RLock()
		fn := c.triggerPollHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req extsdk.WireTriggerPollParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid trigger.poll params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	case MethodToolOptions:
		c.mu.RLock()
		fn := c.toolOptionsHandler
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("no handler registered for %q", method)}
		}
		var req extsdk.WireToolOptionsParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid tool.options params: " + err.Error()}
		}
		out, err := fn(ctx, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return b, nil

	default:
		c.mu.RLock()
		fn := c.rawHandlers[method]
		c.mu.RUnlock()
		if fn == nil {
			return nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("unsupported method %q", method)}
		}
		out, err := fn(ctx, params)
		if err != nil {
			return nil, toRPCError(err)
		}
		return out, nil
	}
}

func toRPCError(err error) *RPCError {
	if err == nil {
		return nil
	}
	var typed *RPCError
	if errors.As(err, &typed) {
		return typed
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return &RPCError{Code: CodeCanceled, Message: err.Error()}
	}
	return &RPCError{Code: CodeInternalError, Message: err.Error()}
}

func (s *activeSession) encodeFrame(f Frame) (outboundFrame, error) {
	if s.poolSafe {
		return marshalFramePooled(f)
	}
	raw, err := marshalFrame(f)
	if err != nil {
		return outboundFrame{poolIdx: -1}, err
	}
	return outboundFrame{data: raw, poolIdx: -1}, nil
}

func (s *activeSession) enqueue(ctx context.Context, f Frame) error {
	item, err := s.encodeFrame(f)
	if err != nil {
		return err
	}
	if ctx == nil {
		ctx = s.ctx
	}
	select {
	case s.sendCh <- item:
		return nil
	case <-s.ctx.Done():
		releaseFrameBuf(item)
		return s.ctx.Err()
	case <-ctx.Done():
		releaseFrameBuf(item)
		return ctx.Err()
	}
}

func (s *activeSession) tryEnqueue(f Frame) bool {
	item, err := s.encodeFrame(f)
	if err != nil {
		return false
	}
	select {
	case <-s.ctx.Done():
		releaseFrameBuf(item)
		return false
	default:
	}
	select {
	case s.sendCh <- item:
		return true
	default:
		releaseFrameBuf(item)
		return false
	}
}

var frameRespChanPool = sync.Pool{
	New: func() any {
		return make(chan Frame, 1)
	},
}

func (s *activeSession) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	id := s.nextID.Add(1)
	var rawParams json.RawMessage
	if params != nil {
		if rm, ok := params.(json.RawMessage); ok {
			rawParams = rm
		} else {
			b, err := json.Marshal(params)
			if err != nil {
				return nil, err
			}
			rawParams = b
		}
	}
	ch := frameRespChanPool.Get().(chan Frame)
	s.pendingMu.Lock()
	s.pending[id] = ch
	s.pendingMu.Unlock()

	if err := s.enqueue(ctx, Frame{
		JSONRPC:     JSONRPCVersion,
		ID:          id,
		Method:      method,
		Params:      rawParams,
		Traceparent: TraceparentFromContext(ctx),
	}); err != nil {
		s.deletePending(id)
		return nil, err
	}

	select {
	case resp, ok := <-ch:
		if !ok {
			return nil, io.EOF
		}
		frameRespChanPool.Put(ch)
		if resp.Error != nil {
			return nil, resp.Error
		}
		return resp.Result, nil
	case <-s.ctx.Done():
		s.deletePending(id)
		return nil, s.ctx.Err()
	case <-ctx.Done():
		s.deletePending(id)
		return nil, ctx.Err()
	}
}

func (s *activeSession) deletePending(id uint64) {
	s.pendingMu.Lock()
	delete(s.pending, id)
	s.pendingMu.Unlock()
}

func (s *activeSession) resolvePending(frame Frame) {
	s.pendingMu.Lock()
	ch, ok := s.pending[frame.ID]
	if ok {
		delete(s.pending, frame.ID)
	}
	s.pendingMu.Unlock()
	if ok {
		ch <- frame
	}
}

func (s *activeSession) failAllPending() {
	s.pendingMu.Lock()
	for id, ch := range s.pending {
		close(ch)
		delete(s.pending, id)
	}
	s.pendingMu.Unlock()
}

func (s *activeSession) registerInFlight(id uint64, cancel context.CancelFunc, out *inFlightEntry) bool {
	s.inFlightMu.Lock()
	defer s.inFlightMu.Unlock()
	if _, dup := s.inFlight[id]; dup {
		return false
	}
	s.inFlightSeq++
	entry := inFlightEntry{seq: s.inFlightSeq, cancel: cancel}
	s.inFlight[id] = entry
	*out = entry
	return true
}

func (s *activeSession) clearInFlight(id, seq uint64) {
	s.inFlightMu.Lock()
	if cur, ok := s.inFlight[id]; ok && cur.seq == seq {
		delete(s.inFlight, id)
	}
	s.inFlightMu.Unlock()
}

func (s *activeSession) cancelInFlight(id uint64) {
	s.inFlightMu.Lock()
	entry, ok := s.inFlight[id]
	s.inFlightMu.Unlock()
	if ok && entry.cancel != nil {
		entry.cancel()
	}
}

func (s *activeSession) cancelAllInFlight() {
	s.inFlightMu.Lock()
	for id, entry := range s.inFlight {
		if entry.cancel != nil {
			entry.cancel()
		}
		delete(s.inFlight, id)
	}
	s.inFlightMu.Unlock()
}
