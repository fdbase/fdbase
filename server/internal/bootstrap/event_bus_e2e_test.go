package bootstrap

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/config"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// TestUnifiedEventBus_TableWriteTriggersWorkflowAndCordisOnce_PG17 boots the real enterprise
// daemon (BootDaemon) on an isolated PG17 database and proves the full end-to-end event pipeline:
//
//  1. BootDaemon wires drivers.EventBus <-> Cordis Container.Events() via WithDriverEventBus.
//  2. Upserting a record in tables.Store publishes canonical "base.record.upserted" with full
//     CloudEvents metadata, dataschema="fdbase.event/v1", space_slug/table_slug, and valid fdb:// URI.
//  3. The unified bus fans out to Cordis RootScope().OnEvent exactly ONCE (zero echo, zero dup).
//  4. The matching workflows rule subscribed to "base.record.upserted" with match.table_slug
//     executes exactly ONCE to RunStatusSucceeded, while a non-matching table_slug rule does NOT fire.
func TestUnifiedEventBus_TableWriteTriggersWorkflowAndCordisOnce_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}

	d, err := BootDaemon(ctx, config.Config{
		DataDir:       t.TempDir(),
		DatabaseURL:   tk.DSN,
		Profile:       "enterprise",
		RuntimeDriver: "process",
	})
	if err != nil {
		t.Fatalf("BootDaemon(enterprise): %v", err)
	}
	t.Cleanup(func() { d.Close(context.Background()) })

	if !d.Container().Events().IsBridgedTo(d.EventBus()) {
		t.Fatalf("expected BootDaemon to bridge Cordis Container.Events() <-> drivers.EventBus")
	}

	tblStore, ok := extruntime.LookupOne(d.Container(), CapTablesStore)
	if !ok || tblStore == nil {
		t.Fatalf("CapTablesStore not registered in enterprise daemon")
	}
	wfSvc, ok := extruntime.LookupOne(d.Container(), CapWorkflowsService)
	if !ok || wfSvc == nil {
		t.Fatalf("CapWorkflowsService not registered in enterprise daemon")
	}

	var cordisMu sync.Mutex
	var cordisEvents []*extsdk.DomainEvent
	dispRecord, err := d.Container().RootScope().OnEventE(extsdk.EventBaseRecordUpserted, func(_ context.Context, ev *extsdk.DomainEvent) error {
		cordisMu.Lock()
		cordisEvents = append(cordisEvents, ev)
		cordisMu.Unlock()
		return nil
	})
	if err != nil {
		t.Fatalf("Cordis RootScope().OnEventE(%q): %v", extsdk.EventBaseRecordUpserted, err)
	}
	defer dispRecord()

	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:     tk.Org.ID,
		SpaceID:   sp.ID,
		Slug:      "customer_feedback",
		Name:      "Customer Feedback",
		CreatedBy: tk.Owner.User.ID,
		Fields: []tables.AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: tables.FieldTypeText},
			{FieldKey: "priority", Name: "Priority", Type: tables.FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	matchingWF, err := wfSvc.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		Name:          "Customer Feedback Triage",
		TriggerType:   workflows.TriggerEvent,
		TriggerConfig: json.RawMessage(`{"event_type":"base.record.upserted","match":{"table_slug":"customer_feedback"}}`),
		Steps: []workflows.WorkflowStep{
			{
				ID:     "verify_table_slug",
				Name:   "verify_table_slug",
				Type:   workflows.StepTypeCondition,
				Config: json.RawMessage(`{"field":"{{trigger.table_slug}}","operator":"equals","value":"customer_feedback","on_false":"fail"}`),
			},
			{
				ID:     "verify_record_id",
				Name:   "verify_record_id",
				Type:   workflows.StepTypeCondition,
				Config: json.RawMessage(`{"field":"{{trigger.record_id}}","operator":"not_empty","on_false":"fail"}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow(matching): %v", err)
	}

	otherWF, err := wfSvc.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		Name:          "Unrelated Table Workflow",
		TriggerType:   workflows.TriggerEvent,
		TriggerConfig: json.RawMessage(`{"event_type":"base.record.upserted","match":{"table_slug":"different_table"}}`),
		Steps: []workflows.WorkflowStep{
			{
				ID:     "noop_cond",
				Type:   workflows.StepTypeCondition,
				Config: json.RawMessage(`{"field":"{{trigger.table_slug}}","operator":"not_empty","on_false":"fail"}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow(other): %v", err)
	}

	rec, err := tblStore.UpsertRecord(ctx, tws.Table.ID, tables.Actor{
		Type: tables.ActorUser,
		ID:   tk.Owner.User.ID,
	}, tables.UpsertRecordInput{
		Data: map[string]any{
			"title":    "Invoice export gateway timeout",
			"priority": "P0",
		},
	})
	if err != nil {
		t.Fatalf("UpsertRecord: %v", err)
	}

	// Wait for the asynchronous workflows dispatcher to execute and finish the run.
	deadline := time.Now().Add(5 * time.Second)
	var runs []workflows.WorkflowRun
	for time.Now().Before(deadline) {
		runs, err = wfSvc.ListRuns(ctx, matchingWF.ID, 10)
		if err != nil {
			t.Fatalf("ListRuns(matching): %v", err)
		}
		if len(runs) > 0 && (runs[0].Status == workflows.RunStatusSucceeded || runs[0].Status == workflows.RunStatusFailed) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	// Allow a brief settling window to ensure no duplicate delivery or echo triggers a 2nd run.
	time.Sleep(150 * time.Millisecond)

	runs, err = wfSvc.ListRuns(ctx, matchingWF.ID, 10)
	if err != nil {
		t.Fatalf("ListRuns(matching final): %v", err)
	}
	if len(runs) != 1 {
		t.Fatalf("expected exactly 1 workflow run for matching table_slug, got %d (%+v)", len(runs), runs)
	}
	if runs[0].Status != workflows.RunStatusSucceeded {
		t.Fatalf("expected matching workflow run status %q, got %q (error=%q)", workflows.RunStatusSucceeded, runs[0].Status, runs[0].Error)
	}

	var trigPayload extsdk.BaseRecordUpsertedPayload
	if err := json.Unmarshal(runs[0].TriggerEvent, &trigPayload); err != nil {
		t.Fatalf("unmarshal workflow trigger_event: %v (raw=%s)", err, string(runs[0].TriggerEvent))
	}
	if trigPayload.TableID != tws.Table.ID || trigPayload.TableSlug != "customer_feedback" ||
		trigPayload.SpaceID != sp.ID || trigPayload.SpaceSlug != sp.Slug ||
		trigPayload.RecordID != rec.ID || trigPayload.Fields["priority"] != "P0" {
		t.Fatalf("unexpected workflow trigger payload: %+v", trigPayload)
	}

	otherRuns, err := wfSvc.ListRuns(ctx, otherWF.ID, 10)
	if err != nil {
		t.Fatalf("ListRuns(other): %v", err)
	}
	if len(otherRuns) != 0 {
		t.Fatalf("expected 0 runs for non-matching table_slug workflow, got %d", len(otherRuns))
	}

	cordisMu.Lock()
	gotCordis := append([]*extsdk.DomainEvent(nil), cordisEvents...)
	cordisMu.Unlock()

	if len(gotCordis) != 1 {
		t.Fatalf("expected Cordis subscriber to receive exactly 1 %q event, got %d", extsdk.EventBaseRecordUpserted, len(gotCordis))
	}
	ce := gotCordis[0]
	wantURI := fmt.Sprintf("fdb://%s/tables/record/customer_feedback/%s", sp.Slug, rec.ID)
	if ce.Type != extsdk.EventBaseRecordUpserted || ce.DataSchema != extsdk.EventDataSchemaV1 || ce.SubjectURI != wantURI {
		t.Fatalf("unexpected Cordis DomainEvent envelope: type=%q dataschema=%q subject_uri=%q (want uri=%q)",
			ce.Type, ce.DataSchema, ce.SubjectURI, wantURI)
	}
	decoded, err := extsdk.DecodeEventData[extsdk.BaseRecordUpsertedPayload](ce)
	if err != nil {
		t.Fatalf("DecodeEventData[BaseRecordUpsertedPayload]: %v", err)
	}
	if decoded.RecordID != rec.ID || decoded.TableSlug != "customer_feedback" || decoded.Data["title"] != "Invoice export gateway timeout" {
		t.Fatalf("unexpected Cordis decoded payload: %+v", decoded)
	}
}

// TestUnifiedEventBus_VFSFolderDeleteReachesRAGAndProjects_PG17 proves that soft-deleting a
// folder subtree via kb.VFSService emits canonical "vfs.file.deleted" across the unified bus,
// triggering chunk cleanup in ragpgvector, stale-memory marking in projects, and exactly 1
// Cordis domain event delivery (without any direct kb->rag callback).
func TestUnifiedEventBus_VFSFolderDeleteReachesRAGAndProjects_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := ragpgvector.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ragpgvector.Migrate: %v", err)
	}
	if err := projects.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("projects.Migrate: %v", err)
	}

	br, err := tk.Container.Events().BridgeDriverBus(tk.EventBus)
	if err != nil {
		t.Fatalf("BridgeDriverBus: %v", err)
	}
	t.Cleanup(func() { _ = br.Close() })

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	if _, err := kb.EnsureSpaceRoot(tk.DataDir, sp.Slug, sp.Name, ""); err != nil {
		t.Fatalf("EnsureSpaceRoot: %v", err)
	}

	// Wire VFS without direct ChunkIndex so RAG cleanup MUST happen via the event bus.
	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	ragMod := ragpgvector.NewModule(ragpgvector.Config{Pool: tk.Pool, EventBus: tk.EventBus})
	if err := ragMod.Init(ctx, nil); err != nil {
		t.Fatalf("ragMod.Init: %v", err)
	}
	if err := ragMod.Start(ctx); err != nil {
		t.Fatalf("ragMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = ragMod.Stop(ctx) })

	projMod := projects.NewModule(tk.Pool, tk.EventBus)
	if err := projMod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("projMod.Init: %v", err)
	}
	if err := projMod.Start(ctx); err != nil {
		t.Fatalf("projMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = projMod.Stop(ctx) })

	var cordisMu sync.Mutex
	var cordisDel []*extsdk.DomainEvent
	dispDel, err := tk.Container.RootScope().OnEventE(extsdk.EventVFSFileDeleted, func(_ context.Context, ev *extsdk.DomainEvent) error {
		cordisMu.Lock()
		cordisDel = append(cordisDel, ev)
		cordisMu.Unlock()
		return nil
	})
	if err != nil {
		t.Fatalf("OnEventE(vfs.file.deleted): %v", err)
	}
	defer dispDel()

	fileRec, err := vfs.WriteFile(ctx, sp.Slug, "docs/sub/architecture.md", []byte("# Architecture"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	fileURI := fmt.Sprintf("fdb://%s/vfs/file/%s", sp.Slug, fileRec.ID)

	if _, err := ragMod.Store().UpsertChunk(ctx, platformdb.ChunkRecord{
		SpaceID:        sp.ID,
		SourceProvider: "vfs",
		SourceKind:     "file",
		SourceURI:      fileURI,
		SourceRev:      "v1",
		ChunkIndex:     0,
		Content:        "Architecture chunk content",
		AnchorMeta:     map[string]any{"rel_path": "docs/sub/architecture.md"},
	}); err != nil {
		t.Fatalf("UpsertChunk: %v", err)
	}

	proj, err := projMod.Service().CreateProject(ctx, projects.CreateProjectInput{
		OrgID:      tk.Org.ID,
		SpaceID:    sp.ID,
		Slug:       "e2e-vfs-proj",
		Name:       "E2E VFS Project",
		Visibility: projects.VisibilitySpace,
		OwnerID:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	prop, err := projMod.Service().ProposeMemory(ctx, projects.ProposeMemoryInput{
		ProjectID:   proj.ID,
		Kind:        projects.MemoryKindFact,
		Title:       "Arch Spec Fact",
		ContentMD:   "Derived from architecture.md",
		SourceLinks: []string{fileURI},
		ProposedBy:  tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("ProposeMemory: %v", err)
	}
	approved, err := projMod.Service().ApproveMemory(ctx, proj.ID, prop.ID, tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("ApproveMemory: %v", err)
	}

	// Soft-delete the parent folder via VFS tree service.
	if _, err := vfs.SoftDeleteEntry(ctx, sp.Slug, "docs/sub", tk.Owner.User.ID); err != nil {
		t.Fatalf("SoftDeleteEntry(docs/sub): %v", err)
	}

	chunks, err := ragMod.Store().ListSourceChunks(ctx, sp.ID, "vfs", fileURI)
	if err != nil {
		t.Fatalf("ListSourceChunks: %v", err)
	}
	if len(chunks) != 0 {
		t.Fatalf("expected 0 RAG chunks after folder soft-delete event, got %d", len(chunks))
	}

	gotMem, err := projMod.Service().GetMemory(ctx, proj.ID, approved.ID)
	if err != nil {
		t.Fatalf("GetMemory: %v", err)
	}
	if !gotMem.Stale {
		t.Fatalf("expected project memory to be marked stale after folder soft-delete event")
	}

	cordisMu.Lock()
	gotDel := append([]*extsdk.DomainEvent(nil), cordisDel...)
	cordisMu.Unlock()
	if len(gotDel) != 1 {
		t.Fatalf("expected exactly 1 Cordis %q event, got %d", extsdk.EventVFSFileDeleted, len(gotDel))
	}
	if gotDel[0].DataSchema != extsdk.EventDataSchemaV1 {
		t.Fatalf("expected DataSchema=%q, got %q", extsdk.EventDataSchemaV1, gotDel[0].DataSchema)
	}
	delPayload, err := extsdk.DecodeEventData[extsdk.VFSFileDeletedPayload](gotDel[0])
	if err != nil {
		t.Fatalf("DecodeEventData[VFSFileDeletedPayload]: %v", err)
	}
	if delPayload.Kind != "folder" || len(delPayload.DeletedFileURIs) != 1 || delPayload.DeletedFileURIs[0] != fileURI {
		t.Fatalf("unexpected VFSFileDeletedPayload: %+v", delPayload)
	}
}

// TestUnifiedEventBus_AgentRunFinishedWorkflowAndRevokedSingleDelivery_PG17 proves:
//  1. conversations.Service emits canonical "agent.run.finished" over the unified bus, triggering
//     a matching workflow rule AND delivering exactly 1 event to Cordis.
//  2. PublishCoreUserRevoked over a bridged Container + drivers.EventBus delivers exactly 1 event
//     to BOTH Cordis subscribers and drivers.EventBus subscribers with zero duplicates or echoes.
func TestUnifiedEventBus_AgentRunFinishedWorkflowAndRevokedSingleDelivery_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := conversations.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}
	if err := workflows.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("workflows.Migrate: %v", err)
	}

	br, err := tk.Container.Events().BridgeDriverBus(tk.EventBus)
	if err != nil {
		t.Fatalf("BridgeDriverBus: %v", err)
	}
	t.Cleanup(func() { _ = br.Close() })

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}

	wfMod := workflows.NewModule(tk.Pool, nil, tk.EventBus)
	if err := wfMod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("wfMod.Init: %v", err)
	}
	if err := wfMod.Start(ctx); err != nil {
		t.Fatalf("wfMod.Start: %v", err)
	}
	t.Cleanup(func() { _ = wfMod.Stop(ctx) })

	wf, err := wfMod.Service().CreateWorkflow(ctx, workflows.CreateWorkflowInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		Name:          "Agent Run Archive",
		TriggerType:   workflows.TriggerEvent,
		TriggerConfig: json.RawMessage(`{"event_type":"agent.run.finished","match":{"status":"completed"}}`),
		Steps: []workflows.WorkflowStep{
			{
				ID:     "check_run_id",
				Type:   workflows.StepTypeCondition,
				Config: json.RawMessage(`{"field":"{{trigger.run_id}}","operator":"not_empty","on_false":"fail"}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	var cordisRunMu sync.Mutex
	var cordisRunEvents []*extsdk.DomainEvent
	dispRun, err := tk.Container.RootScope().OnEventE(extsdk.EventAgentRunFinished, func(_ context.Context, ev *extsdk.DomainEvent) error {
		cordisRunMu.Lock()
		cordisRunEvents = append(cordisRunEvents, ev)
		cordisRunMu.Unlock()
		return nil
	})
	if err != nil {
		t.Fatalf("OnEventE(agent.run.finished): %v", err)
	}
	defer dispRun()

	convSvc := conversations.NewService(
		conversations.NewPGStore(tk.Pool),
		conversations.NewHub(0),
		platformmem.NewAdmission(platformmem.Config{}),
		conversations.RunnerFunc(func(_ context.Context, _ conversations.RunRequest, _ func(conversations.RunEvent)) (conversations.RunResult, error) {
			return conversations.RunResult{
				ContentMD:   "Nightly audit complete.",
				SummaryText: "Nightly audit complete.",
			}, nil
		}),
		conversations.WithEventBus(tk.EventBus),
	)

	conv, err := convSvc.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		OwnerID: tk.Owner.User.ID,
		Title:   "Audit Session",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	res, err := convSvc.SendUserMessage(ctx, conversations.Actor{
		UserID:     tk.Owner.User.ID,
		OrgID:      tk.Org.ID,
		Engine:     "pi",
		ModelAlias: "claude-sonnet-4",
	}, conv.ID, "Run nightly audit", conversations.RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage: %v", err)
	}

	deadline := time.Now().Add(5 * time.Second)
	var runs []workflows.WorkflowRun
	for time.Now().Before(deadline) {
		runs, err = wfMod.Service().ListRuns(ctx, wf.ID, 10)
		if err != nil {
			t.Fatalf("ListRuns: %v", err)
		}
		if len(runs) > 0 && (runs[0].Status == workflows.RunStatusSucceeded || runs[0].Status == workflows.RunStatusFailed) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(150 * time.Millisecond)

	runs, err = wfMod.Service().ListRuns(ctx, wf.ID, 10)
	if err != nil {
		t.Fatalf("ListRuns(final): %v", err)
	}
	if len(runs) != 1 || runs[0].Status != workflows.RunStatusSucceeded {
		t.Fatalf("expected 1 succeeded workflow run triggered by agent.run.finished, got %+v", runs)
	}

	cordisRunMu.Lock()
	gotRunEvs := append([]*extsdk.DomainEvent(nil), cordisRunEvents...)
	cordisRunMu.Unlock()
	if len(gotRunEvs) != 1 {
		t.Fatalf("expected exactly 1 Cordis agent.run.finished event, got %d", len(gotRunEvs))
	}
	runPayload, err := extsdk.DecodeEventData[extsdk.AgentRunFinishedPayload](gotRunEvs[0])
	if err != nil {
		t.Fatalf("DecodeEventData[AgentRunFinishedPayload]: %v", err)
	}
	if runPayload.RunID != res.Run.ID || runPayload.Status != conversations.RunStatusCompleted {
		t.Fatalf("unexpected AgentRunFinishedPayload: %+v", runPayload)
	}

	// Verify PublishCoreUserRevoked delivers exactly ONCE to both buses when bridged.
	var revMu sync.Mutex
	var cordisRev []*extsdk.DomainEvent
	var driverRev []drivers.Event

	dispRev, err := tk.Container.RootScope().OnEventE(extsdk.EventCoreAuthUserRevoked, func(_ context.Context, ev *extsdk.DomainEvent) error {
		revMu.Lock()
		cordisRev = append(cordisRev, ev)
		revMu.Unlock()
		return nil
	})
	if err != nil {
		t.Fatalf("OnEventE(user_revoked): %v", err)
	}
	defer dispRev()
	subRev, err := tk.EventBus.Subscribe(extsdk.EventCoreAuthUserRevoked, func(_ context.Context, ev drivers.Event) {
		revMu.Lock()
		driverRev = append(driverRev, ev)
		revMu.Unlock()
	})
	if err != nil {
		t.Fatalf("EventBus.Subscribe(user_revoked): %v", err)
	}
	defer subRev.Unsubscribe()

	PublishCoreUserRevoked(ctx, tk.Container, tk.EventBus, tk.Org.ID, tk.Owner.User.ID, "disabled")

	revMu.Lock()
	cCount, dCount := len(cordisRev), len(driverRev)
	var cEv *extsdk.DomainEvent
	if cCount > 0 {
		cEv = cordisRev[0]
	}
	var dEv drivers.Event
	if dCount > 0 {
		dEv = driverRev[0]
	}
	revMu.Unlock()

	if cCount != 1 || dCount != 1 {
		t.Fatalf("PublishCoreUserRevoked bridged delivery count mismatch: cordis=%d driver=%d (want 1 each)", cCount, dCount)
	}
	if cEv.ID != dEv.ID || cEv.DataSchema != extsdk.EventDataSchemaV1 {
		t.Fatalf("expected matching event ID and dataschema=%q: cordis=%+v driver=%+v", extsdk.EventDataSchemaV1, cEv, dEv)
	}
	revPayload, err := extsdk.DecodeEventData[extsdk.AuthUserRevokedPayload](cEv)
	if err != nil {
		t.Fatalf("DecodeEventData[AuthUserRevokedPayload]: %v", err)
	}
	if revPayload.UserID != tk.Owner.User.ID || revPayload.Reason != "disabled" {
		t.Fatalf("unexpected AuthUserRevokedPayload: %+v", revPayload)
	}
}
