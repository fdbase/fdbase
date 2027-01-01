//! Local harness run orchestration service: effective runtime inspection, start with auto-fallback
//! & optional detached shim keepalive, mid-run steering, cancellation, and HITL permission resolution.

#[cfg(unix)]
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use axum::http::StatusCode;
use chrono::Utc;
use serde_json::{Value, json};
use tokio::sync::mpsc;
#[cfg(unix)]
use tracing::warn;

#[cfg(unix)]
use crate::agent_shim::{AgentShimHost, ShimSpawnConfig};
#[cfg(unix)]
use crate::discovery::{build_sanitized_env, is_forbidden_env_key, resolve_binary_in_path};
use crate::fallback::{
    FallbackAttemptRecord, FallbackDecision, HandoffContext, HandoverLedger, classify_edge_error,
};
#[cfg(unix)]
use crate::harness::resolve_engine_protocol_and_binary_owned;
use crate::harness::start_harness_session_with_options;
#[cfg(unix)]
use crate::harness::types::resolve_sandboxed_cwd;
use crate::harness::types::{EffectiveRuntimeSnapshot, PermissionDecision};
#[cfg(unix)]
use crate::ipc::resolve_agent_shim_socket_path;
use crate::ipc::{
    ActiveLocalRun, CancelLocalRunRequest, IpcAppState, RespondLocalPermissionRequest,
    RuntimeFallbackContext, StartLocalRunRequest, SteerLocalRunRequest, plan_local_run_runtime,
    pump_local_run_events_with_fallback, record_active_run_cwd, remove_active_run_cwd,
};
use crate::services::{ServiceError, ServiceResult};

fn run_owner_mismatch(owner_server_id: Option<&str>, requested_server_id: Option<&str>) -> bool {
    let Some(req_sid) = requested_server_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    owner_server_id != Some(req_sid)
}

fn run_owner_mismatch_err(run_id: &str) -> ServiceError {
    let msg = format!("run '{run_id}' does not belong to the requested serverId");
    ServiceError::with_json_body(
        StatusCode::FORBIDDEN,
        "RUN_OWNER_MISMATCH",
        msg.clone(),
        json!({ "error": msg, "code": "RUN_OWNER_MISMATCH" }),
    )
}

pub async fn inspect_effective_runtime(
    state: &Arc<IpcAppState>,
    req: &StartLocalRunRequest,
) -> ServiceResult<EffectiveRuntimeSnapshot> {
    Ok(plan_local_run_runtime(state, req).await?.snapshot)
}

pub async fn start_local_run(
    state: &Arc<IpcAppState>,
    req: StartLocalRunRequest,
) -> ServiceResult<Value> {
    const MAX_AUTO_FALLBACK_HOPS: u32 = 2;

    let planned = plan_local_run_runtime(state, &req).await?;
    let explicit_sid = planned.explicit_sid;
    let roots = planned.roots;
    let cwd = planned.cwd;
    let mut h_req = planned.h_req;
    let start_options = planned.start_options;
    let runtime_snapshot = planned.snapshot;
    let mut active_profile_id = planned.active_profile_id;
    let mut active_model = planned.active_model;
    let enabled_profile_count = planned.enabled_profile_count;

    {
        let active = state.active_runs.lock().await;
        if active.contains_key(&h_req.run_id) {
            return Err(ServiceError::with_json_body(
                StatusCode::CONFLICT,
                "HTTP_409",
                format!("run '{}' is already active", h_req.run_id),
                json!({ "error": format!("run '{}' is already active", h_req.run_id) }),
            ));
        }
    }

    // Optional agent-shim detached keepalive registration for external CLI runs (`ZC-28`).
    let mut shim_session_id: Option<String> = None;
    #[cfg(unix)]
    if req.keepalive_via_shim
        && !h_req.engine.eq_ignore_ascii_case("zeroclaw")
        && let Ok((_proto, binary_name)) = resolve_engine_protocol_and_binary_owned(&h_req.engine)
        && let Ok(resolved_cwd) = resolve_sandboxed_cwd(&cwd, &roots)
        && let Some(binary_path) = resolve_binary_in_path(&binary_name)
    {
        let sid = format!("shim-{}", uuid::Uuid::new_v4().simple());
        let sock_path = resolve_agent_shim_socket_path(state.data_dir.as_deref(), &sid);
        let spool_path = state
            .data_dir
            .as_ref()
            .map(|d| d.join("shims").join(format!("{sid}.jsonl")));
        let mut env_btree: BTreeMap<String, String> =
            build_sanitized_env(&[]).into_iter().collect();
        for (k, v) in &h_req.env {
            if !is_forbidden_env_key(k) {
                env_btree.insert(k.clone(), v.clone());
            }
        }
        for (k, v) in &start_options.trusted_proxy_env {
            env_btree.insert(k.clone(), v.clone());
        }
        let mut cfg = ShimSpawnConfig::new(
            binary_path.to_string_lossy().to_string(),
            h_req.args.clone(),
            sock_path,
        );
        cfg.session_id = sid.clone();
        cfg.cwd = Some(resolved_cwd);
        cfg.env = env_btree;
        cfg.spool_path = spool_path;
        match AgentShimHost::spawn(cfg).await {
            Ok(host) => {
                let host = Arc::new(host);
                let info = host.info();
                let _ = state.shim_registry.register(host);
                shim_session_id = Some(info.session_id);
            }
            Err(err) => {
                warn!(
                    run_id = %h_req.run_id,
                    error = %err,
                    "keepaliveViaShim spawn failed; continuing with standard harness session"
                );
            }
        }
    }

    let mut handoff_ctx = HandoffContext {
        thread_id: req
            .conversation_id
            .clone()
            .unwrap_or_else(|| req.run_id.clone()),
        original_prompt: req.prompt.clone(),
        conversation_summary: None,
        worktree_path: if cwd.is_empty() {
            None
        } else {
            Some(cwd.clone())
        },
        last_diff_summary: None,
        attempt_history: Vec::new(),
        handover_ledger: Some(HandoverLedger::default()),
    };
    let can_auto_fallback =
        req.enable_fallback || (enabled_profile_count >= 2 && active_profile_id.is_some());
    let mut hop: u32 = 0;
    let mut pending_fallback_notices: Vec<Value> = Vec::new();
    let (session, ev_rx) = loop {
        let (ev_tx, ev_rx) = mpsc::channel(128);
        match start_harness_session_with_options(
            h_req.clone(),
            &roots,
            ev_tx,
            start_options.clone(),
        )
        .await
        {
            Ok(session) => {
                for notice in pending_fallback_notices.drain(..) {
                    state.emit_event("local_run_fallback", notice);
                }
                break (session, ev_rx);
            }
            Err(err) => {
                if can_auto_fallback
                    && hop < MAX_AUTO_FALLBACK_HOPS
                    && let Some(failed_pid) = active_profile_id.clone()
                {
                    let now = Utc::now();
                    let failure_class = classify_edge_error(&err, now);
                    let decision = state.fallback_router.write().await.record_failure(
                        &failed_pid,
                        failure_class.clone(),
                        hop,
                        &handoff_ctx,
                        now,
                    );
                    if let Ok(FallbackDecision::HandoffTo {
                        next_profile,
                        handoff_prompt,
                        recorded_global_cooldown,
                        skipped_reason,
                    }) = decision
                    {
                        handoff_ctx.attempt_history.push(FallbackAttemptRecord {
                            profile_id: failed_pid.clone(),
                            engine: h_req.engine.clone(),
                            model: h_req.model.clone(),
                            attempt: hop + 1,
                            failure: failure_class,
                            occurred_at: now,
                        });
                        pending_fallback_notices.push(json!({
                            "runId": h_req.run_id,
                            "fromEngine": h_req.engine,
                            "fromProfileId": failed_pid,
                            "toEngine": next_profile.engine,
                            "toProfileId": next_profile.id,
                            "reason": skipped_reason,
                            "recordedGlobalCooldown": recorded_global_cooldown,
                        }));
                        h_req.engine = next_profile.engine.clone();
                        h_req.model = next_profile.model.clone();
                        h_req.prompt = handoff_prompt;
                        active_profile_id = Some(next_profile.id);
                        active_model = h_req.model.clone();
                        hop += 1;
                        continue;
                    }
                }
                for notice in pending_fallback_notices.drain(..) {
                    state.emit_event("local_run_fallback", notice);
                }
                return Err(ServiceError::bad_request(err.to_string()));
            }
        }
    };

    let run_id = session.run_id.clone();
    let engine = session.engine.clone();
    let session = Arc::new(session);
    let cwd_path = std::fs::canonicalize(&cwd).unwrap_or_else(|_| PathBuf::from(&cwd));
    {
        let mut active = state.active_runs.lock().await;
        if active.contains_key(&run_id) {
            drop(active);
            session.cancel("duplicate run_id").await;
            return Err(ServiceError::with_json_body(
                StatusCode::CONFLICT,
                "HTTP_409",
                format!("run '{run_id}' is already active"),
                json!({ "error": format!("run '{run_id}' is already active") }),
            ));
        }
        active.insert(
            run_id.clone(),
            ActiveLocalRun {
                session: session.clone(),
                server_id: explicit_sid.clone(),
            },
        );
        record_active_run_cwd(&run_id, cwd_path);
    }

    state.emit_event(
        "local_run_runtime_snapshot",
        json!({
            "runId": run_id,
            "serverId": explicit_sid,
            "conversationId": h_req.conversation_id,
            "shimSessionId": shim_session_id,
            "snapshot": runtime_snapshot,
        }),
    );

    let runtime_fallback_ctx = can_auto_fallback.then_some(RuntimeFallbackContext {
        base_request: h_req,
        roots,
        start_options,
        handoff_ctx,
        hop,
        max_hops: MAX_AUTO_FALLBACK_HOPS,
    });
    let state_ev = state.clone();
    let rid_ev = run_id.clone();
    let engine_ev = engine.clone();
    let profile_ev = active_profile_id.clone();
    let model_ev = active_model;
    let sess_ev = session.clone();
    let sid_ev = explicit_sid;
    tokio::spawn(async move {
        pump_local_run_events_with_fallback(
            state_ev,
            ev_rx,
            rid_ev,
            engine_ev,
            profile_ev,
            model_ev,
            sid_ev,
            Some(sess_ev),
            runtime_fallback_ctx,
        )
        .await;
    });

    Ok(json!({
        "runId": run_id,
        "engine": engine,
        "profileId": active_profile_id,
        "cwd": cwd,
        "started": true,
        "configEpoch": runtime_snapshot.config_epoch,
        "shimKeepaliveActive": shim_session_id.is_some(),
        "shimSessionId": shim_session_id,
        "effectiveRuntime": runtime_snapshot,
    }))
}

pub async fn steer_local_run(
    state: &IpcAppState,
    run_id: &str,
    req: SteerLocalRunRequest,
) -> ServiceResult<()> {
    let entry = state.active_runs.lock().await.get(run_id).cloned();
    let Some(entry) = entry else {
        return Err(ServiceError::not_found(format!(
            "run '{run_id}' not active"
        )));
    };
    if run_owner_mismatch(entry.server_id.as_deref(), req.server_id.as_deref()) {
        return Err(run_owner_mismatch_err(run_id));
    }
    let mode = req.mode.as_deref().unwrap_or("steer");
    entry
        .session
        .steer(req.prompt, mode)
        .await
        .map_err(|err| ServiceError::bad_request(err.to_string()))
}

pub async fn cancel_local_run(
    state: &IpcAppState,
    run_id: &str,
    req: Option<CancelLocalRunRequest>,
) -> ServiceResult<bool> {
    let req_sid = req.as_ref().and_then(|r| r.server_id.as_deref());
    let entry = {
        let mut active = state.active_runs.lock().await;
        if let Some(existing) = active.get(run_id) {
            if run_owner_mismatch(existing.server_id.as_deref(), req_sid) {
                return Err(run_owner_mismatch_err(run_id));
            }
            active.remove(run_id)
        } else {
            None
        }
    };
    if let Some(entry) = entry {
        remove_active_run_cwd(run_id);
        let reason = req
            .and_then(|r| r.reason)
            .unwrap_or_else(|| "cancelled".to_string());
        entry.cancel(&reason).await;
        return Ok(true);
    }
    Ok(false)
}

pub async fn respond_local_permission(
    state: &IpcAppState,
    run_id: &str,
    req: RespondLocalPermissionRequest,
) -> ServiceResult<bool> {
    let entry = state.active_runs.lock().await.get(run_id).cloned();
    let Some(entry) = entry else {
        return Err(ServiceError::not_found(format!(
            "run '{run_id}' not active"
        )));
    };
    if run_owner_mismatch(entry.server_id.as_deref(), req.server_id.as_deref()) {
        return Err(run_owner_mismatch_err(run_id));
    }
    let (behavior, scope, option_id) = match req.decision.as_str() {
        "allow_workspace" => (
            "allow",
            Some("workspace".to_string()),
            Some("allow_workspace".to_string()),
        ),
        "allow_always" | "allow_session" => (
            "allow",
            Some("session".to_string()),
            Some("allow_session".to_string()),
        ),
        "allow" | "allow_once" | "approve_once" => (
            "allow",
            Some("once".to_string()),
            Some("allow_once".to_string()),
        ),
        _ => ("deny", None, Some("deny".to_string())),
    };
    Ok(entry
        .session
        .respond_permission(PermissionDecision {
            request_id: req.request_id,
            behavior: behavior.to_string(),
            option_id,
            scope,
            reason: req.reason,
            updated_input: None,
        })
        .await)
}
