import { Picker } from "nsh";
import { apiClient } from "../../lib/api";
import { activeServerId, activeSpace, activeSpaceId, pushToast } from "../../lib/store";
import type { AudioSpoolItem, MeetingMinutesTemplate, MeetingSummary } from "../../lib/types";
import {
  buildMinutesFromLoadedDetail,
  buildMinutesFromServerResponse,
  type CaptureMode,
  type ConsentMode,
  mapConsentFromServer,
  mapConsentToServer,
  mapLocalSegmentsToUpsert,
  mapServerSegmentToLocal,
  meetingsBridge,
  type StructuredMeetingMinutesPayload,
  type TranscriptSegment,
} from "./meetingsBridge";
import { recordingSeconds } from "../../lib/store";
import {
  copyTextToClipboardSafe,
  dispatchDistillToMemory,
  dispatchSaveAsPage,
  dispatchWriteToTable,
} from "./meetingsDispatchHandlers";
import type { SignalLike } from "./meetingsEventHandler";

export interface MeetingsActionsContext {
  isZh: () => boolean;
  recording: SignalLike<boolean>;
  busy: SignalLike<boolean>;
  importing: SignalLike<boolean>;
  durationSec: SignalLike<number>;
  partialTranscript: SignalLike<string>;
  currentElapsedMs: () => number;
  setTimingState: (accumulatedMs: number, runningSinceMs: number | null) => void;
  captureMode: SignalLike<CaptureMode>;
  consentMode: SignalLike<ConsentMode>;
  title: SignalLike<string>;
  sessionId: SignalLike<string>;
  activeMeetingId: SignalLike<string | null>;
  serverMeetings: SignalLike<MeetingSummary[]>;
  serverOnline: SignalLike<boolean>;
  segments: SignalLike<TranscriptSegment[]>;
  spoolItems: SignalLike<AudioSpoolItem[]>;
  minutesTemplate: SignalLike<MeetingMinutesTemplate>;
  minutes: SignalLike<StructuredMeetingMinutesPayload | null>;
  generating: SignalLike<boolean>;
  renamingSpeaker: SignalLike<boolean>;
  savingPage: SignalLike<boolean>;
  savingTable: SignalLike<boolean>;
  savingMemory: SignalLike<boolean>;
  savedPageId: SignalLike<string | null>;
  savedTableCount: SignalLike<number>;
  savedMemoryCount: SignalLike<number>;
  resetDispatchState: () => void;
}

export function createMeetingsActions(ctx: MeetingsActionsContext) {
  const handleSelectServerMeeting = async (meetingId: string) => {
    if (ctx.recording()) {
      pushToast({
        title: ctx.isZh() ? "录音进行中，暂不可切换历史会议" : "Cannot switch meetings while recording",
        severity: "warning",
      });
      return;
    }
    ctx.busy.set(true);
    try {
      const detail = await apiClient.getMeeting(meetingId);
      ctx.activeMeetingId.set(detail.meeting.id);
      ctx.sessionId.set(detail.meeting.id);
      ctx.title.set(detail.meeting.title || (ctx.isZh() ? "未命名会议" : "Untitled Meeting"));
      ctx.consentMode.set(mapConsentFromServer(detail.meeting.consent_mode));
      const loadedSecs = Math.floor((detail.meeting.audio_duration_ms ?? 0) / 1000);
      ctx.durationSec.set(loadedSecs);
      recordingSeconds.set(loadedSecs);
      ctx.setTimingState(loadedSecs * 1000, null);
      ctx.partialTranscript.set("");
      ctx.resetDispatchState();
      ctx.segments.set((detail.segments ?? []).map(mapServerSegmentToLocal));
      ctx.minutes.set(
        buildMinutesFromLoadedDetail(detail, activeSpace().slug || activeSpaceId(), ctx.consentMode()),
      );
      ctx.serverOnline.set(true);
    } catch (err) {
      pushToast({
        title: ctx.isZh() ? "加载会议详情失败" : "Failed to load meeting detail",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      ctx.busy.set(false);
    }
  };

  const handleAddManualSegment = (speaker: string, text: string) => {
    const list = ctx.segments();
    const idx = list.reduce((max, s) => Math.max(max, s.index), -1) + 1;
    const startMs = ctx.recording() ? ctx.currentElapsedMs() : idx * 12_000;
    ctx.segments.update((cur) => [
      ...cur,
      {
        segmentId: `seg-${idx + 1}`,
        index: idx,
        startMs,
        endMs: startMs + 10_000,
        channel: ctx.captureMode() === "system_and_mic" ? "dual_lr" : "mic",
        speakerLabel: speaker || (ctx.isZh() ? "主持人" : "Host"),
        text,
        confidence: 1,
      },
    ]);
  };

  const handleRenameSpeaker = async (fromLabel: string, toLabel: string) => {
    const rawFrom = fromLabel === "__unnamed__" ? "" : fromLabel.trim();
    const trimmedTo = toLabel.trim();
    if (!trimmedTo || rawFrom === trimmedTo) return;
    ctx.renamingSpeaker.set(true);
    try {
      ctx.segments.update((list) =>
        list.map((seg) => ((seg.speakerLabel?.trim() ?? "") === rawFrom ? { ...seg, speakerLabel: trimmedTo } : seg)),
      );
      const mid = ctx.activeMeetingId();
      if (mid) {
        await apiClient.renameMeetingSpeaker(mid, { from_label: rawFrom, to_label: trimmedTo });
      }
      const displayFrom = rawFrom || (ctx.isZh() ? "未命名发言人" : "Unnamed Speaker");
      pushToast({
        title: ctx.isZh()
          ? `已将本次会议发言人「${displayFrom}」重命名为「${trimmedTo}」`
          : `Renamed speaker "${displayFrom}" to "${trimmedTo}" for this meeting`,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: ctx.isZh() ? "发言人已更新（服务端同步失败）" : "Speaker updated locally (server sync failed)",
        description: err instanceof Error ? err.message : String(err),
        severity: "warning",
      });
    } finally {
      ctx.renamingSpeaker.set(false);
    }
  };

  const handleExportTranscript = async () => {
    try {
      const exported = await meetingsBridge.exportTranscript({
        sessionId: ctx.activeMeetingId() || ctx.sessionId(),
        title: ctx.title().trim() || "Meeting Recording",
        consentMode: ctx.consentMode(),
        segments: ctx.segments(),
      });
      const copied = await copyTextToClipboardSafe(exported.markdown);
      const descParts: string[] = [];
      if (exported.filePath) {
        descParts.push(ctx.isZh() ? `已保存至：${exported.filePath}` : `Saved to: ${exported.filePath}`);
      }
      if (copied) descParts.push(ctx.isZh() ? "Markdown 已复制到剪贴板" : "Markdown copied to clipboard");
      pushToast({
        title: ctx.isZh()
          ? `已导出听写稿（${exported.segmentCount} 段）`
          : `Exported transcript (${exported.segmentCount} segments)`,
        description: descParts.join(" · ") || undefined,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: ctx.isZh() ? "导出失败" : "Export failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleGenerateMinutes = async () => {
    ctx.generating.set(true);
    ctx.resetDispatchState();
    try {
      const spaceSlug = activeSpace().slug || activeSpaceId();
      const mid = ctx.activeMeetingId();
      if (mid) {
        try {
          const currentSegs = ctx.segments();
          if (currentSegs.length > 0) {
            await apiClient.upsertMeetingSegments(mid, {
              segments: mapLocalSegmentsToUpsert(currentSegs),
              replace: true,
            });
          }
          const resp = await apiClient.generateMeetingMinutes(mid, {
            template: ctx.minutesTemplate(),
            create_action_items: true,
            sync_memory: false,
          });
          const payload = buildMinutesFromServerResponse(resp, spaceSlug, ctx.consentMode(), ctx.minutesTemplate());
          ctx.minutes.set(payload);
          ctx.serverMeetings.update((list) => list.map((m) => (m.id === resp.detail.meeting.id ? resp.detail.meeting : m)));
          ctx.serverOnline.set(true);
          pushToast({
            title: ctx.isZh()
              ? payload.generationMode === "llm"
                ? "AI Gateway 已生成结构化会议纪要"
                : "已通过服务端规则降级生成纪要"
              : payload.generationMode === "llm"
                ? "Structured minutes generated via AI Gateway LLM"
                : "Minutes generated via server heuristic fallback",
            severity: "success",
          });
          return;
        } catch {
          ctx.serverOnline.set(false);
        }
      }

      const payload = await meetingsBridge.buildMinutesPayload({
        sessionId: mid || ctx.sessionId(),
        title: ctx.title().trim() || "Meeting Recording",
        spaceSlug,
        consentMode: ctx.consentMode(),
        enableCrossMeetingVoiceprint: false,
        segments: ctx.segments(),
      });
      ctx.minutes.set({ ...payload, meetingId: mid, generationMode: "local_offline", template: ctx.minutesTemplate() });
      pushToast({
        title: ctx.isZh() ? "结构化会议纪要已生成（本机离线模式）" : "Structured meeting minutes generated (local offline)",
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: ctx.isZh() ? "生成纪要失败" : "Failed to generate minutes",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      ctx.generating.set(false);
    }
  };

  const handleSaveAsPage = async () => {
    const m = ctx.minutes();
    if (!m || ctx.savingPage() || ctx.savedPageId()) return;
    ctx.savingPage.set(true);
    const id = await dispatchSaveAsPage(m, ctx.isZh());
    if (id) ctx.savedPageId.set(id);
    ctx.savingPage.set(false);
  };

  const handleWriteToTable = async () => {
    const m = ctx.minutes();
    if (!m || m.actionItems.length === 0 || ctx.savingTable() || ctx.savedTableCount() > 0) return;
    ctx.savingTable.set(true);
    const written = await dispatchWriteToTable(m, ctx.isZh());
    if (written > 0) ctx.savedTableCount.set(written);
    ctx.savingTable.set(false);
  };

  const handleDistillToMemory = async () => {
    const m = ctx.minutes();
    if (!m || m.memoryProposals.length === 0 || ctx.savingMemory() || ctx.savedMemoryCount() > 0) return;
    ctx.savingMemory.set(true);
    const saved = await dispatchDistillToMemory(m, ctx.activeMeetingId(), ctx.isZh());
    if (saved > 0) ctx.savedMemoryCount.set(saved);
    ctx.savingMemory.set(false);
  };

  const handleRetrySpool = async (id: string) => {
    const sid = activeServerId() || "local";
    const item = ctx.spoolItems().find((x) => x.id === id);
    try {
      await meetingsBridge.spoolRetry(sid, id, item?.meetingId ?? ctx.activeMeetingId());
      ctx.spoolItems.update((list) => list.filter((entry) => entry.id !== id));
      pushToast({ title: ctx.isZh() ? "离线音频已重试上传" : "Spooled audio uploaded", severity: "success" });
    } catch (err) {
      pushToast({
        title: ctx.isZh() ? "上传失败" : "Upload failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleDeleteSpool = async (id: string) => {
    const sid = activeServerId() || "local";
    try {
      await meetingsBridge.spoolDelete(sid, id);
      ctx.spoolItems.update((list) => list.filter((item) => item.id !== id));
      pushToast({ title: ctx.isZh() ? "已删除离线音频" : "Spooled audio deleted", severity: "neutral" });
    } catch (err) {
      pushToast({
        title: ctx.isZh() ? "删除失败" : "Delete failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleSaveTitle = async () => {
    const mid = ctx.activeMeetingId();
    const trimmed = ctx.title().trim();
    if (!mid || !trimmed || ctx.recording()) return;
    const existing = ctx.serverMeetings().find((m) => m.id === mid);
    if (existing && existing.title === trimmed) return;
    try {
      const updated = await apiClient.updateMeeting(mid, { title: trimmed });
      ctx.serverMeetings.update((list) =>
        list.map((m) => (m.id === updated.meeting.id ? updated.meeting : m)),
      );
      ctx.serverOnline.set(true);
    } catch {
      // Keep edited title locally when offline.
    }
  };

  const handleDeleteCurrentMeeting = async () => {
    const mid = ctx.activeMeetingId();
    if (!mid || ctx.recording()) return;
    ctx.busy.set(true);
    try {
      await apiClient.deleteMeeting(mid);
      ctx.serverMeetings.update((list) => list.filter((m) => m.id !== mid));
      ctx.activeMeetingId.set(null);
      ctx.title.set(ctx.isZh() ? "例会同步纪要" : "Team Sync Meeting");
      ctx.segments.set([]);
      ctx.partialTranscript.set("");
      ctx.minutes.set(null);
      ctx.durationSec.set(0);
      recordingSeconds.set(0);
      ctx.setTimingState(0, null);
      ctx.resetDispatchState();
      pushToast({ title: ctx.isZh() ? "会议已删除" : "Meeting deleted", severity: "neutral" });
    } catch (err) {
      pushToast({
        title: ctx.isZh() ? "删除会议失败" : "Failed to delete meeting",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      ctx.busy.set(false);
    }
  };

  const handleImportMeeting = async () => {
    if (ctx.recording() || ctx.importing()) return;
    const spaceId = activeSpaceId();
    if (!spaceId) {
      pushToast({
        title: ctx.isZh() ? "请先选择工作空间" : "Please select a workspace first",
        severity: "warning",
      });
      return;
    }
    try {
      const picked = await Picker.pickFiles({
        multiple: false,
        filters: [
          {
            name: ctx.isZh() ? "音视频会议文件" : "Audio & Video Files",
            extensions: ["m4a", "mp3", "wav", "flac", "ogg", "webm", "aac", "mp4", "mov"],
          },
        ],
      });
      const first = picked[0];
      if (!first) return;
      if (first.status === "tooLarge" || !first.file) {
        pushToast({
          title: ctx.isZh() ? "文件过大，无法导入" : "Selected file is too large to import",
          severity: "warning",
        });
        return;
      }

      ctx.importing.set(true);
      const rawName = first.name || (ctx.isZh() ? "导入的会议录音" : "Imported Meeting");
      const cleanTitle = rawName.replace(/\.[^/.]+$/, "").trim() || rawName;
      const mimeType = first.type || "audio/mpeg";
      const bytes = new Uint8Array(await first.file.arrayBuffer());

      const created = await apiClient.createMeeting({
        space_id: spaceId,
        title: cleanTitle,
        status: "completed",
        started_at: new Date().toISOString(),
        consent_mode: mapConsentToServer(ctx.consentMode()),
      });
      const uploaded = await apiClient.uploadMeetingAudio(
        created.meeting.id,
        bytes,
        rawName,
        mimeType,
      );

      ctx.activeMeetingId.set(uploaded.meeting.id);
      ctx.sessionId.set(uploaded.meeting.id);
      ctx.title.set(uploaded.meeting.title || cleanTitle);
      const loadedSecs = Math.floor((uploaded.meeting.audio_duration_ms ?? 0) / 1000);
      ctx.durationSec.set(loadedSecs);
      recordingSeconds.set(loadedSecs);
      ctx.setTimingState(loadedSecs * 1000, null);
      ctx.partialTranscript.set("");
      ctx.resetDispatchState();
      ctx.segments.set((uploaded.segments ?? []).map(mapServerSegmentToLocal));
      ctx.minutes.set(
        buildMinutesFromLoadedDetail(
          uploaded,
          activeSpace().slug || activeSpaceId(),
          ctx.consentMode(),
        ),
      );
      ctx.serverMeetings.update((list) => [
        uploaded.meeting,
        ...list.filter((m) => m.id !== uploaded.meeting.id),
      ]);
      ctx.serverOnline.set(true);

      pushToast({
        title: ctx.isZh() ? `已导入会议「${cleanTitle}」` : `Imported "${cleanTitle}"`,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: ctx.isZh() ? "导入会议失败" : "Failed to import meeting audio",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      ctx.importing.set(false);
    }
  };

  return {
    handleSelectServerMeeting,
    handleImportMeeting,
    handleSaveTitle,
    handleDeleteCurrentMeeting,
    handleAddManualSegment,
    handleRenameSpeaker,
    handleExportTranscript,
    handleGenerateMinutes,
    handleSaveAsPage,
    handleWriteToTable,
    handleDistillToMemory,
    handleRetrySpool,
    handleDeleteSpool,
  };
}
