/**
 * BlockActionMenu — Notion-grade block context popover opened from the block drag handle (W2/W8):
 * - Turn into: Paragraph / H1 / H2 / H3 / Bullet / Ordered / Task / Quote / Callout / Toggle / Code
 * - Actions: Duplicate block / Move up / Move down / Delete block
 * Uses crisp monochrome `<ToneIcon>` SVGs with zero Emoji or rough Unicode symbols.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { MOTION, ToneIcon, type ToneIconName } from "../../../ui";
import { chromeCopy } from "../chrome/chromeI18n";
import type { BlockTurnIntoTarget } from "./editorHelpers";
import { editorCopy } from "./editorI18n";

interface TurnIntoOption {
  id: BlockTurnIntoTarget;
  icon: ToneIconName;
  label: () => string;
}

const TURN_INTO_OPTIONS: readonly TurnIntoOption[] = [
  { id: "paragraph", icon: "file-text", label: () => chromeCopy().blockParagraph },
  { id: "h1", icon: "heading-1", label: () => chromeCopy().blockH1 },
  { id: "h2", icon: "heading-2", label: () => chromeCopy().blockH2 },
  { id: "h3", icon: "heading-3", label: () => chromeCopy().blockH3 },
  { id: "bullet", icon: "list", label: () => chromeCopy().blockBullet },
  { id: "ordered", icon: "list-ordered", label: () => chromeCopy().blockOrdered },
  { id: "task", icon: "check-square", label: () => chromeCopy().blockTask },
  { id: "quote", icon: "quote", label: () => chromeCopy().blockQuote },
  { id: "callout", icon: "alert-circle", label: () => editorCopy().blockCallout },
  { id: "toggle", icon: "chevron-right", label: () => editorCopy().blockToggle },
  { id: "code", icon: "code", label: () => chromeCopy().blockCode },
] as const;

export interface BlockActionMenuProps {
  currentKind: BlockTurnIntoTarget | null;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onTurnInto: (target: BlockTurnIntoTarget) => void;
  onDuplicate: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
}

export function BlockActionMenu(props: BlockActionMenuProps): JSX.Element {
  return (
    <View
      testID="block-action-menu"
      class="w-[218px] bg-popover rounded-[12px] overflow-hidden flex-col"
    >
      <View class="px-3 pt-2 pb-1">
        <Text class="text-xs font-medium text-ink-tertiary">{chromeCopy().blockTurnInto}</Text>
      </View>

      <Scroll class="max-h-[248px]" contentClass="px-1.5 pb-1 gap-0.5">
        <Each of={TURN_INTO_OPTIONS} key={(opt) => opt.id}>
          {(opt) => {
            const isCurrent = () => props.currentKind === opt().id;
            return (
              <Button
                testID={`block-action-turn-${opt().id}`}
                accessibilityLabel={opt().label()}
                selected={isCurrent()}
                style={MOTION.hover}
                class={`w-full flex-row items-center gap-2 px-2 py-1.5 rounded-[7px] focus-visible:outline-2 focus-visible:outline-ring ${
                  isCurrent() ? "bg-tint-strong" : "hover:bg-tint-field"
                }`}
                onPress={() => props.onTurnInto(opt().id)}
              >
                <View class="w-5 items-center justify-center shrink-0">
                  <ToneIcon
                    name={opt().icon}
                    size={14}
                    class={isCurrent() ? "tint-foreground" : "tint-ink-secondary"}
                  />
                </View>
                <Text
                  class={`text-base flex-1 truncate ${
                    isCurrent() ? "font-medium text-foreground" : "text-foreground"
                  }`}
                >
                  {opt().label()}
                </Text>
              </Button>
            );
          }}
        </Each>
      </Scroll>

      <View class="h-[1px] bg-border mx-1.5 my-1" />

      <View class="px-1.5 pb-1.5 gap-0.5">
        <Button
          testID="block-action-duplicate"
          accessibilityLabel={chromeCopy().blockDuplicate}
          style={MOTION.hover}
          class="w-full flex-row items-center gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
          onPress={() => props.onDuplicate()}
        >
          <View class="w-5 items-center justify-center shrink-0">
            <ToneIcon name="copy" size={14} class="tint-ink-secondary" />
          </View>
          <Text class="text-base text-foreground">{chromeCopy().blockDuplicate}</Text>
        </Button>

        <Button
          testID="block-action-move-up"
          accessibilityLabel={chromeCopy().blockMoveUp}
          disabled={!props.canMoveUp}
          style={MOTION.hover}
          class="w-full flex-row items-center gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-ring"
          onPress={() => {
            if (props.canMoveUp) props.onMoveUp();
          }}
        >
          <View class="w-5 items-center justify-center shrink-0">
            <ToneIcon name="arrow-up" size={14} class="tint-ink-secondary" />
          </View>
          <Text class="text-base text-foreground">{chromeCopy().blockMoveUp}</Text>
        </Button>

        <Button
          testID="block-action-move-down"
          accessibilityLabel={chromeCopy().blockMoveDown}
          disabled={!props.canMoveDown}
          style={MOTION.hover}
          class="w-full flex-row items-center gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-ring"
          onPress={() => {
            if (props.canMoveDown) props.onMoveDown();
          }}
        >
          <View class="w-5 items-center justify-center shrink-0">
            <ToneIcon name="arrow-down" size={14} class="tint-ink-secondary" />
          </View>
          <Text class="text-base text-foreground">{chromeCopy().blockMoveDown}</Text>
        </Button>

        <View class="h-[1px] bg-border my-1" />

        <Button
          testID="block-action-delete"
          accessibilityLabel={chromeCopy().blockDelete}
          style={MOTION.hover}
          class="w-full flex-row items-center gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
          onPress={() => props.onDelete()}
        >
          <View class="w-5 items-center justify-center shrink-0">
            <ToneIcon name="trash-2" size={14} class="tint-destructive" />
          </View>
          <Text class="text-base text-destructive">{chromeCopy().blockDelete}</Text>
        </Button>
      </View>
    </View>
  );
}
