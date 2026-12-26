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
  aggregates?: Record<string, unknown>;
  masked_fields?: string[];
  osp_applied?: boolean;
}

export interface OntologyBatchQueryItem {
  key?: string;
  space_slug?: string;
  namespace: string;
  object_type: string;
  filters?: OntologyFilterClause[];
  where?: Record<string, unknown>;
  sort?: OntologySortClause[];
  aggregates?: OntologyAggregateSpec[];
  limit?: number;
  offset?: number;
}

export interface OntologyBatchQueryResultItem {
  key?: string;
  space_slug?: string;
  namespace?: string;
  object_type?: string;
  result?: OntologyQueryResponse;
  error?: string;
}

export interface OntologyBatchQueryResponse {
  results: OntologyBatchQueryResultItem[];
}

export interface OntologyActionExecuteRequest {
  space_slug: string;
  namespace: string;
  action_type: string;
  params: Record<string, unknown>;
  dry_run?: boolean;
  reason?: string;
}

export interface OntologyStagingDiffItem {
  index?: number;
  kind?: string;
  object_type?: string;
  object_id?: string;
  object_uri?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  patch?: Record<string, unknown>;
  link_type?: string;
  from_id?: string;
  to_id?: string;
  connector?: string;
  operation?: string;
  event_type?: string;
  plugin_slug?: string;
  function_name?: string;
  target?: string;
  field?: string;
  summary?: string;
}

export interface OntologyEffectOutcome {
  index: number;
  kind: string;
  status: string;
  object_uri?: string;
  event_id?: string;
  external_ref?: string;
  message?: string;
  output?: Record<string, unknown>;
}

export interface OntologyValidationFailure {
  expr: string;
  message: string;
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
  execution_id?: string;
  action_uri?: string;
  requires_approval?: boolean;
  approver_roles?: string[];
  message?: string;
  diff?: OntologyActionDiffEntry[];
  effects_applied?: number;
  effects_result?: OntologyEffectOutcome[];
  result?: Record<string, unknown>;
}

export interface OntologySchemaDiff {
  namespace: string;
  from_version: number;
  to_version: number;
  added_objects?: string[] | null;
  updated_objects?: string[] | null;
  removed_objects?: string[] | null;
  added_links?: string[] | null;
  updated_links?: string[] | null;
  removed_links?: string[] | null;
  added_actions?: string[] | null;
  updated_actions?: string[] | null;
  removed_actions?: string[] | null;
  preserved_tenant_overrides?: string[] | null;
}

export interface OntologySchemaRecord {
  id: string;
  org_id: string;
  space_id: string;
  space_slug?: string;
  namespace: string;
  version: number;
  schema_version: string;
  base_schema: OntologySchemaSummary;
  effective_schema: OntologySchemaSummary;
  tenant_overlay?: Record<string, unknown>;
  overridden_keys?: string[] | null;
  status: string;
  checksum: string;
  created_by?: string;
  created_at: string;
  updated_at: string;
}

export interface OntologyDeploymentItem {
  id: string;
  schema_id: string;
  space_id: string;
  namespace: string;
  version: number;
  base_schema: OntologySchemaSummary;
  effective_schema: OntologySchemaSummary;
  tenant_overlay?: Record<string, unknown>;
  diff_summary: OntologySchemaDiff;
  deployed_by?: string;
  deployed_at: string;
}

export interface OntologySchemaUpsertRequest {
  raw?: string;
  schema?: OntologySchemaSummary;
}

export interface OntologySchemaPlanResponse {
  diff: OntologySchemaDiff;
  effective_schema: OntologySchemaSummary;
}

export interface OntologySchemaUpsertResponse {
  record: OntologySchemaRecord;
  diff: OntologySchemaDiff;
}

export interface OntologyLinkEdge {
  link_type: string;
  from_id: string;
  from_uri: string;
  to_id: string;
  to_uri: string;
}

export interface OntologyTraverseLinksRequest {
  space_slug: string;
  namespace: string;
  link_type: string;
  from_ids: string[];
  link_path?: string[];
  limit?: number;
}

export interface OntologyTraverseLinksResponse {
  namespace: string;
  link_path: string[];
  from_object_type: string;
  to_object_type: string;
  items: OntologyObjectRecord[];
  edges: OntologyLinkEdge[];
}

export interface OntologyActionExecutionRecord {
  id: string;
  org_id: string;
  space_id: string;
  namespace: string;
  action_type: string;
  status: string;
  actor_id: string;
  actor_role: string;
  approval_id?: string;
  parameters?: Record<string, unknown>;
  staging_diff?: OntologyStagingDiffItem[] | null;
  snapshot_before?: OntologyStagingDiffItem[] | null;
  effects_result?: OntologyEffectOutcome[] | null;
  error_message?: string;
  created_at: string;
  completed_at?: string;
}

export interface ConnectorSyncCursor {
  column?: string;
  value?: string;
  opaque_token?: string;
  updated_at?: string;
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
  cursor_state?: ConnectorSyncCursor;
  rows_projected?: number;
  last_synced_at?: string;
  last_error?: string;
  supports_writeback?: boolean;
  sync_interval_sec?: number;
  writeback_operations?: string[];
  egress_domains?: string[];
  config?: Record<string, unknown>;
  has_secrets?: boolean;
  secret_keys?: string[];
}

export interface CreateConnectorSourceRequest {
  slug: string;
  name: string;
  driver: ConnectorDriverKind | string;
  source_table: string;
  space_slug?: string;
  space_id?: string;
  plugin_slug?: string;
  sync_mode?: SyncMode;
  cursor_column?: string;
  sync_interval_sec?: number;
  supports_writeback?: boolean;
  writeback_operations?: string[];
  egress_domains?: string[];
  config?: Record<string, unknown>;
  secrets?: Record<string, string>;
}

export interface UpdateConnectorSourceRequest {
  name?: string;
  source_table?: string;
  sync_mode?: SyncMode;
  cursor_column?: string;
  sync_interval_sec?: number;
  status?: string;
  supports_writeback?: boolean;
  writeback_operations?: string[];
  egress_domains?: string[];
  config?: Record<string, unknown>;
  secrets?: Record<string, string>;
  clear_secrets?: boolean;
}

export interface DeleteConnectorSourceResponse {
  deleted: boolean;
  id: string;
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

interface WireObjectInstance {
  id?: string;
  uri?: string;
  object_type?: string;
  properties?: Record<string, unknown>;
  data?: Record<string, unknown>;
  masked_properties?: string[];
  lineage?: OntologyObjectRecord["lineage"];
}

interface WireSchemaEnvelope {
  namespace?: string;
  version?: number;
  revision?: number;
  updated_at?: string;
  schemaVersion?: string;
  schema_version?: string;
  description?: string;
  updatedAt?: string;
  objectTypes?: OntologyObjectTypeDef[];
  object_types?: OntologyObjectTypeDef[];
  linkTypes?: OntologyLinkTypeDef[];
  link_types?: OntologyLinkTypeDef[];
  actionTypes?: OntologyActionTypeDef[];
  action_types?: OntologyActionTypeDef[];
  effective_schema?: WireSchemaEnvelope;
  base_schema?: WireSchemaEnvelope;
  schema?: WireSchemaEnvelope;
}

interface WireActionExecuteResponse {
  status?: OntologyActionExecuteResponse["status"];
  approval_id?: string;
  approval_status?: string;
  audit_id?: string;
  execution_id?: string;
  action_uri?: string;
  requires_approval?: boolean;
  approver_roles?: string[];
  message?: string;
  error?: string;
  diff?: OntologyStagingDiffItem[];
  staging_diff?: OntologyStagingDiffItem[];
  effects_applied?: number;
  effects_result?: OntologyEffectOutcome[] | Record<string, unknown>;
  result?: Record<string, unknown>;
  validation_errors?: Array<string | OntologyValidationFailure>;
}

interface WireConnectorSource {
  id?: string;
  slug?: string;
  name?: string;
  driver?: string;
  sync_mode?: string;
  status?: string;
  source_table?: string;
  cursor_column?: string;
  cursor_value?: string;
  cursor_state?: ConnectorSyncCursor;
  rows_projected?: number;
  last_synced_at?: string;
  last_error?: string;
  supports_writeback?: boolean;
  sync_interval_sec?: number;
  writeback_operations?: string[] | null;
  egress_domains?: string[] | null;
  config?: Record<string, unknown>;
  has_secrets?: boolean;
  secret_keys?: string[] | null;
}

function normalizeObjectRecord(raw: WireObjectInstance | null | undefined): OntologyObjectRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { properties: {} };
  }
  const props =
    raw.properties && typeof raw.properties === "object" && !Array.isArray(raw.properties)
      ? raw.properties
      : raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)
        ? raw.data
        : {};
  return {
    id: typeof raw.id === "string" ? raw.id : undefined,
    uri: typeof raw.uri === "string" ? raw.uri : undefined,
    object_type: typeof raw.object_type === "string" ? raw.object_type : undefined,
    properties: props,
    masked_properties: Array.isArray(raw.masked_properties)
      ? raw.masked_properties.filter((v): v is string => typeof v === "string")
      : undefined,
    lineage:
      raw.lineage && typeof raw.lineage === "object" && !Array.isArray(raw.lineage)
        ? raw.lineage
        : undefined,
  };
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function normalizeSchema(raw: WireSchemaEnvelope | null | undefined): OntologySchemaSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const inner = raw.effective_schema ?? raw.base_schema ?? raw.schema ?? raw;
  const ns = inner.namespace || raw.namespace || "";
  if (!ns) return null;
  const objectTypes = inner.objectTypes ?? inner.object_types ?? [];
  const linkTypes = inner.linkTypes ?? inner.link_types ?? [];
  const actionTypes = inner.actionTypes ?? inner.action_types ?? [];
  const version =
    typeof raw.version === "number"
      ? raw.version
      : typeof raw.revision === "number"
        ? raw.revision
        : undefined;
  return {
    schemaVersion: inner.schemaVersion ?? inner.schema_version ?? "fdbase.ontology/v1",
    namespace: ns,
    description: inner.description,
    revision: version,
    updatedAt: raw.updated_at ?? inner.updatedAt,
    objectTypes,
    linkTypes,
    actionTypes,
  };
}

function normalizeActionDiff(
  rawDiff?: ReadonlyArray<OntologyStagingDiffItem> | null,
): OntologyActionDiffEntry[] | undefined {
  if (!Array.isArray(rawDiff)) return undefined;
  const out: OntologyActionDiffEntry[] = [];
  for (const item of rawDiff) {
    if (!item || typeof item !== "object") continue;
    const derivedTarget =
      item.target ??
      (item.object_type && item.object_id
        ? `${item.object_type}/${item.object_id}`
        : (item.object_type ?? item.object_id));
    out.push({
      target: derivedTarget,
      field: item.field,
      before: item.before,
      after: item.after ?? item.patch,
      patch: item.patch,
      operation: item.operation ?? item.kind,
      summary: item.summary,
    });
  }
  return out;
}

function normalizeConnectorSource(
  raw: WireConnectorSource | null | undefined,
): ConnectorSourceItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!id) return null;
  const cursorState = raw.cursor_state;
  const cfg = raw.config;
  return {
    id,
    slug: raw.slug || id,
    name: raw.name || raw.slug || id,
    driver: (raw.driver || "rest_api") as ConnectorDriverKind,
    sync_mode: (raw.sync_mode || "incremental_cursor") as SyncMode,
    status: raw.status || "ready",
    source_table:
      raw.source_table ?? (typeof cfg?.source_table === "string" ? cfg.source_table : undefined),
    cursor_column: raw.cursor_column ?? cursorState?.column,
    cursor_value: raw.cursor_value ?? cursorState?.value,
    cursor_state: cursorState,
    rows_projected: typeof raw.rows_projected === "number" ? raw.rows_projected : undefined,
    last_synced_at: raw.last_synced_at,
    last_error: raw.last_error,
    supports_writeback:
      typeof raw.supports_writeback === "boolean" ? raw.supports_writeback : undefined,
    sync_interval_sec:
      typeof raw.sync_interval_sec === "number" ? raw.sync_interval_sec : undefined,
    writeback_operations: Array.isArray(raw.writeback_operations)
      ? raw.writeback_operations
      : undefined,
    egress_domains: Array.isArray(raw.egress_domains) ? raw.egress_domains : undefined,
    config: cfg,
    has_secrets: typeof raw.has_secrets === "boolean" ? raw.has_secrets : undefined,
    secret_keys: Array.isArray(raw.secret_keys) ? raw.secret_keys : undefined,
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
    const data = await requestJSON<
      { items?: WireSchemaEnvelope[]; schemas?: WireSchemaEnvelope[] } | WireSchemaEnvelope[]
    >(`/api/v1/ontology/spaces/${encodeURIComponent(slug)}/schemas`, signalInit(options));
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

  async planSchema(
    spaceSlug: string,
    input: OntologySchemaUpsertRequest,
    options?: ApiRequestOptions,
  ): Promise<OntologySchemaPlanResponse> {
    const slug = spaceSlug.trim();
    const data = await requestJSON<{
      diff: OntologySchemaDiff;
      effective_schema: WireSchemaEnvelope;
    }>(`/api/v1/ontology/spaces/${encodeURIComponent(slug)}/schemas/plan`, {
      method: "POST",
      body: JSON.stringify(input),
      ...signalInit(options),
    });
    const effective = normalizeSchema(data.effective_schema);
    return {
      diff: data.diff,
      effective_schema: effective ?? (data.effective_schema as OntologySchemaSummary),
    };
  },

  async upsertSchema(
    spaceSlug: string,
    input: OntologySchemaUpsertRequest,
    options?: ApiRequestOptions,
  ): Promise<OntologySchemaUpsertResponse> {
    const slug = spaceSlug.trim();
    return requestJSON<OntologySchemaUpsertResponse>(
      `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/schemas`,
      {
        method: "POST",
        body: JSON.stringify(input),
        ...signalInit(options),
      },
    );
  },

  async listSchemaDeployments(
    spaceSlug: string,
    namespace: string,
    options?: ApiRequestOptions,
  ): Promise<OntologyDeploymentItem[]> {
    const slug = spaceSlug.trim();
    if (!slug || !namespace.trim()) return [];
    const data = await requestJSON<
      { items?: OntologyDeploymentItem[] | null } | OntologyDeploymentItem[]
    >(
      `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/schemas/${encodeURIComponent(namespace.trim())}/deployments`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async rollbackSchema(
    spaceSlug: string,
    namespace: string,
    targetVersion: number,
    options?: ApiRequestOptions,
  ): Promise<OntologySchemaUpsertResponse> {
    const slug = spaceSlug.trim();
    return requestJSON<OntologySchemaUpsertResponse>(
      `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/schemas/${encodeURIComponent(namespace.trim())}/rollback`,
      {
        method: "POST",
        body: JSON.stringify({ target_version: targetVersion }),
        ...signalInit(options),
      },
    );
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
      items?: WireObjectInstance[] | null;
      objects?: WireObjectInstance[] | null;
      total?: number;
      aggregates?: Record<string, unknown>;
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
      aggregates: isPlainRecord(data?.aggregates) ? data.aggregates : undefined,
      masked_fields: Array.isArray(data?.masked_fields) ? data.masked_fields : undefined,
      osp_applied: Boolean(data?.osp_applied),
    };
  },

  async batchQueryObjects(
    req: { space_slug?: string; queries: OntologyBatchQueryItem[] },
    options?: ApiRequestOptions,
  ): Promise<OntologyBatchQueryResponse> {
    if (!Array.isArray(req.queries) || req.queries.length === 0) {
      return { results: [] };
    }
    const payloadQueries = req.queries.map((q) => {
      const filters = buildCanonicalFilters({
        space_slug: q.space_slug ?? req.space_slug ?? "",
        namespace: q.namespace,
        object_type: q.object_type,
        filters: q.filters,
        where: q.where,
      });
      return {
        ...(q.key ? { key: q.key } : {}),
        ...(q.space_slug?.trim() ? { space_slug: q.space_slug.trim() } : {}),
        namespace: q.namespace,
        object_type: q.object_type,
        ...(filters ? { filters } : {}),
        ...(q.sort && q.sort.length > 0 ? { sort: q.sort } : {}),
        ...(q.aggregates && q.aggregates.length > 0 ? { aggregates: q.aggregates } : {}),
        limit: q.limit ?? 25,
        offset: q.offset ?? 0,
      };
    });
    const data = await requestJSON<{
      results?: Array<{
        key?: string;
        space_slug?: string;
        namespace?: string;
        object_type?: string;
        result?: {
          items?: WireObjectInstance[] | null;
          objects?: WireObjectInstance[] | null;
          total?: number;
          aggregates?: Record<string, unknown>;
          masked_fields?: string[];
          osp_applied?: boolean;
        };
        error?: string;
      }> | null;
    }>("/api/v1/ontology/batch-query", {
      method: "POST",
      body: JSON.stringify({
        ...(req.space_slug?.trim() ? { space_slug: req.space_slug.trim() } : {}),
        queries: payloadQueries,
      }),
      ...signalInit(options),
    });
    const rawResults = Array.isArray(data?.results) ? data.results : [];
    return {
      results: rawResults.map((entry) => {
        const r = entry?.result;
        if (!r) {
          return {
            key: entry?.key,
            space_slug: entry?.space_slug,
            namespace: entry?.namespace,
            object_type: entry?.object_type,
            error: entry?.error,
          };
        }
        const rawItems = Array.isArray(r.items)
          ? r.items
          : Array.isArray(r.objects)
            ? r.objects
            : [];
        const items = rawItems.map(normalizeObjectRecord);
        return {
          key: entry.key,
          space_slug: entry.space_slug,
          namespace: entry.namespace,
          object_type: entry.object_type,
          error: entry.error,
          result: {
            items,
            total: typeof r.total === "number" ? r.total : items.length,
            aggregates: isPlainRecord(r.aggregates) ? r.aggregates : undefined,
            masked_fields: Array.isArray(r.masked_fields) ? r.masked_fields : undefined,
            osp_applied: Boolean(r.osp_applied),
          },
        };
      }),
    };
  },

  async traverseLinks(
    req: OntologyTraverseLinksRequest,
    options?: ApiRequestOptions,
  ): Promise<OntologyTraverseLinksResponse> {
    const slug = req.space_slug.trim();
    const url = `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/namespaces/${encodeURIComponent(req.namespace)}/links/${encodeURIComponent(req.link_type)}/traverse`;
    const data = await requestJSON<{
      namespace: string;
      link_path?: string[] | null;
      from_object_type: string;
      to_object_type: string;
      items?: WireObjectInstance[] | null;
      edges?: OntologyLinkEdge[] | null;
    }>(url, {
      method: "POST",
      body: JSON.stringify({
        from_ids: req.from_ids,
        ...(req.link_path && req.link_path.length > 0 ? { link_path: req.link_path } : {}),
        ...(typeof req.limit === "number" ? { limit: req.limit } : {}),
      }),
      ...signalInit(options),
    });
    return {
      namespace: data.namespace ?? req.namespace,
      link_path: Array.isArray(data.link_path) ? data.link_path : [req.link_type],
      from_object_type: data.from_object_type ?? "",
      to_object_type: data.to_object_type ?? "",
      items: Array.isArray(data.items) ? data.items.map(normalizeObjectRecord) : [],
      edges: Array.isArray(data.edges) ? data.edges : [],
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
    const trimmedReason = req.reason?.trim();
    const url = `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/namespaces/${encodeURIComponent(req.namespace)}/actions/${encodeURIComponent(req.action_type)}/execute`;
    const data = await requestJSON<WireActionExecuteResponse>(url, {
      method: "POST",
      body: JSON.stringify({
        parameters: req.params,
        dry_run: Boolean(req.dry_run),
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      }),
      ...signalInit(options),
    });
    const validationMsg =
      Array.isArray(data?.validation_errors) && data.validation_errors.length > 0
        ? data.validation_errors
            .map((v) => (typeof v === "string" ? v : v.message))
            .filter(Boolean)
            .join("; ") || undefined
        : undefined;
    const rawDiff = data?.staging_diff ?? data?.diff;
    const effectsResultList = Array.isArray(data?.effects_result) ? data.effects_result : undefined;
    const effectsResultMap = isPlainRecord(data?.effects_result)
      ? data.effects_result
      : isPlainRecord(data?.result)
        ? data.result
        : undefined;
    const effectsApplied =
      typeof data?.effects_applied === "number" ? data.effects_applied : effectsResultList?.length;
    return {
      status: data?.status ?? (req.dry_run ? "dry_run" : "succeeded"),
      approval_id: data?.approval_id,
      approval_status: data?.approval_status,
      audit_id: data?.audit_id ?? data?.execution_id,
      execution_id: data?.execution_id,
      action_uri: data?.action_uri,
      requires_approval: data?.requires_approval,
      approver_roles: data?.approver_roles,
      message: data?.message ?? data?.error ?? validationMsg,
      diff: normalizeActionDiff(rawDiff),
      effects_applied: effectsApplied,
      effects_result: effectsResultList,
      result: effectsResultMap,
    };
  },

  async listActionExecutions(
    spaceSlug: string,
    params?: { namespace?: string; limit?: number },
    options?: ApiRequestOptions,
  ): Promise<OntologyActionExecutionRecord[]> {
    const slug = spaceSlug.trim();
    if (!slug) return [];
    const qs = new URLSearchParams();
    if (params?.namespace?.trim()) qs.set("namespace", params.namespace.trim());
    if (typeof params?.limit === "number") qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<
      { items?: OntologyActionExecutionRecord[] | null } | OntologyActionExecutionRecord[]
    >(
      `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/actions/executions${suffix}`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async getActionExecution(
    spaceSlug: string,
    executionId: string,
    options?: ApiRequestOptions,
  ): Promise<OntologyActionExecutionRecord> {
    const slug = spaceSlug.trim();
    return requestJSON<OntologyActionExecutionRecord>(
      `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/actions/executions/${encodeURIComponent(executionId)}`,
      signalInit(options),
    );
  },

  async rollbackActionExecution(
    spaceSlug: string,
    executionId: string,
    options?: ApiRequestOptions,
  ): Promise<OntologyActionExecutionRecord> {
    const slug = spaceSlug.trim();
    return requestJSON<OntologyActionExecutionRecord>(
      `/api/v1/ontology/spaces/${encodeURIComponent(slug)}/actions/executions/${encodeURIComponent(executionId)}/rollback`,
      {
        method: "POST",
        body: JSON.stringify({}),
        ...signalInit(options),
      },
    );
  },

  async listConnectors(
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<ConnectorSourceItem[]> {
    const data = await requestJSON<
      { items?: WireConnectorSource[] | null } | WireConnectorSource[]
    >(`/api/v1/connectors/sources${buildSpaceQuery(spaceSlug)}`, signalInit(options));
    const rawList = unwrapItems(data);
    const out: ConnectorSourceItem[] = [];
    for (const item of rawList) {
      const normalized = normalizeConnectorSource(item);
      if (normalized) out.push(normalized);
    }
    return out;
  },

  async getConnector(
    connectorId: string,
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<ConnectorSourceItem> {
    const data = await requestJSON<WireConnectorSource>(
      `/api/v1/connectors/sources/${encodeURIComponent(connectorId)}${buildSpaceQuery(spaceSlug)}`,
      signalInit(options),
    );
    const normalized = normalizeConnectorSource(data);
    if (!normalized) {
      throw new Error("Invalid connector source response");
    }
    return normalized;
  },

  async createConnector(
    input: CreateConnectorSourceRequest,
    options?: ApiRequestOptions,
  ): Promise<ConnectorSourceItem> {
    const data = await requestJSON<WireConnectorSource>("/api/v1/connectors/sources", {
      method: "POST",
      body: JSON.stringify(input),
      ...signalInit(options),
    });
    const normalized = normalizeConnectorSource(data);
    if (!normalized) {
      throw new Error("Invalid connector source response");
    }
    return normalized;
  },

  async updateConnector(
    connectorId: string,
    input: UpdateConnectorSourceRequest,
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<ConnectorSourceItem> {
    const data = await requestJSON<WireConnectorSource>(
      `/api/v1/connectors/sources/${encodeURIComponent(connectorId)}${buildSpaceQuery(spaceSlug)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
        ...signalInit(options),
      },
    );
    const normalized = normalizeConnectorSource(data);
    if (!normalized) {
      throw new Error("Invalid connector source response");
    }
    return normalized;
  },

  async deleteConnector(
    connectorId: string,
    spaceSlug?: string,
    options?: ApiRequestOptions,
  ): Promise<DeleteConnectorSourceResponse> {
    return requestJSON<DeleteConnectorSourceResponse>(
      `/api/v1/connectors/sources/${encodeURIComponent(connectorId)}${buildSpaceQuery(spaceSlug)}`,
      {
        method: "DELETE",
        ...signalInit(options),
      },
    );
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
