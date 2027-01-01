//! Pure deterministic step evaluation (`Compute`, `Condition`, `when` branch guards)
//! and exact/relative numeric comparison helpers.

use std::cmp::Ordering;
use std::collections::HashMap;

use fdbase_proto::dto::workflows::WorkflowStepSpec;
use fdbase_proto::{AppError, WorkflowStepKind, WorkflowStepStatus};
use serde_json::{Map, Number, Value, json};

use crate::domain::{
    MAX_WHEN_DEPTH, StepEvalOutput, build_approval_metadata, lookup_path, render_template_str,
    resolve_template_string_to_value, resolve_template_value, traverse_json_path,
    value_to_display_string,
};
use crate::pattern::match_safe_regex;

/// Evaluates whether a step should be skipped because of upstream `depends_on` statuses or its
/// `when` branch guard. Returns `Ok(None)` if the step should execute, or `Ok(Some(reason))`
/// if the step should be marked `Skipped`.
pub fn check_step_skip_reason(
    step: &WorkflowStepSpec,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
    step_statuses: &HashMap<String, WorkflowStepStatus>,
) -> Result<Option<String>, AppError> {
    if !step.continue_on_error {
        for dep in &step.depends_on {
            if let Some(status) = step_statuses.get(dep)
                && matches!(
                    status,
                    WorkflowStepStatus::Skipped | WorkflowStepStatus::Failed
                )
            {
                return Ok(Some(format!(
                    "upstream dependency '{dep}' ended with status '{status}'"
                )));
            }
        }
    }

    if let Some(when_expr) = &step.when {
        let should_run = evaluate_when(
            &step.step_key,
            when_expr,
            run_input,
            prior_outputs,
            step_statuses,
        )?;
        if !should_run {
            return Ok(Some("when condition evaluated to false".to_string()));
        }
    }

    Ok(None)
}

/// Evaluates a step's `when` guard expression against `run_input`, `prior_outputs`, and
/// `step_statuses`.
pub fn evaluate_when(
    step_key: &str,
    expr: &Value,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
    step_statuses: &HashMap<String, WorkflowStepStatus>,
) -> Result<bool, AppError> {
    evaluate_when_inner(step_key, expr, run_input, prior_outputs, step_statuses, 0)
}

fn evaluate_when_inner(
    step_key: &str,
    expr: &Value,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
    step_statuses: &HashMap<String, WorkflowStepStatus>,
    depth: usize,
) -> Result<bool, AppError> {
    if depth > MAX_WHEN_DEPTH {
        return Err(AppError::BadRequest(format!(
            "step '{step_key}' when expression exceeds max nesting depth"
        )));
    }
    let Some(obj) = expr.as_object() else {
        return Err(AppError::BadRequest(format!(
            "step '{step_key}' when condition must be a JSON object"
        )));
    };

    if let Some(all) = obj.get("all").and_then(Value::as_array) {
        for child in all {
            if !evaluate_when_inner(
                step_key,
                child,
                run_input,
                prior_outputs,
                step_statuses,
                depth + 1,
            )? {
                return Ok(false);
            }
        }
        return Ok(true);
    }

    if let Some(any) = obj.get("any").and_then(Value::as_array) {
        for child in any {
            if evaluate_when_inner(
                step_key,
                child,
                run_input,
                prior_outputs,
                step_statuses,
                depth + 1,
            )? {
                return Ok(true);
            }
        }
        return Ok(false);
    }

    if let Some(not_expr) = obj.get("not") {
        let inner = evaluate_when_inner(
            step_key,
            not_expr,
            run_input,
            prior_outputs,
            step_statuses,
            depth + 1,
        )?;
        return Ok(!inner);
    }

    if let Some(target_step) = obj.get("step").and_then(Value::as_str) {
        let target = target_step.trim();
        if let Some(expected_status) = obj.get("status").and_then(Value::as_str) {
            let actual_status = step_statuses
                .get(target)
                .map(|s| s.as_str())
                .unwrap_or("pending");
            return Ok(actual_status.eq_ignore_ascii_case(expected_status.trim()));
        }

        let Some(target_out) = prior_outputs.get(target) else {
            return Ok(false);
        };

        if let Some(expected_branch) = obj.get("branch") {
            let expected = resolve_template_value(expected_branch, run_input, prior_outputs);
            let actual = target_out.get("branch").unwrap_or(&Value::Null);
            return Ok(values_equal(actual, &expected));
        }

        if let Some(expected_matched) = obj.get("matched").and_then(Value::as_bool) {
            let actual_matched = target_out
                .get("matched")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            return Ok(actual_matched == expected_matched);
        }

        return Ok(false);
    }

    let (matched, _, _) = eval_condition_expr(step_key, expr, run_input, prior_outputs)?;
    Ok(matched)
}

/// Pure deterministic evaluator for a single workflow step.
pub fn evaluate_step(
    step: &WorkflowStepSpec,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Result<StepEvalOutput, AppError> {
    if step.requires_approval {
        let resolved_config = resolve_template_value(&step.config_json, run_input, prior_outputs);
        let (title, summary, payload_json) =
            build_approval_metadata(step, &resolved_config, run_input, prior_outputs);
        return Ok(StepEvalOutput::NeedsApproval {
            title,
            summary,
            payload_json,
        });
    }

    evaluate_pure_step(step, run_input, prior_outputs)
}

/// Evaluates a step directly without checking `requires_approval`.
pub fn evaluate_pure_step(
    step: &WorkflowStepSpec,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Result<StepEvalOutput, AppError> {
    match step.kind {
        WorkflowStepKind::Compute => eval_compute(step, run_input, prior_outputs),
        WorkflowStepKind::Condition => eval_condition(step, run_input, prior_outputs),
        WorkflowStepKind::Notify => eval_notify(step, run_input, prior_outputs),
        WorkflowStepKind::WriteAction => eval_write_action_preview(step, run_input, prior_outputs),
        WorkflowStepKind::ToolCall
        | WorkflowStepKind::AiPrompt
        | WorkflowStepKind::HttpRequest
        | WorkflowStepKind::Delay => {
            let resolved = resolve_template_value(&step.config_json, run_input, prior_outputs);
            Ok(StepEvalOutput::Completed(resolved))
        }
    }
}

fn eval_compute(
    step: &WorkflowStepSpec,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Result<StepEvalOutput, AppError> {
    let cfg = &step.config_json;
    let op = cfg
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or("echo")
        .trim()
        .to_ascii_lowercase();

    let output = match op.as_str() {
        "add" => {
            let nums = extract_numeric_operands(cfg, run_input, prior_outputs)?;
            let sum: f64 = nums.iter().copied().sum();
            json!({ "operation": "add", "result": f64_to_json_number(sum)? })
        }
        "subtract" => {
            let nums = extract_numeric_operands(cfg, run_input, prior_outputs)?;
            let mut iter = nums.iter().copied();
            let first = iter.next().ok_or_else(|| {
                AppError::BadRequest(format!(
                    "compute step '{}' with operation 'subtract' requires numeric operands",
                    step.step_key
                ))
            })?;
            let result = iter.fold(first, |acc, v| acc - v);
            json!({ "operation": "subtract", "result": f64_to_json_number(result)? })
        }
        "multiply" => {
            let nums = extract_numeric_operands(cfg, run_input, prior_outputs)?;
            let product = nums.iter().copied().fold(1.0_f64, |acc, v| acc * v);
            json!({ "operation": "multiply", "result": f64_to_json_number(product)? })
        }
        "divide" => {
            let nums = extract_numeric_operands(cfg, run_input, prior_outputs)?;
            let mut iter = nums.iter().copied();
            let first = iter.next().ok_or_else(|| {
                AppError::BadRequest(format!(
                    "compute step '{}' with operation 'divide' requires numeric operands",
                    step.step_key
                ))
            })?;
            let mut result = first;
            for divisor in iter {
                if divisor == 0.0 {
                    return Err(AppError::BadRequest(format!(
                        "compute step '{}' division by zero",
                        step.step_key
                    )));
                }
                result /= divisor;
            }
            json!({ "operation": "divide", "result": f64_to_json_number(result)? })
        }
        "round" => {
            let raw_val = cfg
                .get("value")
                .or_else(|| cfg.get("lhs"))
                .or_else(|| cfg.get("a"))
                .ok_or_else(|| {
                    AppError::BadRequest(format!(
                        "compute step '{}' with operation 'round' requires a 'value' operand",
                        step.step_key
                    ))
                })?;
            let resolved = resolve_template_value(raw_val, run_input, prior_outputs);
            let num = value_as_f64(&resolved)?;
            let precision_raw = cfg
                .get("precision")
                .or_else(|| cfg.get("decimals"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if precision_raw > 12 {
                return Err(AppError::BadRequest(format!(
                    "compute step '{}' round precision must be 0..=12",
                    step.step_key
                )));
            }
            let factor = 10_f64.powi(precision_raw as i32);
            let rounded = (num * factor).round() / factor;
            json!({ "operation": "round", "result": f64_to_json_number(rounded)? })
        }
        "concat" => {
            let sep = cfg.get("separator").and_then(Value::as_str).unwrap_or("");
            let values = cfg.get("values").and_then(Value::as_array).ok_or_else(|| {
                AppError::BadRequest(format!(
                    "compute step '{}' with operation 'concat' requires a 'values' array",
                    step.step_key
                ))
            })?;
            let rendered: Vec<String> = values
                .iter()
                .map(|v| {
                    let resolved = resolve_template_value(v, run_input, prior_outputs);
                    value_to_display_string(&resolved)
                })
                .collect();
            json!({ "operation": "concat", "result": rendered.join(sep) })
        }
        "template" => {
            let tpl = cfg.get("template").and_then(Value::as_str).ok_or_else(|| {
                AppError::BadRequest(format!(
                    "compute step '{}' with operation 'template' requires a 'template' string",
                    step.step_key
                ))
            })?;
            let rendered = render_template_str(tpl, run_input, prior_outputs);
            json!({ "operation": "template", "rendered": rendered, "result": rendered })
        }
        "merge" | "set" => {
            let mut merged = Map::new();
            if let Some(sources) = cfg.get("sources").and_then(Value::as_array) {
                for src in sources {
                    if let Value::Object(obj) =
                        resolve_template_value(src, run_input, prior_outputs)
                    {
                        merged.extend(obj);
                    }
                }
            }
            if let Some(base) = cfg.get("base")
                && let Value::Object(obj) = resolve_template_value(base, run_input, prior_outputs)
            {
                merged.extend(obj);
            }
            if let Some(fields) = cfg.get("fields").or_else(|| cfg.get("values"))
                && let Value::Object(obj) = resolve_template_value(fields, run_input, prior_outputs)
            {
                merged.extend(obj);
            }
            Value::Object(merged)
        }
        "json_extract" => {
            let path = cfg
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(format!(
                        "compute step '{}' with operation 'json_extract' requires a 'path' string",
                        step.step_key
                    ))
                })?;
            let extracted = if let Some(source_val) = cfg.get("source") {
                let resolved_src = resolve_template_value(source_val, run_input, prior_outputs);
                traverse_json_path(&resolved_src, path)
            } else {
                lookup_path(path, run_input, prior_outputs)
            };
            let found = extracted.is_some();
            let result = match extracted {
                Some(v) => v,
                None => cfg
                    .get("default")
                    .map(|d| resolve_template_value(d, run_input, prior_outputs))
                    .unwrap_or(Value::Null),
            };
            json!({ "operation": "json_extract", "found": found, "result": result })
        }
        "echo" => {
            let target = cfg
                .get("payload")
                .or_else(|| cfg.get("value"))
                .or_else(|| cfg.get("fields"));
            if let Some(val) = target {
                resolve_template_value(val, run_input, prior_outputs)
            } else {
                let mut resolved = resolve_template_value(cfg, run_input, prior_outputs);
                if let Value::Object(ref mut map) = resolved {
                    map.remove("operation");
                }
                resolved
            }
        }
        other => {
            return Err(AppError::BadRequest(format!(
                "unsupported compute operation '{other}' in step '{}'",
                step.step_key
            )));
        }
    };

    Ok(StepEvalOutput::Completed(output))
}

fn eval_condition(
    step: &WorkflowStepSpec,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Result<StepEvalOutput, AppError> {
    let cfg = &step.config_json;
    let (matched, field, actual) =
        eval_condition_expr(&step.step_key, cfg, run_input, prior_outputs)?;
    let branch = if matched {
        cfg.get("true_branch")
            .and_then(Value::as_str)
            .unwrap_or("true")
    } else {
        cfg.get("false_branch")
            .and_then(Value::as_str)
            .unwrap_or("false")
    };
    Ok(StepEvalOutput::Completed(json!({
        "matched": matched,
        "branch": branch,
        "field": field,
        "actual": actual,
    })))
}

fn eval_condition_expr(
    step_key: &str,
    cfg: &Value,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Result<(bool, String, Value), AppError> {
    let field = cfg.get("field").and_then(Value::as_str).ok_or_else(|| {
        AppError::BadRequest(format!(
            "condition step '{step_key}' requires a 'field' string"
        ))
    })?;

    let looked_up = if field.trim().starts_with("{{") && field.trim().ends_with("}}") {
        let resolved = resolve_template_string_to_value(field, run_input, prior_outputs);
        if resolved.is_null() {
            None
        } else {
            Some(resolved)
        }
    } else {
        lookup_path(field, run_input, prior_outputs)
    };
    let actual = looked_up.clone().unwrap_or(Value::Null);

    let matched = if let Some(expected) = cfg.get("eq") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        values_equal(&actual, &rhs)
    } else if let Some(expected) = cfg.get("neq") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        !values_equal(&actual, &rhs)
    } else if let Some(expected) = cfg.get("gt") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        compare_numbers(&actual, &rhs).is_some_and(Ordering::is_gt)
    } else if let Some(expected) = cfg.get("gte") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        compare_numbers(&actual, &rhs).is_some_and(|ord| ord.is_gt() || ord.is_eq())
            || values_equal(&actual, &rhs)
    } else if let Some(expected) = cfg.get("lt") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        compare_numbers(&actual, &rhs).is_some_and(Ordering::is_lt)
    } else if let Some(expected) = cfg.get("lte") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        compare_numbers(&actual, &rhs).is_some_and(|ord| ord.is_lt() || ord.is_eq())
            || values_equal(&actual, &rhs)
    } else if let Some(expected) = cfg.get("contains") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        value_contains(&actual, &rhs)
    } else if let Some(expected) = cfg.get("in") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        value_in(&actual, &rhs)
    } else if let Some(expected) = cfg.get("exists") {
        let want_exists = expected.as_bool().ok_or_else(|| {
            AppError::BadRequest(format!(
                "condition step '{step_key}' 'exists' operator requires a boolean"
            ))
        })?;
        let does_exist = looked_up.is_some_and(|v| !v.is_null());
        does_exist == want_exists
    } else if let Some(expected) = cfg.get("regex") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        let pattern = rhs.as_str().ok_or_else(|| {
            AppError::BadRequest(format!(
                "condition step '{step_key}' 'regex' operator requires a pattern string"
            ))
        })?;
        let text = value_to_display_string(&actual);
        match_safe_regex(pattern, &text)?
    } else {
        return Err(AppError::BadRequest(format!(
            "condition step '{step_key}' requires one of: eq, neq, gt, gte, lt, lte, contains, in, exists, regex"
        )));
    };

    Ok((matched, field.to_string(), actual))
}

fn eval_notify(
    step: &WorkflowStepSpec,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Result<StepEvalOutput, AppError> {
    let cfg = &step.config_json;
    let channel = cfg
        .get("channel")
        .and_then(Value::as_str)
        .unwrap_or("in_app")
        .trim()
        .to_string();
    let raw_message = cfg
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or(&step.name);
    let message = render_template_str(raw_message, run_input, prior_outputs);
    Ok(StepEvalOutput::Completed(json!({
        "delivered": true,
        "channel": channel,
        "message": message,
    })))
}

fn eval_write_action_preview(
    step: &WorkflowStepSpec,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Result<StepEvalOutput, AppError> {
    let cfg = &step.config_json;
    let action = cfg
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("write_action")
        .trim()
        .to_string();
    let raw_payload = cfg.get("payload").unwrap_or(cfg);
    let payload_json = resolve_template_value(raw_payload, run_input, prior_outputs);
    Ok(StepEvalOutput::Completed(json!({
        "executed": true,
        "action": action,
        "payload": payload_json,
    })))
}

fn extract_numeric_operands(
    cfg: &Value,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Result<Vec<f64>, AppError> {
    if let Some(arr) = cfg.get("values").and_then(Value::as_array) {
        if arr.is_empty() {
            return Err(AppError::BadRequest(
                "arithmetic compute step requires non-empty 'values'".into(),
            ));
        }
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let resolved = resolve_template_value(item, run_input, prior_outputs);
            out.push(value_as_f64(&resolved)?);
        }
        return Ok(out);
    }

    let left = cfg
        .get("lhs")
        .or_else(|| cfg.get("a"))
        .or_else(|| cfg.get("left"))
        .or_else(|| cfg.get("value"));
    let right = cfg
        .get("rhs")
        .or_else(|| cfg.get("b"))
        .or_else(|| cfg.get("right"))
        .or_else(|| cfg.get("factor"))
        .or_else(|| cfg.get("delta"));

    match (left, right) {
        (Some(l), Some(r)) => {
            let rl = resolve_template_value(l, run_input, prior_outputs);
            let rr = resolve_template_value(r, run_input, prior_outputs);
            Ok(vec![value_as_f64(&rl)?, value_as_f64(&rr)?])
        }
        _ => Err(AppError::BadRequest(
            "arithmetic compute step requires 'values' array or 'lhs'/'rhs' operands".into(),
        )),
    }
}

fn value_as_i64(val: &Value) -> Option<i64> {
    match val {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn value_as_u64(val: &Value) -> Option<u64> {
    match val {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn value_as_f64(val: &Value) -> Result<f64, AppError> {
    match val {
        Value::Number(n) => n
            .as_f64()
            .ok_or_else(|| AppError::BadRequest(format!("invalid numeric operand '{n}'"))),
        Value::String(s) => s
            .trim()
            .parse::<f64>()
            .map_err(|_| AppError::BadRequest(format!("non-numeric operand '{s}'"))),
        other => Err(AppError::BadRequest(format!(
            "expected numeric operand, got '{other}'"
        ))),
    }
}

fn f64_to_json_number(v: f64) -> Result<Value, AppError> {
    if !v.is_finite() {
        return Err(AppError::BadRequest(
            "arithmetic compute result is not finite".into(),
        ));
    }
    if v.fract() == 0.0 && v >= (i64::MIN as f64) && v <= (i64::MAX as f64) {
        return Ok(Value::Number(Number::from(v as i64)));
    }
    Number::from_f64(v)
        .map(Value::Number)
        .ok_or_else(|| AppError::BadRequest("failed converting arithmetic result to JSON".into()))
}

fn values_equal(a: &Value, b: &Value) -> bool {
    if a == b {
        return true;
    }
    if let (Some(ia), Some(ib)) = (value_as_i64(a), value_as_i64(b)) {
        return ia == ib;
    }
    if let (Some(ua), Some(ub)) = (value_as_u64(a), value_as_u64(b)) {
        return ua == ub;
    }
    if let (Ok(na), Ok(nb)) = (value_as_f64(a), value_as_f64(b)) {
        if !na.is_finite() || !nb.is_finite() {
            return false;
        }
        let scale = na.abs().max(nb.abs()).max(1.0);
        return (na - nb).abs() <= 4.0 * f64::EPSILON * scale;
    }
    false
}

fn compare_numbers(a: &Value, b: &Value) -> Option<Ordering> {
    if let (Some(ia), Some(ib)) = (value_as_i64(a), value_as_i64(b)) {
        return Some(ia.cmp(&ib));
    }
    if let (Some(ua), Some(ub)) = (value_as_u64(a), value_as_u64(b)) {
        return Some(ua.cmp(&ub));
    }
    let na = value_as_f64(a).ok()?;
    let nb = value_as_f64(b).ok()?;
    na.partial_cmp(&nb)
}

fn value_contains(haystack: &Value, needle: &Value) -> bool {
    match haystack {
        Value::String(s) => s.contains(&value_to_display_string(needle)),
        Value::Array(items) => items.iter().any(|item| values_equal(item, needle)),
        _ => false,
    }
}

fn value_in(needle: &Value, container: &Value) -> bool {
    match container {
        Value::Array(items) => items.iter().any(|item| values_equal(needle, item)),
        Value::String(s) => s.contains(&value_to_display_string(needle)),
        _ => false,
    }
}
