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
import { useI18n } from "@/lib/i18n";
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

function humanizeAuditAction(action: string, isZh: boolean): string {
  const key = action.trim().toLowerCase();
  const exact: Record<string, [string, string]> = {
    "user.create": ["新增成员", "User created"],
    "user.created": ["新增成员", "User created"],
    "user.update": ["更新成员信息", "User updated"],
    "user.updated": ["更新成员信息", "User updated"],
    "user.role.updated": ["调整成员角色", "Role updated"],
    "user.role_updated": ["调整成员角色", "Role updated"],
    "user.disable": ["停用成员账号", "User disabled"],
    "user.disabled": ["停用成员账号", "User disabled"],
    "user.enable": ["启用成员账号", "User enabled"],
    "user.enabled": ["启用成员账号", "User enabled"],
    "user.delete": ["移除成员", "User removed"],
    "user.deleted": ["移除成员", "User removed"],
    "user.password.reset": ["重置成员密码", "Password reset"],
    "auth.login": ["账号登录", "Signed in"],
    "auth.logout": ["退出登录", "Signed out"],
    "auth.session.revoked": ["注销登录会话", "Session revoked"],
    "auth.sessions.revoked": ["注销全部会话", "All sessions revoked"],
    "auth.token.created": ["创建访问令牌", "Access token created"],
    "auth.token.revoked": ["吊销访问令牌", "Access token revoked"],
    "oidc.updated": ["更新企业单点登录", "Enterprise SSO updated"],
    "oidc.config.updated": ["更新企业单点登录", "Enterprise SSO updated"],
    "gateway.provider.upsert": ["更新模型连接", "Model connection saved"],
    "gateway.provider.delete": ["移除模型连接", "Model connection removed"],
    "gateway.route.updated": ["更新模型路由", "Model routing updated"],
    "ops.backup.created": ["创建数据备份", "Backup created"],
    "ops.backup.restored": ["恢复数据备份", "Backup restored"],
    "ops.master_key.rotated": ["轮换加密主密钥", "Master key rotated"],
    "org.updated": ["更新组织设置", "Organization updated"],
    "approval.approved": ["批准审批申请", "Approval granted"],
    "approval.rejected": ["驳回审批申请", "Approval rejected"],
    "approval.created": ["发起审批申请", "Approval requested"],
    "audit.export": ["导出审计日志", "Audit log exported"],
  };
  if (exact[key]) return isZh ? exact[key][0] : exact[key][1];
  if (key.startsWith("user.")) return isZh ? "成员与权限变更" : "Member change";
  if (key.startsWith("auth.")) return isZh ? "账号安全操作" : "Security action";
  if (key.startsWith("oidc.")) return isZh ? "企业单点登录变更" : "Enterprise SSO change";
  if (key.startsWith("gateway.")) return isZh ? "模型连接变更" : "Model connection change";
  if (key.startsWith("ops.")) return isZh ? "系统运维操作" : "System operation";
  if (key.startsWith("org.")) return isZh ? "组织设置变更" : "Organization change";
  if (key.startsWith("approval.")) return isZh ? "审批状态更新" : "Approval update";
  if (key.startsWith("audit.")) return isZh ? "审计记录操作" : "Audit action";
  return action.replace(/[._]+/g, " ");
}

function humanizeAuditTarget(
  targetType: string | undefined,
  targetId: string | undefined,
  isZh: boolean,
): string {
  if (!targetType && !targetId) return "—";
  const key = (targetType || "").trim().toLowerCase();
  const map: Record<string, [string, string]> = {
    user: ["成员", "Member"],
    users: ["成员", "Member"],
    space: ["空间", "Space"],
    document: ["文档", "Document"],
    file: ["文件", "File"],
    table: ["业务表", "Table"],
    approval: ["审批", "Approval"],
    project: ["项目", "Project"],
    meeting: ["会议", "Meeting"],
    workflow: ["自动化", "Automation"],
    org: ["组织", "Organization"],
    session: ["会话", "Session"],
    token: ["访问令牌", "Token"],
    oidc: ["企业登录", "Enterprise SSO"],
    gateway: ["模型连接", "Model"],
    provider: ["模型连接", "Model"],
    backup: ["数据备份", "Backup"],
    audit: ["审计日志", "Audit log"],
  };
  const typeLabel = map[key]
    ? isZh
      ? map[key][0]
      : map[key][1]
    : (targetType || "").replace(/[._-]+/g, " ");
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
      { value: "all", label: isZh ? "全部操作" : "All Actions" },
      { value: "user.", label: isZh ? "成员与角色" : "Users & Roles" },
      { value: "auth.", label: isZh ? "登录与安全" : "Sign-in & Security" },
      { value: "oidc.", label: isZh ? "企业单点登录" : "Enterprise SSO" },
      { value: "gateway.", label: isZh ? "模型连接" : "Model Connections" },
      { value: "ops.", label: isZh ? "系统运维" : "System Operations" },
      { value: "org.", label: isZh ? "组织设置" : "Organization Settings" },
      { value: "approval.", label: isZh ? "审批拍板" : "Approvals" },
      { value: "audit.", label: isZh ? "审计导出" : "Audit Exports" },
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
      toneToast.success(
        isZh ? `已导出脱敏审计日志：${filename}` : `Exported redacted audit logs: ${filename}`,
      );
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.ops.exportFailed").message);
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
                onKeyDown={(e) => {
                  if (e.key === "Escape" && !isImeComposing(e) && queryInput) {
                    e.preventDefault();
                    setQueryInput("");
                  }
                }}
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
                  const actorDisplay =
                    item.actor_name ||
                    item.actor_username ||
                    item.actor_id ||
                    (isZh ? "系统" : "System");
                  const actorTitle = item.actor_username
                    ? `${actorDisplay} (@${item.actor_username})`
                    : actorDisplay;
                  const rawTarget = [item.target_type, item.target_id].filter(Boolean).join(":");
                  const actionLabel = humanizeAuditAction(item.action, isZh);
                  const targetLabel = humanizeAuditTarget(item.target_type, item.target_id, isZh);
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
        title={
          detailItem
            ? `${isZh ? "审计详情" : "Audit Event"} · ${humanizeAuditAction(detailItem.action, isZh)}`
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
                <span className="text-[var(--tone-ink-muted)]">
                  {isZh ? "动作代码：" : "Action code: "}
                </span>
                <code className="font-mono">{detailItem.action}</code>
              </div>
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
