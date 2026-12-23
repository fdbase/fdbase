import { Suspense, lazy, useEffect } from "react";

import type { FdbNavigateHandler } from "@/lib/navigation";
import { shellPluginRegistry, useResourceDrawerTarget } from "@/shell/plugin-registry";

const LazyCollabDrawer = lazy(() =>
  import("@/components/CollabDrawer").then((m) => ({ default: m.CollabDrawer })),
);

export interface ShellResourceDrawerHostProps {
  fallbackSpaceSlug: string;
  currentUserId?: string;
  onNavigateUri?: FdbNavigateHandler;
}

/**
 * Single global host for the `resource.drawer` slot (`CollabDrawer`).
 * Replaces 6 duplicated per-view lazy CollabDrawer mounts across Hub/Spaces/Tables/Projects/Meetings/Approvals.
 */
export function ShellResourceDrawerHost({
  fallbackSpaceSlug,
  currentUserId,
  onNavigateUri,
}: ShellResourceDrawerHostProps) {
  const target = useResourceDrawerTarget();

  useEffect(() => {
    const scope = shellPluginRegistry.createPluginContext("shell:collab-drawer");
    scope.registerSlot({
      id: "shell.collab-drawer",
      slot: "resource.drawer",
      order: 10,
      title: "Collaboration & Backlinks",
      titleZh: "协作与反向链接",
      renderTier: "builtin",
    });
    return () => {
      scope.dispose();
    };
  }, []);

  if (!target) return null;

  return (
    <Suspense fallback={null}>
      <LazyCollabDrawer
        open
        onClose={() => shellPluginRegistry.closeResourceDrawer()}
        spaceSlug={target.spaceSlug || fallbackSpaceSlug}
        targetUri={target.uri}
        targetTitle={target.title}
        currentUserId={target.currentUserId ?? currentUserId}
        onOpenUri={
          target.onOpenUri ??
          ((uri) => {
            shellPluginRegistry.closeResourceDrawer();
            (target.onNavigateUri ?? onNavigateUri)?.(uri);
          })
        }
        onNavigateUri={(uri) => {
          shellPluginRegistry.closeResourceDrawer();
          (target.onNavigateUri ?? onNavigateUri)?.(uri);
        }}
      />
    </Suspense>
  );
}
