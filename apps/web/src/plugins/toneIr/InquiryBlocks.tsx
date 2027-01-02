import { useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ChevronDown, ChevronRight, Paperclip } from 'lucide-react';
import type { QuestionInputMode, ToneIRActionDispatchEvent, ToneIRBlock, ToneIRInquiryOption } from './types';

function parseInquiryOptions(block: ToneIRBlock): ToneIRInquiryOption[] {
  const raw = block.props?.options;
  if (!Array.isArray(raw)) return [];
  const out: ToneIRInquiryOption[] = [];
  raw.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const o = entry as Record<string, unknown>;
    const label = typeof o.label === 'string' ? o.label : '';
    if (!label) return;
    out.push({
      id: typeof o.id === 'string' ? o.id : `opt_${idx}`,
      label,
      description: typeof o.description === 'string' ? o.description : undefined,
      recommended: Boolean(o.recommended),
      tradeoff: typeof o.tradeoff === 'string' ? o.tradeoff : undefined,
    });
  });
  return out;
}

export function ThinkingStreamView({ block }: { block: ToneIRBlock }) {
  const status = String(block.props?.status ?? 'done');
  const markdown = String(block.props?.content_markdown ?? '');
  const collapsed = typeof block.props?.collapsed_by_default === 'boolean' ? block.props.collapsed_by_default : status === 'done';
  const [open, setOpen] = useState(!collapsed);
  return (
    <section className="tir-surface" data-tone-block="ThinkingStreamBlock">
      <button type="button" className="tir-collapse-trigger" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span className="tir-heading-sm">{String(block.props?.summary ?? block.title ?? '推演思路')}</span>
        <span className="tir-badge">{status === 'streaming' ? '推演中' : '已推演'}</span>
      </button>
      {open && markdown ? <pre className="tir-prose">{markdown}</pre> : null}
    </section>
  );
}

export function QuestionCardView({ block, onEmit }: { block: ToneIRBlock; onEmit: (e: ToneIRActionDispatchEvent) => void }) {
  const mode = String(block.props?.input_mode ?? 'single_select') as QuestionInputMode;
  const prompt = String(block.props?.prompt ?? block.description ?? '');
  const options = useMemo(() => parseInquiryOptions(block), [block]);
  const scaleObj = (block.props?.scale ?? {}) as Record<string, unknown>;
  const sMin = typeof scaleObj.min === 'number' ? scaleObj.min : 1;
  const sMax = typeof scaleObj.max === 'number' ? Math.max(sMin + 1, scaleObj.max) : 5;
  const [selected, setSelected] = useState<string[]>([]);
  const [ranked, setRanked] = useState<string[]>(() => options.map((o) => o.id));
  const [scaleVal, setScaleVal] = useState<number>(Math.round((sMin + sMax) / 2));
  const [freeform, setFreeform] = useState('');

  const submit = () => {
    const payload: Record<string, unknown> = { question_id: block.props?.question_id, turn_id: block.props?.turn_id, input_mode: mode, ...(block.action?.params ?? {}) };
    if (mode === 'single_select') payload.selected_id = selected[0] ?? null;
    else if (mode === 'multi_select') payload.selected_ids = selected;
    else if (mode === 'scale') payload.scale_value = scaleVal;
    else if (mode === 'rank') payload.ranked_ids = ranked;
    if (freeform.trim()) payload.freeform = freeform.trim();
    onEmit({
      blockId: block.id ?? 'question', action: block.action, emitEvent: block.action?.emit_event,
      actionUri: block.action?.action_uri, payload,
      requiresApproval: Boolean(block.action?.requires_approval), approvalId: block.action?.approval_id,
    });
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
  };

  const toggle = (id: string) =>
    setSelected((prev) => (mode === 'multi_select' ? (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]) : [id]));

  const moveRank = (idx: number, delta: -1 | 1) => {
    const next = idx + delta;
    if (next < 0 || next >= ranked.length) return;
    setRanked((prev) => { const c = prev.slice(); [c[idx], c[next]] = [c[next], c[idx]]; return c; });
  };

  const byId = new Map(options.map((o) => [o.id, o]));
  return (
    <section className="tir-surface" data-tone-block="QuestionCardBlock">
      {block.title ? <h4 className="tir-heading">{block.title}</h4> : null}
      {prompt ? <p className="tir-subtitle">{prompt}</p> : null}
      {mode === 'single_select' || mode === 'multi_select' ? (
        <div className="tir-options">
          {options.map((opt) => (
            <button key={opt.id} type="button" className={`tir-option${selected.includes(opt.id) ? ' is-selected' : ''}`}
              aria-pressed={selected.includes(opt.id)} onClick={() => toggle(opt.id)}>
              <div className="tir-option-head">
                <span className="tir-option-label">{opt.label}</span>
                {opt.recommended ? <span className="tir-badge is-recommended">推荐</span> : null}
              </div>
              {opt.description ? <span className="tir-option-desc">{opt.description}</span> : null}
              {opt.tradeoff ? <span className="tir-option-tradeoff">权衡：{opt.tradeoff}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      {mode === 'scale' ? (
        <div className="tir-scale">
          <div className="tir-scale-steps">
            {Array.from({ length: sMax - sMin + 1 }, (_, i) => sMin + i).map((step) => (
              <button key={step} type="button" className={`tir-pill${scaleVal === step ? ' is-active' : ''}`} onClick={() => setScaleVal(step)}>{step}</button>
            ))}
          </div>
          <div className="tir-scale-labels"><span>{String(scaleObj.min_label ?? '')}</span><span>{String(scaleObj.max_label ?? '')}</span></div>
        </div>
      ) : null}
      {mode === 'rank' ? (
        <div className="tir-rank-list">
          {ranked.map((id, idx) => {
            const opt = byId.get(id);
            if (!opt) return null;
            return (
              <div key={id} className="tir-rank-row">
                <span className="tir-rank-idx">{idx + 1}.</span>
                <span className="tir-option-label">{opt.label}</span>
                <div className="tir-rank-actions">
                  <button type="button" className="tir-pill" disabled={idx === 0} onClick={() => moveRank(idx, -1)}>↑</button>
                  <button type="button" className="tir-pill" disabled={idx === ranked.length - 1} onClick={() => moveRank(idx, 1)}>↓</button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
      {Boolean(block.props?.allow_freeform ?? mode === 'short_text') || mode === 'short_text' ? (
        <textarea className="tir-textarea" rows={2} value={freeform}
          placeholder={mode === 'short_text' ? '请输入回答…' : '补充说明（可选）…'}
          onChange={(e) => setFreeform(e.target.value)} onKeyDown={onKeyDown} />
      ) : null}
      <div className="tir-footer">
        {block.props?.allow_attachments ? <span className="tir-attach-hint"><Paperclip size={13} />支持附带上下文附件</span> : <span />}
        <button type="button" className="tir-btn is-primary" onClick={submit}>{block.action?.submit_label ?? '提交回答'}</button>
      </div>
    </section>
  );
}

export function VisualContextView({ block }: { block: ToneIRBlock }) {
  const kind = String(block.props?.context_kind ?? 'quote');
  const content = typeof block.props?.content === 'string' ? block.props.content : '';
  const collapsible = Boolean(block.props?.collapsible);
  const [open, setOpen] = useState(!collapsible);
  return (
    <section className="tir-surface" data-tone-block="VisualContextBlock">
      <div className="tir-row-head">
        <span className="tir-heading-sm">{block.title ?? '参考上下文'}</span>
        <div className="tir-inline-group">
          <span className="tir-badge">{typeof block.props?.language === 'string' ? block.props.language : kind}</span>
          {collapsible ? <button type="button" className="tir-pill" onClick={() => setOpen((v) => !v)}>{open ? '收起' : '展开'}</button> : null}
        </div>
      </div>
      {typeof block.props?.source_uri === 'string' ? <code className="tir-uri">{block.props.source_uri}</code> : null}
      {open ? (kind === 'table' && block.columns?.length ? (
        <div className="tir-table-wrap">
          <table className="tir-table">
            <thead><tr>{block.columns.map((c) => <th key={c.field_key}>{c.label}</th>)}</tr></thead>
            <tbody>{(block.rows ?? []).map((row, ri) => <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{cell == null ? '—' : String(cell)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      ) : content ? <pre className={kind === 'code' ? 'tir-code' : 'tir-prose'}>{content}</pre> : null) : null}
    </section>
  );
}

export function BranchNavigatorView({ block, onEmit }: { block: ToneIRBlock; onEmit: (e: ToneIRActionDispatchEvent) => void }) {
  const activeIdx = typeof block.props?.active_branch_index === 'number' ? block.props.active_branch_index : 0;
  const total = typeof block.props?.total_branches === 'number' ? Math.max(1, block.props.total_branches) : 1;
  const branches = Array.isArray(block.props?.branches) ? (block.props.branches as Array<Record<string, unknown>>) : [];
  return (
    <section className="tir-surface" data-tone-block="BranchNavigatorBlock">
      <div className="tir-row-head">
        <div className="tir-inline-group">
          <span className="tir-heading-sm">{block.title ?? '分支导航'}</span>
          <span className="tir-meta tabular-nums">{`${activeIdx + 1} / ${total}`}</span>
        </div>
        {block.props?.is_canonical ? <span className="tir-badge">主分支</span> : null}
      </div>
      {branches.length > 0 ? (
        <div className="tir-branch-pills">
          {branches.map((br, idx) => (
            <button key={String(br.branch_id ?? idx)} type="button" className={`tir-pill${idx === activeIdx ? ' is-active' : ''}`}
              onClick={() => onEmit({
                blockId: block.id ?? 'branch', action: block.action, emitEvent: block.action?.emit_event, actionUri: block.action?.action_uri,
                payload: { branch_id: br.branch_id, turn_id: br.turn_id, branch_index: idx, ...(block.action?.params ?? {}) },
                requiresApproval: Boolean(block.action?.requires_approval), approvalId: block.action?.approval_id,
              })}>
              {String(br.label ?? `分支 ${idx + 1}`)}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
