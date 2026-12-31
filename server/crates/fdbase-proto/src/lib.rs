pub mod dto;
pub mod ids;
pub mod sync;

pub use ids::*;

pub use dto::calendar::{
    CalendarConflict, CalendarEventOccurrence, CalendarEventSummary, CalendarSummary,
    CreateCalendarEventRequest, CreateCalendarRequest, FreeBusyResponse, ImportIcsRequest,
    ImportIcsResponse, UpdateCalendarEventRequest, UpdateCalendarRequest,
};
pub use dto::channels::{
    ChannelBindingSummary, ChannelImCardCallbackRequest, ChannelImCardCallbackResponse,
    ChannelImCardSummary, CreateChannelBindingRequest, SendChannelImCardRequest,
};
pub use dto::collab::{
    CollabAnchor, CollabCommentView, CollabPresenceHeartbeatRequest, CollabPresenceMember,
    CollabThreadSummary, CreateCollabCommentRequest, CreateCollabThreadRequest,
    UpdateCollabThreadStatusRequest,
};
pub use dto::compat::{
    ClientCapabilitiesResponse, ComputeNodeHeartbeatRequest, ComputeNodeHeartbeatResponse,
    MinClientVersion, PairCodeCreateResponse, PairCodeRedeemRequest, PairCodeRedeemResponse,
    ShellBootstrapResponse, WebTicketCreateResponse, WebTicketRedeemRequest,
    WebTicketRedeemResponse,
};
pub use dto::connectors::{
    ConnectorInboundSyncRequest, ConnectorSummary, ConnectorSyncResult, ConnectorSyncRunSummary,
    ConnectorWritebackRequest, CreateConnectorRequest, UpdateConnectorRequest,
};
pub use dto::devstudio::{DevStudioProbeSummary, RunDevStudioProbeRequest};
pub use dto::ext::{
    GlobalSearchHit, GlobalSearchResponse, ToolDescriptor, ToolExecutionOutput, ToolInvocation,
    ToolRiskLevel,
};
pub use dto::fitout::{
    ApplyOverlayPatchRequest, FitoutInstallSummary, FitoutManifestSpec, ImportFitoutRequest,
    OverlayRevisionSummary, OverlayUpgradeResult,
};
pub use dto::gitkb::{
    GitKbFileSnapshot, GitKbPullRequest, GitKbPushRequest, GitKbRemoteCheckRequest,
    GitKbRemoteCheckResponse, GitKbRepoConfigSummary, GitKbSyncResult, GitKbSyncRunSummary,
    UpsertGitKbRepoRequest,
};
pub use dto::kb::{
    CreateDocumentRequest, CreateFolderRequest, DocumentCitation, DocumentDetail, DocumentSummary,
    FolderSummary, KbSearchHit, UpdateDocumentRequest, UpdateFolderRequest,
};
pub use dto::meetings::{
    CreateMeetingActionItemRequest, CreateMeetingRequest, MeetingActionItemSummary, MeetingDetail,
    MeetingSummary, UpdateMeetingActionItemRequest, UpdateMeetingRequest,
};
pub use dto::ontology::{
    CreateOntologyActionTypeRequest, CreateOntologyLinkRequest, CreateOntologyLinkTypeRequest,
    CreateOntologyObjectRequest, CreateOntologyObjectTypeRequest, ExecuteOntologyActionRequest,
    OntologyActionRunSummary, OntologyActionTypeSummary, OntologyLinkSummary,
    OntologyLinkTypeSummary, OntologyObjectSummary, OntologyObjectTypeSummary, OntologyOspRule,
    OntologyPropertySpec, OntologyPspRule, QueryOntologyObjectsRequest,
    QueryOntologyObjectsResponse, UpdateOntologyObjectRequest, UpdateOntologyObjectTypeRequest,
};
pub use dto::projects::{
    BatchTransitionTasksRequest, BatchTransitionTasksResponse, CreateMilestoneRequest,
    CreateProjectRequest, CreateTaskRequest, MilestoneSummary, ProjectDetail, ProjectSummary,
    TaskSummary, TransitionTaskRequest, UpdateMilestoneRequest, UpdateProjectRequest,
    UpdateTaskRequest,
};
pub use dto::rag::{
    IndexRagDocumentRequest, RagChunkInput, RagDocumentSummary, RagSearchHit, RagSearchRequest,
    RagSearchResponse, RagStatusResponse,
};
pub use dto::refinery::{
    ChunkBbox, RefineryChunkView, RefineryDocumentDetail, RefineryDocumentSummary,
    RefinerySearchHit, SubmitRefineryTextRequest,
};
pub use dto::tables::{
    BulkImportRecordsRequest, BulkImportRecordsResponse, CreateFieldRequest, CreateRecordRequest,
    CreateTableRequest, QueryRecordsRequest, QueryRecordsResponse, TableDetail, TableFieldView,
    TableRecordView, TableSummary, UpdateFieldRequest, UpdateRecordRequest, UpdateTableRequest,
};
pub use dto::workflows::{
    CreateWorkflowRequest, ResumeWorkflowRequest, TriggerWorkflowRequest, UpdateWorkflowRequest,
    WorkflowDefinitionSummary, WorkflowRunDetail, WorkflowRunSummary, WorkflowStepRunSummary,
    WorkflowStepSpec,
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
    /// Lifecycle status of a project.
    pub enum ProjectStatus {
        Active => "active",
        Archived => "archived",
    }
}

define_str_enum! {
    /// Lifecycle status of a project milestone.
    pub enum MilestoneStatus {
        Open => "open",
        Completed => "completed",
    }
}

define_str_enum! {
    /// Lifecycle status of a project task.
    pub enum TaskStatus {
        Backlog => "backlog",
        Todo => "todo",
        InProgress => "in_progress",
        InReview => "in_review",
        Done => "done",
        Cancelled => "cancelled",
    }
}

impl TaskStatus {
    /// Returns the valid next lifecycle statuses reachable from `self`.
    #[must_use]
    pub const fn allowed_transitions(&self) -> &'static [Self] {
        match self {
            Self::Backlog => &[Self::Todo, Self::InProgress, Self::Cancelled],
            Self::Todo => &[Self::Backlog, Self::InProgress, Self::Cancelled],
            Self::InProgress => &[Self::Todo, Self::InReview, Self::Done, Self::Cancelled],
            Self::InReview => &[Self::InProgress, Self::Done, Self::Cancelled],
            Self::Done => &[Self::InProgress],
            Self::Cancelled => &[Self::Backlog, Self::Todo],
        }
    }

    /// Returns whether transitioning from `self` to `next` is permitted.
    ///
    /// Same-status transitions (`*self == next`) are always treated as valid no-ops.
    #[must_use]
    pub fn can_transition_to(&self, next: Self) -> bool {
        *self == next || self.allowed_transitions().contains(&next)
    }
}

define_str_enum! {
    /// Priority level of a project task.
    pub enum TaskPriority {
        Low => "low",
        Medium => "medium",
        High => "high",
        Urgent => "urgent",
    }
}

define_str_enum! {
    /// Lifecycle status of a collaboration annotation thread.
    pub enum CollabThreadStatus {
        Open => "open",
        Resolved => "resolved",
    }
}

define_str_enum! {
    /// Execution status of an asynchronous document refinery job.
    pub enum RefineryJobStatus {
        Queued => "queued",
        Processing => "processing",
        Ready => "ready",
        Failed => "failed",
    }
}

define_str_enum! {
    /// Parser implementation used to refine an unstructured document.
    pub enum RefineryParserKind {
        Builtin => "builtin",
        WireExternal => "wire_external",
    }
}

define_str_enum! {
    /// Active vector storage and search backend mode for the RAG module.
    pub enum RagBackendMode {
        PgVector => "pgvector",
        PurePgFallback => "pure_pg_fallback",
    }
}

define_str_enum! {
    /// Indexing lifecycle status of a RAG document.
    pub enum RagIndexStatus {
        Queued => "queued",
        Indexing => "indexing",
        Ready => "ready",
        Failed => "failed",
    }
}

define_str_enum! {
    /// Retrieval strategy used when executing a RAG search query.
    pub enum RagSearchStrategy {
        Hybrid => "hybrid",
        Lexical => "lexical",
        Vector => "vector",
    }
}

define_str_enum! {
    /// Authentication method used when connecting to a remote GitKB repository.
    pub enum GitKbAuthKind {
        None => "none",
        Pat => "pat",
        SshKey => "ssh_key",
    }
}

define_str_enum! {
    /// Sync direction for a GitKB pull/push execution.
    pub enum GitKbSyncDirection {
        Pull => "pull",
        Push => "push",
    }
}

define_str_enum! {
    /// Execution or repository sync status for GitKB.
    pub enum GitKbSyncStatus {
        Idle => "idle",
        Succeeded => "succeeded",
        Conflict => "conflict",
        Failed => "failed",
        PendingApproval => "pending_approval",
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
    /// Property-level Security Policy (PSP) masking strategy.
    pub enum OntologyPspMaskKind {
        Redact => "redact",
        Hash => "hash",
        Partial => "partial",
        Hide => "hide",
    }
}

define_str_enum! {
    /// Execution lifecycle status of a kinetic ontology action run.
    pub enum OntologyActionStatus {
        PendingApproval => "pending_approval",
        Executed => "executed",
        Rejected => "rejected",
        Failed => "failed",
    }
}

define_str_enum! {
    /// Operational lifecycle status of an external connector.
    pub enum ConnectorStatus {
        Active => "active",
        Paused => "paused",
        Error => "error",
    }
}

define_str_enum! {
    /// Data flow direction of a connector sync execution.
    pub enum ConnectorDirection {
        Inbound => "inbound",
        Outbound => "outbound",
    }
}

define_str_enum! {
    /// Outcome status of a connector sync or writeback run.
    pub enum ConnectorSyncStatus {
        Succeeded => "succeeded",
        BlockedAntiloop => "blocked_antiloop",
        RateLimited => "rate_limited",
        PendingApproval => "pending_approval",
        Failed => "failed",
    }
}

define_str_enum! {
    /// External IM or notification provider kind for a channel binding.
    pub enum ChannelProviderKind {
        Feishu => "feishu",
        Wecom => "wecom",
        Email => "email",
        Webhook => "webhook",
        Custom => "custom",
    }
}

define_str_enum! {
    /// Lifecycle status of an interactive IM approval card.
    pub enum ChannelCardStatus {
        Sent => "sent",
        Approved => "approved",
        Rejected => "rejected",
        Expired => "expired",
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
            ProjectId::new(),
            MilestoneId::new(),
            TaskId::new(),
            CollabThreadId::new(),
            CollabCommentId::new(),
            RefineryDocumentId::new(),
            RefineryChunkId::new(),
            RagDocumentId::new(),
            RagChunkId::new(),
            GitKbRepoId::new(),
            GitKbSyncRunId::new(),
            WorkflowId::new(),
            WorkflowRunId::new(),
            WorkflowStepRunId::new(),
            OntologyObjectTypeId::new(),
            OntologyLinkTypeId::new(),
            OntologyActionTypeId::new(),
            OntologyObjectId::new(),
            OntologyLinkId::new(),
            OntologyActionRunId::new(),
            ConnectorId::new(),
            ConnectorSyncRunId::new(),
            ChannelBindingId::new(),
            ChannelCardId::new(),
            DevStudioProbeId::new(),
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
            serde_json::to_string(&ProviderKind::OpenaiCompatible)?,
            "\"openai_compatible\""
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
        assert_eq!(ProjectStatus::Active.as_str(), "active");
        assert_eq!(
            "archived".parse::<ProjectStatus>()?,
            ProjectStatus::Archived
        );
        assert_eq!(MilestoneStatus::Open.as_str(), "open");
        assert_eq!(
            "completed".parse::<MilestoneStatus>()?,
            MilestoneStatus::Completed
        );
        assert_eq!(TaskStatus::InReview.as_str(), "in_review");
        assert_eq!("backlog".parse::<TaskStatus>()?, TaskStatus::Backlog);
        assert_eq!(TaskPriority::Urgent.as_str(), "urgent");
        assert_eq!("low".parse::<TaskPriority>()?, TaskPriority::Low);
        assert_eq!(CollabThreadStatus::Open.as_str(), "open");
        assert_eq!(
            "resolved".parse::<CollabThreadStatus>()?,
            CollabThreadStatus::Resolved
        );
        assert_eq!(RefineryJobStatus::Processing.as_str(), "processing");
        assert_eq!(
            "queued".parse::<RefineryJobStatus>()?,
            RefineryJobStatus::Queued
        );
        assert_eq!(
            "ready".parse::<RefineryJobStatus>()?,
            RefineryJobStatus::Ready
        );
        assert_eq!(
            "failed".parse::<RefineryJobStatus>()?,
            RefineryJobStatus::Failed
        );
        assert_eq!(RefineryParserKind::Builtin.as_str(), "builtin");
        assert_eq!(
            "wire_external".parse::<RefineryParserKind>()?,
            RefineryParserKind::WireExternal
        );
        assert_eq!(RagBackendMode::PgVector.as_str(), "pgvector");
        assert_eq!(
            "pure_pg_fallback".parse::<RagBackendMode>()?,
            RagBackendMode::PurePgFallback
        );
        assert_eq!(RagIndexStatus::Indexing.as_str(), "indexing");
        assert_eq!("queued".parse::<RagIndexStatus>()?, RagIndexStatus::Queued);
        assert_eq!("ready".parse::<RagIndexStatus>()?, RagIndexStatus::Ready);
        assert_eq!("failed".parse::<RagIndexStatus>()?, RagIndexStatus::Failed);
        assert_eq!(RagSearchStrategy::Hybrid.as_str(), "hybrid");
        assert_eq!(
            "lexical".parse::<RagSearchStrategy>()?,
            RagSearchStrategy::Lexical
        );
        assert_eq!(
            "vector".parse::<RagSearchStrategy>()?,
            RagSearchStrategy::Vector
        );
        assert_eq!(GitKbAuthKind::None.as_str(), "none");
        assert_eq!("pat".parse::<GitKbAuthKind>()?, GitKbAuthKind::Pat);
        assert_eq!("ssh_key".parse::<GitKbAuthKind>()?, GitKbAuthKind::SshKey);
        assert_eq!(GitKbSyncDirection::Pull.as_str(), "pull");
        assert_eq!(
            "push".parse::<GitKbSyncDirection>()?,
            GitKbSyncDirection::Push
        );
        assert_eq!(GitKbSyncStatus::Idle.as_str(), "idle");
        assert_eq!(
            "succeeded".parse::<GitKbSyncStatus>()?,
            GitKbSyncStatus::Succeeded
        );
        assert_eq!(
            "conflict".parse::<GitKbSyncStatus>()?,
            GitKbSyncStatus::Conflict
        );
        assert_eq!(
            "failed".parse::<GitKbSyncStatus>()?,
            GitKbSyncStatus::Failed
        );
        assert_eq!(
            "pending_approval".parse::<GitKbSyncStatus>()?,
            GitKbSyncStatus::PendingApproval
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
        assert_eq!(OntologyPspMaskKind::Redact.as_str(), "redact");
        assert_eq!(
            "hash".parse::<OntologyPspMaskKind>()?,
            OntologyPspMaskKind::Hash
        );
        assert_eq!(
            "partial".parse::<OntologyPspMaskKind>()?,
            OntologyPspMaskKind::Partial
        );
        assert_eq!(
            "hide".parse::<OntologyPspMaskKind>()?,
            OntologyPspMaskKind::Hide
        );
        assert_eq!(
            OntologyActionStatus::PendingApproval.as_str(),
            "pending_approval"
        );
        assert_eq!(
            "executed".parse::<OntologyActionStatus>()?,
            OntologyActionStatus::Executed
        );
        assert_eq!(
            "rejected".parse::<OntologyActionStatus>()?,
            OntologyActionStatus::Rejected
        );
        assert_eq!(
            "failed".parse::<OntologyActionStatus>()?,
            OntologyActionStatus::Failed
        );
        assert_eq!(ConnectorStatus::Active.as_str(), "active");
        assert_eq!(
            "paused".parse::<ConnectorStatus>()?,
            ConnectorStatus::Paused
        );
        assert_eq!("error".parse::<ConnectorStatus>()?, ConnectorStatus::Error);
        assert_eq!(ConnectorDirection::Inbound.as_str(), "inbound");
        assert_eq!(
            "outbound".parse::<ConnectorDirection>()?,
            ConnectorDirection::Outbound
        );
        assert_eq!(
            ConnectorSyncStatus::BlockedAntiloop.as_str(),
            "blocked_antiloop"
        );
        assert_eq!(
            "rate_limited".parse::<ConnectorSyncStatus>()?,
            ConnectorSyncStatus::RateLimited
        );
        assert_eq!(
            "pending_approval".parse::<ConnectorSyncStatus>()?,
            ConnectorSyncStatus::PendingApproval
        );
        assert_eq!(ChannelProviderKind::Feishu.as_str(), "feishu");
        assert_eq!(
            "wecom".parse::<ChannelProviderKind>()?,
            ChannelProviderKind::Wecom
        );
        assert_eq!(
            "custom".parse::<ChannelProviderKind>()?,
            ChannelProviderKind::Custom
        );
        assert_eq!(ChannelCardStatus::Sent.as_str(), "sent");
        assert_eq!(
            "expired".parse::<ChannelCardStatus>()?,
            ChannelCardStatus::Expired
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
    fn task_status_state_machine_enforces_allowed_and_forbidden_transitions() {
        let all = [
            TaskStatus::Backlog,
            TaskStatus::Todo,
            TaskStatus::InProgress,
            TaskStatus::InReview,
            TaskStatus::Done,
            TaskStatus::Cancelled,
        ];
        for status in all {
            assert!(status.can_transition_to(status));
        }

        // Allowed transitions
        assert!(TaskStatus::Backlog.can_transition_to(TaskStatus::Todo));
        assert!(TaskStatus::Backlog.can_transition_to(TaskStatus::InProgress));
        assert!(TaskStatus::Backlog.can_transition_to(TaskStatus::Cancelled));
        assert!(TaskStatus::Todo.can_transition_to(TaskStatus::Backlog));
        assert!(TaskStatus::Todo.can_transition_to(TaskStatus::InProgress));
        assert!(TaskStatus::Todo.can_transition_to(TaskStatus::Cancelled));
        assert!(TaskStatus::InProgress.can_transition_to(TaskStatus::Todo));
        assert!(TaskStatus::InProgress.can_transition_to(TaskStatus::InReview));
        assert!(TaskStatus::InProgress.can_transition_to(TaskStatus::Done));
        assert!(TaskStatus::InProgress.can_transition_to(TaskStatus::Cancelled));
        assert!(TaskStatus::InReview.can_transition_to(TaskStatus::InProgress));
        assert!(TaskStatus::InReview.can_transition_to(TaskStatus::Done));
        assert!(TaskStatus::InReview.can_transition_to(TaskStatus::Cancelled));
        assert!(TaskStatus::Done.can_transition_to(TaskStatus::InProgress));
        assert!(TaskStatus::Cancelled.can_transition_to(TaskStatus::Backlog));
        assert!(TaskStatus::Cancelled.can_transition_to(TaskStatus::Todo));

        // Explicitly forbidden transitions
        assert!(!TaskStatus::Backlog.can_transition_to(TaskStatus::Done));
        assert!(!TaskStatus::Backlog.can_transition_to(TaskStatus::InReview));
        assert!(!TaskStatus::Todo.can_transition_to(TaskStatus::Done));
        assert!(!TaskStatus::Todo.can_transition_to(TaskStatus::InReview));
        assert!(!TaskStatus::Done.can_transition_to(TaskStatus::Backlog));
        assert!(!TaskStatus::Done.can_transition_to(TaskStatus::Todo));
        assert!(!TaskStatus::Done.can_transition_to(TaskStatus::InReview));
        assert!(!TaskStatus::Done.can_transition_to(TaskStatus::Cancelled));
        assert!(!TaskStatus::Cancelled.can_transition_to(TaskStatus::Done));
        assert!(!TaskStatus::Cancelled.can_transition_to(TaskStatus::InProgress));
        assert!(!TaskStatus::Cancelled.can_transition_to(TaskStatus::InReview));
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
