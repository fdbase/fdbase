package tables

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestPG17_P0_1_ZeroTrust_PatchCells_BulkDup_UpsertReturn_Search_Tier1AndTier2(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	pol := &contracts.TableGovernancePolicy{
		SpaceID:   env.spaceID,
		TableSlug: "p01_zero_trust",
		RowFilter: `object.region == principal.attrs.region || principal.role == 'owner'`,
		PropertyMasks: []extsdk.PropertyMaskDef{
			{Property: "margin_pct", AllowWhen: `principal.role == 'owner'`, MaskValue: nil},
			{Property: "cost_usd", AllowWhen: `principal.role == 'owner'`, MaskValue: "***"},
		},
	}
	env.store.SetGovernanceProvider(contracts.TableGovernanceProviderFunc(
		func(_ context.Context, spaceID, tableSlug string) (*contracts.TableGovernancePolicy, error) {
			if spaceID == env.spaceID && tableSlug == "p01_zero_trust" {
				return pol.Clone(), nil
			}
			return nil, nil
		},
	))

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "p01_zero_trust",
		Name:    "P0-1 Zero Trust",
		Fields: []AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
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

	apacRec, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"title":       "APAC Deal Alpha",
			"region":      "APAC",
			"cost_usd":    1234.5,
			"margin_pct":  0.47,
			"secret_code": "TOP_SECRET_NEEDLE_99",
		},
	})
	if err != nil {
		t.Fatalf("seed apac: %v", err)
	}
	euRec, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"title":       "EU Confidential Deal",
			"region":      "EU",
			"cost_usd":    9876.5,
			"margin_pct":  0.88,
			"secret_code": "EU_SECRET_77",
		},
	})
	if err != nil {
		t.Fatalf("seed eu: %v", err)
	}

	verifyAll := func(tier string) {
		t.Helper()

		// 1. PatchRecordCells OSP check: APAC member MUST NOT patch EU row.
		if _, err := env.store.PatchRecordCells(apacCtx, tws.Table.ID, euRec.ID, actor, PatchRecordCellsInput{
			Cells: map[string]any{"title": "Hijacked EU"},
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("[%s] PatchRecordCells OSP bypass: expected ErrNotFound for EU row, got %v", tier, err)
		}

		// 2. PatchRecordCells 409 CellConflictDetail MUST NOT leak PSP-masked/stripped CurrentValue!
		_, err := env.store.PatchRecordCells(apacCtx, tws.Table.ID, apacRec.ID, actor, PatchRecordCellsInput{
			Cells: map[string]any{"cost_usd": 1.0, "margin_pct": 0.01},
			BaseFieldHashes: map[string]string{
				"cost_usd":   "forged_hash_1",
				"margin_pct": "forged_hash_2",
			},
		})
		var cErr *CellConflictError
		if !errors.As(err, &cErr) || len(cErr.Conflicts) != 2 {
			t.Fatalf("[%s] expected CellConflictError with 2 conflicts, got %v", tier, err)
		}
		for _, c := range cErr.Conflicts {
			switch c.FieldKey {
			case "cost_usd":
				if c.CurrentValue != "***" || c.CurrentHash != "" {
					t.Fatalf("[%s] 409 leaked PSP masked cost_usd: %+v", tier, c)
				}
			case "margin_pct":
				if c.CurrentValue != nil || c.CurrentHash != "" {
					t.Fatalf("[%s] 409 leaked PSP stripped margin_pct: %+v", tier, c)
				}
			}
		}

		// 3. PatchRecordCells success return MUST enforce PSP masking!
		patched, err := env.store.PatchRecordCells(apacCtx, tws.Table.ID, apacRec.ID, actor, PatchRecordCellsInput{
			Cells: map[string]any{"title": "APAC Deal Alpha " + tier},
		})
		if err != nil {
			t.Fatalf("[%s] PatchRecordCells apac: %v", tier, err)
		}
		if patched.Data["cost_usd"] != "***" {
			t.Fatalf("[%s] PatchRecordCells return leaked cost_usd: %+v", tier, patched.Data)
		}
		if _, leaked := patched.Data["margin_pct"]; leaked {
			t.Fatalf("[%s] PatchRecordCells return leaked margin_pct: %+v", tier, patched.Data)
		}

		// 4. UpsertRecord OSP check + PSP on return!
		if _, err := env.store.UpsertRecord(apacCtx, tws.Table.ID, actor, UpsertRecordInput{
			RecordID: euRec.ID,
			Data:     map[string]any{"title": "Hijacked EU Upsert"},
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("[%s] UpsertRecord OSP bypass: expected ErrNotFound, got %v", tier, err)
		}
		upserted, err := env.store.UpsertRecord(apacCtx, tws.Table.ID, actor, UpsertRecordInput{
			RecordID: apacRec.ID,
			Data:     map[string]any{"title": "APAC Deal Alpha " + tier},
		})
		if err != nil {
			t.Fatalf("[%s] UpsertRecord apac: %v", tier, err)
		}
		if upserted.Data["cost_usd"] != "***" {
			t.Fatalf("[%s] UpsertRecord return leaked cost_usd: %+v", tier, upserted.Data)
		}
		if _, leaked := upserted.Data["margin_pct"]; leaked {
			t.Fatalf("[%s] UpsertRecord return leaked margin_pct: %+v", tier, upserted.Data)
		}

		// 5. BulkRecords(action="duplicate") MUST NOT clone OSP-hidden EU row AND MUST apply PSP to return!
		dupRes, err := env.store.BulkRecords(apacCtx, tws.Table.ID, actor, BulkRecordsInput{
			Action:    "duplicate",
			RecordIDs: []string{euRec.ID, apacRec.ID},
		})
		if err != nil {
			t.Fatalf("[%s] BulkRecords duplicate: %v", tier, err)
		}
		if dupRes.Inserted != 1 || len(dupRes.Records) != 1 {
			t.Fatalf("[%s] BulkRecords duplicate cloned OSP-hidden EU row! res=%+v", tier, dupRes)
		}
		if dupRes.Records[0].Data["region"] != "APAC" || dupRes.Records[0].Data["cost_usd"] != "***" {
			t.Fatalf("[%s] BulkRecords duplicate leaked PSP or wrong row: %+v", tier, dupRes.Records[0].Data)
		}
		if _, leaked := dupRes.Records[0].Data["margin_pct"]; leaked {
			t.Fatalf("[%s] BulkRecords duplicate leaked margin_pct: %+v", tier, dupRes.Records[0].Data)
		}
		// Clean up duplicated row so counts stay clean for Tier-2 pass.
		if err := env.store.SoftDeleteRecord(ownerCtx, tws.Table.ID, dupRes.RecordIDs[0], actor); err != nil {
			t.Fatalf("[%s] cleanup dup row: %v", tier, err)
		}

		// 6. SearchRecords: OSP + zero blind-injection oracle (Sensitive & PSP) + wildcard escaping + Tier-2!
		if hits, err := env.store.SearchRecords(apacCtx, []string{env.spaceID}, "EU Confidential", 10, false); err != nil || len(hits) != 0 {
			t.Fatalf("[%s] SearchRecords leaked OSP-hidden EU row: hits=%+v err=%v", tier, hits, err)
		}
		if hits, err := env.store.SearchRecords(apacCtx, []string{env.spaceID}, "TOP_SECRET_NEEDLE", 10, false); err != nil || len(hits) != 0 {
			t.Fatalf("[%s] SearchRecords blind-injection oracle on Sensitive column: hits=%+v err=%v", tier, hits, err)
		}
		if hits, err := env.store.SearchRecords(apacCtx, []string{env.spaceID}, "1234.5", 10, false); err != nil || len(hits) != 0 {
			t.Fatalf("[%s] SearchRecords blind-injection oracle on PSP masked cost_usd: hits=%+v err=%v", tier, hits, err)
		}
		if hits, err := env.store.SearchRecords(apacCtx, []string{env.spaceID}, "0.47", 10, false); err != nil || len(hits) != 0 {
			t.Fatalf("[%s] SearchRecords blind-injection oracle on PSP stripped margin_pct: hits=%+v err=%v", tier, hits, err)
		}
		if hits, err := env.store.SearchRecords(apacCtx, []string{env.spaceID}, "%", 10, false); err != nil || len(hits) != 0 {
			t.Fatalf("[%s] SearchRecords failed to escape LIKE wildcard %%: hits=%+v err=%v", tier, hits, err)
		}
		if hits, err := env.store.SearchRecords(apacCtx, []string{env.spaceID}, "_", 10, false); err != nil || len(hits) != 0 {
			t.Fatalf("[%s] SearchRecords failed to escape LIKE wildcard _: hits=%+v err=%v", tier, hits, err)
		}
		visHits, err := env.store.SearchRecords(apacCtx, []string{env.spaceID}, "APAC Deal Alpha", 10, false)
		if err != nil || len(visHits) != 1 || visHits[0].RecordID != apacRec.ID {
			t.Fatalf("[%s] SearchRecords failed to find visible APAC row: hits=%+v err=%v", tier, visHits, err)
		}
		if _, leaked := visHits[0].Data["secret_code"]; leaked {
			t.Fatalf("[%s] SearchRecords leaked secret_code: %+v", tier, visHits[0].Data)
		}
		if visHits[0].Data["cost_usd"] != "***" {
			t.Fatalf("[%s] SearchRecords leaked cost_usd: %+v", tier, visHits[0].Data)
		}
		if _, leaked := visHits[0].Data["margin_pct"]; leaked {
			t.Fatalf("[%s] SearchRecords leaked margin_pct: %+v", tier, visHits[0].Data)
		}
	}

	verifyAll("tier1-jsonb")
	if _, err := env.store.PromoteTableToPhysical(WithSystemGovernanceBypass(ctx), tws.Table.ID); err != nil {
		t.Fatalf("PromoteTableToPhysical: %v", err)
	}
	verifyAll("tier2-physical")
}

func TestPG17_P0_1_ZeroTrust_SSE_DynamicSensitive_OSP_PSP_And_Since(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	pol := &contracts.TableGovernancePolicy{
		SpaceID:   env.spaceID,
		TableSlug: "p01_sse_sec",
		RowFilter: `object.region == principal.attrs.region || principal.role == 'owner'`,
		PropertyMasks: []extsdk.PropertyMaskDef{
			{Property: "cost_usd", AllowWhen: `principal.role == 'owner'`, MaskValue: "***"},
			{Property: "margin_pct", AllowWhen: `principal.role == 'owner'`, MaskValue: nil},
		},
	}
	env.store.SetGovernanceProvider(contracts.TableGovernanceProviderFunc(
		func(_ context.Context, spaceID, tableSlug string) (*contracts.TableGovernancePolicy, error) {
			if spaceID == env.spaceID && tableSlug == "p01_sse_sec" {
				return pol.Clone(), nil
			}
			return nil, nil
		},
	))

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "p01_sse_sec",
		Name:    "P0-1 SSE Security",
		Fields: []AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: FieldTypeText},
			{FieldKey: "notes", Name: "Notes", Type: FieldTypeText, Sensitive: false},
			{FieldKey: "cost_usd", Name: "Cost USD", Type: FieldTypeNumber},
			{FieldKey: "margin_pct", Name: "Margin Pct", Type: FieldTypeNumber},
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

	apacRec, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"title": "APAC-1", "region": "APAC", "notes": "hello", "cost_usd": 500.0, "margin_pct": 0.35},
	})
	if err != nil {
		t.Fatalf("seed apac: %v", err)
	}
	euRec, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"title": "EU-1", "region": "EU", "notes": "secret", "cost_usd": 999.0, "margin_pct": 0.75},
	})
	if err != nil {
		t.Fatalf("seed eu: %v", err)
	}

	// 1. EU cell_patch MUST be completely dropped for APAC subscriber.
	if _, visible := env.store.FilterRealtimeEnvelopeForSubscriber(apacCtx, tws.Table.ID, false, RealtimeEnvelope{
		TableID:       tws.Table.ID,
		Rev:           1,
		Op:            RealtimeOpCellPatch,
		RecordID:      euRec.ID,
		ChangedKeys:   []string{"title"},
		ChangedFields: map[string]any{"title": "EU-1-Updated"},
	}); visible {
		t.Fatalf("SSE filter leaked OSP-hidden EU cell_patch to APAC subscriber")
	}

	// 2. APAC cell_patch MUST mask cost_usd to "***" and strip margin_pct while preserving visible title/notes.
	filtered, visible := env.store.FilterRealtimeEnvelopeForSubscriber(apacCtx, tws.Table.ID, false, RealtimeEnvelope{
		TableID:       tws.Table.ID,
		Rev:           2,
		Op:            RealtimeOpCellPatch,
		RecordID:      apacRec.ID,
		ChangedKeys:   []string{"title", "notes", "cost_usd", "margin_pct"},
		ChangedFields: map[string]any{"title": "APAC-1", "notes": "hello", "cost_usd": 500.0, "margin_pct": 0.35},
	})
	if !visible {
		t.Fatalf("expected APAC cell_patch to be visible")
	}
	if filtered.ChangedFields["title"] != "APAC-1" || filtered.ChangedFields["notes"] != "hello" {
		t.Fatalf("expected visible fields preserved, got %+v", filtered.ChangedFields)
	}
	if filtered.ChangedFields["cost_usd"] != "***" {
		t.Fatalf("expected PSP-masked cost_usd='***', got %+v", filtered.ChangedFields)
	}
	if _, leaked := filtered.ChangedFields["margin_pct"]; leaked {
		t.Fatalf("expected PSP-stripped margin_pct removed, got %+v", filtered.ChangedFields)
	}

	// 3. Dynamic Sensitive update: mark `notes` Sensitive=true AFTER connection -> immediately stripped!
	var notesFieldID string
	for _, f := range tws.Fields {
		if f.FieldKey == "notes" {
			notesFieldID = f.ID
		}
	}
	sensTrue := true
	if _, err := env.store.UpdateField(ownerCtx, tws.Table.ID, notesFieldID, UpdateFieldInput{Sensitive: &sensTrue}); err != nil {
		t.Fatalf("UpdateField sensitive=true: %v", err)
	}
	afterSens, visible := env.store.FilterRealtimeEnvelopeForSubscriber(apacCtx, tws.Table.ID, false, RealtimeEnvelope{
		TableID:       tws.Table.ID,
		Rev:           3,
		Op:            RealtimeOpCellPatch,
		RecordID:      apacRec.ID,
		ChangedKeys:   []string{"title", "notes"},
		ChangedFields: map[string]any{"title": "APAC-1", "notes": "now-secret"},
	})
	if !visible {
		t.Fatalf("expected envelope visible after dynamic sensitive")
	}
	if _, leaked := afterSens.ChangedFields["notes"]; leaked {
		t.Fatalf("dynamic sensitive field `notes` leaked after UpdateField: %+v", afterSens.ChangedFields)
	}

	// 4. SubscribeSince: replay buffered events + gap invalidation hint.
	hub := NewRealtimeHub()
	hub.Publish(RealtimeEnvelope{TableID: tws.Table.ID, Rev: 1, Op: RealtimeOpCellPatch, RecordID: apacRec.ID})
	hub.Publish(RealtimeEnvelope{TableID: tws.Table.ID, Rev: 2, Op: RealtimeOpCellPatch, RecordID: apacRec.ID})
	hub.Publish(RealtimeEnvelope{TableID: tws.Table.ID, Rev: 3, Op: RealtimeOpCellPatch, RecordID: apacRec.ID})

	_, _, missed, needsInv, curRev, unsub1 := hub.SubscribeSince(tws.Table.ID, 1)
	defer unsub1()
	if needsInv || curRev != 3 || len(missed) != 2 || missed[0].Rev != 2 || missed[1].Rev != 3 {
		t.Fatalf("SubscribeSince(1) expected 2 missed events without invalidation, got missed=%d needsInv=%v curRev=%d", len(missed), needsInv, curRev)
	}

	_, _, _, needsInvGap, _, unsub2 := hub.SubscribeSince(tws.Table.ID, 999)
	defer unsub2()
	if !needsInvGap {
		t.Fatalf("SubscribeSince(999) expected needsInvalidation=true for out-of-range rev")
	}
}

func TestPG17_P0_2_HITL_ApprovalGates_AllPaths_And_AtomicIdempotentHook(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	hub := NewRealtimeHub()
	env.store.SetRealtimeHub(hub)

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:              env.orgID,
		SpaceID:            env.spaceID,
		Slug:               "quotes_p02",
		Name:               "Quotes P0-2",
		ApprovalLockFields: []string{"quote_price_usd"},
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "notes", Name: "Notes", Type: FieldTypeText},
			{FieldKey: "quote_price_usd", Name: "Quote Price USD", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// Configure real external_connector_slug via view external_config and switch to external_projection.
	if _, err := env.store.CreateView(ctx, tws.Table.ID, "External Sync", ViewKindGrid, map[string]any{
		"external_config": map[string]any{"external_connector_slug": "ext-conn-feishu-bitable"},
	}); err != nil {
		t.Fatalf("CreateView external_config: %v", err)
	}
	extMode := BackingModeExternalProjection
	if _, err := env.store.UpdateTable(ctx, tws.Table.ID, UpdateTableInput{BackingMode: &extMode}); err != nil {
		t.Fatalf("UpdateTable external_projection: %v", err)
	}

	actor := Actor{Type: ActorUser, ID: env.userID}

	// 1. ApprovalRequester == nil MUST NOT leave permanent orphan batches in table_staged_batches!
	env.store.SetApprovalRequester(nil)
	_, err = env.store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "ORPHAN-1", "quote_price_usd": 100.0},
	})
	var appErrNil *ApprovalRequiredError
	if !errors.As(err, &appErrNil) || appErrNil.BatchID != "" {
		t.Fatalf("expected ApprovalRequiredError with empty BatchID when ApprovalRequester==nil, got %v", err)
	}
	stagedList, err := env.store.ListStagedBatches(ctx, tws.Table.ID)
	if err != nil || len(stagedList) != 0 {
		t.Fatalf("ApprovalRequester==nil left orphan staged batches: %+v err=%v", stagedList, err)
	}

	// Attach spy ApprovalRequester and flaky-then-ok WritebackEnqueuer.
	appSpy := &spyApprovalRequester{}
	env.store.SetApprovalRequester(appSpy)

	var wbFailOnce atomic.Bool
	wbFailOnce.Store(true)
	var wbInputs []extsdk.WritebackEnqueueInput
	env.store.SetWritebackEnqueuer(writebackEnqueuerFunc(func(_ context.Context, in extsdk.WritebackEnqueueInput) (*extsdk.WritebackOutboxItem, error) {
		wbInputs = append(wbInputs, in)
		if wbFailOnce.Swap(false) {
			return nil, errors.New("simulated transient writeback failure")
		}
		return &extsdk.WritebackOutboxItem{ID: uuid.NewString(), Status: string(extsdk.WritebackStatusPending), IdempotencyKey: in.IdempotencyKey}, nil
	}))

	// 2. CSV Import MUST hit approval_lock_fields on Tier-1!
	csvBody := "sku,quote_price_usd\nSKU-CSV-1,8888\n"
	if _, err := env.store.ImportCSV(ctx, tws.Table.ID, actor, strings.NewReader(csvBody)); !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("Tier-1 ImportCSV bypassed approval_lock_fields! got err=%v", err)
	}

	// Approve the staged CSV import -> verify ConnectorSlug == "ext-conn-feishu-bitable" AND atomic idempotency across retry!
	appSpy.mu.Lock()
	csvReq := appSpy.requests[len(appSpy.requests)-1]
	appSpy.mu.Unlock()
	hook := env.store.ApprovalHook()
	approveEvt := extsdk.ApprovalEvent{
		ApprovalID: "app-csv-1",
		Kind:       ApprovalKindTableMutation,
		SpaceID:    env.spaceID,
		Status:     "approved",
		ActorID:    env.userID,
		Payload:    csvReq.Payload,
	}
	// First call: local DB commits atomically, then simulated writeback failure returns error.
	if err := hook.OnApprovalDecided(ctx, approveEvt); err == nil {
		t.Fatalf("expected simulated writeback failure on first OnApprovalDecided")
	}
	// Second call (retry): MUST NOT double-insert local row, MUST enqueue writeback with real ConnectorSlug!
	if err := hook.OnApprovalDecided(ctx, approveEvt); err != nil {
		t.Fatalf("retry OnApprovalDecided failed: %v", err)
	}
	// Third call (duplicate delivery): idempotent no-op!
	if err := hook.OnApprovalDecided(ctx, approveEvt); err != nil {
		t.Fatalf("third idempotent OnApprovalDecided failed: %v", err)
	}
	qAfterCSV, err := env.store.QueryRecords(ctx, tws.Table.ID, QueryRecordsInput{Limit: 10})
	if err != nil || len(qAfterCSV.Items) != 1 {
		t.Fatalf("expected exactly 1 row after atomic approval + retry (zero double-insert!), got %d err=%v", len(qAfterCSV.Items), err)
	}
	if len(wbInputs) != 2 || wbInputs[1].ConnectorSlug != "ext-conn-feishu-bitable" {
		t.Fatalf("expected Writeback ConnectorSlug='ext-conn-feishu-bitable' (2 attempts, 0 on 3rd), got %+v", wbInputs)
	}
	rec := qAfterCSV.Items[0]

	// 3. UpsertRecord with ReplaceData: true omitting locked field quote_price_usd MUST be intercepted!
	if _, err := env.store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		RecordID:    rec.ID,
		Data:        map[string]any{"sku": "SKU-CSV-1"},
		ReplaceData: true,
	}); !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("ReplaceData:true bypassed approval_lock_fields! got err=%v", err)
	}
	// Confirm quote_price_usd was NOT cleared.
	stillIntact, err := env.store.GetRecord(ctx, tws.Table.ID, rec.ID, true)
	if err != nil || stillIntact.Data["quote_price_usd"] != 8888.0 {
		t.Fatalf("ReplaceData:true mutated locked field before approval: %+v", stillIntact.Data)
	}

	// 4. BulkRecords(action="delete") & SoftDeleteRecord MUST be intercepted by approval_lock_fields!
	if _, err := env.store.BulkRecords(ctx, tws.Table.ID, actor, BulkRecordsInput{
		Action:    "delete",
		RecordIDs: []string{rec.ID},
	}); !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("BulkRecords(delete) bypassed approval_lock_fields! got err=%v", err)
	}
	if err := env.store.SoftDeleteRecord(ctx, tws.Table.ID, rec.ID, actor); !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("SoftDeleteRecord bypassed approval_lock_fields! got err=%v", err)
	}

	// 5. UndoBatch: Locked check, approval_lock_fields check, AND realtime notification!
	ch, _, unsub := hub.Subscribe(tws.Table.ID)
	defer unsub()

	// Commit an unlocked notes edit batch so we have a batchID to test UndoBatch.
	notesBatch, err := env.store.CommitBatch(ctx, tws.Table.ID, actor, "", []BatchRowInput{
		{RecordID: rec.ID, Data: map[string]any{"notes": "v2"}},
	})
	if err != nil {
		t.Fatalf("CommitBatch notes: %v", err)
	}
	// Drain CommitBatch notify.
	select {
	case <-ch:
	case <-time.After(time.Second):
	}

	// Lock the record -> UndoBatch MUST return ErrRecordLocked!
	lockTrue := true
	if _, err := env.store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		RecordID: rec.ID,
		Data:     map[string]any{"notes": "v2"},
		Locked:   &lockTrue,
	}); err != nil {
		t.Fatalf("lock record: %v", err)
	}
	if _, err := env.store.UndoBatch(ctx, tws.Table.ID, actor, notesBatch.BatchID); !errors.Is(err, ErrRecordLocked) {
		t.Fatalf("UndoBatch bypassed curr.Locked! got err=%v", err)
	}

	// Unlock -> UndoBatch on non-locked field succeeds AND emits realtime event!
	lockFalse := false
	if _, err := env.store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		RecordID: rec.ID,
		Data:     map[string]any{"notes": "v2"},
		Locked:   &lockFalse,
	}); err != nil {
		t.Fatalf("unlock record: %v", err)
	}
	// Drain any pending event.
	for len(ch) > 0 {
		<-ch
	}
	if _, err := env.store.UndoBatch(ctx, tws.Table.ID, actor, notesBatch.BatchID); err != nil {
		t.Fatalf("UndoBatch unlocked notes batch failed: %v", err)
	}
	select {
	case ev := <-ch:
		if ev.TableID != tws.Table.ID {
			t.Fatalf("unexpected UndoBatch realtime event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("UndoBatch did not emit realtime notification")
	}

	// Commit an approved batch modifying locked quote_price_usd -> UndoBatch MUST require approval!
	lockedBatch, err := env.store.CommitBatch(WithApprovedExecution(ctx, "app-seed"), tws.Table.ID, actor, "", []BatchRowInput{
		{RecordID: rec.ID, Data: map[string]any{"quote_price_usd": 9999.0}},
	})
	if err != nil {
		t.Fatalf("CommitBatch locked field: %v", err)
	}
	if _, err := env.store.UndoBatch(ctx, tws.Table.ID, actor, lockedBatch.BatchID); !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("UndoBatch bypassed approval_lock_fields! got err=%v", err)
	}

	// 6. Approve the earlier SoftDeleteRecord ticket -> record is soft-deleted atomically!
	appSpy.mu.Lock()
	var delReq TableApprovalRequest
	for _, r := range appSpy.requests {
		if strings.Contains(string(r.Payload), `"operation":"delete"`) {
			delReq = r
			break
		}
	}
	appSpy.mu.Unlock()
	if len(delReq.Payload) == 0 {
		t.Fatalf("expected a staged delete approval request")
	}
	if err := hook.OnApprovalDecided(ctx, extsdk.ApprovalEvent{
		ApprovalID: "app-del-1",
		Kind:       ApprovalKindTableMutation,
		SpaceID:    env.spaceID,
		Status:     "approved",
		ActorID:    env.userID,
		Payload:    delReq.Payload,
	}); err != nil {
		t.Fatalf("approve delete failed: %v", err)
	}
	if _, err := env.store.GetRecord(ctx, tws.Table.ID, rec.ID, true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected approved SoftDeleteRecord to delete row, got err=%v", err)
	}
}

type writebackEnqueuerFunc func(ctx context.Context, in extsdk.WritebackEnqueueInput) (*extsdk.WritebackOutboxItem, error)

func (fn writebackEnqueuerFunc) EnqueueWriteback(ctx context.Context, in extsdk.WritebackEnqueueInput) (*extsdk.WritebackOutboxItem, error) {
	return fn(ctx, in)
}

func TestPG17_P1_5_PublicForm_BlocksAttachmentField(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "public_attach_guard",
		Name:    "Public Attach Guard",
		Fields: []AddFieldInput{
			{FieldKey: "customer_name", Name: "Customer Name", Type: FieldTypeText},
			{FieldKey: "contract_pdf", Name: "Contract PDF", Type: FieldTypeAttachment},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	form, err := env.store.CreatePublicForm(ctx, tws.Table.ID, env.userID, CreatePublicFormInput{
		Title: "Public Inquiry",
	})
	if err != nil {
		t.Fatalf("CreatePublicForm: %v", err)
	}

	def, err := env.store.GetPublicFormByToken(ctx, form.PublicToken)
	if err != nil {
		t.Fatalf("GetPublicFormByToken: %v", err)
	}
	for _, f := range def.Fields {
		if f.FieldKey == "contract_pdf" || f.Type == FieldTypeAttachment {
			t.Fatalf("P1-5 REGRESSION: public form GET exposed attachment field: %+v", f)
		}
	}

	if _, err := env.store.SubmitPublicForm(ctx, form.PublicToken, map[string]any{
		"customer_name": "Attacker",
		"contract_pdf":  []map[string]any{{"uri": "fdb://internal/vfs/file/forged"}},
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("P1-5 REGRESSION: public form POST allowed forged attachment VFS URI, got %v", err)
	}
}
