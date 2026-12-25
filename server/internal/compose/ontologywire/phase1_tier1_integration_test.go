package ontologywire_test

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// spyTablesAdapter wraps *ontologywire.TablesAdapter to count full-scan vs pushdown calls.
type spyTablesAdapter struct {
	*ontologywire.TablesAdapter
	fullScans   atomic.Int32
	pagedCalls  atomic.Int32
	aggCalls    atomic.Int32
	keyLookups  atomic.Int32
	indexCalls  atomic.Int32
}

func (s *spyTablesAdapter) QueryTableRows(ctx context.Context, spaceID, tableSlug string, req ontology.TableQueryRequest) ([]ontology.BackingRecord, error) {
	s.fullScans.Add(1)
	return s.TablesAdapter.QueryTableRows(ctx, spaceID, tableSlug, req)
}

func (s *spyTablesAdapter) QueryTablePage(ctx context.Context, spaceID, tableSlug string, req ontology.TableQueryRequest) (*ontology.BackingQueryPage, error) {
	s.pagedCalls.Add(1)
	return s.TablesAdapter.QueryTablePage(ctx, spaceID, tableSlug, req)
}

func (s *spyTablesAdapter) AggregateRows(ctx context.Context, spaceID, tableSlug string, req contracts.PushdownAggregateRequest) (*contracts.PushdownAggregateResult, error) {
	s.aggCalls.Add(1)
	return s.TablesAdapter.AggregateRows(ctx, spaceID, tableSlug, req)
}

func (s *spyTablesAdapter) QueryByKeys(ctx context.Context, spaceID, tableSlug string, req contracts.PushdownKeysRequest) ([]contracts.BackingRow, error) {
	s.keyLookups.Add(1)
	return s.TablesAdapter.QueryByKeys(ctx, spaceID, tableSlug, req)
}

func (s *spyTablesAdapter) EnsurePropertyIndexes(ctx context.Context, spaceID, tableSlug string, keys []string) error {
	s.indexCalls.Add(1)
	return s.TablesAdapter.EnsurePropertyIndexes(ctx, spaceID, tableSlug, keys)
}

func TestPhase1_Tier1_SQLPushdown_Aggregates_SemiJoinTraverse_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "p1-tier1-"+uuid.NewString()[:6], "Phase 1 Tier 1 Space")
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	actor := tables.Actor{Type: "user", ID: tk.Owner.User.ID}

	ordersTbl, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "p1_orders",
		Name:    "P1 Orders",
		Fields: []tables.AddFieldInput{
			{FieldKey: "order_no", Name: "Order No", Type: tables.FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: tables.FieldTypeSingleSelect},
			{FieldKey: "status", Name: "Status", Type: tables.FieldTypeSingleSelect},
			{FieldKey: "active", Name: "Active", Type: tables.FieldTypeCheckbox},
			{FieldKey: "amount", Name: "Amount", Type: tables.FieldTypeNumber},
			{FieldKey: "cost", Name: "Cost", Type: tables.FieldTypeCurrency},
			{FieldKey: "due_date", Name: "Due Date", Type: tables.FieldTypeDate},
			{FieldKey: "customer_code", Name: "Customer Code", Type: tables.FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable(orders): %v", err)
	}
	custTbl, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "p1_customers",
		Name:    "P1 Customers",
		Fields: []tables.AddFieldInput{
			{FieldKey: "code", Name: "Code", Type: tables.FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: tables.FieldTypeSingleSelect},
			{FieldKey: "name", Name: "Name", Type: tables.FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable(customers): %v", err)
	}
	invTbl, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "p1_invoices",
		Name:    "P1 Invoices",
		Fields: []tables.AddFieldInput{
			{FieldKey: "inv_no", Name: "Invoice No", Type: tables.FieldTypeText},
			{FieldKey: "total", Name: "Total", Type: tables.FieldTypeNumber},
			{FieldKey: "margin_secret", Name: "Margin Secret", Type: tables.FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable(invoices): %v", err)
	}

	// Bulk insert 60 orders, 10 customers, 10 invoices via UNNEST.
	custVals := make([]tables.BulkRowValue, 10)
	for i := 0; i < 10; i++ {
		reg := "EU"
		if i%2 == 1 {
			reg = "APAC"
		}
		custVals[i] = tables.BulkRowValue{
			Data: map[string]any{
				"code":   fmt.Sprintf("CUST-%02d", i),
				"region": reg,
				"name":   fmt.Sprintf("Customer %02d", i),
			},
		}
	}
	custBulk, err := tblStore.BulkRecords(ctx, custTbl.Table.ID, actor, tables.BulkRecordsInput{Action: "update", ValuesList: custVals})
	if err != nil {
		t.Fatalf("BulkRecords(customers): %v", err)
	}

	invVals := make([]tables.BulkRowValue, 10)
	for i := 0; i < 10; i++ {
		invVals[i] = tables.BulkRowValue{
			Data: map[string]any{
				"inv_no":        fmt.Sprintf("INV-%02d", i),
				"total":         float64((i + 1) * 100),
				"margin_secret": "TOP-SECRET-MARGIN",
			},
		}
	}
	invBulk, err := tblStore.BulkRecords(ctx, invTbl.Table.ID, actor, tables.BulkRecordsInput{Action: "update", ValuesList: invVals})
	if err != nil {
		t.Fatalf("BulkRecords(invoices): %v", err)
	}

	ordVals := make([]tables.BulkRowValue, 60)
	for i := 0; i < 60; i++ {
		reg := "EU"
		status := "open"
		active := true
		if i%2 == 1 {
			reg = "APAC"
		}
		if i%6 == 0 {
			status = "archived"
			active = false
		}
		ordVals[i] = tables.BulkRowValue{
			Data: map[string]any{
				"order_no":      fmt.Sprintf("ORD-%03d", i),
				"region":        reg,
				"status":        status,
				"active":        active,
				"amount":        float64((i + 1) * 10),
				"cost":          map[string]any{"amount": float64((i + 1) * 4), "currency": "USD"},
				"due_date":      fmt.Sprintf("2026-%02d-15", (i%12)+1),
				"customer_code": fmt.Sprintf("CUST-%02d", i%10),
			},
		}
	}
	ordBulk, err := tblStore.BulkRecords(ctx, ordersTbl.Table.ID, actor, tables.BulkRecordsInput{Action: "update", ValuesList: ordVals})
	if err != nil {
		t.Fatalf("BulkRecords(orders): %v", err)
	}

	spy := &spyTablesAdapter{TablesAdapter: &ontologywire.TablesAdapter{Store: tblStore}}
	svc := ontology.NewService(ontology.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		NativeTables: spy,
		Spaces:       &ontologywire.SpaceStoreAdapter{Store: tk.Store, Auth: tk.Auth},
	})

	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "erp_p1",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "order",
				PrimaryKey:    "order_id",
				TitleProperty: "order_no",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "p1_orders"},
				Properties: []extsdk.PropertyDef{
					{Key: "order_id", Type: extsdk.PropTypeText},
					{Key: "order_no", Type: extsdk.PropTypeText},
					{Key: "region", Type: extsdk.PropTypeSingleSelect},
					{Key: "status", Type: extsdk.PropTypeSingleSelect},
					{Key: "active", Type: extsdk.PropTypeBoolean},
					{Key: "amount", Type: extsdk.PropTypeNumber},
					{Key: "cost", Type: extsdk.PropTypeCurrency, Sensitivity: extsdk.SensitivityRestricted},
					{Key: "due_date", Type: extsdk.PropTypeDate},
					{Key: "customer_code", Type: extsdk.PropTypeText},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					// Combines positive GIN `in` AND negated `!=` (Red-Team Fix #1).
					RowFilter: "principal.role in ['owner', 'admin'] || (object.region in principal.attrs.regions && object.status != 'archived')",
					PropertyMasks: []extsdk.PropertyMaskDef{
						{Property: "cost", AllowWhen: "principal.role in ['owner', 'admin']"},
					},
				},
			},
			{
				ID:            "customer",
				PrimaryKey:    "customer_id",
				TitleProperty: "name",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "p1_customers"},
				Properties: []extsdk.PropertyDef{
					{Key: "customer_id", Type: extsdk.PropTypeText},
					{Key: "code", Type: extsdk.PropTypeText},
					{Key: "region", Type: extsdk.PropTypeSingleSelect},
					{Key: "name", Type: extsdk.PropTypeText},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					RowFilter: "principal.role in ['owner', 'admin'] || object.region in principal.attrs.regions",
				},
			},
			{
				ID:            "invoice",
				PrimaryKey:    "invoice_id",
				TitleProperty: "inv_no",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "p1_invoices"},
				Properties: []extsdk.PropertyDef{
					{Key: "invoice_id", Type: extsdk.PropTypeText},
					{Key: "inv_no", Type: extsdk.PropTypeText},
					{Key: "total", Type: extsdk.PropTypeNumber},
					{Key: "margin_secret", Type: extsdk.PropTypeText, Sensitivity: extsdk.SensitivityRestricted},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					PropertyMasks: []extsdk.PropertyMaskDef{
						{Property: "margin_secret", AllowWhen: "principal.role in ['owner', 'admin']"},
					},
				},
			},
		},
		LinkTypes: []extsdk.LinkTypeDef{
			{
				ID:          "order_to_customer",
				From:        "order",
				To:          "customer",
				Cardinality: extsdk.CardinalityManyToOne,
				Storage:     extsdk.LinkStorageJoin,
				Join:        &extsdk.LinkJoinDef{FromProperty: "customer_code", ToProperty: "code"},
			},
			{
				ID:          "customer_to_invoice",
				From:        "customer",
				To:          "invoice",
				Cardinality: extsdk.CardinalityOneToMany,
				Storage:     extsdk.LinkStorageLinkTable,
			},
		},
	}

	if _, _, err := svc.UpsertSchema(ctx, tk.Org.ID, sp.ID, sp.Slug, tk.Owner.User.ID, schema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}
	if spy.indexCalls.Load() == 0 {
		t.Fatalf("expected UpsertSchema to best-effort provision partial B-Tree indexes via EnsurePropertyIndexes")
	}

	// Create link_table links: customer i -> invoice i.
	for i := 0; i < 10; i++ {
		if _, err := svc.CreateLink(ctx, sp.ID, sp.Slug, "erp_p1", "customer_to_invoice", custBulk.Records[i].ID, invBulk.Records[i].ID, tk.Owner.User.ID, nil); err != nil {
			t.Fatalf("CreateLink(%d): %v", i, err)
		}
	}

	euMember := extsdk.Principal{
		OrgID:  tk.Org.ID,
		UserID: "u-eu-rep",
		Role:   "member",
		Attrs:  map[string]any{"regions": []string{"EU"}},
	}

	// 1. Single-RTT SQL AggregateRows pushdown + OSP (EU & status != archived) + Filter (active == true, due_date <= 2026-06-30).
	// Must execute with ZERO full-table scans!
	spy.fullScans.Store(0)
	spy.aggCalls.Store(0)
	qRes, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, euMember, ontology.QueryObjectsInput{
		Namespace:  "erp_p1",
		ObjectType: "order",
		Filters: []ontology.FilterClause{
			{Property: "active", Op: "eq", Value: true},
			{Property: "due_date", Op: "lte", Value: "2026-06-30"},
		},
		Aggregates: []ontology.AggregateSpec{
			{Alias: "order_cnt", Op: "count"},
			{Alias: "sum_amt", Op: "sum", Property: "amount"},
			{Alias: "max_amt", Op: "max", Property: "amount"},
		},
		Sort:  []ontology.SortSpec{{Property: "amount", Desc: true}},
		Limit: 5,
	})
	if err != nil {
		t.Fatalf("QueryObjects with Aggregates: %v", err)
	}
	if spy.aggCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 AggregateRows SQL pushdown call, got %d", spy.aggCalls.Load())
	}
	if spy.fullScans.Load() != 0 {
		t.Fatalf("expected ZERO full-table QueryTableRows scans during SQL aggregate query, got %d", spy.fullScans.Load())
	}
	if qRes.Total == 0 || qRes.Aggregations["order_cnt"] != qRes.Total {
		t.Fatalf("expected non-zero matching total == order_cnt, got total=%d aggs=%+v", qRes.Total, qRes.Aggregations)
	}
	for _, it := range qRes.Items {
		if it.Properties["region"] != "EU" || it.Properties["status"] == "archived" {
			t.Fatalf("OSP VIOLATION: unauthorized row returned: %+v", it.Properties)
		}
		if _, leaked := it.Properties["cost"]; leaked {
			t.Fatalf("PSP VIOLATION: restricted cost leaked: %+v", it.Properties)
		}
	}

	// 2. Multi-hop semi-join TraverseLinks (order -> customer [join] -> invoice [link_table])
	// MUST execute with ZERO full-table scans (only indexed QueryByKeys semi-joins)!
	spy.fullScans.Store(0)
	spy.keyLookups.Store(0)
	// ordBulk.Records[2] is EU, status=open, customer_code=CUST-02 -> custBulk[2] -> invBulk[2] (total=300).
	travRes, err := svc.TraverseLinks(ctx, sp.ID, sp.Slug, euMember, ontology.TraverseLinksInput{
		Namespace: "erp_p1",
		LinkPath:  []string{"order_to_customer", "customer_to_invoice"},
		FromIDs:   []string{ordBulk.Records[2].ID},
	})
	if err != nil {
		t.Fatalf("2-hop TraverseLinks: %v", err)
	}
	if spy.fullScans.Load() != 0 {
		t.Fatalf("expected ZERO full-table scans in 2-hop TraverseLinks, got %d", spy.fullScans.Load())
	}
	if spy.keyLookups.Load() != 3 {
		t.Fatalf("expected 3 indexed QueryByKeys semi-joins (hop0 + join + link_table), got %d", spy.keyLookups.Load())
	}
	if len(travRes.Items) != 1 || travRes.Items[0].ID != invBulk.Records[2].ID || len(travRes.Edges) != 2 {
		t.Fatalf("unexpected 2-hop traverse result: %+v", travRes)
	}
	if _, leaked := travRes.Items[0].Properties["margin_secret"]; leaked {
		t.Fatalf("PSP VIOLATION on traversed invoice: %+v", travRes.Items[0].Properties)
	}

	// 3. Composite QueryGraph (root filter + root aggregate + 2-hop traverse + target aggregate) in 1 call!
	spy.fullScans.Store(0)
	graphRes, err := svc.QueryGraph(ctx, sp.ID, sp.Slug, euMember, ontology.GraphQueryInput{
		Namespace:      "erp_p1",
		RootObjectType: "order",
		RootFilters:    []ontology.FilterClause{{Property: "order_no", Op: "eq", Value: "ORD-002"}},
		RootAggregates: []ontology.AggregateSpec{{Alias: "root_sum", Op: "sum", Property: "amount"}},
		LinkPath:       []string{"order_to_customer", "customer_to_invoice"},
		TargetAggregates: []ontology.AggregateSpec{
			{Alias: "inv_total_sum", Op: "sum", Property: "total"},
			{Alias: "inv_count", Op: "count"},
		},
	})
	if err != nil {
		t.Fatalf("QueryGraph: %v", err)
	}
	if spy.fullScans.Load() != 0 {
		t.Fatalf("expected ZERO full-table scans in QueryGraph, got %d", spy.fullScans.Load())
	}
	if graphRes.RootTotal != 1 || graphRes.TargetTotal != 1 || graphRes.TargetAggregations["inv_total_sum"] != 300.0 {
		t.Fatalf("unexpected QueryGraph result: %+v", graphRes)
	}
	if _, leaked := graphRes.TargetItems[0].Properties["margin_secret"]; leaked {
		t.Fatalf("PSP VIOLATION in QueryGraph target item: %+v", graphRes.TargetItems[0].Properties)
	}
}

func TestPhase1_RedTeamFix1_NegationAndNumericCoercionEquivalence_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "rt1-eq-"+uuid.NewString()[:6], "RedTeam1 Equivalence Space")
	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	actor := tables.Actor{Type: "user", ID: tk.Owner.User.ID}

	tbl, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		Slug:    "rt1_items",
		Name:    "RT1 Items",
		Fields: []tables.AddFieldInput{
			{FieldKey: "code", Name: "Code", Type: tables.FieldTypeNumber},
			{FieldKey: "status", Name: "Status", Type: tables.FieldTypeSingleSelect},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}
	// Seed mixed-type JSONB values: numeric 100, string "100", numeric 200, missing code/status.
	seedRows := []map[string]any{
		{"code": 100, "status": "open"},
		{"code": "100", "status": "blocked"},
		{"code": 200, "status": "open"},
		{"status": "open"}, // missing code (NULL)
		{"code": 300},      // missing status (NULL)
	}
	for _, r := range seedRows {
		if _, err := tblStore.UpsertRecord(ctx, tbl.Table.ID, actor, tables.UpsertRecordInput{Data: r}); err != nil {
			t.Fatalf("UpsertRecord(%+v): %v", r, err)
		}
	}

	svc := ontology.NewService(ontology.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		NativeTables: &ontologywire.TablesAdapter{Store: tblStore},
	})
	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "rt1_ns",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:         "item",
				PrimaryKey: "item_id",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "rt1_items"},
				Properties: []extsdk.PropertyDef{
					{Key: "item_id", Type: extsdk.PropTypeText},
					{Key: "code", Type: extsdk.PropTypeNumber},
					{Key: "status", Type: extsdk.PropTypeSingleSelect},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					// Negated numeric AND negated status via NOT — MUST exclude both 100 and "100" AND include NULL rows!
					RowFilter: "object.code != 100 && !(object.status == 'blocked')",
				},
			},
		},
	}
	if _, _, err := svc.UpsertSchema(ctx, tk.Org.ID, sp.ID, sp.Slug, tk.Owner.User.ID, schema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}

	p := extsdk.Principal{OrgID: tk.Org.ID, UserID: "u-1", Role: "member"}
	res, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, p, ontology.QueryObjectsInput{
		Namespace:  "rt1_ns",
		ObjectType: "item",
		Limit:      50,
	})
	if err != nil {
		t.Fatalf("QueryObjects: %v", err)
	}
	// Rows surviving: {code:200, status:open}, {status:open} (code NULL), {code:300} (status NULL) => exactly 3 rows!
	if res.Total != 3 || len(res.Items) != 3 {
		t.Fatalf("RED-TEAM FIX #1 MISMATCH: expected 3 rows (excluding 100 and '100', including NULLs), got total=%d items=%+v", res.Total, res.Items)
	}
	for _, it := range res.Items {
		ok, eErr := ontology.EvalPolicyExpr("object.code != 100 && !(object.status == 'blocked')", p, it.Properties)
		if eErr != nil || !ok {
			t.Fatalf("SQL returned row rejected by EvalPolicyExpr: %+v (err=%v)", it.Properties, eErr)
		}
	}
}
