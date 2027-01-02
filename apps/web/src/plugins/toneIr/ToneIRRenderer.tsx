import { useMemo, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { BranchNavigatorView, QuestionCardView, ThinkingStreamView, VisualContextView } from './InquiryBlocks';
import { validateToneIRDocument } from './validator';
import type { ToneIRActionDispatchEvent, ToneIRBlock, ToneIRDocument } from './types';
import './tone-ir.css';

export interface ToneIRRendererProps {
  document: ToneIRDocument;
  onDispatchAction?: (event: ToneIRActionDispatchEvent) => void;
}

function ToneIRBlockNode({ block, onEmit }: { block: ToneIRBlock; onEmit: (e: ToneIRActionDispatchEvent) => void }) {
  switch (block.type) {
    case 'ThinkingStreamBlock': return <ThinkingStreamView block={block} />;
    case 'QuestionCardBlock': return <QuestionCardView block={block} onEmit={onEmit} />;
    case 'VisualContextBlock': return <VisualContextView block={block} />;
    case 'BranchNavigatorBlock': return <BranchNavigatorView block={block} onEmit={onEmit} />;
    case 'AppPage': case 'SplitMasterDetail': case 'TabsContainer': case 'PropertyDrawer':
      return (
        <div className="tir-stack" data-tone-block={block.type}>
          {block.title ? <h3 className="tir-heading">{block.title}</h3> : null}
          {(block.children ?? []).map((child, idx) => <ToneIRBlockNode key={child.id ?? `${block.type}-${idx}`} block={child} onEmit={onEmit} />)}
        </div>
      );
    case 'MetricStrip':
      return (
        <div className="tir-metrics" data-tone-block="MetricStrip">
          {(block.binding?.metrics ?? []).map((m) => (
            <div key={m.field_key} className="tir-metric"><span className="tir-meta">{m.label}</span><span className="tir-metric-val">{m.aggregate}</span></div>
          ))}
          {(block.items ?? []).map((it, i) => (
            <div key={i} className="tir-metric"><span className="tir-meta">{String(it.label ?? '')}</span><span className="tir-metric-val">{String(it.value ?? '')}</span></div>
          ))}
        </div>
      );
    case 'ChartBlock':
      return (
        <section className="tir-surface" data-tone-block="ChartBlock">
          <div className="tir-row-head"><span className="tir-heading-sm">{block.title ?? '图表'}</span><span className="tir-badge">{String(block.chart?.chart_type ?? '')}</span></div>
          <div className="tir-chart-bars">
            {(block.chart?.data ?? []).map((pt, i) => (
              <div key={`${pt.label}-${i}`} className="tir-chart-row"><span className="tir-meta">{pt.label}</span><span className="tir-metric-val tabular-nums">{pt.value}</span></div>
            ))}
          </div>
        </section>
      );
    case 'DataGridBlock':
      return (
        <section className="tir-surface" data-tone-block="DataGridBlock">
          {block.title ? <span className="tir-heading-sm">{block.title}</span> : null}
          <div className="tir-table-wrap">
            <table className="tir-table">
              <thead><tr>{(block.columns ?? []).map((c) => <th key={c.field_key}>{c.label}</th>)}</tr></thead>
              <tbody>{(block.rows ?? []).map((row, ri) => <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{cell == null ? '—' : String(cell)}</td>)}</tr>)}</tbody>
            </table>
          </div>
        </section>
      );
    case 'DiffReviewBlock':
      return (
        <section className="tir-surface" data-tone-block="DiffReviewBlock">
          {block.title ? <span className="tir-heading-sm">{block.title}</span> : null}
          {(block.items ?? []).map((it, i) => (
            <div key={i} className="tir-diff-row">
              <span className="tir-meta">{String(it.label ?? '')}</span>
              <span className="tir-diff-before">{String(it.before ?? '—')}</span>
              <span className="tir-diff-after">{String(it.after ?? '—')}</span>
            </div>
          ))}
        </section>
      );
    case 'ApprovalActionCard': {
      const approvalId = String(block.action?.approval_id ?? block.props?.approval_id ?? block.id ?? 'approval');
      const emitDecision = (decision: 'approve' | 'reject') => onEmit({
        blockId: block.id ?? approvalId, action: block.action, emitEvent: block.action?.emit_event,
        actionUri: block.action?.action_uri, payload: { approval_id: approvalId, decision },
        requiresApproval: true, approvalId, decision,
      });
      return (
        <section className="tir-surface" data-tone-block="ApprovalActionCard">
          <div className="tir-row-head">
            <span className="tir-heading-sm">{block.title ?? '人工审批确认'}</span>
            {block.riskLevel ? <span className="tir-badge is-attention">{block.riskLevel}</span> : null}
          </div>
          {block.description ? <p className="tir-subtitle">{block.description}</p> : null}
          <div className="tir-footer">
            <button type="button" className="tir-btn is-danger" onClick={() => emitDecision('reject')}>拒绝</button>
            <button type="button" className="tir-btn is-hitl" onClick={() => emitDecision('approve')}>
              <ShieldAlert size={13} />{block.action?.submit_label ?? '批准'}
            </button>
          </div>
        </section>
      );
    }
    case 'RunAgentButton': case 'ExportDocButton':
      return (
        <button type="button" className="tir-btn" data-tone-block={block.type} onClick={() => onEmit({
          blockId: block.id ?? block.type, action: block.action, emitEvent: block.action?.emit_event, actionUri: block.action?.action_uri,
          payload: { ...(block.action?.params ?? {}), ...(block.action?.format ? { format: block.action.format } : {}), ...(block.action?.paper_size ? { paper_size: block.action.paper_size } : {}) },
          requiresApproval: Boolean(block.action?.requires_approval), approvalId: block.action?.approval_id,
        })}>
          {block.action?.submit_label ?? block.title ?? '执行'}
        </button>
      );
    default:
      return (
        <section className="tir-surface" data-tone-block={block.type}>
          {block.title ? <span className="tir-heading-sm">{block.title}</span> : null}
          {block.description ? <p className="tir-subtitle">{block.description}</p> : null}
        </section>
      );
  }
}

export function ToneIRRenderer({ document, onDispatchAction }: ToneIRRendererProps) {
  const validation = useMemo(() => validateToneIRDocument(document), [document]);
  const [pendingHitl, setPendingHitl] = useState<ToneIRActionDispatchEvent | null>(null);
  if (!validation.valid) {
    return <div className="tir-error" role="alert"><ShieldAlert size={14} /><span>ToneIR 视图未通过安全校验：{validation.issues[0]?.code ?? 'invalid'}</span></div>;
  }
  const topBlocks: ToneIRBlock[] = [...(document.root ? [document.root] : []), ...(document.blocks ?? [])];
  const handleEmit = (ev: ToneIRActionDispatchEvent) => {
    if (ev.requiresApproval && !ev.decision) { setPendingHitl(ev); return; }
    onDispatchAction?.(ev);
  };
  return (
    <article className="tir-doc" data-schema-version={document.schema_version}>
      {!document.root && document.title ? <h3 className="tir-heading">{document.title}</h3> : null}
      {!document.root && document.description ? <p className="tir-subtitle">{document.description}</p> : null}
      <div className="tir-stack">{topBlocks.map((b, i) => <ToneIRBlockNode key={b.id ?? `top-${i}`} block={b} onEmit={handleEmit} />)}</div>
      {pendingHitl ? (
        <div className="tir-hitl-bar" role="status">
          <span className="tir-meta">此操作需人工审批确认（{pendingHitl.emitEvent ?? pendingHitl.blockId}）</span>
          <div className="tir-inline-group">
            <button type="button" className="tir-btn" onClick={() => setPendingHitl(null)}>取消</button>
            <button type="button" className="tir-btn is-hitl" onClick={() => { onDispatchAction?.({ ...pendingHitl, decision: 'approve' }); setPendingHitl(null); }}>确认执行</button>
          </div>
        </div>
      ) : null}
    </article>
  );
}
