//! View protection (lock enforcement), personal view visibility filtering,
//! and sanitized public Form View extraction/validation.

use std::collections::{HashMap, HashSet};

use fdbase_proto::dto::tables::{
    PublicFormFieldView, TableDetail, TableFieldView, TableSummary, TableViewConfig,
};
use fdbase_proto::{AppError, UserId};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::domain::validate_record_data;
use crate::fields::StrongFieldType;

/// Filters out personal views (`owner_user_id` set to another user) from a [`TableSummary`].
pub fn filter_personal_views_on_summary(summary: &mut TableSummary, viewer_user_id: UserId) {
    let viewer_uuid = viewer_user_id.as_uuid();
    summary
        .views
        .retain(|v| v.owner_user_id.is_none_or(|owner| owner == viewer_uuid));

    if let Value::Array(items) = &mut summary.views_json {
        items.retain(|item| view_visible_to_user(item, viewer_uuid));
    }
}

/// Returns `true` if a raw JSON view object is visible to `viewer_uuid`.
#[must_use]
pub fn view_visible_to_user(view_val: &Value, viewer_uuid: Uuid) -> bool {
    let Some(owner_raw) = view_val.get("owner_user_id").and_then(Value::as_str) else {
        return true;
    };
    let trimmed = owner_raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    Uuid::parse_str(trimmed).is_ok_and(|owner| owner == viewer_uuid)
}

/// Enforces view lock & personal view ownership policies on `PATCH /api/v1/tables/{id}/views`.
///
/// - Locked existing views (`locked == true`) cannot be modified or deleted unless the caller
///   explicitly unlocks them (`locked == false`) with editor/owner permission.
/// - Unchanged locked views pass through cleanly so unlocked sibling views can be edited.
/// - Personal views owned by another user are preserved automatically when omitted by a non-owner,
///   and cannot be mutated by non-owners unless `is_admin_or_owner` is `true`.
pub fn enforce_view_lock_and_merge_personal(
    existing_views_json: &Value,
    incoming_views_json: Value,
    actor_user_id: UserId,
    is_admin_or_owner: bool,
) -> Result<Value, AppError> {
    let Some(mut incoming_arr) = incoming_views_json.as_array().cloned() else {
        return Err(AppError::BadRequest("views must be a JSON array".into()));
    };

    let mut incoming_by_id: HashMap<String, &Value> = HashMap::new();
    for item in &incoming_arr {
        if let Some(id) = item.get("id").and_then(Value::as_str) {
            incoming_by_id.insert(id.to_string(), item);
        }
    }

    let actor_uuid = actor_user_id.as_uuid();
    let mut preserved_other_personal: Vec<Value> = Vec::new();

    if let Some(existing_arr) = existing_views_json.as_array() {
        for existing in existing_arr {
            let Some(id) = existing.get("id").and_then(Value::as_str) else {
                continue;
            };
            let existing_owner = existing
                .get("owner_user_id")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s.trim()).ok());
            let owned_by_other = existing_owner.is_some_and(|owner| owner != actor_uuid);
            let existing_locked = existing
                .get("locked")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            match incoming_by_id.get(id).copied() {
                None => {
                    if owned_by_other {
                        // Hidden personal view belonging to another user: preserve silently.
                        preserved_other_personal.push(existing.clone());
                    } else if existing_locked {
                        return Err(AppError::Forbidden(format!(
                            "view '{id}' is locked; unlock it before deleting"
                        )));
                    }
                }
                Some(incoming) => {
                    if owned_by_other && !is_admin_or_owner && incoming != existing {
                        return Err(AppError::Forbidden(format!(
                            "personal view '{id}' can only be modified by its owner or an admin"
                        )));
                    }
                    if existing_locked {
                        let explicitly_unlocked = incoming
                            .get("locked")
                            .and_then(Value::as_bool)
                            .is_some_and(|locked| !locked);
                        if !explicitly_unlocked && incoming != existing {
                            return Err(AppError::Forbidden(format!(
                                "view '{id}' is locked; unlock it before modifying its configuration"
                            )));
                        }
                    }
                }
            }
        }
    }

    incoming_arr.extend(preserved_other_personal);
    Ok(Value::Array(incoming_arr))
}

/// Sanitized public Form View resolution result.
#[derive(Debug, Clone)]
pub struct ResolvedPublicForm {
    pub view_id: String,
    pub form_config: Value,
    pub fields: Vec<PublicFormFieldView>,
    pub allowed_keys: HashSet<String>,
    pub required_keys: HashSet<String>,
    pub success_message: String,
}

/// Resolves a public `Form` view with `allow_public_submit == true` from a table,
/// returning ONLY sanitized editable fields (zero records, zero internal IDs).
pub fn resolve_public_form_view(
    detail: &TableDetail,
    requested_view_id: Option<&str>,
) -> Result<ResolvedPublicForm, AppError> {
    let views =
        detail.table.views_json.as_array().ok_or_else(|| {
            AppError::NotFound("no public form view configured on this table".into())
        })?;

    let requested = requested_view_id.map(str::trim).filter(|s| !s.is_empty());

    let matched = views.iter().find(|v| {
        let Some(obj) = v.as_object() else {
            return false;
        };
        if obj.get("kind").and_then(Value::as_str) != Some("form") {
            return false;
        }
        // Personal views cannot be publicly submitted.
        if obj
            .get("owner_user_id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            return false;
        }
        let allow_public = obj
            .get("form_config")
            .and_then(|fc| fc.get("allow_public_submit"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !allow_public {
            return false;
        }
        if let Some(target_id) = requested {
            obj.get("id").and_then(Value::as_str) == Some(target_id)
        } else {
            true
        }
    });

    let Some(view_obj) = matched.and_then(Value::as_object) else {
        return Err(AppError::NotFound(
            "public form view not found or public submission is disabled".into(),
        ));
    };

    let view_id = view_obj
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("form")
        .to_string();
    let form_config = view_obj
        .get("form_config")
        .cloned()
        .unwrap_or_else(|| json!({}));

    let visible_keys: Option<Vec<String>> = form_config
        .get("visible_field_keys")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .filter(|list| !list.is_empty());

    let form_required: HashSet<String> = form_config
        .get("required_field_keys")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let mut fields_out = Vec::new();
    let mut allowed_keys = HashSet::new();
    let mut required_keys = HashSet::new();

    for field in &detail.fields {
        let strong = StrongFieldType::from_field(field);
        if strong.is_computed() || strong == StrongFieldType::Button {
            continue;
        }
        if let Some(ref visible) = visible_keys
            && !visible.iter().any(|k| k == &field.key)
        {
            continue;
        }
        let is_required = field.required || form_required.contains(&field.key);
        allowed_keys.insert(field.key.clone());
        if is_required {
            required_keys.insert(field.key.clone());
        }
        fields_out.push(PublicFormFieldView {
            key: field.key.clone(),
            name: field.name.clone(),
            field_type: field.field_type,
            required: is_required,
            options_json: sanitize_public_field_options(&field.options_json),
        });
    }

    let success_message = form_config
        .get("success_message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Submitted successfully")
        .to_string();

    Ok(ResolvedPublicForm {
        view_id,
        form_config,
        fields: fields_out,
        allowed_keys,
        required_keys,
        success_message,
    })
}

fn sanitize_public_field_options(options_json: &Value) -> Value {
    let Some(map) = options_json.as_object() else {
        return json!({});
    };
    let mut safe = Map::new();
    for (k, v) in map {
        // Strip internal cross-table / workflow / webhook identifiers from public form schemas.
        if matches!(
            k.as_str(),
            "target_table_id"
                | "relation_target"
                | "reverse_field_key"
                | "workflow_id"
                | "webhook_url"
                | "prompt"
        ) {
            continue;
        }
        safe.insert(k.clone(), v.clone());
    }
    Value::Object(safe)
}

/// Validates a public form submission against visible editable fields and form-level required keys.
pub fn validate_public_form_submission(
    all_fields: &[TableFieldView],
    form: &ResolvedPublicForm,
    submitted: &Value,
) -> Result<Map<String, Value>, AppError> {
    let Some(obj) = submitted.as_object() else {
        return Err(AppError::BadRequest(
            "form submission data must be a JSON object".into(),
        ));
    };

    for key in obj.keys() {
        if !form.allowed_keys.contains(key) {
            return Err(AppError::BadRequest(format!(
                "field '{key}' is not editable in this public form"
            )));
        }
    }

    // Build filtered field list with form-level required flags applied.
    let mut effective_fields = Vec::new();
    for f in all_fields {
        if form.allowed_keys.contains(&f.key) {
            let mut cloned = f.clone();
            if form.required_keys.contains(&f.key) {
                cloned.required = true;
            }
            effective_fields.push(cloned);
        }
    }

    validate_record_data(&effective_fields, submitted, true)
}

/// Normalizes optional extra fields on [`TableViewConfig`] during `validate_views`.
pub(crate) fn normalize_view_config_extras(view: TableViewConfig) -> TableViewConfig {
    let hidden_fields = view.hidden_fields.map(|list| {
        list.into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    });
    let field_widths = view.field_widths.map(|map| {
        map.into_iter()
            .map(|(k, w)| (k, w.clamp(60, 1200)))
            .collect()
    });
    TableViewConfig {
        end_date_field: view
            .end_date_field
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        hidden_fields,
        field_widths,
        ..view
    }
}
