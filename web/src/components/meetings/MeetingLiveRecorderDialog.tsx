import { Mic, Pause, Play, Square, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  MeetingASRStatus,
  MeetingItem,
  MeetingRetentionPolicy,
  MeetingTemplateKey,
} from "@/types";

import { formatMsToTimecode, MEETING_PRESET_TEMPLATES } from "./meeting-utils";

interface MeetingLiveRecorderDialogProps {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  asrStatus: MeetingASRStatus | null;
  toneLocale: ToneLocale;
  onCreated: (meeting: MeetingItem) => void;
}

type RecorderPhase = "idle" | "recording" | "paused" | "submitting";

const LEVEL_BAR_COUNT = 24;
const IDLE_LEVELS = Array.from({ length: LEVEL_BAR_COUNT }, () => 0.14);

function canUseLiveMicrophone(): { allowed: boolean; isHttpBlocked: boolean } {
  if (typeof window === "undefined") return { allowed: false, isHttpBlocked: false };
  if (!window.isSecureContext) return { allowed: false, isHttpBlocked: true };
  const supported =
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== "undefined";
  return { allowed: supported, isHttpBlocked: false };
}

function defaultMeetingStamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

export function MeetingLiveRecorderDialog({
  open,
  onClose,
  spaceSlug,
  asrStatus,
  toneLocale,
  onCreated,
}: MeetingLiveRecorderDialogProps) {
  const { t } = useI18n();
  const td = useDataT();
  const { allowed: micAllowed, isHttpBlocked } = useMemo(() => canUseLiveMicrophone(), []);

  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [levels, setLevels] = useState<number[]>(IDLE_LEVELS);
  const [title, setTitle] = useState(() =>
    td("meetings.ext.recorderDefaultTitle", { time: defaultMeetingStamp() }),
  );
  const [language, setLanguage] = useState("auto");
  const [templateKey, setTemplateKey] = useState<MeetingTemplateKey>("general");
  const [hotwordsText, setHotwordsText] = useState("");
  const [retention, setRetention] = useState<MeetingRetentionPolicy>("keep");
  const [consentAck, setConsentAck] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const discardRef = useRef(false);
  const mimeTypeRef = useRef<string>("audio/webm");

  const retentionOptions = useMemo<ReadonlyArray<ToneSegmentedOption<MeetingRetentionPolicy>>>(
    () => [
      { value: "keep", label: t("meetings.retention.keep") },
      { value: "burn_24h", label: t("meetings.retention.burn_24h") },
      { value: "burn_7d", label: t("meetings.retention.burn_7d") },
    ],
    [t],
  );

  const languageOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "auto", label: t("meetings.transcribeDialog.lang.auto") },
      { value: "zh", label: t("meetings.transcribeDialog.lang.zh") },
      { value: "en", label: t("meetings.transcribeDialog.lang.en") },
      { value: "ja", label: t("meetings.transcribeDialog.lang.ja") },
    ],
    [t],
  );

  const templateOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      MEETING_PRESET_TEMPLATES.map((tpl) => ({
        value: tpl.key,
        label: td(tpl.labelKey),
      })),
    [td],
  );

  const cleanupMedia = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    setLevels(IDLE_LEVELS);
  }, []);

  // Anti-accidental close guard while recording or paused
  useEffect(() => {
    if (phase !== "recording" && phase !== "paused") return;
    const guardMsg = td("meetings.ext.recorderUnloadGuard");
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = guardMsg;
      return guardMsg;
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [phase, td]);

  useEffect(() => {
    return () => {
      discardRef.current = true;
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        try {
          recorderRef.current.stop();
        } catch {
          // Ignore stop errors on unmount
        }
      }
      cleanupMedia();
    };
  }, [cleanupMedia]);

  function startLevelMeter(stream: MediaStream) {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);

      const sample = () => {
        analyser.getByteFrequencyData(data);
        const next: number[] = [];
        for (let i = 0; i < LEVEL_BAR_COUNT; i += 1) {
          const bin =
            data[Math.min(data.length - 1, Math.floor((i / LEVEL_BAR_COUNT) * data.length))] ?? 0;
          next.push(Math.max(0.14, Math.min(1, bin / 210)));
        }
        setLevels(next);
        rafRef.current = window.requestAnimationFrame(sample);
      };
      rafRef.current = window.requestAnimationFrame(sample);
    } catch {
      // AudioContext optional; recording still proceeds
    }
  }

  async function handleStartRecording() {
    if (!micAllowed || phase !== "idle") return;
    if (!consentAck) {
      setError(t("meetings.importDialog.consentError"));
      return;
    }
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      discardRef.current = false;

      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : "audio/mp4";
      mimeTypeRef.current = mimeType;

      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        cleanupMedia();
        const shouldDiscard = discardRef.current;
        discardRef.current = false;
        const blob = new Blob(chunksRef.current, { type: mimeTypeRef.current || "audio/webm" });
        chunksRef.current = [];
        recorderRef.current = null;

        if (shouldDiscard || blob.size === 0) {
          setPhase("idle");
          setElapsedMs(0);
          return;
        }
        void submitRecordedBlob(blob);
      };

      recorder.start(1000);
      setElapsedMs(0);
      setPhase("recording");
      startLevelMeter(stream);

      timerRef.current = window.setInterval(() => {
        if (recorderRef.current?.state === "recording") {
          setElapsedMs((prev) => prev + 250);
        }
      }, 250);
    } catch (err) {
      cleanupMedia();
      setPhase("idle");
      if (
        err instanceof DOMException &&
        (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")
      ) {
        setError(t("capture.micDenied"));
      } else {
        setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      }
    }
  }

  function handlePauseResume() {
    const rec = recorderRef.current;
    if (!rec) return;
    if (phase === "recording" && rec.state === "recording") {
      rec.pause();
      setPhase("paused");
      setLevels(IDLE_LEVELS);
    } else if (phase === "paused" && rec.state === "paused") {
      rec.resume();
      setPhase("recording");
    }
  }

  function handleStopAndCreate() {
    const rec = recorderRef.current;
    if (!rec || rec.state === "inactive") return;
    discardRef.current = false;
    setPhase("submitting");
    rec.stop();
  }

  function handleDiscard() {
    const rec = recorderRef.current;
    discardRef.current = true;
    if (rec && rec.state !== "inactive") {
      rec.stop();
    } else {
      cleanupMedia();
      setPhase("idle");
      setElapsedMs(0);
    }
  }

  async function submitRecordedBlob(blob: Blob) {
    setPhase("submitting");
    setError(null);
    const ext = mimeTypeRef.current.includes("mp4") ? "m4a" : "webm";
    const finalTitle =
      title.trim() || td("meetings.ext.recorderDefaultTitle", { time: defaultMeetingStamp() });
    const hotwords = hotwordsText
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    try {
      const created = await api.transcribeMeetingAudio(spaceSlug, {
        title: finalTitle,
        file: blob,
        filename: `meeting-recording.${ext}`,
        mime_type: blob.type || "audio/webm",
        language: language !== "auto" ? language : undefined,
        hotwords: hotwords.length > 0 ? hotwords : undefined,
        source: "audio_ingest",
        consent_ack: true,
        retention_policy: retention,
        template_key: templateKey,
        auto_enhance: true,
        async: true,
      });

      if (created.status === "audio_only") {
        toneToast.success(td("meetings.ext.recorderCreatedAudioOnly"));
      } else {
        toneToast.success(t("meetings.transcribeDialog.successToast", { title: created.title }));
      }
      setPhase("idle");
      setElapsedMs(0);
      setTitle(td("meetings.ext.recorderDefaultTitle", { time: defaultMeetingStamp() }));
      setHotwordsText("");
      setConsentAck(false);
      setError(null);
      onCreated(created);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      setPhase("idle");
    }
  }

  const isBusy = phase === "recording" || phase === "paused" || phase === "submitting";

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!isBusy) onClose();
      }}
      closeDisabled={isBusy}
      title={td("meetings.ext.recorderTitle")}
      maxWidth="md"
      locale={toneLocale}
      footer={
        <>
          {phase === "idle" ? (
            <>
              <ToneButton variant="secondary" size="sm" onClick={onClose}>
                {t("common.cancel")}
              </ToneButton>
              <ToneButton
                variant="primary"
                size="sm"
                disabled={!micAllowed}
                onClick={() => void handleStartRecording()}
              >
                <Mic
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {td("meetings.ext.recorderStart")}
              </ToneButton>
            </>
          ) : (
            <>
              <ToneButton
                variant="ghost"
                size="sm"
                disabled={phase === "submitting"}
                onClick={handleDiscard}
              >
                <X
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {td("meetings.ext.recorderDiscard")}
              </ToneButton>
              <ToneButton
                variant="secondary"
                size="sm"
                disabled={phase === "submitting"}
                onClick={handlePauseResume}
              >
                {phase === "paused" ? (
                  <>
                    <Play
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {td("meetings.ext.recorderResume")}
                  </>
                ) : (
                  <>
                    <Pause
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {td("meetings.ext.recorderPause")}
                  </>
                )}
              </ToneButton>
              <ToneButton
                variant="primary"
                size="sm"
                loading={phase === "submitting"}
                onClick={handleStopAndCreate}
              >
                <Square
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {td("meetings.ext.recorderStopAndCreate")}
              </ToneButton>
            </>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {isHttpBlocked && (
          <ToneCallout tone="warning" title={null}>
            {td("meetings.ext.recorderHttpBlocked")}
          </ToneCallout>
        )}

        {asrStatus && !asrStatus.configured && (
          <ToneCallout tone="info" title={null}>
            {asrStatus.hint || td("meetings.ext.audioOnlyNotice")}
          </ToneCallout>
        )}

        {error && <ToneAlert tone="destructive">{error}</ToneAlert>}

        {/* Live Waveform Level & Timer Panel */}
        <div className="space-y-3 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-4">
          <div className="flex items-center justify-between gap-2">
            <ToneBadge
              tone={
                phase === "recording"
                  ? "destructive"
                  : phase === "paused"
                    ? "warning"
                    : phase === "submitting"
                      ? "info"
                      : "neutral"
              }
            >
              {phase === "recording"
                ? td("meetings.ext.recorderLive")
                : phase === "paused"
                  ? td("meetings.ext.recorderPaused")
                  : phase === "submitting"
                    ? t("meetings.transcribeDialog.submitting")
                    : td("meetings.ext.recorderReady")}
            </ToneBadge>
            <span className="tone-tabular text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
              {formatMsToTimecode(elapsedMs)}
            </span>
          </div>

          <div className="flex h-12 items-center gap-1 px-1" aria-hidden="true">
            {levels.map((amp, idx) => (
              <span
                key={idx}
                style={{ height: `${Math.round(amp * 100)}%` }}
                className={toneCn(
                  "flex-1 rounded-[var(--tone-radius-pill)] transition-[height,background-color] duration-[var(--tone-dur-micro)]",
                  phase === "recording"
                    ? "bg-[var(--tone-accent)]"
                    : "bg-[var(--tone-border-strong)]",
                )}
              />
            ))}
          </div>
        </div>

        <ToneField
          htmlFor="live-recorder-title"
          label={t("meetings.importDialog.meetingTitle")}
          required
        >
          <ToneInput
            id="live-recorder-title"
            value={title}
            disabled={phase === "submitting"}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
            }}
            placeholder={t("meetings.importDialog.meetingTitlePlaceholder")}
          />
        </ToneField>

        <ToneCollapsible
          className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
          trigger={
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {t("meetings.asrAdvancedTitle")}
            </span>
          }
        >
          <div className="space-y-3 pt-1">
            <div className="grid gap-3 sm:grid-cols-2">
              <ToneField htmlFor="rec-lang" label={t("meetings.transcribeDialog.language")}>
                <ToneSelect
                  id="rec-lang"
                  size="sm"
                  value={language}
                  onValueChange={setLanguage}
                  options={languageOptions}
                />
              </ToneField>
              <ToneField htmlFor="rec-tpl" label={t("meetings.templateLabel")}>
                <ToneSelect
                  id="rec-tpl"
                  size="sm"
                  value={templateKey}
                  onValueChange={setTemplateKey}
                  options={templateOptions}
                />
              </ToneField>
            </div>

            <ToneField
              htmlFor="rec-hotwords"
              label={td("meetings.ext.recorderHotwords")}
              optionalLabel={t("common.optional")}
            >
              <ToneInput
                id="rec-hotwords"
                size="sm"
                value={hotwordsText}
                onChange={(e) => setHotwordsText(e.target.value)}
                placeholder={td("meetings.ext.recorderHotwordsPlaceholder")}
              />
            </ToneField>

            <ToneField label={t("meetings.importDialog.retention")}>
              <ToneSegmentedControl
                aria-label={t("meetings.importDialog.retention")}
                size="sm"
                options={retentionOptions}
                value={retention}
                onChange={setRetention}
              />
            </ToneField>
          </div>
        </ToneCollapsible>

        <ToneCheckbox
          checked={consentAck}
          disabled={isBusy}
          onCheckedChange={(next) => {
            setConsentAck(next);
            if (error) setError(null);
          }}
          label={t("meetings.importDialog.consentLabel")}
        />
      </div>
    </ToneDialog>
  );
}
