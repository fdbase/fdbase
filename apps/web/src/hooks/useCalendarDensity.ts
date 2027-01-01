import { useEffect, useMemo, useState } from 'react';
import { getCalendarDensity } from '../api/calendar';
import type {
  CalendarDensityBucket,
  CalendarEventOccurrence,
  CalendarId,
  SpaceId,
} from '../api/types';
import { pad2, toDateKey } from '../views/calendar/calendarDateHelpers';
import {
  buildDailyDensityMap,
  buildHourlyDensityMap,
  getWeekDensityRange,
  getYearDensityRange,
} from '../views/calendar/calendarHorizonHelpers';

export function useCalendarDensity(params: {
  spaceId: SpaceId | null;
  selectedCalendarId: CalendarId | null;
  anchorDate: Date;
  occurrences: readonly CalendarEventOccurrence[];
  refreshKey: number;
}) {
  const { spaceId, selectedCalendarId, anchorDate, occurrences, refreshKey } =
    params;
  const [dailyBuckets, setDailyBuckets] = useState<CalendarDensityBucket[]>([]);
  const [hourlyBuckets, setHourlyBuckets] = useState<CalendarDensityBucket[]>(
    [],
  );

  const year = anchorDate.getFullYear();
  const weekRange = useMemo(
    () => getWeekDensityRange(anchorDate),
    [anchorDate],
  );

  useEffect(() => {
    if (!spaceId) {
      setDailyBuckets([]);
      setHourlyBuckets([]);
      return;
    }
    const controller = new AbortController();
    const yearRange = getYearDensityRange(year);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

    void Promise.all([
      getCalendarDensity(
        {
          spaceId,
          calendarId: selectedCalendarId ?? undefined,
          start: yearRange.startIso,
          end: yearRange.endIso,
          granularity: 'day',
          timezone: tz,
        },
        controller.signal,
      ).catch(() => null),
      getCalendarDensity(
        {
          spaceId,
          calendarId: selectedCalendarId ?? undefined,
          start: weekRange.startIso,
          end: weekRange.endIso,
          granularity: 'hour',
          timezone: tz,
        },
        controller.signal,
      ).catch(() => null),
    ]).then(([dailyRes, hourlyRes]) => {
      if (controller.signal.aborted) return;
      setDailyBuckets(dailyRes?.buckets ?? []);
      setHourlyBuckets(hourlyRes?.buckets ?? []);
    });

    return () => controller.abort();
  }, [
    refreshKey,
    selectedCalendarId,
    spaceId,
    weekRange.endIso,
    weekRange.startIso,
    year,
  ]);

  const dailyDensityMap = useMemo(
    () => buildDailyDensityMap(dailyBuckets, occurrences),
    [dailyBuckets, occurrences],
  );

  const hourlyDensityMap = useMemo(
    () => buildHourlyDensityMap(hourlyBuckets, occurrences),
    [hourlyBuckets, occurrences],
  );

  const monthEventCount = useMemo(() => {
    const prefix = `${year}-${pad2(anchorDate.getMonth() + 1)}-`;
    let sum = 0;
    for (const [key, count] of dailyDensityMap.entries()) {
      if (key.startsWith(prefix)) sum += count;
    }
    return sum;
  }, [anchorDate, dailyDensityMap, year]);

  const todayEventCount = useMemo(() => {
    return dailyDensityMap.get(toDateKey(new Date())) ?? 0;
  }, [dailyDensityMap]);

  return {
    dailyDensityMap,
    hourlyDensityMap,
    monthEventCount,
    todayEventCount,
  };
}
