package conversations

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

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

// ToolDef describes a structured FDBase tool callable by the AI runtime.
type ToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
}

// CallerIdentity carries the authenticated caller's org, user, department, and role
// into tool executions (needed for L2 KB ACL intersection and DECISIONS #20).
type CallerIdentity struct {
	OrgID        string
	UserID       string
	DepartmentID string
	Role         string
}

// ToolInvocation carries scoped execution metadata and JSON arguments for a single tool call.
type ToolInvocation struct {
	OrgID                  string
	SpaceID                string
	SpaceSlug              string
	ProjectID              string
	ConversationID         string
	ConversationVisibility string
	UserID                 string
	UserRole               string
	CallerIdentity         CallerIdentity
	Locale                 string
	RunID                  string
	ToolCallID             string
	ToolName               string
	Arguments              json.RawMessage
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
// Under progressive disclosure, all enabled skills carry Name/Description in the lightweight
// catalog, while PromptMD is expanded only when Activated is true (slash trigger, keyword match,
// or explicit AgentProfile binding).
type SkillPrompt struct {
	Slug         string   `json:"slug"`
	Name         string   `json:"name"`
	Description  string   `json:"description,omitempty"`
	PromptMD     string   `json:"prompt_md,omitempty"`
	Triggers     []string `json:"triggers,omitempty"`
	AllowedTools []string `json:"allowed_tools,omitempty"`
	Activated    bool     `json:"activated,omitempty"`
}

// PromptContext holds contextual grounding assembled before a run begins.
type PromptContext struct {
	History          []Message     `json:"history,omitempty"`
	ProjectContextMD string        `json:"project_context_md,omitempty"`
	Skills           []SkillPrompt `json:"skills,omitempty"`
	WorkspaceSummary string        `json:"workspace_summary,omitempty"`
	SpaceMemoryMD    string        `json:"space_memory_md,omitempty"`
	ConvMemoryMD     string        `json:"conv_memory_md,omitempty"`
	SummaryText      string        `json:"summary_text,omitempty"`
	PersonaMD        string        `json:"persona_md,omitempty"`
	MCPServersUsed   []string      `json:"mcp_servers_used,omitempty"`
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
	summaryText := buildDeterministicSummary(baseSummary, req.UserMessage.ContentMD, finalMD)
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
