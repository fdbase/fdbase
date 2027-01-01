import { useMemo, useState } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderOpen,
  FolderPlus,
  Laptop,
  Shield,
  SlidersHorizontal,
} from 'lucide-react';
import type { TrustedFolderEntry } from '../../api/desktopBridge';
import type { GatewayModelEntry, ReasoningEffort } from '../../api/types';
import { Popover } from '../../primitives';
import { basenamePath, type EnabledLocalHarness } from '../chat-local-harness';
import {
  encodeModelKey,
  findSelectedModel,
  groupModelsByProvider,
} from './modelCatalog';
import {
  PERMISSION_MODE_META,
  type ComposerPermissionMode,
} from './zcodeComposerHelpers';
import './composer-executor-chip.css';

const EFFORT_LABELS: Readonly<Record<ReasoningEffort, string>> = {
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  auto: '自动',
};

const PERMISSION_MODES: readonly ComposerPermissionMode[] = [
  'ask',
  'guarded',
  'auto',
];

export interface ExecutorSwitchPayload {
  readonly kind: 'cloud' | 'local';
  readonly engine: string;
  readonly modelKey?: string;
  readonly providerId?: string | null;
  readonly model?: string | null;
  readonly computeNodeId?: string | null;
  readonly projectRoot?: string | null;
  readonly reasoningEffort?: ReasoningEffort;
  readonly approvalMode?: ComposerPermissionMode;
}

export interface ComposerExecutorChipProps {
  readonly disabled?: boolean;
  readonly switching?: boolean;
  readonly desktop: boolean;
  readonly isLocalEngineSelected: boolean;
  readonly selectedEngine: string;
  readonly activeHarnessLabel?: string;
  readonly localHarnesses: readonly EnabledLocalHarness[];
  readonly trustedFolders: readonly TrustedFolderEntry[];
  readonly selectedCwd: string;
  readonly models: readonly GatewayModelEntry[];
  readonly selectedModelKey: string;
  readonly recentModelKeys: readonly string[];
  readonly fallbackModelLabel?: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly supportedEffortLevels: readonly ReasoningEffort[];
  readonly permissionMode: ComposerPermissionMode;
  readonly onSwitchExecutor: (payload: ExecutorSwitchPayload) => void;
  readonly onPickCwd: () => void;
  readonly onRequestAutoPermission: () => void;
}

export function ComposerExecutorChip({
  disabled = false, switching = false, desktop, isLocalEngineSelected, selectedEngine,
  activeHarnessLabel, localHarnesses, trustedFolders, selectedCwd, models, selectedModelKey,
  recentModelKeys, fallbackModelLabel, reasoningEffort, supportedEffortLevels, permissionMode,
  onSwitchExecutor, onPickCwd, onRequestAutoPermission,
}: ComposerExecutorChipProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const selectedModel = useMemo(
    () => findSelectedModel(models, selectedModelKey),
    [models, selectedModelKey],
  );

  const groups = useMemo(() => {
    const providerGroups = groupModelsByProvider(models, search);
    const recentItems = !search.trim() && recentModelKeys.length > 0
      ? recentModelKeys
          .map((k) => findSelectedModel(models, k))
          .filter((m): m is GatewayModelEntry => m !== null)
      : [];
    const result: Array<{ id: string; label: string; items: readonly GatewayModelEntry[] }> = [];
    if (recentItems.length > 0) {
      result.push({ id: '__recent__', label: '最近使用', items: recentItems });
    }
    for (const pg of providerGroups) {
      result.push({ id: pg.providerId, label: pg.providerName, items: pg.models });
    }
    return result;
  }, [models, recentModelKeys, search]);

  const primaryLabel = isLocalEngineSelected
    ? activeHarnessLabel || selectedEngine
    : selectedModel?.display_name || fallbackModelLabel || '默认模型';

  const effortTag =
    !isLocalEngineSelected &&
    supportedEffortLevels.length > 0 &&
    reasoningEffort !== 'off'
      ? EFFORT_LABELS[reasoningEffort]
      : null;

  const permTag =
    permissionMode !== 'ask' ? PERMISSION_MODE_META[permissionMode].label : null;

  const triggerSubParts = [
    isLocalEngineSelected && selectedCwd ? basenamePath(selectedCwd) : null,
    effortTag ? `思考:${effortTag}` : null,
    permTag,
  ].filter(Boolean);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className={`exec-chip-trigger tone-focus${open ? ' is-open' : ''}`}
        disabled={disabled}
        aria-label="切换执行器、思考强度与审批档位"
        data-executor-chip="true"
      >
        <span className="exec-chip-icon" aria-hidden="true">
          {isLocalEngineSelected ? (
            <Laptop size={12} strokeWidth={1.85} />
          ) : (
            <Cloud size={12} strokeWidth={1.85} />
          )}
        </span>
        <span className="exec-chip-label truncate">
          {switching ? '切换中…' : primaryLabel}
        </span>
        {triggerSubParts.length > 0 ? (
          <span className="exec-chip-meta truncate">
            {triggerSubParts.join(' · ')}
          </span>
        ) : null}
        <ChevronDown size={11} strokeWidth={1.85} aria-hidden="true" />
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={8}>
          <Popover.Popup
            className="exec-chip-popover"
            aria-label="执行器与运行参数"
          >
            {/* 1. Local Compute Nodes / Harnesses (when available) */}
            {desktop && localHarnesses.length > 0 ? (
              <div className="exec-chip-section">
                <div className="exec-chip-section-title">本机算力与引擎</div>
                <div className="exec-chip-list">
                  <button
                    type="button"
                    className={`exec-chip-option${!isLocalEngineSelected ? ' is-selected' : ''}`}
                    onClick={() => onSwitchExecutor({
                      kind: 'cloud', engine: 'zeroclaw', modelKey: selectedModelKey,
                      providerId: selectedModel?.provider_id ?? null, model: selectedModel?.id ?? null,
                    })}
                  >
                    <Cloud size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span className="exec-chip-option-text">云端内置 ZeroClaw</span>
                    {!isLocalEngineSelected ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : null}
                  </button>
                  {localHarnesses.map((harness) => {
                    const active = selectedEngine === harness.id;
                    return (
                      <button
                        key={harness.id}
                        type="button"
                        className={`exec-chip-option${active ? ' is-selected' : ''}`}
                        onClick={() => onSwitchExecutor({
                          kind: 'local', engine: harness.id, computeNodeId: 'local', projectRoot: selectedCwd || null,
                        })}
                      >
                        <Laptop size={13} strokeWidth={1.75} aria-hidden="true" />
                        <span className="exec-chip-option-text truncate">{harness.label}</span>
                        {active ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {/* 2. Local Working Directory (only when local engine active) */}
            {isLocalEngineSelected ? (
              <div className="exec-chip-section">
                <div className="exec-chip-section-title">本机工作目录</div>
                <div className="exec-chip-list">
                  {trustedFolders.map((folder) => {
                    const active = selectedCwd === folder.path;
                    return (
                      <button
                        key={folder.path}
                        type="button"
                        className={`exec-chip-option${active ? ' is-selected' : ''}`}
                        onClick={() => {
                          onSwitchExecutor({
                            kind: 'local',
                            engine: selectedEngine,
                            computeNodeId: 'local',
                            projectRoot: folder.path,
                          });
                        }}
                      >
                        <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" />
                        <span className="exec-chip-option-text truncate" title={folder.path}>
                          {folder.label || basenamePath(folder.path)}
                        </span>
                        {active ? (
                          <Check size={13} strokeWidth={2} aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className="exec-chip-option"
                    onClick={() => {
                      setOpen(false);
                      onPickCwd();
                    }}
                  >
                    <FolderPlus size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span className="exec-chip-option-text">选择其他目录…</span>
                  </button>
                </div>
              </div>
            ) : null}

            {/* 3. Cloud Models (when cloud engine active) */}
            {!isLocalEngineSelected ? (
              <div className="exec-chip-section">
                <div className="exec-chip-section-title">云端模型（支持会话内热切）</div>
                {models.length > 6 ? (
                  <input
                    type="search"
                    className="exec-chip-search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setOpen(false);
                      }
                    }}
                    placeholder="搜索模型…"
                    aria-label="搜索云端模型"
                  />
                ) : null}
                <div className="exec-chip-model-scroll">
                  {groups.length === 0 ? (
                    <div className="exec-chip-empty">未匹配到可用模型</div>
                  ) : (
                    groups.map((group) => (
                      <div key={group.id} className="exec-chip-model-group">
                        <div className="exec-chip-group-label">{group.label}</div>
                        {group.items.map((item) => {
                          const itemKey = encodeModelKey(item.provider_id, item.id);
                          const active = itemKey === selectedModelKey;
                          return (
                            <button
                              key={itemKey}
                              type="button"
                              className={`exec-chip-option${active ? ' is-selected' : ''}`}
                              onClick={() => {
                                onSwitchExecutor({
                                  kind: 'cloud', engine: 'zeroclaw', modelKey: itemKey,
                                  providerId: item.provider_id, model: item.id,
                                });
                                setOpen(false);
                              }}
                            >
                              <span className="exec-chip-option-text truncate">{item.display_name}</span>
                              {active ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : null}
                            </button>
                          );
                        })}
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : null}

            {/* 4. Thinking Effort */}
            {!isLocalEngineSelected && supportedEffortLevels.length > 0 ? (
              <div className="exec-chip-section">
                <div className="exec-chip-section-title">
                  <Brain size={11} strokeWidth={1.75} aria-hidden="true" />
                  <span>思考强度</span>
                </div>
                <div className="exec-chip-segmented" role="group" aria-label="思考强度">
                  {supportedEffortLevels.map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      className={`exec-chip-seg-btn${reasoningEffort === lvl ? ' is-active' : ''}`}
                      onClick={() =>
                        onSwitchExecutor({
                          kind: 'cloud',
                          engine: 'zeroclaw',
                          modelKey: selectedModelKey,
                          providerId: selectedModel?.provider_id ?? null,
                          model: selectedModel?.id ?? null,
                          reasoningEffort: lvl,
                        })
                      }
                    >
                      {EFFORT_LABELS[lvl]}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {/* 5. Approval Mode */}
            <div className="exec-chip-section">
              <div className="exec-chip-section-title">
                <Shield size={11} strokeWidth={1.75} aria-hidden="true" />
                <span>审批档位（Shift+Tab）</span>
              </div>
              <div className="exec-chip-segmented" role="group" aria-label="审批档位">
                {PERMISSION_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`exec-chip-seg-btn${permissionMode === mode ? ' is-active' : ''}`}
                    onClick={() => {
                      if (mode === 'auto' && permissionMode !== 'auto') {
                        setOpen(false);
                        onRequestAutoPermission();
                        return;
                      }
                      onSwitchExecutor({
                        kind: isLocalEngineSelected ? 'local' : 'cloud',
                        engine: isLocalEngineSelected ? selectedEngine : 'zeroclaw',
                        approvalMode: mode,
                      });
                    }}
                  >
                    {PERMISSION_MODE_META[mode].label}
                  </button>
                ))}
              </div>
            </div>

            {/* 6. Advanced (Collapsed by Default per ADR-0008 §5) */}
            <div className="exec-chip-advanced">
              <button
                type="button"
                className="exec-chip-advanced-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
              >
                {advancedOpen ? (
                  <ChevronDown size={11} strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <ChevronRight size={11} strokeWidth={1.75} aria-hidden="true" />
                )}
                <SlidersHorizontal size={11} strokeWidth={1.75} aria-hidden="true" />
                <span>高级默认策略</span>
              </button>
              {advancedOpen ? (
                <div className="exec-chip-advanced-body">
                  <span>Worktree 隔离：自动（并行任务）</span>
                  <span>离线回退：本机离线时自动接续云端</span>
                </div>
              ) : null}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
