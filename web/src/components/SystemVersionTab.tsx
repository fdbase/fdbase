import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  Clock,
  DatabaseBackup,
  ExternalLink,
  FileText,
  HardDriveUpload,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  Terminal,
  WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api, isAbortError } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDescriptions, type ToneDescriptionItem } from "@/components/ui/descriptions";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneProgress, type ToneProgressTone } from "@/components/ui/progress";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { toneToast } from "@/components/ui/toaster";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import {
  buildFallbackUpgradeCommands,
  computeClusterParity,
  formatShortCommit,
  getClusterNodes,
  hasImmediateSecurityAlert,
  isUpdaterAvailable,
  isUpdateSnoozed,
} from "@/lib/system-update";
import type {
  BackupRecord,
  OfflineBundleImportResult,
  SystemSecurityAdvisory,
  SystemUpdateStatus,
  SystemUpgradeEvent,
  SystemUpgradePlan,
  UpdateChannel,
} from "@/types";

export interface SystemVersionTabProps {
  refreshTick?: number;
  initialStatus?: SystemUpdateStatus | null;
  onStatusChange?: (status: SystemUpdateStatus | null) => void;
}

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDateTime(raw?: string | null, locale = "zh-CN"): string {
  if (!raw) return "—";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  } catch {
    return d.toISOString();
  }
}

function riskTone(risk?: string): ToneBadgeTone {
  switch ((risk ?? "").toLowerCase()) {
    case "breaking":
      return "destructive";
    case "backup_recommended":
      return "warning";
    case "safe":
      return "success";
    default:
      return "neutral";
  }
}

function severityTone(sev?: string): ToneBadgeTone {
  switch ((sev ?? "").toLowerCase()) {
    case "critical":
    case "high":
      return "destructive";
    case "medium":
      return "warning";
    case "low":
      return "info";
    default:
      return "neutral";
  }
}

function urgencyTone(urgency?: string): ToneBadgeTone {
  switch ((urgency ?? "").toLowerCase()) {
    case "immediate":
      return "destructive";
    case "recommended":
      return "warning";
    case "routine":
      return "info";
    default:
      return "neutral";
  }
}

function eventStatusTone(status?: string): ToneBadgeTone {
  switch ((status ?? "").toLowerCase()) {
    case "completed":
    case "ok":
      return "success";
    case "warn":
    case "rolled_back":
      return "warning";
    case "failed":
      return "destructive";
    default:
      return "info";
  }
}

function progressBarTone(ev?: SystemUpgradeEvent | null): ToneProgressTone {
  if (!ev) return "accent";
  const st = (ev.status ?? "").toLowerCase();
  const ph = (ev.phase ?? "").toLowerCase();
  if (st === "failed" || ph === "failed") return "destructive";
  if (st === "rolled_back" || ph === "rolled_back" || st === "warn") return "warning";
  if (st === "completed" || ph === "completed") return "success";
  return "accent";
}

function stripLeadingV(ver?: string): string {
  return (ver ?? "").trim().replace(/^v/i, "");
}

type TranslateFn = (key: TranslationKey) => string;

function resolveDeployModeLabel(mode: string, t: TranslateFn): string {
  const norm = (mode || "binary").trim().toLowerCase();
  switch (norm) {
    case "docker":
      return t("update.deployMode.docker");
    case "1panel":
      return t("update.deployMode.1panel");
    case "casaos":
      return t("update.deployMode.casaos");
    case "kubernetes":
      return t("update.deployMode.kubernetes");
    case "helm":
      return t("update.deployMode.helm");
    case "systemd":
      return t("update.deployMode.systemd");
    case "oem":
      return t("update.deployMode.oem");
    default:
      return t("update.deployMode.binary");
  }
}

function resolveVariantLabel(variant: string, t: TranslateFn): string {
  const norm = (variant || "native").trim().toLowerCase();
  if (norm === "full") return t("update.variant.full");
  if (norm === "slim") return t("update.variant.slim");
  return t("update.variant.native");
}

function resolveRiskLabel(risk: string, t: TranslateFn): string {
  const norm = (risk || "safe").trim().toLowerCase();
  if (norm === "breaking") return t("update.risk.breaking");
  if (norm === "backup_recommended") return t("update.risk.backup_recommended");
  return t("update.risk.safe");
}

function resolveUrgencyLabel(urgency: string, t: TranslateFn): string {
  const norm = (urgency || "none").trim().toLowerCase();
  if (norm === "immediate") return t("update.urgency.immediate");
  if (norm === "recommended") return t("update.urgency.recommended");
  if (norm === "routine") return t("update.urgency.routine");
  return t("update.urgency.none");
}

function normalizeChannel(ch?: string): UpdateChannel {
  const norm = (ch ?? "").trim().toLowerCase();
  if (norm === "beta") return "beta";
  if (norm === "lts") return "lts";
  return "stable";
}

export function SystemVersionTab({
  refreshTick = 0,
  initialStatus = null,
  onStatusChange,
}: SystemVersionTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  const [status, setStatus] = useState<SystemUpdateStatus | null>(initialStatus);
  const [plan, setPlan] = useState<SystemUpgradePlan | null>(null);
  const [loading, setLoading] = useState(!initialStatus);
  const [checking, setChecking] = useState(false);
  const [switchingChannel, setSwitchingChannel] = useState(false);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [mutingAction, setMutingAction] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [cooldownSec, setCooldownSec] = useState<number>(
    initialStatus?.cooldown_remaining_sec ?? 0,
  );

  // Release Notes ToneSheet drawer
  const [notesOpen, setNotesOpen] = useState(false);
  const [notesLangOverride, setNotesLangOverride] = useState<"zh" | "en" | null>(null);
  const notesLang: "zh" | "en" = notesLangOverride ?? (isZh ? "zh" : "en");

  // Pre-upgrade real DB backup CTA
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [lastBackup, setLastBackup] = useState<BackupRecord | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);

  // OEM / systemd 1-Click SSE Console
  const [confirmApplyOpen, setConfirmApplyOpen] = useState(false);
  const [confirmRollbackOpen, setConfirmRollbackOpen] = useState(false);
  const [submittingJob, setSubmittingJob] = useState(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [upgradeEvents, setUpgradeEvents] = useState<SystemUpgradeEvent[]>([]);
  const [streamReconnectAttempt, setStreamReconnectAttempt] = useState(0);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [bootChangedVersion, setBootChangedVersion] = useState<string | null>(null);
  const stopStreamRef = useRef<(() => void) | null>(null);

  // Air-gapped / Offline .fdbpkg bundle upload
  const [selectedBundleFile, setSelectedBundleFile] = useState<File | null>(null);
  const [uploadQueue, setUploadQueue] = useState<ToneUploadFile[]>([]);
  const [uploadingBundle, setUploadingBundle] = useState(false);
  const [bundleResult, setBundleResult] = useState<OfflineBundleImportResult | null>(null);
  const [bundleError, setBundleError] = useState<string | null>(null);

  const onStatusChangeRef = useRef(onStatusChange);
  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  const applyStatus = useCallback((next: SystemUpdateStatus) => {
    setStatus(next);
    setCooldownSec(next.cooldown_remaining_sec ?? 0);
    onStatusChangeRef.current?.(next);
  }, []);

  const fetchStatus = useCallback(
    async (signal?: AbortSignal) => {
      setLoadError(null);
      try {
        const res = await api.getSystemUpdateStatus(signal ? { signal } : undefined);
        applyStatus(res);
      } catch (err) {
        if (isAbortError(err)) return;
        setLoadError(
          err instanceof Error && err.message ? err.message : t("update.error.loadFailed"),
        );
      } finally {
        setLoading(false);
      }
    },
    [applyStatus, t],
  );

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void api
      .getSystemUpdateStatus({ signal: controller.signal })
      .then((res) => {
        if (!active) return;
        setLoadError(null);
        applyStatus(res);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setLoadError(
          err instanceof Error && err.message ? err.message : t("update.error.loadFailed"),
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [applyStatus, refreshTick, t]);

  // Live cooldown countdown
  useEffect(() => {
    if (cooldownSec <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSec((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSec]);

  // Cleanup active SSE stream on unmount
  useEffect(() => {
    return () => {
      stopStreamRef.current?.();
      stopStreamRef.current = null;
    };
  }, []);

  const handleCheckNow = useCallback(async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const res = await api.checkSystemUpdates();
      applyStatus(res);
      setPlan(null);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : "";
      setCheckError(msg || t("update.error.loadFailed"));
      // Refresh cached status so cooldown_remaining_sec stays accurate on 429
      void fetchStatus();
    } finally {
      setChecking(false);
    }
  }, [applyStatus, fetchStatus, t]);

  const handleChannelChange = useCallback(
    async (nextChannel: UpdateChannel) => {
      if (!status || normalizeChannel(status.channel) === nextChannel) return;
      setSwitchingChannel(true);
      setCheckError(null);
      try {
        const res = await api.setSystemUpdateChannel(nextChannel);
        applyStatus(res);
        setPlan(null);
        toneToast.success(t("update.channel.switchedToast", { channel: nextChannel }));
      } catch (err) {
        setCheckError(err instanceof Error ? err.message : t("update.error.loadFailed"));
      } finally {
        setSwitchingChannel(false);
      }
    },
    [applyStatus, status, t],
  );

  const handleRefreshPlan = useCallback(async () => {
    setLoadingPlan(true);
    try {
      const nextPlan = await api.getSystemUpgradePlan(status?.latest_version);
      setPlan(nextPlan);
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : t("update.error.loadFailed"));
    } finally {
      setLoadingPlan(false);
    }
  }, [status, t]);

  const handleSnooze = useCallback(
    async (days: number) => {
      if (!status) return;
      const version = stripLeadingV(status.latest_version || status.current_version);
      if (!version) return;
      setMutingAction(true);
      try {
        await api.snoozeSystemUpdate(version, days);
        await fetchStatus();
        toneToast.info(
          days === 1
            ? t("update.banner.deferredToast")
            : t("update.action.snoozedToast", { version, days }),
        );
      } catch (err) {
        toneToast.error(err instanceof Error ? err.message : t("update.error.loadFailed"));
      } finally {
        setMutingAction(false);
      }
    },
    [fetchStatus, status, t],
  );

  const handleDismiss = useCallback(async () => {
    if (!status) return;
    const version = stripLeadingV(status.latest_version);
    if (!version) return;
    setMutingAction(true);
    try {
      await api.dismissSystemUpdate(version);
      await fetchStatus();
      toneToast.info(t("update.action.dismissedToast", { version }));
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : t("update.error.loadFailed"));
    } finally {
      setMutingAction(false);
    }
  }, [fetchStatus, status, t]);

  const handleCreatePreUpgradeBackup = useCallback(async () => {
    setCreatingBackup(true);
    setBackupError(null);
    const targetVer = stripLeadingV(status?.latest_version || status?.current_version) || "upgrade";
    try {
      const rec = await api.createBackup({
        label: `pre-upgrade-v${targetVer}`,
        require_full_dump: true,
        ...(status?.external_db_backup ? { external_db_backup: true } : {}),
      });
      setLastBackup(rec);
      toneToast.success(t("update.backup.successTitle"));
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.detail || err.message
          : err instanceof Error
            ? err.message
            : t("update.backup.failedTitle");
      setBackupError(msg);
    } finally {
      setCreatingBackup(false);
    }
  }, [status, t]);

  const startUpgradeStream = useCallback(
    (jobId: string, initialBootId?: string) => {
      stopStreamRef.current?.();
      setActiveJobId(jobId);
      setStreamError(null);
      setStreamReconnectAttempt(0);
      setBootChangedVersion(null);

      stopStreamRef.current = api.streamSystemUpdateEvents({
        jobId,
        initialBootId,
        onEvent: (ev) => {
          setStreamReconnectAttempt(0);
          setUpgradeEvents((prev) => {
            if (ev.id && prev.some((item) => item.id === ev.id)) return prev;
            return [...prev, ev];
          });
        },
        onReconnecting: (attempt) => {
          setStreamReconnectAttempt(attempt);
        },
        onBootIdChanged: (_nextBootId, version) => {
          setStreamReconnectAttempt(0);
          setBootChangedVersion(
            stripLeadingV(version || status?.latest_version || status?.current_version) || "latest",
          );
          void fetchStatus();
        },
        onError: (err) => {
          setStreamError(err.message);
        },
        onComplete: () => {
          setStreamReconnectAttempt(0);
          void fetchStatus();
        },
      });
    },
    [fetchStatus, status?.current_version, status?.latest_version],
  );

  const handleConfirmApply = useCallback(async () => {
    if (!status) return;
    const targetVersion = stripLeadingV(status.latest_version);
    if (!targetVersion) return;
    setSubmittingJob(true);
    setStreamError(null);
    setUpgradeEvents([]);
    try {
      const job = await api.applySystemUpdate({
        target_version: targetVersion,
        skip_backup: false,
      });
      setConfirmApplyOpen(false);
      toneToast.success(t("update.console.jobAcceptedToast", { jobId: job.job_id }));
      startUpgradeStream(job.job_id, status.boot_id);
    } catch (err) {
      setStreamError(err instanceof Error ? err.message : t("update.error.loadFailed"));
    } finally {
      setSubmittingJob(false);
    }
  }, [startUpgradeStream, status, t]);

  const handleConfirmRollback = useCallback(async () => {
    setSubmittingJob(true);
    setStreamError(null);
    setUpgradeEvents([]);
    try {
      const job = await api.rollbackSystemUpdate({ reason: "admin_web_rollback" });
      setConfirmRollbackOpen(false);
      toneToast.info(t("update.console.rollbackAcceptedToast", { jobId: job.job_id }));
      startUpgradeStream(job.job_id, status?.boot_id);
    } catch (err) {
      setStreamError(err instanceof Error ? err.message : t("update.error.loadFailed"));
    } finally {
      setSubmittingJob(false);
    }
  }, [startUpgradeStream, status, t]);

  const handleBundleFilesSelected = useCallback((files: File[]) => {
    const first = files[0];
    if (!first) return;
    setSelectedBundleFile(first);
    setBundleError(null);
    setBundleResult(null);
    setUploadQueue([
      {
        id: `${first.name}-${first.size}`,
        name: first.name,
        size: formatBytes(first.size),
        progress: 0,
        status: "queued",
      },
    ]);
  }, []);

  const handleRemoveBundleFile = useCallback(() => {
    setSelectedBundleFile(null);
    setUploadQueue([]);
    setBundleError(null);
  }, []);

  const handleUploadBundle = useCallback(async () => {
    if (!selectedBundleFile) return;
    setUploadingBundle(true);
    setBundleError(null);
    setBundleResult(null);
    setUploadQueue((prev) =>
      prev.map((item) => ({ ...item, status: "uploading", progress: 45, error: undefined })),
    );
    try {
      const res = await api.importOfflineUpdateBundle(selectedBundleFile);
      setBundleResult(res);
      setUploadQueue((prev) =>
        prev.map((item) => ({ ...item, status: "done", progress: 100, error: undefined })),
      );
      if (res.status) {
        applyStatus(res.status);
      } else {
        await fetchStatus();
      }
      toneToast.success(t("update.offline.successTitle"));
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.detail || err.message
          : err instanceof Error
            ? err.message
            : t("update.offline.failedTitle");
      setBundleError(msg);
      setUploadQueue((prev) =>
        prev.map((item) => ({ ...item, status: "error", progress: 0, error: msg })),
      );
    } finally {
      setUploadingBundle(false);
    }
  }, [applyStatus, fetchStatus, selectedBundleFile, t]);

  const channelOptions = useMemo<ReadonlyArray<ToneSegmentedOption<UpdateChannel>>>(
    () => [
      { value: "stable", label: t("update.channel.stable") },
      { value: "beta", label: t("update.channel.beta") },
      { value: "lts", label: t("update.channel.lts") },
    ],
    [t],
  );

  const notesLangOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"zh" | "en">>>(
    () => [
      { value: "zh", label: t("update.notes.langZh") },
      { value: "en", label: t("update.notes.langEn") },
    ],
    [t],
  );

  const clusterNodes = useMemo(() => getClusterNodes(status), [status]);
  const clusterParity = useMemo(
    () => computeClusterParity(clusterNodes, status?.current_version),
    [clusterNodes, status?.current_version],
  );

  const effectiveCommands = useMemo(() => {
    if (plan?.commands && plan.commands.length > 0) return plan.commands;
    if (status?.commands && status.commands.length > 0) return status.commands;
    if (status && (status.update_available || status.current_yanked)) {
      return buildFallbackUpgradeCommands(status);
    }
    return [];
  }, [plan, status]);

  const effectiveHops = useMemo(() => {
    if (plan?.hops && plan.hops.length > 0) return plan.hops;
    return status?.hops ?? [];
  }, [plan, status]);

  const effectiveAdvisories: SystemSecurityAdvisory[] = useMemo(() => {
    if (plan?.advisories && plan.advisories.length > 0) return plan.advisories;
    return status?.advisories ?? [];
  }, [plan, status]);

  const hasImmediateSecurity = hasImmediateSecurityAlert(status);
  const updaterReady = isUpdaterAvailable(status);
  const latestEvent = upgradeEvents.length > 0 ? upgradeEvents[upgradeEvents.length - 1] : null;
  const activeChannel = normalizeChannel(status?.channel);
  const currentVersionClean = stripLeadingV(status?.current_version) || "0.0.0";
  const latestVersionClean = stripLeadingV(status?.latest_version);
  const deployModeLabel = resolveDeployModeLabel(status?.deploy_mode ?? "binary", t);
  const variantLabel = resolveVariantLabel(status?.image_variant ?? "native", t);

  const instanceItems = useMemo<ReadonlyArray<ToneDescriptionItem>>(() => {
    if (!status) return [];
    const networkBadge = status.offline_mode ? (
      <ToneBadge
        tone="warning"
        icon={<WifiOff size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
      >
        {t("update.mode.offline")}
      </ToneBadge>
    ) : status.update_check_enabled ? (
      <ToneBadge tone="success">{t("update.mode.online")}</ToneBadge>
    ) : (
      <ToneBadge tone="neutral">{t("update.mode.disabled")}</ToneBadge>
    );

    const items: ToneDescriptionItem[] = [
      {
        id: "version",
        label: t("update.field.version"),
        value: `v${currentVersionClean}`,
        mono: true,
        copyable: `v${currentVersionClean}`,
      },
      {
        id: "commit",
        label: t("update.field.commit"),
        value: formatShortCommit(status.commit),
        mono: true,
        copyable: status.commit && status.commit !== "unknown" ? status.commit : false,
      },
      {
        id: "build_time",
        label: t("update.field.buildTime"),
        value: formatDateTime(status.build_time, locale),
      },
      {
        id: "variant",
        label: t("update.field.variant"),
        value: <ToneBadge tone="neutral">{variantLabel}</ToneBadge>,
      },
      {
        id: "deploy_mode",
        label: t("update.field.deployMode"),
        value: (
          <ToneBadge
            tone="info"
            icon={<Server size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
          >
            {deployModeLabel}
          </ToneBadge>
        ),
      },
      {
        id: "network_mode",
        label: t("update.field.networkMode"),
        value: networkBadge,
      },
      {
        id: "last_checked",
        label: t("update.field.lastChecked"),
        value: formatDateTime(status.last_checked_at, locale),
      },
    ];

    if (typeof status.manifest_seq === "number" && status.manifest_seq > 0) {
      items.push({
        id: "manifest_seq",
        label: t("update.field.manifestSeq"),
        value: `#${status.manifest_seq}`,
        mono: true,
      });
    }
    if (status.last_source_url) {
      items.push({
        id: "source",
        label: t("update.field.source"),
        value: status.last_source_url,
        mono: true,
      });
    }
    return items;
  }, [currentVersionClean, deployModeLabel, locale, status, t, variantLabel]);

  if (loading) {
    return (
      <ToneCard className="space-y-4 p-5">
        <ToneSkeleton variant="text" className="h-5 w-44" />
        <ToneSkeleton variant="text" className="h-24 w-full" />
        <ToneSkeleton variant="text" className="h-20 w-full" />
      </ToneCard>
    );
  }

  if (!status && loadError) {
    return (
      <ToneAlert
        tone="destructive"
        title={t("update.error.loadFailed")}
        locale={toneLocale}
        action={
          <ToneButton variant="secondary" size="xs" onClick={() => void fetchStatus()}>
            {t("common.retry")}
          </ToneButton>
        }
      >
        {loadError}
      </ToneAlert>
    );
  }

  const releaseNotes = status?.release_notes ?? null;
  const activeNotesSummary =
    notesLang === "zh"
      ? releaseNotes?.summary_zh || releaseNotes?.summary_en
      : releaseNotes?.summary_en || releaseNotes?.summary_zh;
  const activeNotesHighlights =
    notesLang === "zh"
      ? ((releaseNotes?.highlights_zh?.length
          ? releaseNotes.highlights_zh
          : releaseNotes?.highlights_en) ?? [])
      : ((releaseNotes?.highlights_en?.length
          ? releaseNotes.highlights_en
          : releaseNotes?.highlights_zh) ?? []);
  const activeNotesBreaking =
    notesLang === "zh"
      ? ((releaseNotes?.breaking_zh?.length
          ? releaseNotes.breaking_zh
          : releaseNotes?.breaking_en) ?? [])
      : ((releaseNotes?.breaking_en?.length
          ? releaseNotes.breaking_en
          : releaseNotes?.breaking_zh) ?? []);

  const bundleStagedVersion = stripLeadingV(
    bundleResult?.version ||
      bundleResult?.staged_version ||
      bundleResult?.manifest?.channels?.[activeChannel]?.latest ||
      bundleResult?.manifest?.channels?.stable?.latest ||
      status?.latest_version,
  );
  const bundleSeq =
    bundleResult?.manifest_seq ?? bundleResult?.manifest?.seq ?? status?.manifest_seq;
  const bundleFileCount = bundleResult?.extracted_files
    ? Object.keys(bundleResult.extracted_files).length
    : 0;

  return (
    <div className="min-w-0 space-y-6">
      {/* 1. Current Instance & Channel */}
      <ToneSettingsSection
        title={t("update.section.instanceTitle")}
        hint={t("update.section.instanceHint")}
        surface={false}
        action={
          <ToneButton
            variant="secondary"
            size="sm"
            className="min-h-11 sm:min-h-0"
            loading={checking}
            disabled={
              Boolean(status?.offline_mode) || !status?.update_check_enabled || cooldownSec > 0
            }
            onClick={() => void handleCheckNow()}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {checking
              ? t("update.action.checking")
              : cooldownSec > 0
                ? t("update.action.cooldown", { seconds: cooldownSec })
                : t("update.action.checkNow")}
          </ToneButton>
        }
      >
        <div className="space-y-4">
          <ToneDescriptions
            items={instanceItems}
            columns={3}
            density="compact"
            locale={toneLocale}
          />

          <div className="tone-card flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-secondary)]">
              {t("update.channel.label")}
            </span>
            <ToneSegmentedControl<UpdateChannel>
              size="sm"
              options={channelOptions}
              value={activeChannel}
              disabled={switchingChannel}
              aria-label={t("update.channel.label")}
              locale={toneLocale}
              onChange={(next) => void handleChannelChange(next)}
            />
          </div>

          {(checkError || status?.last_error) && (
            <ToneAlert
              tone="warning"
              title={t("update.error.checkFailed", {
                error: checkError || status?.last_error || "",
              })}
              dismissible={Boolean(checkError)}
              onDismiss={() => setCheckError(null)}
              locale={toneLocale}
            />
          )}
        </div>
      </ToneSettingsSection>

      {/* 2. Update Availability, Multi-Hop Path & CVE Advisories */}
      {status && (
        <ToneSettingsSection
          title={t("update.section.availabilityTitle")}
          hint={t("update.section.availabilityHint")}
          bordered
          status={
            status.update_available || status.current_yanked ? (
              <ToneBadge tone={urgencyTone(status.urgency)}>
                {resolveUrgencyLabel(status.urgency, t)}
              </ToneBadge>
            ) : (
              <ToneBadge tone="success">{t("update.status.upToDateTitle")}</ToneBadge>
            )
          }
        >
          <div className="space-y-4">
            {status.current_yanked && (
              <ToneAlert
                tone="destructive"
                title={t("update.status.yankedAlertTitle", { version: currentVersionClean })}
                locale={toneLocale}
              >
                {status.yank_reason?.trim()
                  ? t("update.banner.yankedDesc", { reason: status.yank_reason.trim() })
                  : t("update.banner.yankedDescDefault")}
              </ToneAlert>
            )}

            {status.update_available && latestVersionClean ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <ArrowUpCircle
                        className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="tone-tabular text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
                        {t("update.status.availableTitle", { version: latestVersionClean })}
                      </span>
                      <ToneBadge tone={riskTone(plan?.overall_risk || status.migration_risk)}>
                        {resolveRiskLabel(plan?.overall_risk || status.migration_risk || "safe", t)}
                      </ToneBadge>
                    </div>
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {t("update.status.availableDesc", {
                        current: currentVersionClean,
                        target: latestVersionClean,
                      })}
                    </p>
                  </div>

                  <ToneButton
                    variant="secondary"
                    size="sm"
                    className="min-h-11 sm:min-h-0"
                    onClick={() => setNotesOpen(true)}
                  >
                    <FileText
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("update.action.viewNotes")}
                  </ToneButton>
                </div>

                {/* Mandatory multi-hop upgrade DAG path */}
                {effectiveHops.length > 1 && (
                  <ToneAlert
                    tone="warning"
                    title={t("update.hops.title", { count: effectiveHops.length })}
                    locale={toneLocale}
                  >
                    <div className="space-y-2.5 pt-1">
                      <p className="text-[length:var(--tone-text-caption)]">
                        {t("update.hops.hint")}
                      </p>
                      <ol className="space-y-1.5">
                        {effectiveHops.map((hop, idx) => {
                          const hopReason = isZh
                            ? hop.reason_zh || hop.reason_en
                            : hop.reason_en || hop.reason_zh;
                          return (
                            <li
                              key={`${hop.from}-${hop.to}-${idx}`}
                              className="flex flex-wrap items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-2 text-[length:var(--tone-text-caption)]"
                            >
                              <span className="tone-tabular font-mono font-medium text-[var(--tone-ink)]">
                                {t("update.hops.step", {
                                  index: idx + 1,
                                  from: stripLeadingV(hop.from),
                                  to: stripLeadingV(hop.to),
                                })}
                              </span>
                              <ToneBadge tone={riskTone(hop.migration_risk)}>
                                {resolveRiskLabel(hop.migration_risk, t)}
                              </ToneBadge>
                              {hop.mandatory && (
                                <ToneBadge tone="warning">{t("update.hops.mandatory")}</ToneBadge>
                              )}
                              {hopReason && (
                                <span className="w-full text-[var(--tone-ink-secondary)]">
                                  {hopReason}
                                </span>
                              )}
                            </li>
                          );
                        })}
                      </ol>
                    </div>
                  </ToneAlert>
                )}

                {/* Snooze / Dismiss controls */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-3">
                  <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {hasImmediateSecurity ? (
                      <span>{t("update.action.securityNoMute")}</span>
                    ) : isUpdateSnoozed(status) && status.snoozed_until ? (
                      <span>
                        {t("update.status.snoozedUntil", {
                          date: formatDateTime(status.snoozed_until, locale),
                        })}
                      </span>
                    ) : status.dismissed ? (
                      <span>{t("update.status.dismissed", { version: latestVersionClean })}</span>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {hasImmediateSecurity ? (
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        className="min-h-11 sm:min-h-0"
                        loading={mutingAction}
                        onClick={() => void handleSnooze(1)}
                      >
                        <Clock
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("update.banner.defer24h")}
                      </ToneButton>
                    ) : (
                      <>
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          className="min-h-11 sm:min-h-0"
                          loading={mutingAction}
                          onClick={() => void handleSnooze(7)}
                        >
                          {t("update.action.snooze7d")}
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          className="min-h-11 sm:min-h-0"
                          loading={mutingAction}
                          onClick={() => void handleSnooze(30)}
                        >
                          {t("update.action.snooze30d")}
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="sm"
                          className="min-h-11 sm:min-h-0"
                          loading={mutingAction}
                          onClick={() => void handleDismiss()}
                        >
                          {t("update.action.dismiss")}
                        </ToneButton>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <CheckCircle2
                    className="h-4 w-4 shrink-0 text-[var(--tone-success)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <div>
                    <div className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                      {t("update.status.upToDateTitle")}
                    </div>
                    <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("update.status.upToDateDesc", {
                        channel: activeChannel,
                        version: currentVersionClean,
                      })}
                    </div>
                  </div>
                </div>
                {releaseNotes && (
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    className="min-h-11 sm:min-h-0"
                    onClick={() => setNotesOpen(true)}
                  >
                    <FileText
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("update.action.viewNotes")}
                  </ToneButton>
                )}
              </div>
            )}

            {/* Security Advisories list */}
            {effectiveAdvisories.length > 0 && (
              <div className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-3">
                <div className="flex items-center gap-1.5 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                  <ShieldAlert
                    className="h-4 w-4 shrink-0 text-[var(--tone-danger)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{t("update.advisories.title", { count: effectiveAdvisories.length })}</span>
                </div>
                <div className="space-y-2">
                  {effectiveAdvisories.map((adv) => {
                    const summary = isZh
                      ? adv.summary_zh || adv.summary_en
                      : adv.summary_en || adv.summary_zh;
                    return (
                      <div
                        key={adv.id || adv.cve}
                        className="flex flex-wrap items-start justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2.5"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <ToneBadge tone={severityTone(adv.severity)}>
                              {adv.severity.toUpperCase()}
                            </ToneBadge>
                            <span className="font-mono text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                              {adv.cve || adv.id}
                            </span>
                            {typeof adv.cvss === "number" && adv.cvss > 0 && (
                              <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                {t("update.advisories.cvss", { score: adv.cvss.toFixed(1) })}
                              </span>
                            )}
                          </div>
                          {summary && (
                            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                              {summary}
                            </p>
                          )}
                        </div>
                        {adv.url && (
                          <a
                            href={adv.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="tone-focus inline-flex min-h-11 items-center gap-1 rounded-[var(--tone-radius-sm)] px-2 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-accent-ink)] hover:underline sm:min-h-0"
                          >
                            {t("update.advisories.openLink")}
                            <ExternalLink
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </ToneSettingsSection>
      )}

      {/* 3. Pre-Upgrade Real DB Backup CTA */}
      <ToneSettingsSection
        title={t("update.backup.title")}
        hint={t("update.backup.hint")}
        bordered
        action={
          <ToneButton
            variant="primary"
            size="sm"
            className="min-h-11 sm:min-h-0"
            loading={creatingBackup}
            onClick={() => void handleCreatePreUpgradeBackup()}
          >
            <DatabaseBackup
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {creatingBackup ? t("update.backup.creating") : t("update.backup.createBtn")}
          </ToneButton>
        }
      >
        <div className="space-y-3">
          {status?.external_db_backup && (
            <ToneAlert tone="info" locale={toneLocale}>
              {t("update.backup.externalNotice")}
            </ToneAlert>
          )}
          {lastBackup && (
            <ToneAlert tone="success" title={t("update.backup.successTitle")} locale={toneLocale}>
              <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)]">
                {t("update.backup.successDesc", {
                  id: lastBackup.id || "ok",
                  mode: lastBackup.mode || "pg_dump",
                  size: formatBytes(lastBackup.size_bytes),
                  tables: lastBackup.table_count ?? 0,
                })}
              </span>
            </ToneAlert>
          )}
          {backupError && (
            <ToneAlert
              tone="destructive"
              title={t("update.backup.failedTitle")}
              dismissible
              onDismiss={() => setBackupError(null)}
              locale={toneLocale}
            >
              {backupError}
            </ToneAlert>
          )}
        </div>
      </ToneSettingsSection>

      {/* 4. Deploy-Mode-Aware Upgrade Commands Panel */}
      {status && (
        <ToneSettingsSection
          title={t("update.commands.title")}
          hint={t("update.commands.hint", {
            mode: deployModeLabel,
            variant: variantLabel,
          })}
          bordered
          action={
            <ToneButton
              variant="ghost"
              size="sm"
              className="min-h-11 sm:min-h-0"
              loading={loadingPlan}
              onClick={() => void handleRefreshPlan()}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("update.commands.refreshPlan")}
            </ToneButton>
          }
        >
          {effectiveCommands.length === 0 ? (
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("update.commands.empty")}
            </p>
          ) : (
            <div className="space-y-3">
              {effectiveCommands.map((cmd, idx) => (
                <div
                  key={`${cmd.label}-${idx}`}
                  className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <Terminal
                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                        {cmd.label}
                      </span>
                    </div>
                    <ToneCopyButton
                      value={cmd.command}
                      label={t("update.commands.copy")}
                      size="xs"
                      variant="secondary"
                      locale={toneLocale}
                    />
                  </div>
                  <div className="tone-scrollbar overflow-x-auto rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-3 py-2">
                    <pre className="m-0 font-mono text-[length:var(--tone-text-xs)] leading-relaxed whitespace-pre text-[var(--tone-ink)]">
                      <code>{cmd.command}</code>
                    </pre>
                  </div>
                  {cmd.description && (
                    <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
                      {cmd.description}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </ToneSettingsSection>
      )}

      {/* 5. OEM / systemd 1-Click SSE Upgrade Console (ONLY when fdbase-updater socket is ready) */}
      {status && updaterReady && (
        <ToneSettingsSection
          title={t("update.console.title")}
          hint={t("update.console.hint")}
          bordered
          action={
            <div className="flex flex-wrap items-center gap-2">
              {status.update_available && latestVersionClean && (
                <ToneButton
                  variant="primary"
                  size="sm"
                  className="min-h-11 sm:min-h-0"
                  loading={submittingJob}
                  onClick={() => setConfirmApplyOpen(true)}
                >
                  <ArrowRight
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("update.console.applyBtn", { version: latestVersionClean })}
                </ToneButton>
              )}
              <ToneButton
                variant="secondary"
                size="sm"
                className="min-h-11 sm:min-h-0"
                loading={submittingJob}
                onClick={() => setConfirmRollbackOpen(true)}
              >
                <RotateCcw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("update.console.rollbackBtn")}
              </ToneButton>
            </div>
          }
        >
          <div className="space-y-4">
            {bootChangedVersion && (
              <ToneAlert
                tone="success"
                title={t("update.console.bootChangedTitle")}
                locale={toneLocale}
                action={
                  <ToneButton
                    variant="primary"
                    size="xs"
                    onClick={() => {
                      if (typeof window !== "undefined") {
                        window.location.reload();
                      }
                    }}
                  >
                    {t("update.console.reloadPage")}
                  </ToneButton>
                }
              >
                {t("update.console.bootChangedDesc", { version: bootChangedVersion })}
              </ToneAlert>
            )}

            {streamReconnectAttempt > 0 && (
              <ToneAlert tone="info" locale={toneLocale}>
                {t("update.console.reconnecting", { attempt: streamReconnectAttempt })}
              </ToneAlert>
            )}

            {streamError && (
              <ToneAlert
                tone="destructive"
                dismissible
                onDismiss={() => setStreamError(null)}
                locale={toneLocale}
              >
                {streamError}
              </ToneAlert>
            )}

            {(activeJobId || upgradeEvents.length > 0) && (
              <div className="space-y-3">
                <ToneProgress
                  value={latestEvent?.progress_pct ?? 5}
                  tone={progressBarTone(latestEvent)}
                  label={
                    latestEvent
                      ? `${t("update.console.progressLabel")} · ${latestEvent.phase}`
                      : t("update.console.progressLabel")
                  }
                  showValue
                  locale={toneLocale}
                />

                {upgradeEvents.length > 0 && (
                  <div className="tone-scrollbar max-h-64 space-y-1.5 overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3">
                    {upgradeEvents.map((ev, idx) => (
                      <div
                        key={ev.id || `${ev.phase}-${idx}`}
                        className="flex flex-wrap items-baseline justify-between gap-2 text-[length:var(--tone-text-xs)]"
                      >
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                          <ToneBadge tone={eventStatusTone(ev.status)}>{ev.phase}</ToneBadge>
                          <span className="break-words text-[var(--tone-ink)]">{ev.message}</span>
                        </div>
                        <span className="tone-tabular shrink-0 font-mono text-[var(--tone-ink-muted)]">
                          {ev.progress_pct}% · {formatDateTime(ev.timestamp, locale)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </ToneSettingsSection>
      )}

      {/* 6. HA Cluster Nodes Version Parity Table */}
      {clusterNodes.length > 0 && (
        <ToneSettingsSection
          title={t("update.cluster.title")}
          hint={t("update.cluster.hint")}
          bordered
          surface={false}
          status={
            clusterParity.isConsistent ? (
              <ToneBadge tone="success" className="tone-tabular">
                {t("update.cluster.allAligned", {
                  count: clusterParity.alignedCount,
                  total: clusterParity.total,
                })}
              </ToneBadge>
            ) : (
              <ToneBadge tone="warning" className="tone-tabular">
                {t("update.cluster.drifted", {
                  drifted: clusterParity.driftedCount + clusterParity.unknownCount,
                })}
              </ToneBadge>
            )
          }
        >
          <ToneTable density="compact" bordered>
            <ToneTableHeader>
              <ToneTableRow>
                <ToneTableHead>{t("update.cluster.colNode")}</ToneTableHead>
                <ToneTableHead>{t("update.cluster.colVersion")}</ToneTableHead>
                <ToneTableHead>{t("update.cluster.colMode")}</ToneTableHead>
                <ToneTableHead>{t("update.cluster.colStatus")}</ToneTableHead>
                <ToneTableHead>{t("update.cluster.colParity")}</ToneTableHead>
              </ToneTableRow>
            </ToneTableHeader>
            <ToneTableBody>
              {clusterNodes.map((node) => {
                const nodeVer = stripLeadingV(node.version);
                const isAligned =
                  Boolean(nodeVer) &&
                  (!clusterParity.expectedVersion || nodeVer === clusterParity.expectedVersion);
                return (
                  <ToneTableRow key={node.node_id}>
                    <ToneTableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-medium text-[var(--tone-ink)]">
                          {node.node_id}
                        </span>
                        {node.self && (
                          <ToneBadge tone="info">{t("update.cluster.selfBadge")}</ToneBadge>
                        )}
                      </div>
                    </ToneTableCell>
                    <ToneTableCell className="tone-tabular font-mono">
                      {nodeVer ? `v${nodeVer}` : "—"}
                    </ToneTableCell>
                    <ToneTableCell>
                      {node.deploy_mode ? resolveDeployModeLabel(node.deploy_mode, t) : "—"}
                    </ToneTableCell>
                    <ToneTableCell>
                      <ToneBadge tone={node.status === "online" ? "success" : "warning"}>
                        {node.status}
                      </ToneBadge>
                    </ToneTableCell>
                    <ToneTableCell>
                      {!nodeVer ? (
                        <ToneBadge tone="neutral">{t("update.cluster.parityUnknown")}</ToneBadge>
                      ) : isAligned ? (
                        <ToneBadge tone="success">{t("update.cluster.parityAligned")}</ToneBadge>
                      ) : (
                        <ToneBadge tone="warning">{t("update.cluster.parityDrifted")}</ToneBadge>
                      )}
                    </ToneTableCell>
                  </ToneTableRow>
                );
              })}
            </ToneTableBody>
          </ToneTable>
        </ToneSettingsSection>
      )}

      {/* 7. Air-Gapped / Offline .fdbpkg Bundle Upload Card */}
      <ToneSettingsSection
        title={t("update.offline.title")}
        hint={t("update.offline.hint")}
        bordered
        action={
          <ToneButton
            variant="secondary"
            size="sm"
            className="min-h-11 sm:min-h-0"
            disabled={!selectedBundleFile || uploadingBundle}
            loading={uploadingBundle}
            onClick={() => void handleUploadBundle()}
          >
            <HardDriveUpload
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {uploadingBundle ? t("update.offline.uploading") : t("update.offline.uploadBtn")}
          </ToneButton>
        }
      >
        <div className="space-y-3">
          <ToneFileDropzone
            files={uploadQueue}
            accept=".fdbpkg"
            multiple={false}
            maxFiles={1}
            disabled={uploadingBundle}
            hint={t("update.offline.dropHint")}
            locale={toneLocale}
            onFilesSelected={handleBundleFilesSelected}
            onRemoveFile={handleRemoveBundleFile}
          />

          {bundleResult && (
            <ToneAlert tone="success" title={t("update.offline.successTitle")} locale={toneLocale}>
              <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)]">
                {t("update.offline.successDesc", {
                  seq: bundleSeq ?? 0,
                  version: bundleStagedVersion || currentVersionClean,
                  files: bundleFileCount,
                  size: formatBytes(bundleResult.total_bytes),
                })}
              </span>
            </ToneAlert>
          )}

          {bundleError && (
            <ToneAlert
              tone="destructive"
              title={t("update.offline.failedTitle")}
              dismissible
              onDismiss={() => setBundleError(null)}
              locale={toneLocale}
            >
              {bundleError}
            </ToneAlert>
          )}
        </div>
      </ToneSettingsSection>

      {/* Bilingual Release Notes ToneSheet Drawer */}
      <ToneSheet
        open={notesOpen}
        onClose={() => {
          setNotesOpen(false);
          setNotesLangOverride(null);
        }}
        side="right"
        size="lg"
        title={t("update.notes.title", {
          version: latestVersionClean || currentVersionClean,
        })}
        subtitle={t("update.notes.subtitle")}
        locale={toneLocale}
        footer={
          releaseNotes?.url ? (
            <a
              href={releaseNotes.url}
              target="_blank"
              rel="noopener noreferrer"
              className="tone-focus inline-flex min-h-11 items-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-1.5 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] sm:min-h-0"
            >
              {t("update.notes.openRelease")}
              <ExternalLink
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </a>
          ) : undefined
        }
      >
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ToneSegmentedControl<"zh" | "en">
              size="sm"
              options={notesLangOptions}
              value={notesLang}
              onChange={setNotesLangOverride}
              locale={toneLocale}
            />
            {status?.migration_risk && (
              <ToneBadge tone={riskTone(status.migration_risk)}>
                {resolveRiskLabel(status.migration_risk, t)}
              </ToneBadge>
            )}
          </div>

          {activeNotesSummary && (
            <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
              {activeNotesSummary}
            </p>
          )}

          {activeNotesBreaking.length > 0 && (
            <ToneAlert
              tone="warning"
              title={t("update.notes.breaking")}
              icon={
                <AlertTriangle
                  size={15}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="shrink-0 text-[var(--tone-warning)]"
                />
              }
              locale={toneLocale}
            >
              <ul className="list-disc space-y-1 ps-4 pt-1">
                {activeNotesBreaking.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </ToneAlert>
          )}

          {activeNotesHighlights.length > 0 ? (
            <div className="space-y-2">
              <h3 className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                {t("update.notes.highlights")}
              </h3>
              <ul className="space-y-2">
                {activeNotesHighlights.map((item, idx) => (
                  <li
                    key={idx}
                    className="flex items-start gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink)]"
                  >
                    <span
                      aria-hidden="true"
                      className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-accent)]"
                    />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            !activeNotesSummary && (
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("update.notes.empty")}
              </p>
            )
          )}
        </div>
      </ToneSheet>

      {/* Confirm dialogs for OEM 1-Click Apply & Rollback (never browser confirm()) */}
      <ToneConfirmDialog
        open={confirmApplyOpen}
        onClose={() => setConfirmApplyOpen(false)}
        onConfirm={() => void handleConfirmApply()}
        loading={submittingJob}
        title={t("update.console.confirmApplyTitle", {
          version: latestVersionClean || currentVersionClean,
        })}
        message={t("update.console.confirmApplyMsg")}
        confirmLabel={t("update.console.applyBtn", {
          version: latestVersionClean || currentVersionClean,
        })}
        locale={toneLocale}
      />

      <ToneConfirmDialog
        open={confirmRollbackOpen}
        onClose={() => setConfirmRollbackOpen(false)}
        onConfirm={() => void handleConfirmRollback()}
        loading={submittingJob}
        destructive
        title={t("update.console.confirmRollbackTitle")}
        message={t("update.console.confirmRollbackMsg")}
        confirmLabel={t("update.console.rollbackBtn")}
        locale={toneLocale}
      />
    </div>
  );
}
