import { ShieldAlert } from 'lucide-react';
import { ToneIRRenderer } from './toneIr/ToneIRRenderer';
import type { ToneIRActionDispatchEvent, ToneIRDocument } from './toneIr/types';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from './types';
import './declarative-card.css';

export interface DeclarativeCardRendererProps {
  spec: DeclarativeCardSpec;
  toneIrDocument?: ToneIRDocument;
  onAction?: (action: DeclarativeCardAction, spec: DeclarativeCardSpec) => void;
  onToneIRAction?: (event: ToneIRActionDispatchEvent, spec: DeclarativeCardSpec) => void;
}

export function DeclarativeCardRenderer({
  spec,
  toneIrDocument,
  onAction,
  onToneIRAction,
}: DeclarativeCardRendererProps) {
  if (toneIrDocument) {
    return (
      <div
        className="dcard-toneir-host"
        data-plugin-id={spec.pluginId}
        data-ui-slot={spec.slot}
      >
        <ToneIRRenderer
          document={toneIrDocument}
          onDispatchAction={(ev) => {
            onToneIRAction?.(ev, spec);
            if (!onToneIRAction && onAction) {
              onAction(
                {
                  id: ev.emitEvent ?? ev.blockId,
                  label: ev.action?.submit_label ?? ev.blockId,
                  intent: ev.requiresApproval ? 'hitl_write' : 'primary',
                  payload: ev.payload,
                },
                spec,
              );
            }
          }}
        />
      </div>
    );
  }
  return (
    <article
      className="dcard"
      data-plugin-id={spec.pluginId}
      data-ui-slot={spec.slot}
      aria-label={spec.title}
    >
      <div className="dcard-header">
        <div className="dcard-titles">
          <h4 className="dcard-title">{spec.title}</h4>
          {spec.subtitle ? (
            <p className="dcard-subtitle">{spec.subtitle}</p>
          ) : null}
        </div>
        {spec.badges && spec.badges.length > 0 ? (
          <div className="dcard-badges">
            {spec.badges.map((badge, idx) => {
              const classes = ['dcard-badge'];
              if (badge.mono) classes.push('is-mono');
              if (badge.tone && badge.tone !== 'neutral') {
                classes.push(`is-${badge.tone}`);
              }
              return (
                <span key={`${badge.label}-${idx}`} className={classes.join(' ')}>
                  {badge.label}
                </span>
              );
            })}
          </div>
        ) : null}
      </div>

      {spec.sourceUri ? (
        <code className="dcard-uri selectable">{spec.sourceUri}</code>
      ) : null}

      {spec.metrics && spec.metrics.length > 0 ? (
        <div className="dcard-metrics">
          {spec.metrics.map((metric, idx) => (
            <div key={`${metric.label}-${idx}`} className="dcard-metric">
              <span className="dcard-metric-label">{metric.label}</span>
              <span className="dcard-metric-value tabular-nums">
                {metric.value}
              </span>
              {metric.hint ? (
                <span className="dcard-metric-hint">{metric.hint}</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {spec.rows && spec.rows.length > 0 ? (
        <div className="dcard-rows">
          {spec.rows.map((row, idx) => (
            <div key={`${row.label}-${idx}`} className="dcard-row">
              <span className="dcard-row-label">{row.label}</span>
              <span
                className={`dcard-row-value${row.mono ? ' is-mono selectable' : ''}`}
              >
                {row.value}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {spec.actions && spec.actions.length > 0 ? (
        <div className="dcard-actions">
          {spec.actions.map((action) => {
            const btnClass =
              action.intent === 'primary'
                ? 'dcard-btn is-primary'
                : action.intent === 'hitl_write'
                  ? 'dcard-btn is-hitl'
                  : 'dcard-btn';
            return (
              <button
                key={action.id}
                type="button"
                className={btnClass}
                onClick={() => onAction?.(action, spec)}
              >
                {action.intent === 'hitl_write' ? (
                  <ShieldAlert size={13} strokeWidth={1.75} />
                ) : null}
                <span>{action.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </article>
  );
}
