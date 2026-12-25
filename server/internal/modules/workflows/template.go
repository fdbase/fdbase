package workflows

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

var (
	templateOpenBytes = []byte("{{")
	conditionOperators = [...]struct {
		token string
		op    string
	}{
		{" not_contains ", "not_contains"},
		{" contains ", "contains"},
		{" starts_with ", "starts_with"},
		{" ends_with ", "ends_with"},
		{"!=", "not_equals"},
		{"==", "equals"},
		{">=", "gte"},
		{"<=", "lte"},
		{">", "gt"},
		{"<", "lt"},
	}
)

// lazyTemplateContext resolves `trigger.*`, `steps.<id>.*`, `workflow.*`, `run.*`, `space.*`, `org.*`
// lazily on demand so unreferenced previous step outputs are never JSON-unmarshaled.
type lazyTemplateContext struct {
	sc            StepContext
	triggerLoaded bool
	triggerVal    any
	stepsLoaded   map[string]any
}

func (lc *lazyTemplateContext) resolvePath(path string) (any, bool) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, false
	}
	var head, rest string
	if dot := strings.IndexByte(path, '.'); dot >= 0 {
		head = strings.TrimSpace(path[:dot])
		rest = path[dot+1:]
	} else {
		head = path
	}
	if head == "" {
		return nil, false
	}

	var cur any
	switch head {
	case "trigger":
		if !lc.triggerLoaded {
			lc.triggerLoaded = true
			lc.triggerVal = map[string]any{}
			if len(lc.sc.TriggerEvent) > 0 {
				var tmp any
				if err := json.Unmarshal(lc.sc.TriggerEvent, &tmp); err == nil && tmp != nil {
					lc.triggerVal = tmp
				}
			}
		}
		cur = lc.triggerVal
	case "steps", "nodes":
		if rest == "" {
			// Full steps/nodes map requested.
			all := make(map[string]any, len(lc.sc.PreviousOutputs))
			for k := range lc.sc.PreviousOutputs {
				all[k] = lc.loadStepOutput(k)
			}
			return all, true
		}
		var stepKey string
		if dot := strings.IndexByte(rest, '.'); dot >= 0 {
			stepKey = strings.TrimSpace(rest[:dot])
			rest = rest[dot+1:]
		} else {
			stepKey = strings.TrimSpace(rest)
			rest = ""
		}
		if stepKey == "" {
			return nil, false
		}
		if _, exists := lc.sc.PreviousOutputs[stepKey]; !exists {
			return nil, false
		}
		cur = lc.loadStepOutput(stepKey)
	case "vars":
		if lc.sc.Vars == nil {
			return nil, false
		}
		cur = lc.sc.Vars
	case "item":
		if lc.sc.LoopItem == nil {
			return nil, false
		}
		cur = lc.sc.LoopItem
	case "index":
		if lc.sc.LoopIndex == nil {
			return lc.sc.IterationIndex, true
		}
		return *lc.sc.LoopIndex, true
	case "loop":
		idxVal := lc.sc.IterationIndex
		if lc.sc.LoopIndex != nil {
			idxVal = *lc.sc.LoopIndex
		}
		cur = map[string]any{
			"item":  lc.sc.LoopItem,
			"index": idxVal,
		}
	case "workflow":
		if rest == "" {
			return map[string]any{"id": lc.sc.WorkflowID, "name": lc.sc.WorkflowName}, true
		}
		switch strings.TrimSpace(rest) {
		case "id":
			return lc.sc.WorkflowID, true
		case "name":
			return lc.sc.WorkflowName, true
		default:
			return nil, false
		}
	case "run":
		if rest == "" {
			return map[string]any{"id": lc.sc.RunID, "depth": lc.sc.Depth, "step_index": lc.sc.StepIndex}, true
		}
		switch strings.TrimSpace(rest) {
		case "id":
			return lc.sc.RunID, true
		case "depth":
			return lc.sc.Depth, true
		case "step_index":
			return lc.sc.StepIndex, true
		default:
			return nil, false
		}
	case "space":
		if rest == "" {
			return map[string]any{"id": lc.sc.SpaceID, "slug": lc.sc.SpaceSlug}, true
		}
		switch strings.TrimSpace(rest) {
		case "id":
			return lc.sc.SpaceID, true
		case "slug":
			return lc.sc.SpaceSlug, true
		default:
			return nil, false
		}
	case "org":
		if rest == "" {
			return map[string]any{"id": lc.sc.OrgID}, true
		}
		if strings.TrimSpace(rest) == "id" {
			return lc.sc.OrgID, true
		}
		return nil, false
	default:
		return nil, false
	}

	if rest == "" {
		return cur, true
	}
	return walkTemplateValue(cur, rest)
}

func (lc *lazyTemplateContext) loadStepOutput(key string) any {
	if lc.stepsLoaded != nil {
		if val, ok := lc.stepsLoaded[key]; ok {
			return val
		}
	} else {
		lc.stepsLoaded = make(map[string]any, 4)
	}
	raw := lc.sc.PreviousOutputs[key]
	var tmp any
	if len(raw) > 0 && json.Unmarshal(raw, &tmp) == nil {
		lc.stepsLoaded[key] = tmp
		return tmp
	}
	empty := map[string]any{}
	lc.stepsLoaded[key] = empty
	return empty
}

func walkTemplateValue(cur any, rem string) (any, bool) {
	for {
		var part string
		var more bool
		if dot := strings.IndexByte(rem, '.'); dot >= 0 {
			part = strings.TrimSpace(rem[:dot])
			rem = rem[dot+1:]
			more = true
		} else {
			part = strings.TrimSpace(rem)
			rem = ""
		}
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
		if !more {
			return cur, true
		}
	}
}

// InterpolateStepConfig resolves `{{trigger.*}}`, `{{steps.<step_id>.*}}`, `{{workflow.*}}`,
// `{{run.*}}`, and `{{space.*}}` template placeholders recursively across a step's JSON config.
// When an entire JSON string field equals a single placeholder (e.g. `"{{trigger.amount}}"`),
// non-string scalar/object/array values preserve their native JSON type; embedded placeholders
// inside larger strings are cleanly formatted as text.
func InterpolateStepConfig(cfg json.RawMessage, sc StepContext) json.RawMessage {
	if len(cfg) == 0 || !bytes.Contains(cfg, templateOpenBytes) {
		return cfg
	}

	var parsed any
	if err := json.Unmarshal(cfg, &parsed); err != nil {
		return cfg
	}

	lc := &lazyTemplateContext{sc: sc}
	interpolated := interpolateValueInPlace(parsed, lc)
	out, err := json.Marshal(interpolated)
	if err != nil {
		return cfg
	}
	return json.RawMessage(out)
}

func interpolateValueInPlace(v any, lc *lazyTemplateContext) any {
	switch x := v.(type) {
	case map[string]any:
		for k, val := range x {
			x[k] = interpolateValueInPlace(val, lc)
		}
		return x
	case []any:
		for i, val := range x {
			x[i] = interpolateValueInPlace(val, lc)
		}
		return x
	case string:
		return interpolateStringWithResolver(x, lc.resolvePath)
	default:
		return v
	}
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
		"nodes":   stepsMap,
		"vars":    sc.Vars,
		"item":    sc.LoopItem,
		"index":   sc.IterationIndex,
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
	return interpolateStringWithResolver(s, func(path string) (any, bool) {
		return resolveTemplatePath(root, path)
	})
}

// interpolateStringWithResolver scans `{{ ... }}` placeholders in a single zero-regex pass
// preserving exact `\{\{\s*([^{}]+?)\s*\}\}` semantics.
func interpolateStringWithResolver(s string, resolve func(path string) (any, bool)) any {
	firstOpen := strings.Index(s, "{{")
	if firstOpen < 0 {
		return s
	}

	// Fast check for exact single placeholder covering the entire trimmed string: preserve native JSON type.
	trimmed := strings.TrimSpace(s)
	if len(trimmed) > 4 && strings.HasPrefix(trimmed, "{{") && strings.HasSuffix(trimmed, "}}") {
		inner := trimmed[2 : len(trimmed)-2]
		if strings.IndexByte(inner, '{') < 0 && strings.IndexByte(inner, '}') < 0 {
			val, ok := resolve(strings.TrimSpace(inner))
			if !ok {
				return ""
			}
			return val
		}
	}

	var sb strings.Builder
	sb.Grow(len(s))
	pos := 0
	for pos < len(s) {
		openRel := strings.Index(s[pos:], "{{")
		if openRel < 0 {
			sb.WriteString(s[pos:])
			break
		}
		openIdx := pos + openRel
		// Scan from openIdx+2 until we see '{' or '}' to enforce [^{}]+?.
		j := openIdx + 2
		for j < len(s) && s[j] != '{' && s[j] != '}' {
			j++
		}
		if j > openIdx+2 && j+1 < len(s) && s[j] == '}' && s[j+1] == '}' {
			// Valid match s[openIdx : j+2].
			sb.WriteString(s[pos:openIdx])
			val, ok := resolve(strings.TrimSpace(s[openIdx+2 : j]))
			if ok && val != nil {
				sb.WriteString(stringifyTemplateValue(val))
			}
			pos = j + 2
			continue
		}
		// Not a valid {{[^{}]+}} token starting at openIdx; advance past openIdx.
		// If s[j] == '{' immediately at openIdx+2 (e.g. "{{{var}}}"), advance by 1 so the
		// inner "{{" at openIdx+1 is scanned next (matching regex `\{\{\s*([^{}]+?)\s*\}\}`).
		nextPos := openIdx + 2
		if j < len(s) && s[j] == '{' {
			if j == openIdx+2 {
				nextPos = openIdx + 1
			} else {
				nextPos = j
			}
		}
		sb.WriteString(s[pos:nextPos])
		pos = nextPos
	}
	return sb.String()
}

func resolveTemplatePath(root map[string]any, path string) (any, bool) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, false
	}
	return walkTemplateValue(root, path)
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

	out, _ := json.Marshal(struct {
		Action   string `json:"action"`
		Matched  bool   `json:"matched"`
		OnFalse  string `json:"on_false"`
		Operator string `json:"operator"`
	}{
		Action:   action,
		Matched:  matched,
		OnFalse:  onFalse,
		Operator: op,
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
	if strings.HasPrefix(lower, "is_not_empty ") {
		return strings.TrimSpace(s[len("is_not_empty "):]), "not_empty", nil
	}
	if strings.HasPrefix(lower, "not_exists ") {
		return strings.TrimSpace(s[len("not_exists "):]), "not_exists", nil
	}
	if strings.HasPrefix(lower, "exists ") {
		return strings.TrimSpace(s[len("exists "):]), "exists", nil
	}
	if strings.HasPrefix(lower, "is_empty ") {
		return strings.TrimSpace(s[len("is_empty "):]), "is_empty", nil
	}
	if strings.HasPrefix(lower, "empty ") {
		return strings.TrimSpace(s[len("empty "):]), "empty", nil
	}

	// Check multi-character operators before single-character operators (reusing lower once).
	for _, cand := range conditionOperators {
		idx := strings.Index(lower, cand.token)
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

	case "starts_with":
		ls := strings.ToLower(stringifyTemplateValue(left))
		rs := strings.ToLower(stringifyTemplateValue(right))
		return rs != "" && strings.HasPrefix(ls, rs), nil

	case "ends_with":
		ls := strings.ToLower(stringifyTemplateValue(left))
		rs := strings.ToLower(stringifyTemplateValue(right))
		return rs != "" && strings.HasSuffix(ls, rs), nil

	case "not_empty", "is_not_empty", "exists":
		return !isConditionValueEmpty(left), nil

	case "empty", "is_empty", "not_exists":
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
