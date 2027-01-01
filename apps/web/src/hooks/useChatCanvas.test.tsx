import { act, useEffect, type ChangeEvent, type CompositionEvent, type KeyboardEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatStreamEvent,
  ConversationSummary,
  DocumentSummary,
  MessageView,
  TableSummary,
} from '../api/types';
import { installMiniDom } from '../test/miniDom';

const mockState = vi.hoisted(() => ({
  listMessages: vi.fn(async (): Promise<MessageView[]> => []),
  listKbDocuments: vi.fn(async (): Promise<DocumentSummary[]> => []),
  listTables: vi.fn(async (): Promise<TableSummary[]> => []),
  uploadKbFile: vi.fn(),
  streamChatMessage: vi.fn(),
  editMessageAndResend: vi.fn(),
  regenerateMessage: vi.fn(),
  refreshApprovals: vi.fn(async () => {}),
  refreshConversations: vi.fn(async () => {}),
  clearConversationPendingApproval: vi.fn(),
}));

vi.mock('../state/app-store', () => {
  const user = {
    id: 'user-1',
    display_name: 'Alice',
    email: 'alice@example.com',
    role: 'owner',
  };
  const approvals: unknown[] = [];
  return {
    useAppSession: () => ({ user }),
    useAppApprovals: () => ({ approvals, pendingApprovalCount: 0 }),
    useAppActions: () => ({
      refreshApprovals: mockState.refreshApprovals,
      refreshConversations: mockState.refreshConversations,
      clearConversationPendingApproval:
        mockState.clearConversationPendingApproval,
    }),
    useAppState: () => ({
      user,
      approvals,
      refreshApprovals: mockState.refreshApprovals,
      refreshConversations: mockState.refreshConversations,
      clearConversationPendingApproval:
        mockState.clearConversationPendingApproval,
    }),
  };
});

vi.mock('./useGatewayModels', () => ({
  useGatewayModels: () => ({
    models: [],
    recentKeys: [],
    markRecentModel: vi.fn(),
  }),
}));

vi.mock('../api/endpoints', () => ({
  decideApproval: vi.fn(async () => ({})),
  listKbDocuments: mockState.listKbDocuments,
  listMessages: mockState.listMessages,
  listTables: mockState.listTables,
  listTools: vi.fn(async () => []),
  stopConversationStream: vi.fn(async () => ({ stopped: true })),
  uploadKbFile: mockState.uploadKbFile,
}));

vi.mock('../api/client', () => ({
  editMessageAndResend: mockState.editMessageAndResend,
  humanizeApiError: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
  listSkills: vi.fn(async () => []),
  regenerateMessage: mockState.regenerateMessage,
  streamChatMessage: mockState.streamChatMessage,
}));

import { useChatCanvas } from './useChatCanvas';

function makeConversation(
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id: 'conv-1',
    org_id: 'org-1',
    space_id: 'space-1',
    title: 'Initial Title',
    agent_name: 'FDBase Agent',
    agent_color: 'neutral',
    provider_id: null,
    model_override: null,
    last_message_preview: '',
    pending_approval_count: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('useChatCanvas P1-W1 regression: conversation object-identity refresh during active stream', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    teardownDom?.();
    teardownDom = null;
  });

  it('does NOT abort an active stream or wipe traces/thinking/queue/usage when conversation summary object identity changes for the same id', async () => {
    let capturedSignal: AbortSignal | undefined;
    let emitStreamEvent: ((ev: ChatStreamEvent) => void) | null = null;
    let resolveStream: (() => void) | null = null;

    mockState.streamChatMessage.mockImplementation(
      (
        _convId: string,
        _body: unknown,
        onEvent: (ev: ChatStreamEvent) => void,
        signal?: AbortSignal,
      ) => {
        capturedSignal = signal;
        emitStreamEvent = onEvent;
        return new Promise<void>((resolve) => {
          resolveStream = resolve;
        });
      },
    );

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      useEffect(() => {
        latestHook = hook;
      });
      latestHook = hook;
      return null;
    }

    const convV1 = makeConversation({
      id: 'conv-1',
      title: '新对话',
      updated_at: '2026-01-01T00:00:00Z',
    });

    await act(async () => {
      root!.render(<Harness conv={convV1} />);
    });

    expect(mockState.listMessages).toHaveBeenCalledTimes(1);

    // Start streaming a prompt.
    await act(async () => {
      void latestHook!.handleSend({ extraContext: '帮我查询最新审批状态' });
    });

    expect(mockState.streamChatMessage).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);
    expect(latestHook!.isStreaming).toBe(true);

    // Emit thinking, tool_call, and usage events while stream is in flight, plus enqueue a follow-up message.
    await act(async () => {
      emitStreamEvent!({
        type: 'thinking_delta',
        delta: '正在检索空间上下文…',
      });
      emitStreamEvent!({
        type: 'tool_started',
        tool_name: 'approvals.list',
        arguments: { space_id: 'space-1' },
      });
      emitStreamEvent!({
        type: 'done',
        usage: {
          prompt_tokens: 120,
          completion_tokens: 45,
          total_tokens: 165,
        },
      });
      latestHook!.handleComposerChange({
        target: { value: '顺便导出表格', selectionStart: 6 },
      } as unknown as ChangeEvent<HTMLTextAreaElement>);
    });

    await act(async () => {
      latestHook!.handleQueueDraft();
    });

    expect(Object.keys(latestHook!.streamedToolTraces)).toHaveLength(1);
    expect(Object.keys(latestHook!.streamedThinking)).toHaveLength(1);
    expect(latestHook!.queuedMessages).toHaveLength(1);
    expect(latestHook!.usedTokens).toBe(165);

    // Simulate autoTitleConversation() / refreshConversations() / SSE conversation_updated
    // delivering a brand-new ConversationSummary object reference with the SAME `id`.
    const convV2 = makeConversation({
      id: 'conv-1',
      title: '查询最新审批状态',
      pending_approval_count: 1,
      updated_at: '2026-01-01T00:00:05Z',
    });
    expect(convV2).not.toBe(convV1);
    expect(convV2.id).toBe(convV1.id);

    await act(async () => {
      root!.render(<Harness conv={convV2} />);
    });

    // P1-W1 core assertions: stream must remain alive and all live stream state must stay intact!
    expect(capturedSignal!.aborted).toBe(false);
    expect(latestHook!.isStreaming).toBe(true);
    expect(Object.keys(latestHook!.streamedToolTraces)).toHaveLength(1);
    expect(Object.keys(latestHook!.streamedThinking)).toHaveLength(1);
    expect(latestHook!.queuedMessages).toHaveLength(1);
    expect(latestHook!.usedTokens).toBe(165);
    expect(mockState.listMessages).toHaveBeenCalledTimes(1);

    // Switching to a DIFFERENT conversation id MUST abort the stream and reset state.
    const convOther = makeConversation({
      id: 'conv-2',
      title: '另一段对话',
    });

    await act(async () => {
      root!.render(<Harness conv={convOther} />);
    });

    expect(capturedSignal!.aborted).toBe(true);
    expect(latestHook!.isStreaming).toBe(false);
    expect(Object.keys(latestHook!.streamedToolTraces)).toHaveLength(0);
    expect(Object.keys(latestHook!.streamedThinking)).toHaveLength(0);
    expect(latestHook!.queuedMessages).toHaveLength(0);
    expect(latestHook!.usedTokens).toBeNull();
    expect(mockState.listMessages).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveStream?.();
    });
  });

  it('builds canonical 3-segment workspace_refs for pages, files, and tables and caps mention navigation to 10 items', async () => {
    const docs: DocumentSummary[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `doc-${idx}`,
      org_id: 'org-1',
      space_id: 'space-1',
      title: idx === 0 ? 'spec.pdf' : `Page ${idx}`,
      kind: idx === 0 ? 'file' : 'markdown',
      mime_type: idx === 0 ? 'application/pdf' : 'text/markdown',
      size_bytes: 128,
      excerpt: `Excerpt ${idx}`,
      version: 1,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    }));
    const tables: TableSummary[] = [
      {
        id: 'tbl-1',
        org_id: 'org-1',
        space_id: 'space-1',
        name: 'Orders',
        slug: 'orders',
        description: 'Order table',
        icon: 'table',
        record_count: 0,
        field_count: 2,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ];
    mockState.listKbDocuments.mockResolvedValueOnce(docs);
    mockState.listTables.mockResolvedValueOnce(tables);

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });

    expect(latestHook!.spaceResources[0].uri).toBe('fdb://space-1/file/doc-0');
    expect(latestHook!.spaceResources[1].uri).toBe('fdb://space-1/page/doc-1');
    expect(
      latestHook!.spaceResources.find((r) => r.kind === 'table')?.uri,
    ).toBe('fdb://space-1/table/tbl-1');
    expect(
      latestHook!.spaceResources.every((r) => !r.uri.includes('/kb/doc/')),
    ).toBe(true);
    expect(latestHook!.filteredMentionResources).toHaveLength(10);
  });

  it('syncs optimistic local-user UUID from SSE message_started user_message_id', async () => {
    mockState.streamChatMessage.mockImplementationOnce(
      async (
        _convId: string,
        _body: unknown,
        onEvent: (ev: ChatStreamEvent) => void,
      ) => {
        onEvent({
          type: 'message_started',
          message_id: 'srv-asst-uuid-1',
          user_message_id: 'srv-user-uuid-1',
          conversation_id: 'conv-1',
        });
        onEvent({ type: 'delta', text: '收到' });
        onEvent({
          type: 'completed',
          message: {
            id: 'srv-asst-uuid-1',
            conversation_id: 'conv-1',
            org_id: 'org-1',
            space_id: 'space-1',
            role: 'assistant',
            author_name: 'FDBase Agent',
            content: '收到',
            status: 'completed',
            metadata_json: null,
            created_at: '2026-01-01T00:00:02Z',
          },
        });
      },
    );

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });

    await act(async () => {
      latestHook!.handleComposerChange({
        target: { value: '测试消息', selectionStart: 4 },
      } as unknown as ChangeEvent<HTMLTextAreaElement>);
    });

    await act(async () => {
      await latestHook!.handleSend();
    });

    expect(latestHook!.messages).toHaveLength(2);
    expect(latestHook!.messages[0].id).toBe('srv-user-uuid-1');
    expect(latestHook!.messages[1].id).toBe('srv-asst-uuid-1');
    expect(latestHook!.messages[1].status).toBe('completed');
  });

  it('rolls back truncated history and surfaces error when editAndResend or regenerate fails', async () => {
    const initialHistory: MessageView[] = [
      {
        id: 'u-1',
        conversation_id: 'conv-1',
        org_id: 'org-1',
        space_id: 'space-1',
        role: 'user',
        author_name: 'Alice',
        content: '原问题',
        status: 'completed',
        metadata_json: null,
        created_at: '2026-01-01T00:00:01Z',
      },
      {
        id: 'a-1',
        conversation_id: 'conv-1',
        org_id: 'org-1',
        space_id: 'space-1',
        role: 'assistant',
        author_name: 'Agent',
        content: '原回答',
        status: 'completed',
        metadata_json: null,
        created_at: '2026-01-01T00:00:02Z',
      },
    ];
    mockState.listMessages.mockResolvedValueOnce(initialHistory);
    mockState.editMessageAndResend.mockRejectedValueOnce(new Error('编辑请求被拒绝'));
    mockState.regenerateMessage.mockImplementationOnce(
      async (
        _convId: string,
        _msgId: string,
        _body: unknown,
        onEvent: (ev: ChatStreamEvent) => void,
      ) => {
        onEvent({ type: 'error', code: 'provider_error', message: '模型重生成失败' });
      },
    );

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });
    expect(latestHook!.messages.map((m) => m.id)).toEqual(['u-1', 'a-1']);

    await act(async () => {
      await latestHook!.editAndResendMessage('u-1', '修改后的问题');
    });
    expect(latestHook!.messages.map((m) => m.id)).toEqual(['u-1', 'a-1']);
    expect(latestHook!.streamError).toBe('编辑请求被拒绝');

    await act(async () => {
      await latestHook!.regenerateAssistantMessage('a-1');
    });
    expect(latestHook!.messages.map((m) => m.id)).toEqual(['u-1', 'a-1']);
    expect(latestHook!.streamError).toBe('模型重生成失败');
  });

  it('converges message status and running tools on early SSE EOF without terminal event', async () => {
    mockState.streamChatMessage.mockImplementationOnce(
      async (
        _convId: string,
        _body: unknown,
        onEvent: (ev: ChatStreamEvent) => void,
      ) => {
        onEvent({
          type: 'message_started',
          message_id: 'srv-asst-eof',
          user_message_id: 'srv-user-eof',
          conversation_id: 'conv-1',
        });
        onEvent({
          type: 'tool_started',
          tool_name: 'kb.search',
          arguments: { q: 'roadmap' },
        });
        onEvent({ type: 'delta', text: '部分回复' });
        // Stream terminates EOF without completed / done / cancelled / error.
      },
    );

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });

    await act(async () => {
      await latestHook!.handleSend({ extraContext: '测试早断' });
    });

    const assistant = latestHook!.messages.find((m) => m.id === 'srv-asst-eof');
    expect(assistant).toBeDefined();
    expect(assistant!.status).toBe('cancelled');
    expect(assistant!.content).toBe('部分回复');
    expect(latestHook!.streamedToolTraces['srv-asst-eof'][0].status).toBe('failed');
    expect(latestHook!.isStreaming).toBe(false);
  });

  it('preserves queued attachments during active stream and uploads with 3-segment URI on drain', async () => {
    let resolveFirstStream: (() => void) | null = null;
    const sentBodies: unknown[] = [];

    mockState.streamChatMessage.mockImplementation(
      (
        _convId: string,
        body: unknown,
        onEvent: (ev: ChatStreamEvent) => void,
      ) => {
        sentBodies.push(body);
        if (sentBodies.length === 1) {
          return new Promise<void>((resolve) => {
            resolveFirstStream = () => {
              onEvent({ type: 'done' });
              resolve();
            };
          });
        }
        onEvent({ type: 'done' });
        return Promise.resolve();
      },
    );

    mockState.uploadKbFile.mockResolvedValueOnce({
      id: 'doc-uploaded-99',
      kind: 'file',
      blob_key: 'blob-99',
    });

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });

    await act(async () => {
      void latestHook!.handleSend({ extraContext: '第一条消息' });
    });
    expect(latestHook!.isStreaming).toBe(true);

    const mockFile = new File(['hello'], 'notes.pdf', { type: 'application/pdf' });
    await act(async () => {
      latestHook!.handleQueueDraft([
        {
          id: 'att-1',
          file: mockFile,
          name: 'notes.pdf',
          sizeBytes: 5,
          mimeType: 'application/pdf',
          kind: 'pdf',
        },
      ]);
    });
    expect(latestHook!.queuedMessages).toHaveLength(1);
    expect(latestHook!.queuedMessages[0].attachmentCount).toBe(1);

    await act(async () => {
      resolveFirstStream?.();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(mockState.uploadKbFile).toHaveBeenCalledTimes(1);
    expect(sentBodies).toHaveLength(2);
    const secondBody = sentBodies[1] as { workspace_refs?: string[]; attachments?: unknown[] };
    expect(secondBody.workspace_refs).toEqual(['fdb://space-1/file/doc-uploaded-99']);
    expect(secondBody.attachments).toHaveLength(1);
  });

  it('loads earlier messages via before cursor and deduplicates prepended rows', async () => {
    const initialBatch: MessageView[] = Array.from({ length: 100 }, (_, i) => ({
      id: `msg-${i + 100}`,
      conversation_id: 'conv-1',
      org_id: 'org-1',
      space_id: 'space-1',
      role: i % 2 === 0 ? 'user' : 'assistant',
      author_name: 'Tester',
      content: `Message ${i + 100}`,
      status: 'completed',
      metadata_json: null,
      created_at: '2026-01-01T00:00:00Z',
    }));
    const olderBatch: MessageView[] = [
      {
        id: 'msg-98',
        conversation_id: 'conv-1',
        org_id: 'org-1',
        space_id: 'space-1',
        role: 'user',
        author_name: 'Tester',
        content: 'Earlier 98',
        status: 'completed',
        metadata_json: null,
        created_at: '2025-12-31T23:58:00Z',
      },
      initialBatch[0], // duplicate overlap should be filtered out
    ];
    mockState.listMessages
      .mockResolvedValueOnce(initialBatch)
      .mockResolvedValueOnce(olderBatch);

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });

    expect(latestHook!.hasMoreHistory).toBe(true);
    await act(async () => {
      await latestHook!.loadOlderHistory();
    });

    expect(mockState.listMessages).toHaveBeenNthCalledWith(2, 'conv-1', {
      limit: 100,
      before: '2026-01-01T00:00:00Z',
    });
    expect(latestHook!.messages).toHaveLength(101);
    expect(latestHook!.messages[0].id).toBe('msg-98');
    expect(latestHook!.hasMoreHistory).toBe(false);
  });

  it('flushes buffered tail deltas and settles running tools on manual stop', async () => {
    let emitStreamEvent: ((ev: ChatStreamEvent) => void) | null = null;

    mockState.streamChatMessage.mockImplementationOnce(
      (
        _convId: string,
        _body: unknown,
        onEvent: (ev: ChatStreamEvent) => void,
        signal?: AbortSignal,
      ) => {
        emitStreamEvent = onEvent;
        return new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      },
    );

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });

    await act(async () => {
      void latestHook!.handleSend({ extraContext: '启动工具任务' });
    });

    await act(async () => {
      emitStreamEvent!({
        type: 'message_started',
        message_id: 'srv-stop-1',
        user_message_id: 'srv-user-stop-1',
        conversation_id: 'conv-1',
      });
      emitStreamEvent!({
        type: 'tool_started',
        tool_name: 'tables.query',
        arguments: {},
      });
      emitStreamEvent!({ type: 'delta', text: '尾帧内容不应丢失' });
      await latestHook!.handleStopStream();
    });

    const assistant = latestHook!.messages.find((m) => m.id === 'srv-stop-1');
    expect(assistant).toBeDefined();
    expect(assistant!.status).toBe('cancelled');
    expect(assistant!.content).toContain('尾帧内容不应丢失');
    expect(latestHook!.streamedToolTraces['srv-stop-1'][0].status).toBe('failed');
  });

  it('reconciles optimistic local-user UUID on completed fallback when message_started omits user_message_id', async () => {
    mockState.streamChatMessage.mockImplementationOnce(
      async (
        _convId: string,
        _body: unknown,
        onEvent: (ev: ChatStreamEvent) => void,
      ) => {
        onEvent({
          type: 'message_started',
          message_id: 'srv-asst-fallback',
          conversation_id: 'conv-1',
        });
        onEvent({
          type: 'completed',
          message: {
            id: 'srv-asst-fallback',
            conversation_id: 'conv-1',
            org_id: 'org-1',
            space_id: 'space-1',
            role: 'assistant',
            author_name: 'Agent',
            content: '完成',
            status: 'completed',
            metadata_json: { user_message_id: 'srv-user-from-meta' },
            created_at: '2026-01-01T00:00:03Z',
          },
        });
      },
    );

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });

    await act(async () => {
      await latestHook!.handleSend({ extraContext: '兜底对齐' });
    });

    expect(latestHook!.messages[0].id).toBe('srv-user-from-meta');
    expect(latestHook!.messages[1].id).toBe('srv-asst-fallback');
  });

  it('surfaces attachment upload failures instead of silently swallowing errors', async () => {
    const { prepareChatAttachmentBatch } = await import(
      '../views/chat/useChatAttachments'
    );
    mockState.uploadKbFile.mockRejectedValueOnce(new Error('413 Payload Too Large'));
    const file = new File(['abc'], 'broken.pdf', { type: 'application/pdf' });
    const result = await prepareChatAttachmentBatch(
      [
        {
          id: 'att-fail',
          file,
          name: 'broken.pdf',
          sizeBytes: 3,
          mimeType: 'application/pdf',
          kind: 'pdf',
        },
      ],
      'space-1',
    );
    expect(result.failedUploads).toEqual([
      { name: 'broken.pdf', reason: '413 Payload Too Large' },
    ]);
    expect(result.workspaceRefs).toEqual([]);
  });

  it('drains multi-item queue with async attachment upload strictly sequentially without overlapping streams and keeps raw prompt empty for attachment-only items', async () => {
    let resolveFirstStream: (() => void) | null = null;
    let resolveUpload: ((doc: { id: string; kind: string; blob_key: string }) => void) | null = null;
    let resolveSecondStream: (() => void) | null = null;
    const sentBodies: Array<{ content: string; workspace_refs?: string[] }> = [];
    let concurrentActive = 0;
    let maxConcurrent = 0;

    mockState.streamChatMessage.mockImplementation(
      (
        _convId: string,
        body: { content: string; workspace_refs?: string[] },
        onEvent: (ev: ChatStreamEvent) => void,
      ) => {
        sentBodies.push(body);
        concurrentActive += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrentActive);
        const callIdx = sentBodies.length;
        if (callIdx === 1) {
          return new Promise<void>((resolve) => {
            resolveFirstStream = () => {
              onEvent({ type: 'done' });
              concurrentActive -= 1;
              resolve();
            };
          });
        }
        if (callIdx === 2) {
          return new Promise<void>((resolve) => {
            resolveSecondStream = () => {
              onEvent({ type: 'done' });
              concurrentActive -= 1;
              resolve();
            };
          });
        }
        onEvent({ type: 'done' });
        concurrentActive -= 1;
        return Promise.resolve();
      },
    );

    mockState.uploadKbFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );

    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });

    // 1. Start initial stream.
    await act(async () => {
      void latestHook!.handleSend({ extraContext: '首条流式消息' });
    });
    expect(sentBodies).toHaveLength(1);

    // 2. Queue item #1 (attachment-only, empty draft) and item #2 (plain text).
    const mockFile = new File(['pdf-bytes'], 'report.pdf', { type: 'application/pdf' });
    await act(async () => {
      latestHook!.handleQueueDraft([
        {
          id: 'att-seq-1',
          file: mockFile,
          name: 'report.pdf',
          sizeBytes: 9,
          mimeType: 'application/pdf',
          kind: 'pdf',
        },
      ]);
    });
    await act(async () => {
      latestHook!.handleComposerChange({
        target: { value: '第二条纯文本排队消息', selectionStart: 10 },
      } as unknown as ChangeEvent<HTMLTextAreaElement>);
    });
    await act(async () => {
      latestHook!.handleQueueDraft();
    });
    expect(latestHook!.queuedMessages).toHaveLength(2);

    // 3. Finish initial stream -> item #1 starts async upload; item #2 MUST wait (must NOT jump ahead!).
    await act(async () => {
      resolveFirstStream?.();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(mockState.uploadKbFile).toHaveBeenCalledTimes(1);
    expect(sentBodies).toHaveLength(1); // Item #2 did NOT race ahead during item #1's upload!
    expect(latestHook!.queuedMessages).toHaveLength(1);

    // 4. Finish item #1 upload -> item #1 starts streaming with canonical 3-segment ref and default attachment prompt (NOT "已附加 1 个文件").
    await act(async () => {
      resolveUpload?.({ id: 'doc-seq-1', kind: 'file', blob_key: 'blob-seq-1' });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1].workspace_refs).toEqual(['fdb://space-1/file/doc-seq-1']);
    expect(sentBodies[1].content).toContain('请分析已附加的文件内容。');
    expect(sentBodies[1].content).not.toContain('已附加 1 个文件');

    // 5. Finish item #1 stream -> item #2 now drains cleanly in order!
    await act(async () => {
      resolveSecondStream?.();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(sentBodies).toHaveLength(3);
    expect(sentBodies[2].content).toBe('第二条纯文本排队消息');
    expect(maxConcurrent).toBe(1);
    expect(latestHook!.queuedMessages).toHaveLength(0);
  });

  it('blocks Safari compositionend trailing Enter from sending and focuses textarea when opening @ picker', async () => {
    let latestHook: ReturnType<typeof useChatCanvas> | null = null;
    function Harness({ conv }: { conv: ConversationSummary | null }) {
      const hook = useChatCanvas(conv);
      latestHook = hook;
      return null;
    }

    await act(async () => {
      root!.render(<Harness conv={makeConversation()} />);
    });

    await act(async () => {
      latestHook!.handleComposerCompositionStart();
      latestHook!.handleComposerChange({
        target: { value: '你好', selectionStart: 2 },
      } as unknown as ChangeEvent<HTMLTextAreaElement>);
      latestHook!.handleComposerCompositionEnd({
        currentTarget: { value: '你好', selectionStart: 2 },
      } as unknown as CompositionEvent<HTMLTextAreaElement>);
    });

    // Immediate Enter right after compositionend (Safari WebKit behavior) must NOT send
    const preventDefault = vi.fn();
    await act(async () => {
      latestHook!.handleComposerKeyDown({
        key: 'Enter',
        keyCode: 13,
        shiftKey: false,
        altKey: false,
        nativeEvent: { isComposing: false, keyCode: 13 },
        preventDefault,
      } as unknown as KeyboardEvent<HTMLTextAreaElement>);
    });
    expect(mockState.streamChatMessage).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();

    // Opening @ picker via + menu inserts '@' with spacing and focuses textarea
    const focusSpy = vi.fn();
    const setSelectionRangeSpy = vi.fn();
    latestHook!.textareaRef.current = {
      selectionStart: 2,
      focus: focusSpy,
      setSelectionRange: setSelectionRangeSpy,
    } as unknown as HTMLTextAreaElement;

    await act(async () => {
      latestHook!.toggleMentionPicker();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(latestHook!.mentionOpen).toBe(true);
    expect(latestHook!.draft).toBe('你好 @');
    expect(focusSpy).toHaveBeenCalled();
    expect(setSelectionRangeSpy).toHaveBeenCalledWith(4, 4);
  });
});
