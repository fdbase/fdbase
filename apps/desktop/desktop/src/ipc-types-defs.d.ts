import type {
  BaseWindow, BaseWindowConstructorOptions, BrowserWindow, BrowserWindowConstructorOptions,
  HandlerDetails, MenuItemConstructorOptions, NativeImage, Tray, WebContentsView, WindowOpenHandlerResponse,
} from "electron";

export interface IpcRendererEventLike { readonly senderId?: number; }
export interface IpcMainInvokeEventLike {
  readonly senderFrame: { readonly url: string } | null;
  readonly sender?: { readonly id?: number; readonly mainFrame?: { readonly url: string } | null; getURL?(): string };
}
export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<any>;
  on(channel: string, listener: (event: IpcRendererEventLike, ...args: unknown[]) => void): void;
  removeListener(channel: string, listener: (event: IpcRendererEventLike, ...args: unknown[]) => void): void;
}
export interface ContextBridgeLike { exposeInMainWorld(apiKey: string, api: unknown): void; }
export interface WebUtilsLike { getPathForFile(file: unknown): string; }
export interface NativeImageLike { isEmpty(): boolean; setTemplateImage?(option: boolean): void; }
export interface MenuLike { readonly items?: unknown[]; popup?(opts?: unknown): void; }
export interface TrayLike {
  setToolTip(toolTip: string): void; setContextMenu(menu: MenuLike | null): void;
  on(event: "click" | "double-click", listener: () => void): unknown; destroy(): void;
}
export interface MenuApiLike { buildFromTemplate(template: MenuItemConstructorOptions[]): MenuLike; }
export interface DesktopLoggerLike {
  info(m: string, ...a: unknown[]): void;
  warn(m: string, ...a: unknown[]): void;
  error(m: string, ...a: unknown[]): void;
}
export interface NavigationHistoryLike {
  canGoBack?(): boolean; canGoForward?(): boolean; goBack?(): void; goForward?(): void;
}
export interface WebContentsLike {
  readonly id?: number; readonly navigationHistory?: NavigationHistoryLike;
  loadURL(url: string): Promise<void>; getURL(): string; send(channel: string, ...args: unknown[]): void;
  setWindowOpenHandler(handler: (details: HandlerDetails) => WindowOpenHandlerResponse): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once?(event: string, listener: (...args: any[]) => void): unknown;
  isDestroyed?(): boolean; close?(): void; focus?(): void; reload?(): void; reloadIgnoringCache?(): void;
  canGoBack?(): boolean; canGoForward?(): boolean; goBack?(): void; goForward?(): void; isLoading?(): boolean;
  findInPage?(text: string, options?: FindInPageOptionsIPC): number;
  stopFindInPage?(action: "clearSelection" | "keepSelection" | "activateSelection"): void;
}
export type CertVerifyRequestLike = {
  readonly hostname: string;
  readonly port?: number | string;
  readonly certificate: { readonly data: string };
};
export type PermissionDetailsLike = { readonly requestingUrl?: string };
export interface SessionPartitionLike {
  readonly protocol?: { handle?(scheme: string, handler: (req: Request) => Response | Promise<Response>): void };
  readonly cookies?: {
    get(filter: { url?: string }): Promise<readonly { readonly name: string; readonly value: string }[]>;
  };
  clearStorageData?(): Promise<void>; fetch?(input: string, init?: RequestInit): Promise<Response>;
  setCertificateVerifyProc?(proc: ((req: CertVerifyRequestLike, cb: (r: number) => void) => void) | null): void;
  setPermissionRequestHandler?(
    h: ((wc: unknown, perm: string, cb: (ok: boolean) => void, details?: PermissionDetailsLike) => void) | null,
  ): void;
  setPermissionCheckHandler?(
    h: ((wc: unknown, perm: string, origin: string, details?: PermissionDetailsLike) => boolean) | null,
  ): void;
  setDisplayMediaRequestHandler?(
    h: ((req: unknown, cb: (s: Record<string, never>) => void) => void) | null,
  ): void;
}
export interface AutoUpdaterLike {
  autoDownload?: boolean; autoInstallOnAppQuit?: boolean;
  setFeedURL?(options: { provider: "generic"; url: string } | string): void;
  checkForUpdates?(): Promise<unknown>; checkForUpdatesAndNotify?(): Promise<unknown>;
  downloadUpdate?(): Promise<unknown>; quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}
export interface ElectronRuntimeLike {
  readonly app: {
    readonly isPackaged?: boolean; requestSingleInstanceLock(): boolean;
    setAsDefaultProtocolClient(protocol: string): boolean; whenReady(): Promise<void>;
    getPath(name: "userData"): string; getVersion(): string; getLocale?(): string;
    setName(name: string): void; setLoginItemSettings?(s: { openAtLogin: boolean }): void;
    quit(): void; on(event: string, listener: (...args: any[]) => void): unknown;
  };
  readonly BrowserWindow: new (opts?: BrowserWindowConstructorOptions) => BrowserWindow;
  readonly BaseWindow: new (opts?: BaseWindowConstructorOptions) => BaseWindow;
  readonly WebContentsView: new (opts?: { webPreferences?: unknown }) => WebContentsView;
  readonly protocol?: {
    registerSchemesAsPrivileged?(s: unknown[]): void;
    handle?(s: string, h: (r: Request) => Response | Promise<Response>): void;
  };
  readonly session?: { readonly defaultSession?: SessionPartitionLike; fromPartition(p: string): SessionPartitionLike };
  readonly screen?: {
    getAllDisplays(): readonly { readonly workArea: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } }[];
    getCursorScreenPoint(): { readonly x: number; readonly y: number };
    getDisplayNearestPoint(p: { readonly x: number; readonly y: number }): {
      readonly workArea: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
    };
  };
  readonly systemPreferences?: {
    getMediaAccessStatus?(mediaType: string): string;
    askForMediaAccess?(mediaType: "microphone" | "camera"): Promise<boolean>;
  };
  readonly Menu: MenuApiLike & { setApplicationMenu?(menu: unknown): void };
  readonly Tray: new (image: unknown) => TrayLike;
  readonly nativeImage: { createEmpty(): NativeImageLike; createFromPath?(p: string): NativeImageLike };
  readonly nativeTheme?: {
    readonly shouldUseDarkColors: boolean;
    themeSource?: ThemeSourcePreference;
    on?(e: "updated", fn: () => void): void;
  };
  readonly globalShortcut?: { register(acc: string, cb: () => void): boolean; unregister(acc: string): void };
  readonly clipboard?: {
    readText(): string; writeText?(text: string): void; readImage(): { isEmpty(): boolean; toDataURL(): string };
  };
  readonly Notification?: new (o: { title: string; body: string }) => {
    on(e: "click", cb: () => void): void; show(): void;
  };
  readonly shell: {
    openExternal(url: string): Promise<void>; openPath?(p: string): Promise<string>; showItemInFolder?(p: string): void;
  };
  readonly dialog?: {
    showOpenDialog(o: unknown): Promise<{ canceled: boolean; filePaths: string[] }>;
    showSaveDialog?(o: unknown): Promise<{ canceled: boolean; filePath?: string }>;
    showMessageBox?(o: unknown): Promise<{ response: number }>;
  };
  readonly ipcMain: {
    handle(ch: string, fn: (ev: IpcMainInvokeEventLike, ...args: unknown[]) => unknown | Promise<unknown>): void;
  };
}

export type ServerTrustLevel = "standard" | "trusted";
export type ServerEnvColor = "prod" | "personal" | "dev";
export type ThemeSourcePreference = "system" | "light" | "dark";
export type ShellLocalePreference = "auto" | "zh" | "en";
export type SidecarStatusKind = "running" | "starting" | "stopped" | "crashed_exhausted";
export type AudioWarningKind = "tcc" | "tap_fallback" | "linux_mono";
export type AudioCaptureMode = "mic" | "system_and_mic";
export type QuickCaptureMode = "note" | "agent" | "task";
export type ShellRoutePath = "/" | "/confirm-pair" | "/offline" | "/preferences";
export type WsStateKind = "disconnected" | "connecting" | "connected" | "backoff" | "closing";
export type CompanionPolicyMode = "follow_active" | "locked";
export type QuickCaptureResultCode = "SAVED" | "OPENED";
export type VersionSkewStatus = "compatible" | "soft_update_recommended" | "hard_blocked";
export type WatchFolderSyncMode = "all_files" | "audio_import";
export type AudioChannelLayout = "mono" | "dual_track_lr";
export type AudioConsentMode = "explicit_banner" | "announced_notice" | "local_private";
export type AudioTapScope = "targeted_process" | "global_system";
export type DesktopUpdateStatus =
  | "idle" | "disabled" | "checking" | "available" | "not_available"
  | "downloading" | "downloaded" | "deferred_recording" | "installing" | "error";
export type DesktopErrorCode =
  | "NO_ACTIVE_SERVER" | "EDGE_UNAVAILABLE" | "AUDIO_UNAVAILABLE" | "SERVER_UNREACHABLE" | "SERVER_NOT_FOUND"
  | "INVALID_INPUT" | "INVALID_URL" | "PAIR_FAILED" | "UPLOAD_FAILED" | "DOWNLOAD_FAILED" | "ORIGIN_MISMATCH"
  | "OIDC_FAILED" | "OIDC_TIMEOUT" | "OIDC_CANCELLED" | "UPDATE_FAILED" | "CERT_SELF_SIGNED" | "CERT_INVALID"
  | "ECONNREFUSED" | "ENOTFOUND" | "TIMEOUT" | "NOT_FDBASE" | "INSECURE_ORIGIN" | "NODE_UNBOUND"
  | "PERMISSION_DENIED" | "OFFLINE_MODE" | "CRASH_NOT_FOUND" | "PLUGIN_NOT_INSTALLED"
  | "AUTH_REQUIRED" | "NOTE_SAVE_FAILED" | "IMAGE_UPLOAD_FAILED" | `HTTP_${number}`;

export interface WindowBoundsState {
  readonly x?: number; readonly y?: number; readonly width: number; readonly height: number;
  readonly isMaximized?: boolean;
}
export interface TitleBarInset {
  readonly left: number; readonly right: number; readonly height: number; readonly top?: number;
}
export type DesktopOsCommand =
  | "go-home"
  | "toggle-command-palette"
  | "toggle-zen-mode"
  | "focus-search"
  | "nav-back"
  | "nav-forward";
export interface DesktopOsCommandEventIPC { readonly command: DesktopOsCommand; }
export interface DesktopAppInfo {
  readonly version: string; readonly platform: string; readonly arch: string;
  readonly shellMode?: string; readonly hostname?: string; readonly deviceId?: string;
  readonly serverId?: string | null; readonly serverAlias?: string | null; readonly serverOrigin?: string | null;
  readonly trustLevel?: ServerTrustLevel; readonly hasTopChrome?: boolean; readonly isFullScreen?: boolean;
  readonly titleBarInset?: TitleBarInset; readonly edgeSidecarVersion?: string;
  readonly embeddedWebAvailable?: boolean;
}
export interface DesktopShellState {
  readonly embeddedWebAvailable: boolean;
  readonly activeServerId: string | null;
  readonly activeServerOrigin: string | null;
}
export interface PinnedOriginEntry { readonly origin: string; readonly spkiSha256: string; }
export interface ServerSummary {
  readonly id: string; readonly name: string; readonly alias?: string; readonly url: string;
  readonly envColor?: ServerEnvColor; readonly trustLevel: ServerTrustLevel; readonly pinnedCertSpkiSha256?: string;
  readonly extraPinnedOrigins?: readonly PinnedOriginEntry[]; readonly hasToken: boolean;
  readonly brandName?: string; readonly serverVersion?: string;
  readonly createdAt: string; readonly updatedAt: string;
}
export interface AddServerInput {
  readonly id?: string; readonly name: string; readonly alias?: string; readonly url: string;
  readonly apiToken?: string; readonly envColor?: ServerEnvColor; readonly trustLevel?: ServerTrustLevel;
  readonly pinnedCertSpkiSha256?: string; readonly extraPinnedOrigins?: readonly PinnedOriginEntry[];
  readonly brandName?: string; readonly serverVersion?: string; readonly setActive?: boolean;
}
export interface UpdateServerInput {
  readonly name?: string; readonly alias?: string; readonly url?: string;
  readonly envColor?: ServerEnvColor | null; readonly trustLevel?: ServerTrustLevel;
  readonly pinnedCertSpkiSha256?: string | null; readonly extraPinnedOrigins?: readonly PinnedOriginEntry[] | null;
}
export interface ServerMetaIPC {
  readonly serverId: string; readonly serverOrigin: string; readonly serverAlias: string;
  readonly envColor?: ServerEnvColor; readonly trustLevel: ServerTrustLevel; readonly hasPinnedCert: boolean;
}
export interface DesktopUpdateState {
  readonly status: DesktopUpdateStatus; readonly currentVersion: string; readonly availableVersion?: string;
  readonly releaseDate?: string; readonly releaseNotes?: string; readonly progressPercent?: number;
  readonly bytesPerSecond?: number; readonly transferredBytes?: number; readonly totalBytes?: number;
  readonly feedUrl?: string; readonly feedSource: "default" | "server" | "custom";
  readonly autoUpdateEnabled: boolean; readonly offlineMode: boolean; readonly deferredByRecording: boolean;
  readonly updateNotice?: string;
  readonly lastCheckedAt?: string; readonly errorCode?: DesktopErrorCode; readonly rawDetail?: string;
  readonly error?: string;
}
export interface UpdateCheckOptions { readonly feedUrl?: string; }
export interface UpdateInstallResult { readonly ok: boolean; readonly deferred?: boolean; readonly reason?: string; }
export interface ProbeServerOptions {
  readonly pinnedCertSpkiSha256?: string; readonly force?: boolean; readonly timeoutMs?: number;
}
export interface ServerProbeResult {
  readonly ok: boolean; readonly reachable?: boolean; readonly healthy?: boolean; readonly url: string;
  readonly status?: number; readonly latencyMs: number; readonly brandName?: string; readonly version?: string;
  readonly serverVersion?: string; readonly minDesktopVersion?: string; readonly hardBlockBelow?: string;
  readonly desktopUpdateFeedUrl?: string; readonly versionSkew?: VersionSkewStatus;
  readonly code?: DesktopErrorCode | string; readonly errorCode?: DesktopErrorCode | string;
  readonly message?: string; readonly rawDetail?: string; readonly error?: string; readonly certError?: boolean;
}
export interface ServerCertInspectionResult {
  readonly origin: string; readonly hostname: string; readonly port: number;
  readonly subject: string; readonly issuer: string; readonly subjectAltName?: string;
  readonly validFrom: string; readonly validTo: string; readonly fingerprint256: string;
  readonly spkiSha256: string; readonly selfSigned: boolean; readonly hostnameMatch: boolean;
}
export interface LocalCapabilities {
  readonly localFiles: boolean; readonly browserAutomation?: boolean;
  readonly localCliAgents: boolean; readonly localModelBridge: boolean;
}
export type LocalCapabilitiesPatch = Partial<LocalCapabilities>;
export interface AllowedRootsSnapshot {
  readonly allowedRoots: readonly string[]; readonly count: number; readonly failClosed: boolean;
}
export interface SelectAllowedRootResult {
  readonly canceled: boolean; readonly selectedPath?: string; readonly snapshot: AllowedRootsSnapshot;
}
export interface ComputeNodeSnapshot {
  readonly serverId?: string | null; readonly state: string; readonly enabled: boolean; readonly slug?: string; readonly status?: string;
  readonly wsState?: WsStateKind; readonly maxSlots: number; readonly activeSlots: number; readonly lastError?: string;
}
export interface DiscoveredCliAgent {
  readonly id: string; readonly display_name: string; readonly binary: string; readonly available: boolean;
  readonly version?: string; readonly resolved_path?: string; readonly protocol: string;
  readonly auth_ready: boolean; readonly capabilities: readonly string[];
}
export interface DiscoveredLocalModelServer {
  readonly engine: string; readonly base_url: string; readonly protocol: string; readonly status: string;
  readonly latency_ms?: number; readonly models: readonly string[];
  readonly model_details?: readonly { readonly name: string }[];
}
export interface LocalIntelligenceDiscoveryResult {
  readonly discovered_at: string; readonly installed_agents: readonly DiscoveredCliAgent[];
  readonly cli_agents: readonly DiscoveredCliAgent[]; readonly local_models: readonly DiscoveredLocalModelServer[];
}
export interface LocalRuntimeProbeResult {
  readonly containerRuntime: "orbstack" | "docker" | "podman" | null;
  readonly fdbaseCliFound: boolean; readonly localServers: readonly ServerProbeResult[];
}
export interface BindNodeCredentialsInput { readonly slug: string; readonly nodeToken: string; }
export interface NodeBindingStatus {
  readonly bound: boolean; readonly serverId: string | null; readonly nodeSlug?: string;
  readonly slug?: string; readonly wsState: WsStateKind;
}
export interface CompanionTargetStatus {
  readonly id: string; readonly displayName?: string; readonly name?: string; readonly detected?: boolean;
  readonly synced: boolean; readonly configPath?: string; readonly serverUrl?: string;
  readonly hasBackup?: boolean; readonly error?: string;
}
export interface CompanionStatus {
  readonly activeServerUrl: string | null; readonly activeServerName: string | null;
  readonly fdbaseBinaryFound?: boolean; readonly targets: readonly CompanionTargetStatus[];
}
export interface CompanionConfigIPC {
  readonly mode: CompanionPolicyMode; readonly lockedServerId: string | null; readonly status: CompanionStatus;
}
export interface CompanionSyncInput {
  readonly serverId?: string; readonly targets?: readonly string[];
  readonly patToken?: string; readonly tokenId?: string;
}
export interface CompanionSyncResult {
  readonly ok: boolean; readonly errorCode?: DesktopErrorCode; readonly rawDetail?: string;
  readonly targets: readonly CompanionTargetStatus[]; readonly errors?: readonly string[];
}
export interface LocalRunStartInput {
  readonly serverId?: string; readonly runId: string; readonly conversationId?: string; readonly engine: string; readonly prompt: string;
  readonly cwd?: string; readonly billingMode?: "byos_local" | "byok" | "api";
  readonly allowPersonalCliOptIn?: boolean; readonly leaseEpoch?: number; readonly externalMessageId?: string;
  readonly timeoutMs?: number; readonly args?: readonly string[];
}
export interface LocalRunStartResult {
  readonly runId: string; readonly engine?: string; readonly cwd?: string;
  readonly started?: boolean; readonly externalSessionId?: string;
}
export interface LocalRunEvent {
  readonly serverId?: string; readonly runId: string; readonly seq?: number; readonly kind?: string; readonly type?: string;
  readonly timestamp?: string; readonly text?: string; readonly delta?: string; readonly content?: string;
  readonly payload?: unknown;
}
export interface LocalPermissionResponseInput {
  readonly serverId?: string; readonly runId: string; readonly requestId: string;
  readonly decision: "allow" | "allow_once" | "allow_always" | "deny";
  readonly nonce?: string; readonly reason?: string;
}
export interface LocalRunSyncStatus {
  readonly runId: string; readonly conversationId?: string; readonly status: string; readonly error?: string;
}
export interface FileCacheStats {
  readonly fileCount: number; readonly totalBytes: number; readonly maxBytes: number; readonly cacheDir: string;
}
export interface CacheOpenFileInput {
  readonly url: string; readonly filename: string; readonly sha256?: string; readonly revealOnly?: boolean;
}
export interface CacheOpenFileResult {
  readonly ok: boolean; readonly localPath?: string; readonly safeFilename?: string;
  readonly fromCache?: boolean; readonly sizeBytes?: number; readonly errorCode?: DesktopErrorCode;
  readonly rawDetail?: string; readonly error?: string;
}
export interface ServerCapabilitiesIPC {
  readonly serverId: string; readonly bound: boolean; readonly nodeSlug?: string; readonly wsState: WsStateKind;
  readonly computeEnabled: boolean; readonly computeError?: string; readonly secureOrigin: boolean;
  readonly localCapabilities: LocalCapabilities; readonly allowedRoots: readonly string[];
}
export interface ServerComputeSummaryIPC {
  readonly serverId: string; readonly bound: boolean; readonly computeEnabled: boolean;
  readonly wsState: WsStateKind; readonly activeSlots: number;
}
export interface DiagnosticsSnapshotIPC {
  readonly generatedAt: string; readonly appVersion: string; readonly sidecarVersion?: string;
  readonly recentEvents: readonly {
    readonly timestamp: string; readonly level: string; readonly category: string; readonly message: string;
  }[];
}
export interface DiagnosticsPreferencesIPC {
  readonly installId: string; readonly crashReportingEnabled: boolean; readonly telemetryEnabled: boolean;
  readonly offlineMode: boolean; readonly ingestUrl: string; readonly lastTelemetrySentAt?: string;
}
export interface DiagnosticsPreferencesPatchIPC {
  readonly crashReportingEnabled?: boolean; readonly telemetryEnabled?: boolean;
  readonly offlineMode?: boolean; readonly ingestUrl?: string;
}
export interface PendingCrashReportIPC {
  readonly crashId: string; readonly fingerprint: string; readonly source: string; readonly appVersion: string;
  readonly os: string; readonly arch: string; readonly message: string; readonly stackTrace?: string;
  readonly occurredAt: string; readonly metadata?: Readonly<Record<string, string>>;
}
export interface RecordCrashInputIPC {
  readonly source: string; readonly message: string; readonly stackTrace?: string;
  readonly appVersion?: string; readonly metadata?: Readonly<Record<string, string>>;
}
export interface SubmitCrashInputIPC { readonly userNote?: string; readonly contact?: string; }
export interface SubmitCrashResultIPC {
  readonly ok: boolean; readonly crashId: string; readonly ticketCode?: string; readonly errorCode?: string;
}
export interface FeedbackScreenshotIPC {
  readonly filename?: string; readonly mimeType?: string; readonly dataBase64: string;
}
export interface FeedbackSubmitInputIPC {
  readonly category?: string; readonly message: string; readonly contact?: string;
  readonly includeDiagnostics?: boolean; readonly screenshots?: readonly FeedbackScreenshotIPC[];
  readonly logTail?: readonly string[]; readonly exportPath?: string;
}
export interface FeedbackSubmitResultIPC {
  readonly ok: boolean; readonly feedbackId?: string; readonly ticketCode?: string;
  readonly offlineExported?: boolean; readonly exportedPath?: string; readonly canceled?: boolean;
  readonly errorCode?: string;
}
export interface AudioDeviceInfo {
  readonly id: string; readonly name: string; readonly isDefault: boolean;
  readonly sampleRate: number; readonly channels: number; readonly kind: "input" | "system_loopback";
}
export interface DetectedMeetingSession {
  readonly appId: string; readonly appName: string; readonly processId: number;
  readonly bundleOrExe: string; readonly audioActive: boolean; readonly autoRecordStarted: false;
}
export interface AudioSegmentChunk {
  readonly segmentSeq: number; readonly path: string; readonly mimeType: string;
  readonly channelLayout: AudioChannelLayout; readonly sampleRate: number; readonly channels: number;
  readonly startMs: number; readonly endMs: number; readonly durationMs: number; readonly sizeBytes: number;
}
export interface ComplianceNoticeResult { readonly ok: boolean; readonly text: string; }
export interface NativeRecordingStartInput {
  readonly title?: string; readonly spaceSlug?: string; readonly deviceName?: string;
  readonly captureMode?: AudioCaptureMode; readonly encodeFlac?: boolean; readonly consentMode?: AudioConsentMode;
  readonly enableCrossMeetingVoiceprint?: false; readonly targetProcessBundleId?: string;
}
export interface NativeRecordingStatus {
  readonly serverId?: string | null; readonly active: boolean;
  readonly recordingId?: string | null; readonly sessionId?: string; readonly startedAtMs?: number;
  readonly captureMode?: AudioCaptureMode;
  readonly channelLayout?: AudioChannelLayout; readonly tapScope?: AudioTapScope;
  readonly tapFallbackReason?: "tap_unavailable" | "linux_mono" | null;
  readonly consentMode?: AudioConsentMode; readonly enableCrossMeetingVoiceprint?: boolean;
  readonly wavPath?: string; readonly tccPermissionSuspected: boolean;
}
export interface NativeRecordingStopResult {
  readonly sessionId: string; readonly wavPath: string; readonly flacPath?: string;
  readonly channelLayout?: AudioChannelLayout; readonly consentMode?: AudioConsentMode;
  readonly enableCrossMeetingVoiceprint?: boolean; readonly segments?: readonly AudioSegmentChunk[];
  readonly durationMs: number; readonly sizeBytes: number; readonly tccPermissionSuspected: boolean;
}
export interface RecordingLevelFrame {
  readonly serverId?: string; readonly sessionId: string; readonly rmsLinear: number; readonly rmsDbfs: number; readonly peakLinear: number;
  readonly speechDetected: boolean; readonly consecutiveSilentMs: number;
  readonly tccPermissionSuspected: boolean; readonly timestampMs: number;
}
export interface SpooledAudioEntry {
  readonly id: string; readonly serverId: string; readonly title: string; readonly spaceSlug?: string;
  readonly mimeType: string; readonly filename: string; readonly sizeBytes: number; readonly durationMs?: number;
  readonly captureMode: AudioCaptureMode; readonly consentMode?: AudioConsentMode;
  readonly enableCrossMeetingVoiceprint?: boolean; readonly createdAt: string;
}
export interface EdgeRetrySpooledAudioResult {
  readonly ok: boolean; readonly id: string; readonly meeting?: unknown; readonly segmentsUploaded?: number;
  readonly errorCode?: DesktopErrorCode; readonly rawDetail?: string;
  readonly missingPluginSlug?: string; readonly message?: string;
}
export interface EdgeResolvedUiRoute {
  readonly status: number; readonly route?: string | null; readonly provider: "plugin" | "builtin" | "none";
  readonly missingPluginSlug: string; readonly errorCode?: DesktopErrorCode;
}
export interface EdgeQuickCaptureResult {
  readonly ok: boolean; readonly code?: QuickCaptureResultCode; readonly route?: string;
  readonly notePath?: string; readonly missingPluginSlug?: string;
  readonly errorCode?: DesktopErrorCode; readonly rawDetail?: string;
}
export interface WatchFolderPreset {
  readonly id: string; readonly label: string; readonly localDir: string; readonly exists: boolean;
  readonly defaultRemotePrefix: string; readonly syncMode: WatchFolderSyncMode; readonly stabilityWindowMs: number;
}
export interface WatchFolderConfig {
  readonly id: string; readonly serverId: string; readonly spaceSlug: string; readonly localDir: string;
  readonly remotePrefix?: string; readonly syncMode?: WatchFolderSyncMode; readonly maxFileBytes?: number;
  readonly stabilityWindowMs?: number; readonly enabled: boolean; readonly syncedCount?: number;
  readonly conflictCount?: number;
  readonly lastSyncedAt?: string; readonly lastError?: string;
}
export interface AddWatchFolderShellInput {
  readonly serverId: string; readonly spaceSlug: string; readonly remotePrefix?: string; readonly localDir?: string;
  readonly syncMode?: WatchFolderSyncMode; readonly maxFileBytes?: number;
  readonly stabilityWindowMs?: number; readonly enabled?: boolean;
}
export interface AddWatchFolderShellResult {
  readonly ok?: boolean; readonly canceled: boolean; readonly folder?: WatchFolderConfig;
  readonly folders: readonly WatchFolderConfig[]; readonly errorCode?: DesktopErrorCode;
  readonly message?: string; readonly error?: string;
}
export interface WatchFolderSyncResult {
  readonly folderId: string; readonly ok?: boolean; readonly uploaded: number; readonly skipped: number;
  readonly failed?: number; readonly deferredUnstable?: number; readonly errors?: readonly string[];
}
export interface BindVfsTokenResult {
  readonly ok: boolean; readonly serverId: string; readonly hasToken: boolean; readonly error?: string;
}
export interface OidcLoginResult {
  readonly ok: boolean; readonly errorCode?: DesktopErrorCode; readonly rawDetail?: string; readonly error?: string;
}
export interface DesktopAppPreferences {
  readonly launchAtLogin: boolean; readonly minimizeToTray: boolean;
  readonly crashReportingEnabled: boolean; readonly telemetryEnabled: boolean;
  readonly themeSource?: ThemeSourcePreference; readonly locale?: ShellLocalePreference;
  readonly showTopChrome?: boolean;
  readonly quickCaptureEnabled?: boolean; readonly notificationsEnabled?: boolean;
  readonly notifyOnlyWhenUnfocused?: boolean; readonly notifyApprovals?: boolean;
  readonly notifyAgentEvents?: boolean; readonly notifyMeetings?: boolean; readonly notifyWatchFolder?: boolean;
  readonly autoUpdateEnabled?: boolean; readonly offlineMode?: boolean; readonly customUpdateFeedUrl?: string;
}
export type DesktopAppPreferencesPatch = Partial<DesktopAppPreferences>;
export interface FindInPageOptionsIPC {
  readonly forward?: boolean; readonly findNext?: boolean; readonly matchCase?: boolean;
}
export interface FindInPageResultIPC {
  readonly activeMatchOrdinal: number; readonly matches: number; readonly finalUpdate: boolean;
}
export interface ChromeActionInput {
  readonly action:
    | "back" | "forward" | "reload" | "force-reload" | "open-launcher"
    | "open-prefs" | "open-quick-capture" | "open-feedback" | "switch-server";
  readonly serverId?: string;
}
export interface ChromeStateIPC {
  readonly serverId: string | null; readonly serverTitle: string; readonly serverOrigin: string | null;
  readonly envColor?: ServerEnvColor; readonly hasPinnedCert: boolean;
  readonly canGoBack: boolean; readonly canGoForward: boolean; readonly isLoading: boolean;
  readonly isFullScreen?: boolean; readonly computeEnabled: boolean;
  readonly wsState: WsStateKind; readonly activeSlots: number;
  readonly isRecordingActive?: boolean; readonly recordingStartedAtMs?: number | null;
  readonly sidecarStatus?: SidecarStatusKind; readonly audioWarning?: AudioWarningKind | null;
  readonly themeSource: ThemeSourcePreference; readonly shouldUseDarkColors: boolean;
  readonly locale: string; readonly platform: string; readonly embeddedWebAvailable?: boolean;
}
export interface TopChromeStateEventIPC {
  readonly hasTopChrome: boolean; readonly showTopChrome: boolean; readonly isFullScreen: boolean;
  readonly titleBarInset?: TitleBarInset;
}
export interface DeepLinkErrorEventIPC {
  readonly rawUrl: string; readonly errorCode: string; readonly message: string;
}
export interface ShellRouteEventIPC {
  readonly path: ShellRoutePath; readonly tab?: string; readonly toggle?: boolean; readonly modal?: "feedback";
}
export interface PendingPairPreview {
  readonly orgName?: string; readonly username?: string; readonly displayName?: string;
  readonly origin?: string; readonly expiresAt?: string;
}
export interface PendingPairState {
  readonly origin: string; readonly code?: string; readonly fingerprint?: string; readonly receivedAt: string;
  readonly preview?: PendingPairPreview; readonly previewError?: DesktopErrorCode;
}
export interface OfflineShellState {
  readonly serverId: string | null; readonly serverName: string; readonly serverUrl: string;
  readonly errorCode?: number; readonly errorDescription?: string; readonly failedAt: string;
}
export interface NotifyNativeInput {
  readonly title: string; readonly body: string; readonly routePath?: string;
  readonly tag?: string; readonly category?: string; readonly force?: boolean;
}
export interface QuickCaptureContextIPC {
  readonly serverName: string; readonly serverOrigin: string; readonly themeSource: ThemeSourcePreference;
  readonly shouldUseDarkColors: boolean; readonly locale: string;
  readonly hasClipboardText: boolean; readonly hasClipboardImage: boolean;
}
export interface QuickCaptureClipboardIPC { readonly text?: string; readonly imageDataUrl?: string; }
export interface QuickCaptureSubmitInput {
  readonly mode: QuickCaptureMode; readonly text: string; readonly title?: string;
  readonly spaceSlug?: string; readonly includeImage?: boolean; readonly imageDataUrl?: string;
}
export interface QuickCaptureSubmitResult {
  readonly ok: boolean; readonly code?: QuickCaptureResultCode | DesktopErrorCode;
  readonly errorCode?: DesktopErrorCode; readonly rawDetail?: string; readonly message?: string;
  readonly error?: string;
}
export interface QuickAskContextOptionsIPC {
  readonly explicitOptIn?: boolean; readonly includeClipboard?: boolean;
}
export interface QuickAskContextPreviewIPC {
  readonly explicitOptIn: boolean; readonly permissionDegraded: boolean;
  readonly appName?: string; readonly bundleOrProcessId?: string; readonly windowTitle?: string;
  readonly selectedText?: string; readonly clipboardText?: string;
  readonly redactionCount: number; readonly redactionCategories: readonly string[]; readonly capturedAt: string;
}
export interface QuickAskStreamInputIPC {
  readonly prompt: string; readonly runId?: string; readonly conversationId?: string;
  readonly steer?: boolean; readonly context?: QuickAskContextPreviewIPC;
}
export interface QuickAskStreamResultIPC {
  readonly ok: boolean; readonly runId?: string; readonly conversationId?: string; readonly status: string;
  readonly steered: boolean; readonly fallback: boolean; readonly fallbackRoute?: string;
  readonly missingPluginSlug?: string; readonly redactionCount: number;
  readonly errorCode?: DesktopErrorCode; readonly rawDetail?: string;
}
export interface QuickAskClarifyOptionIPC { readonly id: string; readonly label: string; }
export interface QuickAskClarifyPromptIPC {
  readonly questionId: string; readonly question: string;
  readonly options: readonly QuickAskClarifyOptionIPC[]; readonly allowFreeform: boolean;
}
export interface QuickAskFrameIPC {
  readonly seq: number; readonly eventId?: string; readonly kind: string;
  readonly text?: string; readonly payload?: unknown; readonly timestamp: string;
}
export interface QuickAskSnapshotIPC {
  readonly serverId: string; readonly runId?: string; readonly conversationId?: string;
  readonly status: string; readonly lastEventId?: string; readonly nextSeq: number;
  readonly pendingClarify?: QuickAskClarifyPromptIPC; readonly frames: readonly QuickAskFrameIPC[];
  readonly totalBytes: number; readonly updatedAt: string;
}
export interface QuickAskClarifyInputIPC {
  readonly runId: string; readonly questionId: string; readonly answer: string; readonly optionId?: string;
}
export interface QuickAskClarifyResultIPC {
  readonly ok: boolean; readonly errorCode?: DesktopErrorCode; readonly rawDetail?: string;
}
export interface QuickAskFrameEventIPC {
  readonly serverId: string; readonly runId?: string; readonly conversationId?: string;
  readonly status: string; readonly frame?: QuickAskFrameIPC; readonly reason?: string;
}
export interface TrayMenuState {
  readonly brandName: string; readonly servers: readonly ServerSummary[]; readonly activeServerId: string | null;
  readonly computeNode: ComputeNodeSnapshot; readonly updateState?: DesktopUpdateState;
  readonly isRecordingActive?: boolean; readonly recordingStartedAtMs?: number | null;
  readonly audioWarning?: AudioWarningKind | null; readonly sidecarStatus?: SidecarStatusKind;
  readonly locale?: string;
}
export interface TrayMenuActions {
  readonly onOpenWorkbench: () => void; readonly onGoDesktopHome?: () => void;
  readonly onOpenQuickCapture?: () => void;
  readonly onStartMeetingRecording?: () => void; readonly onStopMeetingRecording?: () => void;
  readonly onRestartSidecar?: () => void; readonly onOpenServerLauncher?: () => void;
  readonly onOpenPreferences?: () => void; readonly onOpenFeedback?: () => void;
  readonly onCheckForUpdates?: () => void; readonly onInstallUpdate?: () => void;
  readonly onSwitchServer: (serverId: string) => void; readonly onToggleComputeNode: (enable: boolean) => void;
  readonly onQuit: () => void;
}
export interface TrayRuntimeDeps {
  readonly TrayClass: new (image: unknown) => Tray | TrayLike;
  readonly MenuApi: MenuApiLike;
  readonly createIcon: () => NativeImage | NativeImageLike | string;
  readonly platform?: NodeJS.Platform;
}
export interface PkcePair { readonly codeVerifier: string; readonly codeChallenge: string; }
export interface DesktopOidcExchangeInput {
  readonly serverId: string; readonly origin: string; readonly code: string; readonly codeVerifier: string;
}
export interface StartDesktopOidcOptions {
  readonly serverId: string; readonly origin: string; readonly providerSlug: string; readonly timeoutMs?: number;
  readonly openExternal: (url: string) => Promise<void>;
  readonly exchangeCode: (input: DesktopOidcExchangeInput) => Promise<OidcLoginResult>;
  readonly onAuthenticated?: () => void;
}
export type OidcLoopbackErrorKind =
  | "expired" | "missing_params" | "invalid_origin" | "origin_mismatch" | "exchange_failed";
export interface ParsedFDBDeepLink {
  readonly raw: string; readonly canonicalUri: string; readonly space: string; readonly provider: string;
  readonly kind: string; readonly id: string; readonly anchor?: string; readonly routePath: string;
}
export interface ParsedFDBPairDeepLink {
  readonly raw: string; readonly origin: string; readonly code?: string; readonly fingerprint?: string;
}
export interface ParsedFDBAuthCallbackDeepLink { readonly raw: string; readonly origin: string; readonly code: string; }
export type ClassifiedFDBDeepLink =
  | { readonly kind: "pair"; readonly pair: ParsedFDBPairDeepLink }
  | { readonly kind: "auth-callback"; readonly authCallback: ParsedFDBAuthCallbackDeepLink }
  | { readonly kind: "resource"; readonly resource: ParsedFDBDeepLink };
export interface EdgeReadyAnnouncement {
  readonly ready: boolean; readonly ipc: string; readonly protocol_version: number;
  readonly app_version: string; readonly sidecar_version: string;
}
export interface EdgeHealthResponse {
  readonly status: string; readonly protocol_version: number; readonly app_version: string;
  readonly sidecar_version: string; readonly tls_provider: string; readonly credential_backend: string;
}
export interface EdgeEventMessage {
  readonly eventSeq?: number; readonly kind: string; readonly timestamp: string; readonly payload: unknown;
}
export interface EdgeLogEntry {
  readonly timestamp: string; readonly level: "info" | "warn" | "error";
  readonly category: string; readonly message: string;
}
export interface EdgeUnexpectedExitInfo {
  readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly recentLogs: readonly EdgeLogEntry[];
}
export interface EdgeSupervisorOptions {
  readonly appVersion: string; readonly dataDir: string; readonly fileCacheDir?: string;
  readonly ipcPath?: string; readonly binaryPath?: string; readonly fileKeystore?: boolean;
  readonly strictVersionCheck?: boolean; readonly readyTimeoutMs?: number; readonly shutdownTimeoutMs?: number;
  readonly ipcMaxSockets?: number; readonly audioLevelThrottleMs?: number; readonly localRunEventBatchMs?: number;
  readonly isPackaged?: boolean; readonly autoRestartOnCrash?: boolean; readonly maxCrashRestarts?: number;
  readonly crashBackoffBaseMs?: number; readonly sseReconnectBaseMs?: number;
  readonly maxIpcResponseBytes?: number; readonly maxSseBufferBytes?: number;
  readonly onRestarted?: () => void | Promise<void>;
  readonly passParentPid?: boolean;
  readonly onUnexpectedExit?: (info: EdgeUnexpectedExitInfo) => void;
  readonly onCrashExhausted?: (info: EdgeUnexpectedExitInfo) => void;
  readonly logger?: DesktopLoggerLike;
}
export interface PersistedServerPolicy {
  capabilities: LocalCapabilities; allowedRoots: string[]; computeEnabled: boolean;
}
export interface PersistedShellState {
  deviceId: string; activeServerId: string | null; servers: ServerSummary[];
  preferences: DesktopAppPreferences; serverPolicies: Record<string, PersistedServerPolicy>;
  windowBounds?: WindowBoundsState; companionMode?: CompanionPolicyMode; companionLockedServerId?: string | null;
}
export interface FDBaseDesktopAppOptions {
  readonly userDataDir?: string; readonly shellPreloadPath?: string; readonly remotePreloadPath?: string;
  readonly quickCapturePreloadPath?: string; readonly launcherDir?: string; readonly embeddedWebDir?: string;
  readonly edgeSupervisor?: any; readonly localInstanceSupervisor?: LocalInstanceSupervisorLike;
  readonly autoUpdater?: AutoUpdaterLike; readonly logger?: DesktopLoggerLike; readonly disableEdgeSidecar?: boolean;
  readonly disableLocalInstance?: boolean;
  readonly seedDefaultLocalServer?: boolean; readonly maxActiveServerViews?: number;
  readonly maxCacheFileBytes?: number; readonly maxFileCacheBytes?: number;
  readonly audioChunkThresholdBytes?: number; readonly fetchFn?: typeof globalThis.fetch;
}
export interface BootstrapElectronDeps {
  readonly isElectronMain?: () => boolean;
  readonly loadElectronSync?: () => ElectronRuntimeLike;
  readonly loadAsyncDeps?: () => Promise<{
    readonly logger: DesktopLoggerLike & { initialize?(): void };
    readonly autoUpdater: AutoUpdaterLike;
  }>;
  readonly createApp?: (e: ElectronRuntimeLike, o: FDBaseDesktopAppOptions) => { start(): boolean };
}
export interface EdgeAddServerReq {
  id?: string; name: string; url: string; apiToken?: string; pinnedCertSpkiSha256?: string;
}
export interface EdgeQuickCaptureInput {
  serverId: string; mode: QuickCaptureMode; text: string; title?: string;
  spaceSlug?: string; cookieHeader?: string; imageDataUrl?: string;
}
export interface EdgeDownloadCachedFileInput {
  serverId: string; url: string; filename: string; sha256?: string;
  maxFileBytes?: number; maxTotalBytes?: number; cookieHeader?: string;
}
export interface EdgeProbeServerReq {
  url: string; serverId?: string; pinnedCertSpkiSha256?: string; timeoutMs?: number;
}
export interface EdgePreviewPairReq {
  url: string; code: string; serverId?: string; pinnedCertSpkiSha256?: string; timeoutMs?: number;
}
export interface EdgePreviewPairRes {
  ok: boolean; preview?: PendingPairPreview; previewError?: DesktopErrorCode; rawDetail?: string;
}
export interface EdgeBindNodeReq {
  serverId: string; serverUrl?: string; slug: string; nodeToken: string; pinnedCertSpkiSha256?: string;
}
export interface EdgeAddWatchFolderReq {
  serverId: string; spaceSlug: string; localDir: string; remotePrefix?: string;
  syncMode?: WatchFolderSyncMode; maxFileBytes?: number; stabilityWindowMs?: number; enabled?: boolean;
}
export interface EdgeClearCacheRes {
  readonly ok: boolean; readonly clearedFiles: number; readonly freedBytes: number;
}
export interface EdgeOfflineFeedbackInput {
  exportPath: string; appVersion: string; category: string; message: string;
  contact?: string; includeDiagnostics: boolean; crashDir: string; logTail: readonly string[];
}
export type EdgeOkRes = { ok: boolean };
export type EdgeDelRes = { deleted: boolean };
export type EdgeNodeStatusRes = { taskExecutor: Record<string, unknown>; computeNode: unknown };
export type EdgeNodeEnabledRes = ComputeNodeSnapshot & { wsState?: string };
export type EdgeCapsGetRes = { serverId?: string; localCapabilities: LocalCapabilities; allowedRoots?: string[] };
export type EdgeCapsSetRes = { ok: boolean; localCapabilities: LocalCapabilities };
export type EdgeRootsRes = { ok?: boolean; allowedRoots: string[] };
export type EdgeRootsSetRes = { ok: boolean; allowedRoots: string[] };
export type EdgeRunCancelRes = { ok: boolean; cancelled: boolean };
export type EdgeMeetingSessionsRes = { sessions: DetectedMeetingSession[]; autoRecordStarted: false };
export type EdgeChunkOpts = { targetMs?: number; maxMs?: number };
export type EdgeRetryOpts = { chunkThresholdBytes?: number; cookieHeader?: string };
export type EdgeRecordCrashRes = { ok: boolean; recorded: boolean; crash: PendingCrashReportIPC | null };
export type EdgeDismissCrashRes = { ok: boolean; dismissed: boolean };
export type EdgeFlushTelemetryRes = { ok: boolean; sent: boolean; reason?: string };
export interface EdgeDesktopSnapshot {
  readonly ok: boolean; readonly generatedAt: string; readonly appVersion: string;
  readonly sidecarVersion: string; readonly latencyMs: number;
  readonly compute: {
    readonly enabled: boolean; readonly bound: boolean; readonly state: string;
    readonly wsState: string; readonly activeSlots: number; readonly maxSlots: number;
  };
  readonly localModels: {
    readonly engines: number; readonly healthyEngines: number; readonly modelsCount: number;
    readonly discoveredAt?: string;
  };
  readonly watchFolders: {
    readonly total: number; readonly enabled: number; readonly syncedCount: number;
    readonly conflictCount: number; readonly lastSyncedAt?: string;
  };
  readonly audioCapture: { readonly spooledCount: number; readonly spooledBytes: number };
  readonly assetCache: { readonly entryCount: number; readonly totalBytes: number; readonly maxBytes: number };
  readonly dropIngest: {
    readonly activeJobs: number; readonly queuedFiles: number;
    readonly completedFiles: number; readonly failedFiles: number;
  };
}
export interface DesktopDropFileSpec { readonly localPath: string; readonly relativeName?: string; }
export interface DesktopDropIngestOptions { readonly spaceSlug?: string; readonly remotePrefix?: string; }
export interface EdgeDesktopDropIngestReq {
  readonly serverId: string; readonly spaceSlug: string; readonly remotePrefix?: string;
  readonly files: readonly DesktopDropFileSpec[]; readonly cookieHeader?: string;
}
export interface DesktopDropFileResult {
  readonly localPath: string; readonly remotePath?: string; readonly sizeBytes: number;
  readonly status: string; readonly partsUploaded?: number; readonly blake3?: string;
  readonly errorCode?: string; readonly error?: string;
}
export interface DesktopDropIngestResult {
  readonly ok: boolean; readonly jobId: string; readonly spaceSlug: string;
  readonly uploadedCount: number; readonly failedCount: number; readonly skippedCount: number;
  readonly totalBytes: number; readonly results: readonly DesktopDropFileResult[];
  readonly errorCode?: string;
}
export interface DesktopDropProgressEvent {
  readonly jobId: string; readonly serverId?: string; readonly spaceSlug: string;
  readonly fileIndex: number; readonly totalFiles: number; readonly filename: string;
  readonly bytesSent: number; readonly totalBytes: number; readonly percent: number; readonly status: string;
}
export type FolderTrustLevelIPC = "read_only" | "standard" | "full_agent";
export interface AcpRegistryAgentIPC {
  readonly id: string; readonly name: string; readonly version?: string; readonly description?: string;
  readonly command?: string; readonly binary?: string; readonly binaryPath?: string; readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>; readonly installed?: boolean; readonly available?: boolean;
  readonly protocol?: string; readonly tier?: string; readonly builtin?: boolean;
  readonly homepage?: string; readonly capabilities?: readonly string[];
}
export interface UpsertHarnessAgentInputIPC {
  readonly id: string; readonly name?: string; readonly command?: string; readonly binary?: string;
  readonly args?: readonly string[]; readonly homepage?: string;
}
export interface HarnessRegistrySnapshotIPC {
  readonly updatedAt?: string; readonly source?: string; readonly agents: readonly AcpRegistryAgentIPC[];
  readonly installedCount?: number; readonly totalCount?: number;
}
export interface TrustedFolderEntryIPC {
  readonly path: string; readonly trustLevel: FolderTrustLevelIPC; readonly grantedAt?: string;
  readonly updatedAt?: string; readonly label?: string; readonly note?: string;
}
export interface GrantFolderTrustInputIPC {
  readonly path: string; readonly trustLevel: FolderTrustLevelIPC;
  readonly label?: string; readonly note?: string;
}
export interface FolderTrustCheckResultIPC {
  readonly path: string; readonly allowed: boolean; readonly trustLevel?: FolderTrustLevelIPC | null;
  readonly requiredLevel?: FolderTrustLevelIPC; readonly matchedRoot?: string | null;
}
export interface WorktreeThreadInfoIPC {
  readonly threadId: string; readonly repoRoot: string; readonly worktreePath: string; readonly branch: string;
  readonly baseBranch?: string; readonly headCommit?: string; readonly createdAt?: string;
  readonly dirty?: boolean; readonly status?: string;
}
export interface WorktreeCreateInputIPC {
  readonly repoRoot: string; readonly threadId: string;
  readonly baseRef?: string; readonly branchPrefix?: string;
}
export interface WorktreeDiffFileIPC {
  readonly path: string; readonly status?: string; readonly additions?: number; readonly deletions?: number;
}
export interface WorktreeDiffSummaryIPC {
  readonly threadId: string; readonly repoRoot: string; readonly worktreePath?: string; readonly branch?: string;
  readonly filesChanged: number; readonly insertions: number; readonly deletions: number;
  readonly files?: readonly WorktreeDiffFileIPC[]; readonly patch?: string;
}
export interface WorktreeCleanupInputIPC {
  readonly repoRoot: string; readonly threadId: string;
  readonly force?: boolean; readonly deleteBranch?: boolean;
}
export interface WorktreeCleanupResultIPC {
  readonly ok: boolean; readonly threadId: string; readonly removedPath?: string;
  readonly deletedBranch?: string; readonly error?: string;
}
export interface PtySessionInfoIPC {
  readonly sessionId: string; readonly pid?: number; readonly command: string; readonly args?: readonly string[];
  readonly cwd?: string; readonly cols: number; readonly rows: number;
  readonly status: "running" | "exited" | "closed" | string;
  readonly exitCode?: number | null; readonly createdAt?: string;
}
export interface PtySpawnInputIPC {
  readonly command: string; readonly args?: readonly string[]; readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>; readonly cols?: number; readonly rows?: number;
  readonly sessionId?: string;
}
export type ShimHitlDecisionIPC = "allow" | "allow_once" | "allow_always" | "deny";
export type ShimSignalIPC = "SIGINT" | "SIGTERM" | "SIGKILL";
export interface WorkbenchContextIPC {
  readonly embeddedWebAvailable: boolean; readonly activeServerId: string | null;
  readonly apiBaseUrl: string; readonly mode: "embedded" | "remote" | "shell";
}
export interface ShimSpawnInputIPC {
  readonly command: string; readonly args?: readonly string[];
  readonly cwd: string; readonly sessionId?: string;
}
export interface ShimSessionInfoIPC {
  readonly sessionId: string; readonly engine?: string; readonly pid?: number; readonly cwd?: string;
  readonly status: string; readonly pendingHitlCount?: number;
  readonly createdAt?: string; readonly updatedAt?: string;
}
export interface FDBaseHarnessBridgeMethods {
  readonly openEmbeddedWorkbench?: (serverId?: string) => Promise<boolean>;
  readonly getWorkbenchContext?: () => Promise<WorkbenchContextIPC>;
  readonly spawnShimSession?: (input: ShimSpawnInputIPC) => Promise<ShimSessionInfoIPC>;
  readonly getHarnessRegistry?: () => Promise<HarnessRegistrySnapshotIPC>;
  readonly upsertHarnessAgent?: (input: UpsertHarnessAgentInputIPC) => Promise<AcpRegistryAgentIPC>;
  readonly removeHarnessAgent?: (id: string) => Promise<boolean>;
  readonly pickLocalDirectory?: () => Promise<string | null>;
  readonly listTrustedFolders?: () => Promise<readonly TrustedFolderEntryIPC[]>;
  readonly grantFolderTrust?: (input: GrantFolderTrustInputIPC) => Promise<TrustedFolderEntryIPC>;
  readonly revokeFolderTrust?: (folderPath: string) => Promise<boolean>;
  readonly checkFolderTrust?: (
    folderPath: string, requiredLevel?: FolderTrustLevelIPC,
  ) => Promise<FolderTrustCheckResultIPC>;
  readonly createWorktree?: (input: WorktreeCreateInputIPC) => Promise<WorktreeThreadInfoIPC>;
  readonly listWorktrees?: (repoRoot: string) => Promise<readonly WorktreeThreadInfoIPC[]>;
  readonly diffWorktree?: (repoRoot: string, threadId: string) => Promise<WorktreeDiffSummaryIPC>;
  readonly cleanupWorktree?: (input: WorktreeCleanupInputIPC) => Promise<WorktreeCleanupResultIPC>;
  readonly spawnPty?: (input: PtySpawnInputIPC) => Promise<PtySessionInfoIPC>;
  readonly listPtySessions?: () => Promise<readonly PtySessionInfoIPC[]>;
  readonly writePtyInput?: (sessionId: string, input: string) => Promise<boolean>;
  readonly resizePty?: (sessionId: string, cols: number, rows: number) => Promise<boolean>;
  readonly closePty?: (sessionId: string) => Promise<boolean>;
  readonly listShimSessions?: () => Promise<readonly ShimSessionInfoIPC[]>;
  readonly resolveShimHitl?: (
    sessionId: string, requestId: string, decision: ShimHitlDecisionIPC,
  ) => Promise<boolean>;
  readonly signalShimSession?: (sessionId: string, signal: ShimSignalIPC) => Promise<boolean>;
  readonly getFallbackStatus?: () => Promise<FallbackStatusIPC>;
  readonly setFallbackProfiles?: (profiles: readonly FallbackProfileIPC[]) => Promise<FallbackStatusIPC>;
  readonly clearFallbackHealth?: (profileId: string) => Promise<boolean>;
  readonly getUsageLimits?: () => Promise<UsageLimitsResponseIPC>;
  readonly recordUsage?: (input: UsageRecordInputIPC) => Promise<boolean>;
  readonly listSshNodes?: () => Promise<readonly SshNodeTargetIPC[]>;
  readonly upsertSshNode?: (target: SshNodeTargetIPC) => Promise<SshNodeTargetIPC>;
  readonly removeSshNode?: (id: string) => Promise<boolean>;
  readonly probeSshNode?: (id: string) => Promise<SshNodeProbeResultIPC>;
  readonly getVoiceDictationStatus?: () => Promise<VoiceDictationStatusIPC>;
  readonly dispatchVoiceDictation?: (
    input: VoiceDictationDispatchInputIPC,
  ) => Promise<VoiceDictationDispatchResultIPC>;
  readonly getLocalStatus?: () => Promise<LocalInstanceStatusIPC>;
  readonly startLocalInstance?: () => Promise<LocalInstanceStatusIPC>;
  readonly bootstrapLocalSession?: () => Promise<LocalBootstrapSessionResultIPC>;
  readonly openLauncher?: () => Promise<boolean>;
  readonly listWorkbenchServers?: () => Promise<WorkbenchServersSnapshotIPC>;
  readonly switchWorkbenchServer?: (serverId: string) => Promise<boolean>;
}
export type LocalInstanceState = "idle" | "stopped" | "starting" | "ready" | "running" | "error";
export type LocalInstanceStateKind = LocalInstanceState;
export interface LocalInstanceStatusIPC {
  readonly state: LocalInstanceState; readonly dataDir: string;
  readonly url?: string | null; readonly port?: number; readonly pid?: number;
  readonly error?: string; readonly bundledAvailable?: boolean;
}
export interface LocalBootstrapSessionResultIPC {
  readonly ok?: boolean; readonly token?: string; readonly accessToken?: string; readonly refreshToken?: string;
  readonly expiresAt?: string; readonly user?: unknown; readonly org?: unknown; readonly error?: string;
}
export interface WorkbenchServersSnapshotIPC {
  readonly activeServerId: string | null; readonly servers: readonly ServerSummary[];
}
export interface LocalInstanceSupervisorLike {
  start(): Promise<LocalInstanceStatusIPC>;
  stop(): Promise<void>;
  getStatus(): LocalInstanceStatusIPC;
  exchangeSessionToken(): Promise<LocalBootstrapSessionResultIPC>;
  getBaseUrl?(): string | undefined;
}
export interface FallbackProfileIPC {
  readonly id: string; readonly engine: string; readonly label: string;
  readonly model?: string; readonly billingMode?: string; readonly priority: number; readonly enabled: boolean;
}
export interface ProfileHealthSnapshotIPC {
  readonly profile: FallbackProfileIPC; readonly health: string | Readonly<Record<string, unknown>>;
  readonly isAvailable: boolean; readonly cooldownRemainingSecs?: number | null;
}
export interface FallbackStatusIPC {
  readonly profiles: readonly ProfileHealthSnapshotIPC[];
  readonly activeProfileId?: string | null; readonly updatedAt?: string;
}
export interface UsageWindowIPC {
  readonly windowName: string; readonly windowSeconds: number; readonly usedTokens: number;
  readonly limitTokens?: number | null; readonly usedRequests: number; readonly limitRequests?: number | null;
  readonly utilizationPct?: number | null; readonly resetAt?: string | null;
}
export interface ProviderUsageSnapshotIPC {
  readonly provider: string; readonly profileId?: string | null; readonly available: boolean;
  readonly source: string; readonly windows: readonly UsageWindowIPC[];
  readonly totalInputTokens: number; readonly totalOutputTokens: number; readonly totalCacheReadTokens: number;
  readonly totalCostUsd?: number | null; readonly collectedAt: string; readonly stale: boolean;
}
export interface UsageLimitsResponseIPC {
  readonly providers: readonly ProviderUsageSnapshotIPC[]; readonly collectedAt?: string;
}
export interface UsageRecordInputIPC {
  readonly provider: string; readonly profileId?: string; readonly model?: string; readonly billingMode?: string;
  readonly inputTokens: number; readonly outputTokens: number;
  readonly cacheReadTokens?: number; readonly cacheWriteTokens?: number; readonly costUsd?: number;
}
export type SshHostKeyPolicyIPC = "strict" | "accept_new";
export interface SshNodeTargetIPC {
  readonly id: string; readonly label: string; readonly host: string; readonly port?: number;
  readonly user?: string; readonly identityFile?: string; readonly remoteSocketPath: string;
  readonly strictHostKey?: SshHostKeyPolicyIPC; readonly tags?: readonly string[];
}
export interface SshNodeProbeResultIPC {
  readonly reachable: boolean; readonly remoteOs?: string | null; readonly remoteArch?: string | null;
  readonly nodeInstalled: boolean; readonly nodeVersion?: string | null;
  readonly latencyMs: number; readonly error?: string | null;
}
export interface VoiceDictationStatusIPC {
  readonly active: boolean; readonly available: boolean; readonly language?: string;
  readonly engine?: string; readonly lastDispatchedAt?: string | null; readonly error?: string | null;
}
export interface VoiceDictationDispatchInputIPC {
  readonly transcript: string; readonly targetSessionId?: string;
  readonly targetKind?: "pty" | "shim" | "chat" | string;
  readonly language?: string; readonly autoSubmit?: boolean;
}
export interface VoiceDictationDispatchResultIPC {
  readonly ok: boolean; readonly dispatchedId?: string; readonly targetSessionId?: string;
  readonly errorCode?: string; readonly error?: string;
}
export interface FDBaseShellBridge extends FDBaseHarnessBridgeMethods {}
export interface FDBaseRemoteBridge extends FDBaseHarnessBridgeMethods {}
