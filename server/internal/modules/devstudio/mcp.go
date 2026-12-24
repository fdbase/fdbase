package devstudio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

// RegisterMCPServerInput defines parameters for registering an external MCP server.
type RegisterMCPServerInput struct {
	OrgID       string         `json:"org_id"`
	SpaceID     string         `json:"space_id,omitempty"`
	Slug        string         `json:"slug"`
	Name        string         `json:"name,omitempty"`
	Transport   string         `json:"transport,omitempty"` // streamable_http | stdio
	EndpointURL string         `json:"endpoint_url"`
	AuthConfig  map[string]any `json:"auth_config,omitempty"`
	Exposure    string         `json:"exposure,omitempty"` // deferred | eager
	Enabled     *bool          `json:"enabled,omitempty"`
}

// ListMCPServersFilter filters registered MCP servers.
type ListMCPServersFilter struct {
	OrgID       string
	SpaceID     string
	Exposure    string // deferred | eager
	EnabledOnly bool
	Limit       int
}

// UpdateMCPServerInput defines mutable fields for updating a registered MCP server.
// Accepts `auth_token` as a convenience alias merged into `AuthConfig["token"]` for POST/PATCH symmetry.
type UpdateMCPServerInput struct {
	Name        *string        `json:"name,omitempty"`
	Transport   *string        `json:"transport,omitempty"`
	EndpointURL *string        `json:"endpoint_url,omitempty"`
	AuthConfig  map[string]any `json:"auth_config,omitempty"`
	AuthToken   *string        `json:"auth_token,omitempty"`
	Exposure    *string        `json:"exposure,omitempty"`
	Enabled     *bool          `json:"enabled,omitempty"`
}

// MCPToolCallResult holds the normalized output returned by an external MCP server's `tools/call`.
type MCPToolCallResult struct {
	Content   string         `json:"content"`
	IsError   bool           `json:"is_error,omitempty"`
	RawResult map[string]any `json:"raw_result,omitempty"`
}

const mcpToolsCacheTTL = 60 * time.Second

type mcpToolsCacheEntry struct {
	tools     []MCPToolSummary
	expiresAt time.Time
}

var mcpToolsCache sync.Map // map[serverID]mcpToolsCacheEntry

func invalidateMCPToolsCache(serverID string) {
	if id := strings.TrimSpace(serverID); id != "" {
		mcpToolsCache.Delete(id)
	}
}

// RegisterMCPServer registers an external MCP server with encrypted `auth_config_enc`
// and configurable `deferred|eager` exposure policy.
func (s *Service) RegisterMCPServer(ctx context.Context, in RegisterMCPServerInput) (*MCPServer, error) {
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := validateResourceSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	transport := strings.TrimSpace(in.Transport)
	if transport == "" {
		transport = MCPTransportStreamableHTTP
	}
	if transport != MCPTransportStreamableHTTP && transport != MCPTransportStdio {
		return nil, fmt.Errorf("%w: unsupported MCP transport %q", ErrInvalidInput, transport)
	}

	exposure := strings.TrimSpace(in.Exposure)
	if exposure == "" {
		exposure = MCPExposureDeferred
	}
	if exposure != MCPExposureDeferred && exposure != MCPExposureEager {
		return nil, fmt.Errorf("%w: unsupported MCP exposure %q (must be deferred or eager)", ErrInvalidInput, exposure)
	}

	endpointURL := strings.TrimSpace(in.EndpointURL)
	if transport == MCPTransportStreamableHTTP {
		u, err := url.Parse(endpointURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, fmt.Errorf("%w: streamable_http MCP server requires a valid http(s) endpoint_url", ErrInvalidInput)
		}
	} else if endpointURL == "" {
		return nil, fmt.Errorf("%w: endpoint_url (command) is required", ErrInvalidInput)
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	spaceArg, err := nullableUUID(in.SpaceID)
	if err != nil {
		return nil, fmt.Errorf("%w: space_id: %v", ErrInvalidInput, err)
	}

	serverID := uuid.NewString()
	var authConfigEnc string
	if len(in.AuthConfig) > 0 {
		if s.vault == nil {
			return nil, ErrVaultRequired
		}
		rawAuth, err := json.Marshal(in.AuthConfig)
		if err != nil {
			return nil, fmt.Errorf("%w: marshal auth_config: %v", ErrInvalidInput, err)
		}
		authConfigEnc, err = s.vault.EncryptSecret(rawAuth, crypto.RowAAD("mcp_servers", serverID, "auth_config_enc"))
		if err != nil {
			return nil, fmt.Errorf("devstudio: encrypt mcp auth_config: %w", err)
		}
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO mcp_servers (
			id, org_id, space_id, slug, name, transport, endpoint_url, auth_config_enc, exposure, enabled
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10
		)
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
	`, serverID, orgID, spaceArg, slug, name, transport, endpointURL, authConfigEnc, exposure, enabled)

	srv, err := scanMCPServer(row)
	if err != nil {
		return nil, mapPGError(err, "mcp_server")
	}
	return srv, nil
}

// ListMCPServers lists registered MCP servers, optionally filtered by exposure (`deferred|eager`).
func (s *Service) ListMCPServers(ctx context.Context, filter ListMCPServersFilter) ([]MCPServer, error) {
	limit := clampLimit(filter.Limit, 50, 200)

	args := make([]any, 0, 5)
	conds := []string{"1=1"}
	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		args = append(args, orgID)
		conds = append(conds, fmt.Sprintf("org_id = $%d::uuid", len(args)))
	}
	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		args = append(args, spaceID)
		conds = append(conds, fmt.Sprintf("(space_id = $%d::uuid OR space_id IS NULL)", len(args)))
	}
	if exp := strings.TrimSpace(filter.Exposure); exp != "" {
		if exp != MCPExposureDeferred && exp != MCPExposureEager {
			return nil, fmt.Errorf("%w: unsupported exposure filter %q", ErrInvalidInput, exp)
		}
		args = append(args, exp)
		conds = append(conds, fmt.Sprintf("exposure = $%d", len(args)))
	}
	if filter.EnabledOnly {
		conds = append(conds, "enabled = true")
	}
	args = append(args, limit)

	q := fmt.Sprintf(`
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
		FROM mcp_servers
		WHERE %s
		ORDER BY exposure DESC, updated_at DESC
		LIMIT $%d
	`, strings.Join(conds, " AND "), len(args))

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("devstudio: list mcp_servers: %w", err)
	}
	defer rows.Close()

	out := make([]MCPServer, 0)
	for rows.Next() {
		srv, err := scanMCPServer(rows)
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan mcp_server: %w", err)
		}
		out = append(out, *srv)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate mcp_servers: %w", err)
	}
	return out, nil
}

// UpdateMCPServer updates a registered MCP server owned by orgID.
func (s *Service) UpdateMCPServer(ctx context.Context, orgID, serverID string, in UpdateMCPServerInput) (*MCPServer, error) {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	serverID = strings.TrimSpace(serverID)
	if _, err := uuid.Parse(serverID); err != nil {
		return nil, fmt.Errorf("%w: valid server_id is required", ErrInvalidInput)
	}

	var cur MCPServer
	var curAuthEnc string
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
		FROM mcp_servers
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, serverID, orgID).Scan(
		&cur.ID, &cur.OrgID, &cur.SpaceID, &cur.Slug, &cur.Name,
		&cur.Transport, &cur.EndpointURL, &curAuthEnc, &cur.Exposure, &cur.Enabled, &cur.CreatedAt, &cur.UpdatedAt,
	); err != nil {
		return nil, mapPGError(err, "mcp_server")
	}

	name := cur.Name
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
		if name == "" {
			return nil, fmt.Errorf("%w: mcp server name cannot be empty", ErrInvalidInput)
		}
	}
	transport := cur.Transport
	if in.Transport != nil {
		transport = strings.TrimSpace(*in.Transport)
		if transport != MCPTransportStreamableHTTP && transport != MCPTransportStdio {
			return nil, fmt.Errorf("%w: unsupported MCP transport %q", ErrInvalidInput, transport)
		}
	}
	endpointURL := cur.EndpointURL
	if in.EndpointURL != nil {
		endpointURL = strings.TrimSpace(*in.EndpointURL)
	}
	if transport == MCPTransportStreamableHTTP {
		u, err := url.Parse(endpointURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, fmt.Errorf("%w: streamable_http MCP server requires a valid http(s) endpoint_url", ErrInvalidInput)
		}
	} else if endpointURL == "" {
		return nil, fmt.Errorf("%w: endpoint_url (command) is required", ErrInvalidInput)
	}

	exposure := cur.Exposure
	if in.Exposure != nil {
		exposure = strings.TrimSpace(*in.Exposure)
		if exposure != MCPExposureDeferred && exposure != MCPExposureEager {
			return nil, fmt.Errorf("%w: unsupported MCP exposure %q", ErrInvalidInput, exposure)
		}
	}
	enabled := cur.Enabled
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	authConfigEnc := curAuthEnc
	if in.AuthConfig != nil || in.AuthToken != nil {
		mergedAuth := make(map[string]any)
		if in.AuthConfig != nil {
			for k, v := range in.AuthConfig {
				mergedAuth[k] = v
			}
		} else if curAuthEnc != "" && s.vault != nil {
			// Preserve existing auth_config keys when only patching auth_token.
			if plain, decErr := s.vault.DecryptSecret(curAuthEnc, crypto.RowAAD("mcp_servers", serverID, "auth_config_enc")); decErr == nil {
				_ = json.Unmarshal(plain, &mergedAuth)
			}
		}
		if in.AuthToken != nil {
			tok := strings.TrimSpace(*in.AuthToken)
			if tok != "" {
				mergedAuth["token"] = tok
			} else {
				delete(mergedAuth, "token")
			}
		}

		if len(mergedAuth) == 0 {
			authConfigEnc = ""
		} else {
			if s.vault == nil {
				return nil, ErrVaultRequired
			}
			rawAuth, err := json.Marshal(mergedAuth)
			if err != nil {
				return nil, fmt.Errorf("%w: marshal auth_config: %v", ErrInvalidInput, err)
			}
			authConfigEnc, err = s.vault.EncryptSecret(rawAuth, crypto.RowAAD("mcp_servers", serverID, "auth_config_enc"))
			if err != nil {
				return nil, fmt.Errorf("devstudio: encrypt mcp auth_config: %w", err)
			}
		}
	}

	srv, err := scanMCPServer(s.pool.QueryRow(ctx, `
		UPDATE mcp_servers
		SET name = $3,
		    transport = $4,
		    endpoint_url = $5,
		    auth_config_enc = $6,
		    exposure = $7,
		    enabled = $8,
		    updated_at = now()
		WHERE id = $1::uuid AND org_id = $2::uuid
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
	`, serverID, orgID, name, transport, endpointURL, authConfigEnc, exposure, enabled))
	if err != nil {
		return nil, mapPGError(err, "mcp_server")
	}
	invalidateMCPToolsCache(serverID)
	return srv, nil
}

// DeleteMCPServer deletes a registered MCP server owned by orgID.
func (s *Service) DeleteMCPServer(ctx context.Context, orgID, serverID string) error {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	serverID = strings.TrimSpace(serverID)
	if _, err := uuid.Parse(serverID); err != nil {
		return fmt.Errorf("%w: valid server_id is required", ErrInvalidInput)
	}

	tag, err := s.pool.Exec(ctx, `DELETE FROM mcp_servers WHERE id = $1::uuid AND org_id = $2::uuid`, serverID, orgID)
	if err != nil {
		return fmt.Errorf("devstudio: delete mcp_server: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	invalidateMCPToolsCache(serverID)
	return nil
}

func (s *Service) decryptMCPAuthHeaders(serverID, authEnc string) map[string]string {
	authHeaders := make(map[string]string)
	if authEnc == "" || s.vault == nil {
		return authHeaders
	}
	plain, decErr := s.vault.DecryptSecret(authEnc, crypto.RowAAD("mcp_servers", serverID, "auth_config_enc"))
	if decErr != nil {
		return authHeaders
	}
	var authCfg map[string]any
	if json.Unmarshal(plain, &authCfg) != nil {
		return authHeaders
	}
	if tok, ok := authCfg["bearer_token"].(string); ok && strings.TrimSpace(tok) != "" {
		authHeaders["Authorization"] = "Bearer " + strings.TrimSpace(tok)
	} else if tok, ok := authCfg["token"].(string); ok && strings.TrimSpace(tok) != "" {
		authHeaders["Authorization"] = "Bearer " + strings.TrimSpace(tok)
	} else if key, ok := authCfg["api_key"].(string); ok && strings.TrimSpace(key) != "" {
		authHeaders["Authorization"] = "Bearer " + strings.TrimSpace(key)
	}
	if hdrs, ok := authCfg["headers"].(map[string]any); ok {
		for k, v := range hdrs {
			if ks := strings.TrimSpace(k); ks != "" {
				authHeaders[ks] = fmt.Sprint(v)
			}
		}
	}
	return authHeaders
}

// ListMCPServerTools returns cached (60s TTL) or freshly discovered JSON-RPC tools for a registered
// streamable_http MCP server. Unreachable servers return an empty slice and error without blocking
// subsequent callers indefinitely.
func (s *Service) ListMCPServerTools(ctx context.Context, orgID, serverID string) ([]MCPToolSummary, error) {
	serverID = strings.TrimSpace(serverID)
	if serverID == "" {
		return nil, fmt.Errorf("%w: server_id is required", ErrInvalidInput)
	}
	if cached, ok := mcpToolsCache.Load(serverID); ok {
		entry := cached.(mcpToolsCacheEntry)
		if time.Now().Before(entry.expiresAt) {
			cp := make([]MCPToolSummary, len(entry.tools))
			copy(cp, entry.tools)
			return cp, nil
		}
	}
	probe, err := s.ProbeMCPServer(ctx, orgID, serverID)
	if err != nil {
		return nil, err
	}
	if !probe.OK {
		// Cache empty failure briefly (15s) to avoid hammering dead external endpoints on every turn.
		mcpToolsCache.Store(serverID, mcpToolsCacheEntry{
			tools:     []MCPToolSummary{},
			expiresAt: time.Now().Add(15 * time.Second),
		})
		return []MCPToolSummary{}, fmt.Errorf("mcp server %s unreachable: %s", probe.Slug, probe.Message)
	}
	tools := probe.Tools
	if tools == nil {
		tools = []MCPToolSummary{}
	}
	mcpToolsCache.Store(serverID, mcpToolsCacheEntry{
		tools:     append([]MCPToolSummary(nil), tools...),
		expiresAt: time.Now().Add(mcpToolsCacheTTL),
	})
	return tools, nil
}

// CallMCPTool executes a JSON-RPC 2.0 `initialize` + `tools/call` against an enabled streamable_http
// MCP server owned by orgID, decrypting its Vault-protected auth headers on demand.
func (s *Service) CallMCPTool(ctx context.Context, orgID, serverID, toolName string, arguments map[string]any) (*MCPToolCallResult, error) {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	serverID = strings.TrimSpace(serverID)
	if _, err := uuid.Parse(serverID); err != nil {
		return nil, fmt.Errorf("%w: valid server_id is required", ErrInvalidInput)
	}
	toolName = strings.TrimSpace(toolName)
	if toolName == "" {
		return nil, fmt.Errorf("%w: tool_name is required", ErrInvalidInput)
	}

	var srv MCPServer
	var authEnc string
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
		FROM mcp_servers
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, serverID, orgID).Scan(
		&srv.ID, &srv.OrgID, &srv.SpaceID, &srv.Slug, &srv.Name,
		&srv.Transport, &srv.EndpointURL, &authEnc, &srv.Exposure, &srv.Enabled, &srv.CreatedAt, &srv.UpdatedAt,
	); err != nil {
		return nil, mapPGError(err, "mcp_server")
	}
	if !srv.Enabled {
		return nil, fmt.Errorf("%w: mcp server %q is disabled", ErrInvalidInput, srv.Slug)
	}
	if srv.Transport != MCPTransportStreamableHTTP {
		return nil, fmt.Errorf("%w: live tool invocation only supports streamable_http transport (got %q)", ErrInvalidInput, srv.Transport)
	}

	policy := s.currentMCPNetPolicy()
	if _, err := policy.ValidateURL(srv.EndpointURL); err != nil {
		return nil, fmt.Errorf("mcp %s: %w", srv.Slug, err)
	}

	authHeaders := s.decryptMCPAuthHeaders(srv.ID, authEnc)
	callCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	client := netsec.NewSafeHTTPClient(policy, 15*time.Second)

	initPayload := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": "2024-11-05",
			"capabilities":    map[string]any{},
			"clientInfo": map[string]any{
				"name":    "fdbase",
				"version": "1.0.0",
			},
		},
	}
	_, sessionID, err := callMCPJSONRPC(callCtx, client, srv.EndpointURL, authHeaders, "", initPayload)
	if err != nil {
		return nil, fmt.Errorf("mcp %s initialize: %w", srv.Slug, err)
	}

	if arguments == nil {
		arguments = map[string]any{}
	}
	callPayload := map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      toolName,
			"arguments": arguments,
		},
	}
	rawRes, _, err := callMCPJSONRPC(callCtx, client, srv.EndpointURL, authHeaders, sessionID, callPayload)
	if err != nil {
		return nil, fmt.Errorf("mcp %s tools/call(%s): %w", srv.Slug, toolName, err)
	}

	isErr, _ := rawRes["isError"].(bool)
	var textParts []string
	if blocks, ok := rawRes["content"].([]any); ok {
		for _, blk := range blocks {
			bm, ok := blk.(map[string]any)
			if !ok {
				continue
			}
			if txt, ok := bm["text"].(string); ok && strings.TrimSpace(txt) != "" {
				textParts = append(textParts, txt)
			}
		}
	}
	content := strings.Join(textParts, "\n")
	if strings.TrimSpace(content) == "" {
		if encoded, mErr := json.Marshal(rawRes); mErr == nil {
			content = string(encoded)
		}
	}
	return &MCPToolCallResult{
		Content:   content,
		IsError:   isErr,
		RawResult: rawRes,
	}, nil
}

// ProbeMCPServer executes a live JSON-RPC 2.0 `initialize` + `tools/list` probe against
// a streamable_http MCP server (handling both JSON and SSE responses), or returns a graceful
// capability report for stdio MCP servers.
func (s *Service) ProbeMCPServer(ctx context.Context, orgID, serverID string) (*MCPProbeResult, error) {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	serverID = strings.TrimSpace(serverID)
	if _, err := uuid.Parse(serverID); err != nil {
		return nil, fmt.Errorf("%w: valid server_id is required", ErrInvalidInput)
	}

	var srv MCPServer
	var authEnc string
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name,
			transport, endpoint_url, auth_config_enc, exposure, enabled, created_at, updated_at
		FROM mcp_servers
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, serverID, orgID).Scan(
		&srv.ID, &srv.OrgID, &srv.SpaceID, &srv.Slug, &srv.Name,
		&srv.Transport, &srv.EndpointURL, &authEnc, &srv.Exposure, &srv.Enabled, &srv.CreatedAt, &srv.UpdatedAt,
	); err != nil {
		return nil, mapPGError(err, "mcp_server")
	}

	started := time.Now()
	result := &MCPProbeResult{
		ServerID:  srv.ID,
		Slug:      srv.Slug,
		Transport: srv.Transport,
		Tools:     make([]MCPToolSummary, 0),
		CheckedAt: time.Now().UTC(),
	}

	if srv.Transport == MCPTransportStdio {
		result.OK = true
		result.Message = "stdio transport launches on demand inside agent sessions; endpoint command verified non-empty"
		result.LatencyMS = time.Since(started).Milliseconds()
		return result, nil
	}

	policy := s.currentMCPNetPolicy()
	if _, err := policy.ValidateURL(srv.EndpointURL); err != nil {
		return nil, fmt.Errorf("mcp %s: %w", srv.Slug, err)
	}

	authHeaders := s.decryptMCPAuthHeaders(srv.ID, authEnc)

	probeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	client := netsec.NewSafeHTTPClient(policy, 8*time.Second)

	// 1. JSON-RPC initialize
	initPayload := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": "2024-11-05",
			"capabilities":    map[string]any{},
			"clientInfo": map[string]any{
				"name":    "fdbase",
				"version": "1.0.0",
			},
		},
	}
	initRes, sessionID, err := callMCPJSONRPC(probeCtx, client, srv.EndpointURL, authHeaders, "", initPayload)
	if err != nil {
		result.OK = false
		result.Message = fmt.Sprintf("initialize failed: %v", err)
		result.LatencyMS = time.Since(started).Milliseconds()
		return result, nil
	}
	if pv, ok := initRes["protocolVersion"].(string); ok {
		result.ProtocolVersion = pv
	}
	if si, ok := initRes["serverInfo"].(map[string]any); ok {
		if sn, ok := si["name"].(string); ok {
			result.ServerName = sn
		}
		if sv, ok := si["version"].(string); ok {
			result.ServerVersion = sv
		}
	}

	// 2. JSON-RPC tools/list
	toolsPayload := map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
		"params":  map[string]any{},
	}
	toolsRes, _, err := callMCPJSONRPC(probeCtx, client, srv.EndpointURL, authHeaders, sessionID, toolsPayload)
	if err != nil {
		result.OK = true // initialize succeeded even if tools/list unsupported or empty
		result.Message = fmt.Sprintf("initialized (%s); tools/list warning: %v", result.ServerName, err)
		result.LatencyMS = time.Since(started).Milliseconds()
		return result, nil
	}

	if rawTools, ok := toolsRes["tools"].([]any); ok {
		for _, item := range rawTools {
			tm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			ts := MCPToolSummary{
				Name: strings.TrimSpace(fmt.Sprint(tm["name"])),
			}
			if d, ok := tm["description"].(string); ok {
				ts.Description = d
			}
			if schema, ok := tm["inputSchema"].(map[string]any); ok {
				ts.InputSchema = schema
			}
			if ts.Name != "" {
				result.Tools = append(result.Tools, ts)
			}
		}
	}

	result.OK = true
	result.Message = fmt.Sprintf("connected; discovered %d tool(s)", len(result.Tools))
	result.LatencyMS = time.Since(started).Milliseconds()
	mcpToolsCache.Store(srv.ID, mcpToolsCacheEntry{
		tools:     append([]MCPToolSummary(nil), result.Tools...),
		expiresAt: time.Now().Add(mcpToolsCacheTTL),
	})
	return result, nil
}

func callMCPJSONRPC(
	ctx context.Context,
	client *http.Client,
	endpointURL string,
	authHeaders map[string]string,
	sessionID string,
	payload map[string]any,
) (map[string]any, string, error) {
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if sessionID != "" {
		req.Header.Set("Mcp-Session-Id", sessionID)
	}
	for k, v := range authHeaders {
		req.Header.Set(k, v)
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()

	respSession := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id"))
	if respSession == "" {
		respSession = sessionID
	}

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return nil, respSession, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := strings.TrimSpace(string(rawBody))
		if len(snippet) > 200 {
			snippet = snippet[:200]
		}
		return nil, respSession, fmt.Errorf("HTTP %d: %s", resp.StatusCode, snippet)
	}

	jsonPayload := extractJSONFromMCPReply(resp.Header.Get("Content-Type"), rawBody)
	if len(jsonPayload) == 0 {
		return nil, respSession, fmt.Errorf("empty JSON-RPC response body")
	}

	var envelope struct {
		Result map[string]any `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(jsonPayload, &envelope); err != nil {
		return nil, respSession, fmt.Errorf("decode JSON-RPC response: %w", err)
	}
	if envelope.Error != nil {
		return nil, respSession, fmt.Errorf("JSON-RPC error %d: %s", envelope.Error.Code, envelope.Error.Message)
	}
	if envelope.Result == nil {
		return map[string]any{}, respSession, nil
	}
	return envelope.Result, respSession, nil
}

func extractJSONFromMCPReply(contentType string, raw []byte) []byte {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if strings.Contains(strings.ToLower(contentType), "text/event-stream") || bytes.HasPrefix(trimmed, []byte("event:")) || bytes.HasPrefix(trimmed, []byte("data:")) {
		scanner := bufio.NewScanner(bytes.NewReader(trimmed))
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if strings.HasPrefix(line, "data:") {
				data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
				if strings.HasPrefix(data, "{") && json.Valid([]byte(data)) {
					return []byte(data)
				}
			}
		}
	}
	return trimmed
}

func scanMCPServer(r rowScanner) (*MCPServer, error) {
	var (
		srv     MCPServer
		authEnc string
	)
	if err := r.Scan(
		&srv.ID, &srv.OrgID, &srv.SpaceID, &srv.Slug, &srv.Name,
		&srv.Transport, &srv.EndpointURL, &authEnc, &srv.Exposure, &srv.Enabled, &srv.CreatedAt, &srv.UpdatedAt,
	); err != nil {
		return nil, err
	}
	srv.HasAuthConfig = authEnc != ""
	return &srv, nil
}
