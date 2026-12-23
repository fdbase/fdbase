package extsdk

import (
	"net/url"
	"strings"
	"unicode/utf8"
)

// NormalizeHTTPSOrigin parses an https:// origin or URL and returns its canonical
// scheme://host[:port] origin with default port :443 stripped (matching WHATWG URL.origin).
func NormalizeHTTPSOrigin(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	u, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.User != nil {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return "", false
	}
	port := u.Port()
	if port != "" {
		for i := 0; i < len(port); i++ {
			if port[i] < '0' || port[i] > '9' {
				return "", false
			}
		}
		if port == "443" {
			port = ""
		}
	}
	// Preserve IPv6 brackets when formatting host[:port].
	formattedHost := host
	if strings.IndexByte(host, ':') >= 0 {
		formattedHost = "[" + host + "]"
	}
	if port != "" {
		return "https://" + formattedHost + ":" + port, true
	}
	return "https://" + formattedHost, true
}

// ValidateUIEntryURL validates L2/L3 plugin iframe entry_url values against a strict allowlist:
//   - Same-origin relative paths under /apps/ or /api/v1/ext/
//   - Explicitly allowlisted https:// origins (with default :443 port normalization matching JS URL.origin)
//
// Rejects javascript:, data:, blob:, vbscript:, file:, http://, protocol-relative //,
// ASCII C0/DEL/space and Unicode C1 (U+0080..U+009F) controls, backslashes, percent-encoded
// traversal/null (%2e, %5c, %00), userinfo, path traversal segments (. / ..) on BOTH relative
// and https:// URLs, and arbitrary external origins.
//
// Optimized for zero heap allocations on the common ASCII relative-path fast path.
func ValidateUIEntryURL(raw string, allowedOrigins ...string) (string, bool) {
	n := len(raw)
	if n == 0 {
		return "", false
	}
	if raw[0] <= 0x20 || raw[n-1] <= 0x20 {
		return "", false
	}

	hasNonASCII := false
	for i := 0; i < n; i++ {
		c := raw[i]
		if c <= 0x20 || c == 0x7f || c == '\\' {
			return "", false
		}
		if c >= 0x80 {
			hasNonASCII = true
			continue
		}
		if c == '%' && i+2 < n {
			b1 := raw[i+1] | 0x20
			b2 := raw[i+2] | 0x20
			if (b1 == '2' && b2 == 'e') || (b1 == '5' && b2 == 'c') || (raw[i+1] == '0' && raw[i+2] == '0') {
				return "", false
			}
		}
	}
	if hasNonASCII {
		for i := 0; i < n; {
			r, size := utf8.DecodeRuneInString(raw[i:])
			if r == utf8.RuneError && size == 1 {
				return "", false
			}
			if r <= 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
				return "", false
			}
			i += size
		}
	}

	if raw[0] == '/' {
		if n >= 2 && raw[1] == '/' {
			return "", false
		}
		pathPart := raw
		if q := strings.IndexAny(raw, "?#"); q >= 0 {
			pathPart = raw[:q]
		}
		if !strings.HasPrefix(pathPart, "/apps/") && !strings.HasPrefix(pathPart, "/api/v1/ext/") {
			return "", false
		}
		if hasDotPathSegment(pathPart) {
			return "", false
		}
		return raw, true
	}

	if len(allowedOrigins) == 0 {
		return "", false
	}
	parsed, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.User != nil || parsed.Host == "" {
		return "", false
	}
	normOrigin, ok := NormalizeHTTPSOrigin(raw)
	if !ok {
		return "", false
	}
	// Check both raw authority-stripped path and decoded parsed.Path for "." or ".." traversal segments.
	if hasDotPathSegment(parsed.Path) || hasDotPathSegment(rawURLPathPart(raw)) {
		return "", false
	}
	for _, ao := range allowedOrigins {
		allowedNorm, aOK := NormalizeHTTPSOrigin(ao)
		if !aOK {
			continue
		}
		if allowedNorm == normOrigin {
			return raw, true
		}
	}
	return "", false
}

func rawURLPathPart(raw string) string {
	schemeIdx := strings.Index(raw, "://")
	if schemeIdx < 0 {
		return ""
	}
	rest := raw[schemeIdx+3:]
	if q := strings.IndexAny(rest, "?#"); q >= 0 {
		rest = rest[:q]
	}
	slashIdx := strings.IndexByte(rest, '/')
	if slashIdx < 0 {
		return ""
	}
	return rest[slashIdx:]
}

func hasDotPathSegment(pathPart string) bool {
	for i := 0; i < len(pathPart); {
		slash := strings.IndexByte(pathPart[i:], '/')
		var seg string
		if slash < 0 {
			seg = pathPart[i:]
			i = len(pathPart)
		} else {
			seg = pathPart[i : i+slash]
			i += slash + 1
		}
		if seg == ".." || seg == "." {
			return true
		}
	}
	return false
}
