/**
 * MeetingsView — Layered 3-pane desktop meetings workspace (Feishu Minutes + Granola/Hyprnote):
 * 1. Left 264px collapsible `MeetingsSidebar` (recency-grouped roster, on-demand search,
 *    conditional offline/Local Spool footer tray)
 * 2. Center document-first `MeetingCanvasBody` + restrained `MeetingHeaderBar` + on-demand
 *    `MeetingAlertsStrip` + floating lifecycle `MeetingDockBar` (with gear settings popover)
 * 3. Right 348px collapsible `MeetingTranscriptDrawer` (inline speaker rename + live ASR stream)
 *
 * PIPL Compliance Redline: `enableCrossMeetingVoiceprint` is permanently hard-locked to `false`.
 */
import { effect, type JSX, signal, View } from "nsh";
import { activeRouteParams, navigate } from "../lib/store";
import { openMeetingInSidePane } from "../shell/sidepane";
import { MeetingAlertsStrip } from "./meetings/MeetingAlertsStrip";
import { MeetingCanvasBody } from "./meetings/MeetingCanvasBody";
import { MeetingDockBar } from "./meetings/MeetingDockBar";
import { MeetingHeaderBar } from "./meetings/MeetingHeaderBar";
import { MeetingsSidebar } from "./meetings/MeetingsSidebar";
import { MeetingTranscriptDrawer } from "./meetings/MeetingTranscriptDrawer";
import { useMeetingsController } from "./meetings/useMeetingsController";

export function MeetingsView(): JSX.Element {
  const ctrl = useMeetingsController();
  const sidebarOpen = signal(true);
  const transcriptOpen = signal(false);

  // Honor external deep-link navigation (e.g. "Open in Meetings" from MeetingSidePane).
  let lastDeepLinkedId: string | null = null;
  effect(() => {
    const targetId = activeRouteParams()?.nodeId?.trim() || null;
    if (targetId && targetId !== lastDeepLinkedId && targetId !== ctrl.activeMeetingId()) {
      lastDeepLinkedId = targetId;
      void ctrl.handleSelectServerMeeting(targetId);
    }
  });

  const handleStartRecording = () => {
    transcriptOpen.set(true);
    void ctrl.handleStart();
  };

  const handleStartDetected = () => {
    transcriptOpen.set(true);
    void ctrl.handleStartFromDetectedMeeting();
  };

  return (
    <View testID="meetings-view" class="flex-1 flex-row bg-background overflow-hidden">
      {/* Layer 1: Collapsible Left Meeting Roster Sidebar */}
      <If when={sidebarOpen()}>
        <MeetingsSidebar
          serverMeetings={ctrl.serverMeetings}
          serverOnline={ctrl.serverOnline}
          loadingMeetings={ctrl.loadingMeetings}
          activeMeetingId={ctrl.activeMeetingId}
          recording={ctrl.recording}
          spoolItems={ctrl.spoolItems}
          onSelectMeeting={(id) => void ctrl.handleSelectServerMeeting(id)}
          onNewMeeting={ctrl.handleNewMeeting}
          onRefresh={() => void ctrl.loadServerMeetings()}
          onRetrySpool={(id) => void ctrl.handleRetrySpool(id)}
          onDeleteSpool={(id) => void ctrl.handleDeleteSpool(id)}
        />
      </If>

      {/* Layer 2: Center Document Canvas + Single-row Header + Floating Lifecycle Dock */}
      <View class="flex-1 min-w-0 flex-col bg-background relative overflow-hidden">
        <MeetingHeaderBar
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => sidebarOpen.update((v) => !v)}
          transcriptOpen={transcriptOpen}
          onToggleTranscript={() => transcriptOpen.update((v) => !v)}
          segmentCount={() => ctrl.segments().length}
          recording={ctrl.recording}
          paused={ctrl.paused}
          activeMeetingId={ctrl.activeMeetingId}
          minutes={ctrl.minutes}
          generating={ctrl.generating}
          savingPage={ctrl.savingPage}
          savingTable={ctrl.savingTable}
          savingMemory={ctrl.savingMemory}
          savedPageId={ctrl.savedPageId}
          savedTableCount={ctrl.savedTableCount}
          savedMemoryCount={ctrl.savedMemoryCount}
          onGenerateMinutes={() => void ctrl.handleGenerateMinutes()}
          onSaveAsPage={() => void ctrl.handleSaveAsPage()}
          onWriteToTable={() => void ctrl.handleWriteToTable()}
          onDistillToMemory={() => void ctrl.handleDistillToMemory()}
          onOpenPage={(pageId) => navigate("workspace", { pageId })}
          onOpenTables={() => navigate("tables")}
          onOpenMemory={() => navigate("memory")}
          onExportTranscript={() => void ctrl.handleExportTranscript()}
          onOpenSidePane={() => {
            const mid = ctrl.activeMeetingId();
            if (mid) openMeetingInSidePane(mid, ctrl.title());
          }}
          onDeleteMeeting={() => void ctrl.handleDeleteCurrentMeeting()}
        />

        <MeetingAlertsStrip
          recording={ctrl.recording}
          consentMode={ctrl.consentMode}
          complianceText={ctrl.complianceText}
          detectedMeeting={ctrl.detectedMeeting}
          tccWarning={ctrl.tccWarning}
          tapFallbackReason={ctrl.tapFallbackReason}
          captureError={ctrl.captureError}
          onStartDetected={handleStartDetected}
          onDismissDetected={() => ctrl.detectedMeeting.set(null)}
          onDismissTcc={() => ctrl.tccWarning.set(false)}
          onDismissTapFallback={() => ctrl.tapFallbackReason.set(null)}
          onDismissError={() => ctrl.captureError.set(null)}
        />

        <MeetingCanvasBody
          title={ctrl.title}
          onTitleChange={(val) => ctrl.title.set(val)}
          onTitleBlur={() => void ctrl.handleSaveTitle()}
          durationSec={ctrl.durationSec}
          segmentCount={() => ctrl.segments().length}
          recording={ctrl.recording}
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
          onGenerateMinutes={() => void ctrl.handleGenerateMinutes()}
          onSaveAsPage={() => void ctrl.handleSaveAsPage()}
          onWriteToTable={() => void ctrl.handleWriteToTable()}
          onDistillToMemory={() => void ctrl.handleDistillToMemory()}
          onOpenPage={(pageId) => navigate("workspace", { pageId })}
          onOpenTables={() => navigate("tables")}
          onOpenMemory={() => navigate("memory")}
          onOpenTranscript={() => transcriptOpen.set(true)}
        />

        <MeetingDockBar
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
          onStart={handleStartRecording}
          onPause={() => void ctrl.handlePause()}
          onResume={() => void ctrl.handleResume()}
          onStop={() => void ctrl.handleStop()}
        />
      </View>

      {/* Layer 3: Collapsible Right Transcript Drawer */}
      <If when={transcriptOpen()}>
        <MeetingTranscriptDrawer
          segments={ctrl.segments}
          partialTranscript={ctrl.partialTranscript}
          renamingSpeaker={ctrl.renamingSpeaker}
          onAddManualSegment={ctrl.handleAddManualSegment}
          onRenameSpeaker={(fromLabel, toLabel) => void ctrl.handleRenameSpeaker(fromLabel, toLabel)}
          onExportTranscript={() => void ctrl.handleExportTranscript()}
          onClose={() => transcriptOpen.set(false)}
        />
      </If>
    </View>
  );
}
