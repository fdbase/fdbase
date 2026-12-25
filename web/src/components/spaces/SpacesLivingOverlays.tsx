import { Suspense, lazy } from "react";

import type { FdbNavigateHandler } from "@/lib/navigation";

const LazyKbHealthPanel = lazy(() =>
  import("./KbHealthPanel").then((m) => ({ default: m.KbHealthPanel })),
);
const LazyKbProposalsDrawer = lazy(() =>
  import("./KbProposalsDrawer").then((m) => ({ default: m.KbProposalsDrawer })),
);
const LazyWashOnIngestModal = lazy(() =>
  import("./WashOnIngestModal").then((m) => ({ default: m.WashOnIngestModal })),
);

export interface SpacesLivingOverlaysProps {
  spaceSlug: string;
  healthOpen: boolean;
  onCloseHealth: () => void;
  proposalsOpen: boolean;
  onCloseProposals: () => void;
  washTargetPath: string | null;
  onCloseWash: () => void;
  onOpenDocument: (relPath: string) => void;
  onOpenProposals: () => void;
  onPendingProposalsCountChange: (count: number) => void;
  onRefreshAfterMutation: () => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function SpacesLivingOverlays({
  spaceSlug,
  healthOpen,
  onCloseHealth,
  proposalsOpen,
  onCloseProposals,
  washTargetPath,
  onCloseWash,
  onOpenDocument,
  onOpenProposals,
  onPendingProposalsCountChange,
  onRefreshAfterMutation,
  onNavigateUri,
}: SpacesLivingOverlaysProps) {
  return (
    <>
      {healthOpen && (
        <Suspense fallback={null}>
          <LazyKbHealthPanel
            open={healthOpen}
            spaceSlug={spaceSlug}
            onClose={onCloseHealth}
            onOpenDocument={onOpenDocument}
          />
        </Suspense>
      )}
      {proposalsOpen && (
        <Suspense fallback={null}>
          <LazyKbProposalsDrawer
            open={proposalsOpen}
            spaceSlug={spaceSlug}
            onClose={onCloseProposals}
            onOpenSourceFile={(relPath) => onOpenDocument(relPath)}
            onProposalApplied={onRefreshAfterMutation}
            onBatchApplied={onRefreshAfterMutation}
            onPendingCountChange={onPendingProposalsCountChange}
          />
        </Suspense>
      )}
      {washTargetPath !== null && (
        <Suspense fallback={null}>
          <LazyWashOnIngestModal
            open={washTargetPath !== null}
            spaceSlug={spaceSlug}
            relPath={washTargetPath}
            onClose={onCloseWash}
            onOpenHandbook={onOpenDocument}
            onOpenProposals={onOpenProposals}
            onNavigateUri={onNavigateUri}
            onCommitted={onRefreshAfterMutation}
          />
        </Suspense>
      )}
    </>
  );
}
