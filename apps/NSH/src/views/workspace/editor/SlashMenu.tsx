/**
 * SlashMenu — Restrained Tone UI `/` block command palette for `RichEditor`.
 * Supports keyboard navigation (`↑`/`↓`/`Enter`/`Esc`) and mouse selection.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { G2, MOTION, ToneIcon } from "../../../ui";
import type { SlashCommandDef, SlashCommandId } from "./editorHelpers";
import { editorCopy } from "./editorI18n";

export interface SlashMenuProps {
  commands: readonly SlashCommandDef[];
  activeIndex: number;
  query: string;
  position?: { top: number; left: number };
  onSelect: (id: SlashCommandId) => void;
  onDismiss: () => void;
}

export function SlashMenu(props: SlashMenuProps): JSX.Element {
  const pos = () => props.position ?? { top: 40, left: 16 };

  return (
    <View
      testID="editor-slash-menu"
      style={{
        ...MOTION.popover,
        position: "absolute",
        top: pos().top,
        left: pos().left,
        zIndex: 40,
      }}
      class="w-[272px] bg-popover border border-border rounded-[12px] shadow-md overflow-hidden flex-col"
    >
      <View class="px-3 py-1.5 border-b border-border flex-row items-center justify-between gap-2">
        <Text class="text-xs font-medium text-ink-tertiary">{editorCopy().slashHeader}</Text>
        <If when={Boolean(props.query.trim())}>
          <Text class="text-xs font-mono text-ink-secondary truncate" testID="editor-slash-query">
            {`/${props.query}`}
          </Text>
        </If>
      </View>

      <If
        when={props.commands.length > 0}
        else={
          <View class="px-3 py-4 items-center justify-center" testID="editor-slash-empty">
            <Text class="text-xs text-ink-tertiary">{editorCopy().slashEmpty}</Text>
          </View>
        }
      >
        <Scroll class="max-h-[300px]" contentClass="p-1.5 gap-0.5">
          <Each of={props.commands} key={(item) => item.id}>
            {(item, index) => {
              const isSelected = () => index() === props.activeIndex;
              return (
                <Button
                  testID={`editor-slash-item-${item().id}`}
                  accessibilityLabel={editorCopy()[item().titleKey]}
                  selected={isSelected()}
                  style={MOTION.hover}
                  class={`flex-row items-center gap-2.5 px-2 py-1.5 rounded-[8px] focus-visible:outline-2 focus-visible:outline-ring ${
                    isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                  onPress={() => props.onSelect(item().id)}
                >
                  <View
                    style={G2}
                    class="h-7 w-7 rounded-[6px] bg-tint-field border border-border items-center justify-center shrink-0"
                  >
                    <ToneIcon
                      name={item().icon}
                      size={14}
                      class={isSelected() ? "tint-foreground" : "tint-ink-secondary"}
                    />
                  </View>
                  <View class="flex-1 flex-col gap-0.5 min-w-0">
                    <Text class="text-base font-medium text-foreground truncate">
                      {editorCopy()[item().titleKey]}
                    </Text>
                    <Text class="text-sm text-ink-tertiary truncate">
                      {editorCopy()[item().descKey]}
                    </Text>
                  </View>
                </Button>
              );
            }}
          </Each>
        </Scroll>
      </If>

      <View class="px-3 py-1.5 border-t border-border bg-surface flex-row items-center justify-between">
        <Text class="text-xs text-ink-tertiary">{editorCopy().slashHint}</Text>
      </View>
    </View>
  );
}
