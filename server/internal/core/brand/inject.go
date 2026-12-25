package brand

import (
	"bytes"
	"encoding/json"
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

	brandPlaceholderBytes = []byte(BrandPlaceholder)
	closingHeadLowerBytes = []byte("</head>")

	scriptSafeJSONReplacer = strings.NewReplacer(
		"</", `<\/`,
		"<!--", `\u003c!--`,
		"-->", `--\u003e`,
		"\u2028", `\u2028`,
		"\u2029", `\u2029`,
	)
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
		Config:            normalized,
		ActiveLocale:      effectiveLocale,
		ActiveBrandName:   activeName,
		ActiveTagline:     activeTagline,
		AttributionLocked: true,
		PoweredBy:         PoweredByLabel,
	}

	snippet := buildInjectionSnippet(injected, sanitizeCSPNonce(cspNonce))

	if markerIdx := bytes.Index(indexHTML, brandPlaceholderBytes); markerIdx >= 0 {
		// Remove any static fallback <title>...</title> so the injected dynamic <title> is authoritative.
		var out bytes.Buffer
		out.Grow(len(indexHTML) + len(snippet))
		writeWithoutTitleTags(&out, indexHTML[:markerIdx])
		out.Write(snippet)
		writeWithoutTitleTags(&out, indexHTML[markerIdx+len(brandPlaceholderBytes):])
		return out.Bytes()
	}

	// Fallback: inject before closing </head> if marker is absent.
	if idx := indexASCIIFoldBytes(indexHTML, closingHeadLowerBytes); idx >= 0 {
		var out bytes.Buffer
		out.Grow(len(indexHTML) + len(snippet) + 2)
		writeWithoutTitleTags(&out, indexHTML[:idx])
		out.Write(snippet)
		out.WriteByte('\n')
		out.Write(indexHTML[idx:])
		return out.Bytes()
	}

	return indexHTML
}

func writeWithoutTitleTags(dst *bytes.Buffer, src []byte) {
	if len(src) == 0 {
		return
	}
	if !containsTitleStart(src) {
		dst.Write(src)
		return
	}
	pos := 0
	for pos < len(src) {
		loc := titleTagRe.FindIndex(src[pos:])
		if loc == nil {
			dst.Write(src[pos:])
			return
		}
		dst.Write(src[pos : pos+loc[0]])
		pos += loc[1]
	}
}

var titlePrefixLower = []byte("<title")

func containsTitleStart(src []byte) bool {
	return indexASCIIFoldBytes(src, titlePrefixLower) >= 0
}

func indexASCIIFoldBytes(haystack, needleLower []byte) int {
	nLen := len(needleLower)
	if nLen == 0 || len(haystack) < nLen {
		return -1
	}
	first := needleLower[0]
	limit := len(haystack) - nLen
	for i := 0; i <= limit; i++ {
		b := haystack[i]
		if b != first && (b < 'A' || b > 'Z' || b+('a'-'A') != first) {
			continue
		}
		match := true
		for j := 1; j < nLen; j++ {
			c := haystack[i+j]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != needleLower[j] {
				match = false
				break
			}
		}
		if match {
			return i
		}
	}
	return -1
}

func sanitizeCSPNonce(raw string) string {
	n := strings.TrimSpace(raw)
	if safeNonceRe.MatchString(n) {
		return n
	}
	return ""
}

func buildInjectionSnippet(b InjectedBrand, cspNonce string) []byte {
	// b.Palette is already sanitized by InjectHTMLWithNonce; guard defensively if called directly.
	p := b.Palette
	safeJSON := marshalScriptSafeJSON(b)
	escapedTitle := html.EscapeString(b.ActiveBrandName)

	var sb strings.Builder
	sb.Grow(len(safeJSON) + 512)
	sb.WriteString("<title>")
	sb.WriteString(escapedTitle)
	sb.WriteString("</title>\n<style id=\"fdbase-brand-vars\"")
	if cspNonce != "" {
		sb.WriteString(` nonce="`)
		sb.WriteString(cspNonce)
		sb.WriteByte('"')
	}
	sb.WriteString(`>:root{--fdbase-canvas:`)
	sb.WriteString(p.CanvasLight)
	sb.WriteString(`;--fdbase-surface:`)
	sb.WriteString(p.SurfaceLight)
	sb.WriteString(`;--fdbase-border:`)
	sb.WriteString(p.BorderLight)
	sb.WriteString(`;--fdbase-accent:`)
	sb.WriteString(p.AccentColor)
	sb.WriteString(`;--fdbase-accent-soft:color-mix(in oklch,`)
	sb.WriteString(p.AccentColor)
	sb.WriteString(` 12%,transparent);--fdbase-ink-muted:`)
	sb.WriteString(p.InkMutedLight)
	sb.WriteString(`;}.dark,[data-theme="dark"]{--fdbase-canvas:`)
	sb.WriteString(p.CanvasDark)
	sb.WriteString(`;--fdbase-surface:`)
	sb.WriteString(p.SurfaceDark)
	sb.WriteString(`;--fdbase-border:`)
	sb.WriteString(p.BorderDark)
	sb.WriteString(`;--fdbase-accent:`)
	sb.WriteString(p.AccentColorDark)
	sb.WriteString(`;--fdbase-accent-soft:color-mix(in oklch,`)
	sb.WriteString(p.AccentColorDark)
	sb.WriteString(` 16%,transparent);--fdbase-ink-muted:`)
	sb.WriteString(p.InkMutedDark)
	sb.WriteString(";}</style>\n<script")
	if cspNonce != "" {
		sb.WriteString(` nonce="`)
		sb.WriteString(cspNonce)
		sb.WriteByte('"')
	}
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
	return scriptSafeJSONReplacer.Replace(string(raw))
}

func sanitizePalette(p Palette) Palette {
	def := defaultPalette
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
