import type { BrandConfig } from "./lib/brand";
import type {
  AdminResetPasswordRequest,
  AdminResetPasswordResponse,
  AgentProfile,
  AgentRunSummary,
  ApprovalItem,
  ApprovalStatus,
  AssetConflictItem,
  AssetStoreItem,
  AssetStoreTestResponse,
  AssetSyncRun,
  AuthMeResponse,
  AuthSessionItem,
  AuthUser,
  BacklinkItem,
  BacklinksResponse,
  BackupCreateRequest,
  BackupDryRunResult,
  BackupRecord,
  BackupVerifyResult,
  BatchCommitResponse,
  BatchOperation,
  BatchProposeResponse,
  BatchUndoResponse,
  BindGitRepositoryRequest,
  BuildL2AppRequest,
  CapabilitiesResponse,
  CatalogResponse,
  ChangePasswordRequest,
  ChangePasswordResponse,
  ChannelItem,
  ChannelTestResult,
  CommentItem,
  CompactConversationResponse,
  ComputeNodeEnrollRequest,
  ComputeNodeEnrollResponse,
  ComputeNodeItem,
  ContextPackResponse,
  ConversationImportRequest,
  ConversationImportResponse,
  ConversationMessage,
  ConversationRecord,
  CreateAgentProfileRequest,
  CreateAssetStoreRequest,
  CreateBacklinkRequest,
  CreateChannelRequest,
  CreateCommentRequest,
  CreateDevAppRequest,
  CreateERPConnectorRequest,
  CreateMCPServerRequest,
  CreateMeetingActionItemRequest,
  CreateMeetingRequest,
  CreateMeetingRuleRequest,
  CreateProjectLinkRequest,
  CreateProjectRequest,
  CreateProviderRequest,
  CreateSkillRequest,
  CreateWorkflowRequest,
  DSAREraseResponse,
  DSARExportResponse,
  DeployL3AppRequest,
  DeployLogEntry,
  DevAppItem,
  DiscoverDraftRequest,
  DiscoverModelsResult,
  EnhanceMeetingOptions,
  ImpactSummaryResponse,
  DualLedgerResponse,
  ERPConnectorItem,
  ERPQueryResponse,
  ExtensionCatalogItem,
  ExtensionsCatalogResponse,
  ExtensionSummary,
  FileContent,
  FileEntry,
  GatewayPreset,
  GitIssue,
  GitRepository,
  GitSyncRun,
  GlobalSearchHit,
  GlobalSearchResponse,
  HolidayCheckResponse,
  L2BuildResult,
  L3DeployResult,
  MCPServerItem,
  MeetingASRStatus,
  MeetingAttachment,
  MeetingItem,
  MeetingRule,
  MeetingSpeakerStat,
  ModelAlias,
  ModelProvider,
  OIDCProviderItem,
  OfflineBundleImportResult,
  PairCodeResponse,
  PasteParseResult,
  ProbeDraftRequest,
  ProbeModelResult,
  ProjectItem,
  ProjectLink,
  ProjectMember,
  ProjectMemory,
  PromoteConversationKBResponse,
  ProposeProjectMemoryRequest,
  PublishDevAppRequest,
  PushMeetingActionItemRequest,
  PushMeetingActionItemResponse,
  RenameMeetingSpeakerRequest,
  ResolvedResource,
  RetryMeetingTranscribeRequest,
  RollbackDevAppRequest,
  RoomTurnRequest,
  RoomTurnResponse,
  RuntimesResponse,
  SampleInstallResponse,
  SampleKitInfo,
  SearchHit,
  SendConversationMessageInput,
  SendConversationMessageResponse,
  SessionRecord,
  SetupBootstrapRequest,
  SetupBootstrapResponse,
  SetupStatusResponse,
  SheetPreviewResponse,
  SkillItem,
  SkillScanResponse,
  SpaceKind,
  SpaceSummary,
  SqpkgImportResponse,
  StopRoomTurnResponse,
  SyncExternalRunRequest,
  SyncExternalRunResponse,
  SystemInfo,
  SystemUpdateStatus,
  SystemUpgradeApplyRequest,
  SystemUpgradeEvent,
  SystemUpgradeJobResponse,
  SystemUpgradePlan,
  SystemUpgradeRollbackRequest,
  TableDetailResponse,
  TableField,
  TableFieldType,
  TableQueryRequest,
  TableQueryResponse,
  TableRecord,
  TableSummary,
  TaskMode,
  TranscribeMeetingAudioRequest,
  UpdateMeetingRequest,
  UpdateMeetingSegmentRequest,
  UpdateAgentProfileRequest,
  UpdateChannel,
  UpdateChannelRequest,
  UpdateConversationMemoryResponse,
  UpdateConversationRequest,
  UpdateMeRequest,
  UpdateMeResponse,
  UpdateProjectLinkRequest,
  UpdateProjectRequest,
  UpdateProviderRequest,
  UpdateSpaceRequest,
  UploadCompleteResponse,
  UploadInitRequest,
  UploadInitResponse,
  UpsertAliasRequest,
  UpsertOIDCProviderRequest,
  UpdateOrganizationRequest,
  UpdateOrganizationResponse,
  UsageSummaryResponse,
  ValidateExtensionManifestResponse,
  WorkflowItem,
  WorkflowRunItem,
  WorkflowSchedulePreviewRequest,
  WorkflowSchedulePreviewResponse,
} from "./types";
import { drainSSEBuffer, isTerminalUpgradeEvent } from "./lib/system-update.ts";

export class ApiError extends Error {
  status: number;
  code?: string;
  params?: Record<string, unknown>;
  detail?: string;

  constructor(
    status: number,
    message: string,
    detail?: string,
    code?: string,
    params?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.params = params;
    this.detail = detail;
  }
}

function extractErrorMessage(
  status: number,
  rawText: string,
): { message: string; detail?: string; code?: string; params?: Record<string, unknown> } {
  const trimmed = rawText.trim();
  if (!trimmed) return { message: `HTTP ${status}` };
  try {
    const parsed = JSON.parse(trimmed) as {
      ok?: boolean;
      code?: string;
      params?: Record<string, unknown>;
      detail?: string;
      title?: string;
      message?: string;
      error?: string;
      errors?: Array<{ message?: string; location?: string }>;
    };
    const firstErr = parsed.errors?.[0]?.message;
    const detail = parsed.detail || firstErr || parsed.message || parsed.error;
    const message = parsed.message || detail || parsed.title || `HTTP ${status}`;
    const code =
      typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : undefined;
    const params =
      parsed.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)
        ? parsed.params
        : undefined;
    return { message, detail, code, params };
  } catch {
    return { message: trimmed };
  }
}

export interface ApiRequestOptions {
  signal?: AbortSignal;
}

export function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" &&
      err instanceof DOMException &&
      err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function signalInit(options?: ApiRequestOptions): RequestInit | undefined {
  return options?.signal ? { signal: options.signal } : undefined;
}

async function requestJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const { message, detail, code, params } = extractErrorMessage(res.status, text);
    throw new ApiError(res.status, message, detail, code, params);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  if (!text.trim()) {
    return undefined as T;
  }
  return JSON.parse(text) as T;
}

function unwrapItems<T>(payload: { items?: T[] } | T[] | null | undefined): T[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.items)) return payload.items;
  return [];
}

export const api = {
  // Setup, Capabilities & Brand
  getCapabilities(options?: ApiRequestOptions): Promise<CapabilitiesResponse> {
    return requestJSON<CapabilitiesResponse>("/api/v1/capabilities", signalInit(options));
  },

  getSetupStatus(): Promise<SetupStatusResponse> {
    return requestJSON<SetupStatusResponse>("/api/v1/setup/status");
  },

  bootstrapSetup(input: SetupBootstrapRequest): Promise<SetupBootstrapResponse> {
    return requestJSON<SetupBootstrapResponse>("/api/v1/setup/bootstrap", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  getBrand(): Promise<Partial<BrandConfig> & Record<string, unknown>> {
    return requestJSON<Partial<BrandConfig> & Record<string, unknown>>("/api/v1/brand");
  },

  // Auth
  login(input: { username: string; password: string }): Promise<AuthMeResponse> {
    return requestJSON<AuthMeResponse>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  logout(): Promise<void> {
    return requestJSON<void>("/api/v1/auth/logout", {
      method: "POST",
    });
  },

  getMe(): Promise<AuthMeResponse> {
    return requestJSON<AuthMeResponse>("/api/v1/auth/me");
  },

  async updateMe(input: UpdateMeRequest): Promise<UpdateMeResponse> {
    const raw = await requestJSON<{ user?: AuthUser; org?: AuthMeResponse["org"] } & AuthUser>(
      "/api/v1/auth/me",
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    return raw.user ? { user: raw.user, org: raw.org } : { user: raw };
  },

  changePassword(input: ChangePasswordRequest): Promise<ChangePasswordResponse> {
    return requestJSON<ChangePasswordResponse>("/api/v1/auth/password", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  adminResetUserPassword(
    userId: string,
    input: AdminResetPasswordRequest = {},
  ): Promise<AdminResetPasswordResponse> {
    return requestJSON<AdminResetPasswordResponse>(
      `/api/v1/users/${encodeURIComponent(userId)}/password`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  enableUser(userId: string): Promise<{ ok?: boolean; enabled?: boolean; user?: AuthUser }> {
    return requestJSON<{ ok?: boolean; enabled?: boolean; user?: AuthUser }>(
      `/api/v1/users/${encodeURIComponent(userId)}/enable`,
      {
        method: "POST",
      },
    );
  },

  async listAuthSessions(options?: ApiRequestOptions): Promise<AuthSessionItem[]> {
    const data = await requestJSON<
      { items?: AuthSessionItem[]; sessions?: AuthSessionItem[] } | AuthSessionItem[]
    >("/api/v1/auth/sessions", signalInit(options));
    if (Array.isArray(data)) return data;
    return Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.sessions)
        ? data.sessions
        : [];
  },

  revokeSession(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/auth/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  revokeOtherSessions(): Promise<{ ok?: boolean; revoked_sessions?: number; revoked?: number }> {
    return requestJSON<{ ok?: boolean; revoked_sessions?: number; revoked?: number }>(
      "/api/v1/auth/sessions/revoke-others",
      {
        method: "POST",
      },
    );
  },

  createPairCode(): Promise<PairCodeResponse> {
    return requestJSON<PairCodeResponse>("/api/v1/auth/pair-codes", {
      method: "POST",
    });
  },

  updateOrganization(input: UpdateOrganizationRequest): Promise<UpdateOrganizationResponse> {
    return requestJSON<UpdateOrganizationResponse>("/api/v1/auth/organization", {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },

  // System & Spaces
  getSystemInfo(options?: ApiRequestOptions): Promise<SystemInfo> {
    return requestJSON<SystemInfo>("/api/v1/system/info", signalInit(options));
  },

  listSpaces(options?: ApiRequestOptions): Promise<{ items: SpaceSummary[] }> {
    return requestJSON<{ items: SpaceSummary[] }>("/api/v1/spaces", signalInit(options));
  },

  createSpace(input: {
    slug: string;
    name: string;
    kind: SpaceKind;
    description: string;
    model_policy?: "any" | "local_only" | string;
  }): Promise<SpaceSummary> {
    return requestJSON<SpaceSummary>("/api/v1/spaces", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  getSpace(slug: string, options?: ApiRequestOptions): Promise<SpaceSummary> {
    return requestJSON<SpaceSummary>(
      `/api/v1/spaces/${encodeURIComponent(slug)}`,
      signalInit(options),
    );
  },

  updateSpace(slug: string, patch: UpdateSpaceRequest): Promise<SpaceSummary> {
    return requestJSON<SpaceSummary>(`/api/v1/spaces/${encodeURIComponent(slug)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  deleteSpace(slug: string): Promise<void> {
    return requestJSON<void>(`/api/v1/spaces/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
  },

  deleteSpaceGrant(
    slug: string,
    subjectId: string,
    subjectType: "user" | "department" | "org" = "user",
  ): Promise<void> {
    const qs = new URLSearchParams({
      subject_type: subjectType,
      subject_id: subjectId,
    });
    return requestJSON<void>(`/api/v1/spaces/${encodeURIComponent(slug)}/grants?${qs.toString()}`, {
      method: "DELETE",
    });
  },

  listSpaceFiles(
    slug: string,
    path = "",
    options?: ApiRequestOptions,
  ): Promise<{ space: string; path: string; items: FileEntry[] }> {
    const q = path ? `?path=${encodeURIComponent(path)}` : "";
    return requestJSON<{ space: string; path: string; items: FileEntry[] }>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/files${q}`,
      signalInit(options),
    );
  },

  createFolder(slug: string, path: string): Promise<{ path: string }> {
    return requestJSON<{ path: string }>(`/api/v1/spaces/${encodeURIComponent(slug)}/folders`, {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  },

  readFile(slug: string, path: string, options?: ApiRequestOptions): Promise<FileContent> {
    return requestJSON<FileContent>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(path)}`,
      signalInit(options),
    );
  },

  writeFile(slug: string, path: string, content: string): Promise<FileEntry> {
    return requestJSON<FileEntry>(`/api/v1/spaces/${encodeURIComponent(slug)}/file`, {
      method: "PUT",
      body: JSON.stringify({ path, content }),
    });
  },

  deleteEntry(slug: string, path: string): Promise<{ deleted: string }> {
    return requestJSON<{ deleted: string }>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    );
  },

  // Model Gateway
  async listGatewayPresets(): Promise<GatewayPreset[]> {
    const data = await requestJSON<{ items?: GatewayPreset[] } | GatewayPreset[]>(
      "/api/v1/gateway/presets",
    );
    return unwrapItems(data);
  },

  async searchGatewayCatalog(params?: {
    q?: string;
    region?: string;
    protocol?: string;
    limit?: number;
  }): Promise<CatalogResponse> {
    const qs = new URLSearchParams();
    if (params?.q?.trim()) qs.set("q", params.q.trim());
    if (params?.region?.trim()) qs.set("region", params.region.trim());
    if (params?.protocol?.trim()) qs.set("protocol", params.protocol.trim());
    if (params?.limit && params.limit > 0) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<Partial<CatalogResponse> | null>(
      `/api/v1/gateway/catalog${suffix}`,
    );
    const items = Array.isArray(data?.items) ? data.items : [];
    return {
      items,
      total: typeof data?.total === "number" ? data.total : items.length,
      curated_count:
        typeof data?.curated_count === "number"
          ? data.curated_count
          : items.filter((item) => item.tier === "curated").length,
    };
  },

  parseGatewayPaste(raw: string): Promise<PasteParseResult> {
    return requestJSON<PasteParseResult>("/api/v1/gateway/providers/parse-paste", {
      method: "POST",
      body: JSON.stringify({ raw }),
    });
  },

  probeGatewayDraft(input: ProbeDraftRequest): Promise<ProbeModelResult> {
    return requestJSON<ProbeModelResult>("/api/v1/gateway/providers/probe", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  probeGatewayProvider(id: string, model?: string): Promise<ProbeModelResult> {
    return requestJSON<ProbeModelResult>(
      `/api/v1/gateway/providers/${encodeURIComponent(id)}/probe`,
      {
        method: "POST",
        body: JSON.stringify(model?.trim() ? { model: model.trim() } : {}),
      },
    );
  },

  async discoverGatewayDraft(input: DiscoverDraftRequest): Promise<DiscoverModelsResult> {
    const data = await requestJSON<DiscoverModelsResult>("/api/v1/gateway/providers/discover", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return {
      ...data,
      models: Array.isArray(data?.models) ? data.models : [],
    };
  },

  async discoverGatewayProvider(
    id: string,
    opts?: { persist?: boolean },
  ): Promise<DiscoverModelsResult> {
    const suffix = opts?.persist === false ? "?persist=0" : "";
    const data = await requestJSON<DiscoverModelsResult>(
      `/api/v1/gateway/providers/${encodeURIComponent(id)}/discover${suffix}`,
      {
        method: "POST",
      },
    );
    return {
      ...data,
      models: Array.isArray(data?.models) ? data.models : [],
    };
  },

  async listGatewayProviders(options?: ApiRequestOptions): Promise<ModelProvider[]> {
    const data = await requestJSON<{ items?: ModelProvider[] } | ModelProvider[]>(
      "/api/v1/gateway/providers",
      signalInit(options),
    );
    return unwrapItems(data);
  },

  createGatewayProvider(input: CreateProviderRequest): Promise<ModelProvider> {
    return requestJSON<ModelProvider>("/api/v1/gateway/providers", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  updateGatewayProvider(id: string, input: UpdateProviderRequest): Promise<ModelProvider> {
    return requestJSON<ModelProvider>(`/api/v1/gateway/providers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },

  deleteGatewayProvider(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/gateway/providers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async listGatewayAliases(options?: ApiRequestOptions): Promise<ModelAlias[]> {
    const data = await requestJSON<{ items?: ModelAlias[] } | ModelAlias[]>(
      "/api/v1/gateway/aliases",
      signalInit(options),
    );
    return unwrapItems(data);
  },

  upsertGatewayAlias(input: UpsertAliasRequest): Promise<ModelAlias> {
    return requestJSON<ModelAlias>("/api/v1/gateway/aliases", {
      method: "PUT",
      body: JSON.stringify(input),
    });
  },

  deleteGatewayAlias(alias: string): Promise<{ deleted: string }> {
    return requestJSON<{ deleted: string }>(
      `/api/v1/gateway/aliases/${encodeURIComponent(alias)}`,
      {
        method: "DELETE",
      },
    );
  },

  getGatewayUsageSummary(days = 30, options?: ApiRequestOptions): Promise<UsageSummaryResponse> {
    return requestJSON<UsageSummaryResponse>(
      `/api/v1/gateway/usage/summary?days=${encodeURIComponent(String(days))}`,
      signalInit(options),
    );
  },

  // Intelligence Fabric (Runtimes & Compute Node Enrollment)
  async listRuntimes(params?: {
    spaceId?: string;
    spaceSlug?: string;
    signal?: AbortSignal;
  }): Promise<RuntimesResponse> {
    const qs = new URLSearchParams();
    if (params?.spaceId?.trim()) qs.set("space_id", params.spaceId.trim());
    if (params?.spaceSlug?.trim()) qs.set("space_slug", params.spaceSlug.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<Partial<RuntimesResponse> | null>(
      `/api/v1/runtimes${suffix}`,
      params?.signal ? { signal: params.signal } : undefined,
    );
    return {
      space_id: data?.space_id,
      model_policy: data?.model_policy || "any",
      items: Array.isArray(data?.items) ? data.items : [],
      local_models: Array.isArray(data?.local_models) ? data.local_models : [],
    };
  },

  enrollComputeNode(input: ComputeNodeEnrollRequest): Promise<ComputeNodeEnrollResponse> {
    return requestJSON<ComputeNodeEnrollResponse>("/api/v1/compute-nodes/enroll", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  // Unified Conversations (M2.3 primary)
  async listConversations(params?: {
    spaceId?: string;
    spaceSlug?: string;
    projectId?: string;
    signal?: AbortSignal;
  }): Promise<ConversationRecord[]> {
    const qs = new URLSearchParams();
    if (params?.spaceId) qs.set("space_id", params.spaceId);
    if (params?.spaceSlug) qs.set("space_slug", params.spaceSlug);
    if (params?.projectId) qs.set("project_id", params.projectId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: ConversationRecord[] } | ConversationRecord[]>(
      `/api/v1/conversations${suffix}`,
      params?.signal ? { signal: params.signal } : undefined,
    );
    return unwrapItems(data);
  },

  createConversation(input: {
    space_id?: string;
    space_slug?: string;
    project_id?: string;
    title?: string;
    mode?: string;
    kind?: string;
  }): Promise<ConversationRecord> {
    return requestJSON<ConversationRecord>("/api/v1/conversations", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  getConversation(id: string, options?: ApiRequestOptions): Promise<ConversationRecord> {
    return requestJSON<ConversationRecord>(
      `/api/v1/conversations/${encodeURIComponent(id)}`,
      signalInit(options),
    );
  },

  async listConversationMessages(
    id: string,
    afterSeq = 0,
    options?: ApiRequestOptions,
  ): Promise<ConversationMessage[]> {
    const q = afterSeq > 0 ? `?after_seq=${encodeURIComponent(String(afterSeq))}` : "";
    const data = await requestJSON<{ items?: ConversationMessage[] } | ConversationMessage[]>(
      `/api/v1/conversations/${encodeURIComponent(id)}/messages${q}`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  sendConversationMessage(
    id: string,
    input: SendConversationMessageInput,
  ): Promise<SendConversationMessageResponse> {
    const modelAlias = input.model_alias?.trim();
    const engine = input.engine?.trim();
    const agentProfileId = input.agent_profile_id?.trim();
    const approvalMode = input.approval_mode?.trim();
    const reasoningEffort = input.reasoning_effort?.trim();
    const executionLocality = input.execution_locality?.trim();
    const billingMode = input.billing_mode?.trim();
    const workDir = input.work_dir?.trim();
    const computeNodeSlug = input.compute_node_slug?.trim();
    return requestJSON<SendConversationMessageResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          content: input.content,
          message: input.content,
          ...(input.mode ? { mode: input.mode } : {}),
          ...(modelAlias ? { model_alias: modelAlias } : {}),
          ...(engine ? { engine } : {}),
          ...(agentProfileId ? { agent_profile_id: agentProfileId } : {}),
          ...(approvalMode ? { approval_mode: approvalMode } : {}),
          ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          ...(input.streaming_behavior ? { streaming_behavior: input.streaming_behavior } : {}),
          ...(executionLocality ? { execution_locality: executionLocality } : {}),
          ...(billingMode ? { billing_mode: billingMode } : {}),
          ...(workDir ? { work_dir: workDir } : {}),
          ...(computeNodeSlug ? { compute_node_slug: computeNodeSlug } : {}),
        }),
      },
    );
  },

  async listConversationRuns(id: string, options?: ApiRequestOptions): Promise<AgentRunSummary[]> {
    const data = await requestJSON<{ items?: AgentRunSummary[] } | AgentRunSummary[]>(
      `/api/v1/conversations/${encodeURIComponent(id)}/runs`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  syncExternalRun(
    conversationId: string,
    runId: string,
    payload: SyncExternalRunRequest,
  ): Promise<SyncExternalRunResponse> {
    return requestJSON<SyncExternalRunResponse>(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/runs/${encodeURIComponent(runId)}/sync`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  },

  abortConversation(id: string): Promise<{ aborted?: boolean }> {
    return requestJSON<{ aborted?: boolean }>(
      `/api/v1/conversations/${encodeURIComponent(id)}/abort`,
      { method: "POST" },
    );
  },

  updateConversation(id: string, patch: UpdateConversationRequest): Promise<ConversationRecord> {
    return requestJSON<ConversationRecord>(`/api/v1/conversations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  renameConversation(id: string, title: string): Promise<ConversationRecord> {
    return requestJSON<ConversationRecord>(`/api/v1/conversations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    });
  },

  compactConversation(id: string): Promise<CompactConversationResponse> {
    return requestJSON<CompactConversationResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/compact`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },

  updateConversationMemory(
    id: string,
    memoryMd: string,
  ): Promise<UpdateConversationMemoryResponse> {
    return requestJSON<UpdateConversationMemoryResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/memory`,
      {
        method: "PATCH",
        body: JSON.stringify({ memory_md: memoryMd }),
      },
    );
  },

  deleteConversation(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/conversations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  promoteConversationToKB(
    id: string,
    input: { seq?: number; seqs?: number[] } = {},
  ): Promise<PromoteConversationKBResponse> {
    return requestJSON<PromoteConversationKBResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/promote-kb`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  stopRoomTurn(id: string): Promise<StopRoomTurnResponse> {
    return requestJSON<StopRoomTurnResponse>(
      `/api/v1/conversations/${encodeURIComponent(id)}/room-stop`,
      {
        method: "POST",
      },
    );
  },

  updateAgentProfile(id: string, input: UpdateAgentProfileRequest): Promise<AgentProfile> {
    return requestJSON<AgentProfile>(`/api/v1/agent-profiles/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },

  deleteAgentProfile(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/agent-profiles/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  // Universal OS Federated Search & fdb:// Resource Resolver
  async globalSearch(
    query: string,
    opts?: { types?: string[]; limit?: number; signal?: AbortSignal },
  ): Promise<GlobalSearchResponse> {
    const qs = new URLSearchParams();
    qs.set("q", query);
    if (opts?.types && opts.types.length > 0) qs.set("types", opts.types.join(","));
    if (typeof opts?.limit === "number" && opts.limit > 0) qs.set("limit", String(opts.limit));

    type RawHit = Partial<GlobalSearchHit> & {
      source_uri?: string;
      source_kind?: string;
      kind?: string;
      name?: string;
      content?: string;
      rel_path?: string;
    };
    type RawGroup = { type?: string; kind?: string; items?: RawHit[] };
    const raw = await requestJSON<
      | {
          query?: string;
          items?: RawHit[];
          results?: RawHit[];
          groups?: RawGroup[] | Record<string, RawHit[]>;
          total?: number;
        }
      | RawHit[]
    >(`/api/v1/search?${qs.toString()}`, opts?.signal ? { signal: opts.signal } : undefined);

    const normalizeHit = (item: RawHit, fallbackType = "file"): GlobalSearchHit => ({
      id: item.id,
      type: item.type || item.kind || item.source_kind || fallbackType,
      title: item.title || item.name || item.rel_path || item.uri || item.source_uri || "",
      snippet: item.snippet ?? item.content,
      uri: item.uri || item.source_uri || "",
      space_slug: item.space_slug,
      space_name: item.space_name,
      score: item.score,
      updated_at: item.updated_at,
    });

    if (Array.isArray(raw)) {
      const items = raw.map((h) => normalizeHit(h)).filter((h) => Boolean(h.uri || h.title));
      return { query, items, total: items.length };
    }

    const collected: GlobalSearchHit[] = [];
    if (Array.isArray(raw?.items)) {
      for (const h of raw.items) collected.push(normalizeHit(h));
    } else if (Array.isArray(raw?.results)) {
      for (const h of raw.results) collected.push(normalizeHit(h));
    } else if (Array.isArray(raw?.groups)) {
      for (const g of raw.groups) {
        const gType = g.type || g.kind || "file";
        for (const h of g.items ?? []) collected.push(normalizeHit(h, gType));
      }
    } else if (raw?.groups && typeof raw.groups === "object") {
      for (const [gType, arr] of Object.entries(raw.groups)) {
        if (!Array.isArray(arr)) continue;
        for (const h of arr) collected.push(normalizeHit(h, gType));
      }
    }

    const items = collected.filter((h) => Boolean(h.uri || h.title));
    return {
      query: raw?.query ?? query,
      items,
      total: typeof raw?.total === "number" ? raw.total : items.length,
    };
  },

  resolveResourceUri(uri: string, options?: ApiRequestOptions): Promise<ResolvedResource> {
    const qs = new URLSearchParams({ uri });
    return requestJSON<ResolvedResource>(
      `/api/v1/resources/resolve?${qs.toString()}`,
      signalInit(options),
    );
  },

  // Legacy prototype sessions (graceful fallback when conversations route is absent)
  listSessions(spaceSlug = "", options?: ApiRequestOptions): Promise<{ items: SessionRecord[] }> {
    const q = spaceSlug ? `?space_slug=${encodeURIComponent(spaceSlug)}` : "";
    return requestJSON<{ items: SessionRecord[] }>(`/api/v1/sessions${q}`, signalInit(options));
  },

  createSession(input: {
    space_slug: string;
    title?: string;
    mode: TaskMode;
    model_pattern?: string;
  }): Promise<SessionRecord> {
    return requestJSON<SessionRecord>("/api/v1/sessions", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  getSession(id: string): Promise<SessionRecord> {
    return requestJSON<SessionRecord>(`/api/v1/sessions/${encodeURIComponent(id)}`);
  },

  sendMessage(
    id: string,
    message: string,
    streamingBehavior?: "steer" | "followUp",
  ): Promise<SessionRecord> {
    return requestJSON<SessionRecord>(`/api/v1/sessions/${encodeURIComponent(id)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message,
        ...(streamingBehavior ? { streaming_behavior: streamingBehavior } : {}),
      }),
    });
  },

  abortSession(id: string): Promise<{ aborted: boolean }> {
    return requestJSON<{ aborted: boolean }>(`/api/v1/sessions/${encodeURIComponent(id)}/abort`, {
      method: "POST",
    });
  },

  // --- M3: Space VFS Chunked Uploads, Download, Sheet Preview & KB Search ---

  initUpload(slug: string, input: UploadInitRequest): Promise<UploadInitResponse> {
    return requestJSON<UploadInitResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/uploads/init`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  async uploadPart(slug: string, uploadId: string, partNumber: number, chunk: Blob): Promise<void> {
    const res = await fetch(
      `/api/v1/spaces/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(uploadId)}/parts/${encodeURIComponent(String(partNumber))}`,
      {
        method: "PUT",
        credentials: "include",
        headers: {
          "Content-Type": "application/octet-stream",
        },
        body: chunk,
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
  },

  completeUpload(slug: string, uploadId: string): Promise<UploadCompleteResponse> {
    return requestJSON<UploadCompleteResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(uploadId)}/complete`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },

  getDownloadUrl(slug: string, path: string): string {
    return `/api/v1/spaces/${encodeURIComponent(slug)}/download?path=${encodeURIComponent(path)}`;
  },

  async previewSheet(
    slug: string,
    path: string,
    params?: { sheet?: string; offset?: number; limit?: number; signal?: AbortSignal },
  ): Promise<SheetPreviewResponse> {
    const qs = new URLSearchParams({ path });
    if (params?.sheet) qs.set("sheet", params.sheet);
    qs.set("offset", String(params?.offset ?? 0));
    qs.set("limit", String(params?.limit ?? 50));
    const data = await requestJSON<SheetPreviewResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/preview/sheet?${qs.toString()}`,
      params?.signal ? { signal: params.signal } : undefined,
    );
    return {
      sheets: data.sheets ?? [],
      active_sheet: data.active_sheet ?? "",
      headers: data.headers ?? [],
      rows: data.rows ?? [],
      total_rows: data.total_rows ?? 0,
      offset: data.offset,
      limit: data.limit,
    };
  },

  async searchSpaceKB(
    slug: string,
    query: string,
    topK = 8,
    options?: ApiRequestOptions,
  ): Promise<SearchHit[]> {
    const data = await requestJSON<{ items?: SearchHit[] } | SearchHit[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/search`,
      {
        method: "POST",
        body: JSON.stringify({ query, top_k: topK }),
        ...signalInit(options),
      },
    );
    return unwrapItems(data);
  },

  // --- M3: Multi-Dimensional Tables (Base) ---

  async listTables(slug: string, options?: ApiRequestOptions): Promise<TableSummary[]> {
    const data = await requestJSON<{ items?: TableSummary[] } | TableSummary[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/tables`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async createTable(
    slug: string,
    input: { slug: string; name: string; description?: string },
  ): Promise<TableSummary> {
    const data = await requestJSON<{ table?: TableSummary } & Partial<TableSummary>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/tables`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.table ?? data) as TableSummary;
  },

  async getTable(tableId: string, options?: ApiRequestOptions): Promise<TableDetailResponse> {
    const data = await requestJSON<TableDetailResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}`,
      signalInit(options),
    );
    return {
      table: data.table,
      fields: data.fields ?? [],
      views: data.views ?? [],
    };
  },

  async createTableField(
    tableId: string,
    input: {
      field_key: string;
      name: string;
      type: TableFieldType;
      options?: Record<string, unknown>;
      sensitive?: boolean;
    },
  ): Promise<TableField> {
    const data = await requestJSON<{ field?: TableField } & Partial<TableField>>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.field ?? data) as TableField;
  },

  deleteTableField(tableId: string, fieldId: string): Promise<void> {
    return requestJSON<void>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
      { method: "DELETE" },
    );
  },

  async queryTableRecords(
    tableId: string,
    input: TableQueryRequest = {},
    options?: ApiRequestOptions,
  ): Promise<TableQueryResponse> {
    const data = await requestJSON<TableQueryResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/query`,
      {
        method: "POST",
        body: JSON.stringify({
          limit: input.limit ?? 100,
          offset: input.offset ?? 0,
          ...(input.filter ? { filter: input.filter } : {}),
          ...(input.sort && input.sort.length > 0 ? { sort: input.sort } : {}),
        }),
        ...signalInit(options),
      },
    );
    return {
      items: data.items ?? [],
      total: data.total ?? data.items?.length ?? 0,
      fields: data.fields,
    };
  },

  async createTableRecord(
    tableId: string,
    dataPayload: Record<string, unknown>,
  ): Promise<TableRecord> {
    const data = await requestJSON<{ record?: TableRecord } & Partial<TableRecord>>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records`,
      {
        method: "POST",
        body: JSON.stringify({ data: dataPayload }),
      },
    );
    return (data.record ?? data) as TableRecord;
  },

  async updateTableRecord(
    tableId: string,
    recordId: string,
    dataPayload: Record<string, unknown>,
    expectedVersion?: number,
  ): Promise<TableRecord> {
    const data = await requestJSON<{ record?: TableRecord } & Partial<TableRecord>>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          data: dataPayload,
          ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
        }),
      },
    );
    return (data.record ?? data) as TableRecord;
  },

  proposeTableBatch(
    tableId: string,
    input: { operations: BatchOperation[]; summary?: string },
  ): Promise<BatchProposeResponse> {
    return requestJSON<BatchProposeResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/batches/propose`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  commitTableBatch(
    tableId: string,
    input: { batch_id: string; operations?: BatchOperation[]; summary?: string },
  ): Promise<BatchCommitResponse> {
    return requestJSON<BatchCommitResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/batches/commit`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  undoTableBatch(tableId: string, batchId: string): Promise<BatchUndoResponse> {
    return requestJSON<BatchUndoResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/batches/${encodeURIComponent(batchId)}/undo`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },

  getTableExportUrl(tableId: string): string {
    return `/api/v1/tables/${encodeURIComponent(tableId)}/export.xlsx`;
  },

  // --- M3: HITL Approvals & Impact Metrics ---

  async listApprovals(params?: {
    status?: ApprovalStatus | "";
    spaceSlug?: string;
    signal?: AbortSignal;
  }): Promise<ApprovalItem[]> {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.spaceSlug) qs.set("space_slug", params.spaceSlug);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: ApprovalItem[] } | ApprovalItem[]>(
      `/api/v1/approvals${suffix}`,
      params?.signal ? { signal: params.signal } : undefined,
    );
    return unwrapItems(data);
  },

  async decideApproval(
    id: string,
    input: { decision: "approved" | "rejected"; note?: string },
  ): Promise<ApprovalItem> {
    const data = await requestJSON<{ approval?: ApprovalItem } & Partial<ApprovalItem>>(
      `/api/v1/approvals/${encodeURIComponent(id)}/decide`,
      {
        method: "POST",
        body: JSON.stringify({
          decision: input.decision,
          note: input.note ?? "",
        }),
      },
    );
    return (data.approval ?? data) as ApprovalItem;
  },

  async getImpactSummary(days = 7, options?: ApiRequestOptions): Promise<ImpactSummaryResponse> {
    const raw = await requestJSON<
      Partial<ImpactSummaryResponse> & {
        documents_processed?: number;
        risks_blocked?: number;
        approvals_approved?: number;
        approvals_rejected?: number;
        pending_approvals?: number;
      }
    >(`/api/v1/audit/impact-summary?days=${encodeURIComponent(String(days))}`, signalInit(options));
    const decidedFallback = (raw.approvals_approved ?? 0) + (raw.approvals_rejected ?? 0);
    return {
      docs_processed: raw.docs_processed ?? raw.documents_processed ?? 0,
      exceptions_blocked: raw.exceptions_blocked ?? raw.risks_blocked ?? 0,
      approvals_decided: raw.approvals_decided ?? decidedFallback,
      pending_approvals: raw.pending_approvals ?? 0,
      estimated_hours_saved: raw.estimated_hours_saved ?? 0,
      days: raw.days ?? days,
    };
  },

  // --- M3: Sample Kits ---

  async listSamples(): Promise<SampleKitInfo[]> {
    const data = await requestJSON<{ items?: SampleKitInfo[] } | SampleKitInfo[]>(
      "/api/v1/samples",
    );
    return unwrapItems(data);
  },

  installSampleKit(slug: string, kit: string): Promise<SampleInstallResponse> {
    return requestJSON<SampleInstallResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/samples/${encodeURIComponent(kit)}/install`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },

  // --- M4: Boss Dual Ledger, Ops Support Bundle & GDPR DSAR ---

  async getDualLedger(days = 7, options?: ApiRequestOptions): Promise<DualLedgerResponse> {
    const raw = await requestJSON<Partial<DualLedgerResponse>>(
      `/api/v1/dashboard/dual-ledger?days=${encodeURIComponent(String(days))}`,
      signalInit(options),
    );
    return {
      base_currency: raw.base_currency || "USD",
      days: raw.days ?? days,
      cost_ledger: {
        total_cost_cents: raw.cost_ledger?.total_cost_cents ?? 0,
        total_tokens: raw.cost_ledger?.total_tokens ?? 0,
        cache_saved_cents: raw.cost_ledger?.cache_saved_cents ?? 0,
        local_ratio: raw.cost_ledger?.local_ratio ?? 0,
        by_space: raw.cost_ledger?.by_space ?? [],
        by_model: raw.cost_ledger?.by_model ?? [],
        security_events: raw.cost_ledger?.security_events ?? 0,
      },
      impact_ledger: {
        documents_processed: raw.impact_ledger?.documents_processed ?? 0,
        risks_blocked: raw.impact_ledger?.risks_blocked ?? 0,
        approvals_decided: raw.impact_ledger?.approvals_decided ?? 0,
        pending_approvals: raw.impact_ledger?.pending_approvals ?? 0,
        estimated_hours_saved: raw.impact_ledger?.estimated_hours_saved ?? 0,
      },
    };
  },

  async downloadSupportBundle(): Promise<{ blob: Blob; filename: string }> {
    const res = await fetch("/api/v1/ops/support-bundle", {
      method: "GET",
      credentials: "include",
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
    const disposition = res.headers.get("Content-Disposition") ?? "";
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = match?.[1] || `fdbase-support-bundle-${stamp}.zip`;
    const blob = await res.blob();
    return { blob, filename };
  },

  exportGdprDsar(userId: string): Promise<DSARExportResponse> {
    return requestJSON<DSARExportResponse>("/api/v1/gdpr/dsar/export", {
      method: "POST",
      body: JSON.stringify({ user_id: userId }),
    });
  },

  eraseGdprDsar(userId: string): Promise<DSAREraseResponse> {
    return requestJSON<DSAREraseResponse>("/api/v1/gdpr/dsar/erase", {
      method: "POST",
      body: JSON.stringify({ user_id: userId }),
    });
  },

  // --- M4: Automations (Workflows) & Multi-Country Holidays ---

  async listWorkflows(slug: string, options?: ApiRequestOptions): Promise<WorkflowItem[]> {
    const data = await requestJSON<{ items?: WorkflowItem[] } | WorkflowItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/workflows`,
      signalInit(options),
    );
    return unwrapItems(data).map((wf) => ({
      ...wf,
      steps: wf.steps ?? [],
      run_as_service_principal: wf.run_as_service_principal ?? true,
    }));
  },

  async createWorkflow(slug: string, input: CreateWorkflowRequest): Promise<WorkflowItem> {
    const data = await requestJSON<{ workflow?: WorkflowItem } & Partial<WorkflowItem>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/workflows`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const wf = (data.workflow ?? data) as WorkflowItem;
    return {
      ...wf,
      steps: wf.steps ?? [],
      run_as_service_principal: wf.run_as_service_principal ?? true,
    };
  },

  async toggleWorkflow(id: string, enabled: boolean): Promise<WorkflowItem> {
    const data = await requestJSON<{ workflow?: WorkflowItem } & Partial<WorkflowItem>>(
      `/api/v1/workflows/${encodeURIComponent(id)}/toggle`,
      {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      },
    );
    return (data.workflow ?? data) as WorkflowItem;
  },

  async triggerWorkflow(
    id: string,
    triggerEvent: Record<string, unknown> = { source: "manual" },
  ): Promise<WorkflowRunItem> {
    const data = await requestJSON<{ run?: WorkflowRunItem } & Partial<WorkflowRunItem>>(
      `/api/v1/workflows/${encodeURIComponent(id)}/trigger`,
      {
        method: "POST",
        body: JSON.stringify({ trigger_event: triggerEvent }),
      },
    );
    return (data.run ?? data) as WorkflowRunItem;
  },

  async listWorkflowRuns(id: string, options?: ApiRequestOptions): Promise<WorkflowRunItem[]> {
    const data = await requestJSON<{ items?: WorkflowRunItem[] } | WorkflowRunItem[]>(
      `/api/v1/workflows/${encodeURIComponent(id)}/runs`,
      signalInit(options),
    );
    return unwrapItems(data).map((run) => ({
      ...run,
      nodes: run.nodes ?? [],
    }));
  },

  checkHoliday(country: string, date: string): Promise<HolidayCheckResponse> {
    const qs = new URLSearchParams({ country, date });
    return requestJSON<HolidayCheckResponse>(`/api/v1/holidays/check?${qs.toString()}`);
  },

  previewWorkflowSchedule(
    input: WorkflowSchedulePreviewRequest,
  ): Promise<WorkflowSchedulePreviewResponse> {
    return requestJSON<WorkflowSchedulePreviewResponse>("/api/v1/workflows/schedule/preview", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  // --- M4: Messaging Channels (3 Built-in + Plugin Protocol v1.0) ---

  async listChannels(): Promise<ChannelItem[]> {
    const data = await requestJSON<{ items?: ChannelItem[] } | ChannelItem[]>("/api/v1/channels");
    return unwrapItems(data);
  },

  async createChannel(input: CreateChannelRequest): Promise<ChannelItem> {
    const data = await requestJSON<{ channel?: ChannelItem } & Partial<ChannelItem>>(
      "/api/v1/channels",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.channel ?? data) as ChannelItem;
  },

  async updateChannel(id: string, input: UpdateChannelRequest): Promise<ChannelItem> {
    const data = await requestJSON<{ channel?: ChannelItem } & Partial<ChannelItem>>(
      `/api/v1/channels/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    return (data.channel ?? data) as ChannelItem;
  },

  testChannel(id: string): Promise<ChannelTestResult> {
    return requestJSON<ChannelTestResult>(`/api/v1/channels/${encodeURIComponent(id)}/test`, {
      method: "POST",
    });
  },

  deleteChannel(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/channels/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  // --- M5: Projects & Context Pack IR (mod-projects) ---

  async listProjects(
    slug: string,
    options?: ApiRequestOptions & {
      status?: string;
      visibility?: string;
      q?: string;
    },
  ): Promise<ProjectItem[]> {
    const qs = new URLSearchParams();
    if (options?.status?.trim()) qs.set("status", options.status.trim());
    if (options?.visibility?.trim()) qs.set("visibility", options.visibility.trim());
    if (options?.q?.trim()) qs.set("q", options.q.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: ProjectItem[] } | ProjectItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/projects${suffix}`,
      signalInit(options),
    );
    return unwrapItems(data).map((p) => ({
      ...p,
      brief_md: p.brief_md ?? "",
      visibility: p.visibility || "space",
      status: p.status || "active",
      memory_version: p.memory_version ?? 0,
    }));
  },

  async createProject(slug: string, input: CreateProjectRequest): Promise<ProjectItem> {
    const data = await requestJSON<{ project?: ProjectItem } & Partial<ProjectItem>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/projects`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const p = (data.project ?? data) as ProjectItem;
    return {
      ...p,
      brief_md: p.brief_md ?? "",
      visibility: p.visibility || "space",
      status: p.status || "active",
      memory_version: p.memory_version ?? 0,
    };
  },

  async getProject(id: string, options?: ApiRequestOptions): Promise<ProjectItem> {
    const data = await requestJSON<{ project?: ProjectItem } & Partial<ProjectItem>>(
      `/api/v1/projects/${encodeURIComponent(id)}`,
      signalInit(options),
    );
    const p = (data.project ?? data) as ProjectItem;
    return {
      ...p,
      brief_md: p.brief_md ?? "",
      visibility: p.visibility || "space",
      status: p.status || "active",
      memory_version: p.memory_version ?? 0,
    };
  },

  async updateProject(id: string, input: UpdateProjectRequest): Promise<ProjectItem> {
    const data = await requestJSON<{ project?: ProjectItem } & Partial<ProjectItem>>(
      `/api/v1/projects/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    const p = (data.project ?? data) as ProjectItem;
    return {
      ...p,
      brief_md: p.brief_md ?? "",
      visibility: p.visibility || "space",
      status: p.status || "active",
      memory_version: p.memory_version ?? 0,
    };
  },

  deleteProject(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/projects/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async listProjectMembers(
    projectId: string,
    options?: ApiRequestOptions,
  ): Promise<ProjectMember[]> {
    const data = await requestJSON<{ items?: ProjectMember[] } | ProjectMember[]>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  upsertProjectMember(
    projectId: string,
    input: { user_id: string; role: "owner" | "editor" | "viewer" | string },
  ): Promise<ProjectMember> {
    return requestJSON<ProjectMember>(`/api/v1/projects/${encodeURIComponent(projectId)}/members`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  removeProjectMember(projectId: string, userId: string): Promise<void> {
    return requestJSON<void>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    );
  },

  async listProjectLinks(projectId: string, options?: ApiRequestOptions): Promise<ProjectLink[]> {
    const data = await requestJSON<{ items?: ProjectLink[] } | ProjectLink[]>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/links`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async addProjectLink(projectId: string, input: CreateProjectLinkRequest): Promise<ProjectLink> {
    const data = await requestJSON<{ link?: ProjectLink } & Partial<ProjectLink>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/links`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.link ?? data) as ProjectLink;
  },

  async updateProjectLink(
    projectId: string,
    linkId: string,
    patch: UpdateProjectLinkRequest,
  ): Promise<ProjectLink> {
    const data = await requestJSON<{ link?: ProjectLink } & Partial<ProjectLink>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/links/${encodeURIComponent(linkId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
    return (data.link ?? data) as ProjectLink;
  },

  deleteProjectLink(projectId: string, linkId: string): Promise<void> {
    return requestJSON<void>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/links/${encodeURIComponent(linkId)}`,
      { method: "DELETE" },
    );
  },

  async packProjectContext(
    projectId: string,
    input: { query: string; budget_tokens?: number; l1_invariants?: string[] },
  ): Promise<ContextPackResponse> {
    const data = await requestJSON<Partial<ContextPackResponse>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/context/pack`,
      {
        method: "POST",
        body: JSON.stringify({
          query: input.query,
          budget_tokens: input.budget_tokens ?? 32000,
          ...(input.l1_invariants ? { l1_invariants: input.l1_invariants } : {}),
        }),
      },
    );
    return {
      manifest: {
        project_id: data.manifest?.project_id ?? projectId,
        space_id: data.manifest?.space_id,
        space_slug: data.manifest?.space_slug,
        memory_version: data.manifest?.memory_version ?? 0,
        query_hash: data.manifest?.query_hash ?? "",
        pack_hash: data.manifest?.pack_hash ?? "",
        budget_tokens: data.manifest?.budget_tokens ?? input.budget_tokens ?? 32000,
        used_tokens: data.manifest?.used_tokens ?? 0,
        l1_tokens: data.manifest?.l1_tokens ?? 0,
        source_revisions: data.manifest?.source_revisions ?? {},
        generated_at: data.manifest?.generated_at,
      },
      l1_invariants: data.l1_invariants ?? [],
      total_tokens: data.total_tokens ?? data.manifest?.used_tokens ?? 0,
      sections: (data.sections ?? []).map((s) => ({
        ...s,
        name: s.name || s.key || "",
        used_tokens: s.used_tokens ?? s.tokens ?? 0,
        budget_tokens: s.budget_tokens ?? s.allocated_tokens ?? 0,
        items: s.items ?? [],
      })),
    };
  },

  async listProjectMemories(
    projectId: string,
    options?: ApiRequestOptions & {
      status?: string;
      kind?: string;
      staleOnly?: boolean;
      q?: string;
    },
  ): Promise<ProjectMemory[]> {
    const qs = new URLSearchParams();
    if (options?.status?.trim()) qs.set("status", options.status.trim());
    if (options?.kind?.trim()) qs.set("kind", options.kind.trim());
    if (options?.staleOnly) qs.set("stale_only", "true");
    if (options?.q?.trim()) qs.set("q", options.q.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: ProjectMemory[] } | ProjectMemory[]>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories${suffix}`,
      signalInit(options),
    );
    return unwrapItems(data).map((m) => ({
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    }));
  },

  async proposeProjectMemory(
    projectId: string,
    input: ProposeProjectMemoryRequest,
  ): Promise<ProjectMemory> {
    const data = await requestJSON<{ memory?: ProjectMemory } & Partial<ProjectMemory>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const m = (data.memory ?? data) as ProjectMemory;
    return {
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    };
  },

  async approveProjectMemory(projectId: string, memoryId: string): Promise<ProjectMemory> {
    const data = await requestJSON<{ memory?: ProjectMemory } & Partial<ProjectMemory>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(memoryId)}/approve`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const m = (data.memory ?? data) as ProjectMemory;
    return {
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    };
  },

  async rejectProjectMemory(projectId: string, memoryId: string): Promise<ProjectMemory> {
    const data = await requestJSON<{ memory?: ProjectMemory } & Partial<ProjectMemory>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(memoryId)}/reject`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const m = (data.memory ?? data) as ProjectMemory;
    return {
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    };
  },

  async archiveProjectMemory(projectId: string, memoryId: string): Promise<ProjectMemory> {
    const data = await requestJSON<{ memory?: ProjectMemory } & Partial<ProjectMemory>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(memoryId)}/archive`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const m = (data.memory ?? data) as ProjectMemory;
    return {
      ...m,
      source_links: m.source_links ?? [],
      stale: Boolean(m.stale),
      version: m.version ?? 1,
    };
  },

  // --- M5: Multi-AI Agent Rooms & Omnichannel Inbox (mod-agent-rooms) ---

  async listAgentProfiles(spaceId?: string): Promise<AgentProfile[]> {
    const suffix = spaceId?.trim() ? `?space_id=${encodeURIComponent(spaceId.trim())}` : "";
    const data = await requestJSON<{ items?: AgentProfile[] } | AgentProfile[]>(
      `/api/v1/agent-profiles${suffix}`,
    );
    return unwrapItems(data);
  },

  async createAgentProfile(input: CreateAgentProfileRequest): Promise<AgentProfile> {
    const data = await requestJSON<{ profile?: AgentProfile } & Partial<AgentProfile>>(
      "/api/v1/agent-profiles",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.profile ?? data) as AgentProfile;
  },

  async runConversationRoomTurn(
    conversationId: string,
    input: RoomTurnRequest,
  ): Promise<RoomTurnResponse> {
    const data = await requestJSON<RoomTurnResponse>(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/room-turn`,
      {
        method: "POST",
        body: JSON.stringify({
          content: input.content,
          mode: input.mode,
          mentions: input.mentions,
        }),
      },
    );
    return {
      ...data,
      replies: data.replies ?? [],
      messages: data.messages ?? [],
    };
  },

  importConversationHistory(
    slug: string,
    input: ConversationImportRequest,
  ): Promise<ConversationImportResponse> {
    return requestJSON<ConversationImportResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/conversations/import`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  // --- M5: Git Knowledge Source (mod-git-kb) ---

  async listGitRepositories(slug: string): Promise<GitRepository[]> {
    const data = await requestJSON<{ items?: GitRepository[] } | GitRepository[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/git/repositories`,
    );
    return unwrapItems(data).map((repo) => ({
      ...repo,
      tracked_refs: repo.tracked_refs ?? [],
      default_ref: repo.default_ref || repo.tracked_refs?.[0],
      last_commit_sha: repo.last_commit_sha || repo.last_synced_commit,
    }));
  },

  async bindGitRepository(slug: string, input: BindGitRepositoryRequest): Promise<GitRepository> {
    const data = await requestJSON<{ repository?: GitRepository } & Partial<GitRepository>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/git/repositories`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const repo = (data.repository ?? data) as GitRepository;
    return {
      ...repo,
      tracked_refs: repo.tracked_refs ?? [],
      default_ref: repo.default_ref || repo.tracked_refs?.[0],
      last_commit_sha: repo.last_commit_sha || repo.last_synced_commit,
    };
  },

  async syncGitRepository(id: string): Promise<GitSyncRun> {
    const data = await requestJSON<{ run?: GitSyncRun } & Partial<GitSyncRun>>(
      `/api/v1/git/repositories/${encodeURIComponent(id)}/sync`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const run = (data.run ?? data) as GitSyncRun;
    return {
      ...run,
      files_indexed: run.files_indexed ?? run.stats?.files_indexed ?? 0,
      chunks_written: run.chunks_written ?? run.stats?.chunks_written ?? 0,
      files_skipped: run.files_skipped ?? run.stats?.files_skipped ?? 0,
    };
  },

  deleteGitRepository(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/git/repositories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async listGitRepositoryIssues(id: string): Promise<GitIssue[]> {
    const data = await requestJSON<{ items?: GitIssue[] } | GitIssue[]>(
      `/api/v1/git/repositories/${encodeURIComponent(id)}/issues`,
    );
    return unwrapItems(data).map((issue) => ({
      ...issue,
      body: issue.body ?? issue.body_md,
      html_url: issue.html_url ?? issue.url,
      labels: issue.labels ?? [],
      assignees: issue.assignees ?? [],
    }));
  },

  // --- M5: Meetings Co-Writing Center (mod-meetings) ---

  getMeetingAudioUrl(id: string): string {
    return `/api/v1/meetings/${encodeURIComponent(id)}/audio`;
  },

  getMeetingExportUrl(id: string, format: "md" | "srt" | "vtt"): string {
    return `/api/v1/meetings/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`;
  },

  async getMeetingASRStatus(options?: ApiRequestOptions): Promise<MeetingASRStatus> {
    return requestJSON<MeetingASRStatus>("/api/v1/meetings/asr/status", signalInit(options));
  },

  async listMeetings(
    slug: string,
    options?: ApiRequestOptions & { q?: string; status?: string; speaker?: string },
  ): Promise<MeetingItem[]> {
    const params = new URLSearchParams();
    if (options?.q?.trim()) params.set("q", options.q.trim());
    if (options?.status?.trim()) params.set("status", options.status.trim());
    if (options?.speaker?.trim()) params.set("speaker", options.speaker.trim());
    const qs = params.toString();
    const data = await requestJSON<{ items?: MeetingItem[] } | MeetingItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/meetings${qs ? `?${qs}` : ""}`,
      signalInit(options),
    );
    return unwrapItems(data).map((m) => ({
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    }));
  },

  async createMeeting(slug: string, input: CreateMeetingRequest): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/meetings`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async transcribeMeetingAudio(
    slug: string,
    input: TranscribeMeetingAudioRequest,
  ): Promise<MeetingItem> {
    const url = `/api/v1/spaces/${encodeURIComponent(slug)}/meetings/transcribe`;
    let data: { meeting?: MeetingItem } & Partial<MeetingItem>;

    if (input.file) {
      const form = new FormData();
      const fileName =
        input.filename ||
        (typeof File !== "undefined" && input.file instanceof File
          ? input.file.name
          : "recording.webm");
      form.append("file", input.file, fileName);
      form.append("title", input.title);
      form.append("consent_ack", input.consent_ack ? "true" : "false");
      if (input.language) form.append("language", input.language);
      if (input.prompt) form.append("prompt", input.prompt);
      if (input.hotwords?.length) form.append("hotwords", input.hotwords.join(","));
      if (input.user_notes_md) form.append("user_notes_md", input.user_notes_md);
      if (input.source) form.append("source", input.source);
      if (input.retention_policy) form.append("retention_policy", input.retention_policy);
      if (input.template_key) form.append("template_key", input.template_key);
      if (input.auto_enhance !== undefined) {
        form.append("auto_enhance", input.auto_enhance ? "true" : "false");
      }
      if (input.async !== undefined) form.append("async", input.async ? "true" : "false");

      const res = await fetch(url, {
        method: "POST",
        credentials: "include",
        body: form,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const { message, detail } = extractErrorMessage(res.status, text);
        throw new ApiError(res.status, message, detail);
      }
      const text = await res.text();
      data = text.trim()
        ? (JSON.parse(text) as { meeting?: MeetingItem } & Partial<MeetingItem>)
        : {};
    } else {
      data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(url, {
        method: "POST",
        body: JSON.stringify({
          title: input.title,
          filename: input.filename,
          audio_base64: input.audio_base64,
          mime_type: input.mime_type,
          language: input.language,
          prompt: input.prompt,
          hotwords: input.hotwords,
          user_notes_md: input.user_notes_md,
          source: input.source,
          consent_ack: input.consent_ack,
          retention_policy: input.retention_policy ?? "keep",
          template_key: input.template_key,
          auto_enhance: input.auto_enhance,
          async: input.async,
        }),
      });
    }

    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async getMeeting(id: string, options?: ApiRequestOptions): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}`,
      signalInit(options),
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async updateMeeting(id: string, patch: UpdateMeetingRequest): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async deleteMeeting(id: string): Promise<{ deleted: string }> {
    return requestJSON<{ deleted: string }>(`/api/v1/meetings/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async uploadMeetingAudio(id: string, formData: FormData): Promise<MeetingItem> {
    const res = await fetch(`/api/v1/meetings/${encodeURIComponent(id)}/audio`, {
      method: "POST",
      credentials: "include",
      body: formData,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
    const text = await res.text();
    const data = text.trim()
      ? (JSON.parse(text) as { meeting?: MeetingItem } & Partial<MeetingItem>)
      : {};
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async retryMeetingTranscribe(
    id: string,
    opts?: RetryMeetingTranscribeRequest,
  ): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/transcribe`,
      {
        method: "POST",
        body: JSON.stringify(opts ?? {}),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async updateMeetingNotes(id: string, userNotesMd: string): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/notes`,
      {
        method: "PATCH",
        body: JSON.stringify({ user_notes_md: userNotesMd }),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async enhanceMeeting(
    id: string,
    templateIdOrOpts?: string | EnhanceMeetingOptions,
  ): Promise<MeetingItem> {
    const payload =
      typeof templateIdOrOpts === "string"
        ? templateIdOrOpts
          ? { template_id: templateIdOrOpts }
          : {}
        : (templateIdOrOpts ?? {});
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/enhance`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async getMeetingSpeakers(id: string, options?: ApiRequestOptions): Promise<MeetingSpeakerStat[]> {
    const data = await requestJSON<{ items?: MeetingSpeakerStat[] } | MeetingSpeakerStat[]>(
      `/api/v1/meetings/${encodeURIComponent(id)}/speakers`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async renameMeetingSpeaker(id: string, input: RenameMeetingSpeakerRequest): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/speakers/rename`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async updateMeetingSegment(
    id: string,
    segId: string,
    input: UpdateMeetingSegmentRequest,
  ): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async listMeetingAttachments(
    id: string,
    options?: ApiRequestOptions,
  ): Promise<MeetingAttachment[]> {
    const data = await requestJSON<{ items?: MeetingAttachment[] } | MeetingAttachment[]>(
      `/api/v1/meetings/${encodeURIComponent(id)}/attachments`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async uploadMeetingAttachment(
    id: string,
    formData: FormData,
  ): Promise<{ attachment: MeetingAttachment; meeting?: MeetingItem }> {
    const res = await fetch(`/api/v1/meetings/${encodeURIComponent(id)}/attachments`, {
      method: "POST",
      credentials: "include",
      body: formData,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
    const text = await res.text();
    return JSON.parse(text) as { attachment: MeetingAttachment; meeting?: MeetingItem };
  },

  async deleteMeetingAttachment(id: string, attId: string): Promise<{ deleted: string }> {
    return requestJSON<{ deleted: string }>(
      `/api/v1/meetings/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attId)}`,
      { method: "DELETE" },
    );
  },

  async createMeetingActionItem(
    id: string,
    item: CreateMeetingActionItemRequest,
  ): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/action-items`,
      {
        method: "POST",
        body: JSON.stringify(item),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async updateMeetingActionItem(
    meetingId: string,
    itemId: string,
    input: {
      status?: string;
      title?: string;
      owner?: string;
      due_date?: string;
      priority?: string;
    },
  ): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async deleteMeetingActionItem(id: string, itemId: string): Promise<MeetingItem> {
    const data = await requestJSON<{ meeting?: MeetingItem } & Partial<MeetingItem>>(
      `/api/v1/meetings/${encodeURIComponent(id)}/action-items/${encodeURIComponent(itemId)}`,
      { method: "DELETE" },
    );
    const m = (data.meeting ?? data) as MeetingItem;
    return {
      ...m,
      user_notes_md: m.user_notes_md ?? "",
      enhanced_md: m.enhanced_md ?? "",
      action_items: m.action_items ?? [],
      segments: m.segments ?? [],
      speakers: m.speakers ?? [],
      chapters: m.chapters ?? [],
      keywords: m.keywords ?? [],
      attachments: m.attachments ?? [],
      retention_policy: m.retention_policy || "keep",
    };
  },

  async pushMeetingActionItem(
    id: string,
    itemId: string,
    input: PushMeetingActionItemRequest,
  ): Promise<PushMeetingActionItemResponse> {
    return requestJSON<PushMeetingActionItemResponse>(
      `/api/v1/meetings/${encodeURIComponent(id)}/action-items/${encodeURIComponent(itemId)}/push`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  async listMeetingRules(slug: string, options?: ApiRequestOptions): Promise<MeetingRule[]> {
    const data = await requestJSON<{ items?: MeetingRule[] } | MeetingRule[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/meeting-rules`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async createMeetingRule(slug: string, input: CreateMeetingRuleRequest): Promise<MeetingRule> {
    const data = await requestJSON<{ rule?: MeetingRule } & Partial<MeetingRule>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/meeting-rules`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.rule ?? data) as MeetingRule;
  },

  // --- M6: Open Extensions Registry ---

  async listExtensions(): Promise<ExtensionSummary[]> {
    const data = await requestJSON<{ items?: ExtensionSummary[] } | ExtensionSummary[]>(
      "/api/v1/extensions",
    );
    return unwrapItems(data).map((ext) => ({
      ...ext,
      slots: ext.slots ?? [],
    }));
  },

  validateExtensionManifest(manifestJson: string): Promise<ValidateExtensionManifestResponse> {
    return requestJSON<ValidateExtensionManifestResponse>("/api/v1/extensions/validate-manifest", {
      method: "POST",
      body: JSON.stringify({ manifest_json: manifestJson }),
    });
  },

  async getExtensionsCatalog(options?: ApiRequestOptions): Promise<ExtensionsCatalogResponse> {
    const data = await requestJSON<
      Partial<ExtensionsCatalogResponse> & { items?: ExtensionCatalogItem[] }
    >("/api/v1/extensions/catalog", signalInit(options));
    return {
      items: Array.isArray(data?.items) ? data.items : [],
      modules: Array.isArray(data?.modules) ? data.modules : undefined,
      channels: Array.isArray(data?.channels) ? data.channels : undefined,
      packs: Array.isArray(data?.packs) ? data.packs : undefined,
      summary: data?.summary,
    };
  },

  // --- M6: Universal fdb:// Backlinks & Anchor Comments (mod-collab) ---

  async listBacklinks(
    slug: string,
    uri: string,
    options?: ApiRequestOptions,
  ): Promise<BacklinksResponse> {
    const qs = new URLSearchParams({ uri });
    const data = await requestJSON<
      Partial<BacklinksResponse> & { items?: BacklinkItem[]; links?: BacklinkItem[] }
    >(`/api/v1/spaces/${encodeURIComponent(slug)}/backlinks?${qs.toString()}`, signalInit(options));

    if (Array.isArray(data.inbound) || Array.isArray(data.outbound)) {
      return {
        uri: data.uri ?? uri,
        inbound: data.inbound ?? [],
        outbound: data.outbound ?? [],
      };
    }

    const flat = data.items ?? data.links ?? [];
    const inbound: BacklinkItem[] = [];
    const outbound: BacklinkItem[] = [];
    for (const link of flat) {
      if (link.to_uri === uri) inbound.push(link);
      if (link.from_uri === uri) outbound.push(link);
      if (link.to_uri !== uri && link.from_uri !== uri) inbound.push(link);
    }
    return { uri, inbound, outbound };
  },

  async createBacklink(slug: string, input: CreateBacklinkRequest): Promise<BacklinkItem> {
    const data = await requestJSON<
      { link?: BacklinkItem; backlink?: BacklinkItem } & Partial<BacklinkItem>
    >(`/api/v1/spaces/${encodeURIComponent(slug)}/backlinks`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (data.backlink ?? data.link ?? data) as BacklinkItem;
  },

  async listComments(
    slug: string,
    uri: string,
    options?: ApiRequestOptions,
  ): Promise<CommentItem[]> {
    const qs = new URLSearchParams({ uri });
    const data = await requestJSON<{ items?: CommentItem[] } | CommentItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/comments?${qs.toString()}`,
      signalInit(options),
    );
    return unwrapItems(data).map((c) => ({
      ...c,
      mentions: c.mentions ?? [],
    }));
  },

  async createComment(slug: string, input: CreateCommentRequest): Promise<CommentItem> {
    const data = await requestJSON<{ comment?: CommentItem } & Partial<CommentItem>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/comments`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const comment = (data.comment ?? data) as CommentItem;
    return {
      ...comment,
      mentions: comment.mentions ?? [],
    };
  },

  async resolveComment(id: string): Promise<CommentItem> {
    const data = await requestJSON<{ comment?: CommentItem } & Partial<CommentItem>>(
      `/api/v1/comments/${encodeURIComponent(id)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const comment = (data.comment ?? data) as CommentItem;
    return {
      ...comment,
      mentions: comment.mentions ?? [],
    };
  },

  // --- M6: Cloud Asset Stores & Conflict Center (mod-cloud-assets) ---

  async listAssetStores(slug: string): Promise<AssetStoreItem[]> {
    const data = await requestJSON<{ items?: AssetStoreItem[] } | AssetStoreItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/asset-stores`,
    );
    return unwrapItems(data);
  },

  async createAssetStore(slug: string, input: CreateAssetStoreRequest): Promise<AssetStoreItem> {
    const data = await requestJSON<
      { store?: AssetStoreItem; asset_store?: AssetStoreItem } & Partial<AssetStoreItem>
    >(`/api/v1/spaces/${encodeURIComponent(slug)}/asset-stores`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (data.asset_store ?? data.store ?? data) as AssetStoreItem;
  },

  async testAssetStoreConnection(slug: string, id: string): Promise<AssetStoreTestResponse> {
    const raw = await requestJSON<
      Partial<AssetStoreTestResponse> & { result?: Partial<AssetStoreTestResponse> }
    >(`/api/v1/spaces/${encodeURIComponent(slug)}/asset-stores/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const payload = raw.result ?? raw;
    const ok = Boolean(payload.ok ?? payload.connected ?? false);
    return {
      ...payload,
      ok,
      connected: payload.connected ?? ok,
      latency_ms: typeof payload.latency_ms === "number" ? payload.latency_ms : undefined,
      message: payload.message,
      error: payload.error,
    };
  },

  async syncAssetStore(id: string): Promise<AssetSyncRun> {
    const data = await requestJSON<{ run?: AssetSyncRun } & Partial<AssetSyncRun>>(
      `/api/v1/asset-stores/${encodeURIComponent(id)}/sync`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const run = (data.run ?? data) as AssetSyncRun;
    return {
      ...run,
      files_synced: run.files_synced ?? run.stats?.files_synced ?? 0,
      conflicts_created: run.conflicts_created ?? run.stats?.conflicts_created ?? 0,
    };
  },

  async listAssetConflicts(slug: string): Promise<AssetConflictItem[]> {
    const data = await requestJSON<{ items?: AssetConflictItem[] } | AssetConflictItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/asset-conflicts`,
    );
    return unwrapItems(data);
  },

  // --- M6: Dev Studio — Apps, Skills, MCP, Read-Only ERP, Compute Nodes & SQPKG (mod-dev-studio) ---

  async listApps(): Promise<DevAppItem[]> {
    const data = await requestJSON<{ items?: DevAppItem[] } | DevAppItem[]>("/api/v1/apps");
    return unwrapItems(data).map((app) => ({
      ...app,
      name: app.name || app.slug,
      current_version: app.current_version || app.version || "v0.1.0",
      releases: app.releases ?? [],
    }));
  },

  async createApp(input: CreateDevAppRequest): Promise<DevAppItem> {
    const data = await requestJSON<{ app?: DevAppItem } & Partial<DevAppItem>>("/api/v1/apps", {
      method: "POST",
      body: JSON.stringify(input),
    });
    const app = (data.app ?? data) as DevAppItem;
    return {
      ...app,
      name: app.name || app.slug,
      current_version: app.current_version || app.version || "v0.1.0",
      releases: app.releases ?? [],
    };
  },

  async publishApp(id: string, input: PublishDevAppRequest): Promise<DevAppItem> {
    const data = await requestJSON<{ app?: DevAppItem } & Partial<DevAppItem>>(
      `/api/v1/apps/${encodeURIComponent(id)}/publish`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const app = (data.app ?? data) as DevAppItem;
    return {
      ...app,
      name: app.name || app.slug,
      current_version: app.current_version || app.version || input.version,
      releases: app.releases ?? [],
    };
  },

  async rollbackApp(id: string, input: RollbackDevAppRequest = {}): Promise<DevAppItem> {
    const data = await requestJSON<{ app?: DevAppItem } & Partial<DevAppItem>>(
      `/api/v1/apps/${encodeURIComponent(id)}/rollback`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const app = (data.app ?? data) as DevAppItem;
    return {
      ...app,
      name: app.name || app.slug,
      current_version: app.current_version || app.version || "v0.1.0",
      releases: app.releases ?? [],
    };
  },

  async listSkills(opts?: {
    spaceId?: string;
    enabledOnly?: boolean;
    signal?: AbortSignal;
  }): Promise<SkillItem[]> {
    const qs = new URLSearchParams();
    if (opts?.spaceId?.trim()) qs.set("space_id", opts.spaceId.trim());
    if (opts?.enabledOnly) qs.set("enabled_only", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: SkillItem[] } | SkillItem[]>(
      `/api/v1/skills${suffix}`,
      opts?.signal ? { signal: opts.signal } : undefined,
    );
    return unwrapItems(data);
  },

  scanSkill(contentMd: string): Promise<SkillScanResponse> {
    return requestJSON<SkillScanResponse>("/api/v1/skills/scan", {
      method: "POST",
      body: JSON.stringify({ content_md: contentMd, content: contentMd }),
    });
  },

  async createSkill(input: CreateSkillRequest): Promise<SkillItem> {
    const data = await requestJSON<{ skill?: SkillItem } & Partial<SkillItem>>("/api/v1/skills", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (data.skill ?? data) as SkillItem;
  },

  async listMCPServers(): Promise<MCPServerItem[]> {
    const data = await requestJSON<{ items?: MCPServerItem[] } | MCPServerItem[]>(
      "/api/v1/mcp-servers",
    );
    return unwrapItems(data);
  },

  async createMCPServer(input: CreateMCPServerRequest): Promise<MCPServerItem> {
    const data = await requestJSON<
      { server?: MCPServerItem; mcp_server?: MCPServerItem } & Partial<MCPServerItem>
    >("/api/v1/mcp-servers", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (data.mcp_server ?? data.server ?? data) as MCPServerItem;
  },

  async listERPConnectors(): Promise<ERPConnectorItem[]> {
    const data = await requestJSON<{ items?: ERPConnectorItem[] } | ERPConnectorItem[]>(
      "/api/v1/erp-connectors",
    );
    return unwrapItems(data).map((c) => ({
      ...c,
      allowed_tables: c.allowed_tables ?? [],
    }));
  },

  async createERPConnector(input: CreateERPConnectorRequest): Promise<ERPConnectorItem> {
    const data = await requestJSON<{ connector?: ERPConnectorItem } & Partial<ERPConnectorItem>>(
      "/api/v1/erp-connectors",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    const connector = (data.connector ?? data) as ERPConnectorItem;
    return {
      ...connector,
      allowed_tables: connector.allowed_tables ?? [],
    };
  },

  async queryERPConnector(id: string, sql: string): Promise<ERPQueryResponse> {
    const raw = await requestJSON<
      Partial<ERPQueryResponse> & {
        rows?: Array<Array<unknown> | Record<string, unknown>>;
      }
    >(`/api/v1/erp-connectors/${encodeURIComponent(id)}/query`, {
      method: "POST",
      body: JSON.stringify({ sql }),
    });
    const rawRows = raw.rows ?? [];
    let columns = raw.columns ?? [];
    const normalizedRows: Array<Array<unknown>> = rawRows.map((row) => {
      if (Array.isArray(row)) return row;
      if (row && typeof row === "object") {
        if (columns.length === 0) columns = Object.keys(row);
        return columns.map((col) => (row as Record<string, unknown>)[col]);
      }
      return [row];
    });
    return {
      columns,
      rows: normalizedRows,
      row_count: raw.row_count ?? normalizedRows.length,
      duration_ms: raw.duration_ms,
      truncated: raw.truncated,
    };
  },

  async listComputeNodes(): Promise<ComputeNodeItem[]> {
    const data = await requestJSON<{ items?: ComputeNodeItem[] } | ComputeNodeItem[]>(
      "/api/v1/compute-nodes",
    );
    return unwrapItems(data);
  },

  deleteComputeNode(slug: string): Promise<void> {
    return requestJSON<void>(`/api/v1/compute-nodes/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
  },

  async exportSqpkg(slug: string): Promise<{ blob: Blob; filename: string }> {
    const res = await fetch(`/api/v1/spaces/${encodeURIComponent(slug)}/sqpkg/export`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
    const disposition = res.headers.get("Content-Disposition") ?? "";
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const filename = match?.[1] || `${slug}.sqpkg.zip`;
    const blob = await res.blob();
    return { blob, filename };
  },

  async importSqpkg(slug: string, file: File): Promise<SqpkgImportResponse> {
    const form = new FormData();
    form.append("file", file, file.name);
    const res = await fetch(`/api/v1/spaces/${encodeURIComponent(slug)}/sqpkg/import`, {
      method: "POST",
      credentials: "include",
      body: form,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail);
    }
    const text = await res.text();
    if (!text.trim()) return { imported: true, safe: true };
    return JSON.parse(text) as SqpkgImportResponse;
  },

  // --- P2: Dev Studio L2 Online Build, L3 Blue/Green Deploy & Live Logs ---

  async buildL2App(appId: string, payload: BuildL2AppRequest): Promise<L2BuildResult> {
    const raw = await requestJSON<{ result?: Partial<L2BuildResult> } & Partial<L2BuildResult>>(
      `/api/v1/apps/${encodeURIComponent(appId)}/build-l2`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    const data = raw?.result ?? raw ?? {};
    const slug = data.slug ?? "";
    return {
      app_id: data.app_id ?? appId,
      slug,
      version: data.version ?? payload.version ?? "v0.1.0",
      status: data.status,
      entry_url: data.entry_url || (slug ? `/apps/${encodeURIComponent(slug)}/` : ""),
      sha256: data.sha256 ?? "",
      size_bytes: typeof data.size_bytes === "number" ? data.size_bytes : 0,
      builder: data.builder || "builtin",
      files: Array.isArray(data.files) ? data.files : [],
      built_at: data.built_at,
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
      error: data.error,
    };
  },

  async deployL3App(appId: string, payload: DeployL3AppRequest): Promise<L3DeployResult> {
    type RawL3 = Partial<L3DeployResult> & {
      stage?: string;
      health_passed?: boolean;
      rolled_back?: boolean;
      previous_slot?: string;
    };
    const raw = await requestJSON<{ result?: RawL3 } & RawL3>(
      `/api/v1/apps/${encodeURIComponent(appId)}/deploy-l3`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    const data = raw?.result ?? raw ?? {};
    const status = data.status || data.stage || "active";
    const healthy =
      typeof data.healthy === "boolean"
        ? data.healthy
        : typeof data.health_passed === "boolean"
          ? data.health_passed
          : status === "active";
    return {
      app_id: data.app_id ?? appId,
      slug: data.slug,
      version: data.version ?? payload.version,
      active_version: data.active_version,
      previous_active_version: data.previous_active_version ?? null,
      slot: data.slot,
      status,
      healthy,
      health_status: data.health_status || data.stage,
      health_message: data.health_message,
      healthcheck_path: data.healthcheck_path ?? payload.healthcheck_path,
      image: data.image ?? payload.image,
      deployed_at: data.deployed_at,
      error: data.error,
    };
  },

  async getAppLogs(appId: string, options?: ApiRequestOptions): Promise<DeployLogEntry[]> {
    const data = await requestJSON<
      { items?: DeployLogEntry[]; logs?: DeployLogEntry[] } | DeployLogEntry[] | null
    >(`/api/v1/apps/${encodeURIComponent(appId)}/logs`, signalInit(options));
    if (!data) return [];
    const list = Array.isArray(data) ? data : (data.items ?? data.logs ?? []);
    if (!Array.isArray(list)) return [];
    return list.map((entry, idx) => ({
      seq: typeof entry.seq === "number" ? entry.seq : idx + 1,
      app_id: entry.app_id || appId,
      level: entry.level || "info",
      stage: entry.stage,
      message: entry.message ?? "",
      timestamp: entry.timestamp ?? "",
    }));
  },

  getAppLogsStreamUrl(appId: string): string {
    return `/api/v1/apps/${encodeURIComponent(appId)}/logs?stream=1`;
  },

  getAppSandboxUrl(slug: string): string {
    return `/apps/${encodeURIComponent(slug)}/`;
  },

  // --- P2: Enterprise OIDC SSO ---

  async listPublicOIDCProviders(all = false): Promise<OIDCProviderItem[]> {
    const suffix = all ? "?all=1" : "";
    type RawOIDCProvider = Omit<Partial<OIDCProviderItem>, "scopes"> & {
      name?: string;
      scopes?: string[] | string;
    };
    const data = await requestJSON<
      { items?: RawOIDCProvider[]; providers?: RawOIDCProvider[] } | RawOIDCProvider[] | null
    >(`/api/v1/auth/oidc/providers${suffix}`);
    if (!data) return [];
    const rawList = Array.isArray(data) ? data : (data.items ?? data.providers ?? []);
    if (!Array.isArray(rawList)) return [];
    return rawList
      .filter((item): item is RawOIDCProvider & { slug: string } => Boolean(item && item.slug))
      .map((item) => {
        const scopes = Array.isArray(item.scopes)
          ? item.scopes
          : typeof item.scopes === "string"
            ? item.scopes
                .split(/[\s,]+/)
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        return {
          slug: item.slug,
          display_name: item.display_name || item.name || item.slug,
          issuer_url: item.issuer_url,
          client_id: item.client_id,
          has_client_secret: Boolean(item.has_client_secret),
          scopes,
          auto_provision: Boolean(item.auto_provision),
          default_role: item.default_role || "member",
          enabled: item.enabled ?? true,
          login_url: item.login_url || `/api/v1/auth/oidc/${encodeURIComponent(item.slug)}/login`,
          created_at: item.created_at,
          updated_at: item.updated_at,
        };
      });
  },

  getOIDCLoginUrl(slug: string): string {
    return `/api/v1/auth/oidc/${encodeURIComponent(slug)}/login`;
  },

  async upsertOIDCProvider(payload: UpsertOIDCProviderRequest): Promise<OIDCProviderItem> {
    const raw = await requestJSON<
      { provider?: Partial<OIDCProviderItem> } & Partial<OIDCProviderItem>
    >("/api/v1/auth/oidc/providers", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const item = raw?.provider ?? raw ?? {};
    const slug = item.slug || payload.slug;
    return {
      slug,
      display_name: item.display_name || payload.display_name || slug,
      issuer_url: item.issuer_url ?? payload.issuer_url,
      client_id: item.client_id ?? payload.client_id,
      has_client_secret: item.has_client_secret ?? Boolean(payload.client_secret),
      scopes: Array.isArray(item.scopes) ? item.scopes : (payload.scopes ?? []),
      auto_provision: item.auto_provision ?? Boolean(payload.auto_provision),
      default_role: item.default_role || payload.default_role || "member",
      enabled: item.enabled ?? payload.enabled,
      login_url: item.login_url || `/api/v1/auth/oidc/${encodeURIComponent(slug)}/login`,
      created_at: item.created_at,
      updated_at: item.updated_at,
    };
  },

  deleteOIDCProvider(slug: string): Promise<void> {
    return requestJSON<void>(`/api/v1/auth/oidc/providers/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
  },

  // --- P2: PG17 Backup, Integrity Verification & Dry-Run Restore ---

  async listBackups(): Promise<BackupRecord[]> {
    const data = await requestJSON<
      { items?: BackupRecord[]; backups?: BackupRecord[] } | BackupRecord[] | null
    >("/api/v1/ops/backups");
    if (!data) return [];
    const list = Array.isArray(data) ? data : (data.items ?? data.backups ?? []);
    if (!Array.isArray(list)) return [];
    return list.map((b) => ({
      ...b,
      sha256: b.sha256 ?? "",
      size_bytes: typeof b.size_bytes === "number" ? b.size_bytes : 0,
      created_at: b.created_at ?? "",
    }));
  },

  async createBackup(
    labelOrOptions: string | BackupCreateRequest = "",
    keepLastN?: number,
  ): Promise<BackupRecord> {
    const req: BackupCreateRequest =
      typeof labelOrOptions === "string"
        ? {
            label: labelOrOptions,
            ...(typeof keepLastN === "number" && keepLastN > 0 ? { keep_last_n: keepLastN } : {}),
          }
        : labelOrOptions;
    const body: Record<string, unknown> = {
      label: req.label ?? "",
    };
    if (typeof req.keep_last_n === "number" && req.keep_last_n > 0) {
      body.keep_last_n = req.keep_last_n;
    }
    if (req.require_full_dump !== undefined) {
      body.require_full_dump = Boolean(req.require_full_dump);
    }
    if (req.external_db_backup !== undefined) {
      body.external_db_backup = Boolean(req.external_db_backup);
    }
    const raw = await requestJSON<{ backup?: Partial<BackupRecord> } & Partial<BackupRecord>>(
      "/api/v1/ops/backups",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
    const b = raw?.backup ?? raw ?? {};
    return {
      id: b.id ?? "",
      label: b.label ?? req.label ?? "",
      filename: b.filename,
      format: b.format,
      mode: b.mode,
      sha256: b.sha256 ?? "",
      size_bytes: typeof b.size_bytes === "number" ? b.size_bytes : 0,
      table_count: b.table_count,
      status: b.status,
      created_at: b.created_at ?? "",
    };
  },

  async verifyBackup(id: string): Promise<BackupVerifyResult> {
    const raw = await requestJSON<
      { result?: Partial<BackupVerifyResult> } & Partial<BackupVerifyResult>
    >(`/api/v1/ops/backups/${encodeURIComponent(id)}/verify`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const res = raw?.result ?? raw ?? {};
    return {
      id: res.id ?? id,
      valid: Boolean(res.valid),
      sha256_match: Boolean(res.sha256_match ?? res.valid),
      sha256: res.sha256,
      size_bytes: typeof res.size_bytes === "number" ? res.size_bytes : 0,
      table_count: res.table_count,
      checked_at: res.checked_at,
      error: res.error,
    };
  },

  async dryRunRestoreBackup(id: string): Promise<BackupDryRunResult> {
    type RawDryRun = Partial<BackupDryRunResult> & {
      tables_to_restore?: string[];
      backup_pg_major?: number;
      master_key_notice?: string;
    };
    const raw = await requestJSON<{ result?: RawDryRun; report?: RawDryRun } & RawDryRun>(
      `/api/v1/ops/backups/${encodeURIComponent(id)}/dry-run-restore`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const res = raw?.result ?? raw?.report ?? raw ?? {};
    const tables = Array.isArray(res.tables)
      ? res.tables
      : Array.isArray(res.tables_to_restore)
        ? res.tables_to_restore
        : [];
    const compatible = Boolean(res.compatible ?? res.valid ?? true);
    return {
      id: res.id ?? id,
      valid: Boolean(res.valid ?? compatible),
      compatible,
      tables,
      table_count: typeof res.table_count === "number" ? res.table_count : tables.length,
      pg_version:
        res.pg_version ||
        (typeof res.backup_pg_major === "number" && res.backup_pg_major > 0
          ? `PG${res.backup_pg_major}`
          : undefined),
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      summary: res.summary ?? res.master_key_notice,
      checked_at: res.checked_at,
      error: res.error,
    };
  },

  // --- System Updates, Release Control Plane & Offline .fdbpkg ---

  getSystemUpdateStatus(options?: ApiRequestOptions): Promise<SystemUpdateStatus> {
    return requestJSON<SystemUpdateStatus>("/api/v1/system/update", signalInit(options));
  },

  checkSystemUpdates(options?: ApiRequestOptions): Promise<SystemUpdateStatus> {
    return requestJSON<SystemUpdateStatus>("/api/v1/system/update/check", {
      method: "POST",
      body: JSON.stringify({}),
      ...signalInit(options),
    });
  },

  getSystemUpgradePlan(target?: string, options?: ApiRequestOptions): Promise<SystemUpgradePlan> {
    const qs = target?.trim() ? `?target=${encodeURIComponent(target.trim())}` : "";
    return requestJSON<SystemUpgradePlan>(`/api/v1/system/update/plan${qs}`, signalInit(options));
  },

  setSystemUpdateChannel(channel: UpdateChannel): Promise<SystemUpdateStatus> {
    return requestJSON<SystemUpdateStatus>("/api/v1/system/update/channel", {
      method: "PUT",
      body: JSON.stringify({ channel }),
    });
  },

  snoozeSystemUpdate(version: string, days = 7): Promise<void> {
    return requestJSON<void>("/api/v1/system/update/snooze", {
      method: "POST",
      body: JSON.stringify({ version, days }),
    });
  },

  dismissSystemUpdate(version: string): Promise<void> {
    return requestJSON<void>("/api/v1/system/update/dismiss", {
      method: "POST",
      body: JSON.stringify({ version }),
    });
  },

  async importOfflineUpdateBundle(
    file: File,
    options?: ApiRequestOptions,
  ): Promise<OfflineBundleImportResult> {
    const formData = new FormData();
    formData.append("bundle", file, file.name);
    const res = await fetch("/api/v1/system/update/import", {
      method: "POST",
      credentials: "include",
      body: formData,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail, code, params } = extractErrorMessage(res.status, text);
      throw new ApiError(res.status, message, detail, code, params);
    }
    const text = await res.text();
    if (!text.trim()) return {};
    return JSON.parse(text) as OfflineBundleImportResult;
  },

  applySystemUpdate(input: SystemUpgradeApplyRequest): Promise<SystemUpgradeJobResponse> {
    return requestJSON<SystemUpgradeJobResponse>("/api/v1/system/update/apply", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  rollbackSystemUpdate(
    input: SystemUpgradeRollbackRequest = {},
  ): Promise<SystemUpgradeJobResponse> {
    return requestJSON<SystemUpgradeJobResponse>("/api/v1/system/update/rollback", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  async probeServerBootId(
    options?: ApiRequestOptions,
  ): Promise<{ ok: boolean; bootId: string | null; version: string | null }> {
    try {
      const res = await fetch("/api/v1/health", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const bootId = res.headers.get("X-FDBase-Boot-Id") || res.headers.get("x-fdbase-boot-id");
      if (!res.ok) {
        return { ok: false, bootId, version: null };
      }
      const data = (await res.json().catch(() => null)) as {
        status?: string;
        version?: string;
      } | null;
      return {
        ok: data?.status === "ok" || res.ok,
        bootId,
        version: data?.version ?? null,
      };
    } catch {
      return { ok: false, bootId: null, version: null };
    }
  },

  /**
   * Streams live OEM / systemd upgrade progress over SSE (`/api/v1/system/update/events`),
   * automatically reconnecting with `Last-Event-ID` across `fdbased` restarts and detecting
   * server boot transitions via `X-FDBase-Boot-Id`.
   */
  streamSystemUpdateEvents(params: {
    jobId?: string;
    lastEventId?: string;
    initialBootId?: string;
    reconnectDelayMs?: number;
    maxReconnectAttempts?: number;
    signal?: AbortSignal;
    onEvent: (ev: SystemUpgradeEvent) => void;
    onBootIdChanged?: (nextBootId: string, version?: string | null) => void;
    onReconnecting?: (attempt: number) => void;
    onError?: (err: Error) => void;
    onComplete?: () => void;
  }): () => void {
    const controller = new AbortController();
    const externalSignal = params.signal;
    const abortInternal = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", abortInternal, { once: true });
      }
    }

    const baseDelay = Math.max(100, params.reconnectDelayMs ?? 1200);
    const maxAttempts = params.maxReconnectAttempts ?? 45;
    let lastEventId = params.lastEventId ?? "";
    let baselineBootId = (params.initialBootId ?? "").trim();
    let bootNotified = false;

    const notifyBootIfChanged = (candidateBootId: string | null, version?: string | null) => {
      const next = (candidateBootId ?? "").trim();
      if (!next) return;
      if (!baselineBootId) {
        baselineBootId = next;
        return;
      }
      if (!bootNotified && next !== baselineBootId) {
        bootNotified = true;
        params.onBootIdChanged?.(next, version);
      }
    };

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          controller.signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });

    void (async () => {
      let attempt = 0;
      while (!controller.signal.aborted) {
        try {
          const qs = new URLSearchParams();
          if (params.jobId?.trim()) qs.set("job_id", params.jobId.trim());
          const url = qs.toString()
            ? `/api/v1/system/update/events?${qs.toString()}`
            : "/api/v1/system/update/events";

          const headers: Record<string, string> = {
            Accept: "text/event-stream",
          };
          if (lastEventId) {
            headers["Last-Event-ID"] = lastEventId;
          }

          const res = await fetch(url, {
            method: "GET",
            credentials: "include",
            cache: "no-store",
            headers,
            signal: controller.signal,
          });

          const headerBootId =
            res.headers.get("X-FDBase-Boot-Id") || res.headers.get("x-fdbase-boot-id");
          notifyBootIfChanged(headerBootId);

          if (!res.ok) {
            throw new ApiError(res.status, `HTTP ${res.status}`);
          }

          attempt = 0;
          const reader = res.body?.getReader();
          if (!reader) {
            break;
          }

          const decoder = new TextDecoder();
          let buffer = "";
          let terminalReached = false;

          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const { frames, remainder } = drainSSEBuffer(buffer);
            buffer = remainder;
            for (const frame of frames) {
              if (frame.id) {
                lastEventId = frame.id;
              }
              try {
                const ev = JSON.parse(frame.data) as SystemUpgradeEvent;
                if (ev.id && !frame.id) {
                  lastEventId = ev.id;
                }
                params.onEvent(ev);
                if (isTerminalUpgradeEvent(ev)) {
                  terminalReached = true;
                }
              } catch {
                // Ignore non-JSON heartbeat/comment frames.
              }
            }
            if (terminalReached) {
              break;
            }
          }

          if (terminalReached) {
            // Confirm new boot_id if server already restarted cleanly.
            const probe = await api.probeServerBootId({ signal: controller.signal });
            if (probe.ok) {
              notifyBootIfChanged(probe.bootId, probe.version);
            }
            params.onComplete?.();
            break;
          }
        } catch (err) {
          if (controller.signal.aborted || isAbortError(err)) {
            break;
          }
          // Probe /api/v1/health to detect server boot transition during restart.
          const probe = await api.probeServerBootId({ signal: controller.signal });
          if (probe.ok) {
            notifyBootIfChanged(probe.bootId, probe.version);
          }
        }

        if (controller.signal.aborted) break;
        attempt += 1;
        if (attempt > maxAttempts) {
          params.onError?.(new Error("Upgrade event stream timed out while reconnecting"));
          break;
        }
        params.onReconnecting?.(attempt);
        await sleep(Math.min(baseDelay * Math.min(attempt, 3), 3000));
      }
      externalSignal?.removeEventListener("abort", abortInternal);
    })();

    return () => {
      controller.abort();
      externalSignal?.removeEventListener("abort", abortInternal);
    };
  },
};
