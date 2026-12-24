package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	acp "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

type stubNodeBridge struct {
	mu           sync.Mutex
	onlineNodes  map[string]OnlineComputeNode
	dispatchErr  error
	dispatchFn   func(ctx context.Context, req RemoteDispatchRequest, emit func(RunEvent), approve HITLApprovalFunc) (RunResult, error)
	cancelCalls  []string
	dispatchReqs []RemoteDispatchRequest
}

func (b *stubNodeBridge) IsNodeOnline(slug string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.onlineNodes[slug]
	return ok
}

func (b *stubNodeBridge) ListOnlineNodes() []OnlineComputeNode {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]OnlineComputeNode, 0, len(b.onlineNodes))
	for _, n := range b.onlineNodes {
		out = append(out, n)
	}
	return out
}

func (b *stubNodeBridge) DispatchRun(ctx context.Context, req RemoteDispatchRequest, emit func(RunEvent), approve HITLApprovalFunc) (RunResult, error) {
	b.mu.Lock()
	b.dispatchReqs = append(b.dispatchReqs, req)
	fn := b.dispatchFn
	err := b.dispatchErr
	b.mu.Unlock()
	if fn != nil {
		return fn(ctx, req, emit, approve)
	}
	if err != nil {
		return RunResult{}, err
	}
	if emit != nil {
		emit(RunEvent{Type: RunEventTextDelta, Delta: "remote-hi"})
	}
	return RunResult{ContentMD: "remote-done"}, nil
}

func (b *stubNodeBridge) CancelRun(_ context.Context, nodeSlug, runID, _ string) error {
	b.mu.Lock()
	b.cancelCalls = append(b.cancelCalls, nodeSlug+":"+runID)
	b.mu.Unlock()
	return nil
}

type stubAgentRunner struct {
	engine string
	caps   RunnerCapabilities
	probe  ProbeResult
	runFn  func(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error)
}

func (r *stubAgentRunner) Engine() string                   { return r.engine }
func (r *stubAgentRunner) Capabilities() RunnerCapabilities { return r.caps }
func (r *stubAgentRunner) Probe(_ context.Context) ProbeResult {
	p := r.probe
	p.Caps = r.caps
	return p
}
func (r *stubAgentRunner) Run(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
	if r.runFn != nil {
		return r.runFn(ctx, req, emit)
	}
	return RunResult{ContentMD: "stub-ok"}, nil
}

func TestTestKernelIsolated_Conversations_Migrate_SpaceHooks_DSAR_AndCRUD(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// 1. EmbeddedMigrations & idempotent Migrate on isolated Layer 1+2 DB.
	if files := EmbeddedMigrations(); len(files) == 0 {
		t.Fatalf("expected embedded migrations for conversations")
	}
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate(1st): %v", err)
	}
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate(2nd): %v", err)
	}

	pgStore := NewPGStore(tk.Pool)
	hub := NewHub(256 * 1024)
	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})
	svc := NewService(pgStore, hub, adm, nil, WithKillSwitchWait(2*time.Second))
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	if svc.Hub() != hub || svc.Store() != pgStore || svc.Admission() != adm {
		t.Fatalf("Service accessors mismatch")
	}

	// 2. SpaceInUseGuard (HasSpaceConversations) wired into real TestKernel PostgresStore!
	unregGuard := tk.Store.RegisterSpaceInUseGuard("conversations", svc.HasSpaceConversations)
	t.Cleanup(unregGuard)

	sp := tk.CreateSpace(t, "conv-safety", "Conv Safety Space")
	emptySp := tk.CreateSpace(t, "conv-empty", "Conv Empty Space")

	// Nil / empty guards
	var nilPG *PGStore
	var nilSvc *Service
	if ok, err := nilPG.HasSpaceConversations(ctx, sp.ID); err != nil || ok {
		t.Fatalf("nil PGStore.HasSpaceConversations expected (false, nil)")
	}
	if ok, err := nilSvc.HasSpaceConversations(ctx, sp.ID); err != nil || ok {
		t.Fatalf("nil Service.HasSpaceConversations expected (false, nil)")
	}
	if ok, err := pgStore.HasSpaceConversations(ctx, ""); err != nil || ok {
		t.Fatalf("empty spaceID HasSpaceConversations expected (false, nil)")
	}
	if ok, err := svc.HasSpaceConversations(ctx, emptySp.ID); err != nil || ok {
		t.Fatalf("empty space HasSpaceConversations expected (false, nil), got (%v, %v)", ok, err)
	}

	// Create a target member user for DSAR export/erasure verification
	subject := tk.CreateUser(t, "dsarconvuser", "dsarconvuser@testkernel.local", "DsarPass!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, subject.User.ID, "write")

	// Create conversation owned by subject
	conv, err := svc.CreateConversation(ctx, CreateConversationInput{
		OrgID:            tk.Org.ID,
		SpaceID:          sp.ID,
		Title:            "Initial Title",
		Kind:             KindDM,
		Mode:             ModeDirect,
		Visibility:       VisibilityPrivate,
		OwnerID:          subject.User.ID,
		OwnerDisplayName: "DSAR User Display",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	// SpaceInUseGuard now reports true!
	if ok, err := svc.HasSpaceConversations(ctx, sp.ID); err != nil || !ok {
		t.Fatalf("expected HasSpaceConversations=true after creating conversation, got (%v, %v)", ok, err)
	}

	// ListConversations / GetConversation / UpdateConversationTitle / UpdateConversation / UpdateConversationMemory / UpdateConversationSummary
	list, err := svc.ListConversations(ctx, ListConversationsFilter{OrgID: tk.Org.ID, SpaceID: sp.ID})
	if err != nil || len(list) != 1 || list[0].ID != conv.ID {
		t.Fatalf("ListConversations expected [conv], got %+v err=%v", list, err)
	}
	got, err := svc.GetConversation(ctx, conv.ID)
	if err != nil || got.Title != "Initial Title" {
		t.Fatalf("GetConversation failed: %+v err=%v", got, err)
	}
	renamed, err := svc.UpdateConversationTitle(ctx, conv.ID, "Renamed Title")
	if err != nil || renamed.Title != "Renamed Title" {
		t.Fatalf("UpdateConversationTitle failed: %+v err=%v", renamed, err)
	}
	pinnedTrue := true
	updTitle := "Pinned Title"
	updated, err := svc.UpdateConversation(ctx, conv.ID, UpdateConversationInput{
		Title:  &updTitle,
		Pinned: &pinnedTrue,
		Policy: json.RawMessage(`{"context_budget_tokens":4096}`),
	})
	if err != nil || !updated.Pinned || updated.Title != updTitle {
		t.Fatalf("UpdateConversation failed: %+v err=%v", updated, err)
	}
	if _, err := pgStore.UpdateConversation(ctx, conv.ID, UpdateConversationInput{Policy: json.RawMessage(`{bad`)}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for bad policy JSON, got %v", err)
	}
	if _, err := pgStore.UpdateConversation(ctx, uuid.NewString(), UpdateConversationInput{Title: &updTitle}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing conv update, got %v", err)
	}

	memUpd, err := svc.UpdateConversationMemory(ctx, conv.ID, "Remember: prefer Go 1.24 idioms.")
	if err != nil || memUpd.MemoryVersion != 1 || !strings.Contains(memUpd.MemoryMD, "Go 1.24") {
		t.Fatalf("UpdateConversationMemory failed: %+v err=%v", memUpd, err)
	}
	if err := svc.UpdateConversationSummary(ctx, conv.ID, "Prior summary."); err != nil {
		t.Fatalf("UpdateConversationSummary failed: %v", err)
	}

	// Participants & Messages (append 10 messages so CompactConversation actually compacts!)
	findUserParticipant := func(list []Participant) Participant {
		t.Helper()
		for _, p := range list {
			if p.SubjectType == SubjectUser && p.SubjectID == subject.User.ID {
				return p
			}
		}
		t.Fatalf("user participant %s not found in %+v", subject.User.ID, list)
		return Participant{}
	}
	parts, err := svc.ListParticipants(ctx, conv.ID)
	if err != nil || len(parts) == 0 {
		t.Fatalf("ListParticipants failed: %+v err=%v", parts, err)
	}
	ownerPartID := findUserParticipant(parts).ID

	for i := 1; i <= 10; i++ {
		senderType := SenderUser
		partID := ownerPartID
		if i%2 == 0 {
			senderType = SenderAgent
			partID = ""
		}
		_, err := pgStore.AppendMessage(ctx, AppendMessageInput{
			ConversationID:      conv.ID,
			SenderParticipantID: partID,
			SenderType:          senderType,
			Direction:           DirectionInternal,
			MessageKind:         MessageKindText,
			Status:              MessageStatusComplete,
			ContentMD:           strings.Repeat("Detailed technical discussion about PostgreSQL indexing and audit compliance. ", 8),
		})
		if err != nil {
			t.Fatalf("AppendMessage %d: %v", i, err)
		}
	}

	recent, err := pgStore.ListRecentMessages(ctx, conv.ID, 3)
	if err != nil || len(recent) != 3 {
		t.Fatalf("ListRecentMessages expected 3, got %d err=%v", len(recent), err)
	}
	// CompactConversation + verify EventContextCompacted published to Hub
	_, subCh, unsub := hub.SubscribeWithUser(conv.ID, subject.User.ID, 0)
	defer unsub()
	compRes, err := svc.CompactConversation(ctx, conv.ID)
	if err != nil || !compRes.Compacted || compRes.CompactedMessages == 0 || compRes.SummaryText == "" {
		t.Fatalf("CompactConversation expected compaction, got %+v err=%v", compRes, err)
	}
	select {
	case ev := <-subCh:
		if ev.Type != EventContextCompacted {
			t.Fatalf("expected EventContextCompacted, got %s", ev.Type)
		}
	case <-time.After(time.Second):
		t.Fatalf("expected EventContextCompacted on SSE hub")
	}

	// Runs: CreateRun, GetRun, ListRuns, UpdateRunContextManifest, UpdateRunSync
	run, err := pgStore.CreateRun(ctx, CreateRunInput{
		ConversationID:    conv.ID,
		OrgID:             tk.Org.ID,
		SpaceID:           sp.ID,
		TriggeredByUserID: subject.User.ID,
		Mode:              RunModeExecute,
		Engine:            "pi",
		ExecutionLocality: LocalityDesktopLocal,
		BillingMode:       BillingModeBYOS,
	})
	if err != nil {
		t.Fatalf("CreateRun: %v", err)
	}
	if gotRun, err := svc.GetRun(ctx, run.ID); err != nil || gotRun.ID != run.ID {
		t.Fatalf("GetRun failed: %+v err=%v", gotRun, err)
	}
	if runs, err := svc.ListRuns(ctx, conv.ID); err != nil || len(runs) != 1 {
		t.Fatalf("ListRuns expected 1, got %d err=%v", len(runs), err)
	}
	if err := pgStore.UpdateRunContextManifest(ctx, run.ID, json.RawMessage(`{"tokens":1200}`)); err != nil {
		t.Fatalf("UpdateRunContextManifest: %v", err)
	}
	if err := pgStore.UpdateRunContextManifest(ctx, run.ID, json.RawMessage(`{bad`)); err != nil {
		t.Fatalf("expected nil for ignored invalid context_manifest JSON, got %v", err)
	}
	if err := pgStore.UpdateRunContextManifest(ctx, "not-a-uuid", json.RawMessage(`{}`)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for invalid runID in UpdateRunContextManifest, got %v", err)
	}
	// UpdateRunSync: running + invalid status + missing run
	if _, err := pgStore.UpdateRunSync(ctx, UpdateRunSyncInput{
		RunID: run.ID, Status: RunStatusRunning, ExternalSessionID: "sess-1", BillingMode: BillingModeBYOS, RunnerMeta: json.RawMessage(`{"lease_epoch":1}`),
	}); err != nil {
		t.Fatalf("UpdateRunSync running: %v", err)
	}
	if _, err := pgStore.UpdateRunSync(ctx, UpdateRunSyncInput{
		RunID: run.ID, Status: "bogus",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for bogus status, got %v", err)
	}
	if _, err := pgStore.UpdateRunSync(ctx, UpdateRunSyncInput{
		RunID: uuid.NewString(), Status: RunStatusCompleted,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing run, got %v", err)
	}

	// ServeSSE & BroadcastAuthRevoked through Service wrappers
	beforeSubs := hub.ActiveSubscribers(conv.ID)
	sseCtx, sseCancel := context.WithCancel(ctx)
	sseReq := httptest.NewRequest(http.MethodGet, "/events", nil).WithContext(sseCtx)
	sseRec := httptest.NewRecorder()
	sseDone := make(chan struct{})
	go func() {
		svc.ServeSSE(sseRec, sseReq, conv.ID, subject.User.ID)
		close(sseDone)
	}()
	subDeadline := time.Now().Add(2 * time.Second)
	for hub.ActiveSubscribers(conv.ID) <= beforeSubs {
		if time.Now().After(subDeadline) {
			sseCancel()
			<-sseDone
			t.Fatalf("timed out waiting for ServeSSE subscriber registration")
		}
		time.Sleep(5 * time.Millisecond)
	}
	revoked := svc.BroadcastAuthRevoked(subject.User.ID)
	if revoked == 0 {
		t.Fatalf("expected BroadcastAuthRevoked to disconnect >=1 subscriber")
	}
	sseCancel()
	<-sseDone

	// 3. GDPR DSARSubjectHook ExportSubject & EraseSubjectTx via real TestKernel GDPRService!
	dsarHook := NewDSARHook(tk.Pool)
	unregDSAR := tk.GDPR.RegisterDSARHook("conversations", dsarHook)
	t.Cleanup(unregDSAR)

	// Nil guards
	var nilHook *DSARHook
	if err := nilHook.ExportSubject(ctx, tk.Org.ID, subject.User.ID, &coreops.DSARExport{}); err != nil {
		t.Fatalf("nil DSARHook.ExportSubject: %v", err)
	}
	if err := nilHook.EraseSubjectTx(ctx, nil, tk.Org.ID, subject.User.ID, time.Now(), nil); err != nil {
		t.Fatalf("nil DSARHook.EraseSubjectTx: %v", err)
	}

	exported, err := tk.GDPR.ExportSubject(ctx, tk.Org.ID, subject.User.ID)
	if err != nil {
		t.Fatalf("GDPR.ExportSubject: %v", err)
	}
	if len(exported.Conversations) != 1 || exported.Conversations[0].ID != conv.ID {
		t.Fatalf("expected 1 exported conversation, got %+v", exported.Conversations)
	}
	if len(exported.Messages) != 5 {
		t.Fatalf("expected 5 user-authored exported messages, got %d", len(exported.Messages))
	}

	cert, err := tk.GDPR.EraseSubject(ctx, tk.Org.ID, tk.Owner.User.ID, subject.User.ID)
	if err != nil {
		t.Fatalf("GDPR.EraseSubject: %v", err)
	}
	if cert.Counts.MessagesRedacted != 5 {
		t.Fatalf("expected 5 messages redacted by DSARHook, got %d", cert.Counts.MessagesRedacted)
	}
	msgsAfter, _ := svc.ListMessages(ctx, conv.ID, 0, 50)
	redactedCount := 0
	for _, m := range msgsAfter {
		if m.Status == "redacted" && m.ContentMD == coreops.DSARRedactedMessageText {
			redactedCount++
		}
	}
	if redactedCount != 5 {
		t.Fatalf("expected 5 redacted messages in PG17, got %d", redactedCount)
	}
	partsAfter, err := svc.ListParticipants(ctx, conv.ID)
	if err != nil {
		t.Fatalf("ListParticipants after erasure: %v", err)
	}
	erasedUserPart := findUserParticipant(partsAfter)
	if erasedUserPart.DisplayName != coreops.DSARErasedDisplayName {
		t.Fatalf("expected participant display_name=%q after erasure, got %q", coreops.DSARErasedDisplayName, erasedUserPart.DisplayName)
	}

	// DeleteConversation empty error + success
	if err := svc.DeleteConversation(ctx, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty DeleteConversation")
	}
	if err := svc.DeleteConversation(ctx, conv.ID); err != nil {
		t.Fatalf("DeleteConversation: %v", err)
	}
	if ok, _ := svc.HasSpaceConversations(ctx, sp.ID); ok {
		t.Fatalf("expected HasSpaceConversations=false after deleting last conversation")
	}
}

func TestRemoteNodeRunner_RunnerRegistry_ACP_AndHelpers(t *testing.T) {
	ctx := context.Background()

	// 1. RemoteNodeRunner full matrix
	var nilRemote *RemoteNodeRunner
	if nilRemote.Engine() != "" || nilRemote.nodeSlug() != "" || nilRemote.Capabilities().Locality != LocalityRemoteNode || nilRemote.Probe(ctx).Available {
		t.Fatalf("unexpected nil RemoteNodeRunner behavior")
	}
	if _, err := nilRemote.Run(ctx, RunRequest{}, nil); !errors.Is(err, ErrRunnerUnavailable) {
		t.Fatalf("expected ErrRunnerUnavailable for nil RemoteNodeRunner.Run, got %v", err)
	}

	bridge := &stubNodeBridge{
		onlineNodes: map[string]OnlineComputeNode{
			"gpu-box": {
				Slug: "gpu-box",
				InstalledAgents: []RemoteInstalledAgent{
					{ID: "opencode", DisplayName: "OpenCode", Available: true, AuthReady: true},
				},
				LocalModels: []RemoteLocalModel{
					{Engine: "ollama", Status: "online", Models: []string{"llama3"}},
				},
			},
		},
	}

	rr := NewRemoteNodeRunner(RemoteNodeRunnerConfig{
		Bridge:            bridge,
		NodeSlug:          "gpu-box",
		Engine:            "", // defaults to acp:opencode
		DefaultArgs:       []string{"--fast"},
		DefaultWorkDir:    "/tmp",
		SupportsLocalOnly: false,
	})
	if rr.Engine() != "acp:opencode" || rr.nodeSlug() != "gpu-box" || !rr.Probe(ctx).Available {
		t.Fatalf("unexpected RemoteNodeRunner defaults/probe: engine=%s probe=%+v", rr.Engine(), rr.Probe(ctx))
	}
	if rrNoSlug := NewRemoteNodeRunner(RemoteNodeRunnerConfig{Bridge: bridge}); rrNoSlug.Probe(ctx).Available {
		t.Fatalf("expected Probe Available=false for empty nodeSlug")
	}
	if rrOff := NewRemoteNodeRunner(RemoteNodeRunnerConfig{Bridge: bridge, NodeSlug: "offline-box"}); rrOff.Probe(ctx).Available {
		t.Fatalf("expected Probe Available=false for offline node")
	}

	// local_only blocked when SupportsLocalOnly=false
	if _, err := rr.Run(WithSpaceModelPolicy(ctx, SpaceModelPolicyLocalOnly), RunRequest{
		Conversation: Conversation{ID: "c1"},
		UserMessage:  Message{ContentMD: "hi"},
	}, nil); !errors.Is(err, ErrLocalOnlyViolation) {
		t.Fatalf("expected ErrLocalOnlyViolation, got %v", err)
	}
	// Offline node returns ErrRunnerUnavailable
	if _, err := rr.Run(ctx, RunRequest{ComputeNodeSlug: "missing-node"}, nil); !errors.Is(err, ErrRunnerUnavailable) {
		t.Fatalf("expected ErrRunnerUnavailable for offline node, got %v", err)
	}
	// Missing node slug returns ErrInvalid
	rrEmpty := NewRemoteNodeRunner(RemoteNodeRunnerConfig{Bridge: bridge, SupportsLocalOnly: true})
	if _, err := rrEmpty.Run(ctx, RunRequest{}, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty node slug, got %v", err)
	}
	// Successful dispatch strips acp: prefix
	res, err := rr.Run(ctx, RunRequest{
		Conversation: Conversation{ID: "c1"},
		SpaceID:      "sp1",
		Run:          AgentRun{ID: "run-1", Engine: "acp:opencode"},
		UserMessage:  Message{ContentMD: "hello remote"},
	}, nil)
	if err != nil || res.ContentMD != "remote-done" {
		t.Fatalf("RemoteNodeRunner.Run failed: %+v err=%v", res, err)
	}
	if stripEnginePrefix("cli:codex") != "codex" || stripEnginePrefix("pi") != "pi" {
		t.Fatalf("stripEnginePrefix mismatch")
	}

	// Context cancel during dispatch triggers CancelRun
	bridge.dispatchFn = func(dctx context.Context, _ RemoteDispatchRequest, _ func(RunEvent), _ HITLApprovalFunc) (RunResult, error) {
		<-dctx.Done()
		return RunResult{}, dctx.Err()
	}
	cctx, ccancel := context.WithCancel(ctx)
	go func() {
		time.Sleep(15 * time.Millisecond)
		ccancel()
	}()
	if _, err := rr.Run(cctx, RunRequest{Run: AgentRun{ID: "run-cancel"}}, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	bridge.mu.Lock()
	cancels := len(bridge.cancelCalls)
	bridge.mu.Unlock()
	if cancels != 1 {
		t.Fatalf("expected 1 CancelRun call on context cancel, got %d", cancels)
	}
	bridge.dispatchFn = nil

	// 2. RunnerRegistry options, Register/Get/Unregister/SetNodeBridge/Resolve/Run/ListRuntimes
	reg := NewRunnerRegistry(
		WithDefaultEngine("pi"),
		WithSpacePolicyResolver(func(_ context.Context, spaceID string) (string, error) {
			if spaceID == "local-sp" {
				return SpaceModelPolicyLocalOnly, nil
			}
			return SpaceModelPolicyAny, nil
		}),
		WithRemoteApproval(func(_ context.Context, _ drivers.HITLPermissionRequest) (drivers.HITLPermissionDecision, error) {
			return drivers.HITLPermissionDecision{Approved: true}, nil
		}),
		WithLocalDiscovery(func(_ context.Context) []ProbeResult { return nil }),
	)
	reg.SetNodeBridge(bridge)

	if err := reg.Register(nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid registering nil runner")
	}
	stubPi := &stubAgentRunner{
		engine: "pi",
		caps:   RunnerCapabilities{Engine: "pi", SupportsLocalOnly: true, Locality: LocalityServerProcess},
		probe:  ProbeResult{Available: true},
	}
	if err := reg.Register(stubPi); err != nil {
		t.Fatalf("Register stubPi: %v", err)
	}
	if got, ok := reg.Get("pi"); !ok || got.Engine() != "pi" {
		t.Fatalf("Get(pi) failed")
	}
	if SpaceModelPolicyFromContext(WithSpaceModelPolicy(ctx, SpaceModelPolicyLocalOnly)) != SpaceModelPolicyLocalOnly {
		t.Fatalf("WithSpaceModelPolicy / SpaceModelPolicyFromContext mismatch")
	}
	if HITLApprovalFromContext(WithHITLApproval(ctx, func(_ context.Context, _ drivers.HITLPermissionRequest) (drivers.HITLPermissionDecision, error) {
		return drivers.HITLPermissionDecision{Approved: true}, nil
	})) == nil {
		t.Fatalf("WithHITLApproval failed")
	}
	if runRes, err := reg.Run(ctx, RunRequest{SpaceID: "local-sp", Run: AgentRun{Engine: "pi"}}, nil); err != nil || runRes.ContentMD != "stub-ok" {
		t.Fatalf("RunnerRegistry.Run failed: %+v err=%v", runRes, err)
	}
	runtimes := reg.ListRuntimes(ctx, "local-sp")
	if len(runtimes) < 2 {
		t.Fatalf("expected >=2 runtimes (pi + remote gpu-box), got %d", len(runtimes))
	}
	// Resolve remote node with local_only space (gpu-box has LocalModels so remoteNodeSupportsLocalOnly=true!)
	if resolved, err := reg.Resolve(ctx, RunRequest{SpaceID: "local-sp", ComputeNodeSlug: "gpu-box", Run: AgentRun{Engine: "acp:opencode"}}); err != nil || resolved == nil {
		t.Fatalf("expected remote node with local models to resolve for local_only space, err=%v", err)
	}
	reg.Unregister("pi")
	if _, ok := reg.Get("pi"); ok {
		t.Fatalf("expected pi unregistered")
	}

	// 3. ACP unsupported client stubs + toACPMCPServers + formatStderrSuffix + compaction & runner_gateway helpers
	sess := &acpSession{}
	if _, err := sess.ReadTextFile(ctx, acp.ReadTextFileRequest{}); err == nil {
		t.Fatalf("expected ReadTextFile error")
	}
	if _, err := sess.WriteTextFile(ctx, acp.WriteTextFileRequest{}); err == nil {
		t.Fatalf("expected WriteTextFile error")
	}
	if _, err := sess.CreateTerminal(ctx, acp.CreateTerminalRequest{}); err == nil {
		t.Fatalf("expected CreateTerminal error")
	}
	if _, err := sess.KillTerminal(ctx, acp.KillTerminalRequest{}); err == nil {
		t.Fatalf("expected KillTerminal error")
	}
	if _, err := sess.TerminalOutput(ctx, acp.TerminalOutputRequest{}); err == nil {
		t.Fatalf("expected TerminalOutput error")
	}
	if _, err := sess.ReleaseTerminal(ctx, acp.ReleaseTerminalRequest{}); err == nil {
		t.Fatalf("expected ReleaseTerminal error")
	}
	if _, err := sess.WaitForTerminalExit(ctx, acp.WaitForTerminalExitRequest{}); err == nil {
		t.Fatalf("expected WaitForTerminalExit error")
	}
	if _, err := sess.CreateElicitation(ctx, acp.CreateElicitationRequest{}); err == nil {
		t.Fatalf("expected CreateElicitation error")
	}
	if err := sess.CompleteElicitation(ctx, acp.CompleteElicitationNotification{}); err != nil {
		t.Fatalf("expected nil CompleteElicitation")
	}

	mcpSrvs := toACPMCPServers([]ACPMCPServerConfig{
		{Name: "s-http", Type: "http", URL: "https://mcp.example.com", Headers: map[string]string{"X-B": "2", "X-A": "1"}},
		{Name: "s-sse", Type: "sse", URL: "https://sse.example.com"},
		{Name: "s-stdio", Type: "stdio", Command: "npx", Args: []string{"-y", "srv"}},
	})
	if len(mcpSrvs) != 3 || mcpSrvs[0].Http == nil || mcpSrvs[1].Sse == nil || mcpSrvs[2].Stdio == nil {
		t.Fatalf("toACPMCPServers mismatch: %+v", mcpSrvs)
	}
	if formatStderrSuffix("") != "" || !strings.Contains(formatStderrSuffix(strings.Repeat("x", 400)), "...") {
		t.Fatalf("formatStderrSuffix mismatch")
	}
	if firstNonEmptyString("", "  ", "ok") != "ok" || extractACPContentBlockText(acp.ContentBlock{}) != "" {
		t.Fatalf("acp helper mismatch")
	}

	// Compaction persona header + pi_runner + runner_gateway helpers
	hdr := BuildCompactPersonaSkillsHeader(&AgentPolicy{
		ProfileName: "Reviewer",
		ProfileSlug: "reviewer",
		PersonaMD:   "Be concise.",
		SkillSlugs:  []string{"sql-audit"},
	}, []SkillPrompt{{Slug: "sql-audit", Name: "SQL Audit", Description: "Check queries", PromptMD: "Remember SLA < 200ms.", Activated: true}})
	if !strings.Contains(hdr, "Be concise.") || !strings.Contains(hdr, "sql-audit") || !strings.Contains(hdr, "Remember SLA") {
		t.Fatalf("BuildCompactPersonaSkillsHeader missing sections: %s", hdr)
	}
	if got := filterPiTools([]string{"read", "bash", "unknown_tool"}); len(got) != 2 || got[0] != "read" || got[1] != "bash" {
		t.Fatalf("filterPiTools mismatch: %+v", got)
	}
	if !looksLikeDataQuery("count rows in sales table") || looksLikeDataQuery("hello there") {
		t.Fatalf("looksLikeDataQuery mismatch")
	}
	if truncateBytes("abcdef", 4) != "abcd\n…[truncated]" || truncateBytes("abc", 4) != "abc" {
		t.Fatalf("truncateBytes mismatch")
	}
	if string(normalizeJSONArgs("")) != "{}" || !strings.Contains(string(normalizeJSONArgs("not-json")), `"raw":"not-json"`) {
		t.Fatalf("normalizeJSONArgs mismatch: %s", string(normalizeJSONArgs("not-json")))
	}

	// Store enum negative branches & mapPGError
	if isValidKind("x") || isValidMode("x") || isValidOrigin("x") || isValidVisibility("x") || isValidStatus("x") ||
		isValidSenderType("x") || isValidDirection("x") || isValidMessageKind("x") || isValidMessageStatus("x") ||
		isValidRunMode("x") || isValidRunStatus("x") || isValidExecutionLocality("x") || isValidBillingMode("x") {
		t.Fatalf("expected invalid enum checks to return false")
	}
	if mapPGError(nil) != nil ||
		!errors.Is(mapPGError(&pgconn.PgError{Code: "23505"}), ErrConflict) ||
		!errors.Is(mapPGError(&pgconn.PgError{Code: "23503"}), ErrNotFound) ||
		!errors.Is(mapPGError(&pgconn.PgError{Code: "22P02"}), ErrInvalid) {
		t.Fatalf("mapPGError mismatch")
	}
}
