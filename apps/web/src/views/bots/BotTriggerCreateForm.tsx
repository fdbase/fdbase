import { useMemo, useState, type KeyboardEvent } from 'react';
import type {
  BotTriggerEventType,
  BotTriggerKind,
  CreateBotTriggerRequest,
} from '../../api/bots';
import {
  BOT_TRIGGER_EVENT_LABELS,
  BOT_TRIGGER_PRESETS,
  isImeComposing,
  validateCronExpr,
  type BotTriggerPreset,
} from '../../hooks/botsWorkbenchHelpers';
import { BaseSwitch, Select, type SelectOption } from '../../primitives';

export interface BotTriggerCreateFormProps {
  readonly botId: string;
  readonly saving: boolean;
  readonly onCancel: () => void;
  readonly onSubmit: (botId: string, req: CreateBotTriggerRequest) => Promise<boolean>;
}

const KIND_OPTIONS: SelectOption[] = [
  { value: 'cron', label: '定时巡检 (Cron)' },
  { value: 'event', label: '事件触发' },
  { value: 'manual', label: '手动触发' },
];

const EVENT_OPTIONS: SelectOption[] = [
  { value: 'file.ingested', label: BOT_TRIGGER_EVENT_LABELS['file.ingested'] },
  { value: 'table.row_created', label: BOT_TRIGGER_EVENT_LABELS['table.row_created'] },
  { value: 'webhook.received', label: BOT_TRIGGER_EVENT_LABELS['webhook.received'] },
  { value: 'page.updated', label: BOT_TRIGGER_EVENT_LABELS['page.updated'] },
];

export function BotTriggerCreateForm({
  botId,
  saving,
  onCancel,
  onSubmit,
}: BotTriggerCreateFormProps) {
  const [activePresetId, setActivePresetId] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<BotTriggerKind>('cron');
  const [cronExpr, setCronExpr] = useState('0 9 * * *');
  const [eventType, setEventType] = useState<BotTriggerEventType>('file.ingested');
  const [promptTemplate, setPromptTemplate] = useState('');
  const [requireHitl, setRequireHitl] = useState(false);

  const cronCheck = useMemo(
    () => (kind === 'cron' ? validateCronExpr(cronExpr) : { valid: true }),
    [kind, cronExpr],
  );

  const canSubmit =
    Boolean(name.trim()) && Boolean(promptTemplate.trim()) && cronCheck.valid && !saving;

  const applyPreset = (preset: BotTriggerPreset) => {
    setActivePresetId(preset.id);
    setName(preset.name);
    setKind(preset.kind);
    if (preset.kind === 'cron') setCronExpr(preset.cronExpr);
    if (preset.eventType) setEventType(preset.eventType);
    setPromptTemplate(preset.promptTemplate);
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const ok = await onSubmit(botId, {
      name: name.trim(),
      kind,
      cron_expr: kind === 'cron' ? cronExpr.trim() : null,
      event_type: kind === 'event' ? eventType : null,
      prompt_template: promptTemplate.trim(),
      enabled: true,
      require_hitl: requireHitl,
    });
    if (ok) onCancel();
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter' && canSubmit) {
      event.preventDefault();
      void handleSubmit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <div className="bots-inspector-card" aria-label="新建值班触发器表单">
      <div className="bots-preset-row" aria-label="快捷预设">
        {BOT_TRIGGER_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={`bots-preset-chip${activePresetId === preset.id ? ' is-active' : ''}`}
            onClick={() => applyPreset(preset)}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <div className="bots-field-group">
        <span className="bots-inspector-label">触发器名称</span>
        <input
          type="text"
          className="bots-input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={handleInputKeyDown}
          placeholder="例如：每日早报、新文件自动整理"
          aria-label="触发器名称"
          disabled={saving}
        />
      </div>

      <div className="bots-field-group">
        <span className="bots-inspector-label">触发方式</span>
        <Select
          ariaLabel="触发方式"
          className="bots-engine-select"
          value={kind}
          onChange={(val) => setKind(val as BotTriggerKind)}
          options={KIND_OPTIONS}
          disabled={saving}
        />
      </div>

      {kind === 'cron' ? (
        <div className="bots-field-group">
          <span className="bots-inspector-label">Cron 表达式（分 时 日 月 周）</span>
          <input
            type="text"
            className="bots-input bots-mono-input"
            value={cronExpr}
            onChange={(e) => setCronExpr(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="0 9 * * *"
            aria-label="Cron 表达式"
            disabled={saving}
          />
          {!cronCheck.valid && cronCheck.reason ? (
            <span className="bots-field-error">{cronCheck.reason}</span>
          ) : null}
        </div>
      ) : null}

      {kind === 'event' ? (
        <div className="bots-field-group">
          <span className="bots-inspector-label">订阅事件</span>
          <Select
            ariaLabel="订阅事件"
            className="bots-engine-select"
            value={eventType}
            onChange={(val) => setEventType(val as BotTriggerEventType)}
            options={EVENT_OPTIONS}
            disabled={saving}
          />
        </div>
      ) : null}

      <div className="bots-field-group">
        <span className="bots-inspector-label">执行指令模板</span>
        <textarea
          className="bots-trigger-textarea"
          rows={3}
          value={promptTemplate}
          onChange={(e) => setPromptTemplate(e.target.value)}
          placeholder="触发时交给 AI 同事执行的任务指令…"
          aria-label="执行指令模板"
          disabled={saving}
        />
      </div>

      <div className="bots-trigger-switch-row">
        <span className="bots-inspector-label">执行前需人工审批</span>
        <BaseSwitch
          checked={requireHitl}
          ariaLabel="执行前需人工审批"
          onCheckedChange={setRequireHitl}
        />
      </div>

      <div className="bots-form-actions">
        <button type="button" className="bots-ghost-btn" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="bots-primary-btn"
          disabled={!canSubmit}
          onClick={() => void handleSubmit()}
        >
          创建触发器
        </button>
      </div>
    </div>
  );
}
