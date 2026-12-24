import { AudioLines } from "lucide-react";
import { useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneTagInput } from "@/components/ui/tag-input";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  MeetingASRStatus,
  MeetingItem,
  MeetingRetentionPolicy,
  MeetingSource,
  MeetingTemplateKey,
  MeetingTranscriptFormat,
} from "@/types";

import {
  detectTranscriptFormat,
  formatByteSize,
  MEETING_PRESET_TEMPLATES,
  resolveAsrUnconfiguredHint,
} from "./meeting-utils";
import { stripFileExtension } from "./meeting-view-helpers";

export interface MeetingIngestDialogsProps {
  spaceSlug: string;
  asrStatus: MeetingASRStatus | null;
  toneLocale: ToneLocale;
  importOpen: boolean;
  onCloseImport: () => void;
  transcribeOpen: boolean;
  onCloseTranscribe: () => void;
  onMeetingCreated: (meeting: MeetingItem) => void;
}

export function MeetingIngestDialogs({
  spaceSlug,
  asrStatus,
  toneLocale,
  importOpen,
  onCloseImport,
  transcribeOpen,
  onCloseTranscribe,
  onMeetingCreated,
}: MeetingIngestDialogsProps) {
  const { t } = useI18n();
  const td = useDataT();

  // Import Transcript state
  const [impUploadFiles, setImpUploadFiles] = useState<ToneUploadFile[]>([]);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [impTitle, setImpTitle] = useState("");
  const [impSource, setImpSource] = useState<MeetingSource>("upload");
  const [impFormat, setImpFormat] = useState<MeetingTranscriptFormat>("srt");
  const [impTranscript, setImpTranscript] = useState("");
  const [impNotes, setImpNotes] = useState("");
  const [impRetention, setImpRetention] = useState<MeetingRetentionPolicy>("keep");
  const [impConsentAck, setImpConsentAck] = useState(false);

  // Upload Audio / Video state
  const [transcribing, setTranscribing] = useState(false);
  const [transcribeError, setTranscribeError] = useState<string | null>(null);
  const [asrTitle, setAsrTitle] = useState("");
  const [asrFile, setAsrFile] = useState<File | null>(null);
  const [asrLanguage, setAsrLanguage] = useState("auto");
  const [asrTemplateKey, setAsrTemplateKey] = useState<MeetingTemplateKey>("general");
  const [asrHotwords, setAsrHotwords] = useState<string[]>([]);
  const [asrNotes, setAsrNotes] = useState("");
  const [asrRetention, setAsrRetention] = useState<MeetingRetentionPolicy>("keep");
  const [asrConsentAck, setAsrConsentAck] = useState(false);

  const sourceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "upload", label: t("meetings.source.upload") },
      { value: "im_import", label: t("meetings.source.im_import") },
      { value: "audio_ingest", label: t("meetings.source.audio_ingest") },
      { value: "desktop_dual_track", label: t("meetings.source.desktop_dual_track") },
    ],
    [t],
  );

  const formatOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "srt", label: "SRT (.srt)" },
      { value: "vtt", label: "WebVTT (.vtt)" },
      { value: "markdown", label: "Markdown (.md)" },
      { value: "json", label: "JSON (.json)" },
      { value: "plain", label: "Plain (.txt)" },
    ],
    [],
  );

  const retentionOptions = useMemo<ReadonlyArray<ToneSegmentedOption<MeetingRetentionPolicy>>>(
    () => [
      { value: "keep", label: t("meetings.retention.keep") },
      { value: "burn_24h", label: t("meetings.retention.burn_24h") },
      { value: "burn_7d", label: t("meetings.retention.burn_7d") },
    ],
    [t],
  );

  const asrLanguageOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "auto", label: t("meetings.transcribeDialog.lang.auto") },
      { value: "zh", label: t("meetings.transcribeDialog.lang.zh") },
      { value: "en", label: t("meetings.transcribeDialog.lang.en") },
      { value: "ja", label: t("meetings.transcribeDialog.lang.ja") },
    ],
    [t],
  );

  const presetTemplateOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => MEETING_PRESET_TEMPLATES.map((tpl) => ({ value: tpl.key, label: td(tpl.labelKey) })),
    [td],
  );

  const asrUploadFiles = useMemo<ReadonlyArray<ToneUploadFile>>(() => {
    if (!asrFile) return [];
    return [
      {
        id: `${asrFile.name}-${asrFile.size}-${asrFile.lastModified}`,
        name: asrFile.name,
        size: formatByteSize(asrFile.size),
        progress: transcribing ? 50 : 100,
        status: transcribing ? "uploading" : "done",
      },
    ];
  }, [asrFile, transcribing]);

  async function handleSelectTranscriptFiles(files: File[]) {
    const file = files[0];
    if (!file) return;
    try {
      const text = await file.text();
      setImpTranscript(text);
      setImpFormat(detectTranscriptFormat(file.name));
      if (!impTitle.trim()) {
        setImpTitle(stripFileExtension(file.name));
      }
      setImpUploadFiles([
        {
          id: `${file.name}-${file.size}-${file.lastModified}`,
          name: file.name,
          size: formatByteSize(file.size),
          progress: 100,
          status: "done",
        },
      ]);
      setImportError(null);
    } catch (err) {
      setImportError(formatHumanError(err, t, "meetings.loadFailed").message);
    }
  }

  async function handleImportMeeting() {
    if (importing) return;
    const title = impTitle.trim();
    const transcriptRaw = impTranscript.trim();
    if (!title || !transcriptRaw) {
      setImportError(t("meetings.importDialog.requiredError"));
      return;
    }
    if (!impConsentAck) {
      setImportError(t("meetings.importDialog.consentError"));
      return;
    }
    setImporting(true);
    setImportError(null);
    try {
      const created = await api.createMeeting(spaceSlug, {
        title,
        source: impSource,
        transcript_raw: transcriptRaw,
        format: impFormat,
        user_notes_md: impNotes.trim() || undefined,
        consent_ack: true,
        retention_policy: impRetention,
      });
      onMeetingCreated(created);
      onCloseImport();
      setImpTitle("");
      setImpTranscript("");
      setImpNotes("");
      setImpUploadFiles([]);
      setImpRetention("keep");
      setImpConsentAck(false);
      toneToast.success(t("meetings.importDialog.createdToast", { title: created.title }));
    } catch (err) {
      setImportError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setImporting(false);
    }
  }

  async function handleTranscribeAudio() {
    if (transcribing) return;
    const title = asrTitle.trim();
    if (!title || !asrFile) {
      setTranscribeError(t("meetings.transcribeDialog.requiredError"));
      return;
    }
    if (!asrConsentAck) {
      setTranscribeError(t("meetings.importDialog.consentError"));
      return;
    }
    setTranscribing(true);
    setTranscribeError(null);
    const hotwords = asrHotwords.map((s) => s.trim()).filter(Boolean);

    try {
      const created = await api.transcribeMeetingAudio(spaceSlug, {
        title,
        file: asrFile,
        filename: asrFile.name,
        mime_type: asrFile.type || undefined,
        language: asrLanguage !== "auto" ? asrLanguage : undefined,
        hotwords: hotwords.length > 0 ? hotwords : undefined,
        user_notes_md: asrNotes.trim() || undefined,
        consent_ack: true,
        retention_policy: asrRetention,
        template_key: asrTemplateKey,
        auto_enhance: true,
        async: true,
      });
      onMeetingCreated(created);
      onCloseTranscribe();
      setAsrTitle("");
      setAsrFile(null);
      setAsrLanguage("auto");
      setAsrHotwords([]);
      setAsrNotes("");
      setAsrRetention("keep");
      setAsrConsentAck(false);
      if (created.status === "audio_only") {
        toneToast.success(td("meetings.ext.recorderCreatedAudioOnly"));
      } else {
        toneToast.success(t("meetings.transcribeDialog.successToast", { title: created.title }));
      }
    } catch (err) {
      setTranscribeError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setTranscribing(false);
    }
  }

  const importAdvancedSummary = `${t(`meetings.source.${impSource}` as TranslationKey)} · ${impFormat.toUpperCase()} · ${t(`meetings.retention.${impRetention}` as TranslationKey)}`;
  const asrAdvancedSummary = `${t(`meetings.transcribeDialog.lang.${asrLanguage}` as TranslationKey)} · ${t(`meetings.retention.${asrRetention}` as TranslationKey)}`;

  return (
    <>
      {/* Import Transcript / SRT Dialog */}
      <ToneDialog
        open={importOpen}
        onClose={() => {
          if (!importing) onCloseImport();
        }}
        closeDisabled={importing}
        title={t("meetings.importDialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton variant="secondary" size="sm" disabled={importing} onClick={onCloseImport}>
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={importing}
              onClick={() => void handleImportMeeting()}
            >
              {t("meetings.importDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {importError && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "导入纪要失败" : "Import failed"}
              dismissible
              onDismiss={() => setImportError(null)}
            >
              {importError}
            </ToneAlert>
          )}

          <ToneField
            htmlFor="meeting-title"
            label={t("meetings.importDialog.meetingTitle")}
            required
          >
            <ToneInput
              id="meeting-title"
              value={impTitle}
              onChange={(e) => {
                setImpTitle(e.target.value);
                if (importError) setImportError(null);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && impTitle.trim() && impTranscript.trim() && impConsentAck) {
                  e.preventDefault();
                  void handleImportMeeting();
                }
              }}
              placeholder={t("meetings.importDialog.meetingTitlePlaceholder")}
            />
          </ToneField>

          <ToneFileDropzone
            files={impUploadFiles}
            multiple={false}
            accept=".srt,.vtt,.txt,.md,.json,text/plain,application/json"
            disabled={importing}
            locale={toneLocale}
            hint="SRT · VTT · TXT · MD · JSON"
            onFilesSelected={(selected) => void handleSelectTranscriptFiles(selected)}
            onRemoveFile={(id) => {
              setImpUploadFiles((prev) => prev.filter((f) => f.id !== id));
            }}
          />

          <ToneField
            htmlFor="meeting-transcript"
            label={t("meetings.importDialog.transcript")}
            required
          >
            <ToneTextarea
              id="meeting-transcript"
              rows={6}
              value={impTranscript}
              onChange={(e) => {
                setImpTranscript(e.target.value);
                if (importError) setImportError(null);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleImportMeeting();
                }
              }}
              placeholder={t("meetings.importDialog.transcriptPlaceholder")}
              className="font-mono"
            />
          </ToneField>

          <ToneCollapsible
            className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
            trigger={
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span>{t("meetings.importAdvancedTitle")}</span>
                <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                  {importAdvancedSummary}
                </span>
              </span>
            }
          >
            <div className="space-y-4 pt-1">
              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField htmlFor="meeting-source" label={t("meetings.importDialog.source")}>
                  <ToneSelect
                    id="meeting-source"
                    value={impSource}
                    onValueChange={(v) => setImpSource(v as MeetingSource)}
                    options={sourceOptions}
                    aria-label={t("meetings.importDialog.source")}
                  />
                </ToneField>

                <ToneField htmlFor="meeting-format" label={t("meetings.importDialog.format")}>
                  <ToneSelect
                    id="meeting-format"
                    value={impFormat}
                    onValueChange={(v) => setImpFormat(v as MeetingTranscriptFormat)}
                    options={formatOptions}
                    aria-label={t("meetings.importDialog.format")}
                  />
                </ToneField>
              </div>

              <ToneField
                htmlFor="meeting-init-notes"
                label={t("meetings.importDialog.initialNotes")}
                optionalLabel={t("common.optional")}
              >
                <ToneTextarea
                  id="meeting-init-notes"
                  rows={2}
                  value={impNotes}
                  onChange={(e) => setImpNotes(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                  }}
                  placeholder={t("meetings.humanNotesPlaceholder")}
                />
              </ToneField>

              <ToneField label={t("meetings.importDialog.retention")}>
                <ToneSegmentedControl
                  aria-label={t("meetings.importDialog.retention")}
                  size="sm"
                  options={retentionOptions}
                  value={impRetention}
                  onChange={setImpRetention}
                />
              </ToneField>
            </div>
          </ToneCollapsible>

          <ToneCheckbox
            checked={impConsentAck}
            onCheckedChange={(next) => {
              setImpConsentAck(next);
              if (importError) setImportError(null);
            }}
            label={t("meetings.importDialog.consentLabel")}
          />
        </div>
      </ToneDialog>

      {/* Upload Audio / Video Dialog */}
      <ToneDialog
        open={transcribeOpen}
        onClose={() => {
          if (!transcribing) onCloseTranscribe();
        }}
        closeDisabled={transcribing}
        title={t("meetings.transcribeDialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={transcribing}
              onClick={onCloseTranscribe}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={transcribing}
              onClick={() => void handleTranscribeAudio()}
            >
              <AudioLines
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {transcribing
                ? t("meetings.transcribeDialog.submitting")
                : t("meetings.transcribeDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {asrStatus && !asrStatus.configured && (
            <ToneCallout tone="info" title={null}>
              {resolveAsrUnconfiguredHint(
                asrStatus.hint,
                toneLocale === "zh",
                td("meetings.ext.audioOnlyNotice"),
              )}
            </ToneCallout>
          )}

          {transcribeError && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "提交转写失败" : "Transcription failed"}
              dismissible
              onDismiss={() => setTranscribeError(null)}
            >
              {transcribeError}
            </ToneAlert>
          )}

          <ToneFileDropzone
            files={asrUploadFiles}
            multiple={false}
            accept="audio/*,video/mp4,video/webm,.mp3,.wav,.m4a,.ogg,.flac,.webm,.mp4"
            disabled={transcribing}
            locale={toneLocale}
            hint="MP3 · WAV · M4A · OGG · FLAC · MP4 · WEBM"
            onFilesSelected={(files) => {
              const file = files[0];
              if (!file) return;
              setAsrFile(file);
              if (!asrTitle.trim()) setAsrTitle(stripFileExtension(file.name));
              setTranscribeError(null);
            }}
            onRemoveFile={() => setAsrFile(null)}
          />

          {transcribing && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2"
            >
              <ToneThinkingShimmer text={t("meetings.asrTranscribingHint")} />
            </div>
          )}

          <ToneField
            htmlFor="asr-meeting-title"
            label={t("meetings.importDialog.meetingTitle")}
            required
          >
            <ToneInput
              id="asr-meeting-title"
              value={asrTitle}
              onChange={(e) => {
                setAsrTitle(e.target.value);
                if (transcribeError) setTranscribeError(null);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && asrTitle.trim() && asrFile && asrConsentAck) {
                  e.preventDefault();
                  void handleTranscribeAudio();
                }
              }}
              placeholder={t("meetings.importDialog.meetingTitlePlaceholder")}
            />
          </ToneField>

          <ToneCollapsible
            className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
            trigger={
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span>{t("meetings.asrAdvancedTitle")}</span>
                <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                  {asrAdvancedSummary}
                </span>
              </span>
            }
          >
            <div className="space-y-4 pt-1">
              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField htmlFor="asr-language" label={t("meetings.transcribeDialog.language")}>
                  <ToneSelect
                    id="asr-language"
                    value={asrLanguage}
                    onValueChange={setAsrLanguage}
                    options={asrLanguageOptions}
                    aria-label={t("meetings.transcribeDialog.language")}
                  />
                </ToneField>
                <ToneField htmlFor="asr-template" label={t("meetings.templateLabel")}>
                  <ToneSelect
                    id="asr-template"
                    value={asrTemplateKey}
                    onValueChange={setAsrTemplateKey}
                    options={presetTemplateOptions}
                    aria-label={t("meetings.templateLabel")}
                  />
                </ToneField>
              </div>

              <ToneField
                htmlFor="asr-hotwords"
                label={td("meetings.ext.recorderHotwords")}
                optionalLabel={t("common.optional")}
              >
                <ToneTagInput
                  id="asr-hotwords"
                  size="sm"
                  maxTags={24}
                  locale={toneLocale}
                  value={asrHotwords}
                  onChange={setAsrHotwords}
                  placeholder={td("meetings.ext.recorderHotwordsPlaceholder")}
                />
              </ToneField>

              <ToneField
                htmlFor="asr-init-notes"
                label={t("meetings.importDialog.initialNotes")}
                optionalLabel={t("common.optional")}
              >
                <ToneTextarea
                  id="asr-init-notes"
                  rows={2}
                  value={asrNotes}
                  onChange={(e) => setAsrNotes(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                  }}
                  placeholder={t("meetings.humanNotesPlaceholder")}
                />
              </ToneField>

              <ToneField label={t("meetings.importDialog.retention")}>
                <ToneSegmentedControl
                  aria-label={t("meetings.importDialog.retention")}
                  size="sm"
                  options={retentionOptions}
                  value={asrRetention}
                  onChange={setAsrRetention}
                />
              </ToneField>
            </div>
          </ToneCollapsible>

          <ToneCheckbox
            checked={asrConsentAck}
            onCheckedChange={(next) => {
              setAsrConsentAck(next);
              if (transcribeError) setTranscribeError(null);
            }}
            label={t("meetings.importDialog.consentLabel")}
          />
        </div>
      </ToneDialog>
    </>
  );
}
