import { BookmarkPlus } from "lucide-react";
import { Suspense, lazy, useMemo } from "react";

import type { HubInspectorTarget } from "@/components/hub/HubInspectorPane";
import {
  AssistantMessageBody,
  AssistantMessageMeta,
  HubEmptyWelcomeState,
  renderUserTextWithFdbLinks,
} from "@/components/hub/HubMessageParts";
import { HubStreamingTail } from "@/components/hub/HubStreamingTail";
import type { ActiveChat } from "@/components/hub/hub-types";
import { formatCompactTimestamp, isUpstreamErrorMessage } from "@/components/hub/hub-utils";
import {
  filterHubThreadMessages,
  resolveHubInspectorTargetKey,
} from "@/components/hub/hub-view-helpers";
import type { ToolDiffInspectPayload } from "@/components/hub/ToolCallTimeline";
import { ToneChatThread, type ToneChatThreadMessage } from "@/components/tone/chat-thread";
import type { ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import type { ToneModelOption } from "@/components/ui/model-switcher";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { useI18n } from "@/lib/i18n";
import type { MarkdownArtifactOpenPayload } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type { SkillItem } from "@/types";

const LazyToneSplitPane = lazy(() =>
  import("@/components/tone/split-pane").then((m) => ({ default: m.ToneSplitPane })),
);
const LazyHubInspectorPane = lazy(() =>
  import("@/components/hub/HubInspectorPane").then((m) => ({ default: m.HubInspectorPane })),
);

export interface HubCaptureToKbPayload {
  title?: string;
  content: string;
  sourceChannelId?: string;
  sourceMessageRef?: string;
}

export interface HubThreadViewProps {
  activeChat: ActiveChat | null;
  selectedSpaceSlug: string;
  spaceTitle: string;
  isRunning: boolean;
  submitting: boolean;
  isMultiAiRoomTurn: boolean;
  isDesktopWide: boolean;
  threadSearchQuery: string;
  promotingTarget: string | null;
  inspectorTarget: HubInspectorTarget | null;
  activeProviderBrandKey: string;
  activeModelOption?: ToneModelOption;
  activeModelValue: string;
  starterPrompts: ReadonlyArray<string>;
  enabledSkills: ReadonlyArray<SkillItem>;
  onAbort: () => void;
  onEditUserMessage: (content: string) => void;
  onInspectDiff: (payload: ToolDiffInspectPayload) => void;
  onOpenSource: (source: ToneCitationSource) => void;
  onOpenArtifact: (payload: MarkdownArtifactOpenPayload) => void;
  onRegenerateFromIndex: (idx: number) => void;
  onPromoteToKB: (seq?: number) => void;
  onCaptureToKB?: (payload: HubCaptureToKbPayload) => void;
  onSmartNavigateUri: FdbNavigateHandler;
  onNavigateUri?: FdbNavigateHandler;
  onSelectStarter: (starter: string) => void;
  onSelectSkillPrompt: (promptText: string) => void;
  onCloseInspector: () => void;
}

export function HubThreadView({
  activeChat,
  selectedSpaceSlug,
  spaceTitle,
  isRunning,
  submitting,
  isMultiAiRoomTurn,
  isDesktopWide,
  threadSearchQuery,
  promotingTarget,
  inspectorTarget,
  activeProviderBrandKey,
  activeModelOption,
  activeModelValue,
  starterPrompts,
  enabledSkills,
  onAbort,
  onEditUserMessage,
  onInspectDiff,
  onOpenSource,
  onOpenArtifact,
  onRegenerateFromIndex,
  onPromoteToKB,
  onCaptureToKB,
  onSmartNavigateUri,
  onNavigateUri,
  onSelectStarter,
  onSelectSkillPrompt,
  onCloseInspector,
}: HubThreadViewProps) {
  const { toneLocale, t } = useI18n();
  const threadSearchTrimmed = threadSearchQuery.trim().toLowerCase();

  const threadMessages = useMemo<ReadonlyArray<ToneChatThreadMessage>>(() => {
    if (!activeChat) return [];
    const indexedMessages = filterHubThreadMessages(activeChat.messages, threadSearchQuery);
    const items: ToneChatThreadMessage[] = indexedMessages.map(({ msg, idx }) => {
      const isMsgStreaming = msg.status === "streaming";
      const timestamp = formatCompactTimestamp(msg.created_at, toneLocale) || undefined;
      if (msg.role === "user") {
        return {
          id: msg.id,
          role: "user",
          author: msg.sender_name,
          timestamp,
          copyText: msg.content || undefined,
          editLabel: t("hub.editResend"),
          onEdit: !isRunning && !submitting ? () => onEditUserMessage(msg.content) : undefined,
          content: (
            <div className="tn-prose-cjk min-w-0 max-w-full whitespace-pre-wrap break-words">
              {renderUserTextWithFdbLinks(msg.content, toneLocale, onSmartNavigateUri)}
            </div>
          ),
        };
      }
      const isErrorBubble = !isMsgStreaming && isUpstreamErrorMessage(msg);
      const effectiveBodyText = isErrorBubble ? "" : msg.content;
      const hasThinking = Boolean(msg.thinking);
      const hasTools = Boolean(msg.tool_calls && msg.tool_calls.length > 0);
      const waitingText = hasTools
        ? t("hub.waitingTools")
        : hasThinking
          ? t("hub.thinking")
          : t("hub.waitingFirstToken");
      return {
        id: msg.id,
        role: "assistant",
        author: msg.sender_name,
        timestamp,
        meta:
          (!isMsgStreaming && hasThinking) || hasTools ? (
            <AssistantMessageMeta
              thinking={isMsgStreaming ? undefined : msg.thinking}
              thinkingDurationSec={msg.thinkingDurationSec}
              hasContent={Boolean(msg.content)}
              isStreaming={isMsgStreaming}
              toolCalls={msg.tool_calls}
              locale={toneLocale}
              onInspectDiff={onInspectDiff}
            />
          ) : undefined,
        content: isErrorBubble ? null : isMsgStreaming ? (
          <HubStreamingTail
            chatId={activeChat.id}
            messageId={msg.id}
            baseContent={effectiveBodyText}
            baseThinking={msg.thinking}
            baseThinkingDurationSec={msg.thinkingDurationSec}
            waitingText={waitingText}
            locale={toneLocale}
          />
        ) : (
          <AssistantMessageBody
            content={effectiveBodyText}
            citations={msg.citations}
            approval={msg.approval}
            contextManifest={msg.contextManifest}
            isStreaming={isMsgStreaming}
            waitingText={waitingText}
            fallbackDomain={t("hub.citation.spaceRef")}
            approvalFallbackTitle={t("hub.approval.title")}
            openCenterLabel={t("hub.approval.openCenter")}
            approvedToast={t("hub.approval.approvedToast")}
            rejectedToast={t("hub.approval.rejectedToast")}
            failFallback={t("hub.sendFailed")}
            locale={toneLocale}
            onNavigateUri={onSmartNavigateUri}
            onOpenSource={onOpenSource}
            onOpenArtifact={onOpenArtifact}
          />
        ),
        copyText: isErrorBubble ? undefined : effectiveBodyText || undefined,
        streaming: isMsgStreaming,
        status: isErrorBubble ? "error" : msg.status === "aborted" ? "aborted" : "normal",
        error: isErrorBubble ? msg.error || msg.content || t("hub.genFailedFallback") : undefined,
        showFeedback: !isErrorBubble,
        onRegenerate: !isMsgStreaming ? () => onRegenerateFromIndex(idx) : undefined,
        actions:
          !isMsgStreaming && !isErrorBubble && Boolean(effectiveBodyText) ? (
            onCaptureToKB ? (
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={() =>
                  onCaptureToKB({
                    title: activeChat.title,
                    content: effectiveBodyText,
                    sourceChannelId: activeChat.id,
                    sourceMessageRef: msg.seq ? `seq:${msg.seq}` : msg.id,
                  })
                }
              >
                <BookmarkPlus
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("kbLiving.capture.button")}
              </ToneButton>
            ) : activeChat.backend === "conversations" ? (
              <ToneButton
                variant="ghost"
                size="xs"
                loading={Boolean(msg.seq && promotingTarget === `seq:${msg.seq}`)}
                onClick={() => onPromoteToKB(msg.seq)}
              >
                <BookmarkPlus
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("hub.saveToKb")}
              </ToneButton>
            ) : undefined
          ) : undefined,
      };
    });
    const lastMsg = activeChat.messages[activeChat.messages.length - 1];
    if (isRunning && lastMsg?.role === "user" && !threadSearchTrimmed) {
      items.push({
        id: "__pending-first-token__",
        role: "assistant",
        streaming: true,
        content: <ToneThinkingShimmer text={t("hub.waitingFirstToken")} />,
      });
    }
    return items;
  }, [
    activeChat,
    isRunning,
    onEditUserMessage,
    onInspectDiff,
    onOpenArtifact,
    onOpenSource,
    onPromoteToKB,
    onCaptureToKB,
    onRegenerateFromIndex,
    onSmartNavigateUri,
    promotingTarget,
    submitting,
    t,
    threadSearchQuery,
    threadSearchTrimmed,
    toneLocale,
  ]);

  const chatThreadNode = (
    <div key={activeChat?.id ?? "__new__"} className="tone-view-enter flex min-h-0 flex-1 flex-col">
      <ToneChatThread
        threadKey={activeChat?.id ?? "__new__"}
        messages={threadMessages}
        streaming={isRunning}
        onStop={isRunning ? onAbort : undefined}
        stopLabel={activeChat?.isRoom || isMultiAiRoomTurn ? t("hub.room.stopRoom") : t("hub.stop")}
        locale={toneLocale}
        className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
        scrollClassName="px-1 py-3 sm:px-2 lg:py-4"
        emptyState={
          threadSearchTrimmed ? (
            <div className="py-12 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {t("hub.threadSearch.empty")}
            </div>
          ) : (
            <HubEmptyWelcomeState
              spaceTitle={spaceTitle}
              activeProviderBrandKey={activeProviderBrandKey}
              activeModelOption={activeModelOption}
              activeModelValue={activeModelValue}
              starterPrompts={starterPrompts}
              enabledSkills={enabledSkills}
              onSelectStarter={onSelectStarter}
              onSelectSkillPrompt={onSelectSkillPrompt}
            />
          )
        }
      />
    </div>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {inspectorTarget && isDesktopWide ? (
        <Suspense
          fallback={
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <ToneSpinner size="sm" />
            </div>
          }
        >
          <LazyToneSplitPane
            defaultRatio={0.6}
            minFirstPx={320}
            minSecondPx={260}
            stackBelow={640}
            storageKey="hub-inspector"
            locale={toneLocale}
            className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
            firstClassName="flex min-h-0 flex-col overflow-hidden"
            secondClassName="flex min-h-0 flex-col overflow-hidden border-l border-[var(--tone-border)]"
            first={chatThreadNode}
            second={
              <div
                key={resolveHubInspectorTargetKey(inspectorTarget)}
                className="tone-view-enter flex min-h-0 flex-1 flex-col"
              >
                <LazyHubInspectorPane
                  target={inspectorTarget}
                  locale={toneLocale}
                  onClose={onCloseInspector}
                  onNavigateUri={onNavigateUri}
                  onOpenCollab={(uri, title) =>
                    shellPluginRegistry.openResourceDrawer({
                      spaceSlug: activeChat?.spaceSlug || selectedSpaceSlug,
                      uri,
                      title,
                      onNavigateUri,
                    })
                  }
                />
              </div>
            }
          />
        </Suspense>
      ) : (
        chatThreadNode
      )}
    </div>
  );
}
