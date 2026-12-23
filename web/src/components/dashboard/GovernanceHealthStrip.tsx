import { Activity, Clock, Database, ShieldAlert, Workflow } from "lucide-react";

import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneRollingNumber } from "@/components/ui/rolling-number";
import type { GovernanceHealthSummary } from "@/lib/api-gov-ops";
import { toneCn } from "@/lib/tone-cn";

export function GovernanceHealthStrip({
  health,
  isZh,
  onNavigate,
}: {
  health: GovernanceHealthSummary;
  isZh: boolean;
  onNavigate?: (target: string) => void;
}) {
  const statusBadge = {
    healthy: { label: isZh ? "运行稳健" : "Healthy", tone: "success" as const },
    attention: { label: isZh ? "待关注" : "Attention", tone: "warning" as const },
    critical: { label: isZh ? "需立即处理" : "Action Needed", tone: "destructive" as const },
  }[health.status];

  const backupText =
    health.backup_status === "fresh"
      ? health.backup_age_hours != null
        ? isZh
          ? `${Math.round(health.backup_age_hours)}h 前已备份`
          : `${Math.round(health.backup_age_hours)}h ago`
        : isZh
          ? "最新备份正常"
          : "Fresh"
      : health.backup_status === "stale"
        ? isZh
          ? "超过 72h 未备份"
          : "Stale (>72h)"
        : health.backup_status === "none"
          ? isZh
            ? "尚未创建备份"
            : "No backups yet"
          : isZh
            ? "未启用"
            : "N/A";

  const cards = [
    {
      key: "sla",
      icon: Clock,
      label: isZh ? "审批时效" : "Approval Timeliness",
      value:
        health.overdue_approvals > 0
          ? isZh
            ? `${health.overdue_approvals} 项已超时`
            : `${health.overdue_approvals} overdue`
          : health.expiring_soon_approvals > 0
            ? isZh
              ? `${health.expiring_soon_approvals} 项即将到期`
              : `${health.expiring_soon_approvals} due soon`
            : health.pending_approvals > 0
              ? isZh
                ? `${health.pending_approvals} 项待处理`
                : `${health.pending_approvals} pending`
              : isZh
                ? "均按时处理"
                : "On track",
      warn: health.overdue_approvals > 0 || health.expiring_soon_approvals > 0,
      to: "#/approvals",
    },
    {
      key: "jobs",
      icon: Activity,
      label: isZh ? "后台任务" : "Background Tasks",
      value:
        health.dead_letter_jobs > 0
          ? isZh
            ? `${health.dead_letter_jobs} 项需要排查`
            : `${health.dead_letter_jobs} need attention`
          : isZh
            ? "运行正常"
            : "Running normally",
      warn: health.dead_letter_jobs > 0,
      to: "#/settings?tab=ops",
    },
    {
      key: "workflows",
      icon: Workflow,
      label: isZh ? "自动流程（24 小时）" : "Automations (24h)",
      value:
        health.failed_workflow_runs_24h > 0
          ? isZh
            ? `${health.failed_workflow_runs_24h} 次执行失败`
            : `${health.failed_workflow_runs_24h} failed`
          : isZh
            ? "全部正常"
            : "All running",
      warn: health.failed_workflow_runs_24h > 0,
      to: "#/workflows",
    },
    {
      key: "backup",
      icon: Database,
      label: isZh ? "数据备份" : "Data Backup",
      value: backupText,
      warn: health.backup_status === "stale" || health.backup_status === "none",
      to: "#/settings?tab=ops",
    },
  ];

  return (
    <section className="min-w-0 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
            {isZh ? "治理与系统健康" : "Governance & Platform Health"}
          </h2>
          <ToneBadge tone={statusBadge.tone}>{statusBadge.label}</ToneBadge>
        </div>
        {health.security_events_7d > 0 && (
          <span className="tone-tabular inline-flex min-w-0 items-center gap-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            <ShieldAlert
              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-warning)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {isZh ? (
              <>
                近 7 天安全与风控事件{" "}
                <ToneRollingNumber value={health.security_events_7d} locale="zh" /> 起
              </>
            ) : (
              <>
                <ToneRollingNumber value={health.security_events_7d} locale="en" /> security events
                (7d)
              </>
            )}
          </span>
        )}
      </div>

      <ToneAnimatedList
        animateOnMount
        disableLayout
        className="grid grid-cols-2 gap-2.5 lg:grid-cols-4"
      >
        {cards.map((c, idx) => {
          const Icon = c.icon;
          return (
            <ToneAnimatedItem key={c.key} staggerIndex={idx} className="min-w-0">
              <ToneCard
                interactive={Boolean(onNavigate)}
                onClick={onNavigate ? () => onNavigate(c.to) : undefined}
                className={toneCn(
                  "tone-card-interactive flex min-h-[56px] min-w-0 items-center justify-between gap-2 overflow-hidden px-3 py-2.5 sm:gap-3 sm:px-3.5 sm:py-3",
                  c.warn && "border-[var(--tone-border-strong)]",
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {c.label}
                  </div>
                  <div
                    className={toneCn(
                      "tone-tabular mt-0.5 truncate text-[length:var(--tone-text-sm)] font-semibold",
                      c.warn ? "text-[var(--tone-danger-ink)]" : "text-[var(--tone-ink)]",
                    )}
                  >
                    {c.value}
                  </div>
                </div>
                <Icon
                  aria-hidden="true"
                  className={toneCn(
                    "h-4 w-4 shrink-0",
                    c.warn ? "text-[var(--tone-warning)]" : "text-[var(--tone-ink-faint)]",
                  )}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneCard>
            </ToneAnimatedItem>
          );
        })}
      </ToneAnimatedList>
    </section>
  );
}
