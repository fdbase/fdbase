/**
 * Isolated headless test harness for `BotsView` (`nsh/test`).
 * Exercises real `/api/v1/spaces/{space_id}/bots*` & `/api/v1/approvals/*` OpenAPI contracts
 * via `nsh/test` `network` stubs, plus simulated real-time SSE bot stream events.
 */
import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { dispatchBotStreamEvent } from "../../lib/store";
import { ToneToastHost } from "../../ui";
import { BotsView } from "../BotsView";

function BotsTestHarness() {
  return (
    <View class="flex-1 bg-background flex-col" testID="bots-harness">
      <View class="flex-row items-center gap-1 px-2 py-0.5 bg-surface border-b border-border">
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
          class="px-1.5 py-0.5 rounded bg-tint-field"
        >
          <Text class="text-[10px] text-ink-tertiary">emit-delta</Text>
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
          class="px-1.5 py-0.5 rounded bg-tint-field"
        >
          <Text class="text-[10px] text-ink-tertiary">emit-tool</Text>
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
          class="px-1.5 py-0.5 rounded bg-tint-field"
        >
          <Text class="text-[10px] text-ink-tertiary">emit-activity</Text>
        </Button>
      </View>
      <BotsView />
      <ToneToastHost />
    </View>
  );
}

mount(BotsTestHarness);
