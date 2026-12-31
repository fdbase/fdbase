/** Pure stateless helpers for `FDBaseDesktopApp` (bounds clamping, context menu, compliance notice, sanitization). */
import type { MenuItemConstructorOptions } from "electron"; import type * as T from "./ipc-types.js";
import { CONTROL_CHAR_RE, normalizeSpkiFingerprint, normalizeUpdateFeedUrl, SHA256_HEX_RE } from "./security.js";
export const COMPLIANCE_NOTICE_ZH = "【会议纪要告知】本次会议将开启本地音频记录用于生成会议纪要与待办（不采集跨会议声纹），如有异议请随时告知停止。";
export const COMPLIANCE_NOTICE_EN = "[Meeting Notice] Local audio recording is enabled to generate meeting minutes " +
  "and action items (cross-meeting voiceprint is disabled). Please let us know if you prefer not to be recorded.";
export const complianceNoticeText = (locale?: string): string =>
  (locale ?? "").toLowerCase().startsWith("zh") ? COMPLIANCE_NOTICE_ZH : COMPLIANCE_NOTICE_EN;
export interface DisplayWorkAreaLike {
  readonly workArea: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }; }
export const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));
export const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
export const defObj = <O extends Record<string, unknown>>(o: O): Partial<O> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<O>;
export const ipcErr = (code: T.DesktopErrorCode, rawDetail?: string): Error =>
  Object.assign(new Error(rawDetail ? `[${code}] ${rawDetail}` : `[${code}]`), { code });
export const reqCleanStr = (v: unknown, maxLen: number, label: string): string => {
  if (typeof v !== "string") throw ipcErr("INVALID_INPUT", label); const t = v.trim();
  if (!t || t.length > maxLen || CONTROL_CHAR_RE.test(t)) throw ipcErr("INVALID_INPUT", label); return t; };
export const sanitizePin = (raw: string): string => { const fp = normalizeSpkiFingerprint(raw);
  if (!SHA256_HEX_RE.test(fp)) throw ipcErr("INVALID_INPUT", "invalid_spki_pin"); return fp; };
const CAP_KEYS = ["localFiles", "localCliAgents", "localModelBridge"] as const;
export const sanitizeCapabilities = (raw: unknown): T.LocalCapabilitiesPatch => { if (!isPlainObj(raw)) return {};
  const out: Record<string, boolean> = {};
  for (const k of CAP_KEYS) if (typeof raw[k] === "boolean") out[k] = raw[k]; return out; };
const VALID_THEME_SOURCES = new Set<T.ThemeSourcePreference>(["system", "light", "dark"]);
const VALID_LOCALES = new Set<T.ShellLocalePreference>(["auto", "zh", "en"]); const PREF_BOOL_KEYS = [
  "launchAtLogin", "minimizeToTray", "crashReportingEnabled", "telemetryEnabled", "showTopChrome",
  "quickCaptureEnabled", "notificationsEnabled", "notifyOnlyWhenUnfocused", "notifyApprovals",
  "notifyAgentEvents", "notifyMeetings", "notifyWatchFolder", "autoUpdateEnabled", "offlineMode" ] as const;
export function sanitizePreferencesPatch(raw: unknown, allowLoopbackHttp: boolean): T.DesktopAppPreferencesPatch {
  if (!isPlainObj(raw)) return {}; const out: Record<string, unknown> = {};
  for (const k of PREF_BOOL_KEYS) if (typeof raw[k] === "boolean") out[k] = raw[k];
  const ts = raw["themeSource"], loc = raw["locale"], feed = raw["customUpdateFeedUrl"];
  if (typeof ts === "string" && VALID_THEME_SOURCES.has(ts as T.ThemeSourcePreference)) out["themeSource"] = ts;
  if (typeof loc === "string" && VALID_LOCALES.has(loc as T.ShellLocalePreference)) out["locale"] = loc;
  if (feed === "" || feed === null) out["customUpdateFeedUrl"] = undefined;
  else if (typeof feed === "string") { const n = normalizeUpdateFeedUrl(feed, { allowLoopbackHttp });
    if (n) out["customUpdateFeedUrl"] = n; } return out as T.DesktopAppPreferencesPatch; }
export function clampWindowBounds(saved: T.WindowBoundsState | undefined,
  displays: readonly DisplayWorkAreaLike[] | undefined,
  d = { width: 1360, height: 860, minWidth: 960, minHeight: 620 }): T.WindowBoundsState {
  const w = Math.max(d.minWidth, Math.floor(saved?.width ?? d.width));
  const h = Math.max(d.minHeight, Math.floor(saved?.height ?? d.height));
  if (!saved || typeof saved.x !== "number" || typeof saved.y !== "number" || !displays?.length)
    return { width: w, height: h, ...(saved?.isMaximized ? { isMaximized: true } : {}) };
  const cx = saved.x + Math.floor(w / 2), cy = saved.y + Math.floor(h / 2);
  const wa = (displays.find((x) => cx >= x.workArea.x && cx <= x.workArea.x + x.workArea.width &&
    cy >= x.workArea.y && cy <= x.workArea.y + x.workArea.height) ?? displays[0]!).workArea;
  const width = Math.min(w, wa.width), height = Math.min(h, wa.height);
  const x = Math.max(wa.x, Math.min(saved.x, wa.x + wa.width - width));
  const y = Math.max(wa.y, Math.min(saved.y, wa.y + wa.height - height));
  return { x, y, width, height, ...(saved.isMaximized ? { isMaximized: true } : {}) }; }
export function buildContextMenuTemplate(
  p: { readonly isEditable?: boolean; readonly selectionText?: string; readonly linkURL?: string }, zh: boolean,
  onCopyLink?: (url: string) => void): MenuItemConstructorOptions[] { const out: MenuItemConstructorOptions[] = [];
  const cp: MenuItemConstructorOptions = { role: "copy", label: zh ? "复制" : "Copy" };
  const sa: MenuItemConstructorOptions = { role: "selectAll", label: zh ? "全选" : "Select All" };
  if (p.isEditable) out.push({ role: "cut", label: zh ? "剪切" : "Cut" }, cp,
    { role: "paste", label: zh ? "粘贴" : "Paste" }, { type: "separator" }, sa);
  else if (p.selectionText?.trim()) out.push(cp, sa);
  if (p.linkURL && onCopyLink) { if (out.length) out.push({ type: "separator" });
    out.push({ id: "copy-link", label: zh ? "复制链接地址" : "Copy Link Address",
      click: () => onCopyLink(p.linkURL!) }); } return out; }
