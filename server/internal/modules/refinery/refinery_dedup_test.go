package refinery

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
)

type countingPDFParser struct {
	calls atomic.Int32
}

func (p *countingPDFParser) Name() string { return "mock-vlm-pdf" }
func (p *countingPDFParser) Supports(ext, mimeType string) bool {
	return ext == ".pdf" || mimeType == "application/pdf"
}
func (p *countingPDFParser) Parse(_ context.Context, _ ParseRequest) (ParseResult, error) {
	p.calls.Add(1)
	md := "# Commercial Inquiry\n<!-- anchor: page=2 bbox=[12.5,24.0,320.0,480.5] -->\n\nCustomer requests FOB Ningbo quote for 5,000 units of SolarGardenLamp.\n"
	return ParseResult{Markdown: md}, nil
}

func TestRefinerySHA256CacheDedupAndXLSXAnchors(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	ctx := context.Background()
	spaceID, slug := createTempSpace(t, pool, orgID, userID, "kb-refinery", nil)

	dataDir := t.TempDir()
	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir: dataDir,
		Pool:    pool,
		DiskStatFn: func(p string) (kb.DiskWatermark, error) {
			return kb.DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	defer vfs.Close()

	mockParser := &countingPDFParser{}
	refinerySvc, err := NewRefineryService(RefineryConfig{
		DataDir:         dataDir,
		VFS:             vfs,
		ExternalParsers: []ExternalParser{mockParser},
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer refinerySvc.Close()
	if err := ragpgvector.Migrate(ctx, pool); err != nil {
		t.Fatalf("ragpgvector.Migrate: %v", err)
	}
	refinerySvc.SetChunkIndex(ragpgvector.NewStore(pool, nil))

	// 1. First PDF refinement -> cache miss, invokes ExternalParser once.
	fakePDF := []byte("%PDF-1.7 fake binary content for dedup test 0x00\x00")
	f1, err := vfs.WriteFile(ctx, slug, "inbox/inquiry-a.pdf", fakePDF, "application/pdf", userID)
	if err != nil {
		t.Fatalf("WriteFile pdf1: %v", err)
	}
	r1, err := refinerySvc.RefineFile(ctx, slug, "inbox/inquiry-a.pdf")
	if err != nil {
		t.Fatalf("RefineFile pdf1: %v", err)
	}
	if r1.CacheHit || r1.ParserName != "external:mock-vlm-pdf" || mockParser.calls.Load() != 1 {
		t.Fatalf("expected first refine cache miss & 1 parser call, got %+v calls=%d", r1, mockParser.calls.Load())
	}
	if r1.SourceURI != BuildFileSourceURI(slug, f1.ID) || r1.ChunksIndexed == 0 {
		t.Fatalf("unexpected RefineResult r1: %+v", r1)
	}

	// Verify .cache/<sha256>.md exists on disk.
	cacheFile := filepath.Join(dataDir, "refinery", ".cache", f1.SHA256+".md")
	if _, err := os.Stat(cacheFile); err != nil {
		t.Fatalf("expected sha256 cache file %s to exist: %v", cacheFile, err)
	}

	// Verify anchor_meta in PG17 contains file_id, rel_path, page=2, bbox.
	var anchorRaw []byte
	var provider, kind, rev string
	err = pool.QueryRow(ctx, `
		SELECT source_provider, source_kind, source_rev, anchor_meta
		FROM document_chunks
		WHERE space_id = $1::uuid AND source_uri = $2
		LIMIT 1
	`, spaceID, r1.SourceURI).Scan(&provider, &kind, &rev, &anchorRaw)
	if err != nil {
		t.Fatalf("query indexed pdf chunk: %v", err)
	}
	if provider != "vfs" || kind != "file" || rev != f1.SHA256 {
		t.Fatalf("unexpected polymorphic cols: provider=%s kind=%s rev=%s", provider, kind, rev)
	}
	var anchor map[string]any
	if err := json.Unmarshal(anchorRaw, &anchor); err != nil {
		t.Fatalf("unmarshal anchor_meta: %v", err)
	}
	if anchor["file_id"] != f1.ID || anchor["rel_path"] != "inbox/inquiry-a.pdf" || anchor["page"] != float64(2) {
		t.Fatalf("unexpected anchor_meta: %+v", anchor)
	}

	// 2. Upload IDENTICAL bytes under a different path -> MUST hit sha256 cache with 0 parser calls!
	f2, err := vfs.WriteFile(ctx, slug, "archive/inquiry-a-renamed.pdf", fakePDF, "application/pdf", userID)
	if err != nil {
		t.Fatalf("WriteFile pdf2: %v", err)
	}
	r2, err := refinerySvc.RefineFile(ctx, slug, "archive/inquiry-a-renamed.pdf")
	if err != nil {
		t.Fatalf("RefineFile pdf2: %v", err)
	}
	if !r2.CacheHit || r2.ParserName != "cache" {
		t.Fatalf("expected sha256 cache hit on identical content, got %+v", r2)
	}
	if mockParser.calls.Load() != 1 {
		t.Fatalf("expected ExternalParser NOT called on sha256 cache hit, calls=%d", mockParser.calls.Load())
	}
	if r2.SourceURI != BuildFileSourceURI(slug, f2.ID) || r2.ChunksIndexed == 0 {
		t.Fatalf("expected renamed copy to still index under its own source_uri, got %+v", r2)
	}

	// 3. Refine .xlsx workbook -> verify sheet anchor_meta populated.
	xlsxBytes := buildTestWorkbookBytes(t, 5)
	if _, err := vfs.WriteFile(ctx, slug, "quotes/factory.xlsx", xlsxBytes, "", userID); err != nil {
		t.Fatalf("WriteFile xlsx: %v", err)
	}
	rx, err := refinerySvc.RefineFile(ctx, slug, "quotes/factory.xlsx")
	if err != nil {
		t.Fatalf("RefineFile xlsx: %v", err)
	}
	if rx.ParserName != "builtin:xlsx" || rx.ChunksIndexed < 2 {
		t.Fatalf("unexpected xlsx RefineResult: %+v", rx)
	}
	var sheetAnchor string
	err = pool.QueryRow(ctx, `
		SELECT anchor_meta->>'sheet'
		FROM document_chunks
		WHERE space_id = $1::uuid AND source_uri = $2 AND anchor_meta->>'sheet' = 'Quotes'
		LIMIT 1
	`, spaceID, rx.SourceURI).Scan(&sheetAnchor)
	if err != nil || sheetAnchor != "Quotes" {
		t.Fatalf("expected xlsx chunk with anchor_meta.sheet='Quotes', got %q err=%v", sheetAnchor, err)
	}
}
