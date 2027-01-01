import type { KeyboardEvent } from 'react';
import type {
  CreateFieldRequest,
  FieldType,
  TableViewKind,
} from '../../api/types';

export const PAGE_SIZE = 50;
export const MIN_COL_WIDTH = 60;
export const MAX_COL_WIDTH = 1200;
export const MAX_BULK_IMPORT_ROWS = 500;

export const SELECT_OPTION_COLORS = [
  'blue',
  'green',
  'amber',
  'purple',
  'teal',
  'rose',
  'gray',
] as const;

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

export const TABLE_VIEW_TABS: Array<{ kind: TableViewKind; label: string }> = [
  { kind: 'grid', label: '表格' },
  { kind: 'kanban', label: '看板' },
  { kind: 'calendar', label: '日历' },
  { kind: 'gallery', label: '画廊' },
  { kind: 'dashboard', label: '仪表盘' },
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
      { key: 'customer', name: '客户名称', field_type: 'text', required: true, width_px: 200 },
      {
        key: 'stage',
        name: '跟进阶段',
        field_type: 'select',
        options_json: {
          options: [
            { label: '线索', color: 'gray' },
            { label: '接洽中', color: 'blue' },
            { label: '方案报价', color: 'amber' },
            { label: '已成交', color: 'green' },
            { label: '已流失', color: 'rose' },
          ],
        },
        width_px: 140,
      },
      { key: 'budget', name: '预计金额', field_type: 'number', width_px: 130 },
      { key: 'contact_email', name: '联系邮箱', field_type: 'email', width_px: 200 },
      { key: 'next_followup', name: '下次跟进', field_type: 'date', width_px: 140 },
      { key: 'key_account', name: '重点客户', field_type: 'boolean', width_px: 100 },
    ],
  },
  {
    key: 'tasks',
    label: '项目任务表',
    desc: '任务、状态、优先级、工时与截止日期',
    defaultName: '项目任务看板',
    fields: [
      { key: 'title', name: '任务名称', field_type: 'text', required: true, width_px: 220 },
      {
        key: 'status',
        name: '状态',
        field_type: 'select',
        options_json: {
          options: [
            { label: '待办', color: 'gray' },
            { label: '进行中', color: 'blue' },
            { label: '待验收', color: 'amber' },
            { label: '已完成', color: 'green' },
          ],
        },
        width_px: 130,
      },
      {
        key: 'tags',
        name: '标签',
        field_type: 'multi_select',
        options_json: {
          options: [
            { label: 'P0', color: 'rose' },
            { label: 'P1', color: 'amber' },
            { label: '前端', color: 'blue' },
            { label: '后端', color: 'purple' },
            { label: '设计', color: 'teal' },
          ],
        },
        width_px: 180,
      },
      { key: 'hours', name: '预估工时', field_type: 'number', width_px: 110 },
      { key: 'due_date', name: '截止日期', field_type: 'date', width_px: 140 },
      { key: 'done', name: '已归档', field_type: 'boolean', width_px: 96 },
    ],
  },
];

export function isImeEvent(
  e: KeyboardEvent<HTMLElement>,
  composingRef?: { current: boolean },
): boolean {
  return Boolean(
    composingRef?.current || e.nativeEvent.isComposing || e.keyCode === 229,
  );
}
