import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { FolderOpen, Laptop, Minus, Plus } from 'lucide-react';
import {
  LOCAL_HARNESS_KINDS, formatHarnessEngineLabel,
  type BotComputeNodeOption, type BotHarnessStatus, type BotSummary,
  type LocalHarnessBinding, type LocalHarnessKind, type LocalWorktreeMode,
} from '../../api/bots';
import { isImeComposing } from '../../hooks/botsWorkbenchHelpers';
import { BaseSwitch, Select, type SelectOption } from '../../primitives';

const WORKTREE_MODE_OPTIONS: SelectOption[] = [
  { value: 'side_by_side', label: '并行隔离（推荐）' },
  { value: 'always', label: '始终独立 Worktree' },
  { value: 'off', label: '关闭（直接当前目录）' },
];

export const DEFAULT_WORKTREE_MODE: LocalWorktreeMode = 'side_by_side';
export const DEFAULT_MAX_CONCURRENT_TASKS = 2;

export interface BotHarnessBindingFieldsProps {
  readonly harness: LocalHarnessKind;
  readonly computeNodeId: string;
  readonly workspaceDir: string;
  readonly fallbackToCloud: boolean;
  readonly worktreeMode: LocalWorktreeMode;
  readonly maxConcurrentTasks: number;
  readonly availableNodes?: readonly BotComputeNodeOption[];
  readonly saving: boolean;
  readonly fieldClassName: string;
  readonly onHarnessChange: (kind: LocalHarnessKind) => void;
  readonly onComputeNodeIdChange: (value: string) => void;
  readonly onWorkspaceDirChange: (value: string) => void;
  readonly onFallbackToCloudChange: (checked: boolean) => void;
  readonly onWorktreeModeChange: (mode: LocalWorktreeMode) => void;
  readonly onMaxConcurrentTasksChange: (count: number) => void;
  readonly onEnterKey?: () => void;
}

export function BotHarnessBindingFields({
  harness, computeNodeId, workspaceDir, fallbackToCloud,
  worktreeMode, maxConcurrentTasks, availableNodes = [],
  saving, fieldClassName, onHarnessChange, onComputeNodeIdChange,
  onWorkspaceDirChange, onFallbackToCloudChange, onWorktreeModeChange,
  onMaxConcurrentTasksChange, onEnterKey,
}: BotHarnessBindingFieldsProps) {
  const [manualNodeMode, setManualNodeMode] = useState(false);

  const localHarnessOptions = useMemo<SelectOption[]>(
    () => LOCAL_HARNESS_KINDS.map((kind) => ({
      value: kind, label: kind === 'zeroclaw' ? 'ZeroClaw' : formatHarnessEngineLabel(kind),
    })),
    [],
  );

  const sortedNodes = useMemo(
    () => [...availableNodes].sort((a, b) => Number(b.online) - Number(a.online)),
    [availableNodes],
  );
  const trimmedNodeId = computeNodeId.trim();
  const matchedNode = useMemo(
    () => sortedNodes.find((node) => node.slug === trimmedNodeId) ?? null,
    [sortedNodes, trimmedNodeId],
  );
  const showManualNodeInput = sortedNodes.length === 0 || manualNodeMode || (Boolean(trimmedNodeId) && !matchedNode);

  const quickRoots = useMemo<readonly string[]>(() => {
    if (matchedNode) return matchedNode.allowed_roots;
    if (!trimmedNodeId && sortedNodes.length > 0) {
      const preferred = sortedNodes.filter((n) => n.online);
      return Array.from(new Set((preferred.length > 0 ? preferred : sortedNodes).flatMap((n) => n.allowed_roots)));
    }
    return [];
  }, [matchedNode, sortedNodes, trimmedNodeId]);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter' && onEnterKey) { event.preventDefault(); onEnterKey(); }
  };

  const clampConcurrency = (next: number) => Math.min(16, Math.max(1, next));

  return (
    <div className="bots-harness-fields">
      <div className={fieldClassName}>
        <span className="bots-inspector-label">本机执行引擎</span>
        <Select
          ariaLabel="选择本机执行引擎"
          className="bots-engine-select"
          value={harness}
          onChange={(val) => onHarnessChange(val as LocalHarnessKind)}
          options={localHarnessOptions}
          disabled={saving}
        />
      </div>

      <div className={fieldClassName}>
        <div className="bots-harness-label-row">
          <span className="bots-inspector-label">算力节点</span>
          {sortedNodes.length > 0 ? (
            <button
              type="button"
              className="bots-inline-link-btn"
              disabled={saving}
              onClick={() => setManualNodeMode((prev) => !prev)}
            >
              {showManualNodeInput ? '收起手动输入' : '手动指定'}
            </button>
          ) : null}
        </div>

        {sortedNodes.length > 0 ? (
          <div className="bots-node-selector" role="group" aria-label="选择算力节点">
            <button
              type="button"
              aria-pressed={!trimmedNodeId}
              className={`bots-node-chip${!trimmedNodeId ? ' is-active' : ''}`}
              disabled={saving}
              onClick={() => {
                setManualNodeMode(false);
                onComputeNodeIdChange('');
              }}
            >
              <span
                className={`bots-node-dot ${sortedNodes.some((n) => n.online) ? 'is-online' : 'is-offline'}`}
                aria-hidden="true"
              />
              <span>自动匹配在线节点</span>
            </button>

            {sortedNodes.map((node) => {
              const selected = trimmedNodeId === node.slug;
              return (
                <button
                  key={node.slug}
                  type="button"
                  aria-pressed={selected}
                  title={`${node.name} (${node.slug})${node.online ? ' · 在线' : ' · 离线'}`}
                  className={`bots-node-chip${selected ? ' is-active' : ''}`}
                  disabled={saving}
                  onClick={() => {
                    setManualNodeMode(false);
                    onComputeNodeIdChange(node.slug);
                    if (
                      node.allowed_roots.length > 0 &&
                      workspaceDir.trim() &&
                      !node.allowed_roots.includes(workspaceDir.trim())
                    ) {
                      onWorkspaceDirChange(node.allowed_roots[0]);
                    }
                  }}
                >
                  <span
                    className={`bots-node-dot ${node.online ? 'is-online' : 'is-offline'}`}
                    aria-hidden="true"
                  />
                  <span className="truncate">{node.name}</span>
                  {!node.online ? <span className="bots-node-offline-tag">离线</span> : null}
                </button>
              );
            })}
          </div>
        ) : null}

        {showManualNodeInput ? (
          <input
            type="text"
            className="bots-input bots-mono-input"
            value={computeNodeId}
            onChange={(e) => onComputeNodeIdChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="留空自动匹配在线节点"
            aria-label="本机算力节点标识"
            disabled={saving}
          />
        ) : null}
      </div>

      <div className={fieldClassName}>
        <label className="bots-inspector-label" htmlFor="bots-harness-workspace-dir">
          本机工作区目录
        </label>
        <input
          id="bots-harness-workspace-dir"
          type="text"
          className="bots-input bots-mono-input"
          value={workspaceDir}
          onChange={(e) => onWorkspaceDirChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="/Users/dev/project（可选）"
          aria-label="本机工作区目录"
          disabled={saving}
        />
        {quickRoots.length > 0 ? (
          <div className="bots-root-chips" role="group" aria-label="授权目录快捷选择">
            {quickRoots.map((root) => {
              const active = workspaceDir.trim() === root;
              return (
                <button
                  key={root}
                  type="button"
                  aria-pressed={active}
                  title={root}
                  className={`bots-root-chip${active ? ' is-active' : ''}`}
                  disabled={saving}
                  onClick={() => onWorkspaceDirChange(root)}
                >
                  <FolderOpen size={11} strokeWidth={1.75} aria-hidden="true" />
                  <span className="truncate">{root}</span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      <div className={fieldClassName}>
        <span className="bots-inspector-label">Worktree 隔离模式</span>
        <Select
          ariaLabel="选择 Worktree 隔离模式"
          className="bots-engine-select"
          value={worktreeMode}
          onChange={(val) => onWorktreeModeChange(val as LocalWorktreeMode)}
          options={WORKTREE_MODE_OPTIONS}
          disabled={saving}
        />
      </div>

      <div className="bots-harness-switch-row">
        <span className="bots-inspector-label">最大并发任务数</span>
        <div className="bots-stepper" role="group" aria-label="最大并发任务数">
          <button
            type="button"
            className="bots-stepper-btn"
            aria-label="减少最大并发任务数"
            disabled={saving || maxConcurrentTasks <= 1}
            onClick={() => onMaxConcurrentTasksChange(clampConcurrency(maxConcurrentTasks - 1))}
          >
            <Minus size={12} strokeWidth={2} aria-hidden="true" />
          </button>
          <span className="bots-stepper-value tabular-nums">{maxConcurrentTasks}</span>
          <button
            type="button"
            className="bots-stepper-btn"
            aria-label="增加最大并发任务数"
            disabled={saving || maxConcurrentTasks >= 16}
            onClick={() => onMaxConcurrentTasksChange(clampConcurrency(maxConcurrentTasks + 1))}
          >
            <Plus size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="bots-harness-switch-row">
        <span className="bots-harness-hint">节点离线时自动回退云端执行</span>
        <BaseSwitch
          checked={fallbackToCloud}
          ariaLabel="离线回退云端开关"
          onCheckedChange={(checked) => {
            if (!saving) onFallbackToCloudChange(checked);
          }}
        />
      </div>
    </div>
  );
}

export interface BotHarnessBindingCardProps {
  readonly inspectedBot: BotSummary;
  readonly harnessStatus: BotHarnessStatus | null;
  readonly saving: boolean;
  readonly onUpdateHarnessBinding: (
    botId: string,
    binding: LocalHarnessBinding | null,
  ) => Promise<boolean>;
}

export function BotHarnessBindingCard({
  inspectedBot, harnessStatus, saving, onUpdateHarnessBinding,
}: BotHarnessBindingCardProps) {
  const [bindLocalEnabled, setBindLocalEnabled] = useState(false);
  const [localHarnessKind, setLocalHarnessKind] = useState<LocalHarnessKind>('zeroclaw');
  const [computeNodeId, setComputeNodeId] = useState('');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [fallbackToCloud, setFallbackToCloud] = useState(true);
  const [worktreeMode, setWorktreeMode] = useState<LocalWorktreeMode>(DEFAULT_WORKTREE_MODE);
  const [maxConcurrentTasks, setMaxConcurrentTasks] = useState(DEFAULT_MAX_CONCURRENT_TASKS);

  useEffect(() => {
    const binding = harnessStatus?.local_harness_binding ?? inspectedBot.local_harness_binding ?? null;
    setBindLocalEnabled(Boolean(binding));
    setLocalHarnessKind(binding?.harness ?? 'zeroclaw');
    setComputeNodeId(binding?.compute_node_id ?? '');
    setWorkspaceDir(binding?.workspace_dir ?? '');
    setFallbackToCloud(binding?.fallback_to_cloud ?? true);
    setWorktreeMode(binding?.worktree_mode ?? DEFAULT_WORKTREE_MODE);
    setMaxConcurrentTasks(binding?.max_concurrent_tasks ?? DEFAULT_MAX_CONCURRENT_TASKS);
  }, [inspectedBot.id, inspectedBot.local_harness_binding, harnessStatus?.local_harness_binding]);

  const handleSave = async () => {
    if (saving) return;
    const nextBinding: LocalHarnessBinding | null = bindLocalEnabled
      ? {
          harness: localHarnessKind,
          compute_node_id: computeNodeId.trim() || null,
          workspace_dir: workspaceDir.trim() || null,
          fallback_to_cloud: fallbackToCloud,
          worktree_mode: worktreeMode,
          max_concurrent_tasks: maxConcurrentTasks,
        }
      : null;
    await onUpdateHarnessBinding(inspectedBot.id, nextBinding);
  };

  return (
    <section className="bots-inspector-card bots-harness-card" aria-label="本机算力绑定">
      <div className="bots-harness-switch-row">
        <div className="bots-harness-title-wrap">
          <Laptop size={14} strokeWidth={1.75} />
          <span className="bots-inspector-section-title">本机算力绑定</span>
        </div>
        <BaseSwitch
          checked={bindLocalEnabled}
          ariaLabel="启用本机算力路由"
          onCheckedChange={(checked) => {
            if (!saving) setBindLocalEnabled(checked);
          }}
        />
      </div>

      {harnessStatus ? (
        <div className="bots-harness-status-line">
          <span
            className={`bots-status-dot ${
              harnessStatus.node_online
                ? 'is-online'
                : harnessStatus.local_harness_binding
                  ? 'is-waiting'
                  : 'is-done'
            }`}
            aria-hidden="true"
          />
          <span className="bots-harness-status-text">
            {harnessStatus.status_message || (harnessStatus.node_online ? '本机算力节点在线' : '当前使用云端执行')}
          </span>
        </div>
      ) : null}

      {bindLocalEnabled ? (
        <BotHarnessBindingFields
          harness={localHarnessKind}
          computeNodeId={computeNodeId}
          workspaceDir={workspaceDir}
          fallbackToCloud={fallbackToCloud}
          worktreeMode={worktreeMode}
          maxConcurrentTasks={maxConcurrentTasks}
          availableNodes={harnessStatus?.available_nodes}
          saving={saving}
          fieldClassName="bots-inspector-field"
          onHarnessChange={setLocalHarnessKind}
          onComputeNodeIdChange={setComputeNodeId}
          onWorkspaceDirChange={setWorkspaceDir}
          onFallbackToCloudChange={setFallbackToCloud}
          onWorktreeModeChange={setWorktreeMode}
          onMaxConcurrentTasksChange={setMaxConcurrentTasks}
          onEnterKey={() => void handleSave()}
        />
      ) : null}

      <div className="bots-harness-actions">
        {inspectedBot.local_harness_binding ? (
          <button type="button" className="bots-ghost-btn" disabled={saving} onClick={() => void onUpdateHarnessBinding(inspectedBot.id, null)}>
            切回纯云端
          </button>
        ) : null}
        <button type="button" className="bots-primary-btn" disabled={saving} onClick={() => void handleSave()}>
          {saving ? '保存中…' : '保存绑定'}
        </button>
      </div>
    </section>
  );
}
