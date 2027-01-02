/**
 * SelectionBubbleBar — Native `RichEditor` `bubbleMenu` floating format bar.
 * Restrained Tone UI bar supporting H1 / H2 / Paragraph, Bold / Italic / Strike / Inline Code / Link,
 * plus W27 "Ask AI" (`wand-2`) inline panel with 5 actions, streaming preview, inline diff view,
 * and Replace / Insert below / Discard actions.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { G2, MOTION, ToneIcon } from "../../../ui";
import {
  computeLineDiff,
  normalizeLinkHref,
  type SelectionFormatState,
} from "./editorHelpers";
import { editorCopy, type EditorCopy } from "./editorI18n";

export type SelectionAiAction =
  | "polish"
  | "shorten"
  | "expand"
  | "translate"
  | "extract_tasks";

interface SelectionAiActionDef {
  id: SelectionAiAction;
  labelKey: keyof EditorCopy;
}

export const SELECTION_AI_ACTIONS: readonly SelectionAiActionDef[] = [
  { id: "polish", labelKey: "aiActionPolish" },
  { id: "shorten", labelKey: "aiActionShorten" },
  { id: "expand", labelKey: "aiActionExpand" },
  { id: "translate", labelKey: "aiActionTranslate" },
  { id: "extract_tasks", labelKey: "aiActionExtractTasks" },
] as const;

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
  /** W27: Selected plain text & optional streaming/async/fire-and-forget AI handler. */
  selectedText?: string;
  onAskAi?: (
    action: SelectionAiAction,
    selectedText: string,
  ) => AsyncIterable<string> | Promise<string> | void;
  onAiReplace?: (nextText: string) => void;
  onAiInsertBelow?: (nextText: string) => void;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<string> {
  return (
    value !== null &&
    typeof value === "object" &&
    Symbol.asyncIterator in value &&
    typeof (value as AsyncIterable<string>)[Symbol.asyncIterator] === "function"
  );
}

export function SelectionBubbleBar(props: SelectionBubbleBarProps): JSX.Element {
  const linkEditing = signal<boolean>(false);
  const linkInputRaw = signal<string>("");
  const linkError = signal<string | null>(null);
  let linkComposing = false;

  // W27 Ask AI inline state
  const aiOpen = signal<boolean>(false);
  const aiActiveAction = signal<SelectionAiAction | null>(null);
  const aiStreaming = signal<boolean>(false);
  const aiOutput = signal<string>("");
  const aiError = signal<string | null>(null);
  let aiRequestSeq = 0;

  const resetAiPanel = () => {
    aiRequestSeq += 1;
    aiStreaming.set(false);
    aiActiveAction.set(null);
    aiOutput.set("");
    aiError.set(null);
    aiOpen.set(false);
  };

  const openLinkEditor = () => {
    if (aiOpen()) resetAiPanel();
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

  const toggleAiPanel = () => {
    if (aiOpen()) {
      resetAiPanel();
      return;
    }
    linkEditing.set(false);
    linkError.set(null);
    aiOpen.set(true);
  };

  const runAiAction = async (action: SelectionAiAction) => {
    if (!props.onAskAi) return;
    const seq = ++aiRequestSeq;
    aiActiveAction.set(action);
    aiStreaming.set(true);
    aiOutput.set("");
    aiError.set(null);

    try {
      const sourceText = props.selectedText ?? "";
      const result = props.onAskAi(action, sourceText);
      if (result === undefined) {
        if (seq === aiRequestSeq) {
          aiStreaming.set(false);
          aiOpen.set(false);
        }
        return;
      }
      if (isAsyncIterable(result)) {
        let acc = "";
        for await (const chunk of result) {
          if (seq !== aiRequestSeq) return;
          acc += chunk;
          aiOutput.set(acc);
        }
      } else {
        const finalText = await result;
        if (seq !== aiRequestSeq) return;
        aiOutput.set(finalText);
      }
      if (seq === aiRequestSeq) {
        aiStreaming.set(false);
      }
    } catch (err) {
      if (seq !== aiRequestSeq) return;
      aiStreaming.set(false);
      aiError.set(err instanceof Error && err.message ? err.message : editorCopy().aiFailed);
    }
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
    `min-h-7 min-w-[30px] px-2 py-0.5 rounded-[6px] items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
      active
        ? "bg-tint-strong text-foreground"
        : "bg-transparent hover:bg-tint-field text-ink-secondary"
    }`;

  const diffLines = () => computeLineDiff(props.selectedText ?? "", aiOutput());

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
            class={`text-base font-semibold ${props.format.headingLevel === 1 ? "text-foreground" : "text-ink-secondary"}`}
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
            class={`text-base font-semibold ${props.format.headingLevel === 2 ? "text-foreground" : "text-ink-secondary"}`}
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
            class={`text-base font-medium ${props.format.headingLevel === 0 ? "text-foreground" : "text-ink-secondary"}`}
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
            class={`text-base font-semibold ${props.format.bold ? "text-foreground" : "text-ink-secondary"}`}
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
            class={`text-base italic font-medium ${props.format.italic ? "text-foreground" : "text-ink-secondary"}`}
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
            class={`text-base line-through font-medium ${props.format.strike ? "text-foreground" : "text-ink-secondary"}`}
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
          <ToneIcon
            name="code"
            size={13}
            class={props.format.code ? "tint-foreground" : "tint-ink-secondary"}
          />
        </Button>

        <View class="w-[1px] h-4 bg-border mx-1" />

        <Button
          testID="bubble-link"
          accessibilityLabel={props.format.link ? editorCopy().bubbleUnlink : editorCopy().bubbleLink}
          selected={props.format.link || linkEditing()}
          style={MOTION.press}
          class={`${btnClass(props.format.link || linkEditing())} flex-row gap-1`}
          onPress={openLinkEditor}
        >
          <ToneIcon
            name="link"
            size={13}
            class={props.format.link ? "tint-cobalt" : "tint-ink-secondary"}
          />
        </Button>

        <If when={Boolean(props.onAskAi)}>
          <View class="w-[1px] h-4 bg-border mx-1" />
          <Button
            testID="bubble-ask-ai"
            accessibilityLabel={editorCopy().bubbleAskAi}
            selected={aiOpen()}
            style={MOTION.press}
            class={`${btnClass(aiOpen())} flex-row gap-1 px-2`}
            onPress={toggleAiPanel}
          >
            <ToneIcon
              name="wand-2"
              size={13}
              class={aiOpen() ? "tint-foreground" : "tint-ink-secondary"}
            />
            <Text
              class={`text-base font-medium ${aiOpen() ? "text-foreground" : "text-ink-secondary"}`}
            >
              {editorCopy().bubbleAskAi}
            </Text>
          </Button>
        </If>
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
            class="min-h-8 w-[220px] px-2.5 py-1 rounded-[6px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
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
            class="min-h-8 px-3 py-1 rounded-[6px] bg-primary items-center justify-center active:scale-[0.97]"
            onPress={applyLink}
          >
            <Text class="text-base font-medium text-primary-foreground">
              {editorCopy().bubbleLinkApply}
            </Text>
          </Button>
        </View>
        <If when={Boolean(linkError())}>
          <Text class="text-sm text-destructive px-1" testID="bubble-link-error">
            {linkError() ?? ""}
          </Text>
        </If>
      </If>

      <If when={aiOpen() && Boolean(props.onAskAi)}>
        <View
          testID="bubble-ai-panel"
          class="w-[360px] max-w-full pt-1.5 border-t border-border px-1 pb-0.5 flex-col gap-2"
        >
          <View class="flex-row flex-wrap items-center gap-1">
            <Each of={SELECTION_AI_ACTIONS} key={(item) => item.id}>
              {(item) => {
                const isActive = () => aiActiveAction() === item().id;
                return (
                  <Button
                    testID={`bubble-ai-action-${item().id}`}
                    accessibilityLabel={editorCopy()[item().labelKey]}
                    selected={isActive()}
                    disabled={aiStreaming()}
                    style={MOTION.press}
                    class={`min-h-8 px-2.5 py-1 rounded-[6px] items-center justify-center active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring ${
                      isActive()
                        ? "bg-tint-strong border border-outline"
                        : "bg-tint-field hover:bg-tint-strong"
                    }`}
                    onPress={() => void runAiAction(item().id)}
                  >
                    <Text class="text-base font-medium text-foreground">
                      {editorCopy()[item().labelKey]}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>

          <If when={aiStreaming() || Boolean(aiOutput()) || Boolean(aiError())}>
            <View
              testID="bubble-ai-preview"
              class="rounded-[8px] bg-surface border border-border p-2.5 flex-col gap-2"
            >
              <If when={aiStreaming()}>
                <View class="flex-row items-center gap-1.5">
                  <ToneIcon name="sparkles" size={12} class="tint-ink-secondary" />
                  <Text class="text-sm text-ink-secondary" testID="bubble-ai-streaming">
                    {editorCopy().aiGenerating}
                  </Text>
                </View>
              </If>

              <If when={Boolean(aiError())}>
                <Text class="text-sm text-destructive" testID="bubble-ai-error">
                  {aiError() ?? ""}
                </Text>
              </If>

              <If when={Boolean(aiOutput())}>
                <Scroll class="max-h-[160px]" contentClass="gap-1">
                  <View testID="bubble-ai-diff" class="flex-col gap-0.5">
                    <Each of={diffLines()} key={(line, i) => `${line.kind}-${i}`}>
                      {(line) => {
                        const isRemoved = () => line().kind === "removed";
                        const isAdded = () => line().kind === "added";
                        return (
                          <View
                            class={`px-1.5 py-0.5 rounded-[4px] ${
                              isRemoved()
                                ? "bg-destructive/10"
                                : isAdded()
                                  ? "bg-tint-strong"
                                  : "bg-transparent"
                            }`}
                          >
                            <Text
                              class={`text-sm ${
                                isRemoved()
                                  ? "text-destructive line-through"
                                  : isAdded()
                                    ? "text-foreground font-medium"
                                    : "text-ink-secondary"
                              }`}
                            >
                              {`${isRemoved() ? "- " : isAdded() ? "+ " : "  "}${line().text}`}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </Scroll>
              </If>

              <View class="flex-row items-center justify-end gap-1.5 pt-1 border-t border-border">
                <Button
                  testID="bubble-ai-discard"
                  accessibilityLabel={editorCopy().aiDiscard}
                  style={MOTION.press}
                  class="min-h-8 px-2.5 py-1 rounded-[6px] bg-transparent hover:bg-tint-field items-center justify-center active:scale-[0.97]"
                  onPress={resetAiPanel}
                >
                  <Text class="text-base text-ink-secondary">{editorCopy().aiDiscard}</Text>
                </Button>

                <Button
                  testID="bubble-ai-insert-below"
                  accessibilityLabel={editorCopy().aiInsertBelow}
                  disabled={aiStreaming() || !aiOutput().trim()}
                  style={MOTION.press}
                  class="min-h-8 px-2.5 py-1 rounded-[6px] bg-tint-field hover:bg-tint-strong disabled:opacity-45 items-center justify-center active:scale-[0.97]"
                  onPress={() => {
                    const text = aiOutput();
                    if (!text.trim()) return;
                    props.onAiInsertBelow?.(text);
                    resetAiPanel();
                  }}
                >
                  <Text class="text-base font-medium text-foreground">
                    {editorCopy().aiInsertBelow}
                  </Text>
                </Button>

                <Button
                  testID="bubble-ai-replace"
                  accessibilityLabel={editorCopy().aiReplace}
                  disabled={aiStreaming() || !aiOutput().trim()}
                  style={MOTION.press}
                  class="min-h-8 px-2.5 py-1 rounded-[6px] bg-primary disabled:opacity-45 items-center justify-center active:scale-[0.97]"
                  onPress={() => {
                    const text = aiOutput();
                    if (!text.trim()) return;
                    props.onAiReplace?.(text);
                    resetAiPanel();
                  }}
                >
                  <Text class="text-base font-medium text-primary-foreground">
                    {editorCopy().aiReplace}
                  </Text>
                </Button>
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
