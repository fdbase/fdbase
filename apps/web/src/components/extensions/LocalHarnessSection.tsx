import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  desktopBridge,
  type AcpRegistryAgent,
  type FallbackStatus,
  type UsageLimitsResponse,
} from '../../api/desktopBridge';
import { BaseSwitch, ModalDialog } from '../../primitives';
import {
  isHarnessEnabled,
  readHarnessPrefs,
  setDefaultHarnessEngine,
  setHarnessEnabled,
  subscribeHarnessPrefs,
  type LocalHarnessPrefs,
} from './harnessPrefs';

export interface LocalHarnessSectionProps {
  /** Compact header when embedded at top of UnifiedCatalogTab. */
  readonly compact?: boolean;
}

const NATIVE_L1_ORDER: Record<string, number> = {
  claude: 0,
  codex: 1,
  pi: 2,
};

const PROVIDER_ALIASES: Record<string, readonly string[]> = {
  claude: ['claude', 'anthropic', 'claude-code'],
  codex: ['codex', 'openai'],
  gemini: ['gemini', 'google'],
  pi: ['pi', 'pi-agent'],
};

const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const UNSAFE_COMMAND_PATTERN = /[\s/\\;|&$`><(){}'"*?~!=]/;

function hasUnsafeCommandChars(value: string): boolean {
  if (UNSAFE_COMMAND_PATTERN.test(value) || value.includes('..')) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

type HarnessAsyncStatus =
  | { kind: 'loading' }
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'notice'; tone: 'success' | 'error'; text: string };

type HarnessModalState =
  | { kind: 'closed' }
  | { kind: 'add' }
  | { kind: 'delete'; agent: AcpRegistryAgent };

function isNativeL1Agent(agent: AcpRegistryAgent): boolean {
  return (
    agent.tier === 'l1' ||
    agent.protocol === 'native-l1' ||
    Object.hasOwn(NATIVE_L1_ORDER, agent.id)
  );
}

function isCustomAgent(agent: AcpRegistryAgent): boolean {
  return agent.builtin === false || agent.source === 'user_registry';
}

function isAgentAvailable(agent: AcpRegistryAgent): boolean {
  return Boolean(agent.available ?? agent.installed);
}

function compareAgents(a: AcpRegistryAgent, b: AcpRegistryAgent): number {
  const aL1 = isNativeL1Agent(a);
  const bL1 = isNativeL1Agent(b);
  if (aL1 && bL1) {
    return (NATIVE_L1_ORDER[a.id] ?? 99) - (NATIVE_L1_ORDER[b.id] ?? 99);
  }
  if (aL1) return -1;
  if (bL1) return 1;

  const aCustom = isCustomAgent(a);
  const bCustom = isCustomAgent(b);
  if (aCustom !== bCustom) return aCustom ? -1 : 1;

  return a.name.localeCompare(b.name, 'zh-CN');
}

function formatCommandSummary(agent: AcpRegistryAgent): string {
  const cmd = agent.command || agent.binary || agent.id;
  const args = agent.args && agent.args.length > 0 ? ` ${agent.args.join(' ')}` : '';
  const pathPart = agent.binaryPath ? ` · ${agent.binaryPath}` : '';
  return `${cmd}${args}${pathPart}`;
}

interface AgentTelemetryHint {
  readonly text: string;
  readonly tone: 'muted' | 'warn';
}

function resolveAgentHint(
  agent: AcpRegistryAgent,
  usage: UsageLimitsResponse | null,
  fallback: FallbackStatus | null,
): AgentTelemetryHint | null {
  if (fallback?.profiles) {
    const matchedProfile = fallback.profiles.find(
      (item) => item.profile.engine.toLowerCase() === agent.id.toLowerCase(),
    );
    if (
      matchedProfile &&
      !matchedProfile.isAvailable &&
      typeof matchedProfile.cooldownRemainingSecs === 'number' &&
      matchedProfile.cooldownRemainingSecs > 0
    ) {
      return {
        text: `冷却中 · 约 ${Math.ceil(matchedProfile.cooldownRemainingSecs)} 秒后恢复`,
        tone: 'warn',
      };
    }
  }

  if (usage?.providers) {
    const aliases = PROVIDER_ALIASES[agent.id.toLowerCase()] ?? [
      agent.id.toLowerCase(),
    ];
    const matchedUsage = usage.providers.find((provider) =>
      aliases.includes(provider.provider.toLowerCase()),
    );
    if (matchedUsage && matchedUsage.available) {
      const pctWindow = matchedUsage.windows.find(
        (win) =>
          typeof win.utilizationPct === 'number' &&
          Number.isFinite(win.utilizationPct),
      );
      if (pctWindow && typeof pctWindow.utilizationPct === 'number') {
        const pct = Math.max(0, Math.min(100, Math.round(pctWindow.utilizationPct)));
        return {
          text: `近期额度已用 ${pct}%`,
          tone: pct >= 85 ? 'warn' : 'muted',
        };
      }
      const totalRequests = matchedUsage.windows.reduce(
        (acc, win) => acc + (win.usedRequests || 0),
        0,
      );
      if (totalRequests > 0) {
        return {
          text: `近期已调用 ${totalRequests} 次`,
          tone: 'muted',
        };
      }
    }
  }

  return null;
}

export function LocalHarnessSection({
  compact = false,
}: LocalHarnessSectionProps) {
  const [agents, setAgents] = useState<readonly AcpRegistryAgent[]>([]);
  const [usageLimits, setUsageLimits] = useState<UsageLimitsResponse | null>(
    null,
  );
  const [fallbackStatus, setFallbackStatus] = useState<FallbackStatus | null>(
    null,
  );
  const [prefs, setPrefs] = useState<LocalHarnessPrefs>(() =>
    readHarnessPrefs(),
  );
  const [status, setStatus] = useState<HarnessAsyncStatus>({
    kind: 'loading',
  });
  const [modal, setModal] = useState<HarnessModalState>({ kind: 'closed' });
  const [moreExpanded, setMoreExpanded] = useState<boolean>(false);

  // Add custom tool form fields
  const [customId, setCustomId] = useState<string>('');
  const [customName, setCustomName] = useState<string>('');
  const [customCommand, setCustomCommand] = useState<string>('');
  const [customArgs, setCustomArgs] = useState<string>('');
  const [formError, setFormError] = useState<string | null>(null);

  const isComposingRef = useRef<boolean>(false);

  const isLoading = status.kind === 'loading';
  const isBusy = status.kind === 'busy';

  useEffect(() => {
    return subscribeHarnessPrefs((next) => {
      setPrefs(next);
    });
  }, []);

  const loadLocalHarnesses = useCallback(async () => {
    setStatus({ kind: 'loading' });
    try {
      const [registry, usage, fallback] = await Promise.all([
        desktopBridge.getHarnessRegistry(),
        desktopBridge.getUsageLimits(),
        desktopBridge.getFallbackStatus(),
      ]);
      setAgents(registry?.agents ?? []);
      setUsageLimits(usage);
      setFallbackStatus(fallback);
      setStatus({ kind: 'idle' });
    } catch {
      setStatus({
        kind: 'notice',
        tone: 'error',
        text: '读取本机助手检测结果失败，请稍后重试。',
      });
    }
  }, []);

  useEffect(() => {
    void loadLocalHarnesses();
  }, [loadLocalHarnesses]);

  const { readyAgents, unavailableAgents } = useMemo(() => {
    const sorted = [...agents].sort(compareAgents);
    const ready: AcpRegistryAgent[] = [];
    const unavailable: AcpRegistryAgent[] = [];
    for (const agent of sorted) {
      if (isAgentAvailable(agent)) {
        ready.push(agent);
      } else {
        unavailable.push(agent);
      }
    }
    return { readyAgents: ready, unavailableAgents: unavailable };
  }, [agents]);

  const openAddDialog = () => {
    setCustomId('');
    setCustomName('');
    setCustomCommand('');
    setCustomArgs('');
    setFormError(null);
    setModal({ kind: 'add' });
  };

  const handleToggleEnabled = (agent: AcpRegistryAgent, nextEnabled: boolean) => {
    const updated = setHarnessEnabled(agent.id, nextEnabled);
    setPrefs(updated);
    setStatus({
      kind: 'notice',
      tone: 'success',
      text: `已${nextEnabled ? '启用' : '停用'}本机工具「${agent.name}」。`,
    });
  };

  const handleSetDefault = (agent: AcpRegistryAgent) => {
    const isCurrentDefault = prefs.defaultEngineId === agent.id;
    const updated = setDefaultHarnessEngine(isCurrentDefault ? null : agent.id);
    setPrefs(updated);
    setStatus({
      kind: 'notice',
      tone: 'success',
      text: isCurrentDefault
        ? `已取消「${agent.name}」的默认本机引擎设置。`
        : `已将「${agent.name}」设为默认本机引擎。`,
    });
  };

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (
      event.key === 'Enter' &&
      (isComposingRef.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229)
    ) {
      event.preventDefault();
    }
  };

  const handleCreateCustomTool = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isComposingRef.current || isBusy) return;

    const id = customId.trim().toLowerCase();
    const name = customName.trim();
    const command = customCommand.trim();
    const args = customArgs
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    if (!AGENT_ID_PATTERN.test(id)) {
      setFormError('工具标识需以小写字母或数字开头，仅允许小写字母、数字、连字符和下划线。');
      return;
    }
    if (!name) {
      setFormError('请输入显示名称。');
      return;
    }
    if (!command || hasUnsafeCommandChars(command)) {
      setFormError('启动命令需为单个可执行文件名，不可包含路径分隔符或特殊符号。');
      return;
    }

    setFormError(null);
    setStatus({ kind: 'busy' });
    const saved = await desktopBridge.upsertHarnessAgent({
      id,
      name,
      command,
      binary: command,
      args,
    });
    if (!saved) {
      setStatus({ kind: 'idle' });
      setFormError('保存自定义工具失败，请确认标识未与内置工具冲突且格式有效。');
      return;
    }
    setModal({ kind: 'closed' });
    await loadLocalHarnesses();
    setStatus({
      kind: 'notice',
      tone: 'success',
      text: `已添加自定义工具「${saved.name}」。`,
    });
  };

  const handleConfirmDelete = async () => {
    if (modal.kind !== 'delete' || isBusy) return;
    const target = modal.agent;
    setStatus({ kind: 'busy' });
    const removed = await desktopBridge.removeHarnessAgent(target.id);
    setModal({ kind: 'closed' });
    if (!removed) {
      setStatus({
        kind: 'notice',
        tone: 'error',
        text: `删除自定义工具「${target.name}」失败。`,
      });
      return;
    }
    if (prefs.defaultEngineId === target.id) {
      setPrefs(setDefaultHarnessEngine(null));
    }
    await loadLocalHarnesses();
    setStatus({
      kind: 'notice',
      tone: 'success',
      text: `已删除自定义工具「${target.name}」。`,
    });
  };

  return (
    <section className="lh-section" aria-label="本机助手引擎">
      <div className="ext-header">
        <div>
          {compact ? (
            <h3 className="lh-heading-compact">本机助手引擎</h3>
          ) : (
            <h2 className="ext-heading">本机助手引擎</h2>
          )}
          <p className="ext-desc">
            自动识别本机已安装的本地 AI 助手工具，启用后可在对话和机器人中直接调用。
          </p>
        </div>
        <div className="ext-header-actions">
          <button
            type="button"
            className="ext-action-btn"
            disabled={isLoading || isBusy}
            onClick={() => void loadLocalHarnesses()}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            <span>{isLoading ? '检测中…' : '刷新本机检测'}</span>
          </button>
          <button
            type="button"
            className="ext-action-btn is-primary"
            disabled={isBusy}
            onClick={openAddDialog}
          >
            <Plus size={13} strokeWidth={2} />
            <span>添加自定义工具</span>
          </button>
        </div>
      </div>

      {status.kind === 'notice' ? (
        <div
          className={`ext-notice${status.tone === 'error' ? ' is-error' : ' is-success'}`}
          role={status.tone === 'error' ? 'alert' : 'status'}
        >
          <span>{status.text}</span>
        </div>
      ) : null}

      {/* Ready on this Mac */}
      <div className="lh-group-head">
        <span className="ext-section-title">已在本机就绪</span>
        <span className="ext-pill tabular-nums">{readyAgents.length}</span>
      </div>

      <div className="ext-card">
        {isLoading && agents.length === 0 ? (
          <div className="ext-empty-state">正在扫描本机已安装的助手工具…</div>
        ) : readyAgents.length === 0 ? (
          <div className="ext-empty-state">
            暂未检测到已安装的本机助手工具。安装 Claude Code、Codex、Gemini 等 CLI 后点击「刷新本机检测」，或添加自定义工具。
          </div>
        ) : (
          readyAgents.map((agent) => {
            const enabled = isHarnessEnabled(prefs, agent.id);
            const isDefault = prefs.defaultEngineId === agent.id && enabled;
            const custom = isCustomAgent(agent);
            const nativeL1 = isNativeL1Agent(agent);
            const hint = resolveAgentHint(agent, usageLimits, fallbackStatus);

            return (
              <div key={agent.id} className="ext-row">
                <div className="ext-row-info">
                  <div className="ext-badges">
                    <span className="ext-row-title">{agent.name}</span>
                    {isDefault ? (
                      <span className="lh-default-pill">默认</span>
                    ) : null}
                    {nativeL1 ? (
                      <span className="ext-pill">原生适配</span>
                    ) : custom ? (
                      <span className="ext-pill">自定义</span>
                    ) : null}
                    {agent.version ? (
                      <span className="ext-pill tabular-nums">
                        v{agent.version}
                      </span>
                    ) : null}
                  </div>
                  <span className="ext-row-sub lh-cmd-line">
                    {formatCommandSummary(agent)}
                  </span>
                  {hint ? (
                    <span
                      className={`lh-telemetry-hint tabular-nums${hint.tone === 'warn' ? ' is-warn' : ''}`}
                    >
                      {hint.text}
                    </span>
                  ) : null}
                </div>

                <div className="ext-row-actions">
                  <button
                    type="button"
                    className={`ext-action-btn${isDefault ? ' is-active-default' : ''}`}
                    disabled={isBusy || !enabled}
                    aria-label={
                      isDefault
                        ? `取消 ${agent.name} 的默认本机引擎`
                        : `将 ${agent.name} 设为默认本机引擎`
                    }
                    onClick={() => handleSetDefault(agent)}
                  >
                    {isDefault ? (
                      <>
                        <Check size={13} strokeWidth={2} />
                        <span>已设为默认</span>
                      </>
                    ) : (
                      <span>设为默认本机引擎</span>
                    )}
                  </button>
                  <BaseSwitch
                    checked={enabled}
                    onCheckedChange={(checked) =>
                      handleToggleEnabled(agent, checked)
                    }
                    ariaLabel={`${enabled ? '停用' : '启用'} ${agent.name}`}
                  />
                  {custom ? (
                    <button
                      type="button"
                      className="ext-action-btn is-danger"
                      disabled={isBusy}
                      aria-label={`删除自定义工具 ${agent.name}`}
                      onClick={() => setModal({ kind: 'delete', agent })}
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                      <span>删除</span>
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Collapsible: More connectable tools (not yet installed) */}
      {unavailableAgents.length > 0 ? (
        <div className="lh-more-wrap">
          <button
            type="button"
            className="lh-more-toggle"
            aria-expanded={moreExpanded}
            onClick={() => setMoreExpanded((prev) => !prev)}
          >
            <span className="lh-more-title">
              {moreExpanded ? (
                <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span>更多可接入工具</span>
              <span className="ext-pill tabular-nums">
                {unavailableAgents.length}
              </span>
            </span>
            <span className="ext-row-sub">
              {moreExpanded ? '收起列表' : '未在本机检测到，安装后可直接使用'}
            </span>
          </button>

          {moreExpanded ? (
            <div className="lh-more-list">
              {unavailableAgents.map((agent) => {
                const custom = isCustomAgent(agent);
                return (
                  <div key={agent.id} className="ext-row">
                    <div className="ext-row-info">
                      <div className="ext-badges">
                        <span className="ext-row-title">{agent.name}</span>
                        {custom ? (
                          <span className="ext-pill">自定义</span>
                        ) : null}
                      </div>
                      <span className="ext-row-sub lh-cmd-line">
                        {formatCommandSummary(agent)}
                      </span>
                    </div>
                    <div className="ext-row-actions">
                      <span className="ext-pill">未安装</span>
                      {custom ? (
                        <button
                          type="button"
                          className="ext-action-btn is-danger"
                          disabled={isBusy}
                          aria-label={`删除自定义工具 ${agent.name}`}
                          onClick={() => setModal({ kind: 'delete', agent })}
                        >
                          <Trash2 size={13} strokeWidth={1.75} />
                          <span>删除</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Add Custom Tool ModalDialog */}
      <ModalDialog
        open={modal.kind === 'add'}
        onOpenChange={(open) => {
          if (!isBusy) setModal(open ? { kind: 'add' } : { kind: 'closed' });
        }}
        title="添加自定义工具"
        description="登记本机命令行 AI 助手工具，保存后将纳入自动检测与对话引擎选择。"
        footer={
          <>
            <button
              type="button"
              className="ext-action-btn"
              disabled={isBusy}
              onClick={() => setModal({ kind: 'closed' })}
            >
              取消
            </button>
            <button
              type="submit"
              form="lh-add-custom-form"
              className="ext-action-btn is-primary"
              disabled={
                isBusy ||
                !customId.trim() ||
                !customName.trim() ||
                !customCommand.trim()
              }
            >
              {isBusy ? '保存中…' : '保存工具'}
            </button>
          </>
        }
      >
        <form
          id="lh-add-custom-form"
          className="lh-form"
          onSubmit={(e) => void handleCreateCustomTool(e)}
          onKeyDown={handleFormKeyDown}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
        >
          {formError ? (
            <div className="ext-notice is-error" role="alert">
              {formError}
            </div>
          ) : null}

          <div className="ext-form-grid">
            <div className="ext-field">
              <label className="ext-label" htmlFor="lh-custom-id">
                工具标识
              </label>
              <input
                id="lh-custom-id"
                className="ext-input"
                value={customId}
                onChange={(e) => setCustomId(e.target.value)}
                placeholder="例如：my-assistant"
                autoComplete="off"
                disabled={isBusy}
                required
              />
            </div>

            <div className="ext-field">
              <label className="ext-label" htmlFor="lh-custom-name">
                显示名称
              </label>
              <input
                id="lh-custom-name"
                className="ext-input"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="例如：我的本机助手"
                disabled={isBusy}
                required
              />
            </div>

            <div className="ext-field">
              <label className="ext-label" htmlFor="lh-custom-cmd">
                启动命令
              </label>
              <input
                id="lh-custom-cmd"
                className="ext-input"
                value={customCommand}
                onChange={(e) => setCustomCommand(e.target.value)}
                placeholder="例如：my-assistant-cli"
                autoComplete="off"
                disabled={isBusy}
                required
              />
            </div>

            <div className="ext-field">
              <label className="ext-label" htmlFor="lh-custom-args">
                启动参数（可选，空格分隔）
              </label>
              <input
                id="lh-custom-args"
                className="ext-input"
                value={customArgs}
                onChange={(e) => setCustomArgs(e.target.value)}
                placeholder="例如：serve"
                autoComplete="off"
                disabled={isBusy}
              />
            </div>
          </div>
          <p className="ext-row-sub">
            标识仅支持小写字母、数字、连字符和下划线；启动命令需为本机已安装的可执行命令名。
          </p>
        </form>
      </ModalDialog>

      {/* Delete Custom Tool Confirmation Dialog */}
      <ModalDialog
        open={modal.kind === 'delete'}
        onOpenChange={(open) => {
          if (!open && !isBusy) setModal({ kind: 'closed' });
        }}
        title="删除自定义工具"
        footer={
          <>
            <button
              type="button"
              className="ext-action-btn"
              disabled={isBusy}
              onClick={() => setModal({ kind: 'closed' })}
            >
              取消
            </button>
            <button
              type="button"
              className="ext-action-btn is-danger"
              disabled={isBusy}
              onClick={() => void handleConfirmDelete()}
            >
              {isBusy ? '删除中…' : '删除工具'}
            </button>
          </>
        }
      >
        <p className="ext-dialog-desc">
          {modal.kind === 'delete'
            ? `确定删除自定义工具「${modal.agent.name}」吗？删除后将从本机助手列表中移除，不会卸载本机程序文件。`
            : ''}
        </p>
      </ModalDialog>
    </section>
  );
}
