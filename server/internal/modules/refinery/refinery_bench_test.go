package refinery

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"strings"
	"testing"
)

func buildBenchHTML(sections int) []byte {
	var sb strings.Builder
	sb.WriteString("<!doctype html><html><head><title>Architecture Report</title><style>.hidden{display:none}</style></head><body>")
	sb.WriteString("<svg width=\"100\" height=\"100\"><circle cx=\"50\" cy=\"50\" r=\"40\"/></svg>")
	for i := 0; i < sections; i++ {
		fmt.Fprintf(&sb, "<h2>Section %d: Distributed Storage &amp; Refinery Pipeline</h2>", i+1)
		sb.WriteString("<p>The <strong>Refinery</strong> converts uploaded files into <em>Canonical IR v1</em> with deterministic anchors and deduplication.</p>")
		sb.WriteString("<ul><li>Tier 0 pure-Go extractors</li><li>Heading-aware chunking</li><li>Content-addressed caching</li></ul>")
		sb.WriteString("<table><thead><tr><th>Metric</th><th>Baseline</th><th>Target</th></tr></thead><tbody>")
		for r := 0; r < 5; r++ {
			fmt.Fprintf(&sb, "<tr><td>metric_%d_%d</td><td>%dms</td><td>%dms</td></tr>", i, r, (r+1)*20, r+1)
		}
		sb.WriteString("</tbody></table>")
	}
	sb.WriteString("</body></html>")
	return []byte(sb.String())
}

func buildBenchCSV(rows int) []byte {
	var sb strings.Builder
	sb.WriteString("id,sku,region,category,unit_price,qty,discount,tax,status,owner,updated_at,notes\n")
	for i := 0; i < rows; i++ {
		fmt.Fprintf(&sb, "%d,SKU-%05d,us-west,hardware,%.2f,%d,0.05,0.08,active,alice@example.com,2026-12-24,\"Standard order item %d | priority\"\n",
			i+1, i+1, float64(100+i%500), 1+i%20, i)
	}
	return []byte(sb.String())
}

func buildBenchJSON(items int) []byte {
	var sb strings.Builder
	sb.WriteString(`{"project":"fdbase","version":"v3","records":[`)
	for i := 0; i < items; i++ {
		if i > 0 {
			sb.WriteByte(',')
		}
		fmt.Fprintf(&sb, `{"id":"rec-%04d","title":"Quarterly Review %d","tags":["finance","ops","q4"],"metrics":{"revenue":%d,"margin":0.42},"summary":"Consolidated quarterly metrics for unit %d"}`,
			i, i, 10000+i*125, i)
	}
	sb.WriteString(`]}`)
	return []byte(sb.String())
}

func buildBenchDOCX(paras int) []byte {
	var docXML strings.Builder
	docXML.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`)
	docXML.WriteString(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`)
	for i := 0; i < paras; i++ {
		if i%10 == 0 {
			fmt.Fprintf(&docXML, `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Chapter %d Overview</w:t></w:r></w:p>`, i/10+1)
		}
		fmt.Fprintf(&docXML, `<w:p><w:r><w:t>Paragraph %d describing refinery throughput, canonical IR structure, and UTF-8 中文处理能力.</w:t></w:r></w:p>`, i)
	}
	docXML.WriteString(`<w:tbl>`)
	for r := 0; r < 20; r++ {
		docXML.WriteString(`<w:tr>`)
		for c := 0; c < 4; c++ {
			fmt.Fprintf(&docXML, `<w:tc><w:p><w:r><w:t>Cell %d-%d</w:t></w:r></w:p></w:tc>`, r, c)
		}
		docXML.WriteString(`</w:tr>`)
	}
	docXML.WriteString(`</w:tbl></w:body></w:document>`)

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("word/document.xml")
	if err != nil {
		panic(err)
	}
	_, _ = w.Write([]byte(docXML.String()))
	_ = zw.Close()
	return buf.Bytes()
}

func buildBenchLargeMarkdown(sections int) string {
	var sb strings.Builder
	sb.WriteString("# Enterprise Knowledge Base Specification\n\n")
	for i := 0; i < sections; i++ {
		fmt.Fprintf(&sb, "## Section %d: Subsystem Design\n\n", i+1)
		fmt.Fprintf(&sb, "<!-- anchor: page=%d bbox=[0.1000,0.2000,0.9000,0.8500] -->\n\n", i+1)
		fmt.Fprintf(&sb, "This section outlines the deterministic indexing pipeline for subsystem %d. It supports mixed English and 中文技术文档 indexing with zero data loss and full provenance anchors.\n\n", i+1)
		sb.WriteString("```go\nfunc Process(ctx context.Context, id string) error {\n\treturn nil\n}\n```\n\n")
		sb.WriteString("| Key | Value | Owner | Notes |\n| --- | --- | --- | --- |\n")
		for r := 0; r < 12; r++ {
			fmt.Fprintf(&sb, "| key_%d_%d | val_%d | ops | row description %d |\n", i, r, r*10, r)
		}
		sb.WriteString("\n")
	}
	return sb.String()
}

func BenchmarkTier0Parse_HTML(b *testing.B) {
	data := buildBenchHTML(12)
	req := ParseRequest{
		RelPath:  "reports/architecture.html",
		MimeType: "text/html",
		SHA256:   "deadbeef01",
		Data:     data,
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ir := extractHTMLIR(req, "prof-html")
		if len(ir.Blocks) == 0 {
			b.Fatal("expected blocks")
		}
	}
}

func BenchmarkTier0Parse_CSV(b *testing.B) {
	data := buildBenchCSV(500)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		md, err := extractDelimitedMarkdown("data/orders.csv", data, ',')
		if err != nil || len(md) == 0 {
			b.Fatalf("unexpected csv parse error: %v", err)
		}
	}
}

func BenchmarkTier0Parse_JSON(b *testing.B) {
	data := buildBenchJSON(200)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		md := extractJSONMarkdown("data/records.json", data)
		if len(md) == 0 {
			b.Fatal("expected markdown")
		}
	}
}

func BenchmarkTier0Parse_DOCX(b *testing.B) {
	data := buildBenchDOCX(120)
	req := ParseRequest{
		RelPath:  "docs/spec.docx",
		MimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		SHA256:   "deadbeef02",
		Data:     data,
	}
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ir, err := extractDOCXIR(ctx, req, "prof-docx")
		if err != nil || len(ir.Blocks) == 0 {
			b.Fatalf("unexpected docx error: %v", err)
		}
	}
}

func BenchmarkTier0Parse_PDFGarbleCheck(b *testing.B) {
	text := strings.Repeat("Quarterly financial report 2026: revenue grew 24.5% YoY. 季度财务报告显示核心指标稳健增长。\n", 200)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		garbled, _, _ := detectPDFTextGarbledOrUnreadable(text)
		if garbled {
			b.Fatal("expected readable text")
		}
	}
}

func BenchmarkChunkDocument_LargeMarkdown(b *testing.B) {
	md := buildBenchLargeMarkdown(40)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		chunks := ChunkMarkdown(md, "file-001", "docs/spec.md", defaultChunkMaxRunes)
		if len(chunks) == 0 {
			b.Fatal("expected chunks")
		}
	}
}

func BenchmarkChunkDocument_ContentHashDedup(b *testing.B) {
	tmpDir := b.TempDir()
	svc, err := NewRefineryService(RefineryConfig{DataDir: tmpDir})
	if err != nil {
		b.Fatal(err)
	}
	defer svc.Close()

	md := []byte(buildBenchLargeMarkdown(20))
	req := ParseRequest{
		SpaceSlug: "bench-space",
		RelPath:   "docs/large.md",
		MimeType:  "text/markdown",
		Data:      md,
	}
	ctx := context.Background()
	// Prime content-hash cache once.
	if _, err := svc.ExtractDocument(ctx, req, RefineOptions{}); err != nil {
		b.Fatal(err)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := svc.ExtractDocument(ctx, req, RefineOptions{})
		if err != nil || !res.CacheHit {
			b.Fatalf("expected cache hit, err=%v hit=%v", err, res != nil && res.CacheHit)
		}
	}
}
