package contracts

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

func TestAgentKernelContracts(t *testing.T) {
	if got := FormatJSON(nil); got != nil {
		t.Fatalf("FormatJSON(nil) = %s, want nil", string(got))
	}
	raw := FormatJSON(map[string]any{"k": "v"})
	if string(raw) != `{"k":"v"}` {
		t.Fatalf("FormatJSON(map) = %s, want {\"k\":\"v\"}", string(raw))
	}

	// RunnerFunc delegates to underlying function and accepts AgentRunRequest / RunRequest alias.
	var called bool
	rf := RunnerFunc(func(_ context.Context, req AgentRunRequest, emit func(RunEvent)) (RunResult, error) {
		called = true
		if emit != nil {
			emit(RunEvent{Type: RunEventTextDelta, Delta: "ok"})
		}
		return RunResult{ContentMD: req.UserMessage.ContentMD}, nil
	})
	var r Runner = rf
	var emitted []RunEvent
	res, err := r.Run(context.Background(), RunRequest{
		Mode:        RunModeExecute,
		UserMessage: Message{ContentMD: "hello"},
	}, func(ev RunEvent) {
		emitted = append(emitted, ev)
	})
	if err != nil || !called || res.ContentMD != "hello" || len(emitted) != 1 {
		t.Fatalf("RunnerFunc unexpected result: called=%v res=%+v err=%v emitted=%d", called, res, err, len(emitted))
	}

	// ContextProviderFunc delegates cleanly.
	cp := ContextProviderFunc(func(_ context.Context, req AgentRunRequest) (PromptContext, error) {
		return PromptContext{WorkspaceSummary: req.SpaceID}, nil
	})
	var provider ContextProvider = cp
	pctx, err := provider.BuildContext(context.Background(), AgentRunRequest{SpaceID: "sp-1"})
	if err != nil || pctx.WorkspaceSummary != "sp-1" {
		t.Fatalf("ContextProviderFunc unexpected result: pctx=%+v err=%v", pctx, err)
	}

	// HITL context propagation.
	hitlFn := func(_ context.Context, req HITLPermissionRequest) (HITLPermissionDecision, error) {
		return HITLPermissionDecision{Approved: true, Note: req.ToolName}, nil
	}
	ctx := WithHITLApproval(context.Background(), hitlFn)
	gotFn := HITLApprovalFromContext(ctx)
	if gotFn == nil {
		t.Fatalf("HITLApprovalFromContext returned nil")
	}
	dec, err := gotFn(ctx, HITLPermissionRequest{ToolName: "kb_search"})
	if err != nil || !dec.Approved || dec.Note != "kb_search" {
		t.Fatalf("HITL callback unexpected: dec=%+v err=%v", dec, err)
	}

	// Pure ToolDef / ToolInvocation / ToolResult / CitationRef / CallerIdentity JSON roundtrip.
	td := ToolDef{Name: "kb_search", Description: "search", Parameters: json.RawMessage(`{"type":"object"}`)}
	inv := ToolInvocation{
		OrgID: "org-1", SpaceID: "sp-1", ToolName: td.Name,
		CallerIdentity: CallerIdentity{OrgID: "org-1", UserID: "u-1", Role: "admin"},
	}
	tr := ToolResult{
		Content:   "found",
		Citations: []CitationRef{{URI: "fdb://sp/vfs/file/a.md", Title: "a.md", Kind: "file"}},
		Data:      FormatJSON(inv),
	}
	if tr.Citations[0].URI != "fdb://sp/vfs/file/a.md" || len(tr.Data) == 0 {
		t.Fatalf("unexpected ToolResult: %+v", tr)
	}

	// AgentRunStatus constants and sentinel errors are distinct and non-empty.
	statuses := []AgentRunStatus{
		RunStatusQueued,
		RunStatusRunning,
		RunStatusWaitingApproval,
		RunStatusCompleted,
		RunStatusAborted,
		RunStatusFailed,
	}
	for _, st := range statuses {
		if st == "" {
			t.Fatalf("empty AgentRunStatus constant")
		}
	}
	sentinels := []error{ErrInvalid, ErrRunnerUnavailable, ErrLocalOnlyViolation, ErrHITLTimeout}
	for i, a := range sentinels {
		if a == nil || a.Error() == "" {
			t.Fatalf("sentinel[%d] empty", i)
		}
		for j, b := range sentinels {
			if i != j && errors.Is(a, b) {
				t.Fatalf("sentinels %d and %d must be distinct", i, j)
			}
		}
	}
}
