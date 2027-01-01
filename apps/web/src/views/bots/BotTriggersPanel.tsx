import { useMemo, useState } from 'react';
import {
  AlertTriangle, ChevronDown, ChevronUp, Clock, Loader2, Play, Plus, RotateCw, Trash2,
} from 'lucide-react';
import type {
  BotSummary,
  BotTrigger,
  BotTriggerKind,
  BotTriggerRun,
  CreateBotTriggerRequest,
  RunBotTriggerResponse,
} from '../../api/bots';
import {
  BOT_TRIGGER_EVENT_LABELS,
  BOT_TRIGGER_PRESETS,
  extractSopGraphPreview,
  formatTriggerDateTime,
  type BotTriggerPreset,
} from '../../hooks/botsWorkbenchHelpers';
import { ActionTooltip, BaseSwitch, Select, type SelectOption } from '../../primitives';
import { BotTriggerCreateForm } from './BotTriggerCreateForm';

export interface BotTriggersPanelProps {
  readonly bots: readonly BotSummary[];
  readonly inspectedBot: BotSummary | null;
  readonly triggers: readonly BotTrigger[];
  readonly runsByTriggerId: Readonly<Record<string, readonly BotTriggerRun[]>>;
  readonly loadingRunsId: string | null;
  readonly runningTriggerId: string | null;
  readonly triggerError?: string | null;
  readonly onClearTriggerError?: () => void;
  readonly saving: boolean;
  readonly onSelectInspectedBot: (botId: string) => void;
  readonly onCreateTrigger: (botId: string, req: CreateBotTriggerRequest) => Promise<boolean>;
  readonly onToggleTrigger: (triggerId: string, enabled: boolean) => Promise<void>;
  readonly onDeleteTrigger: (triggerId: string) => Promise<void>;
  readonly onRunTrigger: (triggerId: string) => Promise<RunBotTriggerResponse | null>;
  readonly onLoadRuns: (triggerId: string) => Promise<void>;
}

type DisplayRunItem =
  | { readonly kind: 'single'; readonly run: BotTriggerRun }
  | {
      readonly kind: 'collapsed_pass';
      readonly key: string;
      readonly count: number;
      readonly label: string;
      readonly latestStartedAt: string;
    };

function foldConsecutivePassRuns(
  triggerName: string,
  runs: readonly BotTriggerRun[],
): DisplayRunItem[] {
  const out: DisplayRunItem[] = [];
  let i = 0;
  while (i < runs.length) {
    if (runs[i].status === 'passed') {
      const start = i;
      while (i < runs.length && runs[i].status === 'passed') i += 1;
      const count = i - start;
      if (count >= 2) {
        out.push({
          kind: 'collapsed_pass',
          key: `pass-${runs[start].id}-${count}`,
          count,
          label: `值班巡检 · ${triggerName}（${count} 次无异常）`,
          latestStartedAt: runs[start].started_at,
        });
      } else {
        out.push({ kind: 'single', run: runs[start] });
      }
    } else {
      out.push({ kind: 'single', run: runs[i] });
      i += 1;
    }
  }
  return out;
}

function triggerKindLabel(kind: BotTriggerKind): string {
  if (kind === 'cron') return '定时';
  if (kind === 'event') return '事件';
  return '手动';
}

function statusDotClass(status: string): string {
  if (status === 'failed' || status === 'setup_wait') return 'is-failed';
  if (status === 'running') return 'is-waiting';
  if (status === 'succeeded' || status === 'completed' || status === 'passed') return 'is-done';
  return 'is-idle';
}

function statusLabel(status: string): string {
  if (status === 'running') return '运行中';
  if (status === 'passed') return '无异常静默';
  if (status === 'setup_wait') return '等待鉴权修复';
  if (status === 'succeeded' || status === 'completed') return '上次成功';
  if (status === 'failed') return '上次失败';
  return '尚未运行';
}

export function BotTriggersPanel({
  bots,
  inspectedBot,
  triggers,
  runsByTriggerId,
  loadingRunsId,
  runningTriggerId,
  triggerError,
  onClearTriggerError,
  saving,
  onSelectInspectedBot,
  onCreateTrigger,
  onToggleTrigger,
  onDeleteTrigger,
  onRunTrigger,
  onLoadRuns,
}: BotTriggersPanelProps) {
  const [formOpen, setFormOpen] = useState(false);
  const [initialPreset, setInitialPreset] = useState<BotTriggerPreset | null>(null);
  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);
  const [feedbackById, setFeedbackById] = useState<Readonly<Record<string, string>>>({});

  const botSelectOptions = useMemo<SelectOption[]>(
    () => bots.map((b) => ({ value: b.id, label: `${b.display_name} (@${b.handle})` })),
    [bots],
  );

  const botTriggers = useMemo(
    () => (inspectedBot ? triggers.filter((t) => t.bot_id === inspectedBot.id) : []),
    [triggers, inspectedBot],
  );

  const handleToggleRuns = (triggerId: string) => {
    if (expandedRunsId === triggerId) {
      setExpandedRunsId(null);
      return;
    }
    setExpandedRunsId(triggerId);
    void onLoadRuns(triggerId);
  };

  const handleRun = async (triggerId: string) => {
    const res = await onRunTrigger(triggerId);
    if (!res) return;
    const msg =
      res.run.status === 'passed'
        ? '巡检无异常，已静默完成'
        : res.posted_messages.length > 0
          ? '已试跑并同步至对话流'
          : res.run.status === 'failed' || res.run.status === 'setup_wait'
            ? '试跑失败，请展开查看原因'
            : '已试跑完成';
    setFeedbackById((prev) => ({ ...prev, [triggerId]: msg }));
  };

  if (!inspectedBot) {
    return <div className="bots-empty-note">暂无可配置值班的同事，请先创建 AI 同事。</div>;
  }

  return (
    <section className="bots-inspector-section" aria-label="自主值班触发器">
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

      <div className="bots-trigger-toolbar">
        <span className="bots-inspector-section-title">值班触发器</span>
        <button
          type="button"
          className="bots-ghost-btn"
          aria-expanded={formOpen}
          onClick={() => {
            onClearTriggerError?.();
            setInitialPreset(null);
            setFormOpen((prev) => !prev);
          }}
        >
          <Plus size={13} strokeWidth={1.75} />
          <span>{formOpen ? '收起表单' : '新建触发器'}</span>
        </button>
      </div>

      {formOpen ? (
        <BotTriggerCreateForm
          key={initialPreset?.id ?? 'custom'}
          botId={inspectedBot.id}
          initialPreset={initialPreset}
          submitError={triggerError}
          onClearSubmitError={onClearTriggerError}
          saving={saving}
          onCancel={() => {
            onClearTriggerError?.();
            setInitialPreset(null);
            setFormOpen(false);
          }}
          onSubmit={onCreateTrigger}
        />
      ) : null}

      {botTriggers.length === 0 ? (
        <div className="bots-empty-note">
          <span>尚未配置值班触发器，点击上方「新建触发器」或直接选用预设，让{inspectedBot.display_name}自动值班。</span>
          {!formOpen ? (
            <div className="bots-empty-presets" aria-label="快捷值班预设">
              {BOT_TRIGGER_PRESETS.slice(0, 2).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="bots-preset-chip"
                  onClick={() => {
                    onClearTriggerError?.();
                    setInitialPreset(preset);
                    setFormOpen(true);
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="bots-task-list">
          {botTriggers.map((trig) => {
            const running = runningTriggerId === trig.id;
            const expanded = expandedRunsId === trig.id;
            const runs = runsByTriggerId[trig.id] ?? [];
            const foldedRuns = foldConsecutivePassRuns(trig.name, runs);
            const loadingRuns = loadingRunsId === trig.id;
            const feedback = feedbackById[trig.id];
            const sopPreview = extractSopGraphPreview(trig.sop_graph_json);
            const isSetupWait = trig.last_status === 'setup_wait' || Boolean(trig.setup_wait_reason);
            const needsManualRetry = trig.last_status === 'failed' && !trig.retry_not_before;
            const scheduleText =
              trig.schedule_summary?.trim() ||
              (trig.kind === 'cron'
                ? trig.cron_expr || '未设置 Cron'
                : trig.kind === 'event' && trig.event_type
                  ? (BOT_TRIGGER_EVENT_LABELS[trig.event_type] ?? trig.event_type)
                  : '手动点击试跑');

            return (
              <article key={trig.id} className="bots-trigger-card">
                <div className="bots-task-top">
                  <div className="bots-trigger-title-group">
                    <span
                      className={`bots-status-dot ${statusDotClass(trig.last_status)}`}
                      title={statusLabel(trig.last_status)}
                      aria-label={statusLabel(trig.last_status)}
                    />
                    <span className="bots-task-title truncate">{trig.name}</span>
                  </div>
                  <BaseSwitch
                    checked={trig.enabled}
                    ariaLabel={`启用或停用触发器 ${trig.name}`}
                    onCheckedChange={(checked) => void onToggleTrigger(trig.id, checked)}
                  />
                </div>

                <div className="bots-trigger-meta">
                  <span className="bots-trigger-kind">{triggerKindLabel(trig.kind)}</span>
                  <span className="truncate" title={trig.cron_expr ?? scheduleText}>
                    {scheduleText}
                  </span>
                </div>

                {isSetupWait ? (
                  <div className="bots-field-error" role="status">
                    <AlertTriangle size={12} strokeWidth={1.75} aria-hidden="true" />
                    <span>
                      {trig.setup_wait_reason || '触发器已因鉴权失效暂停，修复凭据后可点击人工重试恢复。'}
                    </span>
                  </div>
                ) : null}

                {sopPreview ? (
                  <div className="bots-trigger-sop" title={sopPreview.stepTitles.join(' → ')}>
                    <span className="bots-trigger-sop-badge tabular-nums">
                      SOP · {sopPreview.stepCount} 步
                    </span>
                    <span className="bots-trigger-sop-steps truncate">
                      {sopPreview.stepTitles.join(' → ')}
                    </span>
                  </div>
                ) : null}

                <div className="bots-trigger-times tabular-nums">
                  <span>上次：{formatTriggerDateTime(trig.last_run_at)}</span>
                  {trig.retry_not_before ? (
                    <span>自动重试：{formatTriggerDateTime(trig.retry_not_before)}</span>
                  ) : trig.kind === 'cron' && trig.next_run_at ? (
                    <span>下次：{formatTriggerDateTime(trig.next_run_at)}</span>
                  ) : null}
                </div>

                {feedback ? <div className="bots-trigger-feedback">{feedback}</div> : null}

                <div className="bots-trigger-actions">
                  <button
                    type="button"
                    className="bots-pill-toggle"
                    disabled={running || saving}
                    onClick={() => void handleRun(trig.id)}
                  >
                    {running ? (
                      <Loader2 size={12} strokeWidth={2} className="bots-spin" />
                    ) : isSetupWait || needsManualRetry ? (
                      <RotateCw size={12} strokeWidth={1.75} />
                    ) : (
                      <Play size={12} strokeWidth={1.75} />
                    )}
                    <span>
                      {running
                        ? '试跑中…'
                        : isSetupWait || needsManualRetry
                          ? '人工重试'
                          : '立即试跑'}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="bots-disclosure-btn"
                    aria-expanded={expanded}
                    onClick={() => handleToggleRuns(trig.id)}
                  >
                    <Clock size={12} strokeWidth={1.75} />
                    <span>最近记录</span>
                    {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                  </button>

                  <ActionTooltip label="删除触发器" side="left">
                    <button
                      type="button"
                      className="bots-close-btn"
                      aria-label={`删除触发器 ${trig.name}`}
                      disabled={saving}
                      onClick={() => void onDeleteTrigger(trig.id)}
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                    </button>
                  </ActionTooltip>
                </div>

                {expanded ? (
                  <div className="bots-trigger-runs" aria-label="最近运行记录">
                    {loadingRuns ? (
                      <div className="bots-trigger-run-empty">正在加载运行记录…</div>
                    ) : foldedRuns.length === 0 ? (
                      <div className="bots-trigger-run-empty">暂无运行记录</div>
                    ) : (
                      foldedRuns.map((entry) =>
                        entry.kind === 'collapsed_pass' ? (
                          <div key={entry.key} className="bots-trigger-run-row">
                            <span
                              className="bots-status-dot is-done"
                              title="连续无异常静默折叠"
                              aria-label="连续无异常静默折叠"
                            />
                            <div className="bots-trigger-run-body">
                              <span className="bots-trigger-run-summary truncate">
                                {entry.label}
                              </span>
                              <span className="bots-trigger-run-time tabular-nums">
                                {formatTriggerDateTime(entry.latestStartedAt)}
                              </span>
                            </div>
                          </div>
                        ) : (
                          <div key={entry.run.id} className="bots-trigger-run-row">
                            <span
                              className={`bots-status-dot ${statusDotClass(entry.run.status)}`}
                              title={statusLabel(entry.run.status)}
                              aria-label={statusLabel(entry.run.status)}
                            />
                            <div className="bots-trigger-run-body">
                              <span className="bots-trigger-run-summary truncate">
                                {entry.run.error_message || entry.run.summary || entry.run.trigger_source}
                                {entry.run.acted ? ' · 已执行操作' : ''}
                              </span>
                              <span className="bots-trigger-run-time tabular-nums">
                                {formatTriggerDateTime(entry.run.started_at)}
                              </span>
                            </div>
                          </div>
                        ),
                      )
                    )}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
