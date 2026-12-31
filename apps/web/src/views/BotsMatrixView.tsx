import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Bot, MessageSquare, Plus, Send, ShieldCheck, X } from 'lucide-react';
import {
  BOT_PLUGIN_CATALOG,
  createBot,
  createBotThread,
  listBotBindings,
  listBotThreadMessages,
  listBotThreads,
  listBots,
  postBotThreadMessage,
  upsertBotBinding,
  type BotBindingRole,
  type BotCapabilityBinding,
  type BotSummary,
  type BotThreadMessage,
  type BotThreadSummary,
} from '../api/bots';
import { humanizeApiError } from '../api/client';
import { useAppState } from '../state/app-store';
import './bots-matrix-view.css';

type RightTab = 'permissions' | 'threads';

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function extractMentions(content: string): string[] {
  const matches = content.match(/@([a-zA-Z0-9_-]+)/g) ?? [];
  return Array.from(new Set(matches.map((m) => m.slice(1))));
}

function formatMessageTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function BotsMatrixView() {
  const { activeSpaceId, spaces } = useAppState();
  const activeSpaceName = useMemo(
    () => spaces.find((s) => s.id === activeSpaceId)?.name ?? '当前空间',
    [activeSpaceId, spaces],
  );

  const [bots, setBots] = useState<readonly BotSummary[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [bindings, setBindings] = useState<readonly BotCapabilityBinding[]>([]);
  const [threads, setThreads] = useState<readonly BotThreadSummary[]>([]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly BotThreadMessage[]>([]);

  const [activeTab, setActiveTab] = useState<RightTab>('permissions');
  const [phase, setPhase] = useState<'idle' | 'loading' | 'saving'>('idle');
  const loading = phase === 'loading';
  const saving = phase === 'saving';
  const [error, setError] = useState<string | null>(null);

  // Create Bot inline form
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [botName, setBotName] = useState('');
  const [botHandle, setBotHandle] = useState('');
  const [botModel, setBotModel] = useState('');

  // Thread composer
  const [newThreadTitle, setNewThreadTitle] = useState('');
  const [composerText, setComposerText] = useState('');

  const selectedBot = useMemo(
    () => bots.find((b) => b.id === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  const loadWorkspace = useCallback(async () => {
    if (!activeSpaceId) {
      setBots([]);
      setThreads([]);
      return;
    }
    setPhase('loading');
    setError(null);
    try {
      const [botList, threadList] = await Promise.all([
        listBots(activeSpaceId),
        listBotThreads(activeSpaceId),
      ]);
      setBots(botList);
      setThreads(threadList);
      setSelectedBotId((prev) =>
        prev && botList.some((b) => b.id === prev)
          ? prev
          : (botList[0]?.id ?? null),
      );
      setSelectedThreadId((prev) =>
        prev && threadList.some((t) => t.id === prev)
          ? prev
          : (threadList[0]?.id ?? null),
      );
    } catch (err) {
      setError(humanizeApiError(err));
    } finally {
      setPhase('idle');
    }
  }, [activeSpaceId]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  useEffect(() => {
    if (!activeSpaceId || !selectedBotId) {
      setBindings([]);
      return;
    }
    let cancelled = false;
    void listBotBindings(activeSpaceId, selectedBotId)
      .then((res) => {
        if (!cancelled) setBindings(res);
      })
      .catch((err) => {
        if (!cancelled) setError(humanizeApiError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [activeSpaceId, selectedBotId]);

  useEffect(() => {
    if (!activeSpaceId || !selectedThreadId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    void listBotThreadMessages(activeSpaceId, selectedThreadId)
      .then((res) => {
        if (!cancelled) setMessages(res);
      })
      .catch((err) => {
        if (!cancelled) setError(humanizeApiError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [activeSpaceId, selectedThreadId]);

  const handleCreateBot = async () => {
    if (!activeSpaceId || !botName.trim()) return;
    const normalizedHandle = (
      botHandle.trim() ||
      botName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
    ).replace(/^-+|-+$/g, '');
    if (!normalizedHandle) return;

    setPhase('saving');
    setError(null);
    try {
      const created = await createBot(activeSpaceId, {
        display_name: botName.trim(),
        handle: normalizedHandle,
        model_hint: botModel.trim() || undefined,
      });
      setBots((prev) => [...prev, created]);
      setSelectedBotId(created.id);
      setBotName('');
      setBotHandle('');
      setBotModel('');
      setShowCreateForm(false);
    } catch (err) {
      setError(humanizeApiError(err));
    } finally {
      setPhase('idle');
    }
  };

  const handleCreateBotKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleCreateBot();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setShowCreateForm(false);
    }
  };

  const handleUpsertBinding = async (
    pluginId: string,
    patch: { enabled: boolean; role: BotBindingRole; require_hitl: boolean },
  ) => {
    if (!activeSpaceId || !selectedBotId) return;
    setPhase('saving');
    setError(null);
    try {
      const updated = await upsertBotBinding(activeSpaceId, selectedBotId, {
        plugin_id: pluginId,
        role: patch.role,
        require_hitl: patch.require_hitl,
        enabled: patch.enabled,
      });
      setBindings((prev) => {
        const exists = prev.some((b) => b.plugin_id === updated.plugin_id);
        return exists
          ? prev.map((b) => (b.plugin_id === updated.plugin_id ? updated : b))
          : [...prev, updated];
      });
    } catch (err) {
      setError(humanizeApiError(err));
    } finally {
      setPhase('idle');
    }
  };

  const handleCreateThread = async () => {
    if (!activeSpaceId || !newThreadTitle.trim()) return;
    setPhase('saving');
    setError(null);
    try {
      const created = await createBotThread(activeSpaceId, {
        title: newThreadTitle.trim(),
        participant_bot_ids: bots.map((b) => b.id),
      });
      setThreads((prev) => [created, ...prev]);
      setSelectedThreadId(created.id);
      setNewThreadTitle('');
    } catch (err) {
      setError(humanizeApiError(err));
    } finally {
      setPhase('idle');
    }
  };

  const handleThreadTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleCreateThread();
    }
  };

  const handleSendMessage = async () => {
    if (!activeSpaceId || !selectedThreadId || !composerText.trim()) return;
    const content = composerText.trim();
    setPhase('saving');
    setError(null);
    try {
      const appended = await postBotThreadMessage(
        activeSpaceId,
        selectedThreadId,
        {
          content,
          mentions: extractMentions(content),
        },
      );
      setMessages((prev) => [...prev, ...appended]);
      setComposerText('');
    } catch (err) {
      setError(humanizeApiError(err));
    } finally {
      setPhase('idle');
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleSendMessage();
    }
  };

  const insertMention = (handle: string) => {
    setComposerText((prev) => {
      const prefix = prev.trim().length > 0 && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${handle} `;
    });
  };

  if (!activeSpaceId) {
    return (
      <div className="bots-view-empty">
        请先选择工作空间，再配置 Named Bots 与插件权限矩阵。
      </div>
    );
  }

  return (
    <div className="bots-view">
      {/* Left Pane: Named Bots List + Inline Create Form */}
      <aside className="bots-sidebar" aria-label="空间 Bot 列表">
        <div className="bots-sidebar-header">
          <div className="bots-sidebar-title-group">
            <h1 className="bots-sidebar-title">多 Bot 协作</h1>
            <span className="bots-sidebar-count tabular-nums">
              {activeSpaceName} · {bots.length}
            </span>
          </div>
          <button
            type="button"
            className="bots-icon-btn"
            aria-label="新建 Bot"
            aria-expanded={showCreateForm}
            onClick={() => setShowCreateForm((prev) => !prev)}
          >
            {showCreateForm ? (
              <X size={15} strokeWidth={1.75} />
            ) : (
              <Plus size={15} strokeWidth={1.75} />
            )}
          </button>
        </div>

        {showCreateForm ? (
          <div className="bots-create-card">
            <input
              type="text"
              className="bots-input"
              value={botName}
              onChange={(e) => setBotName(e.target.value)}
              onKeyDown={handleCreateBotKeyDown}
              placeholder="Bot 名称（如 架构审查员）"
              aria-label="Bot 名称"
              disabled={saving}
            />
            <input
              type="text"
              className="bots-input"
              value={botHandle}
              onChange={(e) => setBotHandle(e.target.value)}
              onKeyDown={handleCreateBotKeyDown}
              placeholder="标识 handle（如 reviewer）"
              aria-label="Bot 标识"
              disabled={saving}
            />
            <input
              type="text"
              className="bots-input"
              value={botModel}
              onChange={(e) => setBotModel(e.target.value)}
              onKeyDown={handleCreateBotKeyDown}
              placeholder="模型提示（可选）"
              aria-label="模型提示"
              disabled={saving}
            />
            <div className="bots-form-actions">
              <button
                type="button"
                className="bots-ghost-btn"
                onClick={() => setShowCreateForm(false)}
                disabled={saving}
              >
                取消
              </button>
              <button
                type="button"
                className="bots-primary-btn"
                onClick={() => void handleCreateBot()}
                disabled={saving || !botName.trim()}
              >
                {saving ? '创建中…' : '创建 Bot'}
              </button>
            </div>
          </div>
        ) : null}

        <div className="bots-list" role="listbox" aria-label="Named Bots">
          {loading && bots.length === 0 ? (
            <div className="bots-empty-note" role="status">
              正在加载 Bot 列表…
            </div>
          ) : bots.length === 0 ? (
            <div className="bots-empty-note">
              暂无 Bot，点击右上角「+」创建首个协作 Bot。
            </div>
          ) : (
            bots.map((bot) => (
              <button
                key={bot.id}
                type="button"
                role="option"
                aria-selected={bot.id === selectedBotId}
                className={`bots-list-item${bot.id === selectedBotId ? ' is-selected' : ''}`}
                onClick={() => setSelectedBotId(bot.id)}
              >
                <span className="bots-avatar" aria-hidden="true">
                  <Bot size={15} strokeWidth={1.75} />
                </span>
                <span className="bots-item-body">
                  <span className="bots-item-name">{bot.display_name}</span>
                  <span className="bots-item-handle">@{bot.handle}</span>
                </span>
              </button>
            ))
          )}
        </div>
      </aside>

      {/* Right Pane: Plugin Permission Matrix & Group Thread Composer */}
      <main className="bots-main">
        <header className="bots-main-header">
          <div className="bots-tabs" role="tablist" aria-label="Bot 工作区视图">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'permissions'}
              className={`bots-tab${activeTab === 'permissions' ? ' is-active' : ''}`}
              onClick={() => setActiveTab('permissions')}
            >
              插件权限矩阵
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'threads'}
              className={`bots-tab${activeTab === 'threads' ? ' is-active' : ''}`}
              onClick={() => setActiveTab('threads')}
            >
              群聊协作
            </button>
          </div>

          {selectedBot && activeTab === 'permissions' ? (
            <span className="bots-active-summary">
              {selectedBot.display_name} (@{selectedBot.handle})
            </span>
          ) : null}
        </header>

        {error ? (
          <div className="bots-error-banner" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="bots-icon-btn"
              aria-label="关闭错误提示"
              onClick={() => setError(null)}
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {activeTab === 'permissions' ? (
          !selectedBot ? (
            <div className="bots-view-empty">
              请在左侧选择或创建一个 Named Bot 以配置插件权限绑定。
            </div>
          ) : (
            <div className="bots-matrix-wrap">
              <div className="bots-matrix-list">
                {BOT_PLUGIN_CATALOG.map((plugin) => {
                  const current = bindings.find(
                    (b) => b.plugin_id === plugin.id,
                  );
                  const enabled = current?.enabled ?? false;
                  const role: BotBindingRole = current?.role ?? 'read';
                  const requireHitl = current?.require_hitl ?? true;

                  return (
                    <div key={plugin.id} className="bots-matrix-row">
                      <div className="bots-matrix-plugin">
                        <span className="bots-matrix-plugin-name">
                          {plugin.label}
                        </span>
                        <span className="bots-matrix-plugin-id">
                          {plugin.id}
                        </span>
                      </div>

                      <div className="bots-matrix-controls">
                        <select
                          className="bots-select"
                          value={role}
                          disabled={saving || !enabled}
                          aria-label={`${plugin.label} 权限级别`}
                          onChange={(e) =>
                            void handleUpsertBinding(plugin.id, {
                              enabled,
                              role: e.target.value as BotBindingRole,
                              require_hitl: requireHitl,
                            })
                          }
                        >
                          <option value="read">只读 (read)</option>
                          <option value="write">读写 (write)</option>
                          <option value="admin">管理 (admin)</option>
                        </select>

                        <button
                          type="button"
                          role="switch"
                          aria-checked={requireHitl}
                          className={`bots-pill-toggle${requireHitl ? ' is-on' : ''}`}
                          disabled={saving || !enabled}
                          onClick={() =>
                            void handleUpsertBinding(plugin.id, {
                              enabled,
                              role,
                              require_hitl: !requireHitl,
                            })
                          }
                        >
                          <ShieldCheck size={13} strokeWidth={1.75} />
                          <span>审批 HITL</span>
                        </button>

                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          className={`bots-pill-toggle${enabled ? ' is-enabled' : ''}`}
                          disabled={saving}
                          onClick={() =>
                            void handleUpsertBinding(plugin.id, {
                              enabled: !enabled,
                              role,
                              require_hitl: requireHitl,
                            })
                          }
                        >
                          {enabled ? '已授权' : '未授权'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )
        ) : (
          <div className="bots-threads-pane">
            <div className="bots-thread-bar">
              <div className="bots-thread-chips">
                {threads.map((thread) => (
                  <button
                    key={thread.id}
                    type="button"
                    className={`bots-thread-chip${thread.id === selectedThreadId ? ' is-active' : ''}`}
                    onClick={() => setSelectedThreadId(thread.id)}
                  >
                    <MessageSquare size={13} strokeWidth={1.75} />
                    <span>{thread.title}</span>
                  </button>
                ))}
              </div>
              <div className="bots-thread-new">
                <input
                  type="text"
                  className="bots-input"
                  value={newThreadTitle}
                  onChange={(e) => setNewThreadTitle(e.target.value)}
                  onKeyDown={handleThreadTitleKeyDown}
                  placeholder="新群聊主题，回车创建…"
                  aria-label="新群聊主题"
                  disabled={saving}
                />
              </div>
            </div>

            <div className="bots-messages-scroll">
              {!selectedThreadId ? (
                <div className="bots-empty-note">
                  请选择或创建一个群聊主题，使用 @mention 或 @all 触发多 Bot 并发协作。
                </div>
              ) : messages.length === 0 ? (
                <div className="bots-empty-note">
                  暂无消息，输入 @all 或指定 @bot 发起协作讨论。
                </div>
              ) : (
                messages.map((msg) => (
                  <article
                    key={msg.id}
                    className={`bots-message${msg.sender_kind === 'user' ? ' is-user' : ''}`}
                  >
                    <div className="bots-message-head">
                      <span className="bots-message-sender">
                        {msg.sender_name}
                      </span>
                      <span className="bots-message-time tabular-nums">
                        {formatMessageTime(msg.created_at)}
                      </span>
                    </div>
                    <p className="bots-message-body selectable">{msg.content}</p>
                  </article>
                ))
              )}
            </div>

            <div className="bots-composer">
              <div className="bots-mention-bar">
                <button
                  type="button"
                  className="bots-mention-chip"
                  onClick={() => insertMention('all')}
                >
                  @all
                </button>
                {bots.map((bot) => (
                  <button
                    key={bot.id}
                    type="button"
                    className="bots-mention-chip"
                    onClick={() => insertMention(bot.handle)}
                  >
                    @{bot.handle}
                  </button>
                ))}
              </div>
              <div className="bots-composer-row">
                <textarea
                  className="bots-textarea"
                  value={composerText}
                  onChange={(e) => setComposerText(e.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  placeholder="输入消息，支持 @mention 与 @all（Enter 发送，Shift+Enter 换行）…"
                  aria-label="群聊消息输入框"
                  disabled={!selectedThreadId || saving}
                />
                <button
                  type="button"
                  className="bots-send-btn"
                  aria-label="发送群聊消息"
                  disabled={!selectedThreadId || saving || !composerText.trim()}
                  onClick={() => void handleSendMessage()}
                >
                  <Send size={15} strokeWidth={1.75} />
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
