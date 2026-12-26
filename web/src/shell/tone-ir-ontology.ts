import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ontologyApi,
  type OntologyActionDiffEntry,
  type OntologyActionExecuteResponse,
  type OntologyAggregateSpec,
  type OntologyObjectRecord,
  type OntologyQueryResponse,
} from "../api/ontology.ts";
import { ApiError, createAbortRegistry, isAbortError } from "../lib/http.ts";
import { classifyHumanError } from "../lib/human-error.ts";
import { isValidActionUri, isValidOntologyUri, type ToneIRNode } from "./tone-ir.ts";

export interface ParsedOntologyUri {
  readonly uri: string;
  readonly namespace: string;
  readonly objectType: string;
}

export interface ParsedActionUri {
  readonly uri: string;
  readonly namespace: string;
  readonly actionType: string;
}

export interface ToneOntologyBindingResult {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly items: ReadonlyArray<OntologyObjectRecord>;
  readonly total: number;
  readonly aggregates?: Readonly<Record<string, unknown>>;
  readonly maskedFields: ReadonlyArray<string>;
  readonly errorMessage?: string;
}

export interface ToneActionExecutionState {
  readonly status: "idle" | "running" | "succeeded" | "dry_run" | "pending_approval" | "error";
  readonly approvalId?: string;
  readonly message?: string;
  readonly diff?: ReadonlyArray<OntologyActionDiffEntry>;
  readonly diagnostic?: string;
}

export interface ToneIROntologyRuntime {
  readonly bindingsByUri: Readonly<Record<string, ToneOntologyBindingResult>>;
  readonly actionStates: Readonly<Record<string, ToneActionExecutionState>>;
  readonly executeNodeAction: (
    nodeKey: string,
    actionUri: ParsedActionUri,
    params: Record<string, unknown>,
    opts?: { dryRun?: boolean },
  ) => Promise<ToneActionExecutionState>;
  readonly onNavigateUri?: (uri: string) => void;
  readonly spaceSlug?: string;
  readonly isZh: boolean;
}

const ONTOLOGY_SCHEME = "ontology://";
const ACTION_SCHEME = "action://";
const SAFE_URI_SEGMENT_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const FORBIDDEN_PARAM_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const EMPTY_BINDINGS: Readonly<Record<string, ToneOntologyBindingResult>> = Object.freeze({});
const EMPTY_ACTION_STATES: Readonly<Record<string, ToneActionExecutionState>> = Object.freeze({});
const EMPTY_ONTOLOGY_ITEMS: ReadonlyArray<OntologyObjectRecord> = Object.freeze([]);
const EMPTY_MASKED_FIELDS: ReadonlyArray<string> = Object.freeze([]);
const DEFAULT_ONTOLOGY_QUERY_LIMIT = 20;

export const ONTOLOGY_CACHE_TTL_MS = 15_000;
export const ONTOLOGY_CACHE_MAX_ENTRIES = 64;

type OntologyQueryFn = typeof ontologyApi.queryObjects;

interface CachedOntologyQueryEntry {
  readonly response: OntologyQueryResponse;
  readonly revisionKey: string;
  readonly expiresAt: number;
}

interface InFlightOntologyQueryEntry {
  promise: Promise<OntologyQueryResponse>;
  readonly controller: AbortController;
  subscribers: number;
}

interface OntologyClientCacheStore {
  readonly cache: Map<string, CachedOntologyQueryEntry>;
  readonly inFlight: Map<string, InFlightOntologyQueryEntry>;
  readonly spaceRevisions: Map<string, number>;
  globalRevision: number;
}

const ontologyClientStores = new WeakMap<OntologyQueryFn, OntologyClientCacheStore>();

function getOntologyClientStore(queryFn: OntologyQueryFn): OntologyClientCacheStore {
  let store = ontologyClientStores.get(queryFn);
  if (!store) {
    store = {
      cache: new Map(),
      inFlight: new Map(),
      spaceRevisions: new Map(),
      globalRevision: 0,
    };
    ontologyClientStores.set(queryFn, store);
  }
  return store;
}

function buildEffectiveRevisionKey(
  store: OntologyClientCacheStore,
  spaceSlug: string,
  callerRevision: number,
): string {
  const spaceRev = store.spaceRevisions.get(spaceSlug) ?? 0;
  return `${store.globalRevision}:${spaceRev}:${callerRevision}`;
}

function readFreshCachedQuery(
  store: OntologyClientCacheStore,
  cacheKey: string,
  revisionKey: string,
  now: number,
): OntologyQueryResponse | null {
  const entry = store.cache.get(cacheKey);
  if (!entry) return null;
  if (entry.revisionKey !== revisionKey || entry.expiresAt <= now) {
    store.cache.delete(cacheKey);
    return null;
  }
  store.cache.delete(cacheKey);
  store.cache.set(cacheKey, entry);
  return entry.response;
}

function writeCachedQuery(
  store: OntologyClientCacheStore,
  cacheKey: string,
  response: OntologyQueryResponse,
  revisionKey: string,
  ttlMs: number,
): void {
  if (ttlMs <= 0) return;
  store.cache.delete(cacheKey);
  while (store.cache.size >= ONTOLOGY_CACHE_MAX_ENTRIES) {
    const oldestKey = store.cache.keys().next().value;
    if (oldestKey === undefined) break;
    store.cache.delete(oldestKey);
  }
  store.cache.set(cacheKey, {
    response,
    revisionKey,
    expiresAt: Date.now() + ttlMs,
  });
}

/**
 * Invalidates cached ontology queries for a space (or all spaces when omitted) and bumps the
 * client revision so any in-flight pre-mutation response will not repopulate stale cache entries.
 */
export function invalidateToneIROntologyCache(
  spaceSlug?: string,
  queryFn: OntologyQueryFn = ontologyApi.queryObjects,
): void {
  const store = ontologyClientStores.get(queryFn);
  if (!store) return;
  const trimmed = spaceSlug?.trim() ?? "";
  if (trimmed) {
    store.spaceRevisions.set(trimmed, (store.spaceRevisions.get(trimmed) ?? 0) + 1);
    const prefix = `${trimmed}::`;
    for (const key of store.cache.keys()) {
      if (key.startsWith(prefix)) {
        store.cache.delete(key);
      }
    }
    return;
  }
  store.globalRevision += 1;
  store.cache.clear();
}

function fetchOntologyBindingDeduplicated(
  store: OntologyClientCacheStore,
  queryFn: OntologyQueryFn,
  req: {
    space_slug: string;
    namespace: string;
    object_type: string;
    aggregates?: OntologyAggregateSpec[];
    limit: number;
  },
  cacheKey: string,
  revisionKey: string,
  callerRevision: number,
  cacheTtlMs: number,
  signal: AbortSignal,
): Promise<OntologyQueryResponse> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  const inFlightKey = `${cacheKey}::${revisionKey}`;
  let entry = store.inFlight.get(inFlightKey);
  if (!entry) {
    const controller = new AbortController();
    const created: InFlightOntologyQueryEntry = {
      controller,
      subscribers: 0,
      promise: undefined as unknown as Promise<OntologyQueryResponse>,
    };
    created.promise = queryFn(req, { signal: controller.signal }).then(
      (res) => {
        if (store.inFlight.get(inFlightKey) === created) {
          store.inFlight.delete(inFlightKey);
        }
        if (
          !controller.signal.aborted &&
          buildEffectiveRevisionKey(store, req.space_slug, callerRevision) === revisionKey
        ) {
          writeCachedQuery(store, cacheKey, res, revisionKey, cacheTtlMs);
        }
        return res;
      },
      (err) => {
        if (store.inFlight.get(inFlightKey) === created) {
          store.inFlight.delete(inFlightKey);
        }
        throw err;
      },
    );
    entry = created;
    store.inFlight.set(inFlightKey, entry);
  }

  const activeEntry = entry;
  activeEntry.subscribers += 1;
  let unsubscribed = false;
  const unsubscribe = () => {
    if (unsubscribed) return;
    unsubscribed = true;
    activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1);
    if (activeEntry.subscribers === 0 && store.inFlight.get(inFlightKey) === activeEntry) {
      store.inFlight.delete(inFlightKey);
      activeEntry.controller.abort();
    }
  };
  signal.addEventListener("abort", unsubscribe, { once: true });

  return activeEntry.promise.finally(() => {
    signal.removeEventListener("abort", unsubscribe);
    unsubscribe();
  });
}

/**
 * Constructs a safe navigation URI for an HITL approval item, rejecting unsafe segments
 * (path traversal, query/fragment injection, whitespace) and falling back to `#/approvals`.
 */
export function buildSafeApprovalUri(spaceSlug?: string, approvalId?: string): string {
  const safeId = typeof approvalId === "string" ? approvalId.trim() : "";
  if (!safeId || safeId === "." || safeId === ".." || !SAFE_URI_SEGMENT_RE.test(safeId)) {
    return "#/approvals";
  }
  const rawSpace = typeof spaceSlug === "string" ? spaceSlug.trim() : "";
  const safeSpace =
    rawSpace && rawSpace !== "." && rawSpace !== ".." && SAFE_URI_SEGMENT_RE.test(rawSpace)
      ? rawSpace
      : "org";
  return `fdb://${encodeURIComponent(safeSpace)}/approvals/approval/${encodeURIComponent(safeId)}`;
}

export function parseOntologyUri(raw: unknown): ParsedOntologyUri | null {
  if (!isValidOntologyUri(raw)) return null;
  const rest = raw.slice(ONTOLOGY_SCHEME.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash >= rest.length - 1) return null;
  return {
    uri: raw,
    namespace: rest.slice(0, slash),
    objectType: rest.slice(slash + 1),
  };
}

export function parseActionUri(raw: unknown): ParsedActionUri | null {
  if (!isValidActionUri(raw)) return null;
  const rest = raw.slice(ACTION_SCHEME.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash >= rest.length - 1) return null;
  return {
    uri: raw,
    namespace: rest.slice(0, slash),
    actionType: rest.slice(slash + 1),
  };
}

export function extractNodeOntologyUri(node: ToneIRNode): ParsedOntologyUri | null {
  const candidates: unknown[] = [
    node.binding?.ontology_uri,
    node.binding?.ontologyUri,
    node.binding?.source,
    node.binding?.data_source,
    node.binding?.dataSource,
    node.props?.ontology_uri,
    node.props?.ontologyUri,
  ];
  for (const cand of candidates) {
    const parsed = parseOntologyUri(cand);
    if (parsed) return parsed;
  }
  return null;
}

export function extractNodeActionUri(node: ToneIRNode): ParsedActionUri | null {
  const candidates: unknown[] = [
    node.action?.action_uri,
    node.action?.actionUri,
    node.action?.target,
    node.action?.action_target,
    node.action?.actionTarget,
    node.props?.action_uri,
    node.props?.actionUri,
  ];
  for (const cand of candidates) {
    const parsed = parseActionUri(cand);
    if (parsed) return parsed;
  }
  return null;
}

export interface ToneIROntologyQuerySpec {
  readonly parsed: ParsedOntologyUri;
  readonly aggregates: ReadonlyArray<OntologyAggregateSpec>;
}

function normalizeAggregateOp(raw: unknown): OntologyAggregateSpec["op"] | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "mean") return "avg";
  if (v === "count" || v === "sum" || v === "avg" || v === "min" || v === "max") {
    return v;
  }
  return null;
}

function extractNodeAggregateSpecs(node: ToneIRNode): OntologyAggregateSpec[] {
  const t: string = typeof node.type === "string" ? node.type : "";
  if (t !== "MetricStrip" && t !== "KPIStrip" && t !== "StatCard") return [];
  const out: OntologyAggregateSpec[] = [];
  const pushSpec = (rawOp: unknown, rawField: unknown) => {
    const op = normalizeAggregateOp(rawOp);
    if (!op) return;
    const prop = typeof rawField === "string" ? rawField.trim() : "";
    if (op !== "count" && !prop) return;
    const alias = prop ? `${op}:${prop}` : "count";
    out.push(prop ? { alias, op, property: prop } : { alias, op });
  };
  const rawItems = Array.isArray(node.items)
    ? node.items
    : Array.isArray(node.binding?.metrics)
      ? node.binding.metrics
      : Array.isArray(node.props?.metrics)
        ? node.props.metrics
        : [];
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    pushSpec(rec.aggregate, rec.field_key ?? rec.fieldKey);
  }
  if (out.length === 0) {
    pushSpec(
      node.binding?.aggregate ?? node.props?.aggregate,
      node.binding?.value_field_key ?? node.props?.value_field_key,
    );
  }
  return out;
}

export function collectToneIROntologyQuerySpecs(
  nodes: ReadonlyArray<ToneIRNode>,
): ReadonlyArray<ToneIROntologyQuerySpec> {
  const seen = new Map<
    string,
    { parsed: ParsedOntologyUri; aggs: Map<string, OntologyAggregateSpec> }
  >();
  const walk = (list: ReadonlyArray<ToneIRNode>, depth: number) => {
    if (depth > 16) return;
    for (const node of list) {
      if (!node || typeof node !== "object") continue;
      const uri = extractNodeOntologyUri(node);
      if (uri) {
        let entry = seen.get(uri.uri);
        if (!entry) {
          entry = { parsed: uri, aggs: new Map() };
          seen.set(uri.uri, entry);
        }
        for (const agg of extractNodeAggregateSpecs(node)) {
          if (!entry.aggs.has(agg.alias)) {
            entry.aggs.set(agg.alias, agg);
          }
        }
      }
      if (Array.isArray(node.children) && node.children.length > 0) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(nodes, 1);
  return [...seen.values()].map((entry) => ({
    parsed: entry.parsed,
    aggregates: [...entry.aggs.values()],
  }));
}

export function collectToneIROntologyUris(
  nodes: ReadonlyArray<ToneIRNode>,
): ReadonlyArray<ParsedOntologyUri> {
  return collectToneIROntologyQuerySpecs(nodes).map((spec) => spec.parsed);
}

function assignSafeEntries(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(source)) {
    if (!k || FORBIDDEN_PARAM_KEYS.has(k)) continue;
    target[k] = v;
  }
}

export function buildToneActionParams(
  node: ToneIRNode,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (Array.isArray(node.parameters)) {
    for (const p of node.parameters) {
      if (!p || typeof p !== "object") continue;
      const key =
        typeof p.name === "string" ? p.name : typeof p.field_key === "string" ? p.field_key : "";
      if (key && !FORBIDDEN_PARAM_KEYS.has(key) && p.value !== undefined) {
        out[key] = p.value;
      }
    }
  }
  if (
    node.action &&
    typeof node.action.params === "object" &&
    node.action.params !== null &&
    !Array.isArray(node.action.params)
  ) {
    assignSafeEntries(out, node.action.params as Record<string, unknown>);
  }
  if (
    node.action &&
    typeof node.action.parameters === "object" &&
    node.action.parameters !== null &&
    !Array.isArray(node.action.parameters)
  ) {
    assignSafeEntries(out, node.action.parameters as Record<string, unknown>);
  }
  if (overrides) {
    assignSafeEntries(out, overrides);
  }
  return out;
}

function toCellValue(v: unknown): string | number | boolean | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function resolveBoundDataGridRows(
  node: ToneIRNode,
  records: ReadonlyArray<OntologyObjectRecord>,
  maskedFields: ReadonlyArray<string> = [],
): Array<Array<string | number | boolean | null>> {
  if (records.length === 0) return [];
  const rawCols = Array.isArray(node.columns)
    ? node.columns
    : Array.isArray(node.binding?.columns)
      ? (node.binding.columns as Array<string | Record<string, unknown>>)
      : [];
  const colKeys: string[] = rawCols
    .map((c) => {
      if (typeof c === "string") return c;
      if (c && typeof c === "object") {
        const key = c.property ?? c.field_key ?? c.key ?? c.label;
        return typeof key === "string" ? key : "";
      }
      return "";
    })
    .filter(Boolean);

  const effectiveKeys =
    colKeys.length > 0 ? colKeys : Object.keys(records[0]?.properties ?? {}).slice(0, 6);
  const maskedSet = new Set(maskedFields);

  return records.map((rec) =>
    effectiveKeys.map((key) => {
      if (maskedSet.has(key) || rec.masked_properties?.includes(key)) {
        return "••••";
      }
      return toCellValue(rec.properties[key]);
    }),
  );
}

export function resolveBoundPropertyItems(
  record: OntologyObjectRecord | undefined,
  maskedFields: ReadonlyArray<string> = [],
): ReadonlyArray<Record<string, unknown>> {
  if (!record) return [];
  const maskedSet = new Set(maskedFields);
  return Object.entries(record.properties).map(([key, val]) => ({
    label: key,
    field_key: key,
    value:
      maskedSet.has(key) || record.masked_properties?.includes(key) ? "••••" : toCellValue(val),
  }));
}

export function localizeToneRuntimeError(
  err: unknown,
  isZh: boolean,
): {
  message: string;
  diagnostic?: string;
} {
  const desc = classifyHumanError(err);
  const fallback = isZh ? "操作未能完成，请稍后重试。" : "Unable to complete action. Please retry.";
  const byTitle: Record<string, [string, string]> = {
    "humanError.title.auth": [
      "登录状态已失效，请重新登录后重试。",
      "Session expired. Please sign in again.",
    ],
    "humanError.title.permission": [
      "当前账号无权执行此操作。",
      "You do not have permission for this action.",
    ],
    "humanError.title.notFound": [
      "未找到对应的业务对象或行动。",
      "Requested ontology object or action was not found.",
    ],
    "humanError.title.conflict": [
      "数据已被更新或存在冲突，请刷新后重试。",
      "Conflict detected. Please refresh and try again.",
    ],
    "humanError.title.validation": [
      "输入参数未通过业务校验，请检查后重试。",
      "Input failed validation. Please review your values.",
    ],
    "humanError.title.rateLimit": [
      "请求过于频繁，请稍候再试。",
      "Too many requests. Please wait a moment.",
    ],
    "humanError.title.network": [
      "网络连接异常，请检查网络后重试。",
      "Network unavailable. Please check your connection.",
    ],
    "humanError.title.cancelled": ["操作已取消。", "Action cancelled."],
  };
  const pair = byTitle[desc.titleKey];
  const message = pair ? (isZh ? pair[0] : pair[1]) : fallback;
  const diagnostic =
    desc.technicalDetail ||
    (err instanceof ApiError ? `HTTP ${err.status}${err.code ? ` (${err.code})` : ""}` : undefined);
  return { message, diagnostic };
}

export function classifyToneActionOutcome(
  response: OntologyActionExecuteResponse,
  isZh: boolean,
): ToneActionExecutionState {
  if (response.status === "pending_approval") {
    return {
      status: "pending_approval",
      approvalId: response.approval_id,
      message: isZh
        ? "已提交人工审批，批准后将自动生效。"
        : "Submitted for human approval before changes take effect.",
      diff: response.diff,
    };
  }
  if (response.status === "dry_run") {
    return {
      status: "dry_run",
      message: isZh
        ? "模拟运行完成，未写入正式数据。"
        : "Simulation complete. No live data modified.",
      diff: response.diff,
    };
  }
  if (response.status === "rejected" || response.status === "failed") {
    return {
      status: "error",
      message: isZh ? "行动校验未通过，未能执行。" : "Action did not pass validation.",
      diagnostic: response.message,
    };
  }
  return {
    status: "succeeded",
    message: isZh ? "行动已执行并记录审计。" : "Action executed and audited.",
    diff: response.diff,
  };
}

export async function runBoundOntologyAction(
  executor: (req: {
    space_slug: string;
    namespace: string;
    action_type: string;
    params: Record<string, unknown>;
    dry_run?: boolean;
  }) => Promise<OntologyActionExecuteResponse>,
  actionUri: ParsedActionUri,
  params: Record<string, unknown>,
  opts: { spaceSlug?: string; dryRun?: boolean; isZh: boolean },
): Promise<ToneActionExecutionState> {
  const spaceSlug = opts.spaceSlug?.trim() ?? "";
  if (!spaceSlug) {
    return {
      status: "error",
      message: opts.isZh
        ? "请先选择空间后再执行操作。"
        : "Select a space before running this action.",
    };
  }
  try {
    const res = await executor({
      space_slug: spaceSlug,
      namespace: actionUri.namespace,
      action_type: actionUri.actionType,
      params,
      dry_run: opts.dryRun,
    });
    return classifyToneActionOutcome(res, opts.isZh);
  } catch (err) {
    const localized = localizeToneRuntimeError(err, opts.isZh);
    return {
      status: "error",
      message: localized.message,
      diagnostic: localized.diagnostic,
    };
  }
}

const LOADING_BINDING_RESULT: ToneOntologyBindingResult = Object.freeze({
  status: "loading",
  items: EMPTY_ONTOLOGY_ITEMS,
  total: 0,
  maskedFields: EMPTY_MASKED_FIELDS,
});

export function useToneIROntologyRuntime(
  nodes: ReadonlyArray<ToneIRNode>,
  opts: {
    spaceSlug?: string;
    locale?: string;
    onNavigateUri?: (uri: string) => void;
    queryFn?: typeof ontologyApi.queryObjects;
    batchQueryFn?: typeof ontologyApi.batchQueryObjects;
    executeFn?: typeof ontologyApi.executeAction;
    revision?: number;
    cacheTtlMs?: number;
  } = {},
): ToneIROntologyRuntime {
  const isZh = Boolean(opts.locale?.toLowerCase().startsWith("zh"));
  const hasCustomQueryFn = Boolean(opts.queryFn);
  const queryFn = opts.queryFn ?? ontologyApi.queryObjects;
  const batchQueryFn =
    opts.batchQueryFn ?? (!hasCustomQueryFn ? ontologyApi.batchQueryObjects : undefined);
  const executeFn = opts.executeFn ?? ontologyApi.executeAction;
  const spaceSlug = opts.spaceSlug?.trim() ?? "";
  const callerRevision = opts.revision ?? 0;
  const cacheTtlMs = opts.cacheTtlMs ?? ONTOLOGY_CACHE_TTL_MS;
  const querySpecs = useMemo(() => collectToneIROntologyQuerySpecs(nodes), [nodes]);
  const uriKey = useMemo(
    () =>
      querySpecs
        .map((spec) =>
          spec.aggregates.length > 0
            ? `${spec.parsed.uri}#${spec.aggregates.map((a) => a.alias).join(",")}`
            : spec.parsed.uri,
        )
        .join("|"),
    [querySpecs],
  );
  const [actionRevision, setActionRevision] = useState(0);
  const scopeKey =
    spaceSlug && uriKey ? `${spaceSlug}::${callerRevision}:${actionRevision}::${uriKey}` : "";

  const [bindingsState, setBindingsState] = useState<{
    scopeKey: string;
    entries: Readonly<Record<string, ToneOntologyBindingResult>>;
  }>({ scopeKey: "", entries: EMPTY_BINDINGS });
  const [actionStates, setActionStates] =
    useState<Readonly<Record<string, ToneActionExecutionState>>>(EMPTY_ACTION_STATES);
  const abortRef = useRef(createAbortRegistry());

  const loadingEntries = useMemo<Readonly<Record<string, ToneOntologyBindingResult>>>(() => {
    if (!scopeKey || querySpecs.length === 0 || typeof window === "undefined") {
      return EMPTY_BINDINGS;
    }
    const entries: Record<string, ToneOntologyBindingResult> = {};
    for (const spec of querySpecs) {
      entries[spec.parsed.uri] = LOADING_BINDING_RESULT;
    }
    return entries;
  }, [scopeKey, querySpecs]);

  const bindingsByUri = useMemo<Readonly<Record<string, ToneOntologyBindingResult>>>(() => {
    if (!scopeKey) return EMPTY_BINDINGS;
    if (bindingsState.scopeKey !== scopeKey) return loadingEntries;
    return { ...loadingEntries, ...bindingsState.entries };
  }, [bindingsState, loadingEntries, scopeKey]);

  useEffect(() => {
    if (!spaceSlug || !scopeKey || querySpecs.length === 0 || typeof window === "undefined") {
      abortRef.current.abort("tone-ir-ontology");
      return;
    }
    const signal = abortRef.current.next("tone-ir-ontology");
    const store = getOntologyClientStore(queryFn);
    const cacheRevisionKey = buildEffectiveRevisionKey(store, spaceSlug, callerRevision);
    const now = Date.now();
    const cachedReady: Record<string, ToneOntologyBindingResult> = {};
    let cachedCount = 0;
    const pendingSpecs: Array<{ spec: ToneIROntologyQuerySpec; cacheKey: string }> = [];

    for (const spec of querySpecs) {
      const u = spec.parsed;
      const aggSig = spec.aggregates.map((a) => a.alias).join(",");
      const cacheKey = `${spaceSlug}::${u.namespace}::${u.objectType}::${DEFAULT_ONTOLOGY_QUERY_LIMIT}::${aggSig}`;
      const cached =
        cacheTtlMs > 0 ? readFreshCachedQuery(store, cacheKey, cacheRevisionKey, now) : null;
      if (cached) {
        cachedReady[u.uri] = {
          status: "ready",
          items: cached.items,
          total: cached.total,
          aggregates: cached.aggregates,
          maskedFields: cached.masked_fields ?? EMPTY_MASKED_FIELDS,
        };
        cachedCount += 1;
      } else {
        pendingSpecs.push({ spec, cacheKey });
      }
    }

    if (cachedCount > 0) {
      queueMicrotask(() => {
        if (signal.aborted) return;
        setBindingsState((prev) => ({
          scopeKey,
          entries: {
            ...(prev.scopeKey === scopeKey ? prev.entries : EMPTY_BINDINGS),
            ...cachedReady,
          },
        }));
      });
    }

    const runIndividualQueries = (
      items: ReadonlyArray<{ spec: ToneIROntologyQuerySpec; cacheKey: string }>,
    ) => {
      for (const { spec, cacheKey } of items) {
        const u = spec.parsed;
        void fetchOntologyBindingDeduplicated(
          store,
          queryFn,
          {
            space_slug: spaceSlug,
            namespace: u.namespace,
            object_type: u.objectType,
            ...(spec.aggregates.length > 0 ? { aggregates: [...spec.aggregates] } : {}),
            limit: DEFAULT_ONTOLOGY_QUERY_LIMIT,
          },
          cacheKey,
          cacheRevisionKey,
          callerRevision,
          cacheTtlMs,
          signal,
        ).then(
          (res) => {
            if (signal.aborted) return;
            const readyEntry: ToneOntologyBindingResult = {
              status: "ready",
              items: res.items,
              total: res.total,
              aggregates: res.aggregates,
              maskedFields: res.masked_fields ?? EMPTY_MASKED_FIELDS,
            };
            setBindingsState((prev) => ({
              scopeKey,
              entries: {
                ...(prev.scopeKey === scopeKey ? prev.entries : EMPTY_BINDINGS),
                [u.uri]: readyEntry,
              },
            }));
          },
          (err) => {
            if (signal.aborted || isAbortError(err)) return;
            const localized = localizeToneRuntimeError(err, isZh);
            const errorEntry: ToneOntologyBindingResult = {
              status: "error",
              items: EMPTY_ONTOLOGY_ITEMS,
              total: 0,
              maskedFields: EMPTY_MASKED_FIELDS,
              errorMessage: localized.message,
            };
            setBindingsState((prev) => ({
              scopeKey,
              entries: {
                ...(prev.scopeKey === scopeKey ? prev.entries : EMPTY_BINDINGS),
                [u.uri]: errorEntry,
              },
            }));
          },
        );
      }
    };

    if (pendingSpecs.length > 0 && batchQueryFn) {
      void batchQueryFn(
        {
          space_slug: spaceSlug,
          queries: pendingSpecs.map(({ spec }) => ({
            key: spec.parsed.uri,
            space_slug: spaceSlug,
            namespace: spec.parsed.namespace,
            object_type: spec.parsed.objectType,
            ...(spec.aggregates.length > 0 ? { aggregates: [...spec.aggregates] } : {}),
            limit: DEFAULT_ONTOLOGY_QUERY_LIMIT,
          })),
        },
        { signal },
      ).then(
        (batchRes) => {
          if (signal.aborted) return;
          const byKey = new Map(
            (batchRes?.results ?? []).map((entry, idx) => [
              entry.key ?? pendingSpecs[idx]?.spec.parsed.uri ?? "",
              entry,
            ]),
          );
          const nextEntries: Record<string, ToneOntologyBindingResult> = {};
          const revStillFresh =
            buildEffectiveRevisionKey(store, spaceSlug, callerRevision) === cacheRevisionKey;
          for (const { spec, cacheKey } of pendingSpecs) {
            const u = spec.parsed;
            const matched = byKey.get(u.uri);
            if (matched?.result) {
              if (revStillFresh) {
                writeCachedQuery(store, cacheKey, matched.result, cacheRevisionKey, cacheTtlMs);
              }
              nextEntries[u.uri] = {
                status: "ready",
                items: matched.result.items,
                total: matched.result.total,
                aggregates: matched.result.aggregates,
                maskedFields: matched.result.masked_fields ?? EMPTY_MASKED_FIELDS,
              };
            } else {
              nextEntries[u.uri] = {
                status: "error",
                items: EMPTY_ONTOLOGY_ITEMS,
                total: 0,
                maskedFields: EMPTY_MASKED_FIELDS,
                errorMessage: matched?.error
                  ? localizeToneRuntimeError(new Error(matched.error), isZh).message
                  : localizeToneRuntimeError(new Error("missing batch result"), isZh).message,
              };
            }
          }
          setBindingsState((prev) => ({
            scopeKey,
            entries: {
              ...(prev.scopeKey === scopeKey ? prev.entries : EMPTY_BINDINGS),
              ...nextEntries,
            },
          }));
        },
        (err) => {
          if (signal.aborted || isAbortError(err)) return;
          if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
            runIndividualQueries(pendingSpecs);
            return;
          }
          const localized = localizeToneRuntimeError(err, isZh);
          const nextEntries: Record<string, ToneOntologyBindingResult> = {};
          for (const { spec } of pendingSpecs) {
            nextEntries[spec.parsed.uri] = {
              status: "error",
              items: EMPTY_ONTOLOGY_ITEMS,
              total: 0,
              maskedFields: EMPTY_MASKED_FIELDS,
              errorMessage: localized.message,
            };
          }
          setBindingsState((prev) => ({
            scopeKey,
            entries: {
              ...(prev.scopeKey === scopeKey ? prev.entries : EMPTY_BINDINGS),
              ...nextEntries,
            },
          }));
        },
      );
    } else if (pendingSpecs.length > 0) {
      runIndividualQueries(pendingSpecs);
    }

    const reg = abortRef.current;
    return () => {
      reg.abort("tone-ir-ontology");
    };
  }, [batchQueryFn, cacheTtlMs, callerRevision, isZh, queryFn, querySpecs, scopeKey, spaceSlug]);

  const executeNodeAction = useCallback(
    async (
      nodeKey: string,
      actionUri: ParsedActionUri,
      params: Record<string, unknown>,
      execOpts?: { dryRun?: boolean },
    ): Promise<ToneActionExecutionState> => {
      setActionStates((prev) => ({
        ...prev,
        [nodeKey]: { status: "running" },
      }));
      const nextState = await runBoundOntologyAction(executeFn, actionUri, params, {
        spaceSlug: opts.spaceSlug,
        dryRun: execOpts?.dryRun,
        isZh,
      });
      if (nextState.status === "succeeded" && spaceSlug) {
        invalidateToneIROntologyCache(spaceSlug, queryFn);
        setActionRevision((r) => r + 1);
      }
      setActionStates((prev) => ({
        ...prev,
        [nodeKey]: nextState,
      }));
      return nextState;
    },
    [executeFn, isZh, opts.spaceSlug, queryFn, spaceSlug],
  );

  return useMemo<ToneIROntologyRuntime>(
    () => ({
      bindingsByUri,
      actionStates,
      executeNodeAction,
      onNavigateUri: opts.onNavigateUri,
      spaceSlug: opts.spaceSlug,
      isZh,
    }),
    [actionStates, bindingsByUri, executeNodeAction, isZh, opts.onNavigateUri, opts.spaceSlug],
  );
}
