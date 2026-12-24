import { CheckCircle2, DatabaseBackup, Play, Trash2 } from "lucide-react";
import type { KeyboardEvent } from "react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneMeter } from "@/components/ui/meter";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { BackupDryRunResult, BackupRecord, BackupVerifyResult } from "@/types";

import { formatBackupCreatedDisplay, formatBytes } from "./ops-utils";

export interface OpsBackupsSectionProps {
  backups: BackupRecord[];
  backupLabel: string;
  creatingBackup: boolean;
  totalBackupBytes: number;
  realStorageBudgetBytes: number;
  verifyingBackupId: string | null;
  dryRunningBackupId: string | null;
  verifyResults: Record<string, BackupVerifyResult>;
  dryRunResults: Record<string, BackupDryRunResult>;
  showBackupTechDetails: boolean;
  onChangeBackupLabel: (val: string) => void;
  onBackupKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  onCreateBackup: () => void;
  onVerifyBackup: (id: string) => void;
  onDryRunRestore: (id: string) => void;
  onRequestDeleteBackup: (backup: BackupRecord) => void;
  onToggleBackupTechDetails: (open: boolean) => void;
}

export function OpsBackupsSection({
  backups,
  backupLabel,
  creatingBackup,
  totalBackupBytes,
  realStorageBudgetBytes,
  verifyingBackupId,
  dryRunningBackupId,
  verifyResults,
  dryRunResults,
  showBackupTechDetails,
  onChangeBackupLabel,
  onBackupKeyDown,
  onCreateBackup,
  onVerifyBackup,
  onDryRunRestore,
  onRequestDeleteBackup,
  onToggleBackupTechDetails,
}: OpsBackupsSectionProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  return (
    <ToneSettingsSection title={t("settings.ops.backup.title")}>
      <div className="space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="flex-1">
            <ToneInput
              size="sm"
              value={backupLabel}
              onChange={(e) => onChangeBackupLabel(e.target.value)}
              onKeyDown={onBackupKeyDown}
              placeholder={t("settings.ops.backup.labelPlaceholder")}
              aria-label={t("settings.ops.backup.labelPlaceholder")}
            />
          </div>
          <ToneButton variant="primary" size="sm" loading={creatingBackup} onClick={onCreateBackup}>
            <DatabaseBackup
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {creatingBackup
              ? t("settings.ops.backup.creating")
              : t("settings.ops.backup.createBtn")}
          </ToneButton>
        </div>

        {backups.length === 0 ? (
          <p className="py-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("settings.ops.backup.empty")}
          </p>
        ) : (
          <>
            <ToneMeter
              value={totalBackupBytes}
              min={0}
              max={realStorageBudgetBytes}
              tone="usage"
              size="sm"
              label={tOps("ops.settings.ops.backupWatermark")}
              formatValue={(val) =>
                `${formatBytes(val)} (${backups.length} ${isZh ? "份快照" : "snapshots"})`
              }
              locale={toneLocale}
            />
            <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
              {backups.map((b) => {
                const verify = verifyResults[b.id];
                const dryRun = dryRunResults[b.id];
                const createdDisplay = formatBackupCreatedDisplay(b.created_at, isZh);
                return (
                  <div key={b.id} className="space-y-2.5 py-3">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-words text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                            {b.label || (isZh ? "手动备份快照" : "Backup Snapshot")}
                          </span>
                          <span className="tone-tabular text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                            {formatBytes(b.size_bytes)}
                            {typeof b.table_count === "number"
                              ? ` (${t("settings.ops.backup.tablesCount", {
                                  count: String(b.table_count),
                                })})`
                              : ""}
                          </span>
                        </div>
                        {createdDisplay && (
                          <div className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {createdDisplay}
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          loading={verifyingBackupId === b.id}
                          onClick={() => onVerifyBackup(b.id)}
                        >
                          <CheckCircle2
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {verifyingBackupId === b.id
                            ? t("settings.ops.backup.verifying")
                            : t("settings.ops.backup.verifyBtn")}
                        </ToneButton>
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          loading={dryRunningBackupId === b.id}
                          onClick={() => onDryRunRestore(b.id)}
                        >
                          <Play
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {dryRunningBackupId === b.id
                            ? t("settings.ops.backup.dryRunning")
                            : t("settings.ops.backup.dryRunBtn")}
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`${t("common.delete")} ${b.label || b.id}`}
                          className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                          onClick={() => onRequestDeleteBackup(b)}
                        >
                          <Trash2
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </div>
                    </div>

                    {verify && (
                      <ToneCallout
                        tone={verify.valid ? "success" : "destructive"}
                        title={null}
                        locale={toneLocale}
                      >
                        {verify.valid
                          ? t("settings.ops.backup.verifyOk", {
                              tables: String(verify.table_count ?? b.table_count ?? 0),
                            })
                          : t("settings.ops.backup.verifyFail", {
                              error: verify.error || "checksum mismatch",
                            })}
                      </ToneCallout>
                    )}

                    {dryRun && (
                      <ToneCallout
                        tone={dryRun.valid && dryRun.compatible ? "info" : "warning"}
                        title={null}
                        locale={toneLocale}
                      >
                        {dryRun.valid && dryRun.compatible
                          ? t("settings.ops.backup.dryRunOk", {
                              tables: String(dryRun.table_count),
                            })
                          : t("settings.ops.backup.dryRunFail", {
                              error: dryRun.error || "incompatible snapshot",
                            })}
                      </ToneCallout>
                    )}
                  </div>
                );
              })}
            </div>
            <ToneCollapsible
              open={showBackupTechDetails}
              onOpenChange={onToggleBackupTechDetails}
              trigger={
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  {isZh
                    ? "查看备份标识与校验指纹 (ID / SHA-256)"
                    : "Inspect Snapshot IDs & SHA-256 Checksums"}
                </span>
              }
            >
              <div className="space-y-1.5 pt-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {backups.map((b) => (
                  <div
                    key={`meta-${b.id}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5"
                  >
                    <span className="break-all text-[var(--tone-ink)]">{b.id}</span>
                    {b.sha256 && <span className="break-all">sha256:{b.sha256}</span>}
                  </div>
                ))}
              </div>
            </ToneCollapsible>
          </>
        )}
      </div>
    </ToneSettingsSection>
  );
}
