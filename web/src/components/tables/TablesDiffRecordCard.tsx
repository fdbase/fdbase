import { ArrowRight, Check, LocateFixed, Pencil } from "lucide-react";

import { ToneInlineReview } from "@/components/tone/inline-review";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useI18n } from "@/lib/i18n";
import { type AnomalyLevel, hasSourceAnchor } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { CellSource, TableField, TableRecord } from "@/types";

import { TableCellDisplay } from "./table-cells";
import { extractFriendlySourceName, formatCellValue, isFormulaField } from "./table-format";
import { TableFieldEditor } from "./TableFieldEditor";
import type { NormalizedDiffRow } from "./TablesDiffSheet";

export const EMPTY_RECORD_STUB = {
  id: "",
  auto_number: 0,
  data: {},
  data_version: 0,
} as TableRecord;

export function formatCompactValue(
  field: TableField | undefined,
  val: unknown,
  locale: string,
): string {
  if (val === undefined || val === null || val === "") return "—";
  if (field) return formatCellValue(field, val, EMPTY_RECORD_STUB, locale);
  if (Array.isArray(val)) return val.map((v) => String(v ?? "")).join(", ") || "—";
  return typeof val === "object" ? JSON.stringify(val) : String(val);
}

export interface TablesDiffRecordCardProps {
  tableId: string;
  row: NormalizedDiffRow;
  isAccepted: boolean;
  fieldMap: ReadonlyMap<string, TableField>;
  rowOverrides?: Record<string, unknown>;
  editingCellId: string | null;
  onToggleRowAccepted: (rowKey: string, checked: boolean) => void;
  onSetEditingCellId: (id: string | null) => void;
  onUpdateCellOverride: (rowKey: string, fieldKey: string, nextVal: unknown) => void;
  onOpenSourceInspector: (params: {
    rowLabel: string;
    fieldName: string;
    displayValue: string;
    source: CellSource;
    anomalyLevel: AnomalyLevel;
    anomalyReason?: string;
  }) => void;
}

export function TablesDiffRecordCard({
  tableId,
  row,
  isAccepted,
  fieldMap,
  rowOverrides,
  editingCellId,
  onToggleRowAccepted,
  onSetEditingCellId,
  onUpdateCellOverride,
  onOpenSourceInspector,
}: TablesDiffRecordCardProps) {
  const { locale, toneLocale, t } = useI18n();

  const isInsert = row.action === "insert" || row.action === "create";
  const rowHasCritical = row.cells.some((c) => c.anomalyLevel === "critical");
  const rowHasWarning = row.cells.some((c) => c.anomalyLevel === "warning");

  const dataCells = row.cells.filter((cell) => {
    const fld = fieldMap.get(cell.field_key);
    return !fld || !isFormulaField(fld);
  });
  const computedCells = row.cells.filter((cell) => {
    const fld = fieldMap.get(cell.field_key);
    return Boolean(fld && isFormulaField(fld));
  });

  return (
    <div
      className={toneCn(
        "rounded-[var(--tone-radius-md)] border bg-[var(--tone-bg-surface)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
        !isAccepted
          ? "border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)]"
          : rowHasCritical
            ? "border-[var(--tone-danger-border)]"
            : rowHasWarning
              ? "border-[var(--tone-warning-border)]"
              : "border-[var(--tone-border)]",
      )}
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] px-3 py-2">
        <div className="flex items-center gap-2">
          <ToneCheckbox
            size="sm"
            checked={isAccepted}
            onCheckedChange={(checked) => onToggleRowAccepted(row.key, checked)}
            aria-label={`${row.rowLabel} ${isInsert ? t("tables.diff.actionInsert") : t("tables.diff.actionUpdate")}`}
          />
          <span className="tone-tabular text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
            {row.rowLabel}
          </span>
          <ToneBadge tone={isInsert ? "success" : "info"}>
            {isInsert ? t("tables.diff.actionInsert") : t("tables.diff.actionUpdate")}
          </ToneBadge>
        </div>
        {(rowHasCritical || rowHasWarning) && (
          <ToneBadge tone={rowHasCritical ? "destructive" : "warning"}>
            {rowHasCritical ? t("tables.anomalyCriticalFlag") : t("tables.anomalyWarningFlag")}
          </ToneBadge>
        )}
      </div>

      {/* Extracted / Modified Data Fields */}
      <div className="divide-y divide-[var(--tone-border-subtle)] px-3">
        {dataCells.map((cell) => {
          const field = fieldMap.get(cell.field_key);
          const cellUniqueId = `${row.key}:${cell.field_key}`;
          const isEditingThis = editingCellId === cellUniqueId;
          const hasOverride = Boolean(
            rowOverrides && Object.prototype.hasOwnProperty.call(rowOverrides, cell.field_key),
          );
          const effectiveAfter = hasOverride ? rowOverrides![cell.field_key] : cell.after;
          const hasSrc = hasSourceAnchor(cell.source);
          const friendlyDoc = extractFriendlySourceName(cell.source, locale);
          const isCrit = cell.anomalyLevel === "critical";
          const isWarn = cell.anomalyLevel === "warning";

          return (
            <div key={cellUniqueId} className="space-y-1.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                    {field?.name || cell.field_key}
                  </span>
                  {hasOverride && (
                    <ToneBadge tone="neutral">{t("tables.diff.tweakedBadge")}</ToneBadge>
                  )}
                  {cell.isException && (
                    <ToneBadge tone={isCrit ? "destructive" : "warning"}>
                      {isCrit ? t("tables.anomalyCriticalFlag") : t("tables.anomalyWarningFlag")}
                    </ToneBadge>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  {typeof cell.confidence === "number" && (
                    <span
                      className={toneCn(
                        "tone-tabular text-[length:var(--tone-text-xs)]",
                        cell.confidence < 0.75
                          ? "text-[var(--tone-danger-ink)]"
                          : cell.confidence < 0.85
                            ? "text-[var(--tone-warning-ink)]"
                            : "text-[var(--tone-ink-muted)]",
                      )}
                    >
                      {Math.round(cell.confidence * 100)}%
                    </span>
                  )}
                  {hasSrc && cell.source && (
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        onOpenSourceInspector({
                          rowLabel: row.rowLabel,
                          fieldName: field?.name || cell.field_key,
                          displayValue: formatCompactValue(field, effectiveAfter, locale),
                          source: cell.source!,
                          anomalyLevel: cell.anomalyLevel,
                          anomalyReason: cell.reason,
                        })
                      }
                      className="h-6 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                    >
                      <LocateFixed
                        className="h-3 w-3 shrink-0"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="max-w-[140px] truncate">
                        {friendlyDoc}
                        {cell.source.page ? ` · p.${cell.source.page}` : ""}
                      </span>
                    </ToneButton>
                  )}
                  {field && !isFormulaField(field) && field.type !== "auto_number" && (
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="xs"
                      aria-label={
                        isEditingThis ? t("tables.diff.doneTweak") : t("tables.diff.tweakCell")
                      }
                      onClick={() => onSetEditingCellId(isEditingThis ? null : cellUniqueId)}
                      className="h-6 px-1.5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                    >
                      {isEditingThis ? (
                        <Check
                          className="h-3 w-3"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : (
                        <Pencil
                          className="h-3 w-3"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      )}
                    </ToneButton>
                  )}
                </div>
              </div>

              {isEditingThis && field ? (
                <div className="pt-0.5">
                  <TableFieldEditor
                    tableId={tableId}
                    field={field}
                    value={effectiveAfter}
                    size="sm"
                    onChange={(nextVal) => onUpdateCellOverride(row.key, cell.field_key, nextVal)}
                    onEnterSubmit={() => onSetEditingCellId(null)}
                  />
                </div>
              ) : !isInsert &&
                cell.before !== undefined &&
                cell.before !== null &&
                cell.before !== "" ? (
                <ToneInlineReview
                  original={formatCompactValue(field, cell.before, locale)}
                  proposed={formatCompactValue(field, effectiveAfter, locale)}
                  confidence={cell.confidence}
                  source={
                    hasSrc && cell.source
                      ? {
                          label: `${friendlyDoc}${cell.source.page ? ` · p.${cell.source.page}` : ""}`,
                        }
                      : undefined
                  }
                  status={isAccepted ? "accepted" : "reverted"}
                  onAccept={() => onToggleRowAccepted(row.key, true)}
                  onRevert={() => onToggleRowAccepted(row.key, false)}
                  rationale={cell.reason}
                  compact
                  locale={toneLocale}
                />
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-sm)]">
                  <div className="min-w-0 font-medium text-[var(--tone-ink)]">
                    {field ? (
                      <TableCellDisplay
                        field={field}
                        value={effectiveAfter}
                        record={EMPTY_RECORD_STUB}
                        locale={locale}
                        isCritical={isCrit}
                        isWarning={isWarn}
                        wrapLines
                      />
                    ) : (
                      <span className="tone-tabular break-words">
                        {formatCompactValue(undefined, effectiveAfter, locale)}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {cell.reason &&
                (isInsert ||
                  cell.before === undefined ||
                  cell.before === null ||
                  cell.before === "") && (
                  <p
                    className={toneCn(
                      "text-[length:var(--tone-text-caption)]",
                      isCrit ? "text-[var(--tone-danger-ink)]" : "text-[var(--tone-warning-ink)]",
                    )}
                  >
                    {cell.reason}
                  </p>
                )}
            </div>
          );
        })}
      </div>

      {/* Formula Dry-Run Preview Section */}
      {computedCells.length > 0 && (
        <div className="space-y-1.5 rounded-b-[var(--tone-radius-md)] border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2.5">
          <div className="flex items-center gap-1.5">
            <ToneBadge tone="ai">FX</ToneBadge>
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {t("tables.diff.computedSection")}
            </span>
          </div>
          <div className="space-y-1">
            {computedCells.map((cell) => {
              const field = fieldMap.get(cell.field_key)!;
              const isCrit = cell.anomalyLevel === "critical";
              const isWarn = cell.anomalyLevel === "warning";
              return (
                <div
                  key={`${row.key}:fx:${cell.field_key}`}
                  className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--tone-text-xs)]"
                >
                  <span className="text-[var(--tone-ink-muted)]">{field.name}</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!isInsert && cell.before !== undefined && cell.before !== null && (
                      <>
                        <span className="tone-tabular text-[var(--tone-ink-faint)] line-through">
                          {formatCompactValue(field, cell.before, locale)}
                        </span>
                        <ArrowRight
                          className="h-3 w-3 text-[var(--tone-ink-faint)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </>
                    )}
                    <TableCellDisplay
                      field={field}
                      value={cell.after}
                      record={EMPTY_RECORD_STUB}
                      locale={locale}
                      isCritical={isCrit}
                      isWarning={isWarn}
                      compact
                    />
                    {cell.reason && (
                      <span
                        className={
                          isCrit
                            ? "text-[var(--tone-danger-ink)]"
                            : "text-[var(--tone-warning-ink)]"
                        }
                      >
                        ({cell.reason})
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
