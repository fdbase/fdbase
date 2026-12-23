import { memo } from "react";

import { ToneReasoningPanel } from "@/components/tone/reasoning-panel";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneTokenMeter, type ToneTokenBreakdown } from "@/components/tone/token-meter";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import type { ToneLocale } from "@/lib/tone-format";

import { useHubStreamingTail, useHubStreamingTokensPerSec } from "./streaming-store";

export interface HubStreamingTailProps {
  chatId: string;
  messageId: string;
  baseContent: string;
  baseThinking?: string;
  baseThinkingDurationSec?: number;
  waitingText: string;
  locale: ToneLocale;
}

/**
 * O(1) streaming tail leaf component: subscribes directly to `hubStreamingStore` via
 * `useSyncExternalStore` + rAF coalescing so token deltas re-render ONLY this leaf
 * instead of the 7,000-line `HubView` root and historical messages.
 */
export const HubStreamingTail = memo(function HubStreamingTail({
  chatId,
  messageId,
  baseContent,
  baseThinking,
  baseThinkingDurationSec,
  waitingText,
  locale,
}: HubStreamingTailProps) {
  const tail = useHubStreamingTail(chatId, messageId);
  const combinedContent = tail?.content ? baseContent + tail.content : baseContent;
  const combinedThinking = tail?.thinking ? (baseThinking ?? "") + tail.thinking : baseThinking;
  const durationSec = tail?.thinkingDurationSec ?? baseThinkingDurationSec;
  const hasContent = Boolean(combinedContent);

  return (
    <div className="space-y-2.5" data-slot="hub-streaming-tail">
      {combinedThinking && (
        <ToneReasoningPanel
          status={!hasContent ? "thinking" : "done"}
          durationSec={durationSec}
          defaultOpen={!hasContent}
          content={
            <ToneStreamMarkdown
              content={combinedThinking}
              mode={!hasContent ? "streaming" : "static"}
              isAnimating={!hasContent}
              size="sm"
              controls={false}
              locale={locale}
              className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
            />
          }
          locale={locale}
        />
      )}
      {hasContent ? (
        <div className="min-w-0 max-w-full">
          <ToneStreamMarkdown
            content={combinedContent}
            mode="streaming"
            isAnimating
            caret="circle"
            size="sm"
            locale={locale}
          />
        </div>
      ) : (
        <ToneThinkingShimmer text={waitingText} />
      )}
    </div>
  );
});

export interface HubTokenMeterWithStreamProps {
  chatId?: string | null;
  usedTokens: number;
  maxTokens: number;
  breakdown?: ToneTokenBreakdown;
  model?: string;
  onOpenTray: () => void;
  locale: ToneLocale;
}

/**
 * Isolated leaf wrapper around `ToneTokenMeter` so live `tokensPerSec` updates during
 * streaming never re-render `HubView` root.
 */
export const HubTokenMeterWithStream = memo(function HubTokenMeterWithStream({
  chatId,
  usedTokens,
  maxTokens,
  breakdown,
  model,
  onOpenTray,
  locale,
}: HubTokenMeterWithStreamProps) {
  const tokensPerSec = useHubStreamingTokensPerSec(chatId);
  return (
    <ToneTokenMeter
      usedTokens={usedTokens}
      maxTokens={maxTokens}
      breakdown={breakdown}
      tokensPerSec={tokensPerSec}
      model={model}
      align="end"
      onOpenTray={onOpenTray}
      locale={locale}
    />
  );
});
