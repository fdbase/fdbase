package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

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

// BuildPiRPCRunner constructs the production PiRPCRunner bound to RuntimeDriver and RunTokens.
func BuildPiRPCRunner(
	cfg config.Config,
	runtimeDriver drivers.RuntimeDriver,
	gwStore *gateway.Store,
	runTokens *gateway.RunTokenManager,
) (*conversations.PiRPCRunner, error) {
	port := strings.TrimSpace(cfg.Port)
	if port == "" {
		port = "8080"
	}
	gatewayURL := fmt.Sprintf("http://127.0.0.1:%s%s", port, gateway.OpenAIGatewayPrefix)
	tokenDir := filepath.Join(cfg.DataDir, "runtime", "tokens")

	return conversations.NewPiRPCRunner(conversations.PiRunnerConfig{
		Driver:         runtimeDriver,
		Binary:         cfg.PiBin,
		TokenDir:       tokenDir,
		GatewayURL:     gatewayURL,
		DefaultWorkDir: cfg.DataDir,
		WorkDirResolver: func(req conversations.RunRequest) string {
			slug := strings.TrimSpace(req.Conversation.SpaceSlug)
			if slug == "" {
				slug = "org-all"
			}
			if dir, err := kb.EnsureSpaceRoot(cfg.DataDir, slug, slug, ""); err == nil && dir != "" {
				return dir
			}
			return cfg.DataDir
		},
		TokenIssuer: func(tCtx context.Context, req conversations.RunRequest) (string, func(), error) {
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
	reg *conversations.RunnerRegistry,
	cfg config.Config,
	runtimeDriver drivers.RuntimeDriver,
	hitlApprover conversations.HITLApprovalFunc,
) {
	if reg == nil {
		return
	}
	workDirResolver := func(req conversations.RunRequest) string {
		slug := strings.TrimSpace(req.Conversation.SpaceSlug)
		if slug == "" {
			slug = "org-all"
		}
		if dir, err := kb.EnsureSpaceRoot(cfg.DataDir, slug, slug, ""); err == nil && dir != "" {
			return dir
		}
		return cfg.DataDir
	}
	for _, spec := range conversations.DefaultLocalCLIAgentSpecs {
		if spec.Protocol != "acp-stdio" || len(spec.ACPArgs) == 0 || spec.BillingMode != conversations.BillingModeBYOK {
			continue
		}
		if _, err := exec.LookPath(spec.Binary); err != nil {
			continue
		}
		r, err := conversations.NewACPRunner(conversations.ACPRunnerConfig{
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

// RegisterJobHandlers binds the 4 standard PG17 transactional queues to real kernel & module services.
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

	jobPool.RegisterQueue(platformjobs.QueueHITLResume, func(jCtx context.Context, job *platformjobs.Job) error {
		var payload struct {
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
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return fmt.Errorf("hitl_resume: invalid payload: %w", err)
		}
		if strings.TrimSpace(payload.ApprovalID) == "" {
			return fmt.Errorf("hitl_resume: approval_id is required")
		}

		if approvalSvc != nil {
			if payload.OrgID == "" {
				if req, gErr := approvalSvc.Get(jCtx, payload.ApprovalID); gErr == nil {
					payload.OrgID = req.OrgID
					payload.SpaceID = req.SpaceID
					payload.SpaceSlug = req.SpaceSlug
					if payload.Kind == "" {
						payload.Kind = req.Kind
					}
					if payload.Status == "" {
						payload.Status = req.Status
					}
				}
			}
			if payload.OrgID != "" {
				if err := approvalSvc.RecordAudit(jCtx, approvals.AuditEntry{
					OrgID:      payload.OrgID,
					SpaceID:    payload.SpaceID,
					ActorType:  "system",
					ActorID:    "jobs:hitl_resume",
					Action:     "approval.hitl_resumed",
					TargetType: "approval",
					TargetID:   payload.ApprovalID,
					Detail: map[string]any{
						"job_id":        job.ID,
						"approval_id":   payload.ApprovalID,
						"kind":          payload.Kind,
						"status":        payload.Status,
						"decision":      payload.Decision,
						"decided_by":    payload.DecidedBy,
						"decision_note": payload.DecisionNote,
						"run_id":        payload.RunID,
					},
				}); err != nil {
					return fmt.Errorf("hitl_resume: record audit: %w", err)
				}
			}
		}

		if wfSvc != nil && payload.Kind == approvals.KindWorkflowGate {
			dec := strings.TrimSpace(payload.Decision)
			if dec == "" {
				dec = strings.TrimSpace(payload.Status)
			}
			if _, err := wfSvc.ResumeFromApproval(jCtx, payload.ApprovalID, dec); err != nil &&
				!errors.Is(err, workflows.ErrNotFound) &&
				!errors.Is(err, workflows.ErrRunNotWaiting) {
				return fmt.Errorf("hitl_resume: resume workflow: %w", err)
			}
		}

		if eventBus != nil {
			evData, _ := json.Marshal(map[string]any{
				"job_id":        job.ID,
				"approval_id":   payload.ApprovalID,
				"org_id":        payload.OrgID,
				"space_id":      payload.SpaceID,
				"space_slug":    payload.SpaceSlug,
				"kind":          payload.Kind,
				"status":        payload.Status,
				"decision":      payload.Decision,
				"decided_by":    payload.DecidedBy,
				"decision_note": payload.DecisionNote,
				"run_id":        payload.RunID,
			})
			subjectURI := ""
			if payload.SpaceSlug != "" {
				subjectURI = fmt.Sprintf("fdb://%s/approvals/%s", payload.SpaceSlug, payload.ApprovalID)
			}
			if err := eventBus.Publish(jCtx, drivers.Event{
				SpecVersion: drivers.CloudEventsSpecVersion,
				Type:        "approval.hitl.resumed",
				Source:      "fdbase/jobs/hitl_resume",
				OrgID:       payload.OrgID,
				SpaceID:     payload.SpaceID,
				SubjectURI:  subjectURI,
				Time:        time.Now().UTC(),
				Data:        evData,
			}); err != nil {
				return fmt.Errorf("hitl_resume: publish event: %w", err)
			}
		}
		return nil
	})

	refineryJobHandler := func(jCtx context.Context, job *platformjobs.Job) error {
		if kbRefinery == nil {
			return fmt.Errorf("refinery: kb refinery service unavailable")
		}
		var payload struct {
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
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return fmt.Errorf("refinery: invalid payload: %w", err)
		}
		if strings.TrimSpace(payload.SpaceSlug) != "" && strings.TrimSpace(payload.RelPath) != "" {
			_, err := kbRefinery.RefineFileWithOptions(jCtx, strings.TrimSpace(payload.SpaceSlug), strings.TrimSpace(payload.RelPath), refinery.RefineOptions{
				Tier:  strings.TrimSpace(payload.Tier),
				Force: payload.Force,
				OCR:   payload.OCR,
				JobID: job.ID,
			})
			return err
		}
		if strings.TrimSpace(payload.SpaceID) != "" && strings.TrimSpace(payload.SourceURI) != "" {
			return kbRefinery.IndexPolymorphicChunks(jCtx, refinery.PolymorphicIndexInput{
				SpaceID:        strings.TrimSpace(payload.SpaceID),
				SourceProvider: strings.TrimSpace(payload.SourceProvider),
				SourceKind:     strings.TrimSpace(payload.SourceKind),
				SourceURI:      strings.TrimSpace(payload.SourceURI),
				SourceRev:      strings.TrimSpace(payload.SourceRev),
				RelPathHint:    strings.TrimSpace(payload.RelPathHint),
				Chunks:         payload.Chunks,
			})
		}
		return fmt.Errorf("refinery: payload requires (space_slug, rel_path) or (space_id, source_uri)")
	}
	jobPool.RegisterQueue(platformjobs.QueueRefinery, refineryJobHandler)
	jobPool.RegisterQueue("refinery_fast", refineryJobHandler)
	jobPool.RegisterQueue("refinery_heavy", refineryJobHandler)

	jobPool.RegisterQueue(platformjobs.QueueWorkflowAsync, func(jCtx context.Context, job *platformjobs.Job) error {
		if wfSvc == nil {
			return fmt.Errorf("workflow_async: workflows service unavailable")
		}
		var payload struct {
			WorkflowID   string          `json:"workflow_id"`
			ApprovalID   string          `json:"approval_id"`
			Decision     string          `json:"decision"`
			Depth        int             `json:"depth"`
			DedupeKey    string          `json:"dedupe_key"`
			TriggerEvent json.RawMessage `json:"trigger_event"`
			Force        bool            `json:"force"`
		}
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return fmt.Errorf("workflow_async: invalid payload: %w", err)
		}
		if wfID := strings.TrimSpace(payload.WorkflowID); wfID != "" {
			_, err := wfSvc.TriggerRun(jCtx, wfID, workflows.TriggerRunInput{
				Depth:        payload.Depth,
				DedupeKey:    strings.TrimSpace(payload.DedupeKey),
				TriggerEvent: payload.TriggerEvent,
				Force:        payload.Force,
			})
			return err
		}
		if appID := strings.TrimSpace(payload.ApprovalID); appID != "" {
			_, err := wfSvc.ResumeFromApproval(jCtx, appID, strings.TrimSpace(payload.Decision))
			if errors.Is(err, workflows.ErrRunNotWaiting) {
				return nil
			}
			return err
		}
		return fmt.Errorf("workflow_async: payload requires workflow_id or approval_id")
	})

	jobPool.RegisterQueue(platformjobs.QueueTableRecalc, func(jCtx context.Context, job *platformjobs.Job) error {
		if tablesStore == nil {
			return fmt.Errorf("table_recalc: tables store unavailable")
		}
		var payload struct {
			TableID   string   `json:"table_id"`
			RecordIDs []string `json:"record_ids"`
		}
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return fmt.Errorf("table_recalc: invalid payload: %w", err)
		}
		tableID := strings.TrimSpace(payload.TableID)
		if tableID == "" {
			return fmt.Errorf("table_recalc: table_id is required")
		}
		if len(payload.RecordIDs) > 0 {
			_, err := tablesStore.RecalculateRecords(jCtx, tableID, payload.RecordIDs)
			return err
		}
		_, err := tablesStore.RecalculateTable(jCtx, tableID)
		return err
	})
}

// ChannelApprovalAdapter bridges Channel Plugin Protocol v1.0 card_action & plaintext
// approval commands to microkernel approvals.Service.Decide.
type ChannelApprovalAdapter struct {
	Approvals *approvals.Service
	PublicURL string
}

func (a *ChannelApprovalAdapter) DecideByShortID(ctx context.Context, shortID, actor, decision, note string) (channels.ApprovalDecisionResult, error) {
	if a.Approvals == nil {
		return channels.ApprovalDecisionResult{}, channels.ErrDeciderUnavailable
	}
	targetID := strings.TrimSpace(shortID)
	if _, err := a.Approvals.Get(ctx, targetID); err != nil {
		cleanPrefix := strings.ToLower(strings.ReplaceAll(targetID, "-", ""))
		pending, listErr := a.Approvals.List(ctx, approvals.ListFilter{
			Status: approvals.StatusPending,
			Limit:  200,
		})
		if listErr != nil {
			return channels.ApprovalDecisionResult{}, listErr
		}
		matched := ""
		for _, item := range pending {
			compact := strings.ToLower(strings.ReplaceAll(item.ID, "-", ""))
			if compact == cleanPrefix || strings.HasPrefix(compact, cleanPrefix) {
				matched = item.ID
				break
			}
		}
		if matched == "" {
			return channels.ApprovalDecisionResult{}, approvals.ErrNotFound
		}
		targetID = matched
	}

	updated, err := a.Approvals.Decide(ctx, targetID, actor, decision, note)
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

// ChannelInboundAdapter persists inbound channel attachments to Space VFS and messages
// to unified conversations.
type ChannelInboundAdapter struct {
	VFS      *kb.VFSService
	Refinery contracts.RefineryTrigger
	Convs    *conversations.Service
}

func (s *ChannelInboundAdapter) RecordInbound(ctx context.Context, in channels.InboundRecordInput) (channels.InboundRecordResult, error) {
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = "org-all"
	}

	var attachmentURIs []string
	if s.VFS != nil {
		for _, att := range in.Attachments {
			if len(att.Content) == 0 || strings.TrimSpace(att.FileName) == "" {
				continue
			}
			relPath := filepath.ToSlash(filepath.Join("inbox", in.ChannelSlug, filepath.Base(att.FileName)))
			if sf, err := s.VFS.WriteFile(ctx, spaceSlug, relPath, att.Content, att.MimeType, in.SenderHandle); err == nil {
				attachmentURIs = append(attachmentURIs, kb.BuildFileSourceURI(spaceSlug, sf.ID))
				if s.Refinery != nil {
					_, _ = s.Refinery.TriggerRefine(ctx, spaceSlug, sf.RelPath, false)
				}
			}
		}
	}

	res := channels.InboundRecordResult{
		AttachmentURIs: attachmentURIs,
	}
	if s.Convs == nil {
		return res, nil
	}

	title := in.SenderName
	if title == "" {
		title = in.ExternalThreadKey
	}
	if title == "" {
		title = "Channel Thread"
	}
	conv, err := s.Convs.EnsureExternalThreadConversation(ctx, conversations.CreateConversationInput{
		OrgID:             in.OrgID,
		SpaceSlug:         spaceSlug,
		Origin:            conversations.OriginChannel,
		SourceDriver:      in.SourceDriver,
		ChannelID:         in.ChannelID,
		ExternalThreadKey: in.ExternalThreadKey,
		ContactKey:        in.SenderHandle,
		Title:             title,
		Kind:              conversations.KindChannel,
		Mode:              conversations.ModeDirect,
	})
	if err != nil {
		return res, err
	}
	res.ConversationID = conv.ID
	if strings.TrimSpace(in.ContentMarkdown) != "" {
		actorOrgID := strings.TrimSpace(in.OrgID)
		if actorOrgID == "" {
			actorOrgID = conv.OrgID
		}
		sendRes, sendErr := s.Convs.SendUserMessage(ctx, conversations.Actor{
			OrgID:             actorOrgID,
			DisplayName:       in.SenderName,
			ExternalMessageID: in.ExternalMessageID,
		}, conv.ID, in.ContentMarkdown, conversations.RunModeExecute)
		if sendErr != nil {
			return res, sendErr
		}
		res.MessageSeq = sendRes.UserMessage.Seq
		res.Deduplicated = sendRes.UserMessage.Deduplicated
	}
	return res, nil
}
