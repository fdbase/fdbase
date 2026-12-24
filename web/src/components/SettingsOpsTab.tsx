import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneSlideToConfirm } from "@/components/ui/glass";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import type { ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { apiKb, type KBRefineryStatusResponse } from "@/lib/api-kb";
import { apiOps, type ClusterStatusSnapshot, type OrgUserItem, useOpsT } from "@/lib/api-ops";
import {
  apiSettingsOps,
  formatStatusLabel,
  type NormalizedOpsJobsSnapshot,
  type OpsHealthOverview,
} from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type {
  AuthMeResponse,
  BackupDryRunResult,
  BackupRecord,
  BackupVerifyResult,
  DSAREraseResponse,
  DSARExportResponse,
  SpaceSummary,
} from "@/types";

import { OpsBackupsSection } from "./settings/ops/OpsBackupsSection";
import { OpsDiagnosticsSection } from "./settings/ops/OpsDiagnosticsSection";
import { OpsHealthSection } from "./settings/ops/OpsHealthSection";
import { OpsJobsSection } from "./settings/ops/OpsJobsSection";
import {
  buildGdprUserOptions,
  computeJobMetrics,
  computeStorageBudgetBytes,
  computeTotalBackupBytes,
  filterOpsJobs,
  formatResolvedUserDisplay,
  type OpsSection,
} from "./settings/ops/ops-utils";

export interface SettingsOpsTabProps {
  auth: AuthMeResponse | null;
  authDisabled?: boolean;
  spaces?: SpaceSummary[];
  refreshTick?: number;
}

function triggerJsonDownload(data: DSARExportResponse) {
  const jsonBlob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(jsonBlob);
  const a = document.createElement("a");
  a.href = url;
  const stamp = new Date().toISOString().slice(0, 10);
  a.download = `fdbase-dsar-export-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function SettingsOpsTab({
  auth,
  authDisabled = false,
  spaces,
  refreshTick = 0,
}: SettingsOpsTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  const isAdmin = Boolean(
    authDisabled || auth?.user.role === "owner" || auth?.user.role === "admin",
  );
  const [section, setSection] = useState<OpsSection>(isAdmin ? "health" : "diagnostics");
  const [healthOverview, setHealthOverview] = useState<OpsHealthOverview | null>(null);
  const [copyingSnapshot, setCopyingSnapshot] = useState(false);
  const [showHealthDiagnostics, setShowHealthDiagnostics] = useState(false);
  const [showBackupTechDetails, setShowBackupTechDetails] = useState(false);
  const [showQueueBreakdown, setShowQueueBreakdown] = useState(false);
  const [showMetricsEndpoint, setShowMetricsEndpoint] = useState(false);

  const [downloadingBundle, setDownloadingBundle] = useState(false);
  const [targetUserIdDraft, setTargetUserIdDraft] = useState<string | null>(null);
  const targetUserId = targetUserIdDraft ?? auth?.user.id ?? "";
  const [gdprUsers, setGdprUsers] = useState<OrgUserItem[]>([]);
  const [gdprCustomMode, setGdprCustomMode] = useState(false);
  const [exportingDsar, setExportingDsar] = useState(false);
  const [lastExport, setLastExport] = useState<DSARExportResponse | null>(null);

  const [eraseConfirmOpen, setEraseConfirmOpen] = useState(false);
  const [erasingDsar, setErasingDsar] = useState(false);
  const [eraseCert, setEraseCert] = useState<DSAREraseResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  // PG17 Backups & Restore Verification
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [backupLabel, setBackupLabel] = useState("");
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [verifyingBackupId, setVerifyingBackupId] = useState<string | null>(null);
  const [dryRunningBackupId, setDryRunningBackupId] = useState<string | null>(null);
  const [verifyResults, setVerifyResults] = useState<Record<string, BackupVerifyResult>>({});
  const [dryRunResults, setDryRunResults] = useState<Record<string, BackupDryRunResult>>({});
  const [deleteBackupTarget, setDeleteBackupTarget] = useState<BackupRecord | null>(null);
  const [deletingBackup, setDeletingBackup] = useState(false);

  // Document Refinery (Kreuzberg / Tier-0 Builtin) status — gated by ui-manifest / capability
  const { refineryEnabled } = useShellCapabilities();
  const [refineryStatus, setRefineryStatus] = useState<KBRefineryStatusResponse | null>(null);
  const refinerySpaceSlug = spaces?.[0]?.slug || "org-all";

  // Ops Jobs Queue & HA Cluster
  const [jobsSnapshot, setJobsSnapshot] = useState<NormalizedOpsJobsSnapshot | null>(null);
  const [jobStateFilter, setJobStateFilter] = useState("all");
  const [clusterStatus, setClusterStatus] = useState<ClusterStatusSnapshot | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);

  const metricsUrl = useMemo(() => {
    if (typeof window === "undefined") return "/metrics";
    return `${window.location.origin}/metrics`;
  }, []);

  const sectionOptions = useMemo<ReadonlyArray<ToneSegmentedOption<OpsSection>>>(() => {
    const items: Array<ToneSegmentedOption<OpsSection>> = [];
    if (isAdmin) {
      items.push(
        { value: "health", label: isZh ? "系统体检" : "Health" },
        { value: "backups", label: tOps("ops.settings.ops.navBackups") },
        { value: "jobs", label: tOps("ops.settings.ops.navJobs") },
      );
    }
    items.push({ value: "diagnostics", label: tOps("ops.settings.ops.navDiagnostics") });
    return items;
  }, [isAdmin, isZh, tOps]);

  const resolvedUserId = targetUserId.trim() || auth?.user.id || "";
  const totalBackupBytes = useMemo(() => computeTotalBackupBytes(backups), [backups]);
  const { backlogJobsCount, failedJobsCount, totalJobsCount } = useMemo(
    () => computeJobMetrics(jobsSnapshot),
    [jobsSnapshot],
  );
  const filteredJobs = useMemo(
    () => filterOpsJobs(jobsSnapshot, jobStateFilter),
    [jobStateFilter, jobsSnapshot],
  );
  const [opsRefreshTick, setOpsRefreshTick] = useState(0);
  const [opsLoadedTick, setOpsLoadedTick] = useState(-1);
  const effectiveRefreshTick = refreshTick + opsRefreshTick;
  const refreshingOps = opsLoadedTick !== effectiveRefreshTick;

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const reloadEnterpriseOps = useCallback(() => {
    setError(null);
    setOpsRefreshTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const tick = effectiveRefreshTick;
    void Promise.allSettled([
      isAdmin ? api.listBackups() : Promise.resolve([]),
      isAdmin ? apiSettingsOps.listOpsJobsNormalized({ limit: 100 }) : Promise.resolve(null),
      isAdmin ? apiOps.getClusterStatus() : Promise.resolve(null),
      isAdmin ? apiOps.listUsers().catch(() => []) : Promise.resolve([]),
      isAdmin ? apiSettingsOps.getOpsHealthOverview().catch(() => null) : Promise.resolve(null),
      isAdmin && refineryEnabled
        ? apiKb.getRefineryStatus(refinerySpaceSlug).catch(() => null)
        : Promise.resolve(null),
    ])
      .then(([backupRes, jobsRes, clusterRes, usersRes, healthRes, refineryRes]) => {
        if (!active) return;
        if (backupRes.status === "fulfilled") setBackups(backupRes.value);
        if (jobsRes.status === "fulfilled" && jobsRes.value) setJobsSnapshot(jobsRes.value);
        if (clusterRes.status === "fulfilled" && clusterRes.value) {
          setClusterStatus(clusterRes.value);
        }
        if (usersRes.status === "fulfilled") {
          setGdprUsers(usersRes.value);
        }
        if (healthRes.status === "fulfilled" && healthRes.value) {
          setHealthOverview(healthRes.value);
        }
        if (refineryEnabled && refineryRes.status === "fulfilled" && refineryRes.value) {
          setRefineryStatus(refineryRes.value);
        } else if (!refineryEnabled) {
          setRefineryStatus(null);
        }
        const firstRejected = [backupRes, jobsRes, clusterRes].find(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        if (firstRejected) {
          setError(
            formatHumanError(firstRejected.reason, tRef.current, "settings.loadFailed").message,
          );
        }
      })
      .finally(() => {
        if (active) setOpsLoadedTick(tick);
      });
    return () => {
      active = false;
    };
  }, [isAdmin, effectiveRefreshTick, refineryEnabled, refinerySpaceSlug]);

  async function handleRetryJob(jobId: string) {
    if (retryingJobId) return;
    setRetryingJobId(jobId);
    setError(null);
    try {
      const updated = await apiOps.retryOpsJob(jobId);
      setJobsSnapshot((prev) =>
        prev
          ? {
              ...prev,
              jobs: prev.jobs.map((j) => (j.id === jobId ? { ...j, ...updated } : j)),
            }
          : prev,
      );
      toneToast.success(tOps("ops.settings.jobs.retriedToast"));
    } catch (err) {
      setError(formatHumanError(err, t).message);
    } finally {
      setRetryingJobId(null);
    }
  }

  async function handleCopyDiagnosticsSnapshot() {
    if (copyingSnapshot) return;
    setCopyingSnapshot(true);
    setError(null);
    try {
      const snap = await apiSettingsOps.getOpsDiagnosticsSnapshot();
      const text = JSON.stringify(snap, null, 2);
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        toneToast.success(
          isZh ? "已复制脱敏诊断快照 JSON 到剪贴板" : "Copied redacted diagnostics snapshot JSON",
        );
      } else {
        const blob = new Blob([text], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `fdbase-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 5000);
        toneToast.success(
          isZh ? "已下载脱敏诊断快照 JSON" : "Downloaded diagnostics snapshot JSON",
        );
      }
    } catch (err) {
      setError(formatHumanError(err, t).message);
    } finally {
      setCopyingSnapshot(false);
    }
  }

  async function handleConfirmDeleteBackup() {
    if (!deleteBackupTarget || deletingBackup) return;
    const target = deleteBackupTarget;
    setDeletingBackup(true);
    try {
      await apiSettingsOps.deleteBackup(target.id);
      setBackups((prev) => prev.filter((b) => b.id !== target.id));
      setDeleteBackupTarget(null);
      toneToast.success(
        isZh
          ? `已删除备份快照 ${target.label || target.id}`
          : `Deleted backup ${target.label || target.id}`,
      );
    } catch (err) {
      setError(formatHumanError(err, t, "settings.deleteFailed").message);
      setDeleteBackupTarget(null);
    } finally {
      setDeletingBackup(false);
    }
  }

  async function handleDownloadBundle() {
    setDownloadingBundle(true);
    setError(null);
    try {
      const { blob, filename } = await api.downloadSupportBundle();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      toneToast.success(t("dashboard.ops.bundleReady", { filename }));
    } catch (err) {
      setError(formatHumanError(err, t, "dashboard.ops.bundleFailed").message);
    } finally {
      setDownloadingBundle(false);
    }
  }

  async function handleExportDsar() {
    setExportingDsar(true);
    setError(null);
    try {
      const data = await api.exportGdprDsar(resolvedUserId);
      setLastExport(data);
      triggerJsonDownload(data);
      toneToast.success(t("settings.ops.exportedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "settings.ops.exportFailed").message);
    } finally {
      setExportingDsar(false);
    }
  }

  async function handleEraseDsar() {
    if (!resolvedUserId) return;
    setErasingDsar(true);
    setError(null);
    try {
      const cert = await api.eraseGdprDsar(resolvedUserId);
      setEraseCert(cert);
      setEraseConfirmOpen(false);
      toneToast.success(t("settings.ops.erasedToast", { id: cert.certificate_id }));
    } catch (err) {
      const msg = formatHumanError(err, t, "settings.ops.eraseFailed").message;
      setError(msg);
      toneToast.error(msg);
      setEraseConfirmOpen(false);
    } finally {
      setErasingDsar(false);
    }
  }

  async function handleCreateBackup() {
    if (creatingBackup) return;
    setCreatingBackup(true);
    setError(null);
    try {
      const created = await api.createBackup(backupLabel.trim());
      setBackups((prev) => [created, ...prev]);
      setBackupLabel("");
      toneToast.success(t("settings.ops.backup.createdToast", { id: created.id || "snapshot" }));
    } catch (err) {
      setError(formatHumanError(err, t).message);
    } finally {
      setCreatingBackup(false);
    }
  }

  async function handleVerifyBackup(id: string) {
    if (verifyingBackupId) return;
    setVerifyingBackupId(id);
    setError(null);
    try {
      const res = await api.verifyBackup(id);
      setVerifyResults((prev) => ({ ...prev, [id]: res }));
      if (res.valid) {
        toneToast.success(
          t("settings.ops.backup.verifyOk", { tables: String(res.table_count ?? 0) }),
        );
      } else {
        toneToast.error(
          t("settings.ops.backup.verifyFail", { error: res.error || "checksum mismatch" }),
        );
      }
    } catch (err) {
      setError(formatHumanError(err, t).message);
    } finally {
      setVerifyingBackupId(null);
    }
  }

  async function handleDryRunRestore(id: string) {
    if (dryRunningBackupId) return;
    setDryRunningBackupId(id);
    setError(null);
    try {
      const res = await api.dryRunRestoreBackup(id);
      setDryRunResults((prev) => ({ ...prev, [id]: res }));
      if (res.valid && res.compatible) {
        toneToast.success(t("settings.ops.backup.dryRunOk", { tables: String(res.table_count) }));
      } else {
        toneToast.error(
          t("settings.ops.backup.dryRunFail", { error: res.error || "incompatible snapshot" }),
        );
      }
    } catch (err) {
      setError(formatHumanError(err, t).message);
    } finally {
      setDryRunningBackupId(null);
    }
  }

  function handleBackupKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleCreateBackup();
    }
  }

  const gdprUserOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => buildGdprUserOptions(gdprUsers, tOps("ops.settings.ops.gdprCustomUuid")),
    [gdprUsers, tOps],
  );

  const resolvedUserDisplay = useMemo(
    () => formatResolvedUserDisplay(resolvedUserId, gdprUsers, auth?.user),
    [auth?.user, gdprUsers, resolvedUserId],
  );

  const jobStateFilterOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: isZh ? "全部状态" : "All States" },
      { value: "pending", label: formatStatusLabel("pending", isZh) },
      { value: "running", label: formatStatusLabel("running", isZh) },
      { value: "retryable", label: formatStatusLabel("retryable", isZh) },
      { value: "discarded", label: formatStatusLabel("discarded", isZh) },
      { value: "completed", label: formatStatusLabel("completed", isZh) },
    ],
    [isZh],
  );

  const realStorageBudgetBytes = useMemo(
    () => computeStorageBudgetBytes(healthOverview, totalBackupBytes),
    [healthOverview, totalBackupBytes],
  );

  return (
    <div className="min-w-0 space-y-5">
      <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
        <ToneSegmentedControl
          size="sm"
          options={sectionOptions}
          value={section}
          onChange={setSection}
          aria-label={t("settings.tab.ops")}
        />
      </div>

      {error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "加载系统运维状态失败" : "Failed to load operations status"}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton variant="secondary" size="xs" onClick={reloadEnterpriseOps}>
              {tOps("ops.settings.ops.retryBtn")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* SECTION 0: Real-time System Health, Storage Watermark & Kreuzberg Refinery */}
      {section === "health" && isAdmin && (
        <OpsHealthSection
          healthOverview={healthOverview}
          backupsCount={backups.length}
          totalBackupBytes={totalBackupBytes}
          backlogJobsCount={backlogJobsCount}
          failedJobsCount={failedJobsCount}
          refineryEnabled={refineryEnabled}
          refineryStatus={refineryStatus}
          copyingSnapshot={copyingSnapshot}
          showHealthDiagnostics={showHealthDiagnostics}
          onToggleHealthDiagnostics={setShowHealthDiagnostics}
          onCopyDiagnosticsSnapshot={() => void handleCopyDiagnosticsSnapshot()}
        />
      )}

      {/* SECTION 1: PG17 Backups */}
      {section === "backups" && isAdmin && (
        <OpsBackupsSection
          backups={backups}
          backupLabel={backupLabel}
          creatingBackup={creatingBackup}
          totalBackupBytes={totalBackupBytes}
          realStorageBudgetBytes={realStorageBudgetBytes}
          verifyingBackupId={verifyingBackupId}
          dryRunningBackupId={dryRunningBackupId}
          verifyResults={verifyResults}
          dryRunResults={dryRunResults}
          showBackupTechDetails={showBackupTechDetails}
          onChangeBackupLabel={setBackupLabel}
          onBackupKeyDown={handleBackupKeyDown}
          onCreateBackup={() => void handleCreateBackup()}
          onVerifyBackup={(id) => void handleVerifyBackup(id)}
          onDryRunRestore={(id) => void handleDryRunRestore(id)}
          onRequestDeleteBackup={setDeleteBackupTarget}
          onToggleBackupTechDetails={setShowBackupTechDetails}
        />
      )}

      {/* SECTION 4: Background Jobs Queue & HA Cluster */}
      {section === "jobs" && isAdmin && (
        <OpsJobsSection
          clusterStatus={clusterStatus}
          refreshingOps={refreshingOps}
          jobsSnapshot={jobsSnapshot}
          filteredJobs={filteredJobs}
          backlogJobsCount={backlogJobsCount}
          failedJobsCount={failedJobsCount}
          totalJobsCount={totalJobsCount}
          jobStateFilter={jobStateFilter}
          jobStateFilterOptions={jobStateFilterOptions}
          showQueueBreakdown={showQueueBreakdown}
          retryingJobId={retryingJobId}
          onChangeJobStateFilter={setJobStateFilter}
          onToggleQueueBreakdown={setShowQueueBreakdown}
          onRetryJob={(id) => void handleRetryJob(id)}
        />
      )}

      {/* SECTION 5: Diagnostics & GDPR */}
      {section === "diagnostics" && (
        <OpsDiagnosticsSection
          auth={auth}
          isAdmin={isAdmin}
          metricsUrl={metricsUrl}
          showMetricsEndpoint={showMetricsEndpoint}
          copyingSnapshot={copyingSnapshot}
          downloadingBundle={downloadingBundle}
          gdprUsers={gdprUsers}
          gdprUserOptions={gdprUserOptions}
          gdprCustomMode={gdprCustomMode}
          targetUserId={targetUserId}
          resolvedUserId={resolvedUserId}
          exportingDsar={exportingDsar}
          lastExport={lastExport}
          eraseCert={eraseCert}
          onToggleMetricsEndpoint={setShowMetricsEndpoint}
          onCopyDiagnosticsSnapshot={() => void handleCopyDiagnosticsSnapshot()}
          onDownloadBundle={() => void handleDownloadBundle()}
          onUseCurrentUser={(userId) => {
            setGdprCustomMode(false);
            setTargetUserIdDraft(userId);
          }}
          onSelectGdprUser={(val) => {
            if (val === "__custom__") {
              setGdprCustomMode(true);
            } else {
              setTargetUserIdDraft(val);
            }
          }}
          onChangeTargetUserId={setTargetUserIdDraft}
          onExportDsar={() => void handleExportDsar()}
          onDownloadLastExport={triggerJsonDownload}
          onOpenEraseConfirm={() => setEraseConfirmOpen(true)}
        />
      )}

      {/* GDPR Permanent Erasure Slide-to-Confirm Dialog */}
      <ToneDialog
        open={eraseConfirmOpen}
        onClose={() => {
          if (!erasingDsar) setEraseConfirmOpen(false);
        }}
        closeDisabled={erasingDsar}
        title={t("settings.ops.eraseTitle")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <ToneButton
            variant="secondary"
            size="sm"
            disabled={erasingDsar}
            onClick={() => setEraseConfirmOpen(false)}
          >
            {t("common.cancel")}
          </ToneButton>
        }
      >
        <div className="space-y-4">
          <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
            {t("settings.ops.eraseConfirm")}
          </p>
          {resolvedUserDisplay && (
            <ToneCallout tone="warning" title={null} locale={toneLocale}>
              <span className="font-mono text-[length:var(--tone-text-xs)]">
                {tOps("ops.settings.ops.gdprEraseTarget", { target: resolvedUserDisplay })}
              </span>
            </ToneCallout>
          )}
          <ToneSlideToConfirm
            size="md"
            disabled={erasingDsar || !resolvedUserId}
            locale={toneLocale}
            ariaLabel={t("settings.ops.eraseTitle")}
            label={tOps("ops.settings.ops.gdprSlideLabel")}
            onConfirm={handleEraseDsar}
          />
        </div>
      </ToneDialog>

      <ToneConfirmDialog
        open={deleteBackupTarget !== null}
        onClose={() => {
          if (!deletingBackup) setDeleteBackupTarget(null);
        }}
        onConfirm={() => void handleConfirmDeleteBackup()}
        title={isZh ? "删除备份快照" : "Delete Backup Snapshot"}
        message={
          deleteBackupTarget
            ? isZh
              ? `确定永久删除备份快照「${deleteBackupTarget.label || deleteBackupTarget.id}」？此操作不可恢复。`
              : `Permanently delete backup snapshot "${deleteBackupTarget.label || deleteBackupTarget.id}"?`
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingBackup}
        locale={toneLocale}
      />
    </div>
  );
}

export default SettingsOpsTab;
