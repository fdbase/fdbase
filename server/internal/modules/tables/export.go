package tables

import (
	"context"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"

	"github.com/xuri/excelize/v2"
)

const exportBatchSize = 200

// ExportXLSX streams a table's active records to w as an .xlsx workbook using excelize/v2 NewStreamWriter.
// When canViewSensitive is false, columns marked sensitive=true are completely omitted from both headers
// and row payloads (never leaked to the output stream).
func (s *Store) ExportXLSX(ctx context.Context, tableID string, canViewSensitive bool, w io.Writer) error {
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

	f := excelize.NewFile()
	defer func() { _ = f.Close() }()

	sheetName := sanitizeSheetName(schema.Table.Name)
	defaultSheet := f.GetSheetName(0)
	if defaultSheet != sheetName {
		if err := f.SetSheetName(defaultSheet, sheetName); err != nil {
			sheetName = defaultSheet
		}
	}

	sw, err := f.NewStreamWriter(sheetName)
	if err != nil {
		return fmt.Errorf("create xlsx stream writer: %w", err)
	}

	// Write header row.
	headers := make([]any, 0, len(visibleFields)+1)
	headers = append(headers, "#")
	for _, fld := range visibleFields {
		headers = append(headers, escapeSpreadsheetFormula(fld.Name))
	}
	if err := sw.SetRow("A1", headers); err != nil {
		return fmt.Errorf("write xlsx header row: %w", err)
	}

	// Stream records in bounded Keyset cursor batches (O(N) via auto_number > cursor) to keep memory flat.
	rowIdx := 2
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
			rowVals := make([]any, 0, len(visibleFields)+1)
			rowVals = append(rowVals, rec.AutoNumber)
			for _, fld := range visibleFields {
				var raw any
				if fld.Type == FieldTypeAutoNumber {
					raw = rec.AutoNumber
				} else if IsComputedFieldType(fld.Type) {
					raw = rec.Computed[fld.FieldKey]
				} else {
					raw = rec.Data[fld.FieldKey]
				}
				rowVals = append(rowVals, formatCellForXLSX(fld, raw))
			}

			cellRef, err := excelize.CoordinatesToCellName(1, rowIdx)
			if err != nil {
				return err
			}
			if err := sw.SetRow(cellRef, rowVals); err != nil {
				return fmt.Errorf("write xlsx row %d: %w", rowIdx, err)
			}
			rowIdx++
		}

		lastAutoNumber = res.Items[len(res.Items)-1].AutoNumber
		hasCursor = true
		if len(res.Items) < exportBatchSize || res.NextCursor == "" {
			break
		}
	}

	if err := sw.Flush(); err != nil {
		return fmt.Errorf("flush xlsx stream writer: %w", err)
	}
	if err := f.Write(w); err != nil {
		return fmt.Errorf("write xlsx workbook: %w", err)
	}
	return nil
}

func formatCellForXLSX(f Field, raw any) any {
	if raw == nil {
		return ""
	}
	switch v := raw.(type) {
	case int, int64, float64:
		if f.Type == FieldTypePercent {
			if n, ok := toFloat64(v); ok {
				pct := n
				if n > -1 && n < 1 && n != 0 {
					pct = n * 100
				}
				return strconv.FormatFloat(pct, 'f', -1, 64) + "%"
			}
		}
		return v
	case bool:
		return v
	case string:
		return escapeSpreadsheetFormula(v)
	case map[string]any:
		if f.Type == FieldTypeCurrency {
			amt, hasAmt := v["amount"]
			cur, _ := v["currency"].(string)
			if hasAmt {
				if cur != "" {
					return escapeSpreadsheetFormula(fmt.Sprintf("%s %v", strings.ToUpper(cur), amt))
				}
				if s, ok := amt.(string); ok {
					return escapeSpreadsheetFormula(s)
				}
				return amt
			}
		}
		return escapeSpreadsheetFormula(fmt.Sprintf("%v", v))
	case []any:
		parts := make([]string, 0, len(v))
		for _, elem := range v {
			parts = append(parts, toStringVal(elem))
		}
		return escapeSpreadsheetFormula(strings.Join(parts, ", "))
	case []string:
		return escapeSpreadsheetFormula(strings.Join(v, ", "))
	default:
		return escapeSpreadsheetFormula(fmt.Sprintf("%v", v))
	}
}

// escapeSpreadsheetFormula neutralizes CSV/Excel formula injection payloads by prefixing a
// leading single quote (') to any non-numeric text starting with '=', '+', '-', '@', '\t', or '\r'
// (including after leading horizontal/vertical whitespace). Pure numeric literals (such as
// negative numbers "-42.5" or negative percentages "-12.5%") are preserved unescaped.
func escapeSpreadsheetFormula(s string) string {
	if s == "" {
		return s
	}
	// Leading tab or carriage return are active spreadsheet formula triggers even before digits.
	if s[0] == '\t' || s[0] == '\r' {
		return "'" + s
	}
	trimmed := strings.TrimLeft(s, " \t\r\n")
	if trimmed == "" {
		return s
	}
	first := trimmed[0]
	if first != '=' && first != '+' && first != '-' && first != '@' && first != '\t' && first != '\r' {
		return s
	}
	if (first == '-' || first == '+') && isSafeNumericExportLiteral(s) {
		return s
	}
	return "'" + s
}

func isSafeNumericExportLiteral(s string) bool {
	if strings.ContainsAny(s, "\t\r\n") {
		return false
	}
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return false
	}
	cand := strings.TrimSuffix(trimmed, "%")
	if cand == "" || strings.ContainsAny(cand, "_xXpP") {
		return false
	}
	v, err := strconv.ParseFloat(cand, 64)
	return err == nil && !math.IsNaN(v) && !math.IsInf(v, 0)
}

// sanitizeSheetName strips Excel-forbidden characters and enforces the 31-rune sheet name limit.
func sanitizeSheetName(name string) string {
	replacer := strings.NewReplacer(
		`\`, "_",
		`/`, "_",
		`?`, "_",
		`*`, "_",
		`[`, "_",
		`]`, "_",
		`:`, "_",
	)
	cleaned := strings.TrimSpace(replacer.Replace(name))
	if cleaned == "" {
		return "Sheet1"
	}
	runes := []rune(cleaned)
	if len(runes) > 31 {
		cleaned = string(runes[:31])
	}
	return cleaned
}
