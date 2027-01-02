import { describe, expect, it } from 'vitest';
import type { CalendarConflict, CalendarEventOccurrence } from '../../api/types';
import { isImeComposingKeyEvent } from '../../lib/ime';
import {
  buildConflictingOccurrenceKeys,
  buildEventTimestamps,
  eventToFormInputs,
  getOccurrenceDateKeys,
  groupOccurrencesByDay,
  isSupportedLinkedUri,
  layoutDayTimedOccurrences,
  occurrenceKey,
  parseCommaSeparatedList,
  resolveCalendarColorVar,
  toggleAllDayInputs,
} from './calendarHelpers';
import {
  getDateLunarBadge,
  getSolarTermForDate,
  HOLIDAY_SUBSCRIPTION_PRESETS,
} from './calendarLunar';

function makeOccurrence(
  overrides: Partial<CalendarEventOccurrence> = {},
): CalendarEventOccurrence {
  return {
    event_id: 'evt-1',
    calendar_id: 'cal-1',
    space_id: 'space-1',
    title: '产品评审',
    location: '',
    starts_at: '2026-04-15T10:00:00.000Z',
    ends_at: '2026-04-15T11:00:00.000Z',
    all_day: false,
    status: 'confirmed',
    transparency: 'opaque',
    is_recurring: false,
    rrule: null,
    ...overrides,
  };
}

describe('calendarHelpers', () => {
  describe('all-day and multi-day date expansion', () => {
    it('keeps a single-day all-day event with UTC midnight exclusive end on exactly one day', () => {
      const occ = makeOccurrence({
        all_day: true,
        starts_at: '2026-04-15T00:00:00Z',
        ends_at: '2026-04-16T00:00:00Z',
      });
      expect(getOccurrenceDateKeys(occ)).toEqual(['2026-04-15']);
    });

    it('expands a 3-day all-day event across all covered days without bleeding into the 4th day', () => {
      const occ = makeOccurrence({
        all_day: true,
        starts_at: '2026-04-15T00:00:00.000Z',
        ends_at: '2026-04-18T00:00:00.000Z',
      });
      expect(getOccurrenceDateKeys(occ)).toEqual([
        '2026-04-15',
        '2026-04-16',
        '2026-04-17',
      ]);
    });

    it('expands a timed multi-day event across every day it spans', () => {
      const start = new Date(2026, 3, 15, 14, 0, 0).toISOString();
      const end = new Date(2026, 3, 17, 10, 30, 0).toISOString();
      const occ = makeOccurrence({
        all_day: false,
        starts_at: start,
        ends_at: end,
      });
      expect(getOccurrenceDateKeys(occ)).toEqual([
        '2026-04-15',
        '2026-04-16',
        '2026-04-17',
      ]);
    });

    it('does not bleed a timed event ending at local midnight into the following day', () => {
      const start = new Date(2026, 3, 15, 22, 0, 0).toISOString();
      const end = new Date(2026, 3, 16, 0, 0, 0).toISOString();
      const occ = makeOccurrence({
        all_day: false,
        starts_at: start,
        ends_at: end,
      });
      expect(getOccurrenceDateKeys(occ)).toEqual(['2026-04-15']);
    });

    it('groups expanded multi-day occurrences per day with all-day events sorted first', () => {
      const allDay = makeOccurrence({
        event_id: 'evt-allday',
        title: '全天发布日',
        all_day: true,
        starts_at: '2026-04-15T00:00:00Z',
        ends_at: '2026-04-17T00:00:00Z',
      });
      const timed = makeOccurrence({
        event_id: 'evt-timed',
        title: '晨会',
        all_day: false,
        starts_at: new Date(2026, 3, 16, 9, 0, 0).toISOString(),
        ends_at: new Date(2026, 3, 16, 9, 30, 0).toISOString(),
      });

      const grouped = groupOccurrencesByDay([timed, allDay]);
      expect(grouped.get('2026-04-15')?.map((o) => o.event_id)).toEqual([
        'evt-allday',
      ]);
      expect(grouped.get('2026-04-16')?.map((o) => o.event_id)).toEqual([
        'evt-allday',
        'evt-timed',
      ]);
      expect(grouped.get('2026-04-17')).toBeUndefined();
    });
  });

  describe('per-occurrence conflict tracking', () => {
    it('highlights only the specific conflicting occurrence, not other occurrences of the same recurring event', () => {
      const recWeek1 = makeOccurrence({
        event_id: 'evt-weekly',
        is_recurring: true,
        starts_at: '2026-04-15T10:00:00Z',
        ends_at: '2026-04-15T11:00:00Z',
      });
      const recWeek2 = makeOccurrence({
        event_id: 'evt-weekly',
        is_recurring: true,
        starts_at: '2026-04-22T10:00:00Z',
        ends_at: '2026-04-22T11:00:00Z',
      });
      const adHoc = makeOccurrence({
        event_id: 'evt-adhoc',
        starts_at: '2026-04-15T10:30:00Z',
        ends_at: '2026-04-15T11:30:00Z',
      });

      const conflicts: CalendarConflict[] = [
        {
          event_a: recWeek1,
          event_b: adHoc,
          overlap_start: '2026-04-15T10:30:00Z',
          overlap_end: '2026-04-15T11:00:00Z',
        },
      ];

      const keys = buildConflictingOccurrenceKeys(conflicts);
      expect(keys.has(occurrenceKey(recWeek1))).toBe(true);
      expect(keys.has(occurrenceKey(adHoc))).toBe(true);
      expect(keys.has(occurrenceKey(recWeek2))).toBe(false);
    });
  });

  describe('timeline side-by-side overlap layout', () => {
    it('assigns parallel columns to overlapping timed events and single column to isolated events', () => {
      const day = new Date(2026, 3, 15, 0, 0, 0);
      const a = makeOccurrence({
        event_id: 'a',
        starts_at: new Date(2026, 3, 15, 10, 0, 0).toISOString(),
        ends_at: new Date(2026, 3, 15, 11, 0, 0).toISOString(),
      });
      const b = makeOccurrence({
        event_id: 'b',
        starts_at: new Date(2026, 3, 15, 10, 30, 0).toISOString(),
        ends_at: new Date(2026, 3, 15, 11, 30, 0).toISOString(),
      });
      const c = makeOccurrence({
        event_id: 'c',
        starts_at: new Date(2026, 3, 15, 15, 0, 0).toISOString(),
        ends_at: new Date(2026, 3, 15, 16, 0, 0).toISOString(),
      });

      const positioned = layoutDayTimedOccurrences([a, b, c], day);
      const byId = new Map(positioned.map((p) => [p.occurrence.event_id, p]));

      expect(byId.get('a')?.totalColumns).toBe(2);
      expect(byId.get('b')?.totalColumns).toBe(2);
      expect(byId.get('a')?.column).not.toBe(byId.get('b')?.column);
      expect(byId.get('c')?.totalColumns).toBe(1);
      expect(byId.get('c')?.column).toBe(0);
    });
  });

  describe('form conversion, all-day toggle, validation & tokens', () => {
    it('round-trips all-day dates cleanly through form inputs and UTC midnight exclusive serialization', () => {
      const inputs = eventToFormInputs(
        '2026-04-15T00:00:00.000Z',
        '2026-04-16T00:00:00.000Z',
        true,
      );
      expect(inputs).toEqual({
        startsAtLocal: '2026-04-15',
        endsAtLocal: '2026-04-15',
      });

      const serialized = buildEventTimestamps(
        true,
        inputs.startsAtLocal,
        inputs.endsAtLocal,
      );
      expect(serialized).toEqual({
        startsAt: '2026-04-15T00:00:00.000Z',
        endsAt: '2026-04-16T00:00:00.000Z',
      });
    });

    it('toggles between datetime-local and date formats safely', () => {
      const toAllDay = toggleAllDayInputs(
        true,
        '2026-04-15T10:30',
        '2026-04-15T11:30',
      );
      expect(toAllDay).toEqual({
        startsAtLocal: '2026-04-15',
        endsAtLocal: '2026-04-15',
      });

      const toTimed = toggleAllDayInputs(false, '2026-04-15', '2026-04-15');
      expect(toTimed).toEqual({
        startsAtLocal: '2026-04-15T09:00',
        endsAtLocal: '2026-04-15T10:00',
      });
    });

    it('returns friendly validation errors instead of throwing RangeError on invalid dates or inverted ranges', () => {
      expect(
        buildEventTimestamps(false, '2026-04-15T11:00', '2026-04-15T10:00'),
      ).toEqual({ error: '结束时间必须晚于开始时间' });
      expect(buildEventTimestamps(false, '', '')).toEqual({
        error: '请填写完整的开始与结束时间',
      });
      expect(buildEventTimestamps(false, 'not-a-date', 'also-bad')).toEqual({
        error: '开始或结束时间格式无效',
      });
      expect(buildEventTimestamps(true, '2026-04-18', '2026-04-15')).toEqual({
        error: '结束日期不能早于开始日期',
      });
    });

    it('resolves calendar colors strictly to semantic CSS custom properties with zero raw hex', () => {
      expect(resolveCalendarColorVar('blue')).toBe('var(--avatar-blue)');
      expect(resolveCalendarColorVar('teal')).toBe('var(--avatar-teal)');
      expect(resolveCalendarColorVar('')).toBe('var(--accent-fill)');
      expect(resolveCalendarColorVar('legacy-custom')).toMatch(
        /^var\(--avatar-[a-z]+\)$/,
      );
    });

    it('parses comma/Chinese-comma attendees and validates supported URI schemes', () => {
      expect(
        parseCommaSeparatedList('张三, 李四，alice@example.com; 张三'),
      ).toEqual(['张三', '李四', 'alice@example.com']);
      expect(isSupportedLinkedUri('fdb://default/kb/doc-1')).toBe(true);
      expect(isSupportedLinkedUri('https://example.com/spec')).toBe(true);
      expect(isSupportedLinkedUri('javascript:alert(1)')).toBe(false);
    });

    it('guards CJK IME Enter/Escape composition via both isComposing and keyCode 229', () => {
      expect(
        isImeComposingKeyEvent({
          key: 'Enter',
          nativeEvent: { isComposing: true },
        }),
      ).toBe(true);
      expect(
        isImeComposingKeyEvent({
          key: 'Enter',
          keyCode: 229,
          nativeEvent: { isComposing: false, keyCode: 229 },
        }),
      ).toBe(true);
      expect(
        isImeComposingKeyEvent({
          key: 'Enter',
          keyCode: 13,
          nativeEvent: { isComposing: false, keyCode: 13 },
        }),
      ).toBe(false);
    });
  });

  describe('pure-TS lunar calendar, 24 solar terms & holiday presets', () => {
    it('computes traditional lunar festivals, solar terms, and lunar first-of-month labels accurately', () => {
      expect(getDateLunarBadge(2026, 2, 16)?.label).toBe('除夕');
      expect(getDateLunarBadge(2026, 2, 17)?.label).toBe('春节');
      expect(getDateLunarBadge(2026, 6, 19)?.label).toBe('端午');
      expect(getDateLunarBadge(2026, 9, 25)?.label).toBe('中秋');
      expect(getDateLunarBadge(2027, 2, 6)?.label).toBe('春节');
      expect(getSolarTermForDate(2026, 4, 5)).toBe('清明');
      expect(getSolarTermForDate(2026, 12, 22)).toBe('冬至');
      expect(getDateLunarBadge(2026, 1, 1)?.label).toBe('元旦');
    });

    it('declares open-standard dual-CDN China holiday and Apple iCloud international presets', () => {
      const cn = HOLIDAY_SUBSCRIPTION_PRESETS.find((p) => p.id === 'cn-statutory');
      expect(cn?.syncUrl).toContain('china-holiday-calender');
      expect(cn?.fallbackUrls.length).toBeGreaterThanOrEqual(2);
      expect(
        HOLIDAY_SUBSCRIPTION_PRESETS.some((p) =>
          p.syncUrl.startsWith('https://calendars.icloud.com/holidays/'),
        ),
      ).toBe(true);
    });
  });
});
