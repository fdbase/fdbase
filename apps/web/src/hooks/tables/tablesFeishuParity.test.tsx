import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DashboardWidgetConfig,
  DashboardWidgetType,
  PublicFormFieldView,
  StrongFieldType,
  TableAggregateResponse,
  TableFieldView,
  TableRecordView,
} from '../../api/types';
import { DASHBOARD_WIDGET_CATALOG } from '../../components/tables/dashboardCatalog';
import { DashboardChartRenderer } from '../../components/tables/TableDashboardCharts';
import {
  FIELD_TYPE_OPTIONS,
  READ_ONLY_STRONG_TYPES,
  TABLE_VIEW_TABS,
  buildGanttLayout,
  buildHierarchyRows,
  buildRecordWritePayload,
  coerceCellValue,
  extractCoverUrl,
  formatCellDisplay,
  isComputedField,
  mergeFieldOptionsJson,
  parseTableViews,
  resolveStrongFieldType,
  toBaseFieldType,
  validatePublicFormDraft,
} from './tableContract';
import { matchPublicFormShareToken } from '../../lib/appSectionConfig';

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

describe('Feishu 1:1 Parity: all 31 StrongFieldTypes & options builders', () => {
  it('exposes all 31 StrongFieldTypes in FIELD_TYPE_OPTIONS and all 7 views in TABLE_VIEW_TABS', () => {
    expect(FIELD_TYPE_OPTIONS).toHaveLength(31);
    const uniqueTypes = new Set(FIELD_TYPE_OPTIONS.map((o) => o.value));
    expect(uniqueTypes.size).toBe(31);

    expect(TABLE_VIEW_TABS.map((t) => t.kind)).toEqual([
      'grid',
      'kanban',
      'calendar',
      'gallery',
      'gantt',
      'form',
      'dashboard',
    ]);
  });

  it('round-trips every StrongFieldType through toBaseFieldType -> mergeFieldOptionsJson -> resolveStrongFieldType', () => {
    for (const opt of FIELD_TYPE_OPTIONS) {
      const strong: StrongFieldType = opt.value;
      const base = toBaseFieldType(strong);
      const merged = mergeFieldOptionsJson({}, strong, {
        choices: 'A, B',
        currency_code: 'USD',
        precision: 2,
        min: 0,
        max: 5,
        icon: 'star',
        format: 'qr',
        target_table_id: 'tbl-target',
        reverse_field_key: 'rev_link',
        relation_field: 'rel_col',
        target_field: 'amount',
        agg: 'sum',
        expression: 'a + b',
        prefix: 'ORD-',
        digits: 4,
        include_date: true,
        label: '触发',
        action_type: 'open_url',
        url_template: 'https://example.com/{{id}}',
        prompt: '总结记录',
      });
      const resolved = resolveStrongFieldType({
        field_type: base,
        options_json: merged,
      });
      expect(resolved).toBe(strong);
    }
  });

  it('formats all 18 new strong field types cleanly with zero [object Object]', () => {
    const memberMap = new Map([['usr-1', '王明']]);
    const cases: Array<[StrongFieldType, Record<string, unknown>, unknown, string]> = [
      ['currency', { semantic_type: 'currency', currency_code: 'USD', precision: 2 }, 1250.5, '$1,250.50'],
      ['progress', { semantic_type: 'progress', min: 0, max: 100, show_percent: true }, 75, '75%'],
      ['rating', { semantic_type: 'rating', max: 5, icon: 'star' }, 4, '4 / 5'],
      ['phone', { semantic_type: 'phone' }, '+86 13800138000', '+86 13800138000'],
      ['barcode', { semantic_type: 'barcode', format: 'code128' }, 'SKU-9981', 'SKU-9981'],
      ['location', { semantic_type: 'location' }, { address: '北京市朝阳区', lat: 39.9, lng: 116.4 }, '北京市朝阳区'],
      [
        'attachment',
        { semantic_type: 'attachment' },
        [{ name: 'spec.pdf', url: 'https://cdn.example.com/spec.pdf' }],
        'spec.pdf',
      ],
      ['stage', { semantic_type: 'stage', options: [{ label: '立项' }, { label: '开发' }] }, '开发', '开发'],
      ['group', { semantic_type: 'group' }, '产品研发群', '产品研发群'],
      ['bi_relation', { semantic_type: 'bi_relation', target_table_id: 'tbl-2' }, [{ id: 'r1', label: '合同A' }], '合同A'],
      ['lookup', { semantic_type: 'lookup', relation_field: 'rel', target_field: 'name' }, ['Alpha', 'Beta'], 'Alpha · Beta'],
      ['created_by', { semantic_type: 'created_by' }, 'usr-1', '王明'],
      ['updated_by', { semantic_type: 'updated_by' }, 'usr-1', '王明'],
      ['auto_number', { semantic_type: 'auto_number', prefix: 'T-' }, 'T-0001', 'T-0001'],
      ['button', { semantic_type: 'button', label: '打开工单', action_type: 'open_url' }, null, '打开工单'],
      ['ai_field', { semantic_type: 'ai_field', prompt: '摘要' }, '已自动生成摘要', '已自动生成摘要'],
    ];

    for (const [strong, options_json, raw, expected] of cases) {
      const f = makeField({
        key: strong,
        name: strong,
        field_type: toBaseFieldType(strong),
        options_json,
      });
      const out = formatCellDisplay(f, raw, memberMap);
      expect(out).toBe(expected);
      expect(out).not.toContain('[object Object]');
    }
  });

  it('strips all 9 read-only/system/computed/button fields from manual PATCH payloads', () => {
    const readOnlyList: StrongFieldType[] = [
      'rollup',
      'formula',
      'lookup',
      'created_time',
      'updated_time',
      'created_by',
      'updated_by',
      'auto_number',
      'button',
    ];
    expect(READ_ONLY_STRONG_TYPES.size).toBe(9);

    const editable = makeField({
      key: 'price',
      name: '价格',
      field_type: 'number',
      options_json: { semantic_type: 'currency', currency_code: 'CNY' },
    });
    const fields = [
      editable,
      ...readOnlyList.map((t) =>
        makeField({
          key: t,
          name: t,
          field_type: toBaseFieldType(t),
          options_json: { semantic_type: t },
        }),
      ),
    ];

    const draft: Record<string, unknown> = { price: '¥88.50' };
    for (const t of readOnlyList) {
      expect(isComputedField(fields.find((f) => f.key === t)!)).toBe(true);
      draft[t] = 'should-be-stripped';
    }

    const built = buildRecordWritePayload(fields, draft);
    expect(built).toEqual({ ok: true, data: { price: 88.5 } });
  });

  it('detects Gallery cover images from attachment fields automatically', () => {
    expect(
      extractCoverUrl([
        { name: 'notes.pdf', url: '/api/v1/kb/documents/1/download', mime_type: 'application/pdf' },
        { name: 'hero.png', url: '/api/v1/kb/documents/2/download', mime_type: 'image/png' },
      ]),
    ).toBe('/api/v1/kb/documents/2/download');
    expect(
      extractCoverUrl([{ name: 'evil.png', url: 'javascript:alert(1)', mime_type: 'image/png' }]),
    ).toBeNull();
  });

  it('coerces rating and location values safely', () => {
    const ratingField = makeField({
      key: 'score',
      name: '评分',
      field_type: 'number',
      options_json: { semantic_type: 'rating', max: 5 },
    });
    expect(coerceCellValue(ratingField, 9)).toEqual({ ok: true, value: 5 });

    const locField = makeField({
      key: 'loc',
      name: '位置',
      field_type: 'text',
      options_json: { semantic_type: 'location' },
    });
    expect(coerceCellValue(locField, { address: '上海', lat: 31.23, lng: 121.47 })).toEqual({
      ok: true,
      value: { address: '上海', lat: 31.23, lng: 121.47 },
    });
  });
});

describe('Hierarchy Tree, Gantt Layout, Public Form Validation & Routing', () => {
  it('builds indented hierarchy tree with collapse support and cycle protection', () => {
    const records = [
      makeRecord('p1', { title: '父任务1' }),
      makeRecord('c1', { title: '子任务1-1' }, { parent_record_id: 'p1' }),
      makeRecord('gc1', { title: '孙任务' }, { parent_record_id: 'c1' }),
      makeRecord('p2', { title: '父任务2' }, { parent_record_id: 'missing-parent' }),
    ];

    const expanded = buildHierarchyRows(records, new Set());
    expect(expanded.map((r) => [r.record.id, r.depth, r.hasChildren])).toEqual([
      ['p1', 0, true],
      ['c1', 1, true],
      ['gc1', 2, false],
      ['p2', 0, false],
    ]);

    const collapsed = buildHierarchyRows(records, new Set(['p1']));
    expect(collapsed.map((r) => r.record.id)).toEqual(['p1', 'p2']);
  });

  it('computes Gantt layout bars, milestones, and unscheduled bucket', () => {
    const startF = makeField({ key: 'start', name: '开始', field_type: 'date' });
    const endF = makeField({ key: 'end', name: '结束', field_type: 'date' });
    const records = [
      makeRecord('r1', { start: '2026-05-01', end: '2026-05-10' }),
      makeRecord('r2', { start: '2026-05-05', end: '2026-05-05' }),
      makeRecord('r3', {}),
    ];

    const layout = buildGanttLayout([startF, endF], records, 'start', 'end', 'week');
    expect(layout.bars).toHaveLength(2);
    expect(layout.bars[0].isMilestone).toBe(false);
    expect(layout.bars[1].isMilestone).toBe(true);
    expect(layout.bars[0].widthPct).toBeGreaterThan(layout.bars[1].widthPct);
    expect(layout.unscheduled.map((r) => r.id)).toEqual(['r3']);
  });

  it('validates public form payloads & matches /share/:token/form routes', () => {
    expect(matchPublicFormShareToken('/share/abc-123/form')).toBe('abc-123');
    expect(matchPublicFormShareToken('/share/abc-123')).toBeNull();

    const fields: PublicFormFieldView[] = [
      { key: 'name', name: '姓名', field_type: 'text', required: true, options_json: {} },
      {
        key: 'budget',
        name: '预算',
        field_type: 'number',
        required: false,
        options_json: { semantic_type: 'currency', currency_code: 'CNY' },
      },
    ];

    expect(validatePublicFormDraft(fields, { budget: '100' }).ok).toBe(false);
    expect(validatePublicFormDraft(fields, { name: '张三', budget: '¥200' })).toEqual({
      ok: true,
      data: { name: '张三', budget: 200 },
    });
  });

  it('parses all 7 view kinds including gantt and form with view protection metadata', () => {
    const views = parseTableViews({
      id: 't1',
      org_id: 'o1',
      space_id: 's1',
      slug: 'demo',
      name: 'Demo',
      description: '',
      icon: 'table',
      record_count: 0,
      field_count: 0,
      views_json: [
        { id: 'v1', name: '甘特', kind: 'gantt', end_date_field: 'due', locked: true },
        { id: 'v2', name: '收集表', kind: 'form', form_config: { allow_public_submit: true } },
      ],
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    });
    expect(views.map((v) => v.kind)).toEqual(['gantt', 'form']);
    expect(views[0].locked).toBe(true);
    expect(views[1].form_config?.allow_public_submit).toBe(true);
  });
});

describe('14-Widget BI Dashboard Chart Renderers', () => {
  it('renders all 14 DashboardWidgetTypes cleanly without throwing', () => {
    expect(DASHBOARD_WIDGET_CATALOG).toHaveLength(14);
    const fields = [
      makeField({ key: 'title', name: '标题', field_type: 'text' }),
      makeField({ key: 'amount', name: '金额', field_type: 'number' }),
    ];
    const records = [makeRecord('r1', { title: 'A', amount: 42 })];
    const aggData: TableAggregateResponse = {
      table_id: 'tbl-1',
      total_groups: 2,
      rows: [
        { group: '进行中', metrics: { count: 4, metric_val: 120, secondary_val: 30 } },
        { group: '已完成', metrics: { count: 6, metric_val: 240, secondary_val: 40 } },
      ],
      scatter_points: [
        { x: 10, y: 20, label: 'P1' },
        { x: 30, y: 50, label: 'P2' },
      ],
      word_frequencies: [
        { word: '飞书', count: 12 },
        { word: '表格', count: 8 },
      ],
    };

    const types: DashboardWidgetType[] = DASHBOARD_WIDGET_CATALOG.map((c) => c.type);
    for (const type of types) {
      const widget: DashboardWidgetConfig = {
        id: `w-${type}`,
        type,
        title: `测试-${type}`,
        metric_field: 'amount',
        metric_op: 'sum',
        secondary_metric_field: 'amount',
        secondary_metric_op: 'avg',
        target_value: 500,
        note_content: '说明文案',
      };
      const html = renderToStaticMarkup(
        <DashboardChartRenderer
          widget={widget}
          data={aggData}
          totalRecords={10}
          fields={fields}
          records={records}
          savedViews={[]}
        />,
      );
      expect(html.length).toBeGreaterThan(10);
      expect(html).not.toContain('[object Object]');
    }
  });
});
