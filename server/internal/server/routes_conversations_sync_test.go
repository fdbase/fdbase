package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/spaces"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

type routeMemConvStore struct {
	mu           sync.Mutex
	convs        map[string]conversations.Conversation
	participants map[string][]conversations.Participant
	messages     map[string][]conversations.Message
	runs         map[string]conversations.AgentRun
	nextMsgID    int64
}

func newRouteMemConvStore() *routeMemConvStore {
	return &routeMemConvStore{
		convs:        make(map[string]conversations.Conversation),
		participants: make(map[string][]conversations.Participant),
		messages:     make(map[string][]conversations.Message),
		runs:         make(map[string]conversations.AgentRun),
	}
}

func (m *routeMemConvStore) CreateConversation(_ context.Context, in conversations.CreateConversationInput) (conversations.Conversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	id := uuid.NewString()
	conv := conversations.Conversation{
		ID:        id,
		OrgID:     defaultOrgID,
		SpaceID:   in.SpaceID,
		SpaceSlug: in.SpaceSlug,
		Origin:    conversations.OriginNative,
		Title:     in.Title,
		Kind:      conversations.KindDM,
		Mode:      conversations.ModeDirect,
		Status:    conversations.StatusActive,
		OwnerID:   in.OwnerID,
		Policy:    json.RawMessage(conversations.DefaultConversationPolicyJSON),
		CreatedAt: now,
		UpdatedAt: now,
	}
	if conv.SpaceID == "" {
		conv.SpaceID = uuid.NewString()
	}
	m.convs[id] = conv
	m.participants[id] = []conversations.Participant{
		{
			ID:             uuid.NewString(),
			ConversationID: id,
			SubjectType:    conversations.SubjectAgent,
			SubjectID:      conversations.DefaultInternalAgentID,
			Role:           conversations.ParticipantRoleMember,
			Status:         conversations.ParticipantStatusActive,
		},
	}
	return conv, nil
}

func (m *routeMemConvStore) ListConversations(_ context.Context, _ conversations.ListConversationsFilter) ([]conversations.Conversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]conversations.Conversation, 0, len(m.convs))
	for _, c := range m.convs {
		out = append(out, c)
	}
	return out, nil
}

func (m *routeMemConvStore) GetConversation(_ context.Context, id string) (conversations.Conversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.convs[id]
	if !ok {
		return conversations.Conversation{}, conversations.ErrNotFound
	}
	return c, nil
}

func (m *routeMemConvStore) UpdateConversationTitle(_ context.Context, id, title string) (conversations.Conversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.convs[id]
	if !ok {
		return conversations.Conversation{}, conversations.ErrNotFound
	}
	c.Title = title
	m.convs[id] = c
	return c, nil
}

func (m *routeMemConvStore) UpdateConversationSummary(_ context.Context, id, summaryText string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.convs[id]
	if !ok {
		return conversations.ErrNotFound
	}
	c.SummaryText = summaryText
	m.convs[id] = c
	return nil
}

func (m *routeMemConvStore) DeleteConversation(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.convs, id)
	return nil
}

func (m *routeMemConvStore) ListParticipants(_ context.Context, convID string) ([]conversations.Participant, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]conversations.Participant(nil), m.participants[convID]...), nil
}

func (m *routeMemConvStore) AppendMessage(_ context.Context, in conversations.AppendMessageInput) (conversations.Message, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.convs[in.ConversationID]
	if !ok {
		return conversations.Message{}, conversations.ErrNotFound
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
	msg := conversations.Message{
		ID:                m.nextMsgID,
		ConversationID:    in.ConversationID,
		Seq:               c.LastSeq,
		ExternalMessageID: strings.TrimSpace(in.ExternalMessageID),
		Direction:         conversations.DirectionInternal,
		SentAt:            now,
		SenderType:        in.SenderType,
		MessageKind:       conversations.MessageKindText,
		ContentMD:         in.ContentMD,
		RunID:             in.RunID,
		Status:            in.Status,
		TokenUsage:        in.TokenUsage,
		Error:             in.Error,
		CreatedAt:         now,
	}
	m.messages[in.ConversationID] = append(m.messages[in.ConversationID], msg)
	return msg, nil
}

func (m *routeMemConvStore) ListMessages(_ context.Context, convID string, afterSeq int64, _ int) ([]conversations.Message, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]conversations.Message, 0)
	for _, msg := range m.messages[convID] {
		if msg.Seq > afterSeq {
			out = append(out, msg)
		}
	}
	return out, nil
}

func (m *routeMemConvStore) SearchMessages(_ context.Context, _, _ string, _ int) ([]conversations.Message, error) {
	return []conversations.Message{}, nil
}

func (m *routeMemConvStore) CreateRun(_ context.Context, in conversations.CreateRunInput) (conversations.AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	run := conversations.AgentRun{
		ID:                uuid.NewString(),
		OrgID:             in.OrgID,
		SpaceID:           in.SpaceID,
		ConversationID:    in.ConversationID,
		ParticipantID:     in.ParticipantID,
		TriggeredByUserID: in.TriggeredByUserID,
		OwnerNode:         in.OwnerNode,
		ComputeNodeID:     in.ComputeNodeID,
		Engine:            in.Engine,
		ModelAlias:        in.ModelAlias,
		Mode:              in.Mode,
		Status:            in.Status,
		SessionDir:        in.SessionDir,
		ExecutionLocality: in.ExecutionLocality,
		BillingMode:       in.BillingMode,
		ExternalSessionID: in.ExternalSessionID,
		RunnerMeta:        in.RunnerMeta,
		StartedAt:         time.Now().UTC(),
	}
	m.runs[run.ID] = run
	return run, nil
}

func (m *routeMemConvStore) GetRun(_ context.Context, runID string) (conversations.AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return conversations.AgentRun{}, conversations.ErrNotFound
	}
	return r, nil
}

func (m *routeMemConvStore) UpdateRunStatus(_ context.Context, runID, status, errMsg string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return conversations.ErrNotFound
	}
	r.Status = status
	if errMsg != "" {
		r.Error = errMsg
	}
	m.runs[runID] = r
	return nil
}

func (m *routeMemConvStore) UpdateRunSync(_ context.Context, in conversations.UpdateRunSyncInput) (conversations.AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[in.RunID]
	if !ok {
		return conversations.AgentRun{}, conversations.ErrNotFound
	}
	if in.Status != "" {
		r.Status = in.Status
	}
	if in.Error != "" {
		r.Error = in.Error
	}
	if r.Status == conversations.RunStatusCompleted || r.Status == conversations.RunStatusFailed || r.Status == conversations.RunStatusAborted {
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
		_ = json.Unmarshal(in.RunnerMeta, &patch)
		for k, v := range patch {
			existing[k] = v
		}
		r.RunnerMeta = conversations.FormatJSON(existing)
	}
	m.runs[r.ID] = r
	return r, nil
}

func (m *routeMemConvStore) ListRuns(_ context.Context, convID string) ([]conversations.AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]conversations.AgentRun, 0)
	for _, r := range m.runs {
		if r.ConversationID == convID {
			out = append(out, r)
		}
	}
	return out, nil
}

func (m *routeMemConvStore) AbortActiveRunsByConversation(_ context.Context, convID, reason string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var ids []string
	for id, r := range m.runs {
		if r.ConversationID == convID && r.Status != conversations.RunStatusCompleted {
			r.Status = conversations.RunStatusAborted
			r.Error = reason
			m.runs[id] = r
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func (m *routeMemConvStore) AbortActiveRunsByOrg(_ context.Context, _, reason string) ([]conversations.AbortedRunRef, error) {
	return nil, nil
}

func TestConversationSyncRoute_ElectronLocalIdempotentAndLeaseStale409(t *testing.T) {
	dir := t.TempDir()
	localStore, err := storage.NewLocalStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	memStore := newRouteMemConvStore()
	convSvc := conversations.NewService(memStore, nil, nil, nil)

	conv, err := convSvc.CreateConversation(context.Background(), conversations.CreateConversationInput{
		OrgID:     defaultOrgID,
		SpaceID:   uuid.NewString(),
		SpaceSlug: "org-all",
		Title:     "Desktop Sync Test",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	router, _ := NewRouter(Dependencies{
		Config:        config.Config{Port: "18080", DataDir: dir},
		Store:         localStore,
		VFS:           spaces.NewVFS(dir),
		Conversations: convSvc,
	})

	// 1. POST /api/v1/conversations/{id}/messages with electron_local + work_dir + billing_mode
	sendPayload := map[string]any{
		"content":            "Run local harness",
		"engine":             "acp:codex",
		"model_alias":        "gpt-5.4",
		"execution_locality": "electron_local",
		"billing_mode":       "byos_subscription",
		"work_dir":           "/Users/dev/project",
		"compute_node_slug":  "desk-mac-01",
	}
	bodyBytes, _ := json.Marshal(sendPayload)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/conversations/"+conv.ID+"/messages", bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("POST /messages status = %d, want 202, body=%s", rec.Code, rec.Body.String())
	}

	var sendResp conversations.SendUserMessageResult
	if err := json.Unmarshal(rec.Body.Bytes(), &sendResp); err != nil {
		t.Fatalf("unmarshal send response: %v", err)
	}
	if sendResp.Run == nil || sendResp.Run.ExecutionLocality != conversations.LocalityElectronLocal {
		t.Fatalf("expected electron_local run, got %+v", sendResp.Run)
	}
	runID := sendResp.Run.ID

	// 2. Stale lease_epoch returns HTTP 409 with code=ERR_LEASE_STALE
	staleBytes, _ := json.Marshal(map[string]any{
		"lease_epoch": 9,
		"phase":       "checkpoint",
		"status":      "running",
	})
	reqStale := httptest.NewRequest(http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/"+runID+"/sync", bytes.NewReader(staleBytes))
	reqStale.Header.Set("Content-Type", "application/json")
	recStale := httptest.NewRecorder()
	router.ServeHTTP(recStale, reqStale)
	if recStale.Code != http.StatusConflict {
		t.Fatalf("stale sync status = %d, want 409, body=%s", recStale.Code, recStale.Body.String())
	}
	var errEnv struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(recStale.Body.Bytes(), &errEnv); err != nil || errEnv.Code != "ERR_LEASE_STALE" {
		t.Fatalf("expected code=ERR_LEASE_STALE, got body=%s", recStale.Body.String())
	}

	// 3. Final sync succeeds and persists message
	finalPayload := map[string]any{
		"lease_epoch":         1,
		"phase":               "final",
		"status":              "completed",
		"content_md":          "Done locally with Codex.",
		"external_message_id": "desk-final-1",
		"external_session_id": "codex-thread-9",
		"billing_mode":        "byos_subscription",
		"token_usage": map[string]any{
			"prompt_tokens":     1200,
			"completion_tokens": 340,
			"model":             "gpt-5.4",
		},
	}
	finalBytes, _ := json.Marshal(finalPayload)
	reqFinal := httptest.NewRequest(http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/"+runID+"/sync", bytes.NewReader(finalBytes))
	reqFinal.Header.Set("Content-Type", "application/json")
	recFinal := httptest.NewRecorder()
	router.ServeHTTP(recFinal, reqFinal)
	if recFinal.Code != http.StatusOK {
		t.Fatalf("final sync status = %d, want 200, body=%s", recFinal.Code, recFinal.Body.String())
	}
	var finalResp conversations.CompleteExternalRunResult
	if err := json.Unmarshal(recFinal.Body.Bytes(), &finalResp); err != nil {
		t.Fatalf("unmarshal final sync: %v", err)
	}
	if finalResp.Deduplicated || finalResp.Message == nil || finalResp.Message.ContentMD != "Done locally with Codex." {
		t.Fatalf("unexpected final sync response: %+v", finalResp)
	}
	if finalResp.Run.ExternalSessionID != "codex-thread-9" || finalResp.Run.Status != conversations.RunStatusCompleted {
		t.Fatalf("unexpected updated run: %+v", finalResp.Run)
	}

	// 4. Duplicate final sync is idempotent
	reqDup := httptest.NewRequest(http.MethodPost, "/api/v1/conversations/"+conv.ID+"/runs/"+runID+"/sync", bytes.NewReader(finalBytes))
	reqDup.Header.Set("Content-Type", "application/json")
	recDup := httptest.NewRecorder()
	router.ServeHTTP(recDup, reqDup)
	if recDup.Code != http.StatusOK {
		t.Fatalf("duplicate sync status = %d, want 200, body=%s", recDup.Code, recDup.Body.String())
	}
	var dupResp conversations.CompleteExternalRunResult
	if err := json.Unmarshal(recDup.Body.Bytes(), &dupResp); err != nil {
		t.Fatalf("unmarshal dup sync: %v", err)
	}
	if !dupResp.Deduplicated || dupResp.Message == nil || dupResp.Message.ID != finalResp.Message.ID {
		t.Fatalf("expected idempotent deduplicated response, got %+v", dupResp)
	}
}

func TestBuildExternalRunUsageRecord_BYOSLocalZeroCostLedger(t *testing.T) {
	conv := conversations.Conversation{
		ID:      uuid.NewString(),
		OrgID:   defaultOrgID,
		SpaceID: uuid.NewString(),
	}
	run := conversations.AgentRun{
		ID:         uuid.NewString(),
		Engine:     "acp:codex",
		ModelAlias: "gpt-5.4",
	}
	usageRaw := json.RawMessage(`{
		"prompt_tokens": 2500,
		"completion_tokens": 800,
		"cached_tokens": 1000,
		"reasoning_tokens": 150,
		"latency_ms": 1420
	}`)
	rec := buildExternalRunUsageRecord(conv, run, uuid.NewString(), usageRaw)
	if rec.Source != "byos_local" {
		t.Fatalf("source = %q, want byos_local", rec.Source)
	}
	if rec.CostMicros == nil || *rec.CostMicros != 0 {
		t.Fatalf("cost_micros = %v, want 0", rec.CostMicros)
	}
	if rec.EstimatedCostCents == nil || *rec.EstimatedCostCents != 0 {
		t.Fatalf("estimated_cost_cents = %v, want 0", rec.EstimatedCostCents)
	}
	if rec.PromptTokens != 2500 || rec.CompletionTokens != 800 || rec.CachedTokens != 1000 || rec.ReasoningTokens != 150 {
		t.Fatalf("unexpected token breakdown: %+v", rec)
	}

	// Verify gateway ledger calculator enforces zero cash cost for source="byos_local" even with non-zero prices.
	rec.InputPricePer1MCents = 500
	rec.OutputPricePer1MCents = 1500
	micros, cents := gateway.CalculateCostMicros(rec, 7.2)
	if micros != 0 || cents != 0 {
		t.Fatalf("CalculateCostMicros(byos_local) = (%d, %d), want (0, 0)", micros, cents)
	}
}
