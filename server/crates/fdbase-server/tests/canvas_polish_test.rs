//! Behavioral tests for ADR-0004 Home & Table Dashboard polish (T2, T5, T10).

mod common;

use axum::http::{Method, StatusCode};
use chrono::{NaiveDate, TimeZone, Utc};
use fdbase_proto::dto::calendar::CalendarEventSummary;
use fdbase_proto::dto::canvases::{
    CanvasScopeType, CanvasSummary, CanvasWidget, ListCanvasesResponse, ResolveCanvasRequest,
    ResolveCanvasResponse, ResolvedWidgetStatus, UpdateCanvasRequest, WidgetAppearance,
    WidgetPosition, WidgetSize,
};
use fdbase_proto::dto::projects::ProjectSummary;
use fdbase_proto::dto::tables::{CreateTableRequest, TableSummary};
use fdbase_proto::{
    CalendarEventId, CalendarEventStatus, CalendarId, OrgId, ProjectId, ProjectStatus, SpaceId,
    TableId,
};
use fdbase_server::canvas_service::plugin_formatters::{
    MAX_CALENDAR_SCHEDULE_ITEMS, MAX_PROJECT_PROGRESS_SEGMENTS, build_calendar_markers,
    build_calendar_schedule_items, build_project_progress_payload,
};
use fdbase_server::canvas_service::{
    default_home_layout, default_table_view_layout, validate_canvas_layout,
};
use serde_json::{Value, json};

fn make_calendar_event(
    title: &str,
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    all_day: bool,
) -> Result<CalendarEventSummary, Box<dyn std::error::Error>> {
    let starts_at = Utc
        .with_ymd_and_hms(year, month, day, hour, minute, 0)
        .single()
        .ok_or("invalid start datetime")?;
    let ends_at = Utc
        .with_ymd_and_hms(year, month, day, (hour + 1).min(23), minute, 0)
        .single()
        .ok_or("invalid end datetime")?;
    Ok(CalendarEventSummary {
        id: CalendarEventId::new(),
        calendar_id: CalendarId::new(),
        org_id: OrgId::new(),
        space_id: SpaceId::new(),
        title: title.to_string(),
        description: String::new(),
        location: "3F 会议室".to_string(),
        starts_at,
        ends_at,
        all_day,
        timezone: "UTC".to_string(),
        rrule: None,
        status: CalendarEventStatus::Confirmed,
        attendees: Vec::new(),
        linked_uris: Vec::new(),
        external_uid: None,
        created_by: None,
        created_at: starts_at,
        updated_at: starts_at,
    })
}

fn make_project(
    space_id: SpaceId,
    name: &str,
    status: ProjectStatus,
    done_task_count: i64,
    task_count: i64,
) -> ProjectSummary {
    let now = Utc::now();
    ProjectSummary {
        id: ProjectId::new(),
        org_id: OrgId::new(),
        space_id,
        key: "PRJ".to_string(),
        name: name.to_string(),
        description: String::new(),
        status,
        lead_name: None,
        color: "#111111".to_string(),
        milestone_count: 1,
        task_count,
        done_task_count,
        created_by: None,
        created_at: now,
        updated_at: now,
    }
}

#[test]
fn calendar_schedule_prioritizes_today_tomorrow_hhmm_group_date_and_four_item_cap()
-> Result<(), Box<dyn std::error::Error>> {
    let today = NaiveDate::from_ymd_opt(2027, 1, 1).ok_or("invalid test date")?;
    let href = "/spaces/demo/calendar";
    let events = vec![
        make_calendar_event("历史复盘（应被排除）", 2026, 12, 31, 10, 0, false)?,
        make_calendar_event("下周架构评审", 2027, 1, 8, 15, 30, false)?,
        make_calendar_event("明天版本封板", 2027, 1, 2, 11, 0, false)?,
        make_calendar_event(
            "今天早会：超长标题测试用于验证左栏截断策略不会撑爆卡片布局边界",
            2027,
            1,
            1,
            9,
            30,
            false,
        )?,
        make_calendar_event("今天全天值班", 2027, 1, 1, 0, 0, true)?,
        make_calendar_event("明天下午客户演示", 2027, 1, 2, 16, 45, false)?,
        make_calendar_event("一月中旬路线图同步", 2027, 1, 15, 14, 0, false)?,
    ];

    let items = build_calendar_schedule_items(&events, today, 10, href);
    assert_eq!(items.len(), MAX_CALENDAR_SCHEDULE_ITEMS);
    assert_eq!(items.len(), 4);

    // Bucket 0: Today events sorted by starts_at ascending (00:00 all-day, then 09:30).
    assert_eq!(items[0]["group"], json!("今天"));
    assert_eq!(items[0]["time"], json!("全天"));
    assert_eq!(items[0]["subtitle"], json!("今天 · 全天"));
    assert_eq!(items[0]["date"], json!("2027-01-01"));
    assert_eq!(items[0]["meta"], json!("2027-01-01"));
    assert_eq!(items[0]["href"], json!(href));

    assert_eq!(items[1]["group"], json!("今天"));
    assert_eq!(items[1]["time"], json!("09:30"));
    assert_eq!(items[1]["subtitle"], json!("今天 · 09:30"));
    assert_eq!(items[1]["date"], json!("2027-01-01"));
    assert_eq!(items[1]["meta"], json!("2027-01-01"));
    let truncated_title = items[1]["title"]
        .as_str()
        .ok_or("missing truncated title")?;
    assert!(truncated_title.ends_with('…'));

    // Bucket 1: Tomorrow events sorted by starts_at ascending.
    assert_eq!(items[2]["group"], json!("明天"));
    assert_eq!(items[2]["time"], json!("11:00"));
    assert_eq!(items[2]["subtitle"], json!("明天 · 11:00"));
    assert_eq!(items[2]["date"], json!("2027-01-02"));

    assert_eq!(items[3]["group"], json!("明天"));
    assert_eq!(items[3]["time"], json!("16:45"));
    assert_eq!(items[3]["subtitle"], json!("明天 · 16:45"));
    assert_eq!(items[3]["date"], json!("2027-01-02"));

    // Backward-compatible markers remain intact for every event date.
    let markers = build_calendar_markers(&events, href);
    assert_eq!(markers.len(), 5);
    assert!(markers.iter().any(|m| {
        m["date"] == json!("2027-01-01")
            && m["count"] == json!(2)
            && m["tone"] == json!("brand")
            && m["href"] == json!(href)
    }));

    // Future-only events render MM-DD group label + HH:mm time.
    let future_only = vec![make_calendar_event("下周评审", 2027, 1, 8, 15, 30, false)?];
    let future_items = build_calendar_schedule_items(&future_only, today, 4, href);
    assert_eq!(future_items.len(), 1);
    assert_eq!(future_items[0]["group"], json!("01-08"));
    assert_eq!(future_items[0]["time"], json!("15:30"));
    assert_eq!(future_items[0]["subtitle"], json!("01-08 · 15:30"));
    assert_eq!(future_items[0]["date"], json!("2027-01-08"));

    Ok(())
}

#[test]
fn project_progress_populates_up_to_three_active_segments_with_accurate_totals()
-> Result<(), Box<dyn std::error::Error>> {
    let space_id = SpaceId::new();
    let projects = vec![
        make_project(space_id, "归档项目", ProjectStatus::Archived, 9, 10),
        make_project(space_id, "无任务新项目", ProjectStatus::Active, 0, 0),
        make_project(space_id, "交付引擎重构", ProjectStatus::Active, 3, 5),
        make_project(space_id, "桌面画布打磨", ProjectStatus::Active, 2, 3),
        make_project(space_id, "权限审计升级", ProjectStatus::Active, 4, 6),
        make_project(space_id, "第四个活跃项目", ProjectStatus::Active, 1, 2),
    ];

    let payload = build_project_progress_payload(&projects, space_id, 6);

    // Totals accurately reflect all 5 active projects (excluding archived): done=10, total=16.
    assert_eq!(payload.done_tasks, 10);
    assert_eq!(payload.total_tasks, 16);

    // Segments strictly capped at 3 active projects with real label/value/target.
    assert_eq!(payload.segments.len(), MAX_PROJECT_PROGRESS_SEGMENTS);
    assert_eq!(payload.segments.len(), 3);
    assert_eq!(payload.segments[0]["label"], json!("交付引擎重构"));
    assert_eq!(payload.segments[0]["value"], json!(3));
    assert_eq!(payload.segments[0]["target"], json!(5));
    assert_eq!(payload.segments[1]["label"], json!("桌面画布打磨"));
    assert_eq!(payload.segments[1]["value"], json!(2));
    assert_eq!(payload.segments[1]["target"], json!(3));
    assert_eq!(payload.segments[2]["label"], json!("权限审计升级"));
    assert_eq!(payload.segments[2]["value"], json!(4));
    assert_eq!(payload.segments[2]["target"], json!(6));

    // Wide-card items include all active projects up to limit, never archived when active exist.
    assert_eq!(payload.items.len(), 5);
    assert!(
        payload
            .items
            .iter()
            .all(|it| it["title"] != json!("归档项目"))
    );

    Ok(())
}

#[test]
fn table_view_default_layout_validates_and_binds_target_table_id()
-> Result<(), Box<dyn std::error::Error>> {
    let table_id = TableId::new();
    let table_layout = default_table_view_layout(table_id, "Q1 交付台账");
    validate_canvas_layout(&table_layout)?;

    let home_layout = default_home_layout();
    validate_canvas_layout(&home_layout)?;

    assert_eq!(table_layout.widgets.len(), 2);
    assert!(
        table_layout
            .widgets
            .iter()
            .all(|w| w.config["table_id"] == json!(table_id))
    );
    assert_ne!(table_layout.widgets[0].id, home_layout.widgets[0].id);
    Ok(())
}

#[tokio::test]
async fn table_view_canvas_crud_undo_resolve_and_home_isolation_end_to_end()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = common::PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = common::build_pg_app().await? else {
        return Ok(());
    };
    let tenant = common::bootstrap_setup_and_login(&app, &db, "canvas-polish").await?;

    // 1. Create two tables in the same space to verify table_view <-> home and table A <-> table B isolation.
    let table_a: TableSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&tenant.token),
        Some(&CreateTableRequest {
            space_id: tenant.space_id,
            name: "交付台账 A".to_string(),
            description: Some("Table A".to_string()),
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let table_b: TableSummary = common::send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&tenant.token),
        Some(&CreateTableRequest {
            space_id: tenant.space_id,
            name: "研发台账 B".to_string(),
            description: Some("Table B".to_string()),
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // 2. Fetch Home canvas baseline.
    let home_list: ListCanvasesResponse = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/canvases?space_id={}&scope_type=home",
            tenant.space_id
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(home_list.canvases.len(), 1);
    let home_canvas = &home_list.canvases[0];
    assert_eq!(home_canvas.scope_type, CanvasScopeType::Home);
    assert!(home_canvas.table_id.is_none());

    // 3. List table_view canvas for Table A -> auto-synthesizes table A dashboard.
    let table_a_list: ListCanvasesResponse = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/canvases?space_id={}&scope_type=table_view&table_id={}",
            tenant.space_id, table_a.id
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(table_a_list.canvases.len(), 1);
    let table_a_canvas = &table_a_list.canvases[0];
    assert_eq!(table_a_canvas.scope_type, CanvasScopeType::TableView);
    assert_eq!(table_a_canvas.table_id, Some(table_a.id));
    assert_ne!(table_a_canvas.id, home_canvas.id);

    // 4. GET single table_view canvas by ID.
    let fetched_a: CanvasSummary = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/canvases/{}", table_a_canvas.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(fetched_a.id, table_a_canvas.id);
    assert_eq!(fetched_a.table_id, Some(table_a.id));

    // 5. Update table_view canvas (CoW personal override) with an added markdown note widget.
    let mut updated_layout = fetched_a.layout.clone();
    updated_layout.widgets.push(CanvasWidget {
        id: "w_table_a_note".to_string(),
        provider: "builtin".to_string(),
        widget_type: "markdown_note".to_string(),
        size: WidgetSize::S4x1,
        pos: WidgetPosition { col: 0, row: 1 },
        title: "台账说明".to_string(),
        appearance: WidgetAppearance::default(),
        config: json!({ "content": "单表专属仪表盘备注" }),
        spec: json!({ "primitive": "markdown", "content": "单表专属仪表盘备注" }),
    });
    let updated_a: CanvasSummary = common::send_json(
        &app,
        Method::PUT,
        &format!("/api/v1/canvases/{}", fetched_a.id),
        Some(&tenant.token),
        Some(&UpdateCanvasRequest {
            title: Some("交付台账 A · 自定义仪表盘".to_string()),
            layout: updated_layout,
            expected_revision: Some(fetched_a.revision),
            publish_space_default: Some(false),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(updated_a.scope_type, CanvasScopeType::TableView);
    assert_eq!(updated_a.table_id, Some(table_a.id));
    assert!(updated_a.is_personal_override);
    assert!(updated_a.can_undo);
    assert_eq!(updated_a.layout.widgets.len(), 3);

    // 6. Resolve updated table_view canvas -> all widgets resolve cleanly.
    let resolved_a: ResolveCanvasResponse = common::send_json(
        &app,
        Method::POST,
        &format!("/api/v1/canvases/{}/resolve", updated_a.id),
        Some(&tenant.token),
        Some(&ResolveCanvasRequest::default()),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(resolved_a.canvas_id, updated_a.id);
    assert_eq!(resolved_a.widgets.len(), 3);
    assert!(
        resolved_a
            .widgets
            .iter()
            .all(|w| w.status == ResolvedWidgetStatus::Ok)
    );

    // 7. Undo table_view canvas -> restores 2 starter widgets.
    let undone_a: CanvasSummary = common::send_json::<Value, _>(
        &app,
        Method::POST,
        &format!("/api/v1/canvases/{}/undo", updated_a.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(undone_a.layout.widgets.len(), 2);
    assert_eq!(undone_a.table_id, Some(table_a.id));

    // 8. Verify Home canvas and Table B canvas remain strictly isolated.
    let home_after: ListCanvasesResponse = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/canvases?space_id={}&scope_type=home",
            tenant.space_id
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(home_after.canvases.len(), 1);
    assert_eq!(home_after.canvases[0].id, home_canvas.id);
    assert_eq!(home_after.canvases[0].revision, home_canvas.revision);

    let table_b_list: ListCanvasesResponse = common::send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/canvases?space_id={}&scope_type=table_view&table_id={}",
            tenant.space_id, table_b.id
        ),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(table_b_list.canvases.len(), 1);
    assert_eq!(table_b_list.canvases[0].table_id, Some(table_b.id));
    assert_ne!(table_b_list.canvases[0].id, updated_a.id);
    assert_ne!(table_b_list.canvases[0].id, table_a_canvas.id);

    common::cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
