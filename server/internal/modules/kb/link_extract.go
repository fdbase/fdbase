package kb

import (
	"net/url"
	"path"
	"regexp"
	"strings"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	wikiLinkRe   = regexp.MustCompile(`\[\[([^\[\]\r\n]+)\]\]`)
	fdbURIRe     = regexp.MustCompile(`(?i)\bfdb://[^\s<>"'` + "`" + `)\]]+`)
	inlineCodeRe = regexp.MustCompile("`[^`\r\n]*`")
	fenceOpenRe  = regexp.MustCompile(`^\s*(` + "`{3,}" + `|~{3,})`)
)

// IsMarkdownFile reports whether relPath or mimeType identifies a Markdown document.
func IsMarkdownFile(relPath, mimeType string) bool {
	lowerPath := strings.ToLower(strings.TrimSpace(relPath))
	if strings.HasSuffix(lowerPath, ".md") || strings.HasSuffix(lowerPath, ".markdown") {
		return true
	}
	lowerMime := strings.ToLower(strings.TrimSpace(mimeType))
	return strings.Contains(lowerMime, "markdown")
}

// ExtractMarkdownLinks extracts deduplicated canonical fdb:// URIs referenced in a Markdown
// document via either explicit `fdb://...` links or `[[...]]` wiki-links, ignoring fenced
// code blocks and inline code spans.
func ExtractMarkdownLinks(content, spaceSlug string) []string {
	out := make([]string, 0)
	if strings.TrimSpace(content) == "" {
		return out
	}

	seen := make(map[string]struct{})
	addURI := func(raw string) {
		uri := normalizeExtractedFDBURI(raw)
		if uri == "" {
			return
		}
		if _, err := extsdk.ParseURI(uri); err != nil {
			return
		}
		if _, dup := seen[uri]; dup {
			return
		}
		seen[uri] = struct{}{}
		out = append(out, uri)
	}

	cleaned := stripMarkdownCodeBlocksAndSpans(content)

	// 1. Extract [[...]] wiki-links first, then remove them so nested fdb:// URIs aren't double-processed.
	withoutWiki := wikiLinkRe.ReplaceAllStringFunc(cleaned, func(match string) string {
		sub := wikiLinkRe.FindStringSubmatch(match)
		if len(sub) < 2 {
			return " "
		}
		target := strings.TrimSpace(sub[1])
		// Strip optional display alias: [[target|Alias]]
		if pipeIdx := strings.IndexByte(target, '|'); pipeIdx >= 0 {
			target = strings.TrimSpace(target[:pipeIdx])
		}
		if target == "" || strings.HasPrefix(target, "#") {
			return " "
		}
		if strings.HasPrefix(strings.ToLower(target), "fdb://") {
			addURI(target)
			return " "
		}
		if resolved := buildWikiPathURI(spaceSlug, target); resolved != "" {
			addURI(resolved)
		}
		return " "
	})

	// 2. Extract direct fdb:// URIs from remaining prose / Markdown link targets.
	for _, raw := range fdbURIRe.FindAllString(withoutWiki, -1) {
		addURI(raw)
	}

	return out
}

func stripMarkdownCodeBlocksAndSpans(content string) string {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	var b strings.Builder
	b.Grow(len(content))

	inFence := false
	var fenceChar byte
	fenceLen := 0

	for i, line := range lines {
		if i > 0 {
			b.WriteByte('\n')
		}
		if !inFence {
			if m := fenceOpenRe.FindStringSubmatch(line); len(m) == 2 {
				inFence = true
				fenceChar = m[1][0]
				fenceLen = len(m[1])
				continue
			}
			b.WriteString(inlineCodeRe.ReplaceAllString(line, " "))
			continue
		}

		trimmed := strings.TrimSpace(line)
		if len(trimmed) >= fenceLen && isUniformChar(trimmed, fenceChar) {
			inFence = false
			fenceChar = 0
			fenceLen = 0
		}
	}

	return b.String()
}

func isUniformChar(s string, ch byte) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] != ch {
			return false
		}
	}
	return true
}

func normalizeExtractedFDBURI(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimRight(trimmed, ".,;:!?")
	if len(trimmed) < len("fdb://") {
		return ""
	}
	if !strings.EqualFold(trimmed[:6], "fdb://") {
		return ""
	}
	return "fdb://" + trimmed[6:]
}

func buildWikiPathURI(spaceSlug, rawTarget string) string {
	slug := strings.TrimSpace(spaceSlug)
	if slug == "" || validateSpaceSlug(slug) != nil {
		return ""
	}
	targetPath, frag, hasFrag := strings.Cut(strings.TrimSpace(rawTarget), "#")
	targetPath = strings.TrimSpace(targetPath)
	if targetPath == "" {
		return ""
	}
	// Reject traversal or control characters before cleaning.
	if strings.ContainsAny(targetPath, "\x00\\") {
		return ""
	}
	rawSegs := strings.Split(targetPath, "/")
	for _, seg := range rawSegs {
		if seg == ".." {
			return ""
		}
	}
	cleaned := path.Clean("/" + targetPath)
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "" || cleaned == "." || strings.HasPrefix(cleaned, "..") {
		return ""
	}
	segs := strings.Split(cleaned, "/")
	encodedSegs := make([]string, 0, len(segs))
	for _, seg := range segs {
		if seg == "" || seg == "." || seg == ".." {
			return ""
		}
		encodedSegs = append(encodedSegs, url.PathEscape(seg))
	}
	uri := "fdb://" + slug + "/vfs/file/" + strings.Join(encodedSegs, "/")
	if hasFrag && strings.TrimSpace(frag) != "" {
		uri += "#" + strings.TrimSpace(frag)
	}
	return uri
}
