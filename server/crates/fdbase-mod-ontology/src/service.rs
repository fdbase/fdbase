//! PostgreSQL 17 backed Ontology service (`OntologyService`): Schema CRUD (Object Types,
//! Link Types, Action Types), Links CRUD (with OSP on both endpoints), and space cleanup.

use std::collections::HashMap;

use fdbase_platform::db::DbPool;
use fdbase_proto::{
    AppError, ApprovalRiskLevel, CreateOntologyActionTypeRequest, CreateOntologyLinkRequest,
    CreateOntologyLinkTypeRequest, CreateOntologyObjectTypeRequest, OntologyActionTypeId,
    OntologyActionTypeSummary, OntologyLinkId, OntologyLinkSummary, OntologyLinkTypeId,
    OntologyLinkTypeSummary, OntologyObjectId, OntologyObjectSummary, OntologyObjectTypeId,
    OntologyObjectTypeSummary, OrgId, Principal, Role, SpaceId, SpaceRole,
    UpdateOntologyObjectTypeRequest,
};

use crate::domain::{
    normalize_role_list, validate_api_name, validate_cardinality, validate_description,
    validate_display_name, validate_json_object, validate_osp_rule, validate_patch_fields,
    validate_primary_key_field, validate_property_specs,
};
use crate::policy::{apply_psp, can_view_object, is_privileged_admin};
use crate::repo::{
    AccessScope, InsertActionTypeParams, InsertLinkTypeParams, InsertObjectTypeParams,
    OntologyRepo, UpdateObjectTypeParams,
};
use crate::repo_instances::{InsertLinkParams, RawOntologyObject};

/// PostgreSQL 17 Ontology service enforcing strict `org_id`, space membership, OSP, and PSP.
#[derive(Debug, Clone)]
pub struct OntologyService {
    pub(crate) repo: OntologyRepo,
}

impl OntologyService {
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self {
            repo: OntologyRepo::new(db),
        }
    }

    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
    }

    pub(crate) fn access_scope(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    pub(crate) async fn require_space_read(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Option<SpaceRole>, AppError> {
        self.repo
            .resolve_space_access(Self::access_scope(principal), space_id)
            .await
    }

    pub(crate) async fn require_space_write(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Option<SpaceRole>, AppError> {
        let space_role = self.require_space_read(principal, space_id).await?;
        let can_write = is_privileged_admin(principal.role, space_role)
            || matches!(space_role, Some(SpaceRole::Editor));
        if !can_write {
            return Err(AppError::Forbidden(
                "space editor or admin role required for write operations".into(),
            ));
        }
        Ok(space_role)
    }

    pub(crate) fn project_object(
        principal: &Principal,
        space_role: Option<SpaceRole>,
        obj_type: &OntologyObjectTypeSummary,
        raw: &RawOntologyObject,
    ) -> Option<(OntologyObjectSummary, String)> {
        if !can_view_object(
            principal,
            space_role,
            &obj_type.osp_policy,
            raw.owner_user_id,
            &raw.properties_json,
        ) {
            return None;
        }
        let applied = apply_psp(
            principal,
            space_role,
            &obj_type.properties,
            &raw.properties_json,
        );
        let summary = OntologyObjectSummary {
            id: raw.id,
            org_id: raw.org_id,
            space_id: raw.space_id,
            object_type_id: raw.object_type_id,
            object_type_api_name: obj_type.api_name.clone(),
            external_key: raw.external_key.clone(),
            title: raw.title.clone(),
            owner_user_id: raw.owner_user_id,
            properties: applied.properties,
            masked_fields: applied.masked_fields,
            hidden_fields: applied.hidden_fields,
            created_at: raw.created_at,
            updated_at: raw.updated_at,
        };
        Some((summary, applied.searchable_visible_text))
    }

    // ========================================================================
    // Object Types
    // ========================================================================

    pub async fn list_object_types(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<OntologyObjectTypeSummary>, AppError> {
        let _ = self.require_space_read(principal, space_id).await?;
        self.repo
            .list_object_types(principal.org_id, space_id)
            .await
    }

    pub async fn get_object_type(
        &self,
        principal: &Principal,
        object_type_id: OntologyObjectTypeId,
    ) -> Result<OntologyObjectTypeSummary, AppError> {
        let obj_type = self
            .repo
            .get_object_type_by_id(principal.org_id, object_type_id)
            .await?;
        let _ = self
            .require_space_read(principal, obj_type.space_id)
            .await?;
        Ok(obj_type)
    }

    pub async fn create_object_type(
        &self,
        principal: &Principal,
        req: CreateOntologyObjectTypeRequest,
    ) -> Result<OntologyObjectTypeSummary, AppError> {
        let _ = self.require_space_write(principal, req.space_id).await?;
        let api_name = validate_api_name(&req.api_name)?;
        let display_name = validate_display_name(&req.display_name)?;
        let description = validate_description(req.description.as_deref().unwrap_or(""))?;
        let primary_key_field = validate_primary_key_field(req.primary_key_field.as_deref())?;
        let properties = validate_property_specs(req.properties)?;
        let osp_policy = validate_osp_rule(req.osp_policy.unwrap_or_default())?;

        self.repo
            .insert_object_type(InsertObjectTypeParams {
                id: OntologyObjectTypeId::new(),
                org_id: principal.org_id,
                space_id: req.space_id,
                api_name,
                display_name,
                description,
                primary_key_field,
                properties,
                osp_policy,
            })
            .await
    }

    pub async fn update_object_type(
        &self,
        principal: &Principal,
        object_type_id: OntologyObjectTypeId,
        req: UpdateOntologyObjectTypeRequest,
    ) -> Result<OntologyObjectTypeSummary, AppError> {
        let existing = self
            .repo
            .get_object_type_by_id(principal.org_id, object_type_id)
            .await?;
        let _ = self
            .require_space_write(principal, existing.space_id)
            .await?;

        let display_name = match req.display_name {
            Some(v) => validate_display_name(&v)?,
            None => existing.display_name,
        };
        let description = match req.description {
            Some(v) => validate_description(&v)?,
            None => existing.description,
        };
        let properties = match req.properties {
            Some(v) => validate_property_specs(v)?,
            None => existing.properties,
        };
        let osp_policy = match req.osp_policy {
            Some(v) => validate_osp_rule(v)?,
            None => existing.osp_policy,
        };

        self.repo
            .update_object_type(UpdateObjectTypeParams {
                org_id: principal.org_id,
                object_type_id,
                display_name,
                description,
                properties,
                osp_policy,
            })
            .await
    }

    pub async fn delete_object_type(
        &self,
        principal: &Principal,
        object_type_id: OntologyObjectTypeId,
    ) -> Result<(), AppError> {
        let existing = self
            .repo
            .get_object_type_by_id(principal.org_id, object_type_id)
            .await?;
        let _ = self
            .require_space_write(principal, existing.space_id)
            .await?;
        self.repo
            .delete_object_type(principal.org_id, object_type_id)
            .await
    }

    // ========================================================================
    // Link Types
    // ========================================================================

    pub async fn list_link_types(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<OntologyLinkTypeSummary>, AppError> {
        let _ = self.require_space_read(principal, space_id).await?;
        self.repo.list_link_types(principal.org_id, space_id).await
    }

    pub async fn create_link_type(
        &self,
        principal: &Principal,
        req: CreateOntologyLinkTypeRequest,
    ) -> Result<OntologyLinkTypeSummary, AppError> {
        let _ = self.require_space_write(principal, req.space_id).await?;
        let api_name = validate_api_name(&req.api_name)?;
        let display_name = validate_display_name(&req.display_name)?;
        let cardinality = validate_cardinality(req.cardinality.as_deref())?;

        let source = self
            .repo
            .get_object_type_by_id(principal.org_id, req.source_type_id)
            .await?;
        let target = self
            .repo
            .get_object_type_by_id(principal.org_id, req.target_type_id)
            .await?;
        if source.space_id != req.space_id || target.space_id != req.space_id {
            return Err(AppError::BadRequest(
                "source_type_id and target_type_id must belong to the target space".into(),
            ));
        }

        self.repo
            .insert_link_type(InsertLinkTypeParams {
                id: OntologyLinkTypeId::new(),
                org_id: principal.org_id,
                space_id: req.space_id,
                api_name,
                display_name,
                source_type_id: req.source_type_id,
                target_type_id: req.target_type_id,
                cardinality,
            })
            .await
    }

    pub async fn delete_link_type(
        &self,
        principal: &Principal,
        link_type_id: OntologyLinkTypeId,
    ) -> Result<(), AppError> {
        let existing = self
            .repo
            .get_link_type_by_id(principal.org_id, link_type_id)
            .await?;
        let _ = self
            .require_space_write(principal, existing.space_id)
            .await?;
        self.repo
            .delete_link_type(principal.org_id, link_type_id)
            .await
    }

    // ========================================================================
    // Action Types
    // ========================================================================

    pub async fn list_action_types(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<OntologyActionTypeSummary>, AppError> {
        let _ = self.require_space_read(principal, space_id).await?;
        self.repo
            .list_action_types(principal.org_id, space_id)
            .await
    }

    pub async fn create_action_type(
        &self,
        principal: &Principal,
        req: CreateOntologyActionTypeRequest,
    ) -> Result<OntologyActionTypeSummary, AppError> {
        let _ = self.require_space_write(principal, req.space_id).await?;
        let api_name = validate_api_name(&req.api_name)?;
        let display_name = validate_display_name(&req.display_name)?;
        let description = validate_description(req.description.as_deref().unwrap_or(""))?;
        let allowed_roles = normalize_role_list(req.allowed_roles.unwrap_or_default())?;
        let allowed_patch_fields =
            validate_patch_fields(req.allowed_patch_fields.unwrap_or_default())?;

        let target = self
            .repo
            .get_object_type_by_id(principal.org_id, req.target_type_id)
            .await?;
        if target.space_id != req.space_id {
            return Err(AppError::BadRequest(
                "target_type_id must belong to the target space".into(),
            ));
        }

        self.repo
            .insert_action_type(InsertActionTypeParams {
                id: OntologyActionTypeId::new(),
                org_id: principal.org_id,
                space_id: req.space_id,
                api_name,
                display_name,
                description,
                target_type_id: req.target_type_id,
                requires_approval: req.requires_approval.unwrap_or(true),
                risk_level: req.risk_level.unwrap_or(ApprovalRiskLevel::High),
                allowed_roles,
                allowed_patch_fields,
            })
            .await
    }

    pub async fn delete_action_type(
        &self,
        principal: &Principal,
        action_type_id: OntologyActionTypeId,
    ) -> Result<(), AppError> {
        let existing = self
            .repo
            .get_action_type_by_id(principal.org_id, action_type_id)
            .await?;
        let _ = self
            .require_space_write(principal, existing.space_id)
            .await?;
        self.repo
            .delete_action_type(principal.org_id, action_type_id)
            .await
    }

    // ========================================================================
    // Links (OSP enforced on BOTH endpoints)
    // ========================================================================

    pub async fn list_links(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        object_id: Option<OntologyObjectId>,
    ) -> Result<Vec<OntologyLinkSummary>, AppError> {
        let space_role = self.require_space_read(principal, space_id).await?;
        let links = self
            .repo
            .list_links(principal.org_id, space_id, object_id)
            .await?;
        if links.is_empty() {
            return Ok(Vec::new());
        }

        let types = self
            .repo
            .list_object_types(principal.org_id, space_id)
            .await?;
        let type_by_id: HashMap<OntologyObjectTypeId, OntologyObjectTypeSummary> =
            types.into_iter().map(|t| (t.id, t)).collect();
        let mut vis_cache: HashMap<OntologyObjectId, bool> = HashMap::new();
        let mut out = Vec::with_capacity(links.len());

        for link in links {
            let src_ok = self
                .is_object_visible_cached(
                    principal,
                    space_role,
                    link.source_object_id,
                    &type_by_id,
                    &mut vis_cache,
                )
                .await?;
            let dst_ok = if src_ok {
                self.is_object_visible_cached(
                    principal,
                    space_role,
                    link.target_object_id,
                    &type_by_id,
                    &mut vis_cache,
                )
                .await?
            } else {
                false
            };
            if src_ok && dst_ok {
                out.push(link);
            }
        }
        Ok(out)
    }

    async fn is_object_visible_cached(
        &self,
        principal: &Principal,
        space_role: Option<SpaceRole>,
        object_id: OntologyObjectId,
        type_by_id: &HashMap<OntologyObjectTypeId, OntologyObjectTypeSummary>,
        cache: &mut HashMap<OntologyObjectId, bool>,
    ) -> Result<bool, AppError> {
        if let Some(&cached) = cache.get(&object_id) {
            return Ok(cached);
        }
        let Ok(raw) = self.repo.get_raw_object(principal.org_id, object_id).await else {
            cache.insert(object_id, false);
            return Ok(false);
        };
        let visible = type_by_id.get(&raw.object_type_id).is_some_and(|ot| {
            can_view_object(
                principal,
                space_role,
                &ot.osp_policy,
                raw.owner_user_id,
                &raw.properties_json,
            )
        });
        cache.insert(object_id, visible);
        Ok(visible)
    }

    pub async fn create_link(
        &self,
        principal: &Principal,
        req: CreateOntologyLinkRequest,
    ) -> Result<OntologyLinkSummary, AppError> {
        let space_role = self.require_space_write(principal, req.space_id).await?;
        let link_type = self
            .repo
            .get_link_type_by_id(principal.org_id, req.link_type_id)
            .await?;
        if link_type.space_id != req.space_id {
            return Err(AppError::BadRequest(
                "link_type_id does not belong to target space".into(),
            ));
        }

        let src = self
            .repo
            .get_raw_object(principal.org_id, req.source_object_id)
            .await?;
        let dst = self
            .repo
            .get_raw_object(principal.org_id, req.target_object_id)
            .await?;
        if src.space_id != req.space_id || dst.space_id != req.space_id {
            return Err(AppError::BadRequest(
                "source and target objects must belong to target space".into(),
            ));
        }
        if src.object_type_id != link_type.source_type_id
            || dst.object_type_id != link_type.target_type_id
        {
            return Err(AppError::BadRequest(
                "source/target object types do not match link_type definition".into(),
            ));
        }

        let src_type = self
            .repo
            .get_object_type_by_id(principal.org_id, src.object_type_id)
            .await?;
        let dst_type = self
            .repo
            .get_object_type_by_id(principal.org_id, dst.object_type_id)
            .await?;
        if !can_view_object(
            principal,
            space_role,
            &src_type.osp_policy,
            src.owner_user_id,
            &src.properties_json,
        ) || !can_view_object(
            principal,
            space_role,
            &dst_type.osp_policy,
            dst.owner_user_id,
            &dst.properties_json,
        ) {
            return Err(AppError::NotFound(
                "source or target ontology object not found".into(),
            ));
        }

        let metadata_json = validate_json_object(
            req.metadata_json.unwrap_or_else(|| serde_json::json!({})),
            "metadata_json",
        )?;

        self.repo
            .insert_link(InsertLinkParams {
                id: OntologyLinkId::new(),
                org_id: principal.org_id,
                space_id: req.space_id,
                link_type_id: req.link_type_id,
                source_object_id: req.source_object_id,
                target_object_id: req.target_object_id,
                metadata_json,
            })
            .await
    }

    pub async fn delete_link(
        &self,
        principal: &Principal,
        link_id: OntologyLinkId,
    ) -> Result<(), AppError> {
        let link = self.repo.get_link_by_id(principal.org_id, link_id).await?;
        let _ = self.require_space_write(principal, link.space_id).await?;
        self.repo.delete_link(principal.org_id, link_id).await
    }

    /// Explicit `SpaceDeleteHook` cleanup deleting all ontology records in `(org_id, space_id)`.
    pub async fn delete_space_ontology(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        self.repo.delete_space_ontology(org_id, space_id).await
    }
}
