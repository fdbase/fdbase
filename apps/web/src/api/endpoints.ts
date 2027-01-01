import { apiFetch, apiFetchRaw } from './client';
import type {
  ApprovalId,
  ApprovalStatus,
  ApprovalSummary,
  AuditLogEntry,
  AuthResponse,
  BulkImportRecordsRequest,
  BulkImportRecordsResponse,
  ConversationId,
  ConversationSummary,
  CreateApprovalRequest,
  CreateConversationRequest,
  CreateDocumentRequest,
  CreateFieldRequest,
  CreateFolderRequest,
  CreateMemberRequest,
  CreateProviderRequest,
  CreateRecordRequest,
  CreateSpaceRequest,
  CreateTableRequest,
  DecideApprovalRequest,
  DocumentDetail,
  DocumentId,
  DocumentSummary,
  FetchProviderModelsResponse,
  FieldId,
  FolderId,
  FolderSummary,
  GatewayModelsResponse,
  GlobalSearchResponse,
  HealthResponse,
  KbSearchHit,
  LoginRequest,
  MeResponse,
  MessageView,
  ProviderId,
  ProviderSummary,
  ProviderTestResponse,
  QueryRecordsParams,
  QueryRecordsResponse,
  RecordId,
  SetupInitRequest,
  SetupInitResponse,
  SetupStatusResponse,
  SignedReleaseManifest,
  SpaceId,
  SpaceMemberSummary,
  SpaceSummary,
  StopStreamResponse,
  SystemSettingsView,
  TableDetail,
  TableFieldView,
  TableId,
  TableRecordView,
  TableSummary,
  ToolDescriptor,
  UpdateCheckResponse,
  UpdateConversationRequest,
  UpdateDocumentRequest,
  UpdateFieldRequest,
  UpdateFolderRequest,
  UpdateJobSummary,
  UpdateMemberRequest,
  UpdateProviderRequest,
  UpdateRecordRequest,
  UpdateSpaceRequest,
  UpdateSystemSettingsRequest,
  UpdateTableRequest,
  UpsertSpaceMemberRequest,
  UsageSummary,
  UserId,
  UserSummary,
  VersionInfo,
} from './types';

function buildQuery(
  params: Record<string, string | number | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

/* ==========================================================================
   System & Health
   ========================================================================== */

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return apiFetch<HealthResponse>('/healthz', {
    method: 'GET',
    skipAuth: true,
    signal,
  });
}

export function fetchVersion(signal?: AbortSignal): Promise<VersionInfo> {
  return apiFetch<VersionInfo>('/api/v1/system/version', {
    method: 'GET',
    skipAuth: true,
    signal,
  });
}

/* ==========================================================================
   Setup
   ========================================================================== */

export function fetchSetupStatus(
  signal?: AbortSignal,
): Promise<SetupStatusResponse> {
  return apiFetch<SetupStatusResponse>('/api/v1/setup/status', {
    method: 'GET',
    skipAuth: true,
    signal,
  });
}

export function initSetup(
  body: SetupInitRequest,
  signal?: AbortSignal,
): Promise<SetupInitResponse> {
  return apiFetch<SetupInitResponse>('/api/v1/setup/init', {
    method: 'POST',
    body: JSON.stringify(body),
    skipAuth: true,
    skipUnauthorizedHandler: true,
    signal,
  });
}

/* ==========================================================================
   Auth & Members
   ========================================================================== */

export function login(
  body: LoginRequest,
  signal?: AbortSignal,
): Promise<AuthResponse> {
  return apiFetch<AuthResponse>('/api/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify(body),
    skipAuth: true,
    skipUnauthorizedHandler: true,
    signal,
  });
}

export function fetchMe(signal?: AbortSignal): Promise<MeResponse> {
  return apiFetch<MeResponse>('/api/v1/auth/me', {
    method: 'GET',
    signal,
  });
}

export function logout(signal?: AbortSignal): Promise<void> {
  return apiFetch<void>('/api/v1/auth/logout', {
    method: 'POST',
    skipUnauthorizedHandler: true,
    signal,
  });
}

export function listMembers(signal?: AbortSignal): Promise<UserSummary[]> {
  return apiFetch<UserSummary[]>('/api/v1/members', {
    method: 'GET',
    signal,
  });
}

export function createMember(
  body: CreateMemberRequest,
  signal?: AbortSignal,
): Promise<UserSummary> {
  return apiFetch<UserSummary>('/api/v1/members', {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  });
}

export function updateMember(
  id: UserId,
  body: UpdateMemberRequest,
  signal?: AbortSignal,
): Promise<UserSummary> {
  return apiFetch<UserSummary>(`/api/v1/members/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
    signal,
  });
}

/* ==========================================================================
   Spaces & Space Members
   ========================================================================== */

export function listSpaces(signal?: AbortSignal): Promise<SpaceSummary[]> {
  return apiFetch<SpaceSummary[]>('/api/v1/spaces', {
    method: 'GET',
    signal,
  });
}

export function createSpace(
  body: CreateSpaceRequest,
  signal?: AbortSignal,
): Promise<SpaceSummary> {
  return apiFetch<SpaceSummary>('/api/v1/spaces', {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  });
}

export function updateSpace(
  id: SpaceId,
  body: UpdateSpaceRequest,
  signal?: AbortSignal,
): Promise<SpaceSummary> {
  return apiFetch<SpaceSummary>(`/api/v1/spaces/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
    signal,
  });
}

export function deleteSpace(id: SpaceId, signal?: AbortSignal): Promise<void> {
  return apiFetch<void>(`/api/v1/spaces/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function listSpaceMembers(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<SpaceMemberSummary[]> {
  return apiFetch<SpaceMemberSummary[]>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/members`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function upsertSpaceMember(
  spaceId: SpaceId,
  body: UpsertSpaceMemberRequest,
  signal?: AbortSignal,
): Promise<SpaceMemberSummary> {
  return apiFetch<SpaceMemberSummary>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/members`,
    {
      method: 'PUT',
      body: JSON.stringify(body),
      signal,
    },
  );
}

export function removeSpaceMember(
  spaceId: SpaceId,
  userId: UserId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

/* ==========================================================================
   LLM Gateway & Usage
   ========================================================================== */

export function listProviders(
  signal?: AbortSignal,
): Promise<ProviderSummary[]> {
  return apiFetch<ProviderSummary[]>('/api/v1/providers', {
    method: 'GET',
    signal,
  });
}

export function listGatewayModels(
  signal?: AbortSignal,
): Promise<GatewayModelsResponse> {
  return apiFetch<GatewayModelsResponse>('/api/v1/gateway/models', {
    method: 'GET',
    signal,
  });
}

export function createProvider(
  body: CreateProviderRequest,
  signal?: AbortSignal,
): Promise<ProviderSummary> {
  return apiFetch<ProviderSummary>('/api/v1/providers', {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  });
}

export function updateProvider(
  id: ProviderId,
  body: UpdateProviderRequest,
  signal?: AbortSignal,
): Promise<ProviderSummary> {
  return apiFetch<ProviderSummary>(
    `/api/v1/providers/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal,
    },
  );
}

export function deleteProvider(
  id: ProviderId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/providers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function testProvider(
  id: ProviderId,
  signal?: AbortSignal,
): Promise<ProviderTestResponse> {
  return apiFetch<ProviderTestResponse>(
    `/api/v1/providers/${encodeURIComponent(id)}/test`,
    {
      method: 'POST',
      signal,
    },
  );
}

function normalizeFetchedModelList(raw: unknown): string[] {
  const candidates: string[] = [];
  const pushItem = (item: unknown) => {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) candidates.push(trimmed);
      return;
    }
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const id =
        typeof rec.id === 'string'
          ? rec.id
          : typeof rec.model === 'string'
            ? rec.model
            : typeof rec.name === 'string'
              ? rec.name
              : '';
      const trimmed = id.trim();
      if (trimmed) candidates.push(trimmed);
    }
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) pushItem(entry);
  } else if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.models)) {
      for (const entry of rec.models) pushItem(entry);
    } else if (Array.isArray(rec.data)) {
      for (const entry of rec.data) pushItem(entry);
    }
  }

  return Array.from(new Set(candidates));
}

export async function fetchProviderModels(
  id: ProviderId,
  signal?: AbortSignal,
): Promise<FetchProviderModelsResponse> {
  const raw = await apiFetch<unknown>(
    `/api/v1/gateway/providers/${encodeURIComponent(id)}/models/fetch`,
    {
      method: 'POST',
      signal,
    },
  );
  const rec =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  return {
    ok: rec && typeof rec.ok === 'boolean' ? rec.ok : true,
    models: normalizeFetchedModelList(raw),
    resolved_url:
      rec && typeof rec.resolved_url === 'string' ? rec.resolved_url : null,
    latency_ms:
      rec && typeof rec.latency_ms === 'number' ? rec.latency_ms : null,
    error_code:
      rec && typeof rec.error_code === 'string' ? rec.error_code : null,
    message: rec && typeof rec.message === 'string' ? rec.message : null,
  };
}

export function fetchUsage(
  days?: number,
  signal?: AbortSignal,
): Promise<UsageSummary> {
  const qs = buildQuery({ days });
  return apiFetch<UsageSummary>(`/api/v1/usage${qs}`, {
    method: 'GET',
    signal,
  });
}

/* ==========================================================================
   HITL Approvals
   ========================================================================== */

export interface ListApprovalsParams {
  space_id?: SpaceId;
  status?: ApprovalStatus;
}

export function listApprovals(
  params?: ListApprovalsParams,
  signal?: AbortSignal,
): Promise<ApprovalSummary[]> {
  const qs = buildQuery({
    space_id: params?.space_id,
    status: params?.status,
  });
  return apiFetch<ApprovalSummary[]>(`/api/v1/approvals${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createApproval(
  body: CreateApprovalRequest,
  signal?: AbortSignal,
): Promise<ApprovalSummary> {
  return apiFetch<ApprovalSummary>('/api/v1/approvals', {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  });
}

export function getApproval(
  id: ApprovalId,
  signal?: AbortSignal,
): Promise<ApprovalSummary> {
  return apiFetch<ApprovalSummary>(
    `/api/v1/approvals/${encodeURIComponent(id)}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function decideApproval(
  id: ApprovalId,
  body: DecideApprovalRequest,
  signal?: AbortSignal,
): Promise<ApprovalSummary> {
  return apiFetch<ApprovalSummary>(
    `/api/v1/approvals/${encodeURIComponent(id)}/decide`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    },
  );
}

/* ==========================================================================
   Audit & System Settings
   ========================================================================== */

export interface ListAuditLogsParams {
  limit?: number;
  offset?: number;
}

export function listAuditLogs(
  params?: ListAuditLogsParams,
  signal?: AbortSignal,
): Promise<AuditLogEntry[]> {
  const qs = buildQuery({
    limit: params?.limit,
    offset: params?.offset,
  });
  return apiFetch<AuditLogEntry[]>(`/api/v1/audit${qs}`, {
    method: 'GET',
    signal,
  });
}

export function fetchSettings(
  signal?: AbortSignal,
): Promise<SystemSettingsView> {
  return apiFetch<SystemSettingsView>('/api/v1/settings', {
    method: 'GET',
    signal,
  });
}

export function updateSettings(
  body: UpdateSystemSettingsRequest,
  signal?: AbortSignal,
): Promise<SystemSettingsView> {
  return apiFetch<SystemSettingsView>('/api/v1/settings', {
    method: 'PATCH',
    body: JSON.stringify(body),
    signal,
  });
}

/* ==========================================================================
   Chat Conversations & Messages
   ========================================================================== */

export interface ListConversationsParams {
  space_id?: SpaceId;
  q?: string;
}

export function listConversations(
  params?: ListConversationsParams,
  signal?: AbortSignal,
): Promise<ConversationSummary[]> {
  const qs = buildQuery({
    space_id: params?.space_id,
    q: params?.q,
  });
  return apiFetch<ConversationSummary[]>(`/api/v1/conversations${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createConversation(
  body: CreateConversationRequest,
  signal?: AbortSignal,
): Promise<ConversationSummary> {
  return apiFetch<ConversationSummary>('/api/v1/conversations', {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  });
}

export function getConversation(
  id: ConversationId,
  signal?: AbortSignal,
): Promise<ConversationSummary> {
  return apiFetch<ConversationSummary>(
    `/api/v1/conversations/${encodeURIComponent(id)}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function updateConversation(
  id: ConversationId,
  body: UpdateConversationRequest,
  signal?: AbortSignal,
): Promise<ConversationSummary> {
  return apiFetch<ConversationSummary>(
    `/api/v1/conversations/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal,
    },
  );
}

export function deleteConversation(
  id: ConversationId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/conversations/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export interface ListMessagesParams {
  limit?: number;
  before?: string;
}

export function listMessages(
  conversationId: ConversationId,
  params?: ListMessagesParams,
  signal?: AbortSignal,
): Promise<MessageView[]> {
  const qs = buildQuery({
    limit: params?.limit,
    before: params?.before,
  });
  return apiFetch<MessageView[]>(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function stopConversationStream(
  conversationId: ConversationId,
  signal?: AbortSignal,
): Promise<StopStreamResponse> {
  return apiFetch<StopStreamResponse>(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/stop`,
    {
      method: 'POST',
      signal,
    },
  );
}

/* ==========================================================================
   Continuous Updater
   ========================================================================== */

export function checkUpdates(
  signal?: AbortSignal,
): Promise<UpdateCheckResponse> {
  return apiFetch<UpdateCheckResponse>('/api/v1/updater/check', {
    method: 'GET',
    signal,
  });
}

export function listUpdateReleases(
  limit?: number,
  signal?: AbortSignal,
): Promise<SignedReleaseManifest[]> {
  const qs = buildQuery({ limit });
  return apiFetch<SignedReleaseManifest[]>(`/api/v1/updater/releases${qs}`, {
    method: 'GET',
    signal,
  });
}

export function listUpdateJobs(
  limit?: number,
  signal?: AbortSignal,
): Promise<UpdateJobSummary[]> {
  const qs = buildQuery({ limit });
  return apiFetch<UpdateJobSummary[]>(`/api/v1/updater/jobs${qs}`, {
    method: 'GET',
    signal,
  });
}

/* ==========================================================================
   Knowledge Base & Files
   ========================================================================== */

export function listKbFolders(
  spaceId?: SpaceId,
  signal?: AbortSignal,
): Promise<FolderSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<FolderSummary[]>(`/api/v1/kb/folders${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createKbFolder(
  req: CreateFolderRequest,
  signal?: AbortSignal,
): Promise<FolderSummary> {
  return apiFetch<FolderSummary>('/api/v1/kb/folders', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateKbFolder(
  id: FolderId,
  req: UpdateFolderRequest,
  signal?: AbortSignal,
): Promise<FolderSummary> {
  return apiFetch<FolderSummary>(`/api/v1/kb/folders/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(req),
    signal,
  });
}

export function deleteKbFolder(
  id: FolderId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/kb/folders/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function listKbDocuments(
  spaceId?: SpaceId,
  folderId?: FolderId,
  signal?: AbortSignal,
): Promise<DocumentSummary[]> {
  const qs = buildQuery({ space_id: spaceId, folder_id: folderId });
  return apiFetch<DocumentSummary[]>(`/api/v1/kb/documents${qs}`, {
    method: 'GET',
    signal,
  });
}

export function getKbDocument(
  id: DocumentId,
  signal?: AbortSignal,
): Promise<DocumentDetail> {
  return apiFetch<DocumentDetail>(`/api/v1/kb/documents/${encodeURIComponent(id)}`, {
    method: 'GET',
    signal,
  });
}

export function createKbDocument(
  req: CreateDocumentRequest,
  signal?: AbortSignal,
): Promise<DocumentDetail> {
  return apiFetch<DocumentDetail>('/api/v1/kb/documents', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateKbDocument(
  id: DocumentId,
  req: UpdateDocumentRequest,
  signal?: AbortSignal,
): Promise<DocumentDetail> {
  return apiFetch<DocumentDetail>(`/api/v1/kb/documents/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(req),
    signal,
  });
}

export function deleteKbDocument(
  id: DocumentId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/kb/documents/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function uploadKbFile(
  spaceId: SpaceId,
  file: File,
  folderId?: FolderId,
  signal?: AbortSignal,
): Promise<DocumentDetail> {
  const formData = new FormData();
  formData.append('space_id', spaceId);
  if (folderId) {
    formData.append('folder_id', folderId);
  }
  formData.append('file', file);
  return apiFetch<DocumentDetail>('/api/v1/kb/upload', {
    method: 'POST',
    body: formData,
    signal,
  });
}

export async function downloadKbDocument(
  id: DocumentId,
  filename: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await apiFetchRaw(
    `/api/v1/kb/documents/${encodeURIComponent(id)}/download`,
    {
      method: 'GET',
      signal,
    },
  );
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename || 'document';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

export function searchKb(
  q: string,
  spaceId?: SpaceId,
  limit?: number,
  signal?: AbortSignal,
): Promise<KbSearchHit[]> {
  const qs = buildQuery({ q, space_id: spaceId, limit });
  return apiFetch<KbSearchHit[]>(`/api/v1/kb/search${qs}`, {
    method: 'GET',
    signal,
  });
}

/* ==========================================================================
   Structured Multi-Dimensional Tables
   ========================================================================== */

export function listTables(
  spaceId?: SpaceId,
  signal?: AbortSignal,
): Promise<TableSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<TableSummary[]>(`/api/v1/tables${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createTable(
  req: CreateTableRequest,
  signal?: AbortSignal,
): Promise<TableDetail> {
  return apiFetch<TableDetail>('/api/v1/tables', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function getTable(
  id: TableId,
  signal?: AbortSignal,
): Promise<TableDetail> {
  return apiFetch<TableDetail>(`/api/v1/tables/${encodeURIComponent(id)}`, {
    method: 'GET',
    signal,
  });
}

export function updateTable(
  id: TableId,
  req: UpdateTableRequest,
  signal?: AbortSignal,
): Promise<TableSummary> {
  return apiFetch<TableSummary>(`/api/v1/tables/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(req),
    signal,
  });
}

export function deleteTable(
  id: TableId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/tables/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function createTableField(
  tableId: TableId,
  req: CreateFieldRequest,
  signal?: AbortSignal,
): Promise<TableFieldView> {
  return apiFetch<TableFieldView>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/fields`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function updateTableField(
  tableId: TableId,
  fieldId: FieldId,
  req: UpdateFieldRequest,
  signal?: AbortSignal,
): Promise<TableFieldView> {
  return apiFetch<TableFieldView>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteTableField(
  tableId: TableId,
  fieldId: FieldId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export function queryTableRecords(
  tableId: TableId,
  params?: QueryRecordsParams,
  signal?: AbortSignal,
): Promise<QueryRecordsResponse> {
  const qs = buildQuery({
    q: params?.q,
    filter_field: params?.filter_field,
    filter_value: params?.filter_value,
    sort_field: params?.sort_field,
    sort_dir: params?.sort_dir,
    limit: params?.limit,
    offset: params?.offset,
  });
  return apiFetch<QueryRecordsResponse>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function createTableRecord(
  tableId: TableId,
  req: CreateRecordRequest,
  signal?: AbortSignal,
): Promise<TableRecordView> {
  return apiFetch<TableRecordView>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function updateTableRecord(
  tableId: TableId,
  recordId: RecordId,
  req: UpdateRecordRequest,
  signal?: AbortSignal,
): Promise<TableRecordView> {
  return apiFetch<TableRecordView>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteTableRecord(
  tableId: TableId,
  recordId: RecordId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export function importTableRecords(
  tableId: TableId,
  req: BulkImportRecordsRequest,
  signal?: AbortSignal,
): Promise<BulkImportRecordsResponse> {
  return apiFetch<BulkImportRecordsResponse>(
    `/api/v1/tables/${encodeURIComponent(tableId)}/records/import`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export async function exportTableCsv(
  tableId: TableId,
  filename: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await apiFetchRaw(
    `/api/v1/tables/${encodeURIComponent(tableId)}/export.csv`,
    {
      method: 'GET',
      signal,
    },
  );
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    const safeName = filename.trim() || 'table';
    link.download = safeName.toLowerCase().endsWith('.csv')
      ? safeName
      : `${safeName}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

/* ==========================================================================
   Extensions: Agent Tools & Unified Global Search
   ========================================================================== */

export function listTools(signal?: AbortSignal): Promise<ToolDescriptor[]> {
  return apiFetch<ToolDescriptor[]>('/api/v1/tools', {
    method: 'GET',
    signal,
  });
}

export function globalSearch(
  q: string,
  spaceId?: SpaceId,
  limit?: number,
  signal?: AbortSignal,
): Promise<GlobalSearchResponse> {
  const qs = buildQuery({ q, space_id: spaceId, limit });
  return apiFetch<GlobalSearchResponse>(`/api/v1/search${qs}`, {
    method: 'GET',
    signal,
  });
}
