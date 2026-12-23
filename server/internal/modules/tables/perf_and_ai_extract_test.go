package tables

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"testing"
)

func TestPG17_AggregateRecordsSQLPushdown(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Agg Pushdown Orders",
		Fields: []AddFieldInput{
			{FieldKey: "region", Name: "Region", Type: FieldTypeSingleSelect},
			{FieldKey: "tags", Name: "Tags", Type: FieldTypeMultiSelect},
			{FieldKey: "amount", Name: "Amount", Type: FieldTypeCurrency},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "approved", Name: "Approved", Type: FieldTypeCheckbox},
			{FieldKey: "secret_cost", Name: "Secret Cost", Type: FieldTypeCurrency, Sensitive: true},
			{
				FieldKey: "total_val",
				Name:     "Total Value",
				Type:     FieldTypeFormula,
				Options:  map[string]any{"expression": "amount * qty"},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	actor := Actor{Type: ActorUser, ID: env.userID}
	seed := []map[string]any{
		{"region": "US", "tags": []string{"vip", "urgent"}, "amount": 100.0, "qty": 2.0, "approved": true, "secret_cost": 40.0},
		{"region": "  US ", "tags": []string{"vip", "urgent"}, "amount": map[string]any{"amount": 150.5, "currency": "USD"}, "qty": 3.0, "approved": false, "secret_cost": 60.0},
		{"region": "EU", "tags": []string{"standard"}, "amount": "$200.00", "qty": 1.0, "approved": true, "secret_cost": 90.0},
		{"region": "", "tags": []string{}, "amount": 50.0, "qty": 4.0, "approved": false, "secret_cost": 10.0},
	}
	for i, row := range seed {
		if _, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{Data: row}); err != nil {
			t.Fatalf("seed row %d: %v", i, err)
		}
	}

	// 1. Group by region with sum(amount) + column summaries (non-sensitive caller).
	res, err := env.store.AggregateRecords(ctx, tbl.Table.ID, AggregateInput{
		GroupBy:                "region",
		Metric:                 "sum",
		MetricField:            "amount",
		IncludeColumnSummaries: true,
		CanViewSensitive:       false,
	})
	if err != nil {
		t.Fatalf("AggregateRecords region sum: %v", err)
	}
	if res.TotalCount != 4 {
		t.Fatalf("expected total_count=4, got %d", res.TotalCount)
	}
	if res.TotalSum == nil || math.Abs(*res.TotalSum-500.5) > 1e-6 {
		t.Fatalf("expected total_sum=500.5, got %v", res.TotalSum)
	}
	if len(res.Buckets) != 3 {
		t.Fatalf("expected 3 buckets ((empty), EU, US), got %+v", res.Buckets)
	}
	// Sorted UTF-8 order: "(empty)", "EU", "US"
	if res.Buckets[0].Key != "(empty)" || res.Buckets[0].Count != 1 || res.Buckets[0].Value != 50.0 {
		t.Fatalf("unexpected bucket[0]: %+v", res.Buckets[0])
	}
	if res.Buckets[1].Key != "EU" || res.Buckets[1].Count != 1 || res.Buckets[1].Value != 200.0 {
		t.Fatalf("unexpected bucket[1]: %+v", res.Buckets[1])
	}
	if res.Buckets[2].Key != "US" || res.Buckets[2].Count != 2 || math.Abs(res.Buckets[2].Value-250.5) > 1e-6 {
		t.Fatalf("unexpected bucket[2]: %+v", res.Buckets[2])
	}
	if res.Buckets[2].Avg == nil || math.Abs(*res.Buckets[2].Avg-125.25) > 1e-6 {
		t.Fatalf("expected US avg=125.25, got %v", res.Buckets[2].Avg)
	}
	if res.Buckets[2].Min == nil || *res.Buckets[2].Min != 100.0 || res.Buckets[2].Max == nil || *res.Buckets[2].Max != 150.5 {
		t.Fatalf("unexpected US min/max: min=%v max=%v", res.Buckets[2].Min, res.Buckets[2].Max)
	}

	// Verify sensitive column omitted from ColumnSummaries while checkbox & formula summaries match.
	if _, leaked := res.ColumnSummaries["secret_cost"]; leaked {
		t.Fatalf("sensitive column secret_cost leaked into column_summaries")
	}
	appSum := res.ColumnSummaries["approved"]
	if appSum.CheckedCount == nil || *appSum.CheckedCount != 2 || appSum.NonEmptyCount != 4 {
		t.Fatalf("unexpected approved summary: %+v", appSum)
	}
	regSum := res.ColumnSummaries["region"]
	if regSum.NonEmptyCount != 3 || regSum.EmptyCount != 1 || regSum.PercentFilled != 75.0 {
		t.Fatalf("unexpected region summary: %+v", regSum)
	}
	tagSum := res.ColumnSummaries["tags"]
	if tagSum.NonEmptyCount != 3 || tagSum.EmptyCount != 1 {
		t.Fatalf("unexpected tags summary (empty array should count as empty): %+v", tagSum)
	}
	formulaSum := res.ColumnSummaries["total_val"]
	// Row 3 has formatted string "$200.00" so formula `amount * qty` evaluates on rows 1, 2, 4:
	// 200 + 451.5 + 200 = 851.5 (3 non-empty, 1 empty), while direct currency sum above parsed "$200.00" -> 500.5!
	if formulaSum.NonEmptyCount != 3 || formulaSum.Sum == nil || math.Abs(*formulaSum.Sum-851.5) > 1e-6 {
		t.Fatalf("expected formula total_val sum=851.5 (3 non-empty), got %+v (sum=%v)", formulaSum, formulaSum.Sum)
	}

	// 2. Group by multi_select array field + avg on computed formula field with filter.
	arrRes, err := env.store.AggregateRecords(ctx, tbl.Table.ID, AggregateInput{
		GroupBy:     "tags",
		Metric:      "avg",
		MetricField: "total_val",
		Filters: []QueryFilter{
			{Field: "approved", Op: "eq", Value: true},
		},
	})
	if err != nil {
		t.Fatalf("AggregateRecords tags avg filtered: %v", err)
	}
	if arrRes.TotalCount != 2 || len(arrRes.Buckets) != 2 {
		t.Fatalf("expected 2 filtered buckets, got %+v", arrRes)
	}
	if arrRes.Buckets[0].Key != "standard" || arrRes.Buckets[1].Key != "vip, urgent" {
		t.Fatalf("unexpected array group keys: %+v", arrRes.Buckets)
	}

	// 3. Sensitive guard MUST block group_by or metric_field on sensitive columns.
	if _, err := env.store.AggregateRecords(ctx, tbl.Table.ID, AggregateInput{
		GroupBy:          "region",
		Metric:           "sum",
		MetricField:      "secret_cost",
		CanViewSensitive: false,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden aggregating sensitive field, got %v", err)
	}

	// 4. Empty match set returns 0 buckets and zeroed summaries cleanly.
	emptyRes, err := env.store.AggregateRecords(ctx, tbl.Table.ID, AggregateInput{
		GroupBy:                "region",
		Metric:                 "max",
		MetricField:            "amount",
		Filters:                []QueryFilter{{Field: "region", Op: "eq", Value: "NONEXISTENT"}},
		IncludeColumnSummaries: true,
	})
	if err != nil {
		t.Fatalf("AggregateRecords empty result: %v", err)
	}
	if emptyRes.TotalCount != 0 || len(emptyRes.Buckets) != 0 || emptyRes.TotalSum != nil {
		t.Fatalf("unexpected empty AggregateResult: %+v", emptyRes)
	}
	if cs := emptyRes.ColumnSummaries["amount"]; cs.Count != 0 || cs.Sum != nil {
		t.Fatalf("unexpected empty column summary: %+v", cs)
	}
}

func TestFormulaEngineCacheConcurrencyAndLRU(t *testing.T) {
	eng := NewFormulaEngine(nil)
	eng.SetCacheSize(3)

	makeFields := func(expr string) []Field {
		return []Field{
			{FieldKey: "a", Name: "A", Type: FieldTypeNumber},
			{FieldKey: "b", Name: "B", Type: FieldTypeFormula, Options: map[string]any{"expression": expr}},
		}
	}

	f1 := makeFields("a * 2")
	v1 := ComputeSchemaVersion(f1)
	if v1 == "" {
		t.Fatal("expected non-empty schema version")
	}

	// First call misses, second call hits.
	_, p1, err := eng.ValidateAndSortComputedFieldsCached("tbl-1", v1, f1)
	if err != nil || p1["b"] == nil {
		t.Fatalf("first compile failed: %v", err)
	}
	_, p2, err := eng.ValidateAndSortComputedFieldsCached("tbl-1", v1, f1)
	if err != nil || p2["b"] != p1["b"] {
		t.Fatalf("expected cached *vm.Program pointer reuse, err=%v", err)
	}
	hits, misses := eng.CacheStats()
	if hits != 1 || misses != 1 {
		t.Fatalf("expected hits=1 misses=1, got hits=%d misses=%d", hits, misses)
	}

	// Changing formula changes schemaVersion and recompiles.
	f1New := makeFields("a * 3")
	v1New := ComputeSchemaVersion(f1New)
	if v1New == v1 {
		t.Fatal("expected schema version to change when formula changes")
	}
	_, pNew, err := eng.ValidateAndSortComputedFieldsCached("tbl-1", v1New, f1New)
	if err != nil || pNew["b"] == p1["b"] {
		t.Fatalf("expected new compiled program for new schema version, err=%v", err)
	}

	// LRU eviction: cap=3, currently have 2 entries (tbl-1/v1, tbl-1/v1New).
	// Touch tbl-1/v1New so tbl-1/v1 is oldest, then insert tbl-2 and tbl-3.
	_, _, _ = eng.ValidateAndSortComputedFieldsCached("tbl-1", v1New, f1New)
	_, _, _ = eng.ValidateAndSortComputedFieldsCached("tbl-2", v1, f1)
	_, _, _ = eng.ValidateAndSortComputedFieldsCached("tbl-3", v1, f1)
	if eng.CacheLen() != 3 {
		t.Fatalf("expected CacheLen=3 after LRU eviction, got %d", eng.CacheLen())
	}

	// InvalidateTable clears all entries for tbl-1.
	eng.InvalidateTable("tbl-1")
	if eng.CacheLen() != 2 {
		t.Fatalf("expected CacheLen=2 after InvalidateTable(tbl-1), got %d", eng.CacheLen())
	}

	// Concurrent stress test under -race.
	var wg sync.WaitGroup
	for g := 0; g < 12; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			tid := fmt.Sprintf("tbl-race-%d", id%4)
			for i := 0; i < 40; i++ {
				sorted, progs, cErr := eng.ValidateAndSortComputedFieldsCached(tid, v1, f1)
				if cErr != nil || len(sorted) != 1 || progs["b"] == nil {
					t.Errorf("concurrent cached compile failed: %v", cErr)
					return
				}
				res, evalErrs := eng.EvaluateRecordComputed(f1, sorted, progs, int64(i), map[string]any{"a": float64(i)}, nil)
				if len(evalErrs) != 0 || res["b"] != float64(i*2) {
					t.Errorf("concurrent eval mismatch: res=%v errs=%v", res, evalErrs)
					return
				}
			}
		}(g)
	}
	wg.Wait()
}

func TestPG17_RecalculateRecordsBatchUnnestAndNoVersionBump(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "Batch Recalc Table",
		Fields: []AddFieldInput{
			{FieldKey: "unit_price", Name: "Unit Price", Type: FieldTypeNumber},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "subtotal", Name: "Subtotal", Type: FieldTypeFormula, Options: map[string]any{"expression": "unit_price * qty"}},
			{FieldKey: "taxed", Name: "Taxed", Type: FieldTypeFormula, Options: map[string]any{"expression": "ROUND(subtotal * 1.1, 2)"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	actor := Actor{Type: ActorUser, ID: env.userID}
	rows := make([]BatchRowInput, 25)
	for i := 0; i < 25; i++ {
		rows[i] = BatchRowInput{
			Data: map[string]any{
				"unit_price": float64(10 + i),
				"qty":        2.0,
			},
		}
	}
	committed, err := env.store.CommitBatch(ctx, tbl.Table.ID, actor, "", rows)
	if err != nil {
		t.Fatalf("CommitBatch: %v", err)
	}
	if len(committed.RecordIDs) != 25 {
		t.Fatalf("expected 25 records, got %d", len(committed.RecordIDs))
	}

	hitsBefore, _ := env.store.Formula().CacheStats()
	updated, err := env.store.RecalculateTable(ctx, tbl.Table.ID)
	if err != nil {
		t.Fatalf("RecalculateTable: %v", err)
	}
	if updated != 25 {
		t.Fatalf("expected 25 updated rows, got %d", updated)
	}
	hitsAfter, _ := env.store.Formula().CacheStats()
	if hitsAfter <= hitsBefore {
		t.Fatalf("expected formula program cache hit on RecalculateTable (before=%d after=%d)", hitsBefore, hitsAfter)
	}

	qRes, err := env.store.QueryRecords(ctx, tbl.Table.ID, QueryRecordsInput{
		Limit:            50,
		CanViewSensitive: true,
		Sorts:            []QuerySort{{Field: "auto_number", Desc: false}},
	})
	if err != nil || len(qRes.Items) != 25 {
		t.Fatalf("QueryRecords: len=%d err=%v", len(qRes.Items), err)
	}
	for i, rec := range qRes.Items {
		if rec.DataVersion != 1 {
			t.Fatalf("row %d data_version bumped on recalc: got %d", i, rec.DataVersion)
		}
		if rec.RecalcStatus != RecalcStatusIdle {
			t.Fatalf("row %d recalc_status=%q, want idle", i, rec.RecalcStatus)
		}
		wantSub := float64(10+i) * 2.0
		wantTaxed := math.Round(wantSub*1.1*100) / 100
		if rec.Computed["subtotal"] != wantSub || rec.Computed["taxed"] != wantTaxed {
			t.Fatalf("row %d computed mismatch: got %+v want sub=%v taxed=%v", i, rec.Computed, wantSub, wantTaxed)
		}
	}
}

func TestAIExtractCoreAndPG17(t *testing.T) {
	// 1. Pure unit tests: prompt builder, LLM JSON parser, coercion, and heuristic extractors.
	fields := []Field{
		{FieldKey: "sku", Name: "SKU", Type: FieldTypeText, Options: map[string]any{"required": true}},
		{FieldKey: "price", Name: "Price", Type: FieldTypeCurrency, Options: map[string]any{"currency": "USD"}},
		{FieldKey: "status", Name: "Status", Type: FieldTypeSingleSelect, Options: map[string]any{
			"choices": []any{map[string]any{"value": "approved", "label": "已批准"}},
		}},
		{FieldKey: "margin", Name: "Margin", Type: FieldTypeFormula, Options: map[string]any{"expression": "price * 0.2"}},
		{FieldKey: "cost", Name: "Cost", Type: FieldTypeCurrency, Sensitive: true},
	}

	writable := FilterWritableExtractFields(fields, nil, false)
	if len(writable) != 3 {
		t.Fatalf("expected 3 writable non-sensitive non-computed fields, got %d", len(writable))
	}

	chunks := []AIExtractEvidenceChunk{
		{
			ID:          "C1",
			FileID:      "file-1",
			SourceTitle: "quote.md",
			URI:         "fdb://demo/vfs/file/file-1",
			Page:        2,
			Content:     "SKU-100 quoted at $1,250.50 with status 已批准.",
		},
	}
	prompt := BuildAIExtractPrompt(Table{Name: "Quotes", Slug: "quotes"}, writable, chunks, "Extract USD quotes")
	if !strings.Contains(prompt.System, "FDBase") || !strings.Contains(prompt.User, "SKU-100") || !strings.Contains(prompt.User, "Extract USD quotes") {
		t.Fatalf("unexpected rendered prompt: %+v", prompt)
	}

	rawLLM := "```json\n{\"rows\":[{\"data\":{\"sku\":\"SKU-100\",\"price\":\"$1,250.50\",\"status\":\"已批准\",\"unknown\":\"ignored\"},\"sources\":{\"sku\":{\"chunk_id\":\"C1\",\"quote\":\"SKU-100\",\"confidence\":0.95}}}]}\n```"
	parsed, err := ParseLLMExtractResponse(rawLLM, writable, chunks)
	if err != nil {
		t.Fatalf("ParseLLMExtractResponse failed: %v", err)
	}
	if len(parsed) != 1 || parsed[0].Data["sku"] != "SKU-100" || parsed[0].Data["price"] != 1250.5 || parsed[0].Data["status"] != "approved" {
		t.Fatalf("unexpected parsed LLM rows: %+v", parsed)
	}
	if _, hasUnknown := parsed[0].Data["unknown"]; hasUnknown {
		t.Fatalf("unknown field should be dropped")
	}
	if src := parsed[0].CellSources["sku"]; src.Page != 2 || src.Confidence != 0.95 || src.URI != "fdb://demo/vfs/file/file-1" {
		t.Fatalf("unexpected cell source: %+v", src)
	}

	// Heuristic Markdown table extraction.
	mdChunks := []AIExtractEvidenceChunk{
		{
			ID:          "C1",
			SourceTitle: "table.md",
			URI:         "fdb://demo/tables/t#pasted-text",
			Page:        1,
			Content:     "| SKU | Price | Status |\n| --- | --- | --- |\n| SKU-200 | $88.00 | 已批准 |\n| SKU-201 | $99.50 | approved |",
		},
	}
	heurRows := ExtractRowsHeuristic(writable, mdChunks)
	if len(heurRows) != 2 || heurRows[0].Data["sku"] != "SKU-200" || heurRows[0].Data["price"] != 88.0 || heurRows[0].Data["status"] != "approved" {
		t.Fatalf("unexpected heuristic rows: %+v", heurRows)
	}

	// 2. End-to-end PG17 Store.AIExtractTable (LLM callback + upsert matching + durable staging).
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tbl, err := env.store.CreateTable(ctx, CreateTableInput{
		SpaceID: env.spaceID,
		Name:    "AI Extract Quotes",
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText, Options: map[string]any{"required": true}},
			{FieldKey: "price", Name: "Price", Type: FieldTypeCurrency},
			{FieldKey: "secret_margin", Name: "Secret Margin", Type: FieldTypeNumber, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	actor := Actor{Type: ActorUser, ID: env.userID}
	existing, err := env.store.UpsertRecord(ctx, tbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "SKU-100", "price": 900.0, "secret_margin": 42.0},
	})
	if err != nil {
		t.Fatalf("seed record: %v", err)
	}

	extractRes, err := env.store.AIExtractTable(ctx, tbl.Table.ID, AIExtractInput{
		RawText:          "SKU-100 new price USD 1,200; SKU-200 price USD 500",
		Mode:             "upsert",
		MatchFieldKey:    "sku",
		CanViewSensitive: false,
		Actor:            Actor{Type: ActorAgent, ID: "test-agent"},
		CreatedBy:        env.userID,
		ChatComplete: func(_ context.Context, _ AIExtractPrompt) (string, error) {
			return `{"rows":[{"data":{"sku":"SKU-100","price":1200},"sources":{"price":{"chunk_id":"C1","quote":"USD 1,200","confidence":0.94}}},{"data":{"sku":"SKU-200","price":500},"sources":{"price":{"chunk_id":"C1","quote":"USD 500","confidence":0.70}}}]}`, nil
		},
	})
	if err != nil {
		t.Fatalf("AIExtractTable failed: %v", err)
	}
	if extractRes.ExtractMode != AIExtractModeLLM || extractRes.Summary.UpdateCount != 1 || extractRes.Summary.InsertCount != 1 {
		t.Fatalf("unexpected AIExtractTable result: mode=%s summary=%+v", extractRes.ExtractMode, extractRes.Summary)
	}
	if extractRes.Rows[0].RecordID != existing.ID || extractRes.Rows[0].Action != "update" {
		t.Fatalf("expected upsert match to existing record %s, got %+v", existing.ID, extractRes.Rows[0])
	}
	if _, leaked := extractRes.Rows[0].BeforeData["secret_margin"]; leaked {
		t.Fatalf("sensitive field leaked in AIExtractResult BeforeData")
	}

	// Verify proposal persisted in table_staged_batches.
	staged, found, err := env.store.GetStagedBatch(ctx, tbl.Table.ID, extractRes.ProposalID)
	if err != nil || !found || staged.ExtractMode != AIExtractModeLLM {
		t.Fatalf("expected durable staged batch %s, found=%v err=%v", extractRes.ProposalID, found, err)
	}

	// 3. Heuristic fallback path when ChatComplete returns error.
	fallbackRes, err := env.store.AIExtractTable(ctx, tbl.Table.ID, AIExtractInput{
		RawText: "| SKU | Price |\n| --- | --- |\n| SKU-300 | $320.00 |",
		ChatComplete: func(_ context.Context, _ AIExtractPrompt) (string, error) {
			return "", errors.New("upstream unavailable")
		},
		ClassifyLLMError: func(_ error) string {
			return "custom-fallback-warning"
		},
		SkipPersistStaged: true,
	})
	if err != nil {
		t.Fatalf("AIExtractTable heuristic fallback failed: %v", err)
	}
	if fallbackRes.ExtractMode != AIExtractModeHeuristic || len(fallbackRes.Rows) != 1 || fallbackRes.Rows[0].AfterData["sku"] != "SKU-300" {
		t.Fatalf("unexpected heuristic fallback result: %+v", fallbackRes)
	}
	if len(fallbackRes.Warnings) == 0 || fallbackRes.Warnings[0] != "custom-fallback-warning" {
		t.Fatalf("expected custom fallback warning, got %+v", fallbackRes.Warnings)
	}
}
