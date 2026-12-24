package refinery

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	// CanonicalIRVersion is the schema version stored in .ir.json cache files.
	CanonicalIRVersion = "v1"

	// Canonical IR block types.
	BlockTypeHeading    = "heading"
	BlockTypeParagraph  = "paragraph"
	BlockTypeTable      = "table"
	BlockTypeCode       = "code"
	BlockTypeFigure     = "figure"
	BlockTypeFormula    = "formula"
	BlockTypeTranscript = "transcript"
	BlockTypeSheetRows  = "sheet_rows"
)

// CanonicalIR is the unified intermediate representation produced by all refinery tiers
// (Tier 0 built-in, Tier 1 sidecar, Tier 2 VLM) and cached to
// <dataDir>/refinery/.cache/<sha256>.<profile_hash>.ir.json.
type CanonicalIR struct {
	Version string    `json:"version"`
	DocMeta IRDocMeta `json:"doc_meta"`
	Pages   []IRPage  `json:"pages"`
	Blocks  []IRBlock `json:"blocks"`
}

// IRDocMeta holds extraction provenance and quality signals for a refined document.
type IRDocMeta struct {
	RelPath      string   `json:"rel_path"`
	MimeType     string   `json:"mime_type"`
	SHA256       string   `json:"sha256"`
	Tier         string   `json:"tier"`
	Engine       string   `json:"engine"`
	ProfileHash  string   `json:"profile_hash"`
	PageCount    int      `json:"page_count"`
	OCRApplied   bool     `json:"ocr_applied"`
	NeedsOCR     bool     `json:"needs_ocr"`
	QualityFlags []string `json:"quality_flags,omitempty"`
	Warnings     []string `json:"warnings,omitempty"`
	DurationMS   int64    `json:"duration_ms"`
}

// IRPage describes one logical page or slide inside a refined document.
type IRPage struct {
	PageNo    int     `json:"page_no"`
	Width     float64 `json:"width,omitempty"`
	Height    float64 `json:"height,omitempty"`
	CharCount int     `json:"char_count"`
	NeedsOCR  bool    `json:"needs_ocr,omitempty"`
}

// IRBlock is a structured content unit with inherited provenance anchor metadata.
type IRBlock struct {
	ID          string         `json:"id"`
	Type        string         `json:"type"`
	HeadingPath string         `json:"heading_path,omitempty"`
	Markdown    string         `json:"markdown"`
	Anchor      AnchorMeta     `json:"anchor,omitempty"`
	Extra       map[string]any `json:"extra,omitempty"`
}

func formatBlockID(seq int) string {
	if seq >= 0 && seq < 10000 {
		var buf [5]byte
		buf[0] = 'b'
		buf[1] = byte('0' + (seq/1000)%10)
		buf[2] = byte('0' + (seq/100)%10)
		buf[3] = byte('0' + (seq/10)%10)
		buf[4] = byte('0' + seq%10)
		return string(buf[:])
	}
	return "b" + strconv.Itoa(seq)
}

// ComputeProfileHash produces a deterministic 16-hex-char cache key isolating refinement profiles
// (tier, engine, ocr) so lower-tier cache entries never shadow higher-tier re-refinements.
func ComputeProfileHash(tier, engine string, ocr bool) string {
	t := strings.ToLower(strings.TrimSpace(tier))
	if t == "" {
		t = "auto"
	}
	e := strings.ToLower(strings.TrimSpace(engine))
	if e == "" {
		e = "default"
	}
	var buf [128]byte
	b := buf[:0]
	b = append(b, "ir-v1|tier="...)
	b = append(b, t...)
	b = append(b, "|engine="...)
	b = append(b, e...)
	b = append(b, "|ocr="...)
	if ocr {
		b = append(b, "true"...)
	} else {
		b = append(b, "false"...)
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

// RenderMarkdown renders a CanonicalIR into clean, human-readable Markdown with anchor comments.
func (ir *CanonicalIR) RenderMarkdown() string {
	if ir == nil || len(ir.Blocks) == 0 {
		return ""
	}
	estBytes := 0
	for i := range ir.Blocks {
		estBytes += len(ir.Blocks[i].Markdown) + 4
	}
	var sb strings.Builder
	sb.Grow(estBytes)
	var lastAnchor AnchorMeta
	for i, blk := range ir.Blocks {
		md := strings.TrimSpace(blk.Markdown)
		if md == "" {
			continue
		}
		if i > 0 && sb.Len() > 0 {
			sb.WriteString("\n\n")
		}
		if hasExplicitLocationAnchor(blk.Anchor) && !locationAnchorsEqual(blk.Anchor, lastAnchor) {
			if comment := formatAnchorComment(blk.Anchor); comment != "" {
				sb.WriteString(comment)
				sb.WriteByte('\n')
				lastAnchor = blk.Anchor
			}
		}
		sb.WriteString(md)
	}
	return strings.TrimSpace(sb.String())
}

func hasExplicitLocationAnchor(a AnchorMeta) bool {
	return a.Page > 0 || a.Sheet != "" || a.Slide > 0 || a.Time != "" || len(a.BBox) > 0
}

func locationAnchorsEqual(a, b AnchorMeta) bool {
	if a.Page != b.Page || a.Sheet != b.Sheet || a.Slide != b.Slide || a.Time != b.Time {
		return false
	}
	if len(a.BBox) != len(b.BBox) {
		return false
	}
	for i := range a.BBox {
		if a.BBox[i] != b.BBox[i] {
			return false
		}
	}
	return true
}

func formatAnchorComment(a AnchorMeta) string {
	var parts []string
	if a.Page > 0 {
		parts = append(parts, fmt.Sprintf("page=%d", a.Page))
	}
	if a.Sheet != "" {
		parts = append(parts, fmt.Sprintf("sheet=%q", a.Sheet))
	}
	if a.Slide > 0 {
		parts = append(parts, fmt.Sprintf("slide=%d", a.Slide))
	}
	if a.Time != "" {
		parts = append(parts, fmt.Sprintf("t=%s", a.Time))
	}
	if len(a.BBox) == 4 {
		parts = append(parts, fmt.Sprintf("bbox=[%.4f,%.4f,%.4f,%.4f]", a.BBox[0], a.BBox[1], a.BBox[2], a.BBox[3]))
	}
	if len(parts) == 0 {
		return ""
	}
	return "<!-- anchor: " + strings.Join(parts, " ") + " -->"
}

// BuildCanonicalIRFromMarkdown wraps Markdown text into a structured CanonicalIR v1 document
// by splitting along headings, fenced code blocks, Markdown tables, and paragraphs.
func BuildCanonicalIRFromMarkdown(markdown string, meta IRDocMeta) *CanonicalIR {
	ir := &CanonicalIR{
		Version: CanonicalIRVersion,
		DocMeta: meta,
		Pages:   []IRPage{},
		Blocks:  []IRBlock{},
	}

	normalized := markdown
	if strings.IndexByte(markdown, '\r') >= 0 {
		normalized = strings.ReplaceAll(markdown, "\r\n", "\n")
	}
	trimmed := strings.TrimSpace(normalized)
	if trimmed == "" {
		return ir
	}

	// Pre-size blocks conservatively to avoid repeated slice growths on large documents.
	estBlocks := len(trimmed)/256 + 4
	if estBlocks > 4096 {
		estBlocks = 4096
	}
	ir.Blocks = make([]IRBlock, 0, estBlocks)

	headingStack := make([]string, 0, 6)
	curHeadingPath := ""
	curAnchor := AnchorMeta{RelPath: meta.RelPath}
	var pageChars map[int]int
	blockSeq := 0

	addBlock := func(blockType, content string) {
		text := strings.TrimSpace(content)
		if text == "" {
			return
		}
		blockSeq++
		ir.Blocks = append(ir.Blocks, IRBlock{
			ID:          formatBlockID(blockSeq),
			Type:        blockType,
			HeadingPath: curHeadingPath,
			Markdown:    text,
			Anchor:      curAnchor,
		})
		if curAnchor.Page > 0 {
			if pageChars == nil {
				pageChars = make(map[int]int, 8)
			}
			pageChars[curAnchor.Page] += utf8.RuneCountInString(text)
		}
	}

	paraStart := -1
	paraEnd := 0
	flushPara := func() {
		if paraStart >= 0 {
			addBlock(BlockTypeParagraph, trimmed[paraStart:paraEnd])
			paraStart = -1
		}
	}

	nextLine := func(pos int) (lineStart, lineEnd, nextPos int) {
		lineStart = pos
		if nl := strings.IndexByte(trimmed[pos:], '\n'); nl >= 0 {
			lineEnd = pos + nl
			nextPos = lineEnd + 1
		} else {
			lineEnd = len(trimmed)
			nextPos = len(trimmed)
		}
		return lineStart, lineEnd, nextPos
	}

	pos := 0
	for pos < len(trimmed) {
		lineStart, lineEnd, nextPos := nextLine(pos)
		line := trimmed[lineStart:lineEnd]
		trimLine := strings.TrimSpace(line)

		// 1. Fenced code block (never split mid-fence, never treat # comments inside as headings).
		if fenceMarker, ok := detectFenceStart(trimLine); ok {
			flushPara()
			codeStart := lineStart
			codeEnd := lineEnd
			pos = nextPos
			for pos < len(trimmed) {
				cs, ce, np := nextLine(pos)
				codeEnd = ce
				pos = np
				if isFenceEnd(strings.TrimSpace(trimmed[cs:ce]), fenceMarker) {
					break
				}
			}
			addBlock(BlockTypeCode, trimmed[codeStart:codeEnd])
			continue
		}

		// 2. Anchor comment (fast guard avoids regex on 99.9% of lines).
		if len(trimLine) >= 14 && strings.Contains(trimLine, "<!--") {
			if m := anchorCommentRe.FindStringSubmatch(trimLine); len(m) == 2 {
				flushPara()
				curAnchor = parseAnchorComment(m[1], curAnchor)
				pos = nextPos
				continue
			}
		}

		// 3. ATX Heading.
		if len(trimLine) >= 3 && trimLine[0] == '#' {
			if level, title, isHeading := parseMarkdownHeading(trimLine); isHeading {
				flushPara()
				if level <= len(headingStack) {
					headingStack = headingStack[:level-1]
				}
				headingStack = append(headingStack, title)
				curHeadingPath = strings.Join(headingStack, " > ")
				addBlock(BlockTypeHeading, line)
				pos = nextPos
				continue
			}
		}

		// 4. Markdown Table (header row + separator row + body rows).
		if nextPos < len(trimmed) && len(trimLine) > 1 && trimLine[0] == '|' {
			ns, ne, afterSep := nextLine(nextPos)
			if isMarkdownTableHeaderPair(line, trimmed[ns:ne]) {
				flushPara()
				tblStart := lineStart
				tblEnd := ne
				pos = afterSep
				for pos < len(trimmed) {
					rs, re, np := nextLine(pos)
					if !isMarkdownTableRow(trimmed[rs:re]) {
						break
					}
					tblEnd = re
					pos = np
				}
				bType := BlockTypeTable
				if curAnchor.Sheet != "" {
					bType = BlockTypeSheetRows
				}
				addBlock(bType, trimmed[tblStart:tblEnd])
				continue
			}
		}

		// 5. Blank line separates paragraphs.
		if trimLine == "" {
			flushPara()
			pos = nextPos
			continue
		}

		if paraStart < 0 {
			paraStart = lineStart
		}
		paraEnd = lineEnd
		pos = nextPos
	}
	flushPara()

	if len(pageChars) > 0 {
		maxPage := ir.DocMeta.PageCount
		for p := range pageChars {
			if p > maxPage {
				maxPage = p
			}
		}
		if maxPage > ir.DocMeta.PageCount {
			ir.DocMeta.PageCount = maxPage
		}
		ir.Pages = make([]IRPage, 0, maxPage)
		for p := 1; p <= maxPage; p++ {
			ir.Pages = append(ir.Pages, IRPage{
				PageNo:    p,
				CharCount: pageChars[p],
			})
		}
	}
	return ir
}

// ChunkCanonicalIR turns a CanonicalIR v1 document into structure-aware DocumentChunks:
//   - Fenced code blocks are NEVER split mid-fence.
//   - Oversized Markdown tables are split on row boundaries with the header + separator row
//     repeated on EVERY resulting chunk.
//   - Each chunk records BlockType and ParentChunkIndex (linking split children to their parent chunk).
func ChunkCanonicalIR(ir *CanonicalIR, fileID, relPath string, maxRunes int) []DocumentChunk {
	if ir == nil || len(ir.Blocks) == 0 {
		return []DocumentChunk{}
	}
	if maxRunes <= 0 {
		maxRunes = defaultChunkMaxRunes
	}

	chunks := make([]DocumentChunk, 0, len(ir.Blocks))
	var buf strings.Builder
	buf.Grow(min(maxRunes, 2048))
	bufRunes := 0
	var bufHeading string
	var bufAnchor AnchorMeta
	var bufBlockType string
	var bufExtra map[string]any
	sectionHeading := ""
	sectionParentIdx := -1

	flushBuf := func() {
		text := strings.TrimSpace(buf.String())
		if text == "" {
			buf.Reset()
			bufRunes = 0
			return
		}
		idx := len(chunks)
		parentIdx := -1
		if sectionParentIdx >= 0 && bufHeading == sectionHeading {
			parentIdx = sectionParentIdx
		} else {
			sectionHeading = bufHeading
			sectionParentIdx = idx
		}
		a := bufAnchor
		a.FileID = fileID
		a.RelPath = relPath
		bt := bufBlockType
		if bt == "" {
			bt = BlockTypeParagraph
		}
		chunks = append(chunks, DocumentChunk{
			ChunkIndex:       idx,
			ParentChunkIndex: parentIdx,
			BlockType:        bt,
			HeadingPath:      bufHeading,
			Content:          text,
			AnchorMeta:       a,
			ExtraMeta:        cloneExtraMeta(bufExtra),
		})
		buf.Reset()
		bufRunes = 0
		bufBlockType = ""
		bufExtra = nil
	}

	for _, blk := range ir.Blocks {
		md := strings.TrimSpace(blk.Markdown)
		if md == "" {
			continue
		}
		blkAnchor := blk.Anchor
		blkAnchor.FileID = fileID
		blkAnchor.RelPath = relPath
		blkRunes := utf8.RuneCountInString(md)

		// Heading starts a new section.
		if blk.Type == BlockTypeHeading {
			flushBuf()
			sectionHeading = blk.HeadingPath
			sectionParentIdx = -1
			bufHeading = blk.HeadingPath
			bufAnchor = blkAnchor
			bufBlockType = BlockTypeHeading
			bufExtra = cloneExtraMeta(blk.Extra)
			buf.WriteString(md)
			bufRunes = blkRunes
			continue
		}

		// When a heading is immediately followed by an anchor comment (e.g. `<!-- anchor: page=2 ... -->`)
		// before its first body block under the same heading path, adopt the body block's anchor instead
		// of flushing an orphan heading-only chunk with a stale or empty anchor.
		if buf.Len() > 0 && bufBlockType == BlockTypeHeading && blk.HeadingPath == bufHeading && !anchorsEqual(blkAnchor, bufAnchor) {
			bufAnchor = blkAnchor
			if len(blk.Extra) > 0 {
				bufExtra = cloneExtraMeta(blk.Extra)
			}
		}

		// Flush if heading or anchor changed.
		if buf.Len() > 0 && (blk.HeadingPath != bufHeading || !anchorsEqual(blkAnchor, bufAnchor)) {
			flushBuf()
		}

		// Fenced code blocks: NEVER split mid-fence; emit whole block (or keep with heading if it fits).
		if blk.Type == BlockTypeCode {
			if buf.Len() > 0 && bufRunes+2+blkRunes <= maxRunes {
				buf.WriteString("\n\n")
				buf.WriteString(md)
				bufRunes += 2 + blkRunes
				bufBlockType = BlockTypeCode
				continue
			}
			if buf.Len() > 0 && bufBlockType != BlockTypeHeading {
				flushBuf()
			}
			if buf.Len() > 0 && bufBlockType == BlockTypeHeading && bufRunes+2+blkRunes <= maxRunes {
				buf.WriteString("\n\n")
				buf.WriteString(md)
				bufRunes += 2 + blkRunes
				bufBlockType = BlockTypeCode
				flushBuf()
				continue
			}
			// Emit code block intact as its own chunk even if > maxRunes so fences are never broken!
			if buf.Len() > 0 {
				flushBuf()
			}
			idx := len(chunks)
			parentIdx := -1
			if sectionParentIdx >= 0 && blk.HeadingPath == sectionHeading {
				parentIdx = sectionParentIdx
			} else {
				sectionHeading = blk.HeadingPath
				sectionParentIdx = idx
			}
			chunks = append(chunks, DocumentChunk{
				ChunkIndex:       idx,
				ParentChunkIndex: parentIdx,
				BlockType:        BlockTypeCode,
				HeadingPath:      blk.HeadingPath,
				Content:          md,
				AnchorMeta:       blkAnchor,
				ExtraMeta:        cloneExtraMeta(blk.Extra),
			})
			continue
		}

		// Markdown tables / sheet_rows: split by row while repeating header + separator row!
		if blk.Type == BlockTypeTable || blk.Type == BlockTypeSheetRows {
			if buf.Len() > 0 && bufRunes+2+blkRunes <= maxRunes {
				buf.WriteString("\n\n")
				buf.WriteString(md)
				bufRunes += 2 + blkRunes
				bufBlockType = blk.Type
				continue
			}
			prefixHeading := ""
			if buf.Len() > 0 && bufBlockType == BlockTypeHeading {
				prefixHeading = strings.TrimSpace(buf.String())
				buf.Reset()
				bufRunes = 0
				bufBlockType = ""
			} else if buf.Len() > 0 {
				flushBuf()
			}
			tableParts := splitMarkdownTableWithHeader(md, maxRunes)
			tableParentIdx := sectionParentIdx
			for pi, part := range tableParts {
				content := part
				if pi == 0 && prefixHeading != "" {
					content = prefixHeading + "\n\n" + part
				}
				idx := len(chunks)
				pIdx := -1
				if tableParentIdx >= 0 && blk.HeadingPath == sectionHeading {
					pIdx = tableParentIdx
				} else {
					sectionHeading = blk.HeadingPath
					sectionParentIdx = idx
					tableParentIdx = idx
				}
				chunks = append(chunks, DocumentChunk{
					ChunkIndex:       idx,
					ParentChunkIndex: pIdx,
					BlockType:        blk.Type,
					HeadingPath:      blk.HeadingPath,
					Content:          strings.TrimSpace(content),
					AnchorMeta:       blkAnchor,
					ExtraMeta:        cloneExtraMeta(blk.Extra),
				})
			}
			continue
		}

		// Oversized paragraph/other block.
		if blkRunes > maxRunes {
			prefixHeading := ""
			if buf.Len() > 0 && bufBlockType == BlockTypeHeading {
				prefixHeading = strings.TrimSpace(buf.String())
				buf.Reset()
				bufRunes = 0
				bufBlockType = ""
			} else if buf.Len() > 0 {
				flushBuf()
			}
			parts := splitOversizedBlock(md, maxRunes)
			for pi, part := range parts {
				content := strings.TrimSpace(part)
				if content == "" {
					continue
				}
				if pi == 0 && prefixHeading != "" {
					content = prefixHeading + "\n\n" + content
				}
				idx := len(chunks)
				pIdx := -1
				if sectionParentIdx >= 0 && blk.HeadingPath == sectionHeading {
					pIdx = sectionParentIdx
				} else {
					sectionHeading = blk.HeadingPath
					sectionParentIdx = idx
				}
				chunks = append(chunks, DocumentChunk{
					ChunkIndex:       idx,
					ParentChunkIndex: pIdx,
					BlockType:        blk.Type,
					HeadingPath:      blk.HeadingPath,
					Content:          content,
					AnchorMeta:       blkAnchor,
					ExtraMeta:        cloneExtraMeta(blk.Extra),
				})
			}
			continue
		}

		// Regular block: coalesce with buffer if within maxRunes.
		if buf.Len() > 0 && bufRunes+2+blkRunes > maxRunes {
			flushBuf()
		}
		if buf.Len() == 0 {
			bufHeading = blk.HeadingPath
			bufAnchor = blkAnchor
			bufBlockType = blk.Type
			bufExtra = cloneExtraMeta(blk.Extra)
		} else {
			buf.WriteString("\n\n")
			bufRunes += 2
			if bufBlockType == BlockTypeHeading {
				bufBlockType = blk.Type
			}
		}
		buf.WriteString(md)
		bufRunes += blkRunes
	}
	flushBuf()

	return chunks
}

func detectFenceStart(trimLine string) (byte, bool) {
	if strings.HasPrefix(trimLine, "```") {
		return '`', true
	}
	if strings.HasPrefix(trimLine, "~~~") {
		return '~', true
	}
	return 0, false
}

func isFenceEnd(trimLine string, marker byte) bool {
	if len(trimLine) < 3 {
		return false
	}
	for i := 0; i < len(trimLine); i++ {
		if trimLine[i] != marker {
			return false
		}
	}
	return true
}

func isMarkdownTableRow(line string) bool {
	t := strings.TrimSpace(line)
	return strings.HasPrefix(t, "|") && strings.Contains(t[1:], "|")
}

func isMarkdownTableSeparator(line string) bool {
	t := strings.TrimSpace(line)
	if !strings.HasPrefix(t, "|") || !strings.Contains(t, "-") {
		return false
	}
	for _, r := range t {
		switch r {
		case '|', '-', ':', ' ', '\t':
		default:
			return false
		}
	}
	return true
}

func isMarkdownTableHeaderPair(headerLine, sepLine string) bool {
	return isMarkdownTableRow(headerLine) && isMarkdownTableSeparator(sepLine)
}

// splitMarkdownTableWithHeader splits a long Markdown table along row boundaries
// while repeating the header + separator lines at the top of every chunk.
func splitMarkdownTableWithHeader(tableMD string, maxRunes int) []string {
	if utf8.RuneCountInString(tableMD) <= maxRunes {
		return []string{tableMD}
	}
	trimmed := strings.TrimSpace(tableMD)
	nl1 := strings.IndexByte(trimmed, '\n')
	if nl1 < 0 {
		return splitOversizedBlock(tableMD, maxRunes)
	}
	rest1 := trimmed[nl1+1:]
	nl2 := strings.IndexByte(rest1, '\n')
	if nl2 < 0 {
		return splitOversizedBlock(tableMD, maxRunes)
	}
	headerLine := trimmed[:nl1]
	sepLine := rest1[:nl2]
	if !isMarkdownTableHeaderPair(headerLine, sepLine) {
		return splitOversizedBlock(tableMD, maxRunes)
	}

	headerPrefix := trimmed[:nl1+1+nl2]
	headerRunes := utf8.RuneCountInString(headerPrefix)
	rem := rest1[nl2+1:]

	var out []string
	var cur strings.Builder
	cur.Grow(min(maxRunes*2, len(trimmed)))
	cur.WriteString(headerPrefix)
	curRunes := headerRunes
	curRows := 0

	for {
		var row string
		var more bool
		if nl := strings.IndexByte(rem, '\n'); nl >= 0 {
			row = rem[:nl]
			rem = rem[nl+1:]
			more = true
		} else {
			row = rem
			rem = ""
		}
		rRunes := utf8.RuneCountInString(row)
		if curRows > 0 && curRunes+1+rRunes > maxRunes {
			out = append(out, cur.String())
			cur.Reset()
			cur.WriteString(headerPrefix)
			curRunes = headerRunes
			curRows = 0
		}
		cur.WriteByte('\n')
		cur.WriteString(row)
		curRunes += 1 + rRunes
		curRows++
		if !more {
			break
		}
	}
	if curRows > 0 {
		out = append(out, cur.String())
	}
	if len(out) == 0 {
		return []string{tableMD}
	}
	return out
}

func cloneExtraMeta(src map[string]any) map[string]any {
	if len(src) == 0 {
		return nil
	}
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}
