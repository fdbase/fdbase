import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { DiffPatchArtifactCard } from '../../components/DiffPatchArtifactCard';
import { parseChatArtifacts } from '../../plugins/chatArtifactParser';
import { DeclarativeCardRenderer } from '../../plugins/DeclarativeCardRenderer';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from '../../plugins/types';

interface MarkdownTextProps {
  content: string;
  className?: string;
  onArtifactAction?: (
    action: DeclarativeCardAction,
    spec: DeclarativeCardSpec,
  ) => void;
}

type Block =
  | { type: 'code'; language: string; code: string }
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'paragraph'; lines: string[] };

function sanitizeHref(raw: string): string {
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      code === 0xfeff ||
      (code >= 0x200b && code <= 0x200d)
    ) {
      continue;
    }
    cleaned += raw[i];
  }
  return cleaned.trim();
}

// eslint-disable-next-line react-refresh/only-export-components -- Pure URL protocol guard exported alongside MarkdownText.
export function isWebLink(href: string): boolean {
  const cleaned = sanitizeHref(href);
  if (!cleaned) return false;
  if (!/^(?:https?:\/\/|mailto:)/i.test(cleaned)) {
    return false;
  }
  try {
    const url = new URL(cleaned);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return url.hostname.length > 0;
    }
    if (url.protocol === 'mailto:') {
      return cleaned.slice('mailto:'.length).trim().length > 0;
    }
    return false;
  } catch {
    return false;
  }
}

function parseBlocks(raw: string): Block[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const blocks: Block[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^```([A-Za-z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const language = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].match(/^```\s*$/)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        i += 1; // skip closing fence
      }
      blocks.push({ type: 'code', language, code: codeLines.join('\n') });
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4;
      blocks.push({ type: 'heading', level, text: headingMatch[2] });
      i += 1;
      continue;
    }

    // Blockquote
    if (line.match(/^>\s?/)) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].match(/^>\s?/)) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list
    if (line.match(/^\s*[-*+]\s+/)) {
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^\s*[-*+]\s+/)) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    if (line.match(/^\s*\d+\.\s+/)) {
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^\s*\d+\.\s+/)) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraph: consume until blank line or next structural block
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].match(/^```/) &&
      !lines[i].match(/^#{1,4}\s+/) &&
      !lines[i].match(/^>\s?/) &&
      !lines[i].match(/^\s*[-*+]\s+/) &&
      !lines[i].match(/^\s*\d+\.\s+/)
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', lines: paraLines });
    }
  }

  return blocks;
}

const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*\*([^*\n]+)\*\*\*)|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(\*([^*\n]+)\*)|(_([^_\n]+)_)|(~~([^~\n]+)~~)/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;

  INLINE_TOKEN_RE.lastIndex = 0;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${keyPrefix}-${tokenIdx}`;
    tokenIdx += 1;

    if (match[1]) {
      // Inline code
      nodes.push(
        <code key={key} className="md-inline-code">
          {match[1].slice(1, -1)}
        </code>,
      );
    } else if (match[2]) {
      // Link
      const label = match[3] ?? '';
      const href = match[4] ?? '';
      if (isWebLink(href)) {
        const safeHref = sanitizeHref(href);
        const isMailto = /^mailto:/i.test(safeHref);
        nodes.push(
          <a
            key={key}
            href={safeHref}
            className="md-link"
            target={isMailto ? undefined : '_blank'}
            rel={isMailto ? undefined : 'noopener noreferrer'}
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(
          <span key={key} className="md-unsafe-link">
            {label}
          </span>,
        );
      }
    } else if (match[5]) {
      nodes.push(
        <strong key={key}>
          <em>{match[6]}</em>
        </strong>,
      );
    } else if (match[7]) {
      nodes.push(<strong key={key}>{match[8]}</strong>);
    } else if (match[9]) {
      nodes.push(<strong key={key}>{match[10]}</strong>);
    } else if (match[11]) {
      nodes.push(<em key={key}>{match[12]}</em>);
    } else if (match[13]) {
      nodes.push(<em key={key}>{match[14]}</em>);
    } else if (match[15]) {
      nodes.push(<del key={key}>{match[16]}</del>);
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const helper = document.createElement('textarea');
        helper.value = code;
        helper.setAttribute('readonly', '');
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        document.execCommand('copy');
        document.body.removeChild(helper);
      }
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1500);
    } catch {
      // Ignore clipboard permission errors silently.
    }
  }, [code]);

  const displayLang = language.trim().toLowerCase() || 'text';

  return (
    <div className="md-code-card">
      <div className="md-code-header">
        <span className="md-code-lang">{displayLang}</span>
        <button
          type="button"
          className={`md-code-copy-btn${copied ? ' is-copied' : ''}`}
          onClick={() => void handleCopy()}
          aria-label={copied ? '已复制代码' : '复制代码'}
        >
          {copied ? (
            <>
              <Check size={12} strokeWidth={2} aria-hidden="true" />
              <span>已复制</span>
            </>
          ) : (
            <>
              <Copy size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <pre className="md-code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownText({
  content,
  className,
  onArtifactAction,
}: MarkdownTextProps) {
  const segments = parseChatArtifacts(content);

  if (segments.length === 0) {
    return null;
  }

  return (
    <div className={className ? `md-root ${className}` : 'md-root'}>
      {segments.map((segment, segIdx) => {
        if (segment.type === 'card') {
          return (
            <div key={`card-${segIdx}-${segment.spec.id}`} className="dcard-chat-slot">
              <DeclarativeCardRenderer
                spec={segment.spec}
                onAction={onArtifactAction}
              />
            </div>
          );
        }

        const blocks = parseBlocks(segment.content);
        return blocks.map((block, index) => {
        const key = `s-${segIdx}-b-${index}`;
        switch (block.type) {
          case 'code': {
            const normalizedLang = block.language.trim().toLowerCase();
            if (normalizedLang === 'diff' || normalizedLang === 'patch') {
              const headerMatch = block.code.match(/^(?:\+\+\+|diff --git a\/.+? b\/)\s*(.+)$/m);
              const inferredPath = headerMatch?.[1]?.replace(/^b\//, '').trim() || 'diff.patch';
              return (
                <DiffPatchArtifactCard
                  key={key}
                  path={inferredPath}
                  language={normalizedLang}
                  diff={block.code}
                />
              );
            }
            return (
              <CodeBlock
                key={key}
                language={block.language}
                code={block.code}
              />
            );
          }
          case 'heading': {
            const inner = renderInline(block.text, key);
            if (block.level === 1) {
              return (
                <h1 key={key} className="md-h1">
                  {inner}
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2 key={key} className="md-h2">
                  {inner}
                </h2>
              );
            }
            if (block.level === 3) {
              return (
                <h3 key={key} className="md-h3">
                  {inner}
                </h3>
              );
            }
            return (
              <h4 key={key} className="md-h4">
                {inner}
              </h4>
            );
          }
          case 'blockquote':
            return (
              <blockquote key={key} className="md-blockquote">
                {block.lines.map((line, lineIdx) => (
                  <p key={`${key}-q-${lineIdx}`} className="md-paragraph">
                    {renderInline(line, `${key}-q-${lineIdx}`)}
                  </p>
                ))}
              </blockquote>
            );
          case 'ul':
            return (
              <ul key={key} className="md-list md-ul">
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-u-${itemIdx}`}>
                    {renderInline(item, `${key}-u-${itemIdx}`)}
                  </li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={key} className="md-list md-ol">
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-o-${itemIdx}`}>
                    {renderInline(item, `${key}-o-${itemIdx}`)}
                  </li>
                ))}
              </ol>
            );
          case 'paragraph':
            return (
              <p key={key} className="md-paragraph">
                {block.lines.map((line, lineIdx) => (
                  <Fragment key={`${key}-l-${lineIdx}`}>
                    {lineIdx > 0 ? <br /> : null}
                    {renderInline(line, `${key}-l-${lineIdx}`)}
                  </Fragment>
                ))}
              </p>
            );
        }
        });
      })}
    </div>
  );
}
