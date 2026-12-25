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

func TestRefineryService_ExtractDocument_SkipChunking(t *testing.T) {
	svc, err := NewRefineryService(RefineryConfig{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer svc.Close()

	req := ParseRequest{
		SpaceSlug: "sales",
		RelPath:   "handbook/skip-chunk.md",
		MimeType:  "text/markdown",
		Data:      []byte("# Title\n\nParagraph one with enough content to produce chunks.\n\n## Section 2\n\nMore details.\n"),
	}

	skipped, err := svc.ExtractDocument(context.Background(), req, RefineOptions{SkipChunking: true})
	if err != nil {
		t.Fatalf("ExtractDocument(SkipChunking=true): %v", err)
	}
	if skipped.IR == nil || skipped.RefineResult == nil {
		t.Fatalf("expected IR and RefineResult even when SkipChunking=true")
	}
	if skipped.RefineResult.ChunksIndexed != 0 {
		t.Fatalf("expected ChunksIndexed=0 when SkipChunking=true, got %d", skipped.RefineResult.ChunksIndexed)
	}
	if skipped.RefineResult.MarkdownBytes == 0 || !strings.Contains(skipped.IR.RenderMarkdown(), "Section 2") {
		t.Fatalf("expected full Markdown/IR preserved when SkipChunking=true")
	}

	chunked, err := svc.ExtractDocument(context.Background(), req, RefineOptions{SkipChunking: false})
	if err != nil {
		t.Fatalf("ExtractDocument(SkipChunking=false): %v", err)
	}
	if chunked.RefineResult.ChunksIndexed == 0 {
		t.Fatalf("expected ChunksIndexed>0 when SkipChunking=false, got 0")
	}
}
