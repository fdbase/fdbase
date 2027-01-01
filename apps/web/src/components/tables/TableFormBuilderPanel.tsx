import { Copy } from 'lucide-react';
import type { FormViewConfig, TableFieldView } from '../../api/types';
import { StrongFieldIcon } from './StrongFieldIcon';

export interface TableFormBuilderPanelProps {
  configDraft: FormViewConfig;
  editableFields: readonly TableFieldView[];
  visibleKeySet: ReadonlySet<string>;
  requiredKeySet: ReadonlySet<string>;
  shareUrl: string;
  onUpdateConfig: (patch: Partial<FormViewConfig>) => void;
  onToggleVisibleField: (key: string) => void;
  onToggleRequiredField: (key: string) => void;
  onCopyShareUrl: () => void;
}

export function TableFormBuilderPanel({
  configDraft,
  editableFields,
  visibleKeySet,
  requiredKeySet,
  shareUrl,
  onUpdateConfig,
  onToggleVisibleField,
  onToggleRequiredField,
  onCopyShareUrl,
}: TableFormBuilderPanelProps) {
  return (
    <aside className="tfv-form-builder" aria-label="表单配置">
      <h3 className="tfv-form-section-title">表单设置</h3>

      <div className="roster-dialog-field">
        <label htmlFor="tfv-cfg-title" className="roster-dialog-label">表单标题</label>
        <input
          id="tfv-cfg-title"
          type="text"
          className="roster-dialog-input"
          value={configDraft.title ?? ''}
          onChange={(e) => onUpdateConfig({ title: e.target.value })}
        />
      </div>

      <div className="roster-dialog-field">
        <label htmlFor="tfv-cfg-desc" className="roster-dialog-label">表单说明</label>
        <textarea
          id="tfv-cfg-desc"
          className="tables-dialog-textarea tfc-prompt-area"
          value={configDraft.description ?? ''}
          onChange={(e) => onUpdateConfig({ description: e.target.value })}
        />
      </div>

      <div className="roster-dialog-field">
        <label htmlFor="tfv-cfg-btn" className="roster-dialog-label">提交按钮文案</label>
        <input
          id="tfv-cfg-btn"
          type="text"
          className="roster-dialog-input"
          value={configDraft.submit_label ?? ''}
          onChange={(e) => onUpdateConfig({ submit_label: e.target.value })}
        />
      </div>

      <label className="tables-dialog-checkbox-row">
        <input
          type="checkbox"
          checked={Boolean(configDraft.allow_public_submit)}
          onChange={(e) => onUpdateConfig({ allow_public_submit: e.target.checked })}
        />
        <span>允许通过公开分享链接匿名提交</span>
      </label>

      {shareUrl ? (
        <div className="tfv-share-link-box">
          <span className="tfv-share-link-url" title={shareUrl}>{shareUrl}</span>
          <button type="button" className="tables-btn-secondary" onClick={onCopyShareUrl}>
            <Copy size={12} strokeWidth={1.8} />
            <span>复制</span>
          </button>
        </div>
      ) : null}

      <div className="tfv-field-toggle-section">
        <span className="roster-dialog-label">可见与必填字段</span>
        <div className="tfv-field-toggle-list">
          {editableFields.map((f) => {
            const shown = visibleKeySet.size === 0 || visibleKeySet.has(f.key);
            const req = f.required || requiredKeySet.has(f.key);
            return (
              <div key={f.id} className="tfv-field-toggle-row">
                <label className="tfv-field-toggle-check">
                  <input
                    type="checkbox"
                    checked={shown}
                    onChange={() => onToggleVisibleField(f.key)}
                  />
                  <StrongFieldIcon field={f} size={12} />
                  <span>{f.name}</span>
                </label>
                <button
                  type="button"
                  className={`tfv-req-pill${req ? ' is-required' : ''}`}
                  disabled={f.required}
                  title={f.required ? '字段本身设为必填' : '切换表单必填'}
                  onClick={() => onToggleRequiredField(f.key)}
                >
                  {req ? '必填' : '选填'}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
