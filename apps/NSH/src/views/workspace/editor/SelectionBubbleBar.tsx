/**
 * SelectionBubbleBar — Native `RichEditor` `bubbleMenu` floating format bar.
 * Restrained Tone UI bar supporting H1 / H2 / Paragraph, Bold / Italic / Strike / Inline Code / Link.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { G2, MOTION } from "../../../ui";
import { normalizeLinkHref, type SelectionFormatState } from "./editorHelpers";
import { editorCopy } from "./editorI18n";

export interface SelectionBubbleBarProps {
  format: SelectionFormatState;
  onToggleBold: () => void;
  onToggleItalic: () => void;
  onToggleStrike: () => void;
  onToggleCode: () => void;
  onSetLink: (href: string) => void;
  onUnsetLink: () => void;
  onTurnIntoH1: () => void;
  onTurnIntoH2: () => void;
  onTurnIntoParagraph: () => void;
}

export function SelectionBubbleBar(props: SelectionBubbleBarProps): JSX.Element {
  const linkEditing = signal<boolean>(false);
  const linkInputRaw = signal<string>("");
  const linkError = signal<string | null>(null);
  let linkComposing = false;

  const openLinkEditor = () => {
    if (props.format.link) {
      props.onUnsetLink();
      linkEditing.set(false);
      linkError.set(null);
      return;
    }
    linkInputRaw.set(props.format.linkHref || "");
    linkError.set(null);
    linkEditing.set(true);
  };

  const applyLink = () => {
    if (linkComposing) return;
    const normalized = normalizeLinkHref(linkInputRaw());
    if (!normalized) {
      linkError.set(editorCopy().bubbleLinkInvalid);
      return;
    }
    props.onSetLink(normalized);
    linkEditing.set(false);
    linkInputRaw.set("");
    linkError.set(null);
  };

  const btnClass = (active: boolean) =>
    `h-7 min-w-[28px] px-2 rounded-[6px] items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
      active
        ? "bg-tint-strong text-foreground"
        : "bg-transparent hover:bg-tint-field text-ink-secondary"
    }`;

  return (
    <View
      testID="editor-bubble-bar"
      style={{ ...G2, ...MOTION.popover }}
      class="bg-popover border border-border rounded-[10px] p-1 shadow-md flex-col gap-1"
    >
      <View class="flex-row items-center gap-0.5">
        <Button
          testID="bubble-h1"
          accessibilityLabel={editorCopy().bubbleH1}
          selected={props.format.headingLevel === 1}
          style={MOTION.press}
          class={btnClass(props.format.headingLevel === 1)}
          onPress={props.onTurnIntoH1}
        >
          <Text
            class={`text-xs font-semibold ${props.format.headingLevel === 1 ? "text-foreground" : "text-ink-secondary"}`}
          >
            H1
          </Text>
        </Button>

        <Button
          testID="bubble-h2"
          accessibilityLabel={editorCopy().bubbleH2}
          selected={props.format.headingLevel === 2}
          style={MOTION.press}
          class={btnClass(props.format.headingLevel === 2)}
          onPress={props.onTurnIntoH2}
        >
          <Text
            class={`text-xs font-semibold ${props.format.headingLevel === 2 ? "text-foreground" : "text-ink-secondary"}`}
          >
            H2
          </Text>
        </Button>

        <Button
          testID="bubble-paragraph"
          accessibilityLabel={editorCopy().bubbleParagraph}
          selected={props.format.headingLevel === 0}
          style={MOTION.press}
          class={btnClass(props.format.headingLevel === 0)}
          onPress={props.onTurnIntoParagraph}
        >
          <Text
            class={`text-xs font-medium ${props.format.headingLevel === 0 ? "text-foreground" : "text-ink-secondary"}`}
          >
            P
          </Text>
        </Button>

        <View class="w-[1px] h-4 bg-border mx-1" />

        <Button
          testID="bubble-bold"
          accessibilityLabel={editorCopy().bubbleBold}
          selected={props.format.bold}
          style={MOTION.press}
          class={btnClass(props.format.bold)}
          onPress={props.onToggleBold}
        >
          <Text
            class={`text-xs font-semibold ${props.format.bold ? "text-foreground" : "text-ink-secondary"}`}
          >
            B
          </Text>
        </Button>

        <Button
          testID="bubble-italic"
          accessibilityLabel={editorCopy().bubbleItalic}
          selected={props.format.italic}
          style={MOTION.press}
          class={btnClass(props.format.italic)}
          onPress={props.onToggleItalic}
        >
          <Text
            class={`text-xs italic font-medium ${props.format.italic ? "text-foreground" : "text-ink-secondary"}`}
          >
            I
          </Text>
        </Button>

        <Button
          testID="bubble-strike"
          accessibilityLabel={editorCopy().bubbleStrike}
          selected={props.format.strike}
          style={MOTION.press}
          class={btnClass(props.format.strike)}
          onPress={props.onToggleStrike}
        >
          <Text
            class={`text-xs line-through font-medium ${props.format.strike ? "text-foreground" : "text-ink-secondary"}`}
          >
            S
          </Text>
        </Button>

        <Button
          testID="bubble-code"
          accessibilityLabel={editorCopy().bubbleCode}
          selected={props.format.code}
          style={MOTION.press}
          class={btnClass(props.format.code)}
          onPress={props.onToggleCode}
        >
          <Text
            class={`text-xs font-mono font-medium ${props.format.code ? "text-foreground" : "text-ink-secondary"}`}
          >
            {"</>"}
          </Text>
        </Button>

        <View class="w-[1px] h-4 bg-border mx-1" />

        <Button
          testID="bubble-link"
          accessibilityLabel={props.format.link ? editorCopy().bubbleUnlink : editorCopy().bubbleLink}
          selected={props.format.link || linkEditing()}
          style={MOTION.press}
          class={btnClass(props.format.link || linkEditing())}
          onPress={openLinkEditor}
        >
          <Text
            class={`text-xs font-medium ${props.format.link ? "text-cobalt" : "text-ink-secondary"}`}
          >
            Link
          </Text>
        </Button>
      </View>

      <If when={linkEditing()}>
        <View
          testID="bubble-link-row"
          class="flex-row items-center gap-1.5 pt-1 border-t border-border px-0.5"
        >
          <Input
            value={linkInputRaw()}
            placeholder={editorCopy().bubbleLinkPlaceholder}
            accessibilityLabel={editorCopy().bubbleLink}
            autoFocus={true}
            testID="bubble-link-input"
            class="h-7 w-[210px] px-2 rounded-[6px] bg-tint-field border border-input text-xs text-foreground placeholder:text-ink-tertiary"
            onCompositionChange={({ composing }) => {
              linkComposing = composing;
            }}
            onChange={({ value }) => {
              linkInputRaw.set(value);
              if (linkError()) linkError.set(null);
            }}
            onSubmit={applyLink}
          />
          <Button
            testID="bubble-link-apply"
            accessibilityLabel={editorCopy().bubbleLinkApply}
            style={MOTION.press}
            class="h-7 px-2.5 rounded-[6px] bg-primary items-center justify-center active:scale-[0.97]"
            onPress={applyLink}
          >
            <Text class="text-xs font-medium text-primary-foreground">
              {editorCopy().bubbleLinkApply}
            </Text>
          </Button>
        </View>
        <If when={Boolean(linkError())}>
          <Text class="text-xs text-destructive px-1" testID="bubble-link-error">
            {linkError() ?? ""}
          </Text>
        </If>
      </If>
    </View>
  );
}
