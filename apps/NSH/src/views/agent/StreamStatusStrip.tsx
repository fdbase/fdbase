/**
 * StreamStatusStrip — Quiet monochromatic single-row streaming stage indicator.
 * Shows stage icon + text, `tabular-nums` elapsed time, optional queue count, and
 * optional Inspector trigger without blinking dots or glow effects.
 */
import { computed, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ToneIcon, type ToneIconName } from "../../ui";
import { AGENT_MOTION, G2 } from "./motionPresets";

export type StreamStage = "thinking" | "tooling" | "responding" | "queued";

export interface StreamStatusStripProps {
  stage: StreamStage;
  elapsedSec?: number;
  toolName?: string;
  queuedCount?: number;
  onOpenInspector?: () => void;
  testIDPrefix?: string;
}

const STAGE_ICONS: Record<StreamStage, ToneIconName> = {
  thinking: "brain",
  tooling: "terminal",
  responding: "message-square",
  queued: "clock",
};

function formatElapsedSec(sec: number | undefined): string {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 0) return "";
  if (sec < 60) {
    const val = sec < 10 && !Number.isInteger(sec) ? sec.toFixed(1) : String(Math.floor(sec));
    return `${val}s`;
  }
  return `${Math.floor(sec / 60)}m ${String(Math.floor(sec % 60)).padStart(2, "0")}s`;
}

export function StreamStatusStrip(props: StreamStatusStripProps): JSX.Element {
  const prefix = () => props.testIDPrefix ?? "stream-status-strip";
  const isEn = () => resolvedLocale() === "en";

  const stageLabel = computed<string>(() => {
    const tool = props.toolName?.trim();
    const count = props.queuedCount ?? 0;
    const en = isEn();
    if (props.stage === "thinking") return en ? "Thinking" : "思考中";
    if (props.stage === "tooling") {
      return en ? (tool ? `Running ${tool}` : "Running tool") : tool ? `调用 ${tool}` : "执行工具中";
    }
    if (props.stage === "responding") return en ? "Responding" : "生成回复中";
    return en
      ? count > 0 ? `Queued · ${count}` : "Queued"
      : count > 0 ? `排队等待 · ${count} 条` : "排队等待中";
  });

  const elapsedLabel = computed<string>(() => formatElapsedSec(props.elapsedSec));
  const extraQueueLabel = computed<string>(() => {
    const count = props.queuedCount ?? 0;
    if (props.stage === "queued" || count <= 0) return "";
    return isEn() ? `${count} queued` : `排队 ${count}`;
  });

  return (
    <View
      testID={prefix()}
      style={G2}
      class="w-full px-3 py-1.5 rounded-[10px] bg-tint-field flex-row items-center justify-between gap-2"
    >
      <View class="flex-row items-center gap-2 flex-1 min-w-0">
        <ToneIcon name={STAGE_ICONS[props.stage]} size={13} class="tint-ink-secondary shrink-0" />
        <Text testID={`${prefix()}-stage`} class="text-sm font-medium text-foreground truncate flex-1 min-w-0">
          {stageLabel()}
        </Text>
      </View>

      <View class="flex-row items-center gap-2 shrink-0">
        <If when={Boolean(extraQueueLabel())}>
          <Text testID={`${prefix()}-queued`} class="text-xs text-ink-tertiary tabular-nums">
            {extraQueueLabel()}
          </Text>
        </If>
        <If when={Boolean(elapsedLabel())}>
          <Text testID={`${prefix()}-elapsed`} class="text-xs text-ink-tertiary tabular-nums">
            {elapsedLabel()}
          </Text>
        </If>
        <If when={Boolean(props.onOpenInspector)}>
          <Button
            testID={`${prefix()}-inspector`}
            accessibilityLabel={isEn() ? "Open inspector" : "打开检查器"}
            style={AGENT_MOTION.press}
            onPress={() => props.onOpenInspector?.()}
            class="px-2.5 py-1 rounded-[8px] bg-transparent hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Text class="text-base text-ink-secondary">{isEn() ? "Inspector" : "检查器"}</Text>
            <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary" />
          </Button>
        </If>
      </View>
    </View>
  );
}
