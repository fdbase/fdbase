import { type ReactNode, useCallback, useMemo } from "react";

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
  EMPTY_RECORDS,
  TONE_STYLES,
  type ToneBlockDatasetResolver,
  type ToneBlockRuntime,
  asRecordList,
  asStringList,
  asText,
} from "@/shell/tone-blocks-shared";
import {
  MAX_TONE_BLOCK_COUNT,
  MAX_TONE_BLOCK_DEPTH,
  type ToneIRNode,
  type ValidatedToneIRDocument,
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
    case "DataTableBlock": {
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

    case "KanbanBlock": {
      const groupBy = asText(node.binding?.group_by_field_key);
      const lanes = Array.isArray(node.columns)
        ? node.columns.map((c) => (typeof c === "string" ? c : asText(c.label ?? c.field_key)))
        : asRecordList(node.items).map((item) => asText(item.label ?? item.title));
      return (
        <section key={key} data-tone-block="KanbanBlock" className={TONE_STYLES.surfaceCardSpaced}>
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            {groupBy ? <span className={TONE_STYLES.pill}>{groupBy}</span> : null}
          </div>
          {lanes.length > 0 ? (
            <div className="grid gap-3 sm:grid-cols-3">
              {lanes.map((lane, idx) => (
                <div key={`${key}.lane.${idx}`} className={TONE_STYLES.metricCard}>
                  <div className={TONE_STYLES.heading}>{lane}</div>
                </div>
              ))}
            </div>
          ) : null}
          {renderChildren(node, key, depth, budget, runtime, ontologyRuntime)}
        </section>
      );
    }

    case "FilterBarBlock": {
      const filters = asStringList(node.binding?.filter_fields ?? node.props?.filter_fields);
      const filterItems = asRecordList(node.items);
      return (
        <section key={key} data-tone-block="FilterBarBlock" className={TONE_STYLES.surfaceCard}>
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            {filters.length > 0 || filterItems.length > 0 ? (
              <div className={TONE_STYLES.chipRow}>
                {filters.map((field, idx) => (
                  <span key={`${key}.flt.${idx}`} className={TONE_STYLES.pill}>
                    {field}
                  </span>
                ))}
                {filterItems.map((item, idx) => (
                  <span key={`${key}.flti.${idx}`} className={TONE_STYLES.pill}>
                    {asText(item.label ?? item.field_key)}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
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
  const runtime = useMemo<ToneBlockRuntime>(
    () => ({
      locale,
      isZh: locale.toLowerCase().startsWith("zh"),
      datasets,
      resolveDataset: combinedResolveDataset,
      onSubmitForm,
      onApprovalDecision,
      onAction,
    }),
    [combinedResolveDataset, datasets, locale, onAction, onApprovalDecision, onSubmitForm],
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
