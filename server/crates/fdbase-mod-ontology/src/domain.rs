//! Domain validators, bounds, and service output types for `fdbase-mod-ontology`.

use std::collections::HashSet;

use fdbase_proto::{
    AppError, ApprovalRiskLevel, OntologyActionRunSummary, OntologyObjectSummary, OntologyOspRule,
    OntologyPropertySpec,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const DEFAULT_QUERY_LIMIT: usize = 50;
pub const MAX_QUERY_LIMIT: usize = 200;
pub const DEFAULT_SEARCH_LIMIT: usize = 20;
pub const MAX_SEARCH_LIMIT: usize = 100;
pub const MAX_DISPLAY_NAME_CHARS: usize = 120;
pub const MAX_DESCRIPTION_CHARS: usize = 4_000;
pub const MAX_EXTERNAL_KEY_CHARS: usize = 128;
pub const MAX_TITLE_CHARS: usize = 240;
pub const MAX_PROPERTIES: usize = 128;
pub const MAX_ROLES: usize = 32;

const VALID_CARDINALITIES: [&str; 4] = ["one_to_one", "one_to_many", "many_to_one", "many_to_many"];

/// Global search hit for an ontology object after OSP and PSP enforcement.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OntologySearchHit {
    pub object: OntologyObjectSummary,
    pub snippet: String,
    pub score: u32,
}

/// Dispatch outcome when requesting execution of a kinetic ontology action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum OntologyActionDispatch {
    NeedsApproval {
        run: OntologyActionRunSummary,
        title: String,
        summary: String,
        risk_level: ApprovalRiskLevel,
        payload_json: serde_json::Value,
    },
    Completed(OntologyActionRunSummary),
}

/// Validates an Ontology `api_name` against `^[a-z][a-z0-9_]{1,63}$`.
pub fn validate_api_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 2 || bytes.len() > 64 {
        return Err(AppError::BadRequest(
            "api_name must be 2 to 64 ASCII characters matching [a-z][a-z0-9_]{1,63}".into(),
        ));
    }
    if !bytes[0].is_ascii_lowercase() {
        return Err(AppError::BadRequest(
            "api_name must start with a lowercase ASCII letter [a-z]".into(),
        ));
    }
    if !bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    {
        return Err(AppError::BadRequest(
            "api_name may only contain lowercase ASCII letters, digits, and underscores".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates a property key or field name against `^[a-z][a-z0-9_]{0,63}$`.
pub fn validate_field_key(raw: &str, label: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return Err(AppError::BadRequest(format!(
            "{label} must be 1 to 64 ASCII characters"
        )));
    }
    if !bytes[0].is_ascii_lowercase() {
        return Err(AppError::BadRequest(format!(
            "{label} must start with a lowercase ASCII letter"
        )));
    }
    if !bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    {
        return Err(AppError::BadRequest(format!(
            "{label} may only contain lowercase ASCII letters, digits, and underscores"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates a human-readable display name.
pub fn validate_display_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "display_name must not be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_DISPLAY_NAME_CHARS {
        return Err(AppError::BadRequest(format!(
            "display_name exceeds {MAX_DISPLAY_NAME_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates a title for an ontology object instance.
pub fn validate_title(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("title must not be empty".into()));
    }
    if trimmed.chars().count() > MAX_TITLE_CHARS {
        return Err(AppError::BadRequest(format!(
            "title exceeds {MAX_TITLE_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates an optional or empty description string.
pub fn validate_description(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_DESCRIPTION_CHARS {
        return Err(AppError::BadRequest(format!(
            "description exceeds {MAX_DESCRIPTION_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates `primary_key_field`, defaulting to `"id"`.
pub fn validate_primary_key_field(raw: Option<&str>) -> Result<String, AppError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(value) => validate_field_key(value, "primary_key_field"),
        None => Ok("id".to_string()),
    }
}

/// Normalizes a list of role labels (trim, lowercase, dedup, bounded).
pub fn normalize_role_list(roles: Vec<String>) -> Result<Vec<String>, AppError> {
    if roles.len() > MAX_ROLES {
        return Err(AppError::BadRequest(format!(
            "role list exceeds maximum of {MAX_ROLES} entries"
        )));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(roles.len());
    for role in roles {
        let normalized = role.trim().to_ascii_lowercase();
        if normalized.is_empty() {
            continue;
        }
        if seen.insert(normalized.clone()) {
            out.push(normalized);
        }
    }
    Ok(out)
}

/// Validates and normalizes `OntologyPropertySpec` definitions on an Object Type.
pub fn validate_property_specs(
    specs: Vec<OntologyPropertySpec>,
) -> Result<Vec<OntologyPropertySpec>, AppError> {
    if specs.len() > MAX_PROPERTIES {
        return Err(AppError::BadRequest(format!(
            "properties exceed maximum of {MAX_PROPERTIES} definitions"
        )));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(specs.len());
    for mut spec in specs {
        spec.key = validate_field_key(&spec.key, "property key")?;
        if !seen.insert(spec.key.clone()) {
            return Err(AppError::BadRequest(format!(
                "duplicate property key '{}'",
                spec.key
            )));
        }
        spec.name = validate_display_name(&spec.name)?;
        let prop_type = spec.prop_type.trim().to_ascii_lowercase();
        if prop_type.is_empty() || prop_type.len() > 32 {
            return Err(AppError::BadRequest(format!(
                "invalid prop_type for property '{}'",
                spec.key
            )));
        }
        spec.prop_type = prop_type;
        if let Some(mut psp) = spec.psp {
            psp.allowed_roles = normalize_role_list(psp.allowed_roles)?;
            if let Some(replacement) = psp.mask_replacement {
                let trimmed = replacement.trim();
                psp.mask_replacement = if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                };
            }
            spec.psp = Some(psp);
        }
        out.push(spec);
    }
    Ok(out)
}

/// Validates and normalizes an `OntologyOspRule`.
pub fn validate_osp_rule(mut rule: OntologyOspRule) -> Result<OntologyOspRule, AppError> {
    rule.allowed_roles = normalize_role_list(rule.allowed_roles)?;
    rule.restrict_to_owner_for_roles = normalize_role_list(rule.restrict_to_owner_for_roles)?;
    rule.owner_field = match rule.owner_field {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(validate_field_key(trimmed, "owner_field")?)
            }
        }
        None => None,
    };
    Ok(rule)
}

/// Validates link type cardinality (`one_to_one`, `one_to_many`, `many_to_one`, `many_to_many`).
pub fn validate_cardinality(raw: Option<&str>) -> Result<String, AppError> {
    let val = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("many_to_many")
        .to_ascii_lowercase();
    if !VALID_CARDINALITIES.contains(&val.as_str()) {
        return Err(AppError::BadRequest(format!(
            "invalid cardinality '{val}'; expected one of: one_to_one, one_to_many, many_to_one, many_to_many"
        )));
    }
    Ok(val)
}

/// Validates or generates an `external_key` for an ontology object instance.
pub fn validate_or_generate_external_key(raw: Option<&str>) -> Result<String, AppError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(key) => {
            if key.chars().count() > MAX_EXTERNAL_KEY_CHARS {
                return Err(AppError::BadRequest(format!(
                    "external_key exceeds {MAX_EXTERNAL_KEY_CHARS} characters"
                )));
            }
            if key.chars().any(char::is_control) {
                return Err(AppError::BadRequest(
                    "external_key must not contain control characters".into(),
                ));
            }
            Ok(key.to_string())
        }
        None => Ok(format!("obj-{}", Uuid::new_v4().simple())),
    }
}

/// Ensures a JSON payload is a JSON object (`{...}`).
pub fn validate_json_object(
    value: serde_json::Value,
    field: &str,
) -> Result<serde_json::Value, AppError> {
    if !value.is_object() {
        return Err(AppError::BadRequest(format!(
            "{field} must be a JSON object"
        )));
    }
    Ok(value)
}

/// Validates object properties against the ObjectType schema (required fields check).
pub fn validate_object_properties(
    specs: &[OntologyPropertySpec],
    properties: &serde_json::Value,
    check_required: bool,
) -> Result<(), AppError> {
    let Some(map) = properties.as_object() else {
        return Err(AppError::BadRequest(
            "properties must be a JSON object".into(),
        ));
    };
    if check_required {
        for spec in specs {
            if spec.required {
                match map.get(&spec.key) {
                    None | Some(serde_json::Value::Null) => {
                        return Err(AppError::BadRequest(format!(
                            "missing required property '{}'",
                            spec.key
                        )));
                    }
                    Some(serde_json::Value::String(s)) if s.trim().is_empty() => {
                        return Err(AppError::BadRequest(format!(
                            "required property '{}' must not be empty",
                            spec.key
                        )));
                    }
                    Some(_) => {}
                }
            }
        }
    }
    Ok(())
}

/// Validates `allowed_patch_fields` on a Kinetic ActionType.
pub fn validate_patch_fields(fields: Vec<String>) -> Result<Vec<String>, AppError> {
    if fields.len() > MAX_PROPERTIES {
        return Err(AppError::BadRequest(format!(
            "allowed_patch_fields exceeds maximum of {MAX_PROPERTIES} entries"
        )));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(fields.len());
    for raw in fields {
        let key = validate_field_key(&raw, "allowed_patch_fields entry")?;
        if seen.insert(key.clone()) {
            out.push(key);
        }
    }
    Ok(out)
}

/// Validates kinetic action `params_json` against `allowed_patch_fields`.
pub fn validate_action_params(
    params: &serde_json::Value,
    allowed_patch_fields: &[String],
) -> Result<(), AppError> {
    let Some(map) = params.as_object() else {
        return Err(AppError::BadRequest(
            "params_json must be a JSON object".into(),
        ));
    };
    if !allowed_patch_fields.is_empty() {
        for key in map.keys() {
            if !allowed_patch_fields.iter().any(|allowed| allowed == key) {
                return Err(AppError::BadRequest(format!(
                    "action parameter '{key}' is not in allowed_patch_fields"
                )));
            }
        }
    }
    Ok(())
}

/// Clamps query limit to `1..=MAX_QUERY_LIMIT`.
#[must_use]
pub fn normalize_query_limit(limit: Option<usize>) -> usize {
    limit
        .unwrap_or(DEFAULT_QUERY_LIMIT)
        .clamp(1, MAX_QUERY_LIMIT)
}

/// Clamps global search limit to `1..=MAX_SEARCH_LIMIT`.
#[must_use]
pub fn normalize_search_limit(limit: usize) -> usize {
    let eff = if limit == 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        limit
    };
    eff.clamp(1, MAX_SEARCH_LIMIT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_name_validation_enforces_snake_case_bounds() {
        assert_eq!(
            validate_api_name("customer_deal").ok().as_deref(),
            Some("customer_deal")
        );
        assert_eq!(validate_api_name("a1").ok().as_deref(), Some("a1"));
        assert!(validate_api_name("a").is_err());
        assert!(validate_api_name("CustomerDeal").is_err());
        assert!(validate_api_name("1deal").is_err());
        assert!(validate_api_name("deal-name").is_err());
    }

    #[test]
    fn cardinality_and_action_params_validation() {
        assert_eq!(
            validate_cardinality(None).ok().as_deref(),
            Some("many_to_many")
        );
        assert_eq!(
            validate_cardinality(Some("one_to_many")).ok().as_deref(),
            Some("one_to_many")
        );
        assert!(validate_cardinality(Some("invalid")).is_err());

        let allowed = vec!["stage".to_string(), "discount_pct".to_string()];
        assert!(validate_action_params(&serde_json::json!({"stage": "won"}), &allowed).is_ok());
        assert!(validate_action_params(&serde_json::json!({"cost_floor": 1}), &allowed).is_err());
    }
}
