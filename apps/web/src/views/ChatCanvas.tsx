import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import {
  ArrowDown,
  AtSign,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CornerUpLeft,
  File,
  FileText,
  FolderOpen,
  FolderPlus,
  Loader2,
  MessageSquareQuote,
  Mic,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import {
  getVoiceDictationStatus,
  grantFolderTrust,
  isDesktopRuntime,
  listTrustedFolders,
  subscribeEdgeEvents,
  type TrustedFolderEntry,
  type VoiceDictationStatus,
} from '../api/desktopBridge';
import { createConversation } from '../api/endpoints';
import type {
  ApprovalId,
  ApprovalSummary,
  ConversationId,
  ConversationSummary,
  DocumentCitation,
  DocumentId,
} from '../api/types';
import { CodyncAvatar } from '../components/codync-avatar';
import { DiffPatchArtifactCard } from '../components/DiffPatchArtifactCard';
import { SourcePreviewSheet } from '../components/SourcePreviewSheet';
import {
  extractCitations,
  extractPersistedThinking,
  extractPersistedToolSteps,
  useChatCanvas,
} from '../hooks/useChatCanvas';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from '../plugins/types';
import { Popover, Select } from '../primitives';
import type { NavSection } from '../shell/NavRail';
import { useAppState } from '../state/app-store';
import {
  applyLocalRunEventToTurn,
  basenamePath,
  cancelLocalHarnessRun,
  extractFallbackNotice,
  loadEnabledLocalHarnesses,
  pickLocalDirectory,
  respondLocalHarnessPermission,
  startLocalHarnessRun,
  subscribeLocalHarnessPrefsChanged,
  subscribeLocalHarnessRunEvents,
  type EnabledLocalHarness,
  type LocalRunPermissionItem,
  type LocalRunTurn,
} from './chat-local-harness';
import {
  collapseAdjacentSettledApprovals,
  formatApprovalCopy,
  formatApprovalPayloadPreview,
  formatSettledOutcomeLabel,
  mapApprovalStatusToOutcome,
  type SettledApprovalItem,
} from './chat/approvalCopy';
import { MarkdownText } from './chat/MarkdownText';
import { ReasoningBlock } from './chat/ReasoningBlock';
import {
  MemoryBookkeepingSlot,
  MemoryCitationsSlot,
  MemoryDreamStreamSlot,
  MemoryMessageSaveSlot,
} from '../components/chat/MemoryChatSlotBridge';
import { partitionToolSteps } from '../components/chat/memoryInlineHelpers';
import type { ToolTraceStep } from './chat/ThinkingRow';
import { ToolGroupBlock } from './chat/ToolGroupBlock';
import { ZCodeComposer } from './chat/ZCodeComposer';
import './chat-canvas.css';

/* ==========================================================================
   Starter Prompts & Pending Prefill Store
   ========================================================================== */

interface StarterPrompt {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly prompt: string;
}

const STARTER_PROMPTS: readonly StarterPrompt[] = [
  {
    id: 'meeting-notes',
    title: '整理会议纪要与待办',
    subtitle: '提炼决策结论、负责人与后续行动项',
    prompt: '请帮我整理本次会议纪要，提炼核心结论、待确认事项和带负责人的行动清单：',
  },
  {
    id: 'code-review',
    title: '审查本地代码变更并摘要',
    subtitle: '定位边界条件、类型安全与回归风险',
    prompt: '请审查最近的本地代码变更，按风险等级给出关键问题摘要与修复建议。',
  },
  {
    id: 'table-schema',
    title: '规划多维数据表结构',
    subtitle: '设计字段类型、状态流转与关联视图',
    prompt: '请为我设计一套清晰的多维数据表结构，包含核心字段、状态枚举和推荐筛选视图：',
  },
  {
    id: 'retro-doc',
    title: '起草项目复盘文档',
    subtitle: '结合空间知识库输出结构化复盘与改进项',
    prompt: '请起草一份结构化的项目复盘文档，涵盖目标达成、关键亮点、问题根因与下一步改进项：',
  },
];

const pendingStarterPrompts = new Map<ConversationId, string>();

const TIME_DIVIDER_GAP_MS = 15 * 60 * 1000;

/* ==========================================================================
   Display Formatting Helpers
   ========================================================================== */

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

function formatTimeDivider(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) {
    return `今天 ${hh}:${mm}`;
  }
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mo}月${dd}日 ${hh}:${mm}`;
}

function shouldShowTimeDivider(prevIso: string | undefined, currIso: string): boolean {
  if (!prevIso) return true;
  const prevMs = Date.parse(prevIso);
  const currMs = Date.parse(currIso);
  if (Number.isNaN(prevMs) || Number.isNaN(currMs)) return false;
  return currMs - prevMs >= TIME_DIVIDER_GAP_MS;
}

function riskLabel(level: ApprovalSummary['risk_level']): string {
  switch (level) {
    case 'critical':
      return '极高风险';
    case 'high':
      return '高风险';
    case 'medium':
      return '中风险';
    case 'low':
      return '低风险';
  }
}

/* ==========================================================================
   Inline Approval Card inside Chat Stream (Two-State Governance)
   ========================================================================== */

interface InlineApprovalCardProps {
  approval: ApprovalSummary;
  busy: boolean;
  error: string | null;
  onDecide: (id: ApprovalId, decision: 'approve' | 'reject') => void;
  onJumpToApprovals?: (approvalId?: ApprovalId) => void;
}

function SettledApprovalGroupRow({
  items,
  headline,
  summaryStatusLabel,
  summaryOutcome,
}: {
  items: readonly SettledApprovalItem[];
  headline: string;
  summaryStatusLabel: string | null;
  summaryOutcome: string;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="zcode-settled-group" data-toggles-row>
      <button
        type="button"
        className={`zcode-settled-line is-${summaryOutcome}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="zcode-settled-line-title truncate">{headline}</span>
        {summaryStatusLabel ? (
          <span className={`zcode-settled-status is-${summaryOutcome}`}>
            {summaryStatusLabel}
          </span>
        ) : null}
        <span className="zcode-settled-chevron" aria-hidden="true">
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      </button>
      {expanded ? (
        <div className="zcode-settled-group-items">
          {items.map((item) => {
            const label = formatSettledOutcomeLabel(item.outcome);
            return (
              <div key={item.id} className="zcode-settled-line">
                <span className="zcode-settled-line-title truncate">{item.title}</span>
                {item.toolName ? (
                  <code className="chat-approval-tool-code">{item.toolName}</code>
                ) : null}
                {label ? (
                  <span className={`zcode-settled-status is-${item.outcome}`}>{label}</span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function InlineApprovalCard({
  approval,
  busy,
  error,
  onDecide,
  onJumpToApprovals,
}: InlineApprovalCardProps) {
  const [pendingDecision, setPendingDecision] = useState<'approve' | 'reject' | null>(null);
  const isPending = approval.status === 'pending';
  const copy = formatApprovalCopy({
    title: approval.title,
    summary: approval.summary,
    actionKind: approval.action_kind,
  });
  const payloadPreview = useMemo(
    () => formatApprovalPayloadPreview(approval.payload_json),
    [approval.payload_json],
  );
  const activeDecision = busy ? pendingDecision : null;

  if (!isPending) {
    const outcome = mapApprovalStatusToOutcome(approval.status);
    const statusLabel = formatSettledOutcomeLabel(outcome);
    return (
      <div
        className={`zcode-settled-line is-${outcome}`}
        role="region"
        aria-label={`审批结果：${copy.title}`}
      >
        <span className="zcode-settled-line-title truncate">{copy.title}</span>
        {copy.toolName ? (
          <code className="chat-approval-tool-code">{copy.toolName}</code>
        ) : null}
        {statusLabel ? (
          <span className={`zcode-settled-status is-${outcome}`}>{statusLabel}</span>
        ) : null}
        {onJumpToApprovals ? (
          <button
            type="button"
            className="chat-approval-link"
            onClick={() => onJumpToApprovals(approval.id)}
          >
            详情
          </button>
        ) : null}
      </div>
    );
  }

  const handlePick = (decision: 'approve' | 'reject') => {
    if (busy) return;
    setPendingDecision(decision);
    onDecide(approval.id, decision);
  };

  return (
    <div
      className="chat-inline-approval is-pending"
      role="region"
      aria-label={`审批请求：${copy.title}`}
    >
      <div className="chat-inline-approval-head">
        <span className="chat-inline-approval-badge">
          <span className="chat-approval-dot" aria-hidden="true" />
          <span>等待确认</span>
        </span>
        <span className={`chat-risk-pill is-${approval.risk_level}`}>
          {riskLabel(approval.risk_level)}
        </span>
      </div>

      <div className="chat-inline-approval-title-row">
        <span className="chat-inline-approval-title">{copy.title}</span>
        {copy.toolName ? (
          <code className="chat-approval-tool-code">{copy.toolName}</code>
        ) : null}
      </div>

      {payloadPreview ? (
        <div className="zcode-approval-scroll-box">
          <pre className="chat-local-perm-pre selectable">{payloadPreview.text}</pre>
          {payloadPreview.text.length > 320 || payloadPreview.truncated ? (
            <div className="zcode-approval-scroll-hint" aria-hidden="true">
              滚动查看全部
            </div>
          ) : null}
        </div>
      ) : null}

      {copy.summary ? (
        <div className="zcode-approval-agent-note">
          <span className="zcode-approval-agent-note-label">Agent&apos;s note</span>
          <span>{copy.summary}</span>
        </div>
      ) : null}

      {error ? (
        <div className="chat-inline-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="chat-inline-approval-footer">
        <div className="chat-inline-approval-actions">
          <button
            type="button"
            className={`chat-approval-btn-reject${busy && activeDecision !== 'reject' ? ' zcode-approval-btn-dimmed' : ''}`}
            disabled={busy}
            onClick={() => handlePick('reject')}
          >
            {busy && activeDecision === 'reject' ? (
              <Loader2 size={12} strokeWidth={2} className="thinking-row-spin" />
            ) : null}
            <span>拒绝</span>
          </button>
          <button
            type="button"
            className={`chat-approval-btn-approve${busy && activeDecision !== 'approve' ? ' zcode-approval-btn-dimmed' : ''}`}
            disabled={busy}
            onClick={() => handlePick('approve')}
          >
            {busy && activeDecision === 'approve' ? (
              <Loader2 size={12} strokeWidth={2} className="thinking-row-spin" />
            ) : (
              <Check size={13} strokeWidth={2} />
            )}
            <span>批准执行</span>
          </button>
        </div>

        {onJumpToApprovals ? (
          <button
            type="button"
            className="chat-approval-link"
            onClick={() => onJumpToApprovals(approval.id)}
          >
            查看详情
          </button>
        ) : null}
      </div>
    </div>
  );
}

/* ==========================================================================
   Inline Local Harness Run Turn (Streaming Text, Thinking, Tools, Diff, HITL)
   ========================================================================== */

interface LocalRunTurnViewProps {
  turn: LocalRunTurn;
  onRespondPermission: (
    runId: string,
    permission: LocalRunPermissionItem,
    decision: 'allow_once' | 'deny',
  ) => void;
  onArtifactAction: (
    action: DeclarativeCardAction,
    spec: DeclarativeCardSpec,
  ) => void;
}

function LocalRunTurnView({
  turn,
  onRespondPermission,
  onArtifactAction,
}: LocalRunTurnViewProps) {
  return (
    <div className="chat-turn-group">
      <article className="chat-row is-user">
        <div className="chat-meta is-user-meta">
          <span className="chat-meta-time tabular-nums">
            {formatMessageTime(turn.createdAt)}
          </span>
        </div>
        <div className="chat-bubble is-user">
          <p className="chat-text">{turn.prompt}</p>
        </div>
      </article>

      <article className="chat-row is-agent">
        <div className="chat-meta is-agent-meta">
          <CodyncAvatar seed={turn.engineId} size="sm" variant="bot" />
          <span className="chat-meta-author">{turn.engineLabel}</span>
          <span className="chat-meta-tag">本机</span>
          {turn.cwd ? (
            <span className="chat-meta-tag" title={turn.cwd}>
              {basenamePath(turn.cwd)}
            </span>
          ) : null}
          <span className="chat-meta-time tabular-nums">
            {formatMessageTime(turn.createdAt)}
          </span>
          {turn.status === 'cancelled' ? (
            <span className="chat-meta-tag">已停止</span>
          ) : null}
          {turn.status === 'failed' ? (
            <span className="chat-meta-tag is-failed">失败</span>
          ) : null}
        </div>

        <div className="chat-bubble is-agent">
          {turn.fallbackNotice ? (
            <div className="chat-local-fallback-notice" role="status">
              <span className="chat-approval-dot" aria-hidden="true" />
              <span>{turn.fallbackNotice}</span>
            </div>
          ) : null}

          {turn.thinking ? (
            <div data-toggles-row>
              <ReasoningBlock
                content={turn.thinking}
                isStreaming={turn.status === 'streaming' && !turn.content}
              />
            </div>
          ) : null}

          {turn.toolSteps.length > 0 ? (
            <div data-toggles-row>
              <ToolGroupBlock
                steps={turn.toolSteps}
                isStreaming={turn.status === 'streaming'}
              />
            </div>
          ) : null}

          {turn.content ? (
            <MarkdownText
              content={turn.content}
              isStreaming={turn.status === 'streaming'}
              onArtifactAction={onArtifactAction}
            />
          ) : turn.status === 'streaming' &&
            turn.toolSteps.length === 0 &&
            !turn.thinking ? (
            <span className="chat-streaming-indicator" aria-label="正在执行">
              <span className="chat-streaming-dot" />
              <span className="chat-streaming-dot" />
              <span className="chat-streaming-dot" />
            </span>
          ) : null}

          {turn.diffPatches.map((patch) => (
            <div key={patch.id} data-toggles-row>
              <DiffPatchArtifactCard
                path={patch.path}
                diff={patch.diff}
                worktreeId={patch.worktreeId}
                language={patch.language}
              />
            </div>
          ))}

          {(() => {
            const settledPerms: SettledApprovalItem[] = turn.permissions
              .filter((p) => p.status !== 'pending' && p.status !== 'submitting')
              .map((p) => ({
                id: p.requestId,
                title: p.title,
                toolName: p.toolName,
                outcome: mapApprovalStatusToOutcome(
                  p.status === 'allowed' ? 'approved' : 'denied',
                ),
              }));
            const collapsedSettled = collapseAdjacentSettledApprovals(settledPerms);
            const pendingPerms = turn.permissions.filter(
              (p) => p.status === 'pending' || p.status === 'submitting',
            );
            return (
              <>
                {collapsedSettled.map((entry) => {
                  if (entry.kind === 'group') {
                    return (
                      <SettledApprovalGroupRow
                        key={entry.id}
                        items={entry.items}
                        headline={entry.headline}
                        summaryStatusLabel={entry.summaryStatusLabel}
                        summaryOutcome={entry.summaryOutcome}
                      />
                    );
                  }
                  const label = formatSettledOutcomeLabel(entry.item.outcome);
                  return (
                    <div
                      key={entry.item.id}
                      className={`zcode-settled-line is-${entry.item.outcome}`}
                      role="region"
                      aria-label={`操作确认结果：${entry.item.title}`}
                    >
                      <span className="zcode-settled-line-title truncate">
                        {entry.item.title}
                      </span>
                      {entry.item.toolName ? (
                        <code className="chat-approval-tool-code">
                          {entry.item.toolName}
                        </code>
                      ) : null}
                      {label ? (
                        <span className={`zcode-settled-status is-${entry.item.outcome}`}>
                          {label}
                        </span>
                      ) : null}
                    </div>
                  );
                })}
                {pendingPerms.map((perm) => {
                  const preview = formatApprovalPayloadPreview(perm.inputPreview);
                  const isSubmitting = perm.status === 'submitting';
                  return (
                    <div
                      key={perm.requestId}
                      className="chat-inline-approval is-pending"
                      role="region"
                      aria-label={`本机操作确认：${perm.title}`}
                    >
                      <div className="chat-inline-approval-head">
                        <span className="chat-inline-approval-badge">
                          <span className="chat-approval-dot" aria-hidden="true" />
                          <span>等待确认</span>
                        </span>
                        <span className="chat-risk-pill">{perm.toolName}</span>
                      </div>

                      <div className="chat-inline-approval-title">{perm.title}</div>
                      {preview ? (
                        <div className="zcode-approval-scroll-box">
                          <pre className="chat-local-perm-pre selectable">{preview.text}</pre>
                          {preview.text.length > 320 || preview.truncated ? (
                            <div className="zcode-approval-scroll-hint" aria-hidden="true">
                              滚动查看全部
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                      {perm.description ? (
                        <div className="zcode-approval-agent-note">
                          <span className="zcode-approval-agent-note-label">
                            Agent&apos;s note
                          </span>
                          <span>{perm.description}</span>
                        </div>
                      ) : null}
                      {perm.error ? (
                        <div className="chat-inline-error" role="alert">
                          {perm.error}
                        </div>
                      ) : null}

                      <div className="chat-inline-approval-footer">
                        <div className="chat-inline-approval-actions">
                          <button
                            type="button"
                            className={`chat-approval-btn-reject${isSubmitting ? ' zcode-approval-btn-dimmed' : ''}`}
                            disabled={isSubmitting}
                            onClick={() => onRespondPermission(turn.runId, perm, 'deny')}
                          >
                            拒绝
                          </button>
                          <button
                            type="button"
                            className="chat-approval-btn-approve"
                            disabled={isSubmitting}
                            onClick={() => onRespondPermission(turn.runId, perm, 'allow_once')}
                          >
                            {isSubmitting ? (
                              <Loader2 size={12} strokeWidth={2} className="thinking-row-spin" />
                            ) : (
                              <Check size={13} strokeWidth={2} />
                            )}
                            <span>允许本次</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </>
            );
          })()}

          {turn.errorMessage ? (
            <div className="composer-error-bar" role="alert">
              <ShieldAlert size={13} strokeWidth={1.75} />
              <span>{turn.errorMessage}</span>
            </div>
          ) : null}
        </div>
      </article>
    </div>
  );
}

/* ==========================================================================
   Live Real-API ChatCanvas
   ========================================================================== */

const VALID_NAV_SECTIONS: ReadonlySet<NavSection> = new Set([
  'chat',
  'approvals',
  'bots',
  'kb',
  'tables',
  'calendar',
  'meetings',
  'projects',
  'workflows',
  'devstudio',
  'extensions',
  'settings',
]);

type ComposerMenu = 'none' | 'attach' | 'cwd';

export interface LiveChatCanvasProps {
  conversation: ConversationSummary | null;
  onCreateConversation?: () => void;
  onJumpToApprovals?: (approvalId?: ApprovalId) => void;
  onOpenDocument?: (documentId: DocumentId) => void;
  onNavigateSection?: (section: NavSection) => void;
  onNavigateFdbUri?: (sourceUri: string) => void;
}

export function LiveChatCanvas({
  conversation,
  onCreateConversation,
  onJumpToApprovals,
  onOpenDocument,
  onNavigateSection,
  onNavigateFdbUri,
}: LiveChatCanvasProps) {
  const { activeSpaceId, spaces, isPluginEnabled, refreshConversations } =
    useAppState();
  const [previewCitation, setPreviewCitation] =
    useState<DocumentCitation | null>(null);
  const [startingStarterId, setStartingStarterId] = useState<string | null>(
    null,
  );
  const [composerMenu, setComposerMenu] = useState<ComposerMenu>('none');
  const [voiceStatus, setVoiceStatus] = useState<VoiceDictationStatus | null>(
    null,
  );
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);

  // Local Harness plugin state (Desktop runtime)
  const [localHarnesses, setLocalHarnesses] = useState<
    readonly EnabledLocalHarness[]
  >([]);
  const [selectedEngine, setSelectedEngine] = useState<string>('builtin');
  const [trustedFolders, setTrustedFolders] = useState<
    readonly TrustedFolderEntry[]
  >([]);
  const [selectedCwd, setSelectedCwd] = useState<string>('');
  const [localTurns, setLocalTurns] = useState<readonly LocalRunTurn[]>([]);
  const [activeLocalRunId, setActiveLocalRunId] = useState<string | null>(null);
  const [localRunError, setLocalRunError] = useState<string | null>(null);
  const engineTouchedRef = useRef(false);
  const activeLocalRunIdRef = useRef<string | null>(null);

  const desktop = isDesktopRuntime();

  useEffect(() => {
    activeLocalRunIdRef.current = activeLocalRunId;
  }, [activeLocalRunId]);

  const refreshLocalHarnesses = useCallback(async () => {
    if (!desktop) return;
    try {
      const { agents, defaultEngineId } = await loadEnabledLocalHarnesses();
      setLocalHarnesses(agents);
      setSelectedEngine((prev) => {
        if (prev !== 'builtin' && !agents.some((a) => a.id === prev)) {
          return defaultEngineId ?? 'builtin';
        }
        if (!engineTouchedRef.current && defaultEngineId) {
          return defaultEngineId;
        }
        return prev;
      });
    } catch {
      // Non-blocking: falls back to built-in assistant cleanly.
    }
  }, [desktop]);

  const refreshFolders = useCallback(async () => {
    if (!desktop) return;
    try {
      const folders = await listTrustedFolders();
      setTrustedFolders(folders);
      setSelectedCwd((prev) => {
        if (prev) return prev;
        return folders[0]?.path ?? '';
      });
    } catch {
      // Non-blocking: user can pick a directory at any time.
    }
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    void getVoiceDictationStatus()
      .then((res) => {
        if (!cancelled) setVoiceStatus(res);
      })
      .catch(() => {});
    void refreshLocalHarnesses();
    void refreshFolders();
    const unsubPrefs = subscribeLocalHarnessPrefsChanged(() => {
      void refreshLocalHarnesses();
    });
    return () => {
      cancelled = true;
      unsubPrefs();
    };
  }, [desktop, refreshFolders, refreshLocalHarnesses]);

  // Subscribe to live local harness run events & fallback notices.
  useEffect(() => {
    if (!desktop) return;
    const unsubRun = subscribeLocalHarnessRunEvents((ev) => {
      const runId = typeof ev.runId === 'string' ? ev.runId : '';
      if (!runId) return;
      setLocalTurns((prev) => {
        let matched = false;
        const next = prev.map((turn) => {
          if (turn.runId !== runId) return turn;
          matched = true;
          const updated = applyLocalRunEventToTurn(turn, ev);
          if (
            updated.status !== 'streaming' &&
            activeLocalRunIdRef.current === runId
          ) {
            setActiveLocalRunId(null);
          }
          return updated;
        });
        return matched ? next : prev;
      });
    });

    const unsubEdge = subscribeEdgeEvents((ev) => {
      const notice = extractFallbackNotice(ev);
      if (!notice) return;
      const targetRunId = notice.runId ?? activeLocalRunIdRef.current;
      if (!targetRunId) return;
      setLocalTurns((prev) =>
        prev.map((turn) =>
          turn.runId === targetRunId
            ? { ...turn, fallbackNotice: notice.message }
            : turn,
        ),
      );
    });

    return () => {
      unsubRun();
      unsubEdge();
    };
  }, [desktop]);

  const handleArtifactAction = (
    action: DeclarativeCardAction,
    spec: DeclarativeCardSpec,
  ) => {
    if (action.intent === 'hitl_write' || action.id.startsWith('hitl:')) {
      onJumpToApprovals?.();
      return;
    }
    if (action.id.startsWith('nav:')) {
      const target = action.id.slice('nav:'.length) as NavSection;
      if (target === 'approvals') {
        onJumpToApprovals?.();
      } else if (VALID_NAV_SECTIONS.has(target)) {
        onNavigateSection?.(target);
      }
      return;
    }
    const payloadUri =
      typeof action.payload?.uri === 'string' ? action.payload.uri : undefined;
    const candidateUri = payloadUri ?? spec.sourceUri;
    if (candidateUri && candidateUri.startsWith('fdb://')) {
      void navigator.clipboard?.writeText(candidateUri).catch(() => {});
    }
  };

  const {
    streamContainerRef,
    textareaRef,
    messages,
    loadingMessages,
    loadError,
    loadHistory,
    draft,
    replyTo,
    setReplyTo,
    handleQuoteMessage,
    isStreaming,
    streamError,
    clearStreamError,
    spaceDocs,
    citedDocs,
    removeCitedDoc,
    spaceSkills,
    activeSkill,
    setActiveSkill,
    slashOpen,
    skillPickerOpen,
    mentionOpen,
    filteredSlashOptions,
    clampedSlashIdx,
    clampedSkillIdx,
    filteredMentionDocs,
    clampedMentionIdx,
    closePopover,
    setPopoverActiveIdx,
    toggleSlashPopover,
    toggleSkillPicker,
    toggleMentionPicker,
    handleSelectSkill,
    handleSelectSlashOption,
    handleSelectMentionDoc,
    handleComposerChange,
    handleComposerCompositionStart,
    handleComposerCompositionEnd,
    handleComposerKeyDown,
    streamedToolTraces,
    streamedThinking,
    messageById,
    approvalById,
    unattachedApprovals,
    decidingId,
    decideErrors,
    handleDecideInline,
    handleStopStream,
    handleSend,
    queuedMessages,
    handleQueueDraft,
    handleRemoveQueued,
    handleClearQueued,
    showScrollBottom,
    scrollToBottom,
    handleStreamScroll,
    gatewayModels,
    recentModelKeys,
    currentModelSelectValue,
    handleModelSelectChange,
    reasoningEffort,
    supportedEffortLevels,
    setReasoningEffort,
    usedTokens,
    contextWindow,
  } = useChatCanvas(conversation);

  const isLocalEngineSelected = desktop && selectedEngine !== 'builtin';
  const activeHarness = useMemo(
    () => localHarnesses.find((h) => h.id === selectedEngine) ?? null,
    [localHarnesses, selectedEngine],
  );
  const conversationLocalTurns = useMemo(
    () =>
      conversation
        ? localTurns.filter((t) => t.conversationId === conversation.id)
        : [],
    [conversation, localTurns],
  );

  // Scroll ownership is managed exclusively by useSmartScrollAnchor (ResizeObserver
  // follows same-frame when pinned and never hijacks when the user scrolled up).

  const fillComposerDraft = (text: string) => {
    handleComposerChange({
      target: { value: text, selectionStart: text.length },
    } as ChangeEvent<HTMLTextAreaElement>);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(text.length, text.length);
    });
  };

  // Apply queued starter prompt immediately after creating a conversation from empty state.
  useEffect(() => {
    if (!conversation) return;
    const queued = pendingStarterPrompts.get(conversation.id);
    if (!queued) return;
    pendingStarterPrompts.delete(conversation.id);
    handleComposerChange({
      target: { value: queued, selectionStart: queued.length },
    } as ChangeEvent<HTMLTextAreaElement>);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(queued.length, queued.length);
    });
  }, [conversation, handleComposerChange, textareaRef]);

  const handleLaunchStarter = async (starter: StarterPrompt) => {
    if (startingStarterId) return;
    const targetSpaceId = activeSpaceId ?? spaces[0]?.id ?? null;
    if (!targetSpaceId) {
      onCreateConversation?.();
      return;
    }
    setStartingStarterId(starter.id);
    try {
      const created = await createConversation({
        space_id: targetSpaceId,
        title: starter.title,
      });
      pendingStarterPrompts.set(created.id, starter.prompt);
      await refreshConversations();
    } catch {
      onCreateConversation?.();
    } finally {
      setStartingStarterId(null);
    }
  };

  const handlePickCwd = async () => {
    setComposerMenu('none');
    const picked = await pickLocalDirectory();
    if (!picked) return;
    setSelectedCwd(picked);
    try {
      await grantFolderTrust({ path: picked, trustLevel: 'standard' });
      await refreshFolders();
    } catch {
      // Directory is still selected locally even if trust persistence fails.
    }
  };

  const handleSendLocalRun = async () => {
    if (!conversation || activeLocalRunId) return;
    const trimmed = draft.trim();
    if (!trimmed) return;

    const runId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const engineLabel = activeHarness?.label ?? selectedEngine;
    const targetCwd = selectedCwd.trim() || undefined;

    const newTurn: LocalRunTurn = {
      runId,
      conversationId: conversation.id,
      engineId: selectedEngine,
      engineLabel,
      cwd: targetCwd,
      prompt: trimmed,
      createdAt: new Date().toISOString(),
      status: 'streaming',
      content: '',
      thinking: '',
      toolSteps: [],
      diffPatches: [],
      permissions: [],
    };

    setLocalRunError(null);
    setActiveLocalRunId(runId);
    setLocalTurns((prev) => [...prev, newTurn]);
    handleComposerChange({
      target: { value: '', selectionStart: 0 },
    } as ChangeEvent<HTMLTextAreaElement>);
    requestAnimationFrame(() => scrollToBottom('smooth'));

    try {
      const started = await startLocalHarnessRun({
        runId,
        conversationId: conversation.id,
        engine: selectedEngine,
        prompt: trimmed,
        cwd: targetCwd,
        allowPersonalCliOptIn: true,
      });
      if (!started) {
        throw new Error('桌面本地引擎桥接暂不可用，请确认桌面端运行正常。');
      }
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : '启动本机引擎失败，请检查工作目录与引擎配置。';
      setActiveLocalRunId((prev) => (prev === runId ? null : prev));
      setLocalRunError(message);
      setLocalTurns((prev) =>
        prev.map((turn) =>
          turn.runId === runId
            ? { ...turn, status: 'failed', errorMessage: message }
            : turn,
        ),
      );
    }
  };

  const handleStopLocalRun = async () => {
    const runId = activeLocalRunId;
    if (!runId) return;
    setActiveLocalRunId(null);
    setLocalTurns((prev) =>
      prev.map((turn) =>
        turn.runId === runId && turn.status === 'streaming'
          ? { ...turn, status: 'cancelled' }
          : turn,
      ),
    );
    await cancelLocalHarnessRun(runId, 'user_cancelled');
  };

  const handleRespondLocalPermission = async (
    runId: string,
    permission: LocalRunPermissionItem,
    decision: 'allow_once' | 'deny',
  ) => {
    setLocalTurns((prev) =>
      prev.map((turn) =>
        turn.runId === runId
          ? {
              ...turn,
              permissions: turn.permissions.map((p) =>
                p.requestId === permission.requestId
                  ? { ...p, status: 'submitting', error: undefined }
                  : p,
              ),
            }
          : turn,
      ),
    );

    try {
      await respondLocalHarnessPermission({
        runId,
        requestId: permission.requestId,
        decision,
        nonce: permission.nonce,
      });
      const finalStatus = decision === 'deny' ? 'denied' : 'allowed';
      setLocalTurns((prev) =>
        prev.map((turn) =>
          turn.runId === runId
            ? {
                ...turn,
                permissions: turn.permissions.map((p) =>
                  p.requestId === permission.requestId
                    ? { ...p, status: finalStatus }
                    : p,
                ),
              }
            : turn,
        ),
      );
    } catch (err) {
      const msg =
        err instanceof Error && err.message ? err.message : '提交确认失败';
      setLocalTurns((prev) =>
        prev.map((turn) =>
          turn.runId === runId
            ? {
                ...turn,
                permissions: turn.permissions.map((p) =>
                  p.requestId === permission.requestId
                    ? { ...p, status: 'pending', error: msg }
                    : p,
                ),
              }
            : turn,
        ),
      );
    }
  };

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (
      isLocalEngineSelected &&
      !slashOpen &&
      !skillPickerOpen &&
      !mentionOpen &&
      e.key === 'Enter' &&
      !e.shiftKey
    ) {
      e.preventDefault();
      void handleSendLocalRun();
      return;
    }
    handleComposerKeyDown(e);
  };

  const handleVoiceClick = async () => {
    if (!desktop) {
      setVoiceNotice('离线语音听写仅在桌面客户端可用');
      return;
    }
    const latest = await getVoiceDictationStatus();
    setVoiceStatus(latest);
    if (!latest?.available) {
      setVoiceNotice('本机尚未启用离线语音听写，可在系统设置中开启');
    } else if (latest.active) {
      setVoiceNotice('离线听写正在监听中，说出的内容将自动写入当前工作区');
    } else {
      setVoiceNotice('离线听写已就绪，可使用桌面快捷键触发语音输入');
    }
  };

  const engineOptions = useMemo(
    () => [
      { value: 'builtin', label: '内置助手' },
      ...localHarnesses.map((h) => ({
        value: h.id,
        label: h.isDefault ? `${h.label}（默认）` : h.label,
      })),
    ],
    [localHarnesses],
  );

  if (!conversation) {
    const activeSpaceName =
      spaces.find((s) => s.id === activeSpaceId)?.name ??
      spaces[0]?.name ??
      '本地工作区';
    const botsAvailable =
      isPluginEnabled('core.bots') && Boolean(onNavigateSection);

    return (
      <div className="chat-canvas chat-canvas-empty">
        <div className="chat-empty-state">
          <CodyncAvatar
            seed={activeSpaceName}
            variant="room"
            size="lg"
            className="chat-empty-avatar"
          />

          <div className="chat-empty-heading">
            <h2 className="chat-empty-title">开始新协作</h2>
            <p className="chat-empty-desc">
              在「{activeSpaceName}」发起对话，直接编写代码、检索知识库或执行受控审批任务。
            </p>
          </div>

          <div
            className="chat-starter-grid"
            role="list"
            aria-label="快捷开场模板"
          >
            {STARTER_PROMPTS.map((starter) => {
              const isBusy = startingStarterId === starter.id;
              return (
                <button
                  key={starter.id}
                  type="button"
                  role="listitem"
                  className="chat-starter-card"
                  disabled={startingStarterId !== null}
                  onClick={() => void handleLaunchStarter(starter)}
                >
                  <span className="chat-starter-title">
                    {isBusy ? '正在创建会话…' : starter.title}
                  </span>
                  <span className="chat-starter-subtitle">
                    {starter.subtitle}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="chat-empty-actions">
            {onCreateConversation ? (
              <button
                type="button"
                className="chat-empty-cta"
                onClick={onCreateConversation}
              >
                <Plus size={15} strokeWidth={2} />
                <span>新建对话</span>
              </button>
            ) : null}
            {botsAvailable ? (
              <button
                type="button"
                className="chat-empty-secondary"
                onClick={() => onNavigateSection?.('bots')}
              >
                <Bot size={14} strokeWidth={1.75} />
                <span>多 Bot 协作</span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  const voiceTitle = !desktop
    ? '离线语音听写（桌面端可用）'
    : voiceStatus?.available
      ? voiceStatus.active
        ? '离线语音听写监听中'
        : '离线语音听写已就绪'
      : '离线语音听写未启用';

  const isAnyStreaming = isLocalEngineSelected
    ? activeLocalRunId !== null
    : isStreaming;

  const activeError = localRunError || streamError;

  return (
    <div className="chat-canvas">
      <div
        ref={streamContainerRef}
        className="chat-stream"
        onScroll={handleStreamScroll}
      >
        <div className="chat-stream-inner">
          {conversation.pending_approval_count > 0 ? (() => {
            const bannerCopy = conversation.pending_approval_title
              ? formatApprovalCopy({ title: conversation.pending_approval_title })
              : null;
            return (
              <div className="chat-approval-banner" role="status">
                <span className="chat-approval-banner-left">
                  <span className="chat-approval-dot" aria-hidden="true" />
                  <span className="truncate">
                    待审批：
                    {bannerCopy
                      ? bannerCopy.title
                      : `${conversation.pending_approval_count} 项操作等待确认`}
                  </span>
                  {bannerCopy?.toolName ? (
                    <code className="chat-approval-tool-code">
                      {bannerCopy.toolName}
                    </code>
                  ) : null}
                </span>
                {onJumpToApprovals ? (
                  <button
                    type="button"
                    className="chat-approval-link"
                    onClick={() => onJumpToApprovals()}
                  >
                    前往审批
                  </button>
                ) : null}
              </div>
            );
          })() : null}

          {loadingMessages &&
          messages.length === 0 &&
          conversationLocalTurns.length === 0 ? (
            <div className="chat-status-hint" role="status">
              正在加载会话消息…
            </div>
          ) : null}

          {loadError ? (
            <div className="chat-error-banner" role="alert">
              <span>{loadError}</span>
              <button
                type="button"
                className="chat-retry-btn"
                onClick={() => void loadHistory(conversation.id)}
              >
                <RefreshCw size={12} strokeWidth={1.75} />
                <span>重试</span>
              </button>
            </div>
          ) : null}

          {!loadingMessages &&
          !loadError &&
          messages.length === 0 &&
          conversationLocalTurns.length === 0 ? (
            <div className="chat-thread-welcome">
              <CodyncAvatar
                seed={
                  conversation.agent_name ||
                  conversation.title ||
                  conversation.id
                }
                variant="bot"
                size="lg"
              />
              <h3 className="chat-thread-welcome-title">
                {conversation.title || '新对话'}
              </h3>
              <p className="chat-thread-welcome-desc">
                {conversation.agent_name || '协作助手'}已就绪，输入下方消息或选择快捷开场。
              </p>
              <div className="chat-welcome-chips">
                {STARTER_PROMPTS.slice(0, 3).map((starter) => (
                  <button
                    key={starter.id}
                    type="button"
                    className="chat-welcome-chip"
                    onClick={() => fillComposerDraft(starter.prompt)}
                  >
                    {starter.title}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {messages.map((msg, index) => {
            const isUser = msg.role === 'user';
            const prevMsg = index > 0 ? messages[index - 1] : undefined;
            const showDivider = shouldShowTimeDivider(
              prevMsg?.created_at,
              msg.created_at,
            );
            const quotedMsg = msg.reply_to_id
              ? messageById.get(msg.reply_to_id)
              : undefined;
            const linkedApproval = msg.approval_id
              ? approvalById.get(msg.approval_id)
              : undefined;
            const msgCitations = extractCitations(msg.metadata_json);
            const persistedSteps = extractPersistedToolSteps(msg.metadata_json);
            const liveSteps = streamedToolTraces[msg.id];
            const persistedThinking = extractPersistedThinking(msg.metadata_json);
            const liveThinking = streamedThinking[msg.id];
            const thinkingContent = liveThinking?.content || persistedThinking?.content || '';
            const thinkingIsStreaming = Boolean(liveThinking?.isStreaming);
            const thinkingElapsedMs = liveThinking?.elapsedMs ?? persistedThinking?.elapsedMs;
            const msgToolSteps: ToolTraceStep[] =
              persistedSteps.length > 0
                ? persistedSteps.map((step, idx) => ({
                    ...step,
                    id: step.id ?? `${msg.id}-tool-${idx}`,
                    arguments:
                      step.arguments !== undefined
                        ? step.arguments
                        : liveSteps?.[idx]?.arguments,
                    duration_ms:
                      step.duration_ms !== undefined
                        ? step.duration_ms
                        : liveSteps?.[idx]?.duration_ms,
                  }))
                : (liveSteps ?? []);
            const { visibleSteps, bookkeepingSteps } = partitionToolSteps(msgToolSteps);

            const senderName =
              msg.author_name ||
              (isUser ? '我' : conversation.agent_name || '助手');

            return (
              <div key={msg.id} className="chat-turn-group">
                {showDivider ? (
                  <div className="chat-time-divider tabular-nums">
                    {formatTimeDivider(msg.created_at)}
                  </div>
                ) : null}

                <article
                  className={`chat-row ${isUser ? 'is-user' : 'is-agent'}`}
                >
                  {isUser ? (
                    <div className="chat-meta is-user-meta">
                      {msg.content.trim().length > 0 ? (
                        <button
                          type="button"
                          className="chat-quote-btn"
                          onClick={() =>
                            handleQuoteMessage({
                              messageId: msg.id,
                              author: senderName,
                              excerpt: msg.content
                                .replace(/\s+/g, ' ')
                                .slice(0, 90),
                            })
                          }
                        >
                          <CornerUpLeft size={12} strokeWidth={1.75} />
                          <span>引用</span>
                        </button>
                      ) : null}
                      <MemoryMessageSaveSlot spaceId={conversation.space_id} conversationId={conversation.id} messageId={msg.id} content={msg.content} />
                      <span className="chat-meta-time tabular-nums">
                        {formatMessageTime(msg.created_at)}
                      </span>
                    </div>
                  ) : (
                    <div className="chat-meta is-agent-meta">
                      <CodyncAvatar
                        seed={senderName || conversation.id}
                        size="sm"
                        variant="bot"
                      />
                      <span className="chat-meta-author">{senderName}</span>
                      <span className="chat-meta-time tabular-nums">
                        {formatMessageTime(msg.created_at)}
                      </span>
                      {msg.status === 'cancelled' ? (
                        <span className="chat-meta-tag">已停止</span>
                      ) : null}
                      {msg.status === 'failed' ? (
                        <span className="chat-meta-tag is-failed">失败</span>
                      ) : null}
                      {msg.content.trim().length > 0 ? (
                        <button
                          type="button"
                          className="chat-quote-btn"
                          onClick={() =>
                            handleQuoteMessage({
                              messageId: msg.id,
                              author: senderName,
                              excerpt: msg.content
                                .replace(/\s+/g, ' ')
                                .slice(0, 90),
                            })
                          }
                        >
                          <CornerUpLeft size={12} strokeWidth={1.75} />
                          <span>引用</span>
                        </button>
                      ) : null}
                      <MemoryMessageSaveSlot spaceId={conversation.space_id} conversationId={conversation.id} messageId={msg.id} content={msg.content} />
                      <MemoryCitationsSlot metadata={msg.metadata_json} onNavigateFdbUri={onNavigateFdbUri} onOpenDocument={onOpenDocument} onNavigateSection={onNavigateSection} />
                    </div>
                  )}

                  <div
                    className={`chat-bubble ${isUser ? 'is-user' : 'is-agent'}`}
                  >
                    {quotedMsg ? (
                      <div className="chat-quote-block">
                        <MessageSquareQuote
                          size={12}
                          strokeWidth={1.75}
                          className="chat-quote-icon"
                          aria-hidden="true"
                        />
                        <span className="chat-quote-excerpt truncate">
                          “
                          {quotedMsg.content.replace(/\s+/g, ' ').slice(0, 100)}
                          ”
                        </span>
                      </div>
                    ) : msg.reply_to_id ? (
                      <div className="chat-quote-block">
                        <MessageSquareQuote
                          size={12}
                          strokeWidth={1.75}
                          className="chat-quote-icon"
                          aria-hidden="true"
                        />
                        <span className="chat-quote-excerpt truncate">
                          引用消息
                        </span>
                      </div>
                    ) : null}

                    {!isUser && (thinkingContent || thinkingIsStreaming) ? (
                      <div data-toggles-row>
                        <ReasoningBlock
                          content={thinkingContent}
                          isStreaming={thinkingIsStreaming}
                          elapsedMs={thinkingElapsedMs}
                        />
                      </div>
                    ) : null}

                    {!isUser && visibleSteps.length > 0 ? (
                      <div data-toggles-row>
                        <ToolGroupBlock
                          steps={visibleSteps}
                          isStreaming={msg.status === 'streaming'}
                        />
                      </div>
                    ) : null}
                    {!isUser ? <MemoryBookkeepingSlot steps={bookkeepingSteps} /> : null}

                    {msg.content ? (
                      isUser ? (
                        <p className="chat-text">{msg.content}</p>
                      ) : (
                        <MarkdownText
                          content={msg.content}
                          isStreaming={msg.status === 'streaming'}
                          onArtifactAction={handleArtifactAction}
                        />
                      )
                    ) : msg.status === 'streaming' &&
                      visibleSteps.length === 0 &&
                      !thinkingContent &&
                      !thinkingIsStreaming ? (
                      <span
                        className="chat-streaming-indicator"
                        aria-label="正在生成"
                      >
                        <span className="chat-streaming-dot" />
                        <span className="chat-streaming-dot" />
                        <span className="chat-streaming-dot" />
                      </span>
                    ) : null}

                    {linkedApproval ? (
                      <InlineApprovalCard
                        approval={linkedApproval}
                        busy={decidingId === linkedApproval.id}
                        error={decideErrors[linkedApproval.id] ?? null}
                        onDecide={(id, decision) =>
                          void handleDecideInline(id, decision)
                        }
                        onJumpToApprovals={onJumpToApprovals}
                      />
                    ) : null}
                  </div>

                  {msgCitations.length > 0 ? (
                    <div
                      className={`chat-citation-row ${isUser ? 'is-user' : 'is-agent'}`}
                      aria-label="引用的知识库文档"
                    >
                      {msgCitations.map((citation) => (
                        <button
                          key={citation.document_id}
                          type="button"
                          className="chat-citation-pill"
                          title={citation.excerpt || citation.title}
                          onClick={() => {
                            if (isPluginEnabled('core.refinery')) {
                              setPreviewCitation(citation);
                            } else {
                              onOpenDocument?.(citation.document_id);
                            }
                          }}
                        >
                          <FileText
                            size={11}
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                          <span>{citation.title}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </article>
              </div>
            );
          })}

          {conversationLocalTurns.map((turn) => (
            <LocalRunTurnView
              key={turn.runId}
              turn={turn}
              onRespondPermission={(runId, perm, decision) =>
                void handleRespondLocalPermission(runId, perm, decision)
              }
              onArtifactAction={handleArtifactAction}
            />
          ))}

          {unattachedApprovals.map((item) => (
            <div key={item.id} className="chat-unattached-approval">
              <InlineApprovalCard
                approval={item}
                busy={decidingId === item.id}
                error={decideErrors[item.id] ?? null}
                onDecide={(id, decision) =>
                  void handleDecideInline(id, decision)
                }
                onJumpToApprovals={onJumpToApprovals}
              />
            </div>
          ))}
          <MemoryDreamStreamSlot spaceId={conversation.space_id} />
        </div>
      </div>

      {showScrollBottom ? (
        <div className="chat-scroll-bottom-wrap">
          <button
            type="button"
            className="chat-scroll-bottom-btn"
            onClick={() => scrollToBottom('smooth')}
          >
            <ArrowDown size={13} strokeWidth={2} />
            <span>回到底部</span>
          </button>
        </div>
      ) : null}

      <ZCodeComposer
        textareaRef={textareaRef}
        draftKey={conversation.id}
        value={draft}
        placeholder={
          isLocalEngineSelected
            ? `向本机 ${activeHarness?.label ?? selectedEngine} 发送任务，Enter 执行…`
            : '输入消息，/ 调用技能或工具，@ 引用知识库，Enter 发送…'
        }
        isStreaming={isAnyStreaming}
        hasOpenOverlay={
          composerMenu !== 'none' ||
          slashOpen ||
          skillPickerOpen ||
          mentionOpen ||
          Boolean(previewCitation)
        }
        models={gatewayModels}
        selectedModelKey={currentModelSelectValue}
        recentModelKeys={recentModelKeys}
        fallbackModelLabel={conversation.model_override ?? undefined}
        hideModelSelector={isLocalEngineSelected}
        onModelChange={handleModelSelectChange}
        reasoningEffort={reasoningEffort}
        supportedEffortLevels={supportedEffortLevels}
        onReasoningEffortChange={setReasoningEffort}
        usedTokens={usedTokens}
        contextWindow={contextWindow}
        queuedMessages={isLocalEngineSelected ? [] : queuedMessages}
        onRemoveQueued={handleRemoveQueued}
        onClearQueued={handleClearQueued}
        onChange={handleComposerChange}
        onCompositionStart={handleComposerCompositionStart}
        onCompositionEnd={handleComposerCompositionEnd}
        onKeyDown={handleTextareaKeyDown}
        onSubmit={() =>
          void (isLocalEngineSelected ? handleSendLocalRun() : handleSend())
        }
        onQueueSubmit={isLocalEngineSelected ? undefined : handleQueueDraft}
        onStop={() =>
          void (isLocalEngineSelected ? handleStopLocalRun() : handleStopStream())
        }
        popoverSlot={
          <>
            {slashOpen ? (
              <div
                className="composer-mention-popover"
                role="listbox"
                aria-label="选择斜杠命令或助手工具"
              >
                <div className="composer-mention-header">
                  <span>空间技能与斜杠命令</span>
                  <button
                    type="button"
                    className="composer-reply-close"
                    aria-label="关闭命令选择器"
                    onClick={closePopover}
                  >
                    <X size={12} strokeWidth={1.75} />
                  </button>
                </div>
                {filteredSlashOptions.length === 0 ? (
                  <div className="composer-mention-empty">
                    没有匹配的技能、命令或工具
                  </div>
                ) : (
                  <div className="composer-mention-list">
                    {filteredSlashOptions.map((opt, idx) => {
                      const isActive = idx === clampedSlashIdx;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          className={`composer-mention-item${isActive ? ' is-active' : ''}`}
                          onMouseEnter={() => setPopoverActiveIdx(idx)}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handleSelectSlashOption(opt);
                          }}
                        >
                          <span
                            className="composer-mention-icon"
                            aria-hidden="true"
                          >
                            {opt.skill ? (
                              <Sparkles size={13} strokeWidth={1.75} />
                            ) : opt.isBuiltin ? (
                              <ShieldCheck size={13} strokeWidth={1.75} />
                            ) : (
                              <Wrench size={13} strokeWidth={1.75} />
                            )}
                          </span>
                          <span className="composer-mention-body">
                            <span className="composer-slash-title-row">
                              <span className="composer-slash-cmd">
                                {opt.display}
                              </span>
                              <span
                                className={`composer-slash-badge is-${opt.riskLevel}`}
                              >
                                {opt.badge}
                              </span>
                            </span>
                            <span className="composer-mention-excerpt">
                              {opt.description}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}

            {skillPickerOpen ? (
              <div
                className="composer-mention-popover"
                role="listbox"
                aria-label="选择当前空间技能"
              >
                <div className="composer-mention-header">
                  <span>当前空间技能</span>
                  <button
                    type="button"
                    className="composer-reply-close"
                    aria-label="关闭技能选择器"
                    onClick={closePopover}
                  >
                    <X size={12} strokeWidth={1.75} />
                  </button>
                </div>
                {spaceSkills.length === 0 ? (
                  <div className="composer-mention-empty">
                    当前空间暂无已启用的技能，可前往「扩展中心」创建
                  </div>
                ) : (
                  <div className="composer-mention-list">
                    {spaceSkills.map((skill, idx) => {
                      const isActive = idx === clampedSkillIdx;
                      return (
                        <button
                          key={skill.id}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          className={`composer-mention-item${isActive ? ' is-active' : ''}`}
                          onMouseEnter={() => setPopoverActiveIdx(idx)}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handleSelectSkill(skill, draft.trim() === '/');
                          }}
                        >
                          <span
                            className="composer-mention-icon"
                            aria-hidden="true"
                          >
                            <Sparkles size={13} strokeWidth={1.75} />
                          </span>
                          <span className="composer-mention-body">
                            <span className="composer-slash-title-row">
                              <span className="composer-slash-cmd">
                                /{skill.slug}
                              </span>
                              <span className="composer-slash-badge is-read_only">
                                {skill.name}
                              </span>
                            </span>
                            {skill.description ? (
                              <span className="composer-mention-excerpt">
                                {skill.description}
                              </span>
                            ) : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}

            {mentionOpen ? (
              <div
                className="composer-mention-popover"
                role="listbox"
                aria-label="选择要引用的知识库文档"
              >
                <div className="composer-mention-header">
                  <span>引用当前空间知识库文档</span>
                  <button
                    type="button"
                    className="composer-reply-close"
                    aria-label="关闭文档选择器"
                    onClick={closePopover}
                  >
                    <X size={12} strokeWidth={1.75} />
                  </button>
                </div>
                {filteredMentionDocs.length === 0 ? (
                  <div className="composer-mention-empty">
                    {spaceDocs.length === 0
                      ? '当前空间暂无可引用的知识库文档'
                      : '没有匹配的知识库文档'}
                  </div>
                ) : (
                  <div className="composer-mention-list">
                    {filteredMentionDocs.slice(0, 8).map((doc, idx) => {
                      const isActive = idx === clampedMentionIdx;
                      return (
                        <button
                          key={doc.id}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          className={`composer-mention-item${isActive ? ' is-active' : ''}`}
                          onMouseEnter={() => setPopoverActiveIdx(idx)}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            handleSelectMentionDoc(doc);
                          }}
                        >
                          <span
                            className="composer-mention-icon"
                            aria-hidden="true"
                          >
                            {doc.kind === 'markdown' ? (
                              <FileText size={13} strokeWidth={1.75} />
                            ) : (
                              <File size={13} strokeWidth={1.75} />
                            )}
                          </span>
                          <span className="composer-mention-body">
                            <span className="composer-mention-title">
                              {doc.title}
                            </span>
                            {doc.excerpt ? (
                              <span className="composer-mention-excerpt">
                                {doc.excerpt}
                              </span>
                            ) : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}
          </>
        }
        bannerSlot={
          <>
            {activeError ? (
              <div className="composer-error-bar" role="alert">
                <ShieldAlert size={13} strokeWidth={1.75} />
                <span>{activeError}</span>
                <button
                  type="button"
                  className="composer-reply-close"
                  onClick={() => {
                    setLocalRunError(null);
                    clearStreamError();
                  }}
                  aria-label="关闭错误提示"
                >
                  <X size={12} strokeWidth={1.75} />
                </button>
              </div>
            ) : null}
            {voiceNotice ? (
              <div className="composer-reply-preview" role="status">
                <span className="composer-reply-text">{voiceNotice}</span>
                <button
                  type="button"
                  className="composer-reply-close"
                  onClick={() => setVoiceNotice(null)}
                  aria-label="关闭语音提示"
                >
                  <X size={12} strokeWidth={1.75} />
                </button>
              </div>
            ) : null}
          </>
        }
        topSlot={
          <>
            {replyTo ? (
              <div className="composer-reply-preview">
                <span className="composer-reply-text">
                  引用 {replyTo.author}：{replyTo.excerpt}
                </span>
                <button
                  type="button"
                  className="composer-reply-close"
                  onClick={() => setReplyTo(null)}
                  aria-label="取消引用"
                >
                  <X size={13} strokeWidth={1.75} />
                </button>
              </div>
            ) : null}

            {activeSkill || citedDocs.length > 0 ? (
              <div
                className="composer-citation-chips"
                aria-label="已附加技能与引用文档"
              >
                {activeSkill ? (
                  <span className="composer-skill-chip">
                    <Sparkles size={11} strokeWidth={1.75} aria-hidden="true" />
                    <span className="composer-skill-chip-slug">
                      /{activeSkill.slug}
                    </span>
                    <span className="composer-citation-chip-title">
                      {activeSkill.name}
                    </span>
                    <button
                      type="button"
                      className="composer-citation-chip-remove"
                      aria-label={`移除技能 /${activeSkill.slug}`}
                      onClick={() => setActiveSkill(null)}
                    >
                      <X size={11} strokeWidth={2} />
                    </button>
                  </span>
                ) : null}
                {citedDocs.map((doc) => (
                  <span key={doc.id} className="composer-citation-chip">
                    <span className="composer-citation-at" aria-hidden="true">
                      @
                    </span>
                    <span className="composer-citation-chip-title">
                      {doc.title}
                    </span>
                    <button
                      type="button"
                      className="composer-citation-chip-remove"
                      aria-label={`移除引用 ${doc.title}`}
                      onClick={() => removeCitedDoc(doc.id)}
                    >
                      <X size={11} strokeWidth={2} />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
          </>
        }
        leftActions={
          <>
            <Popover.Root
              open={composerMenu === 'attach'}
              onOpenChange={(open) =>
                setComposerMenu(open ? 'attach' : 'none')
              }
            >
              <Popover.Trigger
                className={`composer-plus-btn${composerMenu === 'attach' || slashOpen || skillPickerOpen || mentionOpen ? ' is-active' : ''}`}
                aria-label="添加上下文或命令"
                title="添加知识库引用、技能或命令"
              >
                <Plus size={15} strokeWidth={1.9} />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side="top" align="start" sideOffset={8}>
                  <Popover.Popup className="composer-attach-menu">
                    <button
                      type="button"
                      className="composer-attach-menu-item"
                      onClick={() => {
                        setComposerMenu('none');
                        toggleMentionPicker();
                      }}
                    >
                      <AtSign size={14} strokeWidth={1.75} />
                      <span>引用知识库文档</span>
                    </button>
                    <button
                      type="button"
                      className="composer-attach-menu-item"
                      onClick={() => {
                        setComposerMenu('none');
                        toggleSkillPicker();
                      }}
                    >
                      <Sparkles size={14} strokeWidth={1.75} />
                      <span>选用空间技能</span>
                    </button>
                    <button
                      type="button"
                      className="composer-attach-menu-item"
                      onClick={() => {
                        setComposerMenu('none');
                        toggleSlashPopover();
                      }}
                    >
                      <Terminal size={14} strokeWidth={1.75} />
                      <span>斜杠命令与工具</span>
                    </button>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>

            {desktop && localHarnesses.length > 0 ? (
              <Select
                ariaLabel="选择执行引擎"
                className="composer-select"
                value={selectedEngine}
                onChange={(val) => {
                  engineTouchedRef.current = true;
                  setSelectedEngine(val);
                  setLocalRunError(null);
                }}
                options={engineOptions}
              />
            ) : null}

            {isLocalEngineSelected ? (
              <Popover.Root
                open={composerMenu === 'cwd'}
                onOpenChange={(open) =>
                  setComposerMenu(open ? 'cwd' : 'none')
                }
              >
                <Popover.Trigger
                  className={`composer-cwd-pill${composerMenu === 'cwd' ? ' is-active' : ''}`}
                  aria-label="选择本机工作目录"
                  title={selectedCwd || '选择本机工作目录'}
                >
                  <FolderOpen size={13} strokeWidth={1.75} />
                  <span className="truncate">
                    {selectedCwd ? basenamePath(selectedCwd) : '工作目录'}
                  </span>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner side="top" align="start" sideOffset={8}>
                    <Popover.Popup className="composer-cwd-menu">
                      <div className="composer-cwd-header">本机工作目录</div>
                      {trustedFolders.length > 0 ? (
                        <div className="composer-cwd-list">
                          {trustedFolders.map((folder) => {
                            const isCurrent = selectedCwd === folder.path;
                            return (
                              <button
                                key={folder.path}
                                type="button"
                                className={`composer-cwd-option${isCurrent ? ' is-selected' : ''}`}
                                onClick={() => {
                                  setSelectedCwd(folder.path);
                                  setComposerMenu('none');
                                }}
                              >
                                <span className="composer-cwd-option-body">
                                  <span className="composer-cwd-option-name truncate">
                                    {folder.label || basenamePath(folder.path)}
                                  </span>
                                  <span className="composer-cwd-option-path truncate">
                                    {folder.path}
                                  </span>
                                </span>
                                {isCurrent ? (
                                  <Check size={13} strokeWidth={2} />
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="composer-cwd-empty">
                          暂无已授权目录，点击下方选择本机文件夹
                        </div>
                      )}
                      <div className="composer-cwd-divider" />
                      <button
                        type="button"
                        className="composer-attach-menu-item"
                        onClick={() => void handlePickCwd()}
                      >
                        <FolderPlus size={14} strokeWidth={1.75} />
                        <span>选择本机目录…</span>
                      </button>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>
            ) : null}
          </>
        }
        rightActions={
          <button
            type="button"
            className={`composer-voice-btn${voiceStatus?.active ? ' is-listening' : ''}`}
            aria-label={voiceTitle}
            title={voiceTitle}
            onClick={() => void handleVoiceClick()}
          >
            <Mic size={14} strokeWidth={1.75} />
          </button>
        }
      />

      {previewCitation ? (
        <SourcePreviewSheet
          open={Boolean(previewCitation)}
          onOpenChange={(open) => {
            if (!open) setPreviewCitation(null);
          }}
          spaceId={previewCitation.space_id}
          sourceUri={`fdb://${previewCitation.space_id}/kb/doc/${previewCitation.document_id}`}
          title={previewCitation.title}
          fallbackContent={previewCitation.excerpt}
          highlightExcerpt={previewCitation.excerpt}
          onOpenSource={
            onOpenDocument
              ? () => {
                  const docId = previewCitation.document_id;
                  setPreviewCitation(null);
                  onOpenDocument(docId);
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

export type ChatCanvasProps = LiveChatCanvasProps;

export function ChatCanvas(props: ChatCanvasProps) {
  return <LiveChatCanvas {...props} />;
}
