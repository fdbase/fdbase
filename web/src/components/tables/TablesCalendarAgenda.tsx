import { Calendar as CalendarIcon, Plus } from "lucide-react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { formatDayAgendaHeading, type DateKey } from "@/lib/calendar-grid";
import { useI18n } from "@/lib/i18n";
import type { TableRecord } from "@/types";
import type { AgendaDayGroup, TableCalendarEntry } from "./table-calendar-utils";

interface TablesCalendarAgendaProps {
  agendaGroups: ReadonlyArray<AgendaDayGroup>;
  todayKey: DateKey;
  hasActiveFilters: boolean;
  canCreateOnDay: boolean;
  creatingDateKey: DateKey | null;
  onJumpToToday: () => void;
  onResetFilters?: () => void;
  onQuickCreateOnDay: (dateKey: DateKey) => void;
  onOpenRecordDetail: (record: TableRecord) => void;
  renderEntryTitle: (entry: TableCalendarEntry) => React.ReactNode;
}

export function TablesCalendarAgenda({
  agendaGroups,
  todayKey,
  hasActiveFilters,
  canCreateOnDay,
  creatingDateKey,
  onJumpToToday,
  onResetFilters,
  onQuickCreateOnDay,
  onOpenRecordDetail,
  renderEntryTitle,
}: TablesCalendarAgendaProps) {
  const { locale, t } = useI18n();

  return (
    <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden">
      {agendaGroups.length === 0 ? (
        <div className="p-8">
          <ToneEmptyState
            icon={
              <CalendarIcon
                className="h-7 w-7 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            }
            title={t("tables.calendar.emptyMonthTitle")}
            description={t("tables.calendar.emptyMonthDesc")}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <ToneButton variant="secondary" size="sm" onClick={onJumpToToday}>
                  {t("tables.calendar.today")}
                </ToneButton>
                {hasActiveFilters && onResetFilters && (
                  <ToneButton variant="secondary" size="sm" onClick={onResetFilters}>
                    {t("tables.calendar.resetFilters")}
                  </ToneButton>
                )}
              </div>
            }
          />
        </div>
      ) : (
        <div className="divide-y divide-[var(--tone-border)]">
          {agendaGroups.map((group) => {
            const isTodayGroup = group.dateKey === todayKey;
            return (
              <section
                key={group.dateKey}
                aria-label={formatDayAgendaHeading(group.dateKey, locale)}
                className="p-3 sm:p-4"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="tone-tabular text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                      {formatDayAgendaHeading(group.dateKey, locale)}
                    </h3>
                    {isTodayGroup && (
                      <ToneBadge tone="info" size="sm">
                        {t("tables.calendar.today")}
                      </ToneBadge>
                    )}
                  </div>

                  {canCreateOnDay && (
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      disabled={Boolean(creatingDateKey)}
                      loading={creatingDateKey === group.dateKey}
                      aria-label={t("tables.calendar.addOnDay", { date: group.dateKey })}
                      onClick={() => onQuickCreateOnDay(group.dateKey)}
                    >
                      <Plus
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("tables.newRow")}
                    </ToneButton>
                  )}
                </div>

                <div className="space-y-1.5">
                  {group.entries.map((entry) => (
                    <button
                      key={entry.record.id}
                      type="button"
                      onClick={() => onOpenRecordDetail(entry.record)}
                      style={{
                        backgroundColor: entry.tone.bg,
                        borderColor: entry.tone.border,
                        color: entry.tone.text,
                      }}
                      className="tone-focus flex w-full flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border px-3 py-2 text-left text-[length:var(--tone-text-xs)] transition-opacity duration-[var(--tone-dur-micro)] hover:opacity-90"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        {renderEntryTitle(entry)}
                        {entry.isMultiDay && (
                          <div className="tone-tabular pl-3 text-[length:var(--tone-text-xs)] font-normal">
                            {t("tables.calendar.rangeSpan", {
                              start: entry.startKey,
                              end: entry.endKey,
                            })}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {entry.colorLabel && (
                          <ToneBadge tone="neutral" size="sm">
                            {entry.colorLabel}
                          </ToneBadge>
                        )}
                        <span className="tone-tabular font-normal">
                          #{entry.record.auto_number}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </ToneCard>
  );
}
