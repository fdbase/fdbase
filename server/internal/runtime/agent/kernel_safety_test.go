package agent

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	acp "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

type stubNodeBridge struct {
	mu           sync.Mutex
	onlineNodes  map[string]OnlineComputeNode
	dispatchErr  error
	dispatchFn   func(ctx context.Context, req RemoteDispatchRequest, emit func(RunEvent), approve HITLApprovalFunc) (RunResult, error)
	cancelCalls  []string
	dispatchReqs []RemoteDispatchRequest
}

func (b *stubNodeBridge) IsNodeOnline(slug string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.onlineNodes[slug]
	return ok
}

func (b *stubNodeBridge) ListOnlineNodes() []OnlineComputeNode {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]OnlineComputeNode, 0, len(b.onlineNodes))
	for _, n := range b.onlineNodes {
		out = append(out, n)
	}
	return out
}

func (b *stubNodeBridge) DispatchRun(ctx context.Context, req RemoteDispatchRequest, emit func(RunEvent), approve HITLApprovalFunc) (RunResult, error) {
	b.mu.Lock()
	b.dispatchReqs = append(b.dispatchReqs, req)
	fn := b.dispatchFn
	err := b.dispatchErr
	b.mu.Unlock()
	if fn != nil {
		return fn(ctx, req, emit, approve)
	}
	if err != nil {
		return RunResult{}, err
	}
	if emit != nil {
		emit(RunEvent{Type: RunEventTextDelta, Delta: "remote-hi"})
	}
	return RunResult{ContentMD: "remote-done"}, nil
}

func (b *stubNodeBridge) CancelRun(_ context.Context, nodeSlug, runID, _ string) error {
	b.mu.Lock()
	b.cancelCalls = append(b.cancelCalls, nodeSlug+":"+runID)
	b.mu.Unlock()
	return nil
}

type stubAgentRunner struct {
	engine string
	caps   RunnerCapabilities
	probe  ProbeResult
	runFn  func(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error)
}

func (r *stubAgentRunner) Engine() string                   { return r.engine }
func (r *stubAgentRunner) Capabilities() RunnerCapabilities { return r.caps }
func (r *stubAgentRunner) Probe(_ context.Context) ProbeResult {
	p := r.probe
	p.Caps = r.caps
	return p
}
func (r *stubAgentRunner) Run(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
	if r.runFn != nil {
		return r.runFn(ctx, req, emit)
	}
	return RunResult{ContentMD: "stub-ok"}, nil
}

func TestRemoteNodeRunner_RunnerRegistry_ACP_AndHelpers(t *testing.T) {
	ctx := context.Background()

	// 1. RemoteNodeRunner full matrix
	var nilRemote *RemoteNodeRunner
	if nilRemote.Engine() != "" || nilRemote.nodeSlug() != "" || nilRemote.Capabilities().Locality != LocalityRemoteNode || nilRemote.Probe(ctx).Available {
		t.Fatalf("unexpected nil RemoteNodeRunner behavior")
	}
	if _, err := nilRemote.Run(ctx, RunRequest{}, nil); !errors.Is(err, ErrRunnerUnavailable) {
		t.Fatalf("expected ErrRunnerUnavailable for nil RemoteNodeRunner.Run, got %v", err)
	}

	bridge := &stubNodeBridge{
		onlineNodes: map[string]OnlineComputeNode{
			"gpu-box": {
				Slug: "gpu-box",
				InstalledAgents: []RemoteInstalledAgent{
					{ID: "opencode", DisplayName: "OpenCode", Available: true, AuthReady: true},
				},
				LocalModels: []RemoteLocalModel{
					{Engine: "ollama", Status: "online", Models: []string{"llama3"}},
				},
			},
		},
	}

	rr := NewRemoteNodeRunner(RemoteNodeRunnerConfig{
		Bridge:            bridge,
		NodeSlug:          "gpu-box",
		Engine:            "", // defaults to acp:opencode
		DefaultArgs:       []string{"--fast"},
		DefaultWorkDir:    "/tmp",
		SupportsLocalOnly: false,
	})
	if rr.Engine() != "acp:opencode" || rr.nodeSlug() != "gpu-box" || !rr.Probe(ctx).Available {
		t.Fatalf("unexpected RemoteNodeRunner defaults/probe: engine=%s probe=%+v", rr.Engine(), rr.Probe(ctx))
	}
	if rrNoSlug := NewRemoteNodeRunner(RemoteNodeRunnerConfig{Bridge: bridge}); rrNoSlug.Probe(ctx).Available {
		t.Fatalf("expected Probe Available=false for empty nodeSlug")
	}
	if rrOff := NewRemoteNodeRunner(RemoteNodeRunnerConfig{Bridge: bridge, NodeSlug: "offline-box"}); rrOff.Probe(ctx).Available {
		t.Fatalf("expected Probe Available=false for offline node")
	}

	// local_only blocked when SupportsLocalOnly=false
	if _, err := rr.Run(WithSpaceModelPolicy(ctx, SpaceModelPolicyLocalOnly), RunRequest{
		Conversation: Conversation{ID: "c1"},
		UserMessage:  Message{ContentMD: "hi"},
	}, nil); !errors.Is(err, ErrLocalOnlyViolation) {
		t.Fatalf("expected ErrLocalOnlyViolation, got %v", err)
	}
	// Offline node returns ErrRunnerUnavailable
	if _, err := rr.Run(ctx, RunRequest{ComputeNodeSlug: "missing-node"}, nil); !errors.Is(err, ErrRunnerUnavailable) {
		t.Fatalf("expected ErrRunnerUnavailable for offline node, got %v", err)
	}
	// Missing node slug returns ErrInvalid
	rrEmpty := NewRemoteNodeRunner(RemoteNodeRunnerConfig{Bridge: bridge, SupportsLocalOnly: true})
	if _, err := rrEmpty.Run(ctx, RunRequest{}, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty node slug, got %v", err)
	}
	// Successful dispatch strips acp: prefix
	res, err := rr.Run(ctx, RunRequest{
		Conversation: Conversation{ID: "c1"},
		SpaceID:      "sp1",
		Run:          AgentRun{ID: "run-1", Engine: "acp:opencode"},
		UserMessage:  Message{ContentMD: "hello remote"},
	}, nil)
	if err != nil || res.ContentMD != "remote-done" {
		t.Fatalf("RemoteNodeRunner.Run failed: %+v err=%v", res, err)
	}
	if stripEnginePrefix("cli:codex") != "codex" || stripEnginePrefix("pi") != "pi" {
		t.Fatalf("stripEnginePrefix mismatch")
	}

	// Context cancel during dispatch triggers CancelRun
	bridge.dispatchFn = func(dctx context.Context, _ RemoteDispatchRequest, _ func(RunEvent), _ HITLApprovalFunc) (RunResult, error) {
		<-dctx.Done()
		return RunResult{}, dctx.Err()
	}
	cctx, ccancel := context.WithCancel(ctx)
	go func() {
		time.Sleep(15 * time.Millisecond)
		ccancel()
	}()
	if _, err := rr.Run(cctx, RunRequest{Run: AgentRun{ID: "run-cancel"}}, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	bridge.mu.Lock()
	cancels := len(bridge.cancelCalls)
	bridge.mu.Unlock()
	if cancels != 1 {
		t.Fatalf("expected 1 CancelRun call on context cancel, got %d", cancels)
	}
	bridge.dispatchFn = nil

	// 2. RunnerRegistry options, Register/Get/Unregister/SetNodeBridge/Resolve/Run/ListRuntimes
	reg := NewRunnerRegistry(
		WithDefaultEngine("pi"),
		WithSpacePolicyResolver(func(_ context.Context, spaceID string) (string, error) {
			if spaceID == "local-sp" {
				return SpaceModelPolicyLocalOnly, nil
			}
			return SpaceModelPolicyAny, nil
		}),
		WithRemoteApproval(func(_ context.Context, _ drivers.HITLPermissionRequest) (drivers.HITLPermissionDecision, error) {
			return drivers.HITLPermissionDecision{Approved: true}, nil
		}),
		WithLocalDiscovery(func(_ context.Context) []ProbeResult { return nil }),
	)
	reg.SetNodeBridge(bridge)

	if err := reg.Register(nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid registering nil runner")
	}
	stubPi := &stubAgentRunner{
		engine: "pi",
		caps:   RunnerCapabilities{Engine: "pi", SupportsLocalOnly: true, Locality: LocalityServerProcess},
		probe:  ProbeResult{Available: true},
	}
	if err := reg.Register(stubPi); err != nil {
		t.Fatalf("Register stubPi: %v", err)
	}
	if got, ok := reg.Get("pi"); !ok || got.Engine() != "pi" {
		t.Fatalf("Get(pi) failed")
	}
	if SpaceModelPolicyFromContext(WithSpaceModelPolicy(ctx, SpaceModelPolicyLocalOnly)) != SpaceModelPolicyLocalOnly {
		t.Fatalf("WithSpaceModelPolicy / SpaceModelPolicyFromContext mismatch")
	}
	if HITLApprovalFromContext(WithHITLApproval(ctx, func(_ context.Context, _ drivers.HITLPermissionRequest) (drivers.HITLPermissionDecision, error) {
		return drivers.HITLPermissionDecision{Approved: true}, nil
	})) == nil {
		t.Fatalf("WithHITLApproval failed")
	}
	if runRes, err := reg.Run(ctx, RunRequest{SpaceID: "local-sp", Run: AgentRun{Engine: "pi"}}, nil); err != nil || runRes.ContentMD != "stub-ok" {
		t.Fatalf("RunnerRegistry.Run failed: %+v err=%v", runRes, err)
	}
	runtimes := reg.ListRuntimes(ctx, "local-sp")
	if len(runtimes) < 2 {
		t.Fatalf("expected >=2 runtimes (pi + remote gpu-box), got %d", len(runtimes))
	}
	// Resolve remote node with local_only space (gpu-box has LocalModels so remoteNodeSupportsLocalOnly=true!)
	if resolved, err := reg.Resolve(ctx, RunRequest{SpaceID: "local-sp", ComputeNodeSlug: "gpu-box", Run: AgentRun{Engine: "acp:opencode"}}); err != nil || resolved == nil {
		t.Fatalf("expected remote node with local models to resolve for local_only space, err=%v", err)
	}
	reg.Unregister("pi")
	if _, ok := reg.Get("pi"); ok {
		t.Fatalf("expected pi unregistered")
	}

	// 3. ACP unsupported client stubs + toACPMCPServers + formatStderrSuffix + compaction & runner_gateway helpers
	sess := &acpSession{}
	if _, err := sess.ReadTextFile(ctx, acp.ReadTextFileRequest{}); err == nil {
		t.Fatalf("expected ReadTextFile error")
	}
	if _, err := sess.WriteTextFile(ctx, acp.WriteTextFileRequest{}); err == nil {
		t.Fatalf("expected WriteTextFile error")
	}
	if _, err := sess.CreateTerminal(ctx, acp.CreateTerminalRequest{}); err == nil {
		t.Fatalf("expected CreateTerminal error")
	}
	if _, err := sess.KillTerminal(ctx, acp.KillTerminalRequest{}); err == nil {
		t.Fatalf("expected KillTerminal error")
	}
	if _, err := sess.TerminalOutput(ctx, acp.TerminalOutputRequest{}); err == nil {
		t.Fatalf("expected TerminalOutput error")
	}
	if _, err := sess.ReleaseTerminal(ctx, acp.ReleaseTerminalRequest{}); err == nil {
		t.Fatalf("expected ReleaseTerminal error")
	}
	if _, err := sess.WaitForTerminalExit(ctx, acp.WaitForTerminalExitRequest{}); err == nil {
		t.Fatalf("expected WaitForTerminalExit error")
	}
	if _, err := sess.CreateElicitation(ctx, acp.CreateElicitationRequest{}); err == nil {
		t.Fatalf("expected CreateElicitation error")
	}
	if err := sess.CompleteElicitation(ctx, acp.CompleteElicitationNotification{}); err != nil {
		t.Fatalf("expected nil CompleteElicitation")
	}

	mcpSrvs := toACPMCPServers([]ACPMCPServerConfig{
		{Name: "s-http", Type: "http", URL: "https://mcp.example.com", Headers: map[string]string{"X-B": "2", "X-A": "1"}},
		{Name: "s-sse", Type: "sse", URL: "https://sse.example.com"},
		{Name: "s-stdio", Type: "stdio", Command: "npx", Args: []string{"-y", "srv"}},
	})
	if len(mcpSrvs) != 3 || mcpSrvs[0].Http == nil || mcpSrvs[1].Sse == nil || mcpSrvs[2].Stdio == nil {
		t.Fatalf("toACPMCPServers mismatch: %+v", mcpSrvs)
	}
	if formatStderrSuffix("") != "" || !strings.Contains(formatStderrSuffix(strings.Repeat("x", 400)), "...") {
		t.Fatalf("formatStderrSuffix mismatch")
	}
	if firstNonEmptyString("", "  ", "ok") != "ok" || extractACPContentBlockText(acp.ContentBlock{}) != "" {
		t.Fatalf("acp helper mismatch")
	}

	// Compaction persona header + pi_runner + runner_gateway helpers
	hdr := BuildCompactPersonaSkillsHeader(&AgentPolicy{
		ProfileName: "Reviewer",
		ProfileSlug: "reviewer",
		PersonaMD:   "Be concise.",
		SkillSlugs:  []string{"sql-audit"},
	}, []SkillPrompt{{Slug: "sql-audit", Name: "SQL Audit", Description: "Check queries", PromptMD: "Remember SLA < 200ms.", Activated: true}})
	if !strings.Contains(hdr, "Be concise.") || !strings.Contains(hdr, "sql-audit") || !strings.Contains(hdr, "Remember SLA") {
		t.Fatalf("BuildCompactPersonaSkillsHeader missing sections: %s", hdr)
	}
	if got := filterPiTools([]string{"read", "bash", "unknown_tool"}); len(got) != 2 || got[0] != "read" || got[1] != "bash" {
		t.Fatalf("filterPiTools mismatch: %+v", got)
	}
	if !looksLikeDataQuery("count rows in sales table") || looksLikeDataQuery("hello there") {
		t.Fatalf("looksLikeDataQuery mismatch")
	}
	if truncateBytes("abcdef", 4) != "abcd\n…[truncated]" || truncateBytes("abc", 4) != "abc" {
		t.Fatalf("truncateBytes mismatch")
	}
	if string(normalizeJSONArgs("")) != "{}" || !strings.Contains(string(normalizeJSONArgs("not-json")), `"raw":"not-json"`) {
		t.Fatalf("normalizeJSONArgs mismatch: %s", string(normalizeJSONArgs("not-json")))
	}
}

type parallelToolTestClient struct {
	mu           sync.Mutex
	turn         int
	toolMessages []gateway.ChatMessage
}

func (c *parallelToolTestClient) StreamChatCompletion(_ context.Context, req gateway.ChatRequest, onDelta func(gateway.ChatDelta)) (gateway.ChatResponse, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.turn++
	if c.turn == 1 {
		return gateway.ChatResponse{
			ToolCalls: []gateway.ChatToolCall{
				{ID: "call_read_1", Type: "function", Function: gateway.ChatToolFunctionCall{Name: "kb_search", Arguments: `{"q":"one"}`}},
				{ID: "call_read_2", Type: "function", Function: gateway.ChatToolFunctionCall{Name: "table_query", Arguments: `{"q":"two"}`}},
				{ID: "call_read_3", Type: "function", Function: gateway.ChatToolFunctionCall{Name: "vfs_read", Arguments: `{"q":"three"}`}},
			},
		}, nil
	}
	for _, m := range req.Messages {
		if m.Role == "tool" {
			c.toolMessages = append(c.toolMessages, m)
		}
	}
	if onDelta != nil {
		onDelta(gateway.ChatDelta{TextDelta: "done"})
	}
	return gateway.ChatResponse{Content: "done"}, nil
}

type delayedToolExecutor struct {
	active    atomic.Int32
	maxActive atomic.Int32
}

func (e *delayedToolExecutor) ListTools(_ context.Context, _ RunRequest) []ToolDef {
	return []ToolDef{
		{Name: "kb_search"},
		{Name: "table_query"},
		{Name: "vfs_read"},
		{Name: "table_upsert"},
	}
}

func (e *delayedToolExecutor) ExecuteTool(_ context.Context, inv ToolInvocation) (ToolResult, error) {
	cur := e.active.Add(1)
	for {
		prev := e.maxActive.Load()
		if cur <= prev || e.maxActive.CompareAndSwap(prev, cur) {
			break
		}
	}
	defer e.active.Add(-1)

	switch inv.ToolCallID {
	case "call_read_1":
		time.Sleep(80 * time.Millisecond)
	case "call_read_2":
		time.Sleep(50 * time.Millisecond)
	default:
		time.Sleep(20 * time.Millisecond)
	}
	return ToolResult{Content: "result:" + inv.ToolCallID}, nil
}

func TestGatewayRunner_ParallelReadOnlyToolCallsPreserveOrder(t *testing.T) {
	if !isParallelReadOnlyTool("kb_search") || !isParallelReadOnlyTool("table_query") || !isParallelReadOnlyTool("mcp__crm__list_deals") {
		t.Fatalf("expected read-only tools to be parallel-safe")
	}
	if isParallelReadOnlyTool("workflow_trigger") || isParallelReadOnlyTool("table_upsert") || isParallelReadOnlyTool("vfs_write") || isParallelReadOnlyTool("approval_request") {
		t.Fatalf("mutating/approval tools must never be classified as parallel-safe")
	}

	client := &parallelToolTestClient{}
	exec := &delayedToolExecutor{}
	runner := NewGatewayRunner(GatewayRunnerConfig{
		Client: client,
		Tools:  exec,
	})

	start := time.Now()
	res, err := runner.Run(context.Background(), RunRequest{
		OrgID:        uuid.NewString(),
		SpaceID:      uuid.NewString(),
		Conversation: Conversation{ID: uuid.NewString()},
		Run:          AgentRun{ID: uuid.NewString(), Engine: "gateway"},
		UserMessage:  Message{ContentMD: "check three sources"},
	}, nil)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("GatewayRunner.Run: %v", err)
	}
	if res.ContentMD != "done" {
		t.Fatalf("unexpected content: %q", res.ContentMD)
	}
	if got := exec.maxActive.Load(); got < 2 {
		t.Fatalf("expected parallel execution (maxActive >= 2), got %d (elapsed=%v)", got, elapsed)
	}

	if len(client.toolMessages) != 3 {
		t.Fatalf("expected 3 tool messages, got %d", len(client.toolMessages))
	}
	wantIDs := []string{"call_read_1", "call_read_2", "call_read_3"}
	for i, wantID := range wantIDs {
		got := client.toolMessages[i]
		if got.ToolCallID != wantID || got.Content != "result:"+wantID {
			t.Fatalf("tool message[%d] = (%s, %q), want (%s, %q)", i, got.ToolCallID, got.Content, wantID, "result:"+wantID)
		}
	}
}
