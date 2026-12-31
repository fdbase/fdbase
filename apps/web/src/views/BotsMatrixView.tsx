import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import {
  ArrowUp,
  Bot,
  Folder,
  Laptop,
  MessageSquare,
  Plus,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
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
  type BotPluginTarget,
  type BotSummary,
  type BotThreadMessage,
  type BotThreadSummary,
} from '../api/bots';
import { humanizeApiError } from '../api/client';
import { isDesktopRuntime } from '../api/desktopBridge';
import { CodyncAvatar } from '../components/codync-avatar';
import { Select } from '../primitives';
import { useAppState } from '../state/app-store';
import {
  loadEnabledLocalHarnesses,
  subscribeLocalHarnessPrefsChanged,
  type EnabledLocalHarness,
} from './chat-local-harness';
import './bots-matrix-view.css';

type RightTab = 'permissions' | 'threads';
type SidebarPanel = 'list' | 'search' | 'create';

const PLUGIN_COPY: Record<
  BotPluginTarget,
  { readonly label: string; readonly summary: string }
> = {
  'core.kb': { label: '知识库', summary: '阅读、检索并引用空间文档' },
  'core.tables': { label: '数据表', summary: '查询与更新结构化业务数据' },
  'core.projects': { label: '项目管理', summary: '跟进任务状态与里程碑' },
  'core.gitkb': { label: 'Git 知识库', summary: '同步并检视代码仓文档' },
  mcp: { label: '外部工具连接', summary: '调用已授权的外部服务工具' },
  skill: { label: '空间技能', summary: '按空间技能指令执行专项任务' },
  sidecar: { label: '扩展服务', summary: '访问工作区已启用的扩展能力' },
  wasm: { label: '沙箱工具', summary: '在隔离沙箱中运行轻量计算工具' },
};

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
  const desktop = isDesktopRuntime();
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
  const [sidebarPanel, setSidebarPanel] = useState<SidebarPanel>('list');
  const [searchQuery, setSearchQuery] = useState('');
  const [phase, setPhase] = useState<'idle' | 'loading' | 'saving'>('idle');
  const loading = phase === 'loading';
  const saving = phase === 'saving';
  const [error, setError] = useState<string | null>(null);

  // Create Bot inline form
  const [botName, setBotName] = useState('');
  const [botHandle, setBotHandle] = useState('');
  const [botModel, setBotModel] = useState('');
  const [localHarnesses, setLocalHarnesses] = useState<
    readonly EnabledLocalHarness[]
  >([]);

  // Thread composer
  const [newThreadTitle, setNewThreadTitle] = useState('');
  const [composerText, setComposerText] = useState('');

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    const syncHarnesses = () => {
      void loadEnabledLocalHarnesses()
        .then(({ agents }) => {
          if (!cancelled) setLocalHarnesses(agents);
        })
        .catch(() => {});
    };
    syncHarnesses();
    const unsub = subscribeLocalHarnessPrefsChanged(syncHarnesses);
    return () => {
      cancelled = true;
      unsub();
    };
  }, [desktop]);

  const botEngineOptions = useMemo(
    () => [
      { value: '', label: '默认内置模型' },
      ...localHarnesses.map((h) => ({
        value: h.id,
        label: h.isDefault ? `${h.label}（本机默认）` : `${h.label}（本机）`,
      })),
    ],
    [localHarnesses],
  );

  const roleOptions = useMemo(
    () => [
      { value: 'read', label: '只读' },
      { value: 'write', label: '读写' },
      { value: 'admin', label: '管理' },
    ],
    [],
  );

  const selectedBot = useMemo(
    () => bots.find((b) => b.id === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  const selectedThread = useMemo(
    () => threads.find((t) => t.id === selectedThreadId) ?? null,
    [threads, selectedThreadId],
  );

  const filteredBots = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return bots;
    return bots.filter(
      (b) =>
        b.display_name.toLowerCase().includes(q) ||
        b.handle.toLowerCase().includes(q) ||
        (b.model_hint?.toLowerCase().includes(q) ?? false),
    );
  }, [bots, searchQuery]);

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
    const derivedHandle = (
      botHandle.trim() ||
      botName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
    ).replace(/^-+|-+$/g, '');
    const normalizedHandle =
      derivedHandle || `bot-${Date.now().toString(36).slice(-4)}`;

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
      setSidebarPanel('list');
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
      setSidebarPanel('list');
    }
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setSearchQuery('');
      setSidebarPanel('list');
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
      const prefix =
        prev.trim().length > 0 && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${handle} `;
    });
  };

  if (!activeSpaceId) {
    return (
      <div className="bots-view-empty">
        请先选择工作空间，再配置协作助手与能力权限。
      </div>
    );
  }

  return (
    <div className="bots-view">
      {/* Left Roster: Codync 54px Header + Workspace Group + Dot-Matrix Bots */}
      <aside className="bots-sidebar" aria-label="协作助手列表">
        <div className="bots-sidebar-header">
          <div className="bots-sidebar-title-row">
            <Bot
              size={16}
              strokeWidth={1.75}
              className="bots-sidebar-title-icon"
              aria-hidden="true"
            />
            <h1 className="bots-sidebar-title">协作助手</h1>
          </div>

          <div className="bots-sidebar-actions">
            <button
              type="button"
              className={`bots-circle-btn${sidebarPanel === 'search' ? ' is-active' : ''}`}
              aria-label="搜索协作助手"
              aria-pressed={sidebarPanel === 'search'}
              title="搜索协作助手"
              onClick={() => {
                setSidebarPanel((prev) => {
                  if (prev === 'search') {
                    setSearchQuery('');
                    return 'list';
                  }
                  return 'search';
                });
              }}
            >
              <Search size={14} strokeWidth={1.75} />
            </button>
            <button
              type="button"
              className={`bots-circle-btn${sidebarPanel === 'create' ? ' is-active' : ''}`}
              aria-label="新建协作助手"
              aria-expanded={sidebarPanel === 'create'}
              title="新建协作助手"
              onClick={() =>
                setSidebarPanel((prev) =>
                  prev === 'create' ? 'list' : 'create',
                )
              }
            >
              {sidebarPanel === 'create' ? (
                <X size={14} strokeWidth={1.75} />
              ) : (
                <Plus size={14} strokeWidth={1.75} />
              )}
            </button>
          </div>
        </div>

        {sidebarPanel === 'search' ? (
          <div className="bots-search-wrap">
            <input
              type="search"
              className="bots-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="搜索助手名称或标识…"
              aria-label="搜索协作助手"
              autoFocus
            />
          </div>
        ) : null}

        {sidebarPanel === 'create' ? (
          <div className="bots-create-card">
            <input
              type="text"
              className="bots-input"
              value={botName}
              onChange={(e) => setBotName(e.target.value)}
              onKeyDown={handleCreateBotKeyDown}
              placeholder="助手名称（如 架构审查员）"
              aria-label="助手名称"
              disabled={saving}
            />
            <input
              type="text"
              className="bots-input"
              value={botHandle}
              onChange={(e) => setBotHandle(e.target.value)}
              onKeyDown={handleCreateBotKeyDown}
              placeholder="短标识（如 reviewer，用于 @ 提及）"
              aria-label="助手短标识"
              disabled={saving}
            />
            <Select
              ariaLabel="选择执行引擎"
              className="bots-engine-select"
              value={botModel}
              onChange={setBotModel}
              options={botEngineOptions}
              disabled={saving}
            />
            <div className="bots-form-actions">
              <button
                type="button"
                className="bots-ghost-btn"
                onClick={() => setSidebarPanel('list')}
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
                {saving ? '创建中…' : '创建助手'}
              </button>
            </div>
          </div>
        ) : null}

        <div className="bots-group-header">
          <span className="bots-group-label">
            {desktop ? (
              <Laptop size={13} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Folder size={13} strokeWidth={1.75} aria-hidden="true" />
            )}
            <span className="truncate">{activeSpaceName}</span>
          </span>
          <span className="bots-group-status">已连接</span>
        </div>

        <div className="bots-list" role="listbox" aria-label="协作助手列表">
          {loading && bots.length === 0 ? (
            <div className="bots-empty-note" role="status">
              正在加载协作助手…
            </div>
          ) : filteredBots.length === 0 ? (
            <div className="bots-empty-note">
              {bots.length === 0
                ? '暂无协作助手，点击右上角「+」创建首位助手。'
                : '没有匹配的协作助手'}
            </div>
          ) : (
            filteredBots.map((bot) => (
              <button
                key={bot.id}
                type="button"
                role="option"
                aria-selected={bot.id === selectedBotId}
                className={`bots-list-item${bot.id === selectedBotId ? ' is-selected' : ''}`}
                onClick={() => setSelectedBotId(bot.id)}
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
                  <span className="bots-item-handle truncate">
                    @{bot.handle}
                    {bot.model_hint ? ` · ${bot.model_hint}` : ''}
                  </span>
                </span>
                {!bot.enabled ? (
                  <span className="bots-item-muted-tag">已停用</span>
                ) : null}
              </button>
            ))
          )}
        </div>
      </aside>

      {/* Right Workspace: Single-Row Header + Permissions / Group Threads */}
      <main className="bots-main">
        <header className="bots-main-header">
          <div className="bots-tabs" role="tablist" aria-label="协作助手视图">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'permissions'}
              className={`bots-tab${activeTab === 'permissions' ? ' is-active' : ''}`}
              onClick={() => setActiveTab('permissions')}
            >
              权限配置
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

          {activeTab === 'permissions' && selectedBot ? (
            <div className="bots-active-summary">
              <CodyncAvatar
                seed={selectedBot.handle || selectedBot.id}
                size="sm"
                variant="bot"
              />
              <span className="bots-active-name truncate">
                {selectedBot.display_name}
              </span>
              <span className="bots-active-handle">@{selectedBot.handle}</span>
            </div>
          ) : activeTab === 'threads' && selectedThread ? (
            <div className="bots-active-summary">
              <CodyncAvatar
                seed={selectedThread.title || selectedThread.id}
                size="sm"
                variant="room"
              />
              <span className="bots-active-name truncate">
                {selectedThread.title}
              </span>
            </div>
          ) : null}
        </header>

        <div className="bots-main-body">
          {error ? (
            <div className="bots-error-banner" role="alert">
              <span>{error}</span>
              <button
                type="button"
                className="bots-close-btn"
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
                请在左侧选择或创建一位协作助手，以分配空间能力权限。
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
                    const copy = PLUGIN_COPY[plugin.id] ?? {
                      label: plugin.label,
                      summary: '空间能力权限',
                    };

                    return (
                      <div key={plugin.id} className="bots-matrix-row">
                        <div className="bots-matrix-plugin" title={plugin.id}>
                          <span className="bots-matrix-plugin-name">
                            {copy.label}
                          </span>
                          <span className="bots-matrix-plugin-desc">
                            {copy.summary}
                          </span>
                        </div>

                        <div className="bots-matrix-controls">
                          <Select
                            ariaLabel={`${copy.label}权限级别`}
                            className="bots-role-select"
                            value={role}
                            disabled={saving || !enabled}
                            options={roleOptions}
                            onChange={(nextVal) =>
                              void handleUpsertBinding(plugin.id, {
                                enabled,
                                role: nextVal as BotBindingRole,
                                require_hitl: requireHitl,
                              })
                            }
                          />

                          <button
                            type="button"
                            role="switch"
                            aria-checked={requireHitl}
                            className={`bots-pill-toggle${requireHitl && enabled ? ' is-on' : ''}`}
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
                            <span>写入需审批</span>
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
                    选择或创建一个群聊主题，使用 @助手标识 或 @all 发起多助手协作。
                  </div>
                ) : messages.length === 0 ? (
                  <div className="bots-empty-note">
                    暂无消息，输入 @all 或指定 @助手 发起协作讨论。
                  </div>
                ) : (
                  messages.map((msg) => {
                    const isUser = msg.sender_kind === 'user';
                    return (
                      <article
                        key={msg.id}
                        className={`bots-message-row${isUser ? ' is-user' : ' is-agent'}`}
                      >
                        {!isUser ? (
                          <div className="bots-message-head">
                            <CodyncAvatar
                              seed={msg.sender_name || msg.sender_id}
                              size="sm"
                              variant="bot"
                            />
                            <span className="bots-message-sender">
                              {msg.sender_name}
                            </span>
                            <span className="bots-message-time tabular-nums">
                              {formatMessageTime(msg.created_at)}
                            </span>
                          </div>
                        ) : null}
                        <div
                          className={`bots-message-bubble${isUser ? ' is-user' : ' is-agent'}`}
                        >
                          <p className="bots-message-body selectable">
                            {msg.content}
                          </p>
                        </div>
                      </article>
                    );
                  })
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
                    rows={1}
                    value={composerText}
                    onChange={(e) => setComposerText(e.target.value)}
                    onKeyDown={handleComposerKeyDown}
                    placeholder="向全体助手提问，或输入 @ 指定某位助手，Enter 发送…"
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
                    <ArrowUp size={16} strokeWidth={2.1} />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
