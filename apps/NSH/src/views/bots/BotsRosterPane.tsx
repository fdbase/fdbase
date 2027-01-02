/**
 * BotsRosterPane — Left roster pane for `BotsView` (`core.bots`):
 * Search, `+ 新建同事` / `+ 新建房间`, Collaborative Rooms list, and Named AI Colleagues
 * with Three Dots attention indicators (`unread` / `pending_approval` / `failed`),
 * duty status, and an explicit collapse button (`ZC-17` 180ms toggle vs 0ms drag).
 * Aligns with `ZC-14` (zero hardcoded px text sizes, semantic radii, zero Emoji).
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  BotAttentionDot,
  BotSummary,
  BotThreadSummary,
  BotTriggerDto,
} from "../../lib/types";
import {
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneTooltip,
} from "../../ui";
import { formatShortTime, hasActiveDutyTrigger } from "./botsData";

function attentionDotClass(dot: BotAttentionDot | undefined, fallbackEnabled: boolean): string {
  if (dot === "failed") return "bg-destructive";
  if (dot === "pending_approval") return "bg-warning";
  if (dot === "unread") return "bg-foreground";
  return fallbackEnabled ? "bg-added" : "bg-ink-tertiary";
}

function formatThreadPreviewText(raw: string): string {
  const cleaned = raw
    .replace(/```tool_trace[\s\S]*?```/g, "")
    .replace(/```[a-zA-Z0-9_+-]*\n?/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || raw.trim();
}

export interface BotsRosterPaneProps {
  search: string;
  threads: BotThreadSummary[];
  bots: BotSummary[];
  triggers: BotTriggerDto[];
  threadPreviews: Record<string, string>;
  attentionDots: Record<string, BotAttentionDot>;
  activeThreadId: string | null;
  selectedBotId: string | null;
  onSearchChange: (val: string) => void;
  onNewBot: () => void;
  onNewRoom: () => void;
  onSelectThread: (threadId: string) => void;
  onSelectBotDirectChat: (bot: BotSummary) => void;
  onCollapseRoster: () => void;
}

export function BotsRosterPane(props: BotsRosterPaneProps): JSX.Element {
  return (
    <View
      testID="bots-roster-pane"
      class="flex-1 min-w-0 bg-surface flex-col overflow-hidden"
    >
      <View class="p-3 gap-2 border-b border-border shrink-0">
        <View class="flex-row items-center gap-1.5">
          <View class="flex-1 min-w-0">
            <ToneInput
              value={props.search}
              placeholder="搜索同事或房间…"
              testID="bots-roster-search"
              prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
              onChange={props.onSearchChange}
            />
          </View>
          <Button
            testID="bots-roster-collapse-btn"
            accessibilityLabel="收起左侧名册"
            tooltip={<ToneTooltip label="收起左侧名册" placement="bottom" />}
            style={resolveMotionStyle(MOTION.press)}
            onPress={props.onCollapseRoster}
            class="h-8 w-8 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.96] shrink-0"
          >
            <ToneIcon name="panel-left" size={14} class="tint-ink-secondary" />
          </Button>
        </View>
        <View class="flex-row items-center gap-1.5">
          <ToneButton
            variant="primary"
            size="sm"
            label="+ 新建同事"
            testID="bots-new-bot-btn"
            class="flex-1"
            onPress={props.onNewBot}
          />
          <ToneButton
            variant="secondary"
            size="sm"
            label="+ 新建房间"
            testID="bots-new-room-btn"
            class="flex-1"
            onPress={props.onNewRoom}
          />
        </View>
      </View>

      <Scroll class="flex-1" contentClass="p-2.5 gap-4">
        {/* Upper Section: Collaborative Rooms / Threads */}
        <View class="gap-1">
          <View class="flex-row items-center justify-between px-1.5 py-0.5">
            <Text class="text-xs font-medium text-ink-tertiary">协作房间</Text>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {String(props.threads.length)}
            </Text>
          </View>
          <If
            when={props.threads.length > 0}
            else={
              <View class="px-2 py-2.5">
                <Text class="text-xs text-ink-tertiary">暂无协作房间</Text>
              </View>
            }
          >
            <View class="gap-1">
              <Each of={props.threads} key={(th) => th.id}>
                {(th) => {
                  const isSelected = () => props.activeThreadId === th().id;
                  const threadDot = () => props.attentionDots[th().id];
                  const preview = () =>
                    props.threadPreviews[th().id]
                      ? formatThreadPreviewText(props.threadPreviews[th().id])
                      : `${th().participant_bot_ids.length} 位同事参与`;
                  return (
                    <Button
                      selected={isSelected()}
                      testID={`bots-thread-${th().id}`}
                      style={resolveMotionStyle(MOTION.press)}
                      onPress={() => props.onSelectThread(th().id)}
                      class={`w-full rounded-lg px-2.5 py-2 gap-0.5 items-start ${
                        isSelected()
                          ? "bg-tint-strong"
                          : "bg-transparent hover:bg-tint-field"
                      }`}
                    >
                      <View class="w-full flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                          <If when={Boolean(threadDot() && threadDot() !== "none")}>
                            <View
                              testID={`bots-thread-dot-${th().id}`}
                              class={`h-2 w-2 rounded-full shrink-0 ${attentionDotClass(threadDot(), true)}`}
                            />
                          </If>
                          <Text
                            class={`text-base truncate flex-1 ${
                              isSelected()
                                ? "font-medium text-foreground"
                                : "text-foreground"
                            }`}
                          >
                            {th().title}
                          </Text>
                        </View>
                        <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                          {formatShortTime(th().updated_at)}
                        </Text>
                      </View>
                      <Text class="text-xs text-ink-secondary truncate w-full">
                        {preview()}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>

        {/* Lower Section: AI Colleagues (Bots) */}
        <View class="gap-1">
          <View class="flex-row items-center justify-between px-1.5 py-0.5">
            <Text class="text-xs font-medium text-ink-tertiary">AI 同事</Text>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {String(props.bots.length)}
            </Text>
          </View>
          <If
            when={props.bots.length > 0}
            else={
              <View class="px-2 py-2.5">
                <Text class="text-xs text-ink-tertiary">暂无 AI 同事</Text>
              </View>
            }
          >
            <View class="gap-1">
              <Each of={props.bots} key={(b) => b.id}>
                {(bot) => {
                  const isFocused = () => props.selectedBotId === bot().id;
                  const isOnDuty = () => hasActiveDutyTrigger(props.triggers, bot().id);
                  const dot = () => props.attentionDots[bot().id];
                  return (
                    <Button
                      selected={isFocused()}
                      testID={`bots-bot-${bot().id}`}
                      style={resolveMotionStyle(MOTION.press)}
                      onPress={() => props.onSelectBotDirectChat(bot())}
                      class={`w-full rounded-lg px-2.5 py-2 gap-1 items-start ${
                        isFocused()
                          ? "bg-tint-group"
                          : "bg-transparent hover:bg-tint-field"
                      }`}
                    >
                      <View class="w-full flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                          <View
                            testID={`bots-dot-${bot().id}`}
                            class={`h-2 w-2 rounded-full shrink-0 ${attentionDotClass(dot(), bot().enabled)}`}
                          />
                          <Text class="text-base font-medium text-foreground truncate">
                            {bot().name}
                          </Text>
                        </View>
                        <ToneBadge label={bot().harness_engine} tone="neutral" />
                      </View>
                      <View class="w-full flex-row items-center justify-between gap-2">
                        <Text class="text-xs text-ink-tertiary truncate flex-1">
                          {`@${bot().slug}`}
                        </Text>
                        <If when={isOnDuty()}>
                          <Text
                            testID={`bots-duty-${bot().id}`}
                            class="text-xs font-medium text-added shrink-0"
                          >
                            值班中
                          </Text>
                        </If>
                      </View>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
