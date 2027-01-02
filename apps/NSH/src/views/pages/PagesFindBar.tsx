/**
 * W18: In-page Find & Replace bar (`⌘F`) extracted from `PageEditorCanvas`.
 * Purely presentational: the parent owns the query signals and editor commands.
 * IME composition flags are local so CJK input never triggers search mid-composition.
 */
import { type JSX, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../lib/i18n";
import { G2, MOTION, ToneIcon } from "../../ui";
import { editorCopy } from "../workspace/editor/editorI18n";

export interface PagesFindBarProps {
  findQuery: string;
  replaceQuery: string;
  replaceRowOpen: boolean;
  onFindQueryChange: (value: string) => void;
  onReplaceQueryChange: (value: string) => void;
  onApplyQuery: (find: string, replace: string) => void;
  onFindNext: () => void;
  onFindPrev: () => void;
  onReplaceNext: () => void;
  onReplaceAll: () => void;
  onToggleReplaceRow: () => void;
  onClose: () => void;
}

export function PagesFindBar(props: PagesFindBarProps): JSX.Element {
  let findComposing = false;
  let replaceComposing = false;

  return (
    <View
      testID="pages-find-bar"
      style={{ ...G2, ...MOTION.popover }}
      class="mb-2 ml-12 mr-2 p-2 rounded-[10px] bg-popover border border-border shadow-tone-m flex-col gap-1.5"
    >
      <View class="flex-row items-center gap-1.5">
        <ToneIcon name="search" size={13} class="tint-ink-tertiary" />
        <Input
          value={props.findQuery}
          placeholder={t("pages.filterPlaceholder")}
          accessibilityLabel={t("pages.search")}
          autoFocus={true}
          testID="pages-find-input"
          class="flex-1 h-8 px-2 rounded-[6px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
          onCompositionChange={({ composing }) => {
            findComposing = composing;
            if (!composing) props.onApplyQuery(props.findQuery, props.replaceQuery);
          }}
          onChange={({ value }) => {
            props.onFindQueryChange(value);
            if (!findComposing) props.onApplyQuery(value, props.replaceQuery);
          }}
          onSubmit={() => {
            if (findComposing) return;
            props.onFindNext();
          }}
        />
        <Button
          testID="pages-find-prev"
          accessibilityLabel="Previous match"
          style={MOTION.press}
          class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field"
          onPress={() => props.onFindPrev()}
        >
          <ToneIcon name="chevron-up" size={14} class="tint-ink-secondary" />
        </Button>
        <Button
          testID="pages-find-next"
          accessibilityLabel="Next match"
          style={MOTION.press}
          class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field"
          onPress={() => props.onFindNext()}
        >
          <ToneIcon name="chevron-down" size={14} class="tint-ink-secondary" />
        </Button>
        <Button
          testID="pages-find-toggle-replace"
          accessibilityLabel={editorCopy().aiReplace}
          selected={props.replaceRowOpen}
          style={MOTION.press}
          class={`h-8 px-2 rounded-[6px] items-center justify-center ${
            props.replaceRowOpen ? "bg-tint-strong" : "hover:bg-tint-field"
          }`}
          onPress={() => props.onToggleReplaceRow()}
        >
          <Text class="text-base text-ink-secondary">{editorCopy().aiReplace}</Text>
        </Button>
        <Button
          testID="pages-find-close"
          accessibilityLabel={t("common.close")}
          style={MOTION.press}
          class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field"
          onPress={() => props.onClose()}
        >
          <ToneIcon name="x" size={14} class="tint-ink-secondary" />
        </Button>
      </View>

      <If when={props.replaceRowOpen}>
        <View class="flex-row items-center gap-1.5 pl-5">
          <Input
            value={props.replaceQuery}
            placeholder={editorCopy().aiReplace}
            accessibilityLabel={editorCopy().aiReplace}
            testID="pages-replace-input"
            class="flex-1 h-8 px-2 rounded-[6px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
            onCompositionChange={({ composing }) => {
              replaceComposing = composing;
              if (!composing) props.onApplyQuery(props.findQuery, props.replaceQuery);
            }}
            onChange={({ value }) => {
              props.onReplaceQueryChange(value);
              if (!replaceComposing) props.onApplyQuery(props.findQuery, value);
            }}
            onSubmit={() => {
              if (replaceComposing) return;
              props.onReplaceNext();
            }}
          />
          <Button
            testID="pages-replace-one"
            style={MOTION.press}
            class="h-8 px-2.5 rounded-[6px] bg-tint-field hover:bg-tint-strong items-center justify-center"
            onPress={() => props.onReplaceNext()}
          >
            <Text class="text-base text-foreground">{editorCopy().aiReplace}</Text>
          </Button>
          <Button
            testID="pages-replace-all"
            style={MOTION.press}
            class="h-8 px-2.5 rounded-[6px] bg-tint-field hover:bg-tint-strong items-center justify-center"
            onPress={() => props.onReplaceAll()}
          >
            <Text class="text-base text-foreground">All</Text>
          </Button>
        </View>
      </If>
    </View>
  );
}
