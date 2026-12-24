package conversations

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
)

type fakeGatewayChatClient struct {
	mu       sync.Mutex
	requests []gateway.ChatRequest
	handler  func(turn int, req gateway.ChatRequest, onDelta func(gateway.ChatDelta)) (gateway.ChatResponse, error)
}

func (f *fakeGatewayChatClient) StreamChatCompletion(_ context.Context, req gateway.ChatRequest, onDelta func(gateway.ChatDelta)) (gateway.ChatResponse, error) {
	f.mu.Lock()
	turn := len(f.requests)
	f.requests = append(f.requests, req)
	h := f.handler
	f.mu.Unlock()
	return h(turn, req, onDelta)
}

type fakeToolExecutor struct {
	mu    sync.Mutex
	tools []ToolDef
	calls []ToolInvocation
	exec  func(inv ToolInvocation) (ToolResult, error)
}

func (f *fakeToolExecutor) ListTools(_ context.Context, _ RunRequest) []ToolDef {
	return f.tools
}

func (f *fakeToolExecutor) ExecuteTool(_ context.Context, inv ToolInvocation) (ToolResult, error) {
	f.mu.Lock()
	f.calls = append(f.calls, inv)
	fn := f.exec
	f.mu.Unlock()
	return fn(inv)
}

func TestGatewayRunner_MultiStepToolsAndContextInjection(t *testing.T) {
	chatClient := &fakeGatewayChatClient{
		handler: func(turn int, req gateway.ChatRequest, onDelta func(gateway.ChatDelta)) (gateway.ChatResponse, error) {
			if turn == 0 {
				onDelta(gateway.ChatDelta{ThinkingDelta: "Need KB info"})
				return gateway.ChatResponse{
					ReasoningContent: "Need KB info",
					ToolCalls: []gateway.ChatToolCall{
						{
							ID:   "call_1",
							Type: "function",
							Function: gateway.ChatToolFunctionCall{
								Name:      "kb_search",
								Arguments: `{"query":"pricing policy"}`,
							},
						},
					},
					Usage: gateway.ChatUsage{PromptTokens: 100, CompletionTokens: 20, TotalTokens: 120, Model: "deepseek-chat"},
				}, nil
			}
			onDelta(gateway.ChatDelta{TextDelta: "Standard tier is $29/mo per fdb://org-all/file/docs/pricing.md."})
			return gateway.ChatResponse{
				Content: "Standard tier is $29/mo per fdb://org-all/file/docs/pricing.md.",
				Usage:   gateway.ChatUsage{PromptTokens: 160, CompletionTokens: 30, TotalTokens: 190, Model: "deepseek-chat"},
			}, nil
		},
	}

	toolExec := &fakeToolExecutor{
		tools: []ToolDef{
			{Name: "kb_search", Description: "Search knowledge base"},
		},
		exec: func(inv ToolInvocation) (ToolResult, error) {
			return ToolResult{
				Content: "Found 1 hit: Standard tier $29/mo (fdb://org-all/file/docs/pricing.md)",
				Citations: []CitationRef{
					{URI: "fdb://org-all/file/docs/pricing.md", Title: "pricing.md", Kind: "file"},
				},
			}, nil
		},
	}

	ctxProv := ContextProviderFunc(func(_ context.Context, _ RunRequest) (PromptContext, error) {
		return PromptContext{
			WorkspaceSummary: "Space: org-all (2 tables, 5 docs)",
			ProjectContextMD: "# Project Apollo\nLaunch target Q4",
			Skills: []SkillPrompt{
				{Slug: "sales-ops", Name: "Sales Ops", PromptMD: "Always cite pricing docs."},
			},
			History: []Message{
				{ID: 1, Seq: 1, SenderType: SenderUser, ContentMD: "Hi"},
				{ID: 2, Seq: 2, SenderType: SenderAgent, ContentMD: "Hello! How can I help?"},
				{ID: 3, Seq: 3, SenderType: SenderUser, ContentMD: "What is our standard pricing?"}, // current msg, must not duplicate
			},
		}, nil
	})

	runner := NewGatewayRunner(GatewayRunnerConfig{
		Client:  chatClient,
		Tools:   toolExec,
		Context: ctxProv,
	})

	var events []RunEvent
	res, err := runner.Run(context.Background(), RunRequest{
		OrgID:   "org-1",
		SpaceID: "space-1",
		Conversation: Conversation{
			ID:        "conv-1",
			SpaceSlug: "org-all",
			ProjectID: "proj-1",
		},
		Run:         AgentRun{ID: "run-1", Engine: "pi"}, // even default "pi" uses GatewayRunner natively
		UserMessage: Message{ID: 3, Seq: 3, SenderType: SenderUser, ContentMD: "What is our standard pricing?"},
		ModelAlias:  "default",
		Mode:        RunModeExecute,
	}, func(ev RunEvent) {
		events = append(events, ev)
	})
	if err != nil {
		t.Fatalf("GatewayRunner.Run failed: %v", err)
	}

	if !strings.Contains(res.ContentMD, "$29/mo") {
		t.Fatalf("unexpected final content: %q", res.ContentMD)
	}
	if res.SummaryText == "" {
		t.Fatal("expected non-empty SummaryText")
	}
	if len(toolExec.calls) != 1 || toolExec.calls[0].ToolName != "kb_search" {
		t.Fatalf("expected 1 kb_search call, got %+v", toolExec.calls)
	}
	if len(chatClient.requests) != 2 {
		t.Fatalf("expected 2 LLM turns, got %d", len(chatClient.requests))
	}

	// Verify system prompt injected Project Context Pack, Skill, WorkspaceSummary, and non-duplicated history.
	firstMsgs := chatClient.requests[0].Messages
	if len(firstMsgs) != 4 { // system + 2 prior history + 1 current user
		t.Fatalf("expected 4 initial messages (system + 2 history + user), got %d: %+v", len(firstMsgs), firstMsgs)
	}
	sysMsg := firstMsgs[0].Content
	for _, want := range []string{"Project Apollo", "Sales Ops", "Always cite pricing docs.", "Space: org-all"} {
		if !strings.Contains(sysMsg, want) {
			t.Fatalf("system prompt missing %q:\n%s", want, sysMsg)
		}
	}

	// Verify SSE events emitted thinking, tool_start, tool_end, text_delta.
	seenTypes := map[RunEventType]bool{}
	for _, ev := range events {
		seenTypes[ev.Type] = true
	}
	for _, want := range []RunEventType{RunEventThinkingDelta, RunEventToolStart, RunEventToolEnd, RunEventTextDelta} {
		if !seenTypes[want] {
			t.Fatalf("missing expected RunEvent type %q; events=%+v", want, events)
		}
	}

	// Verify citations JSON contains fdb:// URI.
	if !strings.Contains(string(res.Citations), "fdb://org-all/file/docs/pricing.md") {
		t.Fatalf("expected fdb:// citation in result, got %s", string(res.Citations))
	}

	// Verify thinking content is persisted into ContentJSON so history reload preserves reasoning.
	var parsedContent map[string]any
	if err := json.Unmarshal(res.ContentJSON, &parsedContent); err != nil {
		t.Fatalf("expected valid ContentJSON with thinking, got %q: %v", string(res.ContentJSON), err)
	}
	if got, _ := parsedContent["thinking"].(string); !strings.Contains(got, "Need KB info") {
		t.Fatalf("expected thinking in ContentJSON, got %q", string(res.ContentJSON))
	}
}

func TestGatewayRunner_GroundedZeroKeyLocalAssistant(t *testing.T) {
	chatClient := &fakeGatewayChatClient{
		handler: func(_ int, _ gateway.ChatRequest, _ func(gateway.ChatDelta)) (gateway.ChatResponse, error) {
			return gateway.ChatResponse{}, gateway.ErrNoUsableModel
		},
	}

	toolExec := &fakeToolExecutor{
		tools: []ToolDef{
			{Name: "kb_search", Description: "Search KB"},
			{Name: "table_list", Description: "List tables"},
			{Name: "table_query", Description: "Query table"},
			{Name: "project_context_pack", Description: "Project pack"},
		},
		exec: func(inv ToolInvocation) (ToolResult, error) {
			switch inv.ToolName {
			case "kb_search":
				return ToolResult{
					Content: "- **Q3 Plan** (`fdb://org-all/file/plans/q3.md`): Expand APAC enterprise deals.",
					Citations: []CitationRef{
						{URI: "fdb://org-all/file/plans/q3.md", Title: "Q3 Plan", Kind: "file"},
					},
				}, nil
			case "table_list":
				return ToolResult{
					Content: "- **Customers** (`fdb://org-all/table/customers`)",
					Data:    json.RawMessage(`{"tables":[{"id":"tbl-1","slug":"customers","name":"Customers"}]}`),
					Citations: []CitationRef{
						{URI: "fdb://org-all/table/customers", Title: "Customers", Kind: "table"},
					},
				}, nil
			case "table_query":
				return ToolResult{
					Content: "- Acme Corp (`fdb://org-all/record/customers/rec-1`): Stage=Proposal",
					Citations: []CitationRef{
						{URI: "fdb://org-all/record/customers/rec-1", Title: "Acme Corp", Kind: "record"},
					},
				}, nil
			case "project_context_pack":
				return ToolResult{
					Content: "Project Pack: APAC Launch",
					Citations: []CitationRef{
						{URI: "fdb://org-all/project/apac", Title: "APAC Launch", Kind: "project"},
					},
				}, nil
			default:
				return ToolResult{}, nil
			}
		},
	}

	runner := NewGatewayRunner(GatewayRunnerConfig{
		Client: chatClient,
		Tools:  toolExec,
	})

	var streamed strings.Builder
	var toolStarts int
	res, err := runner.Run(context.Background(), RunRequest{
		OrgID:   "org-1",
		SpaceID: "space-1",
		Conversation: Conversation{
			ID:        "conv-zk",
			SpaceSlug: "org-all",
			ProjectID: "proj-1",
		},
		Run:         AgentRun{ID: "run-zk"},
		UserMessage: Message{ID: 1, Seq: 1, SenderType: SenderUser, ContentMD: "查询 customers 表格和 Q3 计划"},
	}, func(ev RunEvent) {
		if ev.Type == RunEventTextDelta {
			streamed.WriteString(ev.Delta)
		}
		if ev.Type == RunEventToolStart {
			toolStarts++
		}
	})
	if err != nil {
		t.Fatalf("Zero-key run failed: %v", err)
	}
	if toolStarts < 3 {
		t.Fatalf("expected grounded local assistant to invoke >=3 tools, got %d", toolStarts)
	}
	for _, want := range []string{
		"fdb://org-all/file/plans/q3.md",
		"fdb://org-all/table/customers",
		"fdb://org-all/record/customers/rec-1",
		"零密钥本地检索模式",
	} {
		if !strings.Contains(res.ContentMD, want) {
			t.Fatalf("expected zero-key output to contain %q, got:\n%s", want, res.ContentMD)
		}
	}
	if streamed.String() != res.ContentMD {
		t.Fatal("expected streamed text to match final ContentMD")
	}
}

func TestGatewayRunner_MaxToolTurnsCap(t *testing.T) {
	chatClient := &fakeGatewayChatClient{
		handler: func(turn int, req gateway.ChatRequest, onDelta func(gateway.ChatDelta)) (gateway.ChatResponse, error) {
			if len(req.Tools) == 0 {
				onDelta(gateway.ChatDelta{TextDelta: "Final synthesized answer after cap."})
				return gateway.ChatResponse{Content: "Final synthesized answer after cap."}, nil
			}
			return gateway.ChatResponse{
				ToolCalls: []gateway.ChatToolCall{
					{
						ID:   "call_loop",
						Type: "function",
						Function: gateway.ChatToolFunctionCall{
							Name:      "kb_search",
							Arguments: `{"query":"loop"}`,
						},
					},
				},
			}, nil
		},
	}

	toolExec := &fakeToolExecutor{
		tools: []ToolDef{{Name: "kb_search", Description: "Search"}},
		exec: func(_ ToolInvocation) (ToolResult, error) {
			return ToolResult{Content: "ok"}, nil
		},
	}

	runner := NewGatewayRunner(GatewayRunnerConfig{
		Client:       chatClient,
		Tools:        toolExec,
		MaxToolTurns: 2,
	})

	res, err := runner.Run(context.Background(), RunRequest{
		Conversation: Conversation{ID: "conv-cap"},
		UserMessage:  Message{ContentMD: "loop test"},
	}, nil)
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if len(toolExec.calls) != 2 {
		t.Fatalf("expected exactly 2 tool calls before cap, got %d", len(toolExec.calls))
	}
	if res.ContentMD != "Final synthesized answer after cap." {
		t.Fatalf("unexpected final answer: %q", res.ContentMD)
	}
}

func TestGatewayRunner_OptionalPiRPCDelegation(t *testing.T) {
	piCalled := false
	runner := NewGatewayRunner(GatewayRunnerConfig{
		PiRunner: RunnerFunc(func(_ context.Context, _ RunRequest, _ func(RunEvent)) (RunResult, error) {
			piCalled = true
			return RunResult{ContentMD: "from-pi-rpc"}, nil
		}),
	})

	res, err := runner.Run(context.Background(), RunRequest{
		Run:         AgentRun{Engine: "pi_rpc"},
		UserMessage: Message{ContentMD: "hello"},
	}, nil)
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if !piCalled || res.ContentMD != "from-pi-rpc" {
		t.Fatalf("expected pi_rpc delegation, piCalled=%v content=%q", piCalled, res.ContentMD)
	}
}

func TestGatewayRunner_ZeroKeyLocalAssistant_LocalizedENAndZH(t *testing.T) {
	chatClient := &fakeGatewayChatClient{
		handler: func(_ int, _ gateway.ChatRequest, _ func(gateway.ChatDelta)) (gateway.ChatResponse, error) {
			return gateway.ChatResponse{}, gateway.ErrNoUsableModel
		},
	}
	toolExec := &fakeToolExecutor{
		tools: []ToolDef{
			{Name: "kb_search", Description: "Search KB"},
			{Name: "table_list", Description: "List tables"},
		},
		exec: func(_ ToolInvocation) (ToolResult, error) {
			return ToolResult{Content: ""}, nil
		},
	}
	runner := NewGatewayRunner(GatewayRunnerConfig{
		Client: chatClient,
		Tools:  toolExec,
	})

	// 1. English UI locale ("en" and Accept-Language "en-US,en;q=0.9") produces clean English output.
	for _, loc := range []string{"en", "en-US,en;q=0.9", "zh-CN;q=0.5, en-US;q=0.9"} {
		res, err := runner.Run(context.Background(), RunRequest{
			OrgID:        "org-1",
			SpaceID:      "space-1",
			Locale:       loc,
			Conversation: Conversation{ID: "conv-en", SpaceSlug: "org-all"},
			Run:          AgentRun{ID: "run-en"},
			UserMessage:  Message{ID: 1, Seq: 1, SenderType: SenderUser, ContentMD: "smoke ping"},
		}, nil)
		if err != nil {
			t.Fatalf("Run(locale=%q) failed: %v", loc, err)
		}
		for _, want := range []string{
			`Completed local workspace retrieval for "smoke ping"`,
			"Zero-Key Local Retrieval Mode",
			"Settings → Model Gateway",
		} {
			if !strings.Contains(res.ContentMD, want) {
				t.Fatalf("locale=%q expected English output containing %q, got:\n%s", loc, want, res.ContentMD)
			}
		}
		if strings.Contains(res.ContentMD, "零密钥本地检索模式") {
			t.Fatalf("locale=%q must NOT render hardcoded Simplified Chinese, got:\n%s", loc, res.ContentMD)
		}
	}

	// 2. Simplified Chinese locale ("zh-CN" and Accept-Language "zh-CN,zh;q=0.9,en;q=0.8") renders Simplified Chinese.
	for _, loc := range []string{"zh-CN", "zh", "zh-CN,zh;q=0.9,en;q=0.8", "en-US;q=0.5, zh-CN;q=0.9"} {
		res, err := runner.Run(context.Background(), RunRequest{
			OrgID:        "org-1",
			SpaceID:      "space-1",
			Locale:       loc,
			Conversation: Conversation{ID: "conv-zh", SpaceSlug: "org-all"},
			Run:          AgentRun{ID: "run-zh"},
			UserMessage:  Message{ID: 1, Seq: 1, SenderType: SenderUser, ContentMD: "smoke ping"},
		}, nil)
		if err != nil {
			t.Fatalf("Run(locale=%q) failed: %v", loc, err)
		}
		for _, want := range []string{
			"针对「smoke ping」",
			"零密钥本地检索模式",
			"系统设置 → 模型网关",
		} {
			if !strings.Contains(res.ContentMD, want) {
				t.Fatalf("locale=%q expected zh-CN output containing %q, got:\n%s", loc, want, res.ContentMD)
			}
		}
	}

	// 3. No explicit locale hint + English query defaults to English (no hardcoded Chinese).
	resDefaultEN, err := runner.Run(context.Background(), RunRequest{
		OrgID:        "org-1",
		SpaceID:      "space-1",
		Conversation: Conversation{ID: "conv-default-en", SpaceSlug: "org-all"},
		Run:          AgentRun{ID: "run-default-en"},
		UserMessage:  Message{ID: 1, Seq: 1, SenderType: SenderUser, ContentMD: "smoke ping"},
	}, nil)
	if err != nil {
		t.Fatalf("Run(default EN) failed: %v", err)
	}
	if !strings.Contains(resDefaultEN.ContentMD, "Zero-Key Local Retrieval Mode") || strings.Contains(resDefaultEN.ContentMD, "零密钥本地检索模式") {
		t.Fatalf("expected English fallback for English query without locale hint, got:\n%s", resDefaultEN.ContentMD)
	}
}
