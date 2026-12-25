import { useCallback, useEffect, useState } from "react";

import { toneToast } from "@/components/ui/toaster";
import type { ProposalStatus } from "@/lib/api-kb-living";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { ProposalStatusFilter } from "./proposal-format";
import type { OpenProposalsOptions } from "./SpacesLivingOverlays";
import type { SaveConflictState } from "./useSpacesFilePreview";

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export function useSpacesLivingP1({
  spaceSlug,
  t,
  onAcceptServerConflict,
  onRefreshAfterChange,
}: {
  spaceSlug: string;
  t: TranslateFn;
  onAcceptServerConflict: () => void;
  onRefreshAfterChange: () => void;
}) {
  const [proposalsDrawerOpen, setProposalsDrawerOpen] = useState(false);
  const [proposalsInitialStatusFilter, setProposalsInitialStatusFilter] = useState<
    ProposalStatusFilter | ProposalStatus | string | null
  >(null);
  const [proposalsInitialId, setProposalsInitialId] = useState<string | null>(null);
  const [pendingProposalsCount, setPendingProposalsCount] = useState(0);
  const [washTargetPath, setWashTargetPath] = useState<string | null>(null);
  const [countTick, setCountTick] = useState(0);

  const [prevSlug, setPrevSlug] = useState(spaceSlug);
  if (prevSlug !== spaceSlug) {
    setPrevSlug(spaceSlug);
    setProposalsDrawerOpen(false);
    setProposalsInitialStatusFilter(null);
    setProposalsInitialId(null);
    setWashTargetPath(null);
    setPendingProposalsCount(0);
  }

  useEffect(() => {
    if (!spaceSlug) return;
    let active = true;
    const ctrl = new AbortController();
    void import("@/lib/api-kb-living")
      .then(({ apiKbLiving }) =>
        apiKbLiving.listProposals(
          spaceSlug,
          { status: "pending", limit: 1, summary_only: true },
          { signal: ctrl.signal },
        ),
      )
      .then((res) => {
        if (!active) return;
        setPendingProposalsCount(res.pending_count);
      })
      .catch(() => {
        // Silent background badge refresh; non-blocking if user lacks permission or endpoint unavailable.
      });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [countTick, spaceSlug]);

  const refreshProposalCount = useCallback(() => {
    setCountTick((n) => n + 1);
  }, []);

  const openProposalsDrawer = useCallback((opts?: OpenProposalsOptions) => {
    setProposalsInitialStatusFilter(opts?.statusFilter ?? "pending");
    setProposalsInitialId(opts?.proposalId ?? null);
    setProposalsDrawerOpen(true);
  }, []);

  const closeProposalsDrawer = useCallback(() => {
    setProposalsDrawerOpen(false);
  }, []);

  const saveConflictAsSuggestion = useCallback(
    async (conflict: SaveConflictState | null) => {
      if (!conflict) return;
      try {
        const { apiKbLiving } = await import("@/lib/api-kb-living");
        const baseName =
          conflict.path
            .split("/")
            .pop()
            ?.replace(/\.(md|markdown)$/i, "") || conflict.path;
        const proposal = await apiKbLiving.captureToKb(spaceSlug, {
          title: baseName,
          content: conflict.localContent,
          target_rel_path: conflict.path,
          rationale: t("wiki.conflict.saveAsSuggestion"),
        });
        refreshProposalCount();
        onRefreshAfterChange();
        if (proposal.status === "quarantined") {
          // Preserve user's local draft when proposal is quarantined for safety review.
          toneToast.warning(t("wiki.conflict.savedAsQuarantinedToast"), {
            action: {
              label: t("kbLiving.gardener.viewProposals"),
              onClick: () =>
                openProposalsDrawer({
                  statusFilter: "quarantined",
                  proposalId: proposal.id,
                }),
            },
          });
          return;
        }
        onAcceptServerConflict();
        toneToast.success(t("wiki.conflict.savedAsSuggestionToast"));
      } catch (err) {
        toneToast.error(formatHumanError(err, t, "kbLiving.capture.failed").message);
      }
    },
    [
      onAcceptServerConflict,
      onRefreshAfterChange,
      openProposalsDrawer,
      refreshProposalCount,
      spaceSlug,
      t,
    ],
  );

  return {
    proposalsDrawerOpen,
    proposalsInitialStatusFilter,
    proposalsInitialId,
    setProposalsDrawerOpen,
    openProposalsDrawer,
    closeProposalsDrawer,
    pendingProposalsCount,
    setPendingProposalsCount,
    washTargetPath,
    setWashTargetPath,
    refreshProposalCount,
    saveConflictAsSuggestion,
  };
}
