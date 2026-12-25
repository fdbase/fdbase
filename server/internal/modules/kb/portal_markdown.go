package kb

import (
	"fmt"
	"net/url"
	"path"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const portalDocLinkPrefix = "#portal-doc/"

var (
	// Matches Markdown links and images: [label](target) or ![alt](target)
	// Supports optional angle-bracket destination or optional title.
	portalMDLinkRe = regexp.MustCompile(`(!?)\[([^\[\]\r\n]*)\]\(([^)\r\n]+)\)`)
	// Matches Markdown reference-style link definitions: [id]: target
	portalRefLinkDefRe = regexp.MustCompile(`(?m)^([ \t]{0,3}\[[^\]\r\n]+\]:[ \t]*)(\S+)([ \t]*.*)$`)
	// Matches Markdown syntax tokens for plain-text search snippet cleanup.
	snippetHeadingPrefixRe   = regexp.MustCompile(`(?m)^[ \t]{0,3}#{1,6}[ \t]+`)
	snippetQuotePrefixRe     = regexp.MustCompile(`(?m)^[ \t]{0,3}(?:>[ \t]?)+`)
	snippetListPrefixRe      = regexp.MustCompile(`(?m)^[ \t]{0,3}(?:[-*+]|[0-9]+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?`)
	snippetHRLineRe          = regexp.MustCompile(`(?m)^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$`)
	snippetTableSepLineRe    = regexp.MustCompile(`(?m)^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$`)
	snippetTruncatedLinkRe   = regexp.MustCompile(`!?\[([^\[\]\r\n]+)\]\([^)\r\n]*$`)
	snippetInlineStyleRe     = regexp.MustCompile("(`+|\\*\\*|__|~~|\\*)")
	snippetMultiSpaceRe      = regexp.MustCompile(`[ \t\r\n]+`)
)

type portalVisibleDoc struct {
	FileID             string
	SpaceRelPath       string
	PortalRelPath      string
	Title              string
	PublishedVersionNo int
	UpdatedAtRFC3339   string
}

type portalLinkContext struct {
	SpaceSlug      string
	RootFolderPath string
	BySpacePath    map[string]portalVisibleDoc // keyed by normalized space rel_path
	BySpacePathLow map[string]portalVisibleDoc // case-insensitive fallback for wiki-links
	ByFileID       map[string]portalVisibleDoc // keyed by lowercase UUID string
}

// sanitizePortalMarkdown enforces S4 Lock #4 on returned Markdown content (and search snippets):
//   - Rewrites visible in-portal [[...]], fdb://, and relative document links into safe
//     portal-relative links `[label](#portal-doc/<encoded-portal-rel-path>)`.
//   - Strips all out-of-scope, restricted, unpublished, hidden, or cross-space [[...]],
//     fdb://, and relative links to plain text so ZERO fdb:// URIs, internal space slugs,
//     ancestor folder paths, or file UUIDs can ever leak.
func sanitizePortalMarkdown(content, currentSpaceRelPath string, lctx portalLinkContext) string {
	if content == "" {
		return ""
	}
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")

	inFence := false
	var fenceChar byte
	fenceLen := 0

	for i, line := range lines {
		if !inFence {
			if m := fenceOpenRe.FindStringSubmatch(line); len(m) == 2 {
				inFence = true
				fenceChar = m[1][0]
				fenceLen = len(m[1])
				// Even inside fence info string, scrub any bare fdb:// URI.
				lines[i] = scrubBareFDBURIs(line)
				continue
			}
			lines[i] = sanitizePortalMarkdownLine(line, currentSpaceRelPath, lctx)
			continue
		}

		// Inside a fenced code block: still scrub any bare fdb:// URI so internal
		// space slugs or file UUIDs cannot leak through code blocks.
		lines[i] = scrubBareFDBURIs(line)

		trimmed := strings.TrimSpace(line)
		if len(trimmed) >= fenceLen && isUniformChar(trimmed, fenceChar) {
			inFence = false
			fenceChar = 0
			fenceLen = 0
		}
	}

	return strings.Join(lines, "\n")
}

func sanitizePortalMarkdownLine(line, currentSpaceRelPath string, lctx portalLinkContext) string {
	if line == "" {
		return ""
	}

	// Preserve inline code spans during link rewriting, but still scrub bare fdb:// inside them.
	type codePlaceholder struct {
		token string
		value string
	}
	var placeholders []codePlaceholder
	masked := inlineCodeRe.ReplaceAllStringFunc(line, func(span string) string {
		tok := fmt.Sprintf("\x00PCODE_%d_\x00", len(placeholders))
		placeholders = append(placeholders, codePlaceholder{
			token: tok,
			value: scrubBareFDBURIs(span),
		})
		return tok
	})

	// 1. Rewrite or strip [[target]] / [[target|Alias]] wiki-links first.
	masked = wikiLinkRe.ReplaceAllStringFunc(masked, func(match string) string {
		sub := wikiLinkRe.FindStringSubmatch(match)
		if len(sub) < 2 {
			return ""
		}
		inner := strings.TrimSpace(sub[1])
		targetRaw := inner
		alias := ""
		if pipeIdx := strings.IndexByte(inner, '|'); pipeIdx >= 0 {
			targetRaw = strings.TrimSpace(inner[:pipeIdx])
			alias = strings.TrimSpace(inner[pipeIdx+1:])
		}
		doc, frag, ok := resolvePortalTarget(targetRaw, currentSpaceRelPath, lctx)
		if ok {
			label := sanitizePortalLabel(alias)
			if label == "" {
				label = doc.Title
			}
			if label == "" {
				label = trimMarkdownExt(path.Base(doc.PortalRelPath))
			}
			return "[" + escapeMDLinkText(label) + "](" + buildPortalDocHref(doc.PortalRelPath, frag) + ")"
		}
		// Out-of-scope / restricted / unpublished / unknown: strip to safe plain text.
		if safeAlias := sanitizePortalLabel(alias); safeAlias != "" {
			return safeAlias
		}
		return safeFallbackLabelFromTarget(targetRaw)
	})

	// 2. Rewrite or strip Markdown inline links [label](target) and images ![alt](target).
	//    Run a bounded fixed-point loop so nested constructs like `[![banner](img.png)](../secret/salary.md)`
	//    cannot smuggle out-of-scope outer link targets after inner image stripping.
	const maxMDLinkPasses = 6
	for pass := 0; pass < maxMDLinkPasses; pass++ {
		next := portalMDLinkRe.ReplaceAllStringFunc(masked, func(match string) string {
			sub := portalMDLinkRe.FindStringSubmatch(match)
			if len(sub) < 4 {
				return match
			}
			bang := sub[1]
			label := sub[2]
			rawDest := strings.TrimSpace(sub[3])
			href, titleSuffix := splitMarkdownLinkDest(rawDest)

			cleanLabel := sanitizePortalLabel(label)
			lowerHref := strings.ToLower(href)

			// Pure external links & in-page anchors are allowed as-is (label still scrubbed).
			if strings.HasPrefix(lowerHref, "https://") ||
				strings.HasPrefix(lowerHref, "http://") ||
				strings.HasPrefix(lowerHref, "mailto:") {
				return bang + "[" + cleanLabel + "](" + rawDest + ")"
			}
			if strings.HasPrefix(href, "#") {
				// Prevent spoofing #portal-doc/ pointing outside visible set.
				if strings.HasPrefix(lowerHref, portalDocLinkPrefix) {
					decoded, err := url.PathUnescape(href[len(portalDocLinkPrefix):])
					if err == nil {
						if doc, frag, ok := resolvePortalTarget(decoded, currentSpaceRelPath, lctx); ok {
							return "[" + cleanLabel + "](" + buildPortalDocHref(doc.PortalRelPath, frag) + ")"
						}
					}
					return cleanLabel
				}
				return bang + "[" + cleanLabel + "](" + href + titleSuffix + ")"
			}

			// fdb:// URI or relative/root path: resolve against visible portal docs.
			if bang == "" {
				if doc, frag, ok := resolvePortalTarget(href, currentSpaceRelPath, lctx); ok {
					if cleanLabel == "" {
						cleanLabel = doc.Title
					}
					return "[" + escapeMDLinkText(cleanLabel) + "](" + buildPortalDocHref(doc.PortalRelPath, frag) + ")"
				}
			}

			// Restricted / out-of-scope / private image / unknown internal link -> plain text only.
			return cleanLabel
		})
		if next == masked {
			break
		}
		masked = next
	}

	// 3. Rewrite or strip Markdown reference link definitions `[id]: fdb://...` or relative paths.
	if m := portalRefLinkDefRe.FindStringSubmatch(masked); len(m) == 4 {
		prefix, rawTarget, rest := m[1], strings.Trim(m[2], "<>"), m[3]
		lowerT := strings.ToLower(rawTarget)
		if !strings.HasPrefix(lowerT, "https://") &&
			!strings.HasPrefix(lowerT, "http://") &&
			!strings.HasPrefix(lowerT, "mailto:") &&
			!strings.HasPrefix(lowerT, "#") {
			if doc, frag, ok := resolvePortalTarget(rawTarget, currentSpaceRelPath, lctx); ok {
				masked = prefix + buildPortalDocHref(doc.PortalRelPath, frag) + rest
			} else {
				// Drop unauthorized reference definition completely so internal path/URI never leaks.
				masked = ""
			}
		}
	}

	// 4. Scrub any remaining bare fdb:// URIs in prose.
	masked = scrubBareFDBURIs(masked)

	// Restore inline code spans.
	for _, ph := range placeholders {
		masked = strings.Replace(masked, ph.token, ph.value, 1)
	}
	return masked
}

func resolvePortalTarget(rawTarget, currentSpaceRelPath string, lctx portalLinkContext) (portalVisibleDoc, string, bool) {
	target := strings.TrimSpace(rawTarget)
	if target == "" {
		return portalVisibleDoc{}, "", false
	}

	// Case A: explicit fdb:// URI
	if strings.HasPrefix(strings.ToLower(target), "fdb://") {
		parsed, err := extsdk.ParseURI(normalizeExtractedFDBURI(target))
		if err != nil {
			return portalVisibleDoc{}, "", false
		}
		// Must belong to the same space (zero cross-space link resolution).
		if lctx.SpaceSlug != "" && !strings.EqualFold(strings.TrimSpace(parsed.Space), lctx.SpaceSlug) {
			return portalVisibleDoc{}, "", false
		}
		frag := strings.TrimSpace(parsed.Anchor)
		rid := strings.TrimSpace(parsed.ResourceID)
		if rid == "" {
			return portalVisibleDoc{}, "", false
		}
		// Try by file UUID first.
		if doc, ok := lctx.ByFileID[strings.ToLower(rid)]; ok {
			return doc, frag, true
		}
		// Try by decoded rel_path (e.g. fdb://<slug>/vfs/file/guides/start.md).
		if unescaped, uErr := url.PathUnescape(rid); uErr == nil {
			rid = unescaped
		}
		rid = strings.TrimLeft(strings.ReplaceAll(rid, "\\", "/"), "/")
		if doc, ok := lookupVisibleDocPath(rid, lctx); ok {
			return doc, frag, true
		}
		return portalVisibleDoc{}, "", false
	}

	// Case B: relative or space-relative path (optionally with #fragment)
	pathPart, frag, _ := strings.Cut(target, "#")
	pathPart = strings.TrimSpace(pathPart)
	if pathPart == "" {
		return portalVisibleDoc{}, "", false
	}
	// Strip query string if any.
	if qIdx := strings.IndexByte(pathPart, '?'); qIdx >= 0 {
		pathPart = pathPart[:qIdx]
	}
	if unescaped, err := url.PathUnescape(pathPart); err == nil {
		pathPart = unescaped
	}
	pathPart = strings.ReplaceAll(strings.TrimSpace(pathPart), "\\", "/")
	if pathPart == "" || strings.ContainsRune(pathPart, 0) {
		return portalVisibleDoc{}, "", false
	}

	var candidates []string
	if strings.HasPrefix(pathPart, "/") {
		// Root-relative: try both portal-root-relative and space-root-relative.
		trimmed := strings.TrimLeft(pathPart, "/")
		if lctx.RootFolderPath != "" {
			if cleaned, ok := cleanSafeJoin(lctx.RootFolderPath, trimmed); ok {
				candidates = append(candidates, cleaned)
			}
		}
		if cleaned, ok := cleanSafePath(trimmed); ok {
			candidates = append(candidates, cleaned)
		}
	} else {
		// 1. Relative to current document's directory in space.
		curDir := path.Dir(currentSpaceRelPath)
		if curDir == "." {
			curDir = ""
		}
		if cleaned, ok := cleanSafeJoin(curDir, pathPart); ok {
			candidates = append(candidates, cleaned)
		}
		// 2. Relative to portal root (useful for wiki-links like [[guides/start]]).
		if lctx.RootFolderPath != "" {
			if cleaned, ok := cleanSafeJoin(lctx.RootFolderPath, pathPart); ok {
				candidates = append(candidates, cleaned)
			}
		}
		// 3. Space-root-relative fallback (still strictly gated by visible docs map!).
		if cleaned, ok := cleanSafePath(pathPart); ok {
			candidates = append(candidates, cleaned)
		}
	}

	for _, cand := range candidates {
		if doc, ok := lookupVisibleDocPath(cand, lctx); ok {
			return doc, strings.TrimSpace(frag), true
		}
	}
	return portalVisibleDoc{}, "", false
}

func lookupVisibleDocPath(spacePath string, lctx portalLinkContext) (portalVisibleDoc, bool) {
	norm := strings.TrimPrefix(path.Clean("/"+spacePath), "/")
	if norm == "" || norm == "." {
		return portalVisibleDoc{}, false
	}
	// Exact match
	if doc, ok := lctx.BySpacePath[norm]; ok {
		return doc, true
	}
	// Try appending .md / .markdown (common in Obsidian/wiki links like [[pricing]])
	if !strings.Contains(path.Base(norm), ".") {
		if doc, ok := lctx.BySpacePath[norm+".md"]; ok {
			return doc, true
		}
		if doc, ok := lctx.BySpacePath[norm+".markdown"]; ok {
			return doc, true
		}
		if doc, ok := lctx.BySpacePath[norm+"/README.md"]; ok {
			return doc, true
		}
	}
	// Case-insensitive match
	low := strings.ToLower(norm)
	if doc, ok := lctx.BySpacePathLow[low]; ok {
		return doc, true
	}
	if !strings.Contains(path.Base(low), ".") {
		if doc, ok := lctx.BySpacePathLow[low+".md"]; ok {
			return doc, true
		}
		if doc, ok := lctx.BySpacePathLow[low+".markdown"]; ok {
			return doc, true
		}
		if doc, ok := lctx.BySpacePathLow[low+"/readme.md"]; ok {
			return doc, true
		}
	}
	return portalVisibleDoc{}, false
}

func cleanSafePath(p string) (string, bool) {
	if strings.ContainsAny(p, "\x00\\") {
		return "", false
	}
	joined := path.Clean("/" + p)
	cleaned := strings.TrimPrefix(joined, "/")
	if cleaned == "" || cleaned == "." || strings.HasPrefix(cleaned, "..") {
		return "", false
	}
	return cleaned, true
}

func cleanSafeJoin(baseDir, rel string) (string, bool) {
	if strings.ContainsAny(rel, "\x00\\") {
		return "", false
	}
	// Reject escaping above space root (or invalid path).
	raw := rel
	if baseDir != "" {
		raw = baseDir + "/" + rel
	}
	// Check whether relative traversal tries to go above root.
	depth := 0
	for _, seg := range strings.Split(raw, "/") {
		switch seg {
		case "", ".":
			continue
		case "..":
			depth--
			if depth < 0 {
				return "", false
			}
		default:
			depth++
		}
	}
	return cleanSafePath(raw)
}

func buildPortalDocHref(portalRelPath, fragment string) string {
	segs := strings.Split(portalRelPath, "/")
	encoded := make([]string, 0, len(segs))
	for _, seg := range segs {
		if seg == "" {
			continue
		}
		encoded = append(encoded, url.PathEscape(seg))
	}
	href := portalDocLinkPrefix + strings.Join(encoded, "/")
	if fragment != "" {
		href += "#" + url.PathEscape(fragment)
	}
	return href
}

func splitMarkdownLinkDest(raw string) (href string, titleSuffix string) {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "<") {
		if end := strings.IndexByte(trimmed, '>'); end > 0 {
			return strings.TrimSpace(trimmed[1:end]), trimmed[end+1:]
		}
	}
	if idx := strings.IndexAny(trimmed, " \t"); idx >= 0 {
		return trimmed[:idx], trimmed[idx:]
	}
	return trimmed, ""
}

func scrubBareFDBURIs(s string) string {
	if !strings.Contains(strings.ToLower(s), "fdb://") {
		return s
	}
	return fdbURIRe.ReplaceAllString(s, "")
}

func sanitizePortalLabel(label string) string {
	cleaned := strings.TrimSpace(scrubBareFDBURIs(label))
	return cleaned
}

func safeFallbackLabelFromTarget(rawTarget string) string {
	t := strings.TrimSpace(rawTarget)
	if t == "" {
		return ""
	}
	// Never leak fdb://, space slug, file UUID, or ancestor directory paths.
	if strings.HasPrefix(strings.ToLower(t), "fdb://") {
		return ""
	}
	t, _, _ = strings.Cut(t, "#")
	t = strings.TrimSpace(strings.ReplaceAll(t, "\\", "/"))
	if t == "" {
		return ""
	}
	base := path.Base(t)
	if base == "." || base == "/" || base == ".." {
		return ""
	}
	trimmed := trimMarkdownExt(base)
	// Never leak raw file UUIDs via bare [[<uuid>]] wiki-links.
	if _, err := uuid.Parse(base); err == nil {
		return ""
	}
	if _, err := uuid.Parse(trimmed); err == nil {
		return ""
	}
	return trimmed
}

func trimMarkdownExt(name string) string {
	lower := strings.ToLower(name)
	if strings.HasSuffix(lower, ".markdown") {
		return name[:len(name)-len(".markdown")]
	}
	if strings.HasSuffix(lower, ".md") {
		return name[:len(name)-len(".md")]
	}
	return name
}

func escapeMDLinkText(s string) string {
	s = strings.ReplaceAll(s, "[", `\[`)
	s = strings.ReplaceAll(s, "]", `\]`)
	return s
}

// stripMarkdownForSnippet removes raw Markdown formatting tokens (headings, links, images,
// truncated links, emphasis markers, backticks, quote/list prefixes, and table pipes)
// so public portal search results display clean, human-readable plain-text snippets.
func stripMarkdownForSnippet(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	// Replace Markdown links and images [label](url) / ![alt](url) with visible label only.
	for pass := 0; pass < 4; pass++ {
		next := portalMDLinkRe.ReplaceAllString(s, "$2")
		if next == s {
			break
		}
		s = next
	}
	// Strip truncated links at excerpt tail like `[qa-orders.csv](` or `[doc](https://...`
	s = snippetTruncatedLinkRe.ReplaceAllString(s, "$1")
	// Strip fenced code delimiters and horizontal rules / table separator lines.
	s = snippetHRLineRe.ReplaceAllString(s, " ")
	s = snippetTableSepLineRe.ReplaceAllString(s, " ")
	// Strip line-level block prefixes (# headings, > blockquotes, - / 1. list markers).
	s = snippetHeadingPrefixRe.ReplaceAllString(s, "")
	s = snippetQuotePrefixRe.ReplaceAllString(s, "")
	s = snippetListPrefixRe.ReplaceAllString(s, "")
	// Replace table cell pipes with spaces and strip emphasis/code delimiters.
	s = strings.ReplaceAll(s, "|", " ")
	s = snippetInlineStyleRe.ReplaceAllString(s, "")
	s = strings.ReplaceAll(s, `\[`, "[")
	s = strings.ReplaceAll(s, `\]`, "]")
	// Collapse whitespace into single spaces.
	s = snippetMultiSpaceRe.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}
