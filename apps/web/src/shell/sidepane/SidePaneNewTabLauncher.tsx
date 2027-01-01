import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { ArrowUpRight, Link2, MoreHorizontal, Search } from 'lucide-react';
import { createImeCompositionGuard } from '../../lib/ime';
import { ActionTooltip, Popover } from '../../primitives';
import {
  useAppConversations,
  useAppSession,
  useAppWorkspace,
} from '../../state/app-store';
import {
  getOverflowLauncherItems,
  getPrimaryLauncherCards,
  type SidePaneLauncherCardSpec,
} from './sidePaneLauncherCatalog';
import { isSidePaneKindAvailable } from './sidePaneRegistry';
import { useSidePane } from './sidePaneStore';
import { SidePaneTabIcon } from './SidePaneTabIcon';
import {
  useSidePaneLauncherData,
  type LauncherSearchHit,
} from './useSidePaneLauncherData';

export function SidePaneNewTabLauncher() {
  const { user } = useAppSession();
  const { plugins, isPluginEnabled } = useAppWorkspace();
  const { conversations } = useAppConversations();
  const {
    activeSpaceId,
    activeSection,
    isLocalRuntime,
    navigation,
    openSidePaneTab,
  } = useSidePane();

  const [query, setQuery] = useState('');
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [overflowOpen, setOverflowOpen] = useState(false);

  const imeGuardRef = useRef(createImeCompositionGuard());

  const availabilityCtx = useMemo(
    () => ({ plugins, isPluginEnabled, isLocalRuntime }),
    [isLocalRuntime, isPluginEnabled, plugins],
  );

  const { searchHits, installedExtensions, recommendations } =
    useSidePaneLauncherData({
      query,
      activeSpaceId,
      activeSection,
      userRole: user?.role,
      conversations,
      availabilityCtx,
    });

  useEffect(() => {
    setHighlightedIdx(0);
  }, [searchHits]);

  const primaryCards = useMemo(
    () => getPrimaryLauncherCards(availabilityCtx),
    [availabilityCtx],
  );

  const overflowItems = useMemo(
    () => getOverflowLauncherItems(availabilityCtx, installedExtensions),
    [availabilityCtx, installedExtensions],
  );

  const handleOpenHit = useCallback(
    (hit: LauncherSearchHit) => {
      if (hit.descriptor.uri.startsWith('fdb://') && hit.kind === 'plugin_view') {
        navigation.navigateFdbUri?.(hit.descriptor.uri);
        return;
      }
      openSidePaneTab(hit.descriptor);
    },
    [navigation, openSidePaneTab],
  );

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (imeGuardRef.current.shouldBlockKeyEvent(event)) return;
    if (event.key === 'ArrowDown' && searchHits.length > 0) {
      event.preventDefault();
      setHighlightedIdx((prev) => (prev + 1) % searchHits.length);
      return;
    }
    if (event.key === 'ArrowUp' && searchHits.length > 0) {
      event.preventDefault();
      setHighlightedIdx(
        (prev) => (prev - 1 + searchHits.length) % searchHits.length,
      );
      return;
    }
    if (event.key === 'Escape' && query) {
      event.preventDefault();
      setQuery('');
      return;
    }
    if (event.key === 'Enter') {
      const target = searchHits[highlightedIdx] ?? searchHits[0];
      if (target) {
        event.preventDefault();
        handleOpenHit(target);
      }
    }
  };

  const handleOpenPrimaryCard = (card: SidePaneLauncherCardSpec) => {
    if (card.id === 'chat') {
      openSidePaneTab({
        kind: 'agent_chat',
        title: '侧栏对话',
        uri: `sidepane://chat/branch-${Date.now()}`,
        scope: 'workspace',
        payload: { anchorContext: activeSection },
        replaceActiveNewTab: true,
      });
      return;
    }
    if (card.id === 'files') {
      if (isSidePaneKindAvailable('workspace_doc', availabilityCtx)) {
        openSidePaneTab({
          kind: 'workspace_doc',
          title: '工作区文档',
          uri: 'sidepane://workspace/docs-browser',
          replaceActiveNewTab: true,
        });
      } else {
        openSidePaneTab({
          kind: 'local_file',
          title: '本地文件',
          uri: 'sidepane://harness/local-files',
          replaceActiveNewTab: true,
        });
      }
      return;
    }
    if (card.id === 'diff') {
      openSidePaneTab({
        kind: 'git_diff',
        title: '变更',
        uri: 'sidepane://harness/git-diff',
        scope: 'session',
        replaceActiveNewTab: true,
      });
      return;
    }
    if (card.id === 'terminal') {
      openSidePaneTab({
        kind: 'terminal',
        title: '终端',
        uri: 'sidepane://harness/terminal',
        scope: 'workspace',
        replaceActiveNewTab: true,
      });
    }
  };

  return (
    <div className="side-pane-launcher" data-testid="sidepane-new-tab-launcher">
      <div className="side-pane-launcher-inner">
        <div>
          <div className="side-pane-search-box">
            <Search
              size={15}
              strokeWidth={1.75}
              className="side-pane-search-icon"
              aria-hidden="true"
            />
            <input
              type="text"
              className="side-pane-search-input"
              placeholder="搜索文档、表格、文件、日程或输入 URL…"
              aria-label="搜索文档、表格、文件、日程或输入 URL"
              data-testid="sidepane-launcher-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
              onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
              onKeyDown={handleSearchKeyDown}
            />
          </div>

          {query.trim() ? (
            <div
              className="side-pane-search-results"
              role="listbox"
              aria-label="搜索结果"
            >
              {searchHits.length === 0 ? (
                <div className="side-pane-overview-empty">
                  未找到匹配的文档、表格或日程
                </div>
              ) : (
                searchHits.map((hit, idx) => (
                  <button
                    key={hit.id}
                    type="button"
                    role="option"
                    aria-selected={idx === highlightedIdx}
                    className={`side-pane-search-hit${idx === highlightedIdx ? ' is-highlighted' : ''}`}
                    onMouseEnter={() => setHighlightedIdx(idx)}
                    onClick={() => handleOpenHit(hit)}
                  >
                    <span className="side-pane-tab-icon">
                      {hit.kind === 'plugin_view' ? (
                        <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
                      ) : (
                        <SidePaneTabIcon kind={hit.kind} size={14} />
                      )}
                    </span>
                    <span className="side-pane-search-hit-body">
                      <span className="side-pane-search-hit-title truncate">
                        {hit.title}
                      </span>
                      <span className="side-pane-search-hit-sub truncate">
                        {hit.subtitle}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          ) : null}
        </div>

        {primaryCards.length > 0 || overflowItems.length > 0 ? (
          <section className="side-pane-section" aria-label="打开">
            <div className="side-pane-section-head">
              <h3 className="side-pane-section-title">打开</h3>
              {overflowItems.length > 0 ? (
                <Popover.Root open={overflowOpen} onOpenChange={setOverflowOpen}>
                  <ActionTooltip label="更多已启用能力" side="bottom">
                    <Popover.Trigger
                      className={`side-pane-bar-btn${overflowOpen ? ' is-active' : ''}`}
                      aria-label="更多已启用能力"
                      data-testid="sidepane-launcher-overflow-btn"
                    >
                      <MoreHorizontal size={14} strokeWidth={1.85} />
                    </Popover.Trigger>
                  </ActionTooltip>
                  <Popover.Portal>
                    <Popover.Positioner side="bottom" align="end" sideOffset={6}>
                      <Popover.Popup
                        className="side-pane-overflow-popover"
                        aria-label="更多打开方式"
                      >
                        {overflowItems.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className="side-pane-overflow-item"
                            onClick={() => {
                              setOverflowOpen(false);
                              openSidePaneTab(item.descriptor);
                            }}
                          >
                            <span className="side-pane-tab-icon">
                              <SidePaneTabIcon kind={item.kind} size={14} />
                            </span>
                            <span className="side-pane-overflow-item-body">
                              <span className="side-pane-overflow-item-title truncate">
                                {item.label}
                              </span>
                              <span className="side-pane-overflow-item-desc truncate">
                                {item.description}
                              </span>
                            </span>
                          </button>
                        ))}
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>
              ) : null}
            </div>

            {primaryCards.length > 0 ? (
              <div className="side-pane-open-grid" data-testid="sidepane-open-grid">
                {primaryCards.map((card) => (
                  <button
                    key={card.id}
                    type="button"
                    className="side-pane-open-card"
                    data-launcher-card={card.id}
                    title={card.hint}
                    onClick={() => handleOpenPrimaryCard(card)}
                  >
                    <span className="side-pane-open-card-icon">
                      <SidePaneTabIcon kind={card.kind} size={16} />
                    </span>
                    <span className="side-pane-open-card-label">{card.label}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        {recommendations.length > 0 ? (
          <section
            className="side-pane-section"
            aria-label="推荐"
            data-testid="sidepane-recommendations"
          >
            <div className="side-pane-section-head">
              <h3 className="side-pane-section-title">推荐</h3>
            </div>
            <div className="side-pane-rec-list">
              {recommendations.map((rec) => (
                <button
                  key={rec.id}
                  type="button"
                  className="side-pane-rec-row"
                  onClick={() => openSidePaneTab(rec.descriptor)}
                >
                  <span className="side-pane-tab-icon">
                    <SidePaneTabIcon kind={rec.kind} size={14} />
                  </span>
                  <span className="side-pane-rec-body">
                    <span className="side-pane-rec-title truncate">
                      {rec.title}
                    </span>
                    <span className="side-pane-rec-meta truncate">
                      {rec.meta}
                    </span>
                  </span>
                  <ArrowUpRight
                    size={13}
                    strokeWidth={1.75}
                    className="side-pane-tab-icon"
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
