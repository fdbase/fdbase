package gitkb

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestTypesValidatorsAndNormalization(t *testing.T) {
	for _, p := range []string{ProviderGitHub, ProviderGitLab, ProviderGitee, ProviderGeneric} {
		if !IsValidProvider(p) {
			t.Errorf("IsValidProvider(%q) = false, want true", p)
		}
	}
	for _, p := range []string{"", "bitbucket", "GITHUB", "custom"} {
		if IsValidProvider(p) {
			t.Errorf("IsValidProvider(%q) = true, want false", p)
		}
	}

	for _, m := range []string{AuthModeNone, AuthModePAT, AuthModeOAuthApp, AuthModeDeployKey} {
		if !IsValidAuthMode(m) {
			t.Errorf("IsValidAuthMode(%q) = false, want true", m)
		}
	}
	for _, m := range []string{"", "basic", "ssh_key", "PAT"} {
		if IsValidAuthMode(m) {
			t.Errorf("IsValidAuthMode(%q) = true, want false", m)
		}
	}

	if !IsValidSyncMode(SyncModeWebhookPoll) || !IsValidSyncMode(SyncModeManual) {
		t.Fatal("expected webhook_poll and manual to be valid sync modes")
	}
	if IsValidSyncMode("") || IsValidSyncMode("cron") {
		t.Fatal("expected empty/unknown sync mode to be invalid")
	}

	for _, tr := range []string{TriggerInitial, TriggerWebhook, TriggerPoll, TriggerManual} {
		if !IsValidTrigger(tr) {
			t.Errorf("IsValidTrigger(%q) = false, want true", tr)
		}
	}
	for _, tr := range []string{"", "scheduled", "push"} {
		if IsValidTrigger(tr) {
			t.Errorf("IsValidTrigger(%q) = true, want false", tr)
		}
	}

	// PathFilters.Normalize strips empty entries and defaults empty Include to ["**"].
	pf := PathFilters{
		Include: []string{"", "src/**/*.go", ""},
		Exclude: []string{"", "**/vendor/**"},
	}.Normalize()
	if len(pf.Include) != 1 || pf.Include[0] != "src/**/*.go" {
		t.Fatalf("unexpected normalized include: %+v", pf.Include)
	}
	if len(pf.Exclude) != 1 || pf.Exclude[0] != "**/vendor/**" {
		t.Fatalf("unexpected normalized exclude: %+v", pf.Exclude)
	}
	pfEmpty := PathFilters{Include: []string{""}, Exclude: nil}.Normalize()
	if len(pfEmpty.Include) != 1 || pfEmpty.Include[0] != "**" || pfEmpty.Exclude == nil || len(pfEmpty.Exclude) != 0 {
		t.Fatalf("unexpected empty PathFilters.Normalize(): %+v", pfEmpty)
	}

	// IndexPolicy.Normalize fills zero/negative fields and preserves explicit values.
	polZero := (IndexPolicy{}).Normalize()
	if polZero.Depth != DefaultCloneDepth || polZero.MaxFileBytes != DefaultMaxFileBytes || polZero.EmbeddingAlias != "embedding" {
		t.Fatalf("unexpected zero IndexPolicy.Normalize(): %+v", polZero)
	}
	polCustom := IndexPolicy{
		Depth:          5,
		Docs:           false,
		Code:           true,
		Issues:         false,
		Comments:       true,
		MaxFileBytes:   2048,
		EmbeddingAlias: "embed-v2",
	}.Normalize()
	if polCustom.Depth != 5 || polCustom.MaxFileBytes != 2048 || polCustom.EmbeddingAlias != "embed-v2" || polCustom.Docs || !polCustom.Comments {
		t.Fatalf("IndexPolicy.Normalize mutated custom values: %+v", polCustom)
	}
}

func TestSecurityValidateRemoteURLAdditionalPaths(t *testing.T) {
	cases := []struct {
		name    string
		url     string
		opts    URLValidationOptions
		wantErr error
	}{
		{"empty url", "   ", URLValidationOptions{}, ErrInvalidInput},
		{"control char space", "https://github.com/org/re po.git", URLValidationOptions{}, ErrSSRFBlocked},
		{"control char del", "https://github.com/org/repo\x7f.git", URLValidationOptions{}, ErrSSRFBlocked},
		{"leading dash", "-uhttps://github.com/org/repo.git", URLValidationOptions{}, ErrSSRFBlocked},
		{"fd remote helper", "fd::17/repo", URLValidationOptions{}, ErrSSRFBlocked},
		{"local traversal in test mode", "/tmp/../etc/passwd", URLValidationOptions{AllowLocalForTest: true}, ErrSSRFBlocked},
		{"malformed url", "https://[::1:bad", URLValidationOptions{}, ErrInvalidInput},
		{"file remote host in test mode", "file://evil.example/repo.git", URLValidationOptions{AllowLocalForTest: true}, ErrSSRFBlocked},
		{"file traversal in test mode", "file:///tmp/../etc/passwd", URLValidationOptions{AllowLocalForTest: true}, ErrSSRFBlocked},
		{"file valid in test mode", "file:///tmp/safe-repo.git", URLValidationOptions{AllowLocalForTest: true}, nil},
		{"file localhost in test mode", "file://localhost/tmp/safe-repo.git", URLValidationOptions{AllowLocalForTest: true}, nil},
		{"http loopback in test mode", "http://127.0.0.1:8080/repo.git", URLValidationOptions{AllowLocalForTest: true}, nil},
		{"http localhost in test mode", "http://localhost:8080/repo.git", URLValidationOptions{AllowLocalForTest: true}, nil},
		{"unsupported ftp scheme", "ftp://example.com/repo.git", URLValidationOptions{}, ErrSSRFBlocked},
		{"unsupported git scheme", "git://github.com/org/repo.git", URLValidationOptions{}, ErrSSRFBlocked},
		{"missing host", "https:///org/repo.git", URLValidationOptions{}, ErrSSRFBlocked},
		{"mdns local blocked without allowLAN", "https://git.local/org/repo.git", URLValidationOptions{}, ErrSSRFBlocked},
		{
			"mdns local allowed with allowLAN and LAN IP",
			"https://git.local/org/repo.git",
			URLValidationOptions{
				AllowLAN: true,
				LookupIP: func(context.Context, string) ([]net.IP, error) {
					return []net.IP{net.ParseIP("192.168.10.5")}, nil
				},
			},
			nil,
		},
		{
			"dns lookup error does not block valid public hostname",
			"https://nonexistent.invalid/org/repo.git",
			URLValidationOptions{
				LookupIP: func(context.Context, string) ([]net.IP, error) {
					return nil, errors.New("nxdomain")
				},
			},
			nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateRemoteURLWithOptions(tc.url, tc.opts)
			if tc.wantErr == nil {
				if err != nil {
					t.Fatalf("ValidateRemoteURLWithOptions(%q) unexpected error: %v", tc.url, err)
				}
				return
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("ValidateRemoteURLWithOptions(%q) err=%v, want errors.Is(_, %v)", tc.url, err, tc.wantErr)
			}
		})
	}

	// Exercise defaultLookupIP directly with localhost (resolves via local hosts without network)
	// and a canceled context (returns context error immediately).
	ips, err := defaultLookupIP(context.Background(), "localhost")
	if err != nil || len(ips) == 0 {
		t.Fatalf("defaultLookupIP(localhost) = (%v, %v), want >= 1 IP", ips, err)
	}
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := defaultLookupIP(canceledCtx, "nonexistent.invalid"); err == nil {
		t.Fatal("expected error from defaultLookupIP with canceled context")
	}
}

func TestSecurityShouldSkipFileEdgeCases(t *testing.T) {
	cases := []struct {
		name     string
		path     string
		content  []byte
		maxBytes int64
		wantSkip bool
		wantWhy  string
	}{
		{"id_rsa filename", "ssh/id_rsa", []byte("data"), 0, true, "secret_key_file"},
		{"id_ed25519 filename", "id_ed25519", []byte("data"), 0, true, "secret_key_file"},
		{"p12 extension", "certs/keystore.p12", []byte("data"), 0, true, "secret_key_file"},
		{"empty content", "pkg/empty.go", []byte("   \n\t  "), 0, true, "empty_file"},
		{"invalid utf8", "pkg/bad.txt", []byte{0xff, 0xfe, 0xfd}, 0, true, "binary_file"},
		{"gitlab pat", "ci.yml", []byte("token: glpat-1234567890abcdef1234\n"), 0, true, "secret_credential_pattern"},
		{"slack token", "bot.env.example", []byte("SLACK=xoxb-1234567890-abcdef\n"), 0, true, "secret_credential_pattern"},
		{"custom limit exceeded", "main.go", []byte("package main\nfunc main(){}\n"), 10, true, "file_too_large"},
		{"custom limit zero uses default", "main.go", []byte("package main\n"), 0, false, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			skip, why := ShouldSkipFileWithLimit(tc.path, tc.content, tc.maxBytes)
			if skip != tc.wantSkip || why != tc.wantWhy {
				t.Fatalf("ShouldSkipFileWithLimit(%q) = (%v, %q), want (%v, %q)", tc.path, skip, why, tc.wantSkip, tc.wantWhy)
			}
		})
	}
}

func TestSecurityVerifyWebhookSignatureAllBranches(t *testing.T) {
	body := []byte(`{"ref":"refs/heads/main","after":"deadbeef"}`)
	secret := "whsec_unit_test_secret_123"
	now := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)

	bodyMAC := hmacSHA256([]byte(secret), body)
	bodyHex := hex.EncodeToString(bodyMAC)
	bodyB64 := base64.StdEncoding.EncodeToString(bodyMAC)

	// Guard checks
	if err := verifyWebhookSignatureAt(ProviderGitHub, "", http.Header{}, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected ErrInvalidWebhookSignature for empty secret, got %v", err)
	}
	if err := verifyWebhookSignatureAt(ProviderGitHub, secret, nil, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected ErrInvalidWebhookSignature for nil headers, got %v", err)
	}
	if err := verifyWebhookSignatureAt("bitbucket", secret, http.Header{}, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected ErrInvalidWebhookSignature for unsupported provider, got %v", err)
	}

	// GitHub error cases
	for _, sig := range []string{"", "md5=" + bodyHex, "sha256=nothex!", "sha256=abcd"} {
		h := http.Header{}
		if sig != "" {
			h.Set("X-Hub-Signature-256", sig)
		}
		if err := verifyWebhookSignatureAt(ProviderGitHub, secret, h, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
			t.Fatalf("expected ErrInvalidWebhookSignature for GitHub sig %q, got %v", sig, err)
		}
	}

	// GitLab missing header
	if err := verifyWebhookSignatureAt(ProviderGitLab, secret, http.Header{}, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected ErrInvalidWebhookSignature for missing GitLab token, got %v", err)
	}

	// Generic provider: X-Hub-Signature-256, X-FDBase-Signature, and X-FDBase-Timestamp (seconds)
	tsSec := strconv.FormatInt(now.Unix(), 10)
	genH := http.Header{}
	genH.Set("X-FDBase-Timestamp", tsSec)
	genH.Set("X-FDBase-Signature", "sha256="+bodyHex)
	if err := verifyWebhookSignatureAt(ProviderGeneric, secret, genH, body, now); err != nil {
		t.Fatalf("generic valid webhook with X-FDBase-Signature failed: %v", err)
	}
	// Expired generic timestamp
	if err := verifyWebhookSignatureAt(ProviderGeneric, secret, genH, body, now.Add(6*time.Minute)); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected replay rejection for generic webhook, got %v", err)
	}
	// Non-numeric timestamp
	badTS := http.Header{}
	badTS.Set("X-FDBase-Timestamp", "not-a-timestamp")
	badTS.Set("X-Hub-Signature-256", "sha256="+bodyHex)
	if err := verifyWebhookSignatureAt(ProviderGeneric, secret, badTS, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected error for invalid timestamp, got %v", err)
	}

	// Gitee with timestamp: body-bound base64 and hex, missing token, mismatch
	tsMS := strconv.FormatInt(now.UnixMilli(), 10)
	macBodyTS := hmacSHA256([]byte(secret), append([]byte(tsMS+"\n"), body...))

	for _, tok := range []string{
		base64.StdEncoding.EncodeToString(macBodyTS),
		hex.EncodeToString(macBodyTS),
	} {
		gh := http.Header{}
		gh.Set("X-Gitee-Timestamp", tsMS)
		gh.Set("X-Gitee-Token", tok)
		if err := verifyWebhookSignatureAt(ProviderGitee, secret, gh, body, now); err != nil {
			t.Fatalf("Gitee timestamp+body HMAC (%s) failed: %v", tok, err)
		}
	}
	missingTok := http.Header{}
	missingTok.Set("X-Gitee-Timestamp", tsMS)
	if err := verifyWebhookSignatureAt(ProviderGitee, secret, missingTok, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected error for Gitee missing token with timestamp, got %v", err)
	}
	wrongTok := http.Header{}
	wrongTok.Set("X-Gitee-Timestamp", tsMS)
	wrongTok.Set("X-Gitee-Token", "wrong-signature")
	if err := verifyWebhookSignatureAt(ProviderGitee, secret, wrongTok, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected error for Gitee mismatched HMAC, got %v", err)
	}

	// Gitee without timestamp: X-Hub-Signature-256 fallback, sha256=hex, raw hex, base64, missing, wrong
	hubH := http.Header{}
	hubH.Set("X-Hub-Signature-256", "sha256="+bodyHex)
	if err := verifyWebhookSignatureAt(ProviderGitee, secret, hubH, body, now); err != nil {
		t.Fatalf("Gitee X-Hub-Signature-256 fallback failed: %v", err)
	}
	for _, tok := range []string{"sha256=" + bodyHex, bodyHex, bodyB64} {
		h := http.Header{}
		h.Set("X-Gitee-Token", tok)
		if err := verifyWebhookSignatureAt(ProviderGitee, secret, h, body, now); err != nil {
			t.Fatalf("Gitee body HMAC token %q failed: %v", tok, err)
		}
	}
	if err := verifyWebhookSignatureAt(ProviderGitee, secret, http.Header{}, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected error for Gitee without timestamp or token, got %v", err)
	}
	badGitee := http.Header{}
	badGitee.Set("X-Gitee-Token", "invalid")
	if err := verifyWebhookSignatureAt(ProviderGitee, secret, badGitee, body, now); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected error for Gitee invalid body token, got %v", err)
	}
}

func TestIndexerLanguageURIGlobsAndMultiLangSymbols(t *testing.T) {
	langCases := map[string]string{
		"Dockerfile":         "dockerfile",
		"Dockerfile.prod":    "dockerfile",
		"Makefile":           "makefile",
		"cmd/app/main.go":    "go",
		"web/app.tsx":        "typescript",
		"web/util.mjs":       "javascript",
		"ml/train.py":        "python",
		"core/lib.rs":        "rust",
		"src/App.java":       "java",
		"db/001.sql":         "sql",
		"docs/readme.mdx":    "markdown",
		"config/app.json":    "json",
		"config/app.yaml":    "yaml",
		"Cargo.toml":         "toml",
		"scripts/deploy.sh":  "shell",
		"native/lib.h":       "c",
		"native/engine.cpp":  "cpp",
		"styles/main.scss":   "css",
		"public/index.html":  "html",
		"notes/changelog.rst": "text",
		"README.unknown":     "text",
	}
	for p, want := range langCases {
		if got := DetectLanguage(p); got != want {
			t.Errorf("DetectLanguage(%q) = %q, want %q", p, got, want)
		}
	}

	// BuildCodeSourceURI & sanitizePathForURI & BuildIssueSourceURI
	uri, err := BuildCodeSourceURI("eng-space", "repo-1", "main", "pkg/weird name?a#b;c.go")
	if err != nil {
		t.Fatalf("BuildCodeSourceURI failed: %v", err)
	}
	if !strings.Contains(uri, "pkg/weird_name_a_b_c.go") {
		t.Fatalf("expected sanitized path in URI, got %q", uri)
	}
	if _, err := BuildCodeSourceURI("eng-space", "repo-1", "main", "../escape.go"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal path, got %v", err)
	}
	if _, err := BuildCodeSourceURI("bad space!", "repo-1", "main", "a.go"); err == nil {
		t.Fatal("expected ParseURI error for invalid space slug in code URI")
	}
	if _, err := BuildIssueSourceURI("eng-space", "repo-1", 0); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for issue number 0, got %v", err)
	}
	if _, err := BuildIssueSourceURI("bad space!", "repo-1", 1); err == nil {
		t.Fatal("expected ParseURI error for invalid space slug in issue URI")
	}

	// MatchPathFilters & matchGlobSegments
	filters := PathFilters{
		Include: []string{"src/**/*.go", "docs/*.md", "pkg/?/init.go"},
		Exclude: []string{"**/testdata/**", "**/*_test.go", "src/generated/**"},
	}
	matchCases := []struct {
		path string
		want bool
	}{
		{"src/main.go", true},
		{"src/a/b/handler.go", true},
		{"src/a/handler_test.go", false},
		{"src/a/testdata/fixture.go", false},
		{"src/generated/pb.go", false},
		{"docs/guide.md", true},
		{"docs/sub/guide.md", false},
		{"pkg/a/init.go", true},
		{"pkg/ab/init.go", false},
		{"other/file.go", false},
	}
	for _, tc := range matchCases {
		if got := MatchPathFilters(tc.path, filters); got != tc.want {
			t.Errorf("MatchPathFilters(%q) = %v, want %v", tc.path, got, tc.want)
		}
	}
	if !matchGlob("**/*", "any/deep/path.txt") {
		t.Fatal("expected **/* to match any path")
	}
	if matchGlob("src/a/b.go", "src/a") {
		t.Fatal("expected longer pattern not to match shorter path")
	}

	// Empty content -> empty chunks
	if ch := ChunkCode("empty.go", "   \r\n\t  "); len(ch) != 0 {
		t.Fatalf("expected 0 chunks for whitespace file, got %d", len(ch))
	}

	// Go: generic receiver, file with no symbols, doc comments
	goGeneric := "package store\n\n/* Get fetches by id */\nfunc (s *Repo[T]) Get(id string) T { var z T; return z }\n"
	goCh := ChunkCode("store.go", goGeneric)
	foundGeneric := false
	for _, c := range goCh {
		if c.SymbolPath == "Repo.Get" && strings.Contains(c.Content, "/* Get fetches by id */") {
			foundGeneric = true
		}
	}
	if !foundGeneric {
		t.Fatalf("expected Repo.Get with doc comment, got %+v", goCh)
	}
	if cleanGoReceiver("") != "" {
		t.Fatal("expected empty cleanGoReceiver for empty input")
	}

	noSymGo := ChunkCode("const.go", "package cfg\n\nconst Version = 1\n")
	if len(noSymGo) != 1 || noSymGo[0].SymbolPath != "const.go" {
		t.Fatalf("expected single fallback chunk for symbol-less Go file, got %+v", noSymGo)
	}

	// TypeScript
	tsSrc := "// Header\nimport { x } from './x';\n\n// Service interface\nexport interface PricingSvc {\n  calc(): number;\n}\n\nexport async function computeMargin(a: number) {\n  return a * 2;\n}\n\nexport const DEFAULT_RATE = 0.15;\n"
	tsCh := ChunkCode("web/pricing.ts", tsSrc)
	tsSyms := map[string]bool{}
	for _, c := range tsCh {
		tsSyms[c.SymbolPath] = true
	}
	for _, want := range []string{"PricingSvc", "computeMargin", "DEFAULT_RATE"} {
		if !tsSyms[want] {
			t.Errorf("missing TS symbol %q in %+v", want, tsSyms)
		}
	}

	// Python: class method, async method, class scope reset, top-level function, decorators
	pySrc := "# module doc\nimport os\n\n# Engine class\nclass Engine:\n    @staticmethod\n    def start(self):\n        return True\n\n    async def stop(self):\n        return False\n\nGLOBAL_FLAG = 1\n\ndef standalone():\n    return GLOBAL_FLAG\n"
	pyCh := ChunkCode("engine.py", pySrc)
	pySyms := map[string]bool{}
	for _, c := range pyCh {
		pySyms[c.SymbolPath] = true
	}
	for _, want := range []string{"class Engine", "Engine.start", "Engine.stop", "standalone"} {
		if !pySyms[want] {
			t.Errorf("missing Python symbol %q in %+v", want, pySyms)
		}
	}

	// Rust
	rsSrc := "#[derive(Debug)]\npub struct Config {\n    pub port: u16,\n}\n\npub async fn serve(cfg: Config) {\n    println!(\"{}\", cfg.port);\n}\n"
	rsCh := ChunkCode("src/lib.rs", rsSrc)
	rsSyms := map[string]bool{}
	for _, c := range rsCh {
		rsSyms[c.SymbolPath] = true
	}
	if !rsSyms["struct Config"] || !rsSyms["fn serve"] {
		t.Fatalf("unexpected Rust symbols: %+v", rsSyms)
	}

	// Java
	javaSrc := "package com.acme;\n\n@Deprecated\npublic final class PricingService {\n    int run() { return 1; }\n}\n"
	javaCh := ChunkCode("PricingService.java", javaSrc)
	foundJava := false
	for _, c := range javaCh {
		if c.SymbolPath == "class PricingService" {
			foundJava = true
		}
	}
	if !foundJava {
		t.Fatalf("expected Java class PricingService, got %+v", javaCh)
	}

	// SQL
	sqlSrc := "-- orders table\nCREATE TABLE IF NOT EXISTS public.orders (\n  id UUID PRIMARY KEY\n);\n\nCREATE OR REPLACE FUNCTION calc_total() RETURNS INT AS $$ SELECT 1; $$ LANGUAGE SQL;\n"
	sqlCh := ChunkCode("schema.sql", sqlSrc)
	sqlSyms := map[string]bool{}
	for _, c := range sqlCh {
		sqlSyms[c.SymbolPath] = true
	}
	if !sqlSyms["public.orders"] || !sqlSyms["calc_total"] {
		t.Fatalf("unexpected SQL symbols: %+v", sqlSyms)
	}

	// Non-symbol language (YAML) & heading-less Markdown
	yamlCh := ChunkCode("config.yaml", "server:\n  port: 8080\n")
	if len(yamlCh) != 1 || yamlCh[0].Lang != "yaml" || yamlCh[0].SymbolPath != "config.yaml" {
		t.Fatalf("unexpected YAML chunk: %+v", yamlCh)
	}
	mdNoHeading := ChunkCode("notes.md", "Just a plain paragraph without headings.\nSecond line.\n")
	if len(mdNoHeading) != 1 || mdNoHeading[0].SymbolPath != "notes.md" {
		t.Fatalf("unexpected heading-less Markdown chunk: %+v", mdNoHeading)
	}

	// Markdown heading stack pop (# A -> ## B -> ### C -> ## D)
	mdNested := "# A\nintro\n## B\nb-body\n### C\nc-body\n## D\nd-body\n"
	mdNestedCh := ChunkCode("nested.md", mdNested)
	if len(mdNestedCh) != 4 || mdNestedCh[2].SymbolPath != "A > B > C" || mdNestedCh[3].SymbolPath != "A > D" {
		t.Fatalf("unexpected nested markdown breadcrumbs: %+v", mdNestedCh)
	}

	// splitSectionWithOverlap edge cases (maxTokens <= 0 and empty build*ChunkRecords)
	sec := rawSection{symbolPath: "fn", headingPath: "a.go", startLine: 1, endLine: 1, lines: []string{"line1"}}
	if res := splitSectionWithOverlap(sec, "go", 0, 0); len(res) != 1 {
		t.Fatalf("expected 1 chunk with default maxTokens, got %d", len(res))
	}
	if rows := buildCodeChunkRecords("sp", Repository{}, "main", "abc", "a.go", "uri", nil); rows != nil {
		t.Fatalf("expected nil rows for empty code chunks, got %+v", rows)
	}
	if rows := buildIssueChunkRecords("sp", Repository{}, Issue{}, "uri", nil); rows != nil {
		t.Fatalf("expected nil rows for empty issue chunks, got %+v", rows)
	}
	issRows := buildIssueChunkRecords("sp", Repository{ID: "r1", Slug: "repo"}, Issue{ID: "i1", Number: 1, Title: "T", State: "open", Labels: nil, UpdatedAt: time.Now()}, "fdb://s/ext:git-kb/issue/r1#1", []CodeChunk{{ChunkIndex: 0, Content: "hello"}})
	if len(issRows) != 1 {
		t.Fatalf("expected 1 issue chunk record, got %d", len(issRows))
	}
}

func TestGitExecutorComprehensiveLocalRepoAndErrorPaths(t *testing.T) {
	// Path, ref, and slug validation
	if _, err := MirrorPath("", "space", "repo"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty dataDir, got %v", err)
	}
	if _, err := MirrorPath(t.TempDir(), "../bad", "repo"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad spaceSlug, got %v", err)
	}
	if _, err := MirrorPath(t.TempDir(), "space", "BAD_SLUG"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad repoSlug, got %v", err)
	}
	for _, badRef := range []string{"-flag", "main..dev", "HEAD@{1}", "bad ref"} {
		if err := validateGitRef(badRef); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("validateGitRef(%q) = %v, want ErrInvalidInput", badRef, err)
		}
	}
	for _, badPath := range []string{"", "/etc/passwd", "-f", "a/../b", "a/./b", "a//b"} {
		if _, err := sanitizeRepoPath(badPath); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("sanitizeRepoPath(%q) = %v, want ErrInvalidInput", badPath, err)
		}
	}

	// Nil receiver / custom GitBin & CommandTimeout
	var nilExec *GitExecutor
	if nilExec.gitBin() != "git" || nilExec.timeout() != defaultGitTimeout {
		t.Fatal("nil GitExecutor defaults mismatch")
	}
	if !strings.Contains(strings.Join(nilExec.BuildBaseArgs(), " "), "protocol.file.allow=never") {
		t.Fatal("nil GitExecutor must default to protocol.file.allow=never")
	}
	customExec := &GitExecutor{GitBin: "git", CommandTimeout: 15 * time.Second, AllowFileProtocol: true}
	if customExec.gitBin() != "git" || customExec.timeout() != 15*time.Second {
		t.Fatal("custom GitExecutor accessors mismatch")
	}

	// sanitizeGitStderr short and >512 byte truncation
	if got := sanitizeGitStderr([]byte("  short error \n")); got != "short error" {
		t.Fatalf("unexpected short stderr: %q", got)
	}
	longErr := strings.Repeat("E", 600)
	if got := sanitizeGitStderr([]byte(longErr)); len(got) != 515 || !strings.HasSuffix(got, "...") {
		t.Fatalf("expected 512 + '...' truncation, got len=%d", len(got))
	}

	// DirSizeBytes on non-existent dir returns 0, nil
	if sz, err := DirSizeBytes(filepath.Join(t.TempDir(), "does-not-exist")); err != nil || sz != 0 {
		t.Fatalf("DirSizeBytes(missing) = (%d, %v), want (0, nil)", sz, err)
	}

	// Build a local git working repo with multiple commits, a tag, a symlink, and multiple grep hits.
	srcDir := filepath.Join(t.TempDir(), "src")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatalf("mkdir srcDir: %v", err)
	}
	runLocalGit(t, srcDir, "init", "-b", "main")
	writeTestFile(t, srcDir, "README.md", []byte("# Repo\nMATCH_ME line 2\nMATCH_ME line 3\n"))
	writeTestFile(t, srcDir, "pkg/a.go", []byte("package pkg\nfunc Alpha() string { return \"MATCH_ME\" }\n"))
	if err := os.Symlink("/etc/passwd", filepath.Join(srcDir, "sym.txt")); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	runLocalGit(t, srcDir, "add", ".")
	runLocalGit(t, srcDir, "commit", "-m", "commit one")
	commit1 := runLocalGit(t, srcDir, "rev-parse", "HEAD")
	runLocalGit(t, srcDir, "tag", "v1.0.0")

	writeTestFile(t, srcDir, "pkg/a.go", []byte("package pkg\nfunc Alpha() string { return \"MATCH_ME_V2\" }\n"))
	writeTestFile(t, srcDir, "pkg/b.go", []byte("package pkg\nfunc Beta() int { return 2 }\n"))
	runLocalGit(t, srcDir, "add", ".")
	runLocalGit(t, srcDir, "commit", "-m", "commit two")
	commit2 := runLocalGit(t, srcDir, "rev-parse", "HEAD")

	ctx := context.Background()
	g := &GitExecutor{AllowFileProtocol: true, CommandTimeout: 30 * time.Second}

	// Validation errors on SyncBareMirror
	if _, _, err := g.SyncBareMirror(ctx, "", srcDir, "main", 1, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty mirrorDir, got %v", err)
	}
	if _, _, err := g.SyncBareMirror(ctx, filepath.Join(t.TempDir(), "m.git"), "", "main", 1, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty remoteURL, got %v", err)
	}
	if _, _, err := g.SyncBareMirror(ctx, filepath.Join(t.TempDir(), "m.git"), srcDir, "bad..ref", 1, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid ref, got %v", err)
	}
	// Clone failure cleans up partial dir and returns ErrGitCommand
	badMirror := filepath.Join(t.TempDir(), "bad.git")
	if _, _, err := g.SyncBareMirror(ctx, badMirror, filepath.Join(t.TempDir(), "missing-remote"), "main", 1, nil); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand on clone failure, got %v", err)
	}
	// Production DefaultGitExecutor blocks file:// via protocol.file.allow=never
	if _, _, err := SyncBareMirror(ctx, filepath.Join(t.TempDir(), "blocked.git"), "file://"+srcDir, "main", 1); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected DefaultGitExecutor SyncBareMirror to block file://, got %v", err)
	}

	// Test run() with AuthModePAT and AuthModeDeployKey (local rev-parse exercises env & temp key cleanup)
	if out, _, err := g.run(ctx, &GitAuth{Mode: AuthModePAT, Secret: "pat_dummy"}, "--git-dir", filepath.Join(srcDir, ".git"), "rev-parse", "HEAD"); err != nil || strings.TrimSpace(string(out)) != commit2 {
		t.Fatalf("run with AuthModePAT failed: out=%q err=%v", string(out), err)
	}
	if out, _, err := g.run(ctx, &GitAuth{Mode: AuthModeDeployKey, Secret: "dummy-ssh-key-body"}, "--git-dir", filepath.Join(srcDir, ".git"), "rev-parse", "HEAD"); err != nil || strings.TrimSpace(string(out)) != commit2 {
		t.Fatalf("run with AuthModeDeployKey failed: out=%q err=%v", string(out), err)
	}

	// Clone with depth=5 (non-shallow enough to hold commit1 & commit2) and empty ref -> HEAD
	mirrorDir := filepath.Join(t.TempDir(), "mirror.git")
	before, after, err := g.SyncBareMirror(ctx, mirrorDir, srcDir, "", 5, nil)
	if err != nil || before != "" || after != commit2 {
		t.Fatalf("initial SyncBareMirror(HEAD) = (%q, %q, %v), want ('', %q, nil)", before, after, err, commit2)
	}
	// Subsequent fetch with empty ref (+HEAD:HEAD)
	before2, after2, err := g.SyncBareMirror(ctx, mirrorDir, srcDir, "", 5, nil)
	if err != nil || before2 != commit2 || after2 != commit2 {
		t.Fatalf("second SyncBareMirror(HEAD) = (%q, %q, %v)", before2, after2, err)
	}
	// Fetch a tag ref (exercises fallback fetch path -> FETCH_HEAD!)
	_, tagSHA, err := g.SyncBareMirror(ctx, mirrorDir, srcDir, "v1.0.0", 5, nil)
	if err != nil || tagSHA != commit1 {
		t.Fatalf("SyncBareMirror(tag v1.0.0) = %q err=%v, want %q", tagSHA, err, commit1)
	}
	// Fetch non-existent ref fails with ErrGitCommand
	if _, _, err := g.SyncBareMirror(ctx, mirrorDir, srcDir, "no-such-branch", 1, nil); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand for non-existent branch fetch, got %v", err)
	}
	// ResolveRef error on non-git dir
	if _, err := g.ResolveRef(ctx, t.TempDir(), "main"); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand on ResolveRef bad dir, got %v", err)
	}

	// Package-level DefaultGitExecutor read helpers work on an already-synced local bare mirror
	entries, err := ListTreeFiles(ctx, mirrorDir, "")
	if err != nil || len(entries) != 3 {
		t.Fatalf("ListTreeFiles(HEAD) = (%d entries, %v), want 3", len(entries), err)
	}
	if _, err := g.ListTreeFiles(ctx, mirrorDir, "bad..ref"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad ref in ListTreeFiles, got %v", err)
	}
	if _, err := g.ListTreeFiles(ctx, t.TempDir(), "HEAD"); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand for bad mirror in ListTreeFiles, got %v", err)
	}

	// ListTreeDir edge cases
	if _, err := g.ListTreeDir(ctx, mirrorDir, "bad..ref", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad ref in ListTreeDir, got %v", err)
	}
	if _, err := g.ListTreeDir(ctx, mirrorDir, "", "../etc"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal dir in ListTreeDir, got %v", err)
	}
	if _, err := g.ListTreeDir(ctx, t.TempDir(), "HEAD", ""); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand for bad mirror in ListTreeDir, got %v", err)
	}
	emptyDirNodes, err := g.ListTreeDir(ctx, mirrorDir, "", "nonexistent")
	if err != nil || len(emptyDirNodes) != 0 {
		t.Fatalf("expected 0 nodes for nonexistent dir, got %+v err=%v", emptyDirNodes, err)
	}

	// DiffChangedFiles: package wrapper, same commit, unreachable commits, validation
	changes, err := DiffChangedFiles(ctx, mirrorDir, commit1, commit2)
	if err != nil || len(changes) != 2 {
		t.Fatalf("DiffChangedFiles(commit1, commit2) = (%+v, %v), want 2 changes", changes, err)
	}
	sameChanges, err := g.DiffChangedFiles(ctx, mirrorDir, commit2, commit2)
	if err != nil || len(sameChanges) != 0 {
		t.Fatalf("DiffChangedFiles(same) = (%+v, %v), want empty", sameChanges, err)
	}
	if _, err := g.DiffChangedFiles(ctx, mirrorDir, "", commit2); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty beforeSHA, got %v", err)
	}
	if _, err := g.DiffChangedFiles(ctx, mirrorDir, "bad..ref", commit2); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad beforeSHA, got %v", err)
	}
	if _, err := g.DiffChangedFiles(ctx, mirrorDir, commit1, "bad..ref"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad afterSHA, got %v", err)
	}
	fakeSHA := strings.Repeat("a", 40)
	if _, err := g.DiffChangedFiles(ctx, mirrorDir, fakeSHA, commit2); !errors.Is(err, ErrCommitUnreachable) {
		t.Fatalf("expected ErrCommitUnreachable for missing beforeSHA, got %v", err)
	}
	if _, err := g.DiffChangedFiles(ctx, mirrorDir, commit1, fakeSHA); !errors.Is(err, ErrCommitUnreachable) {
		t.Fatalf("expected ErrCommitUnreachable for missing afterSHA, got %v", err)
	}

	// ReadBlob & ReadBlobWithLimit edge cases
	blob, err := ReadBlob(ctx, mirrorDir, "", "pkg/a.go")
	if err != nil || !bytes.Contains(blob, []byte("MATCH_ME_V2")) {
		t.Fatalf("ReadBlob(HEAD, pkg/a.go) failed: err=%v body=%q", err, string(blob))
	}
	if _, err := g.ReadBlobWithLimit(ctx, mirrorDir, "bad..ref", "pkg/a.go", 1024); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad ref in ReadBlobWithLimit, got %v", err)
	}
	if _, err := g.ReadBlobWithLimit(ctx, mirrorDir, "", "../etc/passwd", 1024); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for traversal path in ReadBlobWithLimit, got %v", err)
	}
	if _, err := g.ReadBlobWithLimit(ctx, mirrorDir, "", "no-such-file.go", 0); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing file, got %v", err)
	}
	if _, err := g.ReadBlobWithLimit(ctx, mirrorDir, "", "sym.txt", 1024); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for symlink read, got %v", err)
	}
	if _, err := g.ReadBlobWithLimit(ctx, mirrorDir, "", "pkg", 1024); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for directory tree read, got %v", err)
	}
	if _, err := g.ReadBlobWithLimit(ctx, mirrorDir, "", "pkg/a.go", 5); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when blob exceeds maxBytes, got %v", err)
	}
	if _, err := g.ReadBlobWithLimit(ctx, t.TempDir(), "HEAD", "pkg/a.go", 1024); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand for bad mirrorDir, got %v", err)
	}

	// BatchBlobReader edge cases: non-blob commit drain, invalid specs, closed/nil/canceled/bad-bin
	if _, err := g.OpenBatchBlobReader(ctx, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty mirrorDir in OpenBatchBlobReader, got %v", err)
	}
	cCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := g.OpenBatchBlobReader(cCtx, mirrorDir); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled in OpenBatchBlobReader, got %v", err)
	}
	badBinExec := &GitExecutor{GitBin: "nonexistent-git-binary-xyz"}
	if _, err := badBinExec.OpenBatchBlobReader(ctx, mirrorDir); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand for bad GitBin in OpenBatchBlobReader, got %v", err)
	}

	br, err := g.OpenBatchBlobReader(ctx, mirrorDir)
	if err != nil {
		t.Fatalf("OpenBatchBlobReader failed: %v", err)
	}
	if _, err := br.ReadBlob(ctx, "", 1024); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty objectSpec, got %v", err)
	}
	if _, err := br.ReadBlob(ctx, "HEAD\nevil", 1024); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for newline in objectSpec, got %v", err)
	}
	// Passing a commit SHA (non-blob) must drain cleanly and return ErrInvalidInput without breaking stream.
	if _, err := br.ReadBlob(ctx, commit2, 0); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for commit object in BatchBlobReader, got %v", err)
	}
	// Stream must still be healthy after draining commit object.
	gotAfterDrain, err := br.ReadBlob(ctx, "HEAD:pkg/b.go", 0)
	if err != nil || !bytes.Contains(gotAfterDrain, []byte("Beta")) {
		t.Fatalf("ReadBlob after non-blob drain failed: err=%v body=%q", err, string(gotAfterDrain))
	}
	if err := br.Close(); err != nil {
		t.Fatalf("BatchBlobReader.Close: %v", err)
	}
	// Idempotent second Close & ReadBlob on closed reader
	if err := br.Close(); err != nil {
		t.Fatalf("second Close should return nil, got %v", err)
	}
	if _, err := br.ReadBlob(ctx, "HEAD:pkg/b.go", 1024); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand on closed BatchBlobReader, got %v", err)
	}
	var nilReader *BatchBlobReader
	if err := nilReader.Close(); err != nil {
		t.Fatalf("nil BatchBlobReader.Close should return nil, got %v", err)
	}
	if _, err := nilReader.ReadBlob(ctx, "HEAD:pkg/b.go", 1024); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand on nil BatchBlobReader, got %v", err)
	}

	// Log: package wrapper, limit bounds, errors
	logs, err := Log(ctx, mirrorDir, "", 0)
	if err != nil || len(logs) != 2 || logs[0].Commit != commit2 || logs[1].Commit != commit1 {
		t.Fatalf("Log(HEAD, 0) = (%+v, %v)", logs, err)
	}
	logsCapped, err := g.Log(ctx, mirrorDir, "HEAD", maxLogLimit+50)
	if err != nil || len(logsCapped) != 2 {
		t.Fatalf("Log(clamped) = (%+v, %v)", logsCapped, err)
	}
	if _, err := g.Log(ctx, mirrorDir, "bad..ref", 5); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad ref in Log, got %v", err)
	}
	if _, err := g.Log(ctx, t.TempDir(), "HEAD", 5); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand for bad mirror in Log, got %v", err)
	}

	// Grep: package wrapper, limit truncation, no-match exit code 1 -> empty slice, errors
	matchesAll, err := Grep(ctx, mirrorDir, "", "MATCH_ME", 0)
	if err != nil || len(matchesAll) != 3 {
		t.Fatalf("Grep(MATCH_ME) = (%+v, %v), want 3 matches", matchesAll, err)
	}
	matchesLim, err := g.Grep(ctx, mirrorDir, "HEAD", "MATCH_ME", 1)
	if err != nil || len(matchesLim) != 1 {
		t.Fatalf("Grep(limit=1) = (%+v, %v), want 1 match", matchesLim, err)
	}
	matchesOverMax, err := g.Grep(ctx, mirrorDir, "HEAD", "MATCH_ME", maxGrepLimit+50)
	if err != nil || len(matchesOverMax) != 3 {
		t.Fatalf("Grep(over max) = (%+v, %v)", matchesOverMax, err)
	}
	noMatches, err := g.Grep(ctx, mirrorDir, "HEAD", "TOKEN_THAT_DOES_NOT_EXIST_999", 10)
	if err != nil || noMatches == nil || len(noMatches) != 0 {
		t.Fatalf("Grep(no match) = (%+v, %v), want empty non-nil slice", noMatches, err)
	}
	if _, err := g.Grep(ctx, mirrorDir, "bad..ref", "x", 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad ref in Grep, got %v", err)
	}
	if _, err := g.Grep(ctx, mirrorDir, "HEAD", "   ", 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty pattern in Grep, got %v", err)
	}
	if _, err := g.Grep(ctx, t.TempDir(), "HEAD", "x", 10); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand for bad mirror in Grep, got %v", err)
	}
}
