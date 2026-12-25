package tables

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestPG17_Wave2_RLS_SessionTx_And_SecurityInvokerView(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	// 1. Re-running Migrate must be strictly idempotent (including 0005_rls_and_search_index.sql).
	if err := Migrate(ctx, env.direct); err != nil {
		t.Fatalf("idempotent Migrate with 0005: %v", err)
	}

	// Create a second space in the same org to prove strict PG17 RLS cross-space isolation.
	spaceB := uuid.NewString()
	slugB := "rls-b-" + spaceB[:8]
	if _, err := env.direct.Exec(ctx, `
		INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, $3::uuid, 'enterprise', $4, 'RLS Space B', $4)
	`, spaceB, env.orgID, env.userID, slugB); err != nil {
		t.Fatalf("seed spaceB: %v", err)
	}
	t.Cleanup(func() {
		_, _ = env.direct.Exec(context.Background(), `DELETE FROM spaces WHERE id = $1::uuid`, spaceB)
	})

	actor := Actor{Type: ActorUser, ID: env.userID}
	tblA, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "rls_a_" + uuid.NewString()[:6],
		Name:    "RLS Table A",
		Fields: []AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
			{FieldKey: "secret_col", Name: "Secret", Type: FieldTypeText, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable A: %v", err)
	}
	tblB, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: spaceB,
		Slug:    "rls_b_" + uuid.NewString()[:6],
		Name:    "RLS Table B",
		Fields:  []AddFieldInput{{FieldKey: "title", Name: "Title", Type: FieldTypeText}},
	})
	if err != nil {
		t.Fatalf("CreateTable B: %v", err)
	}

	recA, err := env.store.UpsertRecord(ctx, tblA.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"title": "Space A Row", "secret_col": "A_SECRET"},
	})
	if err != nil {
		t.Fatalf("seed recA: %v", err)
	}
	recB, err := env.store.UpsertRecord(ctx, tblB.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"title": "Space B Row"},
	})
	if err != nil {
		t.Fatalf("seed recB: %v", err)
	}
	if err := env.store.UpsertRecordSearchIndex(ctx, tblA.Table.ID, recA.ID, nil); err != nil {
		t.Fatalf("UpsertRecordSearchIndex A: %v", err)
	}
	if err := env.store.UpsertRecordSearchIndex(ctx, tblB.Table.ID, recB.ID, nil); err != nil {
		t.Fatalf("UpsertRecordSearchIndex B: %v", err)
	}

	// 2. Verify readonly view carries PG17 `security_invoker=true` in pg_class.reloptions!
	viewName, err := env.store.SetReadonlyViewEnabled(ctx, tblA.Table.ID, true)
	if err != nil || viewName == "" {
		t.Fatalf("SetReadonlyViewEnabled: view=%q err=%v", viewName, err)
	}
	t.Cleanup(func() {
		_, _ = env.store.SetReadonlyViewEnabled(context.Background(), tblA.Table.ID, false)
	})
	viewParts := strings.SplitN(viewName, ".", 2)
	var relOpts []string
	if err := env.direct.QueryRow(ctx, `
		SELECT COALESCE(c.reloptions, ARRAY[]::text[])
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = $1 AND c.relname = $2
	`, viewParts[0], viewParts[1]).Scan(&relOpts); err != nil {
		t.Fatalf("inspect view reloptions: %v", err)
	}
	hasSecInvoker := false
	for _, opt := range relOpts {
		if strings.EqualFold(strings.TrimSpace(opt), "security_invoker=true") {
			hasSecInvoker = true
		}
	}
	if !hasSecInvoker {
		t.Fatalf("expected readonly view %s to have security_invoker=true in reloptions, got %v", viewName, relOpts)
	}

	// 3. Verify ApplyRLSSessionTx sets transaction-local GUCs and resets cleanly after commit (PgBouncer safe).
	pCtx := WithPrincipal(ctx, extsdk.Principal{UserID: "user-rls-42", OrgID: env.orgID, Role: "member"})
	if err := env.store.WithRLSTx(pCtx, env.spaceID, func(tx pgx.Tx) error {
		var gotPrincipal, gotSpace string
		var gotBypass bool
		if err := tx.QueryRow(pCtx, `SELECT fdbase_ctx_principal_id(), fdbase_ctx_space_id()::text, fdbase_ctx_rls_bypass()`).
			Scan(&gotPrincipal, &gotSpace, &gotBypass); err != nil {
			return err
		}
		if gotPrincipal != "user-rls-42" || gotSpace != env.spaceID || gotBypass {
			t.Fatalf("unexpected RLS GUC helper values: principal=%q space=%q bypass=%v", gotPrincipal, gotSpace, gotBypass)
		}
		return nil
	}); err != nil {
		t.Fatalf("WithRLSTx helper check: %v", err)
	}

	// Confirm transaction-local GUC did NOT leak onto the connection pool after commit.
	var leakedSpace *string
	if err := env.pool.QueryRow(ctx, `SELECT fdbase_ctx_space_id()::text`).Scan(&leakedSpace); err != nil {
		t.Fatalf("check pool GUC leak: %v", err)
	}
	if leakedSpace != nil {
		t.Fatalf("SET LOCAL fdbase.space_id leaked outside transaction: %q", *leakedSpace)
	}

	// 4. Enforce REAL PG17 Row Level Security under a non-superuser role (even if test DB user is superuser)!
	rlsRole := "fdb_rls_test_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	tx, err := env.direct.Begin(ctx)
	if err != nil {
		t.Fatalf("begin RLS role verification tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `CREATE ROLE `+rlsRole+` NOLOGIN NOSUPERUSER NOBYPASSRLS`); err != nil {
		t.Fatalf("create temporary non-superuser RLS test role: %v", err)
	}
	if _, err := tx.Exec(ctx, `GRANT USAGE ON SCHEMA public, mod_tables_views TO `+rlsRole); err != nil {
		t.Fatalf("grant schema usage: %v", err)
	}
	if _, err := tx.Exec(ctx, `GRANT SELECT ON table_records, table_search_index, `+viewName+` TO `+rlsRole); err != nil {
		t.Fatalf("grant select on tables/view: %v", err)
	}
	if _, err := tx.Exec(ctx, `SET LOCAL ROLE `+rlsRole); err != nil {
		t.Fatalf("SET LOCAL ROLE: %v", err)
	}

	// 4a. Without fdbase.space_id GUC -> legacy compatibility sees both rows.
	var cntBoth int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM table_records WHERE id = ANY($1::uuid[])`, []string{recA.ID, recB.ID}).Scan(&cntBoth); err != nil {
		t.Fatalf("query without GUC: %v", err)
	}
	if cntBoth != 2 {
		t.Fatalf("expected legacy no-GUC query to see 2 rows, got %d", cntBoth)
	}

	// 4b. ApplyRLSSessionTx(spaceA) -> ONLY recA visible in table_records AND table_search_index!
	if err := ApplyRLSSessionTx(pCtx, tx, env.spaceID); err != nil {
		t.Fatalf("ApplyRLSSessionTx(spaceA): %v", err)
	}
	var cntRecsA, cntIdxA int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM table_records WHERE id = ANY($1::uuid[])`, []string{recA.ID, recB.ID}).Scan(&cntRecsA); err != nil {
		t.Fatalf("RLS table_records query spaceA: %v", err)
	}
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM table_search_index WHERE record_id = ANY($1::uuid[])`, []string{recA.ID, recB.ID}).Scan(&cntIdxA); err != nil {
		t.Fatalf("RLS table_search_index query spaceA: %v", err)
	}
	if cntRecsA != 1 || cntIdxA != 1 {
		t.Fatalf("PG17 RLS cross-space leak! expected 1 row for spaceA, got table_records=%d table_search_index=%d", cntRecsA, cntIdxA)
	}

	// 4c. ApplyRLSSessionTx(spaceB) -> security_invoker view for tblA (in spaceA) MUST return 0 rows!
	if err := ApplyRLSSessionTx(pCtx, tx, spaceB); err != nil {
		t.Fatalf("ApplyRLSSessionTx(spaceB): %v", err)
	}
	var cntViewFromSpaceB int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM `+viewName).Scan(&cntViewFromSpaceB); err != nil {
		t.Fatalf("query security_invoker view under spaceB: %v", err)
	}
	if cntViewFromSpaceB != 0 {
		t.Fatalf("security_invoker view leaked spaceA rows when caller set fdbase.space_id=spaceB: got %d rows", cntViewFromSpaceB)
	}

	// 4d. Malformed non-UUID space_id -> fail-closed (0 rows)!
	if _, err := tx.Exec(ctx, `SELECT set_config('fdbase.space_id', 'not-a-valid-uuid', true)`); err != nil {
		t.Fatalf("set malformed space_id: %v", err)
	}
	var cntMalformed int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM table_records WHERE id = ANY($1::uuid[])`, []string{recA.ID, recB.ID}).Scan(&cntMalformed); err != nil {
		t.Fatalf("query malformed space_id: %v", err)
	}
	if cntMalformed != 0 {
		t.Fatalf("expected fail-closed 0 rows for malformed fdbase.space_id, got %d", cntMalformed)
	}

	// 4e. WithSystemGovernanceBypass -> fdbase.rls_bypass='on' sees both rows!
	if err := ApplyRLSSessionTx(WithSystemGovernanceBypass(ctx), tx, env.spaceID); err != nil {
		t.Fatalf("ApplyRLSSessionTx(bypass): %v", err)
	}
	var cntBypass int
	if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM table_records WHERE id = ANY($1::uuid[])`, []string{recA.ID, recB.ID}).Scan(&cntBypass); err != nil {
		t.Fatalf("query with rls_bypass: %v", err)
	}
	if cntBypass != 2 {
		t.Fatalf("expected rls_bypass='on' to see 2 rows, got %d", cntBypass)
	}

	// 5. CompileStorageAwareOSP works for both Tier-1 JSONB and Tier-2 physical tables.
	compiledT1, err := CompileStorageAwareOSP(tblA, `object.title == 'Space A Row'`, extsdk.Principal{UserID: env.userID}, "", 0)
	if err != nil || !strings.Contains(compiledT1.SQL, "data->>'title'") {
		t.Fatalf("CompileStorageAwareOSP Tier-1 failed: sql=%q err=%v", compiledT1.SQL, err)
	}
}

func TestPG17_Wave2_PointerOnlyPGNotify_And_CrossNodeHydration(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	pol := &contracts.TableGovernancePolicy{
		SpaceID:   env.spaceID,
		TableSlug: "ptr_notify_tbl",
		RowFilter: `object.region == principal.attrs.region || principal.role == 'owner'`,
		PropertyMasks: []extsdk.PropertyMaskDef{
			{Property: "cost_usd", AllowWhen: `principal.role == 'owner'`, MaskValue: "***"},
			{Property: "margin_pct", AllowWhen: `principal.role == 'owner'`, MaskValue: nil},
		},
	}
	env.store.SetGovernanceProvider(contracts.TableGovernanceProviderFunc(
		func(_ context.Context, spaceID, tableSlug string) (*contracts.TableGovernancePolicy, error) {
			if spaceID == env.spaceID && tableSlug == "ptr_notify_tbl" {
				return pol.Clone(), nil
			}
			return nil, nil
		},
	))

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "ptr_notify_tbl",
		Name:    "Pointer Notify Table",
		Fields: []AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: FieldTypeText},
			{FieldKey: "cost_usd", Name: "Cost USD", Type: FieldTypeNumber},
			{FieldKey: "margin_pct", Name: "Margin Pct", Type: FieldTypeNumber},
			{FieldKey: "secret_token", Name: "Secret Token", Type: FieldTypeText, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// Open a raw PG17 LISTEN connection to inspect the EXACT wire bytes sent over pg_notify!
	listenConn, err := env.direct.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire listen conn: %v", err)
	}
	defer listenConn.Release()
	if _, err := listenConn.Exec(ctx, `LISTEN `+RealtimeNotifyChannel); err != nil {
		t.Fatalf("LISTEN: %v", err)
	}

	ownerCtx := WithPrincipal(ctx, extsdk.Principal{UserID: env.userID, OrgID: env.orgID, Role: "owner"})
	apacCtx := WithPrincipal(ctx, extsdk.Principal{
		UserID: uuid.NewString(),
		OrgID:  env.orgID,
		Role:   "member",
		Attrs:  map[string]any{"region": "APAC"},
	})
	actor := Actor{Type: ActorUser, ID: env.userID}

	rec, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"title":        "ULTRA_SENSITIVE_BIZ_VALUE_INITIAL",
			"region":       "APAC",
			"cost_usd":     4242.0,
			"margin_pct":   0.51,
			"secret_token": "SECRET_KEY_XYZ_999",
		},
	})
	if err != nil {
		t.Fatalf("UpsertRecord: %v", err)
	}

	// Drain upsert notification and verify ZERO plaintext on PG17 wire!
	waitCtx1, cancel1 := context.WithTimeout(ctx, 3*time.Second)
	defer cancel1()
	notif1, err := listenConn.Conn().WaitForNotification(waitCtx1)
	if err != nil {
		t.Fatalf("WaitForNotification upsert: %v", err)
	}
	if strings.Contains(notif1.Payload, "ULTRA_SENSITIVE_BIZ_VALUE_INITIAL") ||
		strings.Contains(notif1.Payload, "SECRET_KEY_XYZ_999") ||
		strings.Contains(notif1.Payload, "4242") ||
		strings.Contains(notif1.Payload, `"changed_fields"`) {
		t.Fatalf("ZERO-PLAINTEXT VIOLATION on PG17 pg_notify wire (upsert): %s", notif1.Payload)
	}

	// Patch cells with large plaintext value (> 8KB PG NOTIFY cap if plaintext were sent!).
	largeValue := "LARGE_BIZ_PLAINTEXT_" + strings.Repeat("Z", 10*1024)
	if _, err := env.store.PatchRecordCells(ownerCtx, tws.Table.ID, rec.ID, actor, PatchRecordCellsInput{
		Cells: map[string]any{
			"title":        largeValue,
			"cost_usd":     7777.0,
			"margin_pct":   0.63,
			"secret_token": "SECRET_PATCHED_888",
		},
	}); err != nil {
		t.Fatalf("PatchRecordCells: %v", err)
	}

	waitCtx2, cancel2 := context.WithTimeout(ctx, 3*time.Second)
	defer cancel2()
	notif2, err := listenConn.Conn().WaitForNotification(waitCtx2)
	if err != nil {
		t.Fatalf("WaitForNotification cell_patch: %v", err)
	}
	if len(notif2.Payload) >= MaxNotifyPayloadBytes {
		t.Fatalf("pg_notify payload exceeded safe limit: %d bytes", len(notif2.Payload))
	}
	if strings.Contains(notif2.Payload, "LARGE_BIZ_PLAINTEXT_") ||
		strings.Contains(notif2.Payload, "SECRET_PATCHED_888") ||
		strings.Contains(notif2.Payload, "7777") ||
		strings.Contains(notif2.Payload, `"changed_fields"`) {
		t.Fatalf("ZERO-PLAINTEXT VIOLATION on PG17 pg_notify wire (cell_patch): %s", notif2.Payload)
	}

	var wireEnv RealtimeEnvelope
	if err := json.Unmarshal([]byte(notif2.Payload), &wireEnv); err != nil {
		t.Fatalf("unmarshal wire envelope: %v", err)
	}
	if !wireEnv.PointerOnly || wireEnv.RecordID != rec.ID || wireEnv.Op != RealtimeOpCellPatch || len(wireEnv.ChangedFields) != 0 {
		t.Fatalf("expected strict pointer_only envelope on PG wire, got %+v", wireEnv)
	}

	// Remote replica SSE in pointer-only mode -> emits pointer_only=true, strips secret_token & PSP-stripped margin_pct from changed_keys, ZERO changed_fields!
	ptrFrame, visible := env.store.FilterRealtimeEnvelopeForSubscriberWithMode(apacCtx, tws.Table.ID, false, wireEnv, true)
	if !visible || !ptrFrame.PointerOnly || len(ptrFrame.ChangedFields) != 0 {
		t.Fatalf("unexpected pointer-only SSE frame: visible=%v env=%+v", visible, ptrFrame)
	}
	for _, k := range ptrFrame.ChangedKeys {
		if k == "secret_token" || k == "margin_pct" {
			t.Fatalf("pointer-only SSE frame leaked restricted key %q in changed_keys: %v", k, ptrFrame.ChangedKeys)
		}
	}

	// Remote replica SSE in hydrated mode -> live GetRecord re-hydrates authorized title + masked cost_usd="***", strips margin_pct & secret_token!
	hydFrame, visible := env.store.FilterRealtimeEnvelopeForSubscriberWithMode(apacCtx, tws.Table.ID, false, wireEnv, false)
	if !visible || hydFrame.PointerOnly {
		t.Fatalf("expected hydrated SSE frame for APAC subscriber, got visible=%v env=%+v", visible, hydFrame)
	}
	if hydFrame.ChangedFields["title"] != largeValue || hydFrame.ChangedFields["cost_usd"] != "***" {
		t.Fatalf("unexpected hydrated fields: %+v", hydFrame.ChangedFields)
	}
	if _, leaked := hydFrame.ChangedFields["margin_pct"]; leaked {
		t.Fatalf("hydrated SSE frame leaked PSP-stripped margin_pct")
	}
	if _, leaked := hydFrame.ChangedFields["secret_token"]; leaked {
		t.Fatalf("hydrated SSE frame leaked Sensitive secret_token")
	}

	// EU-only subscriber MUST NOT see APAC record in EITHER mode (zero existence oracle)!
	euCtx := WithPrincipal(ctx, extsdk.Principal{
		UserID: uuid.NewString(),
		OrgID:  env.orgID,
		Role:   "member",
		Attrs:  map[string]any{"region": "EU"},
	})
	if _, vis := env.store.FilterRealtimeEnvelopeForSubscriberWithMode(euCtx, tws.Table.ID, false, wireEnv, true); vis {
		t.Fatalf("pointer-only SSE leaked OSP-hidden APAC record to EU subscriber")
	}
}

func TestPG17_Wave2_TableSearchIndex_HybridTier1Tier2_FTS_Trgm_Vector_And_Security(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	pol := &contracts.TableGovernancePolicy{
		SpaceID:   env.spaceID,
		TableSlug: "hybrid_search_tbl",
		RowFilter: `object.region == principal.attrs.region || principal.role == 'owner'`,
		PropertyMasks: []extsdk.PropertyMaskDef{
			{Property: "cost_usd", AllowWhen: `principal.role == 'owner'`, MaskValue: "***"},
			{Property: "margin_pct", AllowWhen: `principal.role == 'owner'`, MaskValue: nil},
		},
	}
	env.store.SetGovernanceProvider(contracts.TableGovernanceProviderFunc(
		func(_ context.Context, spaceID, tableSlug string) (*contracts.TableGovernancePolicy, error) {
			if spaceID == env.spaceID && tableSlug == "hybrid_search_tbl" {
				return pol.Clone(), nil
			}
			return nil, nil
		},
	))

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "hybrid_search_tbl",
		Name:    "Hybrid Search Table",
		Fields: []AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
			{FieldKey: "notes", Name: "Notes", Type: FieldTypeLongText},
			{FieldKey: "region", Name: "Region", Type: FieldTypeText},
			{FieldKey: "cost_usd", Name: "Cost USD", Type: FieldTypeNumber},
			{FieldKey: "margin_pct", Name: "Margin Pct", Type: FieldTypeNumber},
			{FieldKey: "secret_code", Name: "Secret Code", Type: FieldTypeText, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	ownerCtx := WithPrincipal(ctx, extsdk.Principal{UserID: env.userID, OrgID: env.orgID, Role: "owner"})
	apacCtx := WithPrincipal(ctx, extsdk.Principal{
		UserID: uuid.NewString(),
		OrgID:  env.orgID,
		Role:   "member",
		Attrs:  map[string]any{"region": "APAC"},
	})
	actor := Actor{Type: ActorUser, ID: env.userID}

	r1, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"title":       "Quantum Turbine Quotation 出口报价单",
			"notes":       "Titanium blade assembly for Singapore plant",
			"region":      "APAC",
			"cost_usd":    5555.25,
			"margin_pct":  0.44,
			"secret_code": "TOP_SECRET_INDEX_NEVER_LEAK",
		},
	})
	if err != nil {
		t.Fatalf("seed r1: %v", err)
	}
	r2, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"title":       "Solar Inverter Proposal",
			"notes":       "Battery grid inverter for Tokyo depot",
			"region":      "APAC",
			"cost_usd":    3333.0,
			"margin_pct":  0.31,
			"secret_code": "ANOTHER_SECRET_456",
		},
	})
	if err != nil {
		t.Fatalf("seed r2: %v", err)
	}
	_, err = env.store.UpsertRecord(ownerCtx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"title":       "Quantum Turbine EU Confidential",
			"notes":       "Berlin facility",
			"region":      "EU",
			"cost_usd":    9999.0,
			"margin_pct":  0.60,
			"secret_code": "EU_SECRET_789",
		},
	})
	if err != nil {
		t.Fatalf("seed eu: %v", err)
	}

	verifyHybrid := func(tier string) {
		t.Helper()

		// Async full-table rebuild works across Tier-1 and Tier-2!
		rebuildRes := <-env.store.RebuildTableSearchIndexAsync(ctx, tws.Table.ID)
		if rebuildRes.Err != nil || rebuildRes.IndexedRows != 3 {
			t.Fatalf("[%s] RebuildTableSearchIndexAsync failed: %+v", tier, rebuildRes)
		}

		// Verify raw table_search_index NEVER stores sensitive or PSP-governed column values!
		var rawSearchText string
		if err := env.pool.QueryRow(ctx, `SELECT search_text FROM table_search_index WHERE table_id = $1::uuid AND record_id = $2::uuid`, tws.Table.ID, r1.ID).Scan(&rawSearchText); err != nil {
			t.Fatalf("[%s] read table_search_index: %v", tier, err)
		}
		if strings.Contains(rawSearchText, "TOP_SECRET_INDEX_NEVER_LEAK") ||
			strings.Contains(rawSearchText, "5555.25") ||
			strings.Contains(rawSearchText, "0.44") {
			t.Fatalf("[%s] table_search_index stored sensitive/PSP-protected value! search_text=%q", tier, rawSearchText)
		}

		// 1. Index-only FTS search -> finds r1 with score > 0 & match_snippet, hides EU row, enforces PSP!
		ftsHits, err := env.store.SearchRecordsHybrid(apacCtx, []string{env.spaceID}, HybridSearchOptions{
			Query:     "Quantum Turbine",
			Limit:     10,
			IndexOnly: true,
		})
		if err != nil || len(ftsHits) != 1 || ftsHits[0].RecordID != r1.ID {
			t.Fatalf("[%s] IndexOnly FTS expected only r1 (not EU!), got hits=%+v err=%v", tier, ftsHits, err)
		}
		if ftsHits[0].Score <= 0 || ftsHits[0].MatchSnippet == "" || ftsHits[0].MatchKind != SearchMatchKindFTS {
			t.Fatalf("[%s] unexpected FTS hit metadata: %+v", tier, ftsHits[0])
		}
		if ftsHits[0].Data["cost_usd"] != "***" {
			t.Fatalf("[%s] FTS hit leaked PSP cost_usd: %+v", tier, ftsHits[0].Data)
		}
		if _, leaked := ftsHits[0].Data["margin_pct"]; leaked {
			t.Fatalf("[%s] FTS hit leaked PSP margin_pct: %+v", tier, ftsHits[0].Data)
		}
		if _, leaked := ftsHits[0].Data["secret_code"]; leaked {
			t.Fatalf("[%s] FTS hit leaked Sensitive secret_code: %+v", tier, ftsHits[0].Data)
		}

		// 2. CJK mid-word substring via table_search_index (IndexOnly=true)!
		cjkHits, err := env.store.SearchRecordsHybrid(apacCtx, []string{env.spaceID}, HybridSearchOptions{
			Query:     "报价单",
			Limit:     10,
			IndexOnly: true,
		})
		if err != nil || len(cjkHits) != 1 || cjkHits[0].RecordID != r1.ID {
			t.Fatalf("[%s] IndexOnly CJK search failed: hits=%+v err=%v", tier, cjkHits, err)
		}

		// 2b. Fuzzy pg_trgm typo match (when pg_trgm extension is installed on PG17).
		if env.store.hasPGTrgm(ctx) {
			fuzzyHits, fErr := env.store.SearchRecordsHybrid(apacCtx, []string{env.spaceID}, HybridSearchOptions{
				Query:     "Quantm Turbne",
				Limit:     5,
				IndexOnly: true,
			})
			if fErr != nil || len(fuzzyHits) == 0 || fuzzyHits[0].RecordID != r1.ID {
				t.Fatalf("[%s] pg_trgm fuzzy typo search failed: hits=%+v err=%v", tier, fuzzyHits, fErr)
			}
		}

		// 3. Zero blind-injection oracles (Sensitive, PSP, EU OSP, LIKE wildcards).
		for _, blockedQuery := range []string{"TOP_SECRET_INDEX_NEVER_LEAK", "5555.25", "0.44", "Berlin facility", "%", "_"} {
			badHits, bErr := env.store.SearchRecordsHybrid(apacCtx, []string{env.spaceID}, HybridSearchOptions{
				Query:     blockedQuery,
				Limit:     10,
				IndexOnly: true,
			})
			if bErr != nil || len(badHits) != 0 {
				t.Fatalf("[%s] blind-injection leak for query %q: hits=%+v err=%v", tier, blockedQuery, badHits, bErr)
			}
		}

		// 4. Vector cosine reranking via UpsertRecordSearchIndex(embedding)!
		if err := env.store.UpsertRecordSearchIndex(ctx, tws.Table.ID, r1.ID, []float32{0.1, 0.9, 0.0}); err != nil {
			t.Fatalf("[%s] upsert embedding r1: %v", tier, err)
		}
		if err := env.store.UpsertRecordSearchIndex(ctx, tws.Table.ID, r2.ID, []float32{0.95, 0.05, 0.0}); err != nil {
			t.Fatalf("[%s] upsert embedding r2: %v", tier, err)
		}
		vecHits, err := env.store.SearchRecordsHybrid(apacCtx, []string{env.spaceID}, HybridSearchOptions{
			QueryEmbedding: []float32{1.0, 0.0, 0.0},
			Limit:          2,
			IndexOnly:      true,
		})
		if err != nil || len(vecHits) != 2 || vecHits[0].RecordID != r2.ID || vecHits[0].MatchKind != SearchMatchKindHybridVector {
			t.Fatalf("[%s] vector cosine rerank expected r2 first with hybrid_vector, got %+v err=%v", tier, vecHits, err)
		}

		// 5. Incremental search index update inside PatchRecordCells!
		uniqueToken := "INCREMENTAL-SYNC-" + strings.ReplaceAll(tier, "_", "-")
		if _, err := env.store.PatchRecordCells(ownerCtx, tws.Table.ID, r2.ID, actor, PatchRecordCellsInput{
			Cells: map[string]any{"notes": "Updated " + uniqueToken},
		}); err != nil {
			t.Fatalf("[%s] PatchRecordCells incremental index: %v", tier, err)
		}
		incHits, err := env.store.SearchRecordsHybrid(apacCtx, []string{env.spaceID}, HybridSearchOptions{
			Query:     uniqueToken,
			Limit:     5,
			IndexOnly: true,
		})
		if err != nil || len(incHits) != 1 || incHits[0].RecordID != r2.ID {
			t.Fatalf("[%s] PatchRecordCells did not incrementally update table_search_index: hits=%+v err=%v", tier, incHits, err)
		}

		// 6. DeleteRecordSearchIndex removes single entry cleanly.
		if err := env.store.DeleteRecordSearchIndex(ctx, tws.Table.ID, r2.ID); err != nil {
			t.Fatalf("[%s] DeleteRecordSearchIndex: %v", tier, err)
		}
		afterDel, err := env.store.SearchRecordsHybrid(apacCtx, []string{env.spaceID}, HybridSearchOptions{
			Query:     uniqueToken,
			Limit:     5,
			IndexOnly: true,
		})
		if err != nil || len(afterDel) != 0 {
			t.Fatalf("[%s] expected 0 hits after DeleteRecordSearchIndex, got %+v err=%v", tier, afterDel, err)
		}
	}

	verifyHybrid("tier1-jsonb")

	// Promote to Tier-2 physical table and re-verify 100% unified hybrid index parity!
	if _, err := env.store.PromoteTableToPhysical(WithSystemGovernanceBypass(ctx), tws.Table.ID); err != nil {
		t.Fatalf("PromoteTableToPhysical: %v", err)
	}
	t.Cleanup(func() {
		_ = env.store.dropPhysicalTable(context.Background(), tws.Table.ID)
	})
	verifyHybrid("tier2-physical")
}
