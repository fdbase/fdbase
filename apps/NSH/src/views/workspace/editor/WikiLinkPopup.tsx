/**
 * WikiLinkPopup — Restrained Tone UI `[[` page autocomplete overlay for `RichEditor`.
 * Lists matching space pages and supports keyboard navigation (`↑`/`↓`/`Enter`/`Esc`) and click.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { MOTION, ToneIcon } from "../../../ui";
import type { WikiLinkCandidate } from "./editorHelpers";
import { editorCopy } from "./editorI18n";

export interface WikiLinkPopupProps {
  candidates: readonly WikiLinkCandidate[];
  activeIndex: number;
  query: string;
  position?: { top: number; left: number };
  onSelect: (candidate: WikiLinkCandidate) => void;
  onDismiss: () => void;
}

export function WikiLinkPopup(props: WikiLinkPopupProps): JSX.Element {
  const pos = () => props.position ?? { top: 40, left: 16 };

  return (
    <View
      testID="editor-wikilink-popup"
      style={{
        ...MOTION.popover,
        position: "absolute",
        top: pos().top,
        left: pos().left,
        zIndex: 40,
      }}
      class="w-[268px] bg-popover border border-border rounded-[12px] shadow-md overflow-hidden flex-col"
    >
      <View class="px-3 py-1.5 border-b border-border flex-row items-center justify-between gap-2">
        <Text class="text-sm font-medium text-ink-tertiary">{editorCopy().wikiHeader}</Text>
        <If when={Boolean(props.query.trim())}>
          <Text class="text-xs font-mono text-ink-secondary truncate" testID="editor-wikilink-query">
            {`[[${props.query}`}
          </Text>
        </If>
      </View>

      <If
        when={props.candidates.length > 0}
        else={
          <View class="px-3 py-4 items-center justify-center" testID="editor-wikilink-empty">
            <Text class="text-sm text-ink-tertiary">{editorCopy().wikiEmpty}</Text>
          </View>
        }
      >
        <Scroll class="max-h-[240px]" contentClass="p-1.5 gap-0.5">
          <Each of={props.candidates} key={(item) => item.id}>
            {(item, index) => {
              const isSelected = () => index() === props.activeIndex;
              return (
                <Button
                  testID={`editor-wikilink-item-${item().id}`}
                  accessibilityLabel={`[[${item().title}]]`}
                  selected={isSelected()}
                  style={MOTION.hover}
                  class={`flex-row items-center gap-2 px-2.5 py-1.5 rounded-[8px] focus-visible:outline-2 focus-visible:outline-ring ${
                    isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                  onPress={() => props.onSelect(item())}
                >
                  <ToneIcon
                    name={item().isCreateOption ? "plus" : "file-text"}
                    size={14}
                    class="tint-ink-secondary"
                  />
                  <View class="flex-1 flex-col min-w-0">
                    <Text class="text-base font-medium text-foreground truncate">
                      {item().isCreateOption
                        ? `${editorCopy().wikiCreatePrefix} [[${item().title}]]`
                        : item().title}
                    </Text>
                    <If when={!item().isCreateOption}>
                      <Text class="text-sm text-ink-tertiary truncate">
                        {item().folderTitle ?? editorCopy().wikiRootFolder}
                      </Text>
                    </If>
                  </View>
                </Button>
              );
            }}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}
