import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationSummary, MessageView } from '../../api/types';
import { installMiniDom, type MiniNode } from '../../test/miniDom';
import { ChatMessageItem } from './ChatMessageItem';
import { MarkdownText } from './MarkdownText';
import { ReasoningBlock } from './ReasoningBlock';
import { ToolGroupBlock } from './ToolGroupBlock';
import {
  advanceQueuedSummary,
  createInitialReasoningState,
  createQueuedSummaryState,
  enqueueSummaryLine,
  QUEUED_SUMMARY_DRIFT_JUMP_MS,
  QUEUED_SUMMARY_MAX_PENDING,
  REASONING_COLLAPSE_UNMOUNT_MS,
  REASONING_TIMER_INTERVAL_MS,
  reconcileReasoningElapsed,
  shouldTickReasoningTimer,
  toggleReasoningPanel,
  transitionReasoningStreaming,
} from './reasoningState';
import {
  computeBlockRevealStartOffset,
  createAdaptiveClock,
  createStreamingRevealSession,
  evaluateMessageRevealTransition,
  planAdaptiveRevealWave,
  REVEAL_BLOCK_HISTORY_LIMIT,
  REVEAL_FIRST_WINDOW_MS,
  REVEAL_MAX_DELTA_CHARS,
  REVEAL_MAX_INTERVAL_MS,
  REVEAL_MAX_LAG_MS,
  REVEAL_MIN_LAG_MS,
  REVEAL_PAUSE_MS,
  segmentRevealUnits,
} from './streamingRevealPlugin';
import {
  BoundedLruMap,
  classifyToolRendererKind,
  clearToolExpandStates,
  extractExecuteLabel,
  extractSearchPhrase,
  formatTurnWorkedLabel,
  getToolExpandState,
  getToolExpandStoreSize,
  isExecuteScrollFrozen,
  setToolExpandState,
  stripMcpToolPrefix,
  syncToolExpandConversation,
  TOOL_EXPAND_LRU_MAX,
} from './toolGrouping';

const NODE_FS = 'node:fs';
const { readFileSync } = (await import(NODE_FS)) as {
  readFileSync(path: URL | string, encoding: 'utf8'): string;
};

function collectText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as { nodeValue?: string | null; textContent?: string; childNodes?: unknown[] };
  if (typeof n.nodeValue === 'string') return n.nodeValue;
  const children = Array.isArray(n.childNodes) ? n.childNodes : [];
  if (children.length > 0) return children.map(collectText).join('');
  return typeof n.textContent === 'string' ? n.textContent : '';
}

function findAllNodes(node: unknown, predicate: (n: MiniNode) => boolean, out: MiniNode[] = []): MiniNode[] {
  if (!node || typeof node !== 'object') return out;
  const rec = node as MiniNode;
  if (predicate(rec)) out.push(rec);
  for (const child of rec.childNodes ?? []) {
    findAllNodes(child, predicate, out);
  }
  return out;
}

function getReactProps(node: MiniNode): Record<string, unknown> {
  const rec = node as unknown as Record<string, unknown>;
  const key = Object.keys(rec).find((k) => k.startsWith('__reactProps$'));
  return key ? (rec[key] as Record<string, unknown>) : {};
}

function makeConversation(id = 'conv-zc'): ConversationSummary {
  return {
    id,
    org_id: 'org-1',
    space_id: 'space-1',
    title: 'ZCode Reveal Test',
    agent_name: 'Agent',
    agent_color: 'neutral',
    last_message_preview: '',
    pending_approval_count: 0,
    created_at: '2026-01-01T10:00:00Z',
    updated_at: '2026-01-01T10:00:00Z',
  };
}

describe('ZCode 4th-Gen Streaming Reveal Plugin & Reading Typography', () => {
  it('segments CJK/Hiragana/Katakana per code point and Latin per word (both Segmenter and fallback regex)', () => {
    for (const useFallback of [false, true]) {
      const cjk = segmentRevealUnits('你好世界', 0, useFallback).filter((u) => u.revealable);
      expect(cjk.map((u) => u.text)).toEqual(['你', '好', '世', '界']);

      const kana = segmentRevealUnits('あいカタ', 0, useFallback).filter((u) => u.revealable);
      expect(kana.map((u) => u.text)).toEqual(['あ', 'い', 'カ', 'タ']);

      const latin = segmentRevealUnits('Hello streaming world', 0, useFallback).filter((u) => u.revealable);
      expect(latin.map((u) => u.text)).toEqual(['Hello', 'streaming', 'world']);
    }
  });

  it('allocates unique streamingRevealRehypePlugin$N names per streaming message instance', () => {
    const s1 = createStreamingRevealSession();
    const s2 = createStreamingRevealSession();
    expect(s1.plugin.name).toMatch(/^streamingRevealRehypePlugin\$\d+$/);
    expect(s2.plugin.name).toMatch(/^streamingRevealRehypePlugin\$\d+$/);
    expect(s1.plugin.name).not.toBe(s2.plugin.name);
  });

  it('schedules adaptive cross-frame delays respecting lag bounds [80, 250], interval <= 40ms, and >300ms pause reset', () => {
    expect(REVEAL_FIRST_WINDOW_MS).toBe(30);
    expect(REVEAL_PAUSE_MS).toBe(300);

    const clock = createAdaptiveClock();
    const w1 = planAdaptiveRevealWave(clock, 4, 1000);
    expect(w1.lagMs).toBeGreaterThanOrEqual(REVEAL_MIN_LAG_MS);
    expect(w1.lagMs).toBeLessThanOrEqual(REVEAL_MAX_LAG_MS);
    expect(w1.intervalMs).toBeLessThanOrEqual(REVEAL_MAX_INTERVAL_MS);
    expect(w1.delaysMs).toHaveLength(4);
    expect(w1.delaysMs[0]).toBe(0);

    // Burst frame 20ms later with 20 units must clamp lag <= 250ms and interval <= 40ms
    const w2 = planAdaptiveRevealWave(clock, 20, 1020);
    expect(w2.lagMs).toBeGreaterThanOrEqual(REVEAL_MIN_LAG_MS);
    expect(w2.lagMs).toBeLessThanOrEqual(REVEAL_MAX_LAG_MS);
    expect(w2.intervalMs).toBeLessThanOrEqual(REVEAL_MAX_INTERVAL_MS);
    expect(Math.max(...w2.delaysMs)).toBeLessThanOrEqual(w2.lagMs);

    // After a >300ms pause, wave starts immediately at delay 0 without stale EWMA drag
    const w3 = planAdaptiveRevealWave(clock, 3, 1600);
    expect(w3.delaysMs[0]).toBe(0);
    expect(w3.intervalMs).toBeLessThanOrEqual(REVEAL_MAX_INTERVAL_MS);
  });

  it('enforces <=600 & prefix anti-flash guards and block-level history cap (16) with <=8 punct tail tolerance', () => {
    expect(evaluateMessageRevealTransition('hello', 'hello world').shouldReveal).toBe(true);
    // Non-prefix replacement settles immediately
    expect(evaluateMessageRevealTransition('hello world', 'replaced text').shouldReveal).toBe(false);
    // Delta > 600 settles immediately
    expect(
      evaluateMessageRevealTransition('a', `a${'x'.repeat(REVEAL_MAX_DELTA_CHARS + 1)}`).shouldReveal,
    ).toBe(false);
    // Initial large backfill > 600 settles immediately
    expect(
      evaluateMessageRevealTransition(null, 'x'.repeat(REVEAL_MAX_DELTA_CHARS + 1)).shouldReveal,
    ).toBe(false);

    // Block-level <=8 punct/whitespace tail tolerance preserves settled prefix
    expect(computeBlockRevealStartOffset('hello...', 'hello, world')).toBe(5);
    // >8 punct tail or word-character mutation settles entire block (null)
    expect(computeBlockRevealStartOffset('hello.........', 'hello, world')).toBeNull();
    expect(computeBlockRevealStartOffset('hello abc', 'hello xyz')).toBeNull();

    // Block committed history stays bounded at max 16
    const session = createStreamingRevealSession(() => 1000);
    session.beginFrame('a');
    for (let i = 0; i < 24; i += 1) {
      const transform = session.plugin({ blockKey: `blk-${i}` });
      transform({ type: 'root', children: [{ type: 'element', tagName: 'p', children: [{ type: 'text', value: `block ${i}` }] }] });
    }
    expect(session.getCommittedHistorySize()).toBe(REVEAL_BLOCK_HISTORY_LIMIT);
  });

  it('renders streaming reveal spans for CJK chars, Latin words, inline code unit, li marker, and skips pre/math', () => {
    const md = [
      '你好 Hello `inlineCode`',
      '',
      '- 第一项',
      '',
      '```ts',
      'const rawCode = 1;',
      '```',
    ].join('\n');

    const streamingHtml = renderToStaticMarkup(<MarkdownText content={md} isStreaming={true} />);
    // Last block is code fence; test paragraph + list as trailing streaming block
    const proseMd = '你好 Hello `inlineCode`\n- 第一项';
    const proseHtml = renderToStaticMarkup(<MarkdownText content={proseMd} isStreaming={true} />);
    expect(proseHtml).toContain('data-zcode-reveal=""');
    expect(proseHtml).toContain('data-zcode-reveal-marker=""');
    // Inline code reveals as a single unit on <code> itself (no inner reveal span)
    expect(proseHtml).toMatch(/<code[^>]*data-zcode-reveal=""[^>]*>inlineCode<\/code>/);
    // Code fence text is skipped (no reveal spans inside pre)
    expect(streamingHtml).not.toContain('data-zcode-reveal=""');

    // Completed static message renders ZERO reveal spans
    const staticHtml = renderToStaticMarkup(<MarkdownText content={proseMd} isStreaming={false} />);
    expect(staticHtml).not.toContain('data-zcode-reveal');
    expect(staticHtml).not.toContain('data-zcode-reveal-marker');
  });

  it('verifies chat-markdown.css reading typography and reduced-motion opacity fallback with zero raw colors', () => {
    const css = readFileSync(new URL('./chat-markdown.css', import.meta.url), 'utf8');
    expect(css).toContain('line-height: 1.72;');
    expect(css).toContain('font-weight: var(--font-weight-medium);');
    expect(css).toContain('text-decoration: underline dotted;');
    expect(css).toContain('300ms ease-out');
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/transition\s*:\s*all/i);
  });
});

describe('ZCode ReasoningBlock, 6-Category ToolStepRenderers, Turn Rollup & Bounded LRU', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;
  let container: HTMLElement | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T10:00:00.000Z'));
    clearToolExpandStates();
    const dom = installMiniDom();
    const win = window as unknown as Record<string, unknown>;
    win.setInterval = globalThis.setInterval.bind(globalThis);
    win.clearInterval = globalThis.clearInterval.bind(globalThis);
    const doc = document as unknown as {
      createElement: (tag: string) => MiniNode;
    };
    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const node = origCreateElement(tag);
      const styleRec = node.style as Record<string, unknown>;
      styleRec.setProperty = (k: string, v: string) => {
        node.style[k] = v;
      };
      styleRec.removeProperty = (k: string) => {
        delete node.style[k];
      };
      return node;
    };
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
    vi.useRealTimers();
    clearToolExpandStates();
  });

  it('defaults ReasoningBlock collapsed while streaming, honors manual toggle lock, 300ms delayed unmount, and hidden-tab timer pause', async () => {
    // Pure state machine checks
    let st = createInitialReasoningState(true, 1000, 0);
    expect(st.isOpen).toBe(false);
    expect(shouldTickReasoningTimer({ isStreaming: true, isOpen: false, isDocumentHidden: false })).toBe(false);
    expect(shouldTickReasoningTimer({ isStreaming: true, isOpen: true, isDocumentHidden: true })).toBe(false);
    expect(shouldTickReasoningTimer({ isStreaming: true, isOpen: true, isDocumentHidden: false })).toBe(true);

    // Manual toggle lock survives streaming finish
    st = toggleReasoningPanel(st, 2000);
    expect(st.isOpen).toBe(true);
    expect(st.userInteracted).toBe(true);
    st = transitionReasoningStreaming(st, false, 4500);
    expect(st.isOpen).toBe(true);
    expect(st.elapsedMs).toBe(3500);

    // Lossless wall-time reconcile
    const waking = reconcileReasoningElapsed(createInitialReasoningState(true, 1000, 0), 6200);
    expect(waking.elapsedMs).toBe(5200);

    // QueuedSummaryContent bounded queue (maxPending = 2, >250ms drift jump)
    let q = createQueuedSummaryState('第一条');
    q = enqueueSummaryLine(q, '第二条', 1000);
    q = enqueueSummaryLine(q, '第三条', 1020);
    q = enqueueSummaryLine(q, '第四条', 1040);
    expect(q.pending.length).toBe(QUEUED_SUMMARY_MAX_PENDING);
    expect(q.pending).toEqual(['第三条', '第四条']);
    const jumped = advanceQueuedSummary(q, (q.scheduledAtMs ?? 1180) + QUEUED_SUMMARY_DRIFT_JUMP_MS + 10);
    expect(jumped.current).toBe('第四条');
    expect(jumped.pending).toEqual([]);

    // Component lifecycle with document.hidden visibilitychange & 300ms delayed collapse unmount
    const docListeners = new Map<string, Set<() => void>>();
    let hiddenFlag = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hiddenFlag });
    (document as unknown as { addEventListener: (t: string, f: () => void) => void }).addEventListener = (t, f) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t)!.add(f);
    };
    (document as unknown as { removeEventListener: (t: string, f: () => void) => void }).removeEventListener = (t, f) => {
      docListeners.get(t)?.delete(f);
    };

    await act(async () => {
      root!.render(<ReasoningBlock content="分析步骤 A\n分析步骤 B" isStreaming={true} />);
    });

    const trigger = findAllNodes(container, (n) => n.tagName === 'BUTTON')[0];
    expect(String(trigger.getAttribute('aria-expanded'))).toBe('false');
    expect(collectText(container)).toContain('正在思考');
    expect(collectText(container)).toContain('分析步骤 B');

    // Expand manually -> body mounts & 250ms timer ticks
    await act(async () => {
      (getReactProps(trigger).onClick as () => void)();
    });
    expect(String(trigger.getAttribute('aria-expanded'))).toBe('true');
    expect(findAllNodes(container, (n) => n.getAttribute('role') === 'region')).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(REASONING_TIMER_INTERVAL_MS * 4);
    });
    expect(collectText(container)).toContain('1.0s');

    // Hide document -> timer pauses; advance 5s while hidden; wake -> losslessly reconciles to 6.0s
    hiddenFlag = true;
    await act(async () => {
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    // Still showing 1.0s while paused in hidden tab
    expect(collectText(container)).toContain('1.0s');

    hiddenFlag = false;
    await act(async () => {
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    });
    expect(collectText(container)).toContain('6.0s');

    // Collapse -> body stays mounted for 300ms grid collapse, unmounts after 300ms
    await act(async () => {
      (getReactProps(trigger).onClick as () => void)();
    });
    expect(String(trigger.getAttribute('aria-expanded'))).toBe('false');
    expect(findAllNodes(container, (n) => n.getAttribute('role') === 'region')).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(REASONING_COLLAPSE_UNMOUNT_MS);
    });
    expect(findAllNodes(container, (n) => n.getAttribute('role') === 'region')).toHaveLength(0);
  });

  it('renders all 6 specialized ToolStepRenderers, Execute >8px scroll freeze/resume, and MCP Result-First fold', async () => {
    expect(classifyToolRendererKind({ tool_name: 'read_file', status: 'completed' })).toBe('read');
    expect(classifyToolRendererKind({ tool_name: 'edit_file', status: 'completed' })).toBe('edit');
    expect(classifyToolRendererKind({ tool_name: 'workspace.search', status: 'completed' })).toBe('search');
    expect(classifyToolRendererKind({ tool_name: 'bash', status: 'completed' })).toBe('execute');
    expect(classifyToolRendererKind({ tool_name: 'mcp__github__list_prs', status: 'completed' })).toBe('mcp');
    expect(classifyToolRendererKind({ tool_name: 'subagent_delegate', status: 'completed' })).toBe('subagent');

    expect(extractSearchPhrase({ tool_name: 'search', status: 'completed', arguments: { search_query: 'auth token' } }))
      .toBe('搜索 “auth token”');
    expect(extractExecuteLabel({ tool_name: 'bash', status: 'completed', arguments: { command: "zsh -lc 'npm test'" } }))
      .toBe('npm test');
    expect(stripMcpToolPrefix('mcp__github__list_prs')).toEqual({ server: 'github', action: 'list_prs' });

    // Execute scroll freeze math (>8px freezes, <=8px resumes)
    expect(isExecuteScrollFrozen({ scrollTop: 92, scrollHeight: 200, clientHeight: 100 })).toBe(false);
    expect(isExecuteScrollFrozen({ scrollTop: 91, scrollHeight: 200, clientHeight: 100 })).toBe(true);

    const steps = [
      { id: 'r1', tool_name: 'read_file', status: 'completed' as const, arguments: { file_path: 'src/app.ts' }, duration_ms: 40 },
      {
        id: 'e1',
        tool_name: 'edit_file',
        status: 'completed' as const,
        arguments: { path: 'src/app.ts', old_string: 'const a = 1;', new_string: 'const a = 2;\nconst b = 3;' },
        duration_ms: 120,
      },
      { id: 's1', tool_name: 'grep_search', status: 'completed' as const, arguments: { query: 'StreamingReveal' }, output: '3 matches' },
      { id: 'x1', tool_name: 'bash', status: 'completed' as const, arguments: { command: "zsh -lc 'echo ok'" }, output: 'line1\nline2\nline3' },
      {
        id: 'm1',
        tool_name: 'mcp__postgres__query',
        status: 'completed' as const,
        arguments: { sql: 'SELECT 1' },
        output: '[{"ok":1}]',
      },
      {
        id: 'sub1',
        tool_name: 'subagent_run',
        status: 'completed' as const,
        arguments: { subagent_type: 'verifier', description: 'Verify build artifacts' },
        duration_ms: 800,
      },
    ];

    await act(async () => {
      root!.render(<ToolGroupBlock steps={steps} conversationId="conv-tools" scopeKey="msg-1" />);
    });

    const text = collectText(container);
    expect(text).toContain('app.ts');
    expect(text).toContain('+2');
    expect(text).toContain('-1');
    expect(text).toContain('搜索 “StreamingReveal”');
    expect(text).not.toContain('{"query"');
    expect(text).toContain('echo ok');
    expect(text).toContain('postgres · query');
    expect(text).toContain('verifier');
    expect(text).toContain('Verify build artifacts');

    // Expand Execute & simulate scrolling >8px up to freeze, then back to bottom to resume
    const execBtn = findAllNodes(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('echo ok'))[0];
    await act(async () => {
      (getReactProps(execBtn).onClick as () => void)();
    });
    const execPre = findAllNodes(container, (n) => n.tagName === 'PRE' && n.getAttribute('data-scroll-frozen') !== null)[0];
    expect(execPre.getAttribute('data-scroll-frozen')).toBe('false');
    Object.assign(execPre, { scrollTop: 10, scrollHeight: 200, clientHeight: 100 });
    await act(async () => {
      (getReactProps(execPre).onScroll as () => void)();
    });
    expect(execPre.getAttribute('data-scroll-frozen')).toBe('true');
    Object.assign(execPre, { scrollTop: 95, scrollHeight: 200, clientHeight: 100 });
    await act(async () => {
      (getReactProps(execPre).onScroll as () => void)();
    });
    expect(execPre.getAttribute('data-scroll-frozen')).toBe('false');

    // Expand MCP: Result-First renders output immediately, while params stay tucked until fold is clicked
    const mcpBtn = findAllNodes(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('postgres · query'))[0];
    await act(async () => {
      (getReactProps(mcpBtn).onClick as () => void)();
    });
    expect(collectText(container)).toContain('[{"ok":1}]');
    expect(collectText(container)).not.toContain('SELECT 1');
    const paramsBtn = findAllNodes(container, (n) => n.tagName === 'BUTTON' && collectText(n).includes('调用参数'))[0];
    await act(async () => {
      (getReactProps(paramsBtn).onClick as () => void)();
    });
    expect(collectText(container)).toContain('SELECT 1');
  });

  it('wraps completed assistant turns in outer 「已工作 Ns」 rollup and bounds per-conversation LRU at 200 entries', async () => {
    expect(formatTurnWorkedLabel(4800)).toBe('已工作 5s');

    // Bounded LRU test (max 200, clears on conversation change)
    const lru = new BoundedLruMap<string, boolean>(TOOL_EXPAND_LRU_MAX);
    for (let i = 0; i < 240; i += 1) lru.set(`k-${i}`, true);
    expect(lru.size).toBe(200);
    expect(lru.has('k-0')).toBe(false);
    expect(lru.has('k-239')).toBe(true);

    syncToolExpandConversation('conv-A');
    for (let i = 0; i < 210; i += 1) setToolExpandState(`t-${i}`, true);
    expect(getToolExpandStoreSize()).toBe(200);
    expect(getToolExpandState('t-0')).toBeUndefined();
    expect(getToolExpandState('t-209')).toBe(true);
    syncToolExpandConversation('conv-B');
    expect(getToolExpandStoreSize()).toBe(0);

    // Completed ChatMessageItem renders 「已工作 4s」 rollup collapsed by default
    const conv = makeConversation('conv-rollup');
    const finishedMsg: MessageView = {
      id: 'msg-done-1',
      conversation_id: conv.id,
      org_id: 'org-1',
      space_id: 'space-1',
      role: 'assistant',
      author_name: 'Agent',
      content: '这是最终结论正文。',
      status: 'completed',
      metadata_json: {
        thinking: '深度推理过程',
        thinking_elapsed_ms: 2500,
        tool_trace: [
          { id: 't1', tool_name: 'read_file', status: 'completed', arguments: { path: 'a.ts' }, duration_ms: 1500 },
        ],
      },
      created_at: '2026-01-01T10:00:00Z',
    };

    await act(async () => {
      root!.render(
        <ChatMessageItem
          message={finishedMsg}
          conversation={conv}
          showTimeDivider={false}
          decidingId={null}
          decideError={null}
          isAnyStreaming={false}
          canRegenerate={false}
          onQuote={vi.fn()}
          onEditAndResend={vi.fn()}
          onRegenerate={vi.fn()}
          onDecideApproval={vi.fn()}
          onArtifactAction={vi.fn()}
          onOpenFdbUri={vi.fn()}
          onOpenCitation={vi.fn()}
          onOpenSplitPane={vi.fn()}
        />,
      );
    });

    const rollup = findAllNodes(container, (n) => n.getAttribute('data-turn-rollup') === 'true');
    expect(rollup).toHaveLength(1);
    expect(collectText(container)).toContain('已工作 4s');
    expect(collectText(container)).toContain('这是最终结论正文。');
    // Collapsed by default: inner reasoning body not yet rendered
    expect(collectText(container)).not.toContain('深度推理过程');

    // Clicking rollup expands wrapped ReasoningBlock & ToolGroupBlock
    const rollupBtn = findAllNodes(rollup[0], (n) => n.tagName === 'BUTTON')[0];
    await act(async () => {
      (getReactProps(rollupBtn).onClick as () => void)();
    });
    expect(String(rollupBtn.getAttribute('aria-expanded'))).toBe('true');
    expect(collectText(container)).toContain('已思考');
    expect(collectText(container)).toContain('a.ts');
  });

  it('reveals only newly appended suffix across streaming frames and strips all reveal spans on completion', async () => {
    await act(async () => {
      root!.render(<MarkdownText content="你好" isStreaming={true} />);
    });
    const frame1Spans = findAllNodes(container, (n) => n.getAttribute('data-zcode-reveal') !== null);
    expect(frame1Spans.map(collectText)).toEqual(['你', '好']);

    // Append "世界" -> "你好" settles, only "世", "界" get reveal spans
    await act(async () => {
      root!.render(<MarkdownText content="你好世界" isStreaming={true} />);
    });
    const frame2Spans = findAllNodes(container, (n) => n.getAttribute('data-zcode-reveal') !== null);
    expect(frame2Spans.map(collectText)).toEqual(['世', '界']);
    expect(collectText(container)).toContain('你好世界');

    // Non-prefix replacement -> zero reveal spans (anti-flash)
    await act(async () => {
      root!.render(<MarkdownText content="完全替换为历史内容" isStreaming={true} />);
    });
    const frame3Spans = findAllNodes(container, (n) => n.getAttribute('data-zcode-reveal') !== null);
    expect(frame3Spans).toHaveLength(0);

    // Finalize streaming -> static with zero reveal spans
    await act(async () => {
      root!.render(<MarkdownText content="完全替换为历史内容" isStreaming={false} />);
    });
    expect(findAllNodes(container, (n) => n.getAttribute('data-zcode-reveal') !== null)).toHaveLength(0);
  });

  it('does not re-flash li::marker on multi-frame list appends and tags failed read steps as data-tool-kind="read"', async () => {
    // Frame 1: first list item arrives -> gets marker reveal
    await act(async () => {
      root!.render(<MarkdownText content="- Hello" isStreaming={true} />);
    });
    const f1Lis = findAllNodes(container, (n) => n.tagName === 'LI');
    expect(f1Lis).toHaveLength(1);
    expect(f1Lis[0].getAttribute('data-zcode-reveal-marker')).not.toBeNull();

    // Frame 2: whitespace-only append (memoized block stays untouched without DOM churn)
    await act(async () => {
      root!.render(<MarkdownText content="- Hello " isStreaming={true} />);
    });

    // Frame 3: more words on already-visible li -> MUST NOT re-attach marker reveal
    await act(async () => {
      root!.render(<MarkdownText content="- Hello world" isStreaming={true} />);
    });
    const f3Lis = findAllNodes(container, (n) => n.tagName === 'LI');
    expect(f3Lis[0].getAttribute('data-zcode-reveal-marker')).toBeNull();
    expect(findAllNodes(container, (n) => n.getAttribute('data-zcode-reveal') !== null).map(collectText)).toEqual(['world']);

    // Frame 4: brand-new second list item -> first li stays settled, second li gets marker reveal
    await act(async () => {
      root!.render(<MarkdownText content={'- Hello world\n- Second'} isStreaming={true} />);
    });
    const f4Lis = findAllNodes(container, (n) => n.tagName === 'LI');
    expect(f4Lis).toHaveLength(2);
    expect(f4Lis[0].getAttribute('data-zcode-reveal-marker')).toBeNull();
    expect(f4Lis[1].getAttribute('data-zcode-reveal-marker')).not.toBeNull();

    // Frame 5: appending to second list item -> neither li re-flashes marker
    await act(async () => {
      root!.render(<MarkdownText content={'- Hello world\n- Second item'} isStreaming={true} />);
    });
    const f5Lis = findAllNodes(container, (n) => n.tagName === 'LI');
    expect(f5Lis[0].getAttribute('data-zcode-reveal-marker')).toBeNull();
    expect(f5Lis[1].getAttribute('data-zcode-reveal-marker')).toBeNull();

    // Failed read step keeps data-tool-kind="read" and surfaces error details
    await act(async () => {
      root!.render(
        <ToolGroupBlock
          steps={[
            {
              id: 'read-fail-1',
              tool_name: 'read_file',
              status: 'failed',
              arguments: { file_path: 'src/missing.ts' },
              output: 'ENOENT: file not found',
            },
          ]}
          conversationId="conv-read-fail"
        />,
      );
    });
    const readNodes = findAllNodes(container, (n) => n.getAttribute('data-tool-kind') === 'read');
    expect(readNodes).toHaveLength(1);
    expect(findAllNodes(container, (n) => n.getAttribute('data-tool-kind') === 'mcp')).toHaveLength(0);
    expect(collectText(container)).toContain('missing.ts');
    expect(collectText(container)).toContain('ENOENT: file not found');
  });
});
