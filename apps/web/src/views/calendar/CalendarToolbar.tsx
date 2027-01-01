import type { CSSProperties } from 'react';
import {
  AlertTriangle,
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  Download,
  Plus,
  Settings2,
  Upload,
} from 'lucide-react';
import type {
  CalendarId,
  CalendarSummary,
  SpaceId,
} from '../../api/types';
import { ActionTooltip, Select, type SelectOption } from '../../primitives';
import {
  formatRangeHeading,
  resolveCalendarColorVar,
  type CalendarViewMode,
} from './calendarHelpers';

const VIEW_TABS: ReadonlyArray<{ mode: CalendarViewMode; label: string }> = [
  { mode: 'day', label: '日视图' },
  { mode: 'week', label: '周视图' },
  { mode: 'month', label: '月视图' },
  { mode: 'agenda', label: '议程' },
];

export interface CalendarToolbarLeftProps {
  spaceOptions: SelectOption[];
  activeSpaceId: SpaceId | null;
  onChangeSpace: (id: SpaceId) => void;
  anchorDate: Date;
  viewMode: CalendarViewMode;
  conflictCount: number;
  truncated: boolean;
  onPrev: () => void;
  onToday: () => void;
  onNext: () => void;
  onOpenConflicts: () => void;
}

export function CalendarToolbarLeft({
  spaceOptions,
  activeSpaceId,
  onChangeSpace,
  anchorDate,
  viewMode,
  conflictCount,
  truncated,
  onPrev,
  onToday,
  onNext,
  onOpenConflicts,
}: CalendarToolbarLeftProps) {
  return (
    <div className="cal-toolbar-left">
      {spaceOptions.length > 0 && activeSpaceId ? (
        <Select
          ariaLabel="选择空间"
          className="cal-space-select"
          value={activeSpaceId}
          onChange={onChangeSpace}
          options={spaceOptions}
        />
      ) : null}

      <div className="cal-nav-group">
        <ActionTooltip label="上一个周期">
          <button
            type="button"
            className="cal-icon-btn"
            aria-label="上一个周期"
            onClick={onPrev}
          >
            <ChevronLeft size={16} strokeWidth={1.75} />
          </button>
        </ActionTooltip>
        <button type="button" className="cal-today-btn" onClick={onToday}>
          今天
        </button>
        <ActionTooltip label="下一个周期">
          <button
            type="button"
            className="cal-icon-btn"
            aria-label="下一个周期"
            onClick={onNext}
          >
            <ChevronRight size={16} strokeWidth={1.75} />
          </button>
        </ActionTooltip>
      </div>

      <span className="cal-range-label tabular-nums">
        {formatRangeHeading(anchorDate, viewMode)}
      </span>

      {conflictCount > 0 ? (
        <button
          type="button"
          className="cal-conflict-badge tabular-nums"
          onClick={onOpenConflicts}
        >
          <AlertTriangle size={13} strokeWidth={1.75} />
          <span>{conflictCount} 处冲突</span>
        </button>
      ) : null}

      {truncated ? (
        <span className="cal-truncated-hint">部分重复日程已截断</span>
      ) : null}
    </div>
  );
}

export interface CalendarToolbarRightProps {
  viewMode: CalendarViewMode;
  onChangeViewMode: (mode: CalendarViewMode) => void;
  hasDefaultCalendar: boolean;
  exporting: boolean;
  onOpenImport: () => void;
  onExport: () => void;
  onOpenManage: () => void;
  onCreateEvent: () => void;
}

export function CalendarToolbarRight({
  viewMode,
  onChangeViewMode,
  hasDefaultCalendar,
  exporting,
  onOpenImport,
  onExport,
  onOpenManage,
  onCreateEvent,
}: CalendarToolbarRightProps) {
  return (
    <div className="cal-toolbar-right">
      <div className="cal-segmented" role="tablist" aria-label="日历视图">
        {VIEW_TABS.map((tab) => (
          <button
            key={tab.mode}
            type="button"
            role="tab"
            aria-selected={viewMode === tab.mode}
            className={`cal-segmented-btn${viewMode === tab.mode ? ' is-active' : ''}`}
            onClick={() => onChangeViewMode(tab.mode)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <ActionTooltip label="导入 ICS">
        <button
          type="button"
          className="cal-icon-btn"
          aria-label="导入 ICS"
          disabled={!hasDefaultCalendar}
          onClick={onOpenImport}
        >
          <Upload size={15} strokeWidth={1.75} />
        </button>
      </ActionTooltip>

      <ActionTooltip label="导出 ICS">
        <button
          type="button"
          className="cal-icon-btn"
          aria-label="导出 ICS"
          disabled={!hasDefaultCalendar || exporting}
          onClick={onExport}
        >
          <Download size={15} strokeWidth={1.75} />
        </button>
      </ActionTooltip>

      <ActionTooltip label="管理日历">
        <button
          type="button"
          className="cal-icon-btn"
          aria-label="管理日历"
          onClick={onOpenManage}
        >
          <Settings2 size={15} strokeWidth={1.75} />
        </button>
      </ActionTooltip>

      <button
        type="button"
        className="cal-btn-primary"
        disabled={!hasDefaultCalendar}
        onClick={onCreateEvent}
      >
        <Plus size={15} strokeWidth={2} />
        <span>新建日程</span>
      </button>
    </div>
  );
}

export interface CalendarFilterBarProps {
  calendars: readonly CalendarSummary[];
  selectedCalendarId: CalendarId | null;
  onSelectCalendar: (id: CalendarId | null) => void;
  onOpenManage: () => void;
}

export function CalendarFilterBar({
  calendars,
  selectedCalendarId,
  onSelectCalendar,
  onOpenManage,
}: CalendarFilterBarProps) {
  return (
    <div className="cal-filter-bar" aria-label="日历筛选">
      <button
        type="button"
        className={`cal-filter-pill${selectedCalendarId === null ? ' is-active' : ''}`}
        onClick={() => onSelectCalendar(null)}
      >
        <span>全部日历</span>
      </button>
      {calendars.map((cal) => (
        <button
          key={cal.id}
          type="button"
          className={`cal-filter-pill${selectedCalendarId === cal.id ? ' is-active' : ''}`}
          onClick={() =>
            onSelectCalendar(selectedCalendarId === cal.id ? null : cal.id)
          }
        >
          <span
            className="cal-filter-dot"
            aria-hidden="true"
            style={
              {
                '--cal-swatch': resolveCalendarColorVar(cal.color),
              } as CSSProperties
            }
          />
          <span>{cal.name}</span>
        </button>
      ))}
      <ActionTooltip label="新建日历">
        <button
          type="button"
          className="cal-icon-btn"
          aria-label="新建日历"
          onClick={onOpenManage}
        >
          <CalendarPlus size={14} strokeWidth={1.75} />
        </button>
      </ActionTooltip>
    </div>
  );
}
