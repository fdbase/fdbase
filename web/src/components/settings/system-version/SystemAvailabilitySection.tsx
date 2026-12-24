import {
  ArrowUpCircle,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileText,
  ShieldAlert,
} from "lucide-react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useI18n } from "@/lib/i18n";
import { isUpdateSnoozed } from "@/lib/system-update";
import type {
  SystemSecurityAdvisory,
  SystemUpdateStatus,
  SystemUpgradeHop,
  SystemUpgradePlan,
  UpdateChannel,
} from "@/types";

import {
  formatDateTime,
  resolveRiskLabel,
  resolveUrgencyLabel,
  riskTone,
  severityTone,
  stripLeadingV,
  urgencyTone,
} from "./system-version-utils";

export interface SystemAvailabilitySectionProps {
  status: SystemUpdateStatus;
  plan: SystemUpgradePlan | null;
  activeChannel: UpdateChannel;
  currentVersionClean: string;
  latestVersionClean: string;
  effectiveHops: SystemUpgradeHop[];
  effectiveAdvisories: SystemSecurityAdvisory[];
  hasImmediateSecurity: boolean;
  mutingAction: boolean;
  hasReleaseNotes: boolean;
  onOpenNotes: () => void;
  onSnooze: (days: number) => void;
  onDismiss: () => void;
}

export function SystemAvailabilitySection({
  status,
  plan,
  activeChannel,
  currentVersionClean,
  latestVersionClean,
  effectiveHops,
  effectiveAdvisories,
  hasImmediateSecurity,
  mutingAction,
  hasReleaseNotes,
  onOpenNotes,
  onSnooze,
  onDismiss,
}: SystemAvailabilitySectionProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  return (
    <ToneSettingsSection
      title={t("update.section.availabilityTitle")}
      hint={t("update.section.availabilityHint")}
      bordered
      status={
        status.update_available || status.current_yanked ? (
          <ToneBadge tone={urgencyTone(status.urgency)}>
            {resolveUrgencyLabel(status.urgency, t)}
          </ToneBadge>
        ) : (
          <ToneBadge tone="success">{t("update.status.upToDateTitle")}</ToneBadge>
        )
      }
    >
      <div className="space-y-4">
        {status.current_yanked && (
          <ToneAlert
            tone="destructive"
            title={t("update.status.yankedAlertTitle", { version: currentVersionClean })}
            locale={toneLocale}
          >
            {status.yank_reason?.trim()
              ? t("update.banner.yankedDesc", { reason: status.yank_reason.trim() })
              : t("update.banner.yankedDescDefault")}
          </ToneAlert>
        )}

        {status.update_available && latestVersionClean ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <ArrowUpCircle
                    className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="tone-tabular text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
                    {t("update.status.availableTitle", { version: latestVersionClean })}
                  </span>
                  <ToneBadge tone={riskTone(plan?.overall_risk || status.migration_risk)}>
                    {resolveRiskLabel(plan?.overall_risk || status.migration_risk || "safe", t)}
                  </ToneBadge>
                </div>
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("update.status.availableDesc", {
                    current: currentVersionClean,
                    target: latestVersionClean,
                  })}
                </p>
              </div>

              <ToneButton
                variant="secondary"
                size="sm"
                className="min-h-11 sm:min-h-0"
                onClick={onOpenNotes}
              >
                <FileText
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("update.action.viewNotes")}
              </ToneButton>
            </div>

            {/* Mandatory multi-hop upgrade DAG path */}
            {effectiveHops.length > 1 && (
              <ToneAlert
                tone="warning"
                title={t("update.hops.title", { count: effectiveHops.length })}
                locale={toneLocale}
              >
                <div className="space-y-2.5 pt-1">
                  <p className="text-[length:var(--tone-text-caption)]">{t("update.hops.hint")}</p>
                  <ol className="space-y-1.5">
                    {effectiveHops.map((hop, idx) => {
                      const hopReason = isZh
                        ? hop.reason_zh || hop.reason_en
                        : hop.reason_en || hop.reason_zh;
                      return (
                        <li
                          key={`${hop.from}-${hop.to}-${idx}`}
                          className="flex flex-wrap items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-2 text-[length:var(--tone-text-caption)]"
                        >
                          <span className="tone-tabular font-mono font-medium text-[var(--tone-ink)]">
                            {t("update.hops.step", {
                              index: idx + 1,
                              from: stripLeadingV(hop.from),
                              to: stripLeadingV(hop.to),
                            })}
                          </span>
                          <ToneBadge tone={riskTone(hop.migration_risk)}>
                            {resolveRiskLabel(hop.migration_risk, t)}
                          </ToneBadge>
                          {hop.mandatory && (
                            <ToneBadge tone="warning">{t("update.hops.mandatory")}</ToneBadge>
                          )}
                          {hopReason && (
                            <span className="w-full text-[var(--tone-ink-secondary)]">
                              {hopReason}
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </div>
              </ToneAlert>
            )}

            {/* Snooze / Dismiss controls */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-3">
              <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {hasImmediateSecurity ? (
                  <span>{t("update.action.securityNoMute")}</span>
                ) : isUpdateSnoozed(status) && status.snoozed_until ? (
                  <span>
                    {t("update.status.snoozedUntil", {
                      date: formatDateTime(status.snoozed_until, locale),
                    })}
                  </span>
                ) : status.dismissed ? (
                  <span>{t("update.status.dismissed", { version: latestVersionClean })}</span>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {hasImmediateSecurity ? (
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    className="min-h-11 sm:min-h-0"
                    loading={mutingAction}
                    onClick={() => onSnooze(1)}
                  >
                    <Clock
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("update.banner.defer24h")}
                  </ToneButton>
                ) : (
                  <>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      className="min-h-11 sm:min-h-0"
                      loading={mutingAction}
                      onClick={() => onSnooze(7)}
                    >
                      {t("update.action.snooze7d")}
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      className="min-h-11 sm:min-h-0"
                      loading={mutingAction}
                      onClick={() => onSnooze(30)}
                    >
                      {t("update.action.snooze30d")}
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      className="min-h-11 sm:min-h-0"
                      loading={mutingAction}
                      onClick={onDismiss}
                    >
                      {t("update.action.dismiss")}
                    </ToneButton>
                  </>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <CheckCircle2
                className="h-4 w-4 shrink-0 text-[var(--tone-success)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <div>
                <div className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                  {t("update.status.upToDateTitle")}
                </div>
                <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {t("update.status.upToDateDesc", {
                    channel: activeChannel,
                    version: currentVersionClean,
                  })}
                </div>
              </div>
            </div>
            {hasReleaseNotes && (
              <ToneButton
                variant="ghost"
                size="sm"
                className="min-h-11 sm:min-h-0"
                onClick={onOpenNotes}
              >
                <FileText
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("update.action.viewNotes")}
              </ToneButton>
            )}
          </div>
        )}

        {/* Security Advisories list */}
        {effectiveAdvisories.length > 0 && (
          <div className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-3">
            <div className="flex items-center gap-1.5 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
              <ShieldAlert
                className="h-4 w-4 shrink-0 text-[var(--tone-danger)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{t("update.advisories.title", { count: effectiveAdvisories.length })}</span>
            </div>
            <div className="space-y-2">
              {effectiveAdvisories.map((adv) => {
                const summary = isZh
                  ? adv.summary_zh || adv.summary_en
                  : adv.summary_en || adv.summary_zh;
                return (
                  <div
                    key={adv.id || adv.cve}
                    className="flex flex-wrap items-start justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <ToneBadge tone={severityTone(adv.severity)}>
                          {adv.severity.toUpperCase()}
                        </ToneBadge>
                        <span className="font-mono text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                          {adv.cve || adv.id}
                        </span>
                        {typeof adv.cvss === "number" && adv.cvss > 0 && (
                          <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {t("update.advisories.cvss", { score: adv.cvss.toFixed(1) })}
                          </span>
                        )}
                      </div>
                      {summary && (
                        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                          {summary}
                        </p>
                      )}
                    </div>
                    {adv.url && (
                      <a
                        href={adv.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="tone-focus inline-flex min-h-11 items-center gap-1 rounded-[var(--tone-radius-sm)] px-2 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-accent-ink)] hover:underline sm:min-h-0"
                      >
                        {t("update.advisories.openLink")}
                        <ExternalLink
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </a>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </ToneSettingsSection>
  );
}
