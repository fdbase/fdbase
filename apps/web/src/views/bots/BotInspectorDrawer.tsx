import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Laptop, ShieldCheck, X } from 'lucide-react';
import {
  BOT_PLUGIN_CATALOG, LOCAL_HARNESS_KINDS, formatHarnessEngineLabel, normalizeHarnessEngineValue,
  type BotBindingRole, type BotCapabilityBinding, type BotHarnessStatus,
  type BotSummary, type BotTeamTask, type BotTrigger, type BotTriggerRun,
  type CreateBotTriggerRequest, type LocalHarnessBinding, type LocalHarnessKind,
  type RunBotTriggerResponse,
} from '../../api/bots';
import { CodyncAvatar } from '../../components/codync-avatar';
import { formatMessageTime, isImeComposing, PLUGIN_COPY } from '../../hooks/botsWorkbenchHelpers';
import type {
  CreateTeamTaskPayload, InspectorMode, OpenInspectorTab,
} from '../../hooks/useBotsWorkbench';
import { BaseSwitch, Select, type SelectOption } from '../../primitives';
import { BotTriggersPanel } from './BotTriggersPanel';

export interface BotInspectorDrawerProps {
  readonly mode: InspectorMode;
  readonly bots: readonly BotSummary[];
  readonly inspectedBot: BotSummary | null;
  readonly bindings: readonly BotCapabilityBinding[];
  readonly harnessStatus: BotHarnessStatus | null;
  readonly teamTasks: readonly BotTeamTask[];
  readonly triggers: readonly BotTrigger[];
  readonly runsByTriggerId: Readonly<Record<string, readonly BotTriggerRun[]>>;
  readonly loadingRunsId: string | null;
  readonly runningTriggerId: string | null;
  readonly triggerError?: string | null;
  readonly onClearTriggerError?: () => void;
  readonly engineOptions: SelectOption[];
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSwitchMode: (mode: OpenInspectorTab) => void;
  readonly onSelectInspectedBot: (botId: string) => void;
  readonly onUpdateBot: (
    botId: string,
    patch: { readonly enabled?: boolean; readonly model_hint?: string },
  ) => Promise<void>;
  readonly onUpdateHarnessBinding: (
    botId: string,
    binding: LocalHarnessBinding | null,
  ) => Promise<boolean>;
  readonly onUpsertBinding: (
    botId: string,
    pluginId: string,
    patch: { readonly enabled: boolean; readonly role: BotBindingRole; readonly require_hitl: boolean },
  ) => Promise<void>;
  readonly onCreateTeamTask: (payload: CreateTeamTaskPayload) => Promise<boolean>;
  readonly onCreateTrigger: (botId: string, req: CreateBotTriggerRequest) => Promise<boolean>;
  readonly onToggleTrigger: (triggerId: string, enabled: boolean) => Promise<void>;
  readonly onDeleteTrigger: (triggerId: string) => Promise<void>;
  readonly onRunTrigger: (triggerId: string) => Promise<RunBotTriggerResponse | null>;
  readonly onLoadRuns: (triggerId: string) => Promise<void>;
}

const ROLE_OPTIONS: SelectOption[] = [
  { value: 'read', label: '只读' },
  { value: 'write', label: '读写' },
  { value: 'admin', label: '管理' },
];

function taskDotClass(status: string): string {
  if (status === 'failed' || status === 'cancelled') return 'is-failed';
  if (status === 'running' || status === 'in_progress' || status === 'queued' || status === 'pending') {
    return 'is-waiting';
  }
  return 'is-done';
}

function taskStatusLabel(status: string): string {
  if (status === 'queued' || status === 'pending') return '排队中';
  if (status === 'running' || status === 'in_progress') return '执行中';
  if (status === 'completed') return '已完成';
  if (status === 'failed') return '失败';
  if (status === 'cancelled') return '已取消';
  return status;
}

export function BotInspectorDrawer(props: BotInspectorDrawerProps) {
  const {
    mode, bots, inspectedBot, bindings, harnessStatus, teamTasks, triggers, runsByTriggerId,
    loadingRunsId, runningTriggerId, triggerError, onClearTriggerError,
    engineOptions, saving, onClose, onSwitchMode,
    onSelectInspectedBot, onUpdateBot, onUpdateHarnessBinding, onUpsertBinding, onCreateTeamTask,
    onCreateTrigger, onToggleTrigger, onDeleteTrigger, onRunTrigger, onLoadRuns,
  } = props;

  const [fromBotId, setFromBotId] = useState('');
  const [toBotId, setToBotId] = useState('');
  const [taskTitle, setTaskTitle] = useState('');
  const [bindLocalEnabled, setBindLocalEnabled] = useState(false);
  const [localHarnessKind, setLocalHarnessKind] = useState<LocalHarnessKind>('zeroclaw');
  const [computeNodeId, setComputeNodeId] = useState('');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [fallbackToCloud, setFallbackToCloud] = useState(true);

  useEffect(() => {
    const binding = harnessStatus?.local_harness_binding ?? inspectedBot?.local_harness_binding ?? null;
    setBindLocalEnabled(Boolean(binding));
    setLocalHarnessKind(binding?.harness ?? 'zeroclaw');
    setComputeNodeId(binding?.compute_node_id ?? '');
    setWorkspaceDir(binding?.workspace_dir ?? '');
    setFallbackToCloud(binding?.fallback_to_cloud ?? true);
  }, [inspectedBot?.id, inspectedBot?.local_harness_binding, harnessStatus?.local_harness_binding]);

  const localHarnessOptions = useMemo<SelectOption[]>(
    () =>
      LOCAL_HARNESS_KINDS.map((kind) => ({
        value: kind,
        label: kind === 'zeroclaw' ? 'ZeroClaw（置顶默认）' : formatHarnessEngineLabel(kind),
      })),
    [],
  );

  const handleSaveHarnessBinding = async () => {
    if (!inspectedBot || saving) return;
    const nextBinding: LocalHarnessBinding | null = bindLocalEnabled
      ? {
          harness: localHarnessKind,
          compute_node_id: computeNodeId.trim() || null,
          workspace_dir: workspaceDir.trim() || null,
          fallback_to_cloud: fallbackToCloud,
        }
      : null;
    await onUpdateHarnessBinding(inspectedBot.id, nextBinding);
  };

  const handleHarnessInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleSaveHarnessBinding();
    }
  };

  const botSelectOptions = useMemo<SelectOption[]>(
    () => bots.map((b) => ({ value: b.id, label: `${b.display_name} (@${b.handle})` })),
    [bots],
  );
  const botNameMap = useMemo(() => new Map(bots.map((b) => [b.id, b.display_name])), [bots]);

  const currentEngineValue = inspectedBot
    ? normalizeHarnessEngineValue(inspectedBot.harness_engine ?? inspectedBot.model_hint)
    : 'zeroclaw';
  const effectiveEngineOptions = useMemo<SelectOption[]>(() => {
    if (!currentEngineValue || engineOptions.some((o) => o.value === currentEngineValue)) {
      return engineOptions;
    }
    return [
      ...engineOptions,
      { value: currentEngineValue, label: formatHarnessEngineLabel(currentEngineValue) },
    ];
  }, [currentEngineValue, engineOptions]);

  const effectiveFromId = fromBotId || inspectedBot?.id || bots[0]?.id || '';
  const effectiveToId =
    toBotId || bots.find((b) => b.id !== effectiveFromId)?.id || bots[0]?.id || '';

  const submitTeamTask = async () => {
    if (!effectiveFromId || !effectiveToId || !taskTitle.trim()) return;
    const ok = await onCreateTeamTask({
      fromBotId: effectiveFromId, toBotId: effectiveToId, title: taskTitle.trim(),
    });
    if (ok) setTaskTitle('');
  };

  const handleTaskKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void submitTeamTask();
    }
  };

  const open = mode !== 'closed';

  return (
    <aside className={`bots-inspector${open ? ' is-open' : ''}`} aria-label="同事设定与协作检查器" aria-hidden={!open}>
      <div className="bots-inspector-inner">
        <div className="bots-inspector-header">
          <div className="bots-inspector-tabs" role="tablist" aria-label="抽屉视图">
            {([
              ['bot', '设定与权限'],
              ['triggers', '值班触发'],
              ['tasks', '协作派活'],
            ] as const).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                role="tab"
                aria-selected={mode === tabId}
                className={`bots-inspector-tab${mode === tabId ? ' is-active' : ''}`}
                onClick={() => onSwitchMode(tabId)}
              >
                {label}
              </button>
            ))}
          </div>
          <button type="button" className="bots-close-btn" aria-label="收起侧边抽屉" onClick={onClose}>
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>

        <div className="bots-inspector-body">
          {mode === 'bot' ? (
            !inspectedBot ? (
              <div className="bots-empty-note">暂无可配置的同事，请先创建首位 AI 同事。</div>
            ) : (
              <>
                {bots.length > 1 ? (
                  <div className="bots-inspector-field">
                    <span className="bots-inspector-label">当前检视同事</span>
                    <Select
                      ariaLabel="选择检视的 AI 同事"
                      className="bots-engine-select"
                      value={inspectedBot.id}
                      onChange={onSelectInspectedBot}
                      options={botSelectOptions}
                      disabled={saving}
                    />
                  </div>
                ) : null}

                <section className="bots-inspector-card" aria-label="同事概况">
                  <div className="bots-profile-head">
                    <CodyncAvatar seed={inspectedBot.handle || inspectedBot.id} size="md" variant="bot" />
                    <div className="bots-profile-meta">
                      <span className="bots-profile-name truncate">{inspectedBot.display_name}</span>
                      <span className="bots-profile-handle truncate">@{inspectedBot.handle}</span>
                    </div>
                    <BaseSwitch
                      checked={inspectedBot.enabled}
                      ariaLabel={`启用或停用 ${inspectedBot.display_name}`}
                      onCheckedChange={(checked) => void onUpdateBot(inspectedBot.id, { enabled: checked })}
                    />
                  </div>
                  {inspectedBot.description ? <p className="bots-profile-desc">{inspectedBot.description}</p> : null}
                  <div className="bots-inspector-field">
                    <span className="bots-inspector-label">执行引擎</span>
                    <Select
                      ariaLabel="选择执行引擎"
                      className="bots-engine-select"
                      value={currentEngineValue}
                      onChange={(nextVal) => void onUpdateBot(inspectedBot.id, { model_hint: nextVal })}
                      options={effectiveEngineOptions}
                      disabled={saving}
                    />
                  </div>
                </section>

                <section className="bots-inspector-card bots-harness-card" aria-label="本机 Harness 绑定">
                  <div className="bots-harness-switch-row">
                    <div className="bots-harness-title-wrap">
                      <Laptop size={14} strokeWidth={1.75} />
                      <span className="bots-inspector-section-title">本机 Harness 绑定</span>
                    </div>
                    <BaseSwitch
                      checked={bindLocalEnabled}
                      ariaLabel="启用本机 Harness 路由"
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
                            ? 'is-done'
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
                    <div className="bots-harness-fields">
                      <div className="bots-inspector-field">
                        <span className="bots-inspector-label">本机执行引擎</span>
                        <Select
                          ariaLabel="选择本机执行引擎"
                          className="bots-engine-select"
                          value={localHarnessKind}
                          onChange={(nextVal) => setLocalHarnessKind(nextVal as LocalHarnessKind)}
                          options={localHarnessOptions}
                          disabled={saving}
                        />
                      </div>
                      <label className="bots-inspector-field">
                        <span className="bots-inspector-label">算力节点 ID</span>
                        <input
                          type="text"
                          className="bots-input"
                          value={computeNodeId}
                          onChange={(e) => setComputeNodeId(e.target.value)}
                          onKeyDown={handleHarnessInputKeyDown}
                          placeholder="例如：desktop-mac-studio（留空自动匹配）"
                          aria-label="本机算力节点 ID"
                          disabled={saving}
                        />
                      </label>
                      <label className="bots-inspector-field">
                        <span className="bots-inspector-label">工作区目录</span>
                        <input
                          type="text"
                          className="bots-input"
                          value={workspaceDir}
                          onChange={(e) => setWorkspaceDir(e.target.value)}
                          onKeyDown={handleHarnessInputKeyDown}
                          placeholder="例如：/Users/dev/project（可选）"
                          aria-label="本机工作区目录"
                          disabled={saving}
                        />
                      </label>
                      <div className="bots-harness-switch-row">
                        <span className="bots-harness-hint">节点离线时自动回退云端</span>
                        <BaseSwitch
                          checked={fallbackToCloud}
                          ariaLabel="离线回退云端"
                          onCheckedChange={(checked) => {
                            if (!saving) setFallbackToCloud(checked);
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <p className="bots-profile-desc">未绑定本机算力节点，所有调用默认在服务端云端执行。</p>
                  )}

                  <div className="bots-harness-actions">
                    {inspectedBot.local_harness_binding ? (
                      <button
                        type="button"
                        className="bots-ghost-btn"
                        disabled={saving}
                        onClick={() => void onUpdateHarnessBinding(inspectedBot.id, null)}
                      >
                        切回纯云端
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="bots-primary-btn"
                      disabled={saving}
                      onClick={() => void handleSaveHarnessBinding()}
                    >
                      {saving ? '保存中…' : '保存绑定'}
                    </button>
                  </div>
                </section>

                <section className="bots-inspector-section" aria-label="能力权限矩阵">
                  <div className="bots-inspector-section-title">能力权限矩阵</div>
                  <div className="bots-matrix-list">
                    {BOT_PLUGIN_CATALOG.map((plugin) => {
                      const current = bindings.find((b) => b.plugin_id === plugin.id);
                      const enabled = current?.enabled ?? false;
                      const role: BotBindingRole = current?.role ?? 'read';
                      const requireHitl = current?.require_hitl ?? true;
                      const copy = PLUGIN_COPY[plugin.id] ?? { label: plugin.label, summary: '空间能力权限' };
                      return (
                        <div key={plugin.id} className="bots-matrix-row">
                          <div className="bots-matrix-row-top">
                            <div className="bots-matrix-plugin" title={plugin.id}>
                              <span className="bots-matrix-plugin-name">{copy.label}</span>
                              <span className="bots-matrix-plugin-desc">{copy.summary}</span>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={enabled}
                              className={`bots-pill-toggle${enabled ? ' is-enabled' : ''}`}
                              disabled={saving}
                              onClick={() =>
                                void onUpsertBinding(inspectedBot.id, plugin.id, {
                                  enabled: !enabled, role, require_hitl: requireHitl,
                                })
                              }
                            >
                              {enabled ? '已授权' : '未授权'}
                            </button>
                          </div>
                          <div className="bots-matrix-controls">
                            <Select
                              ariaLabel={`${copy.label}权限级别`}
                              className="bots-role-select"
                              value={role}
                              disabled={saving || !enabled}
                              options={ROLE_OPTIONS}
                              onChange={(nextVal) =>
                                void onUpsertBinding(inspectedBot.id, plugin.id, {
                                  enabled, role: nextVal as BotBindingRole, require_hitl: requireHitl,
                                })
                              }
                            />
                            <button
                              type="button"
                              role="switch"
                              aria-checked={requireHitl}
                              className={`bots-pill-toggle${requireHitl && enabled ? ' is-on' : ''}`}
                              disabled={saving || !enabled}
                              onClick={() =>
                                void onUpsertBinding(inspectedBot.id, plugin.id, {
                                  enabled, role, require_hitl: !requireHitl,
                                })
                              }
                            >
                              <ShieldCheck size={12} strokeWidth={1.75} />
                              <span>写入需审批</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              </>
            )
          ) : mode === 'triggers' ? (
            <BotTriggersPanel
              bots={bots}
              inspectedBot={inspectedBot}
              triggers={triggers}
              runsByTriggerId={runsByTriggerId}
              loadingRunsId={loadingRunsId}
              runningTriggerId={runningTriggerId}
              triggerError={triggerError}
              onClearTriggerError={onClearTriggerError}
              saving={saving}
              onSelectInspectedBot={onSelectInspectedBot}
              onCreateTrigger={onCreateTrigger}
              onToggleTrigger={onToggleTrigger}
              onDeleteTrigger={onDeleteTrigger}
              onRunTrigger={onRunTrigger}
              onLoadRuns={onLoadRuns}
            />
          ) : (
            <section className="bots-inspector-section" aria-label="团队协作派活">
              <div className="bots-inspector-card">
                <div className="bots-inspector-section-title">发起协作任务</div>
                {bots.length === 0 ? (
                  <p className="bots-profile-desc">先创建 AI 同事，再指派跨同事协作任务。</p>
                ) : (
                  <>
                    <div className="bots-task-pair">
                      <Select ariaLabel="发起同事" className="bots-engine-select" value={effectiveFromId} onChange={setFromBotId} options={botSelectOptions} disabled={saving} />
                      <Select ariaLabel="接收同事" className="bots-engine-select" value={effectiveToId} onChange={setToBotId} options={botSelectOptions} disabled={saving} />
                    </div>
                    <input
                      type="text"
                      className="bots-input"
                      value={taskTitle}
                      onChange={(e) => setTaskTitle(e.target.value)}
                      onKeyDown={handleTaskKeyDown}
                      placeholder="输入派活目标，回车提交…"
                      aria-label="协作任务标题"
                      disabled={saving}
                    />
                    <div className="bots-form-actions">
                      <button type="button" className="bots-primary-btn" disabled={saving || !taskTitle.trim()} onClick={() => void submitTeamTask()}>
                        派发任务
                      </button>
                    </div>
                  </>
                )}
              </div>

              <div className="bots-inspector-section-title">近期协作记录</div>
              {teamTasks.length === 0 ? (
                <div className="bots-empty-note">暂无同事间派活记录。</div>
              ) : (
                <div className="bots-task-list">
                  {teamTasks.map((task) => (
                    <div key={task.id} className="bots-task-row">
                      <div className="bots-task-top">
                        <span className="bots-task-title truncate">{task.title}</span>
                        <span className={`bots-status-dot ${taskDotClass(task.status)}`} title={taskStatusLabel(task.status)} aria-label={taskStatusLabel(task.status)} />
                      </div>
                      <div className="bots-task-meta">
                        <span className="truncate">
                          {(task.from_bot_id ? botNameMap.get(task.from_bot_id) : '成员') ?? task.from_bot_id}
                          {' → '}
                          {botNameMap.get(task.to_bot_id) ?? task.to_bot_id}
                        </span>
                        <span className="tabular-nums">{formatMessageTime(task.created_at)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </aside>
  );
}
