//! L3 Workflows module (`core.workflows`): DAG workflow definitions, checkpointed runs,
//! and HITL approval-resumable execution.
//!
//! `fdbase-mod-workflows` depends strictly on `fdbase-proto` and `fdbase-platform` — never
//! on other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
mod repo;
pub mod service;

pub use domain::{
    MAX_STEP_KEY_LEN, MAX_WORKFLOW_NAME_LEN, MAX_WORKFLOW_STEPS, StepEvalOutput,
    WorkflowRuntimeContext, constant_time_eq, evaluate_step, lookup_path, render_template_str,
    resolve_template_value, topological_order, validate_step_key, validate_steps,
    validate_workflow_name,
};
pub use fdbase_proto::dto::workflows::{
    CreateWorkflowRequest, ResumeWorkflowRequest, TriggerWorkflowRequest, UpdateWorkflowRequest,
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

    use fdbase_platform::db::DbPool;
    use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault, SecretStore};
    use fdbase_proto::{
        ApprovalId, OrgId, Principal, Role, SessionId, SpaceId, UserId, WorkflowRunStatus,
        WorkflowStepKind, WorkflowStepStatus, WorkflowTriggerKind,
    };
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    fn spec(
        key: &str,
        kind: WorkflowStepKind,
        depends_on: &[&str],
        requires_approval: bool,
        config_json: serde_json::Value,
    ) -> WorkflowStepSpec {
        WorkflowStepSpec {
            step_key: key.to_string(),
            name: format!("Step {key}"),
            kind,
            depends_on: depends_on.iter().map(|s| (*s).to_string()).collect(),
            requires_approval,
            config_json,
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
    fn dag_topological_sort_and_cycle_rejection() -> Result<(), Box<dyn std::error::Error>> {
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

        Ok(())
    }

    #[test]
    fn template_interpolation_compute_and_condition_evaluation()
    -> Result<(), Box<dyn std::error::Error>> {
        let run_input = json!({
            "price": 15,
            "qty": 4,
            "customer": "Acme",
            "tags": ["vip", "enterprise"]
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

        // Compute template
        let s2 = spec(
            "fmt",
            WorkflowStepKind::Compute,
            &["calc"],
            false,
            json!({
                "operation": "template",
                "template": "Order for {{input.customer}} totals {{steps.calc.result}}"
            }),
        );
        let out2 = match evaluate_step(&s2, &run_input, &prior)? {
            StepEvalOutput::Completed(v) => v,
            StepEvalOutput::NeedsApproval { .. } => return Err("unexpected approval".into()),
        };
        assert_eq!(out2["rendered"], json!("Order for Acme totals 60"));

        // Condition gt
        let cond_gt = spec(
            "check_gt",
            WorkflowStepKind::Condition,
            &["calc"],
            false,
            json!({ "field": "steps.calc.result", "gt": 50 }),
        );
        let out_gt = match evaluate_step(&cond_gt, &run_input, &prior)? {
            StepEvalOutput::Completed(v) => v,
            StepEvalOutput::NeedsApproval { .. } => return Err("unexpected approval".into()),
        };
        assert_eq!(out_gt["matched"], json!(true));
        assert_eq!(out_gt["branch"], json!("true"));

        // Condition contains
        let cond_contains = spec(
            "check_tag",
            WorkflowStepKind::Condition,
            &[],
            false,
            json!({ "field": "input.tags", "contains": "vip" }),
        );
        let out_contains = match evaluate_step(&cond_contains, &run_input, &prior)? {
            StepEvalOutput::Completed(v) => v,
            StepEvalOutput::NeedsApproval { .. } => return Err("unexpected approval".into()),
        };
        assert_eq!(out_contains["matched"], json!(true));

        assert!(constant_time_eq(b"secret-123", b"secret-123"));
        assert!(!constant_time_eq(b"secret-123", b"secret-124"));
        assert!(!constant_time_eq(b"short", b"longer-secret"));
        Ok(())
    }

    #[tokio::test]
    async fn pg17_crash_restart_hitl_approval_resumption_roundtrip()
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
        let secrets_1 = SecretStore::new(db.clone(), MasterVault::from_bytes(master_key));
        let service_1 = WorkflowService::new(db.clone(), secrets_1);

        // 1. Create 3-step DAG with webhook secret:
        //    Step 1 (Compute) -> Step 2 (WriteAction, HITL) -> Step 3 (Compute using Step 1 & Step 2).
        let webhook_secret = "whsec_super_secret_token_999";
        let wf = service_1
            .create_workflow(
                &principal,
                CreateWorkflowRequest {
                    space_id,
                    name: "Invoice Approval Pipeline".to_string(),
                    description: Some("Compute total, request approval, format receipt".into()),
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
                            "step2_write",
                            WorkflowStepKind::WriteAction,
                            &["step1_compute"],
                            true,
                            json!({
                                "action": "issue_invoice",
                                "payload": {
                                    "customer": "{{input.customer}}",
                                    "amount": "{{steps.step1_compute.result}}"
                                }
                            }),
                        ),
                        spec(
                            "step3_summary",
                            WorkflowStepKind::Compute,
                            &["step1_compute", "step2_write"],
                            false,
                            json!({
                                "operation": "template",
                                "template": "Issued {{steps.step1_compute.result}} for {{input.customer}} (approved={{steps.step2_write.approved}})"
                            }),
                        ),
                    ],
                    enabled: Some(true),
                    webhook_secret: Some(webhook_secret.to_string()),
                },
            )
            .await?;

        assert!(wf.has_webhook_secret);
        assert_eq!(wf.version, 1);
        assert!(!serde_json::to_string(&wf)?.contains(webhook_secret));
        assert!(
            service_1
                .verify_webhook_secret(org_id, wf.id, webhook_secret)
                .await?
        );
        assert!(
            !service_1
                .verify_webhook_secret(org_id, wf.id, "wrong_secret")
                .await?
        );

        // 2. Trigger run: Step 1 succeeds, Step 2 pauses for HITL approval.
        let exec1 = service_1
            .trigger_workflow(
                &principal,
                wf.id,
                WorkflowTriggerKind::Webhook,
                json!({
                    "customer": "Acme Corp",
                    "unit_price": 25,
                    "quantity": 4
                }),
            )
            .await?;
        assert_eq!(exec1.detail.run.status, WorkflowRunStatus::WaitingApproval);
        assert_eq!(
            exec1.detail.run.current_step_key.as_deref(),
            Some("step2_write")
        );
        let pending = exec1
            .pending_approval
            .ok_or("expected pending approval on step2_write")?;
        assert_eq!(pending.step_key, "step2_write");
        assert_eq!(pending.payload_json["payload"]["amount"], json!(100));

        // Attach a kernel approval record to verify FK persistence.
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

        // 3. Simulate full `fdbased` crash/restart: drop service_1 completely and instantiate a
        //    brand-new WorkflowService connected only to PG17 + MasterVault!
        drop(service_1);
        let secrets_2 = SecretStore::new(db.clone(), MasterVault::from_bytes(master_key));
        let service_2 = WorkflowService::new(db.clone(), secrets_2);

        // 4. Resume after approval -> Step 1 MUST NOT re-execute; Step 2 completes; Step 3 runs!
        let exec2 = service_2
            .resume_after_approval(
                &principal,
                pending.run_id,
                Some(pending.step_run_id),
                true,
                Some("LGTM"),
            )
            .await?;
        assert!(exec2.pending_approval.is_none());
        assert_eq!(exec2.detail.run.status, WorkflowRunStatus::Succeeded);
        assert!(exec2.detail.run.finished_at.is_some());

        let step_by_key: HashMap<&str, &WorkflowStepRunSummary> = exec2
            .detail
            .steps
            .iter()
            .map(|s| (s.step_key.as_str(), s))
            .collect();
        let s1 = step_by_key.get("step1_compute").ok_or("missing step1")?;
        let s2 = step_by_key.get("step2_write").ok_or("missing step2")?;
        let s3 = step_by_key.get("step3_summary").ok_or("missing step3")?;

        assert_eq!(s1.status, WorkflowStepStatus::Succeeded);
        assert_eq!(s1.attempt_count, 1);
        assert_eq!(s2.status, WorkflowStepStatus::Succeeded);
        assert_eq!(s2.attempt_count, 1);
        assert_eq!(s2.approval_id, Some(approval_id));
        assert_eq!(s3.status, WorkflowStepStatus::Succeeded);
        assert_eq!(s3.attempt_count, 1);
        assert_eq!(
            s3.output_json["rendered"],
            json!("Issued 100 for Acme Corp (approved=true)")
        );

        // 5. Rejecting a second run cancels the run and skips remaining pending steps.
        let exec_reject_start = service_2
            .trigger_workflow(
                &principal,
                wf.id,
                WorkflowTriggerKind::Manual,
                json!({ "customer": "Beta", "unit_price": 10, "quantity": 2 }),
            )
            .await?;
        let rejected = service_2
            .resume_after_approval(
                &principal,
                exec_reject_start.detail.run.id,
                None,
                false,
                Some("Budget freeze"),
            )
            .await?;
        assert_eq!(rejected.detail.run.status, WorkflowRunStatus::Cancelled);
        let rej_map: HashMap<&str, &WorkflowStepRunSummary> = rejected
            .detail
            .steps
            .iter()
            .map(|s| (s.step_key.as_str(), s))
            .collect();
        assert_eq!(
            rej_map.get("step2_write").map(|s| s.status),
            Some(WorkflowStepStatus::Failed)
        );
        assert_eq!(
            rej_map.get("step3_summary").map(|s| s.status),
            Some(WorkflowStepStatus::Skipped)
        );

        // 6. Clean up space workflows & temporary test org.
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
