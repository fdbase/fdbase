import { Mic, Pause, Play, RefreshCw, Square, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneTagInput } from "@/components/ui/tag-input";
import { toneToast } from "@/components/ui/toaster";
import { useDataT } from "@/lib/api-data";
import { isFDBaseDesktop } from "@/lib/desktop-bridge";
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

import { formatByteSize, formatMsToTimecode, MEETING_PRESET_TEMPLATES } from "./meeting-utils";

interface MeetingLiveRecorderDialogProps {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  asrStatus: MeetingASRStatus | null;
  toneLocale: ToneLocale;
  onCreated: (meeting: MeetingItem) => void;
}

type RecorderPhase = "idle" | "recording" | "paused" | "submitting";
type AudioCaptureMode = "mic" | "system_and_mic";

interface DesktopSpooledAudioEntry {
  readonly id: string;
  readonly serverId?: string;
  readonly title: string;
  readonly spaceSlug?: string;
  readonly mimeType: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly durationMs?: number;
  readonly captureMode: AudioCaptureMode;
  readonly createdAt: string;
}

interface DesktopSaveSpooledAudioInput {
  readonly id?: string;
  readonly title: string;
  readonly spaceSlug?: string;
  readonly mimeType: string;
  readonly audioBase64: string;
  readonly durationMs?: number;
  readonly captureMode?: AudioCaptureMode;
}

interface DesktopRetrySpooledAudioResult {
  readonly ok: boolean;
  readonly id: string;
  readonly meeting?: unknown;
  readonly error?: string;
}

interface DesktopAudioSpoolBridge {
  readonly spoolMeetingAudio?: (
    input: DesktopSaveSpooledAudioInput,
  ) => Promise<DesktopSpooledAudioEntry>;
  readonly listSpooledAudio?: () => Promise<readonly DesktopSpooledAudioEntry[]>;
  readonly retrySpooledAudio?: (id: string) => Promise<DesktopRetrySpooledAudioResult>;
  readonly deleteSpooledAudio?: (id: string) => Promise<boolean>;
}

const LEVEL_BAR_COUNT = 24;
const IDLE_LEVELS = Array.from({ length: LEVEL_BAR_COUNT }, () => 0.14);

function getDesktopAudioBridge(): DesktopAudioSpoolBridge | null {
  if (typeof window === "undefined") return null;
  const raw = (window as unknown as { fdbaseDesktop?: DesktopAudioSpoolBridge }).fdbaseDesktop;
  return raw && typeof raw === "object" ? raw : null;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read audio blob"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.readAsDataURL(blob);
  });
}

function normalizeReturnedMeeting(raw: unknown): MeetingItem | null {
  if (!raw || typeof raw !== "object") return null;
  const container = raw as { meeting?: unknown } & Partial<MeetingItem>;
  const candidate =
    container.meeting && typeof container.meeting === "object"
      ? (container.meeting as Partial<MeetingItem>)
      : container;
  if (typeof candidate.id !== "string" || !candidate.id) return null;
  return {
    ...(candidate as MeetingItem),
    user_notes_md: candidate.user_notes_md ?? "",
    enhanced_md: candidate.enhanced_md ?? "",
    action_items: candidate.action_items ?? [],
    segments: candidate.segments ?? [],
    speakers: candidate.speakers ?? [],
    chapters: candidate.chapters ?? [],
    keywords: candidate.keywords ?? [],
    attachments: candidate.attachments ?? [],
    retention_policy: candidate.retention_policy || "keep",
  };
}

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
  const isZh = toneLocale === "zh";
  const { allowed: micAllowed, isHttpBlocked } = useMemo(() => canUseLiveMicrophone(), []);
  const isDesktop = useMemo(
    () => isFDBaseDesktop() || typeof getDesktopAudioBridge()?.spoolMeetingAudio === "function",
    [],
  );

  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [levels, setLevels] = useState<number[]>(IDLE_LEVELS);
  const [captureMode, setCaptureMode] = useState<AudioCaptureMode>("mic");
  const [title, setTitle] = useState(() =>
    td("meetings.ext.recorderDefaultTitle", { time: defaultMeetingStamp() }),
  );
  const [language, setLanguage] = useState("auto");
  const [templateKey, setTemplateKey] = useState<MeetingTemplateKey>("general");
  const [hotwords, setHotwords] = useState<string[]>([]);
  const [retention, setRetention] = useState<MeetingRetentionPolicy>("keep");
  const [consentAck, setConsentAck] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [spooledRecordings, setSpooledRecordings] = useState<readonly DesktopSpooledAudioEntry[]>(
    [],
  );
  const [lastFailedSpoolId, setLastFailedSpoolId] = useState<string | null>(null);
  const [retryingSpoolId, setRetryingSpoolId] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sourceStreamsRef = useRef<MediaStream[]>([]);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const discardRef = useRef(false);
  const mimeTypeRef = useRef<string>("audio/webm");
  const elapsedMsRef = useRef<number>(0);
  const activeCaptureModeRef = useRef<AudioCaptureMode>("mic");

  const isBusy = phase === "recording" || phase === "paused" || phase === "submitting";

  const captureModeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<AudioCaptureMode>>>(
    () => [
      { value: "mic", label: isZh ? "仅麦克风" : "Mic Only", disabled: isBusy },
      {
        value: "system_and_mic",
        label: isZh ? "系统声音 + 麦克风（双轨内录）" : "System Audio + Mic (Dual-Track)",
        disabled: isBusy,
      },
    ],
    [isBusy, isZh],
  );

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

  const refreshSpooledRecordings = useCallback(async () => {
    const bridge = getDesktopAudioBridge();
    if (typeof bridge?.listSpooledAudio !== "function") {
      setSpooledRecordings([]);
      return;
    }
    try {
      const list = await bridge.listSpooledAudio();
      setSpooledRecordings(Array.isArray(list) ? list : []);
    } catch {
      // Ignore spool listing errors to keep dialog responsive
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const bridge = getDesktopAudioBridge();
    if (typeof bridge?.listSpooledAudio !== "function") return;
    let cancelled = false;
    void bridge
      .listSpooledAudio()
      .then((list) => {
        if (!cancelled) {
          setSpooledRecordings(Array.isArray(list) ? list : []);
        }
      })
      .catch(() => {
        // Ignore spool listing errors to keep dialog responsive
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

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
    if (sourceStreamsRef.current.length > 0) {
      for (const s of sourceStreamsRef.current) {
        for (const track of s.getTracks()) track.stop();
      }
      sourceStreamsRef.current = [];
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

  function startAnalyserLoop(ctx: AudioContext, sources: readonly AudioNode[]) {
    try {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.72;
      for (const src of sources) {
        src.connect(analyser);
      }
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
      // Analyser is visual-only; recording still proceeds
    }
  }

  function startLevelMeter(stream: MediaStream) {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      startAnalyserLoop(ctx, [source]);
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
    setLastFailedSpoolId(null);
    try {
      const micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      sourceStreamsRef.current = [micStream];

      let recordStream: MediaStream = micStream;
      let effectiveMode: AudioCaptureMode = "mic";
      let meterStarted = false;

      if (isDesktop && captureMode === "system_and_mic") {
        const getDisplayMedia = navigator.mediaDevices?.getDisplayMedia?.bind(
          navigator.mediaDevices,
        );
        if (typeof getDisplayMedia === "function") {
          try {
            const displayStream = await getDisplayMedia({ audio: true, video: true });
            // Discard video tracks immediately; retain only ScreenCaptureKit system audio.
            for (const videoTrack of displayStream.getVideoTracks()) {
              videoTrack.stop();
              displayStream.removeTrack(videoTrack);
            }
            const systemAudioTracks = displayStream.getAudioTracks();
            if (systemAudioTracks.length > 0) {
              sourceStreamsRef.current.push(displayStream);
              const AudioCtx =
                window.AudioContext ||
                (window as unknown as { webkitAudioContext?: typeof AudioContext })
                  .webkitAudioContext;
              if (AudioCtx) {
                const ctx = new AudioCtx();
                if (ctx.state === "suspended") {
                  await ctx.resume().catch(() => {});
                }
                audioCtxRef.current = ctx;
                const destination = ctx.createMediaStreamDestination();
                const micSource = ctx.createMediaStreamSource(micStream);
                const sysStream = new MediaStream(systemAudioTracks);
                sourceStreamsRef.current.push(sysStream);
                const sysSource = ctx.createMediaStreamSource(sysStream);
                micSource.connect(destination);
                sysSource.connect(destination);
                recordStream = destination.stream;
                effectiveMode = "system_and_mic";
                startAnalyserLoop(ctx, [micSource, sysSource]);
                meterStarted = true;
              } else {
                for (const track of displayStream.getTracks()) track.stop();
                toneToast.warning(
                  isZh
                    ? "当前环境不支持双轨混音，已自动回退为仅麦克风录音"
                    : "Dual-track mixing unavailable; switched to mic only",
                );
              }
            } else {
              for (const track of displayStream.getTracks()) track.stop();
              toneToast.warning(
                isZh
                  ? "未获取到系统音频轨道，已自动回退为仅麦克风录音"
                  : "System audio track unavailable; switched to mic only",
              );
            }
          } catch {
            toneToast.warning(
              isZh
                ? "未能获取系统音频权限，已自动回退为仅麦克风录音"
                : "System audio permission denied; switched to mic only",
            );
          }
        } else {
          toneToast.warning(
            isZh
              ? "当前环境不支持系统音频采集，已自动回退为仅麦克风录音"
              : "System audio capture unavailable; switched to mic only",
          );
        }
      }

      activeCaptureModeRef.current = effectiveMode;
      streamRef.current = recordStream;
      chunksRef.current = [];
      discardRef.current = false;

      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : "audio/mp4";
      mimeTypeRef.current = mimeType;

      const recorder = new MediaRecorder(recordStream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        const finalDurationMs = elapsedMsRef.current;
        cleanupMedia();
        const shouldDiscard = discardRef.current;
        discardRef.current = false;
        const blob = new Blob(chunksRef.current, { type: mimeTypeRef.current || "audio/webm" });
        chunksRef.current = [];
        recorderRef.current = null;

        if (shouldDiscard || blob.size === 0) {
          setPhase("idle");
          setElapsedMs(0);
          elapsedMsRef.current = 0;
          return;
        }
        void submitRecordedBlob(blob, finalDurationMs);
      };

      recorder.start(1000);
      setElapsedMs(0);
      elapsedMsRef.current = 0;
      setPhase("recording");
      if (!meterStarted) {
        startLevelMeter(recordStream);
      }

      timerRef.current = window.setInterval(() => {
        if (recorderRef.current?.state === "recording") {
          setElapsedMs((prev) => {
            const next = prev + 250;
            elapsedMsRef.current = next;
            return next;
          });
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
      elapsedMsRef.current = 0;
    }
  }

  async function submitRecordedBlob(blob: Blob, durationMs: number) {
    setPhase("submitting");
    setError(null);
    setLastFailedSpoolId(null);

    const ext = mimeTypeRef.current.includes("mp4") ? "m4a" : "webm";
    const finalTitle =
      title.trim() || td("meetings.ext.recorderDefaultTitle", { time: defaultMeetingStamp() });
    const cleanedHotwords = hotwords.map((s) => s.trim()).filter(Boolean);

    const bridge = getDesktopAudioBridge();
    let spooledId: string | null = null;

    // Crash-safe local audio persistence before network upload on Desktop
    if (typeof bridge?.spoolMeetingAudio === "function") {
      try {
        const audioBase64 = await blobToBase64(blob);
        const saved = await bridge.spoolMeetingAudio({
          title: finalTitle,
          spaceSlug,
          mimeType: blob.type || mimeTypeRef.current || "audio/webm",
          audioBase64,
          durationMs,
          captureMode: activeCaptureModeRef.current,
        });
        spooledId = saved.id;
      } catch (spoolErr) {
        toneToast.warning(
          isZh
            ? "本地安全暂存失败，将继续尝试直接上传"
            : "Local offline spool failed; attempting direct upload",
          {
            description: spoolErr instanceof Error ? spoolErr.message : undefined,
          },
        );
      }
    }

    try {
      const created = await api.transcribeMeetingAudio(spaceSlug, {
        title: finalTitle,
        file: blob,
        filename: `meeting-recording.${ext}`,
        mime_type: blob.type || "audio/webm",
        language: language !== "auto" ? language : undefined,
        hotwords: cleanedHotwords.length > 0 ? cleanedHotwords : undefined,
        source: "audio_ingest",
        consent_ack: true,
        retention_policy: retention,
        template_key: templateKey,
        auto_enhance: true,
        async: true,
      });

      if (spooledId && typeof bridge?.deleteSpooledAudio === "function") {
        await bridge.deleteSpooledAudio(spooledId).catch(() => {});
      }

      if (created.status === "audio_only") {
        toneToast.success(td("meetings.ext.recorderCreatedAudioOnly"));
      } else {
        toneToast.success(t("meetings.transcribeDialog.successToast", { title: created.title }));
      }
      setPhase("idle");
      setElapsedMs(0);
      elapsedMsRef.current = 0;
      setTitle(td("meetings.ext.recorderDefaultTitle", { time: defaultMeetingStamp() }));
      setHotwords([]);
      setConsentAck(false);
      setError(null);
      setLastFailedSpoolId(null);
      void refreshSpooledRecordings();
      onCreated(created);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      if (spooledId) {
        setLastFailedSpoolId(spooledId);
      }
      setPhase("idle");
      await refreshSpooledRecordings();
    }
  }

  async function handleRetrySpooled(entryId: string) {
    const bridge = getDesktopAudioBridge();
    if (typeof bridge?.retrySpooledAudio !== "function" || retryingSpoolId) return;
    setRetryingSpoolId(entryId);
    setError(null);
    try {
      const result = await bridge.retrySpooledAudio(entryId);
      if (!result.ok) {
        setError(result.error || (isZh ? "重试上传失败，请检查网络连接" : "Retry upload failed"));
        return;
      }
      if (lastFailedSpoolId === entryId) {
        setLastFailedSpoolId(null);
      }
      const created = normalizeReturnedMeeting(result.meeting);
      if (created) {
        toneToast.success(t("meetings.transcribeDialog.successToast", { title: created.title }));
        onCreated(created);
      } else {
        toneToast.success(isZh ? "暂存录音已重新上传并提交转写" : "Spooled recording uploaded");
      }
      await refreshSpooledRecordings();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setRetryingSpoolId(null);
    }
  }

  async function handleDeleteSpooled(entryId: string) {
    const bridge = getDesktopAudioBridge();
    if (typeof bridge?.deleteSpooledAudio !== "function" || retryingSpoolId) return;
    try {
      await bridge.deleteSpooledAudio(entryId);
      if (lastFailedSpoolId === entryId) {
        setLastFailedSpoolId(null);
      }
      await refreshSpooledRecordings();
    } catch {
      // Ignore delete error
    }
  }

  const failedSpooledEntry = useMemo(
    () =>
      lastFailedSpoolId
        ? (spooledRecordings.find((item) => item.id === lastFailedSpoolId) ?? null)
        : null,
    [lastFailedSpoolId, spooledRecordings],
  );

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

        {error && (
          <ToneAlert
            tone="destructive"
            locale={toneLocale}
            title={isZh ? "录音或上传失败" : "Recording or upload failed"}
            dismissible
            onDismiss={() => setError(null)}
          >
            {error}
          </ToneAlert>
        )}

        {failedSpooledEntry && (
          <ToneCallout
            tone="warning"
            title={isZh ? "录音已安全保存在本地" : "Recording saved locally"}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {isZh
                  ? "网络异常导致上传失败，音频已写入本地离线队列，网络恢复后可随时重试。"
                  : "Upload failed due to a network error. The audio is safely spooled locally and ready to retry."}
              </span>
              <ToneButton
                variant="secondary"
                size="xs"
                loading={retryingSpoolId === failedSpooledEntry.id}
                disabled={Boolean(retryingSpoolId && retryingSpoolId !== failedSpooledEntry.id)}
                onClick={() => void handleRetrySpooled(failedSpooledEntry.id)}
              >
                <RefreshCw
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {isZh ? "重试上传" : "Retry Upload"}
              </ToneButton>
            </div>
          </ToneCallout>
        )}

        {isDesktop && (
          <ToneField label={isZh ? "采集模式" : "Capture Mode"}>
            <ToneSegmentedControl
              aria-label={isZh ? "采集模式" : "Capture Mode"}
              size="sm"
              fullWidth
              locale={toneLocale}
              options={captureModeOptions}
              value={captureMode}
              onChange={setCaptureMode}
            />
          </ToneField>
        )}

        {/* Live Waveform Level & Timer Panel */}
        <ToneCard variant="subtle" radius="lg" className="space-y-3 p-4">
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
        </ToneCard>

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
              <ToneTagInput
                id="rec-hotwords"
                size="sm"
                maxTags={24}
                locale={toneLocale}
                value={hotwords}
                onChange={setHotwords}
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

        {spooledRecordings.length > 0 && (
          <ToneCard variant="subtle" radius="md" className="space-y-2 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                {isZh
                  ? `待上传的本地暂存录音（${spooledRecordings.length}）`
                  : `Pending Local Recordings (${spooledRecordings.length})`}
              </span>
            </div>
            <ToneAnimatedList className="divide-y divide-[var(--tone-border-subtle)]">
              {spooledRecordings.map((item) => (
                <ToneAnimatedItem
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                      {item.title}
                    </div>
                    <div className="tone-tabular flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      <span>{formatByteSize(item.sizeBytes)}</span>
                      {typeof item.durationMs === "number" && item.durationMs > 0 && (
                        <span>{formatMsToTimecode(item.durationMs)}</span>
                      )}
                      <span>
                        {item.captureMode === "system_and_mic"
                          ? isZh
                            ? "双轨内录"
                            : "Dual-Track"
                          : isZh
                            ? "仅麦克风"
                            : "Mic Only"}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      loading={retryingSpoolId === item.id}
                      disabled={Boolean(retryingSpoolId && retryingSpoolId !== item.id) || isBusy}
                      onClick={() => void handleRetrySpooled(item.id)}
                    >
                      <RefreshCw
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isZh ? "重试上传" : "Retry Upload"}
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={isZh ? `删除本地暂存：${item.title}` : `Delete ${item.title}`}
                      disabled={Boolean(retryingSpoolId) || isBusy}
                      onClick={() => void handleDeleteSpooled(item.id)}
                    >
                      <Trash2
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                </ToneAnimatedItem>
              ))}
            </ToneAnimatedList>
          </ToneCard>
        )}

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
