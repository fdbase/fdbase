package refinery

import (
	"context"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"
)

func TestRefineryAnchorCommentParserParity(t *testing.T) {
	cases := []struct {
		body string
		want AnchorMeta
	}{
		{
			body: `page=2 bbox=[12.5,24.0,320.0,480.5]`,
			want: AnchorMeta{Page: 2, BBox: []float64{12.5, 24.0, 320.0, 480.5}},
		},
		{
			body: `sheet="Q1 Revenue Summary" page=3 slide=4 t=01:23:45`,
			want: AnchorMeta{Sheet: "Q1 Revenue Summary", Page: 3, Slide: 4, Time: "01:23:45"},
		},
		{
			body: `sheet=Summary_2026, page=7; bbox=[-1.5, 0.25, 100, 200]`,
			want: AnchorMeta{Sheet: "Summary_2026", Page: 7, BBox: []float64{-1.5, 0.25, 100, 200}},
		},
		{
			body: `unknown=foo page=notanumber slide=9`,
			want: AnchorMeta{Slide: 9},
		},
	}

	for _, tc := range cases {
		got := parseAnchorComment(tc.body, AnchorMeta{})
		if !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("parseAnchorComment(%q) = %+v, want %+v", tc.body, got, tc.want)
		}
	}
}

func TestRefineryPDFGarbleAndOversizedCJKParity(t *testing.T) {
	// Readable mixed ASCII + CJK.
	garbled, badR, readR := detectPDFTextGarbledOrUnreadable("Hello world 2026 你好世界季度报告 12345")
	if garbled || badR != 0 || readR < 0.9 {
		t.Fatalf("expected readable mixed text, got garbled=%v bad=%.2f readable=%.2f", garbled, badR, readR)
	}

	// Garbled with PUA and replacement runes.
	badText := strings.Repeat("\uFFFD\uE001\x01", 10) + "abc"
	garbled, badR, _ = detectPDFTextGarbledOrUnreadable(badText)
	if !garbled || badR < 0.5 {
		t.Fatalf("expected garbled text, got garbled=%v bad=%.2f", garbled, badR)
	}

	// Oversized CJK single line must never split multi-byte UTF-8 runes.
	cjkLine := strings.Repeat("中文测试字符边界", 50)
	parts := splitOversizedBlock(cjkLine, 25)
	if len(parts) < 10 {
		t.Fatalf("expected multiple CJK parts, got %d", len(parts))
	}
	var rebuilt strings.Builder
	for i, p := range parts {
		if !utf8.ValidString(p) {
			t.Fatalf("part %d has invalid UTF-8", i)
		}
		if utf8.RuneCountInString(p) > 25 {
			t.Fatalf("part %d exceeded maxRunes 25: got %d", i, utf8.RuneCountInString(p))
		}
		rebuilt.WriteString(p)
	}
	if rebuilt.String() != cjkLine {
		t.Fatalf("rebuilt CJK string does not match original")
	}
}

func TestRefineryCSVAndJSONEdgeCases(t *testing.T) {
	csvData := []byte("col1,col2\n\"a|b\",\"line1\nline2\"\nsingle\n")
	md, err := extractDelimitedMarkdown("dir/test.csv", csvData, ',')
	if err != nil {
		t.Fatalf("extractDelimitedMarkdown: %v", err)
	}
	if !strings.Contains(md, `a\|b`) || !strings.Contains(md, `line1 line2`) {
		t.Fatalf("expected escaped pipe and flattened newline in CSV markdown, got:\n%s", md)
	}

	// Malformed JSON falls back cleanly.
	badJSON := []byte(`{"broken": [1, 2`)
	jmd := extractJSONMarkdown("bad.json", badJSON)
	if !strings.Contains(jmd, `{"broken": [1, 2`) {
		t.Fatalf("expected raw fallback for malformed JSON, got:\n%s", jmd)
	}
}

func TestRefineryConcurrentHTMLAndBoundedIRCacheRace(t *testing.T) {
	svc, err := NewRefineryService(RefineryConfig{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer svc.Close()

	ctx := context.Background()
	htmlDoc := string(buildBenchHTML(3))

	var wg sync.WaitGroup
	// Concurrent HTML converter pool + bounded IR cache (>64 distinct docs to exercise eviction).
	for g := 0; g < 12; g++ {
		wg.Add(1)
		go func(gid int) {
			defer wg.Done()
			for i := 0; i < 12; i++ {
				md := extractHTMLToMarkdown(htmlDoc)
				if !strings.Contains(md, "Section 1") {
					t.Errorf("unexpected HTML markdown output")
					return
				}
				docBytes := []byte(fmt.Sprintf("# Doc %d-%d\n\nBody content for concurrent dedup cache %d.\n", gid, i, gid*100+i))
				res, err := svc.ExtractDocument(ctx, ParseRequest{
					SpaceSlug: "s1",
					RelPath:   fmt.Sprintf("docs/d-%d-%d.md", gid, i),
					MimeType:  "text/markdown",
					Data:      docBytes,
				}, RefineOptions{})
				if err != nil || res.IR == nil {
					t.Errorf("ExtractDocument failed: err=%v", err)
					return
				}
				// Mutate returned IR copy to ensure cached entry cannot be corrupted by caller.
				res.IR.Blocks = nil
				res2, err := svc.ExtractDocument(ctx, ParseRequest{
					SpaceSlug: "s1",
					RelPath:   fmt.Sprintf("docs/d-%d-%d.md", gid, i),
					MimeType:  "text/markdown",
					Data:      docBytes,
				}, RefineOptions{})
				if err != nil || !res2.CacheHit || len(res2.IR.Blocks) == 0 {
					t.Errorf("expected intact cache hit after caller mutation: err=%v res=%+v", err, res2)
					return
				}
			}
		}(g)
	}
	wg.Wait()

	svc.irCacheMu.RLock()
	cacheLen := len(svc.irCache)
	svc.irCacheMu.RUnlock()
	if cacheLen > defaultIRMemCacheMax {
		t.Fatalf("in-memory IR cache exceeded bound %d: got %d", defaultIRMemCacheMax, cacheLen)
	}
}
