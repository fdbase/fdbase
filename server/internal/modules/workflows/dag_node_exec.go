package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

type nodeExecOutcome struct {
	Output          json.RawMessage
	SelectedHandles []string // nil/empty for executable nodes means "default"
	WaitRequest     *pendingWaitSpec
	VarsUpdates     map[string]any
}

type pendingWaitSpec struct {
	WaitKind    string
	ExternalKey string
	ResumeAt    *time.Time
	Payload     json.RawMessage
	Output      json.RawMessage
}

func (s *Service) executeSingleDAGNode(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	graph WorkflowGraph,
	node WorkflowNode,
	sc StepContext,
	vars map[string]any,
	loopItem any,
	loopIndex int,
	dryRun bool,
) (nodeExecOutcome, error) {
	if node.Disabled {
		out, _ := json.Marshal(map[string]any{"disabled": true, "skipped": true})
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil
	}

	rawCfg, err := normalizeJSONObject("node.config", node.Config)
	if err != nil {
		return nodeExecOutcome{}, err
	}

	sc.NodeID = node.ID
	sc.StepID = node.ID
	sc.StepName = node.Name
	sc.IterationIndex = loopIndex
	sc.Vars = vars
	sc.LoopItem = loopItem
	idxCopy := loopIndex
	sc.LoopIndex = &idxCopy

	nodeCfg := InterpolateStepConfig(rawCfg, sc)
	env := BuildExprEnv(sc, vars, loopItem, loopIndex)

	switch node.Type {
	case NodeTypeTrigger:
		out := run.TriggerEvent
		if len(out) == 0 || !json.Valid(out) {
			out = json.RawMessage(`{}`)
		}
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil

	case NodeTypeEnd:
		out := nodeCfg
		if len(out) == 0 || string(out) == "{}" {
			out, _ = json.Marshal(map[string]any{"completed": true, "node_id": node.ID})
		}
		return nodeExecOutcome{Output: out}, nil

	case NodeTypeMerge:
		return executeMergeNode(node, nodeCfg, sc), nil

	case NodeTypeIfElse, StepTypeCondition:
		return executeIfElseOrConditionNode(node, nodeCfg, env)

	case NodeTypeSwitch:
		return executeSwitchNode(rawCfg, nodeCfg, env)

	case NodeTypeSet, NodeTypeTransform:
		return executeTransformOrSetNode(nodeCfg, env)

	case NodeTypeCode:
		return executeCodeNode(ctx, nodeCfg, env)

	case NodeTypeWaitTimer:
		return s.executeWaitTimerNode(node, nodeCfg, dryRun)

	case NodeTypeWaitWebhook:
		return s.executeWaitWebhookNode(run, node, nodeCfg, dryRun)

	case StepTypeApprovalGate:
		return s.executeApprovalNode(ctx, wf, run, node, sc, nodeCfg, dryRun)

	case NodeTypeIteration:
		return s.executeIterationContainerNode(ctx, wf, run, graph, node, sc, nodeCfg, vars, dryRun)

	case NodeTypeLoop:
		return s.executeLoopContainerNode(ctx, wf, run, graph, node, sc, nodeCfg, vars, dryRun)

	case NodeTypeTool:
		return s.executeToolNode(ctx, wf, node, sc, nodeCfg, dryRun)

	case NodeTypeLLMChat, NodeTypeLLMClassify, NodeTypeLLMExtract:
		return s.executeLLMDirectNode(ctx, node, sc, nodeCfg, dryRun)

	case NodeTypeHTTPRequest:
		return s.executeHTTPRequestV2Node(ctx, wf, node, sc, nodeCfg, dryRun)

	case NodeTypeSubWorkflow:
		return s.executeSubWorkflowNode(ctx, wf, run, sc, nodeCfg, dryRun)

	default:
		// Legacy v1 step types: notify, http_webhook, table_upsert, agent_prompt, kb_search.
		step := WorkflowStep{ID: node.ID, Name: node.Name, Type: node.Type, Config: nodeCfg}
		if dryRun {
			out, err := s.simulateStepDryRun(ctx, sc, step, nodeCfg)
			return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, err
		}
		var out json.RawMessage
		switch node.Type {
		case StepTypeNotify:
			out, err = s.executeNotifyStep(ctx, sc, nodeCfg)
		case StepTypeHTTPWebhook:
			if pauseErr := s.checkOutboundPaused(ctx); pauseErr != nil {
				err = pauseErr
			} else {
				out, err = s.executor.HTTPWebhook(ctx, sc, nodeCfg)
			}
		case StepTypeTableUpsert:
			out, err = s.executor.TableUpsert(ctx, sc, nodeCfg)
		case StepTypeAgentPrompt:
			out, err = s.executor.AgentPrompt(ctx, sc, nodeCfg)
		case StepTypeKBSearch:
			out, err = s.executeKBSearchStep(ctx, sc, nodeCfg)
		default:
			return nodeExecOutcome{}, fmt.Errorf("workflows: unsupported node type %q", node.Type)
		}
		if err != nil {
			return nodeExecOutcome{}, err
		}
		return nodeExecOutcome{Output: normalizeOutSafe(out), SelectedHandles: []string{"default"}}, nil
	}
}

func normalizeOutSafe(raw json.RawMessage) json.RawMessage {
	norm, err := normalizeJSONObject("node_output", raw)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return norm
}

func executeMergeNode(node WorkflowNode, cfg json.RawMessage, sc StepContext) nodeExecOutcome {
	var mcfg struct {
		Mode string `json:"mode"` // "object" (default) | "array"
	}
	_ = json.Unmarshal(cfg, &mcfg)

	mergedMap := make(map[string]any, len(sc.PreviousOutputs))
	mergedArr := make([]any, 0, len(sc.PreviousOutputs))
	for k, raw := range sc.PreviousOutputs {
		var parsed any
		if len(raw) > 0 && json.Unmarshal(raw, &parsed) == nil {
			mergedMap[k] = parsed
			mergedArr = append(mergedArr, map[string]any{"node_id": k, "data": parsed})
		}
	}
	var payload map[string]any
	if strings.EqualFold(strings.TrimSpace(mcfg.Mode), "array") {
		payload = map[string]any{"items": mergedArr, "count": len(mergedArr)}
	} else {
		payload = map[string]any{"merged": mergedMap, "count": len(mergedMap)}
	}
	out, _ := json.Marshal(payload)
	return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}
}

func executeIfElseOrConditionNode(node WorkflowNode, nodeCfg json.RawMessage, env map[string]any) (nodeExecOutcome, error) {
	var cfg struct {
		Expr        string `json:"expr"`
		Expression  string `json:"expression"`
		Operator    string `json:"operator"`
		OnFalse     string `json:"on_false"`
		FailMessage string `json:"fail_message"`
	}
	_ = json.Unmarshal(nodeCfg, &cfg)

	// Prefer expr-lang expression when `expr` is set or when node is `if_else` with `expression` and no v1 operator.
	exprSrc := strings.TrimSpace(cfg.Expr)
	if exprSrc == "" && node.Type == NodeTypeIfElse && strings.TrimSpace(cfg.Operator) == "" {
		exprSrc = strings.TrimSpace(cfg.Expression)
	}
	if exprSrc != "" {
		matched, err := EvaluateBoolExpr(exprSrc, env)
		if err != nil {
			return nodeExecOutcome{}, err
		}
		handle := "false"
		if matched {
			handle = "true"
		}
		out, _ := json.Marshal(map[string]any{
			"matched": matched,
			"branch":  handle,
			"expr":    exprSrc,
		})
		return nodeExecOutcome{Output: out, SelectedHandles: []string{handle}}, nil
	}

	condRes, err := evaluateConditionStep(nodeCfg)
	if err != nil {
		return nodeExecOutcome{}, err
	}
	if !condRes.Matched && condRes.OnFalse == "fail" {
		msg := condRes.FailMessage
		if msg == "" {
			msg = fmt.Sprintf("condition node %s evaluated to false", node.ID)
		}
		return nodeExecOutcome{Output: condRes.Output}, errors.New(msg)
	}
	handle := "false"
	if condRes.Matched {
		handle = "true"
	}
	return nodeExecOutcome{Output: condRes.Output, SelectedHandles: []string{handle}}, nil
}

func executeSwitchNode(rawCfg, nodeCfg json.RawMessage, env map[string]any) (nodeExecOutcome, error) {
	var rawMeta struct {
		Expression string `json:"expression"`
		Expr       string `json:"expr"`
	}
	if len(rawCfg) > 0 {
		_ = json.Unmarshal(rawCfg, &rawMeta)
	}

	var cfg struct {
		ValueExpr  string `json:"value_expr"`
		Expression string `json:"expression"`
		Expr       string `json:"expr"`
		Value      any    `json:"value"`
		Cases      []struct {
			ID         string `json:"id"`
			Expr       string `json:"expr"`
			Expression string `json:"expression"`
			Value      any    `json:"value"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(nodeCfg, &cfg); err != nil {
		return nodeExecOutcome{}, fmt.Errorf("workflows switch: invalid config: %w", err)
	}

	var switchVal any = cfg.Value
	if strings.TrimSpace(cfg.ValueExpr) != "" {
		v, err := EvaluateExpr(cfg.ValueExpr, env)
		if err != nil {
			return nodeExecOutcome{}, err
		}
		switchVal = v
	} else {
		rawExpr := strings.TrimSpace(rawMeta.Expression)
		if rawExpr == "" {
			rawExpr = strings.TrimSpace(rawMeta.Expr)
		}
		interpExpr := strings.TrimSpace(cfg.Expression)
		if interpExpr == "" {
			interpExpr = strings.TrimSpace(cfg.Expr)
		}
		if interpExpr != "" {
			if strings.Contains(rawExpr, "{{") {
				// Template-interpolated value (e.g. "{{trigger.category}}" -> "vip").
				switchVal = interpExpr
			} else if v, err := EvaluateExpr(interpExpr, env); err == nil && v != nil {
				switchVal = v
			} else {
				switchVal = interpExpr
			}
		}
	}

	for _, c := range cfg.Cases {
		cid := strings.TrimSpace(c.ID)
		if cid == "" {
			continue
		}
		caseExpr := strings.TrimSpace(c.Expr)
		if caseExpr == "" {
			caseExpr = strings.TrimSpace(c.Expression)
		}
		matched := false
		if caseExpr != "" {
			ok, err := EvaluateBoolExpr(caseExpr, env)
			if err != nil {
				return nodeExecOutcome{}, err
			}
			matched = ok
		} else if c.Value != nil {
			ok, _ := compareConditionValues(switchVal, "equals", c.Value)
			matched = ok
		}
		if matched {
			handle := cid
			if !strings.HasPrefix(handle, "case_") {
				handle = "case_" + handle
			}
			out, _ := json.Marshal(map[string]any{"matched_case": cid, "handle": handle})
			return nodeExecOutcome{Output: out, SelectedHandles: []string{handle}}, nil
		}
	}

	out, _ := json.Marshal(map[string]any{"matched_case": "default", "handle": "default"})
	return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil
}

func executeTransformOrSetNode(nodeCfg json.RawMessage, env map[string]any) (nodeExecOutcome, error) {
	var cfg struct {
		Expr        string            `json:"expr"`
		Assignments map[string]string `json:"assignments"`
		Values      map[string]any    `json:"values"`
	}
	if err := json.Unmarshal(nodeCfg, &cfg); err != nil {
		return nodeExecOutcome{}, fmt.Errorf("workflows transform: invalid config: %w", err)
	}
	result := make(map[string]any)
	varsUpdates := make(map[string]any)
	for k, v := range cfg.Values {
		result[k] = v
		varsUpdates[k] = v
	}
	for k, exprStr := range cfg.Assignments {
		val, err := EvaluateExpr(exprStr, env)
		if err != nil {
			return nodeExecOutcome{}, err
		}
		result[k] = val
		varsUpdates[k] = val
	}
	if strings.TrimSpace(cfg.Expr) != "" {
		val, err := EvaluateExpr(cfg.Expr, env)
		if err != nil {
			return nodeExecOutcome{}, err
		}
		if m, ok := val.(map[string]any); ok {
			for k, v := range m {
				result[k] = v
			}
		} else {
			result["result"] = val
		}
	}
	out, _ := json.Marshal(result)
	return nodeExecOutcome{
		Output:          out,
		SelectedHandles: []string{"default"},
		VarsUpdates:     varsUpdates,
	}, nil
}

func executeCodeNode(ctx context.Context, nodeCfg json.RawMessage, env map[string]any) (nodeExecOutcome, error) {
	var cfg struct {
		Language      string `json:"language"`
		Code          string `json:"code"`
		TimeoutMS     int    `json:"timeout_ms"`
		MemoryLimitMB int    `json:"memory_limit_mb"`
	}
	if err := json.Unmarshal(nodeCfg, &cfg); err != nil {
		return nodeExecOutcome{}, fmt.Errorf("workflows code: invalid config: %w", err)
	}
	lang := strings.ToLower(strings.TrimSpace(cfg.Language))
	if lang == "" {
		lang = "javascript"
	}

	var timeout time.Duration
	if cfg.TimeoutMS > 0 {
		timeout = time.Duration(cfg.TimeoutMS) * time.Millisecond
	}
	var memBytes int
	if cfg.MemoryLimitMB > 0 {
		memBytes = cfg.MemoryLimitMB * 1024 * 1024
	}

	switch lang {
	case "expr", "expression":
		val, err := EvaluateExpr(cfg.Code, env)
		if err != nil {
			return nodeExecOutcome{}, err
		}
		var out json.RawMessage
		if m, ok := val.(map[string]any); ok {
			out, _ = json.Marshal(m)
		} else {
			out, _ = json.Marshal(map[string]any{"result": val})
		}
		return nodeExecOutcome{Output: normalizeOutSafe(out), SelectedHandles: []string{"default"}}, nil

	case "js", "javascript":
		res, err := RunJSCode(ctx, JSSandboxRequest{
			Code:             cfg.Code,
			Input:            env,
			Timeout:          timeout,
			MemoryLimitBytes: memBytes,
		})
		if err != nil {
			return nodeExecOutcome{}, err
		}
		return nodeExecOutcome{Output: res.Output, SelectedHandles: []string{"default"}}, nil

	case "py", "python", "python3":
		res, err := RunPythonCode(ctx, PythonSandboxRequest{
			Code:             cfg.Code,
			Input:            env,
			Timeout:          timeout,
			MemoryLimitBytes: memBytes,
		})
		if err != nil {
			return nodeExecOutcome{}, err
		}
		return nodeExecOutcome{Output: res.Output, SelectedHandles: []string{"default"}}, nil

	default:
		return nodeExecOutcome{}, fmt.Errorf("%w: unsupported code node language %q (allowed: javascript, python, expr)", ErrInvalidInput, cfg.Language)
	}
}

func (s *Service) executeWaitTimerNode(node WorkflowNode, nodeCfg json.RawMessage, dryRun bool) (nodeExecOutcome, error) {
	var cfg struct {
		DelaySeconds int    `json:"delay_seconds"`
		Until        string `json:"until"`
	}
	_ = json.Unmarshal(nodeCfg, &cfg)

	resumeAt := s.now().Add(time.Duration(cfg.DelaySeconds) * time.Second)
	if strings.TrimSpace(cfg.Until) != "" {
		if parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(cfg.Until)); err == nil {
			resumeAt = parsed.UTC()
		}
	}
	if dryRun || !resumeAt.After(s.now()) {
		out, _ := json.Marshal(map[string]any{
			"waited":    true,
			"dry_run":   dryRun,
			"resume_at": resumeAt.Format(time.RFC3339),
		})
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil
	}

	out, _ := json.Marshal(map[string]any{
		"status":    NodeStatusWaiting,
		"wait_kind": WaitKindTimer,
		"resume_at": resumeAt.Format(time.RFC3339),
	})
	return nodeExecOutcome{
		Output: out,
		WaitRequest: &pendingWaitSpec{
			WaitKind:    WaitKindTimer,
			ExternalKey: fmt.Sprintf("timer:%s:%s", node.ID, uuid.NewString()),
			ResumeAt:    &resumeAt,
			Payload:     nodeCfg,
			Output:      out,
		},
	}, nil
}

func (s *Service) executeWaitWebhookNode(run WorkflowRun, node WorkflowNode, nodeCfg json.RawMessage, dryRun bool) (nodeExecOutcome, error) {
	var cfg struct {
		ExternalKey    string `json:"external_key"`
		CorrelationKey string `json:"correlation_key"`
	}
	_ = json.Unmarshal(nodeCfg, &cfg)
	extKey := strings.TrimSpace(cfg.ExternalKey)
	if extKey == "" {
		extKey = strings.TrimSpace(cfg.CorrelationKey)
	}
	if extKey == "" {
		extKey = fmt.Sprintf("whwait:%s:%s:%s", run.ID, node.ID, uuid.NewString()[:8])
	}
	if dryRun {
		out, _ := json.Marshal(map[string]any{
			"dry_run":      true,
			"simulated":    true,
			"external_key": extKey,
		})
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil
	}
	out, _ := json.Marshal(map[string]any{
		"status":       NodeStatusWaiting,
		"wait_kind":    WaitKindWebhook,
		"external_key": extKey,
	})
	return nodeExecOutcome{
		Output: out,
		WaitRequest: &pendingWaitSpec{
			WaitKind:    WaitKindWebhook,
			ExternalKey: extKey,
			Payload:     nodeCfg,
			Output:      out,
		},
	}, nil
}

func (s *Service) executeApprovalNode(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	node WorkflowNode,
	sc StepContext,
	nodeCfg json.RawMessage,
	dryRun bool,
) (nodeExecOutcome, error) {
	step := WorkflowStep{ID: node.ID, Name: node.Name, Type: StepTypeApprovalGate, Config: nodeCfg}
	if dryRun {
		out, err := s.simulateStepDryRun(ctx, sc, step, nodeCfg)
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"approved", "default"}}, err
	}
	req := buildApprovalCreateRequest(wf, run, sc.StepIndex, step, nodeCfg)
	approvalID, out, err := s.executor.CreateApproval(ctx, sc, req)
	if err != nil {
		return nodeExecOutcome{}, err
	}
	approvalID = strings.TrimSpace(approvalID)
	if approvalID == "" {
		return nodeExecOutcome{}, errors.New("approval executor returned empty approval_id")
	}
	outNorm := normalizeApprovalGateOutput(approvalID, out)
	return nodeExecOutcome{
		Output: outNorm,
		WaitRequest: &pendingWaitSpec{
			WaitKind:    WaitKindApproval,
			ExternalKey: approvalID,
			Payload:     nodeCfg,
			Output:      outNorm,
		},
	}, nil
}

func (s *Service) executeToolNode(
	ctx context.Context,
	wf Workflow,
	node WorkflowNode,
	sc StepContext,
	nodeCfg json.RawMessage,
	dryRun bool,
) (nodeExecOutcome, error) {
	var cfg struct {
		ToolName  string          `json:"tool_name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(nodeCfg, &cfg); err != nil {
		return nodeExecOutcome{}, fmt.Errorf("workflows tool: invalid config: %w", err)
	}
	toolName := strings.TrimSpace(cfg.ToolName)
	if toolName == "" {
		return nodeExecOutcome{}, fmt.Errorf("%w: tool_name is required", ErrInvalidInput)
	}
	args, err := normalizeJSONObject("tool.arguments", cfg.Arguments)
	if err != nil {
		return nodeExecOutcome{}, err
	}
	if dryRun {
		out, _ := json.Marshal(map[string]any{
			"dry_run":    true,
			"simulated":  true,
			"tool_name":  toolName,
			"would_call": json.RawMessage(args),
		})
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil
	}

	resolvedCreds := make(map[string]any)
	for slot, credRef := range node.Credentials {
		if strings.TrimSpace(credRef) == "" {
			continue
		}
		if rc, err := s.resolveCredentialAny(ctx, wf.OrgID, wf.SpaceID, credRef, ""); err == nil && rc != nil {
			resolvedCreds[slot] = rc.Secret
		}
	}

	v2 := s.resolveV2Executor()
	if v2 == nil {
		out, _ := json.Marshal(map[string]any{"tool_name": toolName, "mode": "noop"})
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil
	}
	out, err := v2.InvokeTool(ctx, sc, ToolInvokeRequest{
		ToolName:    toolName,
		Arguments:   args,
		Credentials: resolvedCreds,
	})
	if err != nil {
		return nodeExecOutcome{}, err
	}
	return nodeExecOutcome{Output: normalizeOutSafe(out), SelectedHandles: []string{"default"}}, nil
}

func (s *Service) executeLLMDirectNode(
	ctx context.Context,
	node WorkflowNode,
	sc StepContext,
	nodeCfg json.RawMessage,
	dryRun bool,
) (nodeExecOutcome, error) {
	var raw struct {
		LLMDirectRequest
		ModelAlias   string          `json:"model_alias"`
		Input        string          `json:"input"`
		Text         string          `json:"text"`
		Query        string          `json:"query"`
		Schema       json.RawMessage `json:"schema"`
		JSONSchema   json.RawMessage `json:"json_schema"`
		OutputSchema json.RawMessage `json:"output_schema"`
		RawCats      json.RawMessage `json:"categories"`
		RawClasses   json.RawMessage `json:"classes"`
	}
	if err := json.Unmarshal(nodeCfg, &raw); err != nil {
		return nodeExecOutcome{}, fmt.Errorf("workflows %s: invalid config: %w", node.Type, err)
	}
	req := raw.LLMDirectRequest
	if strings.TrimSpace(req.Model) == "" {
		req.Model = strings.TrimSpace(raw.ModelAlias)
	}
	if strings.TrimSpace(req.Prompt) == "" {
		for _, cand := range []string{raw.Input, raw.Text, raw.Query} {
			if s := strings.TrimSpace(cand); s != "" {
				req.Prompt = s
				break
			}
		}
	}
	if len(req.ResponseSchema) == 0 {
		for _, cand := range []json.RawMessage{raw.Schema, raw.JSONSchema, raw.OutputSchema} {
			if len(cand) > 0 && string(cand) != "null" {
				req.ResponseSchema = cand
				break
			}
		}
	}
	if len(req.Categories) == 0 {
		for _, rawList := range []json.RawMessage{raw.RawCats, raw.RawClasses} {
			if cats := parseFlexibleLLMCategories(rawList); len(cats) > 0 {
				req.Categories = cats
				break
			}
		}
	}
	switch node.Type {
	case NodeTypeLLMClassify:
		req.Mode = "classify"
	case NodeTypeLLMExtract:
		req.Mode = "extract"
	default:
		if strings.TrimSpace(req.Mode) == "" {
			req.Mode = "chat"
		}
	}

	var out json.RawMessage
	var err error
	if dryRun {
		res := map[string]any{"dry_run": true, "simulated": true, "mode": req.Mode, "text": "[Dry-Run LLM output]"}
		if req.Mode == "classify" && len(req.Categories) > 0 {
			res["category_id"] = req.Categories[0].ID
			res["handle"] = "case_" + req.Categories[0].ID
		}
		out, _ = json.Marshal(res)
	} else if v2 := s.resolveV2Executor(); v2 != nil {
		out, err = v2.LLMDirect(ctx, sc, req)
		if err != nil {
			return nodeExecOutcome{}, err
		}
		out = normalizeOutSafe(out)
	} else {
		res := map[string]any{"mode": req.Mode, "text": "", "mode_fallback": "noop"}
		if req.Mode == "classify" && len(req.Categories) > 0 {
			res["category_id"] = req.Categories[0].ID
			res["handle"] = "case_" + req.Categories[0].ID
		}
		out, _ = json.Marshal(res)
	}

	handles := []string{"default"}
	if node.Type == NodeTypeLLMClassify {
		var parsed struct {
			Handle     string `json:"handle"`
			CategoryID string `json:"category_id"`
		}
		_ = json.Unmarshal(out, &parsed)
		h := strings.TrimSpace(parsed.Handle)
		if h == "" && strings.TrimSpace(parsed.CategoryID) != "" {
			h = "case_" + strings.TrimSpace(parsed.CategoryID)
		}
		if h != "" {
			handles = []string{h}
		}
	}
	return nodeExecOutcome{Output: out, SelectedHandles: handles}, nil
}

func (s *Service) executeHTTPRequestV2Node(
	ctx context.Context,
	wf Workflow,
	node WorkflowNode,
	sc StepContext,
	nodeCfg json.RawMessage,
	dryRun bool,
) (nodeExecOutcome, error) {
	if !dryRun {
		if pauseErr := s.checkOutboundPaused(ctx); pauseErr != nil {
			return nodeExecOutcome{}, pauseErr
		}
	}
	var raw struct {
		HTTPRequestV2Input
		TimeoutMS int `json:"timeout_ms"`
	}
	if err := json.Unmarshal(nodeCfg, &raw); err != nil {
		return nodeExecOutcome{}, fmt.Errorf("workflows http_request: invalid config: %w", err)
	}
	req := raw.HTTPRequestV2Input
	if req.TimeoutSeconds <= 0 && raw.TimeoutMS > 0 {
		sec := (raw.TimeoutMS + 999) / 1000
		if sec < 1 {
			sec = 1
		}
		req.TimeoutSeconds = sec
	}
	if strings.TrimSpace(req.Method) == "" {
		req.Method = "GET"
	}
	credID := strings.TrimSpace(req.CredentialID)
	if credID == "" && node.Credentials != nil {
		credID = strings.TrimSpace(node.Credentials["default"])
	}
	req.CredentialID = credID

	if dryRun {
		out, _ := json.Marshal(map[string]any{
			"dry_run":       true,
			"simulated":     true,
			"would_request": map[string]any{"method": req.Method, "url": req.URL, "has_credential": credID != ""},
		})
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil
	}

	if credID != "" {
		rc, err := s.resolveCredentialAny(ctx, wf.OrgID, wf.SpaceID, credID, req.URL)
		if err != nil {
			return nodeExecOutcome{}, err
		}
		req.Credential = rc
	}

	if v2 := s.resolveV2Executor(); v2 != nil {
		out, err := v2.HTTPRequestV2(ctx, sc, req)
		if err != nil {
			return nodeExecOutcome{}, err
		}
		return nodeExecOutcome{Output: normalizeOutSafe(out), SelectedHandles: []string{"default"}}, nil
	}

	// Fallback to legacy HTTPWebhook executor when V2NodeExecutor is not wired.
	out, err := s.executor.HTTPWebhook(ctx, sc, nodeCfg)
	if err != nil {
		return nodeExecOutcome{}, err
	}
	return nodeExecOutcome{Output: normalizeOutSafe(out), SelectedHandles: []string{"default"}}, nil
}

func (s *Service) resolveCredentialAny(ctx context.Context, orgID, spaceID, credRef, targetURL string) (*ResolvedCredential, error) {
	if s.pool != nil && s.vault != nil {
		return s.ResolveCredentialForDomain(ctx, orgID, spaceID, credRef, targetURL)
	}
	if v2 := s.resolveV2Executor(); v2 != nil {
		return v2.ResolveCredential(ctx, orgID, spaceID, credRef, targetURL)
	}
	return nil, ErrNotFound
}

func (s *Service) executeSubWorkflowNode(
	ctx context.Context,
	wf Workflow,
	run WorkflowRun,
	sc StepContext,
	nodeCfg json.RawMessage,
	dryRun bool,
) (nodeExecOutcome, error) {
	var cfg struct {
		WorkflowID   string          `json:"workflow_id"`
		TriggerEvent json.RawMessage `json:"trigger_event"`
		Input        json.RawMessage `json:"input"`
	}
	if err := json.Unmarshal(nodeCfg, &cfg); err != nil {
		return nodeExecOutcome{}, fmt.Errorf("workflows sub_workflow: invalid config: %w", err)
	}
	childID := strings.TrimSpace(cfg.WorkflowID)
	if childID == "" {
		return nodeExecOutcome{}, fmt.Errorf("%w: sub_workflow workflow_id is required", ErrInvalidInput)
	}
	if run.Depth+1 > MaxDepth {
		return nodeExecOutcome{}, fmt.Errorf("%w: sub_workflow depth=%d", ErrMaxDepthExceeded, run.Depth+1)
	}
	childEvent := cfg.TriggerEvent
	if len(childEvent) == 0 || string(childEvent) == "null" {
		childEvent = cfg.Input
	}
	if dryRun || s.pool == nil {
		out, _ := json.Marshal(map[string]any{"dry_run": true, "workflow_id": childID, "depth": run.Depth + 1})
		return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil
	}
	// Enforce strict same-org & same-space ownership to prevent cross-tenant/cross-space IDOR.
	childWf, err := s.GetWorkflow(ctx, childID)
	if err != nil {
		return nodeExecOutcome{}, err
	}
	if childWf.OrgID != wf.OrgID || childWf.SpaceID != wf.SpaceID {
		return nodeExecOutcome{}, ErrNotFound
	}
	childRun, err := s.TriggerRun(ctx, childID, TriggerRunInput{
		Depth:        run.Depth + 1,
		TriggerEvent: childEvent,
		DryRun:       dryRun,
	})
	if err != nil {
		return nodeExecOutcome{}, err
	}
	out, _ := json.Marshal(map[string]any{
		"child_run_id": childRun.ID,
		"status":       childRun.Status,
		"outputs":      json.RawMessage(childRun.ContextJSON),
	})
	if childRun.Status == RunStatusFailed {
		return nodeExecOutcome{Output: out}, fmt.Errorf("sub_workflow %s failed: %s", childID, childRun.Error)
	}
	return nodeExecOutcome{Output: out, SelectedHandles: []string{"default"}}, nil
}

func parseFlexibleLLMCategories(raw json.RawMessage) []LLMCategory {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var structured []LLMCategory
	if err := json.Unmarshal(raw, &structured); err == nil && len(structured) > 0 {
		out := make([]LLMCategory, 0, len(structured))
		for _, c := range structured {
			id := strings.TrimSpace(c.ID)
			if id == "" {
				id = strings.TrimSpace(c.Label)
			}
			if id == "" {
				continue
			}
			if strings.TrimSpace(c.Label) == "" {
				c.Label = id
			}
			c.ID = id
			out = append(out, c)
		}
		if len(out) > 0 {
			return out
		}
	}
	var names []string
	if err := json.Unmarshal(raw, &names); err == nil && len(names) > 0 {
		out := make([]LLMCategory, 0, len(names))
		for _, name := range names {
			n := strings.TrimSpace(name)
			if n != "" {
				out = append(out, LLMCategory{ID: n, Label: n})
			}
		}
		return out
	}
	return nil
}
