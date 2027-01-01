import { useState } from 'react';
import { ChevronDown, ChevronRight, Layers } from 'lucide-react';
import { formatMessageTime, type CompactionDividerEntry } from './types';

interface ChatCompactionDividerProps {
  readonly entry: CompactionDividerEntry;
}

export function ChatCompactionDivider({ entry }: ChatCompactionDividerProps) {
  const [expanded, setExpanded] = useState(false);

  const countText =
    entry.compactedCount > 0 ? ` · 已折叠 ${entry.compactedCount} 条历史` : '';

  return (
    <div className="chat-compaction-wrap" role="region" aria-label="上下文压缩分割线">
      <div className="chat-compaction-line-row">
        <span className="chat-compaction-hairline" aria-hidden="true" />
        <button
          type="button"
          className="chat-compaction-pill"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <Layers size={12} strokeWidth={1.75} aria-hidden="true" />
          <span className="tabular-nums">
            上下文已压缩{countText}
          </span>
          <span className="chat-compaction-time tabular-nums">
            {formatMessageTime(entry.createdAt)}
          </span>
          {expanded ? (
            <ChevronDown size={12} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ChevronRight size={12} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
        <span className="chat-compaction-hairline" aria-hidden="true" />
      </div>

      {expanded ? (
        <div className="chat-compaction-summary-box">
          <div className="chat-compaction-summary-head">
            <span>压缩摘要回看</span>
            <span className="chat-compaction-source">
              {entry.source === 'server' ? '服务端归档' : '本地摘要'}
            </span>
          </div>
          <p className="chat-compaction-summary-body selectable">
            {entry.summary}
          </p>
        </div>
      ) : null}
    </div>
  );
}
