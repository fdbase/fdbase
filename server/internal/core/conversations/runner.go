package conversations

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// Execution locality and billing mode constants aligned with 0005_intelligence_fabric.sql.
const (
	LocalityServerProcess   = "server_process"
	LocalityServerContainer = "server_container"
	LocalityElectronLocal   = "electron_local"
	LocalityRemoteNode      = "remote_node"

	BillingModeBYOK      = "byok_api"
	BillingModeBYOS      = "byos_subscription"
	BillingModeLocalFree = "local_free"

	SpaceModelPolicyAny       = "any"
	SpaceModelPolicyLocalOnly = "local_only"

	// DefaultACPHITLTimeout is the hard upper bound for waiting on an interactive
	// Tier A permission callback before automatically denying to prevent hung subprocesses.
	DefaultACPHITLTimeout = 5 * time.Minute

	defaultCLIProbeTimeout = 1500 * time.Millisecond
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
	Locality          string   `json:"locality"`            // "server_process" | "server_container" | "electron_local" | "remote_node"
	Tools             []string `json:"tools,omitempty"`
}

// ProbeResult carries the live availability and capability snapshot of a runner or CLI binary.
type ProbeResult struct {
	Available bool               `json:"available"`
	AuthReady bool               `json:"auth_ready"`
	Version   string             `json:"version,omitempty"`
	Binary    string             `json:"binary,omitempty"`
	NodeSlug  string             `json:"node_slug,omitempty"`
	Error     string             `json:"error,omitempty"`
	Caps      RunnerCapabilities `json:"capabilities"`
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

// AgentRunner embeds the existing Runner interface for zero breaking changes while
// adding engine identity, capability introspection, and live availability probing.
type AgentRunner interface {
	Runner
	Engine() string
	Capabilities() RunnerCapabilities
	Probe(ctx context.Context) ProbeResult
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

type spacePolicyCtxKey struct{}
type hitlApprovalCtxKey struct{}

// WithSpaceModelPolicy attaches a space model_policy ("any" | "local_only") to ctx.
func WithSpaceModelPolicy(ctx context.Context, policy string) context.Context {
	return context.WithValue(ctx, spacePolicyCtxKey{}, normalizeSpaceModelPolicy(policy))
}

// SpaceModelPolicyFromContext reads a space model_policy attached to ctx, or "" if unset.
func SpaceModelPolicyFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	v, _ := ctx.Value(spacePolicyCtxKey{}).(string)
	return normalizeSpaceModelPolicy(v)
}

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

func normalizeSpaceModelPolicy(policy string) string {
	switch strings.ToLower(strings.TrimSpace(policy)) {
	case SpaceModelPolicyLocalOnly:
		return SpaceModelPolicyLocalOnly
	case SpaceModelPolicyAny:
		return SpaceModelPolicyAny
	default:
		return ""
	}
}

func resolveEffectiveSpacePolicy(ctx context.Context, req RunRequest) string {
	if p := normalizeSpaceModelPolicy(req.SpaceModelPolicy); p != "" {
		return p
	}
	if p := normalizeSpaceModelPolicy(req.Actor.SpaceModelPolicy); p != "" {
		return p
	}
	if p := SpaceModelPolicyFromContext(ctx); p != "" {
		return p
	}
	return SpaceModelPolicyAny
}

func resolveHITLApproval(ctx context.Context, req RunRequest, fallback HITLApprovalFunc) HITLApprovalFunc {
	if req.HITLApproval != nil {
		return req.HITLApproval
	}
	if fn := HITLApprovalFromContext(ctx); fn != nil {
		return fn
	}
	return fallback
}

// SpacePolicyResolverFunc looks up a space's model_policy ("any" | "local_only") by space ID.
type SpacePolicyResolverFunc func(ctx context.Context, spaceID string) (string, error)

// LocalDiscoveryFunc discovers compliant CLI agents installed on the host.
type LocalDiscoveryFunc func(ctx context.Context) []ProbeResult

// RegistryOption configures a RunnerRegistry.
type RegistryOption func(*RunnerRegistry)

// WithDefaultEngine sets the default engine used when a RunRequest omits Engine (defaults to "pi").
func WithDefaultEngine(engine string) RegistryOption {
	return func(reg *RunnerRegistry) {
		if e := normalizeEngineName(engine); e != "" {
			reg.defaultEngine = e
		}
	}
}

// WithNodeBridge attaches a NodeDispatchBridge (e.g. ext/bridge.ComputeNodeWSHub) so
// RunnerRegistry can route remote-node runs and aggregate online compute nodes in ListRuntimes.
func WithNodeBridge(bridge NodeDispatchBridge) RegistryOption {
	return func(reg *RunnerRegistry) {
		reg.nodeBridge = bridge
	}
}

// WithLocalDiscovery overrides the host CLI discovery function used by ListRuntimes.
func WithLocalDiscovery(fn LocalDiscoveryFunc) RegistryOption {
	return func(reg *RunnerRegistry) {
		reg.discoverLocal = fn
	}
}

// WithSpacePolicyResolver injects a lookup function used when RunRequest does not carry SpaceModelPolicy.
func WithSpacePolicyResolver(fn SpacePolicyResolverFunc) RegistryOption {
	return func(reg *RunnerRegistry) {
		reg.spacePolicyResolver = fn
	}
}

// WithRemoteApproval sets the default HITLApprovalFunc used for remote-node dispatched runs.
func WithRemoteApproval(fn HITLApprovalFunc) RegistryOption {
	return func(reg *RunnerRegistry) {
		reg.remoteApproval = fn
	}
}

// RunnerRegistry manages multiple AgentRunner engines, routes RunRequests across built-in
// server engines and online remote compute nodes, enforces space local_only policies, and
// aggregates runtime availability for GET /api/v1/runtimes.
type RunnerRegistry struct {
	mu                  sync.RWMutex
	runners             map[string]AgentRunner
	defaultEngine       string
	nodeBridge          NodeDispatchBridge
	discoverLocal       LocalDiscoveryFunc
	spacePolicyResolver SpacePolicyResolverFunc
	remoteApproval      HITLApprovalFunc
}

// Compile-time assertion ensuring *RunnerRegistry satisfies Runner so it can be
// passed directly to conversations.NewService.
var _ Runner = (*RunnerRegistry)(nil)

// NewRunnerRegistry constructs a thread-safe RunnerRegistry.
func NewRunnerRegistry(opts ...RegistryOption) *RunnerRegistry {
	reg := &RunnerRegistry{
		runners:       make(map[string]AgentRunner),
		defaultEngine: "pi",
		discoverLocal: DiscoverLocalCLIAgents,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(reg)
		}
	}
	return reg
}

// Register registers or replaces an AgentRunner keyed by its normalized Engine() name.
func (reg *RunnerRegistry) Register(runner AgentRunner) error {
	if reg == nil {
		return fmt.Errorf("%w: runner registry is nil", ErrInvalid)
	}
	if runner == nil {
		return fmt.Errorf("%w: runner is nil", ErrInvalid)
	}
	engine := normalizeEngineName(runner.Engine())
	if engine == "" {
		return fmt.Errorf("%w: runner engine name is empty", ErrInvalid)
	}
	reg.mu.Lock()
	defer reg.mu.Unlock()
	reg.runners[engine] = runner
	return nil
}

// Unregister removes an AgentRunner by engine name.
func (reg *RunnerRegistry) Unregister(engine string) {
	if reg == nil {
		return
	}
	key := normalizeEngineName(engine)
	if key == "" {
		return
	}
	reg.mu.Lock()
	defer reg.mu.Unlock()
	delete(reg.runners, key)
}

// Get retrieves a registered AgentRunner by engine name.
func (reg *RunnerRegistry) Get(engine string) (AgentRunner, bool) {
	if reg == nil {
		return nil, false
	}
	key := normalizeEngineName(engine)
	if key == "" {
		return nil, false
	}
	reg.mu.RLock()
	defer reg.mu.RUnlock()
	r, ok := reg.runners[key]
	return r, ok
}

// SetNodeBridge attaches or replaces the NodeDispatchBridge after construction.
func (reg *RunnerRegistry) SetNodeBridge(bridge NodeDispatchBridge) {
	if reg == nil {
		return
	}
	reg.mu.Lock()
	defer reg.mu.Unlock()
	reg.nodeBridge = bridge
}

// ListRegistered returns all registered AgentRunners sorted deterministically by engine name.
func (reg *RunnerRegistry) ListRegistered() []AgentRunner {
	if reg == nil {
		return []AgentRunner{}
	}
	reg.mu.RLock()
	keys := make([]string, 0, len(reg.runners))
	for k := range reg.runners {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]AgentRunner, 0, len(keys))
	for _, k := range keys {
		out = append(out, reg.runners[k])
	}
	reg.mu.RUnlock()
	return out
}

// Resolve selects the concrete AgentRunner for req (either a RemoteNodeRunner when targeting
// a compute node or a registered server-side AgentRunner) and enforces space local_only policy.
func (reg *RunnerRegistry) Resolve(ctx context.Context, req RunRequest) (AgentRunner, error) {
	if reg == nil {
		return nil, ErrRunnerUnavailable
	}

	policy := resolveEffectiveSpacePolicy(ctx, req)
	reg.mu.RLock()
	resolver := reg.spacePolicyResolver
	bridge := reg.nodeBridge
	defaultEngine := reg.defaultEngine
	remoteApproval := reg.remoteApproval
	reg.mu.RUnlock()

	if policy == SpaceModelPolicyAny && normalizeSpaceModelPolicy(req.SpaceModelPolicy) == "" &&
		normalizeSpaceModelPolicy(req.Actor.SpaceModelPolicy) == "" && SpaceModelPolicyFromContext(ctx) == "" &&
		resolver != nil && strings.TrimSpace(req.SpaceID) != "" {
		if resolved, err := resolver(ctx, strings.TrimSpace(req.SpaceID)); err == nil {
			if norm := normalizeSpaceModelPolicy(resolved); norm != "" {
				policy = norm
			}
		}
	}

	engine := normalizeEngineName(req.Run.Engine)
	if engine == "" {
		engine = normalizeEngineName(req.Actor.Engine)
	}
	if engine == "" {
		engine = defaultEngine
	}
	if engine == "" {
		engine = "pi"
	}

	// Route to a remote compute node when ComputeNodeSlug or ComputeNodeID is explicitly targeted.
	nodeSlug := strings.TrimSpace(req.ComputeNodeSlug)
	if nodeSlug == "" {
		nodeSlug = strings.TrimSpace(req.Actor.ComputeNodeSlug)
	}
	if nodeSlug == "" {
		nodeSlug = strings.TrimSpace(req.Run.ComputeNodeID)
	}
	if nodeSlug != "" {
		if bridge == nil {
			return nil, fmt.Errorf("%w: remote compute node %q requested but node bridge is unavailable", ErrRunnerUnavailable, nodeSlug)
		}
		reqBilling := strings.TrimSpace(req.Run.BillingMode)
		if reqBilling == "" {
			reqBilling = strings.TrimSpace(req.Actor.BillingMode)
		}
		billingMode, supportsLocalOnly := resolveRemoteNodeCapabilities(bridge.ListOnlineNodes(), nodeSlug, engine, reqBilling)
		remote := NewRemoteNodeRunner(RemoteNodeRunnerConfig{
			Bridge:            bridge,
			NodeSlug:          nodeSlug,
			Engine:            engine,
			BillingMode:       billingMode,
			SupportsLocalOnly: supportsLocalOnly,
			HITLApproval:      remoteApproval,
		})
		if policy == SpaceModelPolicyLocalOnly && !remote.Capabilities().SupportsLocalOnly {
			return nil, fmt.Errorf("%w: remote runtime %q on node %q is blocked in local_only space", ErrLocalOnlyViolation, engine, nodeSlug)
		}
		return remote, nil
	}

	reg.mu.RLock()
	runner, ok := reg.runners[engine]
	if !ok && defaultEngine != "" && engine != defaultEngine {
		// Do not silently fall back when caller requested a specific unknown engine.
		runner = nil
	}
	reg.mu.RUnlock()

	if !ok || runner == nil {
		return nil, fmt.Errorf("%w: engine %q is not registered", ErrRunnerUnavailable, engine)
	}

	if policy == SpaceModelPolicyLocalOnly && !runner.Capabilities().SupportsLocalOnly {
		return nil, fmt.Errorf("%w: engine %q does not satisfy local_only space policy", ErrLocalOnlyViolation, engine)
	}
	return runner, nil
}

// Run resolves the appropriate AgentRunner for req, enforces space policy, and executes the run.
func (reg *RunnerRegistry) Run(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
	runner, err := reg.Resolve(ctx, req)
	if err != nil {
		return RunResult{}, err
	}
	if policy := resolveEffectiveSpacePolicy(ctx, req); policy != "" && req.SpaceModelPolicy == "" {
		req.SpaceModelPolicy = policy
	}
	return runner.Run(ctx, req, emit)
}

// ListRuntimes aggregates:
//  1. Registered built-in / server-hosted engines (via AgentRunner.Probe)
//  2. Locally discovered compliant CLI agents on the host (via DiscoverLocalCLIAgents)
//  3. Online remote ComputeNode proxies (via NodeDispatchBridge.ListOnlineNodes)
//
// Each entry is annotated with AllowedInSpace based on spaceModelPolicy ("local_only" blocks
// any runtime whose Capabilities.SupportsLocalOnly is false).
func (reg *RunnerRegistry) ListRuntimes(ctx context.Context, spaceModelPolicy string) []RuntimeInfo {
	if ctx == nil {
		ctx = context.Background()
	}
	policy := normalizeSpaceModelPolicy(spaceModelPolicy)
	if policy == "" {
		policy = SpaceModelPolicyAny
	}

	registered := reg.ListRegistered()
	reg.mu.RLock()
	discoverFn := reg.discoverLocal
	bridge := reg.nodeBridge
	reg.mu.RUnlock()

	runtimes := make([]RuntimeInfo, 0, len(registered)+8)
	seenServerEngines := make(map[string]struct{}, len(registered))

	// 1. Registered server-side engines.
	for _, r := range registered {
		probe := r.Probe(ctx)
		caps := probe.Caps
		if caps.Engine == "" {
			caps = r.Capabilities()
		}
		if caps.Engine == "" {
			caps.Engine = normalizeEngineName(r.Engine())
		}
		seenServerEngines[normalizeEngineName(caps.Engine)] = struct{}{}
		runtimes = append(runtimes, buildRuntimeInfoFromProbe(probe, caps, "", nil, policy))
	}

	// 2. Host-discovered compliant CLI agents not already covered by a registered runner.
	if discoverFn != nil {
		discovered := discoverFn(ctx)
		for _, probe := range discovered {
			eng := normalizeEngineName(probe.Caps.Engine)
			if eng == "" {
				continue
			}
			if _, exists := seenServerEngines[eng]; exists {
				continue
			}
			seenServerEngines[eng] = struct{}{}
			runtimes = append(runtimes, buildRuntimeInfoFromProbe(probe, probe.Caps, "", nil, policy))
		}
	}

	// 3. Online remote compute nodes and their installed BYOS CLI agents / local models.
	if bridge != nil {
		nodes := bridge.ListOnlineNodes()
		sort.Slice(nodes, func(i, j int) bool { return nodes[i].Slug < nodes[j].Slug })
		for _, node := range nodes {
			if len(node.InstalledAgents) == 0 {
				caps := RunnerCapabilities{
					Engine:            "remote:" + node.Slug,
					DisplayName:       defaultIfEmpty(node.Name, node.Slug),
					Protocol:          "remote-ws",
					BillingMode:       BillingModeLocalFree,
					SupportsStreaming: true,
					SupportsHITL:      true,
					SupportsLocalOnly: len(node.LocalModels) > 0,
					Locality:          LocalityRemoteNode,
				}
				probe := ProbeResult{
					Available: true,
					AuthReady: true,
					NodeSlug:  node.Slug,
					Caps:      caps,
				}
				runtimes = append(runtimes, buildRuntimeInfoFromProbe(probe, caps, node.Name, node.LocalModels, policy))
				continue
			}

			for _, ag := range node.InstalledAgents {
				if !ag.Available {
					continue
				}
				engineName := normalizeRemoteAgentEngine(ag.ID)
				billing, supportsLocalOnly := remoteAgentBillingAndLocalOnly(ag.ID, len(node.LocalModels) > 0)
				caps := RunnerCapabilities{
					Engine:            engineName,
					DisplayName:       defaultIfEmpty(ag.DisplayName, ag.ID),
					Protocol:          defaultIfEmpty(ag.Protocol, "remote-ws"),
					BillingMode:       billing,
					SupportsStreaming: true,
					SupportsSteer:     ag.ID == "pi",
					SupportsFork:      ag.ID == "pi",
					SupportsHITL:      true,
					SupportsLocalOnly: supportsLocalOnly,
					Locality:          LocalityRemoteNode,
					Tools:             append([]string(nil), ag.Capabilities...),
				}
				probe := ProbeResult{
					Available: ag.Available,
					AuthReady: ag.AuthReady,
					Version:   ag.Version,
					Binary:    ag.Binary,
					NodeSlug:  node.Slug,
					Caps:      caps,
				}
				runtimes = append(runtimes, buildRuntimeInfoFromProbe(probe, caps, node.Name, node.LocalModels, policy))
			}
		}
	}

	return runtimes
}

func buildRuntimeInfoFromProbe(
	probe ProbeResult,
	caps RunnerCapabilities,
	nodeName string,
	localModels []RemoteLocalModel,
	spacePolicy string,
) RuntimeInfo {
	allowed := true
	blockedReason := ""
	if spacePolicy == SpaceModelPolicyLocalOnly && !caps.SupportsLocalOnly {
		allowed = false
		blockedReason = "LOCAL_ONLY_VIOLATION"
	}
	var modelsCopy []RemoteLocalModel
	if len(localModels) > 0 {
		modelsCopy = make([]RemoteLocalModel, len(localModels))
		copy(modelsCopy, localModels)
	}
	return RuntimeInfo{
		Engine:         caps.Engine,
		DisplayName:    defaultIfEmpty(caps.DisplayName, caps.Engine),
		Protocol:       caps.Protocol,
		BillingMode:    defaultIfEmpty(caps.BillingMode, BillingModeBYOK),
		Locality:       defaultIfEmpty(caps.Locality, LocalityServerProcess),
		NodeSlug:       probe.NodeSlug,
		NodeName:       nodeName,
		Available:      probe.Available,
		AuthReady:      probe.AuthReady,
		Version:        probe.Version,
		Binary:         probe.Binary,
		Error:          probe.Error,
		AllowedInSpace: allowed,
		BlockedReason:  blockedReason,
		Capabilities:   caps,
		LocalModels:    modelsCopy,
	}
}

func normalizeEngineName(engine string) string {
	return strings.ToLower(strings.TrimSpace(engine))
}

func (reg *RunnerRegistry) resolveSpacePolicy(ctx context.Context, spaceID string) string {
	if reg == nil || strings.TrimSpace(spaceID) == "" {
		return ""
	}
	reg.mu.RLock()
	resolver := reg.spacePolicyResolver
	reg.mu.RUnlock()
	if resolver == nil {
		return ""
	}
	if resolved, err := resolver(ctx, strings.TrimSpace(spaceID)); err == nil {
		return normalizeSpaceModelPolicy(resolved)
	}
	return ""
}

func (reg *RunnerRegistry) remoteNodeSupportsLocalOnly(nodeSlug, engine, billingMode string) bool {
	if reg == nil || strings.TrimSpace(nodeSlug) == "" {
		return false
	}
	reg.mu.RLock()
	bridge := reg.nodeBridge
	reg.mu.RUnlock()
	if bridge == nil {
		return false
	}
	_, supportsLocalOnly := resolveRemoteNodeCapabilities(bridge.ListOnlineNodes(), nodeSlug, engine, billingMode)
	return supportsLocalOnly
}

func remoteAgentBillingAndLocalOnly(agentID string, hasLocalModels bool) (string, bool) {
	id := stripEnginePrefix(agentID)
	billing := BillingModeBYOS
	if id == "pi" || id == "opencode" || id == "dsh" || id == "goose" {
		billing = BillingModeBYOK
	}
	return billing, hasLocalModels && billing == BillingModeBYOK
}

func resolveRemoteNodeCapabilities(nodes []OnlineComputeNode, nodeSlug, engine, requestedBilling string) (string, bool) {
	nodeSlug = strings.TrimSpace(nodeSlug)
	normEngine := normalizeEngineName(engine)
	stripped := stripEnginePrefix(normEngine)
	reqBilling := strings.TrimSpace(requestedBilling)

	for _, node := range nodes {
		if node.Slug != nodeSlug {
			continue
		}
		hasLocalModels := len(node.LocalModels) > 0
		if len(node.InstalledAgents) == 0 {
			billing := defaultIfEmpty(reqBilling, BillingModeLocalFree)
			return billing, hasLocalModels
		}
		for _, ag := range node.InstalledAgents {
			if !ag.Available {
				continue
			}
			if normalizeRemoteAgentEngine(ag.ID) == normEngine || strings.EqualFold(strings.TrimSpace(ag.ID), stripped) {
				billing, supportsLocal := remoteAgentBillingAndLocalOnly(ag.ID, hasLocalModels)
				if reqBilling != "" {
					billing = reqBilling
					if reqBilling == BillingModeLocalFree && hasLocalModels {
						supportsLocal = true
					}
				}
				return billing, supportsLocal
			}
		}
		// Fallback when target engine is not explicitly listed in InstalledAgents.
		if reqBilling == BillingModeLocalFree && hasLocalModels {
			return BillingModeLocalFree, true
		}
		return defaultIfEmpty(reqBilling, BillingModeBYOS), false
	}
	return defaultIfEmpty(reqBilling, BillingModeBYOS), false
}

func normalizeRemoteAgentEngine(agentID string) string {
	id := strings.ToLower(strings.TrimSpace(agentID))
	if id == "" {
		return ""
	}
	if id == "pi" || strings.HasPrefix(id, "acp:") || strings.HasPrefix(id, "cli:") {
		return id
	}
	return "acp:" + id
}

var reSemverLike = regexp.MustCompile(`(?:^|[\s/vV])(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)`)

// probeBinaryVersion invokes binPath with versionArgs under a short timeout and minimal
// scrubbed environment (PATH only) so no control-plane or user credentials ever enter the probe.
func probeBinaryVersion(ctx context.Context, binPath string, versionArgs []string) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	pctx, cancel := context.WithTimeout(ctx, defaultCLIProbeTimeout)
	defer cancel()

	cmd := exec.CommandContext(pctx, binPath, versionArgs...)
	pathEnv := os.Getenv("PATH")
	if pathEnv == "" {
		pathEnv = "/usr/local/bin:/usr/bin:/bin"
	}
	cmd.Env = []string{
		"PATH=" + pathEnv,
		"NO_COLOR=1",
		"CI=1",
	}
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out

	err := cmd.Run()
	raw := strings.TrimSpace(out.String())
	if len(raw) > 256 {
		raw = raw[:256]
	}
	if m := reSemverLike.FindStringSubmatch(raw); len(m) == 2 {
		return m[1], nil
	}
	if err != nil {
		return "", fmt.Errorf("probe version failed: %w", err)
	}
	if idx := strings.IndexByte(raw, '\n'); idx >= 0 {
		raw = strings.TrimSpace(raw[:idx])
	}
	return raw, nil
}
