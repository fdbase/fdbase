package aiwiring

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
)

// BuildAgentRoomMessagePublisher adapts neutral AgentRoomMessage appends into live
// conversations.EventMessageCreated broadcasts on conversations.Hub with zero agentrooms import.
func BuildAgentRoomMessagePublisher(hub *conversations.Hub) contracts.AgentRoomMessagePublisher {
	if hub == nil {
		return nil
	}
	return func(_ context.Context, rm contracts.AgentRoomMessage) {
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

type agentRoomRunnerBridge struct {
	deps *Deps
}

// BuildAgentRoomRunnerBridge constructs a business-neutral contracts.AgentRoomRunnerBridge
// backed by conversations.RunnerRegistry, core/gateway.Client, and workspace-grounded KB fallback,
// with zero compile-time dependency on internal/modules/agentrooms.
func BuildAgentRoomRunnerBridge(deps *Deps) contracts.AgentRoomRunnerBridge {
	return &agentRoomRunnerBridge{deps: deps}
}

func (b *agentRoomRunnerBridge) RunWithRunner(ctx context.Context, req contracts.AgentRoomTurnRequest, prompt string) (contracts.AgentRoomTurnResponse, error) {
	deps := b.deps
	if deps == nil || deps.RunnerRegistry == nil {
		return contracts.AgentRoomTurnResponse{}, contracts.ErrAgentRoomRunnerNotApplicable
	}
	targetNode := strings.TrimSpace(req.Agent.TargetNodeSlug)
	if targetNode == "" {
		targetNode = extractTargetNodeSlugFromJSON(req.Agent.NodeSelector)
	}
	engine := strings.ToLower(strings.TrimSpace(req.Agent.Engine))
	if targetNode == "" && !strings.HasPrefix(engine, "acp:") && !strings.HasPrefix(engine, "cli:") {
		return contracts.AgentRoomTurnResponse{}, contracts.ErrAgentRoomRunnerNotApplicable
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
			return contracts.AgentRoomTurnResponse{}, contracts.ErrAgentRoomRunnerNotApplicable
		}
		return contracts.AgentRoomTurnResponse{}, err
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
	return contracts.AgentRoomTurnResponse{
		ContentMD:      content,
		Mentions:       mentions,
		AssignedAgents: assigned,
	}, nil
}

func (b *agentRoomRunnerBridge) CompleteWithGateway(ctx context.Context, req contracts.AgentRoomTurnRequest, _ string, _ string) (contracts.AgentRoomTurnResponse, error) {
	deps := b.deps
	client := deps.gatewayClient()
	if client == nil {
		return contracts.AgentRoomTurnResponse{}, contracts.ErrAgentRoomRunnerNotApplicable
	}
	orgID := strings.TrimSpace(req.OrgID)
	if orgID == "" {
		orgID = strings.TrimSpace(req.Agent.OrgID)
	}
	var convVisibility, convSpaceSlug string
	if deps != nil && deps.ConvStore != nil && strings.TrimSpace(req.ConversationID) != "" {
		if conv, err := deps.ConvStore.GetConversation(ctx, req.ConversationID); err == nil {
			if orgID == "" {
				orgID = strings.TrimSpace(conv.OrgID)
			}
			convVisibility = strings.TrimSpace(conv.Visibility)
			convSpaceSlug = strings.TrimSpace(conv.SpaceSlug)
		}
	}
	if orgID == "" {
		return contracts.AgentRoomTurnResponse{}, contracts.ErrAgentRoomRunnerNotApplicable
	}

	modelAlias := strings.TrimSpace(req.Agent.ModelAlias)
	if modelAlias == "" {
		modelAlias = "default"
	}
	agentPolicy := buildAgentPolicyFromRoomProfile(req.Agent)
	messages := buildAgentRoomMessagesWithSkills(ctx, deps, req, agentPolicy)

	toolReg := BuildToolRegistry(deps)
	toolReq := conversations.RunRequest{
		OrgID:          orgID,
		SpaceID:        req.SpaceID,
		Conversation:   conversations.Conversation{ID: req.ConversationID, OrgID: orgID, SpaceID: req.SpaceID, SpaceSlug: convSpaceSlug, Visibility: convVisibility},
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
				return contracts.AgentRoomTurnResponse{}, contracts.ErrAgentRoomRunnerNotApplicable
			}
			if ctx.Err() != nil {
				return contracts.AgentRoomTurnResponse{}, ctx.Err()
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
					OrgID:                  orgID,
					SpaceID:                req.SpaceID,
					SpaceSlug:              convSpaceSlug,
					ConversationID:         req.ConversationID,
					ConversationVisibility: convVisibility,
					ToolCallID:             callID,
					ToolName:               tc.Function.Name,
					Arguments:              json.RawMessage(tc.Function.Arguments),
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
	return contracts.AgentRoomTurnResponse{
		ContentMD:        content,
		PromptTokens:     totalPromptTokens,
		CompletionTokens: totalCompletionTokens,
		CostCents:        totalCostCents,
		Mentions:         mentions,
		AssignedAgents:   assigned,
	}, nil
}

func (b *agentRoomRunnerBridge) BuildGroundedFallback(ctx context.Context, req contracts.AgentRoomTurnRequest) (contracts.AgentRoomTurnResponse, error) {
	return buildGroundedLocalRoomReply(ctx, b.deps, req, ""), nil
}

func extractTargetNodeSlugFromJSON(nodeSelector json.RawMessage) string {
	if len(nodeSelector) == 0 {
		return ""
	}
	var m map[string]any
	if json.Unmarshal(nodeSelector, &m) != nil || m == nil {
		return ""
	}
	for _, key := range []string{"node_slug", "compute_node_slug", "slug"} {
		if v, ok := m[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func buildAgentPolicyFromRoomProfile(prof contracts.AgentProfileBridgeSnapshot) *conversations.AgentPolicy {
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
	if policy == nil || (len(policy.AllowedTools) == 0 && len(policy.DeniedTools) == 0) {
		out := make([]conversations.ToolDef, 0, len(defs))
		for _, d := range defs {
			if strings.EqualFold(strings.TrimSpace(d.Name), "workflow_trigger") {
				continue
			}
			out = append(out, d)
		}
		return out
	}

	var allow map[string]struct{}
	if len(policy.AllowedTools) > 0 {
		allow = make(map[string]struct{}, len(policy.AllowedTools))
		for _, t := range policy.AllowedTools {
			if k := normalizeLowerTrim(t); k != "" {
				allow[k] = struct{}{}
			}
		}
	}
	var deny map[string]struct{}
	if len(policy.DeniedTools) > 0 {
		deny = make(map[string]struct{}, len(policy.DeniedTools))
		for _, t := range policy.DeniedTools {
			if k := normalizeLowerTrim(t); k != "" {
				deny[k] = struct{}{}
			}
		}
	}

	outCap := len(defs)
	if len(allow) > 0 && len(allow) < outCap {
		outCap = len(allow)
	}
	out := make([]conversations.ToolDef, 0, outCap)
	for _, d := range defs {
		k := normalizeLowerTrim(d.Name)
		if k == "workflow_trigger" {
			if _, ok := allow[k]; !ok {
				continue
			}
		}
		if len(deny) > 0 {
			if _, banned := deny[k]; banned {
				continue
			}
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
	deps *Deps,
	req contracts.AgentRoomTurnRequest,
	policy *conversations.AgentPolicy,
) []gateway.ChatMessage {
	msgs := buildAgentRoomMessages(req)
	if len(msgs) == 0 || deps == nil || deps.Container == nil {
		return msgs
	}
	skillCatalog, ok := extruntime.LookupOne(deps.Container, extruntime.CapSkillCatalogReader)
	if !ok || skillCatalog == nil {
		return msgs
	}
	orgID := strings.TrimSpace(req.OrgID)
	if orgID == "" {
		orgID = strings.TrimSpace(req.Agent.OrgID)
	}
	if orgID == "" {
		return msgs
	}
	skills, err := skillCatalog.ListEnabledSkills(ctx, orgID, req.SpaceID, 100)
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

func buildAgentRoomMessages(req contracts.AgentRoomTurnRequest) []gateway.ChatMessage {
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

func buildGroundedLocalRoomReply(ctx context.Context, deps *Deps, req contracts.AgentRoomTurnRequest, note string) contracts.AgentRoomTurnResponse {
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
		return contracts.AgentRoomTurnResponse{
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
	return contracts.AgentRoomTurnResponse{
		ContentMD:        strings.TrimSpace(sb.String()),
		PromptTokens:     40,
		CompletionTokens: 30,
		CostCents:        0,
	}
}

func isMentionFirstByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
}

func isMentionRestByte(b byte) bool {
	return isMentionFirstByte(b) || b == '_' || b == '-'
}

func extractMentionSlugs(text string) []string {
	idx := strings.IndexByte(text, '@')
	if idx < 0 {
		return nil
	}

	var out []string
	var seen map[string]struct{}
	var lowerBuf [64]byte

	n := len(text)
	for i := idx; i < n; {
		i++ // skip '@'
		if i < n && isMentionFirstByte(text[i]) {
			start := i
			hasUpper := text[i] >= 'A' && text[i] <= 'Z'
			end := start + 1
			limit := start + 64
			if limit > n {
				limit = n
			}
			for end < limit && isMentionRestByte(text[end]) {
				if text[end] >= 'A' && text[end] <= 'Z' {
					hasUpper = true
				}
				end++
			}
			var slug string
			if !hasUpper {
				slug = text[start:end]
			} else {
				slugLen := end - start
				for j := 0; j < slugLen; j++ {
					c := text[start+j]
					if c >= 'A' && c <= 'Z' {
						c += 'a' - 'A'
					}
					lowerBuf[j] = c
				}
				slug = string(lowerBuf[:slugLen])
			}

			dup := false
			if seen != nil {
				_, dup = seen[slug]
			} else if slices.Contains(out, slug) {
				dup = true
			}
			if !dup {
				if seen == nil && len(out) >= 8 {
					seen = make(map[string]struct{}, 16)
					for _, prev := range out {
						seen[prev] = struct{}{}
					}
				}
				if seen != nil {
					seen[slug] = struct{}{}
				}
				out = append(out, slug)
			}
			i = end
		}
		if i >= n {
			break
		}
		next := strings.IndexByte(text[i:], '@')
		if next < 0 {
			break
		}
		i += next
	}
	return out
}
