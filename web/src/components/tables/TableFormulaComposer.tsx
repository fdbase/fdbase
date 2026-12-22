import { AlertTriangle, CheckCircle2, Cpu } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLabel } from "@/components/ui/label";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneTextarea } from "@/components/ui/textarea";
import {
  apiData,
  type TableFormulaFunctionInfo,
  type TableFormulaPreviewResponse,
} from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { TableField } from "@/types";

export interface TableFormulaComposerProps {
  tableId: string;
  fields: TableField[];
  editingFieldKey?: string;
  expression: string;
  onChange: (nextExpression: string) => void;
  sampleLimit?: number;
}

const DEFAULT_FUNCTIONS: ReadonlyArray<TableFormulaFunctionInfo> = [
  { name: "FX", signature: "FX(amount, 'CNY', 'USD')", description: "Currency conversion" },
  { name: "ROUND", signature: "ROUND(value, 2)", description: "Round to decimal places" },
  { name: "IF", signature: "IF(cond, thenVal, elseVal)", description: "Conditional branch" },
  { name: "COALESCE", signature: "COALESCE(a, 0)", description: "First non-empty value" },
  { name: "SUM", signature: "SUM(a, b)", description: "Sum numbers" },
  { name: "AVG", signature: "AVG(a, b)", description: "Average numbers" },
  { name: "MIN", signature: "MIN(a, b)", description: "Minimum value" },
  { name: "MAX", signature: "MAX(a, b)", description: "Maximum value" },
  { name: "ABS", signature: "ABS(value)", description: "Absolute value" },
  { name: "CONCAT", signature: "CONCAT(a, ' ', b)", description: "Join text" },
  { name: "CEIL", signature: "CEIL(value)", description: "Round up" },
  { name: "FLOOR", signature: "FLOOR(value)", description: "Round down" },
  {
    name: "DATEDIFF",
    signature: "DATEDIFF(end_date, start_date)",
    description: "Days between dates",
  },
  { name: "EMPTY", signature: "EMPTY(value)", description: "Check empty value" },
];

function formatPreviewValue(value: unknown, locale: string): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function TableFormulaComposer({
  tableId,
  fields,
  editingFieldKey,
  expression,
  onChange,
  sampleLimit = 3,
}: TableFormulaComposerProps) {
  const { locale, t } = useI18n();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [previewState, setPreviewState] = useState<{
    expr: string;
    loading: boolean;
    data: TableFormulaPreviewResponse | null;
    error: string | null;
  }>({ expr: "", loading: false, data: null, error: null });
  const [activeHint, setActiveHint] = useState<string | null>(null);

  const selectableFields = useMemo(
    () => fields.filter((f) => f.field_key !== editingFieldKey),
    [editingFieldKey, fields],
  );

  const numericFieldKeys = useMemo(
    () =>
      selectableFields
        .filter((f) => f.type === "currency" || f.type === "number" || f.type === "percent")
        .map((f) => f.field_key),
    [selectableFields],
  );

  const templates = useMemo(() => {
    const sellKey = numericFieldKeys[0] ?? "quote_usd";
    const costKey = numericFieldKeys[1] ?? "factory_cost";
    return [
      {
        id: "margin",
        label: t("tables.formula.tplMargin"),
        expr: `IF(${sellKey} > 0, ROUND((${sellKey} - ${costKey}) / ${sellKey} * 100, 1), 0)`,
      },
      {
        id: "fx",
        label: t("tables.formula.tplFxUsd"),
        expr: `ROUND(FX(${costKey}, 'CNY', 'USD'), 2)`,
      },
      {
        id: "risk",
        label: t("tables.formula.tplThreshold"),
        expr: `IF(${sellKey} < 15, 'High Risk', 'OK')`,
      },
    ];
  }, [numericFieldKeys, t]);

  const trimmed = expression.trim();

  useEffect(() => {
    if (!tableId || !trimmed) {
      return;
    }
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setPreviewState((prev) => ({ ...prev, expr: trimmed, loading: true, error: null }));
      apiData
        .previewTableFormula(
          tableId,
          {
            expression: trimmed,
            field_key: editingFieldKey,
            sample_limit: sampleLimit,
          },
          { signal: controller.signal },
        )
        .then((res) => {
          if (!active) return;
          setPreviewState({ expr: trimmed, loading: false, data: res, error: null });
        })
        .catch((err: unknown) => {
          if (!active || isAbortError(err)) return;
          setPreviewState({
            expr: trimmed,
            loading: false,
            data: null,
            error: err instanceof Error ? err.message : t("tables.formula.invalid"),
          });
        });
    }, 320);

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [editingFieldKey, sampleLimit, t, tableId, trimmed]);

  const availableFunctions = useMemo(() => {
    const serverFns = previewState.data?.functions;
    if (serverFns && serverFns.length > 0) return serverFns.slice(0, 16);
    return DEFAULT_FUNCTIONS;
  }, [previewState.data?.functions]);

  function insertAtCursor(snippet: string) {
    const el = textareaRef.current;
    if (!el) {
      onChange(expression ? `${expression} ${snippet}` : snippet);
      return;
    }
    const start = el.selectionStart ?? expression.length;
    const end = el.selectionEnd ?? expression.length;
    const before = expression.slice(0, start);
    const after = expression.slice(end);
    const next = `${before}${snippet}${after}`;
    onChange(next);
    window.requestAnimationFrame(() => {
      el.focus();
      const caret = start + snippet.length;
      el.setSelectionRange(caret, caret);
    });
  }

  const activePreview = previewState.expr === trimmed ? previewState : null;
  const isValidating = Boolean(trimmed) && (activePreview === null || activePreview.loading);
  const previewData = activePreview?.data ?? null;
  const previewErr = activePreview?.error ?? null;

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <ToneLabel htmlFor="tbl-field-formula">{t("tables.fieldFormula")}</ToneLabel>
          {trimmed && (
            <div className="flex items-center gap-1.5">
              {isValidating ? (
                <span className="inline-flex items-center gap-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  <ToneSpinner size="sm" />
                  {t("tables.formula.validating")}
                </span>
              ) : previewData?.valid ? (
                <ToneBadge tone="success">
                  <CheckCircle2
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.formula.valid")}
                </ToneBadge>
              ) : (previewData && !previewData.valid) || previewErr ? (
                <ToneBadge tone="destructive">
                  <AlertTriangle
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.formula.invalid")}
                </ToneBadge>
              ) : null}
              {previewData?.ast_nodes !== undefined && previewData.max_ast_nodes !== undefined && (
                <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {t("tables.formula.astBudget", {
                    used: previewData.ast_nodes,
                    max: previewData.max_ast_nodes,
                  })}
                </span>
              )}
            </div>
          )}
        </div>

        <ToneTextarea
          ref={textareaRef}
          id="tbl-field-formula"
          rows={3}
          value={expression}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t("tables.fieldFormulaPlaceholder")}
          className="font-mono text-[length:var(--tone-text-xs)]"
        />
      </div>

      {/* Clickable Field Chips */}
      {selectableFields.length > 0 && (
        <div className="space-y-1.5">
          <span className="block text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            {t("tables.formula.fieldsLabel")}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {selectableFields.map((f) => (
              <ToneButton
                key={f.id}
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => insertAtCursor(f.field_key)}
                title={`${f.name} (${f.field_key})`}
                className="h-6 gap-1 px-2 text-[length:var(--tone-text-xs)]"
              >
                <span className="max-w-[110px] truncate">{f.name}</span>
                <span className="font-mono text-[var(--tone-ink-muted)]">{f.field_key}</span>
              </ToneButton>
            ))}
          </div>
        </div>
      )}

      {/* Function Chips + Templates */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            {t("tables.formula.functionsLabel")}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
              {t("tables.formula.templatesLabel")}:
            </span>
            {templates.map((tpl) => (
              <ToneButton
                key={tpl.id}
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onChange(tpl.expr)}
                className="h-6 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
              >
                <Cpu className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {tpl.label}
              </ToneButton>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap gap-1">
          {availableFunctions.map((fn) => (
            <button
              key={fn.name}
              type="button"
              onClick={() => {
                insertAtCursor(`${fn.name}()`);
                setActiveHint(`${fn.signature}${fn.description ? ` — ${fn.description}` : ""}`);
              }}
              onMouseEnter={() =>
                setActiveHint(`${fn.signature}${fn.description ? ` — ${fn.description}` : ""}`)
              }
              className="tone-focus rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:border-[var(--tone-border-strong)] hover:text-[var(--tone-ink)]"
            >
              {fn.name}()
            </button>
          ))}
        </div>
        {activeHint && (
          <p className="font-mono text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {activeHint}
          </p>
        )}
      </div>

      {/* Live Dry-Run Preview Area */}
      {!trimmed ? (
        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {t("tables.formula.hintEmpty")}
        </p>
      ) : previewErr || (previewData && !previewData.valid) ? (
        <ToneAlert tone="destructive">
          {previewData?.error || previewErr || t("tables.formula.invalid")}
        </ToneAlert>
      ) : previewData?.valid ? (
        <div className="space-y-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/60 p-2.5">
          <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            <span className="font-medium text-[var(--tone-ink-secondary)]">
              {t("tables.formula.previewTitle")}
            </span>
            {previewData.dependencies && previewData.dependencies.length > 0 && (
              <span className="truncate font-mono">{previewData.dependencies.join(", ")}</span>
            )}
          </div>
          {previewData.samples.length === 0 ? (
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("tables.formula.previewEmpty")}
            </p>
          ) : (
            <div className="divide-y divide-[var(--tone-border-subtle)]">
              {previewData.samples.map((sample) => (
                <div
                  key={sample.record_id || sample.auto_number}
                  className="flex items-center justify-between gap-3 py-1 text-[length:var(--tone-text-xs)]"
                >
                  <span className="min-w-0 truncate text-[var(--tone-ink-secondary)]">
                    <span className="tone-tabular font-mono text-[var(--tone-ink-muted)]">
                      #{sample.auto_number}
                    </span>
                    {sample.label ? ` · ${sample.label}` : ""}
                  </span>
                  {sample.error ? (
                    <span className="shrink-0 text-[var(--tone-danger-ink)]">{sample.error}</span>
                  ) : (
                    <span className="tone-tabular shrink-0 font-mono font-medium text-[var(--tone-ink)]">
                      {formatPreviewValue(sample.value, locale)}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
