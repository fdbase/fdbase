//! Pure validation, cycle-detection, and PG17 row mapping helpers for `core.workspace`.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use fdbase_proto::dto::workspace::WorkspaceNode;
use fdbase_proto::{AppError, OrgId, SpaceId, UserId, WorkspaceNodeId};
use sqlx::Row;
use uuid::Uuid;

pub(crate) const DEFAULT_POSITION_STEP: f64 = 1000.0;
pub(crate) const DEFAULT_COVER_POSITION: f64 = 0.5;
pub(crate) const MAX_PROVIDER_PLUGIN_LEN: usize = 128;
pub(crate) const MAX_NODE_KIND_LEN: usize = 64;
pub(crate) const MAX_TARGET_URI_LEN: usize = 512;
const MAX_TITLE_CACHE_LEN: usize = 512;
const MAX_ICON_LEN: usize = 128;
const MAX_COVER_URL_LEN: usize = 2048;
const MAX_COVER_TOKEN_LEN: usize = 128;

/// Validates that no node in `parent_map` participates in a parent-pointer cycle.
pub(crate) fn ensure_acyclic(
    parent_map: &HashMap<WorkspaceNodeId, Option<WorkspaceNodeId>>,
) -> Result<(), AppError> {
    let mut verified_safe: HashSet<WorkspaceNodeId> = HashSet::with_capacity(parent_map.len());
    for &start in parent_map.keys() {
        if verified_safe.contains(&start) {
            continue;
        }
        let mut path: Vec<WorkspaceNodeId> = Vec::new();
        let mut in_path: HashSet<WorkspaceNodeId> = HashSet::new();
        let mut cursor = Some(start);
        while let Some(curr) = cursor {
            if verified_safe.contains(&curr) {
                break;
            }
            if !in_path.insert(curr) {
                return Err(AppError::BadRequest(format!(
                    "workspace node hierarchy cycle detected involving '{curr}'"
                )));
            }
            path.push(curr);
            cursor = parent_map.get(&curr).copied().flatten();
        }
        for node in path {
            verified_safe.insert(node);
        }
    }
    Ok(())
}

pub(crate) fn validate_non_empty_field(
    field: &'static str,
    raw: &str,
    max_len: usize,
) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(format!("{field} must not be empty")));
    }
    if trimmed.len() > max_len {
        return Err(AppError::BadRequest(format!(
            "{field} must not exceed {max_len} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn validate_title_cache(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.len() > MAX_TITLE_CACHE_LEN {
        return Err(AppError::BadRequest(format!(
            "title_cache must not exceed {MAX_TITLE_CACHE_LEN} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

/// Trims and UTF-8-safely truncates a title to `MAX_TITLE_CACHE_LEN` bytes for `title_cache` sync.
pub(crate) fn truncate_title_cache(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() <= MAX_TITLE_CACHE_LEN {
        return trimmed.to_string();
    }
    let mut end = MAX_TITLE_CACHE_LEN;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    trimmed[..end].to_string()
}

pub(crate) fn validate_optional_icon(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(icon) if icon.len() > MAX_ICON_LEN => Err(AppError::BadRequest(format!(
            "icon must not exceed {MAX_ICON_LEN} bytes"
        ))),
        Some(icon) => Ok(Some(icon.to_string())),
        None => Ok(None),
    }
}

pub(crate) fn validate_optional_cover_url(raw: Option<&str>) -> Result<Option<String>, AppError> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.len() > MAX_COVER_URL_LEN {
        return Err(AppError::BadRequest(format!(
            "cover_url must not exceed {MAX_COVER_URL_LEN} bytes"
        )));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(AppError::BadRequest(
            "cover_url must not contain whitespace or control characters".into(),
        ));
    }

    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower
        .strip_prefix("preset:")
        .or_else(|| lower.strip_prefix("gradient:"))
    {
        if rest.is_empty()
            || rest.len() > MAX_COVER_TOKEN_LEN
            || !rest
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return Err(AppError::BadRequest(
                "preset/gradient cover_url id must be 1..=128 ASCII [a-z0-9._-] characters".into(),
            ));
        }
        return Ok(Some(trimmed.to_string()));
    }

    if let Some(rest) = lower.strip_prefix("fdb://") {
        if rest.is_empty() || rest.starts_with('/') {
            return Err(AppError::BadRequest(
                "invalid fdb:// cover_url: missing resource host/path".into(),
            ));
        }
        return Ok(Some(trimmed.to_string()));
    }

    if lower.starts_with("https://") {
        let parsed = url::Url::parse(trimmed)
            .map_err(|_| AppError::BadRequest(format!("invalid https cover_url '{trimmed}'")))?;
        if parsed.scheme() != "https" || parsed.host_str().is_none_or(str::is_empty) {
            return Err(AppError::BadRequest(
                "https cover_url must include a valid host".into(),
            ));
        }
        return Ok(Some(trimmed.to_string()));
    }

    Err(AppError::BadRequest(
        "cover_url must use preset:<id>, gradient:<id>, fdb://, or https:// scheme".into(),
    ))
}

pub(crate) fn validate_cover_position(pos: f64) -> Result<f64, AppError> {
    if !pos.is_finite() || !(0.0..=1.0).contains(&pos) {
        return Err(AppError::BadRequest(
            "cover_position must be a finite number between 0.0 and 1.0".into(),
        ));
    }
    Ok(pos)
}

pub(crate) fn validate_position(pos: f64) -> Result<(), AppError> {
    if !pos.is_finite() {
        return Err(AppError::BadRequest(
            "position must be a finite floating-point number".into(),
        ));
    }
    Ok(())
}

pub(crate) fn row_to_workspace_node(row: sqlx::postgres::PgRow) -> Result<WorkspaceNode, AppError> {
    let id = WorkspaceNodeId::from_uuid(row.try_get::<Uuid, _>("id").map_err(map_col_err("id"))?);
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_col_err("org_id"))?,
    );
    let space_id = SpaceId::from_uuid(
        row.try_get::<Uuid, _>("space_id")
            .map_err(map_col_err("space_id"))?,
    );
    let parent_id = row
        .try_get::<Option<Uuid>, _>("parent_id")
        .map_err(map_col_err("parent_id"))?
        .map(WorkspaceNodeId::from_uuid);
    let position: f64 = row.try_get("position").map_err(map_col_err("position"))?;
    let provider_plugin: String = row
        .try_get("provider_plugin")
        .map_err(map_col_err("provider_plugin"))?;
    let node_kind: String = row.try_get("node_kind").map_err(map_col_err("node_kind"))?;
    let target_uri: String = row
        .try_get("target_uri")
        .map_err(map_col_err("target_uri"))?;
    let title_cache: String = row
        .try_get("title_cache")
        .map_err(map_col_err("title_cache"))?;
    let icon: Option<String> = row.try_get("icon").map_err(map_col_err("icon"))?;
    let cover_url: Option<String> = row.try_get("cover_url").map_err(map_col_err("cover_url"))?;
    let cover_position: f64 = row
        .try_get("cover_position")
        .map_err(map_col_err("cover_position"))?;
    let is_pinned: bool = row.try_get("is_pinned").map_err(map_col_err("is_pinned"))?;
    let archived_at: Option<DateTime<Utc>> = row
        .try_get("archived_at")
        .map_err(map_col_err("archived_at"))?;
    let created_by = row
        .try_get::<Option<Uuid>, _>("created_by")
        .map_err(map_col_err("created_by"))?
        .map(UserId::from_uuid);
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(map_col_err("updated_at"))?;

    Ok(WorkspaceNode {
        id,
        org_id,
        space_id,
        parent_id,
        position,
        provider_plugin,
        node_kind,
        target_uri,
        title_cache,
        icon,
        cover_url,
        cover_position,
        is_pinned,
        archived_at,
        created_by,
        created_at,
        updated_at,
    })
}

pub(crate) fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23505")
}

pub(crate) fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading workspace_nodes.{col}: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_acyclic_accepts_tree_and_rejects_cycles() {
        let a = WorkspaceNodeId::new();
        let b = WorkspaceNodeId::new();
        let c = WorkspaceNodeId::new();

        let valid = HashMap::from([(a, None), (b, Some(a)), (c, Some(b))]);
        assert!(ensure_acyclic(&valid).is_ok());

        let self_loop = HashMap::from([(a, Some(a))]);
        assert!(matches!(
            ensure_acyclic(&self_loop),
            Err(AppError::BadRequest(_))
        ));

        let cycle = HashMap::from([(a, Some(c)), (b, Some(a)), (c, Some(b))]);
        assert!(matches!(
            ensure_acyclic(&cycle),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn validate_position_rejects_non_finite_values() {
        assert!(validate_position(0.0).is_ok());
        assert!(validate_position(123.5).is_ok());
        assert!(validate_position(f64::NAN).is_err());
        assert!(validate_position(f64::INFINITY).is_err());
        assert!(validate_position(f64::NEG_INFINITY).is_err());
    }

    #[test]
    fn validate_cover_url_allows_safe_schemes_and_blocks_dangerous_protocols() {
        assert_eq!(validate_optional_cover_url(None).ok(), Some(None));
        assert_eq!(validate_optional_cover_url(Some("")).ok(), Some(None));
        assert_eq!(validate_optional_cover_url(Some("   ")).ok(), Some(None));
        assert_eq!(
            validate_optional_cover_url(Some("preset:dusk")).ok(),
            Some(Some("preset:dusk".to_string()))
        );
        assert_eq!(
            validate_optional_cover_url(Some("gradient:aurora_01")).ok(),
            Some(Some("gradient:aurora_01".to_string()))
        );
        assert_eq!(
            validate_optional_cover_url(Some("fdb://space-1/file/img-42")).ok(),
            Some(Some("fdb://space-1/file/img-42".to_string()))
        );
        assert_eq!(
            validate_optional_cover_url(Some("https://cdn.example.com/covers/hero.webp")).ok(),
            Some(Some("https://cdn.example.com/covers/hero.webp".to_string()))
        );

        for invalid in [
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "data:image/svg+xml,<svg/>",
            "http://insecure.example.com/a.png",
            "file:///etc/passwd",
            "preset:",
            "preset:bad/path",
            "gradient:",
            "fdb://",
            "fdb:///missing-host",
            "https://example.com/has space.png",
            "https://example.com/line\nbreak.png",
        ] {
            assert!(
                matches!(
                    validate_optional_cover_url(Some(invalid)),
                    Err(AppError::BadRequest(_))
                ),
                "expected cover_url '{invalid}' to be rejected"
            );
        }
    }

    #[test]
    fn validate_cover_position_enforces_unit_interval() {
        assert_eq!(validate_cover_position(0.0).ok(), Some(0.0));
        assert_eq!(validate_cover_position(0.5).ok(), Some(0.5));
        assert_eq!(validate_cover_position(1.0).ok(), Some(1.0));
        for bad in [-0.001, 1.001, -1.0, 2.0, f64::NAN, f64::INFINITY] {
            assert!(
                matches!(validate_cover_position(bad), Err(AppError::BadRequest(_))),
                "expected cover_position {bad} to be rejected"
            );
        }
    }
}
