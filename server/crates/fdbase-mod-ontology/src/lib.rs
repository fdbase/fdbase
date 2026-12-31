//! L3 Ontology module (`core.ontology`): Object Types, Link Types, Kinetic Action Types,
//! Object/Link instances, and explicit zero-trust OSP/PSP security policy enforcement.
//!
//! `fdbase-mod-ontology` depends strictly on `fdbase-proto` and `fdbase-platform` — never on
//! other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
pub mod policy;
mod repo;
mod repo_instances;
pub mod service;
mod service_instances;

pub use domain::{
    DEFAULT_QUERY_LIMIT, DEFAULT_SEARCH_LIMIT, MAX_QUERY_LIMIT, MAX_SEARCH_LIMIT,
    OntologyActionDispatch, OntologySearchHit,
};
pub use fdbase_proto::dto::ontology::{
    CreateOntologyActionTypeRequest, CreateOntologyLinkRequest, CreateOntologyLinkTypeRequest,
    CreateOntologyObjectRequest, CreateOntologyObjectTypeRequest, ExecuteOntologyActionRequest,
    OntologyActionRunSummary, OntologyActionTypeSummary, OntologyLinkSummary,
    OntologyLinkTypeSummary, OntologyObjectSummary, OntologyObjectTypeSummary, OntologyOspRule,
    OntologyPropertySpec, OntologyPspRule, QueryOntologyObjectsRequest,
    QueryOntologyObjectsResponse, UpdateOntologyObjectRequest, UpdateOntologyObjectTypeRequest,
};
pub use policy::{
    PspAppliedProperties, apply_psp, can_access_psp_field, can_overwrite_property, can_view_object,
    is_privileged_admin, resolve_role_labels,
};
pub use service::OntologyService;

use fdbase_proto::{FdbModule, ModuleMeta};

/// Static module descriptor for the Ontology L3 module.
pub const ONTOLOGY_MODULE_META: ModuleMeta = ModuleMeta {
    id: "ontology",
    name: "Ontology",
    version: env!("CARGO_PKG_VERSION"),
};

/// Pluggable L3 Ontology module lifecycle handle.
#[derive(Debug, Default, Clone, Copy)]
pub struct OntologyModule;

impl OntologyModule {
    pub const MODULE_ID: &'static str = "ontology";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for OntologyModule {
    fn meta(&self) -> ModuleMeta {
        ONTOLOGY_MODULE_META
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use fdbase_platform::db::DbPool;
    use fdbase_proto::{
        AppError, ApprovalRiskLevel, OntologyActionStatus, OntologyPspMaskKind, OrgId, Principal,
        Role, SessionId, SpaceId, UserId,
    };
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    fn make_principal(org_id: OrgId, user_id: UserId, role: Role, email: &str) -> Principal {
        Principal {
            user_id,
            org_id,
            role,
            email: email.to_string(),
            display_name: email.to_string(),
            session_id: SessionId::new(),
        }
    }

    #[test]
    fn ontology_module_meta_matches_plugin_contract() {
        let module = OntologyModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "ontology");
        assert_eq!(
            fdbase_proto::dto::plugins::plugin_id_for_module(meta.id),
            Some(fdbase_proto::dto::plugins::CORE_PLUGIN_ONTOLOGY)
        );
        assert!(module.on_shutdown().is_ok());
    }

    async fn seed_ontology_org(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, Principal, Principal, SpaceId), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let admin_id = UserId::new();
        let sales_a_id = UserId::new();
        let sales_b_id = UserId::new();
        let space_id = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("ontology-org-{suffix}"))
            .bind(format!("Ontology Org {suffix}"))
            .execute(db.pool())
            .await?;

        let admin_email = format!("admin-{suffix}@fdbase.local");
        let sales_a_email = format!("sales-a-{suffix}@fdbase.local");
        let sales_b_email = format!("sales-b-{suffix}@fdbase.local");

        for (uid, email, role) in [
            (admin_id, &admin_email, "admin"),
            (sales_a_id, &sales_a_email, "member"),
            (sales_b_id, &sales_b_email, "member"),
        ] {
            sqlx::query(
                "INSERT INTO users (id, org_id, email, display_name, password_hash, role) \
                 VALUES ($1, $2, $3, $4, $5, $6)",
            )
            .bind(uid.as_uuid())
            .bind(org_id.as_uuid())
            .bind(email)
            .bind(email)
            .bind("argon2-placeholder")
            .bind(role)
            .execute(db.pool())
            .await?;
        }

        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) \
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("crm-space-{suffix}"))
        .bind("CRM Space")
        .bind(admin_id.as_uuid())
        .execute(db.pool())
        .await?;

        for uid in [sales_a_id, sales_b_id] {
            sqlx::query(
                "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'editor')",
            )
            .bind(space_id.as_uuid())
            .bind(uid.as_uuid())
            .execute(db.pool())
            .await?;
        }

        Ok((
            make_principal(org_id, admin_id, Role::Admin, &admin_email),
            make_principal(org_id, sales_a_id, Role::Member, &sales_a_email),
            make_principal(org_id, sales_b_id, Role::Member, &sales_b_email),
            space_id,
        ))
    }

    #[tokio::test]
    async fn pg17_ontology_osp_psp_red_team_and_kinetic_actions()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let service = OntologyService::new(db.clone());
        let (admin, sales_a, sales_b, space_id) = seed_ontology_org(&db, &suffix).await?;

        // 1. Create CustomerDeal ObjectType with OSP + PSP
        let deal_type = service
            .create_object_type(
                &admin,
                CreateOntologyObjectTypeRequest {
                    space_id,
                    api_name: "customer_deal".into(),
                    display_name: "Customer Deal".into(),
                    description: Some("Enterprise CRM deals with OSP/PSP".into()),
                    primary_key_field: Some("deal_code".into()),
                    properties: vec![
                        OntologyPropertySpec {
                            key: "account_name".into(),
                            name: "Account Name".into(),
                            prop_type: "string".into(),
                            required: true,
                            psp: None,
                        },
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
                            key: "stage".into(),
                            name: "Stage".into(),
                            prop_type: "string".into(),
                            required: false,
                            psp: None,
                        },
                    ],
                    osp_policy: Some(OntologyOspRule {
                        allowed_roles: vec![],
                        restrict_to_owner_for_roles: vec!["editor".into(), "viewer".into()],
                        owner_field: None,
                    }),
                },
            )
            .await?;

        // 2. Seed Deal A (Sales A) and Deal B (Sales B)
        let deal_a = service
            .create_object(
                &admin,
                CreateOntologyObjectRequest {
                    space_id,
                    object_type_id: deal_type.id,
                    external_key: Some("DEAL-A-001".into()),
                    title: "Alpha Logistics Renewal".into(),
                    owner_user_id: Some(sales_a.user_id),
                    properties: json!({
                        "account_name": "Alpha Logistics",
                        "cost_floor": 998877,
                        "contact_phone": "13800138888",
                        "stage": "proposal"
                    }),
                },
            )
            .await?;

        let deal_b = service
            .create_object(
                &admin,
                CreateOntologyObjectRequest {
                    space_id,
                    object_type_id: deal_type.id,
                    external_key: Some("DEAL-B-002".into()),
                    title: "Beta Freight Expansion".into(),
                    owner_user_id: Some(sales_b.user_id),
                    properties: json!({
                        "account_name": "Beta Freight",
                        "cost_floor": 554433,
                        "contact_phone": "13900139999",
                        "stage": "negotiation"
                    }),
                },
            )
            .await?;

        // 3. Admin sees BOTH deals with raw cost_floor and contact_phone
        let admin_q = service
            .query_objects(
                &admin,
                QueryOntologyObjectsRequest {
                    space_id,
                    object_type_id: Some(deal_type.id),
                    object_type_api_name: None,
                    q: None,
                    limit: Some(50),
                },
            )
            .await?;
        assert_eq!(admin_q.total, 2);
        assert_eq!(admin_q.objects.len(), 2);
        let admin_a = admin_q
            .objects
            .iter()
            .find(|o| o.id == deal_a.id)
            .ok_or("admin missing deal_a")?;
        assert_eq!(admin_a.properties["cost_floor"], json!(998877));
        assert_eq!(admin_a.properties["contact_phone"], json!("13800138888"));
        assert!(admin_a.hidden_fields.is_empty());
        assert!(admin_a.masked_fields.is_empty());

        // 4. Sales A sees ONLY Deal A; Deal B is 100% invisible (zero existence oracle!)
        let sales_a_q = service
            .query_objects(
                &sales_a,
                QueryOntologyObjectsRequest {
                    space_id,
                    object_type_id: Some(deal_type.id),
                    object_type_api_name: None,
                    q: None,
                    limit: Some(50),
                },
            )
            .await?;
        assert_eq!(sales_a_q.total, 1);
        assert_eq!(sales_a_q.objects.len(), 1);
        assert_eq!(sales_a_q.objects[0].id, deal_a.id);
        assert!(sales_a_q.objects[0].properties.get("cost_floor").is_none());
        assert_eq!(sales_a_q.objects[0].hidden_fields, vec!["cost_floor"]);
        assert_eq!(
            sales_a_q.objects[0].properties["contact_phone"],
            json!("138****8888")
        );
        assert_eq!(sales_a_q.objects[0].masked_fields, vec!["contact_phone"]);

        // Direct get_object on Deal B as Sales A -> fail-closed 404 NotFound
        let deal_b_get = service.get_object(&sales_a, deal_b.id).await;
        assert!(matches!(deal_b_get, Err(AppError::NotFound(_))));

        // Global search for Deal B as Sales A -> 0 hits
        let deal_b_search = service
            .search_visible_objects(&sales_a, Some(space_id), "Beta Freight", 10)
            .await?;
        assert!(deal_b_search.is_empty());

        // 5. Zero search oracle leak: searching secret cost_floor "998877" as Sales A -> 0 hits!
        let oracle_query = service
            .query_objects(
                &sales_a,
                QueryOntologyObjectsRequest {
                    space_id,
                    object_type_id: Some(deal_type.id),
                    object_type_api_name: None,
                    q: Some("998877".into()),
                    limit: Some(50),
                },
            )
            .await?;
        assert!(oracle_query.objects.is_empty());

        let oracle_global = service
            .search_visible_objects(&sales_a, Some(space_id), "998877", 10)
            .await?;
        assert!(oracle_global.is_empty());

        // Searching visible field "Alpha Logistics" as Sales A -> 1 hit with masked/hidden PSP
        let visible_global = service
            .search_visible_objects(&sales_a, Some(space_id), "Alpha Logistics", 10)
            .await?;
        assert_eq!(visible_global.len(), 1);
        assert_eq!(visible_global[0].object.id, deal_a.id);
        assert!(!visible_global[0].snippet.contains("998877"));
        assert!(!visible_global[0].snippet.contains("13800138888"));

        // 6. Sales A blocked from overwriting PSP-protected cost_floor on Deal A
        let psp_tamper = service
            .update_object(
                &sales_a,
                deal_a.id,
                UpdateOntologyObjectRequest {
                    title: None,
                    owner_user_id: None,
                    properties: Some(json!({"cost_floor": 1})),
                },
            )
            .await;
        assert!(matches!(psp_tamper, Err(AppError::Forbidden(_))));

        // 7. Links OSP check: link between Deal A and Deal B hidden from Sales A, visible to Admin
        let link_type = service
            .create_link_type(
                &admin,
                CreateOntologyLinkTypeRequest {
                    space_id,
                    api_name: "related_deal".into(),
                    display_name: "Related Deal".into(),
                    source_type_id: deal_type.id,
                    target_type_id: deal_type.id,
                    cardinality: Some("many_to_many".into()),
                },
            )
            .await?;
        let _link = service
            .create_link(
                &admin,
                CreateOntologyLinkRequest {
                    space_id,
                    link_type_id: link_type.id,
                    source_object_id: deal_a.id,
                    target_object_id: deal_b.id,
                    metadata_json: None,
                },
            )
            .await?;
        assert_eq!(service.list_links(&admin, space_id, None).await?.len(), 1);
        assert!(
            service
                .list_links(&sales_a, space_id, None)
                .await?
                .is_empty()
        );

        // 8. Kinetic Action with HITL approval gate
        let action_type = service
            .create_action_type(
                &admin,
                CreateOntologyActionTypeRequest {
                    space_id,
                    api_name: "approve_discount".into(),
                    display_name: "Approve Discount".into(),
                    description: Some("Update deal stage after finance sign-off".into()),
                    target_type_id: deal_type.id,
                    requires_approval: Some(true),
                    risk_level: Some(ApprovalRiskLevel::High),
                    allowed_roles: Some(vec!["editor".into(), "admin".into()]),
                    allowed_patch_fields: Some(vec!["stage".into()]),
                },
            )
            .await?;

        // Disallowed patch field rejected
        let bad_patch = service
            .request_action_execution(
                &sales_a,
                action_type.id,
                ExecuteOntologyActionRequest {
                    target_object_id: deal_a.id,
                    params_json: json!({"cost_floor": 100}),
                    note: None,
                },
            )
            .await;
        assert!(matches!(bad_patch, Err(AppError::BadRequest(_))));

        // Valid request creates PendingApproval run
        let dispatch = service
            .request_action_execution(
                &sales_a,
                action_type.id,
                ExecuteOntologyActionRequest {
                    target_object_id: deal_a.id,
                    params_json: json!({"stage": "approved"}),
                    note: Some("Q4 strategic discount".into()),
                },
            )
            .await?;
        let run_id = match dispatch {
            OntologyActionDispatch::NeedsApproval { run, .. } => {
                assert_eq!(run.status, OntologyActionStatus::PendingApproval);
                run.id
            }
            OntologyActionDispatch::Completed(_) => {
                return Err("expected NeedsApproval dispatch".into());
            }
        };

        let completed = service
            .complete_action_approval(&admin, run_id, true, Some("approved by finance"))
            .await?;
        assert_eq!(completed.status, OntologyActionStatus::Executed);

        let updated_deal_a = service.get_object(&admin, deal_a.id).await?;
        assert_eq!(updated_deal_a.properties["stage"], json!("approved"));
        // Untouched raw cost_floor still preserved
        assert_eq!(updated_deal_a.properties["cost_floor"], json!(998877));

        // 9. SpaceDeleteHook cleanup & org teardown
        service
            .delete_space_ontology(admin.org_id, space_id)
            .await?;
        assert!(
            service
                .list_object_types(&admin, space_id)
                .await?
                .is_empty()
        );

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(admin.org_id.as_uuid())
            .execute(db.pool())
            .await?;
        Ok(())
    }
}
