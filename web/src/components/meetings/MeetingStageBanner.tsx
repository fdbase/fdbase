import { AudioLines, RefreshCw, Upload } from "lucide-react";
import { useMemo } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneProgress } from "@/components/ui/progress";
import { ToneStepper, type ToneStepperStep } from "@/components/ui/stepper";
import { useDataT } from "@/lib/api-data";
import type { ToneLocale } from "@/lib/tone-format";
import type { MeetingItem } from "@/types";

interface MeetingStageBannerProps {
  meeting: MeetingItem;
  retrying: boolean;
  toneLocale: ToneLocale;
  onRetryTranscribe: () => void;
  onOpenImportTranscript: () => void;
}

export function MeetingStageBanner({
  meeting,
  retrying,
  toneLocale,
  onRetryTranscribe,
  onOpenImportTranscript,
}: MeetingStageBannerProps) {
  const td = useDataT();
  const status = meeting.status || "ready";

  const stageState = useMemo(() => {
    const progress =
      typeof meeting.progress_pct === "number" && Number.isFinite(meeting.progress_pct)
        ? Math.min(100, Math.max(0, meeting.progress_pct))
        : status === "uploaded"
          ? 20
          : status === "transcribing"
            ? 50
            : status === "analyzing"
              ? 82
              : 100;

    let currentIndex = 0;
    if (status === "uploaded") currentIndex = 0;
    else if (status === "transcribing") currentIndex = progress >= 65 ? 2 : 1;
    else if (status === "analyzing") currentIndex = 3;
    else if (status === "failed") currentIndex = progress >= 70 ? 3 : progress >= 35 ? 1 : 0;

    const steps: ToneStepperStep[] = [
      {
        id: "upload",
        label: td("meetings.ext.stage.upload"),
        status: currentIndex > 0 ? "done" : status === "failed" ? "error" : "active",
      },
      {
        id: "transcribe",
        label: td("meetings.ext.stage.transcribe"),
        status:
          currentIndex > 1
            ? "done"
            : currentIndex === 1
              ? status === "failed"
                ? "error"
                : "active"
              : "pending",
      },
      {
        id: "diarize",
        label: td("meetings.ext.stage.diarize"),
        status: currentIndex > 2 ? "done" : currentIndex === 2 ? "active" : "pending",
      },
      {
        id: "analyze",
        label: td("meetings.ext.stage.analyze"),
        status:
          status === "ready"
            ? "done"
            : currentIndex === 3
              ? status === "failed"
                ? "error"
                : "active"
              : "pending",
      },
    ];

    return { progress, currentIndex, steps };
  }, [meeting.progress_pct, status, td]);

  if (status === "ready") return null;

  if (status === "audio_only") {
    return (
      <ToneAlert
        tone="info"
        locale={toneLocale}
        title={td("meetings.ext.status.audio_only")}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <ToneButton
              variant="secondary"
              size="xs"
              loading={retrying}
              onClick={onRetryTranscribe}
            >
              <RefreshCw
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("meetings.ext.retryTranscribe")}
            </ToneButton>
            <ToneButton variant="ghost" size="xs" onClick={onOpenImportTranscript}>
              <Upload
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("meetings.ext.importSubtitleQuick")}
            </ToneButton>
          </div>
        }
      >
        <div className="space-y-1">
          {meeting.stage_message ? (
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {meeting.stage_message}
            </p>
          ) : null}
          <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
            {td("meetings.ext.audioOnlyNotice")}
          </p>
        </div>
      </ToneAlert>
    );
  }

  if (status === "failed") {
    return (
      <ToneAlert
        tone="destructive"
        locale={toneLocale}
        title={td("meetings.ext.status.failed")}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <ToneButton
              variant="secondary"
              size="xs"
              loading={retrying}
              onClick={onRetryTranscribe}
            >
              <RefreshCw
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("meetings.ext.retryTranscribe")}
            </ToneButton>
            <ToneButton variant="ghost" size="xs" onClick={onOpenImportTranscript}>
              <Upload
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("meetings.ext.importSubtitleQuick")}
            </ToneButton>
          </div>
        }
      >
        <div className="space-y-2">
          <p className="text-[length:var(--tone-text-caption)]">
            {meeting.error_message || meeting.stage_message || td("meetings.ext.status.failed")}
          </p>
          <div className="min-w-0 max-w-full overflow-x-auto pb-0.5">
            <ToneStepper steps={stageState.steps} currentIndex={stageState.currentIndex} />
          </div>
        </div>
      </ToneAlert>
    );
  }

  // Active processing states: uploaded | transcribing | analyzing
  return (
    <ToneCard
      variant="subtle"
      radius="md"
      role="status"
      aria-live="polite"
      className="space-y-3 px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
          <AudioLines
            aria-hidden="true"
            className="h-3.5 w-3.5 text-[var(--tone-info-ink)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <span>
            {meeting.stage_message ||
              td(
                status === "analyzing"
                  ? "meetings.ext.status.analyzing"
                  : status === "uploaded"
                    ? "meetings.ext.status.uploaded"
                    : "meetings.ext.status.transcribing",
              )}
          </span>
        </div>
        <span className="tone-tabular text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
          {stageState.progress}%
        </span>
      </div>
      <ToneProgress
        value={stageState.progress}
        max={100}
        size="sm"
        tone="info"
        ariaLabel={meeting.stage_message || td("meetings.ext.status.transcribing")}
        locale={toneLocale}
      />
      <div className="min-w-0 max-w-full overflow-x-auto pb-0.5">
        <ToneStepper steps={stageState.steps} currentIndex={stageState.currentIndex} />
      </div>
    </ToneCard>
  );
}
