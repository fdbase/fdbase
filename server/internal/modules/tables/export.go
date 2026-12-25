package tables

import (
	"context"
	"fmt"
	"io"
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
		headers = append(headers, fld.Name)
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
	case string, bool:
		return v
	case map[string]any:
		if f.Type == FieldTypeCurrency {
			amt, hasAmt := v["amount"]
			cur, _ := v["currency"].(string)
			if hasAmt {
				if cur != "" {
					return fmt.Sprintf("%s %v", strings.ToUpper(cur), amt)
				}
				return amt
			}
		}
		return fmt.Sprintf("%v", v)
	case []any:
		parts := make([]string, 0, len(v))
		for _, elem := range v {
			parts = append(parts, toStringVal(elem))
		}
		return strings.Join(parts, ", ")
	case []string:
		return strings.Join(v, ", ")
	default:
		return fmt.Sprintf("%v", v)
	}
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
