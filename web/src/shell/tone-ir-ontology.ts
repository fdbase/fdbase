import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ontologyApi,
  type OntologyActionDiffEntry,
  type OntologyActionExecuteResponse,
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

export function collectToneIROntologyUris(
  nodes: ReadonlyArray<ToneIRNode>,
): ReadonlyArray<ParsedOntologyUri> {
  const seen = new Map<string, ParsedOntologyUri>();
  const walk = (list: ReadonlyArray<ToneIRNode>, depth: number) => {
    if (depth > 16) return;
    for (const node of list) {
      if (!node || typeof node !== "object") continue;
      const uri = extractNodeOntologyUri(node);
      if (uri && !seen.has(uri.uri)) {
        seen.set(uri.uri, uri);
      }
      if (Array.isArray(node.children) && node.children.length > 0) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(nodes, 1);
  return [...seen.values()];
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

export function useToneIROntologyRuntime(
  nodes: ReadonlyArray<ToneIRNode>,
  opts: {
    spaceSlug?: string;
    locale?: string;
    onNavigateUri?: (uri: string) => void;
    queryFn?: typeof ontologyApi.queryObjects;
    executeFn?: typeof ontologyApi.executeAction;
  } = {},
): ToneIROntologyRuntime {
  const isZh = Boolean(opts.locale?.toLowerCase().startsWith("zh"));
  const queryFn = opts.queryFn ?? ontologyApi.queryObjects;
  const executeFn = opts.executeFn ?? ontologyApi.executeAction;
  const spaceSlug = opts.spaceSlug?.trim() ?? "";
  const uris = useMemo(() => collectToneIROntologyUris(nodes), [nodes]);
  const uriKey = useMemo(() => uris.map((u) => u.uri).join("|"), [uris]);
  const scopeKey = spaceSlug && uriKey ? `${spaceSlug}::${uriKey}` : "";

  const [bindingsState, setBindingsState] = useState<{
    scopeKey: string;
    entries: Readonly<Record<string, ToneOntologyBindingResult>>;
  }>({ scopeKey: "", entries: EMPTY_BINDINGS });
  const [actionStates, setActionStates] =
    useState<Readonly<Record<string, ToneActionExecutionState>>>(EMPTY_ACTION_STATES);
  const abortRef = useRef(createAbortRegistry());

  const bindingsByUri =
    scopeKey && bindingsState.scopeKey === scopeKey ? bindingsState.entries : EMPTY_BINDINGS;

  useEffect(() => {
    if (!spaceSlug || uris.length === 0 || typeof window === "undefined") {
      abortRef.current.abort("tone-ir-ontology");
      return;
    }
    const signal = abortRef.current.next("tone-ir-ontology");

    void Promise.all(
      uris.map(async (u) => {
        try {
          const res: OntologyQueryResponse = await queryFn(
            {
              space_slug: spaceSlug,
              namespace: u.namespace,
              object_type: u.objectType,
              limit: 20,
            },
            { signal },
          );
          return [
            u.uri,
            {
              status: "ready" as const,
              items: res.items,
              total: res.total,
              maskedFields: res.masked_fields ?? [],
            },
          ] as const;
        } catch (err) {
          if (isAbortError(err)) return null;
          const localized = localizeToneRuntimeError(err, isZh);
          return [
            u.uri,
            {
              status: "error" as const,
              items: [],
              total: 0,
              maskedFields: [],
              errorMessage: localized.message,
            },
          ] as const;
        }
      }),
    ).then((entries) => {
      if (signal.aborted) return;
      const next: Record<string, ToneOntologyBindingResult> = {};
      for (const entry of entries) {
        if (entry) next[entry[0]] = entry[1];
      }
      setBindingsState({ scopeKey, entries: next });
    });

    const reg = abortRef.current;
    return () => {
      reg.abort("tone-ir-ontology");
    };
  }, [isZh, queryFn, scopeKey, spaceSlug, uriKey, uris]);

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
      setActionStates((prev) => ({
        ...prev,
        [nodeKey]: nextState,
      }));
      return nextState;
    },
    [executeFn, isZh, opts.spaceSlug],
  );

  return {
    bindingsByUri,
    actionStates,
    executeNodeAction,
    onNavigateUri: opts.onNavigateUri,
    spaceSlug: opts.spaceSlug,
    isZh,
  };
}
