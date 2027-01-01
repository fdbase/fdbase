/**
 * Isolated headless test harness for `BotsView` (`nsh/test`).
 * Exercises real `/api/v1/spaces/{space_id}/bots*`, `/api/v1/providers`, `/api/v1/mcp/servers`,
 * & `/api/v1/approvals/*` OpenAPI contracts via `nsh/test` `network` stubs, plus simulated
 * real-time SSE bot stream events and SSE disconnect/reconnect transitions.
 */
import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { dispatchBotStreamEvent } from "../../lib/store";
import { ToneToastHost } from "../../ui";
import { BotsView } from "../BotsView";

function BotsTestHarness() {
  return (
    <View class="flex-1 bg-background flex-col" testID="bots-harness">
      <View class="flex-row flex-wrap items-center gap-1 px-2 py-0.5 bg-surface border-b border-border">
        <Button
          testID="harness-emit-delta"
          onPress={() =>
            dispatchBotStreamEvent({
              type: "bot_reply_delta",
              payload: {
                space_id: "default",
                thread_id: "th-release",
                bot_id: "bot-dev",
                bot_slug: "dev-buddy",
                bot_name: "研发搭子",
                delta: "正在实时吐字检查发布清单…",
                done: false,
              },
            })
          }
          class="px-1.5 py-0.5 rounded-xs bg-tint-field"
        >
          <Text class="text-xs text-ink-tertiary">emit-delta</Text>
        </Button>
        <Button
          testID="harness-emit-tool-step"
          onPress={() =>
            dispatchBotStreamEvent({
              type: "bot_tool_step",
              payload: {
                space_id: "default",
                thread_id: "th-release",
                bot_id: "bot-dev",
                bot_slug: "dev-buddy",
                tool_name: "core.tables.write",
                summary: "写入数据表待人工审批",
                status: "pending_approval",
                approval_id: "apr-bot-1",
              },
            })
          }
          class="px-1.5 py-0.5 rounded-xs bg-tint-field"
        >
          <Text class="text-xs text-ink-tertiary">emit-tool</Text>
        </Button>
        <Button
          testID="harness-emit-activity"
          onPress={() =>
            dispatchBotStreamEvent({
              type: "bot_activity",
              payload: {
                space_id: "default",
                thread_id: "th-direct-data",
                bot_id: "bot-data",
                action: "reply_posted",
                summary: "台账巡检有新进展",
                attention_dot: "unread",
              },
            })
          }
          class="px-1.5 py-0.5 rounded-xs bg-tint-field"
        >
          <Text class="text-xs text-ink-tertiary">emit-activity</Text>
        </Button>
        <Button
          testID="harness-emit-thinking-start"
          onPress={() =>
            dispatchBotStreamEvent({
              type: "bot_thinking_delta",
              payload: {
                space_id: "default",
                room_id: "th-release",
                thread_id: "th-release",
                bot_id: "bot-dev",
                message_id: "msg-think-1",
                bot_slug: "dev-buddy",
                bot_name: "研发搭子",
                delta: "正在分析版本发布清单和契约变更",
                done: false,
                elapsed_ms: 2100,
              },
            })
          }
          class="px-1.5 py-0.5 rounded-xs bg-tint-field"
        >
          <Text class="text-xs text-ink-tertiary">emit-think</Text>
        </Button>
        <Button
          testID="harness-emit-thinking-done"
          onPress={() =>
            dispatchBotStreamEvent({
              type: "bot_thinking_delta",
              payload: {
                space_id: "default",
                room_id: "th-release",
                thread_id: "th-release",
                bot_id: "bot-dev",
                message_id: "msg-think-1",
                bot_slug: "dev-buddy",
                bot_name: "研发搭子",
                delta: "",
                done: true,
                elapsed_ms: 3400,
              },
            })
          }
          class="px-1.5 py-0.5 rounded-xs bg-tint-field"
        >
          <Text class="text-xs text-ink-tertiary">emit-think-done</Text>
        </Button>
        <Button
          testID="harness-emit-read-group"
          onPress={() => {
            dispatchBotStreamEvent({
              type: "bot_tool_step",
              payload: {
                space_id: "default",
                thread_id: "th-release",
                bot_id: "bot-dev",
                bot_slug: "dev-buddy",
                tool_name: "core.kb.search",
                summary: "检索发布规范文档",
                status: "completed",
              },
            });
            dispatchBotStreamEvent({
              type: "bot_tool_step",
              payload: {
                space_id: "default",
                thread_id: "th-release",
                bot_id: "bot-dev",
                bot_slug: "dev-buddy",
                tool_name: "workspace.read_file",
                summary: "读取变更日志",
                status: "completed",
              },
            });
          }}
          class="px-1.5 py-0.5 rounded-xs bg-tint-field"
        >
          <Text class="text-xs text-ink-tertiary">emit-read-group</Text>
        </Button>
        <Button
          testID="harness-emit-sse-reconnecting"
          onPress={() =>
            dispatchBotStreamEvent({
              type: "bot_activity",
              payload: {
                space_id: "default",
                thread_id: "th-release",
                bot_id: "bot-dev",
                action: "sse_reconnecting",
                summary: "SSE reconnecting",
                attention_dot: "none",
              },
            })
          }
          class="px-1.5 py-0.5 rounded-xs bg-tint-field"
        >
          <Text class="text-xs text-ink-tertiary">emit-sse-drop</Text>
        </Button>
      </View>
      <BotsView />
      <ToneToastHost />
    </View>
  );
}

mount(BotsTestHarness);
