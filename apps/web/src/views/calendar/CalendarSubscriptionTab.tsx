import { useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { CreateIcsSubscriptionRequest } from '../../api/calendar';
import type { CalendarId, CalendarSummary, SpaceId } from '../../api/types';
import { isImeComposingKeyEvent } from '../../lib/ime';
import { ActionTooltip } from '../../primitives';
import { CalendarCaldavSection } from './CalendarCaldavSection';
import { CalendarSwatchPicker } from './CalendarManageRow';
import { HOLIDAY_SUBSCRIPTION_PRESETS, type HolidaySubscriptionPreset } from './calendarLunar';
import { resolveCalendarColorVar } from './calendarHelpers';

const INTERVALS = [
  { secs: 900, label: '15 分钟' },
  { secs: 3600, label: '1 小时' },
  { secs: 21600, label: '6 小时' },
  { secs: 86400, label: '24 小时' },
] as const;

export interface CalendarSubscriptionTabProps {
  spaceId: SpaceId | null;
  calendars: readonly CalendarSummary[];
  busy: boolean;
  syncingCalendarIds?: ReadonlySet<CalendarId>;
  onCreateSubscription: (req: CreateIcsSubscriptionRequest) => Promise<void>;
  onTriggerSync: (id: CalendarId) => Promise<void>;
  onDeleteCalendar: (id: CalendarId) => Promise<void>;
  onRefresh?: () => Promise<void> | void;
}

const isValidUrl = (raw: string) => /^(?:https?|webcal):\/\//i.test(raw.trim());

export function CalendarSubscriptionTab({
  spaceId, calendars, busy, syncingCalendarIds, onCreateSubscription, onTriggerSync, onDeleteCalendar, onRefresh,
}: CalendarSubscriptionTabProps) {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [color, setColor] = useState('blue');
  const [intervalSecs, setIntervalSecs] = useState(3600);
  const [formError, setFormError] = useState<string | null>(null);

  const externalCalendars = calendars.filter((c) => Boolean(c.source_kind) && c.source_kind !== 'native');
  const isSubscribed = (p: HolidaySubscriptionPreset) =>
    calendars.some((c) => (c.sync_url && c.sync_url.includes(p.syncUrl.split('?')[0])) || c.name === p.nameZh || c.name === p.nameEn);

  const subscribePreset = async (p: HolidaySubscriptionPreset) => {
    if (!spaceId) return;
    setFormError(null);
    try {
      await onCreateSubscription({
        space_id: spaceId, name: p.nameZh, description: p.descZh, color: p.color,
        timezone: p.timezone, sync_url: p.syncUrl, fallback_urls: [...p.fallbackUrls], sync_interval_secs: p.syncIntervalSecs,
      });
    } catch (err) { setFormError(err instanceof Error ? err.message : '订阅失败'); }
  };

  const createCustom = async () => {
    if (!spaceId) return;
    const trimmedUrl = url.trim();
    const trimmedName = name.trim();
    if (!isValidUrl(trimmedUrl)) { setFormError('请输入有效的 https:// 或 webcal:// 订阅链接'); return; }
    if (!trimmedName) { setFormError('请输入订阅日历名称'); return; }
    setFormError(null);
    try {
      await onCreateSubscription({
        space_id: spaceId, name: trimmedName, color, sync_url: trimmedUrl, sync_interval_secs: intervalSecs,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      });
      setUrl(''); setName('');
    } catch (err) { setFormError(err instanceof Error ? err.message : '添加订阅失败'); }
  };

  const onEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(e)) return;
    if (e.key === 'Enter') { e.preventDefault(); void createCustom(); }
  };

  return (
    <div className="cal-form">
      {formError ? <div className="cal-inline-error" role="alert">{formError}</div> : null}

      <div className="cal-manage-list">
        {externalCalendars.length === 0 ? (
          <div className="cal-sub-empty">暂无外部 ICS 订阅日历</div>
        ) : externalCalendars.map((cal) => {
          const hasError = cal.sync_status === 'error' || cal.sync_status === 'reauth_required';
          return (
            <div key={cal.id} className="cal-manage-item">
              <div className="cal-manage-item-left">
                <span className="cal-manage-swatch" aria-hidden="true" style={{ '--cal-swatch': resolveCalendarColorVar(cal.color) } as CSSProperties} />
                <div className="cal-manage-item-info">
                  <span className="cal-manage-item-name">
                    {cal.name}
                    {cal.read_only ? <span className="cal-sub-badge">只读</span> : null}
                    {hasError ? <span className="cal-sync-error-dot" aria-label="同步异常" /> : null}
                  </span>
                  <span className={`cal-manage-item-meta${hasError ? ' is-error' : ''}`}>
                    {hasError ? (cal.last_sync_error ?? '同步失败，请点击重试') : (cal.sync_url ?? '外部订阅')}
                  </span>
                </div>
              </div>
              <div className="cal-manage-item-actions">
                {cal.source_kind !== 'eventkit_local' ? (
                  <ActionTooltip label="立即同步">
                    <button type="button" className="cal-icon-btn" disabled={busy || Boolean(syncingCalendarIds?.has(cal.id))} aria-label={`同步 ${cal.name}`} onClick={() => void onTriggerSync(cal.id)}>
                      <RefreshCw size={13} strokeWidth={1.75} />
                    </button>
                  </ActionTooltip>
                ) : null}
                <ActionTooltip label="删除订阅">
                  <button type="button" className="cal-icon-btn" disabled={busy} aria-label={`删除订阅 ${cal.name}`} onClick={() => void onDeleteCalendar(cal.id)}>
                    <Trash2 size={14} strokeWidth={1.75} />
                  </button>
                </ActionTooltip>
              </div>
            </div>
          );
        })}
      </div>

      <div className="cal-sub-section">
        <span className="cal-label">一键订阅节假日 Preset</span>
        <div className="cal-sub-preset-list">
          {HOLIDAY_SUBSCRIPTION_PRESETS.map((p) => {
            const sub = isSubscribed(p);
            return (
              <div key={p.id} className="cal-sub-preset-row">
                <div className="cal-manage-item-info">
                  <span className="cal-manage-item-name">{p.nameZh}</span>
                  <span className="cal-manage-item-meta">{p.descZh}</span>
                </div>
                <button type="button" className="cal-btn-secondary" disabled={busy || sub} onClick={() => void subscribePreset(p)}>
                  {sub ? '已订阅' : '一键订阅'}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      <div className="cal-sub-section">
        <label className="cal-field">
          <span className="cal-label">ICS 订阅链接 (HTTPS / WebCal)</span>
          <input type="url" className="cal-input" placeholder="https://example.com/calendar.ics" value={url} onChange={(e) => { setUrl(e.target.value); setFormError(null); }} onKeyDown={onEnter} />
        </label>
        <label className="cal-field">
          <span className="cal-label">日历名称</span>
          <input type="text" className="cal-input" placeholder="例如：项目里程碑订阅" value={name} onChange={(e) => { setName(e.target.value); setFormError(null); }} onKeyDown={onEnter} />
        </label>
        <div className="cal-field">
          <span className="cal-label">刷新间隔</span>
          <div className="cal-sub-interval-group" role="radiogroup" aria-label="刷新间隔">
            {INTERVALS.map((opt) => (
              <button key={opt.secs} type="button" role="radio" aria-checked={intervalSecs === opt.secs} className={`cal-scope-pill${intervalSecs === opt.secs ? ' is-active' : ''}`} onClick={() => setIntervalSecs(opt.secs)}>
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        <div className="cal-field">
          <span className="cal-label">色标</span>
          <CalendarSwatchPicker ariaLabel="订阅日历颜色" value={color} onChange={setColor} />
        </div>
        <button type="button" className="cal-btn-primary" disabled={busy || !url.trim() || !name.trim()} onClick={() => void createCustom()}>
          <Plus size={14} strokeWidth={2} />
          <span>添加订阅</span>
        </button>
      </div>

      <CalendarCaldavSection spaceId={spaceId} busy={busy} onConnected={onRefresh} />
    </div>
  );
}
