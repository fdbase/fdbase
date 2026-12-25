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
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const refineryBadge = resolveRefineryBadgeState(refineryStatus, isZh);

  return (
    <div className="space-y-5">
      {/* L0 Summary KPIs: calm, human-readable operational posture */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <ToneKpiCard
          label={t("ops.health.coreService")}
          value={
            healthOverview?.database.connected ? t("ops.health.healthy") : t("ops.health.offline")
          }
          comparison={
            healthOverview?.overall_status === "critical" ||
            healthOverview?.overall_status === "degraded"
              ? formatStatusLabel(healthOverview.overall_status, isZh)
              : t("ops.health.databaseOnline")
          }
          icon={<Database className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
        />
        <ToneKpiCard
          label={t("ops.health.storage")}
          value={
            healthOverview && healthOverview.storage.total_bytes > 0
              ? `${healthOverview.storage.used_percent.toFixed(1)}%`
              : "—"
          }
          comparison={
            healthOverview && healthOverview.storage.free_bytes > 0
              ? `${t("ops.health.free")} ${formatBytes(healthOverview.storage.free_bytes)}`
              : undefined
          }
          icon={
            <HardDrive className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          }
        />
        <ToneKpiCard
          label={t("ops.health.backups")}
          value={
            backupsCount > 0
              ? t("ops.health.backupsCountValue", { count: backupsCount })
              : t("ops.health.none")
          }
          comparison={
            backupsCount > 0 ? formatBytes(totalBackupBytes) : t("ops.health.createABackup")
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
          label={t("ops.health.jobsSecurity")}
          value={
            failedJobsCount > 0
              ? t("ops.health.failed", { failedJobsCount })
              : healthOverview?.security.master_key_secure
                ? t("ops.health.allClear")
                : healthOverview?.security.master_key_present
                  ? t("ops.health.checkPerms")
                  : t("ops.health.healthy")
          }
          comparison={
            failedJobsCount > 0
              ? t("ops.health.reviewInJobsTab")
              : backlogJobsCount > 0
                ? t("ops.health.queued", { backlogJobsCount })
                : t("ops.health.noBacklog")
          }
          icon={
            <ShieldCheck className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          }
        />
      </div>

      {healthOverview && (
        <ToneSettingsSection
          title={t("ops.health.storageOverview")}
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
                {t("ops.health.copyDiagnosticsSnapshot")}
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
                label={t("ops.health.dataVolumeStorage")}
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
                {refineryEnabled
                  ? t("ops.health.diagnosticsTriggerWithRefinery")
                  : t("ops.health.diagnosticsTriggerBasic")}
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
                      label: t("ops.health.postgresql17"),
                      value: healthOverview.database.connected
                        ? `${healthOverview.database.latency_ms} ms${healthOverview.database.pg_version ? ` (v${healthOverview.database.pg_version.split(" ")[0]})` : ""}`
                        : t("ops.health.offline2"),
                      mono: true,
                    },
                    {
                      id: "go-heap",
                      label: t("ops.health.goHeapGoroutines"),
                      value: `${healthOverview.runtime.heap_alloc_mb.toFixed(1)} MB (${healthOverview.runtime.goroutines} goroutines)`,
                      mono: true,
                    },
                    {
                      id: "sec-uid",
                      label: t("ops.health.processUidKeyMode"),
                      value: `UID ${healthOverview.security.process_uid}${healthOverview.security.master_key_mode ? ` (${healthOverview.security.master_key_mode})` : ""}`,
                      mono: true,
                    },
                    {
                      id: "ver",
                      label: t("ops.health.version"),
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
                      label: t("ops.health.backupsSize"),
                      value: `${formatBytes(healthOverview.storage.backups_bytes)} (${healthOverview.storage.backups_count})`,
                      mono: true,
                    },
                    {
                      id: "ha",
                      label: t("ops.health.haNodes"),
                      value: `${healthOverview.subsystems.ha_nodes_online} ${t("ops.health.online")}`,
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
                    label={t("ops.health.pg17PoolUtilization")}
                    formatValue={() =>
                      `${healthOverview.database.acquired_conns} / ${healthOverview.database.max_conns} (${t("ops.health.idle")} ${healthOverview.database.idle_conns})`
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
                    {t("ops.health.documentRefineryKreuzberg")}
                  </span>
                  {refineryBadge && (
                    <ToneBadge tone={refineryBadge.tone}>{refineryBadge.label}</ToneBadge>
                  )}
                </div>
                <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
                  {t("ops.health.usesBuiltInPureGo")}
                </p>
                <ToneDescriptions
                  bordered={false}
                  columns={4}
                  items={[
                    {
                      id: "refinery-engine",
                      label: t("ops.health.defaultSidecar"),
                      value: "kreuzberg (MIT)",
                      mono: true,
                    },
                    {
                      id: "refinery-env",
                      label: t("ops.health.configEnv"),
                      value: "FDBASE_REFINERY_URL",
                      mono: true,
                    },
                    {
                      id: "refinery-indexed",
                      label: t("ops.health.indexedFiles"),
                      value: String(refineryStatus?.counts.indexed ?? 0),
                      mono: true,
                    },
                    {
                      id: "refinery-pending",
                      label: t("ops.health.queuedFailed"),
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
