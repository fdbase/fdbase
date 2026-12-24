import { Activity, Copy, Database, DatabaseBackup, HardDrive, ShieldCheck } from "lucide-react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDescriptions } from "@/components/ui/descriptions";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneKpiCard } from "@/components/ui/kpi-card";
import { ToneMeter } from "@/components/ui/meter";
import type { KBRefineryStatusResponse } from "@/lib/api-kb";
import { formatStatusLabel, type OpsHealthOverview } from "@/lib/api-settings-ops";
import { useI18n } from "@/lib/i18n";

import { formatBytes, resolveHealthOverallTone, resolveRefineryBadgeState } from "./ops-utils";

export interface OpsHealthSectionProps {
  healthOverview: OpsHealthOverview | null;
  backupsCount: number;
  totalBackupBytes: number;
  backlogJobsCount: number;
  failedJobsCount: number;
  refineryEnabled: boolean;
  refineryStatus: KBRefineryStatusResponse | null;
  copyingSnapshot: boolean;
  showHealthDiagnostics: boolean;
  onToggleHealthDiagnostics: (open: boolean) => void;
  onCopyDiagnosticsSnapshot: () => void;
}

export function OpsHealthSection({
  healthOverview,
  backupsCount,
  totalBackupBytes,
  backlogJobsCount,
  failedJobsCount,
  refineryEnabled,
  refineryStatus,
  copyingSnapshot,
  showHealthDiagnostics,
  onToggleHealthDiagnostics,
  onCopyDiagnosticsSnapshot,
}: OpsHealthSectionProps) {
  const { locale, toneLocale } = useI18n();
  const isZh = locale === "zh-CN";
  const refineryBadge = resolveRefineryBadgeState(refineryStatus, isZh);

  return (
    <div className="space-y-5">
      {/* L0 Summary KPIs: calm, human-readable operational posture */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <ToneKpiCard
          label={isZh ? "核心服务" : "Core Service"}
          value={
            healthOverview?.database.connected
              ? isZh
                ? "运行正常"
                : "Healthy"
              : isZh
                ? "连接中断"
                : "Offline"
          }
          comparison={
            healthOverview?.overall_status === "critical" ||
            healthOverview?.overall_status === "degraded"
              ? formatStatusLabel(healthOverview.overall_status, isZh)
              : isZh
                ? "数据库在线"
                : "Database online"
          }
          icon={<Database className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
        />
        <ToneKpiCard
          label={isZh ? "存储空间" : "Storage"}
          value={
            healthOverview && healthOverview.storage.total_bytes > 0
              ? `${healthOverview.storage.used_percent.toFixed(1)}%`
              : "—"
          }
          comparison={
            healthOverview && healthOverview.storage.free_bytes > 0
              ? `${isZh ? "可用" : "Free"} ${formatBytes(healthOverview.storage.free_bytes)}`
              : undefined
          }
          icon={
            <HardDrive className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          }
        />
        <ToneKpiCard
          label={isZh ? "数据备份" : "Backups"}
          value={
            backupsCount > 0 ? `${backupsCount} ${isZh ? "份" : ""}`.trim() : isZh ? "暂无" : "None"
          }
          comparison={
            backupsCount > 0
              ? formatBytes(totalBackupBytes)
              : isZh
                ? "建议定期备份"
                : "Create a backup"
          }
          icon={
            <DatabaseBackup
              className="h-4 w-4"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
        />
        <ToneKpiCard
          label={isZh ? "后台任务与安全" : "Jobs & Security"}
          value={
            failedJobsCount > 0
              ? isZh
                ? `${failedJobsCount} 项异常`
                : `${failedJobsCount} Failed`
              : healthOverview?.security.master_key_secure
                ? isZh
                  ? "一切正常"
                  : "All Clear"
                : healthOverview?.security.master_key_present
                  ? isZh
                    ? "权限待收紧"
                    : "Check Perms"
                  : isZh
                    ? "运行正常"
                    : "Healthy"
          }
          comparison={
            failedJobsCount > 0
              ? isZh
                ? "前往后台任务处理"
                : "Review in Jobs tab"
              : backlogJobsCount > 0
                ? isZh
                  ? `${backlogJobsCount} 项排队中`
                  : `${backlogJobsCount} queued`
                : isZh
                  ? "无异常积压"
                  : "No backlog"
          }
          icon={
            <ShieldCheck className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          }
        />
      </div>

      {healthOverview && (
        <ToneSettingsSection
          title={isZh ? "存储空间概览" : "Storage Overview"}
          status={
            <ToneBadge tone={resolveHealthOverallTone(healthOverview.overall_status)}>
              {formatStatusLabel(healthOverview.overall_status, isZh)}
            </ToneBadge>
          }
          footer={
            <div className="flex w-full flex-wrap items-center justify-end gap-2">
              <ToneButton
                variant="secondary"
                size="sm"
                loading={copyingSnapshot}
                onClick={onCopyDiagnosticsSnapshot}
              >
                <Copy className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {isZh ? "一键复制诊断快照" : "Copy Diagnostics Snapshot"}
              </ToneButton>
            </div>
          }
        >
          <div className="space-y-4">
            {healthOverview.storage.total_bytes > 0 && (
              <ToneMeter
                value={healthOverview.storage.used_bytes}
                min={0}
                max={healthOverview.storage.total_bytes}
                tone="usage"
                size="sm"
                label={isZh ? "数据卷存储占用" : "Data Volume Storage"}
                formatValue={() =>
                  `${formatBytes(healthOverview.storage.used_bytes)} / ${formatBytes(healthOverview.storage.total_bytes)} (${healthOverview.storage.used_percent.toFixed(1)}%)`
                }
                locale={toneLocale}
              />
            )}
          </div>
        </ToneSettingsSection>
      )}

      {/* L2 Collapsible: Full Engineering Diagnostics & Infrastructure Internals */}
      {(healthOverview || refineryEnabled) && (
        <ToneCollapsible
          variant="bordered"
          open={showHealthDiagnostics}
          onOpenChange={onToggleHealthDiagnostics}
          trigger={
            <span className="inline-flex items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-secondary)]">
              <Activity
                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>
                {isZh
                  ? refineryEnabled
                    ? "系统诊断与底层参数（数据库、运行时、安全权限与文档解析引擎）"
                    : "系统诊断与底层参数（数据库、运行时与安全权限）"
                  : refineryEnabled
                    ? "System Diagnostics & Technical Details (Database, Runtime, Security & Refinery)"
                    : "System Diagnostics & Technical Details (Database, Runtime & Security)"}
              </span>
            </span>
          }
        >
          <div className="space-y-5 pt-2">
            {healthOverview && (
              <div className="space-y-4">
                <ToneDescriptions
                  bordered={false}
                  columns={4}
                  items={[
                    {
                      id: "pg-latency",
                      label: isZh ? "PG17 数据库" : "PostgreSQL 17",
                      value: healthOverview.database.connected
                        ? `${healthOverview.database.latency_ms} ms${healthOverview.database.pg_version ? ` (v${healthOverview.database.pg_version.split(" ")[0]})` : ""}`
                        : isZh
                          ? "未连接"
                          : "Offline",
                      mono: true,
                    },
                    {
                      id: "go-heap",
                      label: isZh ? "Go 堆内存 / 协程" : "Go Heap / Goroutines",
                      value: `${healthOverview.runtime.heap_alloc_mb.toFixed(1)} MB (${healthOverview.runtime.goroutines} goroutines)`,
                      mono: true,
                    },
                    {
                      id: "sec-uid",
                      label: isZh ? "进程权限与密钥模式" : "Process UID & Key Mode",
                      value: `UID ${healthOverview.security.process_uid}${healthOverview.security.master_key_mode ? ` (${healthOverview.security.master_key_mode})` : ""}`,
                      mono: true,
                    },
                    {
                      id: "ver",
                      label: isZh ? "服务版本" : "Version",
                      value: healthOverview.runtime.version,
                      mono: true,
                    },
                    {
                      id: "go",
                      label: "Go Runtime",
                      value: healthOverview.runtime.go_version,
                      mono: true,
                    },
                    {
                      id: "bk",
                      label: isZh ? "备份占用" : "Backups Size",
                      value: `${formatBytes(healthOverview.storage.backups_bytes)} (${healthOverview.storage.backups_count})`,
                      mono: true,
                    },
                    {
                      id: "ha",
                      label: isZh ? "集群节点" : "HA Nodes",
                      value: `${healthOverview.subsystems.ha_nodes_online} ${isZh ? "在线" : "online"}`,
                    },
                  ]}
                />

                {healthOverview.database.max_conns > 0 && (
                  <ToneMeter
                    value={healthOverview.database.acquired_conns}
                    min={0}
                    max={healthOverview.database.max_conns}
                    tone="usage"
                    size="sm"
                    label={isZh ? "PG17 连接池占用" : "PG17 Pool Utilization"}
                    formatValue={() =>
                      `${healthOverview.database.acquired_conns} / ${healthOverview.database.max_conns} (${isZh ? "空闲" : "idle"} ${healthOverview.database.idle_conns})`
                    }
                    locale={toneLocale}
                  />
                )}
              </div>
            )}

            {/* Document Refinery (Kreuzberg MIT / Tier-0 Builtin) — only rendered when ext-refinery capability is active */}
            {refineryEnabled && (
              <div className="space-y-3 border-t border-[var(--tone-border-subtle)] pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                    {isZh ? "文档精炼引擎 (Refinery / Kreuzberg)" : "Document Refinery (Kreuzberg)"}
                  </span>
                  {refineryBadge && (
                    <ToneBadge tone={refineryBadge.tone}>{refineryBadge.label}</ToneBadge>
                  )}
                </div>
                <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
                  {isZh
                    ? "默认内置纯 Go Tier-0 文本/HTML/PDF 提取；可选配无状态 Kreuzberg MIT 边车（FDBASE_REFINERY_ENGINE=kreuzberg / FDBASE_REFINERY_URL）开启高精度 OCR 与版面解析。"
                    : "Uses built-in pure-Go Tier-0 extraction by default; configure stateless Kreuzberg MIT sidecar (FDBASE_REFINERY_ENGINE=kreuzberg, FDBASE_REFINERY_URL) for high-precision OCR & layout parsing."}
                </p>
                <ToneDescriptions
                  bordered={false}
                  columns={4}
                  items={[
                    {
                      id: "refinery-engine",
                      label: isZh ? "推荐边车引擎" : "Default Sidecar",
                      value: "kreuzberg (MIT)",
                      mono: true,
                    },
                    {
                      id: "refinery-env",
                      label: isZh ? "配置环境变量" : "Config Env",
                      value: "FDBASE_REFINERY_URL",
                      mono: true,
                    },
                    {
                      id: "refinery-indexed",
                      label: isZh ? "已索引文件" : "Indexed Files",
                      value: String(refineryStatus?.counts.indexed ?? 0),
                      mono: true,
                    },
                    {
                      id: "refinery-pending",
                      label: isZh ? "排队 / 异常" : "Queued / Failed",
                      value: `${(refineryStatus?.counts.queued ?? 0) + (refineryStatus?.counts.parsing ?? 0)} / ${refineryStatus?.counts.failed ?? 0}`,
                      mono: true,
                    },
                  ]}
                />
              </div>
            )}
          </div>
        </ToneCollapsible>
      )}
    </div>
  );
}
