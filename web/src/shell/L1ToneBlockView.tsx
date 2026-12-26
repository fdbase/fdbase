import { type ReactNode, useCallback, useMemo, useState } from "react";

import { shellPluginRegistry } from "@/shell/plugin-registry";
import { ToneChartBlock } from "@/shell/tone-blocks-charts";
import {
  ToneActionButtonBlock,
  ToneApprovalActionCard,
  ToneDataGridBlock,
  ToneFormBlock,
  ToneMetricStrip,
  ToneTabsContainer,
} from "@/shell/tone-blocks-interactive";
import {
  EMPTY_PAGE_FILTER,
  EMPTY_RECORDS,
  TONE_STYLES,
  type ToneBlockAggregateResolver,
  type ToneBlockDatasetResolver,
  type ToneBlockPageFilterState,
  type ToneBlockRuntime,
  asRecordList,
  asStringList,
  asText,
  filterRecordsByPageFilter,
  hasActivePageFilter,
  resolveNodeDataset,
} from "@/shell/tone-blocks-shared";
import {
  MAX_TONE_BLOCK_COUNT,
  MAX_TONE_BLOCK_DEPTH,
  type ToneIRNode,
  type ValidatedToneIRDocument,
  isValidActionUri,
} from "@/shell/tone-ir";
import {
  buildSafeApprovalUri,
  buildToneActionParams,
  extractNodeActionUri,
  extractNodeOntologyUri,
  resolveBoundPropertyItems,
  type ToneActionExecutionState,
  type ToneIROntologyRuntime,
  useToneIROntologyRuntime,
} from "@/shell/tone-ir-ontology";

export interface L1ToneBlockViewProps {
  doc: ValidatedToneIRDocument;
  title?: string;
  locale?: string;
  spaceSlug?: string;
  onNavigateUri?: (uri: string) => void;
  datasets?: Record<string, ReadonlyArray<Record<string, unknown>>>;
  resolveDataset?: ToneBlockDatasetResolver;
  onSubmitForm?: (
    formId: string,
    values: Record<string, unknown>,
    node: ToneIRNode,
  ) => void | Promise<void>;
  onApprovalDecision?: (
    decision: "approve" | "reject",
    node: ToneIRNode,
    note?: string,
  ) => void | Promise<void>;
  onAction?: (actionType: "export_doc" | "run_agent", node: ToneIRNode) => void | Promise<void>;
}

const L1_BLOCK_COPY = Object.freeze({
  zh: {
    noMatchingItems: "暂无匹配条目",
    unassignedLane: "未分组",
    filterPagePlaceholder: "筛选页面数据…",
    filterPageLabel: "筛选页面数据",
    clearFilters: "清除筛选",
    filterFieldPlaceholder: "筛选",
  },
  en: {
    noMatchingItems: "No matching items",
    unassignedLane: "Unassigned",
    filterPagePlaceholder: "Filter page data…",
    filterPageLabel: "Filter page data",
    clearFilters: "Clear",
    filterFieldPlaceholder: "Filter",
  },
});

function getL1BlockCopy(locale: string) {
  return locale.toLowerCase().startsWith("zh") ? L1_BLOCK_COPY.zh : L1_BLOCK_COPY.en;
}

function renderActionStateFeedback(
  state: ToneActionExecutionState | undefined,
  ontologyRuntime: ToneIROntologyRuntime,
): ReactNode {
  if (!state || state.status === "idle") return null;
  if (state.status === "running") {
    return (
      <div role="status" className={TONE_STYLES.metaText}>
        {ontologyRuntime.isZh ? "执行中…" : "Running…"}
      </div>
    );
  }
  const borderClass =
    state.status === "pending_approval"
      ? "border-[var(--tone-warning-border)]"
      : state.status === "error"
        ? "border-[var(--tone-danger-border)]"
        : "border-[var(--tone-border)]";
  return (
    <div
      role={state.status === "error" ? "alert" : "status"}
      data-tone-action-status={state.status}
      className={`space-y-1.5 rounded-[var(--tone-radius-sm)] border ${borderClass} bg-[var(--tone-bg-subtle)] px-3 py-2 text-xs text-[var(--tone-ink)]`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>{state.message}</span>
        {state.status === "pending_approval" && ontologyRuntime.onNavigateUri ? (
          <button
            type="button"
            onClick={() =>
              ontologyRuntime.onNavigateUri?.(
                buildSafeApprovalUri(ontologyRuntime.spaceSlug, state.approvalId),
              )
            }
            className={TONE_STYLES.actionButton}
          >
            {ontologyRuntime.isZh ? "查看审批" : "Open Approval"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function renderChildren(
  node: ToneIRNode,
  key: string,
  depth: number,
  budget: { count: number },
  runtime: ToneBlockRuntime,
  ontologyRuntime: ToneIROntologyRuntime,
): ReactNode {
  if (!Array.isArray(node.children) || node.children.length === 0) return null;
  return node.children.map((ch, idx) =>
    renderToneNode(ch, `${key}.${ch.id ?? idx}`, depth + 1, budget, runtime, ontologyRuntime),
  );
}

function renderToneNode(
  node: ToneIRNode,
  key: string,
  depth: number,
  budget: { count: number },
  runtime: ToneBlockRuntime,
  ontologyRuntime: ToneIROntologyRuntime,
): ReactNode {
  if (!node || typeof node !== "object" || depth > MAX_TONE_BLOCK_DEPTH) return null;
  budget.count += 1;
  if (budget.count > MAX_TONE_BLOCK_COUNT) return null;

  const heading = node.title || node.label || node.id || node.type;
  const blockType = asText((node as { type?: unknown }).type);

  switch (blockType) {
    case "AppPage":
      return (
        <section key={key} data-tone-block="AppPage" className={TONE_STYLES.appPage}>
          {node.title ? <h2 className={TONE_STYLES.appPageTitle}>{node.title}</h2> : null}
          <div className="space-y-4">
            {renderChildren(node, key, depth, budget, runtime, ontologyRuntime)}
          </div>
        </section>
      );

    case "SplitMasterDetail":
      return (
        <div key={key} data-tone-block="SplitMasterDetail" className="grid gap-4 lg:grid-cols-12">
          {Array.isArray(node.children)
            ? node.children.map((ch, idx) => (
                <div
                  key={`${key}.split.${ch.id ?? idx}`}
                  className={idx === 0 ? "lg:col-span-7" : "lg:col-span-5"}
                >
                  {renderToneNode(
                    ch,
                    `${key}.${ch.id ?? idx}`,
                    depth + 1,
                    budget,
                    runtime,
                    ontologyRuntime,
                  )}
                </div>
              ))
            : null}
        </div>
      );

    case "TabsContainer":
      return (
        <ToneTabsContainer
          key={key}
          node={node}
          nodeKey={key}
          heading={heading}
          depth={depth}
          renderChild={(child, childKey, nextDepth) =>
            renderToneNode(child, childKey, nextDepth, budget, runtime, ontologyRuntime)
          }
        />
      );

    case "PropertyDrawer": {
      const ontUri = extractNodeOntologyUri(node);
      const bound = ontUri ? ontologyRuntime.bindingsByUri[ontUri.uri] : undefined;
      const staticItems = asRecordList(node.items);
      const propItems =
        staticItems.length > 0
          ? staticItems
          : bound?.status === "ready"
            ? resolveBoundPropertyItems(bound.items[0], bound.maskedFields)
            : EMPTY_RECORDS;
      return (
        <aside
          key={key}
          data-tone-block="PropertyDrawer"
          data-ontology-uri={ontUri?.uri}
          className={TONE_STYLES.elevatedCard}
        >
          <div className={TONE_STYLES.heading}>{heading}</div>
          {propItems.length > 0 ? (
            <dl className="grid gap-1.5 text-xs sm:grid-cols-2">
              {propItems.map((item, idx) => (
                <div key={`${key}.prop.${idx}`} className="flex justify-between gap-2">
                  <dt className={TONE_STYLES.metaText}>{asText(item.label ?? item.field_key)}</dt>
                  <dd className="font-medium text-[var(--tone-ink)]">
                    {asText(item.value ?? "—")}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
          {renderChildren(node, key, depth, budget, runtime, ontologyRuntime)}
        </aside>
      );
    }

    case "MetricStrip":
    case "KPIStrip":
    case "StatCard":
      return <ToneMetricStrip key={key} node={node} nodeKey={key} runtime={runtime} />;

    case "ChartBlock":
      return <ToneChartBlock key={key} node={node} heading={heading} runtime={runtime} />;

    case "DataGridBlock":
    case "DataTableBlock":
    case "TableBlock": {
      const ontUri = extractNodeOntologyUri(node);
      const bound = ontUri ? ontologyRuntime.bindingsByUri[ontUri.uri] : undefined;
      const gridEl = <ToneDataGridBlock key={key} node={node} nodeKey={key} runtime={runtime} />;
      if (!ontUri) return gridEl;
      return (
        <div key={key} data-ontology-uri={ontUri.uri} className="space-y-1.5">
          {bound?.status === "error" && bound.errorMessage ? (
            <div role="alert" className="px-2 text-xs text-[var(--tone-danger-ink)]">
              {bound.errorMessage}
            </div>
          ) : null}
          {gridEl}
        </div>
      );
    }

    case "ListBlock": {
      const datasetRecords = resolveNodeDataset(node, runtime);
      const rawRecords =
        datasetRecords ?? asRecordList(node.items ?? node.props?.items ?? node.props?.data);
      const filteredRecords = filterRecordsByPageFilter(rawRecords, runtime.pageFilter);
      const isFiltered = hasActivePageFilter(runtime.pageFilter);
      return (
        <section
          key={key}
          data-tone-block="ListBlock"
          data-page-filtered={isFiltered ? "true" : undefined}
          className={TONE_STYLES.surfaceCardSpaced}
        >
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            <span className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
              {filteredRecords.length}
            </span>
          </div>
          {filteredRecords.length === 0 ? (
            <div className={TONE_STYLES.mutedText}>
              {getL1BlockCopy(runtime.locale).noMatchingItems}
            </div>
          ) : (
            <ul className="divide-y divide-[var(--tone-border-subtle)]">
              {filteredRecords.map((item, idx) => {
                const title =
                  asText(item.title ?? item.label ?? item.name ?? item.id) || `#${idx + 1}`;
                const subtitle = asText(item.subtitle ?? item.description ?? item.status);
                const fdbUri = asText(item.fdb_uri ?? item.fdbUri ?? item.uri);
                const isFdb = fdbUri.toLowerCase().startsWith("fdb://");
                const handleOpen = isFdb
                  ? () => runtime.onOpenResourceDrawer?.(fdbUri, title)
                  : undefined;
                return (
                  <li key={`${key}.list.${idx}`} className="py-1.5">
                    {handleOpen ? (
                      <button
                        type="button"
                        data-list-item-interactive="true"
                        onClick={handleOpen}
                        className="tone-focus flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] px-2 py-1 text-left transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
                      >
                        <span className="truncate text-xs font-medium text-[var(--tone-ink)]">
                          {title}
                        </span>
                        {subtitle ? (
                          <span className="shrink-0 text-xs text-[var(--tone-ink-secondary)]">
                            {subtitle}
                          </span>
                        ) : null}
                      </button>
                    ) : (
                      <div className="flex items-center justify-between gap-2 px-2 py-1">
                        <span className="truncate text-xs font-medium text-[var(--tone-ink)]">
                          {title}
                        </span>
                        {subtitle ? (
                          <span className="shrink-0 text-xs text-[var(--tone-ink-secondary)]">
                            {subtitle}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {renderChildren(node, key, depth, budget, runtime, ontologyRuntime)}
        </section>
      );
    }

    case "KanbanBlock": {
      const groupBy = asText(node.binding?.group_by_field_key ?? node.props?.group_by_field_key);
      const rawNodeActionUri = extractNodeActionUri(node);
      const actionState = ontologyRuntime.actionStates[key];
      const datasetCards = resolveNodeDataset(node, runtime);
      const propCards = asRecordList(node.props?.cards ?? node.props?.items ?? node.props?.data);

      interface KanbanLaneSpec {
        key: string;
        label: string;
        cards: Record<string, unknown>[];
      }

      const declaredLanes: KanbanLaneSpec[] = [];
      const laneByKey = new Map<string, KanbanLaneSpec>();
      const registerLane = (laneKey: string, label: string): KanbanLaneSpec => {
        const norm = laneKey.trim() || label.trim();
        const existing = laneByKey.get(norm.toLowerCase());
        if (existing) return existing;
        const created: KanbanLaneSpec = { key: norm, label: label.trim() || norm, cards: [] };
        laneByKey.set(norm.toLowerCase(), created);
        declaredLanes.push(created);
        return created;
      };

      const inlineColumnCards: Array<{ laneKey: string; card: Record<string, unknown> }> = [];
      if (Array.isArray(node.columns)) {
        for (const col of node.columns) {
          if (typeof col === "string") {
            registerLane(col, col);
          } else if (col && typeof col === "object") {
            const laneKey = asText(col.value ?? col.key ?? col.field_key ?? col.label ?? col.title);
            const laneLabel = asText(col.label ?? col.title ?? col.field_key ?? col.key);
            const lane = registerLane(laneKey || laneLabel, laneLabel || laneKey);
            for (const c of asRecordList(col.cards ?? col.items)) {
              inlineColumnCards.push({ laneKey: lane.key, card: c });
            }
          }
        }
      }

      const rawItems = asRecordList(node.items);
      const hasExplicitCards =
        Boolean(datasetCards && datasetCards.length > 0) ||
        propCards.length > 0 ||
        inlineColumnCards.length > 0 ||
        (declaredLanes.length > 0 && rawItems.length > 0);

      if (!hasExplicitCards && declaredLanes.length === 0 && rawItems.length > 0) {
        for (const item of rawItems) {
          const laneLabel = asText(item.label ?? item.title);
          if (laneLabel) registerLane(laneLabel, laneLabel);
        }
      }

      const sourceCards: ReadonlyArray<Record<string, unknown>> =
        datasetCards && datasetCards.length > 0
          ? datasetCards
          : propCards.length > 0
            ? propCards
            : declaredLanes.length > 0 && rawItems.length > 0
              ? rawItems
              : EMPTY_RECORDS;

      const filteredSourceCards = filterRecordsByPageFilter(sourceCards, runtime.pageFilter);
      const filteredInlineCards = hasActivePageFilter(runtime.pageFilter)
        ? inlineColumnCards.filter(
            ({ card }) => filterRecordsByPageFilter([card], runtime.pageFilter).length > 0,
          )
        : inlineColumnCards;

      for (const { laneKey, card } of filteredInlineCards) {
        const lane = registerLane(laneKey, laneKey);
        lane.cards.push(card);
      }
      for (const card of filteredSourceCards) {
        const rawGroupVal = groupBy
          ? asText(card[groupBy])
          : asText(card.lane ?? card.status ?? card.stage ?? card.column);
        const targetLaneKey =
          rawGroupVal || declaredLanes[0]?.key || getL1BlockCopy(runtime.locale).unassignedLane;
        const lane = registerLane(targetLaneKey, targetLaneKey);
        lane.cards.push(card);
      }

      const resolveKanbanCardAction = (card: Record<string, unknown>) => {
        const rawActionUri = asText(card.action_uri ?? card.actionUri);
        if (rawActionUri && isValidActionUri(rawActionUri)) {
          const rest = rawActionUri.slice("action://".length);
          const slashIdx = rest.indexOf("/");
          if (slashIdx > 0) {
            const parsedUri = {
              uri: rawActionUri,
              namespace: rest.slice(0, slashIdx),
              actionType: rest.slice(slashIdx + 1),
            };
            return () =>
              void ontologyRuntime.executeNodeAction(key, parsedUri, {
                ...buildToneActionParams(node),
                ...card,
              });
          }
        }
        const fdbUri = asText(card.fdb_uri ?? card.fdbUri ?? card.uri);
        if (fdbUri.toLowerCase().startsWith("fdb://")) {
          const cardTitle = asText(card.title ?? card.label ?? card.name ?? card.id) || undefined;
          if (
            asText(card.navigate_mode ?? card.navigateMode) === "route" &&
            runtime.onNavigateUri
          ) {
            return () => runtime.onNavigateUri?.(fdbUri);
          }
          if (runtime.onOpenResourceDrawer) {
            return () => runtime.onOpenResourceDrawer?.(fdbUri, cardTitle);
          }
          if (runtime.onNavigateUri) {
            return () => runtime.onNavigateUri?.(fdbUri);
          }
        }
        const actionType = asText(card.action_type ?? card.actionType);
        if ((actionType === "export_doc" || actionType === "run_agent") && runtime.onAction) {
          return () => void runtime.onAction?.(actionType, node);
        }
        if (rawNodeActionUri) {
          return () =>
            void ontologyRuntime.executeNodeAction(key, rawNodeActionUri, {
              ...buildToneActionParams(node),
              ...card,
            });
        }
        return null;
      };

      return (
        <section
          key={key}
          data-tone-block="KanbanBlock"
          data-page-filtered={hasActivePageFilter(runtime.pageFilter) ? "true" : undefined}
          className={TONE_STYLES.surfaceCardSpaced}
        >
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            {groupBy ? <span className={TONE_STYLES.pill}>{groupBy}</span> : null}
          </div>
          {declaredLanes.length > 0 ? (
            <div className="grid gap-3 sm:grid-cols-3">
              {declaredLanes.map((lane, idx) => (
                <div
                  key={`${key}.lane.${idx}`}
                  data-kanban-lane={lane.key}
                  className={`${TONE_STYLES.metricCard} space-y-2`}
                >
                  <div className={TONE_STYLES.rowHeader}>
                    <span className={TONE_STYLES.heading}>{lane.label}</span>
                    {hasExplicitCards ? (
                      <span className="tone-tabular text-xs text-[var(--tone-ink-muted)]">
                        {lane.cards.length}
                      </span>
                    ) : null}
                  </div>
                  {lane.cards.length > 0 ? (
                    <div className="space-y-1.5">
                      {lane.cards.map((card, cIdx) => {
                        const cardTitle =
                          asText(
                            card.title ?? card.label ?? card.name ?? card.id ?? card.fld_title,
                          ) || `#${cIdx + 1}`;
                        const cardSubtitle = asText(
                          card.subtitle ?? card.description ?? card.owner ?? card.assignee,
                        );
                        const cardBadge = asText(card.badge ?? card.priority ?? card.tag);
                        const onCardClick = resolveKanbanCardAction(card);
                        const cardBody = (
                          <>
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-xs font-medium text-[var(--tone-ink)]">
                                {cardTitle}
                              </span>
                              {cardBadge ? (
                                <span className={TONE_STYLES.pill}>{cardBadge}</span>
                              ) : null}
                            </div>
                            {cardSubtitle ? (
                              <div className="mt-0.5 truncate text-xs text-[var(--tone-ink-secondary)]">
                                {cardSubtitle}
                              </div>
                            ) : null}
                          </>
                        );
                        if (onCardClick) {
                          return (
                            <button
                              key={`${key}.lane.${idx}.card.${cIdx}`}
                              type="button"
                              data-kanban-card="true"
                              data-kanban-card-interactive="true"
                              onClick={onCardClick}
                              className="tone-focus block w-full cursor-pointer rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-2 text-left transition-colors duration-[var(--tone-dur-micro)] hover:border-[var(--tone-accent)] hover:bg-[var(--tone-bg-hover)]"
                            >
                              {cardBody}
                            </button>
                          );
                        }
                        return (
                          <div
                            key={`${key}.lane.${idx}.card.${cIdx}`}
                            data-kanban-card="true"
                            data-kanban-card-interactive="false"
                            className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-2"
                          >
                            {cardBody}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          {renderActionStateFeedback(actionState, ontologyRuntime)}
          {renderChildren(node, key, depth, budget, runtime, ontologyRuntime)}
        </section>
      );
    }

    case "FilterBarBlock": {
      const filters = asStringList(node.binding?.filter_fields ?? node.props?.filter_fields);
      const filterItems = asRecordList(node.items);
      const pageFilter = runtime.pageFilter ?? EMPTY_PAGE_FILTER;
      const isFiltered = hasActivePageFilter(pageFilter);
      const copy = getL1BlockCopy(runtime.locale);
      return (
        <section key={key} data-tone-block="FilterBarBlock" className={TONE_STYLES.surfaceCard}>
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                type="search"
                data-tone-filter-query="true"
                value={pageFilter.query}
                onChange={(e) => runtime.onSetPageFilterQuery?.(e.target.value)}
                placeholder={copy.filterPagePlaceholder}
                aria-label={copy.filterPageLabel}
                className="tone-focus w-40 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] px-2 py-1 text-base text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-muted)] focus:border-[var(--tone-accent)] sm:text-xs"
              />
              {isFiltered ? (
                <button
                  type="button"
                  data-tone-filter-clear="true"
                  onClick={() => runtime.onClearPageFilters?.()}
                  className={TONE_STYLES.actionButton}
                >
                  {copy.clearFilters}
                </button>
              ) : null}
            </div>
          </div>
          {filters.length > 0 || filterItems.length > 0 ? (
            <div className={TONE_STYLES.chipRow}>
              {filters.map((field, idx) => {
                const curVal = pageFilter.fieldValues[field]?.value ?? "";
                return (
                  <label
                    key={`${key}.flt.${idx}`}
                    className="inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-2 py-0.5 text-xs text-[var(--tone-ink-secondary)]"
                  >
                    <span>{field}</span>
                    <input
                      type="text"
                      data-tone-filter-field={field}
                      aria-label={field}
                      value={curVal}
                      onChange={(e) => runtime.onSetPageFieldFilter?.(field, e.target.value, false)}
                      placeholder={copy.filterFieldPlaceholder}
                      className="tone-focus w-20 bg-transparent text-xs text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-muted)] focus:outline-none"
                    />
                  </label>
                );
              })}
              {filterItems.map((item, idx) => {
                const chipLabel = asText(item.label ?? item.field_key);
                const chipFieldKey = asText(item.field_key);
                const chipValue = asText(item.value ?? item.label ?? item.field_key);
                const isActive =
                  chipFieldKey && item.value !== undefined
                    ? pageFilter.fieldValues[chipFieldKey]?.value.toLowerCase() ===
                      chipValue.toLowerCase()
                    : Boolean(chipValue) &&
                      pageFilter.query.trim().toLowerCase() === chipValue.toLowerCase();
                return (
                  <button
                    key={`${key}.flti.${idx}`}
                    type="button"
                    data-tone-filter-chip={chipValue}
                    aria-pressed={isActive}
                    onClick={() => {
                      if (chipFieldKey && item.value !== undefined) {
                        runtime.onSetPageFieldFilter?.(
                          chipFieldKey,
                          isActive ? "" : chipValue,
                          true,
                        );
                      } else {
                        runtime.onSetPageFilterQuery?.(isActive ? "" : chipValue);
                      }
                    }}
                    className={`${TONE_STYLES.tabButton} transition-colors duration-[var(--tone-dur-micro)] ${
                      isActive ? TONE_STYLES.tabActive : TONE_STYLES.tabInactive
                    }`}
                  >
                    {chipLabel}
                  </button>
                );
              })}
            </div>
          ) : null}
        </section>
      );
    }

    case "FormBlock":
      return (
        <ToneFormBlock key={key} node={node} nodeKey={key} heading={heading} runtime={runtime} />
      );

    case "DiffReviewBlock": {
      const contextFields = asStringList(node.action?.context_fields);
      const diffItems = asRecordList(node.items);
      return (
        <section key={key} data-tone-block="DiffReviewBlock" className={TONE_STYLES.surfaceCard}>
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            {contextFields.length > 0 ? (
              <div className={TONE_STYLES.chipRow}>
                {contextFields.map((field, idx) => (
                  <span key={`${key}.ctx.${idx}`} className={TONE_STYLES.pill}>
                    {field}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          {diffItems.length > 0 ? (
            <div className="space-y-1.5 text-xs">
              {diffItems.map((entry, idx) => (
                <div
                  key={`${key}.diff.${idx}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-elevated)] px-2.5 py-1.5"
                >
                  <span className={TONE_STYLES.metaText}>
                    {asText(entry.label ?? entry.field_key)}
                  </span>
                  <span className="text-[var(--tone-ink)]">
                    {asText(entry.before)} → {asText(entry.after)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          {renderChildren(node, key, depth, budget, runtime, ontologyRuntime)}
        </section>
      );
    }

    case "ApprovalActionCard": {
      const actionUri = extractNodeActionUri(node);
      const actionState = ontologyRuntime.actionStates[key];
      const cardEl = (
        <ToneApprovalActionCard
          key={key}
          node={node}
          nodeKey={key}
          heading={heading}
          runtime={runtime}
        />
      );
      if (!actionUri) return cardEl;
      return (
        <div key={key} data-action-uri={actionUri.uri} className="space-y-2">
          {cardEl}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={actionState?.status === "running"}
              onClick={() =>
                void ontologyRuntime.executeNodeAction(key, actionUri, buildToneActionParams(node))
              }
              className={TONE_STYLES.actionButton}
            >
              {ontologyRuntime.isZh ? "提交执行" : "Execute Action"}
            </button>
          </div>
          {renderActionStateFeedback(actionState, ontologyRuntime)}
        </div>
      );
    }

    case "ExportDocButton":
      return (
        <ToneActionButtonBlock
          key={key}
          node={node}
          nodeKey={key}
          heading={heading}
          actionType="export_doc"
          runtime={runtime}
        />
      );

    case "RunAgentButton": {
      const actionUri = extractNodeActionUri(node);
      const actionState = ontologyRuntime.actionStates[key];
      const effectiveRuntime =
        actionUri && !runtime.onAction
          ? {
              ...runtime,
              onAction: async () => {
                await ontologyRuntime.executeNodeAction(
                  key,
                  actionUri,
                  buildToneActionParams(node),
                );
              },
            }
          : runtime;
      const btnEl = (
        <ToneActionButtonBlock
          key={key}
          node={node}
          nodeKey={key}
          heading={heading}
          actionType="run_agent"
          runtime={effectiveRuntime}
        />
      );
      if (!actionUri) return btnEl;
      return (
        <div key={key} data-action-uri={actionUri.uri} className="space-y-2">
          {btnEl}
          {renderActionStateFeedback(actionState, ontologyRuntime)}
        </div>
      );
    }

    default: {
      const fallbackType = blockType || "UnknownBlock";
      return (
        <section key={key} data-tone-block={fallbackType} className={TONE_STYLES.surfaceCard}>
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            <span className={TONE_STYLES.metaText}>{fallbackType}</span>
          </div>
          {renderChildren(node, key, depth, budget, runtime, ontologyRuntime)}
        </section>
      );
    }
  }
}

const EMPTY_NODES: ReadonlyArray<ToneIRNode> = Object.freeze([]);

const boundPropertiesCache = new WeakMap<
  ReadonlyArray<{ readonly properties: Record<string, unknown> }>,
  ReadonlyArray<Record<string, unknown>>
>();

function getBoundItemProperties(
  items: ReadonlyArray<{ readonly properties: Record<string, unknown> }>,
): ReadonlyArray<Record<string, unknown>> {
  let cached = boundPropertiesCache.get(items);
  if (!cached) {
    cached = items.map((item) => item.properties);
    boundPropertiesCache.set(items, cached);
  }
  return cached;
}

/**
 * Interactive declarative L1 Tone Blocks IR renderer for `render_tier: "l1_block"` slots.
 * Lazy-loaded by Shell hosts so it adds zero bytes to the Web Shell main bundle.
 */
export function L1ToneBlockView({
  doc,
  title,
  locale = "en",
  spaceSlug,
  onNavigateUri,
  datasets,
  resolveDataset,
  onSubmitForm,
  onApprovalDecision,
  onAction,
}: L1ToneBlockViewProps) {
  const nodes = Array.isArray(doc?.nodes) ? doc.nodes : EMPTY_NODES;
  const [pageFilter, setPageFilter] = useState<ToneBlockPageFilterState>(EMPTY_PAGE_FILTER);
  const handleSetPageFilterQuery = useCallback((query: string) => {
    setPageFilter((prev) => ({ ...prev, query }));
  }, []);
  const handleSetPageFieldFilter = useCallback(
    (fieldKey: string, value: string, exact?: boolean) => {
      setPageFilter((prev) => {
        const nextFieldValues = { ...prev.fieldValues };
        if (!value.trim()) {
          delete nextFieldValues[fieldKey];
        } else {
          nextFieldValues[fieldKey] = { value, exact };
        }
        return { ...prev, fieldValues: nextFieldValues };
      });
    },
    [],
  );
  const handleClearPageFilters = useCallback(() => {
    setPageFilter(EMPTY_PAGE_FILTER);
  }, []);
  const handleOpenResourceDrawer = useCallback(
    (uri: string, cardTitle?: string) => {
      shellPluginRegistry.openResourceDrawer({
        uri,
        spaceSlug: spaceSlug || "default",
        title: cardTitle,
        onNavigateUri,
      });
    },
    [onNavigateUri, spaceSlug],
  );
  const ontologyRuntime = useToneIROntologyRuntime(nodes, { spaceSlug, locale, onNavigateUri });
  const bindingsByUri = ontologyRuntime.bindingsByUri;
  const combinedResolveDataset = useCallback<ToneBlockDatasetResolver>(
    (source) => {
      const custom = resolveDataset?.(source);
      if (Array.isArray(custom)) return custom;
      const bound = bindingsByUri[source];
      if (bound?.status === "ready") {
        return getBoundItemProperties(bound.items);
      }
      return undefined;
    },
    [bindingsByUri, resolveDataset],
  );
  const combinedResolveAggregates = useCallback<ToneBlockAggregateResolver>(
    (source) => {
      const bound = bindingsByUri[source];
      if (bound?.status === "ready" && bound.aggregates) {
        return bound.aggregates;
      }
      return undefined;
    },
    [bindingsByUri],
  );
  const runtime = useMemo<ToneBlockRuntime>(
    () => ({
      locale,
      isZh: locale.toLowerCase().startsWith("zh"),
      spaceSlug,
      datasets,
      resolveDataset: combinedResolveDataset,
      resolveAggregates: combinedResolveAggregates,
      pageFilter,
      onSetPageFilterQuery: handleSetPageFilterQuery,
      onSetPageFieldFilter: handleSetPageFieldFilter,
      onClearPageFilters: handleClearPageFilters,
      onNavigateUri,
      onOpenResourceDrawer: handleOpenResourceDrawer,
      onSubmitForm,
      onApprovalDecision,
      onAction,
    }),
    [
      combinedResolveAggregates,
      combinedResolveDataset,
      datasets,
      handleClearPageFilters,
      handleOpenResourceDrawer,
      handleSetPageFieldFilter,
      handleSetPageFilterQuery,
      locale,
      onAction,
      onApprovalDecision,
      onNavigateUri,
      onSubmitForm,
      pageFilter,
      spaceSlug,
    ],
  );
  if (!doc || !Array.isArray(doc.nodes)) return null;
  const pageTitle = doc.title || title || "";
  const budget = { count: 0 };
  return (
    <div data-testid="l1-tone-block-view" className={TONE_STYLES.root}>
      {pageTitle ? (
        <header className="space-y-1">
          <h1 className={TONE_STYLES.headerTitle}>{pageTitle}</h1>
          {doc.description ? <p className={TONE_STYLES.headerDesc}>{doc.description}</p> : null}
        </header>
      ) : null}
      {doc.nodes.map((node, idx) =>
        renderToneNode(node, `root.${node.id ?? idx}`, 1, budget, runtime, ontologyRuntime),
      )}
    </div>
  );
}
