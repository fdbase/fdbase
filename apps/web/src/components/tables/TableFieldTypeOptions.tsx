import type {
  StrongFieldType,
  TableFieldView,
  TableSummary,
} from '../../api/types';
import type { FieldOptionsDraftPatch } from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';
import { TableFieldAdvancedOptions } from './TableFieldAdvancedOptions';

export interface TableFieldTypeOptionsProps {
  strongType: StrongFieldType;
  optionsPatch: FieldOptionsDraftPatch;
  existingFields: readonly TableFieldView[];
  tables: readonly TableSummary[];
  disabled: boolean;
  composingRef: { current: boolean };
  onChangePatch: (patch: FieldOptionsDraftPatch) => void;
}

const CURRENCY_OPTIONS = [
  { value: 'CNY', label: '人民币 CNY (¥)' },
  { value: 'USD', label: '美元 USD ($)' },
  { value: 'EUR', label: '欧元 EUR (€)' },
  { value: 'GBP', label: '英镑 GBP (£)' },
  { value: 'JPY', label: '日元 JPY (¥)' },
  { value: 'HKD', label: '港元 HKD (HK$)' },
];

const RATING_ICON_OPTIONS = [
  { value: 'star', label: '星标 (Star)' },
  { value: 'heart', label: '红心 (Heart)' },
  { value: 'flame', label: '热度 (Flame)' },
];

const BARCODE_FORMAT_OPTIONS = [
  { value: 'code128', label: 'Code 128 条形码' },
  { value: 'qr', label: 'QR 二维码' },
  { value: 'ean13', label: 'EAN-13 商品码' },
];

export function TableFieldTypeOptions({
  strongType,
  optionsPatch,
  existingFields,
  tables,
  disabled,
  composingRef,
  onChangePatch,
}: TableFieldTypeOptionsProps) {
  if (strongType === 'select' || strongType === 'multi_select' || strongType === 'stage') {
    return (
      <div className="roster-dialog-field">
        <label htmlFor="tbl-field-choices" className="roster-dialog-label">
          {strongType === 'stage' ? '阶段步骤（按顺序逗号分隔）' : '选项列表（逗号分隔）'}
        </label>
        <input
          id="tbl-field-choices"
          type="text"
          className="roster-dialog-input"
          value={optionsPatch.choices ?? ''}
          placeholder={strongType === 'stage' ? '例如：立项, 设计, 开发, 验收' : '例如：待办, 进行中, 已完成'}
          onChange={(e) => onChangePatch({ choices: e.target.value })}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
          disabled={disabled}
        />
      </div>
    );
  }

  if (strongType === 'currency') {
    return (
      <div className="tfc-opt-grid-2">
        <div className="roster-dialog-field">
          <label className="roster-dialog-label">币种</label>
          <Select
            ariaLabel="货币币种"
            value={optionsPatch.currency_code ?? 'CNY'}
            onChange={(v) => onChangePatch({ currency_code: v })}
            options={CURRENCY_OPTIONS}
            disabled={disabled}
          />
        </div>
        <div className="roster-dialog-field">
          <label htmlFor="tbl-opt-prec" className="roster-dialog-label">小数位数 (0-8)</label>
          <input
            id="tbl-opt-prec"
            type="number"
            min={0}
            max={8}
            className="roster-dialog-input"
            value={String(optionsPatch.precision ?? 2)}
            onChange={(e) => onChangePatch({ precision: Number(e.target.value) })}
            disabled={disabled}
          />
        </div>
      </div>
    );
  }

  if (strongType === 'progress') {
    return (
      <>
        <div className="tfc-opt-grid-2">
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-min" className="roster-dialog-label">最小值</label>
            <input
              id="tbl-opt-min"
              type="number"
              className="roster-dialog-input"
              value={String(optionsPatch.min ?? 0)}
              onChange={(e) => onChangePatch({ min: Number(e.target.value) })}
              disabled={disabled}
            />
          </div>
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-max" className="roster-dialog-label">最大值</label>
            <input
              id="tbl-opt-max"
              type="number"
              className="roster-dialog-input"
              value={String(optionsPatch.max ?? 100)}
              onChange={(e) => onChangePatch({ max: Number(e.target.value) })}
              disabled={disabled}
            />
          </div>
        </div>
        <label className="tables-dialog-checkbox-row">
          <input
            type="checkbox"
            checked={optionsPatch.show_percent !== false}
            onChange={(e) => onChangePatch({ show_percent: e.target.checked })}
            disabled={disabled}
          />
          <span>以百分比格式显示进度</span>
        </label>
      </>
    );
  }

  if (strongType === 'rating') {
    return (
      <div className="tfc-opt-grid-2">
        <div className="roster-dialog-field">
          <label htmlFor="tbl-opt-rmax" className="roster-dialog-label">最高分 (1-10)</label>
          <input
            id="tbl-opt-rmax"
            type="number"
            min={1}
            max={10}
            className="roster-dialog-input"
            value={String(optionsPatch.max ?? 5)}
            onChange={(e) => onChangePatch({ max: Number(e.target.value) })}
            disabled={disabled}
          />
        </div>
        <div className="roster-dialog-field">
          <label className="roster-dialog-label">图标样式</label>
          <Select
            ariaLabel="评分图标"
            value={optionsPatch.icon ?? 'star'}
            onChange={(v) => onChangePatch({ icon: v })}
            options={RATING_ICON_OPTIONS}
            disabled={disabled}
          />
        </div>
      </div>
    );
  }

  if (strongType === 'barcode') {
    return (
      <div className="roster-dialog-field">
        <label className="roster-dialog-label">条码格式</label>
        <Select
          ariaLabel="条码格式"
          value={optionsPatch.format ?? 'code128'}
          onChange={(v) => onChangePatch({ format: v })}
          options={BARCODE_FORMAT_OPTIONS}
          disabled={disabled}
        />
      </div>
    );
  }

  if (strongType === 'member') {
    return (
      <label className="tables-dialog-checkbox-row">
        <input
          type="checkbox"
          checked={Boolean(optionsPatch.multiple)}
          onChange={(e) => onChangePatch({ multiple: e.target.checked })}
          disabled={disabled}
        />
        <span>允许选择多个成员</span>
      </label>
    );
  }

  if (strongType === 'relation' || strongType === 'bi_relation') {
    return (
      <>
        <div className="roster-dialog-field">
          <label className="roster-dialog-label">关联目标表</label>
          {tables.length > 0 ? (
            <Select
              ariaLabel="关联目标表"
              value={optionsPatch.target_table_id ?? ''}
              onChange={(v) => onChangePatch({ target_table_id: v })}
              options={[
                { value: '', label: '请选择目标表…' },
                ...tables.map((t) => ({ value: t.id, label: t.name })),
              ]}
              disabled={disabled}
            />
          ) : (
            <input
              type="text"
              className="roster-dialog-input"
              value={optionsPatch.target_table_id ?? ''}
              placeholder="输入目标表 UUID"
              onChange={(e) => onChangePatch({ target_table_id: e.target.value })}
              disabled={disabled}
            />
          )}
        </div>
        {strongType === 'bi_relation' ? (
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-rev" className="roster-dialog-label">
              目标表反向关联字段 Key（可选）
            </label>
            <input
              id="tbl-opt-rev"
              type="text"
              className="roster-dialog-input"
              value={optionsPatch.reverse_field_key ?? ''}
              placeholder="留空自动生成反向关联列"
              onChange={(e) => onChangePatch({ reverse_field_key: e.target.value })}
              disabled={disabled}
            />
          </div>
        ) : null}
        <label className="tables-dialog-checkbox-row">
          <input
            type="checkbox"
            checked={optionsPatch.multiple !== false}
            onChange={(e) => onChangePatch({ multiple: e.target.checked })}
            disabled={disabled}
          />
          <span>允许多条关联记录</span>
        </label>
      </>
    );
  }

  return (
    <TableFieldAdvancedOptions
      strongType={strongType}
      optionsPatch={optionsPatch}
      existingFields={existingFields}
      disabled={disabled}
      composingRef={composingRef}
      onChangePatch={onChangePatch}
    />
  );
}
