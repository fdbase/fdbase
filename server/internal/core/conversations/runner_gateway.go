package conversations

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
)

const (
	// DefaultGatewayMaxToolTurns caps multi-step tool-calling loops per run to prevent runaway loops.
	DefaultGatewayMaxToolTurns = 6

	// MaxGatewayToolTurns is the hard upper ceiling for tool-calling iterations in a single run.
	MaxGatewayToolTurns = 12

	// DefaultGatewayMaxHistoryMessages bounds prior conversation turns injected into the LLM prompt.
	DefaultGatewayMaxHistoryMessages = 20

	// maxToolResultBytes caps individual tool outputs injected back into LLM context.
	maxToolResultBytes = 16 * 1024
)

var reFDBURI = regexp.MustCompile(`fdb://[^\s\)\]\>"'\x60,]+`)

// ToolDef describes a structured FDBase tool callable by the AI runtime.
type ToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
}

// ToolInvocation carries scoped execution metadata and JSON arguments for a single tool call.
type ToolInvocation struct {
	OrgID          string
	SpaceID        string
	SpaceSlug      string
	ProjectID      string
	ConversationID string
	UserID         string
	UserRole       string
	RunID          string
	ToolCallID     string
	ToolName       string
	Arguments      json.RawMessage
}

// CitationRef links an AI answer back to a canonical fdb:// resource URI.
type CitationRef struct {
	URI     string `json:"uri"`
	Title   string `json:"title,omitempty"`
	Kind    string `json:"kind,omitempty"`
	Snippet string `json:"snippet,omitempty"`
}

// ToolResult is returned by ToolExecutor.ExecuteTool.
type ToolResult struct {
	Content   string          `json:"content"`
	Citations []CitationRef   `json:"citations,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
	IsError   bool            `json:"is_error,omitempty"`
}

// ToolExecutor lists and executes FDBase tools for an agent run without importing modules/* into core/*.
type ToolExecutor interface {
	ListTools(ctx context.Context, req RunRequest) []ToolDef
	ExecuteTool(ctx context.Context, inv ToolInvocation) (ToolResult, error)
}

// SkillPrompt represents an enabled Space or Organization SKILL.md instruction.
type SkillPrompt struct {
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	PromptMD    string `json:"prompt_md"`
}

// PromptContext holds contextual grounding assembled before a run begins.
type PromptContext struct {
	History          []Message     `json:"history,omitempty"`
	ProjectContextMD string        `json:"project_context_md,omitempty"`
	Skills           []SkillPrompt `json:"skills,omitempty"`
	WorkspaceSummary string        `json:"workspace_summary,omitempty"`
}

// ContextProvider assembles multi-turn history, Project Context Pack markdown,
// active Space/Org Skills prompts, and workspace summary for a RunRequest.
type ContextProvider interface {
	BuildContext(ctx context.Context, req RunRequest) (PromptContext, error)
}

// ContextProviderFunc adapts a plain function to ContextProvider.
type ContextProviderFunc func(ctx context.Context, req RunRequest) (PromptContext, error)

// BuildContext invokes f.
func (f ContextProviderFunc) BuildContext(ctx context.Context, req RunRequest) (PromptContext, error) {
	return f(ctx, req)
}

// GatewayChatClient abstracts *gateway.Client for streaming chat completions.
type GatewayChatClient interface {
	StreamChatCompletion(ctx context.Context, req gateway.ChatRequest, onDelta func(gateway.ChatDelta)) (gateway.ChatResponse, error)
}

// GatewayRunnerConfig configures a native Go GatewayRunner.
type GatewayRunnerConfig struct {
	// Client executes streaming OpenAI-compatible & Anthropic chat completions via the Model Gateway.
	Client GatewayChatClient

	// Tools registers FDBase tools callable during both LLM runs and Zero-Key Local Assistant runs.
	Tools ToolExecutor

	// Context supplies conversation history, Project Context Pack, active Skills, and workspace summary.
	Context ContextProvider

	// Store optionally enables GatewayRunner to persist conversations.summary_text directly
	// even if invoked outside Service.executeRun.
	Store Store

	// PiRunner optionally preserves legacy/explicit `pi` CLI execution when engine == "pi_rpc"
	// (or when PiAvailable returns true and caller explicitly opted into pi_rpc).
	PiRunner Runner

	// MaxToolTurns caps multi-step tool call rounds (default: 6, max: 12).
	MaxToolTurns int

	// MaxHistoryMessages caps prior conversation messages included in the prompt (default: 20).
	MaxHistoryMessages int

	// SessionBaseDir is an optional base path used to populate RunResult.SessionDir.
	SessionBaseDir string
}

// GatewayRunner is FDBase's universal native Go AI Runner:
//   - Streams directly through the org's configured Model Gateway provider (OpenAI-compatible & Anthropic)
//   - Executes multi-step structured FDBase tool calls with live RunEvent emissions
//   - Injects conversation history, Project Context Pack, active Space/Org Skills, and workspace summary
//   - Gracefully runs a Grounded Zero-Key Local Assistant with real fdb:// citations when no API key is configured
//   - Requires zero external `pi` binary while keeping optional PiRPCRunner delegation available
type GatewayRunner struct {
	cfg GatewayRunnerConfig
}

// Compile-time check ensuring *GatewayRunner satisfies Runner.
var _ Runner = (*GatewayRunner)(nil)

// NewGatewayRunner constructs a GatewayRunner with safe defaults.
func NewGatewayRunner(cfg GatewayRunnerConfig) *GatewayRunner {
	if cfg.MaxToolTurns <= 0 {
		cfg.MaxToolTurns = DefaultGatewayMaxToolTurns
	} else if cfg.MaxToolTurns > MaxGatewayToolTurns {
		cfg.MaxToolTurns = MaxGatewayToolTurns
	}
	if cfg.MaxHistoryMessages <= 0 {
		cfg.MaxHistoryMessages = DefaultGatewayMaxHistoryMessages
	}
	return &GatewayRunner{cfg: cfg}
}

type gatewayTrackedToolCall struct {
	ToolCallID string          `json:"tool_call_id"`
	ToolName   string          `json:"tool_name"`
	Args       json.RawMessage `json:"args,omitempty"`
	Status     string          `json:"status"`
	IsError    bool            `json:"is_error,omitempty"`
	DurationMs int64           `json:"duration_ms,omitempty"`
	Summary    string          `json:"summary,omitempty"`
}

// Run executes a conversation turn via Gateway LLM streaming + tool loop, or via the
// Grounded Zero-Key Local Assistant when no upstream model key is configured.
func (r *GatewayRunner) Run(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return RunResult{}, err
	}
	if emit == nil {
		emit = func(RunEvent) {}
	}

	// Optional explicit delegation to PiRPCRunner when caller specifically requests engine="pi_rpc".
	if strings.EqualFold(strings.TrimSpace(req.Run.Engine), "pi_rpc") && r.cfg.PiRunner != nil {
		return r.cfg.PiRunner.Run(ctx, req, emit)
	}

	sessionDir := ""
	if r.cfg.SessionBaseDir != "" && strings.TrimSpace(req.Run.ID) != "" {
		sessionDir = filepath.Join(r.cfg.SessionBaseDir, req.Run.ID)
	}

	// Step 1: Assemble prompt context (history, project context pack, active skills, workspace summary).
	var pctx PromptContext
	if r.cfg.Context != nil {
		if built, err := r.cfg.Context.BuildContext(ctx, req); err == nil {
			pctx = built
		}
	}

	// Step 2: Gather available tools.
	var toolDefs []ToolDef
	if r.cfg.Tools != nil {
		toolDefs = r.cfg.Tools.ListTools(ctx, req)
	}

	// Step 3: If no Gateway client is wired, immediately use Grounded Zero-Key Local Assistant.
	if r.cfg.Client == nil {
		return r.runGroundedLocalAssistant(ctx, req, pctx, toolDefs, sessionDir, emit)
	}

	// Step 4: Build multi-turn messages for Gateway LLM.
	messages := r.buildInitialMessages(req, pctx)
	gwTools := toGatewayToolDefs(toolDefs)

	var (
		trackedTools []gatewayTrackedToolCall
		citations    []CitationRef
		finalText    strings.Builder
		thinkingText strings.Builder
		totalUsage   gateway.ChatUsage
	)

	maxTurns := r.cfg.MaxToolTurns
	for turn := 0; turn <= maxTurns; turn++ {
		if err := ctx.Err(); err != nil {
			return RunResult{
				ContentMD:  finalText.String(),
				SessionDir: sessionDir,
			}, err
		}

		// On the final safeguard turn after exhausting maxTurns tool iterations, disable tools
		// so the model produces a definitive textual synthesis.
		turnTools := gwTools
		if turn == maxTurns {
			turnTools = nil
		}

		var turnText strings.Builder
		var turnThinking strings.Builder
		resp, err := r.cfg.Client.StreamChatCompletion(ctx, gateway.ChatRequest{
			OrgID:          req.OrgID,
			SpaceID:        req.SpaceID,
			UserID:         req.Actor.UserID,
			ConversationID: req.Conversation.ID,
			RunID:          req.Run.ID,
			ModelAlias:     req.ModelAlias,
			Messages:       messages,
			Tools:          turnTools,
			Source:         "gateway_runner",
			Stream:         true,
		}, func(d gateway.ChatDelta) {
			if d.ThinkingDelta != "" {
				turnThinking.WriteString(d.ThinkingDelta)
				emit(RunEvent{
					Type:  RunEventThinkingDelta,
					Delta: d.ThinkingDelta,
				})
			}
			if d.TextDelta != "" {
				turnText.WriteString(d.TextDelta)
				emit(RunEvent{
					Type:  RunEventTextDelta,
					Delta: d.TextDelta,
				})
			}
		})
		if err != nil {
			// Seamless Zero-Key fallback on turn 0 when no model provider / API key is configured.
			if turn == 0 && (errors.Is(err, gateway.ErrNoUsableModel) || errors.Is(err, gateway.ErrModelNotFound)) {
				return r.runGroundedLocalAssistant(ctx, req, pctx, toolDefs, sessionDir, emit)
			}
			return RunResult{
				ContentMD:  finalText.String() + turnText.String(),
				SessionDir: sessionDir,
			}, err
		}

		totalUsage.PromptTokens += resp.Usage.PromptTokens
		totalUsage.CompletionTokens += resp.Usage.CompletionTokens
		totalUsage.CachedTokens += resp.Usage.CachedTokens
		totalUsage.TotalTokens += resp.Usage.TotalTokens
		totalUsage.EstimatedCostCents += resp.Usage.EstimatedCostCents
		if resp.Usage.Model != "" {
			totalUsage.Model = resp.Usage.Model
		}
		if resp.Usage.ProviderSlug != "" {
			totalUsage.ProviderSlug = resp.Usage.ProviderSlug
		}

		reasoning := strings.TrimSpace(turnThinking.String())
		if reasoning == "" {
			reasoning = strings.TrimSpace(resp.ReasoningContent)
		}
		if reasoning != "" {
			if thinkingText.Len() > 0 {
				thinkingText.WriteString("\n\n")
			}
			thinkingText.WriteString(reasoning)
		}

		content := resp.Content
		if content == "" {
			content = turnText.String()
		}
		if content != "" {
			if finalText.Len() > 0 && len(resp.ToolCalls) == 0 {
				finalText.WriteString("\n\n")
			}
			finalText.WriteString(content)
		}

		if len(resp.ToolCalls) == 0 || r.cfg.Tools == nil || turn == maxTurns {
			break
		}

		// Record assistant message with tool_calls (preserving reasoning_content for DeepSeek/Kimi).
		messages = append(messages, gateway.ChatMessage{
			Role:             "assistant",
			Content:          content,
			ReasoningContent: resp.ReasoningContent,
			ToolCalls:        resp.ToolCalls,
		})

		// Execute each structured tool call sequentially and emit RunEvents.
		for idx, tc := range resp.ToolCalls {
			if err := ctx.Err(); err != nil {
				return RunResult{
					ContentMD:  finalText.String(),
					SessionDir: sessionDir,
				}, err
			}
			callID := strings.TrimSpace(tc.ID)
			if callID == "" {
				callID = fmt.Sprintf("call_%d_%d", turn+1, idx+1)
			}
			argsRaw := normalizeJSONArgs(tc.Function.Arguments)

			emit(RunEvent{
				Type:       RunEventToolStart,
				ToolCallID: callID,
				ToolName:   tc.Function.Name,
				Payload:    argsRaw,
			})

			startTool := time.Now()
			tRes, tErr := r.safeExecuteTool(ctx, ToolInvocation{
				OrgID:          req.OrgID,
				SpaceID:        req.SpaceID,
				SpaceSlug:      req.Conversation.SpaceSlug,
				ProjectID:      req.Conversation.ProjectID,
				ConversationID: req.Conversation.ID,
				UserID:         req.Actor.UserID,
				UserRole:       req.Actor.Role,
				RunID:          req.Run.ID,
				ToolCallID:     callID,
				ToolName:       tc.Function.Name,
				Arguments:      argsRaw,
			})
			elapsed := time.Since(startTool).Milliseconds()

			isErr := tErr != nil || tRes.IsError
			toolOutput := tRes.Content
			if tErr != nil {
				toolOutput = fmt.Sprintf("Tool error (%s): %v", tc.Function.Name, tErr)
			}
			if toolOutput == "" {
				if len(tRes.Data) > 0 {
					toolOutput = string(tRes.Data)
				} else {
					toolOutput = "{}"
				}
			}
			citations = append(citations, tRes.Citations...)

			status := "ok"
			if isErr {
				status = "error"
			}
			tracked := gatewayTrackedToolCall{
				ToolCallID: callID,
				ToolName:   tc.Function.Name,
				Args:       argsRaw,
				Status:     status,
				IsError:    isErr,
				DurationMs: elapsed,
				Summary:    truncateRunes(singleLine(toolOutput), 180),
			}
			trackedTools = append(trackedTools, tracked)

			emit(RunEvent{
				Type:       RunEventToolEnd,
				ToolCallID: callID,
				ToolName:   tc.Function.Name,
				Payload: FormatJSON(map[string]any{
					"status":      status,
					"is_error":    isErr,
					"duration_ms": elapsed,
					"summary":     tracked.Summary,
				}),
			})

			messages = append(messages, gateway.ChatMessage{
				Role:       "tool",
				ToolCallID: callID,
				Name:       tc.Function.Name,
				Content:    truncateBytes(toolOutput, maxToolResultBytes),
			})
		}

		// Add a newline separator before the next assistant turn streams text.
		if finalText.Len() > 0 {
			emit(RunEvent{Type: RunEventTextDelta, Delta: "\n\n"})
			finalText.WriteString("\n\n")
		}
	}

	finalMD := strings.TrimSpace(finalText.String())
	if finalMD == "" {
		finalMD = "已完成处理。"
		emit(RunEvent{Type: RunEventTextDelta, Delta: finalMD})
	}

	mergedCitations := mergeCitations(citations, extractFDBURIs(finalMD))
	summaryText := buildDeterministicSummary(req.Conversation.SummaryText, req.UserMessage.ContentMD, finalMD)
	r.persistSummaryIfStandalone(ctx, req.Conversation.ID, summaryText)

	var contentJSON json.RawMessage
	if finalThinking := strings.TrimSpace(thinkingText.String()); finalThinking != "" {
		contentJSON = FormatJSON(map[string]any{
			"thinking": finalThinking,
		})
	}

	return RunResult{
		ContentMD:   finalMD,
		ContentJSON: contentJSON,
		ToolMeta:    encodeToolMeta(trackedTools),
		Citations:   encodeCitations(mergedCitations),
		TokenUsage:  FormatJSON(totalUsage),
		SessionDir:  sessionDir,
		SummaryText: summaryText,
	}, nil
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
			OrgID:          req.OrgID,
			SpaceID:        req.SpaceID,
			SpaceSlug:      req.Conversation.SpaceSlug,
			ProjectID:      req.Conversation.ProjectID,
			ConversationID: req.Conversation.ID,
			UserID:         req.Actor.UserID,
			UserRole:       req.Actor.Role,
			RunID:          req.Run.ID,
			ToolCallID:     callID,
			ToolName:       name,
			Arguments:      argsRaw,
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
			sections = append(sections, "### 资源定位\n"+strings.TrimSpace(res.Content))
		}
	}

	// 2. Knowledge Base FTS/Hybrid search grounded in user's query.
	if query != "" && hasTool("kb_search") {
		if res, err := invoke("kb_search", map[string]any{"query": query, "top_k": 5}); err == nil && !res.IsError && strings.TrimSpace(res.Content) != "" {
			if !strings.Contains(res.Content, "未找到") && !strings.Contains(strings.ToLower(res.Content), "no matching") {
				sections = append(sections, "### 知识库检索结果\n"+strings.TrimSpace(res.Content))
			}
		}
	}

	// 3. Project Context Pack if conversation is bound to a project.
	if strings.TrimSpace(pctx.ProjectContextMD) != "" {
		sections = append(sections, "### 关联项目上下文\n"+truncateRunes(strings.TrimSpace(pctx.ProjectContextMD), 900))
	} else if req.Conversation.ProjectID != "" && hasTool("project_context_pack") {
		if res, err := invoke("project_context_pack", map[string]any{"project_id": req.Conversation.ProjectID}); err == nil && !res.IsError && strings.TrimSpace(res.Content) != "" {
			sections = append(sections, "### 关联项目上下文\n"+truncateRunes(strings.TrimSpace(res.Content), 900))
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
				sections = append(sections, "### 空间数据表\n"+strings.TrimSpace(res.Content))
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
							sections = append(sections, "### 表格记录预览\n"+strings.TrimSpace(qRes.Content))
						}
					}
				}
			}
		}
	}

	// 5. Meetings lookup when query mentions meetings / action items.
	if looksLikeMeetingQuery(strings.ToLower(query)) && hasTool("meeting_list") {
		if res, err := invoke("meeting_list", map[string]any{"limit": 5}); err == nil && !res.IsError && strings.TrimSpace(res.Content) != "" {
			sections = append(sections, "### 近期会议纪要\n"+strings.TrimSpace(res.Content))
		}
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, "针对「%s」，已通过本地工具完成工作区检索：\n\n", truncateRunes(singleLine(query), 80))
	if len(sections) > 0 {
		sb.WriteString(strings.Join(sections, "\n\n"))
		sb.WriteString("\n\n")
	} else {
		if strings.TrimSpace(pctx.WorkspaceSummary) != "" {
			sb.WriteString("### 当前工作区概览\n")
			sb.WriteString(strings.TrimSpace(pctx.WorkspaceSummary))
			sb.WriteString("\n\n")
		} else {
			sb.WriteString("当前空间暂未检索到直接匹配的文档或表格记录。你可以先上传文档到知识库或导入示例套件（如 CRM 数据表），再继续提问。\n\n")
		}
	}

	mergedCitations := mergeCitations(citations, extractFDBURIs(sb.String()))
	if len(mergedCitations) > 0 {
		sb.WriteString("### 引用来源\n")
		for _, c := range mergedCitations {
			if c.Title != "" {
				fmt.Fprintf(&sb, "- %s (`%s`)\n", c.Title, c.URI)
			} else {
				fmt.Fprintf(&sb, "- `%s`\n", c.URI)
			}
		}
		sb.WriteString("\n")
	}
	sb.WriteString("> 当前处于**零密钥本地检索模式**（已自动调用工作区工具）。前往「系统设置 → 模型网关」配置任意上游模型或本地 Ollama 后，即可开启流式深度推理与多步自动执行。")

	finalMD := strings.TrimSpace(sb.String())
	emit(RunEvent{Type: RunEventTextDelta, Delta: finalMD})

	summaryText := buildDeterministicSummary(req.Conversation.SummaryText, query, finalMD)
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

func (r *GatewayRunner) buildInitialMessages(req RunRequest, pctx PromptContext) []gateway.ChatMessage {
	var sys strings.Builder
	sys.WriteString("你是 FDBase 智能工作台内置 AI 助手。请基于工作区真实数据与工具调用结果给出清晰、准确、结构化的 Markdown 回答。\n")
	sys.WriteString("规则：\n")
	sys.WriteString("1. 需要查文档、表格记录、项目上下文、会议纪要或资源详情时，优先调用可用工具获取事实，不要编造数据。\n")
	sys.WriteString("2. 引用工作区文件、数据表、记录、项目或会议时，尽量保留其 `fdb://` 规范链接方便用户一键跳转。\n")
	sys.WriteString("3. 默认使用用户提问的语言回复，内容简洁直接。\n")

	switch req.Mode {
	case RunModePlan:
		sys.WriteString("4. 当前运行模式为 `plan`：请先给出清晰的执行计划与检查点，不执行破坏性写入操作。\n")
	case RunModeDeepPlan:
		sys.WriteString("4. 当前运行模式为 `deep_plan`：请充分检索上下文后给出包含风险、依赖与验收标准的深度方案。\n")
	}

	if strings.TrimSpace(pctx.WorkspaceSummary) != "" {
		sys.WriteString("\n## 工作区概览\n")
		sys.WriteString(strings.TrimSpace(pctx.WorkspaceSummary))
		sys.WriteString("\n")
	}
	if strings.TrimSpace(pctx.ProjectContextMD) != "" {
		sys.WriteString("\n## 关联项目上下文（Project Context Pack）\n")
		sys.WriteString(truncateRunes(strings.TrimSpace(pctx.ProjectContextMD), 6000))
		sys.WriteString("\n")
	}
	if len(pctx.Skills) > 0 {
		sys.WriteString("\n## 已启用的工作区技能（Skills）\n")
		for _, sk := range pctx.Skills {
			if strings.TrimSpace(sk.PromptMD) == "" {
				continue
			}
			fmt.Fprintf(&sys, "### Skill: %s (%s)\n%s\n\n", sk.Name, sk.Slug, truncateRunes(strings.TrimSpace(sk.PromptMD), 2000))
		}
	}

	msgs := []gateway.ChatMessage{
		{Role: "system", Content: sys.String()},
	}

	// Append bounded conversation history without duplicating the triggering user message.
	hist := pctx.History
	if len(hist) > r.cfg.MaxHistoryMessages {
		hist = hist[len(hist)-r.cfg.MaxHistoryMessages:]
	}
	for _, m := range hist {
		if req.UserMessage.ID > 0 && m.ID == req.UserMessage.ID {
			continue
		}
		if m.Seq > 0 && req.UserMessage.Seq > 0 && m.Seq >= req.UserMessage.Seq {
			continue
		}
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
	return msgs
}

func (r *GatewayRunner) safeExecuteTool(ctx context.Context, inv ToolInvocation) (res ToolResult, err error) {
	defer func() {
		if rec := recover(); rec != nil {
			err = fmt.Errorf("tool %s panic: %v", inv.ToolName, rec)
		}
	}()
	return r.cfg.Tools.ExecuteTool(ctx, inv)
}

func (r *GatewayRunner) persistSummaryIfStandalone(ctx context.Context, convID, summaryText string) {
	if r.cfg.Store == nil || strings.TrimSpace(convID) == "" || strings.TrimSpace(summaryText) == "" {
		return
	}
	uCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	_ = r.cfg.Store.UpdateConversationSummary(uCtx, convID, summaryText)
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

func encodeToolMeta(calls []gatewayTrackedToolCall) json.RawMessage {
	if len(calls) == 0 {
		return nil
	}
	return FormatJSON(map[string]any{
		"tool_calls": calls,
	})
}

func encodeCitations(citations []CitationRef) json.RawMessage {
	if len(citations) == 0 {
		return nil
	}
	return FormatJSON(citations)
}

func extractFDBURIs(text string) []string {
	if text == "" {
		return nil
	}
	matches := reFDBURI.FindAllString(text, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		cleaned := strings.TrimRight(m, ".,;:!?。，；：！？")
		if cleaned == "" {
			continue
		}
		if _, ok := seen[cleaned]; ok {
			continue
		}
		seen[cleaned] = struct{}{}
		out = append(out, cleaned)
	}
	return out
}

func mergeCitations(existing []CitationRef, rawURIs []string) []CitationRef {
	seen := make(map[string]struct{}, len(existing)+len(rawURIs))
	out := make([]CitationRef, 0, len(existing)+len(rawURIs))
	for _, c := range existing {
		u := strings.TrimSpace(c.URI)
		if u == "" {
			continue
		}
		if _, ok := seen[u]; ok {
			continue
		}
		seen[u] = struct{}{}
		c.URI = u
		out = append(out, c)
	}
	for _, u := range rawURIs {
		u = strings.TrimSpace(u)
		if u == "" {
			continue
		}
		if _, ok := seen[u]; ok {
			continue
		}
		seen[u] = struct{}{}
		out = append(out, CitationRef{URI: u})
	}
	return out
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

func singleLine(s string) string {
	return strings.TrimSpace(strings.Join(strings.Fields(s), " "))
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}

func truncateBytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	b := bytes.TrimSpace([]byte(s[:maxBytes]))
	return string(b) + "\n…[truncated]"
}
