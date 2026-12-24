import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { TonePopover } from "@/components/ui/popover";
import { ToneTextarea } from "@/components/ui/textarea";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { getSelectToneStyle, SELECT_TONE_PALETTE, type SelectToneColor } from "./table-format";
import {
  type EditableChoiceRow,
  parseBulkChoicesInput,
  reorderChoiceRows,
} from "./table-modals-utils";

function ChoiceColorPicker({
  color,
  onChange,
}: {
  color: SelectToneColor;
  onChange: (next: SelectToneColor) => void;
}) {
  const { toneLocale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const current = getSelectToneStyle(color);

  return (
    <TonePopover
      open={open}
      onOpenChange={setOpen}
      align="start"
      locale={toneLocale}
      className="w-44 p-2"
      trigger={
        <ToneButton
          variant="secondary"
          size="icon-sm"
          aria-label={t("tables.fieldChoiceColor")}
          className="h-8 w-8 shrink-0 shadow-none"
        >
          <span
            aria-hidden="true"
            style={{ backgroundColor: current.dot }}
            className="h-3 w-3 rounded-full"
          />
        </ToneButton>
      }
    >
      <div className="grid grid-cols-4 gap-1.5">
        {SELECT_TONE_PALETTE.map((item) => {
          const active = item.id === color;
          return (
            <ToneButton
              key={item.id}
              variant="secondary"
              size="icon-sm"
              title={toneLocale === "zh" ? item.labelZh : item.labelEn}
              aria-label={toneLocale === "zh" ? item.labelZh : item.labelEn}
              onClick={() => {
                onChange(item.id);
                setOpen(false);
              }}
              style={{
                backgroundColor: item.bg,
                borderColor: active ? item.dot : item.border,
              }}
              className={toneCn(
                "h-8 w-full shadow-none",
                active && "ring-2 ring-[var(--tone-ink)]/20",
              )}
            >
              <span
                aria-hidden="true"
                style={{ backgroundColor: item.dot }}
                className="h-2.5 w-2.5 rounded-full"
              />
            </ToneButton>
          );
        })}
      </div>
    </TonePopover>
  );
}

export interface TableFieldChoiceEditorProps {
  choices: ReadonlyArray<EditableChoiceRow>;
  onChangeChoices: (next: EditableChoiceRow[]) => void;
}

export function TableFieldChoiceEditor({ choices, onChangeChoices }: TableFieldChoiceEditorProps) {
  const { t } = useI18n();
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState("");

  function handleAddChoice() {
    const nextColor =
      SELECT_TONE_PALETTE[choices.length % SELECT_TONE_PALETTE.length]?.id ?? "slate";
    onChangeChoices([
      ...choices,
      { id: `new-${Date.now()}-${choices.length}`, value: "", label: "", color: nextColor },
    ]);
  }

  function handleApplyBulkChoices() {
    const appended = parseBulkChoicesInput(bulkText, choices, `bulk-${Date.now()}`);
    if (appended.length > 0) {
      onChangeChoices([...choices, ...appended]);
    }
    setBulkText("");
    setBulkOpen(false);
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <ToneLabel>{t("tables.fieldChoicesTitle")}</ToneLabel>
        <ToneButton type="button" variant="ghost" size="xs" onClick={() => setBulkOpen((v) => !v)}>
          {t("tables.fieldChoiceBulkToggle")}
        </ToneButton>
      </div>

      {bulkOpen && (
        <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/50 p-2.5">
          <ToneTextarea
            rows={3}
            value={bulkText}
            onChange={(e) => setBulkText(e.target.value)}
            placeholder={t("tables.fieldChoiceBulkPlaceholder")}
          />
          <div className="flex justify-end gap-1.5">
            <ToneButton
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => {
                setBulkOpen(false);
                setBulkText("");
              }}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              type="button"
              variant="primary"
              size="xs"
              disabled={!bulkText.trim()}
              onClick={handleApplyBulkChoices}
            >
              {t("tables.fieldChoiceBulkApply")}
            </ToneButton>
          </div>
        </div>
      )}

      {choices.length === 0 ? (
        <p className="rounded-[var(--tone-radius-md)] border border-dashed border-[var(--tone-border)] px-3 py-3 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {t("tables.fieldChoiceEmpty")}
        </p>
      ) : (
        <div className="tone-scrollbar max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
          {choices.map((row, idx) => (
            <div key={row.id} className="flex items-center gap-1.5">
              <ChoiceColorPicker
                color={row.color}
                onChange={(nextColor) => {
                  const next = choices.map((c, i) => (i === idx ? { ...c, color: nextColor } : c));
                  onChangeChoices(next);
                }}
              />
              <div className="min-w-0 flex-1">
                <ToneInput
                  size="sm"
                  value={row.label}
                  placeholder={t("tables.fieldChoicePlaceholder")}
                  onChange={(e) => {
                    const label = e.target.value;
                    const next = choices.map((c, i) =>
                      i === idx
                        ? {
                            ...c,
                            label,
                            value: c.value ? c.value : label,
                          }
                        : c,
                    );
                    onChangeChoices(next);
                  }}
                />
              </div>
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={idx === 0}
                aria-label={t("tables.fieldChoiceMoveUp")}
                onClick={() => onChangeChoices(reorderChoiceRows(choices, idx, -1))}
                className="tone-touch-target h-8 w-7 text-[var(--tone-ink-muted)]"
              >
                <ArrowUp
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={idx === choices.length - 1}
                aria-label={t("tables.fieldChoiceMoveDown")}
                onClick={() => onChangeChoices(reorderChoiceRows(choices, idx, 1))}
                className="tone-touch-target h-8 w-7 text-[var(--tone-ink-muted)]"
              >
                <ArrowDown
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("tables.fieldChoiceRemove")}
                onClick={() => onChangeChoices(choices.filter((_, i) => i !== idx))}
                className="tone-touch-target h-8 w-7 text-[var(--tone-ink-muted)] hover:text-[var(--tone-danger-ink)]"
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

      <ToneButton type="button" variant="secondary" size="xs" onClick={handleAddChoice}>
        <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("tables.fieldChoiceAdd")}
      </ToneButton>
    </div>
  );
}
