//! OIDC verified-claim checks, origin-allowlisted `redirect_uri`, and `(provider_id, sub)` links.

use fdbase_platform::netsec::resolve_and_validate_outbound_url;
use fdbase_proto::dto::auth::UserSummary;
use fdbase_proto::{AppError, OrgId, UserId, UserStatus};
use serde::Deserialize;
use sqlx::{Postgres, Row, Transaction};
use url::{Host, Url};
use uuid::Uuid;

use crate::oidc::{is_unique_violation, map_col_err, row_to_user_summary};

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct UserInfoClaims {
    sub: Option<String>,
    email: Option<String>,
    email_verified: Option<bool>,
    name: Option<String>,
    preferred_username: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VerifiedOidcIdentity {
    pub(crate) subject: String,
    pub(crate) email: String,
    pub(crate) display_name: Option<String>,
}

pub(crate) struct ClaimSource<'a> {
    pub(crate) sub: Option<&'a str>,
    pub(crate) email: Option<&'a str>,
    pub(crate) email_verified: Option<bool>,
    pub(crate) name: Option<&'a str>,
}

fn unauth(msg: impl Into<String>) -> AppError {
    AppError::Unauthorized(msg.into())
}
fn bad_req(msg: impl Into<String>) -> AppError {
    AppError::BadRequest(msg.into())
}
fn non_empty(v: Option<&str>) -> Option<&str> {
    v.map(str::trim).filter(|s| !s.is_empty())
}

pub(crate) async fn resolve_verified_identity(
    client: &reqwest::Client,
    userinfo_endpoint: Option<&str>,
    access_token: Option<&str>,
    allow_private: bool,
    id: ClaimSource<'_>,
) -> Result<VerifiedOidcIdentity, AppError> {
    let mut ui: Option<UserInfoClaims> = None;
    if non_empty(id.email).is_none()
        && let (Some(url), Some(tok)) = (non_empty(userinfo_endpoint), non_empty(access_token))
    {
        let _ = resolve_and_validate_outbound_url(url, allow_private).await?;
        let resp = client
            .get(url)
            .bearer_auth(tok)
            .send()
            .await
            .map_err(|e| unauth(format!("userinfo: {e}")))?;
        if resp.status().is_success() {
            ui = Some(
                resp.json()
                    .await
                    .map_err(|e| unauth(format!("userinfo JSON: {e}")))?,
            );
        }
    }
    let ui_src = ui.as_ref().map(|u| ClaimSource {
        sub: u.sub.as_deref(),
        email: u.email.as_deref(),
        email_verified: u.email_verified,
        name: u.name.as_deref().or(u.preferred_username.as_deref()),
    });
    extract_verified_identity(&id, ui_src.as_ref())
}

pub(crate) fn extract_verified_identity(
    id: &ClaimSource<'_>,
    ui: Option<&ClaimSource<'_>>,
) -> Result<VerifiedOidcIdentity, AppError> {
    let subject = non_empty(id.sub)
        .ok_or_else(|| unauth("OIDC id_token missing 'sub'"))?
        .to_string();
    if non_empty(ui.and_then(|u| u.sub)).is_some_and(|u_sub| u_sub != subject) {
        return Err(unauth("OIDC userinfo 'sub' mismatch"));
    }
    let (raw_email, verified) = match non_empty(id.email) {
        Some(e) => (Some(e), id.email_verified),
        None => (
            non_empty(ui.and_then(|u| u.email)),
            ui.and_then(|u| u.email_verified),
        ),
    };
    if verified != Some(true) {
        return Err(unauth("OIDC email_verified=true required"));
    }
    let email = raw_email
        .map(str::to_ascii_lowercase)
        .filter(|e| e.contains('@'))
        .ok_or_else(|| unauth("OIDC missing valid email claim"))?;
    let display_name = non_empty(id.name.or_else(|| ui.and_then(|u| u.name))).map(str::to_string);
    Ok(VerifiedOidcIdentity {
        subject,
        email,
        display_name,
    })
}

pub(crate) fn validate_redirect_uri_allowlisted(
    raw: &str,
    allowed_origins: &[String],
) -> Result<String, AppError> {
    let parsed =
        Url::parse(raw.trim()).map_err(|e| bad_req(format!("invalid redirect_uri: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err(bad_req("disallowed redirect_uri"));
    }
    let origin = parsed.origin().ascii_serialization();
    if origin == "null" {
        return Err(bad_req("redirect_uri missing origin"));
    }
    let ok = if allowed_origins.is_empty() {
        match parsed.host() {
            Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
            Some(Host::Ipv4(v4)) => v4.is_loopback(),
            Some(Host::Ipv6(v6)) => v6.is_loopback(),
            None => false,
        }
    } else {
        allowed_origins
            .iter()
            .filter_map(|o| Url::parse(o.trim()).ok())
            .any(|u| u.origin().ascii_serialization() == origin)
    };
    if !ok {
        return Err(bad_req(format!(
            "redirect_uri origin '{origin}' not allowed"
        )));
    }
    Ok(parsed.to_string())
}

pub(crate) async fn lookup_bound_oidc_user(
    tx: &mut Transaction<'_, Postgres>,
    org_id: OrgId,
    provider_id: Uuid,
    subject: &str,
) -> Result<Option<UserSummary>, AppError> {
    let Some(row) = sqlx::query(
        "UPDATE oidc_identities oi SET last_login_at = now() FROM users u \
         WHERE u.id = oi.user_id AND oi.provider_id = $1 AND oi.subject = $2 AND u.org_id = $3 \
         RETURNING u.id, u.org_id, u.email, u.display_name, u.role, u.status, u.avatar_color, u.created_at",
    )
    .bind(provider_id)
    .bind(subject)
    .bind(org_id.as_uuid())
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| AppError::Internal(format!("query oidc_identities: {e}")))?
    else {
        return Ok(None);
    };
    let status: UserStatus = row
        .try_get::<String, _>("status")
        .map_err(map_col_err("status"))?
        .parse()?;
    if status != UserStatus::Active {
        return Err(AppError::Forbidden("user account is disabled".into()));
    }
    Ok(Some(row_to_user_summary(row)?))
}

pub(crate) async fn link_oidc_identity(
    tx: &mut Transaction<'_, Postgres>,
    org_id: OrgId,
    provider_id: Uuid,
    user_id: UserId,
    identity: &VerifiedOidcIdentity,
) -> Result<(), AppError> {
    sqlx::query("INSERT INTO oidc_identities (org_id, provider_id, user_id, subject, email_at_link) VALUES ($1,$2,$3,$4,$5)")
        .bind(org_id.as_uuid())
        .bind(provider_id)
        .bind(user_id.as_uuid())
        .bind(&identity.subject)
        .bind(&identity.email)
        .execute(&mut **tx)
        .await
        .map_err(|e| match is_unique_violation(&e) {
            true => AppError::Forbidden("OIDC subject or account already linked".into()),
            false => AppError::Internal(format!("link oidc_identities: {e}")),
        })?;
    Ok(())
}

#[cfg(test)]
#[path = "oidc_verify_test.rs"]
mod tests;
