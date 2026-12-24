package extsdk

import (
	"net/url"
	"strings"
	"unicode/utf8"
)

// NormalizeHTTPSOrigin parses an https:// origin or URL and returns its canonical
// scheme://host[:port] origin with default port :443 stripped (matching WHATWG URL.origin).
// Uses a zero-allocation fast path for canonical lowercase ASCII https:// origins.
func NormalizeHTTPSOrigin(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	if host, port, _, simple, ok := parseSimpleHTTPSOrigin(trimmed); simple {
		if !ok {
			return "", false
		}
		return formatCanonicalHTTPSOrigin(trimmed, host, port), true
	}
	return normalizeHTTPSOriginSlow(trimmed)
}

func normalizeHTTPSOriginSlow(trimmed string) (string, bool) {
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

// parseSimpleHTTPSOrigin parses common ASCII https://host[:port][/path...] URLs without
// heap allocations. Returns simple=false if the authority uses IPv6 brackets, percent escapes,
// userinfo, or unusual characters that should be handled by net/url.Parse.
func parseSimpleHTTPSOrigin(s string) (host, port, pathPart string, simple, ok bool) {
	if len(s) < 9 {
		return "", "", "", false, false
	}
	if (s[0]|0x20) != 'h' || (s[1]|0x20) != 't' || (s[2]|0x20) != 't' ||
		(s[3]|0x20) != 'p' || (s[4]|0x20) != 's' ||
		s[5] != ':' || s[6] != '/' || s[7] != '/' {
		return "", "", "", true, false
	}
	rest := s[8:]
	authEnd := len(rest)
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		if c == '/' || c == '?' || c == '#' {
			authEnd = i
			break
		}
		if c <= 0x20 || c >= 0x7f || c == '@' || c == '[' || c == ']' || c == '%' || c == '\\' {
			return "", "", "", false, false
		}
	}
	auth := rest[:authEnd]
	if len(auth) == 0 {
		return "", "", "", true, false
	}
	colonIdx := -1
	for i := 0; i < len(auth); i++ {
		c := auth[i]
		if c == ':' {
			if colonIdx >= 0 {
				return "", "", "", false, false
			}
			colonIdx = i
			continue
		}
		if colonIdx < 0 {
			isHostChar := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
				(c >= '0' && c <= '9') || c == '.' || c == '-'
			if !isHostChar {
				return "", "", "", false, false
			}
		} else if c < '0' || c > '9' {
			return "", "", "", true, false
		}
	}
	if colonIdx >= 0 {
		host = auth[:colonIdx]
		port = auth[colonIdx+1:]
	} else {
		host = auth
	}
	if host == "" {
		return "", "", "", true, false
	}
	if port == "443" {
		port = ""
	}
	// Check remaining path/query/fragment for control chars that net/url.Parse rejects,
	// and fall back to net/url.Parse when '%' appears so invalid %XX escapes are rejected identically.
	pathStart := authEnd
	pathEnd := len(rest)
	for i := authEnd; i < len(rest); i++ {
		c := rest[i]
		if c <= 0x1f || c == 0x7f {
			return "", "", "", true, false
		}
		if c == '%' {
			return "", "", "", false, false
		}
		if pathEnd == len(rest) && (c == '?' || c == '#') {
			pathEnd = i
		}
	}
	if pathStart < pathEnd && rest[pathStart] == '/' {
		pathPart = rest[pathStart:pathEnd]
	}
	return host, port, pathPart, true, true
}

func formatCanonicalHTTPSOrigin(src, host, port string) string {
	// Zero-allocation fast path when src already starts with canonical lowercase "https://host[:port]".
	schemeLower := src[:8] == "https://"
	hostLower := true
	for i := 0; i < len(host); i++ {
		if host[i] >= 'A' && host[i] <= 'Z' {
			hostLower = false
			break
		}
	}
	if schemeLower && hostLower {
		if port == "" {
			end := 8 + len(host)
			if end == len(src) || src[end] == '/' || src[end] == '?' || src[end] == '#' {
				return src[:end]
			}
			// Colon existed in src (e.g. ":443" or empty ":"); slice before ':'.
			if src[end] == ':' {
				return src[:end]
			}
		} else {
			end := 8 + len(host) + 1 + len(port)
			if end <= len(src) && src[8+len(host)] == ':' && src[8+len(host)+1:end] == port {
				return src[:end]
			}
		}
	}
	totalLen := 8 + len(host)
	if port != "" {
		totalLen += 1 + len(port)
	}
	var stackBuf [256]byte
	var buf []byte
	if totalLen <= len(stackBuf) {
		buf = stackBuf[:totalLen]
	} else {
		buf = make([]byte, totalLen)
	}
	copy(buf, "https://")
	for i := 0; i < len(host); i++ {
		c := host[i]
		if c >= 'A' && c <= 'Z' {
			c += 32
		}
		buf[8+i] = c
	}
	if port != "" {
		buf[8+len(host)] = ':'
		copy(buf[8+len(host)+1:], port)
	}
	return string(buf)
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
// Optimized for zero heap allocations on both ASCII relative-path and allowlisted HTTPS fast paths.
func ValidateUIEntryURL(raw string, allowedOrigins ...string) (string, bool) {
	n := len(raw)
	if n == 0 {
		return "", false
	}

	hasNonASCII := false
	hasPercent := false
	queryOrFrag := -1
	for i := 0; i < n; i++ {
		c := raw[i]
		if c <= 0x20 || c == 0x7f || c == '\\' {
			return "", false
		}
		if c >= 0x80 {
			hasNonASCII = true
			continue
		}
		if queryOrFrag < 0 && (c == '?' || c == '#') {
			queryOrFrag = i
		}
		if c == '%' {
			hasPercent = true
			if i+2 < n {
				b1 := raw[i+1] | 0x20
				b2 := raw[i+2] | 0x20
				if (b1 == '2' && b2 == 'e') || (b1 == '5' && b2 == 'c') || (raw[i+1] == '0' && raw[i+2] == '0') {
					return "", false
				}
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
		if queryOrFrag >= 0 {
			pathPart = raw[:queryOrFrag]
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

	// Zero-allocation fast path for simple ASCII https:// URLs without percent escapes.
	if !hasPercent && !hasNonASCII {
		if host, port, pathPart, simple, ok := parseSimpleHTTPSOrigin(raw); simple {
			if !ok {
				return "", false
			}
			if hasDotPathSegment(pathPart) {
				return "", false
			}
			var canonicalOrigin string
			for _, ao := range allowedOrigins {
				aoTrimmed := strings.TrimSpace(ao)
				if aoHost, aoPort, _, aoSimple, aoOK := parseSimpleHTTPSOrigin(aoTrimmed); aoSimple {
					if aoOK && port == aoPort && strings.EqualFold(host, aoHost) {
						return raw, true
					}
					continue
				}
				if canonicalOrigin == "" {
					canonicalOrigin = formatCanonicalHTTPSOrigin(raw, host, port)
				}
				if allowedNorm, aOK := normalizeHTTPSOriginSlow(aoTrimmed); aOK && allowedNorm == canonicalOrigin {
					return raw, true
				}
			}
			return "", false
		}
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
