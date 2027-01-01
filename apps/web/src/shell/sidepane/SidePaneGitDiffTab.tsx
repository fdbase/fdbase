import { useCallback, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FolderOpen,
  GitCompareArrows,
  RefreshCw,
} from 'lucide-react';
import { diffWorktree, listWorktrees } from '../../api/desktopBridge';
import { DiffPatchArtifactCard } from '../../components/DiffPatchArtifactCard';
import { pickLocalDirectory } from '../../views/chat-local-harness';
import { useSidePane } from './sidePaneStore';
import type { SidePaneDiffEntry, SidePaneTab } from './sidePaneTypes';

type DiffSourceFilter = 'agent' | 'unstaged' | 'staged';

const SOURCE_TABS: ReadonlyArray<{ id: DiffSourceFilter; label: string }> = [
  { id: 'agent', label: '本轮改动' },
  { id: 'unstaged', label: '未暂存' },
  { id: 'staged', label: '已暂存' },
];

function splitFilePath(fullPath: string): { fileName: string; dirPath: string } {
  const normalized = fullPath.replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  if (slashIdx < 0) return { fileName: normalized, dirPath: '' };
  return {
    fileName: normalized.slice(slashIdx + 1),
    dirPath: normalized.slice(0, slashIdx),
  };
}

function countPatchDelta(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

export interface SidePaneGitDiffTabProps {
  readonly tab: SidePaneTab;
}

export function SidePaneGitDiffTab({ tab }: SidePaneGitDiffTabProps) {
  const { isLocalRuntime } = useSidePane();

  const [repoRoot, setRepoRoot] = useState(tab.payload?.repoRoot ?? '');
  const [fetchedEntries, setFetchedEntries] = useState<readonly SidePaneDiffEntry[]>([]);
  const [sourceFilter, setSourceFilter] = useState<DiffSourceFilter>('agent');
  const [expandedIds, setExpandedIds] = useState<Readonly<Record<string, boolean>>>({});
  const [loadPhase, setLoadPhase] = useState<'idle' | 'loading'>('idle');

  const payloadEntries = useMemo<readonly SidePaneDiffEntry[]>(
    () => tab.payload?.diffEntries ?? [],
    [tab.payload?.diffEntries],
  );

  const allEntries = useMemo<readonly SidePaneDiffEntry[]>(() => {
    const merged = [...payloadEntries, ...fetchedEntries];
    const seen = new Set<string>();
    return merged.filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
  }, [fetchedEntries, payloadEntries]);

  const filteredEntries = useMemo(() => {
    if (allEntries.length === 0) return [];
    const matched = allEntries.filter(
      (entry) => !entry.source || entry.source === sourceFilter,
    );
    return matched.length > 0 || allEntries.some((e) => e.source)
      ? matched
      : allEntries;
  }, [allEntries, sourceFilter]);

  const loadRepoDiff = useCallback(
    async (targetRoot: string) => {
      const trimmed = targetRoot.trim();
      if (!isLocalRuntime || !trimmed) return;
      setLoadPhase('loading');
      try {
        const list = await listWorktrees(trimmed);
        const first = list[0];
        if (!first) {
          setFetchedEntries([]);
          return;
        }
        const summary = await diffWorktree(trimmed, first.threadId);
        const patchText = summary?.patch?.trim() ?? '';
        if (!summary || (!patchText && (!summary.files || summary.files.length === 0))) {
          setFetchedEntries([]);
          return;
        }
        const delta = countPatchDelta(patchText);
        if (summary.files && summary.files.length > 0 && !patchText) {
          setFetchedEntries(
            summary.files.map((file, idx) => ({
              id: `wt-${first.threadId}-${idx}-${file.path}`,
              path: file.path,
              diff: `--- a/${file.path}\n+++ b/${file.path}`,
              worktreeId: first.threadId,
              additions: file.additions ?? 0,
              deletions: file.deletions ?? 0,
              source: 'unstaged',
            })),
          );
          return;
        }
        setFetchedEntries([
          {
            id: `wt-${first.threadId}`,
            path: first.branch || first.worktreePath || '工作区变更',
            diff: patchText,
            worktreeId: first.threadId,
            additions: summary.insertions ?? delta.additions,
            deletions: summary.deletions ?? delta.deletions,
            source: 'unstaged',
          },
        ]);
      } finally {
        setLoadPhase('idle');
      }
    },
    [isLocalRuntime],
  );

  const handlePickDirectory = async () => {
    if (!isLocalRuntime) return;
    const picked = await pickLocalDirectory();
    if (!picked) return;
    setRepoRoot(picked);
    await loadRepoDiff(picked);
  };

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  // Spec §6 Empty-State Purification:
  // When no repo bound or zero changes exist, render ZERO "+0 -0", ZERO disabled
  // "复制 Patch", ZERO "分栏/统一" segmented controls — only a clean empty state
  // and a single action button ("选择目录" or "刷新").
  if (allEntries.length === 0) {
    const hasRepo = Boolean(repoRoot.trim());
    return (
      <div className="side-pane-empty" data-testid="sidepane-diff-empty">
        <span className="side-pane-empty-icon" aria-hidden="true">
          <GitCompareArrows size={18} strokeWidth={1.75} />
        </span>
        <p className="side-pane-empty-title">
          {hasRepo ? '当前工作区没有未提交的代码变更' : '尚未关联本地代码目录'}
        </p>
        <p className="side-pane-empty-desc">
          {isLocalRuntime
            ? hasRepo
              ? repoRoot
              : '选择本地 Git 仓库目录后，可在此按文件逐项展开审查变更。'
            : '当前为纯 Web 模式。在对话中点击代码 Diff 卡片时，会在此处展开变更审查。'}
        </p>
        {isLocalRuntime ? (
          hasRepo ? (
            <button
              type="button"
              className="side-pane-action-btn"
              disabled={loadPhase === 'loading'}
              onClick={() => void loadRepoDiff(repoRoot)}
            >
              <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{loadPhase === 'loading' ? '刷新中…' : '刷新'}</span>
            </button>
          ) : (
            <button
              type="button"
              className="side-pane-action-btn"
              onClick={() => void handlePickDirectory()}
            >
              <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>选择目录</span>
            </button>
          )
        ) : null}
      </div>
    );
  }

  return (
    <div className="side-pane-panel" data-testid="sidepane-diff-accordion">
      <div className="side-pane-diff-toolbar">
        <div
          className="side-pane-diff-sources"
          role="tablist"
          aria-label="变更来源筛选"
        >
          {SOURCE_TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={sourceFilter === item.id}
              className={`side-pane-diff-source-btn${sourceFilter === item.id ? ' is-active' : ''}`}
              onClick={() => setSourceFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        {isLocalRuntime && repoRoot.trim() ? (
          <button
            type="button"
            className="side-pane-bar-btn"
            aria-label="刷新变更列表"
            disabled={loadPhase === 'loading'}
            onClick={() => void loadRepoDiff(repoRoot)}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
          </button>
        ) : null}
      </div>

      {filteredEntries.length === 0 ? (
        <div className="side-pane-empty">
          <p className="side-pane-empty-title">当前来源下暂无变更文件</p>
        </div>
      ) : (
        <div className="side-pane-diff-accordion" role="list">
          {filteredEntries.map((entry, idx) => {
            const { fileName, dirPath } = splitFilePath(entry.path);
            const fallbackDelta = countPatchDelta(entry.diff);
            const additions = entry.additions ?? fallbackDelta.additions;
            const deletions = entry.deletions ?? fallbackDelta.deletions;
            const isExpanded =
              expandedIds[entry.id] ?? (filteredEntries.length === 1 && idx === 0);

            return (
              <section
                key={entry.id}
                role="listitem"
                className="side-pane-diff-file"
              >
                <button
                  type="button"
                  className="side-pane-diff-file-header"
                  aria-expanded={isExpanded}
                  onClick={() => toggleExpanded(entry.id)}
                >
                  <span className="side-pane-diff-file-left">
                    {isExpanded ? (
                      <ChevronDown size={13} strokeWidth={1.85} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={13} strokeWidth={1.85} aria-hidden="true" />
                    )}
                    <FileCode2
                      size={13}
                      strokeWidth={1.75}
                      className="side-pane-tab-icon"
                      aria-hidden="true"
                    />
                    <span className="side-pane-diff-filename">{fileName}</span>
                    {dirPath ? (
                      <span className="side-pane-diff-dirpath" title={dirPath}>
                        {dirPath}
                      </span>
                    ) : null}
                  </span>

                  <span className="side-pane-diff-stats tabular-nums">
                    <span className="side-pane-stat-add">+{additions}</span>
                    <span className="side-pane-stat-del">-{deletions}</span>
                  </span>
                </button>

                {isExpanded ? (
                  <div className="side-pane-diff-file-body">
                    <DiffPatchArtifactCard
                      path={entry.path}
                      diff={entry.diff}
                      worktreeId={entry.worktreeId}
                      language={entry.language}
                      additions={additions}
                      deletions={deletions}
                      defaultCollapsed={false}
                      collapseThreshold={400}
                    />
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
