//! Extended OpenAPI component schema registrations split out from `openapi.rs`
//! to keep `openapi.rs` concise while preserving identical OpenAPI 3.1 output.

use fdbase_ext::{
    EventHooksSpec, ManifestV2, NetworkPolicy, PermissionsSpec, PgIsolationMode,
    PluginCapabilitySlot, PluginDriver, PluginGrade, ResourceQuotaSpec, RuntimeSpec, RuntimeTier,
    TransportType, UiSlot, VaultSecretDecl, WireChannelAck, WireChannelCardActionParams,
    WireChannelInboundParams, WireChannelOutboundParams, WireHttpInvokeParams,
    WireHttpInvokeResult, WirePluginInfo,
};
use fdbase_mod_channels::{
    ApprovalActionKind, ApprovalCallbackAction, ApprovalCallbackRequest, ApprovalCallbackResponse,
    DispatchApprovalNotificationRequest, InboundMessage, InboundWebhookRequest,
    InboundWebhookResponse, OutboundApprovalCard,
};
use fdbase_mod_memory_dreamer::{DreamAction, DreamProposalDraft};
use fdbase_proto::dto::bots::{
    BotHarnessStatusDto, BotPluginAccessDecision, BotPluginBindingDto, BotPluginBindingInput,
    BotSummary, BotTeamTaskDto, BotThreadMessageDto, BotThreadSummary, BotTriggerDto,
    BotTriggerRunDto, CreateBotRequest, CreateBotTeamTaskRequest, CreateBotThreadRequest,
    CreateBotTriggerRequest, EvaluateBotPluginAccessRequest, LocalHarnessBinding, LocalHarnessKind,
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
use fdbase_proto::dto::channels::{
    ChannelBindingSummary, ChannelImCardCallbackRequest, ChannelImCardCallbackResponse,
    ChannelImCardSummary, CreateChannelBindingRequest, SendChannelImCardRequest,
};
use fdbase_proto::dto::compat::{
    ClientCapabilitiesResponse, ComputeNodeHeartbeatRequest, ComputeNodeHeartbeatResponse,
    MinClientVersion, PairCodeCreateResponse, PairCodeRedeemRequest, PairCodeRedeemResponse,
    ShellBootstrapResponse, WebTicketCreateResponse, WebTicketRedeemRequest,
    WebTicketRedeemResponse,
};
use fdbase_proto::dto::connectors::{
    ConnectorInboundSyncRequest, ConnectorSummary, ConnectorSyncResult, ConnectorSyncRunSummary,
    ConnectorWritebackRequest, CreateConnectorRequest, UpdateConnectorRequest,
};
use fdbase_proto::dto::devstudio::{DevStudioProbeSummary, RunDevStudioProbeRequest};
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
    CreateMcpServerRequest, InvokeMcpToolRequest, McpDiscoveredTool, McpImportAction,
    McpImportConflictStrategy, McpImportPreviewItem, McpImportPreviewRequest,
    McpImportPreviewResponse, McpImportServerEntry, McpJsonRpcError, McpJsonRpcRequest,
    McpJsonRpcResponse, McpServerSummary, McpSyncResponse, McpToolCallResponse, McpToolStats,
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
    ApplyOverlayPatchRequest, ChannelBindingId, ChannelCardId, ChannelCardStatus,
    ChannelProviderKind, ConnectorDirection, ConnectorId, ConnectorStatus, ConnectorSyncRunId,
    ConnectorSyncStatus, DevStudioProbeId, FitoutAssetKind, FitoutInstallId, FitoutInstallStatus,
    FitoutInstallSummary, FitoutManifestSpec, ImportFitoutRequest, OverlayLayerKind,
    OverlayRevisionId, OverlayRevisionSummary, OverlayUpgradeResult,
};
use fdbase_updater::{
    ApplyUpdateOutcome, BackupBlobEntry, EncryptedBackupManifest, ReleaseArtifact,
    RemoteSyncReceipt, RestoreBackupReceipt, SignedReleaseManifest, UpdatePhase,
    UpdateProgressSnapshot, UpdateStatus,
};
use utoipa::{Modify, OpenApi};

use crate::routes::chat::{
    AutoTitleRequest, ChatAttachmentInput, ChatAttachmentKindDto, ChatMessageSearchHitDto,
    CompactionRecordDto, EditMessageAndResendRequest, RegenerateMessageRequest,
    SearchMessagesResponse,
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
use crate::routes::setup::{
    BootstrapSetupTemplatesRequest, BootstrapSetupTemplatesResponse, BootstrappedPresetBot,
    DetectedLocalProviderInput, ImportLocalProvidersRequest, ImportLocalProvidersResponse,
    ImportedProviderResult, PresetBotPermissionBinding, PresetBotTemplate,
    PresetBotTriggerTemplate, SetupTemplatesResponse,
};
use crate::routes::updater::{
    ApplyUpdateRequest, ApplyUpdateResponse, VerifyManifestRequest, VerifyManifestResponse,
};

#[derive(OpenApi)]
#[openapi(components(schemas(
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
    // Connectors (core.connectors)
    ConnectorId,
    ConnectorSyncRunId,
    ConnectorStatus,
    ConnectorDirection,
    ConnectorSyncStatus,
    ConnectorSummary,
    CreateConnectorRequest,
    UpdateConnectorRequest,
    ConnectorInboundSyncRequest,
    ConnectorWritebackRequest,
    ConnectorSyncRunSummary,
    ConnectorSyncResult,
    // Channels (core.channels)
    ChannelBindingId,
    ChannelCardId,
    ChannelProviderKind,
    ChannelCardStatus,
    ChannelBindingSummary,
    CreateChannelBindingRequest,
    ChannelImCardSummary,
    SendChannelImCardRequest,
    ChannelImCardCallbackRequest,
    ChannelImCardCallbackResponse,
    ApprovalActionKind,
    InboundMessage,
    ApprovalCallbackAction,
    OutboundApprovalCard,
    InboundWebhookRequest,
    InboundWebhookResponse,
    ApprovalCallbackRequest,
    ApprovalCallbackResponse,
    DispatchApprovalNotificationRequest,
    // DevStudio (core.devstudio)
    DevStudioProbeId,
    DevStudioProbeSummary,
    RunDevStudioProbeRequest,
    // Core Bots (core.bots)
    LocalHarnessKind,
    LocalHarnessBinding,
    UpdateBotHarnessBindingRequest,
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
    PostBotThreadMessageRequest,
    PostBotThreadMessageResponse,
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
    McpToolStats,
    McpServerSummary,
    CreateMcpServerRequest,
    UpdateMcpServerRequest,
    McpSyncResponse,
    InvokeMcpToolRequest,
    McpToolCallResponse,
    McpImportConflictStrategy,
    McpImportServerEntry,
    McpImportPreviewRequest,
    McpImportAction,
    McpImportPreviewItem,
    McpImportPreviewResponse,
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
    // Chat extensions (Wave 2)
    ChatAttachmentKindDto,
    ChatAttachmentInput,
    EditMessageAndResendRequest,
    RegenerateMessageRequest,
    AutoTitleRequest,
    ChatMessageSearchHitDto,
    SearchMessagesResponse,
    CompactionRecordDto,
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
