import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CalendarEventOccurrence,
  CalendarEventSummary,
  CalendarSummary,
  FreeBusyResponse,
} from '../api/types';
import { installMiniDom } from '../test/miniDom';

const apiMocks = vi.hoisted(() => ({
  listCalendars: vi.fn(),
  ensureDefaultCalendar: vi.fn(),
  createCalendar: vi.fn(),
  updateCalendar: vi.fn(),
  deleteCalendar: vi.fn(),
  createIcsSubscription: vi.fn(),
  triggerCalendarSync: vi.fn(),
  listCalendarEvents: vi.fn(),
  getCalendarEvent: vi.fn(),
  getFreeBusy: vi.fn(),
  getCalendarFreeSlots: vi.fn(),
  getCalendarDensity: vi.fn(),
  createCalendarEvent: vi.fn(),
  updateCalendarEvent: vi.fn(),
  deleteCalendarEvent: vi.fn(),
  importCalendarIcs: vi.fn(),
  exportCalendarIcs: vi.fn(),
}));

vi.mock('../state/app-store', () => ({
  useAppRealtime: () => ({ resyncEpoch: 0 }),
}));

vi.mock('../api/calendar', () => ({
  listCalendars: apiMocks.listCalendars,
  ensureDefaultCalendar: apiMocks.ensureDefaultCalendar,
  createCalendar: apiMocks.createCalendar,
  updateCalendar: apiMocks.updateCalendar,
  deleteCalendar: apiMocks.deleteCalendar,
  createIcsSubscription: apiMocks.createIcsSubscription,
  triggerCalendarSync: apiMocks.triggerCalendarSync,
  listCalendarEvents: apiMocks.listCalendarEvents,
  getCalendarEvent: apiMocks.getCalendarEvent,
  getFreeBusy: apiMocks.getFreeBusy,
  getCalendarFreeSlots: apiMocks.getCalendarFreeSlots,
  getCalendarDensity: apiMocks.getCalendarDensity,
  createCalendarEvent: apiMocks.createCalendarEvent,
  updateCalendarEvent: apiMocks.updateCalendarEvent,
  deleteCalendarEvent: apiMocks.deleteCalendarEvent,
  importCalendarIcs: apiMocks.importCalendarIcs,
  exportCalendarIcs: apiMocks.exportCalendarIcs,
}));

vi.mock('../api/client', () => ({
  humanizeApiError: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
}));

import { computeCalendarRange, useCalendar } from './useCalendar';
import { occurrenceKey } from '../views/calendar/calendarHelpers';

const SAMPLE_CALENDAR: CalendarSummary = {
  id: 'cal-default',
  org_id: 'org-1',
  space_id: 'space-1',
  name: '默认日历',
  description: '',
  color: 'blue',
  timezone: 'Asia/Shanghai',
  is_default: true,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const PRIOR_MONTH_RECURRING_EVENT: CalendarEventSummary = {
  id: 'evt-prior-rec',
  calendar_id: 'cal-default',
  org_id: 'org-1',
  space_id: 'space-1',
  title: '架构周会',
  description: '重要议程与架构决策',
  location: '3F 架构室',
  starts_at: '2026-03-04T02:00:00.000Z',
  ends_at: '2026-03-04T03:00:00.000Z',
  all_day: false,
  timezone: 'Asia/Shanghai',
  rrule: 'FREQ=WEEKLY',
  status: 'confirmed',
  transparency: 'opaque',
  exdates: ['2026-03-18T02:00:00.000Z'],
  attendees: ['alice@example.com', 'bob@example.com'],
  linked_uris: ['fdb://default/kb/arch-doc'],
  created_at: '2026-03-01T00:00:00Z',
  updated_at: '2026-03-01T00:00:00Z',
};

describe('useCalendar', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    root = createRoot(dom.container);

    apiMocks.listCalendars.mockResolvedValue([SAMPLE_CALENDAR]);
    apiMocks.listCalendarEvents.mockResolvedValue([]);
    apiMocks.getFreeBusy.mockResolvedValue({
      space_id: 'space-1',
      range_start: '2026-04-01T00:00:00Z',
      range_end: '2026-05-01T00:00:00Z',
      occurrences: [],
      conflicts: [],
      truncated: false,
    } satisfies FreeBusyResponse);
    apiMocks.getCalendarDensity.mockResolvedValue({
      space_id: 'space-1',
      timezone: 'Asia/Shanghai',
      granularity: 'day',
      range_start: '2026-01-01T00:00:00Z',
      range_end: '2027-01-01T00:00:00Z',
      total_occurrences: 0,
      active_days: 0,
      buckets: [],
      truncated: false,
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    teardownDom?.();
    teardownDom = null;
  });

  it('computes calendar ranges accurately for day, week, month, and agenda views', () => {
    const anchor = new Date(2026, 3, 15, 12, 0, 0); // Wed 2026-04-15
    const dayRange = computeCalendarRange(anchor, 'day');
    expect(
      (dayRange.end.getTime() - dayRange.start.getTime()) / (24 * 3600 * 1000),
    ).toBe(1);

    const weekRange = computeCalendarRange(anchor, 'week');
    expect(weekRange.start.getDay()).toBe(1); // Monday
    expect(
      (weekRange.end.getTime() - weekRange.start.getTime()) / (24 * 3600 * 1000),
    ).toBe(7);

    const monthRange = computeCalendarRange(anchor, 'month');
    expect(monthRange.start.getDay()).toBe(1);
    expect(
      (monthRange.end.getTime() - monthRange.start.getTime()) /
        (24 * 3600 * 1000),
    ).toBe(42);

    const agendaRange = computeCalendarRange(anchor, 'agenda');
    expect(
      (agendaRange.end.getTime() - agendaRange.start.getTime()) /
        (24 * 3600 * 1000),
    ).toBe(30);
  });

  it('fetches full persisted event via getCalendarEvent when editing a prior-month recurring occurrence absent from eventsById', async () => {
    apiMocks.getCalendarEvent.mockResolvedValue(PRIOR_MONTH_RECURRING_EVENT);
    let hookValue: ReturnType<typeof useCalendar> | null = null;

    function Harness() {
      const cal = useCalendar('space-1');
      useEffect(() => {
        hookValue = cal;
      }, [cal]);
      return null;
    }

    await act(async () => {
      root?.render(<Harness />);
    });

    expect(hookValue).not.toBeNull();
    const resolved = await hookValue!.resolveFullEvent('evt-prior-rec');

    expect(apiMocks.getCalendarEvent).toHaveBeenCalledWith('evt-prior-rec');
    expect(resolved.description).toBe('重要议程与架构决策');
    expect(resolved.attendees).toEqual(['alice@example.com', 'bob@example.com']);
    expect(resolved.linked_uris).toEqual(['fdb://default/kb/arch-doc']);
    expect(resolved.starts_at).toBe('2026-03-04T02:00:00.000Z');
  });

  it('cancels a single recurring occurrence by appending its timestamp to exdates without losing existing exdates', async () => {
    apiMocks.getCalendarEvent.mockResolvedValue(PRIOR_MONTH_RECURRING_EVENT);
    apiMocks.updateCalendarEvent.mockResolvedValue({
      ...PRIOR_MONTH_RECURRING_EVENT,
      exdates: [
        '2026-03-18T02:00:00.000Z',
        '2026-04-15T02:00:00.000Z',
      ],
    });

    let hookValue: ReturnType<typeof useCalendar> | null = null;
    function Harness() {
      const cal = useCalendar('space-1');
      useEffect(() => {
        hookValue = cal;
      }, [cal]);
      return null;
    }

    await act(async () => {
      root?.render(<Harness />);
    });

    await act(async () => {
      await hookValue!.excludeOccurrence(
        'evt-prior-rec',
        '2026-04-15T02:00:00.000Z',
      );
    });

    expect(apiMocks.updateCalendarEvent).toHaveBeenCalledWith('evt-prior-rec', {
      exdates: [
        '2026-03-18T02:00:00.000Z',
        '2026-04-15T02:00:00.000Z',
      ],
    });
  });

  it('tracks conflicts per occurrence key instead of marking every occurrence of a recurring event', async () => {
    const occ1: CalendarEventOccurrence = {
      event_id: 'evt-prior-rec',
      calendar_id: 'cal-default',
      space_id: 'space-1',
      title: '架构周会',
      location: '3F',
      starts_at: '2026-04-15T02:00:00.000Z',
      ends_at: '2026-04-15T03:00:00.000Z',
      all_day: false,
      status: 'confirmed',
      is_recurring: true,
      rrule: 'FREQ=WEEKLY',
    };
    const occ2: CalendarEventOccurrence = {
      ...occ1,
      starts_at: '2026-04-22T02:00:00.000Z',
      ends_at: '2026-04-22T03:00:00.000Z',
    };
    const overlap: CalendarEventOccurrence = {
      event_id: 'evt-overlap',
      calendar_id: 'cal-default',
      space_id: 'space-1',
      title: '紧急复盘',
      location: '',
      starts_at: '2026-04-15T02:30:00.000Z',
      ends_at: '2026-04-15T03:30:00.000Z',
      all_day: false,
      status: 'confirmed',
      is_recurring: false,
      rrule: null,
    };

    apiMocks.getFreeBusy.mockResolvedValue({
      space_id: 'space-1',
      range_start: '2026-04-01T00:00:00Z',
      range_end: '2026-05-01T00:00:00Z',
      occurrences: [occ1, occ2, overlap],
      conflicts: [
        {
          event_a: occ1,
          event_b: overlap,
          overlap_start: '2026-04-15T02:30:00.000Z',
          overlap_end: '2026-04-15T03:00:00.000Z',
        },
      ],
    } satisfies FreeBusyResponse);

    let hookValue: ReturnType<typeof useCalendar> | null = null;
    function Harness() {
      const cal = useCalendar('space-1');
      useEffect(() => {
        hookValue = cal;
      }, [cal]);
      return null;
    }

    await act(async () => {
      root?.render(<Harness />);
    });

    expect(hookValue!.conflictingOccurrenceKeys.has(occurrenceKey(occ1))).toBe(
      true,
    );
    expect(
      hookValue!.conflictingOccurrenceKeys.has(occurrenceKey(overlap)),
    ).toBe(true);
    expect(hookValue!.conflictingOccurrenceKeys.has(occurrenceKey(occ2))).toBe(
      false,
    );
  });

  it('recovers cold-start empty calendars via ensureDefaultCalendar with fallback to createCalendar', async () => {
    apiMocks.listCalendars.mockResolvedValue([]);
    apiMocks.ensureDefaultCalendar.mockRejectedValue(new Error('404'));
    apiMocks.createCalendar.mockResolvedValue(SAMPLE_CALENDAR);

    let hookValue: ReturnType<typeof useCalendar> | null = null;
    function Harness() {
      const cal = useCalendar('space-1');
      useEffect(() => {
        hookValue = cal;
      }, [cal]);
      return null;
    }

    await act(async () => {
      root?.render(<Harness />);
    });

    expect(hookValue!.calendars).toEqual([]);

    await act(async () => {
      await hookValue!.ensureDefaultCalendar();
    });

    expect(apiMocks.ensureDefaultCalendar).toHaveBeenCalledWith('space-1');
    expect(apiMocks.createCalendar).toHaveBeenCalledWith(
      expect.objectContaining({
        space_id: 'space-1',
        name: '默认日历',
      }),
    );
  });

  it('toggles calendar visibility, resets all calendars, creates subscriptions, triggers sync, and skips read-only default', async () => {
    const roCal: CalendarSummary = {
      ...SAMPLE_CALENDAR,
      id: 'cal-sub-ro',
      name: '中国法定节假日',
      is_default: false,
      source_kind: 'ics_subscription',
      read_only: true,
      is_visible: true,
      sync_status: 'error',
    };
    apiMocks.listCalendars.mockResolvedValue([roCal, SAMPLE_CALENDAR]);
    apiMocks.updateCalendar.mockResolvedValue({ ...roCal, is_visible: false });
    apiMocks.createIcsSubscription.mockResolvedValue(roCal);
    apiMocks.triggerCalendarSync.mockResolvedValue({
      calendar_id: 'cal-sub-ro',
      sync_status: 'syncing',
      queued: true,
      run_after: '2026-04-15T12:00:00Z',
    });

    let hookValue: ReturnType<typeof useCalendar> | null = null;
    function Harness() {
      const cal = useCalendar('space-1');
      useEffect(() => {
        hookValue = cal;
      }, [cal]);
      return null;
    }

    await act(async () => {
      root?.render(<Harness />);
    });

    expect(hookValue!.defaultCalendarId).toBe('cal-default');

    await act(async () => {
      await hookValue!.toggleCalendarVisibility('cal-sub-ro');
    });
    expect(apiMocks.updateCalendar).toHaveBeenCalledWith('cal-sub-ro', {
      is_visible: false,
    });

    await act(async () => {
      await hookValue!.createSubscription({
        space_id: 'space-1',
        name: '节假日',
        sync_url: 'https://calendars.icloud.com/holidays/us_en.ics',
      });
      await hookValue!.triggerSync('cal-sub-ro');
    });
    expect(apiMocks.createIcsSubscription).toHaveBeenCalledTimes(1);
    expect(apiMocks.triggerCalendarSync).toHaveBeenCalledWith('cal-sub-ro');
  });
});
