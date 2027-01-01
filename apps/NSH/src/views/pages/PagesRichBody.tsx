/**
 * RichEditor surface with Notion block side handles, floating selection bubble bar,
 * `/` slash command menu, and `[[` WikiLink autocomplete popup extracted from `PageEditorCanvas`.
 * Never snapshots or destructures `props`.
 */
import { type JSX, View } from "nsh";
import {
  RichEditor,
  type RichEditorPastedFiles,
  type RichEditorRef,
  type RichEditorSelection,
  type RichEditorSession,
  setLink,
  setNode,
  toggleMark,
  toggleNode,
  unsetLink,
} from "nsh/base";
import { t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import type { ChromeFontSize } from "../workspace/chrome/WorkspacePageChrome";
import { BlockSideHandles } from "../workspace/editor/BlockSideHandles";
import {
  type BlockTurnIntoTarget,
  deleteBlock,
  duplicateBlock,
  moveBlockDown,
  moveBlockUp,
  turnBlockInto,
} from "../workspace/editor/editorHelpers";
import { editorCopy } from "../workspace/editor/editorI18n";
import { SelectionBubbleBar } from "../workspace/editor/SelectionBubbleBar";
import { SlashMenu } from "../workspace/editor/SlashMenu";
import { WikiLinkPopup } from "../workspace/editor/WikiLinkPopup";
import type { createPageBlockHandles } from "./pagesBlockHandles";
import { buildPageEditorClasses, buildPageEditorStyles } from "./pagesEditorTheme";
import type { createPageOverlays } from "./pagesOverlays";
import type { createPageStarterAndActions } from "./pagesStarterAndActions";

export interface PagesRichBodyProps {
  editorSession: RichEditorSession;
  fontSize: ChromeFontSize;
  hasSelectedPage: boolean;
  editorComposing: boolean;
  overlays: ReturnType<typeof createPageOverlays>;
  blockHandles: ReturnType<typeof createPageBlockHandles>;
  actions: ReturnType<typeof createPageStarterAndActions>;
  onEditorRef: (ref: RichEditorRef | null) => void;
  onRunBubbleCommand: (fn: () => void) => void;
  onHoverBlockPos: (pos: number) => void;
  onScrollViewport: (scrollY: number, viewportHeight: number) => void;
  onSelectionChange: (selection: RichEditorSelection) => void;
  onPasteFiles: (paste: RichEditorPastedFiles) => void;
  onCompositionChange: (composing: boolean) => void;
  onContentChange: () => void;
  onDismissSlash: () => void;
}

export function PagesRichBody(props: PagesRichBodyProps): JSX.Element {
  return (
    <View class="flex-1 min-h-[182px] relative overflow-hidden">
      <RichEditor
        ref={(ref) => props.onEditorRef(ref)}
        class="flex-1"
        editor={props.editorSession}
        editable={true}
        pasteMaxSize={20 * 1024 * 1024}
        placeholder={editorCopy().slashPlaceholderHint}
        accessibilityLabel={t("pages.editorA11y")}
        testID="pages-rich-editor"
        bubbleMenuPlacement="top"
        bubbleMenuOffset={8}
        contentLayer={
          <BlockSideHandles
            visible={props.hasSelectedPage && !props.editorComposing}
            block={props.blockHandles.activeBlock()}
            totalBlocks={props.blockHandles.totalBlocks()}
            top={props.blockHandles.blockHandleTop()}
            dragging={Boolean(props.blockHandles.draggingBlock())}
            dropIndicatorTop={props.blockHandles.dropIndicatorTop()}
            onDragStartBlock={(blk, y) => props.blockHandles.handleDragStartBlock(blk, y)}
            onDragMoveBlock={(y) => props.blockHandles.handleDragMoveBlock(y)}
            onDragEndBlock={() => props.blockHandles.handleDragEndBlock()}
            onAddBlockBelow={(blk) => props.blockHandles.handleBlockAddBelow(blk)}
            onTurnInto={(blk, target: BlockTurnIntoTarget) =>
              props.blockHandles.runBlockOperation(() =>
                turnBlockInto(props.editorSession, blk, target),
              )
            }
            onDuplicate={(blk) =>
              props.blockHandles.runBlockOperation(() => duplicateBlock(props.editorSession, blk))
            }
            onMoveUp={(blk) =>
              props.blockHandles.runBlockOperation(() => moveBlockUp(props.editorSession, blk))
            }
            onMoveDown={(blk) =>
              props.blockHandles.runBlockOperation(() => moveBlockDown(props.editorSession, blk))
            }
            onDelete={(blk) =>
              props.blockHandles.runBlockOperation(() => deleteBlock(props.editorSession, blk))
            }
          />
        }
        bubbleMenu={
          <If when={props.overlays.bubbleMenuVisible()}>
            <SelectionBubbleBar
              format={props.overlays.selectionFormat()}
              selectedText={props.overlays.selectedPlainText()}
              onToggleBold={() =>
                props.onRunBubbleCommand(() => props.editorSession.run(toggleMark("bold")))
              }
              onToggleItalic={() =>
                props.onRunBubbleCommand(() => props.editorSession.run(toggleMark("italic")))
              }
              onToggleStrike={() =>
                props.onRunBubbleCommand(() => props.editorSession.run(toggleMark("strike")))
              }
              onToggleCode={() =>
                props.onRunBubbleCommand(() => props.editorSession.run(toggleMark("code")))
              }
              onSetLink={(href) =>
                props.onRunBubbleCommand(() => props.editorSession.run(setLink({ href })))
              }
              onUnsetLink={() =>
                props.onRunBubbleCommand(() => props.editorSession.run(unsetLink()))
              }
              onTurnIntoH1={() =>
                props.onRunBubbleCommand(() =>
                  props.editorSession.run(toggleNode("heading", "paragraph", { level: 1 })),
                )
              }
              onTurnIntoH2={() =>
                props.onRunBubbleCommand(() =>
                  props.editorSession.run(toggleNode("heading", "paragraph", { level: 2 })),
                )
              }
              onTurnIntoParagraph={() =>
                props.onRunBubbleCommand(() => props.editorSession.run(setNode("paragraph")))
              }
              onAskAi={(action, text) => props.actions.handleSelectionAskAi(action, text)}
              onAiReplace={(text) => props.actions.handleAiReplaceSelection(text)}
              onAiInsertBelow={(text) => props.actions.handleAiInsertBelowSelection(text)}
            />
          </If>
        }
        classes={buildPageEditorClasses(props.fontSize)}
        styles={buildPageEditorStyles(props.fontSize, typographyPrefs())}
        onMouseMove={(e) => {
          try {
            const pos = props.editorSession.posAtPageCoords(e.pagePosition);
            if (typeof pos === "number") props.onHoverBlockPos(pos);
          } catch {
            // ignore before mount
          }
        }}
        onScroll={({ offset, size }) => props.onScrollViewport(offset.y, size.height)}
        onSelectionChange={({ selection }) => props.onSelectionChange(selection)}
        onPasteFiles={({ paste }) => props.onPasteFiles(paste)}
        onCompositionChange={({ composing }) => props.onCompositionChange(composing)}
        onChange={() => props.onContentChange()}
      />

      <If when={props.overlays.slashActive()}>
        <SlashMenu
          commands={props.overlays.slashCommands()}
          activeIndex={props.overlays.slashActiveIndex()}
          query={props.overlays.slashQuery()}
          position={props.overlays.slashPosition()}
          onSelect={(cmdId) => props.overlays.handleExecuteSlashCommand(cmdId)}
          onDismiss={() => props.onDismissSlash()}
        />
      </If>

      <If when={Boolean(props.overlays.wikiTrigger())}>
        <WikiLinkPopup
          candidates={props.overlays.wikiCandidates()}
          activeIndex={props.overlays.wikiActiveIndex()}
          query={props.overlays.wikiTrigger()?.query ?? ""}
          position={props.overlays.wikiPosition()}
          onSelect={(candidate) => props.overlays.handleSelectWikiCandidate(candidate)}
          onDismiss={() => props.overlays.dismissWikiPopup()}
        />
      </If>
    </View>
  );
}
