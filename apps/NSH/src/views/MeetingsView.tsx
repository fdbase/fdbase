/**
 * MeetingsView — Native offline meeting recording -> segmented transcript -> structured minutes
 * -> Space Page / Action-Items Space Table / MemoryHub decision loop (ROADMAP §7 P1-2).
 *
 * Bridges Wave 1 `fdbase-nshm/src/audio.rs` and `edge-audio/src/minutes.rs`.
 * PIPL Compliance: `enableCrossMeetingVoiceprint` is permanently hard-locked to `false`.
 */
import { cleanup, type JSX, Scroll, signal, Text, View } from "nsh";
import { apiClient } from "../lib/api";
import { resolvedLocale } from "../lib/i18n";
import {
  activeRecording,
  activeServerId,
  activeSpace,
  activeSpaceId,
  navigate,
  pushToast,
  recordingSeconds,
} from "../lib/store";
import type { AudioDevice, AudioSpoolItem } from "../lib/types";
import { ToneIcon } from "../ui";
import { MeetingRecorderBar } from "./meetings/MeetingRecorderBar";
import {
  type CaptureMode,
  type ConsentMode,
  meetingsBridge,
  type StructuredMeetingMinutesPayload,
  type TranscriptSegment,
} from "./meetings/meetingsBridge";
import { MinutesDispatchPanel } from "./meetings/MinutesDispatchPanel";
import { TranscriptSegmentsPane } from "./meetings/TranscriptSegmentsPane";

export function MeetingsView(): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  const title = signal(isZh() ? "例会同步纪要" : "Team Sync Meeting");
  const captureMode = signal<CaptureMode>("system_and_mic");
  const consentMode = signal<ConsentMode>("explicit_banner");
  const recording = signal(false);
  const paused = signal(false);
  const busy = signal(false);
  const durationSec = signal(0);
  const levelDb = signal(-60);
  const sessionId = signal<string>(`cap-${Date.now()}`);
  const devices = signal<AudioDevice[]>([]);
  const spoolItems = signal<AudioSpoolItem[]>([]);
  const segments = signal<TranscriptSegment[]>([]);

  const minutes = signal<StructuredMeetingMinutesPayload | null>(null);
  const generating = signal(false);
  const savingPage = signal(false);
  const savingTable = signal(false);
  const savingMemory = signal(false);
  const savedPageId = signal<string | null>(null);
  const savedTableCount = signal(0);
  const savedMemoryCount = signal(0);

  const complianceText = () => meetingsBridge.complianceNotice(resolvedLocale());

  const refreshAudioState = async () => {
    const sid = activeServerId() || "local";
    const [devList, st, spool] = await Promise.all([
      meetingsBridge.listDevices().catch(() => [] as AudioDevice[]),
      meetingsBridge.status().catch(() => null),
      meetingsBridge.spoolList(sid).catch(() => [] as AudioSpoolItem[]),
    ]);
    devices.set(devList);
    spoolItems.set(spool);
    if (st) {
      recording.set(Boolean(st.recording));
      paused.set(Boolean(st.paused));
      durationSec.set(st.durationSec ?? 0);
      if (typeof st.levelDb === "number") levelDb.set(st.levelDb);
      if (st.sessionId) sessionId.set(st.sessionId);
      activeRecording.set(Boolean(st.recording));
      recordingSeconds.set(st.durationSec ?? 0);
    }
  };

  void refreshAudioState();

  const stopEvents = meetingsBridge.onEvent((ev) => {
    const kind = ev.event_type;
    if (kind === "audio.level" || kind === "audio_level") {
      const db = Number(ev.payload.levelDb ?? ev.payload.level_db ?? -60);
      if (Number.isFinite(db)) levelDb.set(db);
      const sec = Number(ev.payload.durationSec ?? ev.payload.duration_sec);
      if (Number.isFinite(sec)) {
        durationSec.set(sec);
        recordingSeconds.set(sec);
      }
    } else if (kind === "audio.transcript_segment" || kind === "transcript_segment") {
      const text = String(ev.payload.text ?? "").trim();
      if (!text) return;
      const seg: TranscriptSegment = {
        segmentId: String(ev.payload.segmentId ?? `seg-${Date.now()}-${segments().length}`),
        index: Number(ev.payload.index ?? segments().length),
        startMs: Number(ev.payload.startMs ?? durationSec() * 1000),
        endMs: Number(ev.payload.endMs ?? (durationSec() + 5) * 1000),
        channel: String(ev.payload.channel ?? (captureMode() === "system_and_mic" ? "dual_lr" : "mic")),
        speakerLabel: ev.payload.speakerLabel ? String(ev.payload.speakerLabel) : null,
        text,
        confidence: typeof ev.payload.confidence === "number" ? ev.payload.confidence : null,
      };
      segments.update((list) => [...list, seg]);
    }
  });

  cleanup(() => {
    stopEvents();
  });

  const handleStart = async () => {
    busy.set(true);
    try {
      const spaceSlug = activeSpace().slug || activeSpaceId();
      const st = await meetingsBridge.start({
        mode: captureMode(),
        consentMode: consentMode(),
        enableCrossMeetingVoiceprint: false,
        title: title().trim() || "Meeting Recording",
        spaceSlug,
        serverId: activeServerId() || "local",
      });
      recording.set(true);
      paused.set(false);
      activeRecording.set(true);
      if (st.sessionId) sessionId.set(st.sessionId);
      if (typeof st.levelDb === "number") levelDb.set(st.levelDb);
      pushToast({
        title: isZh() ? "已开始离线合规录音" : "Offline compliant recording started",
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "启动录音失败" : "Failed to start recording",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const handlePause = async () => {
    busy.set(true);
    try {
      await meetingsBridge.pause();
      paused.set(true);
      pushToast({ title: isZh() ? "录音已暂停" : "Recording paused", severity: "neutral" });
    } catch (err) {
      pushToast({
        title: isZh() ? "暂停失败" : "Failed to pause",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const handleResume = async () => {
    busy.set(true);
    try {
      await meetingsBridge.resume();
      paused.set(false);
      pushToast({ title: isZh() ? "录音已继续" : "Recording resumed", severity: "success" });
    } catch (err) {
      pushToast({
        title: isZh() ? "继续录音失败" : "Failed to resume",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const handleStop = async () => {
    busy.set(true);
    try {
      const st = await meetingsBridge.stop();
      recording.set(false);
      paused.set(false);
      activeRecording.set(false);
      levelDb.set(-60);
      durationSec.set(st.durationSec ?? durationSec());
      const sid = activeServerId() || "local";
      const spool = await meetingsBridge.spoolList(sid).catch(() => [] as AudioSpoolItem[]);
      spoolItems.set(spool);
      pushToast({
        title: isZh() ? "录音已停止并落盘至离线队列" : "Recording stopped and saved to offline spool",
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "停止录音失败" : "Failed to stop recording",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busy.set(false);
    }
  };

  const handleAddManualSegment = (speaker: string, text: string) => {
    const idx = segments().length;
    const startMs = idx * 12_000;
    const nextSeg: TranscriptSegment = {
      segmentId: `seg-${idx + 1}`,
      index: idx,
      startMs,
      endMs: startMs + 10_000,
      channel: captureMode() === "system_and_mic" ? "dual_lr" : "mic",
      speakerLabel: speaker || (isZh() ? "主持人" : "Host"),
      text,
      confidence: 1,
    };
    segments.update((list) => [...list, nextSeg]);
  };

  const handleExportTranscript = async () => {
    try {
      const exported = await meetingsBridge.exportTranscript({
        sessionId: sessionId(),
        title: title().trim() || "Meeting Recording",
        consentMode: consentMode(),
        segments: segments(),
      });
      pushToast({
        title: isZh()
          ? `已导出离线听写稿（${exported.segmentCount} 段）`
          : `Exported transcript (${exported.segmentCount} segments)`,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "导出失败" : "Export failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleGenerateMinutes = async () => {
    generating.set(true);
    savedPageId.set(null);
    savedTableCount.set(0);
    savedMemoryCount.set(0);
    try {
      const payload = await meetingsBridge.buildMinutesPayload({
        sessionId: sessionId(),
        title: title().trim() || "Meeting Recording",
        spaceSlug: activeSpace().slug || activeSpaceId(),
        consentMode: consentMode(),
        enableCrossMeetingVoiceprint: false,
        segments: segments(),
      });
      minutes.set(payload);
      pushToast({
        title: isZh() ? "结构化会议纪要已生成" : "Structured meeting minutes generated",
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "生成纪要失败" : "Failed to generate minutes",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      generating.set(false);
    }
  };

  const handleSaveAsPage = async () => {
    const m = minutes();
    if (!m) return;
    savingPage.set(true);
    try {
      const node = await apiClient.createKbNode(activeSpaceId(), {
        title: m.pagePayload.title,
        kind: "page",
        content_markdown: m.pagePayload.markdown,
      });
      savedPageId.set(node.id);
      pushToast({
        title: isZh() ? "已保存为 Space Page" : "Saved as Space Page",
        description: node.title,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "保存 Space Page 失败" : "Failed to save Space Page",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingPage.set(false);
    }
  };

  const handleWriteToTable = async () => {
    const m = minutes();
    if (!m || m.actionItems.length === 0) return;
    savingTable.set(true);
    try {
      const spaceId = activeSpaceId();
      const { tables } = await apiClient.listTables(spaceId).catch(() => ({ tables: [] }));
      let targetTable = tables.find(
        (tbl) =>
          tbl.slug === "meeting_action_items" ||
          tbl.name.includes("待办") ||
          tbl.name.toLowerCase().includes("action"),
      );
      if (!targetTable) {
        targetTable = await apiClient.createTable(spaceId, {
          name: isZh() ? "会议待办清单" : "Meeting Action Items",
          description: isZh() ? "由离线会议纪要自动抽取的待办事项" : "Action items extracted from offline meetings",
          fields: [
            { key: "title", name: isZh() ? "待办事项" : "Task", field_type: "text" },
            { key: "owner", name: isZh() ? "负责人" : "Owner", field_type: "text" },
            { key: "priority", name: isZh() ? "优先级" : "Priority", field_type: "select" },
            { key: "status", name: isZh() ? "状态" : "Status", field_type: "select" },
            { key: "meetingTitle", name: isZh() ? "来源会议" : "Meeting", field_type: "text" },
          ],
        });
      }
      let written = 0;
      for (const row of m.tableRows) {
        await apiClient.createTableRecord(targetTable.id, { data: row });
        written += 1;
      }
      savedTableCount.set(written);
      pushToast({
        title: isZh() ? `已将 ${written} 条待办写入多维表` : `Wrote ${written} action items to Space Table`,
        description: targetTable.name,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "写入 Space Table 失败" : "Failed to write to Space Table",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingTable.set(false);
    }
  };

  const handleDistillToMemory = async () => {
    const m = minutes();
    if (!m || m.memoryProposals.length === 0) return;
    savingMemory.set(true);
    try {
      const spaceId = activeSpaceId();
      let saved = 0;
      for (const prop of m.memoryProposals) {
        await apiClient.createMemory(spaceId, {
          kind: "decision",
          content: prop.content,
          source_uri: `fdb://${spaceId}/meetings/${encodeURIComponent(m.sessionId)}`,
          source_label: m.title,
          tags: ["meeting", "decision"],
        });
        saved += 1;
      }
      savedMemoryCount.set(saved);
      pushToast({
        title: isZh() ? `已沉淀 ${saved} 条关键决策至 MemoryHub` : `Distilled ${saved} decisions to MemoryHub`,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: isZh() ? "沉淀至 MemoryHub 失败" : "Failed to distill to MemoryHub",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingMemory.set(false);
    }
  };

  const handleRetrySpool = async (id: string) => {
    const sid = activeServerId() || "local";
    try {
      await meetingsBridge.spoolRetry(sid, id);
      spoolItems.update((list) => list.filter((item) => item.id !== id));
      pushToast({ title: isZh() ? "离线音频已重试上传" : "Spooled audio uploaded", severity: "success" });
    } catch (err) {
      pushToast({
        title: isZh() ? "上传失败" : "Upload failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleDeleteSpool = async (id: string) => {
    const sid = activeServerId() || "local";
    try {
      await meetingsBridge.spoolDelete(sid, id);
      spoolItems.update((list) => list.filter((item) => item.id !== id));
      pushToast({ title: isZh() ? "已删除离线音频" : "Spooled audio deleted", severity: "neutral" });
    } catch (err) {
      pushToast({
        title: isZh() ? "删除失败" : "Delete failed",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  return (
    <Scroll testID="meetings-view" class="flex-1 bg-background" contentClass="px-8 py-6 gap-5">
      {/* Header */}
      <View class="gap-1">
        <Text class="text-2xl font-semibold text-foreground">
          {isZh() ? "离线会议录音与纪要" : "Offline Meetings & Minutes"}
        </Text>
        <Text class="text-sm text-ink-secondary">
          {isZh()
            ? "进程内零 IPC 合规录音 → 离线听写分段 → 结构化纪要 → Page / Table / MemoryHub 闭环"
            : "In-process compliant capture -> offline transcript -> structured minutes -> Page / Table / MemoryHub"}
        </Text>
      </View>

      {/* PIPL Compliance Notice Banner */}
      <View
        testID="meetings-pipl-banner"
        class="flex-row items-center gap-2.5 rounded-[12px] bg-cobalt/10 border border-cobalt/25 px-3.5 py-2.5"
      >
        <ToneIcon name="shield" size={16} class="tint-cobalt shrink-0" />
        <Text class="flex-1 text-xs text-foreground">{complianceText()}</Text>
      </View>

      {/* Recorder Control Bar */}
      <MeetingRecorderBar
        title={title}
        onTitleChange={(val) => title.set(val)}
        captureMode={captureMode}
        onCaptureModeChange={(mode) => captureMode.set(mode)}
        consentMode={consentMode}
        onConsentModeChange={(mode) => consentMode.set(mode)}
        recording={recording}
        paused={paused}
        busy={busy}
        durationSec={durationSec}
        levelDb={levelDb}
        devices={devices}
        onStart={() => void handleStart()}
        onPause={() => void handlePause()}
        onResume={() => void handleResume()}
        onStop={() => void handleStop()}
      />

      {/* Split Workspace: Transcript Segments (left) + Structured Minutes Dispatch (right) */}
      <View class="flex-row items-start gap-4">
        <TranscriptSegmentsPane
          segments={segments}
          spoolItems={spoolItems}
          onAddManualSegment={handleAddManualSegment}
          onExportTranscript={() => void handleExportTranscript()}
          onRetrySpool={(id) => void handleRetrySpool(id)}
          onDeleteSpool={(id) => void handleDeleteSpool(id)}
        />
        <MinutesDispatchPanel
          minutes={minutes}
          generating={generating}
          savingPage={savingPage}
          savingTable={savingTable}
          savingMemory={savingMemory}
          savedPageId={savedPageId}
          savedTableCount={savedTableCount}
          savedMemoryCount={savedMemoryCount}
          hasSegments={() => segments().length > 0}
          onGenerateMinutes={() => void handleGenerateMinutes()}
          onSaveAsPage={() => void handleSaveAsPage()}
          onWriteToTable={() => void handleWriteToTable()}
          onDistillToMemory={() => void handleDistillToMemory()}
          onOpenPage={(pageId) => navigate("workspace", { pageId })}
          onOpenTables={() => navigate("tables")}
          onOpenMemory={() => navigate("memory")}
        />
      </View>
    </Scroll>
  );
}

export default MeetingsView;
