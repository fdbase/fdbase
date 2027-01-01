/**
 * SlashCommandPopover — Direction-aware `/` (and leading `、` alias) quick-command &
 * Space Skills selector popover for `ZCodeComposer` (ZC-16):
 * - Supports built-in Slash commands + Space Skills groups
 * - Native `<Popover placement="top">` with `directionalPopupClasses` + `onPosition` flip sync
 *   when anchored via `anchor` (0px message-list layout jump), or direct panel mode when unanchored
 * - Strictly obeys Tone UI 90/9/1: solid `bg-panel`, `border-outline`, `shadow-tone-m`,
 *   `text-xs`+ typography, zero Emoji, fill-only icon badges, full zh/en bilingual copy.
 */
import { computed, type JSX, type Placement, Scroll, signal, Text, View, type ViewRef } from "nsh";
import { Button, Popover } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { appearanceMode } from "../../lib/store";
import {
  directionalPopupClasses,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneIcon,
  type ToneIconName,
  ToneScrollFade,
} from "../../ui";
import { isToneIconName } from "../../ui/ToneIcon";

export type ComposerSlashCommandGroup = "builtin" | "skill";

export interface ComposerSlashCommand {
  id: string;
  command: string;
  title: string;
  description: string;
  aliases?: readonly string[];
  icon?: ToneIconName | string;
  shortcut?: string;
  group?: ComposerSlashCommandGroup;
  skillSlug?: string;
}

export interface SlashCommandPopoverProps {
  commands: readonly ComposerSlashCommand[];
  activeIndex: number;
  query?: string;
  /** Optional controlled open state + anchor ref for native direction-aware `<Popover placement="top">`. */
  open?: boolean;
  anchor?: ViewRef | null;
  onDismiss?: () => void;
  testID?: string;
  testIDPrefix?: string;
  onSelect: (command: ComposerSlashCommand) => void;
}

function normalizeSlashCommand(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function resolveCommandIcon(item: ComposerSlashCommand): ToneIconName {
  if (item.icon && isToneIconName(item.icon)) {
    return item.icon;
  }
  return item.group === "skill" ? "sparkles" : "terminal";
}

export function SlashCommandPopover(props: SlashCommandPopoverProps): JSX.Element {
  const popupPlacement = signal<Placement>("top");
  const prefix = () => props.testIDPrefix ?? "composer";
  const isZh = () => resolvedLocale() === "zh-CN";
  const isOpen = () => (props.open !== undefined ? props.open : true);
  const useAnchoredPopover = () => Boolean(props.anchor);

  const builtinCommands = computed<ComposerSlashCommand[]>(() =>
    props.commands.filter((c) => (c.group ?? "builtin") !== "skill"),
  );

  const skillCommands = computed<ComposerSlashCommand[]>(() =>
    props.commands.filter((c) => c.group === "skill"),
  );

  const hasSkillsGroup = computed<boolean>(() => skillCommands().length > 0);

  const resolvedAppearance = (): "light" | "dark" =>
    appearanceMode() === "dark" ? "dark" : "light";

  const renderCommandRow = (item: () => ComposerSlashCommand, globalIdx: () => number) => {
    const isActive = () => props.activeIndex === globalIdx();
    return (
      <Button
        testID={`${prefix()}-slash-opt-${item().id}`}
        selected={isActive()}
        accessibilityLabel={`${normalizeSlashCommand(item().command)} ${item().title}`}
        style={resolveMotionStyle(MOTION.hover)}
        onPress={() => props.onSelect(item())}
        class={`w-full px-2.5 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2.5 ${
          isActive() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
        }`}
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View
            style={G2}
            class="w-6 h-6 rounded-[6px] bg-tint-field items-center justify-center shrink-0"
          >
            <ToneIcon
              name={resolveCommandIcon(item())}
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
            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
              {item().shortcut ?? ""}
            </Text>
          </View>
        </If>
      </Button>
    );
  };

  const renderBody = () => (
    <View
      testID={props.testID ?? `${prefix()}-slash-picker`}
      class="w-full gap-0.5"
    >
      <View class="px-2.5 py-1 flex-row items-center justify-between gap-2">
        <Text class="text-xs font-medium text-ink-tertiary">
          {isZh() ? "快捷命令" : "Commands"}
        </Text>
        <View class="flex-row items-center gap-2 shrink-0">
          <Text class="text-xs font-mono text-ink-tertiary">
            {isZh() ? "Tab 补全 · ⏎ 执行" : "Tab complete · ⏎ run"}
          </Text>
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {String(props.commands.length)}
          </Text>
        </View>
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
        <View class="relative">
          <Scroll class="max-h-[248px]" contentClass="gap-0.5">
            {/* Built-in Slash Commands */}
            <If when={builtinCommands().length > 0}>
              <View class="gap-0.5">
                <Each of={builtinCommands()} key={(item) => item.id}>
                  {(item, idx) => renderCommandRow(item, idx)}
                </Each>
              </View>
            </If>

            {/* Space Skills Group */}
            <If when={hasSkillsGroup()}>
              <View
                class={
                  builtinCommands().length > 0
                    ? "pt-1 mt-1 border-t border-border gap-0.5"
                    : "gap-0.5"
                }
              >
                <View class="px-2.5 py-1">
                  <Text
                    testID={`${prefix()}-slash-group-skills`}
                    class="text-xs font-medium text-ink-tertiary"
                  >
                    {isZh() ? "空间技能" : "Space Skills"}
                  </Text>
                </View>
                <Each of={skillCommands()} key={(item) => item.id}>
                  {(item, idx) =>
                    renderCommandRow(item, () => builtinCommands().length + idx())
                  }
                </Each>
              </View>
            </If>
          </Scroll>

          <If when={props.commands.length > 6}>
            <ToneScrollFade
              showTop={false}
              showBottom={true}
              height={18}
              surface="popover"
              appearance={resolvedAppearance()}
            />
          </If>
        </View>
      </If>
    </View>
  );

  const dirClasses = () => directionalPopupClasses(popupPlacement());

  return (
    <If
      when={useAnchoredPopover()}
      else={
        <If when={isOpen()}>
          <View
            style={resolveMotionStyle(MOTION.popover)}
            class="w-full max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5"
          >
            {renderBody()}
          </View>
        </If>
      }
    >
      <Popover
        open={isOpen()}
        placement="top"
        align="start"
        offset={8}
        anchor={props.anchor}
        closeOnEscape={true}
        closeOnPressOutside={true}
        popupStyle={resolveMotionStyle(MOTION.popover)}
        popupStartingClass={dirClasses().startingClass}
        popupEndingClass={dirClasses().endingClass}
        popupClass="w-[460px] max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5"
        onPosition={({ placement }) => popupPlacement.set(placement)}
        onCancel={() => props.onDismiss?.()}
        onOpenChange={({ open }) => {
          if (!open) props.onDismiss?.();
        }}
      >
        <If when={isOpen()}>{renderBody()}</If>
      </Popover>
    </If>
  );
}
