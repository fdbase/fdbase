package refinery

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path"
	"strings"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"
)

func normalizeRequestedTier(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "auto":
		return "auto"
	case "tier0", "tier0_builtin", "builtin", "fast":
		return RefineryTier0Builtin
	case "tier1", "tier1_sidecar", "sidecar", "docling", "full":
		return RefineryTier1Sidecar
	case "tier2", "tier2_vlm", "vlm":
		return RefineryTier2VLM
	default:
		return "auto"
	}
}

func (r *RefineryService) extractDocumentIR(ctx context.Context, req ParseRequest, reqTier, profileHash string) (
	ir *CanonicalIR,
	markdown string,
	parserName string,
	tier string,
	engine string,
	anchors []SourceAnchor,
	fallback bool,
	fallbackReason string,
	err error,
) {
	ext := strings.ToLower(path.Ext(req.RelPath))
	mimeBase := strings.ToLower(strings.TrimSpace(strings.Split(req.MimeType, ";")[0]))

	r.mu.RLock()
	extClient := r.externalClient
	parsers := append([]ExternalParser(nil), r.parsers...)
	r.mu.RUnlock()

	// 1. Tier 1 sidecar (Docling / MarkItDown / Kreuzberg) when configured & requested tier is not explicitly tier0_builtin.
	if reqTier != RefineryTier0Builtin && extClient != nil && extClient.Supports(ext, mimeBase) {
		extResp, extErr := extClient.Refine(ctx, req)
		if extErr == nil && extResp != nil && strings.TrimSpace(extResp.Markdown) != "" {
			eng := strings.TrimSpace(extResp.Engine)
			if eng == "" {
				eng = extClient.Engine()
			}
			md := strings.TrimSpace(extResp.Markdown)
			outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
				RelPath:     req.RelPath,
				MimeType:    req.MimeType,
				SHA256:      req.SHA256,
				Tier:        RefineryTier1Sidecar,
				Engine:      eng,
				ProfileHash: profileHash,
				PageCount:   extResp.PageCount,
				OCRApplied:  extResp.OCRApplied || req.ForceOCR,
			})
			return outIR, md, "external:" + eng, RefineryTier1Sidecar, eng, extResp.Anchors, false, "", nil
		}
		if extErr != nil {
			fallback = true
			fallbackReason = extErr.Error()
			slog.Warn("refinery: external refinery failed, falling back to builtin parser",
				"fallback", true,
				"engine", extClient.Engine(),
				"rel_path", req.RelPath,
				"error", extErr,
			)
		}
	}

	// 1b. Registered pluggable ExternalParsers (e.g., custom VLM/PDF/OCR parsers).
	if reqTier != RefineryTier0Builtin && len(parsers) > 0 {
		for _, p := range parsers {
			if p == nil || !p.Supports(ext, mimeBase) {
				continue
			}
			res, pErr := p.Parse(ctx, req)
			if pErr == nil && strings.TrimSpace(res.Markdown) != "" {
				eng := strings.TrimSpace(p.Name())
				if eng == "" {
					eng = "custom"
				}
				md := strings.TrimSpace(res.Markdown)
				outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
					RelPath:     req.RelPath,
					MimeType:    req.MimeType,
					SHA256:      req.SHA256,
					Tier:        RefineryTier1Sidecar,
					Engine:      eng,
					ProfileHash: profileHash,
				})
				return outIR, md, "external:" + eng, RefineryTier1Sidecar, eng, nil, false, "", nil
			}
			if pErr != nil {
				fallback = true
				fallbackReason = pErr.Error()
			}
		}
	}

	// 2. Tier 0 built-in pure-Go parsers (producing Canonical IR v1).
	builtIR, md, pName, pTier, parseErr := r.extractBuiltinIR(ctx, req, profileHash)
	if parseErr != nil {
		if fallback {
			metaSummary := buildMetaOnlyMarkdown(req)
			metaIR := BuildCanonicalIRFromMarkdown(metaSummary, IRDocMeta{
				RelPath:     req.RelPath,
				MimeType:    req.MimeType,
				SHA256:      req.SHA256,
				Tier:        RefineryTierMetaOnly,
				Engine:      "builtin:meta_only",
				ProfileHash: profileHash,
				Warnings:    []string{fallbackReason},
			})
			return metaIR, metaSummary, "fallback:builtin:meta_only", RefineryTierMetaOnly, "builtin:meta_only", nil, true, fallbackReason, nil
		}
		return nil, "", "", "", "", nil, false, "", parseErr
	}

	eng := pName
	if fallback {
		pName = "fallback:" + pName
	} else if extClient == nil && pName == "builtin:meta_only" {
		fallback = true
		fallbackReason = "external refinery not configured"
	} else if reqTier == RefineryTier2VLM {
		if builtIR != nil {
			builtIR.DocMeta.Warnings = appendUniqueString(builtIR.DocMeta.Warnings, "Tier 2 VLM parser not configured; fell back to Tier 0 built-in extraction")
		}
	}
	return builtIR, md, pName, pTier, eng, nil, fallback, fallbackReason, nil
}

func (r *RefineryService) extractBuiltinIR(ctx context.Context, req ParseRequest, profileHash string) (
	ir *CanonicalIR,
	markdown string,
	parserName string,
	tier string,
	err error,
) {
	ext := strings.ToLower(path.Ext(req.RelPath))
	mimeBase := strings.ToLower(strings.TrimSpace(strings.Split(req.MimeType, ";")[0]))

	// 1. Built-in Excel extractor (streaming Rows(), never GetRows()).
	if isExcelExtension(req.RelPath) {
		md, err := extractXLSXMarkdown(ctx, req.Data)
		if err != nil {
			return nil, "", "", "", err
		}
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:xlsx",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:xlsx", RefineryTier0Builtin, nil
	}

	// 2. Built-in DOCX extractor (pure Go archive/zip + encoding/xml + zip-bomb guard).
	if ext == ".docx" || mimeBase == "application/vnd.openxmlformats-officedocument.wordprocessingml.document" {
		outIR, err := extractDOCXIR(ctx, req, profileHash)
		if err != nil {
			return nil, "", "", "", err
		}
		md := outIR.RenderMarkdown()
		if md == "" {
			md = buildMetaOnlyMarkdown(req)
		}
		return outIR, md, "builtin:docx", RefineryTier0Builtin, nil
	}

	// 3. Built-in PPTX extractor (pure Go slides + speaker notes + zip-bomb guard).
	if ext == ".pptx" || mimeBase == "application/vnd.openxmlformats-officedocument.presentationml.presentation" {
		outIR, err := extractPPTXIR(ctx, req, profileHash)
		if err != nil {
			return nil, "", "", "", err
		}
		md := outIR.RenderMarkdown()
		if md == "" {
			md = buildMetaOnlyMarkdown(req)
		}
		return outIR, md, "builtin:pptx", RefineryTier0Builtin, nil
	}

	// 4. Built-in EML extractor (RFC 5322 email headers + multipart body).
	if ext == ".eml" || mimeBase == "message/rfc822" {
		outIR := extractEMLIR(req, profileHash)
		return outIR, outIR.RenderMarkdown(), "builtin:eml", RefineryTier0Builtin, nil
	}

	// 5. Built-in HTML extractor (strips scripts/styles, converts headings/lists/pre to Markdown).
	if ext == ".html" || ext == ".htm" || mimeBase == "text/html" {
		outIR := extractHTMLIR(req, profileHash)
		return outIR, outIR.RenderMarkdown(), "builtin:html", RefineryTier0Builtin, nil
	}

	// 6. Built-in digital PDF extractor + scanned-page detector (< 30 chars/page -> needs_ocr=true).
	if ext == ".pdf" || mimeBase == "application/pdf" {
		outIR, hasText, pdfErr := extractPDFIR(ctx, req, profileHash)
		if pdfErr != nil || !hasText {
			metaSummary := buildMetaOnlyMarkdown(req)
			metaIR := outIR
			if metaIR == nil {
				metaIR = BuildCanonicalIRFromMarkdown(metaSummary, IRDocMeta{
					RelPath:      req.RelPath,
					MimeType:     req.MimeType,
					SHA256:       req.SHA256,
					Tier:         RefineryTierMetaOnly,
					Engine:       "builtin:meta_only",
					ProfileHash:  profileHash,
					PageCount:    1,
					NeedsOCR:     true,
					QualityFlags: []string{"scanned_or_low_text_density"},
					Warnings:     []string{"PDF contains no extractable digital text; configure external Refinery/OCR sidecar for full extraction"},
				})
			} else {
				metaIR.DocMeta.Tier = RefineryTierMetaOnly
				metaIR.DocMeta.Engine = "builtin:meta_only"
				metaIR.DocMeta.NeedsOCR = true
				if len(metaIR.Blocks) == 0 {
					metaIR.Blocks = []IRBlock{{
						ID:       "b0001",
						Type:     BlockTypeParagraph,
						Markdown: metaSummary,
						Anchor:   AnchorMeta{RelPath: req.RelPath, Page: 1},
					}}
				}
			}
			return metaIR, metaSummary, "builtin:meta_only", RefineryTierMetaOnly, nil
		}
		return outIR, outIR.RenderMarkdown(), "builtin:pdf", RefineryTier0Builtin, nil
	}

	// 7. Built-in CSV/TSV extractor.
	if ext == ".csv" || ext == ".tsv" || mimeBase == "text/csv" || mimeBase == "text/tab-separated-values" {
		comma := ','
		if ext == ".tsv" || mimeBase == "text/tab-separated-values" {
			comma = '\t'
		}
		md, err := extractDelimitedMarkdown(req.RelPath, req.Data, comma)
		if err != nil {
			return nil, "", "", "", err
		}
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:csv",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:csv", RefineryTier0Builtin, nil
	}

	// 8. Built-in JSON extractor.
	if ext == ".json" || mimeBase == "application/json" {
		md := extractJSONMarkdown(req.RelPath, req.Data)
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:json",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:json", RefineryTier0Builtin, nil
	}

	// 9. Built-in plain text / Markdown / source code pass-through.
	if isPlainTextFormat(ext, mimeBase) {
		md := strings.TrimSpace(string(req.Data))
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:text",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:text", RefineryTier0Builtin, nil
	}

	// 10. External pluggable parsers (e.g., custom VLM / Docling / OCR).
	r.mu.RLock()
	parsers := append([]ExternalParser(nil), r.parsers...)
	r.mu.RUnlock()
	for _, p := range parsers {
		if p != nil && p.Supports(ext, mimeBase) {
			res, err := p.Parse(ctx, req)
			if err != nil {
				return nil, "", "", "", fmt.Errorf("refinery: external parser %s failed: %w", p.Name(), err)
			}
			md := strings.TrimSpace(res.Markdown)
			outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
				RelPath:     req.RelPath,
				MimeType:    req.MimeType,
				SHA256:      req.SHA256,
				Tier:        RefineryTier1Sidecar,
				Engine:      p.Name(),
				ProfileHash: profileHash,
			})
			return outIR, md, "external:" + p.Name(), RefineryTier1Sidecar, nil
		}
	}

	// 11. UTF-8 fallback or zero-cost meta_only fallback for binary files.
	if utf8.Valid(req.Data) && !bytes.ContainsRune(req.Data, '\x00') && len(req.Data) > 0 {
		md := strings.TrimSpace(string(req.Data))
		outIR := BuildCanonicalIRFromMarkdown(md, IRDocMeta{
			RelPath:     req.RelPath,
			MimeType:    req.MimeType,
			SHA256:      req.SHA256,
			Tier:        RefineryTier0Builtin,
			Engine:      "builtin:utf8",
			ProfileHash: profileHash,
		})
		return outIR, md, "builtin:utf8", RefineryTier0Builtin, nil
	}

	metaSummary := buildMetaOnlyMarkdown(req)
	metaIR := BuildCanonicalIRFromMarkdown(metaSummary, IRDocMeta{
		RelPath:     req.RelPath,
		MimeType:    req.MimeType,
		SHA256:      req.SHA256,
		Tier:        RefineryTierMetaOnly,
		Engine:      "builtin:meta_only",
		ProfileHash: profileHash,
	})
	return metaIR, metaSummary, "builtin:meta_only", RefineryTierMetaOnly, nil
}

func buildMetaOnlyMarkdown(req ParseRequest) string {
	return fmt.Sprintf("# %s\n\n- Path: `%s`\n- MIME: `%s`\n- Size: %d bytes\n- SHA256: `%s`\n",
		path.Base(req.RelPath), req.RelPath, req.MimeType, len(req.Data), req.SHA256)
}

func appendUniqueString(list []string, item string) []string {
	item = strings.TrimSpace(item)
	if item == "" {
		return list
	}
	for _, existing := range list {
		if existing == item {
			return list
		}
	}
	return append(list, item)
}

func extractXLSXMarkdown(ctx context.Context, data []byte) (string, error) {
	wb, err := excelize.OpenReader(bytes.NewReader(data), excelize.Options{
		UnzipSizeLimit:    ExcelUnzipSizeLimit,
		UnzipXMLSizeLimit: ExcelUnzipXMLSizeLimit,
		RawCellValue:      true,
	})
	if err != nil {
		return "", fmt.Errorf("refinery: open xlsx: %w", err)
	}
	defer wb.Close()

	var sb strings.Builder
	for _, sheet := range wb.GetSheetList() {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		rowsIter, err := wb.Rows(sheet)
		if err != nil {
			return "", fmt.Errorf("refinery: stream sheet %s: %w", sheet, err)
		}

		fmt.Fprintf(&sb, "## %s\n", sheet)
		fmt.Fprintf(&sb, "<!-- anchor: sheet=%q -->\n\n", sheet)

		rowCount := 0
		var headerLen int
		for rowsIter.Next() {
			if rowCount >= maxExcelRefineryRows {
				fmt.Fprintf(&sb, "\n*(truncated after %d rows)*\n", maxExcelRefineryRows)
				break
			}
			cols, colErr := rowsIter.Columns(excelize.Options{RawCellValue: true})
			if colErr != nil {
				_ = rowsIter.Close()
				return "", fmt.Errorf("refinery: read sheet %s row %d: %w", sheet, rowCount, colErr)
			}
			if len(cols) > maxExcelRefineryCols {
				cols = cols[:maxExcelRefineryCols]
			}
			if len(cols) == 0 {
				continue
			}
			if rowCount == 0 {
				headerLen = len(cols)
				writeMarkdownTableRow(&sb, cols, headerLen)
				writeMarkdownTableSeparator(&sb, headerLen)
			} else {
				width := headerLen
				if len(cols) > width {
					width = len(cols)
				}
				writeMarkdownTableRow(&sb, cols, width)
			}
			rowCount++
		}
		iterErr := rowsIter.Error()
		_ = rowsIter.Close()
		if iterErr != nil {
			return "", fmt.Errorf("refinery: iterate sheet %s: %w", sheet, iterErr)
		}
		sb.WriteString("\n")
	}

	return strings.TrimSpace(sb.String()), nil
}

func extractDelimitedMarkdown(relPath string, data []byte, comma rune) (string, error) {
	reader := csv.NewReader(bytes.NewReader(data))
	reader.Comma = comma
	reader.FieldsPerRecord = -1
	reader.ReuseRecord = true

	base := path.Base(relPath)
	var sb strings.Builder
	sb.Grow(len(data) + len(data)/3 + len(base) + 64)
	sb.WriteString("# ")
	sb.WriteString(base)
	sb.WriteString("\n\n")

	rowCount := 0
	headerLen := 0
	for {
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return strings.TrimSpace(string(data)), nil
		}
		if rowCount >= maxExcelRefineryRows {
			fmt.Fprintf(&sb, "\n*(truncated after %d rows)*\n", maxExcelRefineryRows)
			break
		}
		if len(record) == 0 {
			continue
		}
		if rowCount == 0 {
			headerLen = len(record)
			writeMarkdownTableRow(&sb, record, headerLen)
			writeMarkdownTableSeparator(&sb, headerLen)
		} else {
			width := headerLen
			if len(record) > width {
				width = len(record)
			}
			writeMarkdownTableRow(&sb, record, width)
		}
		rowCount++
	}
	return strings.TrimSpace(sb.String()), nil
}

func extractJSONMarkdown(relPath string, data []byte) string {
	base := path.Base(relPath)
	var buf bytes.Buffer
	buf.Grow(len(data)*2 + len(base) + 32)
	buf.WriteString("# ")
	buf.WriteString(base)
	buf.WriteString("\n\n```json\n")
	prefixLen := buf.Len()
	if err := json.Indent(&buf, data, "", "  "); err != nil {
		buf.Truncate(prefixLen)
		buf.Write(bytes.TrimSpace(data))
	}
	buf.WriteString("\n```")
	return buf.String()
}

func writeMarkdownTableSeparator(sb *strings.Builder, width int) {
	sb.WriteByte('|')
	for i := 0; i < width; i++ {
		sb.WriteString(" --- |")
	}
	sb.WriteByte('\n')
}

func writeMarkdownTableRow(sb *strings.Builder, cells []string, width int) {
	sb.WriteByte('|')
	for i := 0; i < width; i++ {
		sb.WriteByte(' ')
		if i < len(cells) {
			val := strings.TrimSpace(cells[i])
			if strings.IndexByte(val, '|') < 0 && strings.IndexByte(val, '\n') < 0 {
				sb.WriteString(val)
			} else {
				start := 0
				for j := 0; j < len(val); j++ {
					switch val[j] {
					case '|':
						sb.WriteString(val[start:j])
						sb.WriteString(`\|`)
						start = j + 1
					case '\n':
						sb.WriteString(val[start:j])
						sb.WriteByte(' ')
						start = j + 1
					}
				}
				if start < len(val) {
					sb.WriteString(val[start:])
				}
			}
		}
		sb.WriteString(" |")
	}
	sb.WriteByte('\n')
}

func isPlainTextFormat(ext, mimeBase string) bool {
	if strings.HasPrefix(mimeBase, "text/") && mimeBase != "text/csv" && mimeBase != "text/tab-separated-values" && mimeBase != "text/html" {
		return true
	}
	switch ext {
	case ".md", ".markdown", ".txt", ".log", ".yaml", ".yml", ".toml", ".ini", ".cfg",
		".sql", ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs",
		".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".sh", ".bash", ".zsh", ".css", ".scss",
		".xml", ".svg":
		return true
	default:
		return false
	}
}
