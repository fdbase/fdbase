import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { DiffPatchArtifactCard } from '../../components/DiffPatchArtifactCard';
import { parseChatArtifacts } from '../../plugins/chatArtifactParser';
import { DeclarativeCardRenderer } from '../../plugins/DeclarativeCardRenderer';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from '../../plugins/types';
import {
  isWebLink,
  parseMarkdownBlocks,
  sanitizeHref,
  type MarkdownBlock,
} from './streamingMarkdown';
import './zcode-chat.css';

// eslint-disable-next-line react-refresh/only-export-components -- Re-export URL guard for PublicShareView.
export { isWebLink };

export interface MarkdownTextProps {
  content: string;
  className?: string;
  isStreaming?: boolean;
  /** Whether to parse declarative chat cards and diff patch cards. Set false for untrusted public shares. */
  allowArtifacts?: boolean;
  onArtifactAction?: (
    action: DeclarativeCardAction,
    spec: DeclarativeCardSpec,
  ) => void;
  onOpenFdbUri?: (uri: string, label?: string) => void;
  onPreviewDiff?: (payload: {
    path: string;
    diff: string;
    language?: string;
  }) => void;
}

const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*\*([^*\n]+)\*\*\*)|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(\*([^*\n]+)\*)|(_([^_\n]+)_)|(~~([^~\n]+)~~)/g;

function renderInline(
  text: string,
  keyPrefix: string,
  onOpenFdbUri?: (uri: string, label?: string) => void,
): ReactNode[] {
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
      nodes.push(
        <code key={key} className="md-inline-code">
          {match[1].slice(1, -1)}
        </code>,
      );
    } else if (match[2]) {
      const label = match[3] ?? '';
      const href = match[4] ?? '';
      if (href.trim().startsWith('fdb://') && onOpenFdbUri) {
        const cleanUri = href.trim();
        nodes.push(
          <button
            key={key}
            type="button"
            className="md-fdb-link"
            title={cleanUri}
            onClick={() => onOpenFdbUri(cleanUri, label)}
          >
            {label}
          </button>,
        );
      } else if (isWebLink(href)) {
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
          className={`md-code-copy-btn tone-focus${copied ? ' is-copied' : ''}`}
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

function renderBlock(
  block: MarkdownBlock,
  key: string,
  allowArtifacts: boolean,
  onOpenFdbUri?: (uri: string, label?: string) => void,
  onPreviewDiff?: (payload: {
    path: string;
    diff: string;
    language?: string;
  }) => void,
): ReactNode {
  switch (block.type) {
    case 'code': {
      const normalizedLang = block.language.trim().toLowerCase();
      if (
        allowArtifacts &&
        !block.unclosed &&
        (normalizedLang === 'diff' || normalizedLang === 'patch')
      ) {
        const headerMatch = block.code.match(/^(?:\+\+\+|diff --git a\/.+? b\/)\s*(.+)$/m);
        const inferredPath = headerMatch?.[1]?.replace(/^b\//, '').trim() || 'diff.patch';
        return (
          <DiffPatchArtifactCard
            key={key}
            path={inferredPath}
            language={normalizedLang}
            diff={block.code}
            onOpenPreview={
              onPreviewDiff
                ? () =>
                    onPreviewDiff({
                      path: inferredPath,
                      diff: block.code,
                      language: normalizedLang,
                    })
                : undefined
            }
          />
        );
      }
      return <CodeBlock key={key} language={block.language} code={block.code} />;
    }
    case 'table':
      return (
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {block.headers.map((header, colIdx) => {
                  const align = block.alignments[colIdx] ?? 'left';
                  return (
                    <th
                      key={`${key}-th-${colIdx}`}
                      className={align !== 'left' ? `is-align-${align}` : undefined}
                    >
                      {renderInline(header, `${key}-th-${colIdx}`, onOpenFdbUri)}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIdx) => (
                <tr key={`${key}-tr-${rowIdx}`}>
                  {row.map((cell, colIdx) => {
                    const align = block.alignments[colIdx] ?? 'left';
                    return (
                      <td
                        key={`${key}-td-${rowIdx}-${colIdx}`}
                        className={align !== 'left' ? `is-align-${align}` : undefined}
                      >
                        {renderInline(cell, `${key}-td-${rowIdx}-${colIdx}`, onOpenFdbUri)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'heading': {
      const inner = renderInline(block.text, key, onOpenFdbUri);
      if (block.level === 1) return <h1 key={key} className="md-h1">{inner}</h1>;
      if (block.level === 2) return <h2 key={key} className="md-h2">{inner}</h2>;
      if (block.level === 3) return <h3 key={key} className="md-h3">{inner}</h3>;
      return <h4 key={key} className="md-h4">{inner}</h4>;
    }
    case 'blockquote':
      return (
        <blockquote key={key} className="md-blockquote">
          {block.lines.map((line, lineIdx) => (
            <p key={`${key}-q-${lineIdx}`} className="md-paragraph">
              {renderInline(line, `${key}-q-${lineIdx}`, onOpenFdbUri)}
            </p>
          ))}
        </blockquote>
      );
    case 'ul':
      return (
        <ul key={key} className="md-list md-ul">
          {block.items.map((item, itemIdx) => (
            <li key={`${key}-u-${itemIdx}`}>
              {renderInline(item, `${key}-u-${itemIdx}`, onOpenFdbUri)}
            </li>
          ))}
        </ul>
      );
    case 'ol':
      return (
        <ol key={key} className="md-list md-ol">
          {block.items.map((item, itemIdx) => (
            <li key={`${key}-o-${itemIdx}`}>
              {renderInline(item, `${key}-o-${itemIdx}`, onOpenFdbUri)}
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
              {renderInline(line, `${key}-l-${lineIdx}`, onOpenFdbUri)}
            </Fragment>
          ))}
        </p>
      );
  }
}

export function MarkdownText({
  content,
  className,
  isStreaming = false,
  allowArtifacts = true,
  onArtifactAction,
  onOpenFdbUri,
  onPreviewDiff,
}: MarkdownTextProps) {
  if (!allowArtifacts) {
    const blocks = parseMarkdownBlocks(content, isStreaming);
    if (blocks.length === 0) return null;
    return (
      <div className={className ? `md-root ${className}` : 'md-root'}>
        {blocks.map((block, index) =>
          renderBlock(block, `b-${index}`, false, onOpenFdbUri, onPreviewDiff),
        )}
      </div>
    );
  }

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

        const blocks = parseMarkdownBlocks(segment.content, isStreaming);
        return blocks.map((block, index) =>
          renderBlock(
            block,
            `s-${segIdx}-b-${index}`,
            true,
            onOpenFdbUri,
            onPreviewDiff,
          ),
        );
      })}
    </div>
  );
}
