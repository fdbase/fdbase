package workflows

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
)

const (
	// WebhookTokenPrefix prefixes high-entropy inbound workflow webhook URL tokens.
	WebhookTokenPrefix = "whk_"
	// WebhookSecretPrefix prefixes HMAC-SHA256 signing secrets for inbound workflow webhooks.
	WebhookSecretPrefix = "whsec_"
	// DefaultWebhookReplayWindowSec is the ±5m default replay tolerance for X-FDBase-Timestamp.
	DefaultWebhookReplayWindowSec = 300

	plaintextSecretPrefix = "plain:"
)

// Additional sentinel errors for webhook auth & run replay.
var (
	ErrWebhookUnauthorized = errors.New("workflows: webhook signature verification failed")
	ErrWebhookReplay       = errors.New("workflows: webhook timestamp outside allowed replay window")
	ErrRunNotRetryable     = errors.New("workflows: run is not in a retryable failed state")
)

// RotateWebhookResult returns the newly generated inbound webhook token and one-time plaintext signing secret.
type RotateWebhookResult struct {
	WorkflowID       string `json:"workflow_id"`
	WebhookToken     string `json:"webhook_token"`
	WebhookSecret    string `json:"webhook_secret"`
	WebhookPath      string `json:"webhook_path"`
	SignatureHeader  string `json:"signature_header"`
	TimestampHeader  string `json:"timestamp_header"`
	DeliveryIDHeader string `json:"delivery_id_header"`
}

// DryRunInput controls dry-run execution of a saved workflow.
type DryRunInput struct {
	TriggerEvent json.RawMessage `json:"trigger_event,omitempty"`
	Steps        []WorkflowStep  `json:"steps,omitempty"`
}

// DryRunDraftInput allows dry-running an unsaved workflow definition directly inside the builder.
type DryRunDraftInput struct {
	OrgID        string          `json:"org_id,omitempty"`
	SpaceID      string          `json:"space_id,omitempty"`
	SpaceSlug    string          `json:"space_slug,omitempty"`
	Name         string          `json:"name,omitempty"`
	TriggerType  string          `json:"trigger_type,omitempty"`
	TriggerEvent json.RawMessage `json:"trigger_event,omitempty"`
	Steps        []WorkflowStep  `json:"steps"`
}

// RetryRunInput controls resuming a failed run from its failed step (or an explicit step index).
type RetryRunInput struct {
	FromStepIndex *int            `json:"from_step_index,omitempty"`
	TriggerEvent  json.RawMessage `json:"trigger_event,omitempty"`
}

// WebhookTriggerInput carries an inbound HTTP webhook request for verification and dispatch.
type WebhookTriggerInput struct {
	Token           string
	TimestampHeader string
	SignatureHeader string
	DeliveryID      string
	RawBody         []byte
}

// SetVault attaches a platform crypto.Vault for encrypting/decrypting workflow webhook signing secrets.
func (s *Service) SetVault(v *crypto.Vault) {
	if s == nil {
		return
	}
	s.vault = v
}

func (s *Service) encryptWebhookSecret(wfID, secret string) (string, error) {
	if strings.TrimSpace(secret) == "" {
		return "", nil
	}
	if s.vault != nil {
		return s.vault.EncryptSecret([]byte(secret), crypto.RowAAD("workflows", wfID, "webhook_secret_enc"))
	}
	return plaintextSecretPrefix + secret, nil
}

func (s *Service) decryptWebhookSecret(wfID, stored string) (string, error) {
	stored = strings.TrimSpace(stored)
	if stored == "" {
		return "", nil
	}
	if strings.HasPrefix(stored, plaintextSecretPrefix) {
		return strings.TrimPrefix(stored, plaintextSecretPrefix), nil
	}
	if s.vault == nil {
		return "", fmt.Errorf("workflows: crypto vault unavailable to decrypt webhook secret")
	}
	plain, err := s.vault.DecryptSecret(stored, crypto.RowAAD("workflows", wfID, "webhook_secret_enc"))
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

func randomHexToken(prefix string, byteLen int) (string, error) {
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(buf), nil
}

// ComputeWebhookSignature returns the canonical `v1=<hex>` HMAC-SHA256 signature for `<timestamp>.<body>`.
func ComputeWebhookSignature(secret, timestamp string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(timestamp))
	_, _ = mac.Write([]byte("."))
	_, _ = mac.Write(body)
	return "v1=" + hex.EncodeToString(mac.Sum(nil))
}

// RotateWebhook generates a fresh inbound webhook token and signing secret for workflowID.
func (s *Service) RotateWebhook(ctx context.Context, workflowID string) (RotateWebhookResult, error) {
	if s == nil || s.pool == nil {
		return RotateWebhookResult{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	workflowID = strings.TrimSpace(workflowID)
	if _, err := uuid.Parse(workflowID); err != nil {
		return RotateWebhookResult{}, fmt.Errorf("%w: invalid workflow id %q", ErrInvalidInput, workflowID)
	}
	if _, err := s.GetWorkflow(ctx, workflowID); err != nil {
		return RotateWebhookResult{}, err
	}

	token, err := randomHexToken(WebhookTokenPrefix, 18)
	if err != nil {
		return RotateWebhookResult{}, fmt.Errorf("workflows: generate webhook token: %w", err)
	}
	secret, err := randomHexToken(WebhookSecretPrefix, 24)
	if err != nil {
		return RotateWebhookResult{}, fmt.Errorf("workflows: generate webhook secret: %w", err)
	}
	secretEnc, err := s.encryptWebhookSecret(workflowID, secret)
	if err != nil {
		return RotateWebhookResult{}, fmt.Errorf("workflows: encrypt webhook secret: %w", err)
	}

	tag, err := s.pool.Exec(ctx, `
		UPDATE workflows
		SET webhook_token = $2,
		    webhook_secret_enc = $3,
		    version = version + 1,
		    updated_at = now()
		WHERE id = $1::uuid
	`, workflowID, token, secretEnc)
	if err != nil {
		return RotateWebhookResult{}, fmt.Errorf("workflows: rotate webhook: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return RotateWebhookResult{}, ErrNotFound
	}

	return RotateWebhookResult{
		WorkflowID:       workflowID,
		WebhookToken:     token,
		WebhookSecret:    secret,
		WebhookPath:      "/api/v1/webhooks/workflows/" + token,
		SignatureHeader:  "X-FDBase-Signature",
		TimestampHeader:  "X-FDBase-Timestamp",
		DeliveryIDHeader: "X-FDBase-Delivery-Id",
	}, nil
}

// TriggerByWebhook validates an inbound webhook token + HMAC-SHA256 signature + replay window
// and executes the targeted workflow with the decoded JSON payload as trigger_event.
func (s *Service) TriggerByWebhook(ctx context.Context, in WebhookTriggerInput) (Workflow, WorkflowRunWithNodes, error) {
	if s == nil || s.pool == nil {
		return Workflow{}, WorkflowRunWithNodes{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	token := strings.TrimSpace(in.Token)
	if token == "" {
		return Workflow{}, WorkflowRunWithNodes{}, fmt.Errorf("%w: webhook token is required", ErrInvalidInput)
	}

	var wfID, secretEnc string
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, webhook_secret_enc
		FROM workflows
		WHERE webhook_token = $1
	`, token).Scan(&wfID, &secretEnc); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Workflow{}, WorkflowRunWithNodes{}, ErrNotFound
		}
		return Workflow{}, WorkflowRunWithNodes{}, fmt.Errorf("workflows: lookup webhook token: %w", err)
	}

	wf, err := s.GetWorkflow(ctx, wfID)
	if err != nil {
		return Workflow{}, WorkflowRunWithNodes{}, err
	}
	if !wf.Enabled {
		return wf, WorkflowRunWithNodes{}, ErrWorkflowDisabled
	}

	requireSig := true
	replayWindowSec := DefaultWebhookReplayWindowSec
	if len(wf.TriggerConfig) > 0 {
		var cfg struct {
			RequireSignature *bool `json:"require_signature"`
			ReplayWindowSec  int   `json:"replay_window_sec"`
		}
		if json.Unmarshal(wf.TriggerConfig, &cfg) == nil {
			if cfg.RequireSignature != nil {
				requireSig = *cfg.RequireSignature
			}
			if cfg.ReplayWindowSec > 0 && cfg.ReplayWindowSec <= 3600 {
				replayWindowSec = cfg.ReplayWindowSec
			}
		}
	}

	secret, decErr := s.decryptWebhookSecret(wf.ID, secretEnc)
	if decErr != nil {
		return wf, WorkflowRunWithNodes{}, fmt.Errorf("%w: %v", ErrWebhookUnauthorized, decErr)
	}

	if secret != "" && (requireSig || strings.TrimSpace(in.SignatureHeader) != "") {
		tsRaw := strings.TrimSpace(in.TimestampHeader)
		sigRaw := strings.TrimSpace(in.SignatureHeader)
		if tsRaw == "" || sigRaw == "" {
			return wf, WorkflowRunWithNodes{}, fmt.Errorf("%w: missing X-FDBase-Timestamp or X-FDBase-Signature header", ErrWebhookUnauthorized)
		}
		tsInt, err := strconv.ParseInt(tsRaw, 10, 64)
		if err != nil {
			return wf, WorkflowRunWithNodes{}, fmt.Errorf("%w: invalid timestamp header", ErrWebhookUnauthorized)
		}
		skew := math.Abs(float64(s.now().Unix() - tsInt))
		if skew > float64(replayWindowSec) {
			return wf, WorkflowRunWithNodes{}, fmt.Errorf("%w: timestamp skew %.0fs exceeds %ds", ErrWebhookReplay, skew, replayWindowSec)
		}
		expected := ComputeWebhookSignature(secret, tsRaw, in.RawBody)
		if !hmac.Equal([]byte(sigRaw), []byte(expected)) {
			// Also accept bare hex without v1= prefix if caller omitted it.
			bareExpected := strings.TrimPrefix(expected, "v1=")
			if !hmac.Equal([]byte(sigRaw), []byte(bareExpected)) {
				return wf, WorkflowRunWithNodes{}, fmt.Errorf("%w: signature mismatch", ErrWebhookUnauthorized)
			}
		}
	}

	var triggerEvent json.RawMessage
	trimmed := strings.TrimSpace(string(in.RawBody))
	if trimmed == "" {
		triggerEvent = json.RawMessage(`{}`)
	} else if json.Valid(in.RawBody) {
		triggerEvent = json.RawMessage(trimmed)
	} else {
		wrapped, _ := json.Marshal(map[string]any{"raw_body": trimmed})
		triggerEvent = wrapped
	}

	dedupeKey := strings.TrimSpace(in.DeliveryID)
	if dedupeKey != "" {
		dedupeKey = "wh:" + dedupeKey
	}

	run, err := s.TriggerRun(ctx, wf.ID, TriggerRunInput{
		Depth:        0,
		DedupeKey:    dedupeKey,
		TriggerEvent: triggerEvent,
	})
	return wf, run, err
}

// DryRunWorkflow simulates a saved workflow end-to-end without performing side effects,
// recording an auditable run with is_dry_run=true and step-by-step interpolated input/output traces.
func (s *Service) DryRunWorkflow(ctx context.Context, workflowID string, in DryRunInput) (WorkflowRunWithNodes, error) {
	if s == nil || s.pool == nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	wf, err := s.GetWorkflow(ctx, workflowID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	if len(in.Steps) > 0 {
		if err := validateSteps(in.Steps); err != nil {
			return WorkflowRunWithNodes{}, err
		}
		wf.Steps = in.Steps
	}
	triggerEvent, err := normalizeJSONObject("trigger_event", in.TriggerEvent)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	run, err := s.insertWorkflowRunEx(ctx, wf, RunStatusRunning, 0, "", triggerEvent, false, true, "")
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	return s.executeFromStepEx(ctx, wf, run, 0, make(map[string]json.RawMessage), true)
}

// DryRunDraft simulates an unsaved workflow draft in memory (no DB mutations, no external side effects).
func (s *Service) DryRunDraft(ctx context.Context, in DryRunDraftInput) (WorkflowRunWithNodes, error) {
	if s == nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: workflows service is nil", ErrInvalidInput)
	}
	if err := validateSteps(in.Steps); err != nil {
		return WorkflowRunWithNodes{}, err
	}
	triggerEvent, err := normalizeJSONObject("trigger_event", in.TriggerEvent)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = "Draft Workflow"
	}
	now := s.now()
	runID := "dryrun-" + uuid.NewString()
	wf := Workflow{
		ID:                    "draft",
		OrgID:                 in.OrgID,
		SpaceID:               in.SpaceID,
		SpaceSlug:             in.SpaceSlug,
		Name:                  name,
		RunAsServicePrincipal: true,
		TriggerType:           in.TriggerType,
		Steps:                 in.Steps,
	}
	outputs := make(map[string]json.RawMessage)
	nodes := make([]WorkflowNodeRun, 0, len(wf.Steps))
	finalStatus := RunStatusSucceeded
	finalErr := ""
	curStep := 0

	for i := 0; i < len(wf.Steps); i++ {
		curStep = i
		step := wf.Steps[i]
		stepStart := s.now()
		rawCfg, err := normalizeJSONObject("step.config", step.Config)
		if err != nil {
			finalStatus = RunStatusFailed
			finalErr = err.Error()
			break
		}
		sc := StepContext{
			OrgID:                 wf.OrgID,
			SpaceID:               wf.SpaceID,
			SpaceSlug:             wf.SpaceSlug,
			WorkflowID:            wf.ID,
			WorkflowName:          wf.Name,
			RunID:                 runID,
			StepIndex:             i,
			StepID:                step.ID,
			StepName:              step.Name,
			RunAsServicePrincipal: wf.RunAsServicePrincipal,
			Depth:                 0,
			TriggerEvent:          triggerEvent,
			PreviousOutputs:       cloneOutputsMap(outputs),
		}
		stepCfg := InterpolateStepConfig(rawCfg, sc)

		if step.Type == StepTypeCondition {
			condRes, condErr := evaluateConditionStep(stepCfg)
			fin := s.now()
			if condErr != nil {
				nodes = append(nodes, WorkflowNodeRun{
					ID: uuid.NewString(), RunID: runID, StepIndex: i, StepType: step.Type,
					Status: NodeStatusFailed, InputJSON: stepCfg, OutputJSON: json.RawMessage(`{}`),
					Attempt: 1, Error: condErr.Error(), StartedAt: stepStart, FinishedAt: &fin,
				})
				finalStatus = RunStatusFailed
				finalErr = condErr.Error()
				break
			}
			outputs[stepOutputKey(step, i)] = condRes.Output
			if !condRes.Matched && condRes.OnFalse == "fail" {
				failMsg := condRes.FailMessage
				if failMsg == "" {
					failMsg = fmt.Sprintf("condition step %d evaluated to false", i)
				}
				nodes = append(nodes, WorkflowNodeRun{
					ID: uuid.NewString(), RunID: runID, StepIndex: i, StepType: step.Type,
					Status: NodeStatusFailed, InputJSON: stepCfg, OutputJSON: condRes.Output,
					Attempt: 1, Error: failMsg, StartedAt: stepStart, FinishedAt: &fin,
				})
				finalStatus = RunStatusFailed
				finalErr = failMsg
				break
			}
			nodes = append(nodes, WorkflowNodeRun{
				ID: uuid.NewString(), RunID: runID, StepIndex: i, StepType: step.Type,
				Status: NodeStatusSucceeded, InputJSON: stepCfg, OutputJSON: condRes.Output,
				Attempt: 1, StartedAt: stepStart, FinishedAt: &fin,
			})
			if !condRes.Matched {
				appendSkipped := func(idx int, reason string) {
					skipOut, _ := json.Marshal(map[string]any{"skipped": true, "reason": reason, "dry_run": true})
					tNow := s.now()
					nodes = append(nodes, WorkflowNodeRun{
						ID: uuid.NewString(), RunID: runID, StepIndex: idx, StepType: wf.Steps[idx].Type,
						Status: NodeStatusSkipped, InputJSON: json.RawMessage(`{}`), OutputJSON: skipOut,
						Attempt: 1, StartedAt: tNow, FinishedAt: &tNow,
					})
				}
				switch condRes.OnFalse {
				case "stop":
					for skipIdx := i + 1; skipIdx < len(wf.Steps); skipIdx++ {
						appendSkipped(skipIdx, "condition evaluated to false (stop)")
					}
					i = len(wf.Steps)
				case "skip_next":
					if i+1 < len(wf.Steps) {
						appendSkipped(i+1, "condition evaluated to false (skip_next)")
						i++
					}
				case "jump":
					targetIdx := findStepIndexByID(wf.Steps, i+1, condRes.JumpToStepID)
					if targetIdx < 0 {
						for skipIdx := i + 1; skipIdx < len(wf.Steps); skipIdx++ {
							appendSkipped(skipIdx, "condition jump target not found; skipped remaining")
						}
						i = len(wf.Steps)
					} else {
						for skipIdx := i + 1; skipIdx < targetIdx; skipIdx++ {
							appendSkipped(skipIdx, fmt.Sprintf("condition jumped to %s", condRes.JumpToStepID))
						}
						i = targetIdx - 1
					}
				}
			}
			continue
		}

		out, simErr := s.simulateStepDryRun(ctx, sc, step, stepCfg)
		fin := s.now()
		if simErr != nil {
			nodes = append(nodes, WorkflowNodeRun{
				ID: uuid.NewString(), RunID: runID, StepIndex: i, StepType: step.Type,
				Status: NodeStatusFailed, InputJSON: stepCfg, OutputJSON: json.RawMessage(`{}`),
				Attempt: 1, Error: simErr.Error(), StartedAt: stepStart, FinishedAt: &fin,
			})
			finalStatus = RunStatusFailed
			finalErr = simErr.Error()
			break
		}
		outputs[stepOutputKey(step, i)] = out
		nodes = append(nodes, WorkflowNodeRun{
			ID: uuid.NewString(), RunID: runID, StepIndex: i, StepType: step.Type,
			Status: NodeStatusSucceeded, InputJSON: stepCfg, OutputJSON: out,
			Attempt: 1, StartedAt: stepStart, FinishedAt: &fin,
		})
	}

	finishedAt := s.now()
	if finalStatus == RunStatusSucceeded {
		curStep = len(wf.Steps)
	}
	return WorkflowRunWithNodes{
		WorkflowRun: WorkflowRun{
			ID:               runID,
			WorkflowID:       wf.ID,
			OrgID:            wf.OrgID,
			SpaceID:          wf.SpaceID,
			Status:           finalStatus,
			CurrentStepIndex: curStep,
			IsDryRun:         true,
			TriggerEvent:     triggerEvent,
			ContextJSON:      marshalOutputsMap(outputs),
			Error:            finalErr,
			StartedAt:        now,
			FinishedAt:       &finishedAt,
			UpdatedAt:        finishedAt,
		},
		Nodes: nodes,
	}, nil
}

func (s *Service) simulateStepDryRun(ctx context.Context, sc StepContext, step WorkflowStep, stepCfg json.RawMessage) (json.RawMessage, error) {
	switch step.Type {
	case StepTypeKBSearch:
		if s.pool != nil && strings.TrimSpace(sc.SpaceID) != "" {
			if out, err := s.executeKBSearchStep(ctx, sc, stepCfg); err == nil {
				var m map[string]any
				if json.Unmarshal(out, &m) == nil && m != nil {
					m["dry_run"] = true
					b, _ := json.Marshal(m)
					return b, nil
				}
				return out, nil
			}
		}
		return json.Marshal(map[string]any{
			"dry_run": true,
			"mode":    "simulated",
			"count":   1,
			"hits":    []map[string]any{{"source_uri": "fdb://space/doc/sample.md", "snippet": "Dry-run preview hit"}},
			"summary": "[Dry-Run] Simulated knowledge search summary",
		})
	case StepTypeAgentPrompt:
		var cfg struct {
			Prompt string `json:"prompt"`
		}
		_ = json.Unmarshal(stepCfg, &cfg)
		preview := strings.TrimSpace(cfg.Prompt)
		if len(preview) > 220 {
			preview = preview[:220] + "..."
		}
		return json.Marshal(map[string]any{
			"dry_run":          true,
			"simulated":        true,
			"assistant_output": fmt.Sprintf("[Dry-Run 模拟 AI 输出] 已校验提示词插值：%s", preview),
			"prompt_preview":   preview,
		})
	case StepTypeNotify:
		var cfg map[string]any
		_ = json.Unmarshal(stepCfg, &cfg)
		return json.Marshal(map[string]any{
			"dry_run":   true,
			"simulated": true,
			"delivered": false,
			"would_send": cfg,
		})
	case StepTypeHTTPWebhook:
		var cfg map[string]any
		_ = json.Unmarshal(stepCfg, &cfg)
		return json.Marshal(map[string]any{
			"dry_run":       true,
			"simulated":     true,
			"dispatched":    false,
			"would_request": cfg,
		})
	case StepTypeTableUpsert:
		var cfg map[string]any
		_ = json.Unmarshal(stepCfg, &cfg)
		return json.Marshal(map[string]any{
			"dry_run":      true,
			"simulated":    true,
			"upserted":     false,
			"would_upsert": cfg,
		})
	case StepTypeApprovalGate:
		var cfg map[string]any
		_ = json.Unmarshal(stepCfg, &cfg)
		return json.Marshal(map[string]any{
			"dry_run":        true,
			"simulated":      true,
			"approval_id":    "dryrun-approval-preview",
			"status":         "simulated_approved",
			"would_request":  cfg,
		})
	default:
		return nil, fmt.Errorf("unsupported step type %q", step.Type)
	}
}

// RetryRun creates a child execution run starting from the failed step (or fromStepIndex) of a prior run,
// preserving the original trigger_event and all upstream step outputs in context_json.
func (s *Service) RetryRun(ctx context.Context, orgID, runID string, in RetryRunInput) (WorkflowRunWithNodes, error) {
	if s == nil || s.pool == nil {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: database pool is not configured", ErrInvalidInput)
	}
	prevRun, err := s.GetRunWithNodesForOrg(ctx, orgID, runID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}
	if prevRun.Status != RunStatusFailed {
		return WorkflowRunWithNodes{}, fmt.Errorf("%w: current status is %s", ErrRunNotRetryable, prevRun.Status)
	}

	wf, err := s.GetWorkflow(ctx, prevRun.WorkflowID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	startStep := prevRun.CurrentStepIndex
	if in.FromStepIndex != nil {
		startStep = *in.FromStepIndex
	}
	if startStep < 0 {
		startStep = 0
	}
	if startStep >= len(wf.Steps) && len(wf.Steps) > 0 {
		startStep = len(wf.Steps) - 1
	}

	triggerEvent := prevRun.TriggerEvent
	if len(in.TriggerEvent) > 0 {
		triggerEvent, err = normalizeJSONObject("trigger_event", in.TriggerEvent)
		if err != nil {
			return WorkflowRunWithNodes{}, err
		}
	}

	// Preserve upstream step outputs prior to startStep.
	prevOutputs := unmarshalOutputsMap(prevRun.ContextJSON)
	seedOutputs := make(map[string]json.RawMessage)
	for i := 0; i < startStep && i < len(wf.Steps); i++ {
		k := stepOutputKey(wf.Steps[i], i)
		if v, ok := prevOutputs[k]; ok {
			seedOutputs[k] = v
		}
	}

	newRun, err := s.insertWorkflowRunEx(ctx, wf, RunStatusRunning, prevRun.Depth, "", triggerEvent, false, false, prevRun.ID)
	if err != nil {
		return WorkflowRunWithNodes{}, err
	}

	// Record upstream skipped/reused markers so the trace clearly shows resumed steps.
	for i := 0; i < startStep && i < len(wf.Steps); i++ {
		k := stepOutputKey(wf.Steps[i], i)
		reusedPayload, _ := json.Marshal(map[string]any{
			"reused_from_run_id": prevRun.ID,
			"step_key":           k,
			"reused":             true,
		})
		_, _ = s.pool.Exec(ctx, `
			INSERT INTO workflow_node_runs (run_id, step_index, step_type, status, input_json, output_json, attempt, finished_at)
			VALUES ($1::uuid, $2, $3, 'skipped', '{}'::jsonb, $4::jsonb, 1, now())
		`, newRun.ID, i, wf.Steps[i].Type, string(reusedPayload))
	}

	ctxBytes := marshalOutputsMap(seedOutputs)
	_, _ = s.pool.Exec(ctx, `
		UPDATE workflow_runs SET context_json = $2::jsonb, current_step_index = $3, updated_at = now()
		WHERE id = $1::uuid
	`, newRun.ID, string(ctxBytes), startStep)
	newRun.ContextJSON = ctxBytes
	newRun.CurrentStepIndex = startStep

	s.publishRunEvent(ctx, "ext.workflows.run.started", wf, newRun)
	return s.executeFromStepEx(ctx, wf, newRun, startStep, seedOutputs, false)
}

// matchTriggerFilters evaluates optional field-level trigger_config.match predicates against an incoming domain event.
// Supported filters: table_slug, path_prefix, plus arbitrary exact-match scalar fields inside trigger_config.match.
func matchTriggerFilters(triggerConfig, eventData json.RawMessage) bool {
	if len(triggerConfig) == 0 {
		return true
	}
	var cfg map[string]any
	if err := json.Unmarshal(triggerConfig, &cfg); err != nil || len(cfg) == 0 {
		return true
	}

	matchMap, _ := cfg["match"].(map[string]any)
	// Also support top-level shorthand keys table_slug / path_prefix in trigger_config.
	tableSlugFilter := strings.TrimSpace(fmt.Sprint(cfg["table_slug"]))
	if cfg["table_slug"] == nil {
		tableSlugFilter = ""
	}
	pathPrefixFilter := strings.TrimSpace(fmt.Sprint(cfg["path_prefix"]))
	if cfg["path_prefix"] == nil {
		pathPrefixFilter = ""
	}

	if len(matchMap) == 0 && tableSlugFilter == "" && pathPrefixFilter == "" {
		return true
	}

	var data map[string]any
	if len(eventData) > 0 {
		_ = json.Unmarshal(eventData, &data)
	}
	if data == nil {
		data = map[string]any{}
	}

	checkTable := func(expected string) bool {
		if expected == "" {
			return true
		}
		actual, _ := data["table_slug"].(string)
		if strings.EqualFold(strings.TrimSpace(actual), expected) {
			return true
		}
		if tid, _ := data["table_id"].(string); strings.EqualFold(strings.TrimSpace(tid), expected) {
			return true
		}
		return false
	}
	checkPathPrefix := func(prefix string) bool {
		if prefix == "" {
			return true
		}
		actual, _ := data["path"].(string)
		if actual == "" {
			actual, _ = data["source_uri"].(string)
		}
		return strings.HasPrefix(strings.TrimPrefix(strings.TrimSpace(actual), "/"), strings.TrimPrefix(prefix, "/"))
	}

	if !checkTable(tableSlugFilter) || !checkPathPrefix(pathPrefixFilter) {
		return false
	}

	for k, expectedRaw := range matchMap {
		expectedStr := strings.TrimSpace(stringifyTemplateValue(expectedRaw))
		if expectedStr == "" {
			continue
		}
		switch k {
		case "table_slug":
			if !checkTable(expectedStr) {
				return false
			}
		case "path_prefix":
			if !checkPathPrefix(expectedStr) {
				return false
			}
		default:
			val, ok := resolveTemplatePath(data, k)
			if !ok {
				return false
			}
			if !strings.EqualFold(strings.TrimSpace(stringifyTemplateValue(val)), expectedStr) {
				return false
			}
		}
	}
	return true
}
