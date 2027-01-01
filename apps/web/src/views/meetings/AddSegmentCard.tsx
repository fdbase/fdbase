import { Plus } from 'lucide-react';
import { Select } from '../../primitives';
import { isImeComposing, SEGMENT_CHANNEL_OPTIONS } from './formatters';

export interface AddSegmentDraft {
  startText: string;
  endText: string;
  channel: string;
  speakerLabel: string;
  text: string;
  validationError: string | null;
}

export interface AddSegmentCardProps {
  draft: AddSegmentDraft;
  busy: boolean;
  onChange: (next: AddSegmentDraft) => void;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}

export function AddSegmentCard({
  draft,
  busy,
  onChange,
  onCancel,
  onConfirm,
}: AddSegmentCardProps) {
  return (
    <div className="meet-segment-add-card">
      <div className="meet-form-row">
        <label className="meet-field">
          <span className="meet-label">开始时间（MM:SS）</span>
          <input
            type="text"
            className="meet-input tabular-nums"
            placeholder="00:00"
            value={draft.startText}
            onChange={(e) =>
              onChange({
                ...draft,
                startText: e.target.value,
                validationError: null,
              })
            }
          />
        </label>

        <label className="meet-field">
          <span className="meet-label">结束时间（MM:SS）</span>
          <input
            type="text"
            className="meet-input tabular-nums"
            placeholder="00:15"
            value={draft.endText}
            onChange={(e) =>
              onChange({
                ...draft,
                endText: e.target.value,
                validationError: null,
              })
            }
          />
        </label>
      </div>

      <div className="meet-form-row">
        <label className="meet-field">
          <span className="meet-label">发言人</span>
          <input
            type="text"
            className="meet-input"
            placeholder="发言人 1"
            value={draft.speakerLabel}
            onChange={(e) =>
              onChange({
                ...draft,
                speakerLabel: e.target.value,
              })
            }
          />
        </label>

        <label className="meet-field">
          <span className="meet-label">声道</span>
          <Select
            ariaLabel="转写声道"
            value={draft.channel}
            onChange={(val) => onChange({ ...draft, channel: val })}
            options={SEGMENT_CHANNEL_OPTIONS}
          />
        </label>
      </div>

      <label className="meet-field">
        <span className="meet-label">转写正文</span>
        <textarea
          className="meet-textarea"
          placeholder="输入该时间段的发言内容…"
          value={draft.text}
          onChange={(e) =>
            onChange({
              ...draft,
              text: e.target.value,
              validationError: null,
            })
          }
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              onCancel();
            }
          }}
        />
      </label>

      {draft.validationError ? (
        <div className="meet-inline-error" role="alert">
          {draft.validationError}
        </div>
      ) : null}

      <div className="meet-segment-add-footer">
        <button
          type="button"
          className="meet-btn-secondary"
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="button"
          className="meet-btn-primary"
          disabled={busy || !draft.text.trim()}
          onClick={() => void onConfirm()}
        >
          <Plus size={13} strokeWidth={2} />
          <span>保存分段</span>
        </button>
      </div>
    </div>
  );
}
