import { ArrowRight, RotateCcw } from "lucide-react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneProgress } from "@/components/ui/progress";
import { useI18n } from "@/lib/i18n";
import type { SystemUpdateStatus, SystemUpgradeEvent } from "@/types";

import { eventStatusTone, formatDateTime, progressBarTone } from "./system-version-utils";

export interface SystemUpgradeConsoleSectionProps {
  status: SystemUpdateStatus;
  latestVersionClean: string;
  submittingJob: boolean;
  activeJobId: string | null;
  upgradeEvents: SystemUpgradeEvent[];
  latestEvent: SystemUpgradeEvent | null;
  streamReconnectAttempt: number;
  streamError: string | null;
  bootChangedVersion: string | null;
  onRequestApply: () => void;
  onRequestRollback: () => void;
  onDismissStreamError: () => void;
}

export function SystemUpgradeConsoleSection({
  status,
  latestVersionClean,
  submittingJob,
  activeJobId,
  upgradeEvents,
  latestEvent,
  streamReconnectAttempt,
  streamError,
  bootChangedVersion,
  onRequestApply,
  onRequestRollback,
  onDismissStreamError,
}: SystemUpgradeConsoleSectionProps) {
  const { locale, toneLocale, t } = useI18n();

  return (
    <ToneSettingsSection
      title={t("update.console.title")}
      hint={t("update.console.hint")}
      bordered
      action={
        <div className="flex flex-wrap items-center gap-2">
          {status.update_available && latestVersionClean && (
            <ToneButton
              variant={bootChangedVersion ? "secondary" : "primary"}
              size="sm"
              className="min-h-11 sm:min-h-0"
              loading={submittingJob}
              onClick={onRequestApply}
            >
              <ArrowRight
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("update.console.applyBtn", { version: latestVersionClean })}
            </ToneButton>
          )}
          <ToneButton
            variant="secondary"
            size="sm"
            className="min-h-11 sm:min-h-0"
            loading={submittingJob}
            onClick={onRequestRollback}
          >
            <RotateCcw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("update.console.rollbackBtn")}
          </ToneButton>
        </div>
      }
    >
      <div className="space-y-4">
        {bootChangedVersion && (
          <ToneAlert
            tone="success"
            title={t("update.console.bootChangedTitle")}
            locale={toneLocale}
            action={
              <ToneButton
                variant="primary"
                size="xs"
                onClick={() => {
                  if (typeof window !== "undefined") {
                    window.location.reload();
                  }
                }}
              >
                {t("update.console.reloadPage")}
              </ToneButton>
            }
          >
            {t("update.console.bootChangedDesc", { version: bootChangedVersion })}
          </ToneAlert>
        )}

        {streamReconnectAttempt > 0 && (
          <ToneAlert tone="info" locale={toneLocale}>
            {t("update.console.reconnecting", { attempt: streamReconnectAttempt })}
          </ToneAlert>
        )}

        {streamError && (
          <ToneAlert
            tone="destructive"
            dismissible
            onDismiss={onDismissStreamError}
            locale={toneLocale}
          >
            {streamError}
          </ToneAlert>
        )}

        {(activeJobId || upgradeEvents.length > 0) && (
          <div className="space-y-3">
            <ToneProgress
              value={latestEvent?.progress_pct ?? 5}
              tone={progressBarTone(latestEvent)}
              label={
                latestEvent
                  ? `${t("update.console.progressLabel")} · ${latestEvent.phase}`
                  : t("update.console.progressLabel")
              }
              showValue
              locale={toneLocale}
            />

            {upgradeEvents.length > 0 && (
              <div className="tone-scrollbar max-h-64 space-y-1.5 overflow-y-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
                {upgradeEvents.map((ev, idx) => (
                  <div
                    key={ev.id || `${ev.phase}-${idx}`}
                    className="flex flex-wrap items-baseline justify-between gap-2 text-[length:var(--tone-text-xs)]"
                  >
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <ToneBadge tone={eventStatusTone(ev.status)}>{ev.phase}</ToneBadge>
                      <span className="break-words text-[var(--tone-ink)]">{ev.message}</span>
                    </div>
                    <span className="tone-tabular shrink-0 font-mono text-[var(--tone-ink-muted)]">
                      {ev.progress_pct}% · {formatDateTime(ev.timestamp, locale)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </ToneSettingsSection>
  );
}
