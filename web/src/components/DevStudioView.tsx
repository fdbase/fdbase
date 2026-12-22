import {
  ArrowUpRight,
  Blocks,
  Box,
  LayoutGrid,
  Plus,
  RefreshCw,
  RotateCcw,
  Terminal,
  Upload,
} from "lucide-react";
import {
  type KeyboardEvent,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";

import { api } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { ToneSlideToConfirm } from "@/components/ui/glass";
import { TONE_ICON_STROKE, ToneStatusIcon } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useDataT } from "@/lib/api-data";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { buildFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
import type {
  ComputeNodeItem,
  DevAppItem,
  DevAppKind,
  ERPConnectorItem,
  ExtensionSummary,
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

export interface DevStudioViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onWorkspaceChanged?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
}

type StudioTab = "plugins" | "apps" | "skills_mcp" | "erp_compute" | "sqpkg";

function nextSemver(current?: string): string {
  const clean = (current || "v1.0.0").trim();
  const match = clean.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return "v1.1.0";
  const prefix = clean.startsWith("v") ? "v" : "";
  return `${prefix}${match[1]}.${Number(match[2]) + 1}.0`;
}

function extensionHealthOk(ext: ExtensionSummary): boolean {
  if (!ext.health) return true;
  if (typeof ext.health === "string") {
    const lower = ext.health.toLowerCase();
    return lower === "ok" || lower === "healthy" || lower === "ready" || lower === "";
  }
  if (ext.health.healthy === false) return false;
  const st = (ext.health.status || "").toLowerCase();
  return st === "ok" || st === "healthy" || st === "ready" || st === "";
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

export function DevStudioView({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  onWorkspaceChanged,
  onNavigateUri,
  initialTargetId,
}: DevStudioViewProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();
  const tData = useDataT();
  const [tab, setTab] = useState<StudioTab>(initialTargetId ? "apps" : "plugins");
  const [dismissedTargetId, setDismissedTargetId] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [drawerSyncTick, setDrawerSyncTick] = useState(0);
  const [loadedTick, setLoadedTick] = useState(-1);
  const [error, setError] = useState<string | null>(null);
  const loading = loadedTick !== refreshTick;

  // Data state
  const [extensions, setExtensions] = useState<ExtensionSummary[]>([]);
  const [apps, setApps] = useState<DevAppItem[]>([]);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [mcpServers, setMcpServers] = useState<MCPServerItem[]>([]);
  const [erpConnectors, setErpConnectors] = useState<ERPConnectorItem[]>([]);
  const [computeNodes, setComputeNodes] = useState<ComputeNodeItem[]>([]);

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
    setError(null);
    setRefreshTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const tick = refreshTick;
    Promise.allSettled([
      api.listExtensions(),
      api.listApps(),
      api.listSkills(),
      api.listMCPServers(),
      api.listERPConnectors(),
      api.listComputeNodes(),
    ])
      .then(([extRes, appRes, skillRes, mcpRes, erpRes, nodeRes]) => {
        if (!active) return;
        if (extRes.status === "fulfilled") setExtensions(extRes.value);
        if (appRes.status === "fulfilled") setApps(appRes.value);
        if (skillRes.status === "fulfilled") setSkills(skillRes.value);
        if (mcpRes.status === "fulfilled") setMcpServers(mcpRes.value);
        if (erpRes.status === "fulfilled") setErpConnectors(erpRes.value);
        if (nodeRes.status === "fulfilled") setComputeNodes(nodeRes.value);
        const firstRejected = [extRes, appRes, skillRes, mcpRes, erpRes, nodeRes].find(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        if (firstRejected) {
          setError(
            firstRejected.reason instanceof Error
              ? firstRejected.reason.message
              : String(firstRejected.reason),
          );
        } else {
          setError(null);
        }
      })
      .finally(() => {
        if (active) setLoadedTick(tick);
      });
    return () => {
      active = false;
    };
  }, [refreshTick]);

  const tabOptions = useMemo<ReadonlyArray<ToneTabItem<StudioTab>>>(
    () => [
      { value: "plugins", label: tData("ext.center.tabTitle") },
      { value: "apps", label: t("devStudio.tab.apps") },
      { value: "skills_mcp", label: t("devStudio.tab.skillsMcp") },
      { value: "erp_compute", label: t("devStudio.tab.erpCompute") },
      { value: "sqpkg", label: t("devStudio.tab.sqpkg") },
    ],
    [t, tData],
  );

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
      setAppDialogError(err instanceof Error ? err.message : String(err));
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
    setError(null);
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
      setPublishError(err instanceof Error ? err.message : String(err));
    } finally {
      setPublishingApp(false);
    }
  }

  async function handleRollbackApp() {
    if (!rollbackTarget || rollingBackId) return;
    const app = rollbackTarget;
    setRollingBackId(app.id);
    setError(null);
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
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      toneToast.error(msg);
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
    <div className="space-y-5">
      <TonePageHeader
        title={t("nav.devStudio")}
        bordered={false}
        actions={
          <>
            {onNavigateUri && selectedSpaceSlug && (
              <ToneButton
                variant="ghost"
                size="sm"
                onClick={() =>
                  onNavigateUri(buildFdbUri({ spaceSlug: selectedSpaceSlug, kind: "space" }))
                }
              >
                <span className="font-mono text-[length:var(--tone-text-xs)]">
                  {selectedSpaceSlug}
                </span>
                <ArrowUpRight
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            )}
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
          </>
        }
      />

      <ToneTabs
        aria-label={t("nav.devStudio")}
        size="sm"
        items={tabOptions}
        value={tab}
        onChange={setTab}
        locale={toneLocale}
      />

      {error && (
        <ToneAlert
          tone="destructive"
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton variant="ghost" size="xs" onClick={triggerReload}>
              {t("common.retry")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* TAB 0: Unified Plugin Center (fdbase.ext/v1) */}
      {tab === "plugins" && (
        <PluginCenterTab
          spaces={spaces}
          selectedSpaceSlug={selectedSpaceSlug}
          onSelectSpace={onSelectSpace}
          refreshTick={refreshTick}
          onOpenSkillsMcp={() => setTab("skills_mcp")}
          onOpenSqpkg={() => setTab("sqpkg")}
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
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("devStudio.apps.newBtn")}
              </ToneButton>
            </div>

            {apps.length === 0 ? (
              <ToneEmptyState
                compact
                illustration="empty"
                title={t("devStudio.apps.emptyTitle")}
                description={t("devStudio.apps.emptyDesc")}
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
                      <ToneListCell
                        key={app.id}
                        showChevron={false}
                        title={
                          <span className="inline-flex flex-wrap items-center gap-2">
                            <span className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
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
                            <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                              {t(appKindLabelKey(app.kind))}
                            </span>
                          </span>
                        }
                        description={
                          <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)]">
                            {metaParts.join(" · ")}
                          </span>
                        }
                        trailing={
                          <span className="inline-flex flex-wrap items-center justify-end gap-1.5">
                            {app.kind === "view_app" ? (
                              <ToneButton
                                variant="secondary"
                                size="xs"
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
                          </span>
                        }
                      />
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

          {/* Open Extensions Registry (Compact Flat Strip) */}
          <section className="space-y-3 border-t border-[var(--tone-border)] pt-5">
            <div className="flex items-center justify-between gap-3">
              <h2 className="flex items-center gap-2 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                <Blocks
                  className="h-4 w-4 text-[var(--tone-ink-secondary)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("devStudio.extensions.title")}
              </h2>
              <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {extensions.length}
              </span>
            </div>

            {loading && extensions.length === 0 ? (
              <div className="flex min-h-[80px] items-center justify-center">
                <ToneSpinner size="sm" label={t("common.loading")} />
              </div>
            ) : extensions.length === 0 ? (
              <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {t("devStudio.extensions.empty")}
              </p>
            ) : (
              <ToneTable density="compact">
                <ToneTableHeader>
                  <ToneTableRow>
                    <ToneTableHead>{t("devStudio.extensions.colSlug")}</ToneTableHead>
                    <ToneTableHead>{t("devStudio.apps.dialog.version")}</ToneTableHead>
                    <ToneTableHead>{t("devStudio.extensions.colSlots")}</ToneTableHead>
                    <ToneTableHead className="text-right">
                      {t("devStudio.extensions.colStatus")}
                    </ToneTableHead>
                  </ToneTableRow>
                </ToneTableHeader>
                <ToneTableBody>
                  {extensions.map((ext) => {
                    const healthy = extensionHealthOk(ext);
                    return (
                      <ToneTableRow key={ext.slug}>
                        <ToneTableCell className="font-mono font-semibold text-[var(--tone-ink)]">
                          {ext.slug}
                        </ToneTableCell>
                        <ToneTableCell className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {ext.version || "v1.0.0"}
                          {ext.tier ? ` · ${ext.tier}` : ""}
                        </ToneTableCell>
                        <ToneTableCell className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {ext.slots.length > 0 ? ext.slots.slice(0, 3).join(", ") : "—"}
                        </ToneTableCell>
                        <ToneTableCell className="text-right">
                          <span className="inline-flex items-center gap-1.5">
                            <ToneStatusIcon tone={healthy ? "success" : "warning"} size={13} />
                            <ToneBadge tone={healthy ? "neutral" : "warning"}>
                              {healthy
                                ? t("devStudio.extensions.healthy")
                                : t("devStudio.extensions.degraded")}
                            </ToneBadge>
                          </span>
                        </ToneTableCell>
                      </ToneTableRow>
                    );
                  })}
                </ToneTableBody>
              </ToneTable>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: Skills & MCP */}
      {tab === "skills_mcp" && (
        <SkillsMcpTab
          skills={skills}
          mcpServers={mcpServers}
          onSkillsChange={setSkills}
          onMcpServersChange={setMcpServers}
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
          {appDialogError && <ToneAlert tone="destructive">{appDialogError}</ToneAlert>}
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
          {publishError && <ToneAlert tone="destructive">{publishError}</ToneAlert>}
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
    </div>
  );
}
