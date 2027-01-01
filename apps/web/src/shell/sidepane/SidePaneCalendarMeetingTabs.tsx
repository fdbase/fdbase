import { useEffect, useState } from 'react';
import {
  CalendarDays,
  Clock,
  ExternalLink,
  MapPin,
  Mic,
  Users,
} from 'lucide-react';
import { getCalendarEvent, listCalendarEvents } from '../../api/calendar';
import { getMeeting, listMeetings } from '../../api/meetings';
import type {
  CalendarEventSummary,
  MeetingDetail,
  MeetingSummary,
} from '../../api/types';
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

type CalendarLoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'detail'; readonly event: CalendarEventSummary }
  | { readonly kind: 'list'; readonly events: readonly CalendarEventSummary[] }
  | { readonly kind: 'error'; readonly message: string };

export function SidePaneCalendarEventTab({ tab }: { readonly tab: SidePaneTab }) {
  const { activeSpaceId, navigation, openSidePaneTab } = useSidePane();
  const [state, setState] = useState<CalendarLoadState>({ kind: 'loading' });
  const eventId = tab.payload?.eventId;

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    if (eventId) {
      getCalendarEvent(eventId, controller.signal)
        .then((event) => {
          if (!controller.signal.aborted) setState({ kind: 'detail', event });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState({ kind: 'error', message: '暂无法加载日程详情' });
          }
        });
    } else if (activeSpaceId) {
      const now = new Date();
      const end = new Date(now.getTime() + 14 * 86400_000);
      listCalendarEvents(
        {
          spaceId: activeSpaceId,
          start: now.toISOString(),
          end: end.toISOString(),
        },
        controller.signal,
      )
        .then((events) => {
          if (!controller.signal.aborted) setState({ kind: 'list', events });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState({ kind: 'error', message: '暂无法加载日程列表' });
          }
        });
    } else {
      setState({ kind: 'list', events: [] });
    }
    return () => controller.abort();
  }, [activeSpaceId, eventId]);

  if (state.kind === 'loading') {
    return <div className="side-pane-empty">正在加载日程…</div>;
  }
  if (state.kind === 'error') {
    return (
      <div className="side-pane-content-scroll">
        <div className="side-pane-error-note">{state.message}</div>
      </div>
    );
  }
  if (state.kind === 'list') {
    if (state.events.length === 0) {
      return (
        <div className="side-pane-empty">
          <span className="side-pane-empty-icon" aria-hidden="true">
            <CalendarDays size={18} strokeWidth={1.75} />
          </span>
          <p className="side-pane-empty-title">未来两周暂无日程</p>
        </div>
      );
    }
    return (
      <div className="side-pane-content-scroll">
        {state.events.map((ev) => (
          <button
            key={ev.id}
            type="button"
            className="side-pane-rec-row"
            onClick={() =>
              openSidePaneTab({
                kind: 'calendar_event',
                title: ev.title,
                uri: `fdb://${activeSpaceId ?? 'space'}/calendar/${ev.id}`,
                payload: { eventId: ev.id },
              })
            }
          >
            <CalendarDays size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="side-pane-rec-body">
              <span className="side-pane-rec-title truncate">{ev.title}</span>
              <span className="side-pane-rec-meta tabular-nums">
                {formatShortTime(ev.starts_at)}
              </span>
            </span>
          </button>
        ))}
      </div>
    );
  }

  const ev = state.event;
  return (
    <div className="side-pane-panel">
      <div className="side-pane-content-header">
        <div className="side-pane-content-head-meta">
          <h3 className="side-pane-content-title truncate">{ev.title}</h3>
          <span className="side-pane-content-sub tabular-nums">
            {formatShortTime(ev.starts_at)} – {formatShortTime(ev.ends_at)}
          </span>
        </div>
        {navigation.openCalendarEventInWorkspace ? (
          <button
            type="button"
            className="side-pane-action-btn"
            onClick={() => navigation.openCalendarEventInWorkspace?.(ev.id)}
          >
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>在日历中打开</span>
          </button>
        ) : null}
      </div>

      <div className="side-pane-content-scroll selectable">
        {ev.location ? (
          <div className="side-pane-detail-block">
            <span className="side-pane-detail-label">地点</span>
            <span className="side-pane-detail-value">
              <MapPin size={12} strokeWidth={1.75} aria-hidden="true" />{' '}
              {ev.location}
            </span>
          </div>
        ) : null}

        {ev.attendees && ev.attendees.length > 0 ? (
          <div className="side-pane-detail-block">
            <span className="side-pane-detail-label">
              参会人 ({ev.attendees.length})
            </span>
            <span className="side-pane-detail-value">
              <Users size={12} strokeWidth={1.75} aria-hidden="true" />{' '}
              {ev.attendees.join('、')}
            </span>
          </div>
        ) : null}

        {ev.description ? (
          <div className="side-pane-detail-block">
            <span className="side-pane-detail-label">说明</span>
            <MarkdownText content={ev.description} />
          </div>
        ) : null}

        {ev.linked_uris && ev.linked_uris.length > 0 ? (
          <div className="side-pane-detail-block">
            <span className="side-pane-detail-label">关联资源</span>
            {ev.linked_uris.map((uri) => (
              <button
                key={uri}
                type="button"
                className="side-pane-rec-row"
                onClick={() => navigation.navigateFdbUri?.(uri)}
              >
                <span className="side-pane-rec-title truncate">{uri}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

type MeetingLoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'detail'; readonly detail: MeetingDetail }
  | { readonly kind: 'list'; readonly meetings: readonly MeetingSummary[] }
  | { readonly kind: 'error'; readonly message: string };

export function SidePaneMeetingTab({ tab }: { readonly tab: SidePaneTab }) {
  const { activeSpaceId, navigation, openSidePaneTab } = useSidePane();
  const [state, setState] = useState<MeetingLoadState>({ kind: 'loading' });
  const meetingId = tab.payload?.meetingId;

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    if (meetingId) {
      getMeeting(meetingId, controller.signal)
        .then((detail) => {
          if (!controller.signal.aborted) setState({ kind: 'detail', detail });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState({ kind: 'error', message: '暂无法加载会议纪要' });
          }
        });
    } else if (activeSpaceId) {
      listMeetings({ spaceId: activeSpaceId }, controller.signal)
        .then((meetings) => {
          if (!controller.signal.aborted) setState({ kind: 'list', meetings });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setState({ kind: 'error', message: '暂无法加载会议列表' });
          }
        });
    } else {
      setState({ kind: 'list', meetings: [] });
    }
    return () => controller.abort();
  }, [activeSpaceId, meetingId]);

  if (state.kind === 'loading') {
    return <div className="side-pane-empty">正在加载会议…</div>;
  }
  if (state.kind === 'error') {
    return (
      <div className="side-pane-content-scroll">
        <div className="side-pane-error-note">{state.message}</div>
      </div>
    );
  }
  if (state.kind === 'list') {
    if (state.meetings.length === 0) {
      return (
        <div className="side-pane-empty">
          <span className="side-pane-empty-icon" aria-hidden="true">
            <Mic size={18} strokeWidth={1.75} />
          </span>
          <p className="side-pane-empty-title">当前空间暂无会议记录</p>
        </div>
      );
    }
    return (
      <div className="side-pane-content-scroll">
        {state.meetings.map((item) => (
          <button
            key={item.id}
            type="button"
            className="side-pane-rec-row"
            onClick={() =>
              openSidePaneTab({
                kind: 'meeting',
                title: item.title,
                uri: `fdb://${item.space_id}/meetings/${item.id}`,
                payload: { meetingId: item.id },
              })
            }
          >
            <Mic size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="side-pane-rec-body">
              <span className="side-pane-rec-title truncate">{item.title}</span>
              <span className="side-pane-rec-meta tabular-nums">
                {formatShortTime(item.started_at ?? item.created_at)}
              </span>
            </span>
          </button>
        ))}
      </div>
    );
  }

  const { meeting, notes_md, action_items } = state.detail;
  return (
    <div className="side-pane-panel">
      <div className="side-pane-content-header">
        <div className="side-pane-content-head-meta">
          <h3 className="side-pane-content-title truncate">{meeting.title}</h3>
          <span className="side-pane-content-sub tabular-nums">
            <Clock size={11} strokeWidth={1.75} aria-hidden="true" />{' '}
            {formatShortTime(meeting.started_at ?? meeting.created_at)}
          </span>
        </div>
        {navigation.openMeetingInWorkspace ? (
          <button
            type="button"
            className="side-pane-action-btn"
            onClick={() => navigation.openMeetingInWorkspace?.(meeting.id)}
          >
            <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>在会议中打开</span>
          </button>
        ) : null}
      </div>

      <div className="side-pane-content-scroll selectable">
        {meeting.summary_md ? (
          <div className="side-pane-detail-block">
            <span className="side-pane-detail-label">会议摘要</span>
            <MarkdownText content={meeting.summary_md} />
          </div>
        ) : null}

        {notes_md ? (
          <div className="side-pane-detail-block">
            <span className="side-pane-detail-label">结构化纪要</span>
            <MarkdownText content={notes_md} />
          </div>
        ) : null}

        {action_items.length > 0 ? (
          <div className="side-pane-detail-block">
            <span className="side-pane-detail-label tabular-nums">
              行动项 ({action_items.length})
            </span>
            {action_items.map((item) => (
              <div key={item.id} className="side-pane-detail-value">
                {item.status === 'done' ? '✓ ' : '○ '}
                {item.title}
                {item.assignee_name ? ` · ${item.assignee_name}` : ''}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
