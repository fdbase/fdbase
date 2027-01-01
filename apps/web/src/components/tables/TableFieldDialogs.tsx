import type { FormEvent } from 'react';
import { X } from 'lucide-react';
import type { FieldType } from '../../api/types';
import {
  FIELD_TYPE_OPTIONS,
  getStrongFieldLabel,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import type { TablesModalState } from '../../hooks/useTables';
import { guardFormImeEnter } from '../../lib/ime';
import { Dialog, Select } from '../../primitives';

export interface TableFieldDialogsProps {
  modal: TablesModalState;
  onCloseModal: () => void;
  onUpdateFieldDialog: (
    patch: Partial<{
      name: string;
      fieldType: FieldType;
      choices: string;
      required: boolean;
    }>,
  ) => void;
  onSaveFieldSubmit: (e: FormEvent<HTMLFormElement>) => void;
  fieldComposingRef: { current: boolean };
  onDeleteFieldConfirm: () => void;
}

export function TableFieldDialogs({
  modal,
  onCloseModal,
  onUpdateFieldDialog,
  onSaveFieldSubmit,
  fieldComposingRef,
  onDeleteFieldConfirm,
}: TableFieldDialogsProps) {
  const editingFieldStrongType =
    modal.kind === 'field' && modal.mode.kind === 'edit'
      ? resolveStrongFieldType(modal.mode.field)
      : null;
  const isExtendedStrongField =
    editingFieldStrongType === 'date_range' ||
    editingFieldStrongType === 'member' ||
    editingFieldStrongType === 'relation' ||
    editingFieldStrongType === 'rollup' ||
    editingFieldStrongType === 'formula';

  return (
    <>
      <Dialog.Root
        open={modal.kind === 'field'}
        onOpenChange={(open) => {
          if (!open) onCloseModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                {modal.kind === 'field' && modal.mode.kind === 'edit'
                  ? '编辑字段'
                  : '添加字段'}
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'field' ? (
              <form onSubmit={onSaveFieldSubmit} onKeyDown={guardFormImeEnter}>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <label htmlFor="tbl-field-name" className="roster-dialog-label">
                      字段名称
                    </label>
                    <input
                      id="tbl-field-name"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.name}
                      placeholder="例如：负责人、金额、状态"
                      onChange={(e) => onUpdateFieldDialog({ name: e.target.value })}
                      onCompositionStart={() => {
                        fieldComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        fieldComposingRef.current = false;
                      }}
                      disabled={modal.phase === 'submitting'}
                      autoFocus
                      required
                    />
                  </div>

                  {isExtendedStrongField && editingFieldStrongType ? (
                    <p className="tables-dialog-hint">
                      高级语义字段类型：{getStrongFieldLabel(editingFieldStrongType)}
                      。保存时将完整保留现有语义配置与公式/关联元数据。
                    </p>
                  ) : (
                    <div className="roster-dialog-field">
                      <label htmlFor="tbl-field-type" className="roster-dialog-label">
                        字段类型
                      </label>
                      <Select
                        id="tbl-field-type"
                        ariaLabel="字段类型"
                        value={modal.fieldType}
                        onChange={(nextType) =>
                          onUpdateFieldDialog({ fieldType: nextType as FieldType })
                        }
                        options={FIELD_TYPE_OPTIONS.map((opt) => ({
                          value: opt.value,
                          label: opt.label,
                        }))}
                        disabled={modal.phase === 'submitting'}
                      />
                    </div>
                  )}

                  {!isExtendedStrongField &&
                  (modal.fieldType === 'select' ||
                    modal.fieldType === 'multi_select') ? (
                    <div className="roster-dialog-field">
                      <label htmlFor="tbl-field-choices" className="roster-dialog-label">
                        选项列表（逗号分隔）
                      </label>
                      <input
                        id="tbl-field-choices"
                        type="text"
                        className="roster-dialog-input"
                        value={modal.choices}
                        placeholder="例如：待办, 进行中, 已完成"
                        onChange={(e) =>
                          onUpdateFieldDialog({ choices: e.target.value })
                        }
                        onCompositionStart={() => {
                          fieldComposingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          fieldComposingRef.current = false;
                        }}
                        disabled={modal.phase === 'submitting'}
                      />
                    </div>
                  ) : null}

                  <label className="tables-dialog-checkbox-row">
                    <input
                      type="checkbox"
                      checked={modal.required}
                      onChange={(e) =>
                        onUpdateFieldDialog({ required: e.target.checked })
                      }
                      disabled={modal.phase === 'submitting'}
                    />
                    <span>设为必填字段</span>
                  </label>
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
                    disabled={modal.phase === 'submitting' || !modal.name.trim()}
                  >
                    {modal.phase === 'submitting' ? '保存中…' : '保存'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={modal.kind === 'delete_field'}
        onOpenChange={(open) => {
          if (!open) onCloseModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                删除字段
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'delete_field' ? (
              <>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}
                  <Dialog.Description className="roster-dialog-desc">
                    确定删除字段「{modal.target.name}
                    」吗？删除后该列将不再显示且操作无法撤销。
                  </Dialog.Description>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="button"
                    className="roster-dialog-btn is-danger"
                    onClick={onDeleteFieldConfirm}
                    disabled={modal.phase === 'submitting'}
                  >
                    {modal.phase === 'submitting' ? '删除中…' : '确认删除'}
                  </button>
                </div>
              </>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
