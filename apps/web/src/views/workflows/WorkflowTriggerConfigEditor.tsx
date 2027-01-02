import { useState, type KeyboardEvent } from 'react';
import { Check, Copy } from 'lucide-react';
import type { WorkflowId, WorkflowTriggerKind } from '../../api/workflows';
import { Select } from '../../primitives';
import {
  CRON_PRESETS,
  EVENT_TYPE_DESCRIPTIONS,
  EVENT_TYPE_OPTIONS,
  UPDATER_WORKFLOW_EVENT_OPTIONS,
} from './workflowConstants';
import {
  asRecord,
  buildWebhookCurl,
  buildWebhookUrl,
  formatJsonCompact,
  parseJsonStrict,
} from './workflowHelpers';

export interface WorkflowTriggerConfigEditorProps {
  mode: 'create' | 'edit';
  workflowId?: WorkflowId;
  triggerKind: WorkflowTriggerKind;
  triggerConfigText: string;
  hasWebhookSecret: boolean;
  webhookSecretAction: 'keep' | 'set' | 'clear';
  webhookSecretValue: string;
  onChangeTriggerConfigText: (next: string) => void;
  onChangeWebhookSecret: (
    action: 'keep' | 'set' | 'clear',
    value: string,
  ) => void;
}

export function WorkflowTriggerConfigEditor({
  mode,
  workflowId,
  triggerKind,
  triggerConfigText,
  hasWebhookSecret,
  webhookSecretAction,
  webhookSecretValue,
  onChangeTriggerConfigText,
  onChangeWebhookSecret,
}: WorkflowTriggerConfigEditorProps) {
  const [copied, setCopied] = useState<'url' | 'curl' | null>(null);
  const parsed = parseJsonStrict(triggerConfigText);
  const cfg = parsed.ok ? asRecord(parsed.value) : {};

  const patchConfig = (patch: Record<string, unknown>) => {
    const next = { ...cfg, ...patch };
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete next[k];
    }
    onChangeTriggerConfigText(formatJsonCompact(next));
  };

  const handleGuardEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
    }
  };

  const copySnippet = (kind: 'url' | 'curl', text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(kind);
        window.setTimeout(() => {
          setCopied((prev) => (prev === kind ? null : prev));
        }, 1800);
      });
    }
  };

  if (triggerKind === 'manual') {
    return (
      <div className="wf-trigger-editor-panel">
        <p className="wf-field-hint">
          手动触发支持在控制台“立即运行”或由 Agent 工具按需发起，并传入自定义 JSON 参数。
        </p>
      </div>
    );
  }

  if (triggerKind === 'webhook') {
    const webhookUrl = workflowId ? buildWebhookUrl(workflowId) : null;
    const webhookCurl = workflowId
      ? buildWebhookCurl(
          workflowId,
          webhookSecretAction === 'set'
            ? webhookSecretValue.trim().length > 0
            : webhookSecretAction === 'clear'
              ? false
              : hasWebhookSecret,
        )
      : null;

    return (
      <div className="wf-trigger-editor-panel">
        {webhookUrl ? (
          <div className="wf-field">
            <span className="wf-label">Webhook 回调地址</span>
            <div className="wf-inline-copy-row">
              <code className="wf-trigger-url selectable truncate">
                {webhookUrl}
              </code>
              <button
                type="button"
                className="wf-btn-secondary"
                onClick={() => copySnippet('url', webhookUrl)}
              >
                {copied === 'url' ? (
                  <Check size={12} strokeWidth={2} />
                ) : (
                  <Copy size={12} strokeWidth={1.75} />
                )}
                <span>{copied === 'url' ? '已复制' : '复制'}</span>
              </button>
            </div>
          </div>
        ) : (
          <p className="wf-field-hint">
            创建完成后将自动生成专属回调地址：
            <code className="wf-mono-inline">
              /api/v1/workflows/&lt;id&gt;/webhook
            </code>
          </p>
        )}

        <div className="wf-field">
          <div className="wf-field-header-row">
            <span className="wf-label">
              Webhook 签名密钥（请求头 X-Webhook-Secret）
            </span>
            {mode === 'edit' && hasWebhookSecret ? (
              <div className="wf-chip-group">
                <button
                  type="button"
                  className={`wf-chip-btn${webhookSecretAction === 'keep' ? ' is-active' : ''}`}
                  onClick={() => onChangeWebhookSecret('keep', '')}
                >
                  保持现有密钥
                </button>
                <button
                  type="button"
                  className={`wf-chip-btn${webhookSecretAction === 'set' ? ' is-active' : ''}`}
                  onClick={() => onChangeWebhookSecret('set', webhookSecretValue)}
                >
                  轮换新密钥
                </button>
                <button
                  type="button"
                  className={`wf-chip-btn${webhookSecretAction === 'clear' ? ' is-active' : ''}`}
                  onClick={() => onChangeWebhookSecret('clear', '')}
                >
                  清除密钥
                </button>
              </div>
            ) : null}
          </div>

          {mode === 'create' ||
          !hasWebhookSecret ||
          webhookSecretAction === 'set' ? (
            <input
              type="password"
              className="wf-input wf-mono-input"
              placeholder={
                mode === 'edit'
                  ? '输入新密钥以轮换（留空则保持不变）'
                  : '建议设置高强度随机密钥，用于校验外部 Webhook 调用'
              }
              value={webhookSecretValue}
              onChange={(e) =>
                onChangeWebhookSecret(
                  e.target.value.length > 0 ? 'set' : 'keep',
                  e.target.value,
                )
              }
              onKeyDown={handleGuardEnter}
            />
          ) : webhookSecretAction === 'clear' ? (
            <p className="wf-field-hint">保存后将从密钥库清除当前 Webhook 密钥。</p>
          ) : (
            <p className="wf-field-hint">已加密存储于系统密钥库，当前不会明文回显。</p>
          )}
        </div>

        {webhookCurl ? (
          <div className="wf-field">
            <div className="wf-field-header-row">
              <span className="wf-label">curl 测试命令</span>
              <button
                type="button"
                className="wf-chip-btn"
                onClick={() => copySnippet('curl', webhookCurl)}
              >
                {copied === 'curl' ? '已复制' : '复制命令'}
              </button>
            </div>
            <pre className="wf-json-preview selectable">{webhookCurl}</pre>
          </div>
        ) : null}
      </div>
    );
  }

  if (triggerKind === 'schedule') {
    const cron =
      typeof cfg.cron === 'string'
        ? cfg.cron
        : typeof cfg.cron_expr === 'string'
          ? cfg.cron_expr
          : '';
    const timezone =
      typeof cfg.timezone === 'string'
        ? cfg.timezone
        : typeof cfg.time_zone === 'string'
          ? cfg.time_zone
          : 'Asia/Shanghai';

    return (
      <div className="wf-trigger-editor-panel">
        <div className="wf-form-row">
          <label className="wf-field">
            <span className="wf-label">Cron 表达式（5 段：分 时 日 月 周）</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              placeholder="例如：0 9 * * *"
              value={cron}
              onChange={(e) =>
                patchConfig({
                  cron: e.target.value,
                  timezone,
                  cron_expr: undefined,
                })
              }
              onKeyDown={handleGuardEnter}
            />
          </label>

          <label className="wf-field">
            <span className="wf-label">IANA 时区</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              placeholder="Asia/Shanghai 或 UTC"
              value={timezone}
              onChange={(e) =>
                patchConfig({
                  cron,
                  timezone: e.target.value,
                  time_zone: undefined,
                })
              }
              onKeyDown={handleGuardEnter}
            />
          </label>
        </div>

        <div className="wf-chip-group">
          <span className="wf-step-meta-label">常用预设</span>
          {CRON_PRESETS.map((preset) => (
            <button
              key={preset.cron}
              type="button"
              className={`wf-chip-btn${cron.trim() === preset.cron ? ' is-active' : ''}`}
              onClick={() => patchConfig({ cron: preset.cron, timezone })}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>
    );
  }

  // Event trigger
  const eventType =
    typeof cfg.event_type === 'string'
      ? cfg.event_type
      : typeof cfg.event === 'string'
        ? cfg.event
        : 'tables.row.created';
  const filterVal = cfg.filter;
  const filterText =
    filterVal !== undefined ? formatJsonCompact(filterVal) : '';
  const eventDescription = EVENT_TYPE_DESCRIPTIONS[eventType];

  return (
    <div className="wf-trigger-editor-panel">
      <div className="wf-form-row">
        <label className="wf-field">
          <span className="wf-label">订阅事件类型</span>
          <Select
            ariaLabel="订阅事件类型"
            value={eventType}
            onChange={(val) =>
              patchConfig({
                event_type: val,
                event: undefined,
              })
            }
            options={EVENT_TYPE_OPTIONS}
          />
        </label>

        <label className="wf-field">
          <span className="wf-label">触发配置 JSON（含可选 filter）</span>
          <input
            type="text"
            className="wf-input wf-mono-input"
            placeholder='{"event_type": "updater.available", "filter": {}}'
            value={triggerConfigText}
            onChange={(e) => onChangeTriggerConfigText(e.target.value)}
            onKeyDown={handleGuardEnter}
          />
        </label>
      </div>

      <div className="wf-chip-group" data-updater-event-presets="true">
        <span className="wf-step-meta-label">系统更新事件</span>
        {UPDATER_WORKFLOW_EVENT_OPTIONS.map((preset) => (
          <button
            key={preset.value}
            type="button"
            className={`wf-chip-btn${eventType === preset.value ? ' is-active' : ''}`}
            title={preset.description}
            aria-pressed={eventType === preset.value}
            onClick={() =>
              patchConfig({
                event_type: preset.value,
                event: undefined,
              })
            }
          >
            {preset.shortLabel}
          </button>
        ))}
      </div>

      {!parsed.ok ? (
        <p className="wf-field-error" role="alert">
          {parsed.error}
        </p>
      ) : eventDescription ? (
        <p className="wf-field-hint">
          {eventDescription}
          {filterText ? '（已配置事件过滤条件）' : ''}
        </p>
      ) : filterText ? (
        <p className="wf-field-hint">当前已配置事件过滤条件。</p>
      ) : null}
    </div>
  );
}
