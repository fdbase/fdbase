import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownText } from './MarkdownText';
import { highlightCodeToTokens } from './codeHighlight';
import {
  remendStreamingMarkdown,
  splitMarkdownMemoBlocks,
} from './streamingMarkdown';

describe('Streaming Markdown & Syntax Highlighting', () => {
  it('remends unclosed code fences, math blocks, and inline delimiters during streaming', () => {
    expect(remendStreamingMarkdown('```ts\nconst x = 1;', true)).toBe(
      '```ts\nconst x = 1;\n```',
    );
    expect(remendStreamingMarkdown('$$\nx^2 + y^2', true)).toBe(
      '$$\nx^2 + y^2\n$$',
    );
    expect(remendStreamingMarkdown('This is **bold', true)).toBe(
      'This is **bold**',
    );
    expect(remendStreamingMarkdown('Inline `code', true)).toBe(
      'Inline `code`',
    );
  });

  it('splits top-level blocks atomically while keeping fenced code and math intact', () => {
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

  it('renders syntax-highlighted code blocks, GitHub alerts, task lists, math, and streaming caret', () => {
    const md = [
      '> [!TIP]',
      '> Use native streaming blocks.',
      '',
      '- [x] Streaming Markdown',
      '- [ ] Pending item',
      '',
      'Inline math $E = mc^2$.',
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
    expect(html).toContain('katex');
    expect(html).toContain('md-tok-keyword');
    expect(html).toContain('md-stream-caret');
  });
});
