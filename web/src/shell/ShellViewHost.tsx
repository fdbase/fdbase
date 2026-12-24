import { Plus, RefreshCw } from "lucide-react";
import {
  type ReactNode,
  type SyntheticEvent,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/lib/i18n";
import {
  IFRAME_SANDBOX_ATTR,
  type IframeRpcChannelHost,
  createIframeRpcChannelHost,
  dispatchIframeRpcMessage,
  resolveIframeExpectedOrigin,
  validateIframeEntryUrl,
} from "@/shell/iframe-security";
import type { ShellSlotEntry, ShellViewRenderContext } from "@/shell/plugin-registry";
import {
  ShellCompatContextBridge,
  buildCompatViewRenderContext,
  useShellAuth,
  useShellCapabilities,
  useShellNavigation,
  useShellSpace,
  useVisibleShellSlots,
} from "@/shell/shell-hooks";
import { hasToneIRPayload, validateToneIRProps } from "@/shell/tone-ir";

const LazyToneStatusView = lazy(() =>
  import("@/components/ui/status-view").then((m) => ({ default: m.ToneStatusView })),
);
const LazyL1ToneBlockView = lazy(() =>
  import("@/shell/L1ToneBlockView").then((m) => ({ default: m.L1ToneBlockView })),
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
  const { activeNav, onNavigateUri } = useShellNavigation();
  const shellCapabilities = useShellCapabilities();
  const visibleRoutes = useVisibleShellSlots("view.route");
  const workspaceNavSlots = useVisibleShellSlots("nav.workspace");
  const opsNavSlots = useVisibleShellSlots("nav.operations");
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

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

  const hasLocalViewRenderer = Boolean(exactActiveRoute?.component || exactActiveRoute?.renderView);

  // Remote L1 Tone IR or L2/L3 iframe view contributed by a third-party extension via ui-manifest
  const remoteEntryUrl = exactActiveRoute?.entryUrl ?? activeNavEntry?.entryUrl;
  const remoteTier = exactActiveRoute?.renderTier ?? activeNavEntry?.renderTier;
  const remoteMeta = exactActiveRoute?.meta ?? activeNavEntry?.meta;
  const isRemoteL1BlockView =
    !hasLocalViewRenderer &&
    (remoteTier === "l1_block" || (!remoteEntryUrl && hasToneIRPayload(remoteMeta)));
  const isRemoteIframeView =
    !hasLocalViewRenderer &&
    !isRemoteL1BlockView &&
    Boolean(remoteEntryUrl) &&
    (remoteTier === "l2_iframe" || remoteTier === "l3_iframe");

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
  const expectedIframeOrigin = useMemo(
    () =>
      safeRemoteEntryUrl
        ? resolveIframeExpectedOrigin(
            safeRemoteEntryUrl,
            typeof window !== "undefined" ? window.location.origin : undefined,
          )
        : null,
    [safeRemoteEntryUrl],
  );

  const rpcContextRef = useRef({
    locale,
    spaceSlug: selectedSpaceSlug,
    onNavigateUri,
  });
  useEffect(() => {
    rpcContextRef.current = {
      locale,
      spaceSlug: selectedSpaceSlug,
      onNavigateUri,
    };
  }, [locale, onNavigateUri, selectedSpaceSlug]);

  const isExplicitHttpsEntry = Boolean(
    safeRemoteEntryUrl &&
    !safeRemoteEntryUrl.startsWith("/") &&
    expectedIframeOrigin?.startsWith("https://"),
  );
  const iframeHostsRef = useRef<WeakMap<HTMLIFrameElement, IframeRpcChannelHost>>(new WeakMap());
  const setIframeElement = useCallback((el: HTMLIFrameElement | null) => {
    const prev = iframeRef.current;
    if (prev && prev !== el) {
      iframeHostsRef.current.get(prev)?.dispose();
      iframeHostsRef.current.delete(prev);
    }
    iframeRef.current = el;
    if (el && !iframeHostsRef.current.has(el)) {
      iframeHostsRef.current.set(
        el,
        createIframeRpcChannelHost({
          getContext: () => rpcContextRef.current,
        }),
      );
    }
  }, []);
  const handleIframeLoad = useCallback((event: SyntheticEvent<HTMLIFrameElement>) => {
    const el = event.currentTarget;
    const host = iframeHostsRef.current.get(el);
    if (!host) return;
    host.handleIframeLoad(el.contentWindow ?? null);
  }, []);

  useEffect(() => {
    if (!isExplicitHttpsEntry || !expectedIframeOrigin || typeof window === "undefined") {
      return;
    }

    const onMessage = (event: MessageEvent) => {
      const latest = rpcContextRef.current;
      dispatchIframeRpcMessage(event, {
        iframeWindow: iframeRef.current?.contentWindow ?? null,
        expectedOrigin: expectedIframeOrigin,
        locale: latest.locale,
        spaceSlug: latest.spaceSlug,
        onNavigateUri: latest.onNavigateUri,
      });
    };
    window.addEventListener("message", onMessage);

    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [expectedIframeOrigin, isExplicitHttpsEntry]);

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
      (locale.toLowerCase().startsWith("zh") ? activeNavEntry?.titleZh : activeNavEntry?.title) ??
      activeNavEntry?.title ??
      activeNav;
    return (
      <div className="flex min-h-[640px] flex-1 flex-col overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
        <iframe
          key={safeRemoteEntryUrl}
          ref={setIframeElement}
          src={safeRemoteEntryUrl}
          title={title}
          sandbox={IFRAME_SANDBOX_ATTR}
          referrerPolicy="no-referrer"
          onLoad={handleIframeLoad}
          className="min-h-[640px] w-full flex-1 border-0"
        />
      </div>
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

  const RouteComponent = activeRoute?.component;
  return (
    <Suspense fallback={<ShellViewSkeleton />}>
      {RouteComponent ? (
        <RouteComponent />
      ) : activeRoute?.renderView ? (
        <LegacyPluginRenderView renderView={activeRoute.renderView} />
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
