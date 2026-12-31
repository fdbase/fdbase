import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import {
  FolderCheck,
  GitBranch,
  Mic,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  Shield,
  Terminal,
  Trash2,
  X,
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
  closePty,
  diffWorktree,
  getFallbackStatus,
  getUsageLimits,
  getVoiceDictationStatus,
  grantFolderTrust,
  isDesktopRuntime,
  listPtySessions,
  listSshNodes,
  listTrustedFolders,
  listWorktrees,
  revokeFolderTrust,
  spawnPty,
  subscribeEdgeEvents,
  writePtyInput,
  type DesktopEdgeEvent,
  type FallbackStatus,
  type FolderTrustLevel,
  type PtySessionInfo,
  type SshNodeTarget,
  type TrustedFolderEntry,
  type UsageLimitsResponse,
  type VoiceDictationStatus,
  type WorktreeDiffSummary,
  type WorktreeThreadInfo,
} from '../api/desktopBridge';
import type { SpaceId } from '../api/types';
import { Sheet } from '../primitives';
import { DiffPatchArtifactCard } from './DiffPatchArtifactCard';
import './desktop-inspector-drawer.css';

export type DesktopInspectorTab = 'worktree' | 'terminal' | 'limits' | 'bots';

export interface DesktopInspectorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: DesktopInspectorTab;
  spaceId: SpaceId | null;
  spaceName?: string;
  botsEnabled?: boolean;
}

interface LiveDiffPatchEntry {
  readonly id: string;
  readonly path: string;
  readonly diff: string;
  readonly worktreeId?: string;
  readonly language?: string;
  readonly additions?: number;
  readonly deletions?: number;
}

interface LiveEventBanner {
  readonly kind: 'fallback' | 'voice';
  readonly message: string;
}

const MAX_LIVE_DIFF_PATCHES = 20;

const TRUST_LEVEL_LABELS: Record<FolderTrustLevel, string> = {
  read_only: '只读',
  standard: '标准',
  full_agent: '完全代理',
};

const ROLE_TEXT: Record<string, string> = {
  read: '只读',
  write: '读写',
  admin: '管理',
};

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

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function extractDiffPatchFromEvent(
  ev: DesktopEdgeEvent,
  seqFallback: number,
): LiveDiffPatchEntry | null {
  const payload = asRecord(ev.payload);
  if (!payload) return null;

  const candidates: Array<Record<string, unknown> | null> = [
    payload,
    asRecord(payload.artifact),
    asRecord(payload.diffPatch),
    asRecord(payload.diff_patch),
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const rawKind =
      typeof candidate.kind === 'string'
        ? candidate.kind
        : typeof candidate.type === 'string'
          ? candidate.type
          : '';
    const isDiffKind =
      rawKind === 'DiffPatch' ||
      rawKind === 'diff_patch' ||
      rawKind === 'diffPatch' ||
      candidate === asRecord(payload.diffPatch) ||
      candidate === asRecord(payload.diff_patch);
    if (!isDiffKind) continue;

    const diffText =
      typeof candidate.diff === 'string'
        ? candidate.diff
        : typeof candidate.patch === 'string'
          ? candidate.patch
          : '';
    if (!diffText.trim()) continue;

    const path =
      typeof candidate.path === 'string' && candidate.path.trim()
        ? candidate.path.trim()
        : typeof candidate.filePath === 'string' && candidate.filePath.trim()
          ? candidate.filePath.trim()
          : '实时变更';
    const worktreeId =
      typeof candidate.worktreeId === 'string'
        ? candidate.worktreeId
        : typeof candidate.worktree_id === 'string'
          ? candidate.worktree_id
          : typeof payload.runId === 'string'
            ? payload.runId
            : undefined;
    const language =
      typeof candidate.language === 'string' ? candidate.language : undefined;
    const additions =
      typeof candidate.additions === 'number' &&
      Number.isFinite(candidate.additions)
        ? candidate.additions
        : undefined;
    const deletions =
      typeof candidate.deletions === 'number' &&
      Number.isFinite(candidate.deletions)
        ? candidate.deletions
        : undefined;

    return {
      id: `${ev.eventSeq ?? seqFallback}-${path}`,
      path,
      diff: diffText,
      worktreeId,
      language,
      additions,
      deletions,
    };
  }

  return null;
}

function formatEdgeBannerMessage(ev: DesktopEdgeEvent): LiveEventBanner | null {
  const payload = asRecord(ev.payload);
  if (ev.kind === 'local_run_fallback') {
    const target =
      typeof payload?.toProfileId === 'string'
        ? payload.toProfileId
        : typeof payload?.profileId === 'string'
          ? payload.profileId
          : typeof payload?.engine === 'string'
            ? payload.engine
            : '';
    const reason =
      typeof payload?.reason === 'string' && payload.reason.trim()
        ? `（${payload.reason.trim()}）`
        : '';
    return {
      kind: 'fallback',
      message: target
        ? `已触发 Fallback 降级切换至 ${target}${reason}，已自动刷新额度与健康度。`
        : `检测到 Fallback 降级事件${reason}，已自动刷新额度与健康度。`,
    };
  }

  if (ev.kind === 'voice_dictation_dispatched') {
    const transcript =
      typeof payload?.transcript === 'string' ? payload.transcript.trim() : '';
    const preview =
      transcript.length > 36 ? `${transcript.slice(0, 36)}…` : transcript;
    return {
      kind: 'voice',
      message: preview
        ? `离线听写已分发：「${preview}」`
        : '离线听写已分发，运行时状态已同步更新。',
    };
  }

  return null;
}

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
    'idle' | 'worktree' | 'terminal' | 'limits' | 'bots'
  >('idle');
  const loadingWorktree = loadPhase === 'worktree';
  const loadingTerminal = loadPhase === 'terminal';
  const loadingLimits = loadPhase === 'limits';
  const loadingBots = loadPhase === 'bots';

  // Worktree Diff & Live SSE Diff Stream state
  const [repoRoot, setRepoRoot] = useState('');
  const [worktrees, setWorktrees] = useState<readonly WorktreeThreadInfo[]>([]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [worktreeDiff, setWorktreeDiff] = useState<WorktreeDiffSummary | null>(
    null,
  );
  const [liveDiffPatches, setLiveDiffPatches] = useState<
    readonly LiveDiffPatchEntry[]
  >([]);
  const [liveBanner, setLiveBanner] = useState<LiveEventBanner | null>(null);

  // Folder Trust & L3 PTY state
  const [trustedFolders, setTrustedFolders] = useState<
    readonly TrustedFolderEntry[]
  >([]);
  const [trustPathInput, setTrustPathInput] = useState('');
  const [trustLevelInput, setTrustLevelInput] =
    useState<FolderTrustLevel>('standard');
  const [mutatingTrust, setMutatingTrust] = useState(false);

  const [ptySessions, setPtySessions] = useState<readonly PtySessionInfo[]>([]);
  const [activePtyId, setActivePtyId] = useState<string | null>(null);
  const [ptyCommandInput, setPtyCommandInput] = useState('');
  const [spawningPty, setSpawningPty] = useState(false);
  const [sendingPty, setSendingPty] = useState(false);
  const [ptyNotice, setPtyNotice] = useState<string | null>(null);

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

  const loadTerminalAndTrust = useCallback(async () => {
    if (!desktop) return;
    setLoadPhase('terminal');
    try {
      const [folders, sessions] = await Promise.all([
        listTrustedFolders(),
        listPtySessions(),
      ]);
      setTrustedFolders(folders);
      setPtySessions(sessions);
      setActivePtyId((prev) => {
        if (prev && sessions.some((s) => s.sessionId === prev)) {
          return prev;
        }
        const running = sessions.find((s) => s.status === 'running');
        return running?.sessionId ?? sessions[0]?.sessionId ?? null;
      });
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

  const handleAddTrust = useCallback(async () => {
    const trimmed = trustPathInput.trim();
    if (!desktop || !trimmed || mutatingTrust) return;
    setMutatingTrust(true);
    try {
      const added = await grantFolderTrust({
        path: trimmed,
        trustLevel: trustLevelInput,
      });
      if (added) {
        setTrustPathInput('');
        const folders = await listTrustedFolders();
        setTrustedFolders(folders);
      }
    } finally {
      setMutatingTrust(false);
    }
  }, [desktop, mutatingTrust, trustLevelInput, trustPathInput]);

  const handleRevokeTrust = useCallback(
    async (folderPath: string) => {
      if (!desktop || mutatingTrust) return;
      setMutatingTrust(true);
      try {
        const revoked = await revokeFolderTrust(folderPath);
        if (revoked) {
          const folders = await listTrustedFolders();
          setTrustedFolders(folders);
        }
      } finally {
        setMutatingTrust(false);
      }
    },
    [desktop, mutatingTrust],
  );

  const handleSpawnPty = useCallback(async () => {
    if (!desktop || spawningPty) return;
    const selectedWorktree = worktrees.find(
      (wt) => wt.threadId === selectedThreadId,
    );
    const targetCwd =
      selectedWorktree?.worktreePath ||
      repoRoot.trim() ||
      trustedFolders[0]?.path ||
      undefined;

    setSpawningPty(true);
    setPtyNotice(null);
    try {
      const created = await spawnPty({
        command: 'sh',
        args: ['-l'],
        cwd: targetCwd,
        cols: 120,
        rows: 32,
      });
      const sessions = await listPtySessions();
      setPtySessions(sessions);
      if (created?.sessionId) {
        setActivePtyId(created.sessionId);
        setPtyNotice(`已启动终端会话 ${created.sessionId}`);
      }
    } finally {
      setSpawningPty(false);
    }
  }, [desktop, repoRoot, selectedThreadId, spawningPty, trustedFolders, worktrees]);

  const handleSendPtyCommand = useCallback(async () => {
    const command = ptyCommandInput.trim();
    if (!desktop || !activePtyId || !command || sendingPty) return;
    setSendingPty(true);
    try {
      const ok = await writePtyInput(activePtyId, `${command}\n`);
      if (ok) {
        setPtyCommandInput('');
        setPtyNotice(`已发送命令至 ${activePtyId}`);
      }
    } finally {
      setSendingPty(false);
    }
  }, [activePtyId, desktop, ptyCommandInput, sendingPty]);

  const handleClosePty = useCallback(
    async (sessionId: string) => {
      if (!desktop) return;
      const closed = await closePty(sessionId);
      if (closed) {
        const sessions = await listPtySessions();
        setPtySessions(sessions);
        setActivePtyId((prev) => {
          if (prev !== sessionId) return prev;
          return sessions[0]?.sessionId ?? null;
        });
      }
    },
    [desktop],
  );

  const handleClearHealth = useCallback(async (profileId: string) => {
    setClearingProfileId(profileId);
    try {
      await clearFallbackHealth(profileId);
      const refreshed = await getFallbackStatus();
      setFallbackStatus(refreshed);
    } finally {
      setClearingProfileId(null);
    }
  }, []);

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
    if (activeTab === 'terminal') {
      void loadTerminalAndTrust();
    } else if (activeTab === 'limits') {
      void loadLimitsAndRuntime();
    } else if (activeTab === 'bots') {
      void loadBotsMatrix();
    }
  }, [
    activeTab,
    loadBotsMatrix,
    loadLimitsAndRuntime,
    loadTerminalAndTrust,
    open,
  ]);

  // Live Edge SSE subscription inside Electron desktop runtime
  useEffect(() => {
    if (!desktop) return;
    let patchCounter = 0;
    const unsubscribe = subscribeEdgeEvents((ev) => {
      if (ev.kind === 'local_run_event') {
        patchCounter += 1;
        const patch = extractDiffPatchFromEvent(ev, patchCounter);
        if (patch) {
          setLiveDiffPatches((prev) =>
            [...prev, patch].slice(-MAX_LIVE_DIFF_PATCHES),
          );
        }
        return;
      }

      if (
        ev.kind === 'local_run_fallback' ||
        ev.kind === 'voice_dictation_dispatched'
      ) {
        const banner = formatEdgeBannerMessage(ev);
        if (banner) {
          setLiveBanner(banner);
        }
        void loadLimitsAndRuntime();
      }
    });
    return unsubscribe;
  }, [desktop, loadLimitsAndRuntime]);

  const handleRepoKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void loadWorktreeList();
    }
  };

  const handleTrustKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleAddTrust();
    }
  };

  const handlePtyKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleSendPtyCommand();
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
            aria-selected={activeTab === 'terminal'}
            className={`desk-insp-tab${activeTab === 'terminal' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('terminal')}
          >
            终端与信任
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

        {liveBanner ? (
          <div
            className={`desk-insp-banner${liveBanner.kind === 'fallback' ? ' is-warn' : ''}`}
            role="status"
          >
            <span className="desk-insp-banner-text">{liveBanner.message}</span>
            <button
              type="button"
              className="desk-insp-banner-close"
              onClick={() => setLiveBanner(null)}
              aria-label="关闭状态提示"
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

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
                      <GitBranch
                        size={12}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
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
                    <div className="desk-insp-empty">
                      当前 Worktree 暂无未提交改动。
                    </div>
                  )}
                </div>
              ) : null}

              {liveDiffPatches.length > 0 ? (
                <div className="desk-insp-diff-stack">
                  <div className="desk-insp-section-head">
                    <h3 className="desk-insp-section-title tabular-nums">
                      实时 Diff 流（{liveDiffPatches.length}/
                      {MAX_LIVE_DIFF_PATCHES}）
                    </h3>
                    <button
                      type="button"
                      className="desk-insp-ghost-btn"
                      onClick={() => setLiveDiffPatches([])}
                    >
                      清空
                    </button>
                  </div>
                  {liveDiffPatches.map((patch) => (
                    <DiffPatchArtifactCard
                      key={patch.id}
                      path={patch.path}
                      worktreeId={patch.worktreeId}
                      language={patch.language}
                      diff={patch.diff}
                      additions={patch.additions}
                      deletions={patch.deletions}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          )
        ) : activeTab === 'terminal' ? (
          !desktop ? (
            <div className="desk-insp-empty">
              当前运行在浏览器模式。受信任目录管理与 L3 Worktree PTY 终端仅在 FDBase 桌面端可用。
            </div>
          ) : (
            <div className="desk-insp-panel">
              <div className="desk-insp-section-head">
                <h3 className="desk-insp-section-title">受信任目录</h3>
                <button
                  type="button"
                  className="desk-insp-icon-btn"
                  onClick={() => void loadTerminalAndTrust()}
                  disabled={loadingTerminal}
                  aria-label="刷新终端与受信任目录"
                >
                  <RefreshCw size={14} strokeWidth={1.75} />
                </button>
              </div>

              <div className="desk-insp-trust-form">
                <input
                  type="text"
                  className="desk-insp-input"
                  value={trustPathInput}
                  onChange={(e) => setTrustPathInput(e.target.value)}
                  onKeyDown={handleTrustKeyDown}
                  placeholder="输入要信任的本地目录路径…"
                  aria-label="受信任目录路径"
                />
                <div className="desk-insp-form-controls">
                  <select
                    className="desk-insp-select"
                    value={trustLevelInput}
                    onChange={(e) =>
                      setTrustLevelInput(e.target.value as FolderTrustLevel)
                    }
                    aria-label="目录信任等级"
                  >
                    <option value="read_only">只读</option>
                    <option value="standard">标准</option>
                    <option value="full_agent">完全代理</option>
                  </select>
                  <button
                    type="button"
                    className="desk-insp-action-btn"
                    onClick={() => void handleAddTrust()}
                    disabled={mutatingTrust || !trustPathInput.trim()}
                  >
                    <Plus size={12} strokeWidth={2} aria-hidden="true" />
                    <span>添加信任</span>
                  </button>
                </div>
              </div>

              {trustedFolders.length > 0 ? (
                <div className="desk-insp-card-list">
                  {trustedFolders.map((folder) => (
                    <div key={folder.path} className="desk-insp-card">
                      <div className="desk-insp-card-row">
                        <div className="desk-insp-title-wrap">
                          <FolderCheck
                            size={13}
                            strokeWidth={1.75}
                            className="desk-insp-muted-icon"
                            aria-hidden="true"
                          />
                          <span
                            className="desk-insp-card-title selectable"
                            title={folder.path}
                          >
                            {folder.path}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="desk-insp-danger-btn"
                          onClick={() => void handleRevokeTrust(folder.path)}
                          disabled={mutatingTrust}
                        >
                          <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                          <span>撤销</span>
                        </button>
                      </div>
                      <div className="desk-insp-meta-row">
                        <span
                          className={`desk-insp-trust-badge is-${folder.trustLevel}`}
                        >
                          {TRUST_LEVEL_LABELS[folder.trustLevel] ??
                            folder.trustLevel}
                        </span>
                        {folder.label ? (
                          <span className="desk-insp-meta">{folder.label}</span>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="desk-insp-empty">
                  {loadingTerminal
                    ? '正在读取受信任目录…'
                    : '暂无受信任目录。添加后，本地 Agent 将按授权等级访问该目录。'}
                </div>
              )}

              <div className="desk-insp-section-head">
                <h3 className="desk-insp-section-title">L3 终端（Worktree PTY）</h3>
                <button
                  type="button"
                  className="desk-insp-action-btn"
                  onClick={() => void handleSpawnPty()}
                  disabled={spawningPty}
                >
                  <Terminal size={12} strokeWidth={1.75} aria-hidden="true" />
                  <span>{spawningPty ? '启动中…' : '启动终端'}</span>
                </button>
              </div>

              {ptyNotice ? (
                <div className="desk-insp-notice" role="status">
                  {ptyNotice}
                </div>
              ) : null}

              {ptySessions.length > 0 ? (
                <div className="desk-insp-card-list">
                  {ptySessions.map((session) => {
                    const isSelected = activePtyId === session.sessionId;
                    const isRunning = session.status === 'running';
                    return (
                      <div
                        key={session.sessionId}
                        className={`desk-insp-card${isSelected ? ' is-selected' : ''}`}
                      >
                        <div className="desk-insp-card-row">
                          <button
                            type="button"
                            className="desk-insp-session-pick"
                            onClick={() => setActivePtyId(session.sessionId)}
                          >
                            <span
                              className={`desk-insp-dot ${isRunning ? 'is-ok' : 'is-warn'}`}
                              aria-hidden="true"
                            />
                            <span className="desk-insp-card-title">
                              {session.command}
                            </span>
                            <span className="desk-insp-meta tabular-nums">
                              {session.sessionId}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="desk-insp-ghost-btn"
                            onClick={() => void handleClosePty(session.sessionId)}
                          >
                            关闭
                          </button>
                        </div>
                        <div className="desk-insp-meta-row tabular-nums">
                          <span
                            className="desk-insp-path-meta selectable"
                            title={session.cwd || ''}
                          >
                            {session.cwd || '默认目录'}
                          </span>
                          <span>
                            {session.cols}×{session.rows} · {session.status}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="desk-insp-empty">
                  {loadingTerminal
                    ? '正在读取活跃 PTY 会话…'
                    : '暂无活跃终端会话，点击「启动终端」将在当前 Worktree 或受信任目录拉起 L3 PTY。'}
                </div>
              )}

              {activePtyId ? (
                <div className="desk-insp-input-row">
                  <input
                    type="text"
                    className="desk-insp-input desk-insp-mono"
                    value={ptyCommandInput}
                    onChange={(e) => setPtyCommandInput(e.target.value)}
                    onKeyDown={handlePtyKeyDown}
                    placeholder={`向 ${activePtyId} 发送命令，按 Enter 执行…`}
                    aria-label="向终端发送命令"
                  />
                  <button
                    type="button"
                    className="desk-insp-icon-btn"
                    onClick={() => void handleSendPtyCommand()}
                    disabled={sendingPty || !ptyCommandInput.trim()}
                    aria-label="发送终端命令"
                  >
                    <Send size={13} strokeWidth={1.75} />
                  </button>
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
