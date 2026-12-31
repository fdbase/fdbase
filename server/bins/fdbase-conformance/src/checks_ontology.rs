//! Ontology schema, referential integrity, and OSP/PSP policy compliance checks.

use std::collections::HashSet;
use std::path::Path;

use fdbase_proto::{ApprovalRiskLevel, OntologyOspRule, OntologyPropertySpec};
use serde::Deserialize;
use serde_json::Value;

use crate::report::{CheckOutcome, ConformanceReport, find_leaked_secrets};

const SENSITIVE_PROPERTY_KEYS: &[&str] = &[
    "cost_floor",
    "salary",
    "phone",
    "ssn",
    "id_card",
    "bank_account",
    "password",
    "secret",
];

#[derive(Debug, Deserialize)]
struct OntologySpecFile {
    #[serde(default)]
    object_types: Vec<OntologyObjectTypeDecl>,
    #[serde(default)]
    link_types: Vec<OntologyLinkTypeDecl>,
    #[serde(default)]
    action_types: Vec<OntologyActionTypeDecl>,
}

#[derive(Debug, Deserialize)]
struct OntologyObjectTypeDecl {
    api_name: String,
    #[serde(default)]
    properties: Vec<OntologyPropertySpec>,
    #[serde(default)]
    osp_policy: Option<OntologyOspRule>,
}

#[derive(Debug, Deserialize)]
struct OntologyLinkTypeDecl {
    api_name: String,
    #[serde(alias = "source_type_id")]
    source_type: String,
    #[serde(alias = "target_type_id")]
    target_type: String,
}

#[derive(Debug, Deserialize)]
struct OntologyActionTypeDecl {
    api_name: String,
    #[serde(alias = "target_type_id")]
    target_type: String,
    #[serde(default)]
    risk_level: Option<ApprovalRiskLevel>,
    #[serde(default)]
    allowed_patch_fields: Vec<String>,
}

/// Validates an ontology schema JSON file on disk.
#[must_use]
pub fn run_ontology_checks(path: &Path) -> ConformanceReport {
    let target = path.display().to_string();
    let raw_text = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) => {
            return ConformanceReport::new(
                "ontology",
                target,
                vec![CheckOutcome::fail(
                    "ontology.read_file",
                    format!("failed to read ontology file: {err}"),
                )],
            );
        }
    };

    run_ontology_checks_from_str(&raw_text, &target)
}

/// Validates an ontology schema from raw JSON text.
#[must_use]
pub fn run_ontology_checks_from_str(raw_text: &str, target: &str) -> ConformanceReport {
    let mut checks = Vec::new();

    let raw_value: Value = match serde_json::from_str(raw_text) {
        Ok(val) => {
            checks.push(CheckOutcome::pass(
                "ontology.json_parse",
                "valid JSON document",
            ));
            val
        }
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "ontology.json_parse",
                format!("invalid JSON syntax: {err}"),
            ));
            return ConformanceReport::new("ontology", target, checks);
        }
    };

    let leaked = find_leaked_secrets(&raw_value);
    if leaked.is_empty() {
        checks.push(CheckOutcome::pass(
            "ontology.no_raw_secrets",
            "no plaintext secrets detected",
        ));
    } else {
        checks.push(CheckOutcome::fail(
            "ontology.no_raw_secrets",
            format!("detected leaked secrets at: {}", leaked.join(", ")),
        ));
    }

    let spec: OntologySpecFile = match serde_json::from_value::<OntologySpecFile>(raw_value) {
        Ok(s) => {
            checks.push(CheckOutcome::pass(
                "ontology.schema_parse",
                format!(
                    "parsed {} object_types, {} link_types, {} action_types",
                    s.object_types.len(),
                    s.link_types.len(),
                    s.action_types.len()
                ),
            ));
            s
        }
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "ontology.schema_parse",
                format!("failed to parse ontology schema: {err}"),
            ));
            return ConformanceReport::new("ontology", target, checks);
        }
    };

    let (api_check, object_names) = check_api_names(&spec);
    checks.push(api_check);
    checks.push(check_link_references(&spec.link_types, &object_names));
    checks.push(check_action_references(&spec.action_types, &object_names));
    checks.push(check_osp_psp_policies(&spec.object_types));
    checks.push(check_action_governance(&spec.action_types));

    ConformanceReport::new("ontology", target, checks)
}

fn check_api_names(spec: &OntologySpecFile) -> (CheckOutcome, HashSet<String>) {
    let mut object_names = HashSet::new();
    let mut errors = Vec::new();

    if spec.object_types.is_empty() {
        errors.push("object_types must not be empty".to_string());
    }

    for obj in &spec.object_types {
        if !is_valid_api_name(&obj.api_name) {
            errors.push(format!("invalid object_type api_name '{}'", obj.api_name));
        } else if !object_names.insert(obj.api_name.clone()) {
            errors.push(format!("duplicate object_type api_name '{}'", obj.api_name));
        }
    }

    let mut link_names = HashSet::new();
    for link in &spec.link_types {
        if !is_valid_api_name(&link.api_name) {
            errors.push(format!("invalid link_type api_name '{}'", link.api_name));
        } else if !link_names.insert(link.api_name.as_str()) {
            errors.push(format!("duplicate link_type api_name '{}'", link.api_name));
        }
    }

    let mut action_names = HashSet::new();
    for action in &spec.action_types {
        if !is_valid_api_name(&action.api_name) {
            errors.push(format!(
                "invalid action_type api_name '{}'",
                action.api_name
            ));
        } else if !action_names.insert(action.api_name.as_str()) {
            errors.push(format!(
                "duplicate action_type api_name '{}'",
                action.api_name
            ));
        }
    }

    let outcome = if errors.is_empty() {
        CheckOutcome::pass(
            "ontology.api_names",
            format!(
                "all {} api_name identifiers are unique and valid",
                object_names.len() + link_names.len() + action_names.len()
            ),
        )
    } else {
        CheckOutcome::fail("ontology.api_names", errors.join("; "))
    };
    (outcome, object_names)
}

fn check_link_references(
    links: &[OntologyLinkTypeDecl],
    object_names: &HashSet<String>,
) -> CheckOutcome {
    let mut dangling = Vec::new();
    for link in links {
        if !object_names.contains(&link.source_type) {
            dangling.push(format!(
                "link '{}' source_type '{}' not found",
                link.api_name, link.source_type
            ));
        }
        if !object_names.contains(&link.target_type) {
            dangling.push(format!(
                "link '{}' target_type '{}' not found",
                link.api_name, link.target_type
            ));
        }
    }
    if dangling.is_empty() {
        CheckOutcome::pass(
            "ontology.link_references",
            format!("all {} link_type references resolve", links.len()),
        )
    } else {
        CheckOutcome::fail("ontology.link_references", dangling.join("; "))
    }
}

fn check_action_references(
    actions: &[OntologyActionTypeDecl],
    object_names: &HashSet<String>,
) -> CheckOutcome {
    let mut dangling = Vec::new();
    for action in actions {
        if !object_names.contains(&action.target_type) {
            dangling.push(format!(
                "action '{}' target_type '{}' not found",
                action.api_name, action.target_type
            ));
        }
    }
    if dangling.is_empty() {
        CheckOutcome::pass(
            "ontology.action_references",
            format!(
                "all {} action_type target references resolve",
                actions.len()
            ),
        )
    } else {
        CheckOutcome::fail("ontology.action_references", dangling.join("; "))
    }
}

fn check_osp_psp_policies(object_types: &[OntologyObjectTypeDecl]) -> CheckOutcome {
    let mut issues = Vec::new();

    for obj in object_types {
        if let Some(osp) = &obj.osp_policy {
            if osp.allowed_roles.iter().any(|r| r.trim().is_empty()) {
                issues.push(format!(
                    "object_type '{}' osp_policy.allowed_roles contains blank entry",
                    obj.api_name
                ));
            }
            if !osp.restrict_to_owner_for_roles.is_empty()
                && osp
                    .owner_field
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
            {
                issues.push(format!(
                    "object_type '{}' uses restrict_to_owner_for_roles without owner_field",
                    obj.api_name
                ));
            }
        }

        for prop in &obj.properties {
            let lower_key = prop.key.to_ascii_lowercase();
            let is_sensitive = SENSITIVE_PROPERTY_KEYS
                .iter()
                .any(|kw| lower_key.contains(kw));
            if is_sensitive && prop.psp.is_none() {
                issues.push(format!(
                    "sensitive property '{}.{}' requires an explicit PSP rule",
                    obj.api_name, prop.key
                ));
            }
            if let Some(psp) = &prop.psp
                && psp.allowed_roles.iter().any(|r| r.trim().is_empty())
            {
                issues.push(format!(
                    "property '{}.{}' psp.allowed_roles contains blank entry",
                    obj.api_name, prop.key
                ));
            }
        }
    }

    if issues.is_empty() {
        CheckOutcome::pass(
            "ontology.osp_psp_policies",
            "OSP/PSP policy syntax and sensitive-field protections verified",
        )
    } else {
        CheckOutcome::fail("ontology.osp_psp_policies", issues.join("; "))
    }
}

fn check_action_governance(actions: &[OntologyActionTypeDecl]) -> CheckOutcome {
    let mut issues = Vec::new();
    for action in actions {
        if action.risk_level.is_none() {
            issues.push(format!("action '{}' missing risk_level", action.api_name));
        }
        if action.allowed_patch_fields.is_empty()
            || action
                .allowed_patch_fields
                .iter()
                .any(|f| f.trim().is_empty())
        {
            issues.push(format!(
                "action '{}' must specify non-empty allowed_patch_fields",
                action.api_name
            ));
        }
    }

    if issues.is_empty() {
        CheckOutcome::pass(
            "ontology.action_governance",
            format!(
                "all {} action_type(s) declare risk_level and allowed_patch_fields",
                actions.len()
            ),
        )
    } else {
        CheckOutcome::fail("ontology.action_governance", issues.join("; "))
    }
}

fn is_valid_api_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if !(2..=64).contains(&bytes.len()) {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_ONTOLOGY_JSON: &str = r#"{
        "object_types": [
            {
                "api_name": "customer_account",
                "display_name": "Customer Account",
                "osp_policy": {
                    "allowed_roles": ["owner", "admin", "member"],
                    "restrict_to_owner_for_roles": ["member"],
                    "owner_field": "owner_user_id"
                },
                "properties": [
                    { "key": "company_name", "name": "Company", "prop_type": "string", "required": true, "psp": null },
                    {
                        "key": "contact_phone",
                        "name": "Phone",
                        "prop_type": "string",
                        "required": false,
                        "psp": { "allowed_roles": ["owner", "admin"], "mask_kind": "partial", "mask_replacement": "***" }
                    },
                    {
                        "key": "cost_floor",
                        "name": "Cost Floor",
                        "prop_type": "number",
                        "required": false,
                        "psp": { "allowed_roles": ["owner"], "mask_kind": "redact", "mask_replacement": "[REDACTED]" }
                    }
                ]
            },
            {
                "api_name": "sales_order",
                "display_name": "Sales Order",
                "properties": [
                    { "key": "order_no", "name": "Order No", "prop_type": "string", "required": true, "psp": null }
                ]
            }
        ],
        "link_types": [
            {
                "api_name": "customer_orders",
                "source_type": "customer_account",
                "target_type": "sales_order"
            }
        ],
        "action_types": [
            {
                "api_name": "approve_discount",
                "target_type": "sales_order",
                "risk_level": "high",
                "allowed_patch_fields": ["discount_rate", "status"]
            }
        ]
    }"#;

    #[test]
    fn valid_ontology_passes_all_checks() {
        let report = run_ontology_checks_from_str(VALID_ONTOLOGY_JSON, "valid-ontology");
        assert!(report.passed, "expected pass, got: {report:?}");
        assert_eq!(report.failed_count, 0);
    }

    #[test]
    fn ontology_with_dangling_refs_unprotected_sensitive_key_and_missing_governance_fails() {
        let broken = r#"{
            "object_types": [
                {
                    "api_name": "employee_record",
                    "properties": [
                        { "key": "salary", "name": "Salary", "prop_type": "number", "required": true, "psp": null }
                    ]
                }
            ],
            "link_types": [
                { "api_name": "emp_dept", "source_type": "employee_record", "target_type": "missing_dept" }
            ],
            "action_types": [
                { "api_name": "give_raise", "target_type": "missing_target", "allowed_patch_fields": [] }
            ]
        }"#;
        let report = run_ontology_checks_from_str(broken, "broken-ontology");
        assert!(!report.passed);
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "ontology.link_references" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "ontology.action_references" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "ontology.osp_psp_policies" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "ontology.action_governance" && !c.ok)
        );
    }
}
