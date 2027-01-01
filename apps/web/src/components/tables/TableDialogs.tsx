import type { FormEvent } from 'react';
import type {
  SpaceId,
  SpaceMemberSummary,
  SpaceSummary,
  StrongFieldType,
  TableFieldView,
  TableSummary,
} from '../../api/types';
import type {
  FieldOptionsDraftPatch,
  StarterPreset,
} from '../../hooks/tables/tableContract';
import type { TablesModalState } from '../../hooks/useTables';
import { TableFieldDialogs } from './TableFieldDialogs';
import { TableMetaDialogs } from './TableMetaDialogs';
import { TableRecordDialogs } from './TableRecordDialogs';

export interface TableDialogsProps {
  modal: TablesModalState;
  spaces: SpaceSummary[];
  effectiveSpaceId: SpaceId;
  tables: TableSummary[];
  orderedFields: TableFieldView[];
  spaceMembers: SpaceMemberSummary[];
  memberNameMap: ReadonlyMap<string, string>;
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
  onUpdateCreateRecordDraft: (fieldKey: string, nextVal: unknown) => void;
  onCreateRecordSubmit: (e: FormEvent<HTMLFormElement>) => void;
  createRecordComposingRef: { current: boolean };
  onUpdateImportText: (text: string) => void;
  onImportSubmit: (e: FormEvent<HTMLFormElement>) => void;
  importComposingRef: { current: boolean };
}

export function TableDialogs(props: TableDialogsProps) {
  return (
    <>
      <TableMetaDialogs
        modal={props.modal}
        spaces={props.spaces}
        effectiveSpaceId={props.effectiveSpaceId}
        onCloseModal={props.onCloseModal}
        onSelectPreset={props.onSelectPreset}
        onUpdateCreateTableField={props.onUpdateCreateTableField}
        onCreateTableSubmit={props.onCreateTableSubmit}
        createTableComposingRef={props.createTableComposingRef}
        onUpdateRenameTableField={props.onUpdateRenameTableField}
        onRenameTableSubmit={props.onRenameTableSubmit}
        renameTableComposingRef={props.renameTableComposingRef}
        onDeleteTableConfirm={props.onDeleteTableConfirm}
      />
      <TableFieldDialogs
        modal={props.modal}
        orderedFields={props.orderedFields}
        tables={props.tables}
        onCloseModal={props.onCloseModal}
        onUpdateFieldDialog={props.onUpdateFieldDialog}
        onSaveFieldSubmit={props.onSaveFieldSubmit}
        fieldComposingRef={props.fieldComposingRef}
        onDeleteFieldConfirm={props.onDeleteFieldConfirm}
      />
      <TableRecordDialogs
        modal={props.modal}
        spaceId={props.effectiveSpaceId}
        orderedFields={props.orderedFields}
        spaceMembers={props.spaceMembers}
        memberNameMap={props.memberNameMap}
        onCloseModal={props.onCloseModal}
        onUpdateCreateRecordDraft={props.onUpdateCreateRecordDraft}
        onCreateRecordSubmit={props.onCreateRecordSubmit}
        createRecordComposingRef={props.createRecordComposingRef}
        onUpdateImportText={props.onUpdateImportText}
        onImportSubmit={props.onImportSubmit}
        importComposingRef={props.importComposingRef}
      />
    </>
  );
}
