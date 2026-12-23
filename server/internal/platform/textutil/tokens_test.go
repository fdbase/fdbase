package textutil

import "testing"

func TestEstimateTokens(t *testing.T) {
	if got := EstimateTokens(""); got != 0 {
		t.Fatalf("expected 0 for empty string, got %d", got)
	}
	if got := EstimateTokens("   \t\n "); got != 0 {
		t.Fatalf("expected 0 for whitespace string, got %d", got)
	}
	en := EstimateTokens("hello world from fdbase agent harness")
	if en <= 0 {
		t.Fatalf("expected positive tokens for English, got %d", en)
	}
	zh := EstimateTokens("请帮我分析这份财务报表并提取关键异常指标")
	if zh <= en {
		t.Fatalf("expected CJK token estimate (%d) > short English (%d)", zh, en)
	}
}
