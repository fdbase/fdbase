//! Extended OpenAPI component schema registrations split out from `openapi.rs`
//! to keep `openapi.rs` concise while preserving identical OpenAPI 3.1 output.

use fdbase_ext::{
    EventHooksSpec, ManifestV2, NetworkPolicy, PermissionsSpec, PgIsolationMode,
    PluginCapabilitySlot, PluginDriver, PluginGrade, ResourceQuotaSpec, RuntimeSpec, RuntimeTier,
    TransportType, UiSlot, VaultSecretDecl, WireChannelAck, WireChannelCardActionParams,
    WireChannelInboundParams, WireChannelOutboundParams, WireHttpInvokeParams,
    WireHttpInvokeResult, WirePluginInfo,
};
use fdbase_mod_memory_dreamer::{DreamAction, DreamProposalDraft};
use fdbase_proto::dto::agent::{
    AgentWorkCapsuleDto, DispatchSupervisorWorkerTask, DispatchSupervisorWorkersRequest,
    DispatchSupervisorWorkersResponse, HandoffRecapDto, NeedsYouApprovalItem,
    NeedsYouApprovalSource, NeedsYouResponse, NeedsYouWorkflowItem, RewindConversationRequest,
    RewindConversationResponse, SpaceSupervisorResponse, SwitchExecutorRequest,
    SwitchExecutorResponse, WorkerConversationSummary,
};
use fdbase_proto::dto::approvals::{TrustCeiling, TrustCeilingEvaluation};
use fdbase_proto::dto::bots::{
    BotComputeNodeOptionDto, BotHarnessStatusDto, BotMessageAttachmentDto, BotPluginAccessDecision,
    BotPluginBindingDto, BotPluginBindingInput, BotSummary, BotTeamTaskDto, BotThreadMessageDto,
    BotThreadSummary, BotTriggerDto, BotTriggerRunDto, CancelBotThreadRunResponse,
    CreateBotRequest, CreateBotTeamTaskRequest, CreateBotThreadRequest, CreateBotTriggerRequest,
    EvaluateBotPluginAccessRequest, LocalHarnessBinding, LocalHarnessKind,
    PostBotThreadMessageRequest, PostBotThreadMessageResponse, RunBotTriggerRequest,
    RunBotTriggerResponse, SetBotPluginBindingsRequest, UpdateBotHarnessBindingRequest,
    UpdateBotRequest, UpdateBotTeamTaskRequest, UpdateBotTriggerRequest,
};
use fdbase_proto::dto::canvases::{
    BuiltinWidgetSource, CanvasLayout, CanvasScopeType, CanvasSourcesResponse, CanvasSummary,
    CanvasWidget, ListCanvasesResponse, PluginWidgetSource, ResolveCanvasRequest,
    ResolveCanvasResponse, ResolvedWidget, ResolvedWidgetStatus, TableFieldSource,
    TableWidgetSource, UpdateCanvasRequest, WidgetAccent, WidgetAppearance, WidgetDensity,
    WidgetPosition, WidgetPrimitive, WidgetSize, WidgetSurface,
};
use fdbase_proto::dto::chat::{
    AgentDotPriority, ConversationKind, ExecutorTargetDto, WorkerConversationStatus,
};
use fdbase_proto::dto::comm::{
    AddParticipantRequest, CommChannelBindingView, CommIdentityKind, CommIdentityView,
    CommIngestResponse, CommMessageResponse, CommProtocol, CommSpaceKind,
    ConversationParticipantView, CreateCommIdentityRequest, DraftThreadReplyRequest,
    DraftThreadReplyResponse, ForwardMessageRequest, ForwardMessageResponse, InboundAttachmentDto,
    InboundParticipantDto, IngestChannelMessageRequest, IngestEmailRequest,
    MarkConversationReadRequest, MergeCommIdentitiesRequest, MessageVisibility, ParticipantRole,
    PostCommMessageRequest, SyncAgentIdentitiesResponse, ThreadViewResponse,
    UpdateCommIdentityRequest, UpsertChannelBindingRequest,
};
use fdbase_proto::dto::compat::{
    ClientCapabilitiesResponse, ComputeNodeHeartbeatRequest, ComputeNodeHeartbeatResponse,
    MinClientVersion, PairCodeCreateResponse, PairCodeRedeemRequest, PairCodeRedeemResponse,
    ShellBootstrapResponse, WebTicketCreateResponse, WebTicketRedeemRequest,
    WebTicketRedeemResponse,
};
use fdbase_proto::dto::connect::{
    AdvertisedRouteView, AuthorizedDeviceListResponse, AuthorizedDeviceView,
    ConnectDriverRuntimeState, ConnectDriverView, ConnectPairResponse, ConnectRouteKind,
    ConnectStatusResponse, DeviceScope, UpdateConnectDriverRequest,
};
use fdbase_proto::dto::events::{AttentionDot, SequencedEvent, SystemEvent};
use fdbase_proto::dto::ext::{
    GlobalSearchHit, GlobalSearchResponse, ToolDescriptor, ToolExecutionOutput, ToolInvocation,
    ToolRiskLevel,
};
use fdbase_proto::dto::ext_catalog::{
    PluginWidgetDecl, PluginWidgetQuickActions, UnifiedExtensionCatalogResponse,
    UnifiedExtensionEntry,
};
use fdbase_proto::dto::mcp::{
    CreateMcpServerRequest, InvokeMcpToolRequest, McpDiscoveredTool, McpJsonRpcError,
    McpJsonRpcRequest, McpJsonRpcResponse, McpServerSummary, McpSyncResponse, McpToolCallResponse,
    McpTransport, UpdateMcpServerRequest,
};
use fdbase_proto::dto::memory::{
    MemoryAuthorKind, MemoryConflictBody, MemoryDriverKind, MemoryEntryView, MemoryForgetResponse,
    MemoryIngestRequest, MemoryKind, MemoryProviderConfigView, MemoryRecallHit,
    MemoryRecallRequest, MemoryRecallResponse, MemoryTier, MemoryUpdateRequest, MemoryVersionView,
    RestoreMemoryVersionRequest, UpdateMemoryProviderConfigRequest,
};
use fdbase_proto::dto::skills::{
    CreateSkillRequest, ScanSkillRequest, SkillFindingSeverity, SkillScanReport,
    SkillSecurityFinding, SkillSummary, UpdateSkillRequest,
};
use fdbase_proto::dto::updater::{TriggerUpdateRequest, UpdateCheckResponse, UpdateJobSummary};
use fdbase_proto::{
    ApplyOverlayPatchRequest, FitoutAssetKind, FitoutInstallId, FitoutInstallStatus,
    FitoutInstallSummary, FitoutManifestSpec, ImportFitoutRequest, OverlayLayerKind,
    OverlayRevisionId, OverlayRevisionSummary, OverlayUpgradeResult,
};
use fdbase_updater::{
    ApplyUpdateOutcome, BackupBlobEntry, EncryptedBackupManifest, ReleaseArtifact,
    RemoteSyncReceipt, RestoreBackupReceipt, SignedReleaseManifest, UpdatePhase,
    UpdateProgressSnapshot, UpdateStatus,
};
use utoipa::{Modify, OpenApi, ToSchema};

/// OpenAPI 3.1 schema mirror for `fdbase_mod_tables::FilterLogicOp`.
#[derive(ToSchema)]
#[schema(as = FilterLogicOp)]
#[allow(dead_code)]
// reason: OpenAPI schema registration mirror for fdbase_mod_tables::FilterLogicOp
enum FilterLogicOpSchema {
    #[schema(rename = "and")]
    And,
    #[schema(rename = "or")]
    Or,
}

/// OpenAPI 3.1 schema mirror for `fdbase_mod_tables::FilterOperator`.
#[derive(ToSchema)]
#[schema(as = FilterOperator)]
#[allow(dead_code)]
// reason: OpenAPI schema registration mirror for fdbase_mod_tables::FilterOperator
enum FilterOperatorSchema {
    #[schema(rename = "eq")]
    Eq,
    #[schema(rename = "neq")]
    Neq,
    #[schema(rename = "contains")]
    Contains,
    #[schema(rename = "not_contains")]
    NotContains,
    #[schema(rename = "gt")]
    Gt,
    #[schema(rename = "gte")]
    Gte,
    #[schema(rename = "lt")]
    Lt,
    #[schema(rename = "lte")]
    Lte,
    #[schema(rename = "is_empty")]
    IsEmpty,
    #[schema(rename = "is_not_empty")]
    IsNotEmpty,
    #[schema(rename = "in")]
    In,
}

/// OpenAPI 3.1 schema mirror for `fdbase_mod_tables::FilterCondition`.
#[derive(ToSchema)]
#[schema(as = FilterCondition)]
#[allow(dead_code)]
// reason: OpenAPI schema registration mirror for fdbase_mod_tables::FilterCondition
struct FilterConditionSchema {
    field: String,
    op: FilterOperatorSchema,
    value: Option<serde_json::Value>,
}

/// OpenAPI 3.1 schema mirror for `fdbase_mod_tables::FilterNode`.
#[derive(ToSchema)]
#[schema(as = FilterNode)]
#[allow(dead_code)]
// reason: OpenAPI schema registration mirror for fdbase_mod_tables::FilterNode
enum FilterNodeSchema {
    Group(Box<FilterGroupSchema>),
    Condition(FilterConditionSchema),
}

/// OpenAPI 3.1 schema mirror for `fdbase_mod_tables::FilterGroup`.
#[derive(ToSchema)]
#[schema(as = FilterGroup)]
#[allow(dead_code)]
// reason: OpenAPI schema registration mirror for fdbase_mod_tables::FilterGroup
struct FilterGroupSchema {
    op: FilterLogicOpSchema,
    #[schema(no_recursion)]
    conditions: Vec<FilterNodeSchema>,
}

/// OpenAPI 3.1 schema mirror for `fdbase_mod_tables::SortDir`.
#[derive(ToSchema)]
#[schema(as = SortDir)]
#[allow(dead_code)]
// reason: OpenAPI schema registration mirror for fdbase_mod_tables::SortDir
enum SortDirSchema {
    #[schema(rename = "asc")]
    Asc,
    #[schema(rename = "desc")]
    Desc,
}

/// OpenAPI 3.1 schema mirror for `fdbase_mod_tables::SortRule`.
#[derive(ToSchema)]
#[schema(as = SortRule)]
#[allow(dead_code)]
// reason: OpenAPI schema registration mirror for fdbase_mod_tables::SortRule
struct SortRuleSchema {
    field: String,
    dir: SortDirSchema,
}

use crate::extension_installer::{
    InstallExtensionRequest, InstallExtensionResponse, InstalledExtensionRecord,
    UninstallExtensionResponse,
};
use crate::routes::chat::{
    AutoTitleRequest, ChatAttachmentInput, ChatAttachmentKindDto, ChatMessageSearchHitDto,
    CompactionRecordDto, EditMessageAndResendRequest, RegenerateMessageRequest,
    SearchMessagesResponse, StreamMessageRequest,
};
use crate::routes::chat_plan::{
    ChatPlanVersionDto, ConversationPlanResponse, PlanStatusDto, ProposalStatusDto,
    ProposePlanStartWorkRequest, ProposePlanStartWorkResponse, ProposedWorkTaskDto,
    SavePlanVersionRequest, WorkCapsuleResponse, WorkCapsuleSummaryDto, WorkPhaseDto,
    WorkTaskSummaryDto,
};
use crate::routes::ext_catalog::{ReloadExtensionsRequest, ReloadExtensionsResponse};
use crate::routes::local::{
    BackupRestoreMode, CreateEncryptedBackupRequest, CreateEncryptedBackupResponse,
    SyncBackupToRemoteRequest, VerifyOrRestoreBackupRequest, VerifyOrRestoreBackupResponse,
};
use crate::routes::memory_evolution::{
    DreamEvidenceTurnInput, DreamSanitizeStatsView, ForgetMemorySubjectRequest,
    HistoryMessageSnippetView, MemoryBatchImportError, MemoryBatchImportItem,
    MemoryBatchImportRequest, MemoryBatchImportResponse, MemoryDreamBatchDecisionRequest,
    MemoryDreamBatchDecisionResponse, MemoryDreamProposalView, MemoryDreamRunView,
    MemoryDreamUndoResponse, MemoryNorthStarMetricsView, MemoryPolicyTemplateView,
    MemoryPolicyView, MemoryPolicyWarningView, MemoryProjectionWritebackRequest,
    MemorySearchHistoryRequest, MemorySearchHistoryResponse, RightToBeForgottenProofView,
    TriggerDreamRunRequest, TriggerDreamRunResponse, UpdateMemoryPolicyRequest,
    UpdatePreferenceOptInRequest, UserCrossSpacePreferenceConfigView,
};
use crate::routes::plugins::UpdatePluginStateByIdRequest;
use crate::routes::setup::{
    BootstrapSetupTemplatesRequest, BootstrapSetupTemplatesResponse, BootstrappedPresetBot,
    DetectedLocalProviderInput, ImportLocalProvidersRequest, ImportLocalProvidersResponse,
    ImportedProviderResult, PresetBotPermissionBinding, PresetBotTemplate,
    PresetBotTriggerTemplate, SetupTemplatesResponse,
};
use crate::routes::setup_sas::{DeviceExitMode, DeviceExitRequest, DeviceExitResponse};
use crate::routes::updater::{
    ApplyUpdateRequest, ApplyUpdateResponse, VerifyManifestRequest, VerifyManifestResponse,
};

#[derive(OpenApi)]
#[openapi(components(schemas(
    // Structured Tables query DSL (W21)
    FilterLogicOpSchema,
    FilterOperatorSchema,
    FilterConditionSchema,
    FilterNodeSchema,
    FilterGroupSchema,
    SortDirSchema,
    SortRuleSchema,
    // Composable Widget Canvases
    CanvasScopeType,
    WidgetSize,
    WidgetSurface,
    WidgetAccent,
    WidgetDensity,
    WidgetAppearance,
    WidgetPosition,
    WidgetPrimitive,
    CanvasWidget,
    CanvasLayout,
    CanvasSummary,
    ListCanvasesResponse,
    UpdateCanvasRequest,
    BuiltinWidgetSource,
    PluginWidgetSource,
    TableFieldSource,
    TableWidgetSource,
    CanvasSourcesResponse,
    ResolveCanvasRequest,
    ResolvedWidgetStatus,
    ResolvedWidget,
    ResolveCanvasResponse,
    // Core Bots (core.bots)
    LocalHarnessKind,
    LocalHarnessBinding,
    UpdateBotHarnessBindingRequest,
    BotComputeNodeOptionDto,
    BotHarnessStatusDto,
    BotSummary,
    CreateBotRequest,
    UpdateBotRequest,
    BotPluginBindingDto,
    BotPluginBindingInput,
    SetBotPluginBindingsRequest,
    EvaluateBotPluginAccessRequest,
    BotPluginAccessDecision,
    BotThreadSummary,
    CreateBotThreadRequest,
    BotThreadMessageDto,
    BotMessageAttachmentDto,
    PostBotThreadMessageRequest,
    PostBotThreadMessageResponse,
    CancelBotThreadRunResponse,
    BotTeamTaskDto,
    CreateBotTeamTaskRequest,
    UpdateBotTeamTaskRequest,
    BotTriggerDto,
    CreateBotTriggerRequest,
    UpdateBotTriggerRequest,
    BotTriggerRunDto,
    RunBotTriggerRequest,
    RunBotTriggerResponse,
    // Fitout & RFC 7396 Overlays
    FitoutInstallId,
    OverlayRevisionId,
    FitoutAssetKind,
    FitoutInstallStatus,
    OverlayLayerKind,
    FitoutManifestSpec,
    FitoutInstallSummary,
    ImportFitoutRequest,
    ApplyOverlayPatchRequest,
    OverlayUpgradeResult,
    OverlayRevisionSummary,
    // Extensions (Tools, Global Search & Wire v2 Plugins)
    ToolRiskLevel,
    ToolDescriptor,
    ToolInvocation,
    ToolExecutionOutput,
    GlobalSearchHit,
    GlobalSearchResponse,
    WirePluginInfo,
    WireHttpInvokeParams,
    WireHttpInvokeResult,
    WireChannelInboundParams,
    WireChannelOutboundParams,
    WireChannelCardActionParams,
    WireChannelAck,
    ManifestV2,
    PluginGrade,
    PluginDriver,
    PluginCapabilitySlot,
    UiSlot,
    NetworkPolicy,
    PluginWidgetQuickActions,
    PluginWidgetDecl,
    UnifiedExtensionEntry,
    UnifiedExtensionCatalogResponse,
    ReloadExtensionsRequest,
    ReloadExtensionsResponse,
    RuntimeTier,
    TransportType,
    PgIsolationMode,
    RuntimeSpec,
    VaultSecretDecl,
    PermissionsSpec,
    EventHooksSpec,
    ResourceQuotaSpec,
    // Bidirectional MCP
    McpTransport,
    McpDiscoveredTool,
    McpServerSummary,
    CreateMcpServerRequest,
    UpdateMcpServerRequest,
    McpSyncResponse,
    InvokeMcpToolRequest,
    McpToolCallResponse,
    McpJsonRpcRequest,
    McpJsonRpcError,
    McpJsonRpcResponse,
    // Pluggable MemoryHub
    MemoryKind,
    MemoryTier,
    MemoryAuthorKind,
    MemoryDriverKind,
    MemoryEntryView,
    MemoryIngestRequest,
    MemoryRecallRequest,
    MemoryRecallHit,
    MemoryRecallResponse,
    MemoryUpdateRequest,
    MemoryForgetResponse,
    MemoryVersionView,
    RestoreMemoryVersionRequest,
    MemoryConflictBody,
    MemoryProviderConfigView,
    UpdateMemoryProviderConfigRequest,
    // Memory Evolution (ADR-0006 P2)
    MemoryPolicyWarningView,
    MemoryPolicyTemplateView,
    MemoryPolicyView,
    UpdateMemoryPolicyRequest,
    DreamAction,
    DreamProposalDraft,
    DreamEvidenceTurnInput,
    DreamSanitizeStatsView,
    MemoryDreamProposalView,
    MemoryDreamRunView,
    TriggerDreamRunRequest,
    TriggerDreamRunResponse,
    MemoryDreamUndoResponse,
    MemoryDreamBatchDecisionRequest,
    MemoryDreamBatchDecisionResponse,
    UserCrossSpacePreferenceConfigView,
    UpdatePreferenceOptInRequest,
    MemoryProjectionWritebackRequest,
    MemoryBatchImportItem,
    MemoryBatchImportRequest,
    MemoryBatchImportError,
    MemoryBatchImportResponse,
    MemorySearchHistoryRequest,
    HistoryMessageSnippetView,
    MemorySearchHistoryResponse,
    ForgetMemorySubjectRequest,
    RightToBeForgottenProofView,
    MemoryNorthStarMetricsView,
    // Space SKILL.md
    SkillFindingSeverity,
    SkillSecurityFinding,
    SkillScanReport,
    ScanSkillRequest,
    SkillSummary,
    CreateSkillRequest,
    UpdateSkillRequest,
    // Chat extensions (Wave 2 + Slice 4 Plan & Work Capsule + ADR-0012 Comm Hub)
    CommIdentityKind,
    CommProtocol,
    CommSpaceKind,
    ParticipantRole,
    MessageVisibility,
    CommChannelBindingView,
    CommIdentityView,
    CommIngestResponse,
    UpsertChannelBindingRequest,
    CreateCommIdentityRequest,
    UpdateCommIdentityRequest,
    MergeCommIdentitiesRequest,
    SyncAgentIdentitiesResponse,
    IngestEmailRequest,
    InboundParticipantDto,
    InboundAttachmentDto,
    IngestChannelMessageRequest,
    ConversationParticipantView,
    AddParticipantRequest,
    MarkConversationReadRequest,
    PostCommMessageRequest,
    ForwardMessageRequest,
    ForwardMessageResponse,
    DraftThreadReplyRequest,
    DraftThreadReplyResponse,
    ThreadViewResponse,
    CommMessageResponse,
    ChatAttachmentKindDto,
    ChatAttachmentInput,
    StreamMessageRequest,
    EditMessageAndResendRequest,
    RegenerateMessageRequest,
    AutoTitleRequest,
    ChatMessageSearchHitDto,
    SearchMessagesResponse,
    CompactionRecordDto,
    PlanStatusDto,
    ProposalStatusDto,
    ProposedWorkTaskDto,
    ChatPlanVersionDto,
    ConversationPlanResponse,
    SavePlanVersionRequest,
    ProposePlanStartWorkRequest,
    ProposePlanStartWorkResponse,
    WorkPhaseDto,
    WorkTaskSummaryDto,
    WorkCapsuleSummaryDto,
    WorkCapsuleResponse,
    // Unified core.agent Hub & Trust Ceiling (ADR-0008)
    ConversationKind,
    WorkerConversationStatus,
    AgentDotPriority,
    ExecutorTargetDto,
    TrustCeiling,
    TrustCeilingEvaluation,
    AgentWorkCapsuleDto,
    WorkerConversationSummary,
    SpaceSupervisorResponse,
    DispatchSupervisorWorkerTask,
    DispatchSupervisorWorkersRequest,
    DispatchSupervisorWorkersResponse,
    SwitchExecutorRequest,
    HandoffRecapDto,
    SwitchExecutorResponse,
    RewindConversationRequest,
    RewindConversationResponse,
    NeedsYouApprovalSource,
    NeedsYouApprovalItem,
    NeedsYouWorkflowItem,
    NeedsYouResponse,
    // Setup 60-second onboarding templates & local provider import
    PresetBotTriggerTemplate,
    PresetBotPermissionBinding,
    PresetBotTemplate,
    SetupTemplatesResponse,
    BootstrapSetupTemplatesRequest,
    BootstrappedPresetBot,
    BootstrapSetupTemplatesResponse,
    DetectedLocalProviderInput,
    ImportLocalProvidersRequest,
    ImportedProviderResult,
    ImportLocalProvidersResponse,
    // Local encrypted backup, restore & remote sync
    BackupBlobEntry,
    EncryptedBackupManifest,
    RestoreBackupReceipt,
    RemoteSyncReceipt,
    CreateEncryptedBackupRequest,
    CreateEncryptedBackupResponse,
    BackupRestoreMode,
    VerifyOrRestoreBackupRequest,
    VerifyOrRestoreBackupResponse,
    SyncBackupToRemoteRequest,
    // Events & Updater
    AttentionDot,
    SequencedEvent,
    SystemEvent,
    UpdateCheckResponse,
    UpdateJobSummary,
    TriggerUpdateRequest,
    ReleaseArtifact,
    SignedReleaseManifest,
    UpdatePhase,
    UpdateProgressSnapshot,
    UpdateStatus,
    ApplyUpdateOutcome,
    VerifyManifestRequest,
    VerifyManifestResponse,
    ApplyUpdateRequest,
    ApplyUpdateResponse,
    // Multi-client compatibility, bootstrap, pairing & compute nodes
    MinClientVersion,
    ClientCapabilitiesResponse,
    ShellBootstrapResponse,
    PairCodeCreateResponse,
    PairCodeRedeemRequest,
    PairCodeRedeemResponse,
    WebTicketCreateResponse,
    WebTicketRedeemRequest,
    WebTicketRedeemResponse,
    ComputeNodeHeartbeatRequest,
    ComputeNodeHeartbeatResponse,
    // Remote Connect (ADR-0009) & SAS Pairing
    DeviceScope,
    ConnectDriverRuntimeState,
    ConnectRouteKind,
    AdvertisedRouteView,
    ConnectDriverView,
    ConnectStatusResponse,
    UpdateConnectDriverRequest,
    AuthorizedDeviceView,
    AuthorizedDeviceListResponse,
    ConnectPairResponse,
    DeviceExitMode,
    DeviceExitRequest,
    DeviceExitResponse,
    // Extension Lifecycle & Unified Plugin Switch (ADR-0013 P0-2)
    UpdatePluginStateByIdRequest,
    InstalledExtensionRecord,
    InstallExtensionRequest,
    InstallExtensionResponse,
    UninstallExtensionResponse,
)))]
struct ExtraSchemasDoc;

pub(crate) struct ExtraSchemasAddon;

impl Modify for ExtraSchemasAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let extra = ExtraSchemasDoc::openapi();
        if let Some(extra_components) = extra.components {
            let components = openapi.components.get_or_insert_with(Default::default);
            components.schemas.extend(extra_components.schemas);
        }
    }
}
