/**
 * ChecklistPrimitive — High-interaction standalone checklist primitive (ADR-0004).
 *
 * Features:
 * - Compact `done/total` progress micro-capsule (`tabular-nums`)
 * - Inline quick-add single-line input with CJK IME `onCompositionChange` guard
 * - Backwards-compatible `onToggle(itemId, checked, widgetId?)` callback
 * - Monochrome Tone UI 90/9/1 across Light, Dark, and Inverted card surfaces
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Checkbox, Input } from "nsh/base";
import { resolvedLocale, t } from "../../../lib/i18n";
import type { WidgetChecklistItem, WidgetPrimitiveSpec } from "../../../lib/types";
import { MOTION, ToneIcon } from "../../../ui";

export interface ChecklistProgressSummary {
  done: number;
  total: number;
  label: string;
  allDone: boolean;
}

export function computeChecklistProgress(
  items: readonly WidgetChecklistItem[],
): ChecklistProgressSummary {
  const total = items.length;
  let done = 0;
  for (const item of items) {
    if (item.checked) done += 1;
  }
  return {
    done,
    total,
    label: `${done}/${total}`,
    allDone: total > 0 && done === total,
  };
}

export interface ChecklistPrimitiveProps {
  spec: Extract<WidgetPrimitiveSpec, { kind: "checklist" }>;
  widgetId?: string;
  inverted?: boolean;
  onToggle?: (itemId: string, checked: boolean, widgetId?: string) => void;
  onAdd?: (label: string, widgetId?: string) => void;
  onOpenUri?: (uri: string) => void;
}

export function ChecklistPrimitive(props: ChecklistPrimitiveProps): JSX.Element {
  const draft = signal<string>("");
  const composing = signal<boolean>(false);

  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const secondaryText = () => (props.inverted ? "text-background/85" : "text-ink-secondary");
  const mutedText = () => (props.inverted ? "text-background/75" : "text-ink-tertiary");
  const pillBg = () => (props.inverted ? "bg-background/15" : "bg-tint-group");
  const inputWellClass = () =>
    props.inverted
      ? "bg-background/12 border-background/20"
      : "bg-tint-field border-border/60";
  const hoverRow = () =>
    props.inverted
      ? "hover:bg-background/15 active:bg-background/20"
      : "hover:bg-tint-field active:bg-tint-strong";
  const dividerClass = () => (props.inverted ? "border-background/15" : "border-border/50");
  const checkboxIndicatorClass = () =>
    props.inverted
      ? "w-4 h-4 rounded-[5px] border border-background/60 items-center justify-center"
      : "w-4 h-4 rounded-[5px] border border-border items-center justify-center";

  const progress = () => computeChecklistProgress(props.spec.items);
  const canAdd = () => props.spec.allow_add !== false && Boolean(props.onAdd);
  const isZh = () => resolvedLocale() === "zh-CN";

  const submitDraft = () => {
    if (composing()) return;
    const trimmed = draft().trim();
    if (!trimmed) return;
    props.onAdd?.(trimmed, props.widgetId);
    draft.set("");
  };

  return (
    <View class="flex-1 min-h-0 justify-between gap-1.5" testID="primitive-checklist">
      <If when={props.spec.items.length > 0}>
        <View class="flex-row items-center justify-end shrink-0">
          <View
            testID="checklist-progress-pill"
            class={`flex-row items-center gap-1 px-2 py-0.5 rounded-full ${pillBg()}`}
          >
            <If when={progress().allDone}>
              <ToneIcon
                name="check"
                size={10}
                class={props.inverted ? "tint-background" : "tint-foreground"}
              />
            </If>
            <Text class={`text-xs font-medium tabular-nums leading-none ${secondaryText()}`}>
              {progress().label}
            </Text>
          </View>
        </View>
      </If>

      <If
        when={props.spec.items.length > 0}
        else={
          <View class="flex-1 items-center justify-center py-2">
            <Text class={`text-sm ${mutedText()}`}>
              {props.spec.empty_text ?? t("widget.checklist.empty")}
            </Text>
          </View>
        }
      >
        <Scroll class="flex-1 min-h-0" contentClass="gap-1">
          <Each of={props.spec.items} key={(item) => item.id}>
            {(item) => (
              <View class={`flex-row items-center gap-2 px-1.5 py-1 rounded-[8px] ${hoverRow()}`}>
                <Checkbox
                  testID={`checklist-item-${item().id}`}
                  checked={item().checked}
                  onChange={(e) =>
                    props.onToggle?.(item().id, e.checked, props.widgetId)
                  }
                  indicatorClass={checkboxIndicatorClass()}
                />
                <If
                  when={Boolean(item().uri)}
                  else={
                    <Text
                      style={{ numberOfLines: 1 }}
                      class={`text-base flex-1 line-clamp-1 truncate ${
                        item().checked ? `line-through ${mutedText()}` : primaryText()
                      }`}
                    >
                      {item().label}
                    </Text>
                  }
                >
                  <Button
                    class="flex-1 min-w-0 items-start"
                    onPress={() => {
                      const target = item().uri;
                      if (target) props.onOpenUri?.(target);
                    }}
                  >
                    <Text
                      style={{ numberOfLines: 1 }}
                      class={`text-base w-full line-clamp-1 truncate ${
                        item().checked ? `line-through ${mutedText()}` : primaryText()
                      }`}
                    >
                      {item().label}
                    </Text>
                  </Button>
                </If>
                <If when={Boolean(item().meta)}>
                  <Text class={`text-xs tabular-nums shrink-0 ${mutedText()}`}>
                    {item().meta ?? ""}
                  </Text>
                </If>
              </View>
            )}
          </Each>
        </Scroll>
      </If>

      <If when={canAdd()}>
        <View class={`pt-1.5 border-t shrink-0 ${dividerClass()}`}>
          <View
            class={`flex-row items-center gap-1.5 min-h-8 px-2 rounded-[8px] border ${inputWellClass()}`}
          >
            <Input
              testID="checklist-add-input"
              value={draft()}
              placeholder={isZh() ? "添加待办，回车提交…" : "Add item, press Enter…"}
              submitBehavior="submit"
              autoCorrect={false}
              spellCheck={false}
              class={`flex-1 text-base ${primaryText()} ${
                props.inverted ? "placeholder:text-background/60" : "placeholder:text-ink-tertiary"
              }`}
              onCompositionChange={({ composing: isComp }) => composing.set(isComp)}
              onChange={({ value }) => draft.set(value)}
              onSubmit={submitDraft}
            />
            <Button
              testID="checklist-add-submit"
              accessibilityLabel={isZh() ? "添加待办" : "Add item"}
              style={MOTION.press}
              class={`w-5 h-5 rounded-[6px] items-center justify-center shrink-0 ${hoverRow()}`}
              onPress={submitDraft}
            >
              <ToneIcon
                name="plus"
                size={12}
                class={props.inverted ? "tint-background/85" : "tint-ink-secondary"}
              />
            </Button>
          </View>
        </View>
      </If>
    </View>
  );
}
