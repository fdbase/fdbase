package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	eventSourceWorkflows      = "fdbase/modules/workflows"
	defaultStepTimeout        = 5 * time.Minute
	defaultMaxWaveConcurrency = 8
	maxAllowedWaveConcurrency = 32
)

// ErrOutboundPaused is returned when outbound workflow actions or scheduled triggers are fenced after restore.
var ErrOutboundPaused = errors.New("workflows: outbound paused by restore fence")

// OutboundPauseChecker reports whether outbound workflow side-effects are paused by a restore safety fence.
type OutboundPauseChecker func(ctx context.Context) (paused bool, reason string)

// StepContext provides read-only execution metadata for an ActionExecutor step invocation.
type StepContext struct {
	OrgID                 string                     `json:"org_id"`
	SpaceID               string                     `json:"space_id"`
	SpaceSlug             string                     `json:"space_slug,omitempty"`
	WorkflowID            string                     `json:"workflow_id"`
	WorkflowName          string                     `json:"workflow_name"`
	RunID                 string                     `json:"run_id"`
	StepIndex             int                        `json:"step_index"`
	StepID                string                     `json:"step_id,omitempty"`
	StepName              string                     `json:"step_name,omitempty"`
	NodeID                string                     `json:"node_id,omitempty"`
	IterationIndex        int                        `json:"iteration_index,omitempty"`
	RunAsServicePrincipal bool                       `json:"run_as_service_principal"`
	Depth                 int                        `json:"depth"`
	TriggerEvent          json.RawMessage            `json:"trigger_event,omitempty"`
	PreviousOutputs       map[string]json.RawMessage `json:"previous_outputs,omitempty"`
	Vars                  map[string]any             `json:"vars,omitempty"`
	LoopItem              any                        `json:"loop_item,omitempty"`
	LoopIndex             *int                       `json:"loop_index,omitempty"`
}

// ApprovalCreateRequest carries the approval gate details passed to ActionExecutor.CreateApproval.
type ApprovalCreateRequest struct {
	OrgID          string          `json:"org_id"`
	SpaceID        string          `json:"space_id"`
	SpaceSlug      string          `json:"space_slug,omitempty"`
	WorkflowID     string          `json:"workflow_id"`
	RunID          string          `json:"run_id"`
	StepIndex      int             `json:"step_index"`
	Title          string          `json:"title"`
	Summary        string          `json:"summary"`
	ContextSummary json.RawMessage `json:"context_summary"`
	Payload        json.RawMessage `json:"payload"`
}

// ActionExecutor decouples mod-workflows from core domains (approvals, tables, channels, agent harness).
// Concrete implementations are wired at composition time in cmd/fdbased with zero cross-module imports.
type ActionExecutor interface {
	Notify(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	HTTPWebhook(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	TableUpsert(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	CreateApproval(ctx context.Context, sc StepContext, req ApprovalCreateRequest) (approvalID string, output json.RawMessage, err error)
	AgentPrompt(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
}

// KBSearchExecutor is an optional extension interface that an ActionExecutor may implement
// to back `kb_search` workflow steps with hybrid FTS+vector search from the kernel KB service.
type KBSearchExecutor interface {
	KBSearch(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
}

// ActionExecutorFuncs is a convenient functional adapter implementing ActionExecutor and KBSearchExecutor.
// Any nil handler falls back to a safe deterministic no-op stub so composition roots
// only need to wire the capabilities they enable.
type ActionExecutorFuncs struct {
	NotifyFunc         func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	HTTPWebhookFunc    func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	TableUpsertFunc    func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	CreateApprovalFunc func(ctx context.Context, sc StepContext, req ApprovalCreateRequest) (string, json.RawMessage, error)
	AgentPromptFunc    func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
	KBSearchFunc       func(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error)
}

func (f ActionExecutorFuncs) Notify(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.NotifyFunc != nil {
		return f.NotifyFunc(ctx, sc, config)
	}
	return json.RawMessage(`{"delivered":true,"mode":"noop"}`), nil
}

func (f ActionExecutorFuncs) HTTPWebhook(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.HTTPWebhookFunc != nil {
		return f.HTTPWebhookFunc(ctx, sc, config)
	}
	return json.RawMessage(`{"dispatched":true,"mode":"noop"}`), nil
}

func (f ActionExecutorFuncs) TableUpsert(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.TableUpsertFunc != nil {
		return f.TableUpsertFunc(ctx, sc, config)
	}
	return json.RawMessage(`{"upserted":true,"mode":"noop"}`), nil
}

func (f ActionExecutorFuncs) CreateApproval(ctx context.Context, sc StepContext, req ApprovalCreateRequest) (string, json.RawMessage, error) {
	if f.CreateApprovalFunc != nil {
		return f.CreateApprovalFunc(ctx, sc, req)
	}
	id := uuid.NewString()
	out, _ := json.Marshal(map[string]any{
		"approval_id": id,
		"mode":        "stub",
	})
	return id, out, nil
}

func (f ActionExecutorFuncs) AgentPrompt(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.AgentPromptFunc != nil {
		return f.AgentPromptFunc(ctx, sc, config)
	}
	return json.RawMessage(`{"completed":true,"mode":"noop"}`), nil
}

func (f ActionExecutorFuncs) KBSearch(ctx context.Context, sc StepContext, config json.RawMessage) (json.RawMessage, error) {
	if f.KBSearchFunc != nil {
		return f.KBSearchFunc(ctx, sc, config)
	}
	return nil, nil
}

// Service implements mod-workflows CRUD, holiday calendars, sequential state machine execution,
// 3 anti-storm guardrails (depth<=3, dedupe_window, digest_by_user), and 0-RAM approval_gate suspension/resume.
type Service struct {
	pool            *pgxpool.Pool
	executor        ActionExecutor
	v2Executor      V2NodeExecutor
	bus             drivers.EventBus
	vault           *crypto.Vault
	digest          *DigestBuffer
	nowFn              func() time.Time
	leaseOwner         string
	leaseTTL           atomic.Int64
	leaseHeartbeat     atomic.Int64
	stepTimeout        atomic.Int64
	maxWaveConcurrency atomic.Int32
	getWorkflowHook    func(ctx context.Context, id string) (Workflow, error)

	chunkMu              sync.RWMutex
	chunkIndex           contracts.ChunkIndexStore
	chunkIndexSet        bool
	kbHitACLFilter       func(ctx context.Context, spaceID string, allowedPrincipals []string, hits []contracts.ChunkSearchHit) ([]contracts.ChunkSearchHit, error)
	outboundPauseChecker OutboundPauseChecker
}

// SetKBHitACLFilter attaches an optional L2 ACL filter callback (backed by mod-kb's SearchService)
// so fallback workflow kb_search steps enforce VFS PathACL without cross-module SQL penetration.
func (s *Service) SetKBHitACLFilter(fn func(ctx context.Context, spaceID string, allowedPrincipals []string, hits []contracts.ChunkSearchHit) ([]contracts.ChunkSearchHit, error)) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.kbHitACLFilter = fn
	s.chunkMu.Unlock()
}

func (s *Service) resolveKBHitACLFilter() func(ctx context.Context, spaceID string, allowedPrincipals []string, hits []contracts.ChunkSearchHit) ([]contracts.ChunkSearchHit, error) {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	fn := s.kbHitACLFilter
	s.chunkMu.RUnlock()
	return fn
}

// SetOutboundPauseChecker installs (or clears when nil) a post-restore outbound safety fence checker.
func (s *Service) SetOutboundPauseChecker(fn OutboundPauseChecker) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.outboundPauseChecker = fn
	s.chunkMu.Unlock()
}

func (s *Service) checkOutboundPaused(ctx context.Context) error {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	fn := s.outboundPauseChecker
	s.chunkMu.RUnlock()
	if fn == nil {
		return nil
	}
	if paused, reason := fn(ctx); paused {
		reason = strings.TrimSpace(reason)
		slog.Warn("workflow outbound action blocked by restore fence", "reason", reason)
		if reason != "" {
			return fmt.Errorf("%w: %s", ErrOutboundPaused, reason)
		}
		return ErrOutboundPaused
	}
	return nil
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend for kb_search steps.
func (s *Service) SetChunkIndex(store contracts.ChunkIndexStore) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.chunkIndex = store
	s.chunkIndexSet = true
	s.chunkMu.Unlock()
}

func (s *Service) resolveChunkIndex() contracts.ChunkIndexStore {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	ci := s.chunkIndex
	s.chunkMu.RUnlock()
	return ci
}

// NewService constructs a workflows Service. If executor is nil, ActionExecutorFuncs{} is used.
func NewService(pool *pgxpool.Pool, executor ActionExecutor, bus drivers.EventBus) *Service {
	if executor == nil {
		executor = ActionExecutorFuncs{}
	}
	s := &Service{
		pool:       pool,
		executor:   executor,
		bus:        bus,
		digest:     NewDigestBuffer(5 * time.Minute),
		nowFn:      func() time.Time { return time.Now().UTC() },
		leaseOwner: "wf-node-" + uuid.NewString()[:8],
	}
	if v2, ok := executor.(V2NodeExecutor); ok {
		s.v2Executor = v2
	}
	s.stepTimeout.Store(int64(defaultStepTimeout))
	s.maxWaveConcurrency.Store(defaultMaxWaveConcurrency)
	s.leaseTTL.Store(int64(defaultRunLeaseTTL))
	s.leaseHeartbeat.Store(int64(defaultRunLeaseHeartbeat))
	return s
}

// SetRunLeaseTiming configures the DAG run lease TTL and background heartbeat cadence (primarily for tests).
func (s *Service) SetRunLeaseTiming(ttl, heartbeat time.Duration) {
	if s == nil {
		return
	}
	if ttl > 0 {
		s.leaseTTL.Store(int64(ttl))
	}
	if heartbeat > 0 {
		s.leaseHeartbeat.Store(int64(heartbeat))
	}
}

func (s *Service) runLeaseTTL() time.Duration {
	if s != nil {
		if v := s.leaseTTL.Load(); v > 0 {
			return time.Duration(v)
		}
	}
	return defaultRunLeaseTTL
}

func (s *Service) runLeaseHeartbeat() time.Duration {
	if s != nil {
		if v := s.leaseHeartbeat.Load(); v > 0 {
			return time.Duration(v)
		}
	}
	return defaultRunLeaseHeartbeat
}

// SetV2Executor attaches an optional V2NodeExecutor for tool, LLM direct, and HTTP v2 nodes.
func (s *Service) SetV2Executor(exec V2NodeExecutor) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.v2Executor = exec
	s.chunkMu.Unlock()
}

func (s *Service) resolveV2Executor() V2NodeExecutor {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	v2 := s.v2Executor
	s.chunkMu.RUnlock()
	if v2 != nil {
		return v2
	}
	if exec, ok := s.executor.(V2NodeExecutor); ok {
		return exec
	}
	return nil
}

// SetMaxWaveConcurrency configures the maximum number of concurrent goroutines
// permitted within a single opt-in DAG wave. Values <= 0 reset to default (8);
// values above 32 are clamped to 32.
func (s *Service) SetMaxWaveConcurrency(n int) {
	if s == nil {
		return
	}
	if n <= 0 {
		n = defaultMaxWaveConcurrency
	}
	if n > maxAllowedWaveConcurrency {
		n = maxAllowedWaveConcurrency
	}
	s.maxWaveConcurrency.Store(int32(n))
}

func (s *Service) resolveMaxWaveConcurrency() int {
	if s == nil {
		return defaultMaxWaveConcurrency
	}
	if n := int(s.maxWaveConcurrency.Load()); n > 0 {
		return n
	}
	return defaultMaxWaveConcurrency
}

// SetStepTimeout configures the maximum duration allowed for a single workflow step executor
// invocation before canceling its context. Non-positive values reset to defaultStepTimeout (5m).
func (s *Service) SetStepTimeout(d time.Duration) {
	if s == nil {
		return
	}
	if d <= 0 {
		d = defaultStepTimeout
	}
	s.stepTimeout.Store(int64(d))
}

func (s *Service) withStepTimeout(ctx context.Context) (context.Context, context.CancelFunc, time.Duration) {
	timeout := defaultStepTimeout
	if s != nil {
		if d := time.Duration(s.stepTimeout.Load()); d > 0 {
			timeout = d
		}
	}
	stepCtx, cancel := context.WithTimeout(ctx, timeout)
	return stepCtx, cancel, timeout
}

// Digest exposes the built-in anti-storm guardrail #3 (`digest_by_user`) buffer.
func (s *Service) Digest() *DigestBuffer {
	if s == nil {
		return nil
	}
	return s.digest
}

// FlushDigests drains either expired or all recipient buckets from the DigestBuffer
// and dispatches each merged DigestCard as a single notification via ActionExecutor.Notify.
func (s *Service) FlushDigests(ctx context.Context, onlyExpired bool) ([]DigestCard, error) {
	if s == nil || s.digest == nil {
		return []DigestCard{}, nil
	}
	if pauseErr := s.checkOutboundPaused(ctx); pauseErr != nil {
		return nil, pauseErr
	}
	var cards []DigestCard
	if onlyExpired {
		cards = s.digest.FlushExpired(s.now())
	} else {
		cards = s.digest.FlushAll()
	}
	if len(cards) == 0 {
		return []DigestCard{}, nil
	}

	var firstErr error
	for _, card := range cards {
		payload, err := json.Marshal(map[string]any{
			"recipient":    card.Recipient,
			"digest":       true,
			"count":        card.Count,
			"title":        card.Title,
			"summary":      card.Summary,
			"items":        card.Items,
			"window_start": card.WindowStart,
			"window_end":   card.WindowEnd,
		})
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if s.executor != nil {
			if _, err := s.executor.Notify(ctx, StepContext{
				RunAsServicePrincipal: true,
				StepName:              "digest_flush",
			}, payload); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	}
	return cards, firstErr
}

func (s *Service) now() time.Time {
	if s != nil && s.nowFn != nil {
		return s.nowFn().UTC()
	}
	return time.Now().UTC()
}

// HandleDomainEvent processes subscribed CloudEvents v1.0 domain events:
//   - approval.decided -> wakes any workflow run suspended at an approval_gate
//   - vfs.file.upserted / base.record.upserted -> triggers matching event-driven workflows
func (s *Service) HandleDomainEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if s == nil || evt == nil {
		return nil
	}

	switch evt.Type {
	case extsdk.EventApprovalDecided:
		var payload struct {
			ApprovalID string `json:"approval_id"`
			Status     string `json:"status"`
			Decision   string `json:"decision"`
		}
		if len(evt.Data) > 0 {
			_ = json.Unmarshal(evt.Data, &payload)
		}
		approvalID := strings.TrimSpace(payload.ApprovalID)
		decision := strings.TrimSpace(payload.Decision)
		if decision == "" {
			decision = strings.TrimSpace(payload.Status)
		}
		if approvalID == "" || decision == "" {
			return nil
		}
		_, err := s.ResumeFromApproval(ctx, approvalID, decision)
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrRunNotWaiting) {
			// Approval does not belong to a suspended workflow_gate; safely ignore.
			return nil
		}
		return err

	case extsdk.EventVFSFileUpserted, "vfs.entry.moved",
		extsdk.EventBaseRecordUpserted,
		extsdk.EventKBSourceIndexed,
		extsdk.EventKBDocDraftCreated,
		extsdk.EventKBDocReviewRequested,
		extsdk.EventKBDocPublished,
		extsdk.EventKBDocDeprecated,
		extsdk.EventKBDocACLChanged,
		extsdk.EventKBDocReviewDue,
		extsdk.EventKBDocReviewOverdue,
		extsdk.EventKBGapDetected,
		extsdk.EventAgentRunFinished,
		"ext.meetings.ingested", "ext.meetings.enhanced", "ext.meetings.action_item.updated":
		spaceID := strings.TrimSpace(evt.SpaceID)
		if spaceID == "" {
			spaceID = extractStringField(evt.Data, "space_id")
		}
		if spaceID == "" {
			return nil
		}
		wfs, err := s.ListWorkflows(ctx, ListWorkflowsFilter{
			SpaceID:     spaceID,
			TriggerType: TriggerEvent,
			EnabledOnly: true,
		})
		if err != nil {
			return err
		}

		eventDepth := extractIntField(evt.Data, "depth") + 1
		dedupeKey := extractStringField(evt.Data, "dedupe_key")
		if dedupeKey == "" && evt.ID != "" {
			dedupeKey = evt.ID
		}

		for _, wf := range wfs {
			expectedType := extractStringField(wf.TriggerConfig, "event_type")
			if expectedType != "" && !extsdk.MatchEventPattern(expectedType, evt.Type) {
				continue
			}
			if !matchTriggerFilters(wf.TriggerConfig, evt.Data) {
				continue
			}
			_, err := s.TriggerRun(ctx, wf.ID, TriggerRunInput{
				Depth:        eventDepth,
				DedupeKey:    dedupeKey,
				TriggerEvent: evt.Data,
			})
			if errors.Is(err, ErrMaxDepthExceeded) || errors.Is(err, ErrWorkflowDisabled) {
				continue
			}
			if err != nil {
				return err
			}
		}
		return nil
	}

	return nil
}
