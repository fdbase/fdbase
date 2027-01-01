import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  ApiRequestError,
  exportTableObsidianMarkdown,
  humanizeApiError,
} from '../api/client';
import {
  createTable,
  createTableField,
  createTableRecord,
  deleteTable,
  deleteTableField,
  deleteTableRecord,
  exportTableCsv,
  getTable,
  importTableRecords,
  listTables,
  queryTableRecords,
  updateTable,
  updateTableField,
  updateTableRecord,
} from '../api/endpoints';
import type {
  CreateFieldRequest,
  FieldId,
  FieldType,
  RecordId,
  RecordMarkdownProjection,
  SpaceId,
  SpaceSummary,
  TableDetail,
  TableFieldView,
  TableId,
  TableObsidianExportResponse,
  TableRecordView,
  TableSummary,
  TableViewKind,
} from '../api/types';
import { useAppRealtime } from '../state/app-store';

/* ==========================================================================
   Constants & Starter Presets
   ========================================================================== */

export const PAGE_SIZE = 50;
const MIN_COL_WIDTH = 80;
const MAX_COL_WIDTH = 640;

export const FIELD_TYPE_OPTIONS: Array<{ value: FieldType; label: string }> = [
  { value: 'text', label: '文本' },
  { value: 'number', label: '数字' },
  { value: 'boolean', label: '勾选框' },
  { value: 'date', label: '日期' },
  { value: 'select', label: '单选' },
  { value: 'multi_select', label: '多选' },
  { value: 'url', label: '链接 URL' },
  { value: 'email', label: '邮箱' },
];

export type StarterPresetKey = 'blank' | 'crm' | 'tasks';

export interface StarterPreset {
  key: StarterPresetKey;
  label: string;
  desc: string;
  defaultName: string;
  fields?: CreateFieldRequest[];
}

export const STARTER_PRESETS: StarterPreset[] = [
  {
    key: 'blank',
    label: '空白表',
    desc: '从默认标题列开始自由配置',
    defaultName: '新建数据表',
  },
  {
    key: 'crm',
    label: '客户跟进 CRM',
    desc: '客户、阶段、预算、联系人与下次跟进',
    defaultName: '客户跟进表',
    fields: [
      {
        key: 'customer',
        name: '客户名称',
        field_type: 'text',
        required: true,
        width_px: 200,
      },
      {
        key: 'stage',
        name: '跟进阶段',
        field_type: 'select',
        options_json: {
          choices: ['线索', '接洽中', '方案报价', '已成交', '已流失'],
        },
        width_px: 140,
      },
      { key: 'budget', name: '预计金额', field_type: 'number', width_px: 130 },
      {
        key: 'contact_email',
        name: '联系邮箱',
        field_type: 'email',
        width_px: 200,
      },
      {
        key: 'next_followup',
        name: '下次跟进',
        field_type: 'date',
        width_px: 140,
      },
      {
        key: 'key_account',
        name: '重点客户',
        field_type: 'boolean',
        width_px: 100,
      },
    ],
  },
  {
    key: 'tasks',
    label: '项目任务表',
    desc: '任务、状态、优先级、工时与截止日期',
    defaultName: '项目任务看板',
    fields: [
      {
        key: 'title',
        name: '任务名称',
        field_type: 'text',
        required: true,
        width_px: 220,
      },
      {
        key: 'status',
        name: '状态',
        field_type: 'select',
        options_json: { choices: ['待办', '进行中', '待验收', '已完成'] },
        width_px: 130,
      },
      {
        key: 'tags',
        name: '标签',
        field_type: 'multi_select',
        options_json: { choices: ['P0', 'P1', '前端', '后端', '设计'] },
        width_px: 180,
      },
      { key: 'hours', name: '预估工时', field_type: 'number', width_px: 110 },
      { key: 'due_date', name: '截止日期', field_type: 'date', width_px: 140 },
      { key: 'done', name: '已归档', field_type: 'boolean', width_px: 96 },
    ],
  },
];

/* ==========================================================================
   Discriminated Union State Types
   ========================================================================== */

export type TablesAsyncPhase = 'idle' | 'loading';

export type TablesExportPhase = 'idle' | 'exporting_csv' | 'exporting_obsidian';

function formatYamlValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((v) => JSON.stringify(String(v)));
    return `[${items.join(', ')}]`;
  }
  return JSON.stringify(String(value));
}

export function buildRecordMarkdownProjection(
  table: TableSummary,
  fields: TableFieldView[],
  record: TableRecordView,
): RecordMarkdownProjection {
  const lines: string[] = [
    '---',
    `fdb_uri: ${JSON.stringify(`fdb://space/${table.space_id}/table/${table.id}/record/${record.id}`)}`,
    `table: ${JSON.stringify(table.slug || table.name)}`,
    `record_id: ${JSON.stringify(record.id)}`,
    `updated_at: ${JSON.stringify(record.updated_at)}`,
  ];
  for (const field of fields) {
    const val = record.data[field.key];
    if (val !== undefined && val !== null && val !== '') {
      lines.push(`${field.key}: ${formatYamlValue(val)}`);
    }
  }
  lines.push('---', '');
  const body = (record.body_markdown ?? '').trim();
  if (body) {
    lines.push(body, '');
  }
  const slugPrefix = (table.slug || 'record').replace(/[^a-zA-Z0-9_-]/g, '-');
  return {
    record_id: record.id,
    filename: `${slugPrefix}-${record.id.slice(0, 8)}.md`,
    source_uri: `fdb://space/${table.space_id}/table/${table.id}/record/${record.id}`,
    markdown: lines.join('\n'),
  };
}

export type TablesPopoverState =
  | { kind: 'none' }
  | { kind: 'roster_menu'; tableId: TableId }
  | { kind: 'header_menu'; fieldId: FieldId }
  | { kind: 'filter'; draftField: string; draftValue: string }
  | { kind: 'multi_select'; cellKey: string };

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
      fieldType: FieldType;
      choices: string;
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

interface RosterSearchState {
  mode: 'closed' | 'open';
  input: string;
  effective: string;
}

interface TableQueryState {
  queryInput: string;
  effectiveQuery: string;
  sortField: string;
  sortDir: 'asc' | 'desc';
  filterField: string;
  filterValue: string;
  pageOffset: number;
}

interface EditingCellState {
  recordId: RecordId;
  fieldKey: string;
  value: string;
}

/* ==========================================================================
   Pure Helpers
   ========================================================================== */

export function getFieldChoices(field: TableFieldView): string[] {
  const raw = field.options_json?.choices;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
}

export function parseChoicesInput(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter((s, idx, arr) => s.length > 0 && arr.indexOf(s) === idx);
}

function coerceValueForField(field: TableFieldView, raw: unknown): unknown {
  if (raw === undefined || raw === null) return null;
  if (field.field_type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    const s = String(raw).trim().toLowerCase();
    if (!s) return false;
    return s === 'true' || s === '1' || s === 'yes' || s === '是';
  }
  if (field.field_type === 'number') {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    const s = String(raw).trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  if (field.field_type === 'multi_select') {
    if (Array.isArray(raw)) {
      return raw.map((v) => String(v).trim()).filter(Boolean);
    }
    const s = String(raw).trim();
    if (!s) return [];
    return s
      .split(/[,，;|]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  const str = String(raw).trim();
  return str.length > 0 ? str : null;
}

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parseImportText(
  rawText: string,
  fields: TableFieldView[],
): Record<string, unknown>[] {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('请输入要导入的 JSON 数组或 CSV 数据。');
  }

  const fieldByKey = new Map<string, TableFieldView>();
  const fieldByName = new Map<string, TableFieldView>();
  for (const f of fields) {
    fieldByKey.set(f.key.toLowerCase(), f);
    fieldByName.set(f.name.trim().toLowerCase(), f);
  }

  const normalizeRow = (
    obj: Record<string, unknown>,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const lower = k.trim().toLowerCase();
      const matched = fieldByKey.get(lower) ?? fieldByName.get(lower);
      if (!matched) continue;
      const coerced = coerceValueForField(matched, v);
      if (coerced !== null && coerced !== undefined) {
        out[matched.key] = coerced;
      }
    }
    return out;
  };

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed: unknown = JSON.parse(trimmed);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    if (arr.length === 0) {
      throw new Error('JSON 数组为空。');
    }
    return arr.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('JSON 每一项必须是对象。');
      }
      return normalizeRow(item as Record<string, unknown>);
    });
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) {
    throw new Error('CSV 至少需要包含表头行和一行数据。');
  }
  const headers = parseCsvLine(lines[0]);
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = parseCsvLine(lines[i]);
    const rawObj: Record<string, unknown> = {};
    headers.forEach((h, idx) => {
      rawObj[h] = cells[idx] ?? '';
    });
    rows.push(normalizeRow(rawObj));
  }
  return rows;
}

export function isImeEvent(
  e: KeyboardEvent<HTMLElement>,
  composingRef?: { current: boolean },
): boolean {
  return Boolean(
    composingRef?.current || e.nativeEvent.isComposing || e.keyCode === 229,
  );
}

/* ==========================================================================
   useTables Hook
   ========================================================================== */

export interface UseTablesOptions {
  spaces: SpaceSummary[];
  selectedTableId: TableId | null;
  onSelectTable: (id: TableId | null) => void;
}

const INITIAL_QUERY_STATE: TableQueryState = {
  queryInput: '',
  effectiveQuery: '',
  sortField: '',
  sortDir: 'asc',
  filterField: '',
  filterValue: '',
  pageOffset: 0,
};

export function useTables({
  spaces,
  selectedTableId,
  onSelectTable,
}: UseTablesOptions) {
  const { resyncEpoch } = useAppRealtime();
  const defaultSpaceId = useMemo<SpaceId>(() => {
    const found = spaces.find((s) => s.is_default) ?? spaces[0];
    return found?.id ?? '';
  }, [spaces]);

  const [activeSpaceId, setActiveSpaceId] = useState<SpaceId>('');

  useEffect(() => {
    if (!activeSpaceId && defaultSpaceId) {
      setActiveSpaceId(defaultSpaceId);
    }
  }, [activeSpaceId, defaultSpaceId]);

  const effectiveSpaceId = activeSpaceId || defaultSpaceId;

  // Left Roster state
  const [tables, setTables] = useState<TableSummary[]>([]);
  const [rosterPhase, setRosterPhase] = useState<TablesAsyncPhase>('idle');
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [rosterSearch, setRosterSearch] = useState<RosterSearchState>({
    mode: 'closed',
    input: '',
    effective: '',
  });
  const rosterSearchComposingRef = useRef(false);
  const rosterSearchInputRef = useRef<HTMLInputElement | null>(null);

  // Active Table & Records state
  const [tableDetail, setTableDetail] = useState<TableDetail | null>(null);
  const [detailPhase, setDetailPhase] = useState<TablesAsyncPhase>('idle');
  const [records, setRecords] = useState<TableRecordView[]>([]);
  const [totalRecords, setTotalRecords] = useState(0);
  const [recordsPhase, setRecordsPhase] = useState<TablesAsyncPhase>('idle');
  const [canvasError, setCanvasError] = useState<string | null>(null);
  const [exportPhase, setExportPhase] = useState<TablesExportPhase>('idle');
  const [activeViewKind, setActiveViewKind] = useState<TableViewKind>('grid');

  // Query parameters (search, sort, filter, pagination)
  const [queryState, setQueryState] =
    useState<TableQueryState>(INITIAL_QUERY_STATE);
  const queryComposingRef = useRef(false);
  const filterComposingRef = useRef(false);

  // Inline cell editing & column resizing
  const [editingCell, setEditingCell] = useState<EditingCellState | null>(null);
  const cellComposingRef = useRef(false);
  const [columnWidths, setColumnWidths] = useState<Record<FieldId, number>>({});
  const [resizingFieldId, setResizingFieldId] = useState<FieldId | null>(null);

  // Popovers & Modals (discriminated unions)
  const [popover, setPopover] = useState<TablesPopoverState>({ kind: 'none' });
  const [modal, setModal] = useState<TablesModalState>({ kind: 'none' });

  // IME composing refs for dialog inputs
  const createTableComposingRef = useRef(false);
  const renameTableComposingRef = useRef(false);
  const fieldComposingRef = useRef(false);
  const createRecordComposingRef = useRef(false);
  const importComposingRef = useRef(false);
  const detailComposingRef = useRef(false);

  // Load tables for active space
  const loadTablesList = useCallback(
    async (spaceId: SpaceId, signal?: AbortSignal) => {
      if (!spaceId) return;
      setRosterPhase('loading');
      setRosterError(null);
      try {
        const list = await listTables(spaceId, signal);
        if (signal?.aborted) return;
        setTables(list);
      } catch (err) {
        if (signal?.aborted) return;
        setRosterError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) {
          setRosterPhase('idle');
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!effectiveSpaceId) return;
    const controller = new AbortController();
    void loadTablesList(effectiveSpaceId, controller.signal);
    return () => controller.abort();
  }, [effectiveSpaceId, loadTablesList]);

  // Auto-select first table in space if none selected
  useEffect(() => {
    if (!selectedTableId && tables.length > 0) {
      onSelectTable(tables[0].id);
    }
  }, [onSelectTable, selectedTableId, tables]);

  // Focus roster search when opened; clear when closed
  useEffect(() => {
    if (rosterSearch.mode === 'open') {
      requestAnimationFrame(() => rosterSearchInputRef.current?.focus());
    } else {
      setRosterSearch((prev) =>
        prev.input || prev.effective
          ? { ...prev, input: '', effective: '' }
          : prev,
      );
    }
  }, [rosterSearch.mode]);

  // Load table detail (schema + fields)
  const loadTableDetail = useCallback(
    async (tableId: TableId, signal?: AbortSignal) => {
      setDetailPhase('loading');
      setCanvasError(null);
      try {
        const detail = await getTable(tableId, signal);
        if (signal?.aborted) return;
        setTableDetail(detail);
        if (
          detail.table.space_id &&
          detail.table.space_id !== effectiveSpaceId
        ) {
          setActiveSpaceId(detail.table.space_id);
        }
        const widthMap: Record<FieldId, number> = {};
        for (const f of detail.fields) {
          widthMap[f.id] = f.width_px;
        }
        setColumnWidths(widthMap);
      } catch (err) {
        if (signal?.aborted) return;
        setCanvasError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) {
          setDetailPhase('idle');
        }
      }
    },
    [effectiveSpaceId],
  );

  useEffect(() => {
    if (!selectedTableId) {
      setTableDetail(null);
      setRecords([]);
      setTotalRecords(0);
      setModal((prev) =>
        prev.kind === 'detail_sheet' ? { kind: 'none' } : prev,
      );
      return;
    }
    setQueryState(INITIAL_QUERY_STATE);
    setEditingCell(null);
    setModal((prev) =>
      prev.kind === 'detail_sheet' ? { kind: 'none' } : prev,
    );

    const controller = new AbortController();
    void loadTableDetail(selectedTableId, controller.signal);
    return () => controller.abort();
  }, [loadTableDetail, selectedTableId]);

  // Debounce toolbar search input -> effectiveQuery
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!queryComposingRef.current) {
        const trimmed = queryState.queryInput.trim();
        setQueryState((prev) =>
          prev.effectiveQuery === trimmed && prev.pageOffset === 0
            ? prev
            : { ...prev, effectiveQuery: trimmed, pageOffset: 0 },
        );
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [queryState.queryInput]);

  // Load records for active table
  const loadRecords = useCallback(
    async (signal?: AbortSignal) => {
      if (!selectedTableId) return;
      setRecordsPhase('loading');
      setCanvasError(null);
      try {
        const hasFilter = Boolean(
          queryState.filterField && queryState.filterValue.trim(),
        );
        const res = await queryTableRecords(
          selectedTableId,
          {
            q: queryState.effectiveQuery || undefined,
            filter_field: hasFilter ? queryState.filterField : undefined,
            filter_value: hasFilter ? queryState.filterValue.trim() : undefined,
            sort_field: queryState.sortField || undefined,
            sort_dir: queryState.sortField ? queryState.sortDir : undefined,
            limit: PAGE_SIZE,
            offset: queryState.pageOffset,
          },
          signal,
        );
        if (signal?.aborted) return;
        setRecords(res.records);
        setTotalRecords(res.total);
      } catch (err) {
        if (signal?.aborted) return;
        setCanvasError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) {
          setRecordsPhase('idle');
        }
      }
    },
    [
      queryState.effectiveQuery,
      queryState.filterField,
      queryState.filterValue,
      queryState.pageOffset,
      queryState.sortDir,
      queryState.sortField,
      selectedTableId,
    ],
  );

  useEffect(() => {
    if (!selectedTableId) return;
    const controller = new AbortController();
    void loadRecords(controller.signal);
    return () => controller.abort();
  }, [loadRecords, selectedTableId]);

  const lastResyncEpochRef = useRef(resyncEpoch);
  useEffect(() => {
    if (resyncEpoch === 0 || resyncEpoch === lastResyncEpochRef.current) {
      return;
    }
    lastResyncEpochRef.current = resyncEpoch;
    const controller = new AbortController();
    if (effectiveSpaceId) {
      void loadTablesList(effectiveSpaceId, controller.signal);
    }
    if (selectedTableId) {
      void loadTableDetail(selectedTableId, controller.signal);
      void loadRecords(controller.signal);
    }
    return () => controller.abort();
  }, [
    effectiveSpaceId,
    loadRecords,
    loadTableDetail,
    loadTablesList,
    resyncEpoch,
    selectedTableId,
  ]);

  const orderedFields = useMemo(() => {
    if (!tableDetail) return [];
    return [...tableDetail.fields].sort((a, b) => a.position - b.position);
  }, [tableDetail]);

  const filteredRosterTables = useMemo(() => {
    const q = rosterSearch.effective.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q),
    );
  }, [rosterSearch.effective, tables]);

  const refreshTableAndRoster = useCallback(async () => {
    if (!selectedTableId) return;
    await Promise.all([
      loadTableDetail(selectedTableId),
      loadRecords(),
      effectiveSpaceId ? loadTablesList(effectiveSpaceId) : Promise.resolve(),
    ]);
  }, [
    effectiveSpaceId,
    loadRecords,
    loadTableDetail,
    loadTablesList,
    selectedTableId,
  ]);

  /* ---------------- Space & Roster Controls ---------------- */

  const handleSpaceChange = useCallback(
    (spaceId: SpaceId) => {
      setActiveSpaceId(spaceId);
      onSelectTable(null);
    },
    [onSelectTable],
  );

  const toggleRosterSearch = useCallback(() => {
    setRosterSearch((prev) => ({
      ...prev,
      mode: prev.mode === 'open' ? 'closed' : 'open',
    }));
  }, []);

  const handleRosterSearchChange = useCallback((value: string) => {
    setRosterSearch((prev) => ({
      ...prev,
      input: value,
      effective: rosterSearchComposingRef.current ? prev.effective : value,
    }));
  }, []);

  const handleRosterSearchCompositionStart = useCallback(() => {
    rosterSearchComposingRef.current = true;
  }, []);

  const handleRosterSearchCompositionEnd = useCallback((value: string) => {
    rosterSearchComposingRef.current = false;
    setRosterSearch((prev) => ({ ...prev, effective: value }));
  }, []);

  const clearRosterSearch = useCallback(() => {
    setRosterSearch((prev) => ({ ...prev, input: '', effective: '' }));
    rosterSearchInputRef.current?.focus();
  }, []);

  /* ---------------- Popover Controls ---------------- */

  const setRosterMenuOpen = useCallback((tableId: TableId, open: boolean) => {
    setPopover((prev) =>
      open
        ? { kind: 'roster_menu', tableId }
        : prev.kind === 'roster_menu' && prev.tableId === tableId
          ? { kind: 'none' }
          : prev,
    );
  }, []);

  const setHeaderMenuOpen = useCallback((fieldId: FieldId, open: boolean) => {
    setPopover((prev) =>
      open
        ? { kind: 'header_menu', fieldId }
        : prev.kind === 'header_menu' && prev.fieldId === fieldId
          ? { kind: 'none' }
          : prev,
    );
  }, []);

  const setMultiSelectPopoverOpen = useCallback(
    (cellKey: string, open: boolean) => {
      setPopover((prev) =>
        open
          ? { kind: 'multi_select', cellKey }
          : prev.kind === 'multi_select' && prev.cellKey === cellKey
            ? { kind: 'none' }
            : prev,
      );
    },
    [],
  );

  const setFilterPopoverOpen = useCallback(
    (open: boolean) => {
      if (open) {
        setPopover({
          kind: 'filter',
          draftField: queryState.filterField || orderedFields[0]?.key || '',
          draftValue: queryState.filterValue,
        });
      } else {
        setPopover((prev) => (prev.kind === 'filter' ? { kind: 'none' } : prev));
      }
    },
    [orderedFields, queryState.filterField, queryState.filterValue],
  );

  const updateFilterDraft = useCallback(
    (patch: Partial<{ draftField: string; draftValue: string }>) => {
      setPopover((prev) =>
        prev.kind === 'filter' ? { ...prev, ...patch } : prev,
      );
    },
    [],
  );

  const applyFilter = useCallback(() => {
    if (popover.kind !== 'filter') return;
    setQueryState((prev) => ({
      ...prev,
      filterField: popover.draftField,
      filterValue: popover.draftValue.trim(),
      pageOffset: 0,
    }));
    setPopover({ kind: 'none' });
  }, [popover]);

  const resetFilter = useCallback(() => {
    setQueryState((prev) => ({
      ...prev,
      filterField: '',
      filterValue: '',
      pageOffset: 0,
    }));
    setPopover({ kind: 'none' });
  }, []);

  /* ---------------- Toolbar Search / Sort / Pagination ---------------- */

  const handleQueryInputChange = useCallback((value: string) => {
    setQueryState((prev) => ({ ...prev, queryInput: value }));
  }, []);

  const handleQueryCompositionStart = useCallback(() => {
    queryComposingRef.current = true;
  }, []);

  const handleQueryCompositionEnd = useCallback((value: string) => {
    queryComposingRef.current = false;
    setQueryState((prev) => ({
      ...prev,
      effectiveQuery: value.trim(),
      pageOffset: 0,
    }));
  }, []);

  const clearQuerySearch = useCallback(() => {
    setQueryState((prev) => ({
      ...prev,
      queryInput: '',
      effectiveQuery: '',
      pageOffset: 0,
    }));
  }, []);

  const handleSortFieldChange = useCallback((fieldKey: string) => {
    setQueryState((prev) => ({ ...prev, sortField: fieldKey, pageOffset: 0 }));
  }, []);

  const toggleSortDir = useCallback(() => {
    setQueryState((prev) => ({
      ...prev,
      sortDir: prev.sortDir === 'asc' ? 'desc' : 'asc',
      pageOffset: 0,
    }));
  }, []);

  const handleHeaderSortClick = useCallback((fieldKey: string) => {
    setQueryState((prev) => {
      if (prev.sortField !== fieldKey) {
        return { ...prev, sortField: fieldKey, sortDir: 'asc', pageOffset: 0 };
      }
      if (prev.sortDir === 'asc') {
        return { ...prev, sortDir: 'desc', pageOffset: 0 };
      }
      return { ...prev, sortField: '', sortDir: 'asc', pageOffset: 0 };
    });
  }, []);

  const goPrevPage = useCallback(() => {
    setQueryState((prev) => ({
      ...prev,
      pageOffset: Math.max(0, prev.pageOffset - PAGE_SIZE),
    }));
  }, []);

  const goNextPage = useCallback(() => {
    setQueryState((prev) => ({
      ...prev,
      pageOffset: prev.pageOffset + PAGE_SIZE,
    }));
  }, []);

  const closeModal = useCallback(() => {
    setModal({ kind: 'none' });
  }, []);

  /* ---------------- Table CRUD Handlers ---------------- */

  const openCreateTableDialog = useCallback(() => {
    setModal({
      kind: 'create_table',
      spaceId: effectiveSpaceId,
      name: '',
      desc: '',
      preset: 'blank',
      phase: 'idle',
      error: null,
    });
  }, [effectiveSpaceId]);

  const handleSelectPreset = useCallback((preset: StarterPreset) => {
    setModal((prev) => {
      if (prev.kind !== 'create_table') return prev;
      const shouldReplaceName =
        !prev.name.trim() ||
        STARTER_PRESETS.some((p) => p.defaultName === prev.name.trim());
      return {
        ...prev,
        preset: preset.key,
        name: shouldReplaceName
          ? preset.key === 'blank'
            ? ''
            : preset.defaultName
          : prev.name,
      };
    });
  }, []);

  const updateCreateTableField = useCallback(
    (field: 'spaceId' | 'name' | 'desc', value: string) => {
      setModal((prev) =>
        prev.kind === 'create_table' ? { ...prev, [field]: value } : prev,
      );
    },
    [],
  );

  const handleCreateTableSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (modal.kind !== 'create_table') return;
      const targetSpace = modal.spaceId || effectiveSpaceId;
      if (!targetSpace || !modal.name.trim() || modal.phase === 'submitting') {
        return;
      }
      const { name, desc, preset: presetKey } = modal;
      setModal((prev) =>
        prev.kind === 'create_table'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const preset = STARTER_PRESETS.find((p) => p.key === presetKey);
        const created = await createTable({
          space_id: targetSpace,
          name: name.trim(),
          description: desc.trim() || null,
          fields: preset?.fields ?? null,
        });
        setModal({ kind: 'none' });
        if (targetSpace !== effectiveSpaceId) {
          setActiveSpaceId(targetSpace);
        }
        await loadTablesList(targetSpace);
        onSelectTable(created.table.id);
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'create_table'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [effectiveSpaceId, loadTablesList, modal, onSelectTable],
  );

  const openRenameTableDialog = useCallback((tbl: TableSummary) => {
    setPopover({ kind: 'none' });
    setModal({
      kind: 'rename_table',
      target: tbl,
      name: tbl.name,
      desc: tbl.description,
      phase: 'idle',
      error: null,
    });
  }, []);

  const updateRenameTableField = useCallback(
    (field: 'name' | 'desc', value: string) => {
      setModal((prev) =>
        prev.kind === 'rename_table' ? { ...prev, [field]: value } : prev,
      );
    },
    [],
  );

  const handleRenameTableSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (modal.kind !== 'rename_table') return;
      if (!modal.name.trim() || modal.phase === 'submitting') return;
      const { target, name, desc } = modal;
      setModal((prev) =>
        prev.kind === 'rename_table'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const updated = await updateTable(target.id, {
          name: name.trim(),
          description: desc.trim(),
        });
        setModal({ kind: 'none' });
        setTableDetail((prev) =>
          prev && prev.table.id === updated.id
            ? { ...prev, table: updated }
            : prev,
        );
        if (effectiveSpaceId) {
          await loadTablesList(effectiveSpaceId);
        }
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'rename_table'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [effectiveSpaceId, loadTablesList, modal],
  );

  const openDeleteTableDialog = useCallback((tbl: TableSummary) => {
    setPopover({ kind: 'none' });
    setModal({
      kind: 'delete_table',
      target: tbl,
      phase: 'idle',
      error: null,
    });
  }, []);

  const handleDeleteTableConfirm = useCallback(async () => {
    if (modal.kind !== 'delete_table' || modal.phase === 'submitting') return;
    const targetId = modal.target.id;
    setModal((prev) =>
      prev.kind === 'delete_table'
        ? { ...prev, phase: 'submitting', error: null }
        : prev,
    );
    try {
      await deleteTable(targetId);
      const wasSelected = selectedTableId === targetId;
      setModal({ kind: 'none' });
      if (wasSelected) {
        onSelectTable(null);
      }
      if (effectiveSpaceId) {
        await loadTablesList(effectiveSpaceId);
      }
    } catch (err) {
      setModal((prev) =>
        prev.kind === 'delete_table'
          ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
          : prev,
      );
    }
  }, [effectiveSpaceId, loadTablesList, modal, onSelectTable, selectedTableId]);

  /* ---------------- Field CRUD & Column Resize ---------------- */

  const openCreateFieldDialog = useCallback(() => {
    setModal({
      kind: 'field',
      mode: { kind: 'create' },
      name: '',
      fieldType: 'text',
      choices: '',
      required: false,
      phase: 'idle',
      error: null,
    });
  }, []);

  const openEditFieldDialog = useCallback((field: TableFieldView) => {
    setPopover({ kind: 'none' });
    setModal({
      kind: 'field',
      mode: { kind: 'edit', field },
      name: field.name,
      fieldType: field.field_type,
      choices: getFieldChoices(field).join(', '),
      required: field.required,
      phase: 'idle',
      error: null,
    });
  }, []);

  const updateFieldDialog = useCallback(
    (
      patch: Partial<{
        name: string;
        fieldType: FieldType;
        choices: string;
        required: boolean;
      }>,
    ) => {
      setModal((prev) =>
        prev.kind === 'field' ? { ...prev, ...patch } : prev,
      );
    },
    [],
  );

  const handleSaveFieldSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (
        !selectedTableId ||
        modal.kind !== 'field' ||
        !modal.name.trim() ||
        modal.phase === 'submitting'
      ) {
        return;
      }
      const { mode, name, fieldType, choices, required } = modal;
      setModal((prev) =>
        prev.kind === 'field'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const needsChoices =
          fieldType === 'select' || fieldType === 'multi_select';
        const optionsJson: Record<string, unknown> = needsChoices
          ? { choices: parseChoicesInput(choices) }
          : {};

        if (mode.kind === 'create') {
          await createTableField(selectedTableId, {
            name: name.trim(),
            field_type: fieldType,
            required,
            options_json: optionsJson,
            width_px: 180,
          });
        } else {
          await updateTableField(selectedTableId, mode.field.id, {
            name: name.trim(),
            field_type: fieldType,
            required,
            options_json: optionsJson,
          });
        }
        setModal({ kind: 'none' });
        await refreshTableAndRoster();
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'field'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [modal, refreshTableAndRoster, selectedTableId],
  );

  const openDeleteFieldDialog = useCallback((field: TableFieldView) => {
    setPopover({ kind: 'none' });
    setModal({
      kind: 'delete_field',
      target: field,
      phase: 'idle',
      error: null,
    });
  }, []);

  const handleDeleteFieldConfirm = useCallback(async () => {
    if (
      !selectedTableId ||
      modal.kind !== 'delete_field' ||
      modal.phase === 'submitting'
    ) {
      return;
    }
    const target = modal.target;
    setModal((prev) =>
      prev.kind === 'delete_field'
        ? { ...prev, phase: 'submitting', error: null }
        : prev,
    );
    try {
      await deleteTableField(selectedTableId, target.id);
      setQueryState((prev) => ({
        ...prev,
        sortField: prev.sortField === target.key ? '' : prev.sortField,
        filterField: prev.filterField === target.key ? '' : prev.filterField,
        filterValue: prev.filterField === target.key ? '' : prev.filterValue,
      }));
      setModal({ kind: 'none' });
      await refreshTableAndRoster();
    } catch (err) {
      setModal((prev) =>
        prev.kind === 'delete_field'
          ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
          : prev,
      );
    }
  }, [modal, refreshTableAndRoster, selectedTableId]);

  const handleStartResize = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, field: TableFieldView) => {
      e.preventDefault();
      e.stopPropagation();
      if (!selectedTableId) return;

      const startX = e.clientX;
      const startWidth = columnWidths[field.id] ?? field.width_px ?? 180;
      let latestWidth = startWidth;
      setResizingFieldId(field.id);

      const onMouseMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        latestWidth = Math.max(
          MIN_COL_WIDTH,
          Math.min(MAX_COL_WIDTH, Math.round(startWidth + delta)),
        );
        setColumnWidths((prev) => ({ ...prev, [field.id]: latestWidth }));
      };

      const onMouseUp = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        setResizingFieldId(null);
        if (latestWidth !== startWidth) {
          void updateTableField(selectedTableId, field.id, {
            width_px: latestWidth,
          }).catch((err) => {
            setCanvasError(humanizeApiError(err));
            setColumnWidths((prev) => ({ ...prev, [field.id]: startWidth }));
          });
        }
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [columnWidths, selectedTableId],
  );

  /* ---------------- Inline Cell & Record CRUD ---------------- */

  const patchCellValue = useCallback(
    async (record: TableRecordView, field: TableFieldView, value: unknown) => {
      if (!selectedTableId) return;
      setCanvasError(null);
      try {
        const updated = await updateTableRecord(selectedTableId, record.id, {
          data: { [field.key]: value },
        });
        setRecords((prev) =>
          prev.map((r) => (r.id === updated.id ? updated : r)),
        );
        setModal((prev) =>
          prev.kind === 'detail_sheet' && prev.record.id === updated.id
            ? {
                ...prev,
                record: updated,
                draft: { ...updated.data },
                bodyMarkdown: updated.body_markdown ?? prev.bodyMarkdown,
              }
            : prev,
        );
      } catch (err) {
        setCanvasError(humanizeApiError(err));
      }
    },
    [selectedTableId],
  );

  const startInlineEdit = useCallback(
    (record: TableRecordView, field: TableFieldView) => {
      if (
        field.field_type === 'boolean' ||
        field.field_type === 'select' ||
        field.field_type === 'multi_select'
      ) {
        return;
      }
      const raw = record.data[field.key];
      setEditingCell({
        recordId: record.id,
        fieldKey: field.key,
        value: raw === undefined || raw === null ? '' : String(raw),
      });
    },
    [],
  );

  const updateEditingValue = useCallback((value: string) => {
    setEditingCell((prev) => (prev ? { ...prev, value } : prev));
  }, []);

  const cancelInlineEdit = useCallback(() => {
    setEditingCell(null);
  }, []);

  const commitInlineEdit = useCallback(
    async (record: TableRecordView, field: TableFieldView) => {
      const currentValue = editingCell?.value ?? '';
      setEditingCell(null);
      const coerced = coerceValueForField(field, currentValue);
      const prevVal = record.data[field.key] ?? null;
      if (coerced === prevVal) return;
      await patchCellValue(record, field, coerced);
    },
    [editingCell?.value, patchCellValue],
  );

  const openCreateRecordDialog = useCallback(() => {
    const initial: Record<string, unknown> = {};
    for (const f of orderedFields) {
      if (f.field_type === 'boolean') initial[f.key] = false;
      else if (f.field_type === 'multi_select') initial[f.key] = [];
      else initial[f.key] = '';
    }
    setModal({
      kind: 'create_record',
      draft: initial,
      phase: 'idle',
      error: null,
    });
  }, [orderedFields]);

  const updateCreateRecordDraft = useCallback(
    (fieldKey: string, nextVal: unknown) => {
      setModal((prev) =>
        prev.kind === 'create_record'
          ? { ...prev, draft: { ...prev.draft, [fieldKey]: nextVal } }
          : prev,
      );
    },
    [],
  );

  const handleCreateRecordSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (
        !selectedTableId ||
        modal.kind !== 'create_record' ||
        modal.phase === 'submitting'
      ) {
        return;
      }
      const draft = modal.draft;
      setModal((prev) =>
        prev.kind === 'create_record'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const payload: Record<string, unknown> = {};
        for (const f of orderedFields) {
          const coerced = coerceValueForField(f, draft[f.key]);
          if (coerced !== null && coerced !== undefined) {
            payload[f.key] = coerced;
          }
        }
        await createTableRecord(selectedTableId, { data: payload });
        setModal({ kind: 'none' });
        await refreshTableAndRoster();
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'create_record'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [modal, orderedFields, refreshTableAndRoster, selectedTableId],
  );

  const openRecordDetailSheet = useCallback((record: TableRecordView) => {
    setModal({
      kind: 'detail_sheet',
      record,
      draft: { ...record.data },
      bodyMarkdown: record.body_markdown ?? '',
      phase: 'idle',
      error: null,
    });
  }, []);

  const updateDetailDraft = useCallback(
    (fieldKey: string, nextVal: unknown) => {
      setModal((prev) =>
        prev.kind === 'detail_sheet'
          ? { ...prev, draft: { ...prev.draft, [fieldKey]: nextVal } }
          : prev,
      );
    },
    [],
  );

  const updateDetailBodyMarkdown = useCallback((nextMd: string) => {
    setModal((prev) =>
      prev.kind === 'detail_sheet' ? { ...prev, bodyMarkdown: nextMd } : prev,
    );
  }, []);

  const updateRecordBodyMarkdown = useCallback(
    async (
      recordId: RecordId,
      data: Record<string, unknown>,
      bodyMarkdown: string,
    ): Promise<TableRecordView | null> => {
      if (!selectedTableId) return null;
      const updated = await updateTableRecord(selectedTableId, recordId, {
        data,
        body_markdown: bodyMarkdown,
      });
      setRecords((prev) =>
        prev.map((r) => (r.id === updated.id ? updated : r)),
      );
      setModal((prev) =>
        prev.kind === 'detail_sheet' && prev.record.id === updated.id
          ? {
              ...prev,
              record: updated,
              draft: { ...updated.data },
              bodyMarkdown: updated.body_markdown ?? bodyMarkdown,
              phase: 'idle',
            }
          : prev,
      );
      return updated;
    },
    [selectedTableId],
  );

  const handleSaveDetailSheet = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (
        !selectedTableId ||
        modal.kind !== 'detail_sheet' ||
        modal.phase !== 'idle'
      ) {
        return;
      }
      const { record, draft, bodyMarkdown } = modal;
      setModal((prev) =>
        prev.kind === 'detail_sheet'
          ? { ...prev, phase: 'saving', error: null }
          : prev,
      );
      try {
        const payload: Record<string, unknown> = {};
        for (const f of orderedFields) {
          payload[f.key] = coerceValueForField(f, draft[f.key]);
        }
        await updateRecordBodyMarkdown(record.id, payload, bodyMarkdown);
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'detail_sheet'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [modal, orderedFields, selectedTableId, updateRecordBodyMarkdown],
  );

  const handleDeleteDetailRecord = useCallback(async () => {
    if (
      !selectedTableId ||
      modal.kind !== 'detail_sheet' ||
      modal.phase !== 'idle'
    ) {
      return;
    }
    const recordId = modal.record.id;
    setModal((prev) =>
      prev.kind === 'detail_sheet'
        ? { ...prev, phase: 'deleting', error: null }
        : prev,
    );
    try {
      await deleteTableRecord(selectedTableId, recordId);
      setModal({ kind: 'none' });
      await refreshTableAndRoster();
    } catch (err) {
      setModal((prev) =>
        prev.kind === 'detail_sheet'
          ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
          : prev,
      );
    }
  }, [modal, refreshTableAndRoster, selectedTableId]);

  /* ---------------- Import & Export ---------------- */

  const openImportDialog = useCallback(() => {
    setModal({
      kind: 'import',
      text: '',
      phase: 'idle',
      error: null,
    });
  }, []);

  const updateImportText = useCallback((text: string) => {
    setModal((prev) => (prev.kind === 'import' ? { ...prev, text } : prev));
  }, []);

  const handleImportSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (
        !selectedTableId ||
        modal.kind !== 'import' ||
        modal.phase === 'submitting'
      ) {
        return;
      }
      const rawText = modal.text;
      setModal((prev) =>
        prev.kind === 'import'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const parsedRows = parseImportText(rawText, orderedFields);
        await importTableRecords(selectedTableId, { records: parsedRows });
        setModal({ kind: 'none' });
        setQueryState((prev) => ({ ...prev, pageOffset: 0 }));
        await refreshTableAndRoster();
      } catch (err) {
        const message =
          err instanceof Error && !('status' in err)
            ? err.message
            : humanizeApiError(err);
        setModal((prev) =>
          prev.kind === 'import'
            ? { ...prev, phase: 'idle', error: message }
            : prev,
        );
      }
    },
    [modal, orderedFields, refreshTableAndRoster, selectedTableId],
  );

  const handleExportCsv = useCallback(async () => {
    if (!selectedTableId || !tableDetail || exportPhase !== 'idle') return;
    setExportPhase('exporting_csv');
    setCanvasError(null);
    try {
      await exportTableCsv(
        selectedTableId,
        `${tableDetail.table.slug || tableDetail.table.name}.csv`,
      );
    } catch (err) {
      setCanvasError(humanizeApiError(err));
    } finally {
      setExportPhase('idle');
    }
  }, [exportPhase, selectedTableId, tableDetail]);

  const exportObsidianMarkdown = useCallback(async (): Promise<TableObsidianExportResponse | null> => {
    if (!selectedTableId || !tableDetail || exportPhase !== 'idle') return null;
    setExportPhase('exporting_obsidian');
    setCanvasError(null);
    try {
      let result: TableObsidianExportResponse;
      try {
        result = await exportTableObsidianMarkdown(selectedTableId);
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 404) {
          result = {
            table_id: tableDetail.table.id,
            table_slug: tableDetail.table.slug,
            table_name: tableDetail.table.name,
            files: records.map((rec) =>
              buildRecordMarkdownProjection(
                tableDetail.table,
                orderedFields,
                rec,
              ),
            ),
          };
        } else {
          throw err;
        }
      }

      const bundleContent =
        result.files.length === 1
          ? result.files[0].markdown
          : result.files
              .map((f) => `<!-- file: ${f.filename} -->\n${f.markdown}`)
              .join('\n\n');
      const blob = new Blob([bundleContent], {
        type: 'text/markdown;charset=utf-8',
      });
      const objectUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = objectUrl;
        const baseName = tableDetail.table.slug || tableDetail.table.name || 'table';
        link.download = `${baseName}-obsidian.md`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      }
      return result;
    } catch (err) {
      setCanvasError(humanizeApiError(err));
      return null;
    } finally {
      setExportPhase('idle');
    }
  }, [exportPhase, orderedFields, records, selectedTableId, tableDetail]);

  const dismissCanvasError = useCallback(() => {
    setCanvasError(null);
  }, []);

  const hasActiveFilter = Boolean(
    queryState.filterField && queryState.filterValue.trim(),
  );
  const currentPage = Math.floor(queryState.pageOffset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(totalRecords / PAGE_SIZE));

  return {
    // Space & Roster
    effectiveSpaceId,
    handleSpaceChange,
    tables,
    filteredRosterTables,
    loadingTables: rosterPhase === 'loading',
    rosterError,
    rosterSearchOpen: rosterSearch.mode === 'open',
    rosterSearchInput: rosterSearch.input,
    rosterSearchInputRef,
    toggleRosterSearch,
    handleRosterSearchChange,
    handleRosterSearchCompositionStart,
    handleRosterSearchCompositionEnd,
    clearRosterSearch,

    // Active Table & Records
    tableDetail,
    loadingDetail: detailPhase === 'loading',
    orderedFields,
    records,
    totalRecords,
    loadingRecords: recordsPhase === 'loading',
    canvasError,
    dismissCanvasError,
    activeViewKind,
    setActiveViewKind,
    exportingCsv: exportPhase === 'exporting_csv',
    exportingObsidian: exportPhase === 'exporting_obsidian',

    // Query / Sort / Filter / Pagination
    queryInput: queryState.queryInput,
    effectiveQuery: queryState.effectiveQuery,
    sortField: queryState.sortField,
    sortDir: queryState.sortDir,
    hasActiveFilter,
    pageOffset: queryState.pageOffset,
    currentPage,
    totalPages,
    handleQueryInputChange,
    handleQueryCompositionStart,
    handleQueryCompositionEnd,
    clearQuerySearch,
    handleSortFieldChange,
    toggleSortDir,
    handleHeaderSortClick,
    goPrevPage,
    goNextPage,
    filterComposingRef,
    applyFilter,
    resetFilter,

    // Inline Editing & Column Resizing
    editingCell,
    cellComposingRef,
    columnWidths,
    resizingFieldId,
    patchCellValue,
    startInlineEdit,
    updateEditingValue,
    cancelInlineEdit,
    commitInlineEdit,
    handleStartResize,

    // Popover & Modal State
    popover,
    setRosterMenuOpen,
    setHeaderMenuOpen,
    setMultiSelectPopoverOpen,
    setFilterPopoverOpen,
    updateFilterDraft,

    modal,
    closeModal,

    // Table CRUD
    openCreateTableDialog,
    handleSelectPreset,
    updateCreateTableField,
    handleCreateTableSubmit,
    createTableComposingRef,

    openRenameTableDialog,
    updateRenameTableField,
    handleRenameTableSubmit,
    renameTableComposingRef,

    openDeleteTableDialog,
    handleDeleteTableConfirm,

    // Field CRUD
    openCreateFieldDialog,
    openEditFieldDialog,
    updateFieldDialog,
    handleSaveFieldSubmit,
    fieldComposingRef,

    openDeleteFieldDialog,
    handleDeleteFieldConfirm,

    // Record CRUD & Detail Sheet
    openCreateRecordDialog,
    updateCreateRecordDraft,
    handleCreateRecordSubmit,
    createRecordComposingRef,

    openRecordDetailSheet,
    updateDetailDraft,
    updateDetailBodyMarkdown,
    updateRecordBodyMarkdown,
    handleSaveDetailSheet,
    handleDeleteDetailRecord,
    detailComposingRef,

    // Import & Export
    openImportDialog,
    updateImportText,
    handleImportSubmit,
    importComposingRef,
    handleExportCsv,
    exportObsidianMarkdown,
  };
}
