//! L1 immutable microkernel services for FDBase Rust.

pub mod approvals;
pub mod audit;
pub mod auth;
mod auth_local;
pub mod connect;
pub mod events;
pub mod gateway;
pub mod oidc;
mod oidc_verify;
pub mod plugin_host;
pub mod plugins;
pub mod prompt;
pub mod settings;
pub mod setup;
pub mod shares;
pub mod spaces;
pub mod workspace;
pub mod workspace_memory_projection;

use approvals::ApprovalService;
use audit::AuditService;
use auth::AuthService;
use events::EventBus;
use fdbase_platform::db::DbPool;
use fdbase_platform::vault::{MasterVault, SecretStore};
use fdbase_proto::AppError;
use gateway::GatewayService;
use oidc::OidcService;
use plugin_host::PluginHostService;
use plugins::PluginService;
use settings::SettingsService;
use setup::SetupService;
use shares::ShareService;
use spaces::SpaceService;
use workspace::WorkspaceService;

/// Aggregated L1 immutable microkernel services wired against PostgreSQL 17 and [`MasterVault`].
#[derive(Debug, Clone)]
pub struct CoreServices {
    pub db: DbPool,
    pub vault: MasterVault,
    pub secrets: SecretStore,
    pub events: EventBus,
    pub audit: AuditService,
    pub settings: SettingsService,
    pub auth: AuthService,
    pub setup: SetupService,
    pub spaces: SpaceService,
    pub plugins: PluginService,
    pub plugin_host: PluginHostService,
    pub gateway: GatewayService,
    pub approvals: ApprovalService,
    pub oidc: OidcService,
    pub shares: ShareService,
    pub workspace: WorkspaceService,
}

impl CoreServices {
    /// Constructs the full L1 core service bundle sharing a single `DbPool`, `MasterVault`, and `EventBus`.
    pub fn new(db: DbPool, vault: MasterVault) -> Result<Self, AppError> {
        let secrets = SecretStore::new(db.clone(), vault.clone());
        let events = EventBus::new();
        let audit = AuditService::new(db.clone());
        let settings = SettingsService::new(db.clone(), audit.clone());
        let auth = AuthService::new(db.clone(), vault.clone(), audit.clone());
        let setup = SetupService::new(db.clone(), auth.clone(), audit.clone());
        let spaces = SpaceService::new(db.clone(), audit.clone());
        plugins::validate_builtin_plugin_hierarchy()?;
        let plugins = PluginService::new(db.clone(), spaces.clone(), audit.clone());
        let plugin_host =
            PluginHostService::new(db.clone(), secrets.clone(), spaces.clone(), audit.clone());
        let gateway = GatewayService::new(db.clone(), secrets.clone(), audit.clone())?;
        let approvals = ApprovalService::new(db.clone(), audit.clone(), events.clone());
        let oidc = OidcService::new(db.clone(), secrets.clone(), auth.clone(), audit.clone());
        let shares = ShareService::new(db.clone(), spaces.clone(), audit.clone());
        let workspace = WorkspaceService::new(
            db.clone(),
            spaces.clone(),
            plugins.clone(),
            audit.clone(),
            events.clone(),
        );

        Ok(Self {
            db,
            vault,
            secrets,
            events,
            audit,
            settings,
            auth,
            setup,
            spaces,
            plugins,
            plugin_host,
            gateway,
            approvals,
            oidc,
            shares,
            workspace,
        })
    }

    /// Enables loopback `OpenaiCompatible` endpoints on the LLM gateway (for `fdbase local`).
    #[must_use]
    pub fn with_local_openai_loopback(mut self, allow: bool) -> Self {
        self.gateway = self.gateway.with_local_openai_loopback(allow);
        self
    }

    /// Configures allowed OIDC callback redirect origins (e.g. from `PlatformConfig::cors_origins`).
    #[must_use]
    pub fn with_oidc_redirect_origins(mut self, origins: Vec<String>) -> Self {
        self.oidc = self.oidc.with_allowed_redirect_origins(origins);
        self
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use fdbase_platform::vault::MASTER_KEY_LEN;
    use fdbase_proto::dto::approvals::{CreateApprovalRequest, DecideApprovalRequest};
    use fdbase_proto::dto::auth::{CreateMemberRequest, LoginRequest, UpdateMemberRequest};
    use fdbase_proto::dto::events::{AttentionDot, SequencedEvent, SystemEvent};
    use fdbase_proto::dto::gateway::{CreateProviderRequest, UpdateProviderRequest};
    use fdbase_proto::dto::settings::UpdateSystemSettingsRequest;
    use fdbase_proto::dto::setup::SetupInitRequest;
    use fdbase_proto::dto::spaces::{
        CreateSpaceRequest, UpdateSpaceRequest, UpsertSpaceMemberRequest,
    };
    use fdbase_proto::{
        AppError, ApprovalDecision, ApprovalRiskLevel, ApprovalStatus, ProviderKind, Role,
        SpaceRole, UserStatus,
    };
    use serde_json::json;
    use std::sync::OnceLock;
    use tokio::sync::Mutex as AsyncMutex;
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;
    use uuid::Uuid;

    use super::*;
    use crate::gateway::ChatMessage;

    pub(crate) fn pg_test_lock() -> &'static AsyncMutex<()> {
        static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| AsyncMutex::new(()))
    }

    #[tokio::test]
    async fn pg17_core_services_full_lifecycle_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let _guard = pg_test_lock().lock().await;
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 8).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        db.run_migrations(&migrations_dir, "0.1.0").await?;

        let vault = MasterVault::from_bytes([0x5a; MASTER_KEY_LEN]);
        let core = CoreServices::new(db.clone(), vault)?;

        // 1. Setup flow (atomically handles both clean DB and pre-initialized DB without TOCTOU).
        let unique = Uuid::new_v4().simple().to_string();
        let owner_email = format!("owner-{unique}@fdbase.local");
        let owner_pass = "SuperSecurePass123!";

        let (org_id, default_space_id, setup_token, initialized_here) = match core
            .setup
            .initialize(
                SetupInitRequest {
                    site_name: "FDBase Test Instance".to_string(),
                    admin_email: owner_email.clone(),
                    admin_display_name: "Test Owner".to_string(),
                    admin_password: owner_pass.to_string(),
                    default_space_name: "General".to_string(),
                },
                Some("fdbase-test-agent"),
                Some("127.0.0.1"),
            )
            .await
        {
            Ok(init) => {
                // Second setup must fail with Conflict.
                let dup = core
                    .setup
                    .initialize(
                        SetupInitRequest {
                            site_name: "Duplicate".to_string(),
                            admin_email: format!("dup-{unique}@fdbase.local"),
                            admin_display_name: "Dup".to_string(),
                            admin_password: owner_pass.to_string(),
                            default_space_name: "General".to_string(),
                        },
                        None,
                        None,
                    )
                    .await;
                assert!(matches!(dup, Err(AppError::Conflict(_))));

                let post_status = core.setup.status().await?;
                assert!(post_status.initialized);
                assert_eq!(
                    post_status.site_name.as_deref(),
                    Some("FDBase Test Instance")
                );
                (init.org.id, init.default_space.id, init.token, true)
            }
            Err(AppError::Conflict(_)) => {
                // DB already initialized: seed an isolated org for lifecycle assertions.
                let org_id = fdbase_proto::OrgId::new();
                let user_id = fdbase_proto::UserId::new();
                let space_id = fdbase_proto::SpaceId::new();
                let pw_hash = AuthService::hash_password(owner_pass)?;

                sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
                    .bind(org_id.as_uuid())
                    .bind(format!("test-org-{unique}"))
                    .bind("FDBase Test Instance")
                    .execute(db.pool())
                    .await?;
                sqlx::query(
                    "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, 'owner', 'active')",
                )
                .bind(user_id.as_uuid())
                .bind(org_id.as_uuid())
                .bind(&owner_email)
                .bind("Test Owner")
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
                sqlx::query(
                    "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'admin')",
                )
                .bind(space_id.as_uuid())
                .bind(user_id.as_uuid())
                .execute(db.pool())
                .await?;

                let login_resp = core
                    .auth
                    .login(
                        LoginRequest {
                            email: owner_email.clone(),
                            password: owner_pass.to_string(),
                        },
                        Some("fdbase-test-agent"),
                        Some("127.0.0.1"),
                    )
                    .await?;
                (org_id, space_id, login_resp.token, false)
            }
            Err(other) => return Err(other.into()),
        };

        // 2. Auth: authenticate_token -> login -> logout -> revoked token rejected.
        let owner_principal = core.auth.authenticate_token(&setup_token).await?;
        assert_eq!(owner_principal.org_id, org_id);
        assert_eq!(owner_principal.role, Role::Owner);

        let login = core
            .auth
            .login(
                LoginRequest {
                    email: owner_email.clone(),
                    password: owner_pass.to_string(),
                },
                Some("test-browser"),
                Some("127.0.0.1"),
            )
            .await?;
        let logged_in_principal = core.auth.authenticate_token(&login.token).await?;
        assert_eq!(logged_in_principal.user_id, owner_principal.user_id);

        core.auth.logout(&login.token).await?;
        assert!(matches!(
            core.auth.authenticate_token(&login.token).await,
            Err(AppError::Unauthorized(_))
        ));

        // 3. Settings CRUD + Audit.
        let updated_settings = core
            .settings
            .update_settings(
                &owner_principal,
                UpdateSystemSettingsRequest {
                    site_name: Some("FDBase Core Verified".to_string()),
                    default_theme: Some("dark".to_string()),
                    update_channel: Some("beta".to_string()),
                    update_manifest_url: None,
                    model_roles: None,
                },
            )
            .await?;
        assert_eq!(updated_settings.site_name, "FDBase Core Verified");
        assert_eq!(updated_settings.default_theme, "dark");
        let fetched_settings = core.settings.get_settings(org_id).await?;
        assert_eq!(fetched_settings, updated_settings);

        // 4. Org Member Management + RBAC.
        let member_email = format!("member-{unique}@fdbase.local");
        let member = core
            .auth
            .create_member(
                &owner_principal,
                CreateMemberRequest {
                    email: member_email.clone(),
                    display_name: "Normal Member".to_string(),
                    password: "MemberPass123!".to_string(),
                    role: Role::Member,
                    avatar_color: None,
                },
            )
            .await?;
        let members = core.auth.list_members(&owner_principal).await?;
        assert!(members.iter().any(|m| m.id == member.id));

        let member_login = core
            .auth
            .login(
                LoginRequest {
                    email: member_email,
                    password: "MemberPass123!".to_string(),
                },
                None,
                None,
            )
            .await?;
        let member_principal = core.auth.authenticate_token(&member_login.token).await?;
        assert!(matches!(
            core.auth.list_members(&member_principal).await,
            Err(AppError::Forbidden(_))
        ));

        // 5. Space CRUD + Membership + RBAC + Default Space Protection.
        let space = core
            .spaces
            .create_space(
                &owner_principal,
                CreateSpaceRequest {
                    slug: Some(format!("eng-{unique}")),
                    name: "Engineering".to_string(),
                    description: Some("Core eng workspace".to_string()),
                    accent_color: Some("#2563eb".to_string()),
                },
            )
            .await?;

        // Member cannot see the space until added.
        assert!(matches!(
            core.spaces
                .require_space_access(&member_principal, space.id, SpaceRole::Viewer)
                .await,
            Err(AppError::Forbidden(_))
        ));

        core.spaces
            .upsert_member(
                &owner_principal,
                space.id,
                UpsertSpaceMemberRequest {
                    user_id: member.id,
                    role: SpaceRole::Viewer,
                },
            )
            .await?;
        core.spaces
            .require_space_access(&member_principal, space.id, SpaceRole::Viewer)
            .await?;
        assert!(matches!(
            core.spaces
                .require_space_access(&member_principal, space.id, SpaceRole::Editor)
                .await,
            Err(AppError::Forbidden(_))
        ));

        let updated_space = core
            .spaces
            .update_space(
                &owner_principal,
                space.id,
                UpdateSpaceRequest {
                    name: Some("Engineering Core".to_string()),
                    description: None,
                    accent_color: None,
                },
            )
            .await?;
        assert_eq!(updated_space.name, "Engineering Core");

        // Deleting default space must fail with Conflict.
        assert!(matches!(
            core.spaces
                .delete_space(&owner_principal, default_space_id)
                .await,
            Err(AppError::Conflict(_))
        ));

        // 6. Gateway Provider CRUD + Vault Secret + Test + Mock Stream + Usage Summary.
        let provider = core
            .gateway
            .create_provider(
                &owner_principal,
                CreateProviderRequest {
                    name: "Mock Local".to_string(),
                    kind: ProviderKind::OpenaiCompatible,
                    base_url: "mock://local".to_string(),
                    default_model: "mock-gpt".to_string(),
                    models: Some(vec!["mock-gpt".to_string()]),
                    api_key: Some("sk-secret-vault-value".to_string()),
                    is_default: Some(true),
                    enabled: Some(true),
                    extra_headers: None,
                    extra_body: None,
                    model_overrides: None,
                    sort_order: None,
                    clone_secret_from_provider_id: None,
                },
            )
            .await?;
        assert!(provider.has_api_key);
        let serialized = serde_json::to_string(&provider)?;
        assert!(!serialized.contains("sk-secret-vault-value"));

        let probe = core
            .gateway
            .test_provider(&owner_principal, provider.id)
            .await?;
        assert!(probe.ok);

        let (delta_tx, mut delta_rx) = mpsc::channel(16);
        let usage = core
            .gateway
            .stream_chat(
                &owner_principal,
                Some(space.id),
                Some(provider.id),
                None,
                &[ChatMessage {
                    role: "user".to_string(),
                    content: "Ping from integration test".to_string(),
                }],
                CancellationToken::new(),
                delta_tx,
            )
            .await?;
        assert!(!usage.cancelled);
        assert!(usage.completion_tokens > 0);
        let mut streamed = String::new();
        while let Some(chunk) = delta_rx.recv().await {
            streamed.push_str(&chunk);
        }
        assert!(streamed.contains("Ping from integration test"));

        let summary = core.gateway.usage_summary(&owner_principal, 7).await?;
        assert!(summary.total_requests >= 1);

        let _updated_provider = core
            .gateway
            .update_provider(
                &owner_principal,
                provider.id,
                UpdateProviderRequest {
                    name: Some("Mock Local Updated".to_string()),
                    ..UpdateProviderRequest::default()
                },
            )
            .await?;
        core.gateway
            .delete_provider(&owner_principal, provider.id)
            .await?;

        // 7. Approval Create + Decide Idempotency + EventBus Broadcast.
        let mut event_rx = core.events.subscribe();
        let approval = core
            .approvals
            .create_approval(
                &owner_principal,
                CreateApprovalRequest {
                    space_id: space.id,
                    conversation_id: None,
                    action_kind: "deploy_release".to_string(),
                    title: "Deploy v0.2.0".to_string(),
                    summary: "Promote release candidate to production".to_string(),
                    payload_json: Some(json!({ "version": "0.2.0" })),
                    risk_level: Some(ApprovalRiskLevel::High),
                    expires_at: None,
                },
            )
            .await?;
        assert_eq!(approval.status, ApprovalStatus::Pending);
        let created_ev = event_rx.recv().await?;
        assert!(matches!(
            created_ev,
            SequencedEvent {
                rev,
                event: SystemEvent::ApprovalCreated {
                    approval: ref ev,
                    attention_dot: AttentionDot::PendingApproval,
                }
            } if rev >= 1 && ev.id == approval.id
        ));

        let decided = core
            .approvals
            .decide_approval(
                &owner_principal,
                approval.id,
                DecideApprovalRequest {
                    decision: ApprovalDecision::Approve,
                    note: Some("Ship it".to_string()),
                },
            )
            .await?;
        assert_eq!(decided.status, ApprovalStatus::Approved);
        let decided_ev = event_rx.recv().await?;
        assert!(matches!(
            decided_ev,
            SequencedEvent {
                rev,
                event: SystemEvent::ApprovalDecided {
                    approval: ref ev,
                    attention_dot: AttentionDot::None,
                }
            } if rev > created_ev.rev && ev.id == approval.id
        ));

        // Second decision on same approval must return Conflict (idempotency guard).
        let second_decision = core
            .approvals
            .decide_approval(
                &owner_principal,
                approval.id,
                DecideApprovalRequest {
                    decision: ApprovalDecision::Reject,
                    note: Some("Too late".to_string()),
                },
            )
            .await;
        assert!(matches!(second_decision, Err(AppError::Conflict(_))));

        // 8. Audit Log Listing & Immutability Verification (PG17 trigger blocks UPDATE & DELETE).
        let logs = core.audit.list(org_id, 50, 0).await?;
        assert!(!logs.is_empty());
        let first_audit_id = logs[0].id;

        let update_audit_res =
            sqlx::query("UPDATE audit_logs SET action = 'tampered' WHERE id = $1")
                .bind(first_audit_id)
                .execute(db.pool())
                .await;
        assert!(
            update_audit_res.is_err(),
            "audit_logs UPDATE must be blocked by append-only trigger"
        );

        let delete_audit_res = sqlx::query("DELETE FROM audit_logs WHERE id = $1")
            .bind(first_audit_id)
            .execute(db.pool())
            .await;
        assert!(
            delete_audit_res.is_err(),
            "audit_logs DELETE must be blocked by append-only trigger"
        );

        // Clean up member disable + space delete + temporary org so DB remains tidy.
        let _ = core
            .auth
            .update_member(
                &owner_principal,
                member.id,
                UpdateMemberRequest {
                    display_name: None,
                    role: None,
                    status: Some(UserStatus::Disabled),
                    avatar_color: None,
                },
            )
            .await?;
        core.spaces
            .remove_member(&owner_principal, space.id, member.id)
            .await?;
        core.spaces.delete_space(&owner_principal, space.id).await?;

        sqlx::query("DELETE FROM system_settings WHERE key = $1")
            .bind(format!("org:{org_id}:settings"))
            .execute(db.pool())
            .await?;
        if initialized_here {
            sqlx::query("DELETE FROM system_settings WHERE key = 'site_name'")
                .execute(db.pool())
                .await?;
        }
        sqlx::query("DELETE FROM llm_usage_ledger WHERE org_id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;
        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }
}
