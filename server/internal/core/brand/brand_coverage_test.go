package brand

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestConfig_MergeDefaultsAndResolveLocale(t *testing.T) {
	// Completely empty config must inherit every required default field.
	merged := (Config{}).MergeDefaults()
	def := DefaultConfig()
	if merged.SchemaVersion != def.SchemaVersion ||
		merged.BrandName != def.BrandName ||
		merged.DefaultLocale != def.DefaultLocale ||
		merged.Tagline != def.Tagline ||
		merged.Ecosystem != def.Ecosystem ||
		merged.DesignSystem.ID != def.DesignSystem.ID ||
		merged.DesignSystem.Name != def.DesignSystem.Name ||
		merged.DesignSystem.Version != def.DesignSystem.Version ||
		merged.DesignSystem.Canvas != def.DesignSystem.Canvas ||
		merged.DesignSystem.AccentPreset != def.DesignSystem.AccentPreset ||
		merged.DesignSystem.FontPreset != def.DesignSystem.FontPreset ||
		merged.DesignSystem.Density != def.DesignSystem.Density ||
		merged.Palette != def.Palette ||
		merged.Assets.Favicon != def.Assets.Favicon ||
		merged.Desktop.AppID != def.Desktop.AppID ||
		merged.Desktop.ProtocolScheme != def.Desktop.ProtocolScheme {
		t.Fatalf("MergeDefaults on zero Config missed default fields:\ngot  %+v\nwant %+v", merged, def)
	}
	if len(merged.Locales) != len(def.Locales) {
		t.Fatalf("expected default locales populated, got %+v", merged.Locales)
	}

	// Partial locale entries inherit top-level BrandName and Tagline when blank.
	partial := Config{
		BrandName: "NovaBox",
		Tagline:   "Private AI Cloud",
		Locales: map[string]LocaleBrand{
			"fr-FR": {BrandName: "  ", Tagline: ""},
		},
	}.MergeDefaults()
	if got := partial.Locales["fr-FR"]; got.BrandName != "NovaBox" || got.Tagline != "Private AI Cloud" {
		t.Fatalf("expected blank locale fields to inherit top-level values, got %+v", got)
	}

	// ResolveLocale: exact match, case-insensitive, base-language, prefix match, default fallback, bare fallback.
	cfg := Config{
		BrandName:     "TopBrand",
		Tagline:       "TopTag",
		DefaultLocale: "zh-CN",
		Locales: map[string]LocaleBrand{
			"en":    {BrandName: "EnglishBrand", Tagline: ""},
			"zh-CN": {BrandName: "", Tagline: "中文标语"},
			"fr-FR": {BrandName: "MarqueFR", Tagline: "SloganFR"},
		},
	}

	loc, name, tag := cfg.ResolveLocale("EN-gb")
	if loc != "en" || name != "EnglishBrand" || tag != "TopTag" {
		t.Fatalf("ResolveLocale(EN-gb) = (%q,%q,%q), want (en,EnglishBrand,TopTag)", loc, name, tag)
	}

	loc, name, tag = cfg.ResolveLocale("zh_cn")
	if loc != "zh-CN" || name != "TopBrand" || tag != "中文标语" {
		t.Fatalf("ResolveLocale(zh_cn) = (%q,%q,%q), want (zh-CN,TopBrand,中文标语)", loc, name, tag)
	}

	// Prefix match: "fr" matches "fr-FR", and "zh-TW" matches "zh-CN".
	loc, name, tag = cfg.ResolveLocale("fr")
	if loc != "fr-FR" || name != "MarqueFR" || tag != "SloganFR" {
		t.Fatalf("ResolveLocale(fr) = (%q,%q,%q), want (fr-FR,MarqueFR,SloganFR)", loc, name, tag)
	}

	// Unknown requested locale falls back to DefaultLocale ("zh-CN").
	loc, name, tag = cfg.ResolveLocale("ja-JP")
	if loc != "zh-CN" || name != "TopBrand" || tag != "中文标语" {
		t.Fatalf("ResolveLocale(ja-JP) fallback = (%q,%q,%q), want (zh-CN,TopBrand,中文标语)", loc, name, tag)
	}

	// Neither requested nor default exists in Locales, and DefaultLocale is blank -> falls back to "en" / "FDBase".
	bare := Config{Tagline: "BareTag"}
	loc, name, tag = bare.ResolveLocale("ja-JP")
	if loc != "en" || name != "FDBase" || tag != "BareTag" {
		t.Fatalf("ResolveLocale on bare Config = (%q,%q,%q), want (en,FDBase,BareTag)", loc, name, tag)
	}
}

func TestLocaleFromAcceptLanguageAndNormalize(t *testing.T) {
	cases := map[string]string{
		"":                        "",
		"   ":                     "",
		"*":                       "",
		"zh_Hans_CN,en;q=0.7":     "zh-Hans-CN",
		"en_us;q=0.9,zh-CN;q=0.8": "en-US",
		"zh":                      "zh-CN",
		"fr":                      "fr",
	}
	for header, want := range cases {
		if got := LocaleFromAcceptLanguage(header); got != want {
			t.Errorf("LocaleFromAcceptLanguage(%q) = %q, want %q", header, got, want)
		}
	}
}

func TestInjectHTMLWithNonce_SecurityAndEdgeCases(t *testing.T) {
	cfg := DefaultConfig()
	cfg.Palette.AccentColor = "oklch(0.62 0.19 255)"
	cfg.Palette.AccentColorDark = "rgba(0, 104, 192, 0.9)"
	cfg.Palette.BorderLight = "   "

	// Empty HTML returns empty.
	if out := InjectHTMLWithNonce(cfg, nil, "en", "validNonce1234"); len(out) != 0 {
		t.Fatalf("expected empty output for nil HTML, got %q", string(out))
	}

	// HTML without placeholder and without </head> returns unchanged.
	fragment := []byte(`<div>plain fragment</div>`)
	if out := InjectHTMLWithNonce(cfg, fragment, "en", "validNonce1234"); string(out) != string(fragment) {
		t.Fatalf("expected fragment unchanged, got %q", string(out))
	}

	// Valid CSP nonce attaches nonce attribute to both <style> and <script>.
	tmpl := []byte(`<!doctype html><html><head><!--FDBASE_BRAND--></head><body></body></html>`)
	nonce := "AbCdEf0123456789+/=_-"
	withNonce := string(InjectHTMLWithNonce(cfg, tmpl, "en", "  "+nonce+"  "))
	wantStyle := `<style id="fdbase-brand-vars" nonce="` + nonce + `">`
	wantScript := `<script nonce="` + nonce + `">window.__FDBASE_BRAND__=`
	if !strings.Contains(withNonce, wantStyle) {
		t.Fatalf("missing nonced style tag:\n%s", withNonce)
	}
	if !strings.Contains(withNonce, wantScript) {
		t.Fatalf("missing nonced script tag:\n%s", withNonce)
	}
	// Allowed functional CSS colors preserved; blank color falls back to default.
	if !strings.Contains(withNonce, "--fdbase-accent:oklch(0.62 0.19 255);") {
		t.Fatalf("expected valid oklch color preserved:\n%s", withNonce)
	}
	if !strings.Contains(withNonce, "--fdbase-accent:rgba(0, 104, 192, 0.9);") {
		t.Fatalf("expected valid rgba dark color preserved:\n%s", withNonce)
	}

	// Malicious or too-short CSP nonces must be completely dropped.
	for _, badNonce := range []string{"short", `" onload="alert(1)`, "has space 12345678", "<script>12345678"} {
		out := string(InjectHTMLWithNonce(cfg, tmpl, "en", badNonce))
		if strings.Contains(out, "nonce=") {
			t.Fatalf("expected invalid nonce %q to be stripped, got:\n%s", badNonce, out)
		}
	}

	// Unmarshalable JSON defensively returns "{}".
	if got := marshalScriptSafeJSON(make(chan int)); got != "{}" {
		t.Fatalf("marshalScriptSafeJSON(chan) = %q, want {}", got)
	}
}

func TestManager_InMemoryDeleteAndErrorPaths(t *testing.T) {
	// In-memory manager (empty dataDir).
	mem := NewManager("")
	if mem.FilePath() != "" {
		t.Fatalf("expected empty FilePath for in-memory manager, got %q", mem.FilePath())
	}
	if mem.Current().BrandName != "FDBase" {
		t.Fatalf("expected default brand name from in-memory manager")
	}
	custom := DefaultConfig()
	custom.BrandName = "MemoryBrand"
	custom.Locales["en"] = LocaleBrand{BrandName: "MemoryBrand", Tagline: "In-Memory AI"}
	if err := mem.Save(custom); err != nil {
		t.Fatalf("in-memory Save failed: %v", err)
	}
	if got := mem.Current().BrandName; got != "MemoryBrand" {
		t.Fatalf("in-memory Current() = %q, want MemoryBrand", got)
	}

	// Manager.InjectHTML & Manager.InjectHTMLWithNonce delegate cleanly.
	tmpl := []byte(`<html><head><!--FDBASE_BRAND--></head></html>`)
	if out := string(mem.InjectHTML(tmpl, "en")); !strings.Contains(out, "<title>MemoryBrand</title>") {
		t.Fatalf("Manager.InjectHTML missing MemoryBrand:\n%s", out)
	}
	if out := string(mem.InjectHTMLWithNonce(tmpl, "en", "Nonce12345678")); !strings.Contains(out, `nonce="Nonce12345678"`) {
		t.Fatalf("Manager.InjectHTMLWithNonce missing nonce:\n%s", out)
	}

	// File-backed manager: FilePath, Save, Delete -> fallback to default cache fast path.
	dir := t.TempDir()
	mgr := NewManager(dir)
	wantPath := filepath.Join(dir, DefaultFilename)
	if mgr.FilePath() != wantPath {
		t.Fatalf("FilePath() = %q, want %q", mgr.FilePath(), wantPath)
	}
	if err := mgr.Save(custom); err != nil {
		t.Fatalf("Save failed: %v", err)
	}
	if err := os.Remove(wantPath); err != nil {
		t.Fatalf("remove brand.json: %v", err)
	}
	if got := mgr.Current().BrandName; got != "FDBase" {
		t.Fatalf("after removing brand.json, expected default FDBase, got %q", got)
	}
	// Second read hits cached absent-file fast path.
	if got := mgr.Current().BrandName; got != "FDBase" {
		t.Fatalf("second absent-file read expected FDBase, got %q", got)
	}

	// Unreadable brand.json (directory at brand.json path) retains cached config safely.
	if err := os.Mkdir(wantPath, 0o755); err != nil {
		t.Fatalf("mkdir brand.json: %v", err)
	}
	if got := mgr.Current().BrandName; got != "FDBase" {
		t.Fatalf("expected directory-at-brand.json read error to fall back safely, got %q", got)
	}

	// Save fails cleanly when dataDir is a regular file (MkdirAll fails).
	blocker := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
		t.Fatalf("write blocker file: %v", err)
	}
	badMgr := NewManager(blocker)
	if err := badMgr.Save(custom); err == nil {
		t.Fatal("expected Save to fail when dataDir is a regular file")
	}

	// Save fails cleanly when dataDir is read-only (CreateTemp fails), skipping under root.
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		roDir := filepath.Join(t.TempDir(), "readonly")
		if err := os.MkdirAll(roDir, 0o555); err != nil {
			t.Fatalf("mkdir readonly: %v", err)
		}
		t.Cleanup(func() { _ = os.Chmod(roDir, 0o755) })
		roMgr := NewManager(roDir)
		if err := roMgr.Save(custom); err == nil {
			t.Fatal("expected Save to fail in read-only directory")
		}
	}
}
