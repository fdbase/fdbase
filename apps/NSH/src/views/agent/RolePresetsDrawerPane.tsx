/**
 * RolePresetsDrawerPane — Lightweight 1+N Role Presets (专职岗位) view inside the
 * unified AI Hub (ADR-0008 §3.2), replacing the old parallel Bots second chat room.
 *
 * Shown only when `core.bots` / `core.agent.bots` is effectively enabled.
 * Starting a conversation with a role preset opens directly in the unified AI Hub stream.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import type { BotItem } from "../../lib/types";
import { ToneButton, ToneEmpty, ToneIcon } from "../../ui";
import { G2 } from "./motionPresets";

export interface RolePresetsDrawerPaneProps {
  bots: BotItem[];
  onStartChatWithBot: (bot: BotItem) => void;
  onBackToChat: () => void;
  onOpenSupervisor: () => void;
}

export function RolePresetsDrawerPane(props: RolePresetsDrawerPaneProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  return (
    <View testID="agent-role-presets-pane" class="flex-1 bg-background flex-col min-w-[360px]">
      <View class="h-[52px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0">
          <ToneIcon name="users" size={15} class="tint-ink-secondary shrink-0" />
          <Text class="text-base font-semibold text-foreground truncate">
            {isZh() ? "专职岗位（1 + N 角色预设）" : "Role Presets (1 + N Specialists)"}
          </Text>
        </View>
        <View class="flex-row items-center gap-2 shrink-0">
          <ToneButton
            variant="ghost"
            size="sm"
            testID="role-presets-open-supervisor"
            label={isZh() ? "返回总管" : "Super Agent"}
            onPress={props.onOpenSupervisor}
          />
          <ToneButton
            variant="secondary"
            size="sm"
            testID="role-presets-back-chat"
            label={isZh() ? "返回对话" : "Back to Chat"}
            onPress={props.onBackToChat}
          />
        </View>
      </View>

      <Scroll class="flex-1" contentClass="px-6 py-5 items-center">
        <View class="w-full max-w-[780px] gap-4">
          <Text class="text-xs text-ink-secondary leading-relaxed">
            {isZh()
              ? "专职岗位共享当前空间记忆与知识资产，提供独立的岗位指令、权限天花板与默认执行器。所有对话统一在 AI 工作台内运行。"
              : "Role presets share your space memory while enforcing role-specific prompts, permission ceilings, and default executors inside the unified AI Hub."}
          </Text>

          <If
            when={props.bots.length > 0}
            else={
              <ToneEmpty
                title={isZh() ? "暂无专职岗位预设" : "No role presets yet"}
                description={
                  isZh()
                    ? "默认总管已可直接处理大多数任务；需要硬权限隔离或多机分工时可配置专职岗位。"
                    : "Your Space Super Agent handles most tasks by default. Add role presets when you need strict permission ceilings."
                }
                actionLabel={isZh() ? "使用总管对话" : "Chat with Super Agent"}
                onAction={props.onOpenSupervisor}
              />
            }
          >
            <View class="gap-2.5">
              <Each of={props.bots} key={(b) => b.id}>
                {(bot) => (
                  <View
                    testID={`role-preset-card-${bot().id}`}
                    style={G2}
                    class="w-full rounded-lg bg-panel border border-border px-4 py-3 flex-row items-center justify-between gap-3"
                  >
                    <View class="flex-1 min-w-0 gap-1">
                      <View class="flex-row items-center gap-2 min-w-0">
                        <Text class="text-sm font-semibold text-foreground truncate">
                          {bot().name}
                        </Text>
                        <Text class="text-xs font-mono text-ink-tertiary shrink-0">
                          {`@${bot().slug}`}
                        </Text>
                      </View>
                      <If when={Boolean(bot().role?.trim() || bot().model?.trim())}>
                        <Text class="text-xs text-ink-secondary truncate">
                          {[bot().role, bot().model].filter(Boolean).join(" · ")}
                        </Text>
                      </If>
                    </View>

                    <ToneButton
                      variant="primary"
                      size="sm"
                      testID={`role-preset-chat-${bot().id}`}
                      label={isZh() ? "发起对话" : "Start Chat"}
                      onPress={() => props.onStartChatWithBot(bot())}
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
