package drivers

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

const (
	// DefaultACPHITLTimeout is the hard ceiling for ACP and remote-node Tier A HITL approval callbacks.
	DefaultACPHITLTimeout = 5 * time.Minute
)

// ErrHITLTimeout is returned when an interactive HITL approval request exceeds its deadline.
var ErrHITLTimeout = errors.New("conversations: hitl permission request timed out")

// RunEventType enumerates incremental events emitted by an AgentRunner or remote compute node.
type RunEventType string

const (
	RunEventThinkingDelta RunEventType = "thinking_delta"
	RunEventTextDelta     RunEventType = "text_delta"
	RunEventToolStart     RunEventType = "tool_start"
	RunEventToolUpdate    RunEventType = "tool_update"
	RunEventToolEnd       RunEventType = "tool_end"
	RunEventStatus        RunEventType = "status"
)

// RunEvent is an incremental update emitted while executing an agent run.
type RunEvent struct {
	Type       RunEventType    `json:"type"`
	Delta      string          `json:"delta,omitempty"`
	ToolCallID string          `json:"tool_call_id,omitempty"`
	ToolName   string          `json:"tool_name,omitempty"`
	Payload    json.RawMessage `json:"payload,omitempty"`
}

// RunResult is the terminal output returned upon agent run completion.
type RunResult struct {
	ContentMD       string          `json:"content_md"`
	ContentJSON     json.RawMessage `json:"content_json,omitempty"`
	ToolMeta        json.RawMessage `json:"tool_meta,omitempty"`
	Citations       json.RawMessage `json:"citations,omitempty"`
	TokenUsage      json.RawMessage `json:"token_usage,omitempty"`
	SessionDir      string          `json:"session_dir,omitempty"`
	SummaryText     string          `json:"summary_text,omitempty"`
	ContextManifest json.RawMessage `json:"context_manifest,omitempty"`
}

// HITLPermissionRequest represents an interactive Tier A tool/permission approval prompt
// raised by an ACP subprocess or remote compute node during an active turn.
type HITLPermissionRequest struct {
	RunID          string          `json:"run_id"`
	ConversationID string          `json:"conversation_id"`
	SpaceID        string          `json:"space_id"`
	ToolName       string          `json:"tool_name"`
	Summary        string          `json:"summary"`
	Payload        json.RawMessage `json:"payload"`
}

// HITLPermissionDecision is the human/policy decision returned to an awaiting runner.
type HITLPermissionDecision struct {
	ApprovalID string `json:"approval_id"`
	Approved   bool   `json:"approved"`
	Note       string `json:"note,omitempty"`
}

// HITLApprovalFunc handles Tier A permission callbacks for ACP and remote-node runners.
type HITLApprovalFunc func(ctx context.Context, req HITLPermissionRequest) (HITLPermissionDecision, error)

// RemoteInstalledAgent mirrors a discovered CLI agent reported by a connected ComputeNode.
type RemoteInstalledAgent struct {
	ID           string   `json:"id"`
	DisplayName  string   `json:"display_name,omitempty"`
	Binary       string   `json:"binary,omitempty"`
	Available    bool     `json:"available"`
	Version      string   `json:"version,omitempty"`
	Protocol     string   `json:"protocol,omitempty"`
	AuthReady    bool     `json:"auth_ready"`
	Capabilities []string `json:"capabilities,omitempty"`
}

// RemoteLocalModel mirrors a loopback inference engine (Ollama / LM Studio / MLX / vLLM)
// reported by a connected ComputeNode.
type RemoteLocalModel struct {
	Engine    string   `json:"engine"`
	BaseURL   string   `json:"base_url,omitempty"`
	ProbeURL  string   `json:"probe_url,omitempty"`
	Protocol  string   `json:"protocol,omitempty"`
	Status    string   `json:"status"`
	LatencyMs int64    `json:"latency_ms,omitempty"`
	Models    []string `json:"models"`
}

// OnlineComputeNode is the live snapshot of a ComputeNode connected over Reverse WS.
type OnlineComputeNode struct {
	Slug              string                 `json:"slug"`
	Name              string                 `json:"name,omitempty"`
	Kind              string                 `json:"kind,omitempty"`
	ProtocolVersion   string                 `json:"protocol_version,omitempty"`
	MaxSlots          int                    `json:"max_slots,omitempty"`
	ActiveSlots       int                    `json:"active_slots,omitempty"`
	LocalCapabilities map[string]bool        `json:"local_capabilities,omitempty"`
	Capabilities      map[string]any         `json:"capabilities,omitempty"`
	InstalledAgents   []RemoteInstalledAgent `json:"installed_agents,omitempty"`
	LocalModels       []RemoteLocalModel     `json:"local_models,omitempty"`
	AllowedRootsCount int                    `json:"allowed_roots_count,omitempty"`
	ConnectedAt       time.Time              `json:"connected_at"`
	LastSeenAt        time.Time              `json:"last_seen_at"`
}

// RemoteDispatchRequest is handed to NodeDispatchBridge to execute an agent run on a remote node.
type RemoteDispatchRequest struct {
	NodeSlug       string            `json:"node_slug"`
	RunID          string            `json:"run_id"`
	ConversationID string            `json:"conversation_id"`
	SpaceID        string            `json:"space_id"`
	Engine         string            `json:"engine"`
	Args           []string          `json:"args,omitempty"`
	WorkDir        string            `json:"cwd,omitempty"`
	Prompt         string            `json:"prompt,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
	Timeout        time.Duration     `json:"timeout,omitempty"`
}

// Execution locality and space model policy constants shared across Layer 1/2 fabric & runners.
const (
	LocalityServerProcess   = "server_process"
	LocalityServerContainer = "server_container"
	LocalityDesktopLocal    = "desktop_local"
	LocalityRemoteNode      = "remote_node"

	BillingModeBYOK      = "byok_api"
	BillingModeBYOS      = "byos_subscription"
	BillingModeLocalFree = "local_free"

	SpaceModelPolicyAny       = "any"
	SpaceModelPolicyLocalOnly = "local_only"
)

// RunnerCapabilities describes what an AgentRunner implementation supports so the
// control plane and Web OS can negotiate features and enforce data-residency policies.
type RunnerCapabilities struct {
	Engine            string   `json:"engine"` // "pi" | "acp:opencode" | "acp:codex" | "acp:dsh" | ...
	DisplayName       string   `json:"display_name"`
	Protocol          string   `json:"protocol"`     // "pi-rpc" | "acp-stdio" | "acp-http" | "remote-ws" | "gateway-native"
	BillingMode       string   `json:"billing_mode"` // "byok_api" | "byos_subscription" | "local_free"
	SupportsStreaming bool     `json:"supports_streaming"`
	SupportsSteer     bool     `json:"supports_steer"`
	SupportsFork      bool     `json:"supports_fork"`
	SupportsHITL      bool     `json:"supports_hitl"`
	SupportsLocalOnly bool     `json:"supports_local_only"` // true only if context never leaves local/private boundary
	Locality          string   `json:"locality"`            // "server_process" | "server_container" | "desktop_local" | "remote_node"
	Tools             []string `json:"tools,omitempty"`
}

// RuntimeInfo is the unified runtime view returned by GET /api/v1/runtimes, aggregating
// built-in server runners, discovered local CLI agents, and online remote compute nodes.
type RuntimeInfo struct {
	Engine         string             `json:"engine"`
	DisplayName    string             `json:"display_name"`
	Protocol       string             `json:"protocol"`
	BillingMode    string             `json:"billing_mode"`
	Locality       string             `json:"locality"`
	NodeSlug       string             `json:"node_slug,omitempty"`
	NodeName       string             `json:"node_name,omitempty"`
	Available      bool               `json:"available"`
	AuthReady      bool               `json:"auth_ready"`
	Version        string             `json:"version,omitempty"`
	Binary         string             `json:"binary,omitempty"`
	Error          string             `json:"error,omitempty"`
	AllowedInSpace bool               `json:"allowed_in_space"`
	BlockedReason  string             `json:"blocked_reason,omitempty"`
	Capabilities   RunnerCapabilities `json:"capabilities"`
	LocalModels    []RemoteLocalModel `json:"local_models,omitempty"`
}

// RuntimeLister exposes live available runtimes for Layer 1/2 api/fabric without importing modules/conversations.
type RuntimeLister interface {
	ListRuntimes(ctx context.Context, modelPolicy string) []RuntimeInfo
}

type hitlApprovalCtxKey struct{}

// WithHITLApproval attaches a HITLApprovalFunc callback to ctx.
func WithHITLApproval(ctx context.Context, fn HITLApprovalFunc) context.Context {
	return context.WithValue(ctx, hitlApprovalCtxKey{}, fn)
}

// HITLApprovalFromContext reads a HITLApprovalFunc attached to ctx, if any.
func HITLApprovalFromContext(ctx context.Context) HITLApprovalFunc {
	if ctx == nil {
		return nil
	}
	fn, _ := ctx.Value(hitlApprovalCtxKey{}).(HITLApprovalFunc)
	return fn
}

// NodeDispatchBridge decouples agent harness modules from ext/bridge (ComputeNodeWSHub)
// while keeping the dependency graph strictly unidirectional.
type NodeDispatchBridge interface {
	DispatchRun(ctx context.Context, req RemoteDispatchRequest, emit func(RunEvent), approve HITLApprovalFunc) (RunResult, error)
	CancelRun(ctx context.Context, nodeSlug, runID, reason string) error
	IsNodeOnline(slug string) bool
	ListOnlineNodes() []OnlineComputeNode
}
