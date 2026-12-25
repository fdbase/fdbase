import { Download, Eye, FileJson, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { toneToast } from "@/components/ui/toaster";
import {
  apiSettingsOps,
  type AuditLogItem,
  type AuditLogQueryParams,
} from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { formatAuditAction } from "@/lib/human-format";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { isImeComposing } from "@/lib/tone-runtime";

export interface SettingsAuditTabProps {
  refreshTick?: number;
}

type RangeKey = "24h" | "7d" | "30d" | "all";

function actionTone(action: string): ToneBadgeTone {
  const lower = action.toLowerCase();
  if (
    lower.includes("delete") ||
    lower.includes("disable") ||
    lower.includes("revoke") ||
    lower.includes("erase")
  ) {
    return "destructive";
  }
  if (lower.includes("reset") || lower.includes("role") || lower.includes("export")) {
    return "warning";
  }
  if (lower.includes("create") || lower.includes("enable") || lower.includes("upsert")) {
    return "success";
  }
  return "neutral";
}

type AuditTranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

function humanizeAuditAction(action: string, t: AuditTranslateFn): string {
  const key = (action || "").trim().toLowerCase();
  if (!key) return "—";
  const mapped = formatAuditAction(key, t);
  if (mapped !== t("humanFormat.audit.unknown")) return mapped;
  if (key.startsWith("user.")) return t("ops.audit.action.userMember");
  if (key.startsWith("auth.")) return t("ops.audit.action.auth");
  if (key.startsWith("oidc.")) return t("ops.audit.action.oidc");
  if (key.startsWith("gateway.")) return t("ops.audit.action.gateway");
  if (key.startsWith("ops.")) return t("ops.audit.action.ops");
  if (key.startsWith("org.")) return t("ops.audit.action.org");
  if (key.startsWith("approval.")) return t("ops.audit.action.approval");
  if (key.startsWith("audit.")) return t("ops.audit.action.audit");
  return action.replace(/[._]+/g, " ");
}

function humanizeAuditTarget(
  targetType: string | undefined,
  targetId: string | undefined,
  t: AuditTranslateFn,
): string {
  if (!targetType && !targetId) return "—";
  const key = (targetType || "").trim().toLowerCase();
  const map: Record<string, TranslationKey> = {
    user: "ops.audit.target.user",
    users: "ops.audit.target.user",
    space: "ops.audit.target.space",
    document: "ops.audit.target.document",
    file: "ops.audit.target.file",
    table: "ops.audit.target.table",
    approval: "ops.audit.target.approval",
    project: "ops.audit.target.project",
    meeting: "ops.audit.target.meeting",
    workflow: "ops.audit.target.workflow",
    org: "ops.audit.target.org",
    session: "ops.audit.target.session",
    token: "ops.audit.target.token",
    oidc: "ops.audit.target.oidc",
    gateway: "ops.audit.target.gateway",
    provider: "ops.audit.target.gateway",
    backup: "ops.audit.target.backup",
    audit: "ops.audit.target.audit",
  };
  const typeLabel = map[key] ? t(map[key]) : (targetType || "").replace(/[._-]+/g, " ");
  if (!targetId) return typeLabel || "—";
  const shortId = targetId.length > 14 ? `${targetId.slice(0, 8)}…` : targetId;
  return typeLabel ? `${typeLabel}（${shortId}）` : shortId;
}

function resolveFromIso(range: RangeKey): string | undefined {
  if (range === "all") return undefined;
  const now = Date.now();
  const delta =
    range === "24h"
      ? 24 * 60 * 60 * 1000
      : range === "7d"
        ? 7 * 24 * 60 * 60 * 1000
        : 30 * 24 * 60 * 60 * 1000;
  return new Date(now - delta).toISOString();
}

export function SettingsAuditTab({ refreshTick = 0 }: SettingsAuditTabProps) {
  const { locale, toneLocale, t } = useI18n();

  const [range, setRange] = useState<RangeKey>("7d");
  const [actionCategory, setActionCategory] = useState("all");
  const [queryInput, setQueryInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  const [items, setItems] = useState<AuditLogItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [hasMore, setHasMore] = useState(false);
  const [totalEstimate, setTotalEstimate] = useState(0);
  const [loadedKey, setLoadedKey] = useState("");
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState<"csv" | "json" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [detailItem, setDetailItem] = useState<AuditLogItem | null>(null);

  const queryKey = `${range}|${actionCategory}|${debouncedQuery}|${refreshTick}|${localRefreshTick}`;
  const loading = loadedKey !== queryKey;

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(queryInput.trim()), 260);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const rangeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<RangeKey>>>(
    () => [
      { value: "24h", label: t("ops.audit.24h") },
      { value: "7d", label: t("ops.audit.7d") },
      { value: "30d", label: t("ops.audit.30d") },
      { value: "all", label: t("ops.audit.all") },
    ],
    [t],
  );

  const actionOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: t("ops.audit.allActions") },
      { value: "user.", label: t("ops.audit.usersRoles") },
      { value: "auth.", label: t("ops.audit.signInSecurity") },
      { value: "oidc.", label: t("ops.audit.enterpriseSso") },
      { value: "gateway.", label: t("ops.audit.modelConnections") },
      { value: "ops.", label: t("ops.audit.systemOperations") },
      { value: "org.", label: t("ops.audit.organizationSettings") },
      { value: "approval.", label: t("ops.audit.approvals") },
      { value: "audit.", label: t("ops.audit.auditExports") },
    ],
    [t],
  );

  const buildFilter = useCallback(
    (cursor?: string): AuditLogQueryParams => ({
      from: resolveFromIso(range),
      action: actionCategory === "all" ? undefined : actionCategory,
      q: debouncedQuery || undefined,
      limit: 50,
      cursor,
    }),
    [actionCategory, debouncedQuery, range],
  );

  useEffect(() => {
    let active = true;
    const key = queryKey;
    apiSettingsOps
      .listAuditLogs(buildFilter())
      .then((res) => {
        if (!active) return;
        setItems(res.items ?? []);
        setNextCursor(res.next_cursor);
        setHasMore(Boolean(res.has_more));
        setTotalEstimate(res.total_estimate ?? 0);
        setError(null);
      })
      .catch((err) => {
        if (!active) return;
        setError(formatHumanError(err, t, "settings.loadFailed").message);
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });
    return () => {
      active = false;
    };
  }, [buildFilter, queryKey, t]);

  async function handleLoadMore() {
    if (!hasMore || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await apiSettingsOps.listAuditLogs(buildFilter(nextCursor));
      setItems((prev) => [...prev, ...(res.items ?? [])]);
      setNextCursor(res.next_cursor);
      setHasMore(Boolean(res.has_more));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.loadFailed").message);
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleExport(format: "csv" | "json") {
    if (exporting) return;
    setExporting(format);
    try {
      const { blob, filename } = await apiSettingsOps.exportAuditLogs(format, buildFilter());
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      toneToast.success(t("ops.audit.exportedRedactedAuditLogs", { filename }));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.ops.exportFailed").message);
    } finally {
      setExporting(null);
    }
  }

  const dateLocale = locale === "zh-CN" ? "zh-CN" : "en-US";
  const formatTime = (iso: string) => {
    const ms = new Date(iso).getTime();
    return Number.isFinite(ms) ? new Date(ms).toLocaleString(dateLocale) : iso;
  };

  return (
    <div className="min-w-0 space-y-4">
      {error && (
        <ToneAlert
          tone="destructive"
          title={t("ops.audit.failedToLoadAuditLogs")}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton
              size="xs"
              variant="secondary"
              onClick={() => setLocalRefreshTick((n) => n + 1)}
            >
              {t("ops.audit.retry")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Filter & Export Toolbar */}
      <ToneCard className="flex min-w-0 flex-col gap-3 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <ToneSegmentedControl
            size="sm"
            options={rangeOptions}
            value={range}
            onChange={setRange}
            aria-label={t("ops.audit.timeRange")}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <ToneButton
              variant="secondary"
              size="xs"
              loading={exporting === "csv"}
              disabled={exporting !== null}
              onClick={() => void handleExport("csv")}
            >
              <Download
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("ops.audit.exportCsv")}
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="xs"
              loading={exporting === "json"}
              disabled={exporting !== null}
              onClick={() => void handleExport("json")}
            >
              <FileJson
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("ops.audit.exportJson")}
            </ToneButton>
          </div>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-12">
          <div className="sm:col-span-5">
            <ToneSelect
              size="sm"
              value={actionCategory}
              onValueChange={setActionCategory}
              options={actionOptions}
              aria-label={t("ops.audit.filterActionCategory")}
            />
          </div>
          <div className="sm:col-span-7">
            <ToneInputGroup size="sm">
              <ToneInputGroupAddon align="inline-start">
                <Search
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneInputGroupAddon>
              <ToneInput
                size="sm"
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && !isImeComposing(e) && queryInput) {
                    e.preventDefault();
                    setQueryInput("");
                  }
                }}
                placeholder={t("ops.audit.searchActorActionTargetOr")}
                aria-label={t("ops.audit.searchAuditLogs")}
              />
              {queryInput && (
                <ToneInputGroupAddon align="inline-end">
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    className="h-6 w-6"
                    aria-label={t("ops.audit.clearSearch")}
                    onClick={() => setQueryInput("")}
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </ToneInputGroupAddon>
              )}
            </ToneInputGroup>
          </div>
        </div>
      </ToneCard>

      {/* Audit Table */}
      <ToneSettingsSection
        title={t("ops.audit.auditTrail")}
        status={
          <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {t("ops.audit.events", { toLocaleString: totalEstimate.toLocaleString() })}
          </span>
        }
        contentClassName="p-0"
        bordered
        footer={
          hasMore ? (
            <div className="flex w-full justify-center">
              <ToneButton
                variant="secondary"
                size="sm"
                loading={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                {t("ops.audit.loadMoreEvents")}
              </ToneButton>
            </div>
          ) : undefined
        }
      >
        {loading && items.length === 0 ? (
          <div className="space-y-2.5 p-5">
            {[0, 1, 2, 3, 4].map((idx) => (
              <ToneSkeleton key={idx} variant="text" className="h-8 w-full" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <div className="p-5">
            <ToneEmptyState
              compact
              illustration="empty"
              title={t("ops.audit.noMatchingAuditEvents")}
              description={t("ops.audit.organizationChangesRoleUpdatesSession")}
            />
          </div>
        ) : (
          <div className="w-full max-w-full overflow-x-auto">
            <ToneTable bordered={false} density="compact">
              <ToneTableHeader>
                <ToneTableRow>
                  <ToneTableHead>{t("ops.audit.time")}</ToneTableHead>
                  <ToneTableHead>{t("ops.audit.actor")}</ToneTableHead>
                  <ToneTableHead>{t("ops.audit.action")}</ToneTableHead>
                  <ToneTableHead>{t("ops.audit.target")}</ToneTableHead>
                  <ToneTableHead>IP</ToneTableHead>
                  <ToneTableHead className="text-right" />
                </ToneTableRow>
              </ToneTableHeader>
              <ToneTableBody>
                {items.map((item) => {
                  const actorDisplay =
                    item.actor_name ||
                    item.actor_username ||
                    item.actor_id ||
                    t("ops.audit.system");
                  const actorTitle = item.actor_username
                    ? `${actorDisplay} (@${item.actor_username})`
                    : actorDisplay;
                  const rawTarget = [item.target_type, item.target_id].filter(Boolean).join(":");
                  const actionLabel = humanizeAuditAction(item.action, t);
                  const targetLabel = humanizeAuditTarget(item.target_type, item.target_id, t);
                  return (
                    <ToneTableRow key={`${item.id}-${item.created_at}`}>
                      <ToneTableCell className="tone-tabular whitespace-nowrap text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {formatTime(item.created_at)}
                      </ToneTableCell>
                      <ToneTableCell
                        title={actorTitle}
                        className="max-w-[160px] truncate text-[length:var(--tone-text-xs)]"
                      >
                        {actorDisplay}
                      </ToneTableCell>
                      <ToneTableCell className="whitespace-nowrap">
                        <ToneBadge tone={actionTone(item.action)} title={item.action}>
                          {actionLabel}
                        </ToneBadge>
                      </ToneTableCell>
                      <ToneTableCell
                        title={rawTarget || undefined}
                        className="max-w-[180px] truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
                      >
                        {targetLabel}
                      </ToneTableCell>
                      <ToneTableCell className="tone-tabular whitespace-nowrap font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {item.ip_addr || "—"}
                      </ToneTableCell>
                      <ToneTableCell className="text-right">
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t("ops.audit.inspectAuditEvent")}
                          onClick={() => setDetailItem(item)}
                        >
                          <Eye
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </ToneTableCell>
                    </ToneTableRow>
                  );
                })}
              </ToneTableBody>
            </ToneTable>
          </div>
        )}
      </ToneSettingsSection>

      {/* Detail Inspection Dialog */}
      <ToneDialog
        open={detailItem !== null}
        onClose={() => setDetailItem(null)}
        title={
          detailItem
            ? `${t("ops.audit.auditEvent")} · ${humanizeAuditAction(detailItem.action, t)}`
            : ""
        }
        maxWidth="md"
        locale={toneLocale}
        footer={
          detailItem ? (
            <>
              <ToneCopyButton
                value={JSON.stringify(detailItem, null, 2)}
                label={t("settings.ops.copy")}
                copiedLabel={t("settings.ops.copied")}
                size="sm"
                locale={toneLocale}
              />
              <ToneButton variant="primary" size="sm" onClick={() => setDetailItem(null)}>
                {t("common.close")}
              </ToneButton>
            </>
          ) : undefined
        }
      >
        {detailItem && (
          <div className="min-w-0 space-y-3">
            <div className="grid gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3 text-[length:var(--tone-text-xs)] sm:grid-cols-2">
              <div className="min-w-0 break-all">
                <span className="text-[var(--tone-ink-muted)]">{t("ops.audit.actionCode")}</span>
                <code className="font-mono">{detailItem.action}</code>
              </div>
              <div className="min-w-0 break-all">
                <span className="text-[var(--tone-ink-muted)]">{t("ops.audit.eventId")}</span>
                <code className="font-mono">{detailItem.id}</code>
              </div>
              <div className="min-w-0">
                <span className="text-[var(--tone-ink-muted)]">{t("ops.audit.time2")}</span>
                <span className="tone-tabular">{formatTime(detailItem.created_at)}</span>
              </div>
              <div className="min-w-0 break-all">
                <span className="text-[var(--tone-ink-muted)]">{t("ops.audit.actor2")}</span>
                <span className="font-mono">
                  {detailItem.actor_name || detailItem.actor_username || detailItem.actor_id}
                </span>
              </div>
              <div className="min-w-0">
                <span className="text-[var(--tone-ink-muted)]">IP: </span>
                <span className="tone-tabular font-mono">{detailItem.ip_addr || "—"}</span>
              </div>
            </div>
            <div className="min-w-0 max-w-full overflow-x-auto">
              <ToneCodeBlock
                title="audit-event.json"
                language="json"
                code={JSON.stringify(
                  {
                    target_type: detailItem.target_type,
                    target_id: detailItem.target_id,
                    space_id: detailItem.space_id,
                    detail: detailItem.detail ?? {},
                    impact_metrics: detailItem.impact_metrics ?? undefined,
                  },
                  null,
                  2,
                )}
                showLineNumbers={false}
                maxHeight={280}
                locale={toneLocale}
              />
            </div>
          </div>
        )}
      </ToneDialog>
    </div>
  );
}

export default SettingsAuditTab;
