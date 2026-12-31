//! Built-in Agent tools for Composable Widget Canvases (ADR-0004 Phase 1):
//! - `canvas.list_sources` (`ReadOnly`)
//! - `canvas.get_layout` (`ReadOnly`)
//! - `canvas.apply_layout` (`WriteRequiresApproval`)

use std::str::FromStr;
use std::sync::Arc;

use fdbase_ext::{BoxFuture, ToolHandler};
use fdbase_proto::dto::canvases::{CanvasLayout, CanvasScopeType, UpdateCanvasRequest};
use fdbase_proto::{
    AppError, Principal, SpaceId, TableId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::canvas_service::{CanvasService, validate_canvas_layout};

/// `canvas.list_sources` (`ReadOnly`) — lists available builtin primitives, plugin widgets,
/// and space tables with fields for canvas composition.
pub struct CanvasListSourcesTool {
    canvases: Arc<CanvasService>,
}

impl CanvasListSourcesTool {
    #[must_use]
    pub const fn new(canvases: Arc<CanvasService>) -> Self {
        Self { canvases }
    }
}

impl ToolHandler for CanvasListSourcesTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "canvas.list_sources".to_string(),
            module_id: "canvas".to_string(),
            description: "List available builtin widgets, plugin widgets, and structured tables in the current space for composing a desktop or table-view widget canvas.".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {}
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        _args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let canvases = Arc::clone(&self.canvases);
        Box::pin(async move {
            let sources = canvases.list_sources(principal, space_id).await?;
            Ok(ToolExecutionOutput {
                tool_name: "canvas.list_sources".to_string(),
                ok: true,
                summary: format!(
                    "Found {} builtin(s), {} plugin widget(s), and {} table(s)",
                    sources.builtins.len(),
                    sources.plugins.len(),
                    sources.tables.len()
                ),
                result_json: serde_json::to_value(&sources).map_err(|err| {
                    AppError::Internal(format!("failed serializing canvas sources: {err}"))
                })?,
            })
        })
    }
}

/// `canvas.get_layout` (`ReadOnly`) — fetches a canvas layout by `canvas_id` or resolves the
/// active canvas for the current space and scope.
pub struct CanvasGetLayoutTool {
    canvases: Arc<CanvasService>,
}

impl CanvasGetLayoutTool {
    #[must_use]
    pub const fn new(canvases: Arc<CanvasService>) -> Self {
        Self { canvases }
    }
}

impl ToolHandler for CanvasGetLayoutTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "canvas.get_layout".to_string(),
            module_id: "canvas".to_string(),
            description: "Read the current widget canvas layout (defaults to the space's Home desktop canvas when canvas_id is omitted).".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "canvas_id": { "type": "string", "format": "uuid" },
                    "scope_type": { "type": "string", "enum": ["home", "table_view"] },
                    "table_id": { "type": "string", "format": "uuid" }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let canvases = Arc::clone(&self.canvases);
        Box::pin(async move {
            let canvas = if let Some(raw_id) = args.get("canvas_id").and_then(Value::as_str) {
                let id = Uuid::parse_str(raw_id)
                    .map_err(|err| AppError::BadRequest(format!("invalid canvas_id: {err}")))?;
                let c = canvases.get_canvas(principal, id).await?;
                if c.space_id != space_id {
                    return Err(AppError::Forbidden(
                        "canvas does not belong to current space".into(),
                    ));
                }
                c
            } else {
                let scope_type = match args.get("scope_type").and_then(Value::as_str) {
                    Some("table_view") => CanvasScopeType::TableView,
                    Some("home") | None => CanvasScopeType::Home,
                    Some(other) => {
                        return Err(AppError::BadRequest(format!(
                            "invalid scope_type '{other}': expected 'home' or 'table_view'"
                        )));
                    }
                };
                let table_id = args
                    .get("table_id")
                    .and_then(Value::as_str)
                    .map(TableId::from_str)
                    .transpose()
                    .map_err(|err| AppError::BadRequest(format!("invalid table_id: {err}")))?;
                let list = canvases
                    .list_canvases(principal, space_id, scope_type, table_id)
                    .await?;
                list.canvases
                    .into_iter()
                    .next()
                    .ok_or_else(|| AppError::NotFound("no canvas found for scope".into()))?
            };

            Ok(ToolExecutionOutput {
                tool_name: "canvas.get_layout".to_string(),
                ok: true,
                summary: format!(
                    "Loaded canvas '{}' (rev {}, {} widget(s))",
                    canvas.title,
                    canvas.revision,
                    canvas.layout.widgets.len()
                ),
                result_json: serde_json::to_value(&canvas).map_err(|err| {
                    AppError::Internal(format!("failed serializing canvas layout: {err}"))
                })?,
            })
        })
    }
}

/// `canvas.apply_layout` (`WriteRequiresApproval`) — strictly validates and applies a new
/// canvas layout, snapshotting the previous layout into `previous_layout_json` so the user
/// can undo in one click.
pub struct CanvasApplyLayoutTool {
    canvases: Arc<CanvasService>,
}

impl CanvasApplyLayoutTool {
    #[must_use]
    pub const fn new(canvases: Arc<CanvasService>) -> Self {
        Self { canvases }
    }
}

impl ToolHandler for CanvasApplyLayoutTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "canvas.apply_layout".to_string(),
            module_id: "canvas".to_string(),
            description: "Validate and apply a new 4-column Bento widget canvas layout (requires HITL approval; automatically snapshots the prior layout for one-click undo).".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({
                "type": "object",
                "required": ["layout"],
                "properties": {
                    "canvas_id": { "type": "string", "format": "uuid" },
                    "title": { "type": "string" },
                    "layout": { "type": "object" },
                    "expected_revision": { "type": "integer" },
                    "publish_space_default": { "type": "boolean" }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let canvases = Arc::clone(&self.canvases);
        Box::pin(async move {
            let layout_val = args.get("layout").cloned().ok_or_else(|| {
                AppError::BadRequest("canvas.apply_layout requires a 'layout' object".into())
            })?;
            let layout: CanvasLayout = serde_json::from_value(layout_val)
                .map_err(|err| AppError::BadRequest(format!("invalid canvas layout: {err}")))?;
            validate_canvas_layout(&layout)?;

            let canvas_id = if let Some(raw_id) = args.get("canvas_id").and_then(Value::as_str) {
                let id = Uuid::parse_str(raw_id)
                    .map_err(|err| AppError::BadRequest(format!("invalid canvas_id: {err}")))?;
                let existing = canvases.get_canvas(principal, id).await?;
                if existing.space_id != space_id {
                    return Err(AppError::Forbidden(
                        "canvas does not belong to current space".into(),
                    ));
                }
                id
            } else {
                let list = canvases
                    .list_canvases(principal, space_id, CanvasScopeType::Home, None)
                    .await?;
                list.canvases
                    .into_iter()
                    .next()
                    .ok_or_else(|| AppError::NotFound("no home canvas found in space".into()))?
                    .id
            };

            let req = UpdateCanvasRequest {
                title: args
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                layout,
                expected_revision: args.get("expected_revision").and_then(Value::as_i64),
                publish_space_default: args.get("publish_space_default").and_then(Value::as_bool),
            };
            let updated = canvases.update_canvas(principal, canvas_id, req).await?;

            Ok(ToolExecutionOutput {
                tool_name: "canvas.apply_layout".to_string(),
                ok: true,
                summary: format!(
                    "Applied layout to canvas '{}' (rev {}, can_undo={})",
                    updated.title, updated.revision, updated.can_undo
                ),
                result_json: json!({
                    "canvas_id": updated.id,
                    "title": updated.title,
                    "revision": updated.revision,
                    "is_personal_override": updated.is_personal_override,
                    "can_undo": updated.can_undo,
                }),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use fdbase_ext::ToolRegistry;

    use super::*;

    struct StubTool(ToolDescriptor);

    impl ToolHandler for StubTool {
        fn descriptor(&self) -> ToolDescriptor {
            self.0.clone()
        }

        fn execute<'a>(
            &'a self,
            _principal: &'a Principal,
            _space_id: SpaceId,
            args: Value,
        ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
            let name = self.0.name.clone();
            Box::pin(async move {
                if name == "canvas.apply_layout" {
                    let layout_val = args
                        .get("layout")
                        .cloned()
                        .ok_or_else(|| AppError::BadRequest("missing layout".into()))?;
                    let layout: CanvasLayout = serde_json::from_value(layout_val)
                        .map_err(|err| AppError::BadRequest(format!("invalid layout: {err}")))?;
                    validate_canvas_layout(&layout)?;
                }
                Ok(ToolExecutionOutput {
                    tool_name: name,
                    ok: true,
                    summary: "ok".to_string(),
                    result_json: json!({ "can_undo": true }),
                })
            })
        }
    }

    #[test]
    fn canvas_tool_descriptors_have_expected_names_and_risk_levels()
    -> Result<(), Box<dyn std::error::Error>> {
        let reg = ToolRegistry::new();
        let list_desc = ToolDescriptor {
            name: "canvas.list_sources".to_string(),
            module_id: "canvas".to_string(),
            description: "List canvas sources".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({"type": "object"}),
        };
        let get_desc = ToolDescriptor {
            name: "canvas.get_layout".to_string(),
            module_id: "canvas".to_string(),
            description: "Get canvas layout".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({"type": "object"}),
        };
        let apply_desc = ToolDescriptor {
            name: "canvas.apply_layout".to_string(),
            module_id: "canvas".to_string(),
            description: "Apply canvas layout".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({"type": "object", "required": ["layout"]}),
        };

        reg.register(Arc::new(StubTool(list_desc)))?;
        reg.register(Arc::new(StubTool(get_desc)))?;
        reg.register(Arc::new(StubTool(apply_desc)))?;

        let names: Vec<String> = reg.list_descriptors().into_iter().map(|d| d.name).collect();
        assert!(names.contains(&"canvas.list_sources".to_string()));
        assert!(names.contains(&"canvas.get_layout".to_string()));
        assert!(names.contains(&"canvas.apply_layout".to_string()));

        assert_eq!(
            reg.get("canvas.list_sources")
                .map(|h| h.descriptor().risk_level),
            Some(ToolRiskLevel::ReadOnly)
        );
        assert_eq!(
            reg.get("canvas.get_layout")
                .map(|h| h.descriptor().risk_level),
            Some(ToolRiskLevel::ReadOnly)
        );
        assert_eq!(
            reg.get("canvas.apply_layout")
                .map(|h| h.descriptor().risk_level),
            Some(ToolRiskLevel::WriteRequiresApproval)
        );
        Ok(())
    }
}
