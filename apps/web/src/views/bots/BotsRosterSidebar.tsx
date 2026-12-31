import { useMemo, useState, type KeyboardEvent } from 'react';
import { Bot, Clock, Folder, Laptop, MessageSquarePlus, Plus, Search, X } from 'lucide-react';
import { formatHarnessEngineLabel, type BotSummary, type BotThreadSummary } from '../../api/bots';
import { CodyncAvatar } from '../../components/codync-avatar';
import {
  formatMessageTime,
  isImeComposing,
} from '../../hooks/botsWorkbenchHelpers';
import type { ActiveWorkbenchTarget } from '../../hooks/useBotsWorkbench';
import type { BotAttentionDot } from '../../hooks/useBotsRealtime';
import { ActionTooltip } from '../../primitives';

export interface BotsRosterSidebarProps {
  readonly spaceName: string;
  readonly desktop: boolean;
  readonly bots: readonly BotSummary[];
  readonly threads: readonly BotThreadSummary[];
  readonly onDutyBotIds?: ReadonlySet<string>;
  readonly dotByBotId?: Readonly<Record<string, BotAttentionDot>>;
  readonly dotByThreadId?: Readonly<Record<string, BotAttentionDot>>;
  readonly activeTarget: ActiveWorkbenchTarget;
  readonly searchQuery: string;
  readonly loading: boolean;
  readonly onSearchChange: (value: string) => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onSelectBot: (botId: string) => void;
  readonly onOpenCreateBot: () => void;
  readonly onOpenCreateRoom: () => void;
}

function renderAttentionDot(dot: BotAttentionDot | undefined) {
  if (!dot) return null;
  if (dot === 'pending_approval') {
    return (
      <span
        className="notification-dot needs-you"
        title="等待审批"
        aria-label="等待审批"
      />
    );
  }
  if (dot === 'failed') {
    return (
      <span
        className="notification-dot failed"
        title="执行失败"
        aria-label="执行失败"
      />
    );
  }
  return (
    <span
      className="notification-dot unread"
      title="有未读动态"
      aria-label="有未读动态"
    />
  );
}

export function BotsRosterSidebar({
  spaceName,
  desktop,
  bots,
  threads,
  onDutyBotIds,
  dotByBotId,
  dotByThreadId,
  activeTarget,
  searchQuery,
  loading,
  onSearchChange,
  onSelectThread,
  onSelectBot,
  onOpenCreateBot,
  onOpenCreateRoom,
}: BotsRosterSidebarProps) {
  const [searchMode, setSearchMode] = useState<'closed' | 'open'>('closed');

  const botById = useMemo(
    () => new Map(bots.map((bot) => [bot.id, bot])),
    [bots],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredThreads = useMemo(() => {
    if (!normalizedQuery) return threads;
    return threads.filter(
      (t) =>
        t.title.toLowerCase().includes(normalizedQuery) ||
        (t.last_message_preview?.toLowerCase().includes(normalizedQuery) ??
          false),
    );
  }, [threads, normalizedQuery]);

  const filteredBots = useMemo(() => {
    if (!normalizedQuery) return bots;
    return bots.filter(
      (b) =>
        b.display_name.toLowerCase().includes(normalizedQuery) ||
        b.handle.toLowerCase().includes(normalizedQuery) ||
        (b.description?.toLowerCase().includes(normalizedQuery) ?? false) ||
        (b.model_hint?.toLowerCase().includes(normalizedQuery) ?? false),
    );
  }, [bots, normalizedQuery]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onSearchChange('');
      setSearchMode('closed');
    }
  };

  return (
    <aside className="bots-sidebar" aria-label="AI 同事与协作群名册">
      <div className="bots-sidebar-header">
        <div className="bots-sidebar-title-row">
          <Bot
            size={16}
            strokeWidth={1.75}
            className="bots-sidebar-title-icon"
            aria-hidden="true"
          />
          <h1 className="bots-sidebar-title">AI 同事</h1>
        </div>

        <div className="bots-sidebar-actions">
          <ActionTooltip label="搜索同事或房间" side="bottom">
            <button
              type="button"
              className={`bots-circle-btn${searchMode === 'open' ? ' is-active' : ''}`}
              aria-label="搜索同事或房间"
              aria-pressed={searchMode === 'open'}
              onClick={() => {
                setSearchMode((prev) => {
                  if (prev === 'open') {
                    onSearchChange('');
                    return 'closed';
                  }
                  return 'open';
                });
              }}
            >
              {searchMode === 'open' ? (
                <X size={14} strokeWidth={1.75} />
              ) : (
                <Search size={14} strokeWidth={1.75} />
              )}
            </button>
          </ActionTooltip>

          <ActionTooltip label="新建同事" side="bottom">
            <button
              type="button"
              className="bots-circle-btn"
              aria-label="新建同事"
              onClick={onOpenCreateBot}
            >
              <Plus size={14} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        </div>
      </div>

      {searchMode === 'open' ? (
        <div className="bots-search-wrap">
          <input
            type="search"
            className="bots-input"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="搜索房间、同事名称或 @标识…"
            aria-label="搜索同事或房间"
            autoFocus
          />
        </div>
      ) : null}

      <div className="bots-roster-scroll">
        {/* Upper Section: Collaboration Rooms / Threads */}
        <section className="bots-roster-section" aria-label="协作房间">
          <div className="bots-section-header">
            <span className="bots-section-title">协作房间</span>
            <ActionTooltip label="新建协作房间" side="right">
              <button
                type="button"
                className="bots-section-icon-btn"
                aria-label="新建协作房间"
                onClick={onOpenCreateRoom}
              >
                <MessageSquarePlus size={13} strokeWidth={1.75} />
              </button>
            </ActionTooltip>
          </div>

          {loading && threads.length === 0 ? (
            <div className="bots-empty-inline" role="status">
              正在加载协作房间…
            </div>
          ) : filteredThreads.length === 0 ? (
            <button
              type="button"
              className="bots-empty-cta"
              onClick={onOpenCreateRoom}
            >
              {threads.length === 0 ? '新建首个协作房间' : '没有匹配的协作房间'}
            </button>
          ) : (
            <div className="bots-roster-list" role="listbox" aria-label="协作房间列表">
              {filteredThreads.map((thread) => {
                const selected =
                  activeTarget?.kind === 'thread' &&
                  activeTarget.threadId === thread.id;
                const participants = thread.participant_bot_ids
                  .map((id) => botById.get(id))
                  .filter((b): b is BotSummary => Boolean(b));
                const previewTime = formatMessageTime(
                  thread.updated_at ?? thread.created_at,
                );

                return (
                  <button
                    key={thread.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`bots-list-item${selected ? ' is-selected' : ''}`}
                    onClick={() => onSelectThread(thread.id)}
                  >
                    <CodyncAvatar
                      seed={thread.title || thread.id}
                      size="md"
                      variant="room"
                    />
                    <span className="bots-item-body">
                      <span className="bots-item-top-row">
                        <span className="bots-item-name truncate">
                          {thread.title}
                        </span>
                        {previewTime ? (
                          <span className="bots-item-time tabular-nums">
                            {previewTime}
                          </span>
                        ) : null}
                      </span>
                      <span className="bots-item-sub-row">
                        <span className="bots-item-preview truncate">
                          {thread.last_message_preview ||
                            (participants.length > 0
                              ? participants
                                  .slice(0, 3)
                                  .map((p) => `@${p.handle}`)
                                  .join(' ')
                              : '点击进入协作对话')}
                        </span>
                        {participants.length > 0 ? (
                          <span
                            className="bots-mini-avatars"
                            aria-hidden="true"
                          >
                            {participants.slice(0, 3).map((p) => (
                              <CodyncAvatar
                                key={p.id}
                                seed={p.handle || p.id}
                                size="xs"
                                variant="bot"
                              />
                            ))}
                          </span>
                        ) : null}
                      </span>
                    </span>
                    {renderAttentionDot(dotByThreadId?.[thread.id])}
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Lower Section: Named AI Colleagues (Bots) */}
        <section className="bots-roster-section" aria-label="AI 同事名册">
          <div className="bots-section-header">
            <span className="bots-group-label">
              {desktop ? (
                <Laptop size={12} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Folder size={12} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span className="truncate">{spaceName} · AI 同事</span>
            </span>
          </div>

          {loading && bots.length === 0 ? (
            <div className="bots-empty-inline" role="status">
              正在加载 AI 同事…
            </div>
          ) : filteredBots.length === 0 ? (
            <button
              type="button"
              className="bots-empty-cta"
              onClick={onOpenCreateBot}
            >
              {bots.length === 0
                ? '点击创建首位 AI 同事'
                : '没有匹配的 AI 同事'}
            </button>
          ) : (
            <div className="bots-roster-list" role="listbox" aria-label="AI 同事列表">
              {filteredBots.map((bot) => {
                const isDirectSelected =
                  activeTarget?.kind === 'bot' && activeTarget.botId === bot.id;
                return (
                  <button
                    key={bot.id}
                    type="button"
                    role="option"
                    aria-selected={isDirectSelected}
                    className={`bots-list-item${isDirectSelected ? ' is-selected' : ''}`}
                    onClick={() => onSelectBot(bot.id)}
                  >
                    <CodyncAvatar
                      seed={bot.handle || bot.id}
                      size="md"
                      variant="bot"
                    />
                    <span className="bots-item-body">
                      <span className="bots-item-name truncate">
                        {bot.display_name}
                      </span>
                      <span className="bots-item-sub-row">
                        <span className="bots-item-handle truncate">
                          @{bot.handle}
                          {bot.model_hint ? ` · ${formatHarnessEngineLabel(bot.model_hint)}` : ''}
                        </span>
                        {onDutyBotIds?.has(bot.id) ? (
                          <span className="bots-on-duty-label">
                            <Clock size={11} strokeWidth={1.75} aria-hidden="true" />
                            <span>值班中</span>
                          </span>
                        ) : null}
                      </span>
                    </span>
                    {dotByBotId?.[bot.id]
                      ? renderAttentionDot(dotByBotId[bot.id])
                      : !bot.enabled ? (
                          <span
                            className="bots-status-dot is-paused"
                            title="已暂停"
                            aria-label="已暂停"
                          />
                        ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}
