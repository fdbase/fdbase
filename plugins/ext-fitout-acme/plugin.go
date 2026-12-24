package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk/wireclient"
)

var reValidAppSchema = regexp.MustCompile(`^app_[a-z][a-z0-9_]{1,48}$`)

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

// AcmeFitoutPlugin is an out-of-process Tier C Fit-Out companion plugin speaking ext/wire v2
// via the official pkg/extsdk/wireclient SDK and operating strictly inside app_acme_fitout.
type AcmeFitoutPlugin struct {
	cfg                   Config
	client                *wireclient.Client
	pool                  *pgxpool.Pool
	connectedAsScopedRole bool

	memMu      sync.RWMutex
	memRecords []AcmeRecord
	memNextID  int64
}

// NewAcmeFitoutPlugin constructs a configured AcmeFitoutPlugin backed by wireclient.Client.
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

	p := &AcmeFitoutPlugin{cfg: cfg}
	p.client = wireclient.New(wireclient.Config{
		Slug:              cfg.Slug,
		Version:           cfg.Version,
		Transport:         cfg.Transport,
		Endpoint:          cfg.Endpoint,
		SocketPath:        cfg.SocketPath,
		Token:             cfg.Token,
		HeartbeatInterval: cfg.HeartbeatInterval,
		Manifest:          p.ManifestV2(),
		Capabilities: []string{
			wireclient.MethodHTTPInvoke,
			wireclient.MethodToolList,
			wireclient.MethodToolInvoke,
			wireclient.MethodPluginHealth,
			wireclient.MethodRPCCancel,
		},
	})
	p.client.HandleHealth(func(_ context.Context) extsdk.HealthStatus {
		return extsdk.HealthStatus{
			Healthy:   true,
			State:     "ready",
			Message:   "acme-fitout ready",
			CheckedAt: time.Now().UTC(),
			Details: map[string]string{
				"slug":   p.cfg.Slug,
				"schema": p.cfg.SchemaName,
			},
		}
	}).HandleTools(p.Tools(), p.executeTool).HandleHTTP(func(ctx context.Context, req wireclient.HTTPInvokeParams) (wireclient.HTTPInvokeResult, error) {
		return p.handleHTTP(ctx, req), nil
	})
	return p, nil
}

// Ready closes once plugin.register has succeeded.
func (p *AcmeFitoutPlugin) Ready() <-chan struct{} { return p.client.Ready() }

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
			wireclient.MethodHTTPInvoke,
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
	return p.client.Run(ctx)
}

func (p *AcmeFitoutPlugin) dispatch(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, *wireclient.RPCError) {
	return p.client.Dispatch(ctx, method, params)
}

func (p *AcmeFitoutPlugin) executeTool(ctx context.Context, inv extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
	if inv.ToolName != "acme_fitout_summary" {
		return nil, &wireclient.RPCError{Code: wireclient.CodeMethodNotFound, Message: fmt.Sprintf("unknown tool %q", inv.ToolName)}
	}
	recs, err := p.listRecords(ctx)
	if err != nil {
		return nil, &wireclient.RPCError{Code: wireclient.CodeInternalError, Message: err.Error()}
	}
	data, _ := json.Marshal(map[string]any{
		"plugin":       p.cfg.Slug,
		"schema":       p.cfg.SchemaName,
		"record_count": len(recs),
		"records":      recs,
	})
	return &extsdk.ToolResult{
		Content: fmt.Sprintf("schema=%s records=%d", p.cfg.SchemaName, len(recs)),
		Data:    data,
	}, nil
}

func (p *AcmeFitoutPlugin) handleHTTP(ctx context.Context, req wireclient.HTTPInvokeParams) wireclient.HTTPInvokeResult {
	switch {
	case req.Method == http.MethodGet && req.Path == "/ping":
		return wireclient.JSONResponse(http.StatusOK, map[string]any{
			"ok":     true,
			"plugin": p.cfg.Slug,
			"schema": p.cfg.SchemaName,
		})

	case req.Method == http.MethodGet && req.Path == "/records":
		recs, err := p.listRecords(ctx)
		if err != nil {
			return wireclient.JSONResponse(http.StatusInternalServerError, map[string]string{"error": err.Error()})
		}
		return wireclient.JSONResponse(http.StatusOK, map[string]any{
			"schema": p.cfg.SchemaName,
			"items":  recs,
		})

	case req.Method == http.MethodPost && req.Path == "/records":
		var in struct {
			Title string `json:"title"`
			Stage string `json:"stage"`
		}
		if err := json.NewDecoder(bytes.NewReader(req.Body)).Decode(&in); err != nil {
			return wireclient.JSONResponse(http.StatusBadRequest, map[string]string{"error": "invalid json body"})
		}
		rec, err := p.createRecord(ctx, in.Title, in.Stage)
		if err != nil {
			return wireclient.JSONResponse(http.StatusBadRequest, map[string]string{"error": err.Error()})
		}
		return wireclient.JSONResponse(http.StatusCreated, rec)

	default:
		return wireclient.JSONResponse(http.StatusNotFound, map[string]string{"error": "route not found"})
	}
}
