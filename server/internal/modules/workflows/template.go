package workflows

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

var reTemplateToken = regexp.MustCompile(`\{\{\s*([^{}]+?)\s*\}\}`)

// InterpolateStepConfig resolves `{{trigger.*}}`, `{{steps.<step_id>.*}}`, `{{workflow.*}}`,
// `{{run.*}}`, and `{{space.*}}` template placeholders recursively across a step's JSON config.
// When an entire JSON string field equals a single placeholder (e.g. `"{{trigger.amount}}"`),
// non-string scalar/object/array values preserve their native JSON type; embedded placeholders
// inside larger strings are cleanly formatted as text.
func InterpolateStepConfig(cfg json.RawMessage, sc StepContext) json.RawMessage {
	if len(cfg) == 0 || !strings.Contains(string(cfg), "{{") {
		return cfg
	}

	var parsed any
	if err := json.Unmarshal(cfg, &parsed); err != nil {
		return cfg
	}

	root := buildTemplateRoot(sc)
	interpolated := interpolateValue(parsed, root)
	out, err := json.Marshal(interpolated)
	if err != nil {
		return cfg
	}
	return json.RawMessage(out)
}

func buildTemplateRoot(sc StepContext) map[string]any {
	var triggerVal any = map[string]any{}
	if len(sc.TriggerEvent) > 0 {
		var tmp any
		if err := json.Unmarshal(sc.TriggerEvent, &tmp); err == nil && tmp != nil {
			triggerVal = tmp
		}
	}

	stepsMap := make(map[string]any, len(sc.PreviousOutputs))
	for k, raw := range sc.PreviousOutputs {
		var tmp any
		if len(raw) > 0 && json.Unmarshal(raw, &tmp) == nil {
			stepsMap[k] = tmp
		} else {
			stepsMap[k] = map[string]any{}
		}
	}

	return map[string]any{
		"trigger": triggerVal,
		"steps":   stepsMap,
		"workflow": map[string]any{
			"id":   sc.WorkflowID,
			"name": sc.WorkflowName,
		},
		"run": map[string]any{
			"id":         sc.RunID,
			"depth":      sc.Depth,
			"step_index": sc.StepIndex,
		},
		"space": map[string]any{
			"id":   sc.SpaceID,
			"slug": sc.SpaceSlug,
		},
		"org": map[string]any{
			"id": sc.OrgID,
		},
	}
}

func interpolateValue(v any, root map[string]any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			out[k] = interpolateValue(val, root)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, val := range x {
			out[i] = interpolateValue(val, root)
		}
		return out
	case string:
		return interpolateString(x, root)
	default:
		return v
	}
}

func interpolateString(s string, root map[string]any) any {
	if !strings.Contains(s, "{{") {
		return s
	}
	trimmed := strings.TrimSpace(s)
	// Exact single placeholder: preserve native JSON type if resolved.
	if loc := reTemplateToken.FindStringSubmatchIndex(trimmed); loc != nil && loc[0] == 0 && loc[1] == len(trimmed) {
		expr := strings.TrimSpace(trimmed[loc[2]:loc[3]])
		val, ok := resolveTemplatePath(root, expr)
		if !ok {
			return ""
		}
		return val
	}

	return reTemplateToken.ReplaceAllStringFunc(s, func(match string) string {
		sub := reTemplateToken.FindStringSubmatch(match)
		if len(sub) < 2 {
			return ""
		}
		val, ok := resolveTemplatePath(root, strings.TrimSpace(sub[1]))
		if !ok || val == nil {
			return ""
		}
		return stringifyTemplateValue(val)
	})
}

func resolveTemplatePath(root map[string]any, path string) (any, bool) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, false
	}
	parts := strings.Split(path, ".")
	var cur any = root
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			return nil, false
		}
		switch node := cur.(type) {
		case map[string]any:
			next, ok := node[part]
			if !ok {
				return nil, false
			}
			cur = next
		case []any:
			idx, err := strconv.Atoi(part)
			if err != nil || idx < 0 || idx >= len(node) {
				return nil, false
			}
			cur = node[idx]
		default:
			return nil, false
		}
	}
	return cur, true
}

func stringifyTemplateValue(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		return strconv.FormatBool(x)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	default:
		b, err := json.Marshal(x)
		if err != nil {
			return fmt.Sprint(x)
		}
		return string(b)
	}
}

// --- Condition Step Evaluator ---

type conditionStepConfig struct {
	Expression   string `json:"expression"`
	Left         any    `json:"left"`
	Field        any    `json:"field"`
	Operator     string `json:"operator"`
	Right        any    `json:"right"`
	Value        any    `json:"value"`
	OnFalse      string `json:"on_false"`        // stop (default) | skip_next | fail | jump
	JumpToStepID string `json:"jump_to_step_id"` // optional target step id when on_false == jump
	FailMessage  string `json:"fail_message"`
}

type conditionEvalResult struct {
	Matched      bool
	Operator     string
	OnFalse      string
	JumpToStepID string
	FailMessage  string
	Output       json.RawMessage
}

func evaluateConditionStep(stepCfg json.RawMessage) (conditionEvalResult, error) {
	var cfg conditionStepConfig
	if len(stepCfg) > 0 {
		if err := json.Unmarshal(stepCfg, &cfg); err != nil {
			return conditionEvalResult{}, fmt.Errorf("workflows condition: invalid config: %w", err)
		}
	}

	left := cfg.Left
	if left == nil {
		left = cfg.Field
	}
	right := cfg.Right
	if right == nil {
		right = cfg.Value
	}
	op := strings.ToLower(strings.TrimSpace(cfg.Operator))

	// Parse shorthand expression when explicit operator is not provided.
	if op == "" && strings.TrimSpace(cfg.Expression) != "" {
		parsedLeft, parsedOp, parsedRight := parseConditionExpression(cfg.Expression)
		left = parsedLeft
		op = parsedOp
		right = parsedRight
	}
	if op == "" {
		op = "truthy"
	}

	matched, err := compareConditionValues(left, op, right)
	if err != nil {
		return conditionEvalResult{}, err
	}

	onFalse := strings.ToLower(strings.TrimSpace(cfg.OnFalse))
	if onFalse == "" {
		if strings.TrimSpace(cfg.JumpToStepID) != "" {
			onFalse = "jump"
		} else {
			onFalse = "stop"
		}
	}
	switch onFalse {
	case "stop", "skip_next", "fail", "jump", "continue":
	default:
		return conditionEvalResult{}, fmt.Errorf("workflows condition: unsupported on_false policy %q", onFalse)
	}

	action := "continue"
	if !matched {
		action = onFalse
	}

	out, _ := json.Marshal(map[string]any{
		"matched":  matched,
		"operator": op,
		"action":   action,
		"on_false": onFalse,
	})

	return conditionEvalResult{
		Matched:      matched,
		Operator:     op,
		OnFalse:      onFalse,
		JumpToStepID: strings.TrimSpace(cfg.JumpToStepID),
		FailMessage:  strings.TrimSpace(cfg.FailMessage),
		Output:       out,
	}, nil
}

func parseConditionExpression(expr string) (any, string, any) {
	s := strings.TrimSpace(expr)
	if s == "" {
		return "", "truthy", nil
	}

	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "not_empty ") {
		return strings.TrimSpace(s[len("not_empty "):]), "not_empty", nil
	}
	if strings.HasPrefix(lower, "empty ") {
		return strings.TrimSpace(s[len("empty "):]), "empty", nil
	}

	// Check multi-character operators before single-character operators.
	operators := []struct {
		token string
		op    string
	}{
		{" not_contains ", "not_contains"},
		{" contains ", "contains"},
		{"!=", "not_equals"},
		{"==", "equals"},
		{">=", "gte"},
		{"<=", "lte"},
		{">", "gt"},
		{"<", "lt"},
	}
	for _, cand := range operators {
		idx := strings.Index(strings.ToLower(s), cand.token)
		if idx >= 0 {
			l := trimConditionQuotes(strings.TrimSpace(s[:idx]))
			r := trimConditionQuotes(strings.TrimSpace(s[idx+len(cand.token):]))
			return l, cand.op, r
		}
	}

	return trimConditionQuotes(s), "truthy", nil
}

func trimConditionQuotes(s string) string {
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
			return s[1 : len(s)-1]
		}
	}
	return s
}

func compareConditionValues(left any, op string, right any) (bool, error) {
	switch op {
	case "equals", "eq", "==":
		if lf, lok := toFloat64(left); lok {
			if rf, rok := toFloat64(right); rok {
				return lf == rf, nil
			}
		}
		return strings.TrimSpace(stringifyTemplateValue(left)) == strings.TrimSpace(stringifyTemplateValue(right)), nil

	case "not_equals", "neq", "!=":
		eq, _ := compareConditionValues(left, "equals", right)
		return !eq, nil

	case "contains":
		ls := strings.ToLower(stringifyTemplateValue(left))
		rs := strings.ToLower(stringifyTemplateValue(right))
		return rs != "" && strings.Contains(ls, rs), nil

	case "not_contains":
		c, _ := compareConditionValues(left, "contains", right)
		return !c, nil

	case "not_empty", "exists":
		return !isConditionValueEmpty(left), nil

	case "empty":
		return isConditionValueEmpty(left), nil

	case "truthy":
		return isConditionValueTruthy(left), nil

	case "falsy":
		return !isConditionValueTruthy(left), nil

	case "gt", ">":
		lf, lok := toFloat64(left)
		rf, rok := toFloat64(right)
		if !lok || !rok {
			return stringifyTemplateValue(left) > stringifyTemplateValue(right), nil
		}
		return lf > rf, nil

	case "gte", ">=":
		lf, lok := toFloat64(left)
		rf, rok := toFloat64(right)
		if !lok || !rok {
			return stringifyTemplateValue(left) >= stringifyTemplateValue(right), nil
		}
		return lf >= rf, nil

	case "lt", "<":
		lf, lok := toFloat64(left)
		rf, rok := toFloat64(right)
		if !lok || !rok {
			return stringifyTemplateValue(left) < stringifyTemplateValue(right), nil
		}
		return lf < rf, nil

	case "lte", "<=":
		lf, lok := toFloat64(left)
		rf, rok := toFloat64(right)
		if !lok || !rok {
			return stringifyTemplateValue(left) <= stringifyTemplateValue(right), nil
		}
		return lf <= rf, nil

	default:
		return false, fmt.Errorf("workflows condition: unsupported operator %q", op)
	}
}

func isConditionValueEmpty(v any) bool {
	if v == nil {
		return true
	}
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x) == ""
	case []any:
		return len(x) == 0
	case map[string]any:
		return len(x) == 0
	default:
		return strings.TrimSpace(stringifyTemplateValue(x)) == ""
	}
}

func isConditionValueTruthy(v any) bool {
	if v == nil {
		return false
	}
	switch x := v.(type) {
	case bool:
		return x
	case float64:
		return x != 0
	case int:
		return x != 0
	case int64:
		return x != 0
	case string:
		s := strings.ToLower(strings.TrimSpace(x))
		return s != "" && s != "false" && s != "0" && s != "no" && s != "null" && s != "none"
	case []any:
		return len(x) > 0
	case map[string]any:
		return len(x) > 0
	default:
		return !isConditionValueEmpty(v)
	}
}

func toFloat64(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case float32:
		return float64(x), true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		return f, err == nil
	default:
		return 0, false
	}
}
