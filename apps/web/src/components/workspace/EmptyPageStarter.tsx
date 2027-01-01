import { Table2, Upload } from 'lucide-react';
import type { WorkspacePageTemplate } from '../../api/workspaceTypes';
import { renderWorkspaceOptionIcon } from './workspaceOptionIcon';
import './workspace-create.css';

export interface EmptyPageStarterProps {
  visible: boolean;
  templates: readonly WorkspacePageTemplate[];
  tablesEnabled: boolean;
  busy?: boolean;
  onApplyTemplate: (template: WorkspacePageTemplate) => void;
  onConvertToTable?: () => void;
  onUploadFile?: () => void;
}

export function EmptyPageStarter({
  visible, templates, tablesEnabled, busy = false, onApplyTemplate, onConvertToTable, onUploadFile,
}: EmptyPageStarterProps) {
  if (!visible) return null;
  return (
    <section className="ws-empty-starter" aria-label="空白文档快捷起步" data-testid="empty-page-starter">
      <div className="ws-empty-starter-header">
        <span className="ws-empty-starter-prompt">从空白开始写作，或选用起步模板与内容类型</span>
      </div>
      {templates.length > 0 ? (
        <div className="ws-empty-starter-grid" role="group" aria-label="起步模板">
          {templates.map((tpl) => {
            const title = tpl.title_zh || tpl.title_en;
            const desc = tpl.description_zh || tpl.description_en;
            return (
              <button
                key={tpl.id}
                type="button"
                className="ws-empty-starter-card"
                disabled={busy}
                data-testid={`empty-starter-template-${tpl.id}`}
                onClick={() => onApplyTemplate(tpl)}
              >
                <span className="ws-empty-starter-card-top">
                  <span className="ws-empty-starter-icon" aria-hidden="true">{renderWorkspaceOptionIcon(tpl.icon, 14)}</span>
                  <span className="ws-empty-starter-title">{title}</span>
                </span>
                {desc ? <span className="ws-empty-starter-desc">{desc}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}
      {(tablesEnabled && onConvertToTable) || onUploadFile ? (
        <div className="ws-empty-starter-actions" role="group" aria-label="切换或导入内容">
          {tablesEnabled && onConvertToTable ? (
            <button type="button" className="ws-empty-starter-chip" disabled={busy} data-testid="empty-starter-convert-table" onClick={onConvertToTable}>
              <Table2 size={14} strokeWidth={1.75} aria-hidden="true" /><span>转为多维表格</span>
            </button>
          ) : null}
          {onUploadFile ? (
            <button type="button" className="ws-empty-starter-chip" disabled={busy} data-testid="empty-starter-upload-file" onClick={onUploadFile}>
              <Upload size={14} strokeWidth={1.75} aria-hidden="true" /><span>上传文件</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
