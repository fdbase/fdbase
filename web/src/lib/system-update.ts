import type {
  ClusterPeerNode,
  SystemSecurityAdvisory,
  SystemUpdateStatus,
  SystemUpgradeCommand,
  SystemUpgradeEvent,
} from "../types.ts";

/**
 * Reports whether an advisory is a high/critical immediate alert that must bypass
 * routine snooze/dismiss rules (mirrors Go updater.SecurityAdvisory.IsImmediateHighOrCritical).
 */
export function isImmediateSecurityAdvisory(adv: SystemSecurityAdvisory): boolean {
  const sev = (adv.severity ?? "").trim().toLowerCase();
  const urg = (adv.urgency ?? "").trim().toLowerCase();
  if (sev === "critical") return true;
  return sev === "high" && (urg === "immediate" || urg === "");
}

/**
 * Returns true if the current instance is running a yanked release or is affected by
 * an active critical/high immediate CVE advisory.
 */
export function hasImmediateSecurityAlert(status: SystemUpdateStatus | null | undefined): boolean {
  if (!status) return false;
  if (status.current_yanked) return true;
  return (status.advisories ?? []).some(isImmediateSecurityAdvisory);
}

/**
 * Checks whether a snooze timestamp is currently active (strictly in the future).
 */
export function isUpdateSnoozed(
  status: SystemUpdateStatus | null | undefined,
  nowMs = Date.now(),
): boolean {
  const raw = status?.snoozed_until;
  if (!raw) return false;
  const untilMs = Date.parse(raw);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

/**
 * L0 subtle indicator dot beside Settings nav item (admin/owner only):
 * - Routine updates show when update_available is true and not snoozed or dismissed.
 * - High-severity CVE / yanked releases show unless 24h emergency-deferred (banner_visible === false).
 */
export function shouldShowL0UpdateDot(
  status: SystemUpdateStatus | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!status) return false;
  if (hasImmediateSecurityAlert(status)) {
    if (typeof status.banner_visible === "boolean") {
      return status.banner_visible;
    }
    return true;
  }
  if (!status.update_available) return false;
  if (status.dismissed) return false;
  if (isUpdateSnoozed(status, nowMs)) return false;
  return true;
}

/**
 * L2 top workspace ToneBanner (admin/owner only):
 * ONLY renders when current_yanked === true OR an active critical/high immediate CVE exists,
 * and has not been temporarily deferred for 24h. Routine updates NEVER trigger an L2 banner.
 */
export function shouldShowL2SecurityBanner(
  status: SystemUpdateStatus | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!status) return false;
  if (!hasImmediateSecurityAlert(status)) return false;
  if (typeof status.banner_visible === "boolean") {
    return status.banner_visible;
  }
  return !isUpdateSnoozed(status, nowMs);
}

/**
 * Resolves whether the privileged OEM/systemd fdbase-updater Unix socket is ready.
 * Supports both canonical `updater_socket_ready` and alias `updater_available`.
 */
export function isUpdaterAvailable(status: SystemUpdateStatus | null | undefined): boolean {
  if (!status) return false;
  return Boolean(status.updater_socket_ready || status.updater_available);
}

/**
 * Extracts HA cluster peer nodes from either `cluster_nodes` or `ha_peers`.
 */
export function getClusterNodes(status: SystemUpdateStatus | null | undefined): ClusterPeerNode[] {
  if (!status) return [];
  if (Array.isArray(status.cluster_nodes) && status.cluster_nodes.length > 0) {
    return status.cluster_nodes;
  }
  if (Array.isArray(status.ha_peers) && status.ha_peers.length > 0) {
    return status.ha_peers;
  }
  return [];
}

export interface ClusterVersionParity {
  total: number;
  alignedCount: number;
  driftedCount: number;
  unknownCount: number;
  isConsistent: boolean;
  expectedVersion: string;
}

function normalizeVersionTag(v?: string | null): string {
  return (v ?? "").trim().replace(/^v/i, "");
}

/**
 * Evaluates version parity across HA cluster nodes against the expected version
 * (defaults to the self node or current instance version).
 */
export function computeClusterParity(
  nodes: ReadonlyArray<ClusterPeerNode>,
  fallbackVersion = "",
): ClusterVersionParity {
  const selfNode = nodes.find((n) => n.self);
  const expected = normalizeVersionTag(selfNode?.version || fallbackVersion);
  let alignedCount = 0;
  let driftedCount = 0;
  let unknownCount = 0;

  for (const node of nodes) {
    const nodeVer = normalizeVersionTag(node.version);
    if (!nodeVer) {
      unknownCount += 1;
    } else if (!expected || nodeVer === expected) {
      alignedCount += 1;
    } else {
      driftedCount += 1;
    }
  }

  return {
    total: nodes.length,
    alignedCount,
    driftedCount,
    unknownCount,
    isConsistent: driftedCount === 0 && unknownCount === 0,
    expectedVersion: expected,
  };
}

/**
 * Checks whether an SSE upgrade event marks a terminal job phase.
 */
export function isTerminalUpgradeEvent(ev: SystemUpgradeEvent): boolean {
  const phase = (ev.phase ?? "").trim().toLowerCase();
  const st = (ev.status ?? "").trim().toLowerCase();
  return (
    phase === "completed" ||
    phase === "rolled_back" ||
    phase === "failed" ||
    st === "completed" ||
    st === "rolled_back" ||
    st === "failed"
  );
}

export interface ParsedSSEFrame {
  id?: string;
  event?: string;
  data: string;
}

/**
 * Incremental SSE frame splitter handling LF and CRLF delimiters.
 */
export function drainSSEBuffer(buffer: string): {
  frames: ParsedSSEFrame[];
  remainder: string;
} {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const parts = normalized.split("\n\n");
  const remainder = parts.pop() ?? "";
  const frames: ParsedSSEFrame[] = [];

  for (const block of parts) {
    if (!block.trim()) continue;
    let id: string | undefined;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colonIdx = line.indexOf(":");
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      const rawVal = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
      const val = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal;
      if (field === "id") {
        id = val;
      } else if (field === "event") {
        event = val;
      } else if (field === "data") {
        dataLines.push(val);
      }
    }
    if (dataLines.length > 0) {
      frames.push({ id, event, data: dataLines.join("\n") });
    }
  }

  return { frames, remainder };
}

/**
 * Client-side fallback upgrade commands when backend status does not pre-populate `commands`.
 */
export function buildFallbackUpgradeCommands(status: SystemUpdateStatus): SystemUpgradeCommand[] {
  const target = normalizeVersionTag(status.latest_version);
  if (!target) return [];
  const mode = (status.deploy_mode ?? "binary").trim().toLowerCase();
  const variant =
    (status.image_variant ?? "full").trim().toLowerCase() === "slim" ? "slim" : "full";

  if (status.offline_mode) {
    return [
      {
        label: "Import Signed Offline Bundle (.fdbpkg)",
        command: `fdbase update import fdbase_${target}_offline_linux_amd64.fdbpkg`,
      },
    ];
  }

  switch (mode) {
    case "docker": {
      const imageRef =
        variant === "slim"
          ? `ghcr.io/realchendahuang/fdbase:${target}-slim`
          : `ghcr.io/realchendahuang/fdbase:${target}`;
      return [
        {
          label: "Atomic Host Upgrade (Recommended)",
          command: `./deploy/compose/upgrade-docker.sh --version ${target}`,
        },
        {
          label: "Pull Immutable Image",
          command: `docker pull ${imageRef}`,
        },
      ];
    }
    case "1panel":
      return [
        {
          label: "1Panel Pre-Upgrade Backup",
          command: `fdbase backup create --require-full-dump --label pre-upgrade-${target}`,
        },
      ];
    case "casaos":
      return [
        {
          label: "CasaOS Pre-Upgrade Backup",
          command: `fdbase backup create --require-full-dump --label pre-upgrade-${target}`,
        },
      ];
    case "kubernetes":
    case "helm":
      return [
        {
          label: "Helm Atomic Upgrade",
          command: `helm upgrade fdbase oci://ghcr.io/realchendahuang/charts/fdbase --version ${target} --namespace fdbase --atomic --wait --reuse-values`,
        },
      ];
    case "systemd":
    case "oem":
      return [
        {
          label: "Systemd A/B Atomic Upgrade",
          command: `sudo /opt/fdbase/current/install.sh upgrade --version ${target}`,
        },
      ];
    default:
      return [
        {
          label: "Pre-Upgrade Backup",
          command: `fdbase backup create --require-full-dump --label pre-upgrade-${target}`,
        },
      ];
  }
}

/**
 * Formats a short commit SHA (7-8 chars) cleanly for display.
 */
export function formatShortCommit(commit?: string): string {
  const c = (commit ?? "").trim();
  if (!c || c === "unknown" || c === "none") return "—";
  return c.length > 8 ? c.slice(0, 8) : c;
}
