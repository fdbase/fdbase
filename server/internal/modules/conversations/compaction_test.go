package conversations

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestEstimateTokens_CJKAndASCII(t *testing.T) {
	if got := EstimateTokens(""); got != 0 {
		t.Fatalf("empty string should be 0 tokens, got %d", got)
	}
	ascii := EstimateTokens("hello world from fdbase agent harness")
	if ascii < 5 || ascii > 20 {
		t.Fatalf("unexpected ascii token estimate: %d", ascii)
	}
	cjk := EstimateTokens("请帮我分析这份财务报表并提取关键异常指标")
	if cjk < 10 || cjk > 30 {
		t.Fatalf("unexpected cjk token estimate: %d", cjk)
	}
}

func TestCompactHistoryMessages_TriggersOverBudgetAndPreservesTail(t *testing.T) {
	var msgs []Message
	longChunk := strings.Repeat("这是一段较长的业务分析记录用于验证上下文自动压缩机制。", 30)
	for i := 1; i <= 14; i++ {
		sender := SenderUser
		if i%2 == 0 {
			sender = SenderAgent
		}
		msgs = append(msgs, Message{
			ID:         int64(i),
			Seq:        int64(i),
			SenderType: sender,
			ContentMD:  longChunk,
		})
	}

	out := CompactHistoryMessages(msgs, "历史背景：Q3 合同评审", 1200, 4, false)
	if !out.Compacted {
		t.Fatalf("expected compaction to trigger when history exceeds budget")
	}
	if out.CompactedMessages <= 0 {
		t.Fatalf("expected compacted messages > 0, got %d", out.CompactedMessages)
	}
	if len(out.KeptMessages) == 0 || len(out.KeptMessages) >= len(msgs) {
		t.Fatalf("unexpected kept messages count: %d (total %d)", len(out.KeptMessages), len(msgs))
	}
	if !strings.Contains(out.SummaryText, "历史背景：Q3 合同评审") {
		t.Fatalf("expected existing summary preserved in compacted summary, got %q", out.SummaryText)
	}
	if out.EstimatedTokensAfter >= out.EstimatedTokensBefore {
		t.Fatalf("expected tokens to decrease after compaction: before=%d after=%d", out.EstimatedTokensBefore, out.EstimatedTokensAfter)
	}
}

func TestResolveContextBudgetTokens_Precedence(t *testing.T) {
	convPolicy := json.RawMessage(`{"context_budget_tokens": 16000}`)
	if got := ResolveContextBudgetTokens(convPolicy, nil); got != 16000 {
		t.Fatalf("expected conv policy 16000, got %d", got)
	}
	agentPolicy := &AgentPolicy{ContextBudgetTokens: 32000}
	if got := ResolveContextBudgetTokens(convPolicy, agentPolicy); got != 32000 {
		t.Fatalf("expected agent policy override 32000, got %d", got)
	}
	lowPolicy := &AgentPolicy{ContextBudgetTokens: 100}
	if got := ResolveContextBudgetTokens(convPolicy, lowPolicy); got != MinContextBudgetTokens {
		t.Fatalf("expected min floor %d, got %d", MinContextBudgetTokens, got)
	}
}
