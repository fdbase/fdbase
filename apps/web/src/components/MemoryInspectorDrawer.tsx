import { useEffect, useState, type KeyboardEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Edit3,
  ExternalLink,
  FileCheck2,
  History,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  MemoryDriverKind,
  MemoryKind,
  MemoryTier,
  SpaceId,
} from '../api/types';
import {
  isMemoryEntryStale,
  useMemoryHub,
  type MemoryDreamRunStatus,
  type MemoryEntryWithStaleView,
  type MemoryPolicyPresetSlug,
  type MemoryWriteMode,
} from '../hooks/useMemoryHub';
import { BaseSwitch, Select, Sheet } from '../primitives';
import { MemoryConflictBox } from './MemoryConflictBox';
import { MemoryVersionsPanel } from './MemoryVersionsPanel';
import { humanizeDreamTriggerReason } from './chat/memoryInlineHelpers';
import './memory-inspector-drawer.css';

export interface MemoryInspectorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: SpaceId | null;
  spaceName?: string;
  onNavigateFdbUri?: (sourceUri: string) => void;
}

type InspectorTab = 'entries' | 'config';
type ExpandedOverviewPanel = 'none' | 'metrics' | 'dream_runs';

const KIND_OPTIONS: ReadonlyArray<{ id: MemoryKind; label: string }> = [
  { id: 'fact', label: '事实' },
  { id: 'preference', label: '偏好' },
  { id: 'decision', label: '决策' },
  { id: 'procedure', label: '流程' },
  { id: 'episode', label: '情景' },
];

const KIND_LABELS: Record<MemoryKind, string> = {
  fact: '事实',
  preference: '偏好',
  decision: '决策',
  procedure: '流程',
  episode: '情景',
};

const TIER_TABS: ReadonlyArray<{ id: 'all' | MemoryTier; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'hot_index', label: '热层索引' },
  { id: 'cold_note', label: '冷层主题' },
];

const TIER_OPTIONS: ReadonlyArray<{ value: MemoryTier; label: string }> = [
  { value: 'hot_index', label: '热层索引（开场注入）' },
  { value: 'cold_note', label: '冷层主题（按需召回）' },
];

const POLICY_PRESETS: ReadonlyArray<{
  slug: MemoryPolicyPresetSlug;
  title: string;
  badge: string;
  desc: string;
}> = [
  {
    slug: 'memory-default-personal',
    title: '个人私有默认（memory-default-personal）',
    badge: 'add_only_auto',
    desc: '低摩擦自动沉淀新增记忆，保留完整快照支持整轮一键撤销。',
  },
  {
    slug: 'memory-enterprise-strict',
    title: '团队共享严格合规（memory-enterprise-strict）',
    badge: 'hitl_batch',
    desc: '后台整理走单张批量 HITL 审批卡，严格脱敏并强制 fdb:// 溯源。',
  },
];

const WRITE_MODE_LABELS: Record<MemoryWriteMode, string> = {
  add_only_auto: '自动新增 + 可撤销',
  hitl_batch: '批量 HITL 审批',
  strict_hitl: '逐条严格审批',
};

const DREAM_STATUS_LABELS: Record<MemoryDreamRunStatus, string> = {
  completed: '已完成',
  pending_approval: '待审批',
  tripped: '已熔断',
  undone: '已撤销',
  failed: '失败',
};

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function parseTagsInput(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function formatProviderLabel(providerId: string): string {
  if (providerId === 'builtin.space' || providerId.startsWith('builtin')) {
    return 'Space 内置';
  }
  return 'MCP';
}

function formatMemoryTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return '0%';
  return `${Math.round(ratio * 100)}%`;
}

function formatPolicyLabel(slug: string, writeMode?: MemoryWriteMode): string {
  if (slug === 'memory-default-personal') {
    return '个人私有 · 自动新增';
  }
  if (slug === 'memory-enterprise-strict') {
    return '团队合规 · 批量审批';
  }
  if (writeMode) {
    return `${slug || '默认策略'} · ${WRITE_MODE_LABELS[writeMode]}`;
  }
  return slug || '默认内建策略';
}

type SourceUriAction =
  | { kind: 'fdb' }
  | { kind: 'http'; url: string }
  | { kind: 'copy' };

function hasUnsafeUriChars(value: string): boolean {
  if (/[\\<>"';`]/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function classifySourceUri(
  rawUri: string,
  hasFdbNavigator: boolean,
): SourceUriAction {
  const trimmed = rawUri.trim();
  if (hasFdbNavigator && trimmed.startsWith('fdb://')) {
    const lower = trimmed.toLowerCase();
    const unsafe =
      hasUnsafeUriChars(trimmed) ||
      lower.includes('%2e') ||
      lower.includes('%2f') ||
      lower.includes('%5c') ||
      lower.includes('..');
    if (!unsafe) {
      const [pathPart] = trimmed.slice('fdb://'.length).split('#', 2);
      const segs = pathPart.split('/').filter(Boolean);
      const isManual =
        segs.length >= 2 && segs[1].toLowerCase() === 'manual';
      if (segs.length >= 3 && !isManual) {
        return { kind: 'fdb' };
      }
    }
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { kind: 'http', url: parsed.toString() };
      }
    } catch {
      // Fall back to copy for malformed URLs.
    }
  }
  return { kind: 'copy' };
}

export function MemoryInspectorDrawer({
  open,
  onOpenChange,
  spaceId,
  spaceName,
  onNavigateFdbUri,
}: MemoryInspectorDrawerProps) {
  const hub = useMemoryHub({ open, spaceId });

  const [activeTab, setActiveTab] = useState<InspectorTab>('entries');
  const [expandedOverview, setExpandedOverview] =
    useState<ExpandedOverviewPanel>('none');
  const [searchInput, setSearchInput] = useState('');
  const [staleOnly, setStaleOnly] = useState(false);
  const [showIngestForm, setShowIngestForm] = useState(false);

  // Ingest form state
  const defaultSourceUri = spaceId
    ? `fdb://${spaceId}/manual/note`
    : 'fdb://default/manual/note';
  const [newContent, setNewContent] = useState('');
  const [newKind, setNewKind] = useState<MemoryKind>('fact');
  const [newTier, setNewTier] = useState<MemoryTier>('cold_note');
  const [newTopicPath, setNewTopicPath] = useState('');
  const [newSourceUri, setNewSourceUri] = useState(defaultSourceUri);
  const [newSourceLabel, setNewSourceLabel] = useState('');
  const [newTags, setNewTags] = useState('');

  // Inline edit / forget / versions / dream undo / copy state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editKind, setEditKind] = useState<MemoryKind>('fact');
  const [editTier, setEditTier] = useState<MemoryTier>('cold_note');
  const [editTopicPath, setEditTopicPath] = useState('');
  const [editTags, setEditTags] = useState('');
  const [confirmForgetId, setConfirmForgetId] = useState<string | null>(null);
  const [confirmUndoRunId, setConfirmUndoRunId] = useState<string | null>(null);
  const [versionsEntryId, setVersionsEntryId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Driver, policy & RTBF form state
  const [draftDriver, setDraftDriver] =
    useState<MemoryDriverKind>('builtin.space');
  const [draftMcpServerId, setDraftMcpServerId] = useState('');
  const [draftSkillSlug, setDraftSkillSlug] = useState('');
  const [rtbfSubject, setRtbfSubject] = useState('');

  useEffect(() => {
    setNewSourceUri(
      spaceId ? `fdb://${spaceId}/manual/note` : 'fdb://default/manual/note',
    );
    setEditingId(null);
    setConfirmForgetId(null);
    setConfirmUndoRunId(null);
    setVersionsEntryId(null);
    setStaleOnly(false);
  }, [spaceId]);

  useEffect(() => {
    if (!hub.config) return;
    setDraftDriver(hub.config.active_driver);
    setDraftMcpServerId(hub.config.mcp_server_id ?? '');
    setDraftSkillSlug(hub.config.strategy_skill_slug ?? '');
  }, [hub.config]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void hub.runRecall(searchInput);
    } else if (event.key === 'Escape' && searchInput) {
      event.preventDefault();
      setSearchInput('');
      hub.clearRecall();
    }
  };

  const handleIngestSubmit = async () => {
    const content = newContent.trim();
    const sourceUri = newSourceUri.trim() || defaultSourceUri;
    if (!content) return;
    const ok = await hub.ingest({
      content,
      kind: newKind,
      tier: newTier,
      topic_path: newTopicPath.trim() || null,
      source_uri: sourceUri,
      source_label: newSourceLabel.trim() || null,
      tags: parseTagsInput(newTags),
    });
    if (ok) {
      setNewContent('');
      setNewTopicPath('');
      setNewSourceLabel('');
      setNewTags('');
      setNewSourceUri(defaultSourceUri);
      setShowIngestForm(false);
    }
  };

  const handleIngestKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void handleIngestSubmit();
    }
  };

  const startEdit = (entry: MemoryEntryWithStaleView) => {
    setConfirmForgetId(null);
    setVersionsEntryId(null);
    setEditingId(entry.id);
    setEditContent(entry.content);
    setEditKind(entry.kind);
    setEditTier(entry.tier ?? 'cold_note');
    setEditTopicPath(entry.topic_path ?? '');
    setEditTags(entry.tags.join(', '));
  };

  const cancelEdit = () => {
    if (hub.conflict && hub.conflict.entryId === editingId) {
      hub.dismissConflict();
    }
    setEditingId(null);
  };

  const handleSaveEdit = async (entryId: string) => {
    const content = editContent.trim();
    if (!content) return;
    const ok = await hub.updateEntry(entryId, {
      content,
      kind: editKind,
      tier: editTier,
      topic_path: editTopicPath.trim(),
      tags: parseTagsInput(editTags),
    });
    if (ok) {
      setEditingId(null);
    }
  };

  const handleEditKeyDown = (
    entryId: string,
    event: KeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void handleSaveEdit(entryId);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelEdit();
    }
  };

  const handleToggleVersions = (entryId: string) => {
    if (versionsEntryId === entryId) {
      setVersionsEntryId(null);
      return;
    }
    setConfirmForgetId(null);
    setVersionsEntryId(entryId);
    void hub.loadVersions(entryId);
  };

  const handleConfirmForget = async (entryId: string) => {
    const ok = await hub.forgetEntry(entryId);
    if (ok) {
      setConfirmForgetId(null);
      if (editingId === entryId) {
        setEditingId(null);
      }
      if (versionsEntryId === entryId) {
        setVersionsEntryId(null);
      }
    }
  };

  const handleConfirmUndoRun = async (runId: string) => {
    const ok = await hub.undoDreamRun(runId);
    if (ok) {
      setConfirmUndoRunId(null);
    }
  };

  const handleCopyProvenance = async (entryId: string, sourceUri: string) => {
    try {
      await navigator.clipboard.writeText(sourceUri);
      setCopiedId(entryId);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === entryId ? null : prev));
      }, 1500);
    } catch {
      // Clipboard may be unavailable in insecure contexts.
    }
  };

  const handleSaveConfig = async () => {
    await hub.saveConfig({
      active_driver: draftDriver,
      mcp_server_id:
        draftDriver === 'mcp' ? draftMcpServerId.trim() || null : null,
      strategy_skill_slug: draftSkillSlug.trim() || null,
    });
  };

  const handleExportRtbf = async () => {
    const subject = rtbfSubject.trim();
    if (!subject) return;
    await hub.exportRtbfProof({ subject_identifier: subject });
  };

  const handleRtbfKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleExportRtbf();
    }
  };

  const baseDisplayItems: Array<{
    entry: MemoryEntryWithStaleView;
    score?: number;
    matchedVia?: string;
  }> = hub.recallHits
    ? hub.recallHits
        .filter(
          (hit) =>
            hub.tierFilter === 'all' || hit.entry.tier === hub.tierFilter,
        )
        .map((hit) => ({
          entry: hit.entry as MemoryEntryWithStaleView,
          score: hit.score,
          matchedVia: hit.matched_via,
        }))
    : hub.entries.map((entry) => ({ entry }));

  const displayItems = staleOnly
    ? baseDisplayItems.filter(({ entry }) => isMemoryEntryStale(entry))
    : baseDisplayItems;

  const isSavingIngest =
    hub.phase.kind === 'saving' && hub.phase.action === 'ingest';
  const isSavingConfig =
    hub.phase.kind === 'saving' && hub.phase.action === 'config';
  const isSavingPolicy =
    hub.phase.kind === 'saving' && hub.phase.action === 'policy';
  const isExportingRtbf =
    hub.phase.kind === 'saving' && hub.phase.action === 'rtbf_export';

  const hotCap = hub.policy?.hot_token_cap ?? hub.config?.hot_token_cap ?? 1200;
  const hotTokens = hub.hotTokenUsage;
  const isHotOverBudget = hotTokens > hotCap;

  const activePolicySlug =
    hub.policy?.policy_slug ?? hub.config?.strategy_skill_slug ?? '';
  const policyBadgeText = formatPolicyLabel(
    activePolicySlug,
    hub.policy?.write_mode,
  );

  const sheetDescription = spaceId
    ? `${spaceName || spaceId} · ${hub.activeDriver === 'mcp' ? '外部 MCP 驱动' : 'Space 内置驱动'}`
    : '请先选择或创建工作空间';

  const toggleOverviewPanel = (target: 'metrics' | 'dream_runs') => {
    setExpandedOverview((prev) => (prev === target ? 'none' : target));
  };

  return (
    <Sheet
      side="right"
      open={open}
      onOpenChange={onOpenChange}
      title="空间记忆"
      description={sheetDescription}
    >
      <div className="mem-drawer-root">
        {/* 2-Tab Switcher */}
        <div
          className="mem-tab-bar"
          role="tablist"
          aria-label="空间记忆功能切换"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'entries'}
            className={`mem-tab-btn tone-focus${activeTab === 'entries' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('entries')}
          >
            记忆清单
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'config'}
            className={`mem-tab-btn tone-focus${activeTab === 'config' ? ' is-active' : ''}`}
            onClick={() => {
              setActiveTab('config');
              setExpandedOverview('none');
            }}
          >
            驱动与策略
          </button>
        </div>

        {/* Space Policy Badge + Stale Summary + Collapsible Metrics / Dream Logs Triggers */}
        {spaceId ? (
          <div className="mem-meta-strip">
            <span
              className="mem-policy-tag"
              title={activePolicySlug || '默认内建策略'}
            >
              {policyBadgeText}
            </span>
            {hub.staleCount > 0 ? (
              <span
                className="mem-stale-summary-pill tabular-nums"
                title="关联来源已变更或删除，建议复核"
              >
                <AlertTriangle size={11} strokeWidth={1.9} aria-hidden="true" />
                <span>{hub.staleCount} 条标脏</span>
              </span>
            ) : null}
            <div className="mem-meta-strip-actions">
              <button
                type="button"
                className={`mem-mini-toggle tone-focus${expandedOverview === 'metrics' ? ' is-active' : ''}`}
                aria-expanded={expandedOverview === 'metrics'}
                onClick={() => toggleOverviewPanel('metrics')}
              >
                <Activity size={11} strokeWidth={1.8} aria-hidden="true" />
                <span>北极星指标</span>
                {expandedOverview === 'metrics' ? (
                  <ChevronDown size={11} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  <ChevronRight size={11} strokeWidth={1.8} aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                className={`mem-mini-toggle tone-focus${expandedOverview === 'dream_runs' ? ' is-active' : ''}`}
                aria-expanded={expandedOverview === 'dream_runs'}
                onClick={() => toggleOverviewPanel('dream_runs')}
              >
                <Sparkles size={11} strokeWidth={1.8} aria-hidden="true" />
                <span className="tabular-nums">
                  整理日志 ({hub.dreamRuns.length})
                </span>
                {expandedOverview === 'dream_runs' ? (
                  <ChevronDown size={11} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  <ChevronRight size={11} strokeWidth={1.8} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
        ) : null}

        {/* E7 Collapsible 5 North-Star Metrics Overview */}
        {spaceId && expandedOverview === 'metrics' ? (
          <section
            className="mem-overview-card"
            aria-label="5 项记忆北极星指标概览"
          >
            <div className="mem-overview-head">
              <span className="mem-overview-title">5 项北极星健康指标</span>
              <button
                type="button"
                className="mem-banner-close tone-focus"
                aria-label="收起北极星指标"
                onClick={() => setExpandedOverview('none')}
              >
                <X size={12} strokeWidth={1.8} />
              </button>
            </div>
            {hub.northStarMetrics ? (
              <dl className="mem-metrics-grid">
                <div className="mem-metric-cell">
                  <dt className="mem-metric-label">召回 Top-5 命中</dt>
                  <dd className="mem-metric-value tabular-nums">
                    {formatPercent(hub.northStarMetrics.recall_top5_hit_rate)}
                  </dd>
                  <span className="mem-metric-sub tabular-nums">
                    二次追问 {formatPercent(hub.northStarMetrics.follow_up_reask_rate)}
                  </span>
                </div>
                <div className="mem-metric-cell">
                  <dt className="mem-metric-label">写前误拒率</dt>
                  <dd className="mem-metric-value tabular-nums">
                    {formatPercent(hub.northStarMetrics.prewrite_false_reject_rate)}
                  </dd>
                  <span className="mem-metric-sub">越低越健康</span>
                </div>
                <div className="mem-metric-cell">
                  <dt className="mem-metric-label">热层 Token 水位</dt>
                  <dd className="mem-metric-value tabular-nums">
                    {formatPercent(hub.northStarMetrics.avg_hot_tier_utilization)}
                  </dd>
                  <span className="mem-metric-sub tabular-nums">
                    超限截断 {hub.northStarMetrics.hot_tier_truncation_events} 次
                  </span>
                </div>
                <div className="mem-metric-cell">
                  <dt className="mem-metric-label">Prompt Cache 命中</dt>
                  <dd className="mem-metric-value tabular-nums">
                    {formatPercent(hub.northStarMetrics.prompt_cache_hit_rate)}
                  </dd>
                  <span className="mem-metric-sub">开场冻结收益</span>
                </div>
                <div className="mem-metric-cell">
                  <dt className="mem-metric-label">Dream 提案采纳</dt>
                  <dd className="mem-metric-value tabular-nums">
                    {formatPercent(
                      hub.northStarMetrics.dream_proposal_acceptance_rate,
                    )}
                  </dd>
                  <span className="mem-metric-sub tabular-nums">
                    撤销率 {formatPercent(hub.northStarMetrics.dream_run_undo_rate)}
                  </span>
                </div>
              </dl>
            ) : (
              <p className="mem-overview-empty">
                暂无北极星遥测样本，产生召回与后台整理后将自动聚合。
              </p>
            )}
          </section>
        ) : null}

        {/* M2 / M3 Collapsible Dream Run Logs + One-Click Undo */}
        {spaceId && expandedOverview === 'dream_runs' ? (
          <section
            className="mem-overview-card"
            aria-label="Dream 后台整理运行日志"
          >
            <div className="mem-overview-head">
              <span className="mem-overview-title">后台整理（Dream）日志</span>
              <button
                type="button"
                className="mem-banner-close tone-focus"
                aria-label="收起后台整理日志"
                onClick={() => setExpandedOverview('none')}
              >
                <X size={12} strokeWidth={1.8} />
              </button>
            </div>
            {hub.dreamRuns.length === 0 ? (
              <p className="mem-overview-empty">
                当前空间暂无后台整理运行记录。
              </p>
            ) : (
              <ul className="mem-dream-runs-list">
                {hub.dreamRuns.map((run) => {
                  const isUndoing =
                    hub.phase.kind === 'saving' &&
                    hub.phase.action === 'dream_undo' &&
                    hub.phase.targetId === run.id;
                  const canUndo =
                    run.status === 'completed' && !run.undo_applied_at;
                  const isConfirmingUndo = confirmUndoRunId === run.id;

                  return (
                    <li key={run.id} className="mem-dream-run-item">
                      <div className="mem-dream-run-head">
                        <div className="mem-entry-badges">
                          <span
                            className={`mem-dream-run-status${
                              run.status === 'tripped' ||
                              run.status === 'failed'
                                ? ' is-danger'
                                : run.status === 'pending_approval'
                                  ? ' is-attention'
                                  : ''
                            }`}
                          >
                            {DREAM_STATUS_LABELS[run.status]}
                          </span>
                          <span className="mem-rev-badge tabular-nums">
                            合入 {run.applied_count}/{run.proposed_count}
                          </span>
                        </div>
                        <div className="mem-dream-run-head-right">
                          <span className="mem-timestamp tabular-nums">
                            {formatMemoryTime(run.created_at)}
                          </span>
                          {canUndo && !isConfirmingUndo ? (
                            <button
                              type="button"
                              className="mem-dream-undo-btn tone-focus"
                              disabled={isUndoing}
                              onClick={() => setConfirmUndoRunId(run.id)}
                            >
                              <RotateCcw size={11} strokeWidth={1.8} aria-hidden="true" />
                              <span>一键撤销</span>
                            </button>
                          ) : null}
                        </div>
                      </div>
                      <p className="mem-dream-run-meta">
                        触发：{humanizeDreamTriggerReason(run.trigger_reason)}
                        {run.trip_reason ? ` · 熔断：${run.trip_reason}` : ''}
                      </p>
                      {canUndo && isConfirmingUndo ? (
                        <div className="mem-dream-run-footer">
                          <div className="mem-version-confirm">
                            <span className="mem-version-confirm-prompt">
                              确认整轮回滚本轮整理变更？
                            </span>
                            <button
                              type="button"
                              className="mem-ghost-btn tone-focus"
                              disabled={isUndoing}
                              onClick={() => setConfirmUndoRunId(null)}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="mem-danger-btn tone-focus"
                              disabled={isUndoing}
                              onClick={() => void handleConfirmUndoRun(run.id)}
                            >
                              {isUndoing ? '撤销中…' : '确认撤销'}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ) : null}

        {hub.phase.kind === 'error' ? (
          <div className="mem-banner is-error" role="alert">
            <span>{hub.phase.message}</span>
            <button
              type="button"
              className="mem-banner-close tone-focus"
              aria-label="关闭错误提示"
              onClick={hub.clearFeedback}
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {hub.phase.kind === 'notice' ? (
          <div className="mem-banner is-notice" role="status">
            <span>{hub.phase.message}</span>
            <button
              type="button"
              className="mem-banner-close tone-focus"
              aria-label="关闭提示"
              onClick={hub.clearFeedback}
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {!spaceId ? (
          <div className="mem-empty-state">
            当前未选定空间，切换到任意空间后即可查看与管理空间记忆。
          </div>
        ) : activeTab === 'entries' ? (
          <>
            {/* Recall Search Bar */}
            <div className="mem-search-row">
              <div className="mem-search-box">
                <Search
                  size={14}
                  strokeWidth={1.75}
                  className="mem-search-icon"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  className="mem-search-input"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  placeholder="召回检索空间记忆，按 Enter 查询…"
                  aria-label="检索空间记忆"
                />
                {searchInput || hub.recallHits ? (
                  <button
                    type="button"
                    className="mem-search-clear tone-focus"
                    aria-label="清空检索"
                    onClick={() => {
                      setSearchInput('');
                      hub.clearRecall();
                    }}
                  >
                    <X size={12} strokeWidth={1.8} />
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                className="mem-toggle-ingest-btn tone-focus"
                aria-expanded={showIngestForm}
                onClick={() => setShowIngestForm((prev) => !prev)}
              >
                <Plus size={13} strokeWidth={1.9} />
                <span>记录新记忆</span>
              </button>
            </div>

            {/* Tier Filter Tabs + Hot-Layer Token Budget */}
            <div className="mem-tier-row">
              <div
                className="mem-tier-tabs"
                role="tablist"
                aria-label="按热冷分层筛选"
              >
                {TIER_TABS.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={hub.tierFilter === tab.id}
                    className={`mem-tier-tab tone-focus${hub.tierFilter === tab.id ? ' is-active' : ''}`}
                    onClick={() => hub.setTierFilter(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <span
                className={`mem-budget-pill tabular-nums${isHotOverBudget ? ' is-over' : ''}`}
                title="热层索引开场注入 Token 预算"
              >
                {hotTokens} / {hotCap} tokens
              </span>
            </div>

            {/* Kind Filter Chips */}
            <div
              className="mem-filter-chips"
              role="group"
              aria-label="按记忆类型筛选"
            >
              <button
                type="button"
                className={`mem-chip tone-focus${hub.kindFilter === 'all' ? ' is-active' : ''}`}
                onClick={() => hub.setKindFilter('all')}
              >
                全部
              </button>
              {KIND_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`mem-chip tone-focus${hub.kindFilter === opt.id ? ' is-active' : ''}`}
                  onClick={() => hub.setKindFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={staleOnly}
                className={`mem-chip mem-chip-stale tone-focus tabular-nums${staleOnly ? ' is-active' : ''}`}
                onClick={() => setStaleOnly((prev) => !prev)}
              >
                <AlertTriangle size={11} strokeWidth={1.9} aria-hidden="true" />
                <span>仅看标脏 ({hub.staleCount})</span>
              </button>
            </div>

            {/* Collapsible Ingest Form */}
            {showIngestForm ? (
              <div className="mem-ingest-card">
                <div className="mem-form-grid">
                  <div className="mem-form-row">
                    <label className="mem-field-label" htmlFor="mem-new-kind">
                      类型
                    </label>
                    <Select
                      id="mem-new-kind"
                      ariaLabel="记忆类型"
                      className="mem-select"
                      value={newKind}
                      onChange={(nextKind) =>
                        setNewKind(nextKind as MemoryKind)
                      }
                      options={KIND_OPTIONS.map((opt) => ({
                        value: opt.id,
                        label: opt.label,
                      }))}
                      disabled={isSavingIngest}
                    />
                  </div>
                  <div className="mem-form-row">
                    <label className="mem-field-label" htmlFor="mem-new-tier">
                      分层
                    </label>
                    <Select
                      id="mem-new-tier"
                      ariaLabel="记忆分层"
                      className="mem-select"
                      value={newTier}
                      onChange={(nextTier) =>
                        setNewTier(nextTier as MemoryTier)
                      }
                      options={TIER_OPTIONS.map((opt) => ({
                        value: opt.value,
                        label: opt.label,
                      }))}
                      disabled={isSavingIngest}
                    />
                  </div>
                </div>

                <textarea
                  className="mem-textarea"
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                  onKeyDown={handleIngestKeyDown}
                  placeholder="输入要沉淀到当前空间的事实、偏好、决策或流程…"
                  aria-label="记忆内容"
                  disabled={isSavingIngest}
                />

                <div className="mem-form-row">
                  <label className="mem-field-label" htmlFor="mem-new-topic">
                    主题路径（可选）
                  </label>
                  <input
                    id="mem-new-topic"
                    type="text"
                    className="mem-input mem-mono"
                    value={newTopicPath}
                    onChange={(e) => setNewTopicPath(e.target.value)}
                    placeholder="如 decisions/auth 或 reference/infra"
                    disabled={isSavingIngest}
                  />
                </div>

                <div className="mem-form-row">
                  <label className="mem-field-label" htmlFor="mem-source-uri">
                    溯源门牌（必填）
                  </label>
                  <input
                    id="mem-source-uri"
                    type="text"
                    className="mem-input mem-mono"
                    value={newSourceUri}
                    onChange={(e) => setNewSourceUri(e.target.value)}
                    placeholder={defaultSourceUri}
                    disabled={isSavingIngest}
                  />
                </div>

                <div className="mem-form-grid">
                  <input
                    type="text"
                    className="mem-input"
                    value={newSourceLabel}
                    onChange={(e) => setNewSourceLabel(e.target.value)}
                    placeholder="来源说明（可选）"
                    aria-label="来源说明"
                    disabled={isSavingIngest}
                  />
                  <input
                    type="text"
                    className="mem-input"
                    value={newTags}
                    onChange={(e) => setNewTags(e.target.value)}
                    placeholder="标签，逗号分隔（可选）"
                    aria-label="标签"
                    disabled={isSavingIngest}
                  />
                </div>

                <div className="mem-form-actions">
                  <button
                    type="button"
                    className="mem-ghost-btn tone-focus"
                    onClick={() => setShowIngestForm(false)}
                    disabled={isSavingIngest}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="mem-primary-btn tone-focus"
                    disabled={
                      isSavingIngest ||
                      !newContent.trim() ||
                      !newSourceUri.trim()
                    }
                    onClick={() => void handleIngestSubmit()}
                  >
                    {isSavingIngest ? '写入中…' : '保存记忆'}
                  </button>
                </div>
              </div>
            ) : null}

            {/* Recall Status & External Fallback Notice */}
            {hub.recallHits ? (
              <div className="mem-recall-meta">
                <span className="tabular-nums">
                  召回「{hub.recallQuery}」命中 {displayItems.length} 条
                </span>
                <button
                  type="button"
                  className="mem-link-btn tone-focus"
                  onClick={() => {
                    setSearchInput('');
                    hub.clearRecall();
                  }}
                >
                  返回全部
                </button>
              </div>
            ) : null}

            {hub.externalFallbackNotice ? (
              <div className="mem-fallback-notice">
                {hub.externalFallbackNotice}
              </div>
            ) : null}

            {/* Memory Entries List */}
            <div className="mem-list">
              {hub.phase.kind === 'loading' && displayItems.length === 0 ? (
                <div className="mem-empty-state" role="status">
                  正在加载空间记忆…
                </div>
              ) : displayItems.length === 0 ? (
                <div className="mem-empty-state">
                  {staleOnly
                    ? '当前筛选下暂无已标脏待复核的记忆条目。'
                    : hub.recallHits
                      ? '未召回匹配的记忆条目，请尝试调整关键词。'
                      : '当前筛选下暂无记忆条目，点击上方「记录新记忆」即可沉淀。'}
                </div>
              ) : (
                displayItems.map(({ entry, score, matchedVia }) => {
                  const isEditing = editingId === entry.id;
                  const isConfirmingForget = confirmForgetId === entry.id;
                  const isShowingVersions = versionsEntryId === entry.id;
                  const isStale = isMemoryEntryStale(entry);
                  const visibleTags = isStale
                    ? entry.tags.filter(
                        (tag) => tag.trim().toLowerCase() !== 'stale',
                      )
                    : entry.tags;
                  const isBusy =
                    hub.phase.kind === 'saving' &&
                    hub.phase.targetId === entry.id;
                  const isRestoring =
                    hub.phase.kind === 'saving' &&
                    hub.phase.action === 'restore' &&
                    hub.phase.targetId === entry.id;
                  const activeConflict =
                    hub.conflict && hub.conflict.entryId === entry.id
                      ? hub.conflict
                      : null;

                  return (
                    <article key={entry.id} className="mem-entry-card">
                      <div className="mem-entry-head">
                        <div className="mem-entry-badges">
                          <span
                            className={`mem-tier-badge${entry.tier === 'hot_index' ? ' is-hot' : ''}`}
                          >
                            {entry.tier === 'hot_index' ? '热层' : '冷层'}
                          </span>
                          <span className="mem-kind-badge">
                            {KIND_LABELS[entry.kind]}
                          </span>
                          <span className="mem-rev-badge tabular-nums">
                            v{entry.version_rev ?? 1}
                          </span>
                          <span className="mem-provider-badge">
                            {formatProviderLabel(entry.provider_id)}
                          </span>
                          {isStale ? (
                            <span
                              className="mem-stale-badge"
                              title={
                                entry.stale_reason ??
                                '来源文档或表格记录已变更，请复核'
                              }
                            >
                              <AlertTriangle
                                size={11}
                                strokeWidth={1.9}
                                aria-hidden="true"
                              />
                              <span>已标脏 · 待复核</span>
                            </span>
                          ) : null}
                          {entry.topic_path ? (
                            <span
                              className="mem-topic-pill mem-mono"
                              title={entry.topic_path}
                            >
                              {entry.topic_path}
                            </span>
                          ) : null}
                          {score !== undefined ? (
                            <span
                              className="mem-score-badge tabular-nums"
                              title={matchedVia}
                            >
                              {Math.round(score * 100)}%
                            </span>
                          ) : null}
                        </div>
                        <span className="mem-timestamp tabular-nums">
                          {formatMemoryTime(entry.updated_at)}
                        </span>
                      </div>

                      {isStale && entry.stale_reason ? (
                        <div className="mem-stale-callout">
                          标脏提示：{entry.stale_reason}
                        </div>
                      ) : null}

                      {isEditing ? (
                        <div className="mem-edit-box">
                          <div className="mem-form-grid">
                            <Select
                              ariaLabel="编辑记忆类型"
                              className="mem-select"
                              value={editKind}
                              onChange={(nextKind) =>
                                setEditKind(nextKind as MemoryKind)
                              }
                              options={KIND_OPTIONS.map((opt) => ({
                                value: opt.id,
                                label: opt.label,
                              }))}
                              disabled={isBusy}
                            />
                            <Select
                              ariaLabel="编辑记忆分层"
                              className="mem-select"
                              value={editTier}
                              onChange={(nextTier) =>
                                setEditTier(nextTier as MemoryTier)
                              }
                              options={TIER_OPTIONS.map((opt) => ({
                                value: opt.value,
                                label: opt.label,
                              }))}
                              disabled={isBusy}
                            />
                          </div>
                          <input
                            type="text"
                            className="mem-input mem-mono"
                            value={editTopicPath}
                            onChange={(e) => setEditTopicPath(e.target.value)}
                            placeholder="主题路径（如 decisions/auth）"
                            aria-label="编辑主题路径"
                            disabled={isBusy}
                          />
                          <textarea
                            className="mem-textarea"
                            value={editContent}
                            onChange={(e) => setEditContent(e.target.value)}
                            onKeyDown={(e) => handleEditKeyDown(entry.id, e)}
                            aria-label="编辑记忆内容"
                            disabled={isBusy}
                          />
                          <input
                            type="text"
                            className="mem-input"
                            value={editTags}
                            onChange={(e) => setEditTags(e.target.value)}
                            placeholder="标签，逗号分隔"
                            aria-label="编辑标签"
                            disabled={isBusy}
                          />

                          {activeConflict ? (
                            <MemoryConflictBox
                              draft={activeConflict.draft}
                              body={activeConflict.body}
                              busy={isBusy}
                              onAdoptServer={() => {
                                hub.dismissConflict();
                                setEditingId(null);
                              }}
                              onForceSave={() => {
                                void hub.forceSaveConflict().then((ok) => {
                                  if (ok) {
                                    setEditingId(null);
                                  }
                                });
                              }}
                            />
                          ) : (
                            <div className="mem-form-actions">
                              <button
                                type="button"
                                className="mem-ghost-btn tone-focus"
                                onClick={cancelEdit}
                                disabled={isBusy}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                className="mem-primary-btn tone-focus"
                                disabled={isBusy || !editContent.trim()}
                                onClick={() => void handleSaveEdit(entry.id)}
                              >
                                {isBusy ? '保存中…' : '保存纠偏'}
                              </button>
                            </div>
                          )}
                        </div>
                      ) : (
                        <p className="mem-entry-content">{entry.content}</p>
                      )}

                      {/* Mandatory fdb:// Provenance Pill */}
                      {(() => {
                        const uriAction = classifySourceUri(
                          entry.source_uri,
                          Boolean(onNavigateFdbUri),
                        );
                        const trimmedLabel = entry.source_label?.trim() ?? '';
                        const hasSourceLabel = trimmedLabel.length > 0;
                        const displaySourceText = hasSourceLabel
                          ? trimmedLabel
                          : entry.source_uri;
                        const sourceTextClass = hasSourceLabel
                          ? 'mem-provenance-label'
                          : 'mem-provenance-uri mem-mono';
                        return (
                          <div className="mem-provenance-row">
                            {uriAction.kind === 'fdb' ? (
                              <>
                                <button
                                  type="button"
                                  className="mem-provenance-pill is-link tone-focus"
                                  title={entry.source_uri}
                                  aria-label={`跳转到来源 ${displaySourceText}`}
                                  onClick={() =>
                                    onNavigateFdbUri?.(entry.source_uri)
                                  }
                                >
                                  <span className={sourceTextClass}>
                                    {displaySourceText}
                                  </span>
                                  <ArrowUpRight
                                    size={12}
                                    strokeWidth={1.9}
                                    aria-hidden="true"
                                  />
                                </button>
                                <button
                                  type="button"
                                  className="mem-provenance-copy-btn tone-focus"
                                  aria-label="复制来源链接"
                                  title={
                                    copiedId === entry.id
                                      ? '已复制'
                                      : `复制来源链接：${entry.source_uri}`
                                  }
                                  onClick={() =>
                                    void handleCopyProvenance(
                                      entry.id,
                                      entry.source_uri,
                                    )
                                  }
                                >
                                  {copiedId === entry.id ? (
                                    <Check
                                      size={12}
                                      strokeWidth={2}
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Copy
                                      size={12}
                                      strokeWidth={1.8}
                                      aria-hidden="true"
                                    />
                                  )}
                                </button>
                              </>
                            ) : uriAction.kind === 'http' ? (
                              <>
                                <button
                                  type="button"
                                  className="mem-provenance-pill is-link tone-focus"
                                  title={entry.source_uri}
                                  aria-label={`在新标签页打开 ${displaySourceText}`}
                                  onClick={() =>
                                    window.open(
                                      uriAction.url,
                                      '_blank',
                                      'noopener,noreferrer',
                                    )
                                  }
                                >
                                  <span className={sourceTextClass}>
                                    {displaySourceText}
                                  </span>
                                  <ExternalLink
                                    size={12}
                                    strokeWidth={1.8}
                                    aria-hidden="true"
                                  />
                                </button>
                                <button
                                  type="button"
                                  className="mem-provenance-copy-btn tone-focus"
                                  aria-label="复制来源链接"
                                  title={
                                    copiedId === entry.id
                                      ? '已复制'
                                      : `复制来源链接：${entry.source_uri}`
                                  }
                                  onClick={() =>
                                    void handleCopyProvenance(
                                      entry.id,
                                      entry.source_uri,
                                    )
                                  }
                                >
                                  {copiedId === entry.id ? (
                                    <Check
                                      size={12}
                                      strokeWidth={2}
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Copy
                                      size={12}
                                      strokeWidth={1.8}
                                      aria-hidden="true"
                                    />
                                  )}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="mem-provenance-pill tone-focus"
                                title={entry.source_uri}
                                onClick={() =>
                                  void handleCopyProvenance(
                                    entry.id,
                                    entry.source_uri,
                                  )
                                }
                              >
                                <span className={sourceTextClass}>
                                  {displaySourceText}
                                </span>
                                {copiedId === entry.id ? (
                                  <Check
                                    size={12}
                                    strokeWidth={2}
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Copy
                                    size={12}
                                    strokeWidth={1.8}
                                    aria-hidden="true"
                                  />
                                )}
                              </button>
                            )}
                          </div>
                        );
                      })()}

                      {visibleTags.length > 0 && !isEditing ? (
                        <div className="mem-tags-row">
                          {visibleTags.map((tag) => (
                            <span key={tag} className="mem-tag-pill">
                              #{tag}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {/* Entry Actions: Versions / Edit / 2-Step Inline Forget with Tombstone Semantics */}
                      {!isEditing ? (
                        <div className="mem-entry-footer">
                          {isConfirmingForget ? (
                            <div className="mem-forget-confirm">
                              <span className="mem-forget-prompt">
                                遗忘后将写入墓碑，后台整理不会再次复活该条记忆
                              </span>
                              <div className="mem-forget-buttons">
                                <button
                                  type="button"
                                  className="mem-ghost-btn tone-focus"
                                  disabled={isBusy}
                                  onClick={() => setConfirmForgetId(null)}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="mem-danger-btn tone-focus"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleConfirmForget(entry.id)
                                  }
                                >
                                  {isBusy ? '遗忘中…' : '确认遗忘'}
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="mem-entry-actions">
                              <button
                                type="button"
                                className={`mem-action-pill tone-focus${isShowingVersions ? ' is-active' : ''}`}
                                aria-expanded={isShowingVersions}
                                disabled={isBusy}
                                onClick={() => handleToggleVersions(entry.id)}
                              >
                                <History size={12} strokeWidth={1.8} />
                                <span>历史</span>
                              </button>
                              <button
                                type="button"
                                className="mem-action-pill tone-focus"
                                disabled={isBusy}
                                onClick={() => startEdit(entry)}
                              >
                                <Edit3 size={12} strokeWidth={1.8} />
                                <span>纠偏</span>
                              </button>
                              <button
                                type="button"
                                className="mem-action-pill is-danger tone-focus"
                                disabled={isBusy}
                                onClick={() => {
                                  setVersionsEntryId(null);
                                  setConfirmForgetId(entry.id);
                                }}
                              >
                                <Trash2 size={12} strokeWidth={1.8} />
                                <span>遗忘</span>
                              </button>
                            </div>
                          )}
                        </div>
                      ) : null}

                      {isShowingVersions && !isEditing ? (
                        <MemoryVersionsPanel
                          currentRev={entry.version_rev ?? 1}
                          versions={hub.versions[entry.id]}
                          loading={hub.versionsLoadingId === entry.id}
                          restoring={isRestoring}
                          onRestore={(rev) =>
                            hub.restoreVersion(entry.id, rev)
                          }
                          onClose={() => setVersionsEntryId(null)}
                        />
                      ) : null}
                    </article>
                  );
                })
              )}
            </div>
          </>
        ) : (
          /* Driver & Strategy Configuration Tab */
          <div className="mem-config-panel">
            {/* M1 Space Policy Preset Switcher */}
            <section className="mem-config-section">
              <h3 className="mem-section-title">Space 写入治理策略模板</h3>
              <div
                className="mem-driver-group"
                role="radiogroup"
                aria-label="Space 记忆治理策略模板"
              >
                {POLICY_PRESETS.map((preset) => {
                  const isSelected = activePolicySlug === preset.slug;
                  return (
                    <button
                      key={preset.slug}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      disabled={isSavingPolicy}
                      className={`mem-driver-option tone-focus${isSelected ? ' is-selected' : ''}`}
                      onClick={() => void hub.switchPolicyPreset(preset.slug)}
                    >
                      <span className="mem-driver-name">{preset.title}</span>
                      <span className="mem-driver-desc">{preset.desc}</span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* M3 User-level Cross-Space Preference Opt-in Switch */}
            <section className="mem-config-section">
              <div className="mem-switch-row">
                <div className="mem-switch-copy">
                  <h3 className="mem-section-title">
                    个人偏好跨 Space 共享（opt-in）
                  </h3>
                  <p className="mem-field-hint">
                    默认关闭。开启后仅跨空间注入显式标记为 preference
                    的工作习惯与输出风格，严格拦截任何业务实体与客户事实。
                  </p>
                </div>
                <BaseSwitch
                  checked={Boolean(hub.crossSpacePrefOptIn?.opt_in_enabled)}
                  onCheckedChange={(checked) => {
                    void hub.setCrossSpacePrefOptIn(checked);
                  }}
                  ariaLabel="开启个人偏好跨 Space 共享"
                />
              </div>
            </section>

            <section className="mem-config-section">
              <h3 className="mem-section-title">记忆落点驱动</h3>
              <div
                className="mem-driver-group"
                role="radiogroup"
                aria-label="记忆落点驱动选择"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={draftDriver === 'builtin.space'}
                  className={`mem-driver-option tone-focus${draftDriver === 'builtin.space' ? ' is-selected' : ''}`}
                  onClick={() => setDraftDriver('builtin.space')}
                >
                  <span className="mem-driver-name">
                    FDBase Space 内置（PG17）
                  </span>
                  <span className="mem-driver-desc">
                    落盘在当前空间 PG17 强表，开箱即用、零外部依赖。
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={draftDriver === 'mcp'}
                  className={`mem-driver-option tone-focus${draftDriver === 'mcp' ? ' is-selected' : ''}`}
                  onClick={() => setDraftDriver('mcp')}
                >
                  <span className="mem-driver-name">外部 MCP 记忆库</span>
                  <span className="mem-driver-desc">
                    通过标准 MCP Server 对接外部知识图谱或专用记忆服务。
                  </span>
                </button>
              </div>

              {draftDriver === 'mcp' ? (
                <div className="mem-form-row">
                  <label className="mem-field-label" htmlFor="mem-mcp-select">
                    绑定 MCP 服务器
                  </label>
                  <Select
                    id="mem-mcp-select"
                    ariaLabel="绑定 MCP 服务器"
                    className="mem-select"
                    value={draftMcpServerId}
                    onChange={setDraftMcpServerId}
                    options={[
                      { value: '', label: '请选择空间 MCP 服务器…' },
                      ...hub.mcpServers.map((server) => ({
                        value: server.id,
                        label: `${server.name} (${server.transport})`,
                      })),
                    ]}
                    disabled={isSavingConfig}
                  />
                  {hub.mcpServers.length === 0 ? (
                    <p className="mem-field-hint">
                      当前空间尚未配置 MCP 服务器，请先在「扩展中心」添加。
                    </p>
                  ) : null}
                </div>
              ) : null}
            </section>

            <section className="mem-config-section">
              <h3 className="mem-section-title">提炼与遗忘策略（SKILL.md）</h3>
              <div className="mem-form-row">
                <label className="mem-field-label" htmlFor="mem-skill-select">
                  空间策略剧本
                </label>
                <Select
                  id="mem-skill-select"
                  ariaLabel="空间策略剧本"
                  className="mem-select"
                  value={draftSkillSlug}
                  onChange={setDraftSkillSlug}
                  options={[
                    { value: '', label: '默认内建策略（不绑定特定 SKILL.md）' },
                    ...hub.skills.map((skill) => ({
                      value: skill.slug,
                      label: `${skill.name} (${skill.slug})`,
                    })),
                  ]}
                  disabled={isSavingConfig}
                />
                <p className="mem-field-hint">
                  通过纯声明式 SKILL.md 定制记忆提炼口径、去重规则与遗忘周期。
                </p>
              </div>

              <div className="mem-form-actions">
                <button
                  type="button"
                  className="mem-primary-btn tone-focus"
                  disabled={
                    isSavingConfig ||
                    (draftDriver === 'mcp' && !draftMcpServerId.trim())
                  }
                  onClick={() => void handleSaveConfig()}
                >
                  {isSavingConfig ? '保存中…' : '保存驱动与策略'}
                </button>
              </div>
            </section>

            {/* E5 Right-to-be-Forgotten Compliance Proof Export */}
            <section className="mem-config-section">
              <h3 className="mem-section-title">被遗忘权审计证明（RTBF）</h3>
              <div className="mem-rtbf-row">
                <input
                  type="text"
                  className="mem-input mem-mono"
                  value={rtbfSubject}
                  onChange={(e) => setRtbfSubject(e.target.value)}
                  onKeyDown={handleRtbfKeyDown}
                  placeholder="主体标识（如 user:alice@acme.example）"
                  aria-label="被遗忘权主体标识"
                  disabled={isExportingRtbf}
                />
                <button
                  type="button"
                  className="mem-ghost-btn tone-focus"
                  disabled={isExportingRtbf || !rtbfSubject.trim()}
                  onClick={() => void handleExportRtbf()}
                >
                  <FileCheck2 size={12} strokeWidth={1.8} aria-hidden="true" />
                  <span>{isExportingRtbf ? '导出中…' : '导出证明'}</span>
                </button>
              </div>
              {hub.lastRtbfProof ? (
                <div className="mem-rtbf-proof-well mem-mono">
                  <div>证明编号：{hub.lastRtbfProof.proof_id}</div>
                  <div>
                    清除 {hub.lastRtbfProof.purged_entry_count} 条 · 墓碑指纹{' '}
                    {hub.lastRtbfProof.tombstone_fingerprint_count}
                  </div>
                  <div title={hub.lastRtbfProof.sha256_checksum}>
                    SHA-256：{hub.lastRtbfProof.sha256_checksum.slice(0, 24)}…
                  </div>
                </div>
              ) : null}
            </section>

            <section className="mem-redline-card" aria-label="MemoryHub 三条安全红线">
              <div className="mem-redline-head">
                <ShieldCheck size={14} strokeWidth={1.8} aria-hidden="true" />
                <span>MemoryHub 窄腰三条不可妥协红线</span>
              </div>
              <ul className="mem-redline-list">
                <li>
                  <strong>Space RBAC 强隔离</strong>
                  ：所有召回与写入均绑定调用者身份与当前 Space 权限，跨空间零泄漏。
                </li>
                <li>
                  <strong>fdb:// 强制溯源</strong>
                  ：每条记忆必须携带可回溯的来源门牌，拒绝无据可查的黑盒幻觉。
                </li>
                <li>
                  <strong>用户透明可查可删权</strong>
                  ：无论落盘在 Space 内置表还是外部 MCP，用户均可随时查阅、纠偏与永久遗忘。
                </li>
              </ul>
            </section>
          </div>
        )}
      </div>
    </Sheet>
  );
}
