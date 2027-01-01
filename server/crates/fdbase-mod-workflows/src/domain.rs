//! Pure domain validation, deterministic Kahn DAG topological ordering, runtime context
//! reconstruction, template interpolation, and HITL approval payload builders.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};

use fdbase_proto::dto::workflows::{WorkflowStepRunSummary, WorkflowStepSpec};
use fdbase_proto::{AppError, WorkflowStepKind, WorkflowStepStatus};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub use crate::eval::{check_step_skip_reason, evaluate_pure_step, evaluate_step, evaluate_when};
pub use crate::pattern::match_safe_regex;

/// Maximum number of steps allowed in a single workflow definition.
pub const MAX_WORKFLOW_STEPS: usize = 64;
/// Maximum character length of a workflow definition name.
pub const MAX_WORKFLOW_NAME_LEN: usize = 160;
/// Maximum character length of a step key identifier.
pub const MAX_STEP_KEY_LEN: usize = 64;
/// Maximum allowed per-step timeout in seconds (1 hour).
pub const MAX_STEP_TIMEOUT_SECS: u64 = 3_600;
/// Default per-step timeout in seconds when `timeout_secs` is omitted.
pub const DEFAULT_STEP_TIMEOUT_SECS: u64 = 120;
/// Maximum allowed per-step automatic retries.
pub const MAX_STEP_RETRIES: u32 = 5;
/// Maximum allowed `when` nesting depth.
pub(crate) const MAX_WHEN_DEPTH: usize = 8;

/// Non-persisted runtime execution context rebuilt strictly from PG17 `workflow_runs.input_json`
/// and persisted `workflow_step_runs` outputs. Zero hidden in-memory-only state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowRuntimeContext {
    pub run_input: Value,
    pub prior_outputs: HashMap<String, Value>,
    pub step_statuses: HashMap<String, WorkflowStepStatus>,
}

impl WorkflowRuntimeContext {
    /// Reconstructs runtime state exclusively from persisted run input and step runs.
    #[must_use]
    pub fn from_persisted(run_input: Value, step_runs: &[WorkflowStepRunSummary]) -> Self {
        let mut prior_outputs = HashMap::new();
        let mut step_statuses = HashMap::with_capacity(step_runs.len());
        for step in step_runs {
            step_statuses.insert(step.step_key.clone(), step.status);
            if step.status == WorkflowStepStatus::Succeeded {
                prior_outputs.insert(step.step_key.clone(), step.output_json.clone());
            }
        }
        Self {
            run_input,
            prior_outputs,
            step_statuses,
        }
    }

    /// Records a newly committed step output and marks its status as `Succeeded`.
    pub fn record_step_output(&mut self, step_key: String, output: Value) {
        self.step_statuses
            .insert(step_key.clone(), WorkflowStepStatus::Succeeded);
        self.prior_outputs.insert(step_key, output);
    }

    /// Records a step's non-succeeded status (e.g. `Skipped` or `Failed`).
    pub fn record_step_status(&mut self, step_key: String, status: WorkflowStepStatus) {
        self.step_statuses.insert(step_key, status);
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

/// Returns `true` if the step kind performs external or side-effecting I/O and should be
/// delegated to [`crate::executor::WorkflowStepExecutor`].
#[must_use]
pub const fn is_side_effecting_step(kind: WorkflowStepKind) -> bool {
    matches!(
        kind,
        WorkflowStepKind::WriteAction
            | WorkflowStepKind::Notify
            | WorkflowStepKind::ToolCall
            | WorkflowStepKind::AiPrompt
            | WorkflowStepKind::HttpRequest
            | WorkflowStepKind::Delay
    )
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
            "step_key '{key}' must be 1..={MAX_STEP_KEY_LEN} characters"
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
/// valid `depends_on` references, bounded `timeout_secs` / `max_retries`, valid `when` shapes,
/// no self-dependencies, and strictly acyclic (DAG).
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

        if let Some(timeout) = step.timeout_secs
            && (timeout == 0 || timeout > MAX_STEP_TIMEOUT_SECS)
        {
            return Err(AppError::BadRequest(format!(
                "step '{step_key}' timeout_secs must be between 1 and {MAX_STEP_TIMEOUT_SECS}"
            )));
        }

        if let Some(retries) = step.max_retries
            && retries > MAX_STEP_RETRIES
        {
            return Err(AppError::BadRequest(format!(
                "step '{step_key}' max_retries cannot exceed {MAX_STEP_RETRIES}"
            )));
        }

        if let Some(when_val) = &step.when {
            validate_when_expr(&step_key, when_val, 0)?;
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
            when: step.when.clone(),
            timeout_secs: step.timeout_secs,
            max_retries: step.max_retries,
            continue_on_error: step.continue_on_error,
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

    let _ = topological_order(&normalized)?;
    Ok(normalized)
}

fn validate_when_expr(step_key: &str, expr: &Value, depth: usize) -> Result<(), AppError> {
    if depth > MAX_WHEN_DEPTH {
        return Err(AppError::BadRequest(format!(
            "step '{step_key}' when expression exceeds max nesting depth {MAX_WHEN_DEPTH}"
        )));
    }
    let Some(obj) = expr.as_object() else {
        return Err(AppError::BadRequest(format!(
            "step '{step_key}' when condition must be a JSON object"
        )));
    };
    if let Some(items) = obj.get("all").or_else(|| obj.get("any")) {
        let Some(arr) = items.as_array() else {
            return Err(AppError::BadRequest(format!(
                "step '{step_key}' when 'all'/'any' must be an array"
            )));
        };
        if arr.is_empty() {
            return Err(AppError::BadRequest(format!(
                "step '{step_key}' when 'all'/'any' array must not be empty"
            )));
        }
        for child in arr {
            validate_when_expr(step_key, child, depth + 1)?;
        }
        return Ok(());
    }
    if let Some(child) = obj.get("not") {
        return validate_when_expr(step_key, child, depth + 1);
    }
    if obj.contains_key("step") {
        let target = obj
            .get("step")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(format!(
                    "step '{step_key}' when.step must be a non-empty string"
                ))
            })?;
        if target == step_key {
            return Err(AppError::BadRequest(format!(
                "step '{step_key}' when.step cannot reference itself"
            )));
        }
        if obj.get("branch").is_none()
            && obj.get("matched").is_none()
            && obj.get("status").is_none()
        {
            return Err(AppError::BadRequest(format!(
                "step '{step_key}' when.step requires one of: branch, matched, status"
            )));
        }
        return Ok(());
    }
    if obj.contains_key("field") {
        let has_op = [
            "eq", "neq", "gt", "gte", "lt", "lte", "contains", "in", "exists", "regex",
        ]
        .iter()
        .any(|op| obj.contains_key(*op));
        if !has_op {
            return Err(AppError::BadRequest(format!(
                "step '{step_key}' when.field requires a comparison operator (eq, neq, gt, gte, lt, lte, contains, in, exists, regex)"
            )));
        }
        return Ok(());
    }

    Err(AppError::BadRequest(format!(
        "step '{step_key}' when condition must specify 'step', 'field', 'all', 'any', or 'not'"
    )))
}

/// Computes a deterministic topological execution order via Kahn's algorithm.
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

/// Builds the HITL approval metadata (`title`, `summary`, `payload_json`) for any step that
/// has `requires_approval: true`, without executing its side effects.
#[must_use]
pub fn build_approval_metadata(
    step: &WorkflowStepSpec,
    resolved_config: &Value,
    run_input: &Value,
    prior_outputs: &HashMap<String, Value>,
) -> (String, String, Value) {
    let cfg = &step.config_json;
    let action_label = match step.kind {
        WorkflowStepKind::WriteAction => resolved_config
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("write_action")
            .trim()
            .to_string(),
        WorkflowStepKind::ToolCall => resolved_config
            .get("tool")
            .or_else(|| resolved_config.get("tool_name"))
            .and_then(Value::as_str)
            .unwrap_or("tool_call")
            .trim()
            .to_string(),
        WorkflowStepKind::HttpRequest => {
            let method = resolved_config
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("GET");
            let url = resolved_config
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("");
            format!("{method} {url}").trim().to_string()
        }
        other => other.as_str().to_string(),
    };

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
                "Workflow step '{}' ({}) requests approval for '{}' ({})",
                step.step_key, step.name, action_label, step.kind
            )
        });

    let payload_json = match step.kind {
        WorkflowStepKind::WriteAction => {
            let payload = resolved_config
                .get("payload")
                .cloned()
                .unwrap_or_else(|| resolved_config.clone());
            json!({ "action": action_label, "payload": payload })
        }
        WorkflowStepKind::ToolCall => {
            let arguments = resolved_config
                .get("arguments")
                .or_else(|| resolved_config.get("args"))
                .cloned()
                .unwrap_or_else(|| json!({}));
            json!({ "tool": action_label, "arguments": arguments })
        }
        _ => resolved_config.clone(),
    };

    (title, summary, payload_json)
}

pub(crate) fn resolve_template_string_to_value(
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

pub(crate) fn traverse_json_path(root: &Value, path: &str) -> Option<Value> {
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

pub(crate) fn value_to_display_string(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}
