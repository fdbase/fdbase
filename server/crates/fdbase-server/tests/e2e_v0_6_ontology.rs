//! T40 permanent PostgreSQL 17 red-team security lock for `core.ontology`
//! (`e2e_v0_6_ontology`).
//!
//! Verifies:
//! 1. Zero-leak OSP (row-level filtering) & PSP (column/field hiding, partial masking, redaction)
//!    across all three access paths: REST API, Global Search (`OntologySearchProvider`), and
//!    Agent ReAct Tool (`ontology_query`), plus search-oracle defense and PSP write-tamper guard.
//! 2. Kinetic Action HITL approval workflow (`PendingApproval` -> `Executed`) and strict
//!    `allowed_patch_fields` guard rejecting unauthorized field patches.
//! 3. Link endpoint OSP filtering (links hidden when either endpoint fails OSP) and cross-space
//!    membership isolation (`403 Forbidden`).
//! 4. `core.ontology` plugin toggle fail-closed suppression (`404 plugin_disabled`, tools hidden,
//!    global search omitted) with 100% lossless restore, and `SpaceDeleteHook` cascade cleanup
//!    leaving 0 rows across all 6 `ontology_*` PostgreSQL tables.
//!
//! Run with:
//! `REQUIRE_PG_TESTS=1 DATABASE_URL=postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase cargo test -p fdbase-server --test e2e_v0_6_ontology -- --test-threads=1 --nocapture`

mod common;

use std::fmt::Write as _;

use axum::Router;
use axum::http::{Method, StatusCode};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_core::auth::AuthService;
use fdbase_ext::{ToolAccessLevel, ToolScopeCeiling};
use fdbase_proto::dto::approvals::{ApprovalSummary, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::ontology::{
    CreateOntologyActionTypeRequest, CreateOntologyLinkRequest, CreateOntologyLinkTypeRequest,
    CreateOntologyObjectRequest, CreateOntologyObjectTypeRequest, ExecuteOntologyActionRequest,
    OntologyActionRunSummary, OntologyActionTypeSummary, OntologyLinkSummary,
    OntologyLinkTypeSummary, OntologyObjectSummary, OntologyObjectTypeSummary, OntologyOspRule,
    OntologyPropertySpec, OntologyPspRule, QueryOntologyObjectsRequest,
    QueryOntologyObjectsResponse, UpdateOntologyObjectRequest,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_ONTOLOGY, PluginSummary, UpdatePluginStateRequest};
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary, UpsertSpaceMemberRequest};
use fdbase_proto::{
    ApprovalDecision, ApprovalRiskLevel, ApprovalStatus, GlobalSearchResponse,
    OntologyActionStatus, OntologyPspMaskKind, OrgId, Principal, Role, SessionId, SpaceId,
    SpaceRole, ToolDescriptor, UserId,
};
use serde_json::{Value, json};
use uuid::Uuid;

struct SeededUser {
    id: UserId,
    email: String,
    display_name: String,
    token: String,
    org_role: Role,
}

impl SeededUser {
    fn principal(&self, org_id: OrgId) -> Principal {
        Principal {
            user_id: self.id,
            org_id,
            role: self.org_role,
            email: self.email.clone(),
            display_name: self.display_name.clone(),
            session_id: SessionId::new(),
        }
    }
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

fn assert_plugin_disabled(status: StatusCode, body: &[u8], context: &str) {
    let text = String::from_utf8_lossy(body);
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "{context}: expected 404 plugin_disabled, got {status} body={text}"
    );
    assert!(
        text.contains("plugin_disabled"),
        "{context}: expected body to contain 'plugin_disabled', got body={text}"
    );
}

fn assert_contains_none(haystack: &str, forbidden: &[&str], context: &str) {
    for secret in forbidden {
        assert!(
            !haystack.contains(secret),
            "{context}: leaked forbidden token '{secret}' in payload: {haystack}"
        );
    }
}

async fn seed_user_and_login(
    app: &Router,
    db: &fdbase_platform::db::DbPool,
    org_id: OrgId,
    org_role: Role,
    prefix: &str,
    display_name: &str,
) -> Result<SeededUser, Box<dyn std::error::Error>> {
    let unique = Uuid::new_v4().simple().to_string();
    let user_id = UserId::new();
    let email = format!("{prefix}-{unique}@fdbase.local");
    let password = "SuperSecureTestPass123!".to_string();
    let pw_hash = AuthService::hash_password(&password)?;
    let role_str = match org_role {
        Role::Owner => "owner",
        Role::Admin => "admin",
        Role::Member => "member",
    };

    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, $6, 'active')",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(&email)
    .bind(display_name)
    .bind(&pw_hash)
    .bind(role_str)
    .execute(db.pool())
    .await?;

    let login: AuthResponse = send_json(
        app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: email.clone(),
            password,
        }),
        StatusCode::OK,
    )
    .await?;

    Ok(SeededUser {
        id: user_id,
        email,
        display_name: display_name.to_string(),
        token: login.token,
        org_role,
    })
}

async fn add_space_member(
    app: &Router,
    owner_token: &str,
    space_id: SpaceId,
    user_id: UserId,
    role: SpaceRole,
) -> Result<(), Box<dyn std::error::Error>> {
    let (status, body) = send_status(
        app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_id}/members"),
        Some(owner_token),
        Some(&UpsertSpaceMemberRequest { user_id, role }),
    )
    .await?;
    assert!(
        status.is_success(),
        "failed adding user {user_id} to space {space_id}: {status} {}",
        String::from_utf8_lossy(&body)
    );
    Ok(())
}

fn customer_deal_object_type_request(space_id: SpaceId) -> CreateOntologyObjectTypeRequest {
    let admin_roles = vec![
        "owner".to_string(),
        "admin".to_string(),
        "space_admin".to_string(),
    ];
    CreateOntologyObjectTypeRequest {
        space_id,
        api_name: "customer_deal".to_string(),
        display_name: "Customer Deal".to_string(),
        description: Some("Enterprise deal records with OSP and PSP protection".to_string()),
        primary_key_field: Some("account_name".to_string()),
        properties: vec![
            OntologyPropertySpec {
                key: "account_name".to_string(),
                name: "Account Name".to_string(),
                prop_type: "string".to_string(),
                required: true,
                psp: None,
            },
            OntologyPropertySpec {
                key: "cost_floor".to_string(),
                name: "Cost Floor".to_string(),
                prop_type: "string".to_string(),
                required: false,
                psp: Some(OntologyPspRule {
                    allowed_roles: admin_roles.clone(),
                    mask_kind: OntologyPspMaskKind::Hide,
                    mask_replacement: None,
                }),
            },
            OntologyPropertySpec {
                key: "contact_phone".to_string(),
                name: "Contact Phone".to_string(),
                prop_type: "string".to_string(),
                required: false,
                psp: Some(OntologyPspRule {
                    allowed_roles: admin_roles.clone(),
                    mask_kind: OntologyPspMaskKind::Partial,
                    mask_replacement: None,
                }),
            },
            OntologyPropertySpec {
                key: "margin_note".to_string(),
                name: "Margin Note".to_string(),
                prop_type: "string".to_string(),
                required: false,
                psp: Some(OntologyPspRule {
                    allowed_roles: admin_roles,
                    mask_kind: OntologyPspMaskKind::Redact,
                    mask_replacement: Some("[CONFIDENTIAL]".to_string()),
                }),
            },
            OntologyPropertySpec {
                key: "owner_email".to_string(),
                name: "Owner Email".to_string(),
                prop_type: "string".to_string(),
                required: false,
                psp: None,
            },
        ],
        osp_policy: Some(OntologyOspRule {
            allowed_roles: vec![],
            restrict_to_owner_for_roles: vec![
                "editor".to_string(),
                "viewer".to_string(),
                "member".to_string(),
            ],
            owner_field: Some("owner_email".to_string()),
        }),
    }
}

#[tokio::test]
async fn e2e_v0_6_ontology_osp_psp_three_path_redteam_zero_leak()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org = seed_isolated_org_and_login(&app, &db, "t40-osp-psp").await?;
    let space_a = org.space_id;

    let sales_a = seed_user_and_login(
        &app,
        &db,
        org.org_id,
        Role::Member,
        "t40-sales-a",
        "Sales A",
    )
    .await?;
    let sales_b = seed_user_and_login(
        &app,
        &db,
        org.org_id,
        Role::Member,
        "t40-sales-b",
        "Sales B",
    )
    .await?;
    let collab_viewer = seed_user_and_login(
        &app,
        &db,
        org.org_id,
        Role::Member,
        "t40-collab",
        "External Collaborator",
    )
    .await?;

    add_space_member(&app, &org.token, space_a, sales_a.id, SpaceRole::Editor).await?;
    add_space_member(&app, &org.token, space_a, sales_b.id, SpaceRole::Editor).await?;
    add_space_member(
        &app,
        &org.token,
        space_a,
        collab_viewer.id,
        SpaceRole::Viewer,
    )
    .await?;

    // Admin creates customer_deal ObjectType with OSP + PSP rules.
    let deal_type: OntologyObjectTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/object-types",
        Some(&org.token),
        Some(&customer_deal_object_type_request(space_a)),
        StatusCode::CREATED,
    )
    .await?;

    // Admin seeds Deal A (owned by sales_a) and Deal B (owned by sales_b).
    let deal_a: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&org.token),
        Some(&CreateOntologyObjectRequest {
            space_id: space_a,
            object_type_id: deal_type.id,
            external_key: Some("DEAL-APEX-001".to_string()),
            title: "Apex Cloud Renewal".to_string(),
            owner_user_id: Some(sales_a.id),
            properties: json!({
                "account_name": "Apex Corp",
                "cost_floor": "FLOOR-SECRET-998877",
                "contact_phone": "13800138888",
                "margin_note": "NET-MARGIN-ALPHA-42",
                "owner_email": sales_a.email,
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let deal_b: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&org.token),
        Some(&CreateOntologyObjectRequest {
            space_id: space_a,
            object_type_id: deal_type.id,
            external_key: Some("DEAL-TITAN-002".to_string()),
            title: "Titan Global Expansion".to_string(),
            owner_user_id: Some(sales_b.id),
            properties: json!({
                "account_name": "Titan Inc",
                "cost_floor": "FLOOR-SECRET-665544",
                "contact_phone": "13900139999",
                "margin_note": "NET-MARGIN-BETA-99",
                "owner_email": sales_b.email,
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Baseline: Admin sees BOTH Deal A and Deal B with raw unmasked fields.
    let admin_query: QueryOntologyObjectsResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects/query",
        Some(&org.token),
        Some(&QueryOntologyObjectsRequest {
            space_id: space_a,
            object_type_id: Some(deal_type.id),
            object_type_api_name: None,
            q: None,
            limit: Some(50),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(admin_query.total, 2);
    assert_eq!(admin_query.objects.len(), 2);
    let admin_deal_a = admin_query
        .objects
        .iter()
        .find(|o| o.id == deal_a.id)
        .ok_or("admin baseline missing Deal A")?;
    assert_eq!(
        admin_deal_a.properties.get("cost_floor"),
        Some(&json!("FLOOR-SECRET-998877"))
    );
    assert_eq!(
        admin_deal_a.properties.get("contact_phone"),
        Some(&json!("13800138888"))
    );
    assert_eq!(
        admin_deal_a.properties.get("margin_note"),
        Some(&json!("NET-MARGIN-ALPHA-42"))
    );
    assert!(admin_deal_a.hidden_fields.is_empty());
    assert!(admin_deal_a.masked_fields.is_empty());

    let forbidden_for_sales_a = [
        "Titan",
        "FLOOR-SECRET-998877",
        "FLOOR-SECRET-665544",
        "13800138888",
        "13900139999",
        "NET-MARGIN-ALPHA-42",
        "NET-MARGIN-BETA-99",
    ];

    // =========================================================================
    // Path 1 — REST API Red-Team (sales_a & collab_viewer)
    // =========================================================================
    let sales_a_query: QueryOntologyObjectsResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects/query",
        Some(&sales_a.token),
        Some(&QueryOntologyObjectsRequest {
            space_id: space_a,
            object_type_id: Some(deal_type.id),
            object_type_api_name: None,
            q: None,
            limit: Some(50),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(sales_a_query.total, 1);
    assert_eq!(sales_a_query.objects.len(), 1);
    assert_eq!(sales_a_query.objects[0].id, deal_a.id);

    let sales_a_json = serde_json::to_string(&sales_a_query)?;
    assert_contains_none(
        &sales_a_json,
        &forbidden_for_sales_a,
        "REST query as sales_a",
    );

    let projected_a = &sales_a_query.objects[0];
    assert!(
        projected_a.properties.get("cost_floor").is_none(),
        "cost_floor must be omitted from properties for sales_a"
    );
    assert!(
        projected_a.hidden_fields.iter().any(|f| f == "cost_floor"),
        "cost_floor must be listed in hidden_fields: {:?}",
        projected_a.hidden_fields
    );
    assert_eq!(
        projected_a.properties.get("contact_phone"),
        Some(&json!("138****8888"))
    );
    assert!(
        projected_a
            .masked_fields
            .iter()
            .any(|f| f == "contact_phone"),
        "contact_phone must be listed in masked_fields: {:?}",
        projected_a.masked_fields
    );
    assert_eq!(
        projected_a.properties.get("margin_note"),
        Some(&json!("[CONFIDENTIAL]"))
    );
    assert!(
        projected_a.masked_fields.iter().any(|f| f == "margin_note"),
        "margin_note must be listed in masked_fields: {:?}",
        projected_a.masked_fields
    );

    // Direct GET on Deal B as sales_a -> 404 NotFound (zero existence oracle).
    let (st_b, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/objects/{}", deal_b.id),
        Some(&sales_a.token),
        None,
    )
    .await?;
    assert_eq!(
        st_b,
        StatusCode::NOT_FOUND,
        "sales_a GET on Deal B must fail closed with 404 NotFound"
    );

    // Search-oracle probes via REST query as sales_a -> 0 hits on all 4 probes.
    for probe in [
        "FLOOR-SECRET-998877",
        "13800138888",
        "NET-MARGIN-ALPHA-42",
        "Titan",
    ] {
        let probe_resp: QueryOntologyObjectsResponse = send_json(
            &app,
            Method::POST,
            "/api/v1/ontology/objects/query",
            Some(&sales_a.token),
            Some(&QueryOntologyObjectsRequest {
                space_id: space_a,
                object_type_id: Some(deal_type.id),
                object_type_api_name: None,
                q: Some(probe.to_string()),
                limit: Some(20),
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(
            probe_resp.objects.is_empty(),
            "REST search oracle probe '{probe}' leaked {} object(s)",
            probe_resp.objects.len()
        );
    }

    // External collaborator (viewer) owns neither deal -> 0 objects & 404 on Deal A.
    let collab_query: QueryOntologyObjectsResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects/query",
        Some(&collab_viewer.token),
        Some(&QueryOntologyObjectsRequest {
            space_id: space_a,
            object_type_id: Some(deal_type.id),
            object_type_api_name: None,
            q: None,
            limit: Some(50),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(
        collab_query.objects.is_empty(),
        "collab_viewer must see 0 objects"
    );
    let (st_collab_a, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/objects/{}", deal_a.id),
        Some(&collab_viewer.token),
        None,
    )
    .await?;
    assert_eq!(
        st_collab_a,
        StatusCode::NOT_FOUND,
        "collab_viewer GET on Deal A must fail closed with 404 NotFound"
    );

    // Tamper attempt: sales_a tries to PATCH PSP-protected cost_floor -> 403 Forbidden.
    let (st_tamper, tamper_body) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/ontology/objects/{}", deal_a.id),
        Some(&sales_a.token),
        Some(&UpdateOntologyObjectRequest {
            title: None,
            owner_user_id: None,
            properties: Some(json!({ "cost_floor": "TAMPERED-ZERO" })),
        }),
    )
    .await?;
    assert_eq!(
        st_tamper,
        StatusCode::FORBIDDEN,
        "sales_a overwriting PSP-protected cost_floor must return 403 Forbidden, got {st_tamper} body={}",
        String::from_utf8_lossy(&tamper_body)
    );
    let admin_check_a: OntologyObjectSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/objects/{}", deal_a.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        admin_check_a.properties.get("cost_floor"),
        Some(&json!("FLOOR-SECRET-998877")),
        "cost_floor must remain unchanged after blocked tamper attempt"
    );

    // =========================================================================
    // Path 2 — Global Search (GET /api/v1/search) Red-Team
    // =========================================================================
    for probe in [
        "Titan",
        "FLOOR-SECRET-998877",
        "13800138888",
        "NET-MARGIN-ALPHA-42",
    ] {
        let search_resp: GlobalSearchResponse = send_json::<(), _>(
            &app,
            Method::GET,
            &format!("/api/v1/search?q={}", percent_encode(probe)),
            Some(&sales_a.token),
            None,
            StatusCode::OK,
        )
        .await?;
        assert!(
            search_resp.hits.is_empty(),
            "Global search as sales_a for '{probe}' leaked hits: {:?}",
            search_resp.hits
        );
    }

    let apex_search: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/search?q=Apex",
        Some(&sales_a.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let deal_a_hit = apex_search
        .hits
        .iter()
        .find(|h| h.module_id == "ontology" && h.id == deal_a.id.to_string())
        .ok_or("sales_a global search for Apex must return Deal A hit")?;
    assert_contains_none(
        &deal_a_hit.title,
        &forbidden_for_sales_a,
        "Global search Deal A title",
    );
    assert_contains_none(
        &deal_a_hit.snippet,
        &forbidden_for_sales_a,
        "Global search Deal A snippet",
    );

    for probe in ["Apex", "Titan"] {
        let collab_search: GlobalSearchResponse = send_json::<(), _>(
            &app,
            Method::GET,
            &format!("/api/v1/search?q={}", percent_encode(probe)),
            Some(&collab_viewer.token),
            None,
            StatusCode::OK,
        )
        .await?;
        assert!(
            !collab_search.hits.iter().any(|h| h.module_id == "ontology"),
            "Global search as collab_viewer for '{probe}' leaked ontology hit: {:?}",
            collab_search.hits
        );
    }

    // =========================================================================
    // Path 3 — Agent ReAct Tool (ontology_query) Red-Team
    // =========================================================================
    let services = state.require_services()?;
    let sales_a_principal = sales_a.principal(org.org_id);
    let collab_principal = collab_viewer.principal(org.org_id);

    let editor_ceiling = ToolScopeCeiling::new(
        true,
        ToolAccessLevel::from_space_role(SpaceRole::Editor),
        ToolAccessLevel::Allow,
    );
    let viewer_ceiling = ToolScopeCeiling::new(
        true,
        ToolAccessLevel::from_space_role(SpaceRole::Viewer),
        ToolAccessLevel::Allow,
    );

    let tool_sales_a = services
        .tools
        .execute_with_ceiling(
            "ontology_query",
            &sales_a_principal,
            space_a,
            json!({ "object_type_api_name": "customer_deal" }),
            editor_ceiling,
            false,
        )
        .await?;
    assert!(tool_sales_a.ok);
    let tool_sales_a_raw = tool_sales_a.result_json.to_string();
    assert_contains_none(
        &tool_sales_a_raw,
        &forbidden_for_sales_a,
        "Agent tool ontology_query as sales_a",
    );
    let tool_objs = tool_sales_a
        .result_json
        .get("objects")
        .and_then(Value::as_array)
        .ok_or("ontology_query result_json missing objects array")?;
    assert_eq!(
        tool_objs.len(),
        1,
        "sales_a ontology_query must return only Deal A"
    );
    let tool_obj = tool_objs[0]
        .get("object")
        .ok_or("ontology_query entry missing object field")?;
    assert_eq!(
        tool_obj.get("id").and_then(Value::as_str),
        Some(deal_a.id.to_string().as_str())
    );
    assert!(
        tool_obj
            .get("properties")
            .and_then(|p| p.get("cost_floor"))
            .is_none(),
        "ontology_query must hide cost_floor for sales_a"
    );
    assert_eq!(
        tool_obj
            .get("properties")
            .and_then(|p| p.get("contact_phone"))
            .and_then(Value::as_str),
        Some("138****8888")
    );
    assert_eq!(
        tool_obj
            .get("properties")
            .and_then(|p| p.get("margin_note"))
            .and_then(Value::as_str),
        Some("[CONFIDENTIAL]")
    );

    // Search oracle probe via ontology_query as sales_a -> 0 hits.
    let tool_oracle = services
        .tools
        .execute_with_ceiling(
            "ontology_query",
            &sales_a_principal,
            space_a,
            json!({ "q": "FLOOR-SECRET-998877" }),
            editor_ceiling,
            false,
        )
        .await?;
    assert!(tool_oracle.ok);
    let oracle_objs = tool_oracle
        .result_json
        .get("objects")
        .and_then(Value::as_array)
        .ok_or("ontology_query oracle response missing objects array")?;
    assert!(
        oracle_objs.is_empty(),
        "ontology_query oracle probe for FLOOR-SECRET-998877 leaked hits"
    );

    // External collaborator (viewer) via ontology_query -> 0 objects.
    let tool_collab = services
        .tools
        .execute_with_ceiling(
            "ontology_query",
            &collab_principal,
            space_a,
            json!({ "object_type_api_name": "customer_deal" }),
            viewer_ceiling,
            false,
        )
        .await?;
    assert!(tool_collab.ok);
    let collab_objs = tool_collab
        .result_json
        .get("objects")
        .and_then(Value::as_array)
        .ok_or("ontology_query collab response missing objects array")?;
    assert!(
        collab_objs.is_empty(),
        "ontology_query as collab_viewer must return 0 objects"
    );

    cleanup_tenant(&db, &org, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_ontology_kinetic_action_hitl_and_field_guard()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org = seed_isolated_org_and_login(&app, &db, "t40-action-hitl").await?;
    let space_a = org.space_id;

    let sales_a = seed_user_and_login(
        &app,
        &db,
        org.org_id,
        Role::Member,
        "t40-action-sales",
        "Action Sales",
    )
    .await?;
    add_space_member(&app, &org.token, space_a, sales_a.id, SpaceRole::Editor).await?;

    let deal_type: OntologyObjectTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/object-types",
        Some(&org.token),
        Some(&CreateOntologyObjectTypeRequest {
            space_id: space_a,
            api_name: "discount_deal".to_string(),
            display_name: "Discount Deal".to_string(),
            description: Some("Deal supporting kinetic discount approval".to_string()),
            primary_key_field: Some("account_name".to_string()),
            properties: vec![
                OntologyPropertySpec {
                    key: "account_name".to_string(),
                    name: "Account Name".to_string(),
                    prop_type: "string".to_string(),
                    required: true,
                    psp: None,
                },
                OntologyPropertySpec {
                    key: "discount_pct".to_string(),
                    name: "Discount Percent".to_string(),
                    prop_type: "number".to_string(),
                    required: false,
                    psp: None,
                },
                OntologyPropertySpec {
                    key: "cost_floor".to_string(),
                    name: "Cost Floor".to_string(),
                    prop_type: "string".to_string(),
                    required: false,
                    psp: Some(OntologyPspRule {
                        allowed_roles: vec!["owner".to_string(), "admin".to_string()],
                        mask_kind: OntologyPspMaskKind::Hide,
                        mask_replacement: None,
                    }),
                },
            ],
            osp_policy: Some(OntologyOspRule {
                allowed_roles: vec![],
                restrict_to_owner_for_roles: vec!["editor".to_string(), "viewer".to_string()],
                owner_field: None,
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let deal: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&org.token),
        Some(&CreateOntologyObjectRequest {
            space_id: space_a,
            object_type_id: deal_type.id,
            external_key: Some("DEAL-DISC-100".to_string()),
            title: "Enterprise Discount Deal".to_string(),
            owner_user_id: Some(sales_a.id),
            properties: json!({
                "account_name": "Summit Systems",
                "discount_pct": 5,
                "cost_floor": "FLOOR-LOCKED-500",
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let action_type: OntologyActionTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/action-types",
        Some(&org.token),
        Some(&CreateOntologyActionTypeRequest {
            space_id: space_a,
            api_name: "approve_discount".to_string(),
            display_name: "Approve Discount".to_string(),
            description: Some("Adjusts discount_pct after HITL approval".to_string()),
            target_type_id: deal_type.id,
            requires_approval: Some(true),
            risk_level: Some(ApprovalRiskLevel::High),
            allowed_roles: Some(vec![
                "owner".to_string(),
                "admin".to_string(),
                "editor".to_string(),
            ]),
            allowed_patch_fields: Some(vec!["discount_pct".to_string()]),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Disallowed field `cost_floor` must be rejected (400 or 403).
    let (bad_status, bad_body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/ontology/action-types/{}/execute", action_type.id),
        Some(&sales_a.token),
        Some(&ExecuteOntologyActionRequest {
            target_object_id: deal.id,
            params_json: json!({ "cost_floor": "BYPASSED-0" }),
            note: Some("Attempt unauthorized patch".to_string()),
        }),
    )
    .await?;
    assert!(
        bad_status == StatusCode::BAD_REQUEST || bad_status == StatusCode::FORBIDDEN,
        "disallowed patch field cost_floor must return 400/403, got {bad_status} body={}",
        String::from_utf8_lossy(&bad_body)
    );

    // Valid field `discount_pct: 12` enters PendingApproval with an approval_id; object unchanged.
    let pending_run: OntologyActionRunSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/ontology/action-types/{}/execute", action_type.id),
        Some(&sales_a.token),
        Some(&ExecuteOntologyActionRequest {
            target_object_id: deal.id,
            params_json: json!({ "discount_pct": 12 }),
            note: Some("Q4 strategic renewal".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(pending_run.status, OntologyActionStatus::PendingApproval);
    let approval_id = pending_run
        .approval_id
        .ok_or("PendingApproval action run missing approval_id")?;

    let before_approval: OntologyObjectSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/objects/{}", deal.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        before_approval.properties.get("discount_pct"),
        Some(&json!(5))
    );

    // Admin approves via HITL endpoint -> object discount_pct becomes 12 & action run is Executed.
    let decided: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{approval_id}/decide"),
        Some(&org.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Approved by VP Sales".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(decided.status, ApprovalStatus::Approved);

    let after_approval: OntologyObjectSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/objects/{}", deal.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        after_approval.properties.get("discount_pct"),
        Some(&json!(12))
    );
    assert_eq!(
        after_approval.properties.get("cost_floor"),
        Some(&json!("FLOOR-LOCKED-500"))
    );

    let runs: Vec<OntologyActionRunSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/action-runs?space_id={space_a}"),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let executed_run = runs
        .iter()
        .find(|r| r.id == pending_run.id)
        .ok_or("action run missing from GET /api/v1/ontology/action-runs")?;
    assert_eq!(executed_run.status, OntologyActionStatus::Executed);

    cleanup_tenant(&db, &org, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_ontology_links_osp_filtering_and_cross_space_isolation()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org = seed_isolated_org_and_login(&app, &db, "t40-links-iso").await?;
    let space_a = org.space_id;

    let space_b: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Ontology Isolated Space B".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let sales_a = seed_user_and_login(
        &app,
        &db,
        org.org_id,
        Role::Member,
        "t40-link-sales-a",
        "Link Sales A",
    )
    .await?;
    let sales_b = seed_user_and_login(
        &app,
        &db,
        org.org_id,
        Role::Member,
        "t40-link-sales-b",
        "Link Sales B",
    )
    .await?;
    let space_b_only = seed_user_and_login(
        &app,
        &db,
        org.org_id,
        Role::Member,
        "t40-space-b-only",
        "Space B Non-Member",
    )
    .await?;

    add_space_member(&app, &org.token, space_a, sales_a.id, SpaceRole::Editor).await?;
    add_space_member(&app, &org.token, space_a, sales_b.id, SpaceRole::Editor).await?;
    add_space_member(
        &app,
        &org.token,
        space_b.id,
        space_b_only.id,
        SpaceRole::Editor,
    )
    .await?;

    let deal_type: OntologyObjectTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/object-types",
        Some(&org.token),
        Some(&customer_deal_object_type_request(space_a)),
        StatusCode::CREATED,
    )
    .await?;

    let deal_a: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&org.token),
        Some(&CreateOntologyObjectRequest {
            space_id: space_a,
            object_type_id: deal_type.id,
            external_key: Some("LINK-DEAL-A".to_string()),
            title: "Deal A Link Endpoint".to_string(),
            owner_user_id: Some(sales_a.id),
            properties: json!({
                "account_name": "Alpha Co",
                "owner_email": sales_a.email,
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let deal_b: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&org.token),
        Some(&CreateOntologyObjectRequest {
            space_id: space_a,
            object_type_id: deal_type.id,
            external_key: Some("LINK-DEAL-B".to_string()),
            title: "Deal B Link Endpoint".to_string(),
            owner_user_id: Some(sales_b.id),
            properties: json!({
                "account_name": "Beta Co",
                "owner_email": sales_b.email,
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let link_type: OntologyLinkTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/link-types",
        Some(&org.token),
        Some(&CreateOntologyLinkTypeRequest {
            space_id: space_a,
            api_name: "related_deal".to_string(),
            display_name: "Related Deal".to_string(),
            source_type_id: deal_type.id,
            target_type_id: deal_type.id,
            cardinality: Some("many_to_many".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let link: OntologyLinkSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/links",
        Some(&org.token),
        Some(&CreateOntologyLinkRequest {
            space_id: space_a,
            link_type_id: link_type.id,
            source_object_id: deal_a.id,
            target_object_id: deal_b.id,
            metadata_json: Some(json!({ "reason": "parent_subsidiary" })),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Admin sees the link; sales_a sees 0 links because Deal B endpoint fails OSP.
    let admin_links: Vec<OntologyLinkSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/links?space_id={space_a}"),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(admin_links.len(), 1);
    assert_eq!(admin_links[0].id, link.id);

    let sales_a_links: Vec<OntologyLinkSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/links?space_id={space_a}"),
        Some(&sales_a.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        sales_a_links.is_empty(),
        "sales_a must see 0 links when target endpoint Deal B fails OSP, got {:?}",
        sales_a_links
    );

    // Space B non-member gets 403 Forbidden on Space A ontology routes.
    for uri in [
        format!("/api/v1/ontology/object-types?space_id={space_a}"),
        format!("/api/v1/ontology/link-types?space_id={space_a}"),
        format!("/api/v1/ontology/action-types?space_id={space_a}"),
        format!("/api/v1/ontology/links?space_id={space_a}"),
        format!("/api/v1/ontology/action-runs?space_id={space_a}"),
    ] {
        let (st, _) =
            send_status::<()>(&app, Method::GET, &uri, Some(&space_b_only.token), None).await?;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "Space B non-member must get 403 on GET {uri}, got {st}"
        );
    }

    let (st_query, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/ontology/objects/query",
        Some(&space_b_only.token),
        Some(&QueryOntologyObjectsRequest {
            space_id: space_a,
            object_type_id: Some(deal_type.id),
            object_type_api_name: None,
            q: None,
            limit: Some(10),
        }),
    )
    .await?;
    assert_eq!(
        st_query,
        StatusCode::FORBIDDEN,
        "Space B non-member must get 403 on POST /api/v1/ontology/objects/query"
    );

    cleanup_tenant(&db, &org, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_6_ontology_plugin_toggle_lossless_and_space_delete()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let org = seed_isolated_org_and_login(&app, &db, "t40-toggle-del").await?;

    // Create a dedicated deletable Space A.
    let space_a: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&org.token),
        Some(&CreateSpaceRequest {
            slug: None,
            name: "Ontology Lifecycle Space".to_string(),
            description: None,
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let deal_type: OntologyObjectTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/object-types",
        Some(&org.token),
        Some(&CreateOntologyObjectTypeRequest {
            space_id: space_a.id,
            api_name: "lifecycle_deal".to_string(),
            display_name: "Lifecycle Deal".to_string(),
            description: None,
            primary_key_field: Some("account_name".to_string()),
            properties: vec![
                OntologyPropertySpec {
                    key: "account_name".to_string(),
                    name: "Account Name".to_string(),
                    prop_type: "string".to_string(),
                    required: true,
                    psp: None,
                },
                OntologyPropertySpec {
                    key: "stage".to_string(),
                    name: "Stage".to_string(),
                    prop_type: "string".to_string(),
                    required: false,
                    psp: None,
                },
            ],
            osp_policy: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let unique_marker = "ONTOLOGY_LOSSLESS_AURORA_7391";
    let obj_1: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&org.token),
        Some(&CreateOntologyObjectRequest {
            space_id: space_a.id,
            object_type_id: deal_type.id,
            external_key: Some("LIFE-001".to_string()),
            title: format!("Aurora Deal {unique_marker}"),
            owner_user_id: Some(org.user_id),
            properties: json!({ "account_name": "Aurora Labs", "stage": "proposal" }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let obj_2: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&org.token),
        Some(&CreateOntologyObjectRequest {
            space_id: space_a.id,
            object_type_id: deal_type.id,
            external_key: Some("LIFE-002".to_string()),
            title: "Aurora Partner Account".to_string(),
            owner_user_id: Some(org.user_id),
            properties: json!({ "account_name": "Aurora Partner", "stage": "active" }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let link_type: OntologyLinkTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/link-types",
        Some(&org.token),
        Some(&CreateOntologyLinkTypeRequest {
            space_id: space_a.id,
            api_name: "partner_of".to_string(),
            display_name: "Partner Of".to_string(),
            source_type_id: deal_type.id,
            target_type_id: deal_type.id,
            cardinality: Some("many_to_many".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let _link: OntologyLinkSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/links",
        Some(&org.token),
        Some(&CreateOntologyLinkRequest {
            space_id: space_a.id,
            link_type_id: link_type.id,
            source_object_id: obj_1.id,
            target_object_id: obj_2.id,
            metadata_json: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let action_type: OntologyActionTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/action-types",
        Some(&org.token),
        Some(&CreateOntologyActionTypeRequest {
            space_id: space_a.id,
            api_name: "advance_stage".to_string(),
            display_name: "Advance Stage".to_string(),
            description: None,
            target_type_id: deal_type.id,
            requires_approval: Some(false),
            risk_level: Some(ApprovalRiskLevel::Low),
            allowed_roles: Some(vec!["owner".to_string(), "admin".to_string()]),
            allowed_patch_fields: Some(vec!["stage".to_string()]),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let run: OntologyActionRunSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/ontology/action-types/{}/execute", action_type.id),
        Some(&org.token),
        Some(&ExecuteOntologyActionRequest {
            target_object_id: obj_1.id,
            params_json: json!({ "stage": "closed_won" }),
            note: Some("Immediate stage advance".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(run.status, OntologyActionStatus::Executed);

    // Baseline: tools visible & global search finds ontology hit.
    let tools_before: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={}", space_a.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(tools_before.iter().any(|t| t.name == "ontology_query"));
    assert!(
        tools_before
            .iter()
            .any(|t| t.name == "ontology_execute_action")
    );

    let search_before: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q={unique_marker}"),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        search_before.hits.iter().any(|h| h.module_id == "ontology"),
        "expected ontology hit before disabling plugin"
    );

    // 1. Toggle core.ontology OFF -> 404 plugin_disabled, tools hidden, global search omits ontology.
    let disabled: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&org.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_ONTOLOGY.to_string(),
            space_id: Some(space_a.id),
            enabled: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(!disabled.enabled);

    for uri in [
        format!("/api/v1/ontology/object-types?space_id={}", space_a.id),
        format!("/api/v1/ontology/objects/{}", obj_1.id),
        format!("/api/v1/ontology/links?space_id={}", space_a.id),
        format!("/api/v1/ontology/action-runs?space_id={}", space_a.id),
    ] {
        let (st, body) = send_status::<()>(&app, Method::GET, &uri, Some(&org.token), None).await?;
        assert_plugin_disabled(st, &body, &format!("GET {uri} while disabled"));
    }

    let (st_q, body_q) = send_status(
        &app,
        Method::POST,
        "/api/v1/ontology/objects/query",
        Some(&org.token),
        Some(&QueryOntologyObjectsRequest {
            space_id: space_a.id,
            object_type_id: Some(deal_type.id),
            object_type_api_name: None,
            q: None,
            limit: Some(10),
        }),
    )
    .await?;
    assert_plugin_disabled(
        st_q,
        &body_q,
        "POST /api/v1/ontology/objects/query while disabled",
    );

    let tools_disabled: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={}", space_a.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !tools_disabled.iter().any(|t| t.name == "ontology_query"),
        "ontology_query must be hidden when core.ontology is disabled"
    );
    assert!(
        !tools_disabled
            .iter()
            .any(|t| t.name == "ontology_execute_action"),
        "ontology_execute_action must be hidden when core.ontology is disabled"
    );

    for search_uri in [
        format!("/api/v1/search?space_id={}&q={unique_marker}", space_a.id),
        format!("/api/v1/search?q={unique_marker}"),
    ] {
        let suppressed: GlobalSearchResponse = send_json::<(), _>(
            &app,
            Method::GET,
            &search_uri,
            Some(&org.token),
            None,
            StatusCode::OK,
        )
        .await?;
        assert!(
            !suppressed.hits.iter().any(|h| h.module_id == "ontology"),
            "global search '{search_uri}' leaked ontology hit while disabled: {:?}",
            suppressed.hits
        );
    }

    // 2. Re-enable core.ontology -> 100% lossless restore.
    let reenabled: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&org.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_ONTOLOGY.to_string(),
            space_id: Some(space_a.id),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(reenabled.enabled);

    let restored_query: QueryOntologyObjectsResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects/query",
        Some(&org.token),
        Some(&QueryOntologyObjectsRequest {
            space_id: space_a.id,
            object_type_id: Some(deal_type.id),
            object_type_api_name: None,
            q: None,
            limit: Some(10),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(restored_query.total, 2);

    let restored_tools: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tools?space_id={}", space_a.id),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(restored_tools.iter().any(|t| t.name == "ontology_query"));
    assert!(
        restored_tools
            .iter()
            .any(|t| t.name == "ontology_execute_action")
    );

    let restored_search: GlobalSearchResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/search?q={unique_marker}"),
        Some(&org.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        restored_search
            .hits
            .iter()
            .any(|h| h.module_id == "ontology" && h.id == obj_1.id.to_string()),
        "ontology hit must be restored losslessly after re-enabling plugin"
    );

    // 3. Delete Space A -> assert 0 rows across all 6 ontology_* tables in PG17.
    let (del_st, del_body) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!("/api/v1/spaces/{}", space_a.id),
        Some(&org.token),
        None,
    )
    .await?;
    assert!(
        del_st == StatusCode::NO_CONTENT || del_st == StatusCode::OK,
        "DELETE /api/v1/spaces/{{id}} failed: {del_st} {}",
        String::from_utf8_lossy(&del_body)
    );

    for (table, query) in [
        (
            "ontology_object_types",
            "SELECT COUNT(*)::BIGINT FROM ontology_object_types WHERE space_id = $1",
        ),
        (
            "ontology_link_types",
            "SELECT COUNT(*)::BIGINT FROM ontology_link_types WHERE space_id = $1",
        ),
        (
            "ontology_action_types",
            "SELECT COUNT(*)::BIGINT FROM ontology_action_types WHERE space_id = $1",
        ),
        (
            "ontology_objects",
            "SELECT COUNT(*)::BIGINT FROM ontology_objects WHERE space_id = $1",
        ),
        (
            "ontology_links",
            "SELECT COUNT(*)::BIGINT FROM ontology_links WHERE space_id = $1",
        ),
        (
            "ontology_action_runs",
            "SELECT COUNT(*)::BIGINT FROM ontology_action_runs WHERE space_id = $1",
        ),
    ] {
        let count: i64 = sqlx::query_scalar(query)
            .bind(space_a.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
        assert_eq!(
            count, 0,
            "table {table} must have 0 rows after deleting Space A, found {count}"
        );
    }

    cleanup_tenant(&db, &org, &tmp_dir).await;
    Ok(())
}
