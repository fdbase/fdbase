/**
 * ThreadRosterRow — Single conversation item row with native `<ContextMenu>`, inline rename,
 * batch selection checkbox, running/status dots, and quick pin/rename/delete actions
 * extracted from `ThreadSidebarPane.tsx` (`<= 280L`).
 */
import { type JSX, Text, View } from "nsh";
import { Button, ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import {
  resolveSingleDotState,
  type SingleDotState,
  singleDotColorClass,
} from "../../lib/agentHubTypes";
import type { CommConversationItem } from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import { ToneIcon, ToneInput } from "../../ui";
import { CommAvatar, resolveConversationAvatarVariant } from "./CommAvatar";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

export interface ThreadRosterRowProps {
  item: CommConversationItem;
  active: boolean;
  renaming: boolean;
  renameDraft: string;
  pinned: boolean;
  folded?: boolean;
  running: boolean;
  isSupervisor?: boolean;
  previewText?: string;
  dotOverride?: SingleDotState;
  contextOpen: boolean;
  relativeTime: string;
  onContextOpenChange: (open: boolean) => void;
  onPress: () => void;
  onRenameChange: (val: string) => void;
  onCommitRename: () => void;
  onStartRename: () => void;
  onTogglePin: () => void;
  onToggleFold?: () => void;
  onDelete: () => void;
}

export function formatWeChatShortTime(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso.slice(11, 16) || "";
  const d = new Date(parsed); const now = new Date(nowMs);
  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate()) return t("agent.threads.groupYesterday");
  const mm = String(d.getMonth() + 1).padStart(2, "0"); const dd = String(d.getDate()).padStart(2, "0");
  return sameYear ? `${mm}/${dd}` : `${String(d.getFullYear()).slice(-2)}/${mm}/${dd}`;
}

export function ThreadRosterRow(props: ThreadRosterRowProps): JSX.Element {
  const resolvedDot = (): SingleDotState => props.dotOverride !== undefined
    ? props.dotOverride
    : resolveSingleDotState({ attention_dot: props.item.attention_dot, needs_approval: props.item.needs_approval || props.item.worker_status === "blocked", failed: props.item.failed, unread: props.item.unread });
  const previewLine = () => {
    const raw = (props.previewText ?? props.item.last_message_preview ?? "").replace(/\s+/g, " ").trim();
    return raw || (props.item.space_kind === "topic" && props.item.topic_slug ? `#${props.item.topic_slug}` : t("comm.row.noPreview"));
  };
  const delDisabled = () => props.running || Boolean(props.isSupervisor);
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
          class={`h-[64px] w-full flex-row items-center ${
            props.active ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
          }`}
        >
          <If
            when={!props.renaming}
            else={
              <View class="flex-1 px-3 py-2">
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
              testID={`agent-thread-select-${props.item.id}`}
              selected={props.active}
              accessibilityLabel={props.item.title}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={props.onPress}
              class="flex-1 h-full min-w-0 px-3 flex-row items-center gap-2.5"
            >
              <CommAvatar variant={resolveConversationAvatarVariant(props.item)} label={props.item.title} size="lg" breathing={props.running} testID={`comm-row-avatar-${props.item.id}`} />
              <View class="flex-1 min-w-0 justify-center gap-0.5">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-base text-foreground truncate flex-1 min-w-0">{props.item.title}</Text>
                  <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">{props.relativeTime}</Text>
                </View>
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-sm text-ink-tertiary truncate flex-1 min-w-0">{previewLine()}</Text>
                  <View class="flex-row items-center gap-1.5 shrink-0">
                    <If when={Boolean(props.folded)}><ToneIcon name="eye-off" size={12} class="tint-ink-tertiary" /></If>
                    <If when={resolvedDot() !== null}>
                      <View testID={props.running ? `thread-running-dot-${props.item.id}` : `thread-dot-${props.item.id}`} class={`w-2 h-2 rounded-full ${singleDotColorClass(resolvedDot())}`} />
                    </If>
                  </View>
                </View>
              </View>
            </Button>
          </If>
        </View>
      }
    >
      <MenuItem
        testID={`comm-ctx-pin-${props.item.id}`}
        onSelect={() => {
          props.onContextOpenChange(false);
          props.onTogglePin();
        }}
      >
        <Text class="text-base text-foreground">
          {props.pinned ? t("agent.threads.unpin") : t("agent.threads.pin")}
        </Text>
      </MenuItem>
      <If when={Boolean(props.onToggleFold) && !props.isSupervisor}>
        <MenuItem
          testID={`comm-ctx-fold-${props.item.id}`}
          onSelect={() => {
            props.onContextOpenChange(false);
            props.onToggleFold?.();
          }}
        >
          <Text class="text-base text-foreground">
            {props.folded ? t("comm.folded.unfold") : t("comm.folded.fold")}
          </Text>
        </MenuItem>
      </If>
      <If when={!props.isSupervisor}>
        <MenuItem
          onSelect={() => {
            props.onContextOpenChange(false);
            props.onStartRename();
          }}
        >
          <Text class="text-base text-foreground">{t("common.rename")}</Text>
        </MenuItem>
      </If>
      <MenuSeparator />
      <MenuItem
        disabled={delDisabled()}
        onSelect={() => {
          props.onContextOpenChange(false);
          props.onDelete();
        }}
      >
        <Text class={`text-base ${delDisabled() ? "text-ink-tertiary" : "text-destructive"}`}>
          {t("common.delete")}
        </Text>
      </MenuItem>
    </ContextMenu>
  );
}
