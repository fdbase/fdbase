import type { KeyboardEvent } from 'react';
import type {
  CreateFieldRequest,
  FieldType,
  StrongFieldType,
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

export type FieldTypeGroupKey =
  | 'basic'
  | 'numeric'
  | 'choice'
  | 'people_rel'
  | 'advanced'
  | 'system';

export interface StrongFieldTypeOption {
  value: StrongFieldType;
  label: string;
  group: FieldTypeGroupKey;
  groupLabel: string;
}

export const FIELD_TYPE_GROUP_LABELS: Record<FieldTypeGroupKey, string> = {
  basic: '基础字段',
  numeric: '数值与评分',
  choice: '选项与流程',
  people_rel: '人员与关联',
  advanced: '计算与自动化',
  system: '系统自动字段',
};

export const FIELD_TYPE_OPTIONS: StrongFieldTypeOption[] = [
  { value: 'text', label: '文本', group: 'basic', groupLabel: '基础字段' },
  { value: 'boolean', label: '勾选框', group: 'basic', groupLabel: '基础字段' },
  { value: 'date', label: '日期', group: 'basic', groupLabel: '基础字段' },
  { value: 'date_range', label: '日期范围', group: 'basic', groupLabel: '基础字段' },
  { value: 'url', label: '链接 URL', group: 'basic', groupLabel: '基础字段' },
  { value: 'email', label: '邮箱', group: 'basic', groupLabel: '基础字段' },
  { value: 'phone', label: '电话号码', group: 'basic', groupLabel: '基础字段' },
  { value: 'barcode', label: '条码 / 二维码', group: 'basic', groupLabel: '基础字段' },
  { value: 'location', label: '地理位置', group: 'basic', groupLabel: '基础字段' },
  { value: 'attachment', label: '附件 / 图片', group: 'basic', groupLabel: '基础字段' },

  { value: 'number', label: '数字', group: 'numeric', groupLabel: '数值与评分' },
  { value: 'currency', label: '货币', group: 'numeric', groupLabel: '数值与评分' },
  { value: 'progress', label: '进度条', group: 'numeric', groupLabel: '数值与评分' },
  { value: 'rating', label: '评分', group: 'numeric', groupLabel: '数值与评分' },

  { value: 'select', label: '单选', group: 'choice', groupLabel: '选项与流程' },
  { value: 'multi_select', label: '多选', group: 'choice', groupLabel: '选项与流程' },
  { value: 'stage', label: '阶段流程', group: 'choice', groupLabel: '选项与流程' },

  { value: 'member', label: '成员', group: 'people_rel', groupLabel: '人员与关联' },
  { value: 'group', label: '群组', group: 'people_rel', groupLabel: '人员与关联' },
  { value: 'relation', label: '单向关联', group: 'people_rel', groupLabel: '人员与关联' },
  { value: 'bi_relation', label: '双向关联', group: 'people_rel', groupLabel: '人员与关联' },

  { value: 'lookup', label: '查找引用（只读）', group: 'advanced', groupLabel: '计算与自动化' },
  { value: 'rollup', label: '汇总（只读）', group: 'advanced', groupLabel: '计算与自动化' },
  { value: 'formula', label: '公式（只读）', group: 'advanced', groupLabel: '计算与自动化' },
  { value: 'button', label: '交互按钮', group: 'advanced', groupLabel: '计算与自动化' },
  { value: 'ai_field', label: 'AI 自动填充', group: 'advanced', groupLabel: '计算与自动化' },

  { value: 'auto_number', label: '自动编号', group: 'system', groupLabel: '系统自动字段' },
  { value: 'created_time', label: '创建时间', group: 'system', groupLabel: '系统自动字段' },
  { value: 'updated_time', label: '最后更新时间', group: 'system', groupLabel: '系统自动字段' },
  { value: 'created_by', label: '创建人', group: 'system', groupLabel: '系统自动字段' },
  { value: 'updated_by', label: '修改人', group: 'system', groupLabel: '系统自动字段' },
];

export const BASE_FIELD_TYPES = new Set<FieldType>([
  'text',
  'number',
  'boolean',
  'date',
  'select',
  'multi_select',
  'url',
  'email',
]);

/** Maps all 31 StrongFieldTypes onto backward-compatible PG17 storage FieldTypes. */
export function toBaseFieldType(strong: StrongFieldType): FieldType {
  switch (strong) {
    case 'number':
    case 'currency':
    case 'progress':
    case 'rating':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'date':
    case 'date_range':
    case 'created_time':
    case 'updated_time':
      return 'date';
    case 'select':
    case 'stage':
      return 'select';
    case 'multi_select':
      return 'multi_select';
    case 'url':
      return 'url';
    case 'email':
      return 'email';
    default:
      return 'text';
  }
}

export const TABLE_VIEW_TABS: Array<{ kind: TableViewKind; label: string }> = [
  { kind: 'grid', label: '表格' },
  { kind: 'kanban', label: '看板' },
  { kind: 'calendar', label: '日历' },
  { kind: 'gallery', label: '画廊' },
  { kind: 'gantt', label: '甘特图' },
  { kind: 'form', label: '表单' },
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
