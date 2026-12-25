import { Copy, Download, ExternalLink, FileJson, Trash2 } from "lucide-react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { type OrgUserItem } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { AuthMeResponse, DSAREraseResponse, DSARExportResponse } from "@/types";

import { METRIC_HIGHLIGHTS } from "./ops-utils";
import { OpsTelemetryPreferencesCard } from "./OpsTelemetryPreferencesCard";

export interface OpsDiagnosticsSectionProps {
  auth: AuthMeResponse | null;
  isAdmin: boolean;
  metricsUrl: string;
  showMetricsEndpoint: boolean;
  copyingSnapshot: boolean;
  downloadingBundle: boolean;
  gdprUsers: OrgUserItem[];
  gdprUserOptions: ReadonlyArray<ToneSelectOption>;
  gdprCustomMode: boolean;
  targetUserId: string;
  resolvedUserId: string;
  exportingDsar: boolean;
  lastExport: DSARExportResponse | null;
  eraseCert: DSAREraseResponse | null;
  onToggleMetricsEndpoint: (open: boolean) => void;
  onCopyDiagnosticsSnapshot: () => void;
  onDownloadBundle: () => void;
  onUseCurrentUser: (userId: string) => void;
  onSelectGdprUser: (val: string) => void;
  onChangeTargetUserId: (val: string) => void;
  onExportDsar: () => void;
  onDownloadLastExport: (data: DSARExportResponse) => void;
  onOpenEraseConfirm: () => void;
}

export function OpsDiagnosticsSection({
  auth,
  isAdmin,
  metricsUrl,
  showMetricsEndpoint,
  copyingSnapshot,
  downloadingBundle,
  gdprUsers,
  gdprUserOptions,
  gdprCustomMode,
  targetUserId,
  resolvedUserId,
  exportingDsar,
  lastExport,
  eraseCert,
  onToggleMetricsEndpoint,
  onCopyDiagnosticsSnapshot,
  onDownloadBundle,
  onUseCurrentUser,
  onSelectGdprUser,
  onChangeTargetUserId,
  onExportDsar,
  onDownloadLastExport,
  onOpenEraseConfirm,
}: OpsDiagnosticsSectionProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  return (
    <div className="space-y-6">
      <ToneSettingsSection
        title={isZh ? "诊断快照与排查工具" : "Diagnostics & Support Bundle"}
        hint={
          isZh
            ? "遇到异常时，可一键下载脱敏排障包或复制诊断摘要发送给技术支持。"
            : "Download a redacted support bundle or copy a diagnostics snapshot when troubleshooting."
        }
        footer={
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            {isAdmin && (
              <ToneButton
                variant="secondary"
                size="sm"
                loading={copyingSnapshot}
                onClick={onCopyDiagnosticsSnapshot}
              >
                <Copy className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {isZh ? "复制诊断快照" : "Copy Diagnostics JSON"}
              </ToneButton>
            )}
            <ToneButton
              variant="primary"
              size="sm"
              loading={downloadingBundle}
              onClick={onDownloadBundle}
            >
              <Download
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {downloadingBundle
                ? t("dashboard.ops.downloading")
                : t("settings.ops.downloadBundle")}
            </ToneButton>
          </div>
        }
      >
        <ToneCollapsible
          open={showMetricsEndpoint}
          onOpenChange={onToggleMetricsEndpoint}
          trigger={
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {t("settings.ops.metricsTitle")}
            </span>
          }
        >
          <div className="space-y-2.5 pt-2">
            <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
              <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                {metricsUrl}
              </code>
              <div className="flex shrink-0 items-center gap-1.5">
                <ToneCopyButton
                  value={metricsUrl}
                  label={t("settings.ops.copy")}
                  copiedLabel={t("settings.ops.copied")}
                  size="sm"
                  locale={toneLocale}
                />
                <ToneButton
                  variant="secondary"
                  size="xs"
                  render={<a href="/metrics" target="_blank" rel="noreferrer" />}
                >
                  {t("settings.ops.openMetrics")}
                  <ExternalLink
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {METRIC_HIGHLIGHTS.map((metric) => (
                <ToneBadge key={metric} tone="neutral" className="font-mono">
                  {metric}
                </ToneBadge>
              ))}
            </div>
          </div>
        </ToneCollapsible>
      </ToneSettingsSection>

      <OpsTelemetryPreferencesCard isAdmin={isAdmin} />

      <ToneSettingsSection title={t("settings.ops.gdprTitle")} bordered>
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-12 sm:items-end">
            <ToneField
              controlId="gdpr-user-id"
              label={
                isAdmin && gdprUsers.length > 0 && !gdprCustomMode
                  ? t("ops.settings.ops.gdprSelectUser")
                  : t("settings.ops.targetUserId")
              }
              hint={
                auth?.user.id && targetUserId !== auth.user.id ? (
                  <ToneButton
                    variant="link"
                    size="xs"
                    className="h-auto px-0 py-0 text-[length:var(--tone-text-xs)]"
                    onClick={() => onUseCurrentUser(auth.user.id)}
                  >
                    {t("ops.settings.ops.useCurrentUser")}
                  </ToneButton>
                ) : undefined
              }
              className="sm:col-span-6"
            >
              {isAdmin && gdprUsers.length > 0 && !gdprCustomMode ? (
                <ToneSelect
                  id="gdpr-user-id"
                  size="sm"
                  value={
                    gdprUsers.some((u) => u.id === resolvedUserId) ? resolvedUserId : "__custom__"
                  }
                  onValueChange={onSelectGdprUser}
                  options={gdprUserOptions}
                  aria-label={t("ops.settings.ops.gdprSelectUser")}
                />
              ) : (
                <ToneInput
                  id="gdpr-user-id"
                  size="sm"
                  value={targetUserId}
                  onChange={(e) => onChangeTargetUserId(e.target.value)}
                  placeholder={auth?.user.id || "user-uuid"}
                  className="font-mono"
                />
              )}
            </ToneField>

            <div className="flex flex-wrap items-center gap-2 sm:col-span-6 sm:justify-end">
              <ToneButton
                variant="secondary"
                size="sm"
                loading={exportingDsar}
                onClick={onExportDsar}
              >
                <FileJson
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {exportingDsar ? t("settings.ops.exporting") : t("settings.ops.exportBtn")}
              </ToneButton>

              {isAdmin && (
                <ToneButton
                  variant="destructive"
                  size="sm"
                  disabled={!resolvedUserId}
                  onClick={onOpenEraseConfirm}
                >
                  <Trash2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("settings.ops.eraseBtn")}
                </ToneButton>
              )}
            </div>
          </div>

          {lastExport && (
            <ToneCallout
              tone="info"
              title={t("ops.settings.ops.dsarReady")}
              action={
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() => onDownloadLastExport(lastExport)}
                >
                  <Download
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("ops.settings.ops.dsarDownloadAgain")}
                </ToneButton>
              }
              locale={toneLocale}
            >
              <span className="tone-tabular text-[length:var(--tone-text-xs)]">
                {t("ops.settings.ops.dsarSummaryRecords", {
                  spaces: Array.isArray(lastExport.spaces) ? lastExport.spaces.length : 0,
                  conversations: Array.isArray(lastExport.conversations)
                    ? lastExport.conversations.length
                    : 0,
                  approvals: Array.isArray(lastExport.approvals) ? lastExport.approvals.length : 0,
                })}
                {lastExport.exported_at
                  ? ` · ${new Date(lastExport.exported_at).toLocaleString()}`
                  : ""}
              </span>
            </ToneCallout>
          )}

          {eraseCert && (
            <ToneCallout
              tone="success"
              title={t("settings.ops.certificateTitle")}
              locale={toneLocale}
            >
              <span className="font-mono text-[length:var(--tone-text-xs)]">
                {t("settings.ops.certificateId")}: {eraseCert.certificate_id} ·{" "}
                {t("settings.ops.erasedAt")}: {eraseCert.erased_at}
              </span>
            </ToneCallout>
          )}
        </div>
      </ToneSettingsSection>
    </div>
  );
}
