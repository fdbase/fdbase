import { File, FileText, Table2, X } from 'lucide-react';
import type { MentionResourceItem, MentionResourceKind } from './types';

interface ChatResourceMentionPopoverProps {
  readonly open: boolean;
  readonly items: readonly MentionResourceItem[];
  readonly totalResourceCount: number;
  readonly activeIndex: number;
  readonly onHoverIndex: (idx: number) => void;
  readonly onSelect: (item: MentionResourceItem) => void;
  readonly onClose: () => void;
}

function resourceKindLabel(kind: MentionResourceKind): string {
  switch (kind) {
    case 'page':
      return '页面';
    case 'table':
      return '数据表';
    case 'file':
      return '文件';
  }
}

function renderResourceIcon(kind: MentionResourceKind) {
  switch (kind) {
    case 'page':
      return <FileText size={13} strokeWidth={1.75} />;
    case 'table':
      return <Table2 size={13} strokeWidth={1.75} />;
    case 'file':
      return <File size={13} strokeWidth={1.75} />;
  }
}

export function ChatResourceMentionPopover({
  open,
  items,
  totalResourceCount,
  activeIndex,
  onHoverIndex,
  onSelect,
  onClose,
}: ChatResourceMentionPopoverProps) {
  if (!open) return null;

  const visibleItems = items.slice(0, 10);

  return (
    <div
      className="composer-mention-popover"
      role="listbox"
      aria-label="引用当前空间的页面、数据表或文件"
    >
      <div className="composer-mention-header">
        <span>引用空间资源 · 页面 / 数据表 / 文件</span>
        <button
          type="button"
          className="composer-reply-close"
          aria-label="关闭资源选择器"
          onClick={onClose}
        >
          <X size={12} strokeWidth={1.75} />
        </button>
      </div>
      {visibleItems.length === 0 ? (
        <div className="composer-mention-empty">
          {totalResourceCount === 0
            ? '当前空间暂无可引用的页面、数据表或文件'
            : '没有匹配的页面、数据表或文件'}
        </div>
      ) : (
        <div className="composer-mention-list">
          {visibleItems.map((item, idx) => {
            const isActive = idx === activeIndex;
            return (
              <button
                key={`${item.kind}-${item.id}`}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`composer-mention-item${isActive ? ' is-active' : ''}`}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelect(item);
                }}
              >
                <span className="composer-mention-icon" aria-hidden="true">
                  {renderResourceIcon(item.kind)}
                </span>
                <span className="composer-mention-body">
                  <span className="composer-slash-title-row">
                    <span className="composer-mention-title truncate">
                      {item.title}
                    </span>
                    <span className="composer-slash-badge is-read_only">
                      {resourceKindLabel(item.kind)}
                    </span>
                  </span>
                  {item.subtitle ? (
                    <span className="composer-mention-excerpt">
                      {item.subtitle}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
