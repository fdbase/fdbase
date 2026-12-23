import { Code2, GitCompareArrows } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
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
    <div className="min-w-0 max-w-full space-y-3">
      {diffEntries.length > 0 && (
        <div className="min-w-0 max-w-full space-y-1.5">
          <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
            <GitCompareArrows
              aria-hidden="true"
              className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{isZh ? "变更前后对比 (Diff)" : "Change Diff (Before → After)"}</span>
          </div>
          <ToneTable
            bordered={false}
            density="compact"
            wrapperClassName="min-w-0 max-w-full overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
            className="min-w-[340px] sm:min-w-0"
          >
            <ToneTableHeader>
              <ToneTableRow className="hover:bg-transparent">
                <ToneTableHead>{isZh ? "字段" : "Field"}</ToneTableHead>
                <ToneTableHead>{isZh ? "变更前" : "Before"}</ToneTableHead>
                <ToneTableHead>{isZh ? "变更后" : "After"}</ToneTableHead>
              </ToneTableRow>
            </ToneTableHeader>
            <ToneTableBody>
              {diffEntries.map((row) => (
                <ToneTableRow key={row.field}>
                  <ToneTableCell className="align-top font-medium text-[var(--tone-ink-secondary)]">
                    {row.field}
                  </ToneTableCell>
                  <ToneTableCell className="bg-[var(--tone-danger-soft)]/45 align-top font-mono text-[length:var(--tone-text-xs)] break-all text-[var(--tone-danger-ink)]">
                    {row.before}
                  </ToneTableCell>
                  <ToneTableCell className="bg-[var(--tone-success-soft)]/45 align-top font-mono text-[length:var(--tone-text-xs)] break-all text-[var(--tone-success-ink)]">
                    {row.after}
                  </ToneTableCell>
                </ToneTableRow>
              ))}
            </ToneTableBody>
          </ToneTable>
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
                locale={isZh ? "zh" : "en"}
                className="min-w-0 max-w-full"
              />
            </div>
          </ToneCollapsible>
        </div>
      )}
    </div>
  );
}
