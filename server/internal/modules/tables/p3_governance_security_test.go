package tables

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/xuri/excelize/v2"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type spyApprovalRequester struct {
	mu       sync.Mutex
	requests []TableApprovalRequest
}

func (s *spyApprovalRequester) CreateTableApproval(_ context.Context, req TableApprovalRequest) (string, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests = append(s.requests, req)
	return "app-" + uuid.NewString()[:8], "pending", nil
}

type spyWritebackEnqueuer struct {
	mu     sync.Mutex
	inputs []extsdk.WritebackEnqueueInput
}

func (s *spyWritebackEnqueuer) EnqueueWriteback(_ context.Context, in extsdk.WritebackEnqueueInput) (*extsdk.WritebackOutboxItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.inputs = append(s.inputs, in)
	return &extsdk.WritebackOutboxItem{
		ID:             uuid.NewString(),
		Status:         string(extsdk.WritebackStatusPending),
		IdempotencyKey: in.IdempotencyKey,
	}, nil
}

type recordingEventBus struct {
	mu     sync.Mutex
	events []drivers.Event
}

func (b *recordingEventBus) Publish(_ context.Context, evt drivers.Event) error {
	b.mu.Lock()
	b.events = append(b.events, evt)
	b.mu.Unlock()
	return nil
}

func (b *recordingEventBus) Subscribe(string, drivers.EventHandler) (drivers.Subscription, error) {
	return nil, nil
}

func (b *recordingEventBus) Name() string { return "recording-test-bus" }

func (b *recordingEventBus) Close() error { return nil }

func (b *recordingEventBus) snapshot() []drivers.Event {
	b.mu.Lock()
	defer b.mu.Unlock()
	cp := make([]drivers.Event, len(b.events))
	copy(cp, b.events)
	return cp
}

func TestPG17_P3_FourSurfaceZeroTrustOSPAndPSP_Tier1AndTier2(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	pol := &contracts.TableGovernancePolicy{
		SpaceID:   env.spaceID,
		TableSlug: "deals_sec",
		RowFilter: `object.region == principal.attrs.region || principal.role == 'owner'`,
		PropertyMasks: []extsdk.PropertyMaskDef{
			{Property: "margin_pct", AllowWhen: `principal.role == 'owner'`, MaskValue: nil},
			{Property: "cost_usd", AllowWhen: `principal.role == 'owner'`, MaskValue: "***"},
		},
	}
	env.store.SetGovernanceProvider(contracts.TableGovernanceProviderFunc(
		func(_ context.Context, spaceID, tableSlug string) (*contracts.TableGovernancePolicy, error) {
			if spaceID == env.spaceID && tableSlug == "deals_sec" {
				return pol.Clone(), nil
			}
			return nil, nil
		},
	))

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "deals_sec",
		Name:    "Deals Security",
		Fields: []AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
			{FieldKey: "region", Name: "Region", Type: FieldTypeText},
			{FieldKey: "cost_usd", Name: "Cost USD", Type: FieldTypeNumber},
			{FieldKey: "margin_pct", Name: "Margin Pct", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	ownerCtx := WithPrincipal(ctx, extsdk.Principal{UserID: env.userID, OrgID: env.orgID, Role: "owner"})
	apacMemberCtx := WithPrincipal(ctx, extsdk.Principal{
		UserID: uuid.NewString(),
		OrgID:  env.orgID,
		Role:   "member",
		Attrs:  map[string]any{"region": "APAC"},
	})
	seedActor := Actor{Type: ActorUser, ID: env.userID}

	apacRec, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, seedActor, UpsertRecordInput{
		Data: map[string]any{"title": "APAC Deal", "region": "APAC", "cost_usd": 1200.5, "margin_pct": 0.42},
		CellSources: map[string]CellSource{
			"title":      {URI: "fdb://sales/vfs/file/doc-1", Snippet: "APAC quote"},
			"margin_pct": {URI: "fdb://sales/vfs/file/doc-1", Snippet: "SECRET MARGIN 42%"},
		},
	})
	if err != nil {
		t.Fatalf("seed APAC: %v", err)
	}
	euRec, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, seedActor, UpsertRecordInput{
		Data: map[string]any{"title": "EU Secret Deal", "region": "EU", "cost_usd": 9999.0, "margin_pct": 0.65},
	})
	if err != nil {
		t.Fatalf("seed EU: %v", err)
	}

	verifyEnforced := func(tierLabel string) {
		t.Helper()
		// 1. QueryRecords as APAC member -> 0% EU row leak, 0% PSP column leak.
		qRes, err := env.store.QueryRecords(apacMemberCtx, tws.Table.ID, QueryRecordsInput{
			Limit:            50,
			CanViewSensitive: true, // even if caller tries to request sensitive, PSP must still mask!
		})
		if err != nil {
			t.Fatalf("[%s] QueryRecords APAC: %v", tierLabel, err)
		}
		if len(qRes.Items) != 1 || qRes.Total != 1 || qRes.Items[0].ID != apacRec.ID {
			t.Fatalf("[%s] OSP row leak! got %d items (total=%d): %+v", tierLabel, len(qRes.Items), qRes.Total, qRes.Items)
		}
		got := qRes.Items[0]
		if _, leaked := got.Data["margin_pct"]; leaked {
			t.Fatalf("[%s] PSP strip leak: margin_pct present in Data: %+v", tierLabel, got.Data)
		}
		if got.Data["cost_usd"] != "***" {
			t.Fatalf("[%s] PSP mask leak: expected cost_usd='***', got %#v", tierLabel, got.Data["cost_usd"])
		}
		if _, leakedSrc := got.CellSources["margin_pct"]; leakedSrc {
			t.Fatalf("[%s] PSP cell_sources leak: margin_pct evidence exposed", tierLabel)
		}

		// 2. GetRecord on EU row as APAC member -> ErrNotFound (zero existence oracle).
		if _, err := env.store.GetRecord(apacMemberCtx, tws.Table.ID, euRec.ID, true); !errors.Is(err, ErrNotFound) {
			t.Fatalf("[%s] expected ErrNotFound for OSP-blocked EU record, got %v", tierLabel, err)
		}
		gotSingle, err := env.store.GetRecord(apacMemberCtx, tws.Table.ID, apacRec.ID, true)
		if err != nil {
			t.Fatalf("[%s] GetRecord APAC: %v", tierLabel, err)
		}
		if _, leaked := gotSingle.Data["margin_pct"]; leaked || gotSingle.Data["cost_usd"] != "***" {
			t.Fatalf("[%s] GetRecord PSP violation: %+v", tierLabel, gotSingle.Data)
		}

		// 3. ExportCSV as APAC member -> 0 EU rows, margin_pct header stripped, cost_usd masked.
		var csvBuf bytes.Buffer
		if err := env.store.ExportCSV(apacMemberCtx, tws.Table.ID, true, &csvBuf); err != nil {
			t.Fatalf("[%s] ExportCSV: %v", tierLabel, err)
		}
		csvText := csvBuf.String()
		if strings.Contains(csvText, "EU Secret Deal") || strings.Contains(csvText, "margin_pct") || strings.Contains(csvText, "1200.5") {
			t.Fatalf("[%s] ExportCSV leaked OSP/PSP data:\n%s", tierLabel, csvText)
		}
		csvRows, err := csv.NewReader(strings.NewReader(csvText)).ReadAll()
		if err != nil || len(csvRows) != 2 {
			t.Fatalf("[%s] expected 2 CSV rows (header + 1 APAC), got %d (err=%v)", tierLabel, len(csvRows), err)
		}

		// 4. ExportXLSX as APAC member -> 0 EU rows, Margin Pct column stripped, cost_usd masked.
		var xlsxBuf bytes.Buffer
		if err := env.store.ExportXLSX(apacMemberCtx, tws.Table.ID, true, &xlsxBuf); err != nil {
			t.Fatalf("[%s] ExportXLSX: %v", tierLabel, err)
		}
		wb, err := excelize.OpenReader(bytes.NewReader(xlsxBuf.Bytes()))
		if err != nil {
			t.Fatalf("[%s] OpenReader XLSX: %v", tierLabel, err)
		}
		defer wb.Close()
		sheetRows, err := wb.GetRows(wb.GetSheetName(0))
		if err != nil || len(sheetRows) != 2 {
			t.Fatalf("[%s] expected 2 XLSX rows, got %d (err=%v)", tierLabel, len(sheetRows), err)
		}
		joinedXLSX := strings.Join(append(sheetRows[0], sheetRows[1]...), "|")
		if strings.Contains(joinedXLSX, "EU Secret Deal") || strings.Contains(joinedXLSX, "Margin Pct") || strings.Contains(joinedXLSX, "1200.5") {
			t.Fatalf("[%s] ExportXLSX leaked OSP/PSP data: %s", tierLabel, joinedXLSX)
		}

		// 5. Owner sees both rows and unmasked sensitive fields.
		ownerRes, err := env.store.QueryRecords(ownerCtx, tws.Table.ID, QueryRecordsInput{Limit: 50, CanViewSensitive: true})
		if err != nil || len(ownerRes.Items) != 2 {
			t.Fatalf("[%s] owner expected 2 rows, got %d (err=%v)", tierLabel, len(ownerRes.Items), err)
		}
	}

	verifyEnforced("tier1_jsonb")

	// Promote to Tier-2 physical table and re-verify 100% parity!
	if _, err := env.store.PromoteTableToPhysical(WithSystemGovernanceBypass(ctx), tws.Table.ID); err != nil {
		t.Fatalf("PromoteTableToPhysical: %v", err)
	}
	verifyEnforced("tier2_physical")
}

func TestPG17_P3_ApprovalLockFieldsHITLGateAndExternalWriteback(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	appSpy := &spyApprovalRequester{}
	wbSpy := &spyWritebackEnqueuer{}
	env.store.SetApprovalRequester(appSpy)
	env.store.SetWritebackEnqueuer(wbSpy)

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:              env.orgID,
		SpaceID:            env.spaceID,
		Slug:               "quotes_hitl",
		Name:               "Quotes HITL",
		ApprovalLockFields: []string{"quote_price_usd"},
		Fields: []AddFieldInput{
			{FieldKey: "sku", Name: "SKU", Type: FieldTypeText},
			{FieldKey: "notes", Name: "Notes", Type: FieldTypeText},
			{FieldKey: "quote_price_usd", Name: "Quote Price USD", Type: FieldTypeNumber},
			{FieldKey: "discount_pct", Name: "Discount Pct", Type: FieldTypeNumber},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// Switch to external_projection backing_mode to verify WritebackEnqueuer delegation upon approval.
	extMode := BackingModeExternalProjection
	if _, err := env.store.UpdateTable(ctx, tws.Table.ID, UpdateTableInput{BackingMode: &extMode}); err != nil {
		t.Fatalf("UpdateTable backing_mode: %v", err)
	}

	// Also attach a governance rule for discount_pct > 0.1.
	env.store.SetGovernanceProvider(contracts.TableGovernanceProviderFunc(
		func(_ context.Context, spaceID, tableSlug string) (*contracts.TableGovernancePolicy, error) {
			if spaceID == env.spaceID && tableSlug == "quotes_hitl" {
				return &contracts.TableGovernancePolicy{
					SpaceID:   spaceID,
					TableSlug: tableSlug,
					ApprovalRules: []contracts.TableApprovalRule{
						{ActionID: "approve_discount", Fields: []string{"discount_pct"}, RequireApprovalWhen: `object.discount_pct > 0.1`},
					},
				}, nil
			}
			return nil, nil
		},
	))

	actor := Actor{Type: ActorUser, ID: env.userID}
	// Seed row using unlocked fields + small discount (0.05 <= 0.1 -> allowed directly!).
	rec, err := env.store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"sku": "SKU-01", "notes": "initial", "discount_pct": 0.05},
	})
	if err != nil {
		t.Fatalf("unlocked seed UpsertRecord failed: %v", err)
	}

	// 1. Direct PatchRecordCells on locked field quote_price_usd MUST be blocked & staged!
	_, err = env.store.PatchRecordCells(ctx, tws.Table.ID, rec.ID, actor, PatchRecordCellsInput{
		Cells: map[string]any{"quote_price_usd": 4500.0},
	})
	var appErr *ApprovalRequiredError
	if !errors.As(err, &appErr) {
		t.Fatalf("expected ApprovalRequiredError on locked field, got %v", err)
	}
	if appErr.ApprovalID == "" || appErr.BatchID == "" || len(appErr.LockedFields) != 1 || appErr.LockedFields[0] != "quote_price_usd" {
		t.Fatalf("unexpected ApprovalRequiredError payload: %+v", appErr)
	}

	// Verify DB was NOT modified before approval!
	checkRec, err := env.store.GetRecord(ctx, tws.Table.ID, rec.ID, true)
	if err != nil {
		t.Fatalf("GetRecord: %v", err)
	}
	if _, exists := checkRec.Data["quote_price_usd"]; exists {
		t.Fatalf("locked field mutated before approval! data=%+v", checkRec.Data)
	}

	// 2. Simulate REJECTED decision -> staged batch removed, DB untouched.
	appSpy.mu.Lock()
	firstReq := appSpy.requests[0]
	appSpy.mu.Unlock()
	if err := env.store.ApprovalHook().OnApprovalDecided(ctx, extsdk.ApprovalEvent{
		ApprovalID: appErr.ApprovalID,
		Kind:       ApprovalKindTableMutation,
		SpaceID:    env.spaceID,
		Status:     "rejected",
		ActorID:    env.userID,
		Payload:    firstReq.Payload,
	}); err != nil {
		t.Fatalf("OnApprovalDecided(rejected): %v", err)
	}
	if _, found, _ := env.store.GetStagedBatch(ctx, tws.Table.ID, appErr.BatchID); found {
		t.Fatalf("expected rejected staged batch to be deleted")
	}

	// 3. Re-submit via UpsertRecord hitting BOTH quote_price_usd and discount_pct > 0.1 -> staged -> APPROVED!
	_, err = env.store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		RecordID: rec.ID,
		Data:     map[string]any{"quote_price_usd": 5200.0, "discount_pct": 0.25},
	})
	var appErr2 *ApprovalRequiredError
	if !errors.As(err, &appErr2) {
		t.Fatalf("expected second ApprovalRequiredError, got %v", err)
	}
	if len(appErr2.LockedFields) != 2 {
		t.Fatalf("expected 2 locked fields [discount_pct quote_price_usd], got %v", appErr2.LockedFields)
	}

	appSpy.mu.Lock()
	secondReq := appSpy.requests[len(appSpy.requests)-1]
	appSpy.mu.Unlock()
	if err := env.store.ApprovalHook().OnApprovalDecided(ctx, extsdk.ApprovalEvent{
		ApprovalID: appErr2.ApprovalID,
		Kind:       ApprovalKindTableMutation,
		SpaceID:    env.spaceID,
		Status:     "approved",
		ActorID:    env.userID,
		Payload:    secondReq.Payload,
	}); err != nil {
		t.Fatalf("OnApprovalDecided(approved): %v", err)
	}

	// Verify DB atomically updated AND WritebackEnqueuer received the approved writeback!
	afterRec, err := env.store.GetRecord(ctx, tws.Table.ID, rec.ID, true)
	if err != nil {
		t.Fatalf("GetRecord after approval: %v", err)
	}
	if afterRec.Data["quote_price_usd"] != 5200.0 || afterRec.Data["discount_pct"] != 0.25 {
		t.Fatalf("expected approved values persisted, got %+v", afterRec.Data)
	}
	wbSpy.mu.Lock()
	wbCount := len(wbSpy.inputs)
	var wbAppID string
	if wbCount > 0 {
		wbAppID = wbSpy.inputs[0].ApprovalID
	}
	wbSpy.mu.Unlock()
	if wbCount != 1 || wbAppID != appErr2.ApprovalID {
		t.Fatalf("expected 1 writeback enqueued with approval_id=%s, got count=%d appID=%s", appErr2.ApprovalID, wbCount, wbAppID)
	}
}

func TestPG17_P3_ConcurrentCellPatchConflictFreeAndSameCellConflict(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "collab_cells",
		Name:    "Collab Cells",
		Fields: []AddFieldInput{
			{FieldKey: "col_a", Name: "Col A", Type: FieldTypeText},
			{FieldKey: "col_b", Name: "Col B", Type: FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	runCellPatchSuite := func(label string) {
		t.Helper()
		actorA := Actor{Type: ActorUser, ID: env.userID}
		actorB := Actor{Type: ActorAgent, ID: "collab-peer-b"}

		rec, err := env.store.UpsertRecord(ctx, tws.Table.ID, actorA, UpsertRecordInput{
			Data: map[string]any{"col_a": "init_a", "col_b": "init_b"},
		})
		if err != nil {
			t.Fatalf("[%s] seed: %v", label, err)
		}

		// 1. Concurrent edits to DIFFERENT columns on the SAME row -> 0 overwrite, BOTH succeed!
		var wg sync.WaitGroup
		var errA, errB error
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, errA = env.store.PatchRecordCells(ctx, tws.Table.ID, rec.ID, actorA, PatchRecordCellsInput{
				Cells:               map[string]any{"col_a": "edited_a"},
				BaseFieldHashes:     map[string]string{"col_a": ComputeCellValueHash("init_a")},
				ExpectedDataVersion: rec.DataVersion,
			})
		}()
		go func() {
			defer wg.Done()
			_, errB = env.store.PatchRecordCells(ctx, tws.Table.ID, rec.ID, actorB, PatchRecordCellsInput{
				Cells:               map[string]any{"col_b": "edited_b"},
				BaseFieldHashes:     map[string]string{"col_b": ComputeCellValueHash("init_b")},
				ExpectedDataVersion: rec.DataVersion,
			})
		}()
		wg.Wait()
		if errA != nil || errB != nil {
			t.Fatalf("[%s] concurrent disjoint column patches must both succeed: errA=%v errB=%v", label, errA, errB)
		}

		merged, err := env.store.GetRecord(ctx, tws.Table.ID, rec.ID, true)
		if err != nil {
			t.Fatalf("[%s] GetRecord: %v", label, err)
		}
		if merged.Data["col_a"] != "edited_a" || merged.Data["col_b"] != "edited_b" {
			t.Fatalf("[%s] lost concurrent column update! got %+v", label, merged.Data)
		}

		// 2. Stale edit to the SAME cell col_a -> exact CellConflictError with current value!
		_, err = env.store.PatchRecordCells(ctx, tws.Table.ID, rec.ID, actorB, PatchRecordCellsInput{
			Cells:               map[string]any{"col_a": "stale_overwrite"},
			BaseFieldHash:       ComputeCellValueHash("init_a"),
			ExpectedDataVersion: rec.DataVersion,
		})
		var conflictErr *CellConflictError
		if !errors.As(err, &conflictErr) {
			t.Fatalf("[%s] expected CellConflictError, got %v", label, err)
		}
		if len(conflictErr.Conflicts) != 1 || conflictErr.Conflicts[0].FieldKey != "col_a" || conflictErr.Conflicts[0].CurrentValue != "edited_a" {
			t.Fatalf("[%s] unexpected conflict details: %+v", label, conflictErr)
		}
		if conflictErr.CurrentDataVersion != merged.DataVersion {
			t.Fatalf("[%s] expected current_data_version=%d, got %d", label, merged.DataVersion, conflictErr.CurrentDataVersion)
		}
	}

	runCellPatchSuite("tier1_jsonb")
	if _, err := env.store.PromoteTableToPhysical(ctx, tws.Table.ID); err != nil {
		t.Fatalf("PromoteTableToPhysical: %v", err)
	}
	runCellPatchSuite("tier2_physical")
}

func TestPG17_P3_RealtimeListenNotifyPresenceAndEvents(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	bus := &recordingEventBus{}
	hub := NewRealtimeHubWithTTL(80 * time.Millisecond)
	store := NewStoreWithPools(env.pool, env.direct, WithEventBus(bus), WithRealtimeHub(hub))

	listenerDone := make(chan struct{})
	go func() {
		defer close(listenerDone)
		hub.StartListener(ctx, env.direct)
	}()
	defer func() {
		cancel()
		<-listenerDone
	}()

	// Wait briefly for PG17 LISTEN to connect.
	deadline := time.Now().Add(3 * time.Second)
	for !hub.IsListening() && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if !hub.IsListening() {
		t.Fatalf("RealtimeHub PG17 listener did not become ready")
	}

	tws, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "rt_events",
		Name:    "Realtime Events",
		Fields:  []AddFieldInput{{FieldKey: "title", Name: "Title", Type: FieldTypeText}},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	ch, _, unsub := hub.Subscribe(tws.Table.ID)
	defer unsub()

	actor := Actor{Type: ActorUser, ID: env.userID}
	rec, err := store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"title": "hello"},
	})
	if err != nil {
		t.Fatalf("UpsertRecord: %v", err)
	}

	select {
	case ev := <-ch:
		if ev.Op != RealtimeOpRecordUpsert || ev.RecordID != rec.ID {
			t.Fatalf("unexpected upsert realtime event: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for PG17 NOTIFY record_upsert")
	}

	if _, err := store.PatchRecordCells(ctx, tws.Table.ID, rec.ID, actor, PatchRecordCellsInput{
		Cells: map[string]any{"title": "updated"},
	}); err != nil {
		t.Fatalf("PatchRecordCells: %v", err)
	}

	select {
	case ev := <-ch:
		if ev.Op != RealtimeOpCellPatch || ev.ChangedFields["title"] != "updated" {
			t.Fatalf("unexpected cell_patch realtime event: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for PG17 NOTIFY cell_patch")
	}

	if err := store.SoftDeleteRecord(ctx, tws.Table.ID, rec.ID, actor); err != nil {
		t.Fatalf("SoftDeleteRecord: %v", err)
	}
	select {
	case ev := <-ch:
		if ev.Op != RealtimeOpRecordDelete || ev.RecordID != rec.ID {
			t.Fatalf("unexpected record_delete realtime event: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for PG17 NOTIFY record_delete")
	}

	// Verify >20 rows auto-collapse to batch_invalidation strictly < 4 KB.
	manyIDs := make([]string, 25)
	for i := range manyIDs {
		manyIDs[i] = uuid.NewString()
	}
	rawNotify, collapsed := BuildSafeNotifyPayload(RealtimeEnvelope{
		TableID: tws.Table.ID,
		Op:      RealtimeOpRecordUpsert,
		RowIDs:  manyIDs,
	})
	if collapsed.Op != RealtimeOpBatchInvalidation || len(rawNotify) >= 4096 {
		t.Fatalf("expected >20 rows to collapse to batch_invalidation <4KB, got op=%s bytes=%d", collapsed.Op, len(rawNotify))
	}

	// Verify Presence TTL eviction (zero DB writes).
	hub.UpdatePresence(tws.Table.ID, PresenceState{ActorID: "peer-1", DisplayName: "Alice", RecordID: rec.ID, FieldKey: "title"})
	if peers := hub.ListPresence(tws.Table.ID); len(peers) != 1 || peers[0].ActorID != "peer-1" {
		t.Fatalf("expected 1 active peer, got %+v", peers)
	}
	time.Sleep(110 * time.Millisecond)
	hub.CleanupExpiredPresence()
	if peers := hub.ListPresence(tws.Table.ID); len(peers) != 0 {
		t.Fatalf("expected expired peer to be evicted after TTL, got %+v", peers)
	}

	// Verify backward-compatible base.record.upserted enrichment & new base.record.deleted.
	evts := bus.snapshot()
	var sawEnrichedUpsert, sawDeleted bool
	for _, e := range evts {
		switch e.Type {
		case extsdk.EventBaseRecordUpserted:
			var p extsdk.BaseRecordUpsertedPayload
			if json.Unmarshal(e.Data, &p) == nil && p.RecordID == rec.ID && p.AfterDiff["title"] == "updated" && p.BeforeDiff["title"] == "hello" {
				if len(p.ChangedFields) == 1 && p.ChangedFields[0] == "title" && p.ActorType == ActorUser {
					sawEnrichedUpsert = true
				}
			}
		case extsdk.EventBaseRecordDeleted:
			var p extsdk.BaseRecordDeletedPayload
			if json.Unmarshal(e.Data, &p) == nil && p.RecordID == rec.ID && p.ActorType == ActorUser {
				sawDeleted = true
			}
		}
	}
	if !sawEnrichedUpsert {
		t.Fatalf("expected enriched base.record.upserted event with before_diff/after_diff/changed_fields/actor_type")
	}
	if !sawDeleted {
		t.Fatalf("expected base.record.deleted event")
	}
}

func TestPG17_P3_PublicFormsZeroDataLeakAndBlindWrite(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "leads_public",
		Name:    "Public Leads",
		Fields: []AddFieldInput{
			{FieldKey: "customer_name", Name: "Customer Name", Type: FieldTypeText},
			{FieldKey: "secret_margin", Name: "Secret Margin", Type: FieldTypeNumber, Sensitive: true},
			{FieldKey: "calc_flag", Name: "Calc Flag", Type: FieldTypeFormula, Options: map[string]any{"expression": "1 + 1"}},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	// Seed an existing private record that must NEVER leak through the public form.
	_, err = env.store.UpsertRecord(ctx, tws.Table.ID, Actor{Type: ActorUser, ID: env.userID}, UpsertRecordInput{
		Data: map[string]any{"customer_name": "TOP_SECRET_EXISTING_CUSTOMER", "secret_margin": 99.9},
	})
	if err != nil {
		t.Fatalf("seed private record: %v", err)
	}

	form, err := env.store.CreatePublicForm(ctx, tws.Table.ID, env.userID, CreatePublicFormInput{
		Title:           "Contact Us",
		Description:     "Public intake",
		RateLimitPerMin: 10,
		Config:          map[string]any{"required_fields": []string{"customer_name"}},
	})
	if err != nil {
		t.Fatalf("CreatePublicForm: %v", err)
	}
	if len(form.PublicToken) != 64 {
		t.Fatalf("expected 32-byte (64 hex chars) cryptographic public_token, got len=%d", len(form.PublicToken))
	}

	def, err := env.store.GetPublicFormByToken(ctx, form.PublicToken)
	if err != nil {
		t.Fatalf("GetPublicFormByToken: %v", err)
	}
	rawDef, _ := json.Marshal(def)
	if strings.Contains(string(rawDef), "secret_margin") || strings.Contains(string(rawDef), "calc_flag") ||
		strings.Contains(string(rawDef), "TOP_SECRET_EXISTING_CUSTOMER") || strings.Contains(string(rawDef), tws.Table.ID) {
		t.Fatalf("public form GET leaked sensitive/computed/internal data: %s", string(rawDef))
	}
	if len(def.Fields) != 1 || def.Fields[0].FieldKey != "customer_name" || !def.Fields[0].Required {
		t.Fatalf("unexpected sanitized public form fields: %+v", def.Fields)
	}

	// Attempt to inject sensitive field via blind write -> must be rejected!
	if _, err := env.store.SubmitPublicForm(ctx, form.PublicToken, map[string]any{
		"customer_name": "Attacker",
		"secret_margin": 0.01,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid when injecting sensitive field via public form, got %v", err)
	}

	// Valid anonymous submission -> blind write returns only submission_id!
	res, err := env.store.SubmitPublicForm(ctx, form.PublicToken, map[string]any{
		"customer_name": "External Visitor",
	})
	if err != nil {
		t.Fatalf("SubmitPublicForm: %v", err)
	}
	if !res.Submitted || res.SubmissionID == "" {
		t.Fatalf("unexpected submission result: %+v", res)
	}
}
