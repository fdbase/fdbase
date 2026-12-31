//! Ontology object CRUD, OSP/PSP query & global search projection, and HITL-gated
//! kinetic action execution methods on `OntologyService`.

use std::collections::HashMap;

use chrono::Utc;
use fdbase_proto::{
    AppError, ApprovalId, CreateOntologyObjectRequest, ExecuteOntologyActionRequest,
    OntologyActionRunId, OntologyActionRunSummary, OntologyActionStatus, OntologyActionTypeId,
    OntologyObjectId, OntologyObjectSummary, OntologyObjectTypeId, OntologyObjectTypeSummary,
    OrgId, Principal, QueryOntologyObjectsRequest, QueryOntologyObjectsResponse, SpaceId,
    SpaceRole, UpdateOntologyObjectRequest,
};

use crate::domain::{
    OntologyActionDispatch, OntologySearchHit, normalize_query_limit, normalize_search_limit,
    validate_action_params, validate_json_object, validate_object_properties,
    validate_or_generate_external_key, validate_title,
};
use crate::policy::{
    apply_psp, can_overwrite_property, can_view_object, is_privileged_admin, matches_any_role,
    resolve_role_labels,
};
use crate::repo::OntologyRepo;
use crate::repo_instances::{
    InsertActionRunParams, InsertObjectParams, RawOntologyObject, UpdateObjectParams,
};
use crate::service::OntologyService;

impl OntologyService {
    // ========================================================================
    // Objects (OSP + PSP enforced)
    // ========================================================================

    pub async fn create_object(
        &self,
        principal: &Principal,
        req: CreateOntologyObjectRequest,
    ) -> Result<OntologyObjectSummary, AppError> {
        let space_role = self.require_space_write(principal, req.space_id).await?;
        let obj_type = self
            .repo
            .get_object_type_by_id(principal.org_id, req.object_type_id)
            .await?;
        if obj_type.space_id != req.space_id {
            return Err(AppError::BadRequest(
                "object_type_id does not belong to the target space".into(),
            ));
        }

        let title = validate_title(&req.title)?;
        let external_key = validate_or_generate_external_key(req.external_key.as_deref())?;
        let properties_json = validate_json_object(req.properties, "properties")?;
        validate_object_properties(&obj_type.properties, &properties_json, true)?;

        let owner_user_id = req.owner_user_id.or(Some(principal.user_id));
        let raw = self
            .repo
            .insert_object(InsertObjectParams {
                id: OntologyObjectId::new(),
                org_id: principal.org_id,
                space_id: req.space_id,
                object_type_id: req.object_type_id,
                external_key,
                title,
                owner_user_id,
                properties_json,
                created_by: principal.user_id,
            })
            .await?;

        let applied = apply_psp(
            principal,
            space_role,
            &obj_type.properties,
            &raw.properties_json,
        );
        Ok(OntologyObjectSummary {
            id: raw.id,
            org_id: raw.org_id,
            space_id: raw.space_id,
            object_type_id: raw.object_type_id,
            object_type_api_name: obj_type.api_name,
            external_key: raw.external_key,
            title: raw.title,
            owner_user_id: raw.owner_user_id,
            properties: applied.properties,
            masked_fields: applied.masked_fields,
            hidden_fields: applied.hidden_fields,
            created_at: raw.created_at,
            updated_at: raw.updated_at,
        })
    }

    /// Fetches a single ontology object; fail-closed `404 NotFound` when OSP denies access.
    pub async fn get_object(
        &self,
        principal: &Principal,
        object_id: OntologyObjectId,
    ) -> Result<OntologyObjectSummary, AppError> {
        let raw = self
            .repo
            .get_raw_object(principal.org_id, object_id)
            .await?;
        let space_role = self.require_space_read(principal, raw.space_id).await?;
        let obj_type = self
            .repo
            .get_object_type_by_id(principal.org_id, raw.object_type_id)
            .await?;

        let Some((summary, _)) = Self::project_object(principal, space_role, &obj_type, &raw)
        else {
            return Err(AppError::NotFound(format!(
                "ontology object '{object_id}' not found"
            )));
        };
        Ok(summary)
    }

    /// Updates an ontology object, enforcing OSP visibility and blocking non-privileged
    /// overwrite of PSP-protected properties.
    pub async fn update_object(
        &self,
        principal: &Principal,
        object_id: OntologyObjectId,
        req: UpdateOntologyObjectRequest,
    ) -> Result<OntologyObjectSummary, AppError> {
        let raw = self
            .repo
            .get_raw_object(principal.org_id, object_id)
            .await?;
        let space_role = self.require_space_write(principal, raw.space_id).await?;
        let obj_type = self
            .repo
            .get_object_type_by_id(principal.org_id, raw.object_type_id)
            .await?;

        if !can_view_object(
            principal,
            space_role,
            &obj_type.osp_policy,
            raw.owner_user_id,
            &raw.properties_json,
        ) {
            return Err(AppError::NotFound(format!(
                "ontology object '{object_id}' not found"
            )));
        }

        let next_title = match req.title {
            Some(v) => validate_title(&v)?,
            None => raw.title,
        };
        let next_owner = match req.owner_user_id {
            Some(next) => {
                if !is_privileged_admin(principal.role, space_role)
                    && Some(next) != raw.owner_user_id
                {
                    return Err(AppError::Forbidden(
                        "only admins may reassign owner_user_id".into(),
                    ));
                }
                Some(next)
            }
            None => raw.owner_user_id,
        };

        let next_properties = match req.properties {
            Some(patch_val) => {
                let patch_val = validate_json_object(patch_val, "properties")?;
                let mut merged = raw.properties_json.as_object().cloned().unwrap_or_default();
                if let Some(patch_map) = patch_val.as_object() {
                    for (key, value) in patch_map {
                        if !can_overwrite_property(principal, space_role, &obj_type.properties, key)
                        {
                            return Err(AppError::Forbidden(format!(
                                "not authorized to modify PSP-protected property '{key}'"
                            )));
                        }
                        merged.insert(key.clone(), value.clone());
                    }
                }
                let merged_val = serde_json::Value::Object(merged);
                validate_object_properties(&obj_type.properties, &merged_val, true)?;
                merged_val
            }
            None => raw.properties_json,
        };

        let updated = self
            .repo
            .update_object(UpdateObjectParams {
                org_id: principal.org_id,
                object_id,
                title: next_title,
                owner_user_id: next_owner,
                properties_json: next_properties,
            })
            .await?;

        let Some((summary, _)) = Self::project_object(principal, space_role, &obj_type, &updated)
        else {
            return Err(AppError::NotFound(format!(
                "ontology object '{object_id}' not found"
            )));
        };
        Ok(summary)
    }

    /// Deletes an ontology object; fail-closed `404 NotFound` if OSP denies visibility.
    pub async fn delete_object(
        &self,
        principal: &Principal,
        object_id: OntologyObjectId,
    ) -> Result<(), AppError> {
        let raw = self
            .repo
            .get_raw_object(principal.org_id, object_id)
            .await?;
        let space_role = self.require_space_write(principal, raw.space_id).await?;
        let obj_type = self
            .repo
            .get_object_type_by_id(principal.org_id, raw.object_type_id)
            .await?;
        if !can_view_object(
            principal,
            space_role,
            &obj_type.osp_policy,
            raw.owner_user_id,
            &raw.properties_json,
        ) {
            return Err(AppError::NotFound(format!(
                "ontology object '{object_id}' not found"
            )));
        }
        self.repo.delete_object(principal.org_id, object_id).await
    }

    /// Queries ontology objects in a space with OSP row filtering, PSP field masking, and
    /// oracle-safe text matching ONLY against `title`, `external_key`, and `searchable_visible_text`.
    pub async fn query_objects(
        &self,
        principal: &Principal,
        req: QueryOntologyObjectsRequest,
    ) -> Result<QueryOntologyObjectsResponse, AppError> {
        let space_role = self.require_space_read(principal, req.space_id).await?;
        let limit = normalize_query_limit(req.limit);

        let filter_type_id = if let Some(tid) = req.object_type_id {
            Some(tid)
        } else if let Some(api_name) = req
            .object_type_api_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let Some(found) = self
                .repo
                .get_object_type_by_api_name(principal.org_id, req.space_id, api_name)
                .await?
            else {
                return Ok(QueryOntologyObjectsResponse {
                    objects: Vec::new(),
                    total: 0,
                    policy_applied: true,
                });
            };
            Some(found.id)
        } else {
            None
        };

        let types = self
            .repo
            .list_object_types(principal.org_id, req.space_id)
            .await?;
        let type_by_id: HashMap<OntologyObjectTypeId, OntologyObjectTypeSummary> =
            types.into_iter().map(|t| (t.id, t)).collect();

        let raw_rows = self
            .repo
            .list_raw_objects_in_space(principal.org_id, req.space_id, filter_type_id)
            .await?;

        let needle = req
            .q
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase);

        let mut matched = Vec::new();
        for raw in &raw_rows {
            let Some(obj_type) = type_by_id.get(&raw.object_type_id) else {
                continue;
            };
            let Some((summary, searchable_visible_text)) =
                Self::project_object(principal, space_role, obj_type, raw)
            else {
                continue;
            };

            if let Some(ref q_lower) = needle {
                let hit = summary.title.to_lowercase().contains(q_lower)
                    || summary.external_key.to_lowercase().contains(q_lower)
                    || searchable_visible_text.to_lowercase().contains(q_lower);
                if !hit {
                    continue;
                }
            }
            matched.push(summary);
        }

        let total = matched.len();
        matched.truncate(limit);
        Ok(QueryOntologyObjectsResponse {
            objects: matched,
            total,
            policy_applied: true,
        })
    }

    /// Global search entry point enforcing space membership, OSP row filter, and PSP snippet masking.
    pub async fn search_visible_objects(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        query: &str,
        limit: usize,
    ) -> Result<Vec<OntologySearchHit>, AppError> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Ok(Vec::new());
        }
        let max_hits = normalize_search_limit(limit);
        let spaces = self
            .repo
            .list_accessible_spaces(Self::access_scope(principal), space_id)
            .await?;

        let mut hits = Vec::new();
        for (sid, space_role) in spaces {
            let types = self.repo.list_object_types(principal.org_id, sid).await?;
            let type_by_id: HashMap<OntologyObjectTypeId, OntologyObjectTypeSummary> =
                types.into_iter().map(|t| (t.id, t)).collect();
            let raw_rows = self
                .repo
                .list_raw_objects_in_space(principal.org_id, sid, None)
                .await?;

            for raw in &raw_rows {
                let Some(obj_type) = type_by_id.get(&raw.object_type_id) else {
                    continue;
                };
                let Some((summary, searchable_visible_text)) =
                    Self::project_object(principal, space_role, obj_type, raw)
                else {
                    continue;
                };

                let title_match = summary.title.to_lowercase().contains(&needle);
                let key_match = summary.external_key.to_lowercase().contains(&needle);
                let props_match = searchable_visible_text.to_lowercase().contains(&needle);
                if !title_match && !key_match && !props_match {
                    continue;
                }

                let score = (if title_match { 100 } else { 0 })
                    + (if key_match { 60 } else { 0 })
                    + (if props_match { 30 } else { 0 });
                let snippet = build_safe_snippet(&summary, &searchable_visible_text);
                hits.push(OntologySearchHit {
                    object: summary,
                    snippet,
                    score,
                });
            }
        }

        hits.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| b.object.updated_at.cmp(&a.object.updated_at))
        });
        hits.truncate(max_hits);
        Ok(hits)
    }

    // ========================================================================
    // Kinetic Actions
    // ========================================================================

    pub async fn request_action_execution(
        &self,
        principal: &Principal,
        action_type_id: OntologyActionTypeId,
        req: ExecuteOntologyActionRequest,
    ) -> Result<OntologyActionDispatch, AppError> {
        let action_type = self
            .repo
            .get_action_type_by_id(principal.org_id, action_type_id)
            .await?;
        let space_role = self
            .require_space_read(principal, action_type.space_id)
            .await?;

        let caller_roles = resolve_role_labels(principal.role, space_role);
        if action_type.allowed_roles.is_empty() {
            if !is_privileged_admin(principal.role, space_role)
                && !matches!(space_role, Some(SpaceRole::Editor))
            {
                return Err(AppError::Forbidden(
                    "not authorized to execute this ontology action".into(),
                ));
            }
        } else if !matches_any_role(&caller_roles, &action_type.allowed_roles) {
            return Err(AppError::Forbidden(
                "caller role is not permitted to execute this ontology action".into(),
            ));
        }

        validate_action_params(&req.params_json, &action_type.allowed_patch_fields)?;

        let target = self
            .repo
            .get_raw_object(principal.org_id, req.target_object_id)
            .await?;
        if target.space_id != action_type.space_id
            || target.object_type_id != action_type.target_type_id
        {
            return Err(AppError::BadRequest(
                "target_object_id does not match action_type target_type_id and space".into(),
            ));
        }

        let obj_type = self
            .repo
            .get_object_type_by_id(principal.org_id, target.object_type_id)
            .await?;
        if !can_view_object(
            principal,
            space_role,
            &obj_type.osp_policy,
            target.owner_user_id,
            &target.properties_json,
        ) {
            return Err(AppError::NotFound(format!(
                "ontology object '{}' not found",
                req.target_object_id
            )));
        }

        if action_type.requires_approval {
            let run = self
                .repo
                .insert_action_run(InsertActionRunParams {
                    id: OntologyActionRunId::new(),
                    org_id: principal.org_id,
                    space_id: action_type.space_id,
                    action_type_id,
                    target_object_id: target.id,
                    status: OntologyActionStatus::PendingApproval,
                    params_json: req.params_json.clone(),
                    result_json: serde_json::json!({ "note": req.note }),
                    requested_by: principal.user_id,
                    error_message: None,
                    executed_at: None,
                })
                .await?;
            let title = format!(
                "Ontology Action: {} on {}",
                action_type.display_name, target.title
            );
            let summary = format!(
                "Execute '{}' ({}) on {} [{}]",
                action_type.display_name, action_type.api_name, target.title, target.external_key
            );
            let payload_json = serde_json::json!({
                "action_run_id": run.id,
                "action_type_id": action_type.id,
                "action_api_name": action_type.api_name,
                "target_object_id": target.id,
                "params": req.params_json,
                "note": req.note,
            });
            return Ok(OntologyActionDispatch::NeedsApproval {
                run,
                title,
                summary,
                risk_level: action_type.risk_level,
                payload_json,
            });
        }

        let applied_fields =
            apply_patch_to_object(&self.repo, principal.org_id, &target, &req.params_json).await?;
        let run = self
            .repo
            .insert_action_run(InsertActionRunParams {
                id: OntologyActionRunId::new(),
                org_id: principal.org_id,
                space_id: action_type.space_id,
                action_type_id,
                target_object_id: target.id,
                status: OntologyActionStatus::Executed,
                params_json: req.params_json,
                result_json: serde_json::json!({
                    "applied_fields": applied_fields,
                    "note": req.note,
                }),
                requested_by: principal.user_id,
                error_message: None,
                executed_at: Some(Utc::now()),
            })
            .await?;
        Ok(OntologyActionDispatch::Completed(run))
    }

    pub async fn attach_action_approval(
        &self,
        org_id: OrgId,
        action_run_id: OntologyActionRunId,
        approval_id: ApprovalId,
    ) -> Result<OntologyActionRunSummary, AppError> {
        self.repo
            .attach_action_approval(org_id, action_run_id, approval_id)
            .await
    }

    pub async fn complete_action_approval(
        &self,
        principal: &Principal,
        action_run_id: OntologyActionRunId,
        approved: bool,
        note: Option<&str>,
    ) -> Result<OntologyActionRunSummary, AppError> {
        let run = self
            .repo
            .get_action_run(principal.org_id, action_run_id)
            .await?;
        let _ = self.require_space_read(principal, run.space_id).await?;
        if run.status != OntologyActionStatus::PendingApproval {
            return Err(AppError::Conflict(format!(
                "action run '{}' is already in status '{}'",
                action_run_id, run.status
            )));
        }

        if !approved {
            return self
                .repo
                .finish_action_run(
                    principal.org_id,
                    action_run_id,
                    OntologyActionStatus::Rejected,
                    serde_json::json!({
                        "approved": false,
                        "reviewer_user_id": principal.user_id,
                        "note": note,
                    }),
                    note.map(str::to_string),
                )
                .await;
        }

        let target = match self
            .repo
            .get_raw_object(principal.org_id, run.target_object_id)
            .await
        {
            Ok(obj) => obj,
            Err(err) => {
                return self
                    .repo
                    .finish_action_run(
                        principal.org_id,
                        action_run_id,
                        OntologyActionStatus::Failed,
                        serde_json::json!({"approved": true, "note": note}),
                        Some(err.to_string()),
                    )
                    .await;
            }
        };

        match apply_patch_to_object(&self.repo, principal.org_id, &target, &run.params_json).await {
            Ok(applied_fields) => {
                self.repo
                    .finish_action_run(
                        principal.org_id,
                        action_run_id,
                        OntologyActionStatus::Executed,
                        serde_json::json!({
                            "approved": true,
                            "reviewer_user_id": principal.user_id,
                            "applied_fields": applied_fields,
                            "note": note,
                        }),
                        None,
                    )
                    .await
            }
            Err(err) => {
                self.repo
                    .finish_action_run(
                        principal.org_id,
                        action_run_id,
                        OntologyActionStatus::Failed,
                        serde_json::json!({"approved": true, "note": note}),
                        Some(err.to_string()),
                    )
                    .await
            }
        }
    }

    pub async fn list_action_runs(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        limit: Option<usize>,
    ) -> Result<Vec<OntologyActionRunSummary>, AppError> {
        let _ = self.require_space_read(principal, space_id).await?;
        let bounded = i64::try_from(normalize_query_limit(limit)).unwrap_or(50);
        self.repo
            .list_action_runs(principal.org_id, space_id, bounded)
            .await
    }
}

async fn apply_patch_to_object(
    repo: &OntologyRepo,
    org_id: OrgId,
    target: &RawOntologyObject,
    params_json: &serde_json::Value,
) -> Result<Vec<String>, AppError> {
    let mut merged = target
        .properties_json
        .as_object()
        .cloned()
        .unwrap_or_default();
    let mut applied_fields = Vec::new();
    if let Some(patch_map) = params_json.as_object() {
        for (key, value) in patch_map {
            merged.insert(key.clone(), value.clone());
            applied_fields.push(key.clone());
        }
    }
    applied_fields.sort();
    let _ = repo
        .update_object(UpdateObjectParams {
            org_id,
            object_id: target.id,
            title: target.title.clone(),
            owner_user_id: target.owner_user_id,
            properties_json: serde_json::Value::Object(merged),
        })
        .await?;
    Ok(applied_fields)
}

fn build_safe_snippet(summary: &OntologyObjectSummary, searchable_visible_text: &str) -> String {
    let mut snippet = format!(
        "[{}] {} ({})",
        summary.object_type_api_name, summary.title, summary.external_key
    );
    let trimmed = searchable_visible_text.trim();
    if !trimmed.is_empty() {
        snippet.push_str(" — ");
        let truncated: String = trimmed.chars().take(160).collect();
        snippet.push_str(&truncated);
    }
    snippet
}
