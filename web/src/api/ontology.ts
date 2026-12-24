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

export interface OntologyQueryRequest {
  space_slug?: string;
  namespace: string;
  object_type: string;
  search?: string;
  where?: Record<string, unknown>;
  include?: string[];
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
  space_slug?: string;
  namespace: string;
  action_type: string;
  params: Record<string, unknown>;
  dry_run?: boolean;
  reason?: string;
}

export interface OntologyActionDiffEntry {
  target?: string;
  field?: string;
  before?: unknown;
  after?: unknown;
  operation?: string;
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

function normalizeSchema(raw: unknown): OntologySchemaSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const inner =
    obj.schema && typeof obj.schema === "object" && !Array.isArray(obj.schema)
      ? (obj.schema as Record<string, unknown>)
      : obj;
  const ns =
    typeof inner.namespace === "string"
      ? inner.namespace
      : typeof obj.namespace === "string"
        ? obj.namespace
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
  return {
    schemaVersion:
      typeof inner.schemaVersion === "string"
        ? inner.schemaVersion
        : typeof inner.schema_version === "string"
          ? inner.schema_version
          : "fdbase.ontology/v1",
    namespace: ns,
    description: typeof inner.description === "string" ? inner.description : undefined,
    revision: typeof obj.revision === "number" ? obj.revision : undefined,
    updatedAt:
      typeof obj.updated_at === "string"
        ? obj.updated_at
        : typeof inner.updatedAt === "string"
          ? inner.updatedAt
          : undefined,
    objectTypes,
    linkTypes,
    actionTypes,
  };
}

export const ontologyApi = {
  async listSchemas(
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<OntologySchemaSummary[]> {
    const data = await requestJSON<{ items?: unknown[]; schemas?: unknown[] } | unknown[]>(
      `/api/v1/ontology/schemas${buildSpaceQuery(spaceSlug)}`,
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
    const url = `/api/v1/ontology/${encodeURIComponent(req.namespace)}/objects/${encodeURIComponent(req.object_type)}/query${buildSpaceQuery(req.space_slug)}`;
    const data = await requestJSON<{
      items?: unknown[];
      objects?: unknown[];
      total?: number;
      masked_fields?: string[];
      osp_applied?: boolean;
    }>(url, {
      method: "POST",
      body: JSON.stringify({
        ...(req.search?.trim() ? { search: req.search.trim() } : {}),
        ...(req.where ? { where: req.where } : {}),
        ...(req.include && req.include.length > 0 ? { include: req.include } : {}),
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
    const url = `/api/v1/ontology/${encodeURIComponent(req.namespace)}/actions/${encodeURIComponent(req.action_type)}/execute${buildSpaceQuery(req.space_slug)}`;
    const data = await requestJSON<OntologyActionExecuteResponse>(url, {
      method: "POST",
      body: JSON.stringify({
        params: req.params,
        dry_run: Boolean(req.dry_run),
        ...(req.reason?.trim() ? { reason: req.reason.trim() } : {}),
      }),
      ...signalInit(options),
    });
    return {
      status: data?.status ?? (req.dry_run ? "dry_run" : "succeeded"),
      approval_id: data?.approval_id,
      approval_status: data?.approval_status,
      audit_id: data?.audit_id,
      message: data?.message,
      diff: Array.isArray(data?.diff) ? data.diff : undefined,
      effects_applied: data?.effects_applied,
      result: data?.result,
    };
  },

  async listConnectors(
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<ConnectorSourceItem[]> {
    const data = await requestJSON<{ items?: ConnectorSourceItem[] } | ConnectorSourceItem[]>(
      `/api/v1/connectors${buildSpaceQuery(spaceSlug)}`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async triggerConnectorSync(
    connectorId: string,
    spaceSlug?: string,
  ): Promise<TriggerSyncResponse> {
    return requestJSON<TriggerSyncResponse>(
      `/api/v1/connectors/${encodeURIComponent(connectorId)}/sync${buildSpaceQuery(spaceSlug)}`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },

  async listConnectorRuns(
    connectorId: string,
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<ConnectorSyncRunItem[]> {
    const data = await requestJSON<{ items?: ConnectorSyncRunItem[] } | ConnectorSyncRunItem[]>(
      `/api/v1/connectors/${encodeURIComponent(connectorId)}/runs${buildSpaceQuery(spaceSlug)}`,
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
    >(`/api/v1/connectors/outbox${buildSpaceQuery(spaceSlug)}`, signalInit(options));
    return unwrapItems(data);
  },

  async retryWritebackItem(outboxId: string, spaceSlug?: string): Promise<{ status?: string }> {
    return requestJSON<{ status?: string }>(
      `/api/v1/connectors/outbox/${encodeURIComponent(outboxId)}/retry${buildSpaceQuery(spaceSlug)}`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },
};
