import { requestJSON, signalInit, unwrapItems, type ApiRequestOptions } from "../lib/http.ts";

export type BackingKind = "native_table" | "vfs_asset" | "external_projection";

export type PropertyType =
  | "text"
  | "number"
  | "integer"
  | "currency"
  | "percent"
  | "boolean"
  | "date"
  | "datetime"
  | "single_select"
  | "multi_select"
  | "json"
  | "formula"
  | "object_ref"
  | "uri";

export type PropertySensitivity = "public" | "internal" | "restricted" | "confidential";

export type LinkCardinality = "one_to_one" | "one_to_many" | "many_to_one" | "many_to_many";

export type LinkStorageKind = "join" | "link_table";

export type ActionParamType =
  | "text"
  | "number"
  | "integer"
  | "currency"
  | "percent"
  | "boolean"
  | "date"
  | "datetime"
  | "json"
  | "object_ref"
  | "uri"
  | "string_list";

export type ActionEffectKind =
  | "mutate_object"
  | "create_object"
  | "delete_object"
  | "create_link"
  | "delete_link"
  | "connector_writeback"
  | "emit_event"
  | "wire_function";

export type ConnectorDriverKind =
  | "postgres"
  | "mysql"
  | "sqlserver"
  | "rest_api"
  | "s3"
  | "webdav"
  | "local_fs"
  | "mock_erp"
  | "wire_sidecar";

export type SyncMode = "full_refresh" | "incremental_cursor" | "webhook_cdc";

export type WritebackStatus =
  | "pending"
  | "executing"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "dead_letter"
  | "compensated";

export type ActionRiskLevel = "low" | "medium" | "high" | "critical";

export interface OntologyBackingDef {
  kind: BackingKind;
  tableSlug?: string;
  connector?: string;
  sourceTable?: string;
  syncMode?: SyncMode;
  cursorColumn?: string;
  syncInterval?: string;
  pathGlob?: string;
}

export interface OntologyPropertyDef {
  key: string;
  displayName?: Record<string, string>;
  description?: string;
  type: PropertyType;
  required?: boolean;
  indexed?: boolean;
  unique?: boolean;
  sensitivity?: PropertySensitivity;
  expr?: string;
  objectType?: string;
  enumValues?: string[];
  default?: unknown;
}

export interface OntologyPropertyMaskDef {
  property: string;
  allowWhen: string;
  maskValue?: unknown;
}

export interface OntologyObjectPoliciesDef {
  rowFilter?: string;
  propertyMasks?: OntologyPropertyMaskDef[];
}

export interface OntologyObjectTypeDef {
  id: string;
  displayName?: Record<string, string>;
  description?: string;
  implements?: string[];
  backing: OntologyBackingDef;
  primaryKey?: string;
  titleProperty?: string;
  properties: OntologyPropertyDef[];
  policies?: OntologyObjectPoliciesDef;
}

export interface OntologyLinkTypeDef {
  id: string;
  displayName?: Record<string, string>;
  description?: string;
  from: string;
  to: string;
  cardinality: LinkCardinality;
  join?: { fromProperty: string; toProperty: string };
  storage?: LinkStorageKind;
}

export interface OntologyActionParamDef {
  name: string;
  displayName?: Record<string, string>;
  description?: string;
  type: ActionParamType;
  objectType?: string;
  required?: boolean;
  default?: unknown;
}

export interface OntologyActionValidationDef {
  expr: string;
  message: string;
}

export interface OntologyActionHITLDef {
  alwaysRequire?: boolean;
  requireApprovalWhen?: string;
  approverRoles?: string[];
}

export interface OntologyActionEffectDef {
  kind: ActionEffectKind;
  target?: string;
  objectType?: string;
  linkType?: string;
  connector?: string;
  operation?: string;
  type?: string;
  pluginSlug?: string;
  functionName?: string;
}

export interface OntologyActionTypeDef {
  id: string;
  displayName?: Record<string, string>;
  description?: string;
  riskLevel?: ActionRiskLevel;
  parameters?: OntologyActionParamDef[];
  validations?: OntologyActionValidationDef[];
  hitl?: OntologyActionHITLDef;
  effects: OntologyActionEffectDef[];
}

export interface OntologySchemaSummary {
  schemaVersion: string;
  namespace: string;
  description?: string;
  revision?: number;
  updatedAt?: string;
  objectTypes: OntologyObjectTypeDef[];
  linkTypes?: OntologyLinkTypeDef[];
  actionTypes?: OntologyActionTypeDef[];
}

export interface OntologyObjectRecord {
  id?: string;
  uri?: string;
  object_type?: string;
  properties: Record<string, unknown>;
  masked_properties?: string[];
  lineage?: {
    source_system?: string;
    source_table?: string;
    source_pk?: string;
    synced_at?: string;
  };
}

export interface OntologyFilterClause {
  property: string;
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "contains";
  value?: unknown;
}

export interface OntologySortClause {
  property: string;
  desc?: boolean;
}

export interface OntologyAggregateSpec {
  alias: string;
  op: "count" | "sum" | "avg" | "min" | "max";
  property?: string;
}

export interface OntologyQueryRequest {
  space_slug: string;
  namespace: string;
  object_type: string;
  filters?: OntologyFilterClause[];
  where?: Record<string, unknown>;
  sort?: OntologySortClause[];
  aggregates?: OntologyAggregateSpec[];
  limit?: number;
  offset?: number;
}

export interface OntologyQueryResponse {
  items: OntologyObjectRecord[];
  total: number;
  masked_fields?: string[];
  osp_applied?: boolean;
}

export interface OntologyActionExecuteRequest {
  space_slug: string;
  namespace: string;
  action_type: string;
  params: Record<string, unknown>;
  dry_run?: boolean;
}

export interface OntologyActionDiffEntry {
  target?: string;
  field?: string;
  before?: unknown;
  after?: unknown;
  patch?: unknown;
  operation?: string;
  summary?: string;
}

export interface OntologyActionExecuteResponse {
  status: "succeeded" | "executed" | "dry_run" | "pending_approval" | "rejected" | "failed";
  approval_id?: string;
  approval_status?: string;
  audit_id?: string;
  message?: string;
  diff?: OntologyActionDiffEntry[];
  effects_applied?: number;
  result?: Record<string, unknown>;
}

export interface ConnectorSourceItem {
  id: string;
  slug: string;
  name: string;
  driver: ConnectorDriverKind;
  sync_mode: SyncMode;
  status: string;
  source_table?: string;
  cursor_column?: string;
  cursor_value?: string;
  rows_projected?: number;
  last_synced_at?: string;
  last_error?: string;
  supports_writeback?: boolean;
}

export interface ConnectorSyncRunItem {
  id: string;
  connector_id: string;
  status: string;
  rows_upserted?: number;
  rows_deleted?: number;
  cursor_value?: string;
  started_at?: string;
  finished_at?: string;
  error?: string;
}

export interface ConnectorWritebackOutboxItem {
  id: string;
  connector_id: string;
  connector_slug?: string;
  operation: string;
  status: WritebackStatus;
  attempt_count: number;
  approval_id?: string;
  audit_ref?: string;
  idempotency_key?: string;
  last_error?: string;
  next_retry_at?: string;
  created_at?: string;
  updated_at?: string;
}

export interface TriggerSyncResponse {
  run_id?: string;
  status: string;
  rows_upserted?: number;
  rows_deleted?: number;
}

function buildSpaceQuery(spaceSlug?: string, extra?: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  if (spaceSlug?.trim()) params.set("space_slug", spaceSlug.trim());
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v && v.trim()) params.set(k, v.trim());
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function normalizeObjectRecord(raw: unknown): OntologyObjectRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { properties: {} };
  }
  const rec = raw as Record<string, unknown>;
  const props =
    rec.properties && typeof rec.properties === "object" && !Array.isArray(rec.properties)
      ? (rec.properties as Record<string, unknown>)
      : rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
        ? (rec.data as Record<string, unknown>)
        : rec;
  return {
    id: typeof rec.id === "string" ? rec.id : undefined,
    uri: typeof rec.uri === "string" ? rec.uri : undefined,
    object_type: typeof rec.object_type === "string" ? rec.object_type : undefined,
    properties: props,
    masked_properties: Array.isArray(rec.masked_properties)
      ? rec.masked_properties.filter((v): v is string => typeof v === "string")
      : undefined,
    lineage:
      rec.lineage && typeof rec.lineage === "object" && !Array.isArray(rec.lineage)
        ? (rec.lineage as OntologyObjectRecord["lineage"])
        : undefined,
  };
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function normalizeSchema(raw: unknown): OntologySchemaSummary | null {
  if (!isPlainRecord(raw)) return null;
  const inner = isPlainRecord(raw.effective_schema)
    ? raw.effective_schema
    : isPlainRecord(raw.base_schema)
      ? raw.base_schema
      : isPlainRecord(raw.schema)
        ? raw.schema
        : raw;
  const ns =
    typeof inner.namespace === "string"
      ? inner.namespace
      : typeof raw.namespace === "string"
        ? raw.namespace
        : "";
  if (!ns) return null;
  const objectTypes = Array.isArray(inner.objectTypes)
    ? (inner.objectTypes as OntologyObjectTypeDef[])
    : Array.isArray(inner.object_types)
      ? (inner.object_types as OntologyObjectTypeDef[])
      : [];
  const linkTypes = Array.isArray(inner.linkTypes)
    ? (inner.linkTypes as OntologyLinkTypeDef[])
    : Array.isArray(inner.link_types)
      ? (inner.link_types as OntologyLinkTypeDef[])
      : [];
  const actionTypes = Array.isArray(inner.actionTypes)
    ? (inner.actionTypes as OntologyActionTypeDef[])
    : Array.isArray(inner.action_types)
      ? (inner.action_types as OntologyActionTypeDef[])
      : [];
  const version =
    typeof raw.version === "number"
      ? raw.version
      : typeof raw.revision === "number"
        ? raw.revision
        : undefined;
  return {
    schemaVersion:
      typeof inner.schemaVersion === "string"
        ? inner.schemaVersion
        : typeof inner.schema_version === "string"
          ? inner.schema_version
          : "fdbase.ontology/v1",
    namespace: ns,
    description: typeof inner.description === "string" ? inner.description : undefined,
    revision: version,
    updatedAt:
      typeof raw.updated_at === "string"
        ? raw.updated_at
        : typeof inner.updatedAt === "string"
          ? inner.updatedAt
          : undefined,
    objectTypes,
    linkTypes,
    actionTypes,
  };
}

function normalizeActionDiff(rawDiff: unknown): OntologyActionDiffEntry[] | undefined {
  if (!Array.isArray(rawDiff)) return undefined;
  const out: OntologyActionDiffEntry[] = [];
  for (const item of rawDiff) {
    if (!isPlainRecord(item)) continue;
    const objectType = typeof item.object_type === "string" ? item.object_type : undefined;
    const objectId = typeof item.object_id === "string" ? item.object_id : undefined;
    const derivedTarget =
      typeof item.target === "string"
        ? item.target
        : objectType && objectId
          ? `${objectType}/${objectId}`
          : (objectType ?? objectId);
    out.push({
      target: derivedTarget,
      field: typeof item.field === "string" ? item.field : undefined,
      before: item.before,
      after: item.after ?? item.patch,
      patch: item.patch,
      operation:
        typeof item.operation === "string"
          ? item.operation
          : typeof item.kind === "string"
            ? item.kind
            : undefined,
      summary: typeof item.summary === "string" ? item.summary : undefined,
    });
  }
  return out;
}

function normalizeConnectorSource(raw: unknown): ConnectorSourceItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!id) return null;
  const cursorState = isPlainRecord(raw.cursor_state) ? raw.cursor_state : undefined;
  const cfg = isPlainRecord(raw.config) ? raw.config : undefined;
  return {
    id,
    slug: typeof raw.slug === "string" ? raw.slug : id,
    name: typeof raw.name === "string" ? raw.name : typeof raw.slug === "string" ? raw.slug : id,
    driver: (typeof raw.driver === "string" ? raw.driver : "rest_api") as ConnectorDriverKind,
    sync_mode: (typeof raw.sync_mode === "string"
      ? raw.sync_mode
      : "incremental_cursor") as SyncMode,
    status: typeof raw.status === "string" ? raw.status : "ready",
    source_table:
      typeof raw.source_table === "string"
        ? raw.source_table
        : typeof cfg?.source_table === "string"
          ? cfg.source_table
          : undefined,
    cursor_column:
      typeof raw.cursor_column === "string"
        ? raw.cursor_column
        : typeof cursorState?.column === "string"
          ? cursorState.column
          : undefined,
    cursor_value:
      typeof raw.cursor_value === "string"
        ? raw.cursor_value
        : typeof cursorState?.value === "string"
          ? cursorState.value
          : undefined,
    rows_projected: typeof raw.rows_projected === "number" ? raw.rows_projected : undefined,
    last_synced_at: typeof raw.last_synced_at === "string" ? raw.last_synced_at : undefined,
    last_error: typeof raw.last_error === "string" ? raw.last_error : undefined,
    supports_writeback:
      typeof raw.supports_writeback === "boolean" ? raw.supports_writeback : undefined,
  };
}

function buildCanonicalFilters(req: OntologyQueryRequest): OntologyFilterClause[] | undefined {
  const clauses: OntologyFilterClause[] = [];
  if (Array.isArray(req.filters)) {
    for (const f of req.filters) {
      if (f && typeof f.property === "string" && f.property.trim()) {
        clauses.push(f);
      }
    }
  }
  if (req.where && isPlainRecord(req.where)) {
    for (const [property, value] of Object.entries(req.where)) {
      if (property && value !== undefined) {
        clauses.push({ property, op: "eq", value });
      }
    }
  }
  return clauses.length > 0 ? clauses : undefined;
}

export const ontologyApi = {
  async listSchemas(
    spaceSlug: string,
    options?: ApiRequestOptions,
  ): Promise<OntologySchemaSummary[]> {
    const slug = spaceSlug?.trim();
    if (!slug) return [];
    const data = await requestJSON<{ items?: unknown[]; schemas?: unknown[] } | unknown[]>(
      `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/schemas`,
      signalInit(options),
    );
    const list = Array.isArray(data)
      ? data
      : Array.isArray(data?.items)
        ? data.items
        : Array.isArray(data?.schemas)
          ? data.schemas
          : [];
    const out: OntologySchemaSummary[] = [];
    for (const item of list) {
      const normalized = normalizeSchema(item);
      if (normalized) out.push(normalized);
    }
    return out;
  },

  async queryObjects(
    req: OntologyQueryRequest,
    options?: ApiRequestOptions,
  ): Promise<OntologyQueryResponse> {
    const slug = req.space_slug?.trim();
    if (!slug) {
      return { items: [], total: 0 };
    }
    const url = `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/namespaces/${encodeURIComponent(req.namespace)}/objects/${encodeURIComponent(req.object_type)}/query`;
    const filters = buildCanonicalFilters(req);
    const data = await requestJSON<{
      items?: unknown[];
      objects?: unknown[];
      total?: number;
      masked_fields?: string[];
      osp_applied?: boolean;
    }>(url, {
      method: "POST",
      body: JSON.stringify({
        ...(filters ? { filters } : {}),
        ...(req.sort && req.sort.length > 0 ? { sort: req.sort } : {}),
        ...(req.aggregates && req.aggregates.length > 0 ? { aggregates: req.aggregates } : {}),
        limit: req.limit ?? 25,
        offset: req.offset ?? 0,
      }),
      ...signalInit(options),
    });
    const rawItems = Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.objects)
        ? data.objects
        : [];
    const items = rawItems.map(normalizeObjectRecord);
    return {
      items,
      total: typeof data?.total === "number" ? data.total : items.length,
      masked_fields: Array.isArray(data?.masked_fields) ? data.masked_fields : undefined,
      osp_applied: Boolean(data?.osp_applied),
    };
  },

  async executeAction(
    req: OntologyActionExecuteRequest,
    options?: ApiRequestOptions,
  ): Promise<OntologyActionExecuteResponse> {
    const slug = req.space_slug?.trim();
    if (!slug) {
      return { status: "failed", message: "space_slug is required" };
    }
    const url = `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/namespaces/${encodeURIComponent(req.namespace)}/actions/${encodeURIComponent(req.action_type)}/execute`;
    const data = await requestJSON<
      OntologyActionExecuteResponse & {
        execution_id?: string;
        staging_diff?: unknown;
        effects_result?: Record<string, unknown> | unknown[];
        validation_errors?: Array<string | { expr?: string; message?: string }>;
        error?: string;
      }
    >(url, {
      method: "POST",
      body: JSON.stringify({
        parameters: req.params,
        dry_run: Boolean(req.dry_run),
      }),
      ...signalInit(options),
    });
    const validationMsg =
      Array.isArray(data?.validation_errors) && data.validation_errors.length > 0
        ? data.validation_errors
            .map((v) =>
              typeof v === "string"
                ? v
                : isPlainRecord(v) && typeof v.message === "string"
                  ? v.message
                  : "",
            )
            .filter(Boolean)
            .join("; ") || undefined
        : undefined;
    const rawDiff = data?.staging_diff ?? data?.diff;
    const effectsResult = isPlainRecord(data?.effects_result)
      ? data.effects_result
      : isPlainRecord(data?.result)
        ? data.result
        : undefined;
    const effectsApplied =
      typeof data?.effects_applied === "number"
        ? data.effects_applied
        : Array.isArray(data?.effects_result)
          ? data.effects_result.length
          : undefined;
    return {
      status: data?.status ?? (req.dry_run ? "dry_run" : "succeeded"),
      approval_id: data?.approval_id,
      approval_status: data?.approval_status,
      audit_id: data?.audit_id ?? data?.execution_id,
      message: data?.message ?? data?.error ?? validationMsg,
      diff: normalizeActionDiff(rawDiff),
      effects_applied: effectsApplied,
      result: effectsResult,
    };
  },

  async listConnectors(
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<ConnectorSourceItem[]> {
    const data = await requestJSON<{ items?: unknown[] } | unknown[]>(
      `/api/v1/connectors/sources${buildSpaceQuery(spaceSlug)}`,
      signalInit(options),
    );
    const rawList = unwrapItems(data);
    const out: ConnectorSourceItem[] = [];
    for (const item of rawList) {
      const normalized = normalizeConnectorSource(item);
      if (normalized) out.push(normalized);
    }
    return out;
  },

  async triggerConnectorSync(
    connectorId: string,
    spaceSlug?: string,
  ): Promise<TriggerSyncResponse> {
    const data = await requestJSON<TriggerSyncResponse & { id?: string }>(
      `/api/v1/connectors/sources/${encodeURIComponent(connectorId)}/sync${buildSpaceQuery(spaceSlug)}`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    return {
      run_id: data?.run_id ?? data?.id,
      status: data?.status ?? "succeeded",
      rows_upserted: data?.rows_upserted,
      rows_deleted: data?.rows_deleted,
    };
  },

  async listConnectorRuns(
    connectorId: string,
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<ConnectorSyncRunItem[]> {
    const data = await requestJSON<{ items?: ConnectorSyncRunItem[] } | ConnectorSyncRunItem[]>(
      `/api/v1/connectors/sources/${encodeURIComponent(connectorId)}/runs${buildSpaceQuery(spaceSlug)}`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async listWritebackOutbox(
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<ConnectorWritebackOutboxItem[]> {
    const data = await requestJSON<
      { items?: ConnectorWritebackOutboxItem[] } | ConnectorWritebackOutboxItem[]
    >(`/api/v1/connectors/writebacks${buildSpaceQuery(spaceSlug)}`, signalInit(options));
    return unwrapItems(data);
  },

  async retryWritebackItem(outboxId: string, spaceSlug?: string): Promise<{ status?: string }> {
    return requestJSON<{ status?: string }>(
      `/api/v1/connectors/writebacks/${encodeURIComponent(outboxId)}/retry${buildSpaceQuery(spaceSlug)}`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },
};
