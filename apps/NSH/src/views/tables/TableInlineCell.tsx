/**
 * TableInlineNewRowFooter —
 * W22: Zero-modal inline `+ 新建一行` / `+ New row` footer row at the bottom of Grid view.
 */
import { type InputRef, type JSX, type KeyEvent, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { MOTION, ToneIcon } from "../../ui";
import { shouldIgnoreKeyForIme, tablesGridCopy } from "./tableGridHelpers";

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
            <Text class="text-base text-ink-secondary">{tablesGridCopy().newRowLabel}</Text>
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
            class="flex-1 text-base text-foreground placeholder:text-ink-tertiary"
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
            class="min-h-7 px-2 rounded-[5px] bg-tint-strong flex-row items-center gap-1 hover:bg-tint-field active:scale-[0.95] disabled:opacity-40"
            onPress={() => void handleSubmit()}
          >
            <ToneIcon name="check" size={12} class="tint-foreground" />
            <Text class="text-sm font-medium text-foreground">
              {tablesGridCopy().newRowEnterHint}
            </Text>
          </Button>
        </View>
      </If>
    </View>
  );
}
