package conversations

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
)

type fakeGatewayClient struct {
	calls []gateway.ChatRequest
	fn    func(turn int, req gateway.ChatRequest) (gateway.ChatResponse, error)
}

func (f *fakeGatewayClient) StreamChatCompletion(_ context.Context, req gateway.ChatRequest, onDelta func(gateway.ChatDelta)) (gateway.ChatResponse, error) {
	turn := len(f.calls)
	f.calls = append(f.calls, req)
	resp, err := f.fn(turn, req)
	if err == nil && resp.Content != "" && onDelta != nil {
		onDelta(gateway.ChatDelta{TextDelta: resp.Content})
	}
	return resp, err
}

type fakeTools struct {
	defs []ToolDef
	exec func(ctx context.Context, inv ToolInvocation) (ToolResult, error)
}

func (f *fakeTools) ListTools(_ context.Context, _ RunRequest) []ToolDef { return f.defs }
func (f *fakeTools) ExecuteTool(ctx context.Context, inv ToolInvocation) (ToolResult, error) {
	return f.exec(ctx, inv)
}

func TestGatewayRunner_ProgressiveSkillsAndPersonaAndCompaction(t *testing.T) {
	client := &fakeGatewayClient{
		fn: func(_ int, _ gateway.ChatRequest) (gateway.ChatResponse, error) {
			return gateway.ChatResponse{Content: "已完成核验。"}, nil
		},
	}

	longHistory := make([]Message, 0, 12)
	chunk := strings.Repeat("历史讨论内容，用于触发预算超限自动压缩。", 40)
	for i := 1; i <= 12; i++ {
		sender := SenderUser
		if i%2 == 0 {
			sender = SenderAgent
		}
		longHistory = append(longHistory, Message{
			ID:         int64(i),
			Seq:        int64(i),
			SenderType: sender,
			ContentMD:  chunk,
		})
	}

	runner := NewGatewayRunner(GatewayRunnerConfig{
		Client: client,
		Context: ContextProviderFunc(func(_ context.Context, _ RunRequest) (PromptContext, error) {
			return PromptContext{
				History:       longHistory,
				SpaceMemoryMD: "空间铁律：禁止跳过人工审批。",
				ConvMemoryMD:  "会话约定：全部金额保留两位小数。",
				Skills: []SkillPrompt{
					{
						Slug:        "invoice-check",
						Name:        "发票核验",
						Description: "核对出口商业发票",
						PromptMD:    "必须检查 HS 编码与毛利率。",
						Activated:   true,
					},
					{
						Slug:        "code-review",
						Name:        "代码审查",
						Description: "检查 Go 架构边界",
						PromptMD:    "未激活的正文不应出现在 system prompt。",
						Activated:   false,
					},
				},
			}, nil
		}),
	})

	req := RunRequest{
		OrgID:   "org-1",
		SpaceID: "sp-1",
		Conversation: Conversation{
			ID:     "conv-1",
			Policy: json.RawMessage(`{"context_budget_tokens": 2500, "auto_compact": true}`),
		},
		UserMessage: Message{ID: 99, Seq: 99, ContentMD: "/invoice-check 请核对这笔发票"},
		AgentPolicy: &AgentPolicy{
			ProfileID:   "prof-1",
			ProfileSlug: "finance-auditor",
			ProfileName: "财务审计官",
			PersonaMD:   "你是严谨的财务审计专家。",
		},
		Mode: RunModeExecute,
	}

	var sawCompactedEvent bool
	res, err := runner.Run(context.Background(), req, func(ev RunEvent) {
		if string(ev.Type) == EventContextCompacted {
			sawCompactedEvent = true
		}
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(client.calls) != 1 {
		t.Fatalf("expected 1 LLM call, got %d", len(client.calls))
	}
	sysPrompt := client.calls[0].Messages[0].Content
	if !strings.Contains(sysPrompt, "财务审计官") || !strings.Contains(sysPrompt, "你是严谨的财务审计专家") {
		t.Fatalf("expected persona re-injected in system prompt: %s", sysPrompt)
	}
	if !strings.Contains(sysPrompt, "必须检查 HS 编码与毛利率") {
		t.Fatalf("expected activated skill body in system prompt")
	}
	if strings.Contains(sysPrompt, "未激活的正文不应出现在 system prompt") {
		t.Fatalf("inactive skill full body leaked into system prompt!")
	}
	if !strings.Contains(sysPrompt, "`/code-review`") {
		t.Fatalf("expected inactive skill in lightweight catalog")
	}
	if !strings.Contains(sysPrompt, "空间铁律：禁止跳过人工审批") || !strings.Contains(sysPrompt, "会话约定：全部金额保留两位小数") {
		t.Fatalf("expected Space/Conv memory re-injected after compaction")
	}
	if !sawCompactedEvent {
		t.Fatalf("expected context_compacted event to be emitted")
	}

	var manifest ContextManifest
	if err := json.Unmarshal(res.ContextManifest, &manifest); err != nil {
		t.Fatalf("unmarshal ContextManifest: %v", err)
	}
	if manifest.AgentProfileSlug != "finance-auditor" || !manifest.Compacted || !manifest.MemoryInjected || manifest.SkillsCatalogCount != 2 || len(manifest.SkillsActivated) != 1 {
		t.Fatalf("unexpected ContextManifest: %+v", manifest)
	}
}

func TestGatewayRunner_PlanModeBlocksWriteToolsAndHITLGateAndTimeout(t *testing.T) {
	// 1. Plan mode hard-blocks workflow_trigger from tool list
	tools := &fakeTools{
		defs: []ToolDef{
			{Name: "kb_search", Description: "search"},
			{Name: "workflow_trigger", Description: "trigger"},
			{Name: "mcp__jira__create_issue", Description: "write mcp"},
			{Name: "mcp__jira__get_issue", Description: "read mcp"},
		},
		exec: func(ctx context.Context, inv ToolInvocation) (ToolResult, error) {
			if inv.ToolName == "kb_search" {
				select {
				case <-time.After(200 * time.Millisecond):
					return ToolResult{Content: "late"}, nil
				case <-ctx.Done():
					return ToolResult{}, ctx.Err()
				}
			}
			return ToolResult{Content: "ok"}, nil
		},
	}

	filteredPlan := filterToolsForRun(tools.defs, RunModePlan, nil)
	for _, td := range filteredPlan {
		if td.Name == "workflow_trigger" || td.Name == "mcp__jira__create_issue" {
			t.Fatalf("plan mode should hard-block write/side-effect tool %q", td.Name)
		}
	}
	if len(filteredPlan) != 2 {
		t.Fatalf("expected 2 read-only tools in plan mode, got %d", len(filteredPlan))
	}

	// 2. HITL confirm_write denies workflow_trigger + single-tool timeout self-heals
	var hitlCalled atomic.Int32
	client := &fakeGatewayClient{
		fn: func(turn int, req gateway.ChatRequest) (gateway.ChatResponse, error) {
			if turn == 0 {
				return gateway.ChatResponse{
					ToolCalls: []gateway.ChatToolCall{
						{ID: "c1", Type: "function", Function: gateway.ChatToolFunctionCall{Name: "workflow_trigger", Arguments: `{"workflow_id":"wf-1"}`}},
						{ID: "c2", Type: "function", Function: gateway.ChatToolFunctionCall{Name: "kb_search", Arguments: `{"query":"slow"}`}},
					},
				}, nil
			}
			// Verify both denial and timeout messages were fed back to the model gracefully.
			var sawDenied, sawTimeout bool
			for _, m := range req.Messages {
				if m.Role == "tool" && strings.Contains(m.Content, "not approved") {
					sawDenied = true
				}
				if m.Role == "tool" && strings.Contains(m.Content, "Tool timeout") {
					sawTimeout = true
				}
			}
			if !sawDenied || !sawTimeout {
				t.Errorf("expected denied=%v and timeout=%v tool feedback", sawDenied, sawTimeout)
			}
			return gateway.ChatResponse{Content: "已按审批拒绝与超时反馈完成收口。"}, nil
		},
	}

	runner := NewGatewayRunner(GatewayRunnerConfig{
		Client:      client,
		Tools:       tools,
		ToolTimeout: 40 * time.Millisecond,
	})

	req := RunRequest{
		OrgID:       "org-1",
		SpaceID:     "sp-1",
		Mode:        RunModeExecute,
		UserMessage: Message{ContentMD: "触发工作流并检索"},
		AgentPolicy: &AgentPolicy{
			ApprovalPolicy: ApprovalModeConfirmWrite,
		},
		HITLApproval: func(_ context.Context, _ HITLPermissionRequest) (HITLPermissionDecision, error) {
			hitlCalled.Add(1)
			return HITLPermissionDecision{Approved: false, Note: "operator rejected"}, nil
		},
	}

	res, err := runner.Run(context.Background(), req, nil)
	if err != nil {
		t.Fatalf("unexpected run error: %v", err)
	}
	if hitlCalled.Load() != 1 {
		t.Fatalf("expected HITL approval called once for workflow_trigger, got %d", hitlCalled.Load())
	}
	if !strings.Contains(res.ContentMD, "收口") {
		t.Fatalf("unexpected final content: %q", res.ContentMD)
	}
}
