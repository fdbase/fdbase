//! Pure domain validation, deterministic Kahn DAG topological ordering, runtime context
//! reconstruction, template interpolation, and deterministic step evaluation.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};

use fdbase_proto::dto::workflows::{WorkflowStepRunSummary, WorkflowStepSpec};
use fdbase_proto::{AppError, WorkflowStepKind, WorkflowStepStatus};
use serde_json::{Map, Number, Value, json};
use sha2::{Digest, Sha256};

/// Maximum number of steps allowed in a single workflow definition.
pub const MAX_WORKFLOW_STEPS: usize = 64;
/// Maximum character length of a workflow definition name.
pub const MAX_WORKFLOW_NAME_LEN: usize = 160;
/// Maximum character length of a step key identifier.
pub const MAX_STEP_KEY_LEN: usize = 64;

/// Non-persisted runtime execution context rebuilt strictly from PG17 `workflow_runs.input_json`
/// and persisted `workflow_step_runs` outputs. Zero hidden in-memory-only state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowRuntimeContext {
    pub run_input: Value,
    pub prior_outputs: HashMap<String, Value>,
}

impl WorkflowRuntimeContext {
    /// Reconstructs runtime state exclusively from persisted run input and step runs.
    #[must_use]
    pub fn from_persisted(run_input: Value, step_runs: &[WorkflowStepRunSummary]) -> Self {
        let mut prior_outputs = HashMap::new();
        for step in step_runs {
            if step.status == WorkflowStepStatus::Succeeded {
                prior_outputs.insert(step.step_key.clone(), step.output_json.clone());
            }
        }
        Self {
            run_input,
            prior_outputs,
        }
    }

    /// Records a newly committed step output into the in-flight runtime map.
    pub fn record_step_output(&mut self, step_key: String, output: Value) {
        self.prior_outputs.insert(step_key, output);
    }
}

/// Deterministic outcome produced by evaluating a single workflow step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepEvalOutput {
    Completed(Value),
    NeedsApproval {
        title: String,
        summary: String,
        payload_json: Value,
    },
}

/// Validates and trims a workflow definition name.
pub fn validate_workflow_name(name: &str) -> Result<String, AppError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "workflow name must not be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_WORKFLOW_NAME_LEN {
        return Err(AppError::BadRequest(format!(
            "workflow name exceeds {MAX_WORKFLOW_NAME_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates a single step key (`[a-zA-Z0-9_-]`, 1..=64 chars).
pub fn validate_step_key(key: &str) -> Result<String, AppError> {
    let trimmed = key.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_STEP_KEY_LEN {
        return Err(AppError::BadRequest(format!(
            "step_key '{}' must be 1..={MAX_STEP_KEY_LEN} characters",
            key
        )));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(AppError::BadRequest(format!(
            "step_key '{trimmed}' may only contain ASCII letters, digits, '_', or '-'"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates a workflow's step list: non-empty, `<= 64` steps, valid unique `step_key`s,
/// valid `depends_on` references, no self-dependencies, and strictly acyclic (DAG).
pub fn validate_steps(steps: &[WorkflowStepSpec]) -> Result<Vec<WorkflowStepSpec>, AppError> {
    if steps.is_empty() {
        return Err(AppError::BadRequest(
            "workflow must define at least 1 step".into(),
        ));
    }
    if steps.len() > MAX_WORKFLOW_STEPS {
        return Err(AppError::BadRequest(format!(
            "workflow cannot exceed {MAX_WORKFLOW_STEPS} steps (got {})",
            steps.len()
        )));
    }

    let mut normalized = Vec::with_capacity(steps.len());
    let mut seen_keys = HashSet::with_capacity(steps.len());

    for step in steps {
        let step_key = validate_step_key(&step.step_key)?;
        if !seen_keys.insert(step_key.clone()) {
            return Err(AppError::BadRequest(format!(
                "duplicate workflow step_key '{step_key}'"
            )));
        }
        let step_name = step.name.trim();
        if step_name.is_empty() {
            return Err(AppError::BadRequest(format!(
                "step '{step_key}' name must not be empty"
            )));
        }

        let mut dedup_deps = Vec::with_capacity(step.depends_on.len());
        let mut dep_seen = HashSet::with_capacity(step.depends_on.len());
        for raw_dep in &step.depends_on {
            let dep = raw_dep.trim().to_string();
            if dep.is_empty() {
                return Err(AppError::BadRequest(format!(
                    "step '{step_key}' contains an empty depends_on entry"
                )));
            }
            if dep == step_key {
                return Err(AppError::BadRequest(format!(
                    "step '{step_key}' cannot depend on itself"
                )));
            }
            if dep_seen.insert(dep.clone()) {
                dedup_deps.push(dep);
            }
        }

        normalized.push(WorkflowStepSpec {
            step_key,
            name: step_name.to_string(),
            kind: step.kind,
            depends_on: dedup_deps,
            requires_approval: step.requires_approval,
            config_json: step.config_json.clone(),
        });
    }

    for step in &normalized {
        for dep in &step.depends_on {
            if !seen_keys.contains(dep) {
                return Err(AppError::BadRequest(format!(
                    "step '{}' depends on unknown step '{}'",
                    step.step_key, dep
                )));
            }
        }
    }

    // Verify acyclicity via deterministic Kahn topological sort.
    let _ = topological_order(&normalized)?;
    Ok(normalized)
}

/// Computes a deterministic topological execution order via Kahn's algorithm.
///
/// Ties among ready steps are broken deterministically by original definition index.
/// Returns `AppError::BadRequest` if any cycle or invalid dependency exists.
pub fn topological_order(steps: &[WorkflowStepSpec]) -> Result<Vec<WorkflowStepSpec>, AppError> {
    let n = steps.len();
    let mut index_by_key: HashMap<&str, usize> = HashMap::with_capacity(n);
    for (idx, step) in steps.iter().enumerate() {
        if index_by_key.insert(step.step_key.as_str(), idx).is_some() {
            return Err(AppError::BadRequest(format!(
                "duplicate workflow step_key '{}'",
                step.step_key
            )));
        }
    }

    let mut in_degree = vec![0usize; n];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); n];

    for (idx, step) in steps.iter().enumerate() {
        let mut unique_deps = HashSet::with_capacity(step.depends_on.len());
        for dep in &step.depends_on {
            let Some(&dep_idx) = index_by_key.get(dep.as_str()) else {
                return Err(AppError::BadRequest(format!(
                    "step '{}' depends on unknown step '{}'",
                    step.step_key, dep
                )));
            };
            if dep_idx == idx {
                return Err(AppError::BadRequest(format!(
                    "step '{}' cannot depend on itself",
                    step.step_key
                )));
            }
            if unique_deps.insert(dep_idx) {
                dependents[dep_idx].push(idx);
                in_degree[idx] += 1;
            }
        }
    }

    let mut ready: BinaryHeap<Reverse<usize>> = BinaryHeap::new();
    for (idx, &deg) in in_degree.iter().enumerate() {
        if deg == 0 {
            ready.push(Reverse(idx));
        }
    }

    let mut ordered = Vec::with_capacity(n);
    while let Some(Reverse(idx)) = ready.pop() {
        ordered.push(steps[idx].clone());
        for &next_idx in &dependents[idx] {
            in_degree[next_idx] -= 1;
            if in_degree[next_idx] == 0 {
                ready.push(Reverse(next_idx));
            }
        }
    }

    if ordered.len() != n {
        return Err(AppError::BadRequest(
            "workflow step dependencies contain a cycle".into(),
        ));
    }

    Ok(ordered)
}

/// Constant-time comparison of two secret byte slices using SHA-256 digests so neither
/// contents nor length leak through timing side channels.
#[must_use]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let ha = Sha256::digest(a);
    let hb = Sha256::digest(b);
    let mut diff = 0u8;
    for (&x, &y) in ha.iter().zip(hb.iter()) {
        diff |= x ^ y;
    }
    diff == 0 && a.len() == b.len()
}

/// Resolves `{{input.field}}` and `{{steps.step_key.field}}` placeholders recursively
/// inside any JSON value. Exact single-placeholder strings preserve their resolved JSON type.
#[must_use]
pub fn resolve_template_value(
    value: &Value,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Value {
    match value {
        Value::String(s) => resolve_template_string_to_value(s, run_input, prior_outputs),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| resolve_template_value(item, run_input, prior_outputs))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(
                    k.clone(),
                    resolve_template_value(v, run_input, prior_outputs),
                );
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Renders a template string by replacing every `{{path}}` placeholder with its string form.
#[must_use]
pub fn render_template_str(
    template: &str,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let path = after_open[..end].trim();
        if let Some(resolved) = lookup_path(path, run_input, prior_outputs) {
            out.push_str(&value_to_display_string(&resolved));
        }
        rest = &after_open[end + 2..];
    }
    out.push_str(rest);
    out
}

/// Looks up a dot-delimited path such as `input.amount` or `steps.calc.result`.
#[must_use]
pub fn lookup_path(
    path: &str,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Option<Value> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed == "input" {
        return Some(run_input.clone());
    }
    if let Some(sub) = trimmed.strip_prefix("input.") {
        return traverse_json_path(run_input, sub);
    }
    if let Some(sub) = trimmed.strip_prefix("steps.") {
        let mut parts = sub.splitn(2, '.');
        let step_key = parts.next()?;
        let step_out = prior_outputs.get(step_key)?;
        return match parts.next() {
            Some(rest) if !rest.is_empty() => traverse_json_path(step_out, rest),
            _ => Some(step_out.clone()),
        };
    }
    traverse_json_path(run_input, trimmed)
}

/// Pure deterministic evaluator for a single workflow step.
pub fn evaluate_step(
    step: &WorkflowStepSpec,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Result<StepEvalOutput, AppError> {
    match step.kind {
        WorkflowStepKind::Compute => eval_compute(step, run_input, prior_outputs),
        WorkflowStepKind::Condition => eval_condition(step, run_input, prior_outputs),
        WorkflowStepKind::Notify => eval_notify(step, run_input, prior_outputs),
        WorkflowStepKind::WriteAction => eval_write_action(step, run_input, prior_outputs),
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
            json!({
                "operation": "add",
                "result": f64_to_json_number(sum)?,
            })
        }
        "multiply" => {
            let nums = extract_numeric_operands(cfg, run_input, prior_outputs)?;
            let product = nums.iter().copied().fold(1.0_f64, |acc, v| acc * v);
            json!({
                "operation": "multiply",
                "result": f64_to_json_number(product)?,
            })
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
            json!({
                "operation": "concat",
                "result": rendered.join(sep),
            })
        }
        "template" => {
            let tpl = cfg.get("template").and_then(Value::as_str).ok_or_else(|| {
                AppError::BadRequest(format!(
                    "compute step '{}' with operation 'template' requires a 'template' string",
                    step.step_key
                ))
            })?;
            let rendered = render_template_str(tpl, run_input, prior_outputs);
            json!({
                "operation": "template",
                "rendered": rendered,
                "result": rendered,
            })
        }
        "merge" | "set" => {
            let mut merged = Map::new();
            if let Some(sources) = cfg.get("sources").and_then(Value::as_array) {
                for src in sources {
                    let resolved = resolve_template_value(src, run_input, prior_outputs);
                    if let Value::Object(obj) = resolved {
                        for (k, v) in obj {
                            merged.insert(k, v);
                        }
                    }
                }
            }
            if let Some(base) = cfg.get("base") {
                let resolved = resolve_template_value(base, run_input, prior_outputs);
                if let Value::Object(obj) = resolved {
                    for (k, v) in obj {
                        merged.insert(k, v);
                    }
                }
            }
            let fields_src = cfg.get("fields").or_else(|| cfg.get("values"));
            if let Some(fields) = fields_src {
                let resolved = resolve_template_value(fields, run_input, prior_outputs);
                if let Value::Object(obj) = resolved {
                    for (k, v) in obj {
                        merged.insert(k, v);
                    }
                }
            }
            Value::Object(merged)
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
    let field = cfg.get("field").and_then(Value::as_str).ok_or_else(|| {
        AppError::BadRequest(format!(
            "condition step '{}' requires a 'field' string",
            step.step_key
        ))
    })?;

    let actual = if field.trim().starts_with("{{") && field.trim().ends_with("}}") {
        resolve_template_string_to_value(field, run_input, prior_outputs)
    } else {
        lookup_path(field, run_input, prior_outputs).unwrap_or(Value::Null)
    };

    let matched = if let Some(expected) = cfg.get("eq") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        values_equal(&actual, &rhs)
    } else if let Some(expected) = cfg.get("neq") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        !values_equal(&actual, &rhs)
    } else if let Some(expected) = cfg.get("gt") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        compare_numbers(&actual, &rhs).is_some_and(|ord| ord.is_gt())
    } else if let Some(expected) = cfg.get("lt") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        compare_numbers(&actual, &rhs).is_some_and(|ord| ord.is_lt())
    } else if let Some(expected) = cfg.get("contains") {
        let rhs = resolve_template_value(expected, run_input, prior_outputs);
        value_contains(&actual, &rhs)
    } else {
        return Err(AppError::BadRequest(format!(
            "condition step '{}' requires one of: eq, neq, gt, lt, contains",
            step.step_key
        )));
    };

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

fn eval_write_action(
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

    if step.requires_approval {
        let title = cfg
            .get("title")
            .and_then(Value::as_str)
            .map(|t| render_template_str(t, run_input, prior_outputs))
            .unwrap_or_else(|| format!("Approve workflow step: {}", step.name));
        let summary = cfg
            .get("summary")
            .and_then(Value::as_str)
            .map(|s| render_template_str(s, run_input, prior_outputs))
            .unwrap_or_else(|| {
                format!(
                    "Workflow step '{}' ({}) requests approval for action '{}'",
                    step.step_key, step.name, action
                )
            });
        return Ok(StepEvalOutput::NeedsApproval {
            title,
            summary,
            payload_json: json!({
                "action": action,
                "payload": payload_json,
            }),
        });
    }

    Ok(StepEvalOutput::Completed(json!({
        "executed": true,
        "action": action,
        "payload": payload_json,
    })))
}

fn resolve_template_string_to_value(
    s: &str,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> Value {
    let trimmed = s.trim();
    if let Some(inner) = trimmed
        .strip_prefix("{{")
        .and_then(|rest| rest.strip_suffix("}}"))
        && !inner.contains("{{")
        && !inner.contains("}}")
    {
        return lookup_path(inner, run_input, prior_outputs).unwrap_or(Value::Null);
    }
    Value::String(render_template_str(s, run_input, prior_outputs))
}

fn traverse_json_path(root: &Value, path: &str) -> Option<Value> {
    let mut current = root;
    for segment in path.split('.') {
        if segment.is_empty() {
            return None;
        }
        current = match current {
            Value::Object(map) => map.get(segment)?,
            Value::Array(items) => {
                let idx = segment.parse::<usize>().ok()?;
                items.get(idx)?
            }
            _ => return None,
        };
    }
    Some(current.clone())
}

fn value_to_display_string(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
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
    if let (Ok(na), Ok(nb)) = (value_as_f64(a), value_as_f64(b)) {
        return (na - nb).abs() < f64::EPSILON;
    }
    false
}

fn compare_numbers(a: &Value, b: &Value) -> Option<std::cmp::Ordering> {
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
