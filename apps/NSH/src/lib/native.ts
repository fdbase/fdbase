/**
 * Zero-IPC bridge to `fdbase-native` Rust `nshm` crate (in-process `edge-core` + `edge-audio` +
 * `LocalServerSupervisor` + `cap-std` workspace handles + live PTY + Git ops + atomic prefs).
 *
 * ZERO production mock/fake-success fallbacks: if the native `Edge` module or method is missing,
 * every call rejects/throws `NativeBridgeUnavailableError`. Unit tests must explicitly register
 * test doubles via `setNativeBridgeForTest` / `setNativeBridgeMock` inside `*.test.tsx` harnesses.
 */
import * as rawFdbaseNative from "fdbase-native";
import {
  createSshTunnelHeadlessDefaults,
  type SshTunnelAction,
} from "./connectSshSupervisor";
import {
  createSpeechDictationHeadlessDefaults,
  type NativeAudioStartRequest,
} from "./nativeAudioHelpers";
import {
  createLocalePackHeadlessDefaults,
  type InstalledLocalePackFile,
  type LocalePacksListResponse,
  type LocalePackUninstallResponse,
} from "./nativeLocalePackHelpers";
import { createEventKitHeadlessDefaults, type EventKitCalendarInfo, type EventKitPullWindowResponse, type EventKitRequestAccessResponse, type EventKitStatusResponse } from "./eventkitSync";
export type { InstalledLocalePackFile, LocalePacksListResponse, LocalePackUninstallResponse };
import type {
  AddWorkspacePermissionRuleRequest,
  AudioDevice,
  AudioSpoolItem,
  AudioStatus,
  BackgroundShellInfo,
  BackgroundShellTail,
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
  DiagnosticsPreferencesPatch,
  DiscoveredLanService,
  EdgeEventEnvelope,
  EffectiveRuntimeSnapshot,
  ExternalMemoryExecuteRequest,
  ExternalMemoryRiskLine,
  ExternalMemoryScanItem,
  ExternalMemoryScanResult,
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
  ImportLocalProviderRequest,
  ImportLocalProviderResult,
  LocalAiProbeOptions,
  LocalCapabilities,
  LocalFileBase64Result,
  LocalFileUploadRequest,
  LocalImportDryRunRequest,
  LocalImportDryRunResult,
  LocalIntelligenceDiscoveryResult,
  LocalServerStatus,
  MemoryDriverProbeRequest,
  MemoryDriverStatus,
  MemoryDriverSwitchRequest,
  MemoryImportReport,
  MemoryKind,
  MemoryTier,
  NetworkProxyStateResponse,
  OidcLoginResult,
  OidcStartResult,
  PendingCrashReport,
  RedactedProviderCandidate,
  RemoteBackupSyncResult,
  RestoreSummary,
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
  UpdaterCheckRequest,
  UpdaterConfigRequest,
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

export interface NativeSpeechDictationStatus {
  available: boolean;
  active: boolean;
  generation: number;
  backend: string;
  locale?: string | null;
  transcript: string;
  helperPath?: string | null;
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

  // Atomic desktop prefs, locale pack plugins, diagnostics, trusted proxy/CA & safe OS shell plumbing
  appStateGet(): Promise<DesktopPrefs>;
  appStatePatch(patch: Partial<DesktopPrefs>): Promise<DesktopPrefs>;
  localePacksList(): Promise<LocalePacksListResponse>;
  localePackInstallJson(rawJson: string): Promise<InstalledLocalePackFile>;
  localePackInstallFile(sourcePath: string): Promise<InstalledLocalePackFile>;
  localePackInstallUrl(
    url: string,
    expectedSha256?: string | null,
  ): Promise<InstalledLocalePackFile>;
  localePackUninstall(localeOrPluginId: string): Promise<LocalePackUninstallResponse>;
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
  // External Memory Read-Only Scanner & Batch Importer (M7) + Local MemoryHub Driver (M5)
  scanExternalMemories?(workspaceRoots?: string[]): Promise<ExternalMemoryScanResult>;
  executeExternalMemoryImport?(req: ExternalMemoryExecuteRequest): Promise<MemoryImportReport>;
  memoryDriverStatus?(req?: MemoryDriverProbeRequest): Promise<MemoryDriverStatus>;
  memoryDriverSwitch?(req: MemoryDriverSwitchRequest): Promise<MemoryDriverStatus>;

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
  speechDictationStatus(): Promise<NativeSpeechDictationStatus>;
  speechDictationStart(opts?: { locale?: string }): Promise<NativeSpeechDictationStatus>;
  speechDictationStop(): Promise<NativeSpeechDictationStatus>;
  speechDictationCancel(): Promise<NativeSpeechDictationStatus>;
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
  nodeDiscover(forceRefresh?: boolean): Promise<LocalIntelligenceDiscoveryResult>;
  sshList(): Promise<SshNodeInfo[]>;
  sshUpsert(target: SshNodeUpsertInput): Promise<SshNodeInfo>;
  sshDelete(id: string): Promise<boolean>;
  sshProbe(id: string): Promise<SshNodeInfo>;
  sshTunnelInvoke(action: SshTunnelAction, payload?: Record<string, unknown>): Promise<unknown>;

  // Native Audio (PIPL hard-locked) & Watch Folders
  audioListDevices(): Promise<AudioDevice[]>;
  audioStatus(): Promise<AudioStatus>;
  audioStart(req: NativeAudioStartRequest): Promise<AudioStatus>;
  audioStop(): Promise<AudioStatus>;
  audioSpoolList(serverId: string): Promise<AudioSpoolItem[]>;
  audioSpoolRetry(serverId: string, id: string, meetingId?: string | null): Promise<void>;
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
  updaterConfigSet(req: UpdaterConfigRequest): Promise<DesktopUpdaterStatus>;
  updaterCheck(req?: UpdaterCheckRequest): Promise<DesktopUpdaterStatus>;
  updaterDownloadAndVerify(req?: UpdaterDownloadRequest): Promise<DesktopUpdaterStatus>;
  updaterTriggerRestart(req?: UpdaterRestartRequest): Promise<UpdaterRestartResult>;

  // P2-2 Portable PG17 + blobs encrypted backup, verify, restore & remote sync
  backupCreate(req: BackupCreateRequest): Promise<BackupSummary>;
  backupVerify(req: BackupVerifyRequest): Promise<BackupVerifyResult>;
  backupRestore(req: BackupRestoreRequest): Promise<RestoreSummary>;
  backupSyncRemote(req: BackupSyncRemoteRequest): Promise<RemoteBackupSyncResult>;

  // P3 macOS EventKit zero-IPC local calendar bridge
  calendarEventkitStatus(): Promise<EventKitStatusResponse>;
  calendarEventkitRequestAccess(): Promise<EventKitRequestAccessResponse>;
  calendarEventkitListCalendars(): Promise<EventKitCalendarInfo[]>;
  calendarEventkitPullWindow(calendarIds: string[] | null | undefined, startRfc3339: string, endRfc3339: string): Promise<EventKitPullWindowResponse>;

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
  localePacksList: () => invokeRaw<LocalePacksListResponse>("localePacksList", []),
  localePackInstallJson: (rawJson) =>
    invokeRaw<InstalledLocalePackFile>("localePackInstallJson", [rawJson]),
  localePackInstallFile: (sourcePath) =>
    invokeRaw<InstalledLocalePackFile>("localePackInstallFile", [sourcePath]),
  localePackInstallUrl: (url, expectedSha256) =>
    invokeRaw<InstalledLocalePackFile>("localePackInstallUrl", [url, expectedSha256 ?? null]),
  localePackUninstall: (localeOrPluginId) =>
    invokeRaw<LocalePackUninstallResponse>("localePackUninstall", [localeOrPluginId]),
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
  speechDictationStatus: () => invokeRaw<NativeSpeechDictationStatus>("speechDictationStatus", []),
  speechDictationStart: (opts) =>
    invokeRaw<NativeSpeechDictationStatus>("speechDictationStart", [
      opts ? JSON.stringify(opts) : null,
    ]),
  speechDictationStop: () => invokeRaw<NativeSpeechDictationStatus>("speechDictationStop", []),
  speechDictationCancel: () => invokeRaw<NativeSpeechDictationStatus>("speechDictationCancel", []),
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
  nodeDiscover: (forceRefresh) =>
    invokeRaw<LocalIntelligenceDiscoveryResult>("nodeDiscover", [forceRefresh ?? false]),
  sshList: () => invokeRaw<SshNodeInfo[]>("sshList", []),
  sshUpsert: (target) => invokeRaw<SshNodeInfo>("sshUpsert", [JSON.stringify(target)]),
  sshDelete: (id) => invokeRaw<boolean>("sshDelete", [id]),
  sshProbe: (id) => invokeRaw<SshNodeInfo>("sshProbe", [id]),
  sshTunnelInvoke: (action, payload) =>
    invokeRaw<unknown>("sshTunnelInvoke", [action, payload ? JSON.stringify(payload) : null]),

  audioListDevices: () => invokeRaw<AudioDevice[]>("audioListDevices", []),
  audioStatus: () => invokeRaw<AudioStatus>("audioStatus", []),
  audioStart: (req) =>
    invokeRaw<AudioStatus>("audioStart", [
      JSON.stringify({ ...req, enableCrossMeetingVoiceprint: false }),
    ]),
  audioStop: () => invokeRaw<AudioStatus>("audioStop", []),
  audioSpoolList: (serverId) => invokeRaw<AudioSpoolItem[]>("audioSpoolList", [serverId]),
  audioSpoolRetry: async (serverId, id, meetingId) => {
    await invokeRaw<void>("audioSpoolRetry", [serverId, id, meetingId ?? null]);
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

  localAiProbe: (opts) =>
    invokeRaw<RedactedProviderCandidate[]>("localAiProbe", [opts ? JSON.stringify(opts) : null]),
  localAiImportProvider: (req) =>
    invokeRaw<ImportLocalProviderResult>("localAiImportProvider", [JSON.stringify(req)]),

  updaterStatus: () => invokeRaw<DesktopUpdaterStatus>("updaterStatus", []),
  updaterConfigSet: (req) =>
    invokeRaw<DesktopUpdaterStatus>("updaterConfigSet", [JSON.stringify(req)]),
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

  calendarEventkitStatus: () => invokeRaw<EventKitStatusResponse>("calendarEventkitStatus", []),
  calendarEventkitRequestAccess: () => invokeRaw<EventKitRequestAccessResponse>("calendarEventkitRequestAccess", []),
  calendarEventkitListCalendars: () => invokeRaw<EventKitCalendarInfo[]>("calendarEventkitListCalendars", []),
  calendarEventkitPullWindow: (calendarIds, startRfc3339, endRfc3339) =>
    invokeRaw<EventKitPullWindowResponse>("calendarEventkitPullWindow", [calendarIds ? JSON.stringify(calendarIds) : null, startRfc3339, endRfc3339]),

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
    worktreeAudit: async (repoRoot) => ({ repoRoot, entries: [], totalDiskBytes: 0, managedDiskBytes: 0, orphanCount: 0, prunableCount: 0 }),
    worktreeCleanupOrphans: async () => ({ removedThreadIds: [], skippedOccupiedIds: [], pruned: true, freedBytes: 0 }),
    gitStage: async (repoRoot, paths) => ({ ok: true, repoRoot, affectedPaths: paths ?? [], all: !paths || paths.length === 0 }),
    gitUnstage: async (repoRoot, paths) => ({ ok: true, repoRoot, affectedPaths: paths ?? [], all: !paths || paths.length === 0 }),
    gitDiscard: async (repoRoot, opts) => ({ ok: true, repoRoot, affectedPaths: opts?.paths ?? [], all: !opts?.paths || opts.paths.length === 0 }),
    gitCommit: async (repoRoot, message) => ({ repoRoot, sha: "0000000000000000000000000000000000000000", shortSha: "0000000", message }),
    gitCheckpointCreate: async (repoRoot, opts) => ({ checkpointId: `ckpt-${Date.now()}`, repoRoot, headSha: "0000000000000000000000000000000000000000", label: opts?.label ?? null, createdAt: new Date().toISOString(), files: [] }),
    gitCheckpointRollback: async (_repoRoot, req) => ({ checkpointId: req.checkpointId, dryRun: Boolean(req.dryRun), applied: !req.dryRun, headMatched: true, restoredFiles: [], removedFiles: [], conflicts: [] }),
    backgroundShellList: async () => [],
    backgroundShellTail: async (taskId) => ({ taskId, running: false, exitCode: 0, totalBytes: 0, tailBytes: 0, truncated: false, watchdogKilled: false, content: "" }),
    backgroundShellCancel: async () => false,
    discoveryImportProbe: async () => ({ probedAt: new Date().toISOString(), candidates: [], newCount: 0, conflictCount: 0, defaultConflictAction: "skip" }),
    updaterConfigSet: async (req) => {
      const defUrl = "https://fdbase.com/releases/desktop-manifest.json";
      const customUrl = req.resetToDefault ? null : (req.manifestUrl?.trim() || null);
      const customKey = req.resetToDefault ? null : (req.manifestPublicKey?.trim() || null);
      return { phase: "idle", currentVersion: "1.0.0", latestVersion: null, updateAvailable: false, channel: "stable", notesMd: "", defaultSourceUrl: defUrl, customManifestUrl: customUrl, customManifestPublicKey: customKey, effectiveSourceUrl: customUrl ?? defUrl, hasPublicKey: Boolean(customKey) };
    },
    ...createSpeechDictationHeadlessDefaults(),
    ...createSshTunnelHeadlessDefaults(),
    ...createLocalePackHeadlessDefaults(),
    ...createEventKitHeadlessDefaults(),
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
