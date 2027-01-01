/**
 * Native EdgeEvent fan-out bus and `/api/v1/events/stream` system SSE stream lifecycle.
 */
import { batch, Storage } from "nsh";
import { apiClient } from "../api";
import { t } from "../i18n";
import { nativeBridge } from "../native";
import type { EdgeEventEnvelope } from "../types";
import {
  activeServer,
  activeServerId,
  activeSpaceId,
  authToken,
  bootError,
  bootState,
  currentUser,
  localServerStatus,
  servers,
  spaces,
  updateLocalServerOrigin,
} from "./authServer";
import { dispatchBotStreamEvent, parseBotSystemEvent } from "./botEvents";
import {
  clearReconnectBannerTimer,
  sseConnectionState,
  updateConnectionState,
} from "./connection";
import { computeNodeState, triggerDataRefresh } from "./navigation";
import {
  clearApprovalNotification,
  emitOsNotificationRequest,
  notifications,
  pushNotification,
  recordConversationActivity,
  syncPendingApprovals,
} from "./notification";
import {
  activeRecording,
  recordingSeconds,
  registerActiveLocalRun,
  setLocalRunProgress,
  unregisterActiveLocalRun,
} from "./theme";
import { pushToast } from "./toast";
import { PREF_SPACE } from "./types";

type EdgeListener = (ev: EdgeEventEnvelope) => void;
const edgeSubscribers = new Map<string, Set<EdgeListener>>();

let stopSystemSse: ((() => void) & { reconnectNow?: () => void }) | null = null;
let resyncInFlight: Promise<void> | null = null;
let onOidcAuthHydrate: (() => Promise<void>) | null = null;

/** Registers the bootstrap hydration callback invoked after OIDC login completes. */
export function registerOidcAuthHydrateHandler(handler: () => Promise<void>): void {
  onOidcAuthHydrate = handler;
}

export function stopSystemEventStream(): void {
  if (stopSystemSse) {
    stopSystemSse();
    stopSystemSse = null;
  }
}

export function reconnectSystemEventsNow(): void {
  if (stopSystemSse?.reconnectNow) {
    stopSystemSse.reconnectNow();
    return;
  }
  const spaceId = activeSpaceId();
  if (authToken() && spaceId) {
    restartSystemEventStream(spaceId);
  }
}

/**
 * Performs a seamless background full resync after `resync_required`.
 * Preserves existing UI state while fetching and swaps atomically via `batch()` once ready,
 * without tearing down the already-connected SSE stream.
 */
export async function resyncBootstrapInBackground(spaceId: string): Promise<void> {
  if (!authToken()) return;
  if (resyncInFlight) return resyncInFlight;
  const task = (async () => {
    try {
      const [boot, savedSpaceId] = await Promise.all([
        apiClient.getBootstrap(),
        Storage.getItem(PREF_SPACE).catch(() => null),
      ]);
      batch(() => {
        currentUser.set(boot.user);
        if (boot.spaces.length > 0) {
          spaces.set(boot.spaces);
          const currentId = activeSpaceId();
          const nextSpaceId = boot.spaces.some((sp) => sp.id === currentId)
            ? currentId
            : savedSpaceId && boot.spaces.some((sp) => sp.id === savedSpaceId)
              ? savedSpaceId
              : boot.default_space_id ?? boot.spaces[0].id;
          if (nextSpaceId !== currentId) {
            activeSpaceId.set(nextSpaceId);
          }
        }
        bootError.set(null);
      });
      await syncPendingApprovals(activeSpaceId() || spaceId);
      triggerDataRefresh();
    } catch {
      // Keep existing rendered state intact on transient resync failure.
    }
  })();
  resyncInFlight = task;
  try {
    await task;
  } finally {
    if (resyncInFlight === task) {
      resyncInFlight = null;
    }
  }
}

export function restartSystemEventStream(spaceId: string): void {
  stopSystemEventStream();
  sseConnectionState.set("connecting");
  clearReconnectBannerTimer();
  if (!authToken() || !spaceId) return;
  stopSystemSse = apiClient.subscribeSystemEvents(
    spaceId,
    (ev) => {
      const botEv = parseBotSystemEvent(ev);
      if (botEv) {
        dispatchBotStreamEvent(botEv);
        return;
      }
      if (ev.type === "approval_created") {
        const approvalId = String(ev.payload?.approval_id ?? ev.payload?.id ?? "");
        const convId = ev.payload?.conversation_id ? String(ev.payload.conversation_id) : undefined;
        const title = String(ev.payload?.title ?? t("common.pendingApproval"));
        const body = String(ev.payload?.summary ?? "");
        const inAppId = pushNotification({
          approvalId: approvalId || undefined,
          title,
          body,
          severity: "needs-you",
          category: "approvals",
          route: "agent",
          params: convId ? { conversationId: convId } : {},
        });
        emitOsNotificationRequest({
          kind: "approval",
          requestId: approvalId || undefined,
          approvalId: approvalId || undefined,
          conversationId: convId,
          inAppNotificationId: inAppId ?? undefined,
          title,
          body,
          route: "agent",
          params: convId ? { conversationId: convId } : {},
        });
      } else if (ev.type === "approval_decided") {
        const approvalId = String(ev.payload?.approval_id ?? ev.payload?.id ?? "");
        if (approvalId) {
          clearApprovalNotification(approvalId);
        } else {
          void syncPendingApprovals(spaceId);
        }
      }
      if (
        ev.type === "approval_created" ||
        ev.type === "approval_decided" ||
        ev.type === "conversation_updated"
      ) {
        triggerDataRefresh();
      }
    },
    () => {
      void resyncBootstrapInBackground(spaceId);
    },
    {
      onConnectionStateChange: (state) => {
        sseConnectionState.set(state);
      },
      onStateChange: (st) => updateConnectionState(st),
    },
  );
}

export function subscribeEdgeEvent(eventType: string, listener: EdgeListener): () => void {
  let set = edgeSubscribers.get(eventType);
  if (!set) {
    set = new Set();
    edgeSubscribers.set(eventType, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

function handleCoreEdgeEvent(ev: EdgeEventEnvelope): void {
  const payload = ev.payload ?? {};
  switch (ev.event_type) {
    case "audio.status": {
      const rec = Boolean(payload.recording);
      activeRecording.set(rec);
      if (typeof payload.durationSec === "number") {
        recordingSeconds.set(payload.durationSec);
      }
      break;
    }
    case "permission.requested": {
      const rawReqId = payload.requestId ? String(payload.requestId) : undefined;
      const reqId = rawReqId ? `local-perm:${rawReqId}` : undefined;
      const convId =
        typeof payload.conversationId === "string"
          ? payload.conversationId
          : typeof payload.threadId === "string"
            ? payload.threadId
            : undefined;
      const title = String(payload.title ?? t("common.agentPermissionRequest"));
      const body = String(payload.tool_name ?? payload.toolName ?? "");
      const inAppId = pushNotification({
        approvalId: reqId,
        title,
        body,
        severity: "needs-you",
        category: "approvals",
        route: "agent",
        params: convId ? { conversationId: convId } : {},
      });
      emitOsNotificationRequest({
        kind: "approval",
        requestId: rawReqId ?? reqId,
        approvalId: reqId,
        conversationId: convId,
        inAppNotificationId: inAppId ?? undefined,
        title,
        body,
        route: "agent",
        params: convId ? { conversationId: convId } : {},
      });
      break;
    }
    case "run.started": {
      const runId = typeof payload.runId === "string" ? payload.runId : typeof payload.run_id === "string" ? payload.run_id : "";
      if (runId) registerActiveLocalRun(runId);
      break;
    }
    case "run.progress": {
      const pct = typeof payload.progress === "number" ? payload.progress : null;
      if (pct !== null && Number.isFinite(pct)) {
        setLocalRunProgress(pct);
      }
      break;
    }
    case "run.completed":
    case "run.finished":
    case "run.failed":
    case "run.cancelled":
    case "run.stopped": {
      const runId = typeof payload.runId === "string" ? payload.runId : typeof payload.run_id === "string" ? payload.run_id : "";
      if (runId) unregisterActiveLocalRun(runId);
      const convId =
        typeof payload.conversationId === "string"
          ? payload.conversationId
          : typeof payload.threadId === "string"
            ? payload.threadId
            : "";
      if (convId && (ev.event_type === "run.completed" || ev.event_type === "run.finished" || ev.event_type === "run.failed")) {
        recordConversationActivity({
          conversationId: convId,
          title: typeof payload.title === "string" ? payload.title : t("common.unnamedConversation"),
          body: typeof payload.error === "string" ? payload.error : undefined,
          severity: ev.event_type === "run.failed" ? "failed" : "unread",
          route: "agent",
        });
      }
      break;
    }
    case "oidc_auth_result": {
      const ok = Boolean(payload.ok);
      const serverId = typeof payload.serverId === "string" ? payload.serverId : activeServerId();
      if (ok && serverId) {
        void (async () => {
          try {
            const [secret, srvList] = await Promise.all([
              nativeBridge.vaultGetSecret(`server:${serverId}:token`),
              nativeBridge.serversList().catch(() => servers()),
            ]);
            if (srvList.length > 0) {
              const hasLocal = srvList.some((s) => s.id === "local" || s.isLocal);
              servers.set(
                hasLocal
                  ? srvList.map((s) => (s.id === serverId ? { ...s, hasToken: true } : s))
                  : [
                      {
                        id: "local",
                        name: "",
                        origin: localServerStatus().url ?? "http://127.0.0.1:8787",
                        isLocal: true,
                        hasToken: true,
                        allowLocalCli: true,
                        allowLocalLlm: true,
                        allowComputeNode: true,
                      },
                      ...srvList.map((s) => (s.id === serverId ? { ...s, hasToken: true } : s)),
                    ],
              );
            }
            activeServerId.set(serverId);
            if (secret) {
              authToken.set(secret);
              bootError.set(null);
              if (onOidcAuthHydrate) {
                await onOidcAuthHydrate();
              }
              pushToast({ title: t("onboarding.oidcSuccess"), severity: "success" });
            } else {
              bootError.set(t("onboarding.oidcFailed"));
              pushToast({ title: t("onboarding.oidcFailed"), severity: "danger" });
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            bootError.set(msg);
            pushToast({
              title: t("onboarding.oidcFailed"),
              description: msg,
              severity: "danger",
            });
          }
        })();
      } else {
        const detail =
          (typeof payload.rawDetail === "string" && payload.rawDetail) ||
          (typeof payload.errorCode === "string" && payload.errorCode) ||
          undefined;
        bootError.set(detail ?? t("onboarding.oidcFailed"));
        pushToast({
          title: t("onboarding.oidcFailed"),
          description: detail,
          severity: "warning",
        });
      }
      break;
    }
    case "meeting_detected": {
      // PIPL compliance: NEVER auto-start recording; surface a non-intrusive notification prompt only.
      const hasUnreadMeeting = notifications().some(
        (n) => !n.read && n.category === "meetings",
      );
      if (!hasUnreadMeeting) {
        const appName =
          typeof payload.appName === "string" && payload.appName
            ? payload.appName
            : typeof payload.title === "string" && payload.title
              ? payload.title
              : "";
        pushNotification({
          title: appName
            ? `${t("notif.meetingDetectedTitle")} · ${appName}`
            : t("notif.meetingDetectedTitle"),
          body: t("notif.meetingDetectedBody"),
          severity: "unread",
          category: "meetings",
          route: "settings",
          params: { settingsSection: "audio" },
        });
      }
      break;
    }
    case "local_server_state": {
      const prev = localServerStatus();
      const phase =
        payload.phase === "stopped" ||
        payload.phase === "starting" ||
        payload.phase === "running" ||
        payload.phase === "error"
          ? payload.phase
          : prev.phase;
      const url =
        typeof payload.url === "string"
          ? payload.url
          : typeof payload.baseUrl === "string"
            ? payload.baseUrl
            : payload.url === null
              ? null
              : prev.url;
      const errMsg =
        typeof payload.error === "string"
          ? payload.error
          : payload.error === null
            ? null
            : prev.error;
      localServerStatus.set({
        ...prev,
        phase,
        url,
        baseUrl: typeof payload.baseUrl === "string" ? payload.baseUrl : url,
        dataDir: typeof payload.dataDir === "string" ? payload.dataDir : prev.dataDir,
        pgBinDir:
          typeof payload.pgBinDir === "string" || payload.pgBinDir === null
            ? (payload.pgBinDir as string | null)
            : prev.pgBinDir,
        bundledAvailable:
          typeof payload.bundledAvailable === "boolean"
            ? payload.bundledAvailable
            : prev.bundledAvailable,
        error: errMsg,
      });
      if (phase === "running" && url) {
        updateLocalServerOrigin(url);
      } else if (phase === "error" && activeServer()?.isLocal) {
        bootError.set(errMsg ?? t("onboarding.localFailedTitle"));
        if (!authToken()) {
          bootState.set("local_failed");
        }
      }
      break;
    }
    case "compute_node_state": {
      const prev = computeNodeState();
      const caps = Array.isArray(payload.capabilities)
        ? (payload.capabilities as string[])
        : prev?.capabilities ?? [];
      const wsState = typeof payload.wsState === "string" ? payload.wsState : prev?.wsState;
      computeNodeState.set({
        bound: typeof payload.bound === "boolean" ? payload.bound : (prev?.bound ?? false),
        enabled: typeof payload.enabled === "boolean" ? payload.enabled : (prev?.enabled ?? false),
        connected:
          typeof payload.connected === "boolean"
            ? payload.connected
            : wsState === "connected"
              ? true
              : (prev?.connected ?? false),
        wsState,
        nodeSlug:
          typeof payload.nodeSlug === "string" || payload.nodeSlug === null
            ? (payload.nodeSlug as string | null)
            : prev?.nodeSlug,
        serverId:
          typeof payload.serverId === "string" || payload.serverId === null
            ? (payload.serverId as string | null)
            : prev?.serverId,
        capabilities: caps,
        activeJobs:
          typeof payload.activeJobs === "number"
            ? payload.activeJobs
            : typeof payload.activeSlots === "number"
              ? payload.activeSlots
              : (prev?.activeJobs ?? 0),
      });
      break;
    }
    default:
      break;
  }
}

export function dispatchEdgeEvent(ev: EdgeEventEnvelope): void {
  handleCoreEdgeEvent(ev);
  const exact = edgeSubscribers.get(ev.event_type);
  if (exact) {
    for (const fn of exact) fn(ev);
  }
  const wildcard = edgeSubscribers.get("*");
  if (wildcard) {
    for (const fn of wildcard) fn(ev);
  }
}
