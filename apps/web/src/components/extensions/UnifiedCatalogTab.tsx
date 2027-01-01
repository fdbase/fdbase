import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FlaskConical,
  RefreshCw,
} from 'lucide-react';
import {
  getUnifiedExtensionCatalog,
  humanizeApiError,
} from '../../api/client';
import { desktopBridge } from '../../api/desktopBridge';
import type { SpaceId } from '../../api/types';
import { Select } from '../../primitives';
import { DeclarativeCardRenderer } from '../../plugins/DeclarativeCardRenderer';
import { SandboxCanvasFrame } from '../../plugins/SandboxCanvasFrame';
import {
  countExtensionsByDriver,
  filterExtensionsForRole,
  groupExtensionsByUiSlot,
  PLUGIN_CAPABILITY_LABELS,
  PLUGIN_DRIVER_LABELS,
  PLUGIN_DRIVER_ORDER,
  PLUGIN_GRADE_META,
  UI_SLOT_METADATA,
  UI_SLOT_ORDER,
} from '../../plugins/slotRegistry';
import type {
  DeclarativeCardAction,
  PluginDriver,
  PluginGrade,
  UnifiedExtensionEntry,
} from '../../plugins/types';
import { useAppSession, useAppWorkspace } from '../../state/app-store';
import {
  buildMatrixExtractorCardSpec,
  FALLBACK_UNIFIED_CATALOG,
  SANDBOX_BRIDGE_DEMO_SRCDOC,
} from './sandboxDemos';
import { LocalHarnessSection } from './LocalHarnessSection';
import './unified-catalog.css';

type DriverFilter = 'all' | PluginDriver;
type GradeFilter = 'all' | PluginGrade;

type CatalogLoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; usingFallback: boolean; notice?: string }
  | { kind: 'error'; message: string };

const GRADE_FILTERS: readonly GradeFilter[] = ['all', 'G0', 'G1', 'G2', 'G3'];

export interface UnifiedCatalogTabProps {
  onOpenApprovals?: () => void;
}

export function UnifiedCatalogTab({
  onOpenApprovals,
}: UnifiedCatalogTabProps) {
  const { user, resolvedTheme } = useAppSession();
  const { spaces, activeSpaceId } = useAppWorkspace();
  const [selectedSpaceId, setSelectedSpaceId] = useState<SpaceId>(
    activeSpaceId ?? spaces[0]?.id ?? '',
  );
  const [entries, setEntries] = useState<UnifiedExtensionEntry[]>([]);
  const [loadState, setLoadState] = useState<CatalogLoadState>({
    kind: 'loading',
  });
  const [driverFilter, setDriverFilter] = useState<DriverFilter>('all');
  const [gradeFilter, setGradeFilter] = useState<GradeFilter>('all');
  const [benchExpanded, setBenchExpanded] = useState<boolean>(false);
  const [cardFeedback, setCardFeedback] = useState<string | null>(null);

  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const isDesktop = desktopBridge.isDesktopRuntime();

  const effectiveSpaceId = useMemo<SpaceId>(() => {
    if (selectedSpaceId && spaces.some((s) => s.id === selectedSpaceId)) {
      return selectedSpaceId;
    }
    return activeSpaceId ?? spaces[0]?.id ?? '';
  }, [activeSpaceId, selectedSpaceId, spaces]);

  const loadCatalog = useCallback(
    async (spaceId: SpaceId, signal?: AbortSignal) => {
      setLoadState({ kind: 'loading' });
      try {
        const response = await getUnifiedExtensionCatalog(
          spaceId || undefined,
          signal,
        );
        if (signal?.aborted) return;
        const list = Array.isArray(response?.entries) ? response.entries : [];
        setEntries(list);
        setLoadState({ kind: 'ready', usingFallback: false });
      } catch (err) {
        if (signal?.aborted) return;
        setEntries(FALLBACK_UNIFIED_CATALOG.slice());
        setLoadState({
          kind: 'ready',
          usingFallback: true,
          notice: `目录接口暂未响应（${humanizeApiError(err)}），当前展示本地 ADR-0002 标准目录基线。`,
        });
      }
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadCatalog(effectiveSpaceId, controller.signal);
    return () => controller.abort();
  }, [effectiveSpaceId, loadCatalog]);

  const roleVisibleEntries = useMemo(
    () => filterExtensionsForRole(entries, isAdmin),
    [entries, isAdmin],
  );

  const driverCounts = useMemo(
    () => countExtensionsByDriver(roleVisibleEntries),
    [roleVisibleEntries],
  );

  const slotGroups = useMemo(
    () => groupExtensionsByUiSlot(roleVisibleEntries, isAdmin),
    [roleVisibleEntries, isAdmin],
  );

  const filteredEntries = useMemo(
    () =>
      roleVisibleEntries.filter((entry) => {
        if (driverFilter !== 'all' && entry.driver !== driverFilter) {
          return false;
        }
        if (gradeFilter !== 'all' && entry.grade !== gradeFilter) {
          return false;
        }
        return true;
      }),
    [driverFilter, gradeFilter, roleVisibleEntries],
  );

  const matrixCardSpec = useMemo(
    () => buildMatrixExtractorCardSpec(effectiveSpaceId),
    [effectiveSpaceId],
  );

  const sandboxContext = useMemo(
    () => ({
      spaceId: effectiveSpaceId || 'default',
      sourceUri: `fdb://${effectiveSpaceId || 'default'}/file/doc-q4-vendor-contracts`,
      pluginId: 'ext.provenance-canvas',
      slot: 'file_renderer' as const,
    }),
    [effectiveSpaceId],
  );

  const handleCardAction = (action: DeclarativeCardAction) => {
    if (action.intent === 'hitl_write') {
      setCardFeedback(
        `已拦截「${action.label}」并转入宿主 L1 HITL 审批队列，未执行静默写入。`,
      );
      return;
    }
    setCardFeedback(`已响应宿主动作「${action.label}」（只读溯源定位）。`);
  };

  const visibleGradeFilters = isAdmin
    ? GRADE_FILTERS
    : GRADE_FILTERS.filter((grade) => grade !== 'G3');

  return (
    <>
      <div className="ext-header">
        <div>
          <h2 className="ext-heading">统一插件目录</h2>
          <p className="ext-desc">
            按 ADR-0002 统一身份汇总内置、Sidecar、MCP、Skill、Harness 与 Wasm 扩展，呈现 5 大能力槽与 6 大 UI 槽位挂载。
          </p>
        </div>
        <div className="ext-header-actions">
          {spaces.length > 0 ? (
            <div className="ext-select-compact-wrap">
              <Select
                className="ext-select-compact"
                ariaLabel="选择目录所属空间"
                value={effectiveSpaceId}
                onChange={(val) => setSelectedSpaceId(val)}
                options={spaces.map((space) => ({
                  value: space.id,
                  label: space.name,
                }))}
              />
            </div>
          ) : null}
          <button
            type="button"
            className="ext-action-btn"
            disabled={loadState.kind === 'loading'}
            onClick={() => void loadCatalog(effectiveSpaceId)}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            <span>刷新目录</span>
          </button>
        </div>
      </div>

      {loadState.kind === 'ready' && loadState.notice ? (
        <div className="ext-notice" role="status">
          {loadState.notice}
        </div>
      ) : null}

      {loadState.kind === 'error' ? (
        <div className="ext-notice is-error" role="alert">
          {loadState.message}
        </div>
      ) : null}

      {/* Desktop Local Harness Plugins (First-Class Section) */}
      {isDesktop && (driverFilter === 'all' || driverFilter === 'harness') ? (
        <LocalHarnessSection compact />
      ) : null}

      {/* 6 UI Slots Occupancy Summary */}
      <div className="ucat-slot-summary" aria-label="6 大 UI 槽位挂载分布">
        {UI_SLOT_ORDER.map((slotId) => {
          const meta = UI_SLOT_METADATA[slotId];
          const count = slotGroups[slotId].length;
          return (
            <div
              key={slotId}
              className="ucat-slot-cell"
              title={`${meta.label} · ${meta.mountPoint}`}
            >
              <span className="ucat-slot-name">{meta.shortLabel}</span>
              <span className="ucat-slot-count tabular-nums">{count}</span>
            </div>
          );
        })}
      </div>

      {/* Driver & Grade Filters */}
      <div className="ucat-filters">
        <div className="ucat-filter-row">
          <span className="ucat-filter-label">运行载体</span>
          <div className="ucat-chip-group" role="group" aria-label="按运行载体筛选">
            <button
              type="button"
              className={`ucat-chip${driverFilter === 'all' ? ' is-active' : ''}`}
              onClick={() => setDriverFilter('all')}
            >
              <span>全部</span>
              <span className="ucat-chip-count tabular-nums">
                {roleVisibleEntries.length}
              </span>
            </button>
            {PLUGIN_DRIVER_ORDER.map((driver) => (
              <button
                key={driver}
                type="button"
                className={`ucat-chip${driverFilter === driver ? ' is-active' : ''}`}
                onClick={() => setDriverFilter(driver)}
              >
                <span>{PLUGIN_DRIVER_LABELS[driver]}</span>
                <span className="ucat-chip-count tabular-nums">
                  {driverCounts[driver]}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="ucat-filter-row">
          <span className="ucat-filter-label">自由分级</span>
          <div className="ucat-chip-group" role="group" aria-label="按自由度分级筛选">
            {visibleGradeFilters.map((grade) => (
              <button
                key={grade}
                type="button"
                className={`ucat-chip${gradeFilter === grade ? ' is-active' : ''}`}
                onClick={() => setGradeFilter(grade)}
              >
                <span>{grade === 'all' ? '全部' : grade}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Unified Extension Entries List */}
      <div className="ext-card">
        {loadState.kind === 'loading' && entries.length === 0 ? (
          <div className="ext-empty-state">正在加载统一插件目录…</div>
        ) : filteredEntries.length === 0 ? (
          <div className="ext-empty-state">
            当前筛选条件下暂无匹配的插件条目。
          </div>
        ) : (
          filteredEntries.map((entry) => {
            const gradeMeta = PLUGIN_GRADE_META[entry.grade];
            const isG3 = entry.grade === 'G3' || Boolean(entry.admin_only);
            return (
              <div key={entry.id} className="ext-row-stack">
                <div className="ext-row-top">
                  <div className="ext-row-info">
                    <div className="ext-badges">
                      <span
                        className={`ucat-grade-pill${isG3 ? ' is-admin' : ''}`}
                        title={gradeMeta?.summary}
                      >
                        {entry.grade}
                      </span>
                      <span className="ext-row-title">{entry.name}</span>
                      <span className="ext-mono-badge">
                        {PLUGIN_DRIVER_LABELS[entry.driver] ?? entry.driver}
                      </span>
                      <span className="ext-mono-badge">{entry.id}</span>
                      {entry.version ? (
                        <span className="ext-pill tabular-nums">
                          v{entry.version}
                        </span>
                      ) : null}
                      <span
                        className={`ext-pill${entry.enabled ? ' is-ok' : ''}`}
                      >
                        {entry.enabled ? '已启用' : '已停用'}
                      </span>
                    </div>
                    {entry.description ? (
                      <span className="ext-row-sub">{entry.description}</span>
                    ) : null}
                  </div>
                </div>

                <div className="ucat-meta-groups">
                  <div className="ucat-meta-line">
                    <span className="ucat-meta-key">能力槽</span>
                    {entry.capabilities.length > 0 ? (
                      entry.capabilities.map((cap) => (
                        <span key={cap} className="ext-pill">
                          {PLUGIN_CAPABILITY_LABELS[cap] ?? cap}
                        </span>
                      ))
                    ) : (
                      <span className="ext-row-sub">—</span>
                    )}
                  </div>
                  <div className="ucat-meta-line">
                    <span className="ucat-meta-key">UI 槽位</span>
                    {entry.ui_slots.length > 0 ? (
                      entry.ui_slots.map((slot) => (
                        <span
                          key={slot}
                          className="ucat-slot-tag"
                          title={UI_SLOT_METADATA[slot]?.description}
                        >
                          {UI_SLOT_METADATA[slot]?.shortLabel ?? slot}
                        </span>
                      ))
                    ) : (
                      <span className="ext-row-sub">无 UI 挂载</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Collapsible UI Slots Sandbox Verification Bench */}
      <section className="ucat-bench" aria-label="UI 槽位沙箱验证台">
        <button
          type="button"
          className="ucat-bench-toggle"
          aria-expanded={benchExpanded}
          onClick={() => setBenchExpanded((prev) => !prev)}
        >
          <span className="ucat-bench-heading">
            {benchExpanded ? (
              <ChevronDown size={15} strokeWidth={1.75} />
            ) : (
              <ChevronRight size={15} strokeWidth={1.75} />
            )}
            <FlaskConical size={15} strokeWidth={1.75} />
            <span>UI 槽位沙箱验证台</span>
          </span>
          <span className="ucat-bench-sub">
            G1 声明式卡片 + G2 @fdbase/ui-bridge 隔离画布实测
          </span>
        </button>

        {benchExpanded ? (
          <div className="ucat-bench-body">
            <div className="ucat-bench-section">
              <div className="ucat-bench-section-head">
                <span className="ucat-bench-label">
                  G1 声明式 UI 卡片预览（Chat Artifact 槽）
                </span>
                <span className="ext-mono-badge">DeclarativeCardRenderer</span>
              </div>
              <DeclarativeCardRenderer
                spec={matrixCardSpec}
                onAction={handleCardAction}
              />
              {cardFeedback ? (
                <div className="ucat-bench-feedback" role="status">
                  {cardFeedback}
                </div>
              ) : null}
            </div>

            <div className="ucat-bench-section">
              <div className="ucat-bench-section-head">
                <span className="ucat-bench-label">
                  G2 @fdbase/ui-bridge 隔离沙箱画布预览（File 渲染槽）
                </span>
                <span className="ext-mono-badge">SandboxCanvasFrame</span>
              </div>
              <SandboxCanvasFrame
                title="G2 @fdbase/ui-bridge 沙箱验证画布"
                srcDoc={SANDBOX_BRIDGE_DEMO_SRCDOC}
                context={sandboxContext}
                resolvedTheme={resolvedTheme}
                onOpenApprovals={onOpenApprovals}
              />
            </div>
          </div>
        ) : null}
      </section>
    </>
  );
}
