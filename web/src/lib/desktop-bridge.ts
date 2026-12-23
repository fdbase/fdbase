export interface DesktopAppInfo {
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly shellMode?: string;
  readonly hostname?: string;
  readonly deviceId?: string;
  readonly serverId?: string | null;
  readonly serverAlias?: string | null;
  readonly serverOrigin?: string | null;
  readonly trustLevel?: "standard" | "trusted" | string;
  readonly hasTopChrome?: boolean;
  readonly isFullScreen?: boolean;
}

export interface DesktopServerMeta {
  readonly serverId: string;
  readonly serverOrigin: string;
  readonly serverAlias: string;
  readonly envColor?: "prod" | "personal" | "dev" | string;
  readonly trustLevel: "standard" | "trusted" | string;
  readonly hasPinnedCert: boolean;
}

export interface DesktopServerSummary {
  readonly id: string;
  readonly name: string;
  readonly alias?: string;
  readonly url: string;
  readonly envColor?: "prod" | "personal" | "dev" | string;
  readonly trustLevel?: "standard" | "trusted" | string;
  readonly hasToken?: boolean;
  readonly brandName?: string;
  readonly serverVersion?: string;
  readonly lastCheckedAt?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface DesktopLocalCapabilities {
  readonly localFiles: boolean;
  readonly browserAutomation: boolean;
  readonly localCliAgents: boolean;
  readonly localModelBridge: boolean;
}

export type DesktopLocalCapabilitiesPatch = Partial<DesktopLocalCapabilities>;

export interface DesktopAllowedRootsSnapshot {
  readonly allowedRoots: readonly string[];
  readonly count: number;
  readonly failClosed: boolean;
}

export interface DesktopSelectAllowedRootResult {
  readonly canceled: boolean;
  readonly selectedPath?: string;
  readonly snapshot: DesktopAllowedRootsSnapshot;
}

export interface DesktopDiscoveredCliAgent {
  readonly id: string;
  readonly display_name: string;
  readonly binary: string;
  readonly available: boolean;
  readonly version?: string;
  readonly protocol: string;
  readonly auth_ready: boolean;
  readonly capabilities: readonly string[];
}

export interface DesktopDiscoveredLocalModelServer {
  readonly engine: string;
  readonly base_url: string;
  readonly probe_url?: string;
  readonly protocol: string;
  readonly status: "online" | "unreachable" | string;
  readonly latency_ms?: number;
  readonly models: readonly string[];
}

export interface DesktopLocalIntelligenceDiscoveryResult {
  readonly discovered_at: string;
  readonly installed_agents: readonly DesktopDiscoveredCliAgent[];
  readonly cli_agents: readonly DesktopDiscoveredCliAgent[];
  readonly local_models: readonly DesktopDiscoveredLocalModelServer[];
}

export interface DesktopNodeCredentialsInput {
  readonly slug: string;
  readonly nodeToken: string;
}

export interface DesktopNodeBindingStatus {
  readonly bound: boolean;
  readonly serverId: string | null;
  readonly nodeSlug?: string;
  readonly slug?: string;
  readonly wsState?: "disconnected" | "connecting" | "connected" | "backoff" | "closing" | string;
}

export interface DesktopComputeNodeSnapshot {
  readonly state: "stopped" | "starting" | "running" | "backoff" | "stopping" | string;
  readonly enabled: boolean;
  readonly slug?: string;
  readonly status?: "online" | "draining" | "offline" | string;
  readonly maxSlots?: number;
  readonly activeSlots?: number;
  readonly lastError?: string;
}

export interface DesktopLocalRunStartInput {
  readonly runId: string;
  readonly conversationId?: string;
  readonly engine: string;
  readonly prompt: string;
  readonly cwd?: string;
  readonly billingMode?: "byos_local" | "byok" | "api";
  readonly allowPersonalCliOptIn?: boolean;
  readonly leaseEpoch?: number;
  readonly externalMessageId?: string;
  readonly timeoutMs?: number;
  readonly args?: readonly string[];
}

export interface DesktopLocalRunStartResult {
  readonly runId: string;
  readonly engine?: string;
  readonly cwd?: string;
  readonly started?: boolean;
  readonly externalSessionId?: string;
}

export type DesktopLocalRunEventKind =
  | "text_delta"
  | "thinking_delta"
  | "tool_call"
  | "tool_result"
  | "permission_request"
  | "artifact"
  | "done"
  | "error"
  | (string & {});

export interface DesktopLocalRunEvent {
  readonly runId: string;
  readonly seq?: number;
  readonly kind?: DesktopLocalRunEventKind;
  readonly type?: DesktopLocalRunEventKind;
  readonly timestamp?: string;
  readonly text?: string;
  readonly delta?: string;
  readonly content?: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly isError?: boolean;
  readonly requestId?: string;
  readonly permissionTitle?: string;
  readonly permissionDetail?: string;
  readonly nonce?: string;
  readonly permissionNonce?: string;
  readonly externalSessionId?: string;
  readonly error?: string;
  readonly payload?: unknown;
}

export type DesktopPermissionDecision = "allow" | "allow_once" | "allow_always" | "deny";

export interface DesktopPermissionResponseInput {
  readonly runId: string;
  readonly requestId: string;
  readonly decision: DesktopPermissionDecision;
  readonly nonce?: string;
  readonly reason?: string;
}

export interface DesktopLocalRunSyncStatus {
  readonly runId: string;
  readonly conversationId?: string;
  readonly status: "syncing" | "synced" | "pending_retry" | "failed" | string;
  readonly error?: string;
}

export interface DesktopAuthResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface DesktopCompanionTargetStatus {
  readonly id: string;
  readonly displayName?: string;
  readonly name?: string;
  readonly detected?: boolean;
  readonly synced: boolean;
  readonly configPath?: string;
  readonly serverUrl?: string;
  readonly hasBackup?: boolean;
  readonly error?: string;
}

export interface DesktopCompanionStatus {
  readonly activeServerUrl: string | null;
  readonly activeServerName: string | null;
  readonly targets: readonly DesktopCompanionTargetStatus[];
}

export interface DesktopCompanionSyncInput {
  readonly targets?: readonly string[];
  readonly patToken?: string;
  readonly tokenId?: string;
}

export interface DesktopCompanionSyncResult {
  readonly ok: boolean;
  readonly targets: readonly DesktopCompanionTargetStatus[];
  readonly errors?: readonly string[];
}

export interface DesktopDeepLinkPayload {
  readonly raw?: string;
  readonly routePath?: string;
  readonly uri?: string;
}

export interface FDBaseDesktopBridge {
  readonly getAppInfo: () => Promise<DesktopAppInfo>;
  readonly getActiveServer: () => Promise<DesktopServerSummary | null>;
  readonly getServerMeta?: () => Promise<DesktopServerMeta | null>;
  readonly openServerLauncher: () => Promise<boolean | void>;
  readonly showServerSwitcher?: () => Promise<boolean | void>;
  readonly openDesktopPreferences?: () => Promise<boolean | void>;
  readonly startOIDCLogin?: (providerSlug: string) => Promise<DesktopAuthResult>;
  readonly redeemManualOidcCode?: (code: string) => Promise<DesktopAuthResult>;
  readonly discoverLocalIntelligence: () => Promise<DesktopLocalIntelligenceDiscoveryResult>;
  readonly listAllowedRoots: () => Promise<DesktopAllowedRootsSnapshot>;
  readonly selectAllowedRoot: () => Promise<DesktopSelectAllowedRootResult>;
  readonly removeAllowedRoot: (dirPath: string) => Promise<DesktopAllowedRootsSnapshot>;
  readonly getLocalCapabilities: () => Promise<DesktopLocalCapabilities>;
  readonly setLocalCapabilities: (
    patch: DesktopLocalCapabilitiesPatch,
  ) => Promise<DesktopLocalCapabilities>;
  readonly bindNodeCredentials: (
    input: DesktopNodeCredentialsInput,
  ) => Promise<DesktopNodeBindingStatus>;
  readonly getNodeBindingStatus: () => Promise<DesktopNodeBindingStatus>;
  readonly getComputeNodeStatus?: () => Promise<DesktopComputeNodeSnapshot>;
  readonly setComputeNodeEnabled?: (enabled: boolean) => Promise<DesktopComputeNodeSnapshot>;
  readonly onComputeNodeState?: (
    listener: (snapshot: DesktopComputeNodeSnapshot) => void,
  ) => () => void;
  readonly startLocalRun: (input: DesktopLocalRunStartInput) => Promise<DesktopLocalRunStartResult>;
  readonly steerLocalRun: (runId: string, prompt: string) => Promise<boolean | void>;
  readonly cancelLocalRun: (runId: string, reason?: string) => Promise<boolean | void>;
  readonly respondLocalPermission: (
    input: DesktopPermissionResponseInput,
  ) => Promise<boolean | void>;
  readonly onLocalRunEvent: (listener: (event: DesktopLocalRunEvent) => void) => () => void;
  readonly onLocalRunSyncStatus?: (
    listener: (status: DesktopLocalRunSyncStatus) => void,
  ) => () => void;
  readonly getCompanionStatus: () => Promise<DesktopCompanionStatus>;
  readonly syncCompanion: (
    input?: DesktopCompanionSyncInput,
  ) => Promise<DesktopCompanionSyncResult>;
  readonly unsyncCompanion: (targets?: readonly string[]) => Promise<DesktopCompanionSyncResult>;
  readonly openExternal: (url: string) => Promise<boolean>;
  readonly cacheAndOpenFile?: (input: {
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
  readonly getFileCacheStats?: () => Promise<{
    fileCount: number;
    totalBytes: number;
    maxBytes: number;
    cacheDir: string;
  }>;
  readonly clearFileCache?: () => Promise<{
    ok: boolean;
    clearedFiles: number;
    freedBytes: number;
  }>;
  readonly onDeepLink?: (listener: (link: DesktopDeepLinkPayload) => void) => () => void;
  readonly onTopChromeChange?: (
    listener: (state: { hasTopChrome: boolean; isFullScreen: boolean }) => void,
  ) => () => void;
}

declare global {
  interface Window {
    fdbaseDesktop?: FDBaseDesktopBridge;
  }
}

export function getDesktopBridge(): FDBaseDesktopBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.fdbaseDesktop;
  return bridge && typeof bridge === "object" ? bridge : null;
}

export function isFDBaseDesktop(): boolean {
  return getDesktopBridge() !== null;
}

export function hasDesktopMethod<K extends keyof FDBaseDesktopBridge>(name: K): boolean {
  const bridge = getDesktopBridge();
  return Boolean(bridge && typeof bridge[name] === "function");
}

export function isMacDesktop(platformHint?: string): boolean {
  if (!isFDBaseDesktop()) return false;
  if (platformHint) return platformHint === "darwin";
  if (typeof navigator === "undefined") return false;
  return /Mac|Darwin/i.test(navigator.platform || navigator.userAgent || "");
}

export function needsMacTrafficLightInset(
  platformHint?: string,
  hasTopChrome?: boolean | null,
  isFullScreen?: boolean | null,
): boolean {
  return isMacDesktop(platformHint) && hasTopChrome !== true && isFullScreen !== true;
}

export function generateDesktopNodeSlug(hostname?: string, deviceId?: string): string {
  const host = (hostname || "desktop")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20)
    .replace(/-+$/, "");
  const cleanId = (deviceId || "").toLowerCase().replace(/[^a-f0-9]/g, "");
  const suffix =
    cleanId.length >= 6
      ? cleanId.slice(0, 6)
      : Math.floor(Math.random() * 0xffffff)
          .toString(16)
          .padStart(6, "0");
  return `desk-${host || "node"}-${suffix}`;
}

export function formatDesktopPathTail(dirPath: string): string {
  const clean = dirPath.replace(/[\\/]+$/, "");
  if (!clean) return dirPath;
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : clean;
}

const MIRRORED_LOCAL_SSE_TYPES = new Set([
  "text_delta",
  "delta",
  "thinking_delta",
  "tool_start",
  "tool_update",
  "tool_end",
  "assistant_start",
]);

export function shouldSkipMirroredLocalSseEvent(
  activeLocal: {
    readonly runId: string;
    readonly conversationId: string;
    readonly settled: boolean;
  } | null,
  chatId: string,
  envType: string,
  envData: Record<string, unknown>,
): boolean {
  if (!activeLocal || activeLocal.settled || activeLocal.conversationId !== chatId) return false;
  if (!MIRRORED_LOCAL_SSE_TYPES.has(envType)) return false;
  const envRunId =
    typeof envData.run_id === "string"
      ? envData.run_id
      : typeof envData.runId === "string"
        ? envData.runId
        : "";
  return !envRunId || envRunId === activeLocal.runId;
}
