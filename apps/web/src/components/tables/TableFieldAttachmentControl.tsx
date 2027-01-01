import { useRef, useState } from 'react';
import { Loader2, Paperclip, Upload, X } from 'lucide-react';
import { humanizeApiError } from '../../api/client';
import { uploadKbFile } from '../../api/endpoints';
import type { AttachmentItem, SpaceId } from '../../api/types';
import {
  isImageAttachment,
  parseAttachmentList,
} from '../../hooks/tables/tableContract';

export interface TableFieldAttachmentControlProps {
  value: unknown;
  disabled: boolean;
  spaceId?: SpaceId;
  onChange: (nextVal: unknown) => void;
}

export function TableFieldAttachmentControl({
  value,
  disabled,
  spaceId,
  onChange,
}: TableFieldAttachmentControlProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [phase, setPhase] = useState<'idle' | 'uploading'>('idle');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const items = parseAttachmentList(value);

  const handleFileSelect = async (file: File | null) => {
    if (!file || !spaceId) return;
    setPhase('uploading');
    setUploadError(null);
    try {
      const doc = await uploadKbFile(spaceId, file);
      const nextItem: AttachmentItem = {
        file_id: doc.id,
        name: doc.title || file.name,
        url: `/api/v1/kb/documents/${encodeURIComponent(doc.id)}/download`,
        mime_type: file.type || null,
        size: file.size,
      };
      onChange([...items, nextItem]);
    } catch (err) {
      setUploadError(humanizeApiError(err));
    } finally {
      setPhase('idle');
    }
  };

  return (
    <div className="tfc-attachment-wrap">
      {items.length > 0 ? (
        <div className="tfc-attachment-list">
          {items.map((item, idx) => (
            <div key={`${item.url}-${idx}`} className="tfc-attachment-chip">
              {isImageAttachment(item) ? (
                <img
                  src={item.url}
                  alt={item.name}
                  className="tfc-attachment-thumb"
                  loading="lazy"
                />
              ) : (
                <Paperclip size={12} strokeWidth={1.75} aria-hidden="true" />
              )}
              <a
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                className="tfc-attachment-name"
                title={item.name}
              >
                {item.name}
              </a>
              {!disabled ? (
                <button
                  type="button"
                  className="tfc-attachment-remove"
                  aria-label={`移除 ${item.name}`}
                  onClick={() => onChange(items.filter((_, i) => i !== idx))}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {spaceId ? (
        <div className="tfc-attachment-actions">
          <input
            ref={fileInputRef}
            type="file"
            className="tfc-sr-file-input"
            onChange={(e) => {
              const file = e.target.files?.[0] ?? null;
              e.target.value = '';
              void handleFileSelect(file);
            }}
          />
          <button
            type="button"
            className="tables-btn-secondary"
            disabled={disabled || phase === 'uploading'}
            onClick={() => fileInputRef.current?.click()}
          >
            {phase === 'uploading' ? (
              <Loader2 size={12} strokeWidth={1.8} className="tfc-spin" />
            ) : (
              <Upload size={12} strokeWidth={1.8} />
            )}
            <span>{phase === 'uploading' ? '上传中…' : '上传附件'}</span>
          </button>
        </div>
      ) : null}
      {uploadError ? (
        <span className="tfc-inline-err" role="alert">
          {uploadError}
        </span>
      ) : null}
    </div>
  );
}
