//! T38 permanent consolidated Stage V PostgreSQL 17 E2E milestone lock (`e2e_v0_5`).
//!
//! Verifies all 7 Stage V Core Plugins (`core.calendar`, `core.meetings`, `core.projects`,
//! `core.collab`, `core.refinery`, `core.rag`, `core.gitkb`) working together in a unified
//! workspace lifecycle, their lossless org/space plugin switches, and complete `SpaceDeleteHook`
//! reclamation across every Stage V PostgreSQL table.
//!
//! Run with:
//! `REQUIRE_PG_TESTS=1 DATABASE_URL=postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase cargo test -p fdbase-server --test e2e_v0_5 -- --test-threads=1 --nocapture`

mod common;

use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};

use axum::http::{Method, StatusCode};
use chrono::{DateTime, Utc};
use common::{
    PG_TEST_LOCK, build_pg_app_with_gitkb_loopback, cleanup_tenant, seed_isolated_org_and_login,
    send_json, send_status,
};
use fdbase_proto::dto::calendar::{
    CalendarEventSummary, CalendarSummary, CreateCalendarEventRequest, CreateCalendarRequest,
};
use fdbase_proto::dto::collab::{
    CollabAnchor, CollabCommentView, CollabThreadSummary, CreateCollabCommentRequest,
    CreateCollabThreadRequest, UpdateCollabThreadStatusRequest,
};
use fdbase_proto::dto::gitkb::{
    GitKbPullRequest, GitKbPushRequest, GitKbRepoConfigSummary, GitKbSyncResult,
    GitKbSyncRunSummary, UpsertGitKbRepoRequest,
};
use fdbase_proto::dto::kb::{
    CreateDocumentRequest, DocumentDetail, DocumentSummary, UpdateDocumentRequest,
};
use fdbase_proto::dto::meetings::{
    CreateMeetingActionItemRequest, CreateMeetingRequest, MeetingActionItemSummary, MeetingDetail,
    MeetingSummary,
};
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_CALENDAR, CORE_PLUGIN_CHANNELS, CORE_PLUGIN_CHAT, CORE_PLUGIN_COLLAB,
    CORE_PLUGIN_CONNECTORS, CORE_PLUGIN_DEVSTUDIO, CORE_PLUGIN_GITKB, CORE_PLUGIN_KB,
    CORE_PLUGIN_MEETINGS, CORE_PLUGIN_ONTOLOGY, CORE_PLUGIN_PROJECTS, CORE_PLUGIN_RAG,
    CORE_PLUGIN_REFINERY, CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKFLOWS, PluginListResponse,
    PluginSummary, UpdatePluginStateRequest,
};
use fdbase_proto::dto::projects::{
    CreateMilestoneRequest, CreateProjectRequest, CreateTaskRequest, MilestoneSummary,
    ProjectDetail, ProjectSummary, TaskSummary, TransitionTaskRequest,
};
use fdbase_proto::dto::rag::{
    IndexRagDocumentRequest, RagDocumentSummary, RagSearchRequest, RagSearchResponse,
    RagStatusResponse,
};
use fdbase_proto::dto::refinery::{
    RefineryDocumentDetail, RefineryDocumentSummary, SubmitRefineryTextRequest,
};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary};
use fdbase_proto::{
    CalendarEventStatus, CollabThreadStatus, GitKbAuthKind, GitKbSyncDirection, GitKbSyncStatus,
    MeetingActionPriority, MeetingStatus, RagBackendMode, RagIndexStatus, RagSearchStrategy,
    RefineryJobStatus, RefineryParserKind, SpaceId, TaskPriority, TaskStatus, ToolDescriptor,
};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

const STAGE5_PLUGINS: [&str; 7] = [
    CORE_PLUGIN_CALENDAR,
    CORE_PLUGIN_MEETINGS,
    CORE_PLUGIN_PROJECTS,
    CORE_PLUGIN_COLLAB,
    CORE_PLUGIN_REFINERY,
    CORE_PLUGIN_RAG,
    CORE_PLUGIN_GITKB,
];

const ALL_CORE_PLUGINS: [&str; 15] = [
    CORE_PLUGIN_CHAT,
    CORE_PLUGIN_KB,
    CORE_PLUGIN_TABLES,
    CORE_PLUGIN_CALENDAR,
    CORE_PLUGIN_MEETINGS,
    CORE_PLUGIN_PROJECTS,
    CORE_PLUGIN_COLLAB,
    CORE_PLUGIN_REFINERY,
    CORE_PLUGIN_RAG,
    CORE_PLUGIN_GITKB,
    CORE_PLUGIN_WORKFLOWS,
    CORE_PLUGIN_ONTOLOGY,
    CORE_PLUGIN_CONNECTORS,
    CORE_PLUGIN_CHANNELS,
    CORE_PLUGIN_DEVSTUDIO,
];

fn parse_utc(ts: &str) -> Result<DateTime<Utc>, Box<dyn std::error::Error>> {
    Ok(DateTime::parse_from_rfc3339(ts)?.with_timezone(&Utc))
}

fn assert_plugin_disabled(status: StatusCode, body: &[u8], context: &str) {
    let text = String::from_utf8_lossy(body);
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "{context}: expected 404 plugin_disabled, got {status} body={text}"
    );
    assert!(
        text.contains("plugin_disabled"),
        "{context}: expected body to contain 'plugin_disabled', got body={text}"
    );
}

fn run_git_sync(dir: &Path, args: &[&str]) -> Result<String, Box<dyn std::error::Error>> {
    let mut cmd = StdCommand::new("git");
    for (k, _) in std::env::vars_os() {
        if let Some(s) = k.to_str()
            && s.starts_with("GIT_")
        {
            cmd.env_remove(&k);
        }
    }
    let out = cmd
        .current_dir(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()?;
    if !out.status.success() {
        return Err(format!(
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        )
        .into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn decode_chunked(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < input.len() {
        let Some(rel_end) = input[pos..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_str = String::from_utf8_lossy(&input[pos..pos + rel_end]);
        let size_hex = size_str.split(';').next().unwrap_or("").trim();
        let Ok(chunk_len) = usize::from_str_radix(size_hex, 16) else {
            break;
        };
        pos += rel_end + 2;
        if chunk_len == 0 || pos + chunk_len > input.len() {
            break;
        }
        out.extend_from_slice(&input[pos..pos + chunk_len]);
        pos += chunk_len + 2;
    }
    out
}

/// Minimal ephemeral HTTP smart-Git server backed by `git-http-backend` on `127.0.0.1`.
async fn spawn_git_http_server(
    project_root: PathBuf,
) -> Result<(String, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
    let exec_out = StdCommand::new("git").arg("--exec-path").output()?;
    let exec_path = String::from_utf8_lossy(&exec_out.stdout).trim().to_string();
    let backend_bin = PathBuf::from(exec_path).join("git-http-backend");

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let root = project_root.clone();
            let bin = backend_bin.clone();
            tokio::spawn(async move {
                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 8192];
                let header_end;
                loop {
                    let Ok(n) = socket.read(&mut tmp).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    req_buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = req_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = pos + 4;
                        break;
                    }
                }

                let header_text = String::from_utf8_lossy(&req_buf[..header_end]).to_string();
                let mut lines = header_text.lines();
                let Some(req_line) = lines.next() else {
                    return;
                };
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let target = parts.next().unwrap_or("/").to_string();

                let mut content_length: usize = 0;
                let mut content_type = String::new();
                let mut is_chunked = false;
                for line in lines {
                    if let Some((k, v)) = line.split_once(':') {
                        let key = k.trim().to_ascii_lowercase();
                        let val = v.trim();
                        if key == "content-length" {
                            content_length = val.parse().unwrap_or(0);
                        } else if key == "content-type" {
                            content_type = val.to_string();
                        } else if key == "transfer-encoding"
                            && val.to_ascii_lowercase().contains("chunked")
                        {
                            is_chunked = true;
                        }
                    }
                }

                let mut body = req_buf[header_end..].to_vec();
                if is_chunked {
                    while !body.windows(5).any(|w| w == b"0\r\n\r\n") {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            break;
                        };
                        if n == 0 {
                            break;
                        }
                        body.extend_from_slice(&tmp[..n]);
                    }
                    body = decode_chunked(&body);
                } else {
                    while body.len() < content_length {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            break;
                        };
                        if n == 0 {
                            break;
                        }
                        body.extend_from_slice(&tmp[..n]);
                    }
                    body.truncate(content_length);
                }

                let (path_info, query_string) = match target.split_once('?') {
                    Some((p, q)) => (p.to_string(), q.to_string()),
                    None => (target, String::new()),
                };

                let mut cmd = tokio::process::Command::new(&bin);
                cmd.env("GIT_PROJECT_ROOT", &root)
                    .env("GIT_HTTP_EXPORT_ALL", "1")
                    .env("REQUEST_METHOD", &method)
                    .env("PATH_INFO", &path_info)
                    .env("QUERY_STRING", &query_string)
                    .env("CONTENT_TYPE", &content_type)
                    .env("CONTENT_LENGTH", body.len().to_string())
                    .env("REMOTE_USER", "fdbase-e2e")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());

                let Ok(mut child) = cmd.spawn() else {
                    return;
                };
                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(&body).await;
                    let _ = stdin.shutdown().await;
                }
                let Ok(output) = child.wait_with_output().await else {
                    return;
                };

                let raw = output.stdout;
                let (cgi_headers, cgi_body) =
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        (&raw[..pos], &raw[pos + 4..])
                    } else if let Some(pos) = raw.windows(2).position(|w| w == b"\n\n") {
                        (&raw[..pos], &raw[pos + 2..])
                    } else {
                        (&raw[..0], &raw[..])
                    };

                let mut status_line = "200 OK".to_string();
                let mut resp_headers = Vec::new();
                for line in String::from_utf8_lossy(cgi_headers).lines() {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("status") {
                            status_line = v.trim().to_string();
                        } else {
                            resp_headers.push(format!("{}: {}", k.trim(), v.trim()));
                        }
                    }
                }

                let mut http_resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    cgi_body.len()
                );
                for h in resp_headers {
                    http_resp.push_str(&h);
                    http_resp.push_str("\r\n");
                }
                http_resp.push_str("\r\n");
                let _ = socket.write_all(http_resp.as_bytes()).await;
                let _ = socket.write_all(cgi_body).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    Ok((format!("http://{addr}"), handle))
}

struct EphemeralGitRemote {
    tmp_root: PathBuf,
    bare_repo: PathBuf,
    remote_url: String,
    server_handle: tokio::task::JoinHandle<()>,
}

impl EphemeralGitRemote {
    async fn start(
        prefix: &str,
        seed_filename: &str,
        seed_content: &str,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let suffix = Uuid::new_v4().simple().to_string();
        let tmp_root = std::env::temp_dir().join(format!("fdbase-e2e-v05-{prefix}-{suffix}"));
        let srv_root = tmp_root.join("srv");
        let bare_repo = srv_root.join("kb.git");
        let seed_clone = tmp_root.join("seed");
        std::fs::create_dir_all(&bare_repo)?;
        std::fs::create_dir_all(&seed_clone)?;

        run_git_sync(&bare_repo, &["init", "--bare", "-b", "main"])?;
        run_git_sync(
            &bare_repo,
            &["--git-dir=.", "config", "http.receivepack", "true"],
        )?;

        run_git_sync(&seed_clone, &["init", "-b", "main"])?;
        std::fs::write(seed_clone.join(seed_filename), seed_content)?;
        run_git_sync(&seed_clone, &["add", "."])?;
        run_git_sync(
            &seed_clone,
            &[
                "-c",
                "user.name=StageV Seeder",
                "-c",
                "user.email=seeder@fdbase.local",
                "commit",
                "-m",
                "seed stage5 markdown",
            ],
        )?;
        run_git_sync(
            &seed_clone,
            &["remote", "add", "origin", &bare_repo.to_string_lossy()],
        )?;
        run_git_sync(&seed_clone, &["push", "origin", "main"])?;

        let (base_url, server_handle) = spawn_git_http_server(srv_root).await?;
        let remote_url = format!("{base_url}/kb.git");
        Ok(Self {
            tmp_root,
            bare_repo,
            remote_url,
            server_handle,
        })
    }

    fn head_commit(&self) -> Result<String, Box<dyn std::error::Error>> {
        Ok(run_git_sync(
            &self.bare_repo,
            &["--git-dir=.", "rev-parse", "refs/heads/main"],
        )?
        .trim()
        .to_string())
    }

    fn cleanup(self) {
        self.server_handle.abort();
        let _ = std::fs::remove_dir_all(&self.tmp_root);
    }
}

async fn count_space_rows(
    db: &fdbase_platform::db::DbPool,
    table: &str,
    space_id: SpaceId,
) -> Result<i64, Box<dyn std::error::Error>> {
    let query = format!("SELECT COUNT(*)::BIGINT FROM {table} WHERE space_id = $1");
    let count: i64 = sqlx::query_scalar(&query)
        .bind(space_id.as_uuid())
        .fetch_one(db.pool())
        .await?;
    Ok(count)
}

#[tokio::test]
async fn e2e_v0_5_all_seven_stage5_plugins_unified_workbench_flow()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app_with_gitkb_loopback(true).await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t38-unified").await?;
    let space_id = tenant.space_id;
    let git_remote = EphemeralGitRemote::start(
        "unified",
        "architecture.md",
        "# Stage V Architecture\n\nInitial remote knowledge base handbook.\n",
    )
    .await?;
    let initial_remote_head = git_remote.head_commit()?;

    // Seed a KB document that other Stage V modules cross-reference via `fdb://`.
    let kb_doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&tenant.token),
        Some(&CreateDocumentRequest {
            space_id,
            folder_id: None,
            title: "Stage V Unified Runbook".to_string(),
            content_md: Some(
                "# Stage V Unified Runbook\n\nUnified workbench milestone verification document.\n"
                    .to_string(),
            ),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let kb_uri = format!("fdb://{space_id}/kb/doc/{}", kb_doc.id);

    // 1. core.calendar: create calendar + event -> verify listed.
    let calendar: CalendarSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/calendars",
        Some(&tenant.token),
        Some(&CreateCalendarRequest {
            space_id,
            name: "Stage V Launch Calendar".to_string(),
            description: Some("Unified workbench schedule".to_string()),
            color: Some("#2563eb".to_string()),
            timezone: Some("Asia/Shanghai".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let cal_event: CalendarEventSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&tenant.token),
        Some(&CreateCalendarEventRequest {
            calendar_id: calendar.id,
            title: "Stage V Readiness Review".to_string(),
            description: Some("Review all 7 core plugins".to_string()),
            location: Some("HQ Room 501".to_string()),
            starts_at: parse_utc("2026-09-01T02:00:00Z")?,
            ends_at: parse_utc("2026-09-01T03:00:00Z")?,
            all_day: Some(false),
            timezone: Some("Asia/Shanghai".to_string()),
            rrule: None,
            status: Some(CalendarEventStatus::Confirmed),
            attendees: Some(vec!["owner@fdbase.local".to_string()]),
            linked_uris: Some(vec![kb_uri.clone()]),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let cal_uri = format!("fdb://{space_id}/calendar/event/{}", cal_event.id);

    let listed_calendars: Vec<CalendarSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/calendar/calendars?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(listed_calendars.iter().any(|c| c.id == calendar.id));

    let listed_events: Vec<CalendarEventSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/calendar/events?space_id={space_id}&calendar_id={}",
            calendar.id
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(listed_events.iter().any(|e| e.id == cal_event.id));

    // 2. core.meetings: create meeting referencing calendar/KB via fdb:// + action item -> verify listed.
    let meeting: MeetingDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings",
        Some(&tenant.token),
        Some(&CreateMeetingRequest {
            space_id,
            title: "Stage V Sign-Off Sync".to_string(),
            status: Some(MeetingStatus::Completed),
            started_at: Some(parse_utc("2026-09-01T02:00:00Z")?),
            ended_at: Some(parse_utc("2026-09-01T03:00:00Z")?),
            location: Some("HQ Room 501".to_string()),
            participants: Some(vec!["Alice Chen".to_string(), "Bob Li".to_string()]),
            summary_md: Some("Confirmed readiness across all 7 plugins.".to_string()),
            transcript_md: Some("Alice: All modules pass.\nBob: Shipping v0.5.".to_string()),
            notes_md: Some("- Lock E2E milestone".to_string()),
            linked_uris: Some(vec![cal_uri.clone(), kb_uri.clone()]),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(meeting.meeting.linked_uris, vec![cal_uri, kb_uri.clone()]);

    let action_item: MeetingActionItemSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/action-items", meeting.meeting.id),
        Some(&tenant.token),
        Some(&CreateMeetingActionItemRequest {
            title: "Publish Stage V release notes".to_string(),
            assignee_name: Some("Alice Chen".to_string()),
            due_at: None,
            priority: Some(MeetingActionPriority::High),
            linked_uri: Some(kb_uri.clone()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let listed_meetings: Vec<MeetingSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/meetings?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(listed_meetings.iter().any(|m| m.id == meeting.meeting.id));

    let meeting_detail: MeetingDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/meetings/{}", meeting.meeting.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        meeting_detail
            .action_items
            .iter()
            .any(|a| a.id == action_item.id)
    );

    // 3. core.projects: create project + milestone + task, transition task todo -> in_progress -> done -> verify state.
    let project: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&tenant.token),
        Some(&CreateProjectRequest {
            space_id,
            key: Some("STG5".to_string()),
            name: "Stage V Delivery".to_string(),
            description: Some("Unified workbench delivery tracking".to_string()),
            lead_name: Some("Alice Chen".to_string()),
            color: Some("#059669".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let milestone: MilestoneSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/milestones", project.id),
        Some(&tenant.token),
        Some(&CreateMilestoneRequest {
            title: "v0.5 Milestone Lock".to_string(),
            description: Some("All 7 Stage V plugins verified".to_string()),
            due_at: None,
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let task: TaskSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks", project.id),
        Some(&tenant.token),
        Some(&CreateTaskRequest {
            milestone_id: Some(milestone.id),
            title: "Verify unified Stage V lifecycle".to_string(),
            description: Some("Execute consolidated E2E lock".to_string()),
            status: Some(TaskStatus::Todo),
            priority: Some(TaskPriority::High),
            assignee_name: Some("Alice Chen".to_string()),
            due_at: None,
            labels: Some(vec!["stage-v".to_string()]),
            linked_uris: Some(vec![kb_uri.clone()]),
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(task.status, TaskStatus::Todo);

    for next_status in [TaskStatus::InProgress, TaskStatus::Done] {
        let transitioned: TaskSummary = send_json(
            &app,
            Method::POST,
            &format!(
                "/api/v1/projects/{}/tasks/{}/transition",
                project.id, task.id
            ),
            Some(&tenant.token),
            Some(&TransitionTaskRequest {
                status: next_status,
                note: Some(format!("advance task to {next_status:?}")),
            }),
            StatusCode::OK,
        )
        .await?;
        assert_eq!(transitioned.status, next_status);
    }

    let project_detail: ProjectDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/projects/{}", project.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        project_detail
            .milestones
            .iter()
            .any(|m| m.id == milestone.id)
    );
    let fetched_task = project_detail
        .tasks
        .iter()
        .find(|t| t.id == task.id)
        .ok_or("task missing from GET /api/v1/projects/{id}")?;
    assert_eq!(fetched_task.status, TaskStatus::Done);

    // 4. core.collab: create anchored comment thread on KB doc fdb://{space}/kb/doc/{doc_id} + reply + resolve -> verify listed.
    let thread: CollabThreadSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/threads",
        Some(&tenant.token),
        Some(&CreateCollabThreadRequest {
            space_id,
            target_uri: kb_uri.clone(),
            anchor: Some(CollabAnchor {
                quote: Some("Unified workbench milestone verification".to_string()),
                section_path: Some("Stage V Unified Runbook".to_string()),
                page_no: Some(1),
                start_offset: Some(0),
                end_offset: Some(38),
                bbox_json: Some(json!({"x": 0.1, "y": 0.15, "w": 0.6, "h": 0.05})),
            }),
            body: "Confirming anchored thread on KB doc @alice".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(thread.status, CollabThreadStatus::Open);

    let reply: CollabCommentView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/collab/threads/{}/comments", thread.id),
        Some(&tenant.token),
        Some(&CreateCollabCommentRequest {
            body: "Looks good, resolving thread.".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(reply.thread_id, thread.id);

    let resolved_thread: CollabThreadSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/collab/threads/{}/status", thread.id),
        Some(&tenant.token),
        Some(&UpdateCollabThreadStatusRequest {
            status: CollabThreadStatus::Resolved,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(resolved_thread.status, CollabThreadStatus::Resolved);

    let listed_threads: Vec<CollabThreadSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/collab/threads?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let found_thread = listed_threads
        .iter()
        .find(|t| t.id == thread.id)
        .ok_or("collab thread missing from GET /api/v1/collab/threads")?;
    assert_eq!(found_thread.status, CollabThreadStatus::Resolved);
    assert_eq!(found_thread.comments.len(), 2);

    // 5. core.refinery: submit Markdown text ?sync=true -> verify Ready + chunks extracted.
    let refinery_doc: RefineryDocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/refinery/documents/text?sync=true",
        Some(&tenant.token),
        Some(&SubmitRefineryTextRequest {
            space_id,
            source_uri: kb_uri.clone(),
            title: "Stage V Refinery Spec".to_string(),
            filename: Some("stage5-spec.md".to_string()),
            mime_type: Some("text/markdown".to_string()),
            content: "# Stage V Spec\nDeterministic layout-aware chunking for unified workbench.\n\n--- page 2 ---\n## Verification\nAll seven plugins collaborate cleanly over PG17."
                .to_string(),
            parser_kind: Some(RefineryParserKind::Builtin),
        }),
        StatusCode::ACCEPTED,
    )
    .await?;
    assert_eq!(refinery_doc.document.status, RefineryJobStatus::Ready);
    assert!(
        refinery_doc.document.chunk_count >= 2 && !refinery_doc.chunks.is_empty(),
        "expected extracted refinery chunks, got count={}",
        refinery_doc.document.chunk_count
    );

    // 6. core.rag: index synced document ?sync=true (bare PG17 PurePgFallback) + search -> verify top hit.
    let pgvector_installed: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')")
            .fetch_one(db.pool())
            .await?;
    let expected_rag_mode = if pgvector_installed {
        RagBackendMode::PgVector
    } else {
        RagBackendMode::PurePgFallback
    };

    let rag_status: RagStatusResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/rag/status?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(rag_status.mode, expected_rag_mode);

    let rag_marker = "STAGE5_UNIFIED_AURORA_905";
    let rag_doc: RagDocumentSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/rag/index?sync=true",
        Some(&tenant.token),
        Some(&IndexRagDocumentRequest {
            space_id,
            source_uri: kb_uri.clone(),
            title: "Stage V Unified Runbook".to_string(),
            content: Some(format!(
                "# Hybrid Semantic Retrieval\nUnique milestone marker {rag_marker} indexed on bare PG17."
            )),
            chunks: None,
            embedding_model: None,
        }),
        StatusCode::ACCEPTED,
    )
    .await?;
    assert_eq!(rag_doc.status, RagIndexStatus::Ready);
    assert!(rag_doc.chunk_count >= 1);

    let rag_search: RagSearchResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/rag/search",
        Some(&tenant.token),
        Some(&RagSearchRequest {
            space_id: Some(space_id),
            query: rag_marker.to_string(),
            query_vector: None,
            limit: Some(5),
            strategy: Some(RagSearchStrategy::Hybrid),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(rag_search.mode, expected_rag_mode);
    let top_hit = rag_search
        .hits
        .first()
        .ok_or("expected non-empty RAG search hits")?;
    assert_eq!(
        top_hit.rag_doc_id, rag_doc.id,
        "expected synced RAG document as top hit, got {:?}",
        rag_search.hits
    );

    // 7. core.gitkb: bind local HTTP bare repo, pull seed doc into KB (auto_rag_sync: true),
    //    edit KB doc, push commit back to bare repo -> verify Succeeded and remote HEAD updated.
    let gitkb_cfg: GitKbRepoConfigSummary = send_json(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&tenant.token),
        Some(&UpsertGitKbRepoRequest {
            space_id,
            remote_url: git_remote.remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some(String::new()),
            auth_kind: Some(GitKbAuthKind::None),
            credential_secret: None,
            clear_credential: None,
            allow_ssh: Some(false),
            require_push_approval: Some(false),
            auto_rag_sync: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(gitkb_cfg.auto_rag_sync);

    let pull_res: GitKbSyncResult = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/pull",
        Some(&tenant.token),
        Some(&GitKbPullRequest {
            space_id,
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pull_res.run.direction, GitKbSyncDirection::Pull);
    assert_eq!(pull_res.run.status, GitKbSyncStatus::Succeeded);
    assert_eq!(pull_res.run.files_added, 1);

    let kb_docs_after_pull: Vec<DocumentSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let pulled_doc = kb_docs_after_pull
        .iter()
        .find(|d| d.title == "Stage V Architecture")
        .ok_or("pulled gitkb seed doc 'Stage V Architecture' missing from KB")?;

    let updated_kb_doc: DocumentDetail = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/kb/documents/{}", pulled_doc.id),
        Some(&tenant.token),
        Some(&UpdateDocumentRequest {
            title: Some("Stage V Architecture".to_string()),
            folder_id: None,
            content_md: Some(
                "# Stage V Architecture\n\nUpdated from FDBase unified workbench E2E lock.\n"
                    .to_string(),
            ),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(updated_kb_doc.version >= 2);

    let push_res: GitKbSyncResult = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/push",
        Some(&tenant.token),
        Some(&GitKbPushRequest {
            space_id,
            commit_message: Some("chore: sync Stage V unified workbench edit".to_string()),
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(push_res.run.direction, GitKbSyncDirection::Push);
    assert_eq!(push_res.run.status, GitKbSyncStatus::Succeeded);
    assert!(!push_res.conflict_detected);
    let updated_remote_head = git_remote.head_commit()?;
    assert_ne!(
        updated_remote_head, initial_remote_head,
        "remote bare repo HEAD must advance after gitkb push"
    );
    assert_eq!(
        push_res.run.commit_after.as_deref(),
        Some(updated_remote_head.as_str())
    );

    // 8. Assert GET /api/v1/tools returns all 20 built-in tools and GET /api/v1/plugins returns all 12 enabled.
    let tools: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        tools.len(),
        20,
        "expected all 20 built-in tools when all 12 core plugins are enabled, got {}: {:?}",
        tools.len(),
        tools.iter().map(|t| &t.name).collect::<Vec<_>>()
    );

    let plugins: PluginListResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/plugins?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        plugins.plugins.len(),
        15,
        "expected all 15 core plugins, got {}",
        plugins.plugins.len()
    );
    for expected_plugin in ALL_CORE_PLUGINS {
        let entry = plugins
            .plugins
            .iter()
            .find(|p| p.id == expected_plugin)
            .ok_or_else(|| format!("missing core plugin '{expected_plugin}'"))?;
        assert!(
            entry.enabled,
            "expected core plugin '{expected_plugin}' to be enabled"
        );
    }

    git_remote.cleanup();
    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_5_all_seven_stage5_plugins_toggle_lossless_drill()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app_with_gitkb_loopback(true).await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t38-toggle").await?;
    let space_id = tenant.space_id;
    let git_remote = EphemeralGitRemote::start(
        "toggle",
        "toggle-seed.md",
        "# Toggle Seed\n\nPreserved across GitKB plugin switch.\n",
    )
    .await?;

    // 1. Seed 1 KB doc (`core.kb`) + 1 real record in each of the 7 Stage V modules.
    let kb_doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&tenant.token),
        Some(&CreateDocumentRequest {
            space_id,
            folder_id: None,
            title: "Core KB Anchor Doc".to_string(),
            content_md: Some(
                "# Core KB Anchor\n\nMust stay accessible when Stage V plugins are off."
                    .to_string(),
            ),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let kb_uri = format!("fdb://{space_id}/kb/doc/{}", kb_doc.id);

    let calendar: CalendarSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/calendars",
        Some(&tenant.token),
        Some(&CreateCalendarRequest {
            space_id,
            name: "Toggle Drill Calendar".to_string(),
            description: None,
            color: None,
            timezone: Some("UTC".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let cal_event: CalendarEventSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&tenant.token),
        Some(&CreateCalendarEventRequest {
            calendar_id: calendar.id,
            title: "Toggle Drill Event".to_string(),
            description: None,
            location: None,
            starts_at: parse_utc("2026-10-01T09:00:00Z")?,
            ends_at: parse_utc("2026-10-01T10:00:00Z")?,
            all_day: Some(false),
            timezone: Some("UTC".to_string()),
            rrule: None,
            status: Some(CalendarEventStatus::Confirmed),
            attendees: None,
            linked_uris: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let meeting: MeetingDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings",
        Some(&tenant.token),
        Some(&CreateMeetingRequest {
            space_id,
            title: "Toggle Drill Meeting".to_string(),
            status: Some(MeetingStatus::Completed),
            started_at: Some(parse_utc("2026-10-01T11:00:00Z")?),
            ended_at: Some(parse_utc("2026-10-01T12:00:00Z")?),
            location: None,
            participants: Some(vec!["Owner".to_string()]),
            summary_md: Some("Toggle preservation summary".to_string()),
            transcript_md: None,
            notes_md: None,
            linked_uris: Some(vec![kb_uri.clone()]),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let project: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&tenant.token),
        Some(&CreateProjectRequest {
            space_id,
            key: Some("TGL".to_string()),
            name: "Toggle Drill Project".to_string(),
            description: None,
            lead_name: None,
            color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let task: TaskSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks", project.id),
        Some(&tenant.token),
        Some(&CreateTaskRequest {
            milestone_id: None,
            title: "Toggle Drill Task".to_string(),
            description: None,
            status: Some(TaskStatus::InProgress),
            priority: Some(TaskPriority::Medium),
            assignee_name: None,
            due_at: None,
            labels: None,
            linked_uris: None,
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let thread: CollabThreadSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/threads",
        Some(&tenant.token),
        Some(&CreateCollabThreadRequest {
            space_id,
            target_uri: kb_uri.clone(),
            anchor: None,
            body: "Toggle drill collab thread".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let refinery_doc: RefineryDocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/refinery/documents/text?sync=true",
        Some(&tenant.token),
        Some(&SubmitRefineryTextRequest {
            space_id,
            source_uri: kb_uri.clone(),
            title: "Toggle Drill Refinery Doc".to_string(),
            filename: Some("toggle.md".to_string()),
            mime_type: Some("text/markdown".to_string()),
            content: "# Toggle Drill\nRefinery chunk preserved losslessly.".to_string(),
            parser_kind: Some(RefineryParserKind::Builtin),
        }),
        StatusCode::ACCEPTED,
    )
    .await?;
    assert_eq!(refinery_doc.document.status, RefineryJobStatus::Ready);

    let rag_doc: RagDocumentSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/rag/index?sync=true",
        Some(&tenant.token),
        Some(&IndexRagDocumentRequest {
            space_id,
            source_uri: kb_uri,
            title: "Toggle Drill RAG Doc".to_string(),
            content: Some("# Toggle RAG\nTOGGLE_LOSSLESS_NEEDLE_771".to_string()),
            chunks: None,
            embedding_model: None,
        }),
        StatusCode::ACCEPTED,
    )
    .await?;
    assert_eq!(rag_doc.status, RagIndexStatus::Ready);

    let gitkb_cfg: GitKbRepoConfigSummary = send_json(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&tenant.token),
        Some(&UpsertGitKbRepoRequest {
            space_id,
            remote_url: git_remote.remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some(String::new()),
            auth_kind: Some(GitKbAuthKind::None),
            credential_secret: None,
            clear_credential: None,
            allow_ssh: Some(false),
            require_push_approval: Some(false),
            auto_rag_sync: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    let pull_run: GitKbSyncResult = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/pull",
        Some(&tenant.token),
        Some(&GitKbPullRequest {
            space_id,
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pull_run.run.status, GitKbSyncStatus::Succeeded);

    // 2. Disable ALL 7 Stage V plugins via PATCH /api/v1/plugins.
    for plugin_id in STAGE5_PLUGINS {
        let disabled: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&tenant.token),
            Some(&UpdatePluginStateRequest {
                plugin_id: plugin_id.to_string(),
                space_id: Some(space_id),
                enabled: Some(false),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(!disabled.enabled);
        assert_eq!(disabled.space_override, Some(false));
    }

    // Assert each of the 7 module entry routes returns 404 containing `plugin_disabled`.
    let disabled_entry_routes = [
        (
            "core.calendar",
            format!("/api/v1/calendar/calendars?space_id={space_id}"),
        ),
        (
            "core.meetings",
            format!("/api/v1/meetings?space_id={space_id}"),
        ),
        (
            "core.projects",
            format!("/api/v1/projects?space_id={space_id}"),
        ),
        (
            "core.collab",
            format!("/api/v1/collab/threads?space_id={space_id}"),
        ),
        (
            "core.refinery",
            format!("/api/v1/refinery/documents?space_id={space_id}"),
        ),
        (
            "core.rag",
            format!("/api/v1/rag/documents?space_id={space_id}"),
        ),
        (
            "core.gitkb",
            format!("/api/v1/gitkb/config?space_id={space_id}"),
        ),
    ];
    for (plugin_name, uri) in disabled_entry_routes {
        let (st, body) =
            send_status::<()>(&app, Method::GET, &uri, Some(&tenant.token), None).await?;
        assert_plugin_disabled(
            st,
            &body,
            &format!("{plugin_name} GET {uri} while disabled"),
        );
    }

    // Assert GET /api/v1/kb/documents?space_id=... STILL returns 200 OK (kernel + KB unaffected!).
    let kb_docs_while_disabled: Vec<DocumentSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        kb_docs_while_disabled.iter().any(|d| d.id == kb_doc.id),
        "core.kb must remain 100% accessible when all 7 Stage V plugins are disabled"
    );

    // Assert GET /api/v1/tools?space_id=... hides ALL Stage V tools (leaving only the 8 non-Stage-V tools).
    let tools_disabled: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        tools_disabled.len(),
        8,
        "expected exactly 8 non-Stage-V tools when all 7 Stage V plugins are disabled, got {}: {:?}",
        tools_disabled.len(),
        tools_disabled
            .iter()
            .map(|t| (&t.module_id, &t.name))
            .collect::<Vec<_>>()
    );
    assert!(
        tools_disabled.iter().all(|t| matches!(
            t.module_id.as_str(),
            "kb" | "tables" | "workflows" | "ontology"
        )),
        "unexpected Stage V tool leaked while Stage V plugins disabled: {:?}",
        tools_disabled
    );

    // 3. Re-enable ALL 7 Stage V plugins via PATCH /api/v1/plugins.
    for plugin_id in STAGE5_PLUGINS {
        let enabled: PluginSummary = send_json(
            &app,
            Method::PATCH,
            "/api/v1/plugins",
            Some(&tenant.token),
            Some(&UpdatePluginStateRequest {
                plugin_id: plugin_id.to_string(),
                space_id: Some(space_id),
                enabled: Some(true),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(enabled.enabled);
    }

    // 4. Assert every single seeded record across all 7 modules is 100% preserved intact and all 17 tools restored.
    let restored_calendars: Vec<CalendarSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/calendar/calendars?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(restored_calendars.iter().any(|c| c.id == calendar.id));
    let restored_event: CalendarEventSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/calendar/events/{}", cal_event.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_event.title, cal_event.title);

    let restored_meeting: MeetingDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/meetings/{}", meeting.meeting.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_meeting.meeting.title, meeting.meeting.title);

    let restored_project: ProjectDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/projects/{}", project.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_project.project.id, project.id);
    assert!(
        restored_project
            .tasks
            .iter()
            .any(|t| t.id == task.id && t.status == TaskStatus::InProgress)
    );

    let restored_threads: Vec<CollabThreadSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/collab/threads?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(restored_threads.iter().any(|t| t.id == thread.id));

    let restored_refinery: Vec<RefineryDocumentSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/refinery/documents?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        restored_refinery
            .iter()
            .any(|d| d.id == refinery_doc.document.id && d.status == RefineryJobStatus::Ready)
    );

    let restored_rag: Vec<RagDocumentSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/rag/documents?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        restored_rag
            .iter()
            .any(|d| d.id == rag_doc.id && d.chunk_count == rag_doc.chunk_count)
    );

    let restored_gitkb_cfg: GitKbRepoConfigSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/config?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_gitkb_cfg.id, gitkb_cfg.id);
    let restored_gitkb_runs: Vec<GitKbSyncRunSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/runs?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(restored_gitkb_runs.iter().any(|r| r.id == pull_run.run.id));

    let tools_restored: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={space_id}"),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        tools_restored.len(),
        20,
        "expected all 20 built-in tools restored after re-enabling all 7 Stage V plugins"
    );

    git_remote.cleanup();
    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_5_space_delete_reclaims_all_stage5_tables() -> Result<(), Box<dyn std::error::Error>>
{
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app_with_gitkb_loopback(true).await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t38-cleanup").await?;
    let git_remote = EphemeralGitRemote::start(
        "cleanup",
        "reclaim.md",
        "# Reclaim Space S2\n\nGitKB row seeded for SpaceDeleteHook test.\n",
    )
    .await?;

    // 1. Create dedicated Space S2.
    let space_s2: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Stage V Space S2 Reclamation".to_string(),
            description: Some("Dedicated space for complete Stage V table reclamation".to_string()),
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let s2 = space_s2.id;
    let target_uri = format!("fdb://{s2}/kb/doc/reclaim-target");

    // 2. Seed data across all 7 Stage V plugins in Space S2.
    let cal: CalendarSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/calendars",
        Some(&tenant.token),
        Some(&CreateCalendarRequest {
            space_id: s2,
            name: "S2 Calendar".to_string(),
            description: None,
            color: None,
            timezone: Some("UTC".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _event: CalendarEventSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/calendar/events",
        Some(&tenant.token),
        Some(&CreateCalendarEventRequest {
            calendar_id: cal.id,
            title: "S2 Event".to_string(),
            description: None,
            location: None,
            starts_at: parse_utc("2026-11-01T10:00:00Z")?,
            ends_at: parse_utc("2026-11-01T11:00:00Z")?,
            all_day: Some(false),
            timezone: Some("UTC".to_string()),
            rrule: None,
            status: Some(CalendarEventStatus::Confirmed),
            attendees: None,
            linked_uris: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let meeting: MeetingDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/meetings",
        Some(&tenant.token),
        Some(&CreateMeetingRequest {
            space_id: s2,
            title: "S2 Meeting".to_string(),
            status: Some(MeetingStatus::Completed),
            started_at: Some(parse_utc("2026-11-01T12:00:00Z")?),
            ended_at: Some(parse_utc("2026-11-01T13:00:00Z")?),
            location: None,
            participants: Some(vec!["Owner".to_string()]),
            summary_md: Some("S2 summary".to_string()),
            transcript_md: None,
            notes_md: None,
            linked_uris: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _action_item: MeetingActionItemSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/meetings/{}/action-items", meeting.meeting.id),
        Some(&tenant.token),
        Some(&CreateMeetingActionItemRequest {
            title: "S2 Action Item".to_string(),
            assignee_name: Some("Owner".to_string()),
            due_at: None,
            priority: Some(MeetingActionPriority::Medium),
            linked_uri: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let project: ProjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/projects",
        Some(&tenant.token),
        Some(&CreateProjectRequest {
            space_id: s2,
            key: Some("S2P".to_string()),
            name: "S2 Project".to_string(),
            description: None,
            lead_name: None,
            color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let milestone: MilestoneSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/milestones", project.id),
        Some(&tenant.token),
        Some(&CreateMilestoneRequest {
            title: "S2 Milestone".to_string(),
            description: None,
            due_at: None,
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _task: TaskSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/projects/{}/tasks", project.id),
        Some(&tenant.token),
        Some(&CreateTaskRequest {
            milestone_id: Some(milestone.id),
            title: "S2 Task".to_string(),
            description: None,
            status: Some(TaskStatus::Todo),
            priority: Some(TaskPriority::Low),
            assignee_name: None,
            due_at: None,
            labels: None,
            linked_uris: None,
            position: Some(1),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let thread: CollabThreadSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/collab/threads",
        Some(&tenant.token),
        Some(&CreateCollabThreadRequest {
            space_id: s2,
            target_uri: target_uri.clone(),
            anchor: None,
            body: "S2 Collab Thread".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;
    let _reply: CollabCommentView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/collab/threads/{}/comments", thread.id),
        Some(&tenant.token),
        Some(&CreateCollabCommentRequest {
            body: "S2 Collab Reply".to_string(),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let refinery_doc: RefineryDocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/refinery/documents/text?sync=true",
        Some(&tenant.token),
        Some(&SubmitRefineryTextRequest {
            space_id: s2,
            source_uri: target_uri.clone(),
            title: "S2 Refinery Doc".to_string(),
            filename: Some("s2.md".to_string()),
            mime_type: Some("text/markdown".to_string()),
            content: "# S2 Section\nChunk content for space delete hook reclamation.".to_string(),
            parser_kind: Some(RefineryParserKind::Builtin),
        }),
        StatusCode::ACCEPTED,
    )
    .await?;
    assert_eq!(refinery_doc.document.status, RefineryJobStatus::Ready);

    let rag_doc: RagDocumentSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/rag/index?sync=true",
        Some(&tenant.token),
        Some(&IndexRagDocumentRequest {
            space_id: s2,
            source_uri: target_uri,
            title: "S2 RAG Doc".to_string(),
            content: Some("# S2 RAG\nVector chunk for space delete hook reclamation.".to_string()),
            chunks: None,
            embedding_model: None,
        }),
        StatusCode::ACCEPTED,
    )
    .await?;
    assert_eq!(rag_doc.status, RagIndexStatus::Ready);

    let _gitkb_cfg: GitKbRepoConfigSummary = send_json(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&tenant.token),
        Some(&UpsertGitKbRepoRequest {
            space_id: s2,
            remote_url: git_remote.remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some(String::new()),
            auth_kind: Some(GitKbAuthKind::None),
            credential_secret: None,
            clear_credential: None,
            allow_ssh: Some(false),
            require_push_approval: Some(false),
            auto_rag_sync: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    let pull_res: GitKbSyncResult = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/pull",
        Some(&tenant.token),
        Some(&GitKbPullRequest {
            space_id: s2,
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pull_res.run.status, GitKbSyncStatus::Succeeded);

    const STAGE5_TABLES: [&str; 15] = [
        "calendar_calendars",
        "calendar_events",
        "meeting_records",
        "meeting_action_items",
        "project_projects",
        "project_milestones",
        "project_tasks",
        "collab_threads",
        "collab_comments",
        "refinery_documents",
        "refinery_chunks",
        "rag_documents",
        "rag_chunks",
        "gitkb_repos",
        "gitkb_sync_runs",
    ];

    // Confirm all 15 Stage V tables actually hold seeded rows for Space S2 before deletion.
    for table in STAGE5_TABLES {
        let before = count_space_rows(&db, table, s2).await?;
        assert!(
            before >= 1,
            "expected >= 1 seeded row in {table} for Space S2 before deletion, got {before}"
        );
    }

    // 3. Delete Space S2 via DELETE /api/v1/spaces/{s2}.
    let (del_st, del_body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{s2}"),
        Some(&tenant.token),
        None,
    )
    .await?;
    assert!(
        del_st == StatusCode::NO_CONTENT || del_st == StatusCode::OK,
        "DELETE /api/v1/spaces/{{s2}} failed: {del_st} body={}",
        String::from_utf8_lossy(&del_body)
    );

    // 4. Query PG17 directly across all 15 Stage V tables and assert 0 remaining rows.
    for table in STAGE5_TABLES {
        let after = count_space_rows(&db, table, s2).await?;
        assert_eq!(
            after, 0,
            "SpaceDeleteHook must leave 0 rows in {table} for deleted Space S2, found {after}"
        );
    }

    git_remote.cleanup();
    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
