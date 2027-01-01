import { useRef, useState } from 'react';
import {
  BarChart3,
  Bookmark,
  Calendar,
  Check,
  ClipboardList,
  GanttChart,
  Kanban,
  LayoutGrid,
  Lock,
  Plus,
  Save,
  Table2,
  Trash2,
  Unlock,
  User,
} from 'lucide-react';
import type { TableViewConfig, TableViewKind } from '../../api/types';
import { isImeEvent } from '../../hooks/tables/tableContract';
import { Popover } from '../../primitives';

export interface TableSavedViewsPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  savedViews: TableViewConfig[];
  activeViewId: string | null;
  viewLocked: boolean;
  viewOwnerUserId: string | null;
  currentUserId: string | null;
  savingViews: boolean;
  onSelectSavedView: (viewId: string) => void;
  onSaveCurrentView: (customName?: string) => Promise<boolean>;
  onDeleteSavedView: (viewId: string) => Promise<boolean>;
  onToggleViewLock: () => Promise<void>;
  onTogglePersonalView: (currentUserId: string | null) => Promise<void>;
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
    case 'gantt':
      return <GanttChart size={12} strokeWidth={1.8} />;
    case 'form':
      return <ClipboardList size={12} strokeWidth={1.8} />;
    case 'dashboard':
      return <BarChart3 size={12} strokeWidth={1.8} />;
  }
}

export function TableSavedViewsPopover({
  open,
  onOpenChange,
  savedViews,
  activeViewId,
  viewLocked,
  viewOwnerUserId,
  currentUserId,
  savingViews,
  onSelectSavedView,
  onSaveCurrentView,
  onDeleteSavedView,
  onToggleViewLock,
  onTogglePersonalView,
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
        aria-label="管理已保存视图与权限"
        title="已保存视图与视图保护"
      >
        {viewLocked ? (
          <Lock size={12} strokeWidth={1.8} />
        ) : (
          <Bookmark size={13} strokeWidth={1.75} />
        )}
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
                尚未保存自定义视图。可将当前筛选、排序、隐藏列与视图模式保存下来。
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
                        {view.locked ? (
                          <Lock size={11} strokeWidth={1.8} aria-label="已锁定" />
                        ) : null}
                        {view.owner_user_id ? (
                          <User size={11} strokeWidth={1.8} aria-label="个人视图" />
                        ) : null}
                        {isCurrent ? <Check size={12} strokeWidth={2.2} /> : null}
                      </button>
                      <button
                        type="button"
                        className="tables-views-delete-btn"
                        aria-label={`删除视图 ${view.name}`}
                        disabled={savingViews || Boolean(view.locked)}
                        title={view.locked ? '请先解锁再删除' : `删除视图 ${view.name}`}
                        onClick={() => void onDeleteSavedView(view.id)}
                      >
                        <Trash2 size={12} strokeWidth={1.75} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="tfv-view-protect-row">
              <button
                type="button"
                className={`tables-btn-secondary${viewLocked ? ' is-active' : ''}`}
                disabled={savingViews}
                onClick={() => void onToggleViewLock()}
              >
                {viewLocked ? (
                  <Unlock size={12} strokeWidth={1.8} />
                ) : (
                  <Lock size={12} strokeWidth={1.8} />
                )}
                <span>{viewLocked ? '解锁视图' : '锁定视图'}</span>
              </button>
              <button
                type="button"
                className={`tables-btn-secondary${viewOwnerUserId ? ' is-active' : ''}`}
                disabled={savingViews || !currentUserId}
                onClick={() => void onTogglePersonalView(currentUserId)}
              >
                <User size={12} strokeWidth={1.8} />
                <span>{viewOwnerUserId ? '转为共享' : '个人视图'}</span>
              </button>
            </div>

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
                    disabled={savingViews || viewLocked}
                    title={viewLocked ? '已锁定视图，请先解锁' : '更新当前视图配置'}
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
