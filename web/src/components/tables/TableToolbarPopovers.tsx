import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Calendar,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Columns3,
  DollarSign,
  Eye,
  EyeOff,
  Filter,
  Hash,
  Link2,
  List,
  ListChecks,
  Mail,
  Percent,
  Plus,
  Rows3,
  Search,
  SlidersHorizontal,
  Trash2,
  Type,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { TonePopover } from "@/components/ui/popover";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSwitch } from "@/components/ui/switch";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import {
  type FilterOperator,
  type KanbanViewConfig,
  type TableFilterRule,
  type TableRowDensity,
  type TableSortRule,
  deriveIdentifierFromName,
  filterOpNeedsValue,
  getFilterOperatorsForField,
  shouldIgnoreEnterForIME,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableField, TableFieldType } from "@/types";
import {
  isFormulaField,
  isMultiSelectField,
  isNumericFieldType,
  isSingleSelectField,
  localizeBilingualLabel,
  normalizeSelectChoices,
} from "./table-format";

interface FilterBuilderPopoverProps {
  fields: ReadonlyArray<TableField>;
  filters: ReadonlyArray<TableFilterRule>;
  conjunction: "and" | "or";
  onChangeFilters: (next: TableFilterRule[]) => void;
  onChangeConjunction: (next: "and" | "or") => void;
}

export function FilterBuilderPopover({
  fields,
  filters,
  conjunction,
  onChangeFilters,
  onChangeConjunction,
}: FilterBuilderPopoverProps) {
  const { locale, toneLocale } = useI18n();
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

  const activeCount = useMemo(
    () =>
      filters.filter((r) => r.field && (!filterOpNeedsValue(r.op) || r.value.trim().length > 0))
        .length,
    [filters],
  );

  function addRule() {
    const firstField = fields[0];
    if (!firstField) return;
    const ops = getFilterOperatorsForField(firstField);
    onChangeFilters([
      ...filters,
      {
        id: `flt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        field: firstField.field_key,
        op: ops[0] ?? "contains",
        value: firstField.type === "checkbox" ? "true" : "",
      },
    ]);
  }

  function updateRule(id: string, patch: Partial<TableFilterRule>) {
    onChangeFilters(
      filters.map((rule) => {
        if (rule.id !== id) return rule;
        const next = { ...rule, ...patch };
        if (patch.field && patch.field !== rule.field) {
          const target = fieldMap.get(patch.field);
          if (target) {
            const allowedOps = getFilterOperatorsForField(target);
            if (!allowedOps.includes(next.op)) {
              next.op = allowedOps[0] ?? "contains";
            }
            next.value = target.type === "checkbox" ? "true" : "";
          }
        }
        return next;
      }),
    );
  }

  function removeRule(id: string) {
    onChangeFilters(filters.filter((r) => r.id !== id));
  }

  function opLabel(op: FilterOperator): string {
    return td(`tables.ext.filterOp.${op}` as Parameters<typeof td>[0]);
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={setOpen}
      locale={toneLocale}
      align="start"
      title={td("tables.ext.filterTitle")}
      showClose
      className="w-[min(520px,calc(100vw-24px))]"
      trigger={
        <ToneButton
          variant={activeCount > 0 ? "secondary" : "ghost"}
          size="sm"
          className={toneCn(
            "h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]",
            activeCount > 0 && "border-[var(--tone-border-strong)] text-[var(--tone-ink)]",
          )}
        >
          <Filter className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          <span>{td("tables.ext.filterBtn")}</span>
          {activeCount > 0 && (
            <ToneBadge tone="neutral" className="tone-tabular px-1.5">
              {activeCount}
            </ToneBadge>
          )}
        </ToneButton>
      }
    >
      <div className="space-y-2.5">
        {filters.length > 1 && (
          <div className="flex items-center gap-2 text-[length:var(--tone-text-xs)]">
            <ToneSelect
              size="sm"
              locale={toneLocale}
              value={conjunction}
              options={[
                { value: "and", label: td("tables.ext.filterMatchAll") },
                { value: "or", label: td("tables.ext.filterMatchAny") },
              ]}
              onValueChange={(v) => onChangeConjunction(v === "or" ? "or" : "and")}
            />
          </div>
        )}

        {filters.length === 0 ? (
          <p className="py-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {td("tables.ext.filterEmpty")}
          </p>
        ) : (
          <div className="tone-scrollbar max-h-64 space-y-2 overflow-y-auto pr-0.5">
            {filters.map((rule) => {
              const field = fieldMap.get(rule.field) ?? fields[0];
              const ops = field
                ? getFilterOperatorsForField(field)
                : (["contains"] as FilterOperator[]);
              const needsVal = filterOpNeedsValue(rule.op);
              const choices =
                field && (isSingleSelectField(field) || isMultiSelectField(field))
                  ? normalizeSelectChoices(field)
                  : [];

              return (
                <div
                  key={rule.id}
                  className="grid grid-cols-[minmax(110px,1fr)_minmax(96px,0.85fr)_minmax(120px,1.15fr)_auto] items-center gap-1.5"
                >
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
                    options={ops.map((o) => ({ value: o, label: opLabel(o) }))}
                    onValueChange={(val) => updateRule(rule.id, { op: val as FilterOperator })}
                  />
                  {!needsVal ? (
                    <span className="px-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                      —
                    </span>
                  ) : field?.type === "checkbox" ? (
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={rule.value || "true"}
                      options={[
                        { value: "true", label: "✓" },
                        { value: "false", label: "—" },
                      ]}
                      onValueChange={(val) => updateRule(rule.id, { value: val })}
                    />
                  ) : choices.length > 0 ? (
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={rule.value}
                      options={choices.map((c) => ({
                        value: c.value,
                        label: localizeBilingualLabel(c.label, locale),
                      }))}
                      onValueChange={(val) => updateRule(rule.id, { value: val })}
                    />
                  ) : (
                    <ToneInput
                      size="sm"
                      type={field?.type === "date" ? "date" : "text"}
                      inputMode={field && isNumericFieldType(field) ? "decimal" : undefined}
                      value={rule.value}
                      onChange={(e) => updateRule(rule.id, { value: e.target.value })}
                      placeholder={td("tables.ext.filterValuePlaceholder")}
                    />
                  )}
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    aria-label={td("tables.ext.filterClearAll")}
                    onClick={() => removeRule(rule.id)}
                    className="h-7 w-7 text-[var(--tone-ink-muted)] hover:text-[var(--tone-danger-ink)]"
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </div>
              );
            })}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2">
          <ToneButton variant="ghost" size="xs" disabled={fields.length === 0} onClick={addRule}>
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {td("tables.ext.filterAddRule")}
          </ToneButton>
          {filters.length > 0 && (
            <ToneButton
              variant="ghost"
              size="xs"
              className="text-[var(--tone-ink-muted)]"
              onClick={() => onChangeFilters([])}
            >
              {td("tables.ext.filterClearAll")}
            </ToneButton>
          )}
        </div>
      </div>
    </TonePopover>
  );
}

interface SortBuilderPopoverProps {
  fields: ReadonlyArray<TableField>;
  sorts: ReadonlyArray<TableSortRule>;
  onChangeSorts: (next: TableSortRule[]) => void;
}

export function SortBuilderPopover({ fields, sorts, onChangeSorts }: SortBuilderPopoverProps) {
  const { toneLocale } = useI18n();
  const td = useDataT();
  const [open, setOpen] = useState(false);

  const fieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => fields.map((f) => ({ value: f.field_key, label: f.name })),
    [fields],
  );

  function addSort() {
    const unused = fields.find((f) => !sorts.some((s) => s.field === f.field_key)) ?? fields[0];
    if (!unused) return;
    onChangeSorts([...sorts, { field: unused.field_key, dir: "asc" }]);
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={setOpen}
      locale={toneLocale}
      align="start"
      title={td("tables.ext.sortTitle")}
      showClose
      className="w-80"
      trigger={
        <ToneButton
          variant={sorts.length > 0 ? "secondary" : "ghost"}
          size="sm"
          className={toneCn(
            "h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]",
            sorts.length > 0 && "border-[var(--tone-border-strong)] text-[var(--tone-ink)]",
          )}
        >
          <ArrowUpDown className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          <span>{td("tables.ext.sortBtn")}</span>
          {sorts.length > 0 && (
            <ToneBadge tone="neutral" className="tone-tabular px-1.5">
              {sorts.length}
            </ToneBadge>
          )}
        </ToneButton>
      }
    >
      <div className="space-y-2.5">
        {sorts.length === 0 ? (
          <p className="py-1.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {td("tables.ext.sortEmpty")}
          </p>
        ) : (
          <div className="space-y-2">
            {sorts.map((rule, idx) => (
              <div key={`${rule.field}-${idx}`} className="flex items-center gap-1.5">
                <div className="min-w-0 flex-1">
                  <ToneSelect
                    size="sm"
                    locale={toneLocale}
                    value={rule.field}
                    options={fieldOptions}
                    onValueChange={(val) =>
                      onChangeSorts(sorts.map((s, i) => (i === idx ? { ...s, field: val } : s)))
                    }
                  />
                </div>
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() =>
                    onChangeSorts(
                      sorts.map((s, i) =>
                        i === idx ? { ...s, dir: s.dir === "asc" ? "desc" : "asc" } : s,
                      ),
                    )
                  }
                  className="h-8 shrink-0 gap-1"
                >
                  {rule.dir === "asc" ? (
                    <ArrowUp
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ) : (
                    <ArrowDown
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                  <span>
                    {rule.dir === "asc" ? td("tables.ext.sortAsc") : td("tables.ext.sortDesc")}
                  </span>
                </ToneButton>
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  aria-label={td("tables.ext.clearSort")}
                  onClick={() => onChangeSorts(sorts.filter((_, i) => i !== idx))}
                  className="h-7 w-7 shrink-0 text-[var(--tone-ink-muted)]"
                >
                  <Trash2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2">
          <ToneButton
            variant="ghost"
            size="xs"
            disabled={fields.length === 0 || sorts.length >= 3}
            onClick={addSort}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {td("tables.ext.sortAddRule")}
          </ToneButton>
          {sorts.length > 0 && (
            <ToneButton
              variant="ghost"
              size="xs"
              className="text-[var(--tone-ink-muted)]"
              onClick={() => onChangeSorts([])}
            >
              {td("tables.ext.clearSort")}
            </ToneButton>
          )}
        </div>
      </div>
    </TonePopover>
  );
}

interface FieldsVisibilityPopoverProps {
  orderedFields: ReadonlyArray<TableField>;
  hiddenFields: ReadonlyArray<string>;
  freezePrimary: boolean;
  onChangeHiddenFields: (next: string[]) => void;
  onMoveField: (fieldKey: string, delta: -1 | 1) => void;
  onChangeFreezePrimary: (next: boolean) => void;
}

export function FieldsVisibilityPopover({
  orderedFields,
  hiddenFields,
  freezePrimary,
  onChangeHiddenFields,
  onMoveField,
  onChangeFreezePrimary,
}: FieldsVisibilityPopoverProps) {
  const { toneLocale } = useI18n();
  const td = useDataT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const hiddenSet = useMemo(() => new Set(hiddenFields), [hiddenFields]);
  const hiddenCount = hiddenFields.filter((k) =>
    orderedFields.some((f) => f.field_key === k),
  ).length;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return orderedFields;
    return orderedFields.filter(
      (f) => f.name.toLowerCase().includes(q) || f.field_key.toLowerCase().includes(q),
    );
  }, [orderedFields, query]);

  function toggleField(fieldKey: string, visible: boolean) {
    const next = new Set(hiddenSet);
    if (visible) next.delete(fieldKey);
    else {
      // Always keep at least 1 visible column
      if (orderedFields.length - next.size <= 1) return;
      next.add(fieldKey);
    }
    onChangeHiddenFields(Array.from(next));
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
      locale={toneLocale}
      align="start"
      title={td("tables.ext.fieldsTitle")}
      showClose
      className="w-72"
      trigger={
        <ToneButton
          variant={hiddenCount > 0 ? "secondary" : "ghost"}
          size="sm"
          className={toneCn(
            "h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]",
            hiddenCount > 0 && "border-[var(--tone-border-strong)] text-[var(--tone-ink)]",
          )}
        >
          {hiddenCount > 0 ? (
            <EyeOff className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ) : (
            <Eye className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          )}
          <span>{td("tables.ext.fieldsBtn")}</span>
          {hiddenCount > 0 && (
            <ToneBadge tone="neutral" className="tone-tabular px-1.5">
              -{hiddenCount}
            </ToneBadge>
          )}
        </ToneButton>
      }
    >
      <div className="space-y-2.5">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--tone-ink-muted)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <ToneInput
            size="sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={td("tables.ext.fieldsSearchPlaceholder")}
            className="pl-8"
          />
        </div>

        <div className="tone-scrollbar max-h-60 space-y-0.5 overflow-y-auto">
          {filtered.map((field, idx) => {
            const isVisible = !hiddenSet.has(field.field_key);
            return (
              <div
                key={field.id}
                className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] px-1.5 py-1 hover:bg-[var(--tone-bg-hover)]"
              >
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                  <ToneCheckbox
                    size="sm"
                    checked={isVisible}
                    onCheckedChange={(checked) => toggleField(field.field_key, checked)}
                  />
                  <span className="truncate">{field.name}</span>
                </label>
                {!query.trim() && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      disabled={idx === 0}
                      aria-label={td("tables.ext.moveFieldUp")}
                      onClick={() => onMoveField(field.field_key, -1)}
                      className="tone-focus inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-subtle)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:text-[var(--tone-ink-disabled)]"
                    >
                      <ChevronUp
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </button>
                    <button
                      type="button"
                      disabled={idx === orderedFields.length - 1}
                      aria-label={td("tables.ext.moveFieldDown")}
                      onClick={() => onMoveField(field.field_key, 1)}
                      className="tone-focus inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-subtle)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:text-[var(--tone-ink-disabled)]"
                    >
                      <ChevronDown
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-2">
          <div className="flex items-center justify-between text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
            <span>{td("tables.ext.freezePrimaryCol")}</span>
            <ToneSwitch
              checked={freezePrimary}
              onCheckedChange={onChangeFreezePrimary}
              aria-label={td("tables.ext.freezePrimaryCol")}
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <ToneButton
              variant="ghost"
              size="xs"
              disabled={hiddenCount === 0}
              onClick={() => onChangeHiddenFields([])}
            >
              {td("tables.ext.fieldsShowAll")}
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="xs"
              disabled={orderedFields.length <= 1}
              onClick={() => onChangeHiddenFields(orderedFields.slice(1).map((f) => f.field_key))}
            >
              {td("tables.ext.fieldsHideAll")}
            </ToneButton>
          </div>
        </div>
      </div>
    </TonePopover>
  );
}

interface DensityPopoverProps {
  density: TableRowDensity;
  onChangeDensity: (next: TableRowDensity) => void;
}

export function DensityPopover({ density, onChangeDensity }: DensityPopoverProps) {
  const { toneLocale } = useI18n();
  const td = useDataT();
  const [open, setOpen] = useState(false);

  const options: Array<{ value: TableRowDensity; label: string }> = [
    { value: "compact", label: td("tables.ext.densityCompact") },
    { value: "default", label: td("tables.ext.densityDefault") },
    { value: "spacious", label: td("tables.ext.densitySpacious") },
  ];

  return (
    <TonePopover
      open={open}
      onOpenChange={setOpen}
      locale={toneLocale}
      align="start"
      ariaLabel={td("tables.ext.densityBtn")}
      className="w-40 p-1.5"
      trigger={
        <ToneButton
          variant={density !== "default" ? "secondary" : "ghost"}
          size="sm"
          className="h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]"
        >
          <Rows3 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          <span className="hidden md:inline">{td("tables.ext.densityBtn")}</span>
        </ToneButton>
      }
    >
      <div className="space-y-0.5">
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => {
              onChangeDensity(opt.value);
              setOpen(false);
            }}
            className={toneCn(
              "tone-focus flex w-full cursor-pointer items-center justify-between rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-left text-[length:var(--tone-text-xs)] hover:bg-[var(--tone-bg-hover)]",
              density === opt.value
                ? "bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                : "text-[var(--tone-ink-secondary)]",
            )}
          >
            <span>{opt.label}</span>
            {density === opt.value && (
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--tone-ink)]" />
            )}
          </button>
        ))}
      </div>
    </TonePopover>
  );
}

interface KanbanConfigPopoverProps {
  fields: ReadonlyArray<TableField>;
  kanbanConfig: KanbanViewConfig;
  activeGroupFieldKey?: string;
  onChangeKanbanConfig: (patch: Partial<KanbanViewConfig>) => void;
}

export function KanbanConfigPopover({
  fields,
  kanbanConfig,
  activeGroupFieldKey,
  onChangeKanbanConfig,
}: KanbanConfigPopoverProps) {
  const { toneLocale } = useI18n();
  const td = useDataT();
  const [open, setOpen] = useState(false);

  const numericFields = useMemo(
    () =>
      fields.filter((f) => isNumericFieldType(f) || f.type === "formula" || f.type === "rollup"),
    [fields],
  );

  const nonGroupFields = useMemo(
    () => fields.filter((f) => f.field_key !== activeGroupFieldKey),
    [activeGroupFieldKey, fields],
  );

  const effectiveCardFields = useMemo(() => {
    if (kanbanConfig.card_fields && kanbanConfig.card_fields.length > 0) {
      return new Set(kanbanConfig.card_fields);
    }
    const defaultTitle =
      kanbanConfig.title_field ??
      nonGroupFields.find((f) => !isFormulaField(f))?.field_key ??
      nonGroupFields[0]?.field_key;
    return new Set(
      nonGroupFields
        .filter((f) => f.field_key !== defaultTitle)
        .slice(0, 4)
        .map((f) => f.field_key),
    );
  }, [kanbanConfig.card_fields, kanbanConfig.title_field, nonGroupFields]);

  function toggleCardField(fieldKey: string, checked: boolean) {
    const next = new Set(effectiveCardFields);
    if (checked) next.add(fieldKey);
    else next.delete(fieldKey);
    onChangeKanbanConfig({ card_fields: Array.from(next) });
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={setOpen}
      locale={toneLocale}
      align="start"
      title={td("tables.ext.kanbanCardFieldsTitle")}
      showClose
      className="w-72"
      trigger={
        <ToneButton
          variant="ghost"
          size="sm"
          className="h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]"
        >
          <SlidersHorizontal
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <span>{td("tables.ext.kanbanCardFields")}</span>
        </ToneButton>
      }
    >
      <div className="space-y-3">
        <div className="space-y-1.5">
          <ToneLabel>{td("tables.ext.kanbanTitleField")}</ToneLabel>
          <ToneSelect
            size="sm"
            locale={toneLocale}
            value={kanbanConfig.title_field ?? "__auto__"}
            options={[
              { value: "__auto__", label: "Auto" },
              ...nonGroupFields.map((f) => ({ value: f.field_key, label: f.name })),
            ]}
            onValueChange={(val) =>
              onChangeKanbanConfig({ title_field: val === "__auto__" ? undefined : val })
            }
          />
        </div>

        <div className="space-y-1.5">
          <ToneLabel>{td("tables.ext.kanbanSummaryField")}</ToneLabel>
          <div className="grid grid-cols-[1fr_auto] gap-1.5">
            <ToneSelect
              size="sm"
              locale={toneLocale}
              value={kanbanConfig.summary_field ?? "__auto__"}
              options={[
                { value: "__auto__", label: "Auto" },
                { value: "__none__", label: td("tables.ext.kanbanSummaryNone") },
                ...numericFields.map((f) => ({ value: f.field_key, label: f.name })),
              ]}
              onValueChange={(val) =>
                onChangeKanbanConfig({
                  summary_field: val === "__auto__" ? undefined : val,
                  summary_fn: val === "__none__" ? "none" : (kanbanConfig.summary_fn ?? "sum"),
                })
              }
            />
            {kanbanConfig.summary_field !== "__none__" && (
              <ToneSelect
                size="sm"
                locale={toneLocale}
                value={kanbanConfig.summary_fn ?? "sum"}
                options={[
                  { value: "sum", label: td("tables.ext.summarySum") },
                  { value: "avg", label: td("tables.ext.summaryAvg") },
                ]}
                onValueChange={(val) =>
                  onChangeKanbanConfig({ summary_fn: val === "avg" ? "avg" : "sum" })
                }
              />
            )}
          </div>
        </div>

        <div className="space-y-1.5 border-t border-[var(--tone-border-subtle)] pt-2">
          <div className="flex items-center justify-between text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
            <span>{td("tables.ext.kanbanHideEmpty")}</span>
            <ToneSwitch
              checked={kanbanConfig.hide_empty !== false}
              onCheckedChange={(checked) => onChangeKanbanConfig({ hide_empty: checked })}
              aria-label={td("tables.ext.kanbanHideEmpty")}
            />
          </div>
          <div className="tone-scrollbar max-h-44 space-y-0.5 overflow-y-auto pt-1">
            {nonGroupFields.map((f) => (
              <label
                key={f.id}
                className="flex cursor-pointer items-center gap-2 rounded-[var(--tone-radius-sm)] px-1.5 py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
              >
                <ToneCheckbox
                  size="sm"
                  checked={effectiveCardFields.has(f.field_key)}
                  onCheckedChange={(checked) => toggleCardField(f.field_key, checked)}
                />
                <span className="truncate">{f.name}</span>
              </label>
            ))}
          </div>
        </div>
      </div>
    </TonePopover>
  );
}

interface QuickAddFieldPopoverProps {
  onQuickCreateField: (payload: {
    field_key: string;
    name: string;
    type: TableFieldType;
    options: Record<string, unknown>;
    sensitive: boolean;
  }) => Promise<void>;
  onOpenAdvancedModal: () => void;
}

const QUICK_FIELD_TYPES: Array<{
  type: TableFieldType;
  icon: typeof Type;
  labelKey: string;
  isExt?: boolean;
}> = [
  { type: "text", icon: Type, labelKey: "tables.fieldType.text" },
  { type: "number", icon: Hash, labelKey: "tables.fieldType.number" },
  { type: "currency", icon: DollarSign, labelKey: "tables.fieldType.currency" },
  { type: "percent", icon: Percent, labelKey: "tables.fieldType.percent" },
  { type: "single_select", icon: List, labelKey: "tables.fieldType.select" },
  {
    type: "multi_select",
    icon: ListChecks,
    labelKey: "tables.ext.fieldType.multi_select",
    isExt: true,
  },
  { type: "date", icon: Calendar, labelKey: "tables.fieldType.date" },
  { type: "checkbox", icon: CheckSquare, labelKey: "tables.fieldType.checkbox" },
  { type: "url", icon: Link2, labelKey: "tables.ext.fieldType.url", isExt: true },
  { type: "email", icon: Mail, labelKey: "tables.ext.fieldType.email", isExt: true },
];

export function QuickAddFieldPopover({
  onQuickCreateField,
  onOpenAdvancedModal,
}: QuickAddFieldPopoverProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [type, setType] = useState<TableFieldType>("text");
  const [choicesRaw, setChoicesRaw] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const imeRef = useRef(false);
  const imeEndRef = useRef(0);

  async function handleSubmit() {
    const trimmed = name.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      const fieldKey =
        deriveIdentifierFromName(trimmed, "field_key") ||
        `col_${Date.now().toString(36).slice(-5)}`;
      const options: Record<string, unknown> = {};
      if (type === "single_select" || type === "multi_select") {
        const items = choicesRaw
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.length > 0) {
          options.choices = items.map((label) => ({ value: label, label }));
        }
      } else if (type === "currency") {
        options.currency = "USD";
      }
      await onQuickCreateField({
        field_key: fieldKey,
        name: trimmed,
        type,
        options,
        sensitive: false,
      });
      setName("");
      setChoicesRaw("");
      setType("text");
      setOpen(false);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setName("");
          setChoicesRaw("");
        }
      }}
      locale={toneLocale}
      align="end"
      title={td("tables.ext.quickAddColTitle")}
      showClose
      className="w-72"
      trigger={
        <button
          type="button"
          aria-label={td("tables.ext.quickAddCol")}
          title={td("tables.ext.quickAddCol")}
          className="tone-focus flex h-full w-full cursor-pointer items-center justify-center text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </button>
      }
    >
      <div className="space-y-3">
        <ToneInput
          size="sm"
          autoFocus
          value={name}
          onCompositionStart={() => {
            imeRef.current = true;
          }}
          onCompositionEnd={() => {
            imeRef.current = false;
            imeEndRef.current = Date.now();
          }}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.nativeEvent.isComposing ||
              e.keyCode === 229 ||
              shouldIgnoreEnterForIME(e, imeRef.current, imeEndRef.current)
            ) {
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          placeholder={td("tables.ext.quickAddColNamePlaceholder")}
        />

        <div className="grid grid-cols-2 gap-1">
          {QUICK_FIELD_TYPES.map((item) => {
            const Icon = item.icon;
            const label = item.isExt
              ? td(item.labelKey as Parameters<typeof td>[0])
              : t(item.labelKey as Parameters<typeof t>[0]);
            return (
              <button
                key={item.type}
                type="button"
                onClick={() => setType(item.type)}
                className={toneCn(
                  "tone-focus flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-sm)] border px-2 py-1.5 text-left text-[length:var(--tone-text-xs)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                  type === item.type
                    ? "border-[var(--tone-ink)] bg-[var(--tone-bg-selected)] font-medium text-[var(--tone-ink)]"
                    : "border-transparent text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                )}
              >
                <Icon
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>

        {(type === "single_select" || type === "multi_select") && (
          <ToneInput
            size="sm"
            value={choicesRaw}
            onChange={(e) => setChoicesRaw(e.target.value)}
            placeholder={td("tables.ext.quickAddColChoicesPlaceholder")}
          />
        )}

        <div className="flex items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2">
          <ToneButton
            variant="ghost"
            size="xs"
            className="text-[var(--tone-ink-muted)]"
            onClick={() => {
              setOpen(false);
              onOpenAdvancedModal();
            }}
          >
            <Columns3 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {td("tables.ext.quickAddColAdvanced")}
          </ToneButton>
          <ToneButton
            variant="primary"
            size="xs"
            loading={submitting}
            disabled={!name.trim()}
            onClick={() => void handleSubmit()}
          >
            {t("common.create")}
          </ToneButton>
        </div>
      </div>
    </TonePopover>
  );
}
