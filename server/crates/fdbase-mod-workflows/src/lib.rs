//! L3 Workflows module (`core.workflows`): DAG workflow definitions, snapshotted checkpointed
//! runs, conditional branching, pluggable side-effect execution, cron/event scheduling, and
//! crash-resumable HITL approval orchestration.
//!
//! `fdbase-mod-workflows` depends strictly on `fdbase-proto` and `fdbase-platform` — never
//! on other `fdbase-mod-*` crates or `fdbase-core`.

pub mod cron;
pub mod domain;
mod eval;
pub mod executor;
mod pattern;
mod repo;
pub mod service;

pub use cron::{
    DEFAULT_WORKFLOW_TIME_ZONE, compute_next_cron_run, compute_next_cron_run_in_tz,
    compute_next_workflow_run, validate_cron_expr, validate_time_zone,
};
pub use domain::{
    DEFAULT_STEP_TIMEOUT_SECS, MAX_STEP_KEY_LEN, MAX_STEP_RETRIES, MAX_STEP_TIMEOUT_SECS,
    MAX_WORKFLOW_NAME_LEN, MAX_WORKFLOW_STEPS, StepEvalOutput, WorkflowRuntimeContext,
    build_approval_metadata, check_step_skip_reason, constant_time_eq, evaluate_pure_step,
    evaluate_step, evaluate_when, is_side_effecting_step, lookup_path, match_safe_regex,
    render_template_str, resolve_template_value, topological_order, validate_step_key,
    validate_steps, validate_workflow_name,
};
pub use executor::{
    DefaultNoopExecutor, WorkflowStepExecContext, WorkflowStepExecutor, WorkflowStepFuture,
};
pub use fdbase_proto::dto::workflows::{
    CancelWorkflowRunRequest, CreateWorkflowRequest, ResumeWorkflowRequest,
    RetryWorkflowRunRequest, TriggerWorkflowRequest, UpdateWorkflowRequest,
    WorkflowDefinitionSummary, WorkflowRunDetail, WorkflowRunSummary, WorkflowStepRunSummary,
    WorkflowStepSpec,
};
pub use service::{WorkflowExecutionResult, WorkflowPendingApproval, WorkflowService};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Static module descriptor for the Workflows L3 module.
pub const WORKFLOWS_MODULE_META: ModuleMeta = ModuleMeta {
    id: "workflows",
    name: "Workflows",
    version: env!("CARGO_PKG_VERSION"),
};

/// Pluggable L3 Workflows module lifecycle handle.
#[derive(Debug, Default, Clone, Copy)]
pub struct WorkflowsModule;

impl WorkflowsModule {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for WorkflowsModule {
    fn meta(&self) -> ModuleMeta {
        WORKFLOWS_MODULE_META
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

    use chrono::{Duration as ChronoDuration, Utc};
    use fdbase_platform::db::DbPool;
    use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault, SecretStore};
    use fdbase_proto::{
        AppError, ApprovalId, OrgId, Principal, Role, SessionId, SpaceId, UserId,
        WorkflowRunStatus, WorkflowStepKind, WorkflowStepStatus, WorkflowTriggerKind,
    };
    use serde_json::{Value, json};
    use uuid::Uuid;

    use super::*;

    fn spec(
        key: &str,
        kind: WorkflowStepKind,
        depends_on: &[&str],
        requires_approval: bool,
        config_json: Value,
    ) -> WorkflowStepSpec {
        WorkflowStepSpec {
            step_key: key.to_string(),
            name: format!("Step {key}"),
            kind,
            depends_on: depends_on.iter().map(|s| (*s).to_string()).collect(),
            requires_approval,
            config_json,
            when: None,
            timeout_secs: None,
            max_retries: None,
            continue_on_error: false,
        }
    }

    #[test]
    fn workflows_module_meta_matches_plugin_contract() {
        let module = WorkflowsModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "workflows");
        assert_eq!(
            fdbase_proto::dto::plugins::plugin_id_for_module(meta.id),
            Some(fdbase_proto::dto::plugins::CORE_PLUGIN_WORKFLOWS)
        );
        assert!(module.on_shutdown().is_ok());
    }

    #[test]
    fn dag_topological_sort_and_validation() -> Result<(), Box<dyn std::error::Error>> {
        let steps = vec![
            spec(
                "s3",
                WorkflowStepKind::Notify,
                &["s1", "s2"],
                false,
                json!({}),
            ),
            spec("s2", WorkflowStepKind::Compute, &["s1"], false, json!({})),
            spec("s1", WorkflowStepKind::Compute, &[], false, json!({})),
        ];
        let validated = validate_steps(&steps)?;
        let ordered = topological_order(&validated)?;
        let keys: Vec<&str> = ordered.iter().map(|s| s.step_key.as_str()).collect();
        assert_eq!(keys, vec!["s1", "s2", "s3"]);

        // Cycle A -> B -> A must be rejected.
        let cyclic = vec![
            spec("a", WorkflowStepKind::Compute, &["b"], false, json!({})),
            spec("b", WorkflowStepKind::Compute, &["a"], false, json!({})),
        ];
        assert!(validate_steps(&cyclic).is_err());

        // Self-dependency must be rejected.
        let self_dep = vec![spec(
            "a",
            WorkflowStepKind::Compute,
            &["a"],
            false,
            json!({}),
        )];
        assert!(validate_steps(&self_dep).is_err());

        // Unknown dependency must be rejected.
        let unknown_dep = vec![spec(
            "a",
            WorkflowStepKind::Compute,
            &["missing"],
            false,
            json!({}),
        )];
        assert!(validate_steps(&unknown_dep).is_err());

        // Invalid step_key characters must be rejected.
        let bad_key = vec![spec(
            "bad key!",
            WorkflowStepKind::Compute,
            &[],
            false,
            json!({}),
        )];
        assert!(validate_steps(&bad_key).is_err());

        // Out-of-bounds timeout_secs and max_retries must be rejected.
        let mut bad_timeout = spec("a", WorkflowStepKind::Compute, &[], false, json!({}));
        bad_timeout.timeout_secs = Some(0);
        assert!(validate_steps(&[bad_timeout]).is_err());

        let mut bad_retries = spec("a", WorkflowStepKind::Compute, &[], false, json!({}));
        bad_retries.max_retries = Some(MAX_STEP_RETRIES + 1);
        assert!(validate_steps(&[bad_retries]).is_err());

        // Invalid `when` expression must be rejected.
        let mut bad_when = spec("a", WorkflowStepKind::Compute, &[], false, json!({}));
        bad_when.when = Some(json!({ "unknown_key": true }));
        assert!(validate_steps(&[bad_when]).is_err());

        Ok(())
    }

    #[test]
    fn compute_operations_condition_operators_and_when_branching()
    -> Result<(), Box<dyn std::error::Error>> {
        let run_input = json!({
            "price": 15,
            "qty": 4,
            "customer": "Acme",
            "invoice_code": "INV-202604",
            "big_a": 9_007_199_254_740_993_i64,
            "big_b": 9_007_199_254_740_992_i64,
            "tags": ["vip", "enterprise"],
            "nested": { "items": [ { "sku": "SKU-99" } ] }
        });
        let mut prior = HashMap::new();

        // Compute multiply
        let s1 = spec(
            "calc",
            WorkflowStepKind::Compute,
            &[],
            false,
            json!({
                "operation": "multiply",
                "lhs": "{{input.price}}",
                "rhs": "{{input.qty}}"
            }),
        );
        let out1 = match evaluate_step(&s1, &run_input, &prior)? {
            StepEvalOutput::Completed(v) => v,
            StepEvalOutput::NeedsApproval { .. } => return Err("unexpected approval".into()),
        };
        assert_eq!(out1["result"], json!(60));
        prior.insert("calc".to_string(), out1);

        // Compute subtract, divide, round, json_extract
        let sub = spec(
            "sub",
            WorkflowStepKind::Compute,
            &[],
            false,
            json!({ "operation": "subtract", "lhs": "{{steps.calc.result}}", "rhs": 13 }),
        );
        assert_eq!(
            match evaluate_step(&sub, &run_input, &prior)? {
                StepEvalOutput::Completed(v) => v["result"].clone(),
                StepEvalOutput::NeedsApproval { .. } => return Err("unexpected".into()),
            },
            json!(47)
        );

        let div = spec(
            "div",
            WorkflowStepKind::Compute,
            &[],
            false,
            json!({ "operation": "divide", "lhs": 10, "rhs": 3 }),
        );
        let div_val = match evaluate_step(&div, &run_input, &prior)? {
            StepEvalOutput::Completed(v) => v,
            StepEvalOutput::NeedsApproval { .. } => return Err("unexpected".into()),
        };
        prior.insert("div".to_string(), div_val);

        let div_zero = spec(
            "div0",
            WorkflowStepKind::Compute,
            &[],
            false,
            json!({ "operation": "divide", "lhs": 10, "rhs": 0 }),
        );
        assert!(evaluate_step(&div_zero, &run_input, &prior).is_err());

        let rnd = spec(
            "rnd",
            WorkflowStepKind::Compute,
            &[],
            false,
            json!({ "operation": "round", "value": "{{steps.div.result}}", "precision": 2 }),
        );
        assert_eq!(
            match evaluate_step(&rnd, &run_input, &prior)? {
                StepEvalOutput::Completed(v) => v["result"].clone(),
                StepEvalOutput::NeedsApproval { .. } => return Err("unexpected".into()),
            },
            json!(3.33)
        );

        let ext = spec(
            "ext",
            WorkflowStepKind::Compute,
            &[],
            false,
            json!({
                "operation": "json_extract",
                "source": "{{input.nested}}",
                "path": "items.0.sku",
                "default": "NONE"
            }),
        );
        let ext_out = match evaluate_step(&ext, &run_input, &prior)? {
            StepEvalOutput::Completed(v) => v,
            StepEvalOutput::NeedsApproval { .. } => return Err("unexpected".into()),
        };
        assert_eq!(ext_out["found"], json!(true));
        assert_eq!(ext_out["result"], json!("SKU-99"));

        // Condition gte, lte, in, exists, regex, exact large i64 equality
        let cond_gte = spec(
            "c_gte",
            WorkflowStepKind::Condition,
            &[],
            false,
            json!({ "field": "steps.calc.result", "gte": 60 }),
        );
        let out_gte = match evaluate_step(&cond_gte, &run_input, &prior)? {
            StepEvalOutput::Completed(v) => v,
            StepEvalOutput::NeedsApproval { .. } => return Err("unexpected".into()),
        };
        assert_eq!(out_gte["matched"], json!(true));
        prior.insert("c_gte".to_string(), out_gte);

        let cond_in = spec(
            "c_in",
            WorkflowStepKind::Condition,
            &[],
            false,
            json!({ "field": "input.customer", "in": ["Beta", "Acme"] }),
        );
        assert_eq!(
            match evaluate_step(&cond_in, &run_input, &prior)? {
                StepEvalOutput::Completed(v) => v["matched"].clone(),
                StepEvalOutput::NeedsApproval { .. } => return Err("unexpected".into()),
            },
            json!(true)
        );

        let cond_exists = spec(
            "c_exists",
            WorkflowStepKind::Condition,
            &[],
            false,
            json!({ "field": "input.nonexistent", "exists": false }),
        );
        assert_eq!(
            match evaluate_step(&cond_exists, &run_input, &prior)? {
                StepEvalOutput::Completed(v) => v["matched"].clone(),
                StepEvalOutput::NeedsApproval { .. } => return Err("unexpected".into()),
            },
            json!(true)
        );

        let cond_regex = spec(
            "c_re",
            WorkflowStepKind::Condition,
            &[],
            false,
            json!({ "field": "input.invoice_code", "regex": "^INV-[0-9]+$" }),
        );
        assert_eq!(
            match evaluate_step(&cond_regex, &run_input, &prior)? {
                StepEvalOutput::Completed(v) => v["matched"].clone(),
                StepEvalOutput::NeedsApproval { .. } => return Err("unexpected".into()),
            },
            json!(true)
        );

        // Exact 64-bit integer comparison must NOT treat 2^53+1 == 2^53 as equal.
        let cond_big = spec(
            "c_big",
            WorkflowStepKind::Condition,
            &[],
            false,
            json!({ "field": "input.big_a", "eq": "{{input.big_b}}" }),
        );
        assert_eq!(
            match evaluate_step(&cond_big, &run_input, &prior)? {
                StepEvalOutput::Completed(v) => v["matched"].clone(),
                StepEvalOutput::NeedsApproval { .. } => return Err("unexpected".into()),
            },
            json!(false)
        );

        // Branch guard `when` evaluation + skipped dependency propagation
        let mut statuses = HashMap::new();
        statuses.insert("c_gte".to_string(), WorkflowStepStatus::Succeeded);
        statuses.insert("skipped_branch".to_string(), WorkflowStepStatus::Skipped);

        let mut true_step = spec(
            "on_true",
            WorkflowStepKind::Notify,
            &["c_gte"],
            false,
            json!({}),
        );
        true_step.when = Some(json!({ "step": "c_gte", "branch": "true" }));
        assert!(check_step_skip_reason(&true_step, &run_input, &prior, &statuses)?.is_none());

        let mut false_step = spec(
            "on_false",
            WorkflowStepKind::Notify,
            &["c_gte"],
            false,
            json!({}),
        );
        false_step.when = Some(json!({ "step": "c_gte", "branch": "false" }));
        assert!(check_step_skip_reason(&false_step, &run_input, &prior, &statuses)?.is_some());

        let dep_skipped = spec(
            "after_skip",
            WorkflowStepKind::Notify,
            &["skipped_branch"],
            false,
            json!({}),
        );
        assert!(check_step_skip_reason(&dep_skipped, &run_input, &prior, &statuses)?.is_some());

        let mut join_step = spec(
            "join",
            WorkflowStepKind::Notify,
            &["c_gte", "skipped_branch"],
            false,
            json!({}),
        );
        join_step.continue_on_error = true;
        assert!(check_step_skip_reason(&join_step, &run_input, &prior, &statuses)?.is_none());

        // Safe NFA regex sanity + ReDoS immunity test
        assert!(match_safe_regex("^(high|critical)$", "critical")?);
        assert!(!match_safe_regex("^(high|critical)$", "low")?);
        let redos_input = "a".repeat(200);
        assert!(!match_safe_regex("^(a+)+b$", &redos_input)?);

        assert!(constant_time_eq(b"secret-123", b"secret-123"));
        assert!(!constant_time_eq(b"secret-123", b"secret-124"));
        assert!(!constant_time_eq(b"short", b"longer-secret"));
        Ok(())
    }

    struct RecordingExecutor {
        calls: Arc<AtomicUsize>,
        fail_first_n: usize,
    }

    impl WorkflowStepExecutor for RecordingExecutor {
        fn execute_step<'a>(&'a self, ctx: WorkflowStepExecContext) -> WorkflowStepFuture<'a> {
            let calls = Arc::clone(&self.calls);
            let fail_first_n = self.fail_first_n;
            Box::pin(async move {
                let n = calls.fetch_add(1, AtomicOrdering::SeqCst);
                if n < fail_first_n {
                    return Err(AppError::Internal(format!("transient failure #{n}")));
                }
                Ok(json!({
                    "executed": true,
                    "executor": "recording",
                    "step_key": ctx.step.step_key,
                    "kind": ctx.step.kind.as_str(),
                    "approved_by": ctx.approved_by,
                    "call_index": n,
                    "resolved": ctx.resolved_config,
                }))
            })
        }
    }

    #[tokio::test]
    async fn pg17_v2_engine_full_lifecycle_branching_executor_snapshot_idempotency_and_recovery()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let org_id = OrgId::new();
        let user_id = UserId::new();
        let space_id = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("wf-org-{suffix}"))
            .bind("Workflows Test Org")
            .execute(db.pool())
            .await?;
        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("wf-{suffix}@fdbase.local"))
        .bind("Workflow Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;
        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("wf-space-{suffix}"))
        .bind("Workflow Space")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        let principal = Principal {
            user_id,
            org_id,
            role: Role::Owner,
            email: format!("wf-{suffix}@fdbase.local"),
            display_name: "Workflow Owner".to_string(),
            session_id: SessionId::new(),
        };

        let master_key = [0x6b; MASTER_KEY_LEN];
        let exec_calls = Arc::new(AtomicUsize::new(0));
        let recording_exec = Arc::new(RecordingExecutor {
            calls: Arc::clone(&exec_calls),
            fail_first_n: 0,
        });
        let secrets_1 = SecretStore::new(db.clone(), MasterVault::from_bytes(master_key));
        let service_1 = WorkflowService::new(db.clone(), secrets_1).with_executor(recording_exec);

        // 1. Create branching + HITL + new step kinds DAG with webhook secret.
        let webhook_secret = "whsec_super_secret_token_999";
        let mut high_step = spec(
            "step2_write",
            WorkflowStepKind::WriteAction,
            &["check_amount"],
            true,
            json!({
                "action": "issue_invoice",
                "payload": {
                    "customer": "{{input.customer}}",
                    "amount": "{{steps.step1_compute.result}}"
                }
            }),
        );
        high_step.when = Some(json!({ "step": "check_amount", "branch": "high" }));

        let mut low_step = spec(
            "step2_low_notify",
            WorkflowStepKind::Notify,
            &["check_amount"],
            false,
            json!({ "channel": "in_app", "message": "Small order" }),
        );
        low_step.when = Some(json!({ "step": "check_amount", "branch": "low" }));

        let mut summary_step = spec(
            "step3_summary",
            WorkflowStepKind::Compute,
            &["step1_compute", "step2_write"],
            false,
            json!({
                "operation": "template",
                "template": "Issued {{steps.step1_compute.result}} via {{steps.step2_write.executor}} (approved={{steps.step2_write.approved}})"
            }),
        );
        summary_step.when = Some(json!({ "step": "check_amount", "branch": "high" }));

        let wf = service_1
            .create_workflow(
                &principal,
                CreateWorkflowRequest {
                    space_id,
                    name: "Invoice Approval Pipeline".to_string(),
                    description: Some("Compute, branch, approve, execute real side effect".into()),
                    trigger_kind: Some(WorkflowTriggerKind::Webhook),
                    trigger_config_json: Some(json!({ "source": "billing" })),
                    steps: vec![
                        spec(
                            "step1_compute",
                            WorkflowStepKind::Compute,
                            &[],
                            false,
                            json!({
                                "operation": "multiply",
                                "lhs": "{{input.unit_price}}",
                                "rhs": "{{input.quantity}}"
                            }),
                        ),
                        spec(
                            "check_amount",
                            WorkflowStepKind::Condition,
                            &["step1_compute"],
                            false,
                            json!({
                                "field": "steps.step1_compute.result",
                                "gte": 100,
                                "true_branch": "high",
                                "false_branch": "low"
                            }),
                        ),
                        high_step,
                        low_step,
                        summary_step,
                    ],
                    enabled: Some(true),
                    webhook_secret: Some(webhook_secret.to_string()),
                },
            )
            .await?;

        assert!(wf.has_webhook_secret);
        assert_eq!(wf.version, 1);

        // Public unauthenticated webhook verification works without Principal.
        let (pub_org, pub_space, pub_def) = service_1
            .verify_webhook_secret_public(wf.id, webhook_secret)
            .await?;
        assert_eq!(pub_org, org_id);
        assert_eq!(pub_space, space_id);
        assert_eq!(pub_def.id, wf.id);
        assert!(
            service_1
                .verify_webhook_secret_public(wf.id, "wrong")
                .await
                .is_err()
        );

        // 2. Trigger run with idempotency_key: pauses on step2_write BEFORE executor runs.
        let exec1 = service_1
            .trigger_workflow_with_idempotency(
                &principal,
                wf.id,
                WorkflowTriggerKind::Webhook,
                json!({
                    "customer": "Acme Corp",
                    "unit_price": 25,
                    "quantity": 4
                }),
                Some("idem-invoice-001"),
            )
            .await?;
        assert_eq!(exec1.detail.run.status, WorkflowRunStatus::WaitingApproval);
        assert_eq!(exec1.detail.run.workflow_version, 1);
        assert_eq!(
            exec1.detail.run.idempotency_key.as_deref(),
            Some("idem-invoice-001")
        );
        // Executor MUST NOT have been invoked before HITL approval!
        assert_eq!(exec_calls.load(AtomicOrdering::SeqCst), 0);

        // Duplicate idempotency key returns the exact same run without creating a second run.
        let dup_exec = service_1
            .trigger_workflow_with_idempotency(
                &principal,
                wf.id,
                WorkflowTriggerKind::Webhook,
                json!({ "customer": "Duplicate" }),
                Some("idem-invoice-001"),
            )
            .await?;
        assert_eq!(dup_exec.detail.run.id, exec1.detail.run.id);

        let pending = exec1
            .pending_approval
            .ok_or("expected pending approval on step2_write")?;

        let approval_id = ApprovalId::new();
        sqlx::query(
            "INSERT INTO approvals (id, org_id, space_id, requested_by, action_kind, title, summary, payload_json, risk_level, status) \
             VALUES ($1, $2, $3, $4, 'workflow.write_action', $5, $6, $7, 'high', 'pending')",
        )
        .bind(approval_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(user_id.as_uuid())
        .bind(&pending.title)
        .bind(&pending.summary)
        .bind(&pending.payload_json)
        .execute(db.pool())
        .await?;

        let attached = service_1
            .attach_step_approval(org_id, pending.run_id, pending.step_run_id, approval_id)
            .await?;
        assert_eq!(attached.run.waiting_approval_id, Some(approval_id));

        // 3. Edit the workflow definition while the run is paused — snapshot guarantees the
        //    in-flight run resumes using v1 steps rather than mutated v2 steps!
        let _updated_wf = service_1
            .update_workflow(
                &principal,
                wf.id,
                UpdateWorkflowRequest {
                    name: Some("Invoice Pipeline v2".into()),
                    description: None,
                    trigger_kind: None,
                    trigger_config_json: None,
                    steps: Some(vec![spec(
                        "completely_different_step",
                        WorkflowStepKind::Compute,
                        &[],
                        false,
                        json!({ "operation": "echo", "value": "v2" }),
                    )]),
                    enabled: None,
                    webhook_secret: None,
                },
            )
            .await?;

        // 4. Simulate full crash/restart with brand-new WorkflowService + RecordingExecutor.
        drop(service_1);
        let secrets_2 = SecretStore::new(db.clone(), MasterVault::from_bytes(master_key));
        let service_2 = WorkflowService::new(db.clone(), secrets_2).with_executor(Arc::new(
            RecordingExecutor {
                calls: Arc::clone(&exec_calls),
                fail_first_n: 0,
            },
        ));

        let exec2 = service_2
            .resume_after_approval(
                &principal,
                pending.run_id,
                Some(pending.step_run_id),
                true,
                Some("LGTM"),
            )
            .await?;
        assert_eq!(exec2.detail.run.status, WorkflowRunStatus::Succeeded);
        // Executor ran ONCE for step2_write; step2_low_notify was SKIPPED by `when`!
        assert_eq!(exec_calls.load(AtomicOrdering::SeqCst), 1);

        let step_by_key: HashMap<&str, &WorkflowStepRunSummary> = exec2
            .detail
            .steps
            .iter()
            .map(|s| (s.step_key.as_str(), s))
            .collect();
        assert_eq!(
            step_by_key.get("step2_write").map(|s| s.status),
            Some(WorkflowStepStatus::Succeeded)
        );
        assert_eq!(
            step_by_key.get("step2_low_notify").map(|s| s.status),
            Some(WorkflowStepStatus::Skipped)
        );
        assert_eq!(
            step_by_key
                .get("step3_summary")
                .map(|s| s.output_json["rendered"].clone()),
            Some(json!("Issued 100 via recording (approved=true)"))
        );

        // Second resume attempt must return Conflict (double-resume guard).
        let double_resume = service_2
            .resume_after_approval(&principal, pending.run_id, None, true, None)
            .await;
        assert!(matches!(double_resume, Err(AppError::Conflict(_))));

        // 5. Retry + failure recovery + cancel + schedule poll + event workflows
        let retry_calls = Arc::new(AtomicUsize::new(0));
        let flaky_service = service_2.with_executor_override(Arc::new(RecordingExecutor {
            calls: Arc::clone(&retry_calls),
            fail_first_n: 1,
        }));
        let mut tool_step = spec(
            "call_tool",
            WorkflowStepKind::ToolCall,
            &[],
            false,
            json!({ "tool": "tables.list", "arguments": {} }),
        );
        tool_step.max_retries = Some(2);
        let retry_wf = flaky_service
            .create_workflow(
                &principal,
                CreateWorkflowRequest {
                    space_id,
                    name: "Flaky Tool Flow".into(),
                    description: None,
                    trigger_kind: Some(WorkflowTriggerKind::Event),
                    trigger_config_json: Some(json!({ "event_type": "tables.row.created" })),
                    steps: vec![tool_step],
                    enabled: Some(true),
                    webhook_secret: None,
                },
            )
            .await?;

        let event_matches = flaky_service
            .list_enabled_event_workflows(org_id, space_id, "tables.row.created")
            .await?;
        assert_eq!(event_matches.len(), 1);
        assert_eq!(event_matches[0].id, retry_wf.id);

        let retry_res = flaky_service
            .trigger_workflow(
                &principal,
                retry_wf.id,
                WorkflowTriggerKind::Event,
                json!({}),
            )
            .await?;
        assert_eq!(retry_res.detail.run.status, WorkflowRunStatus::Succeeded);
        assert_eq!(retry_res.detail.steps[0].attempt_count, 2);
        assert_eq!(retry_calls.load(AtomicOrdering::SeqCst), 2);

        // Schedule workflow next_run_at + due polling
        let sched_wf = service_2
            .create_workflow(
                &principal,
                CreateWorkflowRequest {
                    space_id,
                    name: "Every Minute Digest".into(),
                    description: None,
                    trigger_kind: Some(WorkflowTriggerKind::Schedule),
                    trigger_config_json: Some(json!({ "cron": "* * * * *" })),
                    steps: vec![spec(
                        "ping",
                        WorkflowStepKind::Delay,
                        &[],
                        false,
                        json!({ "seconds": 0 }),
                    )],
                    enabled: Some(true),
                    webhook_secret: None,
                },
            )
            .await?;
        assert!(sched_wf.next_run_at.is_some());
        let future_now = Utc::now() + ChronoDuration::minutes(5);
        let due = service_2.poll_due_scheduled_workflows(future_now).await?;
        assert!(due.iter().any(|d| d.id == sched_wf.id));

        // Cancel & Retry a waiting_approval run
        let cancel_wf = service_2
            .create_workflow(
                &principal,
                CreateWorkflowRequest {
                    space_id,
                    name: "Cancelable Flow".into(),
                    description: None,
                    trigger_kind: Some(WorkflowTriggerKind::Manual),
                    trigger_config_json: None,
                    steps: vec![
                        spec(
                            "s1",
                            WorkflowStepKind::Compute,
                            &[],
                            false,
                            json!({ "operation": "echo", "value": "ok" }),
                        ),
                        spec(
                            "s2",
                            WorkflowStepKind::HttpRequest,
                            &["s1"],
                            true,
                            json!({ "method": "POST", "url": "https://example.com/hook" }),
                        ),
                    ],
                    enabled: Some(true),
                    webhook_secret: None,
                },
            )
            .await?;
        let started = service_2
            .trigger_workflow(
                &principal,
                cancel_wf.id,
                WorkflowTriggerKind::Manual,
                json!({}),
            )
            .await?;
        assert_eq!(
            started.detail.run.status,
            WorkflowRunStatus::WaitingApproval
        );
        let cancelled = service_2
            .cancel_run(&principal, started.detail.run.id, Some("stop now"))
            .await?;
        assert_eq!(cancelled.run.status, WorkflowRunStatus::Cancelled);

        // Retrying a cancelled run preserves succeeded s1 and re-pauses at s2.
        let retried = service_2
            .retry_run(&principal, started.detail.run.id, false)
            .await?;
        assert_eq!(
            retried.detail.run.status,
            WorkflowRunStatus::WaitingApproval
        );
        assert_eq!(retried.detail.steps[0].attempt_count, 1);

        // Orphan recovery marks a simulated stale running run failed.
        let (stale_run, created) = service_2
            .create_pending_run(
                &principal,
                cancel_wf.id,
                WorkflowTriggerKind::Manual,
                json!({}),
                None,
            )
            .await?;
        assert!(created);
        sqlx::query(
            "UPDATE workflow_runs SET status = 'running', started_at = now() - interval '2 hours' WHERE id = $1",
        )
        .bind(stale_run.run.id.as_uuid())
        .execute(db.pool())
        .await?;
        let recovered = service_2.recover_orphaned_runs(60).await?;
        assert!(recovered >= 1);
        let after_recover = service_2
            .get_run_detail(&principal, stale_run.run.id)
            .await?;
        assert_eq!(after_recover.run.status, WorkflowRunStatus::Failed);

        // Clean up space workflows & temporary test org.
        service_2.delete_space_workflows(org_id, space_id).await?;
        assert!(
            service_2
                .list_workflows(&principal, space_id)
                .await?
                .is_empty()
        );

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
