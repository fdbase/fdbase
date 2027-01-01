import { AlertTriangle, Clock, Pencil } from 'lucide-react';
import type {
  CalendarConflict,
  CalendarEventOccurrence,
  CalendarId,
  CalendarSummary,
} from '../../api/types';
import { Sheet } from '../../primitives';
import { formatDateTimeCompact, formatTimeShort } from './calendarHelpers';

export interface CalendarConflictDrawerProps {
  open: boolean;
  conflicts: readonly CalendarConflict[];
  calendarsById: ReadonlyMap<CalendarId, CalendarSummary>;
  onClose: () => void;
  onEditOccurrence: (occ: CalendarEventOccurrence) => void;
}

export function CalendarConflictDrawer({
  open,
  conflicts,
  calendarsById,
  onClose,
  onEditOccurrence,
}: CalendarConflictDrawerProps) {
  return (
    <Sheet
      side="right"
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      className="cal-conflict-sheet"
      title="日程冲突排查"
      description={
        conflicts.length > 0
          ? `当前视图内共检测到 ${conflicts.length} 组时间重叠，点击任一日程可直接调整。`
          : '当前视图内暂无日程冲突。'
      }
    >
      {conflicts.length === 0 ? (
        <div className="cal-empty-state">
          <p className="cal-empty-title">暂无时间冲突</p>
        </div>
      ) : (
        <div className="cal-conflict-list">
          {conflicts.map((conflict, idx) => {
            const pair = [conflict.event_a, conflict.event_b] as const;
            return (
              <div
                key={`${conflict.event_a.event_id}-${conflict.event_b.event_id}-${conflict.overlap_start}-${idx}`}
                className="cal-conflict-card"
              >
                <div className="cal-conflict-card-head tabular-nums">
                  <AlertTriangle size={13} strokeWidth={1.75} />
                  <span>
                    重叠时段：
                    {formatDateTimeCompact(conflict.overlap_start)} –{' '}
                    {formatTimeShort(conflict.overlap_end)}
                  </span>
                </div>

                <div className="cal-conflict-pair">
                  {pair.map((occ) => {
                    const calName = calendarsById.get(occ.calendar_id)?.name;
                    return (
                      <button
                        key={`${occ.event_id}-${occ.starts_at}`}
                        type="button"
                        className="cal-conflict-item"
                        onClick={() => {
                          onClose();
                          onEditOccurrence(occ);
                        }}
                      >
                        <div className="cal-conflict-item-body">
                          <span className="cal-conflict-item-title">
                            {occ.title}
                          </span>
                          <span className="cal-conflict-item-meta tabular-nums">
                            <Clock size={11} strokeWidth={1.75} />
                            <span>
                              {formatTimeShort(occ.starts_at)} –{' '}
                              {formatTimeShort(occ.ends_at)}
                            </span>
                            {calName ? <span>· {calName}</span> : null}
                          </span>
                        </div>
                        <span className="cal-conflict-edit-hint">
                          <Pencil size={12} strokeWidth={1.75} />
                          <span>调整</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Sheet>
  );
}
