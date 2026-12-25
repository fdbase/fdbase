package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
)

type memConversationStore struct {
	mu           sync.Mutex
	convs        map[string]Conversation
	participants map[string][]Participant
	messages     map[string][]Message
	runs         map[string]AgentRun
	nextMsgID    int64
}

func newMemConversationStore() *memConversationStore {
	return &memConversationStore{
		convs:        make(map[string]Conversation),
		participants: make(map[string][]Participant),
		messages:     make(map[string][]Message),
		runs:         make(map[string]AgentRun),
	}
}

func (m *memConversationStore) CreateConversation(_ context.Context, in CreateConversationInput) (Conversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	id := uuid.NewString()
	conv := Conversation{
		ID:        id,
		OrgID:     defaultIfEmpty(in.OrgID, uuid.NewString()),
		SpaceID:   defaultIfEmpty(in.SpaceID, uuid.NewString()),
		SpaceSlug: defaultIfEmpty(in.SpaceSlug, "org-all"),
		Origin:    defaultIfEmpty(in.Origin, OriginNative),
		Title:     defaultIfEmpty(in.Title, "Test Conversation"),
		Kind:      defaultIfEmpty(in.Kind, KindDM),
		Mode:      defaultIfEmpty(in.Mode, ModeDirect),
		Status:    StatusActive,
		OwnerID:   in.OwnerID,
		Policy:    json.RawMessage(DefaultConversationPolicyJSON),
		CreatedAt: now,
		UpdatedAt: now,
	}
	m.convs[id] = conv
	if in.OwnerID != "" {
		m.participants[id] = append(m.participants[id], Participant{
			ID:             uuid.NewString(),
			ConversationID: id,
			SubjectType:    SubjectUser,
			SubjectID:      in.OwnerID,
			Role:           ParticipantRoleOwner,
			Status:         ParticipantStatusActive,
		})
	}
	if !in.SkipDefaultAgent {
		m.participants[id] = append(m.participants[id], Participant{
			ID:             uuid.NewString(),
			ConversationID: id,
			SubjectType:    SubjectAgent,
			SubjectID:      DefaultInternalAgentID,
			Role:           ParticipantRoleMember,
			Status:         ParticipantStatusActive,
		})
	}
	return conv, nil
}

func (m *memConversationStore) ListConversations(_ context.Context, _ ListConversationsFilter) ([]Conversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Conversation, 0, len(m.convs))
	for _, c := range m.convs {
		out = append(out, c)
	}
	return out, nil
}

func (m *memConversationStore) GetConversation(_ context.Context, id string) (Conversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.convs[id]
	if !ok {
		return Conversation{}, ErrNotFound
	}
	return c, nil
}

func (m *memConversationStore) UpdateConversationTitle(_ context.Context, id, title string) (Conversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.convs[id]
	if !ok {
		return Conversation{}, ErrNotFound
	}
	c.Title = title
	m.convs[id] = c
	return c, nil
}

func (m *memConversationStore) UpdateConversationSummary(_ context.Context, id, summaryText string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.convs[id]
	if !ok {
		return ErrNotFound
	}
	c.SummaryText = summaryText
	m.convs[id] = c
	return nil
}

func (m *memConversationStore) DeleteConversation(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.convs, id)
	return nil
}

func (m *memConversationStore) ListParticipants(_ context.Context, convID string) ([]Participant, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]Participant(nil), m.participants[convID]...), nil
}

func (m *memConversationStore) AppendMessage(_ context.Context, in AppendMessageInput) (Message, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.convs[in.ConversationID]
	if !ok {
		return Message{}, ErrNotFound
	}
	if ext := strings.TrimSpace(in.ExternalMessageID); ext != "" {
		for _, existing := range m.messages[in.ConversationID] {
			if existing.ExternalMessageID == ext {
				existing.Deduplicated = true
				return existing, nil
			}
		}
	}
	m.nextMsgID++
	c.LastSeq++
	now := time.Now().UTC()
	c.LastMessageAt = &now
	m.convs[in.ConversationID] = c
	msg := Message{
		ID:                  m.nextMsgID,
		ConversationID:      in.ConversationID,
		Seq:                 c.LastSeq,
		ExternalMessageID:   strings.TrimSpace(in.ExternalMessageID),
		Direction:           defaultIfEmpty(in.Direction, DirectionInternal),
		SentAt:              now,
		SenderParticipantID: in.SenderParticipantID,
		SenderType:          in.SenderType,
		MessageKind:         defaultIfEmpty(in.MessageKind, MessageKindText),
		ContentMD:           in.ContentMD,
		ContentJSON:         in.ContentJSON,
		ToolMeta:            normalizeJSON(in.ToolMeta, `{}`),
		Citations:           normalizeJSON(in.Citations, `[]`),
		TokenUsage:          normalizeJSON(in.TokenUsage, `{}`),
		RunID:               in.RunID,
		Status:              defaultIfEmpty(in.Status, MessageStatusComplete),
		Error:               in.Error,
		CreatedAt:           now,
	}
	m.messages[in.ConversationID] = append(m.messages[in.ConversationID], msg)
	return msg, nil
}

func (m *memConversationStore) ListMessages(_ context.Context, convID string, afterSeq int64, _ int) ([]Message, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Message, 0)
	for _, msg := range m.messages[convID] {
		if msg.Seq > afterSeq {
			out = append(out, msg)
		}
	}
	return out, nil
}

func (m *memConversationStore) SearchMessages(_ context.Context, _ string, _ string, _ int) ([]Message, error) {
	return []Message{}, nil
}

func (m *memConversationStore) CreateRun(_ context.Context, in CreateRunInput) (AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	run := AgentRun{
		ID:                uuid.NewString(),
		OrgID:             in.OrgID,
		SpaceID:           in.SpaceID,
		ConversationID:    in.ConversationID,
		ParticipantID:     in.ParticipantID,
		TriggeredByUserID: in.TriggeredByUserID,
		OwnerNode:         in.OwnerNode,
		ComputeNodeID:     in.ComputeNodeID,
		Engine:            defaultIfEmpty(in.Engine, "pi"),
		ModelAlias:        defaultIfEmpty(in.ModelAlias, "default"),
		Mode:              defaultIfEmpty(in.Mode, RunModeExecute),
		Status:            defaultIfEmpty(in.Status, RunStatusQueued),
		SessionDir:        in.SessionDir,
		ParentRunID:       in.ParentRunID,
		ContextManifest:   in.ContextManifest,
		ExecutionLocality: defaultIfEmpty(in.ExecutionLocality, contracts.LocalityServerProcess),
		BillingMode:       defaultIfEmpty(in.BillingMode, contracts.BillingModeBYOK),
		ExternalSessionID: in.ExternalSessionID,
		RunnerMeta:        normalizeJSON(in.RunnerMeta, `{}`),
		StartedAt:         now,
	}
	m.runs[run.ID] = run
	return run, nil
}

func (m *memConversationStore) GetRun(_ context.Context, runID string) (AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return AgentRun{}, ErrNotFound
	}
	return r, nil
}

func (m *memConversationStore) UpdateRunStatus(_ context.Context, runID, status, errMsg string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return ErrNotFound
	}
	r.Status = status
	if errMsg != "" {
		r.Error = errMsg
	}
	if isTerminalRunStatus(status) && r.FinishedAt == nil {
		now := time.Now().UTC()
		r.FinishedAt = &now
	}
	m.runs[runID] = r
	return nil
}

func (m *memConversationStore) UpdateRunSync(_ context.Context, in UpdateRunSyncInput) (AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[in.RunID]
	if !ok {
		return AgentRun{}, ErrNotFound
	}
	if in.Status != "" {
		r.Status = in.Status
	}
	if in.Error != "" {
		r.Error = in.Error
	}
	if isTerminalRunStatus(r.Status) && r.FinishedAt == nil {
		now := time.Now().UTC()
		r.FinishedAt = &now
	}
	if in.ExternalSessionID != "" {
		r.ExternalSessionID = in.ExternalSessionID
	}
	if in.BillingMode != "" {
		r.BillingMode = in.BillingMode
	}
	if len(in.RunnerMeta) > 0 {
		existing := map[string]any{}
		_ = json.Unmarshal(r.RunnerMeta, &existing)
		patch := map[string]any{}
		if err := json.Unmarshal(in.RunnerMeta, &patch); err != nil {
			return AgentRun{}, ErrInvalid
		}
		for k, v := range patch {
			existing[k] = v
		}
		r.RunnerMeta = agent.FormatJSON(existing)
	}
	m.runs[r.ID] = r
	return r, nil
}

func (m *memConversationStore) ListRuns(_ context.Context, convID string) ([]AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]AgentRun, 0)
	for _, r := range m.runs {
		if r.ConversationID == convID {
			out = append(out, r)
		}
	}
	return out, nil
}

func (m *memConversationStore) AbortActiveRunsByConversation(_ context.Context, convID, reason string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	var ids []string
	for id, r := range m.runs {
		if r.ConversationID == convID && !isTerminalRunStatus(r.Status) {
			r.Status = RunStatusAborted
			r.FinishedAt = &now
			if r.Error == "" {
				r.Error = reason
			}
			m.runs[id] = r
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func (m *memConversationStore) AbortActiveRunsByOrg(_ context.Context, orgID, reason string) ([]AbortedRunRef, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	var refs []AbortedRunRef
	for id, r := range m.runs {
		if (orgID == "" || r.OrgID == orgID) && !isTerminalRunStatus(r.Status) {
			r.Status = RunStatusAborted
			r.FinishedAt = &now
			if r.Error == "" {
				r.Error = reason
			}
			m.runs[id] = r
			refs = append(refs, AbortedRunRef{RunID: id, ConversationID: r.ConversationID})
		}
	}
	return refs, nil
}

func TestService_DesktopLocalCreateRunSkipsAdmissionAndRunner(t *testing.T) {
	ctx := context.Background()
	store := newMemConversationStore()
	hub := NewHub(DefaultReplayBufferBytes)
	admission := memory.NewAdmission(memory.Config{
		HostMemoryMB:  1024,
		TotalBudgetMB: 384,
	})
	// Exhaust the entire 384 MiB memory admission budget so server-side runs would block/fail.
	held, err := admission.Acquire(ctx, memory.KindPi, 384)
	if err != nil {
		t.Fatalf("pre-acquire admission: %v", err)
	}
	defer held.Release()

	runnerCalled := false
	svc := NewService(store, hub, admission, RunnerFunc(func(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
		runnerCalled = true
		return RunResult{}, nil
	}), WithRunMemoryWeightMB(384))

	conv, err := svc.CreateConversation(ctx, CreateConversationInput{
		OrgID:   uuid.NewString(),
		SpaceID: uuid.NewString(),
		OwnerID: uuid.NewString(),
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	_, evCh, cancelSub := hub.Subscribe(conv.ID, 0)
	defer cancelSub()

	shortCtx, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancel()

	res, err := svc.SendUserMessage(shortCtx, Actor{
		UserID:            conv.OwnerID,
		OrgID:             conv.OrgID,
		Engine:            "acp:codex",
		ModelAlias:        "gpt-5.4",
		ExecutionLocality: contracts.LocalityDesktopLocal,
		BillingMode:       contracts.BillingModeBYOS,
		WorkDir:           "/Users/alice/projects/fdbase",
		ComputeNodeSlug:   "desk-mbp-01",
		SpaceModelPolicy:  contracts.SpaceModelPolicyAny,
	}, conv.ID, "Refactor router", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage desktop_local failed: %v", err)
	}
	if runnerCalled {
		t.Fatal("expected server runner NOT to be invoked for desktop_local")
	}
	if res.Run == nil {
		t.Fatal("expected persisted AgentRun for desktop_local")
	}
	if res.Run.ExecutionLocality != contracts.LocalityDesktopLocal {
		t.Fatalf("execution_locality = %q, want %q", res.Run.ExecutionLocality, contracts.LocalityDesktopLocal)
	}
	if res.Run.BillingMode != contracts.BillingModeBYOS {
		t.Fatalf("billing_mode = %q, want %q", res.Run.BillingMode, contracts.BillingModeBYOS)
	}
	if res.Run.SessionDir != "/Users/alice/projects/fdbase" {
		t.Fatalf("session_dir = %q, want /Users/alice/projects/fdbase", res.Run.SessionDir)
	}
	if gotEpoch := extractLeaseEpoch(res.Run.RunnerMeta); gotEpoch != 1 {
		t.Fatalf("runner_meta.lease_epoch = %d, want 1 (raw=%s)", gotEpoch, string(res.Run.RunnerMeta))
	}
	var meta map[string]any
	if err := json.Unmarshal(res.Run.RunnerMeta, &meta); err != nil {
		t.Fatalf("unmarshal runner_meta: %v", err)
	}
	if meta["work_dir"] != "/Users/alice/projects/fdbase" {
		t.Fatalf("runner_meta.work_dir = %v, want /Users/alice/projects/fdbase", meta["work_dir"])
	}

	// Verify SSE events emitted: message.created + run.started
	seenTypes := map[string]bool{}
	for i := 0; i < 2; i++ {
		select {
		case ev := <-evCh:
			seenTypes[ev.Type] = true
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for SSE event %d, seen=%v", i, seenTypes)
		}
	}
	if !seenTypes[EventMessageCreated] || !seenTypes[EventRunStarted] {
		t.Fatalf("expected message.created and run.started, got %v", seenTypes)
	}
}

func TestService_DesktopLocalLocalOnlyPolicyEnforcement(t *testing.T) {
	ctx := context.Background()
	store := newMemConversationStore()
	svc := NewService(store, nil, nil, nil)

	conv, err := svc.CreateConversation(ctx, CreateConversationInput{
		OrgID:   uuid.NewString(),
		SpaceID: uuid.NewString(),
		OwnerID: uuid.NewString(),
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	// Cloud BYOS subscription in a local_only space must be blocked before persisting anything.
	_, err = svc.SendUserMessage(ctx, Actor{
		UserID:            conv.OwnerID,
		OrgID:             conv.OrgID,
		Engine:            "acp:codex",
		ExecutionLocality: contracts.LocalityDesktopLocal,
		BillingMode:       contracts.BillingModeBYOS,
		SpaceModelPolicy:  contracts.SpaceModelPolicyLocalOnly,
	}, conv.ID, "Confidential doc", RunModeExecute)
	if !errors.Is(err, contracts.ErrLocalOnlyViolation) {
		t.Fatalf("expected contracts.ErrLocalOnlyViolation, got %v", err)
	}
	msgs, _ := store.ListMessages(ctx, conv.ID, 0, 10)
	if len(msgs) != 0 {
		t.Fatalf("expected 0 messages persisted after local_only rejection, got %d", len(msgs))
	}

	// local_free billing mode is allowed in local_only space.
	res, err := svc.SendUserMessage(ctx, Actor{
		UserID:            conv.OwnerID,
		OrgID:             conv.OrgID,
		Engine:            "pi",
		ExecutionLocality: contracts.LocalityDesktopLocal,
		BillingMode:       contracts.BillingModeLocalFree,
		WorkDir:           "/tmp/local-repo",
		SpaceModelPolicy:  contracts.SpaceModelPolicyLocalOnly,
	}, conv.ID, "Local Ollama query", RunModeExecute)
	if err != nil {
		t.Fatalf("expected local_free desktop_local allowed in local_only space, got %v", err)
	}
	if res.Run == nil || res.Run.BillingMode != contracts.BillingModeLocalFree {
		t.Fatalf("unexpected run: %+v", res.Run)
	}
}

func TestService_CompleteExternalRun_CheckpointFinalIdempotentAndLeaseStale(t *testing.T) {
	ctx := context.Background()
	store := newMemConversationStore()
	hub := NewHub(DefaultReplayBufferBytes)
	svc := NewService(store, hub, nil, nil)

	conv, err := svc.CreateConversation(ctx, CreateConversationInput{
		OrgID:   uuid.NewString(),
		SpaceID: uuid.NewString(),
		OwnerID: uuid.NewString(),
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	sendRes, err := svc.SendUserMessage(ctx, Actor{
		UserID:            conv.OwnerID,
		OrgID:             conv.OrgID,
		Engine:            "acp:agy",
		ExecutionLocality: contracts.LocalityDesktopLocal,
		BillingMode:       contracts.BillingModeBYOS,
		WorkDir:           "/tmp/work",
	}, conv.ID, "Summarize changes", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage: %v", err)
	}
	runID := sendRes.Run.ID

	// 1. Stale lease_epoch must fail with ErrLeaseStale.
	if _, err := svc.CompleteExternalRun(ctx, CompleteExternalRunInput{
		ConversationID: conv.ID,
		RunID:          runID,
		LeaseEpoch:     2,
		Phase:          SyncPhaseCheckpoint,
		Status:         RunStatusRunning,
	}); !errors.Is(err, ErrLeaseStale) {
		t.Fatalf("expected ErrLeaseStale for lease_epoch=2, got %v", err)
	}

	// 2. Valid checkpoint updates external_session_id and merges runner_meta while preserving lease_epoch.
	cpRes, err := svc.CompleteExternalRun(ctx, CompleteExternalRunInput{
		ConversationID:    conv.ID,
		RunID:             runID,
		LeaseEpoch:        1,
		Phase:             SyncPhaseCheckpoint,
		Status:            RunStatusRunning,
		ExternalSessionID: "ext-sess-42",
		RunnerMeta:        json.RawMessage(`{"turn":1,"lease_epoch":999}`),
	})
	if err != nil {
		t.Fatalf("checkpoint sync failed: %v", err)
	}
	if cpRes.Run.ExternalSessionID != "ext-sess-42" {
		t.Fatalf("external_session_id = %q, want ext-sess-42", cpRes.Run.ExternalSessionID)
	}
	if gotEpoch := extractLeaseEpoch(cpRes.Run.RunnerMeta); gotEpoch != 1 {
		t.Fatalf("checkpoint must not allow overriding lease_epoch; got %d", gotEpoch)
	}
	if cpRes.Message != nil {
		t.Fatalf("checkpoint must not append a message, got %+v", cpRes.Message)
	}

	// Subscribe to SSE before final sync.
	_, evCh, cancelSub := hub.Subscribe(conv.ID, hub.LastSeq(conv.ID))
	defer cancelSub()

	// 3. Final sync appends assistant message and broadcasts message.created + run.completed.
	finalRes, err := svc.CompleteExternalRun(ctx, CompleteExternalRunInput{
		ConversationID:    conv.ID,
		RunID:             runID,
		LeaseEpoch:        1,
		Phase:             SyncPhaseFinal,
		Status:            RunStatusCompleted,
		ContentMD:         "All 4 backend changes verified.",
		ExternalMessageID: "desk-msg-001",
		ExternalSessionID: "ext-sess-42",
		TokenUsage:        json.RawMessage(`{"prompt_tokens":500,"completion_tokens":120}`),
	})
	if err != nil {
		t.Fatalf("final sync failed: %v", err)
	}
	if finalRes.Deduplicated || finalRes.Message == nil {
		t.Fatalf("expected fresh final message, got %+v", finalRes)
	}
	if finalRes.Run.Status != RunStatusCompleted || finalRes.Run.FinishedAt == nil {
		t.Fatalf("expected completed run with finished_at, got %+v", finalRes.Run)
	}

	gotEvents := map[string]bool{}
	for i := 0; i < 2; i++ {
		select {
		case ev := <-evCh:
			gotEvents[ev.Type] = true
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for final SSE event %d, got=%v", i, gotEvents)
		}
	}
	if !gotEvents[EventMessageCreated] || !gotEvents[EventRunCompleted] {
		t.Fatalf("expected message.created and run.completed, got %v", gotEvents)
	}

	// 4. Duplicate final sync with same external_message_id is idempotent and emits no duplicate SSE events.
	dupRes, err := svc.CompleteExternalRun(ctx, CompleteExternalRunInput{
		ConversationID:    conv.ID,
		RunID:             runID,
		LeaseEpoch:        1,
		Phase:             SyncPhaseFinal,
		Status:            RunStatusCompleted,
		ContentMD:         "All 4 backend changes verified.",
		ExternalMessageID: "desk-msg-001",
	})
	if err != nil {
		t.Fatalf("idempotent final sync failed: %v", err)
	}
	if !dupRes.Deduplicated || dupRes.Message == nil || dupRes.Message.ID != finalRes.Message.ID {
		t.Fatalf("expected deduplicated match on ID=%d, got %+v", finalRes.Message.ID, dupRes)
	}
	msgs, _ := store.ListMessages(ctx, conv.ID, 0, 10)
	if len(msgs) != 2 {
		t.Fatalf("expected exactly 2 messages (user + 1 assistant), got %d", len(msgs))
	}
	select {
	case unexpected := <-evCh:
		t.Fatalf("expected no duplicate SSE event on idempotent retry, got %+v", unexpected)
	case <-time.After(50 * time.Millisecond):
	}

	// 5. Checkpoint after completion must fail with ErrLeaseStale.
	if _, err := svc.CompleteExternalRun(ctx, CompleteExternalRunInput{
		ConversationID: conv.ID,
		RunID:          runID,
		LeaseEpoch:     1,
		Phase:          SyncPhaseCheckpoint,
	}); !errors.Is(err, ErrLeaseStale) {
		t.Fatalf("expected ErrLeaseStale for checkpoint on completed run, got %v", err)
	}

	// 6. Server-aborted run rejects subsequent orphan final(completed) with ErrLeaseStale.
	sendRes2, err := svc.SendUserMessage(ctx, Actor{
		UserID:            conv.OwnerID,
		OrgID:             conv.OrgID,
		Engine:            "pi",
		ExecutionLocality: contracts.LocalityDesktopLocal,
	}, conv.ID, "Abort me", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage 2: %v", err)
	}
	if err := svc.AbortConversation(ctx, conv.ID); err != nil {
		t.Fatalf("AbortConversation: %v", err)
	}
	if _, err := svc.CompleteExternalRun(ctx, CompleteExternalRunInput{
		ConversationID:    conv.ID,
		RunID:             sendRes2.Run.ID,
		LeaseEpoch:        1,
		Phase:             SyncPhaseFinal,
		Status:            RunStatusCompleted,
		ContentMD:         "late orphan result",
		ExternalMessageID: "orphan-msg-1",
	}); !errors.Is(err, ErrLeaseStale) {
		t.Fatalf("expected ErrLeaseStale for orphan final on aborted run, got %v", err)
	}
}

func TestRunnerRegistry_RemoteNodeLocalOnlyAndWorkDirPassthrough(t *testing.T) {
	ctx := context.Background()
	bridge := &fakeNodeBridge{
		nodes: []contracts.OnlineComputeNode{
			{
				Slug: "desk-studio-1",
				Name: "Studio M4",
				InstalledAgents: []contracts.RemoteInstalledAgent{
					{ID: "opencode", DisplayName: "OpenCode", Available: true, AuthReady: true},
					{ID: "codex", DisplayName: "Codex", Available: true, AuthReady: true},
				},
				LocalModels: []contracts.RemoteLocalModel{
					{Engine: "ollama", Status: "online", Models: []string{"qwen3:32b"}},
				},
			},
		},
	}

	reg := agent.NewRunnerRegistry(agent.WithNodeBridge(bridge))

	// BYOK agent on a node with local models MUST be allowed by Resolve in local_only space
	// (aligned with ListRuntimes, fixing the previous hardcoded SupportsLocalOnly=false mismatch).
	resolved, err := reg.Resolve(ctx, RunRequest{
		SpaceModelPolicy: contracts.SpaceModelPolicyLocalOnly,
		ComputeNodeSlug:  "desk-studio-1",
		Run:              AgentRun{ID: "run-local-ok", Engine: "acp:opencode"},
	})
	if err != nil {
		t.Fatalf("expected remote opencode with local models allowed in local_only space, got %v", err)
	}
	if !resolved.Capabilities().SupportsLocalOnly {
		t.Fatalf("expected resolved runner SupportsLocalOnly=true, got %+v", resolved.Capabilities())
	}

	// Cloud BYOS agent (codex) must still be blocked in local_only space.
	if _, err := reg.Resolve(ctx, RunRequest{
		SpaceModelPolicy: contracts.SpaceModelPolicyLocalOnly,
		ComputeNodeSlug:  "desk-studio-1",
		Run:              AgentRun{ID: "run-cloud-blocked", Engine: "acp:codex"},
	}); !errors.Is(err, contracts.ErrLocalOnlyViolation) {
		t.Fatalf("expected remote codex blocked in local_only space, got %v", err)
	}

	// Verify Service.SendUserMessage passes WorkDir through RunRequest to RemoteNodeRunner.
	store := newMemConversationStore()
	svc := NewService(store, nil, nil, reg)
	conv, err := svc.CreateConversation(ctx, CreateConversationInput{
		OrgID:   uuid.NewString(),
		SpaceID: uuid.NewString(),
		OwnerID: uuid.NewString(),
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	_, err = svc.SendUserMessage(ctx, Actor{
		UserID:           conv.OwnerID,
		OrgID:            conv.OrgID,
		Engine:           "acp:opencode",
		ComputeNodeSlug:  "desk-studio-1",
		WorkDir:          "/Users/alice/work/fdbase",
		SpaceModelPolicy: contracts.SpaceModelPolicyLocalOnly,
	}, conv.ID, "Run tests", RunModeExecute)
	if err != nil {
		t.Fatalf("SendUserMessage remote: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		bridge.mu.Lock()
		n := len(bridge.dispatched)
		bridge.mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	bridge.mu.Lock()
	defer bridge.mu.Unlock()
	if len(bridge.dispatched) != 1 {
		t.Fatalf("expected 1 dispatched remote run, got %d", len(bridge.dispatched))
	}
	if bridge.dispatched[0].WorkDir != "/Users/alice/work/fdbase" {
		t.Fatalf("dispatched WorkDir = %q, want /Users/alice/work/fdbase", bridge.dispatched[0].WorkDir)
	}
}

func TestDefaultLocalCLIAgentSpecs_CodexAndQwenArgs(t *testing.T) {
	var codexSpec, qwenSpec *agent.LocalCLIAgentSpec
	for i := range agent.DefaultLocalCLIAgentSpecs {
		switch agent.DefaultLocalCLIAgentSpecs[i].ID {
		case "codex":
			codexSpec = &agent.DefaultLocalCLIAgentSpecs[i]
		case "qwen":
			qwenSpec = &agent.DefaultLocalCLIAgentSpecs[i]
		}
	}
	if codexSpec == nil {
		t.Fatal("missing codex spec")
	}
	if strings.Join(codexSpec.ACPArgs, " ") != "app-server --listen stdio://" || codexSpec.Protocol != "codex-app-server" {
		t.Fatalf("unexpected codex spec: args=%v protocol=%q", codexSpec.ACPArgs, codexSpec.Protocol)
	}
	if qwenSpec == nil {
		t.Fatal("missing qwen spec")
	}
	if strings.Join(qwenSpec.ACPArgs, " ") != "--acp" {
		t.Fatalf("unexpected qwen args: %v, want [--acp]", qwenSpec.ACPArgs)
	}
}

type fakeNodeBridge struct {
	mu          sync.Mutex
	nodes       []contracts.OnlineComputeNode
	dispatched  []contracts.RemoteDispatchRequest
	cancelledID string
}

func (f *fakeNodeBridge) DispatchRun(_ context.Context, req contracts.RemoteDispatchRequest, emit func(RunEvent), _ contracts.HITLApprovalFunc) (RunResult, error) {
	f.mu.Lock()
	f.dispatched = append(f.dispatched, req)
	f.mu.Unlock()
	if emit != nil {
		emit(RunEvent{Type: RunEventTextDelta, Delta: "remote-ok"})
	}
	return RunResult{ContentMD: "remote-ok"}, nil
}

func (f *fakeNodeBridge) CancelRun(_ context.Context, _, runID, _ string) error {
	f.mu.Lock()
	f.cancelledID = runID
	f.mu.Unlock()
	return nil
}

func (f *fakeNodeBridge) IsNodeOnline(slug string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, n := range f.nodes {
		if n.Slug == slug {
			return true
		}
	}
	return false
}

func (f *fakeNodeBridge) ListOnlineNodes() []contracts.OnlineComputeNode {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]contracts.OnlineComputeNode(nil), f.nodes...)
}
