//! Pure domain logic, visibility isolation, and cross-trust-domain `TrustCeiling` (ADR-0012).

use fdbase_proto::dto::approvals::{TrustCeiling, TrustCeilingEvaluation};
use fdbase_proto::dto::comm::{
    CommIdentityKind, CommProtocol, CommSpaceKind, MessageVisibility, UpsertChannelBindingRequest,
};
use fdbase_proto::{AppError, SpaceRole};
use serde_json::{Value, json};

pub fn normalize_display_name(raw: &str) -> Result<String, AppError> {
    let s = raw.trim();
    if s.is_empty() || s.chars().count() > 120 {
        return Err(AppError::BadRequest(
            "display_name must be 1..=120 chars".into(),
        ));
    }
    Ok(s.to_string())
}

pub fn validate_json_object(raw: Option<Value>, field: &str) -> Result<Value, AppError> {
    match raw {
        None => Ok(json!({})),
        Some(v) if v.is_object() => Ok(v),
        Some(_) => Err(AppError::BadRequest(format!(
            "{field} must be a JSON object"
        ))),
    }
}

pub fn normalize_topic_slug(
    k: CommSpaceKind,
    raw: Option<&str>,
) -> Result<Option<String>, AppError> {
    let Some(s) = (k == CommSpaceKind::Topic)
        .then_some(raw)
        .flatten()
        .map(|v| v.trim().trim_start_matches('#').trim())
        .filter(|v| !v.is_empty())
    else {
        return Ok(None);
    };
    let n = s.to_lowercase();
    if n.chars().count() > 64
        || !n
            .chars()
            .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
    {
        return Err(AppError::BadRequest("invalid topic_slug".into()));
    }
    Ok(Some(n))
}

pub fn normalize_channel_binding(
    req: &UpsertChannelBindingRequest,
) -> Result<(String, String, String, bool, Value), AppError> {
    let ad = req
        .adapter_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| req.protocol.as_str());
    let h = req.external_handle.trim();
    if ad.chars().count() > 64 || h.is_empty() || h.chars().count() > 255 {
        return Err(AppError::BadRequest(
            "invalid channel binding handle".into(),
        ));
    }
    let handle = if req.protocol == CommProtocol::Email {
        h.to_ascii_lowercase()
    } else {
        h.to_string()
    };
    let label = req
        .display_label
        .as_deref()
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let meta = validate_json_object(req.metadata_json.clone(), "metadata_json")?;
    Ok((
        ad.to_ascii_lowercase(),
        handle,
        label,
        req.is_primary.unwrap_or(false),
        meta,
    ))
}

const fn is_external(p: CommProtocol, sender: Option<CommIdentityKind>) -> bool {
    !matches!(p, CommProtocol::Native) || matches!(sender, Some(CommIdentityKind::External))
}

#[must_use]
pub fn evaluate_comm_trust_ceiling(
    p: CommProtocol,
    sender: Option<CommIdentityKind>,
    role: SpaceRole,
    up: Option<TrustCeiling>,
) -> TrustCeilingEvaluation {
    let caller = TrustCeiling::from_space_role(role);
    let src = if is_external(p, sender) {
        TrustCeiling::from_trigger_source("external")
    } else {
        caller
    };
    TrustCeilingEvaluation::evaluate(src, caller, up)
}

pub fn validate_post_visibility(
    vis: MessageVisibility,
    p: CommProtocol,
    sender: Option<CommIdentityKind>,
    root: Option<MessageVisibility>,
) -> Result<(), AppError> {
    if vis == MessageVisibility::InternalOnly && is_external(p, sender) {
        return Err(AppError::Forbidden(
            "external senders cannot post internal_only messages".into(),
        ));
    }
    if root == Some(MessageVisibility::InternalOnly) && vis != MessageVisibility::InternalOnly {
        return Err(AppError::Forbidden(
            "internal_only threads require internal_only replies".into(),
        ));
    }
    Ok(())
}

#[must_use]
pub const fn viewer_can_see_internal(v: Option<CommIdentityKind>) -> bool {
    !matches!(v, Some(CommIdentityKind::External))
}

pub fn attach_trust_ceiling_metadata(meta: &mut Value, eval: TrustCeilingEvaluation) {
    let Some(obj) = meta.as_object_mut() else {
        return;
    };
    let eff = eval.effective_ceiling.as_str();
    obj.insert("trust_ceiling".into(), json!({ "source_ceiling": eval.source_ceiling.as_str(), "effective_ceiling": eff, "held": eval.held, "allow_always_stripped": eval.allow_always_stripped }));
    if eval.held {
        obj.insert("held_ceiling".into(), json!(eff));
        obj.insert(
            "trust_ceiling_held".into(),
            json!(eval.allow_always_stripped),
        );
    }
}

#[cfg(test)]
#[path = "comm_test.rs"]
mod comm_test;
