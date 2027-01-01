import { act, createRef, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationSummary } from '../../api/types';
import type { MemoryDreamRunView } from '../../hooks/useMemoryHub';
import {
  createImeCompositionGuard,
  SAFARI_COMPOSITION_END_GUARD_MS,
} from '../../lib/ime';
import { installMiniDom } from '../../test/miniDom';

const NODE_FS = 'node:fs';
const { readFileSync } = (await import(NODE_FS)) as {
  readFileSync(path: URL | string, encoding: 'utf8'): string;
};

const mocks = vi.hoisted(() => ({
  listMemoryDreamRuns: vi.fn(),
  decideMemoryDreamProposals: vi.fn(),
  startLocalHarnessRun: vi.fn(),
  createApproval: vi.fn(),
  decideApproval: vi.fn(),
  listConversationCompactions: vi.fn(async () => []),
  refreshConversations: vi.fn(async () => {}),
}));

vi.mock('../../hooks/useMemoryHub', () => ({
  listMemoryDreamRuns: mocks.listMemoryDreamRuns,
  decideMemoryDreamProposals: mocks.decideMemoryDreamProposals,
}));

vi.mock('../../state/app-store', () => ({
  useAppWorkspace: () => ({ activeSpaceId: 'space-1', spaces: [] }),
  useAppActions: () => ({ refreshConversations: mocks.refreshConversations }),
}));

vi.mock('../../api/desktopBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/desktopBridge')>();
  return {
    ...actual,
    getVoiceDictationStatus: vi.fn(async () => null),
    grantFolderTrust: vi.fn(async () => {}),
    isDesktopRuntime: () => false,
    isEmbeddedDesktopMode: () => false,
    listTrustedFolders: vi.fn(async () => []),
    subscribeEdgeEvents: () => () => {},
  };
});

vi.mock('../../api/endpoints', () => ({
  autoTitleConversation: vi.fn(async () => ({})),
  createApproval: mocks.createApproval,
  createConversation: vi.fn(async () => ({ id: 'conv-new' })),
  decideApproval: mocks.decideApproval,
  listConversationCompactions: mocks.listConversationCompactions,
  updateConversation: vi.fn(async () => ({})),
}));

vi.mock('../chat-local-harness', async () => {
  const actual = await vi.importActual<typeof import('../chat-local-harness')>(
    '../chat-local-harness',
  );
  return {
    ...actual,
    startLocalHarnessRun: mocks.startLocalHarnessRun,
  };
});

import { MemoryDreamStreamSlot } from '../../components/chat/MemoryChatSlotBridge';
import { computeMentionInsertion } from '../../hooks/chatCanvasHelpers';
import { ChatResourceMentionPopover } from './ChatResourceMentionPopover';
import { ChatSlashPopover } from './ChatSlashPopover';
import { buildLocalRunPromptPayload } from './chatSessionHelpers';
import { useChatSessionController } from './useChatSessionController';

function makeConversation(): ConversationSummary {
  return {
    id: 'conv-s4',
    org_id: 'org-1',
    space_id: 'space-1',
    title: 'Slice 4',
    agent_name: 'Agent',
    agent_color: 'neutral',
    last_message_preview: '',
    pending_approval_count: 0,
    created_at: '2026-01-01T10:00:00Z',
    updated_at: '2026-01-01T10:00:00Z',
  };
}

function makeDreamRun(id: string, spaceId: string, content: string): MemoryDreamRunView {
  return {
    id,
    space_id: spaceId,
    trigger_reason: 'idle_window',
    status: 'pending_approval',
    created_at: '2026-01-01T10:00:00Z',
    applied_count: 0,
    proposed_count: 1,
    proposals: [
      {
        id: `prop-${id}`,
        run_id: id,
        action: 'add',
        content,
        tier: 'hot_index',
        verbatim_quote: content,
        status: 'pending',
      },
    ],
  };
}

describe('Slice 4 Web Chat Polish', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;
  let container: HTMLElement | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom();
    container = dom.container;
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
    container = null;
  });

  it('guards macOS Safari compositionend Enter within the 50ms window and allows Enter afterward', () => {
    const guard = createImeCompositionGuard(SAFARI_COMPOSITION_END_GUARD_MS);

    guard.onCompositionStart();
    expect(guard.isComposing()).toBe(true);
    expect(guard.shouldBlockKeyEvent({ key: 'Enter', keyCode: 13 }, 1000)).toBe(true);

    // Safari fires compositionend BEFORE the confirming Enter keydown (isComposing=false, keyCode=13)
    guard.onCompositionEnd(1000);
    expect(guard.isComposing()).toBe(false);
    expect(
      guard.shouldBlockKeyEvent(
        { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } },
        1020,
      ),
    ).toBe(true);
    expect(
      guard.shouldBlockKeyEvent(
        { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } },
        1000 + SAFARI_COMPOSITION_END_GUARD_MS,
      ),
    ).toBe(true);

    // After the guard window expires, normal Enter proceeds
    expect(
      guard.shouldBlockKeyEvent(
        { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } },
        1000 + SAFARI_COMPOSITION_END_GUARD_MS + 1,
      ),
    ).toBe(false);
  });

  it('builds local harness run prompt with @ resource citations, attachments, and clears context on send', async () => {
    const snippetFile = new File(['console.log(42);'], 'demo.ts', { type: 'text/typescript' });
    const built = buildLocalRunPromptPayload('帮我排查这个脚本', {
      citedResources: [
        {
          id: 'doc-1',
          kind: 'page',
          title: '发布手册',
          subtitle: '核心发布步骤',
          spaceId: 'space-1',
          uri: 'fdb://space-1/page/doc-1',
        },
      ],
      attachments: [
        {
          id: 'att-1',
          file: snippetFile,
          name: 'demo.ts',
          sizeBytes: 16,
          mimeType: 'text/typescript',
          kind: 'code',
          textSnippet: 'console.log(42);',
        },
      ],
    });
    expect(built).not.toBeNull();
    expect(built!.displayPrompt).toBe('帮我排查这个脚本');
    expect(built!.runPrompt).toContain('fdb://space-1/page/doc-1');
    expect(built!.runPrompt).toContain('[附件: demo.ts');
    expect(built!.runPrompt).toContain('console.log(42);');

    // Attachment-only payload is also accepted
    expect(
      buildLocalRunPromptPayload('   ', {
        attachments: [
          {
            id: 'att-2',
            file: snippetFile,
            name: 'demo.ts',
            sizeBytes: 16,
            mimeType: 'text/typescript',
            kind: 'code',
          },
        ],
      })?.displayPrompt,
    ).toContain('已附加');

    // Verify controller forwards enriched prompt to startLocalHarnessRun and invokes onClearContext
    mocks.startLocalHarnessRun.mockResolvedValueOnce(true);
    const onClearContext = vi.fn();
    let ctrl: ReturnType<typeof useChatSessionController> | null = null;
    function Harness() {
      const value = useChatSessionController({
        conversation: makeConversation(),
        draft: '执行本机分析',
        textareaRef: createRef<HTMLTextAreaElement>(),
        handleComposerChange: vi.fn(),
        scrollToBottom: vi.fn(),
        scrollToBottomIfPinned: vi.fn(),
      });
      useEffect(() => {
        ctrl = value;
      });
      ctrl = value;
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    await act(async () => {
      await ctrl!.handleSendLocalRun({
        citedResources: [
          {
            id: 'tbl-9',
            kind: 'table',
            title: '客户表',
            subtitle: 'CRM',
            spaceId: 'space-1',
            uri: 'fdb://space-1/table/tbl-9',
          },
        ],
        attachments: [
          {
            id: 'att-1',
            file: snippetFile,
            name: 'demo.ts',
            sizeBytes: 16,
            mimeType: 'text/typescript',
            kind: 'code',
            textSnippet: 'console.log(42);',
          },
        ],
        onClearContext,
      });
    });

    expect(onClearContext).toHaveBeenCalledTimes(1);
    expect(mocks.startLocalHarnessRun).toHaveBeenCalledTimes(1);
    const startArg = mocks.startLocalHarnessRun.mock.calls[0][0] as { prompt: string };
    expect(startArg.prompt).toContain('fdb://space-1/table/tbl-9');
    expect(startArg.prompt).toContain('console.log(42);');
    expect(startArg.prompt).toContain('执行本机分析');
  });

  it('deduplicates diff audit approvals when toggling accepted/rejected on the same diffId', async () => {
    mocks.createApproval.mockResolvedValue({ id: 'appr-audit-1' });
    mocks.decideApproval.mockResolvedValue({});

    let ctrl: ReturnType<typeof useChatSessionController> | null = null;
    function Harness() {
      const value = useChatSessionController({
        conversation: makeConversation(),
        draft: '',
        textareaRef: createRef<HTMLTextAreaElement>(),
        handleComposerChange: vi.fn(),
        scrollToBottom: vi.fn(),
        scrollToBottomIfPinned: vi.fn(),
      });
      ctrl = value;
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    await act(async () => {
      ctrl!.handleDecideDiff('run-1-diff-a', 'accepted');
      await Promise.resolve();
    });
    expect(ctrl!.diffDecisions['run-1-diff-a']).toBe('accepted');
    expect(mocks.createApproval).toHaveBeenCalledTimes(1);
    const createPayload = mocks.createApproval.mock.calls[0][0] as {
      title: string;
      payload_json: { audit_only?: boolean };
    };
    expect(createPayload.title).toContain('审计记录');
    expect(createPayload.payload_json.audit_only).toBe(true);

    // Toggling to rejected and back to accepted updates local status without spamming createApproval
    await act(async () => {
      ctrl!.handleDecideDiff('run-1-diff-a', 'rejected');
      ctrl!.handleDecideDiff('run-1-diff-a', 'accepted');
      await Promise.resolve();
    });
    expect(ctrl!.diffDecisions['run-1-diff-a']).toBe('accepted');
    expect(mocks.createApproval).toHaveBeenCalledTimes(1);
  });

  it('clears previous space dream runs immediately on spaceId switch and removes decided runs', async () => {
    let resolveSpaceB: ((runs: MemoryDreamRunView[]) => void) | null = null;
    const runA = makeDreamRun('run-a', 'space-a', '空间 A 的待审提案');
    const runB = makeDreamRun('run-b', 'space-b', '空间 B 的待审提案');

    mocks.listMemoryDreamRuns
      .mockResolvedValueOnce([runA])
      .mockImplementationOnce(
        () =>
          new Promise<MemoryDreamRunView[]>((resolve) => {
            resolveSpaceB = resolve;
          }),
      );
    mocks.decideMemoryDreamProposals.mockResolvedValueOnce({});

    const collectText = (node: unknown): string => {
      if (!node || typeof node !== 'object') return '';
      const n = node as {
        nodeValue?: string | null;
        textContent?: string;
        childNodes?: unknown[];
      };
      if (typeof n.nodeValue === 'string') return n.nodeValue;
      const children = Array.isArray(n.childNodes) ? n.childNodes : [];
      if (children.length > 0) {
        return children.map(collectText).join('');
      }
      return typeof n.textContent === 'string' ? n.textContent : '';
    };

    await act(async () => {
      root!.render(<MemoryDreamStreamSlot spaceId="space-a" />);
    });
    expect(collectText(container)).toContain('空间 A 的待审提案');

    // Switch to space-b while space-b fetch is still pending: space-a card MUST vanish immediately
    await act(async () => {
      root!.render(<MemoryDreamStreamSlot spaceId="space-b" />);
    });
    expect(collectText(container)).not.toContain('空间 A 的待审提案');

    // Resolve space-b fetch: space-b card renders
    await act(async () => {
      resolveSpaceB?.([runB]);
      await Promise.resolve();
    });
    expect(collectText(container)).toContain('空间 B 的待审提案');

    // Trigger "合入已选" click via React fiber props on the rendered button and verify run is removed
    const findNode = (
      node: unknown,
      predicate: (n: Record<string, unknown>) => boolean,
    ): Record<string, unknown> | null => {
      if (!node || typeof node !== 'object') return null;
      const rec = node as Record<string, unknown>;
      if (predicate(rec)) return rec;
      const children = Array.isArray(rec.childNodes) ? rec.childNodes : [];
      for (const child of children) {
        const hit = findNode(child, predicate);
        if (hit) return hit;
      }
      return null;
    };

    const approveBtn = findNode(
      container,
      (n) =>
        n.tagName === 'BUTTON' &&
        collectText(n).includes('合入已选'),
    );
    expect(approveBtn).not.toBeNull();
    const reactPropsKey = Object.keys(approveBtn!).find((k) =>
      k.startsWith('__reactProps$'),
    );
    expect(reactPropsKey).toBeDefined();
    const onClick = (approveBtn![reactPropsKey!] as { onClick?: () => void }).onClick;
    expect(typeof onClick).toBe('function');

    await act(async () => {
      onClick!();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.decideMemoryDreamProposals).toHaveBeenCalledTimes(1);
    expect(collectText(container)).not.toContain('空间 B 的待审提案');
  });

  it('inserts @ trigger with spacing when opening mention picker from + menu and closes popovers on outside click', async () => {
    expect(computeMentionInsertion('', 0)).toEqual({
      nextDraft: '@',
      trigger: { start: 0, end: 1, query: '' },
    });
    expect(computeMentionInsertion('查看文档', 4)).toEqual({
      nextDraft: '查看文档 @',
      trigger: { start: 5, end: 6, query: '' },
    });

    // Wire real document listener registry on miniDom to test click-outside closing
    const docListeners = new Map<string, Set<(ev: Event) => void>>();
    const doc = document as unknown as {
      addEventListener: (type: string, fn: (ev: Event) => void) => void;
      removeEventListener: (type: string, fn: (ev: Event) => void) => void;
    };
    doc.addEventListener = (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    };
    doc.removeEventListener = (type, fn) => {
      docListeners.get(type)?.delete(fn);
    };

    const onCloseMention = vi.fn();
    const onCloseSlash = vi.fn();

    await act(async () => {
      root!.render(
        <>
          <ChatResourceMentionPopover
            open={true}
            items={[]}
            totalResourceCount={0}
            activeIndex={0}
            onHoverIndex={vi.fn()}
            onSelect={vi.fn()}
            onClose={onCloseMention}
          />
          <ChatSlashPopover
            slashOpen={true}
            skillPickerOpen={false}
            filteredSlashOptions={[]}
            clampedSlashIdx={0}
            spaceSkills={[]}
            clampedSkillIdx={0}
            draftIsBareSlash={true}
            onHoverIndex={vi.fn()}
            onSelectSlash={vi.fn()}
            onSelectSkill={vi.fn()}
            onClose={onCloseSlash}
          />
        </>,
      );
    });

    const outsideTarget = document.createElement('div');
    await act(async () => {
      for (const fn of docListeners.get('pointerdown') ?? []) {
        fn({ target: outsideTarget } as unknown as Event);
      }
    });

    expect(onCloseMention).toHaveBeenCalledTimes(1);
    expect(onCloseSlash).toHaveBeenCalledTimes(1);
  });

  it('exposes touch-device visibility rules for message actions and removes deprecated CSS selectors', () => {
    const css = readFileSync(new URL('../chat-canvas.css', import.meta.url), 'utf8');
    expect(css).toMatch(/@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)/);
    expect(css).toContain('.chat-meta.is-user-meta');
    expect(css).toContain('.chat-quote-btn');
    expect(css).not.toContain('.composer-shell');
    expect(css).not.toContain('.chat-local-thinking');
    expect(css).not.toMatch(/^\.thinking-row\s*\{/m);
  });
});
