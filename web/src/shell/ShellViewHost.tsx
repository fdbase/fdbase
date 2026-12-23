import { Plus, RefreshCw } from "lucide-react";
import { Suspense, lazy, useEffect, useMemo, useRef } from "react";

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/lib/i18n";
import {
  IFRAME_SANDBOX_ATTR,
  dispatchIframeRpcMessage,
  resolveIframeExpectedOrigin,
  validateIframeEntryUrl,
} from "@/shell/iframe-security";
import {
  type ShellSlotEntry,
  type ShellViewRenderContext,
  useShellCapabilities,
  useVisibleShellSlots,
} from "@/shell/plugin-registry";

const LazyToneStatusView = lazy(() =>
  import("@/components/ui/status-view").then((m) => ({ default: m.ToneStatusView })),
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
  context: ShellViewRenderContext;
}

/**
 * Dynamic `view.route` slot host powered by `ShellPluginRegistry`.
 * Resolves built-in modules and third-party plugin views identically with zero hardcoded switch tables.
 */
export function ShellViewHost({ context }: ShellViewHostProps) {
  const { locale, toneLocale, t } = useI18n();
  const shellCapabilities = useShellCapabilities();
  const visibleRoutes = useVisibleShellSlots("view.route");
  const visibleNavSlots = [
    ...useVisibleShellSlots("nav.workspace"),
    ...useVisibleShellSlots("nav.operations"),
  ];
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const exactActiveRoute: ShellSlotEntry | undefined = visibleRoutes.find(
    (entry) => entry.navKey === context.activeNav,
  );
  const activeRoute: ShellSlotEntry | undefined =
    exactActiveRoute ??
    visibleRoutes.find((entry) => entry.navKey === shellCapabilities.defaultNav) ??
    visibleRoutes[0];

  const activeNavEntry = visibleNavSlots.find((entry) => entry.navKey === context.activeNav);

  // Remote L2/L3 iframe view contributed by a third-party extension via ui-manifest
  const remoteEntryUrl = exactActiveRoute?.entryUrl ?? activeNavEntry?.entryUrl;
  const remoteTier = exactActiveRoute?.renderTier ?? activeNavEntry?.renderTier;
  const isRemoteIframeView =
    !exactActiveRoute?.renderView &&
    Boolean(remoteEntryUrl) &&
    (remoteTier === "l2_iframe" || remoteTier === "l3_iframe");

  const safeRemoteEntryUrl = useMemo(
    () => (isRemoteIframeView ? validateIframeEntryUrl(remoteEntryUrl) : null),
    [isRemoteIframeView, remoteEntryUrl],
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

  useEffect(() => {
    if (!safeRemoteEntryUrl || typeof window === "undefined") return;
    const onMessage = (event: MessageEvent) => {
      dispatchIframeRpcMessage(event, {
        iframeWindow: iframeRef.current?.contentWindow ?? null,
        expectedOrigin: expectedIframeOrigin,
        locale,
        spaceSlug: context.selectedSpaceSlug,
        onNavigateUri: context.onNavigateUri,
      });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    context.onNavigateUri,
    context.selectedSpaceSlug,
    expectedIframeOrigin,
    locale,
    safeRemoteEntryUrl,
  ]);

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
      context.activeNav;
    return (
      <div className="flex min-h-[640px] flex-1 flex-col overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
        <iframe
          ref={iframeRef}
          src={safeRemoteEntryUrl}
          title={title}
          sandbox={IFRAME_SANDBOX_ATTR}
          referrerPolicy="no-referrer"
          className="min-h-[640px] w-full flex-1 border-0"
        />
      </div>
    );
  }

  // Hub waits for workspace hydration before rendering initial conversation list
  if (activeRoute?.navKey === "hub" && !context.workspaceLoaded) {
    return <ShellViewSkeleton />;
  }

  // Spaces handles loading / disconnected / empty-spaces states cleanly
  if (activeRoute?.navKey === "spaces" && !context.currentSpace) {
    if (!context.workspaceLoaded) {
      return <ShellViewSkeleton />;
    }
    if (context.apiError) {
      return (
        <div className="mx-auto my-8 max-w-lg">
          <Suspense fallback={<ShellViewSkeleton />}>
            <LazyToneStatusView
              status="offline"
              locale={toneLocale}
              title={t("nav.disconnectedTitle")}
              description={context.apiError}
              primaryAction={{
                label: t("nav.retryConnect"),
                onClick: () => void context.onRefreshWorkspace(),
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
              onClick: context.onOpenCreateSpace,
              icon: (
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ),
            }}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <Suspense fallback={<ShellViewSkeleton />}>
      {activeRoute?.renderView ? activeRoute.renderView(context) : null}
    </Suspense>
  );
}
