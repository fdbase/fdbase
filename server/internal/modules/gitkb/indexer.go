package gitkb

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"strconv"
	"strings"
	"github.com/jackc/pgx/v5"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/textutil"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	reGoFunc      = regexp.MustCompile(`^func\s+(?:\(([^)]*)\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[|\()`)
	reGoType      = regexp.MustCompile(`^type\s+([A-Za-z_][A-Za-z0-9_]*)\b`)
	reTSFunc      = regexp.MustCompile(`^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\b`)
	reTSClass     = regexp.MustCompile(`^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b`)
	reTSExportVar = regexp.MustCompile(`^export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b`)
	rePyClass     = regexp.MustCompile(`^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\b`)
	rePyDef       = regexp.MustCompile(`^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\b`)
	reRustItem    = regexp.MustCompile(`^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|impl|mod)\s+([A-Za-z_][A-Za-z0-9_:<>, ]*)`)
	reJavaClass   = regexp.MustCompile(`^(?:public|protected|private)?\s*(?:static\s+)?(?:final\s+|abstract\s+)?(class|interface|enum|record)\s+([A-Za-z_][A-Za-z0-9_]*)\b`)
	reSQLCreate   = regexp.MustCompile(`(?i)^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW|FUNCTION|PROCEDURE|INDEX|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)`)
	reMDHeading   = regexp.MustCompile(`^(#{1,6})\s+(.+?)\s*#*$`)
)

// DetectLanguage maps a file path extension to a canonical git_lang identifier.
func DetectLanguage(filePath string) string {
	base := strings.ToLower(path.Base(filePath))
	if base == "dockerfile" || strings.HasPrefix(base, "dockerfile.") {
		return "dockerfile"
	}
	if base == "makefile" {
		return "makefile"
	}
	switch strings.ToLower(path.Ext(base)) {
	case ".go":
		return "go"
	case ".ts", ".tsx", ".mts", ".cts":
		return "typescript"
	case ".js", ".jsx", ".mjs", ".cjs":
		return "javascript"
	case ".py", ".pyi":
		return "python"
	case ".rs":
		return "rust"
	case ".java":
		return "java"
	case ".sql":
		return "sql"
	case ".md", ".mdx", ".markdown":
		return "markdown"
	case ".json":
		return "json"
	case ".yaml", ".yml":
		return "yaml"
	case ".toml":
		return "toml"
	case ".sh", ".bash", ".zsh":
		return "shell"
	case ".c", ".h":
		return "c"
	case ".cc", ".cpp", ".cxx", ".hpp":
		return "cpp"
	case ".css", ".scss":
		return "css"
	case ".html", ".htm":
		return "html"
	case ".txt", ".rst":
		return "text"
	default:
		return "text"
	}
}

// IsDocFile reports whether filePath is classified as documentation (for index_policy.docs vs code).
func IsDocFile(filePath string) bool {
	lang := DetectLanguage(filePath)
	return lang == "markdown" || lang == "text"
}

// EstimateTokens computes a fast, dependency-free conservative token estimate for chunking.
func EstimateTokens(text string) int {
	return textutil.EstimateTokens(text)
}

// BuildCodeSourceURI constructs and validates the canonical polymorphic fdb:// URI for a code file:
//
//	fdb://<space>/ext:git-kb/code/<repo_id>@<ref>:<path>
func BuildCodeSourceURI(spaceSlug, repoID, ref, relPath string) (string, error) {
	cleanPath, err := sanitizeRepoPath(relPath)
	if err != nil {
		return "", err
	}
	safePath := sanitizePathForURI(cleanPath)
	raw := fmt.Sprintf("fdb://%s/%s/%s/%s@%s:%s", spaceSlug, SourceProvider, SourceKindCode, repoID, ref, safePath)
	parsed, err := extsdk.ParseURI(raw)
	if err != nil {
		return "", fmt.Errorf("gitkb: invalid code source_uri %q: %w", raw, err)
	}
	return parsed.Format(), nil
}

// BuildIssueSourceURI constructs and validates the canonical polymorphic fdb:// URI for a Git issue:
//
//	fdb://<space>/ext:git-kb/issue/<repo_id>#<number>
func BuildIssueSourceURI(spaceSlug, repoID string, number int) (string, error) {
	if number <= 0 {
		return "", fmt.Errorf("%w: issue number must be positive", ErrInvalidInput)
	}
	raw := fmt.Sprintf("fdb://%s/%s/%s/%s#%d", spaceSlug, SourceProvider, SourceKindIssue, repoID, number)
	parsed, err := extsdk.ParseURI(raw)
	if err != nil {
		return "", fmt.Errorf("gitkb: invalid issue source_uri %q: %w", raw, err)
	}
	return parsed.Format(), nil
}

func sanitizePathForURI(relPath string) string {
	var sb strings.Builder
	sb.Grow(len(relPath))
	for i := 0; i < len(relPath); i++ {
		c := relPath[i]
		if c <= 0x20 || c == 0x7f {
			sb.WriteByte('_')
			continue
		}
		switch c {
		case '\\', '<', '>', '"', '\'', ';', '`', '?', '#':
			sb.WriteByte('_')
		default:
			sb.WriteByte(c)
		}
	}
	return sb.String()
}

// MatchPathFilters evaluates whether relPath passes the repository's include/exclude glob patterns.
func MatchPathFilters(relPath string, filters PathFilters) bool {
	norm := strings.TrimPrefix(path.Clean(strings.ReplaceAll(relPath, "\\", "/")), "./")
	f := filters.Normalize()

	included := false
	for _, pat := range f.Include {
		if matchGlob(pat, norm) {
			included = true
			break
		}
	}
	if !included {
		return false
	}
	for _, pat := range f.Exclude {
		if matchGlob(pat, norm) {
			return false
		}
	}
	return true
}

// matchGlob supports '*', '?', and '**' recursive path segments.
func matchGlob(pattern, target string) bool {
	pattern = strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(pattern), "\\", "/"), "./")
	if pattern == "" || pattern == "**" || pattern == "**/*" {
		return true
	}
	patSegs := strings.Split(pattern, "/")
	tgtSegs := strings.Split(target, "/")
	return matchGlobSegments(patSegs, tgtSegs)
}

func matchGlobSegments(patSegs, tgtSegs []string) bool {
	if len(patSegs) == 0 {
		return len(tgtSegs) == 0
	}
	if patSegs[0] == "**" {
		// '**' matches zero or more path segments.
		if matchGlobSegments(patSegs[1:], tgtSegs) {
			return true
		}
		if len(tgtSegs) > 0 {
			return matchGlobSegments(patSegs, tgtSegs[1:])
		}
		return false
	}
	if len(tgtSegs) == 0 {
		return false
	}
	if ok, _ := path.Match(patSegs[0], tgtSegs[0]); !ok {
		return false
	}
	return matchGlobSegments(patSegs[1:], tgtSegs[1:])
}

type rawSection struct {
	symbolPath  string
	headingPath string
	startLine   int // 1-based inclusive
	endLine     int // 1-based inclusive
	lines       []string
}

// ChunkCode splits source code or Markdown into language-symbol-aware chunks preserving exact
// 1-based line_start, line_end, symbol_path, and git_lang. Any symbol or file exceeding 1,200 tokens
// falls back to line-aligned chunking with 15% token overlap.
func ChunkCode(filePath string, content string) []CodeChunk {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	if strings.TrimSpace(normalized) == "" {
		return []CodeChunk{}
	}

	lang := DetectLanguage(filePath)
	lines := strings.Split(normalized, "\n")
	// Trim single trailing empty element produced by trailing newline.
	if len(lines) > 1 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}

	var sections []rawSection
	switch lang {
	case "markdown":
		sections = splitMarkdownSections(filePath, lines)
	case "go", "typescript", "javascript", "python", "rust", "java", "sql":
		sections = splitCodeSymbolSections(filePath, lang, lines)
	default:
		sections = []rawSection{
			{
				symbolPath:  path.Base(filePath),
				headingPath: filePath,
				startLine:   1,
				endLine:     len(lines),
				lines:       lines,
			},
		}
	}

	out := make([]CodeChunk, 0, len(sections))
	for _, sec := range sections {
		subChunks := splitSectionWithOverlap(sec, lang, MaxCodeChunkTokens, CodeChunkOverlapRatio)
		for _, ch := range subChunks {
			if strings.TrimSpace(ch.Content) == "" {
				continue
			}
			ch.ChunkIndex = len(out)
			out = append(out, ch)
		}
	}
	return out
}

func splitMarkdownSections(filePath string, lines []string) []rawSection {
	type headingEntry struct {
		level int
		title string
	}

	var stack []headingEntry
	var sections []rawSection
	inFence := false

	curStart := 1
	curSymbol := path.Base(filePath)
	curHeading := filePath
	var curLines []string

	flush := func(endLine int) {
		if len(curLines) == 0 || strings.TrimSpace(strings.Join(curLines, "\n")) == "" {
			curLines = nil
			return
		}
		copied := make([]string, len(curLines))
		copy(copied, curLines)
		sections = append(sections, rawSection{
			symbolPath:  curSymbol,
			headingPath: curHeading,
			startLine:   curStart,
			endLine:     endLine,
			lines:       copied,
		})
		curLines = nil
	}

	for idx, line := range lines {
		lineNo := idx + 1
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
		}

		if !inFence {
			if m := reMDHeading.FindStringSubmatch(line); m != nil {
				flush(lineNo - 1)
				level := len(m[1])
				title := strings.TrimSpace(m[2])
				for len(stack) > 0 && stack[len(stack)-1].level >= level {
					stack = stack[:len(stack)-1]
				}
				stack = append(stack, headingEntry{level: level, title: title})

				crumbs := make([]string, len(stack))
				for i, h := range stack {
					crumbs[i] = h.title
				}
				breadcrumb := strings.Join(crumbs, " > ")
				curStart = lineNo
				curSymbol = breadcrumb
				curHeading = filePath + " :: " + breadcrumb
				curLines = append(curLines, line)
				continue
			}
		}

		if len(curLines) == 0 {
			curStart = lineNo
		}
		curLines = append(curLines, line)
	}
	flush(len(lines))

	if len(sections) == 0 {
		return []rawSection{{
			symbolPath:  path.Base(filePath),
			headingPath: filePath,
			startLine:   1,
			endLine:     len(lines),
			lines:       lines,
		}}
	}
	return sections
}

type symbolMarker struct {
	startIdx   int // 0-based line index including leading doc comments
	symbolPath string
}

func splitCodeSymbolSections(filePath, lang string, lines []string) []rawSection {
	var markers []symbolMarker
	pyClass := ""
	pyClassIndent := -1

	for i, line := range lines {
		sym := detectSymbol(lang, line, &pyClass, &pyClassIndent)
		if sym == "" {
			continue
		}
		// Walk backward to attach contiguous doc comments directly above the symbol.
		docStart := i
		for docStart > 0 {
			prev := strings.TrimSpace(lines[docStart-1])
			if isDocCommentLine(lang, prev) {
				docStart--
				continue
			}
			break
		}
		// Prevent overlapping with the previous marker.
		if len(markers) > 0 && docStart <= markers[len(markers)-1].startIdx {
			docStart = i
		}
		markers = append(markers, symbolMarker{
			startIdx:   docStart,
			symbolPath: sym,
		})
	}

	if len(markers) == 0 {
		return []rawSection{{
			symbolPath:  path.Base(filePath),
			headingPath: filePath,
			startLine:   1,
			endLine:     len(lines),
			lines:       lines,
		}}
	}

	sections := make([]rawSection, 0, len(markers)+1)

	// Keep file header (package/imports/module-level prologue) if non-empty.
	if markers[0].startIdx > 0 {
		headerLines := lines[:markers[0].startIdx]
		if strings.TrimSpace(strings.Join(headerLines, "\n")) != "" {
			sections = append(sections, rawSection{
				symbolPath:  path.Base(filePath) + ":header",
				headingPath: filePath,
				startLine:   1,
				endLine:     markers[0].startIdx,
				lines:       headerLines,
			})
		}
	}

	for mIdx, mk := range markers {
		endIdx := len(lines)
		if mIdx+1 < len(markers) {
			endIdx = markers[mIdx+1].startIdx
		}
		if endIdx <= mk.startIdx {
			continue
		}
		secLines := lines[mk.startIdx:endIdx]
		// Trim trailing blank lines from section so line_end accurately points to the last content line.
		trimmedEnd := len(secLines)
		for trimmedEnd > 1 && strings.TrimSpace(secLines[trimmedEnd-1]) == "" {
			trimmedEnd--
		}
		secLines = secLines[:trimmedEnd]
		if strings.TrimSpace(strings.Join(secLines, "\n")) == "" {
			continue
		}
		sections = append(sections, rawSection{
			symbolPath:  mk.symbolPath,
			headingPath: filePath + " :: " + mk.symbolPath,
			startLine:   mk.startIdx + 1,
			endLine:     mk.startIdx + len(secLines),
			lines:       secLines,
		})
	}

	return sections
}

func detectSymbol(lang, line string, pyClass *string, pyClassIndent *int) string {
	switch lang {
	case "go":
		if m := reGoFunc.FindStringSubmatch(line); m != nil {
			recv := cleanGoReceiver(m[1])
			if recv != "" {
				return recv + "." + m[2]
			}
			return m[2]
		}
		if m := reGoType.FindStringSubmatch(line); m != nil {
			return "type " + m[1]
		}
	case "typescript", "javascript":
		if m := reTSFunc.FindStringSubmatch(line); m != nil {
			return m[1]
		}
		if m := reTSClass.FindStringSubmatch(line); m != nil {
			return m[1]
		}
		if m := reTSExportVar.FindStringSubmatch(line); m != nil {
			return m[1]
		}
	case "python":
		if m := rePyClass.FindStringSubmatch(line); m != nil {
			*pyClassIndent = len(m[1])
			*pyClass = m[2]
			return "class " + m[2]
		}
		if m := rePyDef.FindStringSubmatch(line); m != nil {
			indent := len(m[1])
			if *pyClass != "" && indent > *pyClassIndent {
				return *pyClass + "." + m[2]
			}
			if indent == 0 {
				*pyClass = ""
				*pyClassIndent = -1
			}
			return m[2]
		}
		// Reset class scope when a non-empty, non-comment top-level line appears.
		trimmed := strings.TrimSpace(line)
		if trimmed != "" && !strings.HasPrefix(trimmed, "#") && !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
			*pyClass = ""
			*pyClassIndent = -1
		}
	case "rust":
		if m := reRustItem.FindStringSubmatch(line); m != nil {
			name := strings.Fields(strings.TrimSpace(m[2]))
			if len(name) > 0 {
				return m[1] + " " + strings.TrimRight(name[0], "{(")
			}
		}
	case "java":
		if m := reJavaClass.FindStringSubmatch(line); m != nil {
			return m[1] + " " + m[2]
		}
	case "sql":
		if m := reSQLCreate.FindStringSubmatch(line); m != nil {
			return strings.Trim(m[1], `"`)
		}
	}
	return ""
}

func cleanGoReceiver(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	fields := strings.Fields(raw)
	typ := fields[len(fields)-1]
	typ = strings.TrimPrefix(typ, "*")
	if idx := strings.IndexByte(typ, '['); idx > 0 {
		typ = typ[:idx]
	}
	return typ
}

func isDocCommentLine(lang, trimmed string) bool {
	if trimmed == "" {
		return false
	}
	switch lang {
	case "python":
		return strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "@")
	case "sql":
		return strings.HasPrefix(trimmed, "--")
	default:
		return strings.HasPrefix(trimmed, "//") ||
			strings.HasPrefix(trimmed, "/*") ||
			strings.HasPrefix(trimmed, "*") ||
			strings.HasPrefix(trimmed, "*/") ||
			strings.HasPrefix(trimmed, "#[") ||
			strings.HasPrefix(trimmed, "@")
	}
}

func splitSectionWithOverlap(sec rawSection, lang string, maxTokens int, overlapRatio float64) []CodeChunk {
	if maxTokens <= 0 {
		maxTokens = MaxCodeChunkTokens
	}
	fullText := strings.Join(sec.lines, "\n")
	fullTokens := EstimateTokens(fullText)
	if fullTokens <= maxTokens {
		return []CodeChunk{
			{
				HeadingPath: sec.headingPath,
				SymbolPath:  sec.symbolPath,
				Lang:        lang,
				LineStart:   sec.startLine,
				LineEnd:     sec.endLine,
				Content:     fullText,
				TokenCount:  fullTokens,
			},
		}
	}

	overlapTokens := int(float64(maxTokens) * overlapRatio)
	if overlapTokens < 1 {
		overlapTokens = 1
	}

	lineTokens := make([]int, len(sec.lines))
	for i, l := range sec.lines {
		t := EstimateTokens(l)
		if t < 1 {
			t = 1
		}
		lineTokens[i] = t
	}

	var out []CodeChunk
	start := 0
	for start < len(sec.lines) {
		end := start
		acc := 0
		for end < len(sec.lines) {
			if end > start && acc+lineTokens[end] > maxTokens {
				break
			}
			acc += lineTokens[end]
			end++
		}
		if end == start {
			end = start + 1
		}

		chunkText := strings.Join(sec.lines[start:end], "\n")
		out = append(out, CodeChunk{
			HeadingPath: sec.headingPath,
			SymbolPath:  sec.symbolPath,
			Lang:        lang,
			LineStart:   sec.startLine + start,
			LineEnd:     sec.startLine + end - 1,
			Content:     chunkText,
			TokenCount:  EstimateTokens(chunkText),
		})

		if end >= len(sec.lines) {
			break
		}

		// Step backward from `end` until we accumulate ~15% overlap tokens.
		overlapStart := end
		ovAcc := 0
		for overlapStart > start+1 && ovAcc < overlapTokens {
			overlapStart--
			ovAcc += lineTokens[overlapStart]
		}
		if overlapStart <= start {
			overlapStart = end
		}
		start = overlapStart
	}

	return out
}

// ChunkIssue builds search chunks for a mirrored Git issue.
func ChunkIssue(repoSlug string, issue IssueInput) []CodeChunk {
	var sb strings.Builder
	fmt.Fprintf(&sb, "# #%d %s\n", issue.Number, strings.TrimSpace(issue.Title))
	if issue.State != "" {
		fmt.Fprintf(&sb, "State: %s\n", issue.State)
	}
	if len(issue.Labels) > 0 {
		fmt.Fprintf(&sb, "Labels: %s\n", strings.Join(issue.Labels, ", "))
	}
	if issue.AssigneeExternal != "" {
		fmt.Fprintf(&sb, "Assignee: %s\n", issue.AssigneeExternal)
	}
	if strings.TrimSpace(issue.BodyMD) != "" {
		sb.WriteString("\n")
		sb.WriteString(strings.TrimSpace(issue.BodyMD))
	}
	full := sb.String()
	lines := strings.Split(strings.ReplaceAll(full, "\r\n", "\n"), "\n")
	heading := fmt.Sprintf("%s#%d %s", repoSlug, issue.Number, strings.TrimSpace(issue.Title))
	sec := rawSection{
		symbolPath:  fmt.Sprintf("%s#%d", repoSlug, issue.Number),
		headingPath: heading,
		startLine:   1,
		endLine:     len(lines),
		lines:       lines,
	}
	chunks := splitSectionWithOverlap(sec, "markdown", MaxCodeChunkTokens, CodeChunkOverlapRatio)
	for i := range chunks {
		chunks[i].ChunkIndex = i
	}
	return chunks
}

const copyChunkBatchFlushSize = 2000

type stagedChunkRow struct {
	spaceID        string
	sourceProvider string
	sourceKind     string
	sourceURI      string
	sourceRev      string
	chunkIndex     int
	headingPath    string
	content        string
	anchorJSON     []byte
	simpleTerms    string
	englishTerms   string
}

func buildCodeChunkRows(
	spaceID string,
	repo Repository,
	ref string,
	commitSHA string,
	relPath string,
	sourceURI string,
	chunks []CodeChunk,
) ([]stagedChunkRow, error) {
	if len(chunks) == 0 {
		return nil, nil
	}
	shortSHA := commitSHA
	if len(shortSHA) > 12 {
		shortSHA = shortSHA[:12]
	}

	rows := make([]stagedChunkRow, 0, len(chunks))
	for _, ch := range chunks {
		citation := fmt.Sprintf("%s@%s:%s#L%d-L%d @ %s",
			repo.Slug, ref, relPath, ch.LineStart, ch.LineEnd, shortSHA)
		anchor := map[string]any{
			"repo_id":     repo.ID,
			"repo_slug":   repo.Slug,
			"ref":         ref,
			"path":        relPath,
			"commit":      commitSHA,
			"git_lang":    ch.Lang,
			"lang":        ch.Lang,
			"symbol_path": ch.SymbolPath,
			"line_start":  ch.LineStart,
			"line_end":    ch.LineEnd,
			"citation":    citation,
		}
		anchorJSON, err := json.Marshal(anchor)
		if err != nil {
			return nil, fmt.Errorf("gitkb: marshal code anchor_meta: %w", err)
		}

		// Feed heading_path, symbol_path, file path, and code content into db.SplitSearchQuery
		// so camelCase/snake_case subwords, exact identifiers, English stems, and CJK 2-grams
		// are all indexed cleanly into document_chunks.search_tokens.
		tokenSource := strings.TrimSpace(strings.Join([]string{
			ch.HeadingPath,
			ch.SymbolPath,
			relPath,
			ch.Content,
		}, " "))
		parts := db.SplitSearchQuery(tokenSource)

		rows = append(rows, stagedChunkRow{
			spaceID:        spaceID,
			sourceProvider: SourceProvider,
			sourceKind:     SourceKindCode,
			sourceURI:      sourceURI,
			sourceRev:      commitSHA,
			chunkIndex:     ch.ChunkIndex,
			headingPath:    ch.HeadingPath,
			content:        ch.Content,
			anchorJSON:     anchorJSON,
			simpleTerms:    parts.SimpleTerms,
			englishTerms:   parts.EnglishTerms,
		})
	}
	return rows, nil
}

func buildIssueChunkRows(
	spaceID string,
	repo Repository,
	issue Issue,
	sourceURI string,
	chunks []CodeChunk,
) ([]stagedChunkRow, error) {
	if len(chunks) == 0 {
		return nil, nil
	}
	sourceRev := strconv.FormatInt(issue.UpdatedAt.UTC().UnixNano(), 10)
	labels := issue.Labels
	if labels == nil {
		labels = []string{}
	}

	rows := make([]stagedChunkRow, 0, len(chunks))
	for _, ch := range chunks {
		anchor := map[string]any{
			"repo_id":      repo.ID,
			"repo_slug":    repo.Slug,
			"issue_id":     issue.ID,
			"issue_number": issue.Number,
			"state":        issue.State,
			"labels":       labels,
			"url":          issue.URL,
			"citation":     fmt.Sprintf("%s#%d", repo.Slug, issue.Number),
		}
		anchorJSON, err := json.Marshal(anchor)
		if err != nil {
			return nil, fmt.Errorf("gitkb: marshal issue anchor_meta: %w", err)
		}

		tokenSource := strings.TrimSpace(strings.Join([]string{
			ch.HeadingPath,
			issue.Title,
			strings.Join(labels, " "),
			ch.Content,
		}, " "))
		parts := db.SplitSearchQuery(tokenSource)

		rows = append(rows, stagedChunkRow{
			spaceID:        spaceID,
			sourceProvider: SourceProvider,
			sourceKind:     SourceKindIssue,
			sourceURI:      sourceURI,
			sourceRev:      sourceRev,
			chunkIndex:     ch.ChunkIndex,
			headingPath:    ch.HeadingPath,
			content:        ch.Content,
			anchorJSON:     anchorJSON,
			simpleTerms:    parts.SimpleTerms,
			englishTerms:   parts.EnglishTerms,
		})
	}
	return rows, nil
}

var chunkStageColumns = []string{
	"space_id",
	"source_provider",
	"source_kind",
	"source_uri",
	"source_rev",
	"chunk_index",
	"heading_path",
	"content",
	"anchor_meta",
	"simple_terms",
	"english_terms",
}

// copyStagedChunksTx bulk-loads document_chunks inside tx using pgx.CopyFrom into a
// transaction-scoped temp staging table followed by a single set-based INSERT ... SELECT
// that builds PG17 dual-track FTS tsvectors (`simple` || `english`) identically to per-row SQL.
func copyStagedChunksTx(ctx context.Context, tx pgx.Tx, rows []stagedChunkRow) (int, error) {
	if len(rows) == 0 {
		return 0, nil
	}
	if _, err := tx.Exec(ctx, `
		CREATE TEMP TABLE IF NOT EXISTS _gitkb_chunk_stage (
			space_id        UUID NOT NULL,
			source_provider TEXT NOT NULL,
			source_kind     TEXT NOT NULL,
			source_uri      TEXT NOT NULL,
			source_rev      TEXT NOT NULL,
			chunk_index     INT NOT NULL,
			heading_path    TEXT NOT NULL,
			content         TEXT NOT NULL,
			anchor_meta     JSONB NOT NULL,
			simple_terms    TEXT NOT NULL,
			english_terms   TEXT NOT NULL
		) ON COMMIT DROP
	`); err != nil {
		return 0, fmt.Errorf("gitkb: create temp chunk stage: %w", err)
	}
	if _, err := tx.Exec(ctx, `TRUNCATE _gitkb_chunk_stage`); err != nil {
		return 0, fmt.Errorf("gitkb: truncate temp chunk stage: %w", err)
	}

	copyRows := make([][]any, len(rows))
	for i, r := range rows {
		copyRows[i] = []any{
			r.spaceID,
			r.sourceProvider,
			r.sourceKind,
			r.sourceURI,
			r.sourceRev,
			r.chunkIndex,
			r.headingPath,
			r.content,
			r.anchorJSON,
			r.simpleTerms,
			r.englishTerms,
		}
	}

	copied, err := tx.CopyFrom(
		ctx,
		pgx.Identifier{"_gitkb_chunk_stage"},
		chunkStageColumns,
		pgx.CopyFromRows(copyRows),
	)
	if err != nil {
		return 0, fmt.Errorf("gitkb: copy chunks into stage: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO document_chunks (
			space_id, source_provider, source_kind, source_uri, source_rev,
			chunk_index, heading_path, content, anchor_meta, search_tokens
		)
		SELECT
			space_id, source_provider, source_kind, source_uri, source_rev,
			chunk_index, heading_path, content, anchor_meta,
			to_tsvector('simple', simple_terms) || to_tsvector('english', english_terms)
		FROM _gitkb_chunk_stage
		ON CONFLICT (space_id, source_provider, source_uri, chunk_index)
		DO UPDATE SET
			source_kind = EXCLUDED.source_kind,
			source_rev = EXCLUDED.source_rev,
			heading_path = EXCLUDED.heading_path,
			content = EXCLUDED.content,
			anchor_meta = EXCLUDED.anchor_meta,
			search_tokens = EXCLUDED.search_tokens,
			created_at = now()
	`); err != nil {
		return 0, fmt.Errorf("gitkb: flush staged chunks into document_chunks: %w", err)
	}

	return int(copied), nil
}

// replaceFileChunksTx atomically replaces all polymorphic document_chunks rows for a single
// code file URI using pgx.CopyFrom batching with dual-track FTS (`simple` || `english`).
func replaceFileChunksTx(
	ctx context.Context,
	tx pgx.Tx,
	spaceID string,
	repo Repository,
	ref string,
	commitSHA string,
	relPath string,
	sourceURI string,
	chunks []CodeChunk,
) (int, error) {
	if _, err := tx.Exec(ctx, `
		DELETE FROM document_chunks
		WHERE space_id = $1::uuid
		  AND source_provider = $2
		  AND source_uri = $3
	`, spaceID, SourceProvider, sourceURI); err != nil {
		return 0, fmt.Errorf("gitkb: delete prior chunks for %s: %w", sourceURI, err)
	}
	rows, err := buildCodeChunkRows(spaceID, repo, ref, commitSHA, relPath, sourceURI, chunks)
	if err != nil {
		return 0, err
	}
	return copyStagedChunksTx(ctx, tx, rows)
}

// replaceIssueChunksTx atomically replaces all polymorphic document_chunks rows for one Git issue.
func replaceIssueChunksTx(
	ctx context.Context,
	tx pgx.Tx,
	spaceID string,
	repo Repository,
	issue Issue,
	sourceURI string,
	chunks []CodeChunk,
) (int, error) {
	if _, err := tx.Exec(ctx, `
		DELETE FROM document_chunks
		WHERE space_id = $1::uuid
		  AND source_provider = $2
		  AND source_uri = $3
	`, spaceID, SourceProvider, sourceURI); err != nil {
		return 0, fmt.Errorf("gitkb: delete prior issue chunks for %s: %w", sourceURI, err)
	}
	rows, err := buildIssueChunkRows(spaceID, repo, issue, sourceURI, chunks)
	if err != nil {
		return 0, err
	}
	return copyStagedChunksTx(ctx, tx, rows)
}
