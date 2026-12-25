package kb

import (
	"bytes"
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/xuri/excelize/v2"

	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

// --- Deterministic Numeric / Date / Currency / Clause Zero-Tampering Auditor ---

var (
	reAuditDate    = regexp.MustCompile(`\b\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?\b`)
	reAuditClause  = regexp.MustCompile(`(第[零一二三四五六七八九十百千0-9]+[条款章节]|§\s*\d+(?:\.\d+)*)`)
	reAuditPercent = regexp.MustCompile(`\d+(?:\.\d+)?\s*%`)
	reAuditMoney   = regexp.MustCompile(`[¥￥$€£]\s*\d[\d,]*(?:\.\d+)?(?:\s*[万亿千百kKmM])?|\d[\d,]*(?:\.\d+)?\s*(?:万元|亿元|元|美元|USD|RMB|CNY|万|亿)`)
	reAuditNumber  = regexp.MustCompile(`\b\d[\d,]*(?:\.\d+)?\b`)
	reAuditFDBURI  = regexp.MustCompile(`fdb://[^\s)]+`)
	reAuditHexHash = regexp.MustCompile(`\b[0-9a-fA-F]{16,64}\b`)
)

const maxTabularPreviewScanRows = 5000

// AuditNumericFidelity deterministically extracts amounts, percentages, dates, clause numbers,
// and significant numerals from rawText vs cleanedMD to detect LLM hallucination or silent omissions.
func AuditNumericFidelity(rawText, cleanedMD string) NumericAudit {
	// Strip citation footer before auditing so file UUIDs/timestamps don't pollute token counts.
	cleanedBody := cleanedMD
	if idx := strings.Index(cleanedBody, "\n---\n> 原件凭证："); idx >= 0 {
		cleanedBody = cleanedBody[:idx]
	}

	srcTokens := extractAuditTokens(rawText)
	clnTokens := extractAuditTokens(cleanedBody)

	var unmatched []string
	for norm, disp := range srcTokens {
		if _, ok := clnTokens[norm]; !ok {
			unmatched = append(unmatched, disp)
		}
	}
	var added []string
	for norm, disp := range clnTokens {
		if _, ok := srcTokens[norm]; !ok {
			added = append(added, disp)
		}
	}

	sortStrings(unmatched)
	sortStrings(added)

	var warnings []string
	if len(unmatched) > 0 {
		warnings = append(warnings, fmt.Sprintf("原件中有 %d 处数值/日期/条号未在精洗稿中匹配，请核对：%s",
			len(unmatched), strings.Join(limitSlice(unmatched, 6), "、")))
	}
	if len(added) > 0 {
		warnings = append(warnings, fmt.Sprintf("精洗稿中出现 %d 处原件未包含的新数值/日期，请防篡改核验：%s",
			len(added), strings.Join(limitSlice(added, 6), "、")))
	}

	passed := len(unmatched) == 0 && len(added) == 0
	if unmatched == nil {
		unmatched = []string{}
	}
	if added == nil {
		added = []string{}
	}
	if warnings == nil {
		warnings = []string{}
	}
	return NumericAudit{
		Passed:            passed,
		SourceTokenCount:  len(srcTokens),
		CleanedTokenCount: len(clnTokens),
		UnmatchedTokens:   unmatched,
		AddedTokens:       added,
		Warnings:          warnings,
	}
}

func extractAuditTokens(text string) map[string]string {
	tokens := make(map[string]string)
	if strings.TrimSpace(text) == "" {
		return tokens
	}
	// Strip fdb:// URIs and hex hashes so UUID digits don't trigger false alarms.
	sanitized := reAuditFDBURI.ReplaceAllString(text, " ")
	sanitized = reAuditHexHash.ReplaceAllString(sanitized, " ")

	add := func(norm, raw string) {
		if norm == "" {
			return
		}
		if _, exists := tokens[norm]; !exists {
			tokens[norm] = strings.TrimSpace(raw)
		}
	}

	for _, m := range reAuditDate.FindAllString(sanitized, -1) {
		if iso, ok := NormalizeDateString(m); ok {
			add("date:"+iso, m)
		} else {
			add("date:"+m, m)
		}
	}
	for _, m := range reAuditClause.FindAllString(sanitized, -1) {
		add("clause:"+strings.ReplaceAll(m, " ", ""), m)
	}
	for _, m := range reAuditPercent.FindAllString(sanitized, -1) {
		clean := strings.TrimSpace(strings.TrimSuffix(strings.ReplaceAll(m, " ", ""), "%"))
		if f, err := strconv.ParseFloat(clean, 64); err == nil {
			add("pct:"+strconv.FormatFloat(f, 'f', -1, 64), m)
		}
	}
	for _, m := range reAuditMoney.FindAllString(sanitized, -1) {
		if f, ok := ParseChineseCurrencyNumber(m); ok {
			add("amt:"+strconv.FormatFloat(f, 'f', -1, 64), m)
		}
	}
	// Also capture standalone significant numbers (>= 2 digits or decimals) not already captured as dates/amounts.
	// Strip already-captured dates to avoid double-counting YYYY/MM/DD digits.
	noDates := reAuditDate.ReplaceAllString(sanitized, " ")
	noDates = reAuditPercent.ReplaceAllString(noDates, " ")
	noDates = reAuditMoney.ReplaceAllString(noDates, " ")
	for _, m := range reAuditNumber.FindAllString(noDates, -1) {
		clean := strings.ReplaceAll(m, ",", "")
		if len(clean) < 2 && !strings.Contains(clean, ".") {
			continue
		}
		if f, err := strconv.ParseFloat(clean, 64); err == nil {
			add("num:"+strconv.FormatFloat(f, 'f', -1, 64), m)
		}
	}
	return tokens
}

// --- Stage 1 & 2 Tabular Extraction, Irregular Detection, & Deterministic Go Execution ---

type tabularSample struct {
	sheetName       string
	sheets          []string
	mergedCellCount int
	totalRows       int
	sampleRows      [][]string
}

func (s *VFSService) extractTabularSample(ctx context.Context, format string, data []byte, sheetName string, maxSample int) (tabularSample, error) {
	if format == "csv" || format == "tsv" {
		rows, total, err := readCSVRowsBounded(data, format == "tsv", maxSample, maxTabularPreviewScanRows)
		if err != nil {
			return tabularSample{}, err
		}
		return tabularSample{
			sheetName:  "Sheet1",
			sheets:     []string{"Sheet1"},
			totalRows:  total,
			sampleRows: rows,
		}, nil
	}

	if s.admission != nil {
		lease, err := s.admission.Acquire(ctx, memory.KindExcelize, 0)
		if err != nil {
			return tabularSample{}, err
		}
		defer lease.Release()
	}

	wb, err := excelize.OpenReader(bytes.NewReader(data), excelize.Options{
		UnzipSizeLimit:    ExcelUnzipSizeLimit,
		UnzipXMLSizeLimit: ExcelUnzipXMLSizeLimit,
		RawCellValue:      true,
	})
	if err != nil {
		return tabularSample{}, fmt.Errorf("kb: wash open xlsx: %w", err)
	}
	defer wb.Close()

	sheets := wb.GetSheetList()
	if len(sheets) == 0 {
		return tabularSample{sheets: []string{}}, nil
	}
	targetSheet := strings.TrimSpace(sheetName)
	if targetSheet == "" {
		targetSheet = sheets[0]
	} else {
		found := false
		for _, sh := range sheets {
			if sh == targetSheet {
				found = true
				break
			}
		}
		if !found {
			return tabularSample{}, fmt.Errorf("%w: %s", ErrSheetNotFound, targetSheet)
		}
	}

	merges, _ := wb.GetMergeCells(targetSheet)
	rowsIter, err := wb.Rows(targetSheet)
	if err != nil {
		return tabularSample{}, fmt.Errorf("kb: wash stream sheet %s: %w", targetSheet, err)
	}
	defer rowsIter.Close()

	sampleRows := make([][]string, 0, maxSample)
	rowIdx := 0
	for rowsIter.Next() {
		if rowIdx < maxSample {
			cols, cErr := rowsIter.Columns(excelize.Options{RawCellValue: true})
			if cErr != nil {
				return tabularSample{}, cErr
			}
			sampleRows = append(sampleRows, cols)
		}
		rowIdx++
		if rowIdx >= maxTabularPreviewScanRows {
			break
		}
	}
	if err := rowsIter.Error(); err != nil {
		return tabularSample{}, err
	}

	return tabularSample{
		sheetName:       targetSheet,
		sheets:          sheets,
		mergedCellCount: len(merges),
		totalRows:       rowIdx,
		sampleRows:      sampleRows,
	}, nil
}

func (s *VFSService) extractAllTabularRows(ctx context.Context, format string, data []byte, sheetName string, maxRows int) ([][]string, tabularSample, error) {
	if format == "csv" || format == "tsv" {
		rows, total, err := readCSVRows(data, format == "tsv", maxRows)
		if err != nil {
			return nil, tabularSample{}, err
		}
		return rows, tabularSample{
			sheetName: "Sheet1",
			sheets:    []string{"Sheet1"},
			totalRows: total,
		}, nil
	}

	if s.admission != nil {
		lease, err := s.admission.Acquire(ctx, memory.KindExcelize, 0)
		if err != nil {
			return nil, tabularSample{}, err
		}
		defer lease.Release()
	}

	wb, err := excelize.OpenReader(bytes.NewReader(data), excelize.Options{
		UnzipSizeLimit:    ExcelUnzipSizeLimit,
		UnzipXMLSizeLimit: ExcelUnzipXMLSizeLimit,
		RawCellValue:      true,
	})
	if err != nil {
		return nil, tabularSample{}, fmt.Errorf("kb: wash open xlsx: %w", err)
	}
	defer wb.Close()

	sheets := wb.GetSheetList()
	if len(sheets) == 0 {
		return nil, tabularSample{sheets: []string{}}, nil
	}
	targetSheet := strings.TrimSpace(sheetName)
	if targetSheet == "" {
		targetSheet = sheets[0]
	}
	merges, _ := wb.GetMergeCells(targetSheet)
	rowsIter, err := wb.Rows(targetSheet)
	if err != nil {
		return nil, tabularSample{}, err
	}
	defer rowsIter.Close()

	all := make([][]string, 0, 256)
	rowIdx := 0
	for rowsIter.Next() {
		if rowIdx%2048 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, tabularSample{}, err
			}
		}
		if rowIdx < maxRows {
			cols, cErr := rowsIter.Columns(excelize.Options{RawCellValue: true})
			if cErr != nil {
				return nil, tabularSample{}, cErr
			}
			all = append(all, cols)
		}
		rowIdx++
	}
	if err := rowsIter.Error(); err != nil {
		return nil, tabularSample{}, err
	}
	return all, tabularSample{
		sheetName:       targetSheet,
		sheets:          sheets,
		mergedCellCount: len(merges),
		totalRows:       rowIdx,
	}, nil
}

func readCSVRows(data []byte, isTSV bool, limit int) ([][]string, int, error) {
	return readCSVRowsBounded(data, isTSV, limit, 0)
}

func readCSVRowsBounded(data []byte, isTSV bool, limit, maxScan int) ([][]string, int, error) {
	// Strip UTF-8 BOM if present.
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	r := csv.NewReader(bytes.NewReader(data))
	r.FieldsPerRecord = -1
	r.LazyQuotes = true
	if isTSV {
		r.Comma = '\t'
	}
	rows := make([][]string, 0, min(limit, 64))
	total := 0
	for {
		rec, err := r.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, 0, fmt.Errorf("kb: parse csv: %w", err)
		}
		if total < limit {
			rows = append(rows, rec)
		}
		total++
		if maxScan > 0 && total >= maxScan {
			break
		}
	}
	return rows, total, nil
}

// isFormulaInjectionCell reports whether a cell value starts with a spreadsheet formula trigger
// (=, +, -, @, \t, \r after optional leading whitespace) excluding plain signed numbers like "-12.5".
func isFormulaInjectionCell(raw string) bool {
	if raw == "" {
		return false
	}
	if raw[0] == '\t' || raw[0] == '\r' {
		return true
	}
	trimmed := strings.TrimLeftFunc(raw, unicode.IsSpace)
	if trimmed == "" {
		return false
	}
	switch trimmed[0] {
	case '=', '@':
		return true
	case '+', '-':
		if _, ok := ParseChineseCurrencyNumber(trimmed); ok {
			return false
		}
		return true
	default:
		return false
	}
}

func countFormulaInjectionCells(rows [][]string) int {
	n := 0
	for _, row := range rows {
		for _, cell := range row {
			if isFormulaInjectionCell(cell) {
				n++
			}
		}
	}
	return n
}

// InferTableWashPlanDeterministic analyzes only the first <=20 sample rows + merge-cell statistics
// to produce a deterministic TableWashPlan (including automatic irregular-sheet detection -> summary_card).
func InferTableWashPlanDeterministic(tableName string, sample tabularSample) TableWashPlan {
	plan := TableWashPlan{
		SheetName:          sample.sheetName,
		Sheets:             sample.sheets,
		TableName:          tableName,
		RecommendedMode:    WashModeTable,
		MergedCellCount:    sample.mergedCellCount,
		TotalRowsEstimate:  sample.totalRows,
		ExcludeSummaryRows: true,
		SkipRows:           []int{},
		Columns:            []TableWashColumnPlan{},
		SampleBefore:       sample.sampleRows,
		SampleAfter:        []map[string]any{},
	}
	if len(sample.sampleRows) == 0 {
		plan.RecommendedMode = WashModeSummaryCard
		plan.IrregularReason = "工作表为空或不包含有效二维数据行，推荐生成说明摘要卡"
		return plan
	}

	// Detect header row: choose the earliest row in first 8 rows with the highest count of non-empty text cells (>=2).
	bestHeaderIdx := 0
	bestScore := -1
	scanLimit := min(len(sample.sampleRows), 8)
	for i := 0; i < scanLimit; i++ {
		nonEmpty := 0
		textCells := 0
		for _, cell := range sample.sampleRows[i] {
			v := strings.TrimSpace(cell)
			if v == "" {
				continue
			}
			nonEmpty++
			if _, isNum := ParseChineseCurrencyNumber(v); !isNum {
				textCells++
			}
		}
		if nonEmpty >= 2 {
			score := nonEmpty*3 + textCells*2
			// Penalize title banner rows (only 1 non-empty cell, already filtered by nonEmpty>=2).
			if score > bestScore {
				bestScore = score
				bestHeaderIdx = i
			}
		}
	}

	plan.HeaderRowIndex = bestHeaderIdx
	for i := 0; i < bestHeaderIdx; i++ {
		plan.SkipRows = append(plan.SkipRows, i)
	}

	// Count actual data rows and summary/total rows in the extracted sample so TotalRowsEstimate
	// reflects true data rows (excluding header, leading skip rows, blank rows, and summary rows)
	// and DroppedSummaryRows accurately reports whether any summary/total rows were detected.
	sampleDataRows := 0
	sampleSummaryRows := 0
	for i := bestHeaderIdx + 1; i < len(sample.sampleRows); i++ {
		if countNonEmptyCells(sample.sampleRows[i]) == 0 {
			continue
		}
		if isSummaryRow(sample.sampleRows[i]) {
			sampleSummaryRows++
			continue
		}
		sampleDataRows++
	}
	plan.DroppedSummaryRows = sampleSummaryRows
	if sample.totalRows <= len(sample.sampleRows) {
		plan.TotalRowsEstimate = sampleDataRows
	} else {
		est := sample.totalRows - (bestHeaderIdx + 1) - sampleSummaryRows
		if est < sampleDataRows {
			est = sampleDataRows
		}
		plan.TotalRowsEstimate = est
	}

	headerRow := sample.sampleRows[bestHeaderIdx]
	maxCols := len(headerRow)
	for i := bestHeaderIdx + 1; i < len(sample.sampleRows); i++ {
		if len(sample.sampleRows[i]) > maxCols {
			maxCols = len(sample.sampleRows[i])
		}
	}

	// Irregular sheet detection (ADR-0007 §2.2 #3):
	// Heavy merged cells (>= 5, or >= 3 merges on a small sheet) or erratic column widths -> route to summary_card.
	irregular := false
	if sample.mergedCellCount >= 5 {
		irregular = true
		plan.IrregularReason = fmt.Sprintf("检测到 %d 处合并单元格（疑似复杂财务/审批异形表），推荐洗出核心指标摘要卡而非硬塞脏多维表", sample.mergedCellCount)
	} else if maxCols <= 1 {
		irregular = true
		plan.IrregularReason = "检测到单列非二维布局，推荐洗出结构化 Markdown 摘要卡"
	} else if sample.mergedCellCount >= 3 && sample.totalRows <= 25 {
		// Check whether most data rows have fewer than half the header columns filled.
		sparseRows := 0
		dataRows := 0
		for i := bestHeaderIdx + 1; i < len(sample.sampleRows); i++ {
			nonEmpty := countNonEmptyCells(sample.sampleRows[i])
			if nonEmpty == 0 {
				continue
			}
			dataRows++
			if nonEmpty*2 < maxCols {
				sparseRows++
			}
		}
		if dataRows > 0 && sparseRows*2 >= dataRows {
			irregular = true
			plan.IrregularReason = fmt.Sprintf("检测到 %d 处合并单元格且行列稀疏不齐，判定为异形报表，推荐洗出摘要卡", sample.mergedCellCount)
		}
	}
	if irregular {
		plan.RecommendedMode = WashModeSummaryCard
	}

	// Build column plans + infer field_type & normalizer from data sample rows.
	usedKeys := make(map[string]int)
	for colIdx := 0; colIdx < maxCols; colIdx++ {
		colName := ""
		if colIdx < len(headerRow) {
			colName = strings.TrimSpace(headerRow[colIdx])
		}
		if colName == "" {
			// Check if any data exists in this column; skip completely empty trailing columns.
			hasData := false
			for r := bestHeaderIdx + 1; r < len(sample.sampleRows); r++ {
				if colIdx < len(sample.sampleRows[r]) && strings.TrimSpace(sample.sampleRows[r][colIdx]) != "" {
					hasData = true
					break
				}
			}
			if !hasData {
				continue
			}
			colName = fmt.Sprintf("列_%d", colIdx+1)
		}

		// Collect sample values for type inference (excluding summary rows).
		var vals []string
		for r := bestHeaderIdx + 1; r < len(sample.sampleRows); r++ {
			if isSummaryRow(sample.sampleRows[r]) {
				continue
			}
			if colIdx < len(sample.sampleRows[r]) {
				if v := strings.TrimSpace(sample.sampleRows[r][colIdx]); v != "" {
					vals = append(vals, v)
				}
			}
		}

		fieldType, normalizer := inferColumnTypeAndNormalizer(colName, vals)
		key := makeSafeFieldKey(colName, colIdx, usedKeys)
		plan.Columns = append(plan.Columns, TableWashColumnPlan{
			SourceIdx:  colIdx,
			Key:        key,
			Name:       colName,
			FieldType:  fieldType,
			Normalizer: normalizer,
		})
	}

	return plan
}

// PreviewTableWashRows runs ExecuteTableWashPlan on sample rows and returns up to limit preview rows.
func PreviewTableWashRows(sampleRows [][]string, plan TableWashPlan, limit int) []map[string]any {
	rows, _ := ExecuteTableWashPlan(sampleRows, plan)
	if limit > 0 && len(rows) > limit {
		return rows[:limit]
	}
	return rows
}

// ExecuteTableWashPlan executes a confirmed TableWashPlan deterministically in Go across
// all spreadsheet rows: skips title/skip rows, filters summary rows (合计/总计/小计/Total),
// and applies per-column deterministic normalizers (e.g. "12.5万" -> 125000, ISO dates, percents).
func ExecuteTableWashPlan(allRows [][]string, plan TableWashPlan) (normalized []map[string]any, skipped int) {
	skipSet := make(map[int]struct{}, len(plan.SkipRows)+1)
	for _, r := range plan.SkipRows {
		skipSet[r] = struct{}{}
	}
	skipSet[plan.HeaderRowIndex] = struct{}{}

	normalized = make([]map[string]any, 0, len(allRows))
	for idx, rawRow := range allRows {
		if idx <= plan.HeaderRowIndex {
			skipped++
			continue
		}
		if _, shouldSkip := skipSet[idx]; shouldSkip {
			skipped++
			continue
		}
		if countNonEmptyCells(rawRow) == 0 {
			skipped++
			continue
		}
		if plan.ExcludeSummaryRows && isSummaryRow(rawRow) {
			skipped++
			continue
		}

		record := make(map[string]any, len(plan.Columns))
		nonEmptyOut := 0
		for _, col := range plan.Columns {
			rawVal := ""
			if col.SourceIdx >= 0 && col.SourceIdx < len(rawRow) {
				rawVal = rawRow[col.SourceIdx]
			}
			val := applyCellNormalizer(rawVal, col.Normalizer, col.FieldType)
			if val != nil && val != "" {
				nonEmptyOut++
			}
			record[col.Key] = val
		}
		if nonEmptyOut == 0 {
			skipped++
			continue
		}
		normalized = append(normalized, record)
	}
	return normalized, skipped
}

func isSummaryRow(row []string) bool {
	if len(row) == 0 {
		return false
	}
	for i := 0; i < min(len(row), 3); i++ {
		cell := strings.ToLower(strings.TrimSpace(row[i]))
		if cell == "" {
			continue
		}
		for _, kw := range []string{"合计", "总计", "小计", "汇总", "总和", "total", "subtotal", "grand total", "sum:"} {
			if cell == kw || strings.HasPrefix(cell, kw+" ") || strings.HasPrefix(cell, kw+"：") || strings.HasPrefix(cell, kw+":") {
				return true
			}
		}
	}
	return false
}

func applyCellNormalizer(raw, normalizer, fieldType string) any {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil
	}
	norm := strings.ToLower(strings.TrimSpace(normalizer))
	if norm == "" || norm == NormalizerNone {
		switch fieldType {
		case "currency":
			norm = NormalizerCNCurrency
		case "number":
			norm = NormalizerNumber
		case "percent":
			norm = NormalizerPercent
		case "date":
			norm = NormalizerISODate
		case "checkbox":
			norm = NormalizerBoolean
		default:
			norm = NormalizerTrim
		}
	}

	switch norm {
	case NormalizerCNCurrency:
		if v, ok := ParseChineseCurrencyNumber(s); ok {
			return v
		}
		return s
	case NormalizerNumber:
		if v, ok := ParseChineseCurrencyNumber(s); ok {
			return v
		}
		return s
	case NormalizerPercent:
		clean := strings.TrimSpace(strings.TrimSuffix(s, "%"))
		clean = strings.ReplaceAll(clean, ",", "")
		if f, err := strconv.ParseFloat(clean, 64); err == nil {
			return f
		}
		return s
	case NormalizerISODate:
		if iso, ok := NormalizeDateString(s); ok {
			return iso
		}
		return s
	case NormalizerBoolean:
		switch strings.ToLower(s) {
		case "true", "yes", "y", "1", "是", "对", "✓", "✔", "已确认":
			return true
		case "false", "no", "n", "0", "否", "错", "✗", "未确认":
			return false
		default:
			return false
		}
	default:
		return s
	}
}

// ParseChineseCurrencyNumber deterministically converts formatted numbers and Chinese/English
// unit shorthands into exact float64 values:
//
//	"12.5万" -> 125000, "¥1,280.50元" -> 1280.5, "3.2亿" -> 320000000, "$1.5k" -> 1500.
func ParseChineseCurrencyNumber(raw string) (float64, bool) {
	clean := strings.TrimSpace(raw)
	if clean == "" {
		return 0, false
	}
	// Strip currency prefixes carefully preserving original case for Chinese units.
	for _, prefix := range []string{"RMB", "CNY", "USD", "rmb", "cny", "usd", "¥", "￥", "$", "€", "£"} {
		clean = strings.TrimPrefix(clean, prefix)
		clean = strings.TrimSpace(clean)
	}
	clean = strings.ReplaceAll(clean, ",", "")
	clean = strings.ReplaceAll(clean, " ", "")
	clean = strings.TrimSuffix(clean, "人民币")
	clean = strings.TrimSuffix(clean, "美元")
	clean = strings.TrimSuffix(clean, "元")

	multiplier := 1.0
	switch {
	case strings.HasSuffix(clean, "亿"):
		multiplier = 100000000
		clean = strings.TrimSuffix(clean, "亿")
	case strings.HasSuffix(clean, "万"):
		multiplier = 10000
		clean = strings.TrimSuffix(clean, "万")
	case strings.HasSuffix(clean, "千"):
		multiplier = 1000
		clean = strings.TrimSuffix(clean, "千")
	case strings.HasSuffix(strings.ToLower(clean), "k"):
		multiplier = 1000
		clean = clean[:len(clean)-1]
	case strings.HasSuffix(strings.ToLower(clean), "m"):
		multiplier = 1000000
		clean = clean[:len(clean)-1]
	}

	if clean == "" {
		return 0, false
	}
	f, err := strconv.ParseFloat(clean, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	val := f * multiplier
	// Avoid floating point noise like 12.5 * 10000 = 125000.00000000001
	rounded := math.Round(val*1e6) / 1e6
	return rounded, true
}

var reCNDate = regexp.MustCompile(`^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$`)

// NormalizeDateString converts common CN/ISO/slash/Excel-serial dates to "YYYY-MM-DD".
func NormalizeDateString(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	if m := reCNDate.FindStringSubmatch(s); len(m) == 4 {
		y, _ := strconv.Atoi(m[1])
		mo, _ := strconv.Atoi(m[2])
		d, _ := strconv.Atoi(m[3])
		if y >= 1900 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 {
			return fmt.Sprintf("%04d-%02d-%02d", y, mo, d), true
		}
	}
	for _, layout := range []string{time.RFC3339, "2006-01-02 15:04:05", "2006/01/02 15:04:05", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.Format("2006-01-02"), true
		}
	}
	// Excel serial date number (e.g., 46023 -> 2026-01-01).
	if f, err := strconv.ParseFloat(s, 64); err == nil && f >= 30000 && f <= 70000 {
		if t, xErr := excelize.ExcelDateToTime(f, false); xErr == nil {
			return t.UTC().Format("2006-01-02"), true
		}
	}
	return "", false
}

func inferColumnTypeAndNormalizer(colName string, sampleVals []string) (string, string) {
	lowerName := strings.ToLower(colName)
	isCurrencyHint := strings.Contains(colName, "金额") || strings.Contains(colName, "单价") ||
		strings.Contains(colName, "价格") || strings.Contains(colName, "报价") ||
		strings.Contains(colName, "费用") || strings.Contains(colName, "预算") ||
		strings.Contains(lowerName, "price") || strings.Contains(lowerName, "amount") ||
		strings.Contains(lowerName, "cost") || strings.Contains(lowerName, "revenue")
	isDateHint := strings.Contains(colName, "日期") || strings.Contains(colName, "时间") ||
		strings.Contains(lowerName, "date")
	isPercentHint := strings.Contains(colName, "率") || strings.Contains(colName, "折扣") ||
		strings.Contains(colName, "占比") || strings.Contains(lowerName, "rate") || strings.Contains(lowerName, "pct")

	if len(sampleVals) == 0 {
		if isCurrencyHint {
			return "currency", NormalizerCNCurrency
		}
		if isDateHint {
			return "date", NormalizerISODate
		}
		if isPercentHint {
			return "percent", NormalizerPercent
		}
		return "text", NormalizerTrim
	}

	var numHits, currHits, pctHits, dateHits, boolHits int
	for _, v := range sampleVals {
		if strings.HasSuffix(v, "%") {
			pctHits++
			continue
		}
		if _, ok := NormalizeDateString(v); ok && (isDateHint || strings.ContainsAny(v, "-/.年")) {
			dateHits++
			continue
		}
		lv := strings.ToLower(v)
		if lv == "true" || lv == "false" || lv == "是" || lv == "否" || lv == "yes" || lv == "no" {
			boolHits++
			continue
		}
		if _, ok := ParseChineseCurrencyNumber(v); ok {
			numHits++
			if strings.ContainsAny(v, "¥￥$€£万亿元千") || isCurrencyHint {
				currHits++
			}
		}
	}

	n := len(sampleVals)
	threshold := (n*7 + 9) / 10 // >= 70%
	if pctHits >= threshold {
		return "percent", NormalizerPercent
	}
	if dateHits >= threshold {
		return "date", NormalizerISODate
	}
	if boolHits >= threshold {
		return "checkbox", NormalizerBoolean
	}
	if currHits >= threshold || (numHits >= threshold && isCurrencyHint) {
		return "currency", NormalizerCNCurrency
	}
	if numHits >= threshold {
		return "number", NormalizerNumber
	}
	return "text", NormalizerTrim
}

func makeSafeFieldKey(name string, colIdx int, used map[string]int) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else if r == '_' || r == '-' || unicode.IsSpace(r) {
			if b.Len() > 0 && b.String()[b.Len()-1] != '_' {
				b.WriteByte('_')
			}
		}
	}
	key := strings.Trim(b.String(), "_")
	if key == "" || (key[0] >= '0' && key[0] <= '9') {
		key = fmt.Sprintf("col_%d", colIdx+1)
	}
	if len(key) > 48 {
		key = key[:48]
	}
	if cnt, exists := used[key]; exists {
		used[key] = cnt + 1
		key = fmt.Sprintf("%s_%d", key, cnt+1)
	} else {
		used[key] = 1
	}
	return key
}
