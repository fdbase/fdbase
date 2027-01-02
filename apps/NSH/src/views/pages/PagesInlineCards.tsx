/**
 * W16 / W17 / W25 / W26 inline live cards strip (fdb-embeds, Mermaid, LaTeX, images)
 * extracted from `PageEditorCanvas`. Props are read reactively (never destructured).
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import { activeSpace, activeSpaceId } from "../../lib/store";
import { G2, MOTION, ToneIcon } from "../../ui";
import {
  type EmbedFileData,
  EmbedNodeView,
  type EmbedTableData,
  type FdbEmbedSpec,
} from "../workspace/editor/EmbedNodeView";
import type {
  LatexMathBlockItem,
  MarkdownImageDirective,
  MermaidBlockItem,
  ParsedFdbEmbedBlock,
} from "../workspace/editor/editorHelpers";
import { editorCopy } from "../workspace/editor/editorI18n";

export interface PagesInlineCardsProps {
  embedBlocks: ParsedFdbEmbedBlock[];
  mermaidBlocks: MermaidBlockItem[];
  mathBlocks: LatexMathBlockItem[];
  imageDirectives: MarkdownImageDirective[];
  embedTableCache: Record<string, EmbedTableData>;
  embedFileCache: Record<string, EmbedFileData>;
  embedAuthFailed: Record<string, boolean>;
  onOpenEmbedUri?: (uri: string) => void;
  onOpenImage: (image: MarkdownImageDirective) => void;
}

export function PagesInlineCards(props: PagesInlineCardsProps): JSX.Element {
  return (
    <If
      when={
        props.embedBlocks.length > 0 ||
        props.mermaidBlocks.length > 0 ||
        props.mathBlocks.length > 0 ||
        props.imageDirectives.length > 0
      }
    >
      <Scroll
        testID="pages-inline-rich-cards"
        class="pl-12 pr-2 pt-2 border-t border-border/60 shrink min-h-0 max-h-[420px]"
        contentClass="flex-col gap-2 pb-4"
      >
        <Each of={props.embedBlocks} key={(b) => `${b.index}-${b.kind}-${b.id}`}>
          {(blk) => {
            const spec = (): FdbEmbedSpec => ({
              kind: blk().kind,
              id: blk().id,
              spaceId: blk().spaceId ?? activeSpaceId(),
              uri: blk().uri,
              view: blk().view,
              filter: blk().filter,
              title: blk().title,
              pluginId: blk().pluginId,
            });
            const enabledPlugins = () => activeSpace()?.enabled_plugins;
            const isPluginEnabled = () => {
              const pid = blk().pluginId;
              const list = enabledPlugins();
              if (!pid || !list) return true;
              return list.includes(pid);
            };
            const isUnauth = () => Boolean(props.embedAuthFailed[`${blk().kind}:${blk().id}`]);
            return (
              <EmbedNodeView
                spec={spec()}
                pluginEnabled={isPluginEnabled()}
                unauthorized={isUnauth()}
                tableData={
                  blk().kind === "table" && blk().id
                    ? (props.embedTableCache[blk().id] ?? null)
                    : null
                }
                fileData={
                  blk().kind === "file" && blk().id
                    ? (props.embedFileCache[blk().id] ?? null)
                    : null
                }
                onOpenFull={(s) => {
                  const uri = s.uri ?? `fdb://${s.spaceId ?? activeSpaceId()}/${s.kind}/${s.id}`;
                  props.onOpenEmbedUri?.(uri);
                }}
                onToggleTableRow={(rowId, nextChecked) => {
                  const tid = blk().id;
                  if (!tid) return;
                  void apiClient
                    .updateTableRecord(tid, rowId, { cells: { done: nextChecked } })
                    .catch(() => {});
                }}
              />
            );
          }}
        </Each>

        <Each of={props.mermaidBlocks} key={(m) => `mermaid-${m.index}`}>
          {(dia) => (
            <View
              testID={`pages-mermaid-preview-${dia().index}`}
              style={G2}
              class="rounded-[10px] border border-border bg-surface p-3 flex-col gap-1.5"
            >
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-1.5">
                  <ToneIcon name="workflow" size={14} class="tint-ink-secondary" />
                  <Text class="text-base font-medium text-foreground">
                    {`Mermaid · ${dia().diagramType}`}
                  </Text>
                </View>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {`${dia().nodeCount} nodes · ${dia().edgeCount} edges`}
                </Text>
              </View>
              <Text class="text-sm font-mono text-ink-secondary">{dia().source}</Text>
            </View>
          )}
        </Each>

        <Each of={props.mathBlocks} key={(m) => `math-${m.index}`}>
          {(eq) => (
            <View
              testID={`pages-math-preview-${eq().index}`}
              style={G2}
              class="rounded-[10px] border border-border bg-surface px-3 py-2 flex-row items-center gap-2"
            >
              <ToneIcon name="sigma" size={14} class="tint-ink-secondary" />
              <Text class="text-sm font-mono text-foreground flex-1">{eq().expression}</Text>
            </View>
          )}
        </Each>

        <If when={props.imageDirectives.length > 0}>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Each of={props.imageDirectives} key={(img, i) => `${i}-${img.url}`}>
              {(img, idx) => (
                <Button
                  testID={`pages-image-lightbox-trigger-${idx()}`}
                  accessibilityLabel={img().caption || editorCopy().imageLightboxTitle}
                  style={MOTION.press}
                  class="h-8 px-2.5 rounded-[7px] bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
                  onPress={() => props.onOpenImage(img())}
                >
                  <ToneIcon name="image" size={13} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground truncate max-w-[180px]">
                    {img().caption || editorCopy().imageLightboxTitle}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </If>
      </Scroll>
    </If>
  );
}
