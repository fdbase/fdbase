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
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	wireJSONRPCVersion   = "2.0"
	headerPluginToken    = "X-FDBase-Plugin-Token"
	defaultMaxFrameBytes = 16 << 20
	defaultReadTimeout   = 10 * time.Second

	methodPluginRegister = "plugin.register"
	methodPluginHealth   = "plugin.health"
	methodToolList       = "tool.list"
	methodToolInvoke     = "tool.invoke"
	methodToolCall       = "tool.call"
	methodHTTPInvoke     = "http.invoke"
	methodRPCCancel      = "rpc.cancel"

	codeParseError     = -32700
	codeInvalidRequest = -32600
	codeMethodNotFound = -32601
	codeInvalidParams  = -32602
	codeInternalError  = -32603
)

var reValidAppSchema = regexp.MustCompile(`^app_[a-z][a-z0-9_]{1,48}$`)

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
	PluginSlug   string             `json:"plugin_slug"`
	Version      string             `json:"version,omitempty"`
	Transport    string             `json:"transport,omitempty"`
	Capabilities []string           `json:"capabilities,omitempty"`
	Tools        []extsdk.ToolSpec  `json:"tools,omitempty"`
	Manifest     *extsdk.ManifestV2 `json:"manifest,omitempty"`
}

type wireHTTPInvokeParams struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Query   string            `json:"query,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	Body    json.RawMessage   `json:"body,omitempty"`
}

type wireHTTPInvokeResult struct {
	StatusCode int               `json:"status_code"`
	Headers    map[string]string `json:"headers,omitempty"`
	Body       json.RawMessage   `json:"body,omitempty"`
}

type wireCancelParams struct {
	ID uint64 `json:"id"`
}

// AcmeRecord is a business record persisted strictly inside app_acme_fitout.
type AcmeRecord struct {
	ID        int64     `json:"id"`
	Title     string    `json:"title"`
	Stage     string    `json:"stage"`
	CreatedAt time.Time `json:"created_at"`
}

// Config configures the external Acme Fit-Out companion plugin.
type Config struct {
	Slug              string
	Version           string
	SchemaName        string
	Transport         string // "reverse_ws" | "unix_socket"
	Endpoint          string
	SocketPath        string
	Token             string
	DatabaseURL       string
	HeartbeatInterval time.Duration
}

type frameLink interface {
	ReadFrame(ctx context.Context) ([]byte, error)
	WriteFrame(ctx context.Context, payload []byte) error
	Close() error
}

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
	l.rmu.Lock()
	defer l.rmu.Unlock()
	if dl, ok := ctx.Deadline(); ok {
		_ = l.conn.SetReadDeadline(dl)
	} else {
		_ = l.conn.SetReadDeadline(time.Time{})
	}
	stop := context.AfterFunc(ctx, func() { _ = l.conn.SetReadDeadline(time.Now()) })
	defer stop()

	var hdr [4]byte
	if _, err := io.ReadFull(l.r, hdr[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(hdr[:])
	if n == 0 || n > defaultMaxFrameBytes {
		return nil, fmt.Errorf("invalid frame length %d", n)
	}
	_ = l.conn.SetReadDeadline(time.Now().Add(defaultReadTimeout))
	buf := make([]byte, n)
	if _, err := io.ReadFull(l.r, buf); err != nil {
		return nil, err
	}
	return buf, nil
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

// AcmeFitoutPlugin is an out-of-process Tier C Fit-Out companion plugin speaking ext/wire v2
// and operating strictly inside the isolated PostgreSQL schema `app_acme_fitout`.
type AcmeFitoutPlugin struct {
	cfg                   Config
	pool                  *pgxpool.Pool
	connectedAsScopedRole bool

	memMu      sync.RWMutex
	memRecords []AcmeRecord
	memNextID  int64

	nextID    atomic.Uint64
	pendingMu sync.Mutex
	pending   map[uint64]chan wireFrame

	readyOnce sync.Once
	readyCh   chan struct{}
}

// NewAcmeFitoutPlugin constructs a configured AcmeFitoutPlugin.
func NewAcmeFitoutPlugin(cfg Config) (*AcmeFitoutPlugin, error) {
	if strings.TrimSpace(cfg.Slug) == "" {
		cfg.Slug = "acme-fitout"
	}
	if strings.TrimSpace(cfg.Version) == "" {
		cfg.Version = "1.1.0"
	}
	if strings.TrimSpace(cfg.SchemaName) == "" {
		cfg.SchemaName = "app_acme_fitout"
	}
	if !reValidAppSchema.MatchString(cfg.SchemaName) {
		return nil, fmt.Errorf("invalid app schema name %q", cfg.SchemaName)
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
	return &AcmeFitoutPlugin{
		cfg:     cfg,
		pending: make(map[uint64]chan wireFrame),
		readyCh: make(chan struct{}),
	}, nil
}

// Ready closes once plugin.register has succeeded.
func (p *AcmeFitoutPlugin) Ready() <-chan struct{} { return p.readyCh }

// Tools returns the ToolSpecs exposed by this Fit-Out plugin.
func (p *AcmeFitoutPlugin) Tools() []extsdk.ToolSpec {
	return []extsdk.ToolSpec{
		{
			Name:        "acme_fitout_summary",
			Title:       "Acme Fit-Out Summary",
			Description: "Returns the isolated app_acme_fitout schema name and stored record count.",
			PluginSlug:  p.cfg.Slug,
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    true,
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
	}
}

// ManifestV2 builds the canonical ManifestV2 advertised during plugin.register.
func (p *AcmeFitoutPlugin) ManifestV2() *extsdk.ManifestV2 {
	tr := extsdk.TransportReverseWS
	ep := p.cfg.Endpoint
	if p.cfg.Transport == string(extsdk.TransportUnixSocket) {
		tr = extsdk.TransportUnixSocket
		ep = p.cfg.SocketPath
		if ep != "" && !strings.HasPrefix(ep, "unix://") {
			ep = "unix://" + ep
		}
	}
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "acme." + p.cfg.Slug,
		Slug:          p.cfg.Slug,
		Version:       p.cfg.Version,
		Name: map[string]string{
			"en":    "Acme Fit-Out Companion Plugin",
			"zh-CN": "Acme 精装伴生插件",
		},
		Description: map[string]string{
			"en":    "External Tier C Fit-Out plugin using ext/wire v2 and app_acme_fitout schema isolation.",
			"zh-CN": "使用 ext/wire v2 与 app_acme_fitout 隔离 Schema 的外部精装插件。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:        extsdk.TierSidecar,
			Transport:   tr,
			Endpoint:    ep,
			Healthcheck: "/healthz",
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation: extsdk.IsolationAppSchema,
			SchemaName:  p.cfg.SchemaName,
		},
		Provides: []string{
			methodHTTPInvoke,
			"ext." + p.cfg.Slug + ".tool",
			"ext." + p.cfg.Slug + ".ui",
		},
		DeclaredScopes: []string{"space:read"},
		UISlots: []extsdk.UISlotContribution{
			{
				ID:           "acme-fitout-panel",
				Slot:         extsdk.UISlotNavWorkspace,
				Title:        map[string]string{"en": "Acme Fit-Out Live Panel", "zh-CN": "Acme 精装实时面板"},
				Entry:        "/api/v1/ext/routes/" + p.cfg.Slug + "/ping",
				Order:        25,
				RequiredRole: extsdk.RoleMember,
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes:       []string{"space:read"},
		},
	}
}

func (p *AcmeFitoutPlugin) initDB(ctx context.Context) error {
	dsn := strings.TrimSpace(p.cfg.DatabaseURL)
	if dsn == "" {
		return nil
	}
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return fmt.Errorf("ext-fitout-acme: connect pg: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return fmt.Errorf("ext-fitout-acme: ping pg: %w", err)
	}
	var currentUser string
	if err := pool.QueryRow(ctx, `SELECT current_user`).Scan(&currentUser); err != nil {
		pool.Close()
		return fmt.Errorf("ext-fitout-acme: query current_user: %w", err)
	}
	p.connectedAsScopedRole = currentUser == "role_"+p.cfg.SchemaName
	p.pool = pool
	return p.withIsolatedTx(ctx, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			CREATE TABLE IF NOT EXISTS acme_records (
				id         BIGSERIAL PRIMARY KEY,
				title      TEXT NOT NULL,
				stage      TEXT NOT NULL DEFAULT 'new',
				created_at TIMESTAMPTZ NOT NULL DEFAULT now()
			)
		`)
		return err
	})
}

// withIsolatedTx runs fn inside a transaction scoped strictly to role_<schema> and search_path=<schema>.
// When already authenticated as the kernel-enforced LOGIN role_<schema>, SET LOCAL ROLE is skipped.
func (p *AcmeFitoutPlugin) withIsolatedTx(ctx context.Context, fn func(pgx.Tx) error) error {
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	schemaIdent := pgx.Identifier{p.cfg.SchemaName}.Sanitize()
	if !p.connectedAsScopedRole {
		roleIdent := pgx.Identifier{"role_" + p.cfg.SchemaName}.Sanitize()
		if _, err := tx.Exec(ctx, "SET LOCAL ROLE "+roleIdent); err != nil {
			return fmt.Errorf("set local role %s: %w", roleIdent, err)
		}
	}
	if _, err := tx.Exec(ctx, "SET LOCAL search_path = "+schemaIdent); err != nil {
		return fmt.Errorf("set local search_path %s: %w", schemaIdent, err)
	}
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (p *AcmeFitoutPlugin) createRecord(ctx context.Context, title, stage string) (AcmeRecord, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return AcmeRecord{}, errors.New("title is required")
	}
	if strings.TrimSpace(stage) == "" {
		stage = "new"
	}
	if p.pool == nil {
		p.memMu.Lock()
		defer p.memMu.Unlock()
		p.memNextID++
		rec := AcmeRecord{ID: p.memNextID, Title: title, Stage: stage, CreatedAt: time.Now().UTC()}
		p.memRecords = append(p.memRecords, rec)
		return rec, nil
	}
	var rec AcmeRecord
	err := p.withIsolatedTx(ctx, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx,
			`INSERT INTO acme_records (title, stage) VALUES ($1, $2) RETURNING id, title, stage, created_at`,
			title, stage,
		).Scan(&rec.ID, &rec.Title, &rec.Stage, &rec.CreatedAt)
	})
	return rec, err
}

func (p *AcmeFitoutPlugin) listRecords(ctx context.Context) ([]AcmeRecord, error) {
	if p.pool == nil {
		p.memMu.RLock()
		defer p.memMu.RUnlock()
		out := make([]AcmeRecord, len(p.memRecords))
		copy(out, p.memRecords)
		return out, nil
	}
	var out []AcmeRecord
	err := p.withIsolatedTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id, title, stage, created_at FROM acme_records ORDER BY id ASC`)
		if err != nil {
			return err
		}
		defer rows.Close()
		out = make([]AcmeRecord, 0)
		for rows.Next() {
			var rec AcmeRecord
			if err := rows.Scan(&rec.ID, &rec.Title, &rec.Stage, &rec.CreatedAt); err != nil {
				return err
			}
			out = append(out, rec)
		}
		return rows.Err()
	})
	return out, err
}

// Run connects to the FDBase host over ext/wire v2, registers capabilities, and serves requests until ctx cancels.
func (p *AcmeFitoutPlugin) Run(ctx context.Context) error {
	if err := p.initDB(ctx); err != nil {
		return err
	}
	if p.pool != nil {
		defer p.pool.Close()
	}

	link, err := p.dial(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = link.Close() }()

	sessCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	sendCh := make(chan []byte, 64)
	var wg sync.WaitGroup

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

	enqueue := func(callCtx context.Context, f wireFrame) error {
		raw, err := json.Marshal(f)
		if err != nil {
			return err
		}
		select {
		case sendCh <- raw:
			return nil
		case <-sessCtx.Done():
			return sessCtx.Err()
		case <-callCtx.Done():
			return callCtx.Err()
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
			return nil, sessCtx.Err()
		case <-callCtx.Done():
			return nil, callCtx.Err()
		}
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		defer cancel()
		for {
			raw, rErr := link.ReadFrame(sessCtx)
			if rErr != nil {
				return
			}
			var frame wireFrame
			if err := json.Unmarshal(raw, &frame); err != nil {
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
			if frame.Method == "" || frame.Method == methodRPCCancel {
				continue
			}
			wg.Add(1)
			go func(f wireFrame) {
				defer wg.Done()
				res, rpcErr := p.dispatch(sessCtx, f.Method, f.Params)
				if f.ID == 0 {
					return
				}
				_ = enqueue(sessCtx, wireFrame{
					JSONRPC: wireJSONRPCVersion,
					ID:      f.ID,
					Result:  res,
					Error:   rpcErr,
				})
			}(frame)
		}
	}()

	regCtx, regCancel := context.WithTimeout(sessCtx, 5*time.Second)
	_, regErr := callHost(regCtx, methodPluginRegister, wireRegisterParams{
		PluginSlug:   p.cfg.Slug,
		Version:      p.cfg.Version,
		Transport:    p.cfg.Transport,
		Capabilities: []string{methodHTTPInvoke, methodToolList, methodToolInvoke, methodPluginHealth, methodRPCCancel},
		Tools:        p.Tools(),
		Manifest:     p.ManifestV2(),
	})
	regCancel()
	if regErr != nil {
		cancel()
		_ = link.Close()
		wg.Wait()
		return fmt.Errorf("ext-fitout-acme plugin.register: %w", regErr)
	}
	p.readyOnce.Do(func() { close(p.readyCh) })

	<-sessCtx.Done()
	_ = link.Close()
	wg.Wait()
	if ctx.Err() != nil {
		return nil
	}
	return nil
}

func (p *AcmeFitoutPlugin) dial(ctx context.Context) (frameLink, error) {
	if p.cfg.Transport == string(extsdk.TransportUnixSocket) {
		var d net.Dialer
		conn, err := d.DialContext(ctx, "unix", p.cfg.SocketPath)
		if err != nil {
			return nil, err
		}
		return newUDSLink(conn), nil
	}
	opts := &websocket.DialOptions{}
	if tok := strings.TrimSpace(p.cfg.Token); tok != "" {
		opts.HTTPHeader = http.Header{headerPluginToken: []string{tok}}
	}
	conn, _, err := websocket.Dial(ctx, p.cfg.Endpoint, opts)
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(defaultMaxFrameBytes)
	return &wsLink{conn: conn}, nil
}

func (p *AcmeFitoutPlugin) dispatch(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, *wireRPCError) {
	switch method {
	case methodPluginHealth:
		b, _ := json.Marshal(extsdk.HealthStatus{
			Healthy:   true,
			State:     "ready",
			Message:   "acme-fitout ready",
			CheckedAt: time.Now().UTC(),
			Details: map[string]string{
				"slug":   p.cfg.Slug,
				"schema": p.cfg.SchemaName,
			},
		})
		return b, nil

	case methodToolList:
		b, _ := json.Marshal(p.Tools())
		return b, nil

	case methodToolInvoke, methodToolCall:
		var inv extsdk.ToolInvocation
		if err := json.Unmarshal(params, &inv); err != nil {
			return nil, &wireRPCError{Code: codeInvalidParams, Message: err.Error()}
		}
		if inv.ToolName != "acme_fitout_summary" {
			return nil, &wireRPCError{Code: codeMethodNotFound, Message: fmt.Sprintf("unknown tool %q", inv.ToolName)}
		}
		recs, err := p.listRecords(ctx)
		if err != nil {
			return nil, &wireRPCError{Code: codeInternalError, Message: err.Error()}
		}
		data, _ := json.Marshal(map[string]any{
			"plugin":       p.cfg.Slug,
			"schema":       p.cfg.SchemaName,
			"record_count": len(recs),
			"records":      recs,
		})
		res := extsdk.ToolResult{
			Content: fmt.Sprintf("schema=%s records=%d", p.cfg.SchemaName, len(recs)),
			Data:    data,
		}
		b, _ := json.Marshal(res)
		return b, nil

	case methodHTTPInvoke:
		var req wireHTTPInvokeParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, &wireRPCError{Code: codeInvalidParams, Message: err.Error()}
		}
		res := p.handleHTTP(ctx, req)
		b, _ := json.Marshal(res)
		return b, nil

	default:
		return nil, &wireRPCError{Code: codeMethodNotFound, Message: fmt.Sprintf("unsupported method %q", method)}
	}
}

func (p *AcmeFitoutPlugin) handleHTTP(ctx context.Context, req wireHTTPInvokeParams) wireHTTPInvokeResult {
	jsonResp := func(status int, payload any) wireHTTPInvokeResult {
		b, _ := json.Marshal(payload)
		return wireHTTPInvokeResult{
			StatusCode: status,
			Headers:    map[string]string{"Content-Type": "application/json"},
			Body:       json.RawMessage(b),
		}
	}

	switch {
	case req.Method == http.MethodGet && req.Path == "/ping":
		return jsonResp(http.StatusOK, map[string]any{
			"ok":     true,
			"plugin": p.cfg.Slug,
			"schema": p.cfg.SchemaName,
		})

	case req.Method == http.MethodGet && req.Path == "/records":
		recs, err := p.listRecords(ctx)
		if err != nil {
			return jsonResp(http.StatusInternalServerError, map[string]string{"error": err.Error()})
		}
		return jsonResp(http.StatusOK, map[string]any{
			"schema": p.cfg.SchemaName,
			"items":  recs,
		})

	case req.Method == http.MethodPost && req.Path == "/records":
		var in struct {
			Title string `json:"title"`
			Stage string `json:"stage"`
		}
		if err := json.NewDecoder(bytes.NewReader(req.Body)).Decode(&in); err != nil {
			return jsonResp(http.StatusBadRequest, map[string]string{"error": "invalid json body"})
		}
		rec, err := p.createRecord(ctx, in.Title, in.Stage)
		if err != nil {
			return jsonResp(http.StatusBadRequest, map[string]string{"error": err.Error()})
		}
		return jsonResp(http.StatusCreated, rec)

	default:
		return jsonResp(http.StatusNotFound, map[string]string{"error": "route not found"})
	}
}
