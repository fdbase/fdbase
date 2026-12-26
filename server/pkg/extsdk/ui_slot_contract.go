package extsdk

import (
	"errors"
	"fmt"
	"strings"
)

// Standard UI slot metadata constants for generic file preview / slot rendering (L2 protocol, zero domain hardcoding).
const (
	PreviewRenderModeStreamPDF = "stream_pdf"
	PreviewRenderModeIframe    = "iframe"

	RenderTierL1Native   = "l1_native"
	RenderTierL1Block    = "l1_block"
	RenderTierTrustedESM = "trusted_esm"
	RenderTierL2Iframe   = "l2_iframe"
	RenderTierL3Iframe   = "l3_iframe"

	MobileFallbackToneIR        = "tone_ir"
	MobileFallbackToneIRCompact = "tone_ir_compact"
	MobileFallbackSummaryCard   = "summary_card"
	MobileFallbackLink          = "link"
	MobileFallbackHidden        = "hidden"
	// MobileFallbackHide is the legacy alias for MobileFallbackHidden preserved for backward compatibility
	// with existing tone-ir-golden.json vectors and v1 mobile clients.
	MobileFallbackHide = "hide"

	PreviewModeView = "view"
	PreviewModeEdit = "edit"

	PlatformWeb     = "web"
	PlatformDesktop = "desktop"
	PlatformMobile  = "mobile"
)

// SlotFileMatch describes generic file matching criteria carried in space.previewTab slot Props/meta.
type SlotFileMatch struct {
	Extensions []string `json:"extensions,omitempty" yaml:"extensions,omitempty"`
	MimeTypes  []string `json:"mime_types,omitempty" yaml:"mime_types,omitempty"`
	MaxBytes   int64    `json:"max_bytes,omitempty" yaml:"max_bytes,omitempty"`
}

// SlotMobileFallback describes graceful native fallback presentation on mobile clients.
type SlotMobileFallback struct {
	Mode           string `json:"mode,omitempty" yaml:"mode,omitempty"`
	ToneIREndpoint string `json:"tone_ir_endpoint,omitempty" yaml:"tone_ir_endpoint,omitempty"`
	TitleZH        string `json:"title_zh,omitempty" yaml:"title_zh,omitempty"`
	TitleEN        string `json:"title_en,omitempty" yaml:"title_en,omitempty"`
	HintZH         string `json:"hint_zh,omitempty" yaml:"hint_zh,omitempty"`
	HintEN         string `json:"hint_en,omitempty" yaml:"hint_en,omitempty"`
	ActionLabelZH  string `json:"action_label_zh,omitempty" yaml:"action_label_zh,omitempty"`
	ActionLabelEN  string `json:"action_label_en,omitempty" yaml:"action_label_en,omitempty"`
}

// ValidateUISlotSessionEndpoint validates a same-origin relative session_endpoint path declared
// in UI slot Props/meta (must start with "/", disallow protocol-relative "//", traversal, controls,
// backslashes, and percent-encoded traversal).
func ValidateUISlotSessionEndpoint(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > 512 || s[0] != '/' {
		return "", false
	}
	if len(s) >= 2 && s[1] == '/' {
		return "", false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c >= 0x7f || c == '\\' {
			return "", false
		}
		if c == '%' && i+2 < len(s) {
			b1 := s[i+1] | 0x20
			b2 := s[i+2] | 0x20
			if (b1 == '2' && b2 == 'e') || (b1 == '5' && b2 == 'c') || (s[i+1] == '0' && s[i+2] == '0') {
				return "", false
			}
		}
	}
	pathPart := s
	if q := strings.IndexAny(s, "?#"); q >= 0 {
		pathPart = s[:q]
	}
	if hasDotPathSegment(pathPart) {
		return "", false
	}
	return s, true
}

// ValidateToneIREndpoint strictly validates a UI slot's dynamic `tone_ir_endpoint` path.
// It enforces that the endpoint is a same-origin relative path scoped strictly to the declaring
// plugin's own route prefix: `/api/v1/ext/routes/<plugin-slug>/<subpath>`.
// Rejects absolute URLs, protocol-relative `//`, double slashes in path, path traversal (`.` / `..`),
// ASCII control characters / spaces / non-ASCII bytes, backslashes, fragments `#`, percent-encoded
// traversal/null/slash (`%2e`, `%5c`, `%00`, `%2f` in path), and cross-plugin route paths.
func ValidateToneIREndpoint(raw, pluginSlug string) (string, bool) {
	slug := strings.TrimSpace(pluginSlug)
	if !isValidExtSlug(slug) {
		return "", false
	}
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > 512 || s[0] != '/' {
		return "", false
	}
	if len(s) >= 2 && s[1] == '/' {
		return "", false
	}
	queryIdx := -1
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c >= 0x7f || c == '\\' || c == '#' {
			return "", false
		}
		if queryIdx < 0 && c == '?' {
			queryIdx = i
		}
		if c == '%' && i+2 < len(s) {
			b1 := s[i+1] | 0x20
			b2 := s[i+2] | 0x20
			if (b1 == '2' && b2 == 'e') || (b1 == '5' && b2 == 'c') || (s[i+1] == '0' && s[i+2] == '0') {
				return "", false
			}
			// Reject percent-encoded slash (%2f) inside path segments to prevent proxy path confusion.
			if queryIdx < 0 && b1 == '2' && b2 == 'f' {
				return "", false
			}
		}
	}
	pathPart := s
	if queryIdx >= 0 {
		pathPart = s[:queryIdx]
	}
	if strings.Contains(pathPart, "//") || hasDotPathSegment(pathPart) {
		return "", false
	}
	expectedPrefix := "/api/v1/ext/routes/" + slug + "/"
	if !strings.HasPrefix(pathPart, expectedPrefix) || len(pathPart) <= len(expectedPrefix) {
		return "", false
	}
	return s, true
}

// StandardMobileFallbackModes returns the canonical allowlist of mobile_fallback modes shared across
// Host, extsdk, Web, iOS, and Android.
func StandardMobileFallbackModes() []string {
	return []string{
		MobileFallbackToneIR,
		MobileFallbackToneIRCompact,
		MobileFallbackSummaryCard,
		MobileFallbackLink,
		MobileFallbackHidden,
		MobileFallbackHide,
	}
}

// ValidateMobileFallbackMode checks whether mode is on the unified L2 mobile_fallback allowlist:
// `tone_ir`, `tone_ir_compact`, `summary_card`, `link`, `hidden` (plus legacy alias `hide`).
func ValidateMobileFallbackMode(raw string) (string, bool) {
	m := strings.ToLower(strings.TrimSpace(raw))
	switch m {
	case MobileFallbackToneIR,
		MobileFallbackToneIRCompact,
		MobileFallbackSummaryCard,
		MobileFallbackLink,
		MobileFallbackHidden,
		MobileFallbackHide:
		return m, true
	default:
		return "", false
	}
}

// ValidateMobileFallback validates a slot's `mobile_fallback` property in either shorthand string
// form (`"tone_ir"` | `"tone_ir_compact"` | `"summary_card"` | `"link"` | `"hidden"` | `"hide"`)
// or structured SlotMobileFallback object form (`{"mode":"summary_card","title_zh":...}`).
// Returns a safe normalized copy.
func ValidateMobileFallback(raw any) (any, bool) {
	switch v := raw.(type) {
	case string:
		norm, ok := ValidateMobileFallbackMode(v)
		if !ok {
			return nil, false
		}
		return norm, true
	case map[string]any:
		rawMode, ok := v["mode"].(string)
		if !ok {
			return nil, false
		}
		normMode, ok := ValidateMobileFallbackMode(rawMode)
		if !ok {
			return nil, false
		}
		cp := make(map[string]any, len(v))
		for k, val := range v {
			switch k {
			case "mode":
				cp[k] = normMode
			case "tone_ir_endpoint", "title_zh", "title_en", "hint_zh", "hint_en", "action_label_zh", "action_label_en":
				if val != nil {
					if _, isStr := val.(string); !isStr {
						return nil, false
					}
				}
				cp[k] = val
			default:
				cp[k] = val
			}
		}
		return cp, true
	case SlotMobileFallback:
		normMode, ok := ValidateMobileFallbackMode(v.Mode)
		if !ok {
			return nil, false
		}
		v.Mode = normMode
		return v, true
	case *SlotMobileFallback:
		if v == nil {
			return nil, false
		}
		normMode, ok := ValidateMobileFallbackMode(v.Mode)
		if !ok {
			return nil, false
		}
		cp := *v
		cp.Mode = normMode
		return cp, true
	default:
		return nil, false
	}
}

// ValidateSlotMobileProps validates L2 mobile plugin protocol fields (`tone_ir_endpoint` and
// `mobile_fallback`) declared in a manifest slot's props against pluginSlug.
func ValidateSlotMobileProps(pluginSlug string, props map[string]any) error {
	if len(props) == 0 {
		return nil
	}
	if rawEP, exists := props["tone_ir_endpoint"]; exists && rawEP != nil {
		ep, ok := rawEP.(string)
		if !ok {
			return errors.New("ui slot props.tone_ir_endpoint must be a string")
		}
		if strings.TrimSpace(ep) != "" {
			if _, valid := ValidateToneIREndpoint(ep, pluginSlug); !valid {
				return fmt.Errorf("ui slot props.tone_ir_endpoint %q must be a safe relative path under /api/v1/ext/routes/%s/", ep, pluginSlug)
			}
		}
	}
	if rawMF, exists := props["mobile_fallback"]; exists && rawMF != nil {
		normMF, valid := ValidateMobileFallback(rawMF)
		if !valid {
			return errors.New("ui slot props.mobile_fallback must be tone_ir, tone_ir_compact, summary_card, link, hidden, hide (or object with allowlisted mode)")
		}
		switch mf := normMF.(type) {
		case map[string]any:
			if rawEP, hasEP := mf["tone_ir_endpoint"]; hasEP && rawEP != nil {
				ep, _ := rawEP.(string)
				if strings.TrimSpace(ep) != "" {
					if _, epOK := ValidateToneIREndpoint(ep, pluginSlug); !epOK {
						return fmt.Errorf("ui slot props.mobile_fallback.tone_ir_endpoint %q must be a safe relative path under /api/v1/ext/routes/%s/", ep, pluginSlug)
					}
				}
			}
		case SlotMobileFallback:
			if strings.TrimSpace(mf.ToneIREndpoint) != "" {
				if _, epOK := ValidateToneIREndpoint(mf.ToneIREndpoint, pluginSlug); !epOK {
					return fmt.Errorf("ui slot props.mobile_fallback.tone_ir_endpoint %q must be a safe relative path under /api/v1/ext/routes/%s/", mf.ToneIREndpoint, pluginSlug)
				}
			}
		}
	}
	return nil
}

// DeriveSlotRenderTier normalizes and derives the canonical `render_tier` from explicit tier,
// `props.render_mode`, `UISlotContribution.RenderMode` (or inherited `ManifestV2.UI.RenderMode`),
// and validated `entry_url`.
func DeriveSlotRenderTier(explicitTier, propsRenderMode string, slotRenderMode UIRenderMode, entryURL string) string {
	if t := strings.TrimSpace(explicitTier); t != "" {
		return t
	}
	if strings.EqualFold(strings.TrimSpace(propsRenderMode), PreviewRenderModeIframe) ||
		slotRenderMode == RenderModeSandboxedIframe {
		return RenderTierL2Iframe
	}
	if strings.HasPrefix(strings.TrimSpace(entryURL), "/apps/") {
		return RenderTierL2Iframe
	}
	if slotRenderMode == RenderModeTrustedESM {
		return RenderTierTrustedESM
	}
	if slotRenderMode == RenderModeToneIR {
		return RenderTierL1Block
	}
	if slotRenderMode == RenderModeBuiltin {
		return RenderTierL1Native
	}
	return ""
}

func validatePreviewSlotProps(props map[string]any) error {
	if len(props) == 0 {
		return nil
	}
	if rawRM, ok := props["render_mode"]; ok && rawRM != nil {
		rm, ok := rawRM.(string)
		if !ok {
			return errors.New("ui slot props.render_mode must be a string")
		}
		rm = strings.TrimSpace(rm)
		if rm != "" && rm != PreviewRenderModeStreamPDF && rm != PreviewRenderModeIframe {
			return fmt.Errorf("ui slot props.render_mode %q must be %q or %q", rm, PreviewRenderModeStreamPDF, PreviewRenderModeIframe)
		}
	}
	if rawSE, ok := props["session_endpoint"]; ok && rawSE != nil {
		se, ok := rawSE.(string)
		if !ok {
			return errors.New("ui slot props.session_endpoint must be a string")
		}
		if strings.TrimSpace(se) != "" {
			if _, valid := ValidateUISlotSessionEndpoint(se); !valid {
				return fmt.Errorf("ui slot props.session_endpoint %q must be a safe same-origin relative path", se)
			}
		}
	}
	if rawModes, ok := props["modes"]; ok && rawModes != nil {
		modes, ok := toStringSlice(rawModes)
		if !ok {
			return errors.New("ui slot props.modes must be a string array")
		}
		for _, m := range modes {
			if m != PreviewModeView && m != PreviewModeEdit {
				return fmt.Errorf("ui slot props.modes contains invalid mode %q (expected view or edit)", m)
			}
		}
	}
	if rawPlatforms, ok := props["platforms"]; ok && rawPlatforms != nil {
		platforms, ok := toStringSlice(rawPlatforms)
		if !ok {
			return errors.New("ui slot props.platforms must be a string array")
		}
		for _, p := range platforms {
			if p != PlatformWeb && p != PlatformDesktop && p != PlatformMobile {
				return fmt.Errorf("ui slot props.platforms contains invalid platform %q (expected web, desktop, or mobile)", p)
			}
		}
	}
	if rawFM, ok := props["file_match"]; ok && rawFM != nil {
		switch fm := rawFM.(type) {
		case map[string]any:
			if exts, exists := fm["extensions"]; exists && exts != nil {
				if _, ok := toStringSlice(exts); !ok {
					return errors.New("ui slot props.file_match.extensions must be a string array")
				}
			}
			if mimes, exists := fm["mime_types"]; exists && mimes != nil {
				if _, ok := toStringSlice(mimes); !ok {
					return errors.New("ui slot props.file_match.mime_types must be a string array")
				}
			}
			if mb, exists := fm["max_bytes"]; exists && mb != nil {
				switch n := mb.(type) {
				case int:
					if n < 0 {
						return errors.New("ui slot props.file_match.max_bytes must be >= 0")
					}
				case int64:
					if n < 0 {
						return errors.New("ui slot props.file_match.max_bytes must be >= 0")
					}
				case float64:
					if n < 0 {
						return errors.New("ui slot props.file_match.max_bytes must be >= 0")
					}
				default:
					return errors.New("ui slot props.file_match.max_bytes must be a number")
				}
			}
		case SlotFileMatch:
			if fm.MaxBytes < 0 {
				return errors.New("ui slot props.file_match.max_bytes must be >= 0")
			}
		case *SlotFileMatch:
			if fm != nil && fm.MaxBytes < 0 {
				return errors.New("ui slot props.file_match.max_bytes must be >= 0")
			}
		default:
			return errors.New("ui slot props.file_match must be an object")
		}
	}
	return nil
}

func toStringSlice(v any) ([]string, bool) {
	switch x := v.(type) {
	case []string:
		return x, true
	case []any:
		out := make([]string, len(x))
		for i, item := range x {
			s, ok := item.(string)
			if !ok {
				return nil, false
			}
			out[i] = s
		}
		return out, true
	default:
		return nil, false
	}
}
