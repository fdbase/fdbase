package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode"
)

type localAssistantCopy struct {
	resolvedResourceHeading string
	kbResultsHeading        string
	projectContextHeading   string
	workspaceTablesHeading  string
	tablePreviewHeading     string
	recentMeetingsHeading   string
	workspaceOverviewHeader string
	sourcesHeading          string
	introFormat             string
	emptyStateMessage       string
	zeroKeyNotice           string
}

func getLocalAssistantCopy(locale string) localAssistantCopy {
	if locale == "zh-CN" {
		return localAssistantCopy{
			resolvedResourceHeading: "### 资源定位\n",
			kbResultsHeading:        "### 知识库检索结果\n",
			projectContextHeading:   "### 关联项目上下文\n",
			workspaceTablesHeading:  "### 空间数据表\n",
			tablePreviewHeading:     "### 表格记录预览\n",
			recentMeetingsHeading:   "### 近期会议纪要\n",
			workspaceOverviewHeader: "### 当前工作区概览\n",
			sourcesHeading:          "### 引用来源\n",
			introFormat:             "针对「%s」，已通过本地工具完成工作区检索：\n\n",
			emptyStateMessage:       "当前空间暂未检索到直接匹配的文档或表格记录。你可以先上传文档到知识库或导入示例套件（如 CRM 数据表），再继续提问。\n\n",
			zeroKeyNotice:           "> 当前处于**零密钥本地检索模式**（已自动调用工作区工具）。前往「系统设置 → 模型网关」配置任意上游模型或本地 Ollama 后，即可开启流式深度推理与多步自动执行。",
		}
	}
	return localAssistantCopy{
		resolvedResourceHeading: "### Resolved Resource\n",
		kbResultsHeading:        "### Knowledge Base Results\n",
		projectContextHeading:   "### Project Context\n",
		workspaceTablesHeading:  "### Workspace Tables\n",
		tablePreviewHeading:     "### Table Records Preview\n",
		recentMeetingsHeading:   "### Recent Meetings\n",
		workspaceOverviewHeader: "### Workspace Overview\n",
		sourcesHeading:          "### Sources\n",
		introFormat:             "Completed local workspace retrieval for \"%s\":\n\n",
		emptyStateMessage:       "No matching documents or table records were found in this space yet. Upload documents to the Knowledge Base or import a starter kit (such as CRM tables), then try asking again.\n\n",
		zeroKeyNotice:           "> Running in **Zero-Key Local Retrieval Mode** (workspace tools were invoked automatically). Configure any upstream LLM provider or local Ollama in **Settings → Model Gateway** to enable streaming deep reasoning and multi-step execution.",
	}
}

// resolveLocalAssistantLocale resolves the output locale ("en" or "zh-CN") from explicit
// request/actor locale hints (supporting both bare tags like "en", "zh-CN" and HTTP
// Accept-Language headers with quality weights), falling back to query script detection.
func resolveLocalAssistantLocale(req RunRequest, query string) string {
	for _, raw := range []string{req.Locale, req.Actor.Locale} {
		if norm := normalizeAssistantLocale(raw); norm != "" {
			return norm
		}
	}
	if containsHanRune(query) {
		return "zh-CN"
	}
	return "en"
}

func normalizeAssistantLocale(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	bestTag := ""
	bestQ := -1.0
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		tagPart, params, hasParams := strings.Cut(part, ";")
		tag := strings.ToLower(strings.TrimSpace(strings.ReplaceAll(tagPart, "_", "-")))
		if tag == "" || tag == "*" {
			continue
		}
		q := 1.0
		if hasParams {
			for _, param := range strings.Split(params, ";") {
				k, v, ok := strings.Cut(strings.TrimSpace(param), "=")
				if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
					if parsed, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
						q = parsed
					}
				}
			}
		}
		if q <= 0 {
			continue
		}
		if q > bestQ {
			bestQ = q
			bestTag = tag
		}
	}
	if bestTag == "" {
		return ""
	}
	if bestTag == "zh" || strings.HasPrefix(bestTag, "zh-") {
		return "zh-CN"
	}
	return "en"
}

func containsHanRune(s string) bool {
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			return true
		}
	}
	return false
}

// runGroundedLocalAssistant executes deterministic local retrieval tools (KB search, tables,
// project context pack, meetings) when no LLM API key is configured, producing a genuinely
// useful Markdown answer with real clickable fdb:// citations.
func (r *GatewayRunner) runGroundedLocalAssistant(
	ctx context.Context,
	req RunRequest,
	pctx PromptContext,
	toolDefs []ToolDef,
	sessionDir string,
	emit func(RunEvent),
) (RunResult, error) {
	query := strings.TrimSpace(req.UserMessage.ContentMD)
	locale := resolveLocalAssistantLocale(req, query)
	copyText := getLocalAssistantCopy(locale)
	toolIndex := make(map[string]struct{}, len(toolDefs))
	for _, td := range toolDefs {
		toolIndex[td.Name] = struct{}{}
	}
	hasTool := func(name string) bool {
		_, ok := toolIndex[name]
		return ok && r.cfg.Tools != nil
	}

	var (
		trackedTools []gatewayTrackedToolCall
		citations    []CitationRef
		sections     []string
		callCounter  int
	)

	invoke := func(name string, args map[string]any) (ToolResult, error) {
		callCounter++
		callID := fmt.Sprintf("local_%d_%s", callCounter, name)
		argsRaw := FormatJSON(args)
		if len(argsRaw) == 0 {
			argsRaw = json.RawMessage(`{}`)
		}
		emit(RunEvent{
			Type:       RunEventToolStart,
			ToolCallID: callID,
			ToolName:   name,
			Payload:    argsRaw,
		})
		start := time.Now()
		res, err := r.safeExecuteTool(ctx, ToolInvocation{
			OrgID:                  req.OrgID,
			SpaceID:                req.SpaceID,
			SpaceSlug:              req.Conversation.SpaceSlug,
			ProjectID:              req.Conversation.ProjectID,
			ConversationID:         req.Conversation.ID,
			ConversationVisibility: strings.TrimSpace(req.Conversation.Visibility),
			UserID:                 req.Actor.UserID,
			UserRole:               req.Actor.Role,
			CallerIdentity: CallerIdentity{
				OrgID:        strings.TrimSpace(req.OrgID),
				UserID:       strings.TrimSpace(req.Actor.UserID),
				DepartmentID: strings.TrimSpace(req.Actor.DepartmentID),
				Role:         strings.TrimSpace(req.Actor.Role),
			},
			Locale:     locale,
			RunID:      req.Run.ID,
			ToolCallID: callID,
			ToolName:   name,
			Arguments:  argsRaw,
		})
		elapsed := time.Since(start).Milliseconds()
		isErr := err != nil || res.IsError
		status := "ok"
		summary := truncateRunes(singleLine(res.Content), 160)
		if isErr {
			status = "error"
			if err != nil {
				summary = err.Error()
			}
		}
		trackedTools = append(trackedTools, gatewayTrackedToolCall{
			ToolCallID: callID,
			ToolName:   name,
			Args:       argsRaw,
			Status:     status,
			IsError:    isErr,
			DurationMs: elapsed,
			Summary:    summary,
		})
		emit(RunEvent{
			Type:       RunEventToolEnd,
			ToolCallID: callID,
			ToolName:   name,
			Payload: FormatJSON(map[string]any{
				"status":      status,
				"is_error":    isErr,
				"duration_ms": elapsed,
				"summary":     summary,
			}),
		})
		if err == nil && !res.IsError {
			citations = append(citations, res.Citations...)
		}
		return res, err
	}

	// 1. Direct fdb:// URI resolution if user referenced one explicitly.
	if uris := extractFDBURIs(query); len(uris) > 0 && hasTool("resource_resolve") {
		if res, err := invoke("resource_resolve", map[string]any{"uri": uris[0]}); err == nil && !res.IsError && strings.TrimSpace(res.Content) != "" {
			sections = append(sections, copyText.resolvedResourceHeading+strings.TrimSpace(res.Content))
		}
	}

	// 2. Knowledge Base FTS/Hybrid search grounded in user's query.
	if query != "" && hasTool("kb_search") {
		if res, err := invoke("kb_search", map[string]any{"query": query, "top_k": 5}); err == nil && !res.IsError && strings.TrimSpace(res.Content) != "" {
			if !strings.Contains(res.Content, "未找到") &&
				!strings.Contains(res.Content, "未在当前空间知识库找到") &&
				!strings.Contains(strings.ToLower(res.Content), "no matching") {
				sections = append(sections, copyText.kbResultsHeading+strings.TrimSpace(res.Content))
			}
		}
	}

	// 3. Project Context Pack if conversation is bound to a project.
	if strings.TrimSpace(pctx.ProjectContextMD) != "" {
		sections = append(sections, copyText.projectContextHeading+truncateRunes(strings.TrimSpace(pctx.ProjectContextMD), 900))
	} else if req.Conversation.ProjectID != "" && hasTool("project_context_pack") {
		if res, err := invoke("project_context_pack", map[string]any{"project_id": req.Conversation.ProjectID}); err == nil && !res.IsError && strings.TrimSpace(res.Content) != "" {
			sections = append(sections, copyText.projectContextHeading+truncateRunes(strings.TrimSpace(res.Content), 900))
		}
	}

	// 4. Structured Tables inspection (and auto-query top matching table).
	if hasTool("table_list") {
		if res, err := invoke("table_list", map[string]any{"limit": 10}); err == nil && !res.IsError && strings.TrimSpace(res.Content) != "" {
			var listPayload struct {
				Tables []struct {
					ID   string `json:"id"`
					Slug string `json:"slug"`
					Name string `json:"name"`
				} `json:"tables"`
			}
			if len(res.Data) > 0 {
				_ = json.Unmarshal(res.Data, &listPayload)
			}
			if len(listPayload.Tables) > 0 {
				sections = append(sections, copyText.workspaceTablesHeading+strings.TrimSpace(res.Content))
				if hasTool("table_query") {
					lq := strings.ToLower(query)
					targetTableID := ""
					for _, tbl := range listPayload.Tables {
						if strings.Contains(lq, strings.ToLower(tbl.Slug)) || strings.Contains(lq, strings.ToLower(tbl.Name)) {
							targetTableID = tbl.ID
							break
						}
					}
					if targetTableID == "" && looksLikeDataQuery(lq) {
						targetTableID = listPayload.Tables[0].ID
					}
					if targetTableID != "" {
						if qRes, qErr := invoke("table_query", map[string]any{"table_id": targetTableID, "query": query, "limit": 5}); qErr == nil && !qRes.IsError && strings.TrimSpace(qRes.Content) != "" {
							sections = append(sections, copyText.tablePreviewHeading+strings.TrimSpace(qRes.Content))
						}
					}
				}
			}
		}
	}

	// 5. Meetings lookup when query mentions meetings / action items.
	if looksLikeMeetingQuery(strings.ToLower(query)) && hasTool("meeting_list") {
		if res, err := invoke("meeting_list", map[string]any{"limit": 5}); err == nil && !res.IsError && strings.TrimSpace(res.Content) != "" {
			sections = append(sections, copyText.recentMeetingsHeading+strings.TrimSpace(res.Content))
		}
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, copyText.introFormat, truncateRunes(singleLine(query), 80))
	if len(sections) > 0 {
		sb.WriteString(strings.Join(sections, "\n\n"))
		sb.WriteString("\n\n")
	} else {
		if strings.TrimSpace(pctx.WorkspaceSummary) != "" {
			sb.WriteString(copyText.workspaceOverviewHeader)
			sb.WriteString(strings.TrimSpace(pctx.WorkspaceSummary))
			sb.WriteString("\n\n")
		} else {
			sb.WriteString(copyText.emptyStateMessage)
		}
	}

	mergedCitations := mergeCitations(citations, extractFDBURIs(sb.String()))
	if len(mergedCitations) > 0 {
		sb.WriteString(copyText.sourcesHeading)
		for _, c := range mergedCitations {
			if c.Title != "" {
				fmt.Fprintf(&sb, "- %s (`%s`)\n", c.Title, c.URI)
			} else {
				fmt.Fprintf(&sb, "- `%s`\n", c.URI)
			}
		}
		sb.WriteString("\n")
	}
	sb.WriteString(copyText.zeroKeyNotice)

	finalMD := strings.TrimSpace(sb.String())
	emit(RunEvent{Type: RunEventTextDelta, Delta: finalMD})

	summaryText := BuildDeterministicSummary(req.Conversation.SummaryText, query, finalMD)
	r.persistSummaryIfStandalone(ctx, req.Conversation.ID, summaryText)

	return RunResult{
		ContentMD:   finalMD,
		ToolMeta:    encodeToolMeta(trackedTools),
		Citations:   encodeCitations(mergedCitations),
		TokenUsage:  FormatJSON(map[string]any{"mode": "zero_key_local", "prompt_tokens": 0, "completion_tokens": 0}),
		SessionDir:  sessionDir,
		SummaryText: summaryText,
	}, nil
}

func looksLikeDataQuery(lowerQuery string) bool {
	keywords := []string{"table", "record", "crm", "customer", "lead", "deal", "数据", "表", "客户", "商机", "订单", "记录", "列表", "统计"}
	for _, kw := range keywords {
		if strings.Contains(lowerQuery, kw) {
			return true
		}
	}
	return false
}

func looksLikeMeetingQuery(lowerQuery string) bool {
	keywords := []string{"meeting", "transcript", "action item", "会议", "纪要", "录音", "决议", "待办"}
	for _, kw := range keywords {
		if strings.Contains(lowerQuery, kw) {
			return true
		}
	}
	return false
}
