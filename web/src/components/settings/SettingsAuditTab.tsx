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
import { useI18n } from "@/lib/i18n";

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
  const isZh = locale === "zh-CN";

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
      { value: "24h", label: isZh ? "24 小时" : "24h" },
      { value: "7d", label: isZh ? "7 天" : "7d" },
      { value: "30d", label: isZh ? "30 天" : "30d" },
      { value: "all", label: isZh ? "全部" : "All" },
    ],
    [isZh],
  );

  const actionOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: isZh ? "全部动作" : "All Actions" },
      { value: "user.", label: isZh ? "成员与角色 (user.*)" : "Users & Roles (user.*)" },
      { value: "auth.", label: isZh ? "认证与令牌 (auth.*)" : "Auth & Tokens (auth.*)" },
      { value: "oidc.", label: isZh ? "企业单点登录 (oidc.*)" : "OIDC SSO (oidc.*)" },
      { value: "gateway.", label: isZh ? "模型网关 (gateway.*)" : "Model Gateway (gateway.*)" },
      { value: "ops.", label: isZh ? "平台运维 (ops.*)" : "Platform Ops (ops.*)" },
      { value: "org.", label: isZh ? "组织设置 (org.*)" : "Organization (org.*)" },
      { value: "approval.", label: isZh ? "审批拍板 (approval.*)" : "Approvals (approval.*)" },
      { value: "audit.", label: isZh ? "审计导出 (audit.*)" : "Audit Exports (audit.*)" },
    ],
    [isZh],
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
        setError(
          err instanceof Error
            ? err.message
            : isZh
              ? "加载审计日志失败"
              : "Failed to load audit logs",
        );
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });
    return () => {
      active = false;
    };
  }, [buildFilter, queryKey, isZh]);

  async function handleLoadMore() {
    if (!hasMore || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await apiSettingsOps.listAuditLogs(buildFilter(nextCursor));
      setItems((prev) => [...prev, ...(res.items ?? [])]);
      setNextCursor(res.next_cursor);
      setHasMore(Boolean(res.has_more));
    } catch (err) {
      toneToast.error(
        err instanceof Error ? err.message : isZh ? "加载更多失败" : "Failed to load more",
      );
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
      toneToast.success(
        isZh ? `已导出脱敏审计日志：${filename}` : `Exported redacted audit logs: ${filename}`,
      );
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : isZh ? "导出失败" : "Export failed");
    } finally {
      setExporting(null);
    }
  }

  const dateLocale = isZh ? "zh-CN" : "en-US";
  const formatTime = (iso: string) => {
    const ms = new Date(iso).getTime();
    return Number.isFinite(ms) ? new Date(ms).toLocaleString(dateLocale) : iso;
  };

  return (
    <div className="min-w-0 space-y-4">
      {error && (
        <ToneAlert
          tone="destructive"
          title={isZh ? "加载审计日志失败" : "Failed to load audit logs"}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton
              size="xs"
              variant="secondary"
              onClick={() => setLocalRefreshTick((n) => n + 1)}
            >
              {isZh ? "重试" : "Retry"}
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
            aria-label={isZh ? "时间范围" : "Time range"}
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
              {isZh ? "导出 CSV" : "Export CSV"}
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
              {isZh ? "导出 JSON" : "Export JSON"}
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
              aria-label={isZh ? "筛选操作类型" : "Filter action category"}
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
                placeholder={
                  isZh
                    ? "搜索操作者、动作、目标资源或明细…"
                    : "Search actor, action, target or detail…"
                }
                aria-label={isZh ? "搜索审计日志" : "Search audit logs"}
              />
              {queryInput && (
                <ToneInputGroupAddon align="inline-end">
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    className="h-6 w-6"
                    aria-label={isZh ? "清空搜索" : "Clear search"}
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
        title={isZh ? "操作审计记录" : "Audit Trail"}
        status={
          <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {isZh
              ? `共 ${totalEstimate.toLocaleString()} 条`
              : `${totalEstimate.toLocaleString()} events`}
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
                {isZh ? "加载更多记录" : "Load more events"}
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
              title={isZh ? "当前筛选条件下无审计记录" : "No matching audit events"}
              description={
                isZh
                  ? "组织配置、成员角色、会话踢出、模型网关与灾备运维操作均会自动记录并脱敏。"
                  : "Organization changes, role updates, session revocations, gateway edits, and ops actions are logged automatically."
              }
            />
          </div>
        ) : (
          <div className="w-full max-w-full overflow-x-auto">
            <ToneTable bordered={false} density="compact">
              <ToneTableHeader>
                <ToneTableRow>
                  <ToneTableHead>{isZh ? "时间" : "Time"}</ToneTableHead>
                  <ToneTableHead>{isZh ? "操作者" : "Actor"}</ToneTableHead>
                  <ToneTableHead>{isZh ? "动作" : "Action"}</ToneTableHead>
                  <ToneTableHead>{isZh ? "目标资源" : "Target"}</ToneTableHead>
                  <ToneTableHead>IP</ToneTableHead>
                  <ToneTableHead className="text-right" />
                </ToneTableRow>
              </ToneTableHeader>
              <ToneTableBody>
                {items.map((item) => {
                  const actorDisplay = item.actor_name
                    ? `${item.actor_name}${item.actor_username ? ` (@${item.actor_username})` : ""}`
                    : item.actor_username
                      ? `@${item.actor_username}`
                      : item.actor_id;
                  return (
                    <ToneTableRow key={`${item.id}-${item.created_at}`}>
                      <ToneTableCell className="tone-tabular whitespace-nowrap font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {formatTime(item.created_at)}
                      </ToneTableCell>
                      <ToneTableCell className="max-w-[160px] truncate text-[length:var(--tone-text-xs)]">
                        {actorDisplay}
                      </ToneTableCell>
                      <ToneTableCell className="whitespace-nowrap">
                        <ToneBadge tone={actionTone(item.action)} className="font-mono">
                          {item.action}
                        </ToneBadge>
                      </ToneTableCell>
                      <ToneTableCell className="max-w-[180px] truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                        {[item.target_type, item.target_id].filter(Boolean).join(":") || "—"}
                      </ToneTableCell>
                      <ToneTableCell className="tone-tabular whitespace-nowrap font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {item.ip_addr || "—"}
                      </ToneTableCell>
                      <ToneTableCell className="text-right">
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={isZh ? "查看事件详情" : "Inspect audit event"}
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
        title={detailItem ? `${isZh ? "审计详情" : "Audit Event"} · ${detailItem.action}` : ""}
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
                <span className="text-[var(--tone-ink-muted)]">
                  {isZh ? "事件 ID：" : "Event ID: "}
                </span>
                <code className="font-mono">{detailItem.id}</code>
              </div>
              <div className="min-w-0">
                <span className="text-[var(--tone-ink-muted)]">{isZh ? "时间：" : "Time: "}</span>
                <span className="tone-tabular">{formatTime(detailItem.created_at)}</span>
              </div>
              <div className="min-w-0 break-all">
                <span className="text-[var(--tone-ink-muted)]">
                  {isZh ? "操作者：" : "Actor: "}
                </span>
                <span className="font-mono">
                  {detailItem.actor_name || detailItem.actor_username || detailItem.actor_id}
                </span>
              </div>
              <div className="min-w-0">
                <span className="text-[var(--tone-ink-muted)]">IP: </span>
                <span className="font-mono">{detailItem.ip_addr || "—"}</span>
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
