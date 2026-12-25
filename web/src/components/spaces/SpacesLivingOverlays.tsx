import { Suspense, lazy } from "react";

import type { KBKnowledgeGap, ProposalStatus } from "@/lib/api-kb-living";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type { ProposalStatusFilter } from "./proposal-format";

const LazyKbHealthPanel = lazy(() =>
  import("./KbHealthPanel").then((m) => ({ default: m.KbHealthPanel })),
);
const LazyKbProposalsDrawer = lazy(() =>
  import("./KbProposalsDrawer").then((m) => ({ default: m.KbProposalsDrawer })),
);
const LazyWashOnIngestModal = lazy(() =>
  import("./WashOnIngestModal").then((m) => ({ default: m.WashOnIngestModal })),
);
const LazySharePortalDialog = lazy(() =>
  import("./SharePortalDialog").then((m) => ({ default: m.SharePortalDialog })),
);

export interface OpenProposalsOptions {
  statusFilter?: ProposalStatusFilter | ProposalStatus | string | null;
  proposalId?: string | null;
}

export interface SpacesLivingOverlaysProps {
  spaceSlug: string;
  spaceName?: string;
  healthOpen: boolean;
  onCloseHealth: () => void;
  proposalsOpen: boolean;
  proposalsInitialStatusFilter?: ProposalStatusFilter | ProposalStatus | string | null;
  proposalsInitialId?: string | null;
  onCloseProposals: () => void;
  washTargetPath: string | null;
  onCloseWash: () => void;
  sharePortalOpen?: boolean;
  sharePortalFolderPath?: string;
  onCloseSharePortal?: () => void;
  onOpenDocument: (relPath: string, opts?: { page?: number; sheet?: string }) => void;
  onOpenProposals: (opts?: OpenProposalsOptions) => void;
  onCreateHandbookForGap?: (gap: KBKnowledgeGap) => void;
  onWashCommitted?: (sourceRelPath: string) => void;
  onPendingProposalsCountChange: (count: number) => void;
  onRefreshAfterMutation: () => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function SpacesLivingOverlays({
  spaceSlug,
  spaceName,
  healthOpen,
  onCloseHealth,
  proposalsOpen,
  proposalsInitialStatusFilter,
  proposalsInitialId,
  onCloseProposals,
  washTargetPath,
  onCloseWash,
  sharePortalOpen = false,
  sharePortalFolderPath = "",
  onCloseSharePortal,
  onOpenDocument,
  onOpenProposals,
  onCreateHandbookForGap,
  onWashCommitted,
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
            onOpenDocument={(relPath) => onOpenDocument(relPath)}
            onCreateHandbookForGap={onCreateHandbookForGap}
          />
        </Suspense>
      )}
      {proposalsOpen && (
        <Suspense fallback={null}>
          <LazyKbProposalsDrawer
            open={proposalsOpen}
            spaceSlug={spaceSlug}
            initialStatusFilter={proposalsInitialStatusFilter}
            initialProposalId={proposalsInitialId}
            onClose={onCloseProposals}
            onOpenSourceFile={(relPath, opts) => onOpenDocument(relPath, opts)}
            onProposalApplied={onRefreshAfterMutation}
            onBatchApplied={onRefreshAfterMutation}
            onPendingCountChange={onPendingProposalsCountChange}
            onNavigateUri={onNavigateUri}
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
            onOpenHandbook={(relPath) => onOpenDocument(relPath)}
            onOpenProposals={onOpenProposals}
            onNavigateUri={onNavigateUri}
            onCommitted={(res) => {
              onWashCommitted?.(res.source_rel_path);
              onRefreshAfterMutation();
            }}
          />
        </Suspense>
      )}
      {sharePortalOpen && onCloseSharePortal && (
        <Suspense fallback={null}>
          <LazySharePortalDialog
            open={sharePortalOpen}
            spaceSlug={spaceSlug}
            spaceName={spaceName}
            folderPath={sharePortalFolderPath}
            onClose={onCloseSharePortal}
          />
        </Suspense>
      )}
    </>
  );
}
