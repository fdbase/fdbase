import { Laptop, Link2, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { EcosystemLogo } from "@/components/ProviderLogo";
import {
  EngineTurbineIcon,
  NodeTunnelStrip,
  SignalBarsIcon,
} from "@/components/fabric-visuals/RuntimeEngineVisuals";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard } from "@/components/ui/card";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneListCell } from "@/components/ui/list-cell";
import type { ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { apiOps, useOpsT } from "@/lib/api-ops";
import {
  type DesktopAllowedRootsSnapshot,
  type DesktopAppInfo,
  type DesktopCompanionStatus,
  type DesktopComputeNodeSnapshot,
  type DesktopLocalCapabilities,
  type DesktopLocalIntelligenceDiscoveryResult,
  type DesktopNodeBindingStatus,
  type DesktopServerSummary,
  generateDesktopNodeSlug,
  getDesktopBridge,
  isFDBaseDesktop,
} from "@/lib/desktop-bridge";
import { resolveGatewayErrorMessage } from "@/lib/gateway-presets";
import { useI18n } from "@/lib/i18n";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type {
  ComputeNodeEnrollResponse,
  ComputeNodeItem,
  LocalModelServer,
  RuntimeInfo,
} from "@/types";

import { RuntimesDesktopCockpitSection } from "./settings/runtimes/RuntimesDesktopCockpitSection";
import { RuntimesEnrollDialog } from "./settings/runtimes/RuntimesEnrollDialog";
import { RuntimesHarnessDiagnostics } from "./settings/runtimes/RuntimesHarnessDiagnostics";
import { RuntimesPairedNodesSection } from "./settings/runtimes/RuntimesPairedNodesSection";
import {
  buildDesktopNodeDisplayName,
  countReadyHarnesses,
  filterDetectedCompanionTargets,
  filterOnlineLocalServers,
  hasSyncedCompanionTarget,
  normalizeEnrollSlug,
  partitionRuntimes,
  resolveEnrollName,
  resolveRuntimeSignalState,
} from "./settings/runtimes/runtimes-utils";

export interface SettingsIntelligenceRuntimesProps {
  canEnrollOrgNode: boolean;
  refreshTick?: number;
}

export function SettingsIntelligenceRuntimes({
  canEnrollOrgNode,
  refreshTick = 0,
}: SettingsIntelligenceRuntimesProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();
  const { isExtensionEnabled } = useShellCapabilities();
  const devStudioEnabled = isExtensionEnabled("mod-dev-studio", [
    "ext-dev-studio",
    "dev-studio",
    "dev_studio",
    "devstudio",
  ]);

  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([]);
  const [localModels, setLocalModels] = useState<LocalModelServer[]>([]);
  const [pairedNodes, setPairedNodes] = useState<ComputeNodeItem[]>([]);
  const [pendingRevokeNode, setPendingRevokeNode] = useState<ComputeNodeItem | null>(null);
  const [revokingNode, setRevokingNode] = useState(false);
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [loadedTick, setLoadedTick] = useState(-1);
  const [error, setError] = useState<string | null>(null);
  const [showUninstalled, setShowUninstalled] = useState(false);

  const effectiveRefreshTick = refreshTick + localRefreshTick;
  const loading = loadedTick !== effectiveRefreshTick;

  // Compute node enrollment dialog
  const [enrollOpen, setEnrollOpen] = useState(false);
  const [enrollSlug, setEnrollSlug] = useState("");
  const [enrollName, setEnrollName] = useState("");
  const [enrollScope, setEnrollScope] = useState<"personal" | "org">("personal");
  const [enrolling, setEnrolling] = useState(false);
  const [enrollError, setEnrollError] = useState<string | null>(null);
  const [enrollResult, setEnrollResult] = useState<ComputeNodeEnrollResponse | null>(null);

  // Desktop native cockpit state (active only inside FDBase Desktop)
  const inDesktop = isFDBaseDesktop();
  const [desktopAppInfo, setDesktopAppInfo] = useState<DesktopAppInfo | null>(null);
  const [desktopServer, setDesktopServer] = useState<DesktopServerSummary | null>(null);
  const [nodeBinding, setNodeBinding] = useState<DesktopNodeBindingStatus | null>(null);
  const [desktopComputeState, setDesktopComputeState] = useState<DesktopComputeNodeSnapshot | null>(
    null,
  );
  const [togglingDesktopCompute, setTogglingDesktopCompute] = useState(false);
  const [bindingNode, setBindingNode] = useState(false);
  const [localDiscovery, setLocalDiscovery] =
    useState<DesktopLocalIntelligenceDiscoveryResult | null>(null);
  const [toolGroups, setToolGroups] = useState<DesktopLocalCapabilities | null>(null);
  const [allowedRoots, setAllowedRoots] = useState<DesktopAllowedRootsSnapshot | null>(null);
  const [companionStatus, setCompanionStatus] = useState<DesktopCompanionStatus | null>(null);
  const [syncingCompanion, setSyncingCompanion] = useState(false);

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const loadRuntimes = useCallback(() => {
    setError(null);
    setLocalRefreshTick((n) => n + 1);
  }, []);

  const bindThisDesktopDevice = useCallback(
    async (opts?: {
      silent?: boolean;
      info?: DesktopAppInfo | null;
      server?: DesktopServerSummary | null;
    }) => {
      const bridge = getDesktopBridge();
      if (!bridge || typeof bridge.bindNodeCredentials !== "function") return;
      setBindingNode(true);
      try {
        const info = opts?.info ?? desktopAppInfo;
        const srv = opts?.server ?? desktopServer;
        const slug = generateDesktopNodeSlug(info?.hostname, info?.deviceId);
        const name = buildDesktopNodeDisplayName(info);
        const enrolled = await api.enrollComputeNode({
          slug,
          name,
          scope: "personal",
          kind: "desktop_local",
          transport: "reverse_ws",
          max_slots: 4,
        });
        const boundStatus = await bridge.bindNodeCredentials({
          slug: enrolled.node.slug,
          nodeToken: enrolled.node_token,
        });
        setNodeBinding(
          boundStatus ?? {
            bound: true,
            serverId: srv?.id ?? null,
            nodeSlug: enrolled.node.slug,
          },
        );
        if (!opts?.silent) {
          toneToast.success(tRef.current("desktop.node.bindSuccess", { slug: enrolled.node.slug }));
        }
        loadRuntimes();
      } catch (err) {
        if (!opts?.silent) {
          setError(
            resolveGatewayErrorMessage(
              err,
              tRef.current as (k: string) => string,
              tRef.current("desktop.node.bindFailed"),
            ),
          );
        }
      } finally {
        setBindingNode(false);
      }
    },
    [desktopAppInfo, desktopServer, loadRuntimes],
  );

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let active = true;

    const loadDesktopState = async () => {
      const [infoRes, srvRes, bindRes, discRes, toolsRes, rootsRes, compRes, computeRes] =
        await Promise.allSettled([
          typeof bridge.getAppInfo === "function" ? bridge.getAppInfo() : Promise.resolve(null),
          typeof bridge.getActiveServer === "function"
            ? bridge.getActiveServer()
            : Promise.resolve(null),
          typeof bridge.getNodeBindingStatus === "function"
            ? bridge.getNodeBindingStatus()
            : Promise.resolve(null),
          typeof bridge.discoverLocalIntelligence === "function"
            ? bridge.discoverLocalIntelligence()
            : Promise.resolve(null),
          typeof bridge.getLocalCapabilities === "function"
            ? bridge.getLocalCapabilities()
            : Promise.resolve(null),
          typeof bridge.listAllowedRoots === "function"
            ? bridge.listAllowedRoots()
            : Promise.resolve(null),
          typeof bridge.getCompanionStatus === "function"
            ? bridge.getCompanionStatus()
            : Promise.resolve(null),
          typeof bridge.getComputeNodeStatus === "function"
            ? bridge.getComputeNodeStatus()
            : Promise.resolve(null),
        ]);
      if (!active) return;

      const info = infoRes.status === "fulfilled" ? infoRes.value : null;
      const srv = srvRes.status === "fulfilled" ? srvRes.value : null;
      const binding = bindRes.status === "fulfilled" ? bindRes.value : null;
      if (info) setDesktopAppInfo(info);
      setDesktopServer(srv);
      if (binding) setNodeBinding(binding);
      if (discRes.status === "fulfilled" && discRes.value) setLocalDiscovery(discRes.value);
      if (toolsRes.status === "fulfilled" && toolsRes.value) setToolGroups(toolsRes.value);
      if (rootsRes.status === "fulfilled" && rootsRes.value) setAllowedRoots(rootsRes.value);
      if (compRes.status === "fulfilled" && compRes.value) setCompanionStatus(compRes.value);
      if (computeRes.status === "fulfilled" && computeRes.value) {
        setDesktopComputeState(computeRes.value);
      }
    };

    void loadDesktopState();
    const unsubCompute =
      typeof bridge.onComputeNodeState === "function"
        ? bridge.onComputeNodeState((snapshot) => {
            if (active) setDesktopComputeState(snapshot);
          })
        : undefined;
    return () => {
      active = false;
      unsubCompute?.();
    };
  }, [effectiveRefreshTick]);

  async function handleToggleDesktopCompute(nextEnabled: boolean) {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.setComputeNodeEnabled !== "function" || togglingDesktopCompute) {
      return;
    }
    setTogglingDesktopCompute(true);
    setError(null);
    try {
      const snap = await bridge.setComputeNodeEnabled(nextEnabled);
      if (snap) setDesktopComputeState(snap);
      loadRuntimes();
    } catch (err) {
      setError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("settings.saveFailed")),
      );
    } finally {
      setTogglingDesktopCompute(false);
    }
  }

  function handleOpenDesktopPreferences() {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    if (typeof bridge.openDesktopPreferences === "function") {
      void bridge.openDesktopPreferences();
    } else if (typeof bridge.openServerLauncher === "function") {
      void bridge.openServerLauncher();
    }
  }

  async function handleSyncCompanion() {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.syncCompanion !== "function" || syncingCompanion) return;
    setSyncingCompanion(true);
    setError(null);
    try {
      let patToken: string | undefined;
      let tokenId: string | undefined;
      const alreadySynced = hasSyncedCompanionTarget(
        filterDetectedCompanionTargets(companionStatus),
      );
      if (!alreadySynced) {
        try {
          const created = await apiOps.createAuthToken({
            name: `FDBase Companion (${desktopAppInfo?.hostname || "Desktop"})`,
            scopes: ["cli", "mcp"],
            expires_in_days: 90,
          });
          if (created?.raw_token) patToken = created.raw_token;
          if (created?.token?.id) tokenId = created.token.id;
        } catch {
          // Proceed without minting a PAT (e.g. auth disabled or existing keychain token).
        }
      }
      const result = await bridge.syncCompanion(
        patToken ? { patToken, ...(tokenId ? { tokenId } : {}) } : {},
      );
      if (result?.targets) {
        setCompanionStatus((prev) => ({
          activeServerUrl: prev?.activeServerUrl ?? desktopServer?.url ?? null,
          activeServerName:
            prev?.activeServerName ?? desktopServer?.brandName ?? desktopServer?.name ?? null,
          targets: result.targets,
        }));
      } else if (typeof bridge.getCompanionStatus === "function") {
        setCompanionStatus(await bridge.getCompanionStatus());
      }
      toneToast.success(t("desktop.companion.syncSuccess"));
    } catch (err) {
      setError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("settings.saveFailed")),
      );
    } finally {
      setSyncingCompanion(false);
    }
  }

  async function handleUnsyncCompanion() {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.unsyncCompanion !== "function" || syncingCompanion) return;
    setSyncingCompanion(true);
    setError(null);
    try {
      const result = await bridge.unsyncCompanion();
      if (result?.targets) {
        setCompanionStatus((prev) => ({
          activeServerUrl: prev?.activeServerUrl ?? desktopServer?.url ?? null,
          activeServerName:
            prev?.activeServerName ?? desktopServer?.brandName ?? desktopServer?.name ?? null,
          targets: result.targets,
        }));
      } else if (typeof bridge.getCompanionStatus === "function") {
        setCompanionStatus(await bridge.getCompanionStatus());
      }
      toneToast.info(t("desktop.companion.unsyncSuccess"));
    } catch (err) {
      setError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("settings.saveFailed")),
      );
    } finally {
      setSyncingCompanion(false);
    }
  }

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const tick = effectiveRefreshTick;
    void Promise.allSettled([
      api.listRuntimes({ signal: controller.signal }),
      devStudioEnabled ? api.listComputeNodes() : Promise.resolve([]),
    ])
      .then(([rtRes, nodesRes]) => {
        if (!active) return;
        if (rtRes.status === "fulfilled") {
          setRuntimes(rtRes.value.items);
          setLocalModels(rtRes.value.local_models);
          setError(null);
        } else if (!isAbortError(rtRes.reason)) {
          setError(
            resolveGatewayErrorMessage(
              rtRes.reason,
              tRef.current as (k: string) => string,
              tRef.current("settings.loadFailed"),
            ),
          );
        }
        if (nodesRes.status === "fulfilled") {
          setPairedNodes(nodesRes.value);
        }
      })
      .finally(() => {
        if (active) setLoadedTick(tick);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [devStudioEnabled, effectiveRefreshTick]);

  async function handleConfirmRevokeNode() {
    if (!pendingRevokeNode || revokingNode) return;
    const target = pendingRevokeNode;
    setRevokingNode(true);
    setError(null);
    try {
      await api.deleteComputeNode(target.slug);
      setPairedNodes((prev) => prev.filter((n) => n.slug !== target.slug));
      setPendingRevokeNode(null);
      toneToast.success(
        tOps("ops.settings.runtimes.nodeRevokedToast", { name: target.name || target.slug }),
      );
      loadRuntimes();
    } catch (err) {
      const msg = resolveGatewayErrorMessage(
        err,
        t as (k: string) => string,
        t("settings.deleteFailed"),
      );
      setError(msg);
      toneToast.error(msg);
      setPendingRevokeNode(null);
    } finally {
      setRevokingNode(false);
    }
  }

  const {
    builtinPi,
    localInstalledRuntimes,
    remoteNodeRuntimes,
    onlineRemoteNodes,
    uninstalledRuntimes,
  } = useMemo(() => partitionRuntimes(runtimes), [runtimes]);

  const onlineLocalServers = useMemo(() => filterOnlineLocalServers(localModels), [localModels]);

  const desktopInstalledHarnesses = useMemo(
    () => (localDiscovery ? localDiscovery.cli_agents.filter((a) => a.available) : []),
    [localDiscovery],
  );

  const detectedCompanionTargets = useMemo(
    () => filterDetectedCompanionTargets(companionStatus),
    [companionStatus],
  );

  const companionHasSynced = useMemo(
    () => hasSyncedCompanionTarget(detectedCompanionTargets),
    [detectedCompanionTargets],
  );

  const scopeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"personal" | "org">>>(
    () =>
      canEnrollOrgNode
        ? [
            { value: "personal", label: t("fabric.engines.enrollScope.personal") },
            { value: "org", label: t("fabric.engines.enrollScope.org") },
          ]
        : [{ value: "personal", label: t("fabric.engines.enrollScope.personal") }],
    [canEnrollOrgNode, t],
  );

  async function handleEnroll() {
    if (enrolling || !enrollSlug.trim()) return;
    setEnrolling(true);
    setEnrollError(null);
    try {
      const res = await api.enrollComputeNode({
        slug: normalizeEnrollSlug(enrollSlug),
        name: resolveEnrollName(enrollName, enrollSlug),
        scope: enrollScope,
        kind: "desktop_local",
        transport: "reverse_ws",
        max_slots: 4,
      });
      setEnrollResult(res);
      loadRuntimes();
    } catch (err) {
      setEnrollError(
        resolveGatewayErrorMessage(err, t as (k: string) => string, t("settings.saveFailed")),
      );
    } finally {
      setEnrolling(false);
    }
  }

  return (
    <div className="min-w-0 space-y-4">
      {/* Compact Action Bar (Tab already states "Execution Engines"; Refresh is in Settings header) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {inDesktop && (
            <>
              {bindingNode ? (
                <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  <ToneSpinner size="xs" role="presentation" aria-hidden="true" />
                  <span>{t("desktop.node.binding")}</span>
                </span>
              ) : nodeBinding?.bound ? (
                <span className="inline-flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  <Laptop
                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                  <span>{t("desktop.node.bound")}</span>
                  {(nodeBinding.nodeSlug || nodeBinding.slug) && (
                    <code className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      @{nodeBinding.nodeSlug || nodeBinding.slug}
                    </code>
                  )}
                  {desktopComputeState && (
                    <ToneSwitch
                      tone="primary"
                      checked={Boolean(desktopComputeState.enabled)}
                      disabled={togglingDesktopCompute}
                      label={tOps("ops.settings.runtimes.desktopComputeToggle")}
                      onCheckedChange={(checked) => void handleToggleDesktopCompute(checked)}
                      locale={toneLocale}
                    />
                  )}
                </span>
              ) : (
                <ToneButton
                  variant="primary"
                  size="sm"
                  onClick={() => void bindThisDesktopDevice()}
                >
                  <Link2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("desktop.node.bindAction")}
                </ToneButton>
              )}
            </>
          )}
        </div>
        <ToneButton
          variant={inDesktop && !nodeBinding?.bound ? "secondary" : "primary"}
          size="sm"
          onClick={() => {
            setEnrollSlug("");
            setEnrollName("");
            setEnrollScope("personal");
            setEnrollError(null);
            setEnrollResult(null);
            setEnrollOpen(true);
          }}
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("fabric.engines.pairNode")}
        </ToneButton>
      </div>

      {error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "加载算力与运行引擎失败" : "Failed to load runtimes"}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton variant="secondary" size="xs" onClick={loadRuntimes}>
              {tOps("ops.settings.ops.retryBtn")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {loading && runtimes.length === 0 ? (
        <ToneCard className="space-y-3 p-5">
          <ToneSkeleton variant="text" className="h-10 w-full" />
          <ToneSkeleton variant="text" className="h-10 w-full" />
          <ToneSkeleton variant="text" className="h-10 w-3/4" />
        </ToneCard>
      ) : (
        <ToneCard className="min-w-0 space-y-4 p-4 sm:p-5">
          {/* Active Engines: Built-in pi + Discovered Local CLI */}
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            <ToneListCell
              showChevron={false}
              leadingIcon={<EngineTurbineIcon state="idle" size={20} />}
              title={
                <span className="inline-flex items-center gap-2 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                  <span>{t("fabric.engines.builtinPi")}</span>
                  {builtinPi?.version && (
                    <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                      {builtinPi.version}
                    </span>
                  )}
                </span>
              }
              trailing={<ToneBadge tone="success">{t("fabric.engines.alwaysReady")}</ToneBadge>}
              className="min-h-[46px] px-0 py-2 first:pt-0"
            />

            {localInstalledRuntimes.map((rt) => {
              const key = `${rt.node_slug || "host"}-${rt.engine}`;
              const ready = rt.available && rt.auth_ready;
              const signalState = resolveRuntimeSignalState(rt);
              return (
                <ToneListCell
                  key={key}
                  showChevron={false}
                  leadingIcon={
                    <EcosystemLogo
                      tool={rt.engine}
                      name={rt.display_name || rt.engine}
                      size={18}
                      variant="duotone"
                    />
                  }
                  title={
                    <span className="inline-flex items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                      <span>{rt.display_name || rt.engine}</span>
                      {rt.version && (
                        <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                          {rt.version}
                        </span>
                      )}
                    </span>
                  }
                  trailing={
                    <span className="inline-flex items-center gap-2">
                      <SignalBarsIcon state={signalState} />
                      <ToneBadge tone={ready ? "success" : rt.available ? "warning" : "neutral"}>
                        {ready
                          ? t("fabric.engines.status.ready")
                          : rt.available
                            ? t("fabric.engines.status.authRequired")
                            : t("fabric.engines.status.offline")}
                      </ToneBadge>
                    </span>
                  }
                  className="min-h-[46px] px-0 py-2 last:pb-0"
                />
              );
            })}
          </div>

          {/* Paired Remote fdbase-node Runtimes (shown only when paired nodes exist) */}
          {remoteNodeRuntimes.length > 0 && (
            <>
              <ToneSeparator />
              <div className="space-y-2.5">
                {onlineRemoteNodes.length > 0 && (
                  <div className="min-w-0 max-w-full overflow-x-auto">
                    <NodeTunnelStrip
                      nodeLabel={onlineRemoteNodes[0].label}
                      nodeCount={onlineRemoteNodes.length}
                      encrypted
                    />
                  </div>
                )}
                <div className="divide-y divide-[var(--tone-border-subtle)]">
                  {remoteNodeRuntimes.map((rt) => {
                    const key = `${rt.node_slug || "node"}-${rt.engine}`;
                    const ready = rt.available && rt.auth_ready;
                    const signalState = resolveRuntimeSignalState(rt);
                    return (
                      <ToneListCell
                        key={key}
                        showChevron={false}
                        wrap
                        leadingIcon={
                          <EcosystemLogo
                            tool={rt.engine}
                            name={rt.display_name || rt.engine}
                            size={18}
                            variant="duotone"
                          />
                        }
                        title={
                          <span className="inline-flex flex-wrap items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                            <span>{rt.display_name || rt.engine}</span>
                            {rt.version && (
                              <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                                {rt.version}
                              </span>
                            )}
                            {rt.node_slug && (
                              <span className="font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                                @{rt.node_slug}
                              </span>
                            )}
                          </span>
                        }
                        trailing={
                          <span className="inline-flex items-center gap-2">
                            <SignalBarsIcon state={signalState} />
                            <ToneBadge
                              tone={ready ? "success" : rt.available ? "warning" : "neutral"}
                            >
                              {ready
                                ? t("fabric.engines.status.ready")
                                : rt.available
                                  ? t("fabric.engines.status.authRequired")
                                  : t("fabric.engines.status.offline")}
                            </ToneBadge>
                          </span>
                        }
                        className="min-h-[46px] px-0 py-2 first:pt-0 last:pb-0"
                      />
                    );
                  })}
                </div>
              </div>
            </>
          )}

          <RuntimesPairedNodesSection
            pairedNodes={pairedNodes}
            onlineLocalServers={onlineLocalServers}
            onRequestRevokeNode={setPendingRevokeNode}
          />

          {/* Collapsed Uninstalled Engines */}
          {uninstalledRuntimes.length > 0 && (
            <>
              <ToneSeparator />
              <ToneCollapsible
                open={showUninstalled}
                onOpenChange={setShowUninstalled}
                trigger={t("fabric.engines.uninstalledCount", {
                  count: uninstalledRuntimes.length,
                })}
              >
                <div className="divide-y divide-[var(--tone-border-subtle)]">
                  {uninstalledRuntimes.map((rt) => {
                    const key = `${rt.node_slug || "host"}-${rt.engine}`;
                    return (
                      <ToneListCell
                        key={key}
                        showChevron={false}
                        wrap
                        leadingIcon={
                          <EcosystemLogo
                            tool={rt.engine}
                            name={rt.display_name || rt.engine}
                            size={16}
                            className="opacity-65"
                          />
                        }
                        title={
                          <span className="inline-flex items-center gap-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                            <span>{rt.display_name || rt.engine}</span>
                            {rt.node_slug && (
                              <span className="font-mono text-[length:var(--tone-text-xs)]">
                                @{rt.node_slug}
                              </span>
                            )}
                          </span>
                        }
                        className="min-h-[42px] px-0 py-1.5"
                      />
                    );
                  })}
                </div>
              </ToneCollapsible>
            </>
          )}

          {inDesktop && (
            <RuntimesDesktopCockpitSection
              desktopInstalledHarnesses={desktopInstalledHarnesses}
              toolGroups={toolGroups}
              allowedRoots={allowedRoots}
              companionStatus={companionStatus}
              detectedCompanionTargets={detectedCompanionTargets}
              companionHasSynced={companionHasSynced}
              syncingCompanion={syncingCompanion}
              onOpenDesktopPreferences={handleOpenDesktopPreferences}
              onSyncCompanion={() => void handleSyncCompanion()}
              onUnsyncCompanion={() => void handleUnsyncCompanion()}
            />
          )}

          <RuntimesHarnessDiagnostics
            readyCount={countReadyHarnesses(builtinPi, localInstalledRuntimes)}
          />

          {/* Minimal BYOS Compliance Boundary Line */}
          <ToneCallout tone="neutral" title={null} locale={toneLocale}>
            {t("fabric.engines.complianceNote")}
          </ToneCallout>
        </ToneCard>
      )}

      <RuntimesEnrollDialog
        open={enrollOpen}
        enrolling={enrolling}
        enrollSlug={enrollSlug}
        enrollName={enrollName}
        enrollScope={enrollScope}
        enrollError={enrollError}
        enrollResult={enrollResult}
        canEnrollOrgNode={canEnrollOrgNode}
        scopeOptions={scopeOptions}
        onClose={() => setEnrollOpen(false)}
        onEnrollSlugChange={setEnrollSlug}
        onEnrollNameChange={setEnrollName}
        onEnrollScopeChange={setEnrollScope}
        onDismissError={() => setEnrollError(null)}
        onSubmit={() => void handleEnroll()}
      />

      <ToneConfirmDialog
        open={pendingRevokeNode !== null}
        onClose={() => {
          if (!revokingNode) setPendingRevokeNode(null);
        }}
        onConfirm={() => void handleConfirmRevokeNode()}
        title={tOps("ops.settings.runtimes.revokeNodeTitle")}
        message={
          pendingRevokeNode
            ? tOps("ops.settings.runtimes.revokeNodeConfirm", {
                name: pendingRevokeNode.name || pendingRevokeNode.slug,
              })
            : undefined
        }
        confirmLabel={tOps("ops.settings.runtimes.revokeNodeBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={revokingNode}
        locale={toneLocale}
      />
    </div>
  );
}
