/**
 * MeetingsView — Native desktop flagship end-to-end `core.meetings` workspace:
 * - Server `/api/v1/meetings` SSOT list & history switcher with graceful offline fallback
 * - PIPL-compliant dual-track / mic recording (FLAC default, device selector, live timer,
 *   real-time dBFS telemetry, TCC / tap-fallback / quota / Tencent Meeting non-intrusive banners)
 * - Live on-device macOS Speech dictation (`speech_dictation_partial` / `speech_dictation_final`)
 * - Server AI Gateway LLM structured minutes generation with template selector + offline fallback
 * - Idempotent 3-way dispatch (Space Page, `meeting_action_items` Table, canonical MemoryHub URI)
 *
 * PIPL Compliance Redline: `enableCrossMeetingVoiceprint` is permanently hard-locked to `false`.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { t } from "../lib/i18n";
import { navigate } from "../lib/store";
import { openMeetingInSidePane } from "../shell/sidepane";
import { ToneBadge, ToneButton, ToneIcon } from "../ui";
import { MeetingAlertsStrip } from "./meetings/MeetingAlertsStrip";
import { MeetingRecorderBar } from "./meetings/MeetingRecorderBar";
import { MeetingsHistoryStrip } from "./meetings/MeetingsHistoryStrip";
import { MinutesDispatchPanel } from "./meetings/MinutesDispatchPanel";
import { TranscriptSegmentsPane } from "./meetings/TranscriptSegmentsPane";
import { useMeetingsController } from "./meetings/useMeetingsController";

export function MeetingsView(): JSX.Element {
  const ctrl = useMeetingsController();
  const { isZh } = ctrl;

  return (
    <Scroll testID="meetings-view" class="flex-1 bg-background" contentClass="px-8 py-6 gap-5">
      {/* Header */}
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-row items-center gap-2.5">
          <Text class="text-2xl font-semibold text-foreground">
            {isZh() ? "会议录音与纪要" : "Meetings & Minutes"}
          </Text>
          <ToneBadge
            label={
              ctrl.serverOnline()
                ? isZh()
                  ? "服务端 SSOT 已连接"
                  : "Server SSOT Synced"
                : isZh()
                  ? "离线本机模式"
                  : "Offline Local Mode"
            }
            tone={ctrl.serverOnline() ? "success" : "warning"}
          />
        </View>
        <View class="flex-row items-center gap-2">
          <If when={Boolean(ctrl.activeMeetingId())}>
            <ToneButton
              testID="meetings-open-sidepane-btn"
              variant="ghost"
              size="sm"
              label={t("sidepane.openInSidePane")}
              onPress={() => {
                const mid = ctrl.activeMeetingId();
                if (mid) openMeetingInSidePane(mid, ctrl.title());
              }}
            >
              <ToneIcon name="panel-right" size={13} class="tint-ink-secondary" />
            </ToneButton>
          </If>
          <ToneButton
            testID="meetings-new-btn"
            variant="secondary"
            size="sm"
            disabled={ctrl.recording()}
            label={isZh() ? "新建会议" : "New Meeting"}
            onPress={ctrl.handleNewMeeting}
          />
          <ToneButton
            testID="meetings-refresh-btn"
            variant="ghost"
            size="sm"
            disabled={ctrl.loadingMeetings()}
            label={isZh() ? "刷新列表" : "Refresh"}
            onPress={() => void ctrl.loadServerMeetings()}
          />
        </View>
      </View>

      {/* PIPL, Meeting Detection, TCC, Fallback & Error Banners */}
      <MeetingAlertsStrip
        complianceText={ctrl.complianceText}
        detectedMeeting={ctrl.detectedMeeting}
        tccWarning={ctrl.tccWarning}
        tapFallbackReason={ctrl.tapFallbackReason}
        captureError={ctrl.captureError}
        onStartDetected={() => void ctrl.handleStartFromDetectedMeeting()}
        onDismissDetected={() => ctrl.detectedMeeting.set(null)}
        onDismissTcc={() => ctrl.tccWarning.set(false)}
        onDismissTapFallback={() => ctrl.tapFallbackReason.set(null)}
        onDismissError={() => ctrl.captureError.set(null)}
      />

      {/* Space Meetings History & Switcher Strip (Server SSOT) */}
      <MeetingsHistoryStrip
        serverMeetings={ctrl.serverMeetings}
        serverOnline={ctrl.serverOnline}
        activeMeetingId={ctrl.activeMeetingId}
        onSelectMeeting={(id) => void ctrl.handleSelectServerMeeting(id)}
      />

      {/* Recorder Control Bar */}
      <MeetingRecorderBar
        title={ctrl.title}
        onTitleChange={(val) => ctrl.title.set(val)}
        captureMode={ctrl.captureMode}
        onCaptureModeChange={(mode) => ctrl.captureMode.set(mode)}
        consentMode={ctrl.consentMode}
        onConsentModeChange={(mode) => ctrl.consentMode.set(mode)}
        recording={ctrl.recording}
        paused={ctrl.paused}
        busy={ctrl.busy}
        durationSec={ctrl.durationSec}
        levelDb={ctrl.levelDb}
        devices={ctrl.devices}
        selectedDeviceId={ctrl.selectedDeviceId}
        onSelectDevice={(id) => ctrl.selectedDeviceId.set(id)}
        speechAvailable={ctrl.speechAvailable}
        speechEnabled={ctrl.speechEnabled}
        speechActive={ctrl.speechActive}
        speechBackend={ctrl.speechBackend}
        onToggleSpeech={(enabled) => ctrl.speechEnabled.set(enabled)}
        flacChunkCount={ctrl.flacChunkCount}
        flacChunkBytes={ctrl.flacChunkBytes}
        onStart={() => void ctrl.handleStart()}
        onPause={() => void ctrl.handlePause()}
        onResume={() => void ctrl.handleResume()}
        onStop={() => void ctrl.handleStop()}
      />

      {/* Split Workspace: Transcript Segments (left) + Structured Minutes Dispatch (right) */}
      <View class="flex-row items-start gap-4">
        <TranscriptSegmentsPane
          segments={ctrl.segments}
          partialTranscript={ctrl.partialTranscript}
          spoolItems={ctrl.spoolItems}
          renamingSpeaker={ctrl.renamingSpeaker}
          onAddManualSegment={ctrl.handleAddManualSegment}
          onRenameSpeaker={(fromLabel, toLabel) => void ctrl.handleRenameSpeaker(fromLabel, toLabel)}
          onExportTranscript={() => void ctrl.handleExportTranscript()}
          onRetrySpool={(id) => void ctrl.handleRetrySpool(id)}
          onDeleteSpool={(id) => void ctrl.handleDeleteSpool(id)}
        />
        <MinutesDispatchPanel
          minutes={ctrl.minutes}
          template={ctrl.minutesTemplate}
          onTemplateChange={(tpl) => ctrl.minutesTemplate.set(tpl)}
          generating={ctrl.generating}
          savingPage={ctrl.savingPage}
          savingTable={ctrl.savingTable}
          savingMemory={ctrl.savingMemory}
          savedPageId={ctrl.savedPageId}
          savedTableCount={ctrl.savedTableCount}
          savedMemoryCount={ctrl.savedMemoryCount}
          hasSegments={() => ctrl.segments().length > 0}
          onGenerateMinutes={() => void ctrl.handleGenerateMinutes()}
          onSaveAsPage={() => void ctrl.handleSaveAsPage()}
          onWriteToTable={() => void ctrl.handleWriteToTable()}
          onDistillToMemory={() => void ctrl.handleDistillToMemory()}
          onOpenPage={(pageId) => navigate("workspace", { pageId })}
          onOpenTables={() => navigate("tables")}
          onOpenMemory={() => navigate("memory")}
        />
      </View>
    </Scroll>
  );
}
