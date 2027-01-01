import { useMemo, type FormEvent } from 'react';
import { X } from 'lucide-react';
import type {
  StrongFieldType,
  TableFieldView,
  TableSummary,
} from '../../api/types';
import {
  FIELD_TYPE_GROUP_LABELS,
  FIELD_TYPE_OPTIONS,
  READ_ONLY_STRONG_TYPES,
  toBaseFieldType,
  type FieldOptionsDraftPatch,
  type FieldTypeGroupKey,
} from '../../hooks/tables/tableContract';
import type { TablesModalState } from '../../hooks/useTables';
import { guardFormImeEnter } from '../../lib/ime';
import { Dialog } from '../../primitives';
import { StrongFieldIcon } from './TableFieldWidgets';
import { TableFieldTypeOptions } from './TableFieldTypeOptions';

export interface TableFieldDialogsProps {
  modal: TablesModalState;
  orderedFields: readonly TableFieldView[];
  tables: readonly TableSummary[];
  onCloseModal: () => void;
  onUpdateFieldDialog: (
    patch: Partial<{
      name: string;
      strongType: StrongFieldType;
      optionsPatch: FieldOptionsDraftPatch;
      required: boolean;
    }>,
  ) => void;
  onSaveFieldSubmit: (e: FormEvent<HTMLFormElement>) => void;
  fieldComposingRef: { current: boolean };
  onDeleteFieldConfirm: () => void;
}

const GROUP_ORDER: FieldTypeGroupKey[] = [
  'basic',
  'numeric',
  'choice',
  'people_rel',
  'advanced',
  'system',
];

export function TableFieldDialogs({
  modal,
  orderedFields,
  tables,
  onCloseModal,
  onUpdateFieldDialog,
  onSaveFieldSubmit,
  fieldComposingRef,
  onDeleteFieldConfirm,
}: TableFieldDialogsProps) {
  const groupedTypes = useMemo(() => {
    return GROUP_ORDER.map((group) => ({
      group,
      label: FIELD_TYPE_GROUP_LABELS[group],
      items: FIELD_TYPE_OPTIONS.filter((opt) => opt.group === group),
    }));
  }, []);

  const isReadOnlySelected =
    modal.kind === 'field' && READ_ONLY_STRONG_TYPES.has(modal.strongType);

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
          <Dialog.Popup className="roster-dialog-popup tfc-field-dialog-popup">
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
                <div className="roster-dialog-body tfc-field-dialog-body">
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
                      placeholder="例如：负责人、金额、阶段、进度、AI 摘要"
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

                  <div className="roster-dialog-field">
                    <span className="roster-dialog-label">
                      字段类型（31 种强类型）
                    </span>
                    <div
                      className="tfc-type-picker"
                      role="radiogroup"
                      aria-label="选择字段类型"
                    >
                      {groupedTypes.map((grp) => (
                        <div key={grp.group} className="tfc-type-group">
                          <span className="tfc-type-group-title">{grp.label}</span>
                          <div className="tfc-type-grid">
                            {grp.items.map((opt) => {
                              const active = modal.strongType === opt.value;
                              return (
                                <button
                                  key={opt.value}
                                  type="button"
                                  role="radio"
                                  aria-checked={active}
                                  disabled={modal.phase === 'submitting'}
                                  className={`tfc-type-item${active ? ' is-active' : ''}`}
                                  onClick={() =>
                                    onUpdateFieldDialog({ strongType: opt.value })
                                  }
                                >
                                  <StrongFieldIcon
                                    field={{
                                      field_type: toBaseFieldType(opt.value),
                                      options_json: { semantic_type: opt.value },
                                    }}
                                    size={12}
                                  />
                                  <span>{opt.label}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  <TableFieldTypeOptions
                    strongType={modal.strongType}
                    optionsPatch={modal.optionsPatch}
                    existingFields={orderedFields}
                    tables={tables}
                    disabled={modal.phase === 'submitting'}
                    composingRef={fieldComposingRef}
                    onChangePatch={(optionsPatch) =>
                      onUpdateFieldDialog({ optionsPatch })
                    }
                  />

                  {!isReadOnlySelected ? (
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
                  ) : (
                    <p className="tables-dialog-hint">
                      该字段由系统计算或触发动作，无需手动填写。
                    </p>
                  )}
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
