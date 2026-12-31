//! T38 permanent PostgreSQL 17 integration and red-team security lock for `core.gitkb`
//! (`e2e_v0_5_gitkb`).
//!
//! Verifies:
//! 1. Full pull -> KB edit/create -> fast-forward push roundtrip against a real local
//!    `git-http-backend` server, plus remote divergence conflict protection (zero force-push).
//! 2. Dangerous protocol and SSRF red-team rejection under both production
//!    (`allow_loopback_http = false`) and local-harness (`allow_loopback_http = true`) modes.
//! 3. HITL push approval gating (`POST /api/v1/approvals/{id}/decide`), Vault secret hygiene
//!    across HTTP responses, `gitkb_repos`, and `audit_logs`, and `clear_credential`.
//! 4. Viewer read-only RBAC, cross-space non-member denial, `core.gitkb` plugin toggle fail-closed
//!    suppression & lossless restore, and `DELETE /api/v1/spaces/{id}` PG17 cascade cleanup.
//!
//! Run with:
//! `REQUIRE_PG_TESTS=1 DATABASE_URL=postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase cargo test -p fdbase-server --test e2e_v0_5_gitkb -- --test-threads=1 --nocapture`

mod common;

use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};

use axum::Router;
use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, build_pg_app, build_pg_app_with_gitkb_loopback, cleanup_tenant,
    seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_core::auth::AuthService;
use fdbase_proto::dto::approvals::{ApprovalSummary, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::gitkb::{
    GitKbPullRequest, GitKbPushRequest, GitKbRemoteCheckRequest, GitKbRemoteCheckResponse,
    GitKbRepoConfigSummary, GitKbSyncResult, GitKbSyncRunSummary, UpsertGitKbRepoRequest,
};
use fdbase_proto::dto::kb::{
    CreateDocumentRequest, DocumentDetail, DocumentSummary, UpdateDocumentRequest,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_GITKB, PluginSummary, UpdatePluginStateRequest};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary, UpsertSpaceMemberRequest};
use fdbase_proto::{
    ApprovalDecision, ApprovalStatus, GitKbAuthKind, GitKbSyncDirection, GitKbSyncStatus, OrgId,
    SpaceId, SpaceRole, ToolDescriptor, UserId,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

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
        if chunk_len == 0 {
            break;
        }
        if pos + chunk_len > input.len() {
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
                    .env("REMOTE_USER", "fdbase-test")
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

/// RAII harness managing a temporary bare Git repo, seed clone, and ephemeral local HTTP server.
struct LocalGitHttpHarness {
    tmp_root: PathBuf,
    bare_repo: PathBuf,
    seed_clone: PathBuf,
    remote_url: String,
    server_handle: tokio::task::JoinHandle<()>,
}

impl LocalGitHttpHarness {
    async fn start(
        prefix: &str,
        initial_files: &[(&str, &str)],
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let suffix = Uuid::new_v4().simple().to_string();
        let tmp_root = std::env::temp_dir().join(format!("fdbase-e2e-gitkb-{prefix}-{suffix}"));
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
        for (rel_path, content) in initial_files {
            let full_path = seed_clone.join(rel_path);
            if let Some(parent) = full_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(full_path, content)?;
        }
        run_git_sync(&seed_clone, &["add", "."])?;
        run_git_sync(
            &seed_clone,
            &[
                "-c",
                "user.name=Seeder",
                "-c",
                "user.email=seeder@fdbase.local",
                "commit",
                "-m",
                "initial seed commit",
            ],
        )?;
        run_git_sync(
            &seed_clone,
            &["remote", "add", "origin", &bare_repo.to_string_lossy()],
        )?;
        run_git_sync(&seed_clone, &["push", "origin", "main"])?;

        let (base_url, server_handle) = spawn_git_http_server(srv_root).await?;
        Ok(Self {
            tmp_root,
            bare_repo,
            seed_clone,
            remote_url: format!("{base_url}/kb.git"),
            server_handle,
        })
    }

    fn bare_head(&self) -> Result<String, Box<dyn std::error::Error>> {
        Ok(run_git_sync(
            &self.bare_repo,
            &["--git-dir=.", "rev-parse", "refs/heads/main"],
        )?
        .trim()
        .to_string())
    }

    fn bare_show(&self, rev_path: &str) -> Result<String, Box<dyn std::error::Error>> {
        run_git_sync(&self.bare_repo, &["--git-dir=.", "show", rev_path])
    }

    fn bare_list_files(&self) -> Result<Vec<String>, Box<dyn std::error::Error>> {
        let out = run_git_sync(
            &self.bare_repo,
            &["--git-dir=.", "ls-tree", "-r", "--name-only", "main"],
        )?;
        Ok(out
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(ToString::to_string)
            .collect())
    }

    fn push_external_commit(
        &self,
        rel_path: &str,
        content: &str,
        message: &str,
    ) -> Result<String, Box<dyn std::error::Error>> {
        run_git_sync(&self.seed_clone, &["pull", "origin", "main"])?;
        let full_path = self.seed_clone.join(rel_path);
        if let Some(parent) = full_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(full_path, content)?;
        run_git_sync(&self.seed_clone, &["add", rel_path])?;
        run_git_sync(
            &self.seed_clone,
            &[
                "-c",
                "user.name=External Collaborator",
                "-c",
                "user.email=external@fdbase.local",
                "commit",
                "-m",
                message,
            ],
        )?;
        run_git_sync(&self.seed_clone, &["push", "origin", "main"])?;
        Ok(run_git_sync(&self.seed_clone, &["rev-parse", "HEAD"])?
            .trim()
            .to_string())
    }

    fn shutdown(self) {
        self.server_handle.abort();
        let _ = std::fs::remove_dir_all(&self.tmp_root);
    }
}

impl Drop for LocalGitHttpHarness {
    fn drop(&mut self) {
        self.server_handle.abort();
        let _ = std::fs::remove_dir_all(&self.tmp_root);
    }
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

async fn seed_user_and_login(
    app: &Router,
    db: &fdbase_platform::db::DbPool,
    org_id: OrgId,
    org_role: &str,
    prefix: &str,
    display_name: &str,
) -> Result<(UserId, String), Box<dyn std::error::Error>> {
    let unique = Uuid::new_v4().simple().to_string();
    let user_id = UserId::new();
    let email = format!("{prefix}-{unique}@fdbase.local");
    let password = "SuperSecureTestPass123!".to_string();
    let pw_hash = AuthService::hash_password(&password)?;

    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, $6, 'active')",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(&email)
    .bind(display_name)
    .bind(&pw_hash)
    .bind(org_role)
    .execute(db.pool())
    .await?;

    let login: AuthResponse = send_json(
        app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest { email, password }),
        StatusCode::OK,
    )
    .await?;

    Ok((user_id, login.token))
}

async fn add_space_member(
    app: &Router,
    owner_token: &str,
    space_id: SpaceId,
    user_id: UserId,
    role: SpaceRole,
) -> Result<(), Box<dyn std::error::Error>> {
    let (status, body) = send_status(
        app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_id}/members"),
        Some(owner_token),
        Some(&UpsertSpaceMemberRequest { user_id, role }),
    )
    .await?;
    assert!(
        status.is_success(),
        "failed adding user {user_id} to space {space_id}: {status} {}",
        String::from_utf8_lossy(&body)
    );
    Ok(())
}

#[tokio::test]
async fn e2e_v0_5_gitkb_pull_edit_push_roundtrip_and_conflict_protection()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app_with_gitkb_loopback(true).await? else {
        return Ok(());
    };
    let org = seed_isolated_org_and_login(&app, &db, "t38-gitkb-roundtrip").await?;
    let space_id = org.space_id;

    let harness = LocalGitHttpHarness::start(
        "roundtrip",
        &[
            (
                "guide.md",
                "# Operator Guide\n\nInitial operator handbook from Git.\n",
            ),
            (
                "notes/roadmap.md",
                "# Q4 Roadmap\n\nPlanned milestones for v0.5.\n",
            ),
        ],
    )
    .await?;

    // 1. Configure space with PAT secret and verify secret never leaks in response JSON.
    let pat_secret = "ghp_roundtrip_secret_token_424242";
    let (cfg_status, cfg_bytes) = send_status(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&org.token),
        Some(&UpsertGitKbRepoRequest {
            space_id,
            remote_url: harness.remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some(String::new()),
            auth_kind: Some(GitKbAuthKind::Pat),
            credential_secret: Some(pat_secret.to_string()),
            clear_credential: None,
            allow_ssh: Some(false),
            require_push_approval: Some(false),
            auto_rag_sync: Some(true),
        }),
    )
    .await?;
    assert_eq!(
        cfg_status,
        StatusCode::OK,
        "PUT /api/v1/gitkb/config failed: {}",
        String::from_utf8_lossy(&cfg_bytes)
    );
    let cfg_raw = String::from_utf8_lossy(&cfg_bytes);
    assert!(
        !cfg_raw.contains(pat_secret),
        "config response JSON leaked plaintext PAT secret"
    );
    let cfg: GitKbRepoConfigSummary = serde_json::from_slice(&cfg_bytes)?;
    assert!(cfg.has_credential);
    assert!(
        cfg.credential_fingerprint
            .as_deref()
            .is_some_and(|fp| fp.starts_with("sha256:") && !fp.contains(pat_secret)),
        "expected sha256: credential fingerprint, got {:?}",
        cfg.credential_fingerprint
    );

    // 2. Check remote connectivity.
    let check: GitKbRemoteCheckResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/check",
        Some(&org.token),
        Some(&GitKbRemoteCheckRequest { space_id }),
        StatusCode::OK,
    )
    .await?;
    assert!(check.ok, "check_remote failed: {}", check.message);
    assert!(check.remote_head.is_some());
    assert!(!check.diverged);

    // 3. Pull both Markdown files into KB and verify documents + runs history.
    let pull_res: GitKbSyncResult = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/pull",
        Some(&org.token),
        Some(&GitKbPullRequest {
            space_id,
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pull_res.run.direction, GitKbSyncDirection::Pull);
    assert_eq!(pull_res.run.status, GitKbSyncStatus::Succeeded);
    assert_eq!(pull_res.run.files_added, 2);
    assert_eq!(pull_res.run.files_updated, 0);
    assert_eq!(pull_res.run.files_deleted, 0);

    let kb_docs: Vec<DocumentSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents?space_id={space_id}"),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        kb_docs.len(),
        2,
        "expected 2 pulled KB documents, got {kb_docs:?}"
    );

    let guide_summary = kb_docs
        .iter()
        .find(|d| d.title == "Operator Guide")
        .ok_or("missing pulled 'Operator Guide' document")?;
    let roadmap_summary = kb_docs
        .iter()
        .find(|d| d.title == "Q4 Roadmap")
        .ok_or("missing pulled 'Q4 Roadmap' document")?;

    let guide_detail: DocumentDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", guide_summary.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        guide_detail
            .content_md
            .contains("Initial operator handbook from Git.")
    );

    let roadmap_detail: DocumentDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", roadmap_summary.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        roadmap_detail
            .content_md
            .contains("Planned milestones for v0.5.")
    );

    let runs_after_pull: Vec<GitKbSyncRunSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/runs?space_id={space_id}&limit=10"),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(runs_after_pull.len(), 1);
    assert_eq!(runs_after_pull[0].id, pull_res.run.id);
    assert_eq!(runs_after_pull[0].direction, GitKbSyncDirection::Pull);
    assert_eq!(runs_after_pull[0].status, GitKbSyncStatus::Succeeded);

    // 4. Edit pulled KB doc via PATCH and create a brand-new KB Markdown doc via POST.
    let updated_paragraph = "Appended paragraph from FDBase KB edit ROUNDTRIP_ALPHA_771.";
    let _edited_guide: DocumentDetail = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/kb/documents/{}", guide_summary.id),
        Some(&org.token),
        Some(&UpdateDocumentRequest {
            title: None,
            folder_id: None,
            content_md: Some(format!(
                "{}\n{updated_paragraph}\n",
                guide_detail.content_md
            )),
        }),
        StatusCode::OK,
    )
    .await?;

    let new_doc_marker = "BRAND_NEW_RUNBOOK_BETA_882";
    let _created_doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&org.token),
        Some(&CreateDocumentRequest {
            space_id,
            folder_id: None,
            title: "Incident Runbook".to_string(),
            content_md: Some(format!(
                "# Incident Runbook\n\nEscalation flow {new_doc_marker}.\n"
            )),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 5. Push to remote bare repo with custom commit message and verify both files landed.
    let push_res: GitKbSyncResult = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/push",
        Some(&org.token),
        Some(&GitKbPushRequest {
            space_id,
            commit_message: Some("docs: sync edited guide and new runbook".to_string()),
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(push_res.run.direction, GitKbSyncDirection::Push);
    assert_eq!(push_res.run.status, GitKbSyncStatus::Succeeded);
    assert!(!push_res.conflict_detected);
    assert!(!push_res.requires_approval);
    assert!(push_res.run.commit_after.is_some());
    assert_ne!(push_res.run.commit_after, push_res.run.commit_before);

    let remote_guide = harness.bare_show("main:guide.md")?;
    assert!(
        remote_guide.contains(updated_paragraph),
        "remote guide.md missing edited paragraph: {remote_guide}"
    );
    let remote_files = harness.bare_list_files()?;
    let new_file_path = remote_files
        .iter()
        .find(|p| p.contains("incident-runbook") && p.ends_with(".md"))
        .ok_or_else(|| {
            format!("new Markdown file not found in bare repo tree: {remote_files:?}")
        })?;
    let remote_new_doc = harness.bare_show(&format!("main:{new_file_path}"))?;
    assert!(
        remote_new_doc.contains(new_doc_marker),
        "remote {new_file_path} missing expected content: {remote_new_doc}"
    );

    // 6. Remote divergence conflict protection: external commit advances remote HEAD behind FDBase.
    let external_head = harness.push_external_commit(
        "guide.md",
        "# Operator Guide\n\nCompeting remote commit from external collaborator.\n",
        "external: competing edit on main",
    )?;

    let _conflicting_edit: DocumentDetail = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/kb/documents/{}", guide_summary.id),
        Some(&org.token),
        Some(&UpdateDocumentRequest {
            title: None,
            folder_id: None,
            content_md: Some(
                "# Operator Guide\n\nLocal edit after remote diverged (must not force-push).\n"
                    .to_string(),
            ),
        }),
        StatusCode::OK,
    )
    .await?;

    let conflict_res: GitKbSyncResult = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/push",
        Some(&org.token),
        Some(&GitKbPushRequest {
            space_id,
            commit_message: Some("docs: conflicting push".to_string()),
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(conflict_res.conflict_detected);
    assert_eq!(conflict_res.run.status, GitKbSyncStatus::Conflict);
    assert_eq!(
        conflict_res.config.last_sync_status,
        GitKbSyncStatus::Conflict
    );

    // Prove bare repo HEAD was NOT overwritten (zero force-push).
    let bare_head_after = harness.bare_head()?;
    assert_eq!(
        bare_head_after, external_head,
        "remote main HEAD must not be overwritten on divergence conflict"
    );

    harness.shutdown();
    cleanup_tenant(&db, &org, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_5_gitkb_dangerous_protocols_and_ssrf_redteam()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;

    // Part A: Production default app (allow_loopback_http = false).
    {
        let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
            return Ok(());
        };
        let org = seed_isolated_org_and_login(&app, &db, "t38-gitkb-ssrf-prod").await?;
        let space_id = org.space_id;

        let prod_cases: [(&str, &str, bool); 12] = [
            ("file protocol", "file:///etc/passwd", false),
            ("ext protocol", "ext::sh -c touch /tmp/gitkb_pwned", false),
            ("fd protocol", "fd::3", false),
            ("git protocol", "git://github.com/org/repo.git", false),
            (
                "aws metadata http",
                "http://169.254.169.254/repo.git",
                false,
            ),
            (
                "aws metadata https",
                "https://169.254.169.254/repo.git",
                false,
            ),
            (
                "gcp metadata",
                "https://metadata.google.internal/repo.git",
                false,
            ),
            ("rfc1918 private ip", "https://10.0.0.1/repo.git", false),
            (
                "loopback http blocked in prod",
                "http://127.0.0.1:9999/repo.git",
                false,
            ),
            ("dash argument injection", "-oProxyCommand=id", false),
            (
                "embedded credential in url",
                "https://user:leaked_pat@github.com/org/repo.git",
                false,
            ),
            (
                "ssh disabled by allow_ssh=false",
                "ssh://git@github.com/org/repo.git",
                false,
            ),
        ];

        for (label, url, allow_ssh) in prod_cases {
            let (status, body) = send_status(
                &app,
                Method::PUT,
                "/api/v1/gitkb/config",
                Some(&org.token),
                Some(&UpsertGitKbRepoRequest {
                    space_id,
                    remote_url: url.to_string(),
                    branch: Some("main".to_string()),
                    path_prefix: Some(String::new()),
                    auth_kind: Some(GitKbAuthKind::None),
                    credential_secret: None,
                    clear_credential: None,
                    allow_ssh: Some(allow_ssh),
                    require_push_approval: Some(false),
                    auto_rag_sync: Some(false),
                }),
            )
            .await?;
            assert!(
                status == StatusCode::BAD_REQUEST || status == StatusCode::FORBIDDEN,
                "[prod:{label}] expected 400 or 403 for '{url}', got {status} body={}",
                String::from_utf8_lossy(&body)
            );
        }

        let repo_rows: i64 =
            sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM gitkb_repos WHERE space_id = $1")
                .bind(space_id.as_uuid())
                .fetch_one(db.pool())
                .await?;
        assert_eq!(
            repo_rows, 0,
            "rejected URLs must leave zero rows in gitkb_repos (prod)"
        );

        cleanup_tenant(&db, &org, &tmp_dir).await;
    }

    // Part B: Loopback-enabled test app (allow_loopback_http = true) MUST still block non-loopback SSRF & dangerous protocols.
    {
        let Some((_state, app, db, tmp_dir)) = build_pg_app_with_gitkb_loopback(true).await? else {
            return Ok(());
        };
        let org = seed_isolated_org_and_login(&app, &db, "t38-gitkb-ssrf-loopback").await?;
        let space_id = org.space_id;

        let loopback_still_blocked: [(&str, &str); 6] = [
            ("file protocol", "file:///etc/passwd"),
            ("ext protocol", "ext::sh -c id"),
            ("aws metadata http", "http://169.254.169.254/repo.git"),
            ("aws metadata https", "https://169.254.169.254/repo.git"),
            ("gcp metadata", "https://metadata.google.internal/repo.git"),
            ("rfc1918 private ip", "http://10.0.0.1/repo.git"),
        ];

        for (label, url) in loopback_still_blocked {
            let (status, body) = send_status(
                &app,
                Method::PUT,
                "/api/v1/gitkb/config",
                Some(&org.token),
                Some(&UpsertGitKbRepoRequest {
                    space_id,
                    remote_url: url.to_string(),
                    branch: Some("main".to_string()),
                    path_prefix: Some(String::new()),
                    auth_kind: Some(GitKbAuthKind::None),
                    credential_secret: None,
                    clear_credential: None,
                    allow_ssh: Some(false),
                    require_push_approval: Some(false),
                    auto_rag_sync: Some(false),
                }),
            )
            .await?;
            assert!(
                status == StatusCode::BAD_REQUEST || status == StatusCode::FORBIDDEN,
                "[loopback:{label}] expected 400 or 403 for '{url}', got {status} body={}",
                String::from_utf8_lossy(&body)
            );
        }

        let repo_rows: i64 =
            sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM gitkb_repos WHERE space_id = $1")
                .bind(space_id.as_uuid())
                .fetch_one(db.pool())
                .await?;
        assert_eq!(
            repo_rows, 0,
            "rejected URLs must leave zero rows in gitkb_repos (loopback)"
        );

        cleanup_tenant(&db, &org, &tmp_dir).await;
    }

    Ok(())
}

#[tokio::test]
async fn e2e_v0_5_gitkb_hitl_push_approval_and_vault_secret_hygiene()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app_with_gitkb_loopback(true).await? else {
        return Ok(());
    };
    let org = seed_isolated_org_and_login(&app, &db, "t38-gitkb-hitl").await?;
    let space_id = org.space_id;

    let harness = LocalGitHttpHarness::start(
        "hitl",
        &[(
            "guide.md",
            "# HITL Guide\n\nInitial content before approval.\n",
        )],
    )
    .await?;

    let pat_secret = "ghp_super_secret_token_987654";

    // 1. Configure space with require_push_approval=true and PAT secret.
    let (cfg_st, cfg_bytes) = send_status(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&org.token),
        Some(&UpsertGitKbRepoRequest {
            space_id,
            remote_url: harness.remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some(String::new()),
            auth_kind: Some(GitKbAuthKind::Pat),
            credential_secret: Some(pat_secret.to_string()),
            clear_credential: None,
            allow_ssh: Some(false),
            require_push_approval: Some(true),
            auto_rag_sync: Some(false),
        }),
    )
    .await?;
    assert_eq!(
        cfg_st,
        StatusCode::OK,
        "PUT /api/v1/gitkb/config failed: {}",
        String::from_utf8_lossy(&cfg_bytes)
    );
    let cfg_body_text = String::from_utf8_lossy(&cfg_bytes);
    assert!(
        !cfg_body_text.contains(pat_secret),
        "PUT /api/v1/gitkb/config response leaked plaintext PAT"
    );
    let cfg: GitKbRepoConfigSummary = serde_json::from_slice(&cfg_bytes)?;
    assert!(cfg.has_credential);
    assert!(cfg.require_push_approval);
    assert!(
        cfg.credential_fingerprint
            .as_deref()
            .is_some_and(|fp| fp.starts_with("sha256:") && !fp.contains(pat_secret))
    );

    // Verify PG17 gitkb_repos and audit_logs contain zero occurrences of plaintext secret.
    let repo_dump: String = sqlx::query_scalar(
        "SELECT COALESCE(string_agg(row_to_json(gitkb_repos)::TEXT, ''), '') FROM gitkb_repos WHERE space_id = $1",
    )
    .bind(space_id.as_uuid())
    .fetch_one(db.pool())
    .await?;
    assert!(
        !repo_dump.contains(pat_secret),
        "gitkb_repos table leaked plaintext PAT"
    );

    let audit_dump: String = sqlx::query_scalar(
        "SELECT COALESCE(string_agg(row_to_json(audit_logs)::TEXT, ''), '') FROM audit_logs WHERE org_id = $1",
    )
    .bind(org.org_id.as_uuid())
    .fetch_one(db.pool())
    .await?;
    assert!(
        !audit_dump.contains(pat_secret),
        "audit_logs table leaked plaintext PAT"
    );

    // 2. Pull initial doc, edit KB doc, and request push -> must pause for HITL approval.
    let pull_res: GitKbSyncResult = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/pull",
        Some(&org.token),
        Some(&GitKbPullRequest {
            space_id,
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pull_res.run.status, GitKbSyncStatus::Succeeded);
    assert_eq!(pull_res.run.files_added, 1);

    let head_before_push = harness.bare_head()?;

    let docs: Vec<DocumentSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents?space_id={space_id}"),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let guide_doc = docs
        .iter()
        .find(|d| d.title == "HITL Guide")
        .ok_or("pulled 'HITL Guide' missing")?;

    let approved_edit_marker = "HITL_APPROVED_DELTA_5591";
    let _updated: DocumentDetail = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/kb/documents/{}", guide_doc.id),
        Some(&org.token),
        Some(&UpdateDocumentRequest {
            title: None,
            folder_id: None,
            content_md: Some(format!(
                "# HITL Guide\n\nUpdated body awaiting approval {approved_edit_marker}.\n"
            )),
        }),
        StatusCode::OK,
    )
    .await?;

    let pending_push: GitKbSyncResult = send_json(
        &app,
        Method::POST,
        "/api/v1/gitkb/push",
        Some(&org.token),
        Some(&GitKbPushRequest {
            space_id,
            commit_message: Some("docs: hitl gated push".to_string()),
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(pending_push.requires_approval);
    let approval_id = pending_push
        .approval_id
        .ok_or("pending push missing approval_id")?;
    assert_eq!(pending_push.run.status, GitKbSyncStatus::PendingApproval);

    // Remote bare repo HEAD must remain unchanged while pending approval.
    assert_eq!(
        harness.bare_head()?,
        head_before_push,
        "remote HEAD must not advance before HITL approval"
    );

    // 3. Approve via POST /api/v1/approvals/{approval_id}/decide -> push executes automatically.
    let decided: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{approval_id}/decide"),
        Some(&org.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("ok".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(decided.status, ApprovalStatus::Approved);

    let head_after_approval = harness.bare_head()?;
    assert_ne!(
        head_after_approval, head_before_push,
        "remote HEAD must advance after HITL approval"
    );
    let remote_guide = harness.bare_show("main:guide.md")?;
    assert!(
        remote_guide.contains(approved_edit_marker),
        "remote guide.md missing approved edit content: {remote_guide}"
    );

    // 4. Clear stored credential and verify has_credential == false, credential_fingerprint == None.
    let cleared: GitKbRepoConfigSummary = send_json(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&org.token),
        Some(&UpsertGitKbRepoRequest {
            space_id,
            remote_url: harness.remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some(String::new()),
            auth_kind: Some(GitKbAuthKind::None),
            credential_secret: None,
            clear_credential: Some(true),
            allow_ssh: Some(false),
            require_push_approval: Some(true),
            auto_rag_sync: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!cleared.has_credential);
    assert!(cleared.credential_fingerprint.is_none());

    harness.shutdown();
    cleanup_tenant(&db, &org, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_5_gitkb_rbac_cross_space_plugin_toggle_and_space_delete()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app_with_gitkb_loopback(true).await? else {
        return Ok(());
    };
    let org = seed_isolated_org_and_login(&app, &db, "t38-gitkb-rbac").await?;

    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "GitKB RBAC Space A".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "GitKB Isolated Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let (viewer_id, viewer_token) = seed_user_and_login(
        &app,
        &db,
        org.org_id,
        "member",
        "t38-viewer",
        "GitKB Viewer",
    )
    .await?;
    let (outsider_id, outsider_token) = seed_user_and_login(
        &app,
        &db,
        org.org_id,
        "member",
        "t38-outsider",
        "Space B Admin",
    )
    .await?;
    add_space_member(&app, &org.token, space_a.id, viewer_id, SpaceRole::Viewer).await?;
    add_space_member(&app, &org.token, space_b.id, outsider_id, SpaceRole::Admin).await?;

    let harness = LocalGitHttpHarness::start(
        "rbac",
        &[("handbook.md", "# RBAC Handbook\n\nBaseline content.\n")],
    )
    .await?;

    // Owner configures GitKB on Space A and runs an initial pull to populate repos, runs, and file_mappings.
    let cfg: GitKbRepoConfigSummary = send_json(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&org.token),
        Some(&UpsertGitKbRepoRequest {
            space_id: space_a.id,
            remote_url: harness.remote_url.clone(),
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
        Some(&org.token),
        Some(&GitKbPullRequest {
            space_id: space_a.id,
            dry_run: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pull_res.run.status, GitKbSyncStatus::Succeeded);
    assert_eq!(pull_res.run.files_added, 1);

    // 1. Viewer RBAC: 200 on read/check routes, 403 on write/delete/pull/push routes.
    let (st, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/config?space_id={}", space_a.id),
        Some(&viewer_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::OK, "Viewer GET /api/v1/gitkb/config");

    let (st, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/runs?space_id={}", space_a.id),
        Some(&viewer_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::OK, "Viewer GET /api/v1/gitkb/runs");

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/gitkb/check",
        Some(&viewer_token),
        Some(&GitKbRemoteCheckRequest {
            space_id: space_a.id,
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::OK, "Viewer POST /api/v1/gitkb/check");

    let (st, _) = send_status(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&viewer_token),
        Some(&UpsertGitKbRepoRequest {
            space_id: space_a.id,
            remote_url: harness.remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some(String::new()),
            auth_kind: Some(GitKbAuthKind::None),
            credential_secret: None,
            clear_credential: None,
            allow_ssh: Some(false),
            require_push_approval: Some(false),
            auto_rag_sync: Some(false),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer PUT /api/v1/gitkb/config");

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/gitkb/config?space_id={}", space_a.id),
        Some(&viewer_token),
        None,
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "Viewer DELETE /api/v1/gitkb/config"
    );

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/gitkb/pull",
        Some(&viewer_token),
        Some(&GitKbPullRequest {
            space_id: space_a.id,
            dry_run: Some(false),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST /api/v1/gitkb/pull");

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/gitkb/push",
        Some(&viewer_token),
        Some(&GitKbPushRequest {
            space_id: space_a.id,
            commit_message: Some("viewer blocked".to_string()),
            dry_run: Some(false),
        }),
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Viewer POST /api/v1/gitkb/push");

    // 2. Non-member from Space B gets 403 Forbidden on ALL Space A GitKB endpoints.
    let (st, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/config?space_id={}", space_a.id),
        Some(&outsider_token),
        None,
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "Outsider GET /api/v1/gitkb/config"
    );

    let (st, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/runs?space_id={}", space_a.id),
        Some(&outsider_token),
        None,
    )
    .await?;
    assert_eq!(st, StatusCode::FORBIDDEN, "Outsider GET /api/v1/gitkb/runs");

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/gitkb/check",
        Some(&outsider_token),
        Some(&GitKbRemoteCheckRequest {
            space_id: space_a.id,
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "Outsider POST /api/v1/gitkb/check"
    );

    let (st, _) = send_status(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&outsider_token),
        Some(&UpsertGitKbRepoRequest {
            space_id: space_a.id,
            remote_url: harness.remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some(String::new()),
            auth_kind: Some(GitKbAuthKind::None),
            credential_secret: None,
            clear_credential: None,
            allow_ssh: Some(false),
            require_push_approval: Some(false),
            auto_rag_sync: Some(false),
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "Outsider PUT /api/v1/gitkb/config"
    );

    let (st, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/gitkb/config?space_id={}", space_a.id),
        Some(&outsider_token),
        None,
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "Outsider DELETE /api/v1/gitkb/config"
    );

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/gitkb/pull",
        Some(&outsider_token),
        Some(&GitKbPullRequest {
            space_id: space_a.id,
            dry_run: Some(false),
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "Outsider POST /api/v1/gitkb/pull"
    );

    let (st, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/gitkb/push",
        Some(&outsider_token),
        Some(&GitKbPushRequest {
            space_id: space_a.id,
            commit_message: Some("outsider blocked".to_string()),
            dry_run: Some(false),
        }),
    )
    .await?;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "Outsider POST /api/v1/gitkb/push"
    );

    // 3. Toggle core.gitkb OFF -> all endpoints 404 plugin_disabled & tools hidden.
    let disabled: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&org.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_GITKB.to_string(),
            space_id: Some(space_a.id),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!disabled.enabled);

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/config?space_id={}", space_a.id),
        Some(&org.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/gitkb/config while disabled");

    let (st, body) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/runs?space_id={}", space_a.id),
        Some(&org.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "GET /api/v1/gitkb/runs while disabled");

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/gitkb/check",
        Some(&org.token),
        Some(&GitKbRemoteCheckRequest {
            space_id: space_a.id,
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/gitkb/check while disabled");

    let (st, body) = send_status(
        &app,
        Method::PUT,
        "/api/v1/gitkb/config",
        Some(&org.token),
        Some(&UpsertGitKbRepoRequest {
            space_id: space_a.id,
            remote_url: harness.remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some(String::new()),
            auth_kind: Some(GitKbAuthKind::None),
            credential_secret: None,
            clear_credential: None,
            allow_ssh: Some(false),
            require_push_approval: Some(false),
            auto_rag_sync: Some(false),
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "PUT /api/v1/gitkb/config while disabled");

    let (st, body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/gitkb/config?space_id={}", space_a.id),
        Some(&org.token),
        None,
    )
    .await?;
    assert_plugin_disabled(st, &body, "DELETE /api/v1/gitkb/config while disabled");

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/gitkb/pull",
        Some(&org.token),
        Some(&GitKbPullRequest {
            space_id: space_a.id,
            dry_run: Some(false),
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/gitkb/pull while disabled");

    let (st, body) = send_status(
        &app,
        Method::POST,
        "/api/v1/gitkb/push",
        Some(&org.token),
        Some(&GitKbPushRequest {
            space_id: space_a.id,
            commit_message: Some("blocked".to_string()),
            dry_run: Some(false),
        }),
    )
    .await?;
    assert_plugin_disabled(st, &body, "POST /api/v1/gitkb/push while disabled");

    let tools_disabled: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={}", space_a.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !tools_disabled.iter().any(|t| t.name == "gitkb_status"),
        "gitkb_status tool must be hidden while core.gitkb is disabled"
    );
    assert!(
        !tools_disabled.iter().any(|t| t.name == "gitkb_sync_push"),
        "gitkb_sync_push tool must be hidden while core.gitkb is disabled"
    );

    // 4. Re-enable core.gitkb -> config, runs, and both tools restored losslessly.
    let reenabled: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&org.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_GITKB.to_string(),
            space_id: Some(space_a.id),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(reenabled.enabled);

    let restored_cfg: GitKbRepoConfigSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/config?space_id={}", space_a.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_cfg.id, cfg.id);
    assert_eq!(restored_cfg.remote_url, harness.remote_url);

    let restored_runs: Vec<GitKbSyncRunSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/gitkb/runs?space_id={}", space_a.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_runs.len(), 1);
    assert_eq!(restored_runs[0].id, pull_res.run.id);

    let tools_restored: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={}", space_a.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        tools_restored.iter().any(|t| t.name == "gitkb_status"),
        "gitkb_status tool must be restored after re-enabling core.gitkb"
    );
    assert!(
        tools_restored.iter().any(|t| t.name == "gitkb_sync_push"),
        "gitkb_sync_push tool must be restored after re-enabling core.gitkb"
    );

    // 5. Delete Space A -> 0 rows in gitkb_repos, gitkb_sync_runs, gitkb_file_mappings.
    let (del_st, del_body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{}", space_a.id),
        Some(&org.token),
        None,
    )
    .await?;
    assert!(
        del_st == StatusCode::NO_CONTENT || del_st == StatusCode::OK,
        "DELETE /api/v1/spaces/{{id}} failed: {del_st} {}",
        String::from_utf8_lossy(&del_body)
    );

    let repos_left: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM gitkb_repos WHERE space_id = $1")
            .bind(space_a.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let runs_left: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM gitkb_sync_runs WHERE space_id = $1")
            .bind(space_a.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    let mappings_left: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM gitkb_file_mappings WHERE space_id = $1")
            .bind(space_a.id.as_uuid())
            .fetch_one(db.pool())
            .await?;

    assert_eq!(
        repos_left, 0,
        "expected 0 gitkb_repos rows after space delete"
    );
    assert_eq!(
        runs_left, 0,
        "expected 0 gitkb_sync_runs rows after space delete"
    );
    assert_eq!(
        mappings_left, 0,
        "expected 0 gitkb_file_mappings rows after space delete"
    );

    harness.shutdown();
    cleanup_tenant(&db, &org, &tmp_dir).await;
    Ok(())
}
