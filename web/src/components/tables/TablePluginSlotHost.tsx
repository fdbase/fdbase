import { AlertTriangle, Blocks, Plug, RotateCcw, Smartphone } from "lucide-react";
import {
  Component,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ErrorInfo,
  type ReactNode,
} from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { IFRAME_SANDBOX_ATTR, validateIframeEntryUrl } from "@/shell/iframe-security";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import { TrustedEsmMountBoundary } from "@/shell/TrustedEsmMountBoundary";
import type { TableField, TableRecord, TableSummary } from "@/types";

import {
  type TableDataSourceContribution,
  type TableFieldRendererContribution,
  type TablePluginSlotContribution,
  type TablePluginSlotKind,
  type TablePluginSlotQuery,
  TablePluginSlotRegistry,
  type TableRecordSidebarContribution,
  type TableViewSlotContribution,
  tablePluginSlotRegistry,
} from "./table-plugin-slots";

export const TABLE_PLUGIN_MOBILE_BREAKPOINT_PX = 768;

/**
 * Pure predicate returning true when the viewport is narrower than 768px
 * (mobile graceful degradation boundary for heavy desktop Tier 1.5 ESM plugins).
 */
export function isMobileTableViewport(viewportWidth?: number): boolean {
  if (typeof viewportWidth === "number" && Number.isFinite(viewportWidth)) {
    return viewportWidth < TABLE_PLUGIN_MOBILE_BREAKPOINT_PX;
  }
  if (typeof window === "undefined") {
    return false;
  }
  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia(`(max-width: ${TABLE_PLUGIN_MOBILE_BREAKPOINT_PX - 1}px)`);
    if (mq && typeof mq.matches === "boolean") {
      return mq.matches;
    }
  }
  return typeof window.innerWidth === "number"
    ? window.innerWidth < TABLE_PLUGIN_MOBILE_BREAKPOINT_PX
    : false;
}

export function useIsCompactTableViewport(viewportWidthOverride?: number): boolean {
  const [browserIsMobile, setBrowserIsMobile] = useState<boolean>(() => isMobileTableViewport());

  useEffect(() => {
    if (typeof viewportWidthOverride === "number" || typeof window === "undefined") {
      return;
    }
    const update = () => {
      setBrowserIsMobile(isMobileTableViewport());
    };
    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(max-width: ${TABLE_PLUGIN_MOBILE_BREAKPOINT_PX - 1}px)`)
        : null;
    if (mq && typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [viewportWidthOverride]);

  if (typeof viewportWidthOverride === "number" && Number.isFinite(viewportWidthOverride)) {
    return viewportWidthOverride < TABLE_PLUGIN_MOBILE_BREAKPOINT_PX;
  }
  return browserIsMobile;
}

/**
 * Zero-overhead external store subscription for a single in-table plugin slot kind.
 * When no plugins are registered in the registry, returns a shared frozen empty array.
 */
const EMPTY_TABLE_SLOTS: ReadonlyArray<TablePluginSlotContribution> = Object.freeze([]);

export function useTablePluginViewSelection(tableId: string) {
  const [selection, setSelection] = useState<{ tableId: string; id: string | null }>({
    tableId,
    id: null,
  });
  const activePluginViewId = selection.tableId === tableId ? selection.id : null;
  const setActivePluginViewId = (id: string | null) => setSelection({ tableId, id });
  return { activePluginViewId, setActivePluginViewId };
}

export function useTablePluginSlots<K extends TablePluginSlotKind>(
  slot: K,
  query?: TablePluginSlotQuery,
  registry: TablePluginSlotRegistry = tablePluginSlotRegistry,
): ReadonlyArray<Extract<TablePluginSlotContribution, { slot: K }>> {
  const snapshot = useSyncExternalStore(
    (listener) => registry.subscribe(listener),
    () => registry.getSnapshot(),
    () => registry.getSnapshot(),
  );

  const fieldType = query?.fieldType;
  const provider = query?.provider;
  const renderMode = query?.renderMode;
  const viewKind = query?.viewKind;

  return useMemo(() => {
    if (snapshot.count === 0) {
      return EMPTY_TABLE_SLOTS as ReadonlyArray<Extract<TablePluginSlotContribution, { slot: K }>>;
    }
    return registry.getBySlot(slot, { fieldType, provider, renderMode, viewKind });
  }, [fieldType, provider, registry, renderMode, slot, snapshot, viewKind]);
}

export interface TablePluginSlotErrorBoundaryProps {
  pluginLabel: string;
  slotKind: TablePluginSlotKind;
  resetKey?: string;
  compact?: boolean;
  errorTitle: string;
  errorDescription: string;
  retryLabel: string;
  fallback?: ReactNode;
  children: ReactNode;
}

interface TablePluginSlotErrorBoundaryState {
  error: Error | null;
  prevResetKey?: string;
}

/**
 * Local React ErrorBoundary isolating in-table plugin faults so a throwing Tier 1/1.5/2
 * contribution can never white-screen the host table view.
 */
export class TablePluginSlotErrorBoundary extends Component<
  TablePluginSlotErrorBoundaryProps,
  TablePluginSlotErrorBoundaryState
> {
  state: TablePluginSlotErrorBoundaryState = {
    error: null,
    prevResetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(error: Error): Partial<TablePluginSlotErrorBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(
    props: TablePluginSlotErrorBoundaryProps,
    state: TablePluginSlotErrorBoundaryState,
  ): Partial<TablePluginSlotErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return { error: null, prevResetKey: props.resetKey };
    }
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn(
      `[FDBase TablePluginSlotHost] Isolated error in ${this.props.slotKind} (${this.props.pluginLabel}):`,
      error,
      info.componentStack,
    );
  }

  private handleRetry = () => {
    this.setState({ error: null });
  };

  render() {
    if (!this.state.error) {
      return this.props.children;
    }

    if (this.props.compact) {
      if (this.props.fallback !== undefined) {
        return (
          <span
            data-table-plugin-error={this.props.slotKind}
            className="inline-flex min-w-0 items-center gap-1"
          >
            {this.props.fallback}
          </span>
        );
      }
      return (
        <span
          role="alert"
          data-table-plugin-error={this.props.slotKind}
          className="inline-flex items-center gap-1 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]"
        >
          <AlertTriangle
            className="h-3 w-3 shrink-0"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <span className="truncate">{this.props.errorTitle}</span>
        </span>
      );
    }

    return (
      <div data-table-plugin-error={this.props.slotKind} className="space-y-2.5">
        <ToneAlert
          tone="warning"
          title={this.props.errorTitle}
          action={
            <ToneButton variant="secondary" size="xs" onClick={this.handleRetry}>
              <RotateCcw className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {this.props.retryLabel}
            </ToneButton>
          }
        >
          {this.props.errorDescription}
        </ToneAlert>
        {this.props.fallback}
      </div>
    );
  }
}

export interface TablePluginSlotContext {
  tableId?: string;
  spaceSlug?: string;
  tableDetail?: TableSummary | null;
  field?: TableField;
  fields?: TableField[];
  record?: TableRecord;
  records?: TableRecord[];
  value?: unknown;
  onOpenRecordDetail?: (record: TableRecord) => void;
  onRefreshTable?: () => void;
  onOpenTakeover?: () => void;
}

export interface TablePluginSlotHostProps {
  slot: TablePluginSlotKind;
  query?: TablePluginSlotQuery;
  contributionId?: string;
  registry?: TablePluginSlotRegistry;
  context?: TablePluginSlotContext;
  /** Built-in view/cell rendered when no plugin matches, on mobile `<768px` degradation, or after an isolated fault. */
  fallback?: ReactNode;
  /** Optional explicit viewport width (px) for deterministic mobile degradation testing. */
  viewportWidth?: number;
  className?: string;
}

function shouldDegradeContributionOnMobile(contribution: TablePluginSlotContribution): boolean {
  if (contribution.renderMode === "trusted_esm") {
    return true;
  }
  if (contribution.slot === "table.view" && contribution.renderMode === "sandboxed_iframe") {
    return true;
  }
  return Boolean(contribution.mobileFallback);
}

function renderSingleContribution(
  contribution: TablePluginSlotContribution,
  context: TablePluginSlotContext,
  unsupportedIframeMessage: string,
): ReactNode {
  if (contribution.slot === "table.fieldRenderer") {
    const fieldContrib = contribution as TableFieldRendererContribution;
    if (typeof fieldContrib.renderCell === "function" && context.field && context.record) {
      return fieldContrib.renderCell({
        field: context.field,
        record: context.record,
        value: context.value,
      }) as ReactNode;
    }
    return null;
  }

  if (contribution.slot === "table.view") {
    const viewContrib = contribution as TableViewSlotContribution;
    if (typeof viewContrib.renderView === "function") {
      return viewContrib.renderView({
        tableId: context.tableId ?? "",
        spaceSlug: context.spaceSlug ?? "",
        tableDetail: context.tableDetail ?? null,
        fields: context.fields ?? [],
        records: context.records ?? [],
        onOpenRecordDetail: context.onOpenRecordDetail,
      }) as ReactNode;
    }
    if (viewContrib.renderMode === "trusted_esm") {
      const esmResult = shellPluginRegistry
        .getTrustedEsmLoadResults()
        .get(viewContrib.pluginId);
      if (esmResult?.status === "loaded") {
        return (
          <TrustedEsmMountBoundary
            pluginId={viewContrib.pluginId}
            loadResult={esmResult}
            mountProps={{
              slotId: viewContrib.id,
              slotKind: "table.view",
              spaceSlug: context.spaceSlug ?? "",
              context: {
                tableId: context.tableId ?? "",
                tableDetail: context.tableDetail ?? null,
                fields: context.fields ?? [],
                records: context.records ?? [],
                onOpenRecordDetail: context.onOpenRecordDetail,
                onRefreshTable: context.onRefreshTable,
              },
            }}
          />
        );
      }
    }
    if (viewContrib.renderMode === "sandboxed_iframe") {
      const safeUrl = validateIframeEntryUrl(
        viewContrib.entryUrl,
        viewContrib.allowedIframeOrigins,
      );
      if (!safeUrl) {
        return <ToneAlert tone="warning">{unsupportedIframeMessage}</ToneAlert>;
      }
      return (
        <iframe
          title={viewContrib.label}
          src={safeUrl}
          sandbox={IFRAME_SANDBOX_ATTR}
          referrerPolicy="no-referrer"
          className="h-[520px] w-full rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
        />
      );
    }
    return (
      <ToneCard radius="lg" className="space-y-2 p-4">
        <div className="flex items-center gap-2">
          <Blocks
            className="h-4 w-4 text-[var(--tone-ink-muted)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
            {viewContrib.label}
          </span>
          <ToneBadge tone="neutral">{viewContrib.renderMode}</ToneBadge>
        </div>
      </ToneCard>
    );
  }

  if (contribution.slot === "table.recordSidebar") {
    const sidebarContrib = contribution as TableRecordSidebarContribution;
    if (typeof sidebarContrib.renderSidebar === "function" && context.record) {
      return sidebarContrib.renderSidebar({
        tableId: context.tableId ?? "",
        spaceSlug: context.spaceSlug ?? "",
        record: context.record,
        fields: context.fields ?? [],
      }) as ReactNode;
    }
    if (sidebarContrib.renderMode === "sandboxed_iframe") {
      const safeUrl = validateIframeEntryUrl(
        sidebarContrib.entryUrl,
        sidebarContrib.allowedIframeOrigins,
      );
      if (!safeUrl) {
        return <ToneAlert tone="warning">{unsupportedIframeMessage}</ToneAlert>;
      }
      return (
        <iframe
          title={sidebarContrib.title || sidebarContrib.label}
          src={safeUrl}
          sandbox={IFRAME_SANDBOX_ATTR}
          referrerPolicy="no-referrer"
          className="h-64 w-full rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
        />
      );
    }
    return (
      <ToneCard radius="md" className="space-y-1 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
            {sidebarContrib.title || sidebarContrib.label}
          </span>
          <ToneBadge tone="neutral">{sidebarContrib.renderMode}</ToneBadge>
        </div>
      </ToneCard>
    );
  }

  const dsContrib = contribution as TableDataSourceContribution;
  if (typeof dsContrib.renderDataSource === "function") {
    return dsContrib.renderDataSource({
      tableId: context.tableId ?? "",
      spaceSlug: context.spaceSlug ?? "",
      tableDetail: context.tableDetail ?? null,
      onRefreshTable: context.onRefreshTable,
      onOpenTakeover: context.onOpenTakeover,
    }) as ReactNode;
  }
  return (
    <div
      data-datasource-provider={dsContrib.provider}
      className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-[length:var(--tone-text-xs)]"
    >
      <div className="flex items-center gap-2">
        <Plug
          className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
        <span className="font-medium text-[var(--tone-ink)]">{dsContrib.label}</span>
        <ToneBadge tone="info">{dsContrib.provider}</ToneBadge>
        {dsContrib.backingMode && <ToneBadge tone="neutral">{dsContrib.backingMode}</ToneBadge>}
      </div>
    </div>
  );
}

/**
 * Isolated host mounting point for the 4 canonical in-table plugin slots:
 *  - `table.fieldRenderer`
 *  - `table.view`
 *  - `table.recordSidebar`
 *  - `table.dataSource`
 *
 * Guarantees zero overhead when no plugins are registered, per-plugin ErrorBoundary fault
 * isolation (never white-screens), and `<768px` automatic fallback to built-in views.
 */
export function TablePluginSlotHost({
  slot,
  query,
  contributionId,
  registry = tablePluginSlotRegistry,
  context = {},
  fallback = null,
  viewportWidth,
  className,
}: TablePluginSlotHostProps) {
  const { toneLocale, t } = useI18n();
  const isMobile = useIsCompactTableViewport(viewportWidth);
  const allMatches = useTablePluginSlots(slot, query, registry);

  const matches = useMemo(() => {
    if (!contributionId) return allMatches;
    return allMatches.filter((entry) => entry.id === contributionId);
  }, [allMatches, contributionId]);

  // Zero-overhead fast path when no plugins are registered for this slot
  if (matches.length === 0) {
    return <>{fallback}</>;
  }

  const isCellSlot = slot === "table.fieldRenderer";
  const activeMatches = isCellSlot || slot === "table.view" ? [matches[0]!] : matches;

  // Mobile (<768px) graceful degradation for desktop-only Tier 1.5 ESM plugins
  if (isMobile && activeMatches.every((entry) => shouldDegradeContributionOnMobile(entry))) {
    const primary = activeMatches[0]!;
    if (isCellSlot) {
      return <>{fallback}</>;
    }
    return (
      <div data-table-plugin-mobile-fallback={slot} className={toneCn("space-y-2.5", className)}>
        {slot === "table.view" && (
          <ToneAlert
            tone="info"
            locale={toneLocale}
            title={t("tables.pluginSlot.mobileFallbackTitle")}
          >
            <span className="inline-flex items-center gap-1.5">
              <Smartphone
                className="h-3.5 w-3.5 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{t("tables.pluginSlot.mobileFallbackNotice", { label: primary.label })}</span>
            </span>
          </ToneAlert>
        )}
        {fallback}
      </div>
    );
  }

  if (isCellSlot) {
    const entry = activeMatches[0]!;
    if (isMobile && shouldDegradeContributionOnMobile(entry)) {
      return <>{fallback}</>;
    }
    const rendered = (
      <TablePluginSlotErrorBoundary
        pluginLabel={entry.label}
        slotKind={slot}
        resetKey={`${entry.id}:${context.record?.id ?? ""}:${context.field?.field_key ?? ""}`}
        compact
        errorTitle={t("tables.pluginSlot.errorTitle", { label: entry.label })}
        errorDescription={t("tables.pluginSlot.errorDesc")}
        retryLabel={t("tables.pluginSlot.retry")}
        fallback={fallback}
      >
        <SlotContributionRenderer
          contribution={entry}
          context={context}
          fallback={fallback}
          unsupportedIframeMessage={t("tables.pluginSlot.unsupportedIframe")}
        />
      </TablePluginSlotErrorBoundary>
    );
    return rendered;
  }

  return (
    <div data-table-plugin-slot={slot} className={toneCn("space-y-2.5", className)}>
      {activeMatches.map((entry) => {
        if (isMobile && shouldDegradeContributionOnMobile(entry)) {
          return null;
        }
        return (
          <TablePluginSlotErrorBoundary
            key={entry.id}
            pluginLabel={entry.label}
            slotKind={slot}
            resetKey={`${entry.id}:${context.tableId ?? ""}:${context.record?.id ?? ""}`}
            errorTitle={t("tables.pluginSlot.errorTitle", { label: entry.label })}
            errorDescription={t("tables.pluginSlot.errorDesc")}
            retryLabel={t("tables.pluginSlot.retry")}
            fallback={slot === "table.view" ? fallback : undefined}
          >
            <SlotContributionRenderer
              contribution={entry}
              context={context}
              fallback={fallback}
              unsupportedIframeMessage={t("tables.pluginSlot.unsupportedIframe")}
            />
          </TablePluginSlotErrorBoundary>
        );
      })}
    </div>
  );
}

function SlotContributionRenderer({
  contribution,
  context,
  fallback,
  unsupportedIframeMessage,
}: {
  contribution: TablePluginSlotContribution;
  context: TablePluginSlotContext;
  fallback?: ReactNode;
  unsupportedIframeMessage: string;
}) {
  const rendered = renderSingleContribution(contribution, context, unsupportedIframeMessage);
  if (rendered === null || rendered === undefined) {
    return <>{fallback}</>;
  }
  return <>{rendered}</>;
}
