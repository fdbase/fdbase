package extsdk

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

const (
	// URIScheme is the global FDBase resource locator scheme.
	URIScheme = "fdb://"

	maxURILength = 2048

	// Canonical fdb:// provider segments for 4-in-1 native synergy resources.
	URIProviderKB            = "kb"
	URIProviderVFS           = "vfs"
	URIProviderAgentRooms    = "agentrooms"
	URIProviderConversations = "conversations"

	// Canonical fdb:// kind segments for Enterprise KB & Agent Rooms resources.
	URIKindKBDoc        = "doc"
	URIKindKBCollection = "collection"
	URIKindKBGap        = "gap"
	URIKindAgent        = "agent"

	// Standardized ext-collab bidirectional backlink relation enum.
	BacklinkRelationReferences    = "references"
	BacklinkRelationDistilledFrom = "distilled_from"
	BacklinkRelationGovernedBy    = "governed_by"
	BacklinkRelationClosesGap     = "closes_gap"
	BacklinkRelationCitedIn       = "cited_in"
)

// StandardSynergyBacklinkRelations returns the canonical ordered list of the 4
// standardized 4-in-1 native synergy ext-collab backlink relation types.
func StandardSynergyBacklinkRelations() []string {
	return []string{
		BacklinkRelationDistilledFrom,
		BacklinkRelationGovernedBy,
		BacklinkRelationClosesGap,
		BacklinkRelationCitedIn,
	}
}

// IsStandardBacklinkRelation reports whether relation is one of the canonical
// FDBase backlink relation identifiers (default "references" or the 4 synergy relations).
func IsStandardBacklinkRelation(relation string) bool {
	switch relation {
	case BacklinkRelationReferences,
		BacklinkRelationDistilledFrom,
		BacklinkRelationGovernedBy,
		BacklinkRelationClosesGap,
		BacklinkRelationCitedIn:
		return true
	default:
		return false
	}
}

// KBDocURI builds and validates a canonical `fdb://<space>/kb/doc/<file_id>[#<anchor>]` URI.
func KBDocURI(spaceSlug, fileID, anchor string) (ResourceURI, error) {
	u := ResourceURI{
		Space:      spaceSlug,
		Provider:   URIProviderKB,
		Kind:       URIKindKBDoc,
		ResourceID: fileID,
		Anchor:     anchor,
	}
	if err := u.Validate(); err != nil {
		return ResourceURI{}, err
	}
	if anchor != "" {
		if _, _, ok := ParseKBDocAnchor(anchor); !ok {
			return ResourceURI{}, fmt.Errorf("invalid kb doc anchor %q: expected v<ver> or sec-<slug>", anchor)
		}
	}
	return u, nil
}

// KBCollectionURI builds and validates a canonical `fdb://<space>/kb/collection/<term_or_folder_id>` URI.
func KBCollectionURI(spaceSlug, termOrFolderID string) (ResourceURI, error) {
	u := ResourceURI{
		Space:      spaceSlug,
		Provider:   URIProviderKB,
		Kind:       URIKindKBCollection,
		ResourceID: termOrFolderID,
	}
	if err := u.Validate(); err != nil {
		return ResourceURI{}, err
	}
	return u, nil
}

// KBGapURI builds and validates a canonical `fdb://<space>/kb/gap/<gap_id>` URI.
func KBGapURI(spaceSlug, gapID string) (ResourceURI, error) {
	u := ResourceURI{
		Space:      spaceSlug,
		Provider:   URIProviderKB,
		Kind:       URIKindKBGap,
		ResourceID: gapID,
	}
	if err := u.Validate(); err != nil {
		return ResourceURI{}, err
	}
	return u, nil
}

// AgentProfileURI builds and validates a canonical `fdb://<space>/agentrooms/agent/<agent_slug>` URI.
func AgentProfileURI(spaceSlug, agentSlug string) (ResourceURI, error) {
	if strings.IndexByte(agentSlug, '/') >= 0 {
		return ResourceURI{}, fmt.Errorf("invalid agent slug %q: must not contain '/'", agentSlug)
	}
	u := ResourceURI{
		Space:      spaceSlug,
		Provider:   URIProviderAgentRooms,
		Kind:       URIKindAgent,
		ResourceID: agentSlug,
	}
	if err := u.Validate(); err != nil {
		return ResourceURI{}, err
	}
	return u, nil
}

// ParseKBDocAnchor parses a KB document URI anchor (`v<positive-int>` or `sec-<slug>`).
// An empty anchor returns (0, "", true).
func ParseKBDocAnchor(anchor string) (versionNo int, sectionSlug string, ok bool) {
	if anchor == "" {
		return 0, "", true
	}
	if strings.HasPrefix(anchor, "v") && len(anchor) > 1 {
		v, err := strconv.Atoi(anchor[1:])
		if err != nil || v <= 0 {
			return 0, "", false
		}
		// Reject leading zeros like "v01" or signs like "v+1".
		if strconv.Itoa(v) != anchor[1:] {
			return 0, "", false
		}
		return v, "", true
	}
	if strings.HasPrefix(anchor, "sec-") {
		slug := anchor[len("sec-"):]
		if slug == "" || !isValidSpaceSegment(slug) {
			return 0, "", false
		}
		return 0, slug, true
	}
	return 0, "", false
}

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

func isLowerAlpha(c byte) bool { return c >= 'a' && c <= 'z' }
func isDigit(c byte) bool      { return c >= '0' && c <= '9' }
func isLowerAlnum(c byte) bool { return isLowerAlpha(c) || isDigit(c) }

func asciiLower(c byte) byte {
	if c >= 'A' && c <= 'Z' {
		return c + ('a' - 'A')
	}
	return c
}

// isValidSpaceSegment matches ^[a-z0-9][a-z0-9_-]{0,63}$ with zero allocations.
func isValidSpaceSegment(s string) bool {
	n := len(s)
	if n == 0 || n > 64 || !isLowerAlnum(s[0]) {
		return false
	}
	for i := 1; i < n; i++ {
		c := s[i]
		if !isLowerAlnum(c) && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

// isValidBuiltinProvider matches ^[a-z][a-z0-9_-]{0,31}$ with zero allocations.
func isValidBuiltinProvider(s string) bool {
	n := len(s)
	if n == 0 || n > 32 || !isLowerAlpha(s[0]) {
		return false
	}
	for i := 1; i < n; i++ {
		c := s[i]
		if !isLowerAlnum(c) && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

// isValidExtProvider matches ^ext:[a-z][a-z0-9-]{0,46}[a-z0-9]$|^ext:[a-z]$ with zero allocations.
func isValidExtProvider(s string) bool {
	if len(s) < 5 || s[0] != 'e' || s[1] != 'x' || s[2] != 't' || s[3] != ':' {
		return false
	}
	return isValidExtSlug(s[4:])
}

// isValidKindSegment matches ^[a-z][a-z0-9_-]{0,31}$ with zero allocations.
func isValidKindSegment(s string) bool {
	return isValidBuiltinProvider(s)
}

func isValidProviderName(provider string) bool {
	if strings.Contains(provider, "--") {
		return false
	}
	return isValidBuiltinProvider(provider) || isValidExtProvider(provider)
}

// splitFourSlashParts splits s by '/' into at most 4 segments without allocating a slice.
func splitFourSlashParts(s string) (p0, p1, p2, p3 string, ok bool) {
	i1 := strings.IndexByte(s, '/')
	if i1 < 0 {
		return "", "", "", "", false
	}
	p0 = s[:i1]
	r1 := s[i1+1:]

	i2 := strings.IndexByte(r1, '/')
	if i2 < 0 {
		return "", "", "", "", false
	}
	p1 = r1[:i2]
	r2 := r1[i2+1:]

	i3 := strings.IndexByte(r2, '/')
	if i3 < 0 {
		return "", "", "", "", false
	}
	p2 = r2[:i3]
	p3 = r2[i3+1:]
	return p0, p1, p2, p3, true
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

	rest := raw[len(URIScheme):]
	var anchor string
	if idx := strings.IndexByte(rest, '#'); idx >= 0 {
		anchor = rest[idx+1:]
		rest = rest[:idx]
		if anchor == "" {
			return ResourceURI{}, fmt.Errorf("invalid resource URI %q: empty anchor after '#'", raw)
		}
		if strings.IndexByte(anchor, '#') >= 0 {
			return ResourceURI{}, fmt.Errorf("invalid resource URI %q: multiple '#' anchors", raw)
		}
	}

	space, provider, kind, resourceID, ok := splitFourSlashParts(rest)
	if !ok {
		return ResourceURI{}, fmt.Errorf("invalid resource URI %q: expected fdb://<space>/<provider>/<kind>/<resource-id>", raw)
	}

	u := ResourceURI{
		Space:      space,
		Provider:   provider,
		Kind:       kind,
		ResourceID: resourceID,
		Anchor:     anchor,
	}
	// Raw safety and anchor '#' checks already passed on the full raw string; validate structural rules directly.
	if !isValidSpaceSegment(u.Space) {
		return ResourceURI{}, fmt.Errorf("invalid URI space segment %q", u.Space)
	}
	if !isValidProviderName(u.Provider) {
		return ResourceURI{}, fmt.Errorf("invalid URI provider segment %q", u.Provider)
	}
	if !isValidKindSegment(u.Kind) {
		return ResourceURI{}, fmt.Errorf("invalid URI kind segment %q", u.Kind)
	}
	if err := validateResourceIDStructure(u.ResourceID); err != nil {
		return ResourceURI{}, err
	}
	return u, nil
}

// Validate checks every component of a ResourceURI for format compliance and injection safety.
func (u ResourceURI) Validate() error {
	if !isValidSpaceSegment(u.Space) {
		return fmt.Errorf("invalid URI space segment %q", u.Space)
	}
	if !isValidProviderName(u.Provider) {
		return fmt.Errorf("invalid URI provider segment %q", u.Provider)
	}
	if !isValidKindSegment(u.Kind) {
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
	totalLen := len(URIScheme) + len(u.Space) + 1 + len(u.Provider) + 1 + len(u.Kind) + 1 + len(u.ResourceID)
	if u.Anchor != "" {
		totalLen += 1 + len(u.Anchor)
	}
	if totalLen > maxURILength {
		return errors.New("URI exceeds maximum length of 2048 bytes")
	}
	return nil
}

// Format returns the canonical fdb:// URI string.
func (u ResourceURI) Format() string {
	n := len(URIScheme) + len(u.Space) + 1 + len(u.Provider) + 1 + len(u.Kind) + 1 + len(u.ResourceID)
	if u.Anchor != "" {
		n += 1 + len(u.Anchor)
	}
	var b strings.Builder
	b.Grow(n)
	b.WriteString(URIScheme)
	b.WriteString(u.Space)
	b.WriteByte('/')
	b.WriteString(u.Provider)
	b.WriteByte('/')
	b.WriteString(u.Kind)
	b.WriteByte('/')
	b.WriteString(u.ResourceID)
	if u.Anchor != "" {
		b.WriteByte('#')
		b.WriteString(u.Anchor)
	}
	return b.String()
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

type parsedURIPattern struct {
	space        string
	provider     string
	kind         string
	resourceID   string
	anchor       string
	hasAnchorPat bool
}

func parseURIPattern(pattern string) (parsedURIPattern, error) {
	if err := checkURIRawSafety(pattern); err != nil {
		return parsedURIPattern{}, fmt.Errorf("unsafe URI pattern: %w", err)
	}
	if !strings.HasPrefix(pattern, URIScheme) {
		return parsedURIPattern{}, fmt.Errorf("invalid URI pattern %q: must start with %q", pattern, URIScheme)
	}
	rest := pattern[len(URIScheme):]
	var anchorPat string
	hasAnchorPat := false
	if idx := strings.IndexByte(rest, '#'); idx >= 0 {
		anchorPat = rest[idx+1:]
		rest = rest[:idx]
		if anchorPat == "" || strings.IndexByte(anchorPat, '#') >= 0 {
			return parsedURIPattern{}, fmt.Errorf("invalid URI pattern %q: invalid anchor pattern", pattern)
		}
		hasAnchorPat = true
	}
	p0, p1, p2, p3, ok := splitFourSlashParts(rest)
	if !ok {
		return parsedURIPattern{}, fmt.Errorf("invalid URI pattern %q: expected fdb://<space>/<provider>/<kind>/<resource-id>", pattern)
	}
	if p0 == "" {
		return parsedURIPattern{}, fmt.Errorf("invalid URI pattern %q: segment 0 is empty", pattern)
	}
	if p1 == "" {
		return parsedURIPattern{}, fmt.Errorf("invalid URI pattern %q: segment 1 is empty", pattern)
	}
	if p2 == "" {
		return parsedURIPattern{}, fmt.Errorf("invalid URI pattern %q: segment 2 is empty", pattern)
	}
	if p3 == "" {
		return parsedURIPattern{}, fmt.Errorf("invalid URI pattern %q: segment 3 is empty", pattern)
	}
	if err := checkPathSegmentsNoTraversal(p3); err != nil {
		return parsedURIPattern{}, fmt.Errorf("invalid URI pattern %q: %w", pattern, err)
	}
	return parsedURIPattern{
		space:        p0,
		provider:     p1,
		kind:         p2,
		resourceID:   p3,
		anchor:       anchorPat,
		hasAnchorPat: hasAnchorPat,
	}, nil
}

func (p parsedURIPattern) matchURI(u ResourceURI) bool {
	if !matchWildcard(p.space, u.Space) {
		return false
	}
	if !matchWildcard(p.provider, u.Provider) {
		return false
	}
	if !matchWildcard(p.kind, u.Kind) {
		return false
	}
	if !matchWildcard(p.resourceID, u.ResourceID) {
		return false
	}
	if p.hasAnchorPat {
		if u.Anchor == "" {
			return false
		}
		if !matchWildcard(p.anchor, u.Anchor) {
			return false
		}
	}
	return true
}

// ValidateURIPattern validates an fdb:// wildcard pattern used by ui.panel or ui.action routing.
func ValidateURIPattern(pattern string) error {
	_, err := parseURIPattern(pattern)
	return err
}

// CompiledURIPattern is a pre-validated, zero-allocation wildcard matcher for fdb:// URIs.
type CompiledURIPattern struct {
	pat parsedURIPattern
}

// CompileURIPattern validates and compiles an fdb:// wildcard pattern once for repeated O(len) matching.
func CompileURIPattern(pattern string) (CompiledURIPattern, error) {
	p, err := parseURIPattern(pattern)
	if err != nil {
		return CompiledURIPattern{}, err
	}
	return CompiledURIPattern{pat: p}, nil
}

// Match reports whether an already-validated ResourceURI matches this compiled pattern with zero allocations.
func (c CompiledURIPattern) Match(u ResourceURI) bool {
	return c.pat.matchURI(u)
}

// MatchPattern checks whether rawURI matches the given fdb:// wildcard pattern.
// Wildcard '*' matches any sequence of characters within space, provider, kind, or
// across the entire resource-id (including nested '/' segments).
// If pattern omits '#anchor', the URI's anchor is ignored; if pattern includes '#anchor',
// the URI's anchor must match the anchor wildcard pattern.
func MatchPattern(pattern, rawURI string) (bool, error) {
	p, err := parseURIPattern(pattern)
	if err != nil {
		return false, err
	}
	u, err := ParseURI(rawURI)
	if err != nil {
		return false, err
	}
	return p.matchURI(u), nil
}

// MatchPattern checks whether the ResourceURI matches the given fdb:// wildcard pattern.
func (u ResourceURI) MatchPattern(pattern string) (bool, error) {
	p, err := parseURIPattern(pattern)
	if err != nil {
		return false, err
	}
	if err := u.Validate(); err != nil {
		return false, err
	}
	return p.matchURI(u), nil
}

func checkURIRawSafety(raw string) error {
	n := len(raw)
	if n == 0 {
		return errors.New("URI is empty")
	}
	if n > maxURILength {
		return errors.New("URI exceeds maximum length of 2048 bytes")
	}
	for i := 0; i < n; i++ {
		c := raw[i]
		if c <= 0x20 || c == 0x7f {
			return fmt.Errorf("URI contains disallowed whitespace or control byte 0x%02x", c)
		}
		switch c {
		case '\\', '<', '>', '"', '\'', ';', '`', '?':
			return fmt.Errorf("URI contains disallowed character %q", c)
		case '%':
			if i+2 < n {
				h1 := asciiLower(raw[i+1])
				h2 := asciiLower(raw[i+2])
				switch {
				case h1 == '2' && h2 == 'e':
					return errors.New(`URI contains disallowed percent-encoded sequence "%2e"`)
				case h1 == '2' && h2 == 'f':
					return errors.New(`URI contains disallowed percent-encoded sequence "%2f"`)
				case h1 == '5' && h2 == 'c':
					return errors.New(`URI contains disallowed percent-encoded sequence "%5c"`)
				case h1 == '0' && h2 == '0':
					return errors.New(`URI contains disallowed percent-encoded sequence "%00"`)
				case h1 == '0' && h2 == 'a':
					return errors.New(`URI contains disallowed percent-encoded sequence "%0a"`)
				case h1 == '0' && h2 == 'd':
					return errors.New(`URI contains disallowed percent-encoded sequence "%0d"`)
				}
			}
		}
	}
	return nil
}

func validateResourceIDStructure(id string) error {
	if id == "" {
		return errors.New("URI resource-id is empty")
	}
	if id[0] == '/' || id[len(id)-1] == '/' {
		return fmt.Errorf("invalid URI resource-id %q: leading or trailing '/'", id)
	}
	return checkPathSegmentsNoTraversal(id)
}

func validateResourceID(id string) error {
	if id == "" {
		return errors.New("URI resource-id is empty")
	}
	if err := checkURIRawSafety(id); err != nil {
		return fmt.Errorf("invalid URI resource-id %q: %w", id, err)
	}
	if id[0] == '/' || id[len(id)-1] == '/' {
		return fmt.Errorf("invalid URI resource-id %q: leading or trailing '/'", id)
	}
	if strings.IndexByte(id, '#') >= 0 {
		return fmt.Errorf("invalid URI resource-id %q: contains '#'", id)
	}
	return checkPathSegmentsNoTraversal(id)
}

func checkPathSegmentsNoTraversal(path string) error {
	rem := path
	for {
		var seg string
		if idx := strings.IndexByte(rem, '/'); idx >= 0 {
			seg = rem[:idx]
			rem = rem[idx+1:]
		} else {
			seg = rem
			rem = ""
		}

		if seg == "" {
			return fmt.Errorf("contains empty path segment in %q", path)
		}
		if seg == "." || seg == ".." {
			return fmt.Errorf("path traversal segment %q is forbidden", seg)
		}
		// Also guard against embedded colon-delimited traversal like repo@main:../secret or a:b:..
		if strings.IndexByte(seg, ':') >= 0 {
			subRem := seg
			for {
				var sub string
				if cidx := strings.IndexByte(subRem, ':'); cidx >= 0 {
					sub = subRem[:cidx]
					subRem = subRem[cidx+1:]
				} else {
					sub = subRem
					subRem = ""
				}
				if sub == "." || sub == ".." {
					return fmt.Errorf("path traversal segment %q is forbidden", seg)
				}
				if len(subRem) == 0 {
					break
				}
			}
		}
		if len(rem) == 0 {
			// Check if path ended with '/' (handled by caller for resourceID, caught here for pattern).
			if len(path) > 0 && path[len(path)-1] == '/' {
				return fmt.Errorf("contains empty path segment in %q", path)
			}
			return nil
		}
	}
}

func validateAnchor(anchor string) error {
	if err := checkURIRawSafety(anchor); err != nil {
		return fmt.Errorf("invalid URI anchor %q: %w", anchor, err)
	}
	if strings.IndexByte(anchor, '#') >= 0 {
		return fmt.Errorf("invalid URI anchor %q: contains '#'", anchor)
	}
	return nil
}

// matchWildcard performs linear-time '*' wildcard matching (no backtracking ReDoS).
func matchWildcard(pattern, text string) bool {
	if pattern == "*" {
		return true
	}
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
