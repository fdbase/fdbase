package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/errgroup"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/compose/toolproviders"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/manifest"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var reRoomMention = regexp.MustCompile(`@([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})`)

// AIWiringDeps groups all microkernel and optional module dependencies needed to construct
// FDBase's native Go AI runtime, tool registry, Agent Rooms turn executor, and KB embedder.
// Any optional module field may be nil or attached after initialization via AttachModules.
type AIWiringDeps struct {
	mu sync.RWMutex

	Pool           *pgxpool.Pool
	DataDir        string
	GatewayStore   *gateway.Store
	GatewayClient  *gateway.Client
	ConvStore      conversations.Store
	ConvHub        *conversations.Hub
	PiRunner       conversations.Runner
	RunnerRegistry *conversations.RunnerRegistry
	KBVFS          *kb.VFSService
	KBSearch       *kb.SearchService
	KBEmbedder     *refinery.GatewayEmbedder
	TablesStore    *tables.Store
	ApprovalsSvc   *approvals.Service
	ExtRegistry     *registry.Registry
	Container       *extruntime.Container
	ToolRegistry    *extruntime.ToolRegistry
	CompositeTools  *compose.CompositeToolRegistry
	EventBus        drivers.EventBus

	// Optional Tier-B modules (may be supplied upfront or bound later via AttachModules / AttachNativeModules).
	ProjectsSvc  *projects.Service
	MeetingsSvc  *meetings.Service
	WorkflowsSvc *workflows.Service
	DevStudioSvc *devstudio.Service
	GitKBSvc     *gitkb.Service
	CollabSvc    *collab.Service
}

// AttachModules safely binds optional Tier-B module services after microkernel bootstrap
// (useful when conversations.Service is initialized before optional modules finish Start).
func (d *AIWiringDeps) AttachModules(
	projectsSvc *projects.Service,
	meetingsSvc *meetings.Service,
	workflowsSvc *workflows.Service,
	devStudioSvc *devstudio.Service,
) {
	if d == nil {
		return
	}
	d.mu.Lock()
	if projectsSvc != nil {
		d.ProjectsSvc = projectsSvc
	}
	if meetingsSvc != nil {
		d.MeetingsSvc = meetingsSvc
	}
	if workflowsSvc != nil {
		d.WorkflowsSvc = workflowsSvc
	}
	if devStudioSvc != nil {
		d.DevStudioSvc = devStudioSvc
	}
	d.mu.Unlock()
}

// AttachNativeModules binds native Git and Collab services for zero-vector native tool access.
func (d *AIWiringDeps) AttachNativeModules(gitKBSvc *gitkb.Service, collabSvc *collab.Service) {
	if d == nil {
		return
	}
	d.mu.Lock()
	if gitKBSvc != nil {
		d.GitKBSvc = gitKBSvc
	}
	if collabSvc != nil {
		d.CollabSvc = collabSvc
	}
	d.mu.Unlock()
}

func (d *AIWiringDeps) snapshotNativeModules() (*gitkb.Service, *collab.Service) {
	if d == nil {
		return nil, nil
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.GitKBSvc, d.CollabSvc
}

func (d *AIWiringDeps) runtimeToolRegistry() *extruntime.ToolRegistry {
	if d == nil {
		return nil
	}
	if d.ToolRegistry != nil {
		return d.ToolRegistry
	}
	if d.Container != nil {
		return d.Container.Tools()
	}
	return nil
}

// SetKBEmbedder attaches the GatewayEmbedder after construction so kb_search automatically
// activates PG17 RRF hybrid search whenever an embedding model is configured.
func (d *AIWiringDeps) SetKBEmbedder(emb *refinery.GatewayEmbedder) {
	if d == nil {
		return
	}
	d.mu.Lock()
	d.KBEmbedder = emb
	d.mu.Unlock()
}

func (d *AIWiringDeps) gatewayClient() *gateway.Client {
	if d == nil {
		return nil
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.GatewayClient == nil && d.GatewayStore != nil {
		d.GatewayClient = gateway.NewClient(d.GatewayStore)
	}
	return d.GatewayClient
}

func (d *AIWiringDeps) snapshotModules() (*projects.Service, *meetings.Service, *workflows.Service, *devstudio.Service, *refinery.GatewayEmbedder) {
	if d == nil {
		return nil, nil, nil, nil, nil
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.ProjectsSvc, d.MeetingsSvc, d.WorkflowsSvc, d.DevStudioSvc, d.KBEmbedder
}

// BuildKBEmbedder creates an optional OpenAI-compatible GatewayEmbedder for refinery.RefineryService
// and hybrid RRF search. Gracefully degrades to FTS-only no-op when no embedding provider is configured.
func BuildKBEmbedder(deps *AIWiringDeps) *refinery.GatewayEmbedder {
	if deps == nil {
		return refinery.NewGatewayEmbedder(refinery.GatewayEmbedderConfig{})
	}
	client := deps.gatewayClient()
	pool := deps.Pool
	emb := refinery.NewGatewayEmbedder(refinery.GatewayEmbedderConfig{
		Client:     client,
		ModelAlias: "embedding",
		OrgIDResolver: func(ctx context.Context) string {
			var orgID string
			qCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			_ = pool.QueryRow(qCtx, `SELECT id::text FROM organizations ORDER BY (slug = 'default') DESC, created_at ASC LIMIT 1`).Scan(&orgID)
			return orgID
		},
	})
	deps.SetKBEmbedder(emb)
	return emb
}

// BuildSmartConversationRunner constructs FDBase's universal native Go GatewayRunner wired with
// the full 9-tool FDBase Tool Registry, multi-turn ContextProvider (history + Project Context Pack
// + enabled Skills + workspace summary), grounded zero-key local fallback, auto-summary persistence,
// and optional PiRPCRunner delegation for explicit engine="pi_rpc".
func BuildSmartConversationRunner(deps *AIWiringDeps) conversations.Runner {
	if deps == nil {
		return conversations.NewGatewayRunner(conversations.GatewayRunnerConfig{})
	}
	sessionBase := ""
	if strings.TrimSpace(deps.DataDir) != "" {
		sessionBase = filepath.Join(deps.DataDir, "runtime", "sessions")
	}
	return conversations.NewGatewayRunner(conversations.GatewayRunnerConfig{
		Client:         deps.gatewayClient(),
		Tools:          BuildToolRegistry(deps),
		Context:        &fdbaseContextProvider{deps: deps},
		Store:          deps.ConvStore,
		PiRunner:       deps.PiRunner,
		SessionBaseDir: sessionBase,
	})
}

// BuildTierAHITLApprover creates a HITLApprovalFunc that persists a pending `approval_requests`
// record (Kind=tool_l3, TTL=5m) so it surfaces across Web/PWA/Channels, subscribes to
// `approvals.EventApprovalDecided` (plus a 1s DB poll fallback), and enforces default-deny on
// timeout or context cancellation.
func BuildTierAHITLApprover(approvalSvc *approvals.Service, eventBus drivers.EventBus) conversations.HITLApprovalFunc {
	if approvalSvc == nil {
		return nil
	}
	return func(ctx context.Context, req conversations.HITLPermissionRequest) (conversations.HITLPermissionDecision, error) {
		summaryRaw, _ := json.Marshal(map[string]any{
			"action":    "tier_a_permission",
			"tool_name": req.ToolName,
			"summary":   req.Summary,
			"run_id":    req.RunID,
		})
		payload := req.Payload
		if len(payload) == 0 {
			payload = json.RawMessage(`{}`)
		}
		expiresAt := time.Now().UTC().Add(conversations.DefaultACPHITLTimeout)
		created, err := approvalSvc.Create(ctx, approvals.CreateInput{
			SpaceID:        req.SpaceID,
			ConversationID: req.ConversationID,
			RunID:          req.RunID,
			Kind:           approvals.KindToolL3,
			ContextSummary: summaryRaw,
			Payload:        payload,
			ExpiresAt:      &expiresAt,
		})
		if err != nil {
			return conversations.HITLPermissionDecision{Approved: false, Note: err.Error()}, err
		}

		decCh := make(chan conversations.HITLPermissionDecision, 1)
		sendOnce := func(d conversations.HITLPermissionDecision) {
			select {
			case decCh <- d:
			default:
			}
		}

		if eventBus != nil {
			unsub, subErr := eventBus.Subscribe(approvals.EventApprovalDecided, func(_ context.Context, ev drivers.Event) {
				var data approvals.ApprovalEventData
				if json.Unmarshal(ev.Data, &data) != nil || data.ApprovalID != created.ID {
					return
				}
				switch data.Status {
				case approvals.StatusApproved:
					sendOnce(conversations.HITLPermissionDecision{ApprovalID: created.ID, Approved: true, Note: "approved"})
				case approvals.StatusRejected, approvals.StatusExpired, approvals.StatusCancelled:
					sendOnce(conversations.HITLPermissionDecision{ApprovalID: created.ID, Approved: false, Note: data.Status})
				}
			})
			if subErr == nil && unsub != nil {
				defer unsub.Unsubscribe()
			}
		}

		checkDB := func() (conversations.HITLPermissionDecision, bool) {
			gCtx, gCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer gCancel()
			row, gErr := approvalSvc.Get(gCtx, created.ID)
			if gErr != nil {
				return conversations.HITLPermissionDecision{}, false
			}
			switch row.Status {
			case approvals.StatusApproved:
				return conversations.HITLPermissionDecision{ApprovalID: row.ID, Approved: true, Note: row.DecisionNote}, true
			case approvals.StatusRejected, approvals.StatusExpired, approvals.StatusCancelled:
				note := row.DecisionNote
				if note == "" {
					note = row.Status
				}
				return conversations.HITLPermissionDecision{ApprovalID: row.ID, Approved: false, Note: note}, true
			default:
				return conversations.HITLPermissionDecision{}, false
			}
		}
		if d, done := checkDB(); done {
			return d, nil
		}

		ticker := time.NewTicker(1 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case d := <-decCh:
				return d, nil
			case <-ticker.C:
				if d, done := checkDB(); done {
					return d, nil
				}
			case <-ctx.Done():
				return conversations.HITLPermissionDecision{ApprovalID: created.ID, Approved: false, Note: "denied (timeout)"}, conversations.ErrHITLTimeout
			}
		}
	}
}

// BuildUnifiedConversationRunner wraps BuildSmartConversationRunner with RunnerRegistry dispatch
// so requests targeting a remote compute node or an explicit ACP/CLI engine route through
// RunnerRegistry (with space local_only enforcement), while default/native turns keep the full
// Go GatewayRunner + 9-tool registry + zero-key local fallback behavior.
func BuildUnifiedConversationRunner(deps *AIWiringDeps) conversations.Runner {
	smart := BuildSmartConversationRunner(deps)
	if deps == nil || deps.RunnerRegistry == nil {
		return smart
	}
	reg := deps.RunnerRegistry
	approver := BuildTierAHITLApprover(deps.ApprovalsSvc, deps.EventBus)
	return conversations.RunnerFunc(func(ctx context.Context, req conversations.RunRequest, emit func(conversations.RunEvent)) (conversations.RunResult, error) {
		if approver != nil && conversations.HITLApprovalFromContext(ctx) == nil {
			ctx = conversations.WithHITLApproval(ctx, approver)
		}
		nodeSlug := strings.TrimSpace(req.ComputeNodeSlug)
		if nodeSlug == "" {
			nodeSlug = strings.TrimSpace(req.Actor.ComputeNodeSlug)
		}
		if nodeSlug == "" {
			nodeSlug = strings.TrimSpace(req.Run.ComputeNodeID)
		}
		engine := strings.ToLower(strings.TrimSpace(req.Run.Engine))
		if engine == "" {
			engine = strings.ToLower(strings.TrimSpace(req.Actor.Engine))
		}
		if nodeSlug != "" || strings.HasPrefix(engine, "acp:") || strings.HasPrefix(engine, "cli:") {
			return reg.Run(ctx, req, emit)
		}
		return smart.Run(ctx, req, emit)
	})
}

// BuildAgentRoomsSSEObserver adapts agentrooms.PGConversationBridge message appends into
// live conversations.EventMessageCreated broadcasts on conversations.Hub.
func BuildAgentRoomsSSEObserver(hub *conversations.Hub) agentrooms.MessageObserver {
	if hub == nil {
		return nil
	}
	return func(_ context.Context, rm agentrooms.RoomMessage) {
		if strings.TrimSpace(rm.ConversationID) == "" {
			return
		}
		msg := conversations.Message{
			ID:                  rm.ID,
			ConversationID:      rm.ConversationID,
			Seq:                 rm.Seq,
			ExternalMessageID:   rm.ExternalMessageID,
			Direction:           rm.Direction,
			SentAt:              rm.SentAt,
			SenderParticipantID: rm.SenderParticipantID,
			SenderType:          rm.SenderType,
			MessageKind:         rm.MessageKind,
			ContentMD:           rm.ContentMD,
			Mentions:            rm.Mentions,
			TokenUsage:          rm.TokenUsage,
			RunID:               rm.RunID,
			Status:              conversations.MessageStatusComplete,
			CreatedAt:           rm.SentAt,
		}
		if msg.Mentions == nil {
			msg.Mentions = []string{}
		}
		hub.Publish(rm.ConversationID, conversations.EventMessageCreated, msg)
	}
}

// BuildAgentRoomsTurnExecutor constructs a production agentrooms.RealTurnExecutor backed by
// conversations.RunnerRegistry (for ACP/CLI/remote compute-node profiles) and core/gateway.Client
// (for LLM-backed personas), falling back gracefully to workspace-grounded local synthesis when
// no upstream LLM API key is configured.
func BuildAgentRoomsTurnExecutor(deps *AIWiringDeps) agentrooms.TurnExecutor {
	return agentrooms.NewRealTurnExecutor(agentrooms.RealTurnExecutorConfig{
		RunWithRunner: func(ctx context.Context, req agentrooms.AgentTurnRequest, prompt string) (agentrooms.AgentTurnResponse, error) {
			if deps == nil || deps.RunnerRegistry == nil {
				return agentrooms.AgentTurnResponse{}, agentrooms.ErrRunnerNotApplicable
			}
			targetNode := agentrooms.ExtractTargetNodeSlug(req.Agent.NodeSelector)
			engine := strings.ToLower(strings.TrimSpace(req.Agent.Engine))
			if targetNode == "" && !strings.HasPrefix(engine, "acp:") && !strings.HasPrefix(engine, "cli:") {
				return agentrooms.AgentTurnResponse{}, agentrooms.ErrRunnerNotApplicable
			}

			orgID := strings.TrimSpace(req.OrgID)
			if orgID == "" {
				orgID = strings.TrimSpace(req.Agent.OrgID)
			}
			runReq := conversations.RunRequest{
				OrgID:           orgID,
				SpaceID:         req.SpaceID,
				ComputeNodeSlug: targetNode,
				Conversation: conversations.Conversation{
					ID:      req.ConversationID,
					OrgID:   orgID,
					SpaceID: req.SpaceID,
				},
				Run: conversations.AgentRun{
					ID:             uuid.NewString(),
					OrgID:          orgID,
					SpaceID:        req.SpaceID,
					ConversationID: req.ConversationID,
					Engine:         engine,
					ModelAlias:     strings.TrimSpace(req.Agent.ModelAlias),
					Mode:           conversations.RunModeExecute,
				},
				UserMessage: conversations.Message{
					ContentMD: prompt,
				},
				Actor: conversations.Actor{
					OrgID:           orgID,
					Engine:          engine,
					ModelAlias:      strings.TrimSpace(req.Agent.ModelAlias),
					ComputeNodeSlug: targetNode,
				},
				Mode:       conversations.RunModeExecute,
				ModelAlias: strings.TrimSpace(req.Agent.ModelAlias),
			}
			if approver := BuildTierAHITLApprover(deps.ApprovalsSvc, deps.EventBus); approver != nil && conversations.HITLApprovalFromContext(ctx) == nil {
				ctx = conversations.WithHITLApproval(ctx, approver)
			}
			res, err := deps.RunnerRegistry.Run(ctx, runReq, nil)
			if err != nil {
				if errors.Is(err, conversations.ErrRunnerUnavailable) {
					return agentrooms.AgentTurnResponse{}, agentrooms.ErrRunnerNotApplicable
				}
				return agentrooms.AgentTurnResponse{}, err
			}
			content := strings.TrimSpace(res.ContentMD)
			if content == "" {
				content = fmt.Sprintf("[%s] 已完成评估。", req.Agent.Name)
			}
			mentions := extractMentionSlugs(content)
			var assigned []string
			if req.StepRole == "moderator_dispatch" || req.StepRole == "moderator_plan" {
				assigned = mentions
			}
			return agentrooms.AgentTurnResponse{
				ContentMD:      content,
				Mentions:       mentions,
				AssignedAgents: assigned,
			}, nil
		},
		CompleteWithGateway: func(ctx context.Context, req agentrooms.AgentTurnRequest, _ string, _ string) (agentrooms.AgentTurnResponse, error) {
			client := deps.gatewayClient()
			if client == nil {
				return agentrooms.AgentTurnResponse{}, agentrooms.ErrRunnerNotApplicable
			}
			orgID := strings.TrimSpace(req.OrgID)
			if orgID == "" {
				orgID = strings.TrimSpace(req.Agent.OrgID)
			}
			if orgID == "" && deps != nil && deps.ConvStore != nil && strings.TrimSpace(req.ConversationID) != "" {
				if conv, err := deps.ConvStore.GetConversation(ctx, req.ConversationID); err == nil {
					orgID = strings.TrimSpace(conv.OrgID)
				}
			}
			if orgID == "" {
				return agentrooms.AgentTurnResponse{}, agentrooms.ErrRunnerNotApplicable
			}

			modelAlias := strings.TrimSpace(req.Agent.ModelAlias)
			if modelAlias == "" {
				modelAlias = "default"
			}
			agentPolicy := buildAgentPolicyFromRoomProfile(req.Agent)
			messages := buildAgentRoomMessagesWithSkills(ctx, deps, req, agentPolicy)

			// Assemble bounded tool registry for this room agent (respecting AgentProfile tool_scope).
			toolReg := BuildToolRegistry(deps)
			toolReq := conversations.RunRequest{
				OrgID:          orgID,
				SpaceID:        req.SpaceID,
				Conversation:   conversations.Conversation{ID: req.ConversationID, OrgID: orgID, SpaceID: req.SpaceID},
				Mode:           conversations.RunModeExecute,
				ModelAlias:     modelAlias,
				AgentProfileID: req.Agent.ID,
				AgentPolicy:    agentPolicy,
			}
			rawTools := filterRoomTools(toolReg.ListTools(ctx, toolReq), agentPolicy)
			gwTools := make([]gateway.ChatToolDef, 0, len(rawTools))
			allowedRoomTools := make(map[string]struct{}, len(rawTools))
			for _, td := range rawTools {
				allowedRoomTools[td.Name] = struct{}{}
				gwTools = append(gwTools, gateway.ChatToolDef{
					Name:        td.Name,
					Description: td.Description,
					Parameters:  td.Parameters,
				})
			}

			const maxRoomToolTurns = 3
			var (
				totalPromptTokens     int64
				totalCompletionTokens int64
				totalCostCents        int64
				finalContent          strings.Builder
			)
			for turn := 0; turn <= maxRoomToolTurns; turn++ {
				turnTools := gwTools
				if turn == maxRoomToolTurns {
					turnTools = nil
				}
				chatResp, err := client.ChatCompletion(ctx, gateway.ChatRequest{
					OrgID:          orgID,
					SpaceID:        req.SpaceID,
					ConversationID: req.ConversationID,
					ModelAlias:     modelAlias,
					Messages:       messages,
					Tools:          turnTools,
					Source:         "agent_rooms",
				})
				if err != nil {
					if turn == 0 && (errors.Is(err, gateway.ErrNoUsableModel) || errors.Is(err, gateway.ErrModelNotFound)) {
						return agentrooms.AgentTurnResponse{}, agentrooms.ErrRunnerNotApplicable
					}
					if ctx.Err() != nil {
						return agentrooms.AgentTurnResponse{}, ctx.Err()
					}
					if finalContent.Len() > 0 {
						break
					}
					return buildGroundedLocalRoomReply(ctx, deps, req, fmt.Sprintf("上游模型调用降级（%v）", err)), nil
				}
				totalPromptTokens += int64(chatResp.Usage.PromptTokens)
				totalCompletionTokens += int64(chatResp.Usage.CompletionTokens)
				totalCostCents += chatResp.Usage.EstimatedCostCents

				if txt := strings.TrimSpace(chatResp.Content); txt != "" {
					if finalContent.Len() > 0 && len(chatResp.ToolCalls) == 0 {
						finalContent.WriteString("\n\n")
					}
					finalContent.WriteString(txt)
				}
				if len(chatResp.ToolCalls) == 0 || turn == maxRoomToolTurns {
					break
				}
				messages = append(messages, gateway.ChatMessage{
					Role:             "assistant",
					Content:          chatResp.Content,
					ReasoningContent: chatResp.ReasoningContent,
					ToolCalls:        chatResp.ToolCalls,
				})
				for idx, tc := range chatResp.ToolCalls {
					callID := strings.TrimSpace(tc.ID)
					if callID == "" {
						callID = fmt.Sprintf("room_call_%d_%d", turn+1, idx+1)
					}
					var outStr string
					if _, ok := allowedRoomTools[tc.Function.Name]; !ok {
						outStr = fmt.Sprintf("Tool %q is not permitted by this agent's tool_scope.", tc.Function.Name)
					} else {
						tCtx, tCancel := context.WithTimeout(ctx, conversations.DefaultGatewayToolTimeout)
						tRes, tErr := toolReg.ExecuteTool(tCtx, conversations.ToolInvocation{
							OrgID:          orgID,
							SpaceID:        req.SpaceID,
							ConversationID: req.ConversationID,
							ToolCallID:     callID,
							ToolName:       tc.Function.Name,
							Arguments:      json.RawMessage(tc.Function.Arguments),
						})
						tCancel()
						if tErr != nil {
							outStr = fmt.Sprintf("Tool error (%s): %v", tc.Function.Name, tErr)
						} else {
							outStr = tRes.Content
						}
					}
					messages = append(messages, gateway.ChatMessage{
						Role:       "tool",
						ToolCallID: callID,
						Name:       tc.Function.Name,
						Content:    clipRunes(outStr, 4000),
					})
				}
			}

			content := strings.TrimSpace(finalContent.String())
			if content == "" {
				content = fmt.Sprintf("[%s] 已完成评估。", req.Agent.Name)
			}
			mentions := extractMentionSlugs(content)
			var assigned []string
			if req.StepRole == "moderator_dispatch" || req.StepRole == "moderator_plan" {
				assigned = mentions
			}
			return agentrooms.AgentTurnResponse{
				ContentMD:        content,
				PromptTokens:     totalPromptTokens,
				CompletionTokens: totalCompletionTokens,
				CostCents:        totalCostCents,
				Mentions:         mentions,
				AssignedAgents:   assigned,
			}, nil
		},
		Fallback: agentrooms.TurnExecutorFunc(func(ctx context.Context, req agentrooms.AgentTurnRequest) (agentrooms.AgentTurnResponse, error) {
			return buildGroundedLocalRoomReply(ctx, deps, req, ""), nil
		}),
		AllowFallback: true,
	})
}

func buildAgentPolicyFromRoomProfile(prof agentrooms.AgentProfile) *conversations.AgentPolicy {
	policy := &conversations.AgentPolicy{
		ProfileID:   prof.ID,
		ProfileSlug: prof.Slug,
		ProfileName: prof.Name,
		PersonaMD:   prof.PersonaMD,
	}
	if len(prof.ToolScope) > 0 {
		var scope struct {
			AllowedTools []string `json:"allowed_tools"`
			DeniedTools  []string `json:"denied_tools"`
			MCPServers   []string `json:"mcp_servers"`
			SkillSlugs   []string `json:"skill_slugs"`
		}
		if json.Unmarshal(prof.ToolScope, &scope) == nil {
			policy.AllowedTools = scope.AllowedTools
			policy.DeniedTools = scope.DeniedTools
			policy.MCPServerSlugs = scope.MCPServers
			policy.SkillSlugs = scope.SkillSlugs
		}
	}
	if len(prof.DefaultPolicy) > 0 {
		var dp struct {
			MaxToolTurns        int    `json:"max_tool_turns"`
			ContextBudgetTokens int    `json:"context_budget_tokens"`
			ApprovalMode        string `json:"approval_mode"`
			AutoCompact         *bool  `json:"auto_compact"`
		}
		if json.Unmarshal(prof.DefaultPolicy, &dp) == nil {
			policy.MaxToolTurns = dp.MaxToolTurns
			policy.ContextBudgetTokens = dp.ContextBudgetTokens
			policy.ApprovalPolicy = strings.TrimSpace(dp.ApprovalMode)
			policy.AutoCompact = dp.AutoCompact
		}
	}
	return policy
}

func filterRoomTools(defs []conversations.ToolDef, policy *conversations.AgentPolicy) []conversations.ToolDef {
	if len(defs) == 0 {
		return nil
	}
	allow := make(map[string]struct{})
	deny := make(map[string]struct{})
	if policy != nil {
		for _, t := range policy.AllowedTools {
			if k := strings.ToLower(strings.TrimSpace(t)); k != "" {
				allow[k] = struct{}{}
			}
		}
		for _, t := range policy.DeniedTools {
			if k := strings.ToLower(strings.TrimSpace(t)); k != "" {
				deny[k] = struct{}{}
			}
		}
	}
	out := make([]conversations.ToolDef, 0, len(defs))
	for _, d := range defs {
		k := strings.ToLower(strings.TrimSpace(d.Name))
		if k == "workflow_trigger" {
			// Keep multi-agent room debate/synthesis safe from autonomous workflow side-effects unless explicitly allowlisted.
			if _, ok := allow[k]; !ok {
				continue
			}
		}
		if _, banned := deny[k]; banned {
			continue
		}
		if len(allow) > 0 {
			if _, ok := allow[k]; !ok {
				continue
			}
		}
		out = append(out, d)
	}
	return out
}

func buildAgentRoomMessagesWithSkills(
	ctx context.Context,
	deps *AIWiringDeps,
	req agentrooms.AgentTurnRequest,
	policy *conversations.AgentPolicy,
) []gateway.ChatMessage {
	msgs := buildAgentRoomMessages(req)
	if len(msgs) == 0 || deps == nil {
		return msgs
	}
	_, _, _, devStudioSvc, _ := deps.snapshotModules()
	if devStudioSvc == nil {
		return msgs
	}
	orgID := strings.TrimSpace(req.OrgID)
	if orgID == "" {
		orgID = strings.TrimSpace(req.Agent.OrgID)
	}
	if orgID == "" {
		return msgs
	}
	skills, err := devStudioSvc.ListSkills(ctx, devstudio.ListSkillsFilter{
		OrgID:       orgID,
		SpaceID:     req.SpaceID,
		EnabledOnly: true,
		Limit:       100,
	})
	if err != nil || len(skills) == 0 {
		return msgs
	}
	resolved := resolveProgressiveSkills(skills, req.Prompt, policy)
	var sb strings.Builder
	for _, sk := range resolved {
		if sk.Activated && strings.TrimSpace(sk.PromptMD) != "" {
			fmt.Fprintf(&sb, "\n### Skill: %s (`/%s`)\n%s\n", sk.Name, sk.Slug, clipRunes(strings.TrimSpace(sk.PromptMD), 1800))
		}
	}
	if sb.Len() > 0 {
		msgs[0].Content += "\n\n## 角色已激活技能（Skills）" + sb.String()
	}
	return msgs
}

func buildAgentRoomMessages(req agentrooms.AgentTurnRequest) []gateway.ChatMessage {
	var sys strings.Builder
	fmt.Fprintf(&sys, "你是多 AI 协同房间中的成员 **%s**（slug: `@%s`）。\n", req.Agent.Name, req.Agent.Slug)
	if strings.TrimSpace(req.Agent.PersonaMD) != "" {
		sys.WriteString("\n## 你的角色设定与职责\n")
		sys.WriteString(strings.TrimSpace(req.Agent.PersonaMD))
		sys.WriteString("\n")
	}

	fmt.Fprintf(&sys, "\n## 当前编排上下文\n- 协作模式: `%s`\n- 当前轮次: 第 %d 轮\n- 本步职责: `%s`\n", req.Mode, req.Round, req.StepRole)
	switch req.StepRole {
	case "moderator_dispatch":
		sys.WriteString("- 作为主持人，请拆解议题并用 `@agent_slug` 指派最合适的 1~2 位成员发言。\n")
	case "moderator_synthesis":
		sys.WriteString("- 作为主持人，请综合各方观点，提炼共识、分歧点与可落地的下一步行动项。\n")
	case "pro":
		sys.WriteString("- 作为正方，请聚焦收益、可行性与推进路径，给出有据可依的论点。\n")
	case "con":
		sys.WriteString("- 作为反方，请聚焦风险、成本、边界条件与替代方案，提出建设性质疑。\n")
	case "judge":
		sys.WriteString("- 作为裁决者，请平衡正反双方论据，给出明确结论、适用前提与风险缓释建议。\n")
	case "relay":
		sys.WriteString("- 作为接力节点，请在前序成员产出的基础上继续深化或补齐下一环节，避免重复。\n")
	default:
		sys.WriteString("- 请紧扣你的专业视角直接给出精炼、可执行的观点。\n")
	}
	sys.WriteString("- 保持输出简洁、结构化（Markdown），避免空泛客套。\n")

	msgs := []gateway.ChatMessage{{Role: "system", Content: sys.String()}}

	// Include up to 8 recent room history turns for continuity.
	hist := req.History
	if len(hist) > 8 {
		hist = hist[len(hist)-8:]
	}
	for _, h := range hist {
		body := strings.TrimSpace(h.ContentMD)
		if body == "" {
			continue
		}
		if h.SenderType == "user" || h.SenderType == "contact" {
			msgs = append(msgs, gateway.ChatMessage{Role: "user", Content: body})
		} else {
			speaker := h.SenderSlug
			if speaker == "" {
				speaker = h.SenderType
			}
			msgs = append(msgs, gateway.ChatMessage{
				Role:    "assistant",
				Content: fmt.Sprintf("[%s]: %s", speaker, body),
			})
		}
	}

	var prompt strings.Builder
	fmt.Fprintf(&prompt, "用户议题：%s\n", strings.TrimSpace(req.Prompt))
	if len(req.PriorOutputs) > 0 {
		prompt.WriteString("\n本轮已发表的成员观点：\n")
		for _, p := range req.PriorOutputs {
			fmt.Fprintf(&prompt, "- **%s** (`@%s`, %s): %s\n", p.AgentName, p.AgentSlug, p.StepRole, clipRunes(p.ContentMD, 500))
		}
	}
	msgs = append(msgs, gateway.ChatMessage{Role: "user", Content: prompt.String()})
	return msgs
}

func buildGroundedLocalRoomReply(ctx context.Context, deps *AIWiringDeps, req agentrooms.AgentTurnRequest, note string) agentrooms.AgentTurnResponse {
	if req.StepRole == "moderator_synthesis" || req.StepRole == "judge" {
		var sb strings.Builder
		fmt.Fprintf(&sb, "### %s · 综合结论（%s）\n\n", req.Agent.Name, req.StepRole)
		fmt.Fprintf(&sb, "围绕议题「%s」，综合 %d 位成员的观点：\n\n", clipRunes(req.Prompt, 100), len(req.PriorOutputs))
		for _, prior := range req.PriorOutputs {
			fmt.Fprintf(&sb, "- **%s** (`%s`): %s\n", prior.AgentName, prior.StepRole, clipRunes(collapseWhitespace(prior.ContentMD), 180))
		}
		sb.WriteString("\n**建议行动**：优先核对上述引用的工作区资料，并在「系统设置 → 模型网关」配置模型后开启多智能体深度推演。")
		if note != "" {
			fmt.Fprintf(&sb, "\n\n> %s", note)
		}
		return agentrooms.AgentTurnResponse{
			ContentMD:        strings.TrimSpace(sb.String()),
			PromptTokens:     80,
			CompletionTokens: 60,
			CostCents:        0,
		}
	}

	var evidence []string
	if deps != nil && deps.KBSearch != nil && strings.TrimSpace(req.SpaceID) != "" && strings.TrimSpace(req.Prompt) != "" {
		if hits, err := deps.KBSearch.Search(ctx, kb.SearchInput{
			AllowedSpaceIDs: []string{req.SpaceID},
			Query:           req.Prompt,
			TopK:            2,
		}); err == nil {
			for _, h := range hits {
				citeURI := normalizeVFSFileCitationURI(ctx, deps.KBVFS, h.SourceURI, h.AnchorMeta)
				evidence = append(evidence, fmt.Sprintf("`%s` — %s", citeURI, clipRunes(collapseWhitespace(h.Snippet), 120)))
			}
		}
	}

	var sb strings.Builder
	personaHint := clipRunes(collapseWhitespace(req.Agent.PersonaMD), 90)
	if personaHint != "" {
		fmt.Fprintf(&sb, "**%s**（%s · R%d｜%s）\n\n", req.Agent.Name, req.StepRole, req.Round, personaHint)
	} else {
		fmt.Fprintf(&sb, "**%s**（%s · R%d）\n\n", req.Agent.Name, req.StepRole, req.Round)
	}
	fmt.Fprintf(&sb, "针对「%s」的本地工作区研判：\n", clipRunes(collapseWhitespace(req.Prompt), 120))
	if len(evidence) > 0 {
		sb.WriteString("\n关联证据：\n")
		for _, ev := range evidence {
			fmt.Fprintf(&sb, "- %s\n", ev)
		}
	} else {
		sb.WriteString("- 当前空间未命中直接匹配的文档切片，建议补充相关背景文档或配置上游模型以开展深度讨论。\n")
	}
	if note != "" {
		fmt.Fprintf(&sb, "\n> %s", note)
	}
	return agentrooms.AgentTurnResponse{
		ContentMD:        strings.TrimSpace(sb.String()),
		PromptTokens:     40,
		CompletionTokens: 30,
		CostCents:        0,
	}
}

func extractMentionSlugs(text string) []string {
	matches := reRoomMention.FindAllStringSubmatch(text, -1)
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
		if _, ok := seen[slug]; ok {
			continue
		}
		seen[slug] = struct{}{}
		out = append(out, slug)
	}
	return out
}

// ---------------------------------------------------------------------------
// ContextProvider implementation (History + Project Context Pack + Skills)
// ---------------------------------------------------------------------------

type fdbaseContextProvider struct {
	deps *AIWiringDeps
}

func (p *fdbaseContextProvider) BuildContext(ctx context.Context, req conversations.RunRequest) (conversations.PromptContext, error) {
	var out conversations.PromptContext
	if p == nil || p.deps == nil {
		return out, nil
	}

	projectsSvc, _, _, devStudioSvc, _ := p.deps.snapshotModules()

	out.ConvMemoryMD = strings.TrimSpace(req.Conversation.MemoryMD)
	out.SummaryText = strings.TrimSpace(req.Conversation.SummaryText)
	if req.AgentPolicy != nil && strings.TrimSpace(req.AgentPolicy.PersonaMD) != "" {
		out.PersonaMD = strings.TrimSpace(req.AgentPolicy.PersonaMD)
	}

	var (
		history          []conversations.Message
		spaceMemoryMD    string
		projectContextMD string
		skillsPrompt     []conversations.SkillPrompt
		spaceTables      []tables.Table
	)

	// Run all 5 independent context I/O sources concurrently via errgroup (replaces 5-way serial waterfall).
	g, gCtx := errgroup.WithContext(ctx)

	// 1. Recent 80 conversation messages (ListRecentMessages fixes long-conversation history truncation bug).
	if p.deps.ConvStore != nil && strings.TrimSpace(req.Conversation.ID) != "" {
		g.Go(func() error {
			if recentStore, ok := p.deps.ConvStore.(interface {
				ListRecentMessages(ctx context.Context, convID string, limit int) ([]conversations.Message, error)
			}); ok {
				if msgs, err := recentStore.ListRecentMessages(gCtx, req.Conversation.ID, 80); err == nil {
					history = msgs
				}
				return nil
			}
			if msgs, err := p.deps.ConvStore.ListMessages(gCtx, req.Conversation.ID, 0, 80); err == nil {
				history = msgs
			}
			return nil
		})
	}

	// 2. Space-level MEMORY.md (read-only best-effort from VFS: .fdbase/MEMORY.md preferred, root MEMORY.md fallback).
	if p.deps.KBVFS != nil && strings.TrimSpace(req.Conversation.SpaceSlug) != "" {
		g.Go(func() error {
			for _, memPath := range []string{".fdbase/MEMORY.md", "MEMORY.md"} {
				if rawMem, _, err := p.deps.KBVFS.ReadFile(gCtx, req.Conversation.SpaceSlug, memPath); err == nil && len(rawMem) > 0 {
					spaceMemoryMD = clipRunes(strings.TrimSpace(string(rawMem)), 3000)
					break
				}
			}
			return nil
		})
	}

	// 3. Project Context Pack when conversation is linked to a project (enforcing space & private project ACL).
	if projectsSvc != nil && strings.TrimSpace(req.Conversation.ProjectID) != "" {
		g.Go(func() error {
			if proj, pErr := projectsSvc.GetProject(gCtx, req.Conversation.ProjectID); pErr == nil && proj != nil &&
				(req.SpaceID == "" || proj.SpaceID == req.SpaceID) {
				allowed := true
				if proj.Visibility == projects.VisibilityPrivate && strings.TrimSpace(req.Actor.UserID) != "" {
					role := strings.TrimSpace(req.Actor.Role)
					if role == "" {
						role = "member"
					}
					if ok, cErr := projectsSvc.CanReadProject(gCtx, req.Actor.UserID, role, "read", proj.ID); cErr != nil || !ok {
						allowed = false
					}
				}
				if allowed {
					if pack, err := projectsSvc.AssembleContextPack(gCtx, projects.AssembleInput{
						ProjectID:       proj.ID,
						Query:           req.UserMessage.ContentMD,
						BudgetTokens:    4000,
						EvidenceFetcher: p.deps.buildProjectEvidenceFetcher(),
					}); err == nil && pack != nil {
						projectContextMD = renderContextPackMarkdown(pack)
					}
				}
			}
			return nil
		})
	}

	// 4. Progressive Skills Disclosure: fetch enabled Space & Org skills.
	if devStudioSvc != nil && strings.TrimSpace(req.OrgID) != "" {
		g.Go(func() error {
			if skills, err := devStudioSvc.ListSkills(gCtx, devstudio.ListSkillsFilter{
				OrgID:       req.OrgID,
				SpaceID:     req.SpaceID,
				EnabledOnly: true,
				Limit:       100,
			}); err == nil && len(skills) > 0 {
				skillsPrompt = resolveProgressiveSkills(skills, req.UserMessage.ContentMD, req.AgentPolicy)
			}
			return nil
		})
	}

	// 5. Space tables summary.
	if p.deps.TablesStore != nil && strings.TrimSpace(req.SpaceID) != "" {
		g.Go(func() error {
			if tbls, err := p.deps.TablesStore.ListTables(gCtx, tables.ListTablesFilter{
				OrgID:   req.OrgID,
				SpaceID: req.SpaceID,
			}); err == nil {
				spaceTables = tbls
			}
			return nil
		})
	}

	_ = g.Wait()

	out.History = history
	out.SpaceMemoryMD = spaceMemoryMD
	out.ProjectContextMD = projectContextMD
	out.Skills = skillsPrompt

	// Concise workspace summary (space slug, available tables, project binding).
	var wsParts []string
	spaceLabel := req.Conversation.SpaceSlug
	if spaceLabel == "" {
		spaceLabel = req.SpaceID
	}
	if spaceLabel != "" {
		wsParts = append(wsParts, fmt.Sprintf("- 当前空间: `%s`", spaceLabel))
	}
	if req.Conversation.ProjectID != "" {
		wsParts = append(wsParts, fmt.Sprintf("- 关联项目 ID: `%s`", req.Conversation.ProjectID))
	}
	if len(spaceTables) > 0 {
		names := make([]string, 0, min(6, len(spaceTables)))
		for i, t := range spaceTables {
			if i >= 6 {
				break
			}
			names = append(names, fmt.Sprintf("%s (`%s`)", t.Name, t.Slug))
		}
		wsParts = append(wsParts, fmt.Sprintf("- 空间数据表 (%d): %s", len(spaceTables), strings.Join(names, "、")))
	}
	out.WorkspaceSummary = strings.Join(wsParts, "\n")
	return out, nil
}

func renderContextPackMarkdown(pack *projects.ContextPack) string {
	if pack == nil {
		return ""
	}
	var sb strings.Builder
	if len(pack.L1Invariants) > 0 {
		sb.WriteString("### 核心不变式 (L1 Invariants)\n")
		for _, inv := range pack.L1Invariants {
			fmt.Fprintf(&sb, "- %s\n", inv)
		}
		sb.WriteString("\n")
	}
	for _, sec := range pack.Sections {
		if len(sec.Items) == 0 {
			continue
		}
		title := sec.Title
		if title == "" {
			title = sec.Key
		}
		fmt.Fprintf(&sb, "### %s\n", title)
		for _, it := range sec.Items {
			line := fmt.Sprintf("- **%s**: %s", it.Title, clipRunes(collapseWhitespace(it.Content), 360))
			if it.Citation != "" {
				line += fmt.Sprintf(" (`%s`)", it.Citation)
			}
			if it.Freshness == "stale" {
				line += " [stale]"
			}
			sb.WriteString(line + "\n")
		}
		sb.WriteString("\n")
	}
	return strings.TrimSpace(sb.String())
}

// ---------------------------------------------------------------------------
// FDBase Tool Registry (9 structured tools)
// ---------------------------------------------------------------------------


func resolveProgressiveSkills(
	skills []devstudio.Skill,
	userPrompt string,
	policy *conversations.AgentPolicy,
) []conversations.SkillPrompt {
	if len(skills) == 0 {
		return nil
	}
	boundSet := make(map[string]struct{})
	if policy != nil {
		for _, s := range policy.SkillSlugs {
			if norm := strings.ToLower(strings.TrimSpace(s)); norm != "" {
				boundSet[norm] = struct{}{}
			}
		}
	}
	promptLower := strings.ToLower(userPrompt)
	out := make([]conversations.SkillPrompt, 0, len(skills))

	for _, sk := range skills {
		if strings.TrimSpace(sk.ContentMD) == "" {
			continue
		}
		fm, body := manifest.ParseSkillFrontmatter(sk.ContentMD)
		name := strings.TrimSpace(sk.Name)
		if name == "" || name == sk.Slug {
			if strings.TrimSpace(fm.Name) != "" {
				name = strings.TrimSpace(fm.Name)
			} else {
				name = sk.Slug
			}
		}
		desc := strings.TrimSpace(sk.Description)
		if desc == "" {
			desc = strings.TrimSpace(fm.Description)
		}

		slugLower := strings.ToLower(strings.TrimSpace(sk.Slug))
		_, isBound := boundSet[slugLower]
		isSlashTriggered := matchesSkillSlashCommand(promptLower, slugLower)
		isKeywordTriggered := false
		for _, kw := range fm.Triggers {
			k := strings.ToLower(strings.TrimSpace(kw))
			if k != "" && strings.Contains(promptLower, k) {
				isKeywordTriggered = true
				break
			}
		}

		activated := isBound || isSlashTriggered || isKeywordTriggered
		sp := conversations.SkillPrompt{
			Slug:         sk.Slug,
			Name:         name,
			Description:  desc,
			Triggers:     fm.Triggers,
			AllowedTools: fm.AllowedTools,
			Activated:    activated,
		}
		if activated {
			if body != "" {
				sp.PromptMD = body
			} else {
				sp.PromptMD = sk.ContentMD
			}
		}
		out = append(out, sp)
	}
	return out
}

func matchesSkillSlashCommand(promptLower, slugLower string) bool {
	if promptLower == "" || slugLower == "" {
		return false
	}
	for _, token := range []string{"/" + slugLower, "/skill:" + slugLower} {
		idx := strings.Index(promptLower, token)
		for idx >= 0 {
			validStart := idx == 0 || !isSlugWordByte(promptLower[idx-1])
			end := idx + len(token)
			validEnd := end == len(promptLower) || !isSlugWordByte(promptLower[end])
			if validStart && validEnd {
				return true
			}
			next := strings.Index(promptLower[idx+1:], token)
			if next < 0 {
				break
			}
			idx = idx + 1 + next
		}
	}
	return false
}

func isSlugWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_' || b == '-'
}

// BuildToolRegistry assembles FDBase's O(1) CompositeToolRegistry backed by Cordis ToolRegistry.
// Core microkernel tools are registered immediately; optional module tools are registered ONLY when
// their module plugin activates (either via Cordis plugin Scopes or when already present on deps).
func BuildToolRegistry(deps *AIWiringDeps) *compose.CompositeToolRegistry {
	if deps != nil && deps.CompositeTools != nil {
		return deps.CompositeTools
	}
	reg := compose.NewCompositeToolRegistryWithRuntime(deps.runtimeToolRegistry())
	if deps == nil {
		return reg
	}
	resolveSpaceSlug := func(ctx context.Context, inv conversations.ToolInvocation) string {
		if s := strings.TrimSpace(inv.SpaceSlug); s != "" {
			return s
		}
		if deps.Pool != nil && strings.TrimSpace(inv.SpaceID) != "" {
			var slug string
			if err := deps.Pool.QueryRow(ctx, `SELECT slug FROM spaces WHERE id = $1::uuid`, inv.SpaceID).Scan(&slug); err == nil && slug != "" {
				return slug
			}
		}
		return "org-all"
	}
	normalizeURI := func(ctx context.Context, rawURI string, anchorMeta map[string]any) string {
		return normalizeVFSFileCitationURI(ctx, deps.KBVFS, rawURI, anchorMeta)
	}

	// Core microkernel tool providers (always available on pure PG17 without pgvector).
	reg.Register(&toolproviders.KBProvider{
		Search:           deps.KBSearch,
		VFS:              deps.KBVFS,
		GetEmbedder: func() platformdb.QueryEmbedder {
			_, _, _, _, emb := deps.snapshotModules()
			if emb == nil {
				return nil
			}
			return emb
		},
		ResolveSpaceSlug: resolveSpaceSlug,
		NormalizeURI:     normalizeURI,
	})
	reg.Register(&toolproviders.TablesProvider{
		Store:            deps.TablesStore,
		ResolveSpaceSlug: resolveSpaceSlug,
	})
	reg.Register(&toolproviders.ConversationsProvider{
		Store:            deps.ConvStore,
		ResolveSpaceSlug: resolveSpaceSlug,
	})
	reg.Register(&toolproviders.ApprovalsProvider{
		Service:          deps.ApprovalsSvc,
		ResolveSpaceSlug: resolveSpaceSlug,
	})
	reg.Register(&toolproviders.ResourceResolveProvider{
		KBVFS:       deps.KBVFS,
		Tables:      deps.TablesStore,
		Approvals:   deps.ApprovalsSvc,
		ConvStore:   deps.ConvStore,
		ExtRegistry: deps.ExtRegistry,
		GetProjects: func() *projects.Service { p, _, _, _, _ := deps.snapshotModules(); return p },
		GetMeetings: func() *meetings.Service { _, m, _, _, _ := deps.snapshotModules(); return m },
		GetWorkflow: func() *workflows.Service { _, _, w, _, _ := deps.snapshotModules(); return w },
	})

	// Optional module tool providers (registered here only if already attached outside Cordis plugin scopes).
	projSvc, meetSvc, wfSvc, devSvc, _ := deps.snapshotModules()
	gitSvc, collabSvc := deps.snapshotNativeModules()
	if gitSvc != nil {
		reg.Register(&toolproviders.GitProvider{
			GetService:       func() *gitkb.Service { g, _ := deps.snapshotNativeModules(); return g },
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if meetSvc != nil {
		reg.Register(&toolproviders.MeetingsProvider{
			GetService:       func() *meetings.Service { _, m, _, _, _ := deps.snapshotModules(); return m },
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if projSvc != nil {
		reg.Register(&toolproviders.ProjectsProvider{
			GetService:       func() *projects.Service { p, _, _, _, _ := deps.snapshotModules(); return p },
			EvidenceFetcher:  deps.buildProjectEvidenceFetcher,
			RenderPack:       renderContextPackMarkdown,
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if collabSvc != nil {
		reg.Register(&toolproviders.CollabProvider{
			GetService:       func() *collab.Service { _, c := deps.snapshotNativeModules(); return c },
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if wfSvc != nil {
		reg.Register(&toolproviders.WorkflowsProvider{
			GetService:       func() *workflows.Service { _, _, w, _, _ := deps.snapshotModules(); return w },
			ResolveSpaceSlug: resolveSpaceSlug,
		})
	}
	if devSvc != nil {
		reg.Register(&toolproviders.ExternalMCPProvider{
			GetService: func() *devstudio.Service { _, _, _, ds, _ := deps.snapshotModules(); return ds },
		})
	}

	deps.mu.Lock()
	deps.CompositeTools = reg
	deps.mu.Unlock()
	return reg
}

func (d *AIWiringDeps) buildProjectEvidenceFetcher() projects.EvidenceFetcher {
	if d == nil || d.KBSearch == nil {
		return nil
	}
	return func(fCtx context.Context, proj *projects.Project, _ []projects.ProjectLink, query string) ([]projects.ContextItem, error) {
		q := strings.TrimSpace(query)
		if q == "" || proj == nil {
			return nil, nil
		}
		searchIn := kb.SearchInput{
			AllowedSpaceIDs: []string{proj.SpaceID},
			Query:           q,
			TopK:            6,
		}
		_, _, _, _, embedder := d.snapshotModules()
		if embedder != nil && d.KBSearch.HasPGVector(fCtx) {
			if vec, model, dim, ok := embedder.EmbedQuery(fCtx, proj.OrgID, proj.SpaceID, q); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
		hits, sErr := d.KBSearch.Search(fCtx, searchIn)
		if sErr != nil || len(hits) == 0 {
			return nil, nil
		}
		items := make([]projects.ContextItem, 0, len(hits))
		for _, h := range hits {
			citeURI := normalizeVFSFileCitationURI(fCtx, d.KBVFS, h.SourceURI, h.AnchorMeta)
			title := h.HeadingPath
			if title == "" {
				title = citeURI
			}
			items = append(items, projects.ContextItem{
				ID:        h.ChunkID,
				Kind:      h.SourceKind,
				Title:     title,
				Content:   h.Snippet,
				Citation:  citeURI,
				Authority: projects.AuthorityInferred,
				Freshness: projects.FreshnessFresh,
				SourceRev: h.SourceRev,
			})
		}
		return items, nil
	}
}


func normalizeVFSFileCitationURI(ctx context.Context, vfs *kb.VFSService, rawURI string, anchorMeta map[string]any) string {
	parsed, err := extsdk.ParseURI(strings.TrimSpace(rawURI))
	if err != nil || parsed.Provider != "vfs" || parsed.Kind != "file" {
		return rawURI
	}
	if _, err := uuid.Parse(strings.TrimSpace(parsed.ResourceID)); err != nil {
		return rawURI
	}

	var relPath string
	if anchorMeta != nil {
		if rp, ok := anchorMeta["rel_path"].(string); ok {
			relPath = strings.TrimPrefix(strings.TrimSpace(rp), "/")
		}
	}
	if relPath == "" && vfs != nil {
		qCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		if dbPath, ok := vfs.LookupRelPathByID(qCtx, parsed.ResourceID); ok {
			relPath = dbPath
		}
	}
	if relPath == "" {
		return rawURI
	}
	parsed.ResourceID = relPath
	return parsed.Format()
}

func collapseWhitespace(s string) string {
	return strings.TrimSpace(strings.Join(strings.Fields(s), " "))
}

func clipRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}
