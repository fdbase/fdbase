import type { KBRefineryStatusResponse } from "../../../lib/api-kb.ts";
import type { ClusterStatusSnapshot, OrgUserItem } from "../../../lib/api-ops.ts";
import type {
  NormalizedOpsJobsSnapshot,
  OpsHealthOverview,
} from "../../../lib/api-settings-ops.ts";
import type { AuthMeResponse, BackupRecord } from "../../../types.ts";
import type { ToneBadgeTone } from "../../ui/badge.tsx";
import type { ToneSelectOption } from "../../ui/select.tsx";

export type OpsSection = "health" | "backups" | "jobs" | "diagnostics";

export const METRIC_HIGHLIGHTS = [
  "fdbase_http_requests_total",
  "fdbase_http_request_duration_seconds",
  "fdbase_memory_admission_budget_mb",
  "fdbase_approvals_pending",
  "fdbase_disk_used_ratio",
] as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function computeTotalBackupBytes(
  backups: ReadonlyArray<Pick<BackupRecord, "size_bytes">>,
): number {
  return backups.reduce(
    (sum, item) => sum + (Number.isFinite(item.size_bytes) ? Math.max(0, item.size_bytes) : 0),
    0,
  );
}

export function isRetryableJobState(state: string): boolean {
  return state === "discarded" || state === "failed" || state === "dead";
}

export function resolveJobStateTone(state: string): ToneBadgeTone {
  if (isRetryableJobState(state)) return "destructive";
  if (state === "running") return "info";
  if (state === "completed") return "success";
  return "neutral";
}

export function computeJobMetrics(jobsSnapshot: NormalizedOpsJobsSnapshot | null): {
  backlogJobsCount: number;
  failedJobsCount: number;
  totalJobsCount: number;
} {
  if (!jobsSnapshot) {
    return { backlogJobsCount: 0, failedJobsCount: 0, totalJobsCount: 0 };
  }
  const backlogJobsCount = jobsSnapshot.total.pending + jobsSnapshot.total.retryable;
  const failedJobsCount = Math.max(
    jobsSnapshot.total.discarded,
    jobsSnapshot.jobs.filter((job) => isRetryableJobState(job.state)).length,
  );
  const totalJobsCount = Math.max(jobsSnapshot.total.total, jobsSnapshot.jobs.length);
  return { backlogJobsCount, failedJobsCount, totalJobsCount };
}

export function filterOpsJobs(
  jobsSnapshot: NormalizedOpsJobsSnapshot | null,
  stateFilter: string,
): NormalizedOpsJobsSnapshot["jobs"] {
  if (!jobsSnapshot) return [];
  if (stateFilter === "all") return jobsSnapshot.jobs;
  return jobsSnapshot.jobs.filter((j) => j.state === stateFilter);
}

export function computeStorageBudgetBytes(
  healthOverview: OpsHealthOverview | null,
  totalBackupBytes: number,
): number {
  if (healthOverview && healthOverview.storage.total_bytes > 0) {
    return healthOverview.storage.total_bytes;
  }
  return Math.max(1024 * 1024 * 1024, totalBackupBytes);
}

export interface NormalizedClusterPeer {
  node_id: string;
  peer_url?: string;
  status?: string;
  self?: boolean;
}

export function resolveClusterPeers(
  clusterStatus: ClusterStatusSnapshot | null,
): NormalizedClusterPeer[] {
  if (!clusterStatus) return [];
  if (clusterStatus.nodes.length > 0) {
    return clusterStatus.nodes;
  }
  return [
    {
      node_id: clusterStatus.node_id,
      peer_url: clusterStatus.peer_url,
      status: "online",
      self: true,
    },
  ];
}

export function buildGdprUserOptions(
  gdprUsers: ReadonlyArray<OrgUserItem>,
  customLabel: string,
): ToneSelectOption[] {
  const opts: ToneSelectOption[] = gdprUsers.map((u) => ({
    value: u.id,
    label: u.display_name
      ? `${u.display_name} (@${u.username})${u.email ? ` — ${u.email}` : ""}`
      : `@${u.username}${u.email ? ` — ${u.email}` : ""}`,
  }));
  opts.push({ value: "__custom__", label: customLabel });
  return opts;
}

export function formatResolvedUserDisplay(
  resolvedUserId: string,
  gdprUsers: ReadonlyArray<OrgUserItem>,
  authUser?: AuthMeResponse["user"] | null,
): string {
  const matched = gdprUsers.find((u) => u.id === resolvedUserId);
  if (matched) {
    return `${matched.display_name || matched.username} (@${matched.username}${matched.email ? `, ${matched.email}` : ""}) [${matched.id}]`;
  }
  if (authUser && authUser.id === resolvedUserId) {
    return `${authUser.display_name || authUser.username} (@${authUser.username}) [${authUser.id}]`;
  }
  return resolvedUserId;
}

export function resolveRefineryBadgeState(
  refineryStatus: KBRefineryStatusResponse | null,
  isZh: boolean,
): { tone: ToneBadgeTone; label: string } | null {
  if (!refineryStatus) return null;
  if (refineryStatus.sidecar_configured) {
    if (refineryStatus.sidecar_healthy) {
      return {
        tone: "success",
        label: isZh ? "Kreuzberg 边车在线" : "Kreuzberg Sidecar Online",
      };
    }
    return {
      tone: "warning",
      label: isZh ? "Kreuzberg 边车降级" : "Kreuzberg Sidecar Degraded",
    };
  }
  return {
    tone: "neutral",
    label: isZh ? "Tier-0 内置模式" : "Tier-0 Built-in",
  };
}

export function resolveHealthOverallTone(overallStatus?: string): ToneBadgeTone {
  if (overallStatus === "critical") return "destructive";
  if (overallStatus === "degraded") return "warning";
  return "success";
}

export function formatBackupCreatedDisplay(
  createdAt: string | undefined | null,
  isZh: boolean,
): string {
  if (!createdAt) return "";
  const parsed = new Date(createdAt);
  if (!Number.isFinite(parsed.getTime())) return createdAt;
  return parsed.toLocaleString(isZh ? "zh-CN" : "en-US");
}
