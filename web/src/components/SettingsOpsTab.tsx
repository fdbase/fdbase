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
  Power,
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
import { type ToneDescriptionItem, ToneDescriptions } from "@/components/ui/descriptions";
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
import { apiOps, type ClusterStatusSnapshot, type OrgUserItem, useOpsT } from "@/lib/api-ops";
import {
  apiSettingsOps,
  formatStatusLabel,
  type NormalizedOpsJobsSnapshot,
  type OpsHealthOverview,
} from "@/lib/api-settings-ops";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type {
  AuthMeResponse,
  BackupDryRunResult,
  BackupRecord,
  BackupVerifyResult,
  DSAREraseResponse,
  DSARExportResponse,
  NetMeshStatus,
} from "@/types";

export interface SettingsOpsTabProps {
  auth: AuthMeResponse | null;
  authDisabled?: boolean;
  refreshTick?: number;
}

type OpsSection = "health" | "backups" | "jobs" | "netmesh" | "diagnostics";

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

function netMeshStatusTone(status: string): ToneBadgeTone {
  if (status === "connected") return "success";
  if (status === "connecting") return "info";
  if (status === "error") return "destructive";
  return "neutral";
}

function netMeshStatusKey(status: string): TranslationKey {
  if (status === "connected") return "settings.ops.netmesh.status.connected";
  if (status === "connecting") return "settings.ops.netmesh.status.connecting";
  if (status === "error") return "settings.ops.netmesh.status.error";
  return "settings.ops.netmesh.status.disabled";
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

  // NetMesh
  const [netMesh, setNetMesh] = useState<NetMeshStatus>({
    enabled: false,
    status: "disabled",
    has_auth_key: false,
    zero_overhead: true,
  });
  const [meshControlUrl, setMeshControlUrl] = useState("");
  const [meshHostname, setMeshHostname] = useState("");
  const [meshAuthKey, setMeshAuthKey] = useState("");
  const [meshAdvancedOpen, setMeshAdvancedOpen] = useState(false);
  const [disableMeshConfirmOpen, setDisableMeshConfirmOpen] = useState(false);
  const [savingMesh, setSavingMesh] = useState(false);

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
        { value: "netmesh", label: tOps("ops.settings.ops.navNetmesh") },
      );
    }
    items.push({ value: "diagnostics", label: tOps("ops.settings.ops.navDiagnostics") });
    return items;
  }, [isAdmin, isZh, tOps]);

  const netMeshItems = useMemo<ReadonlyArray<ToneDescriptionItem>>(() => {
    const items: ToneDescriptionItem[] = [];
    if (netMesh.magic_dns) {
      items.push({
        id: "magic-dns",
        label: "MagicDNS",
        value: netMesh.magic_dns,
        mono: true,
      });
    }
    if (netMesh.tailscale_ip) {
      items.push({ id: "ip", label: "IP", value: netMesh.tailscale_ip, mono: true });
    }
    if (netMesh.backend) {
      items.push({ id: "backend", label: "Backend", value: netMesh.backend, mono: true });
    }
    if (netMesh.has_auth_key) {
      items.push({
        id: "auth-key",
        label: t("settings.ops.netmesh.authKey"),
        value: t("settings.ops.netmesh.authKeySaved"),
      });
    }
    return items;
  }, [netMesh, t]);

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
      isAdmin ? api.getNetMeshStatus() : Promise.resolve(null),
      isAdmin ? apiSettingsOps.listOpsJobsNormalized({ limit: 100 }) : Promise.resolve(null),
      isAdmin ? apiOps.getClusterStatus() : Promise.resolve(null),
      isAdmin ? apiOps.listUsers().catch(() => []) : Promise.resolve([]),
      isAdmin ? apiSettingsOps.getOpsHealthOverview().catch(() => null) : Promise.resolve(null),
    ])
      .then(([backupRes, meshRes, jobsRes, clusterRes, usersRes, healthRes]) => {
        if (!active) return;
        if (backupRes.status === "fulfilled") setBackups(backupRes.value);
        if (meshRes.status === "fulfilled" && meshRes.value) {
          setNetMesh(meshRes.value);
          const nextControl = meshRes.value.control_url ?? "";
          const nextHost = meshRes.value.hostname ?? "";
          setMeshControlUrl(nextControl);
          setMeshHostname(nextHost);
          if (nextControl || nextHost) setMeshAdvancedOpen(true);
        }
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
        const firstRejected = [backupRes, meshRes, jobsRes, clusterRes].find(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        if (firstRejected) {
          setError(
            firstRejected.reason instanceof Error
              ? firstRejected.reason.message
              : tRef.current("settings.loadFailed"),
          );
        }
      })
      .finally(() => {
        if (active) setOpsLoadedTick(tick);
      });
    return () => {
      active = false;
    };
  }, [isAdmin, effectiveRefreshTick]);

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
      setError(err instanceof Error ? err.message : String(err));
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
      setError(err instanceof Error ? err.message : String(err));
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
      setError(err instanceof Error ? err.message : String(err));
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
      setError(err instanceof Error ? err.message : t("dashboard.ops.bundleFailed"));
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
      setError(err instanceof Error ? err.message : t("settings.ops.exportFailed"));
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
      const msg = err instanceof Error ? err.message : t("settings.ops.eraseFailed");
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
      setError(err instanceof Error ? err.message : String(err));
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
      setError(err instanceof Error ? err.message : String(err));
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
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDryRunningBackupId(null);
    }
  }

  // --- NetMesh handlers ---

  async function handleConfigureNetMesh(nextEnabled: boolean) {
    if (savingMesh) return;
    const trimmedControl = meshControlUrl.trim();
    if (trimmedControl) {
      try {
        const parsed = new URL(trimmedControl);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          setError(tOps("ops.settings.ops.netmeshInvalidUrl"));
          return;
        }
      } catch {
        setError(tOps("ops.settings.ops.netmeshInvalidUrl"));
        return;
      }
    }
    if (nextEnabled && !netMesh.has_auth_key && !meshAuthKey.trim()) {
      setError(tOps("ops.settings.ops.netmeshAuthKeyRequired"));
      return;
    }
    setSavingMesh(true);
    setError(null);
    try {
      const status = await api.configureNetMesh({
        enabled: nextEnabled,
        control_url: trimmedControl || undefined,
        hostname: meshHostname.trim() || undefined,
        ...(meshAuthKey.trim() ? { auth_key: meshAuthKey.trim() } : {}),
      });
      setNetMesh(status);
      setMeshAuthKey("");
      setDisableMeshConfirmOpen(false);
      toneToast.success(
        t("settings.ops.netmesh.savedToast", {
          status: t(netMeshStatusKey(status.status)),
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMesh(false);
    }
  }

  function handleBackupKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleCreateBackup();
    }
  }

  function handleNetMeshKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleConfigureNetMesh(true);
    }
  }

  const gdprUserOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const opts: ToneSelectOption[] = gdprUsers.map((u) => ({
      value: u.id,
      label: u.display_name
        ? `${u.display_name} (@${u.username})${u.email ? ` · ${u.email}` : ""}`
        : `@${u.username}${u.email ? ` · ${u.email}` : ""}`,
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
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <ToneKpiCard
              label={isZh ? "PG17 数据库" : "PostgreSQL 17"}
              value={
                healthOverview?.database.connected
                  ? `${healthOverview.database.latency_ms} ms`
                  : isZh
                    ? "未连接"
                    : "Offline"
              }
              comparison={
                healthOverview?.database.pg_version
                  ? `v${healthOverview.database.pg_version.split(" ")[0]}`
                  : undefined
              }
              icon={
                <Database className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              }
            />
            <ToneKpiCard
              label={isZh ? "磁盘使用率" : "Disk Used"}
              value={
                healthOverview && healthOverview.storage.total_bytes > 0
                  ? `${healthOverview.storage.used_percent.toFixed(1)}%`
                  : "—"
              }
              comparison={
                healthOverview && healthOverview.storage.free_bytes > 0
                  ? `${isZh ? "剩余" : "Free"} ${formatBytes(healthOverview.storage.free_bytes)}`
                  : undefined
              }
              icon={
                <HardDrive className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              }
            />
            <ToneKpiCard
              label={isZh ? "运行时内存" : "Go Heap"}
              value={healthOverview ? `${healthOverview.runtime.heap_alloc_mb.toFixed(1)} MB` : "—"}
              comparison={
                healthOverview ? `${healthOverview.runtime.goroutines} goroutines` : undefined
              }
              icon={
                <Activity className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              }
            />
            <ToneKpiCard
              label={isZh ? "安全基线" : "Security Posture"}
              value={
                healthOverview?.security.master_key_secure
                  ? isZh
                    ? "合规"
                    : "Hardened"
                  : healthOverview?.security.master_key_present
                    ? isZh
                      ? "待收紧"
                      : "Check perms"
                    : isZh
                      ? "环境密钥"
                      : "Env Key"
              }
              comparison={
                healthOverview
                  ? `UID ${healthOverview.security.process_uid}${healthOverview.security.master_key_mode ? ` · ${healthOverview.security.master_key_mode}` : ""}`
                  : undefined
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
              title={isZh ? "存储水位与连接池" : "Storage Watermark & Connection Pool"}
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
                    label={isZh ? "数据卷存储水位" : "Data Volume Storage"}
                    formatValue={() =>
                      `${formatBytes(healthOverview.storage.used_bytes)} / ${formatBytes(healthOverview.storage.total_bytes)} (${healthOverview.storage.used_percent.toFixed(1)}%)`
                    }
                    locale={toneLocale}
                  />
                )}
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
                <ToneDescriptions
                  bordered={false}
                  columns={4}
                  items={[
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
              </div>
            </ToneSettingsSection>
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
                    `${formatBytes(val)} · ${backups.length} ${isZh ? "份快照" : "snapshots"}`
                  }
                  locale={toneLocale}
                />
                <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                  {backups.map((b) => {
                    const verify = verifyResults[b.id];
                    const dryRun = dryRunResults[b.id];
                    return (
                      <div key={b.id} className="space-y-2.5 py-3">
                        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="break-all font-mono text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                                {b.label || b.id}
                              </span>
                              <span className="tone-tabular text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                                {formatBytes(b.size_bytes)}
                                {typeof b.table_count === "number"
                                  ? ` · ${t("settings.ops.backup.tablesCount", {
                                      count: String(b.table_count),
                                    })}`
                                  : ""}
                              </span>
                            </div>
                            <div className="tone-tabular break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:break-words">
                              {b.id}
                              {b.sha256 ? ` · sha256:${b.sha256.slice(0, 10)}` : ""}
                              {b.created_at ? ` · ${b.created_at}` : ""}
                            </div>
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
              </>
            )}
          </div>
        </ToneSettingsSection>
      )}

      {/* SECTION 3: NetMesh */}
      {section === "netmesh" && isAdmin && (
        <ToneSettingsSection
          title={t("settings.ops.netmesh.title")}
          hint={!netMesh.enabled ? t("settings.ops.netmesh.zeroOverhead") : undefined}
          status={
            <ToneBadge tone={netMeshStatusTone(netMesh.status)}>
              {t(netMeshStatusKey(netMesh.status))}
            </ToneBadge>
          }
          footer={
            <div className="flex w-full flex-wrap items-center justify-end gap-2">
              {!netMesh.enabled ? (
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={savingMesh}
                  onClick={() => void handleConfigureNetMesh(true)}
                >
                  <Power
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("settings.ops.netmesh.enableBtn")}
                </ToneButton>
              ) : (
                <>
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    loading={savingMesh}
                    onClick={() => setDisableMeshConfirmOpen(true)}
                  >
                    <Power
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("settings.ops.netmesh.disableBtn")}
                  </ToneButton>
                  <ToneButton
                    variant="primary"
                    size="sm"
                    loading={savingMesh}
                    onClick={() => void handleConfigureNetMesh(true)}
                  >
                    {t("settings.ops.netmesh.saveBtn")}
                  </ToneButton>
                </>
              )}
            </div>
          }
        >
          <div className="space-y-4">
            {netMesh.enabled && netMeshItems.length > 0 && (
              <ToneDescriptions bordered={false} columns={4} items={netMeshItems} />
            )}

            {netMesh.last_error && (
              <ToneCallout tone="warning" title={null} locale={toneLocale}>
                {netMesh.last_error}
              </ToneCallout>
            )}

            <ToneField controlId="netmesh-authkey" label={t("settings.ops.netmesh.authKey")}>
              <ToneInput
                id="netmesh-authkey"
                size="sm"
                type="password"
                togglePassword
                value={meshAuthKey}
                onChange={(e) => setMeshAuthKey(e.target.value)}
                onKeyDown={handleNetMeshKeyDown}
                placeholder={t("settings.ops.netmesh.authKeyPlaceholder")}
                className="font-mono"
              />
            </ToneField>

            <ToneCollapsible
              open={meshAdvancedOpen}
              onOpenChange={setMeshAdvancedOpen}
              trigger={
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  {tOps("ops.settings.ops.netmeshAdvanced")}
                </span>
              }
            >
              <div className="grid gap-3 pt-1 sm:grid-cols-2">
                <ToneField
                  controlId="netmesh-control-url"
                  label={t("settings.ops.netmesh.controlUrl")}
                  optionalLabel={t("common.optional")}
                >
                  <ToneInput
                    id="netmesh-control-url"
                    size="sm"
                    value={meshControlUrl}
                    onChange={(e) => setMeshControlUrl(e.target.value)}
                    onKeyDown={handleNetMeshKeyDown}
                    placeholder={t("settings.ops.netmesh.controlUrlPlaceholder")}
                    className="font-mono"
                  />
                </ToneField>
                <ToneField
                  controlId="netmesh-hostname"
                  label={t("settings.ops.netmesh.hostname")}
                  optionalLabel={t("common.optional")}
                >
                  <ToneInput
                    id="netmesh-hostname"
                    size="sm"
                    value={meshHostname}
                    onChange={(e) => setMeshHostname(e.target.value)}
                    onKeyDown={handleNetMeshKeyDown}
                    placeholder={t("settings.ops.netmesh.hostnamePlaceholder")}
                    className="font-mono"
                  />
                </ToneField>
              </div>
            </ToneCollapsible>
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
                  {Object.entries(jobsSnapshot.queues)
                    .map(([q, st]) => {
                      const activeCnt = st.pending + st.running + st.retryable;
                      return `${q}: ${activeCnt}/${st.total}`;
                    })
                    .join(" · ") || `${isZh ? "总计" : "Total"}: ${totalJobsCount}`}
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
                {Object.keys(jobsSnapshot.queues).length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {Object.entries(jobsSnapshot.queues).map(([qName, st]) => (
                        <ToneBadge
                          key={qName}
                          tone={st.discarded > 0 ? "warning" : "neutral"}
                          className="tone-tabular font-mono"
                        >
                          {qName} · {isZh ? "待" : "P"}:{st.pending} {isZh ? "行" : "R"}:
                          {st.running} {isZh ? "死" : "D"}:{st.discarded}
                        </ToneBadge>
                      ))}
                    </div>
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
                )}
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
                          <ToneTableCell className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {job.queue} · {job.attempt}/{job.max_attempts}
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
            title={t("settings.ops.metricsTitle")}
            footer={
              <div className="flex w-full flex-wrap items-center justify-end gap-2">
                <ToneButton
                  variant="secondary"
                  size="sm"
                  render={<a href="/metrics" target="_blank" rel="noreferrer" />}
                >
                  {t("settings.ops.openMetrics")}
                  <ExternalLink
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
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
            <div className="space-y-2.5">
              <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
                <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                  {metricsUrl}
                </code>
                <div className="shrink-0">
                  <ToneCopyButton
                    value={metricsUrl}
                    label={t("settings.ops.copy")}
                    copiedLabel={t("settings.ops.copied")}
                    size="sm"
                    locale={toneLocale}
                  />
                </div>
              </div>
              <div className="break-words font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {METRIC_HIGHLIGHTS.join(" · ")}
              </div>
            </div>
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
        open={disableMeshConfirmOpen}
        onClose={() => {
          if (!savingMesh) setDisableMeshConfirmOpen(false);
        }}
        onConfirm={() => void handleConfigureNetMesh(false)}
        title={tOps("ops.settings.ops.netmeshDisableTitle")}
        message={tOps("ops.settings.ops.netmeshDisableConfirm")}
        confirmLabel={t("settings.ops.netmesh.disableBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={savingMesh}
        locale={toneLocale}
      />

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
