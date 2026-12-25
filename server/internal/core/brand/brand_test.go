package brand

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestManager_DefaultFallbackAndSaveCache(t *testing.T) {
	dir := t.TempDir()
	mgr := NewManager(dir)

	// Missing brand.json falls back to embedded FDBase V5 bilingual defaults.
	cfg := mgr.Current()
	if cfg.BrandName != "FDBase" {
		t.Fatalf("default BrandName = %q, want FDBase", cfg.BrandName)
	}
	if cfg.DefaultLocale != "en" {
		t.Fatalf("default DefaultLocale = %q, want en", cfg.DefaultLocale)
	}
	if cfg.Locales["zh-CN"].BrandName != "FDBase" {
		t.Fatalf("default zh-CN brandName = %q", cfg.Locales["zh-CN"].BrandName)
	}

	// Mutating returned config must not mutate manager cache.
	cfg.Locales["en"] = LocaleBrand{BrandName: "Mutated"}
	if mgr.Current().Locales["en"].BrandName != "FDBase" {
		t.Fatalf("Current() returned non-isolated map")
	}

	// Save custom brand.json and verify reload.
	custom := DefaultConfig()
	custom.BrandName = "Acme AI Box"
	custom.Locales["en"] = LocaleBrand{BrandName: "Acme AI Box", Tagline: "Enterprise AI"}
	custom.Locales["zh-CN"] = LocaleBrand{BrandName: "极光盒子", Tagline: "企业级私有 AI"}
	custom.Palette.AccentColor = "#2563eb"

	if err := mgr.Save(custom); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	got := mgr.Current()
	if got.BrandName != "Acme AI Box" || got.Palette.AccentColor != "#2563eb" {
		t.Fatalf("after Save, got %+v", got)
	}

	// Simulate external file edit with a bumped mtime to confirm mtime-based cache invalidation.
	updated := custom.Clone()
	updated.BrandName = "Updated OEM Box"
	raw, err := json.MarshalIndent(updated, "", "  ")
	if err != nil {
		t.Fatalf("marshal updated: %v", err)
	}
	fp := filepath.Join(dir, DefaultFilename)
	if err := os.WriteFile(fp, raw, 0o644); err != nil {
		t.Fatalf("write updated brand.json: %v", err)
	}
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(fp, future, future); err != nil {
		t.Fatalf("chtimes: %v", err)
	}

	reloaded := mgr.Current()
	if reloaded.BrandName != "Updated OEM Box" {
		t.Fatalf("expected mtime cache reload to pick up Updated OEM Box, got %q", reloaded.BrandName)
	}

	// Corrupt JSON must not crash or erase last valid config.
	if err := os.WriteFile(fp, []byte("{corrupt"), 0o644); err != nil {
		t.Fatalf("write corrupt: %v", err)
	}
	future2 := future.Add(2 * time.Second)
	_ = os.Chtimes(fp, future2, future2)
	stillSafe := mgr.Current()
	if stillSafe.BrandName != "Updated OEM Box" {
		t.Fatalf("corrupt file should retain last valid config, got %q", stillSafe.BrandName)
	}
}

func TestManager_ConcurrentAccess(t *testing.T) {
	mgr := NewManager(t.TempDir())
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for range 20 {
				if id == 0 {
					c := DefaultConfig()
					c.BrandName = "ConcurrentBox"
					_ = mgr.Save(c)
				} else {
					_ = mgr.Current()
				}
			}
		}(i)
	}
	wg.Wait()
}

func TestInjectHTML_BilingualSwitching(t *testing.T) {
	templateHTML := []byte(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Fallback Title</title>
    <!--FDBASE_BRAND-->
  </head>
  <body><div id="root"></div></body>
</html>`)

	cfg := DefaultConfig()

	// English locale
	enOut := string(InjectHTML(cfg, templateHTML, "en-US"))
	if strings.Contains(enOut, BrandPlaceholder) {
		t.Fatalf("placeholder was not replaced")
	}
	if strings.Count(enOut, "<title>") != 1 {
		t.Fatalf("expected exactly one <title> tag, got output:\n%s", enOut)
	}
	if !strings.Contains(enOut, "<title>FDBase</title>") {
		t.Fatalf("expected English title, got:\n%s", enOut)
	}
	if !strings.Contains(enOut, `"activeLocale":"en"`) {
		t.Fatalf("expected activeLocale=en in injected JSON, got:\n%s", enOut)
	}

	// Chinese locale
	zhOut := string(InjectHTML(cfg, templateHTML, "zh-CN"))
	if !strings.Contains(zhOut, "<title>FDBase</title>") {
		t.Fatalf("expected Chinese title, got:\n%s", zhOut)
	}
	if !strings.Contains(zhOut, `"activeLocale":"zh-CN"`) {
		t.Fatalf("expected activeLocale=zh-CN in injected JSON, got:\n%s", zhOut)
	}
	if !strings.Contains(zhOut, `--fdbase-accent:#006fca;`) {
		t.Fatalf("expected palette CSS variables injected, got:\n%s", zhOut)
	}

	// Accept-Language helper
	if got := LocaleFromAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8"); got != "zh-CN" {
		t.Fatalf("LocaleFromAcceptLanguage = %q, want zh-CN", got)
	}
	if got := LocaleFromAcceptLanguage("zh"); got != "zh-CN" {
		t.Fatalf("LocaleFromAcceptLanguage(zh) = %q, want zh-CN", got)
	}
}

func TestInjectHTML_XSSAndCSSInjectionDefense(t *testing.T) {
	templateHTML := []byte(`<!doctype html><html><head><!--FDBASE_BRAND--></head><body></body></html>`)

	xssPayload := `Evil</script><script>alert('xss')</script><!--bad-->` + "\u2028\u2029"
	cssInjection := `#123456; } </style><script>alert('css')</script>`

	cfg := DefaultConfig()
	cfg.BrandName = xssPayload
	cfg.Tagline = xssPayload
	cfg.Locales["en"] = LocaleBrand{
		BrandName: xssPayload,
		Tagline:   xssPayload,
	}
	cfg.Palette.AccentColor = cssInjection
	cfg.Palette.CanvasLight = `url(javascript:alert(1))`

	out := InjectHTML(cfg, templateHTML, "en")
	outStr := string(out)

	// Must have exactly one <script> opening and closing tag (the brand bootstrap script itself).
	if strings.Count(outStr, "<script>") != 1 || strings.Count(outStr, "</script>") != 1 {
		t.Fatalf("XSS breakout detected! script tag counts mismatch:\n%s", outStr)
	}
	if strings.Contains(outStr, "alert('css')") || strings.Contains(outStr, "javascript:alert") {
		t.Fatalf("CSS injection was not sanitized:\n%s", outStr)
	}
	// Extract the JSON assigned to window.__FDBASE_BRAND__ and verify it parses cleanly back to original data.
	startMarker := []byte("window.__FDBASE_BRAND__=")
	startIdx := bytes.Index(out, startMarker)
	if startIdx < 0 {
		t.Fatalf("missing window.__FDBASE_BRAND__ assignment")
	}
	rest := out[startIdx+len(startMarker):]
	endIdx := bytes.Index(rest, []byte(";</script>"))
	if endIdx < 0 {
		t.Fatalf("missing script terminator")
	}
	jsonBytes := rest[:endIdx]

	if bytes.Contains(jsonBytes, []byte("\u2028")) || bytes.Contains(jsonBytes, []byte("\u2029")) {
		t.Fatalf("unescaped JS line separators found in script payload")
	}
	if bytes.Contains(jsonBytes, []byte("</script>")) || bytes.Contains(jsonBytes, []byte("<!--")) {
		t.Fatalf("raw </script> or <!-- found in script payload")
	}

	var decoded InjectedBrand
	if err := json.Unmarshal(jsonBytes, &decoded); err != nil {
		t.Fatalf("injected JSON is invalid: %v\nraw=%s", err, string(jsonBytes))
	}
	if decoded.ActiveBrandName != xssPayload {
		t.Fatalf("decoded ActiveBrandName = %q, want %q", decoded.ActiveBrandName, xssPayload)
	}
	if decoded.Palette.AccentColor != DefaultConfig().Palette.AccentColor {
		t.Fatalf("sanitized Palette.AccentColor = %q, want default", decoded.Palette.AccentColor)
	}
	if decoded.Palette.CanvasLight != DefaultConfig().Palette.CanvasLight {
		t.Fatalf("sanitized Palette.CanvasLight = %q, want default", decoded.Palette.CanvasLight)
	}
}

func TestInjectHTML_FallbackWithoutMarker(t *testing.T) {
	noMarker := []byte(`<!doctype html><html><head><title>Old</title></head><body></body></html>`)
	out := string(InjectHTML(DefaultConfig(), noMarker, "zh-CN"))
	if !strings.Contains(out, "<title>FDBase</title>") {
		t.Fatalf("expected fallback injection before </head>, got:\n%s", out)
	}
	if !strings.Contains(out, "window.__FDBASE_BRAND__=") {
		t.Fatalf("expected window.__FDBASE_BRAND__ injected before </head>")
	}
}

func TestInjectHTML_NoLiteralBackslashNewline(t *testing.T) {
	templateHTML := []byte(`<!doctype html><html><head><!--FDBASE_BRAND--></head><body><div id="root"></div></body></html>`)
	cfg := DefaultConfig()
	for _, out := range []string{
		string(InjectHTML(cfg, templateHTML, "en")),
		string(InjectHTMLWithNonce(cfg, templateHTML, "zh-CN", "nonce123")),
	} {
		if strings.Contains(out, `</style>\n<script`) {
			t.Fatalf("injected brand HTML must not contain literal \\n between </style> and <script>:\n%s", out)
		}
		if !strings.Contains(out, "</style>\n<script") {
			t.Fatalf("expected real LF newline between </style> and <script>:\n%s", out)
		}
	}
}

func TestInjectHTML_OpenSourceAttributionLocked(t *testing.T) {
	templateHTML := []byte(`<!doctype html><html><head><!--FDBASE_BRAND--></head><body></body></html>`)
	cfg := DefaultConfig()
	cfg.BrandName = "Custom Workspace"
	cfg.Ecosystem = "CustomOrg"
	cfg.Locales["zh-CN"] = LocaleBrand{BrandName: "定制工作台", Tagline: "内部使用"}

	out := InjectHTML(cfg, templateHTML, "zh-CN")
	startMarker := []byte("window.__FDBASE_BRAND__=")
	startIdx := bytes.Index(out, startMarker)
	if startIdx < 0 {
		t.Fatalf("missing window.__FDBASE_BRAND__ assignment")
	}
	rest := out[startIdx+len(startMarker):]
	endIdx := bytes.Index(rest, []byte(";</script>"))
	if endIdx < 0 {
		t.Fatalf("missing script terminator")
	}

	var decoded InjectedBrand
	if err := json.Unmarshal(rest[:endIdx], &decoded); err != nil {
		t.Fatalf("unmarshal injected brand: %v", err)
	}
	if !decoded.AttributionLocked {
		t.Fatalf("expected AttributionLocked=true in open-source edition")
	}
	if decoded.PoweredBy != PoweredByLabel {
		t.Fatalf("PoweredBy = %q, want %q", decoded.PoweredBy, PoweredByLabel)
	}
}
