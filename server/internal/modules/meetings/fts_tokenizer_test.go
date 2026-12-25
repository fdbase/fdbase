package meetings

import (
	"strings"
	"testing"
)

func TestBuildMeetingSearchTokenSource_CJKBigramAndEnglish(t *testing.T) {
	src := BuildMeetingSearchTokenSource(
		"季度声纹治理评审",
		"决定启用 PG17 全文检索",
		"注意 Qwen3-ASR 延迟",
		"陈明反馈方案可行",
	)
	for _, want := range []string{"季度", "度声", "声纹", "治理", "评审", "pg17", "全文", "检索", "qwen3-asr", "陈明", "反馈"} {
		if !strings.Contains(src, want) {
			t.Fatalf("expected token %q in %q", want, src)
		}
	}
	q := BuildMeetingSearchQuery("声纹治理 PG17")
	if q != "声纹 纹治 治理 pg17" {
		t.Fatalf("unexpected pretokenized query: %q", q)
	}
	if single := BuildMeetingSearchQuery("张"); single != "张" {
		t.Fatalf("expected single CJK char preserved, got %q", single)
	}
}

func TestBuildMeetingSearchTokenSource_StrictlyUnder512KiB(t *testing.T) {
	huge := strings.Repeat("这是一个超长会议逐字稿段落用于验证截断上限与PG17兼容性 ", 30000)
	src := BuildMeetingSearchTokenSource("核心标题", "关键摘要", "", huge)
	if len(src) >= 512*1024 {
		t.Fatalf("expected token source < 512 KiB, got %d bytes", len(src))
	}
	if len(src) > MaxSearchTokensBytes {
		t.Fatalf("expected token source <= %d bytes, got %d bytes", MaxSearchTokensBytes, len(src))
	}
	if !strings.Contains(src, "核心") || !strings.Contains(src, "关键") {
		t.Fatalf("expected high-priority title/summary tokens preserved under truncation")
	}
}
