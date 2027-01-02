/**
 * SelectionReferenceChip — Removable quoted-passage follow-up chip(s) above `ZCodeComposer`
 * plus the crisp streaming keyboard micro-hint (`Enter` queue / `⌘Enter` steer).
 * - Strictly honors NSH v0.12 TSX rules: PascalCase, `<Text>` for all text, never destructures
 *   props, font sizes `>= 12px`, zero `transition-all`, zero hardcoded Chinese (`t(...)` i18n).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { G2, MOTION, resolveMotionStyle, ToneIcon } from "../../ui";
import type { SelectionReferenceItem } from "./agentTypes";
import {
  appendSelectionReference,
  createSelectionReferenceItem,
  extractSelectionOrPassageText,
  formatSelectionReferencesPrefix,
  prependSelectionReferences,
  removeSelectionReference,
} from "./zcodeCraftModel";

export type { SelectionReferenceItem };
export {
  appendSelectionReference,
  createSelectionReferenceItem,
  extractSelectionOrPassageText,
  formatSelectionReferencesPrefix,
  prependSelectionReferences,
  removeSelectionReference,
};

export interface SelectionReferenceChipProps {
  item: SelectionReferenceItem;
  testIDPrefix?: string;
  onRemove: (id: string) => void;
}

export function SelectionReferenceChip(props: SelectionReferenceChipProps): JSX.Element {
  return (
    <View
      testID={
        props.testIDPrefix
          ? `${props.testIDPrefix}-sel-ref-${props.item.id}`
          : undefined
      }
      style={G2}
      class="max-w-[280px] min-h-7 pl-2.5 pr-1 py-0.5 rounded-full bg-tint-field flex-row items-center gap-1.5"
    >
      <ToneIcon name="quote" size={12} class="tint-cobalt shrink-0" />
      <Text
        testID={
          props.testIDPrefix
            ? `${props.testIDPrefix}-sel-ref-text-${props.item.id}`
            : undefined
        }
        class="text-sm text-foreground truncate flex-1 min-w-0"
      >
        {props.item.excerpt}
      </Text>
      <Button
        testID={
          props.testIDPrefix
            ? `${props.testIDPrefix}-sel-ref-remove-${props.item.id}`
            : undefined
        }
        accessibilityLabel={t("agent.quote.removeRefA11y")}
        style={resolveMotionStyle(MOTION.press)}
        onPress={() => props.onRemove(props.item.id)}
        class="w-5 h-5 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95] shrink-0"
      >
        <ToneIcon name="x" size={11} class="tint-ink-secondary" />
      </Button>
    </View>
  );
}

export interface SelectionReferenceChipStripProps {
  items: readonly SelectionReferenceItem[];
  testIDPrefix: string;
  onRemove: (id: string) => void;
  onClearAll?: () => void;
}

export function SelectionReferenceChipStrip(
  props: SelectionReferenceChipStripProps,
): JSX.Element {
  return (
    <If when={props.items.length > 0}>
      <View
        testID={`${props.testIDPrefix}-sel-ref-strip`}
        class="flex-row flex-wrap items-center gap-1.5 px-1"
      >
        <Each of={[...props.items]} key={(ref) => ref.id}>
          {(ref) => (
            <SelectionReferenceChip
              item={ref()}
              testIDPrefix={props.testIDPrefix}
              onRemove={props.onRemove}
            />
          )}
        </Each>
        <If when={props.items.length > 1 && Boolean(props.onClearAll)}>
          <Button
            testID={`${props.testIDPrefix}-sel-ref-clear-all`}
            accessibilityLabel={t("agent.quote.clearAll")}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => props.onClearAll?.()}
            class="min-h-7 px-2.5 py-0.5 rounded-full bg-transparent hover:bg-tint-field active:scale-[0.97] items-center justify-center shrink-0"
          >
            <Text class="text-sm text-ink-tertiary">{t("agent.quote.clearAll")}</Text>
          </Button>
        </If>
      </View>
    </If>
  );
}

export interface ComposerStreamingHintProps {
  testIDPrefix: string;
  streaming: boolean;
  hidden?: boolean;
  hasEnqueue: boolean;
  hasSteer: boolean;
}

export function ComposerStreamingHint(props: ComposerStreamingHintProps): JSX.Element {
  const hintLabel = () => {
    if (props.hasEnqueue && props.hasSteer) {
      return t("agent.composer.streamQueueSteerHint");
    }
    if (props.hasSteer) {
      return t("agent.composer.streamSteerOnlyHint");
    }
    return t("agent.composer.streamQueueOnlyHint");
  };

  return (
    <If when={props.streaming && !props.hidden && (props.hasEnqueue || props.hasSteer)}>
      <View
        testID={`${props.testIDPrefix}-stream-shortcut-hint`}
        class="px-2 py-0.5 rounded-full bg-tint-field shrink-0"
      >
        <Text class="text-xs text-ink-tertiary tabular-nums">{hintLabel()}</Text>
      </View>
    </If>
  );
}
