import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Upload } from 'lucide-react';
import type { CalendarId, ImportIcsResponse } from '../../api/types';
import { ModalDialog, Select, type SelectOption } from '../../primitives';

export interface CalendarIcsModalProps {
  open: boolean;
  defaultCalendarId: CalendarId;
  calendarOptions: SelectOption[];
  busy: boolean;
  importing: boolean;
  onClose: () => void;
  onImport: (
    calendarId: CalendarId,
    icsContent: string,
  ) => Promise<ImportIcsResponse>;
}

interface IcsFormState {
  calendarId: CalendarId;
  icsContent: string;
  result: ImportIcsResponse | null;
  localError: string | null;
}

export function CalendarIcsModal({
  open,
  defaultCalendarId,
  calendarOptions,
  busy,
  importing,
  onClose,
  onImport,
}: CalendarIcsModalProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [form, setForm] = useState<IcsFormState>({
    calendarId: defaultCalendarId,
    icsContent: '',
    result: null,
    localError: null,
  });

  useEffect(() => {
    if (open) {
      setForm({
        calendarId: defaultCalendarId,
        icsContent: '',
        result: null,
        localError: null,
      });
    }
  }, [defaultCalendarId, open]);

  const handleFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      setForm({ ...form, icsContent: text, result: null, localError: null });
    } catch {
      setForm({ ...form, localError: '读取 .ics 文件失败' });
    }
  };

  const handleSubmit = async () => {
    if (!form.calendarId || !form.icsContent.trim()) return;
    try {
      const result = await onImport(form.calendarId, form.icsContent);
      setForm({ ...form, result, localError: null });
    } catch (err) {
      setForm({
        ...form,
        localError: err instanceof Error ? err.message : '导入 ICS 失败',
      });
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      fit={false}
      className="cal-ics-dialog"
      title="导入 ICS 日历文件"
      footer={
        <div className="cal-dialog-footer-actions">
          <button
            type="button"
            className="cal-btn-secondary"
            onClick={onClose}
          >
            关闭
          </button>
          <button
            type="button"
            className="cal-btn-primary"
            disabled={busy || !form.calendarId || !form.icsContent.trim()}
            onClick={() => void handleSubmit()}
          >
            {importing ? '导入中…' : '开始导入'}
          </button>
        </div>
      }
    >
      <div className="cal-form">
        {form.localError ? (
          <div className="cal-inline-error" role="alert">
            {form.localError}
          </div>
        ) : null}

        <label className="cal-field">
          <span className="cal-label">目标日历</span>
          <Select
            ariaLabel="目标日历"
            value={form.calendarId}
            onChange={(val) => setForm({ ...form, calendarId: val })}
            options={calendarOptions}
          />
        </label>

        <div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".ics,text/calendar"
            className="cal-hidden-input"
            onChange={(e) => void handleFilePicked(e)}
          />
          <button
            type="button"
            className="cal-btn-secondary"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={14} strokeWidth={1.75} />
            <span>选择 .ics 文件</span>
          </button>
        </div>

        <label className="cal-field">
          <span className="cal-label">ICS 文本内容</span>
          <textarea
            className="cal-textarea cal-textarea-mono"
            placeholder="BEGIN:VCALENDAR&#10;..."
            value={form.icsContent}
            onChange={(e) =>
              setForm({ ...form, icsContent: e.target.value, localError: null })
            }
          />
        </label>

        {form.result ? (
          <div className="cal-import-result tabular-nums" role="status">
            导入完成：新增 {form.result.imported_count} 条，更新{' '}
            {form.result.updated_count} 条日程。
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}
