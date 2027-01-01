import type {
  BotTrigger,
  BotTriggerKind,
  BotTriggerRun,
  RunBotTriggerResponse,
} from '../../api/bots';
import { BOT_TRIGGER_EVENT_LABELS } from '../../hooks/botsWorkbenchHelpers';

export type DisplayRunItem =
  | { readonly kind: 'single'; readonly run: BotTriggerRun }
  | {
      readonly kind: 'collapsed_pass';
      readonly key: string;
      readonly count: number;
      readonly label: string;
      readonly latestStartedAt: string;
    };

export function foldConsecutivePassRuns(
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

export function triggerKindLabel(kind: BotTriggerKind): string {
  if (kind === 'cron') return '定时';
  if (kind === 'event') return '事件';
  return '手动';
}

export function statusDotClass(status: string): string {
  if (status === 'failed' || status === 'setup_wait') return 'is-failed';
  if (status === 'running') return 'is-waiting';
  if (status === 'succeeded' || status === 'completed' || status === 'passed') return 'is-done';
  return 'is-idle';
}

export function statusLabel(status: string): string {
  if (status === 'running') return '运行中';
  if (status === 'passed') return '无异常静默';
  if (status === 'setup_wait') return '等待鉴权修复';
  if (status === 'succeeded' || status === 'completed') return '上次成功';
  if (status === 'failed') return '上次失败';
  return '尚未运行';
}

export function formatRunFeedback(res: RunBotTriggerResponse): string {
  if (res.run.status === 'passed') return '巡检无异常，已静默完成';
  if (res.posted_messages.length > 0) return '已试跑并同步至对话流';
  if (res.run.status === 'failed' || res.run.status === 'setup_wait') {
    return '试跑失败，请展开查看原因';
  }
  return '已试跑完成';
}

export function resolveTriggerScheduleText(trig: BotTrigger): string {
  if (trig.schedule_summary?.trim()) return trig.schedule_summary.trim();
  if (trig.kind === 'cron') return trig.cron_expr || '未设置 Cron';
  if (trig.kind === 'event' && trig.event_type) {
    return BOT_TRIGGER_EVENT_LABELS[trig.event_type] ?? trig.event_type;
  }
  return '手动点击试跑';
}
