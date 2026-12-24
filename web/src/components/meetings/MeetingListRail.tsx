import { Flame, Mic, RefreshCw } from "lucide-react";

import {
  getMeetingSourceTranslationKey,
  getMeetingStatusBadgeTone,
} from "@/components/meetings/meeting-view-helpers";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTooltip } from "@/components/ui/tooltip";
import {
  MeetingsWaveIllustration,
  SearchRadarIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import type { MeetingItem } from "@/types";

export interface MeetingListRailProps {
  meetings: ReadonlyArray<MeetingItem>;
  filteredMeetings: ReadonlyArray<MeetingItem>;
  selectedId: string | null;
  selectedMeeting: MeetingItem | null;
  mobileDetailOpen: boolean;
  loading: boolean;
  showLoadErrorEmpty: boolean;
  error: string | null;
  hasSearchFilter: boolean;
  toneLocale: ToneLocale;
  getStatusLabel: (status: string) => string;
  onRetryLoad: () => void;
  onClearSearch: () => void;
  onOpenRecorder: () => void;
  onSelectMeeting: (meeting: MeetingItem) => void;
}

export function MeetingListRail({
  meetings,
  filteredMeetings,
  selectedId,
  selectedMeeting,
  mobileDetailOpen,
  loading,
  showLoadErrorEmpty,
  error,
  hasSearchFilter,
  toneLocale,
  getStatusLabel,
  onRetryLoad,
  onClearSearch,
  onOpenRecorder,
  onSelectMeeting,
}: MeetingListRailProps) {
  const { t } = useI18n();
  const td = useDataT();

  return (
    <div
      className={toneCn(
        "lg:sticky lg:top-4 lg:col-span-3",
        mobileDetailOpen && selectedMeeting ? "hidden lg:block" : "block",
      )}
    >
      <ToneListGroup
        variant="inset"
        className="[&>[data-slot=card]]:tone-scrollbar [&>[data-slot=card]]:max-h-[calc(100vh-200px)] [&>[data-slot=card]]:min-h-[260px] [&>[data-slot=card]]:overflow-y-auto"
      >
        {loading && meetings.length === 0 ? (
          <div className="space-y-4 p-4">
            {[0, 1, 2, 3, 4].map((idx) => (
              <ToneSkeleton key={idx} variant="text" lines={2} />
            ))}
          </div>
        ) : showLoadErrorEmpty ? (
          <div className="p-4">
            <ToneEmptyState
              compact
              illustration="error"
              title={t("meetings.loadFailed")}
              description={error ?? undefined}
              action={
                <ToneButton variant="primary" size="sm" onClick={onRetryLoad}>
                  <RefreshCw
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("common.retry")}
                </ToneButton>
              }
            />
          </div>
        ) : filteredMeetings.length === 0 ? (
          <div className="p-4">
            {hasSearchFilter && meetings.length > 0 ? (
              <ToneEmptyState
                compact
                illustration={<SearchRadarIllustration size="sm" animated />}
                title={t("meetings.searchEmptyTitle")}
                description={t("meetings.searchEmptyDesc")}
                action={
                  <ToneButton variant="secondary" size="sm" onClick={onClearSearch}>
                    {t("common.clearSearch")}
                  </ToneButton>
                }
              />
            ) : (
              <ToneEmptyState
                compact
                illustration={<MeetingsWaveIllustration size="sm" animated />}
                title={t("meetings.emptyTitle")}
                description={t("meetings.emptyDesc")}
                action={
                  <ToneButton variant="primary" size="sm" onClick={onOpenRecorder}>
                    <Mic
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {td("meetings.ext.recordBtn")}
                  </ToneButton>
                }
              />
            )}
          </div>
        ) : (
          filteredMeetings.map((meeting) => {
            const selected = meeting.id === selectedId;
            const sourceKey = getMeetingSourceTranslationKey(meeting.source);
            const sourceLabel = sourceKey ? t(sourceKey) : meeting.source || "";
            const dateLabel = meeting.created_at
              ? new Date(meeting.created_at).toLocaleDateString(
                  toneLocale === "zh" ? "zh-CN" : "en-US",
                  { month: "short", day: "numeric" },
                )
              : null;
            const metaLine = [sourceLabel, dateLabel].filter(Boolean).join(" · ");
            const st = meeting.status || "ready";

            return (
              <ToneListCell
                key={meeting.id}
                title={meeting.title}
                description={
                  metaLine ? <span className="tone-tabular">{metaLine}</span> : undefined
                }
                showChevron={false}
                trailing={
                  <span className="inline-flex shrink-0 items-center gap-1.5">
                    {st !== "ready" && (
                      <ToneBadge tone={getMeetingStatusBadgeTone(st)}>
                        {getStatusLabel(st)}
                      </ToneBadge>
                    )}
                    {meeting.retention_policy !== "keep" && (
                      <ToneTooltip content={t(`meetings.retention.${meeting.retention_policy}`)}>
                        <span className="inline-flex items-center">
                          <Flame
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-warning-ink)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </span>
                      </ToneTooltip>
                    )}
                  </span>
                }
                onClick={() => onSelectMeeting(meeting)}
                className={toneCn(
                  "min-h-12 md:min-h-0",
                  selected && "bg-[var(--tone-bg-selected)]",
                )}
              />
            );
          })
        )}
      </ToneListGroup>
    </div>
  );
}
