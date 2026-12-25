package brand

import (
	"maps"
	"strings"
)

const (
	// BrandPlaceholder is the HTML comment marker replaced at serve time for 0ms Zero-FOUC branding.
	BrandPlaceholder = "<!--FDBASE_BRAND-->"

	// DefaultFilename is the brand configuration file inside FDBASE_DATA_DIR.
	DefaultFilename = "brand.json"

	// PoweredByLabel is the mandatory attribution text locked in the open-source edition
	// under the FDBase Open Source License (removal requires a commercial white-label license).
	PoweredByLabel = "Powered by FDBase"
)

// LocaleBrand defines locale-specific brand display strings.
type LocaleBrand struct {
	BrandName string `json:"brandName"`
	Tagline   string `json:"tagline"`
}

// DesignSystem declares Tone UI design tokens metadata.
type DesignSystem struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Version      string `json:"version"`
	SSOT         string `json:"ssot,omitempty"`
	Canvas       string `json:"canvas"`
	AccentPreset string `json:"accentPreset"`
	FontPreset   string `json:"fontPreset"`
	Density      string `json:"density"`
}

// Palette declares monochrome-neutral and customizable brand palette colors.
type Palette struct {
	Mode            string `json:"mode"`
	CanvasLight     string `json:"canvasLight"`
	CanvasDark      string `json:"canvasDark"`
	SurfaceLight    string `json:"surfaceLight"`
	SurfaceDark     string `json:"surfaceDark"`
	BorderLight     string `json:"borderLight"`
	BorderDark      string `json:"borderDark"`
	AccentColor     string `json:"accentColor"`
	AccentColorDark string `json:"accentColorDark"`
	InkMutedLight   string `json:"inkMutedLight"`
	InkMutedDark    string `json:"inkMutedDark"`
}

// Assets declares brand visual asset paths.
type Assets struct {
	IconLight      string `json:"iconLight,omitempty"`
	IconDark       string `json:"iconDark,omitempty"`
	MarkLight      string `json:"markLight,omitempty"`
	MarkDark       string `json:"markDark,omitempty"`
	WordmarkLight  string `json:"wordmarkLight,omitempty"`
	WordmarkDark   string `json:"wordmarkDark,omitempty"`
	Favicon        string `json:"favicon,omitempty"`
	AppIconPng1024 string `json:"appIconPng1024,omitempty"`
	PWAIcon512     string `json:"pwaIcon512,omitempty"`
	PWAIcon192     string `json:"pwaIcon192,omitempty"`
}

// DesktopConfig declares white-label Electron desktop shell metadata.
type DesktopConfig struct {
	AppID                   string `json:"appId,omitempty"`
	ProtocolScheme          string `json:"protocolScheme,omitempty"`
	OTAFeedURL              string `json:"otaFeedUrl"`
	RequireSignedProcessTap bool   `json:"requireSignedProcessTap"`
}

// Config is the canonical bilingual white-label brand.json schema (ARCHITECTURE.md §6.2).
type Config struct {
	SchemaVersion string                 `json:"schemaVersion"`
	BrandName     string                 `json:"brandName"`
	BrandNameZh   string                 `json:"brandNameZh,omitempty"`
	DefaultLocale string                 `json:"defaultLocale"`
	Tagline       string                 `json:"tagline"`
	Locales       map[string]LocaleBrand `json:"locales"`
	Ecosystem     string                 `json:"ecosystem,omitempty"`
	DesignSystem  DesignSystem           `json:"designSystem"`
	Palette       Palette                `json:"palette"`
	Assets        Assets                 `json:"assets"`
	Desktop       DesktopConfig          `json:"desktop"`
}

// InjectedBrand is serialized into window.__FDBASE_BRAND__ for 0ms Zero-FOUC rendering.
type InjectedBrand struct {
	Config
	ActiveLocale      string `json:"activeLocale"`
	ActiveBrandName   string `json:"activeBrandName"`
	ActiveTagline     string `json:"activeTagline"`
	AttributionLocked bool   `json:"attributionLocked"`
	PoweredBy         string `json:"poweredBy"`
}

var defaultPalette = Palette{
	Mode:            "neutral-cobalt",
	CanvasLight:     "#ffffff",
	CanvasDark:      "#0a0a0b",
	SurfaceLight:    "#ffffff",
	SurfaceDark:     "#171719",
	BorderLight:     "#e8e8eb",
	BorderDark:      "#262629",
	AccentColor:     "#006fca",
	AccentColorDark: "#0068c0",
	InkMutedLight:   "#505056",
	InkMutedDark:    "#b4b4ba",
}

// DefaultConfig returns a deep copy of the embedded FDBase V5 bilingual default brand configuration.
func DefaultConfig() Config {
	return Config{
		SchemaVersion: "1.0",
		BrandName:     "FDBase",
		BrandNameZh:   "FDBase",
		DefaultLocale: "en",
		Tagline:       "The Open-Source Enterprise Data & Action Foundation for FDEs",
		Locales: map[string]LocaleBrand{
			"en": {
				BrandName: "FDBase",
				Tagline:   "The Open-Source Enterprise Data & Action Foundation for FDEs",
			},
			"zh-CN": {
				BrandName: "FDBase",
				Tagline:   "开源企业级数据本体与 AI 行动基座",
			},
		},
		Ecosystem: "FDBase",
		DesignSystem: DesignSystem{
			ID:           "TN-BRAND-111",
			Name:         "Tone UI",
			Version:      "12.0.0",
			SSOT:         "https://tonenote.chendahuang.com/zh/ai",
			Canvas:       "neutral",
			AccentPreset: "cobalt",
			FontPreset:   "misans",
			Density:      "default",
		},
		Palette: defaultPalette,
		Assets: Assets{
			IconLight:      "./fdbase-icon-light.svg",
			IconDark:       "./fdbase-icon-dark.svg",
			MarkLight:      "./fdbase-mark-light.svg",
			MarkDark:       "./fdbase-mark-dark.svg",
			WordmarkLight:  "./fdbase-wordmark-light.svg",
			WordmarkDark:   "./fdbase-wordmark-dark.svg",
			Favicon:        "./fdbase-favicon.svg",
			AppIconPng1024: "./fdbase-icon-dark-1024.png",
			PWAIcon512:     "./fdbase-icon-512.png",
			PWAIcon192:     "./fdbase-icon-192.png",
		},
		Desktop: DesktopConfig{
			AppID:                   "com.fdbase.desktop",
			ProtocolScheme:          "fdbase",
			OTAFeedURL:              "",
			RequireSignedProcessTap: true,
		},
	}
}

// Clone returns a deep copy of Config so callers cannot mutate shared cached state.
func (c Config) Clone() Config {
	out := c
	if c.Locales != nil {
		out.Locales = make(map[string]LocaleBrand, len(c.Locales))
		maps.Copy(out.Locales, c.Locales)
	}
	return out
}

// MergeDefaults returns a normalized copy of c with any missing fields filled from DefaultConfig.
func (c Config) MergeDefaults() Config {
	def := DefaultConfig()
	out := c.Clone()

	if strings.TrimSpace(out.SchemaVersion) == "" {
		out.SchemaVersion = def.SchemaVersion
	}
	if strings.TrimSpace(out.BrandName) == "" {
		out.BrandName = def.BrandName
	}
	if strings.TrimSpace(out.DefaultLocale) == "" {
		out.DefaultLocale = def.DefaultLocale
	}
	if strings.TrimSpace(out.Tagline) == "" {
		out.Tagline = def.Tagline
	}
	if strings.TrimSpace(out.Ecosystem) == "" {
		out.Ecosystem = def.Ecosystem
	}

	if len(out.Locales) == 0 {
		out.Locales = def.Locales
	} else {
		for k, v := range out.Locales {
			if strings.TrimSpace(v.BrandName) == "" {
				v.BrandName = out.BrandName
			}
			if strings.TrimSpace(v.Tagline) == "" {
				v.Tagline = out.Tagline
			}
			out.Locales[k] = v
		}
	}

	if strings.TrimSpace(out.DesignSystem.ID) == "" {
		out.DesignSystem.ID = def.DesignSystem.ID
	}
	if strings.TrimSpace(out.DesignSystem.Name) == "" {
		out.DesignSystem.Name = def.DesignSystem.Name
	}
	if strings.TrimSpace(out.DesignSystem.Version) == "" {
		out.DesignSystem.Version = def.DesignSystem.Version
	}
	if strings.TrimSpace(out.DesignSystem.Canvas) == "" {
		out.DesignSystem.Canvas = def.DesignSystem.Canvas
	}
	if strings.TrimSpace(out.DesignSystem.AccentPreset) == "" {
		out.DesignSystem.AccentPreset = def.DesignSystem.AccentPreset
	}
	if strings.TrimSpace(out.DesignSystem.FontPreset) == "" {
		out.DesignSystem.FontPreset = def.DesignSystem.FontPreset
	}
	if strings.TrimSpace(out.DesignSystem.Density) == "" {
		out.DesignSystem.Density = def.DesignSystem.Density
	}

	if strings.TrimSpace(out.Palette.Mode) == "" {
		out.Palette.Mode = def.Palette.Mode
	}
	if strings.TrimSpace(out.Palette.CanvasLight) == "" {
		out.Palette.CanvasLight = def.Palette.CanvasLight
	}
	if strings.TrimSpace(out.Palette.CanvasDark) == "" {
		out.Palette.CanvasDark = def.Palette.CanvasDark
	}
	if strings.TrimSpace(out.Palette.SurfaceLight) == "" {
		out.Palette.SurfaceLight = def.Palette.SurfaceLight
	}
	if strings.TrimSpace(out.Palette.SurfaceDark) == "" {
		out.Palette.SurfaceDark = def.Palette.SurfaceDark
	}
	if strings.TrimSpace(out.Palette.BorderLight) == "" {
		out.Palette.BorderLight = def.Palette.BorderLight
	}
	if strings.TrimSpace(out.Palette.BorderDark) == "" {
		out.Palette.BorderDark = def.Palette.BorderDark
	}
	if strings.TrimSpace(out.Palette.AccentColor) == "" {
		out.Palette.AccentColor = def.Palette.AccentColor
	}
	if strings.TrimSpace(out.Palette.AccentColorDark) == "" {
		out.Palette.AccentColorDark = def.Palette.AccentColorDark
	}
	if strings.TrimSpace(out.Palette.InkMutedLight) == "" {
		out.Palette.InkMutedLight = def.Palette.InkMutedLight
	}
	if strings.TrimSpace(out.Palette.InkMutedDark) == "" {
		out.Palette.InkMutedDark = def.Palette.InkMutedDark
	}

	if strings.TrimSpace(out.Assets.Favicon) == "" {
		out.Assets.Favicon = def.Assets.Favicon
	}
	if strings.TrimSpace(out.Desktop.AppID) == "" {
		out.Desktop.AppID = def.Desktop.AppID
	}
	if strings.TrimSpace(out.Desktop.ProtocolScheme) == "" {
		out.Desktop.ProtocolScheme = def.Desktop.ProtocolScheme
	}

	return out
}

// ResolveLocale resolves the requested locale against Config.Locales, falling back to
// language-prefix matching, Config.DefaultLocale, and top-level BrandName/Tagline.
func (c Config) ResolveLocale(requested string) (effectiveLocale, brandName, tagline string) {
	req := normalizeLocaleTag(requested)
	if req != "" {
		if loc, entry, ok := lookupLocale(c.Locales, req); ok {
			return loc, fallbackNonEmpty(entry.BrandName, c.BrandName), fallbackNonEmpty(entry.Tagline, c.Tagline)
		}
	}

	def := normalizeLocaleTag(c.DefaultLocale)
	if def != "" {
		if loc, entry, ok := lookupLocale(c.Locales, def); ok {
			return loc, fallbackNonEmpty(entry.BrandName, c.BrandName), fallbackNonEmpty(entry.Tagline, c.Tagline)
		}
	}

	if def == "" {
		def = "en"
	}
	return def, fallbackNonEmpty(c.BrandName, "FDBase"), c.Tagline
}

// LocaleFromAcceptLanguage extracts the primary locale tag from an HTTP Accept-Language header.
func LocaleFromAcceptLanguage(header string) string {
	header = strings.TrimSpace(header)
	if header == "" {
		return ""
	}
	first, _, _ := strings.Cut(header, ",")
	tag, _, _ := strings.Cut(first, ";")
	return normalizeLocaleTag(strings.TrimSpace(tag))
}

func normalizeLocaleTag(raw string) string {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "_", "-"))
	if s == "" || s == "*" {
		return ""
	}
	parts := strings.Split(s, "-")
	parts[0] = strings.ToLower(parts[0])
	if len(parts) >= 2 {
		if len(parts[1]) == 2 {
			parts[1] = strings.ToUpper(parts[1])
		} else if len(parts[1]) == 4 {
			parts[1] = strings.ToUpper(parts[1][:1]) + strings.ToLower(parts[1][1:])
		}
	}
	if len(parts) == 1 && parts[0] == "zh" {
		return "zh-CN"
	}
	return strings.Join(parts, "-")
}

func lookupLocale(locales map[string]LocaleBrand, target string) (string, LocaleBrand, bool) {
	if len(locales) == 0 {
		return "", LocaleBrand{}, false
	}
	if v, ok := locales[target]; ok {
		return target, v, true
	}
	lowerTarget := strings.ToLower(target)
	for k, v := range locales {
		if strings.ToLower(k) == lowerTarget {
			return k, v, true
		}
	}
	// Prefix match on base language (e.g., en-US -> en, zh-Hans-CN -> zh-CN).
	base := strings.Split(lowerTarget, "-")[0]
	for k, v := range locales {
		if strings.ToLower(k) == base {
			return k, v, true
		}
	}
	for k, v := range locales {
		if strings.HasPrefix(strings.ToLower(k), base+"-") {
			return k, v, true
		}
	}
	return "", LocaleBrand{}, false
}

func fallbackNonEmpty(primary, fallback string) string {
	if strings.TrimSpace(primary) != "" {
		return primary
	}
	return fallback
}
