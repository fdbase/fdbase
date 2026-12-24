package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestBridge100x_ComputeNodeFastPathAndFallbackCoverage(t *testing.T) {
	hub := NewComputeNodeWSHub(WithComputeNodeMaxRunContentBytes(10))
	sess := newWSRPCSession(nil, 2, ErrComputeNodeNotConnected, ErrComputeNodeQueueFull)

	var emitted []drivers.RunEvent
	rs := &nodeRunSession{
		runID:           "run-fast",
		maxContentBytes: 10,
		doneCh:          make(chan struct{}),
		emit:            func(ev drivers.RunEvent) { emitted = append(emitted, ev) },
	}
	nc := &computeNodeConn{
		slug:    "node-1",
		sess:    sess,
		runs:    map[string]*nodeRunSession{"run-fast": rs},
		permSem: make(chan struct{}, 2),
	}

	// Fast-path: all kinds (text_delta, thinking_delta, tool_start/update/end, status, empty delta skip, truncation).
	events := []string{
		`{"run_id":"run-fast","seq":1,"kind":"text_delta","payload":{"delta":""}}`,
		`{"run_id":"run-fast","seq":2,"kind":"text_delta","payload":{"delta":"hello "}}`,
		`{"run_id":"run-fast","seq":3,"kind":"agent_message_chunk","payload":{"text":"world-truncated"}}`,
		`{"run_id":"run-fast","seq":4,"kind":"thinking_delta","payload":{"content_md":"think1"}}`,
		`{"run_id":"run-fast","seq":5,"kind":"agent_thought_chunk","payload":{"message":"think2"}}`,
		`{"run_id":"run-fast","seq":6,"kind":"tool_start","payload":{"tool_call_id":"tc1","tool_name":"read","extra":[1,2],"nested":{"a":"b"},"flag":true}}`,
		`{"run_id":"run-fast","seq":7,"kind":"tool_call","payload":{"toolCallId":"tc2","toolName":"write"}}`,
		`{"run_id":"run-fast","seq":8,"kind":"tool_update","payload":{"tool_call_id":"tc1","name":"read_upd"}}`,
		`{"run_id":"run-fast","seq":9,"kind":"tool_call_update","payload":{"tool_call_id":"tc2","title":"write_upd"}}`,
		`{"run_id":"run-fast","seq":10,"kind":"tool_end","payload":{"tool_call_id":"tc1","tool_name":"read"}}`,
		`{"run_id":"run-fast","seq":11,"kind":"tool_result","payload":{"tool_call_id":"tc2","tool_name":"write"}}`,
		`{"run_id":"run-fast","seq":12,"kind":"CUSTOM_STATUS","payload":{"message":"working","conversation_id":"c1"},"unknown_top":123}`,
		`{"run_id":"   ","seq":13,"kind":"text_delta","payload":{"delta":"ignored"}}`,
		// Fallback path: escaped strings, plain string payload, non-object payload, malformed JSON.
		`{"run_id":"run-fast","seq":-1,"kind":"text_delta","payload":{"delta":"esc\"quote"}}`,
		`{"run_id":"run-fast","seq":14,"kind":"status","payload":"plain-string-payload"}`,
		`{"run_id":"run-fast","seq":15,"kind":"status","payload":[1,2,3]}`,
		`{"run_id":"run-fast","seq":1.5,"kind":"status","payload":{"message":"float-seq"}}`,
		`{bad-json`,
	}
	for _, raw := range events {
		hub.handleRunEvent(nc, json.RawMessage(raw))
	}
	if len(emitted) < 12 {
		t.Fatalf("expected >=12 emitted events, got %d", len(emitted))
	}
	if rs.content.Len() > 10 {
		t.Fatalf("expected content truncated to <=10 bytes, got %d (%q)", rs.content.Len(), rs.content.String())
	}

	// Fast-path completed & error + fallback completed & error + idempotent finish & ContentMD truncation.
	hub.handleRunEvent(nc, json.RawMessage(`{"run_id":"run-fast","seq":20,"kind":"completed","payload":{"content_md":"0123456789ABCDEF"}}`))
	if len(rs.result.ContentMD) != 10 {
		t.Fatalf("expected ContentMD truncated to 10, got %q", rs.result.ContentMD)
	}
	// Second finish is a no-op.
	rs.finish(drivers.RunResult{ContentMD: "overwrite"}, errors.New("late"))
	if rs.err != nil {
		t.Fatalf("second finish must be no-op, got err=%v", rs.err)
	}

	// Error kind fast-path with empty error falls back to default message; unbounded maxContentBytes writes full delta.
	rsErr := &nodeRunSession{runID: "run-err", maxContentBytes: 0, doneCh: make(chan struct{})}
	nc.runs["run-err"] = rsErr
	hub.handleRunEvent(nc, json.RawMessage(`{"run_id":"run-err","seq":1,"kind":"text_delta","payload":{"delta":"abc"}}`))
	hub.handleRunEvent(nc, json.RawMessage(`{"run_id":"run-err","seq":2,"kind":"failed","payload":{}}`))
	if rsErr.err == nil || !strings.Contains(rsErr.err.Error(), "remote compute node run failed") {
		t.Fatalf("expected default failure error, got %v", rsErr.err)
	}
	// Fallback error with escaped message.
	rsErr2 := &nodeRunSession{runID: "run-err2", maxContentBytes: 100, doneCh: make(chan struct{})}
	nc.runs["run-err2"] = rsErr2
	hub.handleRunEvent(nc, json.RawMessage(`{"run_id":"run-err2","seq":1,"kind":"error","payload":{"error":"boom\nline2"}}`))
	if rsErr2.err == nil || !strings.Contains(rsErr2.err.Error(), "boom") {
		t.Fatalf("expected fallback error, got %v", rsErr2.err)
	}

	// External run events (both nil observer and registered observer, fast & fallback).
	hub.handleRunEvent(nc, json.RawMessage(`{"run_id":"ext-1","seq":1,"kind":"text_delta","payload":{"delta":"drop"}}`))
	var extEvents []ExternalRunEvent
	hub.SetOnExternalRunEvent(func(ev ExternalRunEvent) { extEvents = append(extEvents, ev) })
	hub.handleRunEvent(nc, json.RawMessage(`{"run_id":"ext-2","conversation_id":"conv-a","seq":2,"kind":"tool_start","payload":{"tool_call_id":"tc9","tool_name":"ls"}}`))
	hub.handleRunEvent(nc, json.RawMessage(`{"run_id":"ext-3","seq":3,"kind":"text_delta","payload":{"delta":"esc\nline","conversation_id":"conv-b"}}`))
	if len(extEvents) != 2 || extEvents[0].ConversationID != "conv-a" || extEvents[1].ConversationID != "conv-b" {
		t.Fatalf("unexpected external run events: %+v", extEvents)
	}

	// failAllRuns finishes remaining active runs.
	rsActive := &nodeRunSession{runID: "run-live", doneCh: make(chan struct{})}
	nc.runs["run-live"] = rsActive
	nc.failAllRuns("disconnect")
	if !errors.Is(rsActive.err, ErrComputeNodeNotConnected) {
		t.Fatalf("expected ErrComputeNodeNotConnected from failAllRuns, got %v", rsActive.err)
	}

	// Direct parser edge cases.
	for _, bad := range []string{
		``, `[]`, `{"a"`, `{"a":`, `{"a":"unterminated`, `{"run_id":123}`, `{"conversation_id":1}`,
		`{"seq":"x"}`, `{"seq":-}`, `{"seq":99999999999999999999999}`, `{"kind":1}`, `{"payload":}`,
		`{"run_id":"a"} junk`, `{"run_id":"a" "b":"c"}`, `{"a":{"unterminated":1}`, `{"a":"esc\"ok"`,
	} {
		_, _ = parseRunEventEnvelopeFast([]byte(bad))
		_, _ = parseRunEventPayloadFast([]byte(bad))
	}
	if _, ok := parseRunEventEnvelopeFast([]byte(`{}`)); !ok {
		t.Fatal("empty object should parse cleanly")
	}
	if _, ok := parseRunEventPayloadFast([]byte(`{}`)); !ok {
		t.Fatal("empty payload object should parse cleanly")
	}
	if firstNonEmptyBridge("", "  ") != "" {
		t.Fatal("expected empty from firstNonEmptyBridge")
	}

	// parseASCIIInt64 edge cases.
	if _, ok := parseASCIIInt64(nil); ok {
		t.Fatal("empty should fail")
	}
	if _, ok := parseASCIIInt64([]byte("-")); ok {
		t.Fatal("bare minus should fail")
	}
	if n, ok := parseASCIIInt64([]byte("-9223372036854775808")); !ok || n != -1<<63 {
		t.Fatalf("min int64 failed: n=%d ok=%v", n, ok)
	}
	if _, ok := parseASCIIInt64([]byte("9223372036854775808")); ok {
		t.Fatal("int64 overflow should fail")
	}
	if _, ok := parseASCIIInt64([]byte("12x")); ok {
		t.Fatal("non-digit should fail")
	}
}

func TestBridge100x_WSRPCAndHubErrorBranches(t *testing.T) {
	// wsRPCSession enqueue & callRPC edge branches (queue full, ctx canceled, closed, unmarshalable params).
	sess := newWSRPCSession(nil, 1, ErrComputeNodeNotConnected, ErrComputeNodeQueueFull)
	if err := sess.enqueue(context.Background(), wsRPCFrame{JSONRPC: JSONRPCVersion}); err != nil {
		t.Fatalf("first enqueue: %v", err)
	}
	if err := sess.enqueue(context.Background(), wsRPCFrame{JSONRPC: JSONRPCVersion}); !errors.Is(err, ErrComputeNodeQueueFull) {
		t.Fatalf("expected ErrComputeNodeQueueFull, got %v", err)
	}
	// callRPC with unmarshalable params.
	if _, _, err := sess.callRPC(context.Background(), "m", make(chan int), nil); err == nil {
		t.Fatal("expected marshal error")
	}
	// callRPC when queue full fails cleanly and cleans up pending.
	if _, _, err := sess.callRPC(context.Background(), "m", map[string]string{"a": "b"}, nil); !errors.Is(err, ErrComputeNodeQueueFull) {
		t.Fatalf("expected ErrComputeNodeQueueFull from callRPC, got %v", err)
	}
	// Drain queue, test ctx timeout with custom timeoutErr and plain ctx cancel.
	<-sess.sendCh
	tctx, tcancel := context.WithTimeout(context.Background(), 5*time.Millisecond)
	defer tcancel()
	customTimeout := errors.New("custom rpc timeout")
	if _, _, err := sess.callRPC(tctx, "m", nil, customTimeout); !errors.Is(err, customTimeout) {
		t.Fatalf("expected customTimeout, got %v", err)
	}
	<-sess.sendCh
	cctx, ccancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(5 * time.Millisecond)
		ccancel()
	}()
	if _, _, err := sess.callRPC(cctx, "m", nil, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	// ComputeNodeWSHub closed & stale & empty slug error paths.
	hub := NewComputeNodeWSHub(WithComputeNodeStaleTimeout(50 * time.Millisecond))
	if _, err := hub.getLiveConn("  "); !errors.Is(err, ErrEmptySlug) {
		t.Fatalf("expected ErrEmptySlug, got %v", err)
	}
	if err := hub.CancelRun(context.Background(), "missing", "r1", "why"); !errors.Is(err, ErrComputeNodeNotConnected) {
		t.Fatalf("expected ErrComputeNodeNotConnected, got %v", err)
	}
	if _, err := hub.ProxyLocalLLM(context.Background(), "missing", LocalLLMProxyRequest{}); !errors.Is(err, ErrComputeNodeNotConnected) {
		t.Fatalf("expected ErrComputeNodeNotConnected, got %v", err)
	}
	// Closed hub rejects AcceptNodeWithOwner and getLiveConn.
	_ = hub.Close()
	rec := httptest.NewRecorder()
	if err := hub.AcceptNodeWithOwner(rec, httptest.NewRequest(http.MethodGet, "/", nil), "n1", nil); !errors.Is(err, ErrHubClosed) || rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected ErrHubClosed/503, got err=%v code=%d", err, rec.Code)
	}
	if _, err := hub.getLiveConn("n1"); !errors.Is(err, ErrHubClosed) {
		t.Fatalf("expected ErrHubClosed from getLiveConn, got %v", err)
	}

	// Non-WS request fails websocket.Accept cleanly.
	hub2 := NewComputeNodeWSHub()
	defer hub2.Close()
	rec2 := httptest.NewRecorder()
	if err := hub2.AcceptNodeWithOwner(rec2, httptest.NewRequest(http.MethodGet, "/", nil), "n2", nil); err == nil {
		t.Fatal("expected websocket.Accept error on non-upgrade request")
	}

	// Live WS connection replacement, duplicate run_id, RPC error, immediate ack (non-dispatched), and ProxyLocalLLM decode error.
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = hub2.AcceptNodeWithOwner(w, r, "node-live", nil)
	}))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	c1, _, err := websocket.Dial(context.Background(), wsURL, nil)
	if err != nil {
		t.Fatalf("dial c1: %v", err)
	}
	defer c1.CloseNow()
	// Wait until node-live is registered, then dial replacement c2 to exercise prev != nil close path.
	deadline := time.Now().Add(2 * time.Second)
	for !hub2.IsNodeOnline("node-live") && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	c2, _, err := websocket.Dial(context.Background(), wsURL, nil)
	if err != nil {
		t.Fatalf("dial c2: %v", err)
	}
	defer c2.CloseNow()

	// Respond to RPCs on c2: immediate non-dispatched ack for run.dispatch, invalid JSON result for local_llm.proxy, RPC error for run.cancel.
	go func() {
		for {
			_, data, err := c2.Read(context.Background())
			if err != nil {
				return
			}
			var f wsRPCFrame
			if json.Unmarshal(data, &f) != nil {
				continue
			}
			switch f.Method {
			case MethodRunDispatch:
				resp, _ := json.Marshal(wsRPCFrame{JSONRPC: JSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"status":"completed","text":"instant-ok"}`)})
				_ = c2.Write(context.Background(), websocket.MessageText, resp)
			case MethodLocalLLMProxy:
				resp, _ := json.Marshal(wsRPCFrame{JSONRPC: JSONRPCVersion, ID: f.ID, Result: json.RawMessage(`"not-an-object"`)})
				_ = c2.Write(context.Background(), websocket.MessageText, resp)
			case MethodRunCancel:
				resp, _ := json.Marshal(wsRPCFrame{JSONRPC: JSONRPCVersion, ID: f.ID, Error: &wsRPCError{Code: -32000, Message: "cancel denied"}})
				_ = c2.Write(context.Background(), websocket.MessageText, resp)
			}
		}
	}()
	time.Sleep(30 * time.Millisecond)

	res, err := hub2.DispatchRun(context.Background(), drivers.RemoteDispatchRequest{
		NodeSlug:       "node-live",
		Engine:         "pi",
		ConversationID: "conv-1",
		SpaceID:        "space-1",
		Prompt:         "hi",
		Env:            map[string]string{"FOO": "bar"},
		Timeout:        time.Second,
	}, nil, nil)
	if err != nil || res.ContentMD != "instant-ok" {
		t.Fatalf("DispatchRun immediate ack: res=%+v err=%v", res, err)
	}
	if _, err := hub2.ProxyLocalLLM(context.Background(), "node-live", LocalLLMProxyRequest{Engine: "ollama", Method: "GET", Path: "/api/tags"}); err == nil {
		t.Fatal("expected ProxyLocalLLM decode error")
	}
	if err := hub2.CancelRun(context.Background(), "node-live", "r1", "stop"); err == nil || !strings.Contains(err.Error(), "cancel denied") {
		t.Fatalf("expected NodeRPCError from CancelRun, got %v", err)
	}

	// AdapterRegistry & CardDegrade & CardDialects edge cases.
	tmpDir := t.TempDir()
	plugDir := filepath.Join(tmpDir, "plug-demo")
	if err := os.MkdirAll(plugDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(plugDir, "fdbase-extension.json"), []byte(`{
		"schema_version":"1.0",
		"id":"fdbase.demo-alias",
		"slug":"lark",
		"version":"1.0.0",
		"name":"Lark Demo",
		"contributes":{"channels":[{"driver":"lark","supports_cards":true,"supports_buttons":true,"supports_streaming":false,"max_text_bytes":4096}]}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FDBASE_PLUGINS_DIR", tmpDir)
	reg := newAdapterRegistry()
	reg.ensureManifestDefaults()

	// ReverseWSHub closed / empty / non-upgrade branches.
	rhub := NewReverseWSHub(WithStaleTimeout(50 * time.Millisecond))
	if _, err := rhub.SendOutbound(context.Background(), "", ChannelOutboundParams{}); !errors.Is(err, ErrEmptySlug) {
		t.Fatalf("expected ErrEmptySlug, got %v", err)
	}
	if _, err := rhub.CheckHealth(context.Background(), "missing"); err == nil {
		t.Fatal("expected missing plugin error")
	}
	if _, err := rhub.CallRPC(context.Background(), "missing", "m", nil); err == nil {
		t.Fatal("expected missing plugin CallRPC error")
	}
	_ = rhub.Close()
	recR := httptest.NewRecorder()
	if err := rhub.AcceptPlugin(recR, httptest.NewRequest(http.MethodGet, "/", nil), "p1", nil); !errors.Is(err, ErrHubClosed) {
		t.Fatalf("expected ErrHubClosed on ReverseWSHub.AcceptPlugin, got %v", err)
	}
	if _, err := rhub.getLiveConn("p1"); !errors.Is(err, ErrHubClosed) {
		t.Fatalf("expected ErrHubClosed on ReverseWSHub.getLiveConn, got %v", err)
	}

	// Extra coverage: runEventPayload methods, ResolveCardCapabilityFromTags, ReverseWSHub stale/missing, card_degrade & dialects.
	p1 := &runEventPayload{Text: "from-text"}
	if p1.text(nil) != "from-text" {
		t.Fatal("expected Text fallback")
	}
	p2 := &runEventPayload{ContentMD: "from-md"}
	if p2.text(nil) != "from-md" {
		t.Fatal("expected ContentMD fallback")
	}
	p3 := &runEventPayload{Message: "from-msg"}
	if p3.text(nil) != "from-msg" {
		t.Fatal("expected Message fallback")
	}
	p4 := &runEventPayload{ToolCallIDCamel: "tc-camel", Title: "title-tool"}
	if p4.toolCallID() != "tc-camel" || p4.toolName() != "title-tool" {
		t.Fatalf("unexpected tool getters: %q %q", p4.toolCallID(), p4.toolName())
	}
	// Fallback handleRunEvent for text_delta with empty delta, truncation, and tool_start/update/end/thinking via escaped JSON.
	hub3 := NewComputeNodeWSHub()
	sess3 := newWSRPCSession(nil, 2, ErrComputeNodeNotConnected, ErrComputeNodeQueueFull)
	var fbEvents []drivers.RunEvent
	rs3 := &nodeRunSession{runID: "fb-1", maxContentBytes: 5, doneCh: make(chan struct{}), emit: func(e drivers.RunEvent) { fbEvents = append(fbEvents, e) }}
	nc3 := &computeNodeConn{slug: "n3", sess: sess3, runs: map[string]*nodeRunSession{"fb-1": rs3}, permSem: make(chan struct{}, 1)}
	for _, raw := range []string{
		`{"run_id":"fb-1","seq":1,"kind":"text_delta","payload":{"delta":"hi\nthere"}}`,
		`{"run_id":"fb-1","seq":2,"kind":"text_delta","payload":{"delta":"\u0000"}}`,
		`{"run_id":"fb-1","seq":3,"kind":"thinking_delta","payload":{"delta":"t\nh"}}`,
		`{"run_id":"fb-1","seq":4,"kind":"tool_start","payload":{"tool_call_id":"a\nb","tool_name":"x\ny"}}`,
		`{"run_id":"fb-1","seq":5,"kind":"tool_update","payload":{"tool_call_id":"a\nb","tool_name":"x\ny"}}`,
		`{"run_id":"fb-1","seq":6,"kind":"tool_end","payload":{"tool_call_id":"a\nb","tool_name":"x\ny"}}`,
		`{"run_id":"fb-1","seq":7,"kind":"done","payload":{"text":"fin\nal"}}`,
	} {
		hub3.handleRunEvent(nc3, json.RawMessage(raw))
	}
	if len(fbEvents) < 5 {
		t.Fatalf("expected >=5 fallback events, got %d", len(fbEvents))
	}
	// Fallback text_delta with empty delta skipped & unbounded maxContentBytes.
	rs4 := &nodeRunSession{runID: "fb-2", maxContentBytes: 0, doneCh: make(chan struct{})}
	nc3.runs["fb-2"] = rs4
	hub3.handleRunEvent(nc3, json.RawMessage(`{"run_id":"fb-2","seq":1,"kind":"text_delta","payload":{"delta":""}}`))
	hub3.handleRunEvent(nc3, json.RawMessage(`{"run_id":"fb-2","seq":2,"kind":"text_delta","payload":{"delta":"a\nb"}}`))
	hub3.handleRunEvent(nc3, json.RawMessage(`{"run_id":"fb-2","seq":3,"kind":"failed","payload":{"message":"err\nmsg"}}`))
	// Stale compute node getLiveConn.
	hubStale := NewComputeNodeWSHub(WithComputeNodeStaleTimeout(10 * time.Millisecond))
	staleSess := newWSRPCSession(nil, 2, ErrComputeNodeNotConnected, ErrComputeNodeQueueFull)
	staleSess.lastSeenNS.Store(time.Now().Add(-time.Second).UnixNano())
	hubStale.conns["stale-node"] = &computeNodeConn{slug: "stale-node", sess: staleSess, runs: map[string]*nodeRunSession{}}
	if _, err := hubStale.getLiveConn("stale-node"); !errors.Is(err, ErrComputeNodeStale) {
		t.Fatalf("expected ErrComputeNodeStale, got %v", err)
	}
	// ReverseWSHub stale + empty + non-upgrade + unknown slug.
	rhub2 := NewReverseWSHub(WithStaleTimeout(10 * time.Millisecond))
	defer rhub2.Close()
	if _, err := rhub2.getLiveConn("  "); !errors.Is(err, ErrEmptySlug) {
		t.Fatalf("expected ErrEmptySlug on ReverseWSHub.getLiveConn, got %v", err)
	}
	rStaleSess := newWSRPCSession(nil, 2, ErrPluginNotConnected, ErrOutboundQueueFull)
	rStaleSess.lastSeenNS.Store(time.Now().Add(-time.Second).UnixNano())
	rhub2.conns["stale-plug"] = &pluginConn{slug: "stale-plug", sess: rStaleSess}
	if _, err := rhub2.getLiveConn("stale-plug"); !errors.Is(err, ErrPluginStale) {
		t.Fatalf("expected ErrPluginStale, got %v", err)
	}
	delete(rhub2.conns, "stale-plug")
	recNonWS := httptest.NewRecorder()
	if err := rhub2.AcceptPlugin(recNonWS, httptest.NewRequest(http.MethodGet, "/", nil), "p-bad", nil); err == nil {
		t.Fatal("expected websocket.Accept error on ReverseWSHub")
	}
	// ResolveCardCapabilityFromTags branches.
	_ = ResolveCardCapabilityFromTags(nil)
	_ = ResolveCardCapabilityFromTags([]string{"plaintext"})
	_ = ResolveCardCapabilityFromTags([]string{"unknown_tag_only"})
	_ = ResolveCardCapabilityFromTags([]string{"inline_buttons", "update"})
	_ = ResolveCardCapabilityFromTags([]string{"native_card", "feishu"})
}
