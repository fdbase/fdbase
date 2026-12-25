package compose

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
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

	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	MCPProtocolVersion = "2025-03-26"
	MCPSessionHeader   = "Mcp-Session-Id"
	maxMCPRequestBytes = 4 << 20 // 4 MiB
	defaultOrgID       = "00000000-0000-0000-0000-000000000010"
)

// MCPToolDef describes an MCP tool for `/api/v1/mcp/catalog` metadata.
type MCPToolDef struct {
	Name         string         `json:"name"`
	Description  string         `json:"description"`
	InputSchema  map[string]any `json:"inputSchema"`
	OutputSchema map[string]any `json:"outputSchema,omitempty"`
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
	syncedToolHashes  map[string]string
	unsubToolsChanged extsdk.Disposer
	sessionMu         sync.RWMutex
	sessionOwners     map[string]string
}

// MCPService is a thin Streamable HTTP MCP adapter directly projecting Cordis's unified
// O(1) runtime.ToolRegistry (single source of truth for both Agent and MCP tools).
type MCPService struct {
	Auth             *auth.Service
	Store            storage.Store
	Gateway          *gateway.Store
	KBSearch         *kb.SearchService
	Tables           *tables.Store
	Approvals        *approvals.Service
	RunnerRegistry   *agent.RunnerRegistry
	ToolRegistry     *extruntime.ToolRegistry
	ResolverRegistry *extruntime.ResolverRegistry
	Container        *extruntime.Container
	CoreToolsOnly    bool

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
		if sessID := strings.TrimSpace(r.Header.Get(MCPSessionHeader)); sessID != "" {
			if !s.verifySessionOwner(r.Context(), sessID) {
				http.Error(w, "forbidden: mcp session belongs to another principal", http.StatusForbidden)
				return
			}
			s.deleteSessionOwner(sessID)
			rec := &statusOverrideWriter{ResponseWriter: w}
			s.state.statefulHandler.ServeHTTP(rec, r)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return

	case http.MethodGet:
		if sessID := strings.TrimSpace(r.Header.Get(MCPSessionHeader)); sessID != "" {
			if !s.verifySessionOwner(r.Context(), sessID) {
				http.Error(w, "forbidden: mcp session belongs to another principal", http.StatusForbidden)
				return
			}
			s.state.statefulHandler.ServeHTTP(w, r)
			return
		}
		serveMCPKeepaliveSSE(w, r)
		return

	case http.MethodPost:
		if sessID := strings.TrimSpace(r.Header.Get(MCPSessionHeader)); sessID != "" {
			if !s.verifySessionOwner(r.Context(), sessID) {
				writeMCPJSONRPCError(w, http.StatusForbidden, nil, -32003, "forbidden: mcp session belongs to another principal")
				return
			}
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
			if newSessID := strings.TrimSpace(w.Header().Get(MCPSessionHeader)); newSessID != "" {
				s.recordSessionOwner(r.Context(), newSessID)
			}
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
			if s.Container != nil {
				s.ToolRegistry = s.Container.Tools()
			} else {
				s.ToolRegistry = extruntime.NewToolRegistry()
			}
		}
		if s.ResolverRegistry == nil && s.Container != nil {
			s.ResolverRegistry = s.Container.Resolvers()
		}
		s.state.syncedToolHashes = make(map[string]string)
		s.state.sessionOwners = make(map[string]string)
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

	if s.CoreToolsOnly {
		providers.RegisterMCPCoreTools(s.ToolRegistry, providers.MCPCoreDeps{
			Auth:      s.Auth,
			Store:     s.Store,
			Approvals: s.Approvals,
		})
	} else {
		providers.RegisterMCPBuiltinTools(s.ToolRegistry, providers.MCPBuiltinDeps{
			Auth:           s.Auth,
			Store:          s.Store,
			Gateway:        s.Gateway,
			KBSearch:       s.KBSearch,
			Tables:         s.Tables,
			Approvals:      s.Approvals,
			RunnerRegistry: s.RunnerRegistry,
		})
	}

	// Initial projection + live reactive sync for notifications/tools/list_changed.
	s.syncToolsToServer(srv, s.ToolRegistry.List())
	s.state.unsubToolsChanged = s.ToolRegistry.OnToolsChanged(func(_ uint64, specs []extsdk.ToolSpec) {
		s.syncToolsToServer(srv, specs)
	})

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
					if !s.ToolRegistry.IsVisible(ctx, t.Name, principal) {
						continue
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

func (s *MCPService) syncToolsToServer(srv *mcp.Server, specs []extsdk.ToolSpec) {
	if srv == nil || s.state == nil {
		return
	}
	s.state.toolsSyncMu.Lock()
	defer s.state.toolsSyncMu.Unlock()

	desired := make(map[string]extsdk.ToolSpec, len(specs))
	for _, sp := range specs {
		if sp.Name != "" {
			desired[sp.Name] = sp
		}
	}

	var toRemove []string
	for existing := range s.state.syncedToolHashes {
		if _, ok := desired[existing]; !ok {
			toRemove = append(toRemove, existing)
			delete(s.state.syncedToolHashes, existing)
		}
	}
	if len(toRemove) > 0 {
		srv.RemoveTools(toRemove...)
	}

	for name, sp := range desired {
		fp := mcpToolSpecFingerprint(sp)
		if prevFP, already := s.state.syncedToolHashes[name]; already {
			if prevFP == fp {
				continue
			}
			srv.RemoveTools(name)
		}
		toolName := name
		inputSchema := sp.InputSchema
		if len(inputSchema) == 0 {
			inputSchema = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		toolDef := &mcp.Tool{
			Name:        sp.Name,
			Description: sp.Description,
			InputSchema: inputSchema,
		}
		if len(sp.OutputSchema) > 0 {
			toolDef.OutputSchema = sp.OutputSchema
		}
		srv.AddTool(toolDef, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			var rawArgs json.RawMessage
			if req != nil && req.Params != nil {
				rawArgs = req.Params.Arguments
			}
			return s.dispatchRegisteredTool(ctx, toolName, rawArgs), nil
		})
		s.state.syncedToolHashes[name] = fp
	}
}

func mcpToolSpecFingerprint(sp extsdk.ToolSpec) string {
	raw, _ := json.Marshal(struct {
		Name         string         `json:"n"`
		Description  string         `json:"d"`
		InputSchema  map[string]any `json:"i,omitempty"`
		OutputSchema map[string]any `json:"o,omitempty"`
	}{
		Name:         sp.Name,
		Description:  sp.Description,
		InputSchema:  sp.InputSchema,
		OutputSchema: sp.OutputSchema,
	})
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}

// dispatchRegisteredTool executes EVERY MCP tool (built-in and plugin) through the single
// lock-free O(1) runtime.ToolRegistry dispatch path with RBAC scope enforcement.
func (s *MCPService) dispatchRegisteredTool(ctx context.Context, name string, rawArgs json.RawMessage) *mcp.CallToolResult {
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
		trimmed := bytes.TrimSpace(res.Data)
		if len(trimmed) > 0 && json.Valid(trimmed) {
			text := res.Content
			if text == "" {
				text = string(trimmed)
			}
			var structured any
			if !bytes.Equal(trimmed, []byte("null")) {
				structured = json.RawMessage(trimmed)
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

// MCPToolDefinitions returns the canonical metadata for all 8 built-in FDBase MCP tools.
func MCPToolDefinitions() []MCPToolDef {
	specs := providers.MCPBuiltinSpecs()
	out := make([]MCPToolDef, len(specs))
	for i, sp := range specs {
		out[i] = MCPToolDef{
			Name:        sp.Name,
			Description: sp.Description,
			InputSchema: sp.InputSchema,
		}
	}
	return out
}

// BuildCatalog constructs the `/api/v1/mcp/catalog` discovery response directly projected from ToolRegistry.
func (s *MCPService) BuildCatalog(ctx context.Context, origin string) MCPCatalog {
	s.initHandlers()
	if strings.TrimSpace(origin) == "" {
		origin = "http://localhost:8080"
	}
	endpointURL := strings.TrimRight(origin, "/") + "/api/v1/mcp"

	principal := extsdkPrincipalFromContext(ctx, s.Auth)
	var toolDefs []MCPToolDef
	if s.ToolRegistry != nil {
		specs := s.ToolRegistry.ListVisible(ctx, principal)
		toolDefs = make([]MCPToolDef, 0, len(specs))
		for _, sp := range specs {
			schema := sp.InputSchema
			if len(schema) == 0 {
				schema = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			toolDefs = append(toolDefs, MCPToolDef{
				Name:         sp.Name,
				Description:  sp.Description,
				InputSchema:  schema,
				OutputSchema: sp.OutputSchema,
			})
		}
	}
	if len(toolDefs) == 0 {
		toolDefs = MCPToolDefinitions()
	}

	return MCPCatalog{
		ServerName:      "fdbase-mcp",
		ServerVersion:   config.Version,
		ProtocolVersion: MCPProtocolVersion,
		Transport:       "streamable_http",
		EndpointPath:    "/api/v1/mcp",
		EndpointURL:     endpointURL,
		Capabilities:    []string{"tools", "resources"},
		Tools:           toolDefs,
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

// ListResources enumerates authorized Space and Table fdb:// resources.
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
	sp, err := s.Store.GetSpaceBySlug(ctx, currentOrgIDCompose(ctx), parsed.Space)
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
	} else if s.ResolverRegistry != nil {
		if rr, rErr := s.ResolverRegistry.Resolve(ctx, extsdkPrincipalFromContext(ctx, s.Auth), parsed); rErr == nil && rr != nil {
			payload["resource"] = rr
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

func (s *MCPService) sessionOwnerKey(ctx context.Context) (string, bool) {
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok || strings.TrimSpace(p.User.ID) == "" {
		return "", false
	}
	return p.Org.ID + ":" + p.User.ID, true
}

func (s *MCPService) recordSessionOwner(ctx context.Context, sessID string) {
	if s.Auth == nil || s.state == nil || sessID == "" {
		return
	}
	if key, ok := s.sessionOwnerKey(ctx); ok {
		s.state.sessionMu.Lock()
		if s.state.sessionOwners == nil {
			s.state.sessionOwners = make(map[string]string)
		}
		s.state.sessionOwners[sessID] = key
		s.state.sessionMu.Unlock()
	}
}

func (s *MCPService) verifySessionOwner(ctx context.Context, sessID string) bool {
	if s.Auth == nil || s.state == nil || sessID == "" {
		return true
	}
	s.state.sessionMu.RLock()
	ownerKey, exists := s.state.sessionOwners[sessID]
	s.state.sessionMu.RUnlock()
	if !exists {
		return true
	}
	callerKey, ok := s.sessionOwnerKey(ctx)
	return ok && callerKey == ownerKey
}

func (s *MCPService) deleteSessionOwner(sessID string) {
	if s.state == nil || sessID == "" {
		return
	}
	s.state.sessionMu.Lock()
	delete(s.state.sessionOwners, sessID)
	s.state.sessionMu.Unlock()
}

func isMCPInitializePayload(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false
	}
	var single struct {
		Method string `json:"method"`
	}
	return json.Unmarshal(trimmed, &single) == nil && single.Method == "initialize"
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

func mcpSDKJSONResult(v any) *mcp.CallToolResult {
	encoded, err := json.Marshal(v)
	if err != nil {
		return mcpSDKErrorResult(err)
	}
	var structured any
	if !bytes.Equal(encoded, []byte("null")) {
		structured = json.RawMessage(encoded)
	}
	return &mcp.CallToolResult{
		Content:           []mcp.Content{&mcp.TextContent{Text: string(encoded)}},
		StructuredContent: structured,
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
	requiredPerm = strings.ToLower(strings.TrimSpace(requiredPerm))
	requiredRank := auth.PermissionRank(requiredPerm)
	if requiredRank == 0 {
		requiredPerm = auth.PermRead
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
