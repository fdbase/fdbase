import type { ReactNode } from "react";

import type { ToneIRNode, ValidatedToneIRDocument } from "@/shell/tone-ir";

export interface L1ToneBlockViewProps {
  doc: ValidatedToneIRDocument;
  title?: string;
  locale?: string;
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function renderToneNode(node: ToneIRNode, key: string): ReactNode {
  const heading = node.title || node.id || node.type;
  const children = Array.isArray(node.children)
    ? node.children.map((ch, idx) => renderToneNode(ch, `${key}.${ch.id ?? idx}`))
    : null;

  switch (node.type) {
    case "AppPage":
      return (
        <section
          key={key}
          data-tone-block="AppPage"
          className="space-y-4 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-5"
        >
          {node.title ? (
            <h2 className="text-base font-semibold text-[var(--tone-text-primary)]">
              {node.title}
            </h2>
          ) : null}
          <div className="space-y-4">{children}</div>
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
                  {renderToneNode(ch, `${key}.${ch.id ?? idx}`)}
                </div>
              ))
            : null}
        </div>
      );

    case "TabsContainer":
      return (
        <section
          key={key}
          data-tone-block="TabsContainer"
          className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
        >
          <div className="text-sm font-medium text-[var(--tone-text-primary)]">{heading}</div>
          <div className="space-y-3">{children}</div>
        </section>
      );

    case "PropertyDrawer":
      return (
        <aside
          key={key}
          data-tone-block="PropertyDrawer"
          className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] p-4"
        >
          <div className="text-sm font-medium text-[var(--tone-text-primary)]">{heading}</div>
          {children}
        </aside>
      );

    case "MetricStrip": {
      const items = Array.isArray(node.items) ? node.items : [];
      const metrics = Array.isArray(node.binding?.metrics)
        ? (node.binding.metrics as Array<Record<string, unknown>>)
        : [];
      const cards = items.length > 0 ? items : metrics;
      return (
        <div key={key} data-tone-block="MetricStrip" className="space-y-2">
          {node.title ? (
            <div className="text-sm font-medium text-[var(--tone-text-primary)]">{node.title}</div>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-3">
            {cards.map((item, idx) => (
              <div
                key={`${key}.metric.${idx}`}
                className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] p-3"
              >
                <div className="text-xs text-[var(--tone-text-secondary)]">
                  {asText(item.label ?? item.field_key)}
                </div>
                <div className="mt-1 text-lg font-semibold text-[var(--tone-text-primary)]">
                  {asText(item.value ?? item.aggregate ?? "—")}
                </div>
                {item.delta ? (
                  <div className="mt-0.5 text-xs text-[var(--tone-text-secondary)]">
                    {asText(item.delta)}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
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
        <section
          key={key}
          data-tone-block="DataGridBlock"
          className="overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
        >
          {node.title ? (
            <div className="border-b border-[var(--tone-border)] px-4 py-2.5 text-sm font-medium text-[var(--tone-text-primary)]">
              {node.title}
            </div>
          ) : null}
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
                {rows.map((row, rIdx) => (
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
                ))}
              </tbody>
            </table>
          </div>
        </section>
      );
    }

    case "ApprovalActionCard": {
      const scopeList = Array.isArray(node.scope) ? node.scope : [];
      return (
        <section
          key={key}
          data-tone-block="ApprovalActionCard"
          className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-[var(--tone-text-primary)]">{heading}</span>
            {node.riskLevel ? (
              <span className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] px-2 py-0.5 text-xs text-[var(--tone-text-secondary)]">
                {node.riskLevel}
              </span>
            ) : null}
          </div>
          {scopeList.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {scopeList.map((sc, idx) => (
                <span
                  key={`${key}.scope.${idx}`}
                  className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2 py-0.5 text-xs text-[var(--tone-text-secondary)]"
                >
                  {sc}
                </span>
              ))}
            </div>
          ) : null}
        </section>
      );
    }

    default:
      return (
        <section
          key={key}
          data-tone-block={node.type}
          className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-[var(--tone-text-primary)]">{heading}</span>
            <span className="text-xs text-[var(--tone-text-secondary)]">{node.type}</span>
          </div>
          {children}
        </section>
      );
  }
}

/**
 * Safe declarative L1 Tone Blocks IR renderer for `render_tier: "l1_block"` slots.
 * Lazy-loaded by `ShellViewHost` so it adds zero bytes to the Web Shell main bundle.
 */
export function L1ToneBlockView({ doc, title }: L1ToneBlockViewProps) {
  const pageTitle = doc.title || title || "";
  return (
    <div
      data-testid="l1-tone-block-view"
      className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-4 py-2"
    >
      {pageTitle ? (
        <header className="space-y-1">
          <h1 className="text-lg font-semibold text-[var(--tone-text-primary)]">{pageTitle}</h1>
          {doc.description ? (
            <p className="text-xs text-[var(--tone-text-secondary)]">{doc.description}</p>
          ) : null}
        </header>
      ) : null}
      {doc.nodes.map((node, idx) => renderToneNode(node, `root.${node.id ?? idx}`))}
    </div>
  );
}
