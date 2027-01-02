/**
 * SlashCommandPopover & Composer Popover Subcomponents (ZC-07, ZC-16, ZC-25 + 100x desktop chat):
 * - `SlashCommandPopover`: supports BOTH native `<TonePopover>` mode (leading `/` & Chinese `、`
 *   commands + Space Skills) AND inline floating popover mode (`ComposerSlashCommand[]` mounted
 *   under `<If when={...}>` with `activeIndex` highlight).
 * - `WorkspaceRefsPopover`: native `<TonePopover>` for multi-source `@` CJK mentions & workspace refs
 * - `ComposerChipsStrip`: ContextRefChips + Attachment chips (size, error retry, remove)
 * - `ComposerOverflowMenu`: narrow-screen (`< 520px`) "More" `<TonePopover>` toolbar fold
 * - `ComposerQuickVoiceCluster`: quick mentions + voice dictation toggle
 * - Concentric `rounded-lg` outer / `rounded-sm` inner items, `>= 12px` text everywhere.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneIcon,
  type ToneIconName,
  TonePopover,
  TonePopoverContent,
  ToneTooltip,
} from "../../ui";
import { isToneIconName } from "../../ui/ToneIcon";
import {
  type SlashCommandItem,
  type WorkspaceRefGroupedSection,
  type WorkspaceRefItem,
} from "./chatWorkspaceRefs";
import {
  type ComposerAttachment,
  formatAttachmentSize,
} from "./composerAttachments";
import { composerLocaleText } from "./composerDraftStore";
import {
  ComposerOverflowMenu,
  type ComposerOverflowMenuProps,
  ComposerQuickVoiceCluster,
} from "./ComposerOverflowAndVoice";
import { AGENT_MOTION } from "./motionPresets";

export { ComposerOverflowMenu, type ComposerOverflowMenuProps, ComposerQuickVoiceCluster };

/* ── 1. SlashCommandPopover ───────────────────────────────────────────── */

export interface ComposerSlashCommand {
  id: string;
  command: string;
  title: string;
  description: string;
  icon?: ToneIconName | string;
  shortcut?: string;
}

export type SlashCommandEntry = SlashCommandItem | ComposerSlashCommand;

export interface SlashCommandPopoverProps<T extends SlashCommandEntry = SlashCommandEntry> {
  commands: readonly T[];
  activeIndex: number;
  onSelect: (item: T) => void;
  /** Controlled popover mode (native `<TonePopover>` with `/` trigger & Skills section). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  skills?: readonly SlashCommandItem[];
  trigger?: JSX.Element;
  /** Optional query & testID overrides for inline floating popover mode. */
  query?: string;
  testID?: string;
  testIDPrefix?: string;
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

function isComposerSlashCommand(item: SlashCommandEntry): item is ComposerSlashCommand {
  return "title" in item && typeof item.title === "string";
}

function SlashItemRow(props: {
  item: SlashCommandEntry;
  highlighted: boolean;
  testID: string;
  onPress: () => void;
}): JSX.Element {
  const isSkill = () => !isComposerSlashCommand(props.item) && props.item.group === "skill";
  const displayLabel = () =>
    isComposerSlashCommand(props.item)
      ? normalizeSlashCommand(props.item.command)
      : props.item.label;
  const displayTitle = () =>
    isComposerSlashCommand(props.item) ? props.item.title : "";

  return (
    <Button
      testID={props.testID}
      selected={props.highlighted}
      style={resolveMotionStyle(MOTION.hover)}
      onPress={props.onPress}
      class={`w-full px-2.5 py-1.5 rounded-sm flex-row items-center justify-between gap-2 ${
        props.highlighted ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
      }`}
    >
      <View class="flex-1 min-w-0 gap-0.5 items-start">
        <View class="flex-row items-center gap-1.5 max-w-full">
          <ToneIcon
            name={
              isComposerSlashCommand(props.item)
                ? resolveCommandIcon(props.item.icon)
                : isSkill()
                  ? "sparkles"
                  : "command"
            }
            size={12}
            class={isSkill() ? "tint-cobalt" : "tint-ink-secondary"}
          />
          <Text class="text-base font-medium text-foreground font-mono shrink-0">
            {displayLabel()}
          </Text>
          <If when={Boolean(displayTitle())}>
            <Text class="text-sm font-medium text-foreground truncate">
              {displayTitle()}
            </Text>
          </If>
        </View>
        <Text class="text-sm text-ink-secondary truncate max-w-full">
          {props.item.description}
        </Text>
      </View>
      <If when={Boolean(props.item.shortcut)}>
        <Text class="text-xs text-ink-tertiary font-mono shrink-0">
          {props.item.shortcut ?? ""}
        </Text>
      </If>
    </Button>
  );
}

export function SlashCommandPopover<T extends SlashCommandEntry = SlashCommandEntry>(
  props: SlashCommandPopoverProps<T>,
): JSX.Element {
  const prefix = () => props.testIDPrefix ?? "composer";
  const isZh = () => resolvedLocale() === "zh-CN";
  const isControlledPopover = () =>
    props.open !== undefined || props.onOpenChange !== undefined || props.trigger !== undefined;

  // Inline floating popover mode (used when mounted conditionally under `<If when={...}>`)
  if (!isControlledPopover()) {
    return (
      <View
        testID={props.testID ?? `${prefix()}-slash-picker`}
        style={AGENT_MOTION.popover}
        class="w-full max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
      >
        <View class="px-2.5 py-1 flex-row items-center justify-between gap-2">
          <Text class="text-sm font-medium text-ink-tertiary">
            {isZh() ? "快捷命令" : "Commands"}
          </Text>
          <Text class="text-xs text-ink-tertiary tabular-nums">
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
              <Text class="text-sm text-ink-tertiary">
                {isZh() ? "无匹配命令" : "No matching commands"}
              </Text>
            </View>
          }
        >
          <Scroll class="max-h-[240px]" contentClass="gap-0.5">
            <Each of={[...props.commands]} key={(item) => item.id}>
              {(item, idx) => {
                const isActive = () => props.activeIndex === idx();
                const current = (): SlashCommandItem | ComposerSlashCommand => item();
                const title = () => {
                  const cur = current();
                  return isComposerSlashCommand(cur) ? cur.title : cur.label;
                };
                const iconName = () => {
                  const cur = current();
                  return isComposerSlashCommand(cur)
                    ? resolveCommandIcon(cur.icon)
                    : cur.group === "skill"
                      ? "sparkles"
                      : "command";
                };
                const rowTestID = () => {
                  const cur = current();
                  return (
                    (!isComposerSlashCommand(cur) && cur.testID) ||
                    `${prefix()}-slash-opt-${cur.id}`
                  );
                };
                return (
                  <Button
                    testID={rowTestID()}
                    selected={isActive()}
                    accessibilityLabel={`${normalizeSlashCommand(item().command)} ${title()}`}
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
                          name={iconName()}
                          size={13}
                          class={isActive() ? "tint-foreground" : "tint-ink-secondary"}
                        />
                      </View>
                      <Text class="text-base font-mono font-medium text-foreground shrink-0">
                        {normalizeSlashCommand(item().command)}
                      </Text>
                      <Text class="text-base font-medium text-foreground shrink-0">
                        {title()}
                      </Text>
                      <Text class="text-sm text-ink-tertiary truncate flex-1">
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
              }}
            </Each>
          </Scroll>
        </If>
      </View>
    );
  }

  // Native `<TonePopover>` mode (ZC-16: leading `/` & Chinese `、` commands + Space Skills)
  const skillsList = () => props.skills ?? [];
  const hasItems = () => props.commands.length > 0 || skillsList().length > 0;

  return (
    <TonePopover
      open={Boolean(props.open)}
      placement="top"
      align="start"
      offset={6}
      accessibilityLabel={t("agent.slash.title")}
      onOpenChange={({ open }) => props.onOpenChange?.(open)}
      trigger={
        props.trigger ?? (
          <Button
            testID={`${prefix()}-slash-trigger`}
            accessibilityLabel={t("agent.slash.title")}
            selected={Boolean(props.open)}
            tooltip={<ToneTooltip label={t("agent.slash.title")} placement="top" />}
            style={resolveMotionStyle(MOTION.press)}
            class={`min-h-8 px-2.5 rounded-md items-center justify-center active:scale-[0.98] shrink-0 ${
              props.open ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <Text class="text-base font-medium text-ink-secondary font-mono">/</Text>
          </Button>
        )
      }
    >
      <If when={Boolean(props.open)}>
        <TonePopoverContent testID={props.testID ?? `${prefix()}-slash-picker`} class="w-[336px] gap-1">
          <Scroll class="max-h-[260px]" contentClass="gap-1.5">
            <If
              when={hasItems()}
              else={
                <View testID={`${prefix()}-slash-empty`} class="px-2.5 py-3 items-center">
                  <Text class="text-sm text-ink-tertiary">
                    {composerLocaleText("无匹配命令或技能", "No matching commands or skills")}
                  </Text>
                </View>
              }
            >
              <If when={props.commands.length > 0}>
                <View class="gap-0.5">
                  <View class="px-2 py-0.5">
                    <Text class="text-sm font-medium text-ink-tertiary">
                      {t("agent.slash.title")}
                    </Text>
                  </View>
                  <Each of={[...props.commands]} key={(item) => item.id}>
                    {(item, idx) => {
                      const cur = item() as SlashCommandItem | ComposerSlashCommand;
                      return (
                        <SlashItemRow
                          item={cur}
                          highlighted={props.activeIndex === idx()}
                          testID={
                            (!isComposerSlashCommand(cur) && cur.testID) ||
                            `${prefix()}-slash-opt-${cur.id}`
                          }
                          onPress={() => props.onSelect(item())}
                        />
                      );
                    }}
                  </Each>
                </View>
              </If>

              <If when={skillsList().length > 0}>
                <View class="gap-0.5">
                  <View class="px-2 py-0.5">
                    <Text class="text-sm font-medium text-ink-tertiary">
                      {composerLocaleText("空间 Skills", "Space Skills")}
                    </Text>
                  </View>
                  <Each of={[...skillsList()]} key={(item) => item.id}>
                    {(item, idx) => (
                      <SlashItemRow
                        item={item()}
                        highlighted={props.activeIndex === props.commands.length + idx()}
                        testID={item().testID ?? `${prefix()}-skill-${item().id}`}
                        onPress={() => props.onSelect(item() as unknown as T)}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </If>
          </Scroll>
        </TonePopoverContent>
      </If>
    </TonePopover>
  );
}

/* ── 2. WorkspaceRefsPopover (`@` Multi-Source Mention Picker) ────────── */

export interface WorkspaceRefsPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sections: WorkspaceRefGroupedSection[];
  activeItemId: string | null;
  onSelect: (item: WorkspaceRefItem) => void;
  testIDPrefix: string;
}

export function WorkspaceRefsPopover(props: WorkspaceRefsPopoverProps): JSX.Element {
  return (
    <TonePopover
      open={props.open}
      placement="top"
      align="start"
      offset={6}
      accessibilityLabel={t("agent.mentionBotA11y")}
      onOpenChange={({ open }) => props.onOpenChange(open)}
      trigger={
        <Button
          testID={`${props.testIDPrefix}-mention-trigger`}
          accessibilityLabel={t("agent.mentionBotA11y")}
          selected={props.open}
          tooltip={<ToneTooltip label={t("agent.mentionTooltip")} placement="top" />}
          style={resolveMotionStyle(MOTION.press)}
          class={`min-h-8 px-2.5 rounded-md items-center justify-center active:scale-[0.98] shrink-0 ${
            props.open ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
          }`}
        >
          <Text class="text-base font-medium text-ink-secondary">@</Text>
        </Button>
      }
    >
      <If when={props.open}>
        <TonePopoverContent
          testID={`${props.testIDPrefix}-mention-picker`}
          class="w-[336px] gap-1"
        >
          <Scroll class="max-h-[260px]" contentClass="gap-1.5">
            <If
              when={props.sections.length > 0}
              else={
                <View class="px-2.5 py-3 items-center">
                  <Text class="text-sm text-ink-tertiary">
                    {composerLocaleText("无匹配引用项", "No matching references")}
                  </Text>
                </View>
              }
            >
              <Each of={props.sections} key={(sec) => sec.group}>
                {(section) => (
                  <View class="gap-0.5">
                    <View class="px-2 py-0.5">
                      <Text class="text-sm font-medium text-ink-tertiary">{section().label}</Text>
                    </View>
                    <Each of={section().items} key={(item) => item.id}>
                      {(item) => {
                        const highlighted = () => props.activeItemId === item().id;
                        return (
                          <Button
                            testID={item().testID ?? `${props.testIDPrefix}-ref-opt-${item().id}`}
                            selected={highlighted()}
                            style={resolveMotionStyle(MOTION.hover)}
                            onPress={() => props.onSelect(item())}
                            class={`px-2.5 py-1.5 rounded-sm flex-row items-center justify-between gap-2 ${
                              highlighted()
                                ? "bg-tint-strong"
                                : "bg-transparent hover:bg-tint-field"
                            }`}
                          >
                            <Text class="text-base font-medium text-foreground truncate flex-1">
                              {item().label}
                            </Text>
                            <Text class="text-sm text-ink-tertiary truncate max-w-[160px]">
                              {item().subtitle ?? item().uri}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                )}
              </Each>
            </If>
          </Scroll>
        </TonePopoverContent>
      </If>
    </TonePopover>
  );
}

/* ── 3. ComposerChipsStrip (ContextRefChips + Attachment Chips) ───────── */

export interface ComposerChipsStripProps {
  testIDPrefix: string;
  contextRefs: readonly WorkspaceRefItem[];
  attachments: readonly ComposerAttachment[];
  onRemoveRef: (uri: string) => void;
  onRemoveAttachment: (id: string) => void;
  onRetryAttachment?: (id: string) => void;
}

export function ComposerChipsStrip(props: ComposerChipsStripProps): JSX.Element {
  return (
    <If when={props.contextRefs.length > 0 || props.attachments.length > 0}>
      <View
        testID={`${props.testIDPrefix}-chips-strip`}
        class="flex-row flex-wrap items-center gap-1.5"
      >
        <Each of={[...props.contextRefs]} key={(r) => r.uri}>
          {(refItem) => (
            <View
              testID={`${props.testIDPrefix}-ref-chip-${refItem().id}`}
              style={G2}
              class="px-2 py-1 rounded-sm bg-tint-field flex-row items-center gap-1.5"
            >
              <ToneIcon
                name={
                  refItem().group === "table"
                    ? "table-2"
                    : refItem().group === "page"
                      ? "book-open"
                      : "file-text"
                }
                size={12}
                class="tint-cobalt"
              />
              <Text class="text-sm text-foreground truncate max-w-[180px]">{refItem().label}</Text>
              <Button
                testID={`${props.testIDPrefix}-ref-remove-${refItem().id}`}
                accessibilityLabel={t("common.remove")}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => props.onRemoveRef(refItem().uri)}
                class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong"
              >
                <ToneIcon name="x" size={10} class="tint-ink-secondary" />
              </Button>
            </View>
          )}
        </Each>

        <Each of={[...props.attachments]} key={(a) => a.id}>
          {(att) => (
            <View
              testID={`${props.testIDPrefix}-att-chip-${att().id}`}
              style={G2}
              class={`px-2 py-1 rounded-sm flex-row items-center gap-1.5 ${
                att().status === "error" ? "bg-tint-strong" : "bg-tint-field"
              }`}
            >
              <ToneIcon
                name={
                  att().status === "error"
                    ? "alert-circle"
                    : att().kind === "image"
                      ? "image"
                      : att().kind === "directory"
                        ? "folder"
                        : att().kind === "link"
                          ? "link"
                          : "file-text"
                }
                size={12}
                class={att().status === "error" ? "tint-destructive" : "tint-ink-secondary"}
              />
              <Text class="text-sm text-foreground truncate max-w-[170px]">{att().name}</Text>
              <If when={Boolean(formatAttachmentSize(att().sizeBytes))}>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {formatAttachmentSize(att().sizeBytes)}
                </Text>
              </If>
              <If when={att().status === "error" && Boolean(props.onRetryAttachment)}>
                <Button
                  testID={`${props.testIDPrefix}-att-retry-${att().id}`}
                  accessibilityLabel={t("common.retry")}
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => props.onRetryAttachment?.(att().id)}
                  class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong"
                >
                  <ToneIcon name="refresh-cw" size={10} class="tint-cobalt" />
                </Button>
              </If>
              <Button
                testID={`${props.testIDPrefix}-att-remove-${att().id}`}
                accessibilityLabel={t("common.remove")}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => props.onRemoveAttachment(att().id)}
                class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong"
              >
                <ToneIcon name="x" size={10} class="tint-ink-secondary" />
              </Button>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
