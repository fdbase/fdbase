import { useEffect, useState, type KeyboardEvent } from 'react';
import {
  ArrowUpRight,
  Check,
  Copy,
  Edit3,
  ExternalLink,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type {
  MemoryDriverKind,
  MemoryEntryView,
  MemoryKind,
  SpaceId,
} from '../api/types';
import { useMemoryHub } from '../hooks/useMemoryHub';
import { Select, Sheet } from '../primitives';
import './memory-inspector-drawer.css';

export interface MemoryInspectorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: SpaceId | null;
  spaceName?: string;
  onNavigateFdbUri?: (sourceUri: string) => void;
}

type InspectorTab = 'entries' | 'config';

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
  const [searchInput, setSearchInput] = useState('');
  const [showIngestForm, setShowIngestForm] = useState(false);

  // Ingest form state
  const defaultSourceUri = spaceId
    ? `fdb://${spaceId}/manual/note`
    : 'fdb://default/manual/note';
  const [newContent, setNewContent] = useState('');
  const [newKind, setNewKind] = useState<MemoryKind>('fact');
  const [newSourceUri, setNewSourceUri] = useState(defaultSourceUri);
  const [newSourceLabel, setNewSourceLabel] = useState('');
  const [newTags, setNewTags] = useState('');

  // Inline edit / forget / copy state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editKind, setEditKind] = useState<MemoryKind>('fact');
  const [editTags, setEditTags] = useState('');
  const [confirmForgetId, setConfirmForgetId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Driver & strategy form state
  const [draftDriver, setDraftDriver] =
    useState<MemoryDriverKind>('builtin.space');
  const [draftMcpServerId, setDraftMcpServerId] = useState('');
  const [draftSkillSlug, setDraftSkillSlug] = useState('');

  useEffect(() => {
    setNewSourceUri(
      spaceId ? `fdb://${spaceId}/manual/note` : 'fdb://default/manual/note',
    );
    setEditingId(null);
    setConfirmForgetId(null);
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
      source_uri: sourceUri,
      source_label: newSourceLabel.trim() || null,
      tags: parseTagsInput(newTags),
    });
    if (ok) {
      setNewContent('');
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

  const startEdit = (entry: MemoryEntryView) => {
    setConfirmForgetId(null);
    setEditingId(entry.id);
    setEditContent(entry.content);
    setEditKind(entry.kind);
    setEditTags(entry.tags.join(', '));
  };

  const handleSaveEdit = async (entryId: string) => {
    const content = editContent.trim();
    if (!content) return;
    const ok = await hub.updateEntry(entryId, {
      content,
      kind: editKind,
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
      setEditingId(null);
    }
  };

  const handleConfirmForget = async (entryId: string) => {
    const ok = await hub.forgetEntry(entryId);
    if (ok) {
      setConfirmForgetId(null);
      if (editingId === entryId) {
        setEditingId(null);
      }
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

  const displayItems: Array<{
    entry: MemoryEntryView;
    score?: number;
    matchedVia?: string;
  }> = hub.recallHits
    ? hub.recallHits.map((hit) => ({
        entry: hit.entry,
        score: hit.score,
        matchedVia: hit.matched_via,
      }))
    : hub.entries.map((entry) => ({ entry }));

  const isSavingIngest =
    hub.phase.kind === 'saving' && hub.phase.action === 'ingest';
  const isSavingConfig =
    hub.phase.kind === 'saving' && hub.phase.action === 'config';

  const sheetDescription = spaceId
    ? `${spaceName || spaceId} · ${hub.activeDriver === 'mcp' ? '外部 MCP 驱动' : 'Space 内置驱动'}`
    : '请先选择或创建工作空间';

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
            className={`mem-tab-btn${activeTab === 'entries' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('entries')}
          >
            记忆清单
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'config'}
            className={`mem-tab-btn${activeTab === 'config' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('config')}
          >
            驱动与策略
          </button>
        </div>

        {hub.phase.kind === 'error' ? (
          <div className="mem-banner is-error" role="alert">
            <span>{hub.phase.message}</span>
            <button
              type="button"
              className="mem-banner-close"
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
              className="mem-banner-close"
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
                    className="mem-search-clear"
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
                className="mem-toggle-ingest-btn"
                aria-expanded={showIngestForm}
                onClick={() => setShowIngestForm((prev) => !prev)}
              >
                <Plus size={13} strokeWidth={1.9} />
                <span>记录新记忆</span>
              </button>
            </div>

            {/* Kind Filter Chips */}
            <div
              className="mem-filter-chips"
              role="group"
              aria-label="按记忆类型筛选"
            >
              <button
                type="button"
                className={`mem-chip${hub.kindFilter === 'all' ? ' is-active' : ''}`}
                onClick={() => hub.setKindFilter('all')}
              >
                全部
              </button>
              {KIND_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`mem-chip${hub.kindFilter === opt.id ? ' is-active' : ''}`}
                  onClick={() => hub.setKindFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* Collapsible Ingest Form */}
            {showIngestForm ? (
              <div className="mem-ingest-card">
                <div className="mem-form-row">
                  <label className="mem-field-label" htmlFor="mem-new-kind">
                    类型
                  </label>
                  <Select
                    id="mem-new-kind"
                    ariaLabel="记忆类型"
                    className="mem-select"
                    value={newKind}
                    onChange={(nextKind) => setNewKind(nextKind as MemoryKind)}
                    options={KIND_OPTIONS.map((opt) => ({
                      value: opt.id,
                      label: opt.label,
                    }))}
                    disabled={isSavingIngest}
                  />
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
                    className="mem-ghost-btn"
                    onClick={() => setShowIngestForm(false)}
                    disabled={isSavingIngest}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="mem-primary-btn"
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
                  召回「{hub.recallQuery}」命中 {hub.recallHits.length} 条
                </span>
                <button
                  type="button"
                  className="mem-link-btn"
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
                  {hub.recallHits
                    ? '未召回匹配的记忆条目，请尝试调整关键词。'
                    : '当前空间暂无记忆条目，点击上方「记录新记忆」即可沉淀。'}
                </div>
              ) : (
                displayItems.map(({ entry, score, matchedVia }) => {
                  const isEditing = editingId === entry.id;
                  const isConfirmingForget = confirmForgetId === entry.id;
                  const isBusy =
                    hub.phase.kind === 'saving' &&
                    hub.phase.targetId === entry.id;

                  return (
                    <article key={entry.id} className="mem-entry-card">
                      <div className="mem-entry-head">
                        <div className="mem-entry-badges">
                          <span className="mem-kind-badge">
                            {KIND_LABELS[entry.kind]}
                          </span>
                          <span className="mem-provider-badge">
                            {formatProviderLabel(entry.provider_id)}
                          </span>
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

                      {isEditing ? (
                        <div className="mem-edit-box">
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
                          <div className="mem-form-actions">
                            <button
                              type="button"
                              className="mem-ghost-btn"
                              onClick={() => setEditingId(null)}
                              disabled={isBusy}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="mem-primary-btn"
                              disabled={isBusy || !editContent.trim()}
                              onClick={() => void handleSaveEdit(entry.id)}
                            >
                              {isBusy ? '保存中…' : '保存纠偏'}
                            </button>
                          </div>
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
                        return (
                          <div className="mem-provenance-row">
                            {uriAction.kind === 'fdb' ? (
                              <>
                                <button
                                  type="button"
                                  className="mem-provenance-pill is-link tone-focus"
                                  title={`跳转到来源：${entry.source_uri}`}
                                  aria-label={`跳转到来源 ${entry.source_uri}`}
                                  onClick={() =>
                                    onNavigateFdbUri?.(entry.source_uri)
                                  }
                                >
                                  <span className="mem-provenance-uri mem-mono">
                                    {entry.source_uri}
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
                                      : '复制来源链接'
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
                                  title={`在新标签页打开：${entry.source_uri}`}
                                  aria-label={`在新标签页打开 ${entry.source_uri}`}
                                  onClick={() =>
                                    window.open(
                                      uriAction.url,
                                      '_blank',
                                      'noopener,noreferrer',
                                    )
                                  }
                                >
                                  <span className="mem-provenance-uri mem-mono">
                                    {entry.source_uri}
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
                                      : '复制来源链接'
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
                                title={`点击复制溯源门牌：${entry.source_uri}`}
                                onClick={() =>
                                  void handleCopyProvenance(
                                    entry.id,
                                    entry.source_uri,
                                  )
                                }
                              >
                                <span className="mem-provenance-uri mem-mono">
                                  {entry.source_uri}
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
                            {entry.source_label ? (
                              <span className="mem-source-label">
                                {entry.source_label}
                              </span>
                            ) : null}
                          </div>
                        );
                      })()}

                      {entry.tags.length > 0 && !isEditing ? (
                        <div className="mem-tags-row">
                          {entry.tags.map((tag) => (
                            <span key={tag} className="mem-tag-pill">
                              #{tag}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {/* Entry Actions: Inspect / Edit / 2-Step Inline Forget */}
                      {!isEditing ? (
                        <div className="mem-entry-footer">
                          {isConfirmingForget ? (
                            <div className="mem-forget-confirm">
                              <span className="mem-forget-prompt">
                                确认永久遗忘此记忆？
                              </span>
                              <button
                                type="button"
                                className="mem-ghost-btn"
                                disabled={isBusy}
                                onClick={() => setConfirmForgetId(null)}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                className="mem-danger-btn"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleConfirmForget(entry.id)
                                }
                              >
                                {isBusy ? '遗忘中…' : '确认遗忘'}
                              </button>
                            </div>
                          ) : (
                            <div className="mem-entry-actions">
                              <button
                                type="button"
                                className="mem-action-pill"
                                disabled={isBusy}
                                onClick={() => startEdit(entry)}
                              >
                                <Edit3 size={11} strokeWidth={1.8} />
                                <span>纠偏</span>
                              </button>
                              <button
                                type="button"
                                className="mem-action-pill is-danger"
                                disabled={isBusy}
                                onClick={() => setConfirmForgetId(entry.id)}
                              >
                                <Trash2 size={11} strokeWidth={1.8} />
                                <span>遗忘</span>
                              </button>
                            </div>
                          )}
                        </div>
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
                  className={`mem-driver-option${draftDriver === 'builtin.space' ? ' is-selected' : ''}`}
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
                  className={`mem-driver-option${draftDriver === 'mcp' ? ' is-selected' : ''}`}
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
                  className="mem-primary-btn"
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
