//! G0 `SKILL.md` YAML Frontmatter memory policy parser and builtin templates (zero I/O).
//!
//! Parses Space-bound memory governance policies from `SKILL.md` YAML frontmatter without
//! external YAML dependencies. Any missing field, out-of-range numeric value, invalid enum
//! variant, or malformed YAML deterministically falls back to safe defaults and records a
//! structured [`PolicyWarning`] without ever panicking.

use serde::{Deserialize, Serialize};

use super::secrets::RedactMode;

/// Minimum allowed `hot_token_cap` value.
pub const MIN_HOT_TOKEN_CAP: usize = 200;
/// Maximum allowed `hot_token_cap` value.
pub const MAX_HOT_TOKEN_CAP: usize = 16_000;
/// Safe default `hot_token_cap` value.
pub const DEFAULT_HOT_TOKEN_CAP: usize = 1_200;

/// Minimum allowed `retention_days` value.
pub const MIN_RETENTION_DAYS: u32 = 1;
/// Maximum allowed `retention_days` value.
pub const MAX_RETENTION_DAYS: u32 = 3_650;
/// Safe default `retention_days` value.
pub const DEFAULT_RETENTION_DAYS: u32 = 30;

/// Official builtin slug for personal low-friction private Spaces.
pub const MEMORY_DEFAULT_PERSONAL_SLUG: &str = "memory-default-personal";
/// Official builtin slug for enterprise / shared team compliance Spaces.
pub const MEMORY_ENTERPRISE_STRICT_SLUG: &str = "memory-enterprise-strict";

/// Canonical set of supported memory `kind` identifiers.
pub const VALID_MEMORY_KINDS: &[&str] = &[
    "fact",
    "preference",
    "decision",
    "procedure",
    "episode",
    "context",
    "project",
    "reference",
    "rule",
];

/// Official G0 `SKILL.md` template for personal private Spaces (`add_only_auto`, `balanced`).
pub const MEMORY_DEFAULT_PERSONAL_SKILL_MD: &str = "\
---
name: memory-default-personal
description: Personal private Space memory policy with low-friction auto-add and balanced redaction.
hot_token_cap: 1200
auto_dream: true
write_mode: add_only_auto
retention_days: 30
redact_mode: balanced
require_source_uri: false
allowed_kinds:
  - fact
  - preference
  - decision
  - procedure
  - episode
  - context
  - project
  - reference
  - rule
---

# Personal Default Memory Policy

Low-friction memory governance for private personal Spaces. Verified additive proposals are
applied silently with full run snapshots for one-click undo.
";

/// Official G0 `SKILL.md` template for enterprise / shared Spaces (`hitl_batch`, `strict`).
pub const MEMORY_ENTERPRISE_STRICT_SKILL_MD: &str = "\
---
name: memory-enterprise-strict
description: Enterprise team Space memory policy with batch HITL approval, strict redaction, and mandatory source URI provenance.
hot_token_cap: 1200
auto_dream: true
write_mode: hitl_batch
retention_days: 90
redact_mode: strict
require_source_uri: true
allowed_kinds:
  - fact
  - decision
  - procedure
  - episode
  - context
  - project
  - reference
  - rule
---

# Enterprise Strict Memory Policy

Compliance-first memory governance for shared team Spaces. All dream proposals route through
a single batch HITL approval card and require verifiable `fdb://` or explicit source URIs.
";

/// Write-governance mode controlling how background memory proposals are applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MemoryWriteMode {
    /// Silently apply verified additive proposals (with full undo snapshot).
    AddOnlyAuto,
    /// Aggregate a dream run into a single batch HITL approval card.
    #[default]
    HitlBatch,
    /// Require explicit human approval for every individual memory mutation.
    StrictHitl,
}

impl MemoryWriteMode {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "add_only_auto" => Some(Self::AddOnlyAuto),
            "hitl_batch" => Some(Self::HitlBatch),
            "strict_hitl" => Some(Self::StrictHitl),
            _ => None,
        }
    }
}

/// Validated, executable Space memory governance policy parsed from a `SKILL.md` frontmatter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryPolicy {
    pub hot_token_cap: usize,
    pub auto_dream: bool,
    pub write_mode: MemoryWriteMode,
    pub retention_days: u32,
    pub redact_mode: RedactMode,
    pub allowed_kinds: Vec<String>,
    pub require_source_uri: bool,
}

impl Default for MemoryPolicy {
    fn default() -> Self {
        Self {
            hot_token_cap: DEFAULT_HOT_TOKEN_CAP,
            auto_dream: true,
            write_mode: MemoryWriteMode::HitlBatch,
            retention_days: DEFAULT_RETENTION_DAYS,
            redact_mode: RedactMode::Strict,
            allowed_kinds: default_allowed_kinds(),
            require_source_uri: false,
        }
    }
}

impl MemoryPolicy {
    /// Returns `true` if `kind` is permitted by this policy (case-insensitive).
    #[must_use]
    pub fn is_kind_allowed(&self, kind: &str) -> bool {
        let normalized = kind.trim().to_ascii_lowercase();
        self.allowed_kinds.iter().any(|k| k == &normalized)
    }
}

/// Structured warning emitted when a frontmatter field is missing, malformed, or out of bounds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PolicyWarning {
    pub field: String,
    pub message: String,
}

/// Result of parsing a `SKILL.md` YAML frontmatter into an executable [`MemoryPolicy`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PolicyParseResult {
    pub policy: MemoryPolicy,
    pub warnings: Vec<PolicyWarning>,
}

/// Looks up one of the built-in official G0 memory policy `SKILL.md` templates by slug.
#[must_use]
pub fn builtin_memory_policy_skill(slug: &str) -> Option<&'static str> {
    match slug.trim() {
        MEMORY_DEFAULT_PERSONAL_SLUG => Some(MEMORY_DEFAULT_PERSONAL_SKILL_MD),
        MEMORY_ENTERPRISE_STRICT_SLUG => Some(MEMORY_ENTERPRISE_STRICT_SKILL_MD),
        _ => None,
    }
}

/// Looks up and parses a built-in G0 memory policy template by slug.
#[must_use]
pub fn builtin_memory_policy(slug: &str) -> Option<PolicyParseResult> {
    builtin_memory_policy_skill(slug).map(parse_memory_policy_frontmatter)
}

/// Parses a `SKILL.md` document's YAML frontmatter into a validated [`MemoryPolicy`].
///
/// Always returns a safe, executable policy and never panics regardless of input malformation.
#[must_use]
pub fn parse_memory_policy_frontmatter(skill_markdown: &str) -> PolicyParseResult {
    let mut policy = MemoryPolicy::default();
    let mut warnings = Vec::new();

    let Some(yaml_block) = extract_frontmatter(skill_markdown, &mut warnings) else {
        return PolicyParseResult { policy, warnings };
    };

    let mut seen_hot_token_cap = false;
    let mut seen_auto_dream = false;
    let mut seen_write_mode = false;
    let mut seen_retention_days = false;
    let mut seen_redact_mode = false;
    let mut seen_allowed_kinds = false;

    let lines: Vec<&str> = yaml_block.lines().collect();
    let mut idx = 0usize;

    while idx < lines.len() {
        let raw_line = lines[idx];
        let trimmed = strip_inline_comment(raw_line).trim();
        idx += 1;

        if trimmed.is_empty() {
            continue;
        }

        // Unexpected indented or list-item line outside a block list context.
        if raw_line.starts_with(' ') || raw_line.starts_with('\t') || trimmed.starts_with("- ") {
            warnings.push(PolicyWarning {
                field: "frontmatter".to_string(),
                message: format!("ignored unexpected YAML line: `{trimmed}`"),
            });
            continue;
        }

        let Some((raw_key, raw_val)) = trimmed.split_once(':') else {
            warnings.push(PolicyWarning {
                field: "frontmatter".to_string(),
                message: format!("malformed YAML key-value line ignored: `{trimmed}`"),
            });
            continue;
        };

        let key = raw_key.trim();
        let val = unquote(raw_val.trim());

        match key {
            "hot_token_cap" => {
                seen_hot_token_cap = true;
                match val.parse::<usize>() {
                    Ok(n) if (MIN_HOT_TOKEN_CAP..=MAX_HOT_TOKEN_CAP).contains(&n) => {
                        policy.hot_token_cap = n;
                    }
                    Ok(n) => {
                        warnings.push(PolicyWarning {
                            field: "hot_token_cap".to_string(),
                            message: format!(
                                "value {n} out of allowed range {MIN_HOT_TOKEN_CAP}..={MAX_HOT_TOKEN_CAP}; fell back to {DEFAULT_HOT_TOKEN_CAP}"
                            ),
                        });
                    }
                    Err(_) => {
                        warnings.push(PolicyWarning {
                            field: "hot_token_cap".to_string(),
                            message: format!(
                                "invalid integer `{val}`; fell back to {DEFAULT_HOT_TOKEN_CAP}"
                            ),
                        });
                    }
                }
            }
            "auto_dream" => {
                seen_auto_dream = true;
                match parse_yaml_bool(val) {
                    Some(b) => policy.auto_dream = b,
                    None => warnings.push(PolicyWarning {
                        field: "auto_dream".to_string(),
                        message: format!("invalid boolean `{val}`; fell back to true"),
                    }),
                }
            }
            "write_mode" => {
                seen_write_mode = true;
                match MemoryWriteMode::parse(val) {
                    Some(mode) => policy.write_mode = mode,
                    None => warnings.push(PolicyWarning {
                        field: "write_mode".to_string(),
                        message: format!("invalid write_mode `{val}`; fell back to hitl_batch"),
                    }),
                }
            }
            "retention_days" => {
                seen_retention_days = true;
                match val.parse::<u32>() {
                    Ok(days) if (MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(&days) => {
                        policy.retention_days = days;
                    }
                    Ok(days) => {
                        warnings.push(PolicyWarning {
                            field: "retention_days".to_string(),
                            message: format!(
                                "value {days} out of allowed range {MIN_RETENTION_DAYS}..={MAX_RETENTION_DAYS}; fell back to {DEFAULT_RETENTION_DAYS}"
                            ),
                        });
                    }
                    Err(_) => {
                        warnings.push(PolicyWarning {
                            field: "retention_days".to_string(),
                            message: format!(
                                "invalid integer `{val}`; fell back to {DEFAULT_RETENTION_DAYS}"
                            ),
                        });
                    }
                }
            }
            "redact_mode" => {
                seen_redact_mode = true;
                match parse_redact_mode(val) {
                    Some(mode) => policy.redact_mode = mode,
                    None => warnings.push(PolicyWarning {
                        field: "redact_mode".to_string(),
                        message: format!("invalid redact_mode `{val}`; fell back to strict"),
                    }),
                }
            }
            "require_source_uri" => match parse_yaml_bool(val) {
                Some(b) => policy.require_source_uri = b,
                None => warnings.push(PolicyWarning {
                    field: "require_source_uri".to_string(),
                    message: format!("invalid boolean `{val}`; fell back to false"),
                }),
            },
            "allowed_kinds" => {
                seen_allowed_kinds = true;
                let mut raw_items = Vec::new();
                let trimmed_val = raw_val.trim();
                if !trimmed_val.is_empty() {
                    if let Some(inner) = trimmed_val
                        .strip_prefix('[')
                        .and_then(|s| s.strip_suffix(']'))
                    {
                        for item in inner.split(',') {
                            let cleaned = unquote(item.trim());
                            if !cleaned.is_empty() {
                                raw_items.push(cleaned.to_string());
                            }
                        }
                    } else {
                        warnings.push(PolicyWarning {
                            field: "allowed_kinds".to_string(),
                            message: format!(
                                "expected YAML list for allowed_kinds, got `{trimmed_val}`; fell back to defaults"
                            ),
                        });
                    }
                } else {
                    while idx < lines.len() {
                        let next_raw = lines[idx];
                        let next_trimmed = strip_inline_comment(next_raw).trim();
                        if next_trimmed.is_empty() {
                            idx += 1;
                            continue;
                        }
                        if let Some(item) = next_trimmed.strip_prefix("- ") {
                            let cleaned = unquote(item.trim());
                            if !cleaned.is_empty() {
                                raw_items.push(cleaned.to_string());
                            }
                            idx += 1;
                        } else if next_trimmed == "-" {
                            idx += 1;
                        } else {
                            break;
                        }
                    }
                }

                let mut validated = Vec::new();
                for item in raw_items {
                    let lower = item.to_ascii_lowercase();
                    if VALID_MEMORY_KINDS.contains(&lower.as_str()) {
                        if !validated.contains(&lower) {
                            validated.push(lower);
                        }
                    } else {
                        warnings.push(PolicyWarning {
                            field: "allowed_kinds".to_string(),
                            message: format!("ignored unsupported memory kind `{item}`"),
                        });
                    }
                }

                if validated.is_empty() {
                    warnings.push(PolicyWarning {
                        field: "allowed_kinds".to_string(),
                        message: "no valid memory kinds specified; fell back to default kind set"
                            .to_string(),
                    });
                } else {
                    policy.allowed_kinds = validated;
                }
            }
            // Standard SKILL.md metadata keys are silently accepted.
            "name" | "description" | "version" | "author" | "tags" => {}
            other => {
                warnings.push(PolicyWarning {
                    field: other.to_string(),
                    message: format!("unknown policy frontmatter key `{other}` ignored"),
                });
            }
        }
    }

    for (seen, field) in [
        (seen_hot_token_cap, "hot_token_cap"),
        (seen_auto_dream, "auto_dream"),
        (seen_write_mode, "write_mode"),
        (seen_retention_days, "retention_days"),
        (seen_redact_mode, "redact_mode"),
        (seen_allowed_kinds, "allowed_kinds"),
    ] {
        if !seen {
            warnings.push(PolicyWarning {
                field: field.to_string(),
                message: format!("missing `{field}`; using safe default"),
            });
        }
    }

    PolicyParseResult { policy, warnings }
}

fn default_allowed_kinds() -> Vec<String> {
    VALID_MEMORY_KINDS
        .iter()
        .map(|s| (*s).to_string())
        .collect()
}

fn extract_frontmatter<'a>(
    markdown: &'a str,
    warnings: &mut Vec<PolicyWarning>,
) -> Option<&'a str> {
    let trimmed = markdown.trim_start_matches('\u{FEFF}').trim_start();
    let after_open = if let Some(rest) = trimmed.strip_prefix("---\r\n") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("---\n") {
        rest
    } else {
        warnings.push(PolicyWarning {
            field: "frontmatter".to_string(),
            message: "missing YAML frontmatter opening `---`; using safe defaults".to_string(),
        });
        return None;
    };

    let mut offset = 0usize;
    for line in after_open.split_inclusive('\n') {
        let stripped = line.trim();
        if stripped == "---" || stripped == "..." {
            return Some(&after_open[..offset]);
        }
        offset += line.len();
    }

    warnings.push(PolicyWarning {
        field: "frontmatter".to_string(),
        message: "unclosed YAML frontmatter (missing closing `---`); using safe defaults"
            .to_string(),
    });
    None
}

fn strip_inline_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    for (idx, ch) in line.char_indices() {
        match ch {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            '#' if !in_single
                && !in_double
                && (idx == 0
                    || line[..idx]
                        .chars()
                        .next_back()
                        .is_some_and(char::is_whitespace)) =>
            {
                return &line[..idx];
            }
            _ => {}
        }
    }
    line
}

fn unquote(val: &str) -> &str {
    if val.len() >= 2
        && ((val.starts_with('"') && val.ends_with('"'))
            || (val.starts_with('\'') && val.ends_with('\'')))
    {
        return &val[1..val.len() - 1];
    }
    val
}

fn parse_yaml_bool(val: &str) -> Option<bool> {
    match val.trim().to_ascii_lowercase().as_str() {
        "true" | "yes" | "on" => Some(true),
        "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

fn parse_redact_mode(val: &str) -> Option<RedactMode> {
    match val.trim().to_ascii_lowercase().as_str() {
        "strict" => Some(RedactMode::Strict),
        "balanced" => Some(RedactMode::Balanced),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_both_builtin_policy_templates_with_zero_warnings() {
        let personal = builtin_memory_policy(MEMORY_DEFAULT_PERSONAL_SLUG);
        assert!(personal.is_some());
        if let Some(res) = personal {
            assert!(res.warnings.is_empty(), "warnings: {:?}", res.warnings);
            assert_eq!(res.policy.hot_token_cap, 1_200);
            assert!(res.policy.auto_dream);
            assert_eq!(res.policy.write_mode, MemoryWriteMode::AddOnlyAuto);
            assert_eq!(res.policy.retention_days, 30);
            assert_eq!(res.policy.redact_mode, RedactMode::Balanced);
            assert!(!res.policy.require_source_uri);
            assert!(res.policy.is_kind_allowed("preference"));
        }

        let enterprise = builtin_memory_policy(MEMORY_ENTERPRISE_STRICT_SLUG);
        assert!(enterprise.is_some());
        if let Some(res) = enterprise {
            assert!(res.warnings.is_empty(), "warnings: {:?}", res.warnings);
            assert_eq!(res.policy.hot_token_cap, 1_200);
            assert!(res.policy.auto_dream);
            assert_eq!(res.policy.write_mode, MemoryWriteMode::HitlBatch);
            assert_eq!(res.policy.retention_days, 90);
            assert_eq!(res.policy.redact_mode, RedactMode::Strict);
            assert!(res.policy.require_source_uri);
            assert!(!res.policy.is_kind_allowed("preference"));
            assert!(res.policy.is_kind_allowed("decision"));
        }

        assert!(builtin_memory_policy_skill("non-existent-slug").is_none());
    }

    #[test]
    fn falls_back_safely_on_out_of_range_and_invalid_fields() {
        let bad_md = "\
---
hot_token_cap: 999999
auto_dream: maybe
write_mode: yolo_overwrite
retention_days: 0
redact_mode: none
require_source_uri: 123
allowed_kinds: [fact, bogus_kind, decision]
---
Body text.
";
        let res = parse_memory_policy_frontmatter(bad_md);
        assert_eq!(res.policy.hot_token_cap, DEFAULT_HOT_TOKEN_CAP);
        assert!(res.policy.auto_dream);
        assert_eq!(res.policy.write_mode, MemoryWriteMode::HitlBatch);
        assert_eq!(res.policy.retention_days, DEFAULT_RETENTION_DAYS);
        assert_eq!(res.policy.redact_mode, RedactMode::Strict);
        assert!(!res.policy.require_source_uri);
        assert_eq!(
            res.policy.allowed_kinds,
            vec!["fact".to_string(), "decision".to_string()]
        );
        assert!(res.warnings.len() >= 7);
    }

    #[test]
    fn handles_missing_or_unclosed_frontmatter_without_panicking() {
        let no_fm = "# Just markdown without frontmatter";
        let res1 = parse_memory_policy_frontmatter(no_fm);
        assert_eq!(res1.policy, MemoryPolicy::default());
        assert_eq!(res1.warnings.len(), 1);
        assert_eq!(res1.warnings[0].field, "frontmatter");

        let unclosed = "---\nhot_token_cap: 800\nwrite_mode: strict_hitl\n";
        let res2 = parse_memory_policy_frontmatter(unclosed);
        assert_eq!(res2.policy, MemoryPolicy::default());
        assert_eq!(res2.warnings.len(), 1);
        assert_eq!(res2.warnings[0].field, "frontmatter");
    }

    #[test]
    fn parses_inline_list_comments_and_strict_hitl() {
        let md = "\
---
hot_token_cap: 4000 # raised for architecture space
auto_dream: false
write_mode: \"strict_hitl\"
retention_days: 365
redact_mode: 'strict'
allowed_kinds: [\"fact\", 'rule']
require_source_uri: true
---
";
        let res = parse_memory_policy_frontmatter(md);
        assert!(res.warnings.is_empty(), "warnings: {:?}", res.warnings);
        assert_eq!(res.policy.hot_token_cap, 4_000);
        assert!(!res.policy.auto_dream);
        assert_eq!(res.policy.write_mode, MemoryWriteMode::StrictHitl);
        assert_eq!(res.policy.retention_days, 365);
        assert_eq!(res.policy.redact_mode, RedactMode::Strict);
        assert!(res.policy.require_source_uri);
        assert_eq!(
            res.policy.allowed_kinds,
            vec!["fact".to_string(), "rule".to_string()]
        );
    }
}
