package tables

import (
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
)

const (
	maxCSVImportBytes = 10 << 20 // 10 MiB
	maxCSVImportRows  = 5000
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

	visibleFields := make([]Field, 0, len(schema.Fields))
	for _, f := range schema.Fields {
		if f.Sensitive && !canViewSensitive {
			continue
		}
		visibleFields = append(visibleFields, f)
	}

	cw := csv.NewWriter(w)
	headers := make([]string, 0, len(visibleFields)+1)
	headers = append(headers, "#")
	for _, fld := range visibleFields {
		headers = append(headers, fld.FieldKey)
	}
	if err := cw.Write(headers); err != nil {
		return fmt.Errorf("write csv header: %w", err)
	}

	offset := 0
	for {
		res, err := s.QueryRecords(ctx, schema.Table.ID, QueryRecordsInput{
			Limit:            exportBatchSize,
			Offset:           offset,
			CanViewSensitive: canViewSensitive,
			Sorts:            []QuerySort{{Field: "auto_number", Desc: false}},
		})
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

		offset += len(res.Items)
		if int64(offset) >= res.Total || len(res.Items) < exportBatchSize {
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
	return fmt.Sprintf("%v", val)
}

// ImportCSVResult summarizes the result of importing CSV rows into a table.
type ImportCSVResult struct {
	BatchID          string   `json:"batch_id"`
	Inserted         int      `json:"inserted"`
	Updated          int      `json:"updated"`
	Skipped          int      `json:"skipped"`
	MatchedColumns   []string `json:"matched_columns"`
	UnmatchedColumns []string `json:"unmatched_columns"`
	RecordIDs        []string `json:"record_ids"`
	Errors           []string `json:"errors,omitempty"`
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

	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return ImportCSVResult{}, err
	}

	byKey := make(map[string]Field, len(schema.Fields))
	byName := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		if f.Type == FieldTypeAutoNumber || IsComputedFieldType(f.Type) {
			continue
		}
		byKey[strings.ToLower(strings.TrimSpace(f.FieldKey))] = f
		byName[strings.ToLower(strings.TrimSpace(f.Name))] = f
	}

	limited := io.LimitReader(r, maxCSVImportBytes+1)
	cr := csv.NewReader(limited)
	cr.FieldsPerRecord = -1
	cr.TrimLeadingSpace = true

	headers, err := cr.Read()
	if err != nil {
		if errors.Is(err, io.EOF) {
			return ImportCSVResult{}, fmt.Errorf("%w: empty csv input", ErrInvalid)
		}
		return ImportCSVResult{}, fmt.Errorf("%w: read csv header: %v", ErrInvalid, err)
	}
	if len(headers) > 0 {
		headers[0] = strings.TrimPrefix(headers[0], "\ufeff")
	}

	colField := make([]*Field, len(headers))
	recordIDCol := -1
	matchedSet := make(map[string]struct{})
	matchedCols := make([]string, 0, len(headers))
	unmatchedCols := make([]string, 0)

	for i, rawH := range headers {
		h := strings.TrimSpace(rawH)
		hl := strings.ToLower(h)
		if hl == "" || hl == "#" {
			continue
		}
		if hl == "record_id" || hl == "id" {
			recordIDCol = i
			continue
		}
		if f, ok := byKey[hl]; ok {
			fc := f
			colField[i] = &fc
			if _, seen := matchedSet[f.FieldKey]; !seen {
				matchedSet[f.FieldKey] = struct{}{}
				matchedCols = append(matchedCols, f.FieldKey)
			}
			continue
		}
		if f, ok := byName[hl]; ok {
			fc := f
			colField[i] = &fc
			if _, seen := matchedSet[f.FieldKey]; !seen {
				matchedSet[f.FieldKey] = struct{}{}
				matchedCols = append(matchedCols, f.FieldKey)
			}
			continue
		}
		unmatchedCols = append(unmatchedCols, h)
	}

	if len(matchedCols) == 0 {
		return ImportCSVResult{}, fmt.Errorf("%w: no CSV headers matched any writable field on table %q", ErrInvalid, schema.Table.Slug)
	}

	var rows []BatchRowInput
	var rowErrors []string
	skipped := 0
	rowNum := 1

	for {
		rec, err := cr.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return ImportCSVResult{}, fmt.Errorf("%w: parse csv row %d: %v", ErrInvalid, rowNum+1, err)
		}
		rowNum++
		if len(rows) >= maxCSVImportRows {
			return ImportCSVResult{}, fmt.Errorf("%w: csv exceeds max %d rows per import", ErrInvalid, maxCSVImportRows)
		}

		data := make(map[string]any, len(matchedCols))
		var recID string
		nonEmpty := false
		for i, cell := range rec {
			if i >= len(headers) {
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
				rowErrors = append(rowErrors, fmt.Sprintf("row %d column %s: %v", rowNum, fld.FieldKey, cErr))
				continue
			}
			data[fld.FieldKey] = coerced
		}
		if !nonEmpty {
			skipped++
			continue
		}
		rows = append(rows, BatchRowInput{
			RecordID: recID,
			Data:     data,
		})
	}

	if len(rows) == 0 {
		return ImportCSVResult{
			Skipped:          skipped,
			MatchedColumns:   matchedCols,
			UnmatchedColumns: unmatchedCols,
			RecordIDs:        []string{},
			Errors:           rowErrors,
		}, nil
	}

	if strings.TrimSpace(actor.Type) == "" {
		actor.Type = ActorImport
	}

	commitRes, err := s.CommitBatch(ctx, schema.Table.ID, actor, "", rows)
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
		Errors:           rowErrors,
	}, nil
}

func coerceCSVCell(f Field, raw string) (any, error) {
	switch f.Type {
	case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent:
		cleaned := strings.TrimSpace(raw)
		cleaned = strings.TrimLeft(cleaned, "$€£¥")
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
		case "true", "1", "yes", "y", "on":
			return true, nil
		case "false", "0", "no", "n", "off":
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
	default:
		return raw, nil
	}
}

// AggregateInput configures server-side group-by aggregation on a table.
type AggregateInput struct {
	GroupBy          string        `json:"group_by"`
	Metric           string        `json:"metric,omitempty"`       // count | sum | avg | min | max
	MetricField      string        `json:"metric_field,omitempty"` // optional numeric/currency/formula field_key
	Filters          []QueryFilter `json:"filters,omitempty"`
	CanViewSensitive bool          `json:"can_view_sensitive,omitempty"`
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
	TableID     string            `json:"table_id"`
	GroupBy     string            `json:"group_by"`
	Metric      string            `json:"metric"`
	MetricField string            `json:"metric_field,omitempty"`
	TotalCount  int64             `json:"total_count"`
	TotalSum    *float64          `json:"total_sum,omitempty"`
	Buckets     []AggregateBucket `json:"buckets"`
}

// AggregateRecords computes server-side group-by counts and numeric metrics (sum/avg/min/max)
// across active table records while enforcing sensitive column access controls.
func (s *Store) AggregateRecords(ctx context.Context, tableID string, in AggregateInput) (AggregateResult, error) {
	if s.pooled == nil {
		return AggregateResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}
	schema, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return AggregateResult{}, err
	}

	fieldMap := make(map[string]Field, len(schema.Fields))
	for _, f := range schema.Fields {
		fieldMap[f.FieldKey] = f
	}

	groupBy := strings.TrimSpace(in.GroupBy)
	var groupField *Field
	if groupBy != "" {
		f, ok := fieldMap[groupBy]
		if !ok {
			return AggregateResult{}, fmt.Errorf("%w: unknown group_by field %q", ErrInvalid, groupBy)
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
		if f.Sensitive && !in.CanViewSensitive {
			return AggregateResult{}, fmt.Errorf("%w: cannot aggregate sensitive field %q", ErrForbidden, metricFieldKey)
		}
		metricField = &f
	} else if metric != "count" {
		return AggregateResult{}, fmt.Errorf("%w: metric_field is required for metric %q", ErrInvalid, metric)
	}

	type accum struct {
		count    int64
		numCount int64
		sum      float64
		min      float64
		max      float64
	}
	bucketsMap := make(map[string]*accum)
	var totalCount int64
	var totalSum float64
	var totalNumCount int64

	offset := 0
	for {
		res, err := s.QueryRecords(ctx, schema.Table.ID, QueryRecordsInput{
			Limit:            MaxQueryLimit,
			Offset:           offset,
			Filters:          in.Filters,
			CanViewSensitive: in.CanViewSensitive,
			Sorts:            []QuerySort{{Field: "auto_number", Desc: false}},
		})
		if err != nil {
			return AggregateResult{}, err
		}
		if len(res.Items) == 0 {
			break
		}

		for _, rec := range res.Items {
			totalCount++
			key := "_all"
			if groupField != nil {
				var raw any
				if groupField.Type == FieldTypeAutoNumber {
					raw = rec.AutoNumber
				} else if IsComputedFieldType(groupField.Type) {
					raw = rec.Computed[groupField.FieldKey]
				} else {
					raw = rec.Data[groupField.FieldKey]
				}
				key = formatGroupKey(raw)
			}
			acc := bucketsMap[key]
			if acc == nil {
				acc = &accum{}
				bucketsMap[key] = acc
			}
			acc.count++

			if metricField != nil {
				var raw any
				if metricField.Type == FieldTypeAutoNumber {
					raw = rec.AutoNumber
				} else if IsComputedFieldType(metricField.Type) {
					raw = rec.Computed[metricField.FieldKey]
				} else {
					raw = rec.Data[metricField.FieldKey]
				}
				if num, ok := extractNumericValue(raw); ok && !math.IsNaN(num) && !math.IsInf(num, 0) {
					if acc.numCount == 0 {
						acc.min = num
						acc.max = num
					} else {
						if num < acc.min {
							acc.min = num
						}
						if num > acc.max {
							acc.max = num
						}
					}
					acc.sum += num
					acc.numCount++
					totalSum += num
					totalNumCount++
				}
			}
		}

		offset += len(res.Items)
		if int64(offset) >= res.Total || len(res.Items) < MaxQueryLimit {
			break
		}
	}

	keys := make([]string, 0, len(bucketsMap))
	for k := range bucketsMap {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	buckets := make([]AggregateBucket, 0, len(keys))
	for _, k := range keys {
		acc := bucketsMap[k]
		b := AggregateBucket{
			Key:   k,
			Count: acc.count,
			Value: float64(acc.count),
		}
		if metricField != nil && acc.numCount > 0 {
			sumVal := math.Round(acc.sum*10000) / 10000
			avgVal := math.Round((acc.sum/float64(acc.numCount))*10000) / 10000
			minVal := acc.min
			maxVal := acc.max
			b.Sum = &sumVal
			b.Avg = &avgVal
			b.Min = &minVal
			b.Max = &maxVal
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
	return out, nil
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
		cleaned := strings.TrimSpace(strings.ReplaceAll(strings.TrimLeft(v, "$€£¥"), ",", ""))
		f, err := strconv.ParseFloat(cleaned, 64)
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
