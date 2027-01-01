import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationSummary, MessageView } from '../../api/types';
import { parseChatArtifacts } from '../../plugins/chatArtifactParser';
import type { LocalRunTurn } from '../chat-local-harness';
import { ChatMessageItem } from './ChatMessageItem';
import { ChatMessageList } from './ChatMessageList';
import { CodeBlockCard } from './CodeBlockCard';
import { MarkdownText } from './MarkdownText';
import { highlightCodeToTokens } from './codeHighlight';
import {
  isSafeMarkdownImageSrc,
  remendStreamingMarkdown,
  splitMarkdownMemoBlocks,
} from './streamingMarkdown';

describe('Streaming Markdown & Syntax Highlighting', () => {
  it('remends unclosed code fences, nested 4-backtick/tilde fences, math blocks, and inline delimiters cleanly', () => {
    expect(remendStreamingMarkdown('```ts\nconst x = 1;', true)).toBe(
      '```ts\nconst x = 1;\n```',
    );
    expect(
      remendStreamingMarkdown('````markdown\n```ts\nconst x = 1;\n```', true),
    ).toBe('````markdown\n```ts\nconst x = 1;\n```\n````');
    expect(
      remendStreamingMarkdown('~~~\n```js\nalert(1)\n```', true),
    ).toBe('~~~\n```js\nalert(1)\n```\n~~~');
    expect(remendStreamingMarkdown('$$\nx^2 + y^2', true)).toBe(
      '$$\nx^2 + y^2\n$$',
    );
    expect(remendStreamingMarkdown('This is **bold', true)).toBe(
      'This is **bold**',
    );
    expect(remendStreamingMarkdown('Inline `code', true)).toBe(
      'Inline `code`',
    );
    expect(remendStreamingMarkdown('Double ``code ` span', true)).toBe(
      'Double ``code ` span``',
    );
    expect(remendStreamingMarkdown('Power is 2**3 and 2 ** 3', true)).toBe(
      'Power is 2**3 and 2 ** 3',
    );
  });

  it('splits top-level blocks atomically including no-blank-line code fences and nested fences', () => {
    const doc = [
      '# Title',
      '',
      '```rust',
      'fn main() {',
      '',
      '    println!("hi");',
      '}',
      '```',
      '',
      'Final paragraph.',
    ].join('\n');
    const blocks = splitMarkdownMemoBlocks(doc);
    expect(blocks).toHaveLength(3);
    expect(blocks[1]).toContain('println!("hi");');

    const tightDoc = ['Intro paragraph:', '```ts', 'const a = 1;', '```', 'Outro'].join('\n');
    expect(splitMarkdownMemoBlocks(tightDoc)).toEqual([
      'Intro paragraph:',
      '```ts\nconst a = 1;\n```',
      'Outro',
    ]);

    const nestedDoc = [
      '````markdown',
      '```ts',
      'const inner = true;',
      '```',
      '````',
      'After nested.',
    ].join('\n');
    expect(splitMarkdownMemoBlocks(nestedDoc)).toHaveLength(2);
  });

  it('highlights code synchronously into semantic tokens without raw HTML injection', () => {
    const tokens = highlightCodeToTokens(
      'const msg = "<script>alert(1)</script>";',
      'ts',
    );
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'const')).toBe(
      true,
    );
    expect(tokens.some((t) => t.kind === 'string')).toBe(true);
  });

  it('renders syntax-highlighted code blocks, GitHub alerts, task lists, math, ol start, and safe images', () => {
    const md = [
      '> [!TIP]',
      '> Use native streaming blocks.',
      '',
      '- [x] Streaming Markdown',
      '- [ ] Pending item',
      '',
      '5. Fifth item',
      '6. Sixth item',
      '',
      'Inline math $E = mc^2$.',
      '',
      '![Safe](https://cdn.example.com/photo.png)',
      '![BadSVG](https://evil.example.com/payload.svg)',
      '![Local](http://127.0.0.1:8080/secret.png)',
      '![DataSVG](data:image/svg+xml,<svg/>)',
      '',
      '```rust',
      'fn greet() -> &str { "hello" }',
      '```',
    ].join('\n');

    const html = renderToStaticMarkup(
      <MarkdownText content={md} isStreaming={true} />,
    );
    expect(html).toContain('md-alert-tip');
    expect(html).toContain('md-task-checkbox');
    expect(html).toContain('start="5"');
    expect(html).toContain('katex');
    expect(html).toContain('md-tok-keyword');
    expect(html).toContain('md-stream-caret');
    expect(html).toContain('src="https://cdn.example.com/photo.png"');
    expect(html).not.toContain('payload.svg');
    expect(html).not.toContain('127.0.0.1');
    expect(html).not.toContain('data:image/svg+xml');
  });

  it('rejects unsafe protocols, loopback/private IPs, and SVG image URLs', () => {
    expect(isSafeMarkdownImageSrc('https://cdn.example.com/img.webp')).toBe(true);
    expect(isSafeMarkdownImageSrc('/api/v1/blobs/img.png')).toBe(true);
    expect(isSafeMarkdownImageSrc('javascript:alert(1)')).toBe(false);
    expect(isSafeMarkdownImageSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(isSafeMarkdownImageSrc('http://localhost:3000/a.png')).toBe(false);
    expect(isSafeMarkdownImageSrc('http://192.168.1.10/a.png')).toBe(false);
    expect(isSafeMarkdownImageSrc('http://10.0.0.1/a.png')).toBe(false);
    expect(isSafeMarkdownImageSrc('https://cdn.example.com/icon.svg')).toBe(false);
  });

  it('keeps real assistant message visible above-anchored by a single deduplicated compaction divider', () => {
    const conv: ConversationSummary = {
      id: 'conv-1',
      org_id: 'org-1',
      space_id: 'space-1',
      title: 'Test',
      agent_name: 'Agent',
      agent_color: 'neutral',
      last_message_preview: '',
      pending_approval_count: 0,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    const msg: MessageView = {
      id: 'asst-1',
      conversation_id: 'conv-1',
      org_id: 'org-1',
      space_id: 'space-1',
      role: 'assistant',
      author_name: 'Agent',
      content: '这是压缩后的真实助手回复正文',
      status: 'completed',
      metadata_json: {
        compaction_divider: true,
        compaction: {
          summary: '历史摘要内容',
          compacted_count: 14,
        },
      },
      created_at: '2026-01-01T00:05:00Z',
    };

    const html = renderToStaticMarkup(
      <ChatMessageList
        streamContainerRef={createRef<HTMLDivElement>()}
        conversation={conv}
        messages={[msg]}
        loadingMessages={false}
        loadError={null}
        compactionDividers={[
          {
            id: 'dup-server-div',
            afterMessageId: 'asst-1',
            createdAt: '2026-01-01T00:05:00Z',
            compactedCount: 14,
            summary: '历史摘要内容',
            source: 'server',
          },
          {
            id: 'dup-unanchored-live-div',
            afterMessageId: null,
            createdAt: '2026-01-01T00:05:01Z',
            compactedCount: 14,
            summary: '历史摘要内容',
            source: 'server',
          },
        ]}
        localTurns={[]}
        unattachedApprovals={[]}
        messageById={new Map([[msg.id, msg]])}
        approvalById={new Map()}
        streamedToolTraces={{}}
        streamedThinking={{}}
        decidingId={null}
        decideErrors={{}}
        diffDecisions={{}}
        isAnyStreaming={false}
        showScrollBottom={false}
        onStreamScroll={vi.fn()}
        onScrollToBottom={vi.fn()}
        onRetryLoad={vi.fn()}
        onPickStarter={vi.fn()}
        onQuote={vi.fn()}
        onEditAndResend={vi.fn()}
        onRegenerate={vi.fn()}
        onDecideApproval={vi.fn()}
        onRespondLocalPermission={vi.fn()}
        onArtifactAction={vi.fn()}
        onOpenFdbUri={vi.fn()}
        onOpenCitation={vi.fn()}
        onOpenSplitPane={vi.fn()}
      />,
    );

    const dividerMatches = html.match(/chat-compaction-wrap/g) ?? [];
    expect(dividerMatches).toHaveLength(1);
    expect(html).toContain('这是压缩后的真实助手回复正文');
    expect(html.indexOf('chat-compaction-wrap')).toBeLessThan(
      html.indexOf('这是压缩后的真实助手回复正文'),
    );
  });

  it('memoizes ChatMessageItem and renders CodeBlockCard cleanly', () => {
    expect((ChatMessageItem as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo'),
    );
    const html = renderToStaticMarkup(
      <CodeBlockCard language="ts" code={'const a = 1;\nconst b = 2;'} />,
    );
    expect(html).toContain('md-code-card');
    expect(html).toContain('2 行');
  });

  it('resolves reference-style links across memo-split blocks without mutating unrelated blocks', () => {
    const md = [
      '请先阅读 [FDBase 官网][1] 与 [开发指南][docs]。',
      '',
      '这是一个不含引用链接的独立段落。',
      '',
      '```md',
      '[1]: https://inside-code-block.invalid',
      '```',
      '',
      '[1]: https://fdbase.dev "FDBase"',
      '[docs]: https://docs.fdbase.dev',
    ].join('\n');

    const blocks = splitMarkdownMemoBlocks(md);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toContain('[1]: https://fdbase.dev "FDBase"');
    expect(blocks[0]).toContain('[docs]: https://docs.fdbase.dev');
    // Unrelated paragraph and fenced code block stay untouched for React.memo stability
    expect(blocks[1]).toBe('这是一个不含引用链接的独立段落。');
    expect(blocks[2]).toBe('```md\n[1]: https://inside-code-block.invalid\n```');

    const html = renderToStaticMarkup(<MarkdownText content={md} />);
    expect(html).toContain('href="https://fdbase.dev"');
    expect(html).toContain('href="https://docs.fdbase.dev"');
    expect(html).not.toContain('[FDBase 官网][1]');
  });

  it('keeps GFM footnotes intact across blank lines and renders clickable footnote anchors', () => {
    const md = [
      '架构采用单一数据引擎[^1]，前端遵守零依赖基线[^2]。',
      '',
      '中间还有一段普通正文。',
      '',
      '[^1]: PostgreSQL 17 作为唯一真源数据库。',
      '[^2]: 所有设计 token 来自 theme.css。',
    ].join('\n');

    const blocks = splitMarkdownMemoBlocks(md);
    expect(blocks).toHaveLength(1);

    const html = renderToStaticMarkup(<MarkdownText content={md} />);
    expect(html).toContain('data-footnotes');
    expect(html).toContain('PostgreSQL 17 作为唯一真源数据库。');
    expect(html).toContain('所有设计 token 来自 theme.css。');
    expect(html).toContain('href="#user-content-fn-1"');
    expect(html).not.toContain('md-unsafe-link');
  });

  it('does not parse fdbase-card teaching examples nested inside 4-backtick or ~~~ fences', () => {
    const teachingWithFourTicks = [
      '示例如下：',
      '````markdown',
      '```fdbase-card',
      '{"schema":"fdbase.ui.card/v1","title":"示例卡片"}',
      '```',
      '````',
    ].join('\n');

    const fourTickSegments = parseChatArtifacts(teachingWithFourTicks);
    expect(fourTickSegments).toHaveLength(1);
    expect(fourTickSegments[0].type).toBe('markdown');
    if (fourTickSegments[0].type === 'markdown') {
      expect(fourTickSegments[0].content).toContain('```fdbase-card');
    }

    const teachingWithTildes = [
      '~~~markdown',
      '```json',
      '{"schema":"fdbase.ui.card/v1","title":"波浪线示例"}',
      '```',
      '~~~',
    ].join('\n');

    const tildeSegments = parseChatArtifacts(teachingWithTildes);
    expect(tildeSegments).toHaveLength(1);
    expect(tildeSegments[0].type).toBe('markdown');

    const realCard = [
      '真实卡片：',
      '```fdbase-card',
      '{"schema":"fdbase.ui.card/v1","title":"实时审批统计","metrics":[{"label":"待处理","value":2}]}',
      '```',
    ].join('\n');
    const cardSegments = parseChatArtifacts(realCard);
    expect(cardSegments).toHaveLength(2);
    expect(cardSegments[1].type).toBe('card');
    if (cardSegments[1].type === 'card') {
      expect(cardSegments[1].spec.title).toBe('实时审批统计');
    }
  });

  it('interleaves cloud messages and local harness turns chronologically by created_at', () => {
    const conv: ConversationSummary = {
      id: 'conv-mix',
      org_id: 'org-1',
      space_id: 'space-1',
      title: 'Mix',
      agent_name: 'Agent',
      agent_color: 'neutral',
      last_message_preview: '',
      pending_approval_count: 0,
      created_at: '2026-01-01T10:00:00Z',
      updated_at: '2026-01-01T10:10:00Z',
    };
    const messages: MessageView[] = [
      {
        id: 'cloud-1',
        conversation_id: 'conv-mix',
        org_id: 'org-1',
        space_id: 'space-1',
        role: 'user',
        author_name: '我',
        content: '第一条云端消息',
        status: 'completed',
        metadata_json: null,
        created_at: '2026-01-01T10:00:00Z',
      },
      {
        id: 'cloud-2',
        conversation_id: 'conv-mix',
        org_id: 'org-1',
        space_id: 'space-1',
        role: 'user',
        author_name: '我',
        content: '第三条云端消息',
        status: 'completed',
        metadata_json: null,
        created_at: '2026-01-01T10:10:00Z',
      },
    ];
    const localTurns: LocalRunTurn[] = [
      {
        runId: 'local-mid',
        conversationId: 'conv-mix',
        engineId: 'claude',
        engineLabel: 'Claude Code',
        prompt: '第二条本机任务',
        createdAt: '2026-01-01T10:05:00Z',
        status: 'completed',
        content: '本机执行完成',
        thinking: '',
        toolSteps: [],
        diffPatches: [],
        permissions: [],
      },
    ];

    const html = renderToStaticMarkup(
      <ChatMessageList
        streamContainerRef={createRef<HTMLDivElement>()}
        conversation={conv}
        messages={messages}
        loadingMessages={false}
        loadError={null}
        compactionDividers={[]}
        localTurns={localTurns}
        unattachedApprovals={[]}
        messageById={new Map(messages.map((m) => [m.id, m]))}
        approvalById={new Map()}
        streamedToolTraces={{}}
        streamedThinking={{}}
        decidingId={null}
        decideErrors={{}}
        diffDecisions={{}}
        isAnyStreaming={false}
        showScrollBottom={false}
        onStreamScroll={vi.fn()}
        onScrollToBottom={vi.fn()}
        onRetryLoad={vi.fn()}
        onPickStarter={vi.fn()}
        onQuote={vi.fn()}
        onEditAndResend={vi.fn()}
        onRegenerate={vi.fn()}
        onDecideApproval={vi.fn()}
        onRespondLocalPermission={vi.fn()}
        onArtifactAction={vi.fn()}
        onOpenFdbUri={vi.fn()}
        onOpenCitation={vi.fn()}
        onOpenSplitPane={vi.fn()}
      />,
    );

    const idxFirst = html.indexOf('第一条云端消息');
    const idxMid = html.indexOf('第二条本机任务');
    const idxThird = html.indexOf('第三条云端消息');
    expect(idxFirst).toBeGreaterThan(-1);
    expect(idxMid).toBeGreaterThan(idxFirst);
    expect(idxThird).toBeGreaterThan(idxMid);
  });

  it('defers heavy syntax highlighting for an unclosed streaming code fence and highlights once closed', () => {
    const unclosed = '```ts\nconst answer = 42;';
    const streamingHtml = renderToStaticMarkup(
      <MarkdownText content={unclosed} isStreaming={true} />,
    );
    expect(streamingHtml).toContain('data-deferred-highlight="true"');
    expect(streamingHtml).not.toContain('md-tok-keyword');
    expect(streamingHtml).toContain('const answer = 42;');

    const closed = '```ts\nconst answer = 42;\n```';
    const closedHtml = renderToStaticMarkup(
      <MarkdownText content={closed} isStreaming={true} />,
    );
    expect(closedHtml).not.toContain('data-deferred-highlight="true"');
    expect(closedHtml).toContain('md-tok-keyword');
  });

  it('renders semantic h1-h6 reading scale and attaches zero reveal spans to completed static messages', () => {
    const md = [
      '# 一级标题',
      '## 二级标题',
      '### 三级标题',
      '##### 五级标题',
      '###### 六级标题',
      '',
      '包含 **中文加粗** 与 [文档链接](https://fdbase.dev) 以及 `inlineCode`。',
    ].join('\n');

    const html = renderToStaticMarkup(
      <MarkdownText content={md} isStreaming={false} />,
    );
    expect(html).toContain('class="md-h1"');
    expect(html).toContain('class="md-h2"');
    expect(html).toContain('class="md-h3"');
    expect(html).toContain('class="md-h5"');
    expect(html).toContain('class="md-h6"');
    expect(html).not.toContain('data-zcode-reveal');
    expect(html).not.toContain('data-zcode-reveal-marker');
  });
});
