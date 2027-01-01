//! Public first-run setup wizard routes, 60s onboarding presets, remote Commit-then-Reveal
//! 6-digit SAS device authorization primitives, and daily-logout vs full-revoke semantics (C17).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Duration, Utc};
use fdbase_core::auth::AuthService;
use fdbase_proto::dto::setup::{SetupInitRequest, SetupInitResponse, SetupStatusResponse};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, ErrorBody};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::extract_client_metadata;
use crate::error::ApiResult;
use crate::state::AppState;

pub const SAS_CHALLENGE_TTL_SECS: i64 = 180;
const MAX_ACTIVE_SAS_GRANTS: usize = 2048;

/// Checks whether the FDBase instance has completed initial owner/org setup.
#[utoipa::path(
    get,
    path = "/api/v1/setup/status",
    tag = "Setup",
    responses(
        (status = 200, description = "Instance initialization status", body = SetupStatusResponse),
        (status = 500, description = "Internal error", body = ErrorBody)
    )
)]
pub async fn setup_status(State(state): State<AppState>) -> ApiResult<Json<SetupStatusResponse>> {
    let services = state.require_services()?;
    Ok(Json(services.core.setup.status().await?))
}

/// Atomically initializes the instance with the first organization, owner account, and default space.
#[utoipa::path(
    post,
    path = "/api/v1/setup/init",
    tag = "Setup",
    request_body = SetupInitRequest,
    responses(
        (status = 201, description = "Instance initialized", body = SetupInitResponse),
        (status = 400, description = "Invalid setup request", body = ErrorBody),
        (status = 409, description = "Instance is already initialized", body = ErrorBody)
    )
)]
pub async fn setup_init(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SetupInitRequest>,
) -> ApiResult<(StatusCode, Json<SetupInitResponse>)> {
    let services = state.require_services()?;
    let (user_agent, ip_addr) = extract_client_metadata(&headers);
    let resp = services
        .core
        .setup
        .initialize(req, user_agent.as_deref(), ip_addr.as_deref())
        .await?;
    Ok((StatusCode::CREATED, Json(resp)))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OnboardingDutyBotPreset {
    pub slug: String,
    pub display_name: String,
    pub description: String,
    pub harness_engine: String,
    pub quiet_pass_enabled: bool,
    pub system_prompt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OnboardingPresetsResponse {
    pub target_seconds: u32,
    pub steps: Vec<String>,
    pub duty_bot_presets: Vec<OnboardingDutyBotPreset>,
}

#[must_use]
pub fn builtin_onboarding_presets() -> OnboardingPresetsResponse {
    OnboardingPresetsResponse {
        target_seconds: 60,
        steps: vec![
            "1. 创建管理员与默认空间".into(),
            "2. 配置模型服务与值班 Bot 预设".into(),
            "3. 远程 6 位 SAS 设备授权与登出策略".into(),
        ],
        duty_bot_presets: vec![
            OnboardingDutyBotPreset {
                slug: "oncall-triage".into(),
                display_name: "值班排障官".into(),
                description: "只读优先排查告警并输出根因与回滚清单，写操作强制人工审批。".into(),
                harness_engine: "zeroclaw".into(),
                quiet_pass_enabled: true,
                system_prompt: "你是 FDBase 值班排障官。优先只读排查告警与变更，无异常仅回复 (pass)。".into(),
            },
            OnboardingDutyBotPreset {
                slug: "daily-briefing".into(),
                display_name: "每日晨报官".into(),
                description: "每日定时汇总待审批项与项目风险，无变更自动 (pass) 静默。".into(),
                harness_engine: "zeroclaw".into(),
                quiet_pass_enabled: true,
                system_prompt: "你是 FDBase 每日晨报官。按「需拍板 / 今日风险 / 已推进」汇总，无变更回复 (pass)。".into(),
            },
        ],
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SasGrantState {
    Committed,
    Revealed,
    Approved,
    Aborted,
}

/// Distinguishes daily sign-out (retains device key) vs full revocation (destroys key + cuts SSE).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeviceExitMode {
    DailyLogout,
    FullRevoke,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SasCommitRequest {
    pub device_name: String,
    pub device_pubkey_b64: String,
    pub commitment_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SasCommitResponse {
    pub grant_id: Uuid,
    pub host_nonce_hex: String,
    pub state: SasGrantState,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SasRevealRequest {
    pub device_pubkey_b64: String,
    pub device_nonce_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SasRevealResponse {
    pub grant_id: Uuid,
    pub sas_code: String,
    pub state: SasGrantState,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SasApproveRequest {
    pub sas_code: String,
    pub expected_device_pubkey_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SasApproveResponse {
    pub grant_id: Uuid,
    pub device_id: Uuid,
    pub device_key_fingerprint: String,
    pub state: SasGrantState,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DeviceExitRequest {
    pub mode: DeviceExitMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DeviceExitResponse {
    pub device_id: Uuid,
    pub mode: DeviceExitMode,
    pub session_cleared: bool,
    pub device_key_retained: bool,
    pub sse_disconnected: bool,
    pub requires_re_pair: bool,
}

#[derive(Debug, Clone)]
struct SasGrantRecord {
    device_name: String,
    device_pubkey_b64: String,
    commitment_hex: String,
    host_nonce_hex: String,
    sas_code: Option<String>,
    state: SasGrantState,
    expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct AuthorizedDeviceRecord {
    pub device_id: Uuid,
    pub device_name: String,
    pub device_pubkey_b64: String,
    pub device_key_fingerprint: String,
    pub session_active: bool,
    pub device_key_retained: bool,
    pub sse_cancel: CancellationToken,
    pub revoked_at: Option<DateTime<Utc>>,
}

#[must_use]
pub fn compute_sas_commitment(device_pubkey_b64: &str, device_nonce_hex: &str) -> String {
    let payload = format!(
        "fdbase:sas:commit:v1:{}:{}",
        device_pubkey_b64.trim(),
        device_nonce_hex.trim().to_ascii_lowercase()
    );
    AuthService::hash_token(&payload)
}

#[must_use]
pub fn derive_sas_code(
    device_pubkey_b64: &str,
    device_nonce_hex: &str,
    host_nonce_hex: &str,
) -> String {
    let payload = format!(
        "fdbase:sas:code:v1:{}:{}:{}",
        device_pubkey_b64.trim(),
        device_nonce_hex.trim().to_ascii_lowercase(),
        host_nonce_hex.trim().to_ascii_lowercase()
    );
    let digest = AuthService::hash_token(&payload);
    let prefix = u32::from_str_radix(&digest[..8], 16).unwrap_or(0);
    format!("{:06}", prefix % 1_000_000)
}

fn ct_eq(a: &str, b: &str) -> bool {
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    if ab.len() != bb.len() {
        return false;
    }
    ab.iter()
        .zip(bb.iter())
        .fold(0u8, |acc, (&x, &y)| acc | (x ^ y))
        == 0
}

fn random_nonce_hex(byte_len: usize) -> String {
    let mut buf = vec![0u8; byte_len];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// Thread-safe Commit-then-Reveal SAS & device lifecycle store using `LockExt::locked()`.
#[derive(Debug, Default)]
pub struct SasGrantStore {
    grants: Mutex<HashMap<Uuid, SasGrantRecord>>,
    devices: Mutex<HashMap<Uuid, AuthorizedDeviceRecord>>,
}

impl SasGrantStore {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn commit(&self, req: SasCommitRequest) -> Result<SasCommitResponse, AppError> {
        let device_name = req.device_name.trim();
        let pubkey = req.device_pubkey_b64.trim();
        let commitment = req.commitment_hex.trim().to_ascii_lowercase();
        if device_name.is_empty() || pubkey.is_empty() {
            return Err(AppError::BadRequest(
                "device_name and device_pubkey_b64 required".into(),
            ));
        }
        if commitment.len() != 64 || !commitment.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(AppError::BadRequest(
                "commitment_hex must be 64-char SHA-256 hex".into(),
            ));
        }
        let now = Utc::now();
        let expires_at = now + Duration::seconds(SAS_CHALLENGE_TTL_SECS);
        let grant_id = Uuid::new_v4();
        let host_nonce_hex = random_nonce_hex(32);

        let mut guard = self.grants.locked();
        guard.retain(|_, g| g.expires_at > now);
        if guard.len() >= MAX_ACTIVE_SAS_GRANTS {
            return Err(AppError::RateLimited("too many active SAS grants".into()));
        }
        guard.insert(
            grant_id,
            SasGrantRecord {
                device_name: device_name.into(),
                device_pubkey_b64: pubkey.into(),
                commitment_hex: commitment,
                host_nonce_hex: host_nonce_hex.clone(),
                sas_code: None,
                state: SasGrantState::Committed,
                expires_at,
            },
        );
        Ok(SasCommitResponse {
            grant_id,
            host_nonce_hex,
            state: SasGrantState::Committed,
            expires_at,
        })
    }

    pub fn reveal(
        &self,
        grant_id: Uuid,
        req: SasRevealRequest,
    ) -> Result<SasRevealResponse, AppError> {
        let now = Utc::now();
        let mut guard = self.grants.locked();
        let rec = guard
            .get_mut(&grant_id)
            .ok_or_else(|| AppError::NotFound("SAS grant not found".into()))?;
        if rec.expires_at <= now {
            rec.state = SasGrantState::Aborted;
            return Err(AppError::Conflict("SAS grant expired".into()));
        }
        if rec.state != SasGrantState::Committed {
            return Err(AppError::Conflict(
                "SAS grant is not in committed state".into(),
            ));
        }
        let pubkey = req.device_pubkey_b64.trim();
        let nonce = req.device_nonce_hex.trim().to_ascii_lowercase();
        if !ct_eq(pubkey, &rec.device_pubkey_b64) {
            rec.state = SasGrantState::Aborted;
            return Err(AppError::Conflict(
                "device public key tampered during SAS reveal".into(),
            ));
        }
        if !ct_eq(&compute_sas_commitment(pubkey, &nonce), &rec.commitment_hex) {
            rec.state = SasGrantState::Aborted;
            return Err(AppError::Conflict(
                "SAS commitment mismatch during reveal".into(),
            ));
        }
        let sas_code = derive_sas_code(pubkey, &nonce, &rec.host_nonce_hex);
        rec.sas_code = Some(sas_code.clone());
        rec.state = SasGrantState::Revealed;
        Ok(SasRevealResponse {
            grant_id,
            sas_code,
            state: SasGrantState::Revealed,
        })
    }

    pub fn approve(
        &self,
        grant_id: Uuid,
        req: SasApproveRequest,
    ) -> Result<SasApproveResponse, AppError> {
        let now = Utc::now();
        let (device_name, device_pubkey_b64) = {
            let mut guard = self.grants.locked();
            let rec = guard
                .get_mut(&grant_id)
                .ok_or_else(|| AppError::NotFound("SAS grant not found".into()))?;
            if rec.expires_at <= now {
                rec.state = SasGrantState::Aborted;
                return Err(AppError::Conflict("SAS grant expired".into()));
            }
            if rec.state != SasGrantState::Revealed {
                return Err(AppError::Conflict(
                    "cannot approve SAS grant before reveal".into(),
                ));
            }
            if !ct_eq(
                req.expected_device_pubkey_b64.trim(),
                &rec.device_pubkey_b64,
            ) {
                rec.state = SasGrantState::Aborted;
                return Err(AppError::Conflict(
                    "device public key tampered before approval".into(),
                ));
            }
            let Some(ref expected) = rec.sas_code else {
                return Err(AppError::Conflict("SAS code missing before reveal".into()));
            };
            if !ct_eq(req.sas_code.trim(), expected) {
                return Err(AppError::Conflict("6-digit SAS code mismatch".into()));
            }
            rec.state = SasGrantState::Approved;
            (rec.device_name.clone(), rec.device_pubkey_b64.clone())
        };

        let device_id = Uuid::new_v4();
        let fingerprint = AuthService::hash_token(&device_pubkey_b64)[..16].to_string();
        self.devices.locked().insert(
            device_id,
            AuthorizedDeviceRecord {
                device_id,
                device_name,
                device_pubkey_b64,
                device_key_fingerprint: fingerprint.clone(),
                session_active: true,
                device_key_retained: true,
                sse_cancel: CancellationToken::new(),
                revoked_at: None,
            },
        );
        Ok(SasApproveResponse {
            grant_id,
            device_id,
            device_key_fingerprint: fingerprint,
            state: SasGrantState::Approved,
        })
    }

    pub fn subscribe_device_sse(&self, device_id: Uuid) -> Result<CancellationToken, AppError> {
        let guard = self.devices.locked();
        let dev = guard
            .get(&device_id)
            .ok_or_else(|| AppError::NotFound("device not found".into()))?;
        if dev.revoked_at.is_some() || !dev.device_key_retained {
            return Err(AppError::Unauthorized(
                "device key revoked; re-pair via SAS".into(),
            ));
        }
        Ok(dev.sse_cancel.child_token())
    }

    pub fn exit_device(
        &self,
        device_id: Uuid,
        mode: DeviceExitMode,
    ) -> Result<DeviceExitResponse, AppError> {
        let mut guard = self.devices.locked();
        let dev = guard
            .get_mut(&device_id)
            .ok_or_else(|| AppError::NotFound("device not found".into()))?;
        match mode {
            DeviceExitMode::DailyLogout => {
                dev.session_active = false;
                Ok(DeviceExitResponse {
                    device_id,
                    mode,
                    session_cleared: true,
                    device_key_retained: dev.device_key_retained,
                    sse_disconnected: false,
                    requires_re_pair: !dev.device_key_retained,
                })
            }
            DeviceExitMode::FullRevoke => {
                dev.session_active = false;
                dev.device_key_retained = false;
                dev.revoked_at = Some(Utc::now());
                dev.sse_cancel.cancel();
                Ok(DeviceExitResponse {
                    device_id,
                    mode,
                    session_cleared: true,
                    device_key_retained: false,
                    sse_disconnected: true,
                    requires_re_pair: true,
                })
            }
        }
    }

    #[must_use]
    pub fn get_device(&self, device_id: Uuid) -> Option<AuthorizedDeviceRecord> {
        self.devices.locked().get(&device_id).cloned()
    }
}

static GLOBAL_SAS_STORE: OnceLock<Arc<SasGrantStore>> = OnceLock::new();

#[must_use]
pub fn global_sas_store() -> Arc<SasGrantStore> {
    Arc::clone(GLOBAL_SAS_STORE.get_or_init(|| Arc::new(SasGrantStore::new())))
}

pub async fn setup_onboarding_presets() -> Json<OnboardingPresetsResponse> {
    Json(builtin_onboarding_presets())
}

pub async fn sas_commit(
    State(store): State<Arc<SasGrantStore>>,
    Json(req): Json<SasCommitRequest>,
) -> ApiResult<(StatusCode, Json<SasCommitResponse>)> {
    Ok((StatusCode::CREATED, Json(store.commit(req)?)))
}

pub async fn sas_reveal(
    State(store): State<Arc<SasGrantStore>>,
    Path(grant_id): Path<Uuid>,
    Json(req): Json<SasRevealRequest>,
) -> ApiResult<Json<SasRevealResponse>> {
    Ok(Json(store.reveal(grant_id, req)?))
}

pub async fn sas_approve(
    State(store): State<Arc<SasGrantStore>>,
    Path(grant_id): Path<Uuid>,
    Json(req): Json<SasApproveRequest>,
) -> ApiResult<Json<SasApproveResponse>> {
    Ok(Json(store.approve(grant_id, req)?))
}

pub async fn device_exit(
    State(store): State<Arc<SasGrantStore>>,
    Path(device_id): Path<Uuid>,
    Json(req): Json<DeviceExitRequest>,
) -> ApiResult<Json<DeviceExitResponse>> {
    Ok(Json(store.exit_device(device_id, req.mode)?))
}

pub fn setup_sas_router(store: Arc<SasGrantStore>) -> Router {
    Router::new()
        .route(
            "/api/v1/setup/onboarding-presets",
            get(setup_onboarding_presets),
        )
        .route("/api/v1/setup/sas/commit", post(sas_commit))
        .route("/api/v1/setup/sas/{grant_id}/reveal", post(sas_reveal))
        .route("/api/v1/setup/sas/{grant_id}/approve", post(sas_approve))
        .route("/api/v1/setup/devices/{device_id}/exit", post(device_exit))
        .with_state(store)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    async fn post_json(app: &Router, uri: &str, body: impl Serialize) -> (StatusCode, Vec<u8>) {
        let req = Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(serde_json::to_vec(&body).unwrap()))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap()
            .to_vec();
        (status, bytes)
    }

    #[tokio::test]
    async fn sas_commit_then_reveal_happy_path_approves_and_derives_6_digits() {
        let store = Arc::new(SasGrantStore::new());
        let app = setup_sas_router(Arc::clone(&store));
        let pk = "ed25519:ZmRiYXNlLWRldmljZS1wdWJrZXktMQ==";
        let nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

        let (st1, b1) = post_json(
            &app,
            "/api/v1/setup/sas/commit",
            SasCommitRequest {
                device_name: "iPhone".into(),
                device_pubkey_b64: pk.into(),
                commitment_hex: compute_sas_commitment(pk, nonce),
            },
        )
        .await;
        assert_eq!(st1, StatusCode::CREATED);
        let c: SasCommitResponse = serde_json::from_slice(&b1).unwrap();
        let expected = derive_sas_code(pk, nonce, &c.host_nonce_hex);
        assert_eq!(expected.len(), 6);

        let (st2, b2) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/reveal", c.grant_id),
            SasRevealRequest {
                device_pubkey_b64: pk.into(),
                device_nonce_hex: nonce.into(),
            },
        )
        .await;
        assert_eq!(st2, StatusCode::OK);
        let r: SasRevealResponse = serde_json::from_slice(&b2).unwrap();
        assert_eq!(r.sas_code, expected);

        let (st3, b3) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/approve", c.grant_id),
            SasApproveRequest {
                sas_code: expected,
                expected_device_pubkey_b64: pk.into(),
            },
        )
        .await;
        assert_eq!(st3, StatusCode::OK);
        let a: SasApproveResponse = serde_json::from_slice(&b3).unwrap();
        assert!(store.get_device(a.device_id).is_some());
    }

    #[tokio::test]
    async fn sas_unrevealed_approval_and_tampered_pubkey_return_409_conflict() {
        let store = Arc::new(SasGrantStore::new());
        let app = setup_sas_router(Arc::clone(&store));
        let real_pk = "ed25519:cmVhbC1wdWJrZXk=";
        let evil_pk = "ed25519:ZXZpbC1taXRtLXB1YmtleQ==";
        let nonce = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

        // Approve before reveal -> 409
        let c1 = store
            .commit(SasCommitRequest {
                device_name: "Mac".into(),
                device_pubkey_b64: real_pk.into(),
                commitment_hex: compute_sas_commitment(real_pk, nonce),
            })
            .unwrap();
        let (st_early, _) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/approve", c1.grant_id),
            SasApproveRequest {
                sas_code: "123456".into(),
                expected_device_pubkey_b64: real_pk.into(),
            },
        )
        .await;
        assert_eq!(st_early, StatusCode::CONFLICT);

        // Tampered pubkey at reveal -> 409
        let (st_rev, _) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/reveal", c1.grant_id),
            SasRevealRequest {
                device_pubkey_b64: evil_pk.into(),
                device_nonce_hex: nonce.into(),
            },
        )
        .await;
        assert_eq!(st_rev, StatusCode::CONFLICT);

        // Tampered pubkey at approve -> 409
        let c2 = store
            .commit(SasCommitRequest {
                device_name: "Phone".into(),
                device_pubkey_b64: real_pk.into(),
                commitment_hex: compute_sas_commitment(real_pk, nonce),
            })
            .unwrap();
        let r2 = store
            .reveal(
                c2.grant_id,
                SasRevealRequest {
                    device_pubkey_b64: real_pk.into(),
                    device_nonce_hex: nonce.into(),
                },
            )
            .unwrap();
        let (st_app, _) = post_json(
            &app,
            &format!("/api/v1/setup/sas/{}/approve", c2.grant_id),
            SasApproveRequest {
                sas_code: r2.sas_code,
                expected_device_pubkey_b64: evil_pk.into(),
            },
        )
        .await;
        assert_eq!(st_app, StatusCode::CONFLICT);
    }

    #[test]
    fn daily_logout_retains_device_key_while_full_revoke_disconnects_sse_immediately() {
        let store = SasGrantStore::new();
        let pk = "ed25519:ZGV2aWNlLWtleS1saWZlY3ljbGU=";
        let nonce = "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";
        let c = store
            .commit(SasCommitRequest {
                device_name: "iPad".into(),
                device_pubkey_b64: pk.into(),
                commitment_hex: compute_sas_commitment(pk, nonce),
            })
            .unwrap();
        let r = store
            .reveal(
                c.grant_id,
                SasRevealRequest {
                    device_pubkey_b64: pk.into(),
                    device_nonce_hex: nonce.into(),
                },
            )
            .unwrap();
        let a = store
            .approve(
                c.grant_id,
                SasApproveRequest {
                    sas_code: r.sas_code,
                    expected_device_pubkey_b64: pk.into(),
                },
            )
            .unwrap();

        let sse = store.subscribe_device_sse(a.device_id).unwrap();
        let daily = store
            .exit_device(a.device_id, DeviceExitMode::DailyLogout)
            .unwrap();
        assert!(
            daily.session_cleared
                && daily.device_key_retained
                && !daily.sse_disconnected
                && !daily.requires_re_pair
        );
        assert!(!sse.is_cancelled());

        let revoked = store
            .exit_device(a.device_id, DeviceExitMode::FullRevoke)
            .unwrap();
        assert!(
            revoked.session_cleared
                && !revoked.device_key_retained
                && revoked.sse_disconnected
                && revoked.requires_re_pair
        );
        assert!(sse.is_cancelled());
        assert!(matches!(
            store.subscribe_device_sse(a.device_id),
            Err(AppError::Unauthorized(_))
        ));
    }
}
