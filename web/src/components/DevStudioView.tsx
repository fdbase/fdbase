import {
  Box,
  History,
  LayoutGrid,
  Plus,
  RefreshCw,
  RotateCcw,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react";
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
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { ToneSlideToConfirm } from "@/components/ui/glass";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { DevstudioBlocksIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useDataT } from "@/lib/api-data";
import { useOpsT } from "@/lib/api-ops";
import { apiWorkflowsStudio, type AppReleaseItem } from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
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
import { ErpComputeTab } from "./dev-studio/ErpComputeTab";
import type { ToneBlocksDocument } from "./dev-studio/L1BlockComposer";
import { PluginCenterTab } from "./dev-studio/PluginCenterTab";
import { SkillsMcpTab } from "./dev-studio/SkillsMcpTab";
import { SqpkgTab } from "./dev-studio/SqpkgTab";

const LazyDevStudioL2L3Drawer = lazy(() =>
  import("./DevStudioL2L3Drawer").then((mod) => ({ default: mod.DevStudioL2L3Drawer })),
);
const LazyL1BlockComposer = lazy(() =>
  import("./dev-studio/L1BlockComposer").then((mod) => ({ default: mod.L1BlockComposer })),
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

export interface DevStudioViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onWorkspaceChanged?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
}

type StudioTab =
  | "access"
  | "playground"
  | "webhooks"
  | "plugins"
  | "apps"
  | "skills_mcp"
  | "erp_compute"
  | "sqpkg";

function nextSemver(current?: string): string {
  const clean = (current || "v1.0.0").trim();
  const match = clean.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return "v1.1.0";
  const prefix = clean.startsWith("v") ? "v" : "";
  return `${prefix}${match[1]}.${Number(match[2]) + 1}.0`;
}

function appKindLabelKey(kind: DevAppKind): TranslationKey {
  switch (kind) {
    case "static_microapp":
      return "devStudio.apps.kind.static_microapp";
    case "container":
    case "container_fullstack":
      return "devStudio.apps.kind.container";
    case "first_party":
      return "devStudio.apps.kind.first_party";
    default:
      return "devStudio.apps.kind.view_app";
  }
}

function extractL1DocFromApp(app: DevAppItem): ToneBlocksDocument {
  const releases = Array.isArray(app.releases)
    ? (app.releases as Array<{
        version?: string;
        artifact_payload?: Record<string, unknown>;
      }>)
    : [];
  const activeVer =
    (app as DevAppItem & { active_release_version?: string }).active_release_version ||
    app.current_version ||
    "";
  const activeRelease =
    (activeVer ? releases.find((r) => r.version === activeVer) : undefined) ??
    releases[releases.length - 1];

  const candidates: unknown[] = [
    activeRelease?.artifact_payload?.manifest_json,
    app.manifest_json,
    app.manifest_json?.tone_blocks,
  ];
  for (const cand of candidates) {
    if (cand && typeof cand === "object" && !Array.isArray(cand)) {
      const obj = cand as Record<string, unknown>;
      if (Array.isArray(obj.blocks)) {
        return {
          schemaVersion: typeof obj.schemaVersion === "string" ? obj.schemaVersion : "1.0",
          title: typeof obj.title === "string" && obj.title.trim() ? obj.title : app.name,
          blocks: obj.blocks as ToneBlocksDocument["blocks"],
        };
      }
    }
  }
  return {
    schemaVersion: "1.0",
    title: app.name,
    blocks: [],
  };
}

type StudioScope = "extensions" | "developer";

const EXTENSIONS_TABS: ReadonlyArray<StudioTab> = ["plugins", "skills_mcp"];
const DEVELOPER_TABS: ReadonlyArray<StudioTab> = [
  "apps",
  "access",
  "playground",
  "webhooks",
  "erp_compute",
  "sqpkg",
];

const STUDIO_TAB_ORDER: ReadonlyArray<StudioTab> = [...EXTENSIONS_TABS, ...DEVELOPER_TABS];

function resolveScopeForTab(t: StudioTab): StudioScope {
  return EXTENSIONS_TABS.includes(t) ? "extensions" : "developer";
}

export function DevStudioView({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  onWorkspaceChanged,
  initialTargetId,
}: DevStudioViewProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";
  const tOps = useOpsT();
  const tData = useDataT();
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
  const [loadedTick, setLoadedTick] = useState(-1);
  const [loadError, setLoadError] = useState<{ summary: string; technicalDetail?: string } | null>(
    null,
  );
  const loading = loadedTick !== refreshTick;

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
    let active = true;
    const tick = refreshTick;
    Promise.allSettled([
      api.listApps(),
      api.listSkills(),
      api.listMCPServers(),
      api.listERPConnectors(),
      api.listComputeNodes(),
    ])
      .then(([appRes, skillRes, mcpRes, erpRes, nodeRes]) => {
        if (!active) return;
        if (appRes.status === "fulfilled") setApps(appRes.value);
        if (skillRes.status === "fulfilled") setSkills(skillRes.value);
        if (mcpRes.status === "fulfilled") setMcpServers(mcpRes.value);
        if (erpRes.status === "fulfilled") setErpConnectors(erpRes.value);
        if (nodeRes.status === "fulfilled") setComputeNodes(nodeRes.value);
        const firstRejected = [appRes, skillRes, mcpRes, erpRes, nodeRes].find(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        if (firstRejected) {
          const presented = formatHumanError(firstRejected.reason, tRef.current);
          setLoadError({
            summary: presented.message,
            technicalDetail: presented.technicalDetail,
          });
        } else {
          setLoadError(null);
        }
      })
      .finally(() => {
        if (active) setLoadedTick(tick);
      });
    return () => {
      active = false;
    };
  }, [refreshTick]);

  const scopeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<StudioScope>>>(
    () => [
      { value: "extensions", label: isZh ? "扩展与插件" : "Extensions" },
      { value: "developer", label: isZh ? "开发者工具箱" : "Developer Toolbox" },
    ],
    [isZh],
  );

  const tabOptions = useMemo<ReadonlyArray<ToneTabItem<StudioTab>>>(
    () =>
      activeScope === "extensions"
        ? [
            { value: "plugins", label: tData("ext.center.tabTitle") },
            { value: "skills_mcp", label: isZh ? "技能与工具" : "Skills & Tools" },
          ]
        : [
            { value: "apps", label: t("devStudio.tab.apps") },
            { value: "access", label: isZh ? "API 密钥" : "API Keys" },
            { value: "playground", label: isZh ? "API & MCP 调试台" : "Playground" },
            { value: "webhooks", label: "Webhooks" },
            { value: "erp_compute", label: t("devStudio.tab.erpCompute") },
            { value: "sqpkg", label: t("devStudio.tab.sqpkg") },
          ],
    [activeScope, t, tData, isZh],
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
        isZh
          ? `已回滚「${app.name}」至 ${targetVersion}`
          : `Rolled back "${app.name}" to ${targetVersion}`,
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
      toneToast.success(
        isZh ? `已删除应用「${deleteAppTarget.name}」` : `Deleted app "${deleteAppTarget.name}"`,
      );
      setDeleteAppTarget(null);
      triggerReload();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setDeletingApp(false);
    }
  }

  const appKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "view_app", label: t("devStudio.apps.kind.view_app") },
      { value: "static_microapp", label: t("devStudio.apps.kind.static_microapp") },
      { value: "container", label: t("devStudio.apps.kind.container") },
    ],
    [t],
  );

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

  return (
    <div className="min-w-0 max-w-full space-y-5">
      <TonePageHeader
        title={
          activeScope === "extensions"
            ? isZh
              ? "扩展与插件"
              : "Extensions & Plugins"
            : isZh
              ? "开发者工具箱"
              : "Developer Toolbox"
        }
        bordered={false}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <ToneSegmentedControl<StudioScope>
              size="sm"
              options={scopeOptions}
              value={activeScope}
              onChange={handleScopeChange}
              aria-label={isZh ? "切换扩展与开发者视野" : "Switch workspace scope"}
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
              ? isZh
                ? "扩展与插件导航"
                : "Extensions navigation"
              : isZh
                ? "开发者工具箱导航"
                : "Developer toolbox navigation"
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
              ? isZh
                ? "加载扩展列表失败"
                : "Failed to load extensions"
              : isZh
                ? "加载开发者工具箱失败"
                : "Failed to load developer toolbox"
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
        {/* TAB: API Keys & PAT */}
        {tab === "access" && (
          <Suspense
            fallback={
              <div className="flex min-h-[160px] items-center justify-center">
                <ToneSpinner size="sm" label={t("common.loading")} />
              </div>
            }
          >
            <LazyApiKeysTab />
          </Suspense>
        )}

        {/* TAB: Live API & MCP Playground */}
        {tab === "playground" && (
          <Suspense
            fallback={
              <div className="flex min-h-[160px] items-center justify-center">
                <ToneSpinner size="sm" label={t("common.loading")} />
              </div>
            }
          >
            <LazyApiMcpPlaygroundTab mcpServers={mcpServers} initialServerId={playgroundServerId} />
          </Suspense>
        )}

        {/* TAB: Outbound Webhooks & Delivery Audit */}
        {tab === "webhooks" && (
          <Suspense
            fallback={
              <div className="flex min-h-[160px] items-center justify-center">
                <ToneSpinner size="sm" label={t("common.loading")} />
              </div>
            }
          >
            <LazyWebhooksTab />
          </Suspense>
        )}

        {/* TAB 0: Unified Plugin Center (fdbase.ext/v1) */}
        {tab === "plugins" && (
          <PluginCenterTab
            spaces={spaces}
            selectedSpaceSlug={selectedSpaceSlug}
            onSelectSpace={onSelectSpace}
            refreshTick={refreshTick}
            onOpenSkillsMcp={() => handleTabChange("skills_mcp")}
            onOpenSqpkg={() => handleTabChange("sqpkg")}
            onWorkspaceChanged={onWorkspaceChanged}
          />
        )}

        {/* TAB 1: Apps, Extensions & Lazy L1 Visual Block Composer */}
        {tab === "apps" && (
          <div className="space-y-6">
            {/* Hosted Apps */}
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="flex items-center gap-2 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                  <Box
                    className="h-4 w-4 text-[var(--tone-ink-secondary)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("devStudio.apps.title")}
                </h2>
                <ToneButton variant="primary" size="sm" onClick={() => openNewAppDialog()}>
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("devStudio.apps.newBtn")}
                </ToneButton>
              </div>

              {apps.length === 0 ? (
                <ToneEmptyState
                  compact
                  illustration={<DevstudioBlocksIllustration size="md" animated />}
                  title={t("devStudio.apps.emptyTitle")}
                  description={
                    isZh
                      ? "点击右上角「新建应用」，或在下方 L1 积木画布自由编排后一键保存为应用。"
                      : "Click New App above, or compose Tone Blocks in the L1 canvas below and save as an app."
                  }
                />
              ) : (
                <ToneCard className="overflow-hidden">
                  <div className="divide-y divide-[var(--tone-border-subtle)]">
                    {apps.map((app) => {
                      const hasRelease = (app.releases?.length ?? 0) > 0;
                      const plannedVer =
                        typeof app.manifest_json?.initial_version === "string" &&
                        app.manifest_json.initial_version.trim()
                          ? app.manifest_json.initial_version.trim()
                          : "";
                      const currentVer = hasRelease
                        ? app.current_version || app.version || "v1.0.0"
                        : plannedVer || "v1.0.0";
                      const isRollingBack = rollingBackId === app.id;
                      const canRollback =
                        Boolean(app.previous_version) || (app.releases?.length ?? 0) >= 2;
                      const metaParts = [
                        app.slug,
                        app.previous_version
                          ? `${t("devStudio.apps.prevVer")}: ${app.previous_version}`
                          : null,
                        app.upstream_url || null,
                      ].filter(Boolean);
                      return (
                        <div
                          key={app.id}
                          className="flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="break-words text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                                {app.name}
                              </span>
                              <ToneBadge tone="neutral" className="tone-tabular font-mono">
                                {currentVer}
                              </ToneBadge>
                              {!hasRelease && (
                                <ToneBadge tone="warning">
                                  {tOps("ops.devStudio.apps.draftBadge")}
                                </ToneBadge>
                              )}
                              {(app as DevAppItem & { isolation_mode?: string }).isolation_mode &&
                                (app as DevAppItem & { isolation_mode?: string }).isolation_mode !==
                                  "none" && (
                                  <ToneBadge tone="info" className="font-mono text-xs">
                                    PG:
                                    {
                                      (app as DevAppItem & { isolation_mode?: string })
                                        .isolation_mode
                                    }
                                  </ToneBadge>
                                )}
                              <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                                {t(appKindLabelKey(app.kind))}
                              </span>
                            </div>
                            <p className="break-all font-sans tone-tabular text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)] sm:truncate">
                              {metaParts.join(" · ")}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0 sm:justify-end">
                            {app.kind === "view_app" ? (
                              <ToneButton
                                variant="secondary"
                                size="xs"
                                className="tone-touch-target"
                                onClick={() => {
                                  setEditingL1App(app);
                                  document
                                    .getElementById("l1-block-composer")
                                    ?.scrollIntoView({ behavior: "smooth", block: "start" });
                                }}
                              >
                                <LayoutGrid
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                {tOps("ops.devStudio.l1.editBlocks")}
                              </ToneButton>
                            ) : (
                              <ToneButton
                                variant="secondary"
                                size="xs"
                                className="tone-touch-target"
                                onClick={() => {
                                  setWorkbenchMode(
                                    app.kind === "container" || app.kind === "container_fullstack"
                                      ? "l3"
                                      : "l2",
                                  );
                                  setWorkbenchTarget(app);
                                }}
                              >
                                <Terminal
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                {t("devStudio.apps.workbenchBtn")}
                              </ToneButton>
                            )}
                            <ToneButton
                              variant="secondary"
                              size="xs"
                              className="tone-touch-target"
                              onClick={() => {
                                setPublishError(null);
                                setPublishTarget(app);
                                setPublishManifestDraft(undefined);
                                setPublishVersion(hasRelease ? nextSemver(currentVer) : currentVer);
                                setPublishNotes("");
                              }}
                            >
                              <Upload
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              {t("devStudio.apps.publishBtn")}
                            </ToneButton>
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              className="tone-touch-target"
                              onClick={() => void openReleasesModal(app)}
                            >
                              <History
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              {isZh ? "版本历史" : "Releases"}
                            </ToneButton>
                            <ToneTooltip
                              content={
                                canRollback
                                  ? t("devStudio.apps.rollbackBtn")
                                  : t("devStudio.apps.rollbackNoHistory")
                              }
                            >
                              <span className="inline-flex">
                                <ToneButton
                                  variant="ghost"
                                  size="xs"
                                  className="tone-touch-target"
                                  loading={isRollingBack}
                                  disabled={!canRollback || Boolean(rollingBackId)}
                                  onClick={() => setRollbackTarget(app)}
                                >
                                  <RotateCcw
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  {t("devStudio.apps.rollbackBtn")}
                                </ToneButton>
                              </span>
                            </ToneTooltip>
                            <ToneButton
                              variant="ghost"
                              size="icon-sm"
                              className="tone-touch-target"
                              onClick={() => setDeleteAppTarget(app)}
                              aria-label={isZh ? "删除应用" : "Delete App"}
                            >
                              <Trash2
                                className="h-3.5 w-3.5 text-[var(--tone-danger)]"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </ToneButton>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </ToneCard>
              )}
            </section>

            {/* Lazy-Loaded L1 Visual Block Composer */}
            <Suspense
              fallback={
                <div className="flex min-h-[140px] items-center justify-center">
                  <ToneSpinner size="sm" label={t("common.loading")} />
                </div>
              }
            >
              <LazyL1BlockComposer
                key={
                  editingL1App
                    ? `${editingL1App.id}:${editingL1App.current_version ?? ""}:${editingL1App.releases?.length ?? 0}`
                    : "l1-draft"
                }
                editingApp={editingL1App}
                initialDoc={editingL1App ? extractL1DocFromApp(editingL1App) : null}
                onSaveAsApp={(doc) => openNewAppDialog(doc)}
                onPublishAppUpdate={(app, doc) => {
                  const hasRel = (app.releases?.length ?? 0) > 0;
                  const baseVer = app.current_version || app.version || "v1.0.0";
                  setPublishError(null);
                  setPublishTarget(app);
                  setPublishManifestDraft(doc as unknown as Record<string, unknown>);
                  setPublishVersion(hasRel ? nextSemver(baseVer) : baseVer);
                  setPublishNotes("");
                }}
                onExitEditing={() => setEditingL1App(null)}
              />
            </Suspense>
          </div>
        )}

        {/* TAB 2: Skills & MCP */}
        {tab === "skills_mcp" && (
          <SkillsMcpTab
            skills={skills}
            mcpServers={mcpServers}
            onSkillsChange={setSkills}
            onMcpServersChange={setMcpServers}
            onTestInPlayground={(serverId) => {
              setPlaygroundServerId(serverId);
              handleTabChange("playground");
            }}
          />
        )}

        {/* TAB 3: Read-Only ERP & Compute Nodes */}
        {tab === "erp_compute" && (
          <ErpComputeTab
            erpConnectors={erpConnectors}
            computeNodes={computeNodes}
            onErpConnectorsChange={setErpConnectors}
          />
        )}

        {/* TAB 4: Industry Kits (.sqpkg.zip) */}
        {tab === "sqpkg" && (
          <SqpkgTab
            spaces={spaces}
            selectedSpaceSlug={selectedSpaceSlug}
            onSelectSpace={onSelectSpace}
            onImported={triggerReload}
            onWorkspaceChanged={onWorkspaceChanged}
          />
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

      {/* Create App Dialog */}
      <ToneDialog
        open={appDialogOpen}
        onClose={() => {
          if (!creatingApp) setAppDialogOpen(false);
        }}
        closeDisabled={creatingApp}
        title={t("devStudio.apps.dialog.title")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingApp}
              onClick={() => setAppDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingApp}
              onClick={() => void handleCreateApp()}
            >
              {t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {appDialogError && (
            <ToneAlert
              tone="destructive"
              title={isZh ? "创建应用失败" : "Unable to Create App"}
              dismissible
              onDismiss={() => setAppDialogError(null)}
            >
              {appDialogError}
            </ToneAlert>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="dev-app-slug" label={t("devStudio.apps.dialog.slug")} required>
              <ToneInput
                id="dev-app-slug"
                value={appSlug}
                onChange={(e) => setAppSlug(e.target.value)}
                onKeyDown={handleCreateAppKeyDown}
                placeholder={t("devStudio.apps.dialog.slugPlaceholder")}
                className="font-mono"
              />
            </ToneField>
            <ToneField controlId="dev-app-name" label={t("devStudio.apps.dialog.name")} required>
              <ToneInput
                id="dev-app-name"
                value={appName}
                onChange={(e) => setAppName(e.target.value)}
                onKeyDown={handleCreateAppKeyDown}
                placeholder={t("devStudio.apps.dialog.namePlaceholder")}
              />
            </ToneField>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="dev-app-kind" label={t("devStudio.apps.dialog.kind")}>
              <ToneSelect
                id="dev-app-kind"
                value={appKind}
                onValueChange={(v) => setAppKind(v as DevAppKind)}
                options={appKindOptions}
                aria-label={t("devStudio.apps.dialog.kind")}
              />
            </ToneField>
            <ToneField controlId="dev-app-ver" label={t("devStudio.apps.dialog.version")}>
              <ToneInput
                id="dev-app-ver"
                value={appVersion}
                onChange={(e) => setAppVersion(e.target.value)}
                onKeyDown={handleCreateAppKeyDown}
                className="font-mono"
              />
            </ToneField>
          </div>
          <ToneField
            controlId="dev-app-upstream"
            label={t("devStudio.apps.dialog.upstreamUrl")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="dev-app-upstream"
              value={appUpstream}
              onChange={(e) => setAppUpstream(e.target.value)}
              onKeyDown={handleCreateAppKeyDown}
              placeholder="http://my-app:3000"
              className="font-mono"
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Publish Release Dialog */}
      <ToneDialog
        open={publishTarget !== null}
        onClose={() => {
          if (!publishingApp) setPublishTarget(null);
        }}
        closeDisabled={publishingApp}
        title={
          publishTarget ? t("devStudio.apps.publishDialog.title", { name: publishTarget.name }) : ""
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={publishingApp}
              onClick={() => setPublishTarget(null)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={publishingApp}
              disabled={!publishVersion.trim()}
              onClick={() => void handlePublishApp()}
            >
              {t("devStudio.apps.publishDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {publishError && (
            <ToneAlert
              tone="destructive"
              title={isZh ? "发布版本失败" : "Unable to Publish Release"}
              dismissible
              onDismiss={() => setPublishError(null)}
            >
              {publishError}
            </ToneAlert>
          )}
          <ToneField
            controlId="publish-ver"
            label={t("devStudio.apps.publishDialog.version")}
            required
          >
            <ToneInput
              id="publish-ver"
              value={publishVersion}
              onChange={(e) => setPublishVersion(e.target.value)}
              onKeyDown={handlePublishKeyDown}
              placeholder={t("devStudio.apps.publishDialog.versionPlaceholder")}
              className="font-mono"
            />
          </ToneField>
          <ToneField
            controlId="publish-notes"
            label={t("devStudio.apps.publishDialog.notes")}
            optionalLabel={t("common.optional")}
          >
            <ToneTextarea
              id="publish-notes"
              rows={3}
              value={publishNotes}
              onChange={(e) => setPublishNotes(e.target.value)}
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Rollback App Slide-to-Confirm Dialog */}
      <ToneDialog
        open={rollbackTarget !== null}
        onClose={() => {
          if (!rollingBackId) setRollbackTarget(null);
        }}
        closeDisabled={rollingBackId !== null}
        title={t("devStudio.apps.rollbackBtn")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <ToneButton
            variant="secondary"
            size="sm"
            disabled={rollingBackId !== null}
            onClick={() => setRollbackTarget(null)}
          >
            {t("common.cancel")}
          </ToneButton>
        }
      >
        <div className="space-y-4">
          {rollbackTarget && (
            <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
              {t("devStudio.apps.rollbackConfirm", {
                name: rollbackTarget.name,
                current: rollbackTarget.current_version || rollbackTarget.version || "v1.0.0",
                target: rollbackTarget.previous_version || t("devStudio.apps.rollbackPrevFallback"),
              })}
            </p>
          )}
          <ToneSlideToConfirm
            size="md"
            disabled={rollingBackId !== null}
            locale={toneLocale}
            ariaLabel={t("devStudio.apps.rollbackBtn")}
            label={t("devStudio.apps.rollbackSlideLabel")}
            onConfirm={handleRollbackApp}
          />
        </div>
      </ToneDialog>
      {/* Release History & Arbitrary-Version Rollback Dialog */}
      <ToneDialog
        open={releasesTarget !== null}
        onClose={() => setReleasesTarget(null)}
        title={
          releasesTarget
            ? isZh
              ? `版本历史与回滚 · ${releasesTarget.name}`
              : `Release History · ${releasesTarget.name}`
            : ""
        }
        maxWidth="md"
        locale={toneLocale}
        footer={
          <ToneButton variant="secondary" size="sm" onClick={() => setReleasesTarget(null)}>
            {t("common.close")}
          </ToneButton>
        }
      >
        {releasesLoading ? (
          <div className="flex min-h-[120px] items-center justify-center">
            <ToneSpinner size="sm" />
          </div>
        ) : releasesList.length === 0 ? (
          <ToneEmptyState
            compact
            illustration={<DevstudioBlocksIllustration size="sm" animated />}
            title={isZh ? "尚未发布任何版本快照" : "No published releases yet"}
          />
        ) : (
          <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
            {releasesList.map((rel) => {
              const isActive = rel.version === releasesTarget?.current_version;
              return (
                <div
                  key={rel.id}
                  className="flex flex-col gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-[var(--tone-ink)]">
                        {rel.version}
                      </span>
                      <ToneBadge tone={isActive ? "success" : "neutral"} className="text-xs">
                        {isActive ? (isZh ? "当前线上" : "Active") : rel.status}
                      </ToneBadge>
                    </div>
                    {rel.notes && (
                      <p className="break-words text-sm text-[var(--tone-ink-muted)]">
                        {rel.notes}
                      </p>
                    )}
                    <p className="tone-tabular break-all font-mono text-sm text-[var(--tone-ink-muted)]">
                      {new Date(rel.created_at).toLocaleString()}
                      {rel.artifact_sha256 ? ` · sha256:${rel.artifact_sha256.slice(0, 12)}` : ""}
                    </p>
                  </div>
                  {!isActive && releasesTarget && (
                    <ToneButton
                      size="xs"
                      variant="secondary"
                      className="tone-touch-target shrink-0 self-start sm:self-center"
                      loading={rollingBackId === releasesTarget.id}
                      onClick={() => void handleRollbackToVersion(releasesTarget, rel.version)}
                    >
                      <RotateCcw className="mr-1 h-3 w-3" />
                      {isZh ? "切回此版本" : "Rollback"}
                    </ToneButton>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </ToneDialog>

      {/* Delete App Confirm Dialog */}
      <ToneConfirmDialog
        open={Boolean(deleteAppTarget)}
        onClose={() => setDeleteAppTarget(null)}
        title={isZh ? "确认删除应用？" : "Delete App?"}
        message={
          deleteAppTarget
            ? isZh
              ? `将永久删除应用「${deleteAppTarget.name}」(${deleteAppTarget.slug}) 及其版本元数据。`
              : `Permanently delete "${deleteAppTarget.name}" (${deleteAppTarget.slug}) and its release metadata.`
            : ""
        }
        confirmLabel={
          deletingApp ? (isZh ? "删除中..." : "Deleting...") : isZh ? "确认删除" : "Delete"
        }
        destructive
        loading={deletingApp}
        locale={toneLocale}
        onConfirm={handleDeleteApp}
      />
    </div>
  );
}
