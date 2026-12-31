import type * as IPC from "../ipc-types-defs.js";

declare global {
  interface FindInPageOptions {
    readonly forward?: boolean;
    readonly findNext?: boolean;
    readonly matchCase?: boolean;
  }

  interface FindInPageResult {
    readonly activeMatchOrdinal: number;
    readonly matches: number;
    readonly finalUpdate: boolean;
  }

  interface FDBaseShellBridge {
    getAppInfo(): Promise<IPC.DesktopAppInfo>;
    listServers(): Promise<IPC.ServerSummary[]>;
    getActiveServer(): Promise<IPC.ServerSummary | null>;
    addServer(input: IPC.AddServerInput): Promise<IPC.ServerSummary>;
    updateServer(id: string, patch: IPC.UpdateServerInput): Promise<IPC.ServerSummary>;
    removeServer(id: string): Promise<boolean>;
    switchServer(id: string): Promise<IPC.ServerSummary>;
    probeServer(target: string, options?: IPC.ProbeServerOptions): Promise<IPC.ServerProbeResult>;
    inspectServerCert(origin: string): Promise<IPC.ServerCertInspectionResult>;
    getPendingPair(): Promise<IPC.PendingPairState | null>;
    openPairLink(url: string): Promise<boolean>;
    confirmPair(): Promise<IPC.ServerSummary | null>;
    cancelPair(): Promise<boolean>;
    getOfflineState(): Promise<IPC.OfflineShellState | null>;
    retryActiveServer(): Promise<boolean>;
    returnToServer(): Promise<boolean>;
    consumePendingRoute(): Promise<IPC.ShellRouteEventIPC | null>;
    setServerLocalCapabilities(id: string, patch: IPC.LocalCapabilitiesPatch): Promise<IPC.LocalCapabilities>;
    selectServerAllowedRoot(id: string): Promise<IPC.SelectAllowedRootResult>;
    removeServerAllowedRoot(id: string, dir: string): Promise<IPC.AllowedRootsSnapshot>;
    getServerCapabilities(id: string): Promise<IPC.ServerCapabilitiesIPC>;
    setServerComputeEnabled(id: string, enabled: boolean): Promise<IPC.ServerCapabilitiesIPC>;
    getServersComputeSummary(): Promise<IPC.ServerComputeSummaryIPC[]>;
    detectLocalDevServers(): Promise<IPC.ServerProbeResult[]>;
    detectLocalRuntime(): Promise<IPC.LocalRuntimeProbeResult>;
    discoverLocalIntelligence(options?: { readonly force?: boolean }): Promise<IPC.LocalIntelligenceDiscoveryResult>;
    getAppPreferences(): Promise<IPC.DesktopAppPreferences>;
    setAppPreferences(patch: IPC.DesktopAppPreferencesPatch): Promise<IPC.DesktopAppPreferences>;
    openDataDir(): Promise<boolean>;
    revealPath(targetPath: string): Promise<boolean>;
    listWatchFolders(serverId?: string): Promise<IPC.WatchFolderConfig[]>;
    addWatchFolder(input: IPC.AddWatchFolderShellInput): Promise<IPC.AddWatchFolderShellResult>;
    removeWatchFolder(id: string): Promise<boolean>;
    syncWatchFolderNow(id: string): Promise<IPC.WatchFolderSyncResult>;
    toggleWatchFolder(id: string, enabled: boolean): Promise<IPC.WatchFolderConfig>;
    getTencentMeetingWatchPreset(): Promise<IPC.WatchFolderPreset | null>;
    copyComplianceNotice(locale?: string): Promise<IPC.ComplianceNoticeResult>;
    stopNativeRecording(): Promise<IPC.NativeRecordingStopResult | null>;
    openSystemAudioSettings(): Promise<boolean>;
    restartEdgeSidecar(): Promise<{ readonly ok: boolean; readonly sidecarVersion?: string; readonly error?: string }>;
    getCompanionConfig(): Promise<IPC.CompanionConfigIPC>;
    setCompanionPolicy(mode: IPC.CompanionPolicyMode, lockedServerId?: string | null): Promise<IPC.CompanionConfigIPC>;
    syncCompanion(serverId?: string): Promise<IPC.CompanionSyncResult>;
    unsyncCompanion(): Promise<IPC.CompanionSyncResult>;
    getFileCacheStats(): Promise<IPC.FileCacheStats>;
    clearFileCache(): Promise<{ readonly ok: boolean; readonly clearedFiles: number; readonly freedBytes: number }>;
    sendTestNotification(): Promise<boolean>;
    getDiagnostics(): Promise<IPC.DiagnosticsSnapshotIPC>;
    exportDiagnostics(): Promise<{ readonly canceled: boolean; readonly path?: string }>;
    getDiagnosticsPreferences(): Promise<IPC.DiagnosticsPreferencesIPC>;
    updateDiagnosticsPreferences(patch: IPC.DiagnosticsPreferencesPatchIPC): Promise<IPC.DiagnosticsPreferencesIPC>;
    resetDiagnosticsId(): Promise<IPC.DiagnosticsPreferencesIPC>;
    listPendingCrashes(): Promise<IPC.PendingCrashReportIPC[]>;
    submitPendingCrash(crashId: string, input?: IPC.SubmitCrashInputIPC): Promise<IPC.SubmitCrashResultIPC>;
    dismissPendingCrash(crashId: string): Promise<boolean>;
    submitFeedback(input: IPC.FeedbackSubmitInputIPC): Promise<IPC.FeedbackSubmitResultIPC>;
    getChromeState(): Promise<IPC.ChromeStateIPC>;
    sendChromeAction(input: IPC.ChromeActionInput): Promise<boolean>;
    onChromeState(fn: (state: IPC.ChromeStateIPC) => void): () => void;
    onShellRoute(fn: (route: IPC.ShellRouteEventIPC) => void): () => void;
    onDeepLinkError(fn: (err: IPC.DeepLinkErrorEventIPC) => void): () => void;
    openExternal(url: string): Promise<boolean>;
    getUpdateState(): Promise<IPC.DesktopUpdateState>;
    checkForUpdates(options?: IPC.UpdateCheckOptions): Promise<IPC.DesktopUpdateState>;
    downloadUpdate(): Promise<IPC.DesktopUpdateState>;
    installUpdate(): Promise<IPC.UpdateInstallResult>;
    onUpdateState(fn: (state: IPC.DesktopUpdateState) => void): () => void;
    findInPage?: (query: string, opts?: FindInPageOptions) => Promise<boolean>;
    stopFindInPage?: () => Promise<boolean>;
    onOpenFind?: (cb: () => void) => () => void;
    onFindResult?: (cb: (res: FindInPageResult) => void) => () => void;
    getLocalStatus?: () => Promise<IPC.LocalInstanceStatusIPC>;
    startLocalInstance?: () => Promise<IPC.LocalInstanceStatusIPC>;
    openLauncher?: () => Promise<boolean>;
  }

  interface FDBaseQuickCaptureBridge {
    getContext(): Promise<IPC.QuickCaptureContextIPC>;
    readClipboard(): Promise<IPC.QuickCaptureClipboardIPC>;
    hide(): Promise<boolean>;
    submit(input: IPC.QuickCaptureSubmitInput): Promise<IPC.QuickCaptureSubmitResult>;
    captureAskContext(options?: IPC.QuickAskContextOptionsIPC): Promise<IPC.QuickAskContextPreviewIPC>;
    askStream(input: IPC.QuickAskStreamInputIPC): Promise<IPC.QuickAskStreamResultIPC>;
    getAskSnapshot(): Promise<IPC.QuickAskSnapshotIPC | null>;
    clarifyAsk(input: IPC.QuickAskClarifyInputIPC): Promise<IPC.QuickAskClarifyResultIPC>;
    clearAsk(): Promise<{ ok: boolean }>;
    expandAsk(route?: string): Promise<boolean>;
    onOpen(fn: (ctx: IPC.QuickCaptureContextIPC) => void): () => void;
    onAskFrame(fn: (ev: IPC.QuickAskFrameEventIPC) => void): () => void;
  }

  interface Window {
    fdbaseShell?: FDBaseShellBridge;
    fdbaseQuickCapture?: FDBaseQuickCaptureBridge;
  }
}

export {};
