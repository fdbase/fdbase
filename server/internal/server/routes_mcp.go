package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	mcpProtocolVersion  = "2025-03-26"
	mcpSessionHeader    = "Mcp-Session-Id"
	maxMCPRequestBytes  = 4 << 20 // 4 MiB
	maxMCPTableLimit    = 100
	defaultMCPListLimit = 25
)

type mcpRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type mcpRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type mcpRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *mcpRPCError    `json:"error,omitempty"`
}

type mcpToolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type mcpContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type mcpToolResult struct {
	Content           []mcpContentBlock `json:"content"`
	StructuredContent any               `json:"structuredContent,omitempty"`
	IsError           bool              `json:"isError,omitempty"`
}

func mcpToolDefinitions() []mcpToolDef {
	return []mcpToolDef{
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

// handleMCPPost serves standard MCP Streamable HTTP JSON-RPC 2.0 requests on POST /api/v1/mcp.
func handleMCPPost(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(io.LimitReader(r.Body, maxMCPRequestBytes+1))
		if err != nil {
			writeMCPRPCError(w, http.StatusBadRequest, nil, -32700, "failed to read request body")
			return
		}
		if len(raw) > maxMCPRequestBytes {
			writeMCPRPCError(w, http.StatusRequestEntityTooLarge, nil, -32600, "request payload exceeds 4 MiB limit")
			return
		}
		trimmed := strings.TrimSpace(string(raw))
		if trimmed == "" {
			writeMCPRPCError(w, http.StatusBadRequest, nil, -32700, "empty request body")
			return
		}

		ctx := r.Context()
		sessionID := strings.TrimSpace(r.Header.Get(mcpSessionHeader))

		// Support JSON-RPC 2.0 batch arrays.
		if strings.HasPrefix(trimmed, "[") {
			var batch []mcpRPCRequest
			if err := json.Unmarshal([]byte(trimmed), &batch); err != nil {
				writeMCPRPCError(w, http.StatusBadRequest, nil, -32700, "invalid JSON-RPC batch")
				return
			}
			if len(batch) == 0 {
				writeMCPRPCError(w, http.StatusBadRequest, nil, -32600, "empty JSON-RPC batch")
				return
			}
			responses := make([]mcpRPCResponse, 0, len(batch))
			for _, req := range batch {
				resp, hasResp, newSessID := dispatchMCPRequest(ctx, deps, req, sessionID)
				if newSessID != "" {
					sessionID = newSessID
				}
				if hasResp {
					responses = append(responses, resp)
				}
			}
			if sessionID != "" {
				w.Header().Set(mcpSessionHeader, sessionID)
			}
			if len(responses) == 0 {
				w.WriteHeader(http.StatusAccepted)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(responses)
			return
		}

		var req mcpRPCRequest
		if err := json.Unmarshal([]byte(trimmed), &req); err != nil {
			writeMCPRPCError(w, http.StatusBadRequest, nil, -32700, "invalid JSON-RPC payload")
			return
		}

		resp, hasResp, newSessID := dispatchMCPRequest(ctx, deps, req, sessionID)
		if newSessID != "" {
			w.Header().Set(mcpSessionHeader, newSessID)
		} else if sessionID != "" {
			w.Header().Set(mcpSessionHeader, sessionID)
		}
		if !hasResp {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(resp)
	}
}

// handleMCPGet opens a lightweight SSE keep-alive channel for Streamable HTTP MCP clients.
func handleMCPGet() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "streaming unsupported", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
		if sid := strings.TrimSpace(r.Header.Get(mcpSessionHeader)); sid != "" {
			w.Header().Set(mcpSessionHeader, sid)
		}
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
}

// handleMCPDelete closes an MCP Streamable HTTP session cleanly.
func handleMCPDelete() http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}
}

func dispatchMCPRequest(
	ctx context.Context,
	deps Dependencies,
	req mcpRPCRequest,
	sessionID string,
) (mcpRPCResponse, bool, string) {
	isNotification := len(req.ID) == 0 || strings.TrimSpace(string(req.ID)) == "null"

	if req.JSONRPC != "" && req.JSONRPC != "2.0" {
		return mcpRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &mcpRPCError{Code: -32600, Message: "unsupported jsonrpc version"},
		}, true, ""
	}

	switch req.Method {
	case "initialize":
		if sessionID == "" {
			sessionID = "mcp-" + uuid.NewString()
		}
		return mcpRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": mcpProtocolVersion,
				"capabilities": map[string]any{
					"tools":     map[string]any{"listChanged": false},
					"resources": map[string]any{"listChanged": false},
				},
				"serverInfo": map[string]any{
					"name":    "fdbase-mcp",
					"version": config.Version,
				},
			},
		}, true, sessionID

	case "notifications/initialized", "notifications/cancelled":
		return mcpRPCResponse{}, false, ""

	case "ping":
		if isNotification {
			return mcpRPCResponse{}, false, ""
		}
		return mcpRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{},
		}, true, ""

	case "resources/list":
		return mcpRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"resources": listMCPResources(ctx, deps),
			},
		}, true, ""

	case "resources/read":
		var params struct {
			URI string `json:"uri"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.URI) == "" {
			return mcpRPCResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &mcpRPCError{Code: -32602, Message: "invalid resources/read params: uri is required"},
			}, true, ""
		}
		contents, err := readMCPResourceContents(ctx, deps, strings.TrimSpace(params.URI))
		if err != nil {
			return mcpRPCResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &mcpRPCError{Code: -32602, Message: err.Error()},
			}, true, ""
		}
		return mcpRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"contents": contents},
		}, true, ""

	case "tools/list":
		return mcpRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"tools": mcpToolDefinitions(),
			},
		}, true, ""

	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.Name) == "" {
			return mcpRPCResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &mcpRPCError{Code: -32602, Message: "invalid tools/call params: name is required"},
			}, true, ""
		}
		toolRes := executeMCPTool(ctx, deps, strings.TrimSpace(params.Name), params.Arguments)
		return mcpRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  toolRes,
		}, true, ""

	default:
		if isNotification {
			return mcpRPCResponse{}, false, ""
		}
		return mcpRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &mcpRPCError{Code: -32601, Message: fmt.Sprintf("method not found: %s", req.Method)},
		}, true, ""
	}
}

func executeMCPTool(
	ctx context.Context,
	deps Dependencies,
	name string,
	rawArgs json.RawMessage,
) mcpToolResult {
	switch name {
	case "fdbase_list_spaces":
		spaces, err := listAccessibleSpaces(ctx, deps, auth.PermRead)
		if err != nil {
			return mcpErrorResult(err)
		}
		return mcpJSONResult(map[string]any{"items": spaces})

	case "fdbase_search":
		var args struct {
			Query string `json:"query"`
			Space string `json:"space"`
			Limit int    `json:"limit"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpErrorResult(err)
		}
		args.Query = strings.TrimSpace(args.Query)
		if args.Query == "" {
			return mcpErrorResult(errors.New("query is required"))
		}
		limit := args.Limit
		if limit <= 0 {
			limit = 10
		}
		if limit > 50 {
			limit = 50
		}
		if deps.KBSearch == nil {
			return mcpJSONResult(map[string]any{"items": []any{}, "note": "kb search unavailable"})
		}
		var allowedIDs []string
		if slug := strings.TrimSpace(args.Space); slug != "" {
			if deps.Store == nil {
				return mcpErrorResult(errors.New("space store unavailable"))
			}
			sp, err := deps.Store.GetSpaceBySlug(ctx, slug)
			if err != nil {
				return mcpErrorResult(err)
			}
			if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
				return mcpErrorResult(err)
			}
			allowedIDs = []string{sp.ID}
		} else {
			spList, err := listAccessibleSpaces(ctx, deps, auth.PermRead)
			if err != nil {
				return mcpErrorResult(err)
			}
			for _, sp := range spList {
				allowedIDs = append(allowedIDs, sp.ID)
			}
		}
		if len(allowedIDs) == 0 {
			return mcpJSONResult(map[string]any{"items": []any{}})
		}
		res, err := deps.KBSearch.Search(ctx, kb.SearchInput{
			AllowedSpaceIDs: allowedIDs,
			Query:           args.Query,
			TopK:            limit,
		})
		if err != nil {
			return mcpErrorResult(err)
		}
		return mcpJSONResult(res)

	case "fdbase_list_tables":
		var args struct {
			Space string `json:"space"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpErrorResult(err)
		}
		if deps.Tables == nil {
			return mcpErrorResult(errors.New("tables service unavailable"))
		}
		spaceID := ""
		if slug := strings.TrimSpace(args.Space); slug != "" {
			var err error
			spaceID, err = resolveSpaceID(ctx, deps, "", slug)
			if err != nil {
				return mcpErrorResult(err)
			}
			if err := checkSpacePermission(ctx, deps, spaceID, auth.PermRead); err != nil {
				return mcpErrorResult(err)
			}
		}
		items, err := deps.Tables.ListTables(ctx, tables.ListTablesFilter{SpaceID: spaceID})
		if err != nil {
			return mcpErrorResult(err)
		}
		if spaceID == "" {
			filtered := make([]tables.Table, 0, len(items))
			for _, tbl := range items {
				if err := checkSpacePermission(ctx, deps, tbl.SpaceID, auth.PermRead); err == nil {
					filtered = append(filtered, tbl)
				}
			}
			items = filtered
		}
		return mcpJSONResult(map[string]any{"items": items})

	case "fdbase_query_table":
		var args struct {
			TableID string         `json:"table_id"`
			Filter  map[string]any `json:"filter"`
			Limit   int            `json:"limit"`
			Cursor  string         `json:"cursor"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpErrorResult(err)
		}
		args.TableID = strings.TrimSpace(args.TableID)
		if args.TableID == "" {
			return mcpErrorResult(errors.New("table_id is required"))
		}
		if deps.Tables == nil {
			return mcpErrorResult(errors.New("tables service unavailable"))
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, args.TableID)
		if err != nil {
			return mcpErrorResult(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermRead); err != nil {
			return mcpErrorResult(err)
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
		canSensitive := canViewSensitiveColumns(ctx, deps)
		res, err := deps.Tables.QueryRecords(ctx, args.TableID, tables.QueryRecordsInput{
			Filters:          filters,
			Limit:            limit,
			Cursor:           strings.TrimSpace(args.Cursor),
			CanViewSensitive: canSensitive,
		})
		if err != nil {
			return mcpErrorResult(err)
		}
		// Defense in depth: guarantee sensitive=true columns are physically absent from JSON.
		stripped := tables.StripSensitive(tws.Fields, res.Items, canSensitive)
		if stripped == nil {
			stripped = []tables.Record{}
		}
		payload := map[string]any{
			"table_id":    tws.Table.ID,
			"table_name":  tws.Table.Name,
			"space_id":    tws.Table.SpaceID,
			"records":     stripped,
			"next_cursor": res.NextCursor,
			"total":       res.Total,
		}
		return mcpJSONResult(payload)

	case "fdbase_propose_table_upsert":
		var args struct {
			TableID string                 `json:"table_id"`
			Summary string                 `json:"summary"`
			Rows    []tables.BatchRowInput `json:"rows"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpErrorResult(err)
		}
		args.TableID = strings.TrimSpace(args.TableID)
		if args.TableID == "" {
			return mcpErrorResult(errors.New("table_id is required"))
		}
		if len(args.Rows) == 0 {
			return mcpErrorResult(errors.New("rows must contain at least one entry"))
		}
		if deps.Tables == nil || deps.Approvals == nil {
			return mcpErrorResult(errors.New("tables and approvals services are required"))
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, args.TableID)
		if err != nil {
			return mcpErrorResult(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermWrite); err != nil {
			return mcpErrorResult(err)
		}
		summaryText := strings.TrimSpace(args.Summary)
		if summaryText == "" {
			summaryText = fmt.Sprintf("MCP staged upsert of %d row(s) into table %s", len(args.Rows), tws.Table.Name)
		}
		prop, err := deps.Tables.ProposeUpsertBatch(ctx, tws.Table.ID, currentTableActor(ctx), args.Rows)
		if err != nil {
			return mcpErrorResult(err)
		}
		proposalID := prop.ProposalID
		if proposalID == "" {
			proposalID = uuid.NewString()
			prop.ProposalID = proposalID
		}
		persistStagedProposal(ctx, deps, tws.Table, prop, args.Rows, summaryText, "mcp", currentUserID(ctx))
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
		created, err := deps.Approvals.Create(ctx, approvals.CreateInput{
			OrgID:          currentOrgID(ctx),
			SpaceID:        tws.Table.SpaceID,
			Kind:           approvals.KindExtractImport,
			ContextSummary: summaryRaw,
			Payload:        payloadRaw,
			RequestedBy:    currentUserID(ctx),
		})
		if err != nil {
			return mcpErrorResult(err)
		}
		return mcpJSONResult(map[string]any{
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
			return mcpErrorResult(err)
		}
		parsed, err := extsdk.ParseURI(strings.TrimSpace(args.URI))
		if err != nil {
			return mcpErrorResult(err)
		}
		if deps.Store == nil {
			return mcpErrorResult(errors.New("space store unavailable"))
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, parsed.Space)
		if err != nil {
			return mcpErrorResult(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return mcpErrorResult(err)
		}
		return mcpJSONResult(map[string]any{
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
			return mcpErrorResult(err)
		}
		args.ApprovalID = strings.TrimSpace(args.ApprovalID)
		if args.ApprovalID == "" {
			return mcpErrorResult(errors.New("approval_id is required"))
		}
		if deps.Approvals == nil {
			return mcpErrorResult(errors.New("approvals service unavailable"))
		}
		req, err := deps.Approvals.Get(ctx, args.ApprovalID)
		if err != nil {
			return mcpErrorResult(err)
		}
		if req.SpaceID != "" {
			if err := checkSpacePermission(ctx, deps, req.SpaceID, auth.PermRead); err != nil {
				return mcpErrorResult(err)
			}
		}
		return mcpJSONResult(req)

	case "fdbase_list_runtimes":
		var args struct {
			Space string `json:"space"`
		}
		if err := decodeMCPArgs(rawArgs, &args); err != nil {
			return mcpErrorResult(err)
		}
		modelPolicy := conversations.SpaceModelPolicyAny
		if slug := strings.TrimSpace(args.Space); slug != "" {
			spID, err := resolveSpaceID(ctx, deps, "", slug)
			if err != nil {
				return mcpErrorResult(err)
			}
			if err := checkSpacePermission(ctx, deps, spID, auth.PermRead); err != nil {
				return mcpErrorResult(err)
			}
			modelPolicy = resolveSpaceModelPolicy(ctx, deps, spID)
		}
		var runtimes []conversations.RuntimeInfo
		if deps.RunnerRegistry != nil {
			runtimes = deps.RunnerRegistry.ListRuntimes(ctx, modelPolicy)
		} else {
			runtimes = []conversations.RuntimeInfo{}
		}
		return mcpJSONResult(map[string]any{
			"model_policy": modelPolicy,
			"items":        runtimes,
		})

	default:
		return mcpErrorResult(fmt.Errorf("unknown tool: %s", name))
	}
}

func decodeMCPArgs(raw json.RawMessage, dst any) error {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	return json.Unmarshal([]byte(trimmed), dst)
}

func mcpJSONResult(v any) mcpToolResult {
	encoded, err := json.Marshal(v)
	if err != nil {
		return mcpErrorResult(err)
	}
	return mcpToolResult{
		Content:           []mcpContentBlock{{Type: "text", Text: string(encoded)}},
		StructuredContent: v,
	}
}

func mcpErrorResult(err error) mcpToolResult {
	msg := "unknown error"
	if err != nil {
		msg = err.Error()
	}
	return mcpToolResult{
		Content: []mcpContentBlock{{Type: "text", Text: msg}},
		IsError: true,
	}
}

func writeMCPRPCError(w http.ResponseWriter, status int, id json.RawMessage, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(mcpRPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error:   &mcpRPCError{Code: code, Message: msg},
	})
}

type mcpResourceItem struct {
	URI         string `json:"uri"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	MimeType    string `json:"mimeType,omitempty"`
}

func listMCPResources(ctx context.Context, deps Dependencies) []mcpResourceItem {
	out := make([]mcpResourceItem, 0, 16)
	spaces, err := listAccessibleSpaces(ctx, deps, auth.PermRead)
	if err != nil {
		return out
	}
	spaceSlugByID := make(map[string]string, len(spaces))
	for _, sp := range spaces {
		spaceSlugByID[sp.ID] = sp.Slug
		out = append(out, mcpResourceItem{
			URI:         fmt.Sprintf("fdb://%s/space", sp.Slug),
			Name:        sp.Name,
			Description: sp.Description,
			MimeType:    "application/json",
		})
	}
	if deps.Tables != nil {
		if tbls, err := deps.Tables.ListTables(ctx, tables.ListTablesFilter{}); err == nil {
			for _, tbl := range tbls {
				spSlug, ok := spaceSlugByID[tbl.SpaceID]
				if !ok {
					continue
				}
				out = append(out, mcpResourceItem{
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

func readMCPResourceContents(ctx context.Context, deps Dependencies, uri string) ([]map[string]any, error) {
	parsed, err := extsdk.ParseURI(uri)
	if err != nil {
		return nil, err
	}
	if deps.Store == nil {
		return nil, errors.New("space store unavailable")
	}
	sp, err := deps.Store.GetSpaceBySlug(ctx, parsed.Space)
	if err != nil {
		return nil, err
	}
	if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
		return nil, err
	}
	payload := map[string]any{
		"uri":      parsed.String(),
		"space_id": sp.ID,
		"space":    sp.Slug,
		"name":     sp.Name,
		"kind":     parsed.Kind,
	}
	if parsed.Kind == "table" && deps.Tables != nil && parsed.ResourceID != "" {
		if tws, tErr := deps.Tables.GetTableBySlug(ctx, sp.ID, parsed.ResourceID); tErr == nil {
			payload["table"] = tws
		}
	}
	encoded, _ := json.Marshal(payload)
	return []map[string]any{
		{
			"uri":      parsed.String(),
			"mimeType": "application/json",
			"text":     string(encoded),
		},
	}, nil
}

type MCPCatalogOutput struct {
	Body struct {
		ServerName      string            `json:"server_name"`
		ServerVersion   string            `json:"server_version"`
		ProtocolVersion string            `json:"protocol_version"`
		Transport       string            `json:"transport"`
		EndpointPath    string            `json:"endpoint_path"`
		EndpointURL     string            `json:"endpoint_url"`
		Capabilities    []string          `json:"capabilities"`
		Tools           []mcpToolDef      `json:"tools"`
		Resources       []mcpResourceItem `json:"resources"`
		ClientConfig    map[string]any    `json:"client_config"`
	}
}

func registerMCPCatalogRoute(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "get-builtin-mcp-catalog",
		Method:      http.MethodGet,
		Path:        "/api/v1/mcp/catalog",
		Summary:     "Describe built-in FDBase MCP Streamable HTTP endpoint, tools, resources, and client configuration snippets",
		Tags:        []string{"DevStudio"},
	}, func(ctx context.Context, _ *struct{}) (*MCPCatalogOutput, error) {
		origin := metaFromContext(ctx).origin
		if origin == "" {
			origin = "http://localhost:8080"
		}
		endpointURL := strings.TrimRight(origin, "/") + "/api/v1/mcp"
		tools := mcpToolDefinitions()
		resources := listMCPResources(ctx, deps)
		out := &MCPCatalogOutput{}
		out.Body.ServerName = "fdbase-mcp"
		out.Body.ServerVersion = config.Version
		out.Body.ProtocolVersion = mcpProtocolVersion
		out.Body.Transport = "streamable_http"
		out.Body.EndpointPath = "/api/v1/mcp"
		out.Body.EndpointURL = endpointURL
		out.Body.Capabilities = []string{"tools", "resources"}
		out.Body.Tools = tools
		out.Body.Resources = resources
		out.Body.ClientConfig = map[string]any{
			"mcpServers": map[string]any{
				"fdbase": map[string]any{
					"transport": "streamable_http",
					"url":       endpointURL,
					"headers": map[string]string{
						"Authorization": "Bearer <YOUR_FDBASE_PAT>",
					},
				},
			},
		}
		return out, nil
	})
}
