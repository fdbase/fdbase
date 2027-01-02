//! PG17-backed standardized plugin host services (`host.storage` KV, `host.secrets` Vault
//! bindings, and `host.locks` CAS lease locks) per ADR-0013 §2.4 (zero SQLite, zero Redis).

use std::fmt;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::vault::SecretStore;
use fdbase_proto::{
    AppError, OrgId, Principal, Role, SecretId, SecretScopeType, SpaceId, SpaceRole, UserId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::audit::AuditService;
use crate::spaces::SpaceService;

pub const MAX_PLUGIN_KV_KEY_LEN: usize = 256;
pub const MAX_PLUGIN_KV_VALUE_BYTES: usize = 256 * 1024;
pub const MAX_PLUGIN_KV_LIST_LIMIT: i64 = 200;
pub const MAX_PLUGIN_LOCK_KEY_LEN: usize = 160;
pub const MAX_PLUGIN_LOCK_TTL_SECS: i64 = 300;
pub const MAX_PLUGIN_SECRET_KEY_LEN: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginKvEntry {
    pub key: String,
    pub value: Value,
    pub updated_at: DateTime<Utc>,
}

/// Safe metadata-only view of a bound Vault secret (never carries plaintext or raw secret IDs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginSecretBindingView {
    pub plugin_id: String,
    pub space_id: Option<SpaceId>,
    pub secret_key: String,
    pub configured: bool,
    pub updated_at: DateTime<Utc>,
}

/// Decrypted secret value for an authorized plugin runtime; redacted in `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct PluginSecretResolution {
    pub secret_key: String,
    pub scope: SecretScopeType,
    plaintext: String,
}

impl PluginSecretResolution {
    #[must_use]
    pub fn new(secret_key: String, scope: SecretScopeType, plaintext: String) -> Self {
        Self {
            secret_key,
            scope,
            plaintext,
        }
    }
    #[must_use]
    pub fn expose_plaintext(&self) -> &str {
        &self.plaintext
    }
}

impl fmt::Debug for PluginSecretResolution {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PluginSecretResolution")
            .field("secret_key", &self.secret_key)
            .field("scope", &self.scope)
            .field("plaintext", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginLockAcquireResult {
    pub acquired: bool,
    pub lock_key: String,
    pub owner_token: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginLockLease {
    pub lock_key: String,
    pub owner_token: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct PluginHostService {
    db: DbPool,
    secrets: SecretStore,
    spaces: SpaceService,
    audit: AuditService,
}

impl PluginHostService {
    #[must_use]
    pub const fn new(
        db: DbPool,
        secrets: SecretStore,
        spaces: SpaceService,
        audit: AuditService,
    ) -> Self {
        Self {
            db,
            secrets,
            spaces,
            audit,
        }
    }

    pub async fn kv_get(
        &self,
        org: OrgId,
        space: SpaceId,
        plugin: &str,
        key: &str,
    ) -> Result<Option<PluginKvEntry>, AppError> {
        let p = req_len(plugin, "plugin_id", 128)?;
        let k = req_len(key, "entry_key", MAX_PLUGIN_KV_KEY_LEN)?;
        let q = "SELECT entry_key, value_json, updated_at FROM plugin_kv_entries \
                 WHERE org_id = $1 AND space_id = $2 AND plugin_id = $3 AND entry_key = $4";
        let row: Option<(String, Value, DateTime<Utc>)> = sqlx::query_as(q)
            .bind(org.as_uuid())
            .bind(space.as_uuid())
            .bind(p)
            .bind(k)
            .fetch_optional(self.db.pool())
            .await
            .map_err(db_err)?;
        Ok(row.map(to_kv))
    }

    pub async fn kv_set(
        &self,
        org: OrgId,
        space: SpaceId,
        plugin: &str,
        key: &str,
        value: Value,
    ) -> Result<PluginKvEntry, AppError> {
        let p = req_len(plugin, "plugin_id", 128)?;
        let k = req_len(key, "entry_key", MAX_PLUGIN_KV_KEY_LEN)?;
        validate_kv_value_size(&value)?;
        let q = "INSERT INTO plugin_kv_entries (org_id, space_id, plugin_id, entry_key, value_json, updated_at) \
                 VALUES ($1, $2, $3, $4, $5, now()) \
                 ON CONFLICT (org_id, space_id, plugin_id, entry_key) \
                 DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now() \
                 RETURNING entry_key, value_json, updated_at";
        let row: (String, Value, DateTime<Utc>) = sqlx::query_as(q)
            .bind(org.as_uuid())
            .bind(space.as_uuid())
            .bind(p)
            .bind(k)
            .bind(&value)
            .fetch_one(self.db.pool())
            .await
            .map_err(db_err)?;
        Ok(to_kv(row))
    }

    pub async fn kv_delete(
        &self,
        org: OrgId,
        space: SpaceId,
        plugin: &str,
        key: &str,
    ) -> Result<bool, AppError> {
        let p = req_len(plugin, "plugin_id", 128)?;
        let k = req_len(key, "entry_key", MAX_PLUGIN_KV_KEY_LEN)?;
        let q = "DELETE FROM plugin_kv_entries \
                 WHERE org_id = $1 AND space_id = $2 AND plugin_id = $3 AND entry_key = $4";
        let res = sqlx::query(q)
            .bind(org.as_uuid())
            .bind(space.as_uuid())
            .bind(p)
            .bind(k)
            .execute(self.db.pool())
            .await
            .map_err(db_err)?;
        Ok(res.rows_affected() > 0)
    }

    pub async fn kv_list(
        &self,
        org: OrgId,
        space: SpaceId,
        plugin: &str,
        prefix: Option<&str>,
        limit: i64,
    ) -> Result<Vec<PluginKvEntry>, AppError> {
        let p = req_len(plugin, "plugin_id", 128)?;
        let pat = prefix
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(escape_like_prefix);
        let lim = limit.clamp(1, MAX_PLUGIN_KV_LIST_LIMIT);
        let q = "SELECT entry_key, value_json, updated_at FROM plugin_kv_entries \
                 WHERE org_id = $1 AND space_id = $2 AND plugin_id = $3 \
                   AND ($4::text IS NULL OR entry_key LIKE $4 ESCAPE '\\') \
                 ORDER BY entry_key ASC LIMIT $5";
        let rows: Vec<(String, Value, DateTime<Utc>)> = sqlx::query_as(q)
            .bind(org.as_uuid())
            .bind(space.as_uuid())
            .bind(p)
            .bind(pat)
            .bind(lim)
            .fetch_all(self.db.pool())
            .await
            .map_err(db_err)?;
        Ok(rows.into_iter().map(to_kv).collect())
    }

    pub async fn bind_secret(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        plugin_id: &str,
        secret_key: &str,
        plaintext: &[u8],
    ) -> Result<PluginSecretBindingView, AppError> {
        let p = req_len(plugin_id, "plugin_id", 128)?;
        let k = req_len(secret_key, "secret_key", MAX_PLUGIN_SECRET_KEY_LEN)?;
        if plaintext.is_empty() {
            return Err(AppError::BadRequest("empty secret".into()));
        }
        match space_id {
            Some(sid) => {
                self.spaces
                    .require_space_access(principal, sid, SpaceRole::Admin)
                    .await?
            }
            None if !matches!(principal.role, Role::Owner | Role::Admin) => {
                return Err(AppError::Forbidden(
                    "org admin required for org plugin secrets".into(),
                ));
            }
            None => {}
        }
        let scope = if space_id.is_some() {
            SecretScopeType::Space
        } else {
            SecretScopeType::Org
        };
        let s_uuid = space_id.map(|s| s.as_uuid());
        let vname = format!("plugin:{p}:{k}");
        let vid = self
            .secrets
            .upsert_secret(
                principal.org_id,
                scope,
                s_uuid,
                &vname,
                plaintext,
                Some(principal.user_id),
            )
            .await?;
        let conflict = if space_id.is_some() {
            "(org_id, space_id, plugin_id, secret_key) WHERE space_id IS NOT NULL"
        } else {
            "(org_id, plugin_id, secret_key) WHERE space_id IS NULL"
        };
        let q = format!(
            "INSERT INTO plugin_secret_bindings (org_id, space_id, plugin_id, secret_key, vault_secret_id, updated_by, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, now()) ON CONFLICT {conflict} \
             DO UPDATE SET vault_secret_id = EXCLUDED.vault_secret_id, updated_by = EXCLUDED.updated_by, updated_at = now() \
             RETURNING updated_at"
        );
        let updated_at: DateTime<Utc> = sqlx::query_scalar(&q)
            .bind(principal.org_id.as_uuid())
            .bind(s_uuid)
            .bind(p)
            .bind(k)
            .bind(vid.as_uuid())
            .bind(principal.user_id.as_uuid())
            .fetch_one(self.db.pool())
            .await
            .map_err(db_err)?;
        let meta = json!({ "scope": scope.as_str() });
        self.secret_audit(
            principal.org_id,
            space_id,
            Some(principal.user_id),
            "plugin.secret.bound",
            p,
            k,
            meta,
        )
        .await?;
        Ok(PluginSecretBindingView {
            plugin_id: p.into(),
            space_id,
            secret_key: k.into(),
            configured: true,
            updated_at,
        })
    }

    pub async fn list_secret_bindings(
        &self,
        org: OrgId,
        space: Option<SpaceId>,
        plugin: &str,
    ) -> Result<Vec<PluginSecretBindingView>, AppError> {
        let p = req_len(plugin, "plugin_id", 128)?;
        let q = "SELECT plugin_id, space_id, secret_key, updated_at FROM plugin_secret_bindings \
                 WHERE org_id = $1 AND plugin_id = $2 AND (space_id IS NULL OR space_id = $3) \
                 ORDER BY secret_key ASC, space_id NULLS LAST";
        let rows: Vec<(String, Option<Uuid>, String, DateTime<Utc>)> = sqlx::query_as(q)
            .bind(org.as_uuid())
            .bind(p)
            .bind(space.map(|s| s.as_uuid()))
            .fetch_all(self.db.pool())
            .await
            .map_err(db_err)?;
        Ok(rows
            .into_iter()
            .map(
                |(plugin_id, sid, secret_key, updated_at)| PluginSecretBindingView {
                    plugin_id,
                    space_id: sid.map(SpaceId::from_uuid),
                    secret_key,
                    configured: true,
                    updated_at,
                },
            )
            .collect())
    }

    pub async fn resolve_secret_for_plugin(
        &self,
        org: OrgId,
        space: Option<SpaceId>,
        actor: Option<UserId>,
        plugin: &str,
        declared: &[String],
        secret_key: &str,
    ) -> Result<PluginSecretResolution, AppError> {
        let p = req_len(plugin, "plugin_id", 128)?;
        let k = req_len(secret_key, "secret_key", MAX_PLUGIN_SECRET_KEY_LEN)?;
        if !is_secret_key_declared(declared, k) {
            let meta = json!({ "reason": "undeclared_key" });
            let _ = self
                .secret_audit(org, space, actor, "plugin.secret.denied", p, k, meta)
                .await;
            return Err(AppError::Forbidden(format!(
                "secret '{k}' not declared for '{p}'"
            )));
        }
        let q = "SELECT space_id, vault_secret_id FROM plugin_secret_bindings \
                 WHERE org_id = $1 AND plugin_id = $2 AND secret_key = $3 \
                   AND (space_id = $4 OR space_id IS NULL) ORDER BY space_id NULLS LAST LIMIT 1";
        let row: Option<(Option<Uuid>, Uuid)> = sqlx::query_as(q)
            .bind(org.as_uuid())
            .bind(p)
            .bind(k)
            .bind(space.map(|s| s.as_uuid()))
            .fetch_optional(self.db.pool())
            .await
            .map_err(db_err)?;
        let (bound_space, vid) =
            row.ok_or_else(|| AppError::NotFound(format!("secret '{k}' not configured")))?;
        let raw = self
            .secrets
            .get_secret_plaintext(org, SecretId::from_uuid(vid))
            .await?;
        let plaintext = String::from_utf8(raw).map_err(|e| AppError::Internal(e.to_string()))?;
        let scope = if bound_space.is_some() {
            SecretScopeType::Space
        } else {
            SecretScopeType::Org
        };
        let meta = json!({ "scope": scope.as_str() });
        self.secret_audit(org, space, actor, "plugin.secret.read", p, k, meta)
            .await?;
        Ok(PluginSecretResolution::new(k.into(), scope, plaintext))
    }

    pub async fn lock_acquire(
        &self,
        space: SpaceId,
        plugin: &str,
        key: &str,
        ttl: i64,
        owner: Option<&str>,
    ) -> Result<PluginLockAcquireResult, AppError> {
        let p = req_len(plugin, "plugin_id", 128)?;
        let k = req_len(key, "lock_key", MAX_PLUGIN_LOCK_KEY_LEN)?;
        let tok = owner
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let q = "INSERT INTO plugin_locks (lock_key, plugin_id, space_id, owner_token, expires_at) \
                 VALUES ($1, $2, $3, $4, now() + ($5::bigint * interval '1 second')) \
                 ON CONFLICT (lock_key) DO UPDATE SET owner_token = EXCLUDED.owner_token, expires_at = EXCLUDED.expires_at \
                 WHERE plugin_locks.expires_at <= now() \
                    OR (plugin_locks.plugin_id = EXCLUDED.plugin_id AND plugin_locks.space_id = EXCLUDED.space_id AND plugin_locks.owner_token = EXCLUDED.owner_token) \
                 RETURNING owner_token, expires_at";
        let row: Option<(String, DateTime<Utc>)> = sqlx::query_as(q)
            .bind(scoped_lock_key(p, space, k))
            .bind(p)
            .bind(space.as_uuid())
            .bind(&tok)
            .bind(clamp_lock_ttl(ttl))
            .fetch_optional(self.db.pool())
            .await
            .map_err(db_err)?;
        Ok(match row {
            Some((t, exp)) => PluginLockAcquireResult {
                acquired: true,
                lock_key: k.into(),
                owner_token: Some(t),
                expires_at: Some(exp),
            },
            None => PluginLockAcquireResult {
                acquired: false,
                lock_key: k.into(),
                owner_token: None,
                expires_at: None,
            },
        })
    }

    pub async fn lock_renew(
        &self,
        space: SpaceId,
        plugin: &str,
        key: &str,
        owner: &str,
        ttl: i64,
    ) -> Result<PluginLockLease, AppError> {
        let p = req_len(plugin, "plugin_id", 128)?;
        let k = req_len(key, "lock_key", MAX_PLUGIN_LOCK_KEY_LEN)?;
        let o = req_len(owner, "owner_token", 128)?;
        let q = "UPDATE plugin_locks SET expires_at = now() + ($4::bigint * interval '1 second') \
                 WHERE lock_key = $1 AND plugin_id = $2 AND space_id = $3 AND owner_token = $5 AND expires_at > now() \
                 RETURNING expires_at";
        let exp: Option<DateTime<Utc>> = sqlx::query_scalar(q)
            .bind(scoped_lock_key(p, space, k))
            .bind(p)
            .bind(space.as_uuid())
            .bind(clamp_lock_ttl(ttl))
            .bind(o)
            .fetch_optional(self.db.pool())
            .await
            .map_err(db_err)?;
        let expires_at =
            exp.ok_or_else(|| AppError::Conflict(format!("lock '{k}' expired or not owned")))?;
        Ok(PluginLockLease {
            lock_key: k.into(),
            owner_token: o.into(),
            expires_at,
        })
    }

    pub async fn lock_release(
        &self,
        space: SpaceId,
        plugin: &str,
        key: &str,
        owner: &str,
    ) -> Result<bool, AppError> {
        let p = req_len(plugin, "plugin_id", 128)?;
        let k = req_len(key, "lock_key", MAX_PLUGIN_LOCK_KEY_LEN)?;
        let o = req_len(owner, "owner_token", 128)?;
        let q = "DELETE FROM plugin_locks WHERE lock_key = $1 AND plugin_id = $2 AND space_id = $3 AND owner_token = $4";
        let res = sqlx::query(q)
            .bind(scoped_lock_key(p, space, k))
            .bind(p)
            .bind(space.as_uuid())
            .bind(o)
            .execute(self.db.pool())
            .await
            .map_err(db_err)?;
        Ok(res.rows_affected() > 0)
    }

    #[allow(clippy::too_many_arguments)]
    async fn secret_audit(
        &self,
        org: OrgId,
        space: Option<SpaceId>,
        actor: Option<UserId>,
        action: &str,
        plugin: &str,
        key: &str,
        extra: Value,
    ) -> Result<(), AppError> {
        let target = format!("{plugin}:{key}");
        let detail = json!({ "plugin_id": plugin, "secret_key": key, "meta": extra });
        self.audit
            .record(
                org,
                space,
                actor,
                action,
                "plugin_secret_binding",
                Some(&target),
                detail,
                None,
            )
            .await?;
        Ok(())
    }
}

#[must_use]
pub fn is_secret_key_declared(declared: &[String], key: &str) -> bool {
    let n = key.trim();
    !n.is_empty() && declared.iter().any(|k| k.trim() == n)
}

#[must_use]
pub fn scoped_lock_key(plugin_id: &str, space_id: SpaceId, key: &str) -> String {
    format!("{}:{}:{}", plugin_id.trim(), space_id, key.trim())
}

#[must_use]
pub fn clamp_lock_ttl(ttl_secs: i64) -> i64 {
    ttl_secs.clamp(1, MAX_PLUGIN_LOCK_TTL_SECS)
}

pub fn validate_kv_value_size(value: &Value) -> Result<(), AppError> {
    let bytes = serde_json::to_vec(value).map_err(|e| AppError::BadRequest(e.to_string()))?;
    if bytes.len() > MAX_PLUGIN_KV_VALUE_BYTES {
        return Err(AppError::BadRequest(format!(
            "KV value exceeds {MAX_PLUGIN_KV_VALUE_BYTES} bytes"
        )));
    }
    Ok(())
}

#[must_use]
pub fn escape_like_prefix(prefix: &str) -> String {
    let mut out = String::with_capacity(prefix.len() + 4);
    for ch in prefix.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

fn to_kv((key, value, updated_at): (String, Value, DateTime<Utc>)) -> PluginKvEntry {
    PluginKvEntry {
        key,
        value,
        updated_at,
    }
}
fn req_len<'a>(raw: &'a str, label: &str, max: usize) -> Result<&'a str, AppError> {
    let t = raw.trim();
    if t.is_empty() || t.len() > max {
        return Err(AppError::BadRequest(format!(
            "{label} must be 1..={max} bytes"
        )));
    }
    Ok(t)
}
fn db_err(err: sqlx::Error) -> AppError {
    AppError::Internal(format!("plugin host DB error: {err}"))
}

#[cfg(test)]
#[path = "plugin_host_test.rs"]
mod tests;
