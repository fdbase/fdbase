package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk/wireclient"
)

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
	Transport         string // "unix_socket" | "reverse_ws" | "streamable_http"
	SocketPath        string
	Endpoint          string
	Token             string
	HeartbeatInterval time.Duration
	Docs              []ReferenceDoc
}

// ReferencePlugin is a zero-boilerplate Tier C non-channel FDBase plugin speaking ext/wire v2
// over Unix Domain Socket, Reverse WebSocket, or Streamable HTTP via pkg/extsdk/wireclient.
type ReferencePlugin struct {
	cfg    Config
	client *wireclient.Client

	mu             sync.RWMutex
	docs           map[string]ReferenceDoc
	deliveredTypes []string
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

	p := &ReferencePlugin{
		cfg:  cfg,
		docs: docs,
	}

	p.client = wireclient.New(wireclient.Config{
		Slug:              cfg.Slug,
		Version:           cfg.Version,
		Transport:         cfg.Transport,
		SocketPath:        cfg.SocketPath,
		Endpoint:          cfg.Endpoint,
		Token:             cfg.Token,
		HeartbeatInterval: cfg.HeartbeatInterval,
		Manifest:          p.ManifestV2(),
		Capabilities: []string{
			wireclient.MethodToolList,
			wireclient.MethodToolInvoke,
			wireclient.MethodSearchQuery,
			wireclient.MethodResourceResolve,
			wireclient.MethodEventDeliver,
			wireclient.MethodPluginHealth,
			wireclient.MethodRPCCancel,
		},
	})
	p.client.HandleHealth(func(_ context.Context) extsdk.HealthStatus {
		return extsdk.HealthStatus{
			Healthy:   true,
			State:     "ready",
			Message:   "ext-reference ok",
			CheckedAt: time.Now().UTC(),
			Details: map[string]string{
				"slug":      p.cfg.Slug,
				"version":   p.cfg.Version,
				"transport": p.cfg.Transport,
			},
		}
	}).HandleTools(p.Tools(), p.executeTool).
		HandleSearch(p.searchProviderName(), func(_ context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
			return p.handleSearch(q), nil
		}).
		HandleResource(p.resourceProviderNames(), func(_ context.Context, _ extsdk.Principal, uri string) (*extsdk.ResolvedResource, error) {
			res, rpcErr := p.handleResolve(uri)
			if rpcErr != nil {
				return nil, rpcErr
			}
			return res, nil
		}).
		HandleEvent(func(_ context.Context, evt *extsdk.DomainEvent) error {
			if evt != nil {
				p.mu.Lock()
				p.deliveredTypes = append(p.deliveredTypes, evt.Type)
				p.mu.Unlock()
			}
			return nil
		})

	return p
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
func (p *ReferencePlugin) Ready() <-chan struct{} { return p.client.Ready() }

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

// Run dials the host over UDS, Reverse WS, or Streamable HTTP, registers via `plugin.register`,
// serves all wire v2 RPC primitives, and exits cleanly when ctx is canceled or the link closes.
func (p *ReferencePlugin) Run(ctx context.Context) error {
	return p.client.Run(ctx)
}

func (p *ReferencePlugin) dispatch(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, *wireclient.RPCError) {
	return p.client.Dispatch(ctx, method, params)
}

func (p *ReferencePlugin) executeTool(ctx context.Context, inv extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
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
				return nil, &wireclient.RPCError{Code: wireclient.CodeCanceled, Message: ctx.Err().Error()}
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
			return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "id argument is required"}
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
		return nil, &wireclient.RPCError{Code: wireclient.CodeMethodNotFound, Message: fmt.Sprintf("unknown tool %q", inv.ToolName)}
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

func (p *ReferencePlugin) handleResolve(rawURI string) (*extsdk.ResolvedResource, *wireclient.RPCError) {
	uri, err := extsdk.ParseURI(rawURI)
	if err != nil {
		return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: err.Error()}
	}
	p.mu.RLock()
	doc, ok := p.docs[uri.ResourceID]
	p.mu.RUnlock()
	if !ok {
		return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: fmt.Sprintf("document %q not found", uri.ResourceID)}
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
