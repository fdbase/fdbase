package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

// Execution locality, billing mode, space model policy, and HITL timeout constants.
const (
	LocalityServerProcess   = contracts.LocalityServerProcess
	LocalityServerContainer = contracts.LocalityServerContainer
	LocalityDesktopLocal    = contracts.LocalityDesktopLocal
	LocalityRemoteNode      = contracts.LocalityRemoteNode

	BillingModeBYOK      = contracts.BillingModeBYOK
	BillingModeBYOS      = contracts.BillingModeBYOS
	BillingModeLocalFree = contracts.BillingModeLocalFree

	SpaceModelPolicyAny       = contracts.SpaceModelPolicyAny
	SpaceModelPolicyLocalOnly = contracts.SpaceModelPolicyLocalOnly

	DefaultACPHITLTimeout = contracts.DefaultACPHITLTimeout

	RunModeExecute  = contracts.RunModeExecute
	RunModePlan     = contracts.RunModePlan
	RunModeDeepPlan = contracts.RunModeDeepPlan

	RunStatusQueued          = contracts.RunStatusQueued
	RunStatusRunning         = contracts.RunStatusRunning
	RunStatusWaitingApproval = contracts.RunStatusWaitingApproval
	RunStatusCompleted       = contracts.RunStatusCompleted
	RunStatusAborted         = contracts.RunStatusAborted
	RunStatusFailed          = contracts.RunStatusFailed

	ApprovalModeAuto         = contracts.ApprovalModeAuto
	ApprovalModeConfirmWrite = contracts.ApprovalModeConfirmWrite
	ApprovalModeConfirmAll   = contracts.ApprovalModeConfirmAll

	SenderUser    = contracts.SenderUser
	SenderAgent   = contracts.SenderAgent
	SenderContact = contracts.SenderContact
	SenderSystem  = contracts.SenderSystem

	MessageStatusStreaming = contracts.MessageStatusStreaming
	MessageStatusComplete  = contracts.MessageStatusComplete
	MessageStatusFailed    = contracts.MessageStatusFailed
	MessageStatusRedacted  = contracts.MessageStatusRedacted

	SyncPhaseCheckpoint = contracts.SyncPhaseCheckpoint
	SyncPhaseFinal      = contracts.SyncPhaseFinal

	EventMessageCreated   = contracts.EventMessageCreated
	EventRunStarted       = contracts.EventRunStarted
	EventRunCompleted     = contracts.EventRunCompleted
	EventRunFailed        = contracts.EventRunFailed
	EventRunAborted       = contracts.EventRunAborted
	EventKillSwitch       = contracts.EventKillSwitch
	EventStatus           = contracts.EventStatus
	EventContextCompacted = contracts.EventContextCompacted

	RunEventThinkingDelta = contracts.RunEventThinkingDelta
	RunEventTextDelta     = contracts.RunEventTextDelta
	RunEventToolStart     = contracts.RunEventToolStart
	RunEventToolUpdate    = contracts.RunEventToolUpdate
	RunEventToolEnd       = contracts.RunEventToolEnd
	RunEventStatus        = contracts.RunEventStatus
)

// Sentinel errors shared with internal/ext/contracts and internal/modules/conversations.
var (
	ErrNotFound           = contracts.ErrNotFound
	ErrConflict           = contracts.ErrConflict
	ErrInvalid            = contracts.ErrInvalid
	ErrAdmissionDenied    = contracts.ErrAdmissionDenied
	ErrRunnerUnavailable  = contracts.ErrRunnerUnavailable
	ErrLocalOnlyViolation = contracts.ErrLocalOnlyViolation
	ErrHITLTimeout        = contracts.ErrHITLTimeout
	ErrLeaseStale         = contracts.ErrLeaseStale
)

// Pure protocol type aliases re-exported from internal/ext/contracts.
type (
	AgentRunStatus           = contracts.AgentRunStatus
	RunEventType             = contracts.RunEventType
	RunEvent                 = contracts.RunEvent
	RunResult                = contracts.RunResult
	HITLPermissionRequest    = contracts.HITLPermissionRequest
	HITLPermissionDecision   = contracts.HITLPermissionDecision
	HITLApprovalFunc         = contracts.HITLApprovalFunc
	RunnerCapabilities       = contracts.RunnerCapabilities
	RuntimeInfo              = contracts.RuntimeInfo
	RuntimeLister            = contracts.RuntimeLister
	RemoteInstalledAgent     = contracts.RemoteInstalledAgent
	RemoteLocalModel         = contracts.RemoteLocalModel
	OnlineComputeNode        = contracts.OnlineComputeNode
	RemoteDispatchRequest    = contracts.RemoteDispatchRequest
	NodeDispatchBridge       = contracts.NodeDispatchBridge
	ComputeNodeBridge        = contracts.ComputeNodeBridge
	ToolDef                  = contracts.ToolDef
	CallerIdentity           = contracts.CallerIdentity
	ToolInvocation           = contracts.ToolInvocation
	CitationRef              = contracts.CitationRef
	ToolResult               = contracts.ToolResult
	ToolExecutor             = contracts.ToolExecutor
	AgentPolicy              = contracts.AgentPolicy
	ContextManifest          = contracts.ContextManifest
	SkillPrompt              = contracts.SkillPrompt
	Conversation             = contracts.Conversation
	Message                  = contracts.Message
	AgentRun                 = contracts.AgentRun
	Actor                    = contracts.Actor
	AgentRunRequest          = contracts.AgentRunRequest
	RunRequest               = contracts.RunRequest
	PromptContext            = contracts.PromptContext
	ContextProvider          = contracts.ContextProvider
	ContextProviderFunc      = contracts.ContextProviderFunc
	Runner                   = contracts.Runner
	RunnerFunc               = contracts.RunnerFunc
	ProbeResult              = contracts.ProbeResult
	AgentRunner              = contracts.AgentRunner
	ConversationSummaryStore = contracts.ConversationSummaryStore
	ConversationReadStore    = contracts.ConversationReadStore
	ConversationContextStore = contracts.ConversationContextStore
	CreateRunInput           = contracts.CreateRunInput
	UpdateRunSyncInput       = contracts.UpdateRunSyncInput
	ListRunsFilter           = contracts.ListRunsFilter
	AbortedRunRef            = contracts.AbortedRunRef
	KillSwitchResult         = contracts.KillSwitchResult
)

// WithHITLApproval attaches a HITLApprovalFunc callback to ctx.
func WithHITLApproval(ctx context.Context, fn HITLApprovalFunc) context.Context {
	return contracts.WithHITLApproval(ctx, fn)
}

// HITLApprovalFromContext reads a HITLApprovalFunc attached to ctx, if any.
func HITLApprovalFromContext(ctx context.Context) HITLApprovalFunc {
	return contracts.HITLApprovalFromContext(ctx)
}

// FormatJSON encodes arbitrary payloads as json.RawMessage.
func FormatJSON(v any) json.RawMessage {
	return contracts.FormatJSON(v)
}

// BuildDeterministicSummary produces a concise single-line summary from a Q/A turn.
func BuildDeterministicSummary(prevSummary, userMsg, assistantMsg string) string {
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

func defaultIfEmpty(val, fallback string) string {
	if val == "" {
		return fallback
	}
	return val
}

func singleLine(s string) string {
	return strings.TrimSpace(strings.Join(strings.Fields(s), " "))
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}

func truncateBytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	b := bytes.TrimSpace([]byte(s[:maxBytes]))
	return string(b) + "\n…[truncated]"
}
