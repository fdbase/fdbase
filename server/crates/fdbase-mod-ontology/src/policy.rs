//! Zero-Trust OSP (Object Security Policy) and PSP (Property Security Policy) engine.
//!
//! - OSP enforces fail-closed row-level visibility (role allow-lists & owner scoping).
//! - PSP enforces column/field-level hiding, redaction, partial masking, and SHA-256 hashing,
//!   and produces a sanitized `searchable_visible_text` that NEVER contains masked or hidden
//!   raw values (preventing search-oracle exfiltration).

use std::collections::HashMap;

use fdbase_proto::{
    OntologyOspRule, OntologyPropertySpec, OntologyPspMaskKind, OntologyPspRule, Principal, Role,
    SpaceRole, UserId,
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// Result of applying PSP rules to a raw object's `properties_json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PspAppliedProperties {
    pub properties: Value,
    pub masked_fields: Vec<String>,
    pub hidden_fields: Vec<String>,
    pub searchable_visible_text: String,
}

/// Resolves the caller's normalized role labels from `(principal.role, Option<SpaceRole>)`.
#[must_use]
pub fn resolve_role_labels(org_role: Role, space_role: Option<SpaceRole>) -> Vec<&'static str> {
    let mut roles: Vec<&'static str> = Vec::with_capacity(4);
    let mut push_unique = |label: &'static str| {
        if !roles.contains(&label) {
            roles.push(label);
        }
    };

    match org_role {
        Role::Owner => {
            push_unique("owner");
            push_unique("admin");
        }
        Role::Admin => {
            push_unique("admin");
        }
        Role::Member => {}
    }

    match space_role {
        Some(SpaceRole::Admin) => {
            push_unique("space_admin");
            push_unique("admin");
        }
        Some(SpaceRole::Editor) => {
            push_unique("editor");
            push_unique("member");
        }
        Some(SpaceRole::Viewer) => {
            push_unique("viewer");
            push_unique("guest");
        }
        None => {
            if matches!(org_role, Role::Member) {
                push_unique("member");
            }
        }
    }

    roles
}

/// Returns `true` if the caller has Org Owner/Admin or Space Admin clearance.
#[must_use]
pub const fn is_privileged_admin(org_role: Role, space_role: Option<SpaceRole>) -> bool {
    matches!(org_role, Role::Owner | Role::Admin) || matches!(space_role, Some(SpaceRole::Admin))
}

/// Returns `true` if any of `caller_roles` matches any entry in `rule_roles` (case-insensitive).
#[must_use]
pub fn matches_any_role(caller_roles: &[&str], rule_roles: &[String]) -> bool {
    rule_roles.iter().any(|allowed| {
        let trimmed = allowed.trim();
        !trimmed.is_empty() && caller_roles.iter().any(|c| trimmed.eq_ignore_ascii_case(c))
    })
}

/// Evaluates Object Security Policy (OSP) for row-level visibility.
///
/// Fail-closed: returns `false` whenever role allow-lists or owner restrictions deny access.
#[must_use]
pub fn can_view_object(
    principal: &Principal,
    space_role: Option<SpaceRole>,
    osp: &OntologyOspRule,
    owner_user_id: Option<UserId>,
    properties: &Value,
) -> bool {
    let caller_roles = resolve_role_labels(principal.role, space_role);

    if !osp.allowed_roles.is_empty() && !matches_any_role(&caller_roles, &osp.allowed_roles) {
        return false;
    }

    if !osp.restrict_to_owner_for_roles.is_empty()
        && matches_any_role(&caller_roles, &osp.restrict_to_owner_for_roles)
        && !is_privileged_admin(principal.role, space_role)
    {
        if owner_user_id == Some(principal.user_id) {
            return true;
        }
        if let Some(field) = osp
            .owner_field
            .as_deref()
            .map(str::trim)
            .filter(|f| !f.is_empty())
            && let Some(raw_val) = properties.get(field).and_then(Value::as_str)
        {
            let trimmed = raw_val.trim();
            if trimmed.eq_ignore_ascii_case(&principal.user_id.to_string())
                || trimmed.eq_ignore_ascii_case(&principal.email)
            {
                return true;
            }
        }
        return false;
    }

    true
}

/// Returns `true` if `principal` is authorized to view/modify the raw value of a PSP-protected field.
#[must_use]
pub fn can_access_psp_field(
    principal: &Principal,
    space_role: Option<SpaceRole>,
    rule: &OntologyPspRule,
) -> bool {
    if rule.allowed_roles.is_empty() {
        return is_privileged_admin(principal.role, space_role);
    }
    let caller_roles = resolve_role_labels(principal.role, space_role);
    matches_any_role(&caller_roles, &rule.allowed_roles)
}

/// Returns `true` if `principal` is allowed to overwrite property `key` during an object update.
#[must_use]
pub fn can_overwrite_property(
    principal: &Principal,
    space_role: Option<SpaceRole>,
    prop_specs: &[OntologyPropertySpec],
    key: &str,
) -> bool {
    let Some(spec) = prop_specs.iter().find(|s| s.key == key) else {
        return true;
    };
    let Some(rule) = spec.psp.as_ref() else {
        return true;
    };
    can_access_psp_field(principal, space_role, rule)
}

/// Applies Property Security Policy (PSP) masking/hiding to `raw_properties`.
///
/// Masked and hidden raw values are NEVER emitted into `searchable_visible_text`.
#[must_use]
pub fn apply_psp(
    principal: &Principal,
    space_role: Option<SpaceRole>,
    prop_specs: &[OntologyPropertySpec],
    raw_properties: &Value,
) -> PspAppliedProperties {
    let psp_by_key: HashMap<&str, &OntologyPspRule> = prop_specs
        .iter()
        .filter_map(|spec| spec.psp.as_ref().map(|rule| (spec.key.as_str(), rule)))
        .collect();

    let mut out_map = Map::new();
    let mut masked_fields = Vec::new();
    let mut hidden_fields = Vec::new();
    let mut visible_tokens = Vec::new();

    if let Some(raw_map) = raw_properties.as_object() {
        for (key, value) in raw_map {
            if let Some(rule) = psp_by_key.get(key.as_str())
                && !can_access_psp_field(principal, space_role, rule)
            {
                match rule.mask_kind {
                    OntologyPspMaskKind::Hide => {
                        hidden_fields.push(key.clone());
                    }
                    OntologyPspMaskKind::Redact => {
                        let replacement = rule
                            .mask_replacement
                            .clone()
                            .unwrap_or_else(|| "[REDACTED]".to_string());
                        out_map.insert(key.clone(), Value::String(replacement));
                        masked_fields.push(key.clone());
                    }
                    OntologyPspMaskKind::Partial => {
                        out_map.insert(key.clone(), Value::String(mask_partial_value(value)));
                        masked_fields.push(key.clone());
                    }
                    OntologyPspMaskKind::Hash => {
                        out_map.insert(key.clone(), Value::String(hash_value_short(value)));
                        masked_fields.push(key.clone());
                    }
                }
                continue;
            }

            out_map.insert(key.clone(), value.clone());
            collect_visible_text(value, &mut visible_tokens);
        }
    }

    masked_fields.sort();
    hidden_fields.sort();

    PspAppliedProperties {
        properties: Value::Object(out_map),
        masked_fields,
        hidden_fields,
        searchable_visible_text: visible_tokens.join(" "),
    }
}

fn mask_partial_value(value: &Value) -> String {
    let Some(s) = value.as_str() else {
        return "***".to_string();
    };
    let trimmed = s.trim();
    if let Some((local, domain)) = trimmed.split_once('@')
        && !domain.is_empty()
    {
        let first = local
            .chars()
            .next()
            .map_or(String::new(), |c| c.to_string());
        return format!("{first}***@{domain}");
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() >= 8 {
        let prefix: String = chars[..3].iter().collect();
        let suffix: String = chars[chars.len() - 4..].iter().collect();
        format!("{prefix}****{suffix}")
    } else if chars.len() >= 4 {
        let first = chars[0];
        let last = chars[chars.len() - 1];
        format!("{first}***{last}")
    } else {
        "***".to_string()
    }
}

fn hash_value_short(value: &Value) -> String {
    let raw = match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let digest = Sha256::digest(raw.as_bytes());
    let encoded = hex::encode(digest);
    format!("sha256:{}", &encoded[..8])
}

fn collect_visible_text(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Null => {}
        Value::Bool(b) => out.push(b.to_string()),
        Value::Number(n) => out.push(n.to_string()),
        Value::String(s) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_visible_text(item, out);
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                collect_visible_text(v, out);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use fdbase_proto::{OrgId, SessionId};
    use serde_json::json;

    use super::*;

    fn principal_with(role: Role, email: &str) -> Principal {
        Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role,
            email: email.to_string(),
            display_name: email.to_string(),
            session_id: SessionId::new(),
        }
    }

    #[test]
    fn resolve_role_labels_maps_org_and_space_roles() {
        assert_eq!(
            resolve_role_labels(Role::Owner, None),
            vec!["owner", "admin"]
        );
        assert_eq!(
            resolve_role_labels(Role::Member, Some(SpaceRole::Admin)),
            vec!["space_admin", "admin"]
        );
        assert_eq!(
            resolve_role_labels(Role::Member, Some(SpaceRole::Editor)),
            vec!["editor", "member"]
        );
        assert_eq!(
            resolve_role_labels(Role::Member, Some(SpaceRole::Viewer)),
            vec!["viewer", "guest"]
        );
    }

    #[test]
    fn osp_enforces_allowed_roles_and_owner_scoping() {
        let admin = principal_with(Role::Admin, "admin@corp.com");
        let sales_a = principal_with(Role::Member, "sales_a@corp.com");
        let sales_b = principal_with(Role::Member, "sales_b@corp.com");

        let osp = OntologyOspRule {
            allowed_roles: vec!["admin".into(), "editor".into()],
            restrict_to_owner_for_roles: vec!["editor".into(), "viewer".into()],
            owner_field: Some("owner_email".into()),
        };

        let props_a = json!({"owner_email": "sales_a@corp.com"});
        let props_b = json!({"owner_email": "sales_b@corp.com"});

        assert!(can_view_object(
            &admin,
            None,
            &osp,
            Some(sales_b.user_id),
            &props_b
        ));
        assert!(can_view_object(
            &sales_a,
            Some(SpaceRole::Editor),
            &osp,
            Some(sales_a.user_id),
            &props_a
        ));
        // Matches owner_field email fallback when owner_user_id is None
        assert!(can_view_object(
            &sales_a,
            Some(SpaceRole::Editor),
            &osp,
            None,
            &props_a
        ));
        // Denied when owned by someone else
        assert!(!can_view_object(
            &sales_a,
            Some(SpaceRole::Editor),
            &osp,
            Some(sales_b.user_id),
            &props_b
        ));
        // Viewer denied by allowed_roles
        assert!(!can_view_object(
            &sales_a,
            Some(SpaceRole::Viewer),
            &osp,
            Some(sales_a.user_id),
            &props_a
        ));
    }

    #[test]
    fn psp_masks_hides_hashes_and_excludes_secrets_from_searchable_text() {
        let admin = principal_with(Role::Admin, "admin@corp.com");
        let editor = principal_with(Role::Member, "sales@corp.com");

        let specs = vec![
            OntologyPropertySpec {
                key: "cost_floor".into(),
                name: "Cost Floor".into(),
                prop_type: "number".into(),
                required: false,
                psp: Some(OntologyPspRule {
                    allowed_roles: vec!["admin".into()],
                    mask_kind: OntologyPspMaskKind::Hide,
                    mask_replacement: None,
                }),
            },
            OntologyPropertySpec {
                key: "contact_phone".into(),
                name: "Contact Phone".into(),
                prop_type: "string".into(),
                required: false,
                psp: Some(OntologyPspRule {
                    allowed_roles: vec!["admin".into()],
                    mask_kind: OntologyPspMaskKind::Partial,
                    mask_replacement: None,
                }),
            },
            OntologyPropertySpec {
                key: "contact_email".into(),
                name: "Contact Email".into(),
                prop_type: "string".into(),
                required: false,
                psp: Some(OntologyPspRule {
                    allowed_roles: vec!["admin".into()],
                    mask_kind: OntologyPspMaskKind::Partial,
                    mask_replacement: None,
                }),
            },
            OntologyPropertySpec {
                key: "secret_note".into(),
                name: "Secret Note".into(),
                prop_type: "string".into(),
                required: false,
                psp: Some(OntologyPspRule {
                    allowed_roles: vec!["admin".into()],
                    mask_kind: OntologyPspMaskKind::Redact,
                    mask_replacement: Some("[CONFIDENTIAL]".into()),
                }),
            },
            OntologyPropertySpec {
                key: "tax_id".into(),
                name: "Tax ID".into(),
                prop_type: "string".into(),
                required: false,
                psp: Some(OntologyPspRule {
                    allowed_roles: vec!["admin".into()],
                    mask_kind: OntologyPspMaskKind::Hash,
                    mask_replacement: None,
                }),
            },
        ];

        let raw = json!({
            "company": "Acme Corp",
            "cost_floor": 998877,
            "contact_phone": "13800138888",
            "contact_email": "alice@corp.com",
            "secret_note": "bottom line 50k",
            "tax_id": "TAX-SECRET-001"
        });

        let admin_res = apply_psp(&admin, None, &specs, &raw);
        assert!(admin_res.masked_fields.is_empty());
        assert!(admin_res.hidden_fields.is_empty());
        assert_eq!(admin_res.properties["cost_floor"], json!(998877));
        assert!(admin_res.searchable_visible_text.contains("998877"));

        let editor_res = apply_psp(&editor, Some(SpaceRole::Editor), &specs, &raw);
        assert_eq!(editor_res.hidden_fields, vec!["cost_floor"]);
        assert!(editor_res.properties.get("cost_floor").is_none());
        assert_eq!(editor_res.properties["contact_phone"], json!("138****8888"));
        assert_eq!(
            editor_res.properties["contact_email"],
            json!("a***@corp.com")
        );
        assert_eq!(
            editor_res.properties["secret_note"],
            json!("[CONFIDENTIAL]")
        );
        let hashed = editor_res.properties["tax_id"].as_str().unwrap_or("");
        assert!(hashed.starts_with("sha256:"));
        assert_eq!(hashed.len(), "sha256:".len() + 8);
        assert_eq!(
            editor_res.masked_fields,
            vec!["contact_email", "contact_phone", "secret_note", "tax_id"]
        );
        assert!(editor_res.searchable_visible_text.contains("Acme Corp"));
        assert!(!editor_res.searchable_visible_text.contains("998877"));
        assert!(!editor_res.searchable_visible_text.contains("13800138888"));
        assert!(
            !editor_res
                .searchable_visible_text
                .contains("alice@corp.com")
        );
        assert!(!editor_res.searchable_visible_text.contains("bottom line"));
        assert!(
            !editor_res
                .searchable_visible_text
                .contains("TAX-SECRET-001")
        );
    }
}
