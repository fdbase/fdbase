package workflows

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"strconv"
	"strings"
	"time"
)

type rowScanner interface {
	Scan(dest ...any) error
}

func scanWorkflowRow(row rowScanner) (Workflow, error) {
	var (
		wf            Workflow
		rawTrig       []byte
		rawSteps      []byte
		rawGraph      []byte
		rawToolSchema []byte
		schedID       string
		schedCron     string
		schedTZ       string
		schedCC       string
		schedWD       bool
		schedMis      string
		schedNext     *time.Time
		schedLast     *time.Time
		schedEn       bool
		schedCrAt     *time.Time
		schedUpAt     *time.Time
		lrID          string
		lrStatus      string
		lrStepIdx     int
		lrWaitApvID   string
		lrErr         string
		lrStartAt     *time.Time
		lrFinishAt    *time.Time
		lrUpdAt       *time.Time
	)
	if err := row.Scan(
		&wf.ID, &wf.OrgID, &wf.SpaceID, &wf.SpaceSlug,
		&wf.Name, &wf.Description, &wf.RunAsServicePrincipal,
		&wf.TriggerType, &rawTrig, &rawSteps,
		&wf.SchemaVersion, &rawGraph, &wf.PublishedAsTool, &rawToolSchema,
		&wf.Enabled, &wf.Version,
		&wf.WebhookToken, &wf.HasWebhookSecret,
		&wf.CreatedAt, &wf.UpdatedAt,
		&schedID, &schedCron, &schedTZ,
		&schedCC, &schedWD,
		&schedMis, &schedNext, &schedLast,
		&schedEn, &schedCrAt, &schedUpAt,
		&lrID, &lrStatus, &lrStepIdx,
		&lrWaitApvID, &lrErr,
		&lrStartAt, &lrFinishAt, &lrUpdAt,
	); err != nil {
		return Workflow{}, err
	}
	wf.TriggerConfig = json.RawMessage(rawTrig)
	wf.Steps = unmarshalStepsSafe(rawSteps)
	if wf.SchemaVersion <= 0 {
		wf.SchemaVersion = 1
	}
	wf.Graph = unmarshalGraphSafe(rawGraph)
	if len(rawToolSchema) > 2 {
		wf.ToolSchema = json.RawMessage(rawToolSchema)
	}
	if schedID != "" {
		sc := &WorkflowSchedule{
			ID:             schedID,
			WorkflowID:     wf.ID,
			CronExpr:       schedCron,
			Timezone:       schedTZ,
			HolidayCountry: schedCC,
			WorkdaysOnly:   schedWD,
			MisfirePolicy:  schedMis,
			NextRunAt:      schedNext,
			LastRunAt:      schedLast,
			Enabled:        schedEn,
		}
		if schedCrAt != nil {
			sc.CreatedAt = *schedCrAt
		}
		if schedUpAt != nil {
			sc.UpdatedAt = *schedUpAt
		}
		wf.Schedule = sc
	}
	if lrID != "" {
		lr := &WorkflowRunSummary{
			ID:                lrID,
			Status:            lrStatus,
			CurrentStepIndex:  lrStepIdx,
			WaitingApprovalID: lrWaitApvID,
			Error:             lrErr,
			FinishedAt:        lrFinishAt,
		}
		if lrStartAt != nil {
			lr.StartedAt = *lrStartAt
		}
		if lrUpdAt != nil {
			lr.UpdatedAt = *lrUpdAt
		}
		wf.LatestRun = lr
	}
	return wf, nil
}

func unmarshalStepsSafe(raw []byte) []WorkflowStep {
	if len(raw) == 0 {
		return []WorkflowStep{}
	}
	var steps []WorkflowStep
	if err := json.Unmarshal(raw, &steps); err != nil || steps == nil {
		return []WorkflowStep{}
	}
	return steps
}

func unmarshalGraphSafe(raw []byte) *WorkflowGraph {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) <= 2 || bytes.Equal(trimmed, nullJSONBytes) {
		return nil
	}
	var g WorkflowGraph
	if err := json.Unmarshal(trimmed, &g); err != nil || len(g.Nodes) == 0 {
		return nil
	}
	norm := NormalizeWorkflowGraph(g)
	return &norm
}

var dedupeWindowKeyBytes = []byte("dedupe_window")

func parseDedupeWindow(triggerConfig json.RawMessage) time.Duration {
	if len(triggerConfig) == 0 || !bytes.Contains(triggerConfig, dedupeWindowKeyBytes) {
		return 0
	}
	var cfg struct {
		DedupeWindowSeconds any `json:"dedupe_window_seconds"`
		DedupeWindow        any `json:"dedupe_window"`
	}
	if err := json.Unmarshal(triggerConfig, &cfg); err != nil {
		return 0
	}
	if cfg.DedupeWindowSeconds != nil {
		switch n := cfg.DedupeWindowSeconds.(type) {
		case float64:
			if n > 0 {
				return time.Duration(n * float64(time.Second))
			}
		case string:
			if f, err := strconv.ParseFloat(strings.TrimSpace(n), 64); err == nil && f > 0 {
				return time.Duration(f * float64(time.Second))
			}
		}
	}
	if cfg.DedupeWindow != nil {
		switch x := cfg.DedupeWindow.(type) {
		case string:
			if d, err := time.ParseDuration(strings.TrimSpace(x)); err == nil && d > 0 {
				return d
			}
		case float64:
			if x > 0 {
				return time.Duration(x * float64(time.Second))
			}
		}
	}
	return 0
}

func extractStringField(raw json.RawMessage, key string) string {
	if len(raw) == 0 || key == "" || !bytes.Contains(raw, []byte(key)) {
		return ""
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return ""
	}
	valRaw, ok := m[key]
	if !ok {
		return ""
	}
	var s string
	if err := json.Unmarshal(valRaw, &s); err != nil {
		return ""
	}
	return strings.TrimSpace(s)
}

func extractIntField(raw json.RawMessage, key string) int {
	if len(raw) == 0 || key == "" || !bytes.Contains(raw, []byte(key)) {
		return 0
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return 0
	}
	valRaw, ok := m[key]
	if !ok {
		return 0
	}
	var f float64
	if err := json.Unmarshal(valRaw, &f); err != nil {
		return 0
	}
	return int(f)
}

func stepOutputKey(step WorkflowStep, index int) string {
	if id := strings.TrimSpace(step.ID); id != "" {
		return id
	}
	if name := strings.TrimSpace(step.Name); name != "" {
		return name
	}
	return fmt.Sprintf("step_%d", index)
}

func unmarshalOutputsMap(raw json.RawMessage) map[string]json.RawMessage {
	out := make(map[string]json.RawMessage)
	if len(raw) == 0 {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	return out
}

func marshalOutputsMap(outputs map[string]json.RawMessage) json.RawMessage {
	if len(outputs) == 0 {
		return json.RawMessage(`{}`)
	}
	b, err := json.Marshal(outputs)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return json.RawMessage(b)
}

func cloneOutputsMap(src map[string]json.RawMessage) map[string]json.RawMessage {
	dst := make(map[string]json.RawMessage, len(src))
	for k, v := range src {
		cp := make([]byte, len(v))
		copy(cp, v)
		dst[k] = json.RawMessage(cp)
	}
	return dst
}

// snapshotOutputsMap returns a shallow copy of the read-only step outputs map without
// deep-copying immutable json.RawMessage payloads, eliminating O(S^2) payload copies.
func snapshotOutputsMap(src map[string]json.RawMessage) map[string]json.RawMessage {
	if len(src) == 0 {
		return make(map[string]json.RawMessage)
	}
	return maps.Clone(src)
}

type outputPatchEntry struct {
	Key string
	Val json.RawMessage
}

// marshalOutputPatch encodes a single key -> raw JSON value pair as a minimal JSON object
// for PostgreSQL incremental `COALESCE(context_json, '{}'::jsonb) || $patch::jsonb` merges.
func marshalOutputPatch(key string, val json.RawMessage) json.RawMessage {
	if len(val) == 0 {
		val = emptyJSONObject
	}
	keyBytes, err := json.Marshal(key)
	if err != nil {
		return emptyJSONObject
	}
	buf := make([]byte, 0, len(keyBytes)+len(val)+3)
	buf = append(buf, '{')
	buf = append(buf, keyBytes...)
	buf = append(buf, ':')
	buf = append(buf, val...)
	buf = append(buf, '}')
	return json.RawMessage(buf)
}

// marshalMultiOutputPatch deterministically encodes multiple ordered key -> raw JSON pairs
// into a single JSON object for batch wave `COALESCE(context_json, '{}'::jsonb) || $patch::jsonb` merges.
func marshalMultiOutputPatch(entries []outputPatchEntry) json.RawMessage {
	if len(entries) == 0 {
		return emptyJSONObject
	}
	if len(entries) == 1 {
		return marshalOutputPatch(entries[0].Key, entries[0].Val)
	}
	totalLen := 2
	for _, e := range entries {
		totalLen += len(e.Key) + len(e.Val) + 5
	}
	buf := make([]byte, 0, totalLen)
	buf = append(buf, '{')
	wrote := 0
	for _, e := range entries {
		keyBytes, err := json.Marshal(e.Key)
		if err != nil {
			continue
		}
		val := e.Val
		if len(val) == 0 {
			val = emptyJSONObject
		}
		if wrote > 0 {
			buf = append(buf, ',')
		}
		buf = append(buf, keyBytes...)
		buf = append(buf, ':')
		buf = append(buf, val...)
		wrote++
	}
	buf = append(buf, '}')
	if wrote == 0 {
		return emptyJSONObject
	}
	return json.RawMessage(buf)
}

func normalizeApprovalRiskLevel(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "critical":
		return "critical"
	default:
		return ""
	}
}

func buildApprovalCreateRequest(wf Workflow, run WorkflowRun, stepIndex int, step WorkflowStep, stepCfg json.RawMessage) ApprovalCreateRequest {
	var cfg struct {
		Title          string          `json:"title"`
		Summary        string          `json:"summary"`
		RiskLevel      string          `json:"risk_level"`
		ContextSummary json.RawMessage `json:"context_summary"`
		Payload        json.RawMessage `json:"payload"`
	}
	_ = json.Unmarshal(stepCfg, &cfg)

	title := strings.TrimSpace(cfg.Title)
	if title == "" {
		if strings.TrimSpace(step.Name) != "" {
			title = fmt.Sprintf("%s — %s", wf.Name, step.Name)
		} else {
			title = fmt.Sprintf("Workflow Approval Gate: %s", wf.Name)
		}
	}
	summary := strings.TrimSpace(cfg.Summary)
	if summary == "" {
		summary = fmt.Sprintf("Workflow %q paused at step %d awaiting human approval", wf.Name, stepIndex)
	}
	riskLevel := normalizeApprovalRiskLevel(cfg.RiskLevel)

	var ctxSummary json.RawMessage
	if len(cfg.ContextSummary) > 0 && json.Valid(cfg.ContextSummary) {
		var ctxMap map[string]any
		if err := json.Unmarshal(cfg.ContextSummary, &ctxMap); err == nil && ctxMap != nil {
			existingRisk, _ := ctxMap["risk_level"].(string)
			if normalizeApprovalRiskLevel(existingRisk) == "" && riskLevel != "" {
				ctxMap["risk_level"] = riskLevel
			}
			if marshaled, mErr := json.Marshal(ctxMap); mErr == nil {
				ctxSummary = marshaled
			} else {
				ctxSummary = cfg.ContextSummary
			}
		} else {
			ctxSummary = cfg.ContextSummary
		}
	}
	if len(ctxSummary) == 0 || !json.Valid(ctxSummary) {
		defaultCtx := map[string]any{
			"title":       title,
			"summary":     summary,
			"workflow_id": wf.ID,
			"run_id":      run.ID,
			"step_index":  stepIndex,
		}
		if riskLevel != "" {
			defaultCtx["risk_level"] = riskLevel
		}
		ctxSummary, _ = json.Marshal(defaultCtx)
	}
	payload := cfg.Payload
	if len(payload) == 0 || !json.Valid(payload) {
		payload, _ = json.Marshal(map[string]any{
			"workflow_id":   wf.ID,
			"run_id":        run.ID,
			"step_index":    stepIndex,
			"trigger_event": json.RawMessage(run.TriggerEvent),
		})
	}

	return ApprovalCreateRequest{
		OrgID:          wf.OrgID,
		SpaceID:        wf.SpaceID,
		SpaceSlug:      wf.SpaceSlug,
		WorkflowID:     wf.ID,
		RunID:          run.ID,
		StepIndex:      stepIndex,
		Title:          title,
		Summary:        summary,
		ContextSummary: ctxSummary,
		Payload:        payload,
	}
}

func normalizeApprovalGateOutput(approvalID string, out json.RawMessage) json.RawMessage {
	m := make(map[string]any)
	if len(out) > 0 && json.Valid(out) {
		_ = json.Unmarshal(out, &m)
	}
	m["approval_id"] = approvalID
	m["status"] = RunStatusWaitingApproval
	b, err := json.Marshal(m)
	if err != nil {
		return json.RawMessage(fmt.Sprintf(`{"approval_id":%q,"status":"waiting_approval"}`, approvalID))
	}
	return json.RawMessage(b)
}
