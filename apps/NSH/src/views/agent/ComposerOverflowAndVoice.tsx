/**
 * ComposerOverflowMenu (narrow-screen <520px toolbar fold with attach & @mention entries)
 * and ComposerQuickVoiceCluster extracted from `SlashCommandPopover.tsx` (`<= 220L`).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { ExecutionPermissionMode, ReasoningEffortLevel } from "../../lib/types";
import {
  MOTION,
  resolveMotionStyle,
  ToneIcon,
  TonePopover,
  TonePopoverContent,
  ToneTooltip,
} from "../../ui";
import { composerLocaleText } from "./composerDraftStore";
import { cycleSafePermissionMode } from "./ModeSwitchPopover";

export interface ComposerOverflowMenuProps {
  testIDPrefix: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  supportedEffortLevels: ReasoningEffortLevel[];
  effortLabel: string;
  onCycleEffort: () => void;
  permissionMode?: ExecutionPermissionMode;
  onPermissionModeChange?: (mode: ExecutionPermissionMode) => void;
  hasMentionSources?: boolean;
  onOpenMention?: () => void;
  onPickAttachment?: () => void;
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
      <TonePopoverContent testID={`${props.testIDPrefix}-more-menu`} class="w-[240px] gap-0.5">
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
            <Text class="text-base text-foreground">{t("agent.effort.label")}</Text>
            <Text class="text-sm text-ink-secondary">{props.effortLabel}</Text>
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
            <Text class="text-base text-foreground">{t("settings.permissions.modeLabel")}</Text>
            <Text class="text-sm text-ink-secondary">{props.permissionMode ?? ""}</Text>
          </Button>
        </If>
        <If when={Boolean(props.onPickAttachment)}>
          <Button
            testID={`${props.testIDPrefix}-more-attach`}
            style={resolveMotionStyle(MOTION.hover)}
            onPress={() => {
              props.onOpenChange(false);
              props.onPickAttachment?.();
            }}
            class="px-2.5 py-1.5 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center justify-between"
          >
            <Text class="text-base text-foreground">
              {composerLocaleText("添加附件", "Add attachment")}
            </Text>
            <ToneIcon name="paperclip" size={12} class="tint-ink-secondary" />
          </Button>
        </If>
        <If when={Boolean(props.hasMentionSources && props.onOpenMention)}>
          <Button
            testID={`${props.testIDPrefix}-more-mention`}
            style={resolveMotionStyle(MOTION.hover)}
            onPress={() => {
              props.onOpenChange(false);
              props.onOpenMention?.();
            }}
            class="px-2.5 py-1.5 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center justify-between"
          >
            <Text class="text-base text-foreground">
              {composerLocaleText("提及对象或资源 (@)", "Mention (@)")}
            </Text>
            <Text class="text-sm font-mono text-ink-secondary">@</Text>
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
            <Text class="text-base text-foreground">{t("agent.voiceStartTooltip")}</Text>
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
            <Text class="text-base text-foreground">{t("settings.runtime.inspect")}</Text>
            <ToneIcon name="cpu" size={12} class="tint-ink-secondary" />
          </Button>
        </If>
      </TonePopoverContent>
    </TonePopover>
  );
}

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
                class="min-h-8 px-2.5 py-1 rounded-md bg-transparent hover:bg-tint-field active:scale-[0.98] items-center justify-center shrink-0"
              >
                <Text class="text-base text-ink-secondary">{qm().label}</Text>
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
