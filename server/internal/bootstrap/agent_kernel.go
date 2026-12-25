package bootstrap

import (
	"context"
	"log/slog"
	"strings"

	apiagent "github.com/fdbase/fdbase/server/internal/api/agent"
	"github.com/fdbase/fdbase/server/internal/compose/aiwiring"
	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/server"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// initCoreAgentKernel boots the core Agent Execution Kernel (`RunnerRegistry`, `PiRPCRunner`,
// `ACPRunner`, `PGRunStore`, and headless `RunService`) independently of optional `ext-conversations`.
func initCoreAgentKernel(ctx context.Context, st *BuiltinBootstrapState, addCleanup func(func(context.Context))) {
	if st == nil || st.DBMgr == nil || st.DBMgr.Pooled() == nil {
		return
	}
	pool := st.DBMgr.Pooled()
	runtimeDriver, _ := GetService(st.Services, capRuntimeDriver)
	cBridge, _ := GetService(st.Services, capClusterBridge)
	computeNodeHub, _ := GetService(st.Services, capComputeNodeHub)
	runTokens, _ := GetService(st.Services, capRunTokens)
	nodeID, _ := GetService(st.Services, capNodeID)

	runnerReg, _ := GetService(st.Services, CapRunnerRegistry)
	if runnerReg == nil {
		tierAHITL := func(hCtx context.Context, req contracts.HITLPermissionRequest) (contracts.HITLPermissionDecision, error) {
			if approver := aiwiring.BuildTierAHITLApprover(st.ApprovalSvc, st.EventBus); approver != nil {
				return approver(hCtx, req)
			}
			return contracts.HITLPermissionDecision{Approved: false, Note: "approvals service unavailable"}, nil
		}
		runnerReg = agent.NewRunnerRegistry(
			agent.WithDefaultEngine("pi"), agent.WithNodeBridge(cBridge),
			agent.WithLocalDiscovery(agent.DiscoverLocalCLIAgents),
			agent.WithSpacePolicyResolver(func(pCtx context.Context, spaceID string) (string, error) {
				if strings.TrimSpace(spaceID) == "" {
					return agent.SpaceModelPolicyAny, nil
				}
				if p, ok := auth.PrincipalFromContext(pCtx); ok && strings.TrimSpace(p.Org.ID) != "" && st.GWStore != nil {
					return st.GWStore.SpaceModelPolicy(pCtx, p.Org.ID, spaceID)
				}
				if ext, ok := st.Store.(storage.ExtendedStore); ok {
					return ext.GetSpaceModelPolicy(pCtx, spaceID)
				}
				return agent.SpaceModelPolicyAny, nil
			}),
		)
		RegisterServerACPRunners(runnerReg, st.Cfg, runtimeDriver, tierAHITL)
	}
	var piRunner *agent.PiRPCRunner
	if runtimeDriver != nil && st.GWStore != nil && runTokens != nil {
		if pr, prErr := BuildPiRPCRunner(st.Cfg, runtimeDriver, st.GWStore, runTokens); prErr != nil {
			slog.Warn("agent kernel failed to initialize PiRPCRunner", "error", prErr)
		} else {
			piRunner = pr
			_ = runnerReg.Register(piRunner)
		}
	}
	if st.AIDeps != nil {
		st.AIDeps.RunnerRegistry, st.AIDeps.PiRunner = runnerReg, piRunner
	}
	runStore := agent.NewPGRunStore(pool)
	runSvc := agent.NewRunService(
		runStore, st.MemAdmission, aiwiring.BuildUnifiedConversationRunner(st.AIDeps),
		agent.WithRunOwnerNode(nodeID), agent.WithRunEventBus(st.EventBus), agent.WithRunRegistry(runnerReg),
	)
	SetService(st.Services, CapRunnerRegistry, runnerReg)
	SetService(st.Services, CapAgentRunService, runSvc)
	if st.Container != nil {
		ks := st.Container.RootScope().Fork("core:agent-kernel", extsdk.ScopeLevelHost)
		extruntime.Provide(ks, CapRunnerRegistry, runnerReg)
		extruntime.Provide(ks, CapRuntimeLister, drivers.RuntimeLister(runnerReg))
		extruntime.Provide(ks, CapAgentRunService, runSvc)
	}
	if computeNodeHub != nil {
		computeNodeHub.SetOnExternalRunEvent(func(ev bridge.ExternalRunEvent) {
			var convPub contracts.ConversationEventPublishFunc
			if st.Container != nil {
				convPub, _ = extruntime.LookupOne(st.Container, CapConversationEventPub)
			}
			runSvc.HandleExternalRunEvent(ev.RunID, ev.NodeSlug, ev.Kind, ev.Seq, ev.Event, convPub)
		})
	}
	if addCleanup != nil {
		addCleanup(func(sCtx context.Context) { _ = runSvc.Close(sCtx) })
	}
	probe := server.ProbePiRuntime(ctx, st.Cfg.PiBin)
	slog.Info("agent kernel initialized", "pi_rpc_runner_enabled", piRunner != nil, "pi_available", probe.Available, "pi_version", probe.Version)
}

func buildAgentHandler(rt ControlPlaneRuntime, auditSvc *coreops.AuditService, computeSvc *compute.Service) *apiagent.Handler {
	var runSvc *agent.RunService
	if rt.CordisContainer != nil {
		runSvc, _ = extruntime.LookupOne(rt.CordisContainer, CapAgentRunService)
	}
	h := &apiagent.Handler{
		Auth: rt.AuthSvc, Store: rt.Store, Gateway: rt.GWStore, Audit: auditSvc,
		Runs: runSvc, Compute: computeSvc, HA: rt.HABus,
	}
	if rt.CordisContainer != nil {
		if ar, ok := extruntime.LookupOne(rt.CordisContainer, CapAgentRoomsService); ok && ar != nil {
			h.SetAgentRooms(apibridge.NewAgentProfiles(ar))
		}
	}
	return h
}
