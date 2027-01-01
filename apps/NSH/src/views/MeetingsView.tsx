/**
 * MeetingsView — Layered 3-pane desktop meetings workspace (Feishu Minutes + Granola + LeapCore):
 * 1. Left 264px collapsible `MeetingsSidebar` (recency-grouped roster, Nano Banana animated
 *    empty-state illustration, on-demand search, conditional offline/Local Spool footer tray)
 * 2. Center stage dynamically switches with GPU layout motion (`animateLayout`):
 *    - Idle / Empty Launcher (`MeetingsLauncherCanvas`): pure centered "开一场会" + 2 cards
 *      ("开始录音" & "导入会议") with zero detail chrome clutter.
 *    - Active / Selected Meeting: restrained `MeetingHeaderBar` + document-first
 *      `MeetingCanvasBody` + floating lifecycle `MeetingDockBar`.
 * 3. Right 348px collapsible `MeetingTranscriptDrawer` (inline speaker rename + live ASR stream).
 *
 * PIPL Compliance Redline: `enableCrossMeetingVoiceprint` is permanently hard-locked to `false`.
 */
import { effect, type JSX, signal, View } from "nsh";
import { activeRouteParams, navigate } from "../lib/store";
import { openMeetingInSidePane } from "../shell/sidepane";
import { animateLayout } from "../ui";
import { MeetingAlertsStrip } from "./meetings/MeetingAlertsStrip";
import { MeetingCanvasBody } from "./meetings/MeetingCanvasBody";
import { MeetingDockBar } from "./meetings/MeetingDockBar";
import { MeetingHeaderBar } from "./meetings/MeetingHeaderBar";
import { MeetingsLauncherCanvas } from "./meetings/MeetingsLauncherCanvas";
import { MeetingsSidebar } from "./meetings/MeetingsSidebar";
import { MeetingTranscriptDrawer } from "./meetings/MeetingTranscriptDrawer";
import { useMeetingsController } from "./meetings/useMeetingsController";

export function MeetingsView(): JSX.Element {
  const ctrl = useMeetingsController();
  const sidebarOpen = signal(true);
  const transcriptOpen = signal(false);
  const inSession = signal(false);

  // Pure Launcher empty state: user hasn't opened/started/imported a meeting yet.
  const isLauncherEmptyState = () =>
    !inSession() &&
    !ctrl.activeMeetingId() &&
    !ctrl.recording() &&
    ctrl.segments().length === 0 &&
    ctrl.minutes() === null &&
    !ctrl.partialTranscript().trim();

  // Honor external deep-link navigation (e.g. "Open in Meetings" from MeetingSidePane).
  let lastDeepLinkedId: string | null = null;
  effect(() => {
    const targetId = activeRouteParams()?.nodeId?.trim() || null;
    if (targetId && targetId !== lastDeepLinkedId && targetId !== ctrl.activeMeetingId()) {
      lastDeepLinkedId = targetId;
      void ctrl.handleSelectServerMeeting(targetId);
    }
  });

  const handleToggleSidebar = () => {
    animateLayout(200);
    sidebarOpen.update((v) => !v);
  };

  const handleToggleTranscript = () => {
    animateLayout(200);
    transcriptOpen.update((v) => !v);
  };

  const handleStartRecording = () => {
    animateLayout(200);
    inSession.set(true);
    transcriptOpen.set(true);
    void ctrl.handleStart();
  };

  const handleStartDetected = () => {
    animateLayout(200);
    inSession.set(true);
    transcriptOpen.set(true);
    void ctrl.handleStartFromDetectedMeeting();
  };

  const handleNewMeeting = () => {
    animateLayout(180);
    inSession.set(false);
    transcriptOpen.set(false);
    ctrl.handleNewMeeting();
  };

  const handleSelectMeeting = (id: string) => {
    animateLayout(180);
    inSession.set(true);
    void ctrl.handleSelectServerMeeting(id);
  };

  const handleImportMeeting = () => {
    animateLayout(180);
    void ctrl.handleImportMeeting();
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
          importing={ctrl.importing}
          spoolItems={ctrl.spoolItems}
          onSelectMeeting={handleSelectMeeting}
          onNewMeeting={handleNewMeeting}
          onImportMeeting={handleImportMeeting}
          onRefresh={() => void ctrl.loadServerMeetings()}
          onCollapseSidebar={handleToggleSidebar}
          onRetrySpool={(id) => void ctrl.handleRetrySpool(id)}
          onDeleteSpool={(id) => void ctrl.handleDeleteSpool(id)}
        />
      </If>

      {/* Layer 2: Center Stage — Pure Launcher Empty State OR Full Meeting Workspace */}
      <View class="flex-1 min-w-0 flex-col bg-background relative overflow-hidden">
        <If
          when={!isLauncherEmptyState()}
          else={
            <View class="flex-1 flex-col bg-background relative overflow-hidden">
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
              <MeetingsLauncherCanvas
                sidebarOpen={sidebarOpen}
                onToggleSidebar={handleToggleSidebar}
                busy={ctrl.busy}
                importing={ctrl.importing}
                captureMode={ctrl.captureMode}
                onCaptureModeChange={(mode) => ctrl.captureMode.set(mode)}
                consentMode={ctrl.consentMode}
                onConsentModeChange={(mode) => ctrl.consentMode.set(mode)}
                levelDb={ctrl.levelDb}
                devices={ctrl.devices}
                selectedDeviceId={ctrl.selectedDeviceId}
                onSelectDevice={(id) => ctrl.selectedDeviceId.set(id)}
                speechAvailable={ctrl.speechAvailable}
                speechEnabled={ctrl.speechEnabled}
                speechActive={ctrl.speechActive}
                speechBackend={ctrl.speechBackend}
                onToggleSpeech={(enabled) => ctrl.speechEnabled.set(enabled)}
                onStartRecording={handleStartRecording}
                onImportMeeting={handleImportMeeting}
              />
            </View>
          }
        >
          <View class="flex-1 flex-col bg-background relative overflow-hidden">
            <MeetingHeaderBar
              sidebarOpen={sidebarOpen}
              onToggleSidebar={handleToggleSidebar}
              transcriptOpen={transcriptOpen}
              onToggleTranscript={handleToggleTranscript}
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
              onDeleteMeeting={() => {
                animateLayout(180);
                inSession.set(false);
                transcriptOpen.set(false);
                void ctrl.handleDeleteCurrentMeeting();
              }}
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
              onOpenTranscript={() => {
                animateLayout(200);
                transcriptOpen.set(true);
              }}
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
        </If>
      </View>

      {/* Layer 3: Collapsible Right Transcript Drawer (only in active/detail view) */}
      <If when={!isLauncherEmptyState() && transcriptOpen()}>
        <MeetingTranscriptDrawer
          segments={ctrl.segments}
          partialTranscript={ctrl.partialTranscript}
          renamingSpeaker={ctrl.renamingSpeaker}
          onAddManualSegment={ctrl.handleAddManualSegment}
          onRenameSpeaker={(fromLabel, toLabel) => void ctrl.handleRenameSpeaker(fromLabel, toLabel)}
          onExportTranscript={() => void ctrl.handleExportTranscript()}
          onClose={() => {
            animateLayout(200);
            transcriptOpen.set(false);
          }}
        />
      </If>
    </View>
  );
}
