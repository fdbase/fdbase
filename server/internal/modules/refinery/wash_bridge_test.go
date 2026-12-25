package refinery

import (
	"context"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

func TestRefineryService_ExtractMarkdown_WashBridge(t *testing.T) {
	svc, err := NewRefineryService(RefineryConfig{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer svc.Close()

	var extractor contracts.MarkdownExtractor = svc
	res, err := extractor.ExtractMarkdown(context.Background(), contracts.MarkdownExtractRequest{
		SpaceSlug: "sales",
		RelPath:   "handbook/pricing.md",
		MimeType:  "text/markdown",
		SHA256:    "abc123",
		Data:      []byte("# 2026 标准报价手册\n\n标准折扣 15%，生效日期 2026-05-01。\n"),
	})
	if err != nil {
		t.Fatalf("ExtractMarkdown: %v", err)
	}
	if !strings.Contains(res.Markdown, "2026 标准报价手册") || !strings.Contains(res.Markdown, "15%") {
		t.Fatalf("unexpected extracted markdown: %+v", res)
	}
	if res.Engine == "" {
		t.Fatalf("expected non-empty engine in MarkdownExtractResult, got %+v", res)
	}
}
