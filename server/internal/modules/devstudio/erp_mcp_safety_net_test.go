package devstudio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestMCP_ProbeListToolsCacheCallAndUpdateEdges(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	var (
		initCount       atomic.Int32
		toolsListCount  atomic.Int32
		failToolsList   atomic.Bool
		useSSEResponse  atomic.Bool
		returnToolError atomic.Bool
		returnNoText    atomic.Bool
		lastAuthHeader  atomic.Value
		lastCustomHdr   atomic.Value
		lastSessionSeen atomic.Value
	)

	mcpMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastAuthHeader.Store(r.Header.Get("Authorization"))
		lastCustomHdr.Store(r.Header.Get("X-Tenant-Key"))
		if sid := r.Header.Get("Mcp-Session-Id"); sid != "" {
			lastSessionSeen.Store(sid)
		}

		var req struct {
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}

		writeRPC := func(payload map[string]any) {
			raw, _ := json.Marshal(payload)
			w.Header().Set("Mcp-Session-Id", "sess-mcp-42")
			if useSSEResponse.Load() {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = fmt.Fprintf(w, "event: message\ndata: %s\n\n", raw)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(raw)
		}

		switch req.Method {
		case "initialize":
			initCount.Add(1)
			writeRPC(map[string]any{
				"jsonrpc": "2.0",
				"id":      1,
				"result": map[string]any{
					"protocolVersion": "2024-11-05",
					"serverInfo": map[string]any{
						"name":    "mock-mcp",
						"version": "2.1.0",
					},
				},
			})
		case "tools/list":
			toolsListCount.Add(1)
			if failToolsList.Load() {
				writeRPC(map[string]any{
					"jsonrpc": "2.0",
					"id":      2,
					"error": map[string]any{
						"code":    -32601,
						"message": "tools/list disabled",
					},
				})
				return
			}
			writeRPC(map[string]any{
				"jsonrpc": "2.0",
				"id":      2,
				"result": map[string]any{
					"tools": []map[string]any{
						{
							"name":        "lookup_order",
							"description": "Find order by ID",
							"inputSchema": map[string]any{"type": "object"},
						},
					},
				},
			})
		case "tools/call":
			if returnToolError.Load() {
				writeRPC(map[string]any{
					"jsonrpc": "2.0",
					"id":      2,
					"result": map[string]any{
						"isError": true,
						"content": []map[string]any{{"type": "text", "text": "order not found"}},
					},
				})
				return
			}
			if returnNoText.Load() {
				writeRPC(map[string]any{
					"jsonrpc": "2.0",
					"id":      2,
					"result": map[string]any{
						"status": "ok",
						"count":  3,
					},
				})
				return
			}
			writeRPC(map[string]any{
				"jsonrpc": "2.0",
				"id":      2,
				"result": map[string]any{
					"content": []map[string]any{
						{"type": "text", "text": "Order #100 confirmed"},
					},
				},
			})
		default:
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte("unexpected method"))
		}
	}))
	defer mcpMock.Close()

	// 1. Register HTTP MCP server with Vault-encrypted bearer_token + custom headers
	srv, err := fx.svc.RegisterMCPServer(ctx, RegisterMCPServerInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spaceID,
		Slug:        "orders-mcp",
		Name:        "Orders MCP",
		Transport:   MCPTransportStreamableHTTP,
		EndpointURL: mcpMock.URL,
		AuthConfig: map[string]any{
			"bearer_token": "sec-bearer-1",
			"headers":      map[string]any{"X-Tenant-Key": "tenant-abc"},
		},
		Exposure: MCPExposureDeferred,
	})
	if err != nil {
		t.Fatalf("RegisterMCPServer: %v", err)
	}
	if !srv.HasAuthConfig {
		t.Fatal("expected HasAuthConfig=true")
	}

	// 2. ListMCPServerTools -> cache miss probes live server -> second call hits cache
	useSSEResponse.Store(true)
	tools, err := fx.svc.ListMCPServerTools(ctx, fx.orgID, srv.ID)
	if err != nil {
		t.Fatalf("ListMCPServerTools: %v", err)
	}
	if len(tools) != 1 || tools[0].Name != "lookup_order" {
		t.Fatalf("unexpected tools: %+v", tools)
	}
	if lastAuthHeader.Load() != "Bearer sec-bearer-1" || lastCustomHdr.Load() != "tenant-abc" || lastSessionSeen.Load() != "sess-mcp-42" {
		t.Fatalf("auth/session headers not propagated: auth=%v custom=%v sess=%v", lastAuthHeader.Load(), lastCustomHdr.Load(), lastSessionSeen.Load())
	}
	beforeCalls := toolsListCount.Load()
	cachedTools, err := fx.svc.ListMCPServerTools(ctx, fx.orgID, srv.ID)
	if err != nil || len(cachedTools) != 1 || toolsListCount.Load() != beforeCalls {
		t.Fatalf("expected cache hit without re-probing: tools=%+v calls=%d/%d err=%v", cachedTools, toolsListCount.Load(), beforeCalls, err)
	}

	// 3. CallMCPTool: text response, fallback raw JSON response, and isError response
	useSSEResponse.Store(false)
	callRes, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "lookup_order", map[string]any{"id": "100"})
	if err != nil {
		t.Fatalf("CallMCPTool: %v", err)
	}
	if callRes.IsError || callRes.Content != "Order #100 confirmed" {
		t.Fatalf("unexpected CallMCPTool result: %+v", callRes)
	}

	returnNoText.Store(true)
	rawRes, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "lookup_order", nil)
	if err != nil {
		t.Fatalf("CallMCPTool(no text): %v", err)
	}
	if !strings.Contains(rawRes.Content, `"count":3`) {
		t.Fatalf("expected raw JSON fallback content, got %q", rawRes.Content)
	}
	returnNoText.Store(false)

	returnToolError.Store(true)
	errRes, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "lookup_order", nil)
	if err != nil {
		t.Fatalf("CallMCPTool(isError): %v", err)
	}
	if !errRes.IsError || errRes.Content != "order not found" {
		t.Fatalf("expected isError result, got %+v", errRes)
	}
	returnToolError.Store(false)

	// 4. ProbeMCPServer when tools/list fails still returns OK=true with warning
	failToolsList.Store(true)
	warnProbe, err := fx.svc.ProbeMCPServer(ctx, fx.orgID, srv.ID)
	if err != nil {
		t.Fatalf("ProbeMCPServer(tools/list fail): %v", err)
	}
	if !warnProbe.OK || !strings.Contains(warnProbe.Message, "tools/list warning") {
		t.Fatalf("expected OK=true warning probe, got %+v", warnProbe)
	}
	failToolsList.Store(false)

	// 5. UpdateMCPServer patches auth_token while preserving existing custom headers, invalidates cache
	newToken := "sec-token-2"
	newExposure := MCPExposureEager
	updated, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{
		AuthToken: &newToken,
		Exposure:  &newExposure,
	})
	if err != nil {
		t.Fatalf("UpdateMCPServer(token): %v", err)
	}
	if updated.Exposure != MCPExposureEager || !updated.HasAuthConfig {
		t.Fatalf("unexpected UpdateMCPServer result: %+v", updated)
	}

	// Clearing auth config via empty AuthConfig + empty AuthToken
	emptyTok := ""
	cleared, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{
		AuthConfig: map[string]any{},
		AuthToken:  &emptyTok,
	})
	if err != nil {
		t.Fatalf("UpdateMCPServer(clear auth): %v", err)
	}
	if cleared.HasAuthConfig {
		t.Fatal("expected HasAuthConfig=false after clearing auth")
	}

	// Disabled server rejects CallMCPTool
	disabled := false
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{Enabled: &disabled}); err != nil {
		t.Fatalf("UpdateMCPServer(disable): %v", err)
	}
	if _, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "lookup_order", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("disabled MCP CallMCPTool expected ErrInvalidInput, got %v", err)
	}

	// Validation error paths on UpdateMCPServer & CallMCPTool & ListMCPServerTools
	emptyName := "  "
	badTransport := "grpc"
	badURL := "ftp://invalid"
	badExposure := "always"
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{Name: &emptyName}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty name expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{Transport: &badTransport}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad transport expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{EndpointURL: &badURL}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad url expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{Exposure: &badExposure}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad exposure expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty toolName expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.ListMCPServerTools(ctx, fx.orgID, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty serverID expected ErrInvalidInput, got %v", err)
	}

	// 6. Stdio MCP server: ProbeMCPServer succeeds gracefully, CallMCPTool rejects stdio
	stdioSrv, err := fx.svc.RegisterMCPServer(ctx, RegisterMCPServerInput{
		OrgID:       fx.orgID,
		Slug:        "local-stdio-mcp",
		Transport:   MCPTransportStdio,
		EndpointURL: "npx -y @modelcontextprotocol/server-memory",
	})
	if err != nil {
		t.Fatalf("RegisterMCPServer(stdio): %v", err)
	}
	stdioProbe, err := fx.svc.ProbeMCPServer(ctx, fx.orgID, stdioSrv.ID)
	if err != nil || !stdioProbe.OK || stdioProbe.Transport != MCPTransportStdio {
		t.Fatalf("unexpected stdio probe: %+v err=%v", stdioProbe, err)
	}
	if _, err := fx.svc.CallMCPTool(ctx, fx.orgID, stdioSrv.ID, "ping", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("CallMCPTool on stdio expected ErrInvalidInput, got %v", err)
	}

	// 7. Unreachable MCP server -> ListMCPServerTools returns error & negative-caches
	deadSrv, err := fx.svc.RegisterMCPServer(ctx, RegisterMCPServerInput{
		OrgID:       fx.orgID,
		Slug:        "dead-mcp",
		Transport:   MCPTransportStreamableHTTP,
		EndpointURL: "http://127.0.0.1:1/mcp",
	})
	if err != nil {
		t.Fatalf("RegisterMCPServer(dead): %v", err)
	}
	if _, err := fx.svc.ListMCPServerTools(ctx, fx.orgID, deadSrv.ID); err == nil {
		t.Fatal("expected error for unreachable MCP server")
	}

	// extractJSONFromMCPReply unit cases
	if extractJSONFromMCPReply("application/json", nil) != nil {
		t.Fatal("empty reply must return nil")
	}
	sse := []byte("event: message\ndata: {\"result\":{\"ok\":true}}\n\n")
	if got := string(extractJSONFromMCPReply("text/event-stream", sse)); got != `{"result":{"ok":true}}` {
		t.Fatalf("SSE extract mismatch: %q", got)
	}
}
