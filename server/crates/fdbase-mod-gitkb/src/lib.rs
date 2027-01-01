//! L3 Git Knowledge Base sync module (`fdbase-mod-gitkb`): secure bidirectional versioned
//! synchronization between a space's Markdown knowledge tree and a remote Git repository.
//!
//! `fdbase-mod-gitkb` depends strictly on `fdbase-proto` and `fdbase-platform` — never on
//! other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
mod git_cli;
pub mod memory_projection;
mod repo;
pub mod service;
mod service_push;
mod worktree_fs;

pub use domain::{
    DEFAULT_GIT_TIMEOUT_SECS, DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_FILES, GitKbConfig,
    NormalizedRemoteUrl, compute_credential_fingerprint, compute_sha256_hex, normalize_path_prefix,
    scrub_secret, slugify_doc_filename, validate_branch_name, validate_git_remote_url,
    validate_rel_markdown_path,
};
pub use fdbase_proto::dto::gitkb::{
    GitKbFileSnapshot, GitKbPullRequest, GitKbPushRequest, GitKbRemoteCheckRequest,
    GitKbRemoteCheckResponse, GitKbRepoConfigSummary, GitKbSyncResult, GitKbSyncRunSummary,
    UpsertGitKbRepoRequest,
};
pub use memory_projection::{
    MEMORY_HOT_INDEX_PATH, MEMORY_ROOT_DIR, MEMORY_TOPICS_DIR, ParsedProjectedMemory,
    ProjectedMemoryFile, ProjectionWritebackOutcome, ProjectionWritebackRequest,
    apply_projection_writeback, check_writeback_cas, format_topic_wikilink,
    parse_projected_memory_markdown, project_memory_entry, project_space_memories,
    projected_rel_path, validate_topic_path,
};
pub use service::{GitKbAppliedPullChange, GitKbFileMapping, GitKbPullPlan, GitKbService};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Lifecycle registration handle for the Git Knowledge Base (`core.gitkb`) module.
#[derive(Debug, Default, Clone, Copy)]
pub struct GitKbModule;

impl GitKbModule {
    pub const MODULE_ID: &'static str = "gitkb";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for GitKbModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "GitKB",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::process::{Command as StdCommand, Stdio};

    use fdbase_platform::db::DbPool;
    use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault, SecretStore};
    use fdbase_proto::{
        DocumentId, GitKbAuthKind, GitKbSyncDirection, GitKbSyncStatus, OrgId, Principal, Role,
        SessionId, SpaceId, UserId,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn module_metadata_matches_gitkb_contract() -> Result<(), Box<dyn std::error::Error>> {
        let module = GitKbModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "gitkb");
        assert_eq!(meta.name, "GitKB");
        assert_eq!(meta.version, env!("CARGO_PKG_VERSION"));
        module.on_shutdown()?;
        Ok(())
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

    /// Minimal ephemeral HTTP smart-Git server backed by `git http-backend` on `127.0.0.1`.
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
                        // Read until terminating 0\r\n\r\n chunk.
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

    #[tokio::test]
    async fn pg17_gitkb_vault_pull_push_conflict_and_cleanup_roundtrip()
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
            .bind(format!("gitkb-org-{suffix}"))
            .bind("GitKB Test Org")
            .execute(db.pool())
            .await?;
        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("gitkb-{suffix}@fdbase.local"))
        .bind("GitKB Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;
        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("gitkb-space-{suffix}"))
        .bind("GitKB Space")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        let principal = Principal {
            user_id,
            org_id,
            role: Role::Owner,
            email: format!("gitkb-{suffix}@fdbase.local"),
            display_name: "GitKB Owner".to_string(),
            session_id: SessionId::new(),
        };

        // Set up local bare Git repo + seed commit + smart HTTP server on 127.0.0.1.
        let tmp_root = std::env::temp_dir().join(format!("fdbase-gitkb-it-{suffix}"));
        let bare_repo = tmp_root.join("srv").join("kb.git");
        let seed_clone = tmp_root.join("seed");
        let data_dir = tmp_root.join("data");
        std::fs::create_dir_all(&bare_repo)?;
        std::fs::create_dir_all(&seed_clone)?;
        std::fs::create_dir_all(&data_dir)?;

        run_git_sync(&bare_repo, &["init", "--bare", "-b", "main"])?;
        run_git_sync(
            &bare_repo,
            &["--git-dir=.", "config", "http.receivepack", "true"],
        )?;

        run_git_sync(&seed_clone, &["init", "-b", "main"])?;
        std::fs::write(
            seed_clone.join("welcome.md"),
            "# Welcome Guide\n\nInitial remote markdown.\n",
        )?;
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
                "initial commit",
            ],
        )?;
        run_git_sync(
            &seed_clone,
            &["remote", "add", "origin", &bare_repo.to_string_lossy()],
        )?;
        run_git_sync(&seed_clone, &["push", "origin", "main"])?;

        let (base_http_url, server_handle) = spawn_git_http_server(tmp_root.join("srv")).await?;
        let remote_url = format!("{base_http_url}/kb.git");

        let secrets = SecretStore::new(db.clone(), MasterVault::from_bytes([0x5a; MASTER_KEY_LEN]));
        let service = GitKbService::new(
            db.clone(),
            secrets,
            data_dir.clone(),
            GitKbConfig {
                allow_loopback_http: true,
                ..GitKbConfig::default()
            },
        );

        // 1. Upsert config with PAT secret -> encrypted in Vault, zero plaintext in summary or DB.
        let pat_secret = "ghp_secret_never_expose_12345";
        let cfg = service
            .upsert_config(
                &principal,
                UpsertGitKbRepoRequest {
                    space_id,
                    remote_url: remote_url.clone(),
                    branch: Some("main".to_string()),
                    path_prefix: Some(String::new()),
                    auth_kind: Some(GitKbAuthKind::Pat),
                    credential_secret: Some(pat_secret.to_string()),
                    clear_credential: None,
                    allow_ssh: Some(false),
                    require_push_approval: Some(false),
                    auto_rag_sync: Some(true),
                },
            )
            .await?;
        assert!(cfg.has_credential);
        assert!(
            cfg.credential_fingerprint
                .as_deref()
                .is_some_and(|fp| fp.starts_with("sha256:") && !fp.contains(pat_secret))
        );
        let cfg_json = serde_json::to_string(&cfg)?;
        assert!(!cfg_json.contains(pat_secret));

        // 2. Check remote succeeds and returns initial commit SHA.
        let check = service.check_remote(&principal, space_id).await?;
        assert!(check.ok, "remote check failed: {}", check.message);
        assert!(check.remote_head.is_some());
        assert!(!check.diverged);

        // 3. Prepare pull -> sees welcome.md -> record pull result.
        let plan = service.prepare_pull(&principal, space_id).await?;
        assert_eq!(plan.remote_files.len(), 1);
        assert_eq!(plan.remote_files[0].rel_path, "welcome.md");
        assert_eq!(plan.remote_files[0].title, "Welcome Guide");

        let welcome_doc_id = DocumentId::new();
        let pull_res = service
            .record_pull_result(
                &principal,
                space_id,
                &plan,
                &[GitKbAppliedPullChange {
                    rel_path: "welcome.md".to_string(),
                    kb_doc_id: welcome_doc_id,
                    content_sha256: plan.remote_files[0].content_sha256.clone(),
                }],
                1,
                0,
                0,
                &[],
                Some("pulled 1 file".to_string()),
            )
            .await?;
        assert_eq!(pull_res.run.direction, GitKbSyncDirection::Pull);
        assert_eq!(pull_res.run.status, GitKbSyncStatus::Succeeded);
        assert!(pull_res.config.last_synced_commit.is_some());

        // 4. Push updated welcome.md + new KB doc -> fast-forward push succeeds!
        let new_doc_id = DocumentId::new();
        let push_res = service
            .execute_push(
                &principal,
                space_id,
                &[
                    GitKbFileSnapshot {
                        rel_path: "welcome.md".to_string(),
                        title: "Welcome Guide".to_string(),
                        content_md: "# Welcome Guide\n\nUpdated from FDBase.\n".to_string(),
                        kb_doc_id: Some(welcome_doc_id),
                        content_sha256: String::new(),
                    },
                    GitKbFileSnapshot {
                        rel_path: String::new(),
                        title: "Runbook".to_string(),
                        content_md: "# Runbook\n\nOps checklist.\n".to_string(),
                        kb_doc_id: Some(new_doc_id),
                        content_sha256: String::new(),
                    },
                ],
                Some("feat: sync kb updates"),
                false,
                None,
            )
            .await?;
        assert!(!push_res.conflict_detected);
        assert_eq!(push_res.run.status, GitKbSyncStatus::Succeeded);
        assert_eq!(push_res.run.files_added, 1);
        assert_eq!(push_res.run.files_updated, 1);
        assert_ne!(push_res.run.commit_before, push_res.run.commit_after);

        // 5. External commit advances remote branch -> next push detects divergence conflict
        //    and NEVER force-pushes!
        run_git_sync(&seed_clone, &["pull", "origin", "main"])?;
        std::fs::write(
            seed_clone.join("welcome.md"),
            "# Welcome Guide\n\nExternal concurrent edit.\n",
        )?;
        run_git_sync(&seed_clone, &["add", "welcome.md"])?;
        run_git_sync(
            &seed_clone,
            &[
                "-c",
                "user.name=External",
                "-c",
                "user.email=ext@fdbase.local",
                "commit",
                "-m",
                "external edit",
            ],
        )?;
        run_git_sync(&seed_clone, &["push", "origin", "main"])?;
        let external_head = run_git_sync(&seed_clone, &["rev-parse", "HEAD"])?
            .trim()
            .to_string();

        let conflict_res = service
            .execute_push(
                &principal,
                space_id,
                &[GitKbFileSnapshot {
                    rel_path: "welcome.md".to_string(),
                    title: "Welcome Guide".to_string(),
                    content_md: "# Welcome Guide\n\nLocal conflicting edit.\n".to_string(),
                    kb_doc_id: Some(welcome_doc_id),
                    content_sha256: String::new(),
                }],
                Some("conflicting push"),
                false,
                None,
            )
            .await?;
        assert!(conflict_res.conflict_detected);
        assert_eq!(conflict_res.run.status, GitKbSyncStatus::Conflict);
        assert_eq!(
            conflict_res.config.last_sync_status,
            GitKbSyncStatus::Conflict
        );
        assert!(!conflict_res.run.conflict_paths.is_empty());

        // Prove remote HEAD was NOT overwritten by force push.
        let bare_head = run_git_sync(&bare_repo, &["--git-dir=.", "rev-parse", "refs/heads/main"])?
            .trim()
            .to_string();
        assert_eq!(bare_head, external_head);

        // 6. list_runs returns all 3 recorded runs.
        let runs = service.list_runs(&principal, space_id, Some(10)).await?;
        assert_eq!(runs.len(), 3);

        // 7. delete_space_gitkb cleans DB rows, Vault secret, and local cache dir.
        service.delete_space_gitkb(org_id, space_id).await?;
        assert!(service.get_config(&principal, space_id).await?.is_none());
        assert!(
            !data_dir
                .join("gitkb")
                .join(org_id.to_string())
                .join(space_id.to_string())
                .exists()
        );

        server_handle.abort();
        let _ = std::fs::remove_dir_all(&tmp_root);
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
