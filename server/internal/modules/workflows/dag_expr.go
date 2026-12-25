package workflows

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"github.com/expr-lang/expr"
	"github.com/expr-lang/expr/vm"
)

const (
	maxWorkflowExprASTNodes = 256
	maxWorkflowExprLength   = 4096
	maxCompiledExprCache    = 1024
)

var (
	exprCacheMu sync.RWMutex
	exprCache   = make(map[string]*vm.Program, 64)
)

// safeExprFunctions defines the strict allowlisted pure functions available inside
// Workflow v2 expr-lang expressions (no syscalls, no filesystem, no network, no os.Environ).
var safeExprFunctions = map[string]any{
	"len": func(v any) int {
		switch x := v.(type) {
		case nil:
			return 0
		case string:
			return len(x)
		case []any:
			return len(x)
		case []string:
			return len(x)
		case map[string]any:
			return len(x)
		default:
			return 0
		}
	},
	"lower": func(v any) string {
		return strings.ToLower(stringifyTemplateValue(v))
	},
	"upper": func(v any) string {
		return strings.ToUpper(stringifyTemplateValue(v))
	},
	"trim": func(v any) string {
		return strings.TrimSpace(stringifyTemplateValue(v))
	},
	"hasPrefix": func(s, prefix any) bool {
		return strings.HasPrefix(stringifyTemplateValue(s), stringifyTemplateValue(prefix))
	},
	"hasSuffix": func(s, suffix any) bool {
		return strings.HasSuffix(stringifyTemplateValue(s), stringifyTemplateValue(suffix))
	},
	"includes": func(s, sub any) bool {
		return strings.Contains(stringifyTemplateValue(s), stringifyTemplateValue(sub))
	},
	"hasKey": func(m any, key string) bool {
		mp, ok := m.(map[string]any)
		if !ok {
			return false
		}
		_, exists := mp[key]
		return exists
	},
	"coalesce": func(args ...any) any {
		for _, a := range args {
			if !isConditionValueEmpty(a) {
				return a
			}
		}
		return nil
	},
	"string": func(v any) string {
		return stringifyTemplateValue(v)
	},
	"float": func(v any) float64 {
		f, _ := toFloat64(v)
		return f
	},
	"int": func(v any) int64 {
		f, _ := toFloat64(v)
		return int64(f)
	},
	"bool": func(v any) bool {
		return isConditionValueTruthy(v)
	},
	"isEmpty": func(v any) bool {
		return isConditionValueEmpty(v)
	},
}

func compileWorkflowExpr(expression string) (*vm.Program, error) {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: expression is empty", ErrInvalidInput)
	}
	if len(trimmed) > maxWorkflowExprLength {
		return nil, fmt.Errorf("%w: expression exceeds max length of %d bytes", ErrInvalidInput, maxWorkflowExprLength)
	}

	exprCacheMu.RLock()
	prog, ok := exprCache[trimmed]
	exprCacheMu.RUnlock()
	if ok {
		return prog, nil
	}

	compiled, err := expr.Compile(
		trimmed,
		expr.DisableAllBuiltins(),
		expr.MaxNodes(maxWorkflowExprASTNodes),
		expr.AllowUndefinedVariables(),
	)
	if err != nil {
		return nil, fmt.Errorf("%w: compile expression %q: %v", ErrInvalidInput, trimmed, err)
	}

	exprCacheMu.Lock()
	if len(exprCache) >= maxCompiledExprCache {
		// Evict entire cache when full to keep memory strictly bounded.
		exprCache = make(map[string]*vm.Program, 64)
	}
	exprCache[trimmed] = compiled
	exprCacheMu.Unlock()

	return compiled, nil
}

// EvaluateExpr safely compiles (with bounded AST size & disabled dangerous builtins)
// and evaluates an expr-lang expression against the provided variable environment.
func EvaluateExpr(expression string, env map[string]any) (any, error) {
	prog, err := compileWorkflowExpr(expression)
	if err != nil {
		return nil, err
	}
	runEnv := make(map[string]any, len(env)+len(safeExprFunctions)+8)
	// Always provide safe default namespaces so undefined lookups never panic.
	runEnv["nodes"] = map[string]any{}
	runEnv["steps"] = runEnv["nodes"]
	runEnv["trigger"] = map[string]any{}
	runEnv["vars"] = map[string]any{}
	runEnv["env"] = map[string]any{}
	runEnv["item"] = nil
	runEnv["index"] = 0
	for k, v := range safeExprFunctions {
		runEnv[k] = v
	}
	for k, v := range env {
		// Do not allow caller env to override protected builtin helper names unless intended data keys.
		runEnv[k] = v
	}
	if nodesVal, ok := runEnv["nodes"]; ok {
		if _, hasSteps := runEnv["steps"]; !hasSteps {
			runEnv["steps"] = nodesVal
		}
	} else if stepsVal, ok := runEnv["steps"]; ok {
		runEnv["nodes"] = stepsVal
	}

	out, err := expr.Run(prog, runEnv)
	if err != nil {
		return nil, fmt.Errorf("workflows expr: evaluate %q: %w", strings.TrimSpace(expression), err)
	}
	return out, nil
}

// EvaluateBoolExpr evaluates a safe expression and converts the result using workflow truthiness rules.
func EvaluateBoolExpr(expression string, env map[string]any) (bool, error) {
	val, err := EvaluateExpr(expression, env)
	if err != nil {
		return false, err
	}
	return isConditionValueTruthy(val), nil
}

// BuildExprEnv builds the standard Workflow v2 expression environment from StepContext and optional frame state.
// Both `nodes` and `steps` point to the exact same map so v1 and v2 expressions interoperate seamlessly.
// `env` is a safe, read-only workflow metadata map and NEVER exposes host process os.Environ().
func BuildExprEnv(sc StepContext, vars map[string]any, loopItem any, loopIndex int) map[string]any {
	var triggerVal any = map[string]any{}
	if len(sc.TriggerEvent) > 0 {
		var parsed any
		if err := json.Unmarshal(sc.TriggerEvent, &parsed); err == nil && parsed != nil {
			triggerVal = parsed
		}
	}

	nodesMap := make(map[string]any, len(sc.PreviousOutputs))
	for k, raw := range sc.PreviousOutputs {
		var parsed any
		if len(raw) > 0 && json.Unmarshal(raw, &parsed) == nil {
			nodesMap[k] = parsed
		} else {
			nodesMap[k] = map[string]any{}
		}
	}

	varsCopy := make(map[string]any, len(vars))
	for k, v := range vars {
		varsCopy[k] = v
	}

	return map[string]any{
		"nodes":   nodesMap,
		"steps":   nodesMap,
		"trigger": triggerVal,
		"vars":    varsCopy,
		"item":    loopItem,
		"index":   loopIndex,
		"loop": map[string]any{
			"item":  loopItem,
			"index": loopIndex,
		},
		"env": map[string]any{
			"org_id":        sc.OrgID,
			"space_id":      sc.SpaceID,
			"space_slug":    sc.SpaceSlug,
			"workflow_id":   sc.WorkflowID,
			"workflow_name": sc.WorkflowName,
			"run_id":        sc.RunID,
		},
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
