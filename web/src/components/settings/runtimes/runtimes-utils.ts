import type { EngineSignalState } from "../../fabric-visuals/RuntimeEngineVisuals.tsx";
import type {
  DesktopAppInfo,
  DesktopCompanionStatus,
  DesktopCompanionTargetStatus,
  DesktopLocalCapabilities,
} from "../../../lib/desktop-bridge.ts";
import type { LocalModelServer, RuntimeInfo } from "../../../types.ts";

export interface OnlineRemoteNodeSummary {
  slug: string;
  label: string;
}

export interface PartitionedRuntimes {
  builtinPi: RuntimeInfo | null;
  localInstalledRuntimes: RuntimeInfo[];
  remoteNodeRuntimes: RuntimeInfo[];
  onlineRemoteNodes: OnlineRemoteNodeSummary[];
  uninstalledRuntimes: RuntimeInfo[];
}

export function isDiscoveredOrOnlineRuntime(rt: RuntimeInfo): boolean {
  if (rt.available || rt.auth_ready) return true;
  if (typeof rt.version === "string" && rt.version.trim().length > 0) return true;
  return false;
}

export function resolveRuntimeSignalState(
  rt: Pick<RuntimeInfo, "available" | "auth_ready">,
): EngineSignalState {
  if (rt.available && rt.auth_ready) return "ready";
  if (rt.available) return "auth_required";
  return "offline";
}

export function partitionRuntimes(runtimes: ReadonlyArray<RuntimeInfo>): PartitionedRuntimes {
  let builtinPi: RuntimeInfo | null = null;
  const localInstalled: RuntimeInfo[] = [];
  const remoteNodes: RuntimeInfo[] = [];
  const onlineNodesMap = new Map<string, OnlineRemoteNodeSummary>();
  const uninstalled: RuntimeInfo[] = [];

  for (const rt of runtimes) {
    if (rt.engine === "pi") {
      if (!builtinPi) builtinPi = rt;
      continue;
    }
    if (isDiscoveredOrOnlineRuntime(rt)) {
      const isRemote = Boolean(rt.node_slug) || rt.locality === "remote_node";
      if (isRemote) {
        remoteNodes.push(rt);
        if (rt.available) {
          const slug = rt.node_slug || rt.engine;
          if (!onlineNodesMap.has(slug)) {
            onlineNodesMap.set(slug, {
              slug,
              label: rt.node_name || rt.node_slug || rt.display_name || rt.engine,
            });
          }
        }
      } else {
        localInstalled.push(rt);
      }
    } else {
      uninstalled.push(rt);
    }
  }

  return {
    builtinPi,
    localInstalledRuntimes: localInstalled,
    remoteNodeRuntimes: remoteNodes,
    onlineRemoteNodes: [...onlineNodesMap.values()],
    uninstalledRuntimes: uninstalled,
  };
}

export function filterOnlineLocalServers(
  localModels: ReadonlyArray<LocalModelServer>,
): LocalModelServer[] {
  return localModels.filter((m) => m.status === "online");
}

export function countReadyHarnesses(
  builtinPi: Pick<RuntimeInfo, "available"> | null,
  localInstalledRuntimes: ReadonlyArray<Pick<RuntimeInfo, "available" | "auth_ready">>,
): number {
  return (
    1 +
    localInstalledRuntimes.filter((rt) => rt.available && rt.auth_ready).length +
    (builtinPi?.available !== false ? 1 : 0)
  );
}

export function buildDesktopNodeDisplayName(
  info: Pick<DesktopAppInfo, "hostname" | "platform"> | null | undefined,
): string {
  if (info?.hostname?.trim()) return info.hostname.trim();
  return info?.platform === "darwin" ? "Mac Desktop" : "FDBase Desktop";
}

function shellSingleQuote(raw: string): string {
  return `'${raw.replace(/'/g, "'\\''")}'`;
}

function extractSlugFromWsPath(wsPath: string): string | null {
  const match = /\/compute-nodes\/([^/?#]+)\/ws(?:$|[?#])/.exec(wsPath.trim());
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function buildComputeNodeWsCommand(
  wsPath: string,
  nodeToken: string,
  loc?: { protocol?: string; host?: string },
  nodeSlug?: string,
): { fullWsUrl: string; serverOrigin: string; cliCmd: string } {
  const isHttps = loc?.protocol === "https:";
  const wsProto = isHttps ? "wss:" : "ws:";
  const httpProto = isHttps ? "https:" : "http:";
  const wsHost = loc?.host || "127.0.0.1:8080";
  const fullWsUrl = `${wsProto}//${wsHost}${wsPath}`;
  const serverOrigin = `${httpProto}//${wsHost}`;
  const resolvedSlug = nodeSlug?.trim() || extractSlugFromWsPath(wsPath);
  const slugArg = resolvedSlug ? ` --slug ${shellSingleQuote(resolvedSlug)}` : "";
  const cliCmd = `printf '%s\\n' ${shellSingleQuote(nodeToken)} | fdbase-node pair --server ${shellSingleQuote(serverOrigin)}${slugArg} --token-stdin && fdbase-node run`;
  return { fullWsUrl, serverOrigin, cliCmd };
}

export function normalizeEnrollSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

export function resolveEnrollName(name: string, slug: string): string {
  return name.trim() || slug.trim();
}

export function countEnabledToolGroups(
  toolGroups: DesktopLocalCapabilities | null | undefined,
): number {
  if (!toolGroups) return 0;
  return Object.values(toolGroups).filter(Boolean).length;
}

export function filterDetectedCompanionTargets(
  companionStatus: DesktopCompanionStatus | null | undefined,
): DesktopCompanionTargetStatus[] {
  return (companionStatus?.targets ?? []).filter((item) => item.detected !== false);
}

export function hasSyncedCompanionTarget(
  targets: ReadonlyArray<Pick<DesktopCompanionTargetStatus, "synced">>,
): boolean {
  return targets.some((item) => item.synced);
}
