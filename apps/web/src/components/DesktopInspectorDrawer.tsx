import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import {
  FolderCheck,
  FolderOpen,
  GitBranch,
  Mic,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  BOT_PLUGIN_CATALOG,
  listBotBindings,
  listBots,
  type BotCapabilityBinding,
  type BotPluginTarget,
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
import { Select, Sheet } from '../primitives';
import { pickLocalDirectory } from '../views/chat-local-harness';
import { CodyncAvatar } from './codync-avatar';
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

const TRUST_LEVEL_OPTIONS: Array<{ value: FolderTrustLevel; label: string }> = [
  { value: 'read_only', label: '只读' },
  { value: 'standard', label: '标准' },
  { value: 'full_agent', label: '完全代理' },
];

const ROLE_TEXT: Record<string, string> = {
  read: '只读',
  write: '读写',
  admin: '管理',
};

const PLUGIN_LABELS: Record<BotPluginTarget, string> = {
  'core.workspace': '知识工作区',
  'core.tables': '多维表格',
  'core.meetings': '会议录音与纪要',
  'core.workflows': '工作流引擎',
  'core.calendar': '日程日历',
  mcp: '外部工具',
  skill: '空间技能',
  sidecar: '扩展服务',
  wasm: '沙箱工具',
};

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function translateHealthStatus(raw: string): string {
  switch (raw.trim().toLowerCase()) {
    case 'healthy':
    case 'ok':
    case 'ready':
    case 'available':
      return '正常';
    case 'cooldown':
    case 'cooling_down':
    case 'rate_limited':
      return '冷却中';
    case 'degraded':
    case 'fallback':
      return '已降级';
    case 'unavailable':
    case 'unhealthy':
    case 'offline':
      return '不可用';
    case 'error':
    case 'failed':
      return '异常';
    default:
      return raw;
  }
}

function formatHealthLabel(
  health: string | Readonly<Record<string, unknown>>,
): string {
  if (typeof health === 'string') return translateHealthStatus(health);
  if ('kind' in health && typeof health.kind === 'string') {
    return translateHealthStatus(health.kind);
  }
  if ('status' in health && typeof health.status === 'string') {
    return translateHealthStatus(health.status);
  }
  return '已降级';
}

function formatPtyStatus(status: string): string {
  switch (status.trim().toLowerCase()) {
    case 'running':
      return '运行中';
    case 'exited':
      return '已退出';
    case 'closed':
      return '已关闭';
    default:
      return status;
  }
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
        ? `已自动切换至备用模型线路 ${target}${reason}，额度与健康状态已刷新。`
        : `检测到模型线路自动切换${reason}，额度与健康状态已刷新。`,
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
        : '离线听写已分发，状态已同步更新。',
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
  const [actionPhase, setActionPhase] = useState<
    'idle' | 'trust' | 'spawn_pty' | 'send_pty'
  >('idle');

  const loadingWorktree = loadPhase === 'worktree';
  const loadingTerminal = loadPhase === 'terminal';
  const loadingLimits = loadPhase === 'limits';
  const loadingBots = loadPhase === 'bots';
  const mutatingTrust = actionPhase === 'trust';
  const spawningPty = actionPhase === 'spawn_pty';
  const sendingPty = actionPhase === 'send_pty';

  // Isolated code changes & Live SSE Diff Stream state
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

  // Trusted folders & local terminal state
  const [trustedFolders, setTrustedFolders] = useState<
    readonly TrustedFolderEntry[]
  >([]);
  const [trustPathInput, setTrustPathInput] = useState('');
  const [trustLevelInput, setTrustLevelInput] =
    useState<FolderTrustLevel>('standard');

  const [ptySessions, setPtySessions] = useState<readonly PtySessionInfo[]>([]);
  const [activePtyId, setActivePtyId] = useState<string | null>(null);
  const [ptyCommandInput, setPtyCommandInput] = useState('');
  const [ptyNotice, setPtyNotice] = useState<string | null>(null);

  // Usage limits & health state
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

  // Assistant permissions state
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

  const handlePickTrustDirectory = useCallback(async () => {
    if (!desktop || actionPhase !== 'idle') return;
    const picked = await pickLocalDirectory();
    if (picked) {
      setTrustPathInput(picked);
    }
  }, [actionPhase, desktop]);

  const handlePickRepoDirectory = useCallback(async () => {
    if (!desktop || loadPhase === 'worktree') return;
    const picked = await pickLocalDirectory();
    if (picked) {
      setRepoRoot(picked);
    }
  }, [desktop, loadPhase]);

  const handleAddTrust = useCallback(async () => {
    const trimmed = trustPathInput.trim();
    if (!desktop || !trimmed || actionPhase !== 'idle') return;
    setActionPhase('trust');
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
      setActionPhase('idle');
    }
  }, [actionPhase, desktop, trustLevelInput, trustPathInput]);

  const handleRevokeTrust = useCallback(
    async (folderPath: string) => {
      if (!desktop || actionPhase !== 'idle') return;
      setActionPhase('trust');
      try {
        const revoked = await revokeFolderTrust(folderPath);
        if (revoked) {
          const folders = await listTrustedFolders();
          setTrustedFolders(folders);
        }
      } finally {
        setActionPhase('idle');
      }
    },
    [actionPhase, desktop],
  );

  const handleSpawnPty = useCallback(async () => {
    if (!desktop || actionPhase !== 'idle') return;
    const selectedWorktree = worktrees.find(
      (wt) => wt.threadId === selectedThreadId,
    );
    const targetCwd =
      selectedWorktree?.worktreePath ||
      repoRoot.trim() ||
      trustedFolders[0]?.path ||
      undefined;

    setActionPhase('spawn_pty');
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
        setPtyNotice(`已打开本机终端会话 ${created.sessionId}`);
      }
    } finally {
      setActionPhase('idle');
    }
  }, [actionPhase, desktop, repoRoot, selectedThreadId, trustedFolders, worktrees]);

  const handleSendPtyCommand = useCallback(async () => {
    const command = ptyCommandInput.trim();
    if (!desktop || !activePtyId || !command || actionPhase !== 'idle') return;
    setActionPhase('send_pty');
    try {
      const ok = await writePtyInput(activePtyId, `${command}\n`);
      if (ok) {
        setPtyCommandInput('');
        setPtyNotice(`已发送命令至终端 ${activePtyId}`);
      }
    } finally {
      setActionPhase('idle');
    }
  }, [actionPhase, activePtyId, desktop, ptyCommandInput]);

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

  // Live desktop event subscription inside Electron desktop runtime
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
    ? `${spaceName || '当前工作区'} · 本机桌面已连接`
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
            代码变更
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'terminal'}
            className={`desk-insp-tab${activeTab === 'terminal' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('terminal')}
          >
            目录与终端
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'limits'}
            className={`desk-insp-tab${activeTab === 'limits' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('limits')}
          >
            额度与健康
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'bots'}
            className={`desk-insp-tab${activeTab === 'bots' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('bots')}
          >
            助手权限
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
              当前运行在浏览器模式。请在 FDBase 桌面端打开以查看本地隔离分支代码变更。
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
                  placeholder="输入或选择本地代码仓库路径，按 Enter 加载变更…"
                  aria-label="本地代码仓库路径"
                />
                <button
                  type="button"
                  className="desk-insp-icon-btn"
                  onClick={() => void handlePickRepoDirectory()}
                  disabled={loadingWorktree}
                  aria-label="选择本地代码仓库文件夹"
                  title="选择文件夹"
                >
                  <FolderOpen size={14} strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  className="desk-insp-icon-btn"
                  onClick={() => void loadWorktreeList()}
                  disabled={loadingWorktree || !repoRoot.trim()}
                  aria-label="刷新变更列表"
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
                    ? '正在读取隔离工作区变更…'
                    : '输入仓库路径并回车，即可检视并发任务隔离分支的实时代码变更。'}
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
                      当前分支暂无未提交改动。
                    </div>
                  )}
                </div>
              ) : null}

              {liveDiffPatches.length > 0 ? (
                <div className="desk-insp-diff-stack">
                  <div className="desk-insp-section-head">
                    <h3 className="desk-insp-section-title tabular-nums">
                      实时变更流（{liveDiffPatches.length}/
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
              当前运行在浏览器模式。受信任目录管理与本机终端仅在 FDBase 桌面端可用。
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
                <div className="desk-insp-input-row">
                  <input
                    type="text"
                    className="desk-insp-input"
                    value={trustPathInput}
                    onChange={(e) => setTrustPathInput(e.target.value)}
                    onKeyDown={handleTrustKeyDown}
                    placeholder="输入或选择要授权的本地目录路径…"
                    aria-label="受信任目录路径"
                  />
                  <button
                    type="button"
                    className="desk-insp-pick-btn"
                    onClick={() => void handlePickTrustDirectory()}
                    disabled={mutatingTrust}
                  >
                    <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span>选择文件夹</span>
                  </button>
                </div>
                <div className="desk-insp-form-controls">
                  <Select
                    ariaLabel="目录信任等级"
                    className="desk-insp-trust-select"
                    value={trustLevelInput}
                    onChange={(val) =>
                      setTrustLevelInput(val as FolderTrustLevel)
                    }
                    options={TRUST_LEVEL_OPTIONS}
                    disabled={mutatingTrust}
                  />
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
                    : '暂无受信任目录。添加后，本机协作助手将按授权等级访问该目录。'}
                </div>
              )}

              <div className="desk-insp-section-head">
                <h3 className="desk-insp-section-title">本机终端</h3>
                <button
                  type="button"
                  className="desk-insp-action-btn"
                  onClick={() => void handleSpawnPty()}
                  disabled={spawningPty}
                >
                  <Terminal size={12} strokeWidth={1.75} aria-hidden="true" />
                  <span>{spawningPty ? '启动中…' : '新建终端'}</span>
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
                            {!isRunning ? (
                              <span
                                className="desk-insp-dot is-warn"
                                aria-hidden="true"
                              />
                            ) : null}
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
                          <span
                            className={
                              isRunning ? undefined : 'desk-insp-warn-text'
                            }
                          >
                            {session.cols}×{session.rows} ·{' '}
                            {formatPtyStatus(session.status)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="desk-insp-empty">
                  {loadingTerminal
                    ? '正在读取活跃终端会话…'
                    : '暂无活跃终端会话，点击「新建终端」将在当前工作区或受信任目录打开会话。'}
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
                    placeholder={`向终端 ${activePtyId} 发送命令，按 Enter 执行…`}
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
              当前运行在浏览器模式。本地额度概览、模型可用性与远程主机节点仅在 FDBase 桌面端可用。
            </div>
          ) : (
            <div className="desk-insp-panel">
              <div className="desk-insp-section-head">
                <h3 className="desk-insp-section-title">模型可用性与自动切换</h3>
                <button
                  type="button"
                  className="desk-insp-icon-btn"
                  onClick={() => void loadLimitsAndRuntime()}
                  disabled={loadingLimits}
                  aria-label="刷新额度与健康状态"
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
                            {!snap.isAvailable ? (
                              <span
                                className="desk-insp-dot is-warn"
                                aria-hidden="true"
                              />
                            ) : null}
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
                          <span
                            className={
                              snap.isAvailable
                                ? undefined
                                : 'desk-insp-warn-text'
                            }
                          >
                            状态：{formatHealthLabel(snap.health)}
                          </span>
                          {snap.cooldownRemainingSecs ? (
                            <span className="desk-insp-warn-text">
                              冷却剩余 {snap.cooldownRemainingSecs}s
                            </span>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="desk-insp-empty">
                  {loadingLimits
                    ? '正在读取模型线路状态…'
                    : '暂未配置备用模型线路。'}
                </div>
              )}

              <div className="desk-insp-section-head">
                <h3 className="desk-insp-section-title">额度概览</h3>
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
                  <span>远程节点 {sshNodes.length}</span>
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
              <h3 className="desk-insp-section-title">当前空间助手能力权限</h3>
              <button
                type="button"
                className="desk-insp-icon-btn"
                onClick={() => void loadBotsMatrix()}
                disabled={loadingBots || !spaceId || !botsEnabled}
                aria-label="刷新助手权限"
              >
                <RefreshCw size={14} strokeWidth={1.75} />
              </button>
            </div>

            {!botsEnabled ? (
              <div className="desk-insp-empty">
                当前空间尚未开启多助手协作插件，请在扩展中心启用后查看权限配置。
              </div>
            ) : !spaceId ? (
              <div className="desk-insp-empty">请先选择工作空间。</div>
            ) : botsError ? (
              <div className="desk-insp-error" role="alert">
                {botsError}
              </div>
            ) : loadingBots && bots.length === 0 ? (
              <div className="desk-insp-empty" role="status">
                正在加载助手权限…
              </div>
            ) : bots.length === 0 ? (
              <div className="desk-insp-empty">
                当前空间暂无协作助手，可前往左侧「协作助手」创建并分配能力权限。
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
                          <CodyncAvatar
                            seed={bot.handle || bot.id}
                            size="sm"
                            variant="bot"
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
                          const label = PLUGIN_LABELS[plugin.id] ?? plugin.label;
                          return (
                            <div
                              key={plugin.id}
                              className={`desk-insp-binding-cell${match ? ' is-granted' : ''}`}
                            >
                              <span>{label}</span>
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
