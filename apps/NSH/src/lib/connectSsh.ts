/** ADR-0009 §2.1 `connect.ssh` — Hardened desktop OpenSSH `-L` tunnel controller. */
export const SSH_CONTROL_DIR_REQUIRED_MODE = 0o700;
export const SSH_CONTROL_PERSIST_SEC = 60;
export const SSH_SERVER_ALIVE_INTERVAL_SEC = 15;
export const SSH_SERVER_ALIVE_COUNT_MAX = 3;

export interface SshConfigHostEntry { alias: string; hostName?: string; user?: string; port?: number; identityFile?: string; proxyJump?: string; }
export interface SshTunnelSpec { hostAlias: string; localPort: number; remotePort: number; controlDir: string; expectedHostId: string; strictHostKeyChecking?: "yes" | "accept-new"; }
export type SshTunnelPhase = "idle" | "connecting" | "verifying" | "connected" | "error";
export type SshTunnelErrorCode = "INVALID_SPEC" | "INSECURE_CONTROL_DIR" | "SPAWN_FAILED" | "LOCAL_PORT_PID_MISMATCH" | "REMOTE_HOST_ID_MISMATCH";

export interface SshTunnelStatus {
  phase: SshTunnelPhase;
  hostAlias: string | null;
  localEndpoint: string | null;
  pid: number | null;
  verifiedHostId: string | null;
  credentialsAuthorized: boolean;
  errorCode: SshTunnelErrorCode | null;
  errorMessage: string | null;
}

export interface SpawnedSshProcess { pid: number; kill: () => Promise<void> | void; }
export interface SshTunnelSystemAdapter {
  statControlDirMode: (controlDir: string) => Promise<number>;
  spawnSsh: (args: readonly string[]) => Promise<SpawnedSshProcess>;
  inspectLocalListenerPids: (localPort: number) => Promise<readonly number[]>;
  probeRemoteHostId: (localEndpoint: string) => Promise<string | null>;
}

const SAFE_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const isSafeSshHostAlias = (alias: string): boolean => SAFE_SSH_ALIAS_RE.test(alias);
export const isControlDirModeHardened = (mode: number): boolean => (mode & 0o777) === SSH_CONTROL_DIR_REQUIRED_MODE;

function splitKeyValue(line: string): [string, string] | null {
  const eqIdx = line.indexOf("=");
  const wsIdx = /\s/.exec(line)?.index ?? -1;
  const idx = eqIdx !== -1 && (wsIdx === -1 || eqIdx < wsIdx) ? eqIdx : wsIdx;
  if (idx <= 0) return null;
  const key = line.slice(0, idx).trim().toLowerCase();
  const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
  return key && value ? [key, value] : null;
}

export function parseSshConfig(content: string): SshConfigHostEntry[] {
  const entries: SshConfigHostEntry[] = [];
  const byAlias = new Map<string, SshConfigHostEntry>();
  let current: SshConfigHostEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const hash = rawLine.indexOf("#");
    const line = (hash === -1 ? rawLine : rawLine.slice(0, hash)).trim();
    if (!line) continue;
    const kv = splitKeyValue(line);
    if (!kv) continue;
    const [key, value] = kv;
    if (key === "match") { current = []; continue; }
    if (key === "host") {
      current = [];
      for (const tok of value.split(/\s+/).filter(Boolean)) {
        if (tok.includes("*") || tok.includes("?") || tok.startsWith("!") || !isSafeSshHostAlias(tok)) continue;
        let entry = byAlias.get(tok);
        if (!entry) { entry = { alias: tok }; byAlias.set(tok, entry); entries.push(entry); }
        current.push(entry);
      }
      continue;
    }
    for (const target of current) {
      if (key === "hostname" && !target.hostName) target.hostName = value;
      else if (key === "user" && !target.user) target.user = value;
      else if (key === "port" && target.port === undefined) {
        const p = Number.parseInt(value, 10);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) target.port = p;
      } else if (key === "identityfile" && !target.identityFile) target.identityFile = value;
      else if (key === "proxyjump" && !target.proxyJump) target.proxyJump = value;
    }
  }
  return entries;
}

export function buildHardenedControlPath(controlDir: string): string {
  const cleanDir = controlDir.trim().replace(/\/+$/, "");
  if (!cleanDir || /[\r\n\0]/.test(cleanDir) || cleanDir.includes("..")) {
    throw new Error("ControlPath directory must be a clean path without traversal");
  }
  return `${cleanDir}/fdbase-%C.sock`;
}

export function buildHardenedSshTunnelArgs(spec: SshTunnelSpec): string[] {
  const alias = spec.hostAlias.trim();
  if (!isSafeSshHostAlias(alias)) throw new Error(`Unsafe SSH host alias: "${spec.hostAlias}"`);
  if (!Number.isInteger(spec.localPort) || spec.localPort < 1024 || spec.localPort > 65535) {
    throw new Error(`Local port must be 1024..65535 (got ${spec.localPort})`);
  }
  if (!Number.isInteger(spec.remotePort) || spec.remotePort < 1 || spec.remotePort > 65535) {
    throw new Error(`Remote port must be 1..65535 (got ${spec.remotePort})`);
  }
  return [
    "-N", "-T",
    "-o", "BatchMode=yes",
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${buildHardenedControlPath(spec.controlDir)}`,
    "-o", `ControlPersist=${SSH_CONTROL_PERSIST_SEC}`,
    "-o", "ExitOnForwardFailure=yes",
    "-o", `ServerAliveInterval=${SSH_SERVER_ALIVE_INTERVAL_SEC}`,
    "-o", `ServerAliveCountMax=${SSH_SERVER_ALIVE_COUNT_MAX}`,
    "-o", `StrictHostKeyChecking=${spec.strictHostKeyChecking ?? "yes"}`,
    "-L", `127.0.0.1:${spec.localPort}:127.0.0.1:${spec.remotePort}`,
    "--", alias,
  ];
}

const IDLE_STATUS: SshTunnelStatus = {
  phase: "idle", hostAlias: null, localEndpoint: null, pid: null,
  verifiedHostId: null, credentialsAuthorized: false, errorCode: null, errorMessage: null,
};

export class SshTunnelController {
  private activeProc: SpawnedSshProcess | null = null;
  private status: SshTunnelStatus = { ...IDLE_STATUS };
  constructor(private readonly adapter: SshTunnelSystemAdapter) {}

  getStatus(): SshTunnelStatus { return { ...this.status }; }

  private fail(code: SshTunnelErrorCode, msg: string): SshTunnelStatus {
    this.status = { ...IDLE_STATUS, phase: "error", hostAlias: this.status.hostAlias, errorCode: code, errorMessage: msg };
    return this.getStatus();
  }

  private async killActive(): Promise<void> {
    if (!this.activeProc) return;
    const proc = this.activeProc;
    this.activeProc = null;
    try { await proc.kill(); } catch { /* ignore exited process */ }
  }

  async connect(spec: SshTunnelSpec): Promise<SshTunnelStatus> {
    await this.disconnect();
    let args: string[];
    try {
      if (!spec.expectedHostId.trim()) throw new Error("expectedHostId is required");
      args = buildHardenedSshTunnelArgs(spec);
    } catch (err) {
      return this.fail("INVALID_SPEC", err instanceof Error ? err.message : String(err));
    }

    const dirMode = await this.adapter.statControlDirMode(spec.controlDir);
    if (!isControlDirModeHardened(dirMode)) {
      return this.fail("INSECURE_CONTROL_DIR", `ControlPath dir must be 0700 (got 0${(dirMode & 0o777).toString(8)})`);
    }

    this.status = { ...IDLE_STATUS, phase: "connecting", hostAlias: spec.hostAlias.trim() };
    let proc: SpawnedSshProcess;
    try { proc = await this.adapter.spawnSsh(args); } catch (err) {
      return this.fail("SPAWN_FAILED", err instanceof Error ? err.message : String(err));
    }
    this.activeProc = proc;
    this.status = { ...this.status, phase: "verifying", pid: proc.pid };

    const listenerPids = await this.adapter.inspectLocalListenerPids(spec.localPort);
    if (!listenerPids.includes(proc.pid)) {
      await this.killActive();
      return this.fail("LOCAL_PORT_PID_MISMATCH", `Port 127.0.0.1:${spec.localPort} not owned by PID ${proc.pid}`);
    }

    const localEndpoint = `http://127.0.0.1:${spec.localPort}`;
    const observedHostId = await this.adapter.probeRemoteHostId(localEndpoint);
    if (!observedHostId || observedHostId.trim() !== spec.expectedHostId.trim()) {
      await this.killActive();
      return this.fail("REMOTE_HOST_ID_MISMATCH", `Expected host_id "${spec.expectedHostId}", got "${observedHostId ?? "none"}"`);
    }

    this.status = {
      phase: "connected", hostAlias: spec.hostAlias.trim(), localEndpoint, pid: proc.pid,
      verifiedHostId: observedHostId.trim(), credentialsAuthorized: true, errorCode: null, errorMessage: null,
    };
    return this.getStatus();
  }

  async disconnect(): Promise<void> {
    await this.killActive();
    this.status = { ...IDLE_STATUS };
  }
}
