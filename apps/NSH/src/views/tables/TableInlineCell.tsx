/**
 * TableInlineCell & TableInlineNewRowFooter —
 * - W19: Excel-grade Grid cell renderer with crisp focus ring, double-click / direct-type inline edit,
 *   Tab / Shift+Tab / Enter / Esc traversal, and CJK IME composition guard (`onCompositionChange`).
 * - W22: Zero-modal inline `+ 新建一行` / `+ New row` footer row at the bottom of Grid view.
 */
import { effect, type InputRef, type JSX, type KeyEvent, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../lib/i18n";
import type { TableField, TableRecord } from "../../lib/types";
import { MOTION, ToneIcon } from "../../ui";
import { formatCellValue } from "../workspace/workspaceData";
import {
  type GridCellCoord,
  parseInlineCellInput,
  rawCellToEditableText,
  shouldIgnoreKeyForIme,
  tablesGridCopy,
} from "./tableGridHelpers";

export interface TableInlineCellProps {
  row: number;
  column: number;
  field: TableField;
  record: TableRecord;
  isPrimaryColumn: boolean;
  focusedCell: () => GridCellCoord | null;
  editingCell: () => GridCellCoord | null;
  editSeedText: () => string | null;
  onFocusCell: (row: number, col: number) => void;
  onStartEdit: (row: number, col: number, seedText?: string | null) => void;
  onCommitEdit: (
    record: TableRecord,
    field: TableField,
    nextVal: string | number | boolean | string[] | null,
    navAfter?: "commitDown" | "next" | "prev" | "stay",
  ) => void;
  onCancelEdit: (row: number, col: number) => void;
  onToggleBoolean: (record: TableRecord, field: TableField, nextVal: boolean) => void;
  onOpenRowPage: (record: TableRecord) => void;
  onImeChange?: (composing: boolean) => void;
}

export function TableInlineCell(props: TableInlineCellProps): JSX.Element {
  const hovered = signal<boolean>(false);
  const draft = signal<string>("");
  const composing = signal<boolean>(false);
  let inputRef: InputRef | null = null;
  let committedForSession = false;

  const isFocused = () => {
    const f = props.focusedCell();
    return Boolean(f && f.row === props.row && f.col === props.column);
  };

  const isEditing = () => {
    const e = props.editingCell();
    return Boolean(e && e.row === props.row && e.col === props.column);
  };

  // Seed independent draft signal whenever this cell enters editing mode
  effect(() => {
    if (isEditing()) {
      committedForSession = false;
      const seed = props.editSeedText();
      const nextDraft =
        seed !== null ? seed : rawCellToEditableText(props.record.cells[props.field.key]);
      void Promise.resolve().then(() => {
        draft.set(nextDraft);
        inputRef?.focus();
      });
    }
  });

  const commitCurrentDraft = (navAfter: "commitDown" | "next" | "prev" | "stay") => {
    if (committedForSession) return;
    committedForSession = true;
    const parsed = parseInlineCellInput(props.field, draft());
    props.onCommitEdit(props.record, props.field, parsed, navAfter);
  };

  const handleEditorKeyDown = (e: KeyEvent) => {
    if (shouldIgnoreKeyForIme(e, composing())) return;
    if (e.key === "Escape") {
      committedForSession = true;
      props.onCancelEdit(props.row, props.column);
      return;
    }
    if (e.key === "Tab") {
      commitCurrentDraft(e.modifiers.shift ? "prev" : "next");
      return;
    }
    if (e.key === "Enter") {
      commitCurrentDraft("commitDown");
    }
  };

  const formattedText = () => formatCellValue(props.field, props.record.cells[props.field.key]);
  const rawVal = () => props.record.cells[props.field.key];
  const isNumber = () => props.field.type === "number";
  const isBool = () => props.field.type === "boolean";
  const isSelect = () => props.field.type === "select";
  const isMultiSelect = () => props.field.type === "multi_select";
  const isDate = () => props.field.type === "date";
  const isLink = () => props.field.type === "url" || props.field.type === "email";

  const multiValues = (): string[] => {
    const val = rawVal();
    if (Array.isArray(val)) return val.map((v) => String(v)).filter(Boolean);
    if (typeof val === "string" && val.trim()) {
      return val
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return [];
  };

  return (
    <View
      testID={`tables-cell-${props.row}-${props.field.key}`}
      class={`flex-1 h-full flex-row items-center px-2.5 min-w-0 rounded-[4px] ${
        isEditing()
          ? "bg-composer outline-2 outline-ring"
          : isFocused()
            ? "outline-2 outline-ring bg-tint-field/60"
            : ""
      }`}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
    >
      <If
        when={isEditing() && !isBool()}
        else={
          <View class="flex-1 flex-row items-center justify-between gap-1.5 min-w-0 h-full">
            <If when={isBool()}>
              <Button
                testID={`tables-cell-bool-${props.row}-${props.field.key}`}
                accessibilityLabel={props.field.name}
                style={MOTION.press}
                class={`h-4 w-4 rounded-[4px] border items-center justify-center active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                  Boolean(rawVal())
                    ? "bg-foreground border-foreground"
                    : "bg-background border-outline hover:border-foreground"
                }`}
                onPress={() => {
                  props.onFocusCell(props.row, props.column);
                  props.onToggleBoolean(props.record, props.field, !Boolean(rawVal()));
                }}
              >
                <If when={Boolean(rawVal())}>
                  <ToneIcon name="check" size={11} class="tint-background" />
                </If>
              </Button>
            </If>

            <If when={isSelect()}>
              <View class="flex-1 flex-row items-center min-w-0">
                <If
                  when={Boolean(formattedText())}
                  else={<Text class="text-xs text-ink-tertiary"> </Text>}
                >
                  <View class="px-2 py-0.5 rounded-[6px] bg-tint-field border border-border/60 max-w-full">
                    <Text class="text-xs font-medium text-foreground truncate">
                      {formattedText()}
                    </Text>
                  </View>
                </If>
              </View>
            </If>

            <If when={isMultiSelect()}>
              <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
                <Each of={multiValues().slice(0, 3)} key={(tag, i) => `${props.row}:${i}:${tag}`}>
                  {(tag) => (
                    <View class="px-1.5 py-0.5 rounded-[5px] bg-tint-field border border-border/60 shrink-0">
                      <Text class="text-xs text-foreground truncate max-w-[96px]">{tag()}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            <If when={!isBool() && !isSelect() && !isMultiSelect()}>
              <Text
                class={`flex-1 text-sm truncate ${
                  isNumber()
                    ? "text-right tabular-nums text-foreground"
                    : isDate()
                      ? "tabular-nums text-ink-secondary"
                      : isLink()
                        ? "text-cobalt"
                        : props.isPrimaryColumn
                          ? "font-medium text-foreground"
                          : "text-foreground"
                }`}
              >
                {formattedText()}
              </Text>
            </If>

            {/* Primary-column hover/focus Notion-style Open button for Row-as-Page */}
            <If when={props.isPrimaryColumn && (hovered() || isFocused())}>
              <Button
                testID={`tables-cell-open-row-${props.record.id}`}
                accessibilityLabel={t("tables.rowAsPage")}
                style={MOTION.press}
                class="h-6 px-1.5 rounded-[5px] bg-surface border border-border flex-row items-center gap-1 shrink-0 hover:bg-tint-strong active:scale-[0.95]"
                onPress={() => props.onOpenRowPage(props.record)}
              >
                <ToneIcon name="panel-right" size={11} class="tint-ink-secondary" />
                <Text class="text-xs font-medium text-ink-secondary">
                  {tablesGridCopy().openRowBtn}
                </Text>
              </Button>
            </If>
          </View>
        }
      >
        {/* Active Inline Cell Editor */}
        <View class="flex-1 flex-row items-center gap-1 min-w-0">
          <Input
            ref={(node) => {
              inputRef = node;
            }}
            testID={`tables-cell-editor-${props.row}-${props.field.key}`}
            value={draft()}
            autoFocus={true}
            autoCorrect={false}
            spellCheck={false}
            submitBehavior="submit"
            accessibilityLabel={props.field.name}
            placeholder={
              props.field.type === "date"
                ? "YYYY-MM-DD"
                : props.field.type === "select" && (props.field.options?.length ?? 0) > 0
                  ? (props.field.options ?? []).join(" / ")
                  : ""
            }
            class={`flex-1 text-sm text-foreground placeholder:text-ink-tertiary ${
              isNumber() ? "text-right tabular-nums" : ""
            }`}
            onCompositionChange={({ composing: isComp }) => {
              composing.set(isComp);
              props.onImeChange?.(isComp);
            }}
            onChange={({ value }) => draft.set(value)}
            onKeyDown={handleEditorKeyDown}
            onSubmit={() => {
              if (composing()) return;
              commitCurrentDraft("commitDown");
            }}
            onBlur={() => {
              if (composing()) return;
              commitCurrentDraft("stay");
            }}
          />
        </View>
      </If>
    </View>
  );
}

/* ── W22: Zero-Modal Inline Bottom `+ New Row` Footer Row ────────────── */

export interface TableInlineNewRowFooterProps {
  busy: boolean;
  primaryFieldName: string;
  onCreateRow: (primaryValue: string) => Promise<boolean>;
}

export function TableInlineNewRowFooter(props: TableInlineNewRowFooterProps): JSX.Element {
  const active = signal<boolean>(false);
  const value = signal<string>("");
  const composing = signal<boolean>(false);
  let inputRef: InputRef | null = null;

  const activate = () => {
    active.set(true);
    void Promise.resolve().then(() => inputRef?.focus());
  };

  const handleSubmit = async () => {
    if (composing() || props.busy) return;
    const trimmed = value().trim();
    if (!trimmed) {
      active.set(false);
      return;
    }
    const ok = await props.onCreateRow(trimmed);
    if (ok) {
      value.set("");
      // Keep focus ready for rapid next-row entry
      void Promise.resolve().then(() => inputRef?.focus());
    }
  };

  const handleKeyDown = (e: KeyEvent) => {
    if (shouldIgnoreKeyForIme(e, composing())) return;
    if (e.key === "Escape") {
      value.set("");
      active.set(false);
    }
  };

  return (
    <View
      class="h-10 shrink-0 border-t border-border bg-background flex-row items-center px-3"
      testID="tables-inline-new-row-footer"
    >
      <If
        when={active()}
        else={
          <Button
            testID="tables-inline-new-row-trigger"
            accessibilityLabel={tablesGridCopy().newRowLabel}
            style={MOTION.press}
            class="flex-1 h-8 flex-row items-center gap-2 px-2 rounded-[6px] hover:bg-tint-field active:scale-[0.995] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={activate}
          >
            <ToneIcon name="plus" size={14} class="tint-ink-tertiary" />
            <Text class="text-sm text-ink-secondary">{tablesGridCopy().newRowLabel}</Text>
          </Button>
        }
      >
        <View class="flex-1 h-8 flex-row items-center gap-2 px-2 rounded-[6px] bg-composer outline-2 outline-ring">
          <ToneIcon name="plus" size={14} class="tint-ink-secondary shrink-0" />
          <Input
            ref={(node) => {
              inputRef = node;
            }}
            testID="tables-inline-new-row-input"
            value={value()}
            autoFocus={true}
            autoCorrect={false}
            spellCheck={false}
            submitBehavior="submit"
            placeholder={`${props.primaryFieldName} — ${tablesGridCopy().newRowPlaceholder}`}
            accessibilityLabel={tablesGridCopy().newRowLabel}
            class="flex-1 text-sm text-foreground placeholder:text-ink-tertiary"
            onCompositionChange={({ composing: isComp }) => composing.set(isComp)}
            onChange={({ value: next }) => value.set(next)}
            onKeyDown={handleKeyDown}
            onSubmit={() => void handleSubmit()}
            onBlur={() => {
              if (!value().trim() && !props.busy) {
                active.set(false);
              }
            }}
          />
          <Button
            testID="tables-inline-new-row-submit"
            disabled={props.busy || !value().trim()}
            style={MOTION.press}
            class="h-6 px-2 rounded-[5px] bg-tint-strong flex-row items-center gap-1 hover:bg-tint-field active:scale-[0.95] disabled:opacity-40"
            onPress={() => void handleSubmit()}
          >
            <ToneIcon name="check" size={12} class="tint-foreground" />
            <Text class="text-xs font-medium text-foreground">
              {tablesGridCopy().newRowEnterHint}
            </Text>
          </Button>
        </View>
      </If>
    </View>
  );
}
