/** Sandboxed preload script exclusively for `fdb-app://shell` (`dist/preload-shell.cjs`). */
import type * as T from "./ipc-types.js"; export const SHELL_IPC_CHANNELS = Object.freeze({
  GET_APP_INFO: "fdbase:app:info", LIST_SERVERS: "fdbase:servers:list", GET_ACTIVE_SERVER: "fdbase:servers:active",
  ADD_SERVER: "fdbase:shell:servers:add", UPDATE_SERVER: "fdbase:shell:servers:update",
  REMOVE_SERVER: "fdbase:shell:servers:remove", SWITCH_SERVER: "fdbase:servers:switch",
  PROBE_SERVER: "fdbase:servers:probe", INSPECT_SERVER_CERT: "fdbase:shell:server:inspect-cert",
  GET_PENDING_PAIR: "fdbase:shell:pair:get", OPEN_PAIR_LINK: "fdbase:shell:pair:open-link",
  CONFIRM_PAIR: "fdbase:shell:pair:confirm", CANCEL_PAIR: "fdbase:shell:pair:cancel",
  GET_OFFLINE_STATE: "fdbase:shell:offline:get", RETRY_ACTIVE_SERVER: "fdbase:shell:offline:retry",
  RETURN_TO_SERVER: "fdbase:shell:return-to-server", CONSUME_PENDING_ROUTE: "fdbase:shell:consume-pending-route",
  SET_SERVER_LOCAL_CAPABILITIES: "fdbase:shell:server:tool-groups:set",
  SELECT_SERVER_ALLOWED_ROOT: "fdbase:shell:server:allowed-roots:select",
  REMOVE_SERVER_ALLOWED_ROOT: "fdbase:shell:server:allowed-roots:remove",
  GET_SERVER_CAPABILITIES: "fdbase:shell:server:capabilities:get",
  SET_SERVER_COMPUTE_ENABLED: "fdbase:shell:server:compute:set-enabled",
  GET_SERVERS_COMPUTE_SUMMARY: "fdbase:shell:servers:compute-summary",
  DETECT_LOCAL_DEV_SERVERS: "fdbase:shell:servers:detect-local",
  DETECT_LOCAL_RUNTIME: "fdbase:shell:local-runtime:detect",
  DISCOVER_LOCAL_INTELLIGENCE: "fdbase:shell:discover-local-intelligence",
  GET_APP_PREFERENCES: "fdbase:shell:preferences:get", SET_APP_PREFERENCES: "fdbase:shell:preferences:set",
  OPEN_DATA_DIR: "fdbase:shell:open-data-dir", REVEAL_PATH: "fdbase:shell:reveal-path",
  LIST_WATCH_FOLDERS: "fdbase:shell:watch-folders:list", ADD_WATCH_FOLDER: "fdbase:shell:watch-folders:add",
  REMOVE_WATCH_FOLDER: "fdbase:shell:watch-folders:remove", TOGGLE_WATCH_FOLDER: "fdbase:shell:watch-folders:toggle",
  SYNC_WATCH_FOLDER_NOW: "fdbase:shell:watch-folders:sync-now", STOP_NATIVE_RECORDING: "fdbase:shell:audio:stop",
  GET_TENCENT_MEETING_WATCH_PRESET: "fdbase:shell:watch-folders:preset-tencent",
  COPY_COMPLIANCE_NOTICE: "fdbase:shell:audio:copy-compliance-notice",
  OPEN_SYSTEM_AUDIO_SETTINGS: "fdbase:shell:audio:open-system-settings",
  RESTART_EDGE_SIDECAR: "fdbase:shell:edge:restart", GET_COMPANION_CONFIG: "fdbase:shell:companion:config",
  SET_COMPANION_POLICY: "fdbase:shell:companion:policy:set", SYNC_COMPANION: "fdbase:shell:companion:sync",
  UNSYNC_COMPANION: "fdbase:shell:companion:unsync", GET_FILE_CACHE_STATS: "fdbase:shell:file-cache:stats",
  CLEAR_FILE_CACHE: "fdbase:shell:file-cache:clear", SEND_TEST_NOTIFICATION: "fdbase:shell:notify:test",
  GET_DIAGNOSTICS: "fdbase:shell:diagnostics:get", EXPORT_DIAGNOSTICS: "fdbase:shell:diagnostics:export",
  GET_DIAGNOSTICS_PREFERENCES: "fdbase:shell:diagnostics:prefs:get",
  UPDATE_DIAGNOSTICS_PREFERENCES: "fdbase:shell:diagnostics:prefs:set",
  RESET_DIAGNOSTICS_ID: "fdbase:shell:diagnostics:reset-id", LIST_PENDING_CRASHES: "fdbase:shell:crashes:list",
  SUBMIT_PENDING_CRASH: "fdbase:shell:crashes:submit", DISMISS_PENDING_CRASH: "fdbase:shell:crashes:dismiss",
  SUBMIT_FEEDBACK: "fdbase:shell:feedback:submit", CHROME_ACTION: "fdbase:shell:chrome:action",
  GET_CHROME_STATE: "fdbase:shell:chrome:state", FIND_IN_PAGE: "fdbase:shell:find-in-page",
  STOP_FIND_IN_PAGE: "fdbase:shell:stop-find-in-page", EVENT_OPEN_FIND: "fdbase:shell:open-find",
  EVENT_FIND_RESULT: "fdbase:shell:find-result", OPEN_EXTERNAL: "fdbase:shell:open-external",
  UPDATE_CHECK: "fdbase:update:check", UPDATE_DOWNLOAD: "fdbase:update:download",
  UPDATE_INSTALL: "fdbase:update:install", GET_UPDATE_STATE: "fdbase:update:state",
  EVENT_CHROME_STATE: "fdbase:event:chrome-state", EVENT_SHELL_ROUTE: "fdbase:event:shell-route",
  EVENT_UPDATE_STATE: "fdbase:event:update-state", EVENT_DEEP_LINK_ERROR: "fdbase:event:deep-link-error",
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
  SHELL_OPEN_LAUNCHER: "fdb:shell:open-launcher" } as const);
const PREF_BOOL_KEYS = ["launchAtLogin", "minimizeToTray", "crashReportingEnabled", "telemetryEnabled",
  "showTopChrome", "quickCaptureEnabled", "notificationsEnabled", "notifyOnlyWhenUnfocused",
  "notifyApprovals", "notifyAgentEvents", "notifyMeetings", "notifyWatchFolder", "autoUpdateEnabled", "offlineMode",
] as const; const CAP_KEYS = ["localFiles", "localCliAgents", "localModelBridge"] as const;
const CHROME_ACTIONS = new Set<string>(["back", "forward", "reload", "force-reload", "open-launcher",
  "open-prefs", "open-quick-capture", "open-feedback", "switch-server"]);
const reqStr = (v: unknown, n: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`[INVALID_INPUT] ${n}`); return v.trim(); };
const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const sOpt = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const snOpt = (v: unknown): string | null | undefined => (v === null || typeof v === "string" ? v : undefined);
const nOpt = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const sArr = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
const sMap = (v: unknown): Record<string, string> | undefined => {
  if (!isObj(v)) return undefined; const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val; return out; };
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const def = <O extends Record<string, unknown>>(o: O) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const pickBools = (raw: unknown, keys: readonly string[]): Record<string, boolean> => { if (!isObj(raw)) return {};
  const out: Record<string, boolean> = {};
  for (const k of keys) if (typeof raw[k] === "boolean") out[k] = raw[k] as boolean; return out; };
const pickExtraPins = (raw: unknown): T.PinnedOriginEntry[] | null | undefined =>
  raw === null ? null : !Array.isArray(raw) ? undefined : raw.filter(isObj).map((p) => ({
    origin: typeof p["origin"] === "string" ? p["origin"].trim() : "",
    spkiSha256: typeof p["spkiSha256"] === "string" ? p["spkiSha256"].trim() : "" }));
const pickUpdateServer = (raw: unknown): T.UpdateServerInput => !isObj(raw) ? {} : def({
  name: sOpt(raw["name"]), alias: sOpt(raw["alias"]), url: sOpt(raw["url"]),
  envColor: snOpt(raw["envColor"]), trustLevel: sOpt(raw["trustLevel"]),
  pinnedCertSpkiSha256: snOpt(raw["pinnedCertSpkiSha256"]),
  extraPinnedOrigins: raw["extraPinnedOrigins"] === null || Array.isArray(raw["extraPinnedOrigins"])
    ? pickExtraPins(raw["extraPinnedOrigins"]) : undefined }) as T.UpdateServerInput;
const pickProbeOpts = (raw: unknown): T.ProbeServerOptions | undefined => !isObj(raw) ? undefined : def({
  pinnedCertSpkiSha256: optStr(raw["pinnedCertSpkiSha256"]),
  force: raw["force"] !== undefined ? Boolean(raw["force"]) : undefined,
  timeoutMs: typeof raw["timeoutMs"] === "number" && Number.isFinite(raw["timeoutMs"])
    ? raw["timeoutMs"] : undefined }) as T.ProbeServerOptions;
const pickPrefs = (raw: unknown): T.DesktopAppPreferencesPatch => !isObj(raw) ? {} : def({
  ...pickBools(raw, PREF_BOOL_KEYS), themeSource: sOpt(raw["themeSource"]), locale: sOpt(raw["locale"]),
  customUpdateFeedUrl: snOpt(raw["customUpdateFeedUrl"]) }) as T.DesktopAppPreferencesPatch;
const pickDiagPrefs = (raw: unknown): T.DiagnosticsPreferencesPatchIPC => !isObj(raw) ? {} : def({
  ...pickBools(raw, ["crashReportingEnabled", "telemetryEnabled", "offlineMode"]),
  ingestUrl: optStr(raw["ingestUrl"]) }) as T.DiagnosticsPreferencesPatchIPC;
type ClearCacheRes = { readonly ok: boolean; readonly clearedFiles: number; readonly freedBytes: number };
type RestartRes = { readonly ok: boolean; readonly sidecarVersion?: string; readonly error?: string };
export function createShellPreloadBridge(ipc: T.IpcRendererLike) {
  const safe = <R>(fn: () => Promise<R>): Promise<R> => { try { return fn(); } catch (e) { return Promise.reject(e); }
  }; const inv = <R>(ch: string, ...a: unknown[]) => ipc.invoke(ch, ...a) as Promise<R>;
  const g = <R>(ch: string) => () => inv<R>(ch), byOpt = <R>(ch: string) => (v?: string) => inv<R>(ch, optStr(v));
  const byStr = <R>(ch: string, n: string) => (v: string) => safe(() => inv<R>(ch, reqStr(v, n)));
  const on = <P>(ch: string, key: string) => (fn: (p: P) => void): (() => void) => {
    if (typeof fn !== "function") return () => {};
    const w = (_e: unknown, p: unknown) => { if (p && typeof p === "object" && Object.hasOwn(p, key)) fn(p as P); };
    ipc.on(ch, w); return () => ipc.removeListener(ch, w); }; const C = SHELL_IPC_CHANNELS; return Object.freeze({
    getAppInfo: g<T.DesktopAppInfo>(C.GET_APP_INFO), listServers: g<T.ServerSummary[]>(C.LIST_SERVERS),
    getActiveServer: g<T.ServerSummary | null>(C.GET_ACTIVE_SERVER),
    addServer: (i: T.AddServerInput) => safe(() => { const url = reqStr(i?.url, "url");
      return inv<T.ServerSummary>(C.ADD_SERVER, def({ id: optStr(i?.id), url, name: optStr(i?.name) ?? url, alias:
      optStr(i?.alias), apiToken: typeof i?.apiToken === "string" && i.apiToken ? i.apiToken : undefined, envColor:
      sOpt(i?.envColor), trustLevel: sOpt(i?.trustLevel), pinnedCertSpkiSha256: optStr(i?.pinnedCertSpkiSha256),
      extraPinnedOrigins: Array.isArray(i?.extraPinnedOrigins) ? pickExtraPins(i.extraPinnedOrigins) ?? [] :
      undefined, brandName: optStr(i?.brandName), serverVersion: optStr(i?.serverVersion), setActive: i?.setActive !==
      undefined ? Boolean(i.setActive) : undefined })); }),
    updateServer: (id: string, p: T.UpdateServerInput) => safe(() => inv<T.ServerSummary>(C.UPDATE_SERVER, reqStr(id,
      "serverId"), pickUpdateServer(p))), removeServer: byStr<boolean>(C.REMOVE_SERVER, "serverId"),
    switchServer: byStr<T.ServerSummary>(C.SWITCH_SERVER, "serverId"),
    probeServer: (t: string, o?: T.ProbeServerOptions) => safe(() => inv<T.ServerProbeResult>(C.PROBE_SERVER,
      reqStr(t, "serverIdOrUrl"), pickProbeOpts(o))),
    inspectServerCert: byStr<T.ServerCertInspectionResult>(C.INSPECT_SERVER_CERT, "origin"),
    getPendingPair: g<T.PendingPairState | null>(C.GET_PENDING_PAIR),
    openPairLink: byStr<boolean>(C.OPEN_PAIR_LINK, "rawFdbUrl"), confirmPair: g<T.ServerSummary | null>(C.CONFIRM_PAIR),
    cancelPair: g<boolean>(C.CANCEL_PAIR), getOfflineState: g<T.OfflineShellState | null>(C.GET_OFFLINE_STATE),
    retryActiveServer: g<boolean>(C.RETRY_ACTIVE_SERVER), returnToServer: g<boolean>(C.RETURN_TO_SERVER),
    consumePendingRoute: g<T.ShellRouteEventIPC | null>(C.CONSUME_PENDING_ROUTE),
    setServerLocalCapabilities: (id: string, p: T.LocalCapabilitiesPatch) => safe(() =>
      inv<T.LocalCapabilities>(C.SET_SERVER_LOCAL_CAPABILITIES, reqStr(id, "serverId"), pickBools(p, CAP_KEYS))),
    selectServerAllowedRoot: byStr<T.SelectAllowedRootResult>(C.SELECT_SERVER_ALLOWED_ROOT, "serverId"),
    removeServerAllowedRoot: (id: string, d: string) => safe(() => inv<T.AllowedRootsSnapshot>(
      C.REMOVE_SERVER_ALLOWED_ROOT, reqStr(id, "serverId"), reqStr(d, "dirPath"))),
    getServerCapabilities: byStr<T.ServerCapabilitiesIPC>(C.GET_SERVER_CAPABILITIES, "serverId"),
    setServerComputeEnabled: (id: string, e: boolean) => safe(() => inv<T.ServerCapabilitiesIPC>(
      C.SET_SERVER_COMPUTE_ENABLED, reqStr(id, "serverId"), Boolean(e))),
    getServersComputeSummary: g<T.ServerComputeSummaryIPC[]>(C.GET_SERVERS_COMPUTE_SUMMARY),
    detectLocalDevServers: g<T.ServerProbeResult[]>(C.DETECT_LOCAL_DEV_SERVERS),
    detectLocalRuntime: g<T.LocalRuntimeProbeResult>(C.DETECT_LOCAL_RUNTIME),
    discoverLocalIntelligence: (o?: { readonly force?: boolean }) => inv<T.LocalIntelligenceDiscoveryResult>(
      C.DISCOVER_LOCAL_INTELLIGENCE, o ? { force: Boolean(o.force) } : undefined),
    getAppPreferences: g<T.DesktopAppPreferences>(C.GET_APP_PREFERENCES), openDataDir: g<boolean>(C.OPEN_DATA_DIR),
    setAppPreferences: (p: T.DesktopAppPreferencesPatch) => inv<T.DesktopAppPreferences>(C.SET_APP_PREFERENCES,
      pickPrefs(p)), revealPath: byStr<boolean>(C.REVEAL_PATH, "targetPath"),
    listWatchFolders: byOpt<T.WatchFolderConfig[]>(C.LIST_WATCH_FOLDERS),
    addWatchFolder: (i: T.AddWatchFolderShellInput) => safe(() => { const st = i?.stabilityWindowMs;
      return inv<T.AddWatchFolderShellResult>(C.ADD_WATCH_FOLDER, def({ serverId: reqStr(i?.serverId, "serverId"),
        spaceSlug: reqStr(i?.spaceSlug, "spaceSlug"), remotePrefix: optStr(i?.remotePrefix),
        localDir: optStr(i?.localDir),
        syncMode: i?.syncMode === "all_files" || i?.syncMode === "audio_import" ? i.syncMode : undefined,
        stabilityWindowMs: typeof st === "number" && Number.isFinite(st) && st >= 0 ? Math.floor(st) : undefined,
        enabled: i?.enabled !== undefined ? Boolean(i.enabled) : undefined })); }),
    removeWatchFolder: byStr<boolean>(C.REMOVE_WATCH_FOLDER, "id"),
    syncWatchFolderNow: byStr<T.WatchFolderSyncResult>(C.SYNC_WATCH_FOLDER_NOW, "id"),
    toggleWatchFolder: (id: string, e: boolean) => safe(() => inv<T.WatchFolderConfig>(C.TOGGLE_WATCH_FOLDER,
      reqStr(id, "id"), Boolean(e))),
    getTencentMeetingWatchPreset: g<T.WatchFolderPreset | null>(C.GET_TENCENT_MEETING_WATCH_PRESET),
    copyComplianceNotice: byOpt<T.ComplianceNoticeResult>(C.COPY_COMPLIANCE_NOTICE),
    stopNativeRecording: g<T.NativeRecordingStopResult | null>(C.STOP_NATIVE_RECORDING),
    openSystemAudioSettings: g<boolean>(C.OPEN_SYSTEM_AUDIO_SETTINGS),
    restartEdgeSidecar: g<RestartRes>(C.RESTART_EDGE_SIDECAR),
    getCompanionConfig: g<T.CompanionConfigIPC>(C.GET_COMPANION_CONFIG),
    setCompanionPolicy: (m: T.CompanionPolicyMode, l?: string | null) => inv<T.CompanionConfigIPC>(
      C.SET_COMPANION_POLICY, m === "locked" ? "locked" : "follow_active", optStr(l) ?? null),
    syncCompanion: byOpt<T.CompanionSyncResult>(C.SYNC_COMPANION),
    unsyncCompanion: g<T.CompanionSyncResult>(C.UNSYNC_COMPANION),
    getFileCacheStats: g<T.FileCacheStats>(C.GET_FILE_CACHE_STATS),
    clearFileCache: g<ClearCacheRes>(C.CLEAR_FILE_CACHE), sendTestNotification: g<boolean>(C.SEND_TEST_NOTIFICATION),
    getDiagnostics: g<T.DiagnosticsSnapshotIPC>(C.GET_DIAGNOSTICS),
    exportDiagnostics: g<{ readonly canceled: boolean; readonly path?: string }>(C.EXPORT_DIAGNOSTICS),
    getDiagnosticsPreferences: g<T.DiagnosticsPreferencesIPC>(C.GET_DIAGNOSTICS_PREFERENCES),
    updateDiagnosticsPreferences: (p: T.DiagnosticsPreferencesPatchIPC) =>
      inv<T.DiagnosticsPreferencesIPC>(C.UPDATE_DIAGNOSTICS_PREFERENCES, pickDiagPrefs(p)),
    resetDiagnosticsId: g<T.DiagnosticsPreferencesIPC>(C.RESET_DIAGNOSTICS_ID),
    listPendingCrashes: g<T.PendingCrashReportIPC[]>(C.LIST_PENDING_CRASHES),
    submitPendingCrash: (id: string, i?: T.SubmitCrashInputIPC) => safe(() => inv<T.SubmitCrashResultIPC>(
      C.SUBMIT_PENDING_CRASH, reqStr(id, "crashId"), isObj(i) ? def({ userNote: optStr(i["userNote"]),
      contact: optStr(i["contact"]) }) : undefined)), dismissPendingCrash: byStr<boolean>(C.DISMISS_PENDING_CRASH,
      "crashId"), submitFeedback: (i: T.FeedbackSubmitInputIPC) => safe(() => inv<T.FeedbackSubmitResultIPC>(
      C.SUBMIT_FEEDBACK, def({ category: optStr(i?.category) ?? "bug", message: reqStr(i?.message, "message"),
        contact: optStr(i?.contact), includeDiagnostics: i?.includeDiagnostics !== false,
        exportPath: optStr(i?.exportPath), screenshots: Array.isArray(i?.screenshots) ? i.screenshots.slice(0, 3)
          .filter(isObj).map((s) => def({ filename: optStr(s["filename"]), mimeType: optStr(s["mimeType"]),
            dataBase64: reqStr(s["dataBase64"], "dataBase64") })) : undefined }))),
    getChromeState: g<T.ChromeStateIPC>(C.GET_CHROME_STATE), stopFindInPage: g<boolean>(C.STOP_FIND_IN_PAGE),
    sendChromeAction: (i: T.ChromeActionInput) => safe(() => { if (!i || typeof i.action !== "string" ||
      !CHROME_ACTIONS.has(i.action)) throw new Error("[INVALID_INPUT] action");
      return inv<boolean>(C.CHROME_ACTION, def({ action: i.action, serverId: optStr(i.serverId) })); }),
    findInPage: (q: string, opts?: T.FindInPageOptionsIPC) => safe(() => typeof q !== "string" || !q.trim() ||
      q.length > 512 ? Promise.resolve(false) : inv<boolean>(C.FIND_IN_PAGE, q,
      isObj(opts) ? pickBools(opts, ["forward", "findNext", "matchCase"]) : undefined)),
    onOpenFind: (fn: () => void) => { if (typeof fn !== "function") return () => {}; const w = () => fn();
      ipc.on(C.EVENT_OPEN_FIND, w); return () => ipc.removeListener(C.EVENT_OPEN_FIND, w); },
    onFindResult: on<T.FindInPageResultIPC>(C.EVENT_FIND_RESULT, "matches"),
    onChromeState: on<T.ChromeStateIPC>(C.EVENT_CHROME_STATE, "serverTitle"),
    onShellRoute: on<T.ShellRouteEventIPC>(C.EVENT_SHELL_ROUTE, "path"),
    onDeepLinkError: on<T.DeepLinkErrorEventIPC>(C.EVENT_DEEP_LINK_ERROR, "errorCode"),
    openExternal: byStr<boolean>(C.OPEN_EXTERNAL, "url"), getUpdateState: g<T.DesktopUpdateState>(C.GET_UPDATE_STATE),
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
    openEmbeddedWorkbench: byOpt<boolean>(C.WORKBENCH_OPEN),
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
    openLauncher: g<boolean>(C.SHELL_OPEN_LAUNCHER) }); }
export type FDBaseShellBridge = ReturnType<typeof createShellPreloadBridge>;
export function exposeShellBridge(cb: T.ContextBridgeLike, ipc: T.IpcRendererLike): FDBaseShellBridge {
  const b = createShellPreloadBridge(ipc); cb.exposeInMainWorld("fdbaseShell", b); return b; }
if (typeof process !== "undefined" && Boolean(process.versions?.["electron"]) && typeof require === "function") {
  const { contextBridge: cb, ipcRenderer: ipc } = require("electron") as { contextBridge: T.ContextBridgeLike;
    ipcRenderer: T.IpcRendererLike }; exposeShellBridge(cb, ipc); }
