/**
 * Shared audio preference persistence & device iconography helpers.
 * Bridges high-frequency meeting recording controls (`MeetingSettingsPopover`) with
 * low-frequency compliance & defaults in `Settings -> Audio` (`AudioSettingsPane`).
 */
import { linkedSignal, signal, Storage } from "nsh";
import type { AudioDevice } from "../../lib/types";
import type { ToneIconName } from "../../ui";
import type { CaptureMode, ConsentMode } from "./meetingsBridge";

export const PREF_AUDIO_CONSENT_ACK = "fdbase.pref.audio.consentAcknowledged";
export const PREF_AUDIO_CAPTURE_MODE = "fdbase.pref.audio.captureMode";
export const PREF_AUDIO_CONSENT_MODE = "fdbase.pref.audio.consentMode";
export const PREF_AUDIO_DEVICE_ID = "fdbase.pref.audio.selectedDeviceId";

export interface StoredAudioPrefs {
  consentAcknowledged: boolean | null;
  captureMode: CaptureMode | null;
  consentMode: ConsentMode | null;
  selectedDeviceId: string | null;
}

/** Reactive cross-view sync signals (remain `null` until loaded or explicitly changed). */
export const syncedCaptureMode = signal<CaptureMode | null>(null);
export const syncedConsentMode = signal<ConsentMode | null>(null);
export const syncedDeviceId = signal<string | null>(null);

function isCaptureMode(v: string | null): v is CaptureMode {
  return v === "mic" || v === "system_and_mic";
}

function isConsentMode(v: string | null): v is ConsentMode {
  return v === "explicit_banner" || v === "announced" || v === "local_private";
}

export async function loadStoredAudioPrefs(): Promise<StoredAudioPrefs> {
  const [savedAck, savedCapture, savedConsent, savedDev] = await Promise.all([
    Storage.getItem(PREF_AUDIO_CONSENT_ACK).catch(() => null),
    Storage.getItem(PREF_AUDIO_CAPTURE_MODE).catch(() => null),
    Storage.getItem(PREF_AUDIO_CONSENT_MODE).catch(() => null),
    Storage.getItem(PREF_AUDIO_DEVICE_ID).catch(() => null),
  ]);
  const captureMode = isCaptureMode(savedCapture) ? savedCapture : null;
  const consentMode = isConsentMode(savedConsent) ? savedConsent : null;
  const selectedDeviceId = savedDev && savedDev.trim().length > 0 ? savedDev : null;
  if (captureMode) syncedCaptureMode.set(captureMode);
  if (consentMode) syncedConsentMode.set(consentMode);
  if (selectedDeviceId) syncedDeviceId.set(selectedDeviceId);
  return {
    consentAcknowledged: savedAck === "1" ? true : savedAck === "0" ? false : null,
    captureMode,
    consentMode,
    selectedDeviceId,
  };
}

export function persistAudioCaptureMode(mode: CaptureMode): void {
  syncedCaptureMode.set(mode);
  void Storage.setItem(PREF_AUDIO_CAPTURE_MODE, mode).catch(() => undefined);
}

export function persistAudioConsentMode(mode: ConsentMode): void {
  syncedConsentMode.set(mode);
  void Storage.setItem(PREF_AUDIO_CONSENT_MODE, mode).catch(() => undefined);
}

export function persistAudioDeviceId(deviceId: string): void {
  syncedDeviceId.set(deviceId);
  void Storage.setItem(PREF_AUDIO_DEVICE_ID, deviceId).catch(() => undefined);
}

export function persistAudioConsentAck(ack: boolean): void {
  void Storage.setItem(PREF_AUDIO_CONSENT_ACK, ack ? "1" : "0").catch(() => undefined);
}

/** Creates reactive meeting audio preference signals synced with `Settings -> Audio`. */
export function createMeetingsAudioPrefs() {
  const captureMode = linkedSignal<CaptureMode>(() => syncedCaptureMode() ?? "system_and_mic");
  const consentMode = linkedSignal<ConsentMode>(() => syncedConsentMode() ?? "explicit_banner");
  const selectedDeviceId = linkedSignal<string>(() => syncedDeviceId() ?? "");

  return {
    captureMode,
    consentMode,
    selectedDeviceId,
    setCaptureMode(mode: CaptureMode): void {
      captureMode.set(mode);
      persistAudioCaptureMode(mode);
    },
    setConsentMode(mode: ConsentMode): void {
      consentMode.set(mode);
      persistAudioConsentMode(mode);
    },
    setSelectedDeviceId(deviceId: string): void {
      selectedDeviceId.set(deviceId);
      persistAudioDeviceId(deviceId);
    },
    applyStoredPrefs(prefs: StoredAudioPrefs | null, devList: readonly AudioDevice[]): void {
      if (prefs?.captureMode) captureMode.set(prefs.captureMode);
      if (prefs?.consentMode) consentMode.set(prefs.consentMode);
      if (prefs?.selectedDeviceId && devList.some((d) => d.id === prefs.selectedDeviceId)) {
        selectedDeviceId.set(prefs.selectedDeviceId);
      }
      if ((!selectedDeviceId() || !devList.some((d) => d.id === selectedDeviceId())) && devList.length > 0) {
        const defaultMic = devList.find((d) => d.isDefault && d.kind === "mic") ?? devList.find((d) => d.isDefault);
        if (defaultMic) selectedDeviceId.set(defaultMic.id);
      }
    },
  };
}

const HEADSET_PATTERN =
  /airpods|headphone|headset|earpods|buds|beats|bose|sony|jabra|shokz|bluetooth|耳机|耳麦/i;
const BUILTIN_PATTERN = /macbook|imac|mac studio|mac mini|built-in|internal|内建/i;

/** Picks a crisp semantic monochrome icon for each audio input device. */
export function resolveAudioDeviceIcon(dev: Pick<AudioDevice, "name" | "kind">): ToneIconName {
  if (dev.kind === "system_loopback" || dev.kind === "system") {
    return "volume-2";
  }
  if (HEADSET_PATTERN.test(dev.name)) {
    return "headphones";
  }
  if (BUILTIN_PATTERN.test(dev.name)) {
    return "laptop";
  }
  return "mic";
}

/** Strips redundant whitespace/parentheticals so device labels stay crisp. */
export function formatAudioDeviceName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

/** Resolves the active input device name and icon for compact trigger capsules. */
export function resolveSelectedDeviceSummary(
  devices: readonly AudioDevice[],
  selectedDeviceId: string,
  isZh: boolean,
): { name: string; icon: ToneIconName } {
  const matched =
    (selectedDeviceId ? devices.find((d) => d.id === selectedDeviceId) : undefined) ??
    devices.find((d) => d.isDefault && d.kind === "mic") ??
    devices.find((d) => d.isDefault) ??
    devices[0];
  if (!matched) {
    return {
      name: isZh ? "默认麦克风" : "Default Mic",
      icon: "mic",
    };
  }
  return {
    name: formatAudioDeviceName(matched.name),
    icon: resolveAudioDeviceIcon(matched),
  };
}
