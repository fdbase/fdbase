import type { FormEvent } from 'react';
import { X } from 'lucide-react';
import type { SpaceId, SpaceSummary } from '../../api/types';
import {
  STARTER_PRESETS,
  isImeEvent,
  type StarterPreset,
} from '../../hooks/tables/tableContract';
import type { TablesModalState } from '../../hooks/useTables';
import { guardFormImeEnter } from '../../lib/ime';
import { Dialog, Select } from '../../primitives';

export interface TableMetaDialogsProps {
  modal: TablesModalState;
  spaces: SpaceSummary[];
  effectiveSpaceId: SpaceId;
  onCloseModal: () => void;
  onSelectPreset: (preset: StarterPreset) => void;
  onUpdateCreateTableField: (
    field: 'spaceId' | 'name' | 'desc',
    value: string,
  ) => void;
  onCreateTableSubmit: (e: FormEvent<HTMLFormElement>) => void;
  createTableComposingRef: { current: boolean };
  onUpdateRenameTableField: (field: 'name' | 'desc', value: string) => void;
  onRenameTableSubmit: (e: FormEvent<HTMLFormElement>) => void;
  renameTableComposingRef: { current: boolean };
  onDeleteTableConfirm: () => void;
}

export function TableMetaDialogs({
  modal,
  spaces,
  effectiveSpaceId,
  onCloseModal,
  onSelectPreset,
  onUpdateCreateTableField,
  onCreateTableSubmit,
  createTableComposingRef,
  onUpdateRenameTableField,
  onRenameTableSubmit,
  renameTableComposingRef,
  onDeleteTableConfirm,
}: TableMetaDialogsProps) {
  return (
    <>
      <Dialog.Root
        open={modal.kind === 'create_table'}
        onOpenChange={(open) => {
          if (!open) onCloseModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                新建数据表
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'create_table' ? (
              <form onSubmit={onCreateTableSubmit} onKeyDown={guardFormImeEnter}>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <span className="roster-dialog-label">快速模板</span>
                    <div className="tables-preset-grid">
                      {STARTER_PRESETS.map((preset) => (
                        <button
                          key={preset.key}
                          type="button"
                          className={`tables-preset-card${modal.preset === preset.key ? ' is-selected' : ''}`}
                          onClick={() => onSelectPreset(preset)}
                        >
                          <span className="tables-preset-title">{preset.label}</span>
                          <span className="tables-preset-desc">{preset.desc}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  {spaces.length > 0 ? (
                    <div className="roster-dialog-field">
                      <label htmlFor="tbl-create-space" className="roster-dialog-label">
                        所属空间
                      </label>
                      <Select
                        id="tbl-create-space"
                        ariaLabel="所属空间"
                        value={modal.spaceId || effectiveSpaceId}
                        onChange={(nextSpaceId) =>
                          onUpdateCreateTableField('spaceId', nextSpaceId)
                        }
                        options={spaces.map((s) => ({ value: s.id, label: s.name }))}
                        disabled={modal.phase === 'submitting'}
                      />
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <label htmlFor="tbl-create-name" className="roster-dialog-label">
                      数据表名称
                    </label>
                    <input
                      id="tbl-create-name"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.name}
                      placeholder="例如：Q1 销售线索、需求排期表"
                      onChange={(e) => onUpdateCreateTableField('name', e.target.value)}
                      onCompositionStart={() => {
                        createTableComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        createTableComposingRef.current = false;
                      }}
                      onKeyDown={(e) => {
                        if (isImeEvent(e, createTableComposingRef)) e.stopPropagation();
                      }}
                      disabled={modal.phase === 'submitting'}
                      autoFocus
                      required
                    />
                  </div>

                  <div className="roster-dialog-field">
                    <label htmlFor="tbl-create-desc" className="roster-dialog-label">
                      描述（可选）
                    </label>
                    <input
                      id="tbl-create-desc"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.desc}
                      placeholder="简短说明表用途"
                      onChange={(e) => onUpdateCreateTableField('desc', e.target.value)}
                      onCompositionStart={() => {
                        createTableComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        createTableComposingRef.current = false;
                      }}
                      disabled={modal.phase === 'submitting'}
                    />
                  </div>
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
                    {modal.phase === 'submitting' ? '创建中…' : '创建数据表'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={modal.kind === 'rename_table'}
        onOpenChange={(open) => {
          if (!open) onCloseModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                编辑数据表信息
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'rename_table' ? (
              <form onSubmit={onRenameTableSubmit} onKeyDown={guardFormImeEnter}>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <label htmlFor="tbl-rename-name" className="roster-dialog-label">
                      名称
                    </label>
                    <input
                      id="tbl-rename-name"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.name}
                      onChange={(e) => onUpdateRenameTableField('name', e.target.value)}
                      onCompositionStart={() => {
                        renameTableComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        renameTableComposingRef.current = false;
                      }}
                      disabled={modal.phase === 'submitting'}
                      autoFocus
                      required
                    />
                  </div>

                  <div className="roster-dialog-field">
                    <label htmlFor="tbl-rename-desc" className="roster-dialog-label">
                      描述
                    </label>
                    <input
                      id="tbl-rename-desc"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.desc}
                      onChange={(e) => onUpdateRenameTableField('desc', e.target.value)}
                      onCompositionStart={() => {
                        renameTableComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        renameTableComposingRef.current = false;
                      }}
                      disabled={modal.phase === 'submitting'}
                    />
                  </div>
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
        open={modal.kind === 'delete_table'}
        onOpenChange={(open) => {
          if (!open) onCloseModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                删除数据表
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'delete_table' ? (
              <>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}
                  <Dialog.Description className="roster-dialog-desc">
                    确定删除数据表「{modal.target.name}
                    」吗？该表中的所有字段与记录将被永久删除且无法恢复。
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
                    onClick={onDeleteTableConfirm}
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
