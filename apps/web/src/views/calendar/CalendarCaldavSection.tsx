import { useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Check, Link2, Search } from 'lucide-react';
import { connectCaldavCalendar, discoverCaldavCalendars, type CalDavDiscoveredCalendar } from '../../api/calendar';
import { humanizeApiError } from '../../api/client';
import type { SpaceId } from '../../api/types';
import { isImeComposingKeyEvent } from '../../lib/ime';
import { BaseSwitch } from '../../primitives';
import { resolveCalendarColorVar } from './calendarHelpers';

export interface CalendarCaldavSectionProps {
  spaceId: SpaceId | null;
  busy: boolean;
  onConnected?: () => Promise<void> | void;
}

export function CalendarCaldavSection({ spaceId, busy, onConnected }: CalendarCaldavSectionProps) {
  const [serverUrl, setServerUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [discovered, setDiscovered] = useState<CalDavDiscoveredCalendar[]>([]);
  const [hasDiscovered, setHasDiscovered] = useState(false);
  const [selectedUrls, setSelectedUrls] = useState<Set<string>>(() => new Set());
  const [allowWrite, setAllowWrite] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const toggleCalendar = (calendarUrl: string) => {
    setSelectedUrls((prev) => {
      const next = new Set(prev);
      if (next.has(calendarUrl)) next.delete(calendarUrl);
      else next.add(calendarUrl);
      return next;
    });
  };

  const handleDiscover = async () => {
    if (!spaceId) return;
    const url = serverUrl.trim();
    const user = username.trim();
    if (!url || !user || !password) { setError('请填写完整的服务器地址、用户名与应用专用密码'); return; }
    setDiscovering(true); setError(null); setNotice(null);
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const res = await discoverCaldavCalendars({ space_id: spaceId, server_url: url, username: user, password, timezone: tz });
      const list = Array.isArray(res.calendars) ? res.calendars : [];
      setDiscovered(list); setHasDiscovered(true); setSelectedUrls(new Set(list.map((c) => c.calendar_url)));
    } catch (err) { setError(humanizeApiError(err)); } finally { setDiscovering(false); }
  };

  const handleConnect = async () => {
    if (!spaceId) return;
    const targets = discovered.filter((c) => selectedUrls.has(c.calendar_url));
    if (targets.length === 0) { setError('请至少勾选一个远端日历'); return; }
    setConnecting(true); setError(null); setNotice(null);
    let connectedCount = 0;
    try {
      const user = username.trim();
      for (const cal of targets) {
        await connectCaldavCalendar({
          space_id: spaceId, calendar_url: cal.calendar_url, username: user, password, name: cal.name,
          description: cal.description || null, color: cal.color ?? null, timezone: cal.timezone || null,
          allow_write: allowWrite && !cal.read_only,
        });
        connectedCount += 1;
      }
      setPassword(''); setDiscovered([]); setHasDiscovered(false); setSelectedUrls(new Set()); setAllowWrite(false);
      setNotice(`已连接 ${connectedCount} 个 CalDAV 日历`);
      await onConnected?.();
    } catch (err) {
      if (connectedCount > 0) await onConnected?.();
      setError(humanizeApiError(err));
    } finally { setConnecting(false); }
  };

  const handleEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(e)) return;
    if (e.key === 'Enter') { e.preventDefault(); void handleDiscover(); }
  };

  const disabled = busy || discovering || connecting;

  return (
    <div className="cal-sub-section" data-testid="cal-caldav-section">
      <div className="cal-caldav-head">
        <span className="cal-label">连接 CalDAV 日历</span>
        <span className="cal-manage-item-meta">支持 iCloud、Nextcloud、Fastmail、飞书 CalDAV 与钉钉 CalDAV</span>
      </div>
      {error ? <div className="cal-inline-error" role="alert">{error}</div> : null}
      {notice ? <div className="cal-import-result" role="status">{notice}</div> : null}

      <label className="cal-field">
        <span className="cal-label">服务器地址</span>
        <input
          type="url" className="cal-input"
          placeholder="https://caldav.icloud.com（支持 Nextcloud / Fastmail / 飞书 / 钉钉）"
          value={serverUrl} onChange={(e) => { setServerUrl(e.target.value); setError(null); }} onKeyDown={handleEnter}
        />
      </label>
      <div className="cal-form-row">
        <label className="cal-field">
          <span className="cal-label">用户名</span>
          <input type="text" className="cal-input" placeholder="name@example.com" value={username} onChange={(e) => { setUsername(e.target.value); setError(null); }} onKeyDown={handleEnter} />
        </label>
        <label className="cal-field">
          <span className="cal-label">应用专用密码</span>
          <input type="password" className="cal-input" placeholder="输入应用专用密码或授权码" value={password} onChange={(e) => { setPassword(e.target.value); setError(null); }} onKeyDown={handleEnter} />
        </label>
      </div>
      <div className="cal-caldav-actions">
        <button type="button" className="cal-btn-secondary" disabled={disabled || !serverUrl.trim() || !username.trim() || !password} onClick={() => void handleDiscover()}>
          <Search size={13} strokeWidth={1.75} />
          <span>{discovering ? '发现中…' : '发现日历'}</span>
        </button>
      </div>

      {hasDiscovered ? (
        <div className="cal-caldav-discovered">
          {discovered.length === 0 ? (
            <div className="cal-sub-empty">未发现可连接的远端日历集合</div>
          ) : (
            <>
              <div className="cal-manage-list">
                {discovered.map((cal) => {
                  const checked = selectedUrls.has(cal.calendar_url);
                  return (
                    <button key={cal.calendar_url} type="button" className={`cal-caldav-option${checked ? ' is-selected' : ''}`} onClick={() => toggleCalendar(cal.calendar_url)}>
                      <span className={`cal-caldav-check${checked ? ' is-checked' : ''}`} aria-hidden="true">
                        {checked ? <Check size={11} strokeWidth={2.2} /> : null}
                      </span>
                      <span className="cal-manage-swatch" aria-hidden="true" style={{ '--cal-swatch': resolveCalendarColorVar(cal.color ?? '') } as CSSProperties} />
                      <span className="cal-manage-item-info">
                        <span className="cal-manage-item-name">
                          {cal.name}
                          {cal.read_only ? <span className="cal-sub-badge">远端只读</span> : null}
                        </span>
                        <span className="cal-manage-item-meta">{cal.description || cal.timezone}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="cal-field-inline">
                <span className="cal-label">开启双向写入（默认只读）</span>
                <BaseSwitch checked={allowWrite} onCheckedChange={setAllowWrite} ariaLabel="开启 CalDAV 双向写入" />
              </div>
              <div className="cal-caldav-actions">
                <button type="button" className="cal-btn-primary" disabled={disabled || selectedUrls.size === 0} onClick={() => void handleConnect()}>
                  <Link2 size={14} strokeWidth={1.85} />
                  <span>{connecting ? '连接中…' : `连接所选日历 (${selectedUrls.size})`}</span>
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
