package kb

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	stdhtml "html"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	pdfScannedCharsPerPageThreshold = 30.0
	maxPDFStreamDecodedBytes        = 8 << 20 // 8 MiB per stream safety cap
	maxPDFPagesScan                 = 1000
)

// openSafeZipArchive opens a ZIP archive (DOCX/PPTX) and enforces strict Zip-Bomb guardrails:
//   - Entry count <= MaxZipEntries (2048)
//   - Per-entry uncompressed size <= MaxZipEntryUncompressedBytes (16 MiB)
//   - Total uncompressed size <= MaxZipTotalUncompressedBytes (256 MiB)
//   - Compression ratio <= MaxZipCompressionRatio (100:1) for entries > 16 KiB
func openSafeZipArchive(data []byte) (*zip.Reader, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, fmt.Errorf("kb: invalid zip archive: %w", err)
	}
	if len(zr.File) > MaxZipEntries {
		return nil, fmt.Errorf("%w: entry count %d exceeds limit %d", ErrZipBomb, len(zr.File), MaxZipEntries)
	}

	var totalUncompressed uint64
	for _, f := range zr.File {
		if f.UncompressedSize64 > uint64(MaxZipEntryUncompressedBytes) {
			return nil, fmt.Errorf("%w: entry %q uncompressed size %d exceeds %d byte limit",
				ErrZipBomb, f.Name, f.UncompressedSize64, MaxZipEntryUncompressedBytes)
		}
		totalUncompressed += f.UncompressedSize64
		if totalUncompressed > uint64(MaxZipTotalUncompressedBytes) {
			return nil, fmt.Errorf("%w: total uncompressed size %d exceeds %d byte limit",
				ErrZipBomb, totalUncompressed, MaxZipTotalUncompressedBytes)
		}
		if f.UncompressedSize64 > 16*1024 && f.CompressedSize64 > 0 {
			ratio := float64(f.UncompressedSize64) / float64(f.CompressedSize64)
			if ratio > MaxZipCompressionRatio {
				return nil, fmt.Errorf("%w: entry %q compression ratio %.1f:1 exceeds %.0f:1 limit",
					ErrZipBomb, f.Name, ratio, MaxZipCompressionRatio)
			}
		}
	}
	return zr, nil
}

// readSafeZipEntry reads a single ZIP entry enforcing both per-entry and cumulative total limits,
// plus actual post-decompression ratio checking (protects against spoofed ZIP headers).
func readSafeZipEntry(f *zip.File, totalRead *int64) ([]byte, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()

	raw, err := io.ReadAll(io.LimitReader(rc, MaxZipEntryUncompressedBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > MaxZipEntryUncompressedBytes {
		return nil, fmt.Errorf("%w: entry %q decompressed size exceeds %d byte limit",
			ErrZipBomb, f.Name, MaxZipEntryUncompressedBytes)
	}
	if totalRead != nil {
		*totalRead += int64(len(raw))
		if *totalRead > MaxZipTotalUncompressedBytes {
			return nil, fmt.Errorf("%w: cumulative decompressed size exceeds %d byte limit",
				ErrZipBomb, MaxZipTotalUncompressedBytes)
		}
	}
	if len(raw) > 16*1024 && f.CompressedSize64 > 0 {
		ratio := float64(len(raw)) / float64(f.CompressedSize64)
		if ratio > MaxZipCompressionRatio {
			return nil, fmt.Errorf("%w: entry %q actual compression ratio %.1f:1 exceeds %.0f:1 limit",
				ErrZipBomb, f.Name, ratio, MaxZipCompressionRatio)
		}
	}
	return raw, nil
}

// extractDOCXIR parses a .docx OOXML document using pure Go stdlib (archive/zip + encoding/xml)
// with zip-bomb guards, extracting headings, paragraphs, and Markdown tables into Canonical IR v1.
func extractDOCXIR(ctx context.Context, req ParseRequest, profileHash string) (*CanonicalIR, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	zr, err := openSafeZipArchive(req.Data)
	if err != nil {
		return nil, err
	}

	var docFile *zip.File
	for _, f := range zr.File {
		if f.Name == "word/document.xml" {
			docFile = f
			break
		}
	}
	if docFile == nil {
		return nil, fmt.Errorf("kb: docx missing word/document.xml")
	}

	var totalRead int64
	xmlBytes, err := readSafeZipEntry(docFile, &totalRead)
	if err != nil {
		return nil, err
	}

	ir := &CanonicalIR{
		Version: CanonicalIRVersion,
		DocMeta: IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:docx",
			ProfileHash: profileHash,
			PageCount:   1,
		},
		Pages:  []IRPage{},
		Blocks: []IRBlock{},
	}

	dec := xml.NewDecoder(bytes.NewReader(xmlBytes))
	var (
		headingStack  []string
		blockSeq      int
		inTable       bool
		tableRows     [][]string
		inRow         bool
		curRow        []string
		inCell        bool
		curCell       strings.Builder
		inPara        bool
		curPara       strings.Builder
		curParaStyle  string
		inText        bool
		totalChars    int
	)

	addBlock := func(bType, md string) {
		md = strings.TrimSpace(md)
		if md == "" {
			return
		}
		blockSeq++
		ir.Blocks = append(ir.Blocks, IRBlock{
			ID:          fmt.Sprintf("b%04d", blockSeq),
			Type:        bType,
			HeadingPath: strings.Join(headingStack, " > "),
			Markdown:    md,
			Anchor:      AnchorMeta{RelPath: req.RelPath},
		})
		totalChars += utf8.RuneCountInString(md)
	}

	for {
		tok, tokErr := dec.Token()
		if tokErr == io.EOF {
			break
		}
		if tokErr != nil {
			return nil, fmt.Errorf("kb: parse docx word/document.xml: %w", tokErr)
		}

		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "tbl":
				inTable = true
				tableRows = nil
			case "tr":
				if inTable {
					inRow = true
					curRow = nil
				}
			case "tc":
				if inRow {
					inCell = true
					curCell.Reset()
				}
			case "p":
				inPara = true
				curPara.Reset()
				curParaStyle = ""
			case "pStyle":
				if inPara {
					for _, attr := range t.Attr {
						if attr.Name.Local == "val" {
							curParaStyle = attr.Value
						}
					}
				}
			case "t":
				inText = true
			case "tab":
				if inCell {
					curCell.WriteString(" ")
				} else if inPara {
					curPara.WriteString("\t")
				}
			case "br", "cr":
				if inCell {
					curCell.WriteString(" ")
				} else if inPara {
					curPara.WriteString("\n")
				}
			}

		case xml.CharData:
			if inText {
				if inCell {
					curCell.Write(t)
				} else if inPara {
					curPara.Write(t)
				}
			}

		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inText = false
			case "p":
				if inCell {
					if curCell.Len() > 0 && !strings.HasSuffix(curCell.String(), " ") {
						curCell.WriteString(" ")
					}
				} else if inPara {
					text := strings.TrimSpace(curPara.String())
					if text != "" {
						if lvl := docxStyleHeadingLevel(curParaStyle); lvl > 0 {
							if lvl <= len(headingStack) {
								headingStack = headingStack[:lvl-1]
							}
							headingStack = append(headingStack, text)
							addBlock(BlockTypeHeading, strings.Repeat("#", lvl)+" "+text)
						} else {
							addBlock(BlockTypeParagraph, text)
						}
					}
				}
				inPara = false
				curPara.Reset()
				curParaStyle = ""
			case "tc":
				if inRow && inCell {
					curRow = append(curRow, strings.TrimSpace(curCell.String()))
					curCell.Reset()
					inCell = false
				}
			case "tr":
				if inTable && inRow {
					if len(curRow) > 0 {
						tableRows = append(tableRows, curRow)
					}
					inRow = false
					curRow = nil
				}
			case "tbl":
				if inTable {
					if tblMD := renderRowsToMarkdownTable(tableRows); tblMD != "" {
						addBlock(BlockTypeTable, tblMD)
					}
					inTable = false
					tableRows = nil
				}
			}
		}
	}

	ir.Pages = []IRPage{{PageNo: 1, CharCount: totalChars}}
	if len(ir.Blocks) == 0 {
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings, "DOCX contained no extractable text")
	}
	return ir, nil
}

func docxStyleHeadingLevel(style string) int {
	s := strings.ToLower(strings.TrimSpace(style))
	if s == "" {
		return 0
	}
	if s == "title" {
		return 1
	}
	if strings.HasPrefix(s, "heading") {
		rest := strings.TrimSpace(strings.TrimPrefix(s, "heading"))
		if n, err := strconv.Atoi(rest); err == nil && n >= 1 && n <= 6 {
			return n
		}
	}
	// Localized/numeric heading style IDs ("1".."6").
	if len(s) == 1 && s[0] >= '1' && s[0] <= '6' {
		return int(s[0] - '0')
	}
	return 0
}

var (
	rePPTXSlide = regexp.MustCompile(`^ppt/slides/slide(\d+)\.xml$`)
	rePPTXNotes = regexp.MustCompile(`^ppt/notesSlides/notesSlide(\d+)\.xml$`)
)

// extractPPTXIR parses a .pptx presentation using pure Go stdlib (archive/zip + encoding/xml)
// with zip-bomb guards, extracting slide text, tables, and speaker notes with slide anchors.
func extractPPTXIR(ctx context.Context, req ParseRequest, profileHash string) (*CanonicalIR, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	zr, err := openSafeZipArchive(req.Data)
	if err != nil {
		return nil, err
	}

	type slideEntry struct {
		num  int
		file *zip.File
	}
	slides := make([]slideEntry, 0)
	notesByNum := make(map[int]*zip.File)

	for _, f := range zr.File {
		if m := rePPTXSlide.FindStringSubmatch(f.Name); len(m) == 2 {
			if n, convErr := strconv.Atoi(m[1]); convErr == nil {
				slides = append(slides, slideEntry{num: n, file: f})
			}
		} else if m := rePPTXNotes.FindStringSubmatch(f.Name); len(m) == 2 {
			if n, convErr := strconv.Atoi(m[1]); convErr == nil {
				notesByNum[n] = f
			}
		}
	}
	sort.Slice(slides, func(i, j int) bool { return slides[i].num < slides[j].num })

	ir := &CanonicalIR{
		Version: CanonicalIRVersion,
		DocMeta: IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:pptx",
			ProfileHash: profileHash,
			PageCount:   len(slides),
		},
		Pages:  make([]IRPage, 0, len(slides)),
		Blocks: []IRBlock{},
	}

	var totalRead int64
	blockSeq := 0
	for _, sl := range slides {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		xmlBytes, readErr := readSafeZipEntry(sl.file, &totalRead)
		if readErr != nil {
			return nil, readErr
		}
		paragraphs, tables := extractDrawingMLContent(xmlBytes)

		slideHeading := fmt.Sprintf("Slide %d", sl.num)
		if len(paragraphs) > 0 && utf8.RuneCountInString(paragraphs[0]) <= 120 {
			slideHeading = fmt.Sprintf("Slide %d: %s", sl.num, paragraphs[0])
		}
		anchor := AnchorMeta{RelPath: req.RelPath, Slide: sl.num}
		slideChars := 0

		blockSeq++
		ir.Blocks = append(ir.Blocks, IRBlock{
			ID:          fmt.Sprintf("b%04d", blockSeq),
			Type:        BlockTypeHeading,
			HeadingPath: slideHeading,
			Markdown:    "## " + slideHeading,
			Anchor:      anchor,
		})

		bodyParas := paragraphs
		if len(paragraphs) > 0 && strings.HasSuffix(slideHeading, ": "+paragraphs[0]) {
			bodyParas = paragraphs[1:]
		}
		if len(bodyParas) > 0 {
			body := strings.Join(bodyParas, "\n\n")
			blockSeq++
			ir.Blocks = append(ir.Blocks, IRBlock{
				ID:          fmt.Sprintf("b%04d", blockSeq),
				Type:        BlockTypeParagraph,
				HeadingPath: slideHeading,
				Markdown:    body,
				Anchor:      anchor,
			})
			slideChars += utf8.RuneCountInString(body)
		}
		for _, tbl := range tables {
			if tblMD := renderRowsToMarkdownTable(tbl); tblMD != "" {
				blockSeq++
				ir.Blocks = append(ir.Blocks, IRBlock{
					ID:          fmt.Sprintf("b%04d", blockSeq),
					Type:        BlockTypeTable,
					HeadingPath: slideHeading,
					Markdown:    tblMD,
					Anchor:      anchor,
				})
				slideChars += utf8.RuneCountInString(tblMD)
			}
		}

		// Extract speaker notes when present.
		if noteFile, ok := notesByNum[sl.num]; ok {
			if noteBytes, nErr := readSafeZipEntry(noteFile, &totalRead); nErr == nil {
				noteParas, _ := extractDrawingMLContent(noteBytes)
				filteredNotes := make([]string, 0, len(noteParas))
				for _, np := range noteParas {
					// Skip standalone slide number footer in notes.
					if np == strconv.Itoa(sl.num) {
						continue
					}
					filteredNotes = append(filteredNotes, np)
				}
				if len(filteredNotes) > 0 {
					noteMD := "> Speaker Notes: " + strings.Join(filteredNotes, "\n> ")
					blockSeq++
					ir.Blocks = append(ir.Blocks, IRBlock{
						ID:          fmt.Sprintf("b%04d", blockSeq),
						Type:        BlockTypeParagraph,
						HeadingPath: slideHeading + " > Speaker Notes",
						Markdown:    noteMD,
						Anchor:      anchor,
					})
					slideChars += utf8.RuneCountInString(noteMD)
				}
			}
		}

		ir.Pages = append(ir.Pages, IRPage{
			PageNo:    sl.num,
			CharCount: slideChars,
		})
	}

	if len(slides) == 0 {
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings, "PPTX contained no slides")
	}
	return ir, nil
}

func extractDrawingMLContent(xmlBytes []byte) (paragraphs []string, tables [][][]string) {
	dec := xml.NewDecoder(bytes.NewReader(xmlBytes))
	var (
		inTable bool
		curTbl  [][]string
		inRow   bool
		curRow  []string
		inCell  bool
		curCell strings.Builder
		inPara  bool
		curPara strings.Builder
		inText  bool
	)
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "tbl":
				inTable = true
				curTbl = nil
			case "tr":
				if inTable {
					inRow = true
					curRow = nil
				}
			case "tc":
				if inRow {
					inCell = true
					curCell.Reset()
				}
			case "p":
				inPara = true
				curPara.Reset()
			case "t":
				inText = true
			case "br":
				if inCell {
					curCell.WriteString(" ")
				} else if inPara {
					curPara.WriteString("\n")
				}
			}
		case xml.CharData:
			if inText {
				if inCell {
					curCell.Write(t)
				} else if inPara {
					curPara.Write(t)
				}
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inText = false
			case "p":
				if inCell {
					if curCell.Len() > 0 && !strings.HasSuffix(curCell.String(), " ") {
						curCell.WriteString(" ")
					}
				} else if inPara {
					if s := strings.TrimSpace(curPara.String()); s != "" {
						paragraphs = append(paragraphs, s)
					}
				}
				inPara = false
				curPara.Reset()
			case "tc":
				if inRow && inCell {
					curRow = append(curRow, strings.TrimSpace(curCell.String()))
					curCell.Reset()
					inCell = false
				}
			case "tr":
				if inTable && inRow {
					if len(curRow) > 0 {
						curTbl = append(curTbl, curRow)
					}
					inRow = false
					curRow = nil
				}
			case "tbl":
				if inTable {
					if len(curTbl) > 0 {
						tables = append(tables, curTbl)
					}
					inTable = false
					curTbl = nil
				}
			}
		}
	}
	return paragraphs, tables
}

var (
	reHTMLScriptStyle = regexp.MustCompile(`(?is)<(script|style|noscript|svg|head)\b[^>]*>.*?</(script|style|noscript|svg|head)>`)
	reHTMLComment     = regexp.MustCompile(`(?s)<!--.*?-->`)
	reHTMLHeading     = regexp.MustCompile(`(?is)<h([1-6])\b[^>]*>(.*?)</h[1-6]>`)
	reHTMLPreCode     = regexp.MustCompile(`(?is)<pre\b[^>]*>\s*(?:<code\b[^>]*>)?(.*?)(?:</code>)?\s*</pre>`)
	reHTMLListItem    = regexp.MustCompile(`(?is)<li\b[^>]*>(.*?)</li>`)
	reHTMLBlockBreak  = regexp.MustCompile(`(?i)</?(p|div|section|article|main|header|footer|aside|blockquote|tr|table|ul|ol|hr|br)\b[^>]*>`)
	reHTMLCellBreak   = regexp.MustCompile(`(?i)</t[dh]>`)
	reHTMLAnyTag      = regexp.MustCompile(`<[^>]+>`)
	reMultiBlankLines = regexp.MustCompile(`\n{3,}`)
)

// extractHTMLToMarkdown converts raw HTML into clean Markdown using pure Go stdlib.
func extractHTMLToMarkdown(raw string) string {
	s := reHTMLComment.ReplaceAllString(raw, "")
	s = reHTMLScriptStyle.ReplaceAllString(s, "\n")

	// Preserve pre/code blocks.
	s = reHTMLPreCode.ReplaceAllStringFunc(s, func(m string) string {
		sub := reHTMLPreCode.FindStringSubmatch(m)
		if len(sub) < 2 {
			return "\n"
		}
		code := stdhtml.UnescapeString(reHTMLAnyTag.ReplaceAllString(sub[1], ""))
		code = strings.TrimSpace(code)
		if code == "" {
			return "\n"
		}
		return "\n\n```\n" + code + "\n```\n\n"
	})

	// Convert headings <h1>..<h6> -> #..######
	s = reHTMLHeading.ReplaceAllStringFunc(s, func(m string) string {
		sub := reHTMLHeading.FindStringSubmatch(m)
		if len(sub) < 3 {
			return "\n"
		}
		lvl, _ := strconv.Atoi(sub[1])
		if lvl < 1 || lvl > 6 {
			lvl = 2
		}
		txt := collapseInlineWhitespace(stdhtml.UnescapeString(reHTMLAnyTag.ReplaceAllString(sub[2], " ")))
		if txt == "" {
			return "\n"
		}
		return "\n\n" + strings.Repeat("#", lvl) + " " + txt + "\n\n"
	})

	// Convert list items.
	s = reHTMLListItem.ReplaceAllStringFunc(s, func(m string) string {
		sub := reHTMLListItem.FindStringSubmatch(m)
		if len(sub) < 2 {
			return "\n"
		}
		txt := collapseInlineWhitespace(stdhtml.UnescapeString(reHTMLAnyTag.ReplaceAllString(sub[1], " ")))
		if txt == "" {
			return "\n"
		}
		return "\n- " + txt + "\n"
	})

	s = reHTMLCellBreak.ReplaceAllString(s, " | ")
	s = reHTMLBlockBreak.ReplaceAllString(s, "\n\n")
	s = reHTMLAnyTag.ReplaceAllString(s, "")
	s = stdhtml.UnescapeString(s)

	lines := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	cleaned := make([]string, 0, len(lines))
	inCode := false
	for _, line := range lines {
		trim := strings.TrimSpace(line)
		if strings.HasPrefix(trim, "```") {
			inCode = !inCode
			cleaned = append(cleaned, trim)
			continue
		}
		if inCode {
			cleaned = append(cleaned, line)
		} else {
			cleaned = append(cleaned, collapseInlineWhitespace(line))
		}
	}
	res := strings.Join(cleaned, "\n")
	res = reMultiBlankLines.ReplaceAllString(res, "\n\n")
	return strings.TrimSpace(res)
}

func extractHTMLIR(req ParseRequest, profileHash string) *CanonicalIR {
	md := extractHTMLToMarkdown(string(req.Data))
	if md == "" {
		md = fmt.Sprintf("# %s", path.Base(req.RelPath))
	}
	return BuildCanonicalIRFromMarkdown(md, IRDocMeta{
		RelPath:     req.RelPath,
		MimeType:    req.MimeType,
		SHA256:      req.SHA256,
		Tier:        RefineryTier0Builtin,
		Engine:      "builtin:html",
		ProfileHash: profileHash,
		PageCount:   1,
	})
}

// extractEMLIR parses an RFC 5322 email (.eml) including headers and multipart text/plain or text/html bodies.
func extractEMLIR(req ParseRequest, profileHash string) *CanonicalIR {
	msg, err := mail.ReadMessage(bytes.NewReader(req.Data))
	if err != nil {
		// Fall back to plain UTF-8 text if malformed email.
		return BuildCanonicalIRFromMarkdown(strings.TrimSpace(string(req.Data)), IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:eml",
			ProfileHash: profileHash,
			PageCount:   1,
			Warnings:    []string{"EML header parse fallback: " + err.Error()},
		})
	}

	dec := new(mime.WordDecoder)
	decodeHdr := func(raw string) string {
		if raw == "" {
			return ""
		}
		if d, dErr := dec.DecodeHeader(raw); dErr == nil {
			return strings.TrimSpace(d)
		}
		return strings.TrimSpace(raw)
	}

	subject := decodeHdr(msg.Header.Get("Subject"))
	if subject == "" {
		subject = path.Base(req.RelPath)
	}
	from := decodeHdr(msg.Header.Get("From"))
	to := decodeHdr(msg.Header.Get("To"))
	date := strings.TrimSpace(msg.Header.Get("Date"))

	var sb strings.Builder
	fmt.Fprintf(&sb, "# %s\n\n", subject)
	if from != "" {
		fmt.Fprintf(&sb, "- **From**: %s\n", from)
	}
	if to != "" {
		fmt.Fprintf(&sb, "- **To**: %s\n", to)
	}
	if date != "" {
		fmt.Fprintf(&sb, "- **Date**: %s\n", date)
	}
	sb.WriteString("\n")

	plainBody, htmlBody := extractEMLBodyParts(msg.Header.Get("Content-Type"), msg.Header.Get("Content-Transfer-Encoding"), msg.Body)
	if strings.TrimSpace(plainBody) != "" {
		sb.WriteString(strings.TrimSpace(plainBody))
	} else if strings.TrimSpace(htmlBody) != "" {
		sb.WriteString(extractHTMLToMarkdown(htmlBody))
	}

	return BuildCanonicalIRFromMarkdown(strings.TrimSpace(sb.String()), IRDocMeta{
		RelPath:     req.RelPath,
		MimeType:    req.MimeType,
		SHA256:      req.SHA256,
		Tier:        RefineryTier0Builtin,
		Engine:      "builtin:eml",
		ProfileHash: profileHash,
		PageCount:   1,
	})
}

func extractEMLBodyParts(contentType, transferEnc string, body io.Reader) (plainText, htmlText string) {
	mediaType, params, err := mime.ParseMediaType(contentType)
	if err != nil {
		raw, _ := io.ReadAll(io.LimitReader(body, 8<<20))
		return decodeTransferEncoding(raw, transferEnc), ""
	}
	mediaType = strings.ToLower(mediaType)
	if strings.HasPrefix(mediaType, "multipart/") {
		boundary := params["boundary"]
		if boundary == "" {
			return "", ""
		}
		mr := multipart.NewReader(body, boundary)
		for i := 0; i < 64; i++ {
			part, pErr := mr.NextPart()
			if pErr != nil {
				break
			}
			pPlain, pHTML := extractEMLBodyParts(part.Header.Get("Content-Type"), part.Header.Get("Content-Transfer-Encoding"), part)
			_ = part.Close()
			if plainText == "" && pPlain != "" {
				plainText = pPlain
			}
			if htmlText == "" && pHTML != "" {
				htmlText = pHTML
			}
		}
		return plainText, htmlText
	}

	raw, _ := io.ReadAll(io.LimitReader(body, 8<<20))
	decoded := decodeTransferEncoding(raw, transferEnc)
	if mediaType == "text/html" {
		return "", decoded
	}
	if strings.HasPrefix(mediaType, "text/") || mediaType == "" {
		return decoded, ""
	}
	return "", ""
}

func decodeTransferEncoding(raw []byte, enc string) string {
	switch strings.ToLower(strings.TrimSpace(enc)) {
	case "base64":
		cleaned := strings.Map(func(r rune) rune {
			if r == '\r' || r == '\n' || r == ' ' || r == '\t' {
				return -1
			}
			return r
		}, string(raw))
		if decoded, err := base64.StdEncoding.DecodeString(cleaned); err == nil {
			return string(decoded)
		}
	case "quoted-printable":
		if decoded, err := io.ReadAll(quotedprintable.NewReader(bytes.NewReader(raw))); err == nil {
			return string(decoded)
		}
	}
	return string(raw)
}

var (
	rePDFEncrypt   = regexp.MustCompile(`/Encrypt\b`)
	rePDFPageObj   = regexp.MustCompile(`/Type\s*/Page\b`)
	rePDFStream    = regexp.MustCompile(`(?s)stream\r?\n(.*?)\r?\nendstream`)
	rePDFBTET      = regexp.MustCompile(`(?s)\bBT\b(.*?)\bET\b`)
)

// extractPDFIR performs pure-Go (CGO_ENABLED=0) digital PDF text extraction with
// automatic scanned-page detection (chars/page < 30 -> needs_ocr=true, status=partial).
func extractPDFIR(ctx context.Context, req ParseRequest, profileHash string) (*CanonicalIR, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	data := req.Data
	headerCheckLen := len(data)
	if headerCheckLen > 1024 {
		headerCheckLen = 1024
	}
	if !bytes.Contains(data[:headerCheckLen], []byte("%PDF-")) {
		return nil, false, fmt.Errorf("kb: invalid PDF header")
	}

	pageCount := len(rePDFPageObj.FindAllIndex(data, maxPDFPagesScan))
	if pageCount <= 0 {
		pageCount = 1
	}

	ir := &CanonicalIR{
		Version: CanonicalIRVersion,
		DocMeta: IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:pdf",
			ProfileHash: profileHash,
			PageCount:   pageCount,
		},
		Pages:  make([]IRPage, 0, pageCount),
		Blocks: []IRBlock{},
	}

	if rePDFEncrypt.Match(data) {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "encrypted_pdf")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings, "PDF is encrypted; built-in extractor cannot decrypt streams")
		return ir, false, nil
	}

	var pageTexts []string
	streamMatches := rePDFStream.FindAllSubmatch(data, -1)
	for _, sm := range streamMatches {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		if len(sm) < 2 {
			continue
		}
		rawStream := sm[1]
		decoded := rawStream
		if zr, zErr := zlib.NewReader(bytes.NewReader(rawStream)); zErr == nil {
			if out, rErr := io.ReadAll(io.LimitReader(zr, maxPDFStreamDecodedBytes)); rErr == nil && len(out) > 0 {
				decoded = out
			}
			_ = zr.Close()
		}
		if txt := extractPDFContentStreamText(decoded); txt != "" {
			pageTexts = append(pageTexts, txt)
		}
	}

	// Also check inline BT...ET blocks outside explicit stream wrappers (minimal PDFs).
	if len(pageTexts) == 0 {
		if txt := extractPDFContentStreamText(data); txt != "" {
			pageTexts = append(pageTexts, txt)
		}
	}

	if len(pageTexts) > pageCount {
		pageCount = len(pageTexts)
		ir.DocMeta.PageCount = pageCount
	}

	totalRunes := 0
	blockSeq := 0
	for pIdx := 0; pIdx < pageCount; pIdx++ {
		pageNo := pIdx + 1
		txt := ""
		if pIdx < len(pageTexts) {
			txt = strings.TrimSpace(pageTexts[pIdx])
		}
		rc := utf8.RuneCountInString(txt)
		totalRunes += rc
		pageNeedsOCR := float64(rc) < pdfScannedCharsPerPageThreshold
		ir.Pages = append(ir.Pages, IRPage{
			PageNo:    pageNo,
			CharCount: rc,
			NeedsOCR:  pageNeedsOCR,
		})
		if txt != "" {
			blockSeq++
			ir.Blocks = append(ir.Blocks, IRBlock{
				ID:          fmt.Sprintf("b%04d", blockSeq),
				Type:        BlockTypeParagraph,
				HeadingPath: fmt.Sprintf("Page %d", pageNo),
				Markdown:    txt,
				Anchor: AnchorMeta{
					RelPath: req.RelPath,
					Page:    pageNo,
				},
			})
		}
	}

	charsPerPage := float64(totalRunes) / float64(max(1, pageCount))
	if charsPerPage < pdfScannedCharsPerPageThreshold {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "scanned_or_low_text_density")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			fmt.Sprintf("PDF appears to be scanned or low text density (%.1f chars/page < %.0f); configure external Refinery/OCR sidecar for full extraction",
				charsPerPage, pdfScannedCharsPerPageThreshold))
	}

	hasText := totalRunes > 0
	return ir, hasText, nil
}

func extractPDFContentStreamText(content []byte) string {
	btMatches := rePDFBTET.FindAllSubmatch(content, -1)
	if len(btMatches) == 0 {
		return ""
	}
	var lines []string
	for _, m := range btMatches {
		if len(m) < 2 {
			continue
		}
		block := m[1]
		var line strings.Builder
		i := 0
		for i < len(block) {
			switch block[i] {
			case '(':
				str, next := readPDFLiteralString(block, i)
				if str != "" {
					line.WriteString(str)
				}
				i = next
			case '<':
				if i+1 < len(block) && block[i+1] == '<' {
					i += 2
					continue
				}
				str, next := readPDFHexString(block, i)
				if str != "" {
					line.WriteString(str)
				}
				i = next
			case 'T':
				if i+1 < len(block) && (block[i+1] == 'd' || block[i+1] == 'D' || block[i+1] == '*') {
					if line.Len() > 0 && !strings.HasSuffix(line.String(), "\n") {
						line.WriteByte('\n')
					}
					i += 2
					continue
				}
				i++
			default:
				i++
			}
		}
		if cleaned := strings.TrimSpace(line.String()); cleaned != "" {
			lines = append(lines, cleaned)
		}
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

func readPDFLiteralString(b []byte, start int) (string, int) {
	if start >= len(b) || b[start] != '(' {
		return "", start + 1
	}
	var out []byte
	depth := 1
	i := start + 1
	for i < len(b) && depth > 0 {
		ch := b[i]
		if ch == '\\' && i+1 < len(b) {
			next := b[i+1]
			switch next {
			case 'n':
				out = append(out, '\n')
			case 'r':
				out = append(out, '\r')
			case 't':
				out = append(out, '\t')
			case 'b':
				out = append(out, '\b')
			case 'f':
				out = append(out, '\f')
			case '(', ')', '\\':
				out = append(out, next)
			default:
				if next >= '0' && next <= '7' {
					val := int(next - '0')
					consumed := 2
					for k := 0; k < 2 && i+consumed < len(b); k++ {
						d := b[i+consumed]
						if d < '0' || d > '7' {
							break
						}
						val = val*8 + int(d-'0')
						consumed++
					}
					out = append(out, byte(val))
					i += consumed
					continue
				}
				out = append(out, next)
			}
			i += 2
			continue
		}
		if ch == '(' {
			depth++
			out = append(out, ch)
			i++
			continue
		}
		if ch == ')' {
			depth--
			if depth > 0 {
				out = append(out, ch)
			}
			i++
			continue
		}
		out = append(out, ch)
		i++
	}
	return decodePDFStringBytes(out), i
}

func readPDFHexString(b []byte, start int) (string, int) {
	if start >= len(b) || b[start] != '<' {
		return "", start + 1
	}
	end := bytes.IndexByte(b[start+1:], '>')
	if end < 0 {
		return "", len(b)
	}
	rawHex := strings.Map(func(r rune) rune {
		if (r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F') {
			return r
		}
		return -1
	}, string(b[start+1:start+1+end]))
	if len(rawHex)%2 == 1 {
		rawHex += "0"
	}
	decoded, err := hex.DecodeString(rawHex)
	if err != nil {
		return "", start + end + 2
	}
	return decodePDFStringBytes(decoded), start + end + 2
}

func decodePDFStringBytes(b []byte) string {
	if len(b) >= 2 && b[0] == 0xFE && b[1] == 0xFF {
		u16 := make([]uint16, 0, (len(b)-2)/2)
		for i := 2; i+1 < len(b); i += 2 {
			u16 = append(u16, uint16(b[i])<<8|uint16(b[i+1]))
		}
		return string(utf16.Decode(u16))
	}
	if utf8.Valid(b) {
		return string(b)
	}
	var sb strings.Builder
	for _, c := range b {
		if c >= 32 || c == '\n' || c == '\t' {
			sb.WriteRune(rune(c))
		}
	}
	return sb.String()
}

func renderRowsToMarkdownTable(rows [][]string) string {
	if len(rows) == 0 {
		return ""
	}
	width := 0
	for _, r := range rows {
		if len(r) > width {
			width = len(r)
		}
	}
	if width == 0 {
		return ""
	}
	var sb strings.Builder
	writeMarkdownTableRow(&sb, rows[0], width)
	sep := make([]string, width)
	for i := range sep {
		sep[i] = "---"
	}
	writeMarkdownTableRow(&sb, sep, width)
	for _, r := range rows[1:] {
		writeMarkdownTableRow(&sb, r, width)
	}
	return strings.TrimSpace(sb.String())
}

func collapseInlineWhitespace(s string) string {
	return strings.Join(strings.Fields(s), " ")
}
