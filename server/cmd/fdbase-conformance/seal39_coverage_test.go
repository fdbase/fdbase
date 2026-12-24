package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestSeal39_HostEndpointsCoverage_UIManifestBootstrapWireMCPResolve(t *testing.T) {
	ctx := context.Background()

	// 1. checkUIManifest branches: non-200, bad JSON, missing ETag, unsafe entry_url (rel & https), invalid Tone IR, valid https entry + 304 pass.
	t.Run("ui_manifest_variants", func(t *testing.T) {
		var mode string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("If-None-Match") != "" {
				if mode == "pass_https" {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			switch mode {
			case "non200":
				w.WriteHeader(http.StatusServiceUnavailable)
			case "bad_json":
				_, _ = w.Write([]byte("{bad"))
			case "no_etag":
				_, _ = w.Write([]byte(`{"profile":"core","slots":[]}`))
			case "bad_entry_rel":
				w.Header().Set("ETag", `"e1"`)
				_, _ = w.Write([]byte(`{"profile":"core","slots":[{"id":"s1","slot":"view.route","entry_url":"/apps/../escape"}]}`))
			case "bad_entry_scheme":
				w.Header().Set("ETag", `"e1"`)
				_, _ = w.Write([]byte(`{"profile":"core","slots":[{"id":"s1","slot":"view.route","entry_url":"javascript:alert(1)"}]}`))
			case "bad_tone_ir":
				w.Header().Set("ETag", `"e1"`)
				_, _ = w.Write([]byte(`{"profile":"core","slots":[{"id":"s1","slot":"space.previewTab","meta":{"blocks":[{"type":"MetricStrip","title":"<script>x</script>"}]}}]}`))
			case "pass_https":
				_, _ = w.Write([]byte(`{"profile":"core","etag":"\"e-body\"","slots":[{"id":"s1","slot":"view.route","entry_url":"https://plugins.corp.example/app/index.html"},{"id":"s2","slot":"space.previewTab","entry_url":"/apps/demo/index.html","meta":{"root":{"type":"AppPage"}}}]}`))
			}
		}))
		defer srv.Close()

		hr := &hostRunner{cfg: hostConfig{BaseURL: srv.URL, Token: "tok", Cookie: "k=v"}, client: srv.Client()}
		for _, m := range []string{"non200", "bad_json", "no_etag", "bad_entry_rel", "bad_entry_scheme", "bad_tone_ir"} {
			mode = m
			if chk := hr.checkUIManifest(ctx, newReport("host", "T", srv.URL)); chk.Status != StatusFail {
				t.Errorf("mode=%s: expected fail, got %+v", m, chk)
			}
		}
		mode = "pass_https"
		if chk := hr.checkUIManifest(ctx, newReport("host", "T", srv.URL)); chk.Status != StatusPass {
			t.Fatalf("mode=pass_https: expected pass, got %+v", chk)
		}
	})

	// 2. checkShellBootstrap branches: request fail, non-200, bad JSON, missing ETag, non-304, pass 304.
	t.Run("shell_bootstrap_variants", func(t *testing.T) {
		var mode string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("If-None-Match") != "" {
				if mode == "pass" {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.WriteHeader(http.StatusOK)
				return
			}
			switch mode {
			case "non200":
				w.WriteHeader(http.StatusInternalServerError)
			case "bad_json":
				_, _ = w.Write([]byte(`{"profile":"core"}`))
			case "no_etag":
				_, _ = w.Write([]byte(`{"profile":"core","ui_manifest":{"slots":[]}}`))
			case "no_304", "pass":
				w.Header().Set("ETag", `"boot-1"`)
				_, _ = w.Write([]byte(`{"profile":"core","ui_manifest":{"slots":[]}}`))
			}
		}))
		defer srv.Close()

		hr := &hostRunner{cfg: hostConfig{BaseURL: srv.URL, Token: "tok", Cookie: "raw_sess"}, client: srv.Client()}
		for _, m := range []string{"non200", "bad_json", "no_etag", "no_304"} {
			mode = m
			if chk := hr.checkShellBootstrap(ctx, newReport("host", "T", srv.URL)); chk.Status != StatusFail {
				t.Errorf("bootstrap mode=%s: expected fail, got %+v", m, chk)
			}
		}
		mode = "pass"
		if chk := hr.checkShellBootstrap(ctx, newReport("host", "T", srv.URL)); chk.Status != StatusPass {
			t.Fatalf("bootstrap mode=pass: expected pass, got %+v", chk)
		}

		closed := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
		closedURL := closed.URL
		closed.Close()
		closedHR := &hostRunner{cfg: hostConfig{BaseURL: closedURL}, client: &http.Client{}}
		if chk := closedHR.checkShellBootstrap(ctx, newReport("host", "T", closedURL)); chk.Status != StatusFail {
			t.Fatal("expected bootstrap fail on closed server")
		}
	})

	// 3. checkWireTransportEndpoints, checkMCPEndpoint, checkResourceResolveEndpoint branches.
	t.Run("wire_mcp_resolve_variants", func(t *testing.T) {
		var wireStatus, mcpStatus, resolveStatus int
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v1/ext/wire/ws", "/api/v1/ext/wire/stream":
				w.WriteHeader(wireStatus)
			case "/api/v1/mcp":
				w.WriteHeader(mcpStatus)
			case "/api/v1/resources/resolve":
				w.WriteHeader(resolveStatus)
			}
		}))
		defer srv.Close()

		repAuthOn := newReport("host", "T", srv.URL)
		repAuthOn.Metadata["auth_enabled"] = true
		repAuthOff := newReport("host", "T", srv.URL)
		repAuthOff.Metadata["auth_enabled"] = false

		hrCore := &hostRunner{cfg: hostConfig{BaseURL: srv.URL, Profile: HostProfileCore}, client: srv.Client()}
		hrFlag := &hostRunner{cfg: hostConfig{BaseURL: srv.URL, Profile: HostProfileFlagship}, client: srv.Client()}

		// Wire endpoints: 404 fails, 200 with auth_enabled fails, 401 with auth_enabled passes.
		wireStatus = http.StatusNotFound
		if chk := hrFlag.checkWireTransportEndpoints(ctx, repAuthOff); chk.Status != StatusFail {
			t.Fatalf("expected wire 404 fail, got %+v", chk)
		}
		wireStatus = http.StatusOK
		if chk := hrFlag.checkWireTransportEndpoints(ctx, repAuthOn); chk.Status != StatusFail {
			t.Fatalf("expected wire 200 auth_enabled fail, got %+v", chk)
		}
		wireStatus = http.StatusUnauthorized
		if chk := hrFlag.checkWireTransportEndpoints(ctx, repAuthOn); chk.Status != StatusPass {
			t.Fatalf("expected wire 401 auth_enabled pass, got %+v", chk)
		}

		// MCP endpoint: 404 passes on core, fails on flagship; 200 with auth_enabled fails; 401 passes.
		mcpStatus = http.StatusNotFound
		if chk := hrCore.checkMCPEndpoint(ctx, repAuthOff); chk.Status != StatusPass {
			t.Fatalf("expected mcp 404 core pass, got %+v", chk)
		}
		if chk := hrFlag.checkMCPEndpoint(ctx, repAuthOff); chk.Status != StatusFail {
			t.Fatalf("expected mcp 404 flagship fail, got %+v", chk)
		}
		mcpStatus = http.StatusOK
		if chk := hrFlag.checkMCPEndpoint(ctx, repAuthOn); chk.Status != StatusFail {
			t.Fatalf("expected mcp 200 auth_enabled fail, got %+v", chk)
		}
		mcpStatus = http.StatusUnauthorized
		if chk := hrFlag.checkMCPEndpoint(ctx, repAuthOn); chk.Status != StatusPass {
			t.Fatalf("expected mcp 401 auth_enabled pass, got %+v", chk)
		}

		// Resource resolve: 404 passes on core; auth_enabled 200 fails / 401 passes; auth_off 500 fails / 200 passes.
		resolveStatus = http.StatusNotFound
		if chk := hrCore.checkResourceResolveEndpoint(ctx, repAuthOff); chk.Status != StatusPass {
			t.Fatalf("expected resolve 404 core pass, got %+v", chk)
		}
		resolveStatus = http.StatusOK
		if chk := hrFlag.checkResourceResolveEndpoint(ctx, repAuthOn); chk.Status != StatusFail {
			t.Fatalf("expected resolve 200 auth_enabled fail, got %+v", chk)
		}
		resolveStatus = http.StatusForbidden
		if chk := hrFlag.checkResourceResolveEndpoint(ctx, repAuthOn); chk.Status != StatusPass {
			t.Fatalf("expected resolve 403 auth_enabled pass, got %+v", chk)
		}
		resolveStatus = http.StatusInternalServerError
		if chk := hrFlag.checkResourceResolveEndpoint(ctx, repAuthOff); chk.Status != StatusFail {
			t.Fatalf("expected resolve 500 auth_off fail, got %+v", chk)
		}
		resolveStatus = http.StatusOK
		if chk := hrFlag.checkResourceResolveEndpoint(ctx, repAuthOff); chk.Status != StatusPass {
			t.Fatalf("expected resolve 200 auth_off pass, got %+v", chk)
		}

		// Closed server network error branches for all three.
		closed := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
		closedURL := closed.URL
		closed.Close()
		closedHR := &hostRunner{cfg: hostConfig{BaseURL: closedURL}, client: &http.Client{}}
		if chk := closedHR.checkWireTransportEndpoints(ctx, repAuthOff); chk.Status != StatusFail {
			t.Fatal("expected wire fail on closed server")
		}
		if chk := closedHR.checkMCPEndpoint(ctx, repAuthOff); chk.Status != StatusFail {
			t.Fatal("expected mcp fail on closed server")
		}
		if chk := closedHR.checkResourceResolveEndpoint(ctx, repAuthOff); chk.Status != StatusFail {
			t.Fatal("expected resolve fail on closed server")
		}
	})
}

func TestSeal39_FitoutSecretsArchivesMediaAndACDFACoverage(t *testing.T) {
	// 1. ruleBitset out-of-range guards, empty string, non-ASCII, and >64 rules NUL-fold.
	var b ruleBitset
	b.set(-1)
	b.set(128)
	if b.has(-1) || b.has(128) || !b.isZero() {
		t.Fatal("out-of-range ruleBitset ops must be no-op")
	}
	manyHints := make([][][]byte, 70)
	for i := range manyHints {
		manyHints[i] = [][]byte{[]byte(fmt.Sprintf("tok_%02d", i))}
	}
	ac70 := buildASCIIAhoCorasick(manyHints)
	if m, nonASCII := ac70.matchMask(""); !m.isZero() || nonASCII {
		t.Fatal("empty matchMask must be zero")
	}
	if m, nonASCII := ac70.matchMaskBytes([]byte("hello \xff tok_69")); !m.has(69) || !nonASCII {
		t.Fatalf("expected bit 69 and nonASCII=true, got m=%v nonASCII=%v", m, nonASCII)
	}
	if m, _ := ac70.matchMaskBytesFoldNUL([]byte("a\x00tok_68\x00b")); !m.has(68) {
		t.Fatal("expected matchMaskBytesFoldNUL to match rule 68")
	}
	if hits := scanBytesForSecrets("short.txt", []byte("1234")); len(hits) != 0 {
		t.Fatal("short <8B data must return nil")
	}
	if hits := scanBytesForSecrets("nul_benign.bin", []byte("hello\x00world\x00benign")); len(hits) != 0 {
		t.Fatal("benign NUL-containing bytes must return nil")
	}

	// 2. isForbiddenBundleFileName, isSafePlaceholderSecret, isKnownSafeMediaBinary, isArchiveFile edge cases.
	if isForbiddenBundleFileName("") || !isForbiddenBundleFileName("cert.PEM") {
		t.Fatal("unexpected isForbiddenBundleFileName behavior")
	}
	for _, ph := range []string{"", "{{API_TOKEN}}", "changeme", "dummy_value"} {
		if !isSafePlaceholderSecret(ph) {
			t.Errorf("expected %q to be treated as safe placeholder", ph)
		}
	}
	for _, sample := range [][]byte{
		{0x89, 'P', 'N', 'G', 0x0d},
		{0xff, 0xd8, 0xff, 0xe0},
		[]byte("GIF87a1234"),
		[]byte("GIF89a1234"),
		[]byte("wOFF0001"),
		[]byte("wOF20001"),
		[]byte("RIFF1234WEBP"),
	} {
		if !isKnownSafeMediaBinary(sample) {
			t.Errorf("expected media magic %x to be recognized", sample[:4])
		}
	}
	if isKnownSafeMediaBinary([]byte{1, 2}) {
		t.Fatal("short <4B slice must not match safe media binary")
	}
	ustarHdr := make([]byte, 270)
	copy(ustarHdr[257:], "ustar")
	if !isArchiveFile("blob.dat", []byte{'P', 'K', 0x03, 0x04}) ||
		!isArchiveFile("blob.dat", []byte{0x1f, 0x8b, 0x08}) ||
		!isArchiveFile("blob.dat", ustarHdr) {
		t.Fatal("expected archive magic bytes to be detected without extension")
	}

	// 3. Zip archive edge cases: corrupt zip, dir entry, forbidden file, safe PNG, >256 entries, >2MiB entry, >8MiB total.
	if hits := scanZipArchiveForSecrets("bad.zip", []byte("not a zip")); len(hits) == 0 {
		t.Fatal("corrupt zip must produce finding")
	}
	{
		var zb bytes.Buffer
		zw := zip.NewWriter(&zb)
		_, _ = zw.Create("dir/")
		fw1, _ := zw.Create(".env")
		_, _ = fw1.Write([]byte("X=1"))
		fw2, _ := zw.Create("img.png")
		_, _ = fw2.Write([]byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a})
		fw3, _ := zw.Create("big.txt")
		_, _ = fw3.Write(bytes.Repeat([]byte{'a'}, maxFitoutScanFileBytes+10))
		_ = zw.Close()
		hits := scanZipArchiveForSecrets("mix.zip", zb.Bytes())
		if len(hits) < 2 {
			t.Fatalf("expected forbidden .env + oversized entry findings in zip, got %+v", hits)
		}
	}
	{
		var zb bytes.Buffer
		zw := zip.NewWriter(&zb)
		for i := 0; i < maxFitoutArchiveEntries+2; i++ {
			fw, _ := zw.Create(fmt.Sprintf("f_%03d.txt", i))
			_, _ = fw.Write([]byte("ok"))
		}
		_ = zw.Close()
		if hits := scanZipArchiveForSecrets("many.zip", zb.Bytes()); len(hits) == 0 {
			t.Fatal("zip exceeding max entries must fail")
		}
	}
	{
		var zb bytes.Buffer
		zw := zip.NewWriter(&zb)
		chunk := bytes.Repeat([]byte{'a'}, maxFitoutScanFileBytes-1024)
		for i := 0; i < 5; i++ {
			fw, _ := zw.Create(fmt.Sprintf("c%d.txt", i))
			_, _ = fw.Write(chunk)
		}
		_ = zw.Close()
		if hits := scanZipArchiveForSecrets("bomb.zip", zb.Bytes()); len(hits) == 0 {
			t.Fatal("zip exceeding 8 MiB total decompressed bytes must fail")
		}
	}

	// 4. Tar & Gzip archive edge cases: corrupt gz, oversized gz, raw gz text secret, plain .tar with dir/secret/oversized/too-many/total-limit/corrupt.
	if hits := scanArchiveForSecrets("bad.tgz", "bad.tgz", []byte("not gzip")); len(hits) == 0 {
		t.Fatal("corrupt gzip must produce finding")
	}
	{
		// Raw gzipped text file (not tar) with secret
		var gb bytes.Buffer
		gw := gzip.NewWriter(&gb)
		_, _ = gw.Write([]byte("token = ghp_1234567890abcdef1234567890abcdef\n"))
		_ = gw.Close()
		if hits := scanArchiveForSecrets("secret.dat", "secret.dat", gb.Bytes()); len(hits) == 0 {
			t.Fatal("raw gzipped secret must be detected")
		}
	}
	{
		// Oversized gzip (>8 MiB)
		var gb bytes.Buffer
		gw := gzip.NewWriter(&gb)
		_, _ = gw.Write(bytes.Repeat([]byte{'z'}, maxFitoutArchiveTotal+1024))
		_ = gw.Close()
		if hits := scanArchiveForSecrets("bomb.tgz", "bomb.tgz", gb.Bytes()); len(hits) == 0 {
			t.Fatal("oversized gzip must fail")
		}
	}
	if hits := scanTarArchiveForSecrets("bad.tar", bytes.Repeat([]byte{0xff}, 1024)); len(hits) == 0 {
		t.Fatal("corrupt tar must fail")
	}
	{
		var tb bytes.Buffer
		tw := tar.NewWriter(&tb)
		_ = tw.WriteHeader(&tar.Header{Name: "sub/", Typeflag: tar.TypeDir, Mode: 0o755})
		sec := []byte("token = fdb_live_secret_token_9876543210\n")
		_ = tw.WriteHeader(&tar.Header{Name: "sub/cfg.txt", Mode: 0o644, Size: int64(len(sec))})
		_, _ = tw.Write(sec)
		big := bytes.Repeat([]byte{'a'}, maxFitoutScanFileBytes+10)
		_ = tw.WriteHeader(&tar.Header{Name: "sub/big.txt", Mode: 0o644, Size: int64(len(big))})
		_, _ = tw.Write(big)
		_ = tw.Close()
		hits := scanArchiveForSecrets("plain.tar", "plain.tar", tb.Bytes())
		if len(hits) < 2 {
			t.Fatalf("expected secret + oversized tar findings, got %+v", hits)
		}
	}
	{
		var tb bytes.Buffer
		tw := tar.NewWriter(&tb)
		for i := 0; i < maxFitoutArchiveEntries+2; i++ {
			_ = tw.WriteHeader(&tar.Header{Name: fmt.Sprintf("f_%03d.txt", i), Mode: 0o644, Size: 2})
			_, _ = tw.Write([]byte("ok"))
		}
		_ = tw.Close()
		if hits := scanTarArchiveForSecrets("many.tar", tb.Bytes()); len(hits) == 0 {
			t.Fatal("tar exceeding max entries must fail")
		}
	}
	{
		var tb bytes.Buffer
		tw := tar.NewWriter(&tb)
		chunk := bytes.Repeat([]byte{'a'}, maxFitoutScanFileBytes-1024)
		for i := 0; i < 5; i++ {
			_ = tw.WriteHeader(&tar.Header{Name: fmt.Sprintf("c%d.txt", i), Mode: 0o644, Size: int64(len(chunk))})
			_, _ = tw.Write(chunk)
		}
		_ = tw.Close()
		if hits := scanTarArchiveForSecrets("bomb.tar", tb.Bytes()); len(hits) == 0 {
			t.Fatal("tar exceeding max total bytes must fail")
		}
	}
	if chk := checkFitoutBundleSecrets(filepath.Join(t.TempDir(), "nonexistent")); chk.Status != StatusFail {
		t.Fatal("nonexistent bundle dir must fail secrets check")
	}
}

func TestSeal39_FitoutSkillToneIRManifestAndOpenAPICoverage(t *testing.T) {
	// 1. formatFitoutFindings empty & >5 truncation + isSafeFitoutEntryURL("").
	if formatFitoutFindings("h", nil) != "" {
		t.Fatal("empty findings must return empty string")
	}
	many := make([]fitoutFinding, 7)
	for i := range many {
		many[i] = fitoutFinding{RuleID: "R", File: "f", Detail: "d"}
	}
	if got := formatFitoutFindings("err", many); !strings.Contains(got, "(+2 more)") {
		t.Fatalf("expected (+2 more), got %q", got)
	}
	if isSafeFitoutEntryURL("") {
		t.Fatal("empty fitout entry URL must be false")
	}

	// 2. checkFitoutSkillFiles: unsafe path, missing file, escaping symlink, dir symlink, oversized SKILL.md.
	skillDir := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.md")
	_ = os.WriteFile(outside, []byte("# outside\n"), 0o644)
	subDir := filepath.Join(skillDir, "dir_target")
	_ = os.MkdirAll(subDir, 0o755)
	_ = os.Symlink(outside, filepath.Join(skillDir, "SKILL.md"))
	_ = os.Symlink(subDir, filepath.Join(skillDir, "dir_skill.md"))
	_ = os.WriteFile(filepath.Join(skillDir, "huge_skill.md"), bytes.Repeat([]byte{'a'}, maxFitoutScanFileBytes+10), 0o644)
	mV1Skills := &extsdk.Manifest{
		Contributes: extsdk.Contributes{
			Tools: []extsdk.ToolContribution{
				{SkillFile: "../escape.md"},
				{SkillFile: "./missing.md"},
				{SkillFile: "./dir_skill.md"},
				{SkillFile: "./huge_skill.md"},
			},
		},
	}
	if chk := checkFitoutSkillFiles(skillDir, nil, mV1Skills); chk.Status != StatusFail {
		t.Fatalf("expected checkFitoutSkillFiles to fail on symlink/dir/size/path violations, got %+v", chk)
	}

	// 3. checkFitoutToneIRFiles: escaping symlink, dir symlink, oversized, inline valid blocks/root.
	irDir := t.TempDir()
	_ = os.Symlink(outside, filepath.Join(irDir, "tone-blocks.json"))
	_ = os.MkdirAll(filepath.Join(irDir, "blocks"), 0o755)
	_ = os.Symlink(subDir, filepath.Join(irDir, "blocks", "dir.json"))
	_ = os.WriteFile(filepath.Join(irDir, "blocks", "huge.json"), bytes.Repeat([]byte{' '}, maxFitoutScanFileBytes+10), 0o644)
	_ = os.WriteFile(filepath.Join(irDir, "blocks", "readme.txt"), []byte("ignore me"), 0o644)
	if chk := checkFitoutToneIRFiles(irDir, nil, nil); chk.Status != StatusFail {
		t.Fatalf("expected checkFitoutToneIRFiles to fail on symlink/dir/size, got %+v", chk)
	}
	// Valid inline V2 Tone IR (both root & blocks forms)
	okIRDir := t.TempDir()
	validInlineV2 := &extsdk.ManifestV2{
		UISlots: []extsdk.UISlotContribution{
			{ID: "i1", Slot: extsdk.UISlotSpacePreviewTab, Props: map[string]any{"root": map[string]any{"type": "AppPage"}}},
			{ID: "i2", Slot: extsdk.UISlotResourceDrawer, Props: map[string]any{"blocks": []any{map[string]any{"type": "MetricStrip"}}}},
			{ID: "i3", Slot: extsdk.UISlotNavWorkspace, Props: map[string]any{"plain": true}},
		},
	}
	if chk := checkFitoutToneIRFiles(okIRDir, validInlineV2, nil); chk.Status != StatusPass {
		t.Fatalf("expected valid inline V2 Tone IR pass, got %+v", chk)
	}

	// 4. checkManifestV2Slots, checkManifestURIPatterns, checkManifestChannelTokenLimit edge cases.
	if chk := checkManifestV2Slots(&extsdk.ManifestV2{}); chk.Status != StatusFail {
		t.Fatal("empty V2 provides+uiSlots must fail")
	}
	if chk := checkManifestV2Slots(&extsdk.ManifestV2{UISlots: []extsdk.UISlotContribution{{ID: "s1", Slot: "bad.slot"}}}); chk.Status != StatusFail {
		t.Fatal("non-standard V2 slot must fail")
	}
	if chk := checkManifestV2Slots(&extsdk.ManifestV2{UISlots: []extsdk.UISlotContribution{
		{ID: "s1", Slot: extsdk.UISlotNavWorkspace},
		{ID: "s1", Slot: extsdk.UISlotNavOperations},
	}}); chk.Status != StatusFail {
		t.Fatal("duplicate V2 slot ID must fail")
	}
	if chk := checkManifestV2Slots(&extsdk.ManifestV2{UISlots: []extsdk.UISlotContribution{
		{ID: "s1", Slot: extsdk.UISlotViewRoute, Entry: "javascript:alert(1)"},
	}}); chk.Status != StatusFail {
		t.Fatal("unsafe V2 slot entry must fail")
	}
	if chk := checkManifestURIPatterns(&extsdk.Manifest{Contributes: extsdk.Contributes{UI: &extsdk.UIContributions{
		Panels: []extsdk.UIPanelContribution{{ID: "p1", URIPattern: "http://bad"}},
	}}}); chk.Status != StatusFail {
		t.Fatal("invalid panel uriPattern must fail")
	}
	if chk := checkManifestURIPatterns(&extsdk.Manifest{Contributes: extsdk.Contributes{UI: &extsdk.UIContributions{
		Actions: []extsdk.UIActionContribution{{ID: "a1", Target: "http://bad"}},
	}}}); chk.Status != StatusFail {
		t.Fatal("invalid action target must fail")
	}
	if chk := checkManifestChannelTokenLimit(&extsdk.Manifest{Contributes: extsdk.Contributes{
		Channels: []extsdk.ChannelContribution{{Driver: "tg", MaxCallbackTokenBytes: 64}},
	}}); chk.Status != StatusFail {
		t.Fatal("maxCallbackTokenBytes > 32 must fail")
	}
	if chk := checkManifestChannelTokenLimit(&extsdk.Manifest{
		Runtime: extsdk.RuntimeSpec{Transport: extsdk.TransportReverseWS},
		Contributes: extsdk.Contributes{
			Channels: []extsdk.ChannelContribution{{Driver: "tg", MaxCallbackTokenBytes: 32}},
		},
	}); chk.Status != StatusPass {
		t.Fatalf("expected reverse_ws channel token check pass, got %+v", chk)
	}

	// 5. OpenAPI edge cases: securitySchemes variants, path template errors, $ref path param, array indices, uppercase GET, bad profile.
	baseDoc := func() map[string]any {
		paths := map[string]any{}
		for _, p := range requiredCoreOpenAPIPaths {
			paths[p] = map[string]any{
				"GET": map[string]any{
					"responses": map[string]any{"200": map[string]any{"description": "ok"}},
				},
			}
		}
		return map[string]any{
			"openapi": "3.1.0",
			"info":    map[string]any{"title": "T", "version": "1.0.0"},
			"servers": []any{map[string]any{"url": "https://a"}, map[string]any{"url": "https://b"}},
			"components": map[string]any{
				"securitySchemes": map[string]any{
					"bearer": map[string]any{"type": "http", "scheme": "bearer"},
					"key":    map[string]any{"type": "apiKey", "name": "X-API-Key", "in": "header"},
					"ref":    map[string]any{"$ref": "#/components/securitySchemes/bearer"},
				},
				"parameters": map[string]any{
					"ItemID": map[string]any{"name": "item_id", "in": "path", "required": true},
				},
			},
			"paths": paths,
		}
	}

	// Valid doc with $ref Path Item, $ref path parameter, uppercase GET, array index 1
	d := baseDoc()
	p := d["paths"].(map[string]any)
	p["/api/v1/items/{item_id}"] = map[string]any{
		"parameters": []any{"ignored-non-obj", map[string]any{"$ref": "#/components/parameters/ItemID"}},
		"get": map[string]any{
			"responses": map[string]any{"200": map[string]any{"$ref": "#/servers/1/url"}},
		},
	}
	p["/api/v1/ref-path"] = map[string]any{"$ref": "#/paths/~1api~1v1~1brand"}
	rawValid, _ := json.Marshal(d)
	if _, err := validateOpenAPISpecBytes(rawValid, HostProfileCore); err != nil {
		t.Fatalf("expected extended OpenAPI doc valid, got %v", err)
	}

	// SecurityScheme & Path & Pointer failure cases
	badMutators := []struct {
		name string
		fn   func(map[string]any)
	}{
		{"empty_sec_schemes", func(doc map[string]any) { doc["components"].(map[string]any)["securitySchemes"] = map[string]any{} }},
		{"blank_sec_name", func(doc map[string]any) { doc["components"].(map[string]any)["securitySchemes"].(map[string]any)["  "] = map[string]any{} }},
		{"non_obj_sec", func(doc map[string]any) { doc["components"].(map[string]any)["securitySchemes"].(map[string]any)["x"] = "bad" }},
		{"bad_sec_type", func(doc map[string]any) { doc["components"].(map[string]any)["securitySchemes"].(map[string]any)["x"] = map[string]any{"type": "magic"} }},
		{"http_missing_scheme", func(doc map[string]any) { doc["components"].(map[string]any)["securitySchemes"].(map[string]any)["x"] = map[string]any{"type": "http"} }},
		{"apikey_missing_in", func(doc map[string]any) { doc["components"].(map[string]any)["securitySchemes"].(map[string]any)["x"] = map[string]any{"type": "apiKey", "name": "k", "in": "body"} }},
		{"non_obj_path_item", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/x"] = "bad" }},
		{"non_obj_operation", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/x"] = map[string]any{"get": "bad"} }},
		{"unmatched_close_brace", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/x}"] = map[string]any{"get": map[string]any{"responses": map[string]any{"200": map[string]any{}}}} }},
		{"unclosed_open_brace", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/{x"] = map[string]any{"get": map[string]any{"responses": map[string]any{"200": map[string]any{}}}} }},
		{"empty_placeholder", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/{}"] = map[string]any{"get": map[string]any{"responses": map[string]any{"200": map[string]any{}}}} }},
		{"bad_percent_ref", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/brand"].(map[string]any)["GET"].(map[string]any)["responses"].(map[string]any)["200"] = map[string]any{"$ref": "#/servers/%ZZ"} }},
		{"bad_array_idx_leading_zero", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/brand"].(map[string]any)["GET"].(map[string]any)["responses"].(map[string]any)["200"] = map[string]any{"$ref": "#/servers/01"} }},
		{"bad_array_idx_non_digit", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/brand"].(map[string]any)["GET"].(map[string]any)["responses"].(map[string]any)["200"] = map[string]any{"$ref": "#/servers/1a"} }},
		{"bad_array_idx_empty", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/brand"].(map[string]any)["GET"].(map[string]any)["responses"].(map[string]any)["200"] = map[string]any{"$ref": "#/servers/"} }},
		{"bad_array_idx_oob", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/brand"].(map[string]any)["GET"].(map[string]any)["responses"].(map[string]any)["200"] = map[string]any{"$ref": "#/servers/99"} }},
		{"traverse_primitive", func(doc map[string]any) { doc["paths"].(map[string]any)["/api/v1/brand"].(map[string]any)["GET"].(map[string]any)["responses"].(map[string]any)["200"] = map[string]any{"$ref": "#/openapi/sub"} }},
	}
	for _, tc := range badMutators {
		doc := baseDoc()
		tc.fn(doc)
		raw, _ := json.Marshal(doc)
		if _, err := validateOpenAPISpecBytes(raw, HostProfileCore); err == nil {
			t.Errorf("openapi mutator %s: expected error, got nil", tc.name)
		}
	}

	// parseRFC6901ArrayIndex overflow check
	if _, ok := parseRFC6901ArrayIndex("999999999999999999999999999999"); ok {
		t.Fatal("overflowing array index must return false")
	}
	// runOpenAPIFileSuite invalid profile falls back to flagship
	badProfRep := runOpenAPIFileSuite(filepath.Join(t.TempDir(), "missing.json"), "unknown-profile")
	if badProfRep.Passed || badProfRep.Metadata["profile"] != HostProfileFlagship {
		t.Fatalf("expected invalid profile fallback to flagship, got %+v", badProfRep.Metadata)
	}
}
