package agent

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

	"github.com/fdbase/fdbase/server/internal/core/gateway"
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

	// DefaultGatewayToolTimeout bounds each individual tool execution so a hung external
	// MCP or storage call cannot stall the entire conversation turn.
	DefaultGatewayToolTimeout = 30 * time.Second
)

var reFDBURI = regexp.MustCompile(`fdb://[^\s\)\]\>"'\x60,]+`)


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
	Store ConversationSummaryStore

	// PiRunner optionally preserves legacy/explicit `pi` CLI execution when engine == "pi_rpc"
	// (or when PiAvailable returns true and caller explicitly opted into pi_rpc).
	PiRunner Runner

	// MaxToolTurns caps multi-step tool call rounds (default: 6, max: 12).
	MaxToolTurns int

	// MaxHistoryMessages caps prior conversation messages included in the prompt (default: 20).
	MaxHistoryMessages int

	// ToolTimeout caps each single tool invocation (default: 30s).
	ToolTimeout time.Duration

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
	if cfg.ToolTimeout <= 0 {
		cfg.ToolTimeout = DefaultGatewayToolTimeout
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
	if len(pctx.History) == 0 && len(req.History) > 0 {
		pctx.History = append([]Message(nil), req.History...)
	}

	// Step 2: Gather available tools and apply mode/profile allow/deny guardrails.
	var toolDefs []ToolDef
	if r.cfg.Tools != nil {
		toolDefs = filterToolsForRun(r.cfg.Tools.ListTools(ctx, req), req.Mode, req.AgentPolicy)
	}
	allowedToolSet := make(map[string]struct{}, len(toolDefs))
	for _, td := range toolDefs {
		allowedToolSet[td.Name] = struct{}{}
	}

	// Step 3: If no Gateway client is wired, immediately use Grounded Zero-Key Local Assistant.
	if r.cfg.Client == nil {
		return r.runGroundedLocalAssistant(ctx, req, pctx, toolDefs, sessionDir, emit)
	}

	// Step 4: Build multi-turn messages with truth-anchored re-injection and budget compaction.
	messages, manifest, compactedSummary := r.buildInitialMessagesWithBudget(req, pctx, toolDefs)
	if manifest.Compacted && compactedSummary != "" {
		r.persistSummaryIfStandalone(ctx, req.Conversation.ID, compactedSummary)
		emit(RunEvent{
			Type: RunEventType(EventContextCompacted),
			Payload: FormatJSON(map[string]any{
				"compacted_messages": manifest.CompactedMessages,
				"estimated_tokens":   manifest.EstimatedTokens,
				"budget_tokens":      manifest.BudgetTokens,
			}),
		})
	}
	manifestRaw := FormatJSON(manifest)
	emit(RunEvent{
		Type: RunEventStatus,
		Payload: FormatJSON(map[string]any{
			"status":           "context_ready",
			"context_manifest": manifest,
		}),
	})

	gwTools := toGatewayToolDefs(toolDefs)
	approvalMode := resolveApprovalMode(req.AgentPolicy)
	hitlApprover := resolveHITLApproval(ctx, req, nil)

	var (
		trackedTools []gatewayTrackedToolCall
		citations    []CitationRef
		finalText    strings.Builder
		thinkingText strings.Builder
		totalUsage   gateway.ChatUsage
	)

	maxTurns := r.cfg.MaxToolTurns
	if req.AgentPolicy != nil && req.AgentPolicy.MaxToolTurns > 0 {
		maxTurns = req.AgentPolicy.MaxToolTurns
		if maxTurns > MaxGatewayToolTurns {
			maxTurns = MaxGatewayToolTurns
		}
	}
	for turn := 0; turn <= maxTurns; turn++ {
		if err := ctx.Err(); err != nil {
			return RunResult{
				ContentMD:       finalText.String(),
				SessionDir:      sessionDir,
				ContextManifest: manifestRaw,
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
			Temperature:    req.Temperature,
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
				ContentMD:       finalText.String() + turnText.String(),
				SessionDir:      sessionDir,
				ContextManifest: manifestRaw,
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

		// Execute structured tool calls: contiguous runs of 2+ read-only (non-mutating, non-HITL)
		// tool calls execute concurrently while preserving exact original tool_call_id result ordering.
		type preparedCall struct {
			idx     int
			tc      gateway.ChatToolCall
			callID  string
			argsRaw json.RawMessage
			canPar  bool
		}
		preparedCalls := make([]preparedCall, len(resp.ToolCalls))
		for idx, tc := range resp.ToolCalls {
			callID := strings.TrimSpace(tc.ID)
			if callID == "" {
				callID = fmt.Sprintf("call_%d_%d", turn+1, idx+1)
			}
			argsRaw := normalizeJSONArgs(tc.Function.Arguments)
			_, allowed := allowedToolSet[tc.Function.Name]
			needsHITL := requiresHITLApproval(approvalMode, tc.Function.Name) && hitlApprover != nil
			canPar := len(resp.ToolCalls) > 1 && allowed && !needsHITL && isParallelReadOnlyTool(tc.Function.Name)
			preparedCalls[idx] = preparedCall{
				idx:     idx,
				tc:      tc,
				callID:  callID,
				argsRaw: argsRaw,
				canPar:  canPar,
			}
		}

		recordToolOutcome := func(pc preparedCall, tRes ToolResult, tErr error, elapsed int64) {
			isErr := tErr != nil || tRes.IsError
			toolOutput := tRes.Content
			if tErr != nil {
				if errors.Is(tErr, context.DeadlineExceeded) {
					toolOutput = fmt.Sprintf("Tool timeout (%s exceeded %s): please narrow parameters or try another approach.", pc.tc.Function.Name, r.cfg.ToolTimeout)
				} else {
					toolOutput = fmt.Sprintf("Tool error (%s): %v", pc.tc.Function.Name, tErr)
				}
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
				ToolCallID: pc.callID,
				ToolName:   pc.tc.Function.Name,
				Args:       pc.argsRaw,
				Status:     status,
				IsError:    isErr,
				DurationMs: elapsed,
				Summary:    truncateRunes(singleLine(toolOutput), 180),
			}
			trackedTools = append(trackedTools, tracked)

			emit(RunEvent{
				Type:       RunEventToolEnd,
				ToolCallID: pc.callID,
				ToolName:   pc.tc.Function.Name,
				Payload: FormatJSON(map[string]any{
					"status":      status,
					"is_error":    isErr,
					"duration_ms": elapsed,
					"summary":     tracked.Summary,
				}),
			})

			messages = append(messages, gateway.ChatMessage{
				Role:       "tool",
				ToolCallID: pc.callID,
				Name:       pc.tc.Function.Name,
				Content:    truncateBytes(toolOutput, maxToolResultBytes),
			})
		}

		for i := 0; i < len(preparedCalls); {
			if err := ctx.Err(); err != nil {
				return RunResult{
					ContentMD:       finalText.String(),
					SessionDir:      sessionDir,
					ContextManifest: manifestRaw,
				}, err
			}

			// Detect contiguous batch of >= 2 parallel-safe read-only tool calls.
			if preparedCalls[i].canPar {
				end := i + 1
				for end < len(preparedCalls) && preparedCalls[end].canPar {
					end++
				}
				if end-i >= 2 {
					batch := preparedCalls[i:end]
					for _, pc := range batch {
						emit(RunEvent{
							Type:       RunEventToolStart,
							ToolCallID: pc.callID,
							ToolName:   pc.tc.Function.Name,
							Payload:    pc.argsRaw,
						})
					}

					type parOutcome struct {
						res     ToolResult
						err     error
						elapsed int64
					}
					outcomes := make([]parOutcome, len(batch))
					const maxParallelTools = 8
					sem := make(chan struct{}, maxParallelTools)
					var wg sync.WaitGroup

					for bIdx, pc := range batch {
						wg.Add(1)
						go func(slot int, call preparedCall) {
							defer wg.Done()
							select {
							case sem <- struct{}{}:
								defer func() { <-sem }()
							case <-ctx.Done():
								outcomes[slot] = parOutcome{err: ctx.Err()}
								return
							}
							startTool := time.Now()
							toolCtx, toolCancel := context.WithTimeout(ctx, r.cfg.ToolTimeout)
							tRes, tErr := r.safeExecuteTool(toolCtx, ToolInvocation{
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
								Locale:     resolveLocalAssistantLocale(req, req.UserMessage.ContentMD),
								RunID:      req.Run.ID,
								ToolCallID: call.callID,
								ToolName:   call.tc.Function.Name,
								Arguments:  call.argsRaw,
							})
							toolCancel()
							outcomes[slot] = parOutcome{
								res:     tRes,
								err:     tErr,
								elapsed: time.Since(startTool).Milliseconds(),
							}
						}(bIdx, pc)
					}
					wg.Wait()

					if err := ctx.Err(); err != nil {
						return RunResult{
							ContentMD:       finalText.String(),
							SessionDir:      sessionDir,
							ContextManifest: manifestRaw,
						}, err
					}
					// Replay outcomes strictly in original tool_call_id order.
					for bIdx, pc := range batch {
						recordToolOutcome(pc, outcomes[bIdx].res, outcomes[bIdx].err, outcomes[bIdx].elapsed)
					}
					i = end
					continue
				}
			}

			// Sequential execution for single tool calls, mutating tools, blocked tools, or HITL gates.
			pc := preparedCalls[i]
			tc := pc.tc
			callID := pc.callID
			argsRaw := pc.argsRaw

			emit(RunEvent{
				Type:       RunEventToolStart,
				ToolCallID: callID,
				ToolName:   tc.Function.Name,
				Payload:    argsRaw,
			})

			startTool := time.Now()
			var (
				tRes ToolResult
				tErr error
			)

			// Defense-in-depth: block tools excluded by read-only plan mode or AgentPolicy.
			if _, allowed := allowedToolSet[tc.Function.Name]; !allowed {
				tRes = ToolResult{
					IsError: true,
					Content: fmt.Sprintf("Tool %q is blocked by current mode (%s) or agent tool policy. Proceed using only allowed read-only tools.", tc.Function.Name, req.Mode),
				}
			} else if requiresHITLApproval(approvalMode, tc.Function.Name) && hitlApprover != nil {
				emit(RunEvent{
					Type: RunEventStatus,
					Payload: FormatJSON(map[string]any{
						"status":    RunStatusWaitingApproval,
						"tool_name": tc.Function.Name,
					}),
				})
				dec, hErr := hitlApprover(ctx, HITLPermissionRequest{
					RunID:          req.Run.ID,
					ConversationID: req.Conversation.ID,
					SpaceID:        req.SpaceID,
					ToolName:       tc.Function.Name,
					Summary:        fmt.Sprintf("AI 助手请求执行工具 %s", tc.Function.Name),
					Payload:        argsRaw,
				})
				emit(RunEvent{
					Type: RunEventStatus,
					Payload: FormatJSON(map[string]any{
						"status": RunStatusRunning,
					}),
				})
				if hErr != nil || !dec.Approved {
					note := dec.Note
					if hErr != nil && note == "" {
						note = hErr.Error()
					}
					if note == "" {
						note = "denied by human approver"
					}
					tRes = ToolResult{
						IsError: true,
						Content: fmt.Sprintf("Tool %q was not approved by user (%s). Do not retry without explicit user instruction.", tc.Function.Name, note),
					}
				} else {
					toolCtx, toolCancel := context.WithTimeout(ctx, r.cfg.ToolTimeout)
					tRes, tErr = r.safeExecuteTool(toolCtx, ToolInvocation{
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
						Locale:     resolveLocalAssistantLocale(req, req.UserMessage.ContentMD),
						RunID:      req.Run.ID,
						ToolCallID: callID,
						ToolName:   tc.Function.Name,
						Arguments:  argsRaw,
					})
					toolCancel()
				}
			} else {
				toolCtx, toolCancel := context.WithTimeout(ctx, r.cfg.ToolTimeout)
				tRes, tErr = r.safeExecuteTool(toolCtx, ToolInvocation{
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
					Locale:     resolveLocalAssistantLocale(req, req.UserMessage.ContentMD),
					RunID:      req.Run.ID,
					ToolCallID: callID,
					ToolName:   tc.Function.Name,
					Arguments:  argsRaw,
				})
				toolCancel()
			}
			elapsed := time.Since(startTool).Milliseconds()
			recordToolOutcome(pc, tRes, tErr, elapsed)
			i++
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
	baseSummary := compactedSummary
	if baseSummary == "" {
		baseSummary = req.Conversation.SummaryText
	}
	summaryText := BuildDeterministicSummary(baseSummary, req.UserMessage.ContentMD, finalMD)
	r.persistSummaryIfStandalone(ctx, req.Conversation.ID, summaryText)

	contentMeta := map[string]any{
		"context_manifest": manifest,
	}
	if finalThinking := strings.TrimSpace(thinkingText.String()); finalThinking != "" {
		contentMeta["thinking"] = finalThinking
	}
	if req.AgentPolicy != nil && strings.TrimSpace(req.AgentPolicy.ProfileName) != "" {
		contentMeta["agent_name"] = strings.TrimSpace(req.AgentPolicy.ProfileName)
	}
	contentJSON := FormatJSON(contentMeta)

	return RunResult{
		ContentMD:       finalMD,
		ContentJSON:     contentJSON,
		ToolMeta:        encodeToolMeta(trackedTools),
		Citations:       encodeCitations(mergedCitations),
		TokenUsage:      FormatJSON(totalUsage),
		SessionDir:      sessionDir,
		SummaryText:     summaryText,
		ContextManifest: manifestRaw,
	}, nil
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
