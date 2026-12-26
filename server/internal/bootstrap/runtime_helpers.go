package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/compose/aiwiring"
	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/refinery"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/compute"
	platformdb "github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// InitCoreAgentKernel builds and binds the standalone Layer 1/2 Agent Execution Kernel across all profiles.
func InitCoreAgentKernel(st *BuiltinBootstrapState, runtimeDriver drivers.RuntimeDriver, nodeBridge contracts.NodeDispatchBridge, runTokens *gateway.RunTokenManager, nodeID string) *agent.Service {
	if st == nil || st.DBMgr == nil || st.DBMgr.Pooled() == nil {
		return nil
	}
	runStore := agent.NewPGStore(st.DBMgr.Pooled())
	runnerReg, agentSvc := aiwiring.BuildCoreAgentKernel(aiwiring.CoreAgentKernelConfig{
		Store: st.Store, GWStore: st.GWStore, NodeBridge: nodeBridge, RunStore: runStore,
		Admission: st.MemAdmission, EventBus: st.EventBus, AIDeps: st.AIDeps, NodeID: nodeID,
		RegisterACP: func(reg *agent.RunnerRegistry, hitl contracts.HITLApprovalFunc) {
			RegisterServerACPRunners(reg, st.Cfg, runtimeDriver, hitl)
		},
		BuildPi: func() (contracts.AgentRunner, error) {
			if runtimeDriver == nil || st.GWStore == nil || runTokens == nil {
				return nil, nil
			}
			return BuildPiRPCRunner(st.Cfg, runtimeDriver, st.GWStore, runTokens)
		},
	})
	if st.Services != nil {
		SetService(st.Services, CapAgentRunStore, runStore)
		SetService(st.Services, CapAgentService, agentSvc)
		SetService(st.Services, CapRunnerRegistry, runnerReg)
	}
	if st.Container != nil {
		root := st.Container.RootScope()
		extruntime.Provide(root, CapAgentRunStore, runStore)
		extruntime.Provide(root, CapAgentService, agentSvc)
		extruntime.Provide(root, CapRunnerRegistry, runnerReg)
		extruntime.Provide(root, CapRuntimeLister, drivers.RuntimeLister(runnerReg))
		root.Defer(func(dCtx context.Context) error { return agentSvc.Close(dCtx) })
	}
	return agentSvc
}

// InitStore opens the PostgreSQL 17 dual-DSN manager and returns the core Store.
func InitStore(ctx context.Context, cfg config.Config) (storage.Store, *platformdb.Manager, func(), error) {
	if strings.TrimSpace(cfg.DatabaseURL) == "" {
		return nil, nil, nil, errors.New("FDBASE_DATABASE_URL (PostgreSQL 17) is required; no-database fallback mode is not supported")
	}

	poolCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	dbMgr, err := platformdb.NewManager(poolCtx, platformdb.Config{
		PooledURL: cfg.DatabaseURL,
		DirectURL: cfg.DatabaseDirectURL,
	})
	if err != nil {
		return nil, nil, nil, fmt.Errorf("postgres dual-dsn manager init failed: %w", err)
	}

	if err := dbMgr.Ping(poolCtx); err != nil {
		dbMgr.Close()
		return nil, nil, nil, fmt.Errorf("postgres ping failed: %w", err)
	}

	return storage.NewPostgresStore(dbMgr.Pooled()), dbMgr, dbMgr.Close, nil
}

// StartPartitionMaintainer periodically pre-creates monthly partitions for audit_logs and llm_usage_logs.
func StartPartitionMaintainer(ctx context.Context, dbMgr *platformdb.Manager) {
	ticker := time.NewTicker(12 * time.Hour)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			maintCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			if err := storage.EnsureMonthlyPartitions(maintCtx, dbMgr.Direct(), now.UTC()); err != nil {
				slog.Warn("periodic monthly partition ensure failed", "error", err)
			}
			cancel()
		}
	}
}

// InitRuntimeDriver selects the L2 compute/sandbox RuntimeDriver per configuration.
func InitRuntimeDriver(cfg config.Config) (drivers.RuntimeDriver, string, error) {
	mode := strings.ToLower(strings.TrimSpace(cfg.RuntimeDriver))
	if mode == drivers.DriverSupervisor || (mode == "" || mode == drivers.DriverProcess) && strings.TrimSpace(cfg.AgentSupervisorSocket) != "" {
		sockPath := strings.TrimSpace(cfg.AgentSupervisorSocket)
		if sockPath == "" {
			return nil, "", fmt.Errorf("FDBASE_RUNTIME_DRIVER=supervisor requires FDBASE_AGENT_SUPERVISOR_SOCKET")
		}
		return drivers.NewSupervisorRuntime(sockPath, cfg.AgentUID, cfg.AgentGID), compute.RuntimeDriverProcess, nil
	}
	if mode == "" || mode == drivers.DriverProcess {
		return drivers.NewProcessRuntime(cfg.AgentUID, cfg.AgentGID), compute.RuntimeDriverProcess, nil
	}

	switch mode {
	case drivers.DriverContainer, drivers.DriverDocker, drivers.DriverPodman, drivers.DriverRunsc:
		binary := strings.TrimSpace(cfg.RunnerBinary)
		if binary == "" || (mode == drivers.DriverPodman && binary == drivers.DefaultContainerBinary) {
			if mode == drivers.DriverPodman {
				binary = drivers.DriverPodman
			} else {
				binary = drivers.DefaultContainerBinary
			}
		}
		ociRuntime := strings.TrimSpace(cfg.RunnerOCIRuntime)
		if mode == drivers.DriverRunsc && ociRuntime == "" {
			ociRuntime = drivers.DriverRunsc
		}
		spacesRoot := filepath.Join(cfg.DataDir, "spaces")
		if abs, err := filepath.Abs(spacesRoot); err == nil {
			spacesRoot = abs
		}
		cr := drivers.NewContainerRuntime(drivers.ContainerRuntimeConfig{
			Binary:               binary,
			Image:                cfg.RunnerImage,
			AllowedSpaceRoots:    []string{spacesRoot},
			Network:              cfg.RunnerNetwork,
			AgentUID:             cfg.AgentUID,
			AgentGID:             cfg.AgentGID,
			DefaultMemoryLimitMB: cfg.RunnerMemoryLimitMB,
			DefaultPIDsLimit:     cfg.RunnerPIDsLimit,
			DefaultCPUs:          cfg.RunnerCPUs,
			DefaultOOMScoreAdj:   drivers.DefaultChildOOMScoreAdj,
			Runtime:              ociRuntime,
		})
		label := compute.RuntimeDriverDocker
		switch cr.Name() {
		case drivers.DriverPodman:
			label = compute.RuntimeDriverPodman
		case drivers.DriverRunsc:
			label = compute.RuntimeDriverRunsc
		}
		return cr, label, nil
	default:
		return nil, "", fmt.Errorf("unsupported FDBASE_RUNTIME_DRIVER %q (expected process|container|docker|podman|runsc)", cfg.RuntimeDriver)
	}
}

// ResolveAgentGatewayURL resolves the control-plane OpenAI gateway URL passed to agent runners.
// Prefers cfg.GatewayURL / FDBASE_GATEWAY_URL (for isolated agent networks) and falls back to 127.0.0.1:<Port>.
func ResolveAgentGatewayURL(cfg config.Config) string {
	raw := strings.TrimRight(strings.TrimSpace(cfg.GatewayURL), "/")
	if raw == "" {
		raw = strings.TrimRight(strings.TrimSpace(os.Getenv("FDBASE_GATEWAY_URL")), "/")
	}
	if raw != "" {
		if strings.HasSuffix(raw, gateway.OpenAIGatewayPrefix) {
			return raw
		}
		return raw + gateway.OpenAIGatewayPrefix
	}
	port := strings.TrimSpace(cfg.Port)
	if port == "" {
		port = "8080"
	}
	return fmt.Sprintf("http://127.0.0.1:%s%s", port, gateway.OpenAIGatewayPrefix)
}

// BuildPiRPCRunner constructs the production PiRPCRunner bound to RuntimeDriver and RunTokens.
func BuildPiRPCRunner(cfg config.Config, runtimeDriver drivers.RuntimeDriver, gwStore *gateway.Store, runTokens *gateway.RunTokenManager) (*agent.PiRPCRunner, error) {
	gatewayURL := ResolveAgentGatewayURL(cfg)
	tokenDir := filepath.Join(cfg.DataDir, "runtime", "tokens")

	return agent.NewPiRPCRunner(agent.PiRunnerConfig{
		Driver:         runtimeDriver,
		Binary:         cfg.PiBin,
		TokenDir:       tokenDir,
		GatewayURL:     gatewayURL,
		DefaultWorkDir: cfg.DataDir,
		WorkDirResolver: func(req agent.RunRequest) string {
			slug := strings.TrimSpace(req.Conversation.SpaceSlug)
			if slug == "" {
				slug = "org-all"
			}
			if dir, err := kb.EnsureSpaceRoot(cfg.DataDir, slug, slug, ""); err == nil && dir != "" {
				return dir
			}
			return cfg.DataDir
		},
		TokenIssuer: func(tCtx context.Context, req agent.RunRequest) (string, func(), error) {
			if runTokens == nil {
				return "", nil, fmt.Errorf("run token manager unavailable")
			}
			policy := gateway.ModelPolicyAny
			if gwStore != nil && req.SpaceID != "" {
				p, err := gwStore.SpaceModelPolicy(tCtx, req.OrgID, req.SpaceID)
				if err != nil {
					return "", nil, fmt.Errorf("resolve space model_policy: %w", err)
				}
				policy = p
			}
			tok, err := runTokens.Issue(gateway.RunTokenClaims{
				RunID:          req.Run.ID,
				OrgID:          req.OrgID,
				UserID:         req.Actor.UserID,
				SpaceID:        req.SpaceID,
				ConversationID: req.Conversation.ID,
				ModelPolicy:    policy,
			}, 0)
			if err != nil {
				return "", nil, err
			}
			runID := req.Run.ID
			return tok, func() {
				if runID != "" {
					runTokens.RevokeRun(runID)
				}
			}, nil
		},
		AgentUID:       cfg.AgentUID,
		AgentGID:       cfg.AgentGID,
		RequireDualUID: cfg.EffectiveRequireDualUID(),
	})
}

// RegisterServerACPRunners registers allowlisted open-source BYOK ACP CLI runners installed on PATH.
func RegisterServerACPRunners(
	reg *agent.RunnerRegistry,
	cfg config.Config,
	runtimeDriver drivers.RuntimeDriver,
	hitlApprover agent.HITLApprovalFunc,
) {
	if reg == nil {
		return
	}
	workDirResolver := func(req agent.RunRequest) string {
		slug := strings.TrimSpace(req.Conversation.SpaceSlug)
		if slug == "" {
			slug = "org-all"
		}
		if dir, err := kb.EnsureSpaceRoot(cfg.DataDir, slug, slug, ""); err == nil && dir != "" {
			return dir
		}
		return cfg.DataDir
	}
	for _, spec := range agent.DefaultLocalCLIAgentSpecs {
		if spec.Protocol != "acp-stdio" || len(spec.ACPArgs) == 0 || spec.BillingMode != agent.BillingModeBYOK {
			continue
		}
		if _, err := exec.LookPath(spec.Binary); err != nil {
			continue
		}
		r, err := agent.NewACPRunner(agent.ACPRunnerConfig{
			Engine:            spec.Engine,
			DisplayName:       spec.DisplayName,
			Binary:            spec.Binary,
			Args:              spec.ACPArgs,
			AllowedBinaries:   cfg.ACPAllowedBins,
			BillingMode:       spec.BillingMode,
			SupportsLocalOnly: spec.SupportsLocalOnly,
			HITLApproval:      hitlApprover,
			Driver:            runtimeDriver,
			DefaultWorkDir:    cfg.DataDir,
			WorkDirResolver:   workDirResolver,
			AgentUID:          cfg.AgentUID,
			AgentGID:          cfg.AgentGID,
			RequireDualUID:    cfg.EffectiveRequireDualUID(),
		})
		if err != nil {
			slog.Warn("skipping server ACP runner registration", "engine", spec.Engine, "error", err)
			continue
		}
		_ = reg.Register(r)
	}
}

// RegisterJobHandlers binds all 4 standard PG17 transactional queues to kernel & module services.
func RegisterJobHandlers(
	jobPool *platformjobs.WorkerPool,
	approvalSvc *approvals.Service,
	kbRefinery *refinery.RefineryService,
	wfSvc *workflows.Service,
	tablesStore *tables.Store,
	eventBus drivers.EventBus,
) {
	if jobPool == nil {
		return
	}
	RegisterCoreHITLJobHandler(jobPool, approvalSvc, eventBus, func() *workflows.Service { return wfSvc })
	RegisterRefineryJobHandlers(jobPool, kbRefinery)
	RegisterWorkflowJobHandler(jobPool, wfSvc)
	RegisterTablesJobHandler(jobPool, tablesStore)
}

// RegisterCoreHITLJobHandler registers the Layer 1 HITL resume queue handler.
func RegisterCoreHITLJobHandler(jobPool *platformjobs.WorkerPool, approvalSvc *approvals.Service, eventBus drivers.EventBus, getWorkflows func() *workflows.Service) {
	RegisterCoreHITLJobHandlerWithWire(jobPool, approvalSvc, eventBus, getWorkflows, nil)
}

// RegisterCoreHITLJobHandlerWithWire registers the Layer 1 HITL resume queue handler,
// including durable retry delivery for plugin `approval.decided` outbox jobs.
func RegisterCoreHITLJobHandlerWithWire(jobPool *platformjobs.WorkerPool, approvalSvc *approvals.Service, eventBus drivers.EventBus, getWorkflows func() *workflows.Service, wireHub *extwire.Hub) {
	if jobPool == nil {
		return
	}
	jobPool.RegisterQueue(platformjobs.QueueHITLResume, func(jCtx context.Context, job *platformjobs.Job) error {
		var wireOutbox wireApprovalOutboxPayload
		if err := json.Unmarshal(job.Payload, &wireOutbox); err == nil && wireOutbox.WireApprovalDecided && wireOutbox.PluginSlug != "" {
			if wireHub == nil {
				return fmt.Errorf("hitl_resume: wire hub unavailable for plugin %q", wireOutbox.PluginSlug)
			}
			return wireHub.DeliverApprovalNotification(jCtx, wireOutbox.PluginSlug, wireOutbox.Notification)
		}
		var p struct {
			ApprovalID   string `json:"approval_id"`
			OrgID        string `json:"org_id"`
			SpaceID      string `json:"space_id"`
			SpaceSlug    string `json:"space_slug"`
			Kind         string `json:"kind"`
			Status       string `json:"status"`
			Decision     string `json:"decision"`
			DecidedBy    string `json:"decided_by"`
			DecisionNote string `json:"decision_note"`
			RunID        string `json:"run_id"`
		}
		if err := json.Unmarshal(job.Payload, &p); err != nil {
			return fmt.Errorf("hitl_resume: invalid payload: %w", err)
		}
		if strings.TrimSpace(p.ApprovalID) == "" {
			return fmt.Errorf("hitl_resume: approval_id is required")
		}
		if approvalSvc != nil {
			if p.OrgID == "" {
				if req, gErr := approvalSvc.Get(jCtx, p.ApprovalID); gErr == nil {
					p.OrgID, p.SpaceID, p.SpaceSlug = req.OrgID, req.SpaceID, req.SpaceSlug
					if p.Kind == "" {
						p.Kind = req.Kind
					}
					if p.Status == "" {
						p.Status = req.Status
					}
				}
			}
			if p.OrgID != "" {
				if err := approvalSvc.RecordAudit(jCtx, approvals.AuditEntry{
					OrgID: p.OrgID, SpaceID: p.SpaceID, ActorType: "system", ActorID: "jobs:hitl_resume",
					Action: "approval.hitl_resumed", TargetType: "approval", TargetID: p.ApprovalID,
					Detail: map[string]any{
						"job_id": job.ID, "approval_id": p.ApprovalID, "kind": p.Kind, "status": p.Status,
						"decision": p.Decision, "decided_by": p.DecidedBy, "decision_note": p.DecisionNote, "run_id": p.RunID,
					},
				}); err != nil {
					return fmt.Errorf("hitl_resume: record audit: %w", err)
				}
			}
		}
		var wfSvc *workflows.Service
		if getWorkflows != nil {
			wfSvc = getWorkflows()
		}
		if wfSvc != nil && p.Kind == approvals.KindWorkflowGate {
			dec := strings.TrimSpace(p.Decision)
			if dec == "" {
				dec = strings.TrimSpace(p.Status)
			}
			if _, err := wfSvc.ResumeFromApproval(jCtx, p.ApprovalID, dec); err != nil &&
				!errors.Is(err, workflows.ErrNotFound) && !errors.Is(err, workflows.ErrRunNotWaiting) {
				return fmt.Errorf("hitl_resume: resume workflow: %w", err)
			}
		}
		if eventBus != nil {
			evData, _ := json.Marshal(map[string]any{
				"job_id": job.ID, "approval_id": p.ApprovalID, "org_id": p.OrgID, "space_id": p.SpaceID,
				"space_slug": p.SpaceSlug, "kind": p.Kind, "status": p.Status, "decision": p.Decision,
				"decided_by": p.DecidedBy, "decision_note": p.DecisionNote, "run_id": p.RunID,
			})
			subjectURI := ""
			if p.SpaceSlug != "" {
				subjectURI = fmt.Sprintf("fdb://%s/approvals/%s", p.SpaceSlug, p.ApprovalID)
			}
			if err := eventBus.Publish(jCtx, drivers.Event{
				SpecVersion: drivers.CloudEventsSpecVersion, Type: "approval.hitl.resumed",
				Source: "fdbase/jobs/hitl_resume", OrgID: p.OrgID, SpaceID: p.SpaceID,
				SubjectURI: subjectURI, Time: time.Now().UTC(), Data: evData,
			}); err != nil {
				return fmt.Errorf("hitl_resume: publish event: %w", err)
			}
		}
		return nil
	})
}

// RegisterRefineryJobHandlers registers the document refinery queues (owned by ext-refinery).
func RegisterRefineryJobHandlers(jobPool *platformjobs.WorkerPool, kbRefinery *refinery.RefineryService) {
	if jobPool == nil {
		return
	}
	handler := func(jCtx context.Context, job *platformjobs.Job) error {
		if kbRefinery == nil {
			return fmt.Errorf("refinery: kb refinery service unavailable")
		}
		var p struct {
			SpaceSlug      string                   `json:"space_slug"`
			RelPath        string                   `json:"rel_path"`
			SpaceID        string                   `json:"space_id"`
			Tier           string                   `json:"tier"`
			Force          bool                     `json:"force"`
			OCR            bool                     `json:"ocr"`
			SourceProvider string                   `json:"source_provider"`
			SourceKind     string                   `json:"source_kind"`
			SourceURI      string                   `json:"source_uri"`
			SourceRev      string                   `json:"source_rev"`
			RelPathHint    string                   `json:"rel_path_hint"`
			Chunks         []refinery.DocumentChunk `json:"chunks"`
		}
		if err := json.Unmarshal(job.Payload, &p); err != nil {
			return fmt.Errorf("refinery: invalid payload: %w", err)
		}
		if strings.TrimSpace(p.SpaceSlug) != "" && strings.TrimSpace(p.RelPath) != "" {
			_, err := kbRefinery.RefineFileWithOptions(jCtx, strings.TrimSpace(p.SpaceSlug), strings.TrimSpace(p.RelPath), refinery.RefineOptions{
				Tier: strings.TrimSpace(p.Tier), Force: p.Force, OCR: p.OCR, JobID: job.ID,
			})
			return err
		}
		if strings.TrimSpace(p.SpaceID) != "" && strings.TrimSpace(p.SourceURI) != "" {
			return kbRefinery.IndexPolymorphicChunks(jCtx, refinery.PolymorphicIndexInput{
				SpaceID: strings.TrimSpace(p.SpaceID), SourceProvider: strings.TrimSpace(p.SourceProvider),
				SourceKind: strings.TrimSpace(p.SourceKind), SourceURI: strings.TrimSpace(p.SourceURI),
				SourceRev: strings.TrimSpace(p.SourceRev), RelPathHint: strings.TrimSpace(p.RelPathHint), Chunks: p.Chunks,
			})
		}
		return fmt.Errorf("refinery: payload requires (space_slug, rel_path) or (space_id, source_uri)")
	}
	jobPool.RegisterQueue(platformjobs.QueueRefinery, handler)
	jobPool.RegisterQueue("refinery_fast", handler)
	jobPool.RegisterQueue("refinery_heavy", handler)
}

// RegisterWorkflowJobHandler registers the async workflow execution queue (owned by ext-workflows).
func RegisterWorkflowJobHandler(jobPool *platformjobs.WorkerPool, wfSvc *workflows.Service) {
	if jobPool == nil {
		return
	}
	jobPool.RegisterQueue(platformjobs.QueueWorkflowAsync, func(jCtx context.Context, job *platformjobs.Job) error {
		if wfSvc == nil {
			return fmt.Errorf("workflow_async: workflows service unavailable")
		}
		var p struct {
			WorkflowID   string          `json:"workflow_id"`
			ApprovalID   string          `json:"approval_id"`
			Decision     string          `json:"decision"`
			Depth        int             `json:"depth"`
			DedupeKey    string          `json:"dedupe_key"`
			TriggerEvent json.RawMessage `json:"trigger_event"`
			Force        bool            `json:"force"`
		}
		if err := json.Unmarshal(job.Payload, &p); err != nil {
			return fmt.Errorf("workflow_async: invalid payload: %w", err)
		}
		if wfID := strings.TrimSpace(p.WorkflowID); wfID != "" {
			_, err := wfSvc.TriggerRun(jCtx, wfID, workflows.TriggerRunInput{
				Depth: p.Depth, DedupeKey: strings.TrimSpace(p.DedupeKey), TriggerEvent: p.TriggerEvent, Force: p.Force,
			})
			return err
		}
		if appID := strings.TrimSpace(p.ApprovalID); appID != "" {
			if _, err := wfSvc.ResumeFromApproval(jCtx, appID, strings.TrimSpace(p.Decision)); err != nil && !errors.Is(err, workflows.ErrRunNotWaiting) {
				return err
			}
			return nil
		}
		return fmt.Errorf("workflow_async: payload requires workflow_id or approval_id")
	})
}

// RegisterTablesJobHandler registers the async table formula recalculation queue (owned by ext-tables).
func RegisterTablesJobHandler(jobPool *platformjobs.WorkerPool, tablesStore *tables.Store) {
	if jobPool == nil {
		return
	}
	jobPool.RegisterQueue(platformjobs.QueueTableRecalc, func(jCtx context.Context, job *platformjobs.Job) error {
		if tablesStore == nil {
			return fmt.Errorf("table_recalc: tables store unavailable")
		}
		var p struct {
			TableID   string   `json:"table_id"`
			RecordIDs []string `json:"record_ids"`
		}
		if err := json.Unmarshal(job.Payload, &p); err != nil {
			return fmt.Errorf("table_recalc: invalid payload: %w", err)
		}
		tableID := strings.TrimSpace(p.TableID)
		if tableID == "" {
			return fmt.Errorf("table_recalc: table_id is required")
		}
		if len(p.RecordIDs) > 0 {
			_, err := tablesStore.RecalculateRecords(jCtx, tableID, p.RecordIDs)
			return err
		}
		_, err := tablesStore.RecalculateTable(jCtx, tableID)
		return err
	})
}

func recordAsyncAudit(eCtx context.Context, approvalSvc *approvals.Service, entry approvals.AuditEntry) {
	if approvalSvc == nil {
		return
	}
	baseCtx := context.Background()
	if eCtx != nil {
		baseCtx = context.WithoutCancel(eCtx)
	}
	go func() {
		auditCtx, cancel := context.WithTimeout(baseCtx, 3*time.Second)
		defer cancel()
		_ = approvalSvc.RecordAudit(auditCtx, entry)
	}()
}

// ChannelApprovalAdapter bridges Channel Plugin Protocol v1.0 card_action & plaintext
// approval commands to microkernel approvals.Service.Decide with strict OrgID scoping,
// >=8-hex unique short-ID resolution, and space/approverRoles RBAC enforcement.
type ChannelApprovalAdapter struct {
	Approvals *approvals.Service
	Auth      *auth.Service
	OrgID     string
	PublicURL string
}

func (a *ChannelApprovalAdapter) DecideByShortID(ctx context.Context, shortID, actor, decision, note string) (channels.ApprovalDecisionResult, error) {
	if a == nil || a.Approvals == nil {
		return channels.ApprovalDecisionResult{}, channels.ErrDeciderUnavailable
	}
	authSvc := a.Auth
	if authSvc == nil && a.Approvals.Pool() != nil {
		authSvc = auth.NewService(a.Approvals.Pool(), nil, auth.WithAuthCacheTTL(0))
	}

	scopedOrgID := strings.TrimSpace(a.OrgID)
	var actorUser auth.User
	var haveActor bool
	if authSvc != nil {
		if u, uErr := authSvc.ResolveActiveActor(ctx, scopedOrgID, actor); uErr == nil {
			actorUser = u
			haveActor = true
			if scopedOrgID == "" {
				scopedOrgID = u.OrgID
			}
		}
	}

	targetID := strings.TrimSpace(shortID)
	targetReq, getErr := a.Approvals.Get(ctx, targetID)
	if getErr != nil {
		cleanPrefix := strings.ToLower(strings.ReplaceAll(targetID, "-", ""))
		if len(cleanPrefix) < 8 {
			return channels.ApprovalDecisionResult{}, fmt.Errorf("%w: approval short id prefix must be at least 8 characters", approvals.ErrInvalidInput)
		}
		if scopedOrgID == "" && a.Approvals.Pool() != nil {
			scopedOrgID = auth.LookupDefaultOrgIDPG(ctx, a.Approvals.Pool())
		}
		if scopedOrgID == "" {
			return channels.ApprovalDecisionResult{}, approvals.ErrNotFound
		}
		pending, listErr := a.Approvals.List(ctx, approvals.ListFilter{
			OrgID:  scopedOrgID,
			Status: approvals.StatusPending,
			Limit:  200,
		})
		if listErr != nil {
			return channels.ApprovalDecisionResult{}, listErr
		}
		var matches []approvals.ApprovalRequest
		for _, item := range pending {
			compact := strings.ToLower(strings.ReplaceAll(item.ID, "-", ""))
			if compact == cleanPrefix || strings.HasPrefix(compact, cleanPrefix) {
				matches = append(matches, item)
			}
		}
		if len(matches) == 0 {
			return channels.ApprovalDecisionResult{}, approvals.ErrNotFound
		}
		if len(matches) > 1 {
			return channels.ApprovalDecisionResult{}, fmt.Errorf("%w: ambiguous approval short id prefix %q matches %d requests", approvals.ErrInvalidInput, targetID, len(matches))
		}
		targetReq = matches[0]
		targetID = targetReq.ID
	}

	if scopedOrgID != "" && targetReq.OrgID != scopedOrgID {
		return channels.ApprovalDecisionResult{}, approvals.ErrNotFound
	}

	canonicalActor := strings.TrimSpace(actor)
	if authSvc != nil {
		if !haveActor {
			u, uErr := authSvc.ResolveActiveActor(ctx, targetReq.OrgID, actor)
			if uErr != nil {
				return channels.ApprovalDecisionResult{}, auth.ErrForbidden
			}
			actorUser = u
			haveActor = true
		}
		if actorUser.OrgID != targetReq.OrgID {
			return channels.ApprovalDecisionResult{}, auth.ErrForbidden
		}
		roleOK, rErr := a.Approvals.CanActorDecide(ctx, targetReq, actorUser.ID)
		if rErr != nil {
			return channels.ApprovalDecisionResult{}, rErr
		}
		if !roleOK {
			return channels.ApprovalDecisionResult{}, approvals.ErrUnauthorizedApprover
		}
		if targetReq.SpaceID != "" && actorUser.Role != auth.RoleOwner && actorUser.Role != auth.RoleAdmin {
			reqPerm := auth.PermWrite
			if len(approvals.ExtractApproverRoles(targetReq)) > 0 {
				// Declarative Fit-Out business role approvers require at least space read visibility.
				reqPerm = auth.PermRead
			}
			spaceOK, sErr := authSvc.CanAccessSpace(ctx, actorUser, targetReq.SpaceID, reqPerm)
			if sErr != nil {
				return channels.ApprovalDecisionResult{}, sErr
			}
			if !spaceOK {
				return channels.ApprovalDecisionResult{}, auth.ErrForbidden
			}
		}
		canonicalActor = actorUser.ID
	}

	updated, err := a.Approvals.Decide(ctx, targetID, canonicalActor, decision, note)
	if err != nil {
		return channels.ApprovalDecisionResult{}, err
	}
	card, _ := a.Approvals.BuildAbstractCard(updated, a.PublicURL)
	return channels.ApprovalDecisionResult{
		ApprovalID:   updated.ID,
		Status:       updated.Status,
		DecidedBy:    updated.DecidedBy,
		DecisionNote: updated.DecisionNote,
		UpdatedCard:  card,
	}, nil
}

// activateHeadlessAgentKernel binds Layer 1/2 Agent Execution Kernel tokens and
// MCP runtime tools (`fdbase_list_runtimes`) onto the Cordis core scope when
// provided via `st.Services` (or initialized by `InitCoreAgentKernel`).
func activateHeadlessAgentKernel(coreScope *extruntime.Scope, st *BuiltinBootstrapState) {
	if coreScope == nil || st == nil {
		return
	}
	runnerReg, _ := GetService(st.Services, CapRunnerRegistry)
	if runnerReg == nil && st.Container != nil {
		runnerReg, _ = extruntime.LookupOne(st.Container, CapRunnerRegistry)
	}
	agentSvc, _ := GetService(st.Services, CapAgentService)
	if agentSvc == nil && st.Container != nil {
		agentSvc, _ = extruntime.LookupOne(st.Container, CapAgentService)
	}
	if runnerReg != nil {
		if st.Container == nil {
			extruntime.Provide(coreScope, CapRunnerRegistry, runnerReg)
			extruntime.Provide(coreScope, CapRuntimeLister, drivers.RuntimeLister(runnerReg))
		} else {
			if _, ok := extruntime.LookupOne(st.Container, CapRunnerRegistry); !ok {
				extruntime.Provide(coreScope, CapRunnerRegistry, runnerReg)
			}
			if _, ok := extruntime.LookupOne(st.Container, CapRuntimeLister); !ok {
				extruntime.Provide(coreScope, CapRuntimeLister, drivers.RuntimeLister(runnerReg))
			}
		}
		providers.RegisterMCPRuntimeToolsInScope(coreScope, providers.MCPBuiltinDeps{
			Auth:           st.AuthSvc,
			Store:          st.Store,
			Gateway:        st.GWStore,
			RunnerRegistry: runnerReg,
		})
	}
	if agentSvc != nil {
		if st.Container == nil {
			extruntime.Provide(coreScope, CapAgentService, agentSvc)
		} else if _, ok := extruntime.LookupOne(st.Container, CapAgentService); !ok {
			extruntime.Provide(coreScope, CapAgentService, agentSvc)
		}
	}
}
