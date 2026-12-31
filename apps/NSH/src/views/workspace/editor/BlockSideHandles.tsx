/**
 * BlockSideHandles — Notion-grade left-margin `+` and `⋮⋮` handles mounted inside
 * `RichEditor`'s `contentLayer`, aligned frame-accurately via `editorSession.nodeRect(pos)` /
 * `coordsAtPos(pos)` in content-box coordinates so handles scroll 1:1 with document text.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { MOTION, ToneTooltip } from "../../../ui";
import { chromeCopy } from "../chrome/chromeI18n";
import { BlockActionMenu } from "./BlockActionMenu";
import {
  type BlockTurnIntoTarget,
  getBlockTurnIntoKind,
  type TopLevelBlockInfo,
} from "./editorHelpers";

export interface BlockSideHandlesProps {
  visible: boolean;
  block: TopLevelBlockInfo | null;
  totalBlocks: number;
  top: number;
  onAddBlockBelow: (block: TopLevelBlockInfo) => void;
  onTurnInto: (block: TopLevelBlockInfo, target: BlockTurnIntoTarget) => void;
  onDuplicate: (block: TopLevelBlockInfo) => void;
  onMoveUp: (block: TopLevelBlockInfo) => void;
  onMoveDown: (block: TopLevelBlockInfo) => void;
  onDelete: (block: TopLevelBlockInfo) => void;
}

export function BlockSideHandles(props: BlockSideHandlesProps): JSX.Element {
  const menuOpen = signal<boolean>(false);

  const canMoveUp = () => (props.block?.index ?? 0) > 0;
  const canMoveDown = () =>
    props.block !== null && props.block.index < props.totalBlocks - 1;
  const currentKind = () => getBlockTurnIntoKind(props.block);

  return (
    <If when={props.visible && Boolean(props.block)}>
      <View
        testID="editor-block-handles"
        style={{
          position: "absolute",
          top: Math.max(0, props.top),
          left: 2,
          zIndex: 25,
        }}
        class="flex-row items-center gap-0.5"
      >
        {/* `+` Insert block below and open `/` slash menu */}
        <Button
          testID="editor-block-add-btn"
          accessibilityLabel={chromeCopy().blockAddBelow}
          tooltip={<ToneTooltip label={chromeCopy().blockAddBelow} />}
          style={MOTION.press}
          class="h-6 w-5 rounded-[5px] items-center justify-center hover:bg-tint-field active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring"
          onPress={() => {
            const current = props.block;
            if (!current) return;
            menuOpen.set(false);
            props.onAddBlockBelow(current);
          }}
        >
          <Text
            style={{ fontSize: 15, lineHeight: 16 }}
            class="text-ink-tertiary hover:text-foreground"
          >
            +
          </Text>
        </Button>

        {/* `⋮⋮` Block Action Menu Trigger */}
        <Popover
          open={menuOpen()}
          placement="bottom"
          align="start"
          offset={6}
          popupStyle={MOTION.popover}
          popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
          popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
          popupClass="rounded-[12px] bg-popover border border-border shadow-tone-m overflow-hidden"
          onOpenChange={({ open }) => menuOpen.set(open)}
          trigger={
            <Button
              testID="editor-block-menu-btn"
              accessibilityLabel={chromeCopy().blockOpenMenu}
              tooltip={<ToneTooltip label={chromeCopy().blockOpenMenu} />}
              style={MOTION.press}
              class={`h-6 w-5 rounded-[5px] items-center justify-center hover:bg-tint-field active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                menuOpen() ? "bg-tint-strong" : ""
              }`}
            >
              <Text
                style={{ fontSize: 12, lineHeight: 14, letterSpacing: -1 }}
                class="text-ink-tertiary hover:text-foreground"
              >
                ⋮⋮
              </Text>
            </Button>
          }
        >
          <BlockActionMenu
            currentKind={currentKind()}
            canMoveUp={canMoveUp()}
            canMoveDown={canMoveDown()}
            onTurnInto={(target) => {
              const current = props.block;
              menuOpen.set(false);
              if (current) props.onTurnInto(current, target);
            }}
            onDuplicate={() => {
              const current = props.block;
              menuOpen.set(false);
              if (current) props.onDuplicate(current);
            }}
            onMoveUp={() => {
              const current = props.block;
              menuOpen.set(false);
              if (current) props.onMoveUp(current);
            }}
            onMoveDown={() => {
              const current = props.block;
              menuOpen.set(false);
              if (current) props.onMoveDown(current);
            }}
            onDelete={() => {
              const current = props.block;
              menuOpen.set(false);
              if (current) props.onDelete(current);
            }}
          />
        </Popover>
      </View>
    </If>
  );
}
