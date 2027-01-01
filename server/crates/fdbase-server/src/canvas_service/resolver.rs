//! Data source discovery and concurrent per-widget resolution for Composable Widget Canvases.

use std::collections::HashMap;
use std::str::FromStr;

use fdbase_proto::dto::canvases::{
    CanvasSourcesResponse, CanvasWidget, PluginWidgetSource, ResolveCanvasRequest,
    ResolveCanvasResponse, ResolvedWidget, ResolvedWidgetStatus, TableFieldSource,
    TableWidgetSource, WidgetPrimitive, WidgetSize,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_CHAT, CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKSPACE};
use fdbase_proto::dto::tables::{QueryRecordsRequest, TableAggregateRequest};
use fdbase_proto::{AppError, ApprovalStatus, FieldType, Principal, SpaceId, SpaceRole, TableId};
use futures_util::future::join_all;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use super::CanvasService;
use super::plugin_resolvers::is_core_plugin_widget_route;
use super::validation::{
    CORE_PLUGIN_WIDGET_SPECS, builtin_widget_sources, core_plugin_widget_sources,
    validate_canvas_layout,
};

impl CanvasService {
    /// Lists available builtin primitives, plugin-declared widgets, and space tables with fields.
    pub async fn list_sources(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<CanvasSourcesResponse, AppError> {
        self.core
            .spaces
            .require_space_access(principal, space_id, SpaceRole::Viewer)
            .await?;

        let builtins = builtin_widget_sources();

        // Include all 8 Core Plugin declarative widgets with live per-space enabled status.
        let mut core_enabled_map: HashMap<&'static str, bool> = HashMap::new();
        for spec in CORE_PLUGIN_WIDGET_SPECS {
            if !core_enabled_map.contains_key(spec.plugin_id) {
                let enabled = self
                    .core
                    .plugins
                    .is_plugin_enabled(principal.org_id, Some(space_id), spec.plugin_id)
                    .await
                    .unwrap_or(false);
                core_enabled_map.insert(spec.plugin_id, enabled);
            }
        }
        let mut plugins = core_plugin_widget_sources(|plugin_id| {
            core_enabled_map.get(plugin_id).copied().unwrap_or(false)
        });

        // Append plugin-declared widgets from connected Wire v2 manifests.
        for (info, manifest) in self.wire.list_plugins_with_manifests().await {
            let Some(m) = manifest else {
                continue;
            };
            let localize = |map: &HashMap<String, String>, fallback: &str| -> String {
                map.get("zh")
                    .or_else(|| map.get("zh-CN"))
                    .or_else(|| map.get("en"))
                    .or_else(|| map.values().next())
                    .cloned()
                    .unwrap_or_else(|| fallback.to_string())
            };
            for decl in m.widgets {
                let supported_sizes: Vec<WidgetSize> = decl
                    .supported_sizes
                    .iter()
                    .filter_map(|s| {
                        serde_json::from_value::<WidgetSize>(Value::String(s.clone())).ok()
                    })
                    .collect();
                let default_size =
                    serde_json::from_value::<WidgetSize>(Value::String(decl.default_size.clone()))
                        .unwrap_or(WidgetSize::S2x1);
                let title = localize(&decl.title, &decl.id);
                let description = decl
                    .description
                    .as_ref()
                    .map(|map| localize(map, ""))
                    .unwrap_or_default();

                plugins.push(PluginWidgetSource {
                    plugin_id: info.plugin_id.clone(),
                    widget_type: decl.id,
                    primitive: WidgetPrimitive::Stat,
                    title,
                    description,
                    supported_sizes: if supported_sizes.is_empty() {
                        vec![default_size]
                    } else {
                        supported_sizes
                    },
                    default_size,
                    quick_actions: decl.quick_actions,
                    enabled: info.healthy,
                });
            }
        }

        // Discover structured tables in the space if `core.tables` is enabled.
        let mut tables = Vec::new();
        let tables_enabled = self
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_TABLES)
            .await
            .unwrap_or(false);
        if tables_enabled
            && let Ok(table_list) = self.tables.list_tables(principal, Some(space_id)).await
            && !table_list.is_empty()
        {
            let table_ids: Vec<Uuid> = table_list.iter().map(|t| t.id.as_uuid()).collect();
            let mut fields_by_table: HashMap<TableId, Vec<TableFieldSource>> = HashMap::new();
            if let Ok(rows) = sqlx::query(
                "SELECT table_id, key, name, field_type \
                 FROM table_fields \
                 WHERE org_id = $1 AND space_id = $2 AND table_id = ANY($3) \
                 ORDER BY position ASC, created_at ASC",
            )
            .bind(principal.org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(&table_ids)
            .fetch_all(self.db.pool())
            .await
            {
                for row in rows {
                    let Ok(tid) = row.try_get::<Uuid, _>("table_id") else {
                        continue;
                    };
                    let Ok(key) = row.try_get::<String, _>("key") else {
                        continue;
                    };
                    let Ok(name) = row.try_get::<String, _>("name") else {
                        continue;
                    };
                    let Ok(ft_raw) = row.try_get::<String, _>("field_type") else {
                        continue;
                    };
                    let Ok(field_type) = ft_raw.parse::<FieldType>() else {
                        continue;
                    };
                    fields_by_table
                        .entry(TableId::from_uuid(tid))
                        .or_default()
                        .push(TableFieldSource {
                            key,
                            name,
                            field_type,
                        });
                }
            }
            for tbl in table_list {
                let fields = fields_by_table.remove(&tbl.id).unwrap_or_default();
                tables.push(TableWidgetSource {
                    table_id: tbl.id,
                    name: tbl.name,
                    slug: tbl.slug,
                    fields,
                });
            }
        }

        Ok(CanvasSourcesResponse {
            builtins,
            plugins,
            tables,
        })
    }

    /// Concurrently resolves live data for all widgets on a canvas (or a preview layout),
    /// isolating per-widget RBAC, plugin disablement, and runtime errors.
    pub async fn resolve_canvas(
        &self,
        principal: &Principal,
        canvas_id: Uuid,
        req: ResolveCanvasRequest,
    ) -> Result<ResolveCanvasResponse, AppError> {
        let canvas = self.get_canvas(principal, canvas_id).await?;
        let layout = match req.layout {
            Some(preview) => {
                validate_canvas_layout(&preview)?;
                preview
            }
            None => canvas.layout,
        };

        let futures = layout
            .widgets
            .into_iter()
            .map(|widget| self.resolve_single_widget(principal, canvas.space_id, widget));
        let widgets = join_all(futures).await;

        Ok(ResolveCanvasResponse {
            canvas_id: canvas.id,
            revision: canvas.revision,
            widgets,
        })
    }

    async fn resolve_single_widget(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: CanvasWidget,
    ) -> ResolvedWidget {
        let widget_id = widget.id.clone();
        let title = widget.title.clone();

        let res = if is_core_plugin_widget_route(&widget.provider, &widget.widget_type) {
            self.resolve_core_plugin_widget(principal, space_id, &widget)
                .await
        } else if widget.provider != "builtin" {
            return self.resolve_plugin_widget(space_id, widget).await;
        } else {
            match widget.widget_type.as_str() {
                "recent_docs" => self.resolve_recent_docs(principal, space_id, &widget).await,
                "recent_chats" => {
                    self.resolve_recent_chats(principal, space_id, &widget)
                        .await
                }
                "pending_approvals" => {
                    self.resolve_pending_approvals(principal, space_id, &widget)
                        .await
                }
                "quick_actions" => Ok(ResolvedWidget {
                    widget_id: widget_id.clone(),
                    status: ResolvedWidgetStatus::Ok,
                    title: title.clone(),
                    reason: None,
                    spec: Some(json!({
                        "primitive": "actions",
                        "actions": [
                            { "id": "new_chat", "label": "新建对话", "href": format!("/spaces/{space_id}/chat") },
                            { "id": "new_doc", "label": "新建文档", "href": format!("/spaces/{space_id}/kb") },
                            { "id": "open_tables", "label": "多维表", "href": format!("/spaces/{space_id}/tables") }
                        ]
                    })),
                }),
                "checklist" => {
                    let items = widget
                        .config
                        .get("items")
                        .cloned()
                        .unwrap_or_else(|| json!([]));
                    Ok(ResolvedWidget {
                        widget_id: widget_id.clone(),
                        status: ResolvedWidgetStatus::Ok,
                        title: title.clone(),
                        reason: None,
                        spec: Some(json!({
                            "primitive": "checklist",
                            "items": items
                        })),
                    })
                }
                "table_metric" | "table_chart" | "table_list" => {
                    self.resolve_table_widget(principal, space_id, &widget)
                        .await
                }
                _ => Ok(ResolvedWidget {
                    widget_id: widget_id.clone(),
                    status: ResolvedWidgetStatus::Ok,
                    title: title.clone(),
                    reason: None,
                    spec: Some(if widget.spec.is_object() {
                        widget.spec
                    } else {
                        json!({ "primitive": widget.widget_type })
                    }),
                }),
            }
        };

        match res {
            Ok(resolved) => resolved,
            Err(AppError::Forbidden(msg)) => ResolvedWidget {
                widget_id,
                status: ResolvedWidgetStatus::Locked,
                title,
                reason: Some(msg),
                spec: None,
            },
            Err(AppError::NotFound(msg)) => ResolvedWidget {
                widget_id,
                status: ResolvedWidgetStatus::Unavailable,
                title,
                reason: Some(msg),
                spec: None,
            },
            Err(err) => ResolvedWidget {
                widget_id,
                status: ResolvedWidgetStatus::Error,
                title,
                reason: Some(err.to_string()),
                spec: None,
            },
        }
    }

    async fn resolve_recent_docs(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        let enabled = self
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKSPACE)
            .await?;
        if !enabled {
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title.clone(),
                reason: Some("knowledge base plugin is disabled in this space".into()),
                spec: None,
            });
        }
        let limit = widget
            .config
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(6)
            .clamp(1, 20) as usize;
        let docs = self
            .kb
            .list_documents(principal, Some(space_id), None)
            .await?;
        let items: Vec<Value> = docs
            .into_iter()
            .take(limit)
            .map(|doc| {
                json!({
                    "id": doc.id,
                    "title": doc.title,
                    "updated_at": doc.updated_at,
                    "href": format!("/spaces/{space_id}/kb/documents/{}", doc.id),
                })
            })
            .collect();
        Ok(ResolvedWidget {
            widget_id: widget.id.clone(),
            status: ResolvedWidgetStatus::Ok,
            title: widget.title.clone(),
            reason: None,
            spec: Some(json!({
                "primitive": "list",
                "items": items,
            })),
        })
    }

    async fn resolve_recent_chats(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        let enabled = self
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_CHAT)
            .await?;
        if !enabled {
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title.clone(),
                reason: Some("chat plugin is disabled in this space".into()),
                spec: None,
            });
        }
        let limit = widget
            .config
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(5)
            .clamp(1, 20) as usize;
        let convs = self
            .chat
            .list_conversations(principal, Some(space_id), None)
            .await?;
        let items: Vec<Value> = convs
            .into_iter()
            .take(limit)
            .map(|c| {
                json!({
                    "id": c.id,
                    "title": c.title,
                    "updated_at": c.updated_at,
                    "href": format!("/spaces/{space_id}/chat/{}", c.id),
                })
            })
            .collect();
        Ok(ResolvedWidget {
            widget_id: widget.id.clone(),
            status: ResolvedWidgetStatus::Ok,
            title: widget.title.clone(),
            reason: None,
            spec: Some(json!({
                "primitive": "list",
                "items": items,
            })),
        })
    }

    async fn resolve_pending_approvals(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        let approvals = self
            .core
            .approvals
            .list_approvals(principal, Some(space_id), Some(ApprovalStatus::Pending))
            .await?;
        Ok(ResolvedWidget {
            widget_id: widget.id.clone(),
            status: ResolvedWidgetStatus::Ok,
            title: widget.title.clone(),
            reason: None,
            spec: Some(json!({
                "primitive": "stat",
                "value": approvals.len(),
                "label": "待审批",
            })),
        })
    }

    async fn resolve_table_widget(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        widget: &CanvasWidget,
    ) -> Result<ResolvedWidget, AppError> {
        let enabled = self
            .core
            .plugins
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_TABLES)
            .await?;
        if !enabled {
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title.clone(),
                reason: Some("tables plugin is disabled in this space".into()),
                spec: None,
            });
        }

        let Some(table_id_raw) = widget.config.get("table_id").and_then(Value::as_str) else {
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Error,
                title: widget.title.clone(),
                reason: Some("widget config is missing 'table_id'".into()),
                spec: None,
            });
        };
        let table_id = TableId::from_str(table_id_raw)
            .map_err(|err| AppError::BadRequest(format!("invalid table_id: {err}")))?;
        let summary = self.tables.get_table_summary(principal, table_id).await?;
        if summary.space_id != space_id {
            return Err(AppError::Forbidden(
                "table does not belong to this space".into(),
            ));
        }

        if widget.widget_type == "table_list" {
            let limit = widget
                .config
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(6)
                .clamp(1, 20);
            let view_id = widget
                .config
                .get("view_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let res = self
                .tables
                .query_records_with_view(
                    principal,
                    table_id,
                    QueryRecordsRequest {
                        limit: Some(limit),
                        ..Default::default()
                    },
                    None,
                    None,
                    view_id,
                )
                .await?;
            return Ok(ResolvedWidget {
                widget_id: widget.id.clone(),
                status: ResolvedWidgetStatus::Ok,
                title: widget.title.clone(),
                reason: None,
                spec: Some(json!({
                    "primitive": "list",
                    "table_id": table_id,
                    "table_name": summary.name,
                    "view_id": view_id,
                    "total": res.total,
                    "records": res.records,
                })),
            });
        }

        let agg_req: TableAggregateRequest = widget
            .config
            .get("aggregate")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|err| AppError::BadRequest(format!("invalid aggregate config: {err}")))?
            .unwrap_or_default();
        let agg = self
            .tables
            .aggregate_table(principal, table_id, agg_req)
            .await?;
        let primitive = if widget.widget_type == "table_chart" {
            "chart"
        } else {
            "stat"
        };
        Ok(ResolvedWidget {
            widget_id: widget.id.clone(),
            status: ResolvedWidgetStatus::Ok,
            title: widget.title.clone(),
            reason: None,
            spec: Some(json!({
                "primitive": primitive,
                "table_id": table_id,
                "table_name": summary.name,
                "total_groups": agg.total_groups,
                "rows": agg.rows,
            })),
        })
    }

    async fn resolve_plugin_widget(
        &self,
        space_id: SpaceId,
        widget: CanvasWidget,
    ) -> ResolvedWidget {
        let connected = self.wire.list_plugins_with_manifests().await;
        let Some((info, manifest)) = connected
            .into_iter()
            .find(|(info, _)| info.plugin_id == widget.provider)
        else {
            return ResolvedWidget {
                widget_id: widget.id,
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title,
                reason: Some(format!("plugin '{}' is not connected", widget.provider)),
                spec: None,
            };
        };

        if !info.healthy {
            return ResolvedWidget {
                widget_id: widget.id,
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title,
                reason: Some(format!(
                    "plugin '{}' is currently unhealthy",
                    widget.provider
                )),
                spec: None,
            };
        }

        let decl =
            manifest.and_then(|m| m.widgets.into_iter().find(|w| w.id == widget.widget_type));
        let Some(decl) = decl else {
            return ResolvedWidget {
                widget_id: widget.id,
                status: ResolvedWidgetStatus::Unavailable,
                title: widget.title,
                reason: Some(format!(
                    "plugin '{}' does not declare widget '{}'",
                    widget.provider, widget.widget_type
                )),
                spec: None,
            };
        };

        let endpoint = decl
            .data_endpoint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("widget.resolve");

        let params = json!({
            "space_id": space_id,
            "widget_id": widget.id,
            "widget_type": widget.widget_type,
            "size": widget.size,
            "config": widget.config,
        });

        let rpc_result = self
            .wire
            .call_plugin(&widget.provider, endpoint, params)
            .await;
        validate_wire_widget_response(&widget.id, &widget.title, rpc_result)
    }
}

/// Validates a Wire v2 external plugin `widget.resolve` RPC result against the strict
/// standard [`WidgetPrimitive`] whitelist and isolates errors/locks per widget card.
pub(super) fn validate_wire_widget_response(
    widget_id: &str,
    title: &str,
    rpc_result: Result<Value, AppError>,
) -> ResolvedWidget {
    let raw = match rpc_result {
        Ok(val) => val,
        Err(err) => {
            return ResolvedWidget {
                widget_id: widget_id.to_string(),
                status: ResolvedWidgetStatus::Error,
                title: title.to_string(),
                reason: Some(format!("wire widget RPC failed: {err}")),
                spec: None,
            };
        }
    };

    let Some(obj) = raw.as_object() else {
        return ResolvedWidget {
            widget_id: widget_id.to_string(),
            status: ResolvedWidgetStatus::Error,
            title: title.to_string(),
            reason: Some("plugin returned non-object widget payload".to_string()),
            spec: None,
        };
    };

    if let Some(status) = obj.get("status").and_then(Value::as_str) {
        let reason = obj
            .get("reason")
            .and_then(Value::as_str)
            .map(str::to_string);
        match status {
            "locked" => {
                return ResolvedWidget {
                    widget_id: widget_id.to_string(),
                    status: ResolvedWidgetStatus::Locked,
                    title: title.to_string(),
                    reason: reason.or_else(|| Some("plugin denied access to widget".to_string())),
                    spec: None,
                };
            }
            "unavailable" => {
                return ResolvedWidget {
                    widget_id: widget_id.to_string(),
                    status: ResolvedWidgetStatus::Unavailable,
                    title: title.to_string(),
                    reason: reason.or_else(|| Some("plugin widget is unavailable".to_string())),
                    spec: None,
                };
            }
            "error" => {
                return ResolvedWidget {
                    widget_id: widget_id.to_string(),
                    status: ResolvedWidgetStatus::Error,
                    title: title.to_string(),
                    reason: reason.or_else(|| Some("plugin reported widget error".to_string())),
                    spec: None,
                };
            }
            "ok" => {}
            other => {
                return ResolvedWidget {
                    widget_id: widget_id.to_string(),
                    status: ResolvedWidgetStatus::Error,
                    title: title.to_string(),
                    reason: Some(format!("plugin returned unknown widget status '{other}'")),
                    spec: None,
                };
            }
        }
    }

    let spec = obj.get("spec").cloned().unwrap_or(raw);
    if let Err(reason) = validate_primitive_spec(&spec, 0) {
        return ResolvedWidget {
            widget_id: widget_id.to_string(),
            status: ResolvedWidgetStatus::Error,
            title: title.to_string(),
            reason: Some(reason),
            spec: None,
        };
    }

    ResolvedWidget {
        widget_id: widget_id.to_string(),
        status: ResolvedWidgetStatus::Ok,
        title: title.to_string(),
        reason: None,
        spec: Some(spec),
    }
}

fn validate_primitive_spec(spec: &Value, depth: u8) -> Result<(), String> {
    if depth > 4 {
        return Err("widget spec nesting depth exceeds limit".to_string());
    }
    let Some(obj) = spec.as_object() else {
        return Err("widget spec must be a JSON object".to_string());
    };
    let Some(prim_val) = obj.get("primitive") else {
        return Err("widget spec is missing required 'primitive' field".to_string());
    };
    let primitive: WidgetPrimitive = serde_json::from_value(prim_val.clone())
        .map_err(|_| format!("widget spec has disallowed primitive '{prim_val}'"))?;

    match primitive {
        WidgetPrimitive::Split => {
            let left = obj
                .get("left")
                .ok_or_else(|| "split spec missing 'left'".to_string())?;
            let right = obj
                .get("right")
                .ok_or_else(|| "split spec missing 'right'".to_string())?;
            validate_primitive_spec(left, depth + 1)?;
            validate_primitive_spec(right, depth + 1)?;
        }
        WidgetPrimitive::Tabs => {
            let tabs = obj
                .get("tabs")
                .and_then(Value::as_array)
                .ok_or_else(|| "tabs spec missing 'tabs' array".to_string())?;
            for tab in tabs {
                let tab_spec = tab
                    .get("spec")
                    .ok_or_else(|| "tab entry missing 'spec'".to_string())?;
                validate_primitive_spec(tab_spec, depth + 1)?;
            }
        }
        _ => {}
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_widget_response_accepts_valid_primitive_and_nested_containers() {
        let ok = validate_wire_widget_response(
            "w_ext_1",
            "External Stat",
            Ok(json!({ "primitive": "stat", "value": 99, "label": "Active" })),
        );
        assert_eq!(ok.status, ResolvedWidgetStatus::Ok);
        assert_eq!(
            ok.spec.as_ref().and_then(|s| s.get("primitive")),
            Some(&json!("stat"))
        );

        let wrapped = validate_wire_widget_response(
            "w_ext_2",
            "External Split",
            Ok(json!({
                "status": "ok",
                "spec": {
                    "primitive": "split",
                    "left": { "primitive": "list", "items": [] },
                    "right": { "primitive": "calendar", "month": "2027-01", "markers": [] }
                }
            })),
        );
        assert_eq!(wrapped.status, ResolvedWidgetStatus::Ok);
    }

    #[test]
    fn wire_widget_response_passes_through_locked_and_isolates_invalid_or_failed_rpc() {
        let locked = validate_wire_widget_response(
            "w_ext_lock",
            "Sensitive KPI",
            Ok(json!({ "status": "locked", "reason": "CRM admin only" })),
        );
        assert_eq!(locked.status, ResolvedWidgetStatus::Locked);
        assert_eq!(locked.reason.as_deref(), Some("CRM admin only"));
        assert!(locked.spec.is_none());

        let disallowed = validate_wire_widget_response(
            "w_ext_bad",
            "Malicious",
            Ok(json!({ "primitive": "raw_html_iframe", "html": "<script>" })),
        );
        assert_eq!(disallowed.status, ResolvedWidgetStatus::Error);
        assert!(disallowed.spec.is_none());

        let nested_bad = validate_wire_widget_response(
            "w_ext_nested_bad",
            "Nested Malicious",
            Ok(json!({
                "primitive": "split",
                "left": { "primitive": "list", "items": [] },
                "right": { "primitive": "eval_js" }
            })),
        );
        assert_eq!(nested_bad.status, ResolvedWidgetStatus::Error);
        assert!(nested_bad.spec.is_none());

        let rpc_err = validate_wire_widget_response(
            "w_ext_timeout",
            "Slow Plugin",
            Err(AppError::Internal("wire plugin timed out after 30s".into())),
        );
        assert_eq!(rpc_err.status, ResolvedWidgetStatus::Error);
        assert!(
            rpc_err
                .reason
                .as_deref()
                .is_some_and(|r| r.contains("timed out"))
        );
        assert!(rpc_err.spec.is_none());
    }
}
