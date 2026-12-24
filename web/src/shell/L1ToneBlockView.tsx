import type { ReactNode } from "react";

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
}

const EMPTY_RECORDS: ReadonlyArray<Record<string, unknown>> = Object.freeze([]);
const EMPTY_STRINGS: ReadonlyArray<string> = Object.freeze([]);

const TONE_STYLES = Object.freeze({
  root: "mx-auto flex w-full max-w-6xl flex-1 flex-col gap-4 py-2",
  headerTitle: "text-lg font-semibold text-[var(--tone-text-primary)]",
  headerDesc: "text-xs text-[var(--tone-text-secondary)]",
  appPage:
    "space-y-4 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-5",
  appPageTitle: "text-base font-semibold text-[var(--tone-text-primary)]",
  surfaceCard:
    "space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4",
  surfaceCardSpaced:
    "space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4",
  elevatedCard:
    "space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] p-4",
  metricCard:
    "rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] p-3",
  tableShell:
    "overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
  tableHeader:
    "border-b border-[var(--tone-border)] px-4 py-2.5 text-sm font-medium text-[var(--tone-text-primary)]",
  heading: "text-sm font-medium text-[var(--tone-text-primary)]",
  metaText: "text-xs text-[var(--tone-text-secondary)]",
  pill: "rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-2 py-0.5 text-xs text-[var(--tone-text-secondary)]",
  surfacePill:
    "rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2 py-0.5 text-xs text-[var(--tone-text-secondary)]",
  actionButton:
    "inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--tone-text-primary)]",
  rowHeader: "flex flex-wrap items-center justify-between gap-2",
  chipRow: "flex flex-wrap gap-1.5",
});

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function asRecordList(value: unknown): ReadonlyArray<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_RECORDS;
  return value.filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
  );
}

function asStringList(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_STRINGS;
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const text = asText(value[i]);
    if (text) out.push(text);
  }
  return out;
}

function renderChildren(
  node: ToneIRNode,
  key: string,
  depth: number,
  budget: { count: number },
): ReactNode {
  if (!Array.isArray(node.children) || node.children.length === 0) return null;
  return node.children.map((ch, idx) =>
    renderToneNode(ch, `${key}.${ch.id ?? idx}`, depth + 1, budget),
  );
}

function renderToneNode(
  node: ToneIRNode,
  key: string,
  depth: number,
  budget: { count: number },
): ReactNode {
  if (!node || typeof node !== "object" || depth > MAX_TONE_BLOCK_DEPTH) return null;
  budget.count += 1;
  if (budget.count > MAX_TONE_BLOCK_COUNT) return null;

  const heading = node.title || node.label || node.id || node.type;

  switch (node.type) {
    case "AppPage":
      return (
        <section key={key} data-tone-block="AppPage" className={TONE_STYLES.appPage}>
          {node.title ? <h2 className={TONE_STYLES.appPageTitle}>{node.title}</h2> : null}
          <div className="space-y-4">{renderChildren(node, key, depth, budget)}</div>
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
                  {renderToneNode(ch, `${key}.${ch.id ?? idx}`, depth + 1, budget)}
                </div>
              ))
            : null}
        </div>
      );

    case "TabsContainer": {
      const tabChildren = Array.isArray(node.children) ? node.children : [];
      return (
        <section
          key={key}
          data-tone-block="TabsContainer"
          className={TONE_STYLES.surfaceCardSpaced}
        >
          <div className={TONE_STYLES.heading}>{heading}</div>
          {tabChildren.length > 0 ? (
            <div className={TONE_STYLES.chipRow} role="tablist">
              {tabChildren.map((ch, idx) => (
                <span key={`${key}.tab.${ch.id ?? idx}`} role="tab" className={TONE_STYLES.pill}>
                  {ch.title || ch.id || ch.type}
                </span>
              ))}
            </div>
          ) : null}
          <div className="space-y-3">{renderChildren(node, key, depth, budget)}</div>
        </section>
      );
    }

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
                  <dd className="font-medium text-[var(--tone-text-primary)]">
                    {asText(item.value ?? "—")}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
          {renderChildren(node, key, depth, budget)}
        </aside>
      );
    }

    case "MetricStrip": {
      const items = asRecordList(node.items);
      const cards = items.length > 0 ? items : asRecordList(node.binding?.metrics);
      return (
        <div key={key} data-tone-block="MetricStrip" className="space-y-2">
          {node.title ? <div className={TONE_STYLES.heading}>{node.title}</div> : null}
          <div className="grid gap-3 sm:grid-cols-3">
            {cards.map((item, idx) => (
              <div key={`${key}.metric.${idx}`} className={TONE_STYLES.metricCard}>
                <div className={TONE_STYLES.metaText}>{asText(item.label ?? item.field_key)}</div>
                <div className="mt-1 text-lg font-semibold text-[var(--tone-text-primary)]">
                  {asText(item.value ?? item.aggregate ?? "—")}
                </div>
                {item.delta ? (
                  <div className={`mt-0.5 ${TONE_STYLES.metaText}`}>{asText(item.delta)}</div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      );
    }

    case "ChartBlock": {
      const chartType = asText(node.chart?.chart_type ?? node.props?.chart_type);
      const xKey = asText(node.binding?.x_field_key);
      const yKey = asText(node.binding?.y_field_key);
      const series = asRecordList(node.items);
      return (
        <section key={key} data-tone-block="ChartBlock" className={TONE_STYLES.surfaceCard}>
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            {chartType ? <span className={TONE_STYLES.pill}>{chartType}</span> : null}
          </div>
          {xKey || yKey ? (
            <div className={TONE_STYLES.chipRow}>
              {xKey ? <span className={TONE_STYLES.pill}>{xKey}</span> : null}
              {yKey ? <span className={TONE_STYLES.pill}>{yKey}</span> : null}
            </div>
          ) : null}
          {series.length > 0 ? (
            <div className="grid gap-2 sm:grid-cols-3">
              {series.map((pt, idx) => (
                <div key={`${key}.pt.${idx}`} className={TONE_STYLES.metricCard}>
                  <div className={TONE_STYLES.metaText}>{asText(pt.label ?? pt.name)}</div>
                  <div className="text-sm font-semibold text-[var(--tone-text-primary)]">
                    {asText(pt.value ?? "—")}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      );
    }

    case "DataGridBlock": {
      const rawCols = Array.isArray(node.columns)
        ? node.columns
        : Array.isArray(node.binding?.columns)
          ? (node.binding.columns as Array<Record<string, unknown>>)
          : [];
      const colLabels = rawCols.map((c) =>
        typeof c === "string" ? c : asText(c.label ?? c.field_key),
      );
      const rows = Array.isArray(node.rows) ? node.rows : [];
      return (
        <section key={key} data-tone-block="DataGridBlock" className={TONE_STYLES.tableShell}>
          {node.title ? <div className={TONE_STYLES.tableHeader}>{node.title}</div> : null}
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              {colLabels.length > 0 ? (
                <thead>
                  <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-elevated)]">
                    {colLabels.map((col, idx) => (
                      <th
                        key={`${key}.col.${idx}`}
                        className="px-3 py-2 font-medium text-[var(--tone-text-secondary)]"
                      >
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
              ) : null}
              <tbody>
                {rows.map((row, rIdx) =>
                  Array.isArray(row) ? (
                    <tr
                      key={`${key}.row.${rIdx}`}
                      className="border-b border-[var(--tone-border)] last:border-b-0"
                    >
                      {row.map((cell, cIdx) => (
                        <td
                          key={`${key}.cell.${rIdx}.${cIdx}`}
                          className="px-3 py-2 text-[var(--tone-text-primary)]"
                        >
                          {asText(cell)}
                        </td>
                      ))}
                    </tr>
                  ) : null,
                )}
              </tbody>
            </table>
          </div>
        </section>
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
          {renderChildren(node, key, depth, budget)}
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

    case "FormBlock": {
      const formFields = asRecordList(node.binding?.form_fields ?? node.items ?? node.parameters);
      return (
        <section key={key} data-tone-block="FormBlock" className={TONE_STYLES.surfaceCardSpaced}>
          <div className={TONE_STYLES.heading}>{heading}</div>
          {formFields.length > 0 ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {formFields.map((field, idx) => (
                <div key={`${key}.fld.${idx}`} className={TONE_STYLES.metricCard}>
                  <div className={TONE_STYLES.metaText}>
                    {asText(field.label ?? field.field_key ?? field.name)}
                  </div>
                  <div className="mt-0.5 text-xs font-medium text-[var(--tone-text-primary)]">
                    {asText(field.value ?? field.placeholder ?? "—")}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      );
    }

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
                  <span className="text-[var(--tone-text-primary)]">
                    {asText(entry.before)} → {asText(entry.after)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          {renderChildren(node, key, depth, budget)}
        </section>
      );
    }

    case "ApprovalActionCard": {
      const scopeList = asStringList(node.scope);
      const params = asRecordList(node.parameters);
      return (
        <section
          key={key}
          data-tone-block="ApprovalActionCard"
          className={TONE_STYLES.elevatedCard}
        >
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            {node.riskLevel ? <span className={TONE_STYLES.pill}>{node.riskLevel}</span> : null}
          </div>
          {scopeList.length > 0 ? (
            <div className={TONE_STYLES.chipRow}>
              {scopeList.map((sc, idx) => (
                <span key={`${key}.scope.${idx}`} className={TONE_STYLES.surfacePill}>
                  {sc}
                </span>
              ))}
            </div>
          ) : null}
          {params.length > 0 ? (
            <dl className="grid gap-1 text-xs sm:grid-cols-2">
              {params.map((param, idx) => (
                <div key={`${key}.param.${idx}`} className="flex justify-between gap-2">
                  <dt className={TONE_STYLES.metaText}>{asText(param.label ?? param.name)}</dt>
                  <dd className="font-medium text-[var(--tone-text-primary)]">
                    {asText(param.value)}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
        </section>
      );
    }

    case "ExportDocButton": {
      const paperSize = asText(node.action?.paper_size);
      const format = asText(node.action?.format);
      return (
        <section key={key} data-tone-block="ExportDocButton" className={TONE_STYLES.surfaceCard}>
          <div className={TONE_STYLES.rowHeader}>
            <button type="button" disabled className={TONE_STYLES.actionButton}>
              {heading}
            </button>
            <div className={TONE_STYLES.chipRow}>
              {paperSize ? <span className={TONE_STYLES.pill}>{paperSize}</span> : null}
              {format ? <span className={TONE_STYLES.pill}>{format}</span> : null}
            </div>
          </div>
        </section>
      );
    }

    case "RunAgentButton": {
      const contextFields = asStringList(node.action?.context_fields);
      return (
        <section key={key} data-tone-block="RunAgentButton" className={TONE_STYLES.surfaceCard}>
          <div className={TONE_STYLES.rowHeader}>
            <button type="button" disabled className={TONE_STYLES.actionButton}>
              {heading}
            </button>
            {contextFields.length > 0 ? (
              <div className={TONE_STYLES.chipRow}>
                {contextFields.map((field, idx) => (
                  <span key={`${key}.agent.${idx}`} className={TONE_STYLES.pill}>
                    {field}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        </section>
      );
    }

    default: {
      const fallbackType = asText((node as { type?: unknown }).type) || "UnknownBlock";
      return (
        <section key={key} data-tone-block={fallbackType} className={TONE_STYLES.surfaceCard}>
          <div className={TONE_STYLES.rowHeader}>
            <span className={TONE_STYLES.heading}>{heading}</span>
            <span className={TONE_STYLES.metaText}>{fallbackType}</span>
          </div>
          {renderChildren(node, key, depth, budget)}
        </section>
      );
    }
  }
}

/**
 * Safe declarative L1 Tone Blocks IR renderer for `render_tier: "l1_block"` slots.
 * Lazy-loaded by `ShellViewHost` so it adds zero bytes to the Web Shell main bundle.
 */
export function L1ToneBlockView({ doc, title }: L1ToneBlockViewProps) {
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
      {doc.nodes.map((node, idx) => renderToneNode(node, `root.${node.id ?? idx}`, 1, budget))}
    </div>
  );
}
