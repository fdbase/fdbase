package ontology

import (
	"fmt"

	"github.com/expr-lang/expr/vm"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// buildProjectedTargetsCompiled evaluates each mutate_object effect's compiled patch ONCE,
// updates projected target state in order, and returns the shared evalEnv + evaluated patches
// for zero-re-eval reuse across stagingDiff and commit.
func buildProjectedTargetsCompiled(
	cat *CompiledActionType,
	params map[string]any,
	targets map[string]map[string]any,
	principal extsdk.Principal,
) (map[string]map[string]any, map[string]any, []evaluatedActionEffect) {
	projected := make(map[string]map[string]any, len(targets))
	for k, v := range targets {
		projected[k] = cloneMapShallow(v)
	}
	evalEnv := buildActionEvalEnv(params, targets, projected, principal)
	evalEffects := make([]evaluatedActionEffect, len(cat.Effects))
	for idx, ce := range cat.Effects {
		if ce.Def.Kind != extsdk.EffectMutateObject {
			continue
		}
		proj, exists := projected[ce.Def.Target]
		if !exists {
			continue
		}
		patch := evalCompiledPatchMap(ce.Patch, evalEnv)
		for k, v := range patch {
			proj[k] = v
		}
		evalEffects[idx] = evaluatedActionEffect{
			evaluated: true,
			patch:     patch,
		}
	}
	return projected, evalEnv, evalEffects
}

func buildActionEvalEnv(
	params map[string]any,
	targets map[string]map[string]any,
	projected map[string]map[string]any,
	principal extsdk.Principal,
) map[string]any {
	pAttrs := principal.Attrs
	if pAttrs == nil {
		pAttrs = map[string]any{}
	}
	return map[string]any{
		"params":    params,
		"target":    targets,
		"projected": projected,
		"principal": map[string]any{
			"user_id": principal.UserID,
			"org_id":  principal.OrgID,
			"role":    principal.Role,
			"scopes":  principal.Scopes,
			"attrs":   pAttrs,
		},
	}
}

func evalActionExpr(expression string, env map[string]any) (any, error) {
	prog, err := compileActionExpr(expression)
	if err != nil {
		return nil, err
	}
	return runCompiledExpr(prog, env)
}

func evalCompiledActionBool(rawExpr string, prog *vm.Program, compileErr error, env map[string]any) (bool, error) {
	if compileErr != nil {
		return false, compileErr
	}
	val, err := runCompiledExpr(prog, env)
	if err != nil {
		return false, err
	}
	b, ok := val.(bool)
	if !ok {
		return false, fmt.Errorf("%w: expression %q did not evaluate to boolean", ErrInvalidInput, rawExpr)
	}
	return b, nil
}

func evaluateActionValidationsCompiled(cat *CompiledActionType, env map[string]any) ([]ValidationFailure, error) {
	var failures []ValidationFailure
	for _, v := range cat.Validations {
		ok, err := evalCompiledActionBool(v.Expr, v.Prog, v.Err, env)
		if err != nil {
			return nil, fmt.Errorf("validation %q: %w", v.Expr, err)
		}
		if !ok {
			failures = append(failures, ValidationFailure{
				Expr:    v.Expr,
				Message: v.Message,
			})
		}
	}
	return failures, nil
}

func evaluateHITLGateCompiled(cat *CompiledActionType, env map[string]any) (bool, []string, error) {
	actDef := cat.Def
	if actDef.HITL != nil {
		if actDef.HITL.AlwaysRequire {
			return true, append([]string(nil), actDef.HITL.ApproverRoles...), nil
		}
		if cat.HITLCondition != nil {
			triggered, err := evalCompiledActionBool(cat.HITLCondition.Raw, cat.HITLCondition.Prog, cat.HITLCondition.Err, env)
			if err != nil {
				return false, nil, fmt.Errorf("hitl.requireApprovalWhen: %w", err)
			}
			if triggered {
				return true, append([]string(nil), actDef.HITL.ApproverRoles...), nil
			}
		}
	}
	if actDef.RiskLevel == extsdk.RiskL3 {
		var roles []string
		if actDef.HITL != nil {
			roles = append([]string(nil), actDef.HITL.ApproverRoles...)
		}
		return true, roles, nil
	}
	return false, nil, nil
}

func evalCompiledPatchMap(pm *CompiledPatchMap, env map[string]any) map[string]any {
	if pm == nil || len(pm.Entries) == 0 {
		return map[string]any{}
	}
	out := make(map[string]any, len(pm.Entries))
	for _, entry := range pm.Entries {
		out[entry.Key] = evalCompiledPatchValue(entry.Val, env)
	}
	return out
}

func evalCompiledPatchValue(v CompiledPatchValue, env map[string]any) any {
	if v.IsExpr && v.Prog != nil {
		if res, err := runCompiledExpr(v.Prog, env); err == nil {
			return res
		}
		return v.Literal
	}
	if v.Map != nil {
		return evalCompiledPatchMap(v.Map, env)
	}
	return v.Literal
}

func evalCompiledStringOrExpr(cv *CompiledPatchValue, raw string, env map[string]any) string {
	var val any
	if cv != nil {
		val = evalCompiledPatchValue(*cv, env)
	} else {
		val = evalPatchValue(raw, env)
	}
	if val == nil {
		return ""
	}
	return fastStringVal(val)
}
