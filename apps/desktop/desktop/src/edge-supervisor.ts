/** Rust `fdbase-edge` Sidecar Supervisor (UDS/Named Pipe HTTP/1.1 + SSE replay + stdin token handshake). */
import { type ChildProcess, spawn } from "node:child_process"; import crypto from "node:crypto";
import fs from "node:fs"; import http from "node:http"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url"; import { defObj } from "./desktop-helpers.js";
import type * as T from "./ipc-types.js";
import type { EdgeEventMessage, EdgeHealthResponse, EdgeLogEntry, EdgeReadyAnnouncement,
  EdgeSupervisorOptions, EdgeUnexpectedExitInfo } from "./ipc-types.js";
import { isAllowedNavigation, isAllowedServerFeedUrl, normalizeUpdateFeedUrl } from "./security.js";
export type { EdgeEventMessage, EdgeHealthResponse, EdgeLogEntry, EdgeReadyAnnouncement,
  EdgeSupervisorOptions, EdgeUnexpectedExitInfo };
export const EDGE_PROTOCOL_VERSION = 1, DEFAULT_IPC_MAX_SOCKETS = 8, DEFAULT_AUDIO_LEVEL_THROTTLE_MS = 50;
export const DEFAULT_LOCAL_RUN_EVENT_BATCH_MS = 16, MAX_READY_LINE_BYTES = 64 * 1024;
export const MAX_IPC_RESPONSE_BYTES = 16 * 1024 * 1024, MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_RUN_EVENTS = 256, MAX_COALESCED_DELTA_CHARS = 65_536, MAX_STDERR_LINE_CHARS = 2_048;
const MAX_RECENT_LOG_ENTRIES = 50, MAX_SSE_BACKOFF_MS = 10_000, CRASH_WINDOW_MS = 60_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3_000, DEFAULT_READY_TIMEOUT_MS = 10_000, DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const enc = encodeURIComponent; type Timer = ReturnType<typeof setTimeout> | null;
export function resolveEdgeBinaryPath(overridePath?: string, opts?: { readonly isPackaged?: boolean }): string {
  const envBin = opts?.isPackaged ? undefined : (overridePath?.trim() || process.env["FDBASE_EDGE_BIN"]?.trim());
  if (envBin) return path.resolve(envBin);
  const exe = process.platform === "win32" ? "fdbase-edge.exe" : "fdbase-edge", candidates: string[] = [];
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resPath) { if (process.platform === "darwin") candidates.push(path.resolve(resPath, "..", "Helpers", exe));
    candidates.push(path.join(resPath, "bin", exe)); }
  const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  candidates.push(path.resolve(desktopRoot, "..", "edge", "target", "release", exe),
    path.resolve(desktopRoot, "..", "edge", "target", "debug", exe));
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0] ?? exe; }
export class EdgeIpcError extends Error { readonly statusCode: number; readonly errorCode: T.DesktopErrorCode;
  readonly rawDetail: string; constructor(statusCode: number, rawDetail: string, explicitCode?: string) {
    const valid = explicitCode && /^[A-Z0-9_]+$/.test(explicitCode);
    const errorCode = (valid ? explicitCode : statusCode === 404 ? "SERVER_NOT_FOUND" : `HTTP_${statusCode}`) as
      T.DesktopErrorCode; super(`[${errorCode}] ${rawDetail}`);
    this.name = "EdgeIpcError"; this.statusCode = statusCode; this.errorCode = errorCode; this.rawDetail = rawDetail; }
}
export class EdgeSupervisor { private readonly o: EdgeSupervisorOptions; private child: ChildProcess | null = null;
  private ipcToken: string | null = null; private socketPath: string | null = null;
  private healthInfo: EdgeHealthResponse | null = null; private ipcAgent: http.Agent | null = null;
  private sseReq: http.ClientRequest | null = null; private sseTmr: Timer = null;
  private sseReconnectAttempt = 0; private lastEventSeq = 0; private rstTmr: Timer = null;
  private crashTimestamps: number[] = []; private stopping = false;
  private shutdownPromise: Promise<void> | null = null; private exitPromise: Promise<number | null> | null = null;
  private readonly recentLogs: EdgeLogEntry[] = []; private readonly evLsn = new Set<(ev: EdgeEventMessage) => void>();
  private readonly audLsn = new Set<(frame: T.RecordingLevelFrame) => void>();
  private readonly runLsn = new Set<(ev: T.LocalRunEvent) => void>();
  private exhausted = false; private startPromise: Promise<EdgeHealthResponse> | null = null;
  private lastAudioLevelEmitAt = 0; private pendingAudioLevel: T.RecordingLevelFrame | null = null;
  private audTmr: Timer = null; private runEvs: T.LocalRunEvent[] = []; private runTmr: Timer = null;
  private readonly onProcessExit = (): void => { if (this.child?.exitCode === null) {
      try { this.child.kill("SIGTERM"); } catch { /* ignore */ } } };
  constructor(opts: EdgeSupervisorOptions) { this.o = opts; this.ipcAgent = this.createIpcAgent(); }
  private createIpcAgent(): http.Agent {
    const maxSockets = Math.max(1, this.o.ipcMaxSockets ?? DEFAULT_IPC_MAX_SOCKETS);
    return new http.Agent({ keepAlive: true, maxSockets, keepAliveMsecs: 30_000 }); }
  private ensureIpcAgent = () => (this.ipcAgent ??= this.createIpcAgent());
  private destroyIpcAgent(): void { if (!this.ipcAgent) return; try { this.ipcAgent.destroy(); } catch { /* ignore */ }
    this.ipcAgent = null; } getIpcAgent(): http.Agent { return this.ensureIpcAgent(); }
  get pid() { return this.child?.pid; } get endpoint() { return this.socketPath; }
  get isRunning() { return Boolean(this.child && this.child.exitCode === null && !this.stopping); }
  get isStarting() { return Boolean(this.startPromise && !this.healthInfo); }
  get isCrashedExhausted() { return this.exhausted; } get statusKind(): T.SidecarStatusKind {
    return this.exhausted ? "crashed_exhausted" : this.isRunning && this.healthInfo ? "running"
      : this.startPromise || this.rstTmr ? "starting" : "stopped"; }
  get dataDir() { return this.o.dataDir; } get sidecarVersion() { return this.healthInfo?.sidecar_version; }
  getLastEventSeq() { return this.lastEventSeq; }
  getRecentLogs(): readonly EdgeLogEntry[] { return [...this.recentLogs]; }
  private sub<V>(set: Set<(v: V) => void>, fn: (v: V) => void) { set.add(fn); return () => set.delete(fn); }
  onEvent(fn: (ev: EdgeEventMessage) => void) { return this.sub(this.evLsn, fn); }
  onAudioLevel = (fn: (f: T.RecordingLevelFrame) => void) => this.sub(this.audLsn, fn);
  onLocalRunEvent = (fn: (ev: T.LocalRunEvent) => void) => this.sub(this.runLsn, fn);
  private recordLog(level: EdgeLogEntry["level"], raw: string): void {
    const clean = (this.ipcToken ? raw.replaceAll(this.ipcToken, "[REDACTED]") : raw).trim(); if (!clean) return;
    const message = clean.length > MAX_STDERR_LINE_CHARS ? `${clean.slice(0, MAX_STDERR_LINE_CHARS)}…` : clean;
    this.recentLogs.push({ timestamp: new Date().toISOString(), level, category: "edge", message });
    if (this.recentLogs.length > MAX_RECENT_LOG_ENTRIES) {
      this.recentLogs.splice(0, this.recentLogs.length - MAX_RECENT_LOG_ENTRIES); }
    this.o.logger?.[level](`[fdbase-edge] ${message}`); }
  private clearChildRefs(): void { this.child = this.ipcToken = this.socketPath = this.healthInfo = this.exitPromise =
    null; this.lastEventSeq = 0; }
  async start(): Promise<EdgeHealthResponse> { if (this.isRunning && this.healthInfo) return this.healthInfo;
    if (this.startPromise) return this.startPromise;
    const p = this.performStart().finally(() => { if (this.startPromise === p) this.startPromise = null; });
    return (this.startPromise = p); } async restartManual(): Promise<EdgeHealthResponse> {
    this.crashTimestamps = []; this.exhausted = false;
    if (this.rstTmr) { clearTimeout(this.rstTmr); this.rstTmr = null; }
    await this.shutdown(); return this.start(); } private async performStart(): Promise<EdgeHealthResponse> {
    if (this.rstTmr) { clearTimeout(this.rstTmr); this.rstTmr = null; }
    const binPath = resolveEdgeBinaryPath(this.o.binaryPath, { isPackaged: this.o.isPackaged });
    if (!fs.existsSync(binPath)) throw new Error(`fdbase-edge binary not found at "${binPath}"`);
    fs.mkdirSync(this.o.dataDir, { recursive: true, mode: 0o700 });
    this.stopping = false; this.shutdownPromise = null; this.lastEventSeq = 0;
    const token = crypto.randomBytes(32).toString("hex"); this.ipcToken = token; const args = [
      "--data-dir", this.o.dataDir, ...(this.o.fileCacheDir ? ["--file-cache-dir", this.o.fileCacheDir] : []),
      ...(this.o.ipcPath ? ["--ipc-path", this.o.ipcPath] : []),
      ...(this.o.passParentPid !== false ? ["--parent-pid", String(process.pid)] : []),
      ...(this.o.fileKeystore ? ["--file-keystore"] : [])];
    const child = spawn(binPath, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); this.child = child;
    process.removeListener("exit", this.onProcessExit); process.once("exit", this.onProcessExit);
    let readyCompleted = false; this.exitPromise = new Promise<number | null>((resolve) => {
      child.once("exit", (code, sig) => { process.removeListener("exit", this.onProcessExit);
        const unexpected = !this.stopping && readyCompleted && this.child === child;
        if (!this.stopping) this.cleanupSse(); if (unexpected) { this.destroyIpcAgent(); this.clearChildRefs();
          this.recordLog("warn", `exited unexpectedly (code=${code}, sig=${sig})`); try {
            this.o.onUnexpectedExit?.({ code, signal: sig, recentLogs: this.getRecentLogs() });
          } catch { /* ignore */ } this.scheduleCrashRestart(); } resolve(code); }); });
    child.stderr?.setEncoding("utf8"); child.stderr?.on("data", (c: string) => { for (const line of c.split(/\r?\n/)) {
        if (line.trim()) this.recordLog("info", line.replaceAll(token, "[REDACTED]")); } });
    if (!child.stdin || !child.stdout) { await this.forceKill();
      throw new Error("fdbase-edge spawned without stdin/stdout pipes"); } child.stdin.on("error", () => {});
    const hs = JSON.stringify({ token, app_version: this.o.appVersion, protocol_version: EDGE_PROTOCOL_VERSION });
    child.stdin.write(`${hs}\n`, "utf8");
    try { const readyTimeoutMs = this.o.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
      const ready = await this.waitForReadyLine(child, readyTimeoutMs); this.socketPath = ready.ipc;
      if (ready.protocol_version !== EDGE_PROTOCOL_VERSION) { throw new Error(
          `fdbase-edge protocol mismatch: sidecar=${ready.protocol_version}, expected=${EDGE_PROTOCOL_VERSION}`); }
      const health = await this.waitForHealth(readyTimeoutMs); this.healthInfo = health;
      const strict = this.o.strictVersionCheck ?? process.env["FDBASE_EDGE_ALLOW_VERSION_SKEW"] !== "1";
      if (strict && health.sidecar_version !== this.o.appVersion) {
        throw new Error(`fdbase-edge version mismatch: sidecar=${health.sidecar_version}, app=${this.o.appVersion}`);
      } if (health.app_version !== this.o.appVersion) {
        throw new Error(`fdbase-edge handshake app_version mismatch: got=${health.app_version}`); }
      readyCompleted = true; this.exhausted = false;
      this.connectSse(); return health; } catch (err) { await this.shutdown(); throw err; } }
  private scheduleCrashRestart(): void {
    if (!this.o.autoRestartOnCrash || this.stopping || this.rstTmr) return; const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter((t) => now - t < CRASH_WINDOW_MS);
    const maxRestarts = Math.max(0, this.o.maxCrashRestarts ?? 5); if (this.crashTimestamps.length >= maxRestarts) {
      this.exhausted = true;
      this.recordLog("error", `crash restart budget exhausted (${maxRestarts} in ${CRASH_WINDOW_MS}ms)`);
      try { this.o.onCrashExhausted?.({ code: null, signal: null, recentLogs: this.getRecentLogs() }); }
      catch { /* ignore */ } return; }
    this.crashTimestamps.push(now); const baseMs = Math.max(25, this.o.crashBackoffBaseMs ?? 500);
    const delayMs = Math.min(baseMs * (2 ** (this.crashTimestamps.length - 1)), 15_000);
    this.rstTmr = setTimeout(() => { this.rstTmr = null; if (this.stopping) return;
      void this.start().then(() => this.o.onRestarted?.()).catch((err) => {
        this.recordLog("error", `crash restart failed: ${err instanceof Error ? err.message : String(err)}`);
        this.scheduleCrashRestart(); }); }, delayMs); this.rstTmr.unref(); }
  private waitForReadyLine(child: ChildProcess, timeoutMs: number): Promise<EdgeReadyAnnouncement> {
    return new Promise((resolve, reject) => { let buf = "", settled = false; const timer = setTimeout(
        () => done(new Error(`Timed out waiting ${timeoutMs}ms for fdbase-edge ready`)), timeoutMs);
      const done = (err?: Error, val?: EdgeReadyAnnouncement) => { if (settled) return; settled = true;
        clearTimeout(timer); child.stdout?.removeListener("data", onData); child.removeListener("error", onErr);
        child.removeListener("exit", onExit); if (err) reject(err); else if (val) resolve(val); };
      const onErr = (e: Error) => done(e); const onExit = (c: number | null, s: NodeJS.Signals | null) =>
        done(new Error(`fdbase-edge exited before ready (code=${c}, sig=${s})`));
      const onData = (chunk: Buffer | string) => { buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const nl = buf.indexOf("\n"), checkStr = nl < 0 ? buf : buf.slice(0, nl).trim();
        if (Buffer.byteLength(checkStr, "utf8") > MAX_READY_LINE_BYTES) {
          return done(new Error("fdbase-edge ready line exceeded 64KiB limit")); }
        if (nl < 0) return; try { const parsed = JSON.parse(checkStr) as Partial<EdgeReadyAnnouncement>;
          if (parsed.ready === true && typeof parsed.ipc === "string" && parsed.ipc) {
            done(undefined, parsed as EdgeReadyAnnouncement);
          } else done(new Error(`Unexpected fdbase-edge ready payload: ${checkStr.slice(0, 256)}`));
        } catch (e) { done(new Error(`Invalid ready JSON: ${e instanceof Error ? e.message : String(e)}`)); } };
      child.stdout?.on("data", onData); child.once("error", onErr); child.once("exit", onExit); }); }
  private async waitForHealth(timeoutMs: number): Promise<EdgeHealthResponse> { const deadline = Date.now() + timeoutMs;
    let lastErr: unknown; while (Date.now() < deadline) {
      if (this.child?.exitCode !== null && this.child?.exitCode !== undefined) {
        throw new Error(`fdbase-edge exited prematurely (${this.child.exitCode})`); }
      try { return await this.requestJson<EdgeHealthResponse>("GET", "/health", undefined, false); }
      catch (err) { lastErr = err; await new Promise((r) => setTimeout(r, 35)); } }
    throw new Error(`fdbase-edge /health unreachable: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  } requestJson<R>(
    method: string, urlPath: string, body?: unknown, authenticated = true, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<R> { const sock = this.socketPath;
    if (!sock) return Promise.reject(new Error("[EDGE_UNAVAILABLE] IPC socket not initialized"));
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const headers: Record<string, string | number> = { Host: "localhost", Accept: "application/json" };
    if (authenticated) { if (!this.ipcToken) return Promise.reject(new Error("[EDGE_UNAVAILABLE] Missing IPC token"));
      headers["Authorization"] = `Bearer ${this.ipcToken}`; }
    if (payload) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = payload.byteLength; }
    const maxBytes = Math.max(1024, this.o.maxIpcResponseBytes ?? MAX_IPC_RESPONSE_BYTES);
    return new Promise<R>((resolve, reject) => { let settled = false;
      const fail = (err: Error) => { if (!settled) { settled = true; reject(err); } };
      const req = http.request({ agent: this.ensureIpcAgent(), socketPath: sock, path: urlPath, method, headers },
        (res) => { const chunks: Buffer[] = []; let total = 0;
        res.on("data", (c: Buffer | string) => { if (settled) return;
          const b = typeof c === "string" ? Buffer.from(c) : c; if ((total += b.byteLength) > maxBytes) {
            fail(new Error(`[IPC_RESPONSE_TOO_LARGE] Edge IPC ${method} ${urlPath}`));
            res.destroy(); req.destroy(); return; } chunks.push(b); }); res.on("error", fail);
        res.on("end", () => { if (settled) return; settled = true;
          const status = res.statusCode ?? 500, text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = {};
          if (text.trim()) { try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; } }
          if (status >= 200 && status < 300) resolve(parsed as R); else {
            const p = parsed as { code?: string; error?: string; message?: string };
            reject(new EdgeIpcError(status, p.error || p.message || `Edge IPC ${method} ${urlPath} failed (${status})`,
              p.code)); } }); });
      req.setTimeout(timeoutMs, () => { fail(new Error(`[TIMEOUT] Edge IPC ${method} ${urlPath}`)); req.destroy(); });
      req.on("error", fail); if (payload) req.write(payload); req.end(); }); }
  private connectSse(): void { this.cleanupSse(); if (this.stopping || !this.socketPath || !this.ipcToken) return;
    const maxSseBuf = Math.max(4096, this.o.maxSseBufferBytes ?? MAX_SSE_BUFFER_BYTES);
    const afterSeq = this.lastEventSeq, ssePath = afterSeq > 0 ? `/v1/events?after_seq=${afterSeq}` : "/v1/events";
    const headers = defObj({ Host: "localhost", Accept: "text/event-stream",
      Authorization: `Bearer ${this.ipcToken}`, "Last-Event-ID": afterSeq > 0 ? String(afterSeq) : undefined,
    }) as Record<string, string>;
    const req = http.request({ agent: false, socketPath: this.socketPath, path: ssePath, method: "GET", headers },
      (res) => { if ((res.statusCode ?? 500) !== 200) { res.resume(); this.schedSse(); return; }
      this.sseReconnectAttempt = 0; let buf = ""; res.setEncoding("utf8"); res.on("data", (chunk: string) => {
        buf += chunk.includes("\r") ? chunk.replace(/\r\n/g, "\n") : chunk; if (buf.length > maxSseBuf) {
          this.recordLog("warn", `SSE buffer exceeded ${maxSseBuf} bytes; resetting stream`);
          buf = ""; this.schedSse(); req.destroy(); return; }
        for (let idx = buf.indexOf("\n\n"); idx >= 0; idx = buf.indexOf("\n\n")) {
          this.handleSseBlock(buf.slice(0, idx)); buf = buf.slice(idx + 2); } });
      res.on("end", () => this.schedSse()); res.on("error", () => this.schedSse()); });
    req.on("error", () => this.schedSse()); req.end(); this.sseReq = req; }
  dispatchEdgeEvent(ev: EdgeEventMessage): void {
    if (typeof ev.eventSeq === "number" && Number.isFinite(ev.eventSeq) && ev.eventSeq > this.lastEventSeq) {
      this.lastEventSeq = ev.eventSeq; } for (const fn of this.evLsn) fn(ev);
    if (ev.kind === "audio_level" && ev.payload && typeof ev.payload === "object") {
      this.enqueueAudioLevel(ev.payload as T.RecordingLevelFrame);
    } else if (ev.kind === "local_run_event" && ev.payload && typeof ev.payload === "object") {
      this.enqueueLocalRunEvent(ev.payload as T.LocalRunEvent); } }
  private enqueueAudioLevel(frame: T.RecordingLevelFrame): void { if (this.audLsn.size === 0) return;
    const intervalMs = this.o.audioLevelThrottleMs ?? DEFAULT_AUDIO_LEVEL_THROTTLE_MS;
    const elapsed = Date.now() - this.lastAudioLevelEmitAt;
    if (intervalMs <= 0 || (elapsed >= intervalMs && !this.audTmr)) { this.lastAudioLevelEmitAt = Date.now();
      for (const fn of this.audLsn) fn(frame); return; }
    this.pendingAudioLevel = frame; if (!this.audTmr) { this.audTmr = setTimeout(() => {
        this.audTmr = null; const latest = this.pendingAudioLevel; this.pendingAudioLevel = null;
        if (latest) { this.lastAudioLevelEmitAt = Date.now(); for (const fn of this.audLsn) fn(latest); }
      }, Math.max(1, intervalMs - elapsed)); this.audTmr.unref(); } }
  private isCoalescableRunDelta(ev: T.LocalRunEvent): boolean { const k = (ev.kind ?? ev.type ?? "").toLowerCase();
    const isDelta = ["delta", "text_delta", "output_delta", "stdout", "assistant_delta"].includes(k) ||
      (!k && typeof ev.delta === "string");
    return isDelta && (typeof ev.delta === "string" || typeof ev.text === "string" || typeof ev.content === "string"); }
  private enqueueLocalRunEvent(ev: T.LocalRunEvent): void { if (this.runLsn.size === 0) return;
    const batchMs = this.o.localRunEventBatchMs ?? DEFAULT_LOCAL_RUN_EVENT_BATCH_MS;
    if (batchMs <= 0 || !this.isCoalescableRunDelta(ev)) { this.flushRuns();
      for (const fn of this.runLsn) fn(ev); return; } const last = this.runEvs[this.runEvs.length - 1];
    if (last && last.runId === ev.runId && last.kind === ev.kind && last.type === ev.type) {
      const cat = (a?: string, b?: string) => (typeof a === "string" || typeof b === "string" ? `${a ?? ""}${b ?? ""}`
        : undefined); const merged: T.LocalRunEvent = { ...last, ...defObj({ seq: ev.seq, timestamp: ev.timestamp,
        delta: cat(last.delta, ev.delta), text: cat(last.text, ev.text), content: cat(last.content, ev.content) }) };
      this.runEvs[this.runEvs.length - 1] = merged;
      if ((merged.delta?.length ?? 0) + (merged.text?.length ?? 0) + (merged.content?.length ?? 0) >=
          MAX_COALESCED_DELTA_CHARS) return this.flushRuns(); } else { this.runEvs.push(ev);
      if (this.runEvs.length >= MAX_PENDING_RUN_EVENTS) return this.flushRuns(); }
    if (!this.runTmr) { this.runTmr = setTimeout(() => { this.runTmr = null; this.flushRuns(); }, batchMs);
      this.runTmr.unref(); } } private flushRuns(): void {
    if (this.runTmr) { clearTimeout(this.runTmr); this.runTmr = null; }
    if (!this.runEvs.length) return; const batch = this.runEvs;
    this.runEvs = []; for (const ev of batch) for (const fn of this.runLsn) fn(ev); }
  private handleSseBlock(block: string): void { let sseId = 0; const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) { if (line.startsWith("id:")) {
        const parsedId = Number(line.slice(3).trim()); if (Number.isInteger(parsedId) && parsedId > 0) sseId = parsedId;
      } else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart()); }
    if (!dataLines.length) return; try { const parsed = JSON.parse(dataLines.join("\n")) as EdgeEventMessage;
      const seq = sseId > 0 ? sseId : parsed.eventSeq;
      this.dispatchEdgeEvent(seq && seq > 0 ? { ...parsed, eventSeq: seq } : parsed); } catch { /* keepalive */ } }
  private schedSse(): void { if (this.stopping || !this.isRunning || this.sseTmr) return;
    const baseMs = Math.max(10, this.o.sseReconnectBaseMs ?? 500);
    const delayMs = Math.min(baseMs * (2 ** Math.min(this.sseReconnectAttempt++, 5)), MAX_SSE_BACKOFF_MS);
    this.sseTmr = setTimeout(() => { this.sseTmr = null; this.connectSse(); }, delayMs);
    this.sseTmr.unref(); } private cleanupSse(): void {
    for (const t of [this.sseTmr, this.audTmr, this.runTmr]) if (t) clearTimeout(t);
    this.sseTmr = this.audTmr = this.runTmr = null; this.pendingAudioLevel = null; this.runEvs = [];
    if (this.sseReq) { try { this.sseReq.destroy(); } catch { /* ignore */ } this.sseReq = null; } }
  shutdown(): Promise<void> { if (this.shutdownPromise) return this.shutdownPromise;
    this.stopping = true; if (this.rstTmr) { clearTimeout(this.rstTmr); this.rstTmr = null; }
    return (this.shutdownPromise = this.performShutdown().finally(() => { this.shutdownPromise = null; })); }
  private async performShutdown(): Promise<void> { const [child, exitWait] = [this.child, this.exitPromise];
    if (!child) { this.cleanupSse(); this.destroyIpcAgent(); return; }
    if (child.exitCode === null && this.socketPath && this.ipcToken) {
      await this.requestJson("POST", "/v1/shutdown", undefined, true, 1_000).catch(() => {}); }
    this.destroyIpcAgent(); try { child.stdin?.end(); } catch { /* ignore */ }
    if (child.exitCode === null && exitWait) { let timer: Timer = null;
      const exited = await Promise.race([exitWait.then(() => true), new Promise<boolean>((r) => {
          timer = setTimeout(() => r(false), this.o.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
          timer.unref(); })]); if (timer) clearTimeout(timer); if (!exited) await this.forceKill(); }
    process.removeListener("exit", this.onProcessExit); this.cleanupSse(); this.clearChildRefs(); }
  private async forceKill(): Promise<void> { const child = this.child;
    if (!child || child.exitCode !== null) return; try { child.kill("SIGTERM"); } catch { /* ignore */ }
    let timer: Timer = null; await Promise.race([this.exitPromise ?? Promise.resolve(null),
      new Promise<void>((r) => { timer = setTimeout(r, 500); timer.unref(); })]); if (timer) clearTimeout(timer);
    if (child.exitCode === null) { try { child.kill("SIGKILL"); } catch { /* ignore */ } } }
  private g = <R>(p: string) => this.requestJson<R>("GET", p);
  private d = <R>(p: string) => this.requestJson<R>("DELETE", p);
  private p = <R>(p: string, b?: unknown, t?: number) => this.requestJson<R>("POST", p, b, true, t);
  private sid = (p: string, s?: string) => (s ? `${p}?serverId=${enc(s)}` : p);
  private pto = (t?: number) => Math.max(5_000, (t ?? 5_000) + 2_000);
  private sp = (s: string, id?: string) => `/v1/audio/spool/${enc(s)}${id ? `/${enc(id)}` : ""}`;
  private wf = (s = "") => `/v1/watch/folders${s}`; private dg = (s: string) => `/v1/diagnostics/${s}`;
  private sv = (s = "") => `/v1/servers${s}`; private nd = (s: string) => `/v1/node/${s}`;
  getHealth = () => this.requestJson<EdgeHealthResponse>("GET", "/health", undefined, false);
  listServers = () => this.g<{ servers: unknown[] }>(this.sv());
  addServer = (r: T.EdgeAddServerReq) => this.p<unknown>(this.sv(), r);
  deleteServer = (id: string) => this.d<T.EdgeDelRes>(this.sv(`/${enc(id)}`));
  resolveServerUiRoute = (id: string, kind: "meetings" | "agent" | "task", cookieHeader?: string) =>
    this.p<T.EdgeResolvedUiRoute>(this.sv(`/${enc(id)}/ui-route`), defObj({ kind, cookieHeader }));
  inspectCert = (url: string, timeoutMs = 5_000) =>
    this.p<T.ServerCertInspectionResult>(this.sv("/inspect-cert"), { url, timeoutMs });
  submitQuickCapture = (i: T.EdgeQuickCaptureInput) =>
    this.p<T.EdgeQuickCaptureResult>("/v1/quick-capture/submit", i, 20_000);
  quickAsk = <R>(op: string, b?: unknown, t = 20_000) => this.p<R>(`/v1/desktop/quick-ask/${op}`, b ?? {}, t);
  getAskSnap = (s: string) => this.g<T.QuickAskSnapshotIPC>(`/v1/desktop/quick-ask/snapshot?serverId=${enc(s)}`);
  getDesktopSnapshot = (s?: string) => this.g<T.EdgeDesktopSnapshot>(this.sid("/v1/desktop/snapshot", s));
  dropIngestFiles = (i: T.EdgeDesktopDropIngestReq) =>
    this.p<T.DesktopDropIngestResult>("/v1/desktop/drop-ingest", i, 300_000);
  getFileCacheStats = (m?: number) =>
    this.g<T.FileCacheStats>(typeof m === "number" ? `/v1/file-cache/stats?maxBytes=${m}` : "/v1/file-cache/stats");
  clearFileCache = () => this.p<T.EdgeClearCacheRes>("/v1/file-cache/clear");
  downloadCachedFile = (i: T.EdgeDownloadCachedFileInput) =>
    this.p<T.CacheOpenFileResult>("/v1/file-cache/download", i, 65_000);
  probeServer = (r: T.EdgeProbeServerReq) => this.p<T.ServerProbeResult>(this.sv("/probe"), r, this.pto(r.timeoutMs));
  previewPairCode = (r: T.EdgePreviewPairReq) =>
    this.p<T.EdgePreviewPairRes>(this.sv("/preview-pair"), r, this.pto(r.timeoutMs));
  discoverLanServers = (t = 1_200) => this.g<{ services: unknown[] }>(this.sv(`/discover-lan?timeoutMs=${t}`));
  getNodeStatus = (s?: string) => this.g<T.EdgeNodeStatusRes>(this.sid(this.nd("status"), s));
  bindNode = (r: T.EdgeBindNodeReq) => this.p<T.NodeBindingStatus>(this.nd("bind"), r);
  getNodeBinding = (s?: string) => this.g<T.NodeBindingStatus>(this.sid(this.nd("binding"), s));
  setNodeEnabled = (enabled: boolean, serverId?: string) =>
    this.p<T.EdgeNodeEnabledRes>(this.nd("enabled"), defObj({ enabled, serverId }));
  getLocalCapabilities = (s?: string) => this.g<T.EdgeCapsGetRes>(this.sid(this.nd("capabilities"), s));
  setLocalCapabilities = (c: T.LocalCapabilities, serverId?: string) =>
    this.p<T.EdgeCapsSetRes>(this.nd("capabilities"), serverId ? { serverId, ...c } : c);
  getAllowedRoots = (s?: string) => this.g<T.EdgeRootsRes>(this.sid(this.nd("allowed-roots"), s));
  setAllowedRoots = (allowedRoots: readonly string[], serverId?: string) =>
    this.p<T.EdgeRootsSetRes>(this.nd("allowed-roots"), defObj({ serverId, allowedRoots }));
  discoverLocalIntelligence = (o?: { forceRefresh?: boolean }) =>
    this.p<T.LocalIntelligenceDiscoveryResult>(this.nd("discover"), o?.forceRefresh ? { forceRefresh: true } :
      undefined);
  listWatchFolders = () => this.g<{ folders: T.WatchFolderConfig[] }>(this.wf());
  addWatchFolder = (i: T.EdgeAddWatchFolderReq) => this.p<T.WatchFolderConfig>(this.wf(), i);
  deleteWatchFolder = (id: string) => this.d<T.EdgeDelRes>(this.wf(`/${enc(id)}`));
  syncWatchFolder = (id: string) => this.p<T.WatchFolderSyncResult>(this.wf(`/${enc(id)}/sync`));
  toggleWatchFolder = (id: string, enabled: boolean) =>
    this.p<T.WatchFolderConfig>(this.wf(`/${enc(id)}/toggle`), { enabled });
  getTencentMeetingWatchPreset = () => this.g<T.WatchFolderPreset>("/v1/watch/presets/tencent-meeting");
  getCompanionStatus = (s?: string) => this.g<T.CompanionStatus>(this.sid("/v1/companion/status", s));
  syncCompanion = (i?: T.CompanionSyncInput) => this.p<T.CompanionSyncResult>("/v1/companion/sync", i ?? {});
  unsyncCompanion = (t?: readonly string[]) =>
    this.p<T.CompanionSyncResult>("/v1/companion/unsync", t ? { targets: t } : {});
  startLocalRun = (i: T.LocalRunStartInput) => this.p<T.LocalRunStartResult>("/v1/runs/start", i);
  steerLocalRun = (id: string, prompt: string, mode = "steer", serverId?: string) =>
    this.p<T.EdgeOkRes>(`/v1/runs/${enc(id)}/steer`, defObj({ prompt, mode, serverId }));
  cancelLocalRun = (id: string, reason?: string, serverId?: string) =>
    this.p<T.EdgeRunCancelRes>(`/v1/runs/${enc(id)}/cancel`, defObj({ reason, serverId }));
  respondLocalPermission = (i: T.LocalPermissionResponseInput, serverId?: string) =>
    this.p<T.EdgeOkRes>(`/v1/runs/${enc(i.runId)}/permission`, serverId ? { ...i, serverId } : i);
  listAudioDevices = () => this.g<{ devices: T.AudioDeviceInfo[] }>("/v1/audio/devices");
  getAudioStatus = () => this.g<T.NativeRecordingStatus>("/v1/audio/status");
  listMeetingSessions = () => this.g<T.EdgeMeetingSessionsRes>("/v1/audio/meeting-sessions");
  startNativeRecording = (serverId: string, i: T.NativeRecordingStartInput) => this.p<T.NativeRecordingStatus>(
    "/v1/audio/start", defObj({ serverId, title: i.title || undefined, spaceSlug: i.spaceSlug || undefined,
      deviceName: i.deviceName || undefined, captureMode: i.captureMode ?? "mic", encodeFlac: Boolean(i.encodeFlac),
      enableCrossMeetingVoiceprint: false, consentMode: i.consentMode ?? "explicit_banner",
      targetProcessBundleId: i.targetProcessBundleId || undefined }));
  stopNativeRecording = () => this.p<T.NativeRecordingStopResult>("/v1/audio/stop");
  listSpooledAudio = (s: string) => this.g<{ entries: T.SpooledAudioEntry[] }>(this.sp(s));
  chunkSpooledAudio = (s: string, id: string, o?: T.EdgeChunkOpts) =>
    this.p<{ segments: T.AudioSegmentChunk[] }>(`${this.sp(s, id)}/segments`, o ?? {});
  retrySpooledAudio = (s: string, id: string, o?: T.EdgeRetryOpts) =>
    this.p<T.EdgeRetrySpooledAudioResult>(`${this.sp(s, id)}/retry`, o ?? {}, 300_000);
  deleteSpooledAudio = (s: string, id: string) => this.d<T.EdgeDelRes>(this.sp(s, id));
  getDiagnosticsPreferences = () => this.g<T.DiagnosticsPreferencesIPC>(this.dg("preferences"));
  updateDiagnosticsPreferences = (p: T.DiagnosticsPreferencesPatchIPC) =>
    this.requestJson<T.DiagnosticsPreferencesIPC>("PATCH", this.dg("preferences"), p);
  resetDiagnosticsId = () => this.p<T.DiagnosticsPreferencesIPC>(this.dg("reset-id"));
  listPendingCrashes = () => this.g<{ crashes: T.PendingCrashReportIPC[] }>(this.dg("crashes/pending"));
  recordCrash = (i: T.RecordCrashInputIPC) => this.p<T.EdgeRecordCrashRes>(this.dg("crashes/record"), i);
  submitPendingCrash = (id: string, i?: T.SubmitCrashInputIPC) =>
    this.p<T.SubmitCrashResultIPC>(this.dg(`crashes/${enc(id)}/submit`), i ?? {});
  dismissPendingCrash = (id: string) => this.d<T.EdgeDismissCrashRes>(this.dg(`crashes/${enc(id)}`));
  submitFeedback = (i: T.FeedbackSubmitInputIPC) => this.p<T.FeedbackSubmitResultIPC>(this.dg("feedback"), i, 30_000);
  flushTelemetry = (counts?: Record<string, number>, force?: boolean) => this.p<T.EdgeFlushTelemetryRes>(
    this.dg("telemetry/flush"), counts || force ? { counts: counts ?? {}, force: Boolean(force) } : {});
  getHarnessRegistry = () => this.g<T.HarnessRegistrySnapshotIPC>("/v1/harness/registry");
  upsertHarnessAgent = (i: T.UpsertHarnessAgentInputIPC) =>
    this.p<T.AcpRegistryAgentIPC>("/v1/harness/registry/agents", i);
  removeHarnessAgent = (id: string) => this.d<T.EdgeDelRes>(`/v1/harness/registry/agents/${enc(id)}`);
  listTrustedFolders = () => this.g<{ folders: T.TrustedFolderEntryIPC[] }>("/v1/trust/folders");
  grantFolderTrust = (i: T.GrantFolderTrustInputIPC) => this.p<T.TrustedFolderEntryIPC>("/v1/trust/folders/grant", i);
  revokeFolderTrust = (p: string) =>
    this.p<{ revoked?: boolean; deleted?: boolean }>("/v1/trust/folders/revoke", { path: p });
  checkFolderTrust = (p: string, requiredLevel?: T.FolderTrustLevelIPC) =>
    this.p<T.FolderTrustCheckResultIPC>("/v1/trust/folders/check", defObj({ path: p, requiredLevel }));
  createWorktree = (i: T.WorktreeCreateInputIPC) => this.p<T.WorktreeThreadInfoIPC>("/v1/worktrees/create", i);
  listWorktrees = (repoRoot: string) =>
    this.g<{ worktrees: T.WorktreeThreadInfoIPC[] }>(`/v1/worktrees?repoRoot=${enc(repoRoot)}`);
  diffWorktree = (repoRoot: string, threadId: string) =>
    this.p<T.WorktreeDiffSummaryIPC>("/v1/worktrees/diff", { repoRoot, threadId });
  cleanupWorktree = (i: T.WorktreeCleanupInputIPC) => this.p<T.WorktreeCleanupResultIPC>("/v1/worktrees/cleanup", i);
  spawnPty = (i: T.PtySpawnInputIPC) => this.p<T.PtySessionInfoIPC>("/v1/pty/spawn", i);
  listPtySessions = () => this.g<{ sessions: T.PtySessionInfoIPC[] }>("/v1/pty/sessions");
  writePtyInput = (sessionId: string, text: string) =>
    this.p<T.EdgeOkRes>(`/v1/pty/${enc(sessionId)}/input`, { text });
  resizePty = (sessionId: string, cols: number, rows: number) =>
    this.p<T.EdgeOkRes>(`/v1/pty/${enc(sessionId)}/resize`, { cols, rows });
  closePty = (sessionId: string) => this.d<T.EdgeDelRes>(`/v1/pty/${enc(sessionId)}`);
  listShimSessions = () => this.g<{ sessions: T.ShimSessionInfoIPC[] }>("/v1/shim/sessions");
  resolveShimHitl = (sessionId: string, requestId: string, decision: T.ShimHitlDecisionIPC) =>
    this.p<T.EdgeOkRes>(`/v1/shim/${enc(sessionId)}/hitl/resolve`, { requestId, decision });
  signalShimSession = (sessionId: string, signal: T.ShimSignalIPC) =>
    this.p<T.EdgeOkRes>(`/v1/shim/${enc(sessionId)}/signal`, { signal });
  getFallbackStatus = () => this.g<T.FallbackStatusIPC>("/v1/fallback/status");
  setFallbackProfiles = (profiles: readonly T.FallbackProfileIPC[]) =>
    this.p<T.FallbackStatusIPC>("/v1/fallback/profiles", { profiles });
  clearFallbackHealth = (profileId: string) =>
    this.p<T.EdgeOkRes>("/v1/fallback/clear-health", { profileId });
  getUsageLimits = () => this.g<T.UsageLimitsResponseIPC>("/v1/usage/limits");
  recordUsage = (input: T.UsageRecordInputIPC) => this.p<T.EdgeOkRes>("/v1/usage/record", input);
  listSshNodes = () => this.g<{ nodes: T.SshNodeTargetIPC[] }>("/v1/ssh/nodes");
  upsertSshNode = (target: T.SshNodeTargetIPC) => this.p<T.SshNodeTargetIPC>("/v1/ssh/nodes", target);
  removeSshNode = (id: string) => this.d<T.EdgeDelRes>(`/v1/ssh/nodes/${enc(id)}`);
  probeSshNode = (id: string) => this.p<T.SshNodeProbeResultIPC>(`/v1/ssh/nodes/${enc(id)}/probe`);
  getVoiceDictationStatus = () => this.g<T.VoiceDictationStatusIPC>("/v1/voice/dictation/status");
  dispatchVoiceDictation = (input: T.VoiceDictationDispatchInputIPC) =>
    this.p<T.VoiceDictationDispatchResultIPC>("/v1/voice/dictation/dispatch", input); }
const FALLBACK_HOME_RE = new RegExp("(?:/" + "Users|/home)/[^/\\s\"'<>`:]+/", "g");
const FALLBACK_WIN_HOME_RE = new RegExp("[A-Za-z]:\\\\\\\\" + "Users\\\\\\\\[^\\\\\\\\\\s\"'<>`:]+\\\\\\\\", "g");
const TOKEN_REDACT_RE =
  /\b(?:fdb(?:node)?_[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g;
const isPend = (f: string) => f.startsWith("pending-") && f.endsWith(".json");
export const sanitizeFallbackText = (s: string): string =>
  s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]").replace(TOKEN_REDACT_RE, "[REDACTED_TOKEN]")
    .replace(FALLBACK_HOME_RE, "<HOME>/").replace(FALLBACK_WIN_HOME_RE, "<HOME>/");
export function recordFallbackCrashFile(dir: string, ver: string, i: T.RecordCrashInputIPC): T.PendingCrashReportIPC {
  const crashId = crypto.randomUUID(), s = sanitizeFallbackText;
  const msg = s(String(i.message || "unexpected desktop error")).slice(0, 4096);
  const stackTrace = i.stackTrace ? s(String(i.stackTrace)).slice(0, 65_536) : undefined;
  const fp = crypto.createHash("sha256").update(`${i.source}\n${msg.split("\n")[0]}`).digest("hex").slice(0, 16);
  const metadata = i.metadata ? Object.fromEntries(Object.entries(i.metadata).slice(0, 16)
    .map(([k, v]) => [k, s(String(v)).slice(0, 512)])) : undefined;
  const rep = defObj({ crashId, fingerprint: fp, source: i.source || "electron_main", appVersion: ver,
    os: process.platform, arch: process.arch, message: msg, stackTrace, occurredAt: new Date().toISOString(),
    metadata }) as T.PendingCrashReportIPC;
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `pending-${crashId}.json`), JSON.stringify(rep, null, 2), { mode: 0o600 });
  } catch { /* ignore */ } return rep; }
export const readFallbackCrashFiles = (dir: string): T.PendingCrashReportIPC[] => !fs.existsSync(dir) ? []
  : fs.readdirSync(dir).filter(isPend).flatMap((f) => { const p = path.join(dir, f);
    try { return fs.lstatSync(p).isFile() ? [JSON.parse(fs.readFileSync(p, "utf8")) as T.PendingCrashReportIPC] : []; }
    catch { return []; } }).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
export async function drainFallbackCrashFiles(dir: string, edge: EdgeSupervisor): Promise<void> {
  if (typeof edge.recordCrash !== "function" || !fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir).filter(isPend)) { const p = path.join(dir, f);
    try { if (!fs.lstatSync(p).isFile()) continue;
      const r = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<T.PendingCrashReportIPC>;
      await edge.recordCrash(defObj({ source: r.source || "electron_main", message: r.message || "unexpected crash",
        stackTrace: r.stackTrace || undefined, appVersion: r.appVersion || undefined,
        metadata: r.metadata }) as T.RecordCrashInputIPC); fs.unlinkSync(p); } catch { /* retry */ } } }
export function writeOfflineFeedbackBundle(o: T.EdgeOfflineFeedbackInput): T.FeedbackSubmitResultIPC {
  const feedbackId = crypto.randomUUID(), inc = o.includeDiagnostics;
  const bundle = defObj({ bundleKind: "fdbase_offline_feedback_bundle", wireVersion: "v1",
    generatedAt: new Date().toISOString(), feedbackId, category: o.category, message: sanitizeFallbackText(o.message),
    contact: o.contact || undefined, includeDiagnostics: inc,
    diagnosticsSummary: inc ? { appVersion: o.appVersion, os: process.platform, arch: process.arch } : undefined,
    recentCrashes: inc ? readFallbackCrashFiles(o.crashDir).slice(0, 5) : undefined,
    logTail: inc ? o.logTail.map(sanitizeFallbackText) : undefined });
  fs.writeFileSync(o.exportPath, JSON.stringify(bundle, null, 2), { mode: 0o600 });
  return { ok: true, feedbackId, offlineExported: true, exportedPath: o.exportPath }; }
export function parseSemVer(raw: string): { major: number; minor: number; patch: number; pre: string[] } | null {
  const m = raw.trim().replace(/^v/i, "").split("+", 1)[0]?.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  return m ? { major: +m[1]!, minor: +m[2]!, patch: +m[3]!, pre: m[4] ? m[4].split(".") : [] } : null; }
export function compareSemVer(a: string, b: string): number | null { const [pa, pb] = [parseSemVer(a), parseSemVer(b)];
  if (!pa || !pb) return null;
  for (const [x, y] of [[pa.major, pb.major], [pa.minor, pb.minor], [pa.patch, pb.patch]] as const)
    if (x !== y) return x < y ? -1 : 1;
  if (!pa.pre.length || !pb.pre.length) return pa.pre.length === pb.pre.length ? 0 : pa.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) { const [sa, sb] = [pa.pre[i], pb.pre[i]];
    if (sa === undefined) return -1; if (sb === undefined) return 1; if (sa === sb) continue;
    const [na, nb] = [/^\d+$/.test(sa), /^\d+$/.test(sb)];
    return na && nb ? (Number(sa) < Number(sb) ? -1 : 1) : na !== nb ? (na ? -1 : 1) : sa < sb ? -1 : 1; } return 0; }
export const classifyVersionSkew = (v: string, min?: string, hard?: string): T.VersionSkewStatus =>
  hard && compareSemVer(v, hard) === -1 ? "hard_blocked"
    : min && compareSemVer(v, min) === -1 ? "soft_update_recommended" : "compatible";
export function hasBinOnHost(bin: string): boolean { const isWin = process.platform === "win32", home = os.homedir();
  const exts = isWin ? [".exe", ".cmd", ".bat", ""] : [""], extra = isWin ? []
    : ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".orbstack/bin"), path.join(home, ".local/bin")];
  for (const d of [...(process.env["PATH"] || "").split(path.delimiter), ...extra].filter(Boolean))
    for (const ext of exts)
      try { fs.accessSync(path.join(d, bin + ext), isWin ? fs.constants.F_OK : fs.constants.X_OK); return true; }
      catch { /* next */ } return false; }
const FDB_KEYS = ["status", "ok", "healthy", "version", "server_version", "api_version", "min_desktop_version",
  "protocol_version", "service"];
export async function probeFdbaseOrigin(opts: { url: string; fetchFn: typeof globalThis.fetch; desktopVersion: string;
  allowLoopbackHttp: boolean; timeoutMs?: number }): Promise<T.ServerProbeResult> {
  const { url, fetchFn, desktopVersion, allowLoopbackHttp } = opts, t0 = Date.now();
  const reqInit = { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000) };
  try { let res = await fetchFn(`${url}/api/v1/capabilities`, reqInit);
    if (!res.ok) res = await fetchFn(`${url}/api/v1/health`, reqInit);
    if (res.url && !isAllowedNavigation(res.url, url)) return { ok: false, reachable: false, healthy: false, url,
      latencyMs: Date.now() - t0, errorCode: "ORIGIN_MISMATCH", rawDetail: "redirect_origin_mismatch" };
    let parsed: unknown = null; try { parsed = await res.json(); } catch { parsed = null; }
    const isObj = Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
    const b = (isObj ? parsed : {}) as Record<string, unknown>;
    if (res.ok && (!isObj || !FDB_KEYS.some((k) => Object.hasOwn(b, k)))) {
      const m = "Target is not an FDBase server";
      return { ok: false, reachable: true, healthy: false, url, status: res.status, latencyMs: Date.now() - t0,
        code: "NOT_FDBASE", errorCode: "NOT_FDBASE", message: m, rawDetail: m }; }
    const str = (k: string) => (typeof b[k] === "string" ? b[k].trim() || undefined : undefined);
    const serverVersion = str("server_version") || str("version"), minDesktopVersion = str("min_desktop_version");
    const hardBlockBelow = str("hard_block_below"), fo = { allowLoopbackHttp };
    const rawFeed = normalizeUpdateFeedUrl(str("desktop_update_feed_url"), fo);
    const desktopUpdateFeedUrl = rawFeed && isAllowedServerFeedUrl(rawFeed, url, fo) ? rawFeed : undefined;
    const versionSkew = res.ok ? classifyVersionSkew(desktopVersion, minDesktopVersion, hardBlockBelow) : undefined;
    return defObj({ ok: res.ok, reachable: true, healthy: res.ok, url, status: res.status, latencyMs: Date.now() - t0,
      brandName: str("brand_name"), version: serverVersion, serverVersion, minDesktopVersion, hardBlockBelow,
      desktopUpdateFeedUrl, versionSkew, errorCode: !res.ok ? (`HTTP_${res.status}` as T.DesktopErrorCode) : undefined,
      rawDetail: !res.ok ? `HTTP ${res.status}` : undefined }) as T.ServerProbeResult;
  } catch (err) { type E = { message?: string; code?: string;
      cause?: { code?: string; message?: string; errors?: Array<{ code?: string; message?: string }> } };
    const e = err as E, sub = (e?.cause?.errors ?? []).flatMap((x) => [x?.code, x?.message]);
    const nested = [e?.code, e?.message, e?.cause?.code, e?.cause?.message, ...sub].filter(Boolean).join(" ");
    const msg = e?.cause?.message || (err instanceof Error ? err.message : String(err));
    const certError = /cert|tls|ssl|self[- ]signed|unable to verify|DEPTH_ZERO_SELF_SIGNED|ERR_TLS/i.test(nested);
    const errorCode: T.DesktopErrorCode = certError ? "CERT_SELF_SIGNED" : /ECONNREFUSED/i.test(nested) ? "ECONNREFUSED"
      : /ENOTFOUND|EAI_AGAIN/i.test(nested) ? "ENOTFOUND"
      : /timeout|abort|ETIMEDOUT/i.test(nested) ? "TIMEOUT" : "SERVER_UNREACHABLE";
    return { ok: false, reachable: false, healthy: false, url, latencyMs: Date.now() - t0,
      errorCode, rawDetail: msg, certError }; } }
