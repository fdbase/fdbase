package extsdk

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const (
	// URIScheme is the global FDBase resource locator scheme.
	URIScheme = "fdb://"
)

// ResourceURI represents the FDBase global resource locator:
//
//	fdb://<space-slug>/<provider>/<kind>/<resource-id>[#<anchor>]
type ResourceURI struct {
	Space      string `json:"space"`
	Provider   string `json:"provider"`
	Kind       string `json:"kind"`
	ResourceID string `json:"resource_id"`
	Anchor     string `json:"anchor,omitempty"`
}

var (
	reSpaceSegment    = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	reBuiltinProvider = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)
	reExtProvider     = regexp.MustCompile(`^ext:[a-z][a-z0-9-]{0,46}[a-z0-9]$|^ext:[a-z]$`)
	reKindSegment     = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)
)

func isValidProviderName(provider string) bool {
	if strings.Contains(provider, "--") {
		return false
	}
	return reBuiltinProvider.MatchString(provider) || reExtProvider.MatchString(provider)
}

// ParseURI parses and strictly validates a global fdb:// resource URI.
// It defends against path traversal, percent-encoding bypasses, control characters,
// and injection tokens.
func ParseURI(raw string) (ResourceURI, error) {
	if err := checkURIRawSafety(raw); err != nil {
		return ResourceURI{}, err
	}
	if !strings.HasPrefix(raw, URIScheme) {
		return ResourceURI{}, fmt.Errorf("invalid resource URI %q: must start with %q", raw, URIScheme)
	}

	rest := strings.TrimPrefix(raw, URIScheme)
	var anchor string
	if idx := strings.IndexByte(rest, '#'); idx >= 0 {
		anchor = rest[idx+1:]
		rest = rest[:idx]
		if anchor == "" {
			return ResourceURI{}, fmt.Errorf("invalid resource URI %q: empty anchor after '#'", raw)
		}
		if strings.ContainsRune(anchor, '#') {
			return ResourceURI{}, fmt.Errorf("invalid resource URI %q: multiple '#' anchors", raw)
		}
	}

	// Split into exactly 4 parts: space / provider / kind / resource-id (resource-id may contain '/').
	parts := strings.SplitN(rest, "/", 4)
	if len(parts) != 4 {
		return ResourceURI{}, fmt.Errorf("invalid resource URI %q: expected fdb://<space>/<provider>/<kind>/<resource-id>", raw)
	}

	u := ResourceURI{
		Space:      parts[0],
		Provider:   parts[1],
		Kind:       parts[2],
		ResourceID: parts[3],
		Anchor:     anchor,
	}
	if err := u.Validate(); err != nil {
		return ResourceURI{}, err
	}
	return u, nil
}

// Validate checks every component of a ResourceURI for format compliance and injection safety.
func (u ResourceURI) Validate() error {
	if !reSpaceSegment.MatchString(u.Space) {
		return fmt.Errorf("invalid URI space segment %q", u.Space)
	}
	if !isValidProviderName(u.Provider) {
		return fmt.Errorf("invalid URI provider segment %q", u.Provider)
	}
	if !reKindSegment.MatchString(u.Kind) {
		return fmt.Errorf("invalid URI kind segment %q", u.Kind)
	}
	if err := validateResourceID(u.ResourceID); err != nil {
		return err
	}
	if u.Anchor != "" {
		if err := validateAnchor(u.Anchor); err != nil {
			return err
		}
	}
	return nil
}

// Format returns the canonical fdb:// URI string.
func (u ResourceURI) Format() string {
	base := URIScheme + u.Space + "/" + u.Provider + "/" + u.Kind + "/" + u.ResourceID
	if u.Anchor != "" {
		return base + "#" + u.Anchor
	}
	return base
}

// String implements fmt.Stringer by delegating to Format.
func (u ResourceURI) String() string {
	return u.Format()
}

// FormatValidated validates the ResourceURI before formatting it.
func (u ResourceURI) FormatValidated() (string, error) {
	if err := u.Validate(); err != nil {
		return "", err
	}
	return u.Format(), nil
}

// ValidateURIPattern validates an fdb:// wildcard pattern used by ui.panel or ui.action routing.
func ValidateURIPattern(pattern string) error {
	if err := checkURIRawSafety(pattern); err != nil {
		return fmt.Errorf("unsafe URI pattern: %w", err)
	}
	if !strings.HasPrefix(pattern, URIScheme) {
		return fmt.Errorf("invalid URI pattern %q: must start with %q", pattern, URIScheme)
	}
	rest := strings.TrimPrefix(pattern, URIScheme)
	if idx := strings.IndexByte(rest, '#'); idx >= 0 {
		anchorPat := rest[idx+1:]
		rest = rest[:idx]
		if anchorPat == "" || strings.ContainsRune(anchorPat, '#') {
			return fmt.Errorf("invalid URI pattern %q: invalid anchor pattern", pattern)
		}
	}
	parts := strings.SplitN(rest, "/", 4)
	if len(parts) != 4 {
		return fmt.Errorf("invalid URI pattern %q: expected fdb://<space>/<provider>/<kind>/<resource-id>", pattern)
	}
	for i, seg := range parts {
		if seg == "" {
			return fmt.Errorf("invalid URI pattern %q: segment %d is empty", pattern, i)
		}
	}
	if err := checkPathSegmentsNoTraversal(parts[3]); err != nil {
		return fmt.Errorf("invalid URI pattern %q: %w", pattern, err)
	}
	return nil
}

// MatchPattern checks whether rawURI matches the given fdb:// wildcard pattern.
// Wildcard '*' matches any sequence of characters within space, provider, kind, or
// across the entire resource-id (including nested '/' segments).
// If pattern omits '#anchor', the URI's anchor is ignored; if pattern includes '#anchor',
// the URI's anchor must match the anchor wildcard pattern.
func MatchPattern(pattern, rawURI string) (bool, error) {
	if err := ValidateURIPattern(pattern); err != nil {
		return false, err
	}
	u, err := ParseURI(rawURI)
	if err != nil {
		return false, err
	}
	return u.MatchPattern(pattern)
}

// MatchPattern checks whether the ResourceURI matches the given fdb:// wildcard pattern.
func (u ResourceURI) MatchPattern(pattern string) (bool, error) {
	if err := ValidateURIPattern(pattern); err != nil {
		return false, err
	}
	if err := u.Validate(); err != nil {
		return false, err
	}
	rest := strings.TrimPrefix(pattern, URIScheme)
	var anchorPat string
	hasAnchorPat := false
	if idx := strings.IndexByte(rest, '#'); idx >= 0 {
		anchorPat = rest[idx+1:]
		rest = rest[:idx]
		hasAnchorPat = true
	}
	parts := strings.SplitN(rest, "/", 4)
	if !matchWildcard(parts[0], u.Space) {
		return false, nil
	}
	if !matchWildcard(parts[1], u.Provider) {
		return false, nil
	}
	if !matchWildcard(parts[2], u.Kind) {
		return false, nil
	}
	if !matchWildcard(parts[3], u.ResourceID) {
		return false, nil
	}
	if hasAnchorPat {
		if u.Anchor == "" {
			return false, nil
		}
		if !matchWildcard(anchorPat, u.Anchor) {
			return false, nil
		}
	}
	return true, nil
}

func checkURIRawSafety(raw string) error {
	if raw == "" {
		return errors.New("URI is empty")
	}
	if len(raw) > 2048 {
		return errors.New("URI exceeds maximum length of 2048 bytes")
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c <= 0x20 || c == 0x7f {
			return fmt.Errorf("URI contains disallowed whitespace or control byte 0x%02x", c)
		}
		switch c {
		case '\\', '<', '>', '"', '\'', ';', '`', '?':
			return fmt.Errorf("URI contains disallowed character %q", c)
		}
	}
	lower := strings.ToLower(raw)
	for _, encoded := range []string{"%2e", "%2f", "%5c", "%00", "%0a", "%0d"} {
		if strings.Contains(lower, encoded) {
			return fmt.Errorf("URI contains disallowed percent-encoded sequence %q", encoded)
		}
	}
	return nil
}

func validateResourceID(id string) error {
	if id == "" {
		return errors.New("URI resource-id is empty")
	}
	if err := checkURIRawSafety("fdb://a/b/c/" + id); err != nil {
		return fmt.Errorf("invalid URI resource-id %q: %w", id, err)
	}
	if strings.HasPrefix(id, "/") || strings.HasSuffix(id, "/") {
		return fmt.Errorf("invalid URI resource-id %q: leading or trailing '/'", id)
	}
	if strings.ContainsRune(id, '#') {
		return fmt.Errorf("invalid URI resource-id %q: contains '#'", id)
	}
	return checkPathSegmentsNoTraversal(id)
}

func checkPathSegmentsNoTraversal(path string) error {
	segments := strings.Split(path, "/")
	for _, seg := range segments {
		if seg == "" {
			return fmt.Errorf("contains empty path segment in %q", path)
		}
		if seg == "." || seg == ".." {
			return fmt.Errorf("path traversal segment %q is forbidden", seg)
		}
		// Also guard against embedded colon-delimited traversal like repo@main:../secret.
		if idx := strings.IndexByte(seg, ':'); idx >= 0 {
			afterColon := seg[idx+1:]
			if afterColon == "." || afterColon == ".." {
				return fmt.Errorf("path traversal segment %q is forbidden", seg)
			}
		}
	}
	return nil
}

func validateAnchor(anchor string) error {
	if err := checkURIRawSafety("fdb://a/b/c/d#" + anchor); err != nil {
		return fmt.Errorf("invalid URI anchor %q: %w", anchor, err)
	}
	if strings.ContainsRune(anchor, '#') {
		return fmt.Errorf("invalid URI anchor %q: contains '#'", anchor)
	}
	return nil
}

// matchWildcard performs linear-time '*' wildcard matching (no backtracking ReDoS).
func matchWildcard(pattern, text string) bool {
	pi, ti := 0, 0
	starIdx, matchIdx := -1, 0

	for ti < len(text) {
		if pi < len(pattern) && pattern[pi] == text[ti] {
			pi++
			ti++
		} else if pi < len(pattern) && pattern[pi] == '*' {
			starIdx = pi
			matchIdx = ti
			pi++
		} else if starIdx != -1 {
			pi = starIdx + 1
			matchIdx++
			ti = matchIdx
		} else {
			return false
		}
	}
	for pi < len(pattern) && pattern[pi] == '*' {
		pi++
	}
	return pi == len(pattern)
}
