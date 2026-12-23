type Unsub = () => void;

export interface DesktopAppInfo {
  version: string;
  platform: string;
  arch: string;
  shellMode?: string;
  hostname?: string;
  deviceId?: string;
  serverId?: string | null;
  serverAlias?: string | null;
  serverOrigin?: string | null;
  trustLevel?: string;
  hasTopChrome?: boolean;
  isFullScreen?: boolean;
}

export interface DesktopServerMeta {
  serverId: string;
  serverOrigin: string;
  serverAlias: string;
  envColor?: string;
  trustLevel: string;
  hasPinnedCert: boolean;
}

export interface DesktopServerSummary {
  id: string;
  name: string;
  alias?: string;
  url: string;
  envColor?: string;
  trustLevel?: string;
  hasToken?: boolean;
  brandName?: string;
  serverVersion?: string;
  lastCheckedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface DesktopLocalCapabilities {
  localFiles: boolean;
  browserAutomation: boolean;
  localCliAgents: boolean;
  localModelBridge: boolean;
}

export type DesktopLocalCapabilitiesPatch = Partial<DesktopLocalCapabilities>;

export interface DesktopAllowedRootsSnapshot {
  allowedRoots: readonly string[];
  count: number;
  failClosed: boolean;
}

export interface DesktopSelectAllowedRootResult {
  canceled: boolean;
  selectedPath?: string;
  snapshot: DesktopAllowedRootsSnapshot;
}

export interface DesktopDiscoveredCliAgent {
  id: string;
  display_name: string;
  binary: string;
  available: boolean;
  version?: string;
  protocol: string;
  auth_ready: boolean;
  capabilities: readonly string[];
}

export interface DesktopDiscoveredLocalModelServer {
  engine: string;
  base_url: string;
  probe_url?: string;
  protocol: string;
  status: string;
  latency_ms?: number;
  models: readonly string[];
}

export interface DesktopLocalIntelligenceDiscoveryResult {
  discovered_at: string;
  installed_agents: readonly DesktopDiscoveredCliAgent[];
  cli_agents: readonly DesktopDiscoveredCliAgent[];
  local_models: readonly DesktopDiscoveredLocalModelServer[];
}

export interface DesktopNodeCredentialsInput {
  slug: string;
  nodeToken: string;
}

export interface DesktopNodeBindingStatus {
  bound: boolean;
  serverId: string | null;
  nodeSlug?: string;
  slug?: string;
  wsState?: string;
}

export interface DesktopComputeNodeSnapshot {
  state: string;
  enabled: boolean;
  slug?: string;
  status?: string;
  maxSlots?: number;
  activeSlots?: number;
  lastError?: string;
}

export interface DesktopLocalRunStartInput {
  runId: string;
  conversationId?: string;
  engine: string;
  prompt: string;
  cwd?: string;
  billingMode?: "byos_local" | "byok" | "api";
  allowPersonalCliOptIn?: boolean;
  leaseEpoch?: number;
  externalMessageId?: string;
  timeoutMs?: number;
  args?: readonly string[];
}

export interface DesktopLocalRunStartResult {
  runId: string;
  engine?: string;
  cwd?: string;
  started?: boolean;
  externalSessionId?: string;
}

export type DesktopLocalRunEventKind = string;

export interface DesktopLocalRunEvent {
  runId: string;
  seq?: number;
  kind?: string;
  type?: string;
  timestamp?: string;
  text?: string;
  delta?: string;
  content?: string;
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  output?: unknown;
  isError?: boolean;
  requestId?: string;
  permissionTitle?: string;
  permissionDetail?: string;
  nonce?: string;
  permissionNonce?: string;
  externalSessionId?: string;
  error?: string;
  payload?: unknown;
}

export type DesktopPermissionDecision = "allow" | "allow_once" | "allow_always" | "deny";

export interface DesktopPermissionResponseInput {
  runId: string;
  requestId: string;
  decision: DesktopPermissionDecision;
  nonce?: string;
  reason?: string;
}

export interface DesktopLocalRunSyncStatus {
  runId: string;
  conversationId?: string;
  status: string;
  error?: string;
}

export interface DesktopAuthResult {
  ok: boolean;
  error?: string;
}

export interface DesktopCompanionTargetStatus {
  id: string;
  displayName?: string;
  name?: string;
  detected?: boolean;
  synced: boolean;
  configPath?: string;
  serverUrl?: string;
  hasBackup?: boolean;
  error?: string;
}

export interface DesktopCompanionStatus {
  activeServerUrl: string | null;
  activeServerName: string | null;
  targets: readonly DesktopCompanionTargetStatus[];
}

export interface DesktopCompanionSyncInput {
  targets?: readonly string[];
  patToken?: string;
  tokenId?: string;
}

export interface DesktopCompanionSyncResult {
  ok: boolean;
  targets: readonly DesktopCompanionTargetStatus[];
  errors?: readonly string[];
}

export interface DesktopDeepLinkPayload {
  raw?: string;
  routePath?: string;
  uri?: string;
}

type AudioMode = "mic" | "system_and_mic";

export interface DesktopRecordingLevelFrame {
  sessionId: string;
  rmsLinear: number;
  rmsDbfs: number;
  peakLinear: number;
  speechDetected: boolean;
  tccPermissionSuspected: boolean;
}

export interface DesktopSpooledAudioEntry {
  id: string;
  serverId: string;
  title: string;
  spaceSlug?: string;
  mimeType: string;
  filename: string;
  sizeBytes: number;
  durationMs?: number;
  captureMode: AudioMode;
  createdAt: string;
}

export interface FDBaseDesktopBridge {
  getAppInfo: () => Promise<DesktopAppInfo>;
  getActiveServer: () => Promise<DesktopServerSummary | null>;
  getServerMeta?: () => Promise<DesktopServerMeta | null>;
  openServerLauncher: () => Promise<boolean | void>;
  showServerSwitcher?: () => Promise<boolean | void>;
  openDesktopPreferences?: () => Promise<boolean | void>;
  startOIDCLogin?: (slug: string) => Promise<DesktopAuthResult>;
  redeemManualOidcCode?: (code: string) => Promise<DesktopAuthResult>;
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
    captureMode?: AudioMode;
    encodeFlac?: boolean;
  }) => Promise<{ active: boolean; sessionId?: string; tccPermissionSuspected: boolean }>;
  stopNativeRecording?: () => Promise<{
    sessionId: string;
    wavPath: string;
    flacPath?: string;
    durationMs: number;
    sizeBytes: number;
    tccPermissionSuspected: boolean;
  }>;
  onRecordingLevel?: (fn: (f: DesktopRecordingLevelFrame) => void) => Unsub;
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
  onTopChromeChange?: (fn: (s: { hasTopChrome: boolean; isFullScreen: boolean }) => void) => Unsub;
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
