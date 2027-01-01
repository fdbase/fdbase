/**
 * ThreadRosterRow — Single conversation item row with native `<ContextMenu>`, inline rename,
 * batch selection checkbox, running/status dots, and quick pin/rename/delete actions
 * extracted from `ThreadSidebarPane.tsx` (`<= 280L`).
 */
import { type JSX, Text, View } from "nsh";
import { Button, ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import { t } from "../../lib/i18n";
import type { ConversationItem } from "../../lib/types";
import { ToneIcon, ToneInput, ToneTooltip } from "../../ui";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

export interface ThreadRosterRowProps {
  item: ConversationItem;
  active: boolean;
  renaming: boolean;
  renameDraft: string;
  pinned: boolean;
  running: boolean;
  batchMode: boolean;
  selected: boolean;
  contextOpen: boolean;
  relativeTime: string;
  onContextOpenChange: (open: boolean) => void;
  onPress: () => void;
  onRenameChange: (val: string) => void;
  onCommitRename: () => void;
  onStartRename: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
}

export function ThreadRosterRow(props: ThreadRosterRowProps): JSX.Element {
  return (
    <ContextMenu
      open={props.contextOpen}
      closeOnPressOutside={false}
      offset={4}
      popupStyle={resolveMotionStyle(AGENT_MOTION.popover)}
      popupClass="w-[180px] rounded-md bg-panel border border-outline shadow-tone-m p-1 gap-0.5"
      onOpenChange={({ open }) => props.onContextOpenChange(open)}
      onCancel={() => props.onContextOpenChange(false)}
      trigger={
        <View
          testID={`agent-thread-row-${props.item.id}`}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          class={`rounded-sm flex-row items-center ${
            props.selected
              ? "bg-tint-strong border border-outline"
              : props.active
                ? "bg-tint-strong"
                : "bg-transparent hover:bg-tint-field"
          }`}
        >
          <If
            when={!props.renaming}
            else={
              <View class="flex-1 px-2 py-1">
                <ToneInput
                  value={props.renameDraft}
                  autoFocus={true}
                  accessibilityLabel={t("agent.threads.renameA11y")}
                  testID="agent-thread-rename-input"
                  onChange={(val) => props.onRenameChange(val)}
                  onSubmit={() => props.onCommitRename()}
                  onBlur={() => props.onCommitRename()}
                />
              </View>
            }
          >
            <Button
              selected={props.active}
              accessibilityLabel={props.item.title}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={props.onPress}
              class="flex-1 min-w-0 px-3 py-2 flex-row items-center justify-between gap-2"
            >
              <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                <If when={props.batchMode}>
                  <View
                    class={`w-3.5 h-3.5 rounded-xs border items-center justify-center shrink-0 ${
                      props.selected
                        ? "bg-foreground border-foreground"
                        : "border-outline bg-transparent"
                    }`}
                  >
                    <If when={props.selected}>
                      <ToneIcon name="check" size={10} class="tint-background" />
                    </If>
                  </View>
                </If>
                <If when={props.pinned}>
                  <ToneIcon name="star" size={11} class="tint-warning shrink-0" />
                </If>
                <Text
                  class={`text-sm truncate flex-1 min-w-0 ${
                    props.active ? "font-medium text-foreground" : "text-foreground"
                  }`}
                >
                  {props.item.title}
                </Text>
              </View>

              <View class="flex-row items-center gap-1.5 shrink-0">
                <If when={props.running}>
                  <View
                    testID={`thread-running-dot-${props.item.id}`}
                    class="w-2 h-2 rounded-full bg-warning"
                  />
                </If>
                <If when={!props.running && Boolean(props.item.needs_approval)}>
                  <View class="w-2 h-2 rounded-full bg-warning" />
                </If>
                <If when={!props.running && !props.item.needs_approval && Boolean(props.item.failed)}>
                  <View class="w-2 h-2 rounded-full bg-dot-failed" />
                </If>
                <If
                  when={
                    !props.running &&
                    !props.item.needs_approval &&
                    !props.item.failed &&
                    Boolean(props.item.unread)
                  }
                >
                  <View class="w-2 h-2 rounded-full bg-foreground" />
                </If>
                <Text class="text-xs text-ink-tertiary tabular-nums">{props.relativeTime}</Text>
              </View>
            </Button>

            <If when={props.active && !props.batchMode}>
              <View class="flex-row items-center gap-0.5 pr-1.5">
                <Button
                  accessibilityLabel={
                    props.pinned ? t("agent.threads.unpinA11y") : t("agent.threads.pinA11y")
                  }
                  testID="agent-thread-pin-btn"
                  tooltip={
                    <ToneTooltip
                      label={props.pinned ? t("agent.threads.unpin") : t("agent.threads.pin")}
                      placement="top"
                    />
                  }
                  style={resolveMotionStyle(AGENT_MOTION.press)}
                  onPress={props.onTogglePin}
                  class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                >
                  <ToneIcon
                    name="bookmark"
                    size={12}
                    class={props.pinned ? "tint-foreground" : "tint-ink-secondary"}
                  />
                </Button>
                <Button
                  accessibilityLabel={t("agent.threads.renameA11y")}
                  testID="agent-thread-rename-btn"
                  tooltip={<ToneTooltip label={t("common.rename")} placement="top" />}
                  style={resolveMotionStyle(AGENT_MOTION.press)}
                  onPress={props.onStartRename}
                  class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                >
                  <ToneIcon name="file-text" size={12} class="tint-ink-secondary" />
                </Button>
                <If when={!props.running}>
                  <Button
                    accessibilityLabel={t("agent.threads.deleteA11y")}
                    testID="agent-thread-delete-btn"
                    tooltip={<ToneTooltip label={t("common.delete")} placement="top" />}
                    style={resolveMotionStyle(AGENT_MOTION.press)}
                    onPress={props.onDelete}
                    class="w-6 h-6 rounded-full items-center justify-center hover:bg-tint-strong active:scale-[0.95]"
                  >
                    <ToneIcon name="x" size={12} class="tint-ink-tertiary" />
                  </Button>
                </If>
              </View>
            </If>
          </If>
        </View>
      }
    >
      <MenuItem
        onSelect={() => {
          props.onContextOpenChange(false);
          props.onTogglePin();
        }}
      >
        <Text class="text-xs text-foreground">
          {props.pinned ? t("agent.threads.unpin") : t("agent.threads.pin")}
        </Text>
      </MenuItem>
      <MenuItem
        onSelect={() => {
          props.onContextOpenChange(false);
          props.onStartRename();
        }}
      >
        <Text class="text-xs text-foreground">{t("common.rename")}</Text>
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        disabled={props.running}
        onSelect={() => {
          props.onContextOpenChange(false);
          props.onDelete();
        }}
      >
        <Text class={`text-xs ${props.running ? "text-ink-tertiary" : "text-destructive"}`}>
          {t("common.delete")}
        </Text>
      </MenuItem>
    </ContextMenu>
  );
}
