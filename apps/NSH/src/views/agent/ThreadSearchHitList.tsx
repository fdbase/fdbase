/**
 * ThreadSearchHitList — Compact conversation search results distinguishing title matches
 * from message excerpt hits, with direct click-to-jump navigation and restrained fill steps.
 */
import { computed, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ToneIcon } from "../../ui";
import { AGENT_MOTION } from "./motionPresets";

export interface ThreadSearchHit {
  id: string;
  conversationId: string;
  conversationTitle: string;
  snippet?: string;
  matchedIn: "title" | "message";
  updatedAt?: string;
}

export interface ThreadSearchHitListProps {
  hits: readonly ThreadSearchHit[];
  loading?: boolean;
  query: string;
  activeConversationId?: string | null;
  onSelectConversation: (conversationId: string, hit: ThreadSearchHit) => void;
  testIDPrefix?: string;
}

function formatHitTimestamp(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "";
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return trimmed.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function ThreadSearchHitList(props: ThreadSearchHitListProps): JSX.Element {
  const prefix = () => props.testIDPrefix ?? "thread-search-hits";
  const isEn = () => resolvedLocale() === "en";

  const summaryLabel = computed<string>(() =>
    isEn() ? `${props.hits.length} matches` : `共 ${props.hits.length} 条匹配`,
  );

  const emptyMessage = computed<string>(() => {
    const q = props.query.trim();
    if (!q) {
      return isEn() ? "Type keywords to search titles or messages" : "输入关键词搜索会话标题或消息正文";
    }
    return isEn() ? `No matches for "${q}"` : `未找到与「${q}」相关的结果`;
  });

  return (
    <View testID={prefix()} class="w-full gap-1">
      <If when={Boolean(props.loading)}>
        <View testID={`${prefix()}-loading`} class="px-3 py-4 items-center">
          <Text class="text-xs text-ink-tertiary">{isEn() ? "Searching…" : "正在搜索…"}</Text>
        </View>
      </If>

      <If when={!props.loading && props.hits.length === 0}>
        <View testID={`${prefix()}-empty`} class="px-3 py-4 items-center">
          <Text class="text-xs text-ink-secondary text-center">{emptyMessage()}</Text>
        </View>
      </If>

      <If when={!props.loading && props.hits.length > 0}>
        <View class="w-full gap-0.5">
          <Text testID={`${prefix()}-count`} class="px-2.5 pb-1 text-xs text-ink-tertiary tabular-nums">
            {summaryLabel()}
          </Text>
          <Each of={props.hits} key={(hit) => hit.id}>
            {(hit) => {
              const isActive = () => props.activeConversationId === hit().conversationId;
              const isMessageHit = () => hit().matchedIn === "message";
              const snippetText = () => hit().snippet?.trim() ?? "";
              const timeText = () => formatHitTimestamp(hit().updatedAt);

              return (
                <Button
                  testID={`${prefix()}-hit-${hit().id}`}
                  selected={isActive()}
                  accessibilityLabel={hit().conversationTitle}
                  style={AGENT_MOTION.hover}
                  onPress={() => props.onSelectConversation(hit().conversationId, hit())}
                  class={`w-full px-2.5 py-2 rounded-[10px] flex-col items-start gap-1 focus-visible:outline-2 focus-visible:outline-ring ${
                    isActive() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <View class="w-full flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                      <ToneIcon
                        name={isMessageHit() ? "align-left" : "message-square"}
                        size={13}
                        class={isMessageHit() ? "tint-ink-tertiary shrink-0" : "tint-ink-secondary shrink-0"}
                      />
                      <Text
                        class={`text-sm truncate flex-1 min-w-0 ${
                          isActive() ? "font-semibold text-foreground" : "font-medium text-foreground"
                        }`}
                      >
                        {hit().conversationTitle}
                      </Text>
                    </View>

                    <View class="flex-row items-center gap-1.5 shrink-0">
                      <Text testID={`${prefix()}-kind-${hit().id}`} class="text-xs text-ink-tertiary shrink-0">
                        {isMessageHit() ? (isEn() ? "Message" : "消息") : isEn() ? "Title" : "标题"}
                      </Text>
                      <If when={Boolean(timeText())}>
                        <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">{timeText()}</Text>
                      </If>
                    </View>
                  </View>

                  <If when={isMessageHit() && Boolean(snippetText())}>
                    <Text testID={`${prefix()}-snippet-${hit().id}`} class="w-full pl-5 text-xs text-ink-secondary truncate">
                      {snippetText()}
                    </Text>
                  </If>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
