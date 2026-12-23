import { RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";

import { isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { apiGovOps, type AuditEventRecord } from "@/lib/api-gov-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { ToneLocale } from "@/lib/tone-format";

export type AuditDrilldownCategory = "all" | "security" | "approval" | "impact";

function humanizeAuditAction(action: string, isZh: boolean): string {
  const key = action.trim().toLowerCase();
  const exact: Record<string, [string, string]> = {
    "user.create": ["新增成员", "User created"],
    "user.created": ["新增成员", "User created"],
    "user.role.updated": ["调整成员角色", "Role updated"],
    "user.role_updated": ["调整成员角色", "Role updated"],
    "user.disable": ["停用成员账号", "User disabled"],
    "user.disabled": ["停用成员账号", "User disabled"],
    "user.enable": ["启用成员账号", "User enabled"],
    "user.enabled": ["启用成员账号", "User enabled"],
    "user.password.reset": ["重置成员密码", "Password reset"],
    "auth.login": ["账号登录", "Signed in"],
    "auth.logout": ["退出登录", "Signed out"],
    "auth.session.revoked": ["注销登录会话", "Session revoked"],
    "auth.token.created": ["创建访问令牌", "Access token created"],
    "auth.token.revoked": ["吊销访问令牌", "Access token revoked"],
    "oidc.updated": ["更新企业单点登录", "Enterprise SSO updated"],
    "approval.approved": ["批准审批申请", "Approval granted"],
    "approval.rejected": ["驳回审批申请", "Approval rejected"],
    "approval.created": ["发起审批申请", "Approval requested"],
    "audit.export": ["导出审计日志", "Audit log exported"],
    "org.updated": ["更新组织设置", "Organization updated"],
  };
  if (exact[key]) return isZh ? exact[key][0] : exact[key][1];
  if (key.startsWith("user.")) return isZh ? "成员与权限变更" : "Member change";
  if (key.startsWith("auth.")) return isZh ? "账号安全操作" : "Security action";
  if (key.startsWith("oidc.")) return isZh ? "企业单点登录变更" : "Enterprise SSO change";
  if (key.startsWith("gateway.")) return isZh ? "模型连接变更" : "Model connection change";
  if (key.startsWith("ops.")) return isZh ? "系统运维操作" : "System operation";
  if (key.startsWith("org.")) return isZh ? "组织设置变更" : "Organization change";
  if (key.startsWith("approval.")) return isZh ? "审批状态更新" : "Approval update";
  if (key.startsWith("security.") || key.includes("pii")) {
    return isZh ? "安全策略拦截" : "Security guard triggered";
  }
  return action.replace(/[._]+/g, " ");
}

function humanizeTargetType(targetType: string, isZh: boolean): string {
  const key = targetType.trim().toLowerCase();
  const map: Record<string, [string, string]> = {
    user: ["成员", "Member"],
    users: ["成员", "Member"],
    space: ["空间", "Space"],
    document: ["文档", "Document"],
    file: ["文件", "File"],
    table: ["业务表", "Table"],
    record: ["记录", "Record"],
    approval: ["审批", "Approval"],
    project: ["项目", "Project"],
    meeting: ["会议", "Meeting"],
    workflow: ["自动化", "Automation"],
    org: ["组织", "Organization"],
    session: ["会话", "Session"],
    token: ["令牌", "Token"],
    oidc: ["企业登录", "SSO"],
    gateway: ["模型连接", "Model"],
    provider: ["模型连接", "Model"],
  };
  if (map[key]) return isZh ? map[key][0] : map[key][1];
  return targetType.replace(/[._-]+/g, " ");
}

export function AuditDrilldownSheet({
  open,
  onClose,
  initialCategory,
  days,
  spaceSlug,
  locale,
  toneLocale,
  isZh,
}: {
  open: boolean;
  onClose: () => void;
  initialCategory: AuditDrilldownCategory;
  days: number;
  spaceSlug: string;
  locale: string;
  toneLocale: ToneLocale;
  isZh: boolean;
}) {
  const { t } = useI18n();
  const [category, setCategory] = useState<AuditDrilldownCategory>(initialCategory);
  const [prevSync, setPrevSync] = useState<{
    open: boolean;
    initialCategory: AuditDrilldownCategory;
  }>({ open, initialCategory });
  const [tick, setTick] = useState(0);

  if (prevSync.open !== open || prevSync.initialCategory !== initialCategory) {
    setPrevSync({ open, initialCategory });
    if (open) {
      setCategory(initialCategory);
    }
  }

  const reqKey = open ? `${days}\0${category}\0${spaceSlug}\0${tick}` : "";
  const [fetchState, setFetchState] = useState<{
    key: string;
    items: AuditEventRecord[];
    total: number;
    error: string | null;
  }>({ key: "", items: [], total: 0, error: null });

  useEffect(() => {
    if (!open) return;
    let active = true;
    const controller = new AbortController();
    const key = reqKey;
    apiGovOps
      .listDashboardAuditEvents({
        days,
        category,
        spaceSlug,
        limit: 40,
        signal: controller.signal,
      })
      .then((res) => {
        if (!active) return;
        setFetchState({ key, items: res.items, total: res.total, error: null });
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setFetchState({
          key,
          items: [],
          total: 0,
          error: formatHumanError(err, t, "dashboard.loadFailed").message,
        });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [category, days, open, reqKey, spaceSlug, t]);

  const settled = fetchState.key === reqKey;
  const loading = open && !settled;
  const items = settled ? fetchState.items : [];
  const total = settled ? fetchState.total : 0;
  const error = settled ? fetchState.error : null;

  const catOptions: ReadonlyArray<ToneSegmentedOption<AuditDrilldownCategory>> = [
    { value: "all", label: isZh ? "全部" : "All" },
    { value: "security", label: isZh ? "安全与拦截" : "Security" },
    { value: "approval", label: isZh ? "审批流转" : "Approvals" },
    { value: "impact", label: isZh ? "业务产出" : "Impact" },
  ];

  const formatTime = (iso: string) => {
    try {
      return new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  };

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      title={isZh ? `经营与治理审计明细（近 ${days} 天）` : `Governance Audit Events (${days}d)`}
      locale={toneLocale}
    >
      <div className="min-w-0 max-w-full space-y-4 overflow-x-hidden">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="min-w-0 flex-1 overflow-x-auto pb-0.5">
            <ToneSegmentedControl
              size="sm"
              options={catOptions}
              value={category}
              onChange={setCategory}
              aria-label={isZh ? "事件分类" : "Event category"}
              className="w-max"
            />
          </div>
          <ToneButton
            variant="ghost"
            size="icon-sm"
            loading={loading}
            aria-label={isZh ? "刷新" : "Refresh"}
            className="tone-touch-target shrink-0"
            onClick={() => setTick((n) => n + 1)}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </div>

        {error && (
          <ToneAlert
            tone="destructive"
            title={isZh ? "加载审计事件失败" : "Failed to load audit events"}
            dismissible
            onDismiss={() => setFetchState((prev) => ({ ...prev, error: null }))}
            action={
              <ToneButton variant="secondary" size="xs" onClick={() => setTick((n) => n + 1)}>
                {isZh ? "重试" : "Retry"}
              </ToneButton>
            }
          >
            {error}
          </ToneAlert>
        )}

        {loading ? (
          <ToneSkeleton variant="text" lines={6} />
        ) : items.length === 0 ? (
          <ToneEmptyState
            compact
            illustration="inbox"
            title={isZh ? "该分类暂无审计事件" : "No audit events in this category"}
            description={
              isZh
                ? "可切换至更长时间窗口或查看全部分类。"
                : "Try switching to a broader period or category."
            }
          />
        ) : (
          <ToneListGroup
            title={
              isZh
                ? `共 ${total} 条记录，展示最新 ${items.length} 条`
                : `Showing ${items.length} of ${total}`
            }
          >
            {items.map((ev) => {
              const isSec = ev.category === "security";
              const actorLabel = ev.actor_name || ev.actor_id;
              return (
                <ToneListCell
                  key={ev.id}
                  wrap
                  leadingIcon={
                    isSec ? (
                      <ShieldAlert
                        className="h-3.5 w-3.5 text-[var(--tone-warning)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ) : (
                      <ShieldCheck
                        className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    )
                  }
                  title={
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        title={ev.action}
                        className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
                      >
                        {humanizeAuditAction(ev.action, isZh)}
                      </span>
                      {ev.target_type && (
                        <ToneBadge tone="neutral" className="max-w-full truncate">
                          {humanizeTargetType(ev.target_type, isZh)}
                        </ToneBadge>
                      )}
                    </div>
                  }
                  description={
                    <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      <span className="tone-tabular shrink-0">{formatTime(ev.created_at)}</span>
                      {actorLabel && <span className="min-w-0 break-all">{actorLabel}</span>}
                    </span>
                  }
                  showChevron={false}
                />
              );
            })}
          </ToneListGroup>
        )}
      </div>
    </ToneSheet>
  );
}
