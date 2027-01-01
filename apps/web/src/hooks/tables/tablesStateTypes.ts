import type {
  FieldId,
  RecordId,
  SpaceId,
  SpaceSummary,
  StrongFieldType,
  TableFieldView,
  TableId,
  TableRecordView,
  TableSummary,
} from '../../api/types';
import type {
  FieldOptionsDraftPatch,
  StarterPresetKey,
  UiFilterGroup,
} from './tableContract';

export type TablesAsyncPhase = 'idle' | 'loading';
export type TablesExportPhase = 'idle' | 'exporting_csv' | 'exporting_obsidian';
export type RowViewMode = 'peek' | 'modal';

export interface CanvasNotice {
  kind: 'info' | 'error';
  message: string;
}

export type TablesPopoverState =
  | { kind: 'none' }
  | { kind: 'roster_menu'; tableId: TableId }
  | { kind: 'header_menu'; fieldId: FieldId }
  | { kind: 'multi_select'; cellKey: string }
  | { kind: 'more_actions' }
  | { kind: 'views_menu' }
  | { kind: 'columns_visibility' };

export type TablesModalState =
  | { kind: 'none' }
  | {
      kind: 'create_table';
      spaceId: SpaceId;
      name: string;
      desc: string;
      preset: StarterPresetKey;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'rename_table';
      target: TableSummary;
      name: string;
      desc: string;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'delete_table';
      target: TableSummary;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'field';
      mode: { kind: 'create' } | { kind: 'edit'; field: TableFieldView };
      name: string;
      strongType: StrongFieldType;
      optionsPatch: FieldOptionsDraftPatch;
      required: boolean;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'delete_field';
      target: TableFieldView;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'create_record';
      draft: Record<string, unknown>;
      parentRecordId?: string | null;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'import';
      text: string;
      phase: 'idle' | 'submitting';
      error: string | null;
    }
  | {
      kind: 'detail_sheet';
      record: TableRecordView;
      draft: Record<string, unknown>;
      bodyMarkdown: string;
      phase: 'idle' | 'saving' | 'deleting';
      error: string | null;
    };

export interface RosterSearchState {
  mode: 'closed' | 'open';
  input: string;
  effective: string;
}

export interface TableQueryState {
  queryInput: string;
  effectiveQuery: string;
  sortField: string;
  sortDir: 'asc' | 'desc';
  filterGroup: UiFilterGroup;
  pageOffset: number;
}

export interface EditingCellState {
  recordId: RecordId;
  fieldKey: string;
  value: string;
}

export interface UseTablesOptions {
  spaces: SpaceSummary[];
  selectedTableId: TableId | null;
  onSelectTable: (id: TableId | null) => void;
  initialRecordId?: RecordId | null;
  onConsumeInitialRecordId?: () => void;
}
