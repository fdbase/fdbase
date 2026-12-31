/** Supervisor for bundled zero-config local `fdbase` + portable PG17 instance. */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  DesktopLoggerLike,
  LocalBootstrapSessionResultIPC,
  LocalInstanceState,
  LocalInstanceStatusIPC,
} from "./ipc-types.js";

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 9_000;
const MAX_STDERR_LINES = 24;
const MAX_STDOUT_BUF = 64 * 1024;

export interface LocalInstanceSupervisorOptions {
  readonly dataDir: string;
  readonly isPackaged?: boolean;
  readonly resourcesPath?: string;
  readonly binaryPath?: string;
  readonly pgBinDir?: string;
  readonly readyTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly logger?: DesktopLoggerLike;
  readonly spawnFn?: typeof spawn;
}

const moduleDir = () => path.dirname(fileURLToPath(import.meta.url));
const exeName = (base: string) => (process.platform === "win32" ? `${base}.exe` : base);
const isExistingFile = (p: string): boolean => {
  try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
};

export function resolveLocalServerBinary(opts: {
  readonly isPackaged?: boolean;
  readonly resourcesPath?: string;
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): string | null {
  const env = opts.env ?? process.env;
  const plat = opts.platform ?? process.platform;
  const binName = plat === "win32" ? "fdbase.exe" : "fdbase";
  const direct = opts.binaryPath?.trim() || env["FDBASE_LOCAL_BIN"]?.trim();
  if (direct && isExistingFile(direct)) return path.resolve(direct);

  const candidates: string[] = [];
  if (opts.isPackaged) {
    const resPath = opts.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resPath) {
      if (plat === "darwin") candidates.push(path.resolve(resPath, "..", "Helpers", "fdbase"));
      else candidates.push(path.join(resPath, "bin", binName));
    }
  } else {
    const base = moduleDir();
    candidates.push(
      path.resolve(base, "../../../../server/target/release", binName),
      path.resolve(base, "../../../../server/target/debug", binName),
      path.resolve(base, "../../../server/target/release", binName),
      path.resolve(base, "../../../server/target/debug", binName),
    );
  }
  for (const c of candidates) {
    if (isExistingFile(c)) return c;
  }
  return null;
}

export function resolvePortablePgBinDir(opts: {
  readonly isPackaged?: boolean;
  readonly resourcesPath?: string;
  readonly pgBinDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): string | null {
  const env = opts.env ?? process.env;
  const plat = opts.platform ?? process.platform;
  const pgName = plat === "win32" ? "postgres.exe" : "postgres";
  const direct = opts.pgBinDir?.trim() || env["FDBASE_PG_BIN_DIR"]?.trim();
  if (direct && isExistingFile(path.join(direct, pgName))) return path.resolve(direct);

  const candidates: string[] = [];
  if (opts.isPackaged) {
    const resPath = opts.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resPath) candidates.push(path.join(resPath, "pg17", "bin"));
  } else {
    const base = moduleDir();
    candidates.push(path.resolve(base, "../build/pg17/bin"), path.resolve(base, "build/pg17/bin"));
  }
  for (const c of candidates) {
    if (isExistingFile(path.join(c, pgName))) return c;
  }
  return null;
}

function parseReadyLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj["event"] !== "fdbase_local_ready") return null;
    if (typeof obj["url"] === "string" && /^https?:\/\/127\.0\.0\.1:\d+/.test(obj["url"])) {
      return new URL(obj["url"]).origin;
    }
    if (typeof obj["port"] === "number" && Number.isInteger(obj["port"]) && obj["port"] > 0) {
      return `http://127.0.0.1:${obj["port"]}`;
    }
  } catch {
    // Ignore non-JSON stdout lines.
  }
  return null;
}

export class LocalInstanceSupervisor {
  private readonly opts: LocalInstanceSupervisorOptions;
  private readonly dataDir: string;
  private readonly readyTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly logger: DesktopLoggerLike;
  private readonly spawnFn: typeof spawn;
  private state: LocalInstanceState = "idle";
  private url: string | null = null;
  private error: string | undefined;
  private child: ChildProcess | null = null;
  private bootstrapToken: string | null = null;
  private startPromise: Promise<LocalInstanceStatusIPC> | null = null;
  private stopping = false;

  constructor(opts: LocalInstanceSupervisorOptions) {
    this.opts = opts;
    this.dataDir = path.resolve(opts.dataDir);
    this.readyTimeoutMs = Math.max(500, Math.floor(opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS));
    this.shutdownTimeoutMs = Math.max(200, Math.floor(opts.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS));
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.logger = opts.logger ?? console;
    this.spawnFn = opts.spawnFn ?? spawn;
  }

  private resolveBinary(): string | null {
    return resolveLocalServerBinary({
      isPackaged: this.opts.isPackaged,
      resourcesPath: this.opts.resourcesPath,
      binaryPath: this.opts.binaryPath,
    });
  }

  private resolvePgBin(): string | null {
    return resolvePortablePgBinDir({
      isPackaged: this.opts.isPackaged,
      resourcesPath: this.opts.resourcesPath,
      pgBinDir: this.opts.pgBinDir,
    });
  }

  isBundledAvailable(): boolean {
    return Boolean(this.resolveBinary() && this.resolvePgBin());
  }

  getStatus(): LocalInstanceStatusIPC {
    return {
      state: this.state,
      url: this.url,
      dataDir: this.dataDir,
      ...(this.error ? { error: this.error } : {}),
      bundledAvailable: this.isBundledAvailable(),
    };
  }

  async start(): Promise<LocalInstanceStatusIPC> {
    if (this.state === "ready" && this.url && this.child && this.child.exitCode === null) {
      return this.getStatus();
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<LocalInstanceStatusIPC> {
    const binPath = this.resolveBinary();
    const pgBinDir = this.resolvePgBin();
    if (!binPath || !pgBinDir) {
      this.state = "error";
      this.url = null;
      this.error = !binPath ? `LOCAL_BIN_MISSING:${exeName("fdbase")}` : "LOCAL_PG_BIN_MISSING";
      throw new Error(this.error);
    }

    if (this.child && this.child.exitCode === null) {
      await this.stop();
    }
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.stopping = false;
    this.state = "starting";
    this.url = null;
    this.error = undefined;

    const token = crypto.randomBytes(32).toString("hex");
    this.bootstrapToken = token;
    const args = [
      "local", "--bind", "127.0.0.1:0", "--data-dir", this.dataDir,
      "--pg-bin-dir", pgBinDir, "--parent-pid", String(process.pid), "--bootstrap-token-stdin",
    ];
    const child = this.spawnFn(binPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    const stderrTail: string[] = [];
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const lines = String(chunk).split(/\r?\n/).filter(Boolean);
      for (const l of lines) {
        stderrTail.push(l);
        if (stderrTail.length > MAX_STDERR_LINES) stderrTail.shift();
      }
    });

    try {
      // Keep stdin open as parent-alive pipe watchdog (never call stdin.end()).
      child.stdin?.on("error", () => {});
      child.stdin?.write(`${JSON.stringify({ bootstrap_token: token })}\n`);
    } catch (err) {
      this.logger.warn("Failed writing bootstrap token to local instance stdin:", err);
    }

    const readyUrl = await new Promise<string>((resolve, reject) => {
      let settled = false;
      let stdoutBuf = "";
      const finish = (ok: boolean, val: string | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) resolve(val as string);
        else reject(val as Error);
      };

      const timer = setTimeout(() => {
        try { child.stdin?.end(); } catch { /* ignore */ }
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        const forceKill = setTimeout(() => {
          if (child.exitCode === null) {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
          }
        }, this.shutdownTimeoutMs);
        forceKill.unref?.();
        finish(false, new Error(`LOCAL_START_TIMEOUT:${this.readyTimeoutMs}ms`));
      }, this.readyTimeoutMs);
      timer.unref?.();

      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        stdoutBuf += String(chunk);
        if (stdoutBuf.length > MAX_STDOUT_BUF) stdoutBuf = stdoutBuf.slice(-MAX_STDOUT_BUF);
        let nl = stdoutBuf.indexOf("\n");
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          const found = parseReadyLine(line);
          if (found) { finish(true, found); return; }
          nl = stdoutBuf.indexOf("\n");
        }
      });

      child.once("error", (err) => finish(false, err));
      child.once("exit", (code, signal) => {
        if (!settled) {
          const tail = stderrTail.slice(-4).join(" | ");
          finish(false, new Error(`LOCAL_EXITED_EARLY:code=${code},signal=${signal}${tail ? `:${tail}` : ""}`));
        }
      });
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.state = "error";
      this.url = null;
      this.error = msg;
      this.bootstrapToken = null;
      if (this.child === child) this.child = null;
      throw err;
    });

    this.state = "ready";
    this.url = readyUrl;
    this.error = undefined;

    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.url = null;
      this.bootstrapToken = null;
      if (!this.stopping) {
        this.state = "error";
        this.error = `LOCAL_EXITED_UNEXPECTEDLY:code=${code},signal=${signal}`;
        this.logger.warn("Local fdbase instance exited unexpectedly:", code, signal);
      } else {
        this.state = "idle";
      }
    });

    return this.getStatus();
  }

  async exchangeSessionToken(): Promise<LocalBootstrapSessionResultIPC> {
    if (this.state !== "ready" || !this.url || !this.bootstrapToken) {
      throw new Error("LOCAL_INSTANCE_NOT_READY");
    }
    const res = await this.fetchFn(`${this.url}/api/v1/local/bootstrap-session`, {
      method: "POST",
      headers: {
        "X-FDBase-Bootstrap-Token": this.bootstrapToken,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      throw new Error(`LOCAL_BOOTSTRAP_HTTP_${res.status}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    const token = typeof data["token"] === "string" ? data["token"] : "";
    if (!token) {
      throw new Error("LOCAL_BOOTSTRAP_INVALID_RESPONSE");
    }
    return { token, user: data["user"], org: data["org"] };
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child || child.exitCode !== null) {
      this.child = null;
      this.url = null;
      this.bootstrapToken = null;
      this.state = "idle";
      return;
    }

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimer);
        resolve();
      };
      child.once("exit", finish);
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill("SIGTERM"); } catch { finish(); return; }
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }, this.shutdownTimeoutMs);
      killTimer.unref?.();
      const hardTimer = setTimeout(finish, this.shutdownTimeoutMs + 1_000);
      hardTimer.unref?.();
    });

    if (this.child === child) this.child = null;
    this.url = null;
    this.bootstrapToken = null;
    this.state = "idle";
  }
}
