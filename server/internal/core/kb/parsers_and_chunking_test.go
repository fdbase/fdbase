package kb

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func buildMinimalDOCXBytes(t *testing.T, xmlBody string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("word/document.xml")
	if err != nil {
		t.Fatalf("create word/document.xml: %v", err)
	}
	docXML := `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
		`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
		xmlBody +
		`</w:body></w:document>`
	if _, err := w.Write([]byte(docXML)); err != nil {
		t.Fatalf("write word/document.xml: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close docx zip: %v", err)
	}
	return buf.Bytes()
}

func buildMinimalPPTXBytes(t *testing.T, slides map[int]string, notes map[int]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for num, body := range slides {
		w, err := zw.Create(fmt.Sprintf("ppt/slides/slide%d.xml", num))
		if err != nil {
			t.Fatalf("create slide%d.xml: %v", num, err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatalf("write slide%d.xml: %v", num, err)
		}
	}
	for num, body := range notes {
		w, err := zw.Create(fmt.Sprintf("ppt/notesSlides/notesSlide%d.xml", num))
		if err != nil {
			t.Fatalf("create notesSlide%d.xml: %v", num, err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatalf("write notesSlide%d.xml: %v", num, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close pptx zip: %v", err)
	}
	return buf.Bytes()
}

func buildMinimalPDFBytes(t *testing.T, pages []string, flateCompress bool) []byte {
	t.Helper()
	// Build a valid PDF 1.4 document with Catalog, Pages, Font (Helvetica), Page(s), Contents, xref, and trailer.
	var sb bytes.Buffer
	sb.WriteString("%PDF-1.4\n")

	offsets := make([]int, 0, 4+len(pages)*2)
	writeObj := func(objNum int, body []byte) {
		offsets = append(offsets, sb.Len())
		fmt.Fprintf(&sb, "%d 0 obj\n", objNum)
		sb.Write(body)
		sb.WriteString("\nendobj\n")
	}

	// 1: Catalog, 2: Pages, 3: Font (Helvetica)
	writeObj(1, []byte("<< /Type /Catalog /Pages 2 0 R >>"))

	var kids strings.Builder
	for i := range pages {
		pageObjNum := 4 + i*2
		if i > 0 {
			kids.WriteByte(' ')
		}
		fmt.Fprintf(&kids, "%d 0 R", pageObjNum)
	}
	writeObj(2, []byte(fmt.Sprintf("<< /Type /Pages /Kids [ %s ] /Count %d >>", kids.String(), len(pages))))
	writeObj(3, []byte("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"))

	for i, pageText := range pages {
		pageObjNum := 4 + i*2
		contentObjNum := pageObjNum + 1
		writeObj(pageObjNum, []byte(fmt.Sprintf(
			"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>",
			contentObjNum,
		)))

		escaped := strings.NewReplacer(`\`, `\\`, `(`, `\(`, `)`, `\)`).Replace(pageText)
		streamBody := fmt.Sprintf("BT\n/F1 12 Tf\n72 720 Td\n(%s) Tj\nET\n", escaped)
		rawStream := []byte(streamBody)
		filter := ""
		if flateCompress {
			var zbuf bytes.Buffer
			zw := zlib.NewWriter(&zbuf)
			_, _ = zw.Write(rawStream)
			_ = zw.Close()
			rawStream = zbuf.Bytes()
			filter = " /Filter /FlateDecode"
		}
		var objBuf bytes.Buffer
		fmt.Fprintf(&objBuf, "<< /Length %d%s >>\nstream\n", len(rawStream), filter)
		objBuf.Write(rawStream)
		objBuf.WriteString("\nendstream")
		writeObj(contentObjNum, objBuf.Bytes())
	}

	xrefOffset := sb.Len()
	fmt.Fprintf(&sb, "xref\n0 %d\n", len(offsets)+1)
	sb.WriteString("0000000000 65535 f \n")
	for _, off := range offsets {
		fmt.Fprintf(&sb, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&sb, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offsets)+1, xrefOffset)
	return sb.Bytes()
}

func TestTier0PureGoExtractorsAndCanonicalIRCache(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	ctx := context.Background()
	dataDir := t.TempDir()
	_, slug := createTempSpace(t, pool, orgID, userID, "tier0-space", nil)

	vfs, err := NewVFSService(VFSConfig{
		DataDir: dataDir,
		Pool:    pool,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	refinery, err := NewRefineryService(RefineryConfig{
		DataDir: dataDir,
		Pool:    pool,
		VFS:     vfs,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer refinery.Close()

	// 1. DOCX with heading, paragraph, and table
	docxBytes := buildMinimalDOCXBytes(t, `
		<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Architecture Specification</w:t></w:r></w:p>
		<w:p><w:r><w:t>FDBase runs pure Go static binaries with zero CGO.</w:t></w:r></w:p>
		<w:tbl>
			<w:tr><w:tc><w:p><w:r><w:t>Tier</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Engine</w:t></w:r></w:p></w:tc></w:tr>
			<w:tr><w:tc><w:p><w:r><w:t>Tier 0</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Builtin Go</w:t></w:r></w:p></w:tc></w:tr>
		</w:tbl>
	`)
	if _, err := vfs.WriteFile(ctx, slug, "docs/spec.docx", docxBytes, "", ""); err != nil {
		t.Fatalf("WriteFile docx: %v", err)
	}
	docxRes, err := refinery.RefineFileDetailed(ctx, slug, "docs/spec.docx")
	if err != nil {
		t.Fatalf("RefineFileDetailed docx: %v", err)
	}
	if docxRes.RefineryTier != RefineryTier0Builtin || docxRes.Engine != "builtin:docx" || docxRes.RefineryStatus != RefineryStatusIndexed {
		t.Fatalf("unexpected docx refinery metadata: %+v", docxRes)
	}
	if docxRes.IR == nil || docxRes.IR.Version != CanonicalIRVersion || len(docxRes.IR.Blocks) < 3 {
		t.Fatalf("expected CanonicalIR v1 with >=3 blocks, got %+v", docxRes.IR)
	}
	md := docxRes.IR.RenderMarkdown()
	if !strings.Contains(md, "# Architecture Specification") || !strings.Contains(md, "| Tier | Engine |") || !strings.Contains(md, "Builtin Go") {
		t.Fatalf("unexpected docx markdown:\n%s", md)
	}
	// Verify profile-keyed .ir.json cache file exists and second call hits cache!
	irCachePath := filepath.Join(dataDir, "refinery", ".cache", docxRes.SHA256+"."+docxRes.ProfileHash+".ir.json")
	if _, statErr := os.Stat(irCachePath); statErr != nil {
		t.Fatalf("expected profile-keyed IR cache at %s: %v", irCachePath, statErr)
	}
	cachedRes, err := refinery.RefineFileDetailed(ctx, slug, "docs/spec.docx")
	if err != nil || !cachedRes.CacheHit {
		t.Fatalf("expected cache hit on second docx refine, got hit=%v err=%v", cachedRes != nil && cachedRes.CacheHit, err)
	}

	// 2. PPTX with slide text + speaker notes
	pptxBytes := buildMinimalPPTXBytes(t,
		map[int]string{
			1: `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
				`<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Q4 Revenue Deck</a:t></a:r></a:p><a:p><a:r><a:t>ARR reached 12M USD.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
		},
		map[int]string{
			1: `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
				`<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Highlight enterprise renewal rate of 128 percent.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
		},
	)
	if _, err := vfs.WriteFile(ctx, slug, "decks/q4.pptx", pptxBytes, "", ""); err != nil {
		t.Fatalf("WriteFile pptx: %v", err)
	}
	pptxRes, err := refinery.RefineFileDetailed(ctx, slug, "decks/q4.pptx")
	if err != nil {
		t.Fatalf("RefineFileDetailed pptx: %v", err)
	}
	if pptxRes.Engine != "builtin:pptx" || pptxRes.PageCount != 1 {
		t.Fatalf("unexpected pptx result: %+v", pptxRes)
	}
	pptxMD := pptxRes.IR.RenderMarkdown()
	if !strings.Contains(pptxMD, "Q4 Revenue Deck") || !strings.Contains(pptxMD, "Speaker Notes") || !strings.Contains(pptxMD, "128 percent") {
		t.Fatalf("unexpected pptx markdown:\n%s", pptxMD)
	}

	// 3. HTML extraction strips script/style and preserves headings/pre
	htmlBytes := []byte(`<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Release Notes</h1><p>Zero CGO binary.</p><pre><code>make check</code></pre></body></html>`)
	if _, err := vfs.WriteFile(ctx, slug, "web/notes.html", htmlBytes, "text/html", ""); err != nil {
		t.Fatalf("WriteFile html: %v", err)
	}
	htmlRes, err := refinery.RefineFileDetailed(ctx, slug, "web/notes.html")
	if err != nil {
		t.Fatalf("RefineFileDetailed html: %v", err)
	}
	htmlMD := htmlRes.IR.RenderMarkdown()
	if strings.Contains(htmlMD, "alert(1)") || strings.Contains(htmlMD, "color:red") {
		t.Fatalf("expected script/style stripped from HTML markdown:\n%s", htmlMD)
	}
	if !strings.Contains(htmlMD, "# Release Notes") || !strings.Contains(htmlMD, "Zero CGO binary.") {
		t.Fatalf("expected heading & paragraph in HTML markdown:\n%s", htmlMD)
	}

	// 4. EML extraction extracts Subject/From/To and multipart body
	emlBytes := []byte("From: Alice <alice@example.com>\r\nTo: Bob <bob@example.com>\r\nSubject: Contract Signed\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPlease archive the signed master agreement.")
	if _, err := vfs.WriteFile(ctx, slug, "mail/contract.eml", emlBytes, "message/rfc822", ""); err != nil {
		t.Fatalf("WriteFile eml: %v", err)
	}
	emlRes, err := refinery.RefineFileDetailed(ctx, slug, "mail/contract.eml")
	if err != nil {
		t.Fatalf("RefineFileDetailed eml: %v", err)
	}
	emlMD := emlRes.IR.RenderMarkdown()
	if !strings.Contains(emlMD, "# Contract Signed") || !strings.Contains(emlMD, "alice@example.com") || !strings.Contains(emlMD, "signed master agreement") {
		t.Fatalf("unexpected eml markdown:\n%s", emlMD)
	}

	// 5. Digital PDF (FlateDecode compressed stream) -> Tier 0 indexed, needs_ocr=false
	digitalPDF := buildMinimalPDFBytes(t, []string{
		"FDBase Enterprise Knowledge Base Digital PDF Page One with sufficient text density above thirty characters.",
	}, true)
	if _, err := vfs.WriteFile(ctx, slug, "pdfs/digital.pdf", digitalPDF, "application/pdf", ""); err != nil {
		t.Fatalf("WriteFile digital pdf: %v", err)
	}
	pdfRes, err := refinery.RefineFileDetailed(ctx, slug, "pdfs/digital.pdf")
	if err != nil {
		t.Fatalf("RefineFileDetailed digital pdf: %v", err)
	}
	if pdfRes.Engine != "builtin:pdf" || pdfRes.RefineryTier != RefineryTier0Builtin || pdfRes.NeedsOCR || pdfRes.RefineryStatus != RefineryStatusIndexed {
		t.Fatalf("expected indexed Tier 0 digital pdf, got %+v", pdfRes)
	}
	if !strings.Contains(pdfRes.IR.RenderMarkdown(), "sufficient text density") {
		t.Fatalf("expected extracted PDF text, got %s", pdfRes.IR.RenderMarkdown())
	}

	// 6. Scanned / low-text-density PDF (< 30 chars/page) -> needs_ocr=true, status=partial, helpful warning
	scannedPDF := buildMinimalPDFBytes(t, []string{"IMG"}, false)
	if _, err := vfs.WriteFile(ctx, slug, "pdfs/scanned.pdf", scannedPDF, "application/pdf", ""); err != nil {
		t.Fatalf("WriteFile scanned pdf: %v", err)
	}
	scanRes, err := refinery.RefineFileDetailed(ctx, slug, "pdfs/scanned.pdf")
	if err != nil {
		t.Fatalf("RefineFileDetailed scanned pdf: %v", err)
	}
	if !scanRes.NeedsOCR || scanRes.RefineryStatus != RefineryStatusPartial || len(scanRes.Warnings) == 0 {
		t.Fatalf("expected scanned pdf to set needs_ocr=true status=partial with warning, got %+v", scanRes)
	}
}

func TestTier0PDFProbeGuardsAndHTMLToMarkdown(t *testing.T) {
	ctx := context.Background()

	// 1. Malformed / truncated PDF must never panic and must flag needs_external_refinery + NeedsOCR.
	malformed := []byte("%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 999 0 R >>\nendobj\nxref\n0 2\n0000000000 65535 f \n9999999999 00000 n \ntrailer\n<< /Size 2 /Root 1 0 R >>\nstartxref\n10\n%%EOF\n")
	ir, hasText, err := extractPDFIR(ctx, ParseRequest{
		RelPath:  "bad/malformed.pdf",
		MimeType: "application/pdf",
		Data:     malformed,
	}, "test")
	if err != nil || hasText || ir == nil || !ir.DocMeta.NeedsOCR {
		t.Fatalf("expected graceful NeedsOCR fallback for malformed PDF, got ir=%+v hasText=%v err=%v", ir, hasText, err)
	}

	// 2. Encrypted PDF is detected and flagged for external refinery.
	encIR, encHasText, encErr := extractPDFIR(ctx, ParseRequest{
		RelPath:  "bad/encrypted.pdf",
		MimeType: "application/pdf",
		Data:     []byte("%PDF-1.7\n1 0 obj << /Encrypt 2 0 R >> endobj\n%%EOF\n"),
	}, "test")
	if encErr != nil || encHasText || encIR == nil || !encIR.DocMeta.NeedsOCR {
		t.Fatalf("expected NeedsOCR for encrypted PDF, got ir=%+v hasText=%v err=%v", encIR, encHasText, encErr)
	}

	// 3. Garbled CJK / PUA / replacement-rune text detection flags external kreuzberg/docling-serve.
	garbledText := strings.Repeat("\uFFFD\uE001\uE002\u0085\u00A4", 10)
	if garbled, _, _ := detectPDFTextGarbledOrUnreadable(garbledText); !garbled {
		t.Fatalf("expected PUA/replacement text to be detected as garbled")
	}
	validCJK := "这是一份正常的中文企业合同文档，包含明确的条款与价格说明，总金额为 128000 元。"
	if garbled, badR, readR := detectPDFTextGarbledOrUnreadable(validCJK); garbled {
		t.Fatalf("expected valid CJK text not to be flagged garbled (bad=%.2f readable=%.2f)", badR, readR)
	}
	// End-to-end garbled PDF via extractPDFIR (Latin-1 mojibake bytes inside PDF stream).
	mojibakePDF := buildMinimalPDFBytes(t, []string{strings.Repeat("\x80\x85\x91\x9f\xa4\xb6\xbb\xbf", 10)}, false)
	garbleIR, garbleHasText, garbleErr := extractPDFIR(ctx, ParseRequest{
		RelPath:  "pdfs/garbled-cjk.pdf",
		MimeType: "application/pdf",
		Data:     mojibakePDF,
	}, "test")
	if garbleErr != nil || garbleHasText || garbleIR == nil || !garbleIR.DocMeta.NeedsOCR {
		t.Fatalf("expected garbled PDF to flag NeedsOCR and skip mojibake blocks, got ir=%+v hasText=%v err=%v", garbleIR, garbleHasText, garbleErr)
	}

	// 4. HTML to Markdown (html-to-markdown/v2) strips script/style/svg and converts tables + lists + code.
	htmlDoc := `<html><head><title>Ignored</title><style>.x{display:none}</style></head><body>` +
		`<script>window.evil()</script><svg><path d="M0 0"/></svg>` +
		`<h1>API Guide</h1><p>Use <strong>Bearer</strong> auth.</p>` +
		`<ul><li>Fast</li><li>Safe</li></ul>` +
		`<table><thead><tr><th>Field</th><th>Type</th></tr></thead><tbody><tr><td>id</td><td>uuid</td></tr></tbody></table>` +
		`<pre><code>curl -I https://example.com</code></pre></body></html>`
	md := extractHTMLToMarkdown(htmlDoc)
	if strings.Contains(md, "window.evil") || strings.Contains(md, "display:none") || strings.Contains(md, "M0 0") {
		t.Fatalf("expected script/style/svg stripped from HTML markdown:\n%s", md)
	}
	for _, want := range []string{"# API Guide", "**Bearer**", "Fast", "| Field | Type |", "curl -I https://example.com"} {
		if !strings.Contains(md, want) {
			t.Fatalf("expected %q in converted HTML markdown:\n%s", want, md)
		}
	}
}

func TestZipBombGuardsRejectMaliciousArchive(t *testing.T) {
	// Build a high-compression-ratio zip bomb: 2 MiB of zeros compresses to ~2 KiB (> 500:1 ratio).
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("word/document.xml")
	if err != nil {
		t.Fatalf("create zip bomb entry: %v", err)
	}
	zeros := make([]byte, 2<<20)
	if _, err := w.Write(zeros); err != nil {
		t.Fatalf("write zeros: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip bomb: %v", err)
	}

	_, err = extractDOCXIR(context.Background(), ParseRequest{
		RelPath: "evil/bomb.docx",
		Data:    buf.Bytes(),
	}, "test")
	if err == nil || !errors.Is(err, ErrZipBomb) {
		t.Fatalf("expected ErrZipBomb for >100:1 zip bomb, got %v", err)
	}
}

func TestStructureAwareChunkingCodeFencesAndRepeatedTableHeaders(t *testing.T) {
	// 1. Fenced code block containing `# comment` must never split mid-fence or turn comment into heading.
	codeBody := "# Setup Guide\n\n```bash\n# This is a shell comment not a heading\n" +
		strings.Repeat("echo line-of-code-that-should-stay-inside-fence\n", 15) +
		"```\n\nTrailing paragraph."

	chunks := ChunkMarkdown(codeBody, "file-1", "guide.md", 200)
	foundCode := false
	for _, ch := range chunks {
		if ch.BlockType == BlockTypeCode {
			foundCode = true
			if !strings.HasPrefix(ch.Content, "```bash") || !strings.HasSuffix(ch.Content, "```") {
				t.Fatalf("fenced code block was split mid-fence:\n%s", ch.Content)
			}
			if strings.Contains(ch.HeadingPath, "This is a shell comment") {
				t.Fatalf("comment inside code fence leaked into heading_path: %q", ch.HeadingPath)
			}
		}
	}
	if !foundCode {
		t.Fatalf("expected a code block chunk, got %+v", chunks)
	}

	// 2. Oversized Markdown table must split on rows and repeat header + separator on EVERY chunk.
	var tbl strings.Builder
	tbl.WriteString("## Pricing Table\n\n")
	tbl.WriteString("| SKU | Description | Price |\n")
	tbl.WriteString("| --- | --- | --- |\n")
	for i := 1; i <= 25; i++ {
		fmt.Fprintf(&tbl, "| SKU-%03d | Industrial Pump Model Number %03d | %d USD |\n", i, i, i*100)
	}

	tableChunks := ChunkMarkdown(tbl.String(), "file-2", "pricing.md", 300)
	if len(tableChunks) < 3 {
		t.Fatalf("expected table to split into >=3 chunks, got %d", len(tableChunks))
	}
	for i, ch := range tableChunks {
		if ch.BlockType != BlockTypeTable {
			t.Fatalf("chunk %d expected block_type=table, got %q", i, ch.BlockType)
		}
		if !strings.Contains(ch.Content, "| SKU | Description | Price |") || !strings.Contains(ch.Content, "| --- | --- | --- |") {
			t.Fatalf("table chunk %d missing repeated header/separator:\n%s", i, ch.Content)
		}
		if i > 0 && ch.ParentChunkIndex < 0 {
			t.Fatalf("split child chunk %d expected parent_chunk_index >= 0, got %d", i, ch.ParentChunkIndex)
		}
	}
}

func TestLocalTreeFoldersMoveCycleGuardAndSoftDelete(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	var movedEvents atomic.Int32
	var lastMoved EntryMovedEventPayload
	sub, err := bus.Subscribe(EventVFSEntryMoved, func(_ context.Context, evt drivers.Event) {
		_ = json.Unmarshal(evt.Data, &lastMoved)
		movedEvents.Add(1)
	})
	if err != nil {
		t.Fatalf("subscribe vfs.entry.moved: %v", err)
	}
	defer sub.Unsubscribe()

	pool, orgID, userID := openTestPG(t)
	_, slug := createTempSpace(t, pool, orgID, userID, "tree-local", nil)

	vfs, err := NewVFSService(VFSConfig{
		DataDir:  dataDir,
		Pool:     pool,
		EventBus: bus,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()
	if _, err := vfs.CreateFolder(ctx, slug, "projects/alpha"); err != nil {
		t.Fatalf("CreateFolder: %v", err)
	}
	if _, err := vfs.CreateFolder(ctx, slug, "skills"); err != nil {
		t.Fatalf("CreateFolder skills: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "MEMORY.md", []byte("# Memory\n"), "text/markdown", ""); err != nil {
		t.Fatalf("WriteFile MEMORY.md: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "projects/alpha/plan.md", []byte("# Plan\n"), "text/markdown", ""); err != nil {
		t.Fatalf("WriteFile plan.md: %v", err)
	}

	listing, err := vfs.ListTreeChildren(ctx, slug, "", true)
	if err != nil {
		t.Fatalf("ListTreeChildren root: %v", err)
	}
	if len(listing.Entries) != 3 {
		t.Fatalf("expected 3 root entries (projects, skills, MEMORY.md), got %+v", listing.Entries)
	}
	if len(listing.Pinned) != 2 {
		t.Fatalf("expected 2 auto-pinned entries (skills, MEMORY.md), got %+v", listing.Pinned)
	}

	// Cycle detection: moving "projects" into "projects/alpha/sub" MUST fail with ErrInvalidPath.
	if _, err := vfs.MoveEntry(ctx, slug, "projects", "projects/alpha/sub", ""); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for folder cycle move, got %v", err)
	}

	// Valid folder move emits vfs.entry.moved!
	mvRes, err := vfs.MoveEntry(ctx, slug, "projects/alpha", "projects/beta", "user-1")
	if err != nil || !mvRes.Moved || mvRes.Kind != "folder" {
		t.Fatalf("MoveEntry folder failed: res=%+v err=%v", mvRes, err)
	}
	if movedEvents.Load() != 1 || lastMoved.FromPath != "projects/alpha" || lastMoved.ToPath != "projects/beta" {
		t.Fatalf("expected vfs.entry.moved event, got count=%d payload=%+v", movedEvents.Load(), lastMoved)
	}

	// Batch tree load returns multiple directories at once.
	batch, err := vfs.ListTreeBatch(ctx, slug, []string{"", "projects/beta"}, true)
	if err != nil {
		t.Fatalf("ListTreeBatch: %v", err)
	}
	if len(batch.ChildrenByPath["projects/beta"]) != 1 || batch.ChildrenByPath["projects/beta"][0].Name != "plan.md" {
		t.Fatalf("unexpected batch children for projects/beta: %+v", batch.ChildrenByPath["projects/beta"])
	}

	// Folder soft-delete moves directory to .trash/<batchID>/tree instead of hard-deleting.
	delRes, err := vfs.SoftDeleteEntry(ctx, slug, "projects/beta", "user-1")
	if err != nil || delRes.TrashBatchID == "" || delRes.Kind != "folder" {
		t.Fatalf("SoftDeleteEntry folder failed: res=%+v err=%v", delRes, err)
	}
	trashTree := filepath.Join(dataDir, "spaces", slug, ".trash", delRes.TrashBatchID, "tree", "plan.md")
	if _, err := os.Stat(trashTree); err != nil {
		t.Fatalf("expected soft-deleted folder preserved at %s: %v", trashTree, err)
	}
}

func TestSidecarHealthAndHNSWIndexNameDDL(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	client, err := NewExternalRefineryClient(ExternalRefineryConfig{
		BaseURL:              srv.URL,
		Engine:               RefineryEngineDocling,
		Timeout:              2 * time.Second,
		AllowPrivateLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewExternalRefineryClient: %v", err)
	}
	if !client.HealthCheck(context.Background()) {
		t.Fatalf("expected sidecar HealthCheck to return true")
	}

	idxName := HNSWIndexNameForModel("text-embedding-3-small", 1536)
	ddl, err := db.BuildHNSWIndexDDL(db.HNSWIndexSpec{
		IndexName:      idxName,
		TableName:      "document_chunks",
		EmbeddingModel: "text-embedding-3-small",
		EmbeddingDim:   1536,
	})
	if err != nil || !strings.Contains(ddl, "CREATE INDEX CONCURRENTLY IF NOT EXISTS "+idxName) {
		t.Fatalf("expected valid HNSW DDL for %q, got ddl=%q err=%v", idxName, ddl, err)
	}
}
