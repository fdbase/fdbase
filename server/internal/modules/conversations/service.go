package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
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
	// DefaultKillSwitchWait bounds how long KillSwitchAll waits for in-flight runners to unwind
	// before forcing database state to aborted, keeping total SLA well under <= 3s.
	DefaultKillSwitchWait = 2500 * time.Millisecond
)

// ServiceOption configures optional Service behavior.
type ServiceOption func(*Service)

// WithOwnerNode sets the owner_node identifier recorded on agent_runs.
func WithOwnerNode(node string) ServiceOption {
	return func(s *Service) {
		if n := strings.TrimSpace(node); n != "" {
			s.ownerNode = n
		}
	}
}

// WithRunMemoryWeightMB overrides the memory admission weight (in MiB) acquired per agent run.
// When <= 0, admission's default weight for memory.KindPi is used.
func WithRunMemoryWeightMB(weightMB int) ServiceOption {
	return func(s *Service) {
		if weightMB > 0 {
			s.runMemoryWeightMB = weightMB
		}
	}
}

// WithKillSwitchWait overrides the wait deadline used by AbortConversation and KillSwitchAll.
func WithKillSwitchWait(d time.Duration) ServiceOption {
	return func(s *Service) {
		if d > 0 && d <= 3*time.Second {
			s.killSwitchWait = d
		}
	}
}

// WithEventBus attaches an optional CloudEvents EventBus for publishing canonical
// conv.message.created, conv.channel.created, and agent.run.finished domain events.
func WithEventBus(bus drivers.EventBus) ServiceOption {
	return func(s *Service) {
		s.bus = bus
	}
}

// WithEventEmitter configures an optional domain event emitter callback for
// unified events such as conv.channel.created.
func WithEventEmitter(fn DomainEventEmitter) ServiceOption {
	return func(s *Service) {
		if fn != nil {
			s.eventEmitter = fn
		}
	}
}

type activeRun struct {
	runID   string
	convID  string
	orgID   string
	cancel  context.CancelFunc
	done    chan struct{}
	lease   *memory.Lease
	aborted atomic.Bool
}

// Service orchestrates unified conversations, append-only messages, memory-admitted
// asynchronous agent runs, SSE broadcasting, per-conversation abort, and global Kill Switch.
type Service struct {
	store             Store
	hub               *Hub
	bus               drivers.EventBus
	admission         *memory.Admission
	runner            Runner
	ownerNode         string
	runMemoryWeightMB int
	killSwitchWait    time.Duration
	eventEmitter      DomainEventEmitter

	mu         sync.Mutex
	activeRuns map[string]*activeRun
}

// NewService constructs a conversations Service.
// If hub is nil, a default 256 KB Hub is created.
// If admission is nil, a default host-aware memory.Admission is created.
func NewService(store Store, hub *Hub, admission *memory.Admission, runner Runner, opts ...ServiceOption) *Service {
	if hub == nil {
		hub = NewHub(DefaultReplayBufferBytes)
	}
	if admission == nil {
		admission = memory.NewAdmission(memory.Config{})
	}
	host, _ := os.Hostname()
	if host == "" {
		host = "local"
	}

	s := &Service{
		store:          store,
		hub:            hub,
		admission:      admission,
		runner:         runner,
		ownerNode:      host,
		killSwitchWait: DefaultKillSwitchWait,
		activeRuns:     make(map[string]*activeRun),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	return s
}

// Hub returns the underlying SSE broadcast hub.
func (s *Service) Hub() *Hub {
	return s.hub
}

// Store returns the underlying persistence store.
func (s *Service) Store() Store {
	return s.store
}

// Admission returns the memory admission controller guarding agent runs.
func (s *Service) Admission() *memory.Admission {
	return s.admission
}

// CreateConversation delegates conversation creation to the store and emits
// `conv.channel.created` for newly created topic channels.
func (s *Service) CreateConversation(ctx context.Context, in CreateConversationInput) (Conversation, error) {
	conv, err := s.store.CreateConversation(ctx, in)
	if err != nil {
		return Conversation{}, err
	}
	if conv.Kind == KindChannel {
		s.emitChannelCreated(ctx, conv)
	}
	return conv, nil
}

func (s *Service) emitChannelCreated(ctx context.Context, conv Conversation) {
	spaceSeg := strings.TrimSpace(conv.SpaceSlug)
	if spaceSeg == "" {
		spaceSeg = strings.TrimSpace(conv.SpaceID)
	}
	var subjectURI string
	if spaceSeg != "" && conv.ID != "" {
		subjectURI = fmt.Sprintf("fdb://%s/conversations/conversation/%s", spaceSeg, conv.ID)
	}
	payload := map[string]any{
		"conversation_id": conv.ID,
		"org_id":          conv.OrgID,
		"space_id":        conv.SpaceID,
		"space_slug":      conv.SpaceSlug,
		"group_id":        conv.GroupID,
		"slug":            conv.Slug,
		"title":           conv.Title,
		"kind":            conv.Kind,
		"mode":            conv.Mode,
		"visibility":      conv.Visibility,
		"posting_policy":  conv.PostingPolicy,
		"owner_id":        conv.OwnerID,
		"created_at":      conv.CreatedAt,
	}
	if s.hub != nil {
		s.hub.Publish(conv.ID, EventDomainChannelCreated, payload)
	}
	if s.bus != nil {
		if raw, err := json.Marshal(payload); err == nil {
			_ = s.bus.Publish(ctx, drivers.Event{
				SpecVersion: drivers.CloudEventsSpecVersion,
				ID:          uuid.NewString(),
				Source:      "fdbase://core/conversations",
				Type:        EventDomainChannelCreated,
				OrgID:       conv.OrgID,
				SpaceID:     conv.SpaceID,
				SubjectURI:  subjectURI,
				Time:        time.Now().UTC(),
				Data:        raw,
			})
		}
	}
	if s.eventEmitter != nil {
		s.eventEmitter(ctx, EventDomainChannelCreated, conv.OrgID, conv.SpaceID, subjectURI, payload)
	}
}

// EnsureExternalThreadConversation atomically reuses an existing channel thread conversation
// keyed by (space_id, source_driver, external_thread_key) or creates a new one if absent.
func (s *Service) EnsureExternalThreadConversation(ctx context.Context, in CreateConversationInput) (Conversation, error) {
	if es, ok := s.store.(ExternalThreadStore); ok {
		return es.EnsureExternalThreadConversation(ctx, in)
	}
	return s.store.CreateConversation(ctx, in)
}

// ListConversations delegates filtered listing to the store.
func (s *Service) ListConversations(ctx context.Context, filter ListConversationsFilter) ([]Conversation, error) {
	return s.store.ListConversations(ctx, filter)
}

// GetConversation fetches a single conversation by ID.
func (s *Service) GetConversation(ctx context.Context, id string) (Conversation, error) {
	return s.store.GetConversation(ctx, id)
}

// UpdateConversationTitle renames a conversation.
func (s *Service) UpdateConversationTitle(ctx context.Context, id, title string) (Conversation, error) {
	return s.store.UpdateConversationTitle(ctx, id, title)
}

// UpdateConversation partially updates conversation title, pinned flag, and/or policy JSON.
func (s *Service) UpdateConversation(ctx context.Context, id string, in UpdateConversationInput) (Conversation, error) {
	if ms, ok := s.store.(ConversationMetaStore); ok {
		return ms.UpdateConversation(ctx, id, in)
	}
	if in.Title != nil {
		return s.store.UpdateConversationTitle(ctx, id, *in.Title)
	}
	return s.store.GetConversation(ctx, id)
}

// UpdateConversationMemory updates conversations.memory_md and increments memory_version.
func (s *Service) UpdateConversationMemory(ctx context.Context, id, memoryMD string) (Conversation, error) {
	if ms, ok := s.store.(ConversationMetaStore); ok {
		return ms.UpdateConversationMemory(ctx, id, memoryMD)
	}
	conv, err := s.store.GetConversation(ctx, id)
	if err != nil {
		return Conversation{}, err
	}
	conv.MemoryMD = memoryMD
	conv.MemoryVersion++
	return conv, nil
}

// CompactConversation explicitly compacts older conversation turns into summary_text,
// persists the compacted summary, and emits an EventContextCompacted SSE notification.
func (s *Service) CompactConversation(ctx context.Context, id string) (CompactConversationResult, error) {
	conv, err := s.store.GetConversation(ctx, id)
	if err != nil {
		return CompactConversationResult{}, err
	}
	msgs, err := s.store.ListMessages(ctx, conv.ID, 0, 200)
	if err != nil {
		return CompactConversationResult{}, err
	}
	budget := ResolveContextBudgetTokens(conv.Policy, nil)
	outcome := CompactHistoryMessages(msgs, conv.SummaryText, budget/2, DefaultKeepRecentMessages, true)
	if outcome.Compacted && outcome.SummaryText != "" {
		if err := s.store.UpdateConversationSummary(ctx, conv.ID, outcome.SummaryText); err != nil {
			return CompactConversationResult{}, err
		}
		s.hub.Publish(conv.ID, EventContextCompacted, map[string]any{
			"conversation_id":         conv.ID,
			"compacted_messages":      outcome.CompactedMessages,
			"kept_messages":           len(outcome.KeptMessages),
			"estimated_tokens_before": outcome.EstimatedTokensBefore,
			"estimated_tokens_after":  outcome.EstimatedTokensAfter,
		})
	}
	return CompactConversationResult{
		ConversationID:        conv.ID,
		Compacted:             outcome.Compacted,
		CompactedMessages:     outcome.CompactedMessages,
		KeptMessages:          len(outcome.KeptMessages),
		EstimatedTokensBefore: outcome.EstimatedTokensBefore,
		EstimatedTokensAfter:  outcome.EstimatedTokensAfter,
		SummaryText:           outcome.SummaryText,
	}, nil
}

// UpdateConversationSummary updates a conversation's persisted summary_text.
func (s *Service) UpdateConversationSummary(ctx context.Context, id, summaryText string) error {
	return s.store.UpdateConversationSummary(ctx, id, summaryText)
}

// DeleteConversation aborts any active runs for the conversation and deletes it from the store.
func (s *Service) DeleteConversation(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return fmt.Errorf("%w: conversation_id is required", ErrInvalid)
	}
	_ = s.AbortConversation(ctx, id)
	return s.store.DeleteConversation(ctx, id)
}

// ListMessages fetches paginated append-only messages ordered by seq ASC.
func (s *Service) ListMessages(ctx context.Context, convID string, afterSeq int64, limit int) ([]Message, error) {
	return s.store.ListMessages(ctx, convID, afterSeq, limit)
}

// ListRuns fetches agent runs for convID ordered by started_at DESC.
func (s *Service) ListRuns(ctx context.Context, convID string) ([]AgentRun, error) {
	return s.store.ListRuns(ctx, convID)
}

// ListParticipants fetches all participants of convID.
func (s *Service) ListParticipants(ctx context.Context, convID string) ([]Participant, error) {
	return s.store.ListParticipants(ctx, convID)
}

// GetParticipantByID fetches a single participant by UUID.
func (s *Service) GetParticipantByID(ctx context.Context, id string) (Participant, error) {
	if ps, ok := s.store.(ParticipantStore); ok {
		return ps.GetParticipantByID(ctx, id)
	}
	return Participant{}, ErrNotFound
}

// GetUserParticipant returns the user's participant record in convID if present.
func (s *Service) GetUserParticipant(ctx context.Context, convID, userID string) (Participant, bool, error) {
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return Participant{}, false, nil
	}
	if ps, ok := s.store.(ParticipantStore); ok {
		p, err := ps.GetParticipantBySubject(ctx, convID, SubjectUser, userID)
		if errors.Is(err, ErrNotFound) {
			return Participant{}, false, nil
		}
		if err != nil {
			return Participant{}, false, err
		}
		return p, true, nil
	}
	parts, err := s.store.ListParticipants(ctx, convID)
	if err != nil {
		return Participant{}, false, err
	}
	for _, p := range parts {
		if p.SubjectType == SubjectUser && p.SubjectID == userID {
			return p, true, nil
		}
	}
	return Participant{}, false, nil
}

// UpsertParticipant adds or reactivates a participant in a conversation.
func (s *Service) UpsertParticipant(ctx context.Context, in UpsertParticipantInput) (Participant, error) {
	if ps, ok := s.store.(ParticipantStore); ok {
		return ps.UpsertParticipant(ctx, in)
	}
	return Participant{}, fmt.Errorf("%w: participant management requires PostgreSQL store", ErrInvalid)
}

// UpdateParticipant updates role, status, or notification_level on a participant row.
func (s *Service) UpdateParticipant(ctx context.Context, id string, in UpdateParticipantInput) (Participant, error) {
	if ps, ok := s.store.(ParticipantStore); ok {
		return ps.UpdateParticipant(ctx, id, in)
	}
	return Participant{}, fmt.Errorf("%w: participant management requires PostgreSQL store", ErrInvalid)
}

// RemoveParticipant soft-removes a participant (status='left', left_at=now()).
func (s *Service) RemoveParticipant(ctx context.Context, id string) error {
	if ps, ok := s.store.(ParticipantStore); ok {
		return ps.RemoveParticipant(ctx, id)
	}
	return fmt.Errorf("%w: participant management requires PostgreSQL store", ErrInvalid)
}

// LeaveConversation marks the given user's membership as left in convID.
func (s *Service) LeaveConversation(ctx context.Context, convID, userID string) error {
	if ps, ok := s.store.(ParticipantStore); ok {
		return ps.LeaveConversation(ctx, convID, userID)
	}
	return fmt.Errorf("%w: participant management requires PostgreSQL store", ErrInvalid)
}

// CreateConversationGroup creates a sidebar channel group inside a space.
func (s *Service) CreateConversationGroup(ctx context.Context, in CreateConversationGroupInput) (ConversationGroup, error) {
	if gs, ok := s.store.(ChannelGroupStore); ok {
		return gs.CreateConversationGroup(ctx, in)
	}
	return ConversationGroup{}, fmt.Errorf("%w: channel groups require PostgreSQL store", ErrInvalid)
}

// ListConversationGroups lists channel groups for a space ordered by sort_order ASC.
func (s *Service) ListConversationGroups(ctx context.Context, orgID, spaceID string) ([]ConversationGroup, error) {
	if gs, ok := s.store.(ChannelGroupStore); ok {
		return gs.ListConversationGroups(ctx, orgID, spaceID)
	}
	return []ConversationGroup{}, nil
}

// GetConversationGroup fetches a single channel group by ID.
func (s *Service) GetConversationGroup(ctx context.Context, id string) (ConversationGroup, error) {
	if gs, ok := s.store.(ChannelGroupStore); ok {
		return gs.GetConversationGroup(ctx, id)
	}
	return ConversationGroup{}, ErrNotFound
}

// UpdateConversationGroup partially updates a channel group.
func (s *Service) UpdateConversationGroup(ctx context.Context, id string, in UpdateConversationGroupInput) (ConversationGroup, error) {
	if gs, ok := s.store.(ChannelGroupStore); ok {
		return gs.UpdateConversationGroup(ctx, id, in)
	}
	return ConversationGroup{}, fmt.Errorf("%w: channel groups require PostgreSQL store", ErrInvalid)
}

// DeleteConversationGroup deletes a channel group (channels have group_id set to NULL).
func (s *Service) DeleteConversationGroup(ctx context.Context, id string) error {
	if gs, ok := s.store.(ChannelGroupStore); ok {
		return gs.DeleteConversationGroup(ctx, id)
	}
	return fmt.Errorf("%w: channel groups require PostgreSQL store", ErrInvalid)
}

// MarkConversationRead atomically advances userID's read cursor via GREATEST(last_read_seq, seq).
func (s *Service) MarkConversationRead(ctx context.Context, convID, userID string, seq int64) (MarkReadResult, error) {
	if rs, ok := s.store.(ReadCursorStore); ok {
		return rs.MarkConversationRead(ctx, convID, userID, seq)
	}
	return MarkReadResult{}, fmt.Errorf("%w: read cursors require PostgreSQL store", ErrInvalid)
}

// GetUnreadSummary returns aggregated unread message and mention counts across accessible conversations.
func (s *Service) GetUnreadSummary(ctx context.Context, filter UnreadSummaryFilter) (UnreadSummary, error) {
	if rs, ok := s.store.(ReadCursorStore); ok {
		return rs.GetUnreadSummary(ctx, filter)
	}
	return UnreadSummary{Items: []ConversationUnreadItem{}}, nil
}

// EnrichConversationForViewer populates unread_count, unread_mentions_count, my_role,
// notification_level, and member_count for a single conversation view.
func (s *Service) EnrichConversationForViewer(ctx context.Context, conv Conversation, viewerUserID string) (Conversation, error) {
	if rs, ok := s.store.(ReadCursorStore); ok {
		return rs.EnrichConversationForViewer(ctx, conv, viewerUserID)
	}
	return conv, nil
}

// GetRun fetches an agent run by ID.
func (s *Service) GetRun(ctx context.Context, runID string) (AgentRun, error) {
	return s.store.GetRun(ctx, strings.TrimSpace(runID))
}

// Subscribe attaches an SSE subscriber to convID with Last-Event-ID replay.
func (s *Service) Subscribe(convID, userID string, lastEventID int64) ([]StreamEvent, <-chan StreamEvent, func()) {
	return s.hub.Subscribe(convID, lastEventID, WithUserID(userID))
}

// ServeSSE serves the HTTP SSE stream for convID bound to userID.
func (s *Service) ServeSSE(w http.ResponseWriter, r *http.Request, convID, userID string) {
	s.hub.ServeSSE(w, r, convID, userID)
}

// BroadcastAuthRevoked immediately disconnects all active SSE connections for userID.
func (s *Service) BroadcastAuthRevoked(userID string) int {
	return s.hub.BroadcastAuthRevoked(userID)
}

// ActiveRunCount returns the number of currently executing in-process runs.
func (s *Service) ActiveRunCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.activeRuns)
}

// SendUserMessage persists the user's message via AppendMessage, acquires a memory admission
// slot, records an agent_runs entry, and launches asynchronous agent execution streaming
// incremental deltas to the Hub before appending the terminal assistant message and releasing
// the memory lease.
func (s *Service) SendUserMessage(ctx context.Context, actor Actor, convID, content, mode string) (SendUserMessageResult, error) {
	convID = strings.TrimSpace(convID)
	if convID == "" {
		return SendUserMessageResult{}, fmt.Errorf("%w: conversation_id is required", ErrInvalid)
	}
	if strings.TrimSpace(content) == "" {
		return SendUserMessageResult{}, fmt.Errorf("%w: content is required", ErrInvalid)
	}
	mode = defaultIfEmpty(strings.TrimSpace(mode), RunModeExecute)
	if !isValidRunMode(mode) {
		return SendUserMessageResult{}, fmt.Errorf("%w: invalid run mode %q", ErrInvalid, mode)
	}

	executionLocality := strings.TrimSpace(actor.ExecutionLocality)
	if executionLocality == "" {
		if strings.TrimSpace(actor.ComputeNodeSlug) != "" || strings.TrimSpace(actor.ComputeNodeID) != "" {
			executionLocality = LocalityRemoteNode
		} else {
			executionLocality = LocalityServerProcess
		}
	} else if !isValidExecutionLocality(executionLocality) {
		return SendUserMessageResult{}, fmt.Errorf("%w: invalid execution_locality %q", ErrInvalid, executionLocality)
	}

	billingMode := strings.TrimSpace(actor.BillingMode)
	if billingMode == "" {
		if executionLocality == LocalityDesktopLocal {
			billingMode = BillingModeBYOS
		} else {
			billingMode = BillingModeBYOK
		}
	} else if !isValidBillingMode(billingMode) {
		return SendUserMessageResult{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, billingMode)
	}

	engine := defaultIfEmpty(strings.TrimSpace(actor.Engine), "pi")
	modelAlias := defaultIfEmpty(strings.TrimSpace(actor.ModelAlias), "default")
	workDir := strings.TrimSpace(actor.WorkDir)

	conv, err := s.store.GetConversation(ctx, convID)
	if err != nil {
		return SendUserMessageResult{}, err
	}

	// Enforce space local_only policy up front for desktop_local runs before persisting messages or runs.
	if executionLocality == LocalityDesktopLocal {
		spacePolicy := normalizeSpaceModelPolicy(actor.SpaceModelPolicy)
		if spacePolicy == "" {
			spacePolicy = SpaceModelPolicyFromContext(ctx)
		}
		if spacePolicy == "" {
			if reg, ok := s.runner.(*RunnerRegistry); ok && reg != nil {
				spacePolicy = reg.resolveSpacePolicy(ctx, conv.SpaceID)
			}
		}
		if spacePolicy == SpaceModelPolicyLocalOnly && !s.isDesktopLocalAllowedInLocalOnly(engine, billingMode, strings.TrimSpace(actor.ComputeNodeSlug)) {
			return SendUserMessageResult{}, fmt.Errorf("%w: desktop_local engine %q with billing_mode %q is blocked in local_only space", ErrLocalOnlyViolation, engine, billingMode)
		}
	}

	// Resolve participant IDs (user sender & default agent) when registered.
	var userParticipantID, agentParticipantID string
	if participants, err := s.store.ListParticipants(ctx, convID); err == nil {
		for _, p := range participants {
			if p.SubjectType == SubjectUser && actor.UserID != "" && p.SubjectID == actor.UserID {
				userParticipantID = p.ID
			}
			if p.SubjectType == SubjectAgent && agentParticipantID == "" {
				agentParticipantID = p.ID
			}
		}
	}

	// Step 1: Append user message atomically.
	var validMentions []string
	for _, m := range actor.Mentions {
		m = strings.TrimSpace(m)
		if _, err := uuid.Parse(m); err == nil {
			validMentions = append(validMentions, m)
		}
	}
	userMsg, err := s.store.AppendMessage(ctx, AppendMessageInput{
		ConversationID:      convID,
		ExternalMessageID:   actor.ExternalMessageID,
		Direction:           DirectionInternal,
		SenderParticipantID: userParticipantID,
		SenderType:          SenderUser,
		MessageKind:         MessageKindText,
		ContentMD:           content,
		Mentions:            validMentions,
		Status:              MessageStatusComplete,
	})
	if err != nil {
		return SendUserMessageResult{}, err
	}
	conv.LastSeq = userMsg.Seq
	now := userMsg.SentAt
	conv.LastMessageAt = &now

	if !userMsg.Deduplicated {
		s.hub.Publish(convID, EventMessageCreated, userMsg)
		s.publishMessageCreatedEvent(ctx, conv, userMsg)
	}

	// Electron-local direct execution path: persist the agent_runs lease record and return
	// immediately, bypassing server-side s.runner.Run and 384 MiB memory.Admission.
	if executionLocality == LocalityDesktopLocal {
		if userMsg.Deduplicated {
			return SendUserMessageResult{
				Conversation: conv,
				UserMessage:  userMsg,
			}, nil
		}
		metaMap := map[string]any{
			"lease_epoch": int64(1),
		}
		if workDir != "" {
			metaMap["work_dir"] = workDir
		}
		if slug := strings.TrimSpace(actor.ComputeNodeSlug); slug != "" {
			metaMap["compute_node_slug"] = slug
		}
		run, err := s.store.CreateRun(ctx, CreateRunInput{
			OrgID:             conv.OrgID,
			SpaceID:           conv.SpaceID,
			ConversationID:    convID,
			ParticipantID:     agentParticipantID,
			TriggeredByUserID: actor.UserID,
			OwnerNode:         s.ownerNode,
			ComputeNodeID:     strings.TrimSpace(actor.ComputeNodeID),
			Engine:            engine,
			ModelAlias:        modelAlias,
			Mode:              mode,
			Status:            RunStatusRunning,
			SessionDir:        workDir,
			ParentRunID:       actor.ParentRunID,
			ContextManifest:   actor.ContextManifest,
			ExecutionLocality: LocalityDesktopLocal,
			BillingMode:       billingMode,
			RunnerMeta:        FormatJSON(metaMap),
		})
		if err != nil {
			return SendUserMessageResult{
				Conversation: conv,
				UserMessage:  userMsg,
			}, err
		}
		s.hub.Publish(convID, EventRunStarted, map[string]any{
			"run_id":             run.ID,
			"conversation_id":    convID,
			"engine":             run.Engine,
			"model_alias":        run.ModelAlias,
			"mode":               run.Mode,
			"execution_locality": run.ExecutionLocality,
			"billing_mode":       run.BillingMode,
			"lease_epoch":        int64(1),
		})
		return SendUserMessageResult{
			Conversation: conv,
			UserMessage:  userMsg,
			Run:          &run,
		}, nil
	}

	// If no runner is attached (e.g. sandbox/message-only mode) or the message was deduplicated,
	// return cleanly after persisting the user message.
	if s.runner == nil || userMsg.Deduplicated {
		return SendUserMessageResult{
			Conversation: conv,
			UserMessage:  userMsg,
		}, nil
	}

	// Step 2: Acquire heavy-task memory quota via memory.Admission.
	lease, err := s.admission.Acquire(ctx, memory.KindPi, s.runMemoryWeightMB)
	if err != nil {
		return SendUserMessageResult{
			Conversation: conv,
			UserMessage:  userMsg,
		}, fmt.Errorf("%w: %v", ErrAdmissionDenied, err)
	}

	// Step 3: Persist agent_runs record.
	var runMeta json.RawMessage
	if workDir != "" {
		runMeta = FormatJSON(map[string]any{"work_dir": workDir})
	}
	run, err := s.store.CreateRun(ctx, CreateRunInput{
		OrgID:             conv.OrgID,
		SpaceID:           conv.SpaceID,
		ConversationID:    convID,
		ParticipantID:     agentParticipantID,
		TriggeredByUserID: actor.UserID,
		OwnerNode:         s.ownerNode,
		ComputeNodeID:     strings.TrimSpace(actor.ComputeNodeID),
		Engine:            engine,
		ModelAlias:        modelAlias,
		Mode:              mode,
		Status:            RunStatusQueued,
		SessionDir:        workDir,
		ParentRunID:       actor.ParentRunID,
		ContextManifest:   actor.ContextManifest,
		ExecutionLocality: executionLocality,
		BillingMode:       billingMode,
		RunnerMeta:        runMeta,
	})
	if err != nil {
		lease.Release()
		return SendUserMessageResult{
			Conversation: conv,
			UserMessage:  userMsg,
		}, err
	}

	// Step 4: Launch detached cancellable run goroutine.
	runCtx, cancel := context.WithCancel(context.Background())
	active := &activeRun{
		runID:  run.ID,
		convID: convID,
		orgID:  conv.OrgID,
		cancel: cancel,
		done:   make(chan struct{}),
		lease:  lease,
	}

	s.mu.Lock()
	s.activeRuns[run.ID] = active
	s.mu.Unlock()

	req := RunRequest{
		OrgID:            conv.OrgID,
		SpaceID:          conv.SpaceID,
		SpaceModelPolicy: strings.TrimSpace(actor.SpaceModelPolicy),
		ComputeNodeSlug:  strings.TrimSpace(actor.ComputeNodeSlug),
		WorkDir:          workDir,
		Conversation:     conv,
		Run:              run,
		UserMessage:      userMsg,
		Actor:            actor,
		Locale:           strings.TrimSpace(actor.Locale),
		Mode:             mode,
		ModelAlias:       modelAlias,
		StreamingMode:    actor.StreamingMode,
		AgentProfileID:   actor.AgentProfileID,
		AgentPolicy:      actor.AgentPolicy,
		Temperature:      actor.Temperature,
		ReasoningEffort:  actor.ReasoningEffort,
	}

	go s.executeRun(runCtx, active, req, agentParticipantID)

	return SendUserMessageResult{
		Conversation: conv,
		UserMessage:  userMsg,
		Run:          &run,
	}, nil
}

// CompleteExternalRun reconciles a checkpoint or terminal sync reported by an externally
// executing runner (such as desktop_local utilityProcess). It verifies runner_meta.lease_epoch
// (returning ErrLeaseStale on mismatch so orphaned local processes terminate immediately) and,
// during phase="final", idempotently appends the assistant message keyed by external_message_id,
// updates agent_runs terminal state, and broadcasts message.created & run.completed SSE events.
func (s *Service) CompleteExternalRun(ctx context.Context, in CompleteExternalRunInput) (CompleteExternalRunResult, error) {
	convID := strings.TrimSpace(in.ConversationID)
	if convID == "" {
		return CompleteExternalRunResult{}, fmt.Errorf("%w: conversation_id is required", ErrInvalid)
	}
	runID := strings.TrimSpace(in.RunID)
	if runID == "" {
		return CompleteExternalRunResult{}, fmt.Errorf("%w: run_id is required", ErrInvalid)
	}
	phase := strings.ToLower(strings.TrimSpace(in.Phase))
	if phase != SyncPhaseCheckpoint && phase != SyncPhaseFinal {
		return CompleteExternalRunResult{}, fmt.Errorf("%w: invalid sync phase %q (expected checkpoint or final)", ErrInvalid, in.Phase)
	}
	if in.LeaseEpoch <= 0 {
		return CompleteExternalRunResult{}, fmt.Errorf("%w: lease_epoch must be >= 1", ErrInvalid)
	}
	if billing := strings.TrimSpace(in.BillingMode); billing != "" && !isValidBillingMode(billing) {
		return CompleteExternalRunResult{}, fmt.Errorf("%w: invalid billing_mode %q", ErrInvalid, in.BillingMode)
	}

	run, err := s.store.GetRun(ctx, runID)
	if err != nil {
		return CompleteExternalRunResult{}, err
	}
	if run.ConversationID != convID {
		return CompleteExternalRunResult{}, ErrNotFound
	}

	expectedEpoch := extractLeaseEpoch(run.RunnerMeta)
	if in.LeaseEpoch != expectedEpoch {
		return CompleteExternalRunResult{}, fmt.Errorf("%w: lease_epoch=%d does not match active lease_epoch=%d", ErrLeaseStale, in.LeaseEpoch, expectedEpoch)
	}

	mergedMeta, err := mergeRunnerMeta(run.RunnerMeta, in.RunnerMeta, expectedEpoch, phase)
	if err != nil {
		return CompleteExternalRunResult{}, err
	}

	if phase == SyncPhaseCheckpoint {
		if isTerminalRunStatus(run.Status) {
			return CompleteExternalRunResult{}, fmt.Errorf("%w: run %s already terminated with status %q", ErrLeaseStale, run.ID, run.Status)
		}
		status := defaultIfEmpty(strings.TrimSpace(in.Status), RunStatusRunning)
		if !isValidRunStatus(status) || isTerminalRunStatus(status) {
			return CompleteExternalRunResult{}, fmt.Errorf("%w: invalid checkpoint status %q", ErrInvalid, status)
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
			return CompleteExternalRunResult{}, err
		}
		return CompleteExternalRunResult{Run: updated}, nil
	}

	// Phase == "final"
	status := defaultIfEmpty(strings.TrimSpace(in.Status), RunStatusCompleted)
	if !isTerminalRunStatus(status) {
		return CompleteExternalRunResult{}, fmt.Errorf("%w: invalid final status %q (expected completed, failed, or aborted)", ErrInvalid, status)
	}
	if run.Status == RunStatusAborted && status != RunStatusAborted {
		return CompleteExternalRunResult{}, fmt.Errorf("%w: run %s was aborted by server", ErrLeaseStale, run.ID)
	}

	// Resolve default agent participant ID for the assistant message.
	var agentParticipantID string
	if participants, pErr := s.store.ListParticipants(ctx, convID); pErr == nil {
		for _, p := range participants {
			if p.SubjectType == SubjectAgent {
				agentParticipantID = p.ID
				break
			}
		}
	}

	extMsgID := strings.TrimSpace(in.ExternalMessageID)
	if extMsgID == "" {
		extMsgID = fmt.Sprintf("external-run:%s:final", run.ID)
	}

	msgStatus := MessageStatusComplete
	if status != RunStatusCompleted {
		msgStatus = MessageStatusFailed
	}

	var agentMsg *Message
	var deduplicated bool
	shouldPersistMsg := status == RunStatusCompleted || strings.TrimSpace(in.ContentMD) != "" || strings.TrimSpace(in.Error) != ""
	if shouldPersistMsg {
		msg, mErr := s.store.AppendMessage(ctx, AppendMessageInput{
			ConversationID:      convID,
			ExternalMessageID:   extMsgID,
			Direction:           DirectionInternal,
			SenderParticipantID: agentParticipantID,
			SenderType:          SenderAgent,
			MessageKind:         MessageKindText,
			ContentMD:           in.ContentMD,
			ContentJSON:         in.ContentJSON,
			ToolMeta:            in.ToolMeta,
			Citations:           in.Citations,
			TokenUsage:          in.TokenUsage,
			RunID:               run.ID,
			Status:              msgStatus,
			Error:               strings.TrimSpace(in.Error),
		})
		if mErr != nil {
			return CompleteExternalRunResult{}, mErr
		}
		agentMsg = &msg
		deduplicated = msg.Deduplicated
	} else if isTerminalRunStatus(run.Status) {
		deduplicated = true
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
		return CompleteExternalRunResult{}, err
	}

	if !deduplicated {
		conv, convErr := s.store.GetConversation(ctx, convID)
		if agentMsg != nil {
			s.hub.Publish(convID, EventMessageCreated, *agentMsg)
			if convErr == nil {
				s.publishMessageCreatedEvent(ctx, conv, *agentMsg)
			} else {
				s.publishMessageCreatedEvent(ctx, Conversation{ID: convID, OrgID: updatedRun.OrgID, SpaceID: updatedRun.SpaceID}, *agentMsg)
			}
		}
		var msgID int64
		if agentMsg != nil {
			msgID = agentMsg.ID
		}
		summary := ""
		switch status {
		case RunStatusCompleted:
			payload := map[string]any{"run_id": run.ID}
			if agentMsg != nil {
				payload["message_id"] = agentMsg.ID
				payload["seq"] = agentMsg.Seq
			}
			s.hub.Publish(convID, EventRunCompleted, payload)
			if convErr == nil && shouldAutoSummarize(conv.Policy) && strings.TrimSpace(in.ContentMD) != "" {
				if sum := buildDeterministicSummary(conv.SummaryText, "", in.ContentMD); sum != "" {
					summary = sum
					_ = s.store.UpdateConversationSummary(ctx, convID, sum)
				}
			}
			if summary == "" {
				summary = buildDeterministicSummary("", "", in.ContentMD)
			}
		case RunStatusAborted:
			s.hub.Publish(convID, EventRunAborted, map[string]any{
				"run_id": run.ID,
				"reason": defaultIfEmpty(strings.TrimSpace(in.Error), "aborted"),
			})
		case RunStatusFailed:
			s.hub.Publish(convID, EventRunFailed, map[string]any{
				"run_id": run.ID,
				"error":  defaultIfEmpty(strings.TrimSpace(in.Error), "failed"),
			})
		}
		spaceSlug := ""
		if convErr == nil {
			spaceSlug = conv.SpaceSlug
		}
		s.publishAgentRunFinishedEvent(ctx, extsdk.AgentRunFinishedPayload{
			OrgID:          updatedRun.OrgID,
			SpaceID:        updatedRun.SpaceID,
			SpaceSlug:      spaceSlug,
			ConversationID: convID,
			RunID:          updatedRun.ID,
			Status:         status,
			Engine:         updatedRun.Engine,
			Model:          updatedRun.ModelAlias,
			ModelAlias:     updatedRun.ModelAlias,
			Mode:           updatedRun.Mode,
			MessageID:      msgID,
			Summary:        summary,
			Error:          strings.TrimSpace(in.Error),
		})
	}

	return CompleteExternalRunResult{
		Run:          updatedRun,
		Message:      agentMsg,
		Deduplicated: deduplicated,
	}, nil
}

func (s *Service) isDesktopLocalAllowedInLocalOnly(engine, billingMode, nodeSlug string) bool {
	if billingMode == BillingModeLocalFree {
		return true
	}
	if reg, ok := s.runner.(*RunnerRegistry); ok && reg != nil {
		if reg.remoteNodeSupportsLocalOnly(nodeSlug, engine, billingMode) {
			return true
		}
	}
	return false
}

func extractLeaseEpoch(runnerMeta json.RawMessage) int64 {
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

func mergeRunnerMeta(existing, incoming json.RawMessage, leaseEpoch int64, phase string) (json.RawMessage, error) {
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
	// Never allow external sync payloads to overwrite or drop the active lease_epoch.
	merged["lease_epoch"] = leaseEpoch
	merged["last_sync_phase"] = phase
	merged["last_sync_at"] = time.Now().UTC().Format(time.RFC3339Nano)
	return FormatJSON(merged), nil
}

func (s *Service) executeRun(runCtx context.Context, active *activeRun, req RunRequest, agentParticipantID string) {
	defer func() {
		s.mu.Lock()
		delete(s.activeRuns, active.runID)
		s.mu.Unlock()

		active.cancel()
		active.lease.Release()
		close(active.done)
	}()

	dbTimeout := 5 * time.Second
	updateStatus := func(status, errMsg string) {
		uCtx, cancel := context.WithTimeout(context.Background(), dbTimeout)
		defer cancel()
		_ = s.store.UpdateRunStatus(uCtx, active.runID, status, errMsg)
	}

	// Check if aborted before starting.
	if active.aborted.Load() || runCtx.Err() != nil {
		updateStatus(RunStatusAborted, "aborted")
		s.hub.Publish(active.convID, EventRunAborted, map[string]any{
			"run_id": active.runID,
			"reason": "aborted",
		})
		s.publishAgentRunFinishedEvent(context.Background(), extsdk.AgentRunFinishedPayload{
			OrgID:          req.OrgID,
			SpaceID:        req.SpaceID,
			SpaceSlug:      req.Conversation.SpaceSlug,
			ConversationID: active.convID,
			RunID:          active.runID,
			Status:         RunStatusAborted,
			Engine:         req.Run.Engine,
			Model:          req.ModelAlias,
			ModelAlias:     req.ModelAlias,
			Mode:           req.Mode,
			AgentProfileID: req.AgentProfileID,
			Error:          "aborted",
		})
		return
	}

	updateStatus(RunStatusRunning, "")
	s.hub.Publish(active.convID, EventRunStarted, map[string]any{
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
		s.hub.Publish(active.convID, evType, map[string]any{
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
		res, err = s.runner.Run(runCtx, req, emit)
	}()

	// Determine terminal outcome: aborted vs failed vs completed.
	if active.aborted.Load() || errors.Is(err, context.Canceled) || runCtx.Err() != nil {
		updateStatus(RunStatusAborted, "aborted")
		var abortedMsgID int64
		if partial := streamedText.String(); partial != "" {
			pCtx, cancel := context.WithTimeout(context.Background(), dbTimeout)
			msg, mErr := s.store.AppendMessage(pCtx, AppendMessageInput{
				ConversationID:      active.convID,
				Direction:           DirectionInternal,
				SenderParticipantID: agentParticipantID,
				SenderType:          SenderAgent,
				MessageKind:         MessageKindText,
				ContentMD:           partial,
				RunID:               active.runID,
				Status:              MessageStatusFailed,
				Error:               "aborted",
			})
			cancel()
			if mErr == nil {
				abortedMsgID = msg.ID
				s.hub.Publish(active.convID, EventMessageCreated, msg)
				s.publishMessageCreatedEvent(context.Background(), req.Conversation, msg)
			}
		}
		s.hub.Publish(active.convID, EventRunAborted, map[string]any{
			"run_id": active.runID,
			"reason": "aborted",
		})
		s.publishAgentRunFinishedEvent(context.Background(), extsdk.AgentRunFinishedPayload{
			OrgID:          req.OrgID,
			SpaceID:        req.SpaceID,
			SpaceSlug:      req.Conversation.SpaceSlug,
			ConversationID: active.convID,
			RunID:          active.runID,
			Status:         RunStatusAborted,
			Engine:         req.Run.Engine,
			Model:          req.ModelAlias,
			ModelAlias:     req.ModelAlias,
			Mode:           req.Mode,
			AgentProfileID: req.AgentProfileID,
			MessageID:      abortedMsgID,
			Error:          "aborted",
		})
		return
	}

	if err != nil {
		errMsg := err.Error()
		updateStatus(RunStatusFailed, errMsg)
		var failedMsgID int64
		pCtx, cancel := context.WithTimeout(context.Background(), dbTimeout)
		msg, mErr := s.store.AppendMessage(pCtx, AppendMessageInput{
			ConversationID:      active.convID,
			Direction:           DirectionInternal,
			SenderParticipantID: agentParticipantID,
			SenderType:          SenderAgent,
			MessageKind:         MessageKindText,
			ContentMD:           streamedText.String(),
			RunID:               active.runID,
			Status:              MessageStatusFailed,
			Error:               errMsg,
		})
		cancel()
		if mErr == nil {
			failedMsgID = msg.ID
			s.hub.Publish(active.convID, EventMessageCreated, msg)
			s.publishMessageCreatedEvent(context.Background(), req.Conversation, msg)
		}
		s.hub.Publish(active.convID, EventRunFailed, map[string]any{
			"run_id": active.runID,
			"error":  errMsg,
		})
		s.publishAgentRunFinishedEvent(context.Background(), extsdk.AgentRunFinishedPayload{
			OrgID:          req.OrgID,
			SpaceID:        req.SpaceID,
			SpaceSlug:      req.Conversation.SpaceSlug,
			ConversationID: active.convID,
			RunID:          active.runID,
			Status:         RunStatusFailed,
			Engine:         req.Run.Engine,
			Model:          req.ModelAlias,
			ModelAlias:     req.ModelAlias,
			Mode:           req.Mode,
			AgentProfileID: req.AgentProfileID,
			MessageID:      failedMsgID,
			Error:          errMsg,
		})
		return
	}

	// Normal completion: append terminal assistant message (append-only) and mark run completed.
	finalContent := res.ContentMD
	if finalContent == "" {
		finalContent = streamedText.String()
	}

	pCtx, cancel := context.WithTimeout(context.Background(), dbTimeout)
	agentMsg, appendErr := s.store.AppendMessage(pCtx, AppendMessageInput{
		ConversationID:      active.convID,
		Direction:           DirectionInternal,
		SenderParticipantID: agentParticipantID,
		SenderType:          SenderAgent,
		MessageKind:         MessageKindText,
		ContentMD:           finalContent,
		ContentJSON:         res.ContentJSON,
		ToolMeta:            res.ToolMeta,
		Citations:           res.Citations,
		TokenUsage:          res.TokenUsage,
		RunID:               active.runID,
		Status:              MessageStatusComplete,
	})
	cancel()
	if appendErr != nil {
		updateStatus(RunStatusFailed, fmt.Sprintf("append terminal message: %v", appendErr))
		s.hub.Publish(active.convID, EventRunFailed, map[string]any{
			"run_id": active.runID,
			"error":  appendErr.Error(),
		})
		s.publishAgentRunFinishedEvent(context.Background(), extsdk.AgentRunFinishedPayload{
			OrgID:          req.OrgID,
			SpaceID:        req.SpaceID,
			SpaceSlug:      req.Conversation.SpaceSlug,
			ConversationID: active.convID,
			RunID:          active.runID,
			Status:         RunStatusFailed,
			Engine:         req.Run.Engine,
			Model:          req.ModelAlias,
			ModelAlias:     req.ModelAlias,
			Mode:           req.Mode,
			AgentProfileID: req.AgentProfileID,
			Error:          appendErr.Error(),
		})
		return
	}

	updateStatus(RunStatusCompleted, "")
	if len(res.ContextManifest) > 0 {
		if ms, ok := s.store.(RunManifestStore); ok {
			mCtx, mCancel := context.WithTimeout(context.Background(), dbTimeout)
			_ = ms.UpdateRunContextManifest(mCtx, active.runID, res.ContextManifest)
			mCancel()
		}
	}
	summaryText := strings.TrimSpace(res.SummaryText)
	if summaryText == "" {
		summaryText = buildDeterministicSummary(req.Conversation.SummaryText, req.UserMessage.ContentMD, finalContent)
	}
	if shouldAutoSummarize(req.Conversation.Policy) && summaryText != "" {
		sCtx, sCancel := context.WithTimeout(context.Background(), dbTimeout)
		_ = s.store.UpdateConversationSummary(sCtx, active.convID, summaryText)
		sCancel()
	}
	s.hub.Publish(active.convID, EventMessageCreated, agentMsg)
	s.publishMessageCreatedEvent(context.Background(), req.Conversation, agentMsg)
	completedPayload := map[string]any{
		"run_id":     active.runID,
		"message_id": agentMsg.ID,
		"seq":        agentMsg.Seq,
	}
	if len(res.ContextManifest) > 0 {
		completedPayload["context_manifest"] = res.ContextManifest
	}
	s.hub.Publish(active.convID, EventRunCompleted, completedPayload)
	s.publishAgentRunFinishedEvent(context.Background(), extsdk.AgentRunFinishedPayload{
		OrgID:          req.OrgID,
		SpaceID:        req.SpaceID,
		SpaceSlug:      req.Conversation.SpaceSlug,
		ConversationID: active.convID,
		RunID:          active.runID,
		Status:         RunStatusCompleted,
		Engine:         req.Run.Engine,
		Model:          req.ModelAlias,
		ModelAlias:     req.ModelAlias,
		Mode:           req.Mode,
		AgentProfileID: req.AgentProfileID,
		MessageID:      agentMsg.ID,
		Summary:        summaryText,
	})
}

func (s *Service) publishMessageCreatedEvent(ctx context.Context, conv Conversation, msg Message) {
	if s == nil || s.bus == nil {
		return
	}
	spaceSeg := strings.TrimSpace(conv.SpaceSlug)
	if spaceSeg == "" {
		spaceSeg = strings.TrimSpace(conv.SpaceID)
	}
	subjectURI := ""
	if spaceSeg != "" && conv.ID != "" {
		subjectURI = fmt.Sprintf("fdb://%s/conv/msg/%s/%d", spaceSeg, conv.ID, msg.Seq)
	}
	preview := buildDeterministicSummary("", "", msg.ContentMD)
	payload, err := json.Marshal(extsdk.ConvMessageCreatedPayload{
		OrgID:          conv.OrgID,
		SpaceID:        conv.SpaceID,
		SpaceSlug:      conv.SpaceSlug,
		ConversationID: conv.ID,
		MessageID:      msg.ID,
		Seq:            msg.Seq,
		SenderType:     msg.SenderType,
		MessageKind:    msg.MessageKind,
		RunID:          msg.RunID,
		ContentPreview: preview,
	})
	if err != nil {
		return
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Source:      "fdbase://core/conversations",
		Type:        extsdk.EventConvMessageCreated,
		OrgID:       conv.OrgID,
		SpaceID:     conv.SpaceID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        payload,
	})
}

func (s *Service) publishAgentRunFinishedEvent(ctx context.Context, payload extsdk.AgentRunFinishedPayload) {
	if s == nil || s.bus == nil {
		return
	}
	spaceSeg := strings.TrimSpace(payload.SpaceSlug)
	if spaceSeg == "" {
		spaceSeg = strings.TrimSpace(payload.SpaceID)
	}
	subjectURI := ""
	if spaceSeg != "" && payload.ConversationID != "" && payload.RunID != "" {
		subjectURI = fmt.Sprintf("fdb://%s/conv/run/%s/%s", spaceSeg, payload.ConversationID, payload.RunID)
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Source:      "fdbase://core/conversations",
		Type:        extsdk.EventAgentRunFinished,
		OrgID:       payload.OrgID,
		SpaceID:     payload.SpaceID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}

func shouldAutoSummarize(policyRaw json.RawMessage) bool {
	if len(policyRaw) == 0 {
		return true
	}
	var p struct {
		AutoSummary *bool `json:"auto_summary"`
	}
	if json.Unmarshal(policyRaw, &p) == nil && p.AutoSummary != nil {
		return *p.AutoSummary
	}
	return true
}

func buildDeterministicSummary(prevSummary, userMsg, assistantMsg string) string {
	cleanLine := func(s string, maxRunes int) string {
		s = strings.TrimSpace(strings.Join(strings.Fields(s), " "))
		runes := []rune(s)
		if len(runes) <= maxRunes {
			return s
		}
		return string(runes[:maxRunes]) + "…"
	}
	q := cleanLine(userMsg, 120)
	a := cleanLine(assistantMsg, 220)
	if q == "" && a == "" {
		return strings.TrimSpace(prevSummary)
	}
	if a == "" {
		return q
	}
	if q == "" {
		return a
	}
	return fmt.Sprintf("Q: %s | A: %s", q, a)
}

// AbortConversation cancels all active runs belonging to convID and guarantees their
// persisted status becomes `aborted` within <= 3 seconds.
func (s *Service) AbortConversation(ctx context.Context, convID string) error {
	convID = strings.TrimSpace(convID)
	if convID == "" {
		return fmt.Errorf("%w: conversation_id is required", ErrInvalid)
	}

	s.mu.Lock()
	var matched []*activeRun
	for _, a := range s.activeRuns {
		if a.convID == convID {
			a.aborted.Store(true)
			matched = append(matched, a)
		}
	}
	s.mu.Unlock()

	for _, a := range matched {
		a.cancel()
	}

	s.waitRuns(ctx, matched)

	// Force-sync any remaining queued/running/waiting_approval DB rows to aborted.
	dbCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	abortedIDs, err := s.store.AbortActiveRunsByConversation(dbCtx, convID, "aborted")
	if err != nil {
		return err
	}
	for _, id := range abortedIDs {
		s.hub.Publish(convID, EventRunAborted, map[string]any{
			"run_id": id,
			"reason": "aborted",
		})
	}
	return nil
}

// KillSwitchAll is the global one-click Kill Switch: cancels every active run context
// for orgID (or across all organizations when orgID is empty), waits boundedly for cleanup,
// and ensures all active agent_runs reach `aborted` in PostgreSQL within <= 3 seconds.
func (s *Service) KillSwitchAll(ctx context.Context, orgID string) (KillSwitchResult, error) {
	started := time.Now()
	orgID = strings.TrimSpace(orgID)

	s.mu.Lock()
	var matched []*activeRun
	for _, a := range s.activeRuns {
		if orgID == "" || a.orgID == orgID {
			a.aborted.Store(true)
			matched = append(matched, a)
		}
	}
	s.mu.Unlock()

	abortedSet := make(map[string]struct{}, len(matched))
	convSet := make(map[string]struct{}, len(matched))
	for _, a := range matched {
		abortedSet[a.runID] = struct{}{}
		convSet[a.convID] = struct{}{}
		a.cancel()
	}

	s.waitRuns(ctx, matched)

	// Guarantee DB convergence to aborted within SLA (also catches queued/remote-node runs).
	dbCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	dbAborted, err := s.store.AbortActiveRunsByOrg(dbCtx, orgID, "kill_switch")
	if err != nil {
		return KillSwitchResult{
			OrgID:     orgID,
			ElapsedMs: time.Since(started).Milliseconds(),
		}, err
	}
	for _, ref := range dbAborted {
		abortedSet[ref.RunID] = struct{}{}
		convSet[ref.ConversationID] = struct{}{}
	}

	abortedIDs := make([]string, 0, len(abortedSet))
	for id := range abortedSet {
		abortedIDs = append(abortedIDs, id)
	}
	for convID := range convSet {
		s.hub.Publish(convID, EventKillSwitch, map[string]any{
			"org_id": orgID,
			"reason": "kill_switch",
		})
	}

	return KillSwitchResult{
		OrgID:         orgID,
		AbortedCount:  len(abortedIDs),
		AbortedRunIDs: abortedIDs,
		ElapsedMs:     time.Since(started).Milliseconds(),
	}, nil
}

// Close aborts all active in-process runs during graceful daemon shutdown.
func (s *Service) Close(ctx context.Context) error {
	_, err := s.KillSwitchAll(ctx, "")
	return err
}

func (s *Service) waitRuns(ctx context.Context, runs []*activeRun) {
	if len(runs) == 0 {
		return
	}
	wait := s.killSwitchWait
	if wait <= 0 {
		wait = DefaultKillSwitchWait
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()

	for _, a := range runs {
		select {
		case <-a.done:
		case <-timer.C:
			// Release lease defensively if a non-cooperative runner missed the deadline;
			// Lease.Release is sync.Once-idempotent.
			a.lease.Release()
			return
		case <-ctx.Done():
			return
		}
	}
}

// FormatJSON is a small helper to encode arbitrary payloads as json.RawMessage.
func FormatJSON(v any) json.RawMessage {
	if v == nil {
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	return b
}
