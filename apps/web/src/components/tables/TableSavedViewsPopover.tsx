import { useRef, useState } from 'react';
import {
  BarChart3,
  Bookmark,
  Calendar,
  Check,
  Kanban,
  LayoutGrid,
  Plus,
  Save,
  Table2,
  Trash2,
} from 'lucide-react';
import type { TableViewConfig, TableViewKind } from '../../api/types';
import { isImeEvent } from '../../hooks/tables/tableContract';
import { Popover } from '../../primitives';

export interface TableSavedViewsPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  savedViews: TableViewConfig[];
  activeViewId: string | null;
  savingViews: boolean;
  onSelectSavedView: (viewId: string) => void;
  onSaveCurrentView: (customName?: string) => Promise<boolean>;
  onDeleteSavedView: (viewId: string) => Promise<boolean>;
}

function renderKindIcon(kind: TableViewKind) {
  switch (kind) {
    case 'grid':
      return <Table2 size={12} strokeWidth={1.8} />;
    case 'kanban':
      return <Kanban size={12} strokeWidth={1.8} />;
    case 'calendar':
      return <Calendar size={12} strokeWidth={1.8} />;
    case 'gallery':
      return <LayoutGrid size={12} strokeWidth={1.8} />;
    case 'dashboard':
      return <BarChart3 size={12} strokeWidth={1.8} />;
  }
}

export function TableSavedViewsPopover({
  open,
  onOpenChange,
  savedViews,
  activeViewId,
  savingViews,
  onSelectSavedView,
  onSaveCurrentView,
  onDeleteSavedView,
}: TableSavedViewsPopoverProps) {
  const [newViewName, setNewViewName] = useState('');
  const viewNameComposingRef = useRef(false);

  const handleSaveNewView = async () => {
    const trimmed = newViewName.trim();
    const ok = await onSaveCurrentView(trimmed || undefined);
    if (ok) setNewViewName('');
  };

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger
        className={`tables-btn-secondary tables-views-trigger${savedViews.length > 0 ? ' is-has-views' : ''}`}
        aria-label="管理已保存视图"
        title="已保存视图"
      >
        <Bookmark size={13} strokeWidth={1.75} />
        <span className="tables-btn-label-md">
          {savedViews.length > 0 ? `视图 (${savedViews.length})` : '视图'}
        </span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={6}>
          <Popover.Popup className="tables-views-popover">
            <div className="tables-popover-section-title">已保存视图</div>
            {savedViews.length === 0 ? (
              <p className="tables-dialog-hint">
                尚未保存自定义视图。可将当前筛选、排序与视图模式保存下来。
              </p>
            ) : (
              <div className="tables-views-list">
                {savedViews.map((view) => {
                  const isCurrent = view.id === activeViewId;
                  return (
                    <div
                      key={view.id}
                      className={`tables-views-row${isCurrent ? ' is-active' : ''}`}
                    >
                      <button
                        type="button"
                        className="tables-views-select-btn"
                        onClick={() => {
                          onSelectSavedView(view.id);
                          onOpenChange(false);
                        }}
                      >
                        {renderKindIcon(view.kind)}
                        <span className="tables-views-row-name">{view.name}</span>
                        {isCurrent ? <Check size={12} strokeWidth={2.2} /> : null}
                      </button>
                      <button
                        type="button"
                        className="tables-views-delete-btn"
                        aria-label={`删除视图 ${view.name}`}
                        disabled={savingViews}
                        onClick={() => void onDeleteSavedView(view.id)}
                      >
                        <Trash2 size={12} strokeWidth={1.75} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="tables-views-save-box">
              <input
                type="text"
                className="tables-popover-input"
                value={newViewName}
                placeholder="新视图名称（留空使用默认）"
                disabled={savingViews}
                onChange={(e) => setNewViewName(e.target.value)}
                onCompositionStart={() => {
                  viewNameComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  viewNameComposingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (isImeEvent(e, viewNameComposingRef)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSaveNewView();
                  }
                }}
              />
              <div className="tables-views-save-actions">
                {activeViewId ? (
                  <button
                    type="button"
                    className="tables-btn-secondary"
                    disabled={savingViews}
                    onClick={() => void onSaveCurrentView()}
                  >
                    <Save size={12} strokeWidth={1.8} />
                    <span>更新当前</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="tables-btn-primary"
                  disabled={savingViews}
                  onClick={() => void handleSaveNewView()}
                >
                  <Plus size={12} strokeWidth={2} />
                  <span>{savingViews ? '保存中…' : '另存视图'}</span>
                </button>
              </div>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
