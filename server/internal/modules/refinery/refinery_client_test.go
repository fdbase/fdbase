package refinery

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestValidateExternalRefineryURLSSRFGuard(t *testing.T) {
	cases := []struct {
		name                 string
		rawURL               string
		allowPrivateLoopback bool
		wantErr              bool
	}{
		{"empty url", "", false, true},
		{"file scheme", "file:///etc/passwd", true, true},
		{"ftp scheme", "ftp://example.com/doc", true, true},
		{"userinfo in url", "https://admin:secret@docling.example.com", false, true},
		{"aws metadata default", "http://169.254.169.254/latest/meta-data/", false, true},
		{"aws metadata even with allow loopback", "http://169.254.169.254/latest/meta-data/", true, true},
		{"gcp metadata hostname", "http://metadata.google.internal/computeMetadata/v1/", true, true},
		{"aliyun metadata ip", "http://100.100.100.200/latest/meta-data/", true, true},
		{"unspecified ip", "http://0.0.0.0:5001", true, true},
		{"loopback rejected by default", "http://127.0.0.1:5001", false, true},
		{"localhost rejected by default", "http://localhost:5001", false, true},
		{"ipv6 loopback rejected by default", "http://[::1]:5001", false, true},
		{"private rfc1918 rejected by default", "http://10.0.0.8:5001", false, true},
		{"loopback allowed when explicitly enabled", "http://127.0.0.1:5001", true, false},
		{"private docker ip allowed when explicitly enabled", "http://172.18.0.5:5001/v1/convert/file", true, false},
		{"public https allowed", "https://refinery.example.com/v1/convert/file", false, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ValidateExternalRefineryURL(tc.rawURL, tc.allowPrivateLoopback)
			if tc.wantErr && err == nil {
				t.Fatalf("expected error for %q (allowPrivate=%v), got nil", tc.rawURL, tc.allowPrivateLoopback)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("expected valid URL for %q (allowPrivate=%v), got err: %v", tc.rawURL, tc.allowPrivateLoopback, err)
			}
			if tc.wantErr && !errors.Is(err, ErrUnsafeRefineryURL) {
				t.Fatalf("expected ErrUnsafeRefineryURL, got %v", err)
			}
		})
	}
}

func TestExternalRefineryClientDoclingNativeAndRedirectBlock(t *testing.T) {
	t.Run("native docling serve json_content bottomleft bbox normalization", func(t *testing.T) {
		var gotAuth, gotEngine, gotFilename string
		var gotToFormats []string
		var gotPayload []byte

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			if r.URL.Path != "/v1/convert/file" {
				http.Error(w, "unexpected path "+r.URL.Path, http.StatusNotFound)
				return
			}
			gotAuth = r.Header.Get("Authorization")
			if err := r.ParseMultipartForm(8 << 20); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			gotEngine = r.FormValue("engine")
			gotToFormats = append([]string(nil), r.MultipartForm.Value["to_formats"]...)
			f, hdr, err := r.FormFile("files")
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			defer f.Close()
			gotFilename = hdr.Filename
			gotPayload, _ = io.ReadAll(f)

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "success",
				"document": map[string]any{
					"md_content": "# Marine Export Invoice\n\nTotal FOB Shanghai: 48,000 USD for SolarPump-X2.",
					"json_content": map[string]any{
						"pages": map[string]any{
							"2": map[string]any{
								"size": map[string]any{"width": 500.0, "height": 1000.0},
							},
						},
						"texts": []map[string]any{
							{
								"text": "Total FOB Shanghai: 48,000 USD for SolarPump-X2.",
								"prov": []map[string]any{
									{
										"page_no": 2,
										"bbox": map[string]any{
											"l":            60.0,  // 60/500 = 0.12
											"t":            660.0, // (1000-660)/1000 = 0.34
											"r":            440.0, // 440/500 = 0.88
											"b":            540.0, // (1000-540)/1000 = 0.46
											"coord_origin": "BOTTOMLEFT",
										},
									},
								},
							},
						},
					},
				},
			})
		}))
		defer srv.Close()

		client, err := NewExternalRefineryClient(ExternalRefineryConfig{
			BaseURL:              srv.URL,
			APIKey:               "docling-secret-key",
			Engine:               RefineryEngineDocling,
			Timeout:              5 * time.Second,
			AllowPrivateLoopback: true,
		})
		if err != nil {
			t.Fatalf("NewExternalRefineryClient: %v", err)
		}

		res, err := client.Refine(context.Background(), ParseRequest{
			RelPath:  "invoices/export-2026.pdf",
			MimeType: "application/pdf",
			Data:     []byte("%PDF-1.7 test-bytes"),
		})
		if err != nil {
			t.Fatalf("Refine: %v", err)
		}
		if gotAuth != "Bearer docling-secret-key" || gotEngine != "docling" || gotFilename != "export-2026.pdf" {
			t.Fatalf("unexpected multipart metadata: auth=%q engine=%q filename=%q", gotAuth, gotEngine, gotFilename)
		}
		if strings.Join(gotToFormats, ",") != "md,json" {
			t.Fatalf("expected to_formats=[md json], got %v", gotToFormats)
		}
		if string(gotPayload) != "%PDF-1.7 test-bytes" {
			t.Fatalf("uploaded payload mismatch: %q", string(gotPayload))
		}
		if res.Engine != "docling" || len(res.Anchors) != 1 {
			t.Fatalf("unexpected ExternalRefineResponse: %+v", res)
		}
		got := res.Anchors[0]
		wantBBox := [4]float64{0.12, 0.34, 0.88, 0.46}
		if got.Page != 2 || !bboxAlmostEqual(got.BBox, wantBBox) {
			t.Fatalf("expected page=2 bbox=%v, got page=%d bbox=%v", wantBBox, got.Page, got.BBox)
		}
	})

	t.Run("redirect blocked against SSRF", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusFound)
		}))
		defer srv.Close()

		client, err := NewExternalRefineryClient(ExternalRefineryConfig{
			BaseURL:              srv.URL,
			Engine:               RefineryEngineAuto,
			Timeout:              3 * time.Second,
			AllowPrivateLoopback: true,
		})
		if err != nil {
			t.Fatalf("NewExternalRefineryClient: %v", err)
		}
		_, err = client.Refine(context.Background(), ParseRequest{
			RelPath:  "doc.pdf",
			MimeType: "application/pdf",
			Data:     []byte("%PDF-1.7 redirect-test"),
		})
		if err == nil || !errors.Is(err, ErrExternalRefineryFailed) {
			t.Fatalf("expected redirect to fail with ErrExternalRefineryFailed, got %v", err)
		}
	})

	t.Run("kreuzberg multipart /extract JSON array and X-API-Key + /healthz fallback", func(t *testing.T) {
		var gotAuth, gotAPIKey, gotPath, gotConfig string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/health" {
				http.NotFound(w, r)
				return
			}
			if r.URL.Path == "/healthz" {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
				return
			}
			gotPath = r.URL.Path
			gotAuth = r.Header.Get("Authorization")
			gotAPIKey = r.Header.Get("X-API-Key")
			if err := r.ParseMultipartForm(8 << 20); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			gotConfig = r.FormValue("config")
			f, _, err := r.FormFile("files")
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_ = f.Close()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"content":   "# Kreuzberg Extracted Spec\n\nNet 30 FOB Shenzhen.",
					"mime_type": "application/pdf",
					"metadata":  map[string]any{"page_count": 3},
					"tables": []map[string]any{
						{"markdown": "| SKU | Price |\n|---|---|\n| X1 | 100 |", "page_number": 2},
					},
				},
			})
		}))
		defer srv.Close()

		client, err := NewExternalRefineryClient(ExternalRefineryConfig{
			BaseURL:              srv.URL,
			APIKey:               "kz-secret-key",
			Engine:               RefineryEngineKreuzberg,
			Timeout:              5 * time.Second,
			AllowPrivateLoopback: true,
		})
		if err != nil {
			t.Fatalf("NewExternalRefineryClient(kreuzberg): %v", err)
		}
		if !client.HealthCheck(context.Background()) {
			t.Fatalf("expected HealthCheck to fall back from /health (404) to /healthz (200)")
		}
		res, err := client.Refine(context.Background(), ParseRequest{
			RelPath:  "docs/spec.pdf",
			MimeType: "application/pdf",
			Data:     []byte("%PDF-1.7 kreuzberg-bytes"),
			ForceOCR: true,
		})
		if err != nil {
			t.Fatalf("Refine(kreuzberg): %v", err)
		}
		if gotPath != "/extract" || gotAuth != "Bearer kz-secret-key" || gotAPIKey != "kz-secret-key" {
			t.Fatalf("unexpected kreuzberg request: path=%q auth=%q x-api-key=%q", gotPath, gotAuth, gotAPIKey)
		}
		if !strings.Contains(gotConfig, `"force_ocr":true`) {
			t.Fatalf("expected force_ocr config field, got %q", gotConfig)
		}
		if res.Engine != RefineryEngineKreuzberg || res.PageCount != 3 || !strings.Contains(res.Markdown, "Kreuzberg Extracted Spec") || !strings.Contains(res.Markdown, "| SKU | Price |") {
			t.Fatalf("unexpected kreuzberg refine response: %+v", res)
		}
	})
}

func TestExternalRefineryPGAnchorsAndGracefulFallback(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	ctx := context.Background()
	spaceID, slug := createTempSpace(t, pool, orgID, userID, "kb-ext-refinery", nil)

	dataDir := t.TempDir()
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	var lastRefinedEvent atomic.Value
	sub, err := bus.Subscribe("vfs.file.refined", func(_ context.Context, evt drivers.Event) {
		lastRefinedEvent.Store(append([]byte(nil), evt.Data...))
	})
	if err != nil {
		t.Fatalf("subscribe vfs.file.refined: %v", err)
	}
	defer sub.Unsubscribe()

	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:  dataDir,
		Pool:     pool,
		EventBus: bus,
		DiskStatFn: func(p string) (kb.DiskWatermark, error) {
			return kb.DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	// Dynamic mock Docling / MarkItDown server controlled by atomic mode.
	// mode 0 = normal structured PDF/Excel response; mode 1 = HTTP 503; mode 2 = slow timeout.
	var serverMode atomic.Int32
	var hitCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitCount.Add(1)
		switch serverMode.Load() {
		case 1:
			http.Error(w, "docling backend overloaded", http.StatusServiceUnavailable)
			return
		case 2:
			select {
			case <-time.After(600 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
			http.Error(w, "late timeout", http.StatusGatewayTimeout)
			return
		}

		if err := r.ParseMultipartForm(16 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		filename := r.FormValue("filename")
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(strings.ToLower(filename), ".xlsx") {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"engine":   "markitdown",
				"markdown": "# Commercial Quotation\n\n## Quote\n\nSKU-QUOTE-14 Industrial LED Floodlight 42.50 USD FOB Ningbo.",
				"anchors": []map[string]any{
					{
						"sheet":       "Quote",
						"row":         14,
						"snippet":     "SKU-QUOTE-14",
						"chunk_index": 1,
					},
				},
			})
			return
		}

		// Default PDF response with normalized bbox [0.12, 0.34, 0.88, 0.46] on page 2.
		_ = json.NewEncoder(w).Encode(map[string]any{
			"engine":   "docling",
			"markdown": "# Cover Overview\n\nGeneral export documentation.\n\n## Clause 2 Payment Terms\n\nConfirmed LC 30 days sight for AlphaTurbinePDF2026 shipment.",
			"anchors": []map[string]any{
				{
					"page":        2,
					"bbox":        []float64{0.12, 0.34, 0.88, 0.46},
					"snippet":     "AlphaTurbinePDF2026",
					"chunk_index": 1,
				},
			},
		})
	}))
	defer srv.Close()

	extClient, err := NewExternalRefineryClient(ExternalRefineryConfig{
		BaseURL:              srv.URL,
		APIKey:               "test-refinery-token",
		Engine:               RefineryEngineDocling,
		Timeout:              200 * time.Millisecond,
		AllowPrivateLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewExternalRefineryClient: %v", err)
	}

	refinery, err := NewRefineryService(RefineryConfig{
		DataDir:  dataDir,
		VFS:      vfs,
		EventBus: bus,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer refinery.Close()
	if err := ragpgvector.Migrate(ctx, pool); err != nil {
		t.Fatalf("ragpgvector.Migrate: %v", err)
	}
	chunkIdx := ragpgvector.NewStore(pool, nil)
	refinery.SetChunkIndex(chunkIdx)
	refinery.SetExternalClient(extClient)

	searchSvc := kb.NewSearchServiceWithIndex(pool, chunkIdx)

	// 1. PDF refined via external Docling -> verify page=2, bbox=[0.12,0.34,0.88,0.46], engine="docling" in PG17.
	pdfBytes := []byte("%PDF-1.7\x00binary-docling-payload-v1")
	if _, err := vfs.WriteFile(ctx, slug, "contracts/lc-terms.pdf", pdfBytes, "application/pdf", userID); err != nil {
		t.Fatalf("WriteFile pdf: %v", err)
	}
	pdfRes, err := refinery.RefineFileDetailed(ctx, slug, "contracts/lc-terms.pdf")
	if err != nil {
		t.Fatalf("RefineFileDetailed pdf: %v", err)
	}
	if pdfRes.Fallback || pdfRes.Engine != "docling" || pdfRes.ParserName != "external:docling" {
		t.Fatalf("expected external docling non-fallback result, got %+v", pdfRes)
	}

	hits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{spaceID},
		Query:           "AlphaTurbinePDF2026",
		TopK:            5,
	})
	if err != nil || len(hits) == 0 {
		t.Fatalf("Search AlphaTurbinePDF2026: hits=%d err=%v", len(hits), err)
	}
	pdfMeta := hits[0].AnchorMeta
	if pdfMeta["engine"] != "docling" || pdfMeta["page"] != float64(2) {
		t.Fatalf("expected anchor_meta engine=docling page=2, got %+v", pdfMeta)
	}
	rawBBox, ok := pdfMeta["bbox"].([]any)
	if !ok || len(rawBBox) != 4 {
		t.Fatalf("expected 4-element bbox in anchor_meta, got %#v", pdfMeta["bbox"])
	}
	gotBBox := [4]float64{rawBBox[0].(float64), rawBBox[1].(float64), rawBBox[2].(float64), rawBBox[3].(float64)}
	if !bboxAlmostEqual(gotBBox, [4]float64{0.12, 0.34, 0.88, 0.46}) {
		t.Fatalf("expected bbox [0.12 0.34 0.88 0.46], got %v", gotBBox)
	}

	// 2. Excel refined via external engine -> verify sheet="Quote", row=14, engine="markitdown" in PG17.
	xlsxBytes := buildTestWorkbookBytes(t, 4)
	if _, err := vfs.WriteFile(ctx, slug, "quotes/eu-quote.xlsx", xlsxBytes, "", userID); err != nil {
		t.Fatalf("WriteFile xlsx: %v", err)
	}
	xlsxRes, err := refinery.RefineFileDetailed(ctx, slug, "quotes/eu-quote.xlsx")
	if err != nil {
		t.Fatalf("RefineFileDetailed xlsx: %v", err)
	}
	if xlsxRes.Fallback || xlsxRes.Engine != "markitdown" {
		t.Fatalf("expected markitdown non-fallback result, got %+v", xlsxRes)
	}
	var anchorRaw []byte
	err = pool.QueryRow(ctx, `
		SELECT anchor_meta
		FROM document_chunks
		WHERE space_id = $1::uuid AND source_uri = $2 AND anchor_meta->>'sheet' = 'Quote'
		LIMIT 1
	`, spaceID, xlsxRes.SourceURI).Scan(&anchorRaw)
	if err != nil {
		t.Fatalf("query excel chunk with sheet=Quote: %v", err)
	}
	var xlsxMeta map[string]any
	if err := json.Unmarshal(anchorRaw, &xlsxMeta); err != nil {
		t.Fatalf("unmarshal xlsx anchor_meta: %v", err)
	}
	if xlsxMeta["sheet"] != "Quote" || xlsxMeta["row"] != float64(14) || xlsxMeta["engine"] != "markitdown" {
		t.Fatalf("unexpected xlsx anchor_meta: %+v", xlsxMeta)
	}

	// 3. External 503 outage -> MUST gracefully fall back to built-in pure-Go parser with fallback=true!
	serverMode.Store(1)
	xlsxFallbackBytes := buildTestWorkbookBytes(t, 6) // distinct sha256 so cache miss triggers external call
	if _, err := vfs.WriteFile(ctx, slug, "quotes/fallback-503.xlsx", xlsxFallbackBytes, "", userID); err != nil {
		t.Fatalf("WriteFile fallback xlsx: %v", err)
	}
	fbRes, err := refinery.RefineFileDetailed(ctx, slug, "quotes/fallback-503.xlsx")
	if err != nil {
		t.Fatalf("expected graceful fallback on HTTP 503, got error: %v", err)
	}
	if !fbRes.Fallback || fbRes.ParserName != "fallback:builtin:xlsx" || fbRes.ChunksIndexed < 2 {
		t.Fatalf("expected fallback:builtin:xlsx with fallback=true, got %+v", fbRes)
	}

	var fbAnchorRaw []byte
	err = pool.QueryRow(ctx, `
		SELECT anchor_meta
		FROM document_chunks
		WHERE space_id = $1::uuid AND source_uri = $2 AND anchor_meta->>'sheet' = 'Quotes'
		LIMIT 1
	`, spaceID, fbRes.SourceURI).Scan(&fbAnchorRaw)
	if err != nil {
		t.Fatalf("query fallback xlsx chunk: %v", err)
	}
	var fbMeta map[string]any
	if err := json.Unmarshal(fbAnchorRaw, &fbMeta); err != nil {
		t.Fatalf("unmarshal fallback anchor_meta: %v", err)
	}
	if fbMeta["fallback"] != true || fbMeta["engine"] != "builtin:xlsx" || fbMeta["sheet"] != "Quotes" {
		t.Fatalf("expected fallback=true engine=builtin:xlsx sheet=Quotes in anchor_meta, got %+v", fbMeta)
	}

	// Verify event payload also carries fallback=true.
	if rawEvt, ok := lastRefinedEvent.Load().([]byte); ok {
		var evtMap map[string]any
		if err := json.Unmarshal(rawEvt, &evtMap); err != nil || evtMap["fallback"] != true {
			t.Fatalf("expected vfs.file.refined event with fallback=true, got %s", string(rawEvt))
		}
	}

	// Because fallback must NOT poison .cache/<sha256>.md, once external server recovers to 200,
	// re-refining the same file should hit external refinery and upgrade anchors cleanly!
	serverMode.Store(0)
	recoveredRes, err := refinery.RefineFileDetailed(ctx, slug, "quotes/fallback-503.xlsx")
	if err != nil {
		t.Fatalf("RefineFileDetailed after recovery: %v", err)
	}
	if recoveredRes.Fallback || recoveredRes.CacheHit || recoveredRes.Engine != "markitdown" {
		t.Fatalf("expected fresh external refinement after 503 recovery (no poisoned cache), got %+v", recoveredRes)
	}

	// 4. External timeout on PDF -> graceful fallback to builtin:meta_only without hanging!
	serverMode.Store(2)
	timeoutPDF := []byte("%PDF-1.7\x00timeout-fallback-payload")
	if _, err := vfs.WriteFile(ctx, slug, "contracts/timeout.pdf", timeoutPDF, "application/pdf", userID); err != nil {
		t.Fatalf("WriteFile timeout pdf: %v", err)
	}
	toRes, err := refinery.RefineFileDetailed(ctx, slug, "contracts/timeout.pdf")
	if err != nil {
		t.Fatalf("expected graceful fallback on external timeout, got error: %v", err)
	}
	if !toRes.Fallback || toRes.ParserName != "fallback:builtin:meta_only" || toRes.RefineryTier != "meta_only" {
		t.Fatalf("unexpected timeout fallback result: %+v", toRes)
	}

	// 5. Unconfigured external client on PDF -> graceful fallback=true to builtin:meta_only.
	refinery.SetExternalClient(nil)
	noClientPDF := []byte("%PDF-1.7\x00unconfigured-external-client-payload")
	if _, err := vfs.WriteFile(ctx, slug, "contracts/no-ext.pdf", noClientPDF, "application/pdf", userID); err != nil {
		t.Fatalf("WriteFile no-ext pdf: %v", err)
	}
	ncRes, err := refinery.RefineFileDetailed(ctx, slug, "contracts/no-ext.pdf")
	if err != nil {
		t.Fatalf("RefineFileDetailed unconfigured pdf: %v", err)
	}
	if !ncRes.Fallback || ncRes.ParserName != "builtin:meta_only" {
		t.Fatalf("expected fallback=true builtin:meta_only when external client unset, got %+v", ncRes)
	}
	if hitCount.Load() < 4 {
		t.Fatalf("expected at least 4 external refinery HTTP attempts, got %d", hitCount.Load())
	}
}

func bboxAlmostEqual(a, b [4]float64) bool {
	for i := 0; i < 4; i++ {
		if math.Abs(a[i]-b[i]) > 1e-6 {
			return false
		}
	}
	return true
}
