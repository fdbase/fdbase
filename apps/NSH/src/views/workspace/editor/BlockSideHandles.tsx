/**
 * BlockSideHandles — Notion-grade left-margin plus and grip handles mounted inside
 * `RichEditor`'s `contentLayer`, vertically centered to the first-line baseline (`h-[24px]`).
 * Supports click-to-open `BlockActionMenu` (Popover driven strictly by `onOpenChange`)
 * and W14 pointer-driven block drag reordering with `BlockDropIndicator`.
 */
import { type JSX, signal, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { MOTION, ToneIcon, ToneTooltip } from "../../../ui";
import { chromeCopy } from "../chrome/chromeI18n";
import { BlockActionMenu } from "./BlockActionMenu";
import {
  type BlockTurnIntoTarget,
  computeBlockHandleBaselineOffset,
  getBlockTurnIntoKind,
  type TopLevelBlockInfo,
} from "./editorHelpers";

const DRAG_ACTIVATION_THRESHOLD_PX = 4;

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
  /** W14: Pointer-driven block drag reorder hooks for RichEditorSession.dragBlock/dragTo/endDrag. */
  onDragStartBlock?: (block: TopLevelBlockInfo, clientY: number) => void;
  onDragMoveBlock?: (clientY: number) => void;
  onDragEndBlock?: () => void;
  dragging?: boolean;
  /** Legacy alias for `dragging`. */
  isDragging?: boolean;
  /** Optional drop indicator line top offset (in contentLayer coordinates) while dragging. */
  dropIndicatorTop?: number | null;
}

export interface BlockDropIndicatorProps {
  visible: boolean;
  top: number;
  left?: number;
  right?: number;
  testID?: string;
}

/** Crisp 2px cobalt drop-target line rendered inside `RichEditor.contentLayer` during block drag (W14). */
export function BlockDropIndicator(props: BlockDropIndicatorProps): JSX.Element {
  return (
    <If when={props.visible}>
      <View
        testID={props.testID ?? "editor-block-drop-indicator"}
        style={{
          position: "absolute",
          top: Math.max(0, props.top),
          left: props.left ?? 48,
          right: props.right ?? 8,
          zIndex: 30,
        }}
        class="flex-row items-center"
      >
        <View class="h-1.5 w-1.5 rounded-full bg-cobalt shrink-0" />
        <View class="h-[2px] flex-1 bg-cobalt rounded-full" />
      </View>
    </If>
  );
}

export function BlockSideHandles(props: BlockSideHandlesProps): JSX.Element {
  const menuOpen = signal<boolean>(false);

  let dragStarted = false;
  let startClientY: number | null = null;

  const isDragging = () => Boolean(props.dragging || props.isDragging);
  const canMoveUp = () => (props.block?.index ?? 0) > 0;
  const canMoveDown = () =>
    props.block !== null && props.block.index < props.totalBlocks - 1;
  const currentKind = () => getBlockTurnIntoKind(props.block);
  const alignedTop = () =>
    Math.max(0, Math.round(props.top + computeBlockHandleBaselineOffset(props.block)));

  const finishDragIfActive = () => {
    if (dragStarted) {
      props.onDragEndBlock?.();
    }
    dragStarted = false;
    startClientY = null;
  };

  return (
    <If when={props.visible && Boolean(props.block)}>
      <View
        testID="editor-block-handles"
        style={{
          position: "absolute",
          top: alignedTop(),
          left: 2,
          zIndex: 25,
        }}
        class="h-[24px] flex-row items-center gap-0.5"
      >
        {/* Insert block below and open `/` slash menu */}
        <Button
          testID="editor-block-add-btn"
          accessibilityLabel={chromeCopy().blockAddBelow}
          tooltip={<ToneTooltip label={chromeCopy().blockAddBelow} />}
          style={MOTION.press}
          class="h-[24px] w-5 rounded-[5px] items-center justify-center hover:bg-tint-field active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring"
          onPress={() => {
            const current = props.block;
            if (!current) return;
            menuOpen.set(false);
            props.onAddBlockBelow(current);
          }}
        >
          <ToneIcon name="plus" size={14} class="tint-ink-tertiary" />
        </Button>

        {/* Block Action Menu Trigger & W14 Drag Handle (strictly no trigger onPress toggle) */}
        <Popover
          open={menuOpen()}
          placement="bottom"
          align="start"
          offset={6}
          popupStyle={MOTION.popover}
          popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
          popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
          popupClass="rounded-[12px] bg-popover border border-border shadow-tone-m overflow-hidden"
          onOpenChange={({ open }) => {
            if (dragStarted || isDragging()) {
              menuOpen.set(false);
              return;
            }
            menuOpen.set(open);
          }}
          trigger={
            <Button
              testID="editor-block-menu-btn"
              accessibilityLabel={chromeCopy().blockOpenMenu}
              tooltip={<ToneTooltip label={chromeCopy().blockOpenMenu} />}
              style={MOTION.press}
              class={`h-[24px] w-5 rounded-[5px] items-center justify-center hover:bg-tint-field active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                isDragging()
                  ? "bg-tint-strong border border-cobalt"
                  : menuOpen()
                    ? "bg-tint-strong"
                    : ""
              }`}
              onMouseMove={(e) => {
                if (!props.onDragStartBlock) return;
                if (e.pressedButton !== "left") {
                  finishDragIfActive();
                  return;
                }
                const clientY = e.pagePosition.y;
                if (startClientY === null) {
                  startClientY = clientY;
                  return;
                }
                if (!dragStarted) {
                  if (Math.abs(clientY - startClientY) >= DRAG_ACTIVATION_THRESHOLD_PX) {
                    const current = props.block;
                    if (!current) return;
                    dragStarted = true;
                    menuOpen.set(false);
                    props.onDragStartBlock(current, clientY);
                  }
                } else {
                  props.onDragMoveBlock?.(clientY);
                }
              }}
              onMouseUp={() => {
                finishDragIfActive();
              }}
            >
              <ToneIcon
                name="grip-vertical"
                size={14}
                class={
                  isDragging()
                    ? "tint-cobalt"
                    : menuOpen()
                      ? "tint-foreground"
                      : "tint-ink-tertiary"
                }
              />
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

      <BlockDropIndicator
        visible={Boolean(isDragging() && typeof props.dropIndicatorTop === "number")}
        top={props.dropIndicatorTop ?? 0}
      />
    </If>
  );
}
