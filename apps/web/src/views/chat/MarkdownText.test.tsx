import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationSummary, MessageView } from '../../api/types';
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
});
