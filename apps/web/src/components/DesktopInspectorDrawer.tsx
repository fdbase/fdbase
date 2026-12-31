import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import {
  GitBranch,
  Mic,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
} from 'lucide-react';
import {
  BOT_PLUGIN_CATALOG,
  listBotBindings,
  listBots,
  type BotCapabilityBinding,
  type BotSummary,
} from '../api/bots';
import { humanizeApiError } from '../api/client';
import {
  clearFallbackHealth,
  diffWorktree,
  getFallbackStatus,
  getUsageLimits,
  getVoiceDictationStatus,
  isDesktopRuntime,
  listSshNodes,
  listWorktrees,
  type FallbackStatus,
  type SshNodeTarget,
  type UsageLimitsResponse,
  type VoiceDictationStatus,
  type WorktreeDiffSummary,
  type WorktreeThreadInfo,
} from '../api/desktopBridge';
import type { SpaceId } from '../api/types';
import { Sheet } from '../primitives';
import { DiffPatchArtifactCard } from './DiffPatchArtifactCard';
import './desktop-inspector-drawer.css';

export type DesktopInspectorTab = 'worktree' | 'limits' | 'bots';

export interface DesktopInspectorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: DesktopInspectorTab;
  spaceId: SpaceId | null;
  spaceName?: string;
  botsEnabled?: boolean;
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function formatHealthLabel(
  health: string | Readonly<Record<string, unknown>>,
): string {
  if (typeof health === 'string') return health;
  if ('kind' in health && typeof health.kind === 'string') return health.kind;
  if ('status' in health && typeof health.status === 'string') {
    return health.status;
  }
  return '降级中';
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

const ROLE_TEXT: Record<string, string> = {
  read: '只读',
  write: '读写',
  admin: '管理',
};

export function DesktopInspectorDrawer({
  open,
  onOpenChange,
  initialTab = 'worktree',
  spaceId,
  spaceName,
  botsEnabled = true,
}: DesktopInspectorDrawerProps) {
  const desktop = isDesktopRuntime();
  const [activeTab, setActiveTab] = useState<DesktopInspectorTab>(initialTab);

  const [loadPhase, setLoadPhase] = useState<
    'idle' | 'worktree' | 'limits' | 'bots'
  >('idle');
  const loadingWorktree = loadPhase === 'worktree';
  const loadingLimits = loadPhase === 'limits';
  const loadingBots = loadPhase === 'bots';

  // Worktree Diff state
  const [repoRoot, setRepoRoot] = useState('');
  const [worktrees, setWorktrees] = useState<readonly WorktreeThreadInfo[]>([]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [worktreeDiff, setWorktreeDiff] = useState<WorktreeDiffSummary | null>(
    null,
  );

  // Limits & Fallback state
  const [usageLimits, setUsageLimits] = useState<UsageLimitsResponse | null>(
    null,
  );
  const [fallbackStatus, setFallbackStatus] = useState<FallbackStatus | null>(
    null,
  );
  const [sshNodes, setSshNodes] = useState<readonly SshNodeTarget[]>([]);
  const [voiceStatus, setVoiceStatus] = useState<VoiceDictationStatus | null>(
    null,
  );
  const [clearingProfileId, setClearingProfileId] = useState<string | null>(
    null,
  );

  // Bot Permission Matrix state
  const [bots, setBots] = useState<readonly BotSummary[]>([]);
  const [bindingsByBot, setBindingsByBot] = useState<
    Record<string, readonly BotCapabilityBinding[]>
  >({});
  const [botsError, setBotsError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
    }
  }, [initialTab, open]);

  const loadLimitsAndRuntime = useCallback(async () => {
    if (!desktop) return;
    setLoadPhase('limits');
    try {
      const [limits, fallback, nodes, voice] = await Promise.all([
        getUsageLimits(),
        getFallbackStatus(),
        listSshNodes(),
        getVoiceDictationStatus(),
      ]);
      setUsageLimits(limits);
      setFallbackStatus(fallback);
      setSshNodes(nodes);
      setVoiceStatus(voice);
    } finally {
      setLoadPhase('idle');
    }
  }, [desktop]);

  const loadWorktreeList = useCallback(async () => {
    if (!desktop || !repoRoot.trim()) return;
    setLoadPhase('worktree');
    try {
      const list = await listWorktrees(repoRoot);
      setWorktrees(list);
      const nextId = list[0]?.threadId ?? null;
      setSelectedThreadId(nextId);
      if (nextId) {
        const diff = await diffWorktree(repoRoot, nextId);
        setWorktreeDiff(diff);
      } else {
        setWorktreeDiff(null);
      }
    } finally {
      setLoadPhase('idle');
    }
  }, [desktop, repoRoot]);

  const handleSelectWorktree = useCallback(
    async (threadId: string) => {
      setSelectedThreadId(threadId);
      if (!desktop || !repoRoot.trim()) return;
      setLoadPhase('worktree');
      try {
        const diff = await diffWorktree(repoRoot, threadId);
        setWorktreeDiff(diff);
      } finally {
        setLoadPhase('idle');
      }
    },
    [desktop, repoRoot],
  );

  const handleClearHealth = useCallback(
    async (profileId: string) => {
      setClearingProfileId(profileId);
      try {
        await clearFallbackHealth(profileId);
        const refreshed = await getFallbackStatus();
        setFallbackStatus(refreshed);
      } finally {
        setClearingProfileId(null);
      }
    },
    [],
  );

  const loadBotsMatrix = useCallback(async () => {
    if (!spaceId || !botsEnabled) {
      setBots([]);
      setBindingsByBot({});
      setBotsError(null);
      return;
    }
    setLoadPhase('bots');
    setBotsError(null);
    try {
      const list = await listBots(spaceId);
      setBots(list);
      const entries = await Promise.all(
        list.map(async (bot) => {
          if (bot.bindings && bot.bindings.length > 0) {
            return [bot.id, bot.bindings] as const;
          }
          try {
            const bindings = await listBotBindings(spaceId, bot.id);
            return [bot.id, bindings] as const;
          } catch {
            return [bot.id, [] as readonly BotCapabilityBinding[]] as const;
          }
        }),
      );
      setBindingsByBot(Object.fromEntries(entries));
    } catch (err) {
      setBotsError(humanizeApiError(err));
    } finally {
      setLoadPhase('idle');
    }
  }, [botsEnabled, spaceId]);

  useEffect(() => {
    if (!open) return;
    if (activeTab === 'limits') {
      void loadLimitsAndRuntime();
    } else if (activeTab === 'bots') {
      void loadBotsMatrix();
    }
  }, [activeTab, loadBotsMatrix, loadLimitsAndRuntime, open]);

  const handleRepoKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void loadWorktreeList();
    }
  };

  const description = desktop
    ? `${spaceName || '当前工作区'} · 本地桌面运行时已连接`
    : `${spaceName || '当前工作区'} · 浏览器模式`;

  return (
    <Sheet
      side="right"
      open={open}
      onOpenChange={onOpenChange}
      title="桌面工作台"
      description={description}
    >
      <div className="desk-insp-root">
        <div
          className="desk-insp-tabs"
          role="tablist"
          aria-label="桌面工作台检查器切换"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'worktree'}
            className={`desk-insp-tab${activeTab === 'worktree' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('worktree')}
          >
            Worktree Diff
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'limits'}
            className={`desk-insp-tab${activeTab === 'limits' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('limits')}
          >
            额度与降级
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'bots'}
            className={`desk-insp-tab${activeTab === 'bots' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('bots')}
          >
            Bot 权限矩阵
          </button>
        </div>

        {activeTab === 'worktree' ? (
          !desktop ? (
            <div className="desk-insp-empty">
              当前运行在浏览器模式，未检测到本地桌面桥接。请在 FDBase 桌面端打开以查看 Git Worktree 实时 Diff。
            </div>
          ) : (
            <div className="desk-insp-panel">
              <div className="desk-insp-input-row">
                <input
                  type="text"
                  className="desk-insp-input"
                  value={repoRoot}
                  onChange={(e) => setRepoRoot(e.target.value)}
                  onKeyDown={handleRepoKeyDown}
                  placeholder="输入本地 Git 仓库路径，按 Enter 加载 Worktree…"
                  aria-label="本地 Git 仓库路径"
                />
                <button
                  type="button"
                  className="desk-insp-icon-btn"
                  onClick={() => void loadWorktreeList()}
                  disabled={loadingWorktree || !repoRoot.trim()}
                  aria-label="刷新 Worktree 列表"
                >
                  <RefreshCw size={14} strokeWidth={1.75} />
                </button>
              </div>

              {worktrees.length > 0 ? (
                <div className="desk-insp-chip-row" role="list">
                  {worktrees.map((wt) => (
                    <button
                      key={wt.threadId}
                      type="button"
                      className={`desk-insp-chip${selectedThreadId === wt.threadId ? ' is-active' : ''}`}
                      onClick={() => void handleSelectWorktree(wt.threadId)}
                    >
                      <GitBranch size={12} strokeWidth={1.75} aria-hidden="true" />
                      <span>{wt.branch || wt.threadId}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="desk-insp-empty">
                  {loadingWorktree
                    ? '正在读取活跃 Worktree…'
                    : '输入仓库路径并回车，即可检索并发任务创建的 Git Worktree 与变更 Diff。'}
                </div>
              )}

              {worktreeDiff ? (
                <div className="desk-insp-diff-stack">
                  <div className="desk-insp-summary-row tabular-nums">
                    <span>变更文件 {worktreeDiff.filesChanged}</span>
                    <span className="is-add">+{worktreeDiff.insertions}</span>
                    <span className="is-del">-{worktreeDiff.deletions}</span>
                  </div>
                  {worktreeDiff.patch ? (
                    <DiffPatchArtifactCard
                      path={worktreeDiff.branch || worktreeDiff.threadId}
                      worktreeId={worktreeDiff.threadId}
                      diff={worktreeDiff.patch}
                      additions={worktreeDiff.insertions}
                      deletions={worktreeDiff.deletions}
                    />
                  ) : (
                    <div className="desk-insp-empty">当前 Worktree 暂无未提交改动。</div>
                  )}
                </div>
              ) : null}
            </div>
          )
        ) : activeTab === 'limits' ? (
          !desktop ? (
            <div className="desk-insp-empty">
              当前运行在浏览器模式。本地无调用 Usage Limits 采集、Fallback 降级链健康度与 SSH 节点仅在 FDBase 桌面端可用。
            </div>
          ) : (
            <div className="desk-insp-panel">
              <div className="desk-insp-section-head">
                <h3 className="desk-insp-section-title">Fallback 降级链健康度</h3>
                <button
                  type="button"
                  className="desk-insp-icon-btn"
                  onClick={() => void loadLimitsAndRuntime()}
                  disabled={loadingLimits}
                  aria-label="刷新额度与降级状态"
                >
                  <RefreshCw size={14} strokeWidth={1.75} />
                </button>
              </div>

              {fallbackStatus && fallbackStatus.profiles.length > 0 ? (
                <div className="desk-insp-card-list">
                  {fallbackStatus.profiles.map((snap) => {
                    const isClearing = clearingProfileId === snap.profile.id;
                    return (
                      <div key={snap.profile.id} className="desk-insp-card">
                        <div className="desk-insp-card-row">
                          <div className="desk-insp-title-wrap">
                            <span
                              className={`desk-insp-dot ${snap.isAvailable ? 'is-ok' : 'is-warn'}`}
                              aria-hidden="true"
                            />
                            <span className="desk-insp-card-title">
                              {snap.profile.label || snap.profile.engine}
                            </span>
                            {fallbackStatus.activeProfileId ===
                            snap.profile.id ? (
                              <span className="desk-insp-tag">当前激活</span>
                            ) : null}
                          </div>
                          {!snap.isAvailable ? (
                            <button
                              type="button"
                              className="desk-insp-action-btn"
                              disabled={isClearing}
                              onClick={() =>
                                void handleClearHealth(snap.profile.id)
                              }
                            >
                              <RotateCcw size={12} strokeWidth={1.75} />
                              <span>{isClearing ? '恢复中…' : '恢复健康'}</span>
                            </button>
                          ) : null}
                        </div>
                        <div className="desk-insp-meta-row tabular-nums">
                          <span>{snap.profile.engine}</span>
                          <span>状态：{formatHealthLabel(snap.health)}</span>
                          {snap.cooldownRemainingSecs ? (
                            <span>冷却剩余 {snap.cooldownRemainingSecs}s</span>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="desk-insp-empty">
                  {loadingLimits ? '正在读取 Fallback 状态…' : '暂未配置 Fallback 链路。'}
                </div>
              )}

              <div className="desk-insp-section-head">
                <h3 className="desk-insp-section-title">无调用 Usage Limits</h3>
              </div>

              {usageLimits && usageLimits.providers.length > 0 ? (
                <div className="desk-insp-card-list">
                  {usageLimits.providers.map((provider) => (
                    <div
                      key={`${provider.provider}-${provider.profileId ?? 'default'}`}
                      className="desk-insp-card"
                    >
                      <div className="desk-insp-card-row">
                        <span className="desk-insp-card-title">
                          {provider.provider}
                        </span>
                        <span className="desk-insp-meta tabular-nums">
                          入 {formatTokens(provider.totalInputTokens)} / 出{' '}
                          {formatTokens(provider.totalOutputTokens)}
                        </span>
                      </div>
                      {provider.windows.map((win) => (
                        <div
                          key={win.windowName}
                          className="desk-insp-meta-row tabular-nums"
                        >
                          <span>{win.windowName}</span>
                          <span>
                            {win.utilizationPct != null
                              ? `${Math.round(win.utilizationPct)}%`
                              : `${win.usedRequests} 次请求`}
                          </span>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="desk-insp-empty">
                  {loadingLimits ? '正在采集额度快照…' : '暂无本地额度快照数据。'}
                </div>
              )}

              <div className="desk-insp-runtime-strip tabular-nums">
                <span className="desk-insp-runtime-item">
                  <Server size={13} strokeWidth={1.75} aria-hidden="true" />
                  <span>SSH 节点 {sshNodes.length}</span>
                </span>
                <span className="desk-insp-runtime-item">
                  <Mic size={13} strokeWidth={1.75} aria-hidden="true" />
                  <span>
                    离线听写：
                    {voiceStatus?.available
                      ? voiceStatus.active
                        ? '监听中'
                        : '就绪'
                      : '未启用'}
                  </span>
                </span>
              </div>
            </div>
          )
        ) : (
          <div className="desk-insp-panel">
            <div className="desk-insp-section-head">
              <h3 className="desk-insp-section-title">当前空间 Bot × 插件权限</h3>
              <button
                type="button"
                className="desk-insp-icon-btn"
                onClick={() => void loadBotsMatrix()}
                disabled={loadingBots || !spaceId || !botsEnabled}
                aria-label="刷新 Bot 权限矩阵"
              >
                <RefreshCw size={14} strokeWidth={1.75} />
              </button>
            </div>

            {!botsEnabled ? (
              <div className="desk-insp-empty">
                当前空间未启用 core.bots 插件，请在扩展中心开启后查看 Bot 权限矩阵。
              </div>
            ) : !spaceId ? (
              <div className="desk-insp-empty">请先选择工作空间。</div>
            ) : botsError ? (
              <div className="desk-insp-error" role="alert">
                {botsError}
              </div>
            ) : loadingBots && bots.length === 0 ? (
              <div className="desk-insp-empty" role="status">
                正在加载 Bot 权限矩阵…
              </div>
            ) : bots.length === 0 ? (
              <div className="desk-insp-empty">
                当前空间暂无 Named Bot，可前往左侧「多 Bot 协作」创建并分配插件权限。
              </div>
            ) : (
              <div className="desk-insp-card-list">
                {bots.map((bot) => {
                  const bindings = (bindingsByBot[bot.id] ?? []).filter(
                    (b) => b.enabled,
                  );
                  return (
                    <div key={bot.id} className="desk-insp-card">
                      <div className="desk-insp-card-row">
                        <div className="desk-insp-title-wrap">
                          <Shield
                            size={13}
                            strokeWidth={1.75}
                            className="desk-insp-muted-icon"
                            aria-hidden="true"
                          />
                          <span className="desk-insp-card-title">
                            {bot.display_name}
                          </span>
                          <span className="desk-insp-meta">@{bot.handle}</span>
                        </div>
                        <span className="desk-insp-meta tabular-nums">
                          {bindings.length} 项权限
                        </span>
                      </div>

                      <div className="desk-insp-binding-grid">
                        {BOT_PLUGIN_CATALOG.map((plugin) => {
                          const match = bindings.find(
                            (b) => b.plugin_id === plugin.id,
                          );
                          return (
                            <div
                              key={plugin.id}
                              className={`desk-insp-binding-cell${match ? ' is-granted' : ''}`}
                            >
                              <span>{plugin.label}</span>
                              <span className="desk-insp-binding-role">
                                {match
                                  ? `${ROLE_TEXT[match.role] ?? match.role}${match.require_hitl ? ' · 审批' : ''}`
                                  : '未授权'}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}
