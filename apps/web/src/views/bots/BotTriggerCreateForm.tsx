import { useMemo, useState, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type {
  BotTriggerEventType,
  BotTriggerKind,
  CreateBotTriggerRequest,
} from '../../api/bots';
import {
  BOT_TRIGGER_EVENT_LABELS,
  BOT_TRIGGER_PRESETS,
  isImeComposing,
  parseSopGraphJsonInput,
  validateCronExpr,
  type BotTriggerPreset,
} from '../../hooks/botsWorkbenchHelpers';
import { BaseSwitch, Select, type SelectOption } from '../../primitives';

export interface BotTriggerCreateFormProps {
  readonly botId: string;
  readonly initialPreset?: BotTriggerPreset | null;
  readonly submitError?: string | null;
  readonly onClearSubmitError?: () => void;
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

const BASE_TIMEZONE_OPTIONS: SelectOption[] = [
  { value: 'Asia/Shanghai', label: '北京时间 (Asia/Shanghai)' },
  { value: 'UTC', label: '协调世界时 (UTC)' },
  { value: 'America/Los_Angeles', label: '太平洋时间 (America/Los_Angeles)' },
  { value: 'America/New_York', label: '美东时间 (America/New_York)' },
  { value: 'Europe/London', label: '伦敦时间 (Europe/London)' },
  { value: 'Asia/Tokyo', label: '东京时间 (Asia/Tokyo)' },
];

function detectDefaultTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return resolved && resolved.includes('/') ? resolved : 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

export function BotTriggerCreateForm({
  botId,
  initialPreset = null,
  submitError = null,
  onClearSubmitError,
  saving,
  onCancel,
  onSubmit,
}: BotTriggerCreateFormProps) {
  const defaultTz = useMemo(() => detectDefaultTimeZone(), []);
  const timezoneOptions = useMemo<SelectOption[]>(() => {
    if (BASE_TIMEZONE_OPTIONS.some((opt) => opt.value === defaultTz)) {
      return BASE_TIMEZONE_OPTIONS;
    }
    return [{ value: defaultTz, label: `本地时区 (${defaultTz})` }, ...BASE_TIMEZONE_OPTIONS];
  }, [defaultTz]);

  const [activePresetId, setActivePresetId] = useState(initialPreset?.id ?? '');
  const [name, setName] = useState(initialPreset?.name ?? '');
  const [kind, setKind] = useState<BotTriggerKind>(initialPreset?.kind ?? 'cron');
  const [cronExpr, setCronExpr] = useState(
    initialPreset?.kind === 'cron' ? initialPreset.cronExpr : '0 9 * * *',
  );
  const [timeZone, setTimeZone] = useState(defaultTz);
  const [eventType, setEventType] = useState<BotTriggerEventType>(
    initialPreset?.eventType ?? 'file.ingested',
  );
  const [promptTemplate, setPromptTemplate] = useState(initialPreset?.promptTemplate ?? '');
  const [requireHitl, setRequireHitl] = useState(false);
  const [quietPassEnabled, setQuietPassEnabled] = useState(true);
  const [sopOpen, setSopOpen] = useState(false);
  const [sopGraphText, setSopGraphText] = useState('');

  const cronCheck = useMemo(
    () => (kind === 'cron' ? validateCronExpr(cronExpr) : { valid: true }),
    [kind, cronExpr],
  );

  const sopCheck = useMemo(
    () => parseSopGraphJsonInput(sopGraphText),
    [sopGraphText],
  );

  const canSubmit =
    Boolean(name.trim()) &&
    Boolean(promptTemplate.trim()) &&
    cronCheck.valid &&
    sopCheck.ok &&
    !saving;

  const applyPreset = (preset: BotTriggerPreset) => {
    onClearSubmitError?.();
    setActivePresetId(preset.id);
    setName(preset.name);
    setKind(preset.kind);
    if (preset.kind === 'cron') setCronExpr(preset.cronExpr);
    if (preset.eventType) setEventType(preset.eventType);
    setPromptTemplate(preset.promptTemplate);
  };

  const handleSubmit = async () => {
    if (!canSubmit || !sopCheck.ok) return;
    const ok = await onSubmit(botId, {
      name: name.trim(),
      kind,
      cron_expr: kind === 'cron' ? cronExpr.trim() : null,
      event_type: kind === 'event' ? eventType : null,
      prompt_template: promptTemplate.trim(),
      enabled: true,
      require_hitl: requireHitl,
      time_zone: timeZone,
      quiet_pass_enabled: quietPassEnabled,
      ...(sopCheck.value ? { sop_graph_json: sopCheck.value } : {}),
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
        <>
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

          <div className="bots-field-group">
            <span className="bots-inspector-label">执行时区（IANA）</span>
            <Select
              ariaLabel="执行时区"
              className="bots-engine-select"
              value={timeZone}
              onChange={setTimeZone}
              options={timezoneOptions}
              disabled={saving}
            />
          </div>
        </>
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

      <div className="bots-trigger-switch-row">
        <span className="bots-inspector-label">无异常 (pass) 静默完成</span>
        <BaseSwitch
          checked={quietPassEnabled}
          ariaLabel="无异常 (pass) 静默完成"
          onCheckedChange={setQuietPassEnabled}
        />
      </div>

      <div className="bots-field-group">
        <button
          type="button"
          className="bots-disclosure-btn"
          aria-expanded={sopOpen}
          onClick={() => setSopOpen((prev) => !prev)}
        >
          <span>高级设置 · SOP 编排（可选）</span>
          {sopOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
        </button>
        {sopOpen ? (
          <>
            <textarea
              className="bots-trigger-textarea bots-mono-input"
              rows={4}
              value={sopGraphText}
              onChange={(e) => {
                onClearSubmitError?.();
                setSopGraphText(e.target.value);
              }}
              placeholder='{"nodes":[{"step":1,"title":"巡检汇总"}],"wires":[]}'
              aria-label="SOP 编排 JSON"
              disabled={saving}
            />
            {!sopCheck.ok ? (
              <span className="bots-field-error" role="alert">{sopCheck.error}</span>
            ) : null}
          </>
        ) : null}
      </div>

      {submitError ? (
        <div className="bots-field-error" role="alert">
          {submitError}
        </div>
      ) : null}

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
