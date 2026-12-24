import { AlertTriangle, ExternalLink } from "lucide-react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSheet } from "@/components/ui/sheet";
import { useI18n } from "@/lib/i18n";
import type { SystemUpdateStatus } from "@/types";

import { resolveRiskLabel, riskTone, selectLocalizedReleaseNotes } from "./system-version-utils";

export interface SystemReleaseNotesSheetProps {
  open: boolean;
  onClose: () => void;
  version: string;
  migrationRisk?: string;
  releaseNotes: SystemUpdateStatus["release_notes"] | null | undefined;
  notesLang: "zh" | "en";
  notesLangOptions: ReadonlyArray<ToneSegmentedOption<"zh" | "en">>;
  onChangeNotesLang: (lang: "zh" | "en") => void;
}

export function SystemReleaseNotesSheet({
  open,
  onClose,
  version,
  migrationRisk,
  releaseNotes,
  notesLang,
  notesLangOptions,
  onChangeNotesLang,
}: SystemReleaseNotesSheetProps) {
  const { toneLocale, t } = useI18n();
  const {
    summary: activeNotesSummary,
    highlights: activeNotesHighlights,
    breaking: activeNotesBreaking,
  } = selectLocalizedReleaseNotes(releaseNotes, notesLang);

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      size="lg"
      title={t("update.notes.title", { version })}
      subtitle={t("update.notes.subtitle")}
      locale={toneLocale}
      footer={
        releaseNotes?.url ? (
          <a
            href={releaseNotes.url}
            target="_blank"
            rel="noopener noreferrer"
            className="tone-focus inline-flex min-h-11 items-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-1.5 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] sm:min-h-0"
          >
            {t("update.notes.openRelease")}
            <ExternalLink
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </a>
        ) : undefined
      }
    >
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToneSegmentedControl<"zh" | "en">
            size="sm"
            options={notesLangOptions}
            value={notesLang}
            onChange={onChangeNotesLang}
            locale={toneLocale}
          />
          {migrationRisk && (
            <ToneBadge tone={riskTone(migrationRisk)}>
              {resolveRiskLabel(migrationRisk, t)}
            </ToneBadge>
          )}
        </div>

        {activeNotesSummary && (
          <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
            {activeNotesSummary}
          </p>
        )}

        {activeNotesBreaking.length > 0 && (
          <ToneAlert
            tone="warning"
            title={t("update.notes.breaking")}
            icon={
              <AlertTriangle
                size={15}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="shrink-0 text-[var(--tone-warning)]"
              />
            }
            locale={toneLocale}
          >
            <ul className="list-disc space-y-1 ps-4 pt-1">
              {activeNotesBreaking.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          </ToneAlert>
        )}

        {activeNotesHighlights.length > 0 ? (
          <div className="space-y-2">
            <h3 className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
              {t("update.notes.highlights")}
            </h3>
            <ul className="space-y-2">
              {activeNotesHighlights.map((item, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink)]"
                >
                  <span
                    aria-hidden="true"
                    className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-accent)]"
                  />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          !activeNotesSummary && (
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("update.notes.empty")}
            </p>
          )
        )}
      </div>
    </ToneSheet>
  );
}
