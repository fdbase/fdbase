import { ToneBadge } from "@/components/ui/badge";
import type { TableWashPlan } from "@/lib/api-kb-living";
import { useI18n } from "@/lib/i18n";
import { formatCellValue, resolveFieldTypeKey } from "./wash-format";

export interface WashTablePlanPreviewProps {
  tablePlan: TableWashPlan;
}

export function WashTablePlanPreview({ tablePlan }: WashTablePlanPreviewProps) {
  const { t } = useI18n();
  const sampleBefore = tablePlan.sample_before?.slice(0, 5) ?? [];
  const sampleAfter = tablePlan.sample_after?.slice(0, 5) ?? [];

  return (
    <div data-slot="wash-table-plan" className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
        <ToneBadge tone="neutral" size="sm" className="tone-tabular">
          {t("kbLiving.wash.rowsEstimate", { count: tablePlan.total_rows_estimate })}
        </ToneBadge>
        {tablePlan.skip_rows.length > 0 && (
          <ToneBadge tone="info" size="sm">
            {t("kbLiving.wash.skippedRowsHint", {
              rows: tablePlan.skip_rows.map((r) => r + 1).join(", "),
            })}
          </ToneBadge>
        )}
        {(tablePlan.dropped_summary_rows ?? 0) > 0 && (
          <ToneBadge tone="info" size="sm">
            {t("kbLiving.wash.summaryExcludedHint")}
          </ToneBadge>
        )}
      </div>

      {/* Columns & inferred types */}
      <div className="space-y-1.5">
        <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
          {t("kbLiving.wash.columnsTitle", { count: tablePlan.columns.length })}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {tablePlan.columns.map((col) => (
            <div
              key={col.key}
              className="inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-1 text-[length:var(--tone-text-xs)]"
            >
              <span className="font-medium text-[var(--tone-ink)]">{col.name}</span>
              <ToneBadge tone="neutral" size="sm">
                {t(resolveFieldTypeKey(col.field_type))}
              </ToneBadge>
            </div>
          ))}
        </div>
      </div>

      {/* Before vs After 5-row comparison */}
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="min-w-0 space-y-1.5">
          <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
            {t("kbLiving.wash.previewBefore")}
          </div>
          <div className="overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
            <table className="w-full border-collapse text-left text-[length:var(--tone-text-xs)]">
              <tbody>
                {sampleBefore.map((row, rowIdx) => (
                  <tr
                    key={rowIdx}
                    className="border-b border-[var(--tone-border-subtle)] last:border-b-0"
                  >
                    <td className="tone-tabular w-8 bg-[var(--tone-bg-surface)] px-2 py-1.5 text-[var(--tone-ink-faint)]">
                      {rowIdx + 1}
                    </td>
                    {row.map((cell, cellIdx) => (
                      <td
                        key={cellIdx}
                        className="max-w-[140px] truncate px-2 py-1.5 text-[var(--tone-ink-secondary)]"
                      >
                        {cell || "—"}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="min-w-0 space-y-1.5" data-slot="wash-table-after">
          <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
            {t("kbLiving.wash.previewAfter")}
          </div>
          <div className="overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
            <table className="w-full border-collapse text-left text-[length:var(--tone-text-xs)]">
              <thead>
                <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                  {tablePlan.columns.map((col) => (
                    <th
                      key={col.key}
                      className="whitespace-nowrap px-2.5 py-1.5 font-semibold text-[var(--tone-ink)]"
                    >
                      {col.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sampleAfter.map((row, rowIdx) => (
                  <tr
                    key={rowIdx}
                    className="border-b border-[var(--tone-border-subtle)] last:border-b-0"
                  >
                    {tablePlan.columns.map((col) => (
                      <td
                        key={col.key}
                        className="tone-tabular max-w-[140px] truncate px-2.5 py-1.5 text-[var(--tone-ink)]"
                      >
                        {formatCellValue(row[col.key] ?? row[col.name])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
