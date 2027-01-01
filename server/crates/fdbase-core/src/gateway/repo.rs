//! PostgreSQL persistence queries and row mappers for `llm_providers`, `llm_usage_ledger`,
//! and `gateway_provider_cooldowns`.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::gateway::{
    DailyUsageBreakdown, ModelConfigOverlay, ModelUsageBreakdown, ProviderSummary,
    ProviderUsageBreakdown, UsageSummary,
};
use fdbase_proto::{AppError, OrgId, ProviderId, ProviderKind, SecretId, SpaceId, UserId};
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use super::fallback::{
    CooldownReason, FallbackChainEntry, ProviderCooldownState, parse_fallback_chain_json,
};

#[derive(Clone)]
pub(super) struct ProviderRow {
    pub(super) summary: ProviderSummary,
    pub(super) secret_id: Option<SecretId>,
}

pub(super) struct InsertProviderParams<'a> {
    pub(super) provider_id: ProviderId,
    pub(super) org_id: OrgId,
    pub(super) name: &'a str,
    pub(super) kind: ProviderKind,
    pub(super) base_url: &'a str,
    pub(super) default_model: &'a str,
    pub(super) models_json: &'a Value,
    pub(super) secret_id: Option<SecretId>,
    pub(super) is_default: bool,
    pub(super) enabled: bool,
    pub(super) extra_headers_json: &'a Value,
    pub(super) model_configs_json: &'a Value,
    pub(super) sort_order: i32,
}

pub(super) struct UpdateProviderParams<'a> {
    pub(super) provider_id: ProviderId,
    pub(super) org_id: OrgId,
    pub(super) name: &'a str,
    pub(super) kind: ProviderKind,
    pub(super) base_url: &'a str,
    pub(super) default_model: &'a str,
    pub(super) models_json: &'a Value,
    pub(super) secret_id: Option<SecretId>,
    pub(super) is_default: bool,
    pub(super) enabled: bool,
    pub(super) extra_headers_json: &'a Value,
    pub(super) model_configs_json: &'a Value,
    pub(super) sort_order: i32,
}

pub(super) struct UsageLedgerEntry<'a> {
    pub(super) org_id: OrgId,
    pub(super) space_id: Option<SpaceId>,
    pub(super) user_id: Option<UserId>,
    pub(super) provider_id: Option<ProviderId>,
    pub(super) model: &'a str,
    pub(super) prompt_tokens: i32,
    pub(super) completion_tokens: i32,
    pub(super) cache_read_tokens: i32,
    pub(super) cache_write_5m_tokens: i32,
    pub(super) cache_write_1h_tokens: i32,
    pub(super) fallback_from_provider_id: Option<ProviderId>,
    pub(super) latency_ms: i32,
    pub(super) status: &'a str,
    pub(super) error_code: Option<&'a str>,
    pub(super) attempts: i32,
}

const PROVIDER_SELECT_COLS: &str = "id, org_id, name, kind, base_url, default_model, models_json, secret_id, is_default, enabled, extra_headers_json, model_configs_json, sort_order, created_at, updated_at";

pub(super) async fn list_providers(
    db: &DbPool,
    org_id: OrgId,
) -> Result<Vec<ProviderSummary>, AppError> {
    let sql = format!(
        "SELECT {PROVIDER_SELECT_COLS} FROM llm_providers WHERE org_id = $1 ORDER BY is_default DESC, sort_order ASC, created_at ASC"
    );
    let rows = sqlx::query(&sql)
        .bind(org_id.as_uuid())
        .fetch_all(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list llm_providers: {err}")))?;

    rows.into_iter()
        .map(|r| row_to_provider(r).map(|p| p.summary))
        .collect()
}

pub(super) async fn clear_default_providers(
    db: &DbPool,
    org_id: OrgId,
    exclude_id: Option<ProviderId>,
) -> Result<(), AppError> {
    match exclude_id {
        Some(provider_id) => {
            sqlx::query(
                "UPDATE llm_providers SET is_default = FALSE WHERE org_id = $1 AND id <> $2",
            )
            .bind(org_id.as_uuid())
            .bind(provider_id.as_uuid())
            .execute(db.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed clearing other default providers: {err}"))
            })?;
        }
        None => {
            sqlx::query("UPDATE llm_providers SET is_default = FALSE WHERE org_id = $1")
                .bind(org_id.as_uuid())
                .execute(db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed clearing default provider: {err}"))
                })?;
        }
    }
    Ok(())
}

pub(super) async fn insert_provider(
    db: &DbPool,
    params: InsertProviderParams<'_>,
) -> Result<ProviderSummary, AppError> {
    let sql = format!(
        r#"
        INSERT INTO llm_providers (
            id, org_id, name, kind, base_url, default_model, models_json, secret_id,
            is_default, enabled, extra_headers_json, model_configs_json, sort_order
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        RETURNING {PROVIDER_SELECT_COLS}
        "#
    );
    let row = sqlx::query(&sql)
        .bind(params.provider_id.as_uuid())
        .bind(params.org_id.as_uuid())
        .bind(params.name)
        .bind(params.kind.as_str())
        .bind(params.base_url)
        .bind(params.default_model)
        .bind(params.models_json)
        .bind(params.secret_id.map(|s| s.as_uuid()))
        .bind(params.is_default)
        .bind(params.enabled)
        .bind(params.extra_headers_json)
        .bind(params.model_configs_json)
        .bind(params.sort_order)
        .fetch_one(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to create provider: {err}")))?;

    Ok(row_to_provider(row)?.summary)
}

pub(super) async fn update_provider(
    db: &DbPool,
    params: UpdateProviderParams<'_>,
) -> Result<ProviderSummary, AppError> {
    let sql = format!(
        r#"
        UPDATE llm_providers
        SET name = $1,
            kind = $2,
            base_url = $3,
            default_model = $4,
            models_json = $5,
            secret_id = $6,
            is_default = $7,
            enabled = $8,
            extra_headers_json = $9,
            model_configs_json = $10,
            sort_order = $11,
            updated_at = now()
        WHERE id = $12 AND org_id = $13
        RETURNING {PROVIDER_SELECT_COLS}
        "#
    );
    let row = sqlx::query(&sql)
        .bind(params.name)
        .bind(params.kind.as_str())
        .bind(params.base_url)
        .bind(params.default_model)
        .bind(params.models_json)
        .bind(params.secret_id.map(|s| s.as_uuid()))
        .bind(params.is_default)
        .bind(params.enabled)
        .bind(params.extra_headers_json)
        .bind(params.model_configs_json)
        .bind(params.sort_order)
        .bind(params.provider_id.as_uuid())
        .bind(params.org_id.as_uuid())
        .fetch_one(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to update provider: {err}")))?;

    Ok(row_to_provider(row)?.summary)
}

pub(super) async fn delete_provider(
    db: &DbPool,
    org_id: OrgId,
    provider_id: ProviderId,
) -> Result<(), AppError> {
    sqlx::query("DELETE FROM llm_providers WHERE id = $1 AND org_id = $2")
        .bind(provider_id.as_uuid())
        .bind(org_id.as_uuid())
        .execute(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to delete provider: {err}")))?;
    Ok(())
}

pub(super) async fn load_provider(
    db: &DbPool,
    org_id: OrgId,
    provider_id: ProviderId,
) -> Result<ProviderRow, AppError> {
    let sql =
        format!("SELECT {PROVIDER_SELECT_COLS} FROM llm_providers WHERE id = $1 AND org_id = $2");
    let row = sqlx::query(&sql)
        .bind(provider_id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading provider: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("provider '{provider_id}' not found")))?;

    row_to_provider(row)
}

pub(super) async fn find_default_enabled_provider(
    db: &DbPool,
    org_id: OrgId,
) -> Result<Option<ProviderRow>, AppError> {
    let sql = format!(
        "SELECT {PROVIDER_SELECT_COLS} FROM llm_providers WHERE org_id = $1 AND enabled = TRUE ORDER BY is_default DESC, sort_order ASC, created_at ASC LIMIT 1"
    );
    let row = sqlx::query(&sql)
        .bind(org_id.as_uuid())
        .fetch_optional(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed resolving default provider: {err}")))?;

    match row {
        Some(r) => Ok(Some(row_to_provider(r)?)),
        None => Ok(None),
    }
}

pub(super) async fn query_usage_summary(
    db: &DbPool,
    org_id: OrgId,
    days: i32,
) -> Result<UsageSummary, AppError> {
    let clamped_days = days.clamp(1, 365);

    let model_rows = sqlx::query(
        r#"
        SELECT
            model,
            COUNT(*)::bigint AS requests,
            COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens
        FROM llm_usage_ledger
        WHERE org_id = $1
          AND created_at >= now() - make_interval(days => $2)
        GROUP BY model
        ORDER BY COALESCE(SUM(prompt_tokens + completion_tokens), 0) DESC, model ASC
        "#,
    )
    .bind(org_id.as_uuid())
    .bind(clamped_days)
    .fetch_all(db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed querying usage summary by model: {err}")))?;

    let mut total_requests: i64 = 0;
    let mut total_prompt: i64 = 0;
    let mut total_completion: i64 = 0;
    let mut by_model = Vec::with_capacity(model_rows.len());

    for row in model_rows {
        let model: String = row.try_get("model").map_err(map_col_err("model"))?;
        let requests: i64 = row.try_get("requests").map_err(map_col_err("requests"))?;
        let prompt_tokens: i64 = row
            .try_get("prompt_tokens")
            .map_err(map_col_err("prompt_tokens"))?;
        let completion_tokens: i64 = row
            .try_get("completion_tokens")
            .map_err(map_col_err("completion_tokens"))?;

        total_requests += requests;
        total_prompt += prompt_tokens;
        total_completion += completion_tokens;
        by_model.push(ModelUsageBreakdown {
            model,
            requests,
            prompt_tokens,
            completion_tokens,
        });
    }

    let day_rows = sqlx::query(
        r#"
        SELECT
            to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
            COUNT(*)::bigint AS requests,
            COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens
        FROM llm_usage_ledger
        WHERE org_id = $1
          AND created_at >= now() - make_interval(days => $2)
        GROUP BY 1
        ORDER BY 1 ASC
        "#,
    )
    .bind(org_id.as_uuid())
    .bind(clamped_days)
    .fetch_all(db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed querying usage summary by day: {err}")))?;

    let mut by_day = Vec::with_capacity(day_rows.len());
    for row in day_rows {
        let day: String = row.try_get("day").map_err(map_col_err("day"))?;
        let requests: i64 = row.try_get("requests").map_err(map_col_err("requests"))?;
        let prompt_tokens: i64 = row
            .try_get("prompt_tokens")
            .map_err(map_col_err("prompt_tokens"))?;
        let completion_tokens: i64 = row
            .try_get("completion_tokens")
            .map_err(map_col_err("completion_tokens"))?;
        by_day.push(DailyUsageBreakdown {
            day,
            requests,
            prompt_tokens,
            completion_tokens,
        });
    }

    let provider_rows = sqlx::query(
        r#"
        SELECT
            u.provider_id,
            COALESCE(p.name, CASE WHEN u.provider_id IS NULL THEN 'Local Mock' ELSE 'Deleted Provider' END) AS provider_name,
            COUNT(*)::bigint AS requests,
            COALESCE(SUM(u.prompt_tokens), 0)::bigint AS prompt_tokens,
            COALESCE(SUM(u.completion_tokens), 0)::bigint AS completion_tokens
        FROM llm_usage_ledger u
        LEFT JOIN llm_providers p ON p.id = u.provider_id AND p.org_id = u.org_id
        WHERE u.org_id = $1
          AND u.created_at >= now() - make_interval(days => $2)
        GROUP BY u.provider_id, p.name
        ORDER BY COALESCE(SUM(u.prompt_tokens + u.completion_tokens), 0) DESC, provider_name ASC
        "#,
    )
    .bind(org_id.as_uuid())
    .bind(clamped_days)
    .fetch_all(db.pool())
    .await
    .map_err(|err| {
        AppError::Internal(format!("failed querying usage summary by provider: {err}"))
    })?;

    let mut by_provider = Vec::with_capacity(provider_rows.len());
    for row in provider_rows {
        let provider_uuid: Option<Uuid> = row
            .try_get("provider_id")
            .map_err(map_col_err("provider_id"))?;
        let provider_name: String = row
            .try_get("provider_name")
            .map_err(map_col_err("provider_name"))?;
        let requests: i64 = row.try_get("requests").map_err(map_col_err("requests"))?;
        let prompt_tokens: i64 = row
            .try_get("prompt_tokens")
            .map_err(map_col_err("prompt_tokens"))?;
        let completion_tokens: i64 = row
            .try_get("completion_tokens")
            .map_err(map_col_err("completion_tokens"))?;
        by_provider.push(ProviderUsageBreakdown {
            provider_id: provider_uuid.map(ProviderId::from_uuid),
            provider_name,
            requests,
            prompt_tokens,
            completion_tokens,
        });
    }

    Ok(UsageSummary {
        total_requests,
        prompt_tokens: total_prompt,
        completion_tokens: total_completion,
        by_model,
        by_day,
        by_provider,
    })
}

pub(super) async fn list_enabled_provider_rows(
    db: &DbPool,
    org_id: OrgId,
) -> Result<Vec<ProviderRow>, AppError> {
    let sql = format!(
        "SELECT {PROVIDER_SELECT_COLS} FROM llm_providers WHERE org_id = $1 AND enabled = TRUE ORDER BY is_default DESC, sort_order ASC, created_at ASC"
    );
    let rows = sqlx::query(&sql)
        .bind(org_id.as_uuid())
        .fetch_all(db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed listing enabled providers: {err}")))?;

    rows.into_iter().map(row_to_provider).collect()
}

pub(super) async fn load_space_fallback_chain(
    db: &DbPool,
    org_id: OrgId,
    space_id: SpaceId,
) -> Result<Vec<FallbackChainEntry>, AppError> {
    let row = sqlx::query(
        r#"
        SELECT fallback_chain_json
        FROM spaces
        WHERE id = $1 AND org_id = $2
        "#,
    )
    .bind(space_id.as_uuid())
    .bind(org_id.as_uuid())
    .fetch_optional(db.pool())
    .await;

    let Ok(Some(row)) = row else {
        return Ok(Vec::new());
    };
    let val: Value = row
        .try_get("fallback_chain_json")
        .unwrap_or_else(|_| Value::Array(Vec::new()));
    Ok(parse_fallback_chain_json(&val))
}

pub(super) async fn list_active_org_cooldowns(
    db: &DbPool,
    org_id: OrgId,
) -> Result<Vec<ProviderCooldownState>, AppError> {
    let rows = sqlx::query(
        r#"
        SELECT org_id, provider_id, model, reason, escalation_step, anti_flap_multiplier,
               cooldown_until, last_failed_at, last_recovered_at
        FROM gateway_provider_cooldowns
        WHERE org_id = $1 AND cooldown_until > now()
        "#,
    )
    .bind(org_id.as_uuid())
    .fetch_all(db.pool())
    .await;

    let Ok(rows) = rows else {
        return Ok(Vec::new());
    };

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let reason_str: String = row.try_get("reason").unwrap_or_default();
        let Some(reason) = CooldownReason::parse(&reason_str) else {
            continue;
        };
        let Ok(pid) = row.try_get::<Uuid, _>("provider_id") else {
            continue;
        };
        let Ok(model) = row.try_get::<String, _>("model") else {
            continue;
        };
        let Ok(cooldown_until) = row.try_get::<DateTime<Utc>, _>("cooldown_until") else {
            continue;
        };
        let Ok(last_failed_at) = row.try_get::<DateTime<Utc>, _>("last_failed_at") else {
            continue;
        };
        out.push(ProviderCooldownState {
            org_id,
            provider_id: ProviderId::from_uuid(pid),
            model,
            reason,
            escalation_step: row.try_get("escalation_step").unwrap_or(0),
            anti_flap_multiplier: row.try_get("anti_flap_multiplier").unwrap_or(1),
            cooldown_until,
            last_failed_at,
            last_recovered_at: row.try_get("last_recovered_at").ok().flatten(),
        });
    }
    Ok(out)
}

pub(super) async fn upsert_provider_cooldown(
    db: &DbPool,
    state: &ProviderCooldownState,
) -> Result<(), AppError> {
    sqlx::query(
        r#"
        INSERT INTO gateway_provider_cooldowns (
            org_id, provider_id, model, reason, escalation_step, anti_flap_multiplier,
            cooldown_until, last_failed_at, last_recovered_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
        ON CONFLICT (org_id, provider_id, model)
        DO UPDATE SET
            reason = EXCLUDED.reason,
            escalation_step = EXCLUDED.escalation_step,
            anti_flap_multiplier = EXCLUDED.anti_flap_multiplier,
            cooldown_until = EXCLUDED.cooldown_until,
            last_failed_at = EXCLUDED.last_failed_at,
            last_recovered_at = EXCLUDED.last_recovered_at,
            updated_at = now()
        "#,
    )
    .bind(state.org_id.as_uuid())
    .bind(state.provider_id.as_uuid())
    .bind(&state.model)
    .bind(state.reason.as_str())
    .bind(state.escalation_step)
    .bind(state.anti_flap_multiplier)
    .bind(state.cooldown_until)
    .bind(state.last_failed_at)
    .bind(state.last_recovered_at)
    .execute(db.pool())
    .await
    .map_err(|err| {
        AppError::Internal(format!(
            "failed upserting gateway_provider_cooldowns: {err}"
        ))
    })?;
    Ok(())
}

pub(super) async fn record_usage(db: &DbPool, entry: UsageLedgerEntry<'_>) -> Result<(), AppError> {
    sqlx::query(
        r#"
        INSERT INTO llm_usage_ledger (
            org_id, space_id, user_id, provider_id, model, prompt_tokens, completion_tokens,
            cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
            fallback_from_provider_id, latency_ms, status, error_code, attempts
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        "#,
    )
    .bind(entry.org_id.as_uuid())
    .bind(entry.space_id.map(|s| s.as_uuid()))
    .bind(entry.user_id.map(|u| u.as_uuid()))
    .bind(entry.provider_id.map(|p| p.as_uuid()))
    .bind(entry.model)
    .bind(entry.prompt_tokens)
    .bind(entry.completion_tokens)
    .bind(entry.cache_read_tokens)
    .bind(entry.cache_write_5m_tokens)
    .bind(entry.cache_write_1h_tokens)
    .bind(entry.fallback_from_provider_id.map(|p| p.as_uuid()))
    .bind(entry.latency_ms)
    .bind(entry.status)
    .bind(entry.error_code)
    .bind(entry.attempts.max(1))
    .execute(db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed recording llm_usage_ledger: {err}")))?;
    Ok(())
}

fn row_to_provider(row: sqlx::postgres::PgRow) -> Result<ProviderRow, AppError> {
    let id = ProviderId::from_uuid(row.try_get::<Uuid, _>("id").map_err(map_col_err("id"))?);
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_col_err("org_id"))?,
    );
    let name: String = row.try_get("name").map_err(map_col_err("name"))?;
    let kind: ProviderKind = row
        .try_get::<String, _>("kind")
        .map_err(map_col_err("kind"))?
        .parse()?;
    let base_url: String = row.try_get("base_url").map_err(map_col_err("base_url"))?;
    let default_model: String = row
        .try_get("default_model")
        .map_err(map_col_err("default_model"))?;
    let models_json: Value = row
        .try_get("models_json")
        .map_err(map_col_err("models_json"))?;
    let models: Vec<String> = serde_json::from_value(models_json).unwrap_or_default();
    let secret_uuid: Option<Uuid> = row.try_get("secret_id").map_err(map_col_err("secret_id"))?;
    let secret_id = secret_uuid.map(SecretId::from_uuid);
    let is_default: bool = row
        .try_get("is_default")
        .map_err(map_col_err("is_default"))?;
    let enabled: bool = row.try_get("enabled").map_err(map_col_err("enabled"))?;
    let extra_headers_json: Value = row
        .try_get("extra_headers_json")
        .map_err(map_col_err("extra_headers_json"))?;
    let extra_headers: BTreeMap<String, String> =
        serde_json::from_value(extra_headers_json).unwrap_or_default();
    let model_configs_json: Value = row
        .try_get("model_configs_json")
        .map_err(map_col_err("model_configs_json"))?;
    let model_configs: BTreeMap<String, ModelConfigOverlay> =
        serde_json::from_value(model_configs_json).unwrap_or_default();
    let sort_order: i32 = row
        .try_get("sort_order")
        .map_err(map_col_err("sort_order"))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(map_col_err("updated_at"))?;

    Ok(ProviderRow {
        summary: ProviderSummary {
            id,
            org_id,
            name,
            kind,
            base_url,
            default_model,
            models,
            has_api_key: secret_id.is_some(),
            is_default,
            enabled,
            extra_headers,
            model_configs,
            sort_order,
            created_at,
            updated_at,
        },
        secret_id,
    })
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading llm_providers.{col}: {err}"))
}
