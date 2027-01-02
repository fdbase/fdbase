/** ADR-0009 `connect.ssh` — Native SSH tunnel supervisor client & headless mock defaults. */
import { SshTunnelController, type SshConfigHostEntry, type SshTunnelStatus, type SshTunnelSystemAdapter } from "./connectSsh";
import type { NativeBridge } from "./native";

export type SshTunnelAction = "list_config_hosts" | "start" | "stop" | "status";
export interface SshTunnelStartInput { hostAlias: string; localPort: number; remotePort?: number; controlDir?: string; expectedHostId: string; strictHostKeyChecking?: "yes" | "accept-new"; }
export interface SshTunnelSupervisorClient {
  listConfigHosts: (configPath?: string) => Promise<SshConfigHostEntry[]>;
  start: (input: SshTunnelStartInput) => Promise<SshTunnelStatus>;
  stop: () => Promise<SshTunnelStatus>;
  status: () => Promise<SshTunnelStatus>;
}

const IDLE: SshTunnelStatus = { phase: "idle", hostAlias: null, localEndpoint: null, pid: null, verifiedHostId: null, credentialsAuthorized: false, errorCode: null, errorMessage: null };

export function createSshTunnelHeadlessDefaults(): Pick<NativeBridge, "sshTunnelInvoke"> {
  let active: SshTunnelStatus = { ...IDLE };
  return {
    sshTunnelInvoke: async (action, payload) => {
      if (action === "list_config_hosts") return [];
      if (action === "status") return { ...active };
      if (action === "stop") { active = { ...IDLE }; return { ...active }; }
      if (action === "start") {
        const alias = typeof payload?.hostAlias === "string" ? payload.hostAlias.trim() : "";
        const hostId = typeof payload?.expectedHostId === "string" ? payload.expectedHostId.trim() : "";
        const port = typeof payload?.localPort === "number" ? payload.localPort : 18080;
        active = !alias || !hostId
          ? { ...IDLE, phase: "error", hostAlias: alias || null, errorCode: "INVALID_SPEC", errorMessage: "hostAlias and expectedHostId are required" }
          : { phase: "connected", hostAlias: alias, localEndpoint: `http://127.0.0.1:${port}`, pid: 4242, verifiedHostId: hostId, credentialsAuthorized: true, errorCode: null, errorMessage: null };
        return { ...active };
      }
      return { ...IDLE };
    },
  };
}

export function createNativeSshTunnelSupervisor(bridge: Pick<NativeBridge, "sshTunnelInvoke">): SshTunnelSupervisorClient {
  return {
    listConfigHosts: async (configPath) => { const r = await bridge.sshTunnelInvoke("list_config_hosts", configPath ? { configPath } : undefined); return Array.isArray(r) ? (r as SshConfigHostEntry[]) : []; },
    start: async (i) => ((await bridge.sshTunnelInvoke("start", { hostAlias: i.hostAlias, localPort: i.localPort, remotePort: i.remotePort ?? 8080, ...(i.controlDir ? { controlDir: i.controlDir } : {}), expectedHostId: i.expectedHostId, strictHostKeyChecking: i.strictHostKeyChecking ?? "yes" })) as SshTunnelStatus) ?? { ...IDLE },
    stop: async () => ((await bridge.sshTunnelInvoke("stop")) as SshTunnelStatus) ?? { ...IDLE },
    status: async () => ((await bridge.sshTunnelInvoke("status")) as SshTunnelStatus) ?? { ...IDLE },
  };
}

export function createAdapterSshTunnelSupervisor(opts: { adapter: SshTunnelSystemAdapter; defaultControlDir: string; readHosts?: () => Promise<SshConfigHostEntry[]> | SshConfigHostEntry[] }): SshTunnelSupervisorClient {
  const ctl = new SshTunnelController(opts.adapter);
  return {
    listConfigHosts: async () => (opts.readHosts ? await opts.readHosts() : []),
    start: async (i) => ctl.connect({ hostAlias: i.hostAlias, localPort: i.localPort, remotePort: i.remotePort ?? 8080, controlDir: i.controlDir ?? opts.defaultControlDir, expectedHostId: i.expectedHostId, strictHostKeyChecking: i.strictHostKeyChecking ?? "yes" }),
    stop: async () => { await ctl.disconnect(); return ctl.getStatus(); },
    status: async () => ctl.getStatus(),
  };
}
