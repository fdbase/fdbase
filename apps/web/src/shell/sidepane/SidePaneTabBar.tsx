import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import {
  Maximize2,
  Minimize2,
  PanelRightClose,
  Pin,
  PinOff,
  Plus,
  X,
} from 'lucide-react';
import { ActionTooltip } from '../../primitives';
import { SidePaneOverviewPopover } from './SidePaneOverviewPopover';
import { useSidePane } from './sidePaneStore';
import { SidePaneTabIcon } from './SidePaneTabIcon';
import type { SidePaneTab } from './sidePaneTypes';

interface ContextMenuState {
  readonly tabId: string;
  readonly x: number;
  readonly y: number;
}

export function SidePaneTabBar() {
  const {
    state,
    visibleTabs,
    activeTab,
    activateTab,
    openNewTab,
    closeSidePaneTab,
    closeOtherTabs,
    closeAllTabs,
    reopenClosedTab,
    togglePinTab,
    toggleFullscreen,
    collapseSidePane,
  } = useSidePane();

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [overflowState, setOverflowState] = useState<
    'none' | 'left' | 'right' | 'both'
  >('none');

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);

  const showOverviewTrigger =
    visibleTabs.length >= 2 || state.recentClosed.length > 0;

  const updateScrollOverflow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setOverflowState(
      left && right ? 'both' : left ? 'left' : right ? 'right' : 'none',
    );
  }, []);

  useEffect(() => {
    updateScrollOverflow();
  }, [updateScrollOverflow, visibleTabs.length, state.width, state.fullscreen]);

  useEffect(() => {
    if (!contextMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (
        contextMenuRef.current &&
        event.target instanceof Node &&
        contextMenuRef.current.contains(event.target)
      ) {
        return;
      }
      setContextMenu(null);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') setContextMenu(null);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [contextMenu]);

  const handleTabAuxClick = (
    event: MouseEvent<HTMLDivElement>,
    tab: SidePaneTab,
  ) => {
    if (event.button === 1) {
      event.preventDefault();
      closeSidePaneTab(tab.id);
    }
  };

  const handleTabContextMenu = (
    event: MouseEvent<HTMLDivElement>,
    tab: SidePaneTab,
  ) => {
    event.preventDefault();
    setContextMenu({
      tabId: tab.id,
      x: Math.min(event.clientX, window.innerWidth - 188),
      y: Math.min(event.clientY, window.innerHeight - 180),
    });
  };

  const contextTab = contextMenu
    ? (visibleTabs.find((t) => t.id === contextMenu.tabId) ?? null)
    : null;

  const overflowClass =
    overflowState === 'both'
      ? ' has-overflow-left has-overflow-right'
      : overflowState === 'left'
        ? ' has-overflow-left'
        : overflowState === 'right'
          ? ' has-overflow-right'
          : '';

  return (
    <header className="side-pane-tabbar" aria-label="副屏标签栏">
      <div className="side-pane-tabbar-left">
        {showOverviewTrigger ? (
          <SidePaneOverviewPopover
            visibleTabs={visibleTabs}
            activeTabId={activeTab?.id ?? null}
            recentClosed={state.recentClosed}
            onActivateTab={activateTab}
            onCloseTab={closeSidePaneTab}
            onReopenClosed={(id) => reopenClosedTab(id)}
          />
        ) : null}

        <div
          ref={scrollRef}
          className={`side-pane-tabs-scroll${overflowClass}`}
          role="tablist"
          aria-label="副屏打开标签"
          onScroll={updateScrollOverflow}
        >
          {visibleTabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                className={`side-pane-tab${isActive ? ' is-active' : ''}`}
                role="presentation"
                data-sidepane-tab={tab.id}
                onAuxClick={(e) => handleTabAuxClick(e, tab)}
                onContextMenu={(e) => handleTabContextMenu(e, tab)}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="side-pane-tab-trigger"
                  title={tab.title}
                  onClick={() => activateTab(tab.id)}
                >
                  <span className="side-pane-tab-icon">
                    <SidePaneTabIcon kind={tab.kind} size={13} />
                  </span>
                  <span className="side-pane-tab-title">{tab.title}</span>
                  {tab.pinned ? (
                    <span className="side-pane-tab-pin" aria-label="已固定">
                      <Pin size={10} strokeWidth={1.85} aria-hidden="true" />
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="side-pane-tab-close"
                  aria-label={`关闭标签 ${tab.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeSidePaneTab(tab.id);
                  }}
                >
                  <X size={12} strokeWidth={1.85} />
                </button>
              </div>
            );
          })}
        </div>

        <ActionTooltip label="新建标签页" side="bottom">
          <button
            type="button"
            className="side-pane-bar-btn"
            aria-label="新建副屏标签页"
            data-testid="sidepane-new-tab-btn"
            onClick={openNewTab}
          >
            <Plus size={14} strokeWidth={1.85} />
          </button>
        </ActionTooltip>
      </div>

      <div className="side-pane-tabbar-right">
        <ActionTooltip
          label={state.fullscreen ? '还原双屏' : '全屏展开副屏'}
          side="bottom"
        >
          <button
            type="button"
            className={`side-pane-bar-btn${state.fullscreen ? ' is-active' : ''}`}
            aria-label={state.fullscreen ? '还原双屏' : '全屏展开副屏'}
            aria-pressed={state.fullscreen}
            data-testid="sidepane-fullscreen-btn"
            onClick={toggleFullscreen}
          >
            {state.fullscreen ? (
              <Minimize2 size={14} strokeWidth={1.75} />
            ) : (
              <Maximize2 size={14} strokeWidth={1.75} />
            )}
          </button>
        </ActionTooltip>

        <ActionTooltip label="收起副屏 (⌘J)" side="bottom">
          <button
            type="button"
            className="side-pane-bar-btn"
            aria-label="收起副屏"
            data-testid="sidepane-collapse-btn"
            onClick={collapseSidePane}
          >
            <PanelRightClose size={14} strokeWidth={1.75} />
          </button>
        </ActionTooltip>
      </div>

      {contextMenu && contextTab ? (
        <div
          ref={contextMenuRef}
          className="side-pane-context-menu"
          role="menu"
          aria-label="标签操作菜单"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
        >
          <button
            type="button"
            role="menuitem"
            className="side-pane-menu-item"
            onClick={() => {
              togglePinTab(contextTab.id);
              setContextMenu(null);
            }}
          >
            {contextTab.pinned ? (
              <PinOff size={13} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Pin size={13} strokeWidth={1.75} aria-hidden="true" />
            )}
            <span>{contextTab.pinned ? '取消固定' : '固定标签'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="side-pane-menu-item"
            onClick={() => {
              closeSidePaneTab(contextTab.id);
              setContextMenu(null);
            }}
          >
            <X size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>关闭当前</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="side-pane-menu-item"
            disabled={visibleTabs.length <= 1}
            onClick={() => {
              closeOtherTabs(contextTab.id);
              setContextMenu(null);
            }}
          >
            <span>关闭其他</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="side-pane-menu-item is-danger"
            onClick={() => {
              closeAllTabs();
              setContextMenu(null);
            }}
          >
            <span>关闭全部</span>
          </button>
        </div>
      ) : null}
    </header>
  );
}
