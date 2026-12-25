package tables

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestTakeoverURLParser_AndSevenViewsNormalization(t *testing.T) {
	// 1. Valid Feishu Bitable base URL.
	ref, err := ParseFeishuTakeoverURL("https://acme.feishu.cn/base/bascnABC123?table=tblXYZ789&view=vew001")
	if err != nil {
		t.Fatalf("ParseFeishuTakeoverURL base failed: %v", err)
	}
	if ref.Kind != "base" || ref.AppToken != "bascnABC123" || ref.TableID != "tblXYZ789" || ref.ViewID != "vew001" {
		t.Fatalf("unexpected base ref: %+v", ref)
	}

	// 2. Valid Lark Wiki URL.
	wikiRef, err := ParseFeishuTakeoverURL("https://global.larksuite.com/wiki/wikcnNODE99?table=tblWiki01")
	if err != nil {
		t.Fatalf("ParseFeishuTakeoverURL wiki failed: %v", err)
	}
	if wikiRef.Kind != "wiki" || wikiRef.WikiToken != "wikcnNODE99" || wikiRef.TableID != "tblWiki01" {
		t.Fatalf("unexpected wiki ref: %+v", wikiRef)
	}

	// 3. Reject SSRF, HTTP, embedded credentials, non-official hosts, and malformed paths.
	badURLs := []string{
		"",
		"http://acme.feishu.cn/base/bascn1",
		"https://user:pass@acme.feishu.cn/base/bascn1",
		"https://127.0.0.1/base/bascn1",
		"https://evil.example.com/base/bascn1",
		"https://acme.feishu.cn/docs/doccn123",
		"https://acme.feishu.cn/base/bascn1\r\nX-Inject: 1",
	}
	for _, bad := range badURLs {
		if _, err := ParseFeishuTakeoverURL(bad); err == nil {
			t.Errorf("expected ParseFeishuTakeoverURL(%q) to fail", bad)
		}
	}

	// 4. Reject plaintext secrets in config.
	if err := RejectPlaintextTakeoverConfigSecrets(map[string]any{"app_secret": "leak"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for app_secret in config, got %v", err)
	}
	if err := RejectPlaintextTakeoverConfigSecrets(map[string]any{"app_token": "bascn1"}); err != nil {
		t.Fatalf("unexpected error for safe config: %v", err)
	}

	// 5. NormalizeDiscoveredSchema maps external types via NormalizeFieldType and generates all 7 views.
	raw := &extsdk.DiscoverSchemaResponse{
		SourceSystem: "feishu_bitable",
		SourceAppID:  "bascnABC123",
		DiscoveredAt: time.Now().UTC(),
		Tables: []extsdk.TableSchemaDescriptor{
			{
				SourceTable: "tblXYZ789",
				SourceAppID: "bascnABC123",
				Name:        "Quotes",
				Fields: []extsdk.FieldSchemaDescriptor{
					{Key: "title", Name: "Title", Type: "string", Primary: true},
					{Key: "stage", Name: "Stage", Type: "select", SourceType: "single_select"},
					{Key: "due_date", Name: "Due Date", Type: "date"},
					{Key: "amount", Name: "Amount", Type: "currency", CurrencyCode: "USD"},
					{Key: "account", Name: "Account", Type: "object_ref", Relation: &extsdk.FieldRelationMeta{TargetTableID: "tblAcc"}},
					{Key: "contract", Name: "Contract", Type: "attachment"},
					{Key: "created_at_ext", Name: "Created", Type: "created_time"},
				},
				Metadata: map[string]any{
					"shadow_stats": map[string]any{
						"record_count":           180,
						"attachment_count":       24,
						"sampled_rows":           50,
						"sample_checksum_sha256": "deadbeef1234",
					},
				},
			},
		},
	}

	norm := NormalizeDiscoveredSchema(raw, &ref, "conn-1", DefaultFeishuConnectorSlug)
	if norm.Status != TakeoverDiscoverStatusDiscovered || !norm.SidecarAvailable {
		t.Fatalf("unexpected status: %+v", norm)
	}
	if norm.EstimatedRows != 180 || norm.ShadowStats == nil || norm.ShadowStats.AttachmentCount != 24 || norm.ShadowStats.RelationFieldCount != 1 {
		t.Fatalf("unexpected shadow_stats: %+v", norm.ShadowStats)
	}
	wantTypes := map[string]string{
		"title":          FieldTypeText,
		"stage":          FieldTypeSingleSelect,
		"due_date":       FieldTypeDate,
		"amount":         FieldTypeCurrency,
		"account":        FieldTypeLink,
		"contract":       FieldTypeAttachment,
		"created_at_ext": FieldTypeDateTime,
	}
	for _, f := range norm.Fields {
		if wantTypes[f.FieldKey] != f.Type {
			t.Errorf("field %s: expected type %q, got %q", f.FieldKey, wantTypes[f.FieldKey], f.Type)
		}
	}
	if len(norm.SuggestedViews) != 7 {
		t.Fatalf("expected 7 suggested views, got %d", len(norm.SuggestedViews))
	}
	seenKinds := make(map[string]bool)
	for _, v := range norm.SuggestedViews {
		seenKinds[v.Kind] = true
		if v.Kind == ViewKindKanban && v.Config["group_by_field"] != "stage" {
			t.Errorf("expected kanban group_by_field=stage, got %+v", v.Config)
		}
		if v.Kind == ViewKindCalendar && v.Config["date_field"] != "due_date" {
			t.Errorf("expected calendar date_field=due_date, got %+v", v.Config)
		}
		if v.Kind == ViewKindGallery && v.Config["cover_field"] != "contract" {
			t.Errorf("expected gallery cover_field=contract, got %+v", v.Config)
		}
	}
	for _, kind := range []string{ViewKindGrid, ViewKindKanban, ViewKindCalendar, ViewKindGallery, ViewKindForm, ViewKindGantt, ViewKindDashboard} {
		if !seenKinds[kind] {
			t.Errorf("missing canonical view kind %q in suggested views", kind)
		}
	}
}

func TestPG17_ShadowDiffReconcile_AndCutover_Tier1AndTier2(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()
	actor := Actor{Type: ActorUser, ID: env.userID}

	// Wire an in-memory EventBus + RealtimeHub to verify cutover notifications.
	bus := drivers.NewMemoryEventBus()
	store := NewStoreWithPools(env.pool, env.direct, WithEventBus(bus))
	hub := NewRealtimeHub()
	store.SetRealtimeHub(hub)

	var cutoverEvents atomic.Int32
	unsub, err := bus.Subscribe(EventBaseTableCutover, func(_ context.Context, ev drivers.Event) {
		if ev.Type == EventBaseTableCutover {
			cutoverEvents.Add(1)
		}
	})
	if err != nil {
		t.Fatalf("subscribe bus: %v", err)
	}
	defer unsub.Unsubscribe()

	// 1. Create target table (Accounts) and external_projection table (Quotes).
	accTbl, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "takeover_accounts_" + uuid.NewString()[:6],
		Name:    "Takeover Accounts",
		Fields: []AddFieldInput{
			{FieldKey: "name", Name: "Name", Type: FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("create accounts table: %v", err)
	}
	accRec, err := store.UpsertRecord(ctx, accTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"name": "Acme Corp"},
	})
	if err != nil {
		t.Fatalf("insert account rec: %v", err)
	}

	quotesTbl, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "takeover_quotes_" + uuid.NewString()[:6],
		Name:    "Takeover Quotes",
		Fields: []AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
			{FieldKey: "qty", Name: "Qty", Type: FieldTypeNumber},
			{FieldKey: "price", Name: "Price", Type: FieldTypeNumber},
			{FieldKey: "total", Name: "Total", Type: FieldTypeFormula, Options: map[string]any{"expression": "qty * price"}},
			{FieldKey: "account_link", Name: "Account", Type: FieldTypeLink, Options: map[string]any{"target_table_id": accTbl.Table.ID}},
			{FieldKey: "docs", Name: "Docs", Type: FieldTypeAttachment},
		},
	})
	if err != nil {
		t.Fatalf("create quotes table: %v", err)
	}

	// Mark table as external_projection with connector metadata in view settings.
	bm := BackingModeExternalProjection
	if _, err := store.UpdateTable(ctx, quotesTbl.Table.ID, UpdateTableInput{BackingMode: &bm}); err != nil {
		t.Fatalf("set external_projection: %v", err)
	}
	if _, err := store.UpdateView(ctx, quotesTbl.Table.ID, quotesTbl.Views[0].ID, UpdateViewInput{
		Config: map[string]any{
			"settings": map[string]any{
				"external_connector_slug": "feishu-crm-quotes",
				"external_config": map[string]any{
					"app_token": "bascnQuotes01",
					"table_id":  "tblQuotes01",
				},
			},
		},
	}); err != nil {
		t.Fatalf("save connector metadata: %v", err)
	}

	// Seed 2 healthy rows with valid link, formula, and real VFS attachments.
	rec1, err := store.UpsertRecord(ctx, quotesTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"title":        "Q-001",
			"qty":          10,
			"price":        25,
			"account_link": []string{accRec.ID},
			"docs":         []map[string]any{{"name": "po.pdf", "uri": "fdb://trade/files/po-001.pdf"}},
		},
	})
	if err != nil {
		t.Fatalf("insert rec1: %v", err)
	}
	_, err = store.UpsertRecord(ctx, quotesTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"title":        "Q-002",
			"qty":          4,
			"price":        50,
			"account_link": []string{accRec.ID},
			"docs":         []map[string]any{{"name": "inv.pdf", "uri": "/api/v1/spaces/trade/files/inv-002.pdf"}},
		},
	})
	if err != nil {
		t.Fatalf("insert rec2: %v", err)
	}

	// 2. Reconcile healthy Tier-1 table -> 100/100 ready_for_cutover=true + persisted in Settings!
	repOK, err := store.ReconcileTableTakeover(ctx, quotesTbl.Table.ID, ReconcileTakeoverInput{
		SourceStats: &TakeoverSourceStats{
			RecordCount:     2,
			AttachmentCount: 2,
		},
	})
	if err != nil {
		t.Fatalf("ReconcileTableTakeover healthy: %v", err)
	}
	if repOK.ReadinessScore != 100 || !repOK.ReadyForCutover || len(repOK.Checks) != 4 {
		t.Fatalf("expected 100%% ready report with 4 checks, got %+v", repOK)
	}
	settings, err := store.GetTableSettings(ctx, quotesTbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableSettings: %v", err)
	}
	if settings[SettingsKeyTakeoverLastReconcile] == nil {
		t.Fatal("expected Settings[takeover_last_reconcile] to be persisted")
	}

	// 3. Inject anomalies across ALL 4 dimensions:
	//    - dangling link UUID
	//    - non-VFS external attachment URL
	//    - structured formula error in computed JSONB
	//    - mismatched source_stats.record_count (10 vs 3)
	danglingID := uuid.NewString()
	badRec, err := store.UpsertRecord(ctx, quotesTbl.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{
			"title":        "Q-BROKEN",
			"qty":          1,
			"price":        1,
			"account_link": []string{danglingID},
			"docs":         []map[string]any{{"name": "unmigrated.pdf", "uri": "https://open.feishu.cn/open-apis/drive/v1/medias/tmp123"}},
		},
	})
	if err != nil {
		t.Fatalf("insert badRec: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		UPDATE table_records
		SET computed = jsonb_set(computed, '{total}', '{"#error":true,"code":"FORMULA_EVAL_ERROR","message":"div by zero"}'::jsonb, true)
		WHERE id = $1::uuid
	`, badRec.ID); err != nil {
		t.Fatalf("inject formula error: %v", err)
	}

	repBad, err := store.ReconcileTableTakeover(ctx, quotesTbl.Table.ID, ReconcileTakeoverInput{
		SourceStats: &TakeoverSourceStats{RecordCount: 10},
	})
	if err != nil {
		t.Fatalf("ReconcileTableTakeover broken: %v", err)
	}
	if repBad.ReadyForCutover || repBad.ReadinessScore >= MinCutoverReadinessScore {
		t.Fatalf("expected NOT ready report, got score=%d ready=%v checks=%+v", repBad.ReadinessScore, repBad.ReadyForCutover, repBad.Checks)
	}
	for _, c := range repBad.Checks {
		if c.Status != DiffStatusFail {
			t.Errorf("expected dimension %s to fail, got status=%s score=%d msg=%s", c.Dimension, c.Status, c.Score, c.Message)
		}
		if len(c.SampleDiffs) == 0 {
			t.Errorf("expected sample_diffs for failed dimension %s", c.Dimension)
		}
	}

	// 4. Cutover without force MUST fail with ErrTakeoverNotReady.
	if _, err := store.CutoverTableToNative(ctx, quotesTbl.Table.ID, actor, CutoverTableInput{}); !errors.Is(err, ErrTakeoverNotReady) {
		t.Fatalf("expected ErrTakeoverNotReady, got %v", err)
	}
	// Force cutover without reason MUST fail with ErrInvalid.
	if _, err := store.CutoverTableToNative(ctx, quotesTbl.Table.ID, actor, CutoverTableInput{Force: true}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for force cutover without reason, got %v", err)
	}

	// 5. Clean up badRec, promote BOTH tables to Tier-2 physical storage, and verify Tier-2 reconcile + concurrent cutover!
	if err := store.SoftDeleteRecord(ctx, quotesTbl.Table.ID, badRec.ID, actor); err != nil {
		t.Fatalf("soft delete badRec: %v", err)
	}
	if _, err := store.PromoteTableToPhysical(ctx, accTbl.Table.ID); err != nil {
		t.Fatalf("promote accounts to Tier-2: %v", err)
	}
	if _, err := store.PromoteTableToPhysical(ctx, quotesTbl.Table.ID); err != nil {
		t.Fatalf("promote quotes to Tier-2: %v", err)
	}
	_ = rec1

	repTier2, err := store.ReconcileTableTakeover(ctx, quotesTbl.Table.ID, ReconcileTakeoverInput{
		SourceStats: &TakeoverSourceStats{
			RecordCount:     2,
			AttachmentCount: 2,
		},
	})
	if err != nil {
		t.Fatalf("ReconcileTableTakeover Tier-2: %v", err)
	}
	if repTier2.StorageTier != StorageTierPhysical || repTier2.ReadinessScore != 100 || !repTier2.ReadyForCutover {
		t.Fatalf("expected Tier-2 100%% ready report, got %+v", repTier2)
	}

	// Subscribe to RealtimeHub to confirm broadcast.
	rtCh, _, rtUnsub := hub.Subscribe(quotesTbl.Table.ID)
	defer rtUnsub()

	// Concurrent cutover race test: 4 goroutines invoke CutoverTableToNative simultaneously.
	const workers = 4
	results := make([]CutoverTableResult, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func(idx int) {
			defer wg.Done()
			results[idx], errs[idx] = store.CutoverTableToNative(ctx, quotesTbl.Table.ID, actor, CutoverTableInput{})
		}(i)
	}
	wg.Wait()

	completed := 0
	alreadyNative := 0
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("concurrent cutover[%d] error: %v", i, errs[i])
		}
		if results[i].BackingMode != BackingModeNativeTable {
			t.Fatalf("expected native_table backing_mode, got %q", results[i].BackingMode)
		}
		if results[i].AlreadyNative {
			alreadyNative++
		} else {
			completed++
		}
	}
	if completed != 1 || alreadyNative != workers-1 {
		t.Fatalf("expected exactly 1 completed + %d already_native, got completed=%d already_native=%d", workers-1, completed, alreadyNative)
	}

	// Verify durable Settings["takeover_audit"] + preserved connector metadata.
	afterSettings, err := store.GetTableSettings(ctx, quotesTbl.Table.ID)
	if err != nil {
		t.Fatalf("GetTableSettings after cutover: %v", err)
	}
	if afterSettings["external_connector_slug"] != "feishu-crm-quotes" {
		t.Fatalf("expected original external_connector_slug preserved, got %+v", afterSettings)
	}
	audit := decodeTakeoverAudit(afterSettings[SettingsKeyTakeoverAudit])
	if audit == nil || audit.PreviousBackingMode != BackingModeExternalProjection ||
		audit.PreviousConnectorSlug != "feishu-crm-quotes" || audit.ReconcileScore != 100 || audit.ActorID != env.userID {
		t.Fatalf("unexpected takeover_audit snapshot: %+v", audit)
	}

	// Verify CloudEvent + RealtimeHub notification fired.
	if cutoverEvents.Load() != 1 {
		t.Fatalf("expected 1 %s CloudEvent, got %d", EventBaseTableCutover, cutoverEvents.Load())
	}
	select {
	case envMsg := <-rtCh:
		hasBackingModeKey := false
		for _, k := range envMsg.ChangedKeys {
			if k == "backing_mode" {
				hasBackingModeKey = true
				break
			}
		}
		if envMsg.Op != RealtimeOpBatchInvalidation || !hasBackingModeKey {
			t.Fatalf("unexpected realtime cutover message: %+v", envMsg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for RealtimeHub cutover notification")
	}

	// 6. Force cutover with reason on an unready external_projection table succeeds and records audit trail.
	forceTbl, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "takeover_force_" + uuid.NewString()[:6],
		Name:    "Takeover Force Table",
		Fields:  []AddFieldInput{{FieldKey: "name", Name: "Name", Type: FieldTypeText}},
	})
	if err != nil {
		t.Fatalf("create forceTbl: %v", err)
	}
	if _, err := store.UpdateTable(ctx, forceTbl.Table.ID, UpdateTableInput{BackingMode: &bm}); err != nil {
		t.Fatalf("set external_projection on forceTbl: %v", err)
	}
	if _, err := store.ReconcileTableTakeover(ctx, forceTbl.Table.ID, ReconcileTakeoverInput{
		SourceStats: &TakeoverSourceStats{RecordCount: 99},
	}); err != nil {
		t.Fatalf("reconcile forceTbl: %v", err)
	}
	forceRes, err := store.CutoverTableToNative(ctx, forceTbl.Table.ID, actor, CutoverTableInput{
		Force:         true,
		Reason:        "Emergency ops cutover approved",
		ConnectorSlug: "ext-conn-feishu-bitable",
	})
	if err != nil {
		t.Fatalf("force cutover failed: %v", err)
	}
	if forceRes.Status != CutoverStatusCompleted || forceRes.BackingMode != BackingModeNativeTable ||
		forceRes.Audit == nil || !forceRes.Audit.Forced || forceRes.Audit.ForceReason != "Emergency ops cutover approved" {
		t.Fatalf("unexpected force cutover result: %+v", forceRes)
	}
}
