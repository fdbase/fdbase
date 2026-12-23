package bridge

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func BenchmarkCanonicalWSRPCID_String(b *testing.B) {
	raw := json.RawMessage(`"srv-42-abcd1234"`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = canonicalWSRPCID(raw)
	}
}

func BenchmarkCanonicalWSRPCID_Int(b *testing.B) {
	raw := json.RawMessage(`123456`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = canonicalWSRPCID(raw)
	}
}

func BenchmarkHasRPCID(b *testing.B) {
	raw := json.RawMessage(`"srv-42-abcd1234"`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = hasRPCID(raw)
	}
}

func BenchmarkComputeNodeHub_HandleRunEvent_TextDelta(b *testing.B) {
	hub := NewComputeNodeWSHub()
	sess := newWSRPCSession(nil, defaultComputeNodeQueueSize, ErrComputeNodeNotConnected, ErrComputeNodeQueueFull)
	rs := &nodeRunSession{
		runID:           "run-bench-1",
		maxContentBytes: DefaultComputeNodeMaxRunContentBytes,
		doneCh:          make(chan struct{}),
		emit:            func(drivers.RunEvent) {},
	}
	nc := &computeNodeConn{
		slug:    "bench-node",
		sess:    sess,
		runs:    map[string]*nodeRunSession{"run-bench-1": rs},
		permSem: make(chan struct{}, DefaultComputeNodeMaxConcurrentPerms),
	}
	params := json.RawMessage(`{"run_id":"run-bench-1","seq":1,"kind":"text_delta","payload":{"delta":"hello world chunk","text":"hello world chunk"}}`)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rs.mu.Lock()
		if rs.content.Len() > 1<<20 {
			rs.content.Reset()
		}
		rs.mu.Unlock()
		hub.handleRunEvent(nc, params)
	}
}

func BenchmarkComputeNodeHub_HandleRunEvent_ToolStart(b *testing.B) {
	hub := NewComputeNodeWSHub()
	sess := newWSRPCSession(nil, defaultComputeNodeQueueSize, ErrComputeNodeNotConnected, ErrComputeNodeQueueFull)
	rs := &nodeRunSession{
		runID:           "run-bench-2",
		maxContentBytes: DefaultComputeNodeMaxRunContentBytes,
		doneCh:          make(chan struct{}),
		emit:            func(drivers.RunEvent) {},
	}
	nc := &computeNodeConn{
		slug:    "bench-node",
		sess:    sess,
		runs:    map[string]*nodeRunSession{"run-bench-2": rs},
		permSem: make(chan struct{}, DefaultComputeNodeMaxConcurrentPerms),
	}
	params := json.RawMessage(`{"run_id":"run-bench-2","seq":2,"kind":"tool_start","payload":{"tool_call_id":"tc-99","tool_name":"read_file","input":{"path":"README.md"}}}`)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hub.handleRunEvent(nc, params)
	}
}

func BenchmarkComputeNodeHub_HandleRegisterCapabilities(b *testing.B) {
	hub := NewComputeNodeWSHub()
	sess := newWSRPCSession(nil, defaultComputeNodeQueueSize, ErrComputeNodeNotConnected, ErrComputeNodeQueueFull)
	nc := &computeNodeConn{
		slug:    "bench-node",
		sess:    sess,
		runs:    make(map[string]*nodeRunSession),
		permSem: make(chan struct{}, DefaultComputeNodeMaxConcurrentPerms),
	}
	frame := wsRPCFrame{
		JSONRPC: JSONRPCVersion,
		Method:  MethodNodeRegisterCapabilities,
		Params: json.RawMessage(`{
			"slug":"bench-node",
			"name":"Bench Node",
			"kind":"desktop_local",
			"protocol_version":"1.0",
			"max_slots":4,
			"active_slots":0,
			"local_capabilities":{"localFiles":true,"browserAutomation":false,"localCliAgents":true,"localModelBridge":true},
			"capabilities":{"local_files":true,"local_cli_agents":true,"local_llm":true,"tags":["local_files","local_llm","local_cli_agents"]},
			"installed_agents":[{"id":"pi","display_name":"Pi","binary":"pi","available":true,"version":"1.0.0","protocol":"pi-rpc","auth_ready":true,"capabilities":["streaming"]}],
			"local_models":[{"engine":"ollama","base_url":"http://127.0.0.1:11434","probe_url":"http://127.0.0.1:11434/api/tags","protocol":"ollama","status":"online","latency_ms":3,"models":["qwen2.5:7b"]}],
			"allowed_roots_count":2
		}`),
	}
	ctx := context.Background()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hub.handleInboundFrame(ctx, nc, frame)
	}
}
