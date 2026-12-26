import {
  type DesktopAudioMode,
  type FDBaseDesktopBridge,
  getDesktopBridge,
} from "../lib/desktop-bridge.ts";

export const IFRAME_RPC_DESKTOP_AUDIO_EVENT = "desktop_audio_event";

const DESKTOP_AUDIO_ALLOWLISTED_PLUGINS = new Set<string>([
  "workspace-meetings",
  "meetings",
  "mod-meetings",
]);

const VALID_AUDIO_CAPTURE_MODES = new Set<string>(["mic", "system_and_mic"]);
const VALID_AUDIO_CONSENT_MODES = new Set<string>([
  "explicit_banner",
  "announced_notice",
  "local_private",
]);
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const SPOOL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SPACE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Returns true ONLY for explicitly allowlisted same-origin meetings plugins.
 * All other plugins fail closed.
 */
export function isDesktopAudioBridgeAllowed(boundPluginSlug?: string | null): boolean {
  if (typeof boundPluginSlug !== "string") return false;
  return DESKTOP_AUDIO_ALLOWLISTED_PLUGINS.has(boundPluginSlug.trim());
}

export type DesktopAudioBridgeLike = Pick<
  FDBaseDesktopBridge,
  | "getAudioDevices"
  | "startNativeRecording"
  | "stopNativeRecording"
  | "listMeetingSessions"
  | "copyComplianceNotice"
  | "onRecordingLevel"
  | "onAudioSegmentReady"
  | "onMeetingDetected"
  | "listSpooledAudio"
  | "retrySpooledAudio"
  | "deleteSpooledAudio"
>;

export interface DesktopAudioChannelRegistry {
  subscribe(bridge: DesktopAudioBridgeLike): { subscribed: boolean; events: string[] };
  unsubscribe(): void;
  dispose(): void;
}

export function createDesktopAudioChannelRegistry(
  channelName: string,
  getPort: () => { postMessage(message: unknown): void } | null,
  isActive: () => boolean,
): DesktopAudioChannelRegistry {
  let unsubs: Array<() => void> = [];
  let subscribedEvents: string[] = [];

  const emit = (type: string, payload: unknown) => {
    if (!isActive()) return;
    const port = getPort();
    if (!port) return;
    try {
      port.postMessage({
        channel: channelName,
        version: 1,
        event: IFRAME_RPC_DESKTOP_AUDIO_EVENT,
        params: { type, payload },
      });
    } catch {
      // Ignore closed MessagePort errors
    }
  };

  const unsubscribe = () => {
    for (const fn of unsubs) {
      try {
        fn();
      } catch {
        // Ignore listener teardown errors
      }
    }
    unsubs = [];
    subscribedEvents = [];
  };

  return {
    subscribe(bridge: DesktopAudioBridgeLike) {
      if (unsubs.length > 0) {
        return { subscribed: true, events: [...subscribedEvents] };
      }
      const events: string[] = [];
      if (typeof bridge.onRecordingLevel === "function") {
        unsubs.push(bridge.onRecordingLevel((frame) => emit("recording_level", frame)));
        events.push("recording_level");
      }
      if (typeof bridge.onAudioSegmentReady === "function") {
        unsubs.push(bridge.onAudioSegmentReady((seg) => emit("audio_segment_ready", seg)));
        events.push("audio_segment_ready");
      }
      if (typeof bridge.onMeetingDetected === "function") {
        unsubs.push(bridge.onMeetingDetected((sess) => emit("meeting_detected", sess)));
        events.push("meeting_detected");
      }
      subscribedEvents = events;
      return { subscribed: events.length > 0, events: [...events] };
    },
    unsubscribe,
    dispose: unsubscribe,
  };
}

export interface DesktopAudioRpcContext {
  readonly boundPluginSlug?: string;
  readonly spaceSlug?: string;
  readonly allowDesktopAudioBridge?: boolean;
  readonly desktopAudioBridge?: DesktopAudioBridgeLike | null;
}

export interface DesktopAudioRpcReplyFn {
  (ok: boolean, result?: unknown, error?: string, errorMessage?: string): void;
}

export function isDesktopAudioRpcMethod(method: string): boolean {
  return method.startsWith("desktop_audio_");
}

/**
 * Handles scoped, capability- and allowlist-gated `desktop_audio_*` RPC methods strictly over a
 * bound per-mount `MessageChannel` port for the L2 meetings plugin.
 */
export function handleDesktopAudioRpcMethod(
  method: string,
  rawParams: unknown,
  ctx: DesktopAudioRpcContext,
  reply: DesktopAudioRpcReplyFn,
  controls?: {
    readonly allowApiProxy: boolean;
    readonly desktopAudio?: DesktopAudioChannelRegistry;
  },
): { readonly accepted: boolean; readonly reason?: string } {
  if (!controls?.allowApiProxy) {
    reply(
      false,
      undefined,
      "DESKTOP_AUDIO_PORT_REQUIRED",
      `${method} requires a bound MessageChannel port`,
    );
    return { accepted: false, reason: "desktop_audio_port_required" };
  }
  if (!ctx.allowDesktopAudioBridge || !isDesktopAudioBridgeAllowed(ctx.boundPluginSlug)) {
    reply(
      false,
      undefined,
      "DESKTOP_AUDIO_FORBIDDEN",
      "Desktop native audio bridge is restricted to allowlisted meetings plugins",
    );
    return { accepted: false, reason: "desktop_audio_forbidden" };
  }

  const bridge: DesktopAudioBridgeLike | null =
    ctx.desktopAudioBridge !== undefined ? ctx.desktopAudioBridge : getDesktopBridge();

  if (method === "desktop_audio_get_capabilities") {
    reply(true, {
      available: Boolean(bridge && typeof bridge.startNativeRecording === "function"),
      canRecord: Boolean(
        bridge &&
        typeof bridge.startNativeRecording === "function" &&
        typeof bridge.stopNativeRecording === "function",
      ),
      canListDevices: Boolean(bridge && typeof bridge.getAudioDevices === "function"),
      canListSessions: Boolean(bridge && typeof bridge.listMeetingSessions === "function"),
      canManageSpool: Boolean(bridge && typeof bridge.listSpooledAudio === "function"),
    });
    return { accepted: true };
  }

  if (!bridge) {
    reply(
      false,
      undefined,
      "DESKTOP_AUDIO_UNAVAILABLE",
      "FDBase Desktop native audio bridge is unavailable in this environment",
    );
    return { accepted: false, reason: "desktop_audio_unavailable" };
  }

  const params =
    rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : {};

  const dispatchAsync = (fn: () => Promise<unknown>, unavailableCode = "DESKTOP_AUDIO_FAILED") => {
    void Promise.resolve()
      .then(fn)
      .then(
        (res) => reply(true, res),
        () => {
          reply(false, undefined, unavailableCode, "Desktop audio request failed");
        },
      );
    return { accepted: true };
  };

  if (method === "desktop_audio_get_devices") {
    if (typeof bridge.getAudioDevices !== "function") {
      reply(false, undefined, "DESKTOP_AUDIO_UNAVAILABLE", "getAudioDevices is unavailable");
      return { accepted: false, reason: "desktop_audio_unavailable" };
    }
    return dispatchAsync(() => bridge.getAudioDevices!());
  }

  if (method === "desktop_audio_start_recording") {
    if (typeof bridge.startNativeRecording !== "function") {
      reply(false, undefined, "DESKTOP_AUDIO_UNAVAILABLE", "startNativeRecording is unavailable");
      return { accepted: false, reason: "desktop_audio_unavailable" };
    }
    if (
      params.enableCrossMeetingVoiceprint === true ||
      params.enable_cross_meeting_voiceprint === true
    ) {
      reply(
        false,
        undefined,
        "PIPL_VOICEPRINT_FORBIDDEN",
        "Cross-meeting voiceprint extraction is strictly forbidden by PIPL policy",
      );
      return { accepted: false, reason: "pipl_voiceprint_forbidden" };
    }
    const captureMode =
      typeof params.captureMode === "string" ? params.captureMode.trim() : undefined;
    if (captureMode !== undefined && !VALID_AUDIO_CAPTURE_MODES.has(captureMode)) {
      reply(false, undefined, "INVALID_PARAMS", "captureMode must be 'mic' or 'system_and_mic'");
      return { accepted: false, reason: "invalid_params" };
    }
    const consentMode =
      typeof params.consentMode === "string" ? params.consentMode.trim() : undefined;
    if (consentMode !== undefined && !VALID_AUDIO_CONSENT_MODES.has(consentMode)) {
      reply(false, undefined, "INVALID_PARAMS", "Invalid audio consentMode");
      return { accepted: false, reason: "invalid_params" };
    }
    const targetProcessBundleId =
      typeof params.targetProcessBundleId === "string" && params.targetProcessBundleId.trim()
        ? params.targetProcessBundleId.trim()
        : undefined;
    if (targetProcessBundleId && !BUNDLE_ID_RE.test(targetProcessBundleId)) {
      reply(false, undefined, "INVALID_PARAMS", "Invalid targetProcessBundleId");
      return { accepted: false, reason: "invalid_params" };
    }
    const requestedSpace =
      typeof params.spaceSlug === "string" ? params.spaceSlug.trim() : undefined;
    if (requestedSpace && !SPACE_SLUG_RE.test(requestedSpace)) {
      reply(false, undefined, "INVALID_SPACE", "Invalid spaceSlug");
      return { accepted: false, reason: "invalid_space" };
    }
    if (ctx.spaceSlug && requestedSpace && requestedSpace !== ctx.spaceSlug) {
      reply(
        false,
        undefined,
        "SPACE_SWITCH_FORBIDDEN",
        "Native recording must target the active host space",
      );
      return { accepted: false, reason: "space_switch_forbidden" };
    }
    const title = typeof params.title === "string" ? params.title.trim().slice(0, 200) : undefined;
    if (title && hasControlChar(title)) {
      reply(false, undefined, "INVALID_PARAMS", "title contains forbidden control characters");
      return { accepted: false, reason: "invalid_params" };
    }
    const deviceName =
      typeof params.deviceName === "string" ? params.deviceName.trim().slice(0, 200) : undefined;
    if (deviceName && hasControlChar(deviceName)) {
      reply(false, undefined, "INVALID_PARAMS", "deviceName contains forbidden control characters");
      return { accepted: false, reason: "invalid_params" };
    }
    const resolvedSpace = ctx.spaceSlug || requestedSpace;
    return dispatchAsync(() =>
      bridge.startNativeRecording!({
        ...(title ? { title } : {}),
        ...(resolvedSpace ? { spaceSlug: resolvedSpace } : {}),
        ...(deviceName ? { deviceName } : {}),
        ...(captureMode ? { captureMode: captureMode as DesktopAudioMode } : {}),
        ...(typeof params.encodeFlac === "boolean" ? { encodeFlac: params.encodeFlac } : {}),
        ...(consentMode ? { consentMode } : {}),
        ...(targetProcessBundleId ? { targetProcessBundleId } : {}),
      }),
    );
  }

  if (method === "desktop_audio_stop_recording") {
    if (typeof bridge.stopNativeRecording !== "function") {
      reply(false, undefined, "DESKTOP_AUDIO_UNAVAILABLE", "stopNativeRecording is unavailable");
      return { accepted: false, reason: "desktop_audio_unavailable" };
    }
    return dispatchAsync(() => bridge.stopNativeRecording!());
  }

  if (method === "desktop_audio_list_meeting_sessions") {
    if (typeof bridge.listMeetingSessions !== "function") {
      reply(false, undefined, "DESKTOP_AUDIO_UNAVAILABLE", "listMeetingSessions is unavailable");
      return { accepted: false, reason: "desktop_audio_unavailable" };
    }
    return dispatchAsync(() => bridge.listMeetingSessions!());
  }

  if (method === "desktop_audio_copy_compliance_notice") {
    if (typeof bridge.copyComplianceNotice !== "function") {
      reply(false, undefined, "DESKTOP_AUDIO_UNAVAILABLE", "copyComplianceNotice is unavailable");
      return { accepted: false, reason: "desktop_audio_unavailable" };
    }
    const locale =
      typeof params.locale === "string" && params.locale.trim()
        ? params.locale.trim().slice(0, 32)
        : undefined;
    return dispatchAsync(() => bridge.copyComplianceNotice!(locale));
  }

  if (method === "desktop_audio_list_spooled") {
    if (typeof bridge.listSpooledAudio !== "function") {
      reply(false, undefined, "DESKTOP_AUDIO_UNAVAILABLE", "listSpooledAudio is unavailable");
      return { accepted: false, reason: "desktop_audio_unavailable" };
    }
    return dispatchAsync(() => bridge.listSpooledAudio!());
  }

  if (method === "desktop_audio_retry_spooled" || method === "desktop_audio_delete_spooled") {
    const id = typeof params.id === "string" ? params.id.trim() : "";
    if (!id || !SPOOL_ID_RE.test(id)) {
      reply(false, undefined, "INVALID_PARAMS", "Valid spooled audio id is required");
      return { accepted: false, reason: "invalid_params" };
    }
    if (method === "desktop_audio_retry_spooled") {
      if (typeof bridge.retrySpooledAudio !== "function") {
        reply(false, undefined, "DESKTOP_AUDIO_UNAVAILABLE", "retrySpooledAudio is unavailable");
        return { accepted: false, reason: "desktop_audio_unavailable" };
      }
      return dispatchAsync(() => bridge.retrySpooledAudio!(id));
    }
    if (typeof bridge.deleteSpooledAudio !== "function") {
      reply(false, undefined, "DESKTOP_AUDIO_UNAVAILABLE", "deleteSpooledAudio is unavailable");
      return { accepted: false, reason: "desktop_audio_unavailable" };
    }
    return dispatchAsync(() => bridge.deleteSpooledAudio!(id));
  }

  if (method === "desktop_audio_subscribe") {
    if (!controls.desktopAudio) {
      reply(
        false,
        undefined,
        "DESKTOP_AUDIO_PORT_REQUIRED",
        "Audio subscription requires a bound port",
      );
      return { accepted: false, reason: "desktop_audio_port_required" };
    }
    reply(true, controls.desktopAudio.subscribe(bridge));
    return { accepted: true };
  }

  if (method === "desktop_audio_unsubscribe") {
    controls.desktopAudio?.unsubscribe();
    reply(true, { unsubscribed: true });
    return { accepted: true };
  }

  reply(false, undefined, "UNSUPPORTED_METHOD");
  return { accepted: false, reason: "unsupported_method" };
}
