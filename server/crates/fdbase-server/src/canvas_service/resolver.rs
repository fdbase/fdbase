//! Data source discovery and concurrent per-widget resolution for Composable Widget Canvases.

use std::collections::HashMap;
use std::str::FromStr;

use fdbase_proto::dto::canvases::{
    CanvasSourcesResponse, CanvasWidget, PluginWidgetSource, ResolveCanvasRequest,
    ResolveCanvasResponse, ResolvedWidget, ResolvedWidgetStatus, TableFieldSource,
    TableWidgetSource, WidgetPrimitive, WidgetSize,
};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_CHAT, CORE_PLUGIN_KB, CORE_PLUGIN_TABLES};
use fdbase_proto::dto::tables::{QueryRecordsRequest, TableAggregateRequest};
use fdbase_proto::{AppError, ApprovalStatus, Principal, SpaceId, SpaceRole, TableId};
use futures_util::future::join_all;
use serde_json::{Value, json};
use uuid::Uuid;

use super::CanvasService;
use super::validation::{builtin_widget_sources, validate_canvas_layout};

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

        // Discover plugin-declared widgets from connected Wire v2 manifests.
        let mut plugins = Vec::new();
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
        {
            for tbl in table_list {
                let fields = self
                    .tables
                    .list_fields(principal, tbl.id)
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .map(|f| TableFieldSource {
                        key: f.key,
                        name: f.name,
                        field_type: f.field_type,
                    })
                    .collect();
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

        if widget.provider != "builtin" {
            return self.resolve_plugin_widget(widget).await;
        }

        let res = match widget.widget_type.as_str() {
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
            .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_KB)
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
            let res = self
                .tables
                .query_records(
                    principal,
                    table_id,
                    QueryRecordsRequest {
                        limit: Some(limit),
                        ..Default::default()
                    },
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

    async fn resolve_plugin_widget(&self, widget: CanvasWidget) -> ResolvedWidget {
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

        ResolvedWidget {
            widget_id: widget.id,
            status: ResolvedWidgetStatus::Ok,
            title: widget.title,
            reason: None,
            spec: Some(json!({
                "primitive": "stat",
                "render_mode": decl.render_mode,
                "plugin_id": info.plugin_id,
                "widget_type": decl.id,
                "data_endpoint": decl.data_endpoint,
                "quick_actions": decl.quick_actions,
                "config": widget.config,
            })),
        }
    }
}
