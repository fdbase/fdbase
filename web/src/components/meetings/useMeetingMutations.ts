import { type Dispatch, type MutableRefObject, type SetStateAction, useState } from "react";

import { api } from "@/api";
import {
  buildExportMarkdown,
  buildExportSrt,
  buildExportVtt,
  type MeetingSegmentLike,
  triggerBlobDownload,
} from "@/components/meetings/meeting-utils";
import {
  buildMeetingEnhanceOptions,
  getMeetingExportMime,
  safeMeetingFileSlug,
} from "@/components/meetings/meeting-view-helpers";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import type { ExtraDataKey } from "@/lib/locales/extra-data";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { CreateMeetingActionItemRequest, MeetingActionItem, MeetingItem } from "@/types";

export interface UseMeetingMutationsParams {
  meetings: MeetingItem[];
  setMeetings: Dispatch<SetStateAction<MeetingItem[]>>;
  selectedMeeting: MeetingItem | null;
  setSelectedId: Dispatch<SetStateAction<string | null>>;
  notesDraft: string;
  setNotesDraft: Dispatch<SetStateAction<string>>;
  savedNotesByIdRef: MutableRefObject<Record<string, string>>;
  selectedTemplateValue: string;
  includeAttachments: boolean;
  normalizedSegments: MeetingSegmentLike[];
  upsertMeeting: (updated: MeetingItem) => void;
  setError: Dispatch<SetStateAction<string | null>>;
  setRetryAction: Dispatch<SetStateAction<(() => void) | null>>;
  setMobileDetailOpen: Dispatch<SetStateAction<boolean>>;
  setDeleteConfirmOpen: Dispatch<SetStateAction<boolean>>;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  td: (key: ExtraDataKey, vars?: Record<string, string | number>) => string;
}

export function useMeetingMutations({
  meetings,
  setMeetings,
  selectedMeeting,
  setSelectedId,
  notesDraft,
  setNotesDraft,
  savedNotesByIdRef,
  selectedTemplateValue,
  includeAttachments,
  normalizedSegments,
  upsertMeeting,
  setError,
  setRetryAction,
  setMobileDetailOpen,
  setDeleteConfirmOpen,
  t,
  td,
}: UseMeetingMutationsParams) {
  const [savingNotes, setSavingNotes] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  const [retryingTranscribe, setRetryingTranscribe] = useState(false);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [updatingActionKey, setUpdatingActionKey] = useState<string | null>(null);
  const [deletingMeeting, setDeletingMeeting] = useState(false);

  async function handleSaveNotes() {
    if (!selectedMeeting || savingNotes) return;
    setSavingNotes(true);
    setError(null);
    setRetryAction(null);
    try {
      const updated = await api.updateMeetingNotes(selectedMeeting.id, notesDraft);
      savedNotesByIdRef.current[updated.id] = updated.user_notes_md ?? notesDraft;
      upsertMeeting(updated);
      toneToast.success(t("meetings.notesSavedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
      setRetryAction(() => () => void handleSaveNotes());
    } finally {
      setSavingNotes(false);
    }
  }

  async function handleEnhanceMeeting() {
    if (!selectedMeeting || enhancing) return;
    setEnhancing(true);
    setError(null);
    setRetryAction(null);
    try {
      if (notesDraft !== (selectedMeeting.user_notes_md ?? "")) {
        await api.updateMeetingNotes(selectedMeeting.id, notesDraft);
      }
      const opts = buildMeetingEnhanceOptions(selectedTemplateValue, includeAttachments);
      const updated = await api.enhanceMeeting(selectedMeeting.id, opts);
      const nextNotes = updated.user_notes_md ?? notesDraft;
      savedNotesByIdRef.current[updated.id] = nextNotes;
      upsertMeeting(updated);
      setNotesDraft(nextNotes);
      toneToast.success(t("meetings.enhancedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
      setRetryAction(() => () => void handleEnhanceMeeting());
    } finally {
      setEnhancing(false);
    }
  }

  async function handleRetryTranscribe() {
    if (!selectedMeeting || retryingTranscribe) return;
    setRetryingTranscribe(true);
    setError(null);
    try {
      const updated = await api.retryMeetingTranscribe(selectedMeeting.id, {
        async: true,
        auto_enhance: true,
      });
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.retryStartedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setRetryingTranscribe(false);
    }
  }

  async function handleRenameSpeaker(input: { from: string; to: string; segmentIds?: string[] }) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.renameMeetingSpeaker(selectedMeeting.id, {
        from: input.from,
        to: input.to,
        segment_ids: input.segmentIds,
      });
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.speakerRenamedToast", { name: input.to }));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
    }
  }

  async function handleEditSegmentText(segmentId: string, nextText: string) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.updateMeetingSegment(selectedMeeting.id, segmentId, {
        text: nextText,
      });
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.segmentSavedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
      throw err;
    }
  }

  async function handleToggleActionItem(item: MeetingActionItem, checked: boolean) {
    if (!selectedMeeting || !item.id) return;
    setUpdatingActionKey(item.id);
    setError(null);
    try {
      const updated = await api.updateMeetingActionItem(selectedMeeting.id, item.id, {
        status: checked ? "done" : "open",
      });
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.actionUpdatedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setUpdatingActionKey(null);
    }
  }

  async function handleCreateActionItem(input: CreateMeetingActionItemRequest) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.createMeetingActionItem(selectedMeeting.id, input);
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.actionAddedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
      throw err;
    }
  }

  async function handleUpdateActionItem(
    itemId: string,
    patch: { title?: string; owner?: string; due_date?: string; priority?: string },
  ) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.updateMeetingActionItem(selectedMeeting.id, itemId, patch);
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.actionUpdatedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
      throw err;
    }
  }

  async function handleDeleteActionItem(itemId: string) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.deleteMeetingActionItem(selectedMeeting.id, itemId);
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.actionDeletedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
    }
  }

  async function handleUploadAttachment(file: File, importAsTranscript: boolean) {
    if (!selectedMeeting || uploadingAttachment) return;
    setUploadingAttachment(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file, file.name);
      if (importAsTranscript) form.append("import_as_transcript", "true");
      const res = await api.uploadMeetingAttachment(selectedMeeting.id, form);
      if (res.meeting) {
        const refreshedAtts = await api
          .listMeetingAttachments(selectedMeeting.id)
          .catch(() => null);
        upsertMeeting({
          ...res.meeting,
          attachments: refreshedAtts ?? res.meeting.attachments ?? [res.attachment],
        });
      } else {
        const [refreshed, refreshedAtts] = await Promise.all([
          api.getMeeting(selectedMeeting.id),
          api.listMeetingAttachments(selectedMeeting.id).catch(() => null),
        ]);
        upsertMeeting({
          ...refreshed,
          attachments: refreshedAtts ?? refreshed.attachments ?? [res.attachment],
        });
      }
      toneToast.success(td("meetings.ext.attachmentUploadedToast", { name: file.name }));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setUploadingAttachment(false);
    }
  }

  async function handleDeleteAttachment(attId: string) {
    if (!selectedMeeting) return;
    try {
      await api.deleteMeetingAttachment(selectedMeeting.id, attId);
      setMeetings((prev) =>
        prev.map((m) =>
          m.id === selectedMeeting.id
            ? { ...m, attachments: (m.attachments ?? []).filter((a) => a.id !== attId) }
            : m,
        ),
      );
      toneToast.success(td("meetings.ext.attachmentDeletedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
    }
  }

  async function handleDeleteMeeting() {
    if (!selectedMeeting || deletingMeeting) return;
    setDeletingMeeting(true);
    setError(null);
    try {
      const deletedId = selectedMeeting.id;
      await api.deleteMeeting(deletedId);
      const remaining = meetings.filter((m) => m.id !== deletedId);
      setMeetings(remaining);
      const next = remaining[0] ?? null;
      setSelectedId(next?.id ?? null);
      setNotesDraft(next?.user_notes_md ?? "");
      setMobileDetailOpen(false);
      setDeleteConfirmOpen(false);
      toneToast.success(td("meetings.ext.deletedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setDeletingMeeting(false);
    }
  }

  async function handleExportFormat(format: "md" | "srt" | "vtt") {
    if (!selectedMeeting) return;
    const baseName = safeMeetingFileSlug(selectedMeeting.title);
    const mime = getMeetingExportMime(format);
    try {
      const res = await fetch(api.getMeetingExportUrl(selectedMeeting.id, format), {
        credentials: "include",
      });
      if (res.ok) {
        const text = await res.text();
        triggerBlobDownload(text, `${baseName}.${format}`, mime);
        return;
      }
    } catch {
      // Fallback to client-side export generator below
    }

    if (format === "srt") {
      triggerBlobDownload(buildExportSrt(normalizedSegments), `${baseName}.srt`, mime);
    } else if (format === "vtt") {
      triggerBlobDownload(buildExportVtt(normalizedSegments), `${baseName}.vtt`, mime);
    } else {
      const md = buildExportMarkdown({
        title: selectedMeeting.title,
        chapters: selectedMeeting.chapters,
        enhancedMd: selectedMeeting.enhanced_md,
        actionItems: selectedMeeting.action_items,
        notesMd: notesDraft,
        segments: normalizedSegments,
      });
      triggerBlobDownload(md, `${baseName}.md`, mime);
    }
  }

  async function handleCopyMarkdown() {
    if (!selectedMeeting) return;
    const md = buildExportMarkdown({
      title: selectedMeeting.title,
      chapters: selectedMeeting.chapters,
      enhancedMd: selectedMeeting.enhanced_md,
      actionItems: selectedMeeting.action_items,
      notesMd: notesDraft,
      segments: normalizedSegments,
    });
    try {
      await navigator.clipboard.writeText(md);
      toneToast.success(td("meetings.ext.copiedMarkdown"));
    } catch {
      // Ignore clipboard permission errors
    }
  }

  return {
    savingNotes,
    enhancing,
    retryingTranscribe,
    uploadingAttachment,
    updatingActionKey,
    deletingMeeting,
    handleSaveNotes,
    handleEnhanceMeeting,
    handleRetryTranscribe,
    handleRenameSpeaker,
    handleEditSegmentText,
    handleToggleActionItem,
    handleCreateActionItem,
    handleUpdateActionItem,
    handleDeleteActionItem,
    handleUploadAttachment,
    handleDeleteAttachment,
    handleDeleteMeeting,
    handleExportFormat,
    handleCopyMarkdown,
  };
}
