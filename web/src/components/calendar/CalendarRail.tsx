import { Download, Lock, Pencil, Plus, Trash2, Upload } from "lucide-react";

import { getCalendarColorStyle } from "@/components/calendar/calendar-styles";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { SpaceSummary } from "@/types";
import type { Calendar } from "@/types/calendar";

export interface CalendarRailProps {
  spaces: SpaceSummary[];
  activeSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  calendars: Calendar[];
  visibleCalendarIds: ReadonlySet<string>;
  onToggleCalendar: (calendarId: string) => void;
  onCreateCalendar: () => void;
  onEditCalendar: (cal: Calendar) => void;
  onDeleteCalendar: (cal: Calendar) => void;
  onImportIcs: (calendarId?: string) => void;
  onExportIcs: (cal: Calendar) => void;
  className?: string;
}

export function CalendarRail({
  spaces,
  activeSpaceSlug,
  onSelectSpace,
  calendars,
  visibleCalendarIds,
  onToggleCalendar,
  onCreateCalendar,
  onEditCalendar,
  onDeleteCalendar,
  onImportIcs,
  onExportIcs,
  className = "",
}: CalendarRailProps) {
  const { toneLocale, t } = useI18n();

  const spaceOptions: ToneSelectOption[] = spaces.map((sp) => ({
    value: sp.slug,
    label: sp.name || sp.slug,
  }));

  const primaryExportCal =
    calendars.find((c) => visibleCalendarIds.has(c.id)) ?? calendars[0] ?? null;

  return (
    <aside
      aria-label={t("calendar.calendarsHeading")}
      className={toneCn(
        "flex min-w-0 flex-col gap-4 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3.5 lg:w-[252px] lg:shrink-0 lg:border-r lg:border-b-0",
        className,
      )}
    >
      {spaceOptions.length > 1 && (
        <div className="min-w-0">
          <ToneSelect
            size="sm"
            locale={toneLocale}
            value={activeSpaceSlug}
            onValueChange={onSelectSpace}
            options={spaceOptions}
            ariaLabel={t("nav.vault")}
          />
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
          {t("calendar.calendarsHeading")}
        </h2>
        <ToneButton
          variant="ghost"
          size="icon-xs"
          onClick={onCreateCalendar}
          aria-label={t("calendar.newCalendar")}
          title={t("calendar.newCalendar")}
        >
          <Plus size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneButton>
      </div>

      {calendars.length === 0 ? (
        <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          <p className="font-medium text-[var(--tone-ink)]">{t("calendar.noCalendars")}</p>
          <p className="mt-1">{t("calendar.noCalendarsHint")}</p>
          <ToneButton
            variant="secondary"
            size="xs"
            className="mt-2.5 w-full"
            onClick={onCreateCalendar}
          >
            <Plus size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("calendar.newCalendar")}
          </ToneButton>
        </div>
      ) : (
        <ul className="flex flex-col gap-1" role="list">
          {calendars.map((cal) => {
            const checked = visibleCalendarIds.has(cal.id);
            const color = getCalendarColorStyle(cal.color_token);
            return (
              <li
                key={cal.id}
                className="group flex items-center justify-between gap-1.5 rounded-[var(--tone-radius-sm)] px-1.5 py-1 hover:bg-[var(--tone-bg-hover)]"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <ToneCheckbox
                    size="sm"
                    locale={toneLocale}
                    checked={checked}
                    onCheckedChange={() => onToggleCalendar(cal.id)}
                    ariaLabel={cal.name}
                  />
                  <span
                    aria-hidden="true"
                    className={toneCn("h-2.5 w-2.5 shrink-0 rounded-full", color.swatchClass)}
                  />
                  <button
                    type="button"
                    onClick={() => onToggleCalendar(cal.id)}
                    className="tone-focus min-w-0 flex-1 truncate rounded-[var(--tone-radius-sm)] text-left text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
                    title={cal.name}
                  >
                    {cal.name}
                  </button>
                  {cal.is_read_only && (
                    <ToneBadge tone="neutral" icon={null} title={t("calendar.readOnlyBadge")}>
                      <Lock size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    </ToneBadge>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5 text-[var(--tone-ink-muted)] group-hover:text-[var(--tone-ink)]">
                  <ToneButton
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => onExportIcs(cal)}
                    aria-label={`${t("calendar.ics.export")} ${cal.name}`}
                    title={t("calendar.ics.export")}
                  >
                    <Download size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                  {!cal.is_read_only && (
                    <>
                      <ToneButton
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => onEditCalendar(cal)}
                        aria-label={`${t("calendar.editCalendar")} ${cal.name}`}
                        title={t("calendar.editCalendar")}
                      >
                        <Pencil size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                      </ToneButton>
                      <ToneButton
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => onDeleteCalendar(cal)}
                        aria-label={`${t("common.delete")} ${cal.name}`}
                        title={t("common.delete")}
                      >
                        <Trash2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                      </ToneButton>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-auto flex flex-wrap gap-2 border-t border-[var(--tone-border)] pt-3">
        <ToneButton
          variant="secondary"
          size="xs"
          className="flex-1"
          disabled={calendars.filter((c) => !c.is_read_only).length === 0}
          onClick={() => onImportIcs(primaryExportCal?.id)}
        >
          <Upload size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("calendar.ics.import")}
        </ToneButton>
        <ToneButton
          variant="secondary"
          size="xs"
          className="flex-1"
          disabled={!primaryExportCal}
          onClick={() => {
            if (primaryExportCal) onExportIcs(primaryExportCal);
          }}
        >
          <Download size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("calendar.ics.export")}
        </ToneButton>
      </div>
    </aside>
  );
}
