package refinery

import (
	"context"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

// CapMarkdownExtractor is the Cordis capability token exposing deterministic Markdown extraction
// for Living KB Wash-on-Ingest Stage 1 without coupling kb -> refinery.
var CapMarkdownExtractor = extruntime.NewToken[contracts.MarkdownExtractor](contracts.TokenIDMarkdownExtractor, contracts.LivingKBTokenVersion)

var _ contracts.MarkdownExtractor = (*RefineryService)(nil)

// ExtractMarkdown implements contracts.MarkdownExtractor using Refinery's standalone
// 3-tier parsing & Canonical IR v1 renderer.
func (r *RefineryService) ExtractMarkdown(ctx context.Context, req contracts.MarkdownExtractRequest) (*contracts.MarkdownExtractResult, error) {
	res, err := r.ExtractDocument(ctx, ParseRequest{
		SpaceSlug: req.SpaceSlug,
		RelPath:   req.RelPath,
		MimeType:  req.MimeType,
		SHA256:    req.SHA256,
		Data:      req.Data,
	}, RefineOptions{SkipChunking: true})
	if err != nil {
		return nil, err
	}
	out := &contracts.MarkdownExtractResult{
		Engine:    res.Engine,
		Warnings:  append([]string(nil), res.Warnings...),
		NeedsOCR:  res.NeedsOCR,
		PageCount: res.PageCount,
	}
	if res.RefineResult != nil {
		out.Tier = res.RefineResult.RefineryTier
	}
	if res.IR != nil {
		out.Markdown = res.IR.RenderMarkdown()
		if out.PageCount == 0 {
			out.PageCount = res.IR.DocMeta.PageCount
		}
		if !out.NeedsOCR {
			out.NeedsOCR = res.IR.DocMeta.NeedsOCR
		}
	}
	return out, nil
}
