//! Official built-in G0 `SKILL.md` memory policy templates and PG17 fallback resolver.

use fdbase_platform::memory::policy::{
    MEMORY_DEFAULT_PERSONAL_SLUG, MEMORY_ENTERPRISE_STRICT_SLUG, builtin_memory_policy_skill,
};
use fdbase_proto::{AppError, OrgId, SpaceId};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

/// Metadata and markdown body for an official built-in G0 `SKILL.md` policy template.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltinSkillTemplate {
    pub slug: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub content_md: &'static str,
    pub triggers: &'static [&'static str],
}

/// Resolves one of the two official built-in G0 memory policy templates by slug.
#[must_use]
pub fn resolve_builtin_memory_policy_skill(slug: &str) -> Option<BuiltinSkillTemplate> {
    let trimmed = slug.trim();
    let content_md = builtin_memory_policy_skill(trimmed)?;
    match trimmed {
        MEMORY_DEFAULT_PERSONAL_SLUG => Some(BuiltinSkillTemplate {
            slug: MEMORY_DEFAULT_PERSONAL_SLUG,
            name: "Memory Default Personal",
            description: "Official G0 personal private Space memory policy (add_only_auto, balanced redaction).",
            content_md,
            triggers: &["memory", "personal", "policy"],
        }),
        MEMORY_ENTERPRISE_STRICT_SLUG => Some(BuiltinSkillTemplate {
            slug: MEMORY_ENTERPRISE_STRICT_SLUG,
            name: "Memory Enterprise Strict",
            description: "Official G0 shared team Space memory policy (hitl_batch, strict redaction, mandatory source_uri).",
            content_md,
            triggers: &["memory", "enterprise", "compliance"],
        }),
        _ => None,
    }
}

/// Lists all official built-in G0 memory policy templates registered in the kernel.
#[must_use]
pub fn builtin_memory_policy_templates() -> Vec<BuiltinSkillTemplate> {
    [MEMORY_DEFAULT_PERSONAL_SLUG, MEMORY_ENTERPRISE_STRICT_SLUG]
        .into_iter()
        .filter_map(resolve_builtin_memory_policy_skill)
        .collect()
}

/// Resolves a Space's `SKILL.md` markdown by `slug`, querying `space_skills` in PG17 first and
/// falling back to the built-in official G0 memory policy templates when no Space override exists.
pub async fn resolve_space_skill_markdown(
    pool: &PgPool,
    org_id: OrgId,
    space_id: SpaceId,
    slug: &str,
) -> Result<Option<String>, AppError> {
    let trimmed = slug.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }

    let db_md: Option<String> = sqlx::query_scalar(
        r#"
        SELECT content_md
        FROM space_skills
        WHERE org_id = $1 AND space_id = $2 AND slug = $3 AND enabled = TRUE
        LIMIT 1
        "#,
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(trimmed)
    .fetch_optional(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed loading space skill '{trimmed}': {err}")))?;

    if db_md.is_some() {
        return Ok(db_md);
    }

    Ok(builtin_memory_policy_skill(trimmed).map(str::to_string))
}

pub(crate) fn deterministic_builtin_skill_id(space_id: SpaceId, slug: &str) -> Uuid {
    let mut hasher = Sha256::new();
    hasher.update(format!("fdbase:builtin-skill:{space_id}:{slug}").as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}
