import { useCallback, useEffect, useState } from 'react';
import { BarChart3, Plus, RefreshCw, Save } from 'lucide-react';
import type {
  DashboardViewConfig,
  DashboardWidgetConfig,
  DashboardWidgetType,
  TableFieldView,
  TableId,
  TableRecordView,
  TableViewConfig,
} from '../../api/types';
import {
  isComputedField,
  isNumericStrongField,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import { Popover } from '../../primitives';
import {
  buildStarterWidgets,
  DASHBOARD_WIDGET_CATALOG,
} from './dashboardCatalog';
import { TableDashboardWidgetCard } from './TableDashboardWidgetCard';

export interface TableDashboardViewProps {
  tableId: TableId;
  fields: TableFieldView[];
  records: TableRecordView[];
  totalRecords: number;
  savedViews: TableViewConfig[];
  dashboardConfig: DashboardViewConfig | null;
  savingViews: boolean;
  onSaveDashboardConfig: (next: DashboardViewConfig) => Promise<boolean>;
  onSelectSavedView: (viewId: string) => void;
}

export function TableDashboardView({
  tableId,
  fields,
  records,
  totalRecords,
  savedViews,
  dashboardConfig,
  savingViews,
  onSaveDashboardConfig,
  onSelectSavedView,
}: TableDashboardViewProps) {
  const [widgets, setWidgets] = useState<DashboardWidgetConfig[]>(() =>
    dashboardConfig?.widgets && dashboardConfig.widgets.length > 0
      ? dashboardConfig.widgets
      : buildStarterWidgets(fields),
  );
  const [addMenuState, setAddMenuState] = useState<'closed' | 'open'>('closed');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (dashboardConfig?.widgets && dashboardConfig.widgets.length > 0) {
      setWidgets(dashboardConfig.widgets);
    } else {
      setWidgets(buildStarterWidgets(fields));
    }
  }, [dashboardConfig, fields, tableId]);

  const handleAddWidget = useCallback(
    (type: DashboardWidgetType) => {
      const meta = DASHBOARD_WIDGET_CATALOG.find((c) => c.type === type);
      const groupable = fields.find((f) => !isComputedField(f));
      const numeric = fields.filter((f) => !isComputedField(f) && isNumericStrongField(f));
      const text = fields.find((f) => resolveStrongFieldType(f) === 'text');
      const next: DashboardWidgetConfig = {
        id: `w-${type}-${Date.now().toString(36)}`,
        type,
        title: meta?.label ?? type,
        span: type === 'view_embed' || type === 'combo' ? 2 : 1,
        group_by_field: groupable?.key,
        metric_field: numeric[0]?.key,
        metric_op: numeric[0] ? 'sum' : 'count',
        x_field: numeric[0]?.key,
        y_field: numeric[1]?.key ?? numeric[0]?.key,
        text_field: text?.key,
        target_value: 100,
      };
      setWidgets((prev) => [...prev, next]);
      setAddMenuState('closed');
    },
    [fields],
  );

  return (
    <div className="tmv-view-shell">
      <div className="tmv-subbar">
        <div className="tmv-subbar-left">
          <BarChart3 size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="tmv-subbar-label">BI 仪表盘</span>
          <span className="tmv-subbar-hint tabular-nums">
            共 {widgets.length} 个组件 · 支持 14 种可视化图表
          </span>
        </div>

        <div className="tmv-subbar-left">
          <Popover.Root
            open={addMenuState === 'open'}
            onOpenChange={(open) => setAddMenuState(open ? 'open' : 'closed')}
          >
            <Popover.Trigger className="tables-btn-secondary">
              <Plus size={12} strokeWidth={1.9} />
              <span>添加组件</span>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side="bottom" align="end" sideOffset={6}>
                <Popover.Popup className="tbd-add-popover">
                  <div className="tables-popover-section-title">选择组件类型（14 种）</div>
                  <div className="tbd-add-grid">
                    {DASHBOARD_WIDGET_CATALOG.map((item) => (
                      <button
                        key={item.type}
                        type="button"
                        className="roster-row-menu-item"
                        onClick={() => handleAddWidget(item.type)}
                      >
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          <button type="button" className="tables-btn-secondary" onClick={() => setReloadTick((n) => n + 1)}>
            <RefreshCw size={12} strokeWidth={1.8} />
            <span>刷新</span>
          </button>

          <button
            type="button"
            className="tables-btn-primary"
            disabled={savingViews}
            onClick={() => void onSaveDashboardConfig({ widgets })}
          >
            <Save size={12} strokeWidth={1.8} />
            <span>{savingViews ? '保存中…' : '保存布局'}</span>
          </button>
        </div>
      </div>

      <div className="tmv-scroll tmv-dash-scroll">
        <div className="tbd-grid" role="region" aria-label="可配置 BI 仪表盘">
          {widgets.map((widget) => (
            <TableDashboardWidgetCard
              key={widget.id}
              tableId={tableId}
              widget={widget}
              fields={fields}
              records={records}
              totalRecords={totalRecords}
              savedViews={savedViews}
              reloadTick={reloadTick}
              onUpdate={(updated) =>
                setWidgets((prev) => prev.map((w) => (w.id === widget.id ? updated : w)))
              }
              onRemove={() => setWidgets((prev) => prev.filter((w) => w.id !== widget.id))}
              onSelectSavedView={onSelectSavedView}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
