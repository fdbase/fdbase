/**
 * SlashCommandPopover — Floating `/` quick-command selector popover for `ZCodeComposer`.
 * - Conditional mount via `<If when={...}>` at call site (NSH v0.12 invariant).
 * - Strictly obeys Tone UI 90/9/1: solid `bg-panel`, `border-outline`, `shadow-tone-m`,
 *   monochrome ink hierarchy, keyboard `activeIndex` highlight, and click trigger.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ToneIcon, type ToneIconName } from "../../ui";
import { isToneIconName } from "../../ui/ToneIcon";
import { AGENT_MOTION, G2 } from "./motionPresets";

export interface ComposerSlashCommand {
  id: string;
  command: string;
  title: string;
  description: string;
  icon?: ToneIconName | string;
  shortcut?: string;
}

export interface SlashCommandPopoverProps {
  commands: readonly ComposerSlashCommand[];
  activeIndex: number;
  query?: string;
  testID?: string;
  testIDPrefix?: string;
  onSelect: (command: ComposerSlashCommand) => void;
}

function normalizeSlashCommand(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function resolveCommandIcon(icon?: ToneIconName | string): ToneIconName {
  if (icon && isToneIconName(icon)) {
    return icon;
  }
  return "terminal";
}

export function SlashCommandPopover(props: SlashCommandPopoverProps): JSX.Element {
  const prefix = () => props.testIDPrefix ?? "composer";
  const isZh = () => resolvedLocale() === "zh-CN";

  return (
    <View
      testID={props.testID ?? `${prefix()}-slash-picker`}
      style={AGENT_MOTION.popover}
      class="w-full max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
    >
      <View class="px-2.5 py-1 flex-row items-center justify-between gap-2">
        <Text class="text-[11px] font-medium text-ink-tertiary">
          {isZh() ? "快捷命令" : "Commands"}
        </Text>
        <Text class="text-[11px] text-ink-tertiary tabular-nums">
          {String(props.commands.length)}
        </Text>
      </View>

      <If
        when={props.commands.length > 0}
        else={
          <View
            testID={`${prefix()}-slash-empty`}
            class="px-3 py-3 items-center"
          >
            <Text class="text-xs text-ink-tertiary">
              {isZh() ? "无匹配命令" : "No matching commands"}
            </Text>
          </View>
        }
      >
        <Scroll class="max-h-[240px]" contentClass="gap-0.5">
          <Each of={props.commands} key={(item) => item.id}>
            {(item, idx) => {
              const isActive = () => props.activeIndex === idx();
              return (
                <Button
                  testID={`${prefix()}-slash-opt-${item().id}`}
                  selected={isActive()}
                  accessibilityLabel={`${normalizeSlashCommand(item().command)} ${item().title}`}
                  style={AGENT_MOTION.hover}
                  onPress={() => props.onSelect(item())}
                  class={`w-full px-2.5 py-1.5 rounded-[8px] flex-row items-center justify-between gap-3 ${
                    isActive() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <View class="flex-row items-center gap-2 flex-1 min-w-0">
                    <View
                      style={G2}
                      class="w-6 h-6 rounded-[6px] bg-tint-field items-center justify-center shrink-0"
                    >
                      <ToneIcon
                        name={resolveCommandIcon(item().icon)}
                        size={13}
                        class={isActive() ? "tint-foreground" : "tint-ink-secondary"}
                      />
                    </View>
                    <Text class="text-xs font-mono font-medium text-foreground shrink-0">
                      {normalizeSlashCommand(item().command)}
                    </Text>
                    <Text class="text-xs font-medium text-foreground shrink-0">
                      {item().title}
                    </Text>
                    <Text class="text-xs text-ink-tertiary truncate flex-1">
                      {item().description}
                    </Text>
                  </View>

                  <If when={Boolean(item().shortcut)}>
                    <View
                      style={G2}
                      class="px-1.5 py-0.5 rounded-[6px] bg-tint-field shrink-0"
                    >
                      <Text class="text-[11px] font-mono text-ink-tertiary tabular-nums">
                        {item().shortcut ?? ""}
                      </Text>
                    </View>
                  </If>
                </Button>
              );
            }}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}
