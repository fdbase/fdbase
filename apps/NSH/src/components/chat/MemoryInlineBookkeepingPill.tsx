/**
 * MemoryInlineBookkeepingPill — M6 silent single-line collapsed micro-hint for background
 * memory `bookkeeping` tool calls so they never interrupt the chat reading flow.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { ChatToolCall } from "../../lib/types";
import { G2, MOTION, ToneIcon } from "../../ui";

export interface MemoryInlineBookkeepingPillProps {
  calls: readonly ChatToolCall[];
  testIDPrefix?: string;
}

export function MemoryInlineBookkeepingPill(
  props: MemoryInlineBookkeepingPillProps,
): JSX.Element {
  const expanded = signal<boolean>(false);

  return (
    <If when={props.calls.length > 0}>
      <View
        testID={
          props.testIDPrefix
            ? `${props.testIDPrefix}-bookkeeping`
            : "memory-inline-bookkeeping"
        }
        class="w-full gap-1"
      >
        <Button
          testID={
            props.testIDPrefix
              ? `${props.testIDPrefix}-bookkeeping-toggle`
              : "memory-inline-bookkeeping-toggle"
          }
          style={MOTION.hover}
          class="self-start px-2 py-0.5 rounded-full bg-transparent hover:bg-tint-field flex-row items-center gap-1.5"
          onPress={() => expanded.update((v) => !v)}
        >
          <View class="w-1.5 h-1.5 rounded-full bg-ink-tertiary shrink-0" />
          <Text class="text-[11px] text-ink-tertiary tabular-nums">
            {t("memory.inline.bookkeepingSummary", { count: String(props.calls.length) })}
          </Text>
          <ToneIcon
            name={expanded() ? "chevron-down" : "chevron-right"}
            size={10}
            class="tint-ink-tertiary shrink-0"
          />
        </Button>

        <If when={expanded()}>
          <View
            testID={
              props.testIDPrefix
                ? `${props.testIDPrefix}-bookkeeping-list`
                : "memory-inline-bookkeeping-list"
            }
            style={G2}
            class="rounded-[8px] bg-tint-field px-2.5 py-1.5 gap-1"
          >
            <Each of={props.calls} key={(c) => c.id}>
              {(call) => (
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-[11px] text-ink-secondary truncate flex-1">
                    {call().summary || call().name}
                  </Text>
                  <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
                    {call().name}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}
