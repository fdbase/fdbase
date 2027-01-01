import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Copy, Hash, WrapText } from 'lucide-react';
import {
  highlightCodeToTokens,
  splitTokensIntoLines,
} from './codeHighlight';
import './chat-markdown.css';

const COLLAPSE_THRESHOLD_LINES = 30;
const COLLAPSED_PREVIEW_LINES = 20;

export interface CodeBlockCardProps {
  readonly language: string;
  readonly code: string;
  readonly isStreaming?: boolean;
}

export const CodeBlockCard = memo(function CodeBlockCard({
  language,
  code,
  isStreaming = false,
}: CodeBlockCardProps) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const displayLang = language.trim().toLowerCase() || 'text';
  const highlightedLines = useMemo(() => {
    const tokens = highlightCodeToTokens(code, displayLang);
    return splitTokensIntoLines(tokens);
  }, [code, displayLang]);

  const totalLines = highlightedLines.length;
  const isCollapsible = !isStreaming && totalLines > COLLAPSE_THRESHOLD_LINES;
  const isCollapsed = isCollapsible
    ? expandedOverride === null
      ? true
      : !expandedOverride
    : false;
  const visibleLines = isCollapsed
    ? highlightedLines.slice(0, COLLAPSED_PREVIEW_LINES)
    : highlightedLines;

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
    } catch (err) {
      console.warn('[CodeBlockCard] Failed to copy code block:', err);
    }
  }, [code]);

  return (
    <div className="md-code-card">
      <div className="md-code-header">
        <div className="md-code-header-meta">
          <span className="md-code-lang">{displayLang}</span>
          {totalLines > 1 ? (
            <span className="md-code-line-count tabular-nums">
              {totalLines} 行
            </span>
          ) : null}
        </div>
        <div className="md-code-actions">
          <button
            type="button"
            className={`md-code-tool-btn tone-focus${wrapped ? ' is-active' : ''}`}
            onClick={() => setWrapped((prev) => !prev)}
            aria-pressed={wrapped}
            aria-label="切换自动换行"
            title="自动换行"
          >
            <WrapText size={12} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`md-code-tool-btn tone-focus${showLineNumbers ? ' is-active' : ''}`}
            onClick={() => setShowLineNumbers((prev) => !prev)}
            aria-pressed={showLineNumbers}
            aria-label="切换行号显示"
            title="行号"
          >
            <Hash size={12} strokeWidth={1.75} aria-hidden="true" />
          </button>
          {isCollapsible ? (
            <button
              type="button"
              className="md-code-tool-btn tone-focus"
              onClick={() => setExpandedOverride(isCollapsed)}
              aria-label={isCollapsed ? '展开全部代码' : '收起代码'}
              title={isCollapsed ? '展开' : '收起'}
            >
              {isCollapsed ? (
                <ChevronDown size={12} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <ChevronUp size={12} strokeWidth={1.75} aria-hidden="true" />
              )}
            </button>
          ) : null}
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
      </div>
      <div className={`md-code-body${wrapped ? ' is-wrapped' : ''}${showLineNumbers ? ' has-line-numbers' : ''}`}>
        {showLineNumbers ? (
          <div className={`md-code-grid${wrapped ? ' is-wrapped' : ''}`}>
            {visibleLines.map((lineTokens, lineIdx) => (
              <div key={lineIdx} className="md-code-grid-row">
                <span className="md-code-gutter-num tabular-nums" aria-hidden="true">
                  {lineIdx + 1}
                </span>
                <code className={`md-code-grid-cell${wrapped ? ' is-wrapped' : ''}`}>
                  {lineTokens.length === 0 ? (
                    '\n'
                  ) : (
                    <>
                      {lineTokens.map((tok, tokIdx) =>
                        tok.kind === 'plain' ? (
                          tok.text
                        ) : (
                          <span key={tokIdx} className={`md-tok-${tok.kind}`}>
                            {tok.text}
                          </span>
                        ),
                      )}
                      {lineIdx < visibleLines.length - 1 ? '\n' : null}
                    </>
                  )}
                </code>
              </div>
            ))}
          </div>
        ) : (
          <pre className={`md-code-pre${wrapped ? ' is-wrapped' : ''}`}>
            <code>
              {visibleLines.map((lineTokens, lineIdx) => (
                <span key={lineIdx} className="md-code-line">
                  {lineTokens.length === 0 ? (
                    '\n'
                  ) : (
                    <>
                      {lineTokens.map((tok, tokIdx) =>
                        tok.kind === 'plain' ? (
                          tok.text
                        ) : (
                          <span key={tokIdx} className={`md-tok-${tok.kind}`}>
                            {tok.text}
                          </span>
                        ),
                      )}
                      {lineIdx < visibleLines.length - 1 ? '\n' : null}
                    </>
                  )}
                </span>
              ))}
            </code>
          </pre>
        )}
      </div>
      {isCollapsed ? (
        <button
          type="button"
          className="md-code-expand-footer tone-focus tabular-nums"
          onClick={() => setExpandedOverride(true)}
        >
          展开全部（共 {totalLines} 行）
        </button>
      ) : null}
    </div>
  );
});
