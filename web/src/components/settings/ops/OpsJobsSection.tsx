import { RotateCcw } from "lucide-react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneMeter } from "@/components/ui/meter";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { type ClusterStatusSnapshot, useOpsT } from "@/lib/api-ops";
import { formatStatusLabel, type NormalizedOpsJobsSnapshot } from "@/lib/api-settings-ops";
import { useI18n } from "@/lib/i18n";

import { isRetryableJobState, resolveClusterPeers, resolveJobStateTone } from "./ops-utils";

export interface OpsJobsSectionProps {
  clusterStatus: ClusterStatusSnapshot | null;
  refreshingOps: boolean;
  jobsSnapshot: NormalizedOpsJobsSnapshot | null;
  filteredJobs: NormalizedOpsJobsSnapshot["jobs"];
  backlogJobsCount: number;
  failedJobsCount: number;
  totalJobsCount: number;
  jobStateFilter: string;
  jobStateFilterOptions: ReadonlyArray<ToneSelectOption>;
  showQueueBreakdown: boolean;
  retryingJobId: string | null;
  onChangeJobStateFilter: (val: string) => void;
  onToggleQueueBreakdown: (open: boolean) => void;
  onRetryJob: (jobId: string) => void;
}

export function OpsJobsSection({
  clusterStatus,
  refreshingOps,
  jobsSnapshot,
  filteredJobs,
  backlogJobsCount,
  failedJobsCount,
  totalJobsCount,
  jobStateFilter,
  jobStateFilterOptions,
  showQueueBreakdown,
  retryingJobId,
  onChangeJobStateFilter,
  onToggleQueueBreakdown,
  onRetryJob,
}: OpsJobsSectionProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();
  const clusterPeers = resolveClusterPeers(clusterStatus);

  return (
    <div className="space-y-6">
      <ToneSettingsSection
        title={tOps("ops.settings.cluster.title")}
        status={
          clusterStatus ? (
            <ToneBadge tone={clusterStatus.ha_enabled ? "success" : "neutral"}>
              {clusterStatus.ha_enabled
                ? tOps("ops.settings.cluster.haOn")
                : tOps("ops.settings.cluster.standalone")}
            </ToneBadge>
          ) : undefined
        }
        contentClassName="p-0"
      >
        {!clusterStatus ? (
          <p className="px-5 py-4 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {refreshingOps ? t("common.loading") : tOps("ops.settings.ops.clusterUnavailable")}
          </p>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {clusterPeers.map((peer) => (
              <ToneListCell
                key={peer.node_id}
                showChevron={false}
                wrap
                title={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                      {peer.node_id}
                    </span>
                    {peer.self && (
                      <ToneBadge tone="info">{tOps("ops.settings.cluster.selfBadge")}</ToneBadge>
                    )}
                  </span>
                }
                description={
                  peer.peer_url ? (
                    <span className="font-mono text-[length:var(--tone-text-xs)]">
                      {peer.peer_url}
                    </span>
                  ) : undefined
                }
                trailing={
                  <ToneBadge tone={peer.status === "offline" ? "destructive" : "success"}>
                    {formatStatusLabel(peer.status || "online", isZh)}
                  </ToneBadge>
                }
              />
            ))}
          </div>
        )}
      </ToneSettingsSection>

      <ToneSettingsSection
        title={tOps("ops.settings.jobs.title")}
        status={
          jobsSnapshot ? (
            <ToneBadge tone={jobsSnapshot.connected ? "success" : "neutral"}>
              {jobsSnapshot.connected
                ? tOps("ops.settings.jobs.connected")
                : tOps("ops.settings.jobs.disconnected")}
            </ToneBadge>
          ) : undefined
        }
        hint={
          jobsSnapshot ? (
            <span className="tone-tabular">
              {failedJobsCount > 0
                ? isZh
                  ? `共 ${totalJobsCount} 项任务，其中 ${failedJobsCount} 项异常待处理`
                  : `${totalJobsCount} total jobs, ${failedJobsCount} failed`
                : isZh
                  ? `共 ${totalJobsCount} 项任务，队列运行平稳`
                  : `${totalJobsCount} total jobs, queue healthy`}
            </span>
          ) : undefined
        }
        contentClassName="p-0"
        bordered
      >
        {jobsSnapshot && (
          <div className="space-y-3 border-b border-[var(--tone-border-subtle)] px-5 py-3.5">
            <div className="grid gap-4 sm:grid-cols-2">
              <ToneMeter
                value={backlogJobsCount}
                min={0}
                max={Math.max(100, backlogJobsCount)}
                tone="usage"
                size="sm"
                label={tOps("ops.settings.ops.queueBacklog")}
                formatValue={(val, pct) => `${val} (${pct}%)`}
                locale={toneLocale}
              />
              <ToneMeter
                value={failedJobsCount}
                min={0}
                max={Math.max(1, totalJobsCount)}
                tone="usage"
                size="sm"
                label={tOps("ops.settings.ops.failedJobRatio")}
                formatValue={(val, pct) =>
                  totalJobsCount > 0 ? `${val}/${totalJobsCount} (${pct}%)` : "0%"
                }
                locale={toneLocale}
              />
            </div>
            <div className="flex flex-wrap items-start justify-between gap-2 pt-1">
              {Object.keys(jobsSnapshot.queues).length > 0 ? (
                <ToneCollapsible
                  open={showQueueBreakdown}
                  onOpenChange={onToggleQueueBreakdown}
                  className="min-w-0 flex-1"
                  trigger={
                    <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                      {isZh
                        ? `查看各队列底层分布（${Object.keys(jobsSnapshot.queues).length} 个队列）`
                        : `Queue Breakdown (${Object.keys(jobsSnapshot.queues).length} queues)`}
                    </span>
                  }
                >
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {Object.entries(jobsSnapshot.queues).map(([qName, st]) => (
                      <ToneBadge
                        key={qName}
                        tone={st.discarded > 0 ? "warning" : "neutral"}
                        className="tone-tabular font-mono"
                      >
                        {qName} ({isZh ? "待" : "P"}:{st.pending} {isZh ? "行" : "R"}:{st.running}{" "}
                        {isZh ? "死" : "D"}:{st.discarded})
                      </ToneBadge>
                    ))}
                  </div>
                </ToneCollapsible>
              ) : (
                <span />
              )}
              <div className="w-full sm:w-[150px]">
                <ToneSelect
                  size="sm"
                  value={jobStateFilter}
                  onValueChange={onChangeJobStateFilter}
                  options={jobStateFilterOptions}
                  aria-label={isZh ? "按状态筛选任务" : "Filter jobs by state"}
                />
              </div>
            </div>
          </div>
        )}

        {!jobsSnapshot || filteredJobs.length === 0 ? (
          <p className="px-5 py-4 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {tOps("ops.settings.jobs.empty")}
          </p>
        ) : (
          <div className="w-full max-w-full overflow-x-auto">
            <ToneTable bordered={false} density="compact">
              <ToneTableHeader>
                <ToneTableRow>
                  <ToneTableHead>{tOps("ops.settings.ops.jobColKind")}</ToneTableHead>
                  <ToneTableHead>{tOps("ops.settings.ops.jobColState")}</ToneTableHead>
                  <ToneTableHead>{tOps("ops.settings.ops.jobColQueue")}</ToneTableHead>
                  <ToneTableHead className="text-right" />
                </ToneTableRow>
              </ToneTableHeader>
              <ToneTableBody>
                {filteredJobs.map((job) => {
                  const canRetry = isRetryableJobState(job.state);
                  const stateTone = resolveJobStateTone(job.state);
                  return (
                    <ToneTableRow key={job.id}>
                      <ToneTableCell className="max-w-[240px]">
                        <div className="truncate font-mono font-semibold text-[var(--tone-ink)]">
                          {job.kind}
                        </div>
                        {job.last_error && (
                          <div className="truncate text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]">
                            {job.last_error}
                          </div>
                        )}
                      </ToneTableCell>
                      <ToneTableCell>
                        <ToneBadge tone={stateTone}>{formatStatusLabel(job.state, isZh)}</ToneBadge>
                      </ToneTableCell>
                      <ToneTableCell className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        <span className="font-mono">{job.queue}</span>
                        <span className="ml-2">
                          ({job.attempt}/{job.max_attempts})
                        </span>
                      </ToneTableCell>
                      <ToneTableCell className="text-right">
                        {canRetry && (
                          <ToneButton
                            variant="secondary"
                            size="xs"
                            loading={retryingJobId === job.id}
                            onClick={() => onRetryJob(job.id)}
                          >
                            <RotateCcw
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {tOps("ops.settings.jobs.retryBtn")}
                          </ToneButton>
                        )}
                      </ToneTableCell>
                    </ToneTableRow>
                  );
                })}
              </ToneTableBody>
            </ToneTable>
          </div>
        )}
      </ToneSettingsSection>
    </div>
  );
}
