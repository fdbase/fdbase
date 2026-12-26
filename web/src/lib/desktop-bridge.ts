import type {
  DesktopAllowedRootsSnapshot,
  DesktopAppInfo,
  DesktopAudioMode,
  DesktopAuthResult,
  DesktopCompanionStatus,
  DesktopCompanionSyncResult,
  DesktopComputeNodeSnapshot,
  DesktopDeepLinkPayload,
  DesktopLocalCapabilities,
  DesktopLocalCapabilitiesPatch,
  DesktopLocalIntelligenceDiscoveryResult,
  DesktopLocalRunEvent,
  DesktopLocalRunStartInput,
  DesktopLocalRunStartResult,
  DesktopLocalRunSyncStatus,
  DesktopNodeBindingStatus,
  DesktopNodeCredentialsInput,
  DesktopPermissionResponseInput,
  DesktopRecordingLevelFrame,
  DesktopSelectAllowedRootResult,
  DesktopServerMeta,
  DesktopServerSummary,
  DesktopSpooledAudioEntry,
  DesktopTopChromeState,
} from "./desktop-bridge-types.ts";

export type * from "./desktop-bridge-types.ts";

type Unsub = () => void;

export interface DesktopCompanionSyncInput {
  targets?: readonly string[];
  patToken?: string;
  tokenId?: string;
}

export interface FDBaseDesktopBridge {
  getAppInfo: () => Promise<DesktopAppInfo>;
  getActiveServer: () => Promise<DesktopServerSummary | null>;
  getServerMeta?: () => Promise<DesktopServerMeta | null>;
  openServerLauncher: () => Promise<boolean | void>;
  showServerSwitcher?: () => Promise<boolean | void>;
  openDesktopPreferences?: () => Promise<boolean | void>;
  startOIDCLogin?: (slug: string) => Promise<DesktopAuthResult>;
  cancelOIDCLogin?: () => Promise<boolean | void>;
  redeemManualOidcCode?: (code: string) => Promise<DesktopAuthResult>;
  bindServerVfsToken?: (
    token: string,
  ) => Promise<{ ok: boolean; serverId?: string; hasToken?: boolean } | boolean>;
  discoverLocalIntelligence: () => Promise<DesktopLocalIntelligenceDiscoveryResult>;
  listAllowedRoots: () => Promise<DesktopAllowedRootsSnapshot>;
  selectAllowedRoot: () => Promise<DesktopSelectAllowedRootResult>;
  removeAllowedRoot: (dirPath: string) => Promise<DesktopAllowedRootsSnapshot>;
  getLocalCapabilities: () => Promise<DesktopLocalCapabilities>;
  setLocalCapabilities: (patch: DesktopLocalCapabilitiesPatch) => Promise<DesktopLocalCapabilities>;
  bindNodeCredentials: (input: DesktopNodeCredentialsInput) => Promise<DesktopNodeBindingStatus>;
  getNodeBindingStatus: () => Promise<DesktopNodeBindingStatus>;
  getComputeNodeStatus?: () => Promise<DesktopComputeNodeSnapshot>;
  setComputeNodeEnabled?: (enabled: boolean) => Promise<DesktopComputeNodeSnapshot>;
  onComputeNodeState?: (fn: (s: DesktopComputeNodeSnapshot) => void) => Unsub;
  startLocalRun: (input: DesktopLocalRunStartInput) => Promise<DesktopLocalRunStartResult>;
  steerLocalRun: (runId: string, prompt: string) => Promise<boolean | void>;
  cancelLocalRun: (runId: string, reason?: string) => Promise<boolean | void>;
  respondLocalPermission: (input: DesktopPermissionResponseInput) => Promise<boolean | void>;
  onLocalRunEvent: (fn: (e: DesktopLocalRunEvent) => void) => Unsub;
  onLocalRunSyncStatus?: (fn: (s: DesktopLocalRunSyncStatus) => void) => Unsub;
  getCompanionStatus: () => Promise<DesktopCompanionStatus>;
  syncCompanion: (input?: DesktopCompanionSyncInput) => Promise<DesktopCompanionSyncResult>;
  unsyncCompanion: (targets?: readonly string[]) => Promise<DesktopCompanionSyncResult>;
  openExternal: (url: string) => Promise<boolean>;
  cacheAndOpenFile?: (i: {
    url: string;
    filename: string;
    sha256?: string;
    revealOnly?: boolean;
  }) => Promise<{
    ok: boolean;
    localPath?: string;
    fromCache?: boolean;
    sizeBytes?: number;
    error?: string;
    errorCode?: string;
    rawDetail?: string;
  }>;
  getFileCacheStats?: () => Promise<{
    fileCount: number;
    totalBytes: number;
    maxBytes: number;
    cacheDir: string;
  }>;
  clearFileCache?: () => Promise<{ ok: boolean; clearedFiles: number; freedBytes: number }>;
  getAudioDevices?: () => Promise<readonly { id: string; name: string; kind: string }[]>;
  startNativeRecording?: (i?: {
    title?: string;
    spaceSlug?: string;
    deviceName?: string;
    captureMode?: DesktopAudioMode;
    encodeFlac?: boolean;
    consentMode?: string;
    targetProcessBundleId?: string;
  }) => Promise<{ active: boolean; sessionId?: string; tccPermissionSuspected: boolean }>;
  stopNativeRecording?: () => Promise<{
    sessionId: string;
    wavPath: string;
    flacPath?: string;
    durationMs: number;
    sizeBytes: number;
    tccPermissionSuspected: boolean;
  }>;
  listMeetingSessions?: () => Promise<{
    sessions: readonly unknown[];
    autoRecordStarted: boolean;
  }>;
  copyComplianceNotice?: (locale?: string) => Promise<{ ok: boolean; text?: string }>;
  onRecordingLevel?: (fn: (f: DesktopRecordingLevelFrame) => void) => Unsub;
  onAudioSegmentReady?: (fn: (s: unknown) => void) => Unsub;
  onMeetingDetected?: (fn: (m: unknown) => void) => Unsub;
  listSpooledAudio?: () => Promise<readonly DesktopSpooledAudioEntry[]>;
  retrySpooledAudio?: (
    id: string,
  ) => Promise<{ ok: boolean; id: string; meeting?: unknown; error?: string }>;
  deleteSpooledAudio?: (id: string) => Promise<boolean>;
  notifyNative?: (p: {
    title: string;
    body: string;
    routePath?: string;
    tag?: string;
    category?: string;
    force?: boolean;
  }) => Promise<boolean>;
  onDeepLink?: (fn: (l: DesktopDeepLinkPayload) => void) => Unsub;
  onTopChromeChange?: (fn: (s: DesktopTopChromeState) => void) => Unsub;
}

declare global {
  interface Window {
    fdbaseDesktop?: FDBaseDesktopBridge;
  }
}

export function getDesktopBridge(): FDBaseDesktopBridge | null {
  const b = typeof window !== "undefined" ? window.fdbaseDesktop : null;
  return b && typeof b === "object" ? b : null;
}

export function isFDBaseDesktop(): boolean {
  return getDesktopBridge() !== null;
}

export function hasDesktopMethod<K extends keyof FDBaseDesktopBridge>(name: K): boolean {
  const b = getDesktopBridge();
  return Boolean(b && typeof b[name] === "function");
}

export function isMacDesktop(p?: string): boolean {
  if (!isFDBaseDesktop()) return false;
  if (p) return p === "darwin";
  return (
    typeof navigator !== "undefined" &&
    /Mac|Darwin/i.test(navigator.platform || navigator.userAgent || "")
  );
}

export function needsMacTrafficLightInset(
  p?: string,
  top?: boolean | null,
  fs?: boolean | null,
): boolean {
  return isMacDesktop(p) && top !== true && fs !== true;
}

export function generateDesktopNodeSlug(h?: string, id?: string): string {
  const host = (h || "desktop")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20)
    .replace(/-+$/, "");
  const cid = (id || "").toLowerCase().replace(/[^a-f0-9]/g, "");
  const suf =
    cid.length >= 6
      ? cid.slice(0, 6)
      : Math.floor(Math.random() * 0xffffff)
          .toString(16)
          .padStart(6, "0");
  return `desk-${host || "node"}-${suf}`;
}

export function formatDesktopPathTail(p: string): string {
  const c = p.replace(/[\\/]+$/, "");
  const parts = c ? c.split(/[\\/]/).filter(Boolean) : [];
  return parts[parts.length - 1] ?? (c || p);
}

const MIRRORED_SSE = new Set(
  "text_delta,delta,thinking_delta,tool_start,tool_update,tool_end,assistant_start".split(","),
);

export function shouldSkipMirroredLocalSseEvent(
  loc: { runId: string; conversationId: string; settled: boolean } | null,
  cid: string,
  t: string,
  d: Record<string, unknown>,
): boolean {
  if (!loc || loc.settled || loc.conversationId !== cid || !MIRRORED_SSE.has(t)) return false;
  const r = typeof d.run_id === "string" ? d.run_id : typeof d.runId === "string" ? d.runId : "";
  return !r || r === loc.runId;
}
