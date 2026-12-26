package bridge

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

type computeNodeWireGolden struct {
	ProtocolVersion    string         `json:"protocol_version"`
	JSONRPCVersion     string         `json:"jsonrpc_version"`
	Methods            map[string]string `json:"methods"`
	TerminalCloseCodes map[string]int `json:"terminal_close_codes"`
	ErrorCodes         map[string]int `json:"error_codes"`
	Frames             struct {
		RegisterCapabilitiesRequest json.RawMessage   `json:"register_capabilities_request"`
		RegisterCapabilitiesAck     json.RawMessage   `json:"register_capabilities_ack"`
		RunDispatchRequest          json.RawMessage   `json:"run_dispatch_request"`
		RunDispatchAck              json.RawMessage   `json:"run_dispatch_ack"`
		RunCancelRequest            json.RawMessage   `json:"run_cancel_request"`
		RunCancelAck                json.RawMessage   `json:"run_cancel_ack"`
		RunEvents                   []json.RawMessage `json:"run_events"`
		PermissionRequest           json.RawMessage   `json:"permission_request"`
		PermissionResponse          json.RawMessage   `json:"permission_response"`
		LocalLLMProxyRequest        json.RawMessage   `json:"local_llm_proxy_request"`
		LocalLLMProxyResponse       json.RawMessage   `json:"local_llm_proxy_response"`
		LocalASRTranscribeRequest   json.RawMessage   `json:"local_asr_transcribe_request"`
		LocalASRTranscribeResponse  json.RawMessage   `json:"local_asr_transcribe_response"`
		RPCErrorResponse            json.RawMessage   `json:"rpc_error_response"`
	} `json:"frames"`
}

func loadComputeNodeWireGolden(t *testing.T) computeNodeWireGolden {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "compute_node_wire_golden.json"))
	if err != nil {
		t.Fatalf("read golden fixture: %v", err)
	}
	var g computeNodeWireGolden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatalf("unmarshal golden fixture: %v", err)
	}
	return g
}

func TestGoRustWireParity_ConstantsAndGoldenFrames(t *testing.T) {
	g := loadComputeNodeWireGolden(t)

	// 1. Verify exact protocol & method name parity with Rust edge-core.
	if g.JSONRPCVersion != JSONRPCVersion {
		t.Fatalf("jsonrpc version mismatch: golden=%q go=%q", g.JSONRPCVersion, JSONRPCVersion)
	}
	methodPairs := map[string]string{
		"node_register_capabilities": MethodNodeRegisterCapabilities,
		"run_dispatch":               MethodRunDispatch,
		"run_event":                  MethodRunEvent,
		"run_cancel":                 MethodRunCancel,
		"run_permission_request":     MethodRunPermissionRequest,
		"local_llm_proxy":            MethodLocalLLMProxy,
		"local_asr_transcribe":       MethodLocalASRTranscribe,
	}
	for key, goVal := range methodPairs {
		if g.Methods[key] != goVal {
			t.Fatalf("method %s mismatch: golden=%q go=%q", key, g.Methods[key], goVal)
		}
	}

	// 2. Verify terminal close codes parity (4401 / 4403 / 4495).
	if int(StatusCodeAuthRevoked) != g.TerminalCloseCodes["auth_revoked"] ||
		int(StatusCodeUserDisabled) != g.TerminalCloseCodes["user_disabled"] ||
		int(StatusCodeTLSPinMismatch) != g.TerminalCloseCodes["tls_pin_mismatch"] {
		t.Fatalf("terminal close code mismatch: go=(%d,%d,%d) golden=%v",
			StatusCodeAuthRevoked, StatusCodeUserDisabled, StatusCodeTLSPinMismatch, g.TerminalCloseCodes)
	}

	// 3. Verify standard JSON-RPC error code parity.
	if rpcCodeParseError != g.ErrorCodes["parse_error"] ||
		rpcCodeInvalidRequest != g.ErrorCodes["invalid_request"] ||
		rpcCodeMethodNotFound != g.ErrorCodes["method_not_found"] ||
		rpcCodeInvalidParams != g.ErrorCodes["invalid_params"] {
		t.Fatalf("standard JSON-RPC error code mismatch")
	}

	// 4. Decode and verify every golden frame into Go wire types.
	var capFrame NodeRPCFrame
	if err := json.Unmarshal(g.Frames.RegisterCapabilitiesRequest, &capFrame); err != nil {
		t.Fatalf("unmarshal register_capabilities frame: %v", err)
	}
	var capPayload NodeCapabilitiesPayload
	if err := json.Unmarshal(capFrame.Params, &capPayload); err != nil {
		t.Fatalf("unmarshal NodeCapabilitiesPayload: %v", err)
	}
	if capPayload.Slug != "mac-studio-01" ||
		capPayload.MaxSlots != 4 ||
		capPayload.ActiveSlots != 1 ||
		capPayload.AllowedRootsCount != 2 ||
		!capPayload.LocalCapabilities["localCliAgents"] ||
		!capPayload.LocalCapabilities["localModelBridge"] ||
		len(capPayload.InstalledAgents) != 1 ||
		capPayload.InstalledAgents[0].ID != "pi" ||
		len(capPayload.LocalModels) != 1 ||
		capPayload.LocalModels[0].Engine != "ollama" ||
		capPayload.Capabilities["local_cli_agents"] != true ||
		!NodeSupportsLocalASR(capPayload.Capabilities) {
		t.Fatalf("unexpected NodeCapabilitiesPayload parsed from golden: %+v", capPayload)
	}

	// local_llm.proxy request & response parity
	var proxyReqFrame NodeRPCFrame
	if err := json.Unmarshal(g.Frames.LocalLLMProxyRequest, &proxyReqFrame); err != nil {
		t.Fatalf("unmarshal local_llm.proxy request: %v", err)
	}
	var proxyReq LocalLLMProxyRequest
	if err := json.Unmarshal(proxyReqFrame.Params, &proxyReq); err != nil {
		t.Fatalf("unmarshal LocalLLMProxyRequest: %v", err)
	}
	if proxyReq.Engine != "ollama" || proxyReq.Method != "POST" || proxyReq.Path != "/api/chat" || proxyReq.TimeoutMs != 15000 {
		t.Fatalf("unexpected LocalLLMProxyRequest: %+v", proxyReq)
	}

	var proxyRespFrame NodeRPCFrame
	if err := json.Unmarshal(g.Frames.LocalLLMProxyResponse, &proxyRespFrame); err != nil {
		t.Fatalf("unmarshal local_llm.proxy response: %v", err)
	}
	var proxyResp LocalLLMProxyResponse
	if err := json.Unmarshal(proxyRespFrame.Result, &proxyResp); err != nil {
		t.Fatalf("unmarshal LocalLLMProxyResponse: %v", err)
	}
	if proxyResp.Status != 200 || proxyResp.ContentType != "application/json" || !strings.Contains(string(proxyResp.Body), "hello!") {
		t.Fatalf("unexpected LocalLLMProxyResponse: %+v", proxyResp)
	}

	// local_asr.transcribe request & response parity (PIPL-compliant: zero extract_voiceprint)
	var asrReqFrame NodeRPCFrame
	if err := json.Unmarshal(g.Frames.LocalASRTranscribeRequest, &asrReqFrame); err != nil {
		t.Fatalf("unmarshal local_asr.transcribe request: %v", err)
	}
	if asrReqFrame.Method != MethodLocalASRTranscribe {
		t.Fatalf("unexpected local_asr.transcribe method: %q", asrReqFrame.Method)
	}
	var asrReq LocalASRTranscribeRequest
	if err := json.Unmarshal(asrReqFrame.Params, &asrReq); err != nil {
		t.Fatalf("unmarshal LocalASRTranscribeRequest: %v", err)
	}
	if _, err := ValidateLocalASRTranscribeRequest(asrReq); err != nil {
		t.Fatalf("golden LocalASRTranscribeRequest failed validation: %v", err)
	}
	if asrReq.Engine != "ext-local-asr" || asrReq.Action != "transcribe" || asrReq.ChannelLayout != "dual_track_lr" || asrReq.TimeoutMs != 120000 {
		t.Fatalf("unexpected LocalASRTranscribeRequest: %+v", asrReq)
	}

	var asrRespFrame NodeRPCFrame
	if err := json.Unmarshal(g.Frames.LocalASRTranscribeResponse, &asrRespFrame); err != nil {
		t.Fatalf("unmarshal local_asr.transcribe response: %v", err)
	}
	var asrResp LocalASRTranscribeResponse
	if err := json.Unmarshal(asrRespFrame.Result, &asrResp); err != nil {
		t.Fatalf("unmarshal LocalASRTranscribeResponse: %v", err)
	}
	if asrResp.Status != 200 || asrResp.ContentType != "application/json" || !strings.Contains(string(asrResp.Body), "FDBase") {
		t.Fatalf("unexpected LocalASRTranscribeResponse: %+v", asrResp)
	}

	// Error frame parity
	var errFrame NodeRPCFrame
	if err := json.Unmarshal(g.Frames.RPCErrorResponse, &errFrame); err != nil {
		t.Fatalf("unmarshal rpc error frame: %v", err)
	}
	if errFrame.Error == nil || errFrame.Error.Code != g.ErrorCodes["tool_group_disabled"] {
		t.Fatalf("unexpected rpc error frame: %+v", errFrame)
	}
}

func TestGoRustWireParity_LiveComputeNodeWSHubReplay(t *testing.T) {
	g := loadComputeNodeWireGolden(t)

	capCh := make(chan drivers.OnlineComputeNode, 1)
	hub := NewComputeNodeWSHub(
		WithOnNodeCapabilities(func(_ context.Context, node drivers.OnlineComputeNode) {
			capCh <- node
		}),
	)
	srv := startTestComputeNodeServer(t, hub, nil)
	conn := dialComputeNodeWS(t, srv, "mac-studio-01", "tok")

	// Send invalid jsonrpc version frame -> MUST return -32600 (parity with Rust parse_bounded).
	writeNodeJSON(t, conn, map[string]any{
		"jsonrpc": "1.0",
		"id":      "bad-ver",
		"method":  MethodNodeRegisterCapabilities,
		"params":  map[string]any{},
	})
	badVerResp := readNodeFrame(t, conn)
	if badVerResp.Error == nil || badVerResp.Error.Code != rpcCodeInvalidRequest {
		t.Fatalf("expected -32600 for invalid jsonrpc version, got %+v", badVerResp)
	}

	// Send malformed JSON -> MUST return -32700 parse error.
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := conn.Write(ctx, websocket.MessageText, []byte("{broken json")); err != nil {
		t.Fatalf("write malformed json: %v", err)
	}
	parseErrResp := readNodeFrame(t, conn)
	if parseErrResp.Error == nil || parseErrResp.Error.Code != rpcCodeParseError {
		t.Fatalf("expected -32700 parse error, got %+v", parseErrResp)
	}

	// Replay golden register_capabilities_request verbatim.
	if err := conn.Write(ctx, websocket.MessageText, g.Frames.RegisterCapabilitiesRequest); err != nil {
		t.Fatalf("write golden register_capabilities: %v", err)
	}
	capAck := readNodeFrame(t, conn)
	if capAck.Error != nil {
		t.Fatalf("unexpected cap ack error: %+v", capAck.Error)
	}
	select {
	case snap := <-capCh:
		if snap.Slug != "mac-studio-01" || snap.Capabilities["local_cli_agents"] != true || len(snap.InstalledAgents) != 1 {
			t.Fatalf("unexpected live capability snapshot: %+v", snap)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for capability callback")
	}

	// Drive live DispatchRun and feed golden permission_request + golden run_events verbatim!
	var (
		mu     sync.Mutex
		events []drivers.RunEvent
	)
	doneCh := make(chan struct{})
	var res drivers.RunResult
	var runErr error
	go func() {
		defer close(doneCh)
		res, runErr = hub.DispatchRun(
			context.Background(),
			drivers.RemoteDispatchRequest{
				NodeSlug: "mac-studio-01",
				RunID:    "run-parity-01",
				Engine:   "pi",
				Args:     []string{"--verbose"},
				WorkDir:  "/workspace",
				Prompt:   "Summarize architecture",
				Env:      map[string]string{"FDBASE_TRACE_ID": "trace-42"},
				Timeout:  30 * time.Second,
			},
			func(ev drivers.RunEvent) {
				mu.Lock()
				events = append(events, ev)
				mu.Unlock()
			},
			func(_ context.Context, req drivers.HITLPermissionRequest) (drivers.HITLPermissionDecision, error) {
				if req.RunID != "run-parity-01" || req.ToolName != "write_file" || req.SpaceID != "space-1" {
					return drivers.HITLPermissionDecision{Approved: false, Note: "mismatch"}, nil
				}
				return drivers.HITLPermissionDecision{
					ApprovalID: "appr-42",
					Approved:   true,
					Note:       "approved by maintainer",
				}, nil
			},
		)
	}()

	dispFrame := readNodeFrame(t, conn)
	if dispFrame.Method != MethodRunDispatch {
		t.Fatalf("expected run.dispatch, got %+v", dispFrame)
	}
	// Ack with golden shape (echoing server's dynamic ID).
	writeNodeJSON(t, conn, map[string]any{
		"jsonrpc": "2.0",
		"id":      dispFrame.ID,
		"result":  map[string]any{"run_id": "run-parity-01", "engine": "pi", "status": "dispatched"},
	})

	// Send golden permission_request verbatim & verify exact response schema.
	if err := conn.Write(ctx, websocket.MessageText, g.Frames.PermissionRequest); err != nil {
		t.Fatalf("write golden permission_request: %v", err)
	}
	permResp := readNodeFrame(t, conn)
	var permOut struct {
		ApprovalID string `json:"approval_id"`
		Approved   bool   `json:"approved"`
		Note       string `json:"note"`
	}
	if err := json.Unmarshal(permResp.Result, &permOut); err != nil {
		t.Fatalf("unmarshal permission response: %v", err)
	}
	if !permOut.Approved || permOut.ApprovalID != "appr-42" || permOut.Note != "approved by maintainer" {
		t.Fatalf("unexpected permission response: %+v", permOut)
	}

	// Replay golden run_events[0..5] (text_delta, thinking_delta, tool_start, tool_end, done).
	for i := 0; i < 5; i++ {
		if err := conn.Write(ctx, websocket.MessageText, g.Frames.RunEvents[i]); err != nil {
			t.Fatalf("write golden run_event[%d]: %v", i, err)
		}
	}

	<-doneCh
	if runErr != nil {
		t.Fatalf("DispatchRun failed: %v", runErr)
	}
	if res.ContentMD != "Hello world" {
		t.Fatalf("expected final content_md 'Hello world', got %q", res.ContentMD)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(events) != 4 {
		t.Fatalf("expected 4 streamed non-terminal events, got %d: %+v", len(events), events)
	}
	if events[0].Type != drivers.RunEventTextDelta || events[0].Delta != "Hello " ||
		events[1].Type != drivers.RunEventThinkingDelta || events[1].Delta != "analyzing" ||
		events[2].Type != drivers.RunEventToolStart || events[2].ToolCallID != "tc-1" || events[2].ToolName != "read_file" ||
		events[3].Type != drivers.RunEventToolEnd || events[3].ToolCallID != "tc-1" || events[3].ToolName != "read_file" {
		t.Fatalf("unexpected streamed events: %+v", events)
	}
}

func TestWSRPCIDFastPaths_EdgeCases(t *testing.T) {
	cases := []struct {
		raw  string
		want string
		has  bool
	}{
		{`"srv-1-abcd1234"`, "s:srv-1-abcd1234", true},
		{`  "escaped\"id\n1"  `, "s:escaped\"id\n1", true},
		{`"` + strings.Repeat("x", 80) + `"`, "s:" + strings.Repeat("x", 80), true},
		{`0`, "n:0", true},
		{`-42`, "n:-42", true},
		{`9223372036854775807`, "n:9223372036854775807", true},
		{`1.5`, "r:1.5", true},
		{`true`, "r:true", true},
		{`null`, "r:null", false},
		{`   `, "r:", false},
		{``, "r:", false},
	}
	for _, tc := range cases {
		raw := json.RawMessage(tc.raw)
		if got := hasRPCID(raw); got != tc.has {
			t.Errorf("hasRPCID(%q) = %v, want %v", tc.raw, got, tc.has)
		}
		if got := canonicalWSRPCID(raw); got != tc.want {
			t.Errorf("canonicalWSRPCID(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}
