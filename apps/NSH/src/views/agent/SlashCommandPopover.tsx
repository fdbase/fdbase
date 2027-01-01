/**
 * SlashCommandPopover & Composer Popover Subcomponents (ZC-07, ZC-16, ZC-25):
 * - `SlashCommandPopover`: native `<TonePopover>` for leading `/` & Chinese `、` commands + Space Skills
 * - `WorkspaceRefsPopover`: native `<TonePopover>` for multi-source `@` CJK mentions & workspace refs
 * - `ComposerChipsStrip`: ContextRefChips + Attachment chips (size, error retry, remove)
 * - `ComposerOverflowMenu`: narrow-screen (`< 520px`) "More" `<TonePopover>` toolbar fold
 * - Concentric `rounded-lg` outer / `rounded-sm` inner items, `>= 12px` text everywhere.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { ExecutionPermissionMode, ReasoningEffortLevel } from "../../lib/types";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneIcon,
  TonePopover,
  TonePopoverContent,
  ToneTooltip,
} from "../../ui";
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
import { cycleSafePermissionMode } from "./ModeSwitchPopover";

/* ── 1. SlashCommandPopover ───────────────────────────────────────────── */

export interface SlashCommandPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  commands: SlashCommandItem[];
  skills: SlashCommandItem[];
  activeIndex: number;
  onSelect: (item: SlashCommandItem) => void;
  trigger?: JSX.Element;
  testIDPrefix?: string;
}

function SlashItemRow(props: {
  item: SlashCommandItem;
  highlighted: boolean;
  testID: string;
  onPress: () => void;
}): JSX.Element {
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
        <View class="flex-row items-center gap-1.5">
          <ToneIcon
            name={props.item.group === "skill" ? "sparkles" : "command"}
            size={12}
            class={props.item.group === "skill" ? "tint-cobalt" : "tint-ink-secondary"}
          />
          <Text class="text-sm font-medium text-foreground font-mono">{props.item.label}</Text>
        </View>
        <Text class="text-xs text-ink-secondary truncate max-w-full">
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

export function SlashCommandPopover(props: SlashCommandPopoverProps): JSX.Element {
  const prefix = () => props.testIDPrefix ?? "composer";
  const hasItems = () => props.commands.length > 0 || props.skills.length > 0;

  return (
    <TonePopover
      open={props.open}
      placement="top"
      align="start"
      offset={6}
      accessibilityLabel={t("agent.slash.title")}
      onOpenChange={({ open }) => props.onOpenChange(open)}
      trigger={
        props.trigger ?? (
          <Button
            testID={`${prefix()}-slash-trigger`}
            accessibilityLabel={t("agent.slash.title")}
            selected={props.open}
            tooltip={<ToneTooltip label={t("agent.slash.title")} placement="top" />}
            style={resolveMotionStyle(MOTION.press)}
            class={`h-7 px-2 rounded-md items-center justify-center active:scale-[0.98] shrink-0 ${
              props.open ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <Text class="text-xs font-medium text-ink-secondary font-mono">/</Text>
          </Button>
        )
      }
    >
      <If when={props.open}>
        <TonePopoverContent testID={`${prefix()}-slash-picker`} class="w-[336px] gap-1">
        <Scroll class="max-h-[260px]" contentClass="gap-1.5">
          <If
            when={hasItems()}
            else={
              <View class="px-2.5 py-3 items-center">
                <Text class="text-xs text-ink-tertiary">
                  {composerLocaleText("无匹配命令或技能", "No matching commands or skills")}
                </Text>
              </View>
            }
          >
            <If when={props.commands.length > 0}>
              <View class="gap-0.5">
                <View class="px-2 py-0.5">
                  <Text class="text-xs font-medium text-ink-tertiary">
                    {t("agent.slash.title")}
                  </Text>
                </View>
                <Each of={props.commands} key={(item) => item.id}>
                  {(item, idx) => (
                    <SlashItemRow
                      item={item()}
                      highlighted={props.activeIndex === idx()}
                      testID={item().testID ?? `${prefix()}-slash-${item().id}`}
                      onPress={() => props.onSelect(item())}
                    />
                  )}
                </Each>
              </View>
            </If>

            <If when={props.skills.length > 0}>
              <View class="gap-0.5">
                <View class="px-2 py-0.5">
                  <Text class="text-xs font-medium text-ink-tertiary">
                    {composerLocaleText("空间 Skills", "Space Skills")}
                  </Text>
                </View>
                <Each of={props.skills} key={(item) => item.id}>
                  {(item, idx) => (
                    <SlashItemRow
                      item={item()}
                      highlighted={props.activeIndex === props.commands.length + idx()}
                      testID={item().testID ?? `${prefix()}-skill-${item().id}`}
                      onPress={() => props.onSelect(item())}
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
          class={`h-7 px-2 rounded-md items-center justify-center active:scale-[0.98] shrink-0 ${
            props.open ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
          }`}
        >
          <Text class="text-xs font-medium text-ink-secondary">@</Text>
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
                <Text class="text-xs text-ink-tertiary">
                  {composerLocaleText("无匹配引用项", "No matching references")}
                </Text>
              </View>
            }
          >
            <Each of={props.sections} key={(sec) => sec.group}>
              {(section) => (
                <View class="gap-0.5">
                  <View class="px-2 py-0.5">
                    <Text class="text-xs font-medium text-ink-tertiary">{section().label}</Text>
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
                          <Text class="text-sm font-medium text-foreground truncate flex-1">
                            {item().label}
                          </Text>
                          <Text class="text-xs text-ink-tertiary truncate max-w-[140px]">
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
              <Text class="text-xs text-foreground truncate max-w-[160px]">{refItem().label}</Text>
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
              <Text class="text-xs text-foreground truncate max-w-[150px]">{att().name}</Text>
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

/* ── 4. ComposerOverflowMenu (Narrow-Screen < 520px Toolbar Collapse) ─── */

export interface ComposerOverflowMenuProps {
  testIDPrefix: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  supportedEffortLevels: ReasoningEffortLevel[];
  effortLabel: string;
  onCycleEffort: () => void;
  permissionMode?: ExecutionPermissionMode;
  onPermissionModeChange?: (mode: ExecutionPermissionMode) => void;
  onToggleVoice?: () => void;
  onOpenRuntimeInspector?: () => void;
}

export function ComposerOverflowMenu(props: ComposerOverflowMenuProps): JSX.Element {
  return (
    <TonePopover
      open={props.open}
      placement="top"
      align="start"
      offset={6}
      accessibilityLabel={composerLocaleText("更多工具", "More tools")}
      onOpenChange={({ open }) => props.onOpenChange(open)}
      trigger={
        <Button
          testID={`${props.testIDPrefix}-more-trigger`}
          accessibilityLabel={composerLocaleText("更多工具", "More tools")}
          style={resolveMotionStyle(MOTION.press)}
          class="w-7 h-7 rounded-md bg-transparent hover:bg-tint-field active:scale-[0.96] items-center justify-center shrink-0"
        >
          <ToneIcon name="more-horizontal" size={14} class="tint-ink-secondary" />
        </Button>
      }
    >
      <TonePopoverContent testID={`${props.testIDPrefix}-more-menu`} class="w-[220px] gap-0.5">
        <If when={props.supportedEffortLevels.length > 0}>
          <Button
            testID={`${props.testIDPrefix}-more-effort`}
            style={resolveMotionStyle(MOTION.hover)}
            onPress={() => {
              props.onCycleEffort();
              props.onOpenChange(false);
            }}
            class="px-2.5 py-1.5 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center justify-between"
          >
            <Text class="text-xs text-foreground">{t("agent.effort.label")}</Text>
            <Text class="text-xs text-ink-secondary">{props.effortLabel}</Text>
          </Button>
        </If>
        <If when={Boolean(props.permissionMode && props.onPermissionModeChange)}>
          <Button
            testID={`${props.testIDPrefix}-more-mode`}
            style={resolveMotionStyle(MOTION.hover)}
            onPress={() => {
              props.onPermissionModeChange?.(
                cycleSafePermissionMode(props.permissionMode ?? "guarded"),
              );
              props.onOpenChange(false);
            }}
            class="px-2.5 py-1.5 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center justify-between"
          >
            <Text class="text-xs text-foreground">{t("settings.permissions.modeLabel")}</Text>
            <Text class="text-xs text-ink-secondary">{props.permissionMode ?? ""}</Text>
          </Button>
        </If>
        <If when={Boolean(props.onToggleVoice)}>
          <Button
            testID={`${props.testIDPrefix}-more-voice`}
            style={resolveMotionStyle(MOTION.hover)}
            onPress={() => {
              props.onToggleVoice?.();
              props.onOpenChange(false);
            }}
            class="px-2.5 py-1.5 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center justify-between"
          >
            <Text class="text-xs text-foreground">{t("agent.voiceStartTooltip")}</Text>
            <ToneIcon name="mic" size={12} class="tint-ink-secondary" />
          </Button>
        </If>
        <If when={Boolean(props.onOpenRuntimeInspector)}>
          <Button
            testID={`${props.testIDPrefix}-more-runtime`}
            style={resolveMotionStyle(MOTION.hover)}
            onPress={() => {
              props.onOpenChange(false);
              props.onOpenRuntimeInspector?.();
            }}
            class="px-2.5 py-1.5 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center justify-between"
          >
            <Text class="text-xs text-foreground">{t("settings.runtime.inspect")}</Text>
            <ToneIcon name="cpu" size={12} class="tint-ink-secondary" />
          </Button>
        </If>
      </TonePopoverContent>
    </TonePopover>
  );
}

/* ── 5. ComposerQuickVoiceCluster (Quick Mentions + Voice Toggle) ─────── */

export function ComposerQuickVoiceCluster(props: {
  testIDPrefix: string;
  hideQuickMentions: boolean;
  quickMentions?: { slug: string; label: string; testID: string }[];
  onPickQuickMention: (slug: string) => void;
  voiceDictationActive?: boolean;
  onToggleVoice?: () => void;
}): JSX.Element {
  return (
    <View class="flex-row items-center gap-1 shrink-0">
      <If when={!props.hideQuickMentions && Boolean(props.quickMentions?.length)}>
        <View class="flex-row items-center gap-1 overflow-hidden">
          <Each of={props.quickMentions ?? []} key={(q) => q.slug}>
            {(qm) => (
              <Button
                testID={qm().testID}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => props.onPickQuickMention(qm().slug)}
                class="h-7 px-2 rounded-md bg-transparent hover:bg-tint-field active:scale-[0.98] items-center justify-center shrink-0"
              >
                <Text class="text-xs text-ink-secondary">{qm().label}</Text>
              </Button>
            )}
          </Each>
        </View>
      </If>

      <If when={Boolean(props.onToggleVoice)}>
        <Button
          testID={`${props.testIDPrefix}-voice-toggle`}
          accessibilityLabel={
            props.voiceDictationActive ? t("agent.voiceStopA11y") : t("agent.voiceStartA11y")
          }
          selected={Boolean(props.voiceDictationActive)}
          tooltip={
            <ToneTooltip
              label={
                props.voiceDictationActive
                  ? t("agent.voiceStopTooltip")
                  : t("agent.voiceStartTooltip")
              }
              placement="top"
            />
          }
          style={resolveMotionStyle(MOTION.press)}
          onPress={() => props.onToggleVoice?.()}
          class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.96] shrink-0 ${
            props.voiceDictationActive
              ? "bg-destructive"
              : "bg-transparent hover:bg-tint-field"
          }`}
        >
          <ToneIcon
            name="mic"
            size={14}
            class={
              props.voiceDictationActive ? "tint-destructive-foreground" : "tint-ink-secondary"
            }
          />
        </Button>
      </If>
    </View>
  );
}
