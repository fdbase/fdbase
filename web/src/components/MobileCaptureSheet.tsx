import {
  Bot,
  Camera,
  FolderKanban,
  Mic,
  Pause,
  Play,
  RefreshCw,
  Square,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { formatMsToTimecode } from "@/components/meetings/meeting-utils";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneDrawer } from "@/components/ui/drawer";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE, ToneStatusIcon } from "@/components/ui/icons";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneProgress } from "@/components/ui/progress";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { MeetingsWaveIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { SpaceSummary } from "@/types";

interface MobileCaptureSheetProps {
  open: boolean;
  onClose: () => void;
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onOpenVault: (spaceSlug: string) => void;
  onOpenHub: (spaceSlug: string) => void;
  onOpenMeeting?: (spaceSlug: string, meetingId: string) => void;
}

type SecurityTier = "https" | "tsnet" | "http";

const DEFAULT_PART_SIZE = 5 * 1024 * 1024;
const LEVEL_BARS = 16;
const IDLE_BARS = Array.from({ length: LEVEL_BARS }, () => 0.16);

function detectSecurityTier(): { tier: SecurityTier; canLiveRecord: boolean } {
  if (typeof window === "undefined") {
    return { tier: "http", canLiveRecord: false };
  }
  const secure = Boolean(window.isSecureContext);
  const host = window.location.hostname || "";
  const isTsnet = host.endsWith(".ts.net");
  const isHttps = window.location.protocol === "https:";

  if (!secure) {
    return { tier: "http", canLiveRecord: false };
  }

  const hasRecorderApi =
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== "undefined";

  if (isTsnet) {
    return { tier: "tsnet", canLiveRecord: hasRecorderApi };
  }
  if (isHttps) {
    return { tier: "https", canLiveRecord: hasRecorderApi };
  }
  return { tier: "https", canLiveRecord: hasRecorderApi };
}

function buildUploadRelPath(fileName: string): string {
  const safeName = fileName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, "_");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `uploads/${stamp}-${safeName}`;
}

function buildCaptureMeetingTitle(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `Voice Meeting ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

export function MobileCaptureSheet({
  open,
  onClose,
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  onOpenVault,
  onOpenHub,
  onOpenMeeting,
}: MobileCaptureSheetProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const { isExtensionEnabled } = useShellCapabilities();
  const meetingsEnabled = isExtensionEnabled("mod-meetings", ["ext-meetings", "meetings"]);
  const activeSpaceSlug = selectedSpaceSlug || spaces[0]?.slug || "org-all";

  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const discardRecordingRef = useRef(false);

  const [uploadingLabel, setUploadingLabel] = useState<string | null>(null);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [canRetryUpload, setCanRetryUpload] = useState(false);
  const lastFailedUploadRef = useRef<{
    file: File | Blob;
    fileName: string;
    mimeType: string;
    asMeeting: boolean;
  } | null>(null);
  const [recentFiles, setRecentFiles] = useState<string[]>([]);
  const [lastCreatedMeetingId, setLastCreatedMeetingId] = useState<string | null>(null);
  const [createAsMeeting, setCreateAsMeeting] = useState(true);
  const effectiveCreateAsMeeting = meetingsEnabled && createAsMeeting;
  const [recording, setRecording] = useState(false);
  const [paused, setPaused] = useState(false);
  const [recordMs, setRecordMs] = useState(0);
  const [levels, setLevels] = useState<number[]>(IDLE_BARS);

  const { tier, canLiveRecord } = useMemo(() => detectSecurityTier(), []);

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => spaces.map((s) => ({ value: s.slug, label: s.name })),
    [spaces],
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
    setLevels(IDLE_BARS);
  }, []);

  // Anti-accidental close protection while recording
  useEffect(() => {
    if (!recording) return;
    const msg = td("meetings.ext.recorderUnloadGuard");
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = msg;
      return msg;
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [recording, td]);

  useEffect(() => {
    return () => {
      discardRecordingRef.current = true;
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
        for (let i = 0; i < LEVEL_BARS; i += 1) {
          const bin =
            data[Math.min(data.length - 1, Math.floor((i / LEVEL_BARS) * data.length))] ?? 0;
          next.push(Math.max(0.16, Math.min(1, bin / 210)));
        }
        setLevels(next);
        rafRef.current = window.requestAnimationFrame(sample);
      };
      rafRef.current = window.requestAnimationFrame(sample);
    } catch {
      // Optional meter
    }
  }

  async function uploadAudioAsMeeting(file: File | Blob, fileName: string, mimeType: string) {
    setError(null);
    setCanRetryUpload(false);
    lastFailedUploadRef.current = null;
    setUploadPercent(45);
    setUploadingLabel(t("capture.uploading", { name: fileName, percent: 45 }));
    try {
      const created = await api.transcribeMeetingAudio(activeSpaceSlug, {
        title: buildCaptureMeetingTitle(),
        file,
        filename: fileName,
        mime_type: mimeType || "audio/webm",
        source: "audio_ingest",
        consent_ack: true,
        retention_policy: "keep",
        auto_enhance: true,
        async: true,
      });
      setUploadPercent(100);
      setLastCreatedMeetingId(created.id);
      setRecentFiles((prev) => [created.title, ...prev].slice(0, 6));
      toneToast.success(td("capture.ext.meetingCreatedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "humanError.unknown").message;
      lastFailedUploadRef.current = { file, fileName, mimeType, asMeeting: true };
      setCanRetryUpload(true);
      setError(msg);
    } finally {
      setUploadingLabel(null);
      setUploadPercent(0);
    }
  }

  async function uploadBlobToSpace(file: File | Blob, fileName: string, mimeType: string) {
    setError(null);
    setCanRetryUpload(false);
    lastFailedUploadRef.current = null;
    const relPath = buildUploadRelPath(fileName);
    try {
      const initRes = await api.initUpload(activeSpaceSlug, {
        path: relPath,
        size_bytes: file.size,
        mime_type: mimeType || "application/octet-stream",
      });
      const partSize = initRes.part_size > 0 ? initRes.part_size : DEFAULT_PART_SIZE;
      const totalParts = Math.max(1, Math.ceil(file.size / partSize));

      for (let partIndex = 1; partIndex <= totalParts; partIndex += 1) {
        const start = (partIndex - 1) * partSize;
        const end = Math.min(file.size, start + partSize);
        const chunk = file.slice(start, end);
        const percent = Math.min(99, Math.round(((partIndex - 1) / totalParts) * 100));
        setUploadPercent(percent);
        setUploadingLabel(t("capture.uploading", { name: fileName, percent }));
        await api.uploadPart(activeSpaceSlug, initRes.upload_id, partIndex, chunk);
      }

      setUploadPercent(100);
      await api.completeUpload(activeSpaceSlug, initRes.upload_id);
      setRecentFiles((prev) => [fileName, ...prev].slice(0, 6));
      toneToast.success(
        t("capture.uploadSuccess", {
          name: fileName,
          space: spaces.find((s) => s.slug === activeSpaceSlug)?.name || activeSpaceSlug,
        }),
      );
    } catch (err) {
      const msg = formatHumanError(err, t, "humanError.unknown").message;
      lastFailedUploadRef.current = { file, fileName, mimeType, asMeeting: false };
      setCanRetryUpload(true);
      setError(msg);
    } finally {
      setUploadingLabel(null);
      setUploadPercent(0);
    }
  }

  function handleRetryLastUpload() {
    const failed = lastFailedUploadRef.current;
    if (!failed || uploadingLabel) return;
    if (failed.asMeeting) {
      void uploadAudioAsMeeting(failed.file, failed.fileName, failed.mimeType);
    } else {
      void uploadBlobToSpace(failed.file, failed.fileName, failed.mimeType);
    }
  }

  async function handleFileInputChange(
    files: FileList | null,
    inputEl: HTMLInputElement | null,
    isAudio: boolean,
  ) {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    for (const file of list) {
      if (isAudio && effectiveCreateAsMeeting) {
        await uploadAudioAsMeeting(file, file.name || "audio.webm", file.type);
      } else {
        await uploadBlobToSpace(file, file.name || "capture.bin", file.type);
      }
    }
    if (inputEl) inputEl.value = "";
  }

  async function handleToggleWebRecord() {
    if (!canLiveRecord || tier === "http") return;

    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      return;
    }

    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : "audio/mp4";
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;
      discardRecordingRef.current = false;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        setRecording(false);
        setPaused(false);
        cleanupMedia();
        const discarded = discardRecordingRef.current;
        discardRecordingRef.current = false;
        const ext = mimeType.includes("mp4") ? "m4a" : "webm";
        const blob = new Blob(chunksRef.current, { type: mimeType || "audio/webm" });
        chunksRef.current = [];
        recorderRef.current = null;
        if (!discarded && blob.size > 0) {
          if (effectiveCreateAsMeeting) {
            void uploadAudioAsMeeting(blob, `voice-meeting.${ext}`, blob.type);
          } else {
            void uploadBlobToSpace(blob, `voice-note.${ext}`, blob.type);
          }
        }
      };

      recorder.start(1000);
      setRecordMs(0);
      setPaused(false);
      setRecording(true);
      startLevelMeter(stream);
      timerRef.current = window.setInterval(() => {
        if (recorderRef.current?.state === "recording") {
          setRecordMs((ms) => ms + 250);
        }
      }, 250);
    } catch (err) {
      setRecording(false);
      setPaused(false);
      cleanupMedia();
      setCanRetryUpload(false);
      if (
        err instanceof DOMException &&
        (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")
      ) {
        setError(t("capture.micDenied"));
      } else {
        setError(formatHumanError(err, t, "humanError.unknown").message);
      }
    }
  }

  function handlePauseResumeRecord() {
    const rec = recorderRef.current;
    if (!rec || !recording) return;
    if (!paused && rec.state === "recording") {
      rec.pause();
      setPaused(true);
      setLevels(IDLE_BARS);
    } else if (paused && rec.state === "paused") {
      rec.resume();
      setPaused(false);
    }
  }

  function handleDiscardWebRecord() {
    if (!recording || !recorderRef.current) return;
    discardRecordingRef.current = true;
    recorderRef.current.stop();
  }

  return (
    <ToneDrawer
      open={open}
      onClose={() => {
        if (recording || uploadingLabel) return;
        onClose();
      }}
      closeDisabled={recording || Boolean(uploadingLabel)}
      title={t("capture.title")}
      locale={toneLocale}
    >
      <div className="space-y-3 pb-1">
        {tier === "http" && (
          <ToneCallout tone="warning" title={null}>
            {t("capture.httpNotice")}
          </ToneCallout>
        )}

        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
          {spaceOptions.length > 0 && (
            <div className="min-w-0 flex-1 sm:min-w-[160px]">
              <ToneField htmlFor="capture-space" label={t("capture.targetSpace")}>
                <ToneSelect
                  id="capture-space"
                  size="sm"
                  value={activeSpaceSlug}
                  onValueChange={onSelectSpace}
                  options={spaceOptions}
                  aria-label={t("capture.targetSpace")}
                />
              </ToneField>
            </div>
          )}

          {meetingsEnabled && (
            <ToneCheckbox
              size="sm"
              checked={createAsMeeting}
              disabled={recording || Boolean(uploadingLabel)}
              onCheckedChange={setCreateAsMeeting}
              label={td("capture.ext.createMeetingToggle")}
            />
          )}
        </div>

        {error && (
          <ToneAlert
            tone="destructive"
            title={toneLocale === "zh" ? "采集上传失败" : "Capture failed"}
            locale={toneLocale}
            dismissible
            onDismiss={() => {
              setError(null);
              setCanRetryUpload(false);
              lastFailedUploadRef.current = null;
            }}
            action={
              canRetryUpload ? (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  disabled={Boolean(uploadingLabel)}
                  onClick={handleRetryLastUpload}
                >
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("capture.retryUpload")}
                </ToneButton>
              ) : undefined
            }
          >
            {error}
          </ToneAlert>
        )}

        <ToneCollapse open={Boolean(uploadingLabel)} unmountOnExit>
          {uploadingLabel && (
            <ToneCallout
              tone="info"
              title={null}
              icon={
                <Upload
                  className="h-4 w-4 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            >
              <div className="space-y-2">
                {effectiveCreateAsMeeting ? (
                  <ToneThinkingShimmer
                    text={uploadingLabel}
                    className="tone-tabular text-[length:var(--tone-text-xs)]"
                  />
                ) : (
                  <div className="tone-tabular">{uploadingLabel}</div>
                )}
                <ToneProgress
                  value={uploadPercent}
                  max={100}
                  size="sm"
                  tone="info"
                  ariaLabel={uploadingLabel}
                  locale={toneLocale}
                />
              </div>
            </ToneCallout>
          )}
        </ToneCollapse>

        {/* Hidden Native Capture Inputs */}
        <input
          ref={photoInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          aria-hidden="true"
          tabIndex={-1}
          className="hidden"
          onChange={(e) => void handleFileInputChange(e.target.files, photoInputRef.current, false)}
        />
        <input
          ref={audioInputRef}
          type="file"
          accept="audio/*"
          capture
          aria-hidden="true"
          tabIndex={-1}
          className="hidden"
          onChange={(e) => void handleFileInputChange(e.target.files, audioInputRef.current, true)}
        />

        {/* Primary Capture Actions (Compact 2-item group so all controls fit cleanly on 390x844) */}
        <ToneListGroup variant="inset">
          <ToneListCell
            title={t("capture.photoBtn")}
            leadingIcon={
              <Camera className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
            disabled={Boolean(uploadingLabel) || recording}
            onClick={() => photoInputRef.current?.click()}
          />
          <ToneListCell
            title={t("capture.audioBtn")}
            leadingIcon={
              <Mic className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
            disabled={Boolean(uploadingLabel) || recording}
            onClick={() => audioInputRef.current?.click()}
          />
        </ToneListGroup>

        {/* Tier 1/2 ONLY: Live In-Browser Recorder with Pause/Resume & Audio Level Meter */}
        {canLiveRecord && tier !== "http" && (
          <div className="space-y-2">
            <ToneCollapse open={recording} unmountOnExit>
              <ToneCard variant="subtle" radius="md">
                <ToneCardContent className="space-y-2.5 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={toneCn(
                          "h-2 w-2 shrink-0 rounded-full",
                          paused
                            ? "bg-[var(--tone-border-strong)]"
                            : "tone-pulse-calm bg-[var(--tone-danger)]",
                        )}
                      />
                      <span>{t("capture.recordingGuard")}</span>
                    </span>
                    <span className="tone-tabular font-semibold text-[var(--tone-ink)]">
                      {formatMsToTimecode(recordMs)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2.5" aria-hidden="true">
                    <MeetingsWaveIllustration
                      size="sm"
                      animated={!paused}
                      className="h-9 w-14 shrink-0"
                    />
                    <div className="flex h-7 flex-1 items-center gap-1">
                      {levels.map((amp, idx) => (
                        <span
                          key={idx}
                          style={{
                            transform: `scaleY(${Math.max(0.16, Math.min(1, amp)).toFixed(3)})`,
                          }}
                          className={toneCn(
                            "h-full flex-1 origin-center rounded-[var(--tone-radius-pill)] transition-[transform,background-color] duration-[var(--tone-dur-micro)]",
                            paused ? "bg-[var(--tone-border-strong)]" : "bg-[var(--tone-accent)]",
                          )}
                        />
                      ))}
                    </div>
                  </div>
                </ToneCardContent>
              </ToneCard>
            </ToneCollapse>

            <div className="flex items-center gap-2">
              <ToneButton
                variant={recording ? "destructive" : "secondary"}
                size="md"
                className="tone-tabular tone-pressable min-h-11 flex-1 justify-center"
                disabled={Boolean(uploadingLabel)}
                onClick={() => void handleToggleWebRecord()}
              >
                {recording ? (
                  <>
                    <Square
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("capture.webRecordStop", { seconds: Math.round(recordMs / 1000) })}
                  </>
                ) : (
                  <>
                    <Mic
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("capture.webRecordStart")}
                  </>
                )}
              </ToneButton>

              {recording && (
                <>
                  <ToneButton
                    variant="secondary"
                    size="md"
                    className="tone-touch-target min-h-11 min-w-11"
                    onClick={handlePauseResumeRecord}
                    aria-label={
                      paused ? td("capture.ext.resumeRecord") : td("capture.ext.pauseRecord")
                    }
                  >
                    {paused ? (
                      <Play
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ) : (
                      <Pause
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    )}
                  </ToneButton>
                  <ToneButton
                    variant="ghost"
                    size="md"
                    className="tone-touch-target min-h-11 min-w-11"
                    onClick={handleDiscardWebRecord}
                    aria-label={t("capture.discardRecord")}
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </>
              )}
            </div>
          </div>
        )}

        {/* Recent Uploads / Created Meetings */}
        <ToneCollapse open={recentFiles.length > 0} unmountOnExit>
          <div className="space-y-2.5">
            <ToneListGroup variant="inset" title={t("capture.recentUploads")}>
              {recentFiles.map((filePath) => (
                <ToneListCell
                  key={filePath}
                  leadingIcon={<ToneStatusIcon tone="success" size={14} block />}
                  title={
                    <span className="text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-secondary)]">
                      {filePath}
                    </span>
                  }
                />
              ))}
            </ToneListGroup>
            <div className="flex flex-wrap gap-2">
              {lastCreatedMeetingId && onOpenMeeting && (
                <ToneButton
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    onOpenMeeting(activeSpaceSlug, lastCreatedMeetingId);
                    onClose();
                  }}
                >
                  <Mic className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  {td("capture.ext.openMeeting")}
                </ToneButton>
              )}
              <ToneButton
                variant="secondary"
                size="sm"
                onClick={() => {
                  onOpenVault(activeSpaceSlug);
                  onClose();
                }}
              >
                <FolderKanban
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("capture.openVault")}
              </ToneButton>
              <ToneButton
                variant={lastCreatedMeetingId && onOpenMeeting ? "secondary" : "primary"}
                size="sm"
                onClick={() => {
                  onOpenHub(activeSpaceSlug);
                  onClose();
                }}
              >
                <Bot className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("capture.askAi")}
              </ToneButton>
            </div>
          </div>
        </ToneCollapse>
      </div>
    </ToneDrawer>
  );
}
