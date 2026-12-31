/** Sandboxed least-privilege preload script for remote FDBase server views (`dist/preload-remote.cjs`). */
import type * as T from "./ipc-types.js";
import type { ParsedFDBDeepLink } from "./security.js"; const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const VALID_DECISIONS = new Set<string>(["allow", "allow_once", "allow_always", "deny"]);
const VALID_AUDIO_CONSENT_MODES = new Set<string>(["explicit_banner", "announced_notice", "local_private"]);
const VALID_OS_COMMANDS = new Set<string>(["go-home", "toggle-command-palette", "toggle-zen-mode", "focus-search",
  "nav-back", "nav-forward"]);
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/; const reqStr = (v: unknown, n: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`[INVALID_INPUT] ${n}`); return v.trim(); };
const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const sOpt = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const nOpt = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const sArr = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
const sMap = (v: unknown): Record<string, string> | undefined => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined; const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val; return out; };
const def = <O extends Record<string, unknown>>(o: O) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const validateRootArg = (dirPath: string): string => { const t = reqStr(dirPath, "dirPath");
  if (CONTROL_CHAR_RE.test(t) || t.split(/[\\/]+/).some((s) => s === "..")) throw new Error("[INVALID_INPUT] dirPath");
  return t; }; function sanitizeCaps(raw: unknown): T.LocalCapabilitiesPatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("[INVALID_INPUT] patch");
  const o = raw as Record<string, unknown>, out: Record<string, boolean> = {};
  for (const k of ["localFiles", "localCliAgents", "localModelBridge"]) {
    if (typeof o[k] === "boolean") out[k] = o[k] as boolean; } return out as T.LocalCapabilitiesPatch; }
export const REMOTE_IPC_CHANNELS = Object.freeze({
  GET_APP_INFO: "fdbase:app:info", GET_ACTIVE_SERVER: "fdbase:servers:active", GET_SERVER_META: "fdbase:server:meta",
  OPEN_SERVER_LAUNCHER: "fdbase:servers:open-launcher", OPEN_DESKTOP_PREFERENCES: "fdbase:shell:open-preferences",
  SET_TOP_CHROME_VISIBLE: "fdbase:shell:set-top-chrome-visible",
  START_OIDC_LOGIN: "fdbase:auth:oidc-start", REDEEM_OIDC_CODE: "fdbase:auth:oidc-redeem",
  CANCEL_OIDC_LOGIN: "fdbase:auth:oidc-cancel", BIND_SERVER_VFS_TOKEN: "fdbase:auth:bind-vfs-token",
  GET_COMPUTE_STATUS: "fdbase:compute:status", SET_COMPUTE_ENABLED: "fdbase:compute:set-enabled",
  LIST_ALLOWED_ROOTS: "fdbase:compute:allowed-roots:list", REMOVE_ALLOWED_ROOT: "fdbase:compute:allowed-roots:remove",
  SELECT_ALLOWED_ROOT: "fdbase:compute:allowed-roots:select", GET_LOCAL_CAPABILITIES: "fdbase:compute:tool-groups:get",
  SET_LOCAL_CAPABILITIES: "fdbase:compute:tool-groups:set",
  DISCOVER_LOCAL_INTELLIGENCE: "fdbase:discover-local-intelligence",
  BIND_NODE_CREDENTIALS: "fdbase:compute:bind-credentials", GET_NODE_BINDING_STATUS: "fdbase:compute:binding-status",
  START_LOCAL_RUN: "fdbase:local-run:start", STEER_LOCAL_RUN: "fdbase:local-run:steer",
  CANCEL_LOCAL_RUN: "fdbase:local-run:cancel", RESPOND_LOCAL_PERMISSION: "fdbase:local-run:permission",
  GET_COMPANION_STATUS: "fdbase:companion:status", SYNC_COMPANION: "fdbase:companion:sync",
  UNSYNC_COMPANION: "fdbase:companion:unsync", CACHE_AND_OPEN_FILE: "fdbase:file-cache:open",
  GET_FILE_CACHE_STATS: "fdbase:file-cache:stats", CLEAR_FILE_CACHE: "fdbase:file-cache:clear",
  GET_EDGE_DESKTOP_SNAPSHOT: "fdbase:edge:desktop-snapshot", INGEST_DROPPED_FILES: "fdbase:edge:drop-ingest",
  GET_AUDIO_DEVICES: "fdbase:audio:devices", START_NATIVE_RECORDING: "fdbase:audio:start",
  STOP_NATIVE_RECORDING: "fdbase:audio:stop", LIST_SPOOLED_AUDIO: "fdbase:audio:spool-list",
  RETRY_SPOOLED_AUDIO: "fdbase:audio:spool-retry", DELETE_SPOOLED_AUDIO: "fdbase:audio:spool-delete",
  LIST_MEETING_SESSIONS: "fdbase:audio:meeting-sessions",
  COPY_COMPLIANCE_NOTICE: "fdbase:audio:copy-compliance-notice", OPEN_EXTERNAL: "fdbase:shell:open-external",
  NOTIFY_NATIVE: "fdbase:notify:native", UPDATE_CHECK: "fdbase:update:check",
  UPDATE_DOWNLOAD: "fdbase:update:download", UPDATE_INSTALL: "fdbase:update:install",
  GET_UPDATE_STATE: "fdbase:update:state", EVENT_DEEP_LINK: "fdbase:event:deep-link",
  EVENT_COMPUTE_STATE: "fdbase:event:compute-state", EVENT_LOCAL_RUN_EVENT: "fdbase:event:local-run",
  EVENT_LOCAL_RUN_SYNC_STATUS: "fdbase:event:local-run-sync", EVENT_RECORDING_LEVEL: "fdbase:event:recording-level",
  EVENT_AUDIO_SEGMENT_READY: "fdbase:event:audio-segment-ready",
  EVENT_MEETING_DETECTED: "fdbase:event:meeting-detected", EVENT_TOP_CHROME_STATE: "fdbase:event:top-chrome-state",
  EVENT_OS_COMMAND: "fdbase:event:os-command", EVENT_DROP_INGEST_PROGRESS: "fdbase:event:drop-ingest-progress",
  EVENT_UPDATE_STATE: "fdbase:event:update-state",
  HARNESS_GET_REGISTRY: "fdb:harness:registry:get", HARNESS_UPSERT_AGENT: "fdb:harness:upsert-agent",
  HARNESS_REMOVE_AGENT: "fdb:harness:remove-agent", TRUST_PICK_DIRECTORY: "fdb:trust:pick-directory",
  TRUST_LIST_FOLDERS: "fdb:trust:folders:list",
  TRUST_GRANT_FOLDER: "fdb:trust:folders:grant", TRUST_REVOKE_FOLDER: "fdb:trust:folders:revoke",
  TRUST_CHECK_FOLDER: "fdb:trust:folders:check", WORKTREE_CREATE: "fdb:worktree:create",
  WORKTREE_LIST: "fdb:worktree:list", WORKTREE_DIFF: "fdb:worktree:diff",
  WORKTREE_CLEANUP: "fdb:worktree:cleanup", PTY_SPAWN: "fdb:pty:spawn", PTY_LIST: "fdb:pty:list",
  PTY_WRITE: "fdb:pty:write", PTY_RESIZE: "fdb:pty:resize", PTY_CLOSE: "fdb:pty:close",
  WORKBENCH_OPEN: "fdb:workbench:open", WORKBENCH_CONTEXT: "fdb:workbench:context",
  SHIM_SPAWN: "fdb:shim:spawn", SHIM_LIST: "fdb:shim:list", SHIM_RESOLVE_HITL: "fdb:shim:hitl:resolve",
  SHIM_SIGNAL: "fdb:shim:signal", FALLBACK_GET_STATUS: "fdb:fallback:status:get",
  FALLBACK_SET_PROFILES: "fdb:fallback:profiles:set", FALLBACK_CLEAR_HEALTH: "fdb:fallback:health:clear",
  USAGE_GET_LIMITS: "fdb:usage:limits:get", USAGE_RECORD: "fdb:usage:record",
  SSH_LIST_NODES: "fdb:ssh:nodes:list", SSH_UPSERT_NODE: "fdb:ssh:nodes:upsert",
  SSH_REMOVE_NODE: "fdb:ssh:nodes:remove", SSH_PROBE_NODE: "fdb:ssh:nodes:probe",
  VOICE_GET_STATUS: "fdb:voice:dictation:status", VOICE_DISPATCH: "fdb:voice:dictation:dispatch",
  LOCAL_STATUS: "fdb:local:status", LOCAL_START: "fdb:local:start",
  LOCAL_BOOTSTRAP_SESSION: "fdb:local:bootstrap-session", SHELL_OPEN_LAUNCHER: "fdb:shell:open-launcher",
  WORKBENCH_LIST_SERVERS: "fdb:workbench:servers", WORKBENCH_SWITCH_SERVER: "fdb:workbench:switch-server" } as const);
type ClearCacheRes = { readonly ok: boolean; readonly clearedFiles: number; readonly freedBytes: number };
type TopChromeEvt = T.TopChromeStateEventIPC;
type MeetingSessionsRes = { readonly sessions: readonly T.DetectedMeetingSession[]; readonly autoRecordStarted: false };
export interface PageLifecycleTargetLike {
  addEventListener?(event: "pagehide", listener: () => void): void;
  removeEventListener?(event: "pagehide", listener: () => void): void;
}
const TERMINAL_RUN_KINDS = new Set(["done", "completed", "error", "failed", "cancelled"]);
export function resolveDesktopPlatform(): string {
  return typeof process !== "undefined" && typeof process.platform === "string" ? process.platform : "unknown"; }
export function createRemotePreloadBridge(
  ipc: T.IpcRendererLike, webUtils?: T.WebUtilsLike, lifecycleTarget?: PageLifecycleTargetLike,
) {
  const safe = <R>(fn: () => Promise<R>): Promise<R> => { try { return fn(); } catch (e) { return Promise.reject(e); }
  }; const inv = <R>(ch: string, ...a: unknown[]) => ipc.invoke(ch, ...a) as Promise<R>;
  const g = <R>(ch: string) => () => inv<R>(ch);
  const byStr = <R>(ch: string, n: string) => (v: string) => safe(() => inv<R>(ch, reqStr(v, n)));
  const disposers = new Set<() => void>(), activeRuns = new Set<string>(), C = REMOTE_IPC_CHANNELS;
  const trackSub = (ch: string, w: (e: T.IpcRendererEventLike, ...a: unknown[]) => void): (() => void) => {
    ipc.on(ch, w);
    const unsub = () => { if (!disposers.delete(unsub)) return; ipc.removeListener(ch, w); };
    disposers.add(unsub); return unsub; };
  const on = <P>(ch: string, key: string) => (fn: (p: P) => void): (() => void) => {
    if (typeof fn !== "function") return () => {};
    const w = (_e: unknown, p: unknown) => {
      if (!p || typeof p !== "object" || !Object.hasOwn(p, key)) return;
      if (ch === C.EVENT_LOCAL_RUN_EVENT) {
        const rec = p as { runId?: unknown; kind?: unknown; type?: unknown };
        const k = typeof rec.kind === "string" ? rec.kind : typeof rec.type === "string" ? rec.type : "";
        if (typeof rec.runId === "string" && TERMINAL_RUN_KINDS.has(k)) activeRuns.delete(rec.runId); }
      fn(p as P); };
    return trackSub(ch, w); };
  const cleanupActiveStreams = () => {
    for (const unsub of [...disposers]) unsub(); disposers.clear();
    for (const runId of [...activeRuns]) {
      activeRuns.delete(runId); void ipc.invoke(C.CANCEL_LOCAL_RUN, runId, "pagehide").catch(() => {}); } };
  const hostTarget = lifecycleTarget ?? (typeof globalThis !== "undefined"
    ? (globalThis as unknown as PageLifecycleTargetLike) : undefined);
  hostTarget?.addEventListener?.("pagehide", cleanupActiveStreams);
  return Object.freeze({
    getAppInfo: g<T.DesktopAppInfo>(C.GET_APP_INFO), getActiveServer: g<T.ServerSummary | null>(C.GET_ACTIVE_SERVER),
    getServerMeta: g<T.ServerMetaIPC | null>(C.GET_SERVER_META),
    openServerLauncher: g<boolean>(C.OPEN_SERVER_LAUNCHER), showServerSwitcher: g<boolean>(C.OPEN_SERVER_LAUNCHER),
    openDesktopPreferences: g<boolean>(C.OPEN_DESKTOP_PREFERENCES), cancelOIDCLogin: g<boolean>(C.CANCEL_OIDC_LOGIN),
    startOIDCLogin: byStr<T.OidcLoginResult>(C.START_OIDC_LOGIN, "providerSlug"),
    redeemManualOidcCode: byStr<T.OidcLoginResult>(C.REDEEM_OIDC_CODE, "code"),
    bindServerVfsToken: (tok: string) => safe(() => { const clean = reqStr(tok, "token");
      if (clean.length > 4096 || CONTROL_CHAR_RE.test(clean)) throw new Error("[INVALID_INPUT] token");
      return inv<T.BindVfsTokenResult>(C.BIND_SERVER_VFS_TOKEN, clean); }),
    getComputeNodeStatus: g<T.ComputeNodeSnapshot>(C.GET_COMPUTE_STATUS),
    setComputeNodeEnabled: (e: boolean) => inv<T.ComputeNodeSnapshot>(C.SET_COMPUTE_ENABLED, Boolean(e)),
    listAllowedRoots: g<T.AllowedRootsSnapshot>(C.LIST_ALLOWED_ROOTS),
    removeAllowedRoot: (d: string) => safe(() => inv<T.AllowedRootsSnapshot>(C.REMOVE_ALLOWED_ROOT,
      validateRootArg(d))), selectAllowedRoot: g<T.SelectAllowedRootResult>(C.SELECT_ALLOWED_ROOT),
    getLocalCapabilities: g<T.LocalCapabilities>(C.GET_LOCAL_CAPABILITIES),
    setLocalCapabilities: (p: T.LocalCapabilitiesPatch) => safe(() =>
      inv<T.LocalCapabilities>(C.SET_LOCAL_CAPABILITIES, sanitizeCaps(p))),
    discoverLocalIntelligence: g<T.LocalIntelligenceDiscoveryResult>(C.DISCOVER_LOCAL_INTELLIGENCE),
    bindNodeCredentials: (i: T.BindNodeCredentialsInput) => safe(() => inv<T.NodeBindingStatus>(C.BIND_NODE_CREDENTIALS,
      { slug: reqStr(i?.slug, "slug"), nodeToken: reqStr(i?.nodeToken, "nodeToken") })),
    getNodeBindingStatus: g<T.NodeBindingStatus>(C.GET_NODE_BINDING_STATUS),
    startLocalRun: (i: T.LocalRunStartInput) => safe(() => {
      const runId = reqStr(i?.runId, "runId"); activeRuns.add(runId);
      return inv<T.LocalRunStartResult>(C.START_LOCAL_RUN, def({
        runId, engine: reqStr(i?.engine, "engine"), prompt: reqStr(i?.prompt, "prompt"),
        conversationId: sOpt(i?.conversationId), cwd: sOpt(i?.cwd), billingMode: sOpt(i?.billingMode),
        allowPersonalCliOptIn: i?.allowPersonalCliOptIn !== undefined ? Boolean(i.allowPersonalCliOptIn) : undefined,
        leaseEpoch: nOpt(i?.leaseEpoch), externalMessageId: sOpt(i?.externalMessageId), timeoutMs: nOpt(i?.timeoutMs),
        args: sArr(i?.args) })).catch((err) => { activeRuns.delete(runId); throw err; }); }),
    steerLocalRun: (r: string, p: string) => safe(() => inv<boolean>(C.STEER_LOCAL_RUN, reqStr(r, "runId"),
      reqStr(p, "prompt"))),
    cancelLocalRun: (r: string, reason?: string) => safe(() => {
      const runId = reqStr(r, "runId"); activeRuns.delete(runId);
      return inv<boolean>(C.CANCEL_LOCAL_RUN, runId, sOpt(reason)); }),
    respondLocalPermission: (i: T.LocalPermissionResponseInput) => safe(() => {
      if (!i || typeof i.decision !== "string" || !VALID_DECISIONS.has(i.decision))
        throw new Error("[INVALID_INPUT] decision");
      return inv<boolean>(C.RESPOND_LOCAL_PERMISSION, def({ runId: reqStr(i.runId, "runId"),
        requestId: reqStr(i.requestId, "requestId"), decision: i.decision, nonce: sOpt(i.nonce),
        reason: sOpt(i.reason) })); }), onLocalRunEvent: on<T.LocalRunEvent>(C.EVENT_LOCAL_RUN_EVENT, "runId"),
    onLocalRunSyncStatus: on<T.LocalRunSyncStatus>(C.EVENT_LOCAL_RUN_SYNC_STATUS, "runId"),
    getCompanionStatus: g<T.CompanionStatus>(C.GET_COMPANION_STATUS),
    syncCompanion: (i?: T.CompanionSyncInput) => inv<T.CompanionSyncResult>(C.SYNC_COMPANION, def({
      targets: sArr(i?.targets), patToken: sOpt(i?.patToken), tokenId: sOpt(i?.tokenId) })),
    unsyncCompanion: (t?: readonly string[]) => inv<T.CompanionSyncResult>(C.UNSYNC_COMPANION, sArr(t)),
    cacheAndOpenFile: (i: T.CacheOpenFileInput) => safe(() => {
      if (i?.sha256 !== undefined && (typeof i.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(i.sha256)))
        throw new Error("[INVALID_INPUT] sha256");
      return inv<T.CacheOpenFileResult>(C.CACHE_AND_OPEN_FILE, def({ url: reqStr(i?.url, "url"),
        filename: reqStr(i?.filename, "filename"), sha256: i?.sha256 || undefined,
        revealOnly: i?.revealOnly ? true : undefined })); }),
    getFileCacheStats: g<T.FileCacheStats>(C.GET_FILE_CACHE_STATS),
    clearFileCache: g<ClearCacheRes>(C.CLEAR_FILE_CACHE),
    getEdgeDesktopSnapshot: g<T.EdgeDesktopSnapshot>(C.GET_EDGE_DESKTOP_SNAPSHOT),
    ingestDroppedFiles: (files: readonly unknown[], opts?: T.DesktopDropIngestOptions) => safe(() => {
      if (!Array.isArray(files) || !files.length || files.length > 64) throw new Error("[INVALID_INPUT] files");
      const out: T.DesktopDropFileSpec[] = [];
      for (const f of files) { const p = webUtils?.getPathForFile?.(f);
        if (typeof p === "string" && p.trim() && !CONTROL_CHAR_RE.test(p)) {
          const rn = optStr((f as { webkitRelativePath?: unknown; name?: unknown } | null)?.name);
          out.push(rn ? { localPath: p.trim(), relativeName: rn } : { localPath: p.trim() }); } }
      if (!out.length) throw new Error("[INVALID_INPUT] files");
      return inv<T.DesktopDropIngestResult>(C.INGEST_DROPPED_FILES, def({
        spaceSlug: optStr(opts?.spaceSlug) ?? "personal", remotePrefix: optStr(opts?.remotePrefix), files: out })); }),
    onDropIngestProgress: on<T.DesktopDropProgressEvent>(C.EVENT_DROP_INGEST_PROGRESS, "jobId"),
    getAudioDevices: g<readonly T.AudioDeviceInfo[]>(C.GET_AUDIO_DEVICES),
    startNativeRecording: (i?: T.NativeRecordingStartInput) => safe(() => { const cm = i?.consentMode;
      if (cm !== undefined && (typeof cm !== "string" || !VALID_AUDIO_CONSENT_MODES.has(cm)))
        throw new Error("[INVALID_INPUT] consentMode");
      if ((i as Record<string, unknown> | undefined)?.["enableCrossMeetingVoiceprint"] === true)
        throw new Error("[INVALID_INPUT] enableCrossMeetingVoiceprint");
      const bid = optStr(i?.targetProcessBundleId);
      if (bid && !BUNDLE_ID_RE.test(bid)) throw new Error("[INVALID_INPUT] targetProcessBundleId");
      return inv<T.NativeRecordingStatus>(C.START_NATIVE_RECORDING, def({ title: optStr(i?.title),
        spaceSlug: optStr(i?.spaceSlug), deviceName: optStr(i?.deviceName),
        captureMode: i?.captureMode === "mic" || i?.captureMode === "system_and_mic" ? i.captureMode : undefined,
        encodeFlac: i?.encodeFlac !== undefined ? Boolean(i.encodeFlac) : undefined, consentMode: cm || undefined,
        targetProcessBundleId: bid })); }),
    stopNativeRecording: g<T.NativeRecordingStopResult>(C.STOP_NATIVE_RECORDING),
    listMeetingSessions: g<MeetingSessionsRes>(C.LIST_MEETING_SESSIONS),
    copyComplianceNotice: (locale?: string) => inv<T.ComplianceNoticeResult>(C.COPY_COMPLIANCE_NOTICE, optStr(locale)),
    onRecordingLevel: on<T.RecordingLevelFrame>(C.EVENT_RECORDING_LEVEL, "rmsLinear"),
    onAudioSegmentReady: on<T.AudioSegmentChunk>(C.EVENT_AUDIO_SEGMENT_READY, "segmentSeq"),
    onMeetingDetected: on<T.DetectedMeetingSession>(C.EVENT_MEETING_DETECTED, "appId"),
    listSpooledAudio: g<readonly T.SpooledAudioEntry[]>(C.LIST_SPOOLED_AUDIO),
    retrySpooledAudio: byStr<T.EdgeRetrySpooledAudioResult>(C.RETRY_SPOOLED_AUDIO, "id"),
    deleteSpooledAudio: byStr<boolean>(C.DELETE_SPOOLED_AUDIO, "id"),
    openExternal: byStr<boolean>(C.OPEN_EXTERNAL, "url"),
    notifyNative: (p: T.NotifyNativeInput) => safe(() => inv<boolean>(C.NOTIFY_NATIVE, def({
      title: reqStr(p?.title, "title"), body: reqStr(p?.body, "body"), routePath: optStr(p?.routePath),
      tag: optStr(p?.tag), category: optStr(p?.category), force: p?.force ? true : undefined }))),
    onDeepLink: on<ParsedFDBDeepLink>(C.EVENT_DEEP_LINK, "routePath"),
    onComputeNodeState: on<T.ComputeNodeSnapshot>(C.EVENT_COMPUTE_STATE, "state"),
    onTopChromeChange: on<TopChromeEvt>(C.EVENT_TOP_CHROME_STATE, "hasTopChrome"),
    setTopChromeVisible: (v: boolean) => inv<TopChromeEvt>(C.SET_TOP_CHROME_VISIBLE, Boolean(v)),
    onOsCommand: (fn: (ev: T.DesktopOsCommandEventIPC) => void): (() => void) => {
      if (typeof fn !== "function") return () => {};
      const w = (_e: unknown, p: unknown) => {
        const c = p && typeof p === "object" ? (p as { command?: unknown }).command : undefined;
        if (typeof c === "string" && VALID_OS_COMMANDS.has(c)) fn({ command: c as T.DesktopOsCommand }); };
      return trackSub(C.EVENT_OS_COMMAND, w); },
    getUpdateState: g<T.DesktopUpdateState>(C.GET_UPDATE_STATE),
    checkForUpdates: (o?: T.UpdateCheckOptions) => inv<T.DesktopUpdateState>(C.UPDATE_CHECK,
      typeof o?.feedUrl === "string" ? { feedUrl: o.feedUrl } : undefined),
    downloadUpdate: g<T.DesktopUpdateState>(C.UPDATE_DOWNLOAD),
    installUpdate: g<T.UpdateInstallResult>(C.UPDATE_INSTALL),
    onUpdateState: on<T.DesktopUpdateState>(C.EVENT_UPDATE_STATE, "status"),
    getHarnessRegistry: g<T.HarnessRegistrySnapshotIPC>(C.HARNESS_GET_REGISTRY),
    upsertHarnessAgent: (i: T.UpsertHarnessAgentInputIPC) => safe(() => inv<T.AcpRegistryAgentIPC>(
      C.HARNESS_UPSERT_AGENT, def({ id: reqStr(i?.id, "id"), name: optStr(i?.name), command: optStr(i?.command),
        binary: optStr(i?.binary), args: sArr(i?.args), homepage: optStr(i?.homepage) }))),
    removeHarnessAgent: byStr<boolean>(C.HARNESS_REMOVE_AGENT, "id"),
    pickLocalDirectory: g<string | null>(C.TRUST_PICK_DIRECTORY),
    listTrustedFolders: g<readonly T.TrustedFolderEntryIPC[]>(C.TRUST_LIST_FOLDERS),
    grantFolderTrust: (i: T.GrantFolderTrustInputIPC) => safe(() => inv<T.TrustedFolderEntryIPC>(C.TRUST_GRANT_FOLDER,
      def({ path: reqStr(i?.path, "path"), trustLevel: reqStr(i?.trustLevel, "trustLevel"),
        label: optStr(i?.label), note: optStr(i?.note) }))),
    revokeFolderTrust: byStr<boolean>(C.TRUST_REVOKE_FOLDER, "path"),
    checkFolderTrust: (p: string, lvl?: T.FolderTrustLevelIPC) => safe(() => inv<T.FolderTrustCheckResultIPC>(
      C.TRUST_CHECK_FOLDER, reqStr(p, "path"), optStr(lvl))),
    createWorktree: (i: T.WorktreeCreateInputIPC) => safe(() => inv<T.WorktreeThreadInfoIPC>(C.WORKTREE_CREATE,
      def({ repoRoot: reqStr(i?.repoRoot, "repoRoot"), threadId: reqStr(i?.threadId, "threadId"),
        baseRef: optStr(i?.baseRef), branchPrefix: optStr(i?.branchPrefix) }))),
    listWorktrees: byStr<readonly T.WorktreeThreadInfoIPC[]>(C.WORKTREE_LIST, "repoRoot"),
    diffWorktree: (r: string, t: string) => safe(() => inv<T.WorktreeDiffSummaryIPC>(C.WORKTREE_DIFF,
      reqStr(r, "repoRoot"), reqStr(t, "threadId"))),
    cleanupWorktree: (i: T.WorktreeCleanupInputIPC) => safe(() => inv<T.WorktreeCleanupResultIPC>(C.WORKTREE_CLEANUP,
      def({ repoRoot: reqStr(i?.repoRoot, "repoRoot"), threadId: reqStr(i?.threadId, "threadId"),
        force: i?.force !== undefined ? Boolean(i.force) : undefined,
        deleteBranch: i?.deleteBranch !== undefined ? Boolean(i.deleteBranch) : undefined }))),
    spawnPty: (i: T.PtySpawnInputIPC) => safe(() => inv<T.PtySessionInfoIPC>(C.PTY_SPAWN, def({
      command: reqStr(i?.command, "command"), args: sArr(i?.args), cwd: optStr(i?.cwd), env: sMap(i?.env),
      cols: nOpt(i?.cols), rows: nOpt(i?.rows), sessionId: optStr(i?.sessionId) }))),
    listPtySessions: g<readonly T.PtySessionInfoIPC[]>(C.PTY_LIST),
    writePtyInput: (id: string, input: string) => safe(() => {
      if (typeof input !== "string") throw new Error("[INVALID_INPUT] input");
      return inv<boolean>(C.PTY_WRITE, reqStr(id, "sessionId"), input); }),
    resizePty: (id: string, cols: number, rows: number) => safe(() => inv<boolean>(C.PTY_RESIZE,
      reqStr(id, "sessionId"), cols, rows)),
    closePty: byStr<boolean>(C.PTY_CLOSE, "sessionId"),
    openEmbeddedWorkbench: (serverId?: string) => inv<boolean>(C.WORKBENCH_OPEN, optStr(serverId)),
    getWorkbenchContext: g<T.WorkbenchContextIPC>(C.WORKBENCH_CONTEXT),
    spawnShimSession: (i: T.ShimSpawnInputIPC) => safe(() => inv<T.ShimSessionInfoIPC>(C.SHIM_SPAWN, def({
      command: reqStr(i?.command, "command"), args: sArr(i?.args),
      cwd: reqStr(i?.cwd, "cwd"), sessionId: optStr(i?.sessionId) }))),
    listShimSessions: g<readonly T.ShimSessionInfoIPC[]>(C.SHIM_LIST),
    resolveShimHitl: (id: string, reqId: string, d: T.ShimHitlDecisionIPC) => safe(() => inv<boolean>(
      C.SHIM_RESOLVE_HITL, reqStr(id, "sessionId"), reqStr(reqId, "requestId"), reqStr(d, "decision"))),
    signalShimSession: (id: string, sig: T.ShimSignalIPC) => safe(() => inv<boolean>(C.SHIM_SIGNAL,
      reqStr(id, "sessionId"), reqStr(sig, "signal"))),
    getFallbackStatus: g<T.FallbackStatusIPC>(C.FALLBACK_GET_STATUS),
    setFallbackProfiles: (profiles: readonly T.FallbackProfileIPC[]) => safe(() => {
      if (!Array.isArray(profiles)) throw new Error("[INVALID_INPUT] profiles");
      return inv<T.FallbackStatusIPC>(C.FALLBACK_SET_PROFILES, profiles); }),
    clearFallbackHealth: byStr<boolean>(C.FALLBACK_CLEAR_HEALTH, "profileId"),
    getUsageLimits: g<T.UsageLimitsResponseIPC>(C.USAGE_GET_LIMITS),
    recordUsage: (i: T.UsageRecordInputIPC) => safe(() => inv<boolean>(C.USAGE_RECORD, def({
      provider: reqStr(i?.provider, "provider"), profileId: optStr(i?.profileId), model: optStr(i?.model),
      billingMode: optStr(i?.billingMode), inputTokens: nOpt(i?.inputTokens), outputTokens: nOpt(i?.outputTokens),
      cacheReadTokens: nOpt(i?.cacheReadTokens), cacheWriteTokens: nOpt(i?.cacheWriteTokens),
      costUsd: nOpt(i?.costUsd) }))),
    listSshNodes: g<readonly T.SshNodeTargetIPC[]>(C.SSH_LIST_NODES),
    upsertSshNode: (t: T.SshNodeTargetIPC) => safe(() => inv<T.SshNodeTargetIPC>(C.SSH_UPSERT_NODE, def({
      id: reqStr(t?.id, "id"), label: reqStr(t?.label, "label"), host: reqStr(t?.host, "host"),
      port: nOpt(t?.port), user: optStr(t?.user), identityFile: optStr(t?.identityFile),
      remoteSocketPath: reqStr(t?.remoteSocketPath, "remoteSocketPath"),
      strictHostKey: optStr(t?.strictHostKey), tags: sArr(t?.tags) }))),
    removeSshNode: byStr<boolean>(C.SSH_REMOVE_NODE, "id"),
    probeSshNode: byStr<T.SshNodeProbeResultIPC>(C.SSH_PROBE_NODE, "id"),
    getVoiceDictationStatus: g<T.VoiceDictationStatusIPC>(C.VOICE_GET_STATUS),
    dispatchVoiceDictation: (i: T.VoiceDictationDispatchInputIPC) => safe(() => inv<T.VoiceDictationDispatchResultIPC>(
      C.VOICE_DISPATCH, def({ transcript: reqStr(i?.transcript, "transcript"),
        targetSessionId: optStr(i?.targetSessionId), targetKind: optStr(i?.targetKind),
        language: optStr(i?.language),
        autoSubmit: i?.autoSubmit !== undefined ? Boolean(i.autoSubmit) : undefined }))),
    getLocalStatus: g<T.LocalInstanceStatusIPC>(C.LOCAL_STATUS),
    startLocalInstance: g<T.LocalInstanceStatusIPC>(C.LOCAL_START),
    bootstrapLocalSession: g<T.LocalBootstrapSessionResultIPC>(C.LOCAL_BOOTSTRAP_SESSION),
    openLauncher: g<boolean>(C.SHELL_OPEN_LAUNCHER),
    listWorkbenchServers: g<T.WorkbenchServersSnapshotIPC>(C.WORKBENCH_LIST_SERVERS),
    switchWorkbenchServer: byStr<boolean>(C.WORKBENCH_SWITCH_SERVER, "serverId") }); }
export type FDBaseRemoteDesktopBridge = ReturnType<typeof createRemotePreloadBridge>;
export function exposeRemoteBridge(
  cb: T.ContextBridgeLike, ipc: T.IpcRendererLike, webUtils?: T.WebUtilsLike,
  lifecycleTarget?: PageLifecycleTargetLike,
): FDBaseRemoteDesktopBridge {
  const b = createRemotePreloadBridge(ipc, webUtils, lifecycleTarget);
  cb.exposeInMainWorld("fdbase", Object.freeze({ platform: resolveDesktopPlatform() }));
  cb.exposeInMainWorld("fdbaseDesktop", b); return b; }
if (typeof process !== "undefined" && Boolean(process.versions?.["electron"]) && typeof require === "function") {
  const e = require("electron") as {
    contextBridge: T.ContextBridgeLike; ipcRenderer: T.IpcRendererLike; webUtils?: T.WebUtilsLike; };
  exposeRemoteBridge(e.contextBridge, e.ipcRenderer, e.webUtils); }
