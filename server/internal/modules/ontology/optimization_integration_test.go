package ontology_test

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type countingNativeTableBackend struct {
	*memNativeTableBackend
	queryCounts    map[string]*atomic.Int32
	lastFilterSQL  map[string]string
	enforceJSONBPK bool
}

func newCountingNativeTableBackend() *countingNativeTableBackend {
	return &countingNativeTableBackend{
		memNativeTableBackend: newMemNativeTableBackend(),
		queryCounts:           make(map[string]*atomic.Int32),
		lastFilterSQL:         make(map[string]string),
	}
}

func (c *countingNativeTableBackend) countFor(tableSlug string) int32 {
	c.mu.RLock()
	ctr := c.queryCounts[tableSlug]
	c.mu.RUnlock()
	if ctr == nil {
		return 0
	}
	return ctr.Load()
}

func (c *countingNativeTableBackend) lastFilterFor(tableSlug string) string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.lastFilterSQL[tableSlug]
}

func (c *countingNativeTableBackend) QueryTableRows(ctx context.Context, spaceID, tableSlug string, req ontology.TableQueryRequest) ([]ontology.BackingRecord, error) {
	c.mu.Lock()
	ctr := c.queryCounts[tableSlug]
	if ctr == nil {
		ctr = &atomic.Int32{}
		c.queryCounts[tableSlug] = ctr
	}
	c.lastFilterSQL[tableSlug] = req.FilterWhereSQL
	c.mu.Unlock()
	ctr.Add(1)
	rows, err := c.memNativeTableBackend.QueryTableRows(ctx, spaceID, tableSlug, req)
	if err != nil || !c.enforceJSONBPK || len(req.Filters) == 0 {
		return rows, err
	}
	// Simulate PG JSONB SQL filtering strictly against raw BackingRecord.Properties (before PrimaryKey backfill).
	var matched []ontology.BackingRecord
	for _, r := range rows {
		ok := true
		for _, f := range req.Filters {
			if f.Op == "in" {
				rawVal, exists := r.Properties[f.Property]
				if !exists {
					ok = false
					break
				}
				found := false
				if xs, isSlice := f.Value.([]string); isSlice {
					for _, x := range xs {
						if rawVal == x {
							found = true
							break
						}
					}
				}
				if !found {
					ok = false
					break
				}
			}
		}
		if ok {
			matched = append(matched, r)
		}
	}
	return matched, nil
}

func TestPhase0_MigrationCoveringIndexes_And_CacheInvalidation_And_TraverseShortCircuit(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}

	// 1. Verify covering migration is embedded and applied with INCLUDE columns in PG17.
	migs := ontology.EmbeddedMigrations()
	foundCovering := false
	for _, m := range migs {
		if m == "0002_ontology_links_covering_indexes.sql" {
			foundCovering = true
		}
	}
	if !foundCovering {
		t.Fatalf("expected 0002_ontology_links_covering_indexes.sql in EmbeddedMigrations, got %v", migs)
	}

	for _, idxName := range []string{"idx_ontology_links_from_covering", "idx_ontology_links_to_covering"} {
		var indexDef string
		err := tk.Pool.QueryRow(ctx, `
			SELECT indexdef FROM pg_indexes
			WHERE tablename = 'ontology_links' AND indexname = $1
		`, idxName).Scan(&indexDef)
		if err != nil {
			t.Fatalf("expected PG17 covering index %s to exist: %v", idxName, err)
		}
		if !strings.Contains(strings.ToUpper(indexDef), "INCLUDE") {
			t.Fatalf("expected %s to use INCLUDE covering columns, got: %s", idxName, indexDef)
		}
	}

	// 2. Verify CompiledOntology cache stays consistent across UpsertSchema -> UpsertTenantOverlay -> ArchiveSchema.
	sp := tk.CreateSpace(t, "p0opt-"+uuid.NewString()[:6], "Phase0 Space")
	tbl := newCountingNativeTableBackend()
	tbl.seed("orders", ontology.BackingRecord{
		ID:         "ord-1",
		Properties: map[string]any{"order_id": "ord-1", "customer_code": "C-1", "unit_price": 50.0, "qty": 4.0},
	})
	tbl.seed("customers", ontology.BackingRecord{
		ID:         "cust-1",
		Properties: map[string]any{"customer_id": "cust-1", "code": "C-1", "name": "Acme"},
	})
	tbl.seed("invoices", ontology.BackingRecord{
		ID:         "inv-1",
		Properties: map[string]any{"invoice_id": "inv-1", "amount": 200.0},
	})

	svc := ontology.NewService(ontology.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		NativeTables: tbl,
	})

	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "p0_ns",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:         "order",
				PrimaryKey: "order_id",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "orders"},
				Properties: []extsdk.PropertyDef{
					{Key: "order_id", Type: extsdk.PropTypeText},
					{Key: "customer_code", Type: extsdk.PropTypeText},
					{Key: "unit_price", Type: extsdk.PropTypeNumber},
					{Key: "qty", Type: extsdk.PropTypeNumber},
					{Key: "line_total", Type: extsdk.PropTypeFormula, Expr: "unit_price * qty"},
				},
			},
			{
				ID:         "customer",
				PrimaryKey: "customer_id",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "customers"},
				Properties: []extsdk.PropertyDef{
					{Key: "customer_id", Type: extsdk.PropTypeText},
					{Key: "code", Type: extsdk.PropTypeText},
					{Key: "name", Type: extsdk.PropTypeText},
				},
			},
			{
				ID:         "invoice",
				PrimaryKey: "invoice_id",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "invoices"},
				Properties: []extsdk.PropertyDef{
					{Key: "invoice_id", Type: extsdk.PropTypeText},
					{Key: "amount", Type: extsdk.PropTypeNumber},
				},
			},
		},
		LinkTypes: []extsdk.LinkTypeDef{
			{
				ID:          "order_customer",
				From:        "order",
				To:          "customer",
				Cardinality: extsdk.CardinalityManyToOne,
				Storage:     extsdk.LinkStorageJoin,
				Join:        &extsdk.LinkJoinDef{FromProperty: "customer_code", ToProperty: "code"},
			},
			{
				ID:          "customer_invoice",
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

	principal := extsdk.Principal{OrgID: tk.Org.ID, UserID: tk.Owner.User.ID, Role: extsdk.RoleOwner}

	// Verify AOT formula works cleanly on QueryObjects.
	qRes, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, principal, ontology.QueryObjectsInput{
		Namespace:  "p0_ns",
		ObjectType: "order",
	})
	if err != nil || len(qRes.Items) != 1 || qRes.Items[0].Properties["line_total"] != 200.0 {
		t.Fatalf("expected AOT formula line_total=200, got res=%+v err=%v", qRes, err)
	}

	// 3. TraverseLinks with non-matching FromIDs MUST short-circuit with ZERO queries to customers/invoices!
	beforeCust := tbl.countFor("customers")
	beforeInv := tbl.countFor("invoices")
	emptyTrav, err := svc.TraverseLinks(ctx, sp.ID, sp.Slug, principal, ontology.TraverseLinksInput{
		Namespace: "p0_ns",
		LinkPath:  []string{"order_customer", "customer_invoice"},
		FromIDs:   []string{"non-existent-order"},
	})
	if err != nil {
		t.Fatalf("empty TraverseLinks: %v", err)
	}
	if len(emptyTrav.Items) != 0 || len(emptyTrav.Edges) != 0 || emptyTrav.ToObjectType != "invoice" {
		t.Fatalf("unexpected empty traverse result: %+v", emptyTrav)
	}
	if tbl.countFor("customers") != beforeCust || tbl.countFor("invoices") != beforeInv {
		t.Fatalf("expected 0 target table scans on empty frontier, got customers=%d invoices=%d",
			tbl.countFor("customers")-beforeCust, tbl.countFor("invoices")-beforeInv)
	}

	// 4. LinkTable traversal with ZERO links MUST short-circuit without scanning invoices!
	beforeInv2 := tbl.countFor("invoices")
	noLinkTrav, err := svc.TraverseLinks(ctx, sp.ID, sp.Slug, principal, ontology.TraverseLinksInput{
		Namespace: "p0_ns",
		LinkPath:  []string{"order_customer", "customer_invoice"},
		FromIDs:   []string{"ord-1"},
	})
	if err != nil {
		t.Fatalf("noLink TraverseLinks: %v", err)
	}
	if len(noLinkTrav.Items) != 0 || noLinkTrav.ToObjectType != "invoice" {
		t.Fatalf("expected 0 invoice items when no links exist, got %+v", noLinkTrav)
	}
	if tbl.countFor("invoices") != beforeInv2 {
		t.Fatalf("expected 0 invoice table scans when ontology_links returns 0 rows, got %d", tbl.countFor("invoices")-beforeInv2)
	}

	// Now create link and verify 2-hop traversal succeeds using covering index!
	if _, err := svc.CreateLink(ctx, sp.ID, sp.Slug, "p0_ns", "customer_invoice", "cust-1", "inv-1", tk.Owner.User.ID, nil); err != nil {
		t.Fatalf("CreateLink: %v", err)
	}
	hitTrav, err := svc.TraverseLinks(ctx, sp.ID, sp.Slug, principal, ontology.TraverseLinksInput{
		Namespace: "p0_ns",
		LinkPath:  []string{"order_customer", "customer_invoice"},
		FromIDs:   []string{"ord-1"},
	})
	if err != nil {
		t.Fatalf("2-hop TraverseLinks: %v", err)
	}
	if len(hitTrav.Items) != 1 || hitTrav.Items[0].ID != "inv-1" || len(hitTrav.Edges) != 2 {
		t.Fatalf("expected 1 invoice & 2 edges, got %+v", hitTrav)
	}

	// 5. UpsertTenantOverlay synchronously updates cache (new formula/property immediately visible).
	_, err = svc.UpsertTenantOverlay(ctx, tk.Org.ID, sp.ID, sp.Slug, "p0_ns", tk.Owner.User.ID, map[string]any{
		"objectTypes": []any{
			map[string]any{
				"id": "order",
				"properties": []any{
					map[string]any{"key": "double_total", "type": "formula", "expr": "unit_price * qty * 2"},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("UpsertTenantOverlay: %v", err)
	}
	qRes2, err := svc.QueryObjects(ctx, sp.ID, sp.Slug, principal, ontology.QueryObjectsInput{
		Namespace:  "p0_ns",
		ObjectType: "order",
	})
	if err != nil || len(qRes2.Items) != 1 || qRes2.Items[0].Properties["double_total"] != 400.0 {
		t.Fatalf("expected updated overlay formula double_total=400 immediately after overlay write, got %+v err=%v", qRes2, err)
	}

	// 6. ArchiveSchema synchronously invalidates cache (subsequent GetSchema returns ErrNotFound).
	if err := svc.ArchiveSchema(ctx, tk.Org.ID, sp.ID, "p0_ns", tk.Owner.User.ID); err != nil {
		t.Fatalf("ArchiveSchema: %v", err)
	}
	if _, err := svc.GetSchema(ctx, sp.ID, "p0_ns"); !errors.Is(err, ontology.ErrNotFound) {
		t.Fatalf("expected ErrNotFound after ArchiveSchema cache invalidation, got %v", err)
	}
}

func TestTraverseLinks_JoinOnSynthesizedPrimaryKey_DoesNotDropRows(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "pkjoin-"+uuid.NewString()[:6], "PK Join Space")

	tbl := newCountingNativeTableBackend()
	tbl.enforceJSONBPK = true
	tbl.seed("orders", ontology.BackingRecord{
		ID:         "ord-1",
		Properties: map[string]any{"customer_ref": "cust-id-only"},
	})
	// Target row's PrimaryKey ("customer_id") exists ONLY in BackingRecord.ID, NOT inside Properties JSONB!
	tbl.seed("customers", ontology.BackingRecord{
		ID:         "cust-id-only",
		Properties: map[string]any{"name": "Acme ID-Only"},
	})

	svc := ontology.NewService(ontology.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		NativeTables: tbl,
	})
	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "pkjoin_ns",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:         "order",
				PrimaryKey: "order_id",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "orders"},
				Properties: []extsdk.PropertyDef{
					{Key: "order_id", Type: extsdk.PropTypeText},
					{Key: "customer_ref", Type: extsdk.PropTypeText},
				},
			},
			{
				ID:         "customer",
				PrimaryKey: "customer_id",
				Backing:    extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "customers"},
				Properties: []extsdk.PropertyDef{
					{Key: "customer_id", Type: extsdk.PropTypeText},
					{Key: "name", Type: extsdk.PropTypeText},
				},
			},
		},
		LinkTypes: []extsdk.LinkTypeDef{
			{
				ID:          "order_to_customer_pk",
				From:        "order",
				To:          "customer",
				Cardinality: extsdk.CardinalityManyToOne,
				Storage:     extsdk.LinkStorageJoin,
				Join:        &extsdk.LinkJoinDef{FromProperty: "customer_ref", ToProperty: "customer_id"},
			},
		},
	}
	if _, _, err := svc.UpsertSchema(ctx, tk.Org.ID, sp.ID, sp.Slug, tk.Owner.User.ID, schema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}

	principal := extsdk.Principal{OrgID: tk.Org.ID, UserID: tk.Owner.User.ID, Role: extsdk.RoleOwner}
	res, err := svc.TraverseLinks(ctx, sp.ID, sp.Slug, principal, ontology.TraverseLinksInput{
		Namespace: "pkjoin_ns",
		LinkType:  "order_to_customer_pk",
		FromIDs:   []string{"ord-1"},
	})
	if err != nil {
		t.Fatalf("TraverseLinks: %v", err)
	}
	if len(res.Items) != 1 || res.Items[0].ID != "cust-id-only" || len(res.Edges) != 1 {
		t.Fatalf("expected 1 matched customer joined via synthesized PrimaryKey, got %+v", res)
	}
	if sql := tbl.lastFilterFor("customers"); sql != "" {
		t.Fatalf("expected empty JSONB FilterWhereSQL when joining on synthesized PrimaryKey, got %q", sql)
	}
}
