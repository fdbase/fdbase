package agentrooms

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
)

// Canonical step roles emitted by the room orchestrator and consumed by TurnExecutor implementations.
const (
	StepRoleResponder          = "responder"
	StepRoleRoundRobin         = "round_robin"
	StepRoleModeratorDispatch  = "moderator_dispatch"
	StepRoleAssigned           = "assigned"
	StepRolePanelist           = "panelist"
	StepRoleModeratorSynthesis = "moderator_synthesis"
	StepRolePro                = "pro"
	StepRoleCon                = "con"
	StepRoleJudge              = "judge"
)

var reMentionToken = regexp.MustCompile(`@([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})`)

// RoomMessage represents a normalized message exchanged through ConversationBridge.
type RoomMessage struct {
	ID                  int64           `json:"id"`
	ConversationID      string          `json:"conversation_id"`
	Seq                 int64           `json:"seq"`
	ExternalMessageID   string          `json:"external_message_id,omitempty"`
	Direction           string          `json:"direction"`
	SenderParticipantID string          `json:"sender_participant_id,omitempty"`
	SenderType          string          `json:"sender_type"` // user | agent | contact | system
	SenderAgentID       string          `json:"sender_agent_id,omitempty"`
	SenderSlug          string          `json:"sender_slug,omitempty"`
	MessageKind         string          `json:"message_kind"`
	ContentMD           string          `json:"content_md"`
	Mentions            []string        `json:"mentions"`
	TokenUsage          json.RawMessage `json:"token_usage,omitempty"`
	RunID               string          `json:"run_id,omitempty"`
	SentAt              time.Time       `json:"sent_at"`
}

// AppendRoomMessageInput carries parameters for appending an immutable room message.
type AppendRoomMessageInput struct {
	ConversationID      string
	SenderParticipantID string
	SenderType          string
	SenderAgentID       string
	SenderSlug          string
	SenderDisplayName   string
	MessageKind         string
	Direction           string
	ContentMD           string
	Mentions            []string
	TokenUsage          json.RawMessage
	RunID               string
	ExternalMessageID   string
	SentAt              *time.Time
}

// MessageObserver is invoked after a room message is durably appended to conversation_messages
// (used by the composition root to publish conversations.EventMessageCreated to the live SSE Hub).
type MessageObserver func(ctx context.Context, msg RoomMessage)

// ConversationBridge decouples the room orchestrator from concrete conversation persistence
// while reusing the microkernel conversations / conversation_participants / conversation_messages tables.
type ConversationBridge interface {
	AppendMessage(ctx context.Context, in AppendRoomMessageInput) (RoomMessage, error)
	ListMessages(ctx context.Context, convID string, afterSeq int64, limit int) ([]RoomMessage, error)
	UpdateLastSeq(ctx context.Context, convID string, lastSeq int64) error
}

// AgentOutput records a single agent's reply and accounting inside a room turn.
type AgentOutput struct {
	Round            int          `json:"round"`
	StepRole         string       `json:"step_role"`
	AgentID          string       `json:"agent_id"`
	AgentSlug        string       `json:"agent_slug"`
	AgentName        string       `json:"agent_name"`
	Message          RoomMessage  `json:"message"`
	ContentMD        string       `json:"content_md"`
	PromptTokens     int64        `json:"prompt_tokens,omitempty"`
	CompletionTokens int64        `json:"completion_tokens,omitempty"`
	CostCents        int64        `json:"cost_cents,omitempty"`
	Mentions         []string     `json:"mentions"`
	AssignedAgents   []string     `json:"assigned_agents,omitempty"`
	RunID            string       `json:"run_id,omitempty"`
}

// AgentTurnRequest is handed to TurnExecutor for executing a single agent turn.
type AgentTurnRequest struct {
	OrgID          string        `json:"org_id,omitempty"`
	ConversationID string        `json:"conversation_id"`
	SpaceID        string        `json:"space_id,omitempty"`
	Mode           string        `json:"mode"`
	Round          int           `json:"round"`
	StepRole       string        `json:"step_role"`
	Agent          AgentProfile  `json:"agent"`
	Prompt         string        `json:"prompt"`
	History        []RoomMessage `json:"history"`
	PriorOutputs   []AgentOutput `json:"prior_outputs,omitempty"`
}

// AgentTurnResponse is returned by TurnExecutor after a single agent executes a turn.
type AgentTurnResponse struct {
	ContentMD        string   `json:"content_md"`
	PromptTokens     int64    `json:"prompt_tokens,omitempty"`
	CompletionTokens int64    `json:"completion_tokens,omitempty"`
	CostCents        int64    `json:"cost_cents,omitempty"`
	Mentions         []string `json:"mentions,omitempty"`
	AssignedAgents   []string `json:"assigned_agents,omitempty"`
	RunID            string   `json:"run_id,omitempty"`
}

// TurnExecutor decouples room orchestration from the heavy Agent Harness runtime.
type TurnExecutor interface {
	ExecuteTurn(ctx context.Context, req AgentTurnRequest) (AgentTurnResponse, error)
}

// TurnExecutorFunc adapts a plain function to TurnExecutor.
type TurnExecutorFunc func(ctx context.Context, req AgentTurnRequest) (AgentTurnResponse, error)

// ExecuteTurn invokes f.
func (f TurnExecutorFunc) ExecuteTurn(ctx context.Context, req AgentTurnRequest) (AgentTurnResponse, error) {
	return f(ctx, req)
}

// PlannedStep describes one deterministic step in an orchestration plan.
type PlannedStep struct {
	Round       int            `json:"round"`
	StepRole    string         `json:"step_role"`
	Parallel    bool           `json:"parallel"`
	Agents      []AgentProfile `json:"agents"`
	MessageKind string         `json:"message_kind"`
}

// OrchestrationPlan is produced by PlanRoomTurn before executing any agent turns.
type OrchestrationPlan struct {
	Mode            string        `json:"mode"`
	Steps           []PlannedStep `json:"steps"`
	TruncatedAgents int           `json:"truncated_agents,omitempty"`
	EffectiveRounds int           `json:"effective_rounds"`
}

// RoomTurnInput configures a multi-agent room turn execution.
type RoomTurnInput struct {
	OrgID                 string         `json:"org_id,omitempty"`
	ConversationID        string         `json:"conversation_id"`
	SpaceID               string         `json:"space_id,omitempty"`
	SpaceModelPolicy      string         `json:"space_model_policy,omitempty"` // "any" | "local_only"
	Mode                  string         `json:"mode"`                         // mention | round_robin | moderator | parallel_synthesis | debate | relay
	TriggerSenderType     string         `json:"trigger_sender_type,omitempty"`
	TriggerParticipantID  string         `json:"trigger_participant_id,omitempty"`
	TriggerContent        string         `json:"trigger_content"`
	Mentions              []string       `json:"mentions,omitempty"`
	Agents                []AgentProfile `json:"agents"`
	ModeratorID           string         `json:"moderator_id,omitempty"`
	Rounds                int            `json:"rounds,omitempty"`
	Policy                RoomPolicy     `json:"policy,omitempty"`
	SpentTodayCents       int64          `json:"spent_today_cents,omitempty"`
	PersistTriggerMessage bool           `json:"persist_trigger_message,omitempty"`
}

// RoomTurnResult summarizes all agent replies, synthesis, usage, and governance telemetry.
type RoomTurnResult struct {
	ConversationID        string        `json:"conversation_id"`
	Mode                  string        `json:"mode"`
	RoundsExecuted        int           `json:"rounds_executed"`
	Outputs               []AgentOutput `json:"outputs"`
	Synthesis             *AgentOutput  `json:"synthesis,omitempty"`
	TotalPromptTokens     int64         `json:"total_prompt_tokens"`
	TotalCompletionTokens int64         `json:"total_completion_tokens"`
	TotalCostCents        int64         `json:"total_cost_cents"`
	ConsecutiveAgentTurns int           `json:"consecutive_agent_turns"`
	LastSeq               int64         `json:"last_seq"`
	TruncatedAgents       int           `json:"truncated_agents,omitempty"`
}

// StopRoomResult reports the result of a room Kill Switch invocation.
type StopRoomResult struct {
	RoomID         string `json:"room_id"`
	CancelledCount int    `json:"cancelled_count"`
	ElapsedMs      int64  `json:"elapsed_ms"`
	AllStopped     bool   `json:"all_stopped"`
}

type activeRoomExec struct {
	id      uint64
	roomID  string
	cancel  context.CancelFunc
	done    chan struct{}
	stopped atomic.Bool
}

// Orchestrator coordinates 6 multi-agent chat modes with safety guardrails and Kill Switch.
type Orchestrator struct {
	bridge            ConversationBridge
	executor          TurnExecutor
	killSwitchTimeout time.Duration

	mu          sync.Mutex
	nextExecID  uint64
	activeRooms map[string]map[uint64]*activeRoomExec
}

// NewOrchestrator creates a multi-agent room Orchestrator.
// If executor is nil, DeterministicTurnExecutor is used so zero-API-key sandboxes work out of the box.
func NewOrchestrator(bridge ConversationBridge, executor TurnExecutor) *Orchestrator {
	if executor == nil {
		executor = DeterministicTurnExecutor{}
	}
	return &Orchestrator{
		bridge:            bridge,
		executor:          executor,
		killSwitchTimeout: DefaultKillSwitchTimeout,
		activeRooms:       make(map[string]map[uint64]*activeRoomExec),
	}
}

// PlanRoomTurn deterministically builds the execution plan for all 6 orchestration modes
// while enforcing active-agent filtering, max_agents_per_turn, and max_rounds.
func PlanRoomTurn(in RoomTurnInput, history []RoomMessage) (OrchestrationPlan, error) {
	mode := strings.ToLower(strings.TrimSpace(in.Mode))
	if mode == "" || mode == ModeDirect {
		mode = ModeMention
	}
	if !isSupportedOrchestrationMode(mode) {
		return OrchestrationPlan{}, fmt.Errorf("%w: unsupported orchestration mode %q", ErrInvalidInput, in.Mode)
	}

	policy := in.Policy.Normalize()
	activeAgents := filterActiveAgents(in.Agents)
	if len(activeAgents) == 0 {
		return OrchestrationPlan{
			Mode:            mode,
			Steps:           []PlannedStep{},
			EffectiveRounds: 0,
		}, nil
	}

	rounds := in.Rounds
	if rounds <= 0 {
		rounds = 1
	}
	if rounds > policy.MaxRounds {
		rounds = policy.MaxRounds
	}

	plan := OrchestrationPlan{
		Mode:            mode,
		Steps:           []PlannedStep{},
		EffectiveRounds: rounds,
	}

	switch mode {
	case ModeMention:
		matched := resolveMentionedAgents(activeAgents, in.Mentions, in.TriggerContent)
		if len(matched) > policy.MaxAgentsPerTurn {
			plan.TruncatedAgents = len(matched) - policy.MaxAgentsPerTurn
			matched = matched[:policy.MaxAgentsPerTurn]
		}
		if len(matched) > 0 {
			plan.Steps = append(plan.Steps, PlannedStep{
				Round:       1,
				StepRole:    "responder",
				Parallel:    false,
				Agents:      matched,
				MessageKind: "text",
			})
		}

	case ModeRoundRobin:
		ordered := rotateRoundRobin(activeAgents, history)
		if len(ordered) > policy.MaxAgentsPerTurn {
			plan.TruncatedAgents = len(ordered) - policy.MaxAgentsPerTurn
			ordered = ordered[:policy.MaxAgentsPerTurn]
		}
		for r := 1; r <= rounds; r++ {
			plan.Steps = append(plan.Steps, PlannedStep{
				Round:       r,
				StepRole:    "round_robin",
				Parallel:    false,
				Agents:      ordered,
				MessageKind: "text",
			})
		}

	case ModeModerator:
		mod, others := pickModeratorAndPeers(activeAgents, in.ModeratorID)
		if len(others) > policy.MaxAgentsPerTurn-1 && policy.MaxAgentsPerTurn > 1 {
			plan.TruncatedAgents = len(others) - (policy.MaxAgentsPerTurn - 1)
			others = others[:policy.MaxAgentsPerTurn-1]
		}
		plan.Steps = append(plan.Steps, PlannedStep{
			Round:       1,
			StepRole:    "moderator_dispatch",
			Parallel:    false,
			Agents:      []AgentProfile{mod},
			MessageKind: "text",
		})
		if len(others) > 0 {
			plan.Steps = append(plan.Steps, PlannedStep{
				Round:       1,
				StepRole:    "assigned",
				Parallel:    false,
				Agents:      others,
				MessageKind: "text",
			})
		}

	case ModeParallelSynthesis:
		mod, panelists, hasExplicitMod := pickModeratorForSynthesis(activeAgents, in.ModeratorID)
		if !hasExplicitMod {
			panelists = activeAgents
		}
		if len(panelists) > policy.MaxAgentsPerTurn {
			plan.TruncatedAgents = len(panelists) - policy.MaxAgentsPerTurn
			panelists = panelists[:policy.MaxAgentsPerTurn]
		}
		if len(panelists) > 0 {
			plan.Steps = append(plan.Steps, PlannedStep{
				Round:       1,
				StepRole:    "panelist",
				Parallel:    true,
				Agents:      panelists,
				MessageKind: "text",
			})
		}
		plan.Steps = append(plan.Steps, PlannedStep{
			Round:       1,
			StepRole:    "moderator_synthesis",
			Parallel:    false,
			Agents:      []AgentProfile{mod},
			MessageKind: "summary",
		})

	case ModeDebate:
		pro, con, judge := pickDebateRoles(activeAgents, in.ModeratorID)
		for r := 1; r <= rounds; r++ {
			if pro != nil {
				plan.Steps = append(plan.Steps, PlannedStep{
					Round:       r,
					StepRole:    "pro",
					Parallel:    false,
					Agents:      []AgentProfile{*pro},
					MessageKind: "text",
				})
			}
			if con != nil {
				plan.Steps = append(plan.Steps, PlannedStep{
					Round:       r,
					StepRole:    "con",
					Parallel:    false,
					Agents:      []AgentProfile{*con},
					MessageKind: "text",
				})
			}
		}
		if judge != nil {
			plan.Steps = append(plan.Steps, PlannedStep{
				Round:       rounds,
				StepRole:    "judge",
				Parallel:    false,
				Agents:      []AgentProfile{*judge},
				MessageKind: "summary",
			})
		}

	case ModeRelay:
		chain := activeAgents
		if len(chain) > policy.MaxAgentsPerTurn {
			plan.TruncatedAgents = len(chain) - policy.MaxAgentsPerTurn
			chain = chain[:policy.MaxAgentsPerTurn]
		}
		relayRoles := []string{"research", "write", "review"}
		for i, ag := range chain {
			role := fmt.Sprintf("relay_step_%d", i+1)
			if i < len(relayRoles) {
				role = relayRoles[i]
			}
			msgKind := "handoff"
			if i == len(chain)-1 {
				msgKind = "text"
			}
			plan.Steps = append(plan.Steps, PlannedStep{
				Round:       1,
				StepRole:    role,
				Parallel:    false,
				Agents:      []AgentProfile{ag},
				MessageKind: msgKind,
			})
		}
	}

	return plan, nil
}

// RunRoomTurn executes one orchestrated room turn across any of the 6 modes while enforcing:
//   - local_only external agent blocking (ErrExternalAgentBlocked)
//   - max_agents_per_turn & max_rounds caps
//   - daily_budget_cents enforcement (ErrBudgetExceeded)
//   - consecutive agent-to-agent loop circuit breaker (ErrLoopCircuitTripped)
//   - room Kill Switch cancellation (ErrRoomStopped)
func (o *Orchestrator) RunRoomTurn(ctx context.Context, in RoomTurnInput) (RoomTurnResult, error) {
	if o == nil {
		return RoomTurnResult{}, fmt.Errorf("%w: orchestrator is nil", ErrInvalidInput)
	}
	convID := strings.TrimSpace(in.ConversationID)
	if convID == "" {
		return RoomTurnResult{}, fmt.Errorf("%w: conversation_id is required", ErrInvalidInput)
	}

	mode := strings.ToLower(strings.TrimSpace(in.Mode))
	if mode == "" || mode == ModeDirect {
		mode = ModeMention
	}
	if !isSupportedOrchestrationMode(mode) {
		return RoomTurnResult{}, fmt.Errorf("%w: unsupported orchestration mode %q", ErrInvalidInput, in.Mode)
	}

	policy := in.Policy.Normalize()
	if in.Rounds > policy.MaxRounds {
		return RoomTurnResult{}, fmt.Errorf("%w: requested rounds %d exceeds policy max_rounds %d", ErrInvalidInput, in.Rounds, policy.MaxRounds)
	}

	// 1. Validate all active participating agents against space model_policy.
	activeAgents := filterActiveAgents(in.Agents)
	for _, ag := range activeAgents {
		if err := ValidateProfileForSpace(ag, in.SpaceModelPolicy); err != nil {
			return RoomTurnResult{}, err
		}
	}

	// 2. Register cancellable room execution for Kill Switch.
	runCtx, cancel := context.WithCancel(ctx)
	execHandle := o.registerExec(convID, cancel)
	defer o.unregisterExec(execHandle)

	checkCancelled := func() error {
		if execHandle.stopped.Load() {
			return ErrRoomStopped
		}
		if err := runCtx.Err(); err != nil {
			if execHandle.stopped.Load() {
				return ErrRoomStopped
			}
			return err
		}
		return nil
	}

	if err := checkCancelled(); err != nil {
		return RoomTurnResult{}, err
	}

	// 3. Budget pre-check.
	spentCents := in.SpentTodayCents
	if policy.DailyBudgetCents > 0 && spentCents >= policy.DailyBudgetCents {
		return RoomTurnResult{}, fmt.Errorf("%w: spent %d cents >= daily limit %d cents", ErrBudgetExceeded, spentCents, policy.DailyBudgetCents)
	}

	// 4. Load recent history and optionally persist trigger message.
	var history []RoomMessage
	if o.bridge != nil {
		msgs, err := o.bridge.ListMessages(runCtx, convID, 0, 50)
		if err != nil {
			return RoomTurnResult{}, err
		}
		history = msgs
	}

	triggerSender := strings.ToLower(strings.TrimSpace(in.TriggerSenderType))
	if triggerSender == "" {
		triggerSender = "user"
	}

	var lastSeq int64
	for _, m := range history {
		if m.Seq > lastSeq {
			lastSeq = m.Seq
		}
	}

	if in.PersistTriggerMessage && o.bridge != nil && strings.TrimSpace(in.TriggerContent) != "" {
		msg, err := o.bridge.AppendMessage(runCtx, AppendRoomMessageInput{
			ConversationID:      convID,
			SenderParticipantID: in.TriggerParticipantID,
			SenderType:          triggerSender,
			MessageKind:         "text",
			Direction:           "internal",
			ContentMD:           in.TriggerContent,
			Mentions:            in.Mentions,
		})
		if err != nil {
			return RoomTurnResult{}, err
		}
		history = append(history, msg)
		if msg.Seq > lastSeq {
			lastSeq = msg.Seq
		}
	}

	// 5. Count consecutive trailing agent turns for loop circuit breaker.
	consecutiveAgents := countTrailingAgentMessages(history)
	if triggerSender == "agent" && !in.PersistTriggerMessage {
		consecutiveAgents++
	}
	if triggerSender == "agent" && consecutiveAgents >= policy.MaxConsecutiveAgentTurns {
		return RoomTurnResult{}, fmt.Errorf("%w: %d consecutive agent turns reached limit %d", ErrLoopCircuitTripped, consecutiveAgents, policy.MaxConsecutiveAgentTurns)
	}

	plan, err := PlanRoomTurn(in, history)
	if err != nil {
		return RoomTurnResult{}, err
	}

	res := RoomTurnResult{
		ConversationID:        convID,
		Mode:                  mode,
		Outputs:               []AgentOutput{},
		ConsecutiveAgentTurns: consecutiveAgents,
		LastSeq:               lastSeq,
		TruncatedAgents:       plan.TruncatedAgents,
	}
	if len(plan.Steps) == 0 {
		return res, nil
	}

	// Helper to append an agent response to ConversationBridge and update accounting.
	recordOutput := func(round int, stepRole, msgKind string, ag AgentProfile, resp AgentTurnResponse) (AgentOutput, error) {
		mentions := resp.Mentions
		if mentions == nil {
			mentions = []string{}
		}
		usageBytes, _ := json.Marshal(map[string]any{
			"prompt_tokens":     resp.PromptTokens,
			"completion_tokens": resp.CompletionTokens,
			"cost_cents":        resp.CostCents,
		})

		var persisted RoomMessage
		if o.bridge != nil {
			m, err := o.bridge.AppendMessage(runCtx, AppendRoomMessageInput{
				ConversationID:    convID,
				SenderType:        "agent",
				SenderAgentID:     ag.ID,
				SenderSlug:        ag.Slug,
				SenderDisplayName: ag.Name,
				MessageKind:       msgKind,
				Direction:         "internal",
				ContentMD:         resp.ContentMD,
				Mentions:          mentions,
				TokenUsage:        usageBytes,
				RunID:             resp.RunID,
			})
			if err != nil {
				return AgentOutput{}, err
			}
			persisted = m
			if m.Seq > res.LastSeq {
				res.LastSeq = m.Seq
			}
			history = append(history, m)
		} else {
			res.LastSeq++
			persisted = RoomMessage{
				ConversationID: convID,
				Seq:            res.LastSeq,
				SenderType:     "agent",
				SenderAgentID:  ag.ID,
				SenderSlug:     ag.Slug,
				MessageKind:    msgKind,
				Direction:      "internal",
				ContentMD:      resp.ContentMD,
				Mentions:       mentions,
				TokenUsage:     usageBytes,
				RunID:          resp.RunID,
				SentAt:         time.Now().UTC(),
			}
			history = append(history, persisted)
		}

		out := AgentOutput{
			Round:            round,
			StepRole:         stepRole,
			AgentID:          ag.ID,
			AgentSlug:        ag.Slug,
			AgentName:        ag.Name,
			Message:          persisted,
			ContentMD:        resp.ContentMD,
			PromptTokens:     resp.PromptTokens,
			CompletionTokens: resp.CompletionTokens,
			CostCents:        resp.CostCents,
			Mentions:         mentions,
			AssignedAgents:   resp.AssignedAgents,
			RunID:            resp.RunID,
		}
		if stepRole == "moderator_synthesis" || stepRole == "judge" {
			outCopy := out
			res.Synthesis = &outCopy
		} else {
			res.Outputs = append(res.Outputs, out)
		}
		res.TotalPromptTokens += resp.PromptTokens
		res.TotalCompletionTokens += resp.CompletionTokens
		res.TotalCostCents += resp.CostCents
		spentCents += resp.CostCents
		consecutiveAgents++
		res.ConsecutiveAgentTurns = consecutiveAgents
		if round > res.RoundsExecuted {
			res.RoundsExecuted = round
		}
		return out, nil
	}

	// Special handling for mention mode with agent-to-agent follow-up chain & loop circuit breaker.
	if mode == ModeMention {
		currentTargets := plan.Steps[0].Agents
		currentPrompt := in.TriggerContent
		maxHops := policy.MaxRounds
		if policy.MaxConsecutiveAgentTurns+1 > maxHops {
			// Allow hops up to loop circuit breaker so runaway A<->B ping-pong deterministically trips ErrLoopCircuitTripped.
			maxHops = policy.MaxConsecutiveAgentTurns + 1
		}
		for round := 1; len(currentTargets) > 0; round++ {
			if err := checkCancelled(); err != nil {
				return res, err
			}
			var nextTargets []AgentProfile
			nextSeen := make(map[string]struct{})
			var nextPromptParts []string

			for _, ag := range currentTargets {
				if err := checkCancelled(); err != nil {
					return res, err
				}
				if policy.DailyBudgetCents > 0 && spentCents >= policy.DailyBudgetCents {
					return res, fmt.Errorf("%w: spent %d cents >= daily limit %d cents", ErrBudgetExceeded, spentCents, policy.DailyBudgetCents)
				}
				if consecutiveAgents >= policy.MaxConsecutiveAgentTurns {
					return res, fmt.Errorf("%w: %d consecutive agent turns reached limit %d", ErrLoopCircuitTripped, consecutiveAgents, policy.MaxConsecutiveAgentTurns)
				}

				req := AgentTurnRequest{
					OrgID:          in.OrgID,
					ConversationID: convID,
					SpaceID:        in.SpaceID,
					Mode:           mode,
					Round:          round,
					StepRole:       "responder",
					Agent:          ag,
					Prompt:         currentPrompt,
					History:        cloneMessages(history),
					PriorOutputs:   cloneOutputs(res.Outputs),
				}
				resp, err := o.executor.ExecuteTurn(runCtx, req)
				if err != nil {
					if execHandle.stopped.Load() || errors.Is(err, context.Canceled) && execHandle.stopped.Load() {
						return res, ErrRoomStopped
					}
					return res, err
				}
				if err := checkCancelled(); err != nil {
					return res, err
				}

				out, err := recordOutput(round, "responder", "text", ag, resp)
				if err != nil {
					return res, err
				}
				if policy.DailyBudgetCents > 0 && spentCents > policy.DailyBudgetCents {
					return res, fmt.Errorf("%w: spent %d cents exceeded daily limit %d cents", ErrBudgetExceeded, spentCents, policy.DailyBudgetCents)
				}

				// Inspect follow-up @mentions emitted by the agent reply (excluding self).
				followUps := resolveMentionedAgents(activeAgents, resp.Mentions, resp.ContentMD)
				for _, target := range followUps {
					if target.ID == ag.ID || target.Slug == ag.Slug {
						continue
					}
					if _, exists := nextSeen[target.Slug]; !exists {
						nextSeen[target.Slug] = struct{}{}
						nextTargets = append(nextTargets, target)
					}
				}
				if len(followUps) > 0 {
					nextPromptParts = append(nextPromptParts, out.ContentMD)
				}
			}

			if len(nextTargets) == 0 {
				break
			}
			if round >= policy.MaxRounds && consecutiveAgents >= policy.MaxConsecutiveAgentTurns {
				return res, fmt.Errorf("%w: agent ping-pong persisted past round %d (%d consecutive turns)", ErrLoopCircuitTripped, round, consecutiveAgents)
			}
			if round >= maxHops || consecutiveAgents >= policy.MaxConsecutiveAgentTurns {
				return res, fmt.Errorf("%w: agent-to-agent mention loop reached limit (%d consecutive turns)", ErrLoopCircuitTripped, consecutiveAgents)
			}
			if len(nextTargets) > policy.MaxAgentsPerTurn {
				nextTargets = nextTargets[:policy.MaxAgentsPerTurn]
			}
			currentTargets = nextTargets
			currentPrompt = strings.Join(nextPromptParts, "\n\n")
		}

		if o.bridge != nil && res.LastSeq > 0 {
			_ = o.bridge.UpdateLastSeq(runCtx, convID, res.LastSeq)
		}
		return res, nil
	}

	// Execute structured plan steps for round_robin / moderator / parallel_synthesis / debate / relay.
	var moderatorAssigned []AgentProfile
	for _, step := range plan.Steps {
		if err := checkCancelled(); err != nil {
			return res, err
		}

		stepAgents := step.Agents
		if mode == ModeModerator && step.StepRole == "assigned" && len(moderatorAssigned) > 0 {
			stepAgents = moderatorAssigned
			if len(stepAgents) > policy.MaxAgentsPerTurn {
				stepAgents = stepAgents[:policy.MaxAgentsPerTurn]
			}
		}

		if step.Parallel && len(stepAgents) > 1 {
			if policy.DailyBudgetCents > 0 && spentCents >= policy.DailyBudgetCents {
				return res, fmt.Errorf("%w: spent %d cents >= daily limit %d cents", ErrBudgetExceeded, spentCents, policy.DailyBudgetCents)
			}
			if consecutiveAgents+len(stepAgents) > policy.MaxConsecutiveAgentTurns && triggerSender == "agent" {
				return res, fmt.Errorf("%w: parallel fan-out would exceed consecutive agent limit %d", ErrLoopCircuitTripped, policy.MaxConsecutiveAgentTurns)
			}

			type parallelResult struct {
				agent AgentProfile
				resp  AgentTurnResponse
				err   error
			}
			results := make([]parallelResult, len(stepAgents))
			historySnap := cloneMessages(history)
			priorSnap := cloneOutputs(res.Outputs)

			var wg sync.WaitGroup
			for i, ag := range stepAgents {
				wg.Add(1)
				go func(idx int, agent AgentProfile) {
					defer wg.Done()
					req := AgentTurnRequest{
						OrgID:          in.OrgID,
						ConversationID: convID,
						SpaceID:        in.SpaceID,
						Mode:           mode,
						Round:          step.Round,
						StepRole:       step.StepRole,
						Agent:          agent,
						Prompt:         in.TriggerContent,
						History:        historySnap,
						PriorOutputs:   priorSnap,
					}
					resp, err := o.executor.ExecuteTurn(runCtx, req)
					results[idx] = parallelResult{agent: agent, resp: resp, err: err}
				}(i, ag)
			}
			wg.Wait()

			if err := checkCancelled(); err != nil {
				return res, err
			}
			for _, pr := range results {
				if pr.err != nil {
					if execHandle.stopped.Load() {
						return res, ErrRoomStopped
					}
					return res, pr.err
				}
			}
			// Persist parallel outputs in deterministic roster order with monotonic seq.
			for _, pr := range results {
				if _, err := recordOutput(step.Round, step.StepRole, step.MessageKind, pr.agent, pr.resp); err != nil {
					return res, err
				}
				if policy.DailyBudgetCents > 0 && spentCents > policy.DailyBudgetCents {
					return res, fmt.Errorf("%w: spent %d cents exceeded daily limit %d cents", ErrBudgetExceeded, spentCents, policy.DailyBudgetCents)
				}
			}
			continue
		}

		// Sequential step execution.
		for _, ag := range stepAgents {
			if err := checkCancelled(); err != nil {
				return res, err
			}
			if policy.DailyBudgetCents > 0 && spentCents >= policy.DailyBudgetCents {
				return res, fmt.Errorf("%w: spent %d cents >= daily limit %d cents", ErrBudgetExceeded, spentCents, policy.DailyBudgetCents)
			}
			if consecutiveAgents >= policy.MaxConsecutiveAgentTurns && step.StepRole != "moderator_synthesis" && step.StepRole != "judge" {
				return res, fmt.Errorf("%w: %d consecutive agent turns reached limit %d", ErrLoopCircuitTripped, consecutiveAgents, policy.MaxConsecutiveAgentTurns)
			}

			req := AgentTurnRequest{
				OrgID:          in.OrgID,
				ConversationID: convID,
				SpaceID:        in.SpaceID,
				Mode:           mode,
				Round:          step.Round,
				StepRole:       step.StepRole,
				Agent:          ag,
				Prompt:         in.TriggerContent,
				History:        cloneMessages(history),
				PriorOutputs:   cloneOutputs(res.Outputs),
			}
			resp, err := o.executor.ExecuteTurn(runCtx, req)
			if err != nil {
				if execHandle.stopped.Load() {
					return res, ErrRoomStopped
				}
				return res, err
			}
			if err := checkCancelled(); err != nil {
				return res, err
			}

			_, err = recordOutput(step.Round, step.StepRole, step.MessageKind, ag, resp)
			if err != nil {
				return res, err
			}
			if mode == ModeModerator && step.StepRole == "moderator_dispatch" {
				assigned := resolveMentionedAgents(activeAgents, resp.AssignedAgents, resp.ContentMD)
				filtered := make([]AgentProfile, 0, len(assigned))
				for _, target := range assigned {
					if target.ID != ag.ID && target.Slug != ag.Slug {
						filtered = append(filtered, target)
					}
				}
				if len(filtered) > 0 {
					moderatorAssigned = filtered
				}
			}
			if policy.DailyBudgetCents > 0 && spentCents > policy.DailyBudgetCents {
				return res, fmt.Errorf("%w: spent %d cents exceeded daily limit %d cents", ErrBudgetExceeded, spentCents, policy.DailyBudgetCents)
			}
		}
	}

	if o.bridge != nil && res.LastSeq > 0 {
		_ = o.bridge.UpdateLastSeq(runCtx, convID, res.LastSeq)
	}
	return res, nil
}

// StopRoom is the one-click room Kill Switch.
// It cancels all in-flight goroutines for roomID and waits up to <= 3s for them to exit.
func (o *Orchestrator) StopRoom(roomID string) StopRoomResult {
	start := time.Now()
	roomID = strings.TrimSpace(roomID)
	if o == nil || roomID == "" {
		return StopRoomResult{RoomID: roomID, AllStopped: true}
	}

	o.mu.Lock()
	execMap := o.activeRooms[roomID]
	handles := make([]*activeRoomExec, 0, len(execMap))
	for _, h := range execMap {
		handles = append(handles, h)
	}
	o.mu.Unlock()

	for _, h := range handles {
		h.stopped.Store(true)
		h.cancel()
	}

	timeout := o.killSwitchTimeout
	if timeout <= 0 || timeout > 3*time.Second {
		timeout = DefaultKillSwitchTimeout
	}
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()

	allStopped := true
	for _, h := range handles {
		select {
		case <-h.done:
		case <-deadline.C:
			allStopped = false
		}
		if !allStopped {
			break
		}
	}

	return StopRoomResult{
		RoomID:         roomID,
		CancelledCount: len(handles),
		ElapsedMs:      time.Since(start).Milliseconds(),
		AllStopped:     allStopped,
	}
}

// StopAllRooms triggers StopRoom for every active room (used on graceful shutdown).
func (o *Orchestrator) StopAllRooms() []StopRoomResult {
	if o == nil {
		return []StopRoomResult{}
	}
	o.mu.Lock()
	ids := make([]string, 0, len(o.activeRooms))
	for id := range o.activeRooms {
		ids = append(ids, id)
	}
	o.mu.Unlock()
	sort.Strings(ids)

	results := make([]StopRoomResult, 0, len(ids))
	for _, id := range ids {
		results = append(results, o.StopRoom(id))
	}
	return results
}

func (o *Orchestrator) registerExec(roomID string, cancel context.CancelFunc) *activeRoomExec {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.nextExecID++
	h := &activeRoomExec{
		id:     o.nextExecID,
		roomID: roomID,
		cancel: cancel,
		done:   make(chan struct{}),
	}
	if o.activeRooms[roomID] == nil {
		o.activeRooms[roomID] = make(map[uint64]*activeRoomExec)
	}
	o.activeRooms[roomID][h.id] = h
	return h
}

func (o *Orchestrator) unregisterExec(h *activeRoomExec) {
	if h == nil {
		return
	}
	h.cancel()
	close(h.done)

	o.mu.Lock()
	defer o.mu.Unlock()
	if m := o.activeRooms[h.roomID]; m != nil {
		delete(m, h.id)
		if len(m) == 0 {
			delete(o.activeRooms, h.roomID)
		}
	}
}

// DeterministicTurnExecutor provides a clean zero-API-key fallback TurnExecutor.
type DeterministicTurnExecutor struct{}

// ExecuteTurn produces a structured deterministic reply suitable for offline demos and tests.
func (DeterministicTurnExecutor) ExecuteTurn(ctx context.Context, req AgentTurnRequest) (AgentTurnResponse, error) {
	if err := ctx.Err(); err != nil {
		return AgentTurnResponse{}, err
	}
	switch req.StepRole {
	case "moderator_synthesis", "judge":
		var sb strings.Builder
		fmt.Fprintf(&sb, "**[%s · %s]** 汇总 %d 条观点：\n", req.Agent.Name, req.StepRole, len(req.PriorOutputs))
		for _, prior := range req.PriorOutputs {
			fmt.Fprintf(&sb, "- **%s** (%s): %s\n", prior.AgentName, prior.StepRole, truncateSingleLine(prior.ContentMD, 140))
		}
		return AgentTurnResponse{
			ContentMD:        strings.TrimSpace(sb.String()),
			PromptTokens:     80,
			CompletionTokens: 60,
			CostCents:        1,
		}, nil
	default:
		content := fmt.Sprintf("[%s · %s · R%d] 针对「%s」的回应（engine=%s）。",
			req.Agent.Name, req.StepRole, req.Round, truncateSingleLine(req.Prompt, 120), req.Agent.Engine)
		return AgentTurnResponse{
			ContentMD:        content,
			PromptTokens:     40,
			CompletionTokens: 30,
			CostCents:        1,
		}, nil
	}
}

// PGConversationBridge implements ConversationBridge directly over the microkernel
// conversations / conversation_participants / conversation_messages tables (0 duplicate tables).
type PGConversationBridge struct {
	pool              *pgxpool.Pool
	mu                sync.RWMutex
	onMessageAppended MessageObserver
}

// NewPGConversationBridge constructs a PGConversationBridge.
func NewPGConversationBridge(pool *pgxpool.Pool) *PGConversationBridge {
	return &PGConversationBridge{pool: pool}
}

// OnMessageAppended registers a callback invoked after every durably committed message append
// (e.g. to broadcast conversations.EventMessageCreated onto conversations.Hub).
func (b *PGConversationBridge) OnMessageAppended(fn MessageObserver) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.onMessageAppended = fn
	b.mu.Unlock()
}

// SetMessageObserver is an alias for OnMessageAppended.
func (b *PGConversationBridge) SetMessageObserver(fn MessageObserver) {
	b.OnMessageAppended(fn)
}

// AppendMessage atomically allocates seq via FOR UPDATE on conversations and appends to conversation_messages.
func (b *PGConversationBridge) AppendMessage(ctx context.Context, in AppendRoomMessageInput) (RoomMessage, error) {
	convID := strings.TrimSpace(in.ConversationID)
	if _, err := uuid.Parse(convID); err != nil {
		return RoomMessage{}, fmt.Errorf("%w: invalid conversation_id", ErrInvalidInput)
	}

	senderType := strings.TrimSpace(in.SenderType)
	if senderType == "" {
		senderType = "agent"
	}
	msgKind := strings.TrimSpace(in.MessageKind)
	if msgKind == "" {
		msgKind = "text"
	}
	direction := strings.TrimSpace(in.Direction)
	if direction == "" {
		direction = "internal"
	}
	sentAt := time.Now().UTC()
	if in.SentAt != nil && !in.SentAt.IsZero() {
		sentAt = in.SentAt.UTC()
	}
	tokenUsage := in.TokenUsage
	if len(tokenUsage) == 0 || !json.Valid(tokenUsage) {
		tokenUsage = json.RawMessage(`{}`)
	}

	// Only valid UUID mentions can be stored in PostgreSQL UUID[] column `mentions`.
	mentionUUIDs := make([]string, 0, len(in.Mentions))
	for _, m := range in.Mentions {
		if _, err := uuid.Parse(strings.TrimSpace(m)); err == nil {
			mentionUUIDs = append(mentionUUIDs, strings.TrimSpace(m))
		}
	}

	fts := db.SplitSearchQuery(in.ContentMD)

	tx, err := b.pool.Begin(ctx)
	if err != nil {
		return RoomMessage{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var currentSeq int64
	if err := tx.QueryRow(ctx, `
		SELECT last_seq FROM conversations WHERE id = $1::uuid FOR UPDATE
	`, convID).Scan(&currentSeq); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return RoomMessage{}, ErrNotFound
		}
		return RoomMessage{}, mapPGError(err)
	}

	participantID := strings.TrimSpace(in.SenderParticipantID)
	if participantID == "" && senderType == "agent" && in.SenderAgentID != "" {
		if _, err := uuid.Parse(in.SenderAgentID); err == nil {
			displayName := strings.TrimSpace(in.SenderDisplayName)
			if displayName == "" {
				displayName = in.SenderSlug
			}
			var pid string
			if err := tx.QueryRow(ctx, `
				INSERT INTO conversation_participants (
					conversation_id, subject_type, subject_id, role, status, external_handle, display_name
				)
				VALUES ($1::uuid, 'agent', $2::uuid, 'member', 'active', $3, $4)
				ON CONFLICT (conversation_id, subject_type, subject_id)
				DO UPDATE SET display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), conversation_participants.display_name)
				RETURNING id::text
			`, convID, in.SenderAgentID, nullableText(in.SenderSlug), nullableText(displayName)).Scan(&pid); err == nil {
				participantID = pid
			}
		}
	}

	nextSeq := currentSeq + 1
	var msg RoomMessage
	err = tx.QueryRow(ctx, `
		INSERT INTO conversation_messages (
			conversation_id, seq, external_message_id, direction, sent_at,
			sender_participant_id, sender_type, message_kind, content_md,
			mentions, run_id, status, token_usage,
			search_tokens, completed_at
		)
		VALUES (
			$1::uuid, $2, $3, $4, $5,
			$6::uuid, $7, $8, $9,
			$10::uuid[], $11::uuid, 'complete', $12::jsonb,
			to_tsvector('simple', $13) || to_tsvector('english', $14), $5
		)
		RETURNING
			id, conversation_id::text, seq, COALESCE(external_message_id, ''),
			direction, COALESCE(sender_participant_id::text, ''), sender_type,
			message_kind, content_md, COALESCE(mentions::text[], '{}'),
			token_usage, COALESCE(run_id::text, ''), sent_at
	`,
		convID, nextSeq, nullableText(in.ExternalMessageID), direction, sentAt,
		nullableUUID(participantID), senderType, msgKind, in.ContentMD,
		mentionUUIDs, nullableUUID(in.RunID), string(tokenUsage),
		fts.SimpleTerms, fts.EnglishTerms,
	).Scan(
		&msg.ID, &msg.ConversationID, &msg.Seq, &msg.ExternalMessageID,
		&msg.Direction, &msg.SenderParticipantID, &msg.SenderType,
		&msg.MessageKind, &msg.ContentMD, &msg.Mentions,
		&msg.TokenUsage, &msg.RunID, &msg.SentAt,
	)
	if err != nil {
		return RoomMessage{}, mapPGError(err)
	}
	msg.SenderAgentID = in.SenderAgentID
	msg.SenderSlug = in.SenderSlug
	if msg.Mentions == nil {
		msg.Mentions = []string{}
	}

	if _, err := tx.Exec(ctx, `
		UPDATE conversations
		SET last_seq = $2,
			last_message_at = GREATEST(COALESCE(last_message_at, $3), $3),
			updated_at = now()
		WHERE id = $1::uuid
	`, convID, nextSeq, sentAt); err != nil {
		return RoomMessage{}, mapPGError(err)
	}

	if err := tx.Commit(ctx); err != nil {
		return RoomMessage{}, err
	}
	b.mu.RLock()
	observer := b.onMessageAppended
	b.mu.RUnlock()
	if observer != nil {
		observer(ctx, msg)
	}
	return msg, nil
}

// ListMessages fetches ordered messages from conversation_messages after afterSeq.
func (b *PGConversationBridge) ListMessages(ctx context.Context, convID string, afterSeq int64, limit int) ([]RoomMessage, error) {
	convID = strings.TrimSpace(convID)
	if _, err := uuid.Parse(convID); err != nil {
		return nil, fmt.Errorf("%w: invalid conversation_id", ErrInvalidInput)
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}

	rows, err := b.pool.Query(ctx, `
		SELECT
			m.id, m.conversation_id::text, m.seq, COALESCE(m.external_message_id, ''),
			m.direction, COALESCE(m.sender_participant_id::text, ''), m.sender_type,
			COALESCE(CASE WHEN p.subject_type = 'agent' THEN p.subject_id::text ELSE '' END, ''),
			COALESCE(p.external_handle, ''),
			m.message_kind, m.content_md, COALESCE(m.mentions::text[], '{}'),
			m.token_usage, COALESCE(m.run_id::text, ''), m.sent_at
		FROM conversation_messages m
		LEFT JOIN conversation_participants p ON p.id = m.sender_participant_id
		WHERE m.conversation_id = $1::uuid AND m.seq > $2 AND m.deleted_at IS NULL
		ORDER BY m.seq ASC
		LIMIT $3
	`, convID, afterSeq, limit)
	if err != nil {
		return nil, mapPGError(err)
	}
	defer rows.Close()

	out := make([]RoomMessage, 0)
	for rows.Next() {
		var m RoomMessage
		if err := rows.Scan(
			&m.ID, &m.ConversationID, &m.Seq, &m.ExternalMessageID,
			&m.Direction, &m.SenderParticipantID, &m.SenderType,
			&m.SenderAgentID, &m.SenderSlug,
			&m.MessageKind, &m.ContentMD, &m.Mentions,
			&m.TokenUsage, &m.RunID, &m.SentAt,
		); err != nil {
			return nil, err
		}
		if m.Mentions == nil {
			m.Mentions = []string{}
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateLastSeq ensures conversations.last_seq is at least lastSeq.
func (b *PGConversationBridge) UpdateLastSeq(ctx context.Context, convID string, lastSeq int64) error {
	if _, err := uuid.Parse(strings.TrimSpace(convID)); err != nil {
		return fmt.Errorf("%w: invalid conversation_id", ErrInvalidInput)
	}
	_, err := b.pool.Exec(ctx, `
		UPDATE conversations
		SET last_seq = GREATEST(last_seq, $2), updated_at = now()
		WHERE id = $1::uuid
	`, convID, lastSeq)
	return mapPGError(err)
}

// MemoryConversationBridge is a thread-safe in-memory ConversationBridge useful for unit tests.
type MemoryConversationBridge struct {
	mu                sync.Mutex
	messages          map[string][]RoomMessage
	lastSeq           map[string]int64
	nextID            int64
	onMessageAppended MessageObserver
}

// NewMemoryConversationBridge creates an empty in-memory ConversationBridge.
func NewMemoryConversationBridge() *MemoryConversationBridge {
	return &MemoryConversationBridge{
		messages: make(map[string][]RoomMessage),
		lastSeq:  make(map[string]int64),
	}
}

// OnMessageAppended registers a callback invoked after each appended message.
func (m *MemoryConversationBridge) OnMessageAppended(fn MessageObserver) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.onMessageAppended = fn
	m.mu.Unlock()
}

// SetMessageObserver is an alias for OnMessageAppended.
func (m *MemoryConversationBridge) SetMessageObserver(fn MessageObserver) {
	m.OnMessageAppended(fn)
}

// AppendMessage appends a message in memory with monotonic seq per conversation.
func (m *MemoryConversationBridge) AppendMessage(ctx context.Context, in AppendRoomMessageInput) (RoomMessage, error) {
	m.mu.Lock()
	m.nextID++
	seq := m.lastSeq[in.ConversationID] + 1
	m.lastSeq[in.ConversationID] = seq
	mentions := append([]string(nil), in.Mentions...)
	if mentions == nil {
		mentions = []string{}
	}
	sentAt := time.Now().UTC()
	if in.SentAt != nil && !in.SentAt.IsZero() {
		sentAt = in.SentAt.UTC()
	}
	msg := RoomMessage{
		ID:                  m.nextID,
		ConversationID:      in.ConversationID,
		Seq:                 seq,
		ExternalMessageID:   in.ExternalMessageID,
		Direction:           defaultStr(in.Direction, "internal"),
		SenderParticipantID: in.SenderParticipantID,
		SenderType:          defaultStr(in.SenderType, "agent"),
		SenderAgentID:       in.SenderAgentID,
		SenderSlug:          in.SenderSlug,
		MessageKind:         defaultStr(in.MessageKind, "text"),
		ContentMD:           in.ContentMD,
		Mentions:            mentions,
		TokenUsage:          in.TokenUsage,
		RunID:               in.RunID,
		SentAt:              sentAt,
	}
	m.messages[in.ConversationID] = append(m.messages[in.ConversationID], msg)
	observer := m.onMessageAppended
	m.mu.Unlock()
	if observer != nil {
		observer(ctx, msg)
	}
	return msg, nil
}

// ListMessages returns in-memory messages for convID after afterSeq.
func (m *MemoryConversationBridge) ListMessages(_ context.Context, convID string, afterSeq int64, limit int) ([]RoomMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	src := m.messages[convID]
	out := make([]RoomMessage, 0, len(src))
	for _, msg := range src {
		if msg.Seq > afterSeq {
			out = append(out, msg)
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

// UpdateLastSeq advances the recorded last_seq for convID.
func (m *MemoryConversationBridge) UpdateLastSeq(_ context.Context, convID string, lastSeq int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if lastSeq > m.lastSeq[convID] {
		m.lastSeq[convID] = lastSeq
	}
	return nil
}

// --- Orchestrator helper functions ---

func isSupportedOrchestrationMode(mode string) bool {
	switch mode {
	case ModeMention, ModeRoundRobin, ModeModerator, ModeParallelSynthesis, ModeDebate, ModeRelay:
		return true
	default:
		return false
	}
}

func filterActiveAgents(agents []AgentProfile) []AgentProfile {
	out := make([]AgentProfile, 0, len(agents))
	for _, ag := range agents {
		st := strings.ToLower(strings.TrimSpace(ag.Status))
		if st == "" || st == ProfileStatusActive {
			out = append(out, ag)
		}
	}
	return out
}

func resolveMentionedAgents(agents []AgentProfile, explicit []string, content string) []AgentProfile {
	tokens := make([]string, 0, len(explicit)+4)
	for _, m := range explicit {
		if trimmed := strings.TrimPrefix(strings.TrimSpace(m), "@"); trimmed != "" {
			tokens = append(tokens, strings.ToLower(trimmed))
		}
	}
	for _, match := range reMentionToken.FindAllStringSubmatch(content, -1) {
		if len(match) >= 2 {
			tokens = append(tokens, strings.ToLower(match[1]))
		}
	}
	if len(tokens) == 0 {
		return []AgentProfile{}
	}

	out := make([]AgentProfile, 0, len(tokens))
	seen := make(map[string]struct{}, len(tokens))
	for _, tok := range tokens {
		for _, ag := range agents {
			if strings.EqualFold(ag.Slug, tok) || strings.EqualFold(ag.ID, tok) || strings.EqualFold(ag.Name, tok) {
				key := ag.Slug
				if key == "" {
					key = ag.ID
				}
				if _, ok := seen[key]; !ok {
					seen[key] = struct{}{}
					out = append(out, ag)
				}
				break
			}
		}
	}
	return out
}

func rotateRoundRobin(agents []AgentProfile, history []RoomMessage) []AgentProfile {
	if len(agents) <= 1 {
		return append([]AgentProfile(nil), agents...)
	}
	lastIdx := -1
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].SenderType != "agent" {
			continue
		}
		for idx, ag := range agents {
			if (history[i].SenderAgentID != "" && history[i].SenderAgentID == ag.ID) ||
				(history[i].SenderSlug != "" && strings.EqualFold(history[i].SenderSlug, ag.Slug)) {
				lastIdx = idx
				break
			}
		}
		if lastIdx >= 0 {
			break
		}
	}
	start := (lastIdx + 1) % len(agents)
	out := make([]AgentProfile, 0, len(agents))
	for i := 0; i < len(agents); i++ {
		out = append(out, agents[(start+i)%len(agents)])
	}
	return out
}

func pickModeratorAndPeers(agents []AgentProfile, moderatorID string) (AgentProfile, []AgentProfile) {
	modIdx := findModeratorIndex(agents, moderatorID)
	if modIdx < 0 {
		modIdx = 0
	}
	mod := agents[modIdx]
	peers := make([]AgentProfile, 0, len(agents)-1)
	for i, ag := range agents {
		if i != modIdx {
			peers = append(peers, ag)
		}
	}
	return mod, peers
}

func pickModeratorForSynthesis(agents []AgentProfile, moderatorID string) (AgentProfile, []AgentProfile, bool) {
	modIdx := findModeratorIndex(agents, moderatorID)
	if modIdx >= 0 && len(agents) > 1 {
		mod := agents[modIdx]
		panelists := make([]AgentProfile, 0, len(agents)-1)
		for i, ag := range agents {
			if i != modIdx {
				panelists = append(panelists, ag)
			}
		}
		return mod, panelists, true
	}
	return agents[0], append([]AgentProfile(nil), agents...), false
}

func pickDebateRoles(agents []AgentProfile, moderatorID string) (pro, con, judge *AgentProfile) {
	if len(agents) == 0 {
		return nil, nil, nil
	}
	modIdx := findModeratorIndex(agents, moderatorID)
	var debaters []AgentProfile
	if modIdx >= 0 {
		j := agents[modIdx]
		judge = &j
		for i, ag := range agents {
			if i != modIdx {
				debaters = append(debaters, ag)
			}
		}
	} else if len(agents) >= 3 {
		j := agents[len(agents)-1]
		judge = &j
		debaters = agents[:len(agents)-1]
	} else {
		debaters = agents
	}
	if len(debaters) >= 1 {
		p := debaters[0]
		pro = &p
	}
	if len(debaters) >= 2 {
		c := debaters[1]
		con = &c
	}
	return pro, con, judge
}

func findModeratorIndex(agents []AgentProfile, moderatorID string) int {
	target := strings.TrimSpace(moderatorID)
	if target != "" {
		for i, ag := range agents {
			if strings.EqualFold(ag.ID, target) || strings.EqualFold(ag.Slug, target) {
				return i
			}
		}
	}
	for i, ag := range agents {
		if hasCapabilityRole(ag.Capabilities, "moderator") || hasCapabilityRole(ag.Capabilities, "judge") {
			return i
		}
	}
	return -1
}

func hasCapabilityRole(raw json.RawMessage, role string) bool {
	if len(raw) == 0 {
		return false
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return false
	}
	if r, ok := m["role"].(string); ok && strings.EqualFold(strings.TrimSpace(r), role) {
		return true
	}
	if isMod, ok := m["moderator"].(bool); ok && isMod && role == "moderator" {
		return true
	}
	return false
}

func countTrailingAgentMessages(history []RoomMessage) int {
	count := 0
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].SenderType == "agent" {
			count++
		} else {
			break
		}
	}
	return count
}

func cloneMessages(src []RoomMessage) []RoomMessage {
	if len(src) == 0 {
		return []RoomMessage{}
	}
	out := make([]RoomMessage, len(src))
	copy(out, src)
	return out
}

func cloneOutputs(src []AgentOutput) []AgentOutput {
	if len(src) == 0 {
		return []AgentOutput{}
	}
	out := make([]AgentOutput, len(src))
	copy(out, src)
	return out
}

func truncateSingleLine(s string, maxRunes int) string {
	s = strings.Join(strings.Fields(s), " ")
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "..."
}

func defaultStr(v, fallback string) string {
	if strings.TrimSpace(v) == "" {
		return fallback
	}
	return strings.TrimSpace(v)
}
