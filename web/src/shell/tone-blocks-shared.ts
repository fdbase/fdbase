import { classifyHumanError } from "@/lib/human-error";
import type { ToneIRNode } from "@/shell/tone-ir";

export type ToneBlockDatasetResolver = (
  source: string,
) => ReadonlyArray<Record<string, unknown>> | undefined;

export type ToneBlockAggregateResolver = (
  source: string,
) => Readonly<Record<string, unknown>> | undefined;

export interface ToneBlockPageFieldFilter {
  readonly value: string;
  readonly exact?: boolean;
}

export interface ToneBlockPageFilterState {
  readonly query: string;
  readonly fieldValues: Readonly<Record<string, ToneBlockPageFieldFilter>>;
}

export const EMPTY_PAGE_FILTER: ToneBlockPageFilterState = Object.freeze({
  query: "",
  fieldValues: Object.freeze({}),
});

export interface ToneBlockRuntime {
  locale: string;
  isZh: boolean;
  spaceSlug?: string;
  datasets?: Record<string, ReadonlyArray<Record<string, unknown>>>;
  resolveDataset?: ToneBlockDatasetResolver;
  resolveAggregates?: ToneBlockAggregateResolver;
  pageFilter?: ToneBlockPageFilterState;
  onSetPageFilterQuery?: (query: string) => void;
  onSetPageFieldFilter?: (fieldKey: string, value: string, exact?: boolean) => void;
  onClearPageFilters?: () => void;
  onNavigateUri?: (uri: string) => void;
  onOpenResourceDrawer?: (uri: string, title?: string) => void;
  onSubmitForm?: (
    formId: string,
    values: Record<string, unknown>,
    node: ToneIRNode,
  ) => void | Promise<void>;
  onApprovalDecision?: (
    decision: "approve" | "reject",
    node: ToneIRNode,
    note?: string,
  ) => void | Promise<void>;
  onAction?: (actionType: "export_doc" | "run_agent", node: ToneIRNode) => void | Promise<void>;
}

export const EMPTY_RECORDS: ReadonlyArray<Record<string, unknown>> = Object.freeze([]);
export const EMPTY_STRINGS: ReadonlyArray<string> = Object.freeze([]);

export const TONE_STYLES = Object.freeze({
  root: "mx-auto flex w-full max-w-6xl flex-1 flex-col gap-4 py-2",
  headerTitle: "text-lg font-semibold text-[var(--tone-ink)]",
  headerDesc: "text-xs text-[var(--tone-ink-secondary)]",
  appPage:
    "space-y-4 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-5",
  appPageTitle: "text-base font-semibold text-[var(--tone-ink)]",
  surfaceCard:
    "space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4",
  surfaceCardSpaced:
    "space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4",
  elevatedCard:
    "space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] p-4",
  metricCard:
    "rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] p-3",
  tableShell:
    "overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
  tableHeader:
    "flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border)] px-4 py-2.5 text-sm font-medium text-[var(--tone-ink)]",
  heading: "text-sm font-medium text-[var(--tone-ink)]",
  metaText: "text-xs text-[var(--tone-ink-secondary)]",
  mutedText: "text-xs text-[var(--tone-ink-muted)]",
  pill: "rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-2 py-0.5 text-xs text-[var(--tone-ink-secondary)]",
  surfacePill:
    "rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2 py-0.5 text-xs text-[var(--tone-ink-secondary)]",
  tabButton:
    "tone-focus inline-flex cursor-pointer items-center rounded-[var(--tone-radius-sm)] border px-2.5 py-1 text-xs font-medium",
  tabActive:
    "border-[var(--tone-accent)] bg-[var(--tone-accent-soft)] text-[var(--tone-accent-ink)]",
  tabInactive:
    "border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
  actionButton:
    "tone-focus inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50",
  primaryButton:
    "tone-focus inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-accent)] bg-[var(--tone-accent-solid)] px-3 py-1.5 text-xs font-medium text-[var(--tone-ink-on-accent)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-accent-solid-hover)] disabled:cursor-not-allowed disabled:opacity-50",
  dangerButton:
    "tone-focus inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-3 py-1.5 text-xs font-medium text-[var(--tone-danger-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-danger-solid)] hover:text-[var(--tone-ink-on-danger)] disabled:cursor-not-allowed disabled:opacity-50",
  input:
    "tone-focus w-full rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] px-2.5 py-1.5 text-base text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-muted)] focus:border-[var(--tone-accent)] sm:text-xs",
  rowHeader: "flex flex-wrap items-center justify-between gap-2",
  chipRow: "flex flex-wrap gap-1.5",
});

export function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

export function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const cleaned = value.trim().replaceAll(",", "");
    if (!cleaned) return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function asRecordList(value: unknown): ReadonlyArray<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_RECORDS;
  return value.filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
  );
}

export function asStringList(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_STRINGS;
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const text = asText(value[i]);
    if (text) out.push(text);
  }
  return out;
}

function readSourceKey(obj?: Record<string, unknown>): string {
  if (!obj) return "";
  for (const key of [
    "ontology_uri",
    "ontologyUri",
    "dataSource",
    "data_source",
    "table",
    "source",
    "dataset",
  ]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

export function resolveNodeDatasetSource(node: ToneIRNode): string {
  const rec = node as unknown as Record<string, unknown>;
  return (
    readSourceKey(node.binding) ||
    readSourceKey(node.props) ||
    readSourceKey(node.chart) ||
    readSourceKey(rec)
  );
}

export function hasActivePageFilter(filter?: ToneBlockPageFilterState): boolean {
  if (!filter) return false;
  if (filter.query.trim().length > 0) return true;
  for (const entry of Object.values(filter.fieldValues)) {
    if (entry && entry.value.trim().length > 0) return true;
  }
  return false;
}

export function matchesRecordPageFilter(
  record: Record<string, unknown>,
  filter?: ToneBlockPageFilterState,
): boolean {
  if (!filter) return true;
  const q = filter.query.trim().toLowerCase();
  if (q) {
    const matchedQuery = Object.values(record).some((val) => asText(val).toLowerCase().includes(q));
    if (!matchedQuery) return false;
  }
  for (const [fieldKey, cond] of Object.entries(filter.fieldValues)) {
    if (!cond) continue;
    const target = cond.value.trim().toLowerCase();
    if (!target) continue;
    const rawVal = asText(record[fieldKey]).trim().toLowerCase();
    if (cond.exact ? rawVal !== target : !rawVal.includes(target)) {
      return false;
    }
  }
  return true;
}

export function filterRecordsByPageFilter(
  records: ReadonlyArray<Record<string, unknown>>,
  filter?: ToneBlockPageFilterState,
): ReadonlyArray<Record<string, unknown>> {
  if (!hasActivePageFilter(filter) || records.length === 0) return records;
  return records.filter((rec) => matchesRecordPageFilter(rec, filter));
}

export function filterDataGridRows(
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  columns: ReadonlyArray<{ readonly key: string; readonly label: string }>,
  localFilterText: string,
  pageFilter?: ToneBlockPageFilterState,
): ReadonlyArray<ReadonlyArray<unknown>> {
  const q = localFilterText.trim().toLowerCase();
  const pageQ = pageFilter?.query.trim().toLowerCase() ?? "";
  const activeFieldEntries = pageFilter
    ? Object.entries(pageFilter.fieldValues).filter(([, cond]) => cond.value.trim().length > 0)
    : [];
  if (!q && !pageQ && activeFieldEntries.length === 0) return rows;
  return rows.filter((row) => {
    if (q && !row.some((cell) => asText(cell).toLowerCase().includes(q))) return false;
    if (pageQ && !row.some((cell) => asText(cell).toLowerCase().includes(pageQ))) return false;
    for (const [fieldKey, cond] of activeFieldEntries) {
      const target = cond.value.trim().toLowerCase();
      const colIdx = columns.findIndex((col) => col.key === fieldKey || col.label === fieldKey);
      if (colIdx >= 0) {
        const cellText = asText(row[colIdx]).trim().toLowerCase();
        if (cond.exact ? cellText !== target : !cellText.includes(target)) return false;
      } else {
        const matchedAny = row.some((cell) => {
          const cellText = asText(cell).trim().toLowerCase();
          return cond.exact ? cellText === target : cellText.includes(target);
        });
        if (!matchedAny) return false;
      }
    }
    return true;
  });
}

export function resolveNodeDataset(
  node: ToneIRNode,
  runtime: Pick<ToneBlockRuntime, "datasets" | "resolveDataset">,
): ReadonlyArray<Record<string, unknown>> | undefined {
  const source = resolveNodeDatasetSource(node);
  if (!source) return undefined;
  const fromResolver = runtime.resolveDataset?.(source);
  if (Array.isArray(fromResolver)) return fromResolver;
  const fromMap = runtime.datasets?.[source];
  if (Array.isArray(fromMap)) return fromMap;
  return undefined;
}

export function humanizeToneBlockError(err: unknown, isZh: boolean): string {
  const desc = classifyHumanError(err);
  switch (desc.titleKey) {
    case "humanError.title.network":
      return isZh ? "网络连接异常，请稍后重试。" : "Network request failed. Please try again.";
    case "humanError.title.auth":
      return isZh ? "登录状态已失效，请重新登录后再试。" : "Session expired. Please sign in again.";
    case "humanError.title.permission":
      return isZh
        ? "当前账号没有执行该操作的权限。"
        : "You do not have permission for this action.";
    case "humanError.title.notFound":
      return isZh ? "未找到目标资源，可能已被移动或删除。" : "Target resource was not found.";
    case "humanError.title.conflict":
      return isZh
        ? "数据状态已变化，请刷新后再试。"
        : "State conflict detected. Refresh and retry.";
    case "humanError.title.validation":
      return isZh
        ? "提交内容不符合校验要求，请检查后重试。"
        : "Please check the highlighted input fields.";
    case "humanError.title.rateLimit":
      return isZh ? "操作过于频繁，请稍候片刻重试。" : "Too many requests. Please wait and retry.";
    case "humanError.title.cancelled":
      return isZh ? "操作已取消。" : "Action cancelled.";
    case "humanError.title.server":
      return isZh ? "服务暂时繁忙，请稍后重试。" : "Service is temporarily busy. Please try again.";
    default:
      return isZh
        ? "操作未能完成，请稍后重试。"
        : "Action could not be completed. Please try again.";
  }
}

export function computeDatasetAggregate(
  rows: ReadonlyArray<Record<string, unknown>>,
  fieldKey: string,
  aggregate: string,
): string | null {
  const agg = aggregate.trim().toLowerCase();
  if (agg === "count") return String(rows.length);
  let count = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const row of rows) {
    const val = asFiniteNumber(row[fieldKey]);
    if (val === null) continue;
    count += 1;
    sum += val;
    if (val < min) min = val;
    if (val > max) max = val;
  }
  if (count === 0) return null;
  if (agg === "sum") return Number.isInteger(sum) ? String(sum) : sum.toFixed(2);
  if (agg === "avg" || agg === "mean") return (sum / count).toFixed(1);
  if (agg === "min") return String(min);
  if (agg === "max") return String(max);
  return null;
}

function formatAggregateNumber(agg: string, val: number): string {
  if (agg === "avg" || agg === "mean") return val.toFixed(1);
  if (agg === "sum") return Number.isInteger(val) ? String(val) : val.toFixed(2);
  return String(val);
}

export function resolveServerAggregate(
  serverAggs: Readonly<Record<string, unknown>> | undefined,
  fieldKey: string,
  aggregate: string,
): string | null {
  if (!serverAggs) return null;
  const rawAgg = aggregate.trim().toLowerCase();
  const canonicalOp = rawAgg === "mean" ? "avg" : rawAgg;
  const candidates =
    canonicalOp === "count"
      ? [...(fieldKey ? [`count:${fieldKey}`] : []), "count", "__total"]
      : fieldKey
        ? [`${canonicalOp}:${fieldKey}`, `${rawAgg}:${fieldKey}`, fieldKey]
        : [];
  for (const key of candidates) {
    if (!(key in serverAggs)) continue;
    const raw = serverAggs[key];
    const num = asFiniteNumber(raw);
    if (num !== null) return formatAggregateNumber(rawAgg, num);
    const text = asText(raw);
    if (text) return text;
  }
  return null;
}
