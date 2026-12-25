package conversations

import (
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestConversations_EmitsAgentRunFinishedAndConvMessageCreated_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}
	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}

	var mu sync.Mutex
	var runFinishedEvents []drivers.Event
	var msgCreatedEvents []drivers.Event
	runCh := make(chan drivers.Event, 8)

	subRun, err := tk.EventBus.Subscribe(extsdk.EventAgentRunFinished, func(_ context.Context, ev drivers.Event) {
		mu.Lock()
		runFinishedEvents = append(runFinishedEvents, ev)
		mu.Unlock()
		select {
		case runCh <- ev:
		default:
		}
	})
	if err != nil {
		t.Fatalf("subscribe agent.run.finished: %v", err)
	}
	defer subRun.Unsubscribe()

	subMsg, err := tk.EventBus.Subscribe(extsdk.EventConvMessageCreated, func(_ context.Context, ev drivers.Event) {
		mu.Lock()
		msgCreatedEvents = append(msgCreatedEvents, ev)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("subscribe conv.message.created: %v", err)
	}
	defer subMsg.Unsubscribe()

	store := NewPGStore(tk.Pool)
	hub := NewHub(0)
	adm := memory.NewAdmission(memory.Config{})

	var modeFail bool
	var blockAbort chan struct{}
	svc := NewService(store, hub, adm, RunnerFunc(func(rCtx context.Context, req RunRequest, _ func(RunEvent)) (RunResult, error) {
		if blockAbort != nil {
			close(blockAbort)
			<-rCtx.Done()
			return RunResult{}, rCtx.Err()
		}
		if modeFail {
			return RunResult{}, errors.New("simulated runner failure")
		}
		return RunResult{
			ContentMD:   "Daily financial reconciliation completed cleanly.",
			SummaryText: "Completed daily financial reconciliation.",
		}, nil
	}), WithEventBus(tk.EventBus))

	conv, err := svc.CreateConversation(ctx, CreateConversationInput{
		OrgID:   tk.Org.ID,
		SpaceID: sp.ID,
		OwnerID: tk.Owner.User.ID,
		Title:   "Ops Reconciliation",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	// 1. Successful run emits conv.message.created (user + assistant) and agent.run.finished (completed).
	sendRes, err := svc.SendUserMessage(ctx, Actor{
		UserID:         tk.Owner.User.ID,
		OrgID:          tk.Org.ID,
		Engine:         "pi",
		ModelAlias:     "claude-sonnet-4",
		AgentProfileID: "prof-finance-1",
	}, conv.ID, "Run daily reconciliation", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage(success): %v", err)
	}

	var evOK drivers.Event
	select {
	case evOK = <-runCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for agent.run.finished (completed)")
	}
	if evOK.Type != extsdk.EventAgentRunFinished || evOK.SpecVersion != drivers.CloudEventsSpecVersion || evOK.ID == "" || evOK.SpaceID != sp.ID {
		t.Fatalf("unexpected agent.run.finished envelope: %+v", evOK)
	}
	if _, err := extsdk.ParseURI(evOK.SubjectURI); err != nil {
		t.Fatalf("agent.run.finished SubjectURI %q invalid: %v", evOK.SubjectURI, err)
	}
	var pOK extsdk.AgentRunFinishedPayload
	if err := json.Unmarshal(evOK.Data, &pOK); err != nil {
		t.Fatalf("unmarshal AgentRunFinishedPayload: %v", err)
	}
	if pOK.RunID != sendRes.Run.ID || pOK.ConversationID != conv.ID || pOK.SpaceID != sp.ID || pOK.Status != RunStatusCompleted || pOK.Model != "claude-sonnet-4" || pOK.AgentProfileID != "prof-finance-1" || pOK.MessageID <= 0 || !strings.Contains(pOK.Summary, "reconciliation") {
		t.Fatalf("unexpected AgentRunFinishedPayload(completed): %+v", pOK)
	}

	mu.Lock()
	msgCount := len(msgCreatedEvents)
	firstMsgEv := drivers.Event{}
	if msgCount > 0 {
		firstMsgEv = msgCreatedEvents[0]
	}
	mu.Unlock()
	if msgCount < 2 {
		t.Fatalf("expected >= 2 conv.message.created events (user + agent), got %d", msgCount)
	}
	if _, err := extsdk.ParseURI(firstMsgEv.SubjectURI); err != nil {
		t.Fatalf("conv.message.created SubjectURI %q invalid: %v", firstMsgEv.SubjectURI, err)
	}
	var msgPayload extsdk.ConvMessageCreatedPayload
	if err := json.Unmarshal(firstMsgEv.Data, &msgPayload); err != nil {
		t.Fatalf("unmarshal ConvMessageCreatedPayload: %v", err)
	}
	if msgPayload.ConversationID != conv.ID || msgPayload.SenderType != SenderUser || msgPayload.Seq <= 0 {
		t.Fatalf("unexpected user ConvMessageCreatedPayload: %+v", msgPayload)
	}

	// 2. Failed run emits agent.run.finished with status="failed" and error.
	modeFail = true
	failRes, err := svc.SendUserMessage(ctx, Actor{
		UserID:     tk.Owner.User.ID,
		OrgID:      tk.Org.ID,
		ModelAlias: "default",
	}, conv.ID, "Trigger failure", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage(fail): %v", err)
	}
	var evFail drivers.Event
	select {
	case evFail = <-runCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for agent.run.finished (failed)")
	}
	var pFail extsdk.AgentRunFinishedPayload
	if err := json.Unmarshal(evFail.Data, &pFail); err != nil {
		t.Fatalf("unmarshal failed payload: %v", err)
	}
	if pFail.RunID != failRes.Run.ID || pFail.Status != RunStatusFailed || !strings.Contains(pFail.Error, "simulated runner failure") {
		t.Fatalf("unexpected AgentRunFinishedPayload(failed): %+v", pFail)
	}

	// 3. Aborted run emits agent.run.finished with status="aborted".
	modeFail = false
	blockAbort = make(chan struct{})
	abortRes, err := svc.SendUserMessage(ctx, Actor{
		UserID:     tk.Owner.User.ID,
		OrgID:      tk.Org.ID,
		ModelAlias: "default",
	}, conv.ID, "Trigger abort", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage(abort): %v", err)
	}
	<-blockAbort
	if err := svc.AbortConversation(ctx, conv.ID); err != nil {
		t.Fatalf("AbortConversation: %v", err)
	}
	var evAbort drivers.Event
	select {
	case evAbort = <-runCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for agent.run.finished (aborted)")
	}
	var pAbort extsdk.AgentRunFinishedPayload
	if err := json.Unmarshal(evAbort.Data, &pAbort); err != nil {
		t.Fatalf("unmarshal aborted payload: %v", err)
	}
	if pAbort.RunID != abortRes.Run.ID || pAbort.Status != RunStatusAborted {
		t.Fatalf("unexpected AgentRunFinishedPayload(aborted): %+v", pAbort)
	}

	// 4. CompleteExternalRun(phase="final") emits agent.run.finished ONCE (idempotent on duplicate retry).
	blockAbort = nil
	extSend, err := svc.SendUserMessage(ctx, Actor{
		UserID:            tk.Owner.User.ID,
		OrgID:             tk.Org.ID,
		ExecutionLocality: contracts.LocalityDesktopLocal,
		ModelAlias:        "local-qwen",
	}, conv.ID, "Run desktop task", RunModeExecute)
	if err != nil || extSend.Run == nil {
		t.Fatalf("SendUserMessage(desktop_local): run=%v err=%v", extSend.Run, err)
	}
	extIn := CompleteExternalRunInput{
		ConversationID:    conv.ID,
		RunID:             extSend.Run.ID,
		LeaseEpoch:        1,
		Phase:             SyncPhaseFinal,
		Status:            RunStatusCompleted,
		ContentMD:         "Desktop run output",
		ExternalMessageID: "ext-msg-1",
	}
	if _, err := svc.CompleteExternalRun(ctx, extIn); err != nil {
		t.Fatalf("CompleteExternalRun(final): %v", err)
	}
	var evExt drivers.Event
	select {
	case evExt = <-runCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for agent.run.finished (external)")
	}
	var pExt extsdk.AgentRunFinishedPayload
	if err := json.Unmarshal(evExt.Data, &pExt); err != nil {
		t.Fatalf("unmarshal external payload: %v", err)
	}
	if pExt.RunID != extSend.Run.ID || pExt.Status != RunStatusCompleted || pExt.Model != "local-qwen" {
		t.Fatalf("unexpected AgentRunFinishedPayload(external): %+v", pExt)
	}
	// Duplicate final sync must NOT re-emit agent.run.finished.
	if resDup, err := svc.CompleteExternalRun(ctx, extIn); err != nil || !resDup.Deduplicated {
		t.Fatalf("expected deduplicated CompleteExternalRun, got dup=%v err=%v", resDup.Deduplicated, err)
	}
	select {
	case dupEv := <-runCh:
		t.Fatalf("duplicate CompleteExternalRun should not emit extra agent.run.finished, got %+v", dupEv)
	case <-time.After(100 * time.Millisecond):
	}
}
