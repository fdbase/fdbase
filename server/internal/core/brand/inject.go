package brand

import (
	"bytes"
	"encoding/json"
	"fmt"
	"html"
	"regexp"
	"strings"
)

var (
	// Matches an existing <title>...</title> tag in index.html so we do not emit duplicate titles.
	titleTagRe = regexp.MustCompile(`(?is)<title\b[^>]*>.*?</title>`)

	// Strict whitelist for CSS colors to eliminate any CSS-injection vector via brand.json palette fields.
	safeHexColorRe = regexp.MustCompile(`^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$`)
	safeFnColorRe  = regexp.MustCompile(`^(?:oklch|rgb|rgba|hsl|hsla)\([0-9a-zA-Z.,%\s/+-]{1,64}\)$`)
	safeNonceRe    = regexp.MustCompile(`^[A-Za-z0-9+/=_-]{8,128}$`)
)

// InjectHTML replaces <!--FDBASE_BRAND--> in indexHTML with dynamic <title>, brand palette CSS
// variables, and an XSS-safe <script>window.__FDBASE_BRAND__=...</script> payload.
// If <!--FDBASE_BRAND--> is not present, it falls back to injecting immediately before </head>.
func InjectHTML(cfg Config, indexHTML []byte, locale string) []byte {
	return InjectHTMLWithNonce(cfg, indexHTML, locale, "")
}

// InjectHTMLWithNonce behaves like InjectHTML and attaches a strict CSP nonce attribute to the
// injected inline <style> and <script> tags when cspNonce is non-empty and valid.
func InjectHTMLWithNonce(cfg Config, indexHTML []byte, locale string, cspNonce string) []byte {
	if len(indexHTML) == 0 {
		return indexHTML
	}

	normalized := cfg.MergeDefaults()
	normalized.Palette = sanitizePalette(normalized.Palette)
	effectiveLocale, activeName, activeTagline := normalized.ResolveLocale(locale)

	injected := InjectedBrand{
		Config:          normalized,
		ActiveLocale:    effectiveLocale,
		ActiveBrandName: activeName,
		ActiveTagline:   activeTagline,
	}

	snippet := buildInjectionSnippet(injected, sanitizeCSPNonce(cspNonce))

	marker := []byte(BrandPlaceholder)
	if bytes.Contains(indexHTML, marker) {
		// Remove any static fallback <title>...</title> so the injected dynamic <title> is authoritative.
		cleaned := titleTagRe.ReplaceAll(indexHTML, nil)
		return bytes.Replace(cleaned, marker, snippet, 1)
	}

	// Fallback: inject before closing </head> if marker is absent.
	lower := bytes.ToLower(indexHTML)
	idx := bytes.Index(lower, []byte("</head>"))
	if idx >= 0 {
		cleanedHead := titleTagRe.ReplaceAll(indexHTML[:idx], nil)
		var out bytes.Buffer
		out.Grow(len(cleanedHead) + len(snippet) + len(indexHTML[idx:]) + 2)
		out.Write(cleanedHead)
		out.Write(snippet)
		out.WriteByte('\n')
		out.Write(indexHTML[idx:])
		return out.Bytes()
	}

	return indexHTML
}

func sanitizeCSPNonce(raw string) string {
	n := strings.TrimSpace(raw)
	if safeNonceRe.MatchString(n) {
		return n
	}
	return ""
}

func buildInjectionSnippet(b InjectedBrand, cspNonce string) []byte {
	def := DefaultConfig().Palette

	canvasLight := sanitizeCSSColor(b.Palette.CanvasLight, def.CanvasLight)
	canvasDark := sanitizeCSSColor(b.Palette.CanvasDark, def.CanvasDark)
	surfaceLight := sanitizeCSSColor(b.Palette.SurfaceLight, def.SurfaceLight)
	surfaceDark := sanitizeCSSColor(b.Palette.SurfaceDark, def.SurfaceDark)
	borderLight := sanitizeCSSColor(b.Palette.BorderLight, def.BorderLight)
	borderDark := sanitizeCSSColor(b.Palette.BorderDark, def.BorderDark)
	accentLight := sanitizeCSSColor(b.Palette.AccentColor, def.AccentColor)
	accentDark := sanitizeCSSColor(b.Palette.AccentColorDark, def.AccentColorDark)
	inkMutedLight := sanitizeCSSColor(b.Palette.InkMutedLight, def.InkMutedLight)
	inkMutedDark := sanitizeCSSColor(b.Palette.InkMutedDark, def.InkMutedDark)

	safeJSON := marshalScriptSafeJSON(b)
	escapedTitle := html.EscapeString(b.ActiveBrandName)
	nonceAttr := ""
	if cspNonce != "" {
		nonceAttr = ` nonce="` + cspNonce + `"`
	}

	var sb strings.Builder
	sb.Grow(len(safeJSON) + 512)
	sb.WriteString("<title>")
	sb.WriteString(escapedTitle)
	sb.WriteString("</title>\n")
	sb.WriteString(`<style id="fdbase-brand-vars"`)
	sb.WriteString(nonceAttr)
	sb.WriteString(`>`)
	fmt.Fprintf(&sb,
		`:root{--fdbase-canvas:%s;--fdbase-surface:%s;--fdbase-border:%s;--fdbase-accent:%s;--fdbase-accent-soft:color-mix(in oklch,%s 12%%,transparent);--fdbase-ink-muted:%s;}`+
			`.dark,[data-theme="dark"]{--fdbase-canvas:%s;--fdbase-surface:%s;--fdbase-border:%s;--fdbase-accent:%s;--fdbase-accent-soft:color-mix(in oklch,%s 16%%,transparent);--fdbase-ink-muted:%s;}`,
		canvasLight, surfaceLight, borderLight, accentLight, accentLight, inkMutedLight,
		canvasDark, surfaceDark, borderDark, accentDark, accentDark, inkMutedDark,
	)
	sb.WriteString("</style>\n")
	sb.WriteString("<script")
	sb.WriteString(nonceAttr)
	sb.WriteString(">window.__FDBASE_BRAND__=")
	sb.WriteString(safeJSON)
	sb.WriteString(";</script>")

	return []byte(sb.String())
}

// marshalScriptSafeJSON encodes v to JSON safe for direct embedding inside an HTML <script> tag.
// Go's encoding/json already escapes <, >, and & as \u003c, \u003e, and \u0026; we additionally
// escape U+2028, U+2029, and defensively neutralize any </ or <!-- sequences.
func marshalScriptSafeJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	s := string(raw)
	replacer := strings.NewReplacer(
		"</", `<\/`,
		"<!--", `\u003c!--`,
		"-->", `--\u003e`,
		"\u2028", `\u2028`,
		"\u2029", `\u2029`,
	)
	return replacer.Replace(s)
}

func sanitizePalette(p Palette) Palette {
	def := DefaultConfig().Palette
	p.CanvasLight = sanitizeCSSColor(p.CanvasLight, def.CanvasLight)
	p.CanvasDark = sanitizeCSSColor(p.CanvasDark, def.CanvasDark)
	p.SurfaceLight = sanitizeCSSColor(p.SurfaceLight, def.SurfaceLight)
	p.SurfaceDark = sanitizeCSSColor(p.SurfaceDark, def.SurfaceDark)
	p.BorderLight = sanitizeCSSColor(p.BorderLight, def.BorderLight)
	p.BorderDark = sanitizeCSSColor(p.BorderDark, def.BorderDark)
	p.AccentColor = sanitizeCSSColor(p.AccentColor, def.AccentColor)
	p.AccentColorDark = sanitizeCSSColor(p.AccentColorDark, def.AccentColorDark)
	p.InkMutedLight = sanitizeCSSColor(p.InkMutedLight, def.InkMutedLight)
	p.InkMutedDark = sanitizeCSSColor(p.InkMutedDark, def.InkMutedDark)
	return p
}

func sanitizeCSSColor(raw, fallback string) string {
	c := strings.TrimSpace(raw)
	if c == "" {
		return fallback
	}
	if safeHexColorRe.MatchString(c) || safeFnColorRe.MatchString(c) {
		return c
	}
	return fallback
}
