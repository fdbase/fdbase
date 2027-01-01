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
  AddWorkspacePermissionRuleRequest,
  AudioDevice,
  AudioSpoolItem,
  AudioStatus,
  BackgroundShellInfo,
  BackgroundShellTail,
  ComputeNodeStatus,
  DeepLinkValidationResult,
  DesktopPrefs,
  DesktopSnapshot,
  DiagnosticsPreferences,
  DiagnosticsPreferencesPatch,
  DiscoveredLanService,
  EdgeEventEnvelope,
  EffectiveRuntimeSnapshot,
  FallbackProfile,
  FolderTrustLevel,
  GitCheckpointCreateOptions,
  GitCheckpointRollbackRequest,
  GitCheckpointRollbackResult,
  GitCheckpointSummary,
  GitCommitInfo,
  GitCommitResult,
  GitDiffResult,
  GitDiscardOptions,
  GitMutationResult,
  GitStatusInfo,
  HarnessAgentInfo,
  HarnessAgentUpsertInput,
  HarnessDiagnosticsResponse,
  LocalCapabilities,
  LocalFileBase64Result,
  LocalFileUploadRequest,
  LocalImportDryRunRequest,
  LocalImportDryRunResult,
  LocalServerStatus,
  NetworkProxyStateResponse,
  OidcLoginResult,
  OidcStartResult,
  PendingCrashReport,
  RunRespondPermissionRequest,
  RunStartRequest,
  ServerCertInspection,
  ServerProbeResult,
  ServerProfile,
  ShimSessionInfo,
  SshNodeInfo,
  SshNodeUpsertInput,
  SubmitCrashRequest,
  SubmitCrashResponse,
  TrustedFolder,
  TrustedNetworkProxyConfig,
  UsageLimitSnapshot,
  VoiceDictationDispatchRequest,
  VoiceDictationDispatchResult,
  VoiceDictationStatus,
  WatchFolderAddInput,
  WatchFolderInfo,
  WatchFolderPreset,
  WatchFolderSyncResult,
  WorkspaceDirEntry,
  WorkspacePermissionRule,
  WorktreeAuditReport,
  WorktreeDiffResult,
  WorktreeInfo,
  WorktreeOrphanCleanupResult,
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

  // Atomic desktop prefs, diagnostics, trusted proxy/CA & safe OS shell plumbing
  appStateGet(): Promise<DesktopPrefs>;
  appStatePatch(patch: Partial<DesktopPrefs>): Promise<DesktopPrefs>;
  desktopSnapshot(serverId?: string): Promise<DesktopSnapshot>;
  diagnosticsPreferences(): Promise<DiagnosticsPreferences>;
  diagnosticsPreferencesPatch(patch: DiagnosticsPreferencesPatch): Promise<DiagnosticsPreferences>;
  diagnosticsPendingCrashes(): Promise<PendingCrashReport[]>;
  diagnosticsSubmitCrash(crashId: string, req?: SubmitCrashRequest): Promise<SubmitCrashResponse>;
  diagnosticsDismissCrash(crashId: string): Promise<boolean>;
  diagnosticsResetInstallId(): Promise<DiagnosticsPreferences>;
  networkProxyGet(): Promise<NetworkProxyStateResponse>;
  networkProxySet(req: TrustedNetworkProxyConfig): Promise<NetworkProxyStateResponse>;
  discoveryImportProbe(req?: LocalImportDryRunRequest): Promise<LocalImportDryRunResult>;
  openExternal(url: string): Promise<boolean>;
  revealInFinder(path: string): Promise<boolean>;
  openLocalPath(path: string): Promise<boolean>;

  // Capability-hardened workspace I/O (`cap-std` + `FolderTrustStore`), Permission Rules & Git ops
  trustList(): Promise<TrustedFolder[]>;
  trustGrant(path: string, level: FolderTrustLevel, label?: string): Promise<TrustedFolder>;
  trustRevoke(path: string): Promise<boolean>;
  permissionRulesList(workspacePath?: string): Promise<WorkspacePermissionRule[]>;
  permissionRulesAdd(req: AddWorkspacePermissionRuleRequest): Promise<WorkspacePermissionRule>;
  permissionRulesRemove(ruleId: string): Promise<boolean>;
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
  gitStage(repoRoot: string, paths?: string[]): Promise<GitMutationResult>;
  gitUnstage(repoRoot: string, paths?: string[]): Promise<GitMutationResult>;
  gitDiscard(repoRoot: string, opts?: GitDiscardOptions): Promise<GitMutationResult>;
  gitCommit(repoRoot: string, message: string): Promise<GitCommitResult>;
  gitCheckpointCreate(
    repoRoot: string,
    opts?: GitCheckpointCreateOptions,
  ): Promise<GitCheckpointSummary>;
  gitCheckpointRollback(
    repoRoot: string,
    req: GitCheckpointRollbackRequest,
  ): Promise<GitCheckpointRollbackResult>;

  // Native Local File Upload & Base64 Preview (O_NOFOLLOW + sensitive denylist + <=25 MiB)
  uploadLocalFile(req: LocalFileUploadRequest): Promise<Record<string, unknown>>;
  readLocalFileBase64(filePath: string, maxBytes?: number | null): Promise<LocalFileBase64Result>;

  // Agent Harness, Runs, Fallback, Usage Limits, Voice Dictation, PTY, Shim, Background Shells, Git Worktrees
  harnessRegistry(): Promise<HarnessAgentInfo[]>;
  harnessUpsertAgent(req: HarnessAgentUpsertInput): Promise<HarnessAgentInfo>;
  harnessRemoveAgent(id: string): Promise<boolean>;
  harnessInspectEffectiveRuntime(
    req: Partial<RunStartRequest> & { cwd: string },
  ): Promise<EffectiveRuntimeSnapshot>;
  harnessDiagnostics(forceRefresh?: boolean): Promise<HarnessDiagnosticsResponse>;
  runStart(
    req: RunStartRequest,
  ): Promise<{ runId: string; shimSessionId?: string | null; [key: string]: unknown }>;
  runSteer(runId: string, prompt: string, mode?: string): Promise<void>;
  runCancel(runId: string, reason?: string): Promise<void>;
  runRespondPermission(req: RunRespondPermissionRequest): Promise<void>;
  fallbackStatus(): Promise<FallbackProfile[]>;
  fallbackSetProfiles(profiles: FallbackProfile[]): Promise<{ profiles: FallbackProfile[] }>;
  fallbackClearHealth(profileId: string): Promise<boolean>;
  usageLimits(): Promise<UsageLimitSnapshot[]>;
  voiceDictationStatus(): Promise<VoiceDictationStatus>;
  voiceDictationDispatch(req: VoiceDictationDispatchRequest): Promise<VoiceDictationDispatchResult>;

  backgroundShellList(): Promise<BackgroundShellInfo[]>;
  backgroundShellTail(taskId: string, maxBytes?: number): Promise<BackgroundShellTail>;
  backgroundShellCancel(taskId: string): Promise<boolean>;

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
    carryChanges?: boolean;
    applyWorktreeInclude?: boolean;
  }): Promise<WorktreeInfo>;
  worktreeDiff(repoRoot: string, threadId: string): Promise<WorktreeDiffResult>;
  worktreeCleanup(req: { repoRoot: string; threadId: string; force?: boolean }): Promise<void>;
  worktreeAudit(repoRoot: string): Promise<WorktreeAuditReport>;
  worktreeCleanupOrphans(repoRoot: string): Promise<WorktreeOrphanCleanupResult>;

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
  diagnosticsPreferencesPatch: (patch) =>
    invokeRaw<DiagnosticsPreferences>("diagnosticsPreferencesPatch", [JSON.stringify(patch)]),
  diagnosticsPendingCrashes: () =>
    invokeRaw<PendingCrashReport[]>("diagnosticsPendingCrashes", []),
  diagnosticsSubmitCrash: (crashId, req) =>
    invokeRaw<SubmitCrashResponse>("diagnosticsSubmitCrash", [
      crashId,
      req ? JSON.stringify(req) : null,
    ]),
  diagnosticsDismissCrash: (crashId) =>
    invokeRaw<boolean>("diagnosticsDismissCrash", [crashId]),
  diagnosticsResetInstallId: () =>
    invokeRaw<DiagnosticsPreferences>("diagnosticsResetInstallId", []),
  networkProxyGet: () => invokeRaw<NetworkProxyStateResponse>("networkProxyGet", []),
  networkProxySet: (req) =>
    invokeRaw<NetworkProxyStateResponse>("networkProxySet", [JSON.stringify(req)]),
  discoveryImportProbe: (req) =>
    invokeRaw<LocalImportDryRunResult>("discoveryImportProbe", [
      req ? JSON.stringify(req) : null,
    ]),
  openExternal: (url) => invokeRaw<boolean>("openExternal", [url]),
  revealInFinder: (path) => invokeRaw<boolean>("revealInFinder", [path]),
  openLocalPath: (path) => invokeRaw<boolean>("openLocalPath", [path]),

  trustList: () => invokeRaw<TrustedFolder[]>("trustList", []),
  trustGrant: (path, level, label) =>
    invokeRaw<TrustedFolder>("trustGrant", [path, level, label ?? null]),
  trustRevoke: (path) => invokeRaw<boolean>("trustRevoke", [path]),
  permissionRulesList: (workspacePath) =>
    invokeRaw<WorkspacePermissionRule[]>("trustPermissionRulesList", [workspacePath ?? null]),
  permissionRulesAdd: (req) =>
    invokeRaw<WorkspacePermissionRule>("trustPermissionRulesAdd", [JSON.stringify(req)]),
  permissionRulesRemove: (ruleId) =>
    invokeRaw<boolean>("trustPermissionRulesRemove", [ruleId]),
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
  gitStage: (repoRoot, paths) =>
    invokeRaw<GitMutationResult>("gitStage", [repoRoot, paths ? JSON.stringify(paths) : null]),
  gitUnstage: (repoRoot, paths) =>
    invokeRaw<GitMutationResult>("gitUnstage", [repoRoot, paths ? JSON.stringify(paths) : null]),
  gitDiscard: (repoRoot, opts) =>
    invokeRaw<GitMutationResult>("gitDiscard", [repoRoot, opts ? JSON.stringify(opts) : null]),
  gitCommit: (repoRoot, message) =>
    invokeRaw<GitCommitResult>("gitCommit", [repoRoot, message]),
  gitCheckpointCreate: (repoRoot, opts) =>
    invokeRaw<GitCheckpointSummary>("gitCheckpointCreate", [
      repoRoot,
      opts ? JSON.stringify(opts) : null,
    ]),
  gitCheckpointRollback: (repoRoot, req) =>
    invokeRaw<GitCheckpointRollbackResult>("gitCheckpointRollback", [
      repoRoot,
      JSON.stringify(req),
    ]),

  harnessRegistry: () => invokeRaw<HarnessAgentInfo[]>("harnessRegistry", []),
  harnessUpsertAgent: (req) =>
    invokeRaw<HarnessAgentInfo>("harnessUpsertAgent", [JSON.stringify(req)]),
  harnessRemoveAgent: (id) => invokeRaw<boolean>("harnessRemoveAgent", [id]),
  harnessInspectEffectiveRuntime: (req) =>
    invokeRaw<EffectiveRuntimeSnapshot>("harnessInspectEffectiveRuntime", [JSON.stringify(req)]),
  harnessDiagnostics: (forceRefresh = false) =>
    invokeRaw<HarnessDiagnosticsResponse>("harnessDiagnostics", [forceRefresh]),
  runStart: (req) =>
    invokeRaw<{ runId: string; shimSessionId?: string | null; [key: string]: unknown }>(
      "runStart",
      [JSON.stringify(req)],
    ),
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
  fallbackClearHealth: (profileId) =>
    invokeRaw<boolean>("fallbackClearHealth", [profileId]),
  usageLimits: () => invokeRaw<UsageLimitSnapshot[]>("usageLimits", []),
  voiceDictationStatus: () => invokeRaw<VoiceDictationStatus>("voiceDictationStatus", []),
  voiceDictationDispatch: (req) =>
    invokeRaw<VoiceDictationDispatchResult>("voiceDictationDispatch", [JSON.stringify(req)]),

  backgroundShellList: () => invokeRaw<BackgroundShellInfo[]>("backgroundShellList", []),
  backgroundShellTail: (taskId, maxBytes) =>
    invokeRaw<BackgroundShellTail>("backgroundShellTail", [taskId, maxBytes ?? null]),
  backgroundShellCancel: (taskId) =>
    invokeRaw<boolean>("backgroundShellCancel", [taskId]),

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
  worktreeAudit: (repoRoot) => invokeRaw<WorktreeAuditReport>("worktreeAudit", [repoRoot]),
  worktreeCleanupOrphans: (repoRoot) =>
    invokeRaw<WorktreeOrphanCleanupResult>("worktreeCleanupOrphans", [repoRoot]),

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

function createWaveAHeadlessTestDefaults(): Partial<NativeBridge> {
  const rules: WorkspacePermissionRule[] = [];
  let proxyConfig: TrustedNetworkProxyConfig = { enabled: false };
  let configEpoch = 1;
  let diagPrefs: DiagnosticsPreferences = {
    installId: "test-install-id",
    crashReportingEnabled: false,
    telemetryEnabled: false,
    offlineMode: false,
    ingestUrl: "https://ingest.fdbase.com",
    lastTelemetrySentAt: null,
  };
  let pendingCrashes: PendingCrashReport[] = [];

  return {
    harnessInspectEffectiveRuntime: async (req) => ({
      engine: req.engine ?? req.agentId ?? "zeroclaw",
      protocol: "local",
      model: req.model ?? null,
      reasoningEffort: req.reasoningEffort ?? null,
      cwd: req.cwd,
      allowedRoots: [req.cwd],
      sandboxBackend: "seatbelt",
      permissionMode: req.planMode ? "plan" : (req.permissionMode ?? "guarded"),
      planMode: Boolean(req.planMode || req.permissionMode === "plan"),
      appliedEnv: [],
      blockedEnv: [],
      mcpServers: (req.mcpServers ?? []).map((s) => ({
        name: s.name,
        transport: s.type ?? (s.url ? "http" : "stdio"),
        toolCount: null,
        source: "request",
      })),
      totalMcpTools: 0,
      ownMemoryMode: req.ownMemoryMode ?? "fdbase_managed",
      memoryHub: {
        state: req.memoryHubEnabled === false ? "disabled" : req.spaceId ? "active" : "unbound",
        bridged: req.memoryHubEnabled !== false && Boolean(req.spaceId),
        degradedToNoop: false,
        spaceId: req.spaceId ?? null,
        endpointUrl: req.memoryHubMcp?.endpointUrl ?? null,
        ownMemoryMode: req.ownMemoryMode ?? "fdbase_managed",
        sharedRisk: false,
      },
      trustedProxyActive: proxyConfig.enabled,
      configEpoch,
      effectScopes: {
        permissionMode: "immediate",
        planMode: "immediate",
        permissionRules: "immediate",
        model: "next_turn",
        reasoningEffort: "next_turn",
        ownMemoryMode: "next_turn",
        memoryHubMcp: "next_turn",
        env: "reconnect_required",
        mcpServers: "reconnect_required",
        networkProxy: "reconnect_required",
        customCaPath: "reconnect_required",
        allowedRoots: "reconnect_required",
      },
    }),
    harnessDiagnostics: async () => ({
      updatedAt: new Date().toISOString(),
      diagnostics: [],
      ownMemoryDescriptors: [],
    }),
    permissionRulesList: async (workspacePath) =>
      workspacePath ? rules.filter((r) => r.workspacePath === workspacePath) : [...rules],
    permissionRulesAdd: async (req) => {
      const rule: WorkspacePermissionRule = {
        id: `rule-${rules.length + 1}`,
        workspacePath: req.workspacePath,
        kind: req.kind,
        pattern: req.pattern,
        note: req.note ?? null,
        createdAt: new Date().toISOString(),
      };
      rules.push(rule);
      return rule;
    },
    permissionRulesRemove: async (ruleId) => {
      const idx = rules.findIndex((r) => r.id === ruleId);
      if (idx < 0) return false;
      rules.splice(idx, 1);
      return true;
    },
    networkProxyGet: async () => ({
      config: { ...proxyConfig },
      configEpoch,
      effectScope: "reconnect_required",
    }),
    networkProxySet: async (req) => {
      proxyConfig = { ...req, updatedAt: new Date().toISOString() };
      configEpoch += 1;
      return {
        config: { ...proxyConfig },
        configEpoch,
        effectScope: "reconnect_required",
      };
    },
    diagnosticsPreferencesPatch: async (patch) => {
      diagPrefs = { ...diagPrefs, ...patch };
      return { ...diagPrefs };
    },
    diagnosticsPendingCrashes: async () => [...pendingCrashes],
    diagnosticsSubmitCrash: async (crashId) => {
      pendingCrashes = pendingCrashes.filter((c) => c.crashId !== crashId);
      return { ok: true, crashId, ticketCode: `TEST-${crashId.slice(0, 6)}` };
    },
    diagnosticsDismissCrash: async (crashId) => {
      const before = pendingCrashes.length;
      pendingCrashes = pendingCrashes.filter((c) => c.crashId !== crashId);
      return pendingCrashes.length < before;
    },
    diagnosticsResetInstallId: async () => {
      diagPrefs = { ...diagPrefs, installId: `test-install-${Date.now()}` };
      return { ...diagPrefs };
    },
    fallbackClearHealth: async () => true,
    worktreeAudit: async (repoRoot) => ({
      repoRoot,
      entries: [],
      totalDiskBytes: 0,
      managedDiskBytes: 0,
      orphanCount: 0,
      prunableCount: 0,
    }),
    worktreeCleanupOrphans: async () => ({
      removedThreadIds: [],
      skippedOccupiedIds: [],
      pruned: true,
      freedBytes: 0,
    }),
    gitStage: async (repoRoot, paths) => ({
      ok: true,
      repoRoot,
      affectedPaths: paths ?? [],
      all: !paths || paths.length === 0,
    }),
    gitUnstage: async (repoRoot, paths) => ({
      ok: true,
      repoRoot,
      affectedPaths: paths ?? [],
      all: !paths || paths.length === 0,
    }),
    gitDiscard: async (repoRoot, opts) => ({
      ok: true,
      repoRoot,
      affectedPaths: opts?.paths ?? [],
      all: !opts?.paths || opts.paths.length === 0,
    }),
    gitCommit: async (repoRoot, message) => ({
      repoRoot,
      sha: "0000000000000000000000000000000000000000",
      shortSha: "0000000",
      message,
    }),
    gitCheckpointCreate: async (repoRoot, opts) => ({
      checkpointId: `ckpt-${Date.now()}`,
      repoRoot,
      headSha: "0000000000000000000000000000000000000000",
      label: opts?.label ?? null,
      createdAt: new Date().toISOString(),
      files: [],
    }),
    gitCheckpointRollback: async (_repoRoot, req) => ({
      checkpointId: req.checkpointId,
      dryRun: Boolean(req.dryRun),
      applied: !req.dryRun,
      headMatched: true,
      restoredFiles: [],
      removedFiles: [],
      conflicts: [],
    }),
    backgroundShellList: async () => [],
    backgroundShellTail: async (taskId) => ({
      taskId,
      running: false,
      exitCode: 0,
      totalBytes: 0,
      tailBytes: 0,
      truncated: false,
      watchdogKilled: false,
      content: "",
    }),
    backgroundShellCancel: async () => false,
    discoveryImportProbe: async () => ({
      probedAt: new Date().toISOString(),
      candidates: [],
      newCount: 0,
      conflictCount: 0,
      defaultConflictAction: "skip",
    }),
  };
}

/**
 * Builds a complete headless `NativeBridge` test double with deterministic in-memory defaults
 * for every Wave A/B native method, layered underneath optional `overrides`.
 */
export function createHeadlessNativeBridgeMock(
  overrides: Partial<NativeBridge> = {},
): NativeBridge {
  return {
    ...defaultBridge,
    ...createWaveAHeadlessTestDefaults(),
    ...overrides,
  };
}

let activeBridge: NativeBridge = defaultBridge;

/** Explicitly installs a test double in headless unit tests; pass `null` to restore real `fdbase-native`. */
export function setNativeBridgeForTest(mock: Partial<NativeBridge> | null): void {
  activeBridge = mock ? createHeadlessNativeBridgeMock(mock) : defaultBridge;
}

/** Alias kept for existing `*.test.tsx` / `*TestHarness.tsx` harnesses. */
export const setNativeBridgeMock = setNativeBridgeForTest;

/** Active zero-IPC `fdbase-native` client. */
export const nativeBridge: NativeBridge = new Proxy({} as NativeBridge, {
  get(_target, prop) {
    return (activeBridge as unknown as Record<string | symbol, unknown>)[prop];
  },
});
