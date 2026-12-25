package compose

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestMCP_SingletonServerAndDynamicToolSync(t *testing.T) {
	tr := extruntime.NewToolRegistry()
	svc := NewMCPService(MCPService{
		ToolRegistry: tr,
	})
	defer svc.Close()

	// 1. Initialize once and verify ListChanged capability is advertised.
	initReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"unit"}}}`))
	initReq.Header.Set("Content-Type", "application/json")
	initRec := httptest.NewRecorder()
	svc.ServeHTTP(initRec, initReq)
	if initRec.Code != http.StatusOK {
		t.Fatalf("initialize status=%d body=%s", initRec.Code, initRec.Body.String())
	}
	if !strings.Contains(initRec.Body.String(), `"listChanged":true`) {
		t.Fatalf("expected tools.listChanged=true in capabilities, got %s", initRec.Body.String())
	}
	sid := initRec.Header().Get(MCPSessionHeader)

	// 2. Dynamically register a Cordis plugin tool -> immediately visible in tools/list and callable via tools/call.
	id, err := tr.Register("demo-plugin", extsdk.ToolSpec{
		Name:        "demo_echo",
		Description: "Echo test tool",
		RiskLevel:   extsdk.RiskL0,
		ReadOnly:    true,
		InputSchema: map[string]any{"type": "object", "properties": map[string]any{"msg": map[string]any{"type": "string"}}},
	}, func(_ context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		var in struct {
			Msg string `json:"msg"`
		}
		_ = json.Unmarshal(req.Arguments, &in)
		return &extsdk.ToolResult{Content: "echo:" + in.Msg}, nil
	})
	if err != nil {
		t.Fatalf("register dynamic tool: %v", err)
	}

	listReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`))
	listReq.Header.Set(MCPSessionHeader, sid)
	listRec := httptest.NewRecorder()
	svc.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK || !strings.Contains(listRec.Body.String(), `"demo_echo"`) {
		t.Fatalf("expected demo_echo in tools/list, got %d: %s", listRec.Code, listRec.Body.String())
	}

	callReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"demo_echo","arguments":{"msg":"hello"}}}`))
	callReq.Header.Set(MCPSessionHeader, sid)
	callRec := httptest.NewRecorder()
	svc.ServeHTTP(callRec, callReq)
	if callRec.Code != http.StatusOK || !strings.Contains(callRec.Body.String(), `"echo:hello"`) {
		t.Fatalf("expected echo:hello from tools/call, got %d: %s", callRec.Code, callRec.Body.String())
	}

	// 3. Unregister dynamic tool -> immediately disappears from tools/list.
	tr.Unregister(id)
	listReq2 := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":4,"method":"tools/list"}`))
	listReq2.Header.Set(MCPSessionHeader, sid)
	listRec2 := httptest.NewRecorder()
	svc.ServeHTTP(listRec2, listReq2)
	if listRec2.Code != http.StatusOK || strings.Contains(listRec2.Body.String(), `"demo_echo"`) {
		t.Fatalf("expected demo_echo removed from tools/list, got %d: %s", listRec2.Code, listRec2.Body.String())
	}
}

func BenchmarkMCP_SteadyState(b *testing.B) {
	tr := extruntime.NewToolRegistry()
	svc := NewMCPService(MCPService{
		ToolRegistry: tr,
	})
	defer svc.Close()

	// Initialize one steady-state session.
	initReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"bench"}}}`))
	initReq.Header.Set("Content-Type", "application/json")
	initReq.Header.Set("Accept", "application/json, text/event-stream")
	initRec := httptest.NewRecorder()
	svc.ServeHTTP(initRec, initReq)
	if initRec.Code != http.StatusOK {
		b.Fatalf("initialize failed: %d %s", initRec.Code, initRec.Body.String())
	}
	sid := initRec.Header().Get(MCPSessionHeader)

	payload := `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"fdbase_list_spaces","arguments":{}}}`

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set(MCPSessionHeader, sid)
		rec := httptest.NewRecorder()
		svc.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			b.Fatalf("unexpected status %d: %s", rec.Code, rec.Body.String())
		}
	}
}

func TestMCP_RawJSONStructuredContent(t *testing.T) {
	tr := extruntime.NewToolRegistry()
	svc := NewMCPService(MCPService{ToolRegistry: tr})
	defer svc.Close()

	_, err := tr.RegisterBatch("test", []extruntime.ToolRegistration{
		{
			Spec: extsdk.ToolSpec{Name: "raw_obj_tool", Description: "returns valid JSON object"},
			Handler: func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				raw := []byte(`{"items":[{"id":"1","amount":123.45}],"total":1}`)
				return &extsdk.ToolResult{Content: string(raw), Data: raw}, nil
			},
		},
		{
			Spec: extsdk.ToolSpec{Name: "raw_null_tool", Description: "returns JSON null"},
			Handler: func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return &extsdk.ToolResult{Content: "empty", Data: []byte("null")}, nil
			},
		},
		{
			Spec: extsdk.ToolSpec{Name: "raw_invalid_tool", Description: "returns invalid JSON data"},
			Handler: func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
				return &extsdk.ToolResult{Content: "plain text", Data: []byte("{not-json")}, nil
			},
		},
	})
	if err != nil {
		t.Fatalf("RegisterBatch: %v", err)
	}

	// 1. Valid JSON passes through as json.RawMessage StructuredContent and marshals cleanly over HTTP.
	callObj := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"raw_obj_tool","arguments":{}}}`))
	callObj.Header.Set("Content-Type", "application/json")
	recObj := httptest.NewRecorder()
	svc.ServeHTTP(recObj, callObj)
	if recObj.Code != http.StatusOK {
		t.Fatalf("raw_obj_tool status=%d body=%s", recObj.Code, recObj.Body.String())
	}
	var rpcResp struct {
		Result struct {
			StructuredContent map[string]any `json:"structuredContent"`
		} `json:"result"`
	}
	if err := json.Unmarshal(recObj.Body.Bytes(), &rpcResp); err != nil {
		t.Fatalf("unmarshal response: %v body=%s", err, recObj.Body.String())
	}
	if rpcResp.Result.StructuredContent["total"] != float64(1) {
		t.Fatalf("expected structuredContent.total=1, got %+v", rpcResp.Result.StructuredContent)
	}

	// 2. JSON null omits structuredContent while preserving text content.
	resNull := svc.dispatchRegisteredTool(context.Background(), "raw_null_tool", nil)
	if resNull.StructuredContent != nil {
		t.Fatalf("expected nil StructuredContent for JSON null, got %#v", resNull.StructuredContent)
	}

	// 3. Invalid JSON falls back cleanly to plain text Content without StructuredContent.
	resInvalid := svc.dispatchRegisteredTool(context.Background(), "raw_invalid_tool", nil)
	if resInvalid.StructuredContent != nil {
		t.Fatalf("expected nil StructuredContent for invalid JSON, got %#v", resInvalid.StructuredContent)
	}
}

func BenchmarkMCP_DispatchStructuredJSON(b *testing.B) {
	tr := extruntime.NewToolRegistry()
	svc := NewMCPService(MCPService{ToolRegistry: tr})
	defer svc.Close()

	items := make([]map[string]any, 100)
	for i := range items {
		items[i] = map[string]any{
			"id":         "ord-" + strings.Repeat("0", 4),
			"region":     "EU",
			"unit_price": 125.5,
			"qty":        10,
			"total":      1129.5,
		}
	}
	payloadBytes, _ := json.Marshal(map[string]any{"items": items, "total": len(items)})
	payloadStr := string(payloadBytes)

	_, err := tr.Register("bench", extsdk.ToolSpec{Name: "bench_json_tool"}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: payloadStr, Data: payloadBytes}, nil
	})
	if err != nil {
		b.Fatal(err)
	}

	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res := svc.dispatchRegisteredTool(ctx, "bench_json_tool", nil)
		if _, err := json.Marshal(res); err != nil {
			b.Fatal(err)
		}
	}
}
