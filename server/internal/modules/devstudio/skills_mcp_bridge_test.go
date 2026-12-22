package devstudio

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCallMCPJSONRPC_InitializeListAndCall(t *testing.T) {
	var seenAuth string
	var seenSession string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		var req struct {
			ID     any            `json:"id"`
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Fatalf("decode mcp request: %v", err)
		}

		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			w.Header().Set("Mcp-Session-Id", "sess-123")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": "2024-11-05",
					"serverInfo":      map[string]any{"name": "mock-mcp", "version": "1.0.0"},
				},
			})
		case "tools/call":
			seenSession = r.Header.Get("Mcp-Session-Id")
			name, _ := req.Params["name"].(string)
			args, _ := req.Params["arguments"].(map[string]any)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"content": []map[string]any{
						{"type": "text", "text": "executed:" + name + ":" + args["query"].(string)},
					},
				},
			})
		default:
			t.Fatalf("unexpected method %q", req.Method)
		}
	}))
	defer srv.Close()

	client := &http.Client{Timeout: 5 * time.Second}
	headers := map[string]string{"Authorization": "Bearer secret-tok"}

	_, sessionID, err := callMCPJSONRPC(context.Background(), client, srv.URL, headers, "", map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  map[string]any{},
	})
	if err != nil {
		t.Fatalf("initialize failed: %v", err)
	}
	if sessionID != "sess-123" {
		t.Fatalf("expected session id sess-123, got %q", sessionID)
	}
	if seenAuth != "Bearer secret-tok" {
		t.Fatalf("expected auth header propagated, got %q", seenAuth)
	}

	res, _, err := callMCPJSONRPC(context.Background(), client, srv.URL, headers, sessionID, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "lookup_invoice",
			"arguments": map[string]any{"query": "INV-42"},
		},
	})
	if err != nil {
		t.Fatalf("tools/call failed: %v", err)
	}
	if seenSession != "sess-123" {
		t.Fatalf("expected Mcp-Session-Id propagated, got %q", seenSession)
	}
	blocks, ok := res["content"].([]any)
	if !ok || len(blocks) != 1 {
		t.Fatalf("unexpected content blocks: %#v", res)
	}
	first := blocks[0].(map[string]any)
	if first["text"] != "executed:lookup_invoice:INV-42" {
		t.Fatalf("unexpected tool output: %v", first["text"])
	}
}

func TestMCPToolsCacheInvalidation(t *testing.T) {
	const id = "test-server-cache-1"
	mcpToolsCache.Store(id, mcpToolsCacheEntry{
		tools:     []MCPToolSummary{{Name: "ping", Description: "health check"}},
		expiresAt: time.Now().Add(time.Minute),
	})
	if _, ok := mcpToolsCache.Load(id); !ok {
		t.Fatalf("expected cache entry present")
	}
	invalidateMCPToolsCache(id)
	if _, ok := mcpToolsCache.Load(id); ok {
		t.Fatalf("expected cache entry invalidated")
	}
}
