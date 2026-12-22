import { Code2, GitCompareArrows } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import type { EnrichedApprovalItem } from "@/lib/api-gov-ops";

import { extractApprovalDiffEntries } from "./approval-utils";

export function ApprovalDiffViewer({ item, isZh }: { item: EnrichedApprovalItem; isZh: boolean }) {
  const [payloadOpen, setPayloadOpen] = useState(false);

  const diffEntries = useMemo(() => extractApprovalDiffEntries(item, isZh), [isZh, item]);

  const payloadJson = useMemo(() => {
    if (!item.payload || Object.keys(item.payload).length === 0) return "";
    try {
      return JSON.stringify(item.payload, null, 2);
    } catch {
      return "";
    }
  }, [item.payload]);

  if (diffEntries.length === 0 && !payloadJson) {
    return null;
  }

  return (
    <div className="space-y-3">
      {diffEntries.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
            <GitCompareArrows
              aria-hidden="true"
              className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{isZh ? "变更前后对比 (Diff)" : "Change Diff (Before → After)"}</span>
          </div>
          <div className="overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
            <table className="w-full min-w-0 border-collapse text-left text-[length:var(--tone-text-sm)]">
              <thead>
                <tr className="border-b border-[var(--tone-border)] text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  <th className="px-3 py-1.5 font-medium">{isZh ? "字段" : "Field"}</th>
                  <th className="px-3 py-1.5 font-medium">{isZh ? "变更前" : "Before"}</th>
                  <th className="px-3 py-1.5 font-medium">{isZh ? "变更后" : "After"}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--tone-border-subtle)]">
                {diffEntries.map((row) => (
                  <tr key={row.field}>
                    <td className="px-3 py-2 align-top font-medium text-[var(--tone-ink-secondary)]">
                      {row.field}
                    </td>
                    <td className="px-3 py-2 align-top font-mono text-[length:var(--tone-text-xs)] break-all text-[var(--tone-danger-ink)] bg-[var(--tone-danger-soft)]/45">
                      {row.before}
                    </td>
                    <td className="px-3 py-2 align-top font-mono text-[length:var(--tone-text-xs)] break-all text-[var(--tone-success-ink)] bg-[var(--tone-success-soft)]/45">
                      {row.after}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {payloadJson && (
        <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2">
          <ToneCollapsible
            open={payloadOpen}
            onOpenChange={setPayloadOpen}
            trigger={
              <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                <Code2
                  aria-hidden="true"
                  className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span>{isZh ? "查看完整执行载荷 (Payload JSON)" : "Inspect Raw Payload JSON"}</span>
              </span>
            }
          >
            <div className="relative mt-2">
              <div className="absolute top-2 right-2">
                <ToneCopyButton value={payloadJson} size="xs" />
              </div>
              <pre className="tone-scrollbar max-h-60 overflow-auto rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] p-3 pr-10 font-mono text-[length:var(--tone-text-xs)] leading-relaxed text-[var(--tone-ink-secondary)]">
                {payloadJson}
              </pre>
            </div>
          </ToneCollapsible>
        </div>
      )}
    </div>
  );
}
