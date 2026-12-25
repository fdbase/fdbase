import { useCallback, useEffect, useState } from "react";

import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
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
  const [pendingProposalsCount, setPendingProposalsCount] = useState(0);
  const [washTargetPath, setWashTargetPath] = useState<string | null>(null);
  const [countTick, setCountTick] = useState(0);

  const [prevSlug, setPrevSlug] = useState(spaceSlug);
  if (prevSlug !== spaceSlug) {
    setPrevSlug(spaceSlug);
    setProposalsDrawerOpen(false);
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
          { status: "pending", limit: 1 },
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
        await apiKbLiving.captureToKb(spaceSlug, {
          title: baseName,
          content: conflict.localContent,
          target_rel_path: conflict.path,
          rationale: t("wiki.conflict.saveAsSuggestion"),
        });
        onAcceptServerConflict();
        refreshProposalCount();
        onRefreshAfterChange();
        toneToast.success(t("wiki.conflict.savedAsSuggestionToast"));
      } catch (err) {
        toneToast.error(formatHumanError(err, t, "kbLiving.capture.failed").message);
      }
    },
    [onAcceptServerConflict, onRefreshAfterChange, refreshProposalCount, spaceSlug, t],
  );

  return {
    proposalsDrawerOpen,
    setProposalsDrawerOpen,
    pendingProposalsCount,
    setPendingProposalsCount,
    washTargetPath,
    setWashTargetPath,
    refreshProposalCount,
    saveConflictAsSuggestion,
  };
}
