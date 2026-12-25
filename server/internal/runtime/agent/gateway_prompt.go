package agent

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
)

func (r *GatewayRunner) buildInitialMessages(req RunRequest, pctx PromptContext) []gateway.ChatMessage {
	msgs, _, _ := r.buildInitialMessagesWithBudget(req, pctx, nil)
	return msgs
}

func (r *GatewayRunner) buildInitialMessagesWithBudget(
	req RunRequest,
	pctx PromptContext,
	toolDefs []ToolDef,
) ([]gateway.ChatMessage, ContextManifest, string) {
	budgetTokens := ResolveContextBudgetTokens(req.Conversation.Policy, req.AgentPolicy)
	approvalMode := resolveApprovalMode(req.AgentPolicy)

	var sys strings.Builder
	persona := strings.TrimSpace(pctx.PersonaMD)
	if persona == "" && req.AgentPolicy != nil {
		persona = strings.TrimSpace(req.AgentPolicy.PersonaMD)
	}
	if req.AgentPolicy != nil && strings.TrimSpace(req.AgentPolicy.ProfileName) != "" {
		fmt.Fprintf(&sys, "你是 FDBase AI 员工 **%s**", strings.TrimSpace(req.AgentPolicy.ProfileName))
		if slug := strings.TrimSpace(req.AgentPolicy.ProfileSlug); slug != "" {
			fmt.Fprintf(&sys, "（`@%s`）", slug)
		}
		sys.WriteString("。请基于工作区真实数据与工具调用结果给出清晰、准确、结构化的 Markdown 回答。\n")
	} else {
		sys.WriteString("你是 FDBase 智能工作台内置 AI 助手。请基于工作区真实数据与工具调用结果给出清晰、准确、结构化的 Markdown 回答。\n")
	}
	if persona != "" {
		sys.WriteString("\n## 角色人设与行为准则（Persona）\n")
		sys.WriteString(truncateRunes(persona, 4000))
		sys.WriteString("\n")
	}

	sys.WriteString("\n## 通用规则\n")
	sys.WriteString("1. 需要查文档、表格记录、项目上下文、会议纪要或资源详情时，优先调用可用工具获取事实，不要编造数据。\n")
	sys.WriteString("2. 引用工作区文件、数据表、记录、项目或会议时，尽量保留其 `fdb://` 规范链接方便用户一键跳转。\n")
	sys.WriteString("3. 默认使用用户提问的语言回复，内容简洁直接。\n")

	switch req.Mode {
	case RunModePlan:
		sys.WriteString("4. 当前运行模式为 `plan`（只读规划）：请先给出清晰的执行计划与检查点，严禁执行写入或触发外部副作用操作。\n")
	case RunModeDeepPlan:
		sys.WriteString("4. 当前运行模式为 `deep_plan`（深度只读方案）：请充分检索上下文后给出包含风险、依赖与验收标准的深度方案，严禁执行写入操作。\n")
	}

	if strings.TrimSpace(pctx.WorkspaceSummary) != "" {
		sys.WriteString("\n## 工作区概览\n")
		sys.WriteString(strings.TrimSpace(pctx.WorkspaceSummary))
		sys.WriteString("\n")
	}

	// Progressive Skills Disclosure:
	// 1. Lightweight catalog of all enabled skills (name + one-line description)
	// 2. Full SKILL.md body ONLY for activated skills (slash command, trigger match, or profile binding)
	//    (For legacy callers that populate PromptMD without setting Activated, keep backward compatibility.)
	var activatedSlugs []string
	if len(pctx.Skills) > 0 {
		hasExplicitActivation := false
		for _, sk := range pctx.Skills {
			if sk.Activated {
				hasExplicitActivation = true
				break
			}
		}

		sys.WriteString("\n## 可用工作区技能目录（Skills Catalog — 输入 `/slug` 可显式激活）\n")
		for _, sk := range pctx.Skills {
			desc := strings.TrimSpace(sk.Description)
			if desc != "" {
				fmt.Fprintf(&sys, "- `/%s` (**%s**): %s\n", sk.Slug, defaultIfEmpty(sk.Name, sk.Slug), truncateRunes(desc, 140))
			} else {
				fmt.Fprintf(&sys, "- `/%s` (**%s**)\n", sk.Slug, defaultIfEmpty(sk.Name, sk.Slug))
			}
		}

		var expanded strings.Builder
		for _, sk := range pctx.Skills {
			isActive := sk.Activated || (!hasExplicitActivation && strings.TrimSpace(sk.PromptMD) != "")
			if !isActive || strings.TrimSpace(sk.PromptMD) == "" {
				continue
			}
			activatedSlugs = append(activatedSlugs, sk.Slug)
			fmt.Fprintf(&expanded, "### Skill: %s (`/%s`)\n%s\n\n", defaultIfEmpty(sk.Name, sk.Slug), sk.Slug, truncateRunes(strings.TrimSpace(sk.PromptMD), 2800))
		}
		if expanded.Len() > 0 {
			sys.WriteString("\n## 已激活技能详细指令（Active Skills）\n")
			sys.WriteString(expanded.String())
		}
	}

	// Authoritative Memory Injection (Space MEMORY.md + Conversation memory_md) — re-injected on every turn
	// including after compaction so core constraints never drift.
	memoryInjected := false
	if sm := strings.TrimSpace(pctx.SpaceMemoryMD); sm != "" {
		memoryInjected = true
		sys.WriteString("\n## 空间持久记忆（Space MEMORY.md）\n")
		sys.WriteString(truncateRunes(sm, 3000))
		sys.WriteString("\n")
	}
	convMem := strings.TrimSpace(pctx.ConvMemoryMD)
	if convMem == "" {
		convMem = strings.TrimSpace(req.Conversation.MemoryMD)
	}
	if convMem != "" {
		memoryInjected = true
		sys.WriteString("\n## 会话持久记忆（Conversation Memory）\n")
		sys.WriteString(truncateRunes(convMem, 2500))
		sys.WriteString("\n")
	}

	projectPackInjected := false
	if strings.TrimSpace(pctx.ProjectContextMD) != "" {
		projectPackInjected = true
		sys.WriteString("\n## 关联项目上下文（Project Context Pack）\n")
		sys.WriteString(truncateRunes(strings.TrimSpace(pctx.ProjectContextMD), 6000))
		sys.WriteString("\n")
	}

	// Exclude the triggering user message before running history budget & compaction.
	priorHistory := make([]Message, 0, len(pctx.History))
	for _, m := range pctx.History {
		if req.UserMessage.ID > 0 && m.ID == req.UserMessage.ID {
			continue
		}
		if m.Seq > 0 && req.UserMessage.Seq > 0 && m.Seq >= req.UserMessage.Seq {
			continue
		}
		priorHistory = append(priorHistory, m)
	}

	existingSummary := strings.TrimSpace(pctx.SummaryText)
	if existingSummary == "" {
		existingSummary = strings.TrimSpace(req.Conversation.SummaryText)
	}

	baseTokens := EstimateTokens(sys.String()) + EstimateTokens(req.UserMessage.ContentMD) + 1024
	historyBudget := budgetTokens - baseTokens
	if historyBudget < 1024 {
		historyBudget = 1024
	}

	var outcome CompactionOutcome
	if ShouldAutoCompact(req.Conversation.Policy, req.AgentPolicy) {
		outcome = CompactHistoryMessages(priorHistory, existingSummary, historyBudget, DefaultKeepRecentMessages, false)
	} else {
		trimmed := priorHistory
		if len(trimmed) > r.cfg.MaxHistoryMessages {
			trimmed = trimmed[len(trimmed)-r.cfg.MaxHistoryMessages:]
		}
		toks := EstimateTokens(existingSummary)
		for _, m := range trimmed {
			toks += EstimateTokens(m.ContentMD) + 6
		}
		outcome = CompactionOutcome{
			Compacted:             false,
			KeptMessages:          trimmed,
			SummaryText:           existingSummary,
			EstimatedTokensBefore: toks,
			EstimatedTokensAfter:  toks,
		}
	}

	summaryInjected := false
	if outcome.SummaryText != "" && (outcome.Compacted || len(priorHistory) > len(outcome.KeptMessages) || len(priorHistory) >= DefaultKeepRecentMessages) {
		summaryInjected = true
		sys.WriteString("\n## 历史对话摘要（Compacted Context）\n")
		sys.WriteString(outcome.SummaryText)
		sys.WriteString("\n")
	}

	systemStr := sys.String()
	msgs := []gateway.ChatMessage{
		{Role: "system", Content: systemStr},
	}

	kept := outcome.KeptMessages
	if len(kept) > r.cfg.MaxHistoryMessages {
		kept = kept[len(kept)-r.cfg.MaxHistoryMessages:]
	}
	for _, m := range kept {
		content := strings.TrimSpace(m.ContentMD)
		if content == "" {
			continue
		}
		switch m.SenderType {
		case SenderUser, SenderContact:
			msgs = append(msgs, gateway.ChatMessage{Role: "user", Content: content})
		case SenderAgent:
			msgs = append(msgs, gateway.ChatMessage{Role: "assistant", Content: content})
		}
	}

	msgs = append(msgs, gateway.ChatMessage{
		Role:    "user",
		Content: req.UserMessage.ContentMD,
	})

	estTokens := EstimateTokens(systemStr) + EstimateTokens(req.UserMessage.ContentMD)
	for _, m := range kept {
		estTokens += EstimateTokens(m.ContentMD) + 6
	}

	mcpUsed := collectMCPServersFromTools(toolDefs, pctx.MCPServersUsed)
	manifest := ContextManifest{
		Engine:              defaultIfEmpty(strings.TrimSpace(req.Run.Engine), "gateway"),
		ModelAlias:          defaultIfEmpty(strings.TrimSpace(req.ModelAlias), "default"),
		ApprovalMode:        approvalMode,
		SkillsCatalogCount:  len(pctx.Skills),
		SkillsActivated:     activatedSlugs,
		MCPServersUsed:      mcpUsed,
		ToolsCount:          len(toolDefs),
		MemoryInjected:      memoryInjected,
		SummaryInjected:     summaryInjected,
		ProjectPackInjected: projectPackInjected,
		Compacted:           outcome.Compacted,
		CompactedMessages:   outcome.CompactedMessages,
		EstimatedTokens:     estTokens,
		BudgetTokens:        budgetTokens,
	}
	if req.AgentPolicy != nil {
		manifest.AgentProfileID = req.AgentPolicy.ProfileID
		manifest.AgentProfileSlug = req.AgentPolicy.ProfileSlug
		manifest.AgentProfileName = req.AgentPolicy.ProfileName
	} else if req.AgentProfileID != "" {
		manifest.AgentProfileID = req.AgentProfileID
	}

	compactedSummary := ""
	if outcome.Compacted {
		compactedSummary = outcome.SummaryText
	}
	return msgs, manifest, compactedSummary
}

func resolveApprovalMode(policy *AgentPolicy) string {
	if policy == nil {
		return ApprovalModeAuto
	}
	switch strings.ToLower(strings.TrimSpace(policy.ApprovalPolicy)) {
	case ApprovalModeConfirmWrite:
		return ApprovalModeConfirmWrite
	case ApprovalModeConfirmAll:
		return ApprovalModeConfirmAll
	default:
		return ApprovalModeAuto
	}
}

func isSideEffectTool(toolName string) bool {
	lower := strings.ToLower(strings.TrimSpace(toolName))
	if lower == "workflow_trigger" {
		return true
	}
	if strings.HasPrefix(lower, "mcp__") {
		// Treat read/list/search/get/query MCP tools as read-only; others as side-effecting.
		parts := strings.SplitN(lower, "__", 3)
		raw := lower
		if len(parts) == 3 {
			raw = parts[2]
		}
		for _, ro := range []string{"get", "list", "read", "search", "query", "find", "lookup", "describe", "inspect", "fetch"} {
			if strings.HasPrefix(raw, ro) || strings.Contains(raw, "_"+ro) {
				return false
			}
		}
		return true
	}
	return false
}

// isParallelReadOnlyTool reports whether toolName is safe to execute concurrently with
// other read-only tools within the same LLM turn (no side effects, no state mutation).
func isParallelReadOnlyTool(toolName string) bool {
	lower := strings.ToLower(strings.TrimSpace(toolName))
	if lower == "" || lower == "approval_request" || isSideEffectTool(lower) {
		return false
	}
	mutatingTokens := []string{
		"create", "update", "delete", "remove", "upsert", "write", "edit",
		"patch", "put", "post", "send", "publish", "commit", "propose",
		"move", "rename", "exec", "run", "trigger", "abort", "cancel",
		"approve", "reject", "revoke", "upload", "import", "apply",
		"stage", "undo", "rollback", "mkdir", "sync", "drop",
	}
	for _, seg := range strings.FieldsFunc(lower, func(r rune) bool {
		return r == '_' || r == '-' || r == '.' || r == ':' || r == '/'
	}) {
		for _, tok := range mutatingTokens {
			if seg == tok {
				return false
			}
		}
	}
	return true
}

func requiresHITLApproval(approvalMode, toolName string) bool {
	switch approvalMode {
	case ApprovalModeConfirmAll:
		// Never recursively gate approval_request itself.
		return toolName != "approval_request"
	case ApprovalModeConfirmWrite:
		return isSideEffectTool(toolName)
	default:
		return false
	}
}

func filterToolsForRun(defs []ToolDef, mode string, policy *AgentPolicy) []ToolDef {
	if len(defs) == 0 {
		return nil
	}
	isReadOnlyMode := mode == RunModePlan || mode == RunModeDeepPlan

	var allowSet map[string]struct{}
	var mcpAllowSet map[string]struct{}
	var denySet map[string]struct{}
	if policy != nil {
		if len(policy.AllowedTools) > 0 {
			allowSet = make(map[string]struct{}, len(policy.AllowedTools))
			for _, t := range policy.AllowedTools {
				if norm := strings.ToLower(strings.TrimSpace(t)); norm != "" {
					allowSet[norm] = struct{}{}
				}
			}
		}
		if len(policy.MCPServerSlugs) > 0 {
			mcpAllowSet = make(map[string]struct{}, len(policy.MCPServerSlugs))
			for _, s := range policy.MCPServerSlugs {
				if norm := strings.ToLower(strings.TrimSpace(s)); norm != "" {
					mcpAllowSet[norm] = struct{}{}
				}
			}
		}
		if len(policy.DeniedTools) > 0 {
			denySet = make(map[string]struct{}, len(policy.DeniedTools))
			for _, t := range policy.DeniedTools {
				if norm := strings.ToLower(strings.TrimSpace(t)); norm != "" {
					denySet[norm] = struct{}{}
				}
			}
		}
	}

	out := make([]ToolDef, 0, len(defs))
	for _, d := range defs {
		name := strings.ToLower(strings.TrimSpace(d.Name))
		if name == "" {
			continue
		}
		if isReadOnlyMode && isSideEffectTool(name) {
			continue
		}
		if _, denied := denySet[name]; denied {
			continue
		}
		if len(allowSet) > 0 {
			_, ok := allowSet[name]
			if !ok && strings.HasPrefix(name, "mcp__") {
				parts := strings.SplitN(name, "__", 3)
				if len(parts) == 3 {
					_, serverAllowed := mcpAllowSet[parts[1]]
					_, wildcardAllowed := allowSet["mcp__"+parts[1]+"__*"]
					_, allMCP := allowSet["mcp__*"]
					ok = serverAllowed || wildcardAllowed || allMCP
				}
			}
			if !ok {
				continue
			}
		}
		out = append(out, d)
	}
	return out
}

func collectMCPServersFromTools(defs []ToolDef, extra []string) []string {
	seen := make(map[string]struct{})
	var out []string
	add := func(slug string) {
		slug = strings.TrimSpace(slug)
		if slug == "" {
			return
		}
		if _, ok := seen[slug]; ok {
			return
		}
		seen[slug] = struct{}{}
		out = append(out, slug)
	}
	for _, s := range extra {
		add(s)
	}
	for _, d := range defs {
		if strings.HasPrefix(d.Name, "mcp__") {
			parts := strings.SplitN(d.Name, "__", 3)
			if len(parts) == 3 {
				add(parts[1])
			}
		}
	}
	return out
}

func toGatewayToolDefs(defs []ToolDef) []gateway.ChatToolDef {
	if len(defs) == 0 {
		return nil
	}
	out := make([]gateway.ChatToolDef, 0, len(defs))
	for _, d := range defs {
		if strings.TrimSpace(d.Name) == "" {
			continue
		}
		out = append(out, gateway.ChatToolDef{
			Name:        d.Name,
			Description: d.Description,
			Parameters:  d.Parameters,
		})
	}
	return out
}

func normalizeJSONArgs(raw string) json.RawMessage {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return json.RawMessage(`{}`)
	}
	if json.Valid([]byte(trimmed)) {
		return json.RawMessage(trimmed)
	}
	b, _ := json.Marshal(map[string]string{"raw": trimmed})
	return b
}
