import {
  Activity,
  CheckCircle2,
  Copy,
  Database,
  DatabaseBackup,
  Download,
  ExternalLink,
  FileJson,
  HardDrive,
  Play,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDescriptions } from "@/components/ui/descriptions";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneSlideToConfirm } from "@/components/ui/glass";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneKpiCard } from "@/components/ui/kpi-card";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneMeter } from "@/components/ui/meter";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { toneToast } from "@/components/ui/toaster";
import { apiKb, type KBRefineryStatusResponse } from "@/lib/api-kb";
import { useShellCapabilities } from "@/shell/plugin-registry";
import { apiOps, type ClusterStatusSnapshot, type OrgUserItem, useOpsT } from "@/lib/api-ops";
import {
  apiSettingsOps,
  formatStatusLabel,
  type NormalizedOpsJobsSnapshot,
  type OpsHealthOverview,
} from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type {
  AuthMeResponse,
  BackupDryRunResult,
  BackupRecord,
  BackupVerifyResult,
  DSAREraseResponse,
  DSARExportResponse,
  SpaceSummary,
} from "@/types";

export interface SettingsOpsTabProps {
  auth: AuthMeResponse | null;
  authDisabled?: boolean;
  spaces?: SpaceSummary[];
  refreshTick?: number;
}

type OpsSection = "health" | "backups" | "jobs" | "diagnostics";

const METRIC_HIGHLIGHTS = [
  "fdbase_http_requests_total",
  "fdbase_http_request_duration_seconds",
  "fdbase_memory_admission_budget_mb",
  "fdbase_approvals_pending",
  "fdbase_disk_used_ratio",
] as const;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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
  const totalBackupBytes = useMemo(
    () =>
      backups.reduce(
        (sum, item) => sum + (Number.isFinite(item.size_bytes) ? Math.max(0, item.size_bytes) : 0),
        0,
      ),
    [backups],
  );
  const backlogJobsCount = useMemo(
    () => (jobsSnapshot ? jobsSnapshot.total.pending + jobsSnapshot.total.retryable : 0),
    [jobsSnapshot],
  );
  const failedJobsCount = useMemo(
    () =>
      jobsSnapshot
        ? Math.max(
            jobsSnapshot.total.discarded,
            jobsSnapshot.jobs.filter(
              (job) => job.state === "discarded" || job.state === "failed" || job.state === "dead",
            ).length,
          )
        : 0,
    [jobsSnapshot],
  );
  const totalJobsCount = useMemo(
    () => (jobsSnapshot ? Math.max(jobsSnapshot.total.total, jobsSnapshot.jobs.length) : 0),
    [jobsSnapshot],
  );
  const filteredJobs = useMemo(() => {
    if (!jobsSnapshot) return [];
    if (jobStateFilter === "all") return jobsSnapshot.jobs;
    return jobsSnapshot.jobs.filter((j) => j.state === jobStateFilter);
  }, [jobStateFilter, jobsSnapshot]);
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

  // --- Backup handlers ---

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

  const gdprUserOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const opts: ToneSelectOption[] = gdprUsers.map((u) => ({
      value: u.id,
      label: u.display_name
        ? `${u.display_name} (@${u.username})${u.email ? ` — ${u.email}` : ""}`
        : `@${u.username}${u.email ? ` — ${u.email}` : ""}`,
    }));
    opts.push({ value: "__custom__", label: tOps("ops.settings.ops.gdprCustomUuid") });
    return opts;
  }, [gdprUsers, tOps]);

  const resolvedUserDisplay = useMemo(() => {
    const matched = gdprUsers.find((u) => u.id === resolvedUserId);
    if (matched) {
      return `${matched.display_name || matched.username} (@${matched.username}${matched.email ? `, ${matched.email}` : ""}) [${matched.id}]`;
    }
    if (auth?.user && auth.user.id === resolvedUserId) {
      return `${auth.user.display_name || auth.user.username} (@${auth.user.username}) [${auth.user.id}]`;
    }
    return resolvedUserId;
  }, [auth, gdprUsers, resolvedUserId]);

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

  const realStorageBudgetBytes = useMemo(() => {
    if (healthOverview && healthOverview.storage.total_bytes > 0) {
      return healthOverview.storage.total_bytes;
    }
    return Math.max(1024 * 1024 * 1024, totalBackupBytes);
  }, [healthOverview, totalBackupBytes]);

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

      {/* SECTION 0: Real-time System Health & Storage Watermark */}
      {section === "health" && isAdmin && (
        <div className="space-y-5">
          {/* L0 Summary KPIs: calm, human-readable operational posture */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <ToneKpiCard
              label={isZh ? "核心服务" : "Core Service"}
              value={
                healthOverview?.database.connected
                  ? isZh
                    ? "运行正常"
                    : "Healthy"
                  : isZh
                    ? "连接中断"
                    : "Offline"
              }
              comparison={
                healthOverview?.overall_status === "critical" ||
                healthOverview?.overall_status === "degraded"
                  ? formatStatusLabel(healthOverview.overall_status, isZh)
                  : isZh
                    ? "数据库在线"
                    : "Database online"
              }
              icon={
                <Database className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              }
            />
            <ToneKpiCard
              label={isZh ? "存储空间" : "Storage"}
              value={
                healthOverview && healthOverview.storage.total_bytes > 0
                  ? `${healthOverview.storage.used_percent.toFixed(1)}%`
                  : "—"
              }
              comparison={
                healthOverview && healthOverview.storage.free_bytes > 0
                  ? `${isZh ? "可用" : "Free"} ${formatBytes(healthOverview.storage.free_bytes)}`
                  : undefined
              }
              icon={
                <HardDrive className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              }
            />
            <ToneKpiCard
              label={isZh ? "数据备份" : "Backups"}
              value={
                backups.length > 0
                  ? `${backups.length} ${isZh ? "份" : ""}`.trim()
                  : isZh
                    ? "暂无"
                    : "None"
              }
              comparison={
                backups.length > 0
                  ? formatBytes(totalBackupBytes)
                  : isZh
                    ? "建议定期备份"
                    : "Create a backup"
              }
              icon={
                <DatabaseBackup
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
            <ToneKpiCard
              label={isZh ? "后台任务与安全" : "Jobs & Security"}
              value={
                failedJobsCount > 0
                  ? isZh
                    ? `${failedJobsCount} 项异常`
                    : `${failedJobsCount} Failed`
                  : healthOverview?.security.master_key_secure
                    ? isZh
                      ? "一切正常"
                      : "All Clear"
                    : healthOverview?.security.master_key_present
                      ? isZh
                        ? "权限待收紧"
                        : "Check Perms"
                      : isZh
                        ? "运行正常"
                        : "Healthy"
              }
              comparison={
                failedJobsCount > 0
                  ? isZh
                    ? "前往后台任务处理"
                    : "Review in Jobs tab"
                  : backlogJobsCount > 0
                    ? isZh
                      ? `${backlogJobsCount} 项排队中`
                      : `${backlogJobsCount} queued`
                    : isZh
                      ? "无异常积压"
                      : "No backlog"
              }
              icon={
                <ShieldCheck
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
          </div>

          {healthOverview && (
            <ToneSettingsSection
              title={isZh ? "存储空间概览" : "Storage Overview"}
              status={
                <ToneBadge
                  tone={
                    healthOverview.overall_status === "critical"
                      ? "destructive"
                      : healthOverview.overall_status === "degraded"
                        ? "warning"
                        : "success"
                  }
                >
                  {formatStatusLabel(healthOverview.overall_status, isZh)}
                </ToneBadge>
              }
              footer={
                <div className="flex w-full flex-wrap items-center justify-end gap-2">
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    loading={copyingSnapshot}
                    onClick={() => void handleCopyDiagnosticsSnapshot()}
                  >
                    <Copy
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {isZh ? "一键复制诊断快照" : "Copy Diagnostics Snapshot"}
                  </ToneButton>
                </div>
              }
            >
              <div className="space-y-4">
                {healthOverview.storage.total_bytes > 0 && (
                  <ToneMeter
                    value={healthOverview.storage.used_bytes}
                    min={0}
                    max={healthOverview.storage.total_bytes}
                    tone="usage"
                    size="sm"
                    label={isZh ? "数据卷存储占用" : "Data Volume Storage"}
                    formatValue={() =>
                      `${formatBytes(healthOverview.storage.used_bytes)} / ${formatBytes(healthOverview.storage.total_bytes)} (${healthOverview.storage.used_percent.toFixed(1)}%)`
                    }
                    locale={toneLocale}
                  />
                )}
              </div>
            </ToneSettingsSection>
          )}

          {/* L2 Collapsible: Full Engineering Diagnostics & Infrastructure Internals */}
          {(healthOverview || refineryEnabled) && (
            <ToneCollapsible
              variant="bordered"
              open={showHealthDiagnostics}
              onOpenChange={setShowHealthDiagnostics}
              trigger={
                <span className="inline-flex items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-secondary)]">
                  <Activity
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>
                    {isZh
                      ? refineryEnabled
                        ? "系统诊断与底层参数（数据库、运行时、安全权限与文档解析引擎）"
                        : "系统诊断与底层参数（数据库、运行时与安全权限）"
                      : refineryEnabled
                        ? "System Diagnostics & Technical Details (Database, Runtime, Security & Refinery)"
                        : "System Diagnostics & Technical Details (Database, Runtime & Security)"}
                  </span>
                </span>
              }
            >
              <div className="space-y-5 pt-2">
                {healthOverview && (
                  <div className="space-y-4">
                    <ToneDescriptions
                      bordered={false}
                      columns={4}
                      items={[
                        {
                          id: "pg-latency",
                          label: isZh ? "PG17 数据库" : "PostgreSQL 17",
                          value: healthOverview.database.connected
                            ? `${healthOverview.database.latency_ms} ms${healthOverview.database.pg_version ? ` (v${healthOverview.database.pg_version.split(" ")[0]})` : ""}`
                            : isZh
                              ? "未连接"
                              : "Offline",
                          mono: true,
                        },
                        {
                          id: "go-heap",
                          label: isZh ? "Go 堆内存 / 协程" : "Go Heap / Goroutines",
                          value: `${healthOverview.runtime.heap_alloc_mb.toFixed(1)} MB (${healthOverview.runtime.goroutines} goroutines)`,
                          mono: true,
                        },
                        {
                          id: "sec-uid",
                          label: isZh ? "进程权限与密钥模式" : "Process UID & Key Mode",
                          value: `UID ${healthOverview.security.process_uid}${healthOverview.security.master_key_mode ? ` (${healthOverview.security.master_key_mode})` : ""}`,
                          mono: true,
                        },
                        {
                          id: "ver",
                          label: isZh ? "服务版本" : "Version",
                          value: healthOverview.runtime.version,
                          mono: true,
                        },
                        {
                          id: "go",
                          label: "Go Runtime",
                          value: healthOverview.runtime.go_version,
                          mono: true,
                        },
                        {
                          id: "bk",
                          label: isZh ? "备份占用" : "Backups Size",
                          value: `${formatBytes(healthOverview.storage.backups_bytes)} (${healthOverview.storage.backups_count})`,
                          mono: true,
                        },
                        {
                          id: "ha",
                          label: isZh ? "集群节点" : "HA Nodes",
                          value: `${healthOverview.subsystems.ha_nodes_online} ${isZh ? "在线" : "online"}`,
                        },
                      ]}
                    />

                    {healthOverview.database.max_conns > 0 && (
                      <ToneMeter
                        value={healthOverview.database.acquired_conns}
                        min={0}
                        max={healthOverview.database.max_conns}
                        tone="usage"
                        size="sm"
                        label={isZh ? "PG17 连接池占用" : "PG17 Pool Utilization"}
                        formatValue={() =>
                          `${healthOverview.database.acquired_conns} / ${healthOverview.database.max_conns} (${isZh ? "空闲" : "idle"} ${healthOverview.database.idle_conns})`
                        }
                        locale={toneLocale}
                      />
                    )}
                  </div>
                )}

                {/* Document Refinery (Kreuzberg MIT / Tier-0 Builtin) — only rendered when ext-refinery capability is active */}
                {refineryEnabled && (
                  <div className="space-y-3 border-t border-[var(--tone-border-subtle)] pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                        {isZh
                          ? "文档精炼引擎 (Refinery / Kreuzberg)"
                          : "Document Refinery (Kreuzberg)"}
                      </span>
                      {refineryStatus && (
                        <ToneBadge
                          tone={
                            refineryStatus.sidecar_configured
                              ? refineryStatus.sidecar_healthy
                                ? "success"
                                : "warning"
                              : "neutral"
                          }
                        >
                          {refineryStatus.sidecar_configured
                            ? refineryStatus.sidecar_healthy
                              ? isZh
                                ? "Kreuzberg 边车在线"
                                : "Kreuzberg Sidecar Online"
                              : isZh
                                ? "Kreuzberg 边车降级"
                                : "Kreuzberg Sidecar Degraded"
                            : isZh
                              ? "Tier-0 内置模式"
                              : "Tier-0 Built-in"}
                        </ToneBadge>
                      )}
                    </div>
                    <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
                      {isZh
                        ? "默认内置纯 Go Tier-0 文本/HTML/PDF 提取；可选配无状态 Kreuzberg MIT 边车（FDBASE_REFINERY_ENGINE=kreuzberg / FDBASE_REFINERY_URL）开启高精度 OCR 与版面解析。"
                        : "Uses built-in pure-Go Tier-0 extraction by default; configure stateless Kreuzberg MIT sidecar (FDBASE_REFINERY_ENGINE=kreuzberg, FDBASE_REFINERY_URL) for high-precision OCR & layout parsing."}
                    </p>
                    <ToneDescriptions
                      bordered={false}
                      columns={4}
                      items={[
                        {
                          id: "refinery-engine",
                          label: isZh ? "推荐边车引擎" : "Default Sidecar",
                          value: "kreuzberg (MIT)",
                          mono: true,
                        },
                        {
                          id: "refinery-env",
                          label: isZh ? "配置环境变量" : "Config Env",
                          value: "FDBASE_REFINERY_URL",
                          mono: true,
                        },
                        {
                          id: "refinery-indexed",
                          label: isZh ? "已索引文件" : "Indexed Files",
                          value: String(refineryStatus?.counts.indexed ?? 0),
                          mono: true,
                        },
                        {
                          id: "refinery-pending",
                          label: isZh ? "排队 / 异常" : "Queued / Failed",
                          value: `${(refineryStatus?.counts.queued ?? 0) + (refineryStatus?.counts.parsing ?? 0)} / ${refineryStatus?.counts.failed ?? 0}`,
                          mono: true,
                        },
                      ]}
                    />
                  </div>
                )}
              </div>
            </ToneCollapsible>
          )}
        </div>
      )}

      {/* SECTION 1: PG17 Backups */}
      {section === "backups" && isAdmin && (
        <ToneSettingsSection title={t("settings.ops.backup.title")}>
          <div className="space-y-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="flex-1">
                <ToneInput
                  size="sm"
                  value={backupLabel}
                  onChange={(e) => setBackupLabel(e.target.value)}
                  onKeyDown={handleBackupKeyDown}
                  placeholder={t("settings.ops.backup.labelPlaceholder")}
                  aria-label={t("settings.ops.backup.labelPlaceholder")}
                />
              </div>
              <ToneButton
                variant="primary"
                size="sm"
                loading={creatingBackup}
                onClick={() => void handleCreateBackup()}
              >
                <DatabaseBackup
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {creatingBackup
                  ? t("settings.ops.backup.creating")
                  : t("settings.ops.backup.createBtn")}
              </ToneButton>
            </div>

            {backups.length === 0 ? (
              <p className="py-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("settings.ops.backup.empty")}
              </p>
            ) : (
              <>
                <ToneMeter
                  value={totalBackupBytes}
                  min={0}
                  max={realStorageBudgetBytes}
                  tone="usage"
                  size="sm"
                  label={tOps("ops.settings.ops.backupWatermark")}
                  formatValue={(val) =>
                    `${formatBytes(val)} (${backups.length} ${isZh ? "份快照" : "snapshots"})`
                  }
                  locale={toneLocale}
                />
                <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                  {backups.map((b) => {
                    const verify = verifyResults[b.id];
                    const dryRun = dryRunResults[b.id];
                    const createdDisplay = b.created_at
                      ? Number.isFinite(new Date(b.created_at).getTime())
                        ? new Date(b.created_at).toLocaleString(isZh ? "zh-CN" : "en-US")
                        : b.created_at
                      : "";
                    return (
                      <div key={b.id} className="space-y-2.5 py-3">
                        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="break-words text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                                {b.label || (isZh ? "手动备份快照" : "Backup Snapshot")}
                              </span>
                              <span className="tone-tabular text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                                {formatBytes(b.size_bytes)}
                                {typeof b.table_count === "number"
                                  ? ` (${t("settings.ops.backup.tablesCount", {
                                      count: String(b.table_count),
                                    })})`
                                  : ""}
                              </span>
                            </div>
                            {createdDisplay && (
                              <div className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                {createdDisplay}
                              </div>
                            )}
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                            <ToneButton
                              variant="secondary"
                              size="xs"
                              loading={verifyingBackupId === b.id}
                              onClick={() => void handleVerifyBackup(b.id)}
                            >
                              <CheckCircle2
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              {verifyingBackupId === b.id
                                ? t("settings.ops.backup.verifying")
                                : t("settings.ops.backup.verifyBtn")}
                            </ToneButton>
                            <ToneButton
                              variant="secondary"
                              size="xs"
                              loading={dryRunningBackupId === b.id}
                              onClick={() => void handleDryRunRestore(b.id)}
                            >
                              <Play
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              {dryRunningBackupId === b.id
                                ? t("settings.ops.backup.dryRunning")
                                : t("settings.ops.backup.dryRunBtn")}
                            </ToneButton>
                            <ToneButton
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`${t("common.delete")} ${b.label || b.id}`}
                              className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                              onClick={() => setDeleteBackupTarget(b)}
                            >
                              <Trash2
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </ToneButton>
                          </div>
                        </div>

                        {verify && (
                          <ToneCallout
                            tone={verify.valid ? "success" : "destructive"}
                            title={null}
                            locale={toneLocale}
                          >
                            {verify.valid
                              ? t("settings.ops.backup.verifyOk", {
                                  tables: String(verify.table_count ?? b.table_count ?? 0),
                                })
                              : t("settings.ops.backup.verifyFail", {
                                  error: verify.error || "checksum mismatch",
                                })}
                          </ToneCallout>
                        )}

                        {dryRun && (
                          <ToneCallout
                            tone={dryRun.valid && dryRun.compatible ? "info" : "warning"}
                            title={null}
                            locale={toneLocale}
                          >
                            {dryRun.valid && dryRun.compatible
                              ? t("settings.ops.backup.dryRunOk", {
                                  tables: String(dryRun.table_count),
                                })
                              : t("settings.ops.backup.dryRunFail", {
                                  error: dryRun.error || "incompatible snapshot",
                                })}
                          </ToneCallout>
                        )}
                      </div>
                    );
                  })}
                </div>
                <ToneCollapsible
                  open={showBackupTechDetails}
                  onOpenChange={setShowBackupTechDetails}
                  trigger={
                    <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                      {isZh
                        ? "查看备份标识与校验指纹 (ID / SHA-256)"
                        : "Inspect Snapshot IDs & SHA-256 Checksums"}
                    </span>
                  }
                >
                  <div className="space-y-1.5 pt-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {backups.map((b) => (
                      <div
                        key={`meta-${b.id}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5"
                      >
                        <span className="break-all text-[var(--tone-ink)]">{b.id}</span>
                        {b.sha256 && <span className="break-all">sha256:{b.sha256}</span>}
                      </div>
                    ))}
                  </div>
                </ToneCollapsible>
              </>
            )}
          </div>
        </ToneSettingsSection>
      )}

      {/* SECTION 4: Background Jobs Queue & HA Cluster */}
      {section === "jobs" && isAdmin && (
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
                {(clusterStatus.nodes.length > 0
                  ? clusterStatus.nodes
                  : [
                      {
                        node_id: clusterStatus.node_id,
                        peer_url: clusterStatus.peer_url,
                        status: "online",
                        self: true,
                      },
                    ]
                ).map((peer) => (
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
                          <ToneBadge tone="info">
                            {tOps("ops.settings.cluster.selfBadge")}
                          </ToneBadge>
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
                      onOpenChange={setShowQueueBreakdown}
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
                            {qName} ({isZh ? "待" : "P"}:{st.pending} {isZh ? "行" : "R"}:
                            {st.running} {isZh ? "死" : "D"}:{st.discarded})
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
                      onValueChange={setJobStateFilter}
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
                      const canRetry =
                        job.state === "discarded" || job.state === "failed" || job.state === "dead";
                      const stateTone: ToneBadgeTone = canRetry
                        ? "destructive"
                        : job.state === "running"
                          ? "info"
                          : job.state === "completed"
                            ? "success"
                            : "neutral";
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
                            <ToneBadge tone={stateTone}>
                              {formatStatusLabel(job.state, isZh)}
                            </ToneBadge>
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
                                onClick={() => void handleRetryJob(job.id)}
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
      )}

      {/* SECTION 5: Diagnostics & GDPR */}
      {section === "diagnostics" && (
        <div className="space-y-6">
          <ToneSettingsSection
            title={isZh ? "诊断快照与排查工具" : "Diagnostics & Support Bundle"}
            hint={
              isZh
                ? "遇到异常时，可一键下载脱敏排障包或复制诊断摘要发送给技术支持。"
                : "Download a redacted support bundle or copy a diagnostics snapshot when troubleshooting."
            }
            footer={
              <div className="flex w-full flex-wrap items-center justify-end gap-2">
                {isAdmin && (
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    loading={copyingSnapshot}
                    onClick={() => void handleCopyDiagnosticsSnapshot()}
                  >
                    <Copy
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {isZh ? "复制诊断快照" : "Copy Diagnostics JSON"}
                  </ToneButton>
                )}
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={downloadingBundle}
                  onClick={() => void handleDownloadBundle()}
                >
                  <Download
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {downloadingBundle
                    ? t("dashboard.ops.downloading")
                    : t("settings.ops.downloadBundle")}
                </ToneButton>
              </div>
            }
          >
            <ToneCollapsible
              open={showMetricsEndpoint}
              onOpenChange={setShowMetricsEndpoint}
              trigger={
                <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  {t("settings.ops.metricsTitle")}
                </span>
              }
            >
              <div className="space-y-2.5 pt-2">
                <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
                  <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                    {metricsUrl}
                  </code>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <ToneCopyButton
                      value={metricsUrl}
                      label={t("settings.ops.copy")}
                      copiedLabel={t("settings.ops.copied")}
                      size="sm"
                      locale={toneLocale}
                    />
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      render={<a href="/metrics" target="_blank" rel="noreferrer" />}
                    >
                      {t("settings.ops.openMetrics")}
                      <ExternalLink
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {METRIC_HIGHLIGHTS.map((metric) => (
                    <ToneBadge key={metric} tone="neutral" className="font-mono">
                      {metric}
                    </ToneBadge>
                  ))}
                </div>
              </div>
            </ToneCollapsible>
          </ToneSettingsSection>

          <ToneSettingsSection title={t("settings.ops.gdprTitle")} bordered>
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-12 sm:items-end">
                <ToneField
                  controlId="gdpr-user-id"
                  label={
                    isAdmin && gdprUsers.length > 0 && !gdprCustomMode
                      ? tOps("ops.settings.ops.gdprSelectUser")
                      : t("settings.ops.targetUserId")
                  }
                  hint={
                    auth?.user.id && targetUserId !== auth.user.id ? (
                      <ToneButton
                        variant="link"
                        size="xs"
                        className="h-auto px-0 py-0 text-[length:var(--tone-text-xs)]"
                        onClick={() => {
                          setGdprCustomMode(false);
                          setTargetUserIdDraft(auth.user.id);
                        }}
                      >
                        {tOps("ops.settings.ops.useCurrentUser")}
                      </ToneButton>
                    ) : undefined
                  }
                  className="sm:col-span-6"
                >
                  {isAdmin && gdprUsers.length > 0 && !gdprCustomMode ? (
                    <ToneSelect
                      id="gdpr-user-id"
                      size="sm"
                      value={
                        gdprUsers.some((u) => u.id === resolvedUserId)
                          ? resolvedUserId
                          : "__custom__"
                      }
                      onValueChange={(val) => {
                        if (val === "__custom__") {
                          setGdprCustomMode(true);
                        } else {
                          setTargetUserIdDraft(val);
                        }
                      }}
                      options={gdprUserOptions}
                      aria-label={tOps("ops.settings.ops.gdprSelectUser")}
                    />
                  ) : (
                    <ToneInput
                      id="gdpr-user-id"
                      size="sm"
                      value={targetUserId}
                      onChange={(e) => setTargetUserIdDraft(e.target.value)}
                      placeholder={auth?.user.id || "user-uuid"}
                      className="font-mono"
                    />
                  )}
                </ToneField>

                <div className="flex flex-wrap items-center gap-2 sm:col-span-6 sm:justify-end">
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    loading={exportingDsar}
                    onClick={() => void handleExportDsar()}
                  >
                    <FileJson
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {exportingDsar ? t("settings.ops.exporting") : t("settings.ops.exportBtn")}
                  </ToneButton>

                  {isAdmin && (
                    <ToneButton
                      variant="destructive"
                      size="sm"
                      disabled={!resolvedUserId}
                      onClick={() => setEraseConfirmOpen(true)}
                    >
                      <Trash2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("settings.ops.eraseBtn")}
                    </ToneButton>
                  )}
                </div>
              </div>

              {lastExport && (
                <ToneCallout
                  tone="info"
                  title={tOps("ops.settings.ops.dsarReady")}
                  action={
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      onClick={() => triggerJsonDownload(lastExport)}
                    >
                      <Download
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {tOps("ops.settings.ops.dsarDownloadAgain")}
                    </ToneButton>
                  }
                  locale={toneLocale}
                >
                  <span className="tone-tabular text-[length:var(--tone-text-xs)]">
                    {tOps("ops.settings.ops.dsarSummaryRecords", {
                      spaces: Array.isArray(lastExport.spaces) ? lastExport.spaces.length : 0,
                      conversations: Array.isArray(lastExport.conversations)
                        ? lastExport.conversations.length
                        : 0,
                      approvals: Array.isArray(lastExport.approvals)
                        ? lastExport.approvals.length
                        : 0,
                    })}
                    {lastExport.exported_at
                      ? ` · ${new Date(lastExport.exported_at).toLocaleString()}`
                      : ""}
                  </span>
                </ToneCallout>
              )}

              {eraseCert && (
                <ToneCallout
                  tone="success"
                  title={t("settings.ops.certificateTitle")}
                  locale={toneLocale}
                >
                  <span className="font-mono text-[length:var(--tone-text-xs)]">
                    {t("settings.ops.certificateId")}: {eraseCert.certificate_id} ·{" "}
                    {t("settings.ops.erasedAt")}: {eraseCert.erased_at}
                  </span>
                </ToneCallout>
              )}
            </div>
          </ToneSettingsSection>
        </div>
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
