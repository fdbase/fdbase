import {
  Children,
  isValidElement,
  memo,
  useMemo,
  type ReactElement,
  type ReactNode,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';
import { DiffPatchArtifactCard } from '../../components/DiffPatchArtifactCard';
import { parseChatArtifacts } from '../../plugins/chatArtifactParser';
import { DeclarativeCardRenderer } from '../../plugins/DeclarativeCardRenderer';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from '../../plugins/types';
import { CodeBlockCard } from './CodeBlockCard';
import {
  isSafeMarkdownImageSrc,
  isWebLink,
  remendStreamingMarkdown,
  sanitizeHref,
  splitMarkdownMemoBlocks,
} from './streamingMarkdown';
import './chat-markdown.css';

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

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [[rehypeKatex, { strict: false, throwOnError: false }]] as const;

type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

const ALERT_LABELS: Record<AlertKind, string> = {
  note: '说明',
  tip: '提示',
  important: '重要',
  warning: '注意',
  caution: '警告',
};

function extractPlainText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join('');
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    return extractPlainText(props.children);
  }
  return '';
}

function detectGitHubAlert(
  children: ReactNode,
): { kind: AlertKind; body: ReactNode } | null {
  const arr = Children.toArray(children);
  for (let i = 0; i < arr.length; i += 1) {
    const child = arr[i];
    if (!isValidElement(child)) continue;
    const childProps = child.props as { children?: ReactNode };
    const text = extractPlainText(childProps.children).trim();
    const match = text.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*([\s\S]*)$/i);
    if (match) {
      const kind = match[1].toLowerCase() as AlertKind;
      const remainder = match[2]?.trim() ?? '';
      const rest = arr.slice(i + 1);
      return {
        kind,
        body: (
          <>
            {remainder ? <p className="md-paragraph">{remainder}</p> : null}
            {rest}
          </>
        ),
      };
    }
    break;
  }
  return null;
}

interface MarkdownBlockViewProps {
  readonly markdown: string;
  readonly isStreaming: boolean;
  readonly allowArtifacts: boolean;
  readonly onOpenFdbUri?: (uri: string, label?: string) => void;
  readonly onPreviewDiff?: (payload: {
    path: string;
    diff: string;
    language?: string;
  }) => void;
}

const MarkdownBlockView = memo(function MarkdownBlockView({
  markdown,
  isStreaming,
  allowArtifacts,
  onOpenFdbUri,
  onPreviewDiff,
}: MarkdownBlockViewProps) {
  const components = useMemo<Components>(
    () => ({
      h1: ({ children }) => <h1 className="md-h1">{children}</h1>,
      h2: ({ children }) => <h2 className="md-h2">{children}</h2>,
      h3: ({ children }) => <h3 className="md-h3">{children}</h3>,
      h4: ({ children }) => <h4 className="md-h4">{children}</h4>,
      h5: ({ children }) => <h4 className="md-h4">{children}</h4>,
      h6: ({ children }) => <h4 className="md-h4">{children}</h4>,
      p: ({ children }) => <p className="md-paragraph">{children}</p>,
      hr: () => <hr className="md-hr" />,
      ul: ({ children }) => <ul className="md-list md-ul">{children}</ul>,
      ol: ({ children, start }) => (
        <ol className="md-list md-ol" start={start}>
          {children}
        </ol>
      ),
      li: ({ children, className }) => (
        <li
          className={
            className?.includes('task-list-item') ? 'md-task-item' : undefined
          }
        >
          {children}
        </li>
      ),
      input: ({ type, checked }) =>
        type === 'checkbox' ? (
          <input
            type="checkbox"
            checked={Boolean(checked)}
            readOnly
            className="md-task-checkbox"
          />
        ) : null,
      blockquote: ({ children }) => {
        const alert = detectGitHubAlert(children);
        if (alert) {
          return (
            <div className={`md-alert md-alert-${alert.kind}`} role="note">
              <div className="md-alert-title">{ALERT_LABELS[alert.kind]}</div>
              {alert.body}
            </div>
          );
        }
        return <blockquote className="md-blockquote">{children}</blockquote>;
      },
      table: ({ children }) => (
        <div className="md-table-wrap">
          <table className="md-table">{children}</table>
        </div>
      ),
      a: ({ href, children, id, 'aria-describedby': ariaDescribedBy }) => {
        const rawHref = typeof href === 'string' ? href : '';
        const cleaned = sanitizeHref(rawHref);
        const label = extractPlainText(children);
        if (cleaned.startsWith('fdb://') && onOpenFdbUri) {
          return (
            <button type="button" className="md-fdb-link" title={cleaned} onClick={() => onOpenFdbUri(cleaned, label)}>
              {children}
            </button>
          );
        }
        if (/^#[A-Za-z0-9_.:-]+$/.test(cleaned)) {
          return (
            <a href={cleaned} id={id} aria-describedby={ariaDescribedBy} className="md-link">
              {children}
            </a>
          );
        }
        if (isWebLink(rawHref)) {
          const isMailto = /^mailto:/i.test(cleaned);
          return (
            <a
              href={cleaned}
              className="md-link"
              target={isMailto ? undefined : '_blank'}
              rel={isMailto ? undefined : 'noopener noreferrer'}
            >
              {children}
            </a>
          );
        }
        return <span className="md-unsafe-link">{children}</span>;
      },
      img: ({ src, alt, title }) => {
        const rawSrc = typeof src === 'string' ? src : '';
        const cleaned = sanitizeHref(rawSrc);
        if (!isSafeMarkdownImageSrc(cleaned)) {
          return (
            <span className="md-unsafe-link">
              {alt || '[已拦截不安全图片]'}
            </span>
          );
        }
        return (
          <img
            src={cleaned}
            alt={alt ?? ''}
            title={title}
            className="md-image"
            loading="lazy"
            referrerPolicy="no-referrer"
          />
        );
      },
      pre: ({ children }) => {
        const onlyChild = Children.toArray(children)[0];
        if (isValidElement(onlyChild)) {
          const codeEl = onlyChild as ReactElement<{
            className?: string;
            children?: ReactNode;
          }>;
          const className = codeEl.props.className ?? '';
          const langMatch = /language-([^\s]+)/.exec(className);
          const lang = langMatch?.[1] ?? '';
          const rawCode = extractPlainText(codeEl.props.children).replace(/\n$/, '');
          const normalizedLang = lang.trim().toLowerCase();

          if (
            allowArtifacts &&
            !isStreaming &&
            (normalizedLang === 'diff' || normalizedLang === 'patch')
          ) {
            const headerMatch = rawCode.match(
              /^(?:\+\+\+|diff --git a\/.+? b\/)\s*(.+)$/m,
            );
            const inferredPath =
              headerMatch?.[1]?.replace(/^b\//, '').trim() || 'diff.patch';
            return (
              <DiffPatchArtifactCard
                path={inferredPath}
                language={normalizedLang}
                diff={rawCode}
                onOpenPreview={
                  onPreviewDiff
                    ? () =>
                        onPreviewDiff({
                          path: inferredPath,
                          diff: rawCode,
                          language: normalizedLang,
                        })
                    : undefined
                }
              />
            );
          }

          return (
            <CodeBlockCard
              language={lang}
              code={rawCode}
              isStreaming={isStreaming}
            />
          );
        }
        return <pre className="md-code-pre">{children}</pre>;
      },
      code: ({ className, children }) => {
        if (className && /language-/.test(className)) {
          return <code className={className}>{children}</code>;
        }
        return <code className="md-inline-code">{children}</code>;
      },
    }),
    [allowArtifacts, isStreaming, onOpenFdbUri, onPreviewDiff],
  );

  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS as never}
      urlTransform={(url) => url}
      components={components}
    >
      {markdown}
    </ReactMarkdown>
  );
});

function renderMemoizedMarkdown(
  raw: string,
  keyPrefix: string,
  isStreaming: boolean,
  allowArtifacts: boolean,
  onOpenFdbUri?: (uri: string, label?: string) => void,
  onPreviewDiff?: (payload: {
    path: string;
    diff: string;
    language?: string;
  }) => void,
): ReactNode {
  const prepared = remendStreamingMarkdown(raw, isStreaming);
  const blocks = splitMarkdownMemoBlocks(prepared);
  if (blocks.length === 0) return null;

  return blocks.map((block, idx) => {
    const isTrailingBlock = isStreaming && idx === blocks.length - 1;
    return (
      <MarkdownBlockView
        key={`${keyPrefix}-blk-${idx}`}
        markdown={block}
        isStreaming={isTrailingBlock}
        allowArtifacts={allowArtifacts}
        onOpenFdbUri={onOpenFdbUri}
        onPreviewDiff={onPreviewDiff}
      />
    );
  });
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
    if (!content.trim()) return null;
    return (
      <div className={className ? `md-root ${className}` : 'md-root'}>
        {renderMemoizedMarkdown(
          content,
          'plain',
          isStreaming,
          false,
          onOpenFdbUri,
          onPreviewDiff,
        )}
        {isStreaming ? (
          <span className="md-stream-caret" aria-hidden="true" />
        ) : null}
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
            <div
              key={`card-${segIdx}-${segment.spec.id}`}
              className="dcard-chat-slot"
            >
              <DeclarativeCardRenderer
                spec={segment.spec}
                onAction={onArtifactAction}
              />
            </div>
          );
        }
        const segmentIsStreaming =
          isStreaming && segIdx === segments.length - 1;
        return renderMemoizedMarkdown(
          segment.content,
          `seg-${segIdx}`,
          segmentIsStreaming,
          true,
          onOpenFdbUri,
          onPreviewDiff,
        );
      })}
      {isStreaming ? (
        <span className="md-stream-caret" aria-hidden="true" />
      ) : null}
    </div>
  );
}
