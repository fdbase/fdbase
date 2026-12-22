package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/channels"
	"github.com/realchendahuang/fdbase/server/internal/core/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	maxWebhookResponseSnippetBytes = 4096
	defaultAgentPromptWaitTimeout  = 45 * time.Second
	maxAgentPromptWaitTimeout      = 180 * time.Second
)

// HardenedWorkflowExecutorDeps supplies kernel services to BuildHardenedWorkflowExecutor
// in the cmd/fdbased composition root (zero cross-module imports).
type HardenedWorkflowExecutorDeps struct {
	Approvals            *approvals.Service
	Tables               *tables.Store
	Conversations        *conversations.Service
	AgentRooms           *agentrooms.Service
	KBSearch             *kb.SearchService
	EventBus             drivers.EventBus
	Channels             *channels.Service
	PublicURL            string
	AllowPrivateWebhooks bool
}

// BuildHardenedWorkflowExecutor constructs a production-hardened workflows.ActionExecutor
// (and workflows.KBSearchExecutor) with:
//   - Nil-safe AgentPromptFunc with optional bounded synchronous wait capturing assistant_output
//   - SSRF-hardened HTTPWebhookFunc blocking loopback/RFC1918/link-local/ULA via DNS-resolved DialContext
//     (unless FDBASE_ALLOW_PRIVATE_WEBHOOKS=true or AllowPrivateWebhooks=true) and capturing up to 4KB body
//   - Real kernel KBSearchFunc scoped to the workflow's space
//   - Real kernel CreateApprovalFunc, TableUpsertFunc, and NotifyFunc
func BuildHardenedWorkflowExecutor(deps HardenedWorkflowExecutorDeps) workflows.ActionExecutor {
	allowPrivate := deps.AllowPrivateWebhooks || strings.EqualFold(strings.TrimSpace(os.Getenv("FDBASE_ALLOW_PRIVATE_WEBHOOKS")), "true")
	webhookClient := newHardenedWebhookClient(allowPrivate)

	return workflows.ActionExecutorFuncs{
		CreateApprovalFunc: func(aCtx context.Context, sc workflows.StepContext, req workflows.ApprovalCreateRequest) (string, json.RawMessage, error) {
			if deps.Approvals == nil {
				return "", nil, fmt.Errorf("workflows: approvals service unavailable")
			}
			created, err := deps.Approvals.Create(aCtx, approvals.CreateInput{
				OrgID:          req.OrgID,
				SpaceID:        req.SpaceID,
				SpaceSlug:      req.SpaceSlug,
				Kind:           approvals.KindWorkflowGate,
				ContextSummary: req.ContextSummary,
				Payload:        req.Payload,
				ActorType:      "workflow",
				ActorID:        sc.WorkflowID,
			})
			if err != nil {
				return "", nil, err
			}
			outJSON, _ := json.Marshal(map[string]any{
				"approval_id": created.ID,
				"status":      created.Status,
				"kind":        created.Kind,
				"mode":        "kernel",
			})
			return created.ID, outJSON, nil
		},

		TableUpsertFunc: func(tCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			if deps.Tables == nil {
				return nil, fmt.Errorf("workflows: tables store unavailable")
			}
			var cfg struct {
				TableID     string                 `json:"table_id"`
				TableSlug   string                 `json:"table_slug"`
				RecordID    string                 `json:"record_id"`
				BatchID     string                 `json:"batch_id"`
				ReplaceData bool                   `json:"replace_data"`
				Data        map[string]any         `json:"data"`
				Fields      map[string]any         `json:"fields"`
				Rows        []tables.BatchRowInput `json:"rows"`
			}
			if len(stepCfg) > 0 {
				if err := json.Unmarshal(stepCfg, &cfg); err != nil {
					return nil, fmt.Errorf("workflows table_upsert: invalid config: %w", err)
				}
			}

			tableID := strings.TrimSpace(cfg.TableID)
			if tableID == "" && strings.TrimSpace(cfg.TableSlug) != "" {
				spaceRef := strings.TrimSpace(sc.SpaceID)
				if spaceRef == "" {
					spaceRef = strings.TrimSpace(sc.SpaceSlug)
				}
				tws, err := deps.Tables.GetTableBySlug(tCtx, spaceRef, strings.TrimSpace(cfg.TableSlug))
				if err != nil {
					return nil, fmt.Errorf("workflows table_upsert: resolve table %q: %w", cfg.TableSlug, err)
				}
				tableID = tws.Table.ID
			}
			if tableID == "" {
				return nil, fmt.Errorf("workflows table_upsert: table_id or table_slug is required")
			}

			actor := tables.Actor{
				Type: tables.ActorWorkflow,
				ID:   "workflow:" + sc.WorkflowID,
			}

			if len(cfg.Rows) > 0 {
				res, err := deps.Tables.CommitBatch(tCtx, tableID, actor, cfg.BatchID, cfg.Rows)
				if err != nil {
					return nil, err
				}
				out, _ := json.Marshal(map[string]any{
					"table_id":   tableID,
					"batch_id":   res.BatchID,
					"inserted":   res.Inserted,
					"updated":    res.Updated,
					"record_ids": res.RecordIDs,
					"mode":       "kernel",
				})
				return out, nil
			}

			data := cfg.Data
			if len(data) == 0 {
				data = cfg.Fields
			}
			rec, err := deps.Tables.UpsertRecord(tCtx, tableID, actor, tables.UpsertRecordInput{
				RecordID:    strings.TrimSpace(cfg.RecordID),
				Data:        data,
				ReplaceData: cfg.ReplaceData,
				BatchID:     strings.TrimSpace(cfg.BatchID),
			})
			if err != nil {
				return nil, err
			}
			out, _ := json.Marshal(map[string]any{
				"table_id":     tableID,
				"record_id":    rec.ID,
				"auto_number":  rec.AutoNumber,
				"data_version": rec.DataVersion,
				"mode":         "kernel",
			})
			return out, nil
		},

		NotifyFunc: func(nCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			if deps.EventBus == nil {
				return nil, fmt.Errorf("workflows: event bus unavailable")
			}
			var cfg struct {
				Recipient        string         `json:"recipient"`
				UserID           string         `json:"user_id"`
				Channel          string         `json:"channel"`
				ChannelSlugs     []string       `json:"channel_slugs"`
				ThreadKey        string         `json:"thread_key"`
				BroadcastChannel bool           `json:"broadcast_channel"`
				Title            string         `json:"title"`
				Message          string         `json:"message"`
				Body             string         `json:"body"`
				Digest           bool           `json:"digest"`
				Count            int            `json:"count"`
				Summary          string         `json:"summary"`
				Metadata         map[string]any `json:"metadata"`
			}
			if len(stepCfg) > 0 {
				_ = json.Unmarshal(stepCfg, &cfg)
			}

			recipient := strings.TrimSpace(cfg.Recipient)
			if recipient == "" {
				recipient = strings.TrimSpace(cfg.UserID)
			}
			title := strings.TrimSpace(cfg.Title)
			if title == "" {
				title = sc.WorkflowName
			}
			if title == "" {
				title = "Workflow Notification"
			}
			body := strings.TrimSpace(cfg.Message)
			if body == "" {
				body = strings.TrimSpace(cfg.Body)
			}
			if body == "" {
				body = strings.TrimSpace(cfg.Summary)
			}
			if body == "" {
				body = title
			}

			payload, err := json.Marshal(map[string]any{
				"workflow_id":   sc.WorkflowID,
				"workflow_name": sc.WorkflowName,
				"run_id":        sc.RunID,
				"step_index":    sc.StepIndex,
				"step_name":     sc.StepName,
				"recipient":     recipient,
				"channel":       strings.TrimSpace(cfg.Channel),
				"title":         title,
				"message":       body,
				"digest":        cfg.Digest,
				"count":         cfg.Count,
				"metadata":      cfg.Metadata,
			})
			if err != nil {
				return nil, fmt.Errorf("workflows notify: marshal payload: %w", err)
			}

			subjectURI := ""
			if sc.SpaceSlug != "" && sc.RunID != "" {
				subjectURI = fmt.Sprintf("fdb://%s/ext:workflows/run/%s", sc.SpaceSlug, sc.RunID)
			}
			if err := deps.EventBus.Publish(nCtx, drivers.Event{
				SpecVersion: drivers.CloudEventsSpecVersion,
				Type:        "ext.workflows.notification.sent",
				Source:      "fdbase/modules/workflows",
				OrgID:       sc.OrgID,
				SpaceID:     sc.SpaceID,
				SubjectURI:  subjectURI,
				Time:        time.Now().UTC(),
				Data:        payload,
			}); err != nil {
				return nil, fmt.Errorf("workflows notify: publish event: %w", err)
			}

			channelsDelivered := 0
			channelResults := make([]channels.BroadcastResult, 0)
			targetSlugs := make([]string, 0, len(cfg.ChannelSlugs)+1)
			seenSlugs := make(map[string]bool)
			addTargetSlug := func(raw string) {
				s := strings.ToLower(strings.TrimSpace(raw))
				if s != "" && !seenSlugs[s] {
					seenSlugs[s] = true
					targetSlugs = append(targetSlugs, s)
				}
			}
			for _, s := range cfg.ChannelSlugs {
				addTargetSlug(s)
			}
			addTargetSlug(cfg.Channel)

			if deps.Channels != nil && (len(targetSlugs) > 0 || cfg.BroadcastChannel) {
				card := &extsdk.AbstractCardIR{
					CardID:       fmt.Sprintf("wf-%s-%d", sc.RunID, sc.StepIndex),
					Title:        title,
					Summary:      body,
					FallbackText: fmt.Sprintf("[%s] %s", title, body),
					FallbackURL:  deps.PublicURL,
				}
				if len(targetSlugs) > 0 {
					for _, slug := range targetSlugs {
						res, sErr := deps.Channels.SendCardToChannel(nCtx, sc.OrgID, slug, strings.TrimSpace(cfg.ThreadKey), card)
						if sErr != nil {
							res = channels.BroadcastResult{Slug: slug, OK: false, Error: sErr.Error()}
						}
						if res.OK {
							channelsDelivered++
						}
						channelResults = append(channelResults, res)
					}
				} else if cfg.BroadcastChannel {
					if results, bErr := deps.Channels.BroadcastApprovalCard(nCtx, card); bErr == nil {
						for _, r := range results {
							if r.OK {
								channelsDelivered++
							}
							channelResults = append(channelResults, r)
						}
					}
				}
			}

			out, _ := json.Marshal(map[string]any{
				"delivered":          true,
				"event_type":         "ext.workflows.notification.sent",
				"recipient":          recipient,
				"title":              title,
				"channels_delivered": channelsDelivered,
				"channel_results":    channelResults,
				"mode":               "kernel",
			})
			return out, nil
		},

		KBSearchFunc: func(kCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			if deps.KBSearch == nil {
				return nil, nil
			}
			var cfg struct {
				Query           string   `json:"query"`
				TopK            int      `json:"top_k"`
				SourceProviders []string `json:"source_providers"`
				SourceKinds     []string `json:"source_kinds"`
			}
			if len(stepCfg) > 0 {
				if err := json.Unmarshal(stepCfg, &cfg); err != nil {
					return nil, fmt.Errorf("workflows kb_search: invalid config: %w", err)
				}
			}
			query := strings.TrimSpace(cfg.Query)
			if query == "" {
				return nil, fmt.Errorf("workflows kb_search: query is required")
			}
			topK := cfg.TopK
			if topK <= 0 {
				topK = 5
			}
			if topK > 20 {
				topK = 20
			}
			hits, err := deps.KBSearch.Search(kCtx, kb.SearchInput{
				AllowedSpaceIDs: []string{sc.SpaceID},
				Query:           query,
				TopK:            topK,
				SourceProviders: cfg.SourceProviders,
				SourceKinds:     cfg.SourceKinds,
			})
			if err != nil {
				return nil, fmt.Errorf("workflows kb_search: %w", err)
			}

			formattedHits := make([]map[string]any, 0, len(hits))
			summaryLines := make([]string, 0, len(hits))
			for _, h := range hits {
				formattedHits = append(formattedHits, map[string]any{
					"id":              h.ChunkID,
					"source_provider": h.SourceProvider,
					"source_kind":     h.SourceKind,
					"source_uri":      h.SourceURI,
					"heading_path":    h.HeadingPath,
					"snippet":         h.Snippet,
					"score":           h.Score,
				})
				summaryLines = append(summaryLines, fmt.Sprintf("[%s] %s", h.SourceURI, h.Snippet))
			}

			out, _ := json.Marshal(map[string]any{
				"query":   query,
				"count":   len(formattedHits),
				"hits":    formattedHits,
				"summary": strings.Join(summaryLines, "\n"),
				"mode":    "kernel",
			})
			return out, nil
		},

		AgentPromptFunc: func(pCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			if deps.Conversations == nil {
				return nil, fmt.Errorf("workflows: conversations service unavailable")
			}
			var cfg struct {
				ConversationID  string `json:"conversation_id"`
				AgentProfileID  string `json:"agent_profile_id"`
				ModelAlias      string `json:"model_alias"`
				Engine          string `json:"engine"`
				ComputeNodeSlug string `json:"compute_node_slug"`
				Title           string `json:"title"`
				Prompt          string `json:"prompt"`
				Message         string `json:"message"`
				Mode            string `json:"mode"`
				Wait            *bool  `json:"wait"`
				TimeoutSeconds  int    `json:"timeout_seconds"`
			}
			if len(stepCfg) > 0 {
				if err := json.Unmarshal(stepCfg, &cfg); err != nil {
					return nil, fmt.Errorf("workflows agent_prompt: invalid config: %w", err)
				}
			}

			prompt := strings.TrimSpace(cfg.Prompt)
			if prompt == "" {
				prompt = strings.TrimSpace(cfg.Message)
			}
			if prompt == "" {
				return nil, fmt.Errorf("workflows agent_prompt: prompt is required")
			}

			engine := strings.TrimSpace(cfg.Engine)
			modelAlias := strings.TrimSpace(cfg.ModelAlias)
			computeNodeSlug := strings.TrimSpace(cfg.ComputeNodeSlug)
			profileID := strings.TrimSpace(cfg.AgentProfileID)
			profileName := ""

			if profileID != "" && deps.AgentRooms != nil {
				if prof, pErr := deps.AgentRooms.GetProfile(pCtx, sc.OrgID, profileID); pErr == nil {
					profileName = prof.Name
					if engine == "" && strings.TrimSpace(prof.Engine) != "" {
						engine = strings.TrimSpace(prof.Engine)
					}
					if modelAlias == "" && strings.TrimSpace(prof.ModelAlias) != "" {
						modelAlias = strings.TrimSpace(prof.ModelAlias)
					}
					if computeNodeSlug == "" {
						computeNodeSlug = agentrooms.ExtractTargetNodeSlug(prof.NodeSelector)
					}
					if strings.TrimSpace(prof.PersonaMD) != "" {
						prompt = fmt.Sprintf("[AI 员工角色设定 · %s]\n%s\n\n---\n%s", prof.Name, strings.TrimSpace(prof.PersonaMD), prompt)
					}
				}
			}

			convID := strings.TrimSpace(cfg.ConversationID)
			if convID == "" {
				title := strings.TrimSpace(cfg.Title)
				if title == "" {
					if profileName != "" {
						title = fmt.Sprintf("%s · %s", sc.WorkflowName, profileName)
					} else {
						title = fmt.Sprintf("Workflow: %s", sc.WorkflowName)
					}
				}
				conv, err := deps.Conversations.CreateConversation(pCtx, conversations.CreateConversationInput{
					OrgID:        sc.OrgID,
					SpaceID:      sc.SpaceID,
					SpaceSlug:    sc.SpaceSlug,
					Origin:       conversations.OriginNative,
					SourceDriver: conversations.SourceDriverFDBase,
					Title:        title,
					Kind:         conversations.KindDM,
					Mode:         conversations.ModeDirect,
				})
				if err != nil {
					return nil, fmt.Errorf("workflows agent_prompt: create conversation: %w", err)
				}
				convID = conv.ID
			}

			runMode := strings.TrimSpace(cfg.Mode)
			if runMode == "" {
				runMode = conversations.RunModeExecute
			}
			sendRes, err := deps.Conversations.SendUserMessage(pCtx, conversations.Actor{
				OrgID:           sc.OrgID,
				DisplayName:     fmt.Sprintf("Workflow %s", sc.WorkflowName),
				Engine:          engine,
				ModelAlias:      modelAlias,
				ComputeNodeSlug: computeNodeSlug,
			}, convID, prompt, runMode)
			if err != nil {
				return nil, fmt.Errorf("workflows agent_prompt: send message: %w", err)
			}

			// Nil-safe guard: SendUserMessage may return Run == nil when no runner is active or deduplicated.
			runID := ""
			runStatus := "sent"
			if sendRes.Run != nil {
				runID = sendRes.Run.ID
				runStatus = sendRes.Run.Status
			}

			waitForReply := true
			if cfg.Wait != nil {
				waitForReply = *cfg.Wait
			}

			assistantOutput := ""
			timedOut := false
			if waitForReply && runID != "" {
				waitDur := defaultAgentPromptWaitTimeout
				if cfg.TimeoutSeconds > 0 {
					waitDur = time.Duration(cfg.TimeoutSeconds) * time.Second
					if waitDur > maxAgentPromptWaitTimeout {
						waitDur = maxAgentPromptWaitTimeout
					}
				}
				runStatus, assistantOutput, timedOut = waitForAgentPromptOutput(
					pCtx, deps.Conversations, convID, runID, sendRes.UserMessage.Seq, waitDur,
				)
			}

			out, _ := json.Marshal(map[string]any{
				"conversation_id":    convID,
				"agent_run_id":       runID,
				"agent_profile_id":   profileID,
				"agent_profile_name": profileName,
				"engine":             engine,
				"model_alias":        modelAlias,
				"message_seq":        sendRes.UserMessage.Seq,
				"status":             runStatus,
				"assistant_output":   assistantOutput,
				"timed_out":          timedOut,
				"mode":               "kernel",
			})
			return out, nil
		},

		HTTPWebhookFunc: func(wCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			var cfg struct {
				URL     string            `json:"url"`
				Method  string            `json:"method"`
				Headers map[string]string `json:"headers"`
				Body    json.RawMessage   `json:"body"`
			}
			if len(stepCfg) > 0 {
				if err := json.Unmarshal(stepCfg, &cfg); err != nil {
					return nil, fmt.Errorf("workflows http_webhook: invalid config: %w", err)
				}
			}
			rawURL := strings.TrimSpace(cfg.URL)
			u, err := validateWebhookURL(wCtx, rawURL, allowPrivate)
			if err != nil {
				return nil, err
			}

			method := strings.ToUpper(strings.TrimSpace(cfg.Method))
			if method == "" {
				method = http.MethodPost
			}
			bodyBytes := cfg.Body
			if len(bodyBytes) == 0 {
				bodyBytes, _ = json.Marshal(map[string]any{
					"workflow_id":   sc.WorkflowID,
					"workflow_name": sc.WorkflowName,
					"run_id":        sc.RunID,
					"step_index":    sc.StepIndex,
					"trigger_event": sc.TriggerEvent,
				})
			}

			req, err := http.NewRequestWithContext(wCtx, method, u.String(), bytes.NewReader(bodyBytes))
			if err != nil {
				return nil, fmt.Errorf("workflows http_webhook: build request: %w", err)
			}
			req.Header.Set("Content-Type", "application/json")
			for k, v := range cfg.Headers {
				if strings.TrimSpace(k) != "" {
					req.Header.Set(k, v)
				}
			}

			resp, err := webhookClient.Do(req)
			if err != nil {
				return nil, fmt.Errorf("workflows http_webhook: request failed: %w", err)
			}
			defer resp.Body.Close()

			// Read bounded response body snippet (up to 4KB + 1 byte to detect truncation).
			snippetRaw, _ := io.ReadAll(io.LimitReader(resp.Body, maxWebhookResponseSnippetBytes+1))
			truncated := false
			if len(snippetRaw) > maxWebhookResponseSnippetBytes {
				snippetRaw = snippetRaw[:maxWebhookResponseSnippetBytes]
				truncated = true
			}
			snippet := string(snippetRaw)

			if resp.StatusCode >= 400 {
				errSnippet := strings.TrimSpace(snippet)
				if len(errSnippet) > 256 {
					errSnippet = errSnippet[:256]
				}
				return nil, fmt.Errorf("workflows http_webhook: remote returned HTTP %d: %s", resp.StatusCode, errSnippet)
			}

			out, _ := json.Marshal(map[string]any{
				"dispatched":    true,
				"status_code":   resp.StatusCode,
				"url":           u.String(),
				"response_body": snippet,
				"truncated":     truncated,
				"mode":          "kernel",
			})
			return out, nil
		},
	}
}

func waitForAgentPromptOutput(
	ctx context.Context,
	convSvc *conversations.Service,
	convID, runID string,
	afterSeq int64,
	timeout time.Duration,
) (status string, output string, timedOut bool) {
	status = conversations.RunStatusRunning
	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()

	checkOnce := func() (done bool) {
		if runs, err := convSvc.ListRuns(waitCtx, convID); err == nil {
			for _, r := range runs {
				if r.ID == runID {
					status = r.Status
					if r.Status == conversations.RunStatusCompleted ||
						r.Status == conversations.RunStatusFailed ||
						r.Status == conversations.RunStatusAborted {
						done = true
					}
					break
				}
			}
		}
		if msgs, err := convSvc.ListMessages(waitCtx, convID, afterSeq, 20); err == nil {
			for i := len(msgs) - 1; i >= 0; i-- {
				if msgs[i].SenderType == "agent" && strings.TrimSpace(msgs[i].ContentMD) != "" {
					output = msgs[i].ContentMD
					if done {
						return true
					}
					break
				}
			}
		}
		return done
	}

	if checkOnce() {
		return status, output, false
	}
	for {
		select {
		case <-waitCtx.Done():
			// One final read in case completion raced with timeout.
			if ctx.Err() == nil {
				finalCtx, finalCancel := context.WithTimeout(context.Background(), 2*time.Second)
				if msgs, err := convSvc.ListMessages(finalCtx, convID, afterSeq, 20); err == nil {
					for i := len(msgs) - 1; i >= 0; i-- {
						if msgs[i].SenderType == "agent" && strings.TrimSpace(msgs[i].ContentMD) != "" {
							output = msgs[i].ContentMD
							break
						}
					}
				}
				finalCancel()
			}
			return status, output, true
		case <-ticker.C:
			if checkOnce() {
				return status, output, false
			}
		}
	}
}

// --- SSRF-Hardened Webhook HTTP Client ---

var blockedWebhookCIDRs = mustParseCIDRs([]string{
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"::/128",
	"::1/128",
	"fc00::/7",
	"fe80::/10",
	"ff00::/8",
})

func mustParseCIDRs(cidrs []string) []*net.IPNet {
	out := make([]*net.IPNet, 0, len(cidrs))
	for _, raw := range cidrs {
		_, ipNet, err := net.ParseCIDR(raw)
		if err == nil {
			out = append(out, ipNet)
		}
	}
	return out
}

func isPrivateOrBlockedWebhookIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		ip = ip4
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	for _, cidr := range blockedWebhookCIDRs {
		if cidr.Contains(ip) {
			return true
		}
	}
	return false
}

func validateWebhookURL(ctx context.Context, rawURL string, allowPrivate bool) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return nil, fmt.Errorf("workflows http_webhook: valid http/https url is required")
	}
	if allowPrivate {
		return u, nil
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".internal") {
		return nil, fmt.Errorf("workflows http_webhook: private/local hostname %q is blocked by SSRF policy", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if isPrivateOrBlockedWebhookIP(ip) {
			return nil, fmt.Errorf("workflows http_webhook: private/loopback/link-local IP %q is blocked by SSRF policy", host)
		}
		return u, nil
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(lookupCtx, host)
	if err != nil {
		return nil, fmt.Errorf("workflows http_webhook: DNS resolution failed for %q: %w", host, err)
	}
	if len(addrs) == 0 {
		return nil, fmt.Errorf("workflows http_webhook: DNS returned no addresses for %q", host)
	}
	for _, a := range addrs {
		if isPrivateOrBlockedWebhookIP(a.IP) {
			return nil, fmt.Errorf("workflows http_webhook: resolved IP %s for %q is blocked by SSRF policy", a.IP.String(), host)
		}
	}
	return u, nil
}

func newHardenedWebhookClient(allowPrivate bool) *http.Client {
	dialer := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	transport := &http.Transport{
		Proxy: nil, // prevent proxy SSRF bypass
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			if allowPrivate {
				return dialer.DialContext(ctx, network, addr)
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, fmt.Errorf("webhook DNS resolve %q: %w", host, err)
			}
			for _, ipAddr := range ips {
				if isPrivateOrBlockedWebhookIP(ipAddr.IP) {
					return nil, fmt.Errorf("webhook target %s (%s) blocked by SSRF policy", host, ipAddr.IP.String())
				}
			}
			// Dial the verified IP literal directly to defeat DNS rebinding.
			var lastErr error
			for _, ipAddr := range ips {
				conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ipAddr.IP.String(), port))
				if dialErr == nil {
					return conn, nil
				}
				lastErr = dialErr
			}
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, fmt.Errorf("webhook target %q has no reachable public IP", host)
		},
		MaxIdleConns:        16,
		IdleConnTimeout:     30 * time.Second,
		TLSHandshakeTimeout: 5 * time.Second,
	}
	return &http.Client{
		Timeout:   15 * time.Second,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return errors.New("workflows http_webhook: stopped after 3 redirects")
			}
			_, err := validateWebhookURL(req.Context(), req.URL.String(), allowPrivate)
			return err
		},
	}
}

// --- Meetings Wiring Helpers (AudioDeleter & Gateway LLM Enhancer) ---

// BuildMeetingsAudioDeleter returns a meetings.AudioDeleter backed by PG space_files + kb.VFSService
// so burn_24h/burn_7d PurgeExpiredRaw cleanly soft-deletes stored raw audio files.
func BuildMeetingsAudioDeleter(pool *pgxpool.Pool, vfs *kb.VFSService) meetings.AudioDeleter {
	return func(ctx context.Context, spaceID, audioFileID string) error {
		if pool == nil || vfs == nil || strings.TrimSpace(audioFileID) == "" {
			return nil
		}
		var spaceSlug, relPath string
		err := pool.QueryRow(ctx, `
			SELECT sp.slug, sf.rel_path
			FROM space_files sf
			JOIN spaces sp ON sp.id = sf.space_id
			WHERE sf.id = $1::uuid AND sf.space_id = $2::uuid AND sf.deleted_at IS NULL
		`, audioFileID, spaceID).Scan(&spaceSlug, &relPath)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil // already deleted
			}
			return err
		}
		_, delErr := vfs.SoftDeleteFile(ctx, spaceSlug, relPath, "system:meetings-retention")
		if delErr != nil && errors.Is(delErr, kb.ErrFileNotFound) {
			return nil
		}
		return delErr
	}
}

// BuildMeetingsASRResolver builds a dynamic per-organization meetings.ASRResolver backed by the
// organization's Model Gateway providers (checking explicit "asr"/"whisper" aliases or audio-capable
// OpenAI-compatible providers) so meetings can transcribe audio even when FDBASE_ASR_URL is unset.
func BuildMeetingsASRResolver(gwStore *gateway.Store) meetings.ASRResolver {
	return func(ctx context.Context, orgID string) (meetings.ASRClient, meetings.ASRStatus, error) {
		if gwStore == nil || strings.TrimSpace(orgID) == "" {
			return nil, meetings.ASRStatus{Configured: false, Source: "unconfigured"}, nil
		}

		// 1. Check explicit "asr" or "whisper" model alias first.
		for _, alias := range []string{"asr", "whisper"} {
			if resolved, err := gwStore.ResolveModel(ctx, orgID, alias); err == nil && resolved != nil && resolved.Provider.Protocol == "openai" && strings.TrimSpace(resolved.Provider.BaseURL) != "" {
				model := strings.TrimSpace(resolved.UpstreamModel)
				if model == "" {
					model = meetings.DefaultASRModel
				}
				client, cErr := meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
					BaseURL: resolved.Provider.BaseURL,
					APIKey:  resolved.APIKey,
					Model:   model,
				})
				if cErr == nil {
					return client, meetings.ASRStatus{
						Configured:   true,
						Source:       "gateway",
						Model:        model,
						ProviderName: resolved.Provider.Name,
					}, nil
				}
			}
		}

		// 2. Scan enabled OpenAI-compatible providers with explicit audio/whisper capability or known Whisper endpoints.
		providers, err := gwStore.ListProviders(ctx, orgID)
		if err != nil {
			return nil, meetings.ASRStatus{Configured: false, Source: "unconfigured"}, nil
		}
		for _, p := range providers {
			if !p.Enabled || p.Protocol != "openai" || strings.TrimSpace(p.BaseURL) == "" {
				continue
			}
			asrModel := ""
			if p.Capabilities != nil {
				if v, ok := p.Capabilities["asr_model"].(string); ok && strings.TrimSpace(v) != "" {
					asrModel = strings.TrimSpace(v)
				} else if v, ok := p.Capabilities["whisper_model"].(string); ok && strings.TrimSpace(v) != "" {
					asrModel = strings.TrimSpace(v)
				} else if audioFlag, ok := p.Capabilities["audio"].(bool); ok && audioFlag {
					asrModel = meetings.DefaultASRModel
				}
			}
			lowURL := strings.ToLower(strings.TrimSpace(p.BaseURL))
			if asrModel == "" {
				switch {
				case strings.Contains(lowURL, "api.openai.com"):
					asrModel = meetings.DefaultASRModel
				case strings.Contains(lowURL, "api.groq.com"):
					asrModel = "whisper-large-v3-turbo"
				}
			}
			if asrModel == "" {
				continue
			}
			sec, sErr := gwStore.GetProviderDecrypted(ctx, orgID, p.ID)
			if sErr != nil {
				continue
			}
			if sec.APIKey == "" && !p.IsLocal {
				continue
			}
			client, cErr := meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
				BaseURL: sec.Provider.BaseURL,
				APIKey:  sec.APIKey,
				Model:   asrModel,
			})
			if cErr != nil {
				continue
			}
			return client, meetings.ASRStatus{
				Configured:   true,
				Source:       "gateway",
				Model:        asrModel,
				ProviderName: sec.Provider.Name,
			}, nil
		}

		return nil, meetings.ASRStatus{Configured: false, Source: "unconfigured"}, nil
	}
}

func clipUTF8Runes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "\n...[truncated]"
}

// BuildMeetingsLLMEnhancer builds a meetings.Enhancer backed by the organization's configured
// Gateway LLM provider. When no provider is configured or the upstream call fails, it returns
// (nil, nil) so mod-meetings seamlessly falls back to its structured DeterministicEnhance engine.
func BuildMeetingsLLMEnhancer(gwStore *gateway.Store) meetings.Enhancer {
	client := &http.Client{Timeout: 90 * time.Second}
	return meetings.EnhancerFunc(func(ctx context.Context, req meetings.EnhanceRequest) (*meetings.EnhanceOutput, error) {
		if gwStore == nil || strings.TrimSpace(req.Meeting.OrgID) == "" {
			return nil, nil
		}
		resolved, err := gwStore.ResolveModel(ctx, req.Meeting.OrgID, "default")
		if err != nil || resolved == nil || resolved.Provider.BaseURL == "" {
			providers, pErr := gwStore.ListProviders(ctx, req.Meeting.OrgID)
			if pErr != nil {
				return nil, nil
			}
			for _, p := range providers {
				if !p.Enabled || p.Protocol != "openai" || strings.TrimSpace(p.BaseURL) == "" {
					continue
				}
				sec, sErr := gwStore.GetProviderDecrypted(ctx, req.Meeting.OrgID, p.ID)
				if sErr != nil {
					continue
				}
				if sec.APIKey == "" && !p.IsLocal {
					continue
				}
				model := "gpt-4o-mini"
				if sm, ok := p.Capabilities["default_model"].(string); ok && strings.TrimSpace(sm) != "" {
					model = strings.TrimSpace(sm)
				}
				resolved = &gateway.ResolvedModel{
					UpstreamModel: model,
					Provider:      sec.Provider,
					APIKey:        sec.APIKey,
				}
				break
			}
		}
		if resolved == nil || resolved.Provider.Protocol != "openai" || strings.TrimSpace(resolved.Provider.BaseURL) == "" {
			return nil, nil
		}

		tplPrompt := req.BuiltinTemplate.PromptZH
		if tplPrompt == "" {
			tplPrompt = "Produce structured meeting notes with timestamp anchors (<!-- anchor: t=HH:MM:SS -->), chapters, keywords, decisions, risks, and concrete action items."
		}
		if req.Template != nil && strings.TrimSpace(req.Template.PromptTemplate) != "" {
			tplPrompt = tplPrompt + "\nCustom Template:\n" + req.Template.PromptTemplate
		}

		transcript := clipUTF8Runes(req.Meeting.TranscriptMD, 16000)

		var attBuf strings.Builder
		if req.IncludeAttachments && len(req.Attachments) > 0 {
			for _, att := range req.Attachments {
				txt := strings.TrimSpace(att.ExtractedText)
				if txt == "" {
					continue
				}
				fmt.Fprintf(&attBuf, "### Attachment: %s\n%s\n\n", att.Filename, clipUTF8Runes(txt, 3000))
			}
		}

		userPrompt := fmt.Sprintf(
			"Meeting Title: %s\nScene Template Key: %s\n\nTemplate Instructions:\n%s\n\nUser Handwritten Notes (preserve & expand around these):\n%s\n\nReference Attachments:\n%s\n\nTranscript:\n%s\n\n"+
				"Respond ONLY with valid JSON matching: {\"enhanced_md\":\"...\",\"overview\":\"...\",\"key_points\":[\"...\"],\"decisions\":[\"...\"],\"risks\":[\"...\"],\"chapters\":[{\"id\":\"chap_1\",\"title\":\"...\",\"summary\":\"...\",\"start_ms\":0,\"end_ms\":60000}],\"keywords\":[{\"term\":\"...\",\"count\":2}],\"action_items\":[{\"title\":\"...\",\"owner\":\"...\",\"due_date\":\"...\",\"priority\":\"high|medium|low\",\"timestamp\":\"HH:MM:SS\",\"start_ms\":0}]}",
			req.Meeting.Title, req.TemplateKey, tplPrompt, req.Meeting.UserNotesMD, attBuf.String(), transcript,
		)

		payload, _ := json.Marshal(map[string]any{
			"model": resolved.UpstreamModel,
			"messages": []map[string]string{
				{"role": "system", "content": "You are an enterprise AI meeting analyst. Return strict JSON only."},
				{"role": "user", "content": userPrompt},
			},
			"temperature":     0.2,
			"response_format": map[string]string{"type": "json_object"},
		})

		endpoint := strings.TrimRight(resolved.Provider.BaseURL, "/") + "/chat/completions"
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return nil, nil
		}
		httpReq.Header.Set("Content-Type", "application/json")
		if resolved.APIKey != "" {
			httpReq.Header.Set("Authorization", "Bearer "+resolved.APIKey)
		}

		resp, err := client.Do(httpReq)
		if err != nil {
			return nil, nil
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, nil
		}

		var chatResp struct {
			Choices []struct {
				Message struct {
					Content string `json:"content"`
				} `json:"message"`
			} `json:"choices"`
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&chatResp); err != nil || len(chatResp.Choices) == 0 {
			return nil, nil
		}

		content := strings.TrimSpace(chatResp.Choices[0].Message.Content)
		content = strings.TrimPrefix(content, "```json")
		content = strings.TrimPrefix(content, "```")
		content = strings.TrimSuffix(content, "```")
		content = strings.TrimSpace(content)

		var parsed struct {
			EnhancedMD  string                `json:"enhanced_md"`
			Overview    string                `json:"overview"`
			KeyPoints   []string              `json:"key_points"`
			Decisions   []string              `json:"decisions"`
			Risks       []string              `json:"risks"`
			Chapters    []meetings.Chapter    `json:"chapters"`
			Keywords    []meetings.Keyword    `json:"keywords"`
			ActionItems []meetings.ActionItem `json:"action_items"`
		}
		if err := json.Unmarshal([]byte(content), &parsed); err != nil || strings.TrimSpace(parsed.EnhancedMD) == "" {
			return nil, nil
		}

		return &meetings.EnhanceOutput{
			EnhancedMD: parsed.EnhancedMD,
			Summary: meetings.SummaryData{
				Overview:    parsed.Overview,
				KeyPoints:   parsed.KeyPoints,
				Decisions:   parsed.Decisions,
				Risks:       parsed.Risks,
				TemplateKey: req.TemplateKey,
				EnhancedAt:  time.Now().UTC().Format(time.RFC3339),
			},
			Chapters:    parsed.Chapters,
			Keywords:    parsed.Keywords,
			ActionItems: parsed.ActionItems,
			TemplateKey: req.TemplateKey,
		}, nil
	})
}

// --- Unified Background Scheduler Supervisor ---

// BackgroundSupervisorDeps configures all periodic sweeps managed by StartBackgroundSupervisor.
type BackgroundSupervisorDeps struct {
	Workflows *workflows.Service
	Approvals *approvals.Service
	Meetings  *meetings.Service
	DevStudio *devstudio.Service

	WorkflowScheduleInterval time.Duration // default 15s
	WorkflowDigestInterval   time.Duration // default 30s
	ApprovalExpireInterval   time.Duration // default 30s
	MeetingPurgeInterval     time.Duration // default 5m
	ComputeReapInterval      time.Duration // default 30s

	Logger *slog.Logger
}

// StartBackgroundSupervisor launches graceful, cancellable, panic-recovered periodic tickers for:
//  1. Workflows due schedule claim & trigger (`ProcessDueSchedules`) + digest flush (`FlushDigests`)
//  2. Approvals expiration sweep (`ExpirePending`)
//  3. Meetings retention raw purge (`PurgeExpiredRaw`)
//  4. DevStudio expired compute node lease reaper (`ReapExpiredNodes`)
//
// Call the returned stop function during server shutdown to cancel all loops and wait cleanly.
func StartBackgroundSupervisor(ctx context.Context, deps BackgroundSupervisorDeps) func() {
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}

	schedInterval := deps.WorkflowScheduleInterval
	if schedInterval <= 0 {
		schedInterval = 15 * time.Second
	}
	digestInterval := deps.WorkflowDigestInterval
	if digestInterval <= 0 {
		digestInterval = 30 * time.Second
	}
	approvalInterval := deps.ApprovalExpireInterval
	if approvalInterval <= 0 {
		approvalInterval = 30 * time.Second
	}
	meetingInterval := deps.MeetingPurgeInterval
	if meetingInterval <= 0 {
		meetingInterval = 5 * time.Minute
	}
	reapInterval := deps.ComputeReapInterval
	if reapInterval <= 0 {
		reapInterval = 30 * time.Second
	}

	supCtx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup

	spawnLoop := func(name string, interval time.Duration, tickTimeout time.Duration, fn func(context.Context)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ticker := time.NewTicker(interval)
			defer ticker.Stop()

			runSafe := func() {
				defer func() {
					if r := recover(); r != nil {
						logger.Error("background supervisor panic recovered", "job", name, "panic", r)
					}
				}()
				tCtx, tCancel := context.WithTimeout(supCtx, tickTimeout)
				defer tCancel()
				fn(tCtx)
			}

			for {
				select {
				case <-supCtx.Done():
					return
				case <-ticker.C:
					runSafe()
				}
			}
		}()
	}

	if deps.Workflows != nil {
		wfSvc := deps.Workflows
		spawnLoop("workflows.schedules", schedInterval, 45*time.Second, func(tCtx context.Context) {
			if n, err := wfSvc.ProcessDueSchedules(tCtx, time.Now().UTC(), 20); err != nil {
				logger.Warn("workflows schedule sweep failed", "error", err)
			} else if n > 0 {
				logger.Info("workflows schedule sweep triggered runs", "count", n)
			}
		})
		spawnLoop("workflows.digests", digestInterval, 20*time.Second, func(tCtx context.Context) {
			if cards, err := wfSvc.FlushDigests(tCtx, true); err != nil {
				logger.Warn("workflows digest flush failed", "error", err)
			} else if len(cards) > 0 {
				logger.Info("workflows digest buffer flushed", "cards", len(cards))
			}
		})
	}

	if deps.Approvals != nil {
		approvalSvc := deps.Approvals
		spawnLoop("approvals.expire", approvalInterval, 20*time.Second, func(tCtx context.Context) {
			if n, err := approvalSvc.ExpirePending(tCtx); err != nil {
				logger.Warn("approvals expire sweep failed", "error", err)
			} else if n > 0 {
				logger.Info("expired pending approvals", "count", n)
			}
		})
	}

	if deps.Meetings != nil {
		meetingsSvc := deps.Meetings
		spawnLoop("meetings.purge_raw", meetingInterval, 60*time.Second, func(tCtx context.Context) {
			if res, err := meetingsSvc.PurgeExpiredRaw(tCtx, time.Now().UTC()); err != nil {
				logger.Warn("meetings raw retention purge failed", "error", err)
			} else if res != nil && res.PurgedCount > 0 {
				logger.Info("purged expired raw meetings", "purged", res.PurgedCount, "audio_deleted", res.AudioFilesDeleted)
			}
		})
	}

	if deps.DevStudio != nil {
		devSvc := deps.DevStudio
		spawnLoop("devstudio.reap_nodes", reapInterval, 20*time.Second, func(tCtx context.Context) {
			if n, err := devSvc.ReapExpiredNodes(tCtx); err != nil {
				logger.Warn("devstudio compute node reap failed", "error", err)
			} else if n > 0 {
				logger.Info("reaped expired compute nodes", "count", n)
			}
		})
	}

	var stopOnce sync.Once
	return func() {
		stopOnce.Do(func() {
			cancel()
			wg.Wait()
		})
	}
}
