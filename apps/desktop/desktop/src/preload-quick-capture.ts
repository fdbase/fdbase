/** Sandboxed preload script exclusively for Quick Capture (`fdb-app://shell/quick-capture.html`). */
import type * as T from "./ipc-types.js"; export const QUICK_CAPTURE_IPC_CHANNELS = Object.freeze({
  GET_CONTEXT: "fdbase:quick-capture:context", READ_CLIPBOARD: "fdbase:quick-capture:clipboard",
  SUBMIT: "fdbase:quick-capture:submit", HIDE: "fdbase:quick-capture:hide",
  EVENT_OPEN: "fdbase:event:quick-capture-open", EVENT_ASK_FRAME: "fdbase:event:quick-ask-frame",
  ASK_CONTEXT: "fdbase:quick-ask:context", ASK_STREAM: "fdbase:quick-ask:stream",
  ASK_SNAPSHOT: "fdbase:quick-ask:snapshot", ASK_CLARIFY: "fdbase:quick-ask:clarify",
  ASK_CLEAR: "fdbase:quick-ask:clear", ASK_EXPAND: "fdbase:quick-ask:expand", } as const);
const VALID_MODES = new Set<string>(["note", "agent", "task"]);
const IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/;
const MAX_IMAGE_DATA_URL_CHARS = 20 * 1024 * 1024;
function sanitizeSubmitInput(raw: unknown): T.QuickCaptureSubmitInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("[INVALID_INPUT] input");
  const o = raw as Record<string, unknown>, mode = o["mode"], text = o["text"];
  if (typeof mode !== "string" || !VALID_MODES.has(mode)) throw new Error("[INVALID_INPUT] mode");
  if (typeof text !== "string") throw new Error("[INVALID_INPUT] text");
  let imageDataUrl: string | undefined; if (typeof o["imageDataUrl"] === "string" && o["imageDataUrl"].trim()) {
    const t = o["imageDataUrl"].trim();
    if (t.length > MAX_IMAGE_DATA_URL_CHARS || !IMAGE_DATA_URL_RE.test(t))
      throw new Error("[INVALID_INPUT] imageDataUrl");
    imageDataUrl = t; }
  const includeImage = Boolean(o["includeImage"]) || Boolean(imageDataUrl);
  if (!text.trim() && !includeImage) throw new Error("[INVALID_INPUT] empty");
  const opt = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const title = opt(o["title"]), spaceSlug = opt(o["spaceSlug"]);
  return { mode: mode as T.QuickCaptureMode, text, ...(title ? { title } : {}), ...(spaceSlug ? { spaceSlug } : {}),
    ...(includeImage ? { includeImage: true } : {}), ...(imageDataUrl ? { imageDataUrl } : {}) }; }
export function createQuickCapturePreloadBridge(ipc: T.IpcRendererLike) {
  const C = QUICK_CAPTURE_IPC_CHANNELS, inv = <R>(c: string, ...a: unknown[]) => ipc.invoke(c, ...a) as Promise<R>;
  const on = <P>(ch: string, fn: (p: P) => void, k?: string) => { if (typeof fn !== "function") return () => {};
    const w = (_: unknown, p: unknown) => p && typeof p === "object" && (!k || Object.hasOwn(p, k)) && fn(p as P);
    ipc.on(ch, w); return () => ipc.removeListener(ch, w); };
  return Object.freeze({ getContext: () => inv<T.QuickCaptureContextIPC>(C.GET_CONTEXT),
    readClipboard: () => inv<T.QuickCaptureClipboardIPC>(C.READ_CLIPBOARD), hide: () => inv<boolean>(C.HIDE),
    submit: (i: T.QuickCaptureSubmitInput) => { try { return inv<T.QuickCaptureSubmitResult>(C.SUBMIT,
      sanitizeSubmitInput(i)); } catch (e) { return Promise.reject(e); } },
    captureAskContext: (o?: T.QuickAskContextOptionsIPC) => inv<T.QuickAskContextPreviewIPC>(C.ASK_CONTEXT, o),
    askStream: (i: T.QuickAskStreamInputIPC) => inv<T.QuickAskStreamResultIPC>(C.ASK_STREAM, i),
    getAskSnapshot: () => inv<T.QuickAskSnapshotIPC | null>(C.ASK_SNAPSHOT),
    clarifyAsk: (i: T.QuickAskClarifyInputIPC) => inv<T.QuickAskClarifyResultIPC>(C.ASK_CLARIFY, i),
    clearAsk: () => inv<{ ok: boolean }>(C.ASK_CLEAR), expandAsk: (r?: string) => inv<boolean>(C.ASK_EXPAND, r),
    onOpen: (fn: (ctx: T.QuickCaptureContextIPC) => void) => on(C.EVENT_OPEN, fn, "serverName"),
    onAskFrame: (fn: (ev: T.QuickAskFrameEventIPC) => void) => on(C.EVENT_ASK_FRAME, fn) }); }
export type FDBaseQuickCaptureBridge = ReturnType<typeof createQuickCapturePreloadBridge>;
export function exposeQuickCaptureBridge(cb: T.ContextBridgeLike, ipc: T.IpcRendererLike): FDBaseQuickCaptureBridge {
  const b = createQuickCapturePreloadBridge(ipc); cb.exposeInMainWorld("fdbaseQuickCapture", b); return b; }
if (typeof process !== "undefined" && Boolean(process.versions?.["electron"]) && typeof require === "function") {
  const e = require("electron") as { contextBridge: T.ContextBridgeLike; ipcRenderer: T.IpcRendererLike };
  exposeQuickCaptureBridge(e.contextBridge, e.ipcRenderer); }
