import type { FormEvent } from 'react';
import { X } from 'lucide-react';
import type { SpaceId, SpaceMemberSummary, TableFieldView } from '../../api/types';
import {
  MAX_BULK_IMPORT_ROWS,
  isComputedField,
} from '../../hooks/tables/tableContract';
import type { TablesModalState } from '../../hooks/useTables';
import { guardFormImeEnter } from '../../lib/ime';
import { Dialog } from '../../primitives';
import { StrongFieldIcon, TableFieldControl } from './TableFieldWidgets';

export interface TableRecordDialogsProps {
  modal: TablesModalState;
  spaceId: SpaceId;
  orderedFields: TableFieldView[];
  spaceMembers: SpaceMemberSummary[];
  memberNameMap: ReadonlyMap<string, string>;
  onCloseModal: () => void;
  onUpdateCreateRecordDraft: (fieldKey: string, nextVal: unknown) => void;
  onCreateRecordSubmit: (e: FormEvent<HTMLFormElement>) => void;
  createRecordComposingRef: { current: boolean };
  onUpdateImportText: (text: string) => void;
  onImportSubmit: (e: FormEvent<HTMLFormElement>) => void;
  importComposingRef: { current: boolean };
}

export function TableRecordDialogs({
  modal,
  spaceId,
  orderedFields,
  spaceMembers,
  memberNameMap,
  onCloseModal,
  onUpdateCreateRecordDraft,
  onCreateRecordSubmit,
  createRecordComposingRef,
  onUpdateImportText,
  onImportSubmit,
  importComposingRef,
}: TableRecordDialogsProps) {
  const writableFields = orderedFields.filter((f) => !isComputedField(f));

  return (
    <>
      <Dialog.Root
        open={modal.kind === 'create_record'}
        onOpenChange={(open) => {
          if (!open) onCloseModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                {modal.kind === 'create_record' && modal.parentRecordId
                  ? '添加子记录'
                  : '新增记录'}
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'create_record' ? (
              <form onSubmit={onCreateRecordSubmit} onKeyDown={guardFormImeEnter}>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  {writableFields.map((field) => (
                    <div key={field.id} className="tables-dialog-field-group">
                      <span className="tables-dialog-field-label">
                        <StrongFieldIcon field={field} />
                        <span>{field.name}</span>
                        {field.required ? (
                          <span className="tables-th-required">*</span>
                        ) : null}
                      </span>
                      <TableFieldControl
                        field={field}
                        value={modal.draft[field.key]}
                        onChange={(nextVal) =>
                          onUpdateCreateRecordDraft(field.key, nextVal)
                        }
                        composingRef={createRecordComposingRef}
                        disabled={modal.phase === 'submitting'}
                        variant="dialog"
                        spaceId={spaceId}
                        spaceMembers={spaceMembers}
                        memberNameMap={memberNameMap}
                      />
                    </div>
                  ))}
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={modal.phase === 'submitting'}
                  >
                    {modal.phase === 'submitting' ? '创建中…' : '添加记录'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={modal.kind === 'import'}
        onOpenChange={(open) => {
          if (!open) onCloseModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                批量导入记录
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'import' ? (
              <form onSubmit={onImportSubmit} onKeyDown={guardFormImeEnter}>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <p className="tables-dialog-hint">
                    支持 JSON 对象数组或 RFC 4180 CSV（支持引号内换行与转义，单次最多{' '}
                    {MAX_BULK_IMPORT_ROWS} 行）。
                  </p>

                  <textarea
                    className="tables-dialog-textarea"
                    value={modal.text}
                    placeholder={`示例 CSV：\n${writableFields.map((f) => f.name).join(',')}\n...`}
                    onChange={(e) => onUpdateImportText(e.target.value)}
                    onCompositionStart={() => {
                      importComposingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      importComposingRef.current = false;
                    }}
                    disabled={modal.phase === 'submitting'}
                    autoFocus
                  />
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={modal.phase === 'submitting' || !modal.text.trim()}
                  >
                    {modal.phase === 'submitting' ? '导入中…' : '开始导入'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
