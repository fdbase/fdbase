import type { ReactNode } from "react";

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

export interface L1ToneBlockViewProps {
  doc: ValidatedToneIRDocument;
  title?: string;
  locale?: string;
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

function renderChildren(
  node: ToneIRNode,
  key: string,
  depth: number,
  budget: { count: number },
  runtime: ToneBlockRuntime,
): ReactNode {
  if (!Array.isArray(node.children) || node.children.length === 0) return null;
  return node.children.map((ch, idx) =>
    renderToneNode(ch, `${key}.${ch.id ?? idx}`, depth + 1, budget, runtime),
  );
}

function renderToneNode(
  node: ToneIRNode,
  key: string,
  depth: number,
  budget: { count: number },
  runtime: ToneBlockRuntime,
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
          <div className="space-y-4">{renderChildren(node, key, depth, budget, runtime)}</div>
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
                  {renderToneNode(ch, `${key}.${ch.id ?? idx}`, depth + 1, budget, runtime)}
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
            renderToneNode(child, childKey, nextDepth, budget, runtime)
          }
        />
      );

    case "PropertyDrawer": {
      const propItems = asRecordList(node.items);
      return (
        <aside key={key} data-tone-block="PropertyDrawer" className={TONE_STYLES.elevatedCard}>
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
          {renderChildren(node, key, depth, budget, runtime)}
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
      return <ToneDataGridBlock key={key} node={node} nodeKey={key} runtime={runtime} />;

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
          {renderChildren(node, key, depth, budget, runtime)}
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
          {renderChildren(node, key, depth, budget, runtime)}
        </section>
      );
    }

    case "ApprovalActionCard":
      return (
        <ToneApprovalActionCard
          key={key}
          node={node}
          nodeKey={key}
          heading={heading}
          runtime={runtime}
        />
      );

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

    case "RunAgentButton":
      return (
        <ToneActionButtonBlock
          key={key}
          node={node}
          nodeKey={key}
          heading={heading}
          actionType="run_agent"
          runtime={runtime}
        />
      );

    default: {
      const fallbackType = blockType || "UnknownBlock";
      return (
        <section key={key} data-tone-block={fallbackType} className={TONE_STYLES.surfaceCard}>
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            <span className={TONE_STYLES.metaText}>{fallbackType}</span>
          </div>
          {renderChildren(node, key, depth, budget, runtime)}
        </section>
      );
    }
  }
}

/**
 * Interactive declarative L1 Tone Blocks IR renderer for `render_tier: "l1_block"` slots.
 * Lazy-loaded by Shell hosts so it adds zero bytes to the Web Shell main bundle.
 */
export function L1ToneBlockView({
  doc,
  title,
  locale = "en",
  datasets,
  resolveDataset,
  onSubmitForm,
  onApprovalDecision,
  onAction,
}: L1ToneBlockViewProps) {
  if (!doc || !Array.isArray(doc.nodes)) return null;
  const pageTitle = doc.title || title || "";
  const budget = { count: 0 };
  const runtime: ToneBlockRuntime = {
    locale,
    isZh: locale.toLowerCase().startsWith("zh"),
    datasets,
    resolveDataset,
    onSubmitForm,
    onApprovalDecision,
    onAction,
  };
  return (
    <div data-testid="l1-tone-block-view" className={TONE_STYLES.root}>
      {pageTitle ? (
        <header className="space-y-1">
          <h1 className={TONE_STYLES.headerTitle}>{pageTitle}</h1>
          {doc.description ? <p className={TONE_STYLES.headerDesc}>{doc.description}</p> : null}
        </header>
      ) : null}
      {doc.nodes.map((node, idx) =>
        renderToneNode(node, `root.${node.id ?? idx}`, 1, budget, runtime),
      )}
    </div>
  );
}
