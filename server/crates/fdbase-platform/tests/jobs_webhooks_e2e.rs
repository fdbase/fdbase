//! Permanent T14 Stress & Red-Team Security Verification Lock (`jobs_webhooks_e2e`) against real
//! PostgreSQL 17.
//!
//! Covers:
//! 1. 4 concurrent workers racing over 200 background jobs (`FOR UPDATE SKIP LOCKED`): 0 duplicates,
//!    0 missed jobs, real multi-worker distribution, and clean PG17 terminal state.
//! 2. Crashed worker lease expiration, reaper takeover, zombie worker fencing (`heartbeat` -> false,
//!    `complete` -> `AppError::Conflict`), dead-letter exhaustion, and manual `retry_dead_letter`.
//! 3. Outbound Webhook SSRF defense-in-depth: create-time rejection of loopback/IMDS/RFC1918/IPv6/
//!    `.internal`/`.local`/`file` scheme, post-creation DB-tampering preflight block with
//!    `blocked_ssrf` audit ledger, and hop-by-hop 302 redirect blocking.
//! 4. Signed HMAC-SHA256 webhook delivery, 300s replay-window rejection (`+301s`/`-301s`), tamper &
//!    wrong-secret rejection, zero plaintext secret persistence, and fail-closed Vault decryption
//!    (0 HTTP requests sent on key mismatch).
//! 5. Strict cross-organization tenant isolation across jobs, webhook endpoints, and deliveries.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use fdbase_platform::db::{DbPool, resolve_test_database_url};
use fdbase_platform::jobs::{
    BackoffPolicy, ClaimConfig, EnqueueJobRequest, JobQueue, JobStatus, ListJobsFilter,
};
use fdbase_platform::netsec;
use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault, SecretStore};
use fdbase_platform::webhooks::{
    CreateWebhookRequest, DEFAULT_REPLAY_WINDOW_SECS, DeliveryStatus, HEADER_EVENT_ID,
    HEADER_EVENT_TYPE, HEADER_SIGNATURE, HEADER_TIMESTAMP, WebhookEvent, WebhookService,
    is_ssrf_redirect_error, verify_webhook_signature,
};
use fdbase_proto::{AppError, OrgId};
use serde_json::json;
use sqlx::Row;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use uuid::Uuid;

fn test_url(scheme: &str, authority: &str, path: &str) -> String {
    format!("{scheme}://{authority}{path}")
}

async fn setup_pg_with_org(
    prefix: &str,
    max_conns: u32,
) -> Result<Option<(DbPool, OrgId)>, Box<dyn std::error::Error>> {
    let Some(database_url) = resolve_test_database_url() else {
        return Ok(None);
    };

    let db = DbPool::connect(&database_url, max_conns).await?;
    let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    db.run_migrations(&migrations_dir, "0.1.0").await?;

    let org_id = create_isolated_org(&db, prefix).await?;
    Ok(Some((db, org_id)))
}

async fn create_isolated_org(
    db: &DbPool,
    prefix: &str,
) -> Result<OrgId, Box<dyn std::error::Error>> {
    let org_id = OrgId::new();
    let slug = format!("{prefix}-{}", Uuid::new_v4().simple());
    sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
        .bind(org_id.as_uuid())
        .bind(&slug)
        .bind(format!("T14 Org {prefix}"))
        .execute(db.pool())
        .await?;
    Ok(org_id)
}

async fn cleanup_org(db: &DbPool, org_id: OrgId) {
    let _ = sqlx::query("DELETE FROM orgs WHERE id = $1")
        .bind(org_id.as_uuid())
        .execute(db.pool())
        .await;
}

struct CapturedHttpRequest {
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request(socket: &mut TcpStream) -> CapturedHttpRequest {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    let mut header_end = None;
    let mut content_length = 0usize;

    loop {
        let n = socket.read(&mut chunk).await.unwrap_or(0);
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..n]);
        if header_end.is_none()
            && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
        {
            header_end = Some(pos + 4);
            let head = String::from_utf8_lossy(&raw[..pos]);
            for line in head.lines().skip(1) {
                if let Some((k, v)) = line.split_once(':')
                    && k.trim().eq_ignore_ascii_case("content-length")
                {
                    content_length = v.trim().parse::<usize>().unwrap_or(0);
                }
            }
        }
        if let Some(end) = header_end
            && raw.len() >= end + content_length
        {
            break;
        }
    }

    let end = header_end.unwrap_or(raw.len());
    let head = String::from_utf8_lossy(&raw[..end]);
    let mut headers = HashMap::new();
    for line in head.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let body = if end <= raw.len() {
        raw[end..raw.len().min(end + content_length)].to_vec()
    } else {
        Vec::new()
    };
    CapturedHttpRequest { headers, body }
}

async fn spawn_one_shot_redirect_server(
    location: String,
) -> Result<(String, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let handle = tokio::spawn(async move {
        if let Ok((mut socket, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let _ = socket.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = socket.write_all(resp.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });
    Ok((test_url("http", &addr.to_string(), "/redirect"), handle))
}

#[tokio::test]
async fn four_workers_claim_200_jobs_with_exact_once_execution()
-> Result<(), Box<dyn std::error::Error>> {
    let Some((db, org_id)) = setup_pg_with_org("t14-stress", 16).await? else {
        return Ok(());
    };

    const TOTAL_JOBS: usize = 200;
    const WORKER_COUNT: usize = 4;

    let queue_name = format!("t14-stress-{}", Uuid::new_v4().simple());
    let queue = JobQueue::new(db.clone());

    let mut expected_ids = HashSet::with_capacity(TOTAL_JOBS);
    for idx in 0..TOTAL_JOBS {
        let priority = i32::try_from(idx % 11).unwrap_or(0) - 5;
        let rec = queue
            .enqueue(
                &EnqueueJobRequest::new(
                    org_id,
                    "stress.work",
                    json!({ "seq": idx, "priority": priority }),
                )
                .with_queue(&queue_name)
                .with_priority(priority),
            )
            .await?;
        expected_ids.insert(rec.id);
    }
    assert_eq!(expected_ids.len(), TOTAL_JOBS);

    let execution_log: Arc<Mutex<Vec<(String, Uuid)>>> =
        Arc::new(Mutex::new(Vec::with_capacity(TOTAL_JOBS)));
    let mut handles = Vec::with_capacity(WORKER_COUNT);

    for worker_idx in 0..WORKER_COUNT {
        let worker_queue = queue.clone();
        let q_name = queue_name.clone();
        let log_ref = Arc::clone(&execution_log);
        let worker_id = format!("t14-worker-{worker_idx}");

        handles.push(tokio::spawn(async move {
            let cfg = ClaimConfig::new(worker_id.clone(), q_name, Duration::from_secs(15));
            let sleep_ms = 1 + u64::try_from(worker_idx % 2).unwrap_or(0);
            while let Some(job) = worker_queue.claim_next(&cfg).await? {
                tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
                log_ref.lock().await.push((worker_id.clone(), job.id));
                let _ = worker_queue
                    .complete(
                        job.id,
                        &worker_id,
                        Some(json!({ "done_by": &worker_id, "job_id": job.id })),
                    )
                    .await?;
            }
            Ok::<(), AppError>(())
        }));
    }

    for handle in handles {
        handle.await??;
    }

    let events = execution_log.lock().await.clone();
    assert_eq!(
        events.len(),
        TOTAL_JOBS,
        "expected exactly {TOTAL_JOBS} execution events, got {}",
        events.len()
    );

    let mut per_worker_counts: HashMap<String, usize> = HashMap::new();
    let mut unique_ids = HashSet::with_capacity(TOTAL_JOBS);
    for (worker_id, job_id) in &events {
        *per_worker_counts.entry(worker_id.clone()).or_insert(0) += 1;
        unique_ids.insert(*job_id);
    }

    assert_eq!(
        per_worker_counts.len(),
        WORKER_COUNT,
        "all 4 concurrent workers must claim at least 1 job, got distribution: {per_worker_counts:?}"
    );
    for worker_idx in 0..WORKER_COUNT {
        let wid = format!("t14-worker-{worker_idx}");
        assert!(
            per_worker_counts.get(&wid).copied().unwrap_or(0) > 0,
            "worker {wid} claimed 0 jobs: {per_worker_counts:?}"
        );
    }
    assert_eq!(
        unique_ids, expected_ids,
        "detected duplicate or missing job executions"
    );

    // Verify terminal state directly in PostgreSQL 17.
    let rows = sqlx::query(
        "SELECT status, attempts, locked_by FROM background_jobs WHERE org_id = $1 AND queue = $2",
    )
    .bind(org_id.as_uuid())
    .bind(&queue_name)
    .fetch_all(db.pool())
    .await?;

    assert_eq!(rows.len(), TOTAL_JOBS);
    for row in &rows {
        let status: String = row.try_get("status")?;
        let attempts: i32 = row.try_get("attempts")?;
        let locked_by: Option<String> = row.try_get("locked_by")?;
        assert_eq!(status, "completed");
        assert_eq!(attempts, 1);
        assert!(
            locked_by.is_none(),
            "completed job must have locked_by IS NULL"
        );
    }

    cleanup_org(&db, org_id).await;
    Ok(())
}

#[tokio::test]
async fn crashed_worker_expired_lease_is_reclaimed_and_zombie_fenced()
-> Result<(), Box<dyn std::error::Error>> {
    let Some((db, org_id)) = setup_pg_with_org("t14-crash", 8).await? else {
        return Ok(());
    };

    let queue_name = format!("t14-crash-{}", Uuid::new_v4().simple());
    let queue = JobQueue::new(db.clone());
    let backoff = BackoffPolicy::default();

    // Part A: Worker A crashes mid-lease -> Worker B reaps, takes over, completes -> Zombie A fenced.
    let job = queue
        .enqueue(
            &EnqueueJobRequest::new(org_id, "crash.lease", json!({ "case": "fencing" }))
                .with_queue(&queue_name)
                .with_max_attempts(3),
        )
        .await?;

    let cfg_a = ClaimConfig::new("worker-a", &queue_name, Duration::from_millis(150));
    let claimed_a = queue
        .claim_next(&cfg_a)
        .await?
        .ok_or("worker-a failed to claim job")?;
    assert_eq!(claimed_a.id, job.id);
    assert_eq!(claimed_a.attempts, 1);
    assert_eq!(claimed_a.locked_by.as_deref(), Some("worker-a"));

    // Simulate Worker A crashing: no heartbeat, no complete; wait past the 150ms lease.
    tokio::time::sleep(Duration::from_millis(250)).await;

    let reap_report = queue
        .reap_expired_leases_with_delay(Some(Duration::ZERO), &backoff)
        .await?;
    assert!(
        reap_report.requeued >= 1,
        "expected reaper to requeue expired job, got {reap_report:?}"
    );

    // Surviving Worker B claims and completes the job.
    let cfg_b = ClaimConfig::new("worker-b", &queue_name, Duration::from_secs(10));
    let claimed_b = queue
        .claim_next(&cfg_b)
        .await?
        .ok_or("worker-b failed to claim reaped job")?;
    assert_eq!(claimed_b.id, job.id);
    assert_eq!(claimed_b.attempts, 2);
    assert_eq!(claimed_b.locked_by.as_deref(), Some("worker-b"));

    let completed_b = queue
        .complete(job.id, "worker-b", Some(json!({ "owner": "worker-b" })))
        .await?;
    assert_eq!(completed_b.status, JobStatus::Completed);
    assert_eq!(
        completed_b.result_json,
        Some(json!({ "owner": "worker-b" }))
    );

    // Zombie Worker A resurrects: heartbeat MUST return Ok(false) and complete MUST return Conflict.
    let zombie_hb = queue
        .heartbeat(job.id, "worker-a", Duration::from_secs(10))
        .await?;
    assert!(
        !zombie_hb,
        "zombie worker-a heartbeat must return Ok(false)"
    );

    let zombie_complete = queue
        .complete(
            job.id,
            "worker-a",
            Some(json!({ "owner": "worker-a-corrupted" })),
        )
        .await;
    assert!(
        matches!(zombie_complete, Err(AppError::Conflict(_))),
        "zombie worker-a complete must fail with AppError::Conflict, got: {zombie_complete:?}"
    );

    // Confirm PG17 final result is still strictly `{"owner":"worker-b"}`.
    let persisted = queue.get_job(org_id, job.id).await?;
    assert_eq!(persisted.status, JobStatus::Completed);
    assert_eq!(persisted.result_json, Some(json!({ "owner": "worker-b" })));

    // Part B: Repeated crashes exhausting max_attempts -> dead_letter -> retry_dead_letter recovery.
    let dlq_job = queue
        .enqueue(
            &EnqueueJobRequest::new(org_id, "crash.dlq", json!({ "case": "dlq" }))
                .with_queue(&queue_name)
                .with_max_attempts(2),
        )
        .await?;

    for attempt in 1..=2 {
        let short_cfg = ClaimConfig::new(
            format!("worker-crash-{attempt}"),
            &queue_name,
            Duration::from_millis(100),
        );
        let claimed = queue
            .claim_next(&short_cfg)
            .await?
            .ok_or("expected job claim for crash cycle")?;
        assert_eq!(claimed.id, dlq_job.id);
        assert_eq!(claimed.attempts, attempt);

        tokio::time::sleep(Duration::from_millis(180)).await;
        let report = queue
            .reap_expired_leases_with_delay(Some(Duration::ZERO), &backoff)
            .await?;
        if attempt < 2 {
            assert!(report.requeued >= 1);
        } else {
            assert!(
                report.dead_lettered >= 1,
                "expected dead_letter after exhausting max_attempts, got {report:?}"
            );
        }
    }

    let in_dlq = queue.get_job(org_id, dlq_job.id).await?;
    assert_eq!(in_dlq.status, JobStatus::DeadLetter);
    assert_eq!(in_dlq.attempts, 2);
    assert!(in_dlq.locked_by.is_none());

    // Dead-letter job cannot be claimed until retried.
    assert!(queue.claim_next(&cfg_b).await?.is_none());

    // Manual retry_dead_letter restores the job for execution.
    let retried = queue.retry_dead_letter(org_id, dlq_job.id).await?;
    assert_eq!(retried.status, JobStatus::Queued);
    assert_eq!(retried.attempts, 0);
    assert!(retried.last_error.is_none());

    let recovered = queue
        .claim_next(&cfg_b)
        .await?
        .ok_or("expected retried dead-letter job to be claimable")?;
    assert_eq!(recovered.id, dlq_job.id);
    assert_eq!(recovered.attempts, 1);
    let done_dlq = queue
        .complete(
            recovered.id,
            "worker-b",
            Some(json!({ "recovered_from_dlq": true })),
        )
        .await?;
    assert_eq!(done_dlq.status, JobStatus::Completed);

    cleanup_org(&db, org_id).await;
    Ok(())
}

#[tokio::test]
async fn webhook_blocks_loopback_imds_private_and_302_ssrf_redirects_with_audit_ledger()
-> Result<(), Box<dyn std::error::Error>> {
    let Some((db, org_id)) = setup_pg_with_org("t14-ssrf", 8).await? else {
        return Ok(());
    };

    let secrets = SecretStore::new(db.clone(), MasterVault::from_bytes([0x41; MASTER_KEY_LEN]));
    let svc = WebhookService::new(db.clone(), secrets)?;

    let imds_url = test_url("http", "169.254.169.254", "/latest/meta-data/");
    let file_url = test_url("file", "", "/etc/passwd");

    // 1. create_endpoint (allow_private = false) must reject 100% of SSRF targets.
    let forbidden_targets = [
        test_url("http", "127.0.0.1:8080", "/hook"),
        imds_url.clone(),
        test_url("http", "10.0.0.5", "/internal"),
        test_url("http", "172.16.0.1", "/hook"),
        test_url("http", "192.168.1.1", "/hook"),
        test_url("http", "[::1]:8080", "/hook"),
        test_url("http", "svc.internal", "/hook"),
        test_url("http", "dev.local", "/hook"),
        file_url.clone(),
    ];
    for target in &forbidden_targets {
        let res = svc
            .create_endpoint(CreateWebhookRequest {
                org_id,
                space_id: None,
                name: format!("Blocked {target}"),
                url: target.clone(),
                secret: Some("whsec_never_saved".to_string()),
                events: vec!["*".to_string()],
                enabled: true,
                allow_private: false,
                created_by: None,
            })
            .await;
        assert!(
            matches!(res, Err(AppError::Forbidden(_) | AppError::BadRequest(_))),
            "expected SSRF rejection for '{target}', got: {res:?}"
        );
    }

    // 2. Simulate post-creation DB tampering on an `allow_private = false` endpoint.
    let endpoint = svc
        .create_endpoint(CreateWebhookRequest {
            org_id,
            space_id: None,
            name: "Public Endpoint Later Tampered".to_string(),
            url: test_url("https", "1.1.1.1", "/webhook"),
            secret: Some("whsec_tamper_test".to_string()),
            events: vec!["doc.updated".to_string()],
            enabled: true,
            allow_private: false,
            created_by: None,
        })
        .await?;

    let loopback_tamper = test_url("http", "127.0.0.1:9", "/hook");
    for (tampered_url, expected_needle) in [
        (imds_url.as_str(), "169.254.169.254"),
        (loopback_tamper.as_str(), "127.0.0.1"),
    ] {
        sqlx::query("UPDATE webhook_endpoints SET url = $1 WHERE id = $2")
            .bind(tampered_url)
            .bind(endpoint.id)
            .execute(db.pool())
            .await?;

        let reloaded = svc.get_endpoint(org_id, endpoint.id).await?;
        assert!(!reloaded.allow_private);
        assert_eq!(reloaded.url, tampered_url);

        let event = WebhookEvent::new("doc.updated", json!({ "target": tampered_url }));
        let delivery = svc.deliver_to_endpoint(&reloaded, &event).await?;
        assert_eq!(
            delivery.status,
            DeliveryStatus::BlockedSsrf,
            "expected BlockedSsrf for tampered URL {tampered_url}"
        );
        assert_eq!(delivery.http_status, None);
        assert!(
            delivery
                .error_message
                .as_deref()
                .unwrap_or_default()
                .contains(expected_needle),
            "expected error_message to reference '{expected_needle}', got: {:?}",
            delivery.error_message
        );
    }

    // Verify PG17 `webhook_deliveries` table persisted both `blocked_ssrf` rows with reasons.
    let audit_rows = sqlx::query(
        "SELECT status, error_message FROM webhook_deliveries WHERE org_id = $1 AND endpoint_id = $2 ORDER BY created_at ASC",
    )
    .bind(org_id.as_uuid())
    .bind(endpoint.id)
    .fetch_all(db.pool())
    .await?;
    assert_eq!(audit_rows.len(), 2);
    for row in &audit_rows {
        let status: String = row.try_get("status")?;
        let error_message: Option<String> = row.try_get("error_message")?;
        assert_eq!(status, "blocked_ssrf");
        assert!(error_message.as_deref().is_some_and(|m| !m.is_empty()));
    }

    // 3. Verify `netsec::build_safe_http_client(false, ...)` blocks 302 redirects to IMDS,
    //    RFC1918 private IPs, and non-HTTP schemes before following the hop.
    let safe_client = netsec::build_safe_http_client(false, Duration::from_secs(5))?;
    let private_redirect = test_url("http", "10.0.0.9", "/admin");
    for redirect_target in [&imds_url, &private_redirect] {
        let (url, handle) = spawn_one_shot_redirect_server(redirect_target.clone()).await?;
        let err = match safe_client
            .post(&url)
            .body(r#"{"probe":true}"#)
            .send()
            .await
        {
            Ok(resp) => {
                let _ = handle.await;
                return Err(format!(
                    "302 redirect to '{redirect_target}' was NOT blocked (got HTTP {})",
                    resp.status()
                )
                .into());
            }
            Err(err) => err,
        };
        let _ = handle.await;
        assert!(
            err.is_redirect(),
            "expected redirect error for '{redirect_target}', got: {err}"
        );
        assert!(
            is_ssrf_redirect_error(&err),
            "expected is_ssrf_redirect_error == true for '{redirect_target}', got: {err}"
        );
    }

    // 302 -> `file` scheme: direct client must never follow it, and WebhookService must
    // record a clear blocked/failed audit entry in `webhook_deliveries`.
    let (file_redir_url, file_handle) = spawn_one_shot_redirect_server(file_url.clone()).await?;
    let file_res = safe_client.post(&file_redir_url).send().await;
    let _ = file_handle.await;
    match file_res {
        Err(err) => assert!(
            err.is_redirect() || err.is_builder(),
            "unexpected error for file scheme redirect: {err}"
        ),
        Ok(resp) => assert_eq!(
            resp.status(),
            reqwest::StatusCode::FOUND,
            "file scheme redirect must never be followed"
        ),
    }

    let (svc_file_redir_url, svc_file_handle) = spawn_one_shot_redirect_server(file_url).await?;
    let redirect_ep = svc
        .create_endpoint(CreateWebhookRequest {
            org_id,
            space_id: None,
            name: "Local 302 File Scheme Probe".to_string(),
            url: svc_file_redir_url,
            secret: Some("whsec_redir_audit".to_string()),
            events: vec!["probe.redirect".to_string()],
            enabled: true,
            allow_private: true,
            created_by: None,
        })
        .await?;
    let redir_record = svc
        .deliver_to_endpoint(
            &redirect_ep,
            &WebhookEvent::new("probe.redirect", json!({ "check": "file_scheme" })),
        )
        .await?;
    let _ = svc_file_handle.await;
    assert_ne!(
        redir_record.status,
        DeliveryStatus::Delivered,
        "302 -> file scheme must never be recorded as delivered"
    );
    assert!(
        redir_record
            .error_message
            .as_deref()
            .is_some_and(|m| !m.is_empty()),
        "expected audit error_message for blocked/failed redirect delivery"
    );

    cleanup_org(&db, org_id).await;
    Ok(())
}

#[tokio::test]
async fn webhook_signed_delivery_replay_rejection_and_fail_closed_secret_decrypt()
-> Result<(), Box<dyn std::error::Error>> {
    let Some((db, org_id)) = setup_pg_with_org("t14-sign", 8).await? else {
        return Ok(());
    };

    let vault_a = MasterVault::from_bytes([0x55; MASTER_KEY_LEN]);
    let svc_a = WebhookService::new(db.clone(), SecretStore::new(db.clone(), vault_a))?;

    // 1. Real local receiver for signed delivery roundtrip.
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server = tokio::spawn(async move {
        let Ok((mut socket, _)) = listener.accept().await else {
            return None;
        };
        let captured = read_http_request(&mut socket).await;
        let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"ack\":\"valid\"}";
        let _ = socket.write_all(resp.as_bytes()).await;
        let _ = socket.shutdown().await;
        Some(captured)
    });

    let signing_secret = "whsec_t14_super_secret_signing_key_999";
    let endpoint = svc_a
        .create_endpoint(CreateWebhookRequest {
            org_id,
            space_id: None,
            name: "Signed Receiver".to_string(),
            url: test_url("http", &addr.to_string(), "/events"),
            secret: Some(signing_secret.to_string()),
            events: vec!["approval.decided".to_string()],
            enabled: true,
            allow_private: true,
            created_by: None,
        })
        .await?;
    let secret_id = endpoint
        .secret_id
        .ok_or("expected encrypted secret_id on created webhook endpoint")?;

    let event = WebhookEvent::new(
        "approval.decided",
        json!({ "approval_id": "apr_001", "decision": "approved" }),
    );
    let deliveries = svc_a.dispatch_event(org_id, &event).await?;
    assert_eq!(deliveries.len(), 1);
    assert_eq!(deliveries[0].status, DeliveryStatus::Delivered);
    assert_eq!(deliveries[0].http_status, Some(200));

    let captured = server
        .await?
        .ok_or("local webhook receiver did not accept request")?;

    let sig_header = captured
        .headers
        .get(&HEADER_SIGNATURE.to_ascii_lowercase())
        .cloned()
        .ok_or("missing X-FDBase-Signature header")?;
    let ts_header = captured
        .headers
        .get(&HEADER_TIMESTAMP.to_ascii_lowercase())
        .cloned()
        .ok_or("missing X-FDBase-Timestamp header")?;
    let event_id_header = captured
        .headers
        .get(&HEADER_EVENT_ID.to_ascii_lowercase())
        .cloned()
        .ok_or("missing X-FDBase-Event-Id header")?;
    let event_type_header = captured
        .headers
        .get(&HEADER_EVENT_TYPE.to_ascii_lowercase())
        .cloned()
        .ok_or("missing X-FDBase-Event-Type header")?;

    assert_eq!(event_id_header, event.event_id);
    assert_eq!(event_type_header, "approval.decided");
    let ts: i64 = ts_header.parse()?;

    // Valid signature passes.
    verify_webhook_signature(
        signing_secret,
        &sig_header,
        &captured.body,
        ts,
        DEFAULT_REPLAY_WINDOW_SECS,
    )?;

    // Tampering 1 byte of body must fail with Unauthorized.
    let mut tampered_body = captured.body.clone();
    if let Some(first) = tampered_body.first_mut() {
        *first ^= 0x01;
    }
    assert!(matches!(
        verify_webhook_signature(
            signing_secret,
            &sig_header,
            &tampered_body,
            ts,
            DEFAULT_REPLAY_WINDOW_SECS
        ),
        Err(AppError::Unauthorized(_))
    ));

    // +301s and -301s replay skew must fail with Unauthorized.
    assert!(matches!(
        verify_webhook_signature(
            signing_secret,
            &sig_header,
            &captured.body,
            ts + 301,
            DEFAULT_REPLAY_WINDOW_SECS
        ),
        Err(AppError::Unauthorized(_))
    ));
    assert!(matches!(
        verify_webhook_signature(
            signing_secret,
            &sig_header,
            &captured.body,
            ts - 301,
            DEFAULT_REPLAY_WINDOW_SECS
        ),
        Err(AppError::Unauthorized(_))
    ));

    // Wrong signing secret must fail with Unauthorized.
    assert!(matches!(
        verify_webhook_signature(
            "whsec_wrong_secret_key",
            &sig_header,
            &captured.body,
            ts,
            DEFAULT_REPLAY_WINDOW_SECS
        ),
        Err(AppError::Unauthorized(_))
    ));

    // Verify zero plaintext secret on disk in `webhook_endpoints` and `secrets`.
    let endpoint_row_text: String =
        sqlx::query_scalar("SELECT row_to_json(w)::text FROM webhook_endpoints w WHERE id = $1")
            .bind(endpoint.id)
            .fetch_one(db.pool())
            .await?;
    assert!(
        !endpoint_row_text.contains(signing_secret),
        "webhook_endpoints leaked plaintext secret"
    );
    let ciphertext: Vec<u8> =
        sqlx::query_scalar("SELECT ciphertext FROM secrets WHERE id = $1 AND org_id = $2")
            .bind(secret_id.as_uuid())
            .bind(org_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert!(
        !ciphertext
            .windows(signing_secret.len())
            .any(|w| w == signing_secret.as_bytes()),
        "secrets.ciphertext must not contain plaintext signing secret"
    );

    // 2. Fail-closed Vault decryption test: different MasterVault key MUST send 0 HTTP requests.
    let fail_listener = TcpListener::bind("127.0.0.1:0").await?;
    let fail_addr = fail_listener.local_addr()?;
    let received_count = Arc::new(AtomicUsize::new(0));
    let count_clone = Arc::clone(&received_count);
    let fail_server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = fail_listener.accept().await {
            count_clone.fetch_add(1, Ordering::SeqCst);
            let _ = read_http_request(&mut socket).await;
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await;
            let _ = socket.shutdown().await;
        }
    });

    let fail_ep = svc_a
        .create_endpoint(CreateWebhookRequest {
            org_id,
            space_id: None,
            name: "Fail-Closed Vault Probe".to_string(),
            url: test_url("http", &fail_addr.to_string(), "/must-not-receive"),
            secret: Some("whsec_encrypted_under_vault_a".to_string()),
            events: vec!["*".to_string()],
            enabled: true,
            allow_private: true,
            created_by: None,
        })
        .await?;

    let wrong_vault = MasterVault::from_bytes([0xee; MASTER_KEY_LEN]);
    let svc_wrong_key = WebhookService::new(db.clone(), SecretStore::new(db.clone(), wrong_vault))?;
    let fail_record = svc_wrong_key
        .deliver_to_endpoint(
            &fail_ep,
            &WebhookEvent::new("approval.decided", json!({ "must_not_send": true })),
        )
        .await?;

    tokio::time::sleep(Duration::from_millis(50)).await;
    fail_server.abort();

    assert_eq!(
        received_count.load(Ordering::SeqCst),
        0,
        "fail-closed violation: HTTP request was sent despite Vault decryption failure!"
    );
    assert_eq!(fail_record.status, DeliveryStatus::Failed);
    assert_eq!(fail_record.http_status, None);
    assert!(fail_record.signature_header.is_empty());
    assert!(
        fail_record
            .error_message
            .as_deref()
            .unwrap_or_default()
            .contains("fail-closed")
    );

    let fail_audit = svc_a.list_deliveries(org_id, Some(fail_ep.id), 10).await?;
    assert_eq!(fail_audit.len(), 1);
    assert_eq!(fail_audit[0].status, DeliveryStatus::Failed);

    cleanup_org(&db, org_id).await;
    Ok(())
}

#[tokio::test]
async fn cross_org_tenant_isolation_for_jobs_and_webhooks() -> Result<(), Box<dyn std::error::Error>>
{
    let Some((db, org1)) = setup_pg_with_org("t14-iso1", 8).await? else {
        return Ok(());
    };
    let org2 = create_isolated_org(&db, "t14-iso2").await?;

    let queue = JobQueue::new(db.clone());
    let vault = MasterVault::from_bytes([0x77; MASTER_KEY_LEN]);
    let webhooks = WebhookService::new(db.clone(), SecretStore::new(db.clone(), vault))?;

    let q1 = format!("iso-q-{}", Uuid::new_v4().simple());
    let job1 = queue
        .enqueue(&EnqueueJobRequest::new(org1, "org1.task", json!({"org": 1})).with_queue(&q1))
        .await?;
    let job2 = queue
        .enqueue(&EnqueueJobRequest::new(org2, "org2.task", json!({"org": 2})).with_queue(&q1))
        .await?;

    // Jobs isolation
    let org1_jobs = queue.list_jobs(&ListJobsFilter::for_org(org1)).await?;
    assert_eq!(org1_jobs.len(), 1);
    assert_eq!(org1_jobs[0].id, job1.id);
    assert!(
        org1_jobs
            .iter()
            .all(|j| j.org_id == org1 && j.id != job2.id)
    );
    assert!(matches!(
        queue.get_job(org1, job2.id).await,
        Err(AppError::NotFound(_))
    ));
    assert!(matches!(
        queue.cancel_job(org1, job2.id).await,
        Err(AppError::NotFound(_))
    ));

    // Webhook endpoints & deliveries isolation
    let mut ep1 = webhooks
        .create_endpoint(CreateWebhookRequest {
            org_id: org1,
            space_id: None,
            name: "Org1 Hook".to_string(),
            url: test_url("https", "1.1.1.1", "/org1"),
            secret: Some("whsec_org1".to_string()),
            events: vec!["*".to_string()],
            enabled: true,
            allow_private: false,
            created_by: None,
        })
        .await?;
    let mut ep2 = webhooks
        .create_endpoint(CreateWebhookRequest {
            org_id: org2,
            space_id: None,
            name: "Org2 Hook".to_string(),
            url: test_url("https", "1.1.1.1", "/org2"),
            secret: Some("whsec_org2".to_string()),
            events: vec!["*".to_string()],
            enabled: true,
            allow_private: false,
            created_by: None,
        })
        .await?;

    // Trigger deterministic blocked_ssrf audit rows for both orgs without external network calls.
    ep1.url = test_url("http", "127.0.0.1:9", "/org1");
    ep2.url = test_url("http", "127.0.0.1:9", "/org2");
    let del1 = webhooks
        .deliver_to_endpoint(&ep1, &WebhookEvent::new("org1.ev", json!({"org": 1})))
        .await?;
    let del2 = webhooks
        .deliver_to_endpoint(&ep2, &WebhookEvent::new("org2.ev", json!({"org": 2})))
        .await?;
    assert_eq!(del1.status, DeliveryStatus::BlockedSsrf);
    assert_eq!(del2.status, DeliveryStatus::BlockedSsrf);

    let org1_eps = webhooks.list_endpoints(org1).await?;
    assert_eq!(org1_eps.len(), 1);
    assert_eq!(org1_eps[0].id, ep1.id);
    assert!(matches!(
        webhooks.get_endpoint(org1, ep2.id).await,
        Err(AppError::NotFound(_))
    ));
    assert!(!webhooks.delete_endpoint(org1, ep2.id).await?);

    let org1_dels = webhooks.list_deliveries(org1, None, 100).await?;
    assert_eq!(org1_dels.len(), 1);
    assert_eq!(org1_dels[0].id, del1.id);
    assert!(
        org1_dels
            .iter()
            .all(|d| d.org_id == org1 && d.id != del2.id)
    );
    let cross_ep_dels = webhooks.list_deliveries(org1, Some(ep2.id), 100).await?;
    assert!(
        cross_ep_dels.is_empty(),
        "org1 must not see org2 deliveries even when filtering by ep2.id"
    );

    cleanup_org(&db, org2).await;
    cleanup_org(&db, org1).await;
    Ok(())
}
