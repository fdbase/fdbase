import type { NativeBridge } from "./native";

export interface NativeAudioStartRequest {
  mode: "mic" | "system_and_mic";
  consentMode: "explicit_banner" | "announced" | "announced_notice" | "local_private";
  enableCrossMeetingVoiceprint: false;
  deviceId?: string;
  encodeFlac?: boolean;
  title?: string;
  spaceSlug?: string;
  serverId?: string;
  meetingId?: string;
  targetProcessBundleId?: string;
}

export function createSpeechDictationHeadlessDefaults(): Pick<
  NativeBridge,
  | "speechDictationStatus"
  | "speechDictationStart"
  | "speechDictationStop"
  | "speechDictationCancel"
> {
  return {
    speechDictationStatus: async () => ({
      available: false,
      active: false,
      generation: 0,
      backend: "headless_mock",
      locale: null,
      transcript: "",
      helperPath: null,
    }),
    speechDictationStart: async (opts) => ({
      available: false,
      active: false,
      generation: 1,
      backend: "headless_mock",
      locale: opts?.locale ?? null,
      transcript: "",
      helperPath: null,
    }),
    speechDictationStop: async () => ({
      available: false,
      active: false,
      generation: 1,
      backend: "headless_mock",
      locale: null,
      transcript: "",
      helperPath: null,
    }),
    speechDictationCancel: async () => ({
      available: false,
      active: false,
      generation: 2,
      backend: "headless_mock",
      locale: null,
      transcript: "",
      helperPath: null,
    }),
  };
}
