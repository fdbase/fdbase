import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  Loader2,
  Plug,
  Search,
  Terminal,
} from 'lucide-react';
import type { ToolTraceStep, ToolTraceStepStatus } from './ThinkingRow';
import { stripMarkdownPreview } from './approvalCopy';
import {
  basenameOfToolPath,
  classifyToolRendererKind,
  extractEditDiffData,
  extractExecuteLabel,
  extractFileChipPath,
  extractSearchPhrase,
  extractSubagentMeta,
  formatToolDuration,
  getToolExpandState,
  isExecuteScrollFrozen,
  setToolExpandState,
  stripMcpToolPrefix,
  type ToolRendererKind,
} from './toolGrouping';
import './zcode-chat.css';

function formatPayloadText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function StatusGlyph({ status, kind }: { readonly status: ToolTraceStepStatus; readonly kind: ToolRendererKind }) {
  if (status === 'running') return <Loader2 size={12} strokeWidth={2} className="thinking-row-spin" />;
  if (status === 'pending_approval') return <span className="thinking-row-amber-dot" />;
  if (status === 'failed') return <AlertCircle size={12} strokeWidth={2} />;
  if (kind === 'read') return <FileText size={12} strokeWidth={1.85} />;
  if (kind === 'edit') return <FileCode2 size={12} strokeWidth={1.85} />;
  if (kind === 'search') return <Search size={12} strokeWidth={1.85} />;
  if (kind === 'execute') return <Terminal size={12} strokeWidth={1.85} />;
  if (kind === 'subagent') return <Bot size={12} strokeWidth={1.85} />;
  return <Plug size={12} strokeWidth={1.85} />;
}

function usePersistedExpand(expandKey: string, defaultExpanded: boolean): readonly [boolean, () => void] {
  const [expanded, setExpanded] = useState<boolean>(() => {
    const saved = getToolExpandState(expandKey);
    return saved !== undefined ? saved : defaultExpanded;
  });
  const toggle = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      setToolExpandState(expandKey, next);
      return next;
    });
  }, [expandKey]);
  return [expanded, toggle] as const;
}

function ExecuteOutputViewport({ outputText, status }: { readonly outputText: string; readonly status: ToolTraceStepStatus }) {
  const viewportRef = useRef<HTMLPreElement | null>(null);
  const frozenRef = useRef(false);
  const [frozen, setFrozen] = useState(false);

  const handleScroll = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const nextFrozen = isExecuteScrollFrozen({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
    if (nextFrozen !== frozenRef.current) {
      frozenRef.current = nextFrozen;
      setFrozen(nextFrozen);
    }
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || frozenRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [outputText]);

  if (!outputText && status !== 'running') {
    return <div className="zcode-tool-empty-output">无输出</div>;
  }

  return (
    <div className="zcode-exec-output-wrap">
      <pre
        ref={viewportRef}
        className="zcode-exec-output selectable"
        data-scroll-frozen={frozen ? 'true' : 'false'}
        onScroll={handleScroll}
      >
        {outputText || '执行中…'}
      </pre>
      {frozen ? <div className="zcode-exec-frozen-hint">已暂停自动滚底</div> : null}
    </div>
  );
}

export interface ToolStepRendererProps {
  readonly step: ToolTraceStep;
  readonly expandKey: string;
  readonly nested?: boolean;
  readonly defaultExpanded?: boolean;
  readonly onInspectFile?: (path: string) => void;
  readonly onPreviewDiff?: (payload: { path: string; diff: string; language?: string }) => void;
}

export function ToolStepRenderer({
  step,
  expandKey,
  nested = false,
  defaultExpanded = false,
  onInspectFile,
  onPreviewDiff,
}: ToolStepRendererProps) {
  const kind = classifyToolRendererKind(step);
  const [expanded, toggleExpanded] = usePersistedExpand(expandKey, defaultExpanded || step.status === 'failed');
  const [mcpParamsOpen, toggleMcpParams] = usePersistedExpand(`${expandKey}:params`, false);
  const editDiffData = useMemo(() => (kind === 'edit' ? extractEditDiffData(step) : null), [kind, step]);
  const durationLabel = formatToolDuration(step.duration_ms);
  const isRunning = step.status === 'running';
  const itemClass = `zcode-tool-item zcode-tool-kind-${kind} is-${step.status}${nested ? ' is-nested' : ''}`;
  const chevron = expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />;

  if (kind === 'read') {
    const filePath = extractFileChipPath(step);
    const errorText = step.status === 'failed' ? formatPayloadText(step.output) : '';
    const expandable = Boolean(errorText);
    return (
      <div className={itemClass} data-tool-kind="read">
        <div className="zcode-tool-item-trigger">
          <span className="zcode-tool-status-icon" aria-hidden="true"><StatusGlyph status={step.status} kind="read" /></span>
          <span className="zcode-tool-read-verb">读取</span>
          {onInspectFile ? (
            <button type="button" className="zcode-tool-file-chip tone-focus" title={filePath} onClick={() => onInspectFile(filePath)}>
              {basenameOfToolPath(filePath)}
            </button>
          ) : (
            <span className="zcode-tool-file-chip" title={filePath}>{basenameOfToolPath(filePath)}</span>
          )}
          <span className="spacer" />
          {durationLabel ? <span className="zcode-tool-duration tabular-nums">{durationLabel}</span> : null}
          {expandable ? (
            <button type="button" className="thinking-row-chevron tone-focus" aria-expanded={expanded} aria-label="切换错误详情" onClick={toggleExpanded}>
              {chevron}
            </button>
          ) : null}
        </div>
        {expandable && expanded ? (
          <div className="zcode-tool-payloads">
            <div className="zcode-tool-payload-label">错误详情</div>
            <pre className="zcode-tool-payload-pre selectable">{errorText}</pre>
          </div>
        ) : null}
      </div>
    );
  }

  if (kind === 'subagent') {
    const { agentType, taskLabel } = extractSubagentMeta(step);
    return (
      <div className={itemClass} data-tool-kind="subagent">
        <div className="zcode-tool-item-trigger">
          <span className="zcode-tool-status-icon" aria-hidden="true"><StatusGlyph status={step.status} kind="subagent" /></span>
          <span className="zcode-tool-subagent-badge">{agentType}</span>
          <span className={isRunning ? 'zcode-tool-summary zcode-shimmer-text' : 'zcode-tool-summary'}>{taskLabel}</span>
          {step.status === 'completed' ? <span className="zcode-tool-subagent-done" aria-label="已完成"><Check size={11} strokeWidth={2.3} /></span> : null}
          {durationLabel ? <span className="zcode-tool-duration tabular-nums">{durationLabel}</span> : null}
        </div>
      </div>
    );
  }

  if (kind === 'edit' && editDiffData) {
    const hasDetails = editDiffData.lines.length > 0 || step.output !== undefined;
    return (
      <div className={itemClass} data-tool-kind="edit">
        <button type="button" className="zcode-tool-item-trigger tone-focus" disabled={!hasDetails} aria-expanded={hasDetails ? expanded : undefined} onClick={hasDetails ? toggleExpanded : undefined}>
          <span className="zcode-tool-status-icon" aria-hidden="true"><StatusGlyph status={step.status} kind="edit" /></span>
          <span className="zcode-tool-file-chip" title={editDiffData.path}>{basenameOfToolPath(editDiffData.path)}</span>
          {(editDiffData.added > 0 || editDiffData.deleted > 0) ? (
            <span className="zcode-tool-diff-stats tabular-nums">
              <span className="zcode-diff-added">+{editDiffData.added}</span>
              <span className="zcode-diff-deleted">-{editDiffData.deleted}</span>
            </span>
          ) : null}
          <span className="spacer" />
          {durationLabel ? <span className="zcode-tool-duration tabular-nums">{durationLabel}</span> : null}
          {hasDetails ? <span className="thinking-row-chevron" aria-hidden="true">{chevron}</span> : null}
        </button>
        {hasDetails && expanded ? (
          <div className="zcode-tool-payloads">
            {editDiffData.lines.length > 0 ? (
              <div className="zcode-tool-diff selectable">
                {editDiffData.lines.slice(0, 60).map((line, idx) => (
                  <div key={idx} className={`zcode-tool-diff-line is-${line.kind}`}>{line.text || ' '}</div>
                ))}
              </div>
            ) : null}
            {editDiffData.rawDiff && onPreviewDiff ? (
              <button type="button" className="zcode-tool-secondary-toggle tone-focus" onClick={() => onPreviewDiff({ path: editDiffData.path, diff: editDiffData.rawDiff })}>
                在右侧面板查看完整 Diff
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  if (kind === 'search') {
    const outputText = formatPayloadText(step.output);
    const expandable = Boolean(outputText);
    return (
      <div className={itemClass} data-tool-kind="search">
        <button type="button" className="zcode-tool-item-trigger tone-focus" disabled={!expandable} aria-expanded={expandable ? expanded : undefined} onClick={expandable ? toggleExpanded : undefined}>
          <span className="zcode-tool-status-icon" aria-hidden="true"><StatusGlyph status={step.status} kind="search" /></span>
          <span className={isRunning ? 'zcode-tool-summary zcode-shimmer-text' : 'zcode-tool-summary'}>{extractSearchPhrase(step)}</span>
          {durationLabel ? <span className="zcode-tool-duration tabular-nums">{durationLabel}</span> : null}
          {expandable ? <span className="thinking-row-chevron" aria-hidden="true">{chevron}</span> : null}
        </button>
        {expandable && expanded ? (
          <div className="zcode-tool-payloads"><pre className="zcode-tool-payload-pre selectable">{outputText}</pre></div>
        ) : null}
      </div>
    );
  }

  if (kind === 'execute') {
    const outputText = formatPayloadText(step.output);
    return (
      <div className={itemClass} data-tool-kind="execute">
        <button type="button" className="zcode-tool-item-trigger tone-focus" aria-expanded={expanded} onClick={toggleExpanded}>
          <span className="zcode-tool-status-icon" aria-hidden="true"><StatusGlyph status={step.status} kind="execute" /></span>
          <span className={isRunning ? 'zcode-tool-exec-cmd zcode-shimmer-text' : 'zcode-tool-exec-cmd'}>{extractExecuteLabel(step)}</span>
          {durationLabel ? <span className="zcode-tool-duration tabular-nums">{durationLabel}</span> : null}
          <span className="thinking-row-chevron" aria-hidden="true">{chevron}</span>
        </button>
        {expanded ? (
          <div className="zcode-tool-payloads"><ExecuteOutputViewport outputText={outputText} status={step.status} /></div>
        ) : null}
      </div>
    );
  }

  const mcpInfo = stripMcpToolPrefix(step.tool_name);
  const outputText = formatPayloadText(step.output);
  const argsText = formatPayloadText(step.arguments);
  const expandable = Boolean(outputText || argsText);
  return (
    <div className={itemClass} data-tool-kind={kind}>
      <button type="button" className="zcode-tool-item-trigger tone-focus" disabled={!expandable} aria-expanded={expandable ? expanded : undefined} onClick={expandable ? toggleExpanded : undefined}>
        <span className="zcode-tool-status-icon" aria-hidden="true"><StatusGlyph status={step.status} kind={kind} /></span>
        <span className="zcode-tool-name">{mcpInfo.server ? `${mcpInfo.server} · ${mcpInfo.action}` : mcpInfo.action}</span>
        <span className={isRunning ? 'zcode-tool-summary zcode-shimmer-text' : 'zcode-tool-summary'}>
          {stripMarkdownPreview(step.summary) || (isRunning ? '执行中…' : '')}
        </span>
        {durationLabel ? <span className="zcode-tool-duration tabular-nums">{durationLabel}</span> : null}
        {expandable ? <span className="thinking-row-chevron" aria-hidden="true">{chevron}</span> : null}
      </button>
      {expandable && expanded ? (
        <div className="zcode-tool-payloads" data-mcp-result-first="true">
          {outputText ? (
            <div className="zcode-mcp-result-section">
              <div className="zcode-tool-payload-label">{step.status === 'failed' ? '错误详情' : '返回结果'}</div>
              <pre className="zcode-tool-payload-pre selectable">{outputText}</pre>
            </div>
          ) : null}
          {argsText ? (
            <div className="zcode-mcp-params-fold">
              <button type="button" className="zcode-tool-secondary-toggle tone-focus" aria-expanded={mcpParamsOpen} onClick={toggleMcpParams}>
                {mcpParamsOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                <span>调用参数</span>
              </button>
              {mcpParamsOpen ? <pre className="zcode-tool-payload-pre selectable">{argsText}</pre> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
