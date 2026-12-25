package agent

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
)

type captureVisibilityGatewayClient struct {
	calls int
}

func (c *captureVisibilityGatewayClient) StreamChatCompletion(_ context.Context, _ gateway.ChatRequest, _ func(gateway.ChatDelta)) (gateway.ChatResponse, error) {
	c.calls++
	if c.calls == 1 {
		return gateway.ChatResponse{
			ToolCalls: []gateway.ChatToolCall{{
				ID:   "tc-vis-1",
				Type: "function",
				Function: gateway.ChatToolFunctionCall{
					Name:      "kb_search",
					Arguments: `{"query":"payroll"}`,
				},
			}},
		}, nil
	}
	return gateway.ChatResponse{Content: "Done."}, nil
}

func TestGatewayRunner_PropagatesVisibilityAndCallerIdentityToToolInvocation(t *testing.T) {
	const visibilitySpace = "space"
	tools := &fakeToolExecutor{
		tools: []ToolDef{{
			Name:        "kb_search",
			Description: "search kb",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"query":{"type":"string"}}}`),
		}},
		exec: func(inv ToolInvocation) (ToolResult, error) {
			return ToolResult{Content: "ok"}, nil
		},
	}
	runner := NewGatewayRunner(GatewayRunnerConfig{
		Client: &captureVisibilityGatewayClient{},
		Tools:  tools,
	})
	req := RunRequest{
		OrgID:   "org-1",
		SpaceID: "sp-1",
		Conversation: Conversation{
			ID:         "conv-pub-1",
			SpaceSlug:  "eng",
			Visibility: visibilitySpace,
		},
		Run: AgentRun{ID: "run-1"},
		UserMessage: Message{
			ContentMD: "search payroll",
		},
		Actor: Actor{
			UserID:       "user-admin-1",
			OrgID:        "org-1",
			DepartmentID: "dept-fin-1",
			Role:         "admin",
		},
		Mode: RunModeExecute,
	}

	if _, err := runner.Run(context.Background(), req, func(RunEvent) {}); err != nil {
		t.Fatalf("runner.Run: %v", err)
	}
	if len(tools.calls) != 1 {
		t.Fatalf("expected 1 tool call, got %d", len(tools.calls))
	}
	got := tools.calls[0]
	if got.ConversationVisibility != visibilitySpace {
		t.Fatalf("ConversationVisibility = %q, want %q", got.ConversationVisibility, visibilitySpace)
	}
	if got.CallerIdentity.OrgID != "org-1" || got.CallerIdentity.UserID != "user-admin-1" ||
		got.CallerIdentity.DepartmentID != "dept-fin-1" || got.CallerIdentity.Role != "admin" {
		t.Fatalf("CallerIdentity mismatch: %+v", got.CallerIdentity)
	}
}
