/**
 * ChatEmptyHero — Restrained empty-conversation welcome surface for Agent Chat.
 * Centered title, single-line engine/workspace metadata, and flat fill-step quick prompts
 * (no borders, gradients, glows, or decorative icon boxes).
 */
import { computed, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { AGENT_MOTION } from "./motionPresets";

export interface QuickPromptItem {
  id: string;
  label: string;
  prompt: string;
  hint?: string;
}

export interface ChatEmptyHeroProps {
  greeting: string;
  engineLabel?: string;
  workspaceHint?: string;
  prompts: readonly QuickPromptItem[];
  onSelectPrompt: (prompt: string, item: QuickPromptItem) => void;
  testIDPrefix?: string;
}

export function ChatEmptyHero(props: ChatEmptyHeroProps): JSX.Element {
  const prefix = () => props.testIDPrefix ?? "chat-empty-hero";

  const statusLine = computed<string>(() => {
    const parts: string[] = [];
    const engine = props.engineLabel?.trim();
    const workspace = props.workspaceHint?.trim();
    if (engine) parts.push(engine);
    if (workspace) parts.push(workspace);
    return parts.join(" · ");
  });

  return (
    <View
      testID={prefix()}
      class="grow w-full max-w-[780px] items-center justify-center px-6 py-10 gap-6"
    >
      <View class="w-full max-w-[560px] items-center gap-2">
        <Text
          testID={`${prefix()}-greeting`}
          class="text-2xl font-semibold text-foreground text-center"
        >
          {props.greeting}
        </Text>
        <If when={Boolean(statusLine())}>
          <Text
            testID={`${prefix()}-status`}
            class="text-sm text-ink-tertiary text-center truncate max-w-full"
          >
            {statusLine()}
          </Text>
        </If>
      </View>

      <If when={props.prompts.length > 0}>
        <View
          testID={`${prefix()}-prompts`}
          class="w-full max-w-[640px] flex-row flex-wrap items-stretch justify-center gap-2"
        >
          <Each of={props.prompts} key={(item) => item.id}>
            {(item) => (
              <Button
                testID={`${prefix()}-prompt-${item().id}`}
                accessibilityLabel={item().label}
                style={AGENT_MOTION.press}
                onPress={() => props.onSelectPrompt(item().prompt, item())}
                class="px-3.5 py-2.5 rounded-[12px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-col items-start justify-center gap-0.5 max-w-[290px] focus-visible:outline-2 focus-visible:outline-ring"
              >
                <Text class="text-base font-medium text-foreground truncate max-w-full">
                  {item().label}
                </Text>
                <If when={Boolean(item().hint?.trim())}>
                  <Text class="text-sm text-ink-tertiary truncate max-w-full">
                    {item().hint?.trim() ?? ""}
                  </Text>
                </If>
              </Button>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
