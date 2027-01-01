/**
 * HomeCommandBar — Elevated 48px floating-paper AI & canvas command bar.
 *
 * Follows Tone UI 90/9/1 progressive disclosure:
 * - Resting empty state stays quiet with zero decorative badges or hint strips
 * - Typing reveals a monochrome route capsule (`快捷指令` / `桌面编排` / `问 AI`)
 * - Prefixing with `/` mounts a monochrome slash command palette via `<If when={...}>`
 * - Preserves `testID="home-ai-bar"`, `home-ai-input`, `home-ai-send-btn`,
 *   and strict CJK IME `onCompositionChange` guard.
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { CanvasLayout, CanvasSourcesResponse } from "../../lib/types";
import { G2, MOTION, ToneIcon } from "../../ui";
import {
  type CanvasIntentResult,
  classifyPromptMode,
  detectCanvasIntent,
  filterSlashCommands,
  type PromptMode,
  type SlashCommandSpec,
} from "./canvasIntentEngine";

export interface HomeCommandBarProps {
  layout: CanvasLayout;
  sources: CanvasSourcesResponse;
  onApplyIntent: (result: CanvasIntentResult) => void;
  onAskAi: (prompt: string) => void;
  placeholder?: string;
}

function isZhLocale(): boolean {
  return resolvedLocale() === "zh-CN";
}

function formatModeLabel(mode: PromptMode): string {
  const zh = isZhLocale();
  if (mode === "slash") return zh ? "快捷指令" : "Command";
  if (mode === "canvas") return zh ? "桌面编排" : "Canvas";
  return zh ? "问 AI" : "Ask AI";
}

export function HomeCommandBar(props: HomeCommandBarProps): JSX.Element {
  const prompt = signal<string>("");
  const focused = signal<boolean>(false);
  const composing = signal<boolean>(false);

  const trimmed = computed(() => prompt().trim());
  const hasInput = computed(() => trimmed().length > 0);
  const isSlashMode = computed(() => trimmed().startsWith("/"));

  const promptMode = computed<PromptMode>(() =>
    classifyPromptMode(prompt(), props.layout, props.sources),
  );

  const slashItems = computed<SlashCommandSpec[]>(() =>
    isSlashMode() ? filterSlashCommands(trimmed()) : [],
  );

  const resolvedPlaceholder = computed(() => {
    if (props.placeholder) return props.placeholder;
    return isZhLocale()
      ? "问 AI 任何问题，输入 / 使用快捷指令，或说“把日程改成 2x2”…"
      : "Ask AI anything, type / for commands, or say \"resize schedule to 2x2\"…";
  });

  const executeSlashCommand = (spec: SlashCommandSpec) => {
    prompt.set("");
    const intent = detectCanvasIntent(spec.command, props.layout, props.sources);
    if (intent) {
      props.onApplyIntent(intent);
    }
  };

  const handleSubmit = () => {
    if (composing()) return;
    const text = trimmed();
    if (!text) return;

    if (text.startsWith("/")) {
      const direct = detectCanvasIntent(text, props.layout, props.sources);
      if (direct) {
        prompt.set("");
        props.onApplyIntent(direct);
        return;
      }
      const matches = filterSlashCommands(text);
      if (matches.length === 1) {
        executeSlashCommand(matches[0]);
        return;
      }
      return;
    }

    prompt.set("");
    const intent = detectCanvasIntent(text, props.layout, props.sources);
    if (intent) {
      props.onApplyIntent(intent);
      return;
    }
    props.onAskAi(text);
  };

  return (
    <View class="gap-1.5">
      {/* Elevated 48px floating-paper input bar */}
      <View
        style={G2}
        class={`h-[48px] rounded-[16px] bg-surface border shadow-tone-s px-3.5 flex-row items-center gap-2.5 ${
          focused() ? "border-ring" : "border-border"
        }`}
        testID="home-ai-bar"
      >
        <ToneIcon name="brain" size={17} class="tint-ink-secondary" />
        <View class="flex-1 min-w-0">
          <Input
            value={prompt()}
            placeholder={resolvedPlaceholder()}
            autoCorrect={false}
            spellCheck={false}
            submitBehavior="submit"
            accessibilityLabel={t("home.aiInputA11y")}
            testID="home-ai-input"
            class="w-full text-sm text-foreground placeholder:text-ink-tertiary"
            onFocus={() => focused.set(true)}
            onBlur={() => focused.set(false)}
            onCompositionChange={({ composing: isComp }) => composing.set(isComp)}
            onChange={({ value }) => prompt.set(value)}
            onSubmit={() => {
              if (composing()) return;
              handleSubmit();
            }}
          />
        </View>

        {/* Progressive disclosure: silent monochrome intent capsule only when typing */}
        <If when={hasInput()}>
          <View
            testID="home-ai-mode-pill"
            class="px-2 py-0.5 rounded-full bg-tint-group flex-row items-center"
          >
            <Text class="text-[11px] font-medium text-ink-secondary">
              {formatModeLabel(promptMode())}
            </Text>
          </View>
        </If>

        <Button
          testID="home-ai-send-btn"
          accessibilityLabel={t("home.aiSend")}
          disabled={!hasInput()}
          style={MOTION.press}
          class={`w-8 h-8 rounded-full items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
            hasInput() ? "bg-foreground" : "bg-tint-group"
          }`}
          onPress={handleSubmit}
        >
          <ToneIcon
            name="chevron-right"
            size={15}
            class={hasInput() ? "tint-background" : "tint-ink-tertiary"}
          />
        </Button>
      </View>

      {/* Monochrome slash command popover mounted strictly via <If when={...}> */}
      <If when={isSlashMode()}>
        <View
          testID="home-slash-menu"
          style={G2}
          class="rounded-[16px] bg-surface border border-border shadow-tone-m p-1.5 gap-0.5"
        >
          <If
            when={slashItems().length > 0}
            else={
              <View class="px-3 py-2">
                <Text class="text-xs text-ink-tertiary">
                  {isZhLocale() ? "未匹配到快捷指令" : "No matching commands"}
                </Text>
              </View>
            }
          >
            <Each of={slashItems()} key={(item) => item.command}>
              {(item) => {
                const label = () => (isZhLocale() ? item().labelZh : item().labelEn);
                const desc = () => (isZhLocale() ? item().descZh : item().descEn);
                return (
                  <Button
                    testID={`home-slash-item-${item().command.slice(1)}`}
                    accessibilityLabel={`${item().command} ${label()}`}
                    style={MOTION.press}
                    class="rounded-[10px] px-2.5 py-2 flex-row items-center justify-between gap-3 hover:bg-tint-field active:bg-tint-field"
                    onPress={() => executeSlashCommand(item())}
                  >
                    <View class="flex-row items-center gap-2 min-w-0">
                      <ToneIcon name={item().icon} size={14} class="tint-ink-secondary" />
                      <View class="px-1.5 py-0.5 rounded-[6px] bg-tint-field">
                        <Text class="text-xs font-medium text-foreground">
                          {item().command}
                        </Text>
                      </View>
                      <Text class="text-xs font-medium text-foreground truncate">
                        {label()}
                      </Text>
                    </View>
                    <Text class="text-[11px] text-ink-tertiary truncate">
                      {desc()}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </If>
        </View>
      </If>
    </View>
  );
}
