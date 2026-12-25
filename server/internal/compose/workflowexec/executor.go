package workflowexec

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	maxWebhookResponseSnippetBytes = 4096
	defaultAgentPromptWaitTimeout  = 45 * time.Second
	maxAgentPromptWaitTimeout      = 180 * time.Second
)

// ErrScopeForbidden indicates a workflow step attempted to access a resource outside its org or space scope.
var ErrScopeForbidden = errors.New("workflows: cross-scope access forbidden")

// Deps supplies kernel and optional module services to BuildHardenedExecutor.
// Optional agentrooms/channels bridges are consumed exclusively through Layer 2 contracts
// (or discovered dynamically from Container when active), with zero compile-time module imports.
type Deps struct {
	Approvals            *approvals.Service
	Tables               *tables.Store
	Conversations        *conversations.Service
	AgentProfiles        contracts.AgentProfileReader
	ChannelCards         contracts.IMChannelCardPoster
	Container            *extruntime.Container
	KBSearch             *kb.SearchService
	EventBus             drivers.EventBus
	PublicURL            string
	AllowPrivateWebhooks bool
}

func (d Deps) resolveAgentProfiles() contracts.AgentProfileReader {
	if d.AgentProfiles != nil {
		return d.AgentProfiles
	}
	if d.Container != nil {
		if r, ok := extruntime.LookupOne(d.Container, extruntime.CapAgentProfileReader); ok {
			return r
		}
	}
	return nil
}

func (d Deps) resolveChannelCards() contracts.IMChannelCardPoster {
	if d.ChannelCards != nil {
		return d.ChannelCards
	}
	if d.Container != nil {
		if p, ok := extruntime.LookupOne(d.Container, extruntime.CapIMChannelCardPoster); ok {
			return p
		}
	}
	return nil
}

// BuildHardenedExecutor constructs a production-hardened workflows.ActionExecutor
// (and workflows.KBSearchExecutor) with SSRF-hardened webhooks, bounded agent prompt waiting,
// space-scoped KB search, and kernel approval/table/notify actions.
func BuildHardenedExecutor(deps Deps) workflows.ActionExecutor {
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
			var targetTable tables.Table
			if tableID != "" {
				tws, err := deps.Tables.GetTableWithSchema(tCtx, tableID)
				if err != nil {
					return nil, fmt.Errorf("workflows table_upsert: load table %q: %w", tableID, err)
				}
				targetTable = tws.Table
			} else if strings.TrimSpace(cfg.TableSlug) != "" {
				spaceRef := strings.TrimSpace(sc.SpaceID)
				if spaceRef == "" {
					spaceRef = strings.TrimSpace(sc.SpaceSlug)
				}
				tws, err := deps.Tables.GetTableBySlug(tCtx, spaceRef, strings.TrimSpace(cfg.TableSlug))
				if err != nil {
					return nil, fmt.Errorf("workflows table_upsert: resolve table %q: %w", cfg.TableSlug, err)
				}
				tableID = tws.Table.ID
				targetTable = tws.Table
			}
			if tableID == "" {
				return nil, fmt.Errorf("workflows table_upsert: table_id or table_slug is required")
			}
			expectedOrg := strings.TrimSpace(sc.OrgID)
			if expectedOrg == "" || targetTable.OrgID != expectedOrg {
				return nil, fmt.Errorf("workflows table_upsert: %w: table %q does not belong to workflow org", ErrScopeForbidden, tableID)
			}
			expectedSpace := strings.TrimSpace(sc.SpaceID)
			if expectedSpace != "" && targetTable.SpaceID != expectedSpace {
				return nil, fmt.Errorf("workflows table_upsert: %w: table %q does not belong to workflow space", ErrScopeForbidden, tableID)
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
			channelResults := make([]contracts.ExternalChannelDeliveryResult, 0)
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

			channelPoster := deps.resolveChannelCards()
			if channelPoster != nil && (len(targetSlugs) > 0 || cfg.BroadcastChannel) {
				card := &extsdk.AbstractCardIR{
					CardID:       fmt.Sprintf("wf-%s-%d", sc.RunID, sc.StepIndex),
					Title:        title,
					Summary:      body,
					FallbackText: fmt.Sprintf("[%s] %s", title, body),
					FallbackURL:  deps.PublicURL,
				}
				if len(targetSlugs) > 0 {
					for _, slug := range targetSlugs {
						res, sErr := channelPoster.SendCardToChannel(nCtx, sc.OrgID, slug, strings.TrimSpace(cfg.ThreadKey), card)
						if sErr != nil {
							res = contracts.ExternalChannelDeliveryResult{Slug: slug, OK: false, Error: sErr.Error()}
						}
						if res.OK {
							channelsDelivered++
						}
						channelResults = append(channelResults, res)
					}
				} else if cfg.BroadcastChannel {
					if results, bErr := channelPoster.BroadcastApprovalCard(nCtx, card); bErr == nil {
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

			if profileID != "" {
				if profileReader := deps.resolveAgentProfiles(); profileReader != nil {
					if prof, pErr := profileReader.GetProfile(pCtx, sc.OrgID, profileID); pErr == nil && prof != nil {
						profileName = prof.Name
						if engine == "" && strings.TrimSpace(prof.Engine) != "" {
							engine = strings.TrimSpace(prof.Engine)
						}
						if modelAlias == "" && strings.TrimSpace(prof.ModelAlias) != "" {
							modelAlias = strings.TrimSpace(prof.ModelAlias)
						}
						if computeNodeSlug == "" {
							computeNodeSlug = strings.TrimSpace(prof.TargetNodeSlug)
						}
						if strings.TrimSpace(prof.PersonaMD) != "" {
							prompt = fmt.Sprintf("[AI 员工角色设定 · %s]\n%s\n\n---\n%s", prof.Name, strings.TrimSpace(prof.PersonaMD), prompt)
						}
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
			} else {
				conv, err := deps.Conversations.GetConversation(pCtx, convID)
				if err != nil {
					return nil, fmt.Errorf("workflows agent_prompt: load conversation %q: %w", convID, err)
				}
				expectedOrg := strings.TrimSpace(sc.OrgID)
				if expectedOrg == "" || conv.OrgID != expectedOrg {
					return nil, fmt.Errorf("workflows agent_prompt: %w: conversation %q does not belong to workflow org", ErrScopeForbidden, convID)
				}
				expectedSpace := strings.TrimSpace(sc.SpaceID)
				convSpace := strings.TrimSpace(conv.SpaceID)
				if expectedSpace != "" && convSpace != expectedSpace {
					return nil, fmt.Errorf("workflows agent_prompt: %w: conversation %q does not belong to workflow space", ErrScopeForbidden, convID)
				}
				if expectedSpace == "" && convSpace != "" {
					return nil, fmt.Errorf("workflows agent_prompt: %w: unscoped workflow cannot target space-scoped conversation %q", ErrScopeForbidden, convID)
				}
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
				if msgs[i].SenderType == "agent" && strings.TrimSpace(msgs[i].ContentMD) != "" &&
					(runID == "" || msgs[i].RunID == "" || msgs[i].RunID == runID) {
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
			if ctx.Err() == nil {
				finalCtx, finalCancel := context.WithTimeout(context.Background(), 2*time.Second)
				if msgs, err := convSvc.ListMessages(finalCtx, convID, afterSeq, 20); err == nil {
					for i := len(msgs) - 1; i >= 0; i-- {
						if msgs[i].SenderType == "agent" && strings.TrimSpace(msgs[i].ContentMD) != "" &&
							(runID == "" || msgs[i].RunID == "" || msgs[i].RunID == runID) {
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

func webhookNetsecPolicy(allowPrivate bool) netsec.Policy {
	return netsec.Policy{
		AllowPrivateLocal: allowPrivate,
		DisableProxy:      true,
		DialTimeout:       5 * time.Second,
		KeepAlive:         30 * time.Second,
	}
}

func validateWebhookURL(ctx context.Context, rawURL string, allowPrivate bool) (*url.URL, error) {
	policy := webhookNetsecPolicy(allowPrivate)
	u, err := policy.ValidateURL(rawURL)
	if err != nil {
		return nil, fmt.Errorf("workflows http_webhook: %w", err)
	}
	if allowPrivate {
		return u, nil
	}
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(u.Hostname()), "."))
	if strings.HasSuffix(host, ".internal") {
		return nil, fmt.Errorf("workflows http_webhook: private/local hostname %q is blocked by SSRF policy", host)
	}
	if _, ok := netsec.ParseIPOrObfuscated(host); ok {
		return u, nil
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupNetIP(lookupCtx, "ip", host)
	if err != nil {
		return nil, fmt.Errorf("workflows http_webhook: DNS resolution failed for %q: %w", host, err)
	}
	if len(addrs) == 0 {
		return nil, fmt.Errorf("workflows http_webhook: DNS returned no addresses for %q", host)
	}
	for _, addr := range addrs {
		if err := policy.ValidateAddr(addr); err != nil {
			return nil, fmt.Errorf("workflows http_webhook: resolved IP %s for %q blocked by SSRF policy: %w", addr.Unmap(), host, err)
		}
	}
	return u, nil
}

func newHardenedWebhookClient(allowPrivate bool) *http.Client {
	transport := netsec.NewSafeTransport(webhookNetsecPolicy(allowPrivate))
	transport.MaxIdleConns = 16
	transport.IdleConnTimeout = 30 * time.Second
	transport.TLSHandshakeTimeout = 5 * time.Second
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
