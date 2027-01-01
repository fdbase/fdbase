import { useState, type ReactNode } from 'react';
import { Loader2, MapPin, Play, Sparkles } from 'lucide-react';
import type { SpaceId, TableFieldView } from '../../api/types';
import {
  formatCellDisplay,
  getCurrencySymbol,
  getSelectOptions,
  isImeEvent,
  parseLocationValue,
  parseProgressPercent,
  parseRatingConfig,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import { TableFieldAttachmentControl } from './TableFieldAttachmentControl';
import { RatingGlyph } from './TableFieldRatingGlyph';

export interface ExtraFieldControlProps {
  field: TableFieldView;
  value: unknown;
  onChange: (nextVal: unknown) => void;
  composingRef: { current: boolean };
  disabled: boolean;
  inputClass: string;
  spaceId?: SpaceId;
  memberNameMap?: ReadonlyMap<string, string>;
  onTriggerButton?: () => Promise<void>;
  onAiFill?: () => Promise<void>;
  onSubmitShortcut?: () => void;
}

export function TableFieldControlExtra({
  field,
  value,
  onChange,
  composingRef,
  disabled,
  inputClass,
  spaceId,
  memberNameMap,
  onTriggerButton,
  onAiFill,
  onSubmitShortcut,
}: ExtraFieldControlProps): ReactNode {
  const strong = resolveStrongFieldType(field);
  const [actionPhase, setActionPhase] = useState<'idle' | 'busy'>('idle');

  if (strong === 'attachment') {
    return (
      <TableFieldAttachmentControl
        value={value}
        disabled={disabled}
        spaceId={spaceId}
        onChange={onChange}
      />
    );
  }

  if (strong === 'currency') {
    const symbol = getCurrencySymbol(
      typeof field.options_json?.currency_code === 'string'
        ? field.options_json.currency_code
        : 'CNY',
    );
    return (
      <div className="tfc-currency-wrap">
        <span className="tfc-currency-symbol">{symbol}</span>
        <input
          type="number"
          step="any"
          className={inputClass}
          value={value === null || value === undefined ? '' : String(value)}
          disabled={disabled}
          placeholder="0.00"
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    );
  }

  if (strong === 'progress') {
    const info = parseProgressPercent(value ?? 0, field.options_json);
    const min = info?.min ?? 0;
    const max = info?.max ?? 100;
    const numVal = value === null || value === undefined || value === '' ? min : Number(value);
    const safeVal = Number.isFinite(numVal) ? numVal : min;
    return (
      <div className="tfc-progress-wrap">
        <input
          type="range"
          min={min}
          max={max}
          step={max - min <= 1 ? 0.05 : 1}
          value={Math.max(min, Math.min(max, safeVal))}
          disabled={disabled}
          className="tfc-progress-slider"
          aria-label={field.name}
          onChange={(e) => onChange(Number(e.target.value))}
        />
        <input
          type="number"
          step="any"
          className={`${inputClass} tfc-progress-num`}
          value={value === null || value === undefined ? '' : String(value)}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
        />
        <span className="tfc-progress-pct tabular-nums">{info?.percent ?? 0}%</span>
      </div>
    );
  }

  if (strong === 'rating') {
    const { max, icon } = parseRatingConfig(field.options_json);
    const current = Math.max(0, Math.min(max, Math.round(Number(value) || 0)));
    return (
      <div className="tfc-rating-row" role="radiogroup" aria-label={field.name}>
        {Array.from({ length: max }, (_, idx) => {
          const score = idx + 1;
          const active = score <= current;
          return (
            <button
              key={score}
              type="button"
              disabled={disabled}
              className={`tfc-rating-btn${active ? ' is-filled' : ''}`}
              aria-label={`${score} 分`}
              aria-pressed={active}
              onClick={() => onChange(current === score ? 0 : score)}
            >
              <RatingGlyph icon={icon} filled={active} size={15} />
            </button>
          );
        })}
        <span className="tfc-rating-score tabular-nums">
          {current}/{max}
        </span>
      </div>
    );
  }

  if (strong === 'stage') {
    const options = getSelectOptions(field);
    const current = typeof value === 'string' ? value : '';
    const activeIdx = options.findIndex((o) => o.label === current);
    return (
      <div className="tfc-stage-stepper" role="radiogroup" aria-label={field.name}>
        {options.length === 0 ? (
          <span className="tables-dialog-hint">请先在字段配置中添加阶段选项</span>
        ) : (
          options.map((opt, idx) => {
            const isCurrent = opt.label === current;
            const isPassed = activeIdx >= 0 && idx < activeIdx;
            return (
              <button
                key={opt.label}
                type="button"
                role="radio"
                aria-checked={isCurrent}
                disabled={disabled}
                className={`tfc-stage-step${isCurrent ? ' is-current' : isPassed ? ' is-passed' : ''}`}
                onClick={() => onChange(isCurrent ? null : opt.label)}
              >
                <span className="tfc-stage-num tabular-nums">{idx + 1}</span>
                <span>{opt.label}</span>
              </button>
            );
          })
        )}
      </div>
    );
  }

  if (strong === 'location') {
    const loc = parseLocationValue(value);
    const updateLoc = (patch: Partial<{ address: string; lat: string; lng: string }>) => {
      const nextAddr = patch.address !== undefined ? patch.address : (loc?.address ?? '');
      const rawLat = patch.lat !== undefined ? patch.lat : (loc?.lat != null ? String(loc.lat) : '');
      const rawLng = patch.lng !== undefined ? patch.lng : (loc?.lng != null ? String(loc.lng) : '');
      const latNum = rawLat.trim() ? Number(rawLat) : null;
      const lngNum = rawLng.trim() ? Number(rawLng) : null;
      if (!nextAddr.trim() && latNum === null && lngNum === null) onChange(null);
      else {
        onChange({
          ...(nextAddr.trim() ? { address: nextAddr.trim() } : {}),
          ...(latNum !== null && Number.isFinite(latNum) ? { lat: latNum } : {}),
          ...(lngNum !== null && Number.isFinite(lngNum) ? { lng: lngNum } : {}),
        });
      }
    };
    return (
      <div className="tfc-location-wrap">
        <div className="tfc-location-addr">
          <MapPin size={13} strokeWidth={1.75} aria-hidden="true" />
          <input
            type="text"
            className={inputClass}
            value={loc?.address ?? ''}
            disabled={disabled}
            placeholder="地址或地点名称"
            onChange={(e) => updateLoc({ address: e.target.value })}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
          />
        </div>
        <div className="tfc-location-coords">
          <input
            type="number"
            step="any"
            className={inputClass}
            value={loc?.lat != null ? String(loc.lat) : ''}
            disabled={disabled}
            placeholder="纬度 (lat)"
            aria-label="纬度"
            onChange={(e) => updateLoc({ lat: e.target.value })}
          />
          <input
            type="number"
            step="any"
            className={inputClass}
            value={loc?.lng != null ? String(loc.lng) : ''}
            disabled={disabled}
            placeholder="经度 (lng)"
            aria-label="经度"
            onChange={(e) => updateLoc({ lng: e.target.value })}
          />
        </div>
      </div>
    );
  }

  if (strong === 'button') {
    const label =
      typeof field.options_json?.label === 'string' && field.options_json.label.trim()
        ? field.options_json.label.trim()
        : field.name;
    return (
      <button
        type="button"
        className="tables-btn-secondary"
        disabled={disabled || !onTriggerButton || actionPhase === 'busy'}
        onClick={() => {
          if (!onTriggerButton) return;
          setActionPhase('busy');
          void onTriggerButton().finally(() => setActionPhase('idle'));
        }}
      >
        {actionPhase === 'busy' ? <Loader2 size={12} strokeWidth={1.8} className="tfc-spin" /> : <Play size={12} strokeWidth={1.8} />}
        <span>{label}</span>
      </button>
    );
  }

  if (strong === 'ai_field') {
    const textVal =
      value === undefined || value === null
        ? ''
        : typeof value === 'object'
          ? formatCellDisplay(field, value, memberNameMap)
          : String(value);
    return (
      <div className="tfc-ai-wrap">
        <input
          type="text"
          className={inputClass}
          value={textVal}
          disabled={disabled}
          placeholder={`输入${field.name}或点击 AI 填充`}
          onChange={(e) => onChange(e.target.value)}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
          onKeyDown={(e) => {
            if (isImeEvent(e, composingRef)) return;
            if (onSubmitShortcut && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              onSubmitShortcut();
            }
          }}
        />
        {onAiFill ? (
          <button
            type="button"
            className="tables-btn-secondary tfc-ai-btn"
            disabled={disabled || actionPhase === 'busy'}
            title="AI 自动填充该字段"
            onClick={() => {
              setActionPhase('busy');
              void onAiFill().finally(() => setActionPhase('idle'));
            }}
          >
            {actionPhase === 'busy' ? <Loader2 size={12} strokeWidth={1.8} className="tfc-spin" /> : <Sparkles size={12} strokeWidth={1.8} />}
            <span>AI</span>
          </button>
        ) : null}
      </div>
    );
  }

  return null;
}
