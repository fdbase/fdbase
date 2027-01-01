import { useMemo } from 'react';
import { BookOpen, MessageSquare, RefreshCw, Table2 } from 'lucide-react';
import { ActionTooltip } from '../primitives';
import type { NavDotKind, NavSection } from './NavRail';
import {
  type PrimaryWebNavKey,
  useWebNavMagneticOrder,
} from './navOrder';

export interface NavPrimaryItemsProps {
  activeSection: NavSection;
  isAgentHubActive: boolean;
  availablePrimaryKeys: readonly PrimaryWebNavKey[];
  chatDot: NavDotKind | null;
  contextResetPos: { x: number; y: number } | null;
  onSetContextResetPos: (pos: { x: number; y: number } | null) => void;
  onSelectSection: (section: NavSection) => void;
}

export function NavPrimaryItems({
  activeSection,
  isAgentHubActive,
  availablePrimaryKeys,
  chatDot,
  contextResetPos,
  onSetContextResetPos,
  onSelectSection,
}: NavPrimaryItemsProps) {
  const navDrag = useWebNavMagneticOrder(availablePrimaryKeys);
  const visiblePrimaryKeys = useMemo(
    () => navDrag.order.filter((key) => availablePrimaryKeys.includes(key)),
    [navDrag.order, availablePrimaryKeys],
  );

  return (
    <>
      {visiblePrimaryKeys.map((key, idx) => {
        const isDragging = navDrag.drag?.key === key;
        const isCancelled = Boolean(isDragging && navDrag.drag?.cancelled);
        const offsetY = navDrag.getItemOffsetY(key, idx);
        const offsetX = isDragging
          ? Math.max(-14, Math.min(14, Math.round((navDrag.drag?.dx ?? 0) * 0.14)))
          : 0;
        const itemStyle =
          offsetY !== 0 || offsetX !== 0 || isDragging
            ? {
                transform: `translate3d(${offsetX}px, ${offsetY}px, 0)${isDragging ? ' scale(1.05)' : ''}`,
              }
            : undefined;

        const meta =
          key === 'chat'
            ? {
                label: 'AI 中枢',
                active: isAgentHubActive,
                icon: <MessageSquare size={19} strokeWidth={1.75} />,
                dot: chatDot,
              }
            : key === 'kb'
              ? {
                  label: '知识工作区',
                  active: activeSection === 'kb',
                  icon: <BookOpen size={19} strokeWidth={1.75} />,
                  dot: null,
                }
              : {
                  label: '多维表格',
                  active: activeSection === 'tables',
                  icon: <Table2 size={19} strokeWidth={1.75} />,
                  dot: null,
                };

        return (
          <ActionTooltip key={key} label={navDrag.drag ? '' : meta.label}>
            <button
              type="button"
              className={`nav-rail-btn${meta.active ? ' is-active' : ''}${isDragging ? ' is-dragging' : ''}${isCancelled ? ' is-drag-cancelled' : ''}${navDrag.drag && !isDragging ? ' is-magnetic-sibling' : ''}`}
              style={itemStyle}
              {...navDrag.bindItemPointer(key)}
              onContextMenu={(event) => {
                if (!navDrag.isCustomOrder) return;
                event.preventDefault();
                onSetContextResetPos({ x: event.clientX, y: event.clientY });
              }}
              onClick={() => {
                if (navDrag.shouldSuppressClick()) return;
                onSelectSection(key);
              }}
              aria-label={meta.label}
              aria-current={meta.active ? 'page' : undefined}
            >
              {meta.icon}
              {meta.dot ? (
                <span className="nav-rail-dot" aria-hidden="true">
                  <span className={`notification-dot ${meta.dot}`} />
                </span>
              ) : null}
            </button>
          </ActionTooltip>
        );
      })}

      {contextResetPos && navDrag.isCustomOrder ? (
        <div
          className="nav-rail-context-menu"
          style={{ top: contextResetPos.y, left: contextResetPos.x }}
          role="menu"
        >
          <button
            type="button"
            className="nav-more-item"
            role="menuitem"
            onClick={() => {
              navDrag.resetOrder();
              onSetContextResetPos(null);
            }}
          >
            <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="nav-more-item-label">恢复默认顺序</span>
          </button>
        </div>
      ) : null}
    </>
  );
}
