package conversations

import (
	"context"
	"encoding/json"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
)

// Thin compatibility aliases and forwarders delegating all Agent Execution Kernel types
// and implementations to internal/ext/contracts and internal/runtime/agent (ADR-0006 P1).

const (
	LocalityServerProcess   = agent.LocalityServerProcess
	LocalityServerContainer = agent.LocalityServerContainer
	LocalityDesktopLocal    = agent.LocalityDesktopLocal
	LocalityRemoteNode      = agent.LocalityRemoteNode

	BillingModeBYOK      = agent.BillingModeBYOK
	BillingModeBYOS      = agent.BillingModeBYOS
	BillingModeLocalFree = agent.BillingModeLocalFree

	SpaceModelPolicyAny       = agent.SpaceModelPolicyAny
	SpaceModelPolicyLocalOnly = agent.SpaceModelPolicyLocalOnly

	DefaultACPHITLTimeout = agent.DefaultACPHITLTimeout

	DefaultGatewayMaxToolTurns       = agent.DefaultGatewayMaxToolTurns
	MaxGatewayToolTurns              = agent.MaxGatewayToolTurns
	DefaultGatewayMaxHistoryMessages = agent.DefaultGatewayMaxHistoryMessages
	DefaultGatewayToolTimeout        = agent.DefaultGatewayToolTimeout

	DefaultPiBinary              = agent.DefaultPiBinary
	DefaultPiGracefulStopTimeout = agent.DefaultPiGracefulStopTimeout
	MaxPiGracefulStopTimeout     = agent.MaxPiGracefulStopTimeout
	RunEventUsage                = agent.RunEventUsage

	DefaultContextBudgetTokens = agent.DefaultContextBudgetTokens
	MinContextBudgetTokens     = agent.MinContextBudgetTokens
	MaxContextBudgetTokens     = agent.MaxContextBudgetTokens
	DefaultKeepRecentMessages  = agent.DefaultKeepRecentMessages
	MaxCompactedSummaryRunes   = agent.MaxCompactedSummaryRunes
)

var (
	ErrTokenIssuerRequired    = agent.ErrTokenIssuerRequired
	DefaultLocalCLIAgentSpecs = agent.DefaultLocalCLIAgentSpecs
)

// Pure contract & kernel type aliases (identical types across packages).
type (
	RunnerCapabilities     = contracts.RunnerCapabilities
	ProbeResult            = contracts.ProbeResult
	HITLPermissionRequest  = contracts.HITLPermissionRequest
	HITLPermissionDecision = contracts.HITLPermissionDecision
	HITLApprovalFunc       = contracts.HITLApprovalFunc
	AgentRunner            = contracts.AgentRunner
	RuntimeInfo            = contracts.RuntimeInfo
	RemoteInstalledAgent   = contracts.RemoteInstalledAgent
	RemoteLocalModel       = contracts.RemoteLocalModel
	OnlineComputeNode      = contracts.OnlineComputeNode
	RemoteDispatchRequest  = contracts.RemoteDispatchRequest
	NodeDispatchBridge     = contracts.NodeDispatchBridge
	ToolDef                = contracts.ToolDef
	CallerIdentity         = contracts.CallerIdentity
	ToolInvocation         = contracts.ToolInvocation
	CitationRef            = contracts.CitationRef
	ToolResult             = contracts.ToolResult
	ToolExecutor           = contracts.ToolExecutor
	SkillPrompt            = contracts.SkillPrompt
	PromptContext          = contracts.PromptContext
	ContextProvider        = contracts.ContextProvider
	ContextProviderFunc    = contracts.ContextProviderFunc

	SpacePolicyResolverFunc = agent.SpacePolicyResolverFunc
	LocalDiscoveryFunc      = agent.LocalDiscoveryFunc
	RegistryOption          = agent.RegistryOption
	RunnerRegistry          = agent.RunnerRegistry
	GatewayChatClient       = agent.GatewayChatClient
	GatewayRunnerConfig     = agent.GatewayRunnerConfig
	GatewayRunner           = agent.GatewayRunner
	TokenIssuerFunc         = agent.TokenIssuerFunc
	PiRunnerConfig          = agent.PiRunnerConfig
	PiRPCRunner             = agent.PiRPCRunner
	ACPMCPServerConfig      = agent.ACPMCPServerConfig
	LocalCLIAgentSpec       = agent.LocalCLIAgentSpec
	ACPRunnerConfig         = agent.ACPRunnerConfig
	ACPRunner               = agent.ACPRunner
	RemoteNodeRunnerConfig  = agent.RemoteNodeRunnerConfig
	RemoteNodeRunner        = agent.RemoteNodeRunner
	CompactionOutcome       = agent.CompactionOutcome
)

// Thin function forwarders into internal/runtime/agent and internal/ext/contracts.
func WithSpaceModelPolicy(ctx context.Context, policy string) context.Context {
	return agent.WithSpaceModelPolicy(ctx, policy)
}

func SpaceModelPolicyFromContext(ctx context.Context) string {
	return agent.SpaceModelPolicyFromContext(ctx)
}

func WithHITLApproval(ctx context.Context, fn HITLApprovalFunc) context.Context {
	return contracts.WithHITLApproval(ctx, fn)
}

func HITLApprovalFromContext(ctx context.Context) HITLApprovalFunc {
	return contracts.HITLApprovalFromContext(ctx)
}

func WithDefaultEngine(engine string) RegistryOption { return agent.WithDefaultEngine(engine) }
func WithNodeBridge(bridge NodeDispatchBridge) RegistryOption {
	return agent.WithNodeBridge(bridge)
}
func WithLocalDiscovery(fn LocalDiscoveryFunc) RegistryOption { return agent.WithLocalDiscovery(fn) }
func WithSpacePolicyResolver(fn SpacePolicyResolverFunc) RegistryOption {
	return agent.WithSpacePolicyResolver(fn)
}
func WithRemoteApproval(fn HITLApprovalFunc) RegistryOption { return agent.WithRemoteApproval(fn) }
func NewRunnerRegistry(opts ...RegistryOption) *RunnerRegistry {
	return agent.NewRunnerRegistry(opts...)
}
func NewGatewayRunner(cfg GatewayRunnerConfig) *GatewayRunner { return agent.NewGatewayRunner(cfg) }
func NewPiRPCRunner(cfg PiRunnerConfig) (*PiRPCRunner, error) { return agent.NewPiRPCRunner(cfg) }
func NewACPRunner(cfg ACPRunnerConfig) (*ACPRunner, error)    { return agent.NewACPRunner(cfg) }
func DiscoverLocalCLIAgents(ctx context.Context) []ProbeResult {
	return agent.DiscoverLocalCLIAgents(ctx)
}
func NewRemoteNodeRunner(cfg RemoteNodeRunnerConfig) *RemoteNodeRunner {
	return agent.NewRemoteNodeRunner(cfg)
}
func EstimateTokens(text string) int { return agent.EstimateTokens(text) }
func ResolveContextBudgetTokens(convPolicy json.RawMessage, agentPolicy *AgentPolicy) int {
	return agent.ResolveContextBudgetTokens(convPolicy, agentPolicy)
}
func ShouldAutoCompact(convPolicy json.RawMessage, agentPolicy *AgentPolicy) bool {
	return agent.ShouldAutoCompact(convPolicy, agentPolicy)
}
func CompactHistoryMessages(history []Message, existingSummary string, historyBudgetTokens, keepRecent int, force bool) CompactionOutcome {
	return agent.CompactHistoryMessages(history, existingSummary, historyBudgetTokens, keepRecent, force)
}
func BuildCompactSummary(existingSummary string, older []Message) string {
	return agent.BuildCompactSummary(existingSummary, older)
}
func BuildCompactPersonaSkillsHeader(policy *AgentPolicy, activatedSkills []SkillPrompt) string {
	return agent.BuildCompactPersonaSkillsHeader(policy, activatedSkills)
}
func FormatJSON(v any) json.RawMessage { return contracts.FormatJSON(v) }
