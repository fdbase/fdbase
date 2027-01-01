/**
 * Typed HTTP + SSE client aligned 1:1 with the real FDBase Rust server OpenAPI 3.1 contract
 * (`/api/v1/kb/folders`, `/api/v1/kb/documents`, `/api/v1/kb/upload`, `/api/v1/tables`,
 * `/api/v1/spaces/{id}/memory`, `/api/v1/conversations`, `/api/v1/approvals`, `/api/v1/search`).
 */
import {
  normalizeServerCanvasRecord,
  normalizeServerResolvedWidget,
  toServerCanvasLayout,
} from "./canvasWireAdapter";
import { nativeBridge } from "./native";
import { t } from "./i18n";
import type {
  ApprovalItem,
  BootstrapPayload,
  BotPluginBinding,
  BotPluginBindingInput,
  BotSummary,
  BotTeamTask,
  BotThreadMessage,
  BotThreadSummary,
  BotTriggerDto,
  BotTriggerRunDto,
  CalendarEventSummary,
  CalendarSummary,
  CanvasLayout,
  CanvasRecord,
  CanvasResolveResponse,
  CanvasSourcesResponse,
  ChatMessage,
  ChatMessageAttachment,
  ChatStreamEvent,
  CloneProviderRequest,
  ConversationItem,
  CreateBotRequest,
  CreateBotTeamTaskRequest,
  CreateBotThreadRequest,
  CreateBotTriggerRequest,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  CreateMcpServerRequest,
  CreateMeetingActionItemRequest,
  CreateMeetingRequest,
  CreateProviderRequest,
  CreateSkillRequest,
  CreateWorkspaceNodeRequest,
  FetchProviderModelsRequest,
  FetchProviderModelsResponse,
  FindFreeSlotsResponse,
  FitoutInstallSummary,
  FreeBusyResponse,
  GatewayModelItem,
  GatewayModelsResponse,
  GenerateMeetingMinutesRequest,
  GenerateMeetingMinutesResponse,
  ImportFitoutRequest,
  ImportIcsRequest,
  ImportIcsResponse,
  InvokeMcpToolRequest,
  KbNode,
  McpDiscoveredTool,
  McpServerSummary,
  McpSyncResponse,
  McpToolCallResponse,
  MeetingActionItemSummary,
  MeetingDetail,
  MeetingStatus,
  MeetingSummary,
  MeetingTranscriptSegmentDto,
  MemoryAuthorKind,
  MemoryConflictBody,
  MemoryDreamRun,
  MemoryDriverKind,
  MemoryDriverStatus,
  MemoryEntry,
  MemoryGovernanceState,
  MemoryImportReport,
  MemoryKind,
  MemoryMetricsSummary,
  MemoryProviderConfig,
  MemoryRecallHit,
  MemoryRecallResult,
  MemoryTier,
  MemoryVersionView,
  PluginItem,
  PostBotThreadMessageResponse,
  ProviderSummary,
  ProviderTestResponse,
  ReasoningEffortLevel,
  RecordMarkdownProjection,
  RegenerateMessageRequest,
  RenameMeetingSpeakerRequest,
  ReorderWorkspaceNodeItem,
  RunBotTriggerRequest,
  RunBotTriggerResponse,
  SearchHit,
  SkillScanReport,
  SkillSummary,
  SpaceItem,
  SystemEvent,
  SystemSettingsView,
  TableAggregateRequest,
  TableAggregateResponse,
  TableField,
  TableFieldType,
  TableObsidianExportResponse,
  TableRecord,
  TableSavedView,
  TableSchema,
  TestProviderRequest,
  UnifiedExtensionCatalogResponse,
  UnifiedExtensionEntry,
  UpdateBotRequest,
  UpdateBotTriggerRequest,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
  UpdateMcpServerRequest,
  UpdateMeetingActionItemRequest,
  UpdateMeetingRequest,
  UpdateMemoryProviderConfigRequest,
  UpdateProviderRequest,
  UpdateSkillRequest,
  UpdateSystemSettingsRequest,
  UpdateWorkspaceNodeRequest,
  UpsertMeetingSegmentsRequest,
  UsageSummary,
  WorkspaceNode,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly data?: unknown;
  constructor(status: number, message: string, code?: string, data?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export class MemoryConflictError extends ApiError {
  readonly conflict: MemoryConflictBody;
  constructor(conflict: MemoryConflictBody) {
    super(409, conflict.error || "Version conflict", "MEMORY_CONFLICT", conflict);
    this.conflict = conflict;
  }
}

export const SSE_DROP_GRACE_MS = 5000;
export const SSE_INITIAL_GRACE_MS = 1000;

export type SseConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline"
  | "unauthorized";

export interface SubscribeSystemEventsOptions {
  initialRev?: number;
  initialBootId?: string | null;
  dropGraceMs?: number;
  initialGraceMs?: number;
  onRev?: (rev: number) => void;
  onBootId?: (bootId: string) => void;
  onConnectionStateChange?: (state: SseConnectionState) => void;
  onStateChange?: (state: {
    status: "connecting" | "connected" | "reconnecting" | "offline";
    consecutiveFailures: number;
    lastError?: string | null;
  }) => void;
  onError?: () => void;
}

export interface ApiClientConfig {
  getOrigin: () => string;
  getToken: () => string | null;
  onUnauthorized?: () => void;
}

let clientConfig: ApiClientConfig = {
  getOrigin: () => "http://127.0.0.1:8787",
  getToken: () => null,
};

export function configureApiClient(cfg: ApiClientConfig): void {
  clientConfig = cfg;
}

export function getApiOrigin(): string {
  return clientConfig.getOrigin().replace(/\/$/, "");
}

function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += alphabet[(triple >> 18) & 0x3f];
    out += alphabet[(triple >> 12) & 0x3f];
    out += i + 1 < len ? alphabet[(triple >> 6) & 0x3f] : "=";
    out += i + 2 < len ? alphabet[triple & 0x3f] : "=";
  }
  return out;
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const starMatch = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      return decodeURIComponent(starMatch[1].trim());
    } catch {
      return starMatch[1].trim();
    }
  }
  const plainMatch = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plainMatch?.[1]?.trim() ?? null;
}

export interface DownloadedKbFile {
  bytes: Uint8Array;
  base64: string;
  mimeType: string;
  filename: string | null;
  dataUrl: string;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  opts?: { signal?: AbortSignal; headers?: Record<string, string>; rawBody?: BodyInit },
): Promise<T> {
  const origin = getApiOrigin();
  const token = clientConfig.getToken();
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(body !== undefined && !opts?.rawBody ? { "Content-Type": "application/json" } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(opts?.headers ?? {}),
  };

  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: opts?.rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
    signal: opts?.signal,
  });

  if (res.status === 401) {
    clientConfig.onUnauthorized?.();
    throw new ApiError(401, t("common.sessionExpired"), "UNAUTHORIZED");
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let code: string | undefined;
    let errData: unknown;
    try {
      const errJson = (await res.json()) as { error?: string; message?: string; code?: string };
      errData = errJson;
      msg = errJson.message ?? errJson.error ?? msg;
      code = errJson.code;
    } catch {
      // keep status text
    }
    throw new ApiError(res.status, msg, code, errData);
  }
  if (res.status === 204) return undefined as unknown as T;
  return (await res.json()) as T;
}

async function requestText(
  method: string,
  path: string,
  opts?: { signal?: AbortSignal; accept?: string },
): Promise<string> {
  const origin = getApiOrigin();
  const token = clientConfig.getToken();
  const headers: Record<string, string> = {
    Accept: opts?.accept ?? "text/plain",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    signal: opts?.signal,
  });

  if (res.status === 401) {
    clientConfig.onUnauthorized?.();
    throw new ApiError(401, t("common.sessionExpired"), "UNAUTHORIZED");
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const errJson = (await res.json()) as { error?: string; message?: string };
      msg = errJson.message ?? errJson.error ?? msg;
    } catch {
      // keep status text
    }
    throw new ApiError(res.status, msg);
  }
  return await res.text();
}

/* ── Server DTO Normalizers ───────────────────────────────────────────── */

interface ServerFolder {
  id: string;
  space_id: string;
  parent_id?: string | null;
  name: string;
  created_at?: string;
  updated_at: string;
}

interface ServerDocument {
  id: string;
  space_id: string;
  folder_id?: string | null;
  title: string;
  kind?: "markdown" | "file" | string;
  mime_type?: string | null;
  size_bytes?: number | null;
  excerpt?: string;
  content_md?: string;
  version?: number;
  created_at?: string;
  updated_at: string;
}

interface ServerTableSummary {
  id: string;
  space_id: string;
  slug?: string;
  name: string;
  description?: string | null;
  views?: unknown[];
  views_json?: unknown;
  record_count?: number;
  field_count?: number;
  updated_at: string;
}

interface ServerTableField {
  id: string;
  key: string;
  name: string;
  field_type: string;
  required?: boolean;
  options_json?: Record<string, unknown>;
  width_px?: number;
}

interface ServerTableDetail {
  table: ServerTableSummary;
  fields: ServerTableField[];
}

interface ServerTableRecord {
  id: string;
  table_id: string;
  data?: Record<string, unknown>;
  cells?: Record<string, unknown>;
  body_markdown?: string;
  created_at?: string;
  updated_at: string;
}

interface ServerMemoryEntry {
  id: string;
  space_id: string;
  provider_id?: string;
  strategy_skill_slug?: string;
  kind?: string;
  category?: string;
  tier?: string;
  topic_path?: string;
  summary_line?: string;
  content_fingerprint?: string;
  version_rev?: number;
  token_estimate?: number;
  redaction_count?: number;
  author_kind?: string;
  content: string;
  source_uri?: string | null;
  source_label?: string | null;
  tags?: string[];
  pinned?: boolean;
  stale?: boolean;
  stale_reason?: string | null;
  created_at?: string;
  updated_at: string;
}

function mapFolderToKbNode(folder: ServerFolder): KbNode {
  return {
    id: folder.id,
    space_id: folder.space_id,
    parent_id: folder.parent_id ?? null,
    title: folder.name,
    kind: "folder",
    created_at: folder.created_at,
    updated_at: folder.updated_at,
  };
}

function mapDocToKbNode(doc: ServerDocument): KbNode {
  const isFile = doc.kind === "file" || (doc.mime_type != null && doc.mime_type !== "text/markdown" && doc.kind !== "markdown");
  return {
    id: doc.id,
    space_id: doc.space_id,
    parent_id: doc.folder_id ?? null,
    folder_id: doc.folder_id ?? null,
    title: doc.title,
    kind: isFile ? "file" : "page",
    content_markdown: doc.content_md,
    excerpt: doc.excerpt,
    mime_type: doc.mime_type ?? null,
    size_bytes: doc.size_bytes ?? null,
    version: doc.version,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
  };
}

function toServerFieldType(raw: string): Exclude<TableFieldType, "relation"> {
  switch (raw) {
    case "number":
    case "boolean":
    case "date":
    case "select":
    case "multi_select":
    case "url":
    case "email":
      return raw;
    case "checkbox":
      return "boolean";
    case "person":
    case "relation":
      return "text";
    default:
      return "text";
  }
}

function mapFieldType(raw: string, optionsJson?: Record<string, unknown>): TableFieldType {
  if (
    raw === "relation" ||
    optionsJson?.semantic_type === "relation" ||
    optionsJson?.kind === "relation"
  ) {
    return "relation";
  }
  return toServerFieldType(raw);
}

function mapServerField(f: ServerTableField): TableField {
  const rawOpts = f.options_json?.options;
  const options = Array.isArray(rawOpts)
    ? rawOpts.map((o) => (typeof o === "string" ? o : String((o as { label?: string; value?: string })?.label ?? o)))
    : undefined;
  const relationTarget =
    typeof f.options_json?.relation_target === "string"
      ? f.options_json.relation_target
      : typeof f.options_json?.target_table_id === "string"
        ? f.options_json.target_table_id
        : null;
  return {
    id: f.id,
    key: f.key,
    name: f.name,
    type: mapFieldType(f.field_type, f.options_json),
    width: f.width_px || 150,
    required: f.required,
    options,
    relation_target: relationTarget,
  };
}

type MappedTableViewMode = TableSavedView["viewMode"] | "dashboard";

interface ExtendedMappedTableSavedView extends Omit<TableSavedView, "viewMode"> {
  viewMode: MappedTableViewMode;
  kind?: MappedTableViewMode;
  filter_group?: Record<string, unknown> | null;
  filterGroup?: Record<string, unknown> | null;
  sorts?: Array<{ field: string; dir: "asc" | "desc" }>;
  group_by?: { field: string; collapsed_groups?: string[] } | string | null;
  groupBy?: { field: string; collapsed_groups?: string[] } | string | null;
  frozen_columns?: string[];
  hidden_columns?: string[];
  dashboard?: Record<string, unknown>;
}

function normalizeTableViewMode(raw: unknown): MappedTableViewMode {
  if (
    raw === "grid" ||
    raw === "kanban" ||
    raw === "gallery" ||
    raw === "calendar" ||
    raw === "dashboard"
  ) {
    return raw;
  }
  return "grid";
}

function normalizeSavedSorts(raw: unknown): Array<{ field: string; dir: "asc" | "desc" }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ field: string; dir: "asc" | "desc" }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const field = typeof rec.field === "string" ? rec.field.trim() : "";
    if (!field) continue;
    const rawDir = typeof rec.dir === "string" ? rec.dir.toLowerCase() : "asc";
    const dir: "asc" | "desc" =
      rawDir === "desc" || rawDir === "descending" ? "desc" : "asc";
    out.push({ field, dir });
  }
  return out;
}

function normalizeSavedGroupBy(
  raw: unknown,
): { field: string; collapsed_groups: string[] } | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? { field: trimmed, collapsed_groups: [] } : null;
  }
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const field = typeof rec.field === "string" ? rec.field.trim() : "";
    if (!field) return null;
    const rawCollapsed = rec.collapsed_groups ?? rec.collapsedGroups;
    const collapsed_groups = Array.isArray(rawCollapsed)
      ? rawCollapsed.filter((g): g is string => typeof g === "string")
      : [];
    return { field, collapsed_groups };
  }
  return undefined;
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is string => typeof item === "string");
}

function mapServerSavedViews(summary: ServerTableSummary): TableSavedView[] | undefined {
  const source = Array.isArray(summary.views_json)
    ? summary.views_json
    : Array.isArray(summary.views)
      ? summary.views
      : null;
  if (!source) return undefined;
  const out: ExtendedMappedTableSavedView[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const raw = source[i];
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!name) continue;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id : `sv-${i}`;
    const viewMode = normalizeTableViewMode(obj.viewMode ?? obj.kind);
    const filterField =
      typeof obj.filterField === "string"
        ? obj.filterField
        : typeof obj.filter_field === "string"
          ? obj.filter_field
          : "__all__";
    const filterValue =
      typeof obj.filterValue === "string"
        ? obj.filterValue
        : typeof obj.filter_value === "string"
          ? obj.filter_value
          : "";
    const searchQuery = typeof obj.searchQuery === "string" ? obj.searchQuery : "";
    const sortKey =
      typeof obj.sortKey === "string"
        ? obj.sortKey
        : typeof obj.sort_field === "string"
          ? obj.sort_field
          : null;
    const rawDir = obj.sortDirection ?? obj.sort_dir;
    const sortDirection: TableSavedView["sortDirection"] =
      rawDir === "ascending" || rawDir === "asc"
        ? "ascending"
        : rawDir === "descending" || rawDir === "desc"
          ? "descending"
          : null;

    const rawFilterGroup = obj.filter_group ?? obj.filterGroup;
    const filter_group =
      rawFilterGroup && typeof rawFilterGroup === "object"
        ? (rawFilterGroup as Record<string, unknown>)
        : rawFilterGroup === null
          ? null
          : undefined;
    const sorts = normalizeSavedSorts(obj.sorts);
    const group_by = normalizeSavedGroupBy(obj.group_by ?? obj.groupBy ?? obj.group_by_field);
    const frozen_columns = normalizeStringArray(obj.frozen_columns ?? obj.frozenColumns);
    const hidden_columns = normalizeStringArray(obj.hidden_columns ?? obj.hiddenColumns);
    const dashboard =
      obj.dashboard && typeof obj.dashboard === "object"
        ? (obj.dashboard as Record<string, unknown>)
        : undefined;

    const mapped: ExtendedMappedTableSavedView = {
      id,
      name,
      viewMode,
      kind: viewMode,
      filterField,
      filterValue,
      searchQuery,
      sortKey,
      sortDirection,
      ...(filter_group !== undefined ? { filter_group, filterGroup: filter_group } : {}),
      ...(sorts !== undefined ? { sorts } : {}),
      ...(group_by !== undefined ? { group_by, groupBy: group_by } : {}),
      ...(frozen_columns !== undefined ? { frozen_columns } : {}),
      ...(hidden_columns !== undefined ? { hidden_columns } : {}),
      ...(dashboard !== undefined ? { dashboard } : {}),
    };
    out.push(mapped);
  }
  return out as unknown as TableSavedView[];
}

function serializeSavedViewForServer(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  const viewMode = normalizeTableViewMode(obj.viewMode ?? obj.kind);
  const rawFilterGroup = obj.filter_group ?? obj.filterGroup;
  const filter_group =
    rawFilterGroup && typeof rawFilterGroup === "object" ? rawFilterGroup : undefined;
  const sorts = normalizeSavedSorts(obj.sorts);
  const group_by = normalizeSavedGroupBy(obj.group_by ?? obj.groupBy ?? obj.group_by_field);
  const frozen_columns = normalizeStringArray(obj.frozen_columns ?? obj.frozenColumns);
  const hidden_columns = normalizeStringArray(obj.hidden_columns ?? obj.hiddenColumns);

  const out: Record<string, unknown> = {
    ...obj,
    viewMode,
    kind: viewMode,
  };
  if (filter_group !== undefined) {
    out.filter_group = filter_group;
  } else {
    delete out.filter_group;
  }
  delete out.filterGroup;

  if (sorts !== undefined) {
    out.sorts = sorts;
  }
  if (group_by !== undefined && group_by !== null) {
    out.group_by = group_by;
  } else if (group_by === null) {
    delete out.group_by;
  }
  delete out.groupBy;

  if (frozen_columns !== undefined) {
    out.frozen_columns = frozen_columns;
  }
  if (hidden_columns !== undefined) {
    out.hidden_columns = hidden_columns;
  }
  return out;
}

function mapTableDetail(detail: ServerTableDetail): TableSchema {
  return {
    id: detail.table.id,
    space_id: detail.table.space_id,
    slug: detail.table.slug,
    name: detail.table.name,
    description: detail.table.description ?? null,
    fields: (detail.fields ?? []).map(mapServerField),
    views: mapServerSavedViews(detail.table),
    record_count: detail.table.record_count,
    field_count: detail.table.field_count,
    updated_at: detail.table.updated_at,
  };
}

function mapTableRecord(rec: ServerTableRecord): TableRecord {
  const raw = (rec.data ?? rec.cells ?? {}) as TableRecord["cells"];
  return {
    id: rec.id,
    table_id: rec.table_id,
    cells: raw,
    body_markdown: rec.body_markdown ?? "",
    created_at: rec.created_at,
    updated_at: rec.updated_at,
  };
}

function mapMemoryKindToCategory(kind?: string): MemoryEntry["category"] {
  switch (kind) {
    case "fact":
    case "preference":
    case "decision":
    case "procedure":
    case "episode":
      return kind;
    case "context":
    default:
      return "episode";
  }
}

function mapCategoryToMemoryKind(
  cat?: MemoryEntry["category"] | "context",
): "fact" | "preference" | "decision" | "procedure" | "episode" {
  switch (cat) {
    case "fact":
    case "preference":
    case "decision":
    case "procedure":
    case "episode":
      return cat;
    case "context":
    default:
      return "episode";
  }
}

function normalizeMemoryTier(raw?: string): MemoryTier | undefined {
  if (raw === "hot_index" || raw === "cold_note") return raw;
  return undefined;
}

function normalizeMemoryAuthorKind(raw?: string): MemoryAuthorKind | undefined {
  switch (raw) {
    case "user":
    case "agent_hitl":
    case "dream":
    case "import":
    case "system":
      return raw;
    default:
      return undefined;
  }
}

function normalizeMemoryDriverKind(raw?: string): MemoryDriverKind | undefined {
  if (raw === "builtin.space" || raw === "mcp") return raw;
  return undefined;
}

function mapMemoryEntry(raw: ServerMemoryEntry): MemoryEntry {
  const tags = Array.isArray(raw.tags) ? raw.tags : [];
  const normalizedKind = mapMemoryKindToCategory(raw.kind ?? raw.category);
  return {
    id: raw.id,
    space_id: raw.space_id,
    category: normalizedKind,
    kind: normalizedKind,
    tier: normalizeMemoryTier(raw.tier),
    topic_path: typeof raw.topic_path === "string" ? raw.topic_path : undefined,
    summary_line: typeof raw.summary_line === "string" ? raw.summary_line : undefined,
    version_rev: typeof raw.version_rev === "number" ? raw.version_rev : undefined,
    token_estimate: typeof raw.token_estimate === "number" ? raw.token_estimate : undefined,
    redaction_count: typeof raw.redaction_count === "number" ? raw.redaction_count : undefined,
    provider_id: typeof raw.provider_id === "string" ? raw.provider_id : undefined,
    strategy_skill_slug: typeof raw.strategy_skill_slug === "string" ? raw.strategy_skill_slug : undefined,
    content_fingerprint: typeof raw.content_fingerprint === "string" ? raw.content_fingerprint : undefined,
    author_kind: normalizeMemoryAuthorKind(raw.author_kind),
    content: raw.content,
    pinned: raw.pinned ?? tags.includes("pinned"),
    source: raw.source_label ?? raw.source_uri ?? null,
    source_uri: raw.source_uri ?? null,
    source_label: raw.source_label ?? null,
    tags,
    stale: Boolean(raw.stale),
    stale_reason: raw.stale_reason ?? null,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
  };
}

/* ── SSE Stream Parser ────────────────────────────────────────────────── */

async function consumeSse(
  response: Response,
  onData: (eventType: string, data: string, id?: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";
  let currentId: string | undefined;
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length > 0) {
      onData(currentEvent, dataLines.join("\n"), currentId);
      dataLines = [];
      currentEvent = "message";
    }
  };

  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          flush();
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("id:")) {
          currentId = line.slice(3).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    flush();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export const apiClient = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>("GET", path, undefined, { signal }),
  post: <T>(path: string, body?: unknown, signal?: AbortSignal) => request<T>("POST", path, body, { signal }),
  patch: <T>(path: string, body?: unknown, signal?: AbortSignal) => request<T>("PATCH", path, body, { signal }),
  put: <T>(path: string, body?: unknown, signal?: AbortSignal) => request<T>("PUT", path, body, { signal }),
  del: <T>(path: string, signal?: AbortSignal) => request<T>("DELETE", path, undefined, { signal }),

  /* ── Shell, Spaces & Auth ─────────────────────────────────────────── */
  getMe: () => request<{ user: Record<string, unknown>; org?: { id: string; name: string } | null }>("GET", "/api/v1/auth/me"),

  getBootstrap: async (): Promise<BootstrapPayload> => {
    try {
      const raw = await request<Record<string, unknown>>("GET", "/api/v1/shell/bootstrap");
      const rawUser = (raw.user ?? {}) as Record<string, unknown>;
      const spacesList = (Array.isArray(raw.spaces) ? raw.spaces : []) as SpaceItem[];
      return {
        user: {
          id: String(rawUser.id ?? "local"),
          email: String(rawUser.email ?? ""),
          name: String(rawUser.display_name ?? rawUser.name ?? rawUser.email ?? "User"),
          avatar_url: (rawUser.avatar_url as string | null) ?? null,
          role: rawUser.role ? String(rawUser.role) : undefined,
        },
        org: (raw.org as BootstrapPayload["org"]) ?? null,
        spaces: spacesList,
        default_space_id: (raw.default_space_id as string | null) ?? spacesList[0]?.id ?? null,
        enabled_plugins: Array.isArray(raw.enabled_plugins) ? (raw.enabled_plugins as string[]) : undefined,
        server_version: raw.server_version ? String(raw.server_version) : undefined,
      };
    } catch {
      const [me, spacesList] = await Promise.all([
        request<{ user: Record<string, unknown>; org?: { id: string; name: string } | null }>("GET", "/api/v1/auth/me"),
        request<SpaceItem[]>("GET", "/api/v1/spaces"),
      ]);
      const rawUser = me.user ?? {};
      return {
        user: {
          id: String(rawUser.id ?? "local"),
          email: String(rawUser.email ?? ""),
          name: String(rawUser.display_name ?? rawUser.name ?? rawUser.email ?? "User"),
          avatar_url: (rawUser.avatar_url as string | null) ?? null,
          role: rawUser.role ? String(rawUser.role) : undefined,
        },
        org: me.org ?? null,
        spaces: Array.isArray(spacesList) ? spacesList : [],
        default_space_id: Array.isArray(spacesList) ? spacesList[0]?.id ?? null : null,
      };
    }
  },

  listSpaces: () => request<SpaceItem[]>("GET", "/api/v1/spaces"),

  createSpace: (body: { name: string; slug?: string; description?: string; accent_color?: string }) =>
    request<SpaceItem>("POST", "/api/v1/spaces", body),

  loginWithPassword: (email: string, password: string) =>
    request<{ token: string; user: Record<string, unknown> }>("POST", "/api/v1/auth/login", {
      email,
      password,
    }),

  redeemPairCode: (code: string) =>
    request<{ token: string; user: Record<string, unknown> }>("POST", "/api/v1/auth/pair-codes/redeem", {
      code,
    }),

  /* ── Search (`/api/v1/search`) ────────────────────────────────────── */
  search: async (q: string, spaceId?: string, signal?: AbortSignal): Promise<{ items: SearchHit[] }> => {
    const params = new URLSearchParams({ q });
    if (spaceId) params.set("space_id", spaceId);
    const res = await request<{ hits?: Record<string, unknown>[]; items?: SearchHit[] }>(
      "GET",
      `/api/v1/search?${params.toString()}`,
      undefined,
      { signal },
    );
    if (Array.isArray(res.items)) return { items: res.items };
    const mapped: SearchHit[] = (res.hits ?? []).map((h) => {
      const kindRaw = String(h.kind ?? "document");
      const kind: SearchHit["kind"] =
        kindRaw === "table" || kindRaw === "record"
          ? "table"
          : kindRaw === "conversation" || kindRaw === "message"
            ? "conversation"
            : kindRaw === "memory"
              ? "memory"
              : kindRaw === "file"
                ? "file"
                : "page";
      const route =
        kind === "table"
          ? "tables"
          : kind === "conversation"
            ? "agent"
            : kind === "memory"
              ? "memory"
              : kind === "file"
                ? "files"
                : "pages";
      const id = String(h.id ?? h.document_id ?? h.table_id ?? h.conversation_id ?? "");
      return {
        id,
        title: String(h.title ?? h.name ?? id),
        subtitle: h.excerpt ? String(h.excerpt) : undefined,
        kind,
        route,
        params:
          route === "pages"
            ? { pageId: id }
            : route === "tables"
              ? { tableId: id }
              : route === "agent"
                ? { conversationId: id }
                : {},
      };
    });
    return { items: mapped };
  },

  /* ── Unified Workspace Nodes (`/api/v1/spaces/{id}/workspace/nodes`) ─ */
  listWorkspaceNodes: async (spaceId: string): Promise<{ nodes: WorkspaceNode[] }> => {
    const raw = await request<WorkspaceNode[] | { nodes?: WorkspaceNode[] }>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/workspace/nodes`,
    );
    const nodes = Array.isArray(raw) ? raw : (raw.nodes ?? []);
    return { nodes };
  },

  createWorkspaceNode: (spaceId: string, body: CreateWorkspaceNodeRequest) =>
    request<WorkspaceNode>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/workspace/nodes`,
      body,
    ),

  updateWorkspaceNode: (nodeId: string, body: UpdateWorkspaceNodeRequest) =>
    request<WorkspaceNode>(
      "PATCH",
      `/api/v1/workspace/nodes/${encodeURIComponent(nodeId)}`,
      body,
    ),

  deleteWorkspaceNode: async (nodeId: string): Promise<{ deleted: boolean }> => {
    const res = await request<{ deleted?: boolean } | undefined>(
      "DELETE",
      `/api/v1/workspace/nodes/${encodeURIComponent(nodeId)}`,
    );
    return { deleted: res?.deleted ?? true };
  },

  reorderWorkspaceNodes: async (
    spaceId: string,
    items: ReorderWorkspaceNodeItem[],
  ): Promise<{ nodes: WorkspaceNode[] }> => {
    const raw = await request<WorkspaceNode[] | { nodes?: WorkspaceNode[] }>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/workspace/nodes/reorder`,
      { items },
    );
    const nodes = Array.isArray(raw) ? raw : (raw.nodes ?? []);
    return { nodes };
  },

  duplicateWorkspaceNode: (id: string): Promise<WorkspaceNode> =>
    request<WorkspaceNode>(
      "POST",
      `/api/v1/workspace/nodes/${encodeURIComponent(id)}/duplicate`,
    ),

  /* ── Knowledge Base (`/api/v1/kb/{folders,documents,upload,search}`) ─ */
  listKbFolders: (spaceId: string) =>
    request<ServerFolder[]>("GET", `/api/v1/kb/folders?space_id=${encodeURIComponent(spaceId)}`),

  createKbFolder: (spaceId: string, name: string, parentId?: string | null) =>
    request<ServerFolder>("POST", "/api/v1/kb/folders", {
      space_id: spaceId,
      name,
      ...(parentId ? { parent_id: parentId } : {}),
    }).then(mapFolderToKbNode),

  updateKbFolder: (folderId: string, body: { name?: string; parent_id?: string | null }) =>
    request<ServerFolder>("PATCH", `/api/v1/kb/folders/${encodeURIComponent(folderId)}`, body).then(
      mapFolderToKbNode,
    ),

  deleteKbFolder: (folderId: string) =>
    request<void>("DELETE", `/api/v1/kb/folders/${encodeURIComponent(folderId)}`),

  listKbDocuments: (spaceId: string, folderId?: string) => {
    const params = new URLSearchParams({ space_id: spaceId });
    if (folderId) params.set("folder_id", folderId);
    return request<ServerDocument[]>("GET", `/api/v1/kb/documents?${params.toString()}`).then((docs) =>
      docs.map(mapDocToKbNode),
    );
  },

  /** Fetches real folders + documents in parallel and returns a unified `KbNode[]` list. */
  listKbTree: async (spaceId: string): Promise<{ nodes: KbNode[] }> => {
    const [folders, docs] = await Promise.all([
      request<ServerFolder[]>("GET", `/api/v1/kb/folders?space_id=${encodeURIComponent(spaceId)}`).catch(() => []),
      request<ServerDocument[]>("GET", `/api/v1/kb/documents?space_id=${encodeURIComponent(spaceId)}`).catch(() => []),
    ]);
    return {
      nodes: [...folders.map(mapFolderToKbNode), ...docs.map(mapDocToKbNode)],
    };
  },

  getKbNode: (docId: string) =>
    request<ServerDocument>("GET", `/api/v1/kb/documents/${encodeURIComponent(docId)}`).then(mapDocToKbNode),

  createKbNode: (
    spaceId: string,
    body: { title: string; kind: KbNode["kind"]; parent_id?: string | null; content_markdown?: string },
  ) => {
    if (body.kind === "folder") {
      return request<ServerFolder>("POST", "/api/v1/kb/folders", {
        space_id: spaceId,
        name: body.title,
        ...(body.parent_id ? { parent_id: body.parent_id } : {}),
      }).then(mapFolderToKbNode);
    }
    return request<ServerDocument>("POST", "/api/v1/kb/documents", {
      space_id: spaceId,
      title: body.title,
      content_md: body.content_markdown ?? "",
      ...(body.parent_id ? { folder_id: body.parent_id } : {}),
    }).then(mapDocToKbNode);
  },

  saveKbPage: (docId: string, body: { title?: string; content_markdown?: string; folder_id?: string | null; pinned?: boolean }) =>
    request<ServerDocument>("PATCH", `/api/v1/kb/documents/${encodeURIComponent(docId)}`, {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.content_markdown !== undefined ? { content_md: body.content_markdown } : {}),
      ...(body.folder_id !== undefined ? { folder_id: body.folder_id } : {}),
    }).then(mapDocToKbNode),

  deleteKbNode: (id: string, kind: KbNode["kind"] = "page") =>
    kind === "folder"
      ? request<void>("DELETE", `/api/v1/kb/folders/${encodeURIComponent(id)}`)
      : request<void>("DELETE", `/api/v1/kb/documents/${encodeURIComponent(id)}`),

  uploadKbFile: (spaceId: string, file: File, folderId?: string | null) => {
    const form = new FormData();
    form.append("space_id", spaceId);
    if (folderId) form.append("folder_id", folderId);
    form.append("file", file);
    return request<ServerDocument>("POST", "/api/v1/kb/upload", undefined, { rawBody: form }).then(
      mapDocToKbNode,
    );
  },

  /** Uploads a real local file path picked via macOS `FileDialog.openFile()` via native `fdbase-native` multipart upload. */
  uploadKbLocalFile: async (
    spaceId: string,
    filePath: string,
    folderId?: string | null,
    opts?: { serverId?: string; filename?: string; mimeType?: string },
  ): Promise<KbNode> => {
    const raw = await nativeBridge.uploadLocalFile({
      baseUrl: getApiOrigin(),
      serverId: opts?.serverId,
      token: clientConfig.getToken() ?? undefined,
      spaceId,
      folderId: folderId ?? null,
      filePath,
      filename: opts?.filename,
      mimeType: opts?.mimeType,
    });
    return mapDocToKbNode(raw as unknown as ServerDocument);
  },

  listPageVersions: async (
    spaceId: string,
    pageId: string,
  ): Promise<
    {
      id: string;
      version_num: number;
      title: string;
      char_count: number;
      created_at: string;
      created_by?: string | null;
    }[]
  > => {
    const raw = await request<
      | { id: string; version_num: number; title: string; char_count: number; created_at: string; created_by?: string | null }[]
      | { versions?: { id: string; version_num: number; title: string; char_count: number; created_at: string; created_by?: string | null }[] }
    >(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/kb/pages/${encodeURIComponent(pageId)}/versions`,
    );
    return Array.isArray(raw) ? raw : (raw.versions ?? []);
  },

  getPageVersionDetail: (spaceId: string, pageId: string, versionId: string) =>
    request<{
      id: string;
      version_num: number;
      title: string;
      char_count: number;
      created_at: string;
      created_by?: string | null;
      content_md: string;
    }>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/kb/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(versionId)}`,
    ),

  restorePageVersion: (spaceId: string, pageId: string, versionId: string): Promise<void> =>
    request<void>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/kb/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(versionId)}/restore`,
      {},
    ),

  getKbDownloadUrl: (docId: string) =>
    `${getApiOrigin()}/api/v1/kb/documents/${encodeURIComponent(docId)}/download`,

  /** Authenticated binary download for a KB document (sends Bearer token, handles 401 cleanly). */
  downloadKbFile: async (docId: string, signal?: AbortSignal): Promise<DownloadedKbFile> => {
    const origin = getApiOrigin();
    const token = clientConfig.getToken();
    const res = await fetch(`${origin}/api/v1/kb/documents/${encodeURIComponent(docId)}/download`, {
      method: "GET",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal,
    });
    if (res.status === 401) {
      clientConfig.onUnauthorized?.();
      throw new ApiError(401, t("common.sessionExpired"), "UNAUTHORIZED");
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const errJson = (await res.json()) as { error?: string; message?: string };
        msg = errJson.message ?? errJson.error ?? msg;
      } catch {
        // keep status text
      }
      throw new ApiError(res.status, msg);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const rawMime = res.headers.get("content-type")?.split(";")[0]?.trim();
    const mimeType = rawMime && rawMime.length > 0 ? rawMime : "application/octet-stream";
    const filename = parseContentDispositionFilename(res.headers.get("content-disposition"));
    const base64 = bytesToBase64(bytes);
    return {
      bytes,
      base64,
      mimeType,
      filename,
      dataUrl: `data:${mimeType};base64,${base64}`,
    };
  },

  /** Authenticated data URL helper for KB image/file previews so `<Image>` never hits 401. */
  fetchKbFileDataUrl: async (
    docId: string,
    mimeTypeHint?: string,
    signal?: AbortSignal,
  ): Promise<string> => {
    const file = await apiClient.downloadKbFile(docId, signal);
    const effectiveMime =
      file.mimeType && file.mimeType !== "application/octet-stream"
        ? file.mimeType
        : (mimeTypeHint ?? file.mimeType);
    return `data:${effectiveMime};base64,${file.base64}`;
  },

  /** Authenticated UTF-8 text download helper for KB markdown/code files. */
  fetchKbFileText: async (docId: string, signal?: AbortSignal): Promise<string> => {
    const file = await apiClient.downloadKbFile(docId, signal);
    return new TextDecoder().decode(file.bytes);
  },

  /* ── Structured Tables (`/api/v1/tables/*`) ───────────────────────── */
  listTables: async (spaceId: string): Promise<{ tables: TableSchema[] }> => {
    const raw = await request<ServerTableSummary[] | { tables: ServerTableSummary[] }>(
      "GET",
      `/api/v1/tables?space_id=${encodeURIComponent(spaceId)}`,
    );
    const list = Array.isArray(raw) ? raw : raw.tables ?? [];
    const detailed = await Promise.all(
      list.map((t) =>
        request<ServerTableDetail>("GET", `/api/v1/tables/${encodeURIComponent(t.id)}`)
          .then(mapTableDetail)
          .catch(
            (): TableSchema => ({
              id: t.id,
              space_id: t.space_id,
              slug: t.slug,
              name: t.name,
              description: t.description ?? null,
              fields: [],
              views: mapServerSavedViews(t),
              record_count: t.record_count,
              field_count: t.field_count,
              updated_at: t.updated_at,
            }),
          ),
      ),
    );
    return { tables: detailed };
  },

  getTable: (tableId: string) =>
    request<ServerTableDetail>("GET", `/api/v1/tables/${encodeURIComponent(tableId)}`).then(mapTableDetail),

  createTable: (
    spaceId: string,
    body: {
      name: string;
      description?: string;
      fields?: {
        key: string;
        name: string;
        field_type: TableFieldType | "checkbox" | "person";
        options_json?: Record<string, unknown>;
      }[];
    },
  ) =>
    request<ServerTableDetail>("POST", "/api/v1/tables", {
      space_id: spaceId,
      name: body.name,
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.fields
        ? {
            fields: body.fields.map((f) => ({
              ...f,
              field_type: toServerFieldType(f.field_type),
              ...(f.field_type === "relation"
                ? {
                    options_json: {
                      ...(f.options_json ?? {}),
                      semantic_type: "relation",
                    },
                  }
                : {}),
            })),
          }
        : {}),
    }).then(mapTableDetail),

  updateTable: (tableId: string, body: { name?: string; description?: string }) =>
    request<ServerTableSummary>("PATCH", `/api/v1/tables/${encodeURIComponent(tableId)}`, body),

  saveTableViews: async (
    tableId: string,
    views: unknown[],
  ): Promise<{ table_id: string; views: unknown[] }> => {
    const serializedViews = views.map(serializeSavedViewForServer);
    const raw = await request<{ table_id?: string; views?: unknown[] } | unknown[]>(
      "PATCH",
      `/api/v1/tables/${encodeURIComponent(tableId)}/views`,
      { views: serializedViews },
    );
    if (Array.isArray(raw)) {
      return { table_id: tableId, views: raw };
    }
    return {
      table_id: raw?.table_id ?? tableId,
      views: Array.isArray(raw?.views) ? raw.views : serializedViews,
    };
  },

  deleteTable: (tableId: string) =>
    request<void>("DELETE", `/api/v1/tables/${encodeURIComponent(tableId)}`),

  createTableField: (
    tableId: string,
    body: {
      key: string;
      name: string;
      field_type: TableFieldType | "checkbox" | "person";
      required?: boolean;
      options_json?: Record<string, unknown>;
      width_px?: number;
    },
  ) =>
    request<ServerTableField>(
      "POST",
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields`,
      {
        ...body,
        field_type: toServerFieldType(body.field_type),
        ...(body.field_type === "relation"
          ? {
              options_json: {
                ...(body.options_json ?? {}),
                semantic_type: "relation",
              },
            }
          : {}),
      },
    ).then(mapServerField),

  updateTableField: (
    tableId: string,
    fieldId: string,
    body: {
      name?: string;
      field_type?: TableFieldType | "checkbox" | "person";
      required?: boolean;
      options_json?: Record<string, unknown>;
      width_px?: number;
    },
  ) =>
    request<ServerTableField>(
      "PATCH",
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
      {
        ...body,
        ...(body.field_type !== undefined
          ? { field_type: toServerFieldType(body.field_type) }
          : {}),
        ...(body.field_type === "relation"
          ? {
              options_json: {
                ...(body.options_json ?? {}),
                semantic_type: "relation",
              },
            }
          : {}),
      },
    ).then(mapServerField),

  deleteTableField: (tableId: string, fieldId: string) =>
    request<void>(
      "DELETE",
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
    ),

  listTableRecords: async (
    tableId: string,
    params?: { q?: string; filter_field?: string; filter_value?: string; sort_field?: string; sort_dir?: "asc" | "desc"; limit?: number; offset?: number },
  ): Promise<{ records: TableRecord[]; total: number }> => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set("q", params.q);
    if (params?.filter_field) qs.set("filter_field", params.filter_field);
    if (params?.filter_value) qs.set("filter_value", params.filter_value);
    if (params?.sort_field) qs.set("sort_field", params.sort_field);
    if (params?.sort_dir) qs.set("sort_dir", params.sort_dir);
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.offset) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await request<{ records?: ServerTableRecord[]; total?: number }>(
      "GET",
      `/api/v1/tables/${encodeURIComponent(tableId)}/records${suffix}`,
    );
    const records = (res.records ?? []).map(mapTableRecord);
    return { records, total: res.total ?? records.length };
  },

  createTableRecord: (tableId: string, body: { cells?: TableRecord["cells"]; data?: Record<string, unknown>; body_markdown?: string }) =>
    request<ServerTableRecord>("POST", `/api/v1/tables/${encodeURIComponent(tableId)}/records`, {
      data: body.data ?? body.cells ?? {},
      ...(body.body_markdown !== undefined ? { body_markdown: body.body_markdown } : {}),
    }).then(mapTableRecord),

  updateTableRecord: (
    tableId: string,
    recordId: string,
    body: { cells?: TableRecord["cells"]; data?: Record<string, unknown>; body_markdown?: string },
  ) =>
    request<ServerTableRecord>(
      "PATCH",
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
      {
        ...(body.data !== undefined || body.cells !== undefined ? { data: body.data ?? body.cells } : {}),
        ...(body.body_markdown !== undefined ? { body_markdown: body.body_markdown } : {}),
      },
    ).then(mapTableRecord),

  deleteTableRecord: (tableId: string, recordId: string) =>
    request<void>(
      "DELETE",
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    ),

  /** Lossless Obsidian Markdown + YAML Frontmatter export bundle for an entire table (OpenAPI). */
  exportTableObsidian: (tableId: string, signal?: AbortSignal) =>
    request<TableObsidianExportResponse>(
      "GET",
      `/api/v1/tables/${encodeURIComponent(tableId)}/export/obsidian`,
      undefined,
      { signal },
    ),

  /** Lossless Obsidian Markdown + YAML Frontmatter projection for a single table record (OpenAPI). */
  exportRecordMarkdown: (tableId: string, recordId: string, signal?: AbortSignal) =>
    request<RecordMarkdownProjection>(
      "GET",
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/markdown`,
      undefined,
      { signal },
    ),

  /* ── MemoryHub (`/api/v1/spaces/{id}/memory/*`) ───────────────────── */
  listMemory: async (
    spaceId: string,
    kind?: string,
    tier?: MemoryTier,
  ): Promise<{ entries: MemoryEntry[] }> => {
    const params = new URLSearchParams();
    if (kind) params.set("kind", kind);
    if (tier) params.set("tier", tier);
    const qs = params.toString() ? `?${params.toString()}` : "";
    const raw = await request<ServerMemoryEntry[] | { entries: ServerMemoryEntry[] }>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory${qs}`,
    );
    const list = Array.isArray(raw) ? raw : raw.entries ?? [];
    return { entries: list.map(mapMemoryEntry) };
  },

  recallMemory: async (
    spaceId: string,
    query: string,
    limit = 20,
    kind?: MemoryKind,
  ): Promise<MemoryRecallResult> => {
    const raw = await request<
      | ServerMemoryEntry[]
      | {
          hits?: { entry?: ServerMemoryEntry; score?: number; matched_via?: string }[];
          active_driver?: string;
          external_fallback_notice?: string | null;
        }
    >(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/recall`,
      { query, limit, ...(kind !== undefined ? { kind } : {}) },
    );
    if (Array.isArray(raw)) {
      const entries = raw.map(mapMemoryEntry);
      return {
        entries,
        hits: entries.map((entry) => ({ entry, score: 1, matched_via: "legacy" })),
      };
    }
    const hits: MemoryRecallHit[] = [];
    for (const h of raw.hits ?? []) {
      if (!h.entry) continue;
      hits.push({
        entry: mapMemoryEntry(h.entry),
        score: typeof h.score === "number" ? h.score : 0,
        matched_via: typeof h.matched_via === "string" ? h.matched_via : "",
      });
    }
    return {
      entries: hits.map((h) => h.entry),
      hits,
      active_driver: normalizeMemoryDriverKind(raw.active_driver),
      external_fallback_notice:
        raw.external_fallback_notice !== undefined ? raw.external_fallback_notice : null,
    };
  },

  getMemoryConfig: (spaceId: string): Promise<MemoryProviderConfig> =>
    request<MemoryProviderConfig>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/config`,
    ),

  updateMemoryConfig: (
    spaceId: string,
    body: UpdateMemoryProviderConfigRequest,
  ): Promise<MemoryProviderConfig> =>
    request<MemoryProviderConfig>(
      "PUT",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/config`,
      body,
    ),

  createMemory: (
    spaceId: string,
    body: {
      category?: MemoryEntry["category"] | "context";
      kind?: MemoryEntry["kind"];
      tier?: MemoryTier;
      topic_path?: string;
      summary_line?: string;
      author_kind?: MemoryAuthorKind;
      content: string;
      pinned?: boolean;
      source_uri?: string;
      source_label?: string;
      tags?: string[];
    },
  ) => {
    const rawUri = body.source_uri?.trim() ?? "";
    const isValidFdbUri = /^fdb:\/\/[^/]+\/[^/]+\/[^/]+/i.test(rawUri);
    const isValidExternalUri = /^(mcp|https?|external):\/\/\S+/i.test(rawUri);
    const hasValidUri = isValidFdbUri || isValidExternalUri;
    const sourceUri = hasValidUri ? rawUri : `fdb://${spaceId}/manual/${Date.now()}`;
    const sourceLabel =
      body.source_label?.trim() ||
      (!hasValidUri && rawUri && !rawUri.startsWith("fdb://") ? rawUri : t("common.manualEntry"));
    return request<ServerMemoryEntry>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/ingest`,
      {
        kind: body.kind ?? mapCategoryToMemoryKind(body.category),
        content: body.content,
        source_uri: sourceUri,
        source_label: sourceLabel,
        tags: body.tags ?? (body.pinned ? ["pinned"] : []),
        ...(body.tier !== undefined ? { tier: body.tier } : {}),
        ...(body.topic_path !== undefined ? { topic_path: body.topic_path } : {}),
        ...(body.summary_line !== undefined ? { summary_line: body.summary_line } : {}),
        ...(body.author_kind !== undefined ? { author_kind: body.author_kind } : {}),
      },
    ).then(mapMemoryEntry);
  },

  updateMemory: async (
    spaceId: string,
    entryId: string,
    body: Omit<
      Partial<Pick<MemoryEntry, "content" | "category" | "kind" | "pinned" | "tags" | "tier" | "topic_path" | "summary_line">>,
      "category"
    > & {
      category?: MemoryEntry["category"] | "context";
      expected_rev?: number;
    },
  ): Promise<MemoryEntry> => {
    let nextTags = body.tags !== undefined ? [...body.tags] : undefined;
    if (body.pinned !== undefined) {
      const base = (nextTags ?? []).filter((tag) => tag !== "pinned");
      nextTags = body.pinned ? [...base, "pinned"] : base;
    }
    try {
      const updated = await request<ServerMemoryEntry>(
        "PATCH",
        `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/${encodeURIComponent(entryId)}`,
        {
          ...(body.content !== undefined ? { content: body.content } : {}),
          ...(body.kind !== undefined || body.category !== undefined
            ? { kind: body.kind ?? mapCategoryToMemoryKind(body.category) }
            : {}),
          ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
          ...(nextTags !== undefined ? { tags: nextTags } : {}),
          ...(body.tier !== undefined ? { tier: body.tier } : {}),
          ...(body.topic_path !== undefined ? { topic_path: body.topic_path } : {}),
          ...(body.summary_line !== undefined ? { summary_line: body.summary_line } : {}),
          ...(body.expected_rev !== undefined ? { expected_rev: body.expected_rev } : {}),
        },
      );
      return mapMemoryEntry(updated);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data && typeof err.data === "object") {
        const raw = err.data as {
          error?: string;
          expected_rev?: number;
          current_rev?: number;
          latest?: ServerMemoryEntry;
        };
        if (raw.latest && typeof raw.latest === "object") {
          const latest = mapMemoryEntry(raw.latest);
          throw new MemoryConflictError({
            error: typeof raw.error === "string" ? raw.error : err.message,
            expected_rev: typeof raw.expected_rev === "number" ? raw.expected_rev : (body.expected_rev ?? 0),
            current_rev: typeof raw.current_rev === "number" ? raw.current_rev : (latest.version_rev ?? 0),
            latest,
          });
        }
      }
      throw err;
    }
  },

  listMemoryVersions: async (
    spaceId: string,
    entryId: string,
    limit?: number,
  ): Promise<MemoryVersionView[]> => {
    const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    const raw = await request<MemoryVersionView[] | { versions?: MemoryVersionView[] }>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/${encodeURIComponent(entryId)}/versions${qs}`,
    );
    return Array.isArray(raw) ? raw : (raw.versions ?? []);
  },

  restoreMemoryVersion: (
    spaceId: string,
    entryId: string,
    versionRev: number,
  ): Promise<MemoryEntry> =>
    request<ServerMemoryEntry>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/${encodeURIComponent(entryId)}/restore`,
      { version_rev: versionRev },
    ).then(mapMemoryEntry),

  deleteMemory: (spaceId: string, entryId: string) =>
    request<void>(
      "DELETE",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/${encodeURIComponent(entryId)}`,
    ),

  getMemoryGovernance: async (spaceId: string): Promise<MemoryGovernanceState> => {
    const encoded = encodeURIComponent(spaceId);
    const [cfg, policy, optIn] = await Promise.all([
      request<MemoryProviderConfig>("GET", `/api/v1/spaces/${encoded}/memory/config`),
      request<{ policy_slug?: string; strategy_skill_slug?: string }>(
        "GET",
        `/api/v1/spaces/${encoded}/memory/policy`,
      ).catch(() => null),
      request<{ opt_in_enabled?: boolean }>(
        "GET",
        "/api/v1/me/memory/preference-opt-in",
      ).catch(() => null),
    ]);
    const isMcp = cfg.active_driver === "mcp" || cfg.active_driver === "external_mcp";
    const uiDriver: MemoryDriverKind = isMcp ? "external_mcp" : "pg17_builtin";
    return {
      driver: {
        driver: uiDriver,
        healthy: true,
        mode: "online",
        label: isMcp ? "External MCP" : "PG17 Builtin",
        endpoint: cfg.mcp_server_id ?? null,
      },
      strategy_slug:
        policy?.policy_slug ||
        policy?.strategy_skill_slug ||
        cfg.strategy_skill_slug ||
        "memory-default-personal",
      strategies: [],
      personal_preference_opt_in: Boolean(optIn?.opt_in_enabled),
    };
  },

  updateMemoryDriver: async (
    spaceId: string,
    driver: MemoryDriverKind,
    mcpServerId?: string,
  ): Promise<MemoryDriverStatus> => {
    const serverDriver: "builtin.space" | "mcp" =
      driver === "mcp" || driver === "external_mcp" ? "mcp" : "builtin.space";
    const updated = await request<MemoryProviderConfig>(
      "PUT",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/config`,
      {
        active_driver: serverDriver,
        ...(mcpServerId !== undefined ? { mcp_server_id: mcpServerId } : {}),
      },
    );
    const isMcp = updated.active_driver === "mcp" || updated.active_driver === "external_mcp";
    return {
      driver: isMcp ? "external_mcp" : "pg17_builtin",
      healthy: true,
      mode: "online",
      label: isMcp ? "External MCP" : "PG17 Builtin",
      endpoint: updated.mcp_server_id ?? null,
    };
  },

  updateMemoryStrategy: async (
    spaceId: string,
    strategySlug: string,
  ): Promise<{ strategy_slug: string }> => {
    const res = await request<{ policy_slug?: string; strategy_skill_slug?: string }>(
      "PUT",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/policy`,
      { policy_slug: strategySlug },
    );
    return {
      strategy_slug: res.policy_slug || res.strategy_skill_slug || strategySlug,
    };
  },

  updatePersonalPreferenceOptIn: async (
    enabled: boolean,
  ): Promise<{ personal_preference_opt_in: boolean }> => {
    const res = await request<{ opt_in_enabled?: boolean }>(
      "PUT",
      "/api/v1/me/memory/preference-opt-in",
      { opt_in_enabled: enabled },
    );
    return { personal_preference_opt_in: Boolean(res.opt_in_enabled) };
  },

  listDreamRuns: async (
    spaceId: string,
    limit = 20,
  ): Promise<{ runs: MemoryDreamRun[] }> => {
    const raw = await request<MemoryDreamRun[] | { runs?: MemoryDreamRun[] }>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/dream-runs?limit=${encodeURIComponent(String(limit))}`,
    );
    return { runs: Array.isArray(raw) ? raw : (raw.runs ?? []) };
  },

  undoDreamRun: (spaceId: string, runId: string): Promise<MemoryDreamRun> =>
    request<MemoryDreamRun>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/dream-runs/${encodeURIComponent(runId)}/undo`,
    ),

  getMemoryMetrics: (spaceId: string): Promise<MemoryMetricsSummary> =>
    request<MemoryMetricsSummary>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/metrics`,
    ),

  batchImportMemory: (
    spaceId: string,
    items: {
      content: string;
      category?: MemoryEntry["category"];
      kind?: MemoryEntry["kind"];
      tier?: MemoryTier;
      topic_path?: string;
      source_uri?: string;
      source_label?: string;
      tags?: string[];
    }[],
  ): Promise<MemoryImportReport> =>
    request<MemoryImportReport>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/batch-import`,
      {
        items: items.map((item) => ({
          kind: item.kind ?? mapCategoryToMemoryKind(item.category),
          content: item.content,
          tier: item.tier ?? "cold_note",
          topic_path: item.topic_path,
          source_uri: item.source_uri,
          source_label: item.source_label,
          tags: item.tags ?? [],
        })),
      },
    ),

  decideDreamBatchApproval: (
    approvalId: string,
    decision: "approved" | "rejected",
    selectedProposalIds: string[],
    note?: string,
  ): Promise<ApprovalItem> =>
    request<ApprovalItem>(
      "POST",
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
      {
        decision,
        selected_proposal_ids: selectedProposalIds,
        ...(note ? { note } : {}),
      },
    ),

  /* ── Conversations, Bots, Approvals & Plugins ─────────────────────── */
  listConversations: async (spaceId: string): Promise<{ conversations: ConversationItem[] }> => {
    const raw = await request<Record<string, unknown>[] | { conversations: ConversationItem[] }>(
      "GET",
      `/api/v1/conversations?space_id=${encodeURIComponent(spaceId)}`,
    );
    if (!Array.isArray(raw)) return { conversations: raw.conversations ?? [] };
    return {
      conversations: raw.map((c) => ({
        id: String(c.id ?? ""),
        space_id: String(c.space_id ?? spaceId),
        title: String(c.title ?? t("common.unnamedConversation")),
        bot_id: (c.bot_id as string | null) ?? null,
        unread: Boolean(c.unread),
        needs_approval: Number(c.pending_approval_count ?? 0) > 0,
        failed: Boolean(c.failed),
        updated_at: String(c.last_message_at ?? c.updated_at ?? c.created_at ?? ""),
      })),
    };
  },

  createConversation: (spaceId: string, body: { title?: string; bot_id?: string | null }) =>
    request<ConversationItem>("POST", "/api/v1/conversations", { space_id: spaceId, ...body }),

  updateConversation: (conversationId: string, body: { title?: string }) =>
    request<ConversationItem>("PATCH", `/api/v1/conversations/${encodeURIComponent(conversationId)}`, body),

  deleteConversation: (conversationId: string) =>
    request<void>("DELETE", `/api/v1/conversations/${encodeURIComponent(conversationId)}`),

  listMessages: async (conversationId: string): Promise<{ messages: ChatMessage[] }> => {
    const raw = await request<Record<string, unknown>[] | { messages: ChatMessage[] }>(
      "GET",
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
    );
    if (!Array.isArray(raw)) return { messages: raw.messages ?? [] };
    return {
      messages: raw.map((m) => {
        const meta =
          m.metadata_json && typeof m.metadata_json === "object"
            ? (m.metadata_json as Record<string, unknown>)
            : m.metadata && typeof m.metadata === "object"
              ? (m.metadata as Record<string, unknown>)
              : undefined;
        const thinkingText =
          typeof meta?.thinking === "string" && meta.thinking.trim().length > 0
            ? meta.thinking
            : undefined;
        const thinkingElapsed =
          typeof meta?.thinking_elapsed_ms === "number" && Number.isFinite(meta.thinking_elapsed_ms)
            ? meta.thinking_elapsed_ms
            : undefined;
        const rawTrace = Array.isArray(meta?.tool_trace) ? meta.tool_trace : [];
        const toolCalls =
          rawTrace.length > 0
            ? rawTrace.map((entry, idx) => {
                const rec = (entry && typeof entry === "object"
                  ? entry
                  : {}) as Record<string, unknown>;
                const ok = typeof rec.ok === "boolean" ? rec.ok : rec.status !== "failed";
                return {
                  id: typeof rec.id === "string" && rec.id ? rec.id : `${String(m.id ?? "msg")}-tool-${idx}`,
                  name: String(rec.tool_name ?? rec.name ?? "tool"),
                  status: (ok ? "completed" : "failed") as "completed" | "failed",
                  summary: typeof rec.summary === "string" ? rec.summary : undefined,
                  args:
                    typeof rec.arguments === "string" ||
                    (rec.arguments !== null &&
                      typeof rec.arguments === "object" &&
                      !Array.isArray(rec.arguments))
                      ? (rec.arguments as string | Record<string, unknown>)
                      : undefined,
                  output: typeof rec.summary === "string" ? rec.summary : undefined,
                  duration_ms:
                    typeof rec.duration_ms === "number" && Number.isFinite(rec.duration_ms)
                      ? rec.duration_ms
                      : undefined,
                };
              })
            : undefined;
        return {
          id: String(m.id ?? ""),
          conversation_id: String(m.conversation_id ?? conversationId),
          role: (m.role as ChatMessage["role"]) ?? "assistant",
          content: String(m.content ?? ""),
          bot_name: m.author_name ? String(m.author_name) : undefined,
          thinking: thinkingText,
          thinking_elapsed_ms: thinkingElapsed,
          thinking_done: thinkingText ? true : undefined,
          tool_calls: toolCalls,
          metadata: meta,
          attachments: Array.isArray(m.attachments)
            ? (m.attachments as ChatMessageAttachment[])
            : Array.isArray(meta?.attachments)
              ? (meta.attachments as ChatMessageAttachment[])
              : undefined,
          workspace_refs: Array.isArray(m.workspace_refs)
            ? (m.workspace_refs as string[])
            : Array.isArray(meta?.workspace_refs)
              ? (meta.workspace_refs as string[])
              : undefined,
          created_at: String(m.created_at ?? ""),
        };
      }),
    };
  },

  stopConversation: (conversationId: string) =>
    request<void>("POST", `/api/v1/conversations/${encodeURIComponent(conversationId)}/stop`),

  /* ── P0-2 Chat Ergonomics (`/messages/{id}/edit|regenerate`, `/auto-title`, `/compactions`, `/chat/search`) ── */
  editMessageAndResend: (
    conversationId: string,
    messageId: string,
    body: {
      content: string;
      provider_id?: string | null;
      model_override?: string | null;
      reasoning_effort?: ReasoningEffortLevel | null;
      referenced_doc_ids?: string[];
      attachments?: unknown[];
    },
  ) =>
    request<{
      conversation_id?: string;
      user_message?: ChatMessage;
      assistant_message?: ChatMessage;
      truncated_count?: number;
    }>(
      "POST",
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/edit`,
      body,
    ),

  regenerateMessage: (
    conversationId: string,
    messageId: string,
    body?: {
      provider_id?: string | null;
      model_override?: string | null;
      reasoning_effort?: ReasoningEffortLevel | null;
    },
  ) =>
    request<{
      conversation_id?: string;
      assistant_message?: ChatMessage;
    }>(
      "POST",
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/regenerate`,
      body ?? {},
    ),

  autoTitleConversation: (conversationId: string, force = false) =>
    request<{ conversation_id?: string; title?: string; generated?: boolean }>(
      "POST",
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/auto-title`,
      { force },
    ),

  listCompactions: async (
    conversationId: string,
  ): Promise<{
    compactions: {
      id?: string;
      summary: string;
      compacted_count: number;
      created_at: string;
      tokens_before?: number | null;
      tokens_after?: number | null;
    }[];
  }> => {
    const raw = await request<
      |
        {
          id?: string;
          summary: string;
          compacted_count: number;
          created_at: string;
          tokens_before?: number | null;
          tokens_after?: number | null;
        }[]
      | {
          compactions?: {
            id?: string;
            summary: string;
            compacted_count: number;
            created_at: string;
            tokens_before?: number | null;
            tokens_after?: number | null;
          }[];
        }
    >("GET", `/api/v1/conversations/${encodeURIComponent(conversationId)}/compactions`);
    return { compactions: Array.isArray(raw) ? raw : (raw.compactions ?? []) };
  },

  searchChatMessages: async (params: {
    space_id?: string;
    q: string;
    conversation_id?: string;
    limit?: number;
  }): Promise<{
    hits: {
      conversation_id: string;
      conversation_title?: string;
      message_id: string;
      role?: string;
      snippet: string;
      created_at?: string;
    }[];
    total: number;
  }> => {
    const qs = new URLSearchParams({ q: params.q });
    if (params.space_id) qs.set("space_id", params.space_id);
    if (params.conversation_id) qs.set("conversation_id", params.conversation_id);
    if (params.limit) qs.set("limit", String(params.limit));
    const raw = await request<{
      hits?: {
        conversation_id: string;
        conversation_title?: string;
        message_id: string;
        role?: string;
        snippet: string;
        created_at?: string;
      }[];
      total?: number;
    }>("GET", `/api/v1/chat/search?${qs.toString()}`);
    const hits = Array.isArray(raw.hits) ? raw.hits : [];
    return { hits, total: raw.total ?? hits.length };
  },

  listBots: async (spaceId: string): Promise<{ bots: BotSummary[] }> => {
    const raw = await request<BotSummary[] | { bots: BotSummary[] }>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots`,
    );
    return { bots: Array.isArray(raw) ? raw : raw.bots ?? [] };
  },

  createBot: (spaceId: string, body: CreateBotRequest) =>
    request<BotSummary>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots`,
      body,
    ),

  updateBot: (spaceId: string, botId: string, body: UpdateBotRequest) =>
    request<BotSummary>(
      "PATCH",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/${encodeURIComponent(botId)}`,
      body,
    ),

  listBotBindings: (spaceId: string, botId: string) =>
    request<BotPluginBinding[]>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/${encodeURIComponent(botId)}/bindings`,
    ),

  setBotBindings: (spaceId: string, botId: string, bindings: BotPluginBindingInput[]) =>
    request<BotPluginBinding[]>(
      "PUT",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/${encodeURIComponent(botId)}/bindings`,
      { bindings },
    ),

  listBotThreads: (spaceId: string) =>
    request<BotThreadSummary[]>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/threads`,
    ),

  createBotThread: (spaceId: string, body: CreateBotThreadRequest) =>
    request<BotThreadSummary>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/threads`,
      body,
    ),

  listBotThreadMessages: (spaceId: string, threadId: string) =>
    request<BotThreadMessage[]>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/threads/${encodeURIComponent(threadId)}/messages`,
    ),

  postBotThreadMessage: (
    spaceId: string,
    threadId: string,
    content: string,
    opts?: { reasoning_effort?: ReasoningEffortLevel | null; model?: string | null },
  ) =>
    request<PostBotThreadMessageResponse>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/threads/${encodeURIComponent(threadId)}/messages`,
      {
        content,
        ...(opts?.reasoning_effort ? { reasoning_effort: opts.reasoning_effort } : {}),
        ...(opts?.model ? { model: opts.model } : {}),
      },
    ),

  listBotTeamTasks: (spaceId: string) =>
    request<BotTeamTask[]>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/team-tasks`,
    ),

  createBotTeamTask: (spaceId: string, body: CreateBotTeamTaskRequest) =>
    request<BotTeamTask>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/team-tasks`,
      body,
    ),

  listBotTriggers: (spaceId: string, botId?: string) => {
    const qs = botId ? `?bot_id=${encodeURIComponent(botId)}` : "";
    return request<BotTriggerDto[]>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/triggers${qs}`,
    );
  },

  createBotTrigger: (spaceId: string, botId: string, req: CreateBotTriggerRequest) =>
    request<BotTriggerDto>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/${encodeURIComponent(botId)}/triggers`,
      req,
    ),

  updateBotTrigger: (spaceId: string, triggerId: string, req: UpdateBotTriggerRequest) =>
    request<BotTriggerDto>(
      "PATCH",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/triggers/${encodeURIComponent(triggerId)}`,
      req,
    ),

  deleteBotTrigger: (spaceId: string, triggerId: string) =>
    request<void>(
      "DELETE",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/triggers/${encodeURIComponent(triggerId)}`,
    ),

  runBotTrigger: (spaceId: string, triggerId: string, req?: RunBotTriggerRequest) =>
    request<RunBotTriggerResponse>(
      "POST",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/triggers/${encodeURIComponent(triggerId)}/run`,
      req ?? {},
    ),

  listBotTriggerRuns: (spaceId: string, triggerId: string, limit?: number) => {
    const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return request<BotTriggerRunDto[]>(
      "GET",
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/triggers/${encodeURIComponent(triggerId)}/runs${qs}`,
    );
  },

  listApprovals: async (spaceId: string): Promise<{ approvals: ApprovalItem[] }> => {
    const raw = await request<Record<string, unknown>[] | { approvals: ApprovalItem[] }>(
      "GET",
      `/api/v1/approvals?space_id=${encodeURIComponent(spaceId)}`,
    );
    if (!Array.isArray(raw)) return { approvals: raw.approvals ?? [] };
    return {
      approvals: raw.map((a) => ({
        id: String(a.id ?? ""),
        conversation_id: a.conversation_id ? String(a.conversation_id) : undefined,
        title: String(a.title ?? a.action_kind ?? t("common.actionApproval")),
        tool_name: String(a.action_kind ?? a.tool_name ?? ""),
        payload_preview:
          typeof a.summary === "string" && a.summary
            ? a.summary
            : JSON.stringify(a.payload_json ?? {}),
        risk_level: (a.risk_level as ApprovalItem["risk_level"]) ?? "medium",
        status: (a.status as ApprovalItem["status"]) ?? "pending",
        created_at: String(a.created_at ?? ""),
      })),
    };
  },

  decideApproval: (approvalId: string, decision: "approved" | "rejected", note?: string) =>
    request<ApprovalItem>("POST", `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`, {
      decision,
      note,
    }),

  listPlugins: async (spaceId?: string): Promise<{ plugins: PluginItem[] }> => {
    const q = spaceId ? `?space_id=${encodeURIComponent(spaceId)}` : "";
    const raw = await request<PluginItem[] | { plugins?: PluginItem[]; items?: PluginItem[] }>(
      "GET",
      `/api/v1/plugins${q}`,
    );
    if (Array.isArray(raw)) return { plugins: raw };
    return { plugins: raw.plugins ?? raw.items ?? [] };
  },

  togglePlugin: (pluginId: string, enabled: boolean, spaceId?: string) =>
    request<PluginItem>("PATCH", "/api/v1/plugins", {
      plugin_id: pluginId,
      enabled,
      ...(spaceId ? { space_id: spaceId } : {}),
    }),

  getExtensionCatalog: async (spaceId?: string): Promise<UnifiedExtensionCatalogResponse> => {
    const q = spaceId ? `?space_id=${encodeURIComponent(spaceId)}` : "";
    const raw = await request<{
      items?: UnifiedExtensionEntry[];
      entries?: UnifiedExtensionEntry[];
      admin_visible_g3_included?: boolean;
    }>("GET", `/api/v1/extensions/catalog${q}`);
    return {
      entries: Array.isArray(raw.entries)
        ? raw.entries
        : Array.isArray(raw.items)
          ? raw.items
          : [],
      admin_visible_g3_included: raw.admin_visible_g3_included,
    };
  },

  reloadExtensions: (spaceId?: string, devOnly = true) =>
    request<{ reloaded?: number; ok?: boolean }>("POST", "/api/v1/extensions/reload", {
      ...(spaceId ? { space_id: spaceId } : {}),
      dev_only: devOnly,
    }),
  listFitoutInstalls: async (spaceId: string): Promise<FitoutInstallSummary[]> => {
    const raw = await request<
      FitoutInstallSummary[] | { installs?: FitoutInstallSummary[]; items?: FitoutInstallSummary[] }
    >("GET", `/api/v1/fitout/installs?space_id=${encodeURIComponent(spaceId)}`);
    if (Array.isArray(raw)) return raw;
    return raw.installs ?? raw.items ?? [];
  },

  importFitout: (payload: ImportFitoutRequest): Promise<FitoutInstallSummary> =>
    request<FitoutInstallSummary>("POST", "/api/v1/fitout/import", payload),

  /* ── Streaming Chat Turn SSE ──────────────────────────────────────── */
  async streamChat(
    conversationId: string,
    payload: {
      content: string;
      bot_id?: string | null;
      mentions?: string[];
      provider_id?: string | null;
      model_override?: string | null;
      reasoning_effort?: ReasoningEffortLevel | null;
      attachments?: ChatMessageAttachment[];
      workspace_refs?: string[];
    },
    onEvent: (ev: ChatStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const origin = getApiOrigin();
    const token = clientConfig.getToken();
    const res = await fetch(`${origin}/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/stream`, {
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      signal,
    });
    if (res.status === 401) {
      clientConfig.onUnauthorized?.();
      throw new ApiError(401, t("common.sessionExpired"), "UNAUTHORIZED");
    }
    if (!res.ok) {
      let msg = `Stream failed (HTTP ${res.status})`;
      let code: string | undefined;
      let errData: Record<string, unknown> = {};
      try {
        const errJson = (await res.json()) as Record<string, unknown>;
        errData = errJson;
        if (typeof errJson.message === "string") msg = errJson.message;
        else if (typeof errJson.error === "string") msg = errJson.error;
        if (typeof errJson.code === "string") code = errJson.code;
      } catch {
        // keep status text
      }
      const retryAfterHeader = res.headers.get("retry-after");
      if (retryAfterHeader) {
        const parsedRetry = Number(retryAfterHeader);
        if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
          errData = { ...errData, retry_after_secs: parsedRetry };
        }
      }
      throw new ApiError(res.status, msg, code, errData);
    }
    await consumeSse(
      res,
      (eventType, data) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(data) as Record<string, unknown>;
        } catch {
          // ignore malformed keepalive frame
          return;
        }
        onEvent({ type: (parsed.type as string) ?? eventType, ...parsed } as ChatStreamEvent);
      },
      signal,
    );
  },

  /** Regenerates the latest assistant reply or edits-and-resends a user prompt over SSE. */
  async regenerateChatMessage(
    conversationId: string,
    req: RegenerateMessageRequest = {},
    onEvent?: (ev: ChatStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const origin = getApiOrigin();
    const token = clientConfig.getToken();
    const res = await fetch(
      `${origin}/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/regenerate`,
      {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(req),
        signal,
      },
    );
    if (res.status === 401) {
      clientConfig.onUnauthorized?.();
      throw new ApiError(401, t("common.sessionExpired"), "UNAUTHORIZED");
    }
    if (!res.ok) {
      let msg = `Regenerate failed (HTTP ${res.status})`;
      let code: string | undefined;
      let errData: Record<string, unknown> = {};
      try {
        const errJson = (await res.json()) as Record<string, unknown>;
        errData = errJson;
        if (typeof errJson.message === "string") msg = errJson.message;
        else if (typeof errJson.error === "string") msg = errJson.error;
        if (typeof errJson.code === "string") code = errJson.code;
      } catch {
        // keep status text
      }
      const retryAfterHeader = res.headers.get("retry-after");
      if (retryAfterHeader) {
        const parsedRetry = Number(retryAfterHeader);
        if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
          errData = { ...errData, retry_after_secs: parsedRetry };
        }
      }
      throw new ApiError(res.status, msg, code, errData);
    }
    await consumeSse(
      res,
      (eventType, data) => {
        if (!onEvent) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(data) as Record<string, unknown>;
        } catch {
          // ignore malformed keepalive frame
          return;
        }
        onEvent({ type: (parsed.type as string) ?? eventType, ...parsed } as ChatStreamEvent);
      },
      signal,
    );
  },

  /* ── System Event Stream SSE (backoff 1s→2s→5s→10s + dropGrace 5s) ── */
  subscribeSystemEvents(
    spaceId: string,
    onEvent: (ev: SystemEvent) => void,
    onResync?: () => void,
    options?: SubscribeSystemEventsOptions,
  ): (() => void) & { reconnectNow: () => void } {
    let closed = false;
    let sinceRev =
      typeof options?.initialRev === "number" &&
      Number.isFinite(options.initialRev) &&
      options.initialRev > 0
        ? Math.floor(options.initialRev)
        : 0;
    let bootId: string | null =
      typeof options?.initialBootId === "string" && options.initialBootId.trim().length > 0
        ? options.initialBootId.trim()
        : null;
    const dropGraceMs =
      typeof options?.dropGraceMs === "number" &&
      Number.isFinite(options.dropGraceMs) &&
      options.dropGraceMs >= 0
        ? options.dropGraceMs
        : SSE_DROP_GRACE_MS;
    const initialGraceMs =
      typeof options?.initialGraceMs === "number" &&
      Number.isFinite(options.initialGraceMs) &&
      options.initialGraceMs >= 0
        ? options.initialGraceMs
        : SSE_INITIAL_GRACE_MS;

    let hasConnectedOnce = false;
    let connectionState: SseConnectionState = "connecting";
    let dropGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let manualReconnect = false;
    let controller: AbortController | null = null;
    let sleepTimer: ReturnType<typeof setTimeout> | null = null;
    let sleepResolve: (() => void) | null = null;
    const delays = [1000, 2000, 5000, 10000];

    const setConnectionState = (next: SseConnectionState): void => {
      if (connectionState === next) return;
      connectionState = next;
      options?.onConnectionStateChange?.(next);
    };

    const clearDropGraceTimer = (): void => {
      if (dropGraceTimer !== null) {
        clearTimeout(dropGraceTimer);
        dropGraceTimer = null;
      }
    };

    const scheduleDropGrace = (): void => {
      if (closed) return;
      if (connectionState !== "offline") {
        setConnectionState("reconnecting");
      }
      if (dropGraceTimer !== null || connectionState === "offline") return;
      const graceMs = hasConnectedOnce ? dropGraceMs : initialGraceMs;
      if (graceMs === 0) {
        setConnectionState("offline");
        options?.onError?.();
        return;
      }
      dropGraceTimer = setTimeout(() => {
        dropGraceTimer = null;
        if (closed) return;
        setConnectionState("offline");
        options?.onError?.();
      }, graceMs);
    };

    const updateBootId = (candidate: unknown): void => {
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        const normalized = candidate.trim();
        if (normalized !== bootId) {
          bootId = normalized;
          options?.onBootId?.(bootId);
        }
      }
    };

    const resetRev = (target: number): void => {
      if (typeof target === "number" && Number.isFinite(target) && target >= 0) {
        sinceRev = Math.floor(target);
        options?.onRev?.(sinceRev);
      }
    };

    const advanceRev = (candidate: number): void => {
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > sinceRev) {
        sinceRev = Math.floor(candidate);
        options?.onRev?.(sinceRev);
      }
    };

    const buildStreamUrl = (origin: string): string => {
      const params = new URLSearchParams();
      if (sinceRev > 0) params.set("since", String(sinceRev));
      if (bootId) params.set("boot_id", bootId);
      params.set("space_id", spaceId);
      return `${origin}/api/v1/events/stream?${params.toString()}`;
    };

    const wakeSleep = () => {
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
      }
      if (sleepResolve) {
        const resolve = sleepResolve;
        sleepResolve = null;
        resolve();
      }
    };

    const waitMs = (ms: number) =>
      new Promise<void>((resolve) => {
        sleepResolve = resolve;
        sleepTimer = setTimeout(() => {
          sleepTimer = null;
          sleepResolve = null;
          resolve();
        }, ms);
      });

    const loop = async () => {
      while (!closed) {
        if (attempt === 0) {
          options?.onStateChange?.({
            status: "connecting",
            consecutiveFailures: 0,
            lastError: null,
          });
        }
        controller = new AbortController();
        let lastError: string | null = null;
        try {
          const origin = getApiOrigin();
          const token = clientConfig.getToken();
          const res = await fetch(buildStreamUrl(origin), {
            method: "GET",
            headers: {
              Accept: "text/event-stream",
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            signal: controller.signal,
          });
          if (res.status === 401) {
            clearDropGraceTimer();
            setConnectionState("unauthorized");
            clientConfig.onUnauthorized?.();
            return;
          }
          if (res.ok) {
            hasConnectedOnce = true;
            attempt = 0;
            clearDropGraceTimer();
            setConnectionState("connected");
            options?.onStateChange?.({
              status: "connected",
              consecutiveFailures: 0,
              lastError: null,
            });
            await consumeSse(
              res,
              (eventType, data, id) => {
                try {
                  const raw = JSON.parse(data) as Record<string, unknown> | null;
                  if (!raw || typeof raw !== "object") return;
                  const kind = typeof raw.type === "string" ? raw.type : eventType;
                  if (kind === "hello") {
                    updateBootId(raw.boot_id);
                    if (
                      sinceRev === 0 &&
                      raw.catch_up_count === 0 &&
                      typeof raw.current_rev === "number"
                    ) {
                      advanceRev(raw.current_rev);
                    }
                    return;
                  }
                  if (kind === "resync_required") {
                    updateBootId(raw.boot_id);
                    if (typeof raw.current_rev === "number") {
                      resetRev(raw.current_rev);
                    } else if (typeof raw.rev === "number") {
                      resetRev(raw.rev);
                    } else {
                      resetRev(0);
                    }
                    onResync?.();
                    return;
                  }
                  if (kind !== "heartbeat") {
                    if (typeof raw.rev === "number") {
                      advanceRev(raw.rev);
                    } else if (id) {
                      const parsedRev = Number(id);
                      if (Number.isFinite(parsedRev) && parsedRev > 0) advanceRev(parsedRev);
                    }
                  }
                  const parsed = raw as unknown as SystemEvent;
                  onEvent({ ...parsed, type: parsed.type ?? (eventType as SystemEvent["type"]) });
                } catch {
                  // ignore malformed frames
                }
              },
              controller.signal,
            );
          } else {
            lastError = `HTTP ${res.status}`;
          }
        } catch (err) {
          if (!closed && !manualReconnect) {
            lastError = err instanceof Error ? err.message : String(err);
          }
        }
        if (closed) break;
        if (manualReconnect) {
          manualReconnect = false;
          attempt = 0;
          continue;
        }
        scheduleDropGrace();
        attempt += 1;
        options?.onStateChange?.({
          status: attempt >= delays.length ? "offline" : "reconnecting",
          consecutiveFailures: attempt,
          lastError,
        });
        const delay = delays[Math.min(attempt - 1, delays.length - 1)];
        await waitMs(delay);
      }
    };

    void loop();
    const stop = (() => {
      closed = true;
      clearDropGraceTimer();
      wakeSleep();
      controller?.abort();
    }) as (() => void) & { reconnectNow: () => void };
    stop.reconnectNow = () => {
      if (closed) return;
      manualReconnect = true;
      wakeSleep();
      controller?.abort();
    };
    return stop;
  },

  /* ── Composable Home Canvases & Table Aggregations (ADR-0004) ────── */
  listCanvases: async (spaceId: string, scopeType = "home"): Promise<{ canvases: CanvasRecord[] }> => {
    const qs = new URLSearchParams({ space_id: spaceId, scope_type: scopeType });
    const raw = await request<unknown[] | { canvases?: unknown[] }>(
      "GET",
      `/api/v1/canvases?${qs.toString()}`,
    );
    const list = Array.isArray(raw) ? raw : raw.canvases ?? [];
    return { canvases: list.map(normalizeServerCanvasRecord) };
  },

  updateCanvas: async (
    canvasId: string,
    body: {
      title?: string;
      layout: CanvasLayout;
      expected_revision?: number;
      publish_space_default?: boolean;
    },
  ): Promise<CanvasRecord> => {
    const raw = await request<unknown>("PUT", `/api/v1/canvases/${encodeURIComponent(canvasId)}`, {
      ...(body.title !== undefined ? { title: body.title } : {}),
      layout: toServerCanvasLayout(body.layout),
      ...(body.expected_revision !== undefined ? { expected_revision: body.expected_revision } : {}),
      ...(body.publish_space_default !== undefined
        ? { publish_space_default: body.publish_space_default }
        : {}),
    });
    return normalizeServerCanvasRecord(raw);
  },

  undoCanvas: async (canvasId: string): Promise<CanvasRecord> => {
    const raw = await request<unknown>("POST", `/api/v1/canvases/${encodeURIComponent(canvasId)}/undo`);
    return normalizeServerCanvasRecord(raw);
  },

  resetCanvas: async (canvasId: string): Promise<CanvasRecord> => {
    const raw = await request<unknown>("POST", `/api/v1/canvases/${encodeURIComponent(canvasId)}/reset`);
    return normalizeServerCanvasRecord(raw);
  },

  listCanvasSources: async (spaceId: string): Promise<CanvasSourcesResponse> => {
    const raw = await request<Record<string, unknown>>(
      "GET",
      `/api/v1/canvases/sources?space_id=${encodeURIComponent(spaceId)}`,
    );
    const rawBuiltins = Array.isArray(raw.builtins) ? (raw.builtins as Record<string, unknown>[]) : [];
    const rawPlugins = Array.isArray(raw.plugins) ? (raw.plugins as Record<string, unknown>[]) : [];
    const rawTables = Array.isArray(raw.tables) ? (raw.tables as Record<string, unknown>[]) : [];

    const normalizeSizes = (val: unknown, fallback: "1x1" | "2x1" | "1x2" | "2x2" | "4x1" | "4x2") =>
      Array.isArray(val) && val.length > 0
        ? (val as ("1x1" | "2x1" | "1x2" | "2x2" | "4x1" | "4x2")[])
        : [fallback];

    const builtins = rawBuiltins.map((item) => {
      const defSize = (item.default_size as "1x1" | "2x1" | "1x2" | "2x2" | "4x1" | "4x2") ?? "1x1";
      const sourceId = String(item.source_id ?? (item.id ? `builtin.${String(item.id)}` : ""));
      return {
        source_id: sourceId,
        category: "builtin" as const,
        title: String(item.title ?? sourceId),
        description: item.description ? String(item.description) : undefined,
        icon: item.icon ? String(item.icon) : undefined,
        default_size: defSize,
        supported_sizes: normalizeSizes(item.supported_sizes, defSize),
        default_appearance: item.default_appearance as CanvasSourcesResponse["builtins"][number]["default_appearance"],
        default_config: item.default_config as Record<string, unknown> | undefined,
        uri: item.uri ? String(item.uri) : undefined,
      };
    });

    const plugins = rawPlugins.map((item) => {
      const defSize = (item.default_size as "1x1" | "2x1" | "1x2" | "2x2" | "4x1" | "4x2") ?? "2x1";
      const pluginId = item.plugin_id ? String(item.plugin_id) : undefined;
      const widgetType = item.widget_type ? String(item.widget_type) : undefined;
      const sourceId = String(
        item.source_id ??
          (pluginId && widgetType ? `${pluginId}.${widgetType}` : widgetType ?? pluginId ?? ""),
      );
      const qa = (item.quick_actions ?? null) as { create_command?: string; open_route?: string } | null;
      const openRoute = item.open_route ? String(item.open_route) : qa?.open_route;
      const uri = item.uri
        ? String(item.uri)
        : openRoute
          ? `fdb://space/${openRoute}`
          : undefined;
      return {
        source_id: sourceId,
        category: "plugin" as const,
        title: String(item.title ?? widgetType ?? sourceId),
        description: item.description ? String(item.description) : undefined,
        icon: item.icon ? String(item.icon) : undefined,
        default_size: defSize,
        supported_sizes: normalizeSizes(item.supported_sizes, defSize),
        default_appearance: item.default_appearance as CanvasSourcesResponse["plugins"][number]["default_appearance"],
        default_config: item.default_config as Record<string, unknown> | undefined,
        plugin_id: pluginId,
        widget_type: widgetType,
        enabled: typeof item.enabled === "boolean" ? item.enabled : true,
        uri,
        create_command: item.create_command ? String(item.create_command) : qa?.create_command,
        open_route: openRoute,
      };
    });

    const tables = rawTables.map((item) => {
      const tableId = String(item.table_id ?? "");
      const defSize = (item.default_size as "1x1" | "2x1" | "1x2" | "2x2" | "4x1" | "4x2") ?? "2x1";
      return {
        source_id: String(item.source_id ?? `table.${tableId}`),
        category: "table" as const,
        title: String(item.title ?? item.name ?? tableId),
        description: item.description ? String(item.description) : undefined,
        icon: item.icon ? String(item.icon) : "table-2",
        default_size: defSize,
        supported_sizes: normalizeSizes(item.supported_sizes, defSize),
        default_appearance: item.default_appearance as CanvasSourcesResponse["tables"][number]["default_appearance"],
        default_config: item.default_config as Record<string, unknown> | undefined,
        table_id: tableId || undefined,
        fields: Array.isArray(item.fields)
          ? (item.fields as Record<string, unknown>[]).map((f) => ({
              key: String(f.key ?? ""),
              name: String(f.name ?? f.key ?? ""),
              type: mapFieldType(String(f.type ?? f.field_type ?? "text")),
            }))
          : undefined,
      };
    });

    return { builtins, plugins, tables };
  },

  resolveCanvas: async (
    canvasId: string,
    body?: { layout?: CanvasLayout },
  ): Promise<CanvasResolveResponse> => {
    const payload = body?.layout ? { layout: toServerCanvasLayout(body.layout) } : {};
    const raw = await request<{
      canvas_id?: string;
      revision?: number;
      widgets?: unknown[];
    }>("POST", `/api/v1/canvases/${encodeURIComponent(canvasId)}/resolve`, payload);
    const configById = new Map<string, Record<string, unknown> | undefined>();
    for (const w of body?.layout?.widgets ?? []) {
      configById.set(w.id, w.config);
    }
    return {
      canvas_id: String(raw.canvas_id ?? canvasId),
      revision: typeof raw.revision === "number" ? raw.revision : Number(raw.revision ?? 1) || 1,
      widgets: Array.isArray(raw.widgets)
        ? raw.widgets.map((item) => {
            const wid =
              item && typeof item === "object"
                ? String((item as Record<string, unknown>).widget_id ?? "")
                : "";
            return normalizeServerResolvedWidget(item, configById.get(wid));
          })
        : [],
    };
  },

  aggregateTable: (tableId: string, body: TableAggregateRequest) =>
    request<TableAggregateResponse>(
      "POST",
      `/api/v1/tables/${encodeURIComponent(tableId)}/aggregate`,
      body,
    ),

  /* ── ZCode Gateway Providers, Models, Usage & System Settings ─────── */
  listProviders: (signal?: AbortSignal) =>
    request<ProviderSummary[]>("GET", "/api/v1/providers", undefined, { signal }),

  createProvider: (body: CreateProviderRequest, signal?: AbortSignal) =>
    request<ProviderSummary>("POST", "/api/v1/providers", body, { signal }),

  updateProvider: (providerId: string, body: UpdateProviderRequest, signal?: AbortSignal) =>
    request<ProviderSummary>(
      "PATCH",
      `/api/v1/providers/${encodeURIComponent(providerId)}`,
      body,
      { signal },
    ),

  deleteProvider: (providerId: string, signal?: AbortSignal) =>
    request<void>("DELETE", `/api/v1/providers/${encodeURIComponent(providerId)}`, undefined, {
      signal,
    }),

  cloneProvider: (providerId: string, body?: CloneProviderRequest) =>
    request<ProviderSummary>(
      "POST",
      `/api/v1/gateway/providers/${encodeURIComponent(providerId)}/clone`,
      body ?? {},
    ),

  testProvider: (
    providerId: string,
    bodyOrSignal?: TestProviderRequest | AbortSignal,
    signal?: AbortSignal,
  ) => {
    const isSignal =
      bodyOrSignal !== undefined &&
      typeof bodyOrSignal === "object" &&
      bodyOrSignal !== null &&
      "aborted" in bodyOrSignal;
    const body = isSignal ? {} : (bodyOrSignal ?? {});
    const resolvedSignal = isSignal ? (bodyOrSignal as AbortSignal) : signal;
    return request<ProviderTestResponse>(
      "POST",
      `/api/v1/providers/${encodeURIComponent(providerId)}/test`,
      body,
      { signal: resolvedSignal },
    );
  },

  /**
   * Fetches upstream models either for a saved provider ID
   * (`POST /api/v1/gateway/providers/{id}/models/fetch`) or for an unsaved draft config
   * (`POST /api/v1/gateway/providers/fetch-models`).
   */
  fetchProviderModels: (
    providerIdOrDraft: string | FetchProviderModelsRequest,
    signal?: AbortSignal,
  ) =>
    typeof providerIdOrDraft === "string"
      ? request<FetchProviderModelsResponse>(
          "POST",
          `/api/v1/gateway/providers/${encodeURIComponent(providerIdOrDraft)}/models/fetch`,
          undefined,
          { signal },
        )
      : request<FetchProviderModelsResponse>(
          "POST",
          "/api/v1/gateway/providers/fetch-models",
          providerIdOrDraft,
          { signal },
        ),

  fetchDraftProviderModels: (body: FetchProviderModelsRequest, signal?: AbortSignal) =>
    request<FetchProviderModelsResponse>(
      "POST",
      "/api/v1/gateway/providers/fetch-models",
      body,
      { signal },
    ),

  getUsageSummary: async (days = 30, signal?: AbortSignal): Promise<UsageSummary> => {
    const qs = days !== undefined ? `?days=${encodeURIComponent(String(days))}` : "";
    const raw = await request<Partial<UsageSummary>>("GET", `/api/v1/usage${qs}`, undefined, {
      signal,
    });
    return {
      total_requests: Number(raw.total_requests ?? 0),
      prompt_tokens: Number(raw.prompt_tokens ?? 0),
      completion_tokens: Number(raw.completion_tokens ?? 0),
      by_model: Array.isArray(raw.by_model) ? raw.by_model : [],
      by_day: Array.isArray(raw.by_day) ? raw.by_day : [],
      by_provider: Array.isArray(raw.by_provider) ? raw.by_provider : [],
    };
  },

  getSystemSettings: async (signal?: AbortSignal): Promise<SystemSettingsView> => {
    const raw = await request<SystemSettingsView>("GET", "/api/v1/settings", undefined, { signal });
    return {
      ...raw,
      model_roles: raw.model_roles ?? {},
    };
  },

  updateSystemSettings: async (body: UpdateSystemSettingsRequest): Promise<SystemSettingsView> => {
    const raw = await request<SystemSettingsView>("PATCH", "/api/v1/settings", body);
    return {
      ...raw,
      model_roles: raw.model_roles ?? {},
    };
  },

  /* ── PG17 Outbound MCP Servers (`/api/v1/mcp/servers`) ────────────── */
  listMcpServers: async (spaceId?: string, signal?: AbortSignal): Promise<McpServerSummary[]> => {
    const qs = spaceId ? `?space_id=${encodeURIComponent(spaceId)}` : "";
    const raw = await request<
      McpServerSummary[] | { servers?: McpServerSummary[]; items?: McpServerSummary[] }
    >("GET", `/api/v1/mcp/servers${qs}`, undefined, { signal });
    if (Array.isArray(raw)) return raw;
    return raw.servers ?? raw.items ?? [];
  },

  createMcpServer: (body: CreateMcpServerRequest) =>
    request<McpServerSummary>("POST", "/api/v1/mcp/servers", body),

  updateMcpServer: (serverId: string, body: UpdateMcpServerRequest) =>
    request<McpServerSummary>(
      "PATCH",
      `/api/v1/mcp/servers/${encodeURIComponent(serverId)}`,
      body,
    ),

  deleteMcpServer: (serverId: string) =>
    request<void>("DELETE", `/api/v1/mcp/servers/${encodeURIComponent(serverId)}`),

  syncMcpServer: (serverId: string) =>
    request<McpSyncResponse>(
      "POST",
      `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/sync`,
    ),

  /** Tests connectivity and refreshes discovered tools via `POST /api/v1/mcp/servers/{id}/sync`. */
  testMcpServer: (serverId: string) =>
    request<McpSyncResponse>(
      "POST",
      `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/sync`,
    ),

  /** Returns discovered tools for an MCP server (syncing live when `refresh: true`). */
  listMcpServerTools: async (
    serverId: string,
    opts?: { refresh?: boolean; spaceId?: string; signal?: AbortSignal },
  ): Promise<McpDiscoveredTool[]> => {
    if (opts?.refresh) {
      const synced = await request<McpSyncResponse>(
        "POST",
        `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/sync`,
        undefined,
        { signal: opts.signal },
      );
      return Array.isArray(synced.server?.discovered_tools) ? synced.server.discovered_tools : [];
    }
    const qs = opts?.spaceId ? `?space_id=${encodeURIComponent(opts.spaceId)}` : "";
    const raw = await request<
      McpServerSummary[] | { servers?: McpServerSummary[]; items?: McpServerSummary[] }
    >("GET", `/api/v1/mcp/servers${qs}`, undefined, {
      signal: opts?.signal,
    });
    const servers = Array.isArray(raw) ? raw : (raw.servers ?? raw.items ?? []);
    const matched = servers.find((s) => s.id === serverId);
    if (matched) {
      return Array.isArray(matched.discovered_tools) ? matched.discovered_tools : [];
    }
    const synced = await request<McpSyncResponse>(
      "POST",
      `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/sync`,
      undefined,
      { signal: opts?.signal },
    );
    return Array.isArray(synced.server?.discovered_tools) ? synced.server.discovered_tools : [];
  },

  invokeMcpTool: (serverId: string, body: InvokeMcpToolRequest) =>
    request<McpToolCallResponse>(
      "POST",
      `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/invoke`,
      body,
    ),

  /* ── PG17 Space SKILL.md Management (`/api/v1/skills`) ────────────── */
  listSkills: async (spaceId?: string, signal?: AbortSignal): Promise<SkillSummary[]> => {
    const qs = spaceId ? `?space_id=${encodeURIComponent(spaceId)}` : "";
    const raw = await request<
      SkillSummary[] | { skills?: SkillSummary[]; items?: SkillSummary[] }
    >("GET", `/api/v1/skills${qs}`, undefined, { signal });
    if (Array.isArray(raw)) return raw;
    return raw.skills ?? raw.items ?? [];
  },

  createSkill: (body: CreateSkillRequest) =>
    request<SkillSummary>("POST", "/api/v1/skills", body),

  updateSkill: (skillId: string, body: UpdateSkillRequest) =>
    request<SkillSummary>("PATCH", `/api/v1/skills/${encodeURIComponent(skillId)}`, body),

  deleteSkill: (skillId: string) =>
    request<void>("DELETE", `/api/v1/skills/${encodeURIComponent(skillId)}`),

  scanSkill: (contentMd: string) =>
    request<SkillScanReport>("POST", "/api/v1/skills/scan", { content_md: contentMd }),

  /* ── Meetings V2 (`/api/v1/meetings`) ─────────────────────────────── */
  listMeetings: async (
    params?: { space_id?: string; status?: MeetingStatus; q?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<MeetingSummary[]> => {
    const query = new URLSearchParams();
    if (params?.space_id) query.set("space_id", params.space_id);
    if (params?.status) query.set("status", params.status);
    if (params?.q) query.set("q", params.q);
    if (typeof params?.limit === "number") query.set("limit", String(params.limit));
    const qs = query.toString() ? `?${query.toString()}` : "";
    const raw = await request<
      MeetingSummary[] | { meetings?: MeetingSummary[]; items?: MeetingSummary[] }
    >("GET", `/api/v1/meetings${qs}`, undefined, { signal });
    if (Array.isArray(raw)) return raw;
    return raw.meetings ?? raw.items ?? [];
  },

  getMeeting: (meetingId: string, signal?: AbortSignal) =>
    request<MeetingDetail>("GET", `/api/v1/meetings/${encodeURIComponent(meetingId)}`, undefined, {
      signal,
    }),

  createMeeting: (body: CreateMeetingRequest) =>
    request<MeetingDetail>("POST", "/api/v1/meetings", body),

  updateMeeting: (meetingId: string, body: UpdateMeetingRequest) =>
    request<MeetingDetail>("PATCH", `/api/v1/meetings/${encodeURIComponent(meetingId)}`, body),

  deleteMeeting: (meetingId: string) =>
    request<void>("DELETE", `/api/v1/meetings/${encodeURIComponent(meetingId)}`),

  getMeetingAudioUrl: (meetingId: string) =>
    `${getApiOrigin()}/api/v1/meetings/${encodeURIComponent(meetingId)}/audio`,

  uploadMeetingAudio: async (
    meetingId: string,
    audioBytes: Uint8Array,
    filename: string,
    mimeType = "audio/flac",
  ): Promise<MeetingDetail> => {
    const boundary = `----fdbaseNshMeetingAudio${Date.now()}${Math.random().toString(16).slice(2)}`;
    const safeName = filename.replace(/[\r\n"\\]/g, "_") || "recording.flac";
    const safeMime = mimeType.replace(/[\r\n]/g, "") || "audio/flac";
    const encoder = new TextEncoder();
    const headerBytes = encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${safeMime}\r\n\r\n`,
    );
    const footerBytes = encoder.encode(`\r\n--${boundary}--\r\n`);
    const payload = new Uint8Array(headerBytes.length + audioBytes.length + footerBytes.length);
    payload.set(headerBytes, 0);
    payload.set(audioBytes, headerBytes.length);
    payload.set(footerBytes, headerBytes.length + audioBytes.length);
    return request<MeetingDetail>(
      "POST",
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/audio`,
      undefined,
      {
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        rawBody: payload,
      },
    );
  },

  listMeetingSegments: async (
    meetingId: string,
    signal?: AbortSignal,
  ): Promise<MeetingTranscriptSegmentDto[]> => {
    const raw = await request<
      MeetingTranscriptSegmentDto[] | { segments?: MeetingTranscriptSegmentDto[] }
    >("GET", `/api/v1/meetings/${encodeURIComponent(meetingId)}/segments`, undefined, { signal });
    if (Array.isArray(raw)) return raw;
    return raw.segments ?? [];
  },

  upsertMeetingSegments: async (
    meetingId: string,
    body: UpsertMeetingSegmentsRequest,
  ): Promise<MeetingTranscriptSegmentDto[]> => {
    const raw = await request<
      MeetingTranscriptSegmentDto[] | { segments?: MeetingTranscriptSegmentDto[] }
    >("PUT", `/api/v1/meetings/${encodeURIComponent(meetingId)}/segments`, body);
    if (Array.isArray(raw)) return raw;
    return raw.segments ?? [];
  },

  renameMeetingSpeaker: (meetingId: string, body: RenameMeetingSpeakerRequest) =>
    request<MeetingDetail | { updated_count?: number; segments?: MeetingTranscriptSegmentDto[] }>(
      "PATCH",
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/speakers`,
      body,
    ),

  generateMeetingMinutes: (meetingId: string, body?: GenerateMeetingMinutesRequest) =>
    request<GenerateMeetingMinutesResponse>(
      "POST",
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/generate-minutes`,
      body ?? {},
    ),

  createMeetingActionItem: (meetingId: string, body: CreateMeetingActionItemRequest) =>
    request<MeetingActionItemSummary>(
      "POST",
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items`,
      body,
    ),

  updateMeetingActionItem: (
    meetingId: string,
    itemId: string,
    body: UpdateMeetingActionItemRequest,
  ) =>
    request<MeetingActionItemSummary>(
      "PATCH",
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
      body,
    ),

  deleteMeetingActionItem: (meetingId: string, itemId: string) =>
    request<void>(
      "DELETE",
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
    ),

  /* ── Core Calendar (`/api/v1/calendar/*`) ─────────────────────────── */
  listCalendars: async (spaceId: string, signal?: AbortSignal): Promise<CalendarSummary[]> => {
    const raw = await request<
      CalendarSummary[] | { calendars?: CalendarSummary[]; items?: CalendarSummary[] }
    >("GET", `/api/v1/calendar/calendars?space_id=${encodeURIComponent(spaceId)}`, undefined, {
      signal,
    });
    if (Array.isArray(raw)) return raw;
    return raw.calendars ?? raw.items ?? [];
  },

  createCalendar: (body: CreateCalendarRequest) =>
    request<CalendarSummary>("POST", "/api/v1/calendar/calendars", body),

  ensureDefaultCalendar: (spaceId: string) =>
    request<CalendarSummary>("POST", "/api/v1/calendar/calendars/ensure-default", {
      space_id: spaceId,
    }),

  updateCalendar: (calendarId: string, body: UpdateCalendarRequest) =>
    request<CalendarSummary>(
      "PATCH",
      `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}`,
      body,
    ),

  deleteCalendar: (calendarId: string) =>
    request<void>("DELETE", `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}`),

  listCalendarEvents: async (
    params: { space_id: string; calendar_id?: string; start?: string; end?: string },
    signal?: AbortSignal,
  ): Promise<CalendarEventSummary[]> => {
    const qs = new URLSearchParams();
    qs.set("space_id", params.space_id);
    if (params.calendar_id) qs.set("calendar_id", params.calendar_id);
    if (params.start) qs.set("start", params.start);
    if (params.end) qs.set("end", params.end);
    const raw = await request<
      CalendarEventSummary[] | { events?: CalendarEventSummary[]; items?: CalendarEventSummary[] }
    >("GET", `/api/v1/calendar/events?${qs.toString()}`, undefined, { signal });
    if (Array.isArray(raw)) return raw;
    return raw.events ?? raw.items ?? [];
  },

  getCalendarEvent: (eventId: string, signal?: AbortSignal) =>
    request<CalendarEventSummary>(
      "GET",
      `/api/v1/calendar/events/${encodeURIComponent(eventId)}`,
      undefined,
      { signal },
    ),

  createCalendarEvent: (body: CreateCalendarEventRequest) =>
    request<CalendarEventSummary>("POST", "/api/v1/calendar/events", body),

  updateCalendarEvent: (eventId: string, body: UpdateCalendarEventRequest) =>
    request<CalendarEventSummary>(
      "PATCH",
      `/api/v1/calendar/events/${encodeURIComponent(eventId)}`,
      body,
    ),

  deleteCalendarEvent: (eventId: string) =>
    request<void>("DELETE", `/api/v1/calendar/events/${encodeURIComponent(eventId)}`),

  getCalendarFreeBusy: (
    params: { space_id: string; start: string; end: string; calendar_id?: string },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    qs.set("space_id", params.space_id);
    qs.set("start", params.start);
    qs.set("end", params.end);
    if (params.calendar_id) qs.set("calendar_id", params.calendar_id);
    return request<FreeBusyResponse>(
      "GET",
      `/api/v1/calendar/freebusy?${qs.toString()}`,
      undefined,
      { signal },
    );
  },

  findCalendarFreeSlots: (
    params: {
      space_id: string;
      start: string;
      end: string;
      duration_minutes?: number;
      calendar_id?: string;
      timezone?: string;
      work_start_hour?: number;
      work_end_hour?: number;
      max_results?: number;
    },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    qs.set("space_id", params.space_id);
    qs.set("start", params.start);
    qs.set("end", params.end);
    qs.set("duration_minutes", String(params.duration_minutes ?? 30));
    if (params.calendar_id) qs.set("calendar_id", params.calendar_id);
    if (params.timezone) qs.set("timezone", params.timezone);
    if (params.work_start_hour !== undefined) {
      qs.set("work_start_hour", String(params.work_start_hour));
    }
    if (params.work_end_hour !== undefined) {
      qs.set("work_end_hour", String(params.work_end_hour));
    }
    if (params.max_results !== undefined) {
      qs.set("max_results", String(params.max_results));
    }
    return request<FindFreeSlotsResponse>(
      "GET",
      `/api/v1/calendar/free-slots?${qs.toString()}`,
      undefined,
      { signal },
    );
  },

  importCalendarIcs: (body: ImportIcsRequest) =>
    request<ImportIcsResponse>("POST", "/api/v1/calendar/import.ics", body),

  exportCalendarIcs: (calendarId: string, signal?: AbortSignal) =>
    requestText(
      "GET",
      `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}/export.ics`,
      { signal, accept: "text/calendar, text/plain" },
    ),

  /* ── ZCode Gateway Models Catalog ─────────────────────────────────── */
  listGatewayModels: async (signal?: AbortSignal): Promise<GatewayModelsResponse> => {
    try {
      const raw = await request<GatewayModelsResponse | GatewayModelItem[]>(
        "GET",
        "/api/v1/gateway/models",
        undefined,
        { signal },
      );
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
      return { models: list };
    } catch {
      // Graceful fallback to existing `/api/v1/providers` endpoint if gateway models catalog is unavailable
      try {
        const providers = await request<
          {
            id: string;
            name: string;
            kind: string;
            default_model?: string;
            models?: string[];
            is_default?: boolean;
            enabled?: boolean;
          }[]
        >("GET", "/api/v1/providers", undefined, { signal });
        if (!Array.isArray(providers)) return { models: [] };
        const fallbackModels: GatewayModelItem[] = [];
        for (const p of providers) {
          if (p.enabled === false) continue;
          const ids = new Set<string>();
          if (p.default_model) ids.add(p.default_model);
          for (const m of p.models ?? []) {
            if (m) ids.add(m);
          }
          for (const modelId of ids) {
            const lower = modelId.toLowerCase();
            const thinking =
              lower.includes("claude") ||
              lower.includes("o1") ||
              lower.includes("o3") ||
              lower.includes("r1") ||
              lower.includes("thinking") ||
              lower.includes("reasoner") ||
              lower.includes("gemini-2.5") ||
              lower.includes("gemini-3") ||
              lower.includes("glm-5");
            fallbackModels.push({
              id: modelId,
              display_name: modelId,
              provider_id: p.id,
              provider_name: p.name,
              provider_kind: p.kind,
              capabilities: {
                thinking,
                vision: lower.includes("claude") || lower.includes("gpt-4") || lower.includes("gemini"),
                tool_use: true,
              },
              context_window: 128_000,
              supported_effort_levels: thinking ? ["off", "low", "medium", "high"] : [],
              default_effort: thinking ? "medium" : null,
              is_default: Boolean(p.is_default && modelId === p.default_model),
            });
          }
        }
        return { models: fallbackModels };
      } catch {
        return { models: [] };
      }
    }
  },
};
