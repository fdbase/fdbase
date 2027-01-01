/**
 * Isolated headless test harness for W2/W4/W8/W14/W27 editor widgets:
 * `EmptyPageStarter`, `BlockSideHandles` + `BlockDropIndicator` + `BlockActionMenu`,
 * and `SelectionBubbleBar` AI inline action menu.
 */
import { mount, signal, Text, View } from "nsh";
import { ToneButton } from "../../../ui";
import { BlockDropIndicator, BlockSideHandles } from "./BlockSideHandles";
import {
  type BlockTurnIntoTarget,
  type SelectionFormatState,
  type TopLevelBlockInfo,
} from "./editorHelpers";
import { EmptyPageStarter, type PageTemplateDef } from "./EmptyPageStarter";
import { type SelectionAiAction, SelectionBubbleBar } from "./SelectionBubbleBar";

const SAMPLE_BLOCK: TopLevelBlockInfo = {
  index: 1,
  pos: 10,
  endPos: 24,
  size: 14,
  node: { type: "paragraph", content: [{ type: "text", text: "Sample block" }] },
  type: "paragraph",
};

const SAMPLE_FORMAT: SelectionFormatState = {
  hasSelection: true,
  bold: false,
  italic: false,
  strike: false,
  code: false,
  link: false,
  linkHref: "",
  headingLevel: 0,
  inCodeBlock: false,
};

function EditorWidgetsTestHarness() {
  const lastStarterEvent = signal<string>("");
  const lastBlockEvent = signal<string>("");
  const lastAiAction = signal<string>("");
  const showAiOnBubble = signal<boolean>(true);
  const dragging = signal<boolean>(false);

  return (
    <View class="flex-1 bg-background p-4 flex-col gap-4" testID="editor-widgets-harness">
      <View class="flex-row items-center gap-2">
        <ToneButton
          label="Toggle AI"
          size="sm"
          variant="ghost"
          testID="widgets-toggle-ai"
          onPress={() => showAiOnBubble.update((v) => !v)}
        />
        <ToneButton
          label="Toggle Drag"
          size="sm"
          variant="ghost"
          testID="widgets-toggle-drag"
          onPress={() => dragging.update((v) => !v)}
        />
        <Text class="text-xs text-ink-tertiary" testID="widgets-starter-log">
          {`starter:${lastStarterEvent()}`}
        </Text>
        <Text class="text-xs text-ink-tertiary" testID="widgets-block-log">
          {`block:${lastBlockEvent()}`}
        </Text>
        <Text class="text-xs text-ink-tertiary" testID="widgets-ai-log">
          {`ai:${lastAiAction()}`}
        </Text>
      </View>

      {/* W4 EmptyPageStarter */}
      <EmptyPageStarter
        onConvertToTable={() => lastStarterEvent.set("table")}
        onUploadFile={() => lastStarterEvent.set("upload")}
        onApplyTemplate={(tpl: PageTemplateDef) => lastStarterEvent.set(`template:${tpl.id}`)}
      />

      {/* W8 + W14 BlockSideHandles & BlockDropIndicator */}
      <View class="relative h-[88px] w-[360px] bg-surface rounded-[8px] border border-border">
        <BlockSideHandles
          visible={true}
          block={SAMPLE_BLOCK}
          totalBlocks={3}
          top={12}
          isDragging={dragging()}
          onAddBlockBelow={(b) => lastBlockEvent.set(`add:${b.index}`)}
          onTurnInto={(_b, target: BlockTurnIntoTarget) => lastBlockEvent.set(`turn:${target}`)}
          onDuplicate={(b) => lastBlockEvent.set(`dup:${b.index}`)}
          onMoveUp={(b) => lastBlockEvent.set(`up:${b.index}`)}
          onMoveDown={(b) => lastBlockEvent.set(`down:${b.index}`)}
          onDelete={(b) => lastBlockEvent.set(`del:${b.index}`)}
          onDragStartBlock={(_blk, _y) => dragging.set(true)}
          onDragEndBlock={() => dragging.set(false)}
        />
        <BlockDropIndicator visible={dragging()} top={52} />
      </View>

      {/* W27 SelectionBubbleBar */}
      <View class="items-start">
        <SelectionBubbleBar
          format={SAMPLE_FORMAT}
          onToggleBold={() => {}}
          onToggleItalic={() => {}}
          onToggleStrike={() => {}}
          onToggleCode={() => {}}
          onSetLink={() => {}}
          onUnsetLink={() => {}}
          onTurnIntoH1={() => {}}
          onTurnIntoH2={() => {}}
          onTurnIntoParagraph={() => {}}
          onAskAi={
            showAiOnBubble()
              ? (action: SelectionAiAction) => lastAiAction.set(action)
              : undefined
          }
        />
      </View>
    </View>
  );
}

mount(EditorWidgetsTestHarness);
