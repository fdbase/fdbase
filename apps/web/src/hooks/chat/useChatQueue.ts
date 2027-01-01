import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { ConversationSummary, DocumentSummary, SkillSummary } from '../../api/types';
import type { ChatAttachment, MentionResourceItem } from '../../views/chat/types';
import { prepareChatAttachmentBatch } from '../../views/chat/useChatAttachments';
import {
  dequeueComposerMessage,
  enqueueComposerMessage,
  removeQueuedComposerMessage,
  type QueuedComposerMessage,
} from '../streamCoalescer';
import type {
  ChatStreamPhase,
  QueuedChatPayload,
  QuoteTarget,
  SendMessageExtras,
} from './chatCanvasTypes';
import type { ChatStreamMode } from './chatStreamRunner';

export interface UseChatQueueParams {
  readonly conversation: ConversationSummary | null;
  readonly draft: string;
  readonly citedDocs: readonly DocumentSummary[];
  readonly citedResources: readonly MentionResourceItem[];
  readonly activeSkill: SkillSummary | null;
  readonly replyTo: QuoteTarget | null;
  readonly streamPhaseKind: ChatStreamPhase['kind'];
  readonly conversationIdRef: MutableRefObject<string | null>;
  readonly manualStopRef: MutableRefObject<boolean>;
  readonly sendingRef: MutableRefObject<boolean>;
  readonly clearComposerState: () => void;
  readonly setStreamPhase: Dispatch<SetStateAction<ChatStreamPhase>>;
  readonly sendMessageText: (
    rawText: string,
    clearComposer: boolean,
    extra?: SendMessageExtras,
    streamMode?: ChatStreamMode,
  ) => Promise<void>;
}

export function useChatQueue({
  conversation, draft, citedDocs, citedResources, activeSkill, replyTo,
  streamPhaseKind, conversationIdRef, manualStopRef, sendingRef,
  clearComposerState, setStreamPhase, sendMessageText,
}: UseChatQueueParams) {
  const [queuedMessages, setQueuedMessages] = useState<
    readonly QueuedComposerMessage<QueuedChatPayload>[]
  >([]);
  const [queueDrainTick, setQueueDrainTick] = useState(0);
  const drainingQueueRef = useRef(false);
  const drainTokenRef = useRef(0);

  const handleQueueDraft = useCallback(
    (rawAttachments?: readonly ChatAttachment[], extraContext?: string) => {
      const trimmed = draft.trim();
      const trimmedContext = extraContext?.trim() ?? '';
      const attCount = rawAttachments?.length ?? 0;
      if (!trimmed && attCount === 0 && !trimmedContext) return;
      const payload: QueuedChatPayload = {
        rawText: trimmed,
        extraContext: trimmedContext || undefined,
        rawAttachments: attCount > 0 ? [...(rawAttachments ?? [])] : undefined,
        citedDocs: [...citedDocs],
        citedResources: [...citedResources],
        activeSkill,
        replyTo,
      };
      const displayLabel = trimmed || (attCount > 0 ? '' : '引用/粘贴上下文');
      setQueuedMessages((prev) =>
        enqueueComposerMessage(prev, displayLabel, { attachmentCount: attCount, payload }),
      );
      clearComposerState();
    },
    [activeSkill, citedDocs, citedResources, clearComposerState, draft, replyTo],
  );

  const handleRemoveQueued = useCallback((id: string) => {
    setQueuedMessages((prev) => removeQueuedComposerMessage(prev, id));
  }, []);

  const handleClearQueued = useCallback(() => {
    setQueuedMessages([]);
  }, []);

  const resetQueue = useCallback(() => {
    drainTokenRef.current += 1;
    drainingQueueRef.current = false;
    setQueuedMessages([]);
  }, []);

  // Auto-drain next queued message sequentially when active stream completes cleanly.
  useEffect(() => {
    if (
      streamPhaseKind !== 'idle' ||
      manualStopRef.current ||
      !conversation ||
      drainingQueueRef.current ||
      sendingRef.current ||
      queuedMessages.length === 0
    ) {
      return;
    }
    const { next, remaining } = dequeueComposerMessage(queuedMessages);
    if (!next) return;
    const drainToken = drainTokenRef.current;
    drainingQueueRef.current = true;
    setQueuedMessages(remaining);
    const targetConvId = conversation.id;
    const spaceId = conversation.space_id;
    const queuedPayload = next.payload;
    void (async () => {
      try {
        let extra: SendMessageExtras | undefined = queuedPayload
          ? {
              extraContext: queuedPayload.extraContext,
              citedDocs: queuedPayload.citedDocs,
              citedResources: queuedPayload.citedResources,
              activeSkill: queuedPayload.activeSkill,
              replyTo: queuedPayload.replyTo,
            }
          : undefined;
        if (queuedPayload?.rawAttachments && queuedPayload.rawAttachments.length > 0) {
          const prepared = await prepareChatAttachmentBatch(queuedPayload.rawAttachments, spaceId);
          if (drainTokenRef.current !== drainToken || conversationIdRef.current !== targetConvId) {
            return;
          }
          if (prepared.failedUploads.length > 0) {
            const reason = prepared.failedUploads
              .map((f) => `附件「${f.name}」上传失败：${f.reason}`)
              .join('；');
            setStreamPhase({ kind: 'error', message: reason });
            return;
          }
          const combinedContext = [queuedPayload.extraContext, prepared.contextBlock]
            .map((part) => (part ?? '').trim())
            .filter(Boolean)
            .join('\n\n');
          extra = {
            ...extra,
            extraContext: combinedContext || undefined,
            extraDocIds: prepared.uploadedDocIds,
            attachments: prepared.attachments,
            workspaceRefs: prepared.workspaceRefs,
          };
        }
        if (drainTokenRef.current !== drainToken || conversationIdRef.current !== targetConvId) {
          return;
        }
        await sendMessageText(queuedPayload?.rawText ?? next.text, false, extra, { kind: 'send' });
      } finally {
        if (drainTokenRef.current === drainToken) {
          drainingQueueRef.current = false;
          setQueueDrainTick((t) => t + 1);
        }
      }
    })();
  }, [
    conversation, conversationIdRef, manualStopRef, queueDrainTick,
    queuedMessages, sendMessageText, sendingRef, setStreamPhase, streamPhaseKind,
  ]);

  return {
    queuedMessages,
    handleQueueDraft,
    handleRemoveQueued,
    handleClearQueued,
    resetQueue,
  };
}
