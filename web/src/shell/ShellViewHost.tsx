import { Plus, RefreshCw } from "lucide-react";
import { Suspense, lazy } from "react";

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/lib/i18n";
import {
  type ShellSlotEntry,
  type ShellViewRenderContext,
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
  const visibleRoutes = useVisibleShellSlots("view.route");
  const visibleNavSlots = [
    ...useVisibleShellSlots("nav.workspace"),
    ...useVisibleShellSlots("nav.operations"),
  ];

  const activeRoute: ShellSlotEntry | undefined =
    visibleRoutes.find((entry) => entry.navKey === context.activeNav) ??
    visibleRoutes.find((entry) => entry.navKey === "hub");

  const activeNavEntry = visibleNavSlots.find((entry) => entry.navKey === context.activeNav);

  // Remote L2/L3 iframe view contributed by a third-party extension via ui-manifest
  const remoteEntryUrl = activeRoute?.entryUrl ?? activeNavEntry?.entryUrl;
  const remoteTier = activeRoute?.renderTier ?? activeNavEntry?.renderTier;
  if (
    !activeRoute?.renderView &&
    remoteEntryUrl &&
    (remoteTier === "l2_iframe" || remoteTier === "l3_iframe")
  ) {
    const title =
      (locale.toLowerCase().startsWith("zh") ? activeNavEntry?.titleZh : activeNavEntry?.title) ??
      activeNavEntry?.title ??
      context.activeNav;
    return (
      <div className="flex min-h-[640px] flex-1 flex-col overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
        <iframe
          src={remoteEntryUrl}
          title={title}
          sandbox="allow-scripts allow-forms allow-same-origin"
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
