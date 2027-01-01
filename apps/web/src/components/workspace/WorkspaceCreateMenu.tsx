import type { WorkspaceCreateNodeOption } from '../../api/workspaceTypes';
import { renderWorkspaceOptionIcon } from './workspaceOptionIcon';

export interface WorkspaceCreateMenuProps {
  options: readonly WorkspaceCreateNodeOption[];
  canCreateTable: boolean;
  busy?: boolean;
  onCreatePage: () => void;
  onCreateTable: () => void;
  onUploadFile: () => void;
  onCreateExtension: (option: WorkspaceCreateNodeOption) => void;
}

export function WorkspaceCreateMenu({
  options, canCreateTable, busy = false, onCreatePage, onCreateTable, onUploadFile, onCreateExtension,
}: WorkspaceCreateMenuProps) {
  const visible = options.filter((opt) => opt.create_mode !== 'instant_table' || canCreateTable);
  const coreOptions = visible.filter((opt) => opt.group === 'core');
  const extensionOptions = visible.filter((opt) => opt.group === 'extension');

  const handleSelect = (option: WorkspaceCreateNodeOption) => {
    if (option.create_mode === 'instant_page') onCreatePage();
    else if (option.create_mode === 'instant_table') onCreateTable();
    else if (option.create_mode === 'upload_file') onUploadFile();
    else onCreateExtension(option);
  };

  const renderOption = (option: WorkspaceCreateNodeOption) => {
    const label = option.title_zh || option.title_en;
    const desc = option.description_zh || option.description_en;
    return (
      <button
        key={`${option.provider_plugin}:${option.node_kind}`}
        type="button"
        className="ws-create-menu-item"
        disabled={busy}
        data-testid={`ws-create-opt-${option.create_mode}-${option.node_kind}`}
        onClick={() => handleSelect(option)}
      >
        <span className="ws-create-menu-icon" aria-hidden="true">{renderWorkspaceOptionIcon(option.icon, 15)}</span>
        <span className="ws-create-menu-text">
          <span className="ws-create-menu-label">{label}</span>
          {desc ? <span className="ws-create-menu-desc">{desc}</span> : null}
        </span>
      </button>
    );
  };

  if (coreOptions.length === 0 && extensionOptions.length === 0) {
    return <div className="ws-create-menu-empty" data-testid="workspace-create-menu">当前空间暂无可新建的节点类型</div>;
  }
  return (
    <div className="ws-create-menu" data-testid="workspace-create-menu">
      {coreOptions.map(renderOption)}
      {coreOptions.length > 0 && extensionOptions.length > 0 ? <div className="ws-create-menu-sep" role="separator" /> : null}
      {extensionOptions.length > 0 ? <div className="ws-create-menu-group-label">扩展节点</div> : null}
      {extensionOptions.map(renderOption)}
    </div>
  );
}
