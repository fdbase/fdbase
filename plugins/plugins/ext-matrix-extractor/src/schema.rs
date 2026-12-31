//! Typed matrix table schema definition and strict validator.

use std::collections::{HashMap, HashSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Maximum number of fields allowed in a single [`MatrixTableSchema`].
pub const MAX_SCHEMA_FIELDS: usize = 64;

/// Maximum number of aliases allowed on a single [`MatrixFieldSpec`].
pub const MAX_ALIASES_PER_FIELD: usize = 32;

/// Maximum length of a `table_name` or field `key` in bytes.
pub const MAX_IDENTIFIER_LEN: usize = 64;

/// Maximum length of a field `label` or alias in UTF-8 characters.
pub const MAX_LABEL_CHARS: usize = 128;

/// Supported typed column kinds for structured matrix extraction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatrixFieldType {
    Text,
    Number,
    Currency,
    Date,
    Boolean,
}

impl MatrixFieldType {
    /// Returns the canonical snake_case wire representation of this field type.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Number => "number",
            Self::Currency => "currency",
            Self::Date => "date",
            Self::Boolean => "boolean",
        }
    }
}

impl fmt::Display for MatrixFieldType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Specification of a single structured column in a [`MatrixTableSchema`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatrixFieldSpec {
    pub key: String,
    pub label: String,
    pub field_type: MatrixFieldType,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub required: bool,
}

/// Structured extraction schema defining a target matrix table and its typed columns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatrixTableSchema {
    pub table_name: String,
    pub fields: Vec<MatrixFieldSpec>,
}

/// Single diagnostic issue emitted by strict schema validation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SchemaIssue {
    pub path: String,
    pub code: String,
    pub message: String,
}

/// Structured report returned by [`MatrixTableSchema::diagnose`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SchemaValidationReport {
    pub valid: bool,
    pub table_name: String,
    pub field_count: usize,
    pub required_field_count: usize,
    pub issues: Vec<SchemaIssue>,
}

/// Error returned when a [`MatrixTableSchema`] fails strict validation.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("invalid matrix schema ({count} issue(s)): {summary}", count = self.issues.len(), summary = self.summary())]
pub struct SchemaValidationError {
    pub issues: Vec<SchemaIssue>,
}

impl SchemaValidationError {
    /// Returns a compact semicolon-separated summary of all validation issues.
    #[must_use]
    pub fn summary(&self) -> String {
        self.issues
            .iter()
            .map(|issue| format!("{}: {}", issue.path, issue.message))
            .collect::<Vec<_>>()
            .join("; ")
    }
}

impl MatrixTableSchema {
    /// Validates the schema strictly, returning all detected issues if invalid.
    pub fn validate(&self) -> Result<(), SchemaValidationError> {
        let report = self.diagnose();
        if report.valid {
            Ok(())
        } else {
            Err(SchemaValidationError {
                issues: report.issues,
            })
        }
    }

    /// Runs full strict validation and returns a structured [`SchemaValidationReport`].
    #[must_use]
    pub fn diagnose(&self) -> SchemaValidationReport {
        let mut issues = Vec::new();

        validate_table_name(&self.table_name, &mut issues);

        if self.fields.is_empty() {
            issues.push(SchemaIssue {
                path: "fields".to_string(),
                code: "empty_fields".to_string(),
                message: "schema must define at least one field".to_string(),
            });
        } else if self.fields.len() > MAX_SCHEMA_FIELDS {
            issues.push(SchemaIssue {
                path: "fields".to_string(),
                code: "too_many_fields".to_string(),
                message: format!(
                    "schema defines {} fields, exceeding maximum {MAX_SCHEMA_FIELDS}",
                    self.fields.len()
                ),
            });
        }

        let mut seen_keys: HashSet<String> = HashSet::with_capacity(self.fields.len());
        // Tracks normalized matching terms across fields to prevent ambiguous alias collisions.
        let mut seen_terms: HashMap<String, String> = HashMap::new();

        for (idx, field) in self.fields.iter().enumerate() {
            let field_path = format!("fields[{idx}]");

            if !is_valid_field_key(&field.key) {
                issues.push(SchemaIssue {
                    path: format!("{field_path}.key"),
                    code: "invalid_field_key".to_string(),
                    message: format!(
                        "field key '{}' must match ^[a-z][a-z0-9_]{{0,{}}}$",
                        field.key,
                        MAX_IDENTIFIER_LEN - 1
                    ),
                });
            } else if !seen_keys.insert(field.key.clone()) {
                issues.push(SchemaIssue {
                    path: format!("{field_path}.key"),
                    code: "duplicate_field_key".to_string(),
                    message: format!("duplicate field key '{}'", field.key),
                });
            }

            if let Some(reason) = validate_label_text(&field.label) {
                issues.push(SchemaIssue {
                    path: format!("{field_path}.label"),
                    code: "invalid_label".to_string(),
                    message: reason,
                });
            } else {
                let norm_label = normalize_term(&field.label);
                if let Some(owner_key) = seen_terms.get(&norm_label) {
                    issues.push(SchemaIssue {
                        path: format!("{field_path}.label"),
                        code: "term_collision".to_string(),
                        message: format!(
                            "label '{}' collides with term already claimed by field '{owner_key}'",
                            field.label
                        ),
                    });
                } else {
                    seen_terms.insert(norm_label, field.key.clone());
                }
            }

            if field.aliases.len() > MAX_ALIASES_PER_FIELD {
                issues.push(SchemaIssue {
                    path: format!("{field_path}.aliases"),
                    code: "too_many_aliases".to_string(),
                    message: format!(
                        "field '{}' defines {} aliases, exceeding maximum {MAX_ALIASES_PER_FIELD}",
                        field.key,
                        field.aliases.len()
                    ),
                });
            }

            let mut local_aliases: HashSet<String> = HashSet::with_capacity(field.aliases.len());
            let norm_label = normalize_term(&field.label);

            for (alias_idx, alias) in field.aliases.iter().enumerate() {
                let alias_path = format!("{field_path}.aliases[{alias_idx}]");
                if let Some(reason) = validate_label_text(alias) {
                    issues.push(SchemaIssue {
                        path: alias_path,
                        code: "invalid_alias".to_string(),
                        message: reason,
                    });
                    continue;
                }
                let norm_alias = normalize_term(alias);
                if !norm_label.is_empty() && norm_alias == norm_label {
                    issues.push(SchemaIssue {
                        path: alias_path,
                        code: "redundant_alias".to_string(),
                        message: format!(
                            "alias '{alias}' duplicates field label '{}'",
                            field.label
                        ),
                    });
                    continue;
                }
                if !local_aliases.insert(norm_alias.clone()) {
                    issues.push(SchemaIssue {
                        path: alias_path,
                        code: "duplicate_alias".to_string(),
                        message: format!("duplicate alias '{alias}' within field '{}'", field.key),
                    });
                    continue;
                }
                if let Some(owner_key) = seen_terms.get(&norm_alias) {
                    issues.push(SchemaIssue {
                        path: alias_path,
                        code: "term_collision".to_string(),
                        message: format!(
                            "alias '{alias}' collides with term already claimed by field '{owner_key}'"
                        ),
                    });
                } else {
                    seen_terms.insert(norm_alias, field.key.clone());
                }
            }
        }

        let required_field_count = self.fields.iter().filter(|f| f.required).count();

        SchemaValidationReport {
            valid: issues.is_empty(),
            table_name: self.table_name.clone(),
            field_count: self.fields.len(),
            required_field_count,
            issues,
        }
    }
}

/// Validates a matrix table name identifier.
pub fn is_valid_table_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_IDENTIFIER_LEN {
        return false;
    }
    if !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn validate_table_name(table_name: &str, issues: &mut Vec<SchemaIssue>) {
    if !is_valid_table_name(table_name) {
        issues.push(SchemaIssue {
            path: "table_name".to_string(),
            code: "invalid_table_name".to_string(),
            message: format!(
                "table_name '{table_name}' must match ^[a-zA-Z][a-zA-Z0-9_-]{{0,{}}}$",
                MAX_IDENTIFIER_LEN - 1
            ),
        });
    }
}

fn is_valid_field_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_IDENTIFIER_LEN {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn validate_label_text(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Some("must not be empty or whitespace-only".to_string());
    }
    if trimmed != value {
        return Some(format!(
            "value '{value}' must not have leading or trailing whitespace"
        ));
    }
    if value.chars().count() > MAX_LABEL_CHARS {
        return Some(format!("must not exceed {MAX_LABEL_CHARS} characters"));
    }
    if value.chars().any(char::is_control) {
        return Some("must not contain control characters".to_string());
    }
    None
}

/// Normalizes a label or alias for case-insensitive, whitespace-collapsed matching.
#[must_use]
pub fn normalize_term(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.trim().chars() {
        let mapped = match ch {
            '：' => ':',
            '（' => '(',
            '）' => ')',
            '／' => '/',
            '\u{3000}' => ' ',
            other => other,
        };
        if mapped.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            for lower in mapped.to_lowercase() {
                out.push(lower);
            }
            prev_space = false;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_schema() -> MatrixTableSchema {
        MatrixTableSchema {
            table_name: "trade_invoices".to_string(),
            fields: vec![
                MatrixFieldSpec {
                    key: "invoice_no".to_string(),
                    label: "Invoice No.".to_string(),
                    field_type: MatrixFieldType::Text,
                    aliases: vec!["发票编号".to_string(), "Invoice Number".to_string()],
                    required: true,
                },
                MatrixFieldSpec {
                    key: "total_amount".to_string(),
                    label: "Total Amount".to_string(),
                    field_type: MatrixFieldType::Currency,
                    aliases: vec!["含税总金额".to_string(), "合同总价".to_string()],
                    required: true,
                },
                MatrixFieldSpec {
                    key: "invoice_date".to_string(),
                    label: "Invoice Date".to_string(),
                    field_type: MatrixFieldType::Date,
                    aliases: vec!["开票日期".to_string()],
                    required: true,
                },
                MatrixFieldSpec {
                    key: "quantity".to_string(),
                    label: "Quantity".to_string(),
                    field_type: MatrixFieldType::Number,
                    aliases: vec!["数量".to_string()],
                    required: false,
                },
                MatrixFieldSpec {
                    key: "is_paid".to_string(),
                    label: "Paid".to_string(),
                    field_type: MatrixFieldType::Boolean,
                    aliases: vec!["是否已付".to_string()],
                    required: false,
                },
            ],
        }
    }

    #[test]
    fn valid_schema_passes_validation() -> Result<(), Box<dyn std::error::Error>> {
        let schema = sample_schema();
        schema.validate()?;
        let report = schema.diagnose();
        assert!(report.valid);
        assert_eq!(report.field_count, 5);
        assert_eq!(report.required_field_count, 3);
        assert!(report.issues.is_empty());
        Ok(())
    }

    #[test]
    fn rejects_invalid_table_name_and_empty_fields() {
        let bad = MatrixTableSchema {
            table_name: "123_bad name".to_string(),
            fields: Vec::new(),
        };
        let report = bad.diagnose();
        assert!(!report.valid);
        assert!(report.issues.iter().any(|i| i.code == "invalid_table_name"));
        assert!(report.issues.iter().any(|i| i.code == "empty_fields"));
    }

    #[test]
    fn rejects_duplicate_keys_invalid_keys_and_alias_collisions() {
        let mut schema = sample_schema();
        schema.fields.push(MatrixFieldSpec {
            key: "invoice_no".to_string(),
            label: "Dup Label".to_string(),
            field_type: MatrixFieldType::Text,
            aliases: vec!["invoice number".to_string()],
            required: false,
        });
        schema.fields.push(MatrixFieldSpec {
            key: "BadKey".to_string(),
            label: "  Leading Space".to_string(),
            field_type: MatrixFieldType::Text,
            aliases: vec!["bad\nctrl".to_string()],
            required: false,
        });

        let report = schema.diagnose();
        assert!(!report.valid);
        assert!(
            report
                .issues
                .iter()
                .any(|i| i.code == "duplicate_field_key")
        );
        assert!(report.issues.iter().any(|i| i.code == "term_collision"));
        assert!(report.issues.iter().any(|i| i.code == "invalid_field_key"));
        assert!(report.issues.iter().any(|i| i.code == "invalid_label"));
        assert!(report.issues.iter().any(|i| i.code == "invalid_alias"));
    }

    #[test]
    fn rejects_redundant_and_duplicate_local_aliases() {
        let schema = MatrixTableSchema {
            table_name: "contracts".to_string(),
            fields: vec![MatrixFieldSpec {
                key: "buyer".to_string(),
                label: "Buyer".to_string(),
                field_type: MatrixFieldType::Text,
                aliases: vec!["buyer".to_string(), "买方".to_string(), "买方".to_string()],
                required: true,
            }],
        };
        let report = schema.diagnose();
        assert!(!report.valid);
        assert!(report.issues.iter().any(|i| i.code == "redundant_alias"));
        assert!(report.issues.iter().any(|i| i.code == "duplicate_alias"));
    }
}
