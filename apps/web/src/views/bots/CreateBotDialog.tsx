import { useState, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  DEFAULT_HARNESS_ENGINE,
  type BotComputeNodeOption,
  type BotSummary,
  type LocalHarnessBinding,
  type LocalHarnessKind,
  type LocalWorktreeMode,
} from '../../api/bots';
import { CodyncAvatar } from '../../components/codync-avatar';
import {
  BOT_ROLE_PRESETS, deriveBotHandle, isImeComposing, type BotRolePreset,
} from '../../hooks/botsWorkbenchHelpers';
import type { CreateBotPayload, CreateRoomPayload } from '../../hooks/useBotsWorkbench';
import { BaseSwitch, ModalDialog, Select, type SelectOption } from '../../primitives';
import {
  BotHarnessBindingFields,
  DEFAULT_MAX_CONCURRENT_TASKS,
  DEFAULT_WORKTREE_MODE,
} from './BotHarnessBindingSection';

export interface CreateBotDialogProps {
  readonly open: boolean;
  readonly saving: boolean;
  readonly engineOptions: SelectOption[];
  readonly availableNodes?: readonly BotComputeNodeOption[];
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (payload: CreateBotPayload) => Promise<boolean>;
}

export function CreateBotDialog({
  open, saving, engineOptions, availableNodes, onOpenChange, onSubmit,
}: CreateBotDialogProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [handle, setHandle] = useState('');
  const [modelHint, setModelHint] = useState<string>(DEFAULT_HARNESS_ENGINE);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [advancedMode, setAdvancedMode] = useState<'collapsed' | 'expanded'>('collapsed');
  const [bindLocalHarness, setBindLocalHarness] = useState(false);
  const [localHarness, setLocalHarness] = useState<LocalHarnessKind>('zeroclaw');
  const [computeNodeId, setComputeNodeId] = useState('');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [fallbackToCloud, setFallbackToCloud] = useState(true);
  const [worktreeMode, setWorktreeMode] = useState<LocalWorktreeMode>(DEFAULT_WORKTREE_MODE);
  const [maxConcurrentTasks, setMaxConcurrentTasks] = useState(DEFAULT_MAX_CONCURRENT_TASKS);

  const previewSeed = handle.trim() || name.trim() || 'new-colleague';
  const previewHandle = name.trim()
    ? deriveBotHandle(name, handle)
    : 'colleague';

  const resetForm = () => {
    setName('');
    setDescription('');
    setHandle('');
    setModelHint(DEFAULT_HARNESS_ENGINE);
    setSystemPrompt('');
    setSelectedPresetId(null);
    setAdvancedMode('collapsed');
    setBindLocalHarness(false);
    setLocalHarness('zeroclaw');
    setComputeNodeId('');
    setWorkspaceDir('');
    setFallbackToCloud(true);
    setWorktreeMode(DEFAULT_WORKTREE_MODE);
    setMaxConcurrentTasks(DEFAULT_MAX_CONCURRENT_TASKS);
  };

  const applyPreset = (preset: BotRolePreset) => {
    setSelectedPresetId(preset.id);
    if (!name.trim()) {
      setName(preset.defaultName);
    }
    setDescription(preset.description);
    setSystemPrompt(preset.systemPrompt);
  };

  const handleSubmit = async () => {
    if (!name.trim() || saving) return;
    const localHarnessBinding: LocalHarnessBinding | null = bindLocalHarness
      ? {
          harness: localHarness,
          compute_node_id: computeNodeId.trim() || null,
          workspace_dir: workspaceDir.trim() || null,
          fallback_to_cloud: fallbackToCloud,
          worktree_mode: worktreeMode,
          max_concurrent_tasks: maxConcurrentTasks,
        }
      : null;
    const ok = await onSubmit({
      displayName: name.trim(),
      description: description.trim() || undefined,
      handle: handle.trim() || undefined,
      modelHint: modelHint.trim() || undefined,
      systemPrompt: systemPrompt.trim() || undefined,
      localHarnessBinding,
    });
    if (ok) {
      resetForm();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) resetForm();
        onOpenChange(next);
      }}
      title="新建 AI 同事"
      footer={
        <>
          <button
            type="button"
            className="bots-ghost-btn"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            取消
          </button>
          <button
            type="button"
            className="bots-primary-btn"
            disabled={saving || !name.trim()}
            onClick={() => void handleSubmit()}
          >
            {saving ? '创建中…' : '创建并开聊'}
          </button>
        </>
      }
    >
      <div className="bots-dialog-body">
        <div className="bots-dialog-preview">
          <CodyncAvatar seed={previewSeed} size="lg" variant="bot" />
          <div className="bots-dialog-preview-meta">
            <span className="bots-dialog-preview-name truncate">
              {name.trim() || '未命名同事'}
            </span>
            <span className="bots-dialog-preview-handle">@{previewHandle}</span>
          </div>
        </div>

        <div className="bots-preset-row" role="group" aria-label="角色模板">
          {BOT_ROLE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={`bots-preset-chip${selectedPresetId === preset.id ? ' is-active' : ''}`}
              onClick={() => applyPreset(preset)}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <label className="bots-field-group">
          <span className="bots-inspector-label">名字</span>
          <input
            type="text"
            className="bots-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="例如：架构审查员、周报助手"
            aria-label="同事名字"
            disabled={saving}
            autoFocus
          />
        </label>

        <label className="bots-field-group">
          <span className="bots-inspector-label">一句话岗位职责</span>
          <input
            type="text"
            className="bots-input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="描述这位同事主要帮你做什么"
            aria-label="岗位职责"
            disabled={saving}
          />
        </label>

        <button
          type="button"
          className="bots-disclosure-btn"
          aria-expanded={advancedMode === 'expanded'}
          onClick={() =>
            setAdvancedMode((prev) =>
              prev === 'expanded' ? 'collapsed' : 'expanded',
            )
          }
        >
          {advancedMode === 'expanded' ? (
            <ChevronDown size={14} strokeWidth={1.75} />
          ) : (
            <ChevronRight size={14} strokeWidth={1.75} />
          )}
          <span>高级选项</span>
        </button>

        {advancedMode === 'expanded' ? (
          <div className="bots-advanced-panel">
            <label className="bots-field-group">
              <span className="bots-inspector-label">自定义 @标识</span>
              <input
                type="text"
                className="bots-input"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="留空自动生成，如 reviewer"
                aria-label="自定义短标识"
                disabled={saving}
              />
            </label>

            <div className="bots-field-group">
              <span className="bots-inspector-label">执行引擎</span>
              <Select
                ariaLabel="选择执行引擎"
                className="bots-engine-select"
                value={modelHint}
                onChange={setModelHint}
                options={engineOptions}
                disabled={saving}
              />
            </div>

            <div className="bots-harness-switch-row">
              <span className="bots-inspector-label">绑定本机算力</span>
              <BaseSwitch
                checked={bindLocalHarness}
                onCheckedChange={(checked) => {
                  if (!saving) setBindLocalHarness(checked);
                }}
                ariaLabel="启用本机算力绑定"
              />
            </div>

            {bindLocalHarness ? (
              <BotHarnessBindingFields
                harness={localHarness}
                computeNodeId={computeNodeId}
                workspaceDir={workspaceDir}
                fallbackToCloud={fallbackToCloud}
                worktreeMode={worktreeMode}
                maxConcurrentTasks={maxConcurrentTasks}
                availableNodes={availableNodes}
                saving={saving}
                fieldClassName="bots-field-group"
                onHarnessChange={setLocalHarness}
                onComputeNodeIdChange={setComputeNodeId}
                onWorkspaceDirChange={setWorkspaceDir}
                onFallbackToCloudChange={setFallbackToCloud}
                onWorktreeModeChange={setWorktreeMode}
                onMaxConcurrentTasksChange={setMaxConcurrentTasks}
                onEnterKey={() => void handleSubmit()}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}

export interface CreateRoomDialogProps {
  readonly open: boolean;
  readonly saving: boolean;
  readonly bots: readonly BotSummary[];
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (payload: CreateRoomPayload) => Promise<boolean>;
}

export function CreateRoomDialog({
  open,
  saving,
  bots,
  onOpenChange,
  onSubmit,
}: CreateRoomDialogProps) {
  const [title, setTitle] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const toggleBot = (botId: string) => {
    setSelectedIds((prev) =>
      prev.includes(botId)
        ? prev.filter((id) => id !== botId)
        : [...prev, botId],
    );
  };

  const reset = () => {
    setTitle('');
    setSelectedIds([]);
  };

  const handleSubmit = async () => {
    if (!title.trim() || saving) return;
    const ok = await onSubmit({
      title: title.trim(),
      participantBotIds: selectedIds,
    });
    if (ok) reset();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
      title="新建协作房间"
      footer={
        <>
          <button
            type="button"
            className="bots-ghost-btn"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            取消
          </button>
          <button
            type="button"
            className="bots-primary-btn"
            disabled={saving || !title.trim()}
            onClick={() => void handleSubmit()}
          >
            {saving ? '创建中…' : '创建房间'}
          </button>
        </>
      }
    >
      <div className="bots-dialog-body">
        <label className="bots-field-group">
          <span className="bots-inspector-label">房间主题</span>
          <input
            type="text"
            className="bots-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="例如：版本发布协同、Q3 数据核对"
            aria-label="房间主题"
            disabled={saving}
            autoFocus
          />
        </label>

        {bots.length > 0 ? (
          <div className="bots-field-group">
            <span className="bots-inspector-label">
              参与同事（留空默认邀请全部已启用同事）
            </span>
            <div className="bots-preset-row">
              {bots.map((bot) => {
                const chosen = selectedIds.includes(bot.id);
                return (
                  <button
                    key={bot.id}
                    type="button"
                    aria-pressed={chosen}
                    className={`bots-preset-chip${chosen ? ' is-active' : ''}`}
                    onClick={() => toggleBot(bot.id)}
                  >
                    @{bot.handle}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}
