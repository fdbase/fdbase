/** FDBase Desktop — Hardened Anti-RCE Electron Security Kernel (ADR-0001 Phase 1 < 4,500 LOC budget). */
import crypto from "node:crypto"; import fs from "node:fs"; import { createRequire } from "node:module";
import os from "node:os"; import path from "node:path"; import { fileURLToPath } from "node:url";
import type { BaseWindow, BrowserWindow, Event as ElectronEvent, MenuItemConstructorOptions,
  WebContentsView } from "electron"; import { buildContextMenuTemplate, clampWindowBounds, COMPLIANCE_NOTICE_EN,
  COMPLIANCE_NOTICE_ZH, complianceNoticeText, defObj, ipcErr, isPlainObj, optStr, reqCleanStr, sanitizeCapabilities,
  sanitizePin, sanitizePreferencesPatch } from "./desktop-helpers.js";
import { classifyVersionSkew, compareSemVer, drainFallbackCrashFiles, EdgeSupervisor, hasBinOnHost, parseSemVer,
  probeFdbaseOrigin, readFallbackCrashFiles, recordFallbackCrashFile, writeOfflineFeedbackBundle,
  type EdgeEventMessage } from "./edge-supervisor.js";
import { DEFAULT_LOCAL_CAPABILITY_FLAGS, type AutoUpdaterLike, type BootstrapElectronDeps, type DesktopLoggerLike,
  type ElectronRuntimeLike, type FDBaseDesktopAppOptions, type NavigationHistoryLike, type PersistedServerPolicy,
  type PersistedShellState, type SessionPartitionLike, type WebContentsLike } from "./ipc-types.js";
import type * as T from "./ipc-types.js"; import { LocalInstanceSupervisor } from "./local-instance.js";
import { DesktopOidcLoopbackManager } from "./oidc-loopback.js";
import { QUICK_CAPTURE_IPC_CHANNELS } from "./preload-quick-capture.js";
import { REMOTE_IPC_CHANNELS } from "./preload-remote.js"; import { SHELL_IPC_CHANNELS } from "./preload-shell.js";
import { buildEmbeddedWebCsp, buildSecureWebPreferences, classifyFDBDeepLink, computeCertSpkiSha256, CONTROL_CHAR_RE,
  DEFAULT_R2_RELEASE_FEED_URL, extractFDBDeepLinkFromArgv, FDBDeepLinkError, isAllowedNavigation,
  isAllowedServerFeedUrl, isPathWithinRoot, isSafeExternalUrl, isSafeOpenableFilename, isSecureServerOrigin,
  isShellAppOrigin, isTrustedReleaseFeedUrl, isWorkbenchAppOrigin, normalizePinnedOrigin, normalizeServerOrigin,
  normalizeUpdateFeedUrl, resolveDeepLinkUrl, SHA256_HEX_RE, SHELL_APP_ORIGIN, SHELL_APP_SCHEME, stripIpv6Brackets,
  verifyPinnedCertificate, WORKBENCH_APP_ORIGIN, type ParsedFDBDeepLink } from "./security.js";
import { DesktopTrayController } from "./tray.js";
export type { AutoUpdaterLike, BootstrapElectronDeps, DesktopLoggerLike, ElectronRuntimeLike, FDBaseDesktopAppOptions,
  NavigationHistoryLike, SessionPartitionLike, WebContentsLike };
export { classifyVersionSkew, compareSemVer, COMPLIANCE_NOTICE_EN, COMPLIANCE_NOTICE_ZH, complianceNoticeText,
  parseSemVer }; export const TONE_WINDOW_BG_LIGHT = "#ebebec", TONE_WINDOW_BG_DARK = "#1e1e1e";
export const SHELL_PARTITION = "persist:fdbase-shell", DEFAULT_MAX_ACTIVE_SERVER_VIEWS = 2;
export const MAX_CACHE_FILE_BYTES = 100 * 1024 * 1024, MAX_FILE_CACHE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_AUDIO_CHUNK_THRESHOLD_BYTES = 60 * 1024 * 1024;
const QUICK_CAPTURE_ACCELERATOR = "Alt+Space", DEFAULT_LOCAL_SERVER_URL = "http://127.0.0.1:8080";
const EXTERNAL_RATE_WINDOW_MS = 10_000, EXTERNAL_RATE_MAX = 8, TOP_CHROME_HEIGHT = 36, EMBEDDED_WINDOW_BAR_HEIGHT = 46;
const SHELL_SPA_ROUTES = new Set(["/", "/confirm-pair", "/offline", "/preferences"]);
const ALLOWED_PERMISSIONS = new Set(["notifications", "clipboard-sanitized-write", "fullscreen"]);
const VALID_ENV_COLORS = new Set<T.ServerEnvColor>(["prod", "personal", "dev"]);
const VALID_TRUST_LEVELS = new Set<T.ServerTrustLevel>(["standard", "trusted"]);
const VALID_BILLING_MODES = new Set(["byos_local", "byok", "api"]);
const VALID_AUDIO_CAPTURE_MODES = new Set<T.AudioCaptureMode>(["mic", "system_and_mic"]);
const VALID_AUDIO_CONSENT_MODES = new Set<T.AudioConsentMode>(["explicit_banner", "announced_notice", "local_private"]);
const VALID_FOLDER_TRUST = new Set<T.FolderTrustLevelIPC>(["read_only", "standard", "full_agent"]);
const VALID_SHIM_DECISIONS = new Set<T.ShimHitlDecisionIPC>(["allow", "allow_once", "allow_always", "deny"]);
const VALID_SHIM_SIGNALS = new Set<T.ShimSignalIPC>(["SIGINT", "SIGTERM", "SIGKILL"]);
const RE_THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, RE_SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const OS_COMMANDS = new Set<T.DesktopOsCommand>(["go-home", "toggle-command-palette", "toggle-zen-mode",
  "focus-search", "nav-back", "nav-forward"]);
const winOverlay = (dark = false) => ({ color: resolveWindowBackgroundColor(dark),
  symbolColor: dark ? "#f4f4f5" : "#18181b", height: TOP_CHROME_HEIGHT });
const NOTIFY_CAT_PREF: Record<string, keyof T.DesktopAppPreferences> = {
  approval: "notifyApprovals", approvals: "notifyApprovals", agent: "notifyAgentEvents",
  agent_events: "notifyAgentEvents", meeting: "notifyMeetings", meetings: "notifyMeetings",
  watch_folder: "notifyWatchFolder", watch: "notifyWatchFolder" }; const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2", ".json": "application/json; charset=utf-8" };
export const SHELL_CSP_HEADER = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "style-src-elem 'self'",
  "style-src-attr 'unsafe-inline'", "img-src 'self' data:", "font-src 'self'", "connect-src 'none'",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'" ].join("; ");
const CLEAR_UPDATE_ERR = { errorCode: undefined, rawDetail: undefined, error: undefined } as const;
const RE_ENGINE_ID = /^[a-z0-9][a-z0-9._-]{0,31}$/i, RE_RECORDING_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RE_BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/; type Timer = ReturnType<typeof setTimeout> | null;
export const resolveWindowBackgroundColor = (dark = false) => (dark ? TONE_WINDOW_BG_DARK : TONE_WINDOW_BG_LIGHT);
export const serverPartitionForId = (serverId: string) => `persist:fdbase-srv-${serverId}`;
const moduleDir = () => path.dirname(fileURLToPath(import.meta.url));
const senderUrl = (ev: T.IpcMainInvokeEventLike) => ev.senderFrame?.url ?? "";
const unboundStatus = (serverId: string): T.NodeBindingStatus => ({ bound: false, serverId, wsState: "disconnected" });
const runCleanup = (fns: (() => void)[]) => { for (const fn of fns) fn(); fns.length = 0; };
const sOpt = (v: unknown) => (typeof v === "string" ? v : undefined);
const bOpt = (v: unknown) => (typeof v === "boolean" ? v : undefined);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const bad = (m: string) => ipcErr("INVALID_INPUT", m), deny = (m: string) => ipcErr("PERMISSION_DENIED", m);
const strArray = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
function sanitizeExtraPins(raw: unknown, strict: boolean): T.PinnedOriginEntry[] {
  if (!Array.isArray(raw)) { if (strict) throw bad("extra_pinned_origins"); return []; }
  if (strict && raw.length > 32) throw bad("too_many_pinned_origins");
  const byOrigin = new Map<string, T.PinnedOriginEntry>(); for (const item of raw.slice(0, 32)) {
    if (!isPlainObj(item) || typeof item["origin"] !== "string" || typeof item["spkiSha256"] !== "string") {
      if (strict) throw bad("invalid_pinned_origin"); continue; }
    try { const origin = normalizePinnedOrigin(item["origin"]);
      byOrigin.set(origin, { origin, spkiSha256: sanitizePin(item["spkiSha256"]) });
    } catch (err) { if (strict) throw err; } } return [...byOrigin.values()]; }
const lockPartitionDenyAll = (p?: SessionPartitionLike) => {
  p?.setPermissionRequestHandler?.((_w, _p, cb) => cb(false)); p?.setPermissionCheckHandler?.(() => false);
  p?.setDisplayMediaRequestHandler?.((_r, cb) => cb({})); };
const wcNav = (wc?: WebContentsLike) => { const nh = wc?.navigationHistory; return {
    canBack: () => Boolean(nh?.canGoBack ? nh.canGoBack() : wc?.canGoBack?.()),
    canFwd: () => Boolean(nh?.canGoForward ? nh.canGoForward() : wc?.canGoForward?.()),
    back: () => (nh?.goBack ? nh.goBack() : wc?.goBack?.()),
    fwd: () => (nh?.goForward ? nh.goForward() : wc?.goForward?.()) }; };
export class FDBaseDesktopApp { private readonly el: ElectronRuntimeLike;
  private readonly opts: FDBaseDesktopAppOptions; private readonly userDataDir: string;
  private readonly stPath: string; private readonly edge: EdgeSupervisor | null;
  private readonly localInst: T.LocalInstanceSupervisorLike | null;
  private readonly autoUpdater: AutoUpdaterLike | null; private readonly logger: DesktopLoggerLike;
  private readonly fetchFn: typeof globalThis.fetch; private readonly oidcManager = new DesktopOidcLoopbackManager();
  private readonly tray: DesktopTrayController; private readonly serverFeedUrls = new Map<string, string>();
  private readonly srvSnaps = new Map<string, T.ComputeNodeSnapshot>();
  private readonly maxActiveServerViews: number; private readonly maxCacheFileBytes: number;
  private readonly maxFileCacheBytes: number; private readonly audioChunkThresholdBytes: number;
  private readonly srvViews = new Map<string, WebContentsView>();
  private readonly wcToServerId = new Map<number, string>(); private appliedFeedUrl: string | undefined;
  private recActive = false; private recSrvId: string | null = null;
  private recStartMs: number | null = null; private audioWarning: T.AudioWarningKind | null = null;
  private externalOpenTimestamps: number[] = []; private upd: T.DesktopUpdateState;
  private unsubUpdater: (() => void)[] = []; private st: PersistedShellState;
  private win: BaseWindow | null = null; private shellView: WebContentsView | null = null;
  private shellViewLoaded = false; private pendingShellRoute: T.ShellRouteEventIPC | null = null;
  private chromeView: WebContentsView | null = null; private qcWin: BrowserWindow | null = null;
  private workbenchView: WebContentsView | null = null; private workbenchServerId: string | null = null;
  private shellProtoHandler: ((req: Request) => Response) | null = null;
  private readonly protoPartitions = new Set<string>();
  private actView: WebContentsView | null = null; private activeViewMode: "shell" | "server" | "embedded" = "shell";
  private pendingPair: T.PendingPairState | null = null; private offlineState: T.OfflineShellState | null = null;
  private compSnap: T.ComputeNodeSnapshot = { state: "stopped", enabled: false, maxSlots: 4, activeSlots: 0 };
  private isQuitting = false; private shutdownDone = false; private quitPromptInFlight = false;
  private boundsSaveTimer: Timer = null; private edgeStartupPromise: Promise<void> | null = null;
  private unsubEdge: (() => void)[] = []; private crashHooksBound = false;
  private readonly onUncaughtException = (err: unknown): void => {
    const e = err instanceof Error ? err : new Error(String(err));
    void this.recordDesktopCrash(defObj({ source: "electron_main", message: e.message || String(err),
      stackTrace: e.stack }) as T.RecordCrashInputIPC); };
  private readonly onUnhandledRejection = (reason: unknown): void => {
    const e = reason instanceof Error ? reason : null; void this.recordDesktopCrash(defObj({ source: "electron_main",
      message: e?.message || `UnhandledRejection: ${String(reason)}`, stackTrace: e?.stack,
      metadata: { hook: "unhandledRejection" } }) as T.RecordCrashInputIPC); };
  constructor(electron: ElectronRuntimeLike, opts: FDBaseDesktopAppOptions = {}) {
    this.el = electron; this.opts = opts;
    this.maxActiveServerViews = Math.max(1, Math.floor(opts.maxActiveServerViews ?? DEFAULT_MAX_ACTIVE_SERVER_VIEWS));
    this.maxCacheFileBytes = Math.max(1, Math.floor(opts.maxCacheFileBytes ?? MAX_CACHE_FILE_BYTES));
    this.maxFileCacheBytes = Math.max(this.maxCacheFileBytes,
      Math.floor(opts.maxFileCacheBytes ?? MAX_FILE_CACHE_BYTES)); this.audioChunkThresholdBytes = Math.max(1024,
      Math.floor(opts.audioChunkThresholdBytes ?? DEFAULT_AUDIO_CHUNK_THRESHOLD_BYTES));
    this.userDataDir = opts.userDataDir ?? electron.app.getPath("userData");
    this.stPath = path.join(this.userDataDir, "shell-state.json"); this.st = this.loadState();
    if (opts.seedDefaultLocalServer && this.st.servers.length === 0) { const now = new Date().toISOString();
      this.st.servers.push({ id: "local", name: "Local FDBase", url: DEFAULT_LOCAL_SERVER_URL,
        trustLevel: "standard", hasToken: false, createdAt: now, updatedAt: now });
      this.st.activeServerId = "local"; this.saveState(); } this.logger = opts.logger ?? console;
    this.edge = opts.disableEdgeSidecar ? null : ((opts.edgeSupervisor as EdgeSupervisor | undefined) ??
      new EdgeSupervisor({ appVersion: this.appVer(), dataDir: path.join(this.userDataDir, "edge"),
        fileCacheDir: this.fileCacheDir(), isPackaged: Boolean(electron.app.isPackaged), autoRestartOnCrash: true,
        onRestarted: () => { void this.syncStateToEdge(); this.refUi(); }, onCrashExhausted: () => this.refUi(),
        onUnexpectedExit: ({ code, signal, recentLogs }) => void this.recordDesktopCrash({
          source: "edge_exit", message: `fdbase-edge exited unexpectedly (code=${code}, signal=${signal})`,
          stackTrace: recentLogs.slice(-15).map((l) => l.message).join("\n"),
          metadata: { exitCode: String(code ?? ""), signal: String(signal ?? "") } }), logger: this.logger }));
    this.autoUpdater = opts.autoUpdater ?? null; this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.localInst = opts.disableLocalInstance ? null : (opts.localInstanceSupervisor ?? new LocalInstanceSupervisor({
      dataDir: path.join(this.userDataDir, "local-data"), isPackaged: Boolean(electron.app.isPackaged),
      fetchFn: this.fetchFn, logger: this.logger }));
    this.upd = { status: this.isUpdateDisabled() ? "disabled" : "idle", currentVersion: this.appVer(),
      feedSource: "default", autoUpdateEnabled: this.pf.autoUpdateEnabled !== false,
      offlineMode: this.isOfflineUpdateMode(), deferredByRecording: false }; this.bindAutoUpdaterEvents();
    this.tray = new DesktopTrayController({ TrayClass: electron.Tray, MenuApi: electron.Menu,
      createIcon: () => { const p = path.resolve(moduleDir(), "..", "build", "trayTemplate.png");
        if (fs.existsSync(p) && electron.nativeImage.createFromPath) {
          const img = electron.nativeImage.createFromPath(p); img.setTemplateImage?.(true); return img; }
        return electron.nativeImage.createEmpty(); } }, {
      onOpenWorkbench: () => this.showMainWindow(), onGoDesktopHome: () => void this.dispatchOsCommand("go-home"),
      onOpenQuickCapture: () => void this.openQuickCapture(),
      onStartMeetingRecording: () => void this.openMeetingsFromTray(),
      onStopMeetingRecording: () => void this.stopRecordingInternal(),
      onRestartSidecar: () => void this.restartEdgeSidecarInternal(), onOpenServerLauncher: () => this.openShell("/"),
      onOpenPreferences: () => this.openShell("/preferences"), onOpenFeedback: () => this.openFeedbackModal(),
      onCheckForUpdates: () => this.openUpdatesAndCheck(), onInstallUpdate: () => void this.installDownloadedUpdate(),
      onSwitchServer: (id) => void this.switchServer(id),
      onToggleComputeNode: (e) => void this.setComputeNodeEnabled(e), onQuit: () => void this.quitCleanly() }); }
  getEdgeSupervisor() { return this.edge; } getLocalInstanceSupervisor() { return this.localInst; }
  getActiveServerViewIds() { return [...this.srvViews.keys()]; }
  waitForEdgeStartup() { return this.edgeStartupPromise ?? Promise.resolve(); }
  private embeddedWebDir = () => path.resolve(this.opts.embeddedWebDir ?? path.join(moduleDir(), "web"));
  hasEmbeddedWebBundle(): boolean { const root = this.embeddedWebDir(), idx = path.join(root, "index.html");
    if (!fs.existsSync(idx)) return false;
    try { const r = fs.realpathSync(idx); return isPathWithinRoot(r, root) && fs.statSync(r).isFile(); }
    catch { return false; } }
  getShellState(): T.DesktopShellState { const a = this.getActiveServer();
    return { embeddedWebAvailable: this.hasEmbeddedWebBundle(), activeServerId: a?.id ?? null,
      activeServerOrigin: a?.url ?? null }; }
  getUpdateState(): T.DesktopUpdateState { return { ...this.upd }; } private appVer = () => this.el.app.getVersion();
  private findServer = (id: string) => this.st.servers.find((s) => s.id === id);
  private get runningEdge() { return this.edge?.isRunning ? this.edge : null; }
  private requireEdge(code: T.DesktopErrorCode = "EDGE_UNAVAILABLE"): EdgeSupervisor {
    const e = this.runningEdge; if (!e) throw ipcErr(code); return e; }
  private async ensureRunningEdge(): Promise<EdgeSupervisor | null> { if (!this.edge) return null;
    if (!this.edge.isRunning && this.edgeStartupPromise) await this.edgeStartupPromise; return this.runningEdge; }
  private liveWc(view?: WebContentsView | null): WebContentsLike | undefined {
    const wc = view?.webContents as WebContentsLike | undefined; return wc && !wc.isDestroyed?.() ? wc : undefined; }
  private actWc(): WebContentsLike | undefined {
    if (this.activeViewMode === "embedded") return this.liveWc(this.workbenchView);
    const a = this.getActiveServer(); return a ? this.liveWc(this.srvViews.get(a.id)) : undefined; }
  private targetServerWc(id: unknown): WebContentsLike | undefined {
    const s = optStr(id); if (!s) return this.actWc();
    if (this.workbenchView && this.workbenchServerId === s && this.liveWc(this.workbenchView)) {
      return this.liveWc(this.workbenchView); }
    return this.liveWc(this.srvViews.get(s))
      ?? (this.activeViewMode === "embedded" ? this.liveWc(this.workbenchView) : undefined); }
  private sendTo(v: WebContentsView | null | undefined, ch: string, p: unknown) { this.liveWc(v)?.send(ch, p); }
  private partitionFetch(id: string): (input: string, init?: RequestInit) => Promise<Response> {
    const p = this.el.session?.fromPartition(serverPartitionForId(id)); return p?.fetch?.bind(p) ?? this.fetchFn; }
  private async resolvePartitionCookieHeader(srv: T.ServerSummary): Promise<string | undefined> {
    const api = this.el.session?.fromPartition(serverPartitionForId(srv.id))?.cookies; if (!api?.get) return;
    try { const fmt = (await api.get({ url: srv.url })).map((c) => `${c.name}=${c.value}`).join("; ");
      return fmt && !CONTROL_CHAR_RE.test(fmt) ? fmt : undefined; } catch { return undefined; } }
  private fileCacheDir(id?: string): string { const root = path.join(this.userDataDir, "file-cache");
    return id ? path.join(root, id.replace(/[^A-Za-z0-9._-]/g, "_") || "default") : root; }
  private effectiveLocale(): string { const p = this.pf.locale;
    return p && p !== "auto" ? p : (this.el.app.getLocale?.() ?? "en"); }
  private isZh = () => this.effectiveLocale().toLowerCase().startsWith("zh");
  private t = (zh: string, en: string) => (this.isZh() ? zh : en);
  private refUi() { this.tray.update(this.buildTrayState()); this.pushChr(); }
  private serverTitle = (s: T.ServerSummary) => s.alias || s.name;
  private openUpdatesAndCheck() { this.showMainWindow(); this.openShell("/preferences", "general");
    void this.checkForUpdates(); }
  private removeChildViewSafe(win: BaseWindow, view: WebContentsView) {
    try { win.contentView.removeChildView(view); } catch { /* already detached */ } }
  private withEdgeOr<R>(fn: (edge: EdgeSupervisor) => Promise<R>, fallback: R): Promise<R> {
    return this.runningEdge ? fn(this.runningEdge) : Promise.resolve(fallback); }
  private assertSecure(srv: T.ServerSummary) {
    if (!isSecureServerOrigin(srv.url)) throw ipcErr("INSECURE_ORIGIN", "https_or_loopback_required"); }
  private notify(title: string, body: string, onClick?: () => void): boolean {
    if (!this.el.Notification) return false; const n = new this.el.Notification({ title, body });
    if (onClick) n.on("click", onClick); n.show(); return true; }
  private allowLoopbackFeed = () => !this.el.app.isPackaged; private get pf() { return this.st.preferences; }
  private isOfflineUpdateMode = () => Boolean(this.pf.offlineMode || process.env["FDBASE_OFFLINE_MODE"] === "true");
  private isUpdateDisabled = () => this.isOfflineUpdateMode() || this.pf.autoUpdateEnabled === false;
  private syncUpdateDisabled() { if (this.isUpdateDisabled()) this.setUpdateState({ status: "disabled" });
    else if (this.upd.status === "disabled") this.setUpdateState({ status: "idle" }); }
  private notifOn = () => this.pf.notificationsEnabled !== false;
  private diagPrefsPayload = () => ({ crashReportingEnabled: this.pf.crashReportingEnabled !== false,
    telemetryEnabled: this.pf.telemetryEnabled !== false, offlineMode: this.isOfflineUpdateMode() });
  private warnFrom(o: { tccPermissionSuspected?: unknown; tapFallbackReason?: unknown }): T.AudioWarningKind | null {
    return o.tccPermissionSuspected ? "tcc" : o.tapFallbackReason === "linux_mono" ? "linux_mono"
      : o.tapFallbackReason ? "tap_fallback" : null; }
  private isFullScreenWindow = () =>
    Boolean((this.win as BaseWindow & { isFullScreen?(): boolean } | null)?.isFullScreen?.());
  private sidecarStatusKind(): T.SidecarStatusKind { if (!this.edge) return "stopped";
    const sup = this.edge as EdgeSupervisor & { isCrashedExhausted?: boolean; statusKind?: T.SidecarStatusKind };
    return sup.isCrashedExhausted ? "crashed_exhausted" : this.edge.isRunning ? "running"
      : (sup.statusKind ?? (this.edgeStartupPromise ? "starting" : "stopped")); }
  private uiThemeMeta = () => ({ themeSource: this.pf.themeSource ?? "system",
    shouldUseDarkColors: Boolean(this.el.nativeTheme?.shouldUseDarkColors), locale: this.effectiveLocale() });
  private fallbackDiagPrefs(ingestUrl?: string): T.DiagnosticsPreferencesIPC {
    return { installId: this.st.deviceId, ...this.diagPrefsPayload(),
      ingestUrl: ingestUrl || process.env["FDBASE_INGEST_URL"] || "https://ingest.fdbase.com" }; }
  private async openExternalSafe(rawUrl: unknown, sourceView?: WebContentsView): Promise<boolean> {
    if (typeof rawUrl !== "string" || !isSafeExternalUrl(rawUrl)) return false;
    if (sourceView && sourceView !== this.shellView && sourceView !== this.chromeView &&
        sourceView !== this.actView) return false; const now = Date.now();
    this.externalOpenTimestamps = this.externalOpenTimestamps.filter((t) => now - t < EXTERNAL_RATE_WINDOW_MS);
    if (this.externalOpenTimestamps.length >= EXTERNAL_RATE_MAX) return false;
    this.externalOpenTimestamps.push(now); await this.el.shell.openExternal(rawUrl); return true; }
  private syncServerToEdge(edge: EdgeSupervisor, srv: T.ServerSummary, apiToken?: string): Promise<unknown> {
    return edge.addServer(defObj({ id: srv.id, name: srv.name, url: srv.url, apiToken: apiToken || undefined,
      pinnedCertSpkiSha256: srv.pinnedCertSpkiSha256 }) as T.EdgeAddServerReq); }
  private getPolicy(serverId: string): PersistedServerPolicy { return (this.st.serverPolicies[serverId] ??= {
      capabilities: { ...DEFAULT_LOCAL_CAPABILITY_FLAGS }, allowedRoots: [], computeEnabled: false }); }
  private requireServer(serverId: string): T.ServerSummary {
    const srv = this.findServer(serverId); if (!srv) throw ipcErr("SERVER_NOT_FOUND", serverId); return srv; }
  start(): boolean { if (!this.el.app.requestSingleInstanceLock()) { this.el.app.quit(); return false; }
    if (!this.crashHooksBound) { this.crashHooksBound = true; process.on("uncaughtException", this.onUncaughtException);
      process.on("unhandledRejection", this.onUnhandledRejection); } this.el.app.setAsDefaultProtocolClient("fdb");
    this.el.app.on("second-instance", (_e: unknown, argv: string[]) => { this.showMainWindow();
      const link = extractFDBDeepLinkFromArgv(argv); if (link) void this.handleDeepLink(link); });
    this.el.app.on("open-url", (ev: ElectronEvent, url: string) => { ev.preventDefault();
      void this.handleDeepLink(url); }); this.el.app.on("before-quit", (ev?: ElectronEvent) => {
      if (this.shutdownDone) return; ev?.preventDefault?.(); void this.requestQuitWithGuard(false); });
    this.el.app.on("activate", () => { if (!this.isQuitting) this.showMainWindow(); });
    this.el.app.on("window-all-closed", () => {
      if (process.platform !== "darwin" && !this.pf.minimizeToTray) void this.quitCleanly(); });
    void this.el.app.whenReady().then(() => this.onReady()); return true; }
  private async onReady() { if (this.el.nativeTheme && this.pf.themeSource) {
      this.el.nativeTheme.themeSource = this.pf.themeSource; }
    this.registerShellProtocol(); this.registerIpcHandlers(); this.el.nativeTheme?.on?.("updated", () => {
      const dark = Boolean(this.el.nativeTheme?.shouldUseDarkColors);
      this.win?.setBackgroundColor?.(resolveWindowBackgroundColor(dark));
      if (process.platform === "win32") (this.win as (BaseWindow & { setTitleBarOverlay?(o: unknown): void }) | null)
        ?.setTitleBarOverlay?.(winOverlay(dark));
      this.pushChr(); });
    this.ensureBaseWindow(); const active = this.getActiveServer();
    const bundledLocal = Boolean(this.localInst && this.el.app.isPackaged);
    const autoLocal = Boolean(this.localInst) && (
      (active?.id === "local" && (Boolean(this.opts.localInstanceSupervisor) || bundledLocal))
      || (!active && bundledLocal));
    const initialViewReady = autoLocal ? this.startLocalInstanceAndOpen().then(() => true)
      : process.env["FDBASE_DESKTOP_EMBEDDED_WEB"] === "1" && this.hasEmbeddedWebBundle()
      ? this.openEmbeddedWorkbench(active?.id)
      : active ? this.activateServerView(active) : Promise.resolve(this.openShell("/"));
    this.installAppMenu(); this.tray.init(this.buildTrayState()); this.syncQuickCaptureShortcut();
    if (this.edge) this.edgeStartupPromise = this.startEdgeSidecarInBackground(); await initialViewReady;
    const startupLink = extractFDBDeepLinkFromArgv(process.argv);
    if (startupLink) void this.handleDeepLink(startupLink); }
  private async startEdgeSidecarInBackground() { if (!this.edge || this.isQuitting) return;
    try { await this.edge.start(); if (this.isQuitting) return; this.bindEdgeEvents(); await this.syncStateToEdge();
    } catch (err) { this.logger.error("Failed to start fdbase-edge sidecar:", err); } this.refUi(); }
  private async restartEdgeSidecarInternal(): Promise<{ readonly ok: boolean; readonly sidecarVersion?: string;
    readonly error?: string }> { if (!this.edge) return { ok: false, error: "EDGE_DISABLED" };
    try { const h = typeof this.edge.restartManual === "function"
        ? await this.edge.restartManual() : await this.edge.start();
      this.bindEdgeEvents(); await this.syncStateToEdge(); this.refUi();
      return { ok: true, sidecarVersion: h.sidecar_version };
    } catch (err) { this.refUi(); return { ok: false, error: errMsg(err) }; } }
  private async syncStateToEdge() { const edge = this.runningEdge; if (!edge) return;
    const tasks: Promise<unknown>[] = []; for (const srv of this.st.servers) {
      tasks.push(this.syncServerToEdge(edge, srv).catch(() => {})); const pol = this.getPolicy(srv.id);
      tasks.push(edge.setLocalCapabilities(pol.capabilities, srv.id).catch(() => {}));
      if (pol.allowedRoots.length > 0) tasks.push(edge.setAllowedRoots(pol.allowedRoots, srv.id).catch(() => {}));
      if (pol.computeEnabled && edge.setNodeEnabled) {
        tasks.push(edge.setNodeEnabled(true, srv.id).then((s) => this.applyComputeSnapshot(s, srv.id)).catch(() =>
          {})); } } if (edge.updateDiagnosticsPreferences) {
      tasks.push(edge.updateDiagnosticsPreferences(this.diagPrefsPayload()).catch(() => {})); }
    await Promise.all(tasks); await drainFallbackCrashFiles(this.crashDir(), edge);
    if (edge.flushTelemetry && !this.isOfflineUpdateMode() && this.pf.telemetryEnabled !== false
      && Boolean(process.env["FDBASE_INGEST_URL"]?.trim())) {
      void edge.flushTelemetry({ server_count: this.st.servers.length }).catch(() => {}); } }
  private crashDir = () => path.join(this.userDataDir, "pending-crashes");
  async recordDesktopCrash(input: T.RecordCrashInputIPC): Promise<T.PendingCrashReportIPC | null> {
    if (this.pf.crashReportingEnabled === false) return null;
    const ver = this.appVer(), edge = this.runningEdge; if (edge?.recordCrash) {
      try { return (await edge.recordCrash({ ...input, appVersion: input.appVersion || ver })).crash; } catch { /* */ }
    } return recordFallbackCrashFile(this.crashDir(), ver, input); }
  private bindEdgeEvents() { if (!this.edge) return; runCleanup(this.unsubEdge);
    const R = REMOTE_IPC_CHANNELS; this.unsubEdge = [this.edge.onAudioLevel((frame: T.RecordingLevelFrame) => {
        if (frame.tccPermissionSuspected && this.audioWarning !== "tcc") { this.audioWarning = "tcc"; this.pushChr(); }
        this.targetServerWc(frame.serverId ?? this.recSrvId)?.send(R.EVENT_RECORDING_LEVEL, frame); }),
      this.edge.onLocalRunEvent((ev: T.LocalRunEvent) => {
        this.targetServerWc(ev.serverId)?.send(R.EVENT_LOCAL_RUN_EVENT, ev); }),
      this.edge.onEvent((ev: EdgeEventMessage) => { if (!isPlainObj(ev.payload)) return; const p = ev.payload;
        if (ev.kind === "compute_node_state") { const sid = sOpt(p["serverId"]);
          this.applyComputeSnapshot(p as Partial<T.ComputeNodeSnapshot>, sid); this.refUi();
          const snap = sid ? (this.srvSnaps.get(sid) ?? this.compSnap) : this.compSnap;
          const targets = sid ? [this.srvViews.get(sid), ...(sid === this.workbenchServerId
            ? [this.workbenchView] : [])] : [this.workbenchView, ...this.srvViews.values()];
          for (const v of targets) this.sendTo(v, R.EVENT_COMPUTE_STATE, snap);
        } else if (ev.kind === "audio_recording_state" || ev.kind === "recording_state") {
          if (p["active"]) { this.recActive = true; this.recSrvId = sOpt(p["serverId"]) ?? this.recSrvId;
            this.recStartMs = typeof p["startedAtMs"] === "number"
              ? p["startedAtMs"] : (this.recStartMs ?? Date.now()); this.audioWarning = this.warnFrom(p);
          } else { this.handleRecordingStopped(); } this.refUi(); } else if (ev.kind === "audio_segment_ready") {
          this.targetServerWc(p["serverId"] ?? this.recSrvId)?.send(R.EVENT_AUDIO_SEGMENT_READY, p);
        } else if (ev.kind === "local_run_sync_status") {
          this.targetServerWc(p["serverId"])?.send(R.EVENT_LOCAL_RUN_SYNC_STATUS, p);
        } else if (ev.kind === "local_run_fallback") {
          this.targetServerWc(p["serverId"])?.send(R.EVENT_LOCAL_RUN_EVENT, { ...p, kind: "local_run_fallback" });
        } else if (ev.kind === "quick_ask_frame") {
          this.qcWin?.webContents.send(QUICK_CAPTURE_IPC_CHANNELS.EVENT_ASK_FRAME, p);
        } else if (ev.kind === "desktop_drop_ingest_progress") {
          this.targetServerWc(p["serverId"])?.send(R.EVENT_DROP_INGEST_PROGRESS, p);
        } else if (ev.kind === "meeting_detected") {
          // PIPL redline: non-intrusive prompt ONLY — NEVER auto-start recording!
          this.targetServerWc(p["serverId"])?.send(R.EVENT_MEETING_DETECTED, { ...p, autoRecordStarted: false });
          if (!this.recActive && this.notifOn() && this.pf.notifyMeetings !== false) {
            this.notify(this.t("检测到腾讯会议正在进行", "Active Tencent Meeting Detected"),
              this.t("点击打开会议中心，确认合规告知后手动开始录音（不会自动静默录音）。",
                "Click to open Meetings and confirm before recording (silent auto-recording is disabled)."),
              () => void this.openMeetingsFromTray()); } } }) ]; }
  private applyComputeSnapshot(patch: Partial<T.ComputeNodeSnapshot>, serverId?: string) {
    const base = serverId ? (this.srvSnaps.get(serverId) ?? this.compSnap) : this.compSnap;
    const next: T.ComputeNodeSnapshot = { ...base, ...patch, ...(serverId ? { serverId } : {}) };
    const norm = patch.state !== undefined && patch.wsState === undefined ? { ...next, wsState: undefined } : next;
    if (serverId) this.srvSnaps.set(serverId, norm);
    if (!serverId || serverId === this.st.activeServerId) this.compSnap = norm; }
  private activeComputeSnapshot(): T.ComputeNodeSnapshot { const sid = this.st.activeServerId;
    return (sid && this.srvSnaps.get(sid)) || this.compSnap; }
  private resolveChromeWsState(snap = this.activeComputeSnapshot()): T.WsStateKind {
    const raw = snap.wsState ?? snap.state;
    if (["connected", "connecting", "backoff", "closing", "disconnected"].includes(raw)) return raw as T.WsStateKind;
    return raw === "reconnecting" ? "backoff" : raw === "running" ? "connected" : "disconnected"; }
  private setUpdateState(patch: Partial<T.DesktopUpdateState>) {
    this.upd = { ...this.upd, ...patch, currentVersion: this.appVer(),
      autoUpdateEnabled: this.pf.autoUpdateEnabled !== false, offlineMode: this.isOfflineUpdateMode() };
    for (const v of [this.shellView, this.chromeView, this.workbenchView, ...this.srvViews.values()]) {
      this.sendTo(v, SHELL_IPC_CHANNELS.EVENT_UPDATE_STATE, this.upd); } this.tray.update(this.buildTrayState()); }
  private setUpdateError(err?: unknown) {
    this.setUpdateState({ status: "error", errorCode: "UPDATE_FAILED", rawDetail: errMsg(err ?? ""),
      error: undefined }); } private bindAutoUpdaterEvents() { const au = this.autoUpdater; if (!au) return;
    au.autoDownload = false; au.autoInstallOnAppQuit = false; if (typeof au.on !== "function") return;
    const notes = (raw: unknown): string | undefined => typeof raw === "string" ? raw.trim() || undefined
      : Array.isArray(raw) ? raw.map((x: { note?: string }) => x?.note || "").filter(Boolean).join("\n") || undefined
        : undefined; const bind = (ev: string, fn: (...a: any[]) => void) => {
      au.on!(ev, fn); this.unsubUpdater.push(() => au.removeListener?.(ev, fn)); };
    type UpdInfo = { version?: string; releaseDate?: string; releaseNotes?: unknown };
    type UpdProg = { percent?: number; bytesPerSecond?: number; transferred?: number; total?: number };
    bind("checking-for-update", () =>
      this.setUpdateState({ status: "checking", ...CLEAR_UPDATE_ERR, lastCheckedAt: new Date().toISOString() }));
    bind("update-available", (i?: UpdInfo) => this.setUpdateState({ status: "available", availableVersion: i?.version,
      releaseDate: i?.releaseDate, releaseNotes: notes(i?.releaseNotes), ...CLEAR_UPDATE_ERR }));
    bind("update-not-available", () => this.setUpdateState({
      status: "not_available", availableVersion: undefined, progressPercent: undefined, ...CLEAR_UPDATE_ERR }));
    bind("download-progress", (p?: UpdProg) => this.setUpdateState({ status: "downloading",
      progressPercent: Math.round((p?.percent ?? 0) * 10) / 10, bytesPerSecond: p?.bytesPerSecond,
      transferredBytes: p?.transferred, totalBytes: p?.total }));
    bind("update-downloaded", (i?: UpdInfo) => this.setUpdateState({ status: "downloaded",
      availableVersion: i?.version ?? this.upd.availableVersion,
      releaseDate: i?.releaseDate ?? this.upd.releaseDate, progressPercent: 100,
      releaseNotes: notes(i?.releaseNotes) ?? this.upd.releaseNotes, ...CLEAR_UPDATE_ERR }));
    bind("error", (err?: unknown) => this.setUpdateError(err)); }
  applyUpdateFeedUrl(overrideUrl?: string, sourceHint?: "server" | "custom"): void {
    const feedOpts = { allowLoopbackHttp: this.allowLoopbackFeed() }, active = this.getActiveServer();
    let override = normalizeUpdateFeedUrl(overrideUrl, feedOpts);
    if (override && sourceHint === "server" && active && !isAllowedServerFeedUrl(override, active.url, feedOpts)) {
      override = undefined; } const custom = normalizeUpdateFeedUrl(this.pf.customUpdateFeedUrl, feedOpts);
    const serverFeed = active ? this.serverFeedUrls.get(active.url) : undefined;
    const envDefault = normalizeUpdateFeedUrl(process.env["FDBASE_DEFAULT_UPDATE_FEED_URL"], feedOpts);
    const url = override ?? custom ?? serverFeed ?? envDefault, eff = url ?? DEFAULT_R2_RELEASE_FEED_URL;
    const feedSource: T.DesktopUpdateState["feedSource"] = override
      ? (sourceHint ?? ([...this.serverFeedUrls.values()].includes(override) ? "server" : "custom"))
      : custom ? "custom" : serverFeed ? "server" : "default"; if (url && url !== this.appliedFeedUrl) {
      this.autoUpdater?.setFeedURL?.({ provider: "generic", url }); this.appliedFeedUrl = url; }
    if (this.upd.feedUrl !== eff || this.upd.feedSource !== feedSource) {
      this.setUpdateState({ feedUrl: eff, feedSource }); } }
  private async runUpdateAction(patch: Partial<T.DesktopUpdateState>, run: () => Promise<unknown> | undefined,
  ): Promise<T.DesktopUpdateState> { if (this.isUpdateDisabled()) {
      this.setUpdateState({ status: "disabled", ...CLEAR_UPDATE_ERR }); return this.getUpdateState(); }
    this.setUpdateState({ ...patch, ...CLEAR_UPDATE_ERR });
    try { await run(); } catch (err) { this.setUpdateError(err); } return this.getUpdateState(); }
  async checkForUpdates(opts?: T.UpdateCheckOptions): Promise<T.DesktopUpdateState> {
    if (!this.isUpdateDisabled()) this.applyUpdateFeedUrl(opts?.feedUrl);
    return this.runUpdateAction({ status: "checking", lastCheckedAt: new Date().toISOString() },
      () => this.autoUpdater?.checkForUpdates?.() ?? this.autoUpdater?.checkForUpdatesAndNotify?.()); }
  async downloadUpdate(): Promise<T.DesktopUpdateState> {
    if (!this.isUpdateDisabled() && this.upd.status === "downloaded") return this.getUpdateState();
    return this.runUpdateAction({ status: "downloading", progressPercent: this.upd.progressPercent ?? 0 },
      () => this.autoUpdater?.downloadUpdate?.()); }
  private async isMeetingRecordingActive(): Promise<boolean> { const edge = this.runningEdge;
    if (edge?.getAudioStatus) {
      try { return (this.recActive = Boolean((await edge.getAudioStatus())?.active)); } catch { /* fb */ } }
    return this.recActive; } private handleRecordingStopped() { this.recActive = false; this.recSrvId = null;
    this.recStartMs = null; this.audioWarning = null; if (this.upd.deferredByRecording) {
      this.setUpdateState({ status: "downloaded", deferredByRecording: false }); } }
  private async stopRecordingInternal(): Promise<T.NativeRecordingStopResult | null> { const edge = this.runningEdge;
    if (!edge) { this.handleRecordingStopped(); this.refUi(); return null; }
    try { return await edge.stopNativeRecording(); } finally { this.handleRecordingStopped(); this.refUi(); } }
  async installDownloadedUpdate(): Promise<T.UpdateInstallResult> { if (await this.isMeetingRecordingActive()) {
      this.setUpdateState({ status: "deferred_recording", deferredByRecording: true });
      return { ok: false, deferred: true, reason: "RECORDING_ACTIVE" }; }
    this.setUpdateState({ status: "installing", deferredByRecording: false });
    this.isQuitting = true; await this.shutdown(); this.autoUpdater?.quitAndInstall(false, true); return { ok: true }; }
  private async requestQuitWithGuard(skipPrompt: boolean) {
    if (this.shutdownDone || this.quitPromptInFlight) return; const totalActiveSlots = Math.max(
      this.compSnap.activeSlots, ...[...this.srvSnaps.values()].map((s) => s.activeSlots));
    if (!skipPrompt && (this.recActive || totalActiveSlots > 0) && this.el.dialog?.showMessageBox) {
      this.quitPromptInFlight = true; const isZh = this.isZh();
      try { const { response } = await this.el.dialog.showMessageBox({ type: "warning",
          buttons: isZh ? ["停止保存并退出", "最小化到托盘", "取消"] : ["Stop & Save and Quit", "Minimize to Tray", "Cancel"],
          defaultId: 0, cancelId: 2, title: this.t("正在进行本机任务或会议录音", "Active Recording or Local Task"),
          message: this.recActive ? this.t("当前正在进行会议录音，退出前将自动停止并保存音频文件。",
              "A meeting recording is active. Quitting will stop and save the recording first.")
            : this.t("当前有本机代理任务正在运行，确认现在退出 FDBase 吗？",
              "Local assistant tasks are currently running. Stop them and quit FDBase?") });
        if (response === 1) { this.isQuitting = false; this.win?.hide?.(); return; }
        if (response === 2) { this.isQuitting = false; return; } } finally { this.quitPromptInFlight = false; } }
    this.isQuitting = true; if (this.recActive) await this.stopRecordingInternal().catch(() => null);
    await this.shutdown(); this.el.app.quit(); }
  async quitCleanly(): Promise<void> { await this.requestQuitWithGuard(false); }
  async shutdown(): Promise<void> { if (this.shutdownDone) return; this.isQuitting = true; this.persistWindowBounds();
    if (this.crashHooksBound) { this.crashHooksBound = false;
      process.removeListener("uncaughtException", this.onUncaughtException);
      process.removeListener("unhandledRejection", this.onUnhandledRejection); }
    this.oidcManager.cancelAll("Application shutting down");
    this.el.globalShortcut?.unregister(QUICK_CAPTURE_ACCELERATOR);
    runCleanup(this.unsubEdge); runCleanup(this.unsubUpdater); this.tray.destroy();
    if (this.qcWin && !this.qcWin.isDestroyed()) this.qcWin.destroy();
    this.qcWin = null;
    await Promise.allSettled([this.localInst?.stop(), this.edge?.shutdown()]);
    this.shutdownDone = true; }
  private async postSameOriginJson<R>(serverId: string | null, origin: string, endpointPath: string, body?: unknown,
    extraHeaders?: Record<string, string>, timeoutMs?: number, customFetch?: typeof globalThis.fetch,
  ): Promise<{ ok: true; data: R } | { ok: false; errorCode: T.DesktopErrorCode; status?: number }> {
    const fetcher = customFetch ?? (serverId ? this.partitionFetch(serverId) : this.fetchFn);
    const headers: Record<string, string> = { Accept: "application/json", ...extraHeaders };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetcher(`${origin}${endpointPath}`, defObj({ method: "POST", redirect: "error", headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined }) as RequestInit);
    if (res.url && !isAllowedNavigation(res.url, origin)) return { ok: false, errorCode: "ORIGIN_MISMATCH" };
    if (!res.ok) return { ok: false, errorCode: `HTTP_${res.status}` as T.DesktopErrorCode, status: res.status };
    return { ok: true, data: (await res.json().catch(() => ({}))) as R }; }
  async exchangeWebSessionTicket(serverId: string, desktopBearerToken: string): Promise<boolean> {
    const srv = this.findServer(serverId); if (!srv) return false;
    const mint = await this.postSameOriginJson<{ ticket?: string }>(
      srv.id, srv.url, "/api/v1/auth/web-ticket", undefined, { Authorization: `Bearer ${desktopBearerToken}` });
    if (!mint.ok || !mint.data.ticket) return false;
    const redeem = await this.postSameOriginJson(srv.id, srv.url, "/api/v1/auth/web-ticket/redeem",
      { ticket: mint.data.ticket }, { Origin: srv.url });
    if (redeem.ok) return true;
    if (redeem.status === 404 || redeem.status === 405) {
      return (await this.postSameOriginJson(srv.id, srv.url, "/api/v1/auth/web-ticket/exchange",
        { ticket: mint.data.ticket }, { Origin: srv.url })).ok; }
    return false; }
  private async bindServerTokenInternal(serverId: string, token: string): Promise<T.BindVfsTokenResult> {
    const idx = this.st.servers.findIndex((s) => s.id === serverId);
    if (idx < 0) throw ipcErr("SERVER_NOT_FOUND", serverId);
    const next: T.ServerSummary = { ...this.st.servers[idx]!, hasToken: true, updatedAt: new Date().toISOString() };
    const edge = await this.ensureRunningEdge(); if (edge) await this.syncServerToEdge(edge, next, token);
    this.st.servers[idx] = next; this.saveState(); this.refUi(); return { ok: true, serverId, hasToken: true }; }
  private schedulePersistWindowBounds() { if (this.boundsSaveTimer) clearTimeout(this.boundsSaveTimer);
    this.boundsSaveTimer = setTimeout(() => { this.boundsSaveTimer = null; this.persistWindowBounds(); }, 300);
    this.boundsSaveTimer.unref?.(); } private persistWindowBounds() {
    if (this.boundsSaveTimer) { clearTimeout(this.boundsSaveTimer); this.boundsSaveTimer = null; }
    const win = this.win as (BaseWindow & {
      getBounds?(): { x: number; y: number; width: number; height: number }; isMaximized?(): boolean }) | null;
    if (!win || win.isDestroyed() || typeof win.getBounds !== "function") return; const b = win.getBounds();
    if (b.width >= 600 && b.height >= 400) {
      this.st.windowBounds = { ...b, isMaximized: Boolean(win.isMaximized?.()) };
      try { this.saveState(); } catch { /* ignore */ } } }
  private ensureBaseWindow(): BaseWindow { if (this.win && !this.win.isDestroyed()) return this.win;
    const b = clampWindowBounds(this.st.windowBounds, this.el.screen?.getAllDisplays?.());
    const hasXY = typeof b.x === "number" && typeof b.y === "number";
    const dark = Boolean(this.el.nativeTheme?.shouldUseDarkColors);
    const isMac = process.platform === "darwin", isWin = process.platform === "win32";
    const win = new this.el.BaseWindow(defObj({ x: hasXY ? b.x : undefined, y: hasXY ? b.y : undefined,
      width: b.width, height: b.height, minWidth: 960, minHeight: 620, title: "FDBase",
      backgroundColor: resolveWindowBackgroundColor(dark),
      titleBarStyle: isMac ? ("hiddenInset" as const) : isWin ? ("hidden" as const) : undefined,
      trafficLightPosition: isMac ? { x: 14, y: 14 } : undefined,
      titleBarOverlay: isWin ? winOverlay(dark) : undefined })); this.win = win;
    if (b.isMaximized) (win as BaseWindow & { maximize?(): void }).maximize?.();
    win.on("resize", () => { this.syncViewBounds(); this.schedulePersistWindowBounds(); });
    win.on("move", () => this.schedulePersistWindowBounds());
    const onFs = () => { this.pushChr(); this.pushTopChromeState(); };
    win.on("enter-full-screen", onFs); win.on("leave-full-screen", onFs);
    win.on("close", (ev: ElectronEvent) => { this.persistWindowBounds();
      if (!this.isQuitting && this.pf.minimizeToTray) { ev.preventDefault(); win.hide(); } }); return win; }
  private showMainWindow() {
    const win = this.ensureBaseWindow(); if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  private attachContextMenu(wc: WebContentsLike) {
    type Ctx = { isEditable?: boolean; selectionText?: string; linkURL?: string };
    wc.on("context-menu", (_ev: unknown, params?: Ctx) => { if (!params) return;
      const tpl = buildContextMenuTemplate(params, this.isZh(), (url) => {
        if (isSafeExternalUrl(url)) this.el.clipboard?.writeText?.(url); }); if (tpl.length === 0) return;
      (this.el.Menu.buildFromTemplate(tpl) as { popup?(opts?: unknown): void }).popup?.(); }); }
  private hardenWebContents(wc: WebContentsLike, allowOrigin: (u: string) => boolean, view?: WebContentsView): void {
    wc.setWindowOpenHandler((d) => { void this.openExternalSafe(d.url, view); return { action: "deny" }; });
    wc.on("will-attach-webview", (ev: ElectronEvent) => ev.preventDefault());
    wc.on("will-navigate", (ev: ElectronEvent, u: string) => {
      if (!allowOrigin(u)) { ev.preventDefault(); void this.openExternalSafe(u, view); } });
    wc.on("will-redirect", (ev: ElectronEvent, u: string) => { if (!allowOrigin(u)) ev.preventDefault(); });
    wc.on("render-process-gone", (_ev: unknown, d?: { reason?: string; exitCode?: number }) => {
      if (d?.reason && d.reason !== "clean-exit") { void this.recordDesktopCrash({
        source: "electron_renderer", message: `Renderer process terminated (${d.reason})`,
        metadata: { reason: d.reason, exitCode: String(d.exitCode ?? "") } }); } }); this.attachContextMenu(wc); }
  private createShellView(pathname: string): WebContentsView {
    const preload = this.opts.shellPreloadPath ?? path.join(moduleDir(), "preload-shell.cjs");
    const view = new this.el.WebContentsView({ webPreferences: buildSecureWebPreferences(preload, SHELL_PARTITION) });
    const wc = view.webContents as WebContentsLike; this.hardenWebContents(wc, isShellAppOrigin, view);
    if (pathname === "/") { this.shellViewLoaded = false; wc.on("did-finish-load", () => { this.shellViewLoaded = true;
        if (this.pendingShellRoute) { const q = this.pendingShellRoute; this.pendingShellRoute = null;
          this.sendTo(view, SHELL_IPC_CHANNELS.EVENT_SHELL_ROUTE, q); } }); }
    void wc.loadURL(`${SHELL_APP_ORIGIN}${pathname}`); return view; }
  private ensureShellView = () => (this.liveWc(this.shellView) ? this.shellView!
    : (this.shellView = this.createShellView("/")));
  private ensureChromeView = () => (this.pf.showTopChrome !== true ? null
    : this.liveWc(this.chromeView) ? this.chromeView! : (this.chromeView = this.createShellView("/chrome.html")));
  private collectServerPins = (srv: T.ServerSummary): T.PinnedOriginEntry[] => [
    ...(srv.pinnedCertSpkiSha256 ? [{ origin: srv.url, spkiSha256: srv.pinnedCertSpkiSha256 }] : []),
    ...(srv.extraPinnedOrigins ?? [])]; private attachPartitionTlsPinning(server: T.ServerSummary) {
    const part = this.el.session?.fromPartition(serverPartitionForId(server.id)), sid = server.id;
    part?.setCertificateVerifyProc?.((req, cb) => { const cur = this.findServer(sid);
      const target = { hostname: req.hostname, port: req.port, certData: req.certificate?.data ?? "" };
      cb(cur ? verifyPinnedCertificate(this.collectServerPins(cur), target) : -3); }); }
  private disposeServerView(serverId: string, view: WebContentsView) {
    this.srvViews.delete(serverId); const wc = view.webContents as WebContentsLike;
    if (typeof wc.id === "number") this.wcToServerId.delete(wc.id);
    if (this.actView === view && this.win && !this.win.isDestroyed()) {
      this.removeChildViewSafe(this.win, view); this.actView = null; }
    try { wc.close?.(); } catch { /* ignore */ } }
  private evictOverflowServerViews(keepServerId?: string) { for (const [id, view] of [...this.srvViews.entries()]) {
      if (this.srvViews.size <= this.maxActiveServerViews) break;
      if (id !== keepServerId && view !== this.actView) this.disposeServerView(id, view); } }
  private ensureServerView(server: T.ServerSummary): WebContentsView { const existing = this.srvViews.get(server.id);
    if (this.liveWc(existing)) { this.srvViews.delete(server.id); this.srvViews.set(server.id, existing!);
      return existing!; } if (existing) this.disposeServerView(server.id, existing);
    const partition = serverPartitionForId(server.id), part = this.el.session?.fromPartition(partition);
    const grantedMedia = new Set<string>(); part?.setDisplayMediaRequestHandler?.((_req, cb) => cb({}));
    part?.setPermissionRequestHandler?.((_wc, perm, cb, details) => {
      if (!details?.requestingUrl || !isAllowedNavigation(details.requestingUrl, server.url)) return cb(false);
      if (ALLOWED_PERMISSIONS.has(perm)) return cb(true); if (perm === "media") {
        void this.confirmRemoteAction(this.t("允许访问麦克风或摄像头", "Allow Camera or Microphone"),
          `${this.serverTitle(server)} ${this.t("请求访问本机摄像头或麦克风。",
            "requested camera or microphone access.")}`).then((ok) => {
          if (ok) grantedMedia.add(server.url); cb(ok); }, () => cb(false)); return; } cb(false); });
    part?.setPermissionCheckHandler?.((_wc, perm, origin, details) => {
      const target = details?.requestingUrl || origin;
      return Boolean(target && isAllowedNavigation(target, server.url) &&
        (ALLOWED_PERMISSIONS.has(perm) || (perm === "media" && grantedMedia.has(server.url)))); });
    this.attachPartitionTlsPinning(server);
    const preload = this.opts.remotePreloadPath ?? path.join(moduleDir(), "preload-remote.cjs");
    const view = new this.el.WebContentsView({ webPreferences: buildSecureWebPreferences(preload, partition) });
    const wc = view.webContents as WebContentsLike;
    if (typeof wc.id === "number") this.wcToServerId.set(wc.id, server.id);
    this.hardenWebContents(wc, (u) => isAllowedNavigation(u, server.url), view); wc.on("certificate-error",
      (ev: ElectronEvent, url: string, _err: string, cert: { readonly data?: string }, cb: (ok: boolean) => void) => {
        const cur = this.findServer(server.id), ok = Boolean(cur && cert?.data &&
          verifyPinnedCertificate(this.collectServerPins(cur), { url, certData: cert.data }) === 0);
        if (ok) ev.preventDefault(); cb(ok); });
    for (const ev of ["did-start-loading", "did-stop-loading", "did-navigate-in-page"]) {
      wc.on(ev, () => this.pushChr()); }
    const isAct = () => server.id === this.st.activeServerId && this.activeViewMode === "server";
    const setOff = (errorCode: number, errorDescription: string) => { this.offlineState = { serverId: server.id,
      serverName: this.serverTitle(server), serverUrl: server.url, errorCode, errorDescription,
      failedAt: new Date().toISOString() }; this.openShell("/offline"); };
    wc.on("did-fail-load", (_e: unknown, code: number, desc: string, _u: string, main: boolean) => {
      if (main && code !== -3 && isAct()) setOff(code, desc); });
    wc.on("did-navigate", (_e: unknown, _u: string, st?: number, txt?: string) => {
      this.pushChr(); if (typeof st === "number" && st >= 502 && isAct()) setOff(st, txt || `HTTP ${st}`); });
    wc.on("did-finish-load", () => { this.pushChr(); this.pushTopChromeState(); });
    wc.on("found-in-page", (_e: unknown, r?: Partial<T.FindInPageResultIPC>) => { if (!isAct() || !r) return;
      this.sendTo(this.chromeView, SHELL_IPC_CHANNELS.EVENT_FIND_RESULT, { matches: Number(r.matches ?? 0),
        activeMatchOrdinal: Number(r.activeMatchOrdinal ?? 0), finalUpdate: Boolean(r.finalUpdate) }); });
    this.srvViews.set(server.id, view); this.evictOverflowServerViews(server.id); void wc.loadURL(server.url);
    return view; }
  private disposeWorkbenchView() { const view = this.workbenchView; if (!view) return;
    this.workbenchView = null; this.workbenchServerId = null;
    if (this.actView === view && this.win && !this.win.isDestroyed()) {
      this.removeChildViewSafe(this.win, view); this.actView = null; }
    try { (view.webContents as WebContentsLike).close?.(); } catch { /* ignore */ } }
  async openEmbeddedWorkbench(serverId?: string): Promise<boolean> {
    if (!this.hasEmbeddedWebBundle()) return false;
    const srv = serverId ? this.findServer(serverId) : this.getActiveServer();
    if (serverId && !srv) throw ipcErr("SERVER_NOT_FOUND", serverId);
    if (srv && this.st.activeServerId !== srv.id) { this.st.activeServerId = srv.id; this.saveState(); }
    const targetId = srv?.id ?? "local"; this.offlineState = null;
    let view = this.workbenchView;
    if (view && (!this.liveWc(view) || this.workbenchServerId !== targetId)) {
      this.disposeWorkbenchView(); view = null; }
    let created = false;
    if (!view) { created = true;
      const part = serverPartitionForId(targetId); this.ensurePartitionShellProtocol(part);
      const preload = this.opts.remotePreloadPath ?? path.join(moduleDir(), "preload-remote.cjs");
      view = new this.el.WebContentsView({ webPreferences: buildSecureWebPreferences(preload, part) });
      const wc = view.webContents as WebContentsLike; this.hardenWebContents(wc, isWorkbenchAppOrigin, view);
      for (const ev of ["did-start-loading", "did-stop-loading", "did-navigate", "did-navigate-in-page"]) {
        wc.on(ev, () => this.pushChr()); }
      wc.on("did-finish-load", () => { this.pushChr(); this.pushTopChromeState(); });
      this.workbenchView = view; this.workbenchServerId = targetId; }
    this.attachView(view, "embedded"); this.win?.setTitle(srv ? this.serverTitle(srv) : "FDBase");
    const wc = this.liveWc(view), cur = wc?.getURL?.() ?? "";
    if (wc && (created || !isWorkbenchAppOrigin(cur))) await wc.loadURL(`${WORKBENCH_APP_ORIGIN}/`);
    this.applyUpdateFeedUrl(); this.tray.update(this.buildTrayState()); return true; }
  private resolveActiveApiBaseUrl(): string | undefined {
    const a = this.getActiveServer();
    const lst = this.localInst?.getStatus();
    if (a?.id === "local" || (!a && (lst?.state === "ready" || lst?.state === "running"))) {
      if (lst?.url) return lst.url; }
    return a?.url; }
  getLocalInstanceStatus(): T.LocalInstanceStatusIPC {
    if (this.localInst) return this.localInst.getStatus();
    return { state: "stopped", dataDir: path.join(this.userDataDir, "local-data") }; }
  async startLocalInstanceAndOpen(): Promise<T.LocalInstanceStatusIPC> {
    if (!this.localInst) return this.getLocalInstanceStatus();
    const st = await this.localInst.start();
    if ((st.state === "ready" || st.state === "running") && st.url) {
      const idx = this.st.servers.findIndex((s) => s.id === "local"), now = new Date().toISOString();
      const entry: T.ServerSummary = idx >= 0
        ? { ...this.st.servers[idx]!, url: st.url, updatedAt: now }
        : { id: "local", name: "我的本机", url: st.url, trustLevel: "standard", hasToken: false,
            createdAt: now, updatedAt: now };
      if (idx >= 0) this.st.servers[idx] = entry; else this.st.servers.unshift(entry);
      this.st.activeServerId = "local"; this.saveState();
      if (this.hasEmbeddedWebBundle()) await this.openEmbeddedWorkbench("local");
      else await this.activateServerView(entry);
    } else if (this.hasEmbeddedWebBundle()) { await this.openEmbeddedWorkbench(); }
    return st; }
  async bootstrapLocalSession(): Promise<T.LocalBootstrapSessionResultIPC> {
    if (!this.localInst) return { ok: false, error: "LOCAL_INSTANCE_DISABLED" };
    return this.localInst.exchangeSessionToken(); }
  getWorkbenchContext(): T.WorkbenchContextIPC { const a = this.getActiveServer();
    const mode: T.WorkbenchContextIPC["mode"] = this.activeViewMode === "embedded" ? "embedded"
      : this.activeViewMode === "server" ? "remote" : "shell";
    return { embeddedWebAvailable: this.hasEmbeddedWebBundle(), activeServerId: a?.id ?? null,
      apiBaseUrl: this.resolveActiveApiBaseUrl() ?? DEFAULT_LOCAL_SERVER_URL, mode }; }
  private attachView(view: WebContentsView, mode: "shell" | "server" | "embedded") {
    const win = this.ensureBaseWindow();
    if (this.actView && this.actView !== view) { this.removeChildViewSafe(win, this.actView); }
    if (this.actView !== view) { win.contentView.addChildView(view); this.actView = view; }
    this.activeViewMode = mode; this.syncViewBounds(); this.pushChr(); this.pushTopChromeState(); }
  private syncViewBounds() { if (!this.win || this.win.isDestroyed() || !this.actView) return;
    const b = this.win.getContentBounds();
    const chrome = this.activeViewMode === "server" && this.pf.showTopChrome === true ? this.ensureChromeView() : null;
    if (chrome) { try { this.win.contentView.addChildView(chrome); } catch { /* attached */ } }
    else if (this.chromeView) { this.removeChildViewSafe(this.win, this.chromeView); }
    const top = chrome ? TOP_CHROME_HEIGHT : 0;
    if (chrome) chrome.setBounds({ x: 0, y: 0, width: b.width, height: top });
    this.actView.setBounds({ x: 0, y: top, width: b.width, height: Math.max(0, b.height - top) }); }
  private async activateServerView(server: T.ServerSummary, forceReload = false) {
    const hadView = Boolean(this.liveWc(this.srvViews.get(server.id))); this.offlineState = null;
    const snap = this.srvSnaps.get(server.id); if (snap) this.compSnap = snap;
    const view = this.ensureServerView(server); this.attachView(view, "server");
    if (forceReload && hadView) { const wc = this.liveWc(view), cur = wc?.getURL?.() ?? "";
      if (wc) { if (!cur || !isAllowedNavigation(cur, server.url)) void wc.loadURL(server.url);
        else if (typeof wc.reload === "function") wc.reload(); else void wc.loadURL(server.url); } }
    this.evictOverflowServerViews(server.id); this.win?.setTitle(this.serverTitle(server));
    this.applyUpdateFeedUrl(); this.tray.update(this.buildTrayState()); void this.verifyActiveServerHealth(server); }
  private async verifyActiveServerHealth(server: T.ServerSummary) {
    try { const res = await this.probeServer(server.id, { timeoutMs: 4_000 });
      if (res.versionSkew === "hard_blocked" && this.st.activeServerId === server.id &&
          this.activeViewMode === "server") this.openShell("/"); } catch { /* non-blocking */ } }
  private canUseBundledLocal(): boolean {
    return Boolean(this.localInst) && (Boolean(this.opts.localInstanceSupervisor) || Boolean(this.el.app.isPackaged)); }
  private shouldUseEmbeddedWorkbench(srv: T.ServerSummary): boolean {
    if (!this.hasEmbeddedWebBundle()) return false;
    if (this.workbenchView && this.liveWc(this.workbenchView) && this.workbenchServerId === srv.id) return true;
    if (srv.id === "local" && (this.canUseBundledLocal() || process.env["FDBASE_DESKTOP_EMBEDDED_WEB"] === "1")) {
      return true; }
    return process.env["FDBASE_DESKTOP_EMBEDDED_WEB"] === "1"; }
  private async activateActiveServer(forceReload = false): Promise<boolean> {
    const a = this.getActiveServer(); if (!a) return false;
    if (a.id === "local" && this.canUseBundledLocal() && this.hasEmbeddedWebBundle()) {
      const st = this.localInst!.getStatus();
      if (!forceReload && (st.state === "ready" || st.state === "running") && st.url) {
        await this.openEmbeddedWorkbench("local"); return true; }
      await this.startLocalInstanceAndOpen(); return true; }
    if (this.shouldUseEmbeddedWorkbench(a)) { await this.openEmbeddedWorkbench(a.id); return true; }
    await this.activateServerView(a, forceReload || Boolean(this.offlineState)); return true; }
  private stopActiveFindInPage() { this.actWc()?.stopFindInPage?.("clearSelection"); }
  private triggerFindInPage() { if (this.activeViewMode === "shell" || !this.actWc()) return;
    const cwc = this.pf.showTopChrome === true ? this.liveWc(this.chromeView) : undefined;
    if (cwc) { cwc.send(SHELL_IPC_CHANNELS.EVENT_OPEN_FIND, {}); cwc.focus?.(); }
    else { this.actWc()?.send(REMOTE_IPC_CHANNELS.EVENT_OS_COMMAND, { command: "focus-search" });
      this.actWc()?.focus?.(); } }
  private openShell(route: T.ShellRoutePath, tab?: string, toggle?: boolean, modal?: "feedback") {
    if (this.activeViewMode !== "shell") this.stopActiveFindInPage();
    const canToggle = Boolean(toggle && this.activeViewMode === "shell");
    const hadLiveShell = Boolean(this.liveWc(this.shellView)), v = this.ensureShellView(); this.attachView(v, "shell");
    const payload = defObj({ path: route, tab, toggle: canToggle ? true : undefined, modal }) as T.ShellRouteEventIPC;
    this.pendingShellRoute = hadLiveShell && this.shellViewLoaded ? null : payload;
    this.sendTo(v, SHELL_IPC_CHANNELS.EVENT_SHELL_ROUTE, payload); }
  private openFeedbackModal = () => { this.showMainWindow(); this.openShell("/", undefined, false, "feedback"); };
  private async navigateActiveServer(routePath: string) { const active = this.getActiveServer(); if (!active) return;
    const target = new URL(routePath, active.url).toString(); if (!isAllowedNavigation(target, active.url)) return;
    const view = this.ensureServerView(active); this.attachView(view, "server");
    await (view.webContents as WebContentsLike).loadURL(target); }
  private emitDeepLinkError(rawUrl: string, errorCode: string, message: string) {
    this.sendTo(this.shellView, SHELL_IPC_CHANNELS.EVENT_DEEP_LINK_ERROR,
      { rawUrl: rawUrl.slice(0, 512), errorCode, message }); if (this.notifOn()) {
      this.notify(this.t("无法打开 FDBase 链接", "Cannot Open FDBase Link"), message); } }
  async handleDeepLink(rawUrl: string): Promise<ParsedFDBDeepLink | null> {
    try { const c = classifyFDBDeepLink(rawUrl); if (c.kind === "pair") {
        const pairBase = defObj({ origin: c.pair.origin, code: c.pair.code, fingerprint: c.pair.fingerprint,
          receivedAt: new Date().toISOString() }) as T.PendingPairState; this.pendingPair = c.pair.code
          ? { ...pairBase, ...(await this.previewPairCode(c.pair.origin, c.pair.code, c.pair.fingerprint)) } : pairBase;
        this.showMainWindow(); this.openShell("/confirm-pair"); return null; } if (c.kind === "auth-callback") {
        const res = await this.oidcManager.handleDeepLinkCallback(c.authCallback.origin, c.authCallback.code);
        if (res.ok) this.showMainWindow(); return null; } const active = this.getActiveServer(); if (!active) {
        this.emitDeepLinkError(rawUrl, "NO_ACTIVE_SERVER", this.t("请先连接一个 FDBase 工作台后再打开资源链接。",
          "Connect a workspace first to open this resource link.")); return null; }
      const { parsed, url } = resolveDeepLinkUrl(active.url, rawUrl), view = this.ensureServerView(active);
      this.attachView(view, "server"); const wc = view.webContents as WebContentsLike; await wc.loadURL(url);
      wc.send(REMOTE_IPC_CHANNELS.EVENT_DEEP_LINK, parsed); return parsed; } catch (err) {
      const code = err instanceof FDBDeepLinkError ? err.code : "INVALID_URL";
      this.emitDeepLinkError(rawUrl, code, this.t(`无效的 FDBase 链接（${code}）。`, `Invalid FDBase link (${code}).`));
      return null; } } private syncQuickCaptureShortcut() { const gs = this.el.globalShortcut; if (!gs) return;
    gs.unregister(QUICK_CAPTURE_ACCELERATOR); if (this.pf.quickCaptureEnabled !== false)
      gs.register(QUICK_CAPTURE_ACCELERATOR, () => void this.toggleQuickCapture()); }
  private readClipboard(): T.QuickCaptureClipboardIPC { const clip = this.el.clipboard; if (!clip) return {};
    const img = clip.readImage(); return defObj({ text: optStr(clip.readText()),
      imageDataUrl: img && !img.isEmpty() ? img.toDataURL() : undefined }); }
  private buildQuickCaptureContext(): T.QuickCaptureContextIPC { const a = this.getActiveServer();
    const c = this.readClipboard(); return { serverName: a ? this.serverTitle(a) : "FDBase",
      serverOrigin: a?.url ?? "", ...this.uiThemeMeta(), hasClipboardText: Boolean(c.text),
      hasClipboardImage: Boolean(c.imageDataUrl) }; }
  async openQuickCapture(): Promise<boolean> { if (!this.qcWin || this.qcWin.isDestroyed()) {
      const preload = this.opts.quickCapturePreloadPath ?? path.join(moduleDir(), "preload-quick-capture.cjs");
      const win = new this.el.BrowserWindow({ width: 580, height: 420, frame: false, resizable: false,
        alwaysOnTop: true, skipTaskbar: true, show: false, transparent: true, backgroundColor: "#00000000",
        webPreferences: buildSecureWebPreferences(preload, SHELL_PARTITION) });
      const qwc = win.webContents as unknown as WebContentsLike; this.hardenWebContents(qwc, isShellAppOrigin);
      qwc.once?.("did-finish-load", () => { if (!win.isDestroyed() && win.isVisible())
        win.webContents.send(QUICK_CAPTURE_IPC_CHANNELS.EVENT_OPEN, this.buildQuickCaptureContext()); });
      win.on("blur", () => win.hide()); this.qcWin = win; void win.loadURL(`${SHELL_APP_ORIGIN}/quick-capture.html`);
    } else if (this.qcWin.isMinimized?.()) this.qcWin.restore?.();
    const cur = this.el.screen?.getCursorScreenPoint?.();
    const wa = cur ? this.el.screen?.getDisplayNearestPoint?.(cur)?.workArea : undefined;
    if (wa) (this.qcWin as BrowserWindow & { setPosition?(x: number, y: number): void }).setPosition?.(
      Math.round(wa.x + (wa.width - 580) / 2), Math.round(wa.y + Math.max(48, wa.height * 0.2)));
    this.qcWin.show(); this.qcWin.focus();
    this.qcWin.webContents.send(QUICK_CAPTURE_IPC_CHANNELS.EVENT_OPEN, this.buildQuickCaptureContext()); return true; }
  async toggleQuickCapture(): Promise<boolean> {
    if (this.qcWin && !this.qcWin.isDestroyed() && this.qcWin.isVisible()) {
      this.qcWin.hide(); return false; } return this.openQuickCapture(); }
  private missingPluginMessage(slug: string): string {
    const labels: Record<string, [string, string]> = { "workspace-meetings": ["Meetings", "会议"],
      "workspace-hub-chat": ["Workspace Hub Chat", "协作对话"], "workspace-projects": ["Workspace Projects", "项目管理"] };
    const [en, zh] = labels[slug] ?? ["Plugin", "对应"]; return this.t(`当前服务器未安装${zh}插件（${slug}），请先在插件市场安装后重试。`,
      `${en} plugin (${slug}) is not installed on this server. Install it to use this feature.`); }
  private async openMeetingsFromTray() {
    this.showMainWindow(); const active = this.getActiveServer(); if (!active) return;
    const edge = await this.ensureRunningEdge(); if (edge?.resolveServerUiRoute) {
      const cookieHeader = await this.resolvePartitionCookieHeader(active);
      const target = await edge.resolveServerUiRoute(active.id, "meetings", cookieHeader).catch(() => null);
      if (target?.route && target.provider !== "none") return this.navigateActiveServer(target.route); }
    if (this.notifOn()) { this.notify(this.t("未安装会议插件", "Meetings Plugin Not Installed"),
        this.missingPluginMessage("workspace-meetings")); }
    await this.navigateActiveServer("/spaces"); }
  private async uploadQuickCaptureImage(srv: T.ServerSummary, slug: string, dataUrl: string, ts: string): Promise<
    { ok: true; relPath: string } | { ok: false; errorCode: T.DesktopErrorCode; rawDetail: string; status?: number }> {
    const m = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/);
    if (!m) return { ok: false, errorCode: "INVALID_INPUT", rawDetail: "invalid_image_data_url" };
    const mime = m[1] === "image/jpg" ? "image/jpeg" : m[1]!, bytes = Buffer.from(m[2]!.replace(/\s+/g, ""), "base64");
    const relPath = `notes/attachments/${ts}-capture.${mime.split("/")[1] || "png"}`;
    const hdr = { Origin: srv.url, Referer: `${srv.url}/` }, pf = this.partitionFetch(srv.id);
    try { const form = new FormData(); form.append("space_id", slug);
      form.append("file", new Blob([bytes], { type: mime }), relPath);
      const r = await pf(`${srv.url}/api/v1/kb/upload`, { method: "POST", redirect: "error",
        headers: hdr, body: form });
      if (r.url && !isAllowedNavigation(r.url, srv.url))
        return { ok: false, errorCode: "ORIGIN_MISMATCH", rawDetail: "kb_upload_redirect" };
      if (!r.ok) return { ok: false, errorCode: `HTTP_${r.status}` as T.DesktopErrorCode,
        rawDetail: `kb_upload_${r.status}`, status: r.status };
      return { ok: true, relPath };
    } catch (err) { return { ok: false, errorCode: "UPLOAD_FAILED", rawDetail: errMsg(err) }; } }
  private async handleQuickCaptureSubmit(input: T.QuickCaptureSubmitInput): Promise<T.QuickCaptureSubmitResult> {
    const active = this.getActiveServer(); if (!active) return { ok: false, errorCode: "NO_ACTIVE_SERVER" };
    const fail = (errorCode: T.DesktopErrorCode, code?: T.DesktopErrorCode, rawDetail?: string, message?: string) =>
      defObj({ ok: false, errorCode, code, rawDetail, message }) as T.QuickCaptureSubmitResult;
    const edge = await this.ensureRunningEdge(); if (edge?.submitQuickCapture) {
      const cookieHeader = await this.resolvePartitionCookieHeader(active);
      const res = await edge.submitQuickCapture(defObj({ serverId: active.id, mode: input.mode, text: input.text,
        title: input.title || undefined, spaceSlug: input.spaceSlug || undefined, cookieHeader,
        imageDataUrl: input.imageDataUrl || undefined }) as T.EdgeQuickCaptureInput);
      if (!res.ok) return fail(res.errorCode ?? "UPLOAD_FAILED", undefined, res.rawDetail);
      this.qcWin?.hide(); if (res.code === "SAVED") return { ok: true, code: "SAVED" };
      const message = res.missingPluginSlug ? this.missingPluginMessage(res.missingPluginSlug) : undefined;
      this.showMainWindow(); await this.navigateActiveServer(res.route || "/spaces");
      return defObj({ ok: true, code: "OPENED" as const, message }) as T.QuickCaptureSubmitResult; }
    const slug = optStr(input.spaceSlug) || "personal", ts = new Date().toISOString().replace(/[:.]/g, "-");
    let noteText = input.text; if (input.imageDataUrl) {
      const up = await this.uploadQuickCaptureImage(active, slug, input.imageDataUrl, ts);
      if (!up.ok) { const auth = up.status === 401 || up.status === 403;
        return fail(up.errorCode, auth ? "AUTH_REQUIRED" : "IMAGE_UPLOAD_FAILED", up.rawDetail,
          auth ? this.t("请先登录工作台后再上传图片。", "Sign in before uploading images.")
            : this.t("图片上传失败，请重试。", "Image upload failed. Please try again.")); }
      const ref = input.mode === "note" ? `![capture](${up.relPath})` : `[attachment: ${up.relPath}]`;
      noteText = noteText ? `${noteText}\n\n${ref}` : ref; }
    if (input.mode === "note") {
      const titleSlug = (input.title || "quick-note").replace(/[^A-Za-z0-9\u4e00-\u9fa5_-]+/g, "-").slice(0, 48);
      const mdPath = `notes/${ts}-${titleSlug || "note"}.md`;
      const md = input.title ? `# ${input.title}\n\n${noteText}\n` : `${noteText}\n`;
      try { const res = await this.partitionFetch(active.id)(
        `${active.url}/api/v1/kb/documents`, { method: "POST", redirect: "error",
          body: JSON.stringify({ space_id: slug, title: mdPath, content_md: md }),
          headers: { "Content-Type": "application/json", Origin: active.url, Referer: `${active.url}/` } });
        if (res.url && !isAllowedNavigation(res.url, active.url)) return fail("ORIGIN_MISMATCH", "NOTE_SAVE_FAILED",
          undefined, this.t("目标地址发生跨域重定向。", "Cross-origin redirect blocked."));
        if (!res.ok) { const c: T.DesktopErrorCode = res.status === 401 || res.status === 403
          ? "AUTH_REQUIRED" : "NOTE_SAVE_FAILED"; return fail(c, c, `HTTP_${res.status}`, c === "AUTH_REQUIRED"
          ? this.t("请先登录工作台后再保存速记。", "Sign in to save quick notes.")
          : this.t("保存速记失败，请重试。", "Failed to save quick note.")); }
      } catch (err) { return fail("NOTE_SAVE_FAILED", "NOTE_SAVE_FAILED", errMsg(err),
        this.t("保存速记失败，请检查网络连接。", "Failed to save quick note.")); }
      this.qcWin?.hide(); return { ok: true, code: "SAVED" }; }
    const target = input.mode === "agent" ? `/workspace/hub-chat?prompt=${encodeURIComponent(noteText)}`
      : `/workspace/projects?quickTask=${encodeURIComponent(noteText)}`;
    this.qcWin?.hide(); this.showMainWindow(); await this.navigateActiveServer(target);
    return { ok: true, code: "OPENED" }; }
  private serveEmbeddedWebRequest(req: Request): Response {
    const forbid = () => new Response("Forbidden", { status: 403 });
    const notFound = () => new Response("Not Found", { status: 404 });
    if (!this.hasEmbeddedWebBundle()) return notFound();
    const webRoot = fs.realpathSync(this.embeddedWebDir());
    const rawPath = req.url.slice(WORKBENCH_APP_ORIGIN.length).split(/[?#]/, 1)[0] ?? "";
    if (CONTROL_CHAR_RE.test(rawPath) || rawPath.includes("\\") || /(?:^|\/)\.\.(?:\/|$)|%2e/i.test(rawPath)) {
      return forbid(); }
    let p: string; try { p = decodeURIComponent(new URL(req.url).pathname); } catch { return forbid(); }
    if (CONTROL_CHAR_RE.test(p) || p.includes("\\") || p.split("/").some((s) => s === "..")) return forbid();
    const rel = p.replace(/^\/+/, "");
    const resolveSafe = (sub: string): string | "forbid" | null => {
      const cand = path.resolve(webRoot, sub); if (!isPathWithinRoot(cand, webRoot)) return "forbid";
      let real: string; try { real = fs.realpathSync(cand); } catch { return null; }
      if (!isPathWithinRoot(real, webRoot)) return "forbid";
      return fs.statSync(real).isFile() ? real : null; };
    let target = resolveSafe(rel || "index.html"); if (target === "forbid") return forbid();
    if (!target) {
      if (rel && (path.extname(rel) !== "" || rel.startsWith("assets/"))) return notFound();
      target = resolveSafe("index.html"); if (target === "forbid") return forbid(); if (!target) return notFound(); }
    return new Response(req.method === "HEAD" ? null : fs.readFileSync(target), { status: 200, headers: {
      "Content-Type": MIME_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream",
      "Content-Security-Policy": buildEmbeddedWebCsp(this.resolveActiveApiBaseUrl()),
      "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin" } }); }
  private registerShellProtocol() {
    const rawDir = path.resolve(this.opts.launcherDir ?? path.join(moduleDir(), "launcher"));
    const launcherRoot = fs.existsSync(rawDir) ? fs.realpathSync(rawDir) : rawDir;
    const rootPrefix = launcherRoot.endsWith(path.sep) ? launcherRoot : `${launcherRoot}${path.sep}`;
    const forbid = () => new Response("Forbidden", { status: 403 });
    const handler = (req: Request): Response => { if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } }); }
      if (isWorkbenchAppOrigin(req.url)) return this.serveEmbeddedWebRequest(req);
      if (!isShellAppOrigin(req.url)) return forbid(); let p: string;
      try { p = decodeURIComponent(new URL(req.url).pathname); } catch { return forbid(); }
      if (CONTROL_CHAR_RE.test(p) || p.includes("\\")) return forbid();
      const rel = SHELL_SPA_ROUTES.has(p) ? "index.html" : p.replace(/^\/+/, "");
      if (!rel || rel.split("/").some((s) => s === "..") || rel.includes("..")) return forbid();
      const candidate = path.resolve(launcherRoot, rel); if (!candidate.startsWith(rootPrefix)) return forbid();
      let realFile: string; try { realFile = fs.realpathSync(candidate); } catch {
        return new Response("Not Found", { status: 404 }); } if (!realFile.startsWith(rootPrefix)) return forbid();
      if (!fs.statSync(realFile).isFile()) return new Response("Not Found", { status: 404 });
      return new Response(req.method === "HEAD" ? null : fs.readFileSync(realFile), { status: 200, headers: {
        "Content-Type": MIME_TYPES[path.extname(realFile).toLowerCase()] ?? "application/octet-stream",
        "Content-Security-Policy": SHELL_CSP_HEADER, "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin" } });
    }; this.shellProtoHandler = handler; this.el.protocol?.handle?.(SHELL_APP_SCHEME, handler);
    this.ensurePartitionShellProtocol(SHELL_PARTITION);
    const shellSession = this.el.session?.fromPartition(SHELL_PARTITION);
    lockPartitionDenyAll(shellSession); lockPartitionDenyAll(this.el.session?.defaultSession); }
  private ensurePartitionShellProtocol(partition: string) {
    if (!this.shellProtoHandler || this.protoPartitions.has(partition)) return;
    this.protoPartitions.add(partition);
    this.el.session?.fromPartition(partition)?.protocol?.handle?.(SHELL_APP_SCHEME, this.shellProtoHandler); }
  private assertMainFrame(ev: T.IpcMainInvokeEventLike) {
    if (ev.sender?.mainFrame !== undefined && (!ev.senderFrame || ev.senderFrame !== ev.sender.mainFrame)) {
      throw new Error("IPC restricted to main frame"); } }
  private assertShellSender(ev: T.IpcMainInvokeEventLike) { this.assertMainFrame(ev);
    if (!isShellAppOrigin(senderUrl(ev))) throw new Error("IPC restricted to fdb-app://shell"); }
  private resolveRemoteServer(ev: T.IpcMainInvokeEventLike): T.ServerSummary { this.assertMainFrame(ev);
    const srvId = typeof ev.sender?.id === "number" ? this.wcToServerId.get(ev.sender.id) : this.st.activeServerId;
    const srv = srvId ? this.findServer(srvId) : undefined;
    if (!srv || !isAllowedNavigation(senderUrl(ev), srv.url)) throw new Error("IPC caller origin mismatch");
    return srv; } private assertTrustedSender(ev: T.IpcMainInvokeEventLike): "shell" | T.ServerSummary {
    this.assertMainFrame(ev); return isShellAppOrigin(senderUrl(ev)) ? "shell" : this.resolveRemoteServer(ev); }
  private resolveLocalRunCaller(ev: T.IpcMainInvokeEventLike):
    | { readonly kind: "workbench"; readonly serverId: string }
    | { readonly kind: "remote"; readonly server: T.ServerSummary } {
    this.assertMainFrame(ev);
    if (isWorkbenchAppOrigin(senderUrl(ev))) {
      return { kind: "workbench", serverId: this.workbenchServerId ?? this.st.activeServerId ?? "local" }; }
    return { kind: "remote", server: this.resolveRemoteServer(ev) }; }
  private assertHarnessSender(ev: T.IpcMainInvokeEventLike): "shell" | "workbench" | T.ServerSummary {
    if (ev.sender?.mainFrame !== undefined && (!ev.senderFrame || ev.senderFrame !== ev.sender.mainFrame)) {
      throw deny("main_frame_required"); } const u = senderUrl(ev);
    if (isShellAppOrigin(u)) return "shell"; if (isWorkbenchAppOrigin(u)) return "workbench";
    const srvId = typeof ev.sender?.id === "number" ? this.wcToServerId.get(ev.sender.id) : this.st.activeServerId;
    const srv = srvId ? this.findServer(srvId) : undefined;
    if (!srv || !isAllowedNavigation(u, srv.url)) throw deny("untrusted_origin"); return srv; }
  private async confirmRemoteAction(title: string, message: string): Promise<boolean> {
    if (!this.el.dialog?.showMessageBox) return false;
    const res = await this.el.dialog.showMessageBox({ type: "warning",
      buttons: this.isZh() ? ["允许", "取消"] : ["Allow", "Cancel"], defaultId: 1, cancelId: 1, title, message });
    return res.response === 0; } private async reqConfirm(srv: T.ServerSummary, titleZh: string, titleEn: string,
    detailZh: string, detailEn: string) { if (!(await this.confirmRemoteAction(this.t(titleZh, titleEn),
      `${this.serverTitle(srv)} ${this.t(detailZh, detailEn)}`))) { throw deny("confirmation_required"); } }
  private registerIpcHandlers() { const h = this.el.ipcMain.handle.bind(this.el.ipcMain);
    const sh = (ch: string, fn: (...a: unknown[]) => unknown) =>
      h(ch, (e, ...a) => (this.assertShellSender(e), fn(...a)));
    const rm = (ch: string, fn: (s: T.ServerSummary, ...a: unknown[]) => unknown) =>
      h(ch, (e, ...a) => fn(this.resolveRemoteServer(e), ...a));
    const sr = (ch: string, fn: (c: "shell" | T.ServerSummary, ...a: unknown[]) => unknown) =>
      h(ch, (e, ...a) => fn(this.assertTrustedSender(e), ...a));
    const sid = (v: unknown) => reqCleanStr(v, 128, "serverId"), idArg = (v: unknown) => reqCleanStr(v, 128, "id");
    const okEdge = <R extends { ok: boolean }>(fn: (e: EdgeSupervisor) => Promise<R>) =>
      this.withEdgeOr(async (e) => (await fn(e)).ok, false);
    const delEdge = <R extends { deleted: boolean }>(fn: (e: EdgeSupervisor) => Promise<R>) =>
      this.withEdgeOr(async (e) => (await fn(e)).deleted, false);
    const S = SHELL_IPC_CHANNELS, R = REMOTE_IPC_CHANNELS, Q = QUICK_CAPTURE_IPC_CHANNELS;
    const qa = async (op: string, r?: unknown) => { const a = this.getActiveServer();
      const e = a && (await this.ensureRunningEdge()), ck = a && e ? await this.resolvePartitionCookieHeader(a) : "";
      if (!a || !e) return { ok: false, errorCode: a ? "EDGE_UNAVAILABLE" : "NO_ACTIVE_SERVER" };
      return e.quickAsk?.(op, defObj({ ...(isPlainObj(r) ? r : {}), serverId: a.id,
        cookieHeader: ck || undefined })); };
    sr(R.GET_APP_INFO, (): T.DesktopAppInfo => { const a = this.getActiveServer();
      return { version: this.appVer(), platform: process.platform, arch: process.arch,
        shellMode: "thin-rust-edge-shell", hostname: os.hostname(), deviceId: this.st.deviceId,
        serverId: a?.id ?? null, serverAlias: a ? this.serverTitle(a) : null, serverOrigin: a?.url ?? null,
        trustLevel: a?.trustLevel ?? "standard", hasTopChrome: this.pf.showTopChrome === true,
        isFullScreen: this.isFullScreenWindow(), titleBarInset: this.resolveTitleBarInset(),
        edgeSidecarVersion: this.edge?.sidecarVersion, embeddedWebAvailable: this.hasEmbeddedWebBundle() }; });
    sr(R.SET_TOP_CHROME_VISIBLE, (_c, v) => { this.st.preferences = { ...this.pf, showTopChrome: Boolean(v) };
      this.saveState(); this.syncViewBounds(); this.pushChr(); this.pushTopChromeState();
      return this.topChromePayload(); });
    for (const [c, fn] of [
      [R.GET_ACTIVE_SERVER, () => this.getActiveServer()], [R.GET_UPDATE_STATE, () => this.getUpdateState()],
      [R.UPDATE_DOWNLOAD, () => this.downloadUpdate()], [R.OPEN_SERVER_LAUNCHER, () => (this.openShell("/"), true)],
      [R.OPEN_DESKTOP_PREFERENCES, () => (this.openShell("/preferences"), true)],
      [R.OPEN_EXTERNAL, (c: "shell" | T.ServerSummary, u: unknown) => this.openExternalSafe(u, c === "shell" ?
        undefined : this.srvViews.get(c.id))] ] as Array<[string,
      (c: "shell" | T.ServerSummary, ...a: unknown[]) => unknown]>) sr(c, fn); sr(R.UPDATE_CHECK, async (caller,
      o) => { const rawFeed = isPlainObj(o) ? o["feedUrl"] : undefined; if (rawFeed === undefined)
        return this.checkForUpdates(); if (typeof rawFeed !== "string") throw ipcErr("INVALID_URL",
        "invalid_update_feed_url"); const norm = normalizeUpdateFeedUrl(rawFeed, { allowLoopbackHttp:
        this.allowLoopbackFeed() }); if (!norm) throw ipcErr("INVALID_URL", "invalid_update_feed_url"); if (caller !==
        "shell" && !isTrustedReleaseFeedUrl(norm)) { if (!isAllowedNavigation(norm, caller.url))
        throw deny("untrusted_update_feed"); await this.reqConfirm(caller, "使用自定义更新源", "Use Custom Update Feed",
        `请求从 ${norm} 检查更新。`, `requested checking updates from ${norm}.`); } return this.checkForUpdates({ feedUrl:
        norm }); }); sr(R.UPDATE_INSTALL, async (caller) => { if (caller !== "shell" && !(await
        this.confirmRemoteAction( this.t("安装 FDBase 更新", "Install FDBase Update"),
        `${this.serverTitle(caller)} ${this.t("请求安装已下载的桌面端更新。",
          "requested installing the downloaded desktop update.")}`))) {
      return { ok: false, reason: "USER_CANCELLED" }; } return this.installDownloadedUpdate(); });
    for (const [c, fn] of [
      [S.LIST_SERVERS, () => [...this.st.servers]], [S.REMOVE_SERVER, (id) => this.removeServer(sid(id))],
      [S.UPDATE_SERVER, (id, p) => this.updateServer(sid(id), p as T.UpdateServerInput)],
      [S.SWITCH_SERVER, (id) => this.switchServer(sid(id))], [S.RETURN_TO_SERVER, () => this.activateActiveServer()],
      [S.PROBE_SERVER, (t, o) => this.probeServer(reqCleanStr(t, 2048, "target"), o as T.ProbeServerOptions)],
      [S.GET_PENDING_PAIR, () => this.pendingPair], [S.CONFIRM_PAIR, () => this.confirmPendingPair()],
      [S.CANCEL_PAIR, () => ((this.pendingPair = null), true)], [S.GET_OFFLINE_STATE, () => this.offlineState],
      [S.RETRY_ACTIVE_SERVER, () => this.activateActiveServer(true)],
      [S.CONSUME_PENDING_ROUTE, () => { const r = this.pendingShellRoute; this.pendingShellRoute = null; return r; }],
      [S.OPEN_PAIR_LINK, async (u) => (await this.handleDeepLink(reqCleanStr(u, 2048, "rawFdbUrl")), true)],
      [S.SET_SERVER_LOCAL_CAPABILITIES, (s, p) => this.updateLocalCapabilities(sid(s), sanitizeCapabilities(p))],
      [S.SELECT_SERVER_ALLOWED_ROOT, (s) => this.selectAllowedRootViaDialog(sid(s))],
      [S.REMOVE_SERVER_ALLOWED_ROOT, (s, d) => this.removeAllowedRoot(sid(s), reqCleanStr(d, 4096, "dirPath"))],
      [S.GET_SERVER_CAPABILITIES, (s) => this.getServerCapabilities(sid(s))],
      [S.SET_SERVER_COMPUTE_ENABLED, (s, e) => this.setServerComputeEnabled(sid(s), Boolean(e))],
      [S.GET_SERVERS_COMPUTE_SUMMARY, () => this.getServersComputeSummary()],
      [S.DETECT_LOCAL_DEV_SERVERS, () => this.detectLocalDevServers()],
      [S.DETECT_LOCAL_RUNTIME, () => this.detectLocalRuntime()],
      [S.DISCOVER_LOCAL_INTELLIGENCE, (o) => this.discoverLocalIntelligence(isPlainObj(o) && Boolean(o["force"]))],
      [S.LIST_WATCH_FOLDERS, (s) => this.listWatchFoldersSafe(s)],
      [S.ADD_WATCH_FOLDER, (raw) => this.handleAddWatchFolder(raw)],
      [S.REMOVE_WATCH_FOLDER, (id) => delEdge((e) => e.deleteWatchFolder(idArg(id)))],
      [S.SYNC_WATCH_FOLDER_NOW, (id) => this.requireEdge().syncWatchFolder(idArg(id))],
      [S.TOGGLE_WATCH_FOLDER, (id, e) => this.requireEdge().toggleWatchFolder(idArg(id), Boolean(e))],
      [S.COPY_COMPLIANCE_NOTICE, (loc) => this.copyComplianceNotice(sOpt(loc))],
      [S.STOP_NATIVE_RECORDING, () => this.stopRecordingInternal()],
      [S.RESTART_EDGE_SIDECAR, () => this.restartEdgeSidecarInternal()],
      [S.GET_COMPANION_CONFIG, () => this.getCompanionConfig()], [S.UNSYNC_COMPANION, () => this.unsyncCompanion()],
      [S.SYNC_COMPANION, (s) => this.syncCompanion(defObj({ serverId: optStr(s) }))],
      [S.GET_FILE_CACHE_STATS, (s) => this.getFileCacheStats(optStr(s))],
      [S.CLEAR_FILE_CACHE, (s) => this.clearFileCache(optStr(s))],
      [S.SEND_TEST_NOTIFICATION, () => this.notify("FDBase", this.t("桌面通知已正常开启。",
        "Desktop notifications are active."))],
      [S.GET_DIAGNOSTICS_PREFERENCES, async () => this.runningEdge?.getDiagnosticsPreferences?.() ??
        this.fallbackDiagPrefs()], [S.RESET_DIAGNOSTICS_ID, () => this.requireEdge().resetDiagnosticsId()],
      [S.SUBMIT_FEEDBACK, (raw) => this.handleSubmitFeedback(raw)], [S.GET_APP_PREFERENCES, () => ({ ...this.pf })],
      [S.SET_APP_PREFERENCES, (p) => this.applyAppPreferencesPatch(p)],
      [S.OPEN_DATA_DIR, async () => (await this.el.shell.openPath?.(this.userDataDir), true)],
      [S.GET_CHROME_STATE, () => this.buildChromeState()], [Q.GET_CONTEXT, () => this.buildQuickCaptureContext()],
      [Q.READ_CLIPBOARD, () => this.readClipboard()], [Q.HIDE, () => (this.qcWin?.hide(), true)],
      [Q.SUBMIT, (i) => this.handleQuickCaptureSubmit(i as T.QuickCaptureSubmitInput)],
      [Q.ASK_CONTEXT, (o) => this.runningEdge?.quickAsk?.("context", o, 5_000) ?? { explicitOptIn: false }],
      [Q.ASK_STREAM, (i) => qa("stream", i)], [Q.ASK_CLARIFY, (i) => qa("clarify", i)],
      [Q.ASK_CLEAR, () => qa("clear")],
      [Q.ASK_SNAPSHOT, () => this.runningEdge?.getAskSnap?.(this.st.activeServerId ?? "") ?? null]
    ] as Array<[string, (...a: unknown[]) => unknown]>) sh(c, fn);
    sh(S.ADD_SERVER, async (i) => { const inp = i as T.AddServerInput, srv = await this.addServer(inp);
      if (inp?.setActive) await this.activateServerView(srv); return srv; });
    sh(S.INSPECT_SERVER_CERT, (o) => { if (!this.edge) throw ipcErr("EDGE_UNAVAILABLE");
      return this.edge.inspectCert(normalizeServerOrigin(reqCleanStr(o, 2048, "origin"))); });
    sh(S.GET_TENCENT_MEETING_WATCH_PRESET, async (): Promise<T.WatchFolderPreset | null> => {
      try { const r = await this.runningEdge?.getTencentMeetingWatchPreset?.(); if (r) return r; } catch { /* fb */ }
      const localDir = path.join(os.homedir(), "Documents", "TencentMeeting", "Recordings");
      return { id: "tencent_meeting_recordings", label: "Tencent Meeting Recordings", localDir,
        exists: fs.existsSync(localDir) && fs.statSync(localDir).isDirectory(),
        defaultRemotePrefix: "meetings/tencent-recordings", syncMode: "audio_import", stabilityWindowMs: 3000 }; });
    sh(S.OPEN_SYSTEM_AUDIO_SETTINGS, async () => { const url = process.platform === "darwin"
      ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
      : process.platform === "win32" ? "ms-settings:privacy-microphone" : "";
      if (!url) return false; await this.el.shell.openExternal(url); return true; });
    sh(S.SET_COMPANION_POLICY, (m, l) => { this.st.companionMode = m === "locked" ? "locked" : "follow_active";
      this.st.companionLockedServerId = sOpt(l) ?? null; this.saveState(); return this.getCompanionConfig(); });
    const diagSnap = () => defObj({ generatedAt: new Date().toISOString(), appVersion: this.appVer(),
      sidecarVersion: this.edge?.sidecarVersion, recentEvents: this.edge?.getRecentLogs?.() ?? [] });
    sh(S.GET_DIAGNOSTICS, diagSnap); sh(S.EXPORT_DIAGNOSTICS, async () => {
      const res = await this.el.dialog?.showSaveDialog?.({ defaultPath: "fdbase-diagnostics.json" });
      if (!res || res.canceled || !res.filePath) return { canceled: true };
      const snap = { ...diagSnap(), platform: process.platform, arch: process.arch,
        serverCount: this.st.servers.length };
      fs.writeFileSync(res.filePath, JSON.stringify(snap, null, 2), { mode: 0o600 });
      return { canceled: false, path: res.filePath }; }); sh(S.UPDATE_DIAGNOSTICS_PREFERENCES, async (raw) => {
      const p = isPlainObj(raw) ? (raw as T.DiagnosticsPreferencesPatchIPC) : {};
      const prefPatch = defObj({ crashReportingEnabled: bOpt(p.crashReportingEnabled),
        telemetryEnabled: bOpt(p.telemetryEnabled), offlineMode: bOpt(p.offlineMode) });
      if (Object.keys(prefPatch).length > 0) { this.st.preferences = { ...this.pf, ...prefPatch }; this.saveState();
        this.syncUpdateDisabled(); }
      return this.runningEdge?.updateDiagnosticsPreferences?.(p) ?? this.fallbackDiagPrefs(p.ingestUrl); });
    sh(S.LIST_PENDING_CRASHES, async () => { const e = this.runningEdge;
      if (!e?.listPendingCrashes) return readFallbackCrashFiles(this.crashDir());
      await drainFallbackCrashFiles(this.crashDir(), e); return (await e.listPendingCrashes()).crashes; });
    sh(S.SUBMIT_PENDING_CRASH, (id, raw) => { if (this.isOfflineUpdateMode()) throw ipcErr("OFFLINE_MODE",
      "offline_mode_active"); return this.requireEdge().submitPendingCrash(reqCleanStr(id, 80, "crashId"),
      isPlainObj(raw) ? (raw as T.SubmitCrashInputIPC) : undefined); }); sh(S.DISMISS_PENDING_CRASH, async (id) => {
      const cid = reqCleanStr(id, 80, "crashId"); if (!/^[A-Za-z0-9_-]{1,80}$/.test(cid)) throw bad("crashId");
      const lf = path.join(this.crashDir(), `pending-${cid}.json`); let rem = false;
      if (fs.existsSync(lf)) { try { fs.unlinkSync(lf); rem = true; } catch { /* ignore */ } }
      return Boolean((await this.runningEdge?.dismissPendingCrash?.(cid))?.dismissed || rem); });
    sh(S.REVEAL_PATH, (p) => { const t = optStr(p); if (!t || t.length > 4096 || CONTROL_CHAR_RE.test(t) ||
      !path.isAbsolute(t) || t.split(/[\\/]+/).includes("..")) return false;
      this.el.shell.showItemInFolder?.(path.resolve(t)); return true; }); sh(S.CHROME_ACTION, async (i) => {
      if (!isPlainObj(i)) return false;
      const action = i["action"] as T.ChromeActionInput["action"], sidArg = sOpt(i["serverId"]), wc = this.actWc();
      const ops: Record<T.ChromeActionInput["action"], () => unknown> = { back: () => wcNav(wc).back(),
        forward: () => wcNav(wc).fwd(), reload: () => wc?.reload?.(), "force-reload": () => wc?.reloadIgnoringCache?.(),
        "open-launcher": () => this.openShell("/"), "open-prefs": () => this.openShell("/preferences"),
        "open-quick-capture": () => this.openQuickCapture(), "open-feedback": () => this.openFeedbackModal(),
        "switch-server": () => (sidArg ? this.switchServer(sidArg) : undefined) };
      if (Object.hasOwn(ops, action)) await ops[action](); return true; }); sh(S.FIND_IN_PAGE, (q, opts) => {
      const wc = this.actWc(); if (!wc?.findInPage || typeof q !== "string" || !q.trim() || q.length > 512 ||
        CONTROL_CHAR_RE.test(q)) return false; const o = isPlainObj(opts) ? defObj({ forward: bOpt(opts["forward"]),
        findNext: bOpt(opts["findNext"]), matchCase: bOpt(opts["matchCase"]) }) : undefined;
      wc.findInPage(q, o); return true; }); sh(S.STOP_FIND_IN_PAGE, () => { const wc = this.actWc();
      if (!wc?.stopFindInPage) return false; wc.stopFindInPage("clearSelection"); return true; });
    sh(Q.ASK_EXPAND, async (r) => { this.qcWin?.hide(); this.showMainWindow();
      return (await this.navigateActiveServer(typeof r === "string" && r[0] === "/" ? r : "/spaces"), true); });
    for (const [c, fn] of [[R.REDEEM_OIDC_CODE, (s, code) => this.oidcManager.redeemManualCode(s.id, String(code))],
      [R.CANCEL_OIDC_LOGIN, (s) => this.oidcManager.cancelForServer(s.id, "user_cancelled")],
      [R.BIND_SERVER_VFS_TOKEN, (s, t) => this.bindServerTokenInternal(s.id, reqCleanStr(t, 4096, "token"))],
      [R.GET_LOCAL_CAPABILITIES, (s) => ({ ...this.getPolicy(s.id).capabilities })],
      [R.LIST_ALLOWED_ROOTS, (s) => this.allowedRootsSnapshot(s.id)],
      [R.SELECT_ALLOWED_ROOT, (s) => this.selectAllowedRootViaDialog(s.id)],
      [R.DISCOVER_LOCAL_INTELLIGENCE, (s) => (this.assertSecure(s), this.discoverLocalIntelligence())],
      [R.GET_NODE_BINDING_STATUS, (s) => this.withEdgeOr((e) => e.getNodeBinding(s.id), unboundStatus(s.id))],
      [R.CLEAR_FILE_CACHE, (s) => this.clearFileCache(s.id)],
      [R.GET_COMPANION_STATUS, async (s) => (await this.getCompanionConfig(s.id)).status],
      [R.CACHE_AND_OPEN_FILE, (s, raw) => this.cacheAndOpenFile(s, raw as T.CacheOpenFileInput)],
      [R.GET_FILE_CACHE_STATS, (s) => this.getFileCacheStats(s.id)],
      [R.GET_EDGE_DESKTOP_SNAPSHOT, (s) => this.requireEdge().getDesktopSnapshot(s.id)],
      [R.RETRY_SPOOLED_AUDIO, (s, id) => this.retrySpooledAudio(s, String(id))],
      [R.GET_AUDIO_DEVICES, () => this.withEdgeOr(async (e) => (await e.listAudioDevices().catch(() =>
        ({ devices: [] }))).devices, [])],
      [R.LIST_MEETING_SESSIONS, () => this.withEdgeOr((e) => e.listMeetingSessions(), { sessions: [],
        autoRecordStarted: false as const })],
      [R.COPY_COMPLIANCE_NOTICE, (_s, loc) => this.copyComplianceNotice(sOpt(loc))],
      [R.LIST_SPOOLED_AUDIO, (s) => this.withEdgeOr(async (e) => (await e.listSpooledAudio(s.id)).entries, [])],
      [R.DELETE_SPOOLED_AUDIO, (s, id) => delEdge((e) => e.deleteSpooledAudio(s.id, idArg(id)))]
    ] as Array<[string, (s: T.ServerSummary, ...a: unknown[]) => unknown]>) rm(c, fn);
    rm(R.GET_SERVER_META, (srv): T.ServerMetaIPC => defObj({ serverId: srv.id, serverOrigin: srv.url,
      serverAlias: this.serverTitle(srv), envColor: srv.envColor, trustLevel: srv.trustLevel,
      hasPinnedCert: Boolean(srv.pinnedCertSpkiSha256 || srv.extraPinnedOrigins?.length) }) as T.ServerMetaIPC);
    rm(R.START_OIDC_LOGIN, (srv, slug): Promise<T.OidcLoginResult> => this.oidcManager.startLogin({
      serverId: srv.id, origin: srv.url, providerSlug: String(slug), openExternal: async (u) => {
        if (!(await this.openExternalSafe(u, this.srvViews.get(srv.id)))) {
          throw ipcErr("INVALID_URL", "unsafe_external_url"); } }, onAuthenticated: () => this.showMainWindow(),
      exchangeCode: async ({ serverId, origin, code, codeVerifier }) => {
        const ex = await this.postSameOriginJson<{ desktop_token?: string }>(
          serverId, origin, "/api/v1/auth/desktop/exchange",
          { code, code_verifier: codeVerifier, device_name: os.hostname() }, { Origin: origin });
        if (!ex.ok) return { ok: false, errorCode: ex.errorCode }; if (ex.data.desktop_token) {
          await this.bindServerTokenInternal(serverId, ex.data.desktop_token);
          await this.exchangeWebSessionTicket(serverId, ex.data.desktop_token).catch(() => false); }
        return { ok: true }; } })); rm(R.GET_COMPUTE_STATUS, async (srv) => {
      const snap = await this.runningEdge?.getNodeStatus(srv.id).catch(() => null);
      const base = this.srvSnaps.get(srv.id) ?? this.compSnap; return snap?.computeNode && isPlainObj(snap.computeNode)
        ? { ...base, ...(snap.computeNode as Partial<T.ComputeNodeSnapshot>) } : base; });
    rm(R.SET_COMPUTE_ENABLED, async (srv, e) => { const enabled = Boolean(e); if (enabled) { this.assertSecure(srv);
        await this.reqConfirm(srv, "启用本机计算节点", "Enable Local Compute Node",
          "请求在本机启用本地计算执行能力。", "requested enabling local compute execution on this device."); }
      return this.setComputeNodeEnabled(enabled, srv.id); });
    rm(R.SET_LOCAL_CAPABILITIES, async (srv, raw) => { const p = sanitizeCapabilities(raw);
      if (p.localCliAgents === true || p.localModelBridge === true) this.assertSecure(srv);
      const cur = this.getPolicy(srv.id).capabilities;
      if ((Object.keys(p) as Array<keyof T.LocalCapabilities>).some((k) => p[k] === true && !cur[k])) {
        await this.reqConfirm(srv, "允许本机能力", "Allow Local Capabilities",
          "请求启用本机工作站能力。", "requested enabling local workstation capabilities."); }
      return this.updateLocalCapabilities(srv.id, p); });
    rm(R.REMOVE_ALLOWED_ROOT, async (srv, d) => { const dir = reqCleanStr(d, 4096, "dirPath");
      await this.reqConfirm(srv, "移除授权目录", "Remove Authorized Folder",
        `请求移除授权目录 ${dir}。`, `requested removing authorized folder ${dir}.`);
      return this.removeAllowedRoot(srv.id, dir); });
    rm(R.BIND_NODE_CREDENTIALS, async (srv, raw): Promise<T.NodeBindingStatus> => { this.assertSecure(srv);
      if (!isPlainObj(raw)) throw bad("bind_credentials");
      const slug = reqCleanStr(raw["slug"], 128, "slug"), nodeToken = reqCleanStr(raw["nodeToken"], 2048, "nodeToken");
      await this.reqConfirm(srv, "绑定本机计算节点", "Bind Local Compute Node",
        "请求在本机绑定计算节点凭证。", "requested binding local compute node credentials on this device.");
      return this.withEdgeOr((e) => e.bindNode(defObj({ serverId: srv.id, serverUrl: srv.url, slug, nodeToken,
        pinnedCertSpkiSha256: srv.pinnedCertSpkiSha256 }) as T.EdgeBindNodeReq), unboundStatus(srv.id)); });
    const lr = (ch: string, fn: (c: ReturnType<FDBaseDesktopApp["resolveLocalRunCaller"]>, ...a: unknown[]) =>
      unknown) => h(ch, (e, ...a) => fn(this.resolveLocalRunCaller(e), ...a));
    const lrSid = (c: ReturnType<FDBaseDesktopApp["resolveLocalRunCaller"]>) =>
      c.kind === "workbench" ? c.serverId : c.server.id;
    lr(R.START_LOCAL_RUN, (c, raw) => this.handleStartLocalRun(c, raw));
    lr(R.CANCEL_LOCAL_RUN, (c, id, r) => okEdge((e) => e.cancelLocalRun(reqCleanStr(id, 128, "runId"),
      typeof r === "string" ? r.slice(0, 512) : undefined, lrSid(c))));
    lr(R.STEER_LOCAL_RUN, (c, id, p) => { const runId = reqCleanStr(id, 128, "runId");
      if (typeof p !== "string" || !p.trim() || p.length > 65_536) throw bad("prompt");
      return okEdge((e) => e.steerLocalRun(runId, p, "steer", lrSid(c))); });
    lr(R.RESPOND_LOCAL_PERMISSION, (c, raw) => { if (!isPlainObj(raw)) throw bad("permission");
      reqCleanStr(raw["runId"], 128, "runId"); reqCleanStr(raw["requestId"], 128, "requestId");
      return okEdge((e) => e.respondLocalPermission(raw as unknown as T.LocalPermissionResponseInput, lrSid(c))); });
    rm(R.SYNC_COMPANION, async (srv, raw) => { await this.reqConfirm(srv, "同步伴侣工具配置", "Sync Companion Config",
        "请求写入本机伴侣 MCP 配置文件。", "requested writing local companion MCP configuration files.");
      const inp = isPlainObj(raw) ? (raw as T.CompanionSyncInput) : {};
      return this.syncCompanion(defObj({ serverId: srv.id, targets: strArray(inp.targets),
        patToken: sOpt(inp.patToken), tokenId: sOpt(inp.tokenId) })); });
    rm(R.UNSYNC_COMPANION, async (srv, targets) => { await this.reqConfirm(srv, "移除伴侣工具配置", "Remove Companion Config",
        "请求移除本机伴侣 MCP 配置项。", "requested removing local companion MCP configuration entries.");
      return this.unsyncCompanion(strArray(targets)); });
    rm(R.START_NATIVE_RECORDING, async (srv, i) => { const raw = isPlainObj(i) ? (i as Record<string, unknown>) : {};
      if (raw["enableCrossMeetingVoiceprint"] === true) throw deny("voiceprint_hard_locked_false");
      const cm = raw["consentMode"], cap = raw["captureMode"], tb = raw["targetProcessBundleId"];
      if (cm !== undefined && (typeof cm !== "string" || !VALID_AUDIO_CONSENT_MODES.has(cm as T.AudioConsentMode)))
        throw bad("invalid_consent_mode");
      if (cap !== undefined && (typeof cap !== "string" || !VALID_AUDIO_CAPTURE_MODES.has(cap as T.AudioCaptureMode)))
        throw bad("invalid_capture_mode");
      if (tb !== undefined && (typeof tb !== "string" || !RE_BUNDLE_ID.test(tb.trim())))
        throw bad("invalid_target_process_bundle_id");
      await this.reqConfirm(srv, "开启本机录音", "Start Native Audio Recording",
        "请求开启本机麦克风/系统音频录制。", "requested starting native microphone/system audio recording.");
      const sp = process.platform === "darwin" ? this.el.systemPreferences : undefined;
      if (sp?.getMediaAccessStatus) {
        if (sp.getMediaAccessStatus("microphone") === "not-determined")
          await sp.askForMediaAccess?.("microphone").catch(() => false);
        if (["denied", "restricted"].includes(sp.getMediaAccessStatus("microphone"))) {
          this.audioWarning = "tcc"; this.pushChr(); } }
      const payload = defObj({ ...(raw as T.NativeRecordingStartInput), enableCrossMeetingVoiceprint: false as const,
        consentMode: (cm as T.AudioConsentMode | undefined) ?? "explicit_banner",
        targetProcessBundleId: typeof tb === "string" ? tb.trim() : undefined,
        captureMode: cap as T.AudioCaptureMode | undefined }) as T.NativeRecordingStartInput;
      const st = await this.requireEdge("AUDIO_UNAVAILABLE").startNativeRecording(srv.id, payload);
      if (st?.active) { this.recActive = true; this.recSrvId = srv.id; this.recStartMs = st.startedAtMs ?? Date.now();
        this.audioWarning = this.warnFrom(st); this.refUi(); } return st; });
    rm(R.STOP_NATIVE_RECORDING, async (srv) => {
      if (this.recSrvId && this.recSrvId !== srv.id) throw deny("recording_owned_by_another_workspace");
      const res = await this.stopRecordingInternal(); if (!res) throw ipcErr("AUDIO_UNAVAILABLE"); return res; });
    rm(R.INGEST_DROPPED_FILES, async (srv, raw) => { if (!isPlainObj(raw) || !Array.isArray(raw["files"]))
        throw bad("drop_ingest");
      const spaceSlug = reqCleanStr(raw["spaceSlug"] ?? "personal", 64, "spaceSlug");
      const remotePrefix = optStr(raw["remotePrefix"]), files: T.DesktopDropFileSpec[] = [];
      for (const item of raw["files"].slice(0, 64)) { if (!isPlainObj(item)) continue;
        const lp = reqCleanStr(item["localPath"], 4096, "localPath");
        if (!path.isAbsolute(lp) || lp.split(/[\\/]+/).includes("..")) throw bad("localPath");
        files.push(defObj({ localPath: lp, relativeName: optStr(item["relativeName"]) }) as T.DesktopDropFileSpec); }
      if (!files.length) throw bad("files");
      const cookieHeader = await this.resolvePartitionCookieHeader(srv);
      return this.requireEdge().dropIngestFiles(defObj({ serverId: srv.id, spaceSlug, remotePrefix, files,
        cookieHeader }) as T.EdgeDesktopDropIngestReq); });
    rm(R.NOTIFY_NATIVE, (_srv, raw) => { const prefs = this.pf;
      if (!this.el.Notification || !this.notifOn() || !isPlainObj(raw)) return false;
      const focused = Boolean((this.win as BaseWindow & { isFocused?(): boolean } | null)?.isFocused?.());
      if (raw["force"] !== true && prefs.notifyOnlyWhenUnfocused && focused) return false;
      const prefKey = NOTIFY_CAT_PREF[sOpt(raw["category"])?.trim().toLowerCase() ?? "general"];
      if (prefKey && prefs[prefKey] === false) return false; const clean = (v: unknown, lim: number) =>
        typeof v === "string" ? v.replace(CONTROL_CHAR_RE, "").trim().slice(0, lim) : "";
      const title = clean(raw["title"], 200), body = clean(raw["body"], 1000); if (!title || !body) return false;
      const rr = raw["routePath"];
      const okRt = typeof rr === "string" && rr.startsWith("/") && !rr.startsWith("//") && !CONTROL_CHAR_RE.test(rr);
      return this.notify(title, body, () => { this.showMainWindow(); if (okRt) void this.navigateActiveServer(rr); });
    }); this.registerHarnessIpcHandlers(h); }
  private registerHarnessIpcHandlers(h: ElectronRuntimeLike["ipcMain"]["handle"]) {
    const C = REMOTE_IPC_CHANNELS;
    const hr = (ch: string, fn: (...a: unknown[]) => unknown) =>
      h(ch, (e, ...a) => (this.assertHarnessSender(e), fn(...a)));
    const safePath = (v: unknown, label: string): string => {
      const p = reqCleanStr(v, 4096, label);
      if (p.split(/[\\/]+/).includes("..")) throw bad(label); return p; };
    const safeId = (v: unknown, label: string): string => {
      const id = reqCleanStr(v, 128, label);
      if (!RE_SAFE_ID.test(id) || id.includes("..")) throw bad(label); return id; };
    const safeThread = (v: unknown): string => {
      const id = reqCleanStr(v, 128, "threadId");
      if (!RE_THREAD_ID.test(id) || id.includes("..")) throw bad("threadId"); return id; };
    const safeTrust = (v: unknown, label: string): T.FolderTrustLevelIPC => {
      if (typeof v !== "string" || !VALID_FOLDER_TRUST.has(v as T.FolderTrustLevelIPC)) throw bad(label);
      return v as T.FolderTrustLevelIPC; };
    const safeDim = (v: unknown, min: number, max: number, label: string): number => {
      if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw bad(label); return v; };
    hr(C.HARNESS_GET_REGISTRY, () => this.requireEdge().getHarnessRegistry());
    hr(C.HARNESS_UPSERT_AGENT, (raw) => { if (!isPlainObj(raw)) throw bad("harness_agent");
      const id = safeP2Id(raw["id"], "id");
      const cmdRaw = raw["command"] !== undefined ? raw["command"] : raw["binary"];
      const command = reqCleanStr(cmdRaw, 128, "command");
      const rawArgs = raw["args"];
      const badArg = (a: unknown) => typeof a !== "string" || a.length > 256 || a.includes("\0");
      if (rawArgs !== undefined && (!Array.isArray(rawArgs) || rawArgs.length > 32 || rawArgs.some(badArg)))
        throw bad("args");
      const inp = defObj({ id, command, binary: command,
        name: raw["name"] !== undefined ? reqCleanStr(raw["name"], 128, "name") : undefined,
        args: rawArgs as string[] | undefined,
        homepage: raw["homepage"] !== undefined ? reqCleanStr(raw["homepage"], 512, "homepage") : undefined,
      }) as T.UpsertHarnessAgentInputIPC;
      return this.requireEdge().upsertHarnessAgent(inp); });
    hr(C.HARNESS_REMOVE_AGENT, async (id) =>
      (await this.requireEdge().removeHarnessAgent(safeP2Id(id, "id"))).deleted);
    hr(C.TRUST_PICK_DIRECTORY, async () => {
      const pk = await this.el.dialog?.showOpenDialog({ properties: ["openDirectory"] });
      return !pk || pk.canceled || !pk.filePaths[0] ? null : pk.filePaths[0]; });
    hr(C.TRUST_LIST_FOLDERS, async () => (await this.requireEdge().listTrustedFolders()).folders);
    hr(C.TRUST_GRANT_FOLDER, (raw) => { if (!isPlainObj(raw)) throw bad("trust_input");
      const inp = defObj({ path: safePath(raw["path"], "path"),
        trustLevel: safeTrust(raw["trustLevel"], "trustLevel"),
        label: raw["label"] !== undefined ? reqCleanStr(raw["label"], 128, "label") : undefined,
        note: raw["note"] !== undefined ? reqCleanStr(raw["note"], 512, "note") : undefined,
      }) as T.GrantFolderTrustInputIPC; return this.requireEdge().grantFolderTrust(inp); });
    hr(C.TRUST_REVOKE_FOLDER, async (p) => {
      const res = await this.requireEdge().revokeFolderTrust(safePath(p, "path"));
      return Boolean(res.revoked ?? res.deleted); });
    hr(C.TRUST_CHECK_FOLDER, (p, lvl) => this.requireEdge().checkFolderTrust(safePath(p, "path"),
      lvl !== undefined ? safeTrust(lvl, "requiredLevel") : undefined));
    hr(C.WORKTREE_CREATE, (raw) => { if (!isPlainObj(raw)) throw bad("worktree_input");
      const inp = defObj({ repoRoot: safePath(raw["repoRoot"], "repoRoot"), threadId: safeThread(raw["threadId"]),
        baseRef: raw["baseRef"] !== undefined ? reqCleanStr(raw["baseRef"], 256, "baseRef") : undefined,
        branchPrefix: raw["branchPrefix"] !== undefined ? reqCleanStr(raw["branchPrefix"], 64, "branchPrefix") :
          undefined }) as T.WorktreeCreateInputIPC; return this.requireEdge().createWorktree(inp); });
    hr(C.WORKTREE_LIST, async (r) => (await this.requireEdge().listWorktrees(safePath(r, "repoRoot"))).worktrees);
    hr(C.WORKTREE_DIFF, (r, t) => this.requireEdge().diffWorktree(safePath(r, "repoRoot"), safeThread(t)));
    hr(C.WORKTREE_CLEANUP, (raw) => { if (!isPlainObj(raw)) throw bad("worktree_cleanup");
      const inp = defObj({ repoRoot: safePath(raw["repoRoot"], "repoRoot"), threadId: safeThread(raw["threadId"]),
        force: bOpt(raw["force"]), deleteBranch: bOpt(raw["deleteBranch"]) }) as T.WorktreeCleanupInputIPC;
      return this.requireEdge().cleanupWorktree(inp); });
    hr(C.PTY_SPAWN, (raw) => { if (!isPlainObj(raw)) throw bad("pty_spawn");
      const cmd = reqCleanStr(raw["command"], 1024, "command"), rawArgs = raw["args"];
      const badArg = (a: unknown) => typeof a !== "string" || a.length > 8192 || a.includes("\0");
      if (rawArgs !== undefined && (!Array.isArray(rawArgs) || rawArgs.length > 64 || rawArgs.some(badArg)))
        throw bad("args");
      let env: Record<string, string> | undefined; if (raw["env"] !== undefined) {
        if (!isPlainObj(raw["env"])) throw bad("env"); env = {};
        for (const [k, v] of Object.entries(raw["env"]).slice(0, 64)) {
          if (typeof v !== "string" || !k.trim() || CONTROL_CHAR_RE.test(k) || v.includes("\0")) throw bad("env");
          env[k] = v; } }
      const inp = defObj({ command: cmd, args: rawArgs as string[] | undefined,
        cwd: raw["cwd"] !== undefined ? safePath(raw["cwd"], "cwd") : undefined, env,
        cols: raw["cols"] !== undefined ? safeDim(raw["cols"], 1, 500, "cols") : undefined,
        rows: raw["rows"] !== undefined ? safeDim(raw["rows"], 1, 200, "rows") : undefined,
        sessionId: raw["sessionId"] !== undefined ? safeId(raw["sessionId"], "sessionId") : undefined,
      }) as T.PtySpawnInputIPC; return this.requireEdge().spawnPty(inp); });
    hr(C.PTY_LIST, async () => (await this.requireEdge().listPtySessions()).sessions);
    hr(C.PTY_WRITE, async (id, input) => { const sid = safeId(id, "sessionId");
      if (typeof input !== "string" || input.length > 65_536) throw bad("input");
      return (await this.requireEdge().writePtyInput(sid, input)).ok; });
    hr(C.PTY_RESIZE, async (id, cols, rows) => (await this.requireEdge().resizePty(safeId(id, "sessionId"),
      safeDim(cols, 1, 500, "cols"), safeDim(rows, 1, 200, "rows"))).ok);
    hr(C.PTY_CLOSE, async (id) => (await this.requireEdge().closePty(safeId(id, "sessionId"))).deleted);
    hr(C.WORKBENCH_OPEN, (id) => this.openEmbeddedWorkbench(
      id !== undefined ? reqCleanStr(id, 128, "serverId") : undefined));
    hr(C.WORKBENCH_CONTEXT, () => this.getWorkbenchContext());
    hr(C.SHIM_SPAWN, (raw) => { if (!isPlainObj(raw)) throw bad("shim_spawn");
      const cmd = reqCleanStr(raw["command"], 1024, "command"), cwd = safePath(raw["cwd"], "cwd");
      const rawArgs = raw["args"];
      const badArg = (a: unknown) => typeof a !== "string" || a.length > 8192 || a.includes("\0");
      if (rawArgs !== undefined && (!Array.isArray(rawArgs) || rawArgs.length > 64 || rawArgs.some(badArg)))
        throw bad("args");
      const inp = defObj({ command: cmd, cwd, args: rawArgs as string[] | undefined,
        sessionId: raw["sessionId"] !== undefined ? safeId(raw["sessionId"], "sessionId") : undefined });
      return this.requireEdge().requestJson<T.ShimSessionInfoIPC>("POST", "/v1/shim/spawn", inp); });
    hr(C.SHIM_LIST, async () => (await this.requireEdge().listShimSessions()).sessions);
    hr(C.SHIM_RESOLVE_HITL, async (id, reqId, d) => {
      if (typeof d !== "string" || !VALID_SHIM_DECISIONS.has(d as T.ShimHitlDecisionIPC)) throw bad("decision");
      return (await this.requireEdge().resolveShimHitl(safeId(id, "sessionId"), safeId(reqId, "requestId"),
        d as T.ShimHitlDecisionIPC)).ok; });
    hr(C.SHIM_SIGNAL, async (id, sig) => {
      if (typeof sig !== "string" || !VALID_SHIM_SIGNALS.has(sig as T.ShimSignalIPC)) throw bad("signal");
      return (await this.requireEdge().signalShimSession(safeId(id, "sessionId"), sig as T.ShimSignalIPC)).ok; });
    const safeP2Id = (v: unknown, label: string): string => {
      const id = reqCleanStr(v, 128, label);
      if (!RE_THREAD_ID.test(id) || id.includes("..")) throw bad(label); return id; };
    const safeInt = (v: unknown, min: number, max: number, label: string): number => {
      if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw bad(label); return v; };
    const safeHost = (v: unknown): string => {
      const host = reqCleanStr(v, 255, "host");
      if (host.startsWith("-") || !/^[A-Za-z0-9\[][A-Za-z0-9._:\[\]-]{0,254}$/.test(host)) throw bad("host");
      return host; };
    hr(C.FALLBACK_GET_STATUS, () => this.requireEdge().getFallbackStatus());
    hr(C.FALLBACK_SET_PROFILES, (raw) => {
      if (!Array.isArray(raw) || raw.length > 64) throw bad("profiles");
      const profiles = raw.map((item): T.FallbackProfileIPC => {
        if (!isPlainObj(item)) throw bad("profile");
        if (typeof item["enabled"] !== "boolean") throw bad("enabled");
        return defObj({ id: safeP2Id(item["id"], "profileId"), engine: reqCleanStr(item["engine"], 64, "engine"),
          label: reqCleanStr(item["label"], 128, "label"),
          model: item["model"] !== undefined ? reqCleanStr(item["model"], 128, "model") : undefined,
          billingMode: item["billingMode"] !== undefined ? reqCleanStr(item["billingMode"], 64, "billingMode") :
            undefined, priority: safeInt(item["priority"], 0, 10_000, "priority"),
          enabled: item["enabled"] }) as T.FallbackProfileIPC; });
      return this.requireEdge().setFallbackProfiles(profiles); });
    hr(C.FALLBACK_CLEAR_HEALTH, async (id) =>
      (await this.requireEdge().clearFallbackHealth(safeP2Id(id, "profileId"))).ok);
    hr(C.USAGE_GET_LIMITS, () => this.requireEdge().getUsageLimits());
    hr(C.USAGE_RECORD, async (raw) => { if (!isPlainObj(raw)) throw bad("usage_record");
      const cost = raw["costUsd"];
      if (cost !== undefined && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0 || cost > 100_000))
        throw bad("costUsd");
      const inp = defObj({ provider: reqCleanStr(raw["provider"], 64, "provider"),
        profileId: raw["profileId"] !== undefined ? safeP2Id(raw["profileId"], "profileId") : undefined,
        model: raw["model"] !== undefined ? reqCleanStr(raw["model"], 128, "model") : undefined,
        billingMode: raw["billingMode"] !== undefined ? reqCleanStr(raw["billingMode"], 64, "billingMode") : undefined,
        inputTokens: safeInt(raw["inputTokens"], 0, 1_000_000_000, "inputTokens"),
        outputTokens: safeInt(raw["outputTokens"], 0, 1_000_000_000, "outputTokens"),
        cacheReadTokens: raw["cacheReadTokens"] !== undefined
          ? safeInt(raw["cacheReadTokens"], 0, 1_000_000_000, "cacheReadTokens") : undefined,
        cacheWriteTokens: raw["cacheWriteTokens"] !== undefined
          ? safeInt(raw["cacheWriteTokens"], 0, 1_000_000_000, "cacheWriteTokens") : undefined,
        costUsd: cost }) as T.UsageRecordInputIPC;
      return (await this.requireEdge().recordUsage(inp)).ok; });
    hr(C.SSH_LIST_NODES, async () => (await this.requireEdge().listSshNodes()).nodes);
    hr(C.SSH_UPSERT_NODE, (raw) => { if (!isPlainObj(raw)) throw bad("ssh_node");
      const user = raw["user"] !== undefined ? reqCleanStr(raw["user"], 64, "user") : undefined;
      if (user !== undefined && (user.startsWith("-") || !/^[A-Za-z0-9._-]+$/.test(user))) throw bad("user");
      const idFile = raw["identityFile"] !== undefined ? safePath(raw["identityFile"], "identityFile") : undefined;
      if (idFile?.startsWith("-")) throw bad("identityFile");
      const shk = raw["strictHostKey"];
      if (shk !== undefined && shk !== "strict" && shk !== "accept_new") throw bad("strictHostKey");
      let tags: string[] | undefined; if (raw["tags"] !== undefined) {
        if (!Array.isArray(raw["tags"]) || raw["tags"].length > 16) throw bad("tags");
        tags = raw["tags"].map((t) => reqCleanStr(t, 64, "tag")); }
      const target = defObj({ id: safeP2Id(raw["id"], "nodeId"), label: reqCleanStr(raw["label"], 128, "label"),
        host: safeHost(raw["host"]),
        port: raw["port"] !== undefined ? safeInt(raw["port"], 1, 65_535, "port") : undefined, user,
        identityFile: idFile, remoteSocketPath: safePath(raw["remoteSocketPath"], "remoteSocketPath"),
        strictHostKey: shk as T.SshHostKeyPolicyIPC | undefined, tags }) as T.SshNodeTargetIPC;
      return this.requireEdge().upsertSshNode(target); });
    hr(C.SSH_REMOVE_NODE, async (id) => (await this.requireEdge().removeSshNode(safeP2Id(id, "nodeId"))).deleted);
    hr(C.SSH_PROBE_NODE, (id) => this.requireEdge().probeSshNode(safeP2Id(id, "nodeId")));
    hr(C.VOICE_GET_STATUS, () => this.requireEdge().getVoiceDictationStatus());
    hr(C.VOICE_DISPATCH, (raw) => { if (!isPlainObj(raw)) throw bad("voice_dispatch");
      const tr = raw["transcript"];
      if (typeof tr !== "string" || !tr.trim() || tr.length > 32_768 || tr.includes("\0")) throw bad("transcript");
      const inp = defObj({ transcript: tr.trim(),
        targetSessionId: raw["targetSessionId"] !== undefined ? safeId(raw["targetSessionId"], "targetSessionId") :
          undefined,
        targetKind: raw["targetKind"] !== undefined ? reqCleanStr(raw["targetKind"], 32, "targetKind") : undefined,
        language: raw["language"] !== undefined ? reqCleanStr(raw["language"], 32, "language") : undefined,
        autoSubmit: bOpt(raw["autoSubmit"]) }) as T.VoiceDictationDispatchInputIPC;
      return this.requireEdge().dispatchVoiceDictation(inp); });
    const wb = (ch: string, fn: (...a: unknown[]) => unknown) => h(ch, (e, ...a) => {
      if (this.assertHarnessSender(e) !== "workbench") throw deny("workbench_origin_required");
      return fn(...a); });
    hr(C.LOCAL_STATUS, () => this.getLocalInstanceStatus());
    hr(C.LOCAL_START, () => this.startLocalInstanceAndOpen());
    hr(C.SHELL_OPEN_LAUNCHER, () => (this.openShell("/", this.st.activeServerId === "local" ? "url" : undefined),
      true));
    wb(C.LOCAL_BOOTSTRAP_SESSION, () => this.bootstrapLocalSession());
    wb(C.WORKBENCH_LIST_SERVERS, () => ({ activeServerId: this.st.activeServerId, servers: [...this.st.servers] }));
    wb(C.WORKBENCH_SWITCH_SERVER, async (id) => {
      const sid = reqCleanStr(id, 128, "serverId");
      if (sid === "local") { const r = await this.startLocalInstanceAndOpen();
        return r.state === "ready" || r.state === "running"; }
      await this.switchServer(sid); return true; }); }
  private applyAppPreferencesPatch(p: unknown): T.DesktopAppPreferences {
    const patch = sanitizePreferencesPatch(p, this.allowLoopbackFeed()); this.st.preferences = { ...this.pf, ...patch };
    if (this.el.nativeTheme && this.pf.themeSource) this.el.nativeTheme.themeSource = this.pf.themeSource;
    if (patch.launchAtLogin !== undefined) this.el.app.setLoginItemSettings?.({ openAtLogin: patch.launchAtLogin });
    if (patch.locale !== undefined) { this.installAppMenu(); this.tray.update(this.buildTrayState()); }
    if (patch.crashReportingEnabled !== undefined || patch.telemetryEnabled !== undefined ||
        patch.offlineMode !== undefined)
      void this.runningEdge?.updateDiagnosticsPreferences?.(this.diagPrefsPayload()).catch(() => {});
    this.syncQuickCaptureShortcut(); this.saveState(); this.syncViewBounds(); this.pushChr(); this.pushTopChromeState();
    this.syncUpdateDisabled(); if (!this.isUpdateDisabled()) this.applyUpdateFeedUrl(); return { ...this.pf }; }
  private async handleAddWatchFolder(raw: unknown): Promise<T.AddWatchFolderShellResult> {
    if (!isPlainObj(raw)) throw bad("watch_folder");
    const i = raw as unknown as T.AddWatchFolderShellInput, edge = this.runningEdge;
    if (!edge) return { ok: false, canceled: false, folders: [], errorCode: "EDGE_UNAVAILABLE",
      error: "EDGE_UNAVAILABLE", message: this.t("本地计算引擎未运行，无法添加同步文件夹。",
        "Local compute engine is not running; cannot add watch folder.") };
    let localDir = optStr(i.localDir) ? reqCleanStr(i.localDir, 4096, "localDir") : undefined;
    if (!localDir && this.el.dialog) { const pk = await this.el.dialog.showOpenDialog({
      properties: ["openDirectory"] }); if (!pk.canceled && pk.filePaths[0]) localDir = pk.filePaths[0]; }
    if (!localDir) return { canceled: true, folders: await this.listWatchFoldersSafe() };
    const st = i.stabilityWindowMs, folder = await edge.addWatchFolder(defObj({ localDir,
      serverId: reqCleanStr(i.serverId, 128, "serverId"), spaceSlug: reqCleanStr(i.spaceSlug, 64, "spaceSlug"),
      remotePrefix: sOpt(i.remotePrefix), enabled: i.enabled !== undefined ? Boolean(i.enabled) : undefined,
      syncMode: i.syncMode === "all_files" || i.syncMode === "audio_import" ? i.syncMode : undefined,
      stabilityWindowMs: typeof st === "number" && Number.isFinite(st) && st >= 0 ? Math.floor(st) : undefined
    }) as T.EdgeAddWatchFolderReq);
    return { ok: true, canceled: false, folder, folders: (await edge.listWatchFolders()).folders }; }
  private async handleSubmitFeedback(raw: unknown): Promise<T.FeedbackSubmitResultIPC> {
    if (!isPlainObj(raw)) throw bad("feedback"); const off = this.isOfflineUpdateMode();
    const message = reqCleanStr(raw["message"], 32_768, "message"), category = optStr(raw["category"]) ?? "bug";
    const contact = optStr(raw["contact"])?.slice(0, 256), includeDiagnostics = raw["includeDiagnostics"] !== false;
    const logTail = includeDiagnostics ? (this.edge?.getRecentLogs?.() ?? []).slice(-80).map((l) =>
      `${l.timestamp} [${l.level}] ${l.message}`) : []; const rs = raw["screenshots"];
    const screenshots = Array.isArray(rs) ? (rs as T.FeedbackScreenshotIPC[]).slice(0, 3) : [];
    let exportPath = optStr(raw["exportPath"]); if (off && !exportPath) {
      const pk = await this.el.dialog?.showSaveDialog?.({ defaultPath: "fdbase-feedback-bundle.json" });
      if (!pk || pk.canceled || !pk.filePath) return { ok: false, canceled: true, errorCode: "OFFLINE_MODE" };
      exportPath = pk.filePath; } const edge = this.runningEdge;
    const base = { category, message, contact, includeDiagnostics, logTail, exportPath };
    if (edge?.submitFeedback) return edge.submitFeedback(defObj({ ...base, screenshots }) as T.FeedbackSubmitInputIPC);
    if (off && exportPath) return writeOfflineFeedbackBundle(defObj({ ...base, appVersion: this.appVer(),
      crashDir: this.crashDir() }) as T.EdgeOfflineFeedbackInput);
    throw ipcErr(off ? "OFFLINE_MODE" : "EDGE_UNAVAILABLE"); }
  private async handleStartLocalRun(
    caller: ReturnType<FDBaseDesktopApp["resolveLocalRunCaller"]>, raw: unknown,
  ): Promise<T.LocalRunStartResult> {
    const isWb = caller.kind === "workbench";
    const serverId = isWb ? caller.serverId : caller.server.id;
    const srv = isWb ? this.findServer(serverId) : caller.server;
    if (srv) this.assertSecure(srv);
    const pol = this.getPolicy(serverId), edge = this.requireEdge();
    if (!isWb && !pol.capabilities.localCliAgents) throw deny("local_cli_agents_disabled");
    if (!isPlainObj(raw)) throw bad("run_input");
    const i = raw as unknown as T.LocalRunStartInput & { workDir?: string };
    const runId = reqCleanStr(i.runId, 128, "runId"), engine = optStr(i.engine) ?? "";
    if (!engine || !RE_ENGINE_ID.test(engine)) throw bad("invalid_engine");
    if (typeof i.prompt !== "string" || i.prompt.length > 262_144) throw bad("invalid_prompt");
    if (i.billingMode !== undefined && !VALID_BILLING_MODES.has(i.billingMode)) throw bad("invalid_billing_mode");
    if (i.timeoutMs !== undefined && (!Number.isFinite(i.timeoutMs) || i.timeoutMs <= 0)) throw bad("invalid_timeout");
    const badArg = (a: unknown) => typeof a !== "string" || a.length > 8192 || a.includes("\0");
    if (i.args !== undefined && (!Array.isArray(i.args) || i.args.length > 64 || i.args.some(badArg)))
      throw bad("too_many_args"); const workDir = optStr(i.cwd) ?? optStr(i.workDir) ?? "";
    if (!workDir) throw bad("cwd_outside_allowed_roots");
    let rootOk = pol.allowedRoots.some((r) => isPathWithinRoot(workDir, r));
    if (!rootOk && isWb && typeof edge.checkFolderTrust === "function") {
      const chk = await edge.checkFolderTrust(workDir, "standard").catch(() => null) as
        { allowed?: boolean; trusted?: boolean } | null;
      rootOk = Boolean(chk?.allowed || chk?.trusted); }
    if (!rootOk) throw bad("cwd_outside_allowed_roots");
    if (!isWb && srv && srv.trustLevel !== "trusted") await this.reqConfirm(srv, "启动本机 CLI 代理",
      "Start Local CLI Agent", `请求在 ${workDir} 运行本机代理「${engine}」。`,
      `requested running local agent "${engine}" in ${workDir}.`);
    return edge.startLocalRun({ ...i, serverId, runId, engine, cwd: workDir }); }
  private getActiveServer = () => (this.st.activeServerId ? this.findServer(this.st.activeServerId) ?? null : null);
  private discoverLocalIntelligence = (force = false): Promise<T.LocalIntelligenceDiscoveryResult> =>
    this.edge?.isRunning ? this.edge.discoverLocalIntelligence(force ? { forceRefresh: true } : undefined)
      : Promise.resolve({ discovered_at: new Date().toISOString(), installed_agents: [], cli_agents: [],
        local_models: [] });
  private async listWatchFoldersSafe(serverId?: unknown): Promise<T.WatchFolderConfig[]> {
    const f = await this.withEdgeOr(async (e) => (await e.listWatchFolders()).folders, []), s = optStr(serverId);
    return s ? f.filter((x) => x.serverId === s) : f; }
  async addServer(input: T.AddServerInput): Promise<T.ServerSummary> { if (!isPlainObj(input)) throw bad("server");
    const url = normalizeServerOrigin(input.url), now = new Date().toISOString();
    const id = optStr(input.id) || crypto.randomUUID();
    const pin = input.pinnedCertSpkiSha256 ? sanitizePin(input.pinnedCertSpkiSha256) : undefined;
    const extraPins = input.extraPinnedOrigins !== undefined ? sanitizeExtraPins(input.extraPinnedOrigins, true) :
      undefined; const srv = defObj({ id, name: input.name.trim() || new URL(url).host, url,
      trustLevel: input.trustLevel && VALID_TRUST_LEVELS.has(input.trustLevel) ? input.trustLevel : "standard",
      hasToken: Boolean(input.apiToken), alias: optStr(input.alias),
      envColor: input.envColor && VALID_ENV_COLORS.has(input.envColor) ? input.envColor : undefined,
      pinnedCertSpkiSha256: pin, extraPinnedOrigins: extraPins?.length ? extraPins : undefined,
      brandName: input.brandName || undefined, serverVersion: input.serverVersion || undefined,
      createdAt: now, updatedAt: now }) as T.ServerSummary;
    if (this.edge) { const edge = await this.ensureRunningEdge();
      if (input.apiToken && !edge) throw ipcErr("EDGE_UNAVAILABLE", "edge_sidecar_not_ready");
      if (edge) { const p = this.syncServerToEdge(edge, srv, input.apiToken);
        if (input.apiToken) await p; else await p.catch(() => {}); } }
    this.st.servers = [...this.st.servers.filter((s) => s.id !== id), srv];
    if (input.setActive || !this.st.activeServerId) this.st.activeServerId = id;
    this.saveState(); this.attachPartitionTlsPinning(srv); this.tray.update(this.buildTrayState()); return srv; }
  async updateServer(serverId: string, patch: T.UpdateServerInput): Promise<T.ServerSummary> {
    const idx = this.st.servers.findIndex((s) => s.id === serverId);
    if (idx < 0) throw ipcErr("SERVER_NOT_FOUND", serverId); const cur = this.st.servers[idx]!;
    const nextExtra = patch.extraPinnedOrigins === undefined ? cur.extraPinnedOrigins
      : patch.extraPinnedOrigins ? sanitizeExtraPins(patch.extraPinnedOrigins, true) : [];
    const next = defObj({ ...cur, name: patch.name ? patch.name.trim() : cur.name,
      alias: patch.alias !== undefined ? patch.alias.trim() || undefined : cur.alias,
      url: patch.url ? normalizeServerOrigin(patch.url) : cur.url, envColor: patch.envColor !== undefined
        ? (patch.envColor && VALID_ENV_COLORS.has(patch.envColor) ? patch.envColor : undefined) : cur.envColor,
      trustLevel: patch.trustLevel && VALID_TRUST_LEVELS.has(patch.trustLevel) ? patch.trustLevel : cur.trustLevel,
      pinnedCertSpkiSha256: patch.pinnedCertSpkiSha256 !== undefined
        ? (patch.pinnedCertSpkiSha256 ? sanitizePin(patch.pinnedCertSpkiSha256) : undefined) : cur.pinnedCertSpkiSha256,
      extraPinnedOrigins: nextExtra?.length ? nextExtra : undefined,
      updatedAt: new Date().toISOString() }) as T.ServerSummary;
    const secChanged = next.url !== cur.url || next.pinnedCertSpkiSha256 !== cur.pinnedCertSpkiSha256 ||
      JSON.stringify(next.extraPinnedOrigins ?? []) !== JSON.stringify(cur.extraPinnedOrigins ?? []);
    const wasActive = this.st.activeServerId === serverId && this.activeViewMode === "server";
    this.st.servers[idx] = next; this.saveState(); this.attachPartitionTlsPinning(next);
    if (secChanged) { const v = this.srvViews.get(serverId); if (v) this.disposeServerView(serverId, v);
      if (wasActive) await this.activateServerView(next); }
    if (this.edge?.isRunning) await this.syncServerToEdge(this.edge, next).catch(() => {});
    this.refUi(); return next; }
  async removeServer(serverId: string): Promise<boolean> { const before = this.st.servers.length;
    this.st.servers = this.st.servers.filter((s) => s.id !== serverId);
    delete this.st.serverPolicies[serverId]; this.srvSnaps.delete(serverId);
    if (this.st.activeServerId === serverId) this.st.activeServerId = this.st.servers[0]?.id ?? null;
    this.saveState(); const view = this.srvViews.get(serverId); if (view) this.disposeServerView(serverId, view);
    try { fs.rmSync(this.fileCacheDir(serverId), { recursive: true, force: true }); } catch { /* ignore */ }
    const part = this.el.session?.fromPartition(serverPartitionForId(serverId));
    part?.setCertificateVerifyProc?.(null); part?.setPermissionRequestHandler?.(null);
    part?.setPermissionCheckHandler?.(null); await part?.clearStorageData?.().catch(() => {});
    if (this.edge?.isRunning) await this.edge.deleteServer(serverId).catch(() => {});
    this.tray.update(this.buildTrayState()); return this.st.servers.length < before; }
  private pinnedFallbackFetch(url: string, pin?: string, serverId?: string): typeof globalThis.fetch {
    if (!pin || !this.el.session) return this.fetchFn;
    const part = this.el.session.fromPartition(serverId ? serverPartitionForId(serverId) :
      `temp-probe-${pin.slice(0, 12)}`); if (!part?.fetch) return this.fetchFn;
    if (!serverId && part.setCertificateVerifyProc) {
      const targetHost = stripIpv6Brackets(new URL(url).hostname.toLowerCase());
      part.setCertificateVerifyProc((req, cb) => {
        if (stripIpv6Brackets(req.hostname.toLowerCase()) !== targetHost) return cb(-3);
        try { cb(computeCertSpkiSha256(req.certificate.data) === pin ? 0 : -2); } catch { cb(-2); } }); }
    return part.fetch.bind(part) as typeof globalThis.fetch; }
  private async previewPairCode(origin: string, code: string, rawFingerprint?: string,
  ): Promise<{ preview?: T.PendingPairPreview; previewError?: T.DesktopErrorCode }> {
    const pin = rawFingerprint ? sanitizePin(rawFingerprint)
      : this.st.servers.find((s) => s.url === origin)?.pinnedCertSpkiSha256, edge = this.runningEdge;
    if (edge?.previewPairCode && (pin || !this.opts.fetchFn)) {
      try { const r = await edge.previewPairCode(defObj({ url: origin, code, pinnedCertSpkiSha256: pin,
          timeoutMs: 5_000 }) as T.EdgePreviewPairReq);
        return r.ok && r.preview ? { preview: r.preview } : { previewError: r.previewError ?? "SERVER_UNREACHABLE" };
      } catch { /* fb */ } }
    try { const r = await this.postSameOriginJson<Record<string, string | undefined>>(null, origin,
        "/api/v1/auth/pair-codes/preview", { code }, undefined, 5_000, this.pinnedFallbackFetch(origin, pin));
      if (!r.ok) return { previewError: r.errorCode }; const b = r.data;
      return { preview: defObj({ orgName: b["org_name"] || undefined, username: b["username"] || undefined,
        displayName: b["display_name"] || undefined, origin: b["origin"] || undefined,
        expiresAt: b["expires_at"] || undefined }) }; } catch { return { previewError: "SERVER_UNREACHABLE" }; } }
  private async confirmPendingPair(): Promise<T.ServerSummary | null> { const p = this.pendingPair; if (!p) return null;
    const existing = this.st.servers.find((s) => s.url === p.origin);
    const srv = await this.addServer(defObj({ id: existing?.id,
      name: existing?.name || p.preview?.orgName || new URL(p.origin).host, url: p.origin,
      brandName: p.preview?.orgName || undefined, pinnedCertSpkiSha256: p.fingerprint || undefined,
      setActive: true }) as T.AddServerInput);
    if (p.code && (p.preview || p.fingerprint || p.previewError !== "SERVER_UNREACHABLE")) {
      const r = await this.postSameOriginJson<{ desktop_token?: string }>(
        srv.id, srv.url, "/api/v1/auth/pair-codes/redeem",
        { code: p.code, device_name: os.hostname(), device_id: this.st.deviceId }, { Origin: srv.url }, 10_000);
      if (!r.ok) { throw ipcErr(r.errorCode, r.errorCode === "ORIGIN_MISMATCH" ? "pair_redeem_redirect" :
          `pair_redeem_http_${r.status}`); }
      if (r.data.desktop_token) { await this.bindServerTokenInternal(srv.id, r.data.desktop_token);
        await this.exchangeWebSessionTicket(srv.id, r.data.desktop_token).catch(() => false); } }
    this.pendingPair = null; await this.activateServerView(srv); return srv; }
  async switchServer(serverId: string): Promise<T.ServerSummary> { const srv = this.requireServer(serverId);
    this.stopActiveFindInPage(); const p = this.st.activeServerId; this.st.activeServerId = srv.id; this.saveState();
    if (p && p !== srv.id) void this.runningEdge?.quickAsk?.("clear", { serverId: p })?.catch?.(() => {});
    const canLocal = Boolean(this.localInst)
      && (Boolean(this.opts.localInstanceSupervisor) || Boolean(this.el.app.isPackaged));
    if (srv.id === "local" && canLocal) { await this.startLocalInstanceAndOpen();
      return this.requireServer("local"); }
    await this.activateServerView(srv); return srv; }
  private finalizeProbeMetadata(url: string, res: T.ServerProbeResult): T.ServerProbeResult {
    const feedOpts = { allowLoopbackHttp: this.allowLoopbackFeed() };
    const feed = res.desktopUpdateFeedUrl && isAllowedServerFeedUrl(res.desktopUpdateFeedUrl, url, feedOpts)
      ? normalizeUpdateFeedUrl(res.desktopUpdateFeedUrl, feedOpts) : undefined;
    if (res.ok && feed) { this.serverFeedUrls.set(url, feed);
      if (this.getActiveServer()?.url === url) this.applyUpdateFeedUrl(feed, "server"); }
    const skew = res.ok ? classifyVersionSkew(this.appVer(), res.minDesktopVersion, res.hardBlockBelow) : undefined;
    return { ...res, desktopUpdateFeedUrl: feed, ...(skew ? { versionSkew: skew } : {}) }; }
  async probeServer(target: string, opts?: T.ProbeServerOptions): Promise<T.ServerProbeResult> {
    const byId = this.findServer(target), url = normalizeServerOrigin(byId ? byId.url : target);
    const found = byId ?? this.st.servers.find((s) => s.url === url);
    const pin = opts?.pinnedCertSpkiSha256 ? sanitizePin(opts.pinnedCertSpkiSha256) : found?.pinnedCertSpkiSha256;
    const timeoutMs = opts?.timeoutMs ?? 5_000, t0 = Date.now(), edge = this.runningEdge;
    if (edge?.probeServer && (pin || !this.opts.fetchFn)) {
      try { const er = await edge.probeServer(defObj({ url, serverId: found?.id, pinnedCertSpkiSha256: pin,
          timeoutMs }) as T.EdgeProbeServerReq); return this.finalizeProbeMetadata(url, er);
      } catch { if (pin && !this.el.session) {
        return { ok: false, reachable: false, healthy: false, url, latencyMs: Date.now() - t0,
          errorCode: "EDGE_UNAVAILABLE" }; } } }
    const fetchFn = this.pinnedFallbackFetch(url, pin, found && pin === found.pinnedCertSpkiSha256 ? found.id :
      undefined); const res = await probeFdbaseOrigin({ url, fetchFn, desktopVersion: this.appVer(),
      allowLoopbackHttp: this.allowLoopbackFeed(), timeoutMs }); return this.finalizeProbeMetadata(url, res); }
  private async setComputeNodeEnabled(enabled: boolean, serverId?: string): Promise<T.ComputeNodeSnapshot> {
    const sid = serverId ?? this.st.activeServerId ?? undefined; if (sid) {
      const srv = this.findServer(sid); if (enabled && srv) this.assertSecure(srv);
      this.getPolicy(sid).computeEnabled = enabled; this.saveState(); }
    if (this.edge?.isRunning) { this.applyComputeSnapshot((await this.edge.setNodeEnabled(enabled, sid)) as
        Partial<T.ComputeNodeSnapshot>, sid);
    } else { this.applyComputeSnapshot({ enabled, state: enabled ? "running" : "stopped" }, sid); }
    this.refUi(); return (sid && this.srvSnaps.get(sid)) || this.compSnap; }
  private async getServerCapabilities(serverId: string): Promise<T.ServerCapabilitiesIPC> {
    const srv = this.findServer(serverId), pol = this.getPolicy(serverId);
    const binding = await this.runningEdge?.getNodeBinding(serverId).catch(() => null);
    const secureOrigin = srv ? isSecureServerOrigin(srv.url) : true, snap = this.srvSnaps.get(serverId);
    const computeEnabled = (snap ? snap.enabled : pol.computeEnabled) && Boolean(binding?.bound) && secureOrigin;
    const computeError = !binding?.bound ? "NODE_UNBOUND" : !secureOrigin ? "INSECURE_ORIGIN" : undefined;
    return defObj({ serverId, bound: Boolean(binding?.bound), nodeSlug: binding?.nodeSlug || undefined,
      wsState: binding?.wsState ?? "disconnected", computeEnabled, computeError, secureOrigin,
      localCapabilities: { ...pol.capabilities }, allowedRoots: [...pol.allowedRoots] }) as T.ServerCapabilitiesIPC; }
  private async setServerComputeEnabled(serverId: string, enabled: boolean): Promise<T.ServerCapabilitiesIPC> {
    await this.setComputeNodeEnabled(enabled, serverId).catch(() => {}); return this.getServerCapabilities(serverId); }
  private getServersComputeSummary(): Promise<T.ServerComputeSummaryIPC[]> {
    return Promise.all(this.st.servers.map(async (s) => { const c = await this.getServerCapabilities(s.id);
      const activeSlots = this.srvSnaps.get(s.id)?.activeSlots ??
        (s.id === this.st.activeServerId ? this.compSnap.activeSlots : 0);
      return { serverId: s.id, bound: c.bound, computeEnabled: c.computeEnabled, wsState: c.wsState, activeSlots };
    })); } private async detectLocalDevServers(): Promise<T.ServerProbeResult[]> {
    return (await Promise.all(["http://127.0.0.1:8080", "http://127.0.0.1:18080"]
      .map((u) => this.probeServer(u, { timeoutMs: 800 })))).filter((r) => r.ok); }
  private async detectLocalRuntime(): Promise<T.LocalRuntimeProbeResult> {
    const containerRuntime = hasBinOnHost("orbctl") ? "orbstack"
      : hasBinOnHost("docker") ? "docker" : hasBinOnHost("podman") ? "podman" : null;
    const localServers = await this.detectLocalDevServers();
    return { containerRuntime, fdbaseCliFound: hasBinOnHost("fdbase"), localServers }; }
  private async getCompanionConfig(serverId?: string): Promise<T.CompanionConfigIPC> {
    const mode: T.CompanionPolicyMode = this.st.companionMode === "locked" ? "locked" : "follow_active";
    const targetId = serverId ?? (mode === "locked" ? this.st.companionLockedServerId : this.st.activeServerId)
      ?? undefined; const fb: T.CompanionStatus = { activeServerUrl: this.getActiveServer()?.url ?? null,
      activeServerName: this.getActiveServer()?.name ?? null, targets: [] }; const status = this.runningEdge
      ? await this.runningEdge.getCompanionStatus(targetId).catch(() => ({ activeServerUrl: null,
        activeServerName: null, targets: [] })) : fb;
    return { mode, lockedServerId: this.st.companionLockedServerId ?? null, status }; }
  private syncCompanion = (input?: T.CompanionSyncInput) => this.withEdgeOr((e) => e.syncCompanion(input),
    { ok: false, errorCode: "EDGE_UNAVAILABLE" as const, targets: [] });
  private unsyncCompanion = (targets?: readonly string[]) => this.withEdgeOr((e) => e.unsyncCompanion(targets),
    { ok: false, errorCode: "EDGE_UNAVAILABLE" as const, targets: [] });
  private listFileCacheEntries(dir: string): Array<{ p: string; size: number }> { if (!fs.existsSync(dir)) return [];
    const out: Array<{ p: string; size: number }> = []; for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f); try { const st = fs.lstatSync(p); if (st.isFile()) out.push({ p, size: st.size });
        else if (st.isDirectory()) out.push(...this.listFileCacheEntries(p)); } catch { /* ignore */ } } return out; }
  private async getFileCacheStats(serverId?: string): Promise<T.FileCacheStats> {
    const edge = await this.ensureRunningEdge(); if (!serverId && edge?.getFileCacheStats) {
      return edge.getFileCacheStats(this.maxFileCacheBytes); }
    const cacheDir = this.fileCacheDir(serverId), entries = this.listFileCacheEntries(cacheDir);
    return { fileCount: entries.length, totalBytes: entries.reduce((s, e) => s + e.size, 0),
      maxBytes: this.maxFileCacheBytes, cacheDir }; }
  private async clearFileCache(serverId?: string): Promise<T.EdgeClearCacheRes> {
    const edge = await this.ensureRunningEdge(); if (!serverId && edge?.clearFileCache) return edge.clearFileCache();
    const entries = this.listFileCacheEntries(this.fileCacheDir(serverId)); let freedBytes = 0;
    for (const e of entries) { try { fs.unlinkSync(e.p); freedBytes += e.size; } catch { /* ignore */ } }
    return { ok: true, clearedFiles: entries.length, freedBytes }; }
  private async cacheAndOpenFile(srv: T.ServerSummary, i: T.CacheOpenFileInput): Promise<T.CacheOpenFileResult> {
    const fail = (errorCode: T.DesktopErrorCode, rawDetail?: string) =>
      defObj({ ok: false, errorCode, rawDetail }) as T.CacheOpenFileResult;
    if (!isPlainObj(i) || typeof i.url !== "string" || typeof i.filename !== "string") return fail("INVALID_INPUT");
    if (!isAllowedNavigation(i.url, srv.url)) return fail("ORIGIN_MISMATCH");
    if (i.sha256 !== undefined && !SHA256_HEX_RE.test(i.sha256)) return fail("INVALID_INPUT", "invalid_sha256");
    const edge = await this.ensureRunningEdge(); let res: T.CacheOpenFileResult & { safeFilename?: string };
    if (edge?.downloadCachedFile) { const cookieHeader = await this.resolvePartitionCookieHeader(srv);
      res = await edge.downloadCachedFile(defObj({ serverId: srv.id, url: i.url, filename: i.filename,
        sha256: i.sha256 || undefined, maxFileBytes: this.maxCacheFileBytes, maxTotalBytes: this.maxFileCacheBytes,
        cookieHeader }) as T.EdgeDownloadCachedFileInput); } else {
      const dir = this.fileCacheDir(srv.id), nm = path.basename(i.filename).replace(/[^A-Za-z0-9._-]/g, "_") || "file";
      const isSym = (p: string) => fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (i.sha256 && isSym(path.join(dir, `${i.sha256.toLowerCase().slice(0, 16)}-${nm}`)))
        return fail("DOWNLOAD_FAILED", "symlink_not_allowed");
      const r = await this.partitionFetch(srv.id)(i.url, { redirect: "error" });
      if (!r.ok) return fail(`HTTP_${r.status}` as T.DesktopErrorCode);
      const buf = Buffer.from(await r.arrayBuffer()), dig = crypto.createHash("sha256").update(buf).digest("hex");
      if (i.sha256 && dig !== i.sha256.toLowerCase()) return fail("DOWNLOAD_FAILED", "sha256_mismatch");
      const lp = path.join(dir, `${dig.slice(0, 16)}-${nm}`);
      if (isSym(lp)) return fail("DOWNLOAD_FAILED", "symlink_not_allowed");
      fs.writeFileSync(lp, buf, { mode: 0o600 });
      res = { ok: true, localPath: lp, fromCache: false, sizeBytes: buf.byteLength, safeFilename: nm }; }
    if (!res.ok || !res.localPath) return res; const sn = res.safeFilename ?? path.basename(res.localPath);
    if (i.revealOnly || !isSafeOpenableFilename(sn)) this.el.shell.showItemInFolder?.(res.localPath);
    else await this.el.shell.openPath?.(res.localPath);
    return defObj({ ok: true, localPath: res.localPath, fromCache: res.fromCache,
      sizeBytes: res.sizeBytes }) as T.CacheOpenFileResult; }
  private copyComplianceNotice(locale?: string): T.ComplianceNoticeResult {
    const text = complianceNoticeText(locale || this.effectiveLocale());
    this.el.clipboard?.writeText?.(text); return { ok: true, text }; }
  private async retrySpooledAudio(srv: T.ServerSummary, rawId: string): Promise<T.EdgeRetrySpooledAudioResult> {
    const id = rawId.trim(); if (!id || !RE_RECORDING_ID.test(id)) return { ok: false, id, errorCode: "INVALID_INPUT" };
    const edge = await this.ensureRunningEdge();
    if (!edge?.retrySpooledAudio) return { ok: false, id, errorCode: "EDGE_UNAVAILABLE" };
    try { const cookieHeader = await this.resolvePartitionCookieHeader(srv);
      const res = await edge.retrySpooledAudio(srv.id, id, defObj({ chunkThresholdBytes: this.audioChunkThresholdBytes,
        cookieHeader })); return !res.ok && res.errorCode === "PLUGIN_NOT_INSTALLED"
        ? { ...res, message: this.missingPluginMessage(res.missingPluginSlug ?? "workspace-meetings") } : res;
    } catch (err) { return { ok: false, id, errorCode: "UPLOAD_FAILED", rawDetail: errMsg(err) }; } }
  private async updateLocalCapabilities(id: string, p: T.LocalCapabilitiesPatch): Promise<T.LocalCapabilities> {
    const srv = this.requireServer(id), pol = this.getPolicy(id);
    if (p.localCliAgents === true || p.localModelBridge === true) this.assertSecure(srv);
    pol.capabilities = { ...pol.capabilities, ...p }; this.saveState();
    await this.runningEdge?.setLocalCapabilities(pol.capabilities, id).catch(() => {});
    return { ...pol.capabilities }; } private allowedRootsSnapshot(id: string): T.AllowedRootsSnapshot {
    const allowedRoots = [...this.getPolicy(id).allowedRoots];
    return { allowedRoots, count: allowedRoots.length, failClosed: allowedRoots.length === 0 }; }
  private async saveAllowedRoots(id: string, next: string[]): Promise<T.AllowedRootsSnapshot> {
    this.getPolicy(id).allowedRoots = next; this.saveState();
    await this.runningEdge?.setAllowedRoots(next, id).catch(() => {}); return this.allowedRootsSnapshot(id); }
  private async selectAllowedRootViaDialog(id: string): Promise<T.SelectAllowedRootResult> {
    this.requireServer(id); const pk = await this.el.dialog?.showOpenDialog({ properties: ["openDirectory"] });
    if (!pk || pk.canceled || !pk.filePaths[0]) return { canceled: true, snapshot: this.allowedRootsSnapshot(id) };
    const d = pk.filePaths[0], cur = this.getPolicy(id).allowedRoots;
    const snapshot = cur.includes(d) ? this.allowedRootsSnapshot(id) : await this.saveAllowedRoots(id, [...cur, d]);
    return { canceled: false, selectedPath: d, snapshot }; } private removeAllowedRoot = (id: string, d: string) =>
    this.saveAllowedRoots(id, this.getPolicy(id).allowedRoots.filter((r) => r !== d));
  private buildTrayState = () => ({ brandName: "FDBase", servers: this.st.servers,
    activeServerId: this.st.activeServerId, computeNode: this.activeComputeSnapshot(), updateState: this.upd,
    isRecordingActive: this.recActive, recordingStartedAtMs: this.recStartMs, audioWarning: this.audioWarning,
    sidecarStatus: this.sidecarStatusKind(), locale: this.effectiveLocale() });
  private buildChromeState(): T.ChromeStateIPC {
    const a = this.getActiveServer(), wc = this.actWc(), nav = wcNav(wc), snap = this.activeComputeSnapshot();
    return defObj({ serverId: a?.id ?? null, serverTitle: a ? this.serverTitle(a) : "FDBase",
      serverOrigin: a?.url ?? null, envColor: a?.envColor,
      hasPinnedCert: Boolean(a?.pinnedCertSpkiSha256 || a?.extraPinnedOrigins?.length), canGoBack: nav.canBack(),
      canGoForward: nav.canFwd(), isLoading: Boolean(wc?.isLoading?.()), isFullScreen: this.isFullScreenWindow(),
      computeEnabled: snap.enabled, wsState: this.resolveChromeWsState(snap), activeSlots: snap.activeSlots,
      isRecordingActive: this.recActive, recordingStartedAtMs: this.recStartMs, sidecarStatus: this.sidecarStatusKind(),
      audioWarning: this.audioWarning, ...this.uiThemeMeta(), platform: process.platform,
      embeddedWebAvailable: this.hasEmbeddedWebBundle() }) as T.ChromeStateIPC; }
  private pushChr() { const s = this.buildChromeState();
    for (const v of [this.chromeView, this.shellView]) this.sendTo(v, SHELL_IPC_CHANNELS.EVENT_CHROME_STATE, s); }
  private resolveTitleBarInset(): T.TitleBarInset {
    const showChrome = this.activeViewMode === "server" && this.pf.showTopChrome === true;
    if (this.isFullScreenWindow() || showChrome) return { left: 0, right: 0, height: 0 };
    const emb = this.activeViewMode === "embedded", h = emb ? EMBEDDED_WINDOW_BAR_HEIGHT : TOP_CHROME_HEIGHT;
    if (process.platform === "darwin") return { left: emb ? 80 : 78, right: 0, height: h };
    if (process.platform === "win32") return { left: 0, right: 138, height: h };
    return { left: 0, right: 0, height: 0 }; }
  private topChromePayload = (): T.TopChromeStateEventIPC => {
    const h = this.activeViewMode === "server" && this.pf.showTopChrome === true;
    return { hasTopChrome: h, showTopChrome: h, isFullScreen: this.isFullScreenWindow(),
      titleBarInset: this.resolveTitleBarInset() }; };
  private pushTopChromeState() { const p = this.topChromePayload();
    for (const v of [this.workbenchView, ...this.srvViews.values()]) {
      this.sendTo(v, REMOTE_IPC_CHANNELS.EVENT_TOP_CHROME_STATE, p); } }
  private async dispatchOsCommand(command: T.DesktopOsCommand): Promise<boolean> {
    if (!OS_COMMANDS.has(command)) return false; this.showMainWindow();
    if (this.activeViewMode === "shell") { if (!(await this.activateActiveServer())) return false; }
    const wc = this.actWc(); if (!wc) return false;
    wc.send(REMOTE_IPC_CHANNELS.EVENT_OS_COMMAND, { command }); return true; }
  private navigateHistory(dir: "back" | "forward") {
    if (this.activeViewMode === "embedded") {
      void this.dispatchOsCommand(dir === "back" ? "nav-back" : "nav-forward"); return; }
    const nav = wcNav(this.actWc()); if (dir === "back") nav.back(); else nav.fwd(); }
  private installAppMenu() { if (!this.el.Menu.setApplicationMenu) return;
    const mi = (zh: string, en: string, click: () => void, accelerator?: string, id?: string) =>
      defObj({ id, label: this.t(zh, en), accelerator, click }) as MenuItemConstructorOptions;
    const jump: MenuItemConstructorOptions[] = Array.from({ length: 9 }, (_v, i) => ({ id: `switch-workspace-${i + 1}`,
      label: this.t(`工作台 ${i + 1}`, `Workspace ${i + 1}`), accelerator: `CmdOrCtrl+${i + 1}`,
      click: () => { const s = this.st.servers[i]; if (s) void this.switchServer(s.id); } }));
    const tpl: MenuItemConstructorOptions[] = [{ label: "FDBase", submenu: [
        mi("偏好设置…", "Preferences…", () => this.openShell("/preferences", undefined, true), "CmdOrCtrl+,"),
        mi("检查更新…", "Check for Updates…", () => this.openUpdatesAndCheck()),
        mi("切换工作台…", "Switch Workspace…", () => this.openShell("/"), "CmdOrCtrl+Shift+S"),
        { type: "separator" }, mi("退出 FDBase", "Quit FDBase", () => void this.quitCleanly(), "CmdOrCtrl+Q")] },
      { label: this.t("文件", "File"), submenu: [
        { ...mi("快速速记", "Quick Capture", () => void this.openQuickCapture(), QUICK_CAPTURE_ACCELERATOR,
          "quick-capture"), registerAccelerator: false },
        mi("查找 / 搜索…", "Find…", () => this.triggerFindInPage(), "CmdOrCtrl+F", "find-in-workspace"),
        { type: "separator" }, { role: "close" }] }, { role: "editMenu" },
      { label: this.t("导航", "History"), submenu: [
        mi("后退", "Back", () => this.navigateHistory("back"), "CmdOrCtrl+[", "nav-back"),
        mi("前进", "Forward", () => this.navigateHistory("forward"), "CmdOrCtrl+]", "nav-forward"),
        mi("回到桌面", "Go to Desktop Home", () => void this.dispatchOsCommand("go-home"),
          "CmdOrCtrl+Shift+H", "os-go-home"),
        mi("切换禅模式", "Toggle Zen Mode", () => void this.dispatchOsCommand("toggle-zen-mode"),
          "CmdOrCtrl+Shift+Z", "os-toggle-zen"),
        { ...mi("命令面板…", "Command Palette…", () => void this.dispatchOsCommand("toggle-command-palette"),
          "CmdOrCtrl+K", "os-command-palette"), registerAccelerator: false },
        { type: "separator" }, ...jump] }, { role: "viewMenu" }, { role: "windowMenu" },
      { label: this.t("帮助", "Help"), submenu: [
        mi("帮助与问题反馈…", "Help & Feedback…", () => this.openFeedbackModal(), undefined, "open-feedback")] }];
    this.el.Menu.setApplicationMenu(this.el.Menu.buildFromTemplate(tpl)); } private loadState(): PersistedShellState {
    const defPrefs: T.DesktopAppPreferences = { launchAtLogin: false, minimizeToTray: true, crashReportingEnabled: true,
      telemetryEnabled: true, showTopChrome: false, quickCaptureEnabled: true, autoUpdateEnabled: true,
      offlineMode: false }; try { const r = JSON.parse(fs.readFileSync(this.stPath, "utf8")) as unknown;
      if (!isPlainObj(r)) throw new Error("corrupt_state");
      const servers = Array.isArray(r["servers"]) ? r["servers"].filter((s): s is T.ServerSummary => isPlainObj(s) &&
        Boolean(optStr(s["id"])) && Boolean(optStr(s["url"]))).map((s) => {
        const { extraPinnedOrigins: raw, ...rest } = s as T.ServerSummary & { extraPinnedOrigins?: unknown };
        const ex = sanitizeExtraPins(raw, false); return ex.length ? { ...rest, extraPinnedOrigins: ex } : rest;
      }) : []; const aid = r["activeServerId"];
      const activeServerId = typeof aid === "string" && servers.some((s) => s.id === aid) ? aid : null;
      const serverPolicies: Record<string, PersistedServerPolicy> = {};
      const mkPol = (raw: Record<string, unknown>, sec: boolean, ce: boolean): PersistedServerPolicy => {
        const caps = { ...DEFAULT_LOCAL_CAPABILITY_FLAGS, ...sanitizeCapabilities(raw["capabilities"]) };
        return { capabilities: sec ? caps : { ...caps, localCliAgents: false, localModelBridge: false },
          allowedRoots: (strArray(raw["allowedRoots"]) ?? []).filter((x) => Boolean(x.trim())),
          computeEnabled: sec && ce }; };
      if (isPlainObj(r["serverPolicies"])) { for (const [sid, rawPol] of Object.entries(r["serverPolicies"])) {
          if (!isPlainObj(rawPol)) continue; const srv = servers.find((s) => s.id === sid);
          const sec = srv ? isSecureServerOrigin(srv.url) : true;
          serverPolicies[sid] = mkPol(rawPol, sec, Boolean(rawPol["computeEnabled"]));
        } } else if (activeServerId && (isPlainObj(r["capabilities"]) || Array.isArray(r["allowedRoots"]))) {
        const srv = servers.find((s) => s.id === activeServerId);
        serverPolicies[activeServerId] = mkPol(r, srv ? isSecureServerOrigin(srv.url) : false, false); }
      const rb = isPlainObj(r["windowBounds"]) ? r["windowBounds"] : null;
      const windowBounds = rb && typeof rb["width"] === "number" && typeof rb["height"] === "number"
        ? (defObj({ x: typeof rb["x"] === "number" ? rb["x"] : undefined,
          y: typeof rb["y"] === "number" ? rb["y"] : undefined, width: rb["width"], height: rb["height"],
          isMaximized: bOpt(rb["isMaximized"]) }) as T.WindowBoundsState) : undefined; const cm = r["companionMode"];
      return defObj({ deviceId: optStr(r["deviceId"]) ?? crypto.randomBytes(8).toString("hex"), activeServerId, servers,
        preferences: { ...defPrefs, ...sanitizePreferencesPatch(r["preferences"], this.allowLoopbackFeed()) },
        serverPolicies, windowBounds, companionMode: cm === "locked" || cm === "follow_active" ? cm : undefined,
        companionLockedServerId: sOpt(r["companionLockedServerId"]) ?? null }) as PersistedShellState;
    } catch { return { deviceId: crypto.randomBytes(8).toString("hex"), activeServerId: null, servers: [],
      preferences: defPrefs, serverPolicies: {} }; } }
  private saveState() { fs.mkdirSync(this.userDataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.stPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(this.st, null, 2), { mode: 0o600 }); fs.renameSync(tmp, this.stPath); } }
export const SHELL_PRIVILEGED_SCHEME = { scheme: SHELL_APP_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } } as const;
const isElectronMainProcess = (): boolean => typeof process !== "undefined" &&
  Boolean(process.versions?.["electron"]) && (process as NodeJS.Process & { type?: string }).type === "browser";
export async function bootstrapElectronMain(deps?: BootstrapElectronDeps): Promise<FDBaseDesktopApp | null> {
  if (!(deps?.isElectronMain ?? isElectronMainProcess)()) return null;
  const electron = deps?.loadElectronSync ? deps.loadElectronSync()
    : (createRequire(import.meta.url)("electron") as ElectronRuntimeLike); electron.app.setName("FDBase");
  electron.protocol?.registerSchemesAsPrivileged?.([SHELL_PRIVILEGED_SCHEME]);
  const { logger, autoUpdater } = deps?.loadAsyncDeps ? await deps.loadAsyncDeps()
    : await Promise.all([import("electron-log/main.js"), import("electron-updater")]).then(([{ default: log }, u]) => ({
      logger: log as DesktopLoggerLike & { initialize?(): void }, autoUpdater: u.autoUpdater as AutoUpdaterLike }));
  logger.initialize?.(); const app = (deps?.createApp ?? ((e, o) => new FDBaseDesktopApp(e, o)))(electron,
    { logger, autoUpdater }); app.start(); return app as FDBaseDesktopApp; }
if (process.env["FDBASE_SKIP_AUTO_BOOTSTRAP"] !== "1") void bootstrapElectronMain().catch((err) => {
  console.error("FDBase Electron bootstrap failed:", err); process.exitCode = 1; });
