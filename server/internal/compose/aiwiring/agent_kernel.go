package aiwiring

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformmem "github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// CoreAgentKernelConfig supplies dependencies for assembling the core Agent Execution Kernel.
type CoreAgentKernelConfig struct {
	Store       storage.Store
	GWStore     *gateway.Store
	NodeBridge  contracts.NodeDispatchBridge
	RunStore    agent.RunStore
	Admission   *platformmem.Admission
	EventBus    drivers.EventBus
	AIDeps      *Deps
	NodeID      string
	RegisterACP func(reg *agent.RunnerRegistry, hitl contracts.HITLApprovalFunc)
	BuildPi     func() (contracts.AgentRunner, error)
}

// BuildCoreAgentKernel constructs the standalone Layer 1/2 RunnerRegistry and headless agent.Service
// without importing pgxpool or any Layer 3 conversations module.
func BuildCoreAgentKernel(cfg CoreAgentKernelConfig) (*agent.RunnerRegistry, *agent.Service) {
	tierAHITL := func(hCtx context.Context, req contracts.HITLPermissionRequest) (contracts.HITLPermissionDecision, error) {
		if cfg.AIDeps != nil {
			if approver := BuildTierAHITLApprover(cfg.AIDeps.ApprovalsSvc, cfg.EventBus); approver != nil {
				return approver(hCtx, req)
			}
		}
		return contracts.HITLPermissionDecision{Approved: false, Note: "approvals service unavailable"}, nil
	}
	runnerReg := agent.NewRunnerRegistry(
		agent.WithDefaultEngine("pi"),
		agent.WithNodeBridge(cfg.NodeBridge),
		agent.WithLocalDiscovery(agent.DiscoverLocalCLIAgents),
		agent.WithSpacePolicyResolver(func(pCtx context.Context, spaceID string) (string, error) {
			if strings.TrimSpace(spaceID) == "" {
				return agent.SpaceModelPolicyAny, nil
			}
			if p, ok := auth.PrincipalFromContext(pCtx); ok && strings.TrimSpace(p.Org.ID) != "" && cfg.GWStore != nil {
				return cfg.GWStore.SpaceModelPolicy(pCtx, p.Org.ID, spaceID)
			}
			if ext, ok := cfg.Store.(storage.ExtendedStore); ok {
				return ext.GetSpaceModelPolicy(pCtx, spaceID)
			}
			return agent.SpaceModelPolicyAny, nil
		}),
	)
	if cfg.RegisterACP != nil {
		cfg.RegisterACP(runnerReg, tierAHITL)
	}
	if cfg.BuildPi != nil {
		if pr, err := cfg.BuildPi(); err == nil && pr != nil {
			_ = runnerReg.Register(pr)
			if cfg.AIDeps != nil {
				cfg.AIDeps.PiRunner = pr
			}
		}
	}
	if cfg.AIDeps != nil {
		cfg.AIDeps.RunnerRegistry = runnerReg
	}
	agentSvc := agent.NewService(
		cfg.RunStore,
		cfg.Admission,
		BuildUnifiedConversationRunner(cfg.AIDeps),
		agent.WithOwnerNode(cfg.NodeID),
		agent.WithEventBus(cfg.EventBus),
		agent.WithRunnerRegistry(runnerReg),
	)
	return runnerReg, agentSvc
}

// AttachDesktopMirroredRunBridge relays desktop_local mirrored run stream events from
// ComputeNodeWSHub into a ConversationEventPublisher using core agent.RunStore.
func AttachDesktopMirroredRunBridge(computeNodeHub *bridge.ComputeNodeWSHub, runStore agent.RunStore, convHub contracts.ConversationEventPublisher) {
	if computeNodeHub == nil || runStore == nil || convHub == nil {
		return
	}
	type mirroredRunInfo struct{ convID, nodeSlug string }
	var mirroredRuns sync.Map
	computeNodeHub.SetOnExternalRunEvent(func(ev bridge.ExternalRunEvent) {
		var info mirroredRunInfo
		if cached, ok := mirroredRuns.Load(ev.RunID); ok {
			info = cached.(mirroredRunInfo)
		} else {
			rCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			run, err := runStore.GetRun(rCtx, ev.RunID)
			cancel()
			if err != nil || run.ExecutionLocality != agent.LocalityDesktopLocal || run.ConversationID == "" {
				return
			}
			var meta struct {
				ComputeNodeSlug string `json:"compute_node_slug"`
			}
			_ = json.Unmarshal(run.RunnerMeta, &meta)
			info = mirroredRunInfo{convID: run.ConversationID, nodeSlug: strings.TrimSpace(meta.ComputeNodeSlug)}
			mirroredRuns.Store(ev.RunID, info)
		}
		if info.nodeSlug != "" && info.nodeSlug != ev.NodeSlug {
			return
		}
		evType := string(ev.Event.Type)
		if evType == "" {
			evType = contracts.EventStatus
		}
		convHub.PublishEvent(info.convID, evType, map[string]any{
			"run_id": ev.RunID, "node_slug": ev.NodeSlug, "seq": ev.Seq,
			"delta": ev.Event.Delta, "tool_call_id": ev.Event.ToolCallID, "tool_name": ev.Event.ToolName, "payload": ev.Event.Payload,
		})
		switch ev.Kind {
		case "completed", "done", "failed", "error", "aborted":
			mirroredRuns.Delete(ev.RunID)
		}
	})
}
