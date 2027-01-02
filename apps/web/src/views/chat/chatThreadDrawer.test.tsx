import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationSummary, MessageView } from '../../api/types';
import { installMiniDom } from '../../test/miniDom';

const mocks = vi.hoisted(() => ({
  getConversationThread: vi.fn(),
  postConversationThreadMessage: vi.fn(),
  listConversationParticipants: vi.fn<() => Promise<unknown[]>>(async () => []),
}));

vi.mock('../../api/comm', () => ({
  getConversationThread: mocks.getConversationThread,
  postConversationThreadMessage: mocks.postConversationThreadMessage,
  listConversationParticipants: mocks.listConversationParticipants,
}));

vi.mock('../../primitives', () => ({
  ActionTooltip: ({ children }: { children?: unknown }) => children,
}));

vi.mock('../../components/chat/MemoryChatSlotBridge', () => ({
  MemoryBookkeepingSlot: () => null,
  MemoryCitationsSlot: () => null,
  MemoryMessageSaveSlot: () => null,
}));

import { ChatHeader } from './ChatHeader';
import { ChatMessageItem } from './ChatMessageItem';
import { ChatThreadDrawer } from './ChatThreadDrawer';

type DomRec = Record<string, unknown>;

function collectText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const rec = node as DomRec;
  if (rec.nodeType === 3) return String(rec.nodeValue ?? '');
  const children = Array.isArray(rec.childNodes) ? rec.childNodes : [];
  if (children.length === 0 && typeof rec.textContent === 'string') {
    return rec.textContent;
  }
  return children.map(collectText).join('');
}

function findAllNodes(node: unknown, predicate: (n: DomRec) => boolean, out: DomRec[] = []): DomRec[] {
  if (!node || typeof node !== 'object') return out;
  const rec = node as DomRec;
  if (predicate(rec)) out.push(rec);
  const children = Array.isArray(rec.childNodes) ? rec.childNodes : [];
  for (const child of children) findAllNodes(child, predicate, out);
  return out;
}

function getAttr(node: DomRec, name: string): string | null {
  return (node.attributes as Map<string, string> | undefined)?.get(name) ?? null;
}

function getReactProps(node: DomRec): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? (node[key] as Record<string, unknown>) : {};
}

function makeMessage(overrides: Partial<MessageView>): MessageView {
  return {
    id: 'msg-1', org_id: 'org-1', space_id: 'sp-1', conversation_id: 'conv-1',
    role: 'user', author_name: '林客户', content: '请确认本周排期',
    status: 'completed', metadata_json: {}, protocol: 'native', visibility: 'public',
    created_at: '2026-01-01T10:00:00Z',
    ...overrides,
  };
}

const CONV: ConversationSummary = {
  id: 'conv-1', org_id: 'org-1', space_id: 'sp-1', title: '客户沟通',
  agent_name: '助手', agent_color: 'neutral', last_message_preview: '',
  pending_approval_count: 0, created_at: '2026-01-01T09:00:00Z', updated_at: '2026-01-01T10:00:00Z',
};

describe('ADR-0012 ChatThreadDrawer & implicit message visuals', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;
  let container: HTMLElement | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    container = dom.container;
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root?.unmount(); });
      root = null;
    }
    teardownDom?.();
    teardownDom = null;
    container = null;
  });

  it('defaults external-channel root messages to internal_only dashed composer and posts toggled visibility replies', async () => {
    const extRoot = makeMessage({
      id: 'msg-ext', protocol: 'email', adapter_id: 'imap', content: '合同附件已发送，请查收',
    });
    const existingInternal = makeMessage({
      id: 'msg-rep-1', role: 'assistant', author_name: '法务助手',
      content: '条款第 4 条需内部法务复核', visibility: 'internal_only', thread_root_id: 'msg-ext',
    });
    mocks.getConversationThread.mockResolvedValueOnce({
      conversation_id: 'conv-1', effective_ceiling: 'read_only',
      root_message: extRoot, replies: [existingInternal], reply_count: 1,
    });
    mocks.postConversationThreadMessage.mockResolvedValueOnce({
      allow_always_stripped: false, effective_ceiling: 'full',
      message: makeMessage({
        id: 'msg-rep-2', content: '先内部对齐后再回邮件', visibility: 'internal_only', thread_root_id: 'msg-ext',
      }),
    });

    await act(async () => {
      root!.render(
        <ChatThreadDrawer conversationId="conv-1" rootMessage={extRoot} onClose={vi.fn()} />,
      );
      await Promise.resolve();
    });

    // External email root defaults composer to internal_only dashed boundary
    const composerBox = findAllNodes(container, (n) => getAttr(n, 'data-composer-visibility') !== null)[0];
    expect(getAttr(composerBox, 'data-composer-visibility')).toBe('internal_only');
    expect(getAttr(composerBox, 'class')).toContain('is-internal-only');

    // Existing internal_only reply renders with dashed bubble class and monochrome email glyph on root
    const internalBubble = findAllNodes(container, (n) => (getAttr(n, 'class') ?? '').includes('thread-entry-bubble is-internal-only'));
    expect(internalBubble).toHaveLength(1);
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-channel') === 'email')).toHaveLength(1);

    // Block IME Enter (isComposing / keyCode 229) before submitting
    const textarea = findAllNodes(container, (n) => n.tagName === 'TEXTAREA')[0];
    await act(async () => {
      (getReactProps(textarea).onChange as (e: { target: { value: string } }) => void)({
        target: { value: '先内部对齐后再回邮件' },
      });
    });
    await act(async () => {
      (getReactProps(textarea).onKeyDown as (e: Record<string, unknown>) => void)({
        key: 'Enter', shiftKey: false, keyCode: 229, nativeEvent: { isComposing: true }, preventDefault: vi.fn(),
      });
      await Promise.resolve();
    });
    expect(mocks.postConversationThreadMessage).not.toHaveBeenCalled();

    // Non-IME Enter submits internal_only reply
    await act(async () => {
      (getReactProps(textarea).onKeyDown as (e: Record<string, unknown>) => void)({
        key: 'Enter', shiftKey: false, keyCode: 13, nativeEvent: { isComposing: false }, preventDefault: vi.fn(),
      });
      await Promise.resolve();
    });
    expect(mocks.postConversationThreadMessage).toHaveBeenCalledWith('conv-1', 'msg-ext', {
      content: '先内部对齐后再回邮件',
      visibility: 'internal_only',
    });
    expect(collectText(container)).toContain('先内部对齐后再回邮件');

    // Switch composer to public -> dashed class removed
    const publicBtn = findAllNodes(container, (n) => getAttr(n, 'data-thread-vis') === 'public')[0];
    await act(async () => { (getReactProps(publicBtn).onClick as () => void)(); });
    expect(getAttr(composerBox, 'data-composer-visibility')).toBe('public');
    expect(getAttr(composerBox, 'class')).not.toContain('is-internal-only');
  });

  it('renders monochrome external channel glyph beside timestamp, keeps native blank, applies dashed border on internal_only, and emits zero text tags', async () => {
    const extInternalMsg = makeMessage({
      id: 'msg-ext-int', role: 'assistant', author_name: '同步助手',
      protocol: 'plugin_channel', adapter_id: 'wechat', visibility: 'internal_only',
      content: '内部核对备注',
    });
    const nativeMsg = makeMessage({
      id: 'msg-native', role: 'user', author_name: '同事',
      protocol: 'native', visibility: 'public', content: '收到，马上跟进',
    });
    const onOpenThread = vi.fn();

    await act(async () => {
      root!.render(
        <>
          <ChatMessageItem
            message={extInternalMsg} conversation={CONV} showTimeDivider={false}
            decidingId={null} decideError={null} isAnyStreaming={false} canRegenerate={false}
            onQuote={vi.fn()} onOpenThread={onOpenThread} onEditAndResend={vi.fn()} onRegenerate={vi.fn()}
            onDecideApproval={vi.fn()} onArtifactAction={vi.fn()} onOpenFdbUri={vi.fn()}
            onOpenCitation={vi.fn()} onOpenSplitPane={vi.fn()}
          />
          <ChatMessageItem
            message={nativeMsg} conversation={CONV} showTimeDivider={false}
            decidingId={null} decideError={null} isAnyStreaming={false} canRegenerate={false}
            onQuote={vi.fn()} onOpenThread={onOpenThread} onEditAndResend={vi.fn()} onRegenerate={vi.fn()}
            onDecideApproval={vi.fn()} onArtifactAction={vi.fn()} onOpenFdbUri={vi.fn()}
            onOpenCitation={vi.fn()} onOpenSplitPane={vi.fn()}
          />
        </>,
      );
    });

    // Exactly one external channel glyph (plugin_channel); native stays completely blank
    expect(findAllNodes(container, (n) => getAttr(n, 'data-comm-channel') !== null)).toHaveLength(1);
    // internal_only bubble carries dashed class
    expect(findAllNodes(container, (n) => (getAttr(n, 'class') ?? '').includes('chat-bubble is-agent is-internal-only'))).toHaveLength(1);
    // Zero raw text tags anywhere in rendered message list
    const fullText = collectText(container);
    for (const forbidden of ['[AI]', '[外部]', '[微信]', '[飞书]']) {
      expect(fullText).not.toContain(forbidden);
    }

    // Clicking thread trigger opens drawer for that message
    const threadBtn = findAllNodes(container, (n) => getAttr(n, 'data-open-thread-btn') === 'msg-ext-int')[0];
    expect(threadBtn).toBeDefined();
    await act(async () => { (getReactProps(threadBtn).onClick as () => void)(); });
    expect(onOpenThread).toHaveBeenCalledWith(extInternalMsg);
  });

  it('renders 52px single-row ChatHeader with group title, member count, and minimal actions', async () => {
    mocks.listConversationParticipants.mockResolvedValueOnce([
      { conversation_id: 'conv-g', identity_id: 'u-1', org_id: 'org-1', space_id: 'sp-1', member_role: 'member', display_name: '甲', identity_kind: 'internal', joined_at: '2026-01-01T00:00:00Z' },
      { conversation_id: 'conv-g', identity_id: 'u-2', org_id: 'org-1', space_id: 'sp-1', member_role: 'agent', display_name: '总管', identity_kind: 'agent', joined_at: '2026-01-01T00:00:00Z' },
    ]);
    const groupConv: ConversationSummary = { ...CONV, id: 'conv-g', title: '发布协作群', space_kind: 'group' };
    const onSearch = vi.fn();
    const onMembers = vi.fn();

    await act(async () => {
      root!.render(
        <ChatHeader
          conversation={groupConv} sessionSearchOpen={false} hasSidePane={false}
          onToggleSessionSearch={onSearch} onOpenParticipants={onMembers}
        />,
      );
      await Promise.resolve();
    });

    const header = findAllNodes(container, (n) => getAttr(n, 'data-chat-wechat-header') !== null)[0];
    expect(header).toBeDefined();
    const text = collectText(header);
    expect(text).toContain('发布协作群');
    expect(text).toContain('(2)');
    for (const forbidden of ['[AI]', '[外部]', '[微信]', '返回总管', '返回对话']) {
      expect(text).not.toContain(forbidden);
    }

    const membersBtn = findAllNodes(header, (n) => getAttr(n, 'aria-label') === '会话成员')[0];
    await act(async () => { (getReactProps(membersBtn).onClick as () => void)(); });
    expect(onMembers).toHaveBeenCalledTimes(1);
  });
});
