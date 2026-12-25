import { RefreshCw } from "lucide-react";
import {
  type KeyboardEvent,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { api } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import type { ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiWorkflowsStudio, type AppReleaseItem } from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type {
  ComputeNodeItem,
  DevAppItem,
  DevAppKind,
  ERPConnectorItem,
  MCPServerItem,
  SkillItem,
  SpaceSummary,
} from "@/types";

import type { WorkbenchMode } from "./DevStudioL2L3Drawer";
import { DevStudioAppDialogs } from "./dev-studio/DevStudioAppDialogs";
import { DevStudioAppsSection } from "./dev-studio/DevStudioAppsSection";
import {
  EXTENSIONS_TABS,
  STUDIO_TAB_ORDER,
  TAB_REQUIRED_SLICES,
  type StudioScope,
  type StudioSlice,
  type StudioTab,
  resolveScopeForTab,
} from "./dev-studio/devstudio-view-helpers";
import type { ToneBlocksDocument } from "./dev-studio/L1BlockComposer";

const LazyPluginCenterTab = lazy(() =>
  import("./dev-studio/PluginCenterTab").then((mod) => ({ default: mod.PluginCenterTab })),
);
const LazyDevStudioL2L3Drawer = lazy(() =>
  import("./DevStudioL2L3Drawer").then((mod) => ({ default: mod.DevStudioL2L3Drawer })),
);
const LazyApiKeysTab = lazy(() =>
  import("./dev-studio/ApiKeysTab").then((mod) => ({ default: mod.ApiKeysTab })),
);
const LazyApiMcpPlaygroundTab = lazy(() =>
  import("./dev-studio/ApiMcpPlaygroundTab").then((mod) => ({ default: mod.ApiMcpPlaygroundTab })),
);
const LazyWebhooksTab = lazy(() =>
  import("./dev-studio/WebhooksTab").then((mod) => ({ default: mod.WebhooksTab })),
);
const LazySkillsMcpTab = lazy(() =>
  import("./dev-studio/SkillsMcpTab").then((mod) => ({ default: mod.SkillsMcpTab })),
);
const LazyErpComputeTab = lazy(() =>
  import("./dev-studio/ErpComputeTab").then((mod) => ({ default: mod.ErpComputeTab })),
);
const LazySqpkgTab = lazy(() =>
  import("./dev-studio/SqpkgTab").then((mod) => ({ default: mod.SqpkgTab })),
);

export interface DevStudioViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onWorkspaceChanged?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
}

export function DevStudioView({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  onWorkspaceChanged,
  initialTargetId,
}: DevStudioViewProps) {
  const { toneLocale, t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const [tab, setTab] = useState<StudioTab>(initialTargetId ? "apps" : "plugins");
  const prevTabRef = useRef<StudioTab>(initialTargetId ? "apps" : "plugins");
  const lastExtTabRef = useRef<StudioTab>("plugins");
  const lastDevTabRef = useRef<StudioTab>("apps");
  const [tabDirection, setTabDirection] = useState(1);
  const [playgroundServerId, setPlaygroundServerId] = useState<string | undefined>(undefined);

  const activeScope = resolveScopeForTab(tab);

  const handleTabChange = useCallback((next: StudioTab) => {
    const prevIdx = STUDIO_TAB_ORDER.indexOf(prevTabRef.current);
    const nextIdx = STUDIO_TAB_ORDER.indexOf(next);
    setTabDirection(nextIdx >= prevIdx ? 1 : -1);
    prevTabRef.current = next;
    if (EXTENSIONS_TABS.includes(next)) {
      lastExtTabRef.current = next;
    } else {
      lastDevTabRef.current = next;
    }
    setTab(next);
  }, []);

  const handleScopeChange = useCallback(
    (nextScope: StudioScope) => {
      if (nextScope === activeScope) return;
      handleTabChange(nextScope === "extensions" ? lastExtTabRef.current : lastDevTabRef.current);
    },
    [activeScope, handleTabChange],
  );
  const [dismissedTargetId, setDismissedTargetId] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [drawerSyncTick, setDrawerSyncTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<{ summary: string; technicalDetail?: string } | null>(
    null,
  );
  const loadedSlicesRef = useRef<{ tick: number; slices: Set<string> }>({
    tick: -1,
    slices: new Set(),
  });

  // Data state
  const [apps, setApps] = useState<DevAppItem[]>([]);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [mcpServers, setMcpServers] = useState<MCPServerItem[]>([]);
  const [erpConnectors, setErpConnectors] = useState<ERPConnectorItem[]>([]);
  const [computeNodes, setComputeNodes] = useState<ComputeNodeItem[]>([]);
  const [deleteAppTarget, setDeleteAppTarget] = useState<DevAppItem | null>(null);
  const [deletingApp, setDeletingApp] = useState(false);
  const [releasesTarget, setReleasesTarget] = useState<DevAppItem | null>(null);
  const [releasesList, setReleasesList] = useState<AppReleaseItem[]>([]);
  const [releasesLoading, setReleasesLoading] = useState(false);

  // App dialogs & workbench drawer
  const [appDialogOpen, setAppDialogOpen] = useState(false);
  const [creatingApp, setCreatingApp] = useState(false);
  const [appDialogError, setAppDialogError] = useState<string | null>(null);
  const [appSlug, setAppSlug] = useState("");
  const [appName, setAppName] = useState("");
  const [appKind, setAppKind] = useState<DevAppKind>("view_app");
  const [appVersion, setAppVersion] = useState("v1.0.0");
  const [appUpstream, setAppUpstream] = useState("");
  const [appManifestDraft, setAppManifestDraft] = useState<Record<string, unknown> | undefined>(
    undefined,
  );

  const [publishTarget, setPublishTarget] = useState<DevAppItem | null>(null);
  const [publishVersion, setPublishVersion] = useState("");
  const [publishNotes, setPublishNotes] = useState("");
  const [publishManifestDraft, setPublishManifestDraft] = useState<
    Record<string, unknown> | undefined
  >(undefined);
  const [publishingApp, setPublishingApp] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<DevAppItem | null>(null);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const [workbenchTarget, setWorkbenchTarget] = useState<DevAppItem | null>(null);
  const [workbenchMode, setWorkbenchMode] = useState<WorkbenchMode>("l2");
  const [editingL1App, setEditingL1App] = useState<DevAppItem | null>(null);

  const matchedInitialApp = useMemo(() => {
    if (!initialTargetId || dismissedTargetId === initialTargetId) return null;
    return apps.find((a) => a.id === initialTargetId || a.slug === initialTargetId) ?? null;
  }, [apps, dismissedTargetId, initialTargetId]);

  const effectiveWorkbenchTarget = workbenchTarget ?? matchedInitialApp;
  const effectiveWorkbenchMode: WorkbenchMode = workbenchTarget
    ? workbenchMode
    : matchedInitialApp &&
        (matchedInitialApp.kind === "container" || matchedInitialApp.kind === "container_fullstack")
      ? "l3"
      : "l2";

  const triggerReload = useCallback(() => {
    setLoadError(null);
    setRefreshTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    const requiredSlices = TAB_REQUIRED_SLICES[tab] ?? [];
    if (loadedSlicesRef.current.tick !== refreshTick) {
      loadedSlicesRef.current = { tick: refreshTick, slices: new Set() };
    }
    const pending = requiredSlices.filter((s) => !loadedSlicesRef.current.slices.has(s));
    if (pending.length === 0) {
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    const loaders: Record<StudioSlice, () => Promise<void>> = {
      apps: async () => {
        const val = await api.listApps();
        if (active) setApps(val);
      },
      skills: async () => {
        const val = await api.listSkills();
        if (active) setSkills(val);
      },
      mcp: async () => {
        const val = await api.listMCPServers();
        if (active) setMcpServers(val);
      },
      erp: async () => {
        const val = await api.listERPConnectors();
        if (active) setErpConnectors(val);
      },
      nodes: async () => {
        const val = await api.listComputeNodes();
        if (active) setComputeNodes(val);
      },
    };

    void Promise.allSettled(pending.map((s) => loaders[s]().then(() => s)))
      .then((results) => {
        if (!active) return;
        for (const r of results) {
          if (r.status === "fulfilled") loadedSlicesRef.current.slices.add(r.value);
        }
        const firstRejected = results.find(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        if (firstRejected) {
          const presented = formatHumanError(firstRejected.reason, tRef.current);
          setLoadError({ summary: presented.message, technicalDetail: presented.technicalDetail });
        } else {
          setLoadError(null);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [refreshTick, tab]);

  const scopeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<StudioScope>>>(
    () => [
      { value: "extensions", label: t("devStudio.scope.extensions") },
      { value: "developer", label: t("devStudio.scope.developer") },
    ],
    [t],
  );

  const tabOptions = useMemo<ReadonlyArray<ToneTabItem<StudioTab>>>(
    () =>
      activeScope === "extensions"
        ? [
            {
              value: "plugins",
              label: t("ext.center.tabTitle"),
            },
            { value: "skills_mcp", label: t("devStudio.tab.skillsAndTools") },
          ]
        : [
            { value: "apps", label: t("devStudio.tab.apps") },
            { value: "access", label: t("devStudio.tab.apiKeys") },
            { value: "playground", label: t("devStudio.tab.playground") },
            { value: "webhooks", label: "Webhooks" },
            { value: "erp_compute", label: t("devStudio.tab.erpCompute") },
            { value: "sqpkg", label: t("devStudio.tab.sqpkg") },
          ],
    [activeScope, t],
  );

  const appKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "view_app", label: t("devStudio.apps.kind.view_app") },
      { value: "static_microapp", label: t("devStudio.apps.kind.static_microapp") },
      { value: "container", label: t("devStudio.apps.kind.container") },
    ],
    [t],
  );

  async function openReleasesModal(app: DevAppItem) {
    setReleasesTarget(app);
    setReleasesList([]);
    setReleasesLoading(true);
    try {
      const res = await apiWorkflowsStudio.listAppReleases(app.id);
      setReleasesList(res.items || []);
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setReleasesLoading(false);
    }
  }

  async function handleRollbackToVersion(app: DevAppItem, targetVersion: string) {
    setRollingBackId(app.id);
    try {
      await api.rollbackApp(app.id, { target_version: targetVersion });
      toneToast.success(
        t("devStudio.apps.rolledBackToVersionToast", { name: app.name, version: targetVersion }),
      );
      setReleasesTarget(null);
      triggerReload();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setRollingBackId(null);
    }
  }

  async function handleDeleteApp() {
    if (!deleteAppTarget || deletingApp) return;
    setDeletingApp(true);
    try {
      await apiWorkflowsStudio.deleteApp(deleteAppTarget.id);
      toneToast.success(t("devStudio.apps.deletedToast", { name: deleteAppTarget.name }));
      setDeleteAppTarget(null);
      triggerReload();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setDeletingApp(false);
    }
  }

  function openNewAppDialog(prefillDoc?: ToneBlocksDocument) {
    setAppDialogError(null);
    if (prefillDoc) {
      const title = prefillDoc.title || "Tone Blocks App";
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 32);
      setAppSlug(slug || "blocks-app");
      setAppName(title);
      setAppKind("view_app");
      setAppVersion("v1.0.0");
      setAppUpstream("");
      setAppManifestDraft(prefillDoc as unknown as Record<string, unknown>);
    } else {
      setAppSlug("");
      setAppName("");
      setAppKind("view_app");
      setAppVersion("v1.0.0");
      setAppUpstream("");
      setAppManifestDraft(undefined);
    }
    setAppDialogOpen(true);
  }

  async function handleCreateApp() {
    if (creatingApp) return;
    const slug = appSlug.trim();
    const name = appName.trim();
    if (!slug || !name) {
      setAppDialogError(t("devStudio.apps.dialog.requiredError"));
      return;
    }
    setCreatingApp(true);
    setAppDialogError(null);
    const desiredVersion = appVersion.trim() || "v1.0.0";
    const mergedManifest: Record<string, unknown> = {
      ...appManifestDraft,
      initial_version: desiredVersion,
    };
    try {
      let created = await api.createApp({
        slug,
        name,
        kind: appKind,
        version: desiredVersion,
        upstream_url: appUpstream.trim() || undefined,
        manifest_json: mergedManifest,
        enabled: true,
      });
      if (appKind === "view_app") {
        try {
          created = await api.publishApp(created.id, {
            version: desiredVersion,
            manifest_json: mergedManifest,
          });
        } catch {
          // Keep registered app even if initial publish fails
        }
      }
      setApps((prev) => [created, ...prev]);
      setAppDialogOpen(false);
      toneToast.success(t("devStudio.apps.createdToast", { name: created.name }));
    } catch (err) {
      setAppDialogError(formatHumanError(err, t).message);
    } finally {
      setCreatingApp(false);
    }
  }

  async function handlePublishApp() {
    if (!publishTarget || publishingApp) return;
    const targetVer = publishVersion.trim();
    if (!targetVer) return;
    setPublishingApp(true);
    setPublishError(null);
    setLoadError(null);
    try {
      const updated = await api.publishApp(publishTarget.id, {
        version: targetVer,
        notes: publishNotes.trim() || undefined,
        manifest_json: publishManifestDraft,
      });
      const nextAppPatch: Partial<DevAppItem> = {
        ...updated,
        ...(publishManifestDraft ? { manifest_json: publishManifestDraft } : {}),
      };
      setApps((prev) =>
        prev.map((a) => (a.id === publishTarget.id ? { ...a, ...nextAppPatch } : a)),
      );
      setEditingL1App((prev) =>
        prev && prev.id === publishTarget.id ? { ...prev, ...nextAppPatch } : prev,
      );
      setPublishTarget(null);
      setPublishManifestDraft(undefined);
      toneToast.success(
        t("devStudio.apps.publishedToast", {
          version: updated.current_version || updated.version || targetVer,
        }),
      );
    } catch (err) {
      setPublishError(formatHumanError(err, t).message);
    } finally {
      setPublishingApp(false);
    }
  }

  async function handleRollbackApp() {
    if (!rollbackTarget || rollingBackId) return;
    const app = rollbackTarget;
    setRollingBackId(app.id);
    setLoadError(null);
    try {
      const updated = await api.rollbackApp(app.id, {
        target_version: app.previous_version || undefined,
      });
      setApps((prev) => prev.map((a) => (a.id === app.id ? { ...a, ...updated } : a)));
      setWorkbenchTarget((prev) => (prev && prev.id === app.id ? { ...prev, ...updated } : prev));
      setEditingL1App((prev) => (prev && prev.id === app.id ? { ...prev, ...updated } : prev));
      setDrawerSyncTick((tick) => tick + 1);
      setRollbackTarget(null);
      toneToast.success(
        t("devStudio.apps.rolledBackToast", {
          version: updated.current_version || updated.version || "previous",
        }),
      );
      triggerReload();
    } catch (err) {
      const presented = formatHumanError(err, t);
      setLoadError({ summary: presented.message, technicalDetail: presented.technicalDetail });
      toneToast.error(presented.message);
      setRollbackTarget(null);
    } finally {
      setRollingBackId(null);
    }
  }

  function handleCreateAppKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleCreateApp();
    }
  }

  function handlePublishKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (publishVersion.trim()) {
        void handlePublishApp();
      }
    }
  }

  const tabFallback = (
    <div className="flex min-h-[160px] items-center justify-center">
      <ToneSpinner size="sm" label={t("common.loading")} />
    </div>
  );

  return (
    <div className="min-w-0 max-w-full space-y-5">
      <TonePageHeader
        title={
          activeScope === "extensions"
            ? t("devStudio.scope.extensionsTitle")
            : t("devStudio.scope.developer")
        }
        bordered={false}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <ToneSegmentedControl<StudioScope>
              size="sm"
              options={scopeOptions}
              value={activeScope}
              onChange={handleScopeChange}
              aria-label={t("devStudio.scope.switchAria")}
              locale={toneLocale}
            />
            <ToneButton
              variant="ghost"
              size="icon-sm"
              loading={loading}
              onClick={triggerReload}
              aria-label={t("common.refresh")}
              className="tone-touch-target"
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </div>
        }
      />

      <div className="tone-no-scrollbar min-w-0 max-w-full overflow-x-auto pb-1">
        <ToneTabs
          aria-label={
            activeScope === "extensions"
              ? t("devStudio.scope.extensionsNavAria")
              : t("devStudio.scope.developerNavAria")
          }
          size="sm"
          items={tabOptions}
          value={tab}
          onChange={handleTabChange}
          locale={toneLocale}
          rootClassName="max-w-full"
        />
      </div>

      {loadError && (
        <ToneAlert
          tone="destructive"
          title={
            activeScope === "extensions"
              ? t("devStudio.loadFailedExtensions")
              : t("devStudio.loadFailedDeveloper")
          }
          dismissible
          onDismiss={() => setLoadError(null)}
          action={
            <ToneButton variant="secondary" size="xs" onClick={triggerReload}>
              {t("common.retry")}
            </ToneButton>
          }
        >
          <div className="space-y-2">
            <div>{loadError.summary}</div>
            {loadError.technicalDetail && (
              <ToneL2Disclosure
                label={t("l2.technicalDetails")}
                copyValue={loadError.technicalDetail}
                copyLabel={t("l2.copyDiagnostics")}
                locale={toneLocale}
              >
                <code className="block break-all font-mono">{loadError.technicalDetail}</code>
              </ToneL2Disclosure>
            )}
          </div>
        </ToneAlert>
      )}

      <ToneTransitionPanel activeKey={tab} direction={tabDirection}>
        {tab === "access" && (
          <Suspense fallback={tabFallback}>
            <LazyApiKeysTab />
          </Suspense>
        )}

        {tab === "playground" && (
          <Suspense fallback={tabFallback}>
            <LazyApiMcpPlaygroundTab mcpServers={mcpServers} initialServerId={playgroundServerId} />
          </Suspense>
        )}

        {tab === "webhooks" && (
          <Suspense fallback={tabFallback}>
            <LazyWebhooksTab />
          </Suspense>
        )}

        {tab === "plugins" && (
          <Suspense fallback={tabFallback}>
            <LazyPluginCenterTab
              spaces={spaces}
              selectedSpaceSlug={selectedSpaceSlug}
              onSelectSpace={onSelectSpace}
              refreshTick={refreshTick}
              onOpenSkillsMcp={() => handleTabChange("skills_mcp")}
              onOpenSqpkg={() => handleTabChange("sqpkg")}
              onWorkspaceChanged={onWorkspaceChanged}
            />
          </Suspense>
        )}

        {tab === "apps" && (
          <DevStudioAppsSection
            apps={apps}
            rollingBackId={rollingBackId}
            editingL1App={editingL1App}
            onOpenNewApp={openNewAppDialog}
            onEditL1App={setEditingL1App}
            onOpenWorkbench={(app) => {
              setWorkbenchMode(
                app.kind === "container" || app.kind === "container_fullstack" ? "l3" : "l2",
              );
              setWorkbenchTarget(app);
            }}
            onOpenPublish={(app, version, manifestDraft) => {
              setPublishError(null);
              setPublishTarget(app);
              setPublishManifestDraft(manifestDraft);
              setPublishVersion(version);
              setPublishNotes("");
            }}
            onOpenReleases={(app) => void openReleasesModal(app)}
            onOpenRollback={setRollbackTarget}
            onOpenDeleteApp={setDeleteAppTarget}
          />
        )}

        {tab === "skills_mcp" && (
          <Suspense fallback={tabFallback}>
            <LazySkillsMcpTab
              skills={skills}
              mcpServers={mcpServers}
              onSkillsChange={setSkills}
              onMcpServersChange={setMcpServers}
              onTestInPlayground={(serverId) => {
                setPlaygroundServerId(serverId);
                handleTabChange("playground");
              }}
            />
          </Suspense>
        )}

        {tab === "erp_compute" && (
          <Suspense fallback={tabFallback}>
            <LazyErpComputeTab
              erpConnectors={erpConnectors}
              computeNodes={computeNodes}
              onErpConnectorsChange={setErpConnectors}
            />
          </Suspense>
        )}

        {tab === "sqpkg" && (
          <Suspense fallback={tabFallback}>
            <LazySqpkgTab
              spaces={spaces}
              selectedSpaceSlug={selectedSpaceSlug}
              onSelectSpace={onSelectSpace}
              onImported={triggerReload}
              onWorkspaceChanged={onWorkspaceChanged}
            />
          </Suspense>
        )}
      </ToneTransitionPanel>

      {/* Lazy L2/L3 Workbench Drawer */}
      {effectiveWorkbenchTarget && (
        <Suspense fallback={null}>
          <LazyDevStudioL2L3Drawer
            app={effectiveWorkbenchTarget}
            initialMode={effectiveWorkbenchMode}
            externalSyncTick={drawerSyncTick}
            onClose={() => {
              setWorkbenchTarget(null);
              if (initialTargetId) setDismissedTargetId(initialTargetId);
            }}
            onAppMutated={(appId, patch) => {
              setApps((prev) => prev.map((a) => (a.id === appId ? { ...a, ...patch } : a)));
              setWorkbenchTarget((prev) =>
                prev && prev.id === appId ? { ...prev, ...patch } : prev,
              );
            }}
          />
        </Suspense>
      )}

      <DevStudioAppDialogs
        appDialogOpen={appDialogOpen}
        onCloseAppDialog={() => setAppDialogOpen(false)}
        creatingApp={creatingApp}
        appDialogError={appDialogError}
        onDismissAppDialogError={() => setAppDialogError(null)}
        appSlug={appSlug}
        onAppSlugChange={setAppSlug}
        appName={appName}
        onAppNameChange={setAppName}
        appKind={appKind}
        onAppKindChange={setAppKind}
        appKindOptions={appKindOptions}
        appVersion={appVersion}
        onAppVersionChange={setAppVersion}
        appUpstream={appUpstream}
        onAppUpstreamChange={setAppUpstream}
        onCreateAppKeyDown={handleCreateAppKeyDown}
        onCreateApp={() => void handleCreateApp()}
        publishTarget={publishTarget}
        onClosePublish={() => setPublishTarget(null)}
        publishingApp={publishingApp}
        publishError={publishError}
        onDismissPublishError={() => setPublishError(null)}
        publishVersion={publishVersion}
        onPublishVersionChange={setPublishVersion}
        publishNotes={publishNotes}
        onPublishNotesChange={setPublishNotes}
        onPublishKeyDown={handlePublishKeyDown}
        onPublishApp={() => void handlePublishApp()}
        rollbackTarget={rollbackTarget}
        rollingBackId={rollingBackId}
        onCloseRollback={() => setRollbackTarget(null)}
        onRollbackApp={handleRollbackApp}
        releasesTarget={releasesTarget}
        releasesList={releasesList}
        releasesLoading={releasesLoading}
        onCloseReleases={() => setReleasesTarget(null)}
        onRollbackToVersion={(app, ver) => void handleRollbackToVersion(app, ver)}
        deleteAppTarget={deleteAppTarget}
        deletingApp={deletingApp}
        onCloseDeleteApp={() => setDeleteAppTarget(null)}
        onDeleteApp={() => void handleDeleteApp()}
      />
    </div>
  );
}
