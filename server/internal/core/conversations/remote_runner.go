package conversations

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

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
	Slug            string                 `json:"slug"`
	Name            string                 `json:"name,omitempty"`
	Kind            string                 `json:"kind,omitempty"`
	MaxSlots        int                    `json:"max_slots,omitempty"`
	ActiveSlots     int                    `json:"active_slots,omitempty"`
	Capabilities    map[string]any         `json:"capabilities,omitempty"`
	InstalledAgents []RemoteInstalledAgent `json:"installed_agents,omitempty"`
	LocalModels     []RemoteLocalModel     `json:"local_models,omitempty"`
	ConnectedAt     time.Time              `json:"connected_at"`
	LastSeenAt      time.Time              `json:"last_seen_at"`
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

// NodeDispatchBridge decouples core/conversations from ext/bridge (ComputeNodeWSHub) so the
// microkernel stays free of WebSocket transport dependencies while remaining strictly unidirectional.
type NodeDispatchBridge interface {
	DispatchRun(ctx context.Context, req RemoteDispatchRequest, emit func(RunEvent), approve HITLApprovalFunc) (RunResult, error)
	CancelRun(ctx context.Context, nodeSlug, runID, reason string) error
	IsNodeOnline(slug string) bool
	ListOnlineNodes() []OnlineComputeNode
}

// RemoteNodeRunnerConfig configures a RemoteNodeRunner.
type RemoteNodeRunnerConfig struct {
	Bridge            NodeDispatchBridge
	NodeSlug          string
	Engine            string
	DisplayName       string
	BillingMode       string
	SupportsLocalOnly bool
	DefaultWorkDir    string
	DefaultArgs       []string
	Timeout           time.Duration
	HITLApproval      HITLApprovalFunc
}

// RemoteNodeRunner implements AgentRunner by dispatching RunRequests to a connected
// compute node through NodeDispatchBridge, streaming events and forwarding Tier A HITL callbacks.
type RemoteNodeRunner struct {
	cfg RemoteNodeRunnerConfig
}

// Compile-time check ensuring *RemoteNodeRunner satisfies AgentRunner.
var _ AgentRunner = (*RemoteNodeRunner)(nil)

// NewRemoteNodeRunner constructs a RemoteNodeRunner bound to a NodeDispatchBridge.
func NewRemoteNodeRunner(cfg RemoteNodeRunnerConfig) *RemoteNodeRunner {
	cfg.NodeSlug = strings.TrimSpace(cfg.NodeSlug)
	cfg.Engine = normalizeEngineName(cfg.Engine)
	if cfg.Engine == "" {
		cfg.Engine = "acp:opencode"
	}
	if strings.TrimSpace(cfg.BillingMode) == "" {
		cfg.BillingMode = BillingModeBYOS
	}
	if len(cfg.DefaultArgs) > 0 {
		copied := make([]string, len(cfg.DefaultArgs))
		copy(copied, cfg.DefaultArgs)
		cfg.DefaultArgs = copied
	}
	return &RemoteNodeRunner{cfg: cfg}
}

// Engine returns the logical engine identifier targeted by this RemoteNodeRunner.
func (r *RemoteNodeRunner) Engine() string {
	if r == nil {
		return ""
	}
	return r.cfg.Engine
}

// Capabilities returns the capability profile for this remote compute node runner.
func (r *RemoteNodeRunner) Capabilities() RunnerCapabilities {
	if r == nil {
		return RunnerCapabilities{Locality: LocalityRemoteNode, Protocol: "remote-ws"}
	}
	display := strings.TrimSpace(r.cfg.DisplayName)
	if display == "" {
		if r.cfg.NodeSlug != "" {
			display = fmt.Sprintf("%s @ %s", r.cfg.Engine, r.cfg.NodeSlug)
		} else {
			display = r.cfg.Engine
		}
	}
	return RunnerCapabilities{
		Engine:            r.cfg.Engine,
		DisplayName:       display,
		Protocol:          "remote-ws",
		BillingMode:       defaultIfEmpty(r.cfg.BillingMode, BillingModeBYOS),
		SupportsStreaming: true,
		SupportsSteer:     r.cfg.Engine == "pi",
		SupportsFork:      r.cfg.Engine == "pi",
		SupportsHITL:      true,
		SupportsLocalOnly: r.cfg.SupportsLocalOnly,
		Locality:          LocalityRemoteNode,
	}
}

// Probe checks whether the target compute node is currently connected to the bridge.
func (r *RemoteNodeRunner) Probe(_ context.Context) ProbeResult {
	caps := r.Capabilities()
	if r == nil || r.cfg.Bridge == nil {
		return ProbeResult{
			Available: false,
			NodeSlug:  r.nodeSlug(),
			Error:     "node dispatch bridge is not configured",
			Caps:      caps,
		}
	}
	slug := r.nodeSlug()
	if slug == "" {
		return ProbeResult{
			Available: false,
			Error:     "compute node slug is empty",
			Caps:      caps,
		}
	}
	online := r.cfg.Bridge.IsNodeOnline(slug)
	res := ProbeResult{
		Available: online,
		AuthReady: online,
		NodeSlug:  slug,
		Caps:      caps,
	}
	if !online {
		res.Error = fmt.Sprintf("compute node %q is offline", slug)
	}
	return res
}

// Run dispatches req to the target online compute node over NodeDispatchBridge,
// enforcing space local_only policy and propagating context cancellation as run.cancel.
func (r *RemoteNodeRunner) Run(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return RunResult{}, err
	}
	if r == nil || r.cfg.Bridge == nil {
		return RunResult{}, fmt.Errorf("%w: remote node dispatch bridge is nil", ErrRunnerUnavailable)
	}

	if resolveEffectiveSpacePolicy(ctx, req) == SpaceModelPolicyLocalOnly && !r.Capabilities().SupportsLocalOnly {
		return RunResult{}, fmt.Errorf("%w: remote runtime %q cannot run in local_only space", ErrLocalOnlyViolation, r.cfg.Engine)
	}

	nodeSlug := strings.TrimSpace(req.ComputeNodeSlug)
	if nodeSlug == "" {
		nodeSlug = strings.TrimSpace(req.Actor.ComputeNodeSlug)
	}
	if nodeSlug == "" {
		nodeSlug = strings.TrimSpace(req.Run.ComputeNodeID)
	}
	if nodeSlug == "" {
		nodeSlug = r.cfg.NodeSlug
	}
	if nodeSlug == "" {
		return RunResult{}, fmt.Errorf("%w: target compute node slug is required", ErrInvalid)
	}
	if !r.cfg.Bridge.IsNodeOnline(nodeSlug) {
		return RunResult{}, fmt.Errorf("%w: compute node %q is offline", ErrRunnerUnavailable, nodeSlug)
	}

	runID := strings.TrimSpace(req.Run.ID)
	if runID == "" {
		runID = uuid.NewString()
	}

	engine := normalizeEngineName(req.Run.Engine)
	if engine == "" {
		engine = r.cfg.Engine
	}
	// Strip "acp:" / "cli:" prefix to match desktop localCliAgents allowlist IDs (e.g. "opencode", "codex").
	dispatchEngine := stripEnginePrefix(engine)

	workDir := strings.TrimSpace(req.WorkDir)
	if workDir == "" {
		workDir = strings.TrimSpace(req.Actor.WorkDir)
	}
	if workDir == "" {
		workDir = strings.TrimSpace(req.Run.SessionDir)
	}
	if workDir == "" {
		workDir = r.cfg.DefaultWorkDir
	}

	if emit == nil {
		emit = func(RunEvent) {}
	}
	approve := resolveHITLApproval(ctx, req, r.cfg.HITLApproval)

	dispatchReq := RemoteDispatchRequest{
		NodeSlug:       nodeSlug,
		RunID:          runID,
		ConversationID: req.Conversation.ID,
		SpaceID:        req.SpaceID,
		Engine:         dispatchEngine,
		Args:           append([]string(nil), r.cfg.DefaultArgs...),
		WorkDir:        workDir,
		Prompt:         req.UserMessage.ContentMD,
		Timeout:        r.cfg.Timeout,
	}

	res, err := r.cfg.Bridge.DispatchRun(ctx, dispatchReq, emit, approve)
	if err != nil {
		if ctx.Err() != nil {
			cancelCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = r.cfg.Bridge.CancelRun(cancelCtx, nodeSlug, runID, "context canceled")
			cancel()
			return RunResult{}, ctx.Err()
		}
		return RunResult{}, err
	}
	return res, nil
}

func (r *RemoteNodeRunner) nodeSlug() string {
	if r == nil {
		return ""
	}
	return r.cfg.NodeSlug
}

func stripEnginePrefix(engine string) string {
	engine = strings.TrimSpace(strings.ToLower(engine))
	if strings.HasPrefix(engine, "acp:") {
		return strings.TrimPrefix(engine, "acp:")
	}
	if strings.HasPrefix(engine, "cli:") {
		return strings.TrimPrefix(engine, "cli:")
	}
	return engine
}
