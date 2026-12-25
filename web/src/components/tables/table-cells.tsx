import { Check, Cpu, ExternalLink, FileText, Link2, Mail, Search, X } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { TonePopover } from "@/components/ui/popover";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { TableField, TableRecord } from "@/types";
import {
  extractNumericValue,
  formatCellValue,
  formatCurrencyAmount,
  formatDateValue,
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
  normalizePercentDisplayNumber,
  normalizeSelectChoices,
  resolveFieldCurrencyCode,
  resolveSelectChoice,
  sanitizeExternalUrl,
  type SelectToneColor,
} from "./table-format";
import { TablePluginSlotHost, useTablePluginSlots } from "./TablePluginSlotHost";
import {
  getUserInitials,
  isAiField,
  isAttachmentField,
  isImageAttachment,
  isUserField,
  normalizeAttachmentFieldValues,
  normalizeUserFieldValues,
  resolveAttachmentDownloadUrl,
} from "./table-rich-fields";

interface SelectChoicePillProps {
  label: string;
  color?: SelectToneColor | string;
  fallbackKey?: string;
  compact?: boolean;
  onRemove?: () => void;
  className?: string;
}

export function SelectChoicePill({
  label,
  color,
  fallbackKey,
  compact = false,
  onRemove,
  className,
}: SelectChoicePillProps) {
  const style = getSelectToneStyle(color, fallbackKey ?? label);
  return (
    <span
      style={{
        backgroundColor: style.bg,
        borderColor: style.border,
        color: style.text,
      }}
      className={toneCn(
        "inline-flex max-w-full items-center gap-1 rounded-[var(--tone-radius-sm)] border font-medium whitespace-nowrap",
        compact
          ? "px-1.5 py-0 text-[length:var(--tone-text-xs)] leading-5"
          : "px-2 py-0.5 text-[length:var(--tone-text-xs)] leading-4",
        className,
      )}
    >
      <span
        aria-hidden="true"
        style={{ backgroundColor: style.dot }}
        className="h-1.5 w-1.5 shrink-0 rounded-full"
      />
      <span className="truncate">{label}</span>
      {onRemove && (
        <ToneButton
          variant="ghost"
          size="icon-xs"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          aria-label={`Remove ${label}`}
          className="tone-touch-target ml-0.5 h-3.5 w-3.5 rounded-[var(--tone-radius-sm)] p-0 text-[var(--tone-ink-muted)] hover:bg-transparent hover:text-[var(--tone-ink)]"
        >
          <X className="h-2.5 w-2.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneButton>
      )}
    </span>
  );
}

interface TableCellDisplayProps {
  field: TableField;
  value: unknown;
  record: TableRecord;
  locale: string;
  spaceSlug?: string;
  isCritical?: boolean;
  isWarning?: boolean;
  compact?: boolean;
  wrapLines?: boolean;
  relationLabels?: ReadonlyMap<string, string>;
}

export function TableCellDisplay(props: TableCellDisplayProps) {
  const customRenderers = useTablePluginSlots("table.fieldRenderer", {
    fieldType: props.field.type,
  });
  const builtin = <BuiltinTableCellDisplay {...props} />;
  if (customRenderers.length === 0) {
    return builtin;
  }
  return (
    <TablePluginSlotHost
      slot="table.fieldRenderer"
      query={{ fieldType: props.field.type }}
      context={{
        field: props.field,
        record: props.record,
        value: props.value,
        spaceSlug: props.spaceSlug,
      }}
      fallback={builtin}
    />
  );
}

function BuiltinTableCellDisplay({
  field,
  value,
  record,
  locale,
  spaceSlug,
  isCritical = false,
  isWarning = false,
  compact = false,
  wrapLines = false,
  relationLabels,
}: TableCellDisplayProps) {
  const { t } = useI18n();
  const isEmpty = value === null || value === undefined || value === "";

  if (isEmpty) {
    return <span className="text-[var(--tone-ink-faint)]">—</span>;
  }

  // Single Select -> restrained Tone pill
  if (isSingleSelectField(field)) {
    const resolved = resolveSelectChoice(field, value, locale);
    if (!resolved) return <span className="text-[var(--tone-ink-faint)]">—</span>;
    return (
      <SelectChoicePill
        label={resolved.displayLabel}
        color={resolved.color}
        fallbackKey={resolved.value}
        compact={compact}
      />
    );
  }

  // Multi Select -> compact pills with +N overflow
  if (isMultiSelectField(field)) {
    const rawItems = normalizeMultiSelectValues(value);
    if (rawItems.length === 0) return <span className="text-[var(--tone-ink-faint)]">—</span>;
    const maxVisible = compact ? 2 : 3;
    const shown = rawItems.slice(0, maxVisible);
    const hidden = rawItems.slice(maxVisible);
    return (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1">
        {shown.map((item) => {
          const resolved = resolveSelectChoice(field, item, locale);
          return (
            <SelectChoicePill
              key={item}
              label={resolved?.displayLabel ?? item}
              color={resolved?.color}
              fallbackKey={item}
              compact
            />
          );
        })}
        {hidden.length > 0 && (
          <ToneTooltip
            content={hidden
              .map((h) => resolveSelectChoice(field, h, locale)?.displayLabel ?? h)
              .join(", ")}
          >
            <span className="tone-tabular inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 text-[length:var(--tone-text-xs)] leading-5 text-[var(--tone-ink-muted)]">
              +{hidden.length}
            </span>
          </ToneTooltip>
        )}
      </span>
    );
  }

  // Percent -> micro progress bar + tabular percentage
  if (field.type === "percent") {
    const pct = normalizePercentDisplayNumber(value);
    if (pct === null) {
      return <span className="truncate">{String(value)}</span>;
    }
    const clampedPct = Math.max(0, Math.min(100, pct));
    return (
      <span className="flex w-full min-w-0 items-center justify-end gap-2">
        <span
          aria-hidden="true"
          className="hidden h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-[var(--tone-bg-muted)] sm:inline-block"
        >
          <span
            style={{ width: `${clampedPct}%` }}
            className={toneCn(
              "block h-full rounded-full",
              isCritical
                ? "bg-[var(--tone-danger-solid)]"
                : isWarning
                  ? "bg-[var(--tone-warning-solid)]"
                  : "bg-[var(--tone-ink-secondary)]",
            )}
          />
        </span>
        <span
          className={toneCn(
            "tone-tabular shrink-0 text-right",
            isCritical
              ? "font-semibold text-[var(--tone-danger-ink)]"
              : isWarning
                ? "font-semibold text-[var(--tone-warning-ink)]"
                : "text-[var(--tone-ink)]",
          )}
        >
          {pct.toFixed(1)}%
        </span>
      </span>
    );
  }

  // Currency -> right-aligned tabular-nums
  if (field.type === "currency") {
    const amount = extractNumericValue(value);
    const currency =
      typeof value === "object" &&
      value !== null &&
      "currency" in value &&
      typeof (value as { currency?: unknown }).currency === "string"
        ? String((value as { currency?: unknown }).currency)
        : resolveFieldCurrencyCode(field, record);
    if (amount === null) {
      return <span className="truncate">{String(value)}</span>;
    }
    return (
      <span
        className={toneCn(
          "tone-tabular block w-full truncate text-right",
          isCritical
            ? "font-semibold text-[var(--tone-danger-ink)]"
            : isWarning
              ? "font-semibold text-[var(--tone-warning-ink)]"
              : "text-[var(--tone-ink)]",
        )}
      >
        {formatCurrencyAmount(amount, currency, locale)}
      </span>
    );
  }

  // Number -> right-aligned tabular-nums
  if (field.type === "number") {
    const num = extractNumericValue(value);
    if (num === null) return <span className="truncate">{String(value)}</span>;
    return (
      <span
        className={toneCn(
          "tone-tabular block w-full truncate text-right",
          isCritical
            ? "font-semibold text-[var(--tone-danger-ink)]"
            : isWarning
              ? "font-semibold text-[var(--tone-warning-ink)]"
              : "text-[var(--tone-ink)]",
        )}
      >
        {new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(num)}
      </span>
    );
  }

  // URL -> quick open + quick copy
  if (isUrlField(field)) {
    const raw = String(value).trim();
    const href = sanitizeExternalUrl(raw);
    const displayHost = raw.replace(/^https?:\/\//i, "").replace(/\/$/, "");
    return (
      <span className="group/url flex min-w-0 w-full items-center gap-1">
        <ExternalLink
          className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="min-w-0 flex-1 truncate text-[var(--tone-ink)] underline decoration-[var(--tone-border-strong)] underline-offset-2 hover:decoration-[var(--tone-ink)]"
          >
            {displayHost}
          </a>
        ) : (
          <span className="min-w-0 flex-1 truncate">{raw}</span>
        )}
        <span
          onClick={(e) => e.stopPropagation()}
          className="shrink-0 opacity-0 group-hover/url:opacity-100 focus-within:opacity-100"
        >
          <ToneCopyButton
            value={raw}
            size="icon-sm"
            variant="ghost"
            label={t("tables.ext.copyCell")}
            copiedLabel={t("tables.ext.copiedValue")}
            onCopied={() => toneToast.success(t("tables.ext.copiedValue"))}
            className="h-5 w-5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          />
        </span>
      </span>
    );
  }

  // Email -> quick mailto + quick copy
  if (isEmailField(field)) {
    const raw = String(value).trim();
    return (
      <span className="group/mail flex min-w-0 w-full items-center gap-1">
        <Mail
          className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
        <a
          href={`mailto:${encodeURIComponent(raw)}`}
          onClick={(e) => e.stopPropagation()}
          className="min-w-0 flex-1 truncate text-[var(--tone-ink)] hover:underline"
        >
          {raw}
        </a>
        <span
          onClick={(e) => e.stopPropagation()}
          className="shrink-0 opacity-0 group-hover/mail:opacity-100 focus-within:opacity-100"
        >
          <ToneCopyButton
            value={raw}
            size="icon-sm"
            variant="ghost"
            label={t("tables.ext.copyCell")}
            copiedLabel={t("tables.ext.copiedValue")}
            onCopied={() => toneToast.success(t("tables.ext.copiedValue"))}
            className="h-5 w-5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          />
        </span>
      </span>
    );
  }

  // Date / Datetime -> crisp tabular date
  if (field.type === "date" || field.type === "datetime") {
    return (
      <span className="tone-tabular truncate text-[var(--tone-ink-secondary)]">
        {formatDateValue(value, field.type === "datetime")}
      </span>
    );
  }

  // Relation / Link -> readable chips with Link2 icon (never raw 36-char UUIDs)
  if (isRelationField(field)) {
    const rawList = Array.isArray(value) ? value : [value];
    const items = rawList
      .map((item) => {
        if (item && typeof item === "object") {
          const obj = item as {
            id?: unknown;
            display_title?: unknown;
            title?: unknown;
            auto_number?: unknown;
          };
          const id = typeof obj.id === "string" ? obj.id : "";
          const label =
            (typeof obj.display_title === "string" && obj.display_title) ||
            (typeof obj.title === "string" && obj.title) ||
            (id && relationLabels?.get(id)) ||
            (typeof obj.auto_number === "number" ? `#${obj.auto_number}` : id.slice(0, 6));
          return { key: id || label, label };
        }
        const id = String(item ?? "").trim();
        if (!id) return null;
        const resolvedLabel =
          relationLabels?.get(id) ?? (isBareUuid(id) ? `#${id.slice(0, 6)}` : id);
        return { key: id, label: resolvedLabel };
      })
      .filter((x): x is { key: string; label: string } => Boolean(x));

    if (items.length === 0) return <span className="text-[var(--tone-ink-faint)]">—</span>;
    const shown = items.slice(0, compact ? 2 : 3);
    const restCount = items.length - shown.length;
    return (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1">
        {shown.map((chip) => (
          <span
            key={chip.key}
            className="inline-flex max-w-[160px] items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 text-[length:var(--tone-text-xs)] leading-5 text-[var(--tone-ink)]"
          >
            <Link2
              className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span className="truncate">{chip.label}</span>
          </span>
        ))}
        {restCount > 0 && (
          <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            +{restCount}
          </span>
        )}
      </span>
    );
  }

  // Formula / Rollup / Lookup
  if (isFormulaField(field)) {
    const formatted = formatCellValue(field, value, record, locale);
    const isNum = typeof value === "number" && Number.isFinite(value);
    const isMargin =
      field.field_key.toLowerCase().includes("margin") ||
      field.name.includes("毛利") ||
      field.options?.format === "percent";
    const expr = getFormulaExpr(field);

    if (isNum && isMargin) {
      const pct = normalizePercentDisplayNumber(value) ?? 0;
      const clamped = Math.max(0, Math.min(100, pct));
      return (
        <span
          title={expr ? `FX: ${expr}` : undefined}
          className="flex w-full min-w-0 items-center justify-end gap-2"
        >
          <span
            aria-hidden="true"
            className="hidden h-1.5 w-10 shrink-0 overflow-hidden rounded-full bg-[var(--tone-bg-muted)] sm:inline-block"
          >
            <span
              style={{ width: `${clamped}%` }}
              className={toneCn(
                "block h-full rounded-full",
                isCritical
                  ? "bg-[var(--tone-danger-solid)]"
                  : isWarning
                    ? "bg-[var(--tone-warning-solid)]"
                    : "bg-[var(--tone-ink-secondary)]",
              )}
            />
          </span>
          <span
            className={toneCn(
              "tone-tabular shrink-0 text-right",
              isCritical
                ? "font-semibold text-[var(--tone-danger-ink)]"
                : isWarning
                  ? "font-semibold text-[var(--tone-warning-ink)]"
                  : "text-[var(--tone-ink)]",
            )}
          >
            {formatted}
          </span>
        </span>
      );
    }

    return (
      <span
        title={expr ? `FX: ${expr}` : undefined}
        className={toneCn(
          "block w-full truncate",
          isNum && "tone-tabular text-right",
          isCritical
            ? "font-semibold text-[var(--tone-danger-ink)]"
            : isWarning
              ? "font-semibold text-[var(--tone-warning-ink)]"
              : "text-[var(--tone-ink)]",
        )}
      >
        {formatted}
      </span>
    );
  }

  // User (member avatar pills)
  if (isUserField(field)) {
    const users = normalizeUserFieldValues(value);
    if (users.length === 0) return <span className="text-[var(--tone-ink-faint)]">—</span>;
    const maxShown = compact ? 2 : 3;
    const shown = users.slice(0, maxShown);
    const extraCount = users.length - shown.length;
    return (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1">
        {shown.map((u) => {
          const label = u.display_name || u.username || u.id;
          return (
            <span
              key={u.id}
              className="inline-flex max-w-[144px] items-center gap-1 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] py-0 pr-2 pl-0.5 text-[length:var(--tone-text-xs)] leading-5 text-[var(--tone-ink)]"
            >
              <span
                aria-hidden="true"
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--tone-accent-soft)] text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-accent)]"
              >
                {getUserInitials(label).charAt(0)}
              </span>
              <span className="truncate">{label}</span>
            </span>
          );
        })}
        {extraCount > 0 && (
          <span className="tone-tabular inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 text-[length:var(--tone-text-xs)] leading-5 text-[var(--tone-ink-muted)]">
            +{extraCount}
          </span>
        )}
      </span>
    );
  }

  // Attachment (VFS image thumbnail or file-type badge chip)
  if (isAttachmentField(field)) {
    const attachments = normalizeAttachmentFieldValues(value);
    if (attachments.length === 0) return <span className="text-[var(--tone-ink-faint)]">—</span>;
    const maxShown = compact ? 1 : 2;
    const shown = attachments.slice(0, maxShown);
    const restCount = attachments.length - shown.length;
    return (
      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
        {shown.map((att) => {
          const href = resolveAttachmentDownloadUrl(att, spaceSlug);
          const isImg = isImageAttachment(att);
          const content = (
            <span className="inline-flex max-w-[152px] items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] leading-4 text-[var(--tone-ink)]">
              {isImg && href ? (
                <img
                  src={href}
                  alt={att.name}
                  loading="lazy"
                  className="h-4 w-4 shrink-0 rounded-[var(--tone-radius-sm)] object-cover"
                />
              ) : (
                <FileText
                  className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              )}
              <span className="truncate">{att.name}</span>
            </span>
          );
          if (href) {
            return (
              <a
                key={`${att.id}-${att.uri}`}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="inline-flex min-w-0 hover:opacity-85"
              >
                {content}
              </a>
            );
          }
          return <span key={`${att.id}-${att.uri}`}>{content}</span>;
        })}
        {restCount > 0 && (
          <span className="tone-tabular inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 text-[length:var(--tone-text-xs)] leading-5 text-[var(--tone-ink-muted)]">
            +{restCount}
          </span>
        )}
      </span>
    );
  }

  // AI Autofill column -> AI sparkle badge + confidence indicator
  if (isAiField(field)) {
    const aiText = formatCellValue(field, value, record, locale);
    const confidence = record.cell_sources?.[field.field_key]?.confidence;
    return (
      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
        <Cpu
          aria-hidden="true"
          className="h-3 w-3 shrink-0 text-[var(--tone-info-solid)]"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
        <span
          className={toneCn(
            "min-w-0 flex-1",
            wrapLines ? "line-clamp-3 whitespace-normal break-words" : "truncate",
            isCritical
              ? "font-semibold text-[var(--tone-danger-ink)]"
              : isWarning
                ? "font-semibold text-[var(--tone-warning-ink)]"
                : "text-[var(--tone-ink)]",
          )}
        >
          {aiText}
        </span>
        {typeof confidence === "number" && Number.isFinite(confidence) && (
          <span
            className={toneCn(
              "tone-tabular shrink-0 rounded-[var(--tone-radius-sm)] px-1 text-[length:var(--tone-text-xs)] font-medium",
              confidence < 0.75
                ? "bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]"
                : confidence < 0.85
                  ? "bg-[var(--tone-warning-soft)] text-[var(--tone-warning-ink)]"
                  : "bg-[var(--tone-info-soft)] text-[var(--tone-info-ink)]",
            )}
          >
            {Math.round(confidence * 100)}%
          </span>
        )}
      </span>
    );
  }

  // Default text / long_text / auto_number
  const text = formatCellValue(field, value, record, locale);
  return (
    <span
      className={toneCn(
        "block min-w-0",
        wrapLines ? "line-clamp-3 whitespace-normal break-words" : "truncate",
        isCritical
          ? "font-semibold text-[var(--tone-danger-ink)]"
          : isWarning
            ? "font-semibold text-[var(--tone-warning-ink)]"
            : "text-[var(--tone-ink-secondary)]",
      )}
    >
      {text}
    </span>
  );
}

interface InlineSelectCellPopoverProps {
  field: TableField;
  mode: "single" | "multi";
  value: unknown;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCommitSingle?: (nextValue: string) => void;
  onCommitMulti?: (nextValues: string[]) => void;
  trigger: React.ReactNode;
}

/**
 * Rich searchable single-select & multi-select popover for inline grid editing.
 * Uses TonePopover (@base-ui/react) with zero Radix dependencies.
 */
export function InlineSelectCellPopover({
  field,
  mode,
  value,
  open,
  onOpenChange,
  onCommitSingle,
  onCommitMulti,
  trigger,
}: InlineSelectCellPopoverProps) {
  const { locale, toneLocale, t } = useI18n();
  const [query, setQuery] = useState("");

  const choices = useMemo(() => normalizeSelectChoices(field), [field]);
  const selectedSet = useMemo(() => {
    if (mode === "multi") {
      return new Set(normalizeMultiSelectValues(value));
    }
    const resolved = resolveSelectChoice(field, value, locale);
    return new Set(resolved ? [resolved.value] : []);
  }, [field, locale, mode, value]);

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

  const exactMatchExists = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return choices.some(
      (c) =>
        c.value.toLowerCase() === q ||
        c.label.toLowerCase() === q ||
        localizeBilingualLabel(c.label, locale).toLowerCase() === q,
    );
  }, [choices, locale, query]);

  function toggleValue(val: string) {
    if (mode === "single") {
      onCommitSingle?.(val);
      onOpenChange(false);
      return;
    }
    const next = new Set(selectedSet);
    if (next.has(val)) next.delete(val);
    else next.add(val);
    onCommitMulti?.(Array.from(next));
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery("");
        onOpenChange(next);
      }}
      locale={toneLocale}
      align="start"
      sideOffset={4}
      ariaLabel={field.name}
      className="w-64 max-w-[calc(100vw-1.5rem)] p-2.5"
      trigger={trigger}
    >
      <div className="space-y-2">
        {mode === "multi" && selectedSet.size > 0 && (
          <div className="flex flex-wrap gap-1 border-b border-[var(--tone-border-subtle)] pb-2">
            {Array.from(selectedSet).map((val) => {
              const resolved = resolveSelectChoice(field, val, locale);
              return (
                <SelectChoicePill
                  key={val}
                  label={resolved?.displayLabel ?? val}
                  color={resolved?.color}
                  fallbackKey={val}
                  compact
                  onRemove={() => toggleValue(val)}
                />
              );
            })}
          </div>
        )}

        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--tone-ink-muted)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <ToneInput
            size="sm"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("tables.ext.searchOrTypeOption")}
            className="pl-8"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onOpenChange(false);
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                if (filteredChoices.length > 0 && query.trim()) {
                  toggleValue(filteredChoices[0]!.value);
                  setQuery("");
                } else if (query.trim() && !exactMatchExists) {
                  toggleValue(query.trim());
                  setQuery("");
                }
              }
            }}
          />
        </div>

        <div className="tone-scrollbar max-h-52 space-y-0.5 overflow-y-auto">
          {filteredChoices.map((choice) => {
            const checked = selectedSet.has(choice.value);
            const display = localizeBilingualLabel(choice.label, locale);
            return (
              <ToneButton
                key={choice.value}
                variant="ghost"
                size="xs"
                onClick={() => toggleValue(choice.value)}
                className={toneCn(
                  "h-auto w-full justify-between gap-2 px-2 py-1.5 text-left font-normal",
                  checked && "bg-[var(--tone-bg-selected)]/60",
                )}
              >
                <SelectChoicePill
                  label={display}
                  color={choice.color}
                  fallbackKey={choice.value}
                  compact
                />
                {checked && (
                  <Check
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )}
              </ToneButton>
            );
          })}

          {query.trim() && !exactMatchExists && (
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => {
                toggleValue(query.trim());
                setQuery("");
              }}
              className="h-auto w-full justify-between gap-2 px-2 py-1.5 text-left text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-secondary)]"
            >
              <span className="truncate">
                {t("tables.ext.useCustomOption", { value: query.trim() })}
              </span>
              <ToneBadge tone="neutral">+</ToneBadge>
            </ToneButton>
          )}
        </div>

        {mode === "single" && selectedSet.size > 0 && (
          <div className="border-t border-[var(--tone-border-subtle)] pt-1.5">
            <ToneButton
              variant="ghost"
              size="xs"
              className="w-full justify-start text-[var(--tone-ink-muted)]"
              onClick={() => {
                onCommitSingle?.("");
                onOpenChange(false);
              }}
            >
              <X className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.ext.clearSelection")}
            </ToneButton>
          </div>
        )}
      </div>
    </TonePopover>
  );
}
