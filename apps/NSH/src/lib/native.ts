/**
 * Zero-IPC bridge to `fdbase-native` Rust `nshm` crate (in-process `edge-core` + `edge-audio` +
 * `LocalServerSupervisor` + `cap-std` workspace handles + live PTY + Git ops + atomic prefs).
 *
 * ZERO production mock/fake-success fallbacks: if the native `Edge` module or method is missing,
 * every call rejects/throws `NativeBridgeUnavailableError`. Unit tests must explicitly register
 * test doubles via `setNativeBridgeForTest` / `setNativeBridgeMock` inside `*.test.tsx` harnesses.
 */
import * as rawFdbaseNative from "fdbase-native";
import type {
  AudioDevice,
  AudioSpoolItem,
  AudioStatus,
  BackupCreateRequest,
  BackupRestoreRequest,
  BackupSummary,
  BackupSyncRemoteRequest,
  BackupVerifyRequest,
  BackupVerifyResult,
  ComputeNodeStatus,
  DeepLinkValidationResult,
  DesktopPrefs,
  DesktopSnapshot,
  DesktopUpdaterStatus,
  DiagnosticsPreferences,
  DiscoveredLanService,
  EdgeEventEnvelope,
  FallbackProfile,
  FolderTrustLevel,
  GitCommitInfo,
  GitDiffResult,
  GitStatusInfo,
  HarnessAgentInfo,
  HarnessAgentUpsertInput,
  ImportLocalProviderRequest,
  ImportLocalProviderResult,
  LocalAiProbeOptions,
  LocalCapabilities,
  LocalFileBase64Result,
  LocalFileUploadRequest,
  LocalServerStatus,
  OidcLoginResult,
  OidcStartResult,
  RedactedProviderCandidate,
  RemoteBackupSyncResult,
  RestoreSummary,
  RunStartRequest,
  ServerCertInspection,
  ServerProbeResult,
  ServerProfile,
  ShimSessionInfo,
  SshNodeInfo,
  SshNodeUpsertInput,
  TrustedFolder,
  UpdaterCheckRequest,
  UpdaterDownloadRequest,
  UpdaterRestartRequest,
  UpdaterRestartResult,
  UsageLimitSnapshot,
  VoiceDictationDispatchRequest,
  VoiceDictationDispatchResult,
  VoiceDictationStatus,
  WatchFolderAddInput,
  WatchFolderInfo,
  WatchFolderPreset,
  WatchFolderSyncResult,
  WorkspaceDirEntry,
  WorktreeDiffResult,
  WorktreeInfo,
} from "./types";

export class NativeBridgeUnavailableError extends Error {
  readonly method: string;
  constructor(method: string, detail?: string) {
    super(detail ?? `Native bridge method 'Edge.${method}' is unavailable`);
    this.name = "NativeBridgeUnavailableError";
    this.method = method;
  }
}

export interface SessionExchangeResult {
  token: string;
  user: Record<string, unknown>;
  org?: Record<string, unknown> | null;
}

export interface NativeBridge {
  // Lifecycle
  shutdown(): Promise<void>;

  // Local fdbase + Portable PG17 supervisor
  localServerStatus(): Promise<LocalServerStatus>;
  localServerEnsureReady(opts?: { readyTimeoutMs?: number }): Promise<LocalServerStatus>;
  localServerStart(opts?: { readyTimeoutMs?: number }): Promise<LocalServerStatus>;
  localServerExchangeSession(): Promise<SessionExchangeResult>;
  localServerHealth(): Promise<boolean>;
  localServerStop(): Promise<void>;

  // Servers, Keychain vault, TLS SPKI pinning, OIDC PKCE & LAN discovery
  serversList(): Promise<ServerProfile[]>;
  serversUpsert(
    req: Partial<ServerProfile> & { name: string; origin: string; apiToken?: string },
  ): Promise<ServerProfile>;
  serversDelete(id: string): Promise<boolean>;
  serversProbe(
    origin: string,
    opts?: { serverId?: string; timeoutMs?: number },
  ): Promise<ServerProbeResult>;
  serversInspectCert(url: string, timeoutMs?: number): Promise<ServerCertInspection>;
  serversDiscoverLan(timeoutMs?: number): Promise<DiscoveredLanService[]>;
  vaultGetSecret(key: string): Promise<string | null>;
  vaultSetSecret(key: string, value: string): Promise<void>;
  vaultDeleteSecret(key: string): Promise<boolean>;
  validateDeepLink(uri: string): DeepLinkValidationResult;

  oidcStart(serverId: string, providerSlug: string, timeoutMs?: number): Promise<OidcStartResult>;
  oidcCompleteCallback(origin: string, code: string): Promise<OidcLoginResult>;
  oidcRedeemManual(serverId: string, code: string): Promise<OidcLoginResult>;
  oidcCancel(serverId?: string): Promise<boolean>;

  // Atomic desktop prefs, diagnostics & safe OS shell plumbing
  appStateGet(): Promise<DesktopPrefs>;
  appStatePatch(patch: Partial<DesktopPrefs>): Promise<DesktopPrefs>;
  desktopSnapshot(serverId?: string): Promise<DesktopSnapshot>;
  diagnosticsPreferences(): Promise<DiagnosticsPreferences>;
  openExternal(url: string): Promise<boolean>;
  revealInFinder(path: string): Promise<boolean>;
  openLocalPath(path: string): Promise<boolean>;

  // Capability-hardened workspace I/O (`cap-std` + `FolderTrustStore`) & Git ops
  trustList(): Promise<TrustedFolder[]>;
  trustGrant(path: string, level: FolderTrustLevel, label?: string): Promise<TrustedFolder>;
  trustRevoke(path: string): Promise<boolean>;
  workspaceListDir(rootPath: string, relPath?: string): Promise<WorkspaceDirEntry[]>;
  workspaceReadFile(
    rootPath: string,
    relPath: string,
    maxBytes?: number,
  ): Promise<{ content: string; truncated: boolean }>;
  workspaceWriteFile(rootPath: string, relPath: string, content: string): Promise<void>;
  gitStatus(repoRoot: string): Promise<GitStatusInfo>;
  gitDiff(
    repoRoot: string,
    opts?: { path?: string; staged?: boolean; baseRef?: string; maxBytes?: number },
  ): Promise<GitDiffResult>;
  gitLog(repoRoot: string, limit?: number): Promise<GitCommitInfo[]>;
  gitBranches(repoRoot: string): Promise<{ current: string | null; branches: string[] }>;

  // Native Local File Upload & Base64 Preview (O_NOFOLLOW + sensitive denylist + <=25 MiB)
  uploadLocalFile(req: LocalFileUploadRequest): Promise<Record<string, unknown>>;
  readLocalFileBase64(filePath: string, maxBytes?: number | null): Promise<LocalFileBase64Result>;

  // Agent Harness, Runs, Fallback, Usage Limits, Voice Dictation, PTY, Shim, Git Worktrees
  harnessRegistry(): Promise<HarnessAgentInfo[]>;
  harnessUpsertAgent(req: HarnessAgentUpsertInput): Promise<HarnessAgentInfo>;
  harnessRemoveAgent(id: string): Promise<boolean>;
  runStart(req: RunStartRequest): Promise<{ runId: string; [key: string]: unknown }>;
  runSteer(runId: string, prompt: string, mode?: string): Promise<void>;
  runCancel(runId: string, reason?: string): Promise<void>;
  runRespondPermission(req: {
    runId: string;
    requestId: string;
    decision: "approve_once" | "allow_workspace" | "deny";
  }): Promise<void>;
  fallbackStatus(): Promise<FallbackProfile[]>;
  fallbackSetProfiles(profiles: FallbackProfile[]): Promise<{ profiles: FallbackProfile[] }>;
  usageLimits(): Promise<UsageLimitSnapshot[]>;
  voiceDictationStatus(): Promise<VoiceDictationStatus>;
  voiceDictationDispatch(req: VoiceDictationDispatchRequest): Promise<VoiceDictationDispatchResult>;

  ptySpawn(cfg: {
    cwd: string;
    cols: number;
    rows: number;
    shell?: string;
    command?: string;
  }): Promise<{ sessionId: string; cwd?: string; pid?: number }>;
  ptyWrite(sessionId: string, data: string): Promise<void>;
  ptyResize(sessionId: string, cols: number, rows: number): Promise<void>;
  ptyClose(sessionId: string): Promise<void>;
  ptyKill(sessionId: string): Promise<void>;

  shimList(): Promise<ShimSessionInfo[]>;
  shimResolveHitl(sessionId: string, requestId: string, decision: string): Promise<void>;
  shimSignal(sessionId: string, signal: "SIGINT" | "SIGTERM" | "SIGKILL"): Promise<void>;

  worktreeList(repoRoot: string): Promise<WorktreeInfo[]>;
  worktreeCreate(req: {
    repoRoot: string;
    threadId: string;
    baseRef?: string;
    baseBranch?: string;
  }): Promise<WorktreeInfo>;
  worktreeDiff(repoRoot: string, threadId: string): Promise<WorktreeDiffResult>;
  worktreeCleanup(req: { repoRoot: string; threadId: string; force?: boolean }): Promise<void>;

  // Compute Node & SSH
  nodeStatus(serverId?: string): Promise<ComputeNodeStatus>;
  nodeSetEnabled(enabled: boolean, serverId?: string): Promise<ComputeNodeStatus>;
  nodeSetCapabilities(req: {
    serverId?: string;
    capabilities?: string[];
    localCapabilities?: Partial<LocalCapabilities>;
  }): Promise<ComputeNodeStatus>;
  nodeBind(req: {
    serverId: string;
    nodeName?: string;
    slug?: string;
    nodeToken: string;
    capabilities?: string[];
    localCapabilities?: Partial<LocalCapabilities>;
  }): Promise<ComputeNodeStatus>;
  sshList(): Promise<SshNodeInfo[]>;
  sshUpsert(target: SshNodeUpsertInput): Promise<SshNodeInfo>;
  sshDelete(id: string): Promise<boolean>;
  sshProbe(id: string): Promise<SshNodeInfo>;

  // Native Audio (PIPL hard-locked) & Watch Folders
  audioListDevices(): Promise<AudioDevice[]>;
  audioStatus(): Promise<AudioStatus>;
  audioStart(req: {
    mode: "mic" | "system_and_mic";
    consentMode: "explicit_banner" | "announced";
    enableCrossMeetingVoiceprint: false;
    deviceId?: string;
  }): Promise<AudioStatus>;
  audioStop(): Promise<AudioStatus>;
  audioSpoolList(serverId: string): Promise<AudioSpoolItem[]>;
  audioSpoolRetry(serverId: string, id: string): Promise<void>;
  audioSpoolDelete(serverId: string, id: string): Promise<void>;

  watchList(): Promise<WatchFolderInfo[]>;
  watchAdd(req: WatchFolderAddInput): Promise<WatchFolderInfo>;
  watchToggle(id: string, enabled: boolean): Promise<WatchFolderInfo>;
  watchSync(id: string): Promise<WatchFolderSyncResult>;
  watchDelete(id: string): Promise<boolean>;
  watchTencentPreset(): Promise<WatchFolderPreset>;

  // P2-1 Local AI tool config probing & controlled Vault import
  localAiProbe(opts?: LocalAiProbeOptions): Promise<RedactedProviderCandidate[]>;
  localAiImportProvider(req: ImportLocalProviderRequest): Promise<ImportLocalProviderResult>;

  // P2-2 In-app incremental updater
  updaterStatus(): Promise<DesktopUpdaterStatus>;
  updaterCheck(req?: UpdaterCheckRequest): Promise<DesktopUpdaterStatus>;
  updaterDownloadAndVerify(req?: UpdaterDownloadRequest): Promise<DesktopUpdaterStatus>;
  updaterTriggerRestart(req?: UpdaterRestartRequest): Promise<UpdaterRestartResult>;

  // P2-2 Portable PG17 + blobs encrypted backup, verify, restore & remote sync
  backupCreate(req: BackupCreateRequest): Promise<BackupSummary>;
  backupVerify(req: BackupVerifyRequest): Promise<BackupVerifyResult>;
  backupRestore(req: BackupRestoreRequest): Promise<RestoreSummary>;
  backupSyncRemote(req: BackupSyncRemoteRequest): Promise<RemoteBackupSyncResult>;

  // Streaming EdgeEvent bus (synchronous subscribe returning Stop fn)
  onEvent(listener: (event: EdgeEventEnvelope) => void): () => void;
}

type RawEdgeApi = Record<string, (...args: unknown[]) => unknown>;

function getRawEdge(): RawEdgeApi | null {
  const mod = rawFdbaseNative as unknown as { Edge?: RawEdgeApi } | undefined;
  return mod?.Edge ?? null;
}

async function invokeRaw<T>(method: string, args: unknown[]): Promise<T> {
  const edge = getRawEdge();
  const fn = edge?.[method];
  if (typeof fn !== "function") {
    throw new NativeBridgeUnavailableError(method);
  }
  const result = await Promise.resolve(fn(...args));
  if (typeof result === "string") {
    try {
      return JSON.parse(result) as T;
    } catch {
      return result as unknown as T;
    }
  }
  return result as T;
}

const defaultBridge: NativeBridge = {
  shutdown: async () => {
    await invokeRaw<void>("shutdown", []);
  },

  localServerStatus: () => invokeRaw<LocalServerStatus>("localServerStatus", []),
  localServerEnsureReady: (opts) =>
    invokeRaw<LocalServerStatus>("localServerEnsureReady", [opts ? JSON.stringify(opts) : null]),
  localServerStart: (opts) =>
    invokeRaw<LocalServerStatus>("localServerStart", [JSON.stringify(opts ?? {})]),
  localServerExchangeSession: () =>
    invokeRaw<SessionExchangeResult>("localServerExchangeSession", []),
  localServerHealth: () => invokeRaw<boolean>("localServerHealth", []),
  localServerStop: async () => {
    await invokeRaw<void>("localServerStop", []);
  },

  serversList: () => invokeRaw<ServerProfile[]>("serversList", []),
  serversUpsert: (req) => invokeRaw<ServerProfile>("serversUpsert", [JSON.stringify(req)]),
  serversDelete: (id) => invokeRaw<boolean>("serversDelete", [id]),
  serversProbe: (origin, opts) =>
    invokeRaw<ServerProbeResult>("serversProbe", [
      JSON.stringify({ origin, ...(opts ?? {}) }),
    ]),
  serversInspectCert: (url, timeoutMs = 5000) =>
    invokeRaw<ServerCertInspection>("serversInspectCert", [url, timeoutMs]),
  serversDiscoverLan: (timeoutMs = 2000) =>
    invokeRaw<DiscoveredLanService[]>("serversDiscoverLan", [timeoutMs]),
  vaultGetSecret: (key) => invokeRaw<string | null>("vaultGetSecret", [key]),
  vaultSetSecret: async (key, value) => {
    await invokeRaw<void>("vaultSetSecret", [key, value]);
  },
  vaultDeleteSecret: (key) => invokeRaw<boolean>("vaultDeleteSecret", [key]),
  validateDeepLink: (uri) => {
    const edge = getRawEdge();
    if (typeof edge?.validateDeepLink !== "function") {
      throw new NativeBridgeUnavailableError("validateDeepLink");
    }
    const res = edge.validateDeepLink(uri);
    if (typeof res === "string") {
      return JSON.parse(res) as DeepLinkValidationResult;
    }
    if (res && typeof res === "object") {
      return res as DeepLinkValidationResult;
    }
    throw new NativeBridgeUnavailableError(
      "validateDeepLink",
      "Invalid native validateDeepLink response",
    );
  },

  oidcStart: (serverId, providerSlug, timeoutMs) =>
    invokeRaw<OidcStartResult>("oidcStart", [serverId, providerSlug, timeoutMs ?? null]),
  oidcCompleteCallback: (origin, code) =>
    invokeRaw<OidcLoginResult>("oidcCompleteCallback", [origin, code]),
  oidcRedeemManual: (serverId, code) =>
    invokeRaw<OidcLoginResult>("oidcRedeemManual", [serverId, code]),
  oidcCancel: (serverId) => invokeRaw<boolean>("oidcCancel", [serverId ?? null]),

  appStateGet: () => invokeRaw<DesktopPrefs>("appStateGet", []),
  appStatePatch: (patch) => invokeRaw<DesktopPrefs>("appStatePatch", [JSON.stringify(patch)]),
  desktopSnapshot: (serverId) =>
    invokeRaw<DesktopSnapshot>("desktopSnapshot", [serverId ?? null]),
  diagnosticsPreferences: () => invokeRaw<DiagnosticsPreferences>("diagnosticsPreferences", []),
  openExternal: (url) => invokeRaw<boolean>("openExternal", [url]),
  revealInFinder: (path) => invokeRaw<boolean>("revealInFinder", [path]),
  openLocalPath: (path) => invokeRaw<boolean>("openLocalPath", [path]),

  trustList: () => invokeRaw<TrustedFolder[]>("trustList", []),
  trustGrant: (path, level, label) =>
    invokeRaw<TrustedFolder>("trustGrant", [path, level, label ?? null]),
  trustRevoke: (path) => invokeRaw<boolean>("trustRevoke", [path]),
  workspaceListDir: (rootPath, relPath = "") =>
    invokeRaw<WorkspaceDirEntry[]>("workspaceListDir", [rootPath, relPath]),
  workspaceReadFile: (rootPath, relPath, maxBytes = 262144) =>
    invokeRaw<{ content: string; truncated: boolean }>("workspaceReadFile", [
      rootPath,
      relPath,
      maxBytes,
    ]),
  workspaceWriteFile: async (rootPath, relPath, content) => {
    await invokeRaw<void>("workspaceWriteFile", [rootPath, relPath, content]);
  },
  gitStatus: (repoRoot) => invokeRaw<GitStatusInfo>("gitStatus", [repoRoot]),
  gitDiff: (repoRoot, opts) =>
    invokeRaw<GitDiffResult>("gitDiff", [repoRoot, opts ? JSON.stringify(opts) : null]),
  gitLog: (repoRoot, limit = 20) => invokeRaw<GitCommitInfo[]>("gitLog", [repoRoot, limit]),
  gitBranches: (repoRoot) =>
    invokeRaw<{ current: string | null; branches: string[] }>("gitBranches", [repoRoot]),

  harnessRegistry: () => invokeRaw<HarnessAgentInfo[]>("harnessRegistry", []),
  harnessUpsertAgent: (req) =>
    invokeRaw<HarnessAgentInfo>("harnessUpsertAgent", [JSON.stringify(req)]),
  harnessRemoveAgent: (id) => invokeRaw<boolean>("harnessRemoveAgent", [id]),
  runStart: (req) =>
    invokeRaw<{ runId: string; [key: string]: unknown }>("runStart", [JSON.stringify(req)]),
  runSteer: async (runId, prompt, mode = "append") => {
    await invokeRaw<void>("runSteer", [runId, prompt, mode]);
  },
  runCancel: async (runId, reason = "user_cancelled") => {
    await invokeRaw<void>("runCancel", [runId, reason]);
  },
  runRespondPermission: async (req) => {
    await invokeRaw<void>("runRespondPermission", [JSON.stringify(req)]);
  },
  fallbackStatus: () => invokeRaw<FallbackProfile[]>("fallbackStatus", []),
  fallbackSetProfiles: (profiles) =>
    invokeRaw<{ profiles: FallbackProfile[] }>("fallbackSetProfiles", [JSON.stringify(profiles)]),
  usageLimits: () => invokeRaw<UsageLimitSnapshot[]>("usageLimits", []),
  voiceDictationStatus: () => invokeRaw<VoiceDictationStatus>("voiceDictationStatus", []),
  voiceDictationDispatch: (req) =>
    invokeRaw<VoiceDictationDispatchResult>("voiceDictationDispatch", [JSON.stringify(req)]),

  ptySpawn: (cfg) =>
    invokeRaw<{ sessionId: string; cwd?: string; pid?: number }>("ptySpawn", [JSON.stringify(cfg)]),
  ptyWrite: async (sessionId, data) => {
    await invokeRaw<void>("ptyWrite", [sessionId, data]);
  },
  ptyResize: async (sessionId, cols, rows) => {
    await invokeRaw<void>("ptyResize", [sessionId, cols, rows]);
  },
  ptyClose: async (sessionId) => {
    await invokeRaw<void>("ptyClose", [sessionId]);
  },
  ptyKill: async (sessionId) => {
    await invokeRaw<void>("ptyKill", [sessionId]);
  },

  shimList: () => invokeRaw<ShimSessionInfo[]>("shimList", []),
  shimResolveHitl: async (sessionId, requestId, decision) => {
    await invokeRaw<void>("shimResolveHitl", [sessionId, requestId, decision]);
  },
  shimSignal: async (sessionId, signal) => {
    await invokeRaw<void>("shimSignal", [sessionId, signal]);
  },

  worktreeList: (repoRoot) => invokeRaw<WorktreeInfo[]>("worktreeList", [repoRoot]),
  worktreeCreate: (req) => invokeRaw<WorktreeInfo>("worktreeCreate", [JSON.stringify(req)]),
  worktreeDiff: (repoRoot, threadId) =>
    invokeRaw<WorktreeDiffResult>("worktreeDiff", [repoRoot, threadId]),
  worktreeCleanup: async (req) => {
    await invokeRaw<void>("worktreeCleanup", [JSON.stringify(req)]);
  },

  nodeStatus: (serverId) => invokeRaw<ComputeNodeStatus>("nodeStatus", [serverId ?? null]),
  nodeSetEnabled: (enabled, serverId) =>
    invokeRaw<ComputeNodeStatus>("nodeSetEnabled", [enabled, serverId ?? null]),
  nodeSetCapabilities: (req) =>
    invokeRaw<ComputeNodeStatus>("nodeSetCapabilities", [JSON.stringify(req)]),
  nodeBind: (req) => invokeRaw<ComputeNodeStatus>("nodeBind", [JSON.stringify(req)]),
  sshList: () => invokeRaw<SshNodeInfo[]>("sshList", []),
  sshUpsert: (target) => invokeRaw<SshNodeInfo>("sshUpsert", [JSON.stringify(target)]),
  sshDelete: (id) => invokeRaw<boolean>("sshDelete", [id]),
  sshProbe: (id) => invokeRaw<SshNodeInfo>("sshProbe", [id]),

  audioListDevices: () => invokeRaw<AudioDevice[]>("audioListDevices", []),
  audioStatus: () => invokeRaw<AudioStatus>("audioStatus", []),
  audioStart: (req) =>
    invokeRaw<AudioStatus>("audioStart", [
      JSON.stringify({ ...req, enableCrossMeetingVoiceprint: false }),
    ]),
  audioStop: () => invokeRaw<AudioStatus>("audioStop", []),
  audioSpoolList: (serverId) => invokeRaw<AudioSpoolItem[]>("audioSpoolList", [serverId]),
  audioSpoolRetry: async (serverId, id) => {
    await invokeRaw<void>("audioSpoolRetry", [serverId, id]);
  },
  audioSpoolDelete: async (serverId, id) => {
    await invokeRaw<void>("audioSpoolDelete", [serverId, id]);
  },

  watchList: () => invokeRaw<WatchFolderInfo[]>("watchList", []),
  watchAdd: (req) => invokeRaw<WatchFolderInfo>("watchAdd", [JSON.stringify(req)]),
  watchToggle: (id, enabled) => invokeRaw<WatchFolderInfo>("watchToggle", [id, enabled]),
  watchSync: (id) => invokeRaw<WatchFolderSyncResult>("watchSync", [id]),
  watchDelete: (id) => invokeRaw<boolean>("watchDelete", [id]),
  watchTencentPreset: () => invokeRaw<WatchFolderPreset>("watchTencentPreset", []),

  uploadLocalFile: (req) =>
    invokeRaw<Record<string, unknown>>("uploadLocalFile", [JSON.stringify(req)]),
  readLocalFileBase64: (filePath, maxBytes) =>
    invokeRaw<LocalFileBase64Result>("readLocalFileBase64", [filePath, maxBytes ?? null]),

  localAiProbe: (opts) =>
    invokeRaw<RedactedProviderCandidate[]>("localAiProbe", [opts ? JSON.stringify(opts) : null]),
  localAiImportProvider: (req) =>
    invokeRaw<ImportLocalProviderResult>("localAiImportProvider", [JSON.stringify(req)]),

  updaterStatus: () => invokeRaw<DesktopUpdaterStatus>("updaterStatus", []),
  updaterCheck: (req) =>
    invokeRaw<DesktopUpdaterStatus>("updaterCheck", [req ? JSON.stringify(req) : null]),
  updaterDownloadAndVerify: (req) =>
    invokeRaw<DesktopUpdaterStatus>("updaterDownloadAndVerify", [JSON.stringify(req ?? {})]),
  updaterTriggerRestart: (req) =>
    invokeRaw<UpdaterRestartResult>("updaterTriggerRestart", [req ? JSON.stringify(req) : null]),

  backupCreate: (req) => invokeRaw<BackupSummary>("backupCreate", [JSON.stringify(req)]),
  backupVerify: (req) => invokeRaw<BackupVerifyResult>("backupVerify", [JSON.stringify(req)]),
  backupRestore: (req) => invokeRaw<RestoreSummary>("backupRestore", [JSON.stringify(req)]),
  backupSyncRemote: (req) =>
    invokeRaw<RemoteBackupSyncResult>("backupSyncRemote", [JSON.stringify(req)]),

  onEvent: (listener) => {
    const edge = getRawEdge();
    if (typeof edge?.onEvent !== "function") {
      throw new NativeBridgeUnavailableError("onEvent");
    }
    const stop = edge.onEvent((raw: unknown) => {
      try {
        const parsed =
          typeof raw === "string"
            ? (JSON.parse(raw) as EdgeEventEnvelope)
            : (raw as EdgeEventEnvelope);
        listener(parsed);
      } catch {
        // ignore malformed event payload
      }
    });
    if (typeof stop === "function") return stop as () => void;
    return () => {};
  },
};

let activeBridge: NativeBridge = defaultBridge;

/** Explicitly installs a test double in headless unit tests; pass `null` to restore real `fdbase-native`. */
export function setNativeBridgeForTest(mock: Partial<NativeBridge> | null): void {
  activeBridge = mock ? { ...defaultBridge, ...mock } : defaultBridge;
}

/** Alias kept for existing `*.test.tsx` / `*TestHarness.tsx` harnesses. */
export const setNativeBridgeMock = setNativeBridgeForTest;

/** Active zero-IPC `fdbase-native` client. */
export const nativeBridge: NativeBridge = new Proxy({} as NativeBridge, {
  get(_target, prop) {
    return (activeBridge as unknown as Record<string | symbol, unknown>)[prop];
  },
});
