import { ArrowLeft, Bot, Download, Link2, MoreHorizontal, ShieldCheck } from "lucide-react";
import type { RefObject } from "react";

import { MeetingStageBanner } from "@/components/meetings/MeetingStageBanner";
import {
  ToneAudioPlayer,
  type ToneAudioChapterMarker,
  type ToneAudioPlayerHandle,
} from "@/components/ui/audio-player";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type { ToneLocale } from "@/lib/tone-format";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type { MeetingItem } from "@/types";

export interface MeetingWorkbenchHeaderProps {
  selectedMeeting: MeetingItem;
  meetingSpaceSlug: string;
  selectedMeetingUri: string;
  currentUserId?: string;
  toneLocale: ToneLocale;
  audioUrl: string | null;
  audioPlayerRef: RefObject<ToneAudioPlayerHandle | null>;
  chapterMarkers: ReadonlyArray<ToneAudioChapterMarker>;
  skipSilence: boolean;
  onSkipSilenceChange: (next: boolean) => void;
  silenceRanges: ReadonlyArray<{ startSec: number; endSec: number }>;
  initialSeekSeconds: number | null;
  onAudioTimeUpdate: (sec: number) => void;
  onAudioPlayChange: (playing: boolean) => void;
  retryingTranscribe: boolean;
  onRetryTranscribe: () => void;
  onOpenImportTranscript: () => void;
  exportMenuItems: ReadonlyArray<ToneDropdownMenuItem>;
  moreMenuItems: ReadonlyArray<ToneDropdownMenuItem>;
  mobilePane: "transcript" | "analysis";
  mobilePaneOptions: ReadonlyArray<ToneSegmentedOption<"transcript" | "analysis">>;
  onMobilePaneChange: (pane: "transcript" | "analysis") => void;
  onBackToList: () => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function MeetingWorkbenchHeader({
  selectedMeeting,
  meetingSpaceSlug,
  selectedMeetingUri,
  currentUserId,
  toneLocale,
  audioUrl,
  audioPlayerRef,
  chapterMarkers,
  skipSilence,
  onSkipSilenceChange,
  silenceRanges,
  initialSeekSeconds,
  onAudioTimeUpdate,
  onAudioPlayChange,
  retryingTranscribe,
  onRetryTranscribe,
  onOpenImportTranscript,
  exportMenuItems,
  moreMenuItems,
  mobilePane,
  mobilePaneOptions,
  onMobilePaneChange,
  onBackToList,
  onNavigateUri,
}: MeetingWorkbenchHeaderProps) {
  const { t } = useI18n();
  const td = useDataT();

  return (
    <div className="sticky top-0 z-10 min-w-0 max-w-full space-y-3 border-b border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-3 sm:px-5 sm:py-3.5">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2 lg:hidden">
        <ToneButton
          variant="ghost"
          size="sm"
          className="tone-touch-target -ml-1.5 min-h-11 shrink-0 gap-1.5 px-2"
          aria-label={td("meetings.ext.backToList")}
          onClick={onBackToList}
        >
          <ArrowLeft
            aria-hidden="true"
            className="h-4 w-4 shrink-0"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <span>{toneLocale === "zh" ? "返回列表" : td("meetings.ext.backToList")}</span>
        </ToneButton>
      </div>
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="min-w-0 flex-1 truncate text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
              {selectedMeeting.title}
            </h2>
          </div>

          {(selectedMeeting.consent_ack_at ||
            selectedMeeting.retention_policy !== "keep" ||
            selectedMeeting.raw_purged_at) && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {selectedMeeting.consent_ack_at && (
                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[var(--tone-success-ink)]">
                  <ShieldCheck
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("meetings.consentVerified")}
                </span>
              )}
              {selectedMeeting.consent_ack_at && selectedMeeting.retention_policy !== "keep" && (
                <span aria-hidden="true">·</span>
              )}
              {selectedMeeting.retention_policy !== "keep" && (
                <span className="whitespace-nowrap">
                  {t(`meetings.retention.${selectedMeeting.retention_policy}`)}
                </span>
              )}
              {selectedMeeting.raw_purged_at && (
                <ToneBadge tone="warning">{t("meetings.rawPurged")}</ToneBadge>
              )}
            </div>
          )}
        </div>

        {/* Top-Right Collaboration, Ask AI & Export Bar */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {onNavigateUri && (
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={() => {
                const prompt = td("meetings.ext.askAiMeetingPrompt", {
                  meeting: selectedMeeting.title,
                  uri: selectedMeetingUri,
                });
                onNavigateUri(
                  `fdb://${encodeURIComponent(meetingSpaceSlug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
                );
              }}
            >
              <Bot
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("meetings.ext.askAiMeeting")}
            </ToneButton>
          )}

          <ToneButton
            variant="ghost"
            size="xs"
            onClick={() => {
              shellPluginRegistry.openResourceDrawer({
                spaceSlug: meetingSpaceSlug,
                uri: selectedMeetingUri,
                title: selectedMeeting.title,
                currentUserId,
                onNavigateUri,
              });
            }}
          >
            <Link2
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span className="hidden sm:inline">{td("meetings.ext.collabBtn")}</span>
          </ToneButton>

          <ToneDropdownMenu
            items={exportMenuItems}
            locale={toneLocale}
            mobileTitle={td("meetings.ext.exportBtn")}
            trigger={
              <ToneButton variant="ghost" size="xs">
                <Download
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="hidden sm:inline">{td("meetings.ext.exportBtn")}</span>
              </ToneButton>
            }
          />

          <ToneDropdownMenu
            items={moreMenuItems}
            locale={toneLocale}
            mobileTitle={td("meetings.ext.moreActions")}
            trigger={
              <ToneButton
                variant="ghost"
                size="icon-sm"
                className="tone-touch-target"
                aria-label={td("meetings.ext.moreActions")}
              >
                <MoreHorizontal
                  aria-hidden="true"
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            }
          />
        </div>
      </div>

      {/* Synchronized Audio Player */}
      {audioUrl && (
        <div className="min-w-0 max-w-full">
          <ToneAudioPlayer
            key={audioUrl}
            playerRef={audioPlayerRef}
            src={audioUrl}
            duration={selectedMeeting.duration_sec || undefined}
            playbackRates={[0.75, 1, 1.25, 1.5, 2]}
            size="sm"
            tone="primary"
            showSkipControls
            showDurationInCompact
            showMute
            chapterMarkers={chapterMarkers}
            skipSilence={skipSilence}
            onSkipSilenceChange={onSkipSilenceChange}
            silenceRanges={silenceRanges}
            initialSeekSeconds={initialSeekSeconds}
            onTimeUpdate={onAudioTimeUpdate}
            onPlayChange={onAudioPlayChange}
            locale={toneLocale}
            aria-label={td("meetings.ext.audioPlayback")}
            className="max-w-full border-0 bg-[var(--tone-bg-subtle)] shadow-none"
          />
        </div>
      )}

      {/* Async Pipeline / Audio-Only / Error Banner */}
      <MeetingStageBanner
        meeting={selectedMeeting}
        retrying={retryingTranscribe}
        toneLocale={toneLocale}
        onRetryTranscribe={onRetryTranscribe}
        onOpenImportTranscript={onOpenImportTranscript}
      />

      {/* Mobile & Tablet Pane Switcher (< xl) */}
      <div className="xl:hidden">
        <ToneSegmentedControl
          size="sm"
          options={mobilePaneOptions}
          value={mobilePane}
          onChange={onMobilePaneChange}
          aria-label={td("meetings.ext.transcriptTitle")}
        />
      </div>
    </div>
  );
}
