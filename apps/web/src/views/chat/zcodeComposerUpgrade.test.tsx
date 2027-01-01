import { act, createRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationSummary } from '../../api/types';
import { useChatPopovers } from '../../hooks/chat/useChatPopovers';
import { useChatQueue } from '../../hooks/chat/useChatQueue';
import { runChatMessageStream } from '../../hooks/chat/chatStreamRunner';
import { buildLocalRunPromptPayload } from './chatSessionHelpers';
import { SAFARI_COMPOSITION_END_GUARD_MS } from '../../lib/ime';
import { installMiniDom, type MiniNode } from '../../test/miniDom';
import {
  ComposerHistoryStore,
  createPromptHistoryNavigator,
  MAX_PROMPT_HISTORY,
} from './composerHistoryStore';
import { SelectionQuoteToolbar } from './SelectionQuoteToolbar';
import { ChatDropzoneOverlay, SelectionReferenceChipList } from './SelectionReferenceChip';
import { useChatAttachments } from './useChatAttachments';
import { ZCodeComposer } from './ZCodeComposer';
import {
  addSelectionQuoteDedup,
  buildLocalContextAttachment,
  formatClipboardChipsContext,
  formatSelectionQuotesPrefix,
  LONG_PASTE_BYTES_THRESHOLD,
  type ComposerPermissionMode,
  type SelectionQuoteItem,
} from './zcodeComposerHelpers';

const NODE_FS = 'node:fs';
const { readFileSync } = (await import(NODE_FS)) as {
  readFileSync(path: URL | string, encoding: 'utf8'): string;
};

const apiMocks = vi.hoisted(() => ({
  streamChatMessage: vi.fn(),
  editMessageAndResend: vi.fn(),
  regenerateMessage: vi.fn(),
  uploadKbFile: vi.fn(),
}));

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    streamChatMessage: apiMocks.streamChatMessage,
    editMessageAndResend: apiMocks.editMessageAndResend,
    regenerateMessage: apiMocks.regenerateMessage,
  };
});

vi.mock('../../api/endpoints', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/endpoints')>();
  return {
    ...actual,
    uploadKbFile: apiMocks.uploadKbFile,
  };
});

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

function collectText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as { nodeValue?: string | null; textContent?: string; childNodes?: unknown[] };
  if (typeof n.nodeValue === 'string') return n.nodeValue;
  const children = Array.isArray(n.childNodes) ? n.childNodes : [];
  return children.length > 0 ? children.map(collectText).join('') : (n.textContent ?? '');
}

function findNode(
  node: unknown,
  predicate: (rec: Record<string, unknown>) => boolean,
): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null;
  const rec = node as Record<string, unknown>;
  if (predicate(rec)) return rec;
  const children = Array.isArray(rec.childNodes) ? rec.childNodes : [];
  for (const child of children) {
    const hit = findNode(child, predicate);
    if (hit) return hit;
  }
  return null;
}

function getReactProps<T = Record<string, unknown>>(node: Record<string, unknown> | null): T {
  expect(node).not.toBeNull();
  const key = Object.keys(node!).find((k) => k.startsWith('__reactProps$'));
  expect(key).toBeDefined();
  return node![key!] as T;
}

function makeKeyEvent(
  key: string,
  extra: Partial<{
    shiftKey: boolean;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    repeat: boolean;
    keyCode: number;
    isComposing: boolean;
    selectionStart: number;
    selectionEnd: number;
    value: string;
  }> = {},
) {
  let defaultPrevented = false;
  return {
    key,
    keyCode: extra.keyCode ?? 0,
    shiftKey: Boolean(extra.shiftKey),
    metaKey: Boolean(extra.metaKey),
    ctrlKey: Boolean(extra.ctrlKey),
    altKey: Boolean(extra.altKey),
    repeat: Boolean(extra.repeat),
    nativeEvent: {
      isComposing: Boolean(extra.isComposing),
      keyCode: extra.keyCode ?? 0,
    },
    currentTarget: {
      value: extra.value ?? '',
      selectionStart: extra.selectionStart ?? (extra.value?.length ?? 0),
      selectionEnd: extra.selectionEnd ?? (extra.value?.length ?? 0),
    },
    get defaultPrevented() {
      return defaultPrevented;
    },
    preventDefault() {
      defaultPrevented = true;
    },
    stopPropagation() {},
  };
}

function makeConversation(): ConversationSummary {
  return {
    id: 'conv-zc-1',
    org_id: 'org-1',
    space_id: 'space-1',
    title: 'ZCode Upgrade',
    agent_name: 'Agent',
    agent_color: 'neutral',
    last_message_preview: '',
    pending_approval_count: 0,
    created_at: '2026-01-01T10:00:00Z',
    updated_at: '2026-01-01T10:00:00Z',
  };
}

describe('ZCode Composer Parity & Selection-to-Quote Upgrade', () => {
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

  it('persists debounced per-conversation drafts, keeps last 30 adjacent-deduped prompts, and safely handles storage errors', () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const store = new ComposerHistoryStore({ storage, debounceMs: 150 });

      store.setDraft('conv-a', '草稿 A');
      store.setDraft('conv-b', '草稿 B');
      expect(storage.data.size).toBe(0);
      vi.advanceTimersByTime(160);
      expect(storage.data.size).toBe(1);

      // Re-hydrate from storage in a fresh instance
      const store2 = new ComposerHistoryStore({ storage, debounceMs: 150 });
      expect(store2.getDraft('conv-a')).toBe('草稿 A');
      expect(store2.getDraft('conv-b')).toBe('草稿 B');

      // Adjacent dedupe + 30-entry cap
      store2.pushPrompt('first');
      store2.pushPrompt('first');
      store2.pushPrompt('   first  ');
      expect(store2.getHistory()).toEqual(['first']);

      for (let i = 1; i <= 35; i += 1) {
        store2.pushPrompt(`prompt-${i}`);
      }
      expect(store2.getHistory()).toHaveLength(MAX_PROMPT_HISTORY);
      expect(store2.getHistory()[0]).toBe('prompt-6');
      expect(store2.getHistory()[MAX_PROMPT_HISTORY - 1]).toBe('prompt-35');

      // Safe try/catch when storage throws
      const throwingStorage = {
        getItem() { throw new Error('denied'); },
        setItem() { throw new Error('quota'); },
        removeItem() { throw new Error('denied'); },
      };
      const safeStore = new ComposerHistoryStore({ storage: throwingStorage, debounceMs: 0 });
      expect(() => safeStore.setDraft('c1', 'hello')).not.toThrow();
      expect(() => safeStore.pushPrompt('hello')).not.toThrow();
      expect(safeStore.getDraft('c1')).toBe('hello');
      expect(safeStore.getHistory()).toEqual(['hello']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('navigates ↑/↓ history with stashedDraft restore and never triggers / or @ popovers', async () => {
    const storage = createMemoryStorage();
    const store = new ComposerHistoryStore({ storage, debounceMs: 0 });
    store.pushPrompt('/compact');
    store.pushPrompt('@发布手册 检查细节');

    // Pure navigator verifies line-1 + collapsed selection guard
    const nav = createPromptHistoryNavigator(store);
    expect(nav.navigateUp({ value: 'line1\nline2', selectionStart: 8, selectionEnd: 8 })).toBeNull();
    expect(nav.navigateUp({ value: 'selected', selectionStart: 0, selectionEnd: 4 })).toBeNull();

    let popoverApi: ReturnType<typeof useChatPopovers> | null = null;
    function Harness() {
      const [draft, setDraft] = useState('未发送的草稿');
      const textareaRef = createRef<HTMLTextAreaElement>();
      const popovers = useChatPopovers({
        draft,
        setDraft,
        textareaRef,
        spaceDocs: [],
        spaceTables: [],
        spaceSkills: [],
        availableTools: [],
        setCitedDocs: vi.fn(),
        citedResources: [],
        setCitedResources: vi.fn(),
        setActiveSkill: vi.fn(),
        onLocalSlashCommandRef: { current: undefined },
        onSubmitRef: { current: () => {} },
      });
      popoverApi = popovers;
      return (
        <ZCodeComposer
          textareaRef={textareaRef}
          draftKey="conv-hist"
          historyStore={store}
          value={draft}
          placeholder="输入"
          isStreaming={false}
          onChange={popovers.handleComposerChange}
          onKeyDown={popovers.handleComposerKeyDown}
          onSubmit={vi.fn()}
        />
      );
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    const getTextarea = () => findNode(container, (n) => n.tagName === 'TEXTAREA');

    // ArrowUp on line 1 recalls '@发布手册 检查细节' without opening mention popover
    await act(async () => {
      const props = getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea());
      props.onKeyDown(makeKeyEvent('ArrowUp', { value: '未发送的草稿', selectionStart: 2, selectionEnd: 2 }));
    });
    expect(getReactProps<{ value: string }>(getTextarea()).value).toBe('@发布手册 检查细节');
    expect(popoverApi!.mentionOpen).toBe(false);

    // ArrowUp again recalls '/compact' without opening slash popover
    await act(async () => {
      const props = getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea());
      props.onKeyDown(makeKeyEvent('ArrowUp', { value: '@发布手册 检查细节', selectionStart: 0, selectionEnd: 0 }));
    });
    expect(getReactProps<{ value: string }>(getTextarea()).value).toBe('/compact');
    expect(popoverApi!.slashOpen).toBe(false);

    // ArrowDown returns to newer entry, then restores stashedDraft
    await act(async () => {
      const props = getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea());
      props.onKeyDown(makeKeyEvent('ArrowDown', { value: '/compact', selectionStart: 8, selectionEnd: 8 }));
    });
    expect(getReactProps<{ value: string }>(getTextarea()).value).toBe('@发布手册 检查细节');

    await act(async () => {
      const props = getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea());
      props.onKeyDown(makeKeyEvent('ArrowDown', { value: '@发布手册 检查细节', selectionStart: 9, selectionEnd: 9 }));
    });
    expect(getReactProps<{ value: string }>(getTextarea()).value).toBe('未发送的草稿');
  });

  it('converts >= 15KB paste to clipboard-text chip with preview, expand-to-body, remove, and preserves image paste', async () => {
    const onPasteImage = vi.fn();
    const onPasteFallback = vi.fn();

    function Harness() {
      const [val, setVal] = useState('前缀');
      return (
        <ZCodeComposer
          value={val}
          placeholder="输入"
          isStreaming={false}
          onPasteImage={onPasteImage}
          onPaste={onPasteFallback}
          onChange={(e) => setVal(e.target.value)}
          onSubmit={vi.fn()}
        />
      );
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    const getTextarea = () => findNode(container, (n) => n.tagName === 'TEXTAREA');
    const longText = `${'log line 0123456789\n'.repeat(800)}`;
    expect(new TextEncoder().encode(longText).byteLength).toBeGreaterThanOrEqual(LONG_PASTE_BYTES_THRESHOLD);

    // Paste >= 15KB plain text -> creates compact chip with byte/line count
    let prevented = false;
    await act(async () => {
      const props = getReactProps<{ onPaste: (e: unknown) => void }>(getTextarea());
      props.onPaste({
        clipboardData: {
          items: [],
          getData: (t: string) => (t === 'text/plain' ? longText : ''),
        },
        preventDefault: () => { prevented = true; },
      });
    });
    expect(prevented).toBe(true);
    expect(collectText(container)).toContain('粘贴文本');
    expect(collectText(container)).toContain('801 行');

    // Toggle preview shows <pre>
    const previewBtn = findNode(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('预览'));
    await act(async () => {
      getReactProps<{ onClick: () => void }>(previewBtn).onClick();
    });
    expect(findNode(container, (n) => n.tagName === 'PRE')).not.toBeNull();

    // Expand back into textarea body
    const expandBtn = findNode(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('展开回正文'));
    await act(async () => {
      getReactProps<{ onClick: () => void }>(expandBtn).onClick();
    });
    expect(getReactProps<{ value: string }>(getTextarea()).value).toContain('前缀\nlog line 0123456789');
    expect(collectText(container)).not.toContain('展开回正文');

    // Paste again and remove via remove button
    await act(async () => {
      getReactProps<{ onPaste: (e: unknown) => void }>(getTextarea()).onPaste({
        clipboardData: { items: [], getData: (t: string) => (t === 'text/plain' ? longText : '') },
        preventDefault: () => {},
      });
    });
    const removeBtn = findNode(
      container,
      (n) => n.tagName === 'BUTTON' && (n as unknown as MiniNode).getAttribute('aria-label') === '移除粘贴文本',
    );
    await act(async () => {
      getReactProps<{ onClick: () => void }>(removeBtn).onClick();
    });
    expect(collectText(container)).not.toContain('粘贴文本');

    // Image-only paste still routes to onPasteImage
    const imgFile = new File(['png'], 'shot.png', { type: 'image/png' });
    await act(async () => {
      getReactProps<{ onPaste: (e: unknown) => void }>(getTextarea()).onPaste({
        clipboardData: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: () => imgFile }],
          getData: () => '',
        },
        preventDefault: () => {},
      });
    });
    expect(onPasteImage).toHaveBeenCalledWith(imgFile);

    // Format helper produces clean structured context
    expect(
      formatClipboardChipsContext([
        { id: 'c1', text: 'body-content', byteLength: 16384, lineCount: 120, preview: 'body-content' },
      ]),
    ).toContain('16.0 KB · 120 行');
  });

  it('shows floating 引用追问 pill on assistant selection, dedups/prepends quotes, and rolls back on send failure', async () => {
    const docListeners = new Map<string, Set<(ev: Event) => void>>();
    const doc = document as unknown as {
      addEventListener: (t: string, fn: (ev: Event) => void) => void;
      removeEventListener: (t: string, fn: (ev: Event) => void) => void;
    };
    doc.addEventListener = (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t)!.add(fn);
    };
    doc.removeEventListener = (t, fn) => {
      docListeners.get(t)?.delete(fn);
    };

    const streamListeners = new Map<string, Set<() => void>>();
    const streamDiv = document.createElement('div') as unknown as HTMLDivElement;
    (streamDiv as unknown as {
      addEventListener: (t: string, fn: () => void) => void;
      removeEventListener: (t: string, fn: () => void) => void;
    }).addEventListener = (t: string, fn: () => void) => {
      if (!streamListeners.has(t)) streamListeners.set(t, new Set());
      streamListeners.get(t)!.add(fn);
    };
    (streamDiv as unknown as {
      removeEventListener: (t: string, fn: () => void) => void;
    }).removeEventListener = (t: string, fn: () => void) => {
      streamListeners.get(t)?.delete(fn);
    };

    const assistantWrap = document.createElement('div') as unknown as MiniNode;
    assistantWrap.setAttribute('class', 'chat-msg-assistant');
    assistantWrap.setAttribute('data-message-id', 'msg-asst-1');
    const textNode = document.createTextNode('数据库索引需要覆盖联合查询条件') as unknown as MiniNode;
    assistantWrap.appendChild(textNode);
    streamDiv.appendChild(assistantWrap as unknown as Node);

    let mockSel: unknown = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: textNode,
      focusNode: textNode,
      toString: () => '数据库索引需要覆盖联合查询条件',
      getRangeAt: () => ({ getBoundingClientRect: () => ({ top: 120, bottom: 140, left: 200, width: 140, height: 20 }) }),
      removeAllRanges: vi.fn(),
    };
    (window as unknown as { getSelection: () => unknown; innerWidth: number }).getSelection = () => mockSel;
    (window as unknown as { innerWidth: number }).innerWidth = 1280;

    let quotesState: readonly SelectionQuoteItem[] = [];
    const streamRef = { current: streamDiv };
    function Harness() {
      const [quotes, setQuotes] = useState<readonly SelectionQuoteItem[]>([]);
      quotesState = quotes;
      return (
        <>
          <SelectionQuoteToolbar
            containerRef={streamRef}
            onQuoteSelection={(payload) => setQuotes((prev) => addSelectionQuoteDedup(prev, payload))}
          />
          <SelectionReferenceChipList
            quotes={quotes}
            onRemove={(id) => setQuotes((prev) => prev.filter((q) => q.id !== id))}
          />
        </>
      );
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    // Trigger selectionchange -> floating 「引用追问」 pill appears
    await act(async () => {
      for (const fn of docListeners.get('selectionchange') ?? []) fn({} as Event);
    });
    const quotePill = findNode(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('引用追问'));
    expect(quotePill).not.toBeNull();

    // Click 「引用追问」 -> adds chip & dismisses pill
    await act(async () => {
      getReactProps<{ onClick: () => void }>(quotePill).onClick();
    });
    expect(quotesState).toHaveLength(1);
    expect(quotesState[0].messageId).toBe('msg-asst-1');
    expect(collectText(container)).toContain('数据库索引需要覆盖联合查询条件');

    // Duplicate selection is deduped cleanly
    expect(addSelectionQuoteDedup(quotesState, { text: '数据库索引需要覆盖联合查询条件' })).toHaveLength(1);
    const twoQuotes = addSelectionQuoteDedup(quotesState, { text: '第二段补充内容' });
    expect(twoQuotes).toHaveLength(2);
    expect(formatSelectionQuotesPrefix(twoQuotes)).toContain('> 数据库索引需要覆盖联合查询条件');
    expect(formatSelectionQuotesPrefix(twoQuotes)).toContain('> 第二段补充内容');

    // Dismiss on Escape (ignored while IME composing) and scroll
    await act(async () => {
      for (const fn of docListeners.get('selectionchange') ?? []) fn({} as Event);
    });
    expect(findNode(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('引用追问'))).not.toBeNull();
    await act(async () => {
      for (const fn of docListeners.get('keydown') ?? []) {
        fn({ key: 'Escape', isComposing: true } as unknown as Event);
      }
    });
    expect(findNode(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('引用追问'))).not.toBeNull();
    await act(async () => {
      for (const fn of docListeners.get('keydown') ?? []) {
        fn({ key: 'Escape', isComposing: false } as unknown as Event);
      }
    });
    expect(findNode(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('引用追问'))).toBeNull();

    // Re-open then dismiss on scroll
    await act(async () => {
      for (const fn of docListeners.get('selectionchange') ?? []) fn({} as Event);
    });
    await act(async () => {
      for (const fn of streamListeners.get('scroll') ?? []) fn();
    });
    expect(findNode(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('引用追问'))).toBeNull();

    // Collapsed selection yields no pill
    mockSel = { isCollapsed: true, rangeCount: 0, toString: () => '' };
    await act(async () => {
      for (const fn of docListeners.get('selectionchange') ?? []) fn({} as Event);
    });
    expect(findNode(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('引用追问'))).toBeNull();

    // Stream send failure triggers onSendFailed rollback callback
    apiMocks.streamChatMessage.mockRejectedValueOnce(new Error('network down'));
    const onSendFailed = vi.fn();
    await runChatMessageStream({
      conversation: makeConversation(),
      rawText: '请解释原因',
      clearComposer: true,
      extra: { extraContext: formatSelectionQuotesPrefix(twoQuotes), onSendFailed },
      streamMode: { kind: 'send' },
      userId: 'u1',
      userDisplayName: '我',
      replyTo: null,
      citedDocs: [],
      citedResources: [],
      activeSkill: null,
      selectedProviderId: '',
      selectedModel: '',
      conversationIdRef: { current: 'conv-zc-1' },
      activeStreamAbortRef: { current: null },
      manualStopRef: { current: false },
      sendingRef: { current: false },
      clearComposerState: vi.fn(),
      pinToBottom: vi.fn(),
      setMessages: vi.fn(),
      setStreamPhase: vi.fn(),
      setStreamedToolTraces: vi.fn(),
      setStreamedThinking: vi.fn(),
      setStreamedApprovals: vi.fn(),
      setLastUsage: vi.fn(),
      refreshApprovals: vi.fn(async () => {}),
      refreshConversations: vi.fn(async () => {}),
    });
    expect(onSendFailed).toHaveBeenCalledTimes(1);
    const sentPayload = apiMocks.streamChatMessage.mock.calls[0][1] as { content: string };
    expect(sentPayload.content).toContain('> 数据库索引需要覆盖联合查询条件');
    expect(sentPayload.content).toContain('请解释原因');
  });

  it('tracks single-owner drag counter without child flicker and routes dropped files into useChatAttachments', async () => {
    let ctrl: ReturnType<typeof useChatAttachments> | null = null;
    function Harness() {
      const value = useChatAttachments('conv-drag');
      ctrl = value;
      return <ChatDropzoneOverlay visible={value.isDragOver} />;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    const dragEv = (files: File[] = []) => ({
      dataTransfer: { types: ['Files'], files, dropEffect: 'none' },
      preventDefault: vi.fn(),
    });

    // Enter parent -> enter child -> leave child: MUST remain visible (zero flicker!)
    await act(async () => {
      ctrl!.handleDragEnter(dragEv() as never);
      ctrl!.handleDragEnter(dragEv() as never);
      ctrl!.handleDragLeave(dragEv() as never);
    });
    expect(ctrl!.isDragOver).toBe(true);
    expect(collectText(container)).toContain('松开附加文件到当前对话');

    // Leave parent -> hides cleanly
    await act(async () => {
      ctrl!.handleDragLeave(dragEv() as never);
    });
    expect(ctrl!.isDragOver).toBe(false);

    // Drop files resets overlay and attaches file
    const sampleFile = new File(['hello world'], 'notes.md', { type: 'text/markdown' });
    await act(async () => {
      ctrl!.handleDragEnter(dragEv() as never);
    });
    expect(ctrl!.isDragOver).toBe(true);
    await act(async () => {
      ctrl!.handleDrop(dragEv([sampleFile]) as never);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl!.isDragOver).toBe(false);
    expect(ctrl!.attachments).toHaveLength(1);
    expect(ctrl!.attachments[0].name).toBe('notes.md');
  });

  it('restores exact textarea focus and caret selection range when overlay closes', async () => {
    const textareaRef = createRef<HTMLTextAreaElement>();
    const focusSpy = vi.fn();
    const setSelectionRangeSpy = vi.fn();

    function Harness({ open }: { open: boolean }) {
      return (
        <ZCodeComposer
          textareaRef={textareaRef}
          value="hello world"
          placeholder="输入"
          isStreaming={false}
          hasOpenOverlay={open}
          onChange={vi.fn()}
          onSubmit={vi.fn()}
        />
      );
    }

    await act(async () => {
      root!.render(<Harness open={false} />);
    });

    const el = textareaRef.current as unknown as {
      value: string;
      selectionStart: number;
      selectionEnd: number;
      focus: () => void;
      setSelectionRange: (s: number, e: number) => void;
    };
    el.value = 'hello world';
    el.selectionStart = 2;
    el.selectionEnd = 7;
    el.focus = focusSpy;
    el.setSelectionRange = setSelectionRangeSpy;

    // Capture selection before overlay opens
    await act(async () => {
      const ta = findNode(container, (n) => n.tagName === 'TEXTAREA');
      getReactProps<{ onSelect: () => void }>(ta).onSelect();
    });

    // Overlay opens then closes (true -> false)
    await act(async () => {
      root!.render(<Harness open={true} />);
    });
    await act(async () => {
      root!.render(<Harness open={false} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(setSelectionRangeSpy).toHaveBeenCalledWith(2, 7);
  });

  it('cycles Shift+Tab permission mode with explicit auto confirmation, streaming micro-hint, ⌘Enter steer, and CJK IME guard', async () => {
    const onQueueSubmit = vi.fn();
    const onSteerSubmit = vi.fn();
    const onSubmit = vi.fn();
    let currentMode: ComposerPermissionMode = 'ask';

    function Harness({ isStreaming }: { isStreaming: boolean }) {
      const [mode, setMode] = useState<ComposerPermissionMode>('ask');
      currentMode = mode;
      return (
        <ZCodeComposer
          value="执行检查"
          placeholder="输入"
          isStreaming={isStreaming}
          permissionMode={mode}
          onPermissionModeChange={setMode}
          onChange={vi.fn()}
          onSubmit={onSubmit}
          onQueueSubmit={onQueueSubmit}
          onSteerSubmit={onSteerSubmit}
        />
      );
    }

    await act(async () => {
      root!.render(<Harness isStreaming={true} />);
    });

    const getTextarea = () => findNode(container, (n) => n.tagName === 'TEXTAREA');

    // Streaming micro-hint visible
    expect(collectText(container)).toContain('Enter');
    expect(collectText(container)).toContain('排队');
    expect(collectText(container)).toContain('⌘Enter');
    expect(collectText(container)).toContain('插队');

    // Shift+Tab cycles ask -> guarded directly
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('Tab', { shiftKey: true, value: '执行检查' }),
      );
    });
    expect(currentMode).toBe('guarded');

    // Next Shift+Tab guarded -> opens inline auto confirmation (does NOT activate auto yet)
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('Tab', { shiftKey: true, value: '执行检查' }),
      );
    });
    expect(currentMode).toBe('guarded');
    expect(collectText(container)).toContain('确认开启');

    // Escape cancels confirmation and stays guarded
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('Escape', { value: '执行检查' }),
      );
    });
    expect(currentMode).toBe('guarded');
    expect(collectText(container)).not.toContain('确认开启');

    // Trigger again and confirm -> activates auto
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('Tab', { shiftKey: true, value: '执行检查' }),
      );
    });
    const confirmBtn = findNode(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('确认开启'));
    await act(async () => {
      getReactProps<{ onClick: () => void }>(confirmBtn).onClick();
    });
    expect(currentMode).toBe('auto');

    // Next Shift+Tab cycles auto -> ask
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('Tab', { shiftKey: true, value: '执行检查' }),
      );
    });
    expect(currentMode).toBe('ask');

    // Streaming Enter queues, ⌘Enter steers
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('Enter', { value: '执行检查' }),
      );
    });
    expect(onQueueSubmit).toHaveBeenCalledTimes(1);

    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('Enter', { metaKey: true, value: '执行检查' }),
      );
    });
    expect(onSteerSubmit).toHaveBeenCalledTimes(1);

    // CJK IME guard (isComposing / keyCode 229) & 50ms Safari compositionend guard block Enter & Shift+Tab
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(10_000));
      await act(async () => {
        const props = getReactProps<{
          onCompositionStart: (e: unknown) => void;
          onCompositionEnd: (e: unknown) => void;
          onKeyDown: (e: unknown) => void;
        }>(getTextarea());
        props.onCompositionStart({});
        props.onKeyDown(makeKeyEvent('Enter', { keyCode: 229, isComposing: true, value: '执行检查' }));
        props.onCompositionEnd({});
        // Within 50ms Safari guard window -> still blocked
        vi.advanceTimersByTime(SAFARI_COMPOSITION_END_GUARD_MS - 10);
        props.onKeyDown(makeKeyEvent('Enter', { metaKey: true, value: '执行检查' }));
        props.onKeyDown(makeKeyEvent('Tab', { shiftKey: true, value: '执行检查' }));
      });
      expect(onQueueSubmit).toHaveBeenCalledTimes(1);
      expect(onSteerSubmit).toHaveBeenCalledTimes(1);
      expect(currentMode).toBe('ask');
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces Tone UI CSS tokens and zero child-flicker dropzone rules in chat-composer-zcode.css', () => {
    const css = readFileSync(new URL('./chat-composer-zcode.css', import.meta.url), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
    expect(css).not.toMatch(/\bcolor-mix\s*\(/i);
    expect(css).not.toMatch(/\btransition(?:-property)?\s*:\s*all\b/i);
    expect(css).toContain('pointer-events: none;');
  });

  it('preserves extraContext (quotes/clipboard chips) when queuing during streaming, even with empty draft, and forwards into local runs', async () => {
    const sendMessageText = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});
    const clearComposerState = vi.fn();
    let queueCtrl: ReturnType<typeof useChatQueue> | null = null;
    const conv = makeConversation();

    function QueueHarness({ phase }: { phase: 'streaming' | 'idle' }) {
      const q = useChatQueue({
        conversation: conv,
        draft: '',
        citedDocs: [],
        citedResources: [],
        activeSkill: null,
        replyTo: null,
        streamPhaseKind: phase,
        conversationIdRef: { current: conv.id },
        manualStopRef: { current: false },
        sendingRef: { current: false },
        clearComposerState,
        setStreamPhase: vi.fn(),
        sendMessageText,
      });
      queueCtrl = q;
      return null;
    }

    await act(async () => {
      root!.render(<QueueHarness phase="streaming" />);
    });

    const extraCtx = formatSelectionQuotesPrefix([
      { id: 'q1', text: '关键实现细节', preview: '关键实现细节' },
    ]);

    // Queue with empty draft + non-empty extraContext MUST enqueue instead of dropping
    await act(async () => {
      queueCtrl!.handleQueueDraft(undefined, extraCtx);
    });
    expect(queueCtrl!.queuedMessages).toHaveLength(1);
    expect(queueCtrl!.queuedMessages[0].payload?.extraContext).toBe(extraCtx);
    expect(clearComposerState).toHaveBeenCalledTimes(1);

    // When stream transitions to idle, queue drains extraContext into sendMessageText
    await act(async () => {
      root!.render(<QueueHarness phase="idle" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sendMessageText).toHaveBeenCalledTimes(1);
    expect(sendMessageText.mock.calls[0][2]).toMatchObject({ extraContext: extraCtx });

    // Local harness run preserves selection quotes & clipboard chips via buildLocalContextAttachment
    const localAtt = buildLocalContextAttachment(extraCtx);
    const localPayload = buildLocalRunPromptPayload('', { attachments: [localAtt] });
    expect(localPayload).not.toBeNull();
    expect(localPayload!.runPrompt).toContain('> 关键实现细节');
  });

  it('resets history navigator cursor after submitting a recalled prompt so ArrowUp recalls the just-sent prompt', async () => {
    const storage = createMemoryStorage();
    const store = new ComposerHistoryStore({ storage, debounceMs: 0 });
    store.pushPrompt('历史提示 1');
    store.pushPrompt('历史提示 2');

    function SubmitHarness() {
      const [val, setVal] = useState('');
      return (
        <ZCodeComposer
          draftKey="conv-reset-nav"
          historyStore={store}
          value={val}
          placeholder="输入"
          isStreaming={false}
          onChange={(e) => setVal(e.target.value)}
          onSubmit={() => setVal('')}
        />
      );
    }

    await act(async () => {
      root!.render(<SubmitHarness />);
    });

    const getTextarea = () => findNode(container, (n) => n.tagName === 'TEXTAREA');

    // Recall older prompt ('历史提示 1')
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('ArrowUp', { value: '', selectionStart: 0, selectionEnd: 0 }),
      );
    });
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('ArrowUp', { value: '历史提示 2', selectionStart: 0, selectionEnd: 0 }),
      );
    });
    expect(getReactProps<{ value: string }>(getTextarea()).value).toBe('历史提示 1');

    // Submit via Enter (clears value via React state & pushes '历史提示 1' as newest)
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('Enter', { value: '历史提示 1', selectionStart: 6, selectionEnd: 6 }),
      );
    });
    expect(getReactProps<{ value: string }>(getTextarea()).value).toBe('');

    // Pressing ArrowUp immediately after send MUST recall '历史提示 1' (newest), not stale cursor
    await act(async () => {
      getReactProps<{ onKeyDown: (e: unknown) => void }>(getTextarea()).onKeyDown(
        makeKeyEvent('ArrowUp', { value: '', selectionStart: 0, selectionEnd: 0 }),
      );
    });
    expect(getReactProps<{ value: string }>(getTextarea()).value).toBe('历史提示 1');
  });
});
