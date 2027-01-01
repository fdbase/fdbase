import type { KeyboardEvent } from 'react';
import { ExternalLink, Link2, Plus, X } from 'lucide-react';
import { isImeComposingKeyEvent } from '../../lib/ime';

export interface CalendarEventAttachmentsProps {
  attendees: readonly string[];
  attendeeInput: string;
  linkedUris: readonly string[];
  uriInput: string;
  onAttendeeInputChange: (value: string) => void;
  onCommitAttendee: () => void;
  onRemoveAttendee: (person: string) => void;
  onUriInputChange: (value: string) => void;
  onCommitUri: () => void;
  onRemoveUri: (uri: string) => void;
  onOpenLinkedUri: (uri: string) => void;
}

export function CalendarEventAttachments({
  attendees,
  attendeeInput,
  linkedUris,
  uriInput,
  onAttendeeInputChange,
  onCommitAttendee,
  onRemoveAttendee,
  onUriInputChange,
  onCommitUri,
  onRemoveUri,
  onOpenLinkedUri,
}: CalendarEventAttachmentsProps) {
  const handleAttendeeKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
      event.preventDefault();
      onCommitAttendee();
    }
  };

  const handleUriKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      onCommitUri();
    }
  };

  return (
    <>
      <div className="cal-field">
        <span className="cal-label">参与者</span>
        {attendees.length > 0 ? (
          <div className="cal-chip-list">
            {attendees.map((person) => (
              <span key={person} className="cal-chip">
                <span className="cal-chip-text">{person}</span>
                <button
                  type="button"
                  className="cal-chip-remove"
                  aria-label={`移除参与者 ${person}`}
                  onClick={() => onRemoveAttendee(person)}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <div className="cal-inline-add-row">
          <input
            type="text"
            className="cal-input"
            placeholder="输入姓名或邮箱，回车或逗号添加"
            value={attendeeInput}
            onChange={(e) => onAttendeeInputChange(e.target.value)}
            onKeyDown={handleAttendeeKeyDown}
            onBlur={onCommitAttendee}
          />
          <button
            type="button"
            className="cal-btn-secondary"
            onClick={onCommitAttendee}
            disabled={!attendeeInput.trim()}
          >
            <Plus size={13} strokeWidth={2} />
            <span>添加</span>
          </button>
        </div>
      </div>

      <div className="cal-field">
        <span className="cal-label">关联资源（fdb:// 或 https://）</span>
        {linkedUris.length > 0 ? (
          <div className="cal-uri-list">
            {linkedUris.map((uri) => (
              <div key={uri} className="cal-uri-row">
                <button
                  type="button"
                  className="cal-uri-jump"
                  onClick={() => onOpenLinkedUri(uri)}
                  title={`打开 ${uri}`}
                >
                  {uri.startsWith('fdb://') ? (
                    <Link2 size={12} strokeWidth={1.75} />
                  ) : (
                    <ExternalLink size={12} strokeWidth={1.75} />
                  )}
                  <span className="cal-uri-text">{uri}</span>
                </button>
                <button
                  type="button"
                  className="cal-chip-remove"
                  aria-label={`移除链接 ${uri}`}
                  onClick={() => onRemoveUri(uri)}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <div className="cal-inline-add-row">
          <input
            type="text"
            className="cal-input"
            placeholder="例如：fdb://default/kb/doc-1 或 https://..."
            value={uriInput}
            onChange={(e) => onUriInputChange(e.target.value)}
            onKeyDown={handleUriKeyDown}
          />
          <button
            type="button"
            className="cal-btn-secondary"
            onClick={onCommitUri}
            disabled={!uriInput.trim()}
          >
            <Plus size={13} strokeWidth={2} />
            <span>添加</span>
          </button>
        </div>
      </div>
    </>
  );
}
