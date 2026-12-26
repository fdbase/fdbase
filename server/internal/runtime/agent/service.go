package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// DefaultKillSwitchWait bounds how long CancelRun / KillSwitchAll wait for in-flight
	// runners to unwind before forcing DB state to aborted.
	DefaultKillSwitchWait = 2500 * time.Millisecond

	// DefaultWaitTimeout is the default synchronous wait ceiling when StartRunInput.Wait is true.
	DefaultWaitTimeout = 45 * time.Second

	// MaxWaitTimeout caps synchronous HTTP / workflow waits to avoid unbounded request hangs.
	MaxWaitTimeout = 180 * time.Second

	// DefaultHeartbeatInterval refreshes `runner_meta.last_heartbeat_at` while a server run executes.
	DefaultHeartbeatInterval = 15 * time.Second

	// DefaultStaleRunTimeout marks dead-node `queued`/`running` server runs as failed when silent past this window.
	DefaultStaleRunTimeout = 2 * time.Minute

	// DefaultExternalStaleRunTimeout marks abandoned `desktop_local`/`remote_node` runs as failed when silent past this window.
	DefaultExternalStaleRunTimeout = 15 * time.Minute
)

// ServiceOption configures optional behavior on headless agent.Service.
type ServiceOption func(*Service)

// WithOwnerNode sets the owner_node recorded on core `agent_runs` rows.
func WithOwnerNode(node string) ServiceOption {
	return func(s *Service) {
		if n := strings.TrimSpace(node); n != "" {
			s.ownerNode = n
		}
	}
}

// WithRunMemoryWeightMB overrides the memory admission weight (MiB) per server-side run.
func WithRunMemoryWeightMB(weightMB int) ServiceOption {
	return func(s *Service) {
		if weightMB > 0 {
			s.runMemoryWeightMB = weightMB
		}
	}
}

// WithKillSwitchWait overrides the cancel/kill-switch unwind timeout.
func WithKillSwitchWait(d time.Duration) ServiceOption {
	return func(s *Service) {
		if d > 0 && d <= 3*time.Second {
			s.killSwitchWait = d
		}
	}
}

// WithEventBus attaches an optional CloudEvents EventBus for publishing `agent.run.finished`.
func WithEventBus(bus drivers.EventBus) ServiceOption {
	return func(s *Service) {
		s.bus = bus
	}
}

// WithRunnerRegistry attaches the RunnerRegistry used for local_only desktop policy checks.
func WithRunnerRegistry(reg *RunnerRegistry) ServiceOption {
	return func(s *Service) {
		s.registry = reg
	}
}

// WithHeartbeatInterval overrides the per-run heartbeat interval (and stale reaper cadence in tests).
func WithHeartbeatInterval(d time.Duration) ServiceOption {
	return func(s *Service) {
		if d > 0 {
			s.heartbeatInterval = d
		}
	}
}

// WithStaleRunTimeout overrides the silence threshold before dead-node server runs are reaped.
func WithStaleRunTimeout(d time.Duration) ServiceOption {
	return func(s *Service) {
		if d > 0 {
			s.staleRunTimeout = d
		}
	}
}

type activeHeadlessRun struct {
	runID   string
	orgID   string
	spaceID string
	convID  string
	cancel  context.CancelFunc
	done    chan struct{}
	lease   *memory.Lease
	aborted atomic.Bool

	mu     sync.RWMutex
	output string
	status string
}

// Service orchestrates headless Agent Execution Kernel runs directly on `agent_runs`
// without any dependency on `internal/modules/conversations`.
type Service struct {
	store             RunStore
	admission         *memory.Admission
	runner            Runner
	registry          *RunnerRegistry
	bus               drivers.EventBus
	ownerNode         string
	runMemoryWeightMB int
	killSwitchWait    time.Duration
	heartbeatInterval time.Duration
	staleRunTimeout   time.Duration

	mu           sync.Mutex
	activeRuns   map[string]*activeHeadlessRun
	subs         []drivers.Subscription
	reaperCancel context.CancelFunc
	reaperDone   chan struct{}
	closeOnce    sync.Once
}

// NewService constructs a standalone Headless Agent Execution Service.
func NewService(store RunStore, admission *memory.Admission, runner Runner, opts ...ServiceOption) *Service {
	if admission == nil {
		admission = memory.NewAdmission(memory.Config{})
	}
	host, _ := os.Hostname()
	if host == "" {
		host = "local"
	}
	s := &Service{
		store:             store,
		admission:         admission,
		runner:            runner,
		ownerNode:         host,
		killSwitchWait:    DefaultKillSwitchWait,
		heartbeatInterval: DefaultHeartbeatInterval,
		staleRunTimeout:   DefaultStaleRunTimeout,
		activeRuns:        make(map[string]*activeHeadlessRun),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	if s.registry == nil {
		if reg, ok := runner.(*RunnerRegistry); ok {
			s.registry = reg
		}
	}
	s.initLifecycleSubscriptions()
	return s
}

func (s *Service) initLifecycleSubscriptions() {
	if s == nil {
		return
	}
	if s.bus != nil {
		for _, topic := range []string{"conv.deleted", "conversation.deleted", "ext.conversations.deleted"} {
			if sub, err := s.bus.Subscribe(topic, s.handleConversationDeletedEvent); err == nil && sub != nil {
				s.subs = append(s.subs, sub)
			}
		}
		for _, topic := range []string{"space.deleted", "vfs.space.deleted"} {
			if sub, err := s.bus.Subscribe(topic, s.handleSpaceDeletedEvent); err == nil && sub != nil {
				s.subs = append(s.subs, sub)
			}
		}
	}
	if _, ok := s.store.(NodeLifecycleRunStore); ok && s.staleRunTimeout > 0 {
		reaperCtx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		s.reaperCancel = cancel
		s.reaperDone = done
		interval := s.staleRunTimeout / 2
		if interval < 100*time.Millisecond {
			interval = 100 * time.Millisecond
		}
		if interval > 30*time.Second {
			interval = 30 * time.Second
		}
		go func() {
			defer close(done)
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-reaperCtx.Done():
					return
				case <-ticker.C:
					rCtx, rCancel := context.WithTimeout(reaperCtx, 5*time.Second)
					_, _ = s.ReapStaleRuns(rCtx)
					rCancel()
				}
			}
		}()
	}
}

func (s *Service) handleConversationDeletedEvent(ctx context.Context, evt drivers.Event) {
	convID := extractDeletionTargetUUID(evt.Data, "conversation_id", "id")
	if convID == "" {
		if u, err := extsdk.ParseURI(evt.SubjectURI); err == nil {
			if _, parseErr := uuid.Parse(strings.TrimSpace(u.ResourceID)); parseErr == nil {
				convID = strings.TrimSpace(u.ResourceID)
			}
		}
	}
	if convID == "" {
		return
	}
	s.cancelLocalRunsWhere(func(r *activeHeadlessRun) bool { return r.convID == convID })
	cCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if ls, ok := s.store.(NodeLifecycleRunStore); ok {
		_, _ = ls.DetachRunsByConversation(cCtx, convID, "conversation_deleted")
	} else if s.store != nil {
		_, _ = s.store.AbortActiveRunsByConversation(cCtx, convID, "conversation_deleted")
	}
}

func (s *Service) handleSpaceDeletedEvent(ctx context.Context, evt drivers.Event) {
	spaceID := strings.TrimSpace(evt.SpaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		spaceID = extractDeletionTargetUUID(evt.Data, "space_id", "id")
	}
	if spaceID == "" {
		return
	}
	s.cancelLocalRunsWhere(func(r *activeHeadlessRun) bool { return r.spaceID == spaceID })
	cCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if ls, ok := s.store.(NodeLifecycleRunStore); ok {
		_, _ = ls.AbortRunsBySpace(cCtx, spaceID, "space_deleted")
	}
}

func extractDeletionTargetUUID(raw []byte, keys ...string) string {
	if len(raw) == 0 {
		return ""
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return ""
	}
	for _, k := range keys {
		if v, ok := m[k].(string); ok {
			t := strings.TrimSpace(v)
			if _, err := uuid.Parse(t); err == nil {
				return t
			}
		}
	}
	return ""
}

func (s *Service) cancelLocalRunsWhere(pred func(*activeHeadlessRun) bool) []*activeHeadlessRun {
	var matched []*activeHeadlessRun
	s.mu.Lock()
	for _, r := range s.activeRuns {
		if pred(r) {
			r.aborted.Store(true)
			matched = append(matched, r)
		}
	}
	s.mu.Unlock()
	for _, r := range matched {
		r.cancel()
	}
	return matched
}

// ReapStaleRuns transitions orphaned `queued`/`running` runs whose worker node crashed past
// `staleRunTimeout` into `failed` and emits `agent.run.finished` notifications.
func (s *Service) ReapStaleRuns(ctx context.Context) ([]AgentRun, error) {
	if s == nil || s.store == nil {
		return []AgentRun{}, nil
	}
	ls, ok := s.store.(NodeLifecycleRunStore)
	if !ok {
		return []AgentRun{}, nil
	}
	now := time.Now().UTC()
	serverTimeout := s.staleRunTimeout
	if serverTimeout <= 0 {
		serverTimeout = DefaultStaleRunTimeout
	}
	externalTimeout := DefaultExternalStaleRunTimeout
	if serverTimeout*4 < externalTimeout {
		externalTimeout = max(serverTimeout*4, serverTimeout)
	}
	reaped, err := ls.ReapStaleRuns(ctx, now.Add(-serverTimeout), now.Add(-externalTimeout), "stale run lease expired (worker crashed)")
	if err != nil {
		return nil, err
	}
	for _, r := range reaped {
		s.publishRunFinished(ctx, extsdk.AgentRunFinishedPayload{
			OrgID:          r.OrgID,
			SpaceID:        r.SpaceID,
			ConversationID: r.ConversationID,
			RunID:          r.ID,
			Status:         r.Status,
			Engine:         r.Engine,
			Model:          r.ModelAlias,
			ModelAlias:     r.ModelAlias,
			Mode:           r.Mode,
			Error:          r.Error,
		})
	}
	return reaped, nil
}

// Store returns the underlying core RunStore.
func (s *Service) Store() RunStore {
	if s == nil {
		return nil
	}
	return s.store
}

// StartRunInput configures a headless agent run started via `/api/v1/agent/runs` or `workflowexec`.
type StartRunInput struct {
	OrgID               string
	SpaceID             string
	SpaceSlug           string
	SpaceModelPolicy    string
	ConversationID      string
	ConversationTitle   string
	Visibility          string
	Prompt              string
	Engine              string
	ModelAlias          string
	Mode                string
	ExecutionLocality   string
	BillingMode         string
	ComputeNodeID       string
	ComputeNodeSlug     string
	WorkDir             string
	ParentRunID         string
	ThreadRootMessageID *int64
	AgentProfileID      string
	AgentPolicy         *AgentPolicy
	Locale              string
	Temperature         *float64
	ReasoningEffort     string
	Actor               Actor
	Wait                bool
	Timeout             time.Duration
}

// StartRunResult is returned by Service.CreateRun.
type StartRunResult struct {
	Run        AgentRun `json:"run"`
	Output     string   `json:"output,omitempty"`
	TimedOut   bool     `json:"timed_out,omitempty"`
	LeaseEpoch int64    `json:"lease_epoch,omitempty"`
}

// SyncRunInput carries checkpoint or final sync state for an externally executed (`desktop_local`) run.
type SyncRunInput struct {
	RunID             string
	LeaseEpoch        int64
	Phase             string // "checkpoint" | "final"
	Status            string // "running" for checkpoint; "completed" | "failed" | "aborted" for final
	ContentMD         string
	ContentJSON       json.RawMessage
	ToolMeta          json.RawMessage
	Citations         json.RawMessage
	TokenUsage        json.RawMessage
	ExternalMessageID string
	ExternalSessionID string
	RunnerMeta        json.RawMessage
	Error             string
	BillingMode       string
}

// SyncRunResult is returned by Service.SyncExternalRun.
type SyncRunResult struct {
	Run          AgentRun `json:"run"`
	Deduplicated bool     `json:"deduplicated"`
}

// CreateRun persists a core `agent_runs` record and executes it via the configured Runner
// (or creates a `desktop_local` lease record when ExecutionLocality == "desktop_local").
func (s *Service) CreateRun(ctx context.Context, in StartRunInput) (StartRunResult, error) {
	if s == nil || s.store == nil {
		return StartRunResult{}, fmt.Errorf("%w: agent run store unavailable", ErrRunnerUnavailable)
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return StartRunResult{}, fmt.Errorf("%w: valid org_id is required", ErrInvalid)
	}
	spaceID := strings.TrimSpace(in.SpaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return StartRunResult{}, fmt.Errorf("%w: valid space_id is required", ErrInvalid)
	}
	convID := strings.TrimSpace(in.ConversationID)
	if convID != "" {
		if _, err := uuid.Parse(convID); err != nil {
			return StartRunResult{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalid)
		}
	}

	executionLocality := defaultIfEmpty(strings.TrimSpace(in.ExecutionLocality), LocalityServerProcess)
	if !IsValidExecutionLocality(executionLocality) {
		return StartRunResult{}, fmt.Errorf("%w: invalid execution_locality %q", ErrInvalid, executionLocality)
	}
	prompt := strings.TrimSpace(in.Prompt)
	if prompt == "" && executionLocality != LocalityDesktopLocal {
		return StartRunResult{}, fmt.Errorf("%w: prompt is required", ErrInvalid)
	}

	mode := defaultIfEmpty(strings.TrimSpace(in.Mode), RunModeExecute)
	if !IsValidRunMode(mode) {
		return StartRunResult{}, fmt.Errorf("%w: invalid run mode %q", ErrInvalid, mode)
	}
	engine := defaultIfEmpty(strings.TrimSpace(in.Engine), "pi")
	modelAlias := defaultIfEmpty(strings.TrimSpace(in.ModelAlias), "default")
	billingMode := defaultIfEmpty(strings.TrimSpace(in.BillingMode), BillingModeBYOK)
	if !IsValidBillingMode(billingMode) {
		return StartRunResult{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, billingMode)
	}
	workDir := strings.TrimSpace(in.WorkDir)
	if workDir != "" && executionLocality != LocalityDesktopLocal && executionLocality != LocalityRemoteNode {
		return StartRunResult{}, fmt.Errorf("%w: work_dir is only permitted for desktop_local or remote_node runs", ErrInvalid)
	}
	computeNodeSlug := strings.TrimSpace(in.ComputeNodeSlug)
	spacePolicy := strings.TrimSpace(in.SpaceModelPolicy)

	// Enforce local_only space policy for desktop_local runs before persisting lease.
	if executionLocality == LocalityDesktopLocal && strings.EqualFold(spacePolicy, SpaceModelPolicyLocalOnly) {
		if !s.isDesktopLocalAllowedInLocalOnly(engine, billingMode, computeNodeSlug) {
			return StartRunResult{}, fmt.Errorf("%w: space policy local_only prohibits desktop_local billing_mode %q", ErrLocalOnlyViolation, billingMode)
		}
	}

	actor := in.Actor
	if strings.TrimSpace(actor.OrgID) == "" {
		actor.OrgID = orgID
	}
	if strings.TrimSpace(actor.Engine) == "" {
		actor.Engine = engine
	}
	if strings.TrimSpace(actor.ModelAlias) == "" {
		actor.ModelAlias = modelAlias
	}
	if strings.TrimSpace(actor.ComputeNodeID) == "" {
		actor.ComputeNodeID = strings.TrimSpace(in.ComputeNodeID)
	}
	if strings.TrimSpace(actor.ComputeNodeSlug) == "" {
		actor.ComputeNodeSlug = computeNodeSlug
	}
	if strings.TrimSpace(actor.Locale) == "" {
		actor.Locale = strings.TrimSpace(in.Locale)
	}
	if actor.AgentPolicy == nil {
		actor.AgentPolicy = in.AgentPolicy
	}
	if strings.TrimSpace(actor.AgentProfileID) == "" {
		actor.AgentProfileID = strings.TrimSpace(in.AgentProfileID)
	}

	// Desktop-local execution path: persist lease record and return immediately.
	if executionLocality == LocalityDesktopLocal {
		metaMap := map[string]any{
			"lease_epoch": int64(1),
			"headless":    true,
		}
		if workDir != "" {
			metaMap["work_dir"] = workDir
		}
		if computeNodeSlug != "" {
			metaMap["compute_node_slug"] = computeNodeSlug
		}
		run, err := s.store.CreateRun(ctx, CreateRunInput{
			OrgID:               orgID,
			SpaceID:             spaceID,
			ConversationID:      convID,
			TriggeredByUserID:   strings.TrimSpace(actor.UserID),
			OwnerNode:           s.ownerNode,
			ComputeNodeID:       strings.TrimSpace(in.ComputeNodeID),
			Engine:              engine,
			ModelAlias:          modelAlias,
			Mode:                mode,
			Status:              RunStatusRunning,
			SessionDir:          workDir,
			ParentRunID:         strings.TrimSpace(in.ParentRunID),
			ThreadRootMessageID: in.ThreadRootMessageID,
			ExecutionLocality:   LocalityDesktopLocal,
			BillingMode:         billingMode,
			RunnerMeta:          FormatJSON(metaMap),
		})
		if err != nil {
			return StartRunResult{}, err
		}
		return StartRunResult{Run: run, LeaseEpoch: 1}, nil
	}

	if s.runner == nil {
		return StartRunResult{}, fmt.Errorf("%w: no agent runner configured", ErrRunnerUnavailable)
	}

	lease, err := s.admission.Acquire(ctx, memory.KindPi, s.runMemoryWeightMB)
	if err != nil {
		return StartRunResult{}, fmt.Errorf("%w: %v", ErrAdmissionDenied, err)
	}

	metaMap := map[string]any{"headless": true}
	if workDir != "" {
		metaMap["work_dir"] = workDir
	}
	if computeNodeSlug != "" {
		metaMap["compute_node_slug"] = computeNodeSlug
	}
	run, err := s.store.CreateRun(ctx, CreateRunInput{
		OrgID:               orgID,
		SpaceID:             spaceID,
		ConversationID:      convID,
		TriggeredByUserID:   strings.TrimSpace(actor.UserID),
		OwnerNode:           s.ownerNode,
		ComputeNodeID:       strings.TrimSpace(in.ComputeNodeID),
		Engine:              engine,
		ModelAlias:          modelAlias,
		Mode:                mode,
		Status:              RunStatusQueued,
		SessionDir:          workDir,
		ParentRunID:         strings.TrimSpace(in.ParentRunID),
		ThreadRootMessageID: in.ThreadRootMessageID,
		ExecutionLocality:   executionLocality,
		BillingMode:         billingMode,
		RunnerMeta:          FormatJSON(metaMap),
	})
	if err != nil {
		lease.Release()
		return StartRunResult{}, err
	}

	runCtx, cancel := context.WithCancel(context.Background())
	if spacePolicy != "" {
		runCtx = WithSpaceModelPolicy(runCtx, spacePolicy)
	}
	active := &activeHeadlessRun{
		runID:   run.ID,
		orgID:   orgID,
		spaceID: spaceID,
		convID:  convID,
		cancel:  cancel,
		done:    make(chan struct{}),
		lease:   lease,
		status:  RunStatusQueued,
	}

	s.mu.Lock()
	s.activeRuns[run.ID] = active
	s.mu.Unlock()

	vis := defaultIfEmpty(strings.TrimSpace(in.Visibility), "private")
	req := RunRequest{
		OrgID:            orgID,
		SpaceID:          spaceID,
		SpaceModelPolicy: spacePolicy,
		ComputeNodeSlug:  computeNodeSlug,
		WorkDir:          workDir,
		Conversation: Conversation{
			ID:         convID,
			OrgID:      orgID,
			SpaceID:    spaceID,
			SpaceSlug:  strings.TrimSpace(in.SpaceSlug),
			Title:      strings.TrimSpace(in.ConversationTitle),
			Visibility: vis,
		},
		Run: run,
		UserMessage: Message{
			ConversationID: convID,
			SenderType:     SenderUser,
			ContentMD:      prompt,
			SentAt:         time.Now().UTC(),
		},
		Actor:           actor,
		Locale:          strings.TrimSpace(actor.Locale),
		Mode:            mode,
		ModelAlias:      modelAlias,
		AgentProfileID:  strings.TrimSpace(in.AgentProfileID),
		AgentPolicy:     in.AgentPolicy,
		Temperature:     in.Temperature,
		ReasoningEffort: strings.TrimSpace(in.ReasoningEffort),
	}

	go s.executeRun(runCtx, active, req)

	if !in.Wait {
		return StartRunResult{Run: run}, nil
	}

	waitDur := in.Timeout
	if waitDur <= 0 {
		waitDur = DefaultWaitTimeout
	}
	if waitDur > MaxWaitTimeout {
		waitDur = MaxWaitTimeout
	}
	finalRun, output, timedOut := s.WaitRun(ctx, run.ID, waitDur)
	if finalRun.ID == "" {
		finalRun = run
	}
	return StartRunResult{
		Run:      finalRun,
		Output:   output,
		TimedOut: timedOut,
	}, nil
}

// GetRun returns a single agent run by ID.
func (s *Service) GetRun(ctx context.Context, runID string) (AgentRun, error) {
	if s == nil || s.store == nil {
		return AgentRun{}, ErrNotFound
	}
	return s.store.GetRun(ctx, runID)
}

// ListRuns returns runs matching filter.
func (s *Service) ListRuns(ctx context.Context, filter ListRunsFilter) ([]AgentRun, error) {
	if s == nil || s.store == nil {
		return []AgentRun{}, nil
	}
	return s.store.ListRunsByFilter(ctx, filter)
}

// WaitRun waits up to timeout for runID to reach a terminal state, returning the latest run,
// extracted markdown output, and whether the wait timed out.
func (s *Service) WaitRun(ctx context.Context, runID string, timeout time.Duration) (AgentRun, string, bool) {
	if timeout <= 0 {
		timeout = DefaultWaitTimeout
	}
	if timeout > MaxWaitTimeout {
		timeout = MaxWaitTimeout
	}
	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	s.mu.Lock()
	active := s.activeRuns[runID]
	s.mu.Unlock()

	if active != nil {
		select {
		case <-active.done:
			// Completed or failed locally; reload latest DB snapshot.
			rCtx, rCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer rCancel()
			if run, err := s.store.GetRun(rCtx, runID); err == nil {
				out := ExtractOutputMD(run.RunnerMeta)
				if out == "" {
					active.mu.RLock()
					out = active.output
					active.mu.RUnlock()
				}
				return run, out, false
			}
			active.mu.RLock()
			out, st := active.output, active.status
			active.mu.RUnlock()
			return AgentRun{ID: runID, Status: st}, out, false
		case <-waitCtx.Done():
			rCtx, rCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer rCancel()
			if run, err := s.store.GetRun(rCtx, runID); err == nil {
				return run, ExtractOutputMD(run.RunnerMeta), !IsTerminalRunStatus(run.Status)
			}
			return AgentRun{ID: runID, Status: RunStatusRunning}, "", true
		}
	}

	// Not tracked in local memory (already finished or running on peer HA node): check DB with bounded poll.
	if run, err := s.store.GetRun(waitCtx, runID); err == nil && IsTerminalRunStatus(run.Status) {
		return run, ExtractOutputMD(run.RunnerMeta), false
	}
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-waitCtx.Done():
			rCtx, rCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer rCancel()
			if run, err := s.store.GetRun(rCtx, runID); err == nil {
				return run, ExtractOutputMD(run.RunnerMeta), !IsTerminalRunStatus(run.Status)
			}
			return AgentRun{ID: runID, Status: RunStatusRunning}, "", true
		case <-ticker.C:
			if run, err := s.store.GetRun(waitCtx, runID); err == nil && IsTerminalRunStatus(run.Status) {
				return run, ExtractOutputMD(run.RunnerMeta), false
			}
		}
	}
}

// CancelRun aborts an active run (in-process if running locally, and in PostgreSQL).
func (s *Service) CancelRun(ctx context.Context, runID, reason string) (AgentRun, error) {
	if s == nil || s.store == nil {
		return AgentRun{}, ErrNotFound
	}
	runID = strings.TrimSpace(runID)
	if _, err := uuid.Parse(runID); err != nil {
		return AgentRun{}, fmt.Errorf("%w: invalid run_id", ErrInvalid)
	}
	reason = defaultIfEmpty(strings.TrimSpace(reason), "aborted")

	existing, err := s.store.GetRun(ctx, runID)
	if err != nil {
		return AgentRun{}, err
	}

	s.mu.Lock()
	active := s.activeRuns[runID]
	s.mu.Unlock()

	if active != nil {
		active.aborted.Store(true)
		active.cancel()
		waitTimer := time.NewTimer(s.killSwitchWait)
		select {
		case <-active.done:
		case <-waitTimer.C:
		case <-ctx.Done():
		}
		waitTimer.Stop()
	}

	if !IsTerminalRunStatus(existing.Status) {
		_, _ = s.store.AbortRun(ctx, runID, reason)
	}
	updated, err := s.store.GetRun(ctx, runID)
	if err != nil {
		return existing, nil
	}
	return updated, nil
}

// SyncExternalRun reconciles a checkpoint or final sync reported by an externally executing
// `desktop_local` runner directly against core `agent_runs` (without needing `conversations`).
func (s *Service) SyncExternalRun(ctx context.Context, in SyncRunInput) (SyncRunResult, error) {
	if s == nil || s.store == nil {
		return SyncRunResult{}, ErrNotFound
	}
	runID := strings.TrimSpace(in.RunID)
	if runID == "" {
		return SyncRunResult{}, fmt.Errorf("%w: run_id is required", ErrInvalid)
	}
	phase := strings.ToLower(strings.TrimSpace(in.Phase))
	if phase != SyncPhaseCheckpoint && phase != SyncPhaseFinal {
		return SyncRunResult{}, fmt.Errorf("%w: invalid sync phase %q (expected checkpoint or final)", ErrInvalid, in.Phase)
	}
	if in.LeaseEpoch <= 0 {
		return SyncRunResult{}, fmt.Errorf("%w: lease_epoch must be >= 1", ErrInvalid)
	}
	if billing := strings.TrimSpace(in.BillingMode); billing != "" && !IsValidBillingMode(billing) {
		return SyncRunResult{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, in.BillingMode)
	}

	run, err := s.store.GetRun(ctx, runID)
	if err != nil {
		return SyncRunResult{}, err
	}

	expectedEpoch := ExtractLeaseEpoch(run.RunnerMeta)
	if in.LeaseEpoch != expectedEpoch {
		return SyncRunResult{}, fmt.Errorf("%w: lease_epoch=%d does not match active lease_epoch=%d", ErrLeaseStale, in.LeaseEpoch, expectedEpoch)
	}

	if phase == SyncPhaseCheckpoint {
		if IsTerminalRunStatus(run.Status) {
			return SyncRunResult{}, fmt.Errorf("%w: run %s already terminated with status %q", ErrLeaseStale, run.ID, run.Status)
		}
		status := defaultIfEmpty(strings.TrimSpace(in.Status), RunStatusRunning)
		if !IsValidRunStatus(status) || IsTerminalRunStatus(status) {
			return SyncRunResult{}, fmt.Errorf("%w: invalid checkpoint status %q", ErrInvalid, status)
		}
		mergedMeta, err := mergeRunMeta(run.RunnerMeta, in.RunnerMeta, expectedEpoch, phase, nil)
		if err != nil {
			return SyncRunResult{}, err
		}
		updated, err := s.store.UpdateRunSync(ctx, UpdateRunSyncInput{
			RunID:             run.ID,
			Status:            status,
			Error:             strings.TrimSpace(in.Error),
			ExternalSessionID: strings.TrimSpace(in.ExternalSessionID),
			BillingMode:       strings.TrimSpace(in.BillingMode),
			RunnerMeta:        mergedMeta,
			OnlyIfActive:      true,
		})
		if err != nil {
			if errors.Is(err, ErrConflict) {
				latest, gErr := s.store.GetRun(ctx, run.ID)
				if gErr != nil {
					return SyncRunResult{}, gErr
				}
				return SyncRunResult{}, fmt.Errorf("%w: run %s already terminated with status %q", ErrLeaseStale, run.ID, latest.Status)
			}
			return SyncRunResult{}, err
		}
		return SyncRunResult{Run: updated}, nil
	}

	// Phase == "final"
	status := defaultIfEmpty(strings.TrimSpace(in.Status), RunStatusCompleted)
	if !IsTerminalRunStatus(status) {
		return SyncRunResult{}, fmt.Errorf("%w: invalid final status %q (expected completed, failed, or aborted)", ErrInvalid, status)
	}
	if run.Status == RunStatusAborted && status != RunStatusAborted {
		return SyncRunResult{}, fmt.Errorf("%w: run %s was aborted by server", ErrLeaseStale, run.ID)
	}

	extMsgID := strings.TrimSpace(in.ExternalMessageID)
	if extMsgID == "" {
		extMsgID = fmt.Sprintf("external-run:%s:final", run.ID)
	}

	// Idempotent deduplication check: if already finalized, return the existing terminal snapshot
	// without overwriting output_md/status on replay, and reject conflicting external_message_id.
	if IsTerminalRunStatus(run.Status) {
		prevExtID := extractMetaString(run.RunnerMeta, "external_message_id")
		if prevExtID == extMsgID || (prevExtID == "" && run.Status == status) {
			return SyncRunResult{
				Run:          run,
				Deduplicated: true,
			}, nil
		}
		return SyncRunResult{}, fmt.Errorf("%w: run %s already finalized with status %q", ErrLeaseStale, run.ID, run.Status)
	}

	extra := map[string]any{
		"external_message_id": extMsgID,
	}
	if strings.TrimSpace(in.ContentMD) != "" {
		extra["output_md"] = in.ContentMD
	}
	if len(in.ContentJSON) > 0 && json.Valid(in.ContentJSON) {
		extra["content_json"] = json.RawMessage(in.ContentJSON)
	}
	if len(in.ToolMeta) > 0 && json.Valid(in.ToolMeta) {
		extra["tool_meta"] = json.RawMessage(in.ToolMeta)
	}
	if len(in.Citations) > 0 && json.Valid(in.Citations) {
		extra["citations"] = json.RawMessage(in.Citations)
	}
	if len(in.TokenUsage) > 0 && json.Valid(in.TokenUsage) {
		extra["token_usage"] = json.RawMessage(in.TokenUsage)
	}

	mergedMeta, err := mergeRunMeta(run.RunnerMeta, in.RunnerMeta, expectedEpoch, phase, extra)
	if err != nil {
		return SyncRunResult{}, err
	}

	updated, err := s.store.UpdateRunSync(ctx, UpdateRunSyncInput{
		RunID:             run.ID,
		Status:            status,
		Error:             strings.TrimSpace(in.Error),
		ExternalSessionID: strings.TrimSpace(in.ExternalSessionID),
		BillingMode:       strings.TrimSpace(in.BillingMode),
		RunnerMeta:        mergedMeta,
		OnlyIfActive:      true,
	})
	if err != nil {
		if errors.Is(err, ErrConflict) {
			latest, gErr := s.store.GetRun(ctx, run.ID)
			if gErr != nil {
				return SyncRunResult{}, gErr
			}
			if latest.Status == RunStatusAborted && status != RunStatusAborted {
				return SyncRunResult{}, fmt.Errorf("%w: run %s was aborted by server", ErrLeaseStale, run.ID)
			}
			if IsTerminalRunStatus(latest.Status) {
				prevExtID := extractMetaString(latest.RunnerMeta, "external_message_id")
				if prevExtID == extMsgID || (prevExtID == "" && latest.Status == status) {
					return SyncRunResult{
						Run:          latest,
						Deduplicated: true,
					}, nil
				}
			}
			return SyncRunResult{}, fmt.Errorf("%w: run %s already finalized with status %q", ErrLeaseStale, run.ID, latest.Status)
		}
		return SyncRunResult{}, err
	}

	s.publishRunFinished(ctx, extsdk.AgentRunFinishedPayload{
		OrgID:          updated.OrgID,
		SpaceID:        updated.SpaceID,
		ConversationID: updated.ConversationID,
		RunID:          updated.ID,
		Status:         status,
		Engine:         updated.Engine,
		Model:          updated.ModelAlias,
		ModelAlias:     updated.ModelAlias,
		Mode:           updated.Mode,
		Summary:        BuildDeterministicSummary("", "", in.ContentMD),
		Error:          strings.TrimSpace(in.Error),
	})

	return SyncRunResult{
		Run:          updated,
		Deduplicated: false,
	}, nil
}

// KillSwitchAll immediately cancels all active local headless runs for orgID (or all orgs when empty)
// and transitions all active `agent_runs` in PostgreSQL to `aborted`.
func (s *Service) KillSwitchAll(ctx context.Context, orgID string) (KillSwitchResult, error) {
	start := time.Now()
	orgID = strings.TrimSpace(orgID)
	if s == nil || s.store == nil {
		return KillSwitchResult{OrgID: orgID, AbortedRunIDs: []string{}}, nil
	}

	var matched []*activeHeadlessRun
	s.mu.Lock()
	for _, r := range s.activeRuns {
		if orgID == "" || r.orgID == orgID {
			r.aborted.Store(true)
			matched = append(matched, r)
		}
	}
	s.mu.Unlock()

	for _, r := range matched {
		r.cancel()
	}

	deadline := time.NewTimer(s.killSwitchWait)
	for _, r := range matched {
		select {
		case <-r.done:
		case <-deadline.C:
		case <-ctx.Done():
		}
	}
	deadline.Stop()

	dbAborted, err := s.store.AbortActiveRunsByOrg(ctx, orgID, "kill_switch")
	if err != nil {
		return KillSwitchResult{OrgID: orgID, AbortedRunIDs: []string{}, ElapsedMs: time.Since(start).Milliseconds()}, err
	}

	seen := make(map[string]struct{}, len(matched)+len(dbAborted))
	ids := make([]string, 0, len(matched)+len(dbAborted))
	for _, r := range matched {
		seen[r.runID] = struct{}{}
		ids = append(ids, r.runID)
	}
	for _, ref := range dbAborted {
		if _, ok := seen[ref.RunID]; !ok {
			seen[ref.RunID] = struct{}{}
			ids = append(ids, ref.RunID)
		}
	}

	return KillSwitchResult{
		OrgID:         orgID,
		AbortedCount:  len(ids),
		AbortedRunIDs: ids,
		ElapsedMs:     time.Since(start).Milliseconds(),
	}, nil
}

// Close gracefully stops background lifecycle tasks and cancels ONLY local in-flight server runs
// owned by this HA node (`s.ownerNode`), preserving sibling HA nodes' runs, `desktop_local` runs,
// and suspended `waiting_approval` runs.
func (s *Service) Close(ctx context.Context) error {
	if s == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	s.closeOnce.Do(func() {
		if s.reaperCancel != nil {
			s.reaperCancel()
			if s.reaperDone != nil {
				<-s.reaperDone
			}
		}
		for _, sub := range s.subs {
			if sub != nil {
				sub.Unsubscribe()
			}
		}
		s.subs = nil
	})

	matched := s.cancelLocalRunsWhere(func(*activeHeadlessRun) bool { return true })
	deadline := time.NewTimer(s.killSwitchWait)
	for _, r := range matched {
		select {
		case <-r.done:
		case <-deadline.C:
		case <-ctx.Done():
		}
	}
	deadline.Stop()

	if s.store == nil {
		return nil
	}
	if ls, ok := s.store.(NodeLifecycleRunStore); ok {
		_, err := ls.AbortServerRunsByOwnerNode(ctx, s.ownerNode, "node_shutdown")
		return err
	}
	for _, r := range matched {
		_, _ = s.store.AbortRun(ctx, r.runID, "node_shutdown")
	}
	return nil
}

func (s *Service) executeRun(runCtx context.Context, active *activeHeadlessRun, req RunRequest) {
	defer func() {
		s.mu.Lock()
		delete(s.activeRuns, active.runID)
		s.mu.Unlock()

		active.cancel()
		active.lease.Release()
		close(active.done)
	}()

	const dbTimeout = 5 * time.Second
	updateStatus := func(status, errMsg string) {
		active.mu.Lock()
		active.status = status
		active.mu.Unlock()
		uCtx, cancel := context.WithTimeout(context.Background(), dbTimeout)
		defer cancel()
		_ = s.store.UpdateRunStatus(uCtx, active.runID, status, errMsg)
	}

	if active.aborted.Load() || runCtx.Err() != nil {
		updateStatus(RunStatusAborted, "aborted")
		s.publishRunFinished(context.Background(), extsdk.AgentRunFinishedPayload{
			OrgID: req.OrgID, SpaceID: req.SpaceID, SpaceSlug: req.Conversation.SpaceSlug,
			ConversationID: req.Conversation.ID, RunID: active.runID, Status: RunStatusAborted,
			Engine: req.Run.Engine, Model: req.ModelAlias, ModelAlias: req.ModelAlias,
			Mode: req.Mode, AgentProfileID: req.AgentProfileID, Error: "aborted",
		})
		return
	}

	startCtx, startCancel := context.WithTimeout(context.Background(), dbTimeout)
	_, startErr := s.store.UpdateRunSync(startCtx, UpdateRunSyncInput{
		RunID:        active.runID,
		Status:       RunStatusRunning,
		OnlyIfActive: true,
	})
	startCancel()
	if errors.Is(startErr, ErrConflict) {
		active.mu.Lock()
		active.status = RunStatusAborted
		active.mu.Unlock()
		return
	}
	active.mu.Lock()
	active.status = RunStatusRunning
	active.mu.Unlock()

	hbStop := make(chan struct{})
	var hbWG sync.WaitGroup
	if ls, ok := s.store.(NodeLifecycleRunStore); ok && s.heartbeatInterval > 0 {
		_ = ls.HeartbeatRun(runCtx, active.runID, time.Now().UTC())
		hbWG.Add(1)
		go func() {
			defer hbWG.Done()
			ticker := time.NewTicker(s.heartbeatInterval)
			defer ticker.Stop()
			for {
				select {
				case <-hbStop:
					return
				case <-runCtx.Done():
					return
				case now := <-ticker.C:
					hCtx, hCancel := context.WithTimeout(context.Background(), dbTimeout)
					_ = ls.HeartbeatRun(hCtx, active.runID, now.UTC())
					hCancel()
				}
			}
		}()
	}

	var streamedText strings.Builder
	emit := func(ev RunEvent) {
		if ev.Type == RunEventTextDelta && ev.Delta != "" {
			streamedText.WriteString(ev.Delta)
		}
	}

	var (
		res RunResult
		err error
	)
	func() {
		defer func() {
			if r := recover(); r != nil {
				err = fmt.Errorf("agent runner panic: %v", r)
			}
		}()
		res, err = s.runner.Run(runCtx, req, emit)
	}()
	close(hbStop)
	hbWG.Wait()

	if active.aborted.Load() || errors.Is(err, context.Canceled) || runCtx.Err() != nil {
		partial := streamedText.String()
		active.mu.Lock()
		active.output = partial
		active.status = RunStatusAborted
		active.mu.Unlock()
		if partial != "" {
			uCtx, cancel := context.WithTimeout(context.Background(), dbTimeout)
			_, _ = s.store.UpdateRunSync(uCtx, UpdateRunSyncInput{
				RunID:      active.runID,
				Status:     RunStatusAborted,
				Error:      "aborted",
				RunnerMeta: FormatJSON(map[string]any{"output_md": partial}),
			})
			cancel()
		} else {
			updateStatus(RunStatusAborted, "aborted")
		}
		s.publishRunFinished(context.Background(), extsdk.AgentRunFinishedPayload{
			OrgID: req.OrgID, SpaceID: req.SpaceID, SpaceSlug: req.Conversation.SpaceSlug,
			ConversationID: req.Conversation.ID, RunID: active.runID, Status: RunStatusAborted,
			Engine: req.Run.Engine, Model: req.ModelAlias, ModelAlias: req.ModelAlias,
			Mode: req.Mode, AgentProfileID: req.AgentProfileID, Error: "aborted",
		})
		return
	}

	if err != nil {
		errMsg := err.Error()
		active.mu.Lock()
		active.output = streamedText.String()
		active.status = RunStatusFailed
		active.mu.Unlock()
		fCtx, fCancel := context.WithTimeout(context.Background(), dbTimeout)
		_, fErr := s.store.UpdateRunSync(fCtx, UpdateRunSyncInput{
			RunID:        active.runID,
			Status:       RunStatusFailed,
			Error:        errMsg,
			OnlyIfActive: true,
		})
		fCancel()
		if errors.Is(fErr, ErrConflict) {
			active.mu.Lock()
			active.status = RunStatusAborted
			active.mu.Unlock()
			return
		}
		s.publishRunFinished(context.Background(), extsdk.AgentRunFinishedPayload{
			OrgID: req.OrgID, SpaceID: req.SpaceID, SpaceSlug: req.Conversation.SpaceSlug,
			ConversationID: req.Conversation.ID, RunID: active.runID, Status: RunStatusFailed,
			Engine: req.Run.Engine, Model: req.ModelAlias, ModelAlias: req.ModelAlias,
			Mode: req.Mode, AgentProfileID: req.AgentProfileID, Error: errMsg,
		})
		return
	}

	finalContent := res.ContentMD
	if finalContent == "" {
		finalContent = streamedText.String()
	}
	active.mu.Lock()
	active.output = finalContent
	active.status = RunStatusCompleted
	active.mu.Unlock()

	metaPatch := map[string]any{
		"output_md": finalContent,
	}
	if len(res.ContentJSON) > 0 && json.Valid(res.ContentJSON) {
		metaPatch["content_json"] = json.RawMessage(res.ContentJSON)
	}
	if len(res.Citations) > 0 && json.Valid(res.Citations) {
		metaPatch["citations"] = json.RawMessage(res.Citations)
	}
	if len(res.ToolMeta) > 0 && json.Valid(res.ToolMeta) {
		metaPatch["tool_meta"] = json.RawMessage(res.ToolMeta)
	}
	if len(res.TokenUsage) > 0 && json.Valid(res.TokenUsage) {
		metaPatch["token_usage"] = json.RawMessage(res.TokenUsage)
	}

	uCtx, cancel := context.WithTimeout(context.Background(), dbTimeout)
	if len(res.ContextManifest) > 0 && json.Valid(res.ContextManifest) {
		_ = s.store.UpdateRunContextManifest(uCtx, active.runID, res.ContextManifest)
	}
	_, uErr := s.store.UpdateRunSync(uCtx, UpdateRunSyncInput{
		RunID:        active.runID,
		Status:       RunStatusCompleted,
		RunnerMeta:   FormatJSON(metaPatch),
		OnlyIfActive: true,
	})
	cancel()
	if errors.Is(uErr, ErrConflict) {
		// Another node or cancel call transitioned this run to a terminal state (e.g. aborted);
		// do not resurrect it to completed or emit a false completed event.
		active.mu.Lock()
		active.status = RunStatusAborted
		active.mu.Unlock()
		return
	}

	s.publishRunFinished(context.Background(), extsdk.AgentRunFinishedPayload{
		OrgID:          req.OrgID,
		SpaceID:        req.SpaceID,
		SpaceSlug:      req.Conversation.SpaceSlug,
		ConversationID: req.Conversation.ID,
		RunID:          active.runID,
		Status:         RunStatusCompleted,
		Engine:         req.Run.Engine,
		Model:          req.ModelAlias,
		ModelAlias:     req.ModelAlias,
		Mode:           req.Mode,
		AgentProfileID: req.AgentProfileID,
		Summary:        BuildDeterministicSummary("", req.UserMessage.ContentMD, finalContent),
	})
}

func (s *Service) isDesktopLocalAllowedInLocalOnly(engine, billingMode, nodeSlug string) bool {
	if billingMode == BillingModeLocalFree {
		return true
	}
	if s.registry != nil && s.registry.RemoteNodeSupportsLocalOnly(nodeSlug, engine, billingMode) {
		return true
	}
	return false
}

func (s *Service) publishRunFinished(ctx context.Context, payload extsdk.AgentRunFinishedPayload) {
	if s == nil || s.bus == nil {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	subjectURI := ""
	if sp := strings.TrimSpace(payload.SpaceSlug); sp != "" && payload.RunID != "" {
		subjectURI = fmt.Sprintf("fdb://%s/agent/run/%s", sp, payload.RunID)
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Source:      "fdbase://runtime/agent",
		Type:        extsdk.EventAgentRunFinished,
		OrgID:       payload.OrgID,
		SpaceID:     payload.SpaceID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}

// ExtractOutputMD extracts persisted assistant markdown output from an AgentRun's RunnerMeta JSON.
func ExtractOutputMD(runnerMeta json.RawMessage) string {
	return extractMetaString(runnerMeta, "output_md")
}

// ExtractLeaseEpoch reads the active lease_epoch from runner_meta (defaulting to 1).
func ExtractLeaseEpoch(runnerMeta json.RawMessage) int64 {
	if len(runnerMeta) == 0 {
		return 1
	}
	var meta map[string]any
	if err := json.Unmarshal(runnerMeta, &meta); err != nil || meta == nil {
		return 1
	}
	switch v := meta["lease_epoch"].(type) {
	case float64:
		if int64(v) > 0 {
			return int64(v)
		}
	case int64:
		if v > 0 {
			return v
		}
	case json.Number:
		if n, err := v.Int64(); err == nil && n > 0 {
			return n
		}
	}
	return 1
}

func extractMetaString(raw json.RawMessage, key string) string {
	if len(raw) == 0 {
		return ""
	}
	var meta map[string]any
	if err := json.Unmarshal(raw, &meta); err != nil || meta == nil {
		return ""
	}
	v, _ := meta[key].(string)
	return v
}

func mergeRunMeta(existing, incoming json.RawMessage, leaseEpoch int64, phase string, extra map[string]any) (json.RawMessage, error) {
	merged := make(map[string]any)
	if len(existing) > 0 {
		_ = json.Unmarshal(existing, &merged)
	}
	if len(incoming) > 0 && strings.TrimSpace(string(incoming)) != "null" {
		var patch map[string]any
		if err := json.Unmarshal(incoming, &patch); err != nil {
			return nil, fmt.Errorf("%w: runner_meta must be a JSON object", ErrInvalid)
		}
		for k, v := range patch {
			merged[k] = v
		}
	}
	for k, v := range extra {
		merged[k] = v
	}
	merged["lease_epoch"] = leaseEpoch
	merged["last_sync_phase"] = phase
	merged["last_sync_at"] = time.Now().UTC().Format(time.RFC3339Nano)
	return FormatJSON(merged), nil
}
