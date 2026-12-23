package compose

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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
