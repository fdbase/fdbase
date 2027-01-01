import { describe, expect, it } from 'vitest';
import type { TableFieldView, TableRecordView, TableSummary } from '../../api/types';
import {
  EMPTY_UI_FILTER_GROUP,
  MAX_BULK_IMPORT_ROWS,
  STARTER_PRESETS,
  buildCalendarMonthGrid,
  buildKanbanColumns,
  buildRecordFdbUri,
  buildRecordMarkdownProjection,
  buildRecordWritePayload,
  coerceCellValue,
  deserializeServerFilterGroup,
  evaluateUiFilterGroup,
  extractCoverUrl,
  formatCellDisplay,
  getFieldChoices,
  getSelectOptions,
  isComputedField,
  mergeFieldOptionsJson,
  parseCsvRows,
  parseFdbTableUri,
  parseImportText,
  parseTableViews,
  resolveStrongFieldType,
  serializeServerFilterGroup,
} from './tableContract';

function makeField(
  partial: Partial<TableFieldView> & Pick<TableFieldView, 'key' | 'name' | 'field_type'>,
): TableFieldView {
  return {
    id: `fld-${partial.key}`,
    table_id: 'tbl-1',
    org_id: 'org-1',
    space_id: 'spc-1',
    required: false,
    options_json: {},
    position: 0,
    width_px: 180,
    created_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

function makeRecord(
  id: string,
  data: Record<string, unknown>,
  extra: Partial<TableRecordView> = {},
): TableRecordView {
  return {
    id,
    table_id: 'tbl-1',
    space_id: 'spc-1',
    data,
    body_markdown: '',
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
    ...extra,
  };
}

describe('options_json canonical contract & non-destructive merge', () => {
  it('reads options: {label, color}[], options: string[], and legacy choices + option_colors', () => {
    const rich = makeField({
      key: 'status',
      name: '状态',
      field_type: 'select',
      options_json: {
        options: [
          { label: '待办', color: 'gray' },
          { label: '进行中', color: 'blue' },
        ],
      },
    });
    expect(getSelectOptions(rich)).toEqual([
      { label: '待办', color: 'gray' },
      { label: '进行中', color: 'blue' },
    ]);
    expect(getFieldChoices(rich)).toEqual(['待办', '进行中']);

    const stringOpts = makeField({
      key: 'prio',
      name: '优先级',
      field_type: 'select',
      options_json: { options: ['P0', 'P1'] },
    });
    expect(getSelectOptions(stringOpts)).toEqual([
      { label: 'P0', color: null },
      { label: 'P1', color: null },
    ]);

    const legacyChoices = makeField({
      key: 'stage',
      name: '阶段',
      field_type: 'select',
      options_json: {
        choices: ['线索', '已成交'],
        option_colors: { 已成交: 'green' },
      },
    });
    expect(getSelectOptions(legacyChoices)).toEqual([
      { label: '线索', color: null },
      { label: '已成交', color: 'green' },
    ]);
  });

  it('merges options_json non-destructively and preserves W20 metadata keys', () => {
    const existingFormula = {
      semantic_type: 'formula',
      expression: 'hours * 100',
      custom_flag: true,
    };
    const mergedFormula = mergeFieldOptionsJson(existingFormula, 'text');
    expect(mergedFormula).toEqual(existingFormula);

    const existingRelation = {
      semantic_type: 'relation',
      target_table_id: 'tbl-2',
      multiple: true,
      display_field: 'title',
    };
    expect(mergeFieldOptionsJson(existingRelation, 'text')).toEqual(
      existingRelation,
    );

    const existingRollup = {
      semantic_type: 'rollup',
      relation_field: 'tasks',
      target_field: 'hours',
      agg: 'sum',
    };
    expect(mergeFieldOptionsJson(existingRollup, 'text')).toEqual(
      existingRollup,
    );

    // Select edit writes canonical options: [{label, color}] while keeping existing colors & unknown keys
    const existingSelect = {
      choices: ['待办', '进行中'],
      option_colors: { 进行中: 'amber' },
      custom_meta: 'keep-me',
    };
    const mergedSelect = mergeFieldOptionsJson(
      existingSelect,
      'select',
      '进行中, 已完成',
    );
    expect(mergedSelect.custom_meta).toBe('keep-me');
    expect(mergedSelect.choices).toBeUndefined();
    expect(mergedSelect.options).toEqual([
      { label: '进行中', color: 'amber' },
      { label: '已完成', color: 'green' },
    ]);
  });

  it('uses canonical options format (not legacy choices) in built-in CRM & Tasks presets', () => {
    for (const presetKey of ['crm', 'tasks'] as const) {
      const preset = STARTER_PRESETS.find((p) => p.key === presetKey);
      expect(preset).toBeDefined();
      const selectFields = (preset?.fields ?? []).filter(
        (f) => f.field_type === 'select' || f.field_type === 'multi_select',
      );
      expect(selectFields.length).toBeGreaterThan(0);
      for (const f of selectFields) {
        expect(Array.isArray(f.options_json?.options)).toBe(true);
        expect(f.options_json?.choices).toBeUndefined();
      }
    }
  });
});

describe('W20 strong field types rendering, coercion & write protection', () => {
  it('detects strong field types via semantic_type or metadata keys', () => {
    expect(
      resolveStrongFieldType(
        makeField({
          key: 'dr',
          name: '排期',
          field_type: 'date',
          options_json: { semantic_type: 'date_range' },
        }),
      ),
    ).toBe('date_range');
    expect(
      resolveStrongFieldType(
        makeField({
          key: 'owner',
          name: '负责人',
          field_type: 'text',
          options_json: { semantic_type: 'member' },
        }),
      ),
    ).toBe('member');
    expect(
      resolveStrongFieldType(
        makeField({
          key: 'rel',
          name: '关联',
          field_type: 'text',
          options_json: { target_table_id: 'tbl-2' },
        }),
      ),
    ).toBe('relation');
    expect(
      resolveStrongFieldType(
        makeField({
          key: 'sum_h',
          name: '总工时',
          field_type: 'text',
          options_json: { relation_field: 'rel', agg: 'sum' },
        }),
      ),
    ).toBe('rollup');
    expect(
      resolveStrongFieldType(
        makeField({
          key: 'cost',
          name: '成本',
          field_type: 'text',
          options_json: { expression: 'hours * 200' },
        }),
      ),
    ).toBe('formula');
  });

  it('formats W20 strong field objects cleanly without ever returning [object Object]', () => {
    const memberMap = new Map([['usr-1', '张三']]);
    const drField = makeField({
      key: 'dr',
      name: '周期',
      field_type: 'date',
      options_json: { semantic_type: 'date_range' },
    });
    expect(
      formatCellDisplay(drField, { start: '2026-03-01', end: '2026-03-10' }),
    ).toBe('2026-03-01 ~ 2026-03-10');

    const memberField = makeField({
      key: 'owner',
      name: '负责人',
      field_type: 'text',
      options_json: { semantic_type: 'member' },
    });
    expect(formatCellDisplay(memberField, 'usr-1', memberMap)).toBe('张三');
    expect(
      formatCellDisplay(
        memberField,
        [{ id: 'usr-1' }, { id: 'usr-2', name: '李四' }],
        memberMap,
      ),
    ).toBe('张三 · 李四');

    const relField = makeField({
      key: 'rel',
      name: '关联需求',
      field_type: 'text',
      options_json: { semantic_type: 'relation', target_table_id: 'tbl-req' },
    });
    expect(
      formatCellDisplay(relField, [
        { id: 'rec-1', label: '登录改造' },
        '支付集成|fdb://space/s1/table/t2/records/rec-2',
      ]),
    ).toBe('登录改造 · 支付集成');
    expect(formatCellDisplay(relField, { id: 'rec-1', label: 'A' })).not.toContain(
      '[object Object]',
    );
  });

  it('rejects invalid numbers instead of clearing to null and strips computed fields on save', () => {
    const numField = makeField({
      key: 'amount',
      name: '金额',
      field_type: 'number',
    });
    const bad = coerceCellValue(numField, 'abc');
    expect(bad.ok).toBe(false);

    const good = coerceCellValue(numField, '123.5');
    expect(good).toEqual({ ok: true, value: 123.5 });

    const formulaField = makeField({
      key: 'total',
      name: '合计',
      field_type: 'text',
      options_json: { semantic_type: 'formula', expression: 'amount * 2' },
    });
    const rollupField = makeField({
      key: 'agg',
      name: '汇总',
      field_type: 'text',
      options_json: {
        semantic_type: 'rollup',
        relation_field: 'rel',
        agg: 'count',
      },
    });
    const drField = makeField({
      key: 'span',
      name: '排期',
      field_type: 'date',
      options_json: { semantic_type: 'date_range' },
    });

    expect(isComputedField(formulaField)).toBe(true);
    expect(isComputedField(rollupField)).toBe(true);

    const payload = buildRecordWritePayload(
      [numField, formulaField, rollupField, drField],
      {
        amount: '42',
        total: '84',
        agg: 5,
        span: { start: '2026-04-01', end: '2026-04-05' },
      },
    );
    expect(payload).toEqual({
      ok: true,
      data: {
        amount: 42,
        span: { start: '2026-04-01', end: '2026-04-05' },
      },
    });
  });
});

describe('RFC 4180 multi-line CSV parser & 500-row validation', () => {
  it('parses multi-line quoted cells, escaped quotes, and BOM correctly', () => {
    const csv =
      '\uFEFFtitle,notes,hours\r\n"Task A","Line 1\n""Quoted"" Line 2",3.5\r\n"Task, B","Simple",8\n';
    const rows = parseCsvRows(csv);
    expect(rows).toEqual([
      ['title', 'notes', 'hours'],
      ['Task A', 'Line 1\n"Quoted" Line 2', '3.5'],
      ['Task, B', 'Simple', '8'],
    ]);

    const fields = [
      makeField({ key: 'title', name: '任务', field_type: 'text' }),
      makeField({ key: 'notes', name: '备注', field_type: 'text' }),
      makeField({ key: 'hours', name: '工时', field_type: 'number' }),
    ];
    const parsed = parseImportText(csv, fields);
    expect(parsed).toEqual([
      { title: 'Task A', notes: 'Line 1\n"Quoted" Line 2', hours: 3.5 },
      { title: 'Task, B', notes: 'Simple', hours: 8 },
    ]);
  });

  it('rejects imports exceeding MAX_BULK_IMPORT_ROWS (500)', () => {
    const fields = [makeField({ key: 'title', name: '标题', field_type: 'text' })];
    const csvLines = ['title'];
    for (let i = 0; i < MAX_BULK_IMPORT_ROWS + 1; i += 1) {
      csvLines.push(`Row ${i}`);
    }
    expect(() => parseImportText(csvLines.join('\n'), fields)).toThrow(
      /500/,
    );

    const jsonRows = Array.from({ length: MAX_BULK_IMPORT_ROWS + 1 }, (_, i) => ({
      title: `Row ${i}`,
    }));
    expect(() => parseImportText(JSON.stringify(jsonRows), fields)).toThrow(
      /500/,
    );
  });
});

describe('FilterGroup server query serialization & numeric null safety', () => {
  it('serializes and deserializes server FilterGroup with typed numeric/boolean values', () => {
    const fields = [
      makeField({ key: 'budget', name: '预算', field_type: 'number' }),
      makeField({ key: 'vip', name: '重点', field_type: 'boolean' }),
      makeField({ key: 'name', name: '名称', field_type: 'text' }),
    ];

    const serverGroup = serializeServerFilterGroup(
      {
        op: 'or',
        conditions: [
          { id: '1', fieldKey: 'budget', operator: 'gte', value: '1000' },
          { id: '2', fieldKey: 'vip', operator: 'eq', value: 'true' },
          { id: '3', fieldKey: 'name', operator: 'is_not_empty', value: '' },
        ],
      },
      fields,
    );

    expect(serverGroup).toEqual({
      op: 'or',
      conditions: [
        { field: 'budget', op: 'gte', value: 1000 },
        { field: 'vip', op: 'eq', value: true },
        { field: 'name', op: 'is_not_empty' },
      ],
    });

    const roundTripped = deserializeServerFilterGroup(serverGroup);
    expect(roundTripped.op).toBe('or');
    expect(roundTripped.conditions).toHaveLength(3);
    expect(roundTripped.conditions[0].value).toBe('1000');
    expect(roundTripped.conditions[1].value).toBe('true');
    // Re-serializing round-tripped filter preserves exact numeric type (never "1,000")
    expect(serializeServerFilterGroup(roundTripped, fields)).toEqual(serverGroup);

    expect(serializeServerFilterGroup(EMPTY_UI_FILTER_GROUP, fields)).toBeNull();
  });

  it('does NOT treat null/empty numeric cells as 0 (fixes Number(null) === 0 bug)', () => {
    const fields = [
      makeField({ key: 'score', name: '分数', field_type: 'number' }),
    ];
    const records = [
      makeRecord('r1', { score: null }),
      makeRecord('r2', {}),
      makeRecord('r3', { score: -5 }),
      makeRecord('r4', { score: 10 }),
    ];

    const gtNeg1 = evaluateUiFilterGroup(
      records,
      {
        op: 'and',
        conditions: [
          { id: 'c1', fieldKey: 'score', operator: 'gt', value: '-1' },
        ],
      },
      fields,
    );
    expect(gtNeg1.map((r) => r.id)).toEqual(['r4']);

    const lt5 = evaluateUiFilterGroup(
      records,
      {
        op: 'and',
        conditions: [
          { id: 'c2', fieldKey: 'score', operator: 'lt', value: '5' },
        ],
      },
      fields,
    );
    expect(lt5.map((r) => r.id)).toEqual(['r3']);
  });
});

describe('Kanban, Calendar, Gallery, Saved Views & fdb:// URI helpers', () => {
  it('builds Kanban columns using canonical options and supports custom groupByField', () => {
    const statusField = makeField({
      key: 'status',
      name: '状态',
      field_type: 'select',
      options_json: {
        options: [
          { label: '待办', color: 'gray' },
          { label: '进行中', color: 'blue' },
        ],
      },
    });
    const records = [
      makeRecord('r1', { status: '待办' }),
      makeRecord('r2', { status: '' }),
    ];

    const { groupField, columns } = buildKanbanColumns(
      [statusField],
      records,
      'status',
    );
    expect(groupField?.key).toBe('status');
    expect(columns.map((c) => [c.label, c.items.length])).toEqual([
      ['待办', 1],
      ['进行中', 0],
      ['未分类', 1],
    ]);
  });

  it('builds a 42-cell Month Grid Calendar with multi-day date_range expansion and undated bucket', () => {
    const drField = makeField({
      key: 'schedule',
      name: '排期',
      field_type: 'date',
      options_json: { semantic_type: 'date_range' },
    });
    const records = [
      makeRecord('r1', {
        schedule: { start: '2026-03-10', end: '2026-03-12' },
      }),
      makeRecord('r2', {}),
    ];

    const grid = buildCalendarMonthGrid(
      2026,
      2, // March (0-indexed)
      [drField],
      records,
      'schedule',
      '2026-03-11',
    );

    expect(grid.cells).toHaveLength(42);
    const coveredDates = grid.cells
      .filter((c) => c.items.some((i) => i.record.id === 'r1'))
      .map((c) => c.isoDate);
    expect(coveredDates).toEqual(['2026-03-10', '2026-03-11', '2026-03-12']);
    expect(grid.cells.find((c) => c.isoDate === '2026-03-11')?.isToday).toBe(
      true,
    );
    expect(grid.undated.map((r) => r.id)).toEqual(['r2']);
  });

  it('validates safe cover URLs and parses saved views including dashboard', () => {
    expect(extractCoverUrl('https://cdn.example.com/a.png')).toBe(
      'https://cdn.example.com/a.png',
    );
    expect(extractCoverUrl('javascript:alert(1)')).toBeNull();

    const summary: TableSummary = {
      id: 'tbl-1',
      org_id: 'org-1',
      space_id: 'spc-1',
      slug: 'tasks',
      name: 'Tasks',
      description: '',
      icon: 'table',
      record_count: 2,
      field_count: 3,
      views_json: [
        { id: 'v1', name: '看板', kind: 'kanban', group_by_field: 'status' },
        { id: 'v2', name: '统计', kind: 'dashboard', extra_nsh_flag: true },
      ],
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    const views = parseTableViews(summary);
    expect(views.map((v) => v.kind)).toEqual(['kanban', 'dashboard']);
    expect(views[1].extra_nsh_flag).toBe(true);
  });

  it('builds consistent fdb:// URI and parses recordId across canonical and legacy formats', () => {
    const table: TableSummary = {
      id: 'tbl-123',
      org_id: 'org-1',
      space_id: 'spc-456',
      slug: 'crm',
      name: 'CRM',
      description: '',
      icon: 'table',
      record_count: 1,
      field_count: 1,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    const rec = makeRecord('rec-789', { name: 'Acme' });
    const uri = buildRecordFdbUri(table, rec);
    expect(uri).toBe('fdb://space/spc-456/table/tbl-123/record/rec-789');

    const proj = buildRecordMarkdownProjection(table, [], rec);
    expect(proj.source_uri).toBe(uri);

    // Shape 1: Web RowPageDrawer `fdb://space/<space>/table/<table_id>[/record/<record_id>]`
    expect(parseFdbTableUri(uri)).toEqual({
      spaceSegment: 'spc-456',
      tableId: 'tbl-123',
      recordId: 'rec-789',
    });
    expect(parseFdbTableUri('fdb://space/spc-456/table/tbl-123')).toEqual({
      spaceSegment: 'spc-456',
      tableId: 'tbl-123',
    });

    // Shape 2: Obsidian projection `fdb://<space>/table/<table_id>[/record(s)/<record_id>]`
    expect(
      parseFdbTableUri('fdb://my-space/table/tbl-123/records/rec-789'),
    ).toEqual({
      spaceSegment: 'my-space',
      tableId: 'tbl-123',
      recordId: 'rec-789',
    });
    expect(parseFdbTableUri('fdb://my-space/table/tbl-123')).toEqual({
      spaceSegment: 'my-space',
      tableId: 'tbl-123',
    });

    // Shape 3: Global Search table hit `fdb://<space>/tables/table/<table_id>[/record/<record_id>]`
    expect(parseFdbTableUri('fdb://spc-456/tables/table/tbl-123')).toEqual({
      spaceSegment: 'spc-456',
      tableId: 'tbl-123',
    });
    expect(
      parseFdbTableUri('fdb://spc-456/tables/table/tbl-123/record/rec-789'),
    ).toEqual({
      spaceSegment: 'spc-456',
      tableId: 'tbl-123',
      recordId: 'rec-789',
    });

    // Shape 4: Global Search record hit `fdb://<space>/tables/record/<record_id>#<table_id>`
    expect(
      parseFdbTableUri('fdb://spc-456/tables/record/rec-789#tbl-123'),
    ).toEqual({
      spaceSegment: 'spc-456',
      tableId: 'tbl-123',
      recordId: 'rec-789',
    });
    expect(parseFdbTableUri('fdb://spc-456/tables/record/rec-789')).toBeNull();
  });
});
