import type { KeyboardEvent } from 'react';
import { Lock, Repeat } from 'lucide-react';
import type {
  CalendarEventStatus,
  CalendarEventTransparency,
  CalendarId,
} from '../../api/types';
import { isImeComposingKeyEvent } from '../../lib/ime';
import { BaseSwitch, Select, type SelectOption } from '../../primitives';
import { CalendarEventAttachments } from './CalendarEventAttachments';
import {
  EVENT_STATUS_OPTIONS,
  EVENT_TRANSPARENCY_OPTIONS,
  RRULE_PRESET_OPTIONS,
  formatDateTimeCompact,
  toggleAllDayInputs,
} from './calendarHelpers';

export interface EventFormState {
  calendarId: CalendarId;
  title: string;
  startsAtLocal: string;
  endsAtLocal: string;
  allDay: boolean;
  rrulePreset: string;
  customRrule: string;
  location: string;
  description: string;
  status: CalendarEventStatus;
  transparency: CalendarEventTransparency;
  attendees: string[];
  attendeeInput: string;
  linkedUris: string[];
  uriInput: string;
  scope: 'series' | 'exclude_occurrence';
  deleteConfirm: boolean;
  validationError: string | null;
}

export interface CalendarEventFormFieldsProps {
  form: EventFormState;
  calendarOptions: SelectOption[];
  readOnly?: boolean;
  isRecurringOccurrence: boolean;
  occurrenceStartsAt: string | null;
  onPatchForm: (patch: Partial<EventFormState>) => void;
  onSubmit: () => void;
  onCommitAttendee: () => void;
  onCommitUri: () => void;
  onOpenLinkedUri: (uri: string) => void;
}

export function CalendarEventFormFields({
  form,
  calendarOptions,
  readOnly = false,
  isRecurringOccurrence,
  occurrenceStartsAt,
  onPatchForm,
  onSubmit,
  onCommitAttendee,
  onCommitUri,
  onOpenLinkedUri,
}: CalendarEventFormFieldsProps) {
  const isExcludingOnly =
    !readOnly && isRecurringOccurrence && form.scope === 'exclude_occurrence';

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (readOnly || isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      onSubmit();
    }
  };

  return (
    <div className="cal-form">
      {readOnly ? (
        <div className="cal-readonly-notice" role="status">
          <Lock size={14} strokeWidth={1.75} />
          <span>来自外部只读订阅，无法直接编辑或删除。</span>
        </div>
      ) : null}

      {form.validationError ? (
        <div className="cal-inline-error" role="alert">
          {form.validationError}
        </div>
      ) : null}

      {!readOnly && isRecurringOccurrence && occurrenceStartsAt ? (
        <div
          className="cal-recurring-scope"
          role="radiogroup"
          aria-label="重复日程编辑范围"
        >
          <div className="cal-recurring-scope-head">
            <Repeat size={13} strokeWidth={1.75} />
            <span>
              重复日程（本次实例：
              {formatDateTimeCompact(occurrenceStartsAt, form.allDay)}）
            </span>
          </div>
          <div className="cal-recurring-scope-options">
            <button
              type="button"
              role="radio"
              aria-checked={form.scope === 'series'}
              className={`cal-scope-pill${form.scope === 'series' ? ' is-active' : ''}`}
              onClick={() =>
                onPatchForm({ scope: 'series', validationError: null })
              }
            >
              编辑整个系列
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={form.scope === 'exclude_occurrence'}
              className={`cal-scope-pill${form.scope === 'exclude_occurrence' ? ' is-active' : ''}`}
              onClick={() =>
                onPatchForm({
                  scope: 'exclude_occurrence',
                  validationError: null,
                })
              }
            >
              仅取消此日实例（加入 EXDATE）
            </button>
          </div>
        </div>
      ) : null}

      {isExcludingOnly ? (
        <div className="cal-exclude-notice">
          将把本次发生时间加入该重复系列的排除列表（EXDATE），不会影响系列中的其他日期。
        </div>
      ) : (
        <>
          <label className="cal-field">
            <span className="cal-label">标题</span>
            <input
              type="text"
              className="cal-input"
              placeholder="例如：产品周会"
              disabled={readOnly}
              value={form.title}
              onChange={(e) =>
                onPatchForm({ title: e.target.value, validationError: null })
              }
              onKeyDown={handleTitleKeyDown}
            />
          </label>

          <div className="cal-form-row cal-form-row--3">
            <label className="cal-field">
              <span className="cal-label">所属日历</span>
              <Select
                ariaLabel="所属日历"
                value={form.calendarId}
                onChange={(val) =>
                  onPatchForm({ calendarId: val, validationError: null })
                }
                options={calendarOptions}
              />
            </label>

            <label className="cal-field">
              <span className="cal-label">状态</span>
              <Select
                ariaLabel="日程状态"
                value={form.status}
                onChange={(val) =>
                  onPatchForm({ status: val as CalendarEventStatus })
                }
                options={EVENT_STATUS_OPTIONS}
              />
            </label>

            <label className="cal-field">
              <span className="cal-label">忙闲状态</span>
              <Select
                ariaLabel="忙闲状态"
                value={form.transparency}
                onChange={(val) =>
                  onPatchForm({
                    transparency: val as CalendarEventTransparency,
                  })
                }
                options={EVENT_TRANSPARENCY_OPTIONS}
              />
            </label>
          </div>

          <div className="cal-field-inline">
            <span className="cal-label">全天事件</span>
            <BaseSwitch
              checked={form.allDay}
              onCheckedChange={(checked) => {
                const nextInputs = toggleAllDayInputs(
                  checked,
                  form.startsAtLocal,
                  form.endsAtLocal,
                );
                onPatchForm({
                  allDay: checked,
                  startsAtLocal: nextInputs.startsAtLocal,
                  endsAtLocal: nextInputs.endsAtLocal,
                  validationError: null,
                });
              }}
              ariaLabel="全天事件"
            />
          </div>

          <div className="cal-form-row">
            <label className="cal-field">
              <span className="cal-label">
                {form.allDay ? '开始日期' : '开始时间'}
              </span>
              <input
                type={form.allDay ? 'date' : 'datetime-local'}
                className="cal-input tabular-nums"
                value={form.startsAtLocal}
                onChange={(e) =>
                  onPatchForm({
                    startsAtLocal: e.target.value,
                    validationError: null,
                  })
                }
              />
            </label>

            <label className="cal-field">
              <span className="cal-label">
                {form.allDay ? '结束日期' : '结束时间'}
              </span>
              <input
                type={form.allDay ? 'date' : 'datetime-local'}
                className="cal-input tabular-nums"
                value={form.endsAtLocal}
                onChange={(e) =>
                  onPatchForm({
                    endsAtLocal: e.target.value,
                    validationError: null,
                  })
                }
              />
            </label>
          </div>

          <label className="cal-field">
            <span className="cal-label">重复规则</span>
            <Select
              ariaLabel="重复规则"
              value={form.rrulePreset}
              onChange={(val) => onPatchForm({ rrulePreset: val })}
              options={RRULE_PRESET_OPTIONS}
            />
          </label>

          {form.rrulePreset === '__custom__' ? (
            <label className="cal-field">
              <span className="cal-label">自定义 RRULE</span>
              <input
                type="text"
                className="cal-input"
                placeholder="例如：FREQ=WEEKLY;BYDAY=MO,WE,FR"
                value={form.customRrule}
                onChange={(e) => onPatchForm({ customRrule: e.target.value })}
              />
            </label>
          ) : null}

          <label className="cal-field">
            <span className="cal-label">地点</span>
            <input
              type="text"
              className="cal-input"
              placeholder="会议室或线上链接"
              disabled={readOnly}
              value={form.location}
              onChange={(e) => onPatchForm({ location: e.target.value })}
            />
          </label>

          <CalendarEventAttachments
            attendees={form.attendees}
            attendeeInput={form.attendeeInput}
            linkedUris={form.linkedUris}
            uriInput={form.uriInput}
            onAttendeeInputChange={(value) =>
              onPatchForm({ attendeeInput: value })
            }
            onCommitAttendee={onCommitAttendee}
            onRemoveAttendee={(person) =>
              onPatchForm({
                attendees: form.attendees.filter((p) => p !== person),
              })
            }
            onUriInputChange={(value) =>
              onPatchForm({ uriInput: value, validationError: null })
            }
            onCommitUri={onCommitUri}
            onRemoveUri={(uri) =>
              onPatchForm({
                linkedUris: form.linkedUris.filter((u) => u !== uri),
              })
            }
            onOpenLinkedUri={onOpenLinkedUri}
          />

          <label className="cal-field">
            <span className="cal-label">备注说明</span>
            <textarea
              className="cal-textarea"
              placeholder="补充议程或关联上下文"
              disabled={readOnly}
              value={form.description}
              onChange={(e) => onPatchForm({ description: e.target.value })}
            />
          </label>
        </>
      )}
    </div>
  );
}
