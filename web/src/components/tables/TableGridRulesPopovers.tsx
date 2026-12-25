import { Layers, Paintbrush, Plus, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { TonePopover } from "@/components/ui/popover";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import {
  type ConditionalFormatRule,
  type ConditionalFormatTone,
  type FilterOperator,
  filterOpNeedsValue,
  getFilterOperatorsForField,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableField } from "@/types";
import { isFormulaField } from "./table-format";

interface GroupByPopoverProps {
  fields: ReadonlyArray<TableField>;
  groupBy?: string;
  onChangeGroupBy: (fieldKey: string | undefined) => void;
}

export function GroupByPopover({ fields, groupBy, onChangeGroupBy }: GroupByPopoverProps) {
  const { toneLocale, t } = useI18n();
  const [open, setOpen] = useState(false);

  const groupableOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const candidates = fields.filter(
      (f) => !isFormulaField(f) && f.type !== "auto_number" && f.type !== "attachment",
    );
    return [
      { value: "__none__", label: t("tables.groupBy.none") },
      ...candidates.map((f) => ({ value: f.field_key, label: f.name })),
    ];
  }, [fields, t]);

  const activeField = useMemo(
    () => (groupBy ? fields.find((f) => f.field_key === groupBy) : undefined),
    [fields, groupBy],
  );

  return (
    <TonePopover
      open={open}
      onOpenChange={setOpen}
      locale={toneLocale}
      align="start"
      title={t("tables.groupBy.title")}
      showClose
      className="w-72 max-w-[calc(100vw-1.5rem)]"
      trigger={
        <ToneButton
          variant={activeField ? "secondary" : "ghost"}
          size="sm"
          className={toneCn(
            "tone-touch-target h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]",
            activeField && "border-[var(--tone-border-strong)] text-[var(--tone-ink)]",
          )}
        >
          <Layers className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          <span>{t("tables.groupBy.btn")}</span>
          {activeField && (
            <ToneBadge tone="neutral" className="max-w-[96px] truncate px-1.5">
              {activeField.name}
            </ToneBadge>
          )}
        </ToneButton>
      }
    >
      <div className="space-y-3">
        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {t("tables.groupBy.desc")}
        </p>
        <ToneSelect
          size="sm"
          locale={toneLocale}
          value={groupBy ?? "__none__"}
          options={groupableOptions}
          aria-label={t("tables.groupBy.title")}
          onValueChange={(val) => {
            onChangeGroupBy(val === "__none__" ? undefined : val);
            setOpen(false);
          }}
        />
        {activeField && (
          <div className="flex justify-end">
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => {
                onChangeGroupBy(undefined);
                setOpen(false);
              }}
            >
              <X className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.groupBy.clear")}
            </ToneButton>
          </div>
        )}
      </div>
    </TonePopover>
  );
}

interface ConditionalFormatPopoverProps {
  fields: ReadonlyArray<TableField>;
  rules: ReadonlyArray<ConditionalFormatRule>;
  onChangeRules: (next: ConditionalFormatRule[]) => void;
}

export function ConditionalFormatPopover({
  fields,
  rules,
  onChangeRules,
}: ConditionalFormatPopoverProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const [open, setOpen] = useState(false);

  const fieldMap = useMemo(() => {
    const map = new Map<string, TableField>();
    for (const f of fields) map.set(f.field_key, f);
    return map;
  }, [fields]);

  const fieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => fields.map((f) => ({ value: f.field_key, label: f.name })),
    [fields],
  );

  const toneOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "danger", label: t("tables.condFormat.tone.danger") },
      { value: "warning", label: t("tables.condFormat.tone.warning") },
      { value: "success", label: t("tables.condFormat.tone.success") },
      { value: "info", label: t("tables.condFormat.tone.info") },
      { value: "accent", label: t("tables.condFormat.tone.accent") },
    ],
    [t],
  );

  const scopeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "cell", label: t("tables.condFormat.scope.cell") },
      { value: "row", label: t("tables.condFormat.scope.row") },
    ],
    [t],
  );

  function addRule() {
    const first = fields[0];
    if (!first) return;
    const ops = getFilterOperatorsForField(first);
    onChangeRules([
      ...rules,
      {
        id: `cf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        field: first.field_key,
        op: ops[0] ?? "eq",
        value: "",
        scope: "cell",
        tone: "warning",
      },
    ]);
  }

  function updateRule(id: string, patch: Partial<ConditionalFormatRule>) {
    onChangeRules(
      rules.map((r) => {
        if (r.id !== id) return r;
        const next = { ...r, ...patch };
        if (patch.field && patch.field !== r.field) {
          const target = fieldMap.get(patch.field);
          if (target) {
            const ops = getFilterOperatorsForField(target);
            if (!ops.includes(next.op)) next.op = ops[0] ?? "eq";
          }
        }
        return next;
      }),
    );
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={setOpen}
      locale={toneLocale}
      align="start"
      title={t("tables.condFormat.title")}
      showClose
      className="w-[min(560px,calc(100vw-24px))]"
      trigger={
        <ToneButton
          variant={rules.length > 0 ? "secondary" : "ghost"}
          size="sm"
          className={toneCn(
            "tone-touch-target h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]",
            rules.length > 0 && "border-[var(--tone-border-strong)] text-[var(--tone-ink)]",
          )}
        >
          <Paintbrush className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          <span>{t("tables.condFormat.btn")}</span>
          {rules.length > 0 && (
            <ToneBadge tone="neutral" className="tone-tabular px-1.5">
              {rules.length}
            </ToneBadge>
          )}
        </ToneButton>
      }
    >
      <div className="space-y-2.5">
        {rules.length === 0 ? (
          <p className="py-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("tables.condFormat.empty")}
          </p>
        ) : (
          <div className="tone-scrollbar max-h-64 space-y-2 overflow-y-auto pr-0.5">
            {rules.map((rule) => {
              const field = fieldMap.get(rule.field) ?? fields[0];
              const ops = field ? getFilterOperatorsForField(field) : (["eq"] as FilterOperator[]);
              const needsVal = filterOpNeedsValue(rule.op);

              return (
                <div
                  key={rule.id}
                  className="space-y-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/50 p-2"
                >
                  <div className="grid grid-cols-1 items-center gap-1.5 sm:grid-cols-[1fr_104px_1fr_auto]">
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={rule.field}
                      options={fieldOptions}
                      onValueChange={(val) => updateRule(rule.id, { field: val })}
                    />
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={rule.op}
                      options={ops.map((o) => ({
                        value: o,
                        label: td(`tables.ext.filterOp.${o}` as Parameters<typeof td>[0]),
                      }))}
                      onValueChange={(val) => updateRule(rule.id, { op: val as FilterOperator })}
                    />
                    {needsVal ? (
                      <ToneInput
                        size="sm"
                        value={rule.value}
                        onChange={(e) => updateRule(rule.id, { value: e.target.value })}
                        placeholder={td("tables.ext.filterValuePlaceholder")}
                      />
                    ) : (
                      <span className="px-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                        —
                      </span>
                    )}
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("common.delete")}
                      onClick={() => onChangeRules(rules.filter((item) => item.id !== rule.id))}
                    >
                      <Trash2
                        className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5">
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={rule.scope}
                      options={scopeOptions}
                      onValueChange={(val) =>
                        updateRule(rule.id, { scope: val === "row" ? "row" : "cell" })
                      }
                    />
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={rule.tone}
                      options={toneOptions}
                      onValueChange={(val) =>
                        updateRule(rule.id, { tone: val as ConditionalFormatTone })
                      }
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="flex items-center justify-between border-t border-[var(--tone-border-subtle)] pt-2">
          <ToneButton variant="ghost" size="xs" onClick={addRule} disabled={fields.length === 0}>
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("tables.condFormat.addRule")}
          </ToneButton>
          {rules.length > 0 && (
            <ToneButton variant="ghost" size="xs" onClick={() => onChangeRules([])}>
              {t("tables.condFormat.clearAll")}
            </ToneButton>
          )}
        </div>
      </div>
    </TonePopover>
  );
}
