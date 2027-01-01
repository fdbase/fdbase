import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  BookmarkCheck,
  ChevronDown,
  ChevronRight,
  Edit3,
} from 'lucide-react';
import type { MemoryCitationItem } from '../../hooks/useMemoryHub';
import { rankInlineMemoryCitations } from './memoryInlineHelpers';
import './memory-inline.css';

export interface MemoryInlineCitationsProps {
  citations: MemoryCitationItem[];
  defaultExpanded?: boolean;
  onNavigateFdbUri?: (sourceUri: string) => void;
  onCorrectMemory?: (entryId: string) => void;
  className?: string;
}

export function MemoryInlineCitations({
  citations,
  defaultExpanded = false,
  onNavigateFdbUri,
  onCorrectMemory,
  className,
}: MemoryInlineCitationsProps) {
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded);

  const ranked = useMemo(
    () => rankInlineMemoryCitations(citations),
    [citations],
  );

  if (ranked.length === 0) {
    return null;
  }

  const hasStale = ranked.some((item) => Boolean(item.stale));
  const rootClass = className
    ? `mem-inline-citations ${className}`
    : 'mem-inline-citations';

  return (
    <div className={rootClass} data-testid="memory-inline-citations">
      <button
        type="button"
        className="mem-citation-pill tone-focus"
        aria-expanded={expanded}
        aria-label={`参考 ${ranked.length} 条记忆`}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <BookmarkCheck size={12} strokeWidth={1.8} aria-hidden="true" />
        <span className="tabular-nums">参考 {ranked.length} 条记忆</span>
        {hasStale ? (
          <span
            className="mem-citation-stale-dot"
            title="包含来源已变更的标脏记忆"
            aria-label="包含标脏记忆"
          />
        ) : null}
        {expanded ? (
          <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" />
        )}
      </button>

      {expanded ? (
        <section
          className="mem-citation-panel"
          aria-label="本次参考的记忆依据"
          data-testid="memory-inline-citations-panel"
        >
          {ranked.map((item) => {
            const isHot = item.tier === 'hot_index';
            const sourceUri = item.source_uri?.trim() || '';
            const isFdbUri = sourceUri.startsWith('fdb://');

            return (
              <article key={item.entry_id} className="mem-citation-item">
                <div className="mem-citation-head">
                  <div className="mem-citation-meta">
                    <span
                      className={`mem-inline-badge${isHot ? ' is-hot' : ''}`}
                    >
                      {isHot ? '热层' : '冷层'}
                    </span>
                    {item.topic_path ? (
                      <span
                        className="mem-citation-topic mem-inline-mono"
                        title={item.topic_path}
                      >
                        {item.topic_path}
                      </span>
                    ) : null}
                    {item.stale ? (
                      <span
                        className="mem-inline-badge is-stale"
                        title={item.stale_reason ?? '来源已变更，建议复核'}
                      >
                        <AlertTriangle
                          size={10}
                          strokeWidth={1.9}
                          aria-hidden="true"
                        />
                        <span>源已变更</span>
                      </span>
                    ) : null}
                  </div>
                  <span
                    className="mem-citation-id mem-inline-mono"
                    title={item.entry_id}
                  >
                    {item.entry_id}
                  </span>
                </div>

                <p className="mem-citation-summary">{item.summary_line}</p>

                <div className="mem-citation-footer">
                  {sourceUri ? (
                    <button
                      type="button"
                      className="mem-citation-source-btn tone-focus"
                      title={sourceUri}
                      aria-label={`跳转到来源 ${sourceUri}`}
                      onClick={() => {
                        if (isFdbUri && onNavigateFdbUri) {
                          onNavigateFdbUri(sourceUri);
                        }
                      }}
                    >
                      <span className="mem-citation-source-text mem-inline-mono">
                        {sourceUri}
                      </span>
                      <ArrowUpRight
                        size={11}
                        strokeWidth={1.85}
                        aria-hidden="true"
                      />
                    </button>
                  ) : (
                    <span className="mem-citation-id">无附加来源</span>
                  )}

                  {onCorrectMemory ? (
                    <button
                      type="button"
                      className="mem-inline-action-btn tone-focus"
                      onClick={() => onCorrectMemory(item.entry_id)}
                    >
                      <Edit3 size={11} strokeWidth={1.8} aria-hidden="true" />
                      <span>纠偏</span>
                    </button>
                  ) : null}
                </div>
              </article>
            );
          })}
        </section>
      ) : null}
    </div>
  );
}
