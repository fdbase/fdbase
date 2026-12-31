//! Fail-closed Feishu collaborator ACL mapping to FDBase [`SpaceRole`].

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Canonical FDBase Space RBAC role produced by ACL mirroring.
///
/// Ordered from least privileged (`Viewer`) to most privileged (`Admin`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpaceRole {
    Viewer,
    Editor,
    Admin,
}

impl std::fmt::Display for SpaceRole {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let label = match self {
            Self::Viewer => "viewer",
            Self::Editor => "editor",
            Self::Admin => "admin",
        };
        f.write_str(label)
    }
}

/// Raw collaborator permission record returned by Feishu Drive/Docs permission APIs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeishuCollaborator {
    pub member_type: String,
    pub member_id: String,
    pub perm: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Mirrored FDBase ACL grant bound to a normalized external principal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MirroredAclEntry {
    pub principal: String,
    pub member_type: String,
    pub member_id: String,
    pub role: SpaceRole,
    pub source_perm: String,
}

/// Result of mirroring Feishu collaborator permissions for a single resource.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AclMirrorReport {
    pub resource_token: String,
    pub resource_type: String,
    pub entries: Vec<MirroredAclEntry>,
    pub dropped_count: usize,
    pub dropped_reasons: Vec<String>,
}

/// Maps a Feishu collaborator permission string to an FDBase [`SpaceRole`].
///
/// Strictly fail-closed: only `"view"`, `"edit"`, and `"full_access"` map to
/// `Viewer`, `Editor`, and `Admin` respectively. Any unrecognized, empty, or
/// ambiguous permission returns `None` (denied / dropped).
#[must_use]
pub fn map_feishu_permission(perm: &str) -> Option<SpaceRole> {
    match perm.trim().to_ascii_lowercase().as_str() {
        "view" => Some(SpaceRole::Viewer),
        "edit" => Some(SpaceRole::Editor),
        "full_access" => Some(SpaceRole::Admin),
        _ => None,
    }
}

/// Normalizes a Feishu collaborator `(member_type, member_id)` pair into an
/// FDBase external principal string. Returns `None` (fail-closed) for unknown
/// member types or blank IDs.
#[must_use]
pub fn normalize_feishu_principal(member_type: &str, member_id: &str) -> Option<String> {
    let trimmed_id = member_id.trim();
    if trimmed_id.is_empty() {
        return None;
    }

    match member_type.trim().to_ascii_lowercase().as_str() {
        "openid" | "open_id" | "userid" | "user_id" | "unionid" | "union_id" => {
            Some(format!("ext_user:feishu:{trimmed_id}"))
        }
        "email" => Some(format!("email:{}", trimmed_id.to_ascii_lowercase())),
        "opendepartmentid" | "open_department_id" | "department" => {
            Some(format!("ext_dept:feishu:{trimmed_id}"))
        }
        "openchat" | "open_chat" | "groupid" | "group_id" => {
            Some(format!("ext_dept:feishu:group:{trimmed_id}"))
        }
        _ => None,
    }
}

/// Converts a slice of Feishu collaborators into a deterministic, deduplicated,
/// fail-closed [`AclMirrorReport`].
///
/// - Any collaborator with an unrecognized permission or member type is dropped.
/// - Duplicate grants for the same normalized principal retain the highest valid
///   [`SpaceRole`] granted by Feishu.
#[must_use]
pub fn mirror_collaborators(
    resource_token: &str,
    resource_type: &str,
    collaborators: &[FeishuCollaborator],
) -> AclMirrorReport {
    let mut by_principal: BTreeMap<String, MirroredAclEntry> = BTreeMap::new();
    let mut dropped_reasons = Vec::new();

    for collab in collaborators {
        let Some(principal) = normalize_feishu_principal(&collab.member_type, &collab.member_id)
        else {
            dropped_reasons.push(format!(
                "unsupported or empty collaborator member_type='{}' member_id='{}'",
                collab.member_type.trim(),
                collab.member_id.trim()
            ));
            continue;
        };

        let Some(role) = map_feishu_permission(&collab.perm) else {
            dropped_reasons.push(format!(
                "fail-closed drop for principal '{principal}': unrecognized perm '{}'",
                collab.perm.trim()
            ));
            continue;
        };

        let entry = MirroredAclEntry {
            principal: principal.clone(),
            member_type: collab.member_type.trim().to_ascii_lowercase(),
            member_id: collab.member_id.trim().to_string(),
            role,
            source_perm: collab.perm.trim().to_ascii_lowercase(),
        };

        match by_principal.get(&principal) {
            Some(existing) if existing.role >= entry.role => {}
            _ => {
                by_principal.insert(principal, entry);
            }
        }
    }

    let dropped_count = dropped_reasons.len();
    AclMirrorReport {
        resource_token: resource_token.trim().to_string(),
        resource_type: resource_type.trim().to_ascii_lowercase(),
        entries: by_principal.into_values().collect(),
        dropped_count,
        dropped_reasons,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_known_feishu_permissions_and_fails_closed_on_unknown() {
        assert_eq!(map_feishu_permission("view"), Some(SpaceRole::Viewer));
        assert_eq!(map_feishu_permission("  VIEW  "), Some(SpaceRole::Viewer));
        assert_eq!(map_feishu_permission("edit"), Some(SpaceRole::Editor));
        assert_eq!(map_feishu_permission("Edit"), Some(SpaceRole::Editor));
        assert_eq!(map_feishu_permission("full_access"), Some(SpaceRole::Admin));
        assert_eq!(map_feishu_permission("FULL_ACCESS"), Some(SpaceRole::Admin));

        for unknown in ["", "   ", "comment", "owner", "admin", "read", "write", "*"] {
            assert_eq!(
                map_feishu_permission(unknown),
                None,
                "permission '{unknown}' must fail closed"
            );
        }
    }

    #[test]
    fn mirror_collaborators_deduplicates_and_drops_fail_closed_entries() {
        let collaborators = vec![
            FeishuCollaborator {
                member_type: "openid".to_string(),
                member_id: "ou_alice".to_string(),
                perm: "view".to_string(),
                name: Some("Alice".to_string()),
            },
            FeishuCollaborator {
                member_type: "open_id".to_string(),
                member_id: "ou_alice".to_string(),
                perm: "full_access".to_string(),
                name: Some("Alice".to_string()),
            },
            FeishuCollaborator {
                member_type: "email".to_string(),
                member_id: "Bob@Example.COM".to_string(),
                perm: "edit".to_string(),
                name: None,
            },
            FeishuCollaborator {
                member_type: "opendepartmentid".to_string(),
                member_id: "od_eng".to_string(),
                perm: "view".to_string(),
                name: None,
            },
            FeishuCollaborator {
                member_type: "openid".to_string(),
                member_id: "ou_malory".to_string(),
                perm: "unknown_super_perm".to_string(),
                name: None,
            },
            FeishuCollaborator {
                member_type: "anonymous_guest".to_string(),
                member_id: "g_1".to_string(),
                perm: "view".to_string(),
                name: None,
            },
        ];

        let report = mirror_collaborators("doccn123", "docx", &collaborators);
        assert_eq!(report.resource_token, "doccn123");
        assert_eq!(report.resource_type, "docx");
        assert_eq!(report.dropped_count, 2);
        assert_eq!(report.entries.len(), 3);

        assert_eq!(report.entries[0].principal, "email:bob@example.com");
        assert_eq!(report.entries[0].role, SpaceRole::Editor);
        assert_eq!(report.entries[1].principal, "ext_dept:feishu:od_eng");
        assert_eq!(report.entries[1].role, SpaceRole::Viewer);
        assert_eq!(report.entries[2].principal, "ext_user:feishu:ou_alice");
        assert_eq!(report.entries[2].role, SpaceRole::Admin);
    }
}
