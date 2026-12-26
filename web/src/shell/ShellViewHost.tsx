import { Plus, RefreshCw } from "lucide-react";
import { type ReactNode, Suspense, lazy, useMemo, useRef } from "react";

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/lib/i18n";
import {
  IFRAME_SANDBOX_ATTR,
  type IframeResourceDrawerRequest,
  type IframeRpcChannelHost,
  type IframeSyncRouteRequest,
  createIframeRpcChannelHost,
  isDesktopAudioBridgeAllowed,
  resolveSafeBoundPluginSlug,
  validateIframeEntryUrl,
} from "@/shell/iframe-security";
import {
  type ShellSlotEntry,
  type ShellViewRenderContext,
  resolveActiveRemoteSlot,
  shellPluginRegistry,
} from "@/shell/plugin-registry";
import { SandboxedSlotIframe } from "@/shell/SandboxedSlotIframe";
import { TrustedEsmMountBoundary } from "@/shell/TrustedEsmMountBoundary";
import {
  ShellCompatContextBridge,
  buildCompatViewRenderContext,
  useShellAuth,
  useShellCapabilities,
  useShellNavigation,
  useShellSpace,
  useVisibleShellSlots,
} from "@/shell/shell-hooks";
import { validateToneIRProps } from "@/shell/tone-ir";

const LazyToneStatusView = lazy(() =>
  import("@/components/ui/status-view").then((m) => ({ default: m.ToneStatusView })),
);
const LazyL1ToneBlockView = lazy(() =>
  import("@/shell/L1ToneBlockView").then((m) => ({ default: m.L1ToneBlockView })),
);
const LazyHeadlessAgentRunsPanel = lazy(() =>
  import("@/shell/HeadlessAgentRunsPanel").then((m) => ({ default: m.HeadlessAgentRunsPanel })),
);

export function ShellViewSkeleton() {
  return (
    <div role="status" aria-busy="true" className="space-y-4 py-2">
      <ToneSkeleton className="h-7 w-44" rounded="md" />
      <div className="grid gap-3 sm:grid-cols-3">
        <ToneSkeleton className="h-24 w-full" rounded="lg" />
        <ToneSkeleton className="h-24 w-full" rounded="lg" />
        <ToneSkeleton className="h-24 w-full" rounded="lg" />
      </div>
      <ToneSkeleton className="h-56 w-full" rounded="lg" />
    </div>
  );
}

export interface ShellViewHostProps {
  /**
   * Optional legacy render context adapter for external/test mounts that render
   * `<ShellViewHost context={...} />` without an outer `<ShellContextProvider>`.
   * In production, `ShellWorkspace` renders `<ShellViewHost />` with zero props.
   */
  context?: ShellViewRenderContext;
}

/**
 * Thin compatibility adapter mounted ONLY when an external/test plugin slot defines
 * `renderView(ctx)` without a granular hook `component`.
 */
function LegacyPluginRenderView({
  renderView,
}: {
  renderView: (ctx: ShellViewRenderContext) => ReactNode;
}) {
  const auth = useShellAuth();
  const space = useShellSpace();
  const navigation = useShellNavigation();
  const compatCtx = useMemo(
    () => buildCompatViewRenderContext(auth, space, navigation),
    [auth, navigation, space],
  );
  return <>{renderView(compatCtx)}</>;
}

function ShellViewHostInner() {
  const { locale, toneLocale, t } = useI18n();
  const {
    currentSpace,
    selectedSpaceSlug,
    workspaceLoaded,
    apiError,
    onRefreshWorkspace,
    onOpenCreateSpace,
  } = useShellSpace();
  const {
    activeNav,
    routeTargetId,
    routeSubTarget,
    routeQuery,
    setRouteTargetId,
    setRouteSubTarget,
    setRouteQuery,
    syncHash,
    onNavigateUri,
  } = useShellNavigation();
  const shellCapabilities = useShellCapabilities();
  const visibleRoutes = useVisibleShellSlots("view.route");
  const workspaceNavSlots = useVisibleShellSlots("nav.workspace");
  const opsNavSlots = useVisibleShellSlots("nav.operations");
  const iframeHostsRef = useRef<WeakMap<HTMLIFrameElement, IframeRpcChannelHost>>(new WeakMap());

  const exactActiveRoute: ShellSlotEntry | undefined = useMemo(
    () => visibleRoutes.find((entry) => entry.navKey === activeNav),
    [activeNav, visibleRoutes],
  );
  const activeRoute: ShellSlotEntry | undefined = useMemo(
    () =>
      exactActiveRoute ??
      visibleRoutes.find((entry) => entry.navKey === shellCapabilities.defaultNav) ??
      visibleRoutes[0],
    [exactActiveRoute, shellCapabilities.defaultNav, visibleRoutes],
  );

  const activeNavEntry = useMemo(
    () =>
      workspaceNavSlots.find((entry) => entry.navKey === activeNav) ??
      opsNavSlots.find((entry) => entry.navKey === activeNav),
    [activeNav, opsNavSlots, workspaceNavSlots],
  );

  // Remote L1 Tone IR or L2/L3 iframe view contributed by a third-party extension via ui-manifest
  const remoteView = useMemo(
    () => resolveActiveRemoteSlot(exactActiveRoute, activeNavEntry),
    [activeNavEntry, exactActiveRoute],
  );
  const remoteEntryUrl = remoteView.entryUrl;
  const remoteMeta = remoteView.meta;
  const isRemoteL1BlockView = remoteView.isRemoteL1Block;
  const isRemoteIframeView = remoteView.isRemoteIframe;
  const trustedEsmPluginId =
    exactActiveRoute?.renderTier === "trusted_esm" ||
    (exactActiveRoute?.meta &&
      (exactActiveRoute.meta as Record<string, unknown>).render_mode === "trusted_esm")
      ? (exactActiveRoute.extensionSlug ?? exactActiveRoute.pluginId ?? "")
      : "";
  const trustedEsmLoadResult = trustedEsmPluginId
    ? shellPluginRegistry.getTrustedEsmLoadResults().get(trustedEsmPluginId)
    : undefined;

  const validatedL1Doc = useMemo(
    () => (isRemoteL1BlockView ? validateToneIRProps(remoteMeta) : null),
    [isRemoteL1BlockView, remoteMeta],
  );

  const safeRemoteEntryUrl = useMemo(
    () =>
      isRemoteIframeView
        ? validateIframeEntryUrl(remoteEntryUrl, shellCapabilities.allowedEntryOrigins)
        : null,
    [isRemoteIframeView, remoteEntryUrl, shellCapabilities.allowedEntryOrigins],
  );
  const boundPluginSlug = resolveSafeBoundPluginSlug(remoteView.extensionSlug, safeRemoteEntryUrl);
  const allowDesktopAudioBridge = Boolean(
    safeRemoteEntryUrl?.startsWith("/") && isDesktopAudioBridgeAllowed(boundPluginSlug),
  );
  const iframeRpcContext = useMemo(
    () => ({
      locale,
      spaceSlug: selectedSpaceSlug,
      navKey: activeNav,
      routeTargetId,
      routeSubTarget,
      routeQuery,
      ...(boundPluginSlug ? { boundPluginSlug } : {}),
      ...(allowDesktopAudioBridge ? { allowDesktopAudioBridge: true } : {}),
      onNavigateUri,
      syncHash,
      onSyncRoute: (req: IframeSyncRouteRequest) => {
        const nextTarget = req.target === undefined ? routeTargetId : req.target;
        const nextSubTarget = req.subTarget === undefined ? routeSubTarget : req.subTarget;
        const nextQuery =
          req.query === undefined ? routeQuery : req.query ? { ...req.query } : null;
        if (req.target !== undefined) setRouteTargetId(nextTarget);
        if (req.subTarget !== undefined) setRouteSubTarget?.(nextSubTarget);
        if (req.query !== undefined) setRouteQuery(nextQuery);
        syncHash(
          {
            nav: activeNav,
            spaceSlug: selectedSpaceSlug,
            target: nextTarget ?? undefined,
            subTarget: nextSubTarget ?? undefined,
            query: nextQuery ?? undefined,
          },
          { replace: req.replace ?? true },
        );
      },
      onOpenResourceDrawer: (req: IframeResourceDrawerRequest) => {
        shellPluginRegistry.openResourceDrawer({
          uri: req.uri,
          spaceSlug: req.spaceSlug || selectedSpaceSlug,
          title: req.title,
          initialSlotId: req.initialSlotId,
          onNavigateUri,
        });
      },
    }),
    [
      activeNav,
      allowDesktopAudioBridge,
      boundPluginSlug,
      locale,
      onNavigateUri,
      routeQuery,
      routeSubTarget,
      routeTargetId,
      selectedSpaceSlug,
      setRouteQuery,
      setRouteSubTarget,
      setRouteTargetId,
      syncHash,
    ],
  );

  if (trustedEsmLoadResult?.status === "loaded" && trustedEsmPluginId) {
    return (
      <TrustedEsmMountBoundary
        pluginId={trustedEsmPluginId}
        loadResult={trustedEsmLoadResult}
        mountProps={{
          slotId: exactActiveRoute?.id,
          slotKind: "view.route",
          spaceSlug: selectedSpaceSlug,
          locale,
          context: {
            activeNav,
            routeTargetId,
            routeSubTarget,
            routeQuery,
          },
        }}
        fallback={
          validatedL1Doc?.ok && validatedL1Doc.doc ? (
            <Suspense fallback={<ShellViewSkeleton />}>
              <LazyL1ToneBlockView
                doc={validatedL1Doc.doc}
                title={exactActiveRoute?.title ?? activeNav}
                locale={locale}
                spaceSlug={selectedSpaceSlug}
                onNavigateUri={onNavigateUri}
              />
            </Suspense>
          ) : null
        }
      />
    );
  }

  if (isRemoteL1BlockView) {
    if (!validatedL1Doc?.ok || !validatedL1Doc.doc) {
      return (
        <div className="mx-auto my-8 max-w-lg">
          <Suspense fallback={<ShellViewSkeleton />}>
            <LazyToneStatusView
              status="403"
              locale={toneLocale}
              title={t("errorBoundary.title")}
              description={t("errorBoundary.desc")}
            />
          </Suspense>
        </div>
      );
    }
    const title =
      (locale.toLowerCase().startsWith("zh")
        ? (exactActiveRoute?.titleZh ?? activeNavEntry?.titleZh)
        : (exactActiveRoute?.title ?? activeNavEntry?.title)) ??
      exactActiveRoute?.title ??
      activeNavEntry?.title ??
      activeNav;
    return (
      <Suspense fallback={<ShellViewSkeleton />}>
        <LazyL1ToneBlockView
          doc={validatedL1Doc.doc}
          title={title}
          locale={locale}
          spaceSlug={selectedSpaceSlug}
          onNavigateUri={onNavigateUri}
        />
      </Suspense>
    );
  }

  if (isRemoteIframeView) {
    if (!safeRemoteEntryUrl) {
      return (
        <div className="mx-auto my-8 max-w-lg">
          <Suspense fallback={<ShellViewSkeleton />}>
            <LazyToneStatusView
              status="403"
              locale={toneLocale}
              title={t("errorBoundary.title")}
              description={t("errorBoundary.desc")}
            />
          </Suspense>
        </div>
      );
    }
    const title =
      (locale.toLowerCase().startsWith("zh")
        ? (exactActiveRoute?.titleZh ?? activeNavEntry?.titleZh)
        : (exactActiveRoute?.title ?? activeNavEntry?.title)) ??
      exactActiveRoute?.title ??
      activeNavEntry?.title ??
      activeNav;
    const isFullHeightIframe = remoteView.fullHeight !== false;
    return (
      <SandboxedSlotIframe
        entryUrl={safeRemoteEntryUrl}
        title={title}
        allowedOrigins={shellCapabilities.allowedEntryOrigins}
        sandboxPolicy="strict"
        strictSandbox={IFRAME_SANDBOX_ATTR}
        rpcContext={iframeRpcContext}
        iframeHostsRef={iframeHostsRef}
        createChannelHost={createIframeRpcChannelHost}
        onLoad={() => undefined}
        className={
          isFullHeightIframe
            ? "flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
            : undefined
        }
        frameClassName={isFullHeightIframe ? "h-full min-h-0 w-full flex-1 border-0" : undefined}
      />
    );
  }

  // Hub waits for workspace hydration before rendering initial conversation list
  if (activeRoute?.navKey === "hub" && !workspaceLoaded) {
    return <ShellViewSkeleton />;
  }

  // Spaces handles loading / disconnected / empty-spaces states cleanly
  if (activeRoute?.navKey === "spaces" && !currentSpace) {
    if (!workspaceLoaded) {
      return <ShellViewSkeleton />;
    }
    if (apiError) {
      return (
        <div className="mx-auto my-8 max-w-lg">
          <Suspense fallback={<ShellViewSkeleton />}>
            <LazyToneStatusView
              status="offline"
              locale={toneLocale}
              title={t("nav.disconnectedTitle")}
              description={apiError}
              primaryAction={{
                label: t("nav.retryConnect"),
                onClick: () => void onRefreshWorkspace(),
                icon: (
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ),
              }}
            />
          </Suspense>
        </div>
      );
    }
    return (
      <div className="mx-auto my-8 max-w-lg">
        <Suspense fallback={<ShellViewSkeleton />}>
          <LazyToneStatusView
            status="empty"
            locale={toneLocale}
            title={t("space.emptyTitle")}
            description={t("space.emptyDesc")}
            primaryAction={{
              label: t("nav.newSpace"),
              onClick: onOpenCreateSpace,
              icon: (
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ),
            }}
          />
        </Suspense>
      </div>
    );
  }

  if (activeNav === "agent-runs" && !exactActiveRoute) {
    return (
      <Suspense fallback={<ShellViewSkeleton />}>
        <LazyHeadlessAgentRunsPanel spaceSlug={selectedSpaceSlug} locale={locale} />
      </Suspense>
    );
  }

  const RouteComponent = activeRoute?.component;
  return (
    <Suspense fallback={<ShellViewSkeleton />}>
      {RouteComponent ? (
        <RouteComponent />
      ) : activeRoute?.renderView ? (
        <LegacyPluginRenderView renderView={activeRoute.renderView} />
      ) : workspaceLoaded && !apiError ? (
        <LazyHeadlessAgentRunsPanel spaceSlug={selectedSpaceSlug} locale={locale} />
      ) : null}
    </Suspense>
  );
}

/**
 * Dynamic `view.route` slot host powered by `ShellPluginRegistry` and granular Shell hooks.
 * Resolves built-in modules via hook-connected `component` slots and third-party plugin views identically.
 */
export function ShellViewHost({ context }: ShellViewHostProps = {}) {
  if (context) {
    return (
      <ShellCompatContextBridge context={context}>
        <ShellViewHostInner />
      </ShellCompatContextBridge>
    );
  }
  return <ShellViewHostInner />;
}
