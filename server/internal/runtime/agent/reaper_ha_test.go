package agent

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

type fakeLifecycleRunStore struct {
	mu   sync.Mutex
	runs map[string]AgentRun
}

func newFakeLifecycleRunStore() *fakeLifecycleRunStore {
	return &fakeLifecycleRunStore{runs: make(map[string]AgentRun)}
}

func (f *fakeLifecycleRunStore) CreateRun(_ context.Context, in CreateRunInput) (AgentRun, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	meta := in.RunnerMeta
	if len(meta) == 0 {
		meta = json.RawMessage(`{}`)
	}
	r := AgentRun{
		ID:                id,
		OrgID:             in.OrgID,
		SpaceID:           in.SpaceID,
		ConversationID:    in.ConversationID,
		OwnerNode:         in.OwnerNode,
		Engine:            in.Engine,
		ModelAlias:        in.ModelAlias,
		Mode:              in.Mode,
		Status:            in.Status,
		ExecutionLocality: in.ExecutionLocality,
		BillingMode:       in.BillingMode,
		RunnerMeta:        meta,
		StartedAt:         time.Now().UTC(),
	}
	f.runs[id] = r
	return r, nil
}

func (f *fakeLifecycleRunStore) GetRun(_ context.Context, runID string) (AgentRun, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.runs[runID]
	if !ok {
		return AgentRun{}, ErrNotFound
	}
	return r, nil
}

func (f *fakeLifecycleRunStore) ListRuns(_ context.Context, _ string) ([]AgentRun, error) {
	return nil, nil
}

func (f *fakeLifecycleRunStore) ListRunsByFilter(_ context.Context, _ ListRunsFilter) ([]AgentRun, error) {
	return nil, nil
}

func (f *fakeLifecycleRunStore) UpdateRunStatus(_ context.Context, runID, status, errMsg string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.runs[runID]
	if !ok {
		return ErrNotFound
	}
	r.Status = status
	if errMsg != "" {
		r.Error = errMsg
	}
	f.runs[runID] = r
	return nil
}

func (f *fakeLifecycleRunStore) UpdateRunSync(_ context.Context, in UpdateRunSyncInput) (AgentRun, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.runs[in.RunID]
	if !ok {
		return AgentRun{}, ErrNotFound
	}
	if in.OnlyIfActive && IsTerminalRunStatus(r.Status) {
		return AgentRun{}, ErrConflict
	}
	if in.Status != "" {
		r.Status = in.Status
	}
	if in.Error != "" {
		r.Error = in.Error
	}
	if len(in.RunnerMeta) > 0 {
		r.RunnerMeta = in.RunnerMeta
	}
	f.runs[in.RunID] = r
	return r, nil
}

func (f *fakeLifecycleRunStore) UpdateRunContextManifest(_ context.Context, _ string, _ json.RawMessage) error {
	return nil
}

func (f *fakeLifecycleRunStore) AbortRun(_ context.Context, runID, reason string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.runs[runID]
	if !ok || IsTerminalRunStatus(r.Status) {
		return false, nil
	}
	r.Status = RunStatusAborted
	r.Error = reason
	f.runs[runID] = r
	return true, nil
}

func (f *fakeLifecycleRunStore) AbortActiveRunsByConversation(_ context.Context, convID, reason string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []string
	for id, r := range f.runs {
		if r.ConversationID == convID && !IsTerminalRunStatus(r.Status) {
			r.Status = RunStatusAborted
			r.Error = reason
			f.runs[id] = r
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func (f *fakeLifecycleRunStore) AbortActiveRunsByOrg(_ context.Context, orgID, reason string) ([]AbortedRunRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []AbortedRunRef
	for id, r := range f.runs {
		if (orgID == "" || r.OrgID == orgID) && !IsTerminalRunStatus(r.Status) {
			r.Status = RunStatusAborted
			r.Error = reason
			f.runs[id] = r
			out = append(out, AbortedRunRef{RunID: id, ConversationID: r.ConversationID})
		}
	}
	return out, nil
}

func (f *fakeLifecycleRunStore) AbortServerRunsByOwnerNode(_ context.Context, ownerNode, reason string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []string
	for id, r := range f.runs {
		if r.OwnerNode == ownerNode &&
			(r.ExecutionLocality == LocalityServerProcess || r.ExecutionLocality == LocalityServerContainer) &&
			(r.Status == RunStatusQueued || r.Status == RunStatusRunning) {
			r.Status = RunStatusAborted
			r.Error = reason
			f.runs[id] = r
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func (f *fakeLifecycleRunStore) HeartbeatRun(_ context.Context, runID string, now time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.runs[runID]
	if !ok {
		return nil
	}
	var m map[string]any
	_ = json.Unmarshal(r.RunnerMeta, &m)
	if m == nil {
		m = make(map[string]any)
	}
	m["last_heartbeat_at"] = now.UTC().Format(time.RFC3339Nano)
	r.RunnerMeta = FormatJSON(m)
	f.runs[runID] = r
	return nil
}

func (f *fakeLifecycleRunStore) ReapStaleRuns(_ context.Context, serverStaleBefore, externalStaleBefore time.Time, reason string) ([]AgentRun, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []AgentRun
	for id, r := range f.runs {
		if r.Status != RunStatusQueued && r.Status != RunStatusRunning {
			continue
		}
		lastTS := r.StartedAt
		if hb := extractMetaString(r.RunnerMeta, "last_heartbeat_at"); hb != "" {
			if parsed, err := time.Parse(time.RFC3339Nano, hb); err == nil {
				lastTS = parsed
			}
		}
		cutoff := serverStaleBefore
		if r.ExecutionLocality == LocalityDesktopLocal || r.ExecutionLocality == LocalityRemoteNode {
			cutoff = externalStaleBefore
		}
		if lastTS.Before(cutoff) {
			r.Status = RunStatusFailed
			r.Error = reason
			f.runs[id] = r
			out = append(out, r)
		}
	}
	return out, nil
}

func (f *fakeLifecycleRunStore) DetachRunsByConversation(ctx context.Context, convID, reason string) ([]string, error) {
	ids, _ := f.AbortActiveRunsByConversation(ctx, convID, reason)
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, r := range f.runs {
		if r.ConversationID == convID {
			r.ConversationID = ""
			f.runs[id] = r
		}
	}
	return ids, nil
}

func (f *fakeLifecycleRunStore) AbortRunsBySpace(_ context.Context, spaceID, reason string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []string
	for id, r := range f.runs {
		if r.SpaceID == spaceID && !IsTerminalRunStatus(r.Status) {
			r.Status = RunStatusAborted
			r.Error = reason
			f.runs[id] = r
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func TestServiceCloseScopesToLocalOwnerNodeAndPreservesPeerDesktopAndWaitingRuns(t *testing.T) {
	ctx := context.Background()
	store := newFakeLifecycleRunStore()
	bus := drivers.NewMemoryEventBus()
	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	convID := uuid.NewString()

	localRun, _ := store.CreateRun(ctx, CreateRunInput{
		OrgID: orgID, SpaceID: spaceID, ConversationID: convID,
		OwnerNode: "node-a", Status: RunStatusRunning, ExecutionLocality: LocalityServerProcess,
	})
	peerRun, _ := store.CreateRun(ctx, CreateRunInput{
		OrgID: orgID, SpaceID: spaceID,
		OwnerNode: "node-b", Status: RunStatusRunning, ExecutionLocality: LocalityServerProcess,
	})
	desktopRun, _ := store.CreateRun(ctx, CreateRunInput{
		OrgID: orgID, SpaceID: spaceID,
		OwnerNode: "node-a", Status: RunStatusRunning, ExecutionLocality: LocalityDesktopLocal,
	})
	waitingRun, _ := store.CreateRun(ctx, CreateRunInput{
		OrgID: orgID, SpaceID: spaceID,
		OwnerNode: "node-a", Status: RunStatusWaitingApproval, ExecutionLocality: LocalityServerProcess,
	})

	svcA := NewService(store, memory.NewAdmission(memory.Config{}), nil,
		WithOwnerNode("node-a"),
		WithEventBus(bus),
		WithStaleRunTimeout(10*time.Minute),
	)

	// Conversation deletion event detaches conversation_id cleanly without cross-schema FK violation.
	if pubErr := bus.Publish(ctx, drivers.Event{
		Type:   "conv.deleted",
		Source: "fdbase/core/conversations",
		OrgID:  orgID,
		Data:   []byte(`{"conversation_id":"` + convID + `"}`),
	}); pubErr != nil {
		t.Fatalf("bus.Publish conv.deleted: %v", pubErr)
	}
	if r, _ := store.GetRun(ctx, localRun.ID); strings.TrimSpace(r.ConversationID) != "" {
		t.Fatalf("expected conversation_id detached after conv.deleted event, got %q", r.ConversationID)
	}

	// Re-create a fresh local running server run on node-a and close svcA.
	localRun2, _ := store.CreateRun(ctx, CreateRunInput{
		OrgID: orgID, SpaceID: spaceID,
		OwnerNode: "node-a", Status: RunStatusRunning, ExecutionLocality: LocalityServerProcess,
	})
	if err := svcA.Close(ctx); err != nil {
		t.Fatalf("svcA.Close: %v", err)
	}

	if r, _ := store.GetRun(ctx, localRun2.ID); r.Status != RunStatusAborted {
		t.Fatalf("expected local node-a server run aborted on shutdown, got %q", r.Status)
	}
	if r, _ := store.GetRun(ctx, peerRun.ID); r.Status != RunStatusRunning {
		t.Fatalf("HA FAILURE: node-a shutdown killed sibling node-b run! status=%q", r.Status)
	}
	if r, _ := store.GetRun(ctx, desktopRun.ID); r.Status != RunStatusRunning {
		t.Fatalf("node-a shutdown killed desktop_local run! status=%q", r.Status)
	}
	if r, _ := store.GetRun(ctx, waitingRun.ID); r.Status != RunStatusWaitingApproval {
		t.Fatalf("node-a shutdown killed waiting_approval run! status=%q", r.Status)
	}

	// Stale reaper reclaims dead-node run once stale threshold elapses.
	store.mu.Lock()
	pr := store.runs[peerRun.ID]
	pr.StartedAt = time.Now().UTC().Add(-20 * time.Minute)
	store.runs[peerRun.ID] = pr
	store.mu.Unlock()

	svcB := NewService(store, memory.NewAdmission(memory.Config{}), nil,
		WithOwnerNode("node-c"),
		WithStaleRunTimeout(1*time.Minute),
	)
	defer svcB.Close(ctx)
	reaped, err := svcB.ReapStaleRuns(ctx)
	if err != nil || len(reaped) != 1 || reaped[0].ID != peerRun.ID {
		t.Fatalf("expected stale dead-node run %s reaped, got reaped=%+v err=%v", peerRun.ID, reaped, err)
	}
}
