package refinery

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	extcontracts "github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
)

type customExtParser struct {
	name string
	ext  string
	md   string
	err  error
}

func (p *customExtParser) Name() string { return p.name }
func (p *customExtParser) Supports(ext, _ string) bool {
	return strings.EqualFold(ext, p.ext)
}
func (p *customExtParser) Parse(_ context.Context, _ ParseRequest) (ParseResult, error) {
	if p.err != nil {
		return ParseResult{}, p.err
	}
	return ParseResult{Markdown: p.md}, nil
}

type fakeGatewayEmbedClient struct {
	fn func(ctx context.Context, req gateway.EmbedRequest) (gateway.EmbedResponse, error)
}

func (f *fakeGatewayEmbedClient) Embed(ctx context.Context, req gateway.EmbedRequest) (gateway.EmbedResponse, error) {
	return f.fn(ctx, req)
}

func buildMinimalPPTXWithTableAndNotes(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	writeEntry := func(name, body string) {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	writeEntry("ppt/slides/slide1.xml", `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody><a:p><a:r><a:t>Quarterly Review</a:t></a:r></a:p></p:txBody></p:sp>
    <p:graphicFrame><a:graphic><a:graphicData><a:tbl>
      <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>Value</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
      <a:tr><a:tc><a:txBody><a:p><a:r><a:t>ARR</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>$2.5M</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
    </a:tbl></a:graphicData></a:graphic></p:graphicFrame>
  </p:spTree></p:cSld>
</p:sld>`)
	writeEntry("ppt/notesSlides/notesSlide1.xml", `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
         xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody><a:p><a:r><a:t>Speaker note: emphasize growth.</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:notes>`)
	if err := zw.Close(); err != nil {
		t.Fatalf("close pptx zip: %v", err)
	}
	return buf.Bytes()
}

// TestRefineryCharacterizationAllBuiltinFormats pins the exact parsing, IR caching,
// chunking, status tracking, and GetRefinedFile contracts BEFORE Issue #7 splits
// ext-vfs and ext-refinery.
func TestRefineryCharacterizationAllBuiltinFormats(t *testing.T) {
	tk, vfs, _, slug := newIsolatedKBEnv(t)
	ctx := context.Background()
	ci := newStubChunkIndex()
	vfs.SetChunkIndex(ci)

	refinery, err := NewRefineryService(RefineryConfig{
		VFS:        vfs,
		EventBus:   tk.EventBus,
		ChunkIndex: ci,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer refinery.Close()

	// 1. CSV & TSV (normal + ragged + invalid quote fallback).
	if _, err := vfs.WriteFile(ctx, slug, "data/orders.csv", []byte("id,customer,total\n1,Acme,120.50\n2,Beta,88.00,extra\n"), "text/csv", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile csv: %v", err)
	}
	resCSV, err := refinery.RefineFileDetailed(ctx, slug, "data/orders.csv")
	if err != nil || resCSV.Engine != "builtin:csv" || !strings.Contains(resCSV.IR.RenderMarkdown(), "| id | customer | total |") {
		t.Fatalf("RefineFile csv = (%+v, %v)", resCSV, err)
	}

	if _, err := vfs.WriteFile(ctx, slug, "data/metrics.tsv", []byte("k\tv\nlat\t12ms\n"), "text/tab-separated-values", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile tsv: %v", err)
	}
	resTSV, err := refinery.RefineFileDetailed(ctx, slug, "data/metrics.tsv")
	if err != nil || resTSV.Engine != "builtin:csv" || !strings.Contains(resTSV.IR.RenderMarkdown(), "| k | v |") {
		t.Fatalf("RefineFile tsv = (%+v, %v)", resTSV, err)
	}

	// 2. JSON (valid pretty-print + invalid JSON raw fallback).
	if _, err := vfs.WriteFile(ctx, slug, "data/config.json", []byte(`{"env":"prod","replicas":3}`), "application/json", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile json: %v", err)
	}
	resJSON, err := refinery.RefineFileDetailed(ctx, slug, "data/config.json")
	if err != nil || resJSON.Engine != "builtin:json" || !strings.Contains(resJSON.IR.RenderMarkdown(), "```json") {
		t.Fatalf("RefineFile json = (%+v, %v)", resJSON, err)
	}
	if md := extractJSONMarkdown("broken.json", []byte("{not-json")); !strings.Contains(md, "{not-json") {
		t.Fatalf("extractJSONMarkdown fallback = %q", md)
	}

	// 3. Plain text / code / UTF-8 unknown ext / binary meta_only.
	if _, err := vfs.WriteFile(ctx, slug, "src/main.go", []byte("package main\nfunc main() {}\n"), "text/x-go", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile go: %v", err)
	}
	resGo, err := refinery.RefineFileDetailed(ctx, slug, "src/main.go")
	if err != nil || resGo.Engine != "builtin:text" {
		t.Fatalf("RefineFile go = (%+v, %v)", resGo, err)
	}

	if _, err := vfs.WriteFile(ctx, slug, "misc/notes.xyz", []byte("plain utf8 content in unknown extension"), "application/octet-stream", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile utf8: %v", err)
	}
	resUTF8, err := refinery.RefineFileDetailed(ctx, slug, "misc/notes.xyz")
	if err != nil || resUTF8.Engine != "builtin:utf8" {
		t.Fatalf("RefineFile utf8 = (%+v, %v)", resUTF8, err)
	}

	if _, err := vfs.WriteFile(ctx, slug, "misc/bin.dat", []byte{0x00, 0xff, 0xfe, 0x01}, "application/octet-stream", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile bin: %v", err)
	}
	resBin, err := refinery.RefineFileDetailed(ctx, slug, "misc/bin.dat")
	if err != nil || resBin.RefineryTier != RefineryTierMetaOnly {
		t.Fatalf("RefineFile bin = (%+v, %v)", resBin, err)
	}

	// 4. HTML with scripts/styles stripped & lists/headings preserved.
	htmlBody := `<html><head><style>body{color:red}</style><script>evil()</script></head>
<body><h1>Title</h1><p>Intro paragraph</p><ul><li>Item One</li><li>Item Two</li></ul><pre>code block</pre></body></html>`
	if _, err := vfs.WriteFile(ctx, slug, "web/doc.html", []byte(htmlBody), "text/html", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile html: %v", err)
	}
	resHTML, err := refinery.RefineFileDetailed(ctx, slug, "web/doc.html")
	if err != nil || resHTML.Engine != "builtin:html" || strings.Contains(resHTML.IR.RenderMarkdown(), "evil()") || !strings.Contains(resHTML.IR.RenderMarkdown(), "Title") {
		t.Fatalf("RefineFile html = (%+v, %v)", resHTML, err)
	}

	// 5. EML multipart with base64 & quoted-printable encodings.
	b64Part := base64.StdEncoding.EncodeToString([]byte("Decoded base64 email body text."))
	emlBody := strings.Join([]string{
		"From: alice@example.com",
		"To: bob@example.com",
		"Subject: Contract Update",
		"MIME-Version: 1.0",
		`Content-Type: multipart/alternative; boundary="bnd123"`,
		"",
		"--bnd123",
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: base64",
		"",
		b64Part,
		"--bnd123",
		"Content-Type: text/html; charset=utf-8",
		"Content-Transfer-Encoding: quoted-printable",
		"",
		"<p>Quoted=20Printable=20HTML</p>",
		"--bnd123--",
	}, "\r\n")
	if _, err := vfs.WriteFile(ctx, slug, "mail/update.eml", []byte(emlBody), "message/rfc822", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile eml: %v", err)
	}
	resEML, err := refinery.RefineFileDetailed(ctx, slug, "mail/update.eml")
	if err != nil || resEML.Engine != "builtin:eml" || !strings.Contains(resEML.IR.RenderMarkdown(), "Decoded base64 email body text") {
		t.Fatalf("RefineFile eml = (%+v, %v)", resEML, err)
	}
	if decoded := decodeTransferEncoding([]byte("Hello=20World"), "quoted-printable"); string(decoded) != "Hello World" {
		t.Fatalf("decodeTransferEncoding qp = %q", string(decoded))
	}

	// 6. PPTX with table + speaker notes (exercises extractDrawingMLContent table path + collapseInlineWhitespace).
	pptxBytes := buildMinimalPPTXWithTableAndNotes(t)
	if _, err := vfs.WriteFile(ctx, slug, "decks/q4.pptx", pptxBytes, "application/vnd.openxmlformats-officedocument.presentationml.presentation", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile pptx: %v", err)
	}
	resPPTX, err := refinery.RefineFileDetailed(ctx, slug, "decks/q4.pptx")
	if err != nil || resPPTX.Engine != "builtin:pptx" || !strings.Contains(resPPTX.IR.RenderMarkdown(), "ARR") || !strings.Contains(resPPTX.IR.RenderMarkdown(), "emphasize growth") {
		t.Fatalf("RefineFile pptx = (%+v, %v)", resPPTX, err)
	}
	if collapsed := collapseInlineWhitespace("  hello \t\n  world  "); collapsed != "hello world" {
		t.Fatalf("collapseInlineWhitespace = %q", collapsed)
	}

	// 7. MarkFileQueued, recordRefineryFailure, GetRefinedFile (markdown / ir / chunks), GetRefineryStatus.
	if err := refinery.MarkFileQueued(ctx, slug, "data/orders.csv", "job-42"); err != nil {
		t.Fatalf("MarkFileQueued: %v", err)
	}
	statusQueued, err := refinery.GetRefineryStatus(ctx, slug)
	if err != nil || statusQueued.Counts.Queued != 1 || statusQueued.SidecarConfigured {
		t.Fatalf("GetRefineryStatus queued = (%+v, %v)", statusQueued, err)
	}
	// Refine again so it's indexed, then inspect GetRefinedFile in all 3 formats.
	if _, err := refinery.RefineFileWithOptions(ctx, slug, "data/orders.csv", RefineOptions{Force: true, Tier: "tier2"}); err != nil {
		t.Fatalf("RefineFileWithOptions force tier2: %v", err)
	}
	viewMD, err := refinery.GetRefinedFile(ctx, slug, "data/orders.csv", "markdown")
	if err != nil || !strings.Contains(viewMD.Markdown, "Acme") || viewMD.RefineryStatus != RefineryStatusIndexed {
		t.Fatalf("GetRefinedFile(markdown) = (%+v, %v)", viewMD, err)
	}
	viewIR, err := refinery.GetRefinedFile(ctx, slug, "data/orders.csv", "ir")
	if err != nil || viewIR.IR == nil || len(viewIR.IR.Blocks) == 0 {
		t.Fatalf("GetRefinedFile(ir) = (%+v, %v)", viewIR, err)
	}
	viewChunks, err := refinery.GetRefinedFile(ctx, slug, "data/orders.csv", "chunks")
	if err != nil || len(viewChunks.Chunks) == 0 {
		t.Fatalf("GetRefinedFile(chunks) = (%+v, %v)", viewChunks, err)
	}

	// Record a >2000-char failure message and verify truncation + Failed status count.
	sfBin, _, err := vfs.ReadFile(ctx, slug, "misc/bin.dat")
	if err != nil || len(sfBin) == 0 {
		t.Fatalf("ReadFile bin.dat: %v", err)
	}
	_, metaBin, err := vfs.ReadFile(ctx, slug, "misc/bin.dat")
	if err != nil {
		t.Fatalf("ReadFile metaBin: %v", err)
	}
	refinery.recordRefineryFailure(ctx, metaBin.ID, errors.New(strings.Repeat("E", 2500)))
	statusFailed, err := refinery.GetRefineryStatus(ctx, slug)
	if err != nil || statusFailed.Counts.Failed != 1 {
		t.Fatalf("GetRefineryStatus failed = (%+v, %v)", statusFailed, err)
	}
	viewFailed, err := refinery.GetRefinedFile(ctx, slug, "misc/bin.dat", "markdown")
	if err != nil || viewFailed.RefineryStatus != RefineryStatusFailed || len(viewFailed.RefineryError) != 2000 {
		t.Fatalf("GetRefinedFile failed = (status=%q errLen=%d, err=%v)", viewFailed.RefineryStatus, len(viewFailed.RefineryError), err)
	}

	// Missing file returns kb.ErrFileNotFound.
	if _, err := refinery.GetRefinedFile(ctx, slug, "nope/missing.md", "markdown"); !errors.Is(err, kb.ErrFileNotFound) {
		t.Fatalf("GetRefinedFile missing = %v", err)
	}
}

func TestRefineryPluggableParserExternalClientAndHelpers(t *testing.T) {
	tk, vfs, _, slug := newIsolatedKBEnv(t)
	ctx := context.Background()
	ci := newStubChunkIndex()

	refinery, err := NewRefineryService(RefineryConfig{
		VFS:        vfs,
		ChunkIndex: ci,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer refinery.Close()

	// normalizeRequestedTier matrix.
	tierCases := map[string]string{
		"":              "auto",
		"auto":          "auto",
		"tier0":         RefineryTier0Builtin,
		"builtin":       RefineryTier0Builtin,
		"fast":          RefineryTier0Builtin,
		"tier1":         RefineryTier1Sidecar,
		"docling":       RefineryTier1Sidecar,
		"full":          RefineryTier1Sidecar,
		"tier2":         RefineryTier2VLM,
		"vlm":           RefineryTier2VLM,
		"somethingelse": "auto",
	}
	for in, want := range tierCases {
		if got := normalizeRequestedTier(in); got != want {
			t.Errorf("normalizeRequestedTier(%q) = %q, want %q", in, got, want)
		}
	}

	// splitOversizedBlock & formatVectorLiteral & cloneExtraMeta & locationAnchorsEqual.
	longBlock := strings.Repeat("alpha beta gamma delta ", 80)
	parts := splitOversizedBlock(longBlock, 120)
	if len(parts) < 5 {
		t.Fatalf("expected splitOversizedBlock to split into >=5 pieces, got %d", len(parts))
	}
	if lit, err := formatVectorLiteral([]float32{0.5, -1.25}); err != nil || lit != "[0.5,-1.25]" {
		t.Fatalf("formatVectorLiteral = (%q, %v)", lit, err)
	}
	cloned := cloneExtraMeta(map[string]any{"k": "v"})
	if cloned["k"] != "v" {
		t.Fatalf("cloneExtraMeta = %+v", cloned)
	}
	if !locationAnchorsEqual(AnchorMeta{Page: 2, Sheet: "S1"}, AnchorMeta{Page: 2, Sheet: "S1"}) {
		t.Fatal("locationAnchorsEqual should be true for matching anchors")
	}
	if locationAnchorsEqual(AnchorMeta{Page: 1}, AnchorMeta{Page: 2}) {
		t.Fatal("locationAnchorsEqual should be false for differing pages")
	}

	// RegisterParser + SetEmbedder.
	refinery.RegisterParser(nil) // safe no-op
	refinery.RegisterParser(&customExtParser{
		name: "my-custom-vlm",
		ext:  ".customdoc",
		md:   "# Custom Extracted\n\nBody extracted by pluggable parser.",
	})
	refinery.SetEmbedder(NewGatewayEmbedder(GatewayEmbedderConfig{}))

	if _, err := vfs.WriteFile(ctx, slug, "docs/sample.customdoc", []byte{0x01, 0x02, 0x00, 0x03}, "application/octet-stream", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile customdoc: %v", err)
	}
	resCustom, err := refinery.RefineFileDetailed(ctx, slug, "docs/sample.customdoc")
	if err != nil || resCustom.Engine != "my-custom-vlm" || resCustom.RefineryTier != RefineryTier1Sidecar {
		t.Fatalf("RefineFile custom parser = (%+v, %v)", resCustom, err)
	}

	// ExternalRefineryClient with mock sidecar server (HealthCheck, Endpoint, Name, Parse, Refine + anchors).
	sidecarSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"engine":      "docling",
			"page_count":  2,
			"ocr_applied": true,
			"markdown":    "# Page 1\n\nInvoice total is $999.\n\n# Page 2\n\nPayment terms net 30.",
			"anchors": []map[string]any{
				{"page": 1, "text": "Invoice total is $999", "bbox": []float64{0.1, 0.2, 0.5, 0.3}},
				{"page": 2, "text": "Payment terms net 30", "bbox": []float64{10, 20, 100, 40}, "page_width": 200, "page_height": 100},
			},
		})
	}))
	defer sidecarSrv.Close()

	extClient, err := NewExternalRefineryClient(ExternalRefineryConfig{
		BaseURL:              sidecarSrv.URL,
		Engine:               "docling",
		AllowPrivateLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewExternalRefineryClient: %v", err)
	}
	if extClient.Endpoint() == "" || extClient.Name() == "" {
		t.Fatalf("expected non-empty Endpoint/Name, got %q / %q", extClient.Endpoint(), extClient.Name())
	}
	if !extClient.HealthCheck(ctx) {
		t.Fatal("expected healthy mock sidecar")
	}
	// Exercise ExternalParser.Parse adapter on ExternalRefineryClient.
	parsedRes, err := extClient.Parse(ctx, ParseRequest{
		RelPath:  "scans/invoice.pdf",
		MimeType: "application/pdf",
		Data:     []byte("%PDF-1.4 dummy"),
	})
	if err != nil || !strings.Contains(parsedRes.Markdown, "Invoice total") {
		t.Fatalf("extClient.Parse = (%+v, %v)", parsedRes, err)
	}
	// Verify ExternalRefineryHTTPError.Unwrap & Error.
	wrapped := &ExternalRefineryHTTPError{StatusCode: 502, Body: "bad gateway"}
	if !errors.Is(wrapped, ErrExternalRefineryFailed) || wrapped.Unwrap() != ErrExternalRefineryFailed || !strings.Contains(wrapped.Error(), "502") {
		t.Fatalf("ExternalRefineryHTTPError broken: %v", wrapped)
	}
	wrappedEmpty := &ExternalRefineryHTTPError{StatusCode: 503}
	if !strings.Contains(wrappedEmpty.Error(), "503") {
		t.Fatalf("ExternalRefineryHTTPError empty body: %v", wrappedEmpty)
	}

	// Wire sidecar via WithExternalClient and verify GetRefineryStatus + Tier 1 Refine.
	refinery.WithExternalClient(extClient)
	st, err := refinery.GetRefineryStatus(ctx, slug)
	if err != nil || !st.SidecarConfigured || !st.SidecarHealthy {
		t.Fatalf("GetRefineryStatus with sidecar = (%+v, %v)", st, err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "scans/invoice.pdf", []byte("%PDF-1.4\n"), "application/pdf", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile pdf: %v", err)
	}
	resSidecar, err := refinery.RefineFileWithOptions(ctx, slug, "scans/invoice.pdf", RefineOptions{Tier: "tier1", OCR: true})
	if err != nil || resSidecar.RefineryTier != RefineryTier1Sidecar || resSidecar.Engine != "docling" || !resSidecar.OCRApplied {
		t.Fatalf("RefineFileWithOptions tier1 = (%+v, %v)", resSidecar, err)
	}

	// Verify failing sidecar degrades gracefully to Tier 0 builtin with Fallback=true!
	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer badSrv.Close()
	badClient, err := NewExternalRefineryClient(ExternalRefineryConfig{
		BaseURL:              badSrv.URL,
		Engine:               "docling",
		AllowPrivateLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewExternalRefineryClient bad: %v", err)
	}
	refinery.WithExternalClient(badClient)
	resFallback, err := refinery.RefineFileWithOptions(ctx, slug, "scans/invoice.pdf", RefineOptions{Force: true})
	if err != nil || !resFallback.Fallback || resFallback.FallbackReason == "" {
		t.Fatalf("expected graceful fallback on failing sidecar, got (%+v, %v)", resFallback, err)
	}
}

func TestEmbedderCharacterization(t *testing.T) {
	// Nil receiver defaults.
	var nilEmb *GatewayEmbedder
	if nilEmb.Model() != defaultEmbedModelPlaceholder || nilEmb.Dim() != defaultEmbedDimPlaceholder {
		t.Fatalf("nil embedder Model/Dim = (%q, %d)", nilEmb.Model(), nilEmb.Dim())
	}
	if vecs, err := nilEmb.Embed(context.Background(), []string{"hello"}); err != nil || len(vecs) != 1 || vecs[0] != nil {
		t.Fatalf("nil embedder Embed = (%v, %v)", vecs, err)
	}
	if _, _, _, ok := nilEmb.EmbedQuery(context.Background(), "org1", "sp1", "q"); ok {
		t.Fatal("nil embedder EmbedQuery should return ok=false")
	}

	// WithEmbedScope(nil, ...) safety.
	scCtx := WithEmbedScope(nil, " org-1 ", " sp-1 ")
	var capturedReqs []gateway.EmbedRequest
	emb := NewGatewayEmbedder(GatewayEmbedderConfig{
		Client: &fakeGatewayEmbedClient{
			fn: func(_ context.Context, req gateway.EmbedRequest) (gateway.EmbedResponse, error) {
				capturedReqs = append(capturedReqs, req)
				out := make([][]float32, len(req.Texts))
				for i := range req.Texts {
					out[i] = []float32{0.1, 0.2, 0.3, 0.4}
				}
				return gateway.EmbedResponse{Model: "text-embedding-3-small", Dim: 4, Embeddings: out}, nil
			},
		},
		BatchSize: 2,
		OrgIDResolver: func(context.Context) string {
			return "resolved-org"
		},
	})

	// Empty texts.
	if vecs, err := emb.Embed(scCtx, nil); err != nil || len(vecs) != 0 {
		t.Fatalf("Embed(nil) = (%v, %v)", vecs, err)
	}
	// Canceled ctx.
	cCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := emb.Embed(cCtx, []string{"a"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("Embed(canceled) = %v", err)
	}

	// Multi-batching (3 texts with BatchSize=2 -> 2 upstream calls).
	vecs, err := emb.Embed(scCtx, []string{"t1", "t2", "t3"})
	if err != nil || len(vecs) != 3 || len(capturedReqs) != 2 {
		t.Fatalf("Embed batched = (len=%d, calls=%d, err=%v)", len(vecs), len(capturedReqs), err)
	}
	if capturedReqs[0].OrgID != "org-1" || capturedReqs[0].SpaceID != "sp-1" {
		t.Fatalf("scope not propagated: %+v", capturedReqs[0])
	}
	if emb.Model() != "text-embedding-3-small" || emb.Dim() != 4 {
		t.Fatalf("recorded metadata mismatch: model=%q dim=%d", emb.Model(), emb.Dim())
	}

	// OrgIDResolver fallback when ctx has no scope and DefaultOrgID is empty.
	capturedReqs = nil
	if _, err := emb.Embed(context.Background(), []string{"x"}); err != nil {
		t.Fatalf("Embed resolver fallback: %v", err)
	}
	if capturedReqs[0].OrgID != "resolved-org" {
		t.Fatalf("expected OrgIDResolver fallback 'resolved-org', got %q", capturedReqs[0].OrgID)
	}

	// EmbedQuery happy path & empty query.
	if _, _, _, ok := emb.EmbedQuery(context.Background(), "org-1", "sp-1", "   "); ok {
		t.Fatal("EmbedQuery empty query should return ok=false")
	}
	vec, model, dim, ok := emb.EmbedQuery(context.Background(), "org-1", "sp-1", "find invoice")
	if !ok || len(vec) != 4 || model != "text-embedding-3-small" || dim != 4 {
		t.Fatalf("EmbedQuery = (len=%d, model=%q, dim=%d, ok=%v)", len(vec), model, dim, ok)
	}

	// Strict mode (BestEffort=false) vs BestEffort=true on upstream errors & length mismatch.
	strict := false
	strictErrEmb := NewGatewayEmbedder(GatewayEmbedderConfig{
		BestEffort: &strict,
		Client: &fakeGatewayEmbedClient{
			fn: func(context.Context, gateway.EmbedRequest) (gateway.EmbedResponse, error) {
				return gateway.EmbedResponse{}, errors.New("upstream 500")
			},
		},
	})
	if _, err := strictErrEmb.Embed(context.Background(), []string{"a"}); err == nil {
		t.Fatal("expected error in strict mode on upstream 500")
	}
	strictMismatchEmb := NewGatewayEmbedder(GatewayEmbedderConfig{
		BestEffort: &strict,
		Client: &fakeGatewayEmbedClient{
			fn: func(context.Context, gateway.EmbedRequest) (gateway.EmbedResponse, error) {
				return gateway.EmbedResponse{Model: "m", Dim: 2, Embeddings: [][]float32{}}, nil
			},
		},
	})
	if _, err := strictMismatchEmb.Embed(context.Background(), []string{"a"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on length mismatch in strict mode, got %v", err)
	}
	// Gateway ErrNoUsableModel degrades cleanly even in strict mode.
	noModelEmb := NewGatewayEmbedder(GatewayEmbedderConfig{
		BestEffort: &strict,
		Client: &fakeGatewayEmbedClient{
			fn: func(context.Context, gateway.EmbedRequest) (gateway.EmbedResponse, error) {
				return gateway.EmbedResponse{}, gateway.ErrNoUsableModel
			},
		},
	})
	if vecs, err := noModelEmb.Embed(context.Background(), []string{"a"}); err != nil || len(vecs) != 1 || vecs[0] != nil {
		t.Fatalf("ErrNoUsableModel should degrade cleanly, got (%v, %v)", vecs, err)
	}
}

func TestSearchServiceNativeFallbackAndDelegation(t *testing.T) {
	tk, vfs, spaceID, slug := newIsolatedKBEnv(t)
	ctx := context.Background()

	// Seed a file + a second isolated space to prove permission-first isolation.
	spOther := tk.CreateSpace(t, "kb-other-"+uuid.NewString()[:6], "Other Space")
	if _, err := vfs.WriteFile(ctx, slug, "reports/q4-revenue.md", []byte("# Q4"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile sp1: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, spOther.Slug, "reports/q4-secret.md", []byte("# Secret"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile sp2: %v", err)
	}

	// Pure native VFS mode (no ChunkIndexStore).
	searchSvc := kb.NewSearchService(tk.Pool)
	_ = searchSvc.HasPGVector(ctx) // exercises pool probe + cached state
	searchSvc.SetPGVectorAvailable(true)
	if !searchSvc.HasPGVector(ctx) {
		t.Fatal("expected HasPGVector=true after override")
	}
	searchSvc.SetPGVectorAvailable(false)
	if searchSvc.HasPGVector(ctx) {
		t.Fatal("expected HasPGVector=false after override")
	}

	// Native fallback searches space_files.rel_path ILIKE and enforces AllowedSpaceIDs!
	hits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{spaceID},
		Query:           "q4-",
		TopK:            10,
	})
	if err != nil || len(hits) != 1 || hits[0].SpaceID != spaceID || hits[0].HeadingPath != "reports/q4-revenue.md" {
		t.Fatalf("native Search = (%+v, %v)", hits, err)
	}
	// Non-VFS provider filter returns empty in native mode.
	nonVFSHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{spaceID},
		SourceProviders: []string{"git", "git", " "},
		Query:           "q4-",
	})
	if err != nil || len(nonVFSHits) != 0 {
		t.Fatalf("native Search non-VFS provider = (%+v, %v)", nonVFSHits, err)
	}
	// Empty query returns empty slice.
	emptyHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{spaceID},
		Query:           "   ",
	})
	if err != nil || len(emptyHits) != 0 {
		t.Fatalf("native Search empty query = (%+v, %v)", emptyHits, err)
	}
	// EnsureHNSWIndex no-op when no ChunkIndexStore.
	if err := searchSvc.EnsureHNSWIndex(ctx, "idx_test", "m", 4, nil); err != nil {
		t.Fatalf("EnsureHNSWIndex no-op: %v", err)
	}

	// Attach ChunkIndexStore via SetChunkIndex and test delegation + buildSnippet + EnsureHNSWIndex with Admission.
	ci := newStubChunkIndex()
	ci.hasPGVector = true
	longContent := strings.Repeat("filler words before target section ", 20) +
		"CRITICAL_NEEDLE_TERM appears right here in the middle of a long document " +
		strings.Repeat("trailing context words after match ", 20)
	ci.searchHits = []extcontracts.ChunkSearchHit{
		{
			ID:             uuid.NewString(),
			SpaceID:        spaceID,
			SourceProvider: SourceProviderVFS,
			SourceKind:     SourceKindFile,
			SourceURI:      "fdb://" + slug + "/vfs/file/1",
			HeadingPath:    "Section 2",
			Content:        longContent,
			Score:          0.95,
		},
	}
	searchSvc.SetChunkIndex(ci)
	delegated, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{spaceID},
		Query:           "CRITICAL_NEEDLE_TERM",
		TopK:            200, // exercises MaxSearchTopK clamping
	})
	if err != nil || len(delegated) != 1 || !strings.Contains(delegated[0].Snippet, "CRITICAL_NEEDLE_TERM") {
		t.Fatalf("delegated Search = (%+v, %v)", delegated, err)
	}
	if !strings.HasPrefix(delegated[0].Snippet, "…") {
		t.Fatalf("expected centered snippet with leading ellipsis, got %q", delegated[0].Snippet)
	}

	// EnsureHNSWIndex with memory.Admission lease.
	adm := memory.NewAdmission(memory.Config{TotalBudgetMB: 512})
	if err := searchSvc.EnsureHNSWIndex(ctx, "idx_hnsw_test", "text-embedding-3-small", 4, adm); err != nil {
		t.Fatalf("EnsureHNSWIndex with admission: %v", err)
	}
	if len(ci.hnswCalls) != 1 {
		t.Fatalf("expected 1 EnsureHNSWIndex delegation call, got %d", len(ci.hnswCalls))
	}

	// Nil receiver safety.
	var nilSearch *kb.SearchService
	nilSearch.SetChunkIndex(ci)
	nilSearch.SetPGVectorAvailable(true)
	if nilSearch.HasPGVector(ctx) {
		t.Fatal("nil SearchService HasPGVector must be false")
	}
}

func TestRefineryClientAndTier0HelperEdgeCases(t *testing.T) {
	// matchAnchorChunkIndex across all 4 matching branches + empty slice.
	if got := matchAnchorChunkIndex(nil, SourceAnchor{Snippet: "x"}); got != -1 {
		t.Fatalf("matchAnchorChunkIndex(nil) = %d, want -1", got)
	}
	chunks := []DocumentChunk{
		{ChunkIndex: 0, HeadingPath: "Summary", Content: "Overview of annual results", AnchorMeta: AnchorMeta{Sheet: "Overview"}},
		{ChunkIndex: 1, HeadingPath: "Pricing / Q4", Content: "Unit cost is $14.50 per SKU", AnchorMeta: AnchorMeta{Sheet: "Prices"}},
	}
	if got := matchAnchorChunkIndex(chunks, SourceAnchor{ChunkIndex: 1, Snippet: "14.50"}); got != 1 {
		t.Fatalf("exact chunk+snippet match = %d, want 1", got)
	}
	if got := matchAnchorChunkIndex(chunks, SourceAnchor{ChunkIndex: 0, Snippet: "Unit cost"}); got != 1 {
		t.Fatalf("snippet search match = %d, want 1", got)
	}
	if got := matchAnchorChunkIndex(chunks, SourceAnchor{ChunkIndex: -1, Sheet: "Prices"}); got != 1 {
		t.Fatalf("sheet search match = %d, want 1", got)
	}
	if got := matchAnchorChunkIndex(chunks, SourceAnchor{ChunkIndex: 1, Snippet: "unmatched"}); got != 1 {
		t.Fatalf("fallback valid ChunkIndex = %d, want 1", got)
	}
	if got := matchAnchorChunkIndex(chunks, SourceAnchor{ChunkIndex: 99, Snippet: "unmatched"}); got != 0 {
		t.Fatalf("fallback index 0 = %d, want 0", got)
	}

	// clamp01 & normalizeRefineryEngine & Supports.
	if clamp01(-0.5) != 0 || clamp01(1.5) != 1 || clamp01(0.42) != 0.42 {
		t.Fatal("clamp01 mismatch")
	}
	for in, want := range map[string]string{
		"docling":    RefineryEngineDocling,
		"markitdown": RefineryEngineMarkItDown,
		"":           RefineryEngineAuto,
	} {
		if got, err := normalizeRefineryEngine(in); err != nil || got != want {
			t.Errorf("normalizeRefineryEngine(%q) = (%q, %v), want %q", in, got, err, want)
		}
	}
	if _, err := normalizeRefineryEngine("unsupported-engine"); !errors.Is(err, ErrInvalidInput) {
		t.Errorf("normalizeRefineryEngine(unsupported) = %v, want ErrInvalidInput", err)
	}
	c, err := NewExternalRefineryClient(ExternalRefineryConfig{
		BaseURL:              "http://127.0.0.1:19999",
		Engine:               "markitdown",
		AllowPrivateLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewExternalRefineryClient: %v", err)
	}
	if !c.Supports(".pdf", "application/pdf") || !c.Supports(".docx", "") || !c.Supports("", "image/png") || c.Supports(".txt", "text/plain") {
		t.Fatal("Supports matrix mismatch")
	}
	var nilClient *ExternalRefineryClient
	if nilClient.Endpoint() != "" || nilClient.Engine() != "" || nilClient.Name() != "external-refinery" || nilClient.Supports(".pdf", "application/pdf") || nilClient.HealthCheck(context.Background()) {
		t.Fatal("nil ExternalRefineryClient defaults mismatch")
	}

	// HealthCheck fallback: /health -> 404, /healthz -> 200 (with APIKey headers), plus 503 failure.
	var sawAPIKey string
	hzSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.URL.Path == "/healthz" {
			sawAPIKey = r.Header.Get("X-API-Key")
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer hzSrv.Close()
	hzClient, err := NewExternalRefineryClient(ExternalRefineryConfig{
		BaseURL:              hzSrv.URL,
		APIKey:               "secret-key-1",
		Engine:               "docling",
		AllowPrivateLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewExternalRefineryClient hz: %v", err)
	}
	if !hzClient.HealthCheck(context.Background()) || sawAPIKey != "secret-key-1" {
		t.Fatalf("HealthCheck /healthz fallback failed (sawAPIKey=%q)", sawAPIKey)
	}
	failHzSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer failHzSrv.Close()
	failHzClient, _ := NewExternalRefineryClient(ExternalRefineryConfig{
		BaseURL:              failHzSrv.URL,
		AllowPrivateLoopback: true,
	})
	if failHzClient.HealthCheck(context.Background()) {
		t.Fatal("HealthCheck should return false on 503")
	}

	// CanonicalIR: RenderMarkdown with all anchor kinds, ChunkCanonicalIR with code fence + big table + oversized paragraph.
	bigTable := strings.Builder{}
	bigTable.WriteString("| Col1 | Col2 |\n| --- | --- |\n")
	for i := 0; i < 25; i++ {
		bigTable.WriteString("| row-val-alpha-beta-gamma | row-val-delta-epsilon-zeta |\n")
	}
	mdRich := "# Top\n\n<!-- anchor: page=1, slide=2, sheet=\"S1\" -->\n\n```go\nfunc foo() int {\n\treturn 42\n}\n```\n\n## Table Section\n\n" +
		bigTable.String() + "\n## Long Para\n\n" + strings.Repeat("sentence words here and there. ", 40)
	richIR := BuildCanonicalIRFromMarkdown(mdRich, IRDocMeta{RelPath: "rich.md", Tier: RefineryTier0Builtin, Engine: "builtin:text"})
	rendered := richIR.RenderMarkdown()
	if !strings.Contains(rendered, "func foo()") || !strings.Contains(rendered, "| Col1 | Col2 |") {
		t.Fatalf("RenderMarkdown missing expected blocks: %q", rendered)
	}
	irChunks := ChunkCanonicalIR(richIR, "file-1", "rich.md", 220)
	if len(irChunks) < 4 {
		t.Fatalf("expected ChunkCanonicalIR to produce >=4 chunks across code/table/para, got %d", len(irChunks))
	}
	// Verify formatAnchorComment & ComputeProfileHash variations.
	if ac := formatAnchorComment(AnchorMeta{Page: 3, Sheet: "Data", Slide: 4, BBox: []float64{0.1, 0.2, 0.3, 0.4}, Time: "00:01:23"}); !strings.Contains(ac, "page=3") || !strings.Contains(ac, "slide=4") {
		t.Fatalf("formatAnchorComment = %q", ac)
	}
	h1 := ComputeProfileHash(RefineryTier0Builtin, "builtin:pdf", false)
	h2 := ComputeProfileHash(RefineryTier1Sidecar, "docling", true)
	if h1 == "" || h2 == "" || h1 == h2 {
		t.Fatalf("ComputeProfileHash mismatch: %q vs %q", h1, h2)
	}

	// extractPDFIR error/corrupt PDF path.
	if _, _, err := extractPDFIR(context.Background(), ParseRequest{RelPath: "bad.pdf", Data: []byte("not-a-pdf")}, "p1"); err == nil {
		t.Fatal("expected extractPDFIR to fail on corrupt PDF bytes")
	}

	// docxStyleHeadingLevel + extractHTMLToMarkdown rich HTML elements + splitOversizedBlock hard-wrap.
	for style, want := range map[string]int{
		"Title": 1, "Heading1": 1, "Heading 2": 2, "heading3": 3, "Heading6": 6, "Normal": 0, "": 0,
	} {
		if got := docxStyleHeadingLevel(style); got != want {
			t.Errorf("docxStyleHeadingLevel(%q) = %d, want %d", style, got, want)
		}
	}
	richHTML := `<!doctype html><html><body>
		<h2>Section</h2><h3>Sub</h3><h4>Detail</h4>
		<blockquote>Quoted note</blockquote>
		<ol><li>First</li><li>Second</li></ol>
		<p>Line1<br/>Line2</p><hr/>
		<table><tr><th>ColA</th><th>ColB</th></tr><tr><td>1</td><td>2</td></tr></table>
	</body></html>`
	mdHTML := extractHTMLToMarkdown(richHTML)
	if !strings.Contains(mdHTML, "## Section") || !strings.Contains(mdHTML, "First") || !strings.Contains(mdHTML, "ColA") {
		t.Fatalf("extractHTMLToMarkdown = %q", mdHTML)
	}
	// Hard-split a single unbroken 500-rune token.
	hardParts := splitOversizedBlock(strings.Repeat("X", 500), 120)
	if len(hardParts) < 4 {
		t.Fatalf("expected >=4 hard-split parts, got %d", len(hardParts))
	}
}

func TestRefineryExternalPayloadsDOCXAndFallbackViews(t *testing.T) {
	// 1. parseExternalRefinePayload across content-types & JSON shapes (text/markdown, Docling document.md_content, MarkItDown text_content, invalid JSON).
	r1, err := parseExternalRefinePayload("text/markdown; charset=utf-8", []byte("# Plain MD\n\nBody"), "markitdown")
	if err != nil || !strings.Contains(r1.Markdown, "Plain MD") {
		t.Fatalf("parseExternalRefinePayload text/markdown = (%+v, %v)", r1, err)
	}
	doclingBody := `{"document":{"md_content":"# Docling Out\n\nClause 1","pages":{"1":{"size":{"width":612,"height":792}}}},"page_count":1,"ocr_applied":true}`
	r2, err := parseExternalRefinePayload("application/json", []byte(doclingBody), "docling")
	if err != nil || !strings.Contains(r2.Markdown, "Docling Out") || r2.Engine != "docling" {
		t.Fatalf("parseExternalRefinePayload docling = (%+v, %v)", r2, err)
	}
	markBody := `{"text_content":"# MarkItDown Out\n\nLine 2"}`
	r3, err := parseExternalRefinePayload("application/json", []byte(markBody), "markitdown")
	if err != nil || !strings.Contains(r3.Markdown, "MarkItDown Out") {
		t.Fatalf("parseExternalRefinePayload markitdown = (%+v, %v)", r3, err)
	}
	if _, err := parseExternalRefinePayload("application/json", []byte(`{invalid-json`), "docling"); err == nil {
		t.Fatal("expected error on invalid JSON payload")
	}

	// 2. parseAndNormalizeBBox & normalizeBBoxCoords across pixel/normalized/slice/map inputs.
	if b := parseAndNormalizeBBox(json.RawMessage(`[10.0, 20.0, 100.0, 200.0]`), 200, 400); b[0] <= 0 || b[2] > 1 {
		t.Fatalf("parseAndNormalizeBBox pixel slice = %v", b)
	}
	if b := parseAndNormalizeBBox(json.RawMessage(`{"l": 0.1, "t": 0.2, "r": 0.8, "b": 0.9}`), 0, 0); b[0] != 0.1 {
		t.Fatalf("parseAndNormalizeBBox map = %v", b)
	}
	if b := parseAndNormalizeBBox(json.RawMessage(`"invalid"`), 0, 0); b != ([4]float64{}) {
		t.Fatalf("parseAndNormalizeBBox invalid should return zero bbox, got %v", b)
	}

	// 3. extractDOCXIR with headings, paragraphs, and table + invalid zip error.
	var docxBuf bytes.Buffer
	zw := zip.NewWriter(&docxBuf)
	w, err := zw.Create("word/document.xml")
	if err != nil {
		t.Fatalf("docx zip create: %v", err)
	}
	_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Master Agreement</w:t></w:r></w:p>
    <w:p><w:r><w:t>All deliveries must comply with ISO-9001.</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Price</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>Bolt</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$0.50</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`))
	_ = zw.Close()

	docxIR, err := extractDOCXIR(context.Background(), ParseRequest{RelPath: "legal/msa.docx", Data: docxBuf.Bytes()}, "prof1")
	if err != nil || !strings.Contains(docxIR.RenderMarkdown(), "Master Agreement") || !strings.Contains(docxIR.RenderMarkdown(), "Bolt") {
		t.Fatalf("extractDOCXIR = (%+v, %v)", docxIR, err)
	}
	if _, err := extractDOCXIR(context.Background(), ParseRequest{RelPath: "bad.docx", Data: []byte("not-a-zip")}, "prof1"); err == nil {
		t.Fatal("expected error for invalid docx zip")
	}

	// 4. GetRefinedFile with nil ChunkIndexStore (exercises markdown chunk fallback + IR rebuild from markdown).
	tk, vfs, _, slug := newIsolatedKBEnv(t)
	ctx := context.Background()
	refNoCI, err := NewRefineryService(RefineryConfig{
		VFS: vfs,
	})
	if err != nil {
		t.Fatalf("NewRefineryService no-ci: %v", err)
	}
	defer refNoCI.Close()

	if _, err := vfs.WriteFile(ctx, slug, "legal/msa.docx", docxBuf.Bytes(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile docx: %v", err)
	}
	if _, err := refNoCI.RefineFile(ctx, slug, "legal/msa.docx"); err != nil {
		t.Fatalf("RefineFile docx: %v", err)
	}
	chunksView, err := refNoCI.GetRefinedFile(ctx, slug, "legal/msa.docx", "chunks")
	if err != nil || len(chunksView.Chunks) == 0 {
		t.Fatalf("GetRefinedFile(chunks, no-ci fallback) = (%+v, %v)", chunksView, err)
	}
	irView, err := refNoCI.GetRefinedFile(ctx, slug, "legal/msa.docx", "ir")
	if err != nil || irView.IR == nil {
		t.Fatalf("GetRefinedFile(ir) = (%+v, %v)", irView, err)
	}
}
