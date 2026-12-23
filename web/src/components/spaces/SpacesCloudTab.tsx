import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  History,
  PlugZap,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { EcosystemLogo } from "@/components/ProviderLogo";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneBanner } from "@/components/ui/banner";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneProgress } from "@/components/ui/progress";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { toneToast } from "@/components/ui/toaster";
import { SpacesVaultIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { apiData, type AssetConflictResolution, useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import type {
  AssetConflictItem,
  AssetStoreItem,
  AssetStoreProvider,
  AssetStoreRole,
  AssetStoreTestResponse,
  AssetSyncRun,
} from "@/types";
import { formatBytes } from "./space-utils";

const PUBLIC_CLOUD_PROVIDERS: ReadonlySet<AssetStoreProvider> = new Set([
  "gdrive",
  "feishu_drive",
  "onedrive",
  "sharepoint",
]);

interface SpacesCloudTabProps {
  spaceSlug: string;
  isLocalOnlySpace: boolean;
  onOpenConflictFile: (relPath: string) => void;
  onCountChange?: (count: number) => void;
}

function cloudStatusTone(status?: string): ToneBadgeTone {
  if (status === "ready") return "success";
  if (status === "syncing") return "info";
  if (status === "reauth_required" || status === "paused") return "warning";
  if (status === "error") return "destructive";
  return "neutral";
}

function cloudStatusLabelKey(status?: string): TranslationKey {
  switch (status) {
    case "ready":
      return "vault.cloud.status.ready";
    case "syncing":
      return "vault.cloud.status.syncing";
    case "error":
      return "vault.cloud.status.error";
    case "paused":
      return "vault.cloud.status.paused";
    case "reauth_required":
      return "vault.cloud.status.reauth_required";
    default:
      return "vault.cloud.status.pending";
  }
}

function cloudProviderLabelKey(provider: AssetStoreProvider): TranslationKey {
  switch (provider) {
    case "gdrive":
      return "vault.cloud.provider.gdrive";
    case "feishu_drive":
      return "vault.cloud.provider.feishu_drive";
    case "onedrive":
      return "vault.cloud.provider.onedrive";
    case "sharepoint":
      return "vault.cloud.provider.sharepoint";
    case "s3":
      return "vault.cloud.provider.s3";
    case "webdav":
      return "vault.cloud.provider.webdav";
  }
}

function resolveCloudLogoKey(
  store: Pick<AssetStoreItem, "provider" | "root_ref" | "name">,
): string {
  const hint = `${store.name} ${store.root_ref}`.toLowerCase();
  if (store.provider === "s3" && (hint.includes("r2.") || hint.includes("cloudflare"))) {
    return "r2";
  }
  if (store.provider === "feishu_drive") return "feishu";
  if (store.provider === "gdrive") return "google";
  if (store.provider === "onedrive" || store.provider === "sharepoint") return "azure";
  return store.provider;
}

function cloudRoleLabelKey(role: AssetStoreRole): TranslationKey {
  if (role === "primary") return "vault.cloud.role.primary";
  if (role === "cold") return "vault.cloud.role.cold";
  return "vault.cloud.role.mirror";
}

export function SpacesCloudTab({
  spaceSlug,
  isLocalOnlySpace,
  onOpenConflictFile,
  onCountChange,
}: SpacesCloudTabProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  const [stores, setStores] = useState<AssetStoreItem[]>([]);
  const [conflicts, setConflicts] = useState<AssetConflictItem[]>([]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [syncingStoreId, setSyncingStoreId] = useState<string | null>(null);
  const [lastFailedSyncStore, setLastFailedSyncStore] = useState<AssetStoreItem | null>(null);
  const [testingStoreId, setTestingStoreId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, AssetStoreTestResponse>>({});
  const [pendingDeleteStore, setPendingDeleteStore] = useState<AssetStoreItem | null>(null);
  const [deletingStore, setDeletingStore] = useState(false);
  const [resolvingConflictId, setResolvingConflictId] = useState<string | null>(null);

  // Sync history sheet
  const [runsStore, setRunsStore] = useState<AssetStoreItem | null>(null);
  const [syncRuns, setSyncRuns] = useState<AssetSyncRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);

  // Mount dialog
  const [mountOpen, setMountOpen] = useState(false);
  const [mounting, setMounting] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);
  const [storeName, setStoreName] = useState("");
  const [storeSlug, setStoreSlug] = useState("");
  const [storeProvider, setStoreProvider] = useState<AssetStoreProvider>(
    isLocalOnlySpace ? "webdav" : "gdrive",
  );
  const [storeRole, setStoreRole] = useState<AssetStoreRole>("mirror");
  const [storeRootRef, setStoreRootRef] = useState("");
  const [storeSyncMode, setStoreSyncMode] = useState("webhook_poll");
  const [s3Endpoint, setS3Endpoint] = useState("");
  const [s3Bucket, setS3Bucket] = useState("");
  const [s3Region, setS3Region] = useState("us-east-1");
  const [s3AccessKey, setS3AccessKey] = useState("");
  const [s3SecretKey, setS3SecretKey] = useState("");
  const [webdavBaseUrl, setWebdavBaseUrl] = useState("");
  const [webdavUsername, setWebdavUsername] = useState("");
  const [webdavPassword, setWebdavPassword] = useState("");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [oauthRefreshToken, setOauthRefreshToken] = useState("");
  const [oauthRootFolderId, setOauthRootFolderId] = useState("");

  const loading = loadedKey !== `${spaceSlug}:${refreshTick}`;
  const reload = useCallback(() => setRefreshTick((tick) => tick + 1), []);

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    let active = true;
    const key = `${spaceSlug}:${refreshTick}`;
    Promise.all([api.listAssetStores(spaceSlug), api.listAssetConflicts(spaceSlug).catch(() => [])])
      .then(([storeList, conflictList]) => {
        if (!active) return;
        setStores(storeList);
        setConflicts(conflictList);
        setError(null);
        onCountChange?.(storeList.length);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setStores([]);
        setConflicts([]);
        setError(formatHumanError(err, tRef.current, "vault.cloud.syncFailed").message);
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });
    return () => {
      active = false;
    };
  }, [onCountChange, refreshTick, spaceSlug]);

  const providerOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "gdrive", label: t("vault.cloud.provider.gdrive") },
      { value: "feishu_drive", label: t("vault.cloud.provider.feishu_drive") },
      { value: "onedrive", label: t("vault.cloud.provider.onedrive") },
      { value: "sharepoint", label: t("vault.cloud.provider.sharepoint") },
      { value: "s3", label: t("vault.cloud.provider.s3") },
      { value: "webdav", label: t("vault.cloud.provider.webdav") },
    ],
    [t],
  );

  const roleOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "mirror", label: t("vault.cloud.role.mirror") },
      { value: "primary", label: t("vault.cloud.role.primary") },
      { value: "cold", label: t("vault.cloud.role.cold") },
    ],
    [t],
  );

  const syncModeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "webhook_poll", label: t("vault.cloud.dialog.syncMode.webhook_poll") },
      { value: "poll", label: t("vault.cloud.dialog.syncMode.poll") },
      { value: "manual", label: t("vault.cloud.dialog.syncMode.manual") },
    ],
    [t],
  );

  const resetMountForm = useCallback(() => {
    setMountError(null);
    setStoreName("");
    setStoreSlug("");
    setStoreRootRef("");
    setS3Endpoint("");
    setS3Bucket("");
    setS3Region("us-east-1");
    setS3AccessKey("");
    setS3SecretKey("");
    setWebdavBaseUrl("");
    setWebdavUsername("");
    setWebdavPassword("");
    setOauthClientId("");
    setOauthClientSecret("");
    setOauthRefreshToken("");
    setOauthRootFolderId("");
  }, []);

  const closeMountDialog = useCallback(() => {
    if (mounting) return;
    setMountOpen(false);
    resetMountForm();
  }, [mounting, resetMountForm]);

  async function handleMountStore() {
    if (mounting) return;
    const name = storeName.trim();
    const credentials: Record<string, string> = {};
    let resolvedRootRef = storeRootRef.trim();
    let authMode = "none";

    if (storeProvider === "s3") {
      if (s3Endpoint.trim()) credentials.endpoint = s3Endpoint.trim();
      if (s3Bucket.trim()) credentials.bucket = s3Bucket.trim();
      credentials.region = s3Region.trim() || "us-east-1";
      if (s3AccessKey.trim()) credentials.access_key_id = s3AccessKey.trim();
      if (s3SecretKey.trim()) credentials.secret_access_key = s3SecretKey.trim();
      if (!resolvedRootRef && s3Bucket.trim()) resolvedRootRef = s3Bucket.trim();
      if (s3AccessKey.trim() || s3SecretKey.trim()) authMode = "access_key";
    } else if (storeProvider === "webdav") {
      const baseUrl = webdavBaseUrl.trim();
      if (baseUrl) {
        credentials.endpoint = baseUrl;
        credentials.base_url = baseUrl;
      }
      if (webdavUsername.trim()) credentials.username = webdavUsername.trim();
      if (webdavPassword.trim()) credentials.password = webdavPassword.trim();
      if (!resolvedRootRef) resolvedRootRef = baseUrl || "/";
      if (webdavUsername.trim() || webdavPassword.trim()) authMode = "access_key";
    } else {
      const cid = oauthClientId.trim();
      const csec = oauthClientSecret.trim();
      const rtok = oauthRefreshToken.trim();
      const rfid = oauthRootFolderId.trim();
      if (storeProvider === "feishu_drive") {
        if (cid) credentials.app_id = cid;
        if (csec) credentials.app_secret = csec;
        if (rtok) credentials.refresh_token = rtok;
        if (rfid) credentials.root_folder_id = rfid;
        if (cid || csec) authMode = "tenant_app";
      } else {
        if (cid) credentials.client_id = cid;
        if (csec) credentials.client_secret = csec;
        if (rtok) credentials.refresh_token = rtok;
        if (rfid) credentials.root_folder_id = rfid;
        if (cid || rtok) authMode = "oauth_user";
      }
      if (!resolvedRootRef && rfid) resolvedRootRef = rfid;
    }

    if (!name || !resolvedRootRef) {
      setMountError(t("vault.cloud.dialog.requiredError"));
      return;
    }

    setMounting(true);
    setMountError(null);
    try {
      const created = await api.createAssetStore(spaceSlug, {
        name,
        slug: storeSlug.trim() || undefined,
        provider: storeProvider,
        role: storeRole,
        root_ref: resolvedRootRef,
        sync_mode: storeSyncMode,
        auth_mode: authMode,
        credentials: Object.keys(credentials).length > 0 ? credentials : undefined,
      });
      setStores((prev) => {
        const next = [created, ...prev];
        onCountChange?.(next.length);
        return next;
      });
      setMountOpen(false);
      resetMountForm();
      toneToast.success(t("vault.cloud.mountedToast", { name: created.name }));
    } catch (err) {
      setMountError(formatHumanError(err, t, "vault.cloud.syncFailed").message);
    } finally {
      setMounting(false);
    }
  }

  async function handleTestStore(store: AssetStoreItem) {
    if (testingStoreId) return;
    setTestingStoreId(store.id);
    try {
      const res = await api.testAssetStoreConnection(spaceSlug, store.id);
      setTestResults((prev) => ({ ...prev, [store.id]: res }));
      if (res.ok) {
        toneToast.success(
          typeof res.latency_ms === "number"
            ? t("vault.cloud.testOk", { latency: res.latency_ms })
            : t("vault.cloud.testOkNoLatency"),
        );
      } else {
        toneToast.error(
          t("vault.cloud.testFailed", { error: res.error || res.message || "Error" }),
        );
      }
    } catch (err) {
      const msg = formatHumanError(err, t, "vault.cloud.syncFailed").message;
      setTestResults((prev) => ({ ...prev, [store.id]: { ok: false, error: msg } }));
      toneToast.error(t("vault.cloud.testFailed", { error: msg }));
    } finally {
      setTestingStoreId(null);
    }
  }

  async function handleSyncStore(store: AssetStoreItem) {
    if (syncingStoreId) return;
    setSyncingStoreId(store.id);
    setLastFailedSyncStore(null);
    setError(null);
    try {
      const run = await api.syncAssetStore(store.id);
      reload();
      toneToast.success(
        t("vault.cloud.syncSuccess", {
          synced: run.files_synced ?? 0,
          conflicts: run.conflicts_created ?? 0,
        }),
      );
    } catch (err) {
      setLastFailedSyncStore(store);
      setError(formatHumanError(err, t, "vault.cloud.syncFailed").message);
    } finally {
      setSyncingStoreId(null);
    }
  }

  async function handleDeleteStore() {
    if (!pendingDeleteStore || deletingStore) return;
    const target = pendingDeleteStore;
    setDeletingStore(true);
    setError(null);
    try {
      await apiData.deleteAssetStore(target.id);
      setStores((prev) => {
        const next = prev.filter((s) => s.id !== target.id);
        onCountChange?.(next.length);
        return next;
      });
      setPendingDeleteStore(null);
      toneToast.success(td("vault.ext.storeDeletedToast", { name: target.name }));
    } catch (err) {
      setError(formatHumanError(err, t, "vault.deleteFailed").message);
    } finally {
      setDeletingStore(false);
    }
  }

  async function handleResolveConflict(fileId: string, resolution: AssetConflictResolution) {
    if (!fileId || resolvingConflictId) return;
    setResolvingConflictId(`${fileId}:${resolution}`);
    setError(null);
    try {
      await apiData.resolveAssetConflict(spaceSlug, fileId, resolution);
      setConflicts((prev) => prev.filter((c) => c.id !== fileId));
      toneToast.success(td("vault.ext.conflictResolvedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "vault.cloud.syncFailed").message);
    } finally {
      setResolvingConflictId(null);
    }
  }

  async function openSyncRuns(store: AssetStoreItem) {
    setRunsStore(store);
    setSyncRuns([]);
    setRunsError(null);
    setLoadingRuns(true);
    try {
      const list = await apiData.listAssetSyncRuns(store.id);
      setSyncRuns(list);
    } catch (err) {
      setSyncRuns([]);
      setRunsError(formatHumanError(err, t, "vault.cloud.syncFailed").message);
    } finally {
      setLoadingRuns(false);
    }
  }

  function handleMountInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
      e.preventDefault();
      void handleMountStore();
    }
  }

  return (
    <div className="min-w-0 max-w-full space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <ToneButton
          variant={!loading && stores.length === 0 ? "secondary" : "primary"}
          size="sm"
          onClick={() => {
            setMountError(null);
            setMountOpen(true);
          }}
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("vault.cloud.mountBtn")}
        </ToneButton>
        <ToneButton
          variant="ghost"
          size="icon-sm"
          loading={loading}
          onClick={reload}
          aria-label={t("common.refresh")}
          className="tone-touch-target"
        >
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneButton>
      </div>

      {isLocalOnlySpace && (
        <ToneBanner tone="warning" locale={toneLocale}>
          {t("vault.cloud.localOnlyWarning")}
        </ToneBanner>
      )}
      {conflicts.length > 0 && (
        <ToneBanner
          tone="warning"
          title={t("vault.cloud.conflictsTitle")}
          locale={toneLocale}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={() => onOpenConflictFile(conflicts[0].rel_path)}
            >
              {t("vault.cloud.openConflictFile")}
            </ToneButton>
          }
        >
          {t("vault.cloud.conflictsCount", { count: conflicts.length })}
        </ToneBanner>
      )}
      {error && (
        <ToneBanner
          tone="destructive"
          dismissible
          locale={toneLocale}
          onDismiss={() => {
            setLastFailedSyncStore(null);
            setError(null);
          }}
          action={
            lastFailedSyncStore ? (
              <ToneButton
                variant="secondary"
                size="xs"
                loading={syncingStoreId === lastFailedSyncStore.id}
                onClick={() => void handleSyncStore(lastFailedSyncStore)}
              >
                {t("vault.cloud.syncNow")}
              </ToneButton>
            ) : (
              <ToneButton variant="secondary" size="xs" onClick={reload}>
                {t("common.refresh")}
              </ToneButton>
            )
          }
        >
          {error}
        </ToneBanner>
      )}

      {loading && stores.length === 0 ? (
        <div className="py-4">
          <ToneSkeleton variant="text" lines={4} />
        </div>
      ) : stores.length === 0 ? (
        <div className="py-6">
          <ToneEmptyState
            compact
            illustration={<SpacesVaultIllustration size="md" animated />}
            title={t("vault.cloud.emptyTitle")}
            description={t("vault.cloud.emptyDesc")}
            action={
              <ToneButton
                variant="primary"
                size="sm"
                onClick={() => {
                  setMountError(null);
                  setMountOpen(true);
                }}
              >
                <Cloud className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("vault.cloud.mountBtn")}
              </ToneButton>
            }
          />
        </div>
      ) : (
        <ToneCard radius="lg" className="p-4">
          <ToneAnimatedList
            animateOnMount
            disableLayout
            className="divide-y divide-[var(--tone-border-subtle)]"
          >
            {stores.map((store, idx) => {
              const isSyncing = syncingStoreId === store.id;
              const isTesting = testingStoreId === store.id;
              const testRes = testResults[store.id];
              const quotaPct =
                typeof store.used_bytes === "number" &&
                typeof store.quota_bytes === "number" &&
                store.quota_bytes > 0
                  ? Math.min(100, Math.round((store.used_bytes / store.quota_bytes) * 100))
                  : null;
              return (
                <ToneAnimatedItem
                  key={store.id}
                  staggerIndex={idx}
                  className="flex flex-col gap-3 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <EcosystemLogo
                        tool={resolveCloudLogoKey(store)}
                        name={store.name || store.provider}
                        size={18}
                        variant="duotone"
                      />
                      <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                        {store.name}
                      </span>
                      <ToneBadge tone={cloudStatusTone(store.status)}>
                        {t(cloudStatusLabelKey(store.status))}
                      </ToneBadge>
                      <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {t(cloudProviderLabelKey(store.provider))} ·{" "}
                        {t(cloudRoleLabelKey(store.role))}
                      </span>
                      {testRes && (
                        <ToneBadge
                          tone={testRes.ok ? "success" : "destructive"}
                          className="tone-tabular"
                        >
                          {testRes.ok ? (
                            <CheckCircle2
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          ) : (
                            <AlertTriangle
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          )}
                          {testRes.ok
                            ? typeof testRes.latency_ms === "number"
                              ? `${testRes.latency_ms}ms`
                              : "OK"
                            : "Error"}
                        </ToneBadge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      <span className="truncate">{store.root_ref}</span>
                      {typeof store.used_bytes === "number" && (
                        <span className="font-sans tone-tabular">
                          · {formatBytes(store.used_bytes)}
                          {store.quota_bytes ? ` / ${formatBytes(store.quota_bytes)}` : ""}
                        </span>
                      )}
                    </div>
                    {quotaPct !== null && (
                      <div className="max-w-xs pt-0.5">
                        <ToneProgress
                          value={quotaPct}
                          max={100}
                          size="sm"
                          tone={quotaPct > 90 ? "warning" : "neutral"}
                          ariaLabel={store.name}
                          locale={toneLocale}
                        />
                      </div>
                    )}
                    {store.last_error && (
                      <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-danger-ink)]">
                        {store.last_error}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      loading={isTesting}
                      disabled={Boolean(testingStoreId) || isSyncing}
                      onClick={() => void handleTestStore(store)}
                    >
                      <PlugZap
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isTesting ? t("vault.cloud.testing") : t("vault.cloud.testBtn")}
                    </ToneButton>
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      loading={isSyncing}
                      disabled={Boolean(syncingStoreId)}
                      onClick={() => void handleSyncStore(store)}
                    >
                      <RefreshCw
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isSyncing ? t("vault.cloud.syncing") : t("vault.cloud.syncNow")}
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={td("vault.ext.syncHistory")}
                      className="tone-touch-target"
                      onClick={() => void openSyncRuns(store)}
                    >
                      <History
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={td("vault.ext.deleteStore")}
                      onClick={() => setPendingDeleteStore(store)}
                      className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                    >
                      <Trash2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                </ToneAnimatedItem>
              );
            })}
          </ToneAnimatedList>
        </ToneCard>
      )}

      {/* Conflict Center (only shown when conflicts exist) */}
      {conflicts.length > 0 && (
        <ToneCard radius="lg" className="space-y-2.5 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              <AlertTriangle
                className="h-4 w-4 text-[var(--tone-warning)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("vault.cloud.conflictsTitle")}
            </span>
            <ToneBadge tone="warning" className="tone-tabular">
              {t("vault.cloud.conflictsCount", { count: conflicts.length })}
            </ToneBadge>
          </div>
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {conflicts.map((item) => (
              <div
                key={item.id || item.rel_path}
                className="flex flex-wrap items-center justify-between gap-2 py-2.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <span className="truncate font-mono text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                    {item.rel_path}
                  </span>
                  {item.conflict_reason && (
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {item.conflict_reason}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    onClick={() => onOpenConflictFile(item.rel_path)}
                  >
                    {t("vault.cloud.openConflictFile")}
                  </ToneButton>
                  {item.id && (
                    <>
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        loading={resolvingConflictId === `${item.id}:keep_local`}
                        disabled={Boolean(resolvingConflictId)}
                        onClick={() => void handleResolveConflict(item.id, "keep_local")}
                      >
                        {td("vault.ext.keepLocal")}
                      </ToneButton>
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        loading={resolvingConflictId === `${item.id}:keep_remote`}
                        disabled={Boolean(resolvingConflictId)}
                        onClick={() => void handleResolveConflict(item.id, "keep_remote")}
                      >
                        {td("vault.ext.keepRemote")}
                      </ToneButton>
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        loading={resolvingConflictId === `${item.id}:keep_both`}
                        disabled={Boolean(resolvingConflictId)}
                        onClick={() => void handleResolveConflict(item.id, "keep_both")}
                      >
                        {td("vault.ext.keepBoth")}
                      </ToneButton>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </ToneCard>
      )}

      {/* Mount Store Dialog */}
      <ToneDialog
        open={mountOpen}
        onClose={closeMountDialog}
        closeDisabled={mounting}
        title={t("vault.cloud.dialog.title")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={mounting}
              onClick={closeMountDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={mounting}
              onClick={() => void handleMountStore()}
            >
              {t("vault.cloud.dialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {mountError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "挂载云盘失败" : "Could not mount cloud drive"}
              dismissible
              onDismiss={() => setMountError(null)}
            >
              {mountError}
            </ToneAlert>
          )}
          {isLocalOnlySpace && PUBLIC_CLOUD_PROVIDERS.has(storeProvider) && (
            <ToneAlert
              tone="warning"
              title={toneLocale === "zh" ? "本地空间限制" : "Local-only space restriction"}
            >
              {t("vault.cloud.dialog.localOnlyBlocked")}
            </ToneAlert>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <ToneLabel htmlFor="cloud-store-name" required>
                {t("vault.cloud.dialog.name")}
              </ToneLabel>
              <ToneInput
                id="cloud-store-name"
                value={storeName}
                error={Boolean(mountError && !storeName.trim())}
                onChange={(e) => {
                  setStoreName(e.target.value);
                  if (mountError) setMountError(null);
                }}
                onKeyDown={handleMountInputKeyDown}
                placeholder={t("vault.cloud.dialog.namePlaceholder")}
              />
            </div>
            <div className="space-y-1.5">
              <ToneLabel htmlFor="cloud-store-provider">
                {t("vault.cloud.dialog.provider")}
              </ToneLabel>
              <ToneSelect
                id="cloud-store-provider"
                value={storeProvider}
                onValueChange={(v) => setStoreProvider(v as AssetStoreProvider)}
                options={providerOptions}
                aria-label={t("vault.cloud.dialog.provider")}
              />
            </div>
          </div>

          {storeProvider === "s3" ? (
            <div className="space-y-1.5">
              <ToneLabel htmlFor="cloud-s3-bucket" required>
                {t("vault.cloud.dialog.s3Bucket")}
              </ToneLabel>
              <ToneInput
                id="cloud-s3-bucket"
                value={s3Bucket}
                error={Boolean(mountError && !s3Bucket.trim() && !storeRootRef.trim())}
                onChange={(e) => {
                  setS3Bucket(e.target.value);
                  if (mountError) setMountError(null);
                }}
                onKeyDown={handleMountInputKeyDown}
                placeholder="bucket"
                className="font-mono"
              />
            </div>
          ) : storeProvider === "webdav" ? (
            <div className="space-y-1.5">
              <ToneLabel htmlFor="cloud-webdav-url" required>
                {t("vault.cloud.dialog.webdavUrl")}
              </ToneLabel>
              <ToneInput
                id="cloud-webdav-url"
                value={webdavBaseUrl}
                error={Boolean(mountError && !webdavBaseUrl.trim() && !storeRootRef.trim())}
                onChange={(e) => {
                  setWebdavBaseUrl(e.target.value);
                  if (mountError) setMountError(null);
                }}
                onKeyDown={handleMountInputKeyDown}
                placeholder="https://nas.internal/dav"
                className="font-mono"
              />
            </div>
          ) : (
            <div className="space-y-1.5">
              <ToneLabel htmlFor="cloud-store-root" required>
                {t("vault.cloud.dialog.rootRef")}
              </ToneLabel>
              <ToneInput
                id="cloud-store-root"
                value={storeRootRef}
                error={Boolean(mountError && !storeRootRef.trim() && !oauthRootFolderId.trim())}
                onChange={(e) => {
                  setStoreRootRef(e.target.value);
                  if (mountError) setMountError(null);
                }}
                onKeyDown={handleMountInputKeyDown}
                placeholder={t("vault.cloud.dialog.rootRefPlaceholder")}
                className="font-mono"
              />
            </div>
          )}

          <ToneCollapsible
            trigger={
              <span className="flex items-center justify-between gap-2 text-[var(--tone-ink-secondary)]">
                <span>
                  {t("setup.provider.advanced")} · {t("vault.cloud.dialog.role")} /{" "}
                  {t("vault.cloud.dialog.syncMode")}
                </span>
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {t(cloudRoleLabelKey(storeRole))}
                </span>
              </span>
            }
            className="border-t border-[var(--tone-border-subtle)] pt-2"
          >
            <div className="space-y-3 pt-2">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="cloud-store-role">{t("vault.cloud.dialog.role")}</ToneLabel>
                  <ToneSelect
                    id="cloud-store-role"
                    value={storeRole}
                    onValueChange={(v) => setStoreRole(v as AssetStoreRole)}
                    options={roleOptions}
                    aria-label={t("vault.cloud.dialog.role")}
                  />
                </div>
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="cloud-store-sync">
                    {t("vault.cloud.dialog.syncMode")}
                  </ToneLabel>
                  <ToneSelect
                    id="cloud-store-sync"
                    value={storeSyncMode}
                    onValueChange={setStoreSyncMode}
                    options={syncModeOptions}
                    aria-label={t("vault.cloud.dialog.syncMode")}
                  />
                </div>
              </div>

              {storeProvider === "s3" ? (
                <div className="space-y-3 border-t border-[var(--tone-border-subtle)] pt-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <ToneInput
                      value={s3Endpoint}
                      onChange={(e) => setS3Endpoint(e.target.value)}
                      onKeyDown={handleMountInputKeyDown}
                      placeholder="https://s3.us-east-1.amazonaws.com"
                      aria-label={t("vault.cloud.dialog.s3Endpoint")}
                      className="font-mono"
                    />
                    <ToneInput
                      value={s3Region}
                      onChange={(e) => setS3Region(e.target.value)}
                      onKeyDown={handleMountInputKeyDown}
                      placeholder="us-east-1"
                      aria-label={t("vault.cloud.dialog.s3Region")}
                      className="font-mono"
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <ToneInput
                      value={s3AccessKey}
                      onChange={(e) => setS3AccessKey(e.target.value)}
                      onKeyDown={handleMountInputKeyDown}
                      placeholder={t("vault.cloud.dialog.s3AccessKey")}
                      aria-label={t("vault.cloud.dialog.s3AccessKey")}
                      className="font-mono"
                    />
                    <ToneInput
                      type="password"
                      togglePassword
                      value={s3SecretKey}
                      onChange={(e) => setS3SecretKey(e.target.value)}
                      onKeyDown={handleMountInputKeyDown}
                      placeholder={t("vault.cloud.dialog.s3SecretKey")}
                      aria-label={t("vault.cloud.dialog.s3SecretKey")}
                      className="font-mono"
                    />
                  </div>
                </div>
              ) : storeProvider === "webdav" ? (
                <div className="grid gap-3 border-t border-[var(--tone-border-subtle)] pt-3 sm:grid-cols-2">
                  <ToneInput
                    value={webdavUsername}
                    onChange={(e) => setWebdavUsername(e.target.value)}
                    onKeyDown={handleMountInputKeyDown}
                    placeholder={t("vault.cloud.dialog.webdavUser")}
                    aria-label={t("vault.cloud.dialog.webdavUser")}
                    className="font-mono"
                  />
                  <ToneInput
                    type="password"
                    togglePassword
                    value={webdavPassword}
                    onChange={(e) => setWebdavPassword(e.target.value)}
                    onKeyDown={handleMountInputKeyDown}
                    placeholder={t("vault.cloud.dialog.webdavPassword")}
                    aria-label={t("vault.cloud.dialog.webdavPassword")}
                    className="font-mono"
                  />
                </div>
              ) : (
                <div className="space-y-3 border-t border-[var(--tone-border-subtle)] pt-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <ToneInput
                      value={oauthClientId}
                      onChange={(e) => setOauthClientId(e.target.value)}
                      onKeyDown={handleMountInputKeyDown}
                      placeholder={t("vault.cloud.dialog.oauthClientId")}
                      aria-label={t("vault.cloud.dialog.oauthClientId")}
                      className="font-mono"
                    />
                    <ToneInput
                      type="password"
                      togglePassword
                      value={oauthClientSecret}
                      onChange={(e) => setOauthClientSecret(e.target.value)}
                      onKeyDown={handleMountInputKeyDown}
                      placeholder={t("vault.cloud.dialog.oauthClientSecret")}
                      aria-label={t("vault.cloud.dialog.oauthClientSecret")}
                      className="font-mono"
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <ToneInput
                      type="password"
                      togglePassword
                      value={oauthRefreshToken}
                      onChange={(e) => setOauthRefreshToken(e.target.value)}
                      onKeyDown={handleMountInputKeyDown}
                      placeholder={t("vault.cloud.dialog.oauthRefreshToken")}
                      aria-label={t("vault.cloud.dialog.oauthRefreshToken")}
                      className="font-mono"
                    />
                    <ToneInput
                      value={oauthRootFolderId}
                      onChange={(e) => setOauthRootFolderId(e.target.value)}
                      onKeyDown={handleMountInputKeyDown}
                      placeholder={t("vault.cloud.dialog.oauthRootFolderId")}
                      aria-label={t("vault.cloud.dialog.oauthRootFolderId")}
                      className="font-mono"
                    />
                  </div>
                </div>
              )}

              <div className="grid gap-4 sm:grid-cols-2">
                {(storeProvider === "s3" || storeProvider === "webdav") && (
                  <div className="space-y-1.5">
                    <ToneLabel htmlFor="cloud-store-root-opt" optionalLabel={t("common.optional")}>
                      {t("vault.cloud.dialog.rootRef")}
                    </ToneLabel>
                    <ToneInput
                      id="cloud-store-root-opt"
                      value={storeRootRef}
                      onChange={(e) => setStoreRootRef(e.target.value)}
                      onKeyDown={handleMountInputKeyDown}
                      placeholder={t("vault.cloud.dialog.rootRefPlaceholder")}
                      className="font-mono"
                    />
                  </div>
                )}
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="cloud-store-slug" optionalLabel={t("common.optional")}>
                    {t("vault.cloud.dialog.slug")}
                  </ToneLabel>
                  <ToneInput
                    id="cloud-store-slug"
                    value={storeSlug}
                    onChange={(e) => setStoreSlug(e.target.value)}
                    onKeyDown={handleMountInputKeyDown}
                    placeholder={t("vault.cloud.dialog.slugPlaceholder")}
                    className="font-mono"
                  />
                </div>
              </div>
            </div>
          </ToneCollapsible>
        </div>
      </ToneDialog>

      {/* Sync Runs Drawer */}
      <ToneSheet
        open={runsStore !== null}
        onClose={() => setRunsStore(null)}
        side="right"
        title={runsStore ? `${td("vault.ext.syncHistory")} · ${runsStore.name}` : ""}
        locale={toneLocale}
      >
        {loadingRuns ? (
          <div className="py-4">
            <ToneSkeleton variant="text" lines={4} />
          </div>
        ) : runsError ? (
          <ToneAlert
            tone="destructive"
            title={toneLocale === "zh" ? "同步记录加载失败" : "Could not load sync history"}
            action={
              runsStore ? (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() => void openSyncRuns(runsStore)}
                >
                  {t("common.refresh")}
                </ToneButton>
              ) : undefined
            }
          >
            {runsError}
          </ToneAlert>
        ) : syncRuns.length === 0 ? (
          <ToneEmptyState compact illustration="empty" title={td("vault.ext.syncHistoryEmpty")} />
        ) : (
          <ToneTimeline
            items={syncRuns.map((run, idx): ToneTimelineItem => ({
              id: run.id ?? `cloud-run-${idx}`,
              title: t("vault.cloud.syncRunSummary", {
                synced: run.files_synced ?? 0,
                conflicts: run.conflicts_created ?? 0,
              }),
              time: "",
              badge: (
                <ToneBadge tone={cloudStatusTone(run.status)}>
                  {t(cloudStatusLabelKey(run.status))}
                </ToneBadge>
              ),
              tone:
                run.status === "ready"
                  ? "success"
                  : run.status === "error"
                    ? "danger"
                    : run.status === "paused" || run.status === "reauth_required"
                      ? "warning"
                      : "neutral",
              detail: run.error || undefined,
            }))}
          />
        )}
      </ToneSheet>

      <ToneConfirmDialog
        open={pendingDeleteStore !== null}
        onClose={() => {
          if (!deletingStore) setPendingDeleteStore(null);
        }}
        onConfirm={() => void handleDeleteStore()}
        title={td("vault.ext.deleteStore")}
        message={
          pendingDeleteStore
            ? td("vault.ext.deleteStoreConfirm", { name: pendingDeleteStore.name })
            : undefined
        }
        confirmLabel={td("vault.ext.deleteStore")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingStore}
        locale={toneLocale}
      />
    </div>
  );
}
