package refinery

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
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
	"sync"
	"unicode"
	"unicode/utf8"

	htmltomarkdown "github.com/JohannesKaufmann/html-to-markdown/v2"
	"github.com/JohannesKaufmann/html-to-markdown/v2/converter"
	"github.com/JohannesKaufmann/html-to-markdown/v2/plugin/base"
	"github.com/JohannesKaufmann/html-to-markdown/v2/plugin/commonmark"
	"github.com/JohannesKaufmann/html-to-markdown/v2/plugin/table"
	"github.com/dslipak/pdf"
)

const (
	pdfScannedCharsPerPageThreshold = 30.0
	maxPDFTier0Bytes                = 50 << 20 // 50 MiB safety cap for Tier-0 PDF probe
	maxPDFTier0Pages                = 200      // Hard page cap for Tier-0 PDF probe
	pdfGarbledBadRuneRatioThreshold = 0.15     // >=15% replacement/PUA/control/mojibake runes
	pdfReadableRuneRatioThreshold   = 0.60     // <60% meaningful readable runes
	pdfMinRunesForGarbleCheck       = 10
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
		Blocks: make([]IRBlock, 0, 32),
	}

	dec := xml.NewDecoder(bytes.NewReader(xmlBytes))
	var (
		headingStack    []string
		curHeadingPath  string
		blockSeq        int
		inTable         bool
		tableRows       [][]string
		inRow           bool
		curRow          []string
		inCell          bool
		curCell         strings.Builder
		curCellEndSpace bool
		inPara          bool
		curPara         strings.Builder
		curParaStyle    string
		inText          bool
		totalChars      int
	)

	addBlock := func(bType, md string) {
		md = strings.TrimSpace(md)
		if md == "" {
			return
		}
		blockSeq++
		ir.Blocks = append(ir.Blocks, IRBlock{
			ID:          formatBlockID(blockSeq),
			Type:        bType,
			HeadingPath: curHeadingPath,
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
					curCellEndSpace = false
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
					curCell.WriteByte(' ')
					curCellEndSpace = true
				} else if inPara {
					curPara.WriteByte('\t')
				}
			case "br", "cr":
				if inCell {
					curCell.WriteByte(' ')
					curCellEndSpace = true
				} else if inPara {
					curPara.WriteByte('\n')
				}
			}

		case xml.CharData:
			if inText && len(t) > 0 {
				if inCell {
					curCell.Write(t)
					curCellEndSpace = t[len(t)-1] == ' '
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
					if curCell.Len() > 0 && !curCellEndSpace {
						curCell.WriteByte(' ')
						curCellEndSpace = true
					}
				} else if inPara {
					text := strings.TrimSpace(curPara.String())
					if text != "" {
						if lvl := docxStyleHeadingLevel(curParaStyle); lvl > 0 {
							if lvl <= len(headingStack) {
								headingStack = headingStack[:lvl-1]
							}
							headingStack = append(headingStack, text)
							curHeadingPath = strings.Join(headingStack, " > ")
							addBlock(BlockTypeHeading, headingPrefix(lvl)+text)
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
					curCellEndSpace = false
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

func headingPrefix(lvl int) string {
	switch lvl {
	case 1:
		return "# "
	case 2:
		return "## "
	case 3:
		return "### "
	case 4:
		return "#### "
	case 5:
		return "##### "
	case 6:
		return "###### "
	default:
		return strings.Repeat("#", lvl) + " "
	}
}

func parsePPTXNumberedXML(name, prefix, suffix string) (int, bool) {
	if !strings.HasPrefix(name, prefix) || !strings.HasSuffix(name, suffix) {
		return 0, false
	}
	numStr := name[len(prefix) : len(name)-len(suffix)]
	if numStr == "" {
		return 0, false
	}
	n := 0
	for i := 0; i < len(numStr); i++ {
		c := numStr[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int(c-'0')
	}
	return n, true
}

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
		if n, ok := parsePPTXNumberedXML(f.Name, "ppt/slides/slide", ".xml"); ok {
			slides = append(slides, slideEntry{num: n, file: f})
		} else if n, ok := parsePPTXNumberedXML(f.Name, "ppt/notesSlides/notesSlide", ".xml"); ok {
			notesByNum[n] = f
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
		inTable         bool
		curTbl          [][]string
		inRow           bool
		curRow          []string
		inCell          bool
		curCell         strings.Builder
		curCellEndSpace bool
		inPara          bool
		curPara         strings.Builder
		inText          bool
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
					curCellEndSpace = false
				}
			case "p":
				inPara = true
				curPara.Reset()
			case "t":
				inText = true
			case "br":
				if inCell {
					curCell.WriteByte(' ')
					curCellEndSpace = true
				} else if inPara {
					curPara.WriteByte('\n')
				}
			}
		case xml.CharData:
			if inText && len(t) > 0 {
				if inCell {
					curCell.Write(t)
					curCellEndSpace = t[len(t)-1] == ' '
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
					if curCell.Len() > 0 && !curCellEndSpace {
						curCell.WriteByte(' ')
						curCellEndSpace = true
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
					curCellEndSpace = false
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

var htmlConverterPool = sync.Pool{
	New: func() any {
		conv := converter.NewConverter(
			converter.WithPlugins(
				base.NewBasePlugin(),
				commonmark.NewCommonmarkPlugin(),
				table.NewTablePlugin(),
			),
		)
		conv.Register.TagType("svg", converter.TagTypeRemove, converter.PriorityStandard)
		return conv
	},
}

// extractHTMLToMarkdown converts raw HTML into clean CommonMark + GFM table Markdown
// using github.com/JohannesKaufmann/html-to-markdown/v2 (real HTML5 DOM parser).
func extractHTMLToMarkdown(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	conv := htmlConverterPool.Get().(*converter.Converter)
	md, err := conv.ConvertString(raw)
	htmlConverterPool.Put(conv)
	if err == nil {
		return strings.TrimSpace(md)
	}
	if md, err := htmltomarkdown.ConvertString(raw); err == nil {
		return strings.TrimSpace(md)
	}
	return ""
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
		cleaned := make([]byte, 0, len(raw))
		for _, b := range raw {
			if b != '\r' && b != '\n' && b != ' ' && b != '\t' {
				cleaned = append(cleaned, b)
			}
		}
		dst := make([]byte, base64.StdEncoding.DecodedLen(len(cleaned)))
		if n, err := base64.StdEncoding.Decode(dst, cleaned); err == nil {
			return string(dst[:n])
		}
	case "quoted-printable":
		if decoded, err := io.ReadAll(quotedprintable.NewReader(bytes.NewReader(raw))); err == nil {
			return string(decoded)
		}
	}
	return string(raw)
}

var rePDFEncrypt = regexp.MustCompile(`/Encrypt\b`)

// extractPDFIR runs a pure-Go (CGO_ENABLED=0) Tier-0 lightweight text & scanned-document probe
// backed by github.com/dslipak/pdf with panic recovery, strict size/page limits, scanned-page
// detection (<30 chars/page), and CJK garbled/low-readability detection that flags documents
// for external kreuzberg / docling-serve refinement (NeedsOCR=true + QualityFlags).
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

	ir := &CanonicalIR{
		Version: CanonicalIRVersion,
		DocMeta: IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:pdf",
			ProfileHash: profileHash,
			PageCount:   1,
		},
		Pages:  []IRPage{},
		Blocks: []IRBlock{},
	}

	if len(data) > maxPDFTier0Bytes {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "pdf_size_limit_exceeded", "needs_external_refinery")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			fmt.Sprintf("PDF size %d bytes exceeds Tier-0 probe limit (%d bytes); route to external kreuzberg/docling-serve refinery",
				len(data), maxPDFTier0Bytes))
		return ir, false, nil
	}

	if rePDFEncrypt.Match(data) {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "encrypted_pdf", "needs_external_refinery")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			"PDF is encrypted; Tier-0 probe cannot decrypt streams; configure external kreuzberg/docling-serve refinery")
		return ir, false, nil
	}

	reader, openErr, panicked := openPDFReaderSafe(data)
	if panicked {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "pdf_parse_recovered", "needs_external_refinery")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			"Malformed PDF caused parser panic (safely recovered); route to external kreuzberg/docling-serve refinery")
		return ir, false, nil
	}
	if openErr != nil {
		if errors.Is(openErr, pdf.ErrInvalidPassword) {
			ir.DocMeta.NeedsOCR = true
			ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "encrypted_pdf", "needs_external_refinery")
			ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
				"PDF is encrypted; configure external kreuzberg/docling-serve refinery")
			return ir, false, nil
		}
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "pdf_parse_failed", "needs_external_refinery")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			fmt.Sprintf("Tier-0 PDF probe could not parse document (%v); route to external kreuzberg/docling-serve refinery", openErr))
		return ir, false, nil
	}

	numPages := reader.NumPage()
	if numPages <= 0 {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "scanned_or_low_text_density", "needs_external_refinery")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			"PDF contains no readable pages in Tier-0 probe; route to external kreuzberg/docling-serve refinery")
		return ir, false, nil
	}

	ir.DocMeta.PageCount = numPages
	pagesToScan := numPages
	pageLimitExceeded := false
	if pagesToScan > maxPDFTier0Pages {
		pagesToScan = maxPDFTier0Pages
		pageLimitExceeded = true
	}

	ir.Pages = make([]IRPage, 0, pagesToScan)
	totalRunes := 0
	blockSeq := 0
	var allText strings.Builder
	pagePanicked := false

	for pageNo := 1; pageNo <= pagesToScan; pageNo++ {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		txt, _, pPanic := extractPDFPageTextSafe(reader, pageNo)
		if pPanic {
			pagePanicked = true
		}
		txt = strings.TrimSpace(txt)
		rc := utf8.RuneCountInString(txt)
		totalRunes += rc
		pageNeedsOCR := float64(rc) < pdfScannedCharsPerPageThreshold
		ir.Pages = append(ir.Pages, IRPage{
			PageNo:    pageNo,
			CharCount: rc,
			NeedsOCR:  pageNeedsOCR,
		})
		if txt != "" {
			if allText.Len() > 0 {
				allText.WriteByte('\n')
			}
			allText.WriteString(txt)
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

	if pageLimitExceeded {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "pdf_page_limit_exceeded", "needs_external_refinery")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			fmt.Sprintf("PDF has %d pages exceeding Tier-0 probe cap (%d); route to external kreuzberg/docling-serve refinery for full indexing",
				numPages, maxPDFTier0Pages))
	}
	if pagePanicked {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "pdf_parse_recovered", "needs_external_refinery")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			"One or more PDF pages triggered parser panic (safely recovered); route to external kreuzberg/docling-serve refinery")
	}

	charsPerPage := float64(totalRunes) / float64(max(1, pagesToScan))
	if charsPerPage < pdfScannedCharsPerPageThreshold {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "scanned_or_low_text_density", "needs_external_refinery")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			fmt.Sprintf("PDF appears to be scanned or low text density (%.1f chars/page < %.0f); configure external kreuzberg/docling-serve refinery for full extraction",
				charsPerPage, pdfScannedCharsPerPageThreshold))
	}

	garbled, badRatio, readableRatio := detectPDFTextGarbledOrUnreadable(allText.String())
	if garbled {
		ir.DocMeta.NeedsOCR = true
		ir.DocMeta.QualityFlags = append(ir.DocMeta.QualityFlags, "cjk_garbled_or_low_readability", "needs_external_refinery")
		ir.DocMeta.Warnings = append(ir.DocMeta.Warnings,
			fmt.Sprintf("PDF text appears garbled or low readability (bad=%.0f%%, readable=%.0f%%); route to external kreuzberg/docling-serve refinery",
				badRatio*100, readableRatio*100))
		// Avoid polluting KB chunks with unreadable CJK/CID mojibake.
		ir.Blocks = nil
		return ir, false, nil
	}

	hasText := totalRunes > 0
	return ir, hasText, nil
}

func openPDFReaderSafe(data []byte) (reader *pdf.Reader, err error, panicked bool) {
	defer func() {
		if r := recover(); r != nil {
			reader = nil
			err = fmt.Errorf("pdf reader panic: %v", r)
			panicked = true
		}
	}()
	reader, err = pdf.NewReader(bytes.NewReader(data), int64(len(data)))
	return reader, err, false
}

func extractPDFPageTextSafe(reader *pdf.Reader, pageNo int) (text string, err error, panicked bool) {
	defer func() {
		if r := recover(); r != nil {
			text = ""
			err = fmt.Errorf("pdf page %d panic: %v", pageNo, r)
			panicked = true
		}
	}()
	p := reader.Page(pageNo)
	if p.V.IsNull() {
		return "", nil, false
	}
	text, err = p.GetPlainText(nil)
	return text, err, false
}

// detectPDFTextGarbledOrUnreadable checks whether extracted PDF text contains high ratios of
// replacement characters, Private Use Area glyphs, control/mojibake bytes (common when CJK
// CID fonts lack ToUnicode CMaps in pure-Go PDF extraction), or low readable character density.
func detectPDFTextGarbledOrUnreadable(text string) (garbled bool, badRatio, readableRatio float64) {
	var nonSpace, bad, meaningful int
	for i := 0; i < len(text); {
		b := text[i]
		if b < utf8.RuneSelf {
			i++
			switch b {
			case ' ', '\t', '\n', '\r', '\v', '\f':
				continue
			}
			nonSpace++
			if b >= 0x21 && b <= 0x7E {
				meaningful++
			} else {
				// ASCII control byte (<0x20 excluding \n,\r,\t handled above) or 0x7F.
				bad++
			}
			continue
		}

		r, sz := utf8.DecodeRuneInString(text[i:])
		i += sz
		if unicode.IsSpace(r) {
			continue
		}
		nonSpace++

		isPUA := (r >= 0xE000 && r <= 0xF8FF) || (r >= 0xF0000 && r <= 0xFFFFD) || (r >= 0x100000 && r <= 0x10FFFD)
		isControl := r >= 0x7F && r <= 0x9F
		isMojibakeBlock := r >= 0x0080 && r <= 0x00BF
		if r == utf8.RuneError || isPUA || isControl || isMojibakeBlock {
			bad++
			continue
		}

		isCJK := (r >= 0x4E00 && r <= 0x9FFF) ||
			(r >= 0x3000 && r <= 0x30FF) ||
			(r >= 0xFF00 && r <= 0xFFEF) ||
			unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
		if isCJK || unicode.IsLetter(r) || unicode.IsDigit(r) {
			meaningful++
		}
	}
	if nonSpace < pdfMinRunesForGarbleCheck {
		return false, 0, 1.0
	}
	badRatio = float64(bad) / float64(nonSpace)
	readableRatio = float64(meaningful) / float64(nonSpace)
	garbled = badRatio >= pdfGarbledBadRuneRatioThreshold || readableRatio < pdfReadableRuneRatioThreshold
	return garbled, badRatio, readableRatio
}

func renderRowsToMarkdownTable(rows [][]string) string {
	if len(rows) == 0 {
		return ""
	}
	width := 0
	estBytes := 0
	for _, r := range rows {
		if len(r) > width {
			width = len(r)
		}
		for _, c := range r {
			estBytes += len(c) + 4
		}
	}
	if width == 0 {
		return ""
	}
	var sb strings.Builder
	sb.Grow(estBytes + width*6 + 8)
	writeMarkdownTableRow(&sb, rows[0], width)
	writeMarkdownTableSeparator(&sb, width)
	for _, r := range rows[1:] {
		writeMarkdownTableRow(&sb, r, width)
	}
	return strings.TrimSpace(sb.String())
}

func collapseInlineWhitespace(s string) string {
	var sb strings.Builder
	inSpace := false
	wrote := false
	for _, r := range s {
		if unicode.IsSpace(r) {
			inSpace = true
			continue
		}
		if inSpace && wrote {
			sb.WriteByte(' ')
		}
		sb.WriteRune(r)
		inSpace = false
		wrote = true
	}
	return sb.String()
}
