/**
 * ExecutorModeStrip — Compact approval-mode + local workspace/node selector rendered
 * inside the unified Composer Executor Chip popover (ADR-0008 §5 Constitution #4).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { ExecutionPermissionMode } from "../../lib/types";
import { MOTION, resolveMotionStyle, ToneIcon } from "../../ui";

export interface ExecutorModeStripProps {
  mode: ExecutionPermissionMode;
  onChange: (mode: ExecutionPermissionMode) => void;
  workspaceHint?: string | null;
  testIDPrefix: string;
}

const MODE_OPTIONS: readonly {
  value: ExecutionPermissionMode;
  zh: string;
  en: string;
}[] = [
  { value: "plan", zh: "只读规划", en: "Plan" },
  { value: "ask", zh: "每次询问", en: "Ask" },
  { value: "guarded", zh: "守卫模式", en: "Guarded" },
  { value: "auto", zh: "自动执行", en: "Auto" },
];

export function formatCompactPermissionLabel(mode?: ExecutionPermissionMode | null): string {
  if (!mode) return "";
  const isZh = resolvedLocale() === "zh-CN";
  const hit = MODE_OPTIONS.find((m) => m.value === mode);
  if (!hit) return "";
  return isZh ? hit.zh : hit.en;
}

export function ExecutorModeStrip(props: ExecutorModeStripProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  return (
    <View
      testID={`${props.testIDPrefix}-executor-mode-section`}
      class="border-t border-border pt-2 px-1.5 gap-1.5"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <ToneIcon name="shield" size={13} class="tint-ink-secondary" />
          <Text class="text-base font-medium text-foreground">
            {isZh() ? "审批档位" : "Approval Mode"}
          </Text>
        </View>
        <If when={Boolean(props.workspaceHint?.trim())}>
          <Text
            testID={`${props.testIDPrefix}-executor-workspace`}
            class="text-sm font-mono text-ink-tertiary truncate max-w-[160px]"
          >
            {props.workspaceHint ?? ""}
          </Text>
        </If>
      </View>

      <View class="flex-row items-center gap-1">
        <Each of={[...MODE_OPTIONS]} key={(opt) => opt.value}>
          {(opt) => {
            const active = () => props.mode === opt().value;
            return (
              <Button
                testID={`${props.testIDPrefix}-exec-mode-${opt().value}`}
                selected={active()}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => props.onChange(opt().value)}
                class={`flex-1 min-h-8 px-1.5 py-1 rounded-sm items-center justify-center active:scale-[0.97] ${
                  active() ? "bg-tint-strong" : "bg-tint-field hover:bg-tint-strong"
                }`}
              >
                <Text
                  class={`text-base truncate ${
                    active() ? "font-semibold text-foreground" : "text-ink-secondary"
                  }`}
                >
                  {isZh() ? opt().zh : opt().en}
                </Text>
              </Button>
            );
          }}
        </Each>
      </View>
    </View>
  );
}
