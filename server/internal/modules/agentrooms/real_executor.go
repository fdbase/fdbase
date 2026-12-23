package agentrooms

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// ErrRunnerNotApplicable signals that a RunnerTurnFunc does not handle the requested engine
// and RealTurnExecutor should fall through to CompleteWithGateway (or Fallback when enabled).
var ErrRunnerNotApplicable = errors.New("agentrooms: runner not applicable for turn")

// RunnerTurnFunc invokes a unified execution engine (e.g. conversations.RunnerRegistry)
// to execute a multi-agent room turn.
type RunnerTurnFunc func(ctx context.Context, req AgentTurnRequest, prompt string) (AgentTurnResponse, error)

// ChatTurnFunc invokes an LLM gateway client (e.g. gateway.Client) with assembled
// system and user prompts to execute a multi-agent room turn.
type ChatTurnFunc func(ctx context.Context, req AgentTurnRequest, systemPrompt, userPrompt string) (AgentTurnResponse, error)

// RealTurnExecutorConfig configures RealTurnExecutor using decoupled callbacks so
// mod-agent-rooms stays compliant with FDBase AST module boundaries.
type RealTurnExecutorConfig struct {
	// RunWithRunner executes turns through conversations.RunnerRegistry (pi / acp:* / cli:* / remote_node).
	RunWithRunner RunnerTurnFunc

	// CompleteWithGateway executes turns directly through core/gateway.Client when no subprocess
	// runner handles the profile or when RunWithRunner returns ErrRunnerNotApplicable.
	CompleteWithGateway ChatTurnFunc

	// Fallback is invoked when AllowFallback is true and no real backend is configured or applicable.
	// Defaults to DeterministicTurnExecutor{} when nil.
	Fallback TurnExecutor

	// AllowFallback enables graceful degradation to Fallback (e.g. zero-API-key sandboxes or tests).
	AllowFallback bool

	// MaxHistoryMessages caps how many prior room messages are serialized into the prompt (default 12).
	MaxHistoryMessages int
}

// RealTurnExecutor executes multi-agent room turns against real AI engines (RunnerRegistry / LLM Gateway)
// while keeping DeterministicTurnExecutor available as an explicit fallback for zero-key environments.
type RealTurnExecutor struct {
	cfg RealTurnExecutorConfig
}

var _ TurnExecutor = (*RealTurnExecutor)(nil)

// NewRealTurnExecutor constructs a RealTurnExecutor.
func NewRealTurnExecutor(cfg RealTurnExecutorConfig) *RealTurnExecutor {
	if cfg.Fallback == nil {
		cfg.Fallback = DeterministicTurnExecutor{}
	}
	if cfg.MaxHistoryMessages <= 0 {
		cfg.MaxHistoryMessages = 12
	}
	return &RealTurnExecutor{cfg: cfg}
}

// ExecuteTurn runs a single agent turn via RunWithRunner -> CompleteWithGateway -> optional Fallback.
func (e *RealTurnExecutor) ExecuteTurn(ctx context.Context, req AgentTurnRequest) (AgentTurnResponse, error) {
	if err := ctx.Err(); err != nil {
		return AgentTurnResponse{}, err
	}
	if e == nil {
		return DeterministicTurnExecutor{}.ExecuteTurn(ctx, req)
	}

	systemPrompt := BuildAgentSystemPrompt(req)
	userPrompt := BuildAgentUserPrompt(req, e.cfg.MaxHistoryMessages)

	var (
		resp    AgentTurnResponse
		err     error
		handled bool
	)

	// 1. Prefer unified RunnerRegistry callback when configured.
	if e.cfg.RunWithRunner != nil {
		combined := userPrompt
		if systemPrompt != "" {
			combined = systemPrompt + "\n\n---\n\n" + userPrompt
		}
		resp, err = e.cfg.RunWithRunner(ctx, req, combined)
		if err == nil {
			handled = true
		} else if !errors.Is(err, ErrRunnerNotApplicable) {
			if e.cfg.CompleteWithGateway == nil {
				if e.cfg.AllowFallback && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
					return e.cfg.Fallback.ExecuteTurn(ctx, req)
				}
				return AgentTurnResponse{}, err
			}
			// Fall through to gateway chat client when runner failed with non-context error.
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return AgentTurnResponse{}, err
			}
		}
	}

	// 2. Fallback or direct execution via LLM Gateway chat client.
	if !handled && e.cfg.CompleteWithGateway != nil {
		resp, err = e.cfg.CompleteWithGateway(ctx, req, systemPrompt, userPrompt)
		if err == nil {
			handled = true
		} else if !errors.Is(err, ErrRunnerNotApplicable) {
			if e.cfg.AllowFallback && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
				return e.cfg.Fallback.ExecuteTurn(ctx, req)
			}
			return AgentTurnResponse{}, err
		}
	}

	// 3. Explicit zero-key fallback if enabled.
	if !handled {
		if e.cfg.AllowFallback {
			return e.cfg.Fallback.ExecuteTurn(ctx, req)
		}
		return AgentTurnResponse{}, fmt.Errorf("%w: no real turn executor backend configured for engine %q", ErrRunnerNotApplicable, req.Agent.Engine)
	}

	// Normalize mentions, moderator assignments, and BYOS zero-cash-cost ledger rule.
	if len(resp.Mentions) == 0 && resp.ContentMD != "" {
		resp.Mentions = extractRoomMentions(resp.ContentMD)
	}
	if req.StepRole == StepRoleModeratorDispatch && len(resp.AssignedAgents) == 0 && len(resp.Mentions) > 0 {
		resp.AssignedAgents = append([]string(nil), resp.Mentions...)
	}
	billing := strings.ToLower(strings.TrimSpace(req.Agent.BillingMode))
	if billing == BillingModeBYOS || billing == BillingModeLocalFree {
		resp.CostCents = 0
	}

	return resp, nil
}

// ExtractTargetNodeSlug extracts an explicit compute node slug from AgentProfile.NodeSelector JSON.
func ExtractTargetNodeSlug(nodeSelector json.RawMessage) string {
	if len(nodeSelector) == 0 {
		return ""
	}
	var m map[string]any
	if json.Unmarshal(nodeSelector, &m) != nil || m == nil {
		return ""
	}
	for _, key := range []string{"node_slug", "compute_node_slug", "slug"} {
		if v, ok := m[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// BuildAgentSystemPrompt builds the role-aware system prompt for an agent participant in a room turn.
func BuildAgentSystemPrompt(req AgentTurnRequest) string {
	var sb strings.Builder
	name := defaultStr(req.Agent.Name, req.Agent.Slug)
	fmt.Fprintf(&sb, "You are %s (@%s) participating in a multi-agent room (mode=%s, round=%d, role=%s).",
		name, req.Agent.Slug, defaultStr(req.Mode, ModeMention), req.Round, defaultStr(req.StepRole, StepRoleResponder))
	if persona := strings.TrimSpace(req.Agent.PersonaMD); persona != "" {
		sb.WriteString("\n\nPersona & Instructions:\n")
		sb.WriteString(persona)
	}
	switch req.StepRole {
	case StepRoleModeratorDispatch:
		sb.WriteString("\n\nAs moderator, decide which agents should speak next by mentioning their @slug handles.")
	case StepRoleModeratorSynthesis, StepRoleJudge:
		sb.WriteString("\n\nSynthesize the prior agents' viewpoints into a clear, actionable conclusion.")
	case StepRolePro:
		sb.WriteString("\n\nArgue constructively in favor of the proposition with concrete evidence.")
	case StepRoleCon:
		sb.WriteString("\n\nChallenge the proposition critically, identifying risks and counter-arguments.")
	}
	return strings.TrimSpace(sb.String())
}

// BuildAgentUserPrompt builds the bounded room history + prior outputs + current trigger prompt.
func BuildAgentUserPrompt(req AgentTurnRequest, maxHistory int) string {
	if maxHistory <= 0 {
		maxHistory = 12
	}
	var sb strings.Builder

	if len(req.History) > 0 {
		start := 0
		if len(req.History) > maxHistory {
			start = len(req.History) - maxHistory
		}
		sb.WriteString("## Recent Room History\n")
		for _, m := range req.History[start:] {
			speaker := m.SenderType
			if m.SenderSlug != "" {
				speaker = "@" + m.SenderSlug
			}
			fmt.Fprintf(&sb, "- [%s]: %s\n", speaker, strings.TrimSpace(m.ContentMD))
		}
		sb.WriteString("\n")
	}

	if len(req.PriorOutputs) > 0 {
		sb.WriteString("## Earlier Agent Outputs in This Turn\n")
		for _, p := range req.PriorOutputs {
			fmt.Fprintf(&sb, "- %s (@%s, %s): %s\n", p.AgentName, p.AgentSlug, p.StepRole, strings.TrimSpace(p.ContentMD))
		}
		sb.WriteString("\n")
	}

	sb.WriteString("## Current Request\n")
	sb.WriteString(strings.TrimSpace(req.Prompt))
	return strings.TrimSpace(sb.String())
}

func extractRoomMentions(content string) []string {
	matches := reMentionToken.FindAllStringSubmatch(content, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		slug := strings.ToLower(strings.TrimSpace(m[1]))
		if slug == "" {
			continue
		}
		if _, exists := seen[slug]; exists {
			continue
		}
		seen[slug] = struct{}{}
		out = append(out, slug)
	}
	return out
}
