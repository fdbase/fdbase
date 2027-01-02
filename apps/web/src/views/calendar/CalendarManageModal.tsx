import { useEffect, useState, type KeyboardEvent } from 'react';
import { Plus } from 'lucide-react';
import type { CreateIcsSubscriptionRequest } from '../../api/calendar';
import type {
  CalendarId,
  CalendarSummary,
  CreateCalendarRequest,
  SpaceId,
  UpdateCalendarRequest,
} from '../../api/types';
import { isImeComposingKeyEvent } from '../../lib/ime';
import { ModalDialog } from '../../primitives';
import {
  CalendarManageRow,
  CalendarSwatchPicker,
  type EditingCalendarDraft,
} from './CalendarManageRow';
import { CalendarSubscriptionTab } from './CalendarSubscriptionTab';
import { normalizeCalendarColorKey } from './calendarHelpers';

export interface CalendarManageModalProps {
  open: boolean;
  spaceId: SpaceId | null;
  calendars: readonly CalendarSummary[];
  busy: boolean;
  syncingCalendarIds?: ReadonlySet<CalendarId>;
  onClose: () => void;
  onCreateCalendar: (req: CreateCalendarRequest) => Promise<void>;
  onUpdateCalendar: (
    id: CalendarId,
    req: UpdateCalendarRequest,
  ) => Promise<void>;
  onDeleteCalendar: (id: CalendarId) => Promise<void>;
  onCreateSubscription: (req: CreateIcsSubscriptionRequest) => Promise<void>;
  onTriggerSync: (id: CalendarId) => Promise<void>;
  onRefresh?: () => Promise<void> | void;
}

interface ManageFormState {
  newName: string;
  newDescription: string;
  newTimezone: string;
  newColor: string;
  confirmDeleteId: CalendarId | null;
  editing: EditingCalendarDraft | null;
  formError: string | null;
}

function createInitialManageState(): ManageFormState {
  return {
    newName: '',
    newDescription: '',
    newTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    newColor: 'blue',
    confirmDeleteId: null,
    editing: null,
    formError: null,
  };
}

export function CalendarManageModal({
  open,
  spaceId,
  calendars,
  busy,
  syncingCalendarIds,
  onClose,
  onCreateCalendar,
  onUpdateCalendar,
  onDeleteCalendar,
  onCreateSubscription,
  onTriggerSync,
  onRefresh,
}: CalendarManageModalProps) {
  const [activeTab, setActiveTab] = useState<'local' | 'subscriptions'>(
    'local',
  );
  const [state, setState] = useState<ManageFormState>(createInitialManageState);

  useEffect(() => {
    if (open) {
      setActiveTab('local');
      setState(createInitialManageState());
    }
  }, [open]);

  const localCalendars = calendars.filter(
    (c) => !c.source_kind || c.source_kind === 'native',
  );

  const handleCreate = async () => {
    if (!spaceId) return;
    const name = state.newName.trim();
    if (!name) {
      setState({ ...state, formError: '请输入日历名称' });
      return;
    }
    try {
      await onCreateCalendar({
        space_id: spaceId,
        name,
        description: state.newDescription.trim() || null,
        timezone: state.newTimezone.trim() || null,
        color: state.newColor,
      });
      setState({
        ...state,
        newName: '',
        newDescription: '',
        formError: null,
      });
    } catch (err) {
      setState({
        ...state,
        formError: err instanceof Error ? err.message : '创建日历失败',
      });
    }
  };

  const handleSaveEdit = async () => {
    if (!state.editing) return;
    const name = state.editing.name.trim();
    if (!name) {
      setState({ ...state, formError: '日历名称不能为空' });
      return;
    }
    try {
      await onUpdateCalendar(state.editing.id, {
        name,
        description: state.editing.description.trim(),
        timezone: state.editing.timezone.trim() || null,
        color: state.editing.color,
      });
      setState({ ...state, editing: null, formError: null });
    } catch (err) {
      setState({
        ...state,
        formError: err instanceof Error ? err.message : '更新日历失败',
      });
    }
  };

  const handleCreateEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleCreate();
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      fit={false}
      className="cal-manage-dialog"
      title="管理日历"
    >
      <div className="cal-form">
        <div className="cal-segmented cal-manage-tabs" role="tablist" aria-label="日历管理分区">
          <button type="button" role="tab" aria-selected={activeTab === 'local'} className={`cal-segmented-btn${activeTab === 'local' ? ' is-active' : ''}`} onClick={() => setActiveTab('local')}>本地日历</button>
          <button type="button" role="tab" aria-selected={activeTab === 'subscriptions'} className={`cal-segmented-btn${activeTab === 'subscriptions' ? ' is-active' : ''}`} onClick={() => setActiveTab('subscriptions')}>订阅与同步</button>
        </div>

        {activeTab === 'subscriptions' ? (
          <CalendarSubscriptionTab spaceId={spaceId} calendars={calendars} busy={busy} syncingCalendarIds={syncingCalendarIds} onCreateSubscription={onCreateSubscription} onTriggerSync={onTriggerSync} onDeleteCalendar={onDeleteCalendar} onRefresh={onRefresh} />
        ) : (
          <>
        {state.formError ? (
          <div className="cal-inline-error" role="alert">
            {state.formError}
          </div>
        ) : null}

        <div className="cal-manage-list">
          {localCalendars.map((cal) => (
            <CalendarManageRow
              key={cal.id}
              calendar={cal}
              editing={state.editing}
              confirmDelete={state.confirmDeleteId === cal.id}
              busy={busy}
              onStartEdit={() =>
                setState({
                  ...state,
                  confirmDeleteId: null,
                  formError: null,
                  editing: {
                    id: cal.id,
                    name: cal.name,
                    description: cal.description ?? '',
                    timezone: cal.timezone,
                    color: normalizeCalendarColorKey(cal.color),
                  },
                })
              }
              onChangeEdit={(editing) =>
                setState({ ...state, editing, formError: null })
              }
              onCancelEdit={() =>
                setState({ ...state, editing: null, formError: null })
              }
              onSaveEdit={() => void handleSaveEdit()}
              onRequestDelete={() =>
                setState({ ...state, confirmDeleteId: cal.id })
              }
              onConfirmDelete={() => void onDeleteCalendar(cal.id)}
            />
          ))}
        </div>

        <div className="cal-form">
          <label className="cal-field">
            <span className="cal-label">新日历名称</span>
            <input
              type="text"
              className="cal-input"
              placeholder="例如：版本发布日历"
              value={state.newName}
              onChange={(e) =>
                setState({
                  ...state,
                  newName: e.target.value,
                  formError: null,
                })
              }
              onKeyDown={handleCreateEnter}
            />
          </label>

          <div className="cal-form-row">
            <label className="cal-field">
              <span className="cal-label">时区</span>
              <input
                type="text"
                className="cal-input"
                value={state.newTimezone}
                onChange={(e) =>
                  setState({ ...state, newTimezone: e.target.value })
                }
              />
            </label>

            <label className="cal-field">
              <span className="cal-label">描述（可选）</span>
              <input
                type="text"
                className="cal-input"
                placeholder="日历用途"
                value={state.newDescription}
                onChange={(e) =>
                  setState({ ...state, newDescription: e.target.value })
                }
              />
            </label>
          </div>

          <div className="cal-field">
            <span className="cal-label">色标</span>
            <CalendarSwatchPicker
              ariaLabel="新日历颜色"
              value={state.newColor}
              onChange={(newColor) => setState({ ...state, newColor })}
            />
          </div>

          <button
            type="button"
            className="cal-btn-primary"
            disabled={busy || !state.newName.trim()}
            onClick={() => void handleCreate()}
          >
            <Plus size={14} strokeWidth={2} />
            <span>创建日历</span>
          </button>
        </div>
          </>
        )}
      </div>
    </ModalDialog>
  );
}
