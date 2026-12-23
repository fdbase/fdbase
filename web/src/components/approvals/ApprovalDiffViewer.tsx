import { Code2, GitCompareArrows } from "lucide-react";
import { Suspense, lazy, useMemo, useState } from "react";

import { ToneInlineReview } from "@/components/tone/inline-review";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import type { EnrichedApprovalItem } from "@/lib/api-gov-ops";

import { extractApprovalDiffEntries, formatApprovalKind } from "./approval-utils";

const LazyToneDiffViewer = lazy(() =>
  import("@/components/tone/diff-viewer").then((m) => ({ default: m.ToneDiffViewer })),
);

type DiffDisplayMode = "inline" | "diff";

export function ApprovalDiffViewer({ item, isZh }: { item: EnrichedApprovalItem; isZh: boolean }) {
  const [payloadOpen, setPayloadOpen] = useState(false);
  const [displayMode, setDisplayMode] = useState<DiffDisplayMode>("inline");
  const locale = isZh ? "zh" : "en";

  const diffEntries = useMemo(() => extractApprovalDiffEntries(item, isZh), [isZh, item]);

  const { beforeText, afterText } = useMemo(() => {
    if (diffEntries.length === 0) return { beforeText: "", afterText: "" };
    return {
      beforeText: diffEntries.map((row) => `${row.field}: ${row.before}`).join("\n"),
      afterText: diffEntries.map((row) => `${row.field}: ${row.after}`).join("\n"),
    };
  }, [diffEntries]);

  const payloadJson = useMemo(() => {
    if (!item.payload || Object.keys(item.payload).length === 0) return "";
    try {
      return JSON.stringify(item.payload, null, 2);
    } catch {
      return "";
    }
  }, [item.payload]);

  const modeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<DiffDisplayMode>>>(
    () => [
      { value: "inline", label: isZh ? "逐项审阅" : "Inline Review" },
      { value: "diff", label: isZh ? "代码对比" : "Diff View" },
    ],
    [isZh],
  );

  if (diffEntries.length === 0 && !payloadJson) {
    return null;
  }

  const sourceLabel = formatApprovalKind(item.kind, isZh);

  return (
    <div className="min-w-0 max-w-full space-y-3">
      {diffEntries.length > 0 && (
        <div className="min-w-0 max-w-full space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
              <GitCompareArrows
                aria-hidden="true"
                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{isZh ? "变更前后审阅 (Diff)" : "Proposed Changes (Diff)"}</span>
            </div>
            <ToneSegmentedControl
              size="sm"
              options={modeOptions}
              value={displayMode}
              onChange={setDisplayMode}
              aria-label={isZh ? "变更视图切换" : "Change diff view mode"}
            />
          </div>

          <ToneTransitionPanel
            activeKey={displayMode}
            direction={displayMode === "diff" ? 1 : -1}
            spring="snappy"
          >
            {displayMode === "inline" ? (
              <div className="space-y-2">
                {diffEntries.map((row) => (
                  <ToneInlineReview
                    key={row.field}
                    original={row.before}
                    proposed={row.after}
                    source={{ label: `${sourceLabel} · ${row.field}` }}
                    compact
                    locale={locale}
                  />
                ))}
              </div>
            ) : (
              <Suspense fallback={<ToneSkeleton variant="text" lines={4} />}>
                <LazyToneDiffViewer
                  filename={`${item.kind || "approval"}.diff`}
                  oldCode={beforeText}
                  newCode={afterText}
                  defaultViewMode="unified"
                  locale={locale}
                />
              </Suspense>
            )}
          </ToneTransitionPanel>
        </div>
      )}

      {payloadJson && (
        <div className="min-w-0 max-w-full overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
          <ToneCollapsible
            open={payloadOpen}
            onOpenChange={setPayloadOpen}
            trigger={
              <span className="inline-flex min-w-0 items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                <Code2
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="truncate">
                  {isZh ? "查看完整执行载荷 (Payload JSON)" : "Inspect Raw Payload JSON"}
                </span>
              </span>
            }
          >
            <div className="mt-2 min-w-0 max-w-full overflow-x-auto">
              <ToneCodeBlock
                code={payloadJson}
                language="json"
                title="payload.json"
                maxHeight={240}
                showLineNumbers={false}
                locale={locale}
                className="min-w-0 max-w-full"
              />
            </div>
          </ToneCollapsible>
        </div>
      )}
    </div>
  );
}
