//! Shared PostgreSQL 17 integration test harness for `fdbase-server` test targets.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use fdbase_core::CoreServices;
use fdbase_core::auth::AuthService;
use fdbase_ext::ModuleRegistry;
use fdbase_mod_bots::{BotsModule, BotsService};
use fdbase_mod_calendar::{CalendarModule, CalendarService};
use fdbase_mod_channels::{ChannelsModule, ChannelsService};
use fdbase_mod_chat::{ChatModule, ChatService};
use fdbase_mod_collab::{CollabModule, CollabService};
use fdbase_mod_connectors::{ConnectorsModule, ConnectorsService};
use fdbase_mod_devstudio::{DevStudioModule, DevStudioService};
use fdbase_mod_gitkb::{GitKbConfig, GitKbModule, GitKbService};
use fdbase_mod_kb::{KbModule, KbService};
use fdbase_mod_meetings::{MeetingsModule, MeetingsService};
use fdbase_mod_memory_dreamer::MemoryDreamerModule;
use fdbase_mod_ontology::{OntologyModule, OntologyService};
use fdbase_mod_projects::{ProjectsModule, ProjectsService};
use fdbase_mod_refinery::{RefineryModule, RefineryService};
use fdbase_mod_tables::{TablesModule, TablesService};
use fdbase_mod_workflows::{WorkflowService, WorkflowsModule};
use fdbase_platform::PlatformConfig;
use fdbase_platform::blob::BlobStore;
use fdbase_platform::db::DbPool;
use fdbase_platform::jobs::JobQueue;
use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::setup::{SetupInitRequest, SetupInitResponse, SetupStatusResponse};
use fdbase_proto::{OrgId, SpaceId, UserId};
use fdbase_server::{AppState, build_router};
use fdbase_updater::UpdaterService;
use serde::Serialize;
use serde::de::DeserializeOwned;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;
use uuid::Uuid;

/// Serializes PG17 integration tests within a test binary to avoid cross-test setup/migration races.
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub static PG_TEST_LOCK: Mutex<()> = Mutex::const_new(());

/// Seeded or bootstrapped tenant credentials and identifiers for HTTP E2E tests.
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub struct TestTenant {
    pub org_id: OrgId,
    pub user_id: UserId,
    pub space_id: SpaceId,
    pub email: String,
    pub password: String,
    pub token: String,
    pub was_uninitialized: bool,
}

/// Builds a default [`ModuleRegistry`] with all built-in L3 modules registered.
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub fn default_module_registry() -> Result<ModuleRegistry, Box<dyn std::error::Error>> {
    let mut registry = ModuleRegistry::new();
    registry.register(Box::new(ChatModule::new()))?;
    registry.register(Box::new(KbModule::new()))?;
    registry.register(Box::new(TablesModule::new()))?;
    registry.register(Box::new(CalendarModule::new()))?;
    registry.register(Box::new(MeetingsModule::new()))?;
    registry.register(Box::new(ProjectsModule::new()))?;
    registry.register(Box::new(CollabModule::new()))?;
    registry.register(Box::new(RefineryModule::new()))?;
    registry.register(Box::new(GitKbModule::new()))?;
    registry.register(Box::new(WorkflowsModule::new()))?;
    registry.register(Box::new(OntologyModule::new()))?;
    registry.register(Box::new(ConnectorsModule::new()))?;
    registry.register(Box::new(ChannelsModule::new()))?;
    registry.register(Box::new(DevStudioModule::new()))?;
    registry.register(Box::new(BotsModule::new()))?;
    registry.register(Box::new(MemoryDreamerModule::new()))?;
    Ok(registry)
}

/// Connects to PostgreSQL 17, runs migrations, and builds an in-process Axum router with default
/// [`PlatformConfig`]. Returns `Ok(None)` only when `DATABASE_URL` is unset and `REQUIRE_PG_TESTS`
/// is not enabled.
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn build_pg_app()
-> Result<Option<(AppState, Router, DbPool, PathBuf)>, Box<dyn std::error::Error>> {
    let config = PlatformConfig::from_lookup(|_| None)?;
    build_pg_app_with_config(config).await
}

/// Connects to PostgreSQL 17, runs migrations, and builds an in-process Axum router with explicit
/// `GitKbConfig.allow_loopback_http` toggle (avoids process-global env mutation in tests).
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn build_pg_app_with_gitkb_loopback(
    allow_loopback_http: bool,
) -> Result<Option<(AppState, Router, DbPool, PathBuf)>, Box<dyn std::error::Error>> {
    let config = PlatformConfig::from_lookup(|_| None)?;
    let registry = default_module_registry()?;
    build_pg_app_inner(
        config,
        registry,
        CancellationToken::new(),
        Some(allow_loopback_http),
    )
    .await
}

/// Connects to PostgreSQL 17, runs migrations, and builds an in-process Axum router using a custom
/// [`PlatformConfig`].
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn build_pg_app_with_config(
    config: PlatformConfig,
) -> Result<Option<(AppState, Router, DbPool, PathBuf)>, Box<dyn std::error::Error>> {
    let registry = default_module_registry()?;
    build_pg_app_with_registry(config, registry, CancellationToken::new()).await
}

/// Connects to PostgreSQL 17, runs migrations, and builds an in-process Axum router with custom
/// [`PlatformConfig`], [`ModuleRegistry`], and shutdown [`CancellationToken`].
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn build_pg_app_with_registry(
    config: PlatformConfig,
    registry: ModuleRegistry,
    shutdown: CancellationToken,
) -> Result<Option<(AppState, Router, DbPool, PathBuf)>, Box<dyn std::error::Error>> {
    build_pg_app_inner(config, registry, shutdown, None).await
}

async fn build_pg_app_inner(
    config: PlatformConfig,
    registry: ModuleRegistry,
    shutdown: CancellationToken,
    gitkb_loopback_override: Option<bool>,
) -> Result<Option<(AppState, Router, DbPool, PathBuf)>, Box<dyn std::error::Error>> {
    let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
        return Ok(None);
    };

    let db = DbPool::connect(&database_url, 16).await?;
    let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

    let tmp_dir = std::env::temp_dir().join(format!("fdbase-http-e2e-{}", Uuid::new_v4().simple()));
    let vault = MasterVault::from_bytes([0x6b; MASTER_KEY_LEN]);
    let blobs = BlobStore::new_local(&tmp_dir)?;
    let core = Arc::new(CoreServices::new(db.clone(), vault)?);
    let chat = Arc::new(ChatService::new(db.clone()));
    let kb = Arc::new(KbService::new(db.clone(), blobs.clone()));
    let tables = Arc::new(TablesService::new(db.clone()));
    let calendar = Arc::new(CalendarService::new(db.clone()));
    let meetings = Arc::new(MeetingsService::new(db.clone(), blobs.clone()));
    let projects = Arc::new(ProjectsService::new(db.clone()));
    let collab = Arc::new(CollabService::new(db.clone()));
    let refinery = Arc::new(RefineryService::new(
        db.clone(),
        blobs.clone(),
        JobQueue::new(db.clone()),
    ));
    let allow_loopback_http = gitkb_loopback_override.unwrap_or_else(|| {
        std::env::var("FDBASE_GITKB_ALLOW_LOOPBACK_HTTP")
            .ok()
            .is_some_and(|v| {
                let trimmed = v.trim();
                trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
            })
    });
    let gitkb = Arc::new(GitKbService::new(
        db.clone(),
        core.secrets.clone(),
        tmp_dir.clone(),
        GitKbConfig {
            allow_loopback_http,
            ..GitKbConfig::default()
        },
    ));
    let workflows = Arc::new(WorkflowService::new(db.clone(), core.secrets.clone()));
    let ontology = Arc::new(OntologyService::new(db.clone()));
    let connectors = Arc::new(ConnectorsService::new(db.clone()));
    let channels = Arc::new(ChannelsService::new(db.clone(), core.secrets.clone()));
    let devstudio = Arc::new(DevStudioService::new(db.clone()));
    let bots = Arc::new(BotsService::new(db.clone()));
    let updater = Arc::new(UpdaterService::new("0.1.0")?.with_db(db.clone()));
    let modules = Arc::new(registry);

    let state = AppState::new(
        config, core, chat, kb, tables, calendar, meetings, projects, collab, refinery, gitkb,
        workflows, ontology, connectors, channels, devstudio, bots, updater, modules, blobs,
        shutdown,
    )
    .with_web_dist_dir(PathBuf::from("./nonexistent-dist"));

    let router = build_router(state.clone());
    Ok(Some((state, router, db, tmp_dir)))
}

/// Sends a raw HTTP [`Request`] through the router and returns `(status, headers, body_bytes)`.
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn send_raw(
    app: &Router,
    req: Request<Body>,
) -> Result<(StatusCode, HeaderMap, Vec<u8>), Box<dyn std::error::Error>> {
    let resp = app.clone().oneshot(req).await?;
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = to_bytes(resp.into_body(), 2 * 1024 * 1024).await?;
    Ok((status, headers, bytes.to_vec()))
}

/// Sends an optional JSON payload, asserts `expected_status`, and deserializes the JSON response.
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn send_json<B: Serialize, R: DeserializeOwned>(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<&B>,
    expected_status: StatusCode,
) -> Result<R, Box<dyn std::error::Error>> {
    let (status, bytes) = send_status(app, method, uri, token, body).await?;
    assert_eq!(
        status,
        expected_status,
        "unexpected status for {uri}: body={}",
        String::from_utf8_lossy(&bytes)
    );
    Ok(serde_json::from_slice(&bytes)?)
}

/// Sends an optional JSON payload and returns `(status, raw_body_bytes)`.
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn send_status<B: Serialize>(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<&B>,
) -> Result<(StatusCode, Vec<u8>), Box<dyn std::error::Error>> {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(tok) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let req = if let Some(payload) = body {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
        builder.body(Body::from(serde_json::to_vec(payload)?))?
    } else {
        builder.body(Body::empty())?
    };

    let (status, _headers, bytes) = send_raw(app, req).await?;
    Ok((status, bytes))
}

/// Bootstraps an uninitialized database via `POST /api/v1/setup/init` or seeds an isolated org
/// when already initialized, then logs in and returns [`TestTenant`].
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn bootstrap_setup_and_login(
    app: &Router,
    db: &DbPool,
    prefix: &str,
) -> Result<TestTenant, Box<dyn std::error::Error>> {
    let setup_status: SetupStatusResponse = send_json::<(), _>(
        app,
        Method::GET,
        "/api/v1/setup/status",
        None,
        None,
        StatusCode::OK,
    )
    .await?;

    if !setup_status.initialized {
        let unique = Uuid::new_v4().simple().to_string();
        let email = format!("{prefix}-{unique}@fdbase.local");
        let password = "SuperSecureTestPass123!".to_string();
        let init_resp: SetupInitResponse = send_json(
            app,
            Method::POST,
            "/api/v1/setup/init",
            None,
            Some(&SetupInitRequest {
                site_name: format!("FDBase {prefix}"),
                admin_email: email.clone(),
                admin_display_name: format!("{prefix} Owner"),
                admin_password: password.clone(),
                default_space_name: "General".to_string(),
            }),
            StatusCode::CREATED,
        )
        .await?;
        let login: AuthResponse = send_json(
            app,
            Method::POST,
            "/api/v1/auth/login",
            None,
            Some(&LoginRequest {
                email: email.clone(),
                password: password.clone(),
            }),
            StatusCode::OK,
        )
        .await?;
        return Ok(TestTenant {
            org_id: init_resp.org.id,
            user_id: init_resp.user.id,
            space_id: init_resp.default_space.id,
            email,
            password,
            token: login.token,
            was_uninitialized: true,
        });
    }

    seed_isolated_org_and_login(app, db, prefix).await
}

/// Seeds a fresh isolated org, active owner user, and default space directly in PostgreSQL, then
/// authenticates via `POST /api/v1/auth/login`.
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn seed_isolated_org_and_login(
    app: &Router,
    db: &DbPool,
    prefix: &str,
) -> Result<TestTenant, Box<dyn std::error::Error>> {
    let unique = Uuid::new_v4().simple().to_string();
    let org_id = OrgId::new();
    let user_id = UserId::new();
    let space_id = SpaceId::new();
    let email = format!("{prefix}-{unique}@fdbase.local");
    let password = "SuperSecureTestPass123!".to_string();
    let pw_hash = AuthService::hash_password(&password)?;

    sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
        .bind(org_id.as_uuid())
        .bind(format!("{prefix}-org-{unique}"))
        .bind(format!("{prefix} Org"))
        .execute(db.pool())
        .await?;
    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, 'owner', 'active')",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(&email)
    .bind(format!("{prefix} Owner"))
    .bind(&pw_hash)
    .execute(db.pool())
    .await?;
    sqlx::query(
        "INSERT INTO spaces (id, org_id, slug, name, is_default, created_by) VALUES ($1, $2, 'general', 'General', TRUE, $3)",
    )
    .bind(space_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(user_id.as_uuid())
    .execute(db.pool())
    .await?;
    sqlx::query("INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'admin')")
        .bind(space_id.as_uuid())
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

    let login: AuthResponse = send_json(
        app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: email.clone(),
            password: password.clone(),
        }),
        StatusCode::OK,
    )
    .await?;

    Ok(TestTenant {
        org_id,
        user_id,
        space_id,
        email,
        password,
        token: login.token,
        was_uninitialized: false,
    })
}

/// Removes rows created for `tenant` and deletes the temporary blob directory.
// reason: shared integration test helper across test targets
#[allow(dead_code)]
pub async fn cleanup_tenant(db: &DbPool, tenant: &TestTenant, tmp_dir: &Path) {
    if tenant.was_uninitialized {
        let _ = sqlx::query("DELETE FROM system_settings WHERE key = 'site_name'")
            .execute(db.pool())
            .await;
    }
    let _ = sqlx::query("DELETE FROM llm_usage_ledger WHERE org_id = $1")
        .bind(tenant.org_id.as_uuid())
        .execute(db.pool())
        .await;
    let _ = sqlx::query("DELETE FROM orgs WHERE id = $1")
        .bind(tenant.org_id.as_uuid())
        .execute(db.pool())
        .await;
    let _ = std::fs::remove_dir_all(tmp_dir);
}
