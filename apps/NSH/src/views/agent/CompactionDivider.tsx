/**
 * CompactionDivider — Restrained long-context compaction divider for chat transcripts.
 * Displays hairlines on both sides + centered monochrome capsule (`tabular-nums`) that
 * expands/collapses a solid paper summary card on press. Bilingual via `resolvedLocale()`.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ToneIcon } from "../../ui";
import { AGENT_MOTION, G2 } from "./motionPresets";

export interface CompactionDividerProps {
  compactedCount: number;
  summary?: string | null;
  createdAt?: string | null;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}

export function CompactionDivider(props: CompactionDividerProps): JSX.Element {
  const expanded = signal<boolean>(Boolean(props.defaultExpanded));

  const isEn = () => resolvedLocale() === "en";
  const safeCount = () => Math.max(0, Math.floor(props.compactedCount));
  const summaryText = () => (props.summary ?? "").trim();
  const hasSummary = () => summaryText().length > 0;
  const prefix = () => props.testIDPrefix ?? "compaction-divider";

  const capsuleLabel = (): string => {
    const count = safeCount();
    if (isEn()) {
      const base = `Compacted ${count} ${count === 1 ? "message" : "messages"}`;
      if (!hasSummary()) return base;
      return expanded() ? `${base} · Hide summary` : `${base} · View summary`;
    }
    const base = `已压缩 ${count} 条历史消息`;
    if (!hasSummary()) return base;
    return expanded() ? `${base} · 收起摘要` : `${base} · 查看摘要`;
  };

  const handleToggle = () => {
    if (!hasSummary()) return;
    expanded.update((v) => !v);
  };

  return (
    <View testID={prefix()} class="w-full py-2 gap-2">
      <View class="w-full flex-row items-center gap-3">
        <View class="flex-1 border-b border-border" />
        <Button
          testID={`${prefix()}-toggle`}
          disabled={!hasSummary()}
          accessibilityLabel={capsuleLabel()}
          style={AGENT_MOTION.press}
          onPress={handleToggle}
          class="px-3 py-1 rounded-full bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 shrink-0"
        >
          <ToneIcon name="layers" size={12} class="tint-ink-tertiary shrink-0" />
          <Text class="text-sm font-medium text-ink-secondary tabular-nums">
            {capsuleLabel()}
          </Text>
          <If when={hasSummary()}>
            <ToneIcon
              name={expanded() ? "chevron-down" : "chevron-right"}
              size={12}
              class="tint-ink-tertiary shrink-0"
            />
          </If>
        </Button>
        <View class="flex-1 border-b border-border" />
      </View>

      <If when={expanded() && hasSummary()}>
        <View
          testID={`${prefix()}-summary`}
          style={G2}
          class="w-full rounded-[12px] bg-surface px-3.5 py-2.5 gap-1.5"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base font-medium text-foreground">
              {isEn() ? "Context summary" : "上下文摘要"}
            </Text>
            <If when={Boolean(props.createdAt)}>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {props.createdAt ?? ""}
              </Text>
            </If>
          </View>
          <Text class="text-sm text-ink-secondary leading-relaxed">{summaryText()}</Text>
        </View>
      </If>
    </View>
  );
}
