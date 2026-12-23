import {
  ArrowUpRight,
  Cpu,
  Laptop,
  Layers,
  Link2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { EcosystemLogo, ProviderLogo } from "@/components/ProviderLogo";
import {
  type EngineSignalState,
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
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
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
  type DesktopLocalIntelligenceDiscoveryResult,
  type DesktopLocalCapabilities,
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

export interface SettingsIntelligenceRuntimesProps {
  canEnrollOrgNode: boolean;
  refreshTick?: number;
}

function isDiscoveredOrOnlineRuntime(rt: RuntimeInfo): boolean {
  if (rt.available || rt.auth_ready) return true;
  if (typeof rt.version === "string" && rt.version.trim().length > 0) return true;
  return false;
}

export function SettingsIntelligenceRuntimes({
  canEnrollOrgNode,
  refreshTick = 0,
}: SettingsIntelligenceRuntimesProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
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
        const name = info?.hostname?.trim()
          ? info.hostname.trim()
          : info?.platform === "darwin"
            ? "Mac Desktop"
            : "FDBase Desktop";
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
      const alreadySynced = (companionStatus?.targets ?? []).some(
        (item) => item.detected !== false && item.synced,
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

  const builtinPi = useMemo(() => runtimes.find((rt) => rt.engine === "pi") ?? null, [runtimes]);

  const { localInstalledRuntimes, remoteNodeRuntimes, onlineRemoteNodes, uninstalledRuntimes } =
    useMemo(() => {
      const localInstalled: RuntimeInfo[] = [];
      const remoteNodes: RuntimeInfo[] = [];
      const onlineNodesMap = new Map<string, { slug: string; label: string }>();
      const uninstalled: RuntimeInfo[] = [];
      for (const rt of runtimes) {
        if (rt.engine === "pi") continue;
        if (isDiscoveredOrOnlineRuntime(rt)) {
          const isRemote = Boolean(rt.node_slug) || rt.locality === "remote_node";
          if (isRemote) {
            remoteNodes.push(rt);
            if (rt.available) {
              const slug = rt.node_slug || rt.engine;
              if (!onlineNodesMap.has(slug)) {
                onlineNodesMap.set(slug, {
                  slug,
                  label: rt.node_name || rt.node_slug || rt.display_name || rt.engine,
                });
              }
            }
          } else {
            localInstalled.push(rt);
          }
        } else {
          uninstalled.push(rt);
        }
      }
      return {
        localInstalledRuntimes: localInstalled,
        remoteNodeRuntimes: remoteNodes,
        onlineRemoteNodes: [...onlineNodesMap.values()],
        uninstalledRuntimes: uninstalled,
      };
    }, [runtimes]);

  const onlineLocalServers = useMemo(
    () => localModels.filter((m) => m.status === "online"),
    [localModels],
  );

  const desktopInstalledHarnesses = useMemo(
    () => (localDiscovery ? localDiscovery.cli_agents.filter((a) => a.available) : []),
    [localDiscovery],
  );

  const detectedCompanionTargets = useMemo(
    () => (companionStatus?.targets ?? []).filter((item) => item.detected !== false),
    [companionStatus],
  );

  const companionHasSynced = useMemo(
    () => detectedCompanionTargets.some((item) => item.synced),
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
        slug: enrollSlug.trim().toLowerCase(),
        name: enrollName.trim() || enrollSlug.trim(),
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

  function handleEnrollKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (enrollSlug.trim()) {
        void handleEnroll();
      }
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
              const signalState: EngineSignalState = ready
                ? "ready"
                : rt.available
                  ? "auth_required"
                  : "offline";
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
                    const signalState: EngineSignalState = ready
                      ? "ready"
                      : rt.available
                        ? "auth_required"
                        : "offline";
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

          {/* Enrolled Compute Nodes (Online + Offline + Revoke) */}
          {pairedNodes.length > 0 && (
            <>
              <ToneSeparator />
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                    {tOps("ops.settings.runtimes.pairedNodesTitle")}
                  </span>
                  <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {pairedNodes.length}
                  </span>
                </div>
                <div className="divide-y divide-[var(--tone-border-subtle)]">
                  {pairedNodes.map((node) => {
                    const online = node.status === "online";
                    return (
                      <div
                        key={node.id || node.slug}
                        className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <span
                            aria-hidden="true"
                            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]"
                          >
                            <EcosystemLogo
                              tool="rust"
                              name={node.name || node.slug}
                              size={18}
                              variant="duotone"
                            />
                          </span>
                          <div className="flex min-w-0 flex-wrap items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                            <span className="break-words">{node.name || node.slug}</span>
                            <span className="font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                              @{node.slug}
                            </span>
                            {node.scope && (
                              <ToneBadge tone="neutral">
                                {node.scope === "org"
                                  ? isZh
                                    ? "组织共享"
                                    : "Org"
                                  : isZh
                                    ? "个人节点"
                                    : "Personal"}
                              </ToneBadge>
                            )}
                            {typeof node.max_slots === "number" && node.max_slots > 0 && (
                              <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                {node.max_slots} {isZh ? "并发槽" : "slots"}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center justify-end gap-2">
                          <ToneBadge tone={online ? "success" : "neutral"}>
                            {online
                              ? tOps("ops.settings.runtimes.nodeOnline")
                              : tOps("ops.settings.runtimes.nodeOffline")}
                          </ToneBadge>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`${tOps("ops.settings.runtimes.revokeNodeBtn")} ${node.name || node.slug}`}
                            className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                            onClick={() => setPendingRevokeNode(node)}
                          >
                            <Trash2
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          {/* Local Inference Servers (shown only when detected online) */}
          {onlineLocalServers.length > 0 && (
            <>
              <ToneSeparator />
              <div className="space-y-2">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("fabric.engines.localModelsTitle")}
                </div>
                <div className="divide-y divide-[var(--tone-border-subtle)]">
                  {onlineLocalServers.map((srv) => (
                    <ToneListCell
                      key={`${srv.engine}-${srv.base_url}`}
                      showChevron={false}
                      leadingIcon={
                        <ProviderLogo
                          providerKey={srv.engine}
                          name={srv.engine}
                          size={18}
                          variant="duotone"
                        />
                      }
                      title={
                        <span
                          title={srv.base_url}
                          className="inline-flex items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]"
                        >
                          <span>{srv.engine}</span>
                          <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                            {t("common.itemsCount", { count: srv.models.length })}
                          </span>
                        </span>
                      }
                      trailing={
                        <ToneBadge tone="neutral" className="font-sans tone-tabular">
                          {srv.latency_ms
                            ? `${srv.latency_ms}ms`
                            : t("fabric.engines.status.ready")}
                        </ToneBadge>
                      }
                      className="min-h-[46px] px-0 py-2 first:pt-0 last:pb-0"
                    />
                  ))}
                </div>
              </div>
            </>
          )}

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

          {/* Desktop Native Cockpit: Local Harnesses, Capabilities, Authorized Folders & Companion Sync */}
          {inDesktop && (
            <>
              <ToneSeparator />
              <div className="space-y-2">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("desktop.harness.title")}
                </div>
                {desktopInstalledHarnesses.length === 0 ? (
                  <div className="py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {t("desktop.harness.empty")}
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--tone-border-subtle)]">
                    {desktopInstalledHarnesses.map((agent) => {
                      const signalState: EngineSignalState = agent.auth_ready
                        ? "ready"
                        : "auth_required";
                      return (
                        <ToneListCell
                          key={agent.id}
                          showChevron={false}
                          leadingIcon={
                            <Laptop
                              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          }
                          title={
                            <span className="inline-flex flex-wrap items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                              <span>{agent.display_name || agent.id}</span>
                              {agent.version && (
                                <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                                  {agent.version}
                                </span>
                              )}
                            </span>
                          }
                          trailing={
                            <span className="inline-flex items-center gap-2">
                              <SignalBarsIcon state={signalState} />
                              <ToneBadge tone={agent.auth_ready ? "success" : "warning"}>
                                {agent.auth_ready
                                  ? t("fabric.engines.status.ready")
                                  : t("fabric.engines.status.authRequired")}
                              </ToneBadge>
                            </span>
                          }
                          className="min-h-[44px] px-0 py-1.5 first:pt-0 last:pb-0"
                        />
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Domain A Summary Link: Desktop Local Capabilities & Authorized Folders live in Native Preferences */}
              <ToneSeparator />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  {t("desktop.preferencesSummary", {
                    tools: toolGroups ? Object.values(toolGroups).filter(Boolean).length : 0,
                    folders: allowedRoots?.allowedRoots.length ?? 0,
                  })}
                </span>
                <ToneButton variant="secondary" size="xs" onClick={handleOpenDesktopPreferences}>
                  {t("desktop.openPreferences")}
                  <ArrowUpRight
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              </div>

              {companionStatus && (
                <>
                  <ToneSeparator />
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                        {t("desktop.companion.title")}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {companionHasSynced && (
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            disabled={syncingCompanion}
                            onClick={() => void handleUnsyncCompanion()}
                          >
                            {t("desktop.companion.unsync")}
                          </ToneButton>
                        )}
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          loading={syncingCompanion}
                          onClick={() => void handleSyncCompanion()}
                        >
                          <RefreshCw
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("desktop.companion.sync")}
                        </ToneButton>
                      </div>
                    </div>
                    {detectedCompanionTargets.length === 0 ? (
                      <div className="py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {t("desktop.companion.empty")}
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--tone-border-subtle)]">
                        {detectedCompanionTargets.map((target) => (
                          <ToneListCell
                            key={target.id}
                            showChevron={false}
                            leadingIcon={
                              <Link2
                                className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            }
                            title={
                              <span className="inline-flex items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                                <span>{target.displayName || target.name || target.id}</span>
                              </span>
                            }
                            trailing={
                              <ToneBadge tone={target.synced ? "success" : "neutral"}>
                                {target.synced
                                  ? t("desktop.companion.synced")
                                  : t("desktop.companion.notSynced")}
                              </ToneBadge>
                            }
                            className="min-h-[40px] px-0 py-1 first:pt-0 last:pb-0"
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          )}

          {/* Agent Harness Diagnostics Strip */}
          <ToneSeparator />
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {tOps("ops.settings.runtimes.harnessTitle")}
              </span>
              <ToneBadge tone="neutral" className="tone-tabular">
                {tOps("ops.settings.runtimes.harnessReadyCount", {
                  count:
                    1 +
                    localInstalledRuntimes.filter((rt) => rt.available && rt.auth_ready).length +
                    (builtinPi?.available !== false ? 1 : 0),
                })}
              </ToneBadge>
            </div>
            <div className="divide-y divide-[var(--tone-border-subtle)]">
              <ToneListCell
                showChevron={false}
                wrap
                leadingIcon={
                  <Cpu
                    className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
                title={
                  <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                    {tOps("ops.settings.runtimes.harnessGatewayLabel")}
                  </span>
                }
                description={tOps("ops.settings.runtimes.harnessGatewayValue")}
                trailing={<ToneBadge tone="success">{t("fabric.engines.alwaysReady")}</ToneBadge>}
                className="min-h-[44px] px-0 py-1.5 first:pt-0"
              />
              <ToneListCell
                showChevron={false}
                wrap
                leadingIcon={
                  <Layers
                    className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
                title={
                  <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                    {tOps("ops.settings.runtimes.harnessBudgetLabel")}
                  </span>
                }
                description={tOps("ops.settings.runtimes.harnessBudgetValue")}
                className="min-h-[44px] px-0 py-1.5"
              />
              <ToneListCell
                showChevron={false}
                wrap
                leadingIcon={
                  <ShieldCheck
                    className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
                title={
                  <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                    {tOps("ops.settings.runtimes.harnessSandboxLabel")}
                  </span>
                }
                description={tOps("ops.settings.runtimes.harnessSandboxValue")}
                className="min-h-[44px] px-0 py-1.5 last:pb-0"
              />
            </div>
          </div>

          {/* Minimal BYOS Compliance Boundary Line */}
          <ToneCallout tone="neutral" title={null} locale={toneLocale}>
            {t("fabric.engines.complianceNote")}
          </ToneCallout>
        </ToneCard>
      )}

      {/* Pair Compute Node Dialog */}
      <ToneDialog
        open={enrollOpen}
        onClose={() => {
          if (!enrolling) setEnrollOpen(false);
        }}
        closeDisabled={enrolling}
        title={t("fabric.engines.enrollTitle")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          enrollResult ? (
            <ToneButton variant="primary" size="sm" onClick={() => setEnrollOpen(false)}>
              {t("common.close")}
            </ToneButton>
          ) : (
            <>
              <ToneButton
                variant="secondary"
                size="sm"
                disabled={enrolling}
                onClick={() => setEnrollOpen(false)}
              >
                {t("common.cancel")}
              </ToneButton>
              <ToneButton
                variant="primary"
                size="sm"
                loading={enrolling}
                disabled={!enrollSlug.trim()}
                onClick={() => void handleEnroll()}
              >
                {t("fabric.engines.enrollSubmit")}
              </ToneButton>
            </>
          )
        }
      >
        {enrollResult ? (
          <div className="space-y-3.5">
            <ToneCallout tone="warning" title={null} locale={toneLocale}>
              {t("fabric.engines.enrollTokenNotice")}
            </ToneCallout>

            <ToneField label={tOps("ops.settings.runtimes.nodeTokenLabel")}>
              <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
                <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                  {enrollResult.node_token}
                </code>
                <div className="shrink-0">
                  <ToneCopyButton
                    value={enrollResult.node_token}
                    label={t("settings.ops.copy")}
                    copiedLabel={t("settings.ops.copied")}
                    size="sm"
                    locale={toneLocale}
                  />
                </div>
              </div>
            </ToneField>

            {(() => {
              const wsProto =
                typeof window !== "undefined" && window.location.protocol === "https:"
                  ? "wss:"
                  : "ws:";
              const wsHost =
                typeof window !== "undefined" ? window.location.host : "127.0.0.1:8080";
              const fullWsUrl = `${wsProto}//${wsHost}${enrollResult.ws_path}`;
              const cliCmd = `fdbase-node --ws-url "${fullWsUrl}" --token "${enrollResult.node_token}"`;
              return (
                <>
                  <ToneField label={tOps("ops.settings.runtimes.fullWsUrlLabel")}>
                    <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
                      <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                        {fullWsUrl}
                      </code>
                      <div className="shrink-0">
                        <ToneCopyButton
                          value={fullWsUrl}
                          label={t("settings.ops.copy")}
                          copiedLabel={t("settings.ops.copied")}
                          size="sm"
                          locale={toneLocale}
                        />
                      </div>
                    </div>
                  </ToneField>

                  <ToneField label={tOps("ops.settings.runtimes.cliCommandLabel")}>
                    <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
                      <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                        {cliCmd}
                      </code>
                      <div className="shrink-0">
                        <ToneCopyButton
                          value={cliCmd}
                          label={t("settings.ops.copy")}
                          copiedLabel={t("settings.ops.copied")}
                          size="sm"
                          locale={toneLocale}
                        />
                      </div>
                    </div>
                  </ToneField>
                </>
              );
            })()}
          </div>
        ) : (
          <div className="space-y-3.5">
            {enrollError && (
              <ToneAlert
                tone="destructive"
                title={toneLocale === "zh" ? "节点注册失败" : "Node enrollment failed"}
                dismissible
                onDismiss={() => setEnrollError(null)}
              >
                {enrollError}
              </ToneAlert>
            )}

            <ToneField controlId="enroll-slug" label={t("fabric.engines.enrollSlug")} required>
              <ToneInput
                id="enroll-slug"
                size="sm"
                value={enrollSlug}
                onChange={(e) => setEnrollSlug(e.target.value)}
                onKeyDown={handleEnrollKeyDown}
                placeholder={t("fabric.engines.enrollSlugPlaceholder")}
                className="font-mono"
              />
            </ToneField>

            <ToneField controlId="enroll-name" label={t("fabric.engines.enrollName")}>
              <ToneInput
                id="enroll-name"
                size="sm"
                value={enrollName}
                onChange={(e) => setEnrollName(e.target.value)}
                onKeyDown={handleEnrollKeyDown}
                placeholder={t("fabric.engines.enrollNamePlaceholder")}
              />
            </ToneField>

            {canEnrollOrgNode && (
              <ToneField label={t("fabric.engines.enrollScope")}>
                <ToneSegmentedControl
                  aria-label={t("fabric.engines.enrollScope")}
                  size="sm"
                  options={scopeOptions}
                  value={enrollScope}
                  onChange={setEnrollScope}
                />
              </ToneField>
            )}
          </div>
        )}
      </ToneDialog>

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
