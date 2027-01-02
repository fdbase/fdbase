import { useState } from 'react';
import { CalendarClock, Check, Copy, Radio, Terminal, Webhook } from 'lucide-react';
import type { WorkflowDefinitionSummary } from '../../api/workflows';
import { EVENT_TYPE_LABELS } from './workflowConstants';
import {
  asRecord,
  buildWebhookCurl,
  buildWebhookUrl,
  formatDateTime,
} from './workflowHelpers';

export interface WorkflowTriggerSummaryStripProps {
  workflow: WorkflowDefinitionSummary;
}

export function WorkflowTriggerSummaryStrip({
  workflow,
}: WorkflowTriggerSummaryStripProps) {
  const [copiedKey, setCopiedKey] = useState<'url' | 'curl' | null>(null);
  const [curlExpanded, setCurlExpanded] = useState(false);

  const copyText = (key: 'url' | 'curl', text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopiedKey(key);
        window.setTimeout(() => {
          setCopiedKey((prev) => (prev === key ? null : prev));
        }, 1800);
      });
    }
  };

  if (workflow.trigger_kind === 'webhook') {
    const webhookUrl = buildWebhookUrl(workflow.id);
    const webhookCurl = buildWebhookCurl(
      workflow.id,
      workflow.has_webhook_secret,
    );

    return (
      <div className="wf-trigger-strip">
        <div className="wf-trigger-strip-row">
          <span className="wf-trigger-strip-label">
            <Webhook size={13} strokeWidth={1.75} />
            <span>Webhook 入口</span>
          </span>
          <code className="wf-trigger-url selectable truncate">
            {webhookUrl}
          </code>
          <span className="wf-meta-pill">
            {workflow.has_webhook_secret ? '已配置密钥校验' : '未配置密钥'}
          </span>
          <button
            type="button"
            className="wf-btn-secondary"
            onClick={() => copyText('url', webhookUrl)}
          >
            {copiedKey === 'url' ? (
              <Check size={12} strokeWidth={2} />
            ) : (
              <Copy size={12} strokeWidth={1.75} />
            )}
            <span>{copiedKey === 'url' ? '已复制' : '复制 URL'}</span>
          </button>
          <button
            type="button"
            className="wf-btn-secondary"
            onClick={() => setCurlExpanded((prev) => !prev)}
          >
            <Terminal size={12} strokeWidth={1.75} />
            <span>{curlExpanded ? '收起 curl' : 'curl 示例'}</span>
          </button>
        </div>
        {curlExpanded ? (
          <div className="wf-curl-box">
            <pre className="wf-json-preview selectable">{webhookCurl}</pre>
            <button
              type="button"
              className="wf-btn-secondary wf-curl-copy-btn"
              onClick={() => copyText('curl', webhookCurl)}
            >
              {copiedKey === 'curl' ? (
                <Check size={12} strokeWidth={2} />
              ) : (
                <Copy size={12} strokeWidth={1.75} />
              )}
              <span>{copiedKey === 'curl' ? '已复制命令' : '复制 curl'}</span>
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  const triggerCfg = asRecord(workflow.trigger_config_json);

  if (workflow.trigger_kind === 'schedule') {
    const cronExpr =
      typeof triggerCfg.cron === 'string'
        ? triggerCfg.cron
        : typeof triggerCfg.cron_expr === 'string'
          ? triggerCfg.cron_expr
          : '';
    const timezone =
      typeof triggerCfg.timezone === 'string'
        ? triggerCfg.timezone
        : typeof triggerCfg.time_zone === 'string'
          ? triggerCfg.time_zone
          : 'UTC';

    return (
      <div className="wf-trigger-strip">
        <div className="wf-trigger-strip-row">
          <span className="wf-trigger-strip-label">
            <CalendarClock size={13} strokeWidth={1.75} />
            <span>定时规则</span>
          </span>
          <code className="wf-step-key">{cronExpr || '未配置 Cron'}</code>
          <span className="wf-meta-pill">{timezone}</span>
          {workflow.next_run_at ? (
            <span className="wf-meta-pill tabular-nums">
              下次执行：{formatDateTime(workflow.next_run_at)}
            </span>
          ) : null}
          {workflow.last_run_at ? (
            <span className="wf-meta-pill tabular-nums">
              上次执行：{formatDateTime(workflow.last_run_at)}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  if (workflow.trigger_kind === 'event') {
    const eventType =
      typeof triggerCfg.event_type === 'string'
        ? triggerCfg.event_type
        : typeof triggerCfg.event === 'string'
          ? triggerCfg.event
          : '';
    const eventLabel = eventType ? EVENT_TYPE_LABELS[eventType] : undefined;

    return (
      <div className="wf-trigger-strip">
        <div className="wf-trigger-strip-row">
          <span className="wf-trigger-strip-label">
            <Radio size={13} strokeWidth={1.75} />
            <span>监听事件</span>
          </span>
          {eventLabel ? (
            <span className="wf-meta-pill">{eventLabel}</span>
          ) : null}
          <code className="wf-step-key">{eventType || '未指定事件类型'}</code>
          {triggerCfg.filter !== undefined ? (
            <span className="wf-meta-pill">含过滤条件</span>
          ) : null}
        </div>
      </div>
    );
  }

  return null;
}
