/**
 * AudioSettingsPane — Clean Codync grouped rows for Native Audio Recording,
 * PIPL compliance hard-lock (`enableCrossMeetingVoiceprint: false`), Offline Spool,
 * and Watch Folders (with OS-resolved Tencent Meeting preset via `watchTencentPreset`).
 */
import { type JSX, signal, Storage, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeRecording, activeServerId, pushToast, recordingSeconds } from "../../lib/store";
import type {
  AudioDevice,
  AudioSpoolItem,
  AudioStatus,
  WatchFolderInfo,
  WatchFolderSyncMode,
} from "../../lib/types";
import {
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";
import { SettingsRowIconBadge } from "./SettingsPrimitives";
import { type SettingsOptionCardItem, SettingsOptionCards } from "./SettingsVisualCards";

const PREF_AUDIO_CONSENT_ACK = "fdbase.pref.audio.consentAcknowledged";
const PREF_AUDIO_CAPTURE_MODE = "fdbase.pref.audio.captureMode";
const PREF_AUDIO_CONSENT_MODE = "fdbase.pref.audio.consentMode";
const PREF_AUDIO_DEVICE_ID = "fdbase.pref.audio.selectedDeviceId";

const captureModeOptions = (): readonly ToneSegmentedItem<"mic" | "system_and_mic">[] => [
  { value: "mic", label: t("settings.audio.mode.mic") },
  { value: "system_and_mic", label: t("settings.audio.mode.system_and_mic") },
];

const consentModeOptions = (): readonly ToneSegmentedItem<"explicit_banner" | "announced">[] => [
  { value: "explicit_banner", label: t("settings.audio.disclosure.explicit_banner") },
  { value: "announced", label: t("settings.audio.disclosure.announced") },
];

const watchModeOptions = (): readonly SettingsOptionCardItem<WatchFolderSyncMode>[] => [
  { value: "audio_import", title: t("settings.audio.watchMode.audio_import"), icon: "mic", testID: "watch-mode-audio_import" },
  { value: "all_files", title: t("settings.audio.watchMode.all_files"), icon: "folder-input", testID: "watch-mode-all_files" },
];

/** Hard-locked PIPL recording payload builder (exported for compliance testing). */
export function buildPiplAudioStartRequest(opts: {
  mode: "mic" | "system_and_mic";
  consentMode: "explicit_banner" | "announced";
  deviceId?: string;
}): {
  mode: "mic" | "system_and_mic";
  consentMode: "explicit_banner" | "announced";
  enableCrossMeetingVoiceprint: false;
  deviceId?: string;
} {
  return {
    mode: opts.mode,
    consentMode: opts.consentMode,
    enableCrossMeetingVoiceprint: false,
    deviceId: opts.deviceId,
  };
}

/** Static preset metadata only (actual OS path is always queried from `nativeBridge.watchTencentPreset()`). */
export const TENCENT_MEETING_WATCH_PRESET = {
  syncMode: "audio_import" as const,
  preset: "tencent_meeting" as const,
};

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function getWatchDir(wf: WatchFolderInfo): string {
  return wf.localDir || wf.path || "";
}

function getWatchSyncMode(wf: WatchFolderInfo): WatchFolderSyncMode {
  return wf.syncMode || wf.mode || "audio_import";
}

export function AudioSettingsPane(): JSX.Element {
  const devices = signal<AudioDevice[]>([]);
  const selectedDeviceId = signal<string>("");
  const audioStatus = signal<AudioStatus>({
    recording: false,
    mode: null,
    consentMode: null,
    enableCrossMeetingVoiceprint: false,
    durationSec: 0,
    spoolPendingCount: 0,
  });
  const captureMode = signal<"mic" | "system_and_mic">("mic");
  const consentMode = signal<"explicit_banner" | "announced">("explicit_banner");
  const consentAcknowledged = signal<boolean>(false);
  const spoolItems = signal<AudioSpoolItem[]>([]);
  const spoolDeleteTarget = signal<AudioSpoolItem | null>(null);

  const watchFolders = signal<WatchFolderInfo[]>([]);
  const watchPath = signal("");
  const watchMode = signal<WatchFolderSyncMode>("audio_import");
  const watchDeleteTarget = signal<WatchFolderInfo | null>(null);
  const addingTencentPreset = signal(false);

  const persistPref = (key: string, val: string) => {
    void Storage.setItem(key, val).catch(() => undefined);
  };

  const restoreAudioPrefs = async () => {
    const [savedAck, savedCapture, savedConsent, savedDev] = await Promise.all([
      Storage.getItem(PREF_AUDIO_CONSENT_ACK).catch(() => null),
      Storage.getItem(PREF_AUDIO_CAPTURE_MODE).catch(() => null),
      Storage.getItem(PREF_AUDIO_CONSENT_MODE).catch(() => null),
      Storage.getItem(PREF_AUDIO_DEVICE_ID).catch(() => null),
    ]);
    if (savedAck === "1") consentAcknowledged.set(true);
    if (savedCapture === "mic" || savedCapture === "system_and_mic") {
      captureMode.set(savedCapture);
    }
    if (savedConsent === "explicit_banner" || savedConsent === "announced") {
      consentMode.set(savedConsent);
    }
    if (savedDev) {
      selectedDeviceId.set(savedDev);
    }
  };

  const loadAll = async () => {
    await restoreAudioPrefs();
    const [devs, st, spools, watches] = await Promise.all([
      nativeBridge.audioListDevices().catch(() => [] as AudioDevice[]),
      nativeBridge.audioStatus().catch(() => audioStatus()),
      nativeBridge.audioSpoolList(activeServerId()).catch(() => [] as AudioSpoolItem[]),
      nativeBridge.watchList().catch(() => [] as WatchFolderInfo[]),
    ]);
    devices.set(devs);
    const currentDev = selectedDeviceId();
    const validCurrent = devs.some((d) => d.id === currentDev);
    if ((!currentDev || !validCurrent) && devs.length > 0) {
      const def = devs.find((d) => d.isDefault) ?? devs[0];
      selectedDeviceId.set(def.id);
    }
    audioStatus.set(st);
    activeRecording.set(st.recording);
    recordingSeconds.set(st.durationSec);
    spoolItems.set(spools);
    watchFolders.set(watches);
  };

  void loadAll();

  const handleStartRecording = async () => {
    if (!consentAcknowledged()) {
      pushToast({ title: t("settings.audio.consentRequired"), severity: "warning" });
      return;
    }
    try {
      const req = buildPiplAudioStartRequest({
        mode: captureMode(),
        consentMode: consentMode(),
        deviceId: selectedDeviceId() || undefined,
      });
      const st = await nativeBridge.audioStart(req);
      audioStatus.set(st);
      activeRecording.set(st.recording);
    } catch (err) {
      pushToast({
        title: t("settings.audio.startFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleStopRecording = async () => {
    try {
      const st = await nativeBridge.audioStop();
      audioStatus.set(st);
      activeRecording.set(false);
      const spools = await nativeBridge.audioSpoolList(activeServerId()).catch(() => []);
      spoolItems.set(spools);
    } catch (err) {
      pushToast({
        title: t("settings.audio.stopFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handlePickWatchDir = async () => {
    try {
      const picked = await FileDialog.openFolder();
      if (picked) watchPath.set(picked);
    } catch {
      // ignore cancelled
    }
  };

  const handleAddWatch = async (custom?: {
    localDir: string;
    syncMode: WatchFolderSyncMode;
    remotePrefix?: string;
    preset?: string;
  }) => {
    const localDir = custom ? custom.localDir.trim() : watchPath().trim();
    const syncMode = custom ? custom.syncMode : watchMode();
    if (!localDir) return;
    try {
      const added = await nativeBridge.watchAdd({
        localDir,
        path: localDir,
        syncMode,
        mode: syncMode,
        serverId: activeServerId(),
        remotePrefix: custom?.remotePrefix,
        preset: custom?.preset,
      });
      animateAgentLayout(160);
      watchFolders.update((list) => [...list.filter((w) => w.id !== added.id), added]);
      if (!custom) watchPath.set("");
    } catch (err) {
      pushToast({
        title: t("settings.audio.watchAddFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleAddTencentPreset = async () => {
    addingTencentPreset.set(true);
    try {
      const preset = await nativeBridge.watchTencentPreset();
      await handleAddWatch({
        localDir: preset.localDir,
        syncMode: preset.syncMode || "audio_import",
        remotePrefix: preset.defaultRemotePrefix,
        preset: preset.id || TENCENT_MEETING_WATCH_PRESET.preset,
      });
    } catch (err) {
      pushToast({
        title: t("settings.audio.tencentPresetFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      addingTencentPreset.set(false);
    }
  };

  return (
    <View class="gap-5">
      <Text class="text-2xl font-semibold text-foreground">{t("settings.audio.title")}</Text>

      {/* Main Recording + PIPL Consent Group */}
      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
        {/* Crisp 1-line PIPL Consent Row */}
        <View
          testID="pipl-compliance-notice"
          class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-3"
        >
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="shield" />
            <Text class="text-base font-medium text-foreground">
              {t("settings.audio.consentBanner")}
            </Text>
          </View>
          <ToneSwitch
            checked={consentAcknowledged()}
            accessibilityLabel={t("settings.audio.consentA11y")}
            testID="pipl-consent-switch"
            onChange={(checked) => {
              consentAcknowledged.set(checked);
              persistPref(PREF_AUDIO_CONSENT_ACK, checked ? "1" : "0");
            }}
          />
        </View>

        {/* Input Device Row */}
        <View class="px-4 py-3 border-b border-border gap-2">
          <View class="flex-row items-center justify-between">
            <View class="flex-row items-center gap-2.5">
              <SettingsRowIconBadge name="mic" />
              <Text class="text-base font-medium text-foreground">{t("settings.audio.inputDevice")}</Text>
            </View>
            <ToneButton variant="ghost" size="sm" label={t("common.refresh")} onPress={() => void loadAll()} />
          </View>
          <View class="flex-row flex-wrap gap-1.5">
            <If
              when={devices().length > 0}
              else={<Text class="text-sm text-ink-tertiary">{t("settings.audio.systemDefaultDevice")}</Text>}
            >
              <Each of={devices()} key={(d) => d.id}>
                {(dev) => (
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    label={dev().name}
                    selected={selectedDeviceId() === dev().id}
                    onPress={() => {
                      selectedDeviceId.set(dev().id);
                      persistPref(PREF_AUDIO_DEVICE_ID, dev().id);
                    }}
                  />
                )}
              </Each>
            </If>
          </View>
        </View>

        {/* Capture Mode Row */}
        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2.5">
            <SettingsRowIconBadge name="sliders-horizontal" />
            <Text class="text-base font-medium text-foreground">{t("settings.audio.captureMode")}</Text>
          </View>
          <ToneSegmented
            items={captureModeOptions()}
            value={captureMode}
            accessibilityLabel={t("settings.audio.captureMode")}
            onChange={(mode) => {
              captureMode.set(mode);
              persistPref(PREF_AUDIO_CAPTURE_MODE, mode);
            }}
          />
        </View>

        {/* Consent Mode Row */}
        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2.5">
            <SettingsRowIconBadge name="bell" />
            <Text class="text-base font-medium text-foreground">{t("settings.audio.disclosureMethod")}</Text>
          </View>
          <ToneSegmented
            items={consentModeOptions()}
            value={consentMode}
            accessibilityLabel={t("settings.audio.disclosureMethod")}
            onChange={(mode) => {
              consentMode.set(mode);
              persistPref(PREF_AUDIO_CONSENT_MODE, mode);
            }}
          />
        </View>

        {/* Action Row */}
        <View class="min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2">
            <ToneBadge
              label={
                audioStatus().recording
                  ? t("settings.audio.recordingStatus", {
                      duration: formatDuration(recordingSeconds() || audioStatus().durationSec),
                    })
                  : t("settings.audio.notRecording")
              }
              tone={audioStatus().recording ? "danger" : "neutral"}
            />
          </View>
          <If
            when={audioStatus().recording}
            else={
              <ToneButton
                variant="primary"
                size="sm"
                label={t("settings.audio.start")}
                disabled={!consentAcknowledged()}
                testID="audio-start-btn"
                onPress={() => void handleStartRecording()}
              />
            }
          >
            <ToneButton
              variant="danger"
              size="sm"
              label={t("settings.audio.stop")}
              testID="audio-stop-btn"
              onPress={() => void handleStopRecording()}
            />
          </If>
        </View>
      </View>

      {/* Offline Spool Queue (only show items when present) */}
      <If when={spoolItems().length > 0}>
        <View class="gap-2">
          <Text class="text-sm font-medium text-ink-secondary px-1">{t("settings.audio.spoolQueue")}</Text>
          <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
            <Each of={spoolItems()} key={(item) => item.id}>
              {(item, idx) => (
                <View
                  class={`min-h-[48px] px-4 py-2.5 flex-row items-center justify-between gap-2 ${idx() < spoolItems().length - 1 ? "border-b border-border" : ""}`}
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-base font-mono text-foreground truncate">
                      {item().title || item().id}
                    </Text>
                    <Text class="text-xs text-ink-tertiary tabular-nums">
                      {formatBytes(item().sizeBytes)}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      label={t("common.retry")}
                      onPress={async () => {
                        await nativeBridge.audioSpoolRetry(item().serverId, item().id);
                        await loadAll();
                      }}
                    />
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("common.delete")}
                      onPress={() => spoolDeleteTarget.set(item())}
                    />
                  </View>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Watch Folders Group */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between px-1">
          <Text class="text-sm font-medium text-ink-secondary">{t("settings.audio.watchFolders")}</Text>
          <ToneButton
            variant="secondary"
            size="sm"
            label={t("settings.audio.addTencentPreset")}
            busy={addingTencentPreset()}
            testID="watch-tencent-preset-btn"
            onPress={() => void handleAddTencentPreset()}
          />
        </View>

        <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3">
          <View class="flex-row items-center gap-2.5">
            <SettingsRowIconBadge name="folder-input" />
            <Text class="text-base font-medium text-foreground">{t("settings.audio.watchModeLabel")}</Text>
          </View>
          <SettingsOptionCards
            items={watchModeOptions()}
            value={watchMode}
            compact={true}
            accessibilityLabel={t("settings.audio.watchModeLabel")}
            onChange={(mode) => watchMode.set(mode)}
          />

          <View class="flex-row items-end gap-1.5">
            <ToneInput
              value={watchPath()}
              placeholder="~/Documents/Recordings"
              testID="watch-dir-input"
              class="flex-1"
              onChange={(v) => watchPath.set(v)}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("common.select")}
              onPress={() => void handlePickWatchDir()}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("common.add")}
              testID="watch-add-btn"
              onPress={() => void handleAddWatch()}
            />
          </View>

          <If when={watchFolders().length > 0}>
            <View class="border-t border-border pt-2 gap-1.5">
              <Each of={watchFolders()} key={(w) => w.id}>
                {(wf) => {
                  const dir = () => getWatchDir(wf());
                  const syncMode = () => getWatchSyncMode(wf());
                  return (
                    <View class="py-1.5 flex-row items-center justify-between gap-2">
                      <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                        <Text class="text-base font-mono text-foreground truncate">{dir()}</Text>
                        <ToneBadge
                          label={
                            syncMode() === "audio_import"
                              ? t("settings.audio.watchMode.audio_import")
                              : t("settings.audio.watchMode.all_files")
                          }
                          tone="neutral"
                        />
                        <If when={wf().preset === "tencent_meeting"}>
                          <ToneBadge label={t("settings.audio.tencentMeeting")} tone="accent" />
                        </If>
                      </View>
                      <View class="flex-row items-center gap-2 shrink-0">
                        <ToneSwitch
                          size="sm"
                          checked={wf().enabled}
                          accessibilityLabel={t("settings.audio.toggleWatchA11y", { path: dir() })}
                          onChange={async (checked) => {
                            const updated = await nativeBridge.watchToggle(wf().id, checked);
                            watchFolders.update((list) =>
                              list.map((w) => (w.id === updated.id ? updated : w)),
                            );
                          }}
                        />
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          label={t("common.remove")}
                          onPress={() => watchDeleteTarget.set(wf())}
                        />
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </View>

      <ToneDialog
        open={Boolean(spoolDeleteTarget())}
        role="alertdialog"
        title={t("settings.audio.deleteSpoolTitle")}
        description={t("settings.audio.deleteSpoolDesc")}
        onClose={() => spoolDeleteTarget.set(null)}
        footer={
          <>
            <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => spoolDeleteTarget.set(null)} />
            <ToneButton
              variant="danger"
              label={t("settings.audio.confirmDelete")}
              onPress={async () => {
                const target = spoolDeleteTarget();
                spoolDeleteTarget.set(null);
                if (!target) return;
                await nativeBridge.audioSpoolDelete(target.serverId, target.id);
                animateAgentLayout(160);
                spoolItems.update((list) => list.filter((i) => i.id !== target.id));
              }}
            />
          </>
        }
      />

      <ToneDialog
        open={Boolean(watchDeleteTarget())}
        role="alertdialog"
        title={t("settings.audio.removeWatchTitle")}
        description={t("settings.audio.removeWatchDesc", {
          path: watchDeleteTarget() ? getWatchDir(watchDeleteTarget()!) : "",
        })}
        onClose={() => watchDeleteTarget.set(null)}
        footer={
          <>
            <ToneButton variant="ghost" label={t("common.cancel")} onPress={() => watchDeleteTarget.set(null)} />
            <ToneButton
              variant="danger"
              label={t("settings.audio.confirmRemove")}
              onPress={async () => {
                const target = watchDeleteTarget();
                watchDeleteTarget.set(null);
                if (!target) return;
                await nativeBridge.watchDelete(target.id);
                animateAgentLayout(160);
                watchFolders.update((list) => list.filter((w) => w.id !== target.id));
              }}
            />
          </>
        }
      />
    </View>
  );
}
