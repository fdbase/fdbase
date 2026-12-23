package compose

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	MCPProtocolVersion  = "2025-03-26"
	MCPSessionHeader    = "Mcp-Session-Id"
	maxMCPRequestBytes  = 4 << 20 // 4 MiB
	maxMCPTableLimit    = 100
	defaultMCPListLimit = 25
	defaultOrgID        = "00000000-0000-0000-0000-000000000001"
)

// MCPToolDef describes a built-in MCP tool for catalog metadata.
type MCPToolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

// MCPResourceItem describes an accessible MCP resource for catalog metadata.
type MCPResourceItem struct {
	URI         string `json:"uri"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	MimeType    string `json:"mimeType,omitempty"`
}

// MCPCatalog describes the built-in FDBase MCP Streamable HTTP endpoint.
type MCPCatalog struct {
	ServerName      string            `json:"server_name"`
	ServerVersion   string            `json:"server_version"`
	ProtocolVersion string            `json:"protocol_version"`
	Transport       string            `json:"transport"`
	EndpointPath    string            `json:"endpoint_path"`
	EndpointURL     string            `json:"endpoint_url"`
	Capabilities    []string          `json:"capabilities"`
	Tools           []MCPToolDef      `json:"tools"`
	Resources       []MCPResourceItem `json:"resources"`
	ClientConfig    map[string]any    `json:"client_config"`
}

type mcpRuntimeState struct {
	initOnce          sync.Once
	sdkServer         *mcp.Server
	statefulHandler   *mcp.StreamableHTTPHandler
	statelessHandler  *mcp.StreamableHTTPHandler
	toolsSyncMu       sync.Mutex
	syncedToolNames   map[string]struct{}
	unsubToolsChanged extsdk.Disposer
}

// MCPService orchestrates FDBase's built-in singleton MCP Streamable HTTP Server powered by
// the official `github.com/modelcontextprotocol/go-sdk/mcp` SDK and Cordis O(1) ToolRegistry.
type MCPService struct {
	Auth           *auth.Service
	Store          storage.Store
	Gateway        *gateway.Store
	KBSearch       *kb.SearchService
	Tables         *tables.Store
	Approvals      *approvals.Service
	RunnerRegistry *conversations.RunnerRegistry
	ToolRegistry   *extruntime.ToolRegistry

	state *mcpRuntimeState
}

// NewMCPService initializes the singleton MCP Server and official go-sdk Streamable HTTP handlers.
func NewMCPService(svc MCPService) *MCPService {
	s := &svc
	s.state = &mcpRuntimeState{}
	s.initHandlers()
	return s
}

// Close detaches ToolRegistry change subscriptions on graceful shutdown.
func (s *MCPService) Close() {
	if s == nil || s.state == nil {
		return
	}
	s.state.toolsSyncMu.Lock()
	unsub := s.state.unsubToolsChanged
	s.state.unsubToolsChanged = nil
	s.state.toolsSyncMu.Unlock()
	if unsub != nil {
		unsub()
	}
}

// ServeHTTP handles POST/GET/DELETE `/api/v1/mcp` using the official MCP Go SDK.
func (s *MCPService) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.initHandlers()

	// Ensure Accept and Content-Type headers are normalized so minimal JSON-RPC HTTP clients
	// interoperate seamlessly with go-sdk's strict header validation.
	needAccept := func() bool {
		accept := strings.TrimSpace(r.Header.Get("Accept"))
		return accept == "" || accept == "*/*" || !strings.Contains(accept, "application/json") || !strings.Contains(accept, "text/event-stream")
	}()
	needCT := r.Method == http.MethodPost && strings.TrimSpace(r.Header.Get("Content-Type")) == ""
	if needAccept || needCT {
		r = r.Clone(r.Context())
		if needAccept {
			r.Header.Set("Accept", "application/json, text/event-stream")
		}
		if needCT {
			r.Header.Set("Content-Type", "application/json")
		}
	}

	switch r.Method {
	case http.MethodDelete:
		if strings.TrimSpace(r.Header.Get(MCPSessionHeader)) != "" {
			rec := &statusOverrideWriter{ResponseWriter: w}
			s.state.statefulHandler.ServeHTTP(rec, r)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return

	case http.MethodGet:
		if strings.TrimSpace(r.Header.Get(MCPSessionHeader)) != "" {
			s.state.statefulHandler.ServeHTTP(w, r)
			return
		}
		serveMCPKeepaliveSSE(w, r)
		return

	case http.MethodPost:
		// Peek body to determine whether this is a stateful session request (`initialize` or
		// carries `Mcp-Session-Id`) or a one-shot stateless JSON-RPC call.
		if strings.TrimSpace(r.Header.Get(MCPSessionHeader)) != "" {
			s.state.statefulHandler.ServeHTTP(w, r)
			return
		}
		raw, err := io.ReadAll(io.LimitReader(r.Body, maxMCPRequestBytes+1))
		if err != nil {
			writeMCPJSONRPCError(w, http.StatusBadRequest, nil, -32700, "failed to read request body")
			return
		}
		if len(raw) > maxMCPRequestBytes {
			writeMCPJSONRPCError(w, http.StatusRequestEntityTooLarge, nil, -32600, "request payload exceeds 4 MiB limit")
			return
		}
		r = r.Clone(r.Context())
		r.Body = io.NopCloser(bytes.NewReader(raw))

		if isMCPInitializePayload(raw) {
			s.state.statefulHandler.ServeHTTP(w, r)
			return
		}
		s.state.statelessHandler.ServeHTTP(w, r)
		return

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (s *MCPService) initHandlers() {
	if s.state == nil {
		s.state = &mcpRuntimeState{}
	}
	s.state.initOnce.Do(func() {
		if s.ToolRegistry == nil {
			s.ToolRegistry = extruntime.NewToolRegistry()
		}
		s.state.syncedToolNames = make(map[string]struct{})
		s.state.sdkServer = s.buildSingletonSDKServer()

		getServer := func(_ *http.Request) *mcp.Server {
			return s.state.sdkServer
		}
		s.state.statefulHandler = mcp.NewStreamableHTTPHandler(getServer, &mcp.StreamableHTTPOptions{
			JSONResponse:               true,
			DisableLocalhostProtection: true,
			MaxRequestBodyBytes:        maxMCPRequestBytes,
		})
		s.state.statelessHandler = mcp.NewStreamableHTTPHandler(getServer, &mcp.StreamableHTTPOptions{
			Stateless:                  true,
			JSONResponse:               true,
			DisableLocalhostProtection: true,
			MaxRequestBodyBytes:        maxMCPRequestBytes,
		})
	})
}

func isMCPInitializePayload(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false
	}
	var single struct {
		Method string `json:"method"`
	}
	if json.Unmarshal(trimmed, &single) == nil && single.Method == "initialize" {
		return true
	}
	return false
}

type statusOverrideWriter struct {
	http.ResponseWriter
	wroteHeader bool
}

func (w *statusOverrideWriter) WriteHeader(code int) {
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	if code == http.StatusOK || code == http.StatusNotFound {
		w.ResponseWriter.WriteHeader(http.StatusNoContent)
		return
	}
	w.ResponseWriter.WriteHeader(code)
}

func serveMCPKeepaliveSSE(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprint(w, ": mcp stream ready\n\n")
	flusher.Flush()

	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if _, err := fmt.Fprint(w, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func writeMCPJSONRPCError(w http.ResponseWriter, status int, id json.RawMessage, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   map[string]any{"code": code, "message": msg},
	})
}

func (s *MCPService) buildSingletonSDKServer() *mcp.Server {
	srv := mcp.NewServer(
		&mcp.Implementation{
			Name:    "fdbase-mcp",
			Version: config.Version,
		},
		&mcp.ServerOptions{
			Capabilities: &mcp.ServerCapabilities{
				Tools:     &mcp.ToolCapabilities{ListChanged: true},
				Resources: &mcp.ResourceCapabilities{ListChanged: false},
			},
			GetSessionID: func() string {
				return "mcp-" + uuid.NewString()
			},
		},
	)

	// Register all 8 built-in fdbase_* MCP tools into the unified O(1) ToolRegistry.
	s.registerBuiltinToolsInRegistry()

	// Sync initial ToolRegistry snapshot onto the singleton MCP server.
	s.syncToolsToServer(srv, s.ToolRegistry.List())

	// Subscribe to dynamic ToolRegistry changes so adding/removing plugin tools updates
	// the singleton MCP Server and pushes notifications/tools/list_changed to active sessions.
	s.state.unsubToolsChanged = s.ToolRegistry.OnToolsChanged(func(_ uint64, specs []extsdk.ToolSpec) {
		s.syncToolsToServer(srv, specs)
	})

	// Register URI template for arbitrary authorized fdb:// resource reads.
	srv.AddResourceTemplate(&mcp.ResourceTemplate{
		URITemplate: "fdb://{space}/{kind}/{id}",
		Name:        "fdbase-resource",
		Description: "Resolve an authorized FDBase fdb:// resource URI",
		MIMEType:    "application/json",
	}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		if req == nil || req.Params == nil {
			return nil, errors.New("uri is required")
		}
		return s.readResource(ctx, strings.TrimSpace(req.Params.URI))
	})

	// Dynamic per-request middleware:
	// - resources/list: resolves authorized resources lazily ONLY on resources/list (zero DB scan on tool calls)
	// - resources/read: resolves any fdb:// URI under caller RBAC
	// - tools/list: filters visible tools in real time against the caller Principal's scopes
	srv.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			switch method {
			case "resources/list":
				items := s.ListResources(ctx)
				resources := make([]*mcp.Resource, 0, len(items))
				for _, item := range items {
					resources = append(resources, &mcp.Resource{
						URI:         item.URI,
						Name:        item.Name,
						Description: item.Description,
						MIMEType:    item.MimeType,
					})
				}
				return &mcp.ListResourcesResult{Resources: resources}, nil

			case "resources/read":
				if rr, ok := req.(*mcp.ReadResourceRequest); ok && rr != nil && rr.Params != nil {
					return s.readResource(ctx, strings.TrimSpace(rr.Params.URI))
				}

			case "tools/list":
				res, err := next(ctx, method, req)
				if err != nil || s.ToolRegistry == nil {
					return res, err
				}
				listRes, ok := res.(*mcp.ListToolsResult)
				if !ok || listRes == nil {
					return res, err
				}
				principal := extsdkPrincipalFromContext(ctx, s.Auth)
				filtered := make([]*mcp.Tool, 0, len(listRes.Tools))
				for _, t := range listRes.Tools {
					if spec, found := s.ToolRegistry.Lookup(t.Name); found && len(spec.RequiredScopes) > 0 {
						if !principal.HasAllScopes(spec.RequiredScopes) {
							continue
						}
					}
					filtered = append(filtered, t)
				}
				listRes.Tools = filtered
				return listRes, nil
			}
			return next(ctx, method, req)
		}
	})

	return srv
}

func (s *MCPService) registerBuiltinToolsInRegistry() {
	if s.ToolRegistry == nil {
		return
	}
	for _, def := range MCPToolDefinitions() {
		if _, exists := s.ToolRegistry.Lookup(def.Name); exists {
			continue
		}
		toolName := def.Name
		spec := extsdk.ToolSpec{
			Name:        def.Name,
			Description: def.Description,
			PluginSlug:  "fdbase-mcp-builtin",
			RiskLevel:   extsdk.RiskL0,
			ReadOnly:    def.Name != "fdbase_propose_table_upsert",
			InputSchema: def.InputSchema,
		}
		_, _ = s.ToolRegistry.Register(spec.PluginSlug, spec, func(ctx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			res := s.executeTool(ctx, toolName, req.Arguments)
			out := &extsdk.ToolResult{
				IsError: res.IsError,
			}
			if len(res.Content) > 0 {
				if tc, ok := res.Content[0].(*mcp.TextContent); ok {
					out.Content = tc.Text
				}
			}
			if res.StructuredContent != nil {
				out.Data, _ = json.Marshal(res.StructuredContent)
			}
			return out, nil
		})
	}
}

func (s *MCPService) syncToolsToServer(srv *mcp.Server, specs []extsdk.ToolSpec) {
	if srv == nil || s.state == nil {
		return
	}
	s.state.toolsSyncMu.Lock()
	defer s.state.toolsSyncMu.Unlock()

	desired := make(map[string]extsdk.ToolSpec, len(specs))
	for _, sp := range specs {
		if sp.Name == "" {
			continue
		}
		desired[sp.Name] = sp
	}

	var toRemove []string
	for existing := range s.state.syncedToolNames {
		if _, ok := desired[existing]; !ok {
			toRemove = append(toRemove, existing)
			delete(s.state.syncedToolNames, existing)
		}
	}
	if len(toRemove) > 0 {
		srv.RemoveTools(toRemove...)
	}

	for name, sp := range desired {
		if _, already := s.state.syncedToolNames[name]; already {
			continue
		}
		toolName := name
		inputSchema := sp.InputSchema
		if len(inputSchema) == 0 {
			inputSchema = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		srv.AddTool(&mcp.Tool{
			Name:        sp.Name,
			Description: sp.Description,
			InputSchema: inputSchema,
		}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			var rawArgs json.RawMessage
			if req != nil && req.Params != nil {
				rawArgs = req.Params.Arguments
			}
			return s.dispatchRegisteredTool(ctx, toolName, rawArgs), nil
		})
		s.state.syncedToolNames[name] = struct{}{}
	}
}

func (s *MCPService) dispatchRegisteredTool(ctx context.Context, name string, rawArgs json.RawMessage) *mcp.CallToolResult {
	// Fast path for the 8 built-in fdbase_* tools preserves exact StructuredContent + JSON shape.
	if strings.HasPrefix(name, "fdbase_") {
		if s.ToolRegistry != nil {
			if spec, ok := s.ToolRegistry.Lookup(name); ok && len(spec.RequiredScopes) > 0 {
				if !extsdkPrincipalFromContext(ctx, s.Auth).HasAllScopes(spec.RequiredScopes) {
					return mcpSDKErrorResult(extruntime.ErrToolForbidden)
				}
			}
		}
		return s.executeTool(ctx, name, rawArgs)
	}
	if s.ToolRegistry == nil {
		return mcpSDKErrorResult(fmt.Errorf("unknown tool: %s", name))
	}
	res, err := s.ToolRegistry.Execute(ctx, extsdk.ToolInvocation{
		ToolName:  name,
		Arguments: rawArgs,
		Principal: extsdkPrincipalFromContext(ctx, s.Auth),
	})
	if err != nil {
		return mcpSDKErrorResult(err)
	}
	if res == nil {
		return mcpSDKJSONResult(map[string]any{"ok": true})
	}
	if res.IsError {
		return &mcp.CallToolResult{
			Content: []mcp.Content{&mcp.TextContent{Text: res.Content}},
			IsError: true,
		}
	}
	if len(res.Data) > 0 {
		var structured any
		if json.Unmarshal(res.Data, &structured) == nil {
			text := res.Content
			if text == "" {
				text = string(res.Data)
			}
			return &mcp.CallToolResult{
				Content:           []mcp.Content{&mcp.TextContent{Text: text}},
				StructuredContent: structured,
			}
		}
	}
	return &mcp.CallToolResult{
		Content: []mcp.Content{&mcp.TextContent{Text: res.Content}},
	}
}

// MCPToolDefinitions returns the canonical metadata for all built-in FDBase MCP tools.
func MCPToolDefinitions() []MCPToolDef {
	return []MCPToolDef{
		{
			Name:        "fdbase_list_spaces",
			Description: "List spaces the caller is authorized to read.",
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{},
			},
		},
		{
			Name:        "fdbase_search",
			Description: "Permission-first search across authorized FDBase spaces and indexed knowledge chunks.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"query"},
				"properties": map[string]any{
					"query": map[string]any{"type": "string", "description": "Search query string"},
					"space": map[string]any{"type": "string", "description": "Optional space slug filter"},
					"limit": map[string]any{"type": "integer", "description": "Maximum results (default 10, max 50)"},
				},
			},
		},
		{
			Name:        "fdbase_list_tables",
			Description: "List multi-dimensional tables inside an authorized space.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space": map[string]any{"type": "string", "description": "Optional space slug"},
				},
			},
		},
		{
			Name:        "fdbase_query_table",
			Description: "Query table records under caller RBAC. Columns marked sensitive=true are physically omitted when the caller lacks sensitive access, and filtering on sensitive columns is rejected.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"table_id"},
				"properties": map[string]any{
					"table_id": map[string]any{"type": "string", "description": "Table UUID"},
					"filter":   map[string]any{"type": "object", "description": "Optional exact-match field filter map"},
					"limit":    map[string]any{"type": "integer", "description": "Maximum records (default 25, max 100)"},
					"cursor":   map[string]any{"type": "string", "description": "Optional pagination cursor"},
				},
			},
		},
		{
			Name:        "fdbase_propose_table_upsert",
			Description: "Stage table row upserts for human-in-the-loop approval instead of mutating live records. Immediately returns status=pending_approval, approval_id, and action=suspend_turn so the agent can release compute resources.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"table_id", "rows"},
				"properties": map[string]any{
					"table_id": map[string]any{"type": "string", "description": "Target table UUID"},
					"summary":  map[string]any{"type": "string", "description": "Human-readable change summary"},
					"rows":     map[string]any{"type": "array", "items": map[string]any{"type": "object"}, "description": "Staged upsert row operations"},
				},
			},
		},
		{
			Name:        "fdbase_read_resource",
			Description: "Parse and resolve a canonical fdb:// resource URI under caller permissions.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"uri"},
				"properties": map[string]any{
					"uri": map[string]any{"type": "string", "description": "Canonical fdb:// URI"},
				},
			},
		},
		{
			Name:        "fdbase_get_approval",
			Description: "Check the current status and decision of a HITL approval request.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"approval_id"},
				"properties": map[string]any{
					"approval_id": map[string]any{"type": "string", "description": "Approval request UUID"},
				},
			},
		},
		{
			Name:        "fdbase_list_runtimes",
			Description: "List available execution runtimes and space local_only eligibility.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"space": map[string]any{"type": "string", "description": "Optional space slug"},
				},
			},
		},
	}
}

// BuildCatalog constructs the `/api/v1/mcp/catalog` discovery response.
func (s *MCPService) BuildCatalog(ctx context.Context, origin string) MCPCatalog {
	if strings.TrimSpace(origin) == "" {
		origin = "http://localhost:8080"
	}
	endpointURL := strings.TrimRight(origin, "/") + "/api/v1/mcp"
	return MCPCatalog{
		ServerName:      "fdbase-mcp",
		ServerVersion:   config.Version,
		ProtocolVersion: MCPProtocolVersion,
		Transport:       "streamable_http",
		EndpointPath:    "/api/v1/mcp",
		EndpointURL:     endpointURL,
		Capabilities:    []string{"tools", "resources"},
		Tools:           MCPToolDefinitions(),
		Resources:       s.ListResources(ctx),
		ClientConfig: map[string]any{
			"mcpServers": map[string]any{
				"fdbase": map[string]any{
					"transport": "streamable_http",
					"url":       endpointURL,
					"headers": map[string]string{
						"Authorization": "Bearer <YOUR_FDBASE_PAT>",
					},
				},
			},
		},
	}
}

func (s *MCPService) executeTool(ctx context.Context, name string, rawArgs json.RawMessage) *mcp.CallToolResult {
	switch name {
	case "fdbase_list_spaces":
		spaces, err := listAccessibleSpacesCompose(ctx, s.Auth, s.Store, auth.PermRead)
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		return mcpSDKJSONResult(map[string]any{"items": spaces})

	case "fdbase_search":
		var args struct {
			Query string `json:"query"`
			Space string `json:"space"`
			Limit int    `json:"limit"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpSDKErrorResult(err)
		}
		args.Query = strings.TrimSpace(args.Query)
		if args.Query == "" {
			return mcpSDKErrorResult(errors.New("query is required"))
		}
		limit := args.Limit
		if limit <= 0 {
			limit = 10
		}
		if limit > 50 {
			limit = 50
		}
		if s.KBSearch == nil {
			return mcpSDKJSONResult(map[string]any{"items": []any{}, "note": "kb search unavailable"})
		}
		var allowedIDs []string
		if slug := strings.TrimSpace(args.Space); slug != "" {
			if s.Store == nil {
				return mcpSDKErrorResult(errors.New("space store unavailable"))
			}
			sp, err := s.Store.GetSpaceBySlug(ctx, slug)
			if err != nil {
				return mcpSDKErrorResult(err)
			}
			if err := checkSpacePermCompose(ctx, s.Auth, sp.ID, auth.PermRead); err != nil {
				return mcpSDKErrorResult(err)
			}
			allowedIDs = []string{sp.ID}
		} else {
			spList, err := listAccessibleSpacesCompose(ctx, s.Auth, s.Store, auth.PermRead)
			if err != nil {
				return mcpSDKErrorResult(err)
			}
			for _, sp := range spList {
				allowedIDs = append(allowedIDs, sp.ID)
			}
		}
		if len(allowedIDs) == 0 {
			return mcpSDKJSONResult(map[string]any{"items": []any{}})
		}
		res, err := s.KBSearch.Search(ctx, kb.SearchInput{
			AllowedSpaceIDs: allowedIDs,
			Query:           args.Query,
			TopK:            limit,
		})
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		return mcpSDKJSONResult(res)

	case "fdbase_list_tables":
		var args struct {
			Space string `json:"space"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpSDKErrorResult(err)
		}
		if s.Tables == nil {
			return mcpSDKErrorResult(errors.New("tables service unavailable"))
		}
		spaceID := ""
		if slug := strings.TrimSpace(args.Space); slug != "" {
			if s.Store == nil {
				return mcpSDKErrorResult(errors.New("space store unavailable"))
			}
			sp, err := s.Store.GetSpaceBySlug(ctx, slug)
			if err != nil {
				return mcpSDKErrorResult(err)
			}
			if err := checkSpacePermCompose(ctx, s.Auth, sp.ID, auth.PermRead); err != nil {
				return mcpSDKErrorResult(err)
			}
			spaceID = sp.ID
		}
		items, err := s.Tables.ListTables(ctx, tables.ListTablesFilter{SpaceID: spaceID})
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		if spaceID == "" {
			filtered := make([]tables.Table, 0, len(items))
			for _, tbl := range items {
				if checkSpacePermCompose(ctx, s.Auth, tbl.SpaceID, auth.PermRead) == nil {
					filtered = append(filtered, tbl)
				}
			}
			items = filtered
		}
		return mcpSDKJSONResult(map[string]any{"items": items})

	case "fdbase_query_table":
		var args struct {
			TableID string         `json:"table_id"`
			Filter  map[string]any `json:"filter"`
			Limit   int            `json:"limit"`
			Cursor  string         `json:"cursor"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpSDKErrorResult(err)
		}
		args.TableID = strings.TrimSpace(args.TableID)
		if args.TableID == "" {
			return mcpSDKErrorResult(errors.New("table_id is required"))
		}
		if s.Tables == nil {
			return mcpSDKErrorResult(errors.New("tables service unavailable"))
		}
		tws, err := s.Tables.GetTableWithSchema(ctx, args.TableID)
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		if err := checkSpacePermCompose(ctx, s.Auth, tws.Table.SpaceID, auth.PermRead); err != nil {
			return mcpSDKErrorResult(err)
		}
		limit := args.Limit
		if limit <= 0 {
			limit = defaultMCPListLimit
		}
		if limit > maxMCPTableLimit {
			limit = maxMCPTableLimit
		}
		var filters []tables.QueryFilter
		for k, v := range args.Filter {
			filters = append(filters, tables.QueryFilter{Field: k, Op: "eq", Value: v})
		}
		canSensitive := canViewSensitiveCompose(ctx, s.Auth)
		res, err := s.Tables.QueryRecords(ctx, args.TableID, tables.QueryRecordsInput{
			Filters:          filters,
			Limit:            limit,
			Cursor:           strings.TrimSpace(args.Cursor),
			CanViewSensitive: canSensitive,
		})
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		stripped := tables.StripSensitive(tws.Fields, res.Items, canSensitive)
		if stripped == nil {
			stripped = []tables.Record{}
		}
		return mcpSDKJSONResult(map[string]any{
			"table_id":    tws.Table.ID,
			"table_name":  tws.Table.Name,
			"space_id":    tws.Table.SpaceID,
			"records":     stripped,
			"next_cursor": res.NextCursor,
			"total":       res.Total,
		})

	case "fdbase_propose_table_upsert":
		var args struct {
			TableID string                 `json:"table_id"`
			Summary string                 `json:"summary"`
			Rows    []tables.BatchRowInput `json:"rows"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpSDKErrorResult(err)
		}
		args.TableID = strings.TrimSpace(args.TableID)
		if args.TableID == "" {
			return mcpSDKErrorResult(errors.New("table_id is required"))
		}
		if len(args.Rows) == 0 {
			return mcpSDKErrorResult(errors.New("rows must contain at least one entry"))
		}
		if s.Tables == nil || s.Approvals == nil {
			return mcpSDKErrorResult(errors.New("tables and approvals services are required"))
		}
		tws, err := s.Tables.GetTableWithSchema(ctx, args.TableID)
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		if err := checkSpacePermCompose(ctx, s.Auth, tws.Table.SpaceID, auth.PermWrite); err != nil {
			return mcpSDKErrorResult(err)
		}
		summaryText := strings.TrimSpace(args.Summary)
		if summaryText == "" {
			summaryText = fmt.Sprintf("MCP staged upsert of %d row(s) into table %s", len(args.Rows), tws.Table.Name)
		}
		prop, err := s.Tables.ProposeUpsertBatch(ctx, tws.Table.ID, currentTableActorCompose(ctx), args.Rows)
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		proposalID := prop.ProposalID
		if proposalID == "" {
			proposalID = uuid.NewString()
			prop.ProposalID = proposalID
		}
		if s.Tables.Pool() != nil {
			_ = s.Tables.SaveStagedBatch(ctx, tables.StagedBatchRecord{
				ID:          proposalID,
				TableID:     tws.Table.ID,
				SpaceID:     tws.Table.SpaceID,
				SummaryText: summaryText,
				ExtractMode: "mcp",
				Rows:        args.Rows,
				Proposal:    prop,
				CreatedBy:   currentUserIDCompose(ctx),
				CreatedAt:   time.Now().UTC(),
				ExpiresAt:   time.Now().UTC().Add(24 * time.Hour),
			})
		}
		payloadRaw, _ := json.Marshal(map[string]any{
			"source":      "mcp",
			"proposal_id": proposalID,
			"table_id":    tws.Table.ID,
			"table_name":  tws.Table.Name,
			"rows":        args.Rows,
		})
		summaryRaw, _ := json.Marshal(map[string]any{
			"action":    "table_upsert",
			"summary":   summaryText,
			"table_id":  tws.Table.ID,
			"row_count": len(args.Rows),
		})
		created, err := s.Approvals.Create(ctx, approvals.CreateInput{
			OrgID:          currentOrgIDCompose(ctx),
			SpaceID:        tws.Table.SpaceID,
			Kind:           approvals.KindExtractImport,
			ContextSummary: summaryRaw,
			Payload:        payloadRaw,
			RequestedBy:    currentUserIDCompose(ctx),
		})
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		return mcpSDKJSONResult(map[string]any{
			"status":      "pending_approval",
			"approval_id": created.ID,
			"proposal_id": proposalID,
			"action":      "suspend_turn",
			"table_id":    tws.Table.ID,
			"row_count":   len(args.Rows),
			"message":     "Staged for human approval; suspend turn to release compute resources (0 MB held).",
		})

	case "fdbase_read_resource":
		var args struct {
			URI string `json:"uri"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpSDKErrorResult(err)
		}
		parsed, err := extsdk.ParseURI(strings.TrimSpace(args.URI))
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		if s.Store == nil {
			return mcpSDKErrorResult(errors.New("space store unavailable"))
		}
		sp, err := s.Store.GetSpaceBySlug(ctx, parsed.Space)
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		if err := checkSpacePermCompose(ctx, s.Auth, sp.ID, auth.PermRead); err != nil {
			return mcpSDKErrorResult(err)
		}
		return mcpSDKJSONResult(map[string]any{
			"uri":      parsed.String(),
			"parsed":   parsed,
			"space_id": sp.ID,
			"space":    sp.Slug,
		})

	case "fdbase_get_approval":
		var args struct {
			ApprovalID string `json:"approval_id"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpSDKErrorResult(err)
		}
		args.ApprovalID = strings.TrimSpace(args.ApprovalID)
		if args.ApprovalID == "" {
			return mcpSDKErrorResult(errors.New("approval_id is required"))
		}
		if s.Approvals == nil {
			return mcpSDKErrorResult(errors.New("approvals service unavailable"))
		}
		req, err := s.Approvals.Get(ctx, args.ApprovalID)
		if err != nil {
			return mcpSDKErrorResult(err)
		}
		if req.SpaceID != "" {
			if err := checkSpacePermCompose(ctx, s.Auth, req.SpaceID, auth.PermRead); err != nil {
				return mcpSDKErrorResult(err)
			}
		}
		return mcpSDKJSONResult(req)

	case "fdbase_list_runtimes":
		var args struct {
			Space string `json:"space"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpSDKErrorResult(err)
		}
		modelPolicy := conversations.SpaceModelPolicyAny
		if slug := strings.TrimSpace(args.Space); slug != "" {
			if s.Store == nil {
				return mcpSDKErrorResult(errors.New("space store unavailable"))
			}
			sp, err := s.Store.GetSpaceBySlug(ctx, slug)
			if err != nil {
				return mcpSDKErrorResult(err)
			}
			if err := checkSpacePermCompose(ctx, s.Auth, sp.ID, auth.PermRead); err != nil {
				return mcpSDKErrorResult(err)
			}
			modelPolicy = s.resolveSpaceModelPolicy(ctx, sp.ID)
		}
		var runtimes []conversations.RuntimeInfo
		if s.RunnerRegistry != nil {
			runtimes = s.RunnerRegistry.ListRuntimes(ctx, modelPolicy)
		} else {
			runtimes = []conversations.RuntimeInfo{}
		}
		return mcpSDKJSONResult(map[string]any{
			"model_policy": modelPolicy,
			"items":        runtimes,
		})

	default:
		return mcpSDKErrorResult(fmt.Errorf("unknown tool: %s", name))
	}
}

func (s *MCPService) resolveSpaceModelPolicy(ctx context.Context, spaceID string) string {
	spaceID = strings.TrimSpace(spaceID)
	if spaceID == "" {
		return conversations.SpaceModelPolicyAny
	}
	if s.Gateway != nil {
		if policy, err := s.Gateway.SpaceModelPolicy(ctx, spaceID); err == nil && strings.TrimSpace(policy) != "" {
			return strings.TrimSpace(policy)
		}
	}
	if ext, ok := s.Store.(storage.ExtendedStore); ok {
		if policy, err := ext.GetSpaceModelPolicy(ctx, spaceID); err == nil && strings.TrimSpace(policy) != "" {
			return strings.TrimSpace(policy)
		}
	}
	return conversations.SpaceModelPolicyAny
}

func (s *MCPService) ListResources(ctx context.Context) []MCPResourceItem {
	out := make([]MCPResourceItem, 0, 16)
	spaces, err := listAccessibleSpacesCompose(ctx, s.Auth, s.Store, auth.PermRead)
	if err != nil {
		return out
	}
	spaceSlugByID := make(map[string]string, len(spaces))
	for _, sp := range spaces {
		spaceSlugByID[sp.ID] = sp.Slug
		out = append(out, MCPResourceItem{
			URI:         fmt.Sprintf("fdb://%s/space", sp.Slug),
			Name:        sp.Name,
			Description: sp.Description,
			MimeType:    "application/json",
		})
	}
	if s.Tables != nil {
		if tbls, err := s.Tables.ListTables(ctx, tables.ListTablesFilter{}); err == nil {
			for _, tbl := range tbls {
				spSlug, ok := spaceSlugByID[tbl.SpaceID]
				if !ok {
					continue
				}
				out = append(out, MCPResourceItem{
					URI:         fmt.Sprintf("fdb://%s/table/%s", spSlug, tbl.Slug),
					Name:        tbl.Name,
					Description: tbl.Description,
					MimeType:    "application/json",
				})
				if len(out) >= 100 {
					break
				}
			}
		}
	}
	return out
}

func (s *MCPService) readResource(ctx context.Context, uri string) (*mcp.ReadResourceResult, error) {
	parsed, err := extsdk.ParseURI(uri)
	if err != nil {
		return nil, err
	}
	if s.Store == nil {
		return nil, errors.New("space store unavailable")
	}
	sp, err := s.Store.GetSpaceBySlug(ctx, parsed.Space)
	if err != nil {
		return nil, err
	}
	if err := checkSpacePermCompose(ctx, s.Auth, sp.ID, auth.PermRead); err != nil {
		return nil, err
	}
	payload := map[string]any{
		"uri":      parsed.String(),
		"space_id": sp.ID,
		"space":    sp.Slug,
		"name":     sp.Name,
		"kind":     parsed.Kind,
	}
	if parsed.Kind == "table" && s.Tables != nil && parsed.ResourceID != "" {
		if tws, tErr := s.Tables.GetTableBySlug(ctx, sp.ID, parsed.ResourceID); tErr == nil {
			payload["table"] = tws
		}
	}
	encoded, _ := json.Marshal(payload)
	return &mcp.ReadResourceResult{
		Contents: []*mcp.ResourceContents{
			{
				URI:      parsed.String(),
				MIMEType: "application/json",
				Text:     string(encoded),
			},
		},
	}, nil
}

func decodeMCPArgs(raw json.RawMessage, dst any) error {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	return json.Unmarshal([]byte(trimmed), dst)
}

func mcpSDKJSONResult(v any) *mcp.CallToolResult {
	encoded, err := json.Marshal(v)
	if err != nil {
		return mcpSDKErrorResult(err)
	}
	return &mcp.CallToolResult{
		Content:           []mcp.Content{&mcp.TextContent{Text: string(encoded)}},
		StructuredContent: v,
	}
}

func mcpSDKErrorResult(err error) *mcp.CallToolResult {
	msg := "unknown error"
	if err != nil {
		msg = err.Error()
	}
	return &mcp.CallToolResult{
		Content: []mcp.Content{&mcp.TextContent{Text: msg}},
		IsError: true,
	}
}

func currentOrgIDCompose(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.Org.ID) != "" {
		return p.Org.ID
	}
	return defaultOrgID
}

func currentUserIDCompose(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.User.ID) != "" {
		return p.User.ID
	}
	return ""
}

func canViewSensitiveCompose(ctx context.Context, authSvc *auth.Service) bool {
	if authSvc == nil {
		return true
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return false
	}
	return p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
}

func currentTableActorCompose(ctx context.Context) tables.Actor {
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		return tables.Actor{Type: tables.ActorUser, ID: p.User.ID}
	}
	return tables.Actor{Type: tables.ActorUser, ID: "local-dev"}
}

func checkSpacePermCompose(ctx context.Context, authSvc *auth.Service, spaceID, requiredPerm string) error {
	if authSvc == nil {
		return nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return auth.ErrUnauthorized
	}
	allowed, err := authSvc.CanAccessSpace(ctx, p.User, spaceID, requiredPerm)
	if err != nil {
		return err
	}
	if !allowed {
		return auth.ErrForbidden
	}
	return nil
}

func listAccessibleSpacesCompose(ctx context.Context, authSvc *auth.Service, store storage.Store, requiredPerm string) ([]storage.Space, error) {
	if authSvc == nil {
		if store == nil {
			return []storage.Space{}, nil
		}
		return store.ListSpaces(ctx)
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return nil, auth.ErrUnauthorized
	}
	if p.User.Status != auth.StatusActive {
		return []storage.Space{}, nil
	}
	requiredRank := auth.PermissionRank(strings.ToLower(strings.TrimSpace(requiredPerm)))
	if requiredRank == 0 {
		requiredRank = auth.PermissionRank(auth.PermRead)
	}
	if ext, ok := store.(storage.ExtendedStore); ok {
		isAdmin := p.User.Role == auth.RoleOwner || p.User.Role == auth.RoleAdmin
		return ext.ListAccessibleSpaces(ctx, p.Org.ID, p.User.ID, p.User.DepartmentID, isAdmin, requiredRank)
	}
	if store == nil {
		return []storage.Space{}, nil
	}
	spList, err := store.ListSpaces(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]storage.Space, 0, len(spList))
	for _, sp := range spList {
		if checkSpacePermCompose(ctx, authSvc, sp.ID, requiredPerm) == nil {
			out = append(out, sp)
		}
	}
	return out, nil
}
