import type { MenuItemConstructorOptions } from "electron"; import type {
  MenuApiLike, MenuLike, NativeImageLike, ServerSummary, TrayLike, TrayMenuActions, TrayMenuState, TrayRuntimeDeps,
} from "./ipc-types.js";
export type { MenuApiLike, MenuLike, NativeImageLike, TrayLike, TrayMenuActions, TrayMenuState, TrayRuntimeDeps };
export function buildTrayMenuTemplate(state: TrayMenuState, a: TrayMenuActions): MenuItemConstructorOptions[] {
  const zh = (state.locale || "").toLowerCase().startsWith("zh"), t = (x: string, y: string) => (zh ? x : y);
  const active = state.servers.find((s) => s.id === state.activeServerId) ?? null;
  const brand = active?.brandName || state.brandName || "FDBase";
  const labelOf = (s: ServerSummary) => s.alias ||
    (/^(local fdbase|127\.0\.0\.1|localhost)/i.test(s.name) ? t("我的本机", "Local Workspace") : s.name);
  const mk = (id: string, x: string, y: string, fn?: () => void): MenuItemConstructorOptions =>
    ({ id, label: t(x, y).trim(), ...(fn ? { click: () => fn() } : { enabled: false }) });
  const srvMenu: MenuItemConstructorOptions[] = state.servers.length ? state.servers.map((srv) => ({
    id: `server:${srv.id}`, label: labelOf(srv), type: "radio" as const,
    checked: srv.id === state.activeServerId, click: () => a.onSwitchServer(srv.id) }))
    : [mk("server:empty", "尚未连接工作台", "No workspaces connected")];
  if (a.onOpenServerLauncher) srvMenu.push({ type: "separator" },
    mk("server:manage", "连接新工作台…", "Connect Workspace…", a.onOpenServerLauncher));
  const run = state.computeNode.enabled;
  const computeText = state.sidecarStatus === "crashed_exhausted" ? t("本机引擎：异常已暂停", "Local Engine: Crashed")
    : !run ? t("本机协作：已暂停", "Local Assistant: Paused")
    : state.computeNode.activeSlots > 0 ? t("本机协作：正在处理任务", "Local Assistant: Working")
    : /connect|backoff/i.test(state.computeNode.state) ? t("本机协作：重连中", "Local Assistant: Reconnecting")
    : t("本机协作：运行中", "Local Assistant: Ready");
  const upd = state.updateState, pct = Math.round(upd?.progressPercent ?? 0);
  const ver = upd?.availableVersion ? `v${upd.availableVersion.replace(/^v/i, "")}` : "";
  const uItem = upd?.status === "downloaded" && a.onInstallUpdate
    ? mk("install-update", `重启并安装 ${ver}`, `Restart to Install ${ver}`, a.onInstallUpdate)
    : upd?.status === "deferred_recording"
      ? mk("install-update", `更新就绪（录音中暂缓 ${ver}）`, `Update Ready (Deferred: Recording ${ver})`)
    : upd?.status === "downloading" ? mk("check-updates", `正在下载更新 (${pct}%)…`, `Downloading Update (${pct}%)…`)
    : upd?.status === "checking" ? mk("check-updates", "正在检查更新…", "Checking for Updates…")
    : a.onCheckForUpdates ? mk("check-updates", "检查更新…", "Check for Updates…", a.onCheckForUpdates) : null;
  const tail: MenuItemConstructorOptions[] = (a.onOpenPreferences || a.onOpenFeedback || uItem)
    ? [{ type: "separator" },
      ...(a.onOpenPreferences ? [mk("open-preferences", "偏好设置…", "Preferences…", a.onOpenPreferences)] : []),
      ...(a.onOpenFeedback ? [mk("open-feedback", "帮助与问题反馈…", "Help & Feedback…", a.onOpenFeedback)] : []),
      ...(uItem ? [uItem] : [])] : [];
  return [{ id: "header", label: active ? labelOf(active) : brand, enabled: false }, { type: "separator" },
    mk("open-workbench", "打开工作台", "Open Workbench", a.onOpenWorkbench), ...(a.onGoDesktopHome
      ? [mk("go-desktop-home", "回到工作台首页", "Desktop Home", a.onGoDesktopHome)] : []), ...(a.onOpenQuickCapture
      ? [mk("quick-capture", "快速速记 (⌥Space)", "Quick Capture (⌥Space)", a.onOpenQuickCapture)] : []),
    ...(state.isRecordingActive ? [mk("recording-active-status", "● 正在进行会议录音", "● Meeting Recording Active"),
      ...(a.onStopMeetingRecording ? [mk("stop-meeting-recording", "停止会议录音", "Stop Meeting Recording",
        a.onStopMeetingRecording)] : [])] : a.onStartMeetingRecording ? [mk("start-meeting-recording",
        "开始会议录音", "Start Meeting Recording", a.onStartMeetingRecording)] : []),
    { id: "switch-server", label: t("切换工作台", "Switch Workspace"), type: "submenu", submenu: srvMenu },
    ...(a.onOpenServerLauncher
      ? [mk("connect-server", "连接新工作台…", "Connect New Workspace…", a.onOpenServerLauncher)] : []),
    { type: "separator" }, { id: "compute-status", label: computeText, enabled: false },
    ...(state.sidecarStatus === "crashed_exhausted" && a.onRestartSidecar
      ? [mk("restart-sidecar", "重启本机引擎", "Restart Local Engine", a.onRestartSidecar)] : []),
    { id: "compute-toggle", label: run ? t("暂停本机协作", "Pause Local Assistant")
      : t("开启本机协作", "Enable Local Assistant"), click: () => a.onToggleComputeNode(!run) },
    ...tail, { type: "separator" },
    { id: "quit", label: t(`退出 ${brand}`, `Quit ${brand}`), click: () => a.onQuit() }]; }
export class DesktopTrayController { private tray: TrayLike | null = null;
  constructor(private readonly deps: TrayRuntimeDeps, private readonly actions: TrayMenuActions) {}
  init(s: TrayMenuState): void { if (this.tray) return this.update(s);
    this.tray = new this.deps.TrayClass(this.deps.createIcon());
    if ((this.deps.platform ?? process.platform) !== "darwin") {
      this.tray.on("click", () => this.actions.onOpenWorkbench());
      this.tray.on("double-click", () => this.actions.onOpenWorkbench()); } this.update(s); }
  update(s: TrayMenuState): void { if (!this.tray) return;
    const a = s.servers.find((x) => x.id === s.activeServerId), title = a?.brandName || s.brandName || "FDBase";
    const zh = (s.locale || "").toLowerCase().startsWith("zh");
    const alias = a ? a.alias || (/^(local fdbase|127\.0\.0\.1|localhost)/i.test(a.name)
      ? (zh ? "我的本机" : "Local Workspace") : a.name) : "";
    const rec = s.isRecordingActive ? (zh ? " · 录音中" : " · Recording") : "";
    this.tray.setToolTip(`${title}${alias ? ` (${alias})` : ""}${rec}`);
    this.tray.setContextMenu(this.deps.MenuApi.buildFromTemplate(buildTrayMenuTemplate(s, this.actions))); }
  destroy(): void { this.tray?.destroy(); this.tray = null; } }
