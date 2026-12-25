import {
  Calendar,
  Check,
  ChevronDown,
  ExternalLink,
  Link2,
  Mail,
  Plus,
  Search,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { isAbortError } from "@/api";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { TonePopover } from "@/components/ui/popover";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { apiData, type TableLinkCandidate } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { CellSource, TableField, TableRecord } from "@/types";
import { SelectChoicePill, TableCellDisplay } from "./table-cells";
import {
  getFormulaExpr,
  getSelectToneStyle,
  isBareUuid,
  isEmailField,
  isFormulaField,
  isMultiSelectField,
  isRelationField,
  isSingleSelectField,
  isUrlField,
  localizeBilingualLabel,
  normalizeMultiSelectValues,
  normalizeSelectChoices,
  rawEditValue,
  resolveFieldCurrencyCode,
  resolveSelectChoice,
  sanitizeExternalUrl,
} from "./table-format";
import { isAiField, isAttachmentField, isUserField } from "./table-rich-fields";
import { AiFieldPreview, AttachmentFieldEditor, UserFieldEditor } from "./TableRichFieldEditors";

export interface TableFieldEditorProps {
  tableId: string;
  spaceSlug?: string;
  field: TableField;
  value: unknown;
  record?: TableRecord | null;
  disabled?: boolean;
  readOnly?: boolean;
  size?: "sm" | "md";
  id?: string;
  placeholder?: string;
  error?: string | null;
  onChange: (nextValue: unknown) => void;
  onEnterSubmit?: () => void;
  onNavigateRecord?: (targetTableId: string, recordId: string) => void;
  onInspectSource?: (source: CellSource) => void;
  onRunAiCell?: () => Promise<void> | void;
  aiRunning?: boolean;
  aiProvenance?: CellSource | null;
}

const LONG_TEXT_NAME_RE =
  /(note|remark|desc|comment|memo|detail|summary|address|body|content|备注|说明|描述|详情|摘要|地址|条款)/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function shouldUseTextarea(field: TableField, value: unknown): boolean {
  if (field.type === "long_text") return true;
  if (field.options?.multiline === true) return true;
  if (LONG_TEXT_NAME_RE.test(field.field_key) || LONG_TEXT_NAME_RE.test(field.name)) return true;
  if (typeof value === "string" && (value.includes("\n") || value.length > 80)) return true;
  return false;
}

function toDateInputString(value: unknown, isDateTime: boolean): string {
  if (value === null || value === undefined || value === "") return "";
  const str = String(value).trim();
  if (!str) return "";
  if (isDateTime) {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(str)) return str.slice(0, 16);
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) {
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    return str;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const d = new Date(str);
  if (!Number.isNaN(d.getTime())) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  return str;
}

function getTodayInputString(isDateTime: boolean): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return isDateTime ? `${datePart}T${pad(d.getHours())}:${pad(d.getMinutes())}` : datePart;
}

function MultiSelectFieldEditor({
  field,
  value,
  disabled,
  id,
  onChange,
}: {
  field: TableField;
  value: unknown;
  disabled: boolean;
  id?: string;
  onChange: (nextValue: string[]) => void;
}) {
  const { locale, toneLocale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const choices = useMemo(() => normalizeSelectChoices(field), [field]);
  const selected = useMemo(() => normalizeMultiSelectValues(value), [value]);

  const filteredChoices = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return choices;
    return choices.filter(
      (c) =>
        c.value.toLowerCase().includes(q) ||
        c.label.toLowerCase().includes(q) ||
        localizeBilingualLabel(c.label, locale).toLowerCase().includes(q),
    );
  }, [choices, locale, query]);

  const trimmedQuery = query.trim();
  const canCreateCustom =
    trimmedQuery.length > 0 &&
    !choices.some(
      (c) =>
        c.value.toLowerCase() === trimmedQuery.toLowerCase() ||
        c.label.toLowerCase() === trimmedQuery.toLowerCase(),
    ) &&
    !selected.some((s) => s.toLowerCase() === trimmedQuery.toLowerCase());

  function toggleValue(val: string) {
    if (selected.includes(val)) {
      onChange(selected.filter((item) => item !== val));
    } else {
      onChange([...selected, val]);
    }
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={(next) => {
        if (disabled) return;
        setOpen(next);
        if (!next) setQuery("");
      }}
      align="start"
      locale={toneLocale}
      className="w-72 max-w-[calc(100vw-1.5rem)] p-2.5"
      trigger={
        <ToneButton
          id={id}
          variant="secondary"
          disabled={disabled}
          aria-expanded={open}
          className="h-auto min-h-9 w-full flex-wrap justify-between gap-1.5 px-2.5 py-1.5 text-left text-[length:var(--tone-text-sm)] font-normal shadow-none"
        >
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            {selected.length === 0 ? (
              <span className="text-[var(--tone-ink-faint)]">
                {t("tables.editor.multiSelectPlaceholder")}
              </span>
            ) : (
              selected.map((val) => {
                const resolved = resolveSelectChoice(field, val, locale);
                return (
                  <SelectChoicePill
                    key={val}
                    label={resolved?.displayLabel || val}
                    color={resolved?.color}
                    fallbackKey={val}
                    compact
                  />
                );
              })
            )}
          </span>
          <ChevronDown
            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        </ToneButton>
      }
    >
      <div className="space-y-2">
        {!disabled && selected.length > 0 && (
          <div className="flex flex-wrap gap-1 border-b border-[var(--tone-border-subtle)] pb-2">
            {selected.map((val) => {
              const resolved = resolveSelectChoice(field, val, locale);
              return (
                <SelectChoicePill
                  key={val}
                  label={resolved?.displayLabel || val}
                  color={resolved?.color}
                  fallbackKey={val}
                  compact
                  onRemove={() => toggleValue(val)}
                />
              );
            })}
          </div>
        )}
        <ToneInputGroup size="sm">
          <ToneInputGroupAddon align="inline-start">
            <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneInputGroupAddon>
          <ToneInput
            size="sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("tables.editor.multiSelectSearch")}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" && canCreateCustom) {
                e.preventDefault();
                onChange([...selected, trimmedQuery]);
                setQuery("");
              }
            }}
          />
        </ToneInputGroup>

        <div className="tone-scrollbar max-h-48 space-y-0.5 overflow-y-auto">
          {filteredChoices.length === 0 && !canCreateCustom ? (
            <p className="px-2 py-3 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("tables.editor.multiSelectEmpty")}
            </p>
          ) : (
            filteredChoices.map((choice) => {
              const isSelected = selected.includes(choice.value);
              const style = getSelectToneStyle(choice.color, choice.value);
              return (
                <ToneButton
                  key={choice.value}
                  variant="ghost"
                  size="sm"
                  onClick={() => toggleValue(choice.value)}
                  className={toneCn(
                    "h-auto w-full justify-between gap-2 px-2 py-1.5 text-left text-[length:var(--tone-text-sm)] font-normal",
                    isSelected
                      ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                      : "text-[var(--tone-ink-secondary)]",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      style={{ backgroundColor: style.dot }}
                      className="h-2 w-2 shrink-0 rounded-full"
                    />
                    <span className="truncate">{localizeBilingualLabel(choice.label, locale)}</span>
                  </span>
                  {isSelected && (
                    <Check
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                </ToneButton>
              );
            })
          )}
          {canCreateCustom && (
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => {
                onChange([...selected, trimmedQuery]);
                setQuery("");
              }}
              className="h-auto w-full justify-start gap-1.5 px-2 py-1.5 text-left text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.editor.multiSelectAdd", { label: trimmedQuery })}
            </ToneButton>
          )}
        </div>

        {selected.length > 0 && (
          <div className="flex justify-end border-t border-[var(--tone-border-subtle)] pt-1.5">
            <ToneButton type="button" variant="ghost" size="xs" onClick={() => onChange([])}>
              {t("tables.editor.clearSelection")}
            </ToneButton>
          </div>
        )}
      </div>
    </TonePopover>
  );
}

function LinkRecordFieldEditor({
  tableId,
  field,
  value,
  disabled,
  id,
  onChange,
  onNavigateRecord,
}: {
  tableId: string;
  field: TableField;
  value: unknown;
  disabled: boolean;
  id?: string;
  onChange: (nextValue: string[]) => void;
  onNavigateRecord?: (targetTableId: string, recordId: string) => void;
}) {
  const { toneLocale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [candidates, setCandidates] = useState<TableLinkCandidate[]>([]);
  const [resolvedTargetTableId, setResolvedTargetTableId] = useState<string>(
    typeof field.options?.target_table_id === "string" ? field.options.target_table_id : "",
  );
  const [titleCache, setTitleCache] = useState<Record<string, TableLinkCandidate>>({});

  const selectedIds = useMemo(() => normalizeMultiSelectValues(value), [value]);
  const allowMultiple = field.options?.multiple !== false;
  const hasTargetTable = Boolean(
    resolvedTargetTableId ||
    (typeof field.options?.target_table_id === "string" && field.options.target_table_id),
  );

  // Preload initial titles when existing linked IDs exist, or search when Popover opens
  useEffect(() => {
    if (!tableId || !field.id || !hasTargetTable) return;
    if (!open && selectedIds.length === 0) return;
    const missingAnyTitle = selectedIds.some((recId) => !titleCache[recId]);
    if (!open && !missingAnyTitle) return;

    let active = true;
    const controller = new AbortController();
    const delay = open && query.trim() ? 180 : 0;
    const timer = window.setTimeout(() => {
      if (open) setLoading(true);
      apiData
        .searchLinkCandidates(tableId, field.id, open ? query : "", { signal: controller.signal })
        .then((res) => {
          if (!active) return;
          if (res.target_table_id) setResolvedTargetTableId(res.target_table_id);
          setCandidates(res.items ?? []);
          if (res.items && res.items.length > 0) {
            setTitleCache((prev) => {
              const next = { ...prev };
              for (const item of res.items) next[item.id] = item;
              return next;
            });
          }
        })
        .catch((err: unknown) => {
          if (active && !isAbortError(err) && open) {
            setCandidates([]);
          }
        })
        .finally(() => {
          if (active && open) setLoading(false);
        });
    }, delay);

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [field.id, hasTargetTable, open, query, selectedIds, tableId, titleCache]);

  function toggleRecord(recId: string) {
    if (selectedIds.includes(recId)) {
      onChange(selectedIds.filter((item) => item !== recId));
    } else if (allowMultiple) {
      onChange([...selectedIds, recId]);
    } else {
      onChange([recId]);
      setOpen(false);
    }
  }

  if (!hasTargetTable) {
    return (
      <div className="rounded-[var(--tone-radius-md)] border border-dashed border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/50 px-3 py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
        {t("tables.editor.linkNoTarget")}
      </div>
    );
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={(next) => {
        if (disabled) return;
        setOpen(next);
        if (!next) setQuery("");
      }}
      align="start"
      locale={toneLocale}
      className="w-80 max-w-[calc(100vw-1.5rem)] p-2.5"
      trigger={
        <ToneButton
          id={id}
          variant="secondary"
          disabled={disabled}
          aria-expanded={open}
          className="h-auto min-h-9 w-full flex-wrap justify-between gap-1.5 px-2.5 py-1.5 text-left text-[length:var(--tone-text-sm)] font-normal shadow-none"
        >
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {selectedIds.length === 0 ? (
              <span className="text-[var(--tone-ink-faint)]">
                {t("tables.editor.linkPlaceholder")}
              </span>
            ) : (
              selectedIds.map((recId) => {
                const cached = titleCache[recId];
                const chipLabel = cached
                  ? `#${cached.auto_number} · ${cached.display_title}`
                  : isBareUuid(recId)
                    ? `#${recId.slice(0, 6)}`
                    : recId;
                return (
                  <span
                    key={recId}
                    className="inline-flex max-w-full items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]"
                  >
                    <Link2
                      className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span className="max-w-[180px] truncate">{chipLabel}</span>
                  </span>
                );
              })
            )}
          </span>
          <ChevronDown
            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        </ToneButton>
      }
    >
      <div className="space-y-2">
        {selectedIds.length > 0 && (
          <div className="flex flex-wrap gap-1 border-b border-[var(--tone-border-subtle)] pb-2">
            {selectedIds.map((recId) => {
              const cached = titleCache[recId];
              const chipLabel = cached
                ? `#${cached.auto_number} · ${cached.display_title}`
                : isBareUuid(recId)
                  ? `#${recId.slice(0, 6)}`
                  : recId;
              return (
                <span
                  key={recId}
                  className="inline-flex max-w-full items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]"
                >
                  <Link2
                    className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {onNavigateRecord && resolvedTargetTableId ? (
                    <ToneButton
                      variant="link"
                      size="xs"
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpen(false);
                        onNavigateRecord(resolvedTargetTableId, recId);
                      }}
                      className="h-auto max-w-[180px] truncate p-0 text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink)]"
                    >
                      {chipLabel}
                    </ToneButton>
                  ) : (
                    <span className="max-w-[180px] truncate">{chipLabel}</span>
                  )}
                  {!disabled && (
                    <ToneButton
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("common.delete")}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleRecord(recId);
                      }}
                      className="h-3.5 w-3.5 min-h-0 min-w-0 rounded-[var(--tone-radius-sm)] p-0 text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
                    >
                      <X className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    </ToneButton>
                  )}
                </span>
              );
            })}
          </div>
        )}
        <ToneInputGroup size="sm">
          <ToneInputGroupAddon align="inline-start">
            <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneInputGroupAddon>
          <ToneInput
            size="sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("tables.editor.linkSearchPlaceholder")}
          />
        </ToneInputGroup>

        <div className="tone-scrollbar max-h-52 space-y-0.5 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-4 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              <ToneSpinner size="sm" />
              {t("tables.editor.linkLoading")}
            </div>
          ) : candidates.length === 0 ? (
            <p className="px-2 py-4 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("tables.editor.linkEmpty")}
            </p>
          ) : (
            candidates.map((cand) => {
              const isSelected = selectedIds.includes(cand.id);
              return (
                <ToneButton
                  key={cand.id}
                  variant="ghost"
                  size="sm"
                  onClick={() => toggleRecord(cand.id)}
                  className={toneCn(
                    "h-auto w-full justify-between gap-2 px-2 py-1.5 text-left font-normal",
                    isSelected
                      ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                      : "text-[var(--tone-ink-secondary)]",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[length:var(--tone-text-sm)]">
                      <span className="tone-tabular shrink-0 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        #{cand.auto_number}
                      </span>
                      <span className="truncate font-medium text-[var(--tone-ink)]">
                        {cand.display_title}
                      </span>
                    </div>
                    {cand.subtitle && (
                      <p className="truncate text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                        {cand.subtitle}
                      </p>
                    )}
                  </div>
                  {isSelected && (
                    <Check
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                </ToneButton>
              );
            })
          )}
        </div>
      </div>
    </TonePopover>
  );
}

export function TableFieldEditor({
  tableId,
  spaceSlug,
  field,
  value,
  record,
  disabled = false,
  readOnly = false,
  size = "sm",
  id,
  placeholder,
  error,
  onChange,
  onEnterSubmit,
  onNavigateRecord,
  onInspectSource,
  onRunAiCell,
  aiRunning = false,
  aiProvenance,
}: TableFieldEditorProps) {
  const { locale, toneLocale, t } = useI18n();
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  const isComputed = isFormulaField(field);
  const isEffectiveReadOnly = readOnly || isComputed || field.type === "auto_number";
  const strVal = rawEditValue(field, value);

  const imeProps = {
    onCompositionStart: () => {
      isComposingRef.current = true;
    },
    onCompositionEnd: () => {
      isComposingRef.current = false;
      lastCompositionEndAtRef.current = Date.now();
    },
  };

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      shouldIgnoreEnterForIME(e, isComposingRef.current, lastCompositionEndAtRef.current)
    ) {
      return;
    }
    if (e.key === "Enter" && onEnterSubmit) {
      e.preventDefault();
      onEnterSubmit();
    }
  }

  // AI Autofill column -> AI badge, provenance chips, single-cell generate/recalc & source inspector
  if (isAiField(field)) {
    return (
      <AiFieldPreview
        field={field}
        value={value}
        record={record}
        provenance={aiProvenance}
        running={aiRunning}
        disabled={disabled}
        onRunAiCell={onRunAiCell}
        onInspectSource={onInspectSource}
      />
    );
  }

  // Read-only / Computed fields (formula, lookup, rollup, auto_number)
  if (isEffectiveReadOnly) {
    const formulaExpr = getFormulaExpr(field);
    const linkColKey =
      typeof field.options?.link_field_key === "string" ? field.options.link_field_key : "";
    return (
      <div className="space-y-1">
        <div className="tone-tabular rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
          <TableCellDisplay
            field={field}
            value={value}
            record={
              record ?? ({ id: "", auto_number: 0, data: {}, data_version: 0 } as TableRecord)
            }
            locale={locale}
          />
        </div>
        {formulaExpr && (
          <p className="truncate font-mono text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("tables.editor.formulaExpr", { expr: formulaExpr })}
          </p>
        )}
        {!formulaExpr && (field.type === "lookup" || field.type === "rollup") && linkColKey && (
          <p className="truncate text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("tables.editor.lookupSource", { col: linkColKey })}
          </p>
        )}
      </div>
    );
  }

  // Single Select with restrained Tone color swatches + Clear button
  if (isSingleSelectField(field)) {
    const choices = normalizeSelectChoices(field);
    if (choices.length > 0) {
      const options: ToneSelectOption[] = choices.map((c) => {
        const style = getSelectToneStyle(c.color, c.value);
        return {
          value: c.value,
          label: localizeBilingualLabel(c.label, locale),
          icon: (
            <span
              aria-hidden="true"
              style={{ backgroundColor: style.dot }}
              className="inline-block h-2 w-2 shrink-0 rounded-full"
            />
          ),
        };
      });
      const currentSelected = resolveSelectChoice(field, value, locale)?.value ?? strVal;
      return (
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <ToneSelect
              id={id}
              size={size}
              locale={toneLocale}
              disabled={disabled}
              value={currentSelected}
              options={options}
              error={error}
              placeholder={placeholder}
              onValueChange={(next) => onChange(next)}
            />
          </div>
          {currentSelected && !disabled && (
            <ToneButton
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("tables.editor.clearSelection")}
              onClick={() => onChange("")}
              className="tone-touch-target shrink-0 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      );
    }
  }

  // Multi Select -> Popover chip selector
  if (isMultiSelectField(field)) {
    return (
      <MultiSelectFieldEditor
        field={field}
        value={value}
        disabled={disabled}
        id={id}
        onChange={(next) => onChange(next)}
      />
    );
  }

  // Relation / Link -> Async cross-table record search picker
  if (isRelationField(field)) {
    return (
      <LinkRecordFieldEditor
        tableId={tableId}
        field={field}
        value={value}
        disabled={disabled}
        id={id}
        onChange={(next) => onChange(next)}
        onNavigateRecord={onNavigateRecord}
      />
    );
  }

  // User -> Org/Space member searchable selector with Tone avatar pills
  if (isUserField(field)) {
    return (
      <UserFieldEditor
        spaceSlug={spaceSlug}
        field={field}
        value={value}
        disabled={disabled}
        id={id}
        onChange={onChange}
      />
    );
  }

  // Attachment -> Space VFS uploader & thumbnail/badge list
  if (isAttachmentField(field)) {
    return (
      <AttachmentFieldEditor
        spaceSlug={spaceSlug}
        field={field}
        value={value}
        disabled={disabled}
        id={id}
        onChange={(next) => onChange(next)}
      />
    );
  }

  // Checkbox
  if (field.type === "checkbox") {
    const checked = value === true || value === "true" || value === "1";
    return (
      <div className="py-1">
        <ToneSwitch
          id={id}
          checked={checked}
          disabled={disabled}
          aria-label={field.name}
          onCheckedChange={(next) => onChange(next)}
        />
      </div>
    );
  }

  // URL with quick-open & copy
  if (isUrlField(field)) {
    const safeUrl = sanitizeExternalUrl(strVal);
    const invalidUrl = Boolean(strVal.trim()) && !safeUrl;
    return (
      <div className="space-y-1">
        <ToneInputGroup size={size}>
          <ToneInput
            id={id}
            size={size}
            type="url"
            disabled={disabled}
            value={strVal}
            placeholder={placeholder || "https://example.com"}
            error={error || (invalidUrl ? t("tables.editor.invalidUrl") : undefined)}
            {...imeProps}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          {strVal.trim() && (
            <ToneInputGroupAddon align="inline-end" className="gap-0.5 bg-transparent px-1">
              {safeUrl && (
                <ToneButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("tables.editor.openUrl")}
                  render={<a href={safeUrl} target="_blank" rel="noopener noreferrer" />}
                  className="h-7 w-7"
                >
                  <ExternalLink
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              )}
              <ToneCopyButton
                value={strVal.trim()}
                variant="ghost"
                size="icon-sm"
                locale={toneLocale}
                className="h-7 w-7"
              />
            </ToneInputGroupAddon>
          )}
        </ToneInputGroup>
      </div>
    );
  }

  // Email with mailto & copy
  if (isEmailField(field)) {
    const trimmedEmail = strVal.trim();
    const validEmail = Boolean(trimmedEmail) && EMAIL_RE.test(trimmedEmail);
    const invalidEmail = Boolean(trimmedEmail) && !validEmail;
    return (
      <ToneInputGroup size={size}>
        <ToneInput
          id={id}
          size={size}
          type="email"
          disabled={disabled}
          value={strVal}
          placeholder={placeholder || "name@company.com"}
          error={error || (invalidEmail ? t("tables.editor.invalidEmail") : undefined)}
          {...imeProps}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
        />
        {trimmedEmail && (
          <ToneInputGroupAddon align="inline-end" className="gap-0.5 bg-transparent px-1">
            {validEmail && (
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("tables.editor.sendEmail")}
                render={<a href={`mailto:${trimmedEmail}`} />}
                className="h-7 w-7"
              >
                <Mail className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            )}
            <ToneCopyButton
              value={trimmedEmail}
              variant="ghost"
              size="icon-sm"
              locale={toneLocale}
              className="h-7 w-7"
            />
          </ToneInputGroupAddon>
        )}
      </ToneInputGroup>
    );
  }

  // Currency with currency code prefix addon
  if (field.type === "currency") {
    const currencyCode = resolveFieldCurrencyCode(field, record ?? undefined);
    return (
      <ToneInputGroup size={size}>
        <ToneInputGroupAddon align="inline-start">
          <span className="font-mono text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            {currencyCode}
          </span>
        </ToneInputGroupAddon>
        <ToneInput
          id={id}
          size={size}
          type="number"
          inputMode="decimal"
          step="any"
          disabled={disabled}
          value={strVal}
          error={error}
          placeholder={placeholder || "0.00"}
          className="tone-tabular"
          {...imeProps}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw.trim() === "") {
              onChange(null);
              return;
            }
            const parsed = Number(raw);
            if (!Number.isFinite(parsed)) {
              onChange(raw);
              return;
            }
            if (typeof value === "object" && value !== null && "currency" in value) {
              onChange({ ...(value as Record<string, unknown>), amount: parsed });
            } else {
              onChange(parsed);
            }
          }}
          onKeyDown={handleKeyDown}
        />
      </ToneInputGroup>
    );
  }

  // Percent with % trailing addon
  if (field.type === "percent") {
    return (
      <ToneInputGroup size={size}>
        <ToneInput
          id={id}
          size={size}
          type="number"
          inputMode="decimal"
          step="any"
          disabled={disabled}
          value={strVal}
          error={error}
          placeholder={placeholder || "0"}
          className="tone-tabular"
          {...imeProps}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw.trim() === "") {
              onChange(null);
              return;
            }
            const parsed = Number(raw);
            onChange(Number.isFinite(parsed) ? parsed : raw);
          }}
          onKeyDown={handleKeyDown}
        />
        <ToneInputGroupAddon align="inline-end">
          <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            %
          </span>
        </ToneInputGroupAddon>
      </ToneInputGroup>
    );
  }

  // Number
  if (field.type === "number") {
    return (
      <ToneInput
        id={id}
        size={size}
        type="number"
        inputMode="decimal"
        step="any"
        disabled={disabled}
        value={strVal}
        error={error}
        placeholder={placeholder || "0"}
        className="tone-tabular"
        {...imeProps}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw.trim() === "") {
            onChange(null);
            return;
          }
          const parsed = Number(raw);
          onChange(Number.isFinite(parsed) ? parsed : raw);
        }}
        onKeyDown={handleKeyDown}
      />
    );
  }

  // Date & DateTime with quick Today / Clear buttons
  if (field.type === "date" || field.type === "datetime") {
    const isDateTime = field.type === "datetime" || field.options?.include_time === true;
    const dateStr = toDateInputString(value, isDateTime);
    return (
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <ToneInput
            id={id}
            size={size}
            type={isDateTime ? "datetime-local" : "date"}
            disabled={disabled}
            value={dateStr}
            error={error}
            className="tone-tabular"
            onChange={(e) => onChange(e.target.value || null)}
          />
        </div>
        {!disabled && (
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onChange(getTodayInputString(isDateTime))}
            className="shrink-0 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          >
            <Calendar className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("tables.editor.today")}
          </ToneButton>
        )}
        {dateStr && !disabled && (
          <ToneButton
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("tables.editor.clear")}
            onClick={() => onChange(null)}
            className="tone-touch-target shrink-0 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          >
            <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        )}
      </div>
    );
  }

  // Long text / multiline text
  if (shouldUseTextarea(field, value)) {
    return (
      <ToneTextarea
        id={id}
        rows={3}
        disabled={disabled}
        value={strVal}
        error={error}
        placeholder={placeholder || field.name}
        onChange={(e) => onChange(e.target.value)}
        className="tn-prose-cjk"
      />
    );
  }

  // Default single-line text
  return (
    <ToneInput
      id={id}
      size={size}
      type="text"
      disabled={disabled}
      value={strVal}
      error={error}
      placeholder={placeholder || field.name}
      {...imeProps}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={handleKeyDown}
    />
  );
}

/**
 * Helper badge for sensitive fields inside editor labels.
 */
export function SensitiveFieldBadge() {
  const { t } = useI18n();
  return <ToneBadge tone="warning">{t("tables.sensitiveTooltip").split("：")[0]}</ToneBadge>;
}
