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
	// DefaultRunKillSwitchWait bounds how long CancelRun / KillSwitchAll waits for in-flight
	// headless runs to unwind before forcing database state to aborted (SLA <= 3s).
	DefaultRunKillSwitchWait = 2500 * time.Millisecond

	defaultRunEventBufferCap = 256
)

// RunStreamEvent is emitted on per-run SSE streams with monotonically increasing Seq.
type RunStreamEvent struct {
	Seq       int64           `json:"seq"`
	RunID     string          `json:"run_id"`
	Type      string          `json:"type"`
	Timestamp time.Time       `json:"timestamp"`
	Data      json.RawMessage `json:"data"`
}

// StartRunInput carries parameters to launch a headless Agent Execution Kernel run.
type StartRunInput struct {
	OrgID               string
	SpaceID             string
	SpaceSlug           string
	ConversationID      string
	ConversationVisible string
	Prompt              string
	History             []Message
	PersonaMD           string
	Mode                string
	Engine              string
	ModelAlias          string
	ComputeNodeID       string
	ComputeNodeSlug     string
	ExecutionLocality   string
	BillingMode         string
	WorkDir             string
	SpaceModelPolicy    string
	StreamingMode       string
	AgentProfileID      string
	AgentPolicy         *AgentPolicy
	ParentRunID         string
	ContextManifest     json.RawMessage
	Temperature         *float64
	ReasoningEffort     string
	Locale              string
	Actor               Actor
	Wait                bool
	WaitTimeout         time.Duration
}

// StartRunResult is returned by RunService.StartRun.
type StartRunResult struct {
	Run             AgentRun        `json:"run"`
	ContentMD       string          `json:"content_md,omitempty"`
	ContentJSON     json.RawMessage `json:"content_json,omitempty"`
	ToolMeta        json.RawMessage `json:"tool_meta,omitempty"`
	Citations       json.RawMessage `json:"citations,omitempty"`
	TokenUsage      json.RawMessage `json:"token_usage,omitempty"`
	ContextManifest json.RawMessage `json:"context_manifest,omitempty"`
	SummaryText     string          `json:"summary_text,omitempty"`
	TimedOut        bool            `json:"timed_out,omitempty"`
}

// SyncExternalRunInput carries checkpoint or terminal offline sync state from an externally
// executing runner (such as desktop_local utilityProcess / edge-core sync_replayer).
type SyncExternalRunInput struct {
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

// SyncExternalRunResult is returned by RunService.SyncExternalRun.
type SyncExternalRunResult struct {
	Run          AgentRun `json:"run"`
	Deduplicated bool     `json:"deduplicated"`
}

// RunServiceOption configures optional RunService behavior.
type RunServiceOption func(*RunService)

// WithRunOwnerNode sets the owner_node recorded on agent_runs.
func WithRunOwnerNode(node string) RunServiceOption {
	return func(s *RunService) {
		if n := strings.TrimSpace(node); n != "" {
			s.ownerNode = n
		}
	}
}

// WithRunEventBus attaches an optional CloudEvents EventBus for agent.run.finished events.
func WithRunEventBus(bus drivers.EventBus) RunServiceOption {
	return func(s *RunService) {
		s.bus = bus
	}
}

// WithRunRegistry attaches the RunnerRegistry used for local_only space policy checks.
func WithRunRegistry(reg *RunnerRegistry) RunServiceOption {
	return func(s *RunService) {
		s.registry = reg
	}
}

// WithRunServiceMemoryWeightMB overrides the memory admission weight acquired per run.
func WithRunServiceMemoryWeightMB(weightMB int) RunServiceOption {
	return func(s *RunService) {
		if weightMB > 0 {
			s.runMemoryWeightMB = weightMB
		}
	}
}

type runEventChannel struct {
	mu      sync.Mutex
	nextSeq int64
	history []RunStreamEvent
	subs    map[chan RunStreamEvent]struct{}
	closed  bool
}

func newRunEventChannel() *runEventChannel {
	return &runEventChannel{
		subs: make(map[chan RunStreamEvent]struct{}),
	}
}

func (c *runEventChannel) publish(runID, evType string, payload any) RunStreamEvent {
	raw := FormatJSON(payload)
	if len(raw) == 0 {
		raw = json.RawMessage(`{}`)
	}
	c.mu.Lock()
	c.nextSeq++
	ev := RunStreamEvent{
		Seq:       c.nextSeq,
		RunID:     runID,
		Type:      evType,
		Timestamp: time.Now().UTC(),
		Data:      raw,
	}
	c.history = append(c.history, ev)
	if len(c.history) > defaultRunEventBufferCap {
		c.history = c.history[len(c.history)-defaultRunEventBufferCap:]
	}
	for ch := range c.subs {
		select {
		case ch <- ev:
		default:
		}
	}
	c.mu.Unlock()
	return ev
}

func (c *runEventChannel) subscribe(lastEventID int64) ([]RunStreamEvent, <-chan RunStreamEvent, func()) {
	ch := make(chan RunStreamEvent, 64)
	c.mu.Lock()
	var replay []RunStreamEvent
	for _, ev := range c.history {
		if ev.Seq > lastEventID {
			replay = append(replay, ev)
		}
	}
	c.subs[ch] = struct{}{}
	c.mu.Unlock()
	unsub := func() {
		c.mu.Lock()
		delete(c.subs, ch)
		c.mu.Unlock()
	}
	return replay, ch, unsub
}

type activeHeadlessRun struct {
	runID   string
	orgID   string
	convID  string
	cancel  context.CancelFunc
	done    chan struct{}
	lease   *memory.Lease
	aborted atomic.Bool

	resMu  sync.Mutex
	result RunResult
	runErr error
}

// RunService is the core Headless Agent Execution Kernel service operating independently
// of optional Layer 3 modules (`ext-conversations`, `ext-agentrooms`, etc.).
type RunService struct {
	store             RunStore
	runner            Runner
	registry          *RunnerRegistry
	admission         *memory.Admission
	bus               drivers.EventBus
	ownerNode         string
	runMemoryWeightMB int
	killSwitchWait    time.Duration

	mu           sync.Mutex
	activeRuns   map[string]*activeHeadlessRun
	streams      map[string]*runEventChannel
	mirroredRuns sync.Map
}

// NewRunService constructs a Headless Agent Execution Kernel RunService.
func NewRunService(store RunStore, admission *memory.Admission, runner Runner, opts ...RunServiceOption) *RunService {
	if admission == nil {
		admission = memory.NewAdmission(memory.Config{})
	}
	host, _ := os.Hostname()
	if host == "" {
		host = "local"
	}
	s := &RunService{
		store:          store,
		runner:         runner,
		admission:      admission,
		ownerNode:      host,
		killSwitchWait: DefaultRunKillSwitchWait,
		activeRuns:     make(map[string]*activeHeadlessRun),
		streams:        make(map[string]*runEventChannel),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	return s
}

// SetRunner attaches or replaces the underlying Runner dynamically.
func (s *RunService) SetRunner(r Runner) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.runner = r
	s.mu.Unlock()
}

// Store returns the underlying RunStore.
func (s *RunService) Store() RunStore {
	if s == nil {
		return nil
	}
	return s.store
}

func (s *RunService) getRunner() Runner {
	s.mu.Lock()
	r := s.runner
	s.mu.Unlock()
	return r
}

func (s *RunService) getOrCreateStream(runID string) *runEventChannel {
	s.mu.Lock()
	defer s.mu.Unlock()
	ch, ok := s.streams[runID]
	if !ok {
		ch = newRunEventChannel()
		s.streams[runID] = ch
		// Bound retained inactive stream channels.
		if len(s.streams) > 512 {
			for k := range s.streams {
				if k != runID {
					if _, active := s.activeRuns[k]; !active {
						delete(s.streams, k)
						if len(s.streams) <= 256 {
							break
						}
					}
				}
			}
		}
	}
	return ch
}

// PublishRunEvent appends an external/mirrored event onto a run's live SSE stream.
func (s *RunService) PublishRunEvent(runID, evType string, payload any) {
	if s == nil || strings.TrimSpace(runID) == "" {
		return
	}
	s.getOrCreateStream(strings.TrimSpace(runID)).publish(strings.TrimSpace(runID), evType, payload)
}

// Subscribe attaches a live SSE subscriber to runID with Last-Event-ID replay.
func (s *RunService) Subscribe(runID string, lastEventID int64) ([]RunStreamEvent, <-chan RunStreamEvent, func()) {
	if s == nil {
		ch := make(chan RunStreamEvent)
		close(ch)
		return nil, ch, func() {}
	}
	return s.getOrCreateStream(strings.TrimSpace(runID)).subscribe(lastEventID)
}

// StartRun creates an `agent_runs` record and dispatches execution through the core Agent Kernel.
// Supports server execution (async or Wait=true) and desktop_local leased runs.
func (s *RunService) StartRun(ctx context.Context, in StartRunInput) (StartRunResult, error) {
	if s == nil || s.store == nil {
		return StartRunResult{}, fmt.Errorf("%w: agent run service unavailable", ErrInvalid)
	}
	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		orgID = strings.TrimSpace(in.Actor.OrgID)
	}
	if orgID == "" {
		return StartRunResult{}, fmt.Errorf("%w: org_id is required", ErrInvalid)
	}

	mode := defaultIfEmpty(strings.TrimSpace(in.Mode), RunModeExecute)
	if !IsValidRunMode(mode) {
		return StartRunResult{}, fmt.Errorf("%w: invalid run mode %q", ErrInvalid, mode)
	}

	executionLocality := strings.TrimSpace(in.ExecutionLocality)
	if executionLocality == "" {
		executionLocality = strings.TrimSpace(in.Actor.ExecutionLocality)
	}
	if executionLocality == "" {
		if strings.TrimSpace(in.ComputeNodeSlug) != "" || strings.TrimSpace(in.ComputeNodeID) != "" ||
			strings.TrimSpace(in.Actor.ComputeNodeSlug) != "" || strings.TrimSpace(in.Actor.ComputeNodeID) != "" {
			executionLocality = LocalityRemoteNode
		} else {
			executionLocality = LocalityServerProcess
		}
	} else if !IsValidExecutionLocality(executionLocality) {
		return StartRunResult{}, fmt.Errorf("%w: invalid execution_locality %q", ErrInvalid, executionLocality)
	}

	billingMode := strings.TrimSpace(in.BillingMode)
	if billingMode == "" {
		billingMode = strings.TrimSpace(in.Actor.BillingMode)
	}
	if billingMode == "" {
		if executionLocality == LocalityDesktopLocal {
			billingMode = BillingModeBYOS
		} else {
			billingMode = BillingModeBYOK
		}
	} else if !IsValidBillingMode(billingMode) {
		return StartRunResult{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, billingMode)
	}

	prompt := strings.TrimSpace(in.Prompt)
	if prompt == "" && executionLocality != LocalityDesktopLocal {
		return StartRunResult{}, fmt.Errorf("%w: prompt is required", ErrInvalid)
	}

	engine := defaultIfEmpty(strings.TrimSpace(in.Engine), strings.TrimSpace(in.Actor.Engine))
	engine = defaultIfEmpty(engine, "pi")
	modelAlias := defaultIfEmpty(strings.TrimSpace(in.ModelAlias), strings.TrimSpace(in.Actor.ModelAlias))
	modelAlias = defaultIfEmpty(modelAlias, "default")
	computeNodeID := defaultIfEmpty(strings.TrimSpace(in.ComputeNodeID), strings.TrimSpace(in.Actor.ComputeNodeID))
	computeNodeSlug := defaultIfEmpty(strings.TrimSpace(in.ComputeNodeSlug), strings.TrimSpace(in.Actor.ComputeNodeSlug))
	workDir := defaultIfEmpty(strings.TrimSpace(in.WorkDir), strings.TrimSpace(in.Actor.WorkDir))
	spaceID := strings.TrimSpace(in.SpaceID)
	convID := strings.TrimSpace(in.ConversationID)
	parentRunID := strings.TrimSpace(in.ParentRunID)
	if parentRunID != "" {
		parent, pErr := s.store.GetRun(ctx, parentRunID)
		if pErr != nil {
			return StartRunResult{}, pErr
		}
		if parent.OrgID != orgID {
			return StartRunResult{}, fmt.Errorf("%w: parent run not found", ErrNotFound)
		}
	}

	// Enforce space local_only policy up front for desktop_local runs.
	if executionLocality == LocalityDesktopLocal {
		spacePolicy := NormalizeSpaceModelPolicy(in.SpaceModelPolicy)
		if spacePolicy == "" {
			spacePolicy = NormalizeSpaceModelPolicy(in.Actor.SpaceModelPolicy)
		}
		if spacePolicy == "" {
			spacePolicy = SpaceModelPolicyFromContext(ctx)
		}
		if spacePolicy == "" && s.registry != nil && spaceID != "" {
			spacePolicy = s.registry.ResolveSpacePolicy(ctx, spaceID)
		}
		if spacePolicy == SpaceModelPolicyLocalOnly && !s.isDesktopLocalAllowedInLocalOnly(engine, billingMode, computeNodeSlug) {
			return StartRunResult{}, fmt.Errorf("%w: desktop_local engine %q with billing_mode %q is blocked in local_only space", ErrLocalOnlyViolation, engine, billingMode)
		}
		metaMap := map[string]any{
			"lease_epoch": int64(1),
		}
		if workDir != "" {
			metaMap["work_dir"] = workDir
		}
		if computeNodeSlug != "" {
			metaMap["compute_node_slug"] = computeNodeSlug
		}
		run, err := s.store.CreateRun(ctx, CreateRunInput{
			OrgID:             orgID,
			SpaceID:           spaceID,
			ConversationID:    convID,
			TriggeredByUserID: strings.TrimSpace(in.Actor.UserID),
			OwnerNode:         s.ownerNode,
			ComputeNodeID:     computeNodeID,
			Engine:            engine,
			ModelAlias:        modelAlias,
			Mode:              mode,
			Status:            RunStatusRunning,
			SessionDir:        workDir,
			ParentRunID:       strings.TrimSpace(in.ParentRunID),
			ContextManifest:   in.ContextManifest,
			ExecutionLocality: LocalityDesktopLocal,
			BillingMode:       billingMode,
			RunnerMeta:        FormatJSON(metaMap),
		})
		if err != nil {
			return StartRunResult{}, err
		}
		s.PublishRunEvent(run.ID, EventRunStarted, map[string]any{
			"run_id":             run.ID,
			"conversation_id":    convID,
			"engine":             run.Engine,
			"model_alias":        run.ModelAlias,
			"mode":               run.Mode,
			"execution_locality": run.ExecutionLocality,
			"billing_mode":       run.BillingMode,
			"lease_epoch":        int64(1),
		})
		return StartRunResult{Run: run}, nil
	}

	runner := s.getRunner()
	if runner == nil {
		return StartRunResult{}, fmt.Errorf("%w: agent runner unavailable", ErrRunnerUnavailable)
	}

	lease, err := s.admission.Acquire(ctx, memory.KindPi, s.runMemoryWeightMB)
	if err != nil {
		return StartRunResult{}, fmt.Errorf("%w: %v", ErrAdmissionDenied, err)
	}

	var runMeta json.RawMessage
	if workDir != "" {
		runMeta = FormatJSON(map[string]any{"work_dir": workDir})
	}
	run, err := s.store.CreateRun(ctx, CreateRunInput{
		OrgID:             orgID,
		SpaceID:           spaceID,
		ConversationID:    convID,
		TriggeredByUserID: strings.TrimSpace(in.Actor.UserID),
		OwnerNode:         s.ownerNode,
		ComputeNodeID:     computeNodeID,
		Engine:            engine,
		ModelAlias:        modelAlias,
		Mode:              mode,
		Status:            RunStatusQueued,
		SessionDir:        workDir,
		ParentRunID:       strings.TrimSpace(in.ParentRunID),
		ContextManifest:   in.ContextManifest,
		ExecutionLocality: executionLocality,
		BillingMode:       billingMode,
		RunnerMeta:        runMeta,
	})
	if err != nil {
		lease.Release()
		return StartRunResult{}, err
	}

	policy := in.AgentPolicy
	if policy == nil && strings.TrimSpace(in.PersonaMD) != "" {
		policy = &AgentPolicy{
			ProfileID: strings.TrimSpace(in.AgentProfileID),
			PersonaMD: strings.TrimSpace(in.PersonaMD),
		}
	} else if policy != nil && strings.TrimSpace(in.PersonaMD) != "" && strings.TrimSpace(policy.PersonaMD) == "" {
		cp := *policy
		cp.PersonaMD = strings.TrimSpace(in.PersonaMD)
		policy = &cp
	}

	actor := in.Actor
	actor.OrgID = orgID
	actor.Engine = engine
	actor.ModelAlias = modelAlias
	actor.ComputeNodeID = computeNodeID
	actor.ComputeNodeSlug = computeNodeSlug
	actor.ExecutionLocality = executionLocality
	actor.BillingMode = billingMode
	actor.WorkDir = workDir
	if strings.TrimSpace(in.SpaceModelPolicy) != "" {
		actor.SpaceModelPolicy = strings.TrimSpace(in.SpaceModelPolicy)
	}
	if strings.TrimSpace(in.Locale) != "" {
		actor.Locale = strings.TrimSpace(in.Locale)
	}

	runCtx, cancel := context.WithCancel(context.Background())
	if fn := HITLApprovalFromContext(ctx); fn != nil {
		runCtx = WithHITLApproval(runCtx, fn)
	}
	active := &activeHeadlessRun{
		runID:  run.ID,
		orgID:  orgID,
		convID: convID,
		cancel: cancel,
		done:   make(chan struct{}),
		lease:  lease,
	}
	s.mu.Lock()
	s.activeRuns[run.ID] = active
	s.mu.Unlock()

	req := RunRequest{
		OrgID:            orgID,
		SpaceID:          spaceID,
		SpaceModelPolicy: defaultIfEmpty(strings.TrimSpace(in.SpaceModelPolicy), strings.TrimSpace(actor.SpaceModelPolicy)),
		ComputeNodeSlug:  computeNodeSlug,
		WorkDir:          workDir,
		Conversation: Conversation{
			ID:         convID,
			OrgID:      orgID,
			SpaceID:    spaceID,
			SpaceSlug:  strings.TrimSpace(in.SpaceSlug),
			Visibility: strings.TrimSpace(in.ConversationVisible),
		},
		Run: run,
		UserMessage: Message{
			ConversationID: convID,
			SenderType:     SenderUser,
			ContentMD:      prompt,
			SentAt:         time.Now().UTC(),
		},
		History:         in.History,
		Actor:           actor,
		Locale:          actor.Locale,
		Mode:            mode,
		ModelAlias:      modelAlias,
		StreamingMode:   defaultIfEmpty(strings.TrimSpace(in.StreamingMode), actor.StreamingMode),
		AgentProfileID:  defaultIfEmpty(strings.TrimSpace(in.AgentProfileID), actor.AgentProfileID),
		AgentPolicy:     policy,
		Temperature:     in.Temperature,
		ReasoningEffort: defaultIfEmpty(strings.TrimSpace(in.ReasoningEffort), actor.ReasoningEffort),
	}

	go s.executeRun(runCtx, active, runner, req)

	if !in.Wait {
		return StartRunResult{Run: run}, nil
	}

	waitDur := in.WaitTimeout
	if waitDur <= 0 {
		waitDur = 45 * time.Second
	}
	waitCtx, waitCancel := context.WithTimeout(ctx, waitDur)
	defer waitCancel()

	select {
	case <-active.done:
		active.resMu.Lock()
		res := active.result
		active.resMu.Unlock()
		updated, gErr := s.store.GetRun(context.Background(), run.ID)
		if gErr == nil {
			run = updated
		}
		return StartRunResult{
			Run:             run,
			ContentMD:       res.ContentMD,
			ContentJSON:     res.ContentJSON,
			ToolMeta:        res.ToolMeta,
			Citations:       res.Citations,
			TokenUsage:      res.TokenUsage,
			ContextManifest: res.ContextManifest,
			SummaryText:     res.SummaryText,
			TimedOut:        false,
		}, nil
	case <-waitCtx.Done():
		updated, gErr := s.store.GetRun(context.Background(), run.ID)
		if gErr == nil {
			run = updated
		}
		return StartRunResult{
			Run:      run,
			TimedOut: true,
		}, nil
	}
}

func (s *RunService) executeRun(runCtx context.Context, active *activeHeadlessRun, runner Runner, req RunRequest) {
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
		uCtx, cancel := context.WithTimeout(context.Background(), dbTimeout)
		defer cancel()
		_ = s.store.UpdateRunStatus(uCtx, active.runID, status, errMsg)
	}

	if active.aborted.Load() || runCtx.Err() != nil {
		updateStatus(RunStatusAborted, "aborted")
		s.PublishRunEvent(active.runID, EventRunAborted, map[string]any{"run_id": active.runID, "reason": "aborted"})
		s.publishFinishedEvent(context.Background(), req, RunStatusAborted, "", "aborted")
		return
	}

	updateStatus(RunStatusRunning, "")
	s.PublishRunEvent(active.runID, EventRunStarted, map[string]any{
		"run_id":          active.runID,
		"conversation_id": active.convID,
		"engine":          req.Run.Engine,
		"model_alias":     req.ModelAlias,
		"mode":            req.Mode,
	})

	var streamedText strings.Builder
	emit := func(ev RunEvent) {
		if ev.Type == RunEventTextDelta && ev.Delta != "" {
			streamedText.WriteString(ev.Delta)
		}
		evType := string(ev.Type)
		if evType == "" {
			evType = EventStatus
		}
		s.PublishRunEvent(active.runID, evType, map[string]any{
			"run_id":       active.runID,
			"delta":        ev.Delta,
			"tool_call_id": ev.ToolCallID,
			"tool_name":    ev.ToolName,
			"payload":      ev.Payload,
		})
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
		res, err = runner.Run(runCtx, req, emit)
	}()

	if active.aborted.Load() || errors.Is(err, context.Canceled) || runCtx.Err() != nil {
		finalContent := res.ContentMD
		if finalContent == "" {
			finalContent = streamedText.String()
		}
		res.ContentMD = finalContent
		active.resMu.Lock()
		active.result = res
		active.runErr = context.Canceled
		active.resMu.Unlock()

		updateStatus(RunStatusAborted, "aborted")
		s.PublishRunEvent(active.runID, EventRunAborted, map[string]any{"run_id": active.runID, "reason": "aborted"})
		s.publishFinishedEvent(context.Background(), req, RunStatusAborted, "", "aborted")
		return
	}

	if err != nil {
		errMsg := err.Error()
		active.resMu.Lock()
		active.result = res
		active.runErr = err
		active.resMu.Unlock()

		updateStatus(RunStatusFailed, errMsg)
		s.PublishRunEvent(active.runID, EventRunFailed, map[string]any{"run_id": active.runID, "error": errMsg})
		s.publishFinishedEvent(context.Background(), req, RunStatusFailed, "", errMsg)
		return
	}

	if res.ContentMD == "" {
		res.ContentMD = streamedText.String()
	}
	active.resMu.Lock()
	active.result = res
	active.resMu.Unlock()

	metaPatch := map[string]any{
		"output_content_md": res.ContentMD,
	}
	if len(res.ToolMeta) > 0 && json.Valid(res.ToolMeta) {
		metaPatch["tool_meta"] = json.RawMessage(res.ToolMeta)
	}
	if len(res.Citations) > 0 && json.Valid(res.Citations) {
		metaPatch["citations"] = json.RawMessage(res.Citations)
	}
	if len(res.TokenUsage) > 0 && json.Valid(res.TokenUsage) {
		metaPatch["token_usage"] = json.RawMessage(res.TokenUsage)
	}

	uCtx, uCancel := context.WithTimeout(context.Background(), dbTimeout)
	_, _ = s.store.UpdateRunSync(uCtx, UpdateRunSyncInput{
		RunID:      active.runID,
		Status:     RunStatusCompleted,
		RunnerMeta: FormatJSON(metaPatch),
	})
	if len(res.ContextManifest) > 0 {
		_ = s.store.UpdateRunContextManifest(uCtx, active.runID, res.ContextManifest)
	}
	uCancel()

	summary := strings.TrimSpace(res.SummaryText)
	if summary == "" {
		summary = BuildDeterministicSummary("", req.UserMessage.ContentMD, res.ContentMD)
	}
	completedPayload := map[string]any{
		"run_id":     active.runID,
		"content_md": res.ContentMD,
	}
	if len(res.ContextManifest) > 0 {
		completedPayload["context_manifest"] = res.ContextManifest
	}
	s.PublishRunEvent(active.runID, EventRunCompleted, completedPayload)
	s.publishFinishedEvent(context.Background(), req, RunStatusCompleted, summary, "")
}

// GetRun retrieves an agent run by ID.
func (s *RunService) GetRun(ctx context.Context, runID string) (AgentRun, error) {
	if s == nil || s.store == nil {
		return AgentRun{}, fmt.Errorf("%w: agent run service unavailable", ErrInvalid)
	}
	return s.store.GetRun(ctx, strings.TrimSpace(runID))
}

// ListRuns lists agent runs matching filter.
func (s *RunService) ListRuns(ctx context.Context, filter ListRunsFilter) ([]AgentRun, error) {
	if s == nil || s.store == nil {
		return nil, fmt.Errorf("%w: agent run service unavailable", ErrInvalid)
	}
	return s.store.ListRunsByFilter(ctx, filter)
}

// CancelRun cancels a single agent run in-process (if active on this node) and ensures its
// persisted status transitions to `aborted`.
func (s *RunService) CancelRun(ctx context.Context, runID, reason string) (AgentRun, error) {
	if s == nil || s.store == nil {
		return AgentRun{}, fmt.Errorf("%w: agent run service unavailable", ErrInvalid)
	}
	runID = strings.TrimSpace(runID)
	if runID == "" {
		return AgentRun{}, fmt.Errorf("%w: run_id is required", ErrInvalid)
	}
	reason = defaultIfEmpty(strings.TrimSpace(reason), "aborted")

	existing, err := s.store.GetRun(ctx, runID)
	if err != nil {
		return AgentRun{}, err
	}

	s.mu.Lock()
	active := s.activeRuns[runID]
	if active != nil {
		active.aborted.Store(true)
	}
	s.mu.Unlock()

	if active != nil {
		active.cancel()
		s.waitRuns(ctx, []*activeHeadlessRun{active})
	}

	dbCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	transitioned, err := s.store.AbortRun(dbCtx, runID, reason)
	if err != nil {
		return AgentRun{}, err
	}
	updated, err := s.store.GetRun(dbCtx, runID)
	if err != nil {
		return existing, nil
	}
	if transitioned {
		s.PublishRunEvent(runID, EventRunAborted, map[string]any{
			"run_id": runID,
			"reason": reason,
		})
		s.publishFinishedEvent(dbCtx, RunRequest{
			OrgID:      updated.OrgID,
			SpaceID:    updated.SpaceID,
			Run:        updated,
			ModelAlias: updated.ModelAlias,
			Mode:       updated.Mode,
			Conversation: Conversation{
				ID:      updated.ConversationID,
				OrgID:   updated.OrgID,
				SpaceID: updated.SpaceID,
			},
		}, RunStatusAborted, "", reason)
	}
	return updated, nil
}

// KillSwitchAll cancels every active headless run for orgID (or all orgs if empty) and forces
// DB rows to aborted within <= 3s.
func (s *RunService) KillSwitchAll(ctx context.Context, orgID string) (KillSwitchResult, error) {
	started := time.Now()
	orgID = strings.TrimSpace(orgID)

	s.mu.Lock()
	var matched []*activeHeadlessRun
	for _, a := range s.activeRuns {
		if orgID == "" || a.orgID == orgID {
			a.aborted.Store(true)
			matched = append(matched, a)
		}
	}
	s.mu.Unlock()

	abortedSet := make(map[string]struct{}, len(matched))
	for _, a := range matched {
		abortedSet[a.runID] = struct{}{}
		a.cancel()
	}
	s.waitRuns(ctx, matched)

	if s.store != nil {
		dbCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		refs, err := s.store.AbortActiveRunsByOrg(dbCtx, orgID, "kill_switch")
		if err != nil {
			return KillSwitchResult{OrgID: orgID, ElapsedMs: time.Since(started).Milliseconds()}, err
		}
		for _, ref := range refs {
			abortedSet[ref.RunID] = struct{}{}
		}
	}

	abortedIDs := make([]string, 0, len(abortedSet))
	for id := range abortedSet {
		abortedIDs = append(abortedIDs, id)
		s.PublishRunEvent(id, EventKillSwitch, map[string]any{"org_id": orgID, "reason": "kill_switch"})
	}
	return KillSwitchResult{
		OrgID:         orgID,
		AbortedCount:  len(abortedIDs),
		AbortedRunIDs: abortedIDs,
		ElapsedMs:     time.Since(started).Milliseconds(),
	}, nil
}

// SyncExternalRun reconciles a checkpoint or terminal offline sync payload reported by an
// externally executing runner (e.g. desktop_local / edge-core sync_replayer).
// Enforces lease_epoch (returning ErrLeaseStale on mismatch) and idempotent final sync keyed
// by external_message_id.
func (s *RunService) SyncExternalRun(ctx context.Context, in SyncExternalRunInput) (SyncExternalRunResult, error) {
	if s == nil || s.store == nil {
		return SyncExternalRunResult{}, fmt.Errorf("%w: agent run service unavailable", ErrInvalid)
	}
	runID := strings.TrimSpace(in.RunID)
	if runID == "" {
		return SyncExternalRunResult{}, fmt.Errorf("%w: run_id is required", ErrInvalid)
	}
	phase := strings.ToLower(strings.TrimSpace(in.Phase))
	if phase != SyncPhaseCheckpoint && phase != SyncPhaseFinal {
		return SyncExternalRunResult{}, fmt.Errorf("%w: invalid sync phase %q (expected checkpoint or final)", ErrInvalid, in.Phase)
	}
	if in.LeaseEpoch <= 0 {
		return SyncExternalRunResult{}, fmt.Errorf("%w: lease_epoch must be >= 1", ErrInvalid)
	}
	if billing := strings.TrimSpace(in.BillingMode); billing != "" && !IsValidBillingMode(billing) {
		return SyncExternalRunResult{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, in.BillingMode)
	}

	run, err := s.store.GetRun(ctx, runID)
	if err != nil {
		return SyncExternalRunResult{}, err
	}

	expectedEpoch := extractRunLeaseEpoch(run.RunnerMeta)
	if in.LeaseEpoch != expectedEpoch {
		return SyncExternalRunResult{}, fmt.Errorf("%w: lease_epoch=%d does not match active lease_epoch=%d", ErrLeaseStale, in.LeaseEpoch, expectedEpoch)
	}

	if phase == SyncPhaseCheckpoint {
		if IsTerminalRunStatus(run.Status) {
			return SyncExternalRunResult{}, fmt.Errorf("%w: run %s already terminated with status %q", ErrLeaseStale, run.ID, run.Status)
		}
		status := defaultIfEmpty(strings.TrimSpace(in.Status), RunStatusRunning)
		if !IsValidRunStatus(status) || IsTerminalRunStatus(status) {
			return SyncExternalRunResult{}, fmt.Errorf("%w: invalid checkpoint status %q", ErrInvalid, status)
		}
		mergedMeta, err := mergeRunSyncMeta(run.RunnerMeta, in.RunnerMeta, expectedEpoch, phase, nil)
		if err != nil {
			return SyncExternalRunResult{}, err
		}
		updated, err := s.store.UpdateRunSync(ctx, UpdateRunSyncInput{
			RunID:             run.ID,
			Status:            status,
			Error:             strings.TrimSpace(in.Error),
			ExternalSessionID: strings.TrimSpace(in.ExternalSessionID),
			BillingMode:       strings.TrimSpace(in.BillingMode),
			RunnerMeta:        mergedMeta,
		})
		if err != nil {
			return SyncExternalRunResult{}, err
		}
		return SyncExternalRunResult{Run: updated}, nil
	}

	// Phase == "final"
	status := defaultIfEmpty(strings.TrimSpace(in.Status), RunStatusCompleted)
	if !IsTerminalRunStatus(status) {
		return SyncExternalRunResult{}, fmt.Errorf("%w: invalid final status %q (expected completed, failed, or aborted)", ErrInvalid, status)
	}
	if run.Status == RunStatusAborted && status != RunStatusAborted {
		return SyncExternalRunResult{}, fmt.Errorf("%w: run %s was aborted by server", ErrLeaseStale, run.ID)
	}

	extMsgID := strings.TrimSpace(in.ExternalMessageID)
	if extMsgID == "" {
		extMsgID = fmt.Sprintf("external-run:%s:final", run.ID)
	}

	// Idempotent deduplication check against persisted runner_meta.
	// Any non-matching final sync against an already-terminal run fails closed with ErrLeaseStale
	// so terminal status/output cannot be overwritten and byos_local usage is never double-counted.
	if IsTerminalRunStatus(run.Status) {
		var existingMeta map[string]any
		_ = json.Unmarshal(run.RunnerMeta, &existingMeta)
		if prevID, _ := existingMeta["final_external_message_id"].(string); prevID != "" && prevID == extMsgID {
			return SyncExternalRunResult{Run: run, Deduplicated: true}, nil
		}
		if synced, _ := existingMeta["final_synced"].(bool); synced && in.ExternalMessageID == "" {
			return SyncExternalRunResult{Run: run, Deduplicated: true}, nil
		}
		return SyncExternalRunResult{}, fmt.Errorf("%w: run %s is already in terminal status %q", ErrLeaseStale, run.ID, run.Status)
	}

	extras := map[string]any{
		"final_synced":              true,
		"final_external_message_id": extMsgID,
	}
	if in.ContentMD != "" {
		extras["output_content_md"] = in.ContentMD
	}
	if len(in.ContentJSON) > 0 && json.Valid(in.ContentJSON) {
		extras["content_json"] = json.RawMessage(in.ContentJSON)
	}
	if len(in.ToolMeta) > 0 && json.Valid(in.ToolMeta) {
		extras["tool_meta"] = json.RawMessage(in.ToolMeta)
	}
	if len(in.Citations) > 0 && json.Valid(in.Citations) {
		extras["citations"] = json.RawMessage(in.Citations)
	}
	if len(in.TokenUsage) > 0 && json.Valid(in.TokenUsage) {
		extras["token_usage"] = json.RawMessage(in.TokenUsage)
	}

	mergedMeta, err := mergeRunSyncMeta(run.RunnerMeta, in.RunnerMeta, expectedEpoch, phase, extras)
	if err != nil {
		return SyncExternalRunResult{}, err
	}

	updatedRun, err := s.store.UpdateRunSync(ctx, UpdateRunSyncInput{
		RunID:             run.ID,
		Status:            status,
		Error:             strings.TrimSpace(in.Error),
		ExternalSessionID: strings.TrimSpace(in.ExternalSessionID),
		BillingMode:       strings.TrimSpace(in.BillingMode),
		RunnerMeta:        mergedMeta,
	})
	if err != nil {
		return SyncExternalRunResult{}, err
	}

	summary := BuildDeterministicSummary("", "", in.ContentMD)
	switch status {
	case RunStatusCompleted:
		s.PublishRunEvent(run.ID, EventRunCompleted, map[string]any{
			"run_id":              run.ID,
			"content_md":          in.ContentMD,
			"external_message_id": extMsgID,
		})
	case RunStatusAborted:
		s.PublishRunEvent(run.ID, EventRunAborted, map[string]any{
			"run_id": run.ID,
			"reason": defaultIfEmpty(strings.TrimSpace(in.Error), "aborted"),
		})
	case RunStatusFailed:
		s.PublishRunEvent(run.ID, EventRunFailed, map[string]any{
			"run_id": run.ID,
			"error":  defaultIfEmpty(strings.TrimSpace(in.Error), "failed"),
		})
	}
	s.publishFinishedEvent(ctx, RunRequest{
		OrgID:      updatedRun.OrgID,
		SpaceID:    updatedRun.SpaceID,
		Run:        updatedRun,
		ModelAlias: updatedRun.ModelAlias,
		Mode:       updatedRun.Mode,
		Conversation: Conversation{
			ID:      updatedRun.ConversationID,
			OrgID:   updatedRun.OrgID,
			SpaceID: updatedRun.SpaceID,
		},
	}, status, summary, strings.TrimSpace(in.Error))

	return SyncExternalRunResult{
		Run:          updatedRun,
		Deduplicated: false,
	}, nil
}

// Close aborts all active headless runs on graceful daemon shutdown.
func (s *RunService) Close(ctx context.Context) error {
	if s == nil {
		return nil
	}
	_, err := s.KillSwitchAll(ctx, "")
	return err
}

func (s *RunService) isDesktopLocalAllowedInLocalOnly(engine, billingMode, nodeSlug string) bool {
	if billingMode == BillingModeLocalFree {
		return true
	}
	if s.registry != nil && s.registry.RemoteNodeSupportsLocalOnly(nodeSlug, engine, billingMode) {
		return true
	}
	return false
}

func (s *RunService) waitRuns(ctx context.Context, runs []*activeHeadlessRun) {
	if len(runs) == 0 {
		return
	}
	wait := s.killSwitchWait
	if wait <= 0 {
		wait = DefaultRunKillSwitchWait
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	for _, a := range runs {
		select {
		case <-a.done:
		case <-timer.C:
			a.lease.Release()
			return
		case <-ctx.Done():
			return
		}
	}
}

func (s *RunService) publishFinishedEvent(ctx context.Context, req RunRequest, status, summary, errMsg string) {
	if s == nil || s.bus == nil {
		return
	}
	spaceSeg := strings.TrimSpace(req.Conversation.SpaceSlug)
	if spaceSeg == "" {
		spaceSeg = strings.TrimSpace(req.SpaceID)
	}
	subjectURI := ""
	if spaceSeg != "" && req.Run.ID != "" {
		subjectURI = fmt.Sprintf("fdb://%s/agent/run/%s", spaceSeg, req.Run.ID)
	}
	payload := extsdk.AgentRunFinishedPayload{
		OrgID:          req.OrgID,
		SpaceID:        req.SpaceID,
		SpaceSlug:      req.Conversation.SpaceSlug,
		ConversationID: req.Conversation.ID,
		RunID:          req.Run.ID,
		Status:         status,
		Engine:         req.Run.Engine,
		Model:          req.ModelAlias,
		ModelAlias:     req.ModelAlias,
		Mode:           req.Mode,
		AgentProfileID: req.AgentProfileID,
		Summary:        summary,
		Error:          errMsg,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Source:      "fdbase://core/runtime/agent",
		Type:        extsdk.EventAgentRunFinished,
		OrgID:       req.OrgID,
		SpaceID:     req.SpaceID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}

func extractRunLeaseEpoch(runnerMeta json.RawMessage) int64 {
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

func mergeRunSyncMeta(existing, incoming json.RawMessage, leaseEpoch int64, phase string, extras map[string]any) (json.RawMessage, error) {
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
	for k, v := range extras {
		merged[k] = v
	}
	merged["lease_epoch"] = leaseEpoch
	merged["last_sync_phase"] = phase
	merged["last_sync_at"] = time.Now().UTC().Format(time.RFC3339Nano)
	return FormatJSON(merged), nil
}

type mirroredRunMeta struct{ convID, nodeSlug string }

// HandleExternalRunEvent validates a desktop_local mirrored stream frame against
// agent_runs ownership, publishes it to the per-run SSE broker, and optionally
// forwards it to a conversation event publisher when bound to a conversation.
func (s *RunService) HandleExternalRunEvent(runID, nodeSlug, kind string, seq int64, ev RunEvent, convPub func(convID, evType string, payload any)) {
	if s == nil || s.store == nil || strings.TrimSpace(runID) == "" {
		return
	}
	var info mirroredRunMeta
	if cached, ok := s.mirroredRuns.Load(runID); ok {
		info = cached.(mirroredRunMeta)
	} else {
		rCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		run, err := s.store.GetRun(rCtx, runID)
		cancel()
		if err != nil || run.ExecutionLocality != LocalityDesktopLocal {
			return
		}
		var meta struct {
			ComputeNodeSlug string `json:"compute_node_slug"`
		}
		_ = json.Unmarshal(run.RunnerMeta, &meta)
		info = mirroredRunMeta{convID: run.ConversationID, nodeSlug: strings.TrimSpace(meta.ComputeNodeSlug)}
		s.mirroredRuns.Store(runID, info)
	}
	if info.nodeSlug != "" && info.nodeSlug != nodeSlug {
		return
	}
	evType := string(ev.Type)
	if evType == "" {
		evType = EventStatus
	}
	payload := map[string]any{
		"run_id":       runID,
		"node_slug":    nodeSlug,
		"seq":          seq,
		"delta":        ev.Delta,
		"tool_call_id": ev.ToolCallID,
		"tool_name":    ev.ToolName,
		"payload":      ev.Payload,
	}
	s.PublishRunEvent(runID, evType, payload)
	if info.convID != "" && convPub != nil {
		convPub(info.convID, evType, payload)
	}
	switch kind {
	case "completed", "done", "failed", "error", "aborted":
		s.mirroredRuns.Delete(runID)
	}
}
