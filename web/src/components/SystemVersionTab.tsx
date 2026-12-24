import { DatabaseBackup, RefreshCw, Server, Terminal, WifiOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDescriptions, type ToneDescriptionItem } from "@/components/ui/descriptions";
import type { ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import {
  computeClusterParity,
  formatShortCommit,
  getClusterNodes,
  hasImmediateSecurityAlert,
  isUpdaterAvailable,
} from "@/lib/system-update";
import type {
  BackupRecord,
  OfflineBundleImportResult,
  SystemUpdateStatus,
  SystemUpgradeEvent,
  SystemUpgradePlan,
  UpdateChannel,
} from "@/types";

import { SystemAvailabilitySection } from "./settings/system-version/SystemAvailabilitySection";
import { SystemClusterParitySection } from "./settings/system-version/SystemClusterParitySection";
import { SystemOfflineBundleSection } from "./settings/system-version/SystemOfflineBundleSection";
import { SystemReleaseNotesSheet } from "./settings/system-version/SystemReleaseNotesSheet";
import { SystemUpgradeConsoleSection } from "./settings/system-version/SystemUpgradeConsoleSection";
import {
  formatBytes,
  formatDateTime,
  mergeUpgradeEvent,
  normalizeChannel,
  resolveBundleSummary,
  resolveDeployModeLabel,
  resolveEffectiveUpgradeArtifacts,
  resolveVariantLabel,
  stripLeadingV,
} from "./settings/system-version/system-version-utils";

export interface SystemVersionTabProps {
  refreshTick?: number;
  initialStatus?: SystemUpdateStatus | null;
  onStatusChange?: (status: SystemUpdateStatus | null) => void;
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
        setLoadError(formatHumanError(err, t, "update.error.loadFailed").message);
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
        setLoadError(formatHumanError(err, t, "update.error.loadFailed").message);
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
      setCheckError(formatHumanError(err, t, "update.error.loadFailed").message);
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
        setCheckError(formatHumanError(err, t, "update.error.loadFailed").message);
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
      toneToast.error(formatHumanError(err, t, "update.error.loadFailed").message);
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
        toneToast.error(formatHumanError(err, t, "update.error.loadFailed").message);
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
      toneToast.error(formatHumanError(err, t, "update.error.loadFailed").message);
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
      setBackupError(formatHumanError(err, t, "update.backup.failedTitle").message);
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
          setUpgradeEvents((prev) => mergeUpgradeEvent(prev, ev));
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
          setStreamError(formatHumanError(err, t, "update.error.loadFailed").message);
        },
        onComplete: () => {
          setStreamReconnectAttempt(0);
          void fetchStatus();
        },
      });
    },
    [fetchStatus, status?.current_version, status?.latest_version, t],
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
      setStreamError(formatHumanError(err, t, "update.error.loadFailed").message);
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
      setStreamError(formatHumanError(err, t, "update.error.loadFailed").message);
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
      const msg = formatHumanError(err, t, "update.offline.failedTitle").message;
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

  const {
    commands: effectiveCommands,
    hops: effectiveHops,
    advisories: effectiveAdvisories,
  } = useMemo(() => resolveEffectiveUpgradeArtifacts(status, plan), [plan, status]);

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
  const {
    stagedVersion: bundleStagedVersion,
    seq: bundleSeq,
    fileCount: bundleFileCount,
  } = resolveBundleSummary(bundleResult, activeChannel, status);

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
        <SystemAvailabilitySection
          status={status}
          plan={plan}
          activeChannel={activeChannel}
          currentVersionClean={currentVersionClean}
          latestVersionClean={latestVersionClean}
          effectiveHops={effectiveHops}
          effectiveAdvisories={effectiveAdvisories}
          hasImmediateSecurity={hasImmediateSecurity}
          mutingAction={mutingAction}
          hasReleaseNotes={Boolean(releaseNotes)}
          onOpenNotes={() => setNotesOpen(true)}
          onSnooze={(days) => void handleSnooze(days)}
          onDismiss={() => void handleDismiss()}
        />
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
        <SystemUpgradeConsoleSection
          status={status}
          latestVersionClean={latestVersionClean}
          submittingJob={submittingJob}
          activeJobId={activeJobId}
          upgradeEvents={upgradeEvents}
          latestEvent={latestEvent}
          streamReconnectAttempt={streamReconnectAttempt}
          streamError={streamError}
          bootChangedVersion={bootChangedVersion}
          onRequestApply={() => setConfirmApplyOpen(true)}
          onRequestRollback={() => setConfirmRollbackOpen(true)}
          onDismissStreamError={() => setStreamError(null)}
        />
      )}

      {/* 6. HA Cluster Nodes Version Parity Table */}
      {clusterNodes.length > 0 && (
        <SystemClusterParitySection clusterNodes={clusterNodes} clusterParity={clusterParity} />
      )}

      {/* 7. Air-Gapped / Offline .fdbpkg Bundle Upload Card */}
      <SystemOfflineBundleSection
        selectedBundleFile={selectedBundleFile}
        uploadQueue={uploadQueue}
        uploadingBundle={uploadingBundle}
        bundleResult={bundleResult}
        bundleError={bundleError}
        bundleStagedVersion={bundleStagedVersion}
        bundleSeq={bundleSeq}
        bundleFileCount={bundleFileCount}
        currentVersionClean={currentVersionClean}
        onFilesSelected={handleBundleFilesSelected}
        onRemoveFile={handleRemoveBundleFile}
        onUpload={() => void handleUploadBundle()}
        onDismissError={() => setBundleError(null)}
      />

      {/* Bilingual Release Notes ToneSheet Drawer */}
      <SystemReleaseNotesSheet
        open={notesOpen}
        onClose={() => {
          setNotesOpen(false);
          setNotesLangOverride(null);
        }}
        version={latestVersionClean || currentVersionClean}
        migrationRisk={status?.migration_risk}
        releaseNotes={releaseNotes}
        notesLang={notesLang}
        notesLangOptions={notesLangOptions}
        onChangeNotesLang={setNotesLangOverride}
      />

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
