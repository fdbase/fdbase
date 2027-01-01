import { useMemo, useState, type KeyboardEvent } from 'react';
import { ChevronDown, Pin, RotateCcw, Search, X } from 'lucide-react';
import { isImeComposingKeyEvent } from '../../lib/ime';
import { ActionTooltip, Popover } from '../../primitives';
import { SidePaneTabIcon } from './SidePaneTabIcon';
import type { ClosedSidePaneTab, SidePaneTab } from './sidePaneTypes';

export interface SidePaneOverviewPopoverProps {
  readonly visibleTabs: readonly SidePaneTab[];
  readonly activeTabId: string | null;
  readonly recentClosed: readonly ClosedSidePaneTab[];
  readonly onActivateTab: (tabId: string) => void;
  readonly onCloseTab: (tabId: string) => void;
  readonly onReopenClosed: (tabId: string) => void;
}

export function SidePaneOverviewPopover({
  visibleTabs,
  activeTabId,
  recentClosed,
  onActivateTab,
  onCloseTab,
  onReopenClosed,
}: SidePaneOverviewPopoverProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const normalizedQuery = query.trim().toLowerCase();

  const filteredOpenTabs = useMemo(() => {
    if (!normalizedQuery) return visibleTabs;
    return visibleTabs.filter(
      (tab) =>
        tab.title.toLowerCase().includes(normalizedQuery) ||
        tab.uri.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, visibleTabs]);

  const filteredClosedTabs = useMemo(() => {
    if (!normalizedQuery) return recentClosed;
    return recentClosed.filter(
      (entry) =>
        entry.tab.title.toLowerCase().includes(normalizedQuery) ||
        entry.tab.uri.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, recentClosed]);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (filteredOpenTabs.length > 0) {
        onActivateTab(filteredOpenTabs[0].id);
        setOpen(false);
      } else if (filteredClosedTabs.length > 0) {
        onReopenClosed(filteredClosedTabs[0].tab.id);
        setOpen(false);
      }
    }
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <ActionTooltip label="标签总览与最近关闭" side="bottom">
        <Popover.Trigger
          className={`side-pane-bar-btn${open ? ' is-active' : ''}`}
          aria-label="标签总览与最近关闭"
          data-testid="sidepane-overview-trigger"
        >
          <ChevronDown size={14} strokeWidth={1.85} />
        </Popover.Trigger>
      </ActionTooltip>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={6}>
          <Popover.Popup
            className="side-pane-overview-popover"
            aria-label="标签总览"
          >
            <div className="side-pane-overview-search">
              <Search
                size={13}
                strokeWidth={1.75}
                className="side-pane-search-icon"
                aria-hidden="true"
              />
              <input
                type="text"
                className="side-pane-overview-input"
                placeholder="筛选打开或最近关闭的标签…"
                aria-label="筛选标签"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleKeyDown}
              />
            </div>

            <div className="side-pane-overview-scroll">
              <div className="side-pane-overview-section">
                <span className="side-pane-overview-label tabular-nums">
                  已打开 ({filteredOpenTabs.length})
                </span>
                {filteredOpenTabs.length === 0 ? (
                  <div className="side-pane-overview-empty">
                    无匹配的打开标签
                  </div>
                ) : (
                  filteredOpenTabs.map((tab) => {
                    const isCurrent = tab.id === activeTabId;
                    return (
                      <div
                        key={tab.id}
                        className={`side-pane-overview-row${isCurrent ? ' is-active' : ''}`}
                      >
                        <button
                          type="button"
                          className="side-pane-overview-row-main"
                          onClick={() => {
                            onActivateTab(tab.id);
                            setOpen(false);
                          }}
                        >
                          <SidePaneTabIcon kind={tab.kind} size={13} />
                          <span className="truncate">{tab.title}</span>
                          {tab.pinned ? (
                            <Pin
                              size={11}
                              strokeWidth={1.85}
                              className="side-pane-tab-pin"
                              aria-hidden="true"
                            />
                          ) : null}
                        </button>
                        <button
                          type="button"
                          className="side-pane-bar-btn"
                          aria-label={`关闭 ${tab.title}`}
                          onClick={() => onCloseTab(tab.id)}
                        >
                          <X size={12} strokeWidth={1.85} />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              {filteredClosedTabs.length > 0 ? (
                <div className="side-pane-overview-section">
                  <span className="side-pane-overview-label tabular-nums">
                    最近关闭 ({filteredClosedTabs.length})
                  </span>
                  {filteredClosedTabs.map((entry) => (
                    <button
                      key={`${entry.tab.id}-${entry.closedAt}`}
                      type="button"
                      className="side-pane-overview-row"
                      onClick={() => {
                        onReopenClosed(entry.tab.id);
                        setOpen(false);
                      }}
                    >
                      <RotateCcw
                        size={12}
                        strokeWidth={1.75}
                        className="side-pane-tab-icon"
                        aria-hidden="true"
                      />
                      <span className="truncate">{entry.tab.title}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
