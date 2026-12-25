package tables

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/xuri/excelize/v2"
)

const (
	maxCSVImportBytes    = 128 << 20 // 128 MiB
	maxCSVImportRows     = 1_000_000
	xlsxUnzipSizeLimit   = 256 << 20 // 256 MiB ZIP bomb guard
	xlsxUnzipXMLMaxBytes = 16 << 20  // 16 MiB XML bomb guard
)

// ExportCSV streams a table's active records to w as RFC 4180 CSV.
// When canViewSensitive is false, columns marked sensitive=true are completely omitted.
func (s *Store) ExportCSV(ctx context.Context, tableID string, canViewSensitive bool, w io.Writer) error {
	if s.pooled == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if w == nil {
		return fmt.Errorf("%w: output writer is nil", ErrInvalid)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return err
	}

	govPol, principal, err := s.resolveGovernance(ctx, schema)
	if err != nil {
		return err
	}

	visibleFields := make([]Field, 0, len(schema.Fields))
	for _, f := range schema.Fields {
		if f.Sensitive && !canViewSensitive {
			continue
		}
		visibleFields = append(visibleFields, f)
	}
	visibleFields = filterExportFieldsByPSP(govPol, principal, visibleFields)

	cw := csv.NewWriter(w)
	headers := make([]string, 0, len(visibleFields)+1)
	headers = append(headers, "#")
	for _, fld := range visibleFields {
		headers = append(headers, escapeSpreadsheetFormula(fld.FieldKey))
	}
	if err := cw.Write(headers); err != nil {
		return fmt.Errorf("write csv header: %w", err)
	}

	var (
		hasCursor      bool
		lastAutoNumber int64
	)
	for {
		qIn := QueryRecordsInput{
			Limit:            exportBatchSize,
			CanViewSensitive: canViewSensitive,
			SkipTotal:        true,
			Sorts:            []QuerySort{{Field: "auto_number", Desc: false}},
		}
		if hasCursor {
			qIn.Filters = []QueryFilter{{Field: "auto_number", Op: "gt", Value: lastAutoNumber}}
		}
		res, err := s.QueryRecords(ctx, schema.Table.ID, qIn)
		if err != nil {
			return err
		}
		if len(res.Items) == 0 {
			break
		}

		for _, rec := range res.Items {
			row := make([]string, 0, len(visibleFields)+1)
			row = append(row, strconv.FormatInt(rec.AutoNumber, 10))
			for _, fld := range visibleFields {
				var raw any
				if fld.Type == FieldTypeAutoNumber {
					raw = rec.AutoNumber
				} else if IsComputedFieldType(fld.Type) {
					raw = rec.Computed[fld.FieldKey]
				} else {
					raw = rec.Data[fld.FieldKey]
				}
				row = append(row, formatCellForCSV(fld, raw))
			}
			if err := cw.Write(row); err != nil {
				return fmt.Errorf("write csv row: %w", err)
			}
		}

		lastAutoNumber = res.Items[len(res.Items)-1].AutoNumber
		hasCursor = true
		if len(res.Items) < exportBatchSize || res.NextCursor == "" {
			break
		}
	}

	cw.Flush()
	if err := cw.Error(); err != nil {
		return fmt.Errorf("flush csv writer: %w", err)
	}
	return nil
}

func formatCellForCSV(f Field, raw any) string {
	val := formatCellForXLSX(f, raw)
	if val == nil {
		return ""
	}
	switch v := val.(type) {
	case string:
		return escapeSpreadsheetFormula(v)
	case int, int64, float64, bool:
		return fmt.Sprintf("%v", v)
	default:
		return escapeSpreadsheetFormula(fmt.Sprintf("%v", v))
	}
}

// ImportRowError describes a structured cell-level validation or parse error during import.
type ImportRowError struct {
	Row      int    `json:"row"`
	Column   string `json:"column,omitempty"`
	FieldKey string `json:"field_key,omitempty"`
	RawValue string `json:"raw_value,omitempty"`
	Message  string `json:"message"`
}

// ImportPreviewResult is returned by PreviewImport for the 2-step CSV/TSV/XLSX import wizard.
type ImportPreviewResult struct {
	Format           string              `json:"format"`
	SheetNames       []string            `json:"sheet_names,omitempty"`
	SelectedSheet    string              `json:"selected_sheet,omitempty"`
	Headers          []string            `json:"headers"`
	TotalRows        int                 `json:"total_rows"`
	SuggestedMapping map[string]string   `json:"suggested_mapping"`
	SampleRows       []map[string]string `json:"sample_rows"`
	Warnings         []ImportRowError    `json:"warnings"`
}

// ImportCommitInput configures CommitImport for CSV, TSV, or XLSX files with custom mapping.
type ImportCommitInput struct {
	Format          string            // csv | xlsx
	RawBytes        []byte            // raw CSV/TSV or XLSX bytes
	SheetName       string            // optional XLSX worksheet name
	ColumnMapping   map[string]string // source header -> target field_key (empty value skips column)
	UpsertKeyField  string            // optional field_key to match existing records for upsert
	SkipInvalidRows bool              // skip rows with cell coercion errors instead of partially filling
	StageOnly       bool              // when true, return a BatchProposal without committing
}

// ImportCSVResult summarizes the result of importing CSV/XLSX rows into a table.
type ImportCSVResult struct {
	BatchID          string           `json:"batch_id"`
	Inserted         int              `json:"inserted"`
	Updated          int              `json:"updated"`
	Skipped          int              `json:"skipped"`
	MatchedColumns   []string         `json:"matched_columns"`
	UnmatchedColumns []string         `json:"unmatched_columns"`
	RecordIDs        []string         `json:"record_ids"`
	Errors           []string         `json:"errors,omitempty"`
	RowErrors        []ImportRowError `json:"row_errors,omitempty"`
	StagedProposal   *BatchProposal   `json:"staged_proposal,omitempty"`
}

// ImportCSV parses CSV data from r, maps headers to table fields by field_key or field name,
// coerces typed values, and commits them via CommitBatch (with revisions and formula recalc).
func (s *Store) ImportCSV(ctx context.Context, tableID string, actor Actor, r io.Reader) (ImportCSVResult, error) {
	if s.pooled == nil {
		return ImportCSVResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if r == nil {
		return ImportCSVResult{}, fmt.Errorf("%w: csv reader is nil", ErrInvalid)
	}
	rawBytes, err := io.ReadAll(io.LimitReader(r, maxCSVImportBytes+1))
	if err != nil {
		return ImportCSVResult{}, fmt.Errorf("%w: read csv: %v", ErrInvalid, err)
	}
	if len(rawBytes) > maxCSVImportBytes {
		return ImportCSVResult{}, fmt.Errorf("%w: csv exceeds max %d bytes", ErrInvalid, maxCSVImportBytes)
	}
	return s.CommitImport(ctx, tableID, actor, ImportCommitInput{
		Format:   "csv",
		RawBytes: rawBytes,
	})
}

// PreviewImport parses CSV/TSV or XLSX bytes, suggests header-to-field mappings, previews the first 5 rows,
// and runs cell coercion checks to surface structured warnings before committing.
func (s *Store) PreviewImport(
	ctx context.Context,
	tableID string,
	format string,
	rawBytes []byte,
	sheetName string,
) (ImportPreviewResult, error) {
	if s.pooled == nil {
		return ImportPreviewResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if len(rawBytes) == 0 {
		return ImportPreviewResult{}, fmt.Errorf("%w: empty import payload", ErrInvalid)
	}
	if len(rawBytes) > maxCSVImportBytes {
		return ImportPreviewResult{}, fmt.Errorf("%w: import file exceeds %d bytes limit", ErrInvalid, maxCSVImportBytes)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return ImportPreviewResult{}, err
	}

	parsed, err := parseTabularImport(format, rawBytes, sheetName)
	if err != nil {
		return ImportPreviewResult{}, err
	}

	suggested := suggestHeaderMapping(parsed.headers, schema.Fields)
	fieldByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldByKey[f.FieldKey] = f
	}

	sampleLimit := 5
	if len(parsed.rows) < sampleLimit {
		sampleLimit = len(parsed.rows)
	}
	sampleRows := make([]map[string]string, 0, sampleLimit)
	for i := 0; i < sampleLimit; i++ {
		rec := parsed.rows[i]
		rowMap := make(map[string]string, len(parsed.headers))
		for colIdx, hdr := range parsed.headers {
			if colIdx < len(rec) {
				rowMap[hdr] = strings.TrimSpace(rec[colIdx])
			} else {
				rowMap[hdr] = ""
			}
		}
		sampleRows = append(sampleRows, rowMap)
	}

	warnings := make([]ImportRowError, 0)
	const maxPreviewWarnings = 50
	for rowIdx, rec := range parsed.rows {
		if len(warnings) >= maxPreviewWarnings {
			break
		}
		for colIdx, hdr := range parsed.headers {
			if colIdx >= len(rec) {
				continue
			}
			val := strings.TrimSpace(rec[colIdx])
			if val == "" {
				continue
			}
			targetKey := suggested[hdr]
			if targetKey == "" {
				continue
			}
			fld, ok := fieldByKey[targetKey]
			if !ok {
				continue
			}
			if _, cErr := coerceCSVCell(fld, val); cErr != nil {
				warnings = append(warnings, ImportRowError{
					Row:      rowIdx + 2,
					Column:   hdr,
					FieldKey: fld.FieldKey,
					RawValue: val,
					Message:  cErr.Error(),
				})
				if len(warnings) >= maxPreviewWarnings {
					break
				}
			}
		}
	}

	return ImportPreviewResult{
		Format:           parsed.format,
		SheetNames:       parsed.sheetNames,
		SelectedSheet:    parsed.selectedSheet,
		Headers:          parsed.headers,
		TotalRows:        len(parsed.rows),
		SuggestedMapping: suggested,
		SampleRows:       sampleRows,
		Warnings:         warnings,
	}, nil
}

// CommitImport imports CSV/TSV/XLSX rows using either caller-provided ColumnMapping or automatic
// header-to-field matching, with optional upsert_key_field matching and stage_only proposal mode.
func (s *Store) CommitImport(
	ctx context.Context,
	tableID string,
	actor Actor,
	in ImportCommitInput,
) (ImportCSVResult, error) {
	if s.pooled == nil {
		return ImportCSVResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	if len(in.RawBytes) == 0 {
		return ImportCSVResult{}, fmt.Errorf("%w: empty import payload", ErrInvalid)
	}
	if len(in.RawBytes) > maxCSVImportBytes {
		return ImportCSVResult{}, fmt.Errorf("%w: import file exceeds %d bytes limit", ErrInvalid, maxCSVImportBytes)
	}

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return ImportCSVResult{}, err
	}

	parsed, err := parseTabularImport(in.Format, in.RawBytes, in.SheetName)
	if err != nil {
		return ImportCSVResult{}, err
	}
	if len(parsed.rows) > maxCSVImportRows {
		return ImportCSVResult{}, fmt.Errorf("%w: import exceeds max %d rows per batch", ErrInvalid, maxCSVImportRows)
	}

	writableByKey := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		if f.Type == FieldTypeAutoNumber || IsComputedFieldType(f.Type) {
			continue
		}
		writableByKey[f.FieldKey] = f
	}

	mapping := in.ColumnMapping
	if len(mapping) == 0 {
		mapping = suggestHeaderMapping(parsed.headers, schema.Fields)
	}

	colField := make([]*Field, len(parsed.headers))
	recordIDCol := -1
	matchedSet := make(map[string]struct{})
	matchedCols := make([]string, 0, len(parsed.headers))
	unmatchedCols := make([]string, 0)

	for i, rawH := range parsed.headers {
		h := strings.TrimSpace(rawH)
		hl := strings.ToLower(h)
		if hl == "" || hl == "#" {
			continue
		}
		if hl == "record_id" || hl == "id" {
			if mappedKey, hasExplicit := mapping[h]; !hasExplicit || mappedKey == "" {
				recordIDCol = i
				continue
			}
		}
		targetKey := strings.TrimSpace(mapping[h])
		if targetKey == "" {
			if len(in.ColumnMapping) == 0 {
				unmatchedCols = append(unmatchedCols, h)
			}
			continue
		}
		fld, ok := writableByKey[targetKey]
		if !ok {
			unmatchedCols = append(unmatchedCols, h)
			continue
		}
		fc := fld
		colField[i] = &fc
		if _, seen := matchedSet[fld.FieldKey]; !seen {
			matchedSet[fld.FieldKey] = struct{}{}
			matchedCols = append(matchedCols, fld.FieldKey)
		}
	}

	if len(matchedCols) == 0 {
		return ImportCSVResult{}, fmt.Errorf("%w: no headers matched any writable field on table %q", ErrInvalid, schema.Table.Slug)
	}

	upsertKey := strings.TrimSpace(in.UpsertKeyField)
	if upsertKey != "" {
		if _, ok := writableByKey[upsertKey]; !ok {
			return ImportCSVResult{}, fmt.Errorf("%w: unknown upsert_key_field %q", ErrInvalid, upsertKey)
		}
	}

	var rows []BatchRowInput
	var errMsgs []string
	var rowErrors []ImportRowError
	skipped := 0

	for rowIdx, rec := range parsed.rows {
		rowNum := rowIdx + 2
		data := make(map[string]any, len(matchedCols))
		var recID string
		nonEmpty := false
		rowHadErr := false

		for i, cell := range rec {
			if i >= len(parsed.headers) {
				break
			}
			trimmed := strings.TrimSpace(cell)
			if i == recordIDCol && trimmed != "" {
				recID = trimmed
				continue
			}
			fld := colField[i]
			if fld == nil || trimmed == "" {
				continue
			}
			nonEmpty = true
			coerced, cErr := coerceCSVCell(*fld, trimmed)
			if cErr != nil {
				rowHadErr = true
				msg := fmt.Sprintf("row %d column %s: %v", rowNum, fld.FieldKey, cErr)
				errMsgs = append(errMsgs, msg)
				rowErrors = append(rowErrors, ImportRowError{
					Row:      rowNum,
					Column:   parsed.headers[i],
					FieldKey: fld.FieldKey,
					RawValue: trimmed,
					Message:  cErr.Error(),
				})
				continue
			}
			data[fld.FieldKey] = coerced
		}
		if !nonEmpty || (in.SkipInvalidRows && rowHadErr) {
			skipped++
			continue
		}
		rows = append(rows, BatchRowInput{
			RecordID: recID,
			Data:     data,
		})
	}

	// Push down UpsertKeyField lookups in bounded 1,000-key SQL ANY($2) batches (never preload full table).
	if upsertKey != "" && len(rows) > 0 {
		rawKeys := make([]string, 0, len(rows))
		for _, r := range rows {
			if r.RecordID != "" {
				continue
			}
			if rawVal, exists := r.Data[upsertKey]; exists {
				if k := strings.TrimSpace(toStringVal(rawVal)); k != "" {
					rawKeys = append(rawKeys, k)
				}
			}
		}
		matchedByKey, err := s.resolveUpsertKeyMatches(ctx, schema, upsertKey, rawKeys)
		if err != nil {
			return ImportCSVResult{}, err
		}
		for i := range rows {
			if rows[i].RecordID != "" {
				continue
			}
			if rawVal, exists := rows[i].Data[upsertKey]; exists {
				if norm := strings.ToLower(strings.TrimSpace(toStringVal(rawVal))); norm != "" {
					if matchedID, found := matchedByKey[norm]; found {
						rows[i].RecordID = matchedID
					}
				}
			}
		}
	}

	if len(rows) == 0 {
		return ImportCSVResult{
			Skipped:          skipped,
			MatchedColumns:   matchedCols,
			UnmatchedColumns: unmatchedCols,
			RecordIDs:        []string{},
			Errors:           errMsgs,
			RowErrors:        rowErrors,
		}, nil
	}

	if strings.TrimSpace(actor.Type) == "" {
		actor.Type = ActorImport
	}

	if in.StageOnly {
		prop, err := s.ProposeUpsertBatch(ctx, schema.Table.ID, actor, rows)
		if err != nil {
			return ImportCSVResult{}, err
		}
		return ImportCSVResult{
			BatchID:          prop.ProposalID,
			Inserted:         prop.Summary.InsertCount,
			Updated:          prop.Summary.UpdateCount,
			Skipped:          skipped,
			MatchedColumns:   matchedCols,
			UnmatchedColumns: unmatchedCols,
			RecordIDs:        []string{},
			Errors:           errMsgs,
			RowErrors:        rowErrors,
			StagedProposal:   &prop,
		}, nil
	}

	commitRes, err := s.commitImportCopyFrom(ctx, schema, actor, rows)
	if err != nil {
		return ImportCSVResult{}, err
	}
	return ImportCSVResult{
		BatchID:          commitRes.BatchID,
		Inserted:         commitRes.Inserted,
		Updated:          commitRes.Updated,
		Skipped:          skipped,
		MatchedColumns:   matchedCols,
		UnmatchedColumns: unmatchedCols,
		RecordIDs:        commitRes.RecordIDs,
		Errors:           errMsgs,
		RowErrors:        rowErrors,
	}, nil
}

type parsedTabularData struct {
	format        string
	sheetNames    []string
	selectedSheet string
	headers       []string
	rows          [][]string
}

func parseTabularImport(format string, rawBytes []byte, sheetName string) (parsedTabularData, error) {
	fmtNorm := strings.ToLower(strings.TrimSpace(format))
	// Auto-detect XLSX by ZIP magic header PK\x03\x04 when format omitted.
	if fmtNorm == "" {
		if len(rawBytes) >= 4 && rawBytes[0] == 'P' && rawBytes[1] == 'K' && rawBytes[2] == 0x03 && rawBytes[3] == 0x04 {
			fmtNorm = "xlsx"
		} else {
			fmtNorm = "csv"
		}
	}

	if fmtNorm == "xlsx" {
		f, err := excelize.OpenReader(bytes.NewReader(rawBytes), excelize.Options{
			UnzipSizeLimit:    xlsxUnzipSizeLimit,
			UnzipXMLSizeLimit: xlsxUnzipXMLMaxBytes,
		})
		if err != nil {
			return parsedTabularData{}, fmt.Errorf("%w: open xlsx: %v", ErrInvalid, err)
		}
		defer func() { _ = f.Close() }()

		sheets := f.GetSheetList()
		if len(sheets) == 0 {
			return parsedTabularData{}, fmt.Errorf("%w: xlsx workbook has no sheets", ErrInvalid)
		}
		selected := strings.TrimSpace(sheetName)
		if selected == "" {
			selected = sheets[0]
		} else {
			found := false
			for _, sn := range sheets {
				if sn == selected {
					found = true
					break
				}
			}
			if !found {
				return parsedTabularData{}, fmt.Errorf("%w: sheet %q not found", ErrInvalid, selected)
			}
		}

		allRows, err := f.GetRows(selected)
		if err != nil {
			return parsedTabularData{}, fmt.Errorf("%w: read xlsx sheet %q: %v", ErrInvalid, selected, err)
		}
		if len(allRows) == 0 {
			return parsedTabularData{}, fmt.Errorf("%w: empty xlsx sheet %q", ErrInvalid, selected)
		}
		headers := cleanImportHeaders(allRows[0])
		dataRows := make([][]string, 0, len(allRows)-1)
		for _, r := range allRows[1:] {
			if len(dataRows) >= maxCSVImportRows {
				break
			}
			dataRows = append(dataRows, r)
		}
		return parsedTabularData{
			format:        "xlsx",
			sheetNames:    sheets,
			selectedSheet: selected,
			headers:       headers,
			rows:          dataRows,
		}, nil
	}

	// CSV / TSV parsing with automatic tab delimiter detection on first line.
	cr := csv.NewReader(bytes.NewReader(rawBytes))
	cr.FieldsPerRecord = -1
	cr.TrimLeadingSpace = true
	cr.LazyQuotes = true

	firstLineEnd := bytes.IndexByte(rawBytes, '\n')
	firstLine := rawBytes
	if firstLineEnd > 0 {
		firstLine = rawBytes[:firstLineEnd]
	}
	if bytes.Count(firstLine, []byte{'\t'}) > bytes.Count(firstLine, []byte{','}) {
		cr.Comma = '\t'
	}

	rawHeaders, err := cr.Read()
	if err != nil {
		if errors.Is(err, io.EOF) {
			return parsedTabularData{}, fmt.Errorf("%w: empty csv input", ErrInvalid)
		}
		return parsedTabularData{}, fmt.Errorf("%w: read csv header: %v", ErrInvalid, err)
	}
	headers := cleanImportHeaders(rawHeaders)
	var dataRows [][]string
	rowNum := 1
	for {
		rec, err := cr.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return parsedTabularData{}, fmt.Errorf("%w: parse csv row %d: %v", ErrInvalid, rowNum+1, err)
		}
		rowNum++
		if len(dataRows) >= maxCSVImportRows {
			return parsedTabularData{}, fmt.Errorf("%w: csv exceeds max %d rows per import", ErrInvalid, maxCSVImportRows)
		}
		dataRows = append(dataRows, rec)
	}
	return parsedTabularData{
		format:  "csv",
		headers: headers,
		rows:    dataRows,
	}, nil
}

func cleanImportHeaders(raw []string) []string {
	out := make([]string, len(raw))
	for i, h := range raw {
		if i == 0 {
			h = strings.TrimPrefix(h, "\ufeff")
		}
		out[i] = strings.TrimSpace(h)
	}
	return out
}

func normalizeMatchToken(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	replacer := strings.NewReplacer("_", "", "-", "", " ", "", "/", "", "(", "", ")", "", "（", "", "）", "")
	return replacer.Replace(s)
}

func suggestHeaderMapping(headers []string, fields []Field) map[string]string {
	writable := make([]Field, 0, len(fields))
	byExactKey := make(map[string]Field)
	byExactName := make(map[string]Field)
	byNorm := make(map[string]Field)

	for _, f := range fields {
		if f.Type == FieldTypeAutoNumber || IsComputedFieldType(f.Type) {
			continue
		}
		writable = append(writable, f)
		byExactKey[strings.ToLower(strings.TrimSpace(f.FieldKey))] = f
		byExactName[strings.ToLower(strings.TrimSpace(f.Name))] = f
		byNorm[normalizeMatchToken(f.FieldKey)] = f
		if normName := normalizeMatchToken(f.Name); normName != "" {
			byNorm[normName] = f
		}
	}

	out := make(map[string]string, len(headers))
	usedTargets := make(map[string]struct{})
	for _, h := range headers {
		trimmed := strings.TrimSpace(h)
		hl := strings.ToLower(trimmed)
		if hl == "" || hl == "#" || hl == "record_id" || hl == "id" {
			continue
		}
		if f, ok := byExactKey[hl]; ok {
			out[trimmed] = f.FieldKey
			usedTargets[f.FieldKey] = struct{}{}
			continue
		}
		if f, ok := byExactName[hl]; ok {
			out[trimmed] = f.FieldKey
			usedTargets[f.FieldKey] = struct{}{}
			continue
		}
		norm := normalizeMatchToken(trimmed)
		if f, ok := byNorm[norm]; ok {
			if _, used := usedTargets[f.FieldKey]; !used {
				out[trimmed] = f.FieldKey
				usedTargets[f.FieldKey] = struct{}{}
				continue
			}
		}
		// Partial substring match fallback for friendly Chinese/English headers (e.g. "客户名称" -> "客户").
		if len([]rune(norm)) >= 2 {
			for _, f := range writable {
				if _, used := usedTargets[f.FieldKey]; used {
					continue
				}
				fn := normalizeMatchToken(f.Name)
				if len([]rune(fn)) >= 2 && (strings.Contains(norm, fn) || strings.Contains(fn, norm)) {
					out[trimmed] = f.FieldKey
					usedTargets[f.FieldKey] = struct{}{}
					break
				}
			}
		}
	}
	return out
}

func coerceCSVCell(f Field, raw string) (any, error) {
	switch f.Type {
	case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent:
		cleaned := strings.TrimSpace(raw)
		cleaned = strings.TrimLeft(cleaned, "$€£¥￥")
		cleaned = strings.ReplaceAll(cleaned, ",", "")
		cleaned = strings.TrimSuffix(cleaned, "%")
		cleaned = strings.TrimSpace(cleaned)
		// Strip optional leading 3-letter currency prefix (e.g. "USD 120.50")
		if f.Type == FieldTypeCurrency {
			if parts := strings.Fields(cleaned); len(parts) == 2 && len(parts[0]) == 3 {
				cleaned = parts[1]
			}
		}
		v, err := strconv.ParseFloat(cleaned, 64)
		if err != nil {
			return nil, fmt.Errorf("invalid number %q", raw)
		}
		return v, nil
	case FieldTypeCheckbox:
		switch strings.ToLower(strings.TrimSpace(raw)) {
		case "true", "1", "yes", "y", "on", "是", "✓":
			return true, nil
		case "false", "0", "no", "n", "off", "否":
			return false, nil
		default:
			return nil, fmt.Errorf("invalid boolean %q", raw)
		}
	case FieldTypeMultiSelect:
		parts := strings.Split(raw, ",")
		out := make([]string, 0, len(parts))
		for _, p := range parts {
			if t := strings.TrimSpace(p); t != "" {
				out = append(out, t)
			}
		}
		return out, nil
	case FieldTypeDate, FieldTypeDateTime:
		if !isValidDateOrDateTime(raw) {
			return nil, fmt.Errorf("invalid date %q", raw)
		}
		return strings.TrimSpace(raw), nil
	default:
		return raw, nil
	}
}

// AggregateInput configures server-side group-by and multi-column footer aggregation on a table.
type AggregateInput struct {
	GroupBy                string        `json:"group_by"`
	Metric                 string        `json:"metric,omitempty"`       // count | sum | avg | min | max
	MetricField            string        `json:"metric_field,omitempty"` // optional numeric/currency/formula field_key
	Filters                []QueryFilter `json:"filters,omitempty"`
	FilterConjunction      string        `json:"filter_conjunction,omitempty"`
	Search                 string        `json:"search,omitempty"`
	IncludeColumnSummaries bool          `json:"include_column_summaries,omitempty"`
	CanViewSensitive       bool          `json:"can_view_sensitive,omitempty"`
}

// AggregateBucket represents one grouped aggregation bucket.
type AggregateBucket struct {
	Key   string   `json:"key"`
	Count int64    `json:"count"`
	Value float64  `json:"value"`
	Sum   *float64 `json:"sum,omitempty"`
	Avg   *float64 `json:"avg,omitempty"`
	Min   *float64 `json:"min,omitempty"`
	Max   *float64 `json:"max,omitempty"`
}

// AggregateResult is returned by AggregateRecords.
type AggregateResult struct {
	TableID         string                   `json:"table_id"`
	GroupBy         string                   `json:"group_by"`
	Metric          string                   `json:"metric"`
	MetricField     string                   `json:"metric_field,omitempty"`
	TotalCount      int64                    `json:"total_count"`
	TotalSum        *float64                 `json:"total_sum,omitempty"`
	Buckets         []AggregateBucket        `json:"buckets"`
	ColumnSummaries map[string]ColumnSummary `json:"column_summaries,omitempty"`
}

// AggregateRecords computes server-side group-by counts, numeric metrics, and optional per-column
// footer summaries via PostgreSQL 17 native GROUP BY / aggregate SQL pushdown while enforcing
// strict field-key whitelisting, parameterized filters, and sensitive column access controls.
func (s *Store) AggregateRecords(ctx context.Context, tableID string, in AggregateInput) (AggregateResult, error) {
	if s.pooled == nil {
		return AggregateResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return AggregateResult{}, err
	}

	fieldMap := make(map[string]Field, len(schema.Fields))
	visibleFields := make([]Field, 0, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldMap[f.FieldKey] = f
		if !f.Sensitive || in.CanViewSensitive {
			visibleFields = append(visibleFields, f)
		}
	}

	groupBy := strings.TrimSpace(in.GroupBy)
	var groupField *Field
	if groupBy != "" {
		f, ok := fieldMap[groupBy]
		if !ok {
			return AggregateResult{}, fmt.Errorf("%w: unknown group_by field %q", ErrInvalid, groupBy)
		}
		if !IsValidFieldKey(f.FieldKey) {
			return AggregateResult{}, fmt.Errorf("%w: invalid group_by field %q", ErrInvalid, groupBy)
		}
		if f.Sensitive && !in.CanViewSensitive {
			return AggregateResult{}, fmt.Errorf("%w: cannot group by sensitive field %q", ErrForbidden, groupBy)
		}
		groupField = &f
	}

	metric := strings.ToLower(strings.TrimSpace(in.Metric))
	if metric == "" {
		if strings.TrimSpace(in.MetricField) != "" {
			metric = "sum"
		} else {
			metric = "count"
		}
	}
	switch metric {
	case "count", "sum", "avg", "min", "max":
	default:
		return AggregateResult{}, fmt.Errorf("%w: unsupported metric %q", ErrInvalid, metric)
	}

	metricFieldKey := strings.TrimSpace(in.MetricField)
	var metricField *Field
	if metricFieldKey != "" {
		f, ok := fieldMap[metricFieldKey]
		if !ok {
			return AggregateResult{}, fmt.Errorf("%w: unknown metric_field %q", ErrInvalid, metricFieldKey)
		}
		if !IsValidFieldKey(f.FieldKey) {
			return AggregateResult{}, fmt.Errorf("%w: invalid metric_field %q", ErrInvalid, metricFieldKey)
		}
		if f.Sensitive && !in.CanViewSensitive {
			return AggregateResult{}, fmt.Errorf("%w: cannot aggregate sensitive field %q", ErrForbidden, metricFieldKey)
		}
		metricField = &f
	} else if metric != "count" {
		return AggregateResult{}, fmt.Errorf("%w: metric_field is required for metric %q", ErrInvalid, metric)
	}

	// Build unified WHERE clause reusing QueryRecords filtering, conjunction, search, and sensitive guards.
	whereB, err := buildRecordWhereSQL(schema.Table.ID, schema.Fields, QueryRecordsInput{
		Filters:           in.Filters,
		FilterConjunction: in.FilterConjunction,
		Search:            in.Search,
		CanViewSensitive:  in.CanViewSensitive,
	})
	if err != nil {
		return AggregateResult{}, err
	}
	whereSQL, whereArgs := whereB.Build()

	// 1. Push down GROUP BY + COUNT/SUM/AVG/MIN/MAX directly to PostgreSQL 17.
	bucketArgs := make([]any, len(whereArgs), len(whereArgs)+2)
	copy(bucketArgs, whereArgs)
	addBucketArg := func(v any) string {
		bucketArgs = append(bucketArgs, v)
		return fmt.Sprintf("$%d", len(bucketArgs))
	}

	groupKeyExpr := `'_all'`
	if groupField != nil {
		if groupField.Type == FieldTypeAutoNumber {
			groupKeyExpr = `auto_number::text`
		} else {
			col := "data"
			if IsComputedFieldType(groupField.Type) {
				col = "computed"
			}
			keyParam := addBucketArg(groupField.FieldKey)
			groupKeyExpr = sqlGroupKeyExpr(fmt.Sprintf("%s -> %s", col, keyParam))
		}
	}

	var bucketQuery string
	if metricField != nil {
		var metricExpr string
		if metricField.Type == FieldTypeAutoNumber {
			metricExpr = `auto_number::double precision`
		} else {
			col := "data"
			if IsComputedFieldType(metricField.Type) {
				col = "computed"
			}
			metricParam := addBucketArg(metricField.FieldKey)
			metricExpr = sqlExtractNumericExpr(fmt.Sprintf("%s -> %s", col, metricParam))
		}
		bucketQuery = fmt.Sprintf(`
			SELECT
				%s AS grp_key,
				COUNT(*)::bigint AS grp_count,
				COUNT(%s)::bigint AS num_count,
				SUM(%s)::double precision AS grp_sum,
				AVG(%s)::double precision AS grp_avg,
				MIN(%s)::double precision AS grp_min,
				MAX(%s)::double precision AS grp_max
			FROM table_records
			%s
			GROUP BY 1
			ORDER BY 1 ASC
		`, groupKeyExpr, metricExpr, metricExpr, metricExpr, metricExpr, metricExpr, whereSQL)
	} else {
		bucketQuery = fmt.Sprintf(`
			SELECT
				%s AS grp_key,
				COUNT(*)::bigint AS grp_count
			FROM table_records
			%s
			GROUP BY 1
			ORDER BY 1 ASC
		`, groupKeyExpr, whereSQL)
	}

	rows, err := s.pooled.Query(ctx, bucketQuery, bucketArgs...)
	if err != nil {
		return AggregateResult{}, mapPGError(err)
	}
	defer rows.Close()

	buckets := make([]AggregateBucket, 0)
	var totalCount int64
	var totalSum float64
	var totalNumCount int64

	for rows.Next() {
		var key string
		var cnt int64
		var numCnt int64
		var sumPtr, avgPtr, minPtr, maxPtr *float64

		if metricField != nil {
			if err := rows.Scan(&key, &cnt, &numCnt, &sumPtr, &avgPtr, &minPtr, &maxPtr); err != nil {
				return AggregateResult{}, err
			}
		} else {
			if err := rows.Scan(&key, &cnt); err != nil {
				return AggregateResult{}, err
			}
		}

		totalCount += cnt
		b := AggregateBucket{
			Key:   key,
			Count: cnt,
			Value: float64(cnt),
		}
		if metricField != nil && numCnt > 0 && sumPtr != nil && avgPtr != nil && minPtr != nil && maxPtr != nil {
			rawSum := *sumPtr
			sumVal := math.Round(rawSum*10000) / 10000
			avgVal := math.Round((*avgPtr)*10000) / 10000
			minVal := *minPtr
			maxVal := *maxPtr
			b.Sum = &sumVal
			b.Avg = &avgVal
			b.Min = &minVal
			b.Max = &maxVal
			totalSum += rawSum
			totalNumCount += numCnt
			switch metric {
			case "sum":
				b.Value = sumVal
			case "avg":
				b.Value = avgVal
			case "min":
				b.Value = minVal
			case "max":
				b.Value = maxVal
			}
		} else if metric != "count" {
			b.Value = 0
		}
		buckets = append(buckets, b)
	}
	if err := rows.Err(); err != nil {
		return AggregateResult{}, err
	}

	// Deterministic Go UTF-8 byte-order sort regardless of PostgreSQL database collation.
	sort.Slice(buckets, func(i, j int) bool {
		return buckets[i].Key < buckets[j].Key
	})

	out := AggregateResult{
		TableID:     schema.Table.ID,
		GroupBy:     groupBy,
		Metric:      metric,
		MetricField: metricFieldKey,
		TotalCount:  totalCount,
		Buckets:     buckets,
	}
	if metricField != nil && totalNumCount > 0 {
		ts := math.Round(totalSum*10000) / 10000
		out.TotalSum = &ts
	}

	// 2. Push down multi-column footer summaries in a single PG17 aggregate scan when requested.
	if in.IncludeColumnSummaries {
		summaries, err := s.queryColumnSummariesSQL(ctx, visibleFields, whereSQL, whereArgs, totalCount)
		if err != nil {
			return AggregateResult{}, err
		}
		out.ColumnSummaries = summaries
	}

	return out, nil
}

func (s *Store) queryColumnSummariesSQL(
	ctx context.Context,
	visibleFields []Field,
	whereSQL string,
	whereArgs []any,
	fallbackTotal int64,
) (map[string]ColumnSummary, error) {
	summaries := make(map[string]ColumnSummary, len(visibleFields))
	if len(visibleFields) == 0 {
		return summaries, nil
	}

	args := make([]any, len(whereArgs), len(whereArgs)+len(visibleFields))
	copy(args, whereArgs)
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}

	validFields := make([]Field, 0, len(visibleFields))
	var selectExprs []string
	selectExprs = append(selectExprs, `COUNT(*)::bigint`)

	for _, f := range visibleFields {
		if !IsValidFieldKey(f.FieldKey) {
			continue
		}
		validFields = append(validFields, f)

		if f.Type == FieldTypeAutoNumber {
			selectExprs = append(selectExprs, `jsonb_build_object('non_empty', COUNT(*)::bigint)`)
			continue
		}

		col := "data"
		if IsComputedFieldType(f.Type) {
			col = "computed"
		}
		keyParam := addArg(f.FieldKey)
		jsonExpr := fmt.Sprintf("%s -> %s", col, keyParam)
		nonEmptyCond := sqlNonEmptyCond(jsonExpr)

		switch {
		case f.Type == FieldTypeCheckbox:
			selectExprs = append(selectExprs, fmt.Sprintf(
				`jsonb_build_object('non_empty', COUNT(*) FILTER (WHERE %s)::bigint, 'checked', COUNT(*) FILTER (WHERE (%s) = 'true'::jsonb)::bigint)`,
				nonEmptyCond, jsonExpr,
			))
		case isSummarizableNumericField(f):
			numExpr := sqlExtractNumericExpr(jsonExpr)
			selectExprs = append(selectExprs, fmt.Sprintf(
				`jsonb_build_object('non_empty', COUNT(*) FILTER (WHERE %s)::bigint, 'num_count', COUNT(%s)::bigint, 'sum', SUM(%s)::double precision, 'avg', AVG(%s)::double precision, 'min', MIN(%s)::double precision, 'max', MAX(%s)::double precision)`,
				nonEmptyCond, numExpr, numExpr, numExpr, numExpr, numExpr,
			))
		default:
			selectExprs = append(selectExprs, fmt.Sprintf(
				`jsonb_build_object('non_empty', COUNT(*) FILTER (WHERE %s)::bigint)`,
				nonEmptyCond,
			))
		}
	}

	if len(validFields) == 0 {
		return summaries, nil
	}

	query := fmt.Sprintf(`SELECT %s FROM table_records %s`, strings.Join(selectExprs, ", "), whereSQL)

	var totalCount int64
	rawCols := make([][]byte, len(validFields))
	dest := make([]any, len(validFields)+1)
	dest[0] = &totalCount
	for i := range validFields {
		dest[i+1] = &rawCols[i]
	}

	if err := s.pooled.QueryRow(ctx, query, args...).Scan(dest...); err != nil {
		return nil, mapPGError(err)
	}
	if totalCount == 0 && fallbackTotal > 0 {
		totalCount = fallbackTotal
	}

	type colSummaryRaw struct {
		NonEmpty int64    `json:"non_empty"`
		Checked  *int64   `json:"checked,omitempty"`
		NumCount int64    `json:"num_count"`
		Sum      *float64 `json:"sum,omitempty"`
		Avg      *float64 `json:"avg,omitempty"`
		Min      *float64 `json:"min,omitempty"`
		Max      *float64 `json:"max,omitempty"`
	}

	for i, f := range validFields {
		var parsed colSummaryRaw
		if len(rawCols[i]) > 0 {
			_ = json.Unmarshal(rawCols[i], &parsed)
		}
		emptyCount := totalCount - parsed.NonEmpty
		pctFilled := 0.0
		if totalCount > 0 {
			pctFilled = math.Round((float64(parsed.NonEmpty)/float64(totalCount))*10000) / 100
		}
		cs := ColumnSummary{
			FieldKey:      f.FieldKey,
			FieldType:     f.Type,
			Count:         totalCount,
			NonEmptyCount: parsed.NonEmpty,
			EmptyCount:    emptyCount,
			PercentFilled: pctFilled,
		}
		if f.Type == FieldTypeCheckbox {
			cc := int64(0)
			if parsed.Checked != nil {
				cc = *parsed.Checked
			}
			cs.CheckedCount = &cc
		} else if parsed.NumCount > 0 && isSummarizableNumericField(f) && parsed.Sum != nil && parsed.Avg != nil && parsed.Min != nil && parsed.Max != nil {
			sumVal := math.Round((*parsed.Sum)*10000) / 10000
			avgVal := math.Round((*parsed.Avg)*10000) / 10000
			minVal := *parsed.Min
			maxVal := *parsed.Max
			cs.Sum = &sumVal
			cs.Avg = &avgVal
			cs.Min = &minVal
			cs.Max = &maxVal
		}
		summaries[f.FieldKey] = cs
	}

	return summaries, nil
}

func sqlGroupKeyExpr(jsonExpr string) string {
	return fmt.Sprintf(`(CASE
		WHEN (%[1]s) IS NULL OR (%[1]s) = 'null'::jsonb THEN '(empty)'
		WHEN jsonb_typeof(%[1]s) = 'array' THEN
			COALESCE(NULLIF((SELECT string_agg(e, ', ') FROM jsonb_array_elements_text(%[1]s) AS e), ''), '(empty)')
		ELSE COALESCE(NULLIF(btrim((%[1]s) #>> '{}'), ''), '(empty)')
	END)`, jsonExpr)
}

func sqlNonEmptyCond(jsonExpr string) string {
	return fmt.Sprintf(
		`((%[1]s) IS NOT NULL AND (%[1]s) <> 'null'::jsonb AND NOT (jsonb_typeof(%[1]s) = 'string' AND btrim((%[1]s) #>> '{}') = '') AND NOT (jsonb_typeof(%[1]s) = 'array' AND jsonb_array_length(%[1]s) = 0))`,
		jsonExpr,
	)
}

func sqlExtractNumericExpr(jsonExpr string) string {
	return fmt.Sprintf(`(CASE
		WHEN (%[1]s) IS NULL OR (%[1]s) = 'null'::jsonb THEN NULL::double precision
		WHEN jsonb_typeof(%[1]s) = 'number' THEN fdbase_jsonb_num(%[1]s)::double precision
		WHEN jsonb_typeof(%[1]s) = 'object' THEN
			COALESCE(
				fdbase_jsonb_num((%[1]s) -> 'amount'),
				CASE
					WHEN jsonb_typeof((%[1]s) -> 'amount') = 'string'
					THEN fdbase_jsonb_num(to_jsonb(btrim(regexp_replace(rtrim(ltrim(btrim(((%[1]s) -> 'amount') #>> '{}'), '$€£¥￥'), '%%'), ',', '', 'g'))))
					ELSE NULL
				END
			)::double precision
		WHEN jsonb_typeof(%[1]s) = 'string' THEN
			COALESCE(
				fdbase_jsonb_num(%[1]s),
				fdbase_jsonb_num(to_jsonb(btrim(regexp_replace(rtrim(ltrim(btrim((%[1]s) #>> '{}'), '$€£¥￥'), '%%'), ',', '', 'g'))))
			)::double precision
		ELSE NULL::double precision
	END)`, jsonExpr)
}

func readFieldValue(f Field, autoNum int64, data, comp map[string]any) any {
	if f.Type == FieldTypeAutoNumber {
		return autoNum
	}
	if IsComputedFieldType(f.Type) {
		return comp[f.FieldKey]
	}
	return data[f.FieldKey]
}

func isSummarizableNumericField(f Field) bool {
	switch f.Type {
	case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent, FieldTypeFormula, FieldTypeRollup:
		return true
	default:
		return false
	}
}

func formatGroupKey(raw any) string {
	if raw == nil {
		return "(empty)"
	}
	switch v := raw.(type) {
	case string:
		t := strings.TrimSpace(v)
		if t == "" {
			return "(empty)"
		}
		return t
	case []any:
		if len(v) == 0 {
			return "(empty)"
		}
		parts := make([]string, 0, len(v))
		for _, elem := range v {
			parts = append(parts, fmt.Sprintf("%v", elem))
		}
		return strings.Join(parts, ", ")
	default:
		s := strings.TrimSpace(fmt.Sprintf("%v", v))
		if s == "" {
			return "(empty)"
		}
		return s
	}
}

func extractNumericValue(raw any) (float64, bool) {
	if raw == nil {
		return 0, false
	}
	switch v := raw.(type) {
	case float64:
		return v, true
	case float32:
		return float64(v), true
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	case int32:
		return float64(v), true
	case string:
		cleaned := strings.TrimSpace(strings.ReplaceAll(strings.TrimLeft(v, "$€£¥￥"), ",", ""))
		cleaned = strings.TrimSuffix(cleaned, "%")
		f, err := strconv.ParseFloat(strings.TrimSpace(cleaned), 64)
		return f, err == nil
	case map[string]any:
		if amt, ok := v["amount"]; ok {
			return extractNumericValue(amt)
		}
		return 0, false
	default:
		return 0, false
	}
}
