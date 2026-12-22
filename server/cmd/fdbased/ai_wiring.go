package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/manifest"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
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
	KBEmbedder     *kb.GatewayEmbedder
	TablesStore    *tables.Store
	ApprovalsSvc   *approvals.Service
	ExtRegistry    *registry.Registry
	EventBus       drivers.EventBus

	// Optional Tier-B modules (may be supplied upfront or bound later via AttachModules).
	ProjectsSvc  *projects.Service
	MeetingsSvc  *meetings.Service
	WorkflowsSvc *workflows.Service
	DevStudioSvc *devstudio.Service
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

// SetKBEmbedder attaches the GatewayEmbedder after construction so kb_search automatically
// activates PG17 RRF hybrid search whenever an embedding model is configured.
func (d *AIWiringDeps) SetKBEmbedder(emb *kb.GatewayEmbedder) {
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

func (d *AIWiringDeps) snapshotModules() (*projects.Service, *meetings.Service, *workflows.Service, *devstudio.Service, *kb.GatewayEmbedder) {
	if d == nil {
		return nil, nil, nil, nil, nil
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.ProjectsSvc, d.MeetingsSvc, d.WorkflowsSvc, d.DevStudioSvc, d.KBEmbedder
}

// BuildKBEmbedder creates an optional OpenAI-compatible GatewayEmbedder for kb.RefineryService
// and hybrid RRF search. Gracefully degrades to FTS-only no-op when no embedding provider is configured.
func BuildKBEmbedder(deps *AIWiringDeps) *kb.GatewayEmbedder {
	if deps == nil {
		return kb.NewGatewayEmbedder(kb.GatewayEmbedderConfig{})
	}
	client := deps.gatewayClient()
	pool := deps.Pool
	emb := kb.NewGatewayEmbedder(kb.GatewayEmbedderConfig{
		Client:     client,
		ModelAlias: "embedding",
		OrgIDResolver: func(ctx context.Context) string {
			if pool == nil {
				return ""
			}
			var orgID string
			qCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			_ = pool.QueryRow(qCtx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID)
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
		Tools:          &fdbaseToolRegistry{deps: deps},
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
			if orgID == "" && deps != nil && deps.Pool != nil && strings.TrimSpace(req.ConversationID) != "" {
				_ = deps.Pool.QueryRow(ctx, `SELECT org_id::text FROM conversations WHERE id = $1::uuid`, req.ConversationID).Scan(&orgID)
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
			toolReg := &fdbaseToolRegistry{deps: deps}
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
				citeURI := normalizeVFSFileCitationURI(ctx, deps.Pool, h.SourceURI, h.AnchorMeta)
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

	// 1. Recent conversation messages for multi-turn continuity (fetch wider window for budget compaction).
	if p.deps.ConvStore != nil && strings.TrimSpace(req.Conversation.ID) != "" {
		if msgs, err := p.deps.ConvStore.ListMessages(ctx, req.Conversation.ID, 0, 80); err == nil {
			out.History = msgs
		}
	}
	out.ConvMemoryMD = strings.TrimSpace(req.Conversation.MemoryMD)
	out.SummaryText = strings.TrimSpace(req.Conversation.SummaryText)
	if req.AgentPolicy != nil && strings.TrimSpace(req.AgentPolicy.PersonaMD) != "" {
		out.PersonaMD = strings.TrimSpace(req.AgentPolicy.PersonaMD)
	}

	// 1b. Space-level MEMORY.md (read-only best-effort from VFS: .fdbase/MEMORY.md preferred, root MEMORY.md fallback).
	if p.deps.KBVFS != nil && strings.TrimSpace(req.Conversation.SpaceSlug) != "" {
		for _, memPath := range []string{".fdbase/MEMORY.md", "MEMORY.md"} {
			if rawMem, _, err := p.deps.KBVFS.ReadFile(ctx, req.Conversation.SpaceSlug, memPath); err == nil && len(rawMem) > 0 {
				out.SpaceMemoryMD = clipRunes(strings.TrimSpace(string(rawMem)), 3000)
				break
			}
		}
	}

	// 2. Project Context Pack when conversation is linked to a project (enforcing space & private project ACL).
	if projectsSvc != nil && strings.TrimSpace(req.Conversation.ProjectID) != "" {
		if proj, pErr := projectsSvc.GetProject(ctx, req.Conversation.ProjectID); pErr == nil && proj != nil &&
			(req.SpaceID == "" || proj.SpaceID == req.SpaceID) {
			allowed := true
			if proj.Visibility == projects.VisibilityPrivate && strings.TrimSpace(req.Actor.UserID) != "" {
				role := strings.TrimSpace(req.Actor.Role)
				if role == "" {
					role = "member"
				}
				if ok, cErr := projectsSvc.CanReadProject(ctx, req.Actor.UserID, role, "read", proj.ID); cErr != nil || !ok {
					allowed = false
				}
			}
			if allowed {
				if pack, err := projectsSvc.AssembleContextPack(ctx, projects.AssembleInput{
					ProjectID:       proj.ID,
					Query:           req.UserMessage.ContentMD,
					BudgetTokens:    4000,
					EvidenceFetcher: p.deps.buildProjectEvidenceFetcher(),
				}); err == nil && pack != nil {
					out.ProjectContextMD = renderContextPackMarkdown(pack)
				}
			}
		}
	}

	// 3. Progressive Skills Disclosure: fetch all enabled Space & Org skills; inject lightweight
	// catalog for all of them and expand full SKILL.md body ONLY for skills activated by
	// `/slug` / `/skill:slug`, frontmatter triggers, or explicit AgentProfile binding.
	if devStudioSvc != nil && strings.TrimSpace(req.OrgID) != "" {
		if skills, err := devStudioSvc.ListSkills(ctx, devstudio.ListSkillsFilter{
			OrgID:       req.OrgID,
			SpaceID:     req.SpaceID,
			EnabledOnly: true,
			Limit:       100,
		}); err == nil && len(skills) > 0 {
			out.Skills = resolveProgressiveSkills(skills, req.UserMessage.ContentMD, req.AgentPolicy)
		}
	}

	// 4. Concise workspace summary (space slug, available tables, project binding).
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
	if p.deps.TablesStore != nil && strings.TrimSpace(req.SpaceID) != "" {
		if tbls, err := p.deps.TablesStore.ListTables(ctx, tables.ListTablesFilter{
			OrgID:   req.OrgID,
			SpaceID: req.SpaceID,
		}); err == nil && len(tbls) > 0 {
			names := make([]string, 0, min(6, len(tbls)))
			for i, t := range tbls {
				if i >= 6 {
					break
				}
				names = append(names, fmt.Sprintf("%s (`%s`)", t.Name, t.Slug))
			}
			wsParts = append(wsParts, fmt.Sprintf("- 空间数据表 (%d): %s", len(tbls), strings.Join(names, "、")))
		}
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

type fdbaseToolRegistry struct {
	deps *AIWiringDeps
}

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

func (r *fdbaseToolRegistry) ListTools(ctx context.Context, req conversations.RunRequest) []conversations.ToolDef {
	if r == nil || r.deps == nil {
		return nil
	}
	projectsSvc, meetingsSvc, workflowsSvc, devStudioSvc, _ := r.deps.snapshotModules()
	defs := make([]conversations.ToolDef, 0, 16)

	if r.deps.KBSearch != nil {
		defs = append(defs, conversations.ToolDef{
			Name:        "kb_search",
			Description: "检索当前空间知识库（文档、会议纪要、Git 代码库、对话记录），返回高相关片段与 fdb:// 引用链接。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"query":{"type":"string","description":"检索关键词或自然语言问题"},"top_k":{"type":"integer","description":"返回条数，默认 5，最大 20"}},"required":["query"]}`),
		})
	}
	if r.deps.KBVFS != nil {
		defs = append(defs, conversations.ToolDef{
			Name:        "space_read_file",
			Description: "读取当前空间 VFS 中的文本/Markdown 文件内容，或当 path 为空时列出空间根目录文件列表。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"path":{"type":"string","description":"空间内相对文件路径，如 docs/plan.md；留空列出根目录"}},"required":[]}`),
		})
	}
	if r.deps.TablesStore != nil {
		defs = append(defs, conversations.ToolDef{
			Name:        "table_list",
			Description: "列出当前空间内的结构化数据表及其 slug、名称与描述。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"limit":{"type":"integer","description":"最多返回表数量，默认 20"}},"required":[]}`),
		})
		defs = append(defs, conversations.ToolDef{
			Name:        "table_query",
			Description: "服务端查询指定数据表（支持 table_id 或 table_slug），支持跨页关键词搜索、结构化多条件筛选（AND/OR）与排序。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"table_id":{"type":"string","description":"数据表 UUID 或 slug"},"query":{"type":"string","description":"可选服务端跨列关键词搜索"},"filter_conjunction":{"type":"string","enum":["and","or"],"description":"多筛选条件组合逻辑，默认 and"},"filters":{"type":"array","description":"可选结构化筛选条件 [{field, op, value}]","items":{"type":"object","properties":{"field":{"type":"string"},"op":{"type":"string"},"value":{}},"required":["field","op"]}},"limit":{"type":"integer","description":"返回记录条数，默认 10，最大 50"}},"required":["table_id"]}`),
		})
		defs = append(defs, conversations.ToolDef{
			Name:        "table_aggregate",
			Description: "对数据表执行服务端分组统计与多列汇总（sum/avg/min/max/count/empty_count），支持结合筛选条件与关键词搜索。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"table_id":{"type":"string","description":"数据表 UUID 或 slug"},"group_by":{"type":"string","description":"可选分组 field_key"},"metric":{"type":"string","enum":["count","sum","avg","min","max"],"description":"分组指标函数"},"metric_field":{"type":"string","description":"指标字段 field_key"},"query":{"type":"string","description":"可选搜索关键词"},"include_column_summaries":{"type":"boolean","description":"是否返回全表各数值/非敏感列底栏汇总，默认 true"}},"required":["table_id"]}`),
		})
		defs = append(defs, conversations.ToolDef{
			Name:        "table_propose_upsert",
			Description: "向指定数据表提交结构化 AI Diff 暂存提案（不直接覆盖正式数据），自动执行公式试算与异常检测，供用户在表格 Diff 审阅面板一键核对入库。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"table_id":{"type":"string","description":"数据表 UUID 或 slug"},"summary":{"type":"string","description":"本次提案变更摘要"},"rows":{"type":"array","description":"待写入行数组 [{record_id?, data: {field_key: value}, cell_sources?: {field_key: {uri, anchor, confidence}}}]","items":{"type":"object","properties":{"record_id":{"type":"string"},"data":{"type":"object"},"cell_sources":{"type":"object"}},"required":["data"]}}},"required":["table_id","rows"]}`),
		})
	}
	if projectsSvc != nil {
		defs = append(defs, conversations.ToolDef{
			Name:        "project_context_pack",
			Description: "组装并读取指定项目的 7 段式 Context Pack（项目简介、决策记忆、约束、术语、来源证据、会话摘要、待审批项）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"project_id":{"type":"string","description":"项目 UUID（默认当前会话关联项目）"},"query":{"type":"string","description":"可选焦点问题"}},"required":[]}`),
		})
	}
	if meetingsSvc != nil {
		defs = append(defs,
			conversations.ToolDef{
				Name:        "meeting_list",
				Description: "列出当前空间近期会议纪要、摘要与待办行动项。",
				Parameters:  json.RawMessage(`{"type":"object","properties":{"limit":{"type":"integer","description":"最多返回条数，默认 10"}},"required":[]}`),
			},
			conversations.ToolDef{
				Name:        "meeting_get",
				Description: "读取单场会议的完整结构化纪要、智能章节、行动项、附件摘要与带毫秒时间戳的逐字稿。",
				Parameters:  json.RawMessage(`{"type":"object","properties":{"meeting_id":{"type":"string","description":"会议 UUID"}},"required":["meeting_id"]}`),
			},
		)
	}
	if r.deps.ApprovalsSvc != nil {
		defs = append(defs, conversations.ToolDef{
			Name:        "approval_request",
			Description: "发起一条人工审批（HITL）请求，用于需要人类确认的敏感写操作或业务审批。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"kind":{"type":"string","description":"审批类型，如 table_mutation / external_action / general"},"title":{"type":"string","description":"审批标题"},"summary":{"type":"string","description":"审批背景与变更说明"},"payload":{"type":"object","description":"可选结构化负载"}},"required":["title","summary"]}`),
		})
	}
	if workflowsSvc != nil {
		defs = append(defs, conversations.ToolDef{
			Name:        "workflow_trigger",
			Description: "手动触发指定自动化工作流（受防风暴深度/幂等/限流保护）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"workflow_id":{"type":"string","description":"工作流 UUID"},"payload":{"type":"object","description":"可选触发事件负载 JSON"}},"required":["workflow_id"]}`),
		})
	}
	defs = append(defs, conversations.ToolDef{
		Name:        "resource_resolve",
		Description: "解析任意 fdb://<space>/<provider>/<kind>/<id> 规范资源链接，返回对象元数据、摘要与可用扩展动作。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"uri":{"type":"string","description":"完整 fdb:// 资源 URI"}},"required":["uri"]}`),
	})

	// Dynamically bridge enabled streamable_http external MCP servers registered in mod-dev-studio.
	if devStudioSvc != nil && strings.TrimSpace(req.OrgID) != "" {
		boundMCP := make(map[string]struct{})
		if req.AgentPolicy != nil {
			for _, slug := range req.AgentPolicy.MCPServerSlugs {
				if norm := strings.ToLower(strings.TrimSpace(slug)); norm != "" {
					boundMCP[norm] = struct{}{}
				}
			}
		}
		if srvs, err := devStudioSvc.ListMCPServers(ctx, devstudio.ListMCPServersFilter{
			OrgID:       req.OrgID,
			SpaceID:     req.SpaceID,
			EnabledOnly: true,
			Limit:       20,
		}); err == nil && len(srvs) > 0 {
			hasDeferred := false
			for _, srv := range srvs {
				if srv.Transport != devstudio.MCPTransportStreamableHTTP {
					continue
				}
				_, explicitlyBound := boundMCP[strings.ToLower(strings.TrimSpace(srv.Slug))]
				if srv.Exposure != devstudio.MCPExposureEager && !explicitlyBound {
					hasDeferred = true
					continue
				}
				probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
				mcpTools, mErr := devStudioSvc.ListMCPServerTools(probeCtx, req.OrgID, srv.ID)
				cancel()
				if mErr != nil || len(mcpTools) == 0 {
					continue
				}
				for _, mt := range mcpTools {
					fullName := fmt.Sprintf("mcp__%s__%s", srv.Slug, mt.Name)
					desc := strings.TrimSpace(mt.Description)
					if desc == "" {
						desc = fmt.Sprintf("External MCP tool %s on %s", mt.Name, srv.Name)
					} else {
						desc = fmt.Sprintf("[MCP:%s] %s", srv.Name, desc)
					}
					params := json.RawMessage(`{"type":"object","properties":{}}`)
					if len(mt.InputSchema) > 0 {
						if encoded, err := json.Marshal(mt.InputSchema); err == nil && json.Valid(encoded) {
							params = encoded
						}
					}
					defs = append(defs, conversations.ToolDef{
						Name:        fullName,
						Description: desc,
						Parameters:  params,
					})
				}
			}
			if hasDeferred {
				defs = append(defs, conversations.ToolDef{
					Name:        "mcp_discover",
					Description: "列出当前空间/组织已注册的延迟加载（deferred）外部 MCP 服务器及其可用工具清单。",
					Parameters:  json.RawMessage(`{"type":"object","properties":{"server_slug":{"type":"string","description":"可选指定 MCP 服务器 slug"}},"required":[]}`),
				})
			}
		}
	}

	return defs
}

func (r *fdbaseToolRegistry) ExecuteTool(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if r == nil || r.deps == nil {
		return conversations.ToolResult{IsError: true, Content: "tool registry unavailable"}, nil
	}
	if strings.HasPrefix(inv.ToolName, "mcp__") {
		return r.execExternalMCPTool(ctx, inv)
	}
	switch inv.ToolName {
	case "kb_search":
		return r.execKBSearch(ctx, inv)
	case "space_read_file":
		return r.execSpaceReadFile(ctx, inv)
	case "table_list":
		return r.execTableList(ctx, inv)
	case "table_query":
		return r.execTableQuery(ctx, inv)
	case "table_aggregate":
		return r.execTableAggregate(ctx, inv)
	case "table_propose_upsert":
		return r.execTableProposeUpsert(ctx, inv)
	case "project_context_pack":
		return r.execProjectContextPack(ctx, inv)
	case "meeting_list":
		return r.execMeetingList(ctx, inv)
	case "meeting_get":
		return r.execMeetingGet(ctx, inv)
	case "approval_request":
		return r.execApprovalRequest(ctx, inv)
	case "workflow_trigger":
		return r.execWorkflowTrigger(ctx, inv)
	case "resource_resolve":
		return r.execResourceResolve(ctx, inv)
	case "mcp_discover":
		return r.execMCPDiscover(ctx, inv)
	default:
		return conversations.ToolResult{
			IsError: true,
			Content: fmt.Sprintf("unknown tool %q", inv.ToolName),
		}, nil
	}
}

func (r *fdbaseToolRegistry) execMCPDiscover(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	_, _, _, devStudioSvc, _ := r.deps.snapshotModules()
	if devStudioSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "dev-studio module not enabled"}, nil
	}
	var args struct {
		ServerSlug string `json:"server_slug"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	targetSlug := strings.ToLower(strings.TrimSpace(args.ServerSlug))

	srvs, err := devStudioSvc.ListMCPServers(ctx, devstudio.ListMCPServersFilter{
		OrgID:       inv.OrgID,
		SpaceID:     inv.SpaceID,
		EnabledOnly: true,
		Limit:       20,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	var sb strings.Builder
	found := 0
	for _, srv := range srvs {
		if targetSlug != "" && strings.ToLower(srv.Slug) != targetSlug {
			continue
		}
		found++
		fmt.Fprintf(&sb, "- **%s** (`%s`, transport=%s, exposure=%s)\n", srv.Name, srv.Slug, srv.Transport, srv.Exposure)
		if srv.Transport == devstudio.MCPTransportStreamableHTTP {
			pCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
			tools, tErr := devStudioSvc.ListMCPServerTools(pCtx, inv.OrgID, srv.ID)
			cancel()
			if tErr == nil && len(tools) > 0 {
				for _, t := range tools {
					fmt.Fprintf(&sb, "  - `mcp__%s__%s`: %s\n", srv.Slug, t.Name, clipRunes(t.Description, 120))
				}
			}
		}
	}
	if found == 0 {
		return conversations.ToolResult{Content: "当前未发现匹配的已启用外部 MCP 服务器。"}, nil
	}
	return conversations.ToolResult{Content: strings.TrimSpace(sb.String())}, nil
}

func (r *fdbaseToolRegistry) execExternalMCPTool(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	_, _, _, devStudioSvc, _ := r.deps.snapshotModules()
	if devStudioSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "dev-studio module not enabled"}, nil
	}
	parts := strings.SplitN(inv.ToolName, "__", 3)
	if len(parts) != 3 || parts[1] == "" || parts[2] == "" {
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("invalid MCP tool name %q", inv.ToolName)}, nil
	}
	serverSlug, rawToolName := parts[1], parts[2]

	srvs, err := devStudioSvc.ListMCPServers(ctx, devstudio.ListMCPServersFilter{
		OrgID:       inv.OrgID,
		SpaceID:     inv.SpaceID,
		EnabledOnly: true,
		Limit:       50,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	var targetID string
	for _, srv := range srvs {
		if strings.EqualFold(srv.Slug, serverSlug) {
			targetID = srv.ID
			break
		}
	}
	if targetID == "" {
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("enabled MCP server %q not found", serverSlug)}, nil
	}

	var argsMap map[string]any
	if len(inv.Arguments) > 0 {
		_ = json.Unmarshal(inv.Arguments, &argsMap)
	}
	res, err := devStudioSvc.CallMCPTool(ctx, inv.OrgID, targetID, rawToolName, argsMap)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	return conversations.ToolResult{
		Content: res.Content,
		IsError: res.IsError,
		Data:    conversations.FormatJSON(res.RawResult),
	}, nil
}

func (r *fdbaseToolRegistry) resolveSpaceSlug(ctx context.Context, inv conversations.ToolInvocation) string {
	if s := strings.TrimSpace(inv.SpaceSlug); s != "" {
		return s
	}
	if r.deps.Pool != nil && strings.TrimSpace(inv.SpaceID) != "" {
		var slug string
		if err := r.deps.Pool.QueryRow(ctx, `SELECT slug FROM spaces WHERE id = $1::uuid`, inv.SpaceID).Scan(&slug); err == nil && slug != "" {
			return slug
		}
	}
	return "org-all"
}

func (r *fdbaseToolRegistry) execKBSearch(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if r.deps.KBSearch == nil {
		return conversations.ToolResult{IsError: true, Content: "kb_search service not configured"}, nil
	}
	var args struct {
		Query string `json:"query"`
		TopK  int    `json:"top_k"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	query := strings.TrimSpace(args.Query)
	if query == "" {
		return conversations.ToolResult{IsError: true, Content: "query is required"}, nil
	}
	topK := args.TopK
	if topK <= 0 {
		topK = 5
	}
	if topK > 20 {
		topK = 20
	}

	searchIn := kb.SearchInput{
		AllowedSpaceIDs: []string{inv.SpaceID},
		Query:           query,
		TopK:            topK,
	}

	// Activate PG17 RRF hybrid search automatically when GatewayEmbedder has a usable embedding model.
	_, _, _, _, embedder := r.deps.snapshotModules()
	if embedder != nil {
		if vec, model, dim, ok := embedder.EmbedQuery(ctx, inv.OrgID, inv.SpaceID, query); ok {
			searchIn.QueryEmbedding = vec
			searchIn.EmbeddingModel = model
			searchIn.EmbeddingDim = dim
		}
	}

	hits, err := r.deps.KBSearch.Search(ctx, searchIn)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if len(hits) == 0 {
		return conversations.ToolResult{
			Content: fmt.Sprintf("未在当前空间知识库找到与「%s」匹配的片段。", query),
			Data:    json.RawMessage(`{"hits":[]}`),
		}, nil
	}

	var sb strings.Builder
	citations := make([]conversations.CitationRef, 0, len(hits))
	for i, h := range hits {
		citeURI := normalizeVFSFileCitationURI(ctx, r.deps.Pool, h.SourceURI, h.AnchorMeta)
		title := h.HeadingPath
		if title == "" {
			if rp, ok := h.AnchorMeta["rel_path"].(string); ok && strings.TrimSpace(rp) != "" {
				title = strings.TrimSpace(rp)
			} else if parsed, err := extsdk.ParseURI(citeURI); err == nil && parsed.Provider == "vfs" && parsed.Kind == "file" {
				title = parsed.ResourceID
			} else {
				title = citeURI
			}
		}
		fmt.Fprintf(&sb, "%d. **%s** (`%s`, score=%.3f)\n   %s\n", i+1, title, citeURI, h.Score, collapseWhitespace(h.Snippet))
		citations = append(citations, conversations.CitationRef{
			URI:     citeURI,
			Title:   title,
			Kind:    h.SourceKind,
			Snippet: clipRunes(collapseWhitespace(h.Snippet), 160),
		})
	}
	return conversations.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      conversations.FormatJSON(map[string]any{"hits": hits}),
	}, nil
}

func (r *fdbaseToolRegistry) execSpaceReadFile(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if r.deps.KBVFS == nil {
		return conversations.ToolResult{IsError: true, Content: "VFS service not configured"}, nil
	}
	var args struct {
		Path string `json:"path"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	spaceSlug := r.resolveSpaceSlug(ctx, inv)
	relPath := strings.TrimSpace(args.Path)

	if relPath == "" {
		entries, err := r.deps.KBVFS.ListFiles(ctx, spaceSlug, "")
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		if len(entries) == 0 {
			return conversations.ToolResult{Content: fmt.Sprintf("空间 `%s` 暂无文件。", spaceSlug)}, nil
		}
		var sb strings.Builder
		citations := make([]conversations.CitationRef, 0, len(entries))
		for i, e := range entries {
			if i >= 30 {
				break
			}
			uri := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, strings.TrimPrefix(e.RelPath, "/"))
			kind := "file"
			if e.IsDir {
				kind = "dir"
			}
			fmt.Fprintf(&sb, "- [%s] %s (`%s`, %d bytes)\n", kind, e.RelPath, uri, e.SizeBytes)
			if !e.IsDir {
				citations = append(citations, conversations.CitationRef{URI: uri, Title: e.Name, Kind: "file"})
			}
		}
		return conversations.ToolResult{
			Content:   strings.TrimSpace(sb.String()),
			Citations: citations,
			Data:      conversations.FormatJSON(map[string]any{"entries": entries}),
		}, nil
	}

	raw, sf, err := r.deps.KBVFS.ReadFile(ctx, spaceSlug, relPath)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	cleanRelPath := strings.TrimPrefix(relPath, "/")
	if sf != nil && strings.TrimSpace(sf.RelPath) != "" {
		cleanRelPath = strings.TrimPrefix(strings.TrimSpace(sf.RelPath), "/")
	}
	uri := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, cleanRelPath)
	text := clipRunes(string(raw), 6000)
	return conversations.ToolResult{
		Content: fmt.Sprintf("文件 `%s` (`%s`):\n\n%s", relPath, uri, text),
		Citations: []conversations.CitationRef{
			{URI: uri, Title: relPath, Kind: "file"},
		},
	}, nil
}

func (r *fdbaseToolRegistry) execTableList(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if r.deps.TablesStore == nil {
		return conversations.ToolResult{IsError: true, Content: "tables store not configured"}, nil
	}
	var args struct {
		Limit int `json:"limit"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	limit := args.Limit
	if limit <= 0 || limit > 50 {
		limit = 20
	}

	tbls, err := r.deps.TablesStore.ListTables(ctx, tables.ListTablesFilter{
		OrgID:   inv.OrgID,
		SpaceID: inv.SpaceID,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if len(tbls) == 0 {
		return conversations.ToolResult{
			Content: "当前空间暂无数据表。",
			Data:    json.RawMessage(`{"tables":[]}`),
		}, nil
	}
	if len(tbls) > limit {
		tbls = tbls[:limit]
	}

	spaceSlug := r.resolveSpaceSlug(ctx, inv)
	var sb strings.Builder
	citations := make([]conversations.CitationRef, 0, len(tbls))
	for _, t := range tbls {
		uri := fmt.Sprintf("fdb://%s/tables/table/%s", spaceSlug, t.ID)
		desc := strings.TrimSpace(t.Description)
		if desc != "" {
			fmt.Fprintf(&sb, "- **%s** (`%s`): %s — `%s`\n", t.Name, t.Slug, desc, uri)
		} else {
			fmt.Fprintf(&sb, "- **%s** (`%s`) — `%s`\n", t.Name, t.Slug, uri)
		}
		citations = append(citations, conversations.CitationRef{
			URI:   uri,
			Title: t.Name,
			Kind:  "table",
		})
	}
	return conversations.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      conversations.FormatJSON(map[string]any{"tables": tbls}),
	}, nil
}

func (r *fdbaseToolRegistry) execTableQuery(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if r.deps.TablesStore == nil {
		return conversations.ToolResult{IsError: true, Content: "tables store not configured"}, nil
	}
	var args struct {
		TableID           string               `json:"table_id"`
		Query             string               `json:"query"`
		FilterConjunction string               `json:"filter_conjunction"`
		Filters           []tables.QueryFilter `json:"filters"`
		Limit             int                  `json:"limit"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	target := strings.TrimSpace(args.TableID)
	if target == "" {
		return conversations.ToolResult{IsError: true, Content: "table_id is required"}, nil
	}
	limit := args.Limit
	if limit <= 0 {
		limit = 10
	}
	if limit > 50 {
		limit = 50
	}

	spaceSlug := r.resolveSpaceSlug(ctx, inv)
	tblSchema, err := r.deps.TablesStore.GetTableWithSchema(ctx, target)
	if err != nil {
		tblSchema, err = r.deps.TablesStore.GetTableBySlug(ctx, spaceSlug, target)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
	}
	if strings.TrimSpace(inv.SpaceID) != "" && tblSchema.Table.SpaceID != strings.TrimSpace(inv.SpaceID) {
		return conversations.ToolResult{IsError: true, Content: "table does not belong to the active space"}, nil
	}

	// Execute real server-side filtering & cross-page keyword search (strictly omitting sensitive columns).
	res, err := r.deps.TablesStore.QueryRecords(ctx, tblSchema.Table.ID, tables.QueryRecordsInput{
		Limit:             limit,
		Search:            strings.TrimSpace(args.Query),
		FilterConjunction: strings.TrimSpace(args.FilterConjunction),
		Filters:           args.Filters,
		CanViewSensitive:  false,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}

	matched := res.Items
	if matched == nil {
		matched = []tables.Record{}
	}

	tableURI := fmt.Sprintf("fdb://%s/tables/table/%s", spaceSlug, tblSchema.Table.ID)
	citations := []conversations.CitationRef{
		{URI: tableURI, Title: tblSchema.Table.Name, Kind: "table"},
	}

	fields := res.Fields
	if len(fields) == 0 {
		fields = tblSchema.Fields
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, "数据表 **%s** (`%s`，命中 %d 条记录，展示 %d 条)：\n", tblSchema.Table.Name, tableURI, res.Total, len(matched))
	for _, rec := range matched {
		recURI := fmt.Sprintf("fdb://%s/tables/record/%s/%s", spaceSlug, tblSchema.Table.ID, rec.ID)
		summary := formatRecordSummary(rec.Data, rec.Computed, fields)
		fmt.Fprintf(&sb, "- #%d: %s (`%s`)\n", rec.AutoNumber, summary, recURI)
		citations = append(citations, conversations.CitationRef{
			URI:     recURI,
			Title:   fmt.Sprintf("%s #%d", tblSchema.Table.Name, rec.AutoNumber),
			Kind:    "record",
			Snippet: clipRunes(summary, 140),
		})
	}
	return conversations.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      conversations.FormatJSON(map[string]any{"table": tblSchema.Table, "total": res.Total, "items": matched}),
	}, nil
}

func (r *fdbaseToolRegistry) execTableAggregate(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if r.deps.TablesStore == nil {
		return conversations.ToolResult{IsError: true, Content: "tables store not configured"}, nil
	}
	var args struct {
		TableID                string               `json:"table_id"`
		GroupBy                string               `json:"group_by"`
		Metric                 string               `json:"metric"`
		MetricField            string               `json:"metric_field"`
		Query                  string               `json:"query"`
		Filters                []tables.QueryFilter `json:"filters"`
		IncludeColumnSummaries *bool                `json:"include_column_summaries"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	target := strings.TrimSpace(args.TableID)
	if target == "" {
		return conversations.ToolResult{IsError: true, Content: "table_id is required"}, nil
	}
	spaceSlug := r.resolveSpaceSlug(ctx, inv)
	tblSchema, err := r.deps.TablesStore.GetTableWithSchema(ctx, target)
	if err != nil {
		tblSchema, err = r.deps.TablesStore.GetTableBySlug(ctx, spaceSlug, target)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
	}
	if strings.TrimSpace(inv.SpaceID) != "" && tblSchema.Table.SpaceID != strings.TrimSpace(inv.SpaceID) {
		return conversations.ToolResult{IsError: true, Content: "table does not belong to the active space"}, nil
	}

	includeSummaries := true
	if args.IncludeColumnSummaries != nil {
		includeSummaries = *args.IncludeColumnSummaries
	}
	res, err := r.deps.TablesStore.AggregateRecords(ctx, tblSchema.Table.ID, tables.AggregateInput{
		GroupBy:                strings.TrimSpace(args.GroupBy),
		Metric:                 strings.TrimSpace(args.Metric),
		MetricField:            strings.TrimSpace(args.MetricField),
		Search:                 strings.TrimSpace(args.Query),
		Filters:                args.Filters,
		IncludeColumnSummaries: includeSummaries,
		CanViewSensitive:       false,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}

	tableURI := fmt.Sprintf("fdb://%s/tables/table/%s", spaceSlug, tblSchema.Table.ID)
	var sb strings.Builder
	fmt.Fprintf(&sb, "数据表 **%s** 汇总统计（共 %d 条记录）：\n", tblSchema.Table.Name, res.TotalCount)
	if res.GroupBy != "" && len(res.Buckets) > 0 {
		fmt.Fprintf(&sb, "- 按 `%s` 分组（%s）：\n", res.GroupBy, res.Metric)
		for _, b := range res.Buckets {
			if b.Sum != nil {
				fmt.Fprintf(&sb, "  - %s: %d 条（sum=%.2f, avg=%.2f）\n", b.Key, b.Count, *b.Sum, *b.Avg)
			} else {
				fmt.Fprintf(&sb, "  - %s: %d 条\n", b.Key, b.Count)
			}
		}
	}
	if len(res.ColumnSummaries) > 0 {
		sb.WriteString("- 数值列汇总：\n")
		for _, f := range tblSchema.Fields {
			if cs, ok := res.ColumnSummaries[f.FieldKey]; ok && cs.Sum != nil {
				fmt.Fprintf(&sb, "  - %s (`%s`): sum=%.2f, avg=%.2f, min=%.2f, max=%.2f（非空 %d/%d）\n",
					f.Name, f.FieldKey, *cs.Sum, *cs.Avg, *cs.Min, *cs.Max, cs.NonEmptyCount, cs.Count)
			}
		}
	}
	return conversations.ToolResult{
		Content: strings.TrimSpace(sb.String()),
		Citations: []conversations.CitationRef{
			{URI: tableURI, Title: tblSchema.Table.Name, Kind: "table"},
		},
		Data: conversations.FormatJSON(res),
	}, nil
}

func (r *fdbaseToolRegistry) execTableProposeUpsert(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if r.deps.TablesStore == nil {
		return conversations.ToolResult{IsError: true, Content: "tables store not configured"}, nil
	}
	var args struct {
		TableID string                 `json:"table_id"`
		Summary string                 `json:"summary"`
		Rows    []tables.BatchRowInput `json:"rows"`
	}
	if err := json.Unmarshal(inv.Arguments, &args); err != nil {
		return conversations.ToolResult{IsError: true, Content: "invalid arguments: " + err.Error()}, nil
	}
	target := strings.TrimSpace(args.TableID)
	if target == "" || len(args.Rows) == 0 {
		return conversations.ToolResult{IsError: true, Content: "table_id and non-empty rows are required"}, nil
	}

	spaceSlug := r.resolveSpaceSlug(ctx, inv)
	tblSchema, err := r.deps.TablesStore.GetTableWithSchema(ctx, target)
	if err != nil {
		tblSchema, err = r.deps.TablesStore.GetTableBySlug(ctx, spaceSlug, target)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
	}
	if strings.TrimSpace(inv.SpaceID) != "" && tblSchema.Table.SpaceID != strings.TrimSpace(inv.SpaceID) {
		return conversations.ToolResult{IsError: true, Content: "table does not belong to the active space"}, nil
	}

	// Filter out sensitive columns from agent-proposed rows for defense in depth.
	sensitiveKeys := make(map[string]struct{})
	for _, f := range tblSchema.Fields {
		if f.Sensitive {
			sensitiveKeys[f.FieldKey] = struct{}{}
		}
	}
	cleanRows := make([]tables.BatchRowInput, 0, len(args.Rows))
	for _, row := range args.Rows {
		cleanData := make(map[string]any, len(row.Data))
		for k, v := range row.Data {
			if _, blocked := sensitiveKeys[k]; blocked {
				continue
			}
			cleanData[k] = v
		}
		if len(cleanData) == 0 {
			continue
		}
		cleanRows = append(cleanRows, tables.BatchRowInput{
			RecordID:            row.RecordID,
			ExpectedDataVersion: row.ExpectedDataVersion,
			Data:                cleanData,
			CellSources:         row.CellSources,
		})
	}
	if len(cleanRows) == 0 {
		return conversations.ToolResult{IsError: true, Content: "no writable non-sensitive fields in proposed rows"}, nil
	}

	actor := tables.Actor{
		Type:  tables.ActorAgent,
		ID:    "ai-hub",
		RunID: inv.RunID,
	}
	prop, err := r.deps.TablesStore.ProposeUpsertBatch(ctx, tblSchema.Table.ID, actor, cleanRows)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}

	summaryText := strings.TrimSpace(args.Summary)
	if summaryText == "" {
		summaryText = fmt.Sprintf("AI Hub 暂存 %d 条变更提案", len(cleanRows))
	}
	_ = r.deps.TablesStore.SaveStagedBatch(ctx, tables.StagedBatchRecord{
		ID:          prop.ProposalID,
		TableID:     tblSchema.Table.ID,
		SpaceID:     tblSchema.Table.SpaceID,
		SummaryText: summaryText,
		ExtractMode: "llm",
		Rows:        cleanRows,
		Proposal:    prop,
		CreatedAt:   time.Now().UTC(),
		ExpiresAt:   time.Now().UTC().Add(24 * time.Hour),
	})

	tableURI := fmt.Sprintf("fdb://%s/tables/table/%s", spaceSlug, tblSchema.Table.ID)
	msg := fmt.Sprintf("已为数据表 **%s** 创建暂存 Diff 提案（`proposal_id=%s`）：共 %d 行（新增 %d / 更新 %d，异常格 %d 个）。请前往数据表审阅并一键落库。",
		tblSchema.Table.Name, prop.ProposalID, prop.Summary.TotalRows, prop.Summary.InsertCount, prop.Summary.UpdateCount, prop.ExceptionCount)
	return conversations.ToolResult{
		Content: msg,
		Citations: []conversations.CitationRef{
			{URI: tableURI, Title: tblSchema.Table.Name, Kind: "table"},
		},
		Data: conversations.FormatJSON(prop),
	}, nil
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
		if embedder != nil {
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
			citeURI := normalizeVFSFileCitationURI(fCtx, d.Pool, h.SourceURI, h.AnchorMeta)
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

func (r *fdbaseToolRegistry) checkToolProjectReadAccess(ctx context.Context, projectsSvc *projects.Service, inv conversations.ToolInvocation, proj *projects.Project) error {
	if proj == nil {
		return projects.ErrNotFound
	}
	if strings.TrimSpace(inv.SpaceID) != "" && proj.SpaceID != strings.TrimSpace(inv.SpaceID) {
		return fmt.Errorf("project does not belong to current space")
	}
	if proj.Visibility == projects.VisibilityPrivate {
		uid := strings.TrimSpace(inv.UserID)
		if uid == "" {
			return fmt.Errorf("private project access denied: user context required")
		}
		role := strings.TrimSpace(inv.UserRole)
		if role == "" {
			role = "member"
		}
		allowed, err := projectsSvc.CanReadProject(ctx, uid, role, "read", proj.ID)
		if err != nil {
			return err
		}
		if !allowed {
			return fmt.Errorf("insufficient permission for private project")
		}
	}
	return nil
}

func (r *fdbaseToolRegistry) execProjectContextPack(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	projectsSvc, _, _, _, _ := r.deps.snapshotModules()
	if projectsSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "projects module not enabled"}, nil
	}
	var args struct {
		ProjectID string `json:"project_id"`
		Query     string `json:"query"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	pid := strings.TrimSpace(args.ProjectID)
	if pid == "" {
		pid = strings.TrimSpace(inv.ProjectID)
	}
	if pid == "" {
		return conversations.ToolResult{IsError: true, Content: "project_id is required"}, nil
	}

	proj, err := projectsSvc.GetProject(ctx, pid)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if err := r.checkToolProjectReadAccess(ctx, projectsSvc, inv, proj); err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}

	pack, err := projectsSvc.AssembleContextPack(ctx, projects.AssembleInput{
		ProjectID:       pid,
		Query:           args.Query,
		BudgetTokens:    4000,
		EvidenceFetcher: r.deps.buildProjectEvidenceFetcher(),
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	md := renderContextPackMarkdown(pack)
	spaceSlug := pack.Manifest.SpaceSlug
	if spaceSlug == "" {
		spaceSlug = r.resolveSpaceSlug(ctx, inv)
	}
	projURI := fmt.Sprintf("fdb://%s/projects/project/%s", spaceSlug, pid)
	citations := []conversations.CitationRef{{URI: projURI, Title: proj.Name, Kind: "project"}}
	for _, sec := range pack.Sections {
		for _, it := range sec.Items {
			if strings.HasPrefix(it.Citation, "fdb://") {
				citations = append(citations, conversations.CitationRef{
					URI:   it.Citation,
					Title: it.Title,
					Kind:  it.Kind,
				})
			}
		}
	}
	return conversations.ToolResult{
		Content:   md,
		Citations: citations,
		Data:      conversations.FormatJSON(pack),
	}, nil
}

func (r *fdbaseToolRegistry) execMeetingList(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	_, meetingsSvc, _, _, _ := r.deps.snapshotModules()
	if meetingsSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "meetings module not enabled"}, nil
	}
	var args struct {
		Limit int `json:"limit"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	limit := args.Limit
	if limit <= 0 || limit > 30 {
		limit = 10
	}

	items, err := meetingsSvc.ListMeetings(ctx, inv.SpaceID, limit, 0)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if len(items) == 0 {
		return conversations.ToolResult{Content: "当前空间暂无会议纪要。", Data: json.RawMessage(`{"meetings":[]}`)}, nil
	}

	spaceSlug := r.resolveSpaceSlug(ctx, inv)
	var sb strings.Builder
	citations := make([]conversations.CitationRef, 0, len(items))
	for _, m := range items {
		uri := fmt.Sprintf("fdb://%s/meetings/meeting/%s", spaceSlug, m.ID)
		overview := strings.TrimSpace(m.SummaryJSON.Overview)
		if overview == "" {
			overview = clipRunes(collapseWhitespace(m.EnhancedMD), 140)
		}
		fmt.Fprintf(&sb, "- **%s** (`%s`, 行动项: %d) %s\n", m.Title, uri, len(m.ActionItems), overview)
		citations = append(citations, conversations.CitationRef{
			URI:     uri,
			Title:   m.Title,
			Kind:    "meeting",
			Snippet: clipRunes(overview, 140),
		})
	}
	return conversations.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      conversations.FormatJSON(map[string]any{"meetings": items}),
	}, nil
}

func (r *fdbaseToolRegistry) execMeetingGet(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	_, meetingsSvc, _, _, _ := r.deps.snapshotModules()
	if meetingsSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "meetings module not enabled"}, nil
	}
	var args struct {
		MeetingID string `json:"meeting_id"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	mid := strings.TrimSpace(args.MeetingID)
	if mid == "" {
		return conversations.ToolResult{IsError: true, Content: "meeting_id is required"}, nil
	}
	m, err := meetingsSvc.GetMeeting(ctx, mid)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if inv.SpaceID != "" && m.SpaceID != inv.SpaceID {
		return conversations.ToolResult{IsError: true, Content: "meeting does not belong to current space"}, nil
	}

	spaceSlug := m.SpaceSlug
	if spaceSlug == "" {
		spaceSlug = r.resolveSpaceSlug(ctx, inv)
	}
	uri := fmt.Sprintf("fdb://%s/meetings/meeting/%s", spaceSlug, m.ID)

	var sb strings.Builder
	fmt.Fprintf(&sb, "# %s (`%s`)\n", m.Title, uri)
	if m.SummaryJSON.Overview != "" {
		fmt.Fprintf(&sb, "概览：%s\n\n", m.SummaryJSON.Overview)
	}
	if len(m.Chapters) > 0 {
		sb.WriteString("## 智能章节\n")
		for _, ch := range m.Chapters {
			fmt.Fprintf(&sb, "- [%s] %s：%s (`%s#t=%d`)\n", ch.Timestamp, ch.Title, ch.Summary, uri, ch.StartMS)
		}
		sb.WriteString("\n")
	}
	if len(m.ActionItems) > 0 {
		sb.WriteString("## 行动项\n")
		for _, ai := range m.ActionItems {
			fmt.Fprintf(&sb, "- [%s] %s (负责人: %s, 截止: %s)\n", ai.Status, ai.Title, ai.Owner, ai.DueDate)
		}
		sb.WriteString("\n")
	}
	if strings.TrimSpace(m.EnhancedMD) != "" {
		sb.WriteString("## 纪要详情\n")
		sb.WriteString(clipRunes(m.EnhancedMD, 2400))
		sb.WriteString("\n\n")
	}
	if len(m.Segments) > 0 {
		sb.WriteString("## 逐字稿节选\n")
		for i, seg := range m.Segments {
			if i >= 20 {
				break
			}
			fmt.Fprintf(&sb, "- [%s] %s: %s (`%s#t=%d`)\n", seg.Timestamp, seg.SpeakerName, seg.Text, uri, seg.StartMS)
		}
	}

	return conversations.ToolResult{
		Content: strings.TrimSpace(sb.String()),
		Citations: []conversations.CitationRef{
			{
				URI:     uri,
				Title:   m.Title,
				Kind:    "meeting",
				Snippet: clipRunes(m.SummaryJSON.Overview, 160),
			},
		},
		Data: conversations.FormatJSON(map[string]any{"meeting": m}),
	}, nil
}

func (r *fdbaseToolRegistry) execApprovalRequest(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if r.deps.ApprovalsSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "approvals service not configured"}, nil
	}
	var args struct {
		Kind    string         `json:"kind"`
		Title   string         `json:"title"`
		Summary string         `json:"summary"`
		Payload map[string]any `json:"payload"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	kind := strings.TrimSpace(args.Kind)
	if kind == "" {
		kind = "general"
	}
	title := strings.TrimSpace(args.Title)
	summary := strings.TrimSpace(args.Summary)
	if title == "" {
		title = "AI 发起的审批请求"
	}
	if summary == "" {
		return conversations.ToolResult{IsError: true, Content: "summary is required"}, nil
	}

	ctxSummary := conversations.FormatJSON(map[string]any{
		"title":   title,
		"summary": summary,
	})
	payloadRaw := conversations.FormatJSON(args.Payload)
	if len(payloadRaw) == 0 {
		payloadRaw = json.RawMessage(`{}`)
	}

	req, err := r.deps.ApprovalsSvc.Create(ctx, approvals.CreateInput{
		OrgID:          inv.OrgID,
		SpaceID:        inv.SpaceID,
		SpaceSlug:      r.resolveSpaceSlug(ctx, inv),
		ConversationID: inv.ConversationID,
		RunID:          inv.RunID,
		Kind:           kind,
		ContextSummary: ctxSummary,
		Payload:        payloadRaw,
		RequestedBy:    inv.UserID,
		ActorType:      "agent",
		ActorID:        inv.RunID,
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	spaceSlug := r.resolveSpaceSlug(ctx, inv)
	uri := fmt.Sprintf("fdb://%s/approvals/approval/%s", spaceSlug, req.ID)
	return conversations.ToolResult{
		Content: fmt.Sprintf("已创建人工审批请求 **%s**（状态: `%s`，`%s`）。", title, req.Status, uri),
		Citations: []conversations.CitationRef{
			{URI: uri, Title: title, Kind: "approval"},
		},
		Data: conversations.FormatJSON(req),
	}, nil
}

func (r *fdbaseToolRegistry) execWorkflowTrigger(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	_, _, workflowsSvc, _, _ := r.deps.snapshotModules()
	if workflowsSvc == nil {
		return conversations.ToolResult{IsError: true, Content: "workflows module not enabled"}, nil
	}
	var args struct {
		WorkflowID string         `json:"workflow_id"`
		Payload    map[string]any `json:"payload"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	wfID := strings.TrimSpace(args.WorkflowID)
	if wfID == "" {
		return conversations.ToolResult{IsError: true, Content: "workflow_id is required"}, nil
	}
	evRaw := conversations.FormatJSON(args.Payload)
	if len(evRaw) == 0 {
		evRaw = json.RawMessage(`{}`)
	}
	res, err := workflowsSvc.TriggerRun(ctx, wfID, workflows.TriggerRunInput{
		TriggerEvent: evRaw,
		DedupeKey:    fmt.Sprintf("ai:%s:%s", inv.RunID, inv.ToolCallID),
	})
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	spaceSlug := r.resolveSpaceSlug(ctx, inv)
	uri := fmt.Sprintf("fdb://%s/workflows/workflow/%s", spaceSlug, wfID)
	return conversations.ToolResult{
		Content: fmt.Sprintf("已触发工作流 `%s`（run_id=`%s`，status=`%s`）。", uri, res.ID, res.Status),
		Citations: []conversations.CitationRef{
			{URI: uri, Title: wfID, Kind: "workflow"},
		},
		Data: conversations.FormatJSON(res),
	}, nil
}

func (r *fdbaseToolRegistry) execResourceResolve(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	var args struct {
		URI string `json:"uri"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	rawURI := strings.TrimSpace(args.URI)
	if !strings.HasPrefix(rawURI, "fdb://") {
		return conversations.ToolResult{IsError: true, Content: "uri must start with fdb://"}, nil
	}

	var spaceSlug, provider, kind, target string
	if parsed, err := extsdk.ParseURI(rawURI); err == nil {
		spaceSlug = parsed.Space
		provider = parsed.Provider
		kind = parsed.Kind
		target = parsed.ResourceID
	} else {
		trimmed := strings.TrimPrefix(rawURI, "fdb://")
		if idx := strings.IndexAny(trimmed, "?#"); idx >= 0 {
			trimmed = trimmed[:idx]
		}
		parts := strings.Split(strings.Trim(trimmed, "/"), "/")
		if len(parts) < 3 {
			return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("invalid fdb:// URI %q", rawURI)}, nil
		}
		spaceSlug = parts[0]
		if len(parts) >= 4 {
			provider = parts[1]
			kind = parts[2]
			target = strings.Join(parts[3:], "/")
		} else {
			kind = parts[1]
			target = strings.Join(parts[2:], "/")
		}
	}

	meta := map[string]any{
		"uri":        rawURI,
		"space_slug": spaceSlug,
		"provider":   provider,
		"kind":       kind,
		"target":     target,
	}

	var summary string
	projectsSvc, meetingsSvc, workflowsSvc, _, _ := r.deps.snapshotModules()
	switch kind {
	case "file":
		if r.deps.KBVFS != nil {
			if raw, sf, err := r.deps.KBVFS.ReadFile(ctx, spaceSlug, target); err == nil {
				summary = fmt.Sprintf("文件 `%s` (%d bytes): %s", target, len(raw), clipRunes(collapseWhitespace(string(raw)), 240))
				if sf != nil {
					meta["file"] = sf
				}
			}
		}
	case "table":
		if r.deps.TablesStore != nil {
			tbl, err := r.deps.TablesStore.GetTableWithSchema(ctx, target)
			if err != nil {
				tbl, err = r.deps.TablesStore.GetTableBySlug(ctx, spaceSlug, target)
			}
			if err == nil {
				summary = fmt.Sprintf("数据表 **%s** (`%s`, 字段数=%d)", tbl.Table.Name, tbl.Table.Slug, len(tbl.Fields))
				meta["table"] = tbl.Table
			}
		}
	case "record":
		if r.deps.TablesStore != nil {
			if tblRef, recID, ok := strings.Cut(target, "/"); ok && tblRef != "" && recID != "" {
				tbl, err := r.deps.TablesStore.GetTableWithSchema(ctx, tblRef)
				if err != nil {
					tbl, err = r.deps.TablesStore.GetTableBySlug(ctx, spaceSlug, tblRef)
				}
				if err == nil {
					if rec, rErr := r.deps.TablesStore.GetRecord(ctx, tbl.Table.ID, recID, false); rErr == nil {
						summary = fmt.Sprintf("记录 **%s #%d**: %s", tbl.Table.Name, rec.AutoNumber, formatRecordSummary(rec.Data, rec.Computed, tbl.Fields))
						meta["table"] = tbl.Table
						meta["record"] = rec
					}
				}
			}
		}
	case "project":
		if projectsSvc != nil {
			if proj, err := projectsSvc.GetProject(ctx, target); err == nil && proj != nil {
				if permErr := r.checkToolProjectReadAccess(ctx, projectsSvc, inv, proj); permErr != nil {
					return conversations.ToolResult{IsError: true, Content: permErr.Error()}, nil
				}
				summary = fmt.Sprintf("项目 **%s** (状态=%s)", proj.Name, proj.Status)
				meta["project"] = proj
			}
		}
	case "memory":
		if projectsSvc != nil {
			if mem, err := projectsSvc.GetMemoryByID(ctx, target); err == nil && mem != nil {
				if proj, pErr := projectsSvc.GetProject(ctx, mem.ProjectID); pErr == nil && proj != nil {
					if permErr := r.checkToolProjectReadAccess(ctx, projectsSvc, inv, proj); permErr != nil {
						return conversations.ToolResult{IsError: true, Content: permErr.Error()}, nil
					}
					summary = fmt.Sprintf("项目记忆 **%s** (kind=%s, status=%s, v%d)", mem.Title, mem.Kind, mem.Status, mem.Version)
					meta["memory"] = mem
					meta["project_id"] = proj.ID
				}
			}
		}
	case "meeting":
		if meetingsSvc != nil {
			if m, err := meetingsSvc.GetMeeting(ctx, target); err == nil && m != nil {
				summary = fmt.Sprintf("会议 **%s** (行动项=%d)", m.Title, len(m.ActionItems))
				meta["meeting"] = m
			}
		}
	case "workflow":
		if workflowsSvc != nil {
			if wf, err := workflowsSvc.GetWorkflow(ctx, target); err == nil {
				summary = fmt.Sprintf("工作流 **%s** (enabled=%v)", wf.Name, wf.Enabled)
				meta["workflow"] = wf
			}
		}
	case "approval", "request":
		if r.deps.ApprovalsSvc != nil {
			if ap, err := r.deps.ApprovalsSvc.Get(ctx, target); err == nil {
				summary = fmt.Sprintf("审批单 `%s` (kind=%s, status=%s)", ap.ID, ap.Kind, ap.Status)
				meta["approval"] = ap
			}
		}
	case "conversation":
		if r.deps.ConvStore != nil {
			if conv, err := r.deps.ConvStore.GetConversation(ctx, target); err == nil {
				summary = fmt.Sprintf("会话 **%s** (mode=%s)", conv.Title, conv.Mode)
				meta["conversation"] = conv
			}
		}
	}

	if r.deps.ExtRegistry != nil {
		if panels, err := r.deps.ExtRegistry.PanelsForURI(rawURI); err == nil && len(panels) > 0 {
			meta["panels"] = panels
		}
		if actions, err := r.deps.ExtRegistry.ActionsForURI(rawURI); err == nil && len(actions) > 0 {
			meta["actions"] = actions
		}
	}

	if summary == "" {
		summary = fmt.Sprintf("资源 `%s`（space=`%s`, kind=`%s`, target=`%s`）", rawURI, spaceSlug, kind, target)
	}
	return conversations.ToolResult{
		Content: summary,
		Citations: []conversations.CitationRef{
			{URI: rawURI, Title: target, Kind: kind, Snippet: summary},
		},
		Data: conversations.FormatJSON(meta),
	}, nil
}

func formatRecordSummary(data, computed map[string]any, fields []tables.Field) string {
	if len(data) == 0 && len(computed) == 0 {
		return "{}"
	}

	// Build field metadata maps so raw internal fld_xxxxxxxxxx keys render as human-readable field names.
	fieldByKey := make(map[string]tables.Field, len(fields))
	orderedFields := make([]tables.Field, len(fields))
	copy(orderedFields, fields)
	sort.SliceStable(orderedFields, func(i, j int) bool {
		return orderedFields[i].Position < orderedFields[j].Position
	})
	for _, f := range orderedFields {
		fieldByKey[f.FieldKey] = f
	}

	lookupVal := func(key string) (any, bool) {
		if v, ok := data[key]; ok && v != nil {
			if s := strings.TrimSpace(fmt.Sprint(v)); s != "" {
				return v, true
			}
		}
		if v, ok := computed[key]; ok && v != nil {
			if s := strings.TrimSpace(fmt.Sprint(v)); s != "" {
				return v, true
			}
		}
		return nil, false
	}

	parts := make([]string, 0, 6)
	seen := make(map[string]struct{}, len(orderedFields))

	// First emit schema-defined fields in column order using human-readable Field.Name.
	for _, f := range orderedFields {
		if f.Sensitive {
			seen[f.FieldKey] = struct{}{}
			continue
		}
		seen[f.FieldKey] = struct{}{}
		v, ok := lookupVal(f.FieldKey)
		if !ok {
			continue
		}
		label := strings.TrimSpace(f.Name)
		if label == "" {
			label = f.FieldKey
		}
		parts = append(parts, fmt.Sprintf("%s=%s", label, clipRunes(fmt.Sprint(v), 60)))
		if len(parts) >= 6 {
			break
		}
	}

	// Append any remaining non-schema keys (excluding sensitive fields) deterministically.
	if len(parts) < 6 {
		var extraKeys []string
		for k := range data {
			if _, ok := seen[k]; !ok {
				extraKeys = append(extraKeys, k)
			}
		}
		for k := range computed {
			if _, ok := seen[k]; !ok {
				if _, inData := data[k]; !inData {
					extraKeys = append(extraKeys, k)
				}
			}
		}
		sort.Strings(extraKeys)
		for _, k := range extraKeys {
			if f, ok := fieldByKey[k]; ok && f.Sensitive {
				continue
			}
			v, ok := lookupVal(k)
			if !ok {
				continue
			}
			label := k
			if f, ok := fieldByKey[k]; ok && strings.TrimSpace(f.Name) != "" {
				label = strings.TrimSpace(f.Name)
			}
			parts = append(parts, fmt.Sprintf("%s=%s", label, clipRunes(fmt.Sprint(v), 60)))
			if len(parts) >= 6 {
				break
			}
		}
	}

	if len(parts) == 0 {
		return "{}"
	}
	return strings.Join(parts, ", ")
}

func normalizeVFSFileCitationURI(ctx context.Context, pool *pgxpool.Pool, rawURI string, anchorMeta map[string]any) string {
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
	if relPath == "" && pool != nil {
		qCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		var dbPath string
		if err := pool.QueryRow(qCtx, `SELECT rel_path FROM space_files WHERE id = $1::uuid LIMIT 1`, strings.TrimSpace(parsed.ResourceID)).Scan(&dbPath); err == nil {
			relPath = strings.TrimPrefix(strings.TrimSpace(dbPath), "/")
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
