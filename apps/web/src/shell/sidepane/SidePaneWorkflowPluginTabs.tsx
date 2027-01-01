import { useEffect, useState } from 'react';
import { Activity, Blocks, ExternalLink, Workflow } from 'lucide-react';
import {
  getWorkflowRun,
  listWorkflowRuns,
  type WorkflowRunDetail,
  type WorkflowRunSummary,
} from '../../api/workflows';
import { useAppConversations, useAppWorkspace } from '../../state/app-store';
import { MarkdownText } from '../../views/chat/MarkdownText';
import { useSidePane } from './sidePaneStore';
import type { SidePaneTab } from './sidePaneTypes';

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

type WorkflowRunLoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'detail'; readonly detail: WorkflowRunDetail }
  | { readonly kind: 'list'; readonly runs: readonly WorkflowRunSummary[] }
  | { readonly kind: 'error'; readonly message: string };

export function SidePaneWorkflowRunTab({ tab }: { readonly tab: SidePaneTab }) {
  const { activeSpaceId, navigation, openSidePaneTab } = useSidePane();
  const [state, setState] = useState<WorkflowRunLoadState>({ kind: 'loading' });
  const runId = tab.payload?.workflowRunId;

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    if (runId) {
      getWorkflowRun(runId, controller.signal)
        .then((detail) => {
          if (!controller.signal.aborted) setState({ kind: 'detail', detail });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState({ kind: 'error', message: '暂无法加载工作流运行记录' });
          }
        });
    } else if (activeSpaceId) {
      listWorkflowRuns(activeSpaceId, tab.payload?.workflowId, controller.signal)
        .then((runs) => {
          if (!controller.signal.aborted) setState({ kind: 'list', runs });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState({ kind: 'error', message: '暂无法加载运行列表' });
          }
        });
    } else {
      setState({ kind: 'list', runs: [] });
    }
    return () => controller.abort();
  }, [activeSpaceId, runId, tab.payload?.workflowId]);

  if (state.kind === 'loading') {
    return <div className="side-pane-empty">正在加载工作流运行…</div>;
  }
  if (state.kind === 'error') {
    return (
      <div className="side-pane-content-scroll">
        <div className="side-pane-error-note">{state.message}</div>
      </div>
    );
  }
  if (state.kind === 'list') {
    if (state.runs.length === 0) {
      return (
        <div className="side-pane-empty">
          <span className="side-pane-empty-icon" aria-hidden="true">
            <Workflow size={18} strokeWidth={1.75} />
          </span>
          <p className="side-pane-empty-title">暂无工作流运行记录</p>
        </div>
      );
    }
    return (
      <div className="side-pane-content-scroll">
        {state.runs.slice(0, 15).map((run) => (
          <button
            key={run.id}
            type="button"
            className="side-pane-rec-row"
            onClick={() =>
              openSidePaneTab({
                kind: 'workflow_run',
                title: `运行 ${run.id.slice(0, 8)}`,
                uri: `fdb://${run.space_id}/workflows/runs/${run.id}`,
                payload: { workflowRunId: run.id, workflowId: run.workflow_id },
              })
            }
          >
            <Workflow size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="side-pane-rec-body">
              <span className="side-pane-rec-title truncate">
                Run {run.id.slice(0, 8)} · {run.status}
              </span>
              <span className="side-pane-rec-meta tabular-nums">
                {formatShortTime(run.started_at)}
              </span>
            </span>
          </button>
        ))}
      </div>
    );
  }

  const { run, steps } = state.detail;
  return (
    <div className="side-pane-panel">
      <div className="side-pane-content-header">
        <div className="side-pane-content-head-meta">
          <h3 className="side-pane-content-title truncate">
            工作流运行 {run.id.slice(0, 8)}
          </h3>
          <span className="side-pane-content-sub tabular-nums">
            {run.status} · {formatShortTime(run.started_at)}
          </span>
        </div>
        {navigation.openWorkflowInWorkspace ? (
          <button
            type="button"
            className="side-pane-action-btn"
            onClick={() => navigation.openWorkflowInWorkspace?.()}
          >
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>在工作流中打开</span>
          </button>
        ) : null}
      </div>
      <div className="side-pane-content-scroll selectable">
        {run.error_message ? (
          <div className="side-pane-error-note">{run.error_message}</div>
        ) : null}
        {steps.map((step) => (
          <div key={step.id} className="side-pane-detail-block">
            <span className="side-pane-detail-label">
              {step.step_key} · {step.status}
            </span>
            <span className="side-pane-detail-value">{step.step_name}</span>
            {step.error_message ? (
              <div className="side-pane-error-note">{step.error_message}</div>
            ) : null}
            {step.output_json !== null && step.output_json !== undefined ? (
              <pre className="side-pane-code-well">
                {JSON.stringify(step.output_json, null, 2)}
              </pre>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

export function SidePaneAgentInspectTab() {
  const { activeConversationId, activeSpaceId, isLocalRuntime } = useSidePane();
  const { plugins, tools } = useAppWorkspace();
  const { conversations } = useAppConversations();
  const activeConv = conversations.find((c) => c.id === activeConversationId);

  return (
    <div className="side-pane-panel">
      <div className="side-pane-content-header">
        <div className="side-pane-content-head-meta">
          <h3 className="side-pane-content-title">运行态与诊断</h3>
          <span className="side-pane-content-sub">
            {isLocalRuntime ? '桌面本地运行态' : '远程 Web 运行态'}
          </span>
        </div>
        <span className="side-pane-pill">
          <Activity size={11} strokeWidth={1.85} aria-hidden="true" />
          <span>在线</span>
        </span>
      </div>

      <div className="side-pane-content-scroll selectable">
        <div className="side-pane-detail-block">
          <span className="side-pane-detail-label">当前会话</span>
          <span className="side-pane-detail-value">
            {activeConv ? activeConv.title : '未选定会话'}
          </span>
        </div>
        <div className="side-pane-detail-block">
          <span className="side-pane-detail-label">已挂载能力</span>
          <span className="side-pane-detail-value tabular-nums">
            空间 {activeSpaceId ?? '—'} · 已启用插件{' '}
            {plugins.filter((p) => p.enabled).length} 项 · 可用工具 {tools.length}{' '}
            项
          </span>
        </div>
      </div>
    </div>
  );
}

export function SidePanePluginViewTab({ tab }: { readonly tab: SidePaneTab }) {
  const name = tab.payload?.extensionName || tab.title;
  const desc =
    tab.payload?.extensionDescription ||
    '此扩展已通过统一 SidePaneTabRegistry 收编为副屏一等标签（detail_inspector / side_pane 槽位）。';
  const url = tab.payload?.url;

  return (
    <div className="side-pane-panel" data-testid="sidepane-plugin-view">
      <div className="side-pane-content-header">
        <div className="side-pane-content-head-meta">
          <h3 className="side-pane-content-title truncate">{name}</h3>
          <span className="side-pane-content-sub truncate">
            {tab.payload?.extensionSlot || 'detail_inspector'} · {tab.uri}
          </span>
        </div>
        {url && /^https?:\/\//i.test(url) ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="side-pane-action-btn"
          >
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>新窗口打开</span>
          </a>
        ) : null}
      </div>

      <div className="side-pane-content-scroll">
        <div className="side-pane-detail-block">
          <span className="side-pane-detail-label">
            <Blocks size={11} strokeWidth={1.75} aria-hidden="true" /> 扩展槽位
          </span>
          <span className="side-pane-detail-value">{desc}</span>
        </div>
        {tab.payload?.fallbackContent ? (
          <div className="side-pane-detail-block selectable">
            <MarkdownText content={tab.payload.fallbackContent} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
