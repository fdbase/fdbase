pub mod dto;
pub mod ids;
pub mod sync;

pub use ids::*;

pub use dto::bots::{
    BotComputeNodeOptionDto, BotHarnessStatusDto, BotMessageAttachmentDto, BotPluginAccessDecision,
    BotPluginBindingDto, BotPluginBindingInput, BotSummary, BotTeamTaskDto, BotThreadMessageDto,
    BotThreadSummary, CancelBotThreadRunResponse, CreateBotRequest, CreateBotTeamTaskRequest,
    CreateBotThreadRequest, EvaluateBotPluginAccessRequest, LocalHarnessBinding, LocalHarnessKind,
    PostBotThreadMessageRequest, PostBotThreadMessageResponse, SetBotPluginBindingsRequest,
    UpdateBotHarnessBindingRequest, UpdateBotRequest, UpdateBotTeamTaskRequest,
};
pub use dto::calendar::{
    CalendarConflict, CalendarEventOccurrence, CalendarEventSummary, CalendarEventTransparency,
    CalendarFreeSlot, CalendarSourceKind, CalendarSummary, CalendarSyncStatus,
    CreateCalendarEventRequest, CreateCalendarRequest, CreateIcsSubscriptionRequest,
    EnsureDefaultCalendarRequest, FindFreeSlotsResponse, FreeBusyResponse, ImportIcsRequest,
    ImportIcsResponse, TriggerCalendarSyncResponse, UpdateCalendarEventRequest,
    UpdateCalendarRequest,
};
pub use dto::compat::{
    ClientCapabilitiesResponse, ComputeNodeHeartbeatRequest, ComputeNodeHeartbeatResponse,
    MinClientVersion, PairCodeCreateResponse, PairCodeRedeemRequest, PairCodeRedeemResponse,
    ShellBootstrapResponse, WebTicketCreateResponse, WebTicketRedeemRequest,
    WebTicketRedeemResponse,
};
pub use dto::ext::{
    GlobalSearchHit, GlobalSearchResponse, ToolDescriptor, ToolExecutionOutput, ToolInvocation,
    ToolRiskLevel,
};
pub use dto::ext_catalog::{UnifiedExtensionCatalogResponse, UnifiedExtensionEntry};
pub use dto::fitout::{
    ApplyOverlayPatchRequest, FitoutInstallSummary, FitoutManifestSpec, ImportFitoutRequest,
    OverlayRevisionSummary, OverlayUpgradeResult,
};
pub use dto::kb::{
    CreateDocumentRequest, CreateFolderRequest, DocumentCitation, DocumentDetail, DocumentSummary,
    FolderSummary, KbSearchHit, UpdateDocumentRequest, UpdateFolderRequest,
};
pub use dto::meetings::{
    CreateMeetingActionItemRequest, CreateMeetingRequest, ExtractMeetingActionsRequest,
    ExtractMeetingActionsResponse, GenerateMeetingMinutesRequest, GenerateMeetingMinutesResponse,
    MeetingActionItemSummary, MeetingDetail, MeetingSummary, MeetingTranscriptSegment,
    PromoteMeetingRequest, RenameMeetingSpeakerRequest, UpdateMeetingActionItemRequest,
    UpdateMeetingRequest, UpsertMeetingSegmentsRequest, UpsertTranscriptSegmentItem,
};
pub use dto::tables::{
    BulkImportRecordsRequest, BulkImportRecordsResponse, CreateFieldRequest, CreateRecordRequest,
    CreateTableRequest, QueryRecordsRequest, QueryRecordsResponse, TableDetail, TableFieldView,
    TableRecordView, TableSummary, UpdateFieldRequest, UpdateRecordRequest, UpdateTableRequest,
    UpdateTableViewsRequest, UpdateTableViewsResponse,
};
pub use dto::workflows::{
    CreateWorkflowRequest, ResumeWorkflowRequest, TriggerWorkflowRequest, UpdateWorkflowRequest,
    WorkflowDefinitionSummary, WorkflowRunDetail, WorkflowRunSummary, WorkflowStepRunSummary,
    WorkflowStepSpec,
};
pub use dto::workspace::{
    CreateWorkspaceNodeRequest, DeleteWorkspaceNodeResponse, ReorderWorkspaceNodesRequest,
    UpdateWorkspaceNodeRequest, WorkspaceNode, WorkspaceNodeListResponse, WorkspaceNodeReorderItem,
};
pub use serde_json;
pub use sync::LockExt;

use std::fmt;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use utoipa::ToSchema;

macro_rules! define_str_enum {
    (
        $(#[$meta:meta])*
        pub enum $name:ident {
            $(
                $variant:ident => $str_val:literal
            ),+ $(,)?
        }
    ) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
        #[serde(rename_all = "snake_case")]
        pub enum $name {
            $($variant,)+
        }

        impl $name {
            /// Returns the canonical snake_case string representation.
            #[must_use]
            pub const fn as_str(&self) -> &'static str {
                match self {
                    $(Self::$variant => $str_val,)+
                }
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }

        impl FromStr for $name {
            type Err = AppError;

            fn from_str(s: &str) -> Result<Self, Self::Err> {
                match s.trim().to_ascii_lowercase().as_str() {
                    $($str_val => Ok(Self::$variant),)+
                    other => Err(AppError::BadRequest(format!(
                        "invalid {} value '{}'",
                        stringify!($name),
                        other
                    ))),
                }
            }
        }
    };
}

define_str_enum! {
    /// Role assigned to an authenticated principal within an organization.
    pub enum Role {
        Owner => "owner",
        Admin => "admin",
        Member => "member",
    }
}

define_str_enum! {
    /// Role assigned to a member within a specific space.
    pub enum SpaceRole {
        Admin => "admin",
        Editor => "editor",
        Viewer => "viewer",
    }
}

define_str_enum! {
    /// Lifecycle status of a user account.
    pub enum UserStatus {
        Active => "active",
        Disabled => "disabled",
    }
}

define_str_enum! {
    /// Ownership scope for an encrypted secret in the vault.
    pub enum SecretScopeType {
        Org => "org",
        Space => "space",
        Provider => "provider",
    }
}

define_str_enum! {
    /// Supported upstream LLM provider protocols.
    pub enum ProviderKind {
        OpenaiCompatible => "openai_compatible",
        OpenaiResponses => "openai_responses",
        Anthropic => "anthropic",
        Ollama => "ollama",
        Gemini => "gemini",
    }
}

define_str_enum! {
    /// Risk classification for a HITL approval request.
    pub enum ApprovalRiskLevel {
        Low => "low",
        Medium => "medium",
        High => "high",
        Critical => "critical",
    }
}

define_str_enum! {
    /// Current lifecycle state of a HITL approval request.
    pub enum ApprovalStatus {
        Pending => "pending",
        Approved => "approved",
        Rejected => "rejected",
        Expired => "expired",
    }
}

define_str_enum! {
    /// Decision action submitted by a reviewer on a pending approval.
    pub enum ApprovalDecision {
        Approve => "approve",
        Reject => "reject",
    }
}

define_str_enum! {
    /// Author role of a persisted chat message.
    pub enum MessageRole {
        User => "user",
        Assistant => "assistant",
        System => "system",
        Tool => "tool",
    }
}

define_str_enum! {
    /// Delivery and generation state of a chat message.
    pub enum MessageStatus {
        Streaming => "streaming",
        Completed => "completed",
        Cancelled => "cancelled",
        Failed => "failed",
    }
}

define_str_enum! {
    /// Deployment channel used by the continuous updater.
    pub enum UpdateMode {
        Docker => "docker",
        Binary => "binary",
    }
}

define_str_enum! {
    /// Execution state of an update job.
    pub enum UpdateJobStatus {
        Pending => "pending",
        BackingUp => "backing_up",
        Applying => "applying",
        Verifying => "verifying",
        Succeeded => "succeeded",
        RolledBack => "rolled_back",
        Failed => "failed",
    }
}

define_str_enum! {
    /// Storage kind of a knowledge base document.
    pub enum DocumentKind {
        Markdown => "markdown",
        File => "file",
    }
}

define_str_enum! {
    /// Supported column types for structured multi-dimensional tables.
    pub enum FieldType {
        Text => "text",
        Number => "number",
        Boolean => "boolean",
        Date => "date",
        Select => "select",
        MultiSelect => "multi_select",
        Url => "url",
        Email => "email",
    }
}

define_str_enum! {
    /// Lifecycle status of a calendar event.
    pub enum CalendarEventStatus {
        Confirmed => "confirmed",
        Tentative => "tentative",
        Cancelled => "cancelled",
    }
}

define_str_enum! {
    /// Lifecycle status of a meeting record.
    pub enum MeetingStatus {
        Scheduled => "scheduled",
        InProgress => "in_progress",
        Completed => "completed",
        Cancelled => "cancelled",
    }
}

define_str_enum! {
    /// Lifecycle status of a meeting action item.
    pub enum MeetingActionStatus {
        Open => "open",
        InProgress => "in_progress",
        Done => "done",
        Cancelled => "cancelled",
    }
}

define_str_enum! {
    /// Priority level of a meeting action item.
    pub enum MeetingActionPriority {
        Low => "low",
        Medium => "medium",
        High => "high",
    }
}

define_str_enum! {
    /// Trigger mechanism that initiates a workflow run.
    pub enum WorkflowTriggerKind {
        Manual => "manual",
        Webhook => "webhook",
        Schedule => "schedule",
        Event => "event",
    }
}

define_str_enum! {
    /// Execution kind of a workflow DAG step.
    pub enum WorkflowStepKind {
        Compute => "compute",
        Condition => "condition",
        WriteAction => "write_action",
        Notify => "notify",
        ToolCall => "tool_call",
        AiPrompt => "ai_prompt",
        HttpRequest => "http_request",
        Delay => "delay",
    }
}

define_str_enum! {
    /// Lifecycle status of a checkpointed workflow run.
    pub enum WorkflowRunStatus {
        Pending => "pending",
        Running => "running",
        WaitingApproval => "waiting_approval",
        Succeeded => "succeeded",
        Failed => "failed",
        Cancelled => "cancelled",
    }
}

define_str_enum! {
    /// Lifecycle status of an individual workflow step run.
    pub enum WorkflowStepStatus {
        Pending => "pending",
        Running => "running",
        WaitingApproval => "waiting_approval",
        Succeeded => "succeeded",
        Failed => "failed",
        Skipped => "skipped",
    }
}

define_str_enum! {
    /// Classification of an importable fitout asset pack.
    pub enum FitoutAssetKind {
        Template => "template",
        Theme => "theme",
        Fitout => "fitout",
    }
}

define_str_enum! {
    /// Lifecycle status of a fitout pack installation.
    pub enum FitoutInstallStatus {
        Installed => "installed",
        Upgraded => "upgraded",
        RolledBack => "rolled_back",
        Failed => "failed",
    }
}

define_str_enum! {
    /// Layer targeting for an RFC 7396 overlay merge patch.
    pub enum OverlayLayerKind {
        L4Vendor => "l4_vendor",
        L5Tenant => "l5_tenant",
    }
}

/// Authenticated identity envelope propagated across handlers and services.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Principal {
    pub user_id: UserId,
    pub org_id: OrgId,
    pub role: Role,
    pub email: String,
    pub display_name: String,
    pub session_id: SessionId,
}

/// Structured domain error mapped cleanly to HTTP status codes and machine codes.
#[derive(Debug, Error)]
pub enum AppError {
    #[error("not found: {0}")]
    NotFound(String),
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("bad request: {0}")]
    BadRequest(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("rate limited: {0}")]
    RateLimited(String),
    #[error("service unavailable: {0}")]
    ServiceUnavailable(String),
    #[error("configuration error: {0}")]
    Config(String),
    #[error("internal error: {0}")]
    Internal(String),
}

impl AppError {
    /// Returns the corresponding HTTP status code.
    #[must_use]
    pub const fn http_status(&self) -> u16 {
        match self {
            Self::NotFound(_) => 404,
            Self::Unauthorized(_) => 401,
            Self::Forbidden(_) => 403,
            Self::BadRequest(_) => 400,
            Self::Conflict(_) => 409,
            Self::RateLimited(_) => 429,
            Self::ServiceUnavailable(_) => 503,
            Self::Config(_) | Self::Internal(_) => 500,
        }
    }

    /// Returns a stable machine-readable error code.
    #[must_use]
    pub const fn error_code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "not_found",
            Self::Unauthorized(_) => "unauthorized",
            Self::Forbidden(_) => "forbidden",
            Self::BadRequest(_) => "bad_request",
            Self::Conflict(_) => "conflict",
            Self::RateLimited(_) => "rate_limited",
            Self::ServiceUnavailable(_) => "service_unavailable",
            Self::Config(_) => "config_error",
            Self::Internal(_) => "internal_error",
        }
    }

    /// Converts this domain error into a serializable API response body.
    #[must_use]
    pub fn to_error_body(&self) -> ErrorBody {
        ErrorBody {
            code: self.error_code().to_string(),
            message: self.to_string(),
        }
    }
}

impl From<fdbase_ext_schema::SchemaError> for AppError {
    fn from(err: fdbase_ext_schema::SchemaError) -> Self {
        Self::BadRequest(err.to_string())
    }
}

/// Wire error payload returned by HTTP endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
}

/// Payload returned by `GET /healthz`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct HealthResponse {
    pub status: String,
    pub version: String,
    pub timestamp: DateTime<Utc>,
}

/// Payload returned by `GET /api/v1/system/version`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct VersionInfo {
    pub name: String,
    pub version: String,
    pub edition: String,
    pub api_version: String,
}

/// Static descriptor for a registered FDBase module.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ModuleMeta {
    pub id: &'static str,
    pub name: &'static str,
    pub version: &'static str,
}

/// Pluggable L3 business module lifecycle contract.
pub trait FdbModule: Send + Sync {
    /// Returns immutable metadata identifying this module.
    fn meta(&self) -> ModuleMeta;

    /// Invoked during LIFO graceful shutdown to release resources.
    fn on_shutdown(&self) -> Result<(), AppError> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strongly_typed_ids_roundtrip_json() -> Result<(), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let json = serde_json::to_string(&org_id)?;
        let decoded: OrgId = serde_json::from_str(&json)?;
        assert_eq!(org_id, decoded);

        let msg_id = MessageId::new();
        let parsed_msg: MessageId = msg_id.to_string().parse()?;
        assert_eq!(msg_id, parsed_msg);

        let _ = (
            ProviderId::new(),
            SecretId::new(),
            SessionId::new(),
            UpdateJobId::new(),
            FolderId::new(),
            DocumentId::new(),
            CalendarId::new(),
            CalendarEventId::new(),
            MeetingId::new(),
            MeetingActionItemId::new(),
            WorkflowId::new(),
            WorkflowRunId::new(),
            WorkflowStepRunId::new(),
            FitoutInstallId::new(),
            OverlayRevisionId::new(),
        );

        let principal = Principal {
            user_id: UserId::new(),
            org_id,
            role: Role::Owner,
            email: "owner@fdbase.local".to_string(),
            display_name: "Owner".to_string(),
            session_id: SessionId::new(),
        };
        let p_json = serde_json::to_string(&principal)?;
        let p_decoded: Principal = serde_json::from_str(&p_json)?;
        assert_eq!(principal, p_decoded);
        Ok(())
    }

    #[test]
    fn domain_enums_roundtrip_str_and_serde() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(Role::Owner.as_str(), "owner");
        assert_eq!("admin".parse::<Role>()?, Role::Admin);
        assert_eq!(SpaceRole::Editor.as_str(), "editor");
        assert_eq!("viewer".parse::<SpaceRole>()?, SpaceRole::Viewer);
        assert_eq!(UserStatus::Disabled.as_str(), "disabled");
        assert_eq!("active".parse::<UserStatus>()?, UserStatus::Active);
        assert_eq!(SecretScopeType::Provider.as_str(), "provider");
        assert_eq!(
            "openai_compatible".parse::<ProviderKind>()?,
            ProviderKind::OpenaiCompatible
        );
        assert_eq!(
            "openai_responses".parse::<ProviderKind>()?,
            ProviderKind::OpenaiResponses
        );
        assert_eq!(
            serde_json::to_string(&ProviderKind::OpenaiCompatible)?,
            "\"openai_compatible\""
        );
        assert_eq!(
            serde_json::to_string(&ProviderKind::OpenaiResponses)?,
            "\"openai_responses\""
        );
        assert_eq!(
            "critical".parse::<ApprovalRiskLevel>()?,
            ApprovalRiskLevel::Critical
        );
        assert_eq!(
            "pending".parse::<ApprovalStatus>()?,
            ApprovalStatus::Pending
        );
        assert_eq!(
            "approve".parse::<ApprovalDecision>()?,
            ApprovalDecision::Approve
        );
        assert_eq!("assistant".parse::<MessageRole>()?, MessageRole::Assistant);
        assert_eq!(
            "streaming".parse::<MessageStatus>()?,
            MessageStatus::Streaming
        );
        assert_eq!("binary".parse::<UpdateMode>()?, UpdateMode::Binary);
        assert_eq!(
            "rolled_back".parse::<UpdateJobStatus>()?,
            UpdateJobStatus::RolledBack
        );
        assert_eq!(DocumentKind::Markdown.as_str(), "markdown");
        assert_eq!("file".parse::<DocumentKind>()?, DocumentKind::File);
        assert_eq!(
            serde_json::to_string(&DocumentKind::Markdown)?,
            "\"markdown\""
        );
        assert_eq!(CalendarEventStatus::Confirmed.as_str(), "confirmed");
        assert_eq!(
            "tentative".parse::<CalendarEventStatus>()?,
            CalendarEventStatus::Tentative
        );
        assert_eq!(MeetingStatus::InProgress.as_str(), "in_progress");
        assert_eq!(
            "completed".parse::<MeetingStatus>()?,
            MeetingStatus::Completed
        );
        assert_eq!(MeetingActionStatus::Done.as_str(), "done");
        assert_eq!(
            "in_progress".parse::<MeetingActionStatus>()?,
            MeetingActionStatus::InProgress
        );
        assert_eq!(MeetingActionPriority::High.as_str(), "high");
        assert_eq!(
            "medium".parse::<MeetingActionPriority>()?,
            MeetingActionPriority::Medium
        );
        assert_eq!(WorkflowTriggerKind::Manual.as_str(), "manual");
        assert_eq!(
            "webhook".parse::<WorkflowTriggerKind>()?,
            WorkflowTriggerKind::Webhook
        );
        assert_eq!(
            "schedule".parse::<WorkflowTriggerKind>()?,
            WorkflowTriggerKind::Schedule
        );
        assert_eq!(
            "event".parse::<WorkflowTriggerKind>()?,
            WorkflowTriggerKind::Event
        );
        assert_eq!(WorkflowStepKind::Compute.as_str(), "compute");
        assert_eq!(
            "condition".parse::<WorkflowStepKind>()?,
            WorkflowStepKind::Condition
        );
        assert_eq!(
            "write_action".parse::<WorkflowStepKind>()?,
            WorkflowStepKind::WriteAction
        );
        assert_eq!(
            "notify".parse::<WorkflowStepKind>()?,
            WorkflowStepKind::Notify
        );
        assert_eq!(
            "tool_call".parse::<WorkflowStepKind>()?,
            WorkflowStepKind::ToolCall
        );
        assert_eq!(
            "ai_prompt".parse::<WorkflowStepKind>()?,
            WorkflowStepKind::AiPrompt
        );
        assert_eq!(
            "http_request".parse::<WorkflowStepKind>()?,
            WorkflowStepKind::HttpRequest
        );
        assert_eq!(
            "delay".parse::<WorkflowStepKind>()?,
            WorkflowStepKind::Delay
        );
        assert_eq!(WorkflowRunStatus::Pending.as_str(), "pending");
        assert_eq!(
            "running".parse::<WorkflowRunStatus>()?,
            WorkflowRunStatus::Running
        );
        assert_eq!(
            "waiting_approval".parse::<WorkflowRunStatus>()?,
            WorkflowRunStatus::WaitingApproval
        );
        assert_eq!(
            "succeeded".parse::<WorkflowRunStatus>()?,
            WorkflowRunStatus::Succeeded
        );
        assert_eq!(
            "failed".parse::<WorkflowRunStatus>()?,
            WorkflowRunStatus::Failed
        );
        assert_eq!(
            "cancelled".parse::<WorkflowRunStatus>()?,
            WorkflowRunStatus::Cancelled
        );
        assert_eq!(WorkflowStepStatus::Pending.as_str(), "pending");
        assert_eq!(
            "running".parse::<WorkflowStepStatus>()?,
            WorkflowStepStatus::Running
        );
        assert_eq!(
            "waiting_approval".parse::<WorkflowStepStatus>()?,
            WorkflowStepStatus::WaitingApproval
        );
        assert_eq!(
            "succeeded".parse::<WorkflowStepStatus>()?,
            WorkflowStepStatus::Succeeded
        );
        assert_eq!(
            "failed".parse::<WorkflowStepStatus>()?,
            WorkflowStepStatus::Failed
        );
        assert_eq!(
            "skipped".parse::<WorkflowStepStatus>()?,
            WorkflowStepStatus::Skipped
        );
        assert_eq!(FitoutAssetKind::Template.as_str(), "template");
        assert_eq!(
            "fitout".parse::<FitoutAssetKind>()?,
            FitoutAssetKind::Fitout
        );
        assert_eq!(FitoutInstallStatus::RolledBack.as_str(), "rolled_back");
        assert_eq!(
            "upgraded".parse::<FitoutInstallStatus>()?,
            FitoutInstallStatus::Upgraded
        );
        assert_eq!(OverlayLayerKind::L4Vendor.as_str(), "l4_vendor");
        assert_eq!(
            serde_json::to_string(&OverlayLayerKind::L4Vendor)?,
            "\"l4_vendor\""
        );
        assert_eq!(
            "l5_tenant".parse::<OverlayLayerKind>()?,
            OverlayLayerKind::L5Tenant
        );
        assert_eq!(
            serde_json::to_string(&OverlayLayerKind::L5Tenant)?,
            "\"l5_tenant\""
        );

        assert!("unknown_role".parse::<Role>().is_err());
        Ok(())
    }

    #[test]
    fn app_error_maps_http_status_and_codes() {
        assert_eq!(AppError::NotFound("item".into()).http_status(), 404);
        assert_eq!(AppError::Unauthorized("token".into()).http_status(), 401);
        assert_eq!(AppError::Forbidden("space".into()).http_status(), 403);
        assert_eq!(AppError::BadRequest("input".into()).http_status(), 400);
        assert_eq!(AppError::Conflict("dup".into()).http_status(), 409);
        assert_eq!(AppError::RateLimited("quota".into()).http_status(), 429);
        assert_eq!(AppError::Config("bad".into()).http_status(), 500);
        assert_eq!(AppError::Internal("boom".into()).http_status(), 500);
        assert_eq!(AppError::Conflict("dup".into()).error_code(), "conflict");
    }
}
