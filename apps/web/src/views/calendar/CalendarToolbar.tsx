import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  List,
  Moon,
  MoreHorizontal,
  PanelLeft,
  Plus,
  Settings2,
  Upload,
} from 'lucide-react';
import type { SpaceId } from '../../api/types';
import {
  ActionMenu,
  ActionMenuItem,
  ActionTooltip,
  Select,
  type SelectOption,
} from '../../primitives';
import { formatRangeHeading, type CalendarViewMode } from './calendarHelpers';

const VIEW_TABS: ReadonlyArray<{ mode: CalendarViewMode; label: string }> = [
  { mode: 'year', label: '年' },
  { mode: 'month', label: '月' },
  { mode: 'week', label: '周' },
  { mode: 'day', label: '日' },
];

export interface CalendarToolbarLeftProps {
  spaceOptions: SelectOption[];
  activeSpaceId: SpaceId | null;
  onChangeSpace: (id: SpaceId) => void;
  compassOpen: boolean;
  onToggleCompass: () => void;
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
  compassOpen,
  onToggleCompass,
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
      <ActionTooltip label={compassOpen ? '收起时间罗盘' : '展开时间罗盘'}>
        <button
          type="button"
          className={`cal-icon-btn${compassOpen ? ' is-pressed' : ''}`}
          aria-label="切换时间罗盘"
          aria-pressed={compassOpen}
          onClick={onToggleCompass}
        >
          <PanelLeft size={15} strokeWidth={1.75} />
        </button>
      </ActionTooltip>

      {spaceOptions.length > 0 && activeSpaceId ? (
        <Select
          ariaLabel="选择空间"
          className="cal-space-select"
          value={activeSpaceId}
          onChange={onChangeSpace}
          options={spaceOptions}
        />
      ) : null}

      <span className="cal-range-label tabular-nums">
        {formatRangeHeading(anchorDate, viewMode)}
      </span>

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
  compassOpen: boolean;
  viewMode: CalendarViewMode;
  onChangeViewMode: (mode: CalendarViewMode) => void;
  hasDefaultCalendar: boolean;
  exporting: boolean;
  onOpenImport: () => void;
  onExport: () => void;
  onOpenManage: () => void;
  onCreateEvent: () => void;
  showLunar?: boolean;
  onToggleLunar?: () => void;
}

export function CalendarToolbarRight({
  compassOpen,
  viewMode,
  onChangeViewMode,
  hasDefaultCalendar,
  exporting,
  onOpenImport,
  onExport,
  onOpenManage,
  onCreateEvent,
  showLunar = true,
  onToggleLunar,
}: CalendarToolbarRightProps) {
  return (
    <div className="cal-toolbar-right">
      {!compassOpen ? (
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
      ) : null}

      <button
        type="button"
        className="cal-btn-primary"
        disabled={!hasDefaultCalendar}
        onClick={onCreateEvent}
      >
        <Plus size={15} strokeWidth={2} />
        <span>新建日程</span>
      </button>

      <ActionMenu
        triggerLabel="更多日历操作"
        triggerClassName="cal-icon-btn"
        trigger={<MoreHorizontal size={16} strokeWidth={1.75} />}
      >
        <ActionMenuItem onSelect={() => onChangeViewMode('agenda')}>
          <List size={14} strokeWidth={1.75} />
          <span>议程清单</span>
        </ActionMenuItem>
        <ActionMenuItem onSelect={onOpenManage}>
          <Settings2 size={14} strokeWidth={1.75} />
          <span>日历管理</span>
        </ActionMenuItem>
        <ActionMenuItem disabled={!hasDefaultCalendar} onSelect={onOpenImport}>
          <Upload size={14} strokeWidth={1.75} />
          <span>导入 ICS</span>
        </ActionMenuItem>
        <ActionMenuItem
          disabled={!hasDefaultCalendar || exporting}
          onSelect={onExport}
        >
          <Download size={14} strokeWidth={1.75} />
          <span>导出 ICS</span>
        </ActionMenuItem>
        {onToggleLunar ? (
          <ActionMenuItem onSelect={onToggleLunar}>
            <Moon size={14} strokeWidth={1.75} />
            <span>显示农历与节气</span>
            {showLunar ? <Check size={13} strokeWidth={2} /> : null}
          </ActionMenuItem>
        ) : null}
      </ActionMenu>
    </div>
  );
}
