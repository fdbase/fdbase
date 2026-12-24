import { classifyHumanError } from "@/lib/human-error";
import type { ToneIRNode } from "@/shell/tone-ir";

export type ToneBlockDatasetResolver = (
  source: string,
) => ReadonlyArray<Record<string, unknown>> | undefined;

export interface ToneBlockRuntime {
  locale: string;
  isZh: boolean;
  datasets?: Record<string, ReadonlyArray<Record<string, unknown>>>;
  resolveDataset?: ToneBlockDatasetResolver;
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
