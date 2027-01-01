/**
 * Zero-IPC bridge to `fdbase-native` Rust `nshm` crate (in-process `edge-core` + `edge-audio` +
 * `LocalServerSupervisor` + `cap-std` workspace handles + live PTY + Git ops + atomic prefs).
 *
 * Production native methods reject/throw `NativeBridgeUnavailableError` when the `Edge` module
 * is missing. Newly-added Wave 1 inspection/read/optional capabilities degrade gracefully when a
 * headless test runtime runs against an older prebuilt native binary lacking those exports.
 * Unit tests can install explicit test doubles via `setNativeBridgeForTest` / `setNativeBridgeMock`.
 */
import * as rawFdbaseNative from "fdbase-native";
import type {
  AudioDevice,
  AudioSpoolItem,
  AudioStatus,
  ComputeNodeStatus,
  DeepLinkValidationResult,
  DesktopPrefs,
  DesktopSnapshot,
  DiagnosticsPreferences,
  DiscoveredLanService,
  EdgeEventEnvelope,
  ExternalMemoryExecuteRequest,
  ExternalMemoryRiskLine,
  ExternalMemoryScanItem,
  ExternalMemoryScanResult,
  FallbackProfile,
  FolderTrustLevel,
  GitCommitInfo,
  GitDiffResult,
  GitStatusInfo,
  HarnessAgentInfo,
  HarnessAgentUpsertInput,
  LocalCapabilities,
  LocalFileBase64Result,
  LocalFileUploadRequest,
  LocalIntelligenceDiscoveryResult,
  LocalServerStatus,
  MemoryDriverProbeRequest,
  MemoryDriverStatus,
  MemoryDriverSwitchRequest,
  MemoryImportReport,
  MemoryKind,
  MemoryTier,
  OidcLoginResult,
  OidcStartResult,
  RunStartRequest,
  ServerCertInspection,
  ServerProbeResult,
  ServerProfile,
  ShimSessionInfo,
  SshNodeInfo,
  SshNodeUpsertInput,
  TrustedFolder,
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

/* ── Wave 1 Native Capability Types (ZC-11,12,18,19,22,23,24,28,32) ────── */

export type OwnMemoryMode = "fdbase_managed" | "harness_own" | "both_warned";
export type PermissionMode = "ask" | "guarded" | "auto";
export type PermissionRuleKind = "bash_prefix" | "mcp_tool" | "tool_name";

export interface LocalHarnessMcpServerConfig {
  name: string;
  type?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface MemoryHubMcpBridgeConfig {
  endpointUrl: string;
  bearerToken?: string | null;
  spaceId: string;
}

export interface NativeRunStartRequest extends RunStartRequest {
  env?: Record<string, string>;
  mcpServers?: LocalHarnessMcpServerConfig[];
  externalSessionId?: string | null;
  ownMemoryMode?: OwnMemoryMode;
  strictSettingSources?: boolean;
  memoryHubMcp?: MemoryHubMcpBridgeConfig | null;
  reasoningEffort?: string | null;
  planMode?: boolean;
  permissionMode?: PermissionMode;
  keepaliveViaShim?: boolean;
  billingMode?: string | null;
  allowPersonalCliOptIn?: boolean;
  leaseEpoch?: number;
  externalMessageId?: string | null;
  timeoutMs?: number;
}

export interface RunRespondPermissionRequest {
  runId: string;
  requestId: string;
  decision: "approve_once" | "allow_once" | "allow_workspace" | "deny";
  reason?: string;
  serverId?: string;
}

export interface PermissionRule {
  id: string;
  workspaceRoot: string;
  kind: PermissionRuleKind;
  pattern: string;
  createdAt: string;
  note?: string | null;
}

export interface PermissionRuleUpsertInput {
  workspaceRoot: string;
  kind: PermissionRuleKind;
  pattern: string;
  note?: string | null;
}

export interface GitCommitResult {
  sha: string;
  shortSha: string;
  subject: string;
}

export interface TurnCheckpointCaptureRequest {
  repoRoot: string;
  turnId: string;
  files: string[];
}

export interface TurnCheckpointSealRequest {
  repoRoot: string;
  turnId: string;
}

export interface TurnCheckpointSnapshotSummary {
  turnId: string;
  repoRoot: string;
  capturedFiles: string[];
  skippedFiles: string[];
}

export interface TurnCheckpointFileStatus {
  path: string;
  existedBefore: boolean;
  preSha256?: string | null;
  expectedSha256?: string | null;
  currentSha256?: string | null;
  reason?: string | null;
}

export interface TurnCheckpointPreflightRequest {
  repoRoot: string;
  turnId: string;
  ignorePaths?: string[];
  expectedHashes?: Record<string, string>;
}

export interface TurnCheckpointPreflightResult {
  turnId: string;
  repoRoot: string;
  safeFiles: TurnCheckpointFileStatus[];
  unsafeFiles: TurnCheckpointFileStatus[];
  ignoredFiles: string[];
}

export interface TurnCheckpointRollbackRequest {
  repoRoot: string;
  turnId: string;
  ignorePaths?: string[];
  forcePaths?: string[];
  expectedHashes?: Record<string, string>;
}

export interface TurnCheckpointRollbackResult {
  turnId: string;
  restoredFiles: string[];
  removedFiles: string[];
  skippedUnsafeFiles: string[];
  ignoredFiles: string[];
}

export interface FallbackClearHealthResult {
  cleared: boolean;
  profiles?: FallbackProfile[];
}

export interface DiagnosticsPreferencesPatch {
  crashReportingEnabled?: boolean;
  telemetryEnabled?: boolean;
  offlineMode?: boolean;
  ingestUrl?: string;
}

export interface PendingCrashReport {
  crashId: string;
  fingerprint: string;
  source: string;
  appVersion: string;
  os: string;
  arch: string;
  message: string;
  stackTrace?: string | null;
  occurredAt: string;
  metadata?: Record<string, string>;
}

export interface SubmitCrashResponse {
  ok: boolean;
  crashId: string;
  ticketCode?: string | null;
  errorCode?: string | null;
}

export interface NetworkProxyConfig {
  enabled: boolean;
  httpProxy?: string | null;
  httpsProxy?: string | null;
  allProxy?: string | null;
  noProxy?: string | null;
  customCaPemPath?: string | null;
  /** Optional snake_case compatibility aliases for legacy callers. */
  http_proxy?: string;
  https_proxy?: string;
  all_proxy?: string;
  no_proxy?: string;
  custom_ca_pem_path?: string;
}

export interface NetworkProxySetResult {
  config: NetworkProxyConfig;
  configEpoch: number;
}

export interface RedactedEnvEntry {
  key: string;
  value: string;
  redacted: boolean;
  source: string;
}

export interface BlockedEnvEntry {
  key: string;
  reason: string;
}

export interface EffectiveMcpServerSummary {
  name: string;
  transport: string;
  source: string;
}

export interface InspectEffectiveRuntimeRequest {
  engine: string;
  cwd?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  planMode?: boolean;
  permissionMode?: PermissionMode | null;
  env?: Record<string, string>;
  mcpServers?: LocalHarnessMcpServerConfig[];
  ownMemoryMode?: OwnMemoryMode;
  strictSettingSources?: boolean;
  memoryHubMcp?: MemoryHubMcpBridgeConfig | null;
}

export interface EffectiveRuntimeSnapshot {
  engine: string;
  protocol: string;
  resolvedBinary?: string | null;
  workingDir: string;
  model?: string | null;
  reasoningEffort?: string | null;
  planMode: boolean;
  permissionMode: PermissionMode;
  folderTrustLevel?: FolderTrustLevel | null;
  ownMemoryMode: OwnMemoryMode;
  ownMemoryEffective: string;
  memoryHubMcpAttached: boolean;
  appliedEnv: RedactedEnvEntry[];
  blockedEnv: BlockedEnvEntry[];
  mcpServers: EffectiveMcpServerSummary[];
  networkProxy: NetworkProxyConfig;
  configEpoch: number;
  warnings?: string[];
}

export interface LocalImportCandidate {
  kind: string;
  provider: string;
  label: string;
  baseUrl?: string | null;
  model?: string | null;
  envVar?: string | null;
  detected: boolean;
}

export interface LocalImportScanResult {
  scannedAt: string;
  candidates: LocalImportCandidate[];
}

export type WorktreeHealthStatus = "ok" | "prunable" | "orphan_leftover";

export interface WorktreeHealthEntry {
  threadId: string;
  path: string;
  branch?: string | null;
  status: WorktreeHealthStatus;
  diskBytes: number;
  occupiedBy?: string | null;
}

export interface WorktreeScanReport {
  repoRoot: string;
  totalDiskBytes: number;
  entries: WorktreeHealthEntry[];
}

export interface WorktreePruneResult {
  removedOrphans: string[];
  skippedOccupied: string[];
  reclaimedBytes: number;
  prunedGitMetadata: boolean;
}

export interface WorktreeRemovalGateResult {
  blocked: boolean;
  occupiedBy: string | null;
  entry: WorktreeHealthEntry | null;
  report: WorktreeScanReport;
}

export interface WorktreeCreateInput {
  repoRoot: string;
  threadId: string;
  baseRef?: string;
  baseBranch?: string;
  /** Carry dirty tracked + safe untracked edits into the new worktree (ZC-24). */
  carryChanges?: boolean;
  /** Optional `.worktreeinclude` hint paths (repo `.worktreeinclude` is also applied natively). */
  worktreeInclude?: string[];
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
  diagnosticsPreferencesPatch(patch: DiagnosticsPreferencesPatch): Promise<DiagnosticsPreferences>;
  diagnosticsCrashesList(): Promise<PendingCrashReport[]>;
  diagnosticsCrashesSubmit(id: string, serverId?: string): Promise<SubmitCrashResponse>;
  diagnosticsCrashesDismiss(id: string): Promise<boolean>;
  diagnosticsResetInstallId(): Promise<DiagnosticsPreferences>;
  openExternal(url: string): Promise<boolean>;
  revealInFinder(path: string): Promise<boolean>;
  openLocalPath(path: string): Promise<boolean>;

  // Capability-hardened workspace I/O (`cap-std` + `FolderTrustStore`) & Git ops
  trustList(): Promise<TrustedFolder[]>;
  trustGrant(path: string, level: FolderTrustLevel, label?: string): Promise<TrustedFolder>;
  trustRevoke(path: string): Promise<boolean>;
  permissionRulesList(): Promise<PermissionRule[]>;
  permissionRulesUpsert(req: PermissionRuleUpsertInput): Promise<PermissionRule>;
  permissionRulesRemove(id: string): Promise<boolean>;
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
  gitStage(repoRoot: string, paths?: string[] | null): Promise<GitStatusInfo>;
  gitUnstage(repoRoot: string, paths?: string[] | null): Promise<GitStatusInfo>;
  gitDiscard(repoRoot: string, paths: string[]): Promise<GitStatusInfo>;
  gitCommit(repoRoot: string, message: string): Promise<GitCommitResult>;

  // Turn checkpoint snapshots & conflict-checked rollback (ZC-18)
  turnCheckpointCapture(req: TurnCheckpointCaptureRequest): Promise<TurnCheckpointSnapshotSummary>;
  turnCheckpointSeal(req: TurnCheckpointSealRequest): Promise<TurnCheckpointSnapshotSummary>;
  turnCheckpointPreflight(
    req: TurnCheckpointPreflightRequest,
  ): Promise<TurnCheckpointPreflightResult>;
  turnCheckpointRollback(
    req: TurnCheckpointRollbackRequest,
  ): Promise<TurnCheckpointRollbackResult>;
  /** Alias for `turnCheckpointRollback`. */
  turnCheckpointRewind(
    req: TurnCheckpointRollbackRequest,
  ): Promise<TurnCheckpointRollbackResult>;

  // Native Local File Upload & Base64 Preview (O_NOFOLLOW + sensitive denylist + <=25 MiB)
  uploadLocalFile(req: LocalFileUploadRequest): Promise<Record<string, unknown>>;
  readLocalFileBase64(filePath: string, maxBytes?: number | null): Promise<LocalFileBase64Result>;
  // External Memory Read-Only Scanner & Batch Importer (M7) + Local MemoryHub Driver (M5)
  scanExternalMemories?(workspaceRoots?: string[]): Promise<ExternalMemoryScanResult>;
  executeExternalMemoryImport?(req: ExternalMemoryExecuteRequest): Promise<MemoryImportReport>;
  memoryDriverStatus?(req?: MemoryDriverProbeRequest): Promise<MemoryDriverStatus>;
  memoryDriverSwitch?(req: MemoryDriverSwitchRequest): Promise<MemoryDriverStatus>;

  // Agent Harness, Runs, Runtime Inspector, Network Proxy, Discovery, Fallback, Usage, PTY, Shim, Worktrees
  harnessRegistry(): Promise<HarnessAgentInfo[]>;
  harnessUpsertAgent(req: HarnessAgentUpsertInput): Promise<HarnessAgentInfo>;
  harnessRemoveAgent(id: string): Promise<boolean>;
  harnessInspectEffectiveRuntime(
    req: InspectEffectiveRuntimeRequest,
  ): Promise<EffectiveRuntimeSnapshot>;
  networkProxyGet(): Promise<NetworkProxyConfig>;
  networkProxySet(cfg: NetworkProxyConfig): Promise<NetworkProxySetResult>;
  discoveryRedetect(): Promise<LocalIntelligenceDiscoveryResult>;
  discoveryScanLocalModels(): Promise<LocalImportScanResult>;
  runStart(req: NativeRunStartRequest): Promise<{ runId: string; [key: string]: unknown }>;
  runSteer(runId: string, prompt: string, mode?: string): Promise<void>;
  runCancel(runId: string, reason?: string): Promise<void>;
  runRespondPermission(req: RunRespondPermissionRequest): Promise<void>;
  fallbackStatus(): Promise<FallbackProfile[]>;
  fallbackSetProfiles(profiles: FallbackProfile[]): Promise<{ profiles: FallbackProfile[] }>;
  fallbackClearHealth(profileId?: string): Promise<FallbackClearHealthResult>;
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
  worktreeCreate(req: WorktreeCreateInput): Promise<WorktreeInfo>;
  worktreeDiff(repoRoot: string, threadId: string): Promise<WorktreeDiffResult>;
  worktreeCleanup(req: {
    repoRoot: string;
    threadId: string;
    force?: boolean;
    deleteBranch?: boolean;
  }): Promise<void>;
  worktreeScan(repoRoot: string): Promise<WorktreeScanReport>;
  worktreeCheckRemovalGate(
    repoRoot: string,
    threadId?: string,
  ): Promise<WorktreeRemovalGateResult>;
  worktreeCleanOrphans(repoRoot: string): Promise<WorktreePruneResult>;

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
  nodeDiscover(forceRefresh?: boolean): Promise<LocalIntelligenceDiscoveryResult>;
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

function hasRawMethod(method: string): boolean {
  const edge = getRawEdge();
  return typeof edge?.[method] === "function";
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

function normalizeNetworkProxyConfig(raw: unknown): NetworkProxyConfig {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const httpProxy =
    typeof obj.httpProxy === "string"
      ? obj.httpProxy
      : typeof obj.http_proxy === "string"
        ? obj.http_proxy
        : null;
  const httpsProxy =
    typeof obj.httpsProxy === "string"
      ? obj.httpsProxy
      : typeof obj.https_proxy === "string"
        ? obj.https_proxy
        : null;
  const allProxy =
    typeof obj.allProxy === "string"
      ? obj.allProxy
      : typeof obj.all_proxy === "string"
        ? obj.all_proxy
        : null;
  const noProxy =
    typeof obj.noProxy === "string"
      ? obj.noProxy
      : typeof obj.no_proxy === "string"
        ? obj.no_proxy
        : null;
  const customCaPemPath =
    typeof obj.customCaPemPath === "string"
      ? obj.customCaPemPath
      : typeof obj.custom_ca_pem_path === "string"
        ? obj.custom_ca_pem_path
        : null;
  const enabled =
    typeof obj.enabled === "boolean"
      ? obj.enabled
      : Boolean(httpProxy || httpsProxy || allProxy || customCaPemPath);
  return {
    enabled,
    httpProxy,
    httpsProxy,
    allProxy,
    noProxy,
    customCaPemPath,
    http_proxy: httpProxy ?? "",
    https_proxy: httpsProxy ?? "",
    all_proxy: allProxy ?? "",
    no_proxy: noProxy ?? "",
    custom_ca_pem_path: customCaPemPath ?? "",
  };
}

function toRustNetworkProxyPayload(cfg: NetworkProxyConfig): Record<string, unknown> {
  const httpProxy = (cfg.httpProxy ?? cfg.http_proxy ?? "").trim() || null;
  const httpsProxy = (cfg.httpsProxy ?? cfg.https_proxy ?? "").trim() || null;
  const allProxy = (cfg.allProxy ?? cfg.all_proxy ?? "").trim() || null;
  const noProxy = (cfg.noProxy ?? cfg.no_proxy ?? "").trim() || null;
  const customCaPemPath = (cfg.customCaPemPath ?? cfg.custom_ca_pem_path ?? "").trim() || null;
  const enabled =
    typeof cfg.enabled === "boolean"
      ? cfg.enabled
      : Boolean(httpProxy || httpsProxy || allProxy || customCaPemPath);
  return {
    enabled,
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(allProxy ? { allProxy } : {}),
    ...(noProxy ? { noProxy } : {}),
    ...(customCaPemPath ? { customCaPemPath } : {}),
  };
}

function normalizeWorktreeHealthEntry(raw: unknown): WorktreeHealthEntry {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawStatus = String(obj.status ?? "ok");
  const status: WorktreeHealthStatus =
    rawStatus === "prunable" || rawStatus === "orphan_leftover" ? rawStatus : "ok";
  return {
    threadId: String(obj.threadId ?? obj.thread_id ?? ""),
    path: String(obj.path ?? obj.worktreePath ?? obj.worktree_path ?? ""),
    branch: typeof obj.branch === "string" ? obj.branch : null,
    status,
    diskBytes: Number(obj.diskBytes ?? obj.disk_bytes ?? 0) || 0,
    occupiedBy:
      typeof obj.occupiedBy === "string"
        ? obj.occupiedBy
        : typeof obj.occupied_by === "string"
          ? obj.occupied_by
          : null,
  };
}

function normalizeWorktreeScanReport(raw: unknown, fallbackRepoRoot: string): WorktreeScanReport {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawEntries = Array.isArray(obj.entries) ? obj.entries : [];
  const entries = rawEntries.map(normalizeWorktreeHealthEntry);
  const totalDiskBytes =
    typeof obj.totalDiskBytes === "number"
      ? obj.totalDiskBytes
      : typeof obj.total_disk_bytes === "number"
        ? obj.total_disk_bytes
        : entries.reduce((sum, e) => sum + e.diskBytes, 0);
  return {
    repoRoot: String(obj.repoRoot ?? obj.repo_root ?? fallbackRepoRoot),
    totalDiskBytes,
    entries,
  };
}

function normalizeMemoryKind(raw: unknown): MemoryKind {
  switch (String(raw ?? "").toLowerCase()) {
    case "preference":
      return "preference";
    case "decision":
      return "decision";
    case "procedure":
      return "procedure";
    case "episode":
      return "episode";
    default:
      return "fact";
  }
}

function normalizeMemoryTier(raw: unknown): MemoryTier {
  return String(raw ?? "").toLowerCase() === "hot_index" ? "hot_index" : "cold_note";
}

function normalizeSourceKind(raw: unknown): ExternalMemoryScanItem["source_kind"] {
  switch (String(raw ?? "").toLowerCase()) {
    case "claude_md":
      return "claude_md";
    case "agents_md":
      return "agents_md";
    default:
      return "claude_memory";
  }
}

/** Normalizes Rust `MemoryImportScanResult` (camelCase) or pre-normalized TS scan results into `ExternalMemoryScanResult`. */
export function normalizeNativeExternalScanResult(
  raw: unknown,
  requestedRoots: string[] = [],
): ExternalMemoryScanResult {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (Array.isArray(obj.items)) {
    return {
      scanned_roots: Array.isArray(obj.scanned_roots)
        ? obj.scanned_roots.map(String)
        : requestedRoots,
      items: obj.items as ExternalMemoryScanItem[],
      bridge_mode: obj.bridge_mode === "fallback" ? "fallback" : "native",
      warning: typeof obj.warning === "string" ? obj.warning : null,
      scanned_files: typeof obj.scanned_files === "number" ? obj.scanned_files : undefined,
      total_candidates: typeof obj.total_candidates === "number" ? obj.total_candidates : undefined,
      redacted_count: typeof obj.redacted_count === "number" ? obj.redacted_count : undefined,
      blocked_count: typeof obj.blocked_count === "number" ? obj.blocked_count : undefined,
      truncated_file_count:
        typeof obj.truncated_file_count === "number" ? obj.truncated_file_count : undefined,
      warnings: Array.isArray(obj.warnings) ? obj.warnings.map(String) : undefined,
    };
  }

  const rawCandidates = Array.isArray(obj.candidates) ? obj.candidates : [];
  const items: ExternalMemoryScanItem[] = rawCandidates
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
    .map((c, idx) => {
      const content = String(c.content ?? "");
      const redactedMatches = Array.isArray(c.redactedMatches)
        ? c.redactedMatches.map(String)
        : Array.isArray(c.redacted_matches)
          ? c.redacted_matches.map(String)
          : [];
      const blockedReasons = Array.isArray(c.blockedReasons)
        ? c.blockedReasons.map(String)
        : Array.isArray(c.blocked_reasons)
          ? c.blocked_reasons.map(String)
          : [];
      const rawRiskLines = Array.isArray(c.riskLines)
        ? c.riskLines
        : Array.isArray(c.risk_lines)
          ? c.risk_lines
          : [];
      const riskLines: ExternalMemoryRiskLine[] = rawRiskLines
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
        .map((r) => ({
          line_number: Number(r.lineNumber ?? r.line_number ?? 1),
          kind: String(r.kind ?? "") === "redacted" ? "redacted" : "blocked",
          reason: String(r.reason ?? ""),
          preview: String(r.preview ?? ""),
        }));

      if (riskLines.length === 0) {
        const preview = content.split("\n")[0]?.slice(0, 120) ?? "";
        for (const rule of redactedMatches) {
          riskLines.push({ line_number: 1, kind: "redacted", reason: rule, preview });
        }
        for (const reason of blockedReasons) {
          riskLines.push({ line_number: 1, kind: "blocked", reason, preview });
        }
      }

      const sourcePath = String(c.sourcePath ?? c.source_path ?? "");
      const sourceLabel = String(c.sourceLabel ?? c.source_label ?? "");
      const summaryLine = String(c.summaryLine ?? c.summary_line ?? "");
      const title =
        summaryLine || sourceLabel || sourcePath.split("/").pop() || `candidate-${idx + 1}`;
      const sizeBytes = Number(c.sizeBytes ?? c.size_bytes ?? content.length);
      const blocked = blockedReasons.length > 0 || c.selected === false;

      return {
        id: String(c.id ?? `imp-${idx}`),
        source_kind: normalizeSourceKind(c.sourceKind ?? c.source_kind),
        source_path: sourcePath,
        source_uri: String(c.sourceUri ?? c.source_uri ?? ""),
        source_label: sourceLabel || sourcePath,
        topic_path: String(c.topicPath ?? c.topic_path ?? "imported"),
        title,
        summary_line: summaryLine || title,
        tier: normalizeMemoryTier(c.tier),
        category: normalizeMemoryKind(c.kind ?? c.category),
        raw_content: content,
        sanitized_content: content,
        content_fingerprint: String(c.contentFingerprint ?? c.content_fingerprint ?? ""),
        size_bytes: Number.isFinite(sizeBytes) ? sizeBytes : content.length,
        truncated: Boolean(c.truncated),
        truncation_notice:
          typeof c.truncationNotice === "string"
            ? c.truncationNotice
            : typeof c.truncation_notice === "string"
              ? c.truncation_notice
              : null,
        redacted_matches: redactedMatches,
        blocked_reasons: blockedReasons,
        risk_lines: riskLines,
        blocked,
        selected: typeof c.selected === "boolean" ? c.selected : !blocked,
      };
    });

  const warnings = Array.isArray(obj.warnings) ? obj.warnings.map(String) : [];
  return {
    scanned_roots: requestedRoots,
    items,
    bridge_mode: "native",
    warning: warnings.length > 0 ? warnings.join("；") : null,
    scanned_files: Number(obj.scannedFiles ?? obj.scanned_files ?? 0),
    total_candidates: Number(obj.totalCandidates ?? obj.total_candidates ?? items.length),
    redacted_count: Number(obj.redactedCount ?? obj.redacted_count ?? 0),
    blocked_count: Number(obj.blockedCount ?? obj.blocked_count ?? 0),
    truncated_file_count: Number(obj.truncatedFileCount ?? obj.truncated_file_count ?? 0),
    warnings,
  };
}

/** Converts a TS `ExternalMemoryScanItem` back into Rust `CandidateMemoryItem` camelCase wire format. */
export function toNativeCandidateMemoryItem(
  item: ExternalMemoryScanItem,
): Record<string, unknown> {
  return {
    id: item.id,
    sourceKind: item.source_kind,
    sourcePath: item.source_path,
    sourceUri:
      item.source_uri ||
      `external://import/${item.source_kind}/${encodeURIComponent(item.title)}`,
    sourceLabel: item.source_label || item.source_path,
    topicPath: item.topic_path,
    kind: item.category,
    tier: item.tier,
    summaryLine: item.summary_line || item.title,
    content: item.sanitized_content.trim(),
    sizeBytes: item.size_bytes,
    contentFingerprint: item.content_fingerprint || "",
    redactedMatches:
      item.redacted_matches ??
      item.risk_lines.filter((r) => r.kind === "redacted").map((r) => r.reason),
    blockedReasons:
      item.blocked_reasons ??
      item.risk_lines.filter((r) => r.kind === "blocked").map((r) => r.reason),
    riskLines: item.risk_lines.map((r) => ({
      lineNumber: r.line_number,
      kind: r.kind === "redacted" ? "redacted" : "injection",
      reason: r.reason,
      preview: r.preview,
    })),
    truncated: item.truncated,
    truncationNotice: item.truncation_notice ?? null,
    selected: !item.blocked,
  };
}

/** Normalizes Rust `MemoryImportReport` (camelCase) or TS snake_case report into `MemoryImportReport`. */
export function normalizeNativeMemoryImportReport(raw: unknown): MemoryImportReport {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    imported_count: Number(obj.importedCount ?? obj.imported_count ?? 0),
    dedup_skipped_count: Number(
      obj.dedupedCount ?? obj.dedup_skipped_count ?? obj.deduped_count ?? 0,
    ),
    tombstone_skipped_count: Number(
      obj.tombstoneSkippedCount ?? obj.tombstone_skipped_count ?? 0,
    ),
    blocked_count: Number(obj.blockedCount ?? obj.blocked_count ?? 0),
    redacted_line_count: Number(
      obj.redactedCount ?? obj.redacted_line_count ?? obj.redacted_count ?? 0,
    ),
    errors: Array.isArray(obj.errors) ? obj.errors.map(String) : undefined,
  };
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
  diagnosticsPreferencesPatch: async (patch) => {
    if (!hasRawMethod("diagnosticsPreferencesPatch")) {
      const current = await activeBridge.diagnosticsPreferences().catch(() => ({
        installId: "",
        crashReportingEnabled: false,
        telemetryEnabled: false,
        offlineMode: true,
        ingestUrl: "",
        lastTelemetrySentAt: null,
      }));
      return { ...current, ...patch };
    }
    return invokeRaw<DiagnosticsPreferences>("diagnosticsPreferencesPatch", [
      JSON.stringify(patch),
    ]);
  },
  diagnosticsCrashesList: async () => {
    if (!hasRawMethod("diagnosticsCrashesList")) return [];
    const raw = await invokeRaw<{ crashes?: PendingCrashReport[] } | PendingCrashReport[]>(
      "diagnosticsCrashesList",
      [],
    );
    return Array.isArray(raw) ? raw : Array.isArray(raw?.crashes) ? raw.crashes : [];
  },
  diagnosticsCrashesSubmit: async (id, serverId) => {
    if (!hasRawMethod("diagnosticsCrashesSubmit")) {
      return { ok: false, crashId: id, errorCode: "NATIVE_METHOD_UNAVAILABLE" };
    }
    return invokeRaw<SubmitCrashResponse>("diagnosticsCrashesSubmit", [id, serverId ?? null]);
  },
  diagnosticsCrashesDismiss: async (id) => {
    if (!hasRawMethod("diagnosticsCrashesDismiss")) return false;
    return invokeRaw<boolean>("diagnosticsCrashesDismiss", [id]);
  },
  diagnosticsResetInstallId: async () => {
    if (!hasRawMethod("diagnosticsResetInstallId")) {
      return activeBridge.diagnosticsPreferences().catch(() => ({
        installId: "",
        crashReportingEnabled: false,
        telemetryEnabled: false,
        offlineMode: true,
        ingestUrl: "",
        lastTelemetrySentAt: null,
      }));
    }
    return invokeRaw<DiagnosticsPreferences>("diagnosticsResetInstallId", []);
  },
  openExternal: (url) => invokeRaw<boolean>("openExternal", [url]),
  revealInFinder: (path) => invokeRaw<boolean>("revealInFinder", [path]),
  openLocalPath: (path) => invokeRaw<boolean>("openLocalPath", [path]),

  trustList: () => invokeRaw<TrustedFolder[]>("trustList", []),
  trustGrant: (path, level, label) =>
    invokeRaw<TrustedFolder>("trustGrant", [path, level, label ?? null]),
  trustRevoke: (path) => invokeRaw<boolean>("trustRevoke", [path]),
  permissionRulesList: async () => {
    if (!hasRawMethod("trustPermissionRulesList")) return [];
    const raw = await invokeRaw<{ rules?: PermissionRule[] } | PermissionRule[]>(
      "trustPermissionRulesList",
      [],
    );
    return Array.isArray(raw) ? raw : Array.isArray(raw?.rules) ? raw.rules : [];
  },
  permissionRulesUpsert: async (req) => {
    if (!hasRawMethod("trustPermissionRulesAdd")) {
      return {
        id: `perm-fallback-${Date.now()}`,
        workspaceRoot: req.workspaceRoot,
        kind: req.kind,
        pattern: req.pattern,
        createdAt: new Date().toISOString(),
        note: req.note ?? null,
      };
    }
    return invokeRaw<PermissionRule>("trustPermissionRulesAdd", [JSON.stringify(req)]);
  },
  permissionRulesRemove: async (id) => {
    if (!hasRawMethod("trustPermissionRulesRevoke")) return false;
    return invokeRaw<boolean>("trustPermissionRulesRevoke", [id]);
  },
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
  gitStage: async (repoRoot, paths) => {
    if (!hasRawMethod("gitStage")) {
      throw new NativeBridgeUnavailableError("gitStage");
    }
    const pathsArg = paths && paths.length > 0 ? JSON.stringify(paths) : null;
    return invokeRaw<GitStatusInfo>("gitStage", [repoRoot, pathsArg]);
  },
  gitUnstage: async (repoRoot, paths) => {
    if (!hasRawMethod("gitUnstage")) {
      throw new NativeBridgeUnavailableError("gitUnstage");
    }
    const pathsArg = paths && paths.length > 0 ? JSON.stringify(paths) : null;
    return invokeRaw<GitStatusInfo>("gitUnstage", [repoRoot, pathsArg]);
  },
  gitDiscard: async (repoRoot, paths) => {
    if (!hasRawMethod("gitDiscard")) {
      throw new NativeBridgeUnavailableError("gitDiscard");
    }
    return invokeRaw<GitStatusInfo>("gitDiscard", [repoRoot, JSON.stringify(paths)]);
  },
  gitCommit: async (repoRoot, message) => {
    if (!hasRawMethod("gitCommit")) {
      throw new NativeBridgeUnavailableError("gitCommit");
    }
    return invokeRaw<GitCommitResult>("gitCommit", [repoRoot, message]);
  },

  turnCheckpointCapture: async (req) => {
    if (!hasRawMethod("turnCheckpointCapture")) {
      return {
        turnId: req.turnId,
        repoRoot: req.repoRoot,
        capturedFiles: [],
        skippedFiles: req.files,
      };
    }
    return invokeRaw<TurnCheckpointSnapshotSummary>("turnCheckpointCapture", [JSON.stringify(req)]);
  },
  turnCheckpointSeal: async (req) => {
    if (!hasRawMethod("turnCheckpointSeal")) {
      return {
        turnId: req.turnId,
        repoRoot: req.repoRoot,
        capturedFiles: [],
        skippedFiles: [],
      };
    }
    return invokeRaw<TurnCheckpointSnapshotSummary>("turnCheckpointSeal", [JSON.stringify(req)]);
  },
  turnCheckpointPreflight: async (req) => {
    if (!hasRawMethod("turnCheckpointPreflight")) {
      return {
        turnId: req.turnId,
        repoRoot: req.repoRoot,
        safeFiles: [],
        unsafeFiles: [],
        ignoredFiles: req.ignorePaths ?? [],
      };
    }
    return invokeRaw<TurnCheckpointPreflightResult>("turnCheckpointPreflight", [
      JSON.stringify(req),
    ]);
  },
  turnCheckpointRollback: async (req) => {
    if (!hasRawMethod("turnCheckpointRollback")) {
      return {
        turnId: req.turnId,
        restoredFiles: [],
        removedFiles: [],
        skippedUnsafeFiles: [],
        ignoredFiles: req.ignorePaths ?? [],
      };
    }
    return invokeRaw<TurnCheckpointRollbackResult>("turnCheckpointRollback", [JSON.stringify(req)]);
  },
  turnCheckpointRewind: (req) => activeBridge.turnCheckpointRollback(req),

  harnessRegistry: () => invokeRaw<HarnessAgentInfo[]>("harnessRegistry", []),
  harnessUpsertAgent: (req) =>
    invokeRaw<HarnessAgentInfo>("harnessUpsertAgent", [JSON.stringify(req)]),
  harnessRemoveAgent: (id) => invokeRaw<boolean>("harnessRemoveAgent", [id]),
  harnessInspectEffectiveRuntime: async (req) => {
    if (!hasRawMethod("harnessInspectEffectiveRuntime")) {
      return {
        engine: req.engine,
        protocol: "unknown",
        resolvedBinary: null,
        workingDir: req.cwd ?? ".",
        model: req.model ?? null,
        reasoningEffort: req.reasoningEffort ?? null,
        planMode: Boolean(req.planMode),
        permissionMode: req.permissionMode ?? "guarded",
        folderTrustLevel: null,
        ownMemoryMode: req.ownMemoryMode ?? "fdbase_managed",
        ownMemoryEffective: req.ownMemoryMode ?? "fdbase_managed",
        memoryHubMcpAttached: Boolean(req.memoryHubMcp),
        appliedEnv: [],
        blockedEnv: [],
        mcpServers: [],
        networkProxy: normalizeNetworkProxyConfig(null),
        configEpoch: 0,
        warnings: [],
      };
    }
    const raw = await invokeRaw<EffectiveRuntimeSnapshot>("harnessInspectEffectiveRuntime", [
      JSON.stringify(req),
    ]);
    return {
      ...raw,
      networkProxy: normalizeNetworkProxyConfig(raw?.networkProxy),
    };
  },
  networkProxyGet: async () => {
    if (!hasRawMethod("networkProxyGet")) {
      return normalizeNetworkProxyConfig(null);
    }
    const raw = await invokeRaw<unknown>("networkProxyGet", []);
    return normalizeNetworkProxyConfig(raw);
  },
  networkProxySet: async (cfg) => {
    const payload = toRustNetworkProxyPayload(cfg);
    if (!hasRawMethod("networkProxySet")) {
      return {
        config: normalizeNetworkProxyConfig(payload),
        configEpoch: 0,
      };
    }
    const raw = await invokeRaw<{ config?: unknown; configEpoch?: number }>("networkProxySet", [
      JSON.stringify(payload),
    ]);
    return {
      config: normalizeNetworkProxyConfig(raw?.config ?? raw),
      configEpoch: Number(raw?.configEpoch ?? 0) || 0,
    };
  },
  discoveryRedetect: async () => {
    if (!hasRawMethod("nodeDiscover")) {
      return {
        discovered_at: new Date().toISOString(),
        installed_agents: [],
        cli_agents: [],
        local_models: [],
        local_asr: null,
      };
    }
    return invokeRaw<LocalIntelligenceDiscoveryResult>("nodeDiscover", [true]);
  },
  discoveryScanLocalModels: async () => {
    if (!hasRawMethod("discoveryScanImportCandidates")) {
      return {
        scannedAt: new Date().toISOString(),
        candidates: [],
      };
    }
    return invokeRaw<LocalImportScanResult>("discoveryScanImportCandidates", []);
  },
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
  fallbackClearHealth: async (profileId) => {
    if (!hasRawMethod("fallbackClearHealth")) {
      const profiles = await activeBridge.fallbackStatus().catch(() => [] as FallbackProfile[]);
      return { cleared: false, profiles };
    }
    const res = await invokeRaw<{ cleared?: boolean }>("fallbackClearHealth", [
      profileId ?? null,
    ]);
    const profiles = await activeBridge.fallbackStatus().catch(() => [] as FallbackProfile[]);
    return {
      cleared: Boolean(res?.cleared ?? true),
      profiles,
    };
  },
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
  worktreeScan: async (repoRoot) => {
    if (!hasRawMethod("worktreeScan")) {
      return {
        repoRoot,
        totalDiskBytes: 0,
        entries: [],
      };
    }
    const raw = await invokeRaw<unknown>("worktreeScan", [repoRoot]);
    return normalizeWorktreeScanReport(raw, repoRoot);
  },
  worktreeCheckRemovalGate: async (repoRoot, threadId) => {
    const report = await activeBridge.worktreeScan(repoRoot).catch(() => ({
      repoRoot,
      totalDiskBytes: 0,
      entries: [] as WorktreeHealthEntry[],
    }));
    const entry = threadId
      ? report.entries.find((e) => e.threadId === threadId) ?? null
      : report.entries.find((e) => Boolean(e.occupiedBy)) ?? null;
    const occupiedBy = entry?.occupiedBy ?? null;
    return {
      blocked: Boolean(occupiedBy),
      occupiedBy,
      entry,
      report,
    };
  },
  worktreeCleanOrphans: async (repoRoot) => {
    if (!hasRawMethod("worktreePruneOrphans")) {
      return {
        removedOrphans: [],
        skippedOccupied: [],
        reclaimedBytes: 0,
        prunedGitMetadata: false,
      };
    }
    const raw = await invokeRaw<Record<string, unknown>>("worktreePruneOrphans", [repoRoot]);
    return {
      removedOrphans: Array.isArray(raw?.removedOrphans)
        ? raw.removedOrphans.map(String)
        : Array.isArray(raw?.removed_orphans)
          ? raw.removed_orphans.map(String)
          : [],
      skippedOccupied: Array.isArray(raw?.skippedOccupied)
        ? raw.skippedOccupied.map(String)
        : Array.isArray(raw?.skipped_occupied)
          ? raw.skipped_occupied.map(String)
          : [],
      reclaimedBytes: Number(raw?.reclaimedBytes ?? raw?.reclaimed_bytes ?? 0) || 0,
      prunedGitMetadata: Boolean(raw?.prunedGitMetadata ?? raw?.pruned_git_metadata ?? true),
    };
  },

  nodeStatus: (serverId) => invokeRaw<ComputeNodeStatus>("nodeStatus", [serverId ?? null]),
  nodeSetEnabled: (enabled, serverId) =>
    invokeRaw<ComputeNodeStatus>("nodeSetEnabled", [enabled, serverId ?? null]),
  nodeSetCapabilities: (req) =>
    invokeRaw<ComputeNodeStatus>("nodeSetCapabilities", [JSON.stringify(req)]),
  nodeBind: (req) => invokeRaw<ComputeNodeStatus>("nodeBind", [JSON.stringify(req)]),
  nodeDiscover: (forceRefresh) =>
    invokeRaw<LocalIntelligenceDiscoveryResult>("nodeDiscover", [forceRefresh ?? false]),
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
  scanExternalMemories: async (workspaceRoots) => {
    const raw = await invokeRaw<unknown>("memoryImportScan", [
      JSON.stringify({
        includeClaudeHome: true,
        workspaceDirs: workspaceRoots ?? [],
      }),
    ]);
    return normalizeNativeExternalScanResult(raw, workspaceRoots ?? []);
  },
  executeExternalMemoryImport: async (req) => {
    const payload = {
      spaceId: req.spaceId,
      ...(req.serverId ? { serverId: req.serverId } : {}),
      ...(req.serverUrl ? { serverUrl: req.serverUrl } : {}),
      ...(req.authToken ? { authToken: req.authToken } : {}),
      ...(req.pinnedSpkiSha256 ? { pinnedSpkiSha256: req.pinnedSpkiSha256 } : {}),
      ...(typeof req.timeoutMs === "number" ? { timeoutMs: req.timeoutMs } : {}),
      items: req.items.map(toNativeCandidateMemoryItem),
    };
    const raw = await invokeRaw<unknown>("memoryImportExecute", [JSON.stringify(payload)]);
    return normalizeNativeMemoryImportReport(raw);
  },
  memoryDriverStatus: (req) =>
    invokeRaw<MemoryDriverStatus>("memoryDriverStatus", [req ? JSON.stringify(req) : null]),
  memoryDriverSwitch: (req) =>
    invokeRaw<MemoryDriverStatus>("memoryDriverSwitch", [JSON.stringify(req)]),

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
