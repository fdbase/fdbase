import { type FormEvent, type KeyboardEvent, type ReactNode, useMemo, useState } from "react";

import type { ToneIRNode } from "@/shell/tone-ir";
import {
  TONE_STYLES,
  type ToneBlockRuntime,
  asFiniteNumber,
  asRecordList,
  asStringList,
  asText,
  humanizeToneBlockError,
  resolveNodeDataset,
} from "@/shell/tone-blocks-shared";

type FormFieldKind = "text" | "number" | "select" | "textarea" | "checkbox" | "date";

interface NormalizedFormField {
  key: string;
  label: string;
  kind: FormFieldKind;
  required: boolean;
  placeholder: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  defaultValue: unknown;
}

function normalizeFieldKind(raw: unknown): FormFieldKind {
  const kind = asText(raw).trim().toLowerCase();
  if (kind === "number" || kind === "integer" || kind === "float" || kind === "currency") {
    return "number";
  }
  if (kind === "select" || kind === "enum" || kind === "choice") return "select";
  if (kind === "textarea" || kind === "multiline" || kind === "long_text") return "textarea";
  if (kind === "checkbox" || kind === "boolean" || kind === "bool" || kind === "toggle") {
    return "checkbox";
  }
  if (kind === "date" || kind === "datetime") return "date";
  return "text";
}

function parseFieldOptions(raw: unknown): ReadonlyArray<{ value: string; label: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ value: string; label: string }> = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push({ value: item, label: item });
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const value = asText(rec.value ?? rec.id ?? rec.label);
      const label = asText(rec.label ?? rec.title ?? value);
      if (value) out.push({ value, label });
    }
  }
  return out;
}

function normalizeFormFields(node: ToneIRNode): ReadonlyArray<NormalizedFormField> {
  const rawFields = asRecordList(
    node.binding?.form_fields ?? node.items ?? node.parameters ?? node.props?.fields,
  );
  return rawFields.map((field, idx) => {
    const key = asText(field.field_key ?? field.name ?? field.id) || `field_${idx}`;
    const label = asText(field.label ?? field.title ?? field.field_key ?? field.name) || key;
    const options = parseFieldOptions(field.options ?? field.choices ?? field.enum);
    const kind =
      options.length > 0 && !field.type
        ? "select"
        : normalizeFieldKind(field.type ?? field.input_type ?? field.kind);
    const defaultValue =
      field.value ?? field.defaultValue ?? field.default ?? (kind === "checkbox" ? false : "");
    return {
      key,
      label,
      kind,
      required: Boolean(field.required),
      placeholder: asText(field.placeholder),
      options,
      defaultValue,
    };
  });
}

export function ToneTabsContainer({
  node,
  nodeKey,
  heading,
  depth,
  renderChild,
}: {
  node: ToneIRNode;
  nodeKey: string;
  heading: string;
  depth: number;
  renderChild: (child: ToneIRNode, childKey: string, nextDepth: number) => ReactNode;
}) {
  const tabChildren = Array.isArray(node.children) ? node.children : [];
  const rawInitial = asFiniteNumber(node.props?.defaultActiveTab ?? node.props?.activeTab);
  const initialIndex =
    rawInitial !== null &&
    Number.isInteger(rawInitial) &&
    rawInitial >= 0 &&
    rawInitial < tabChildren.length
      ? rawInitial
      : 0;
  const [activeIndex, setActiveIndex] = useState(initialIndex);
  const safeIndex =
    tabChildren.length > 0 ? Math.min(Math.max(activeIndex, 0), tabChildren.length - 1) : 0;
  const activeChild = tabChildren[safeIndex];
  const baseId = `tone-tabs-${nodeKey.replace(/[^a-zA-Z0-9_-]/g, "-")}`;

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (tabChildren.length <= 1) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      setActiveIndex((idx + 1) % tabChildren.length);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      setActiveIndex((idx - 1 + tabChildren.length) % tabChildren.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(tabChildren.length - 1);
    }
  };

  return (
    <section data-tone-block="TabsContainer" className={TONE_STYLES.surfaceCardSpaced}>
      <div className={TONE_STYLES.heading}>{heading}</div>
      {tabChildren.length > 0 ? (
        <>
          <div className={TONE_STYLES.chipRow} role="tablist" aria-label={heading}>
            {tabChildren.map((ch, idx) => {
              const isSelected = idx === safeIndex;
              const tabId = `${baseId}-tab-${idx}`;
              const panelId = `${baseId}-panel-${idx}`;
              return (
                <button
                  key={`${nodeKey}.tab.${ch.id ?? idx}`}
                  type="button"
                  role="tab"
                  id={tabId}
                  aria-selected={isSelected}
                  aria-controls={panelId}
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => setActiveIndex(idx)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  className={`${TONE_STYLES.tabButton} ${
                    isSelected ? TONE_STYLES.tabActive : TONE_STYLES.tabInactive
                  }`}
                >
                  {ch.title || ch.label || ch.id || ch.type}
                </button>
              );
            })}
          </div>
          {activeChild ? (
            <div
              role="tabpanel"
              id={`${baseId}-panel-${safeIndex}`}
              aria-labelledby={`${baseId}-tab-${safeIndex}`}
              className="space-y-3"
            >
              {renderChild(activeChild, `${nodeKey}.${activeChild.id ?? safeIndex}`, depth + 1)}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

export function ToneFormBlock({
  node,
  nodeKey,
  heading,
  runtime,
}: {
  node: ToneIRNode;
  nodeKey: string;
  heading: string;
  runtime: ToneBlockRuntime;
}) {
  const fields = useMemo(() => normalizeFormFields(node), [node]);
  const formId = node.id || asText(node.props?.form_id ?? node.props?.formId) || heading;
  const submitLabel =
    asText(node.action?.submit_label ?? node.props?.submitLabel) ||
    (runtime.isZh ? "提交表单" : "Submit Form");

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    for (const f of fields) {
      initial[f.key] = f.kind === "checkbox" ? Boolean(f.defaultValue) : asText(f.defaultValue);
    }
    return initial;
  });
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<"idle" | "submitting" | "success" | "error">("idle");
  const [feedback, setFeedback] = useState<string | null>(null);

  const updateField = (key: string, nextValue: unknown) => {
    setValues((prev) => ({ ...prev, [key]: nextValue }));
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    if (status === "success" || status === "error") {
      setStatus("idle");
      setFeedback(null);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (status === "submitting") return;

    const nextErrors: Record<string, string> = {};
    const normalizedValues: Record<string, unknown> = {};

    for (const field of fields) {
      const rawVal = values[field.key];
      if (field.kind === "checkbox") {
        const checked = Boolean(rawVal);
        if (field.required && !checked) {
          nextErrors[field.key] = runtime.isZh
            ? `请勾选「${field.label}」`
            : `${field.label} is required`;
        }
        normalizedValues[field.key] = checked;
        continue;
      }

      const strVal = asText(rawVal).trim();
      if (field.required && !strVal) {
        nextErrors[field.key] = runtime.isZh
          ? `请填写「${field.label}」`
          : `${field.label} is required`;
        continue;
      }

      if (field.kind === "number") {
        if (strVal === "") {
          normalizedValues[field.key] = null;
        } else {
          const parsed = Number(strVal);
          if (!Number.isFinite(parsed)) {
            nextErrors[field.key] = runtime.isZh
              ? `「${field.label}」须为有效数字`
              : `${field.label} must be a valid number`;
          } else {
            normalizedValues[field.key] = parsed;
          }
        }
      } else {
        normalizedValues[field.key] = strVal;
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      setStatus("error");
      setFeedback(
        runtime.isZh ? "请先完善必填或格式有误的字段。" : "Please fix the highlighted fields.",
      );
      return;
    }

    if (!runtime.onSubmitForm) {
      setStatus("error");
      setFeedback(
        runtime.isZh
          ? "当前预览未绑定表单提交处理程序。"
          : "Form submission handler is unavailable in preview.",
      );
      return;
    }

    setFieldErrors({});
    setStatus("submitting");
    setFeedback(null);
    try {
      await runtime.onSubmitForm(formId, normalizedValues, node);
      setStatus("success");
      setFeedback(runtime.isZh ? "提交成功。" : "Submitted successfully.");
    } catch (err) {
      setStatus("error");
      setFeedback(humanizeToneBlockError(err, runtime.isZh));
    }
  };

  return (
    <section data-tone-block="FormBlock" className={TONE_STYLES.surfaceCardSpaced}>
      <div className={TONE_STYLES.heading}>{heading}</div>
      <form
        noValidate
        data-tone-form-id={formId}
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-3"
      >
        {fields.length > 0 ? (
          <div className="grid gap-3 sm:grid-cols-2">
            {fields.map((field, idx) => {
              const inputId = `${nodeKey}-fld-${idx}`.replace(/[^a-zA-Z0-9_-]/g, "-");
              const errMsg = fieldErrors[field.key];
              const currentValue = values[field.key];

              if (field.kind === "checkbox") {
                return (
                  <div
                    key={`${nodeKey}.fld.${field.key}`}
                    className="flex flex-col justify-center gap-1 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] p-3"
                  >
                    <label
                      htmlFor={inputId}
                      className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--tone-ink)]"
                    >
                      <input
                        id={inputId}
                        name={field.key}
                        type="checkbox"
                        checked={Boolean(currentValue)}
                        required={field.required}
                        aria-invalid={Boolean(errMsg)}
                        onChange={(e) => updateField(field.key, e.target.checked)}
                        className="tone-focus h-3.5 w-3.5 accent-[var(--tone-accent)]"
                      />
                      <span>
                        {field.label}
                        {field.required ? " *" : ""}
                      </span>
                    </label>
                    {errMsg ? (
                      <span role="alert" className="text-xs text-[var(--tone-danger-ink)]">
                        {errMsg}
                      </span>
                    ) : null}
                  </div>
                );
              }

              return (
                <div
                  key={`${nodeKey}.fld.${field.key}`}
                  className={`space-y-1 ${field.kind === "textarea" ? "sm:col-span-2" : ""}`}
                >
                  <label
                    htmlFor={inputId}
                    className="block text-xs font-medium text-[var(--tone-ink-secondary)]"
                  >
                    {field.label}
                    {field.required ? (
                      <span aria-hidden="true" className="ml-0.5 text-[var(--tone-danger-ink)]">
                        *
                      </span>
                    ) : null}
                  </label>
                  {field.kind === "textarea" ? (
                    <textarea
                      id={inputId}
                      name={field.key}
                      rows={3}
                      required={field.required}
                      aria-invalid={Boolean(errMsg)}
                      placeholder={field.placeholder}
                      value={asText(currentValue)}
                      onChange={(e) => updateField(field.key, e.target.value)}
                      className={TONE_STYLES.input}
                    />
                  ) : field.kind === "select" ? (
                    <select
                      id={inputId}
                      name={field.key}
                      required={field.required}
                      aria-invalid={Boolean(errMsg)}
                      value={asText(currentValue)}
                      onChange={(e) => updateField(field.key, e.target.value)}
                      className={TONE_STYLES.input}
                    >
                      <option value="">
                        {field.placeholder || (runtime.isZh ? "请选择" : "Select an option")}
                      </option>
                      {field.options.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id={inputId}
                      name={field.key}
                      type={field.kind}
                      required={field.required}
                      aria-invalid={Boolean(errMsg)}
                      placeholder={field.placeholder}
                      value={asText(currentValue)}
                      onChange={(e) => updateField(field.key, e.target.value)}
                      className={TONE_STYLES.input}
                    />
                  )}
                  {errMsg ? (
                    <span role="alert" className="block text-xs text-[var(--tone-danger-ink)]">
                      {errMsg}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            disabled={status === "submitting"}
            aria-busy={status === "submitting"}
            className={TONE_STYLES.primaryButton}
          >
            {status === "submitting" ? (runtime.isZh ? "提交中…" : "Submitting…") : submitLabel}
          </button>
          {feedback ? (
            <span
              role={status === "error" ? "alert" : "status"}
              className={
                status === "error"
                  ? "text-xs text-[var(--tone-danger-ink)]"
                  : "text-xs text-[var(--tone-success-ink)]"
              }
            >
              {feedback}
            </span>
          ) : null}
        </div>
      </form>
    </section>
  );
}

export function ToneApprovalActionCard({
  node,
  nodeKey,
  heading,
  runtime,
}: {
  node: ToneIRNode;
  nodeKey: string;
  heading: string;
  runtime: ToneBlockRuntime;
}) {
  const scopeList = asStringList(node.scope);
  const params = asRecordList(node.parameters);
  const rawInitialStatus = asText(node.props?.status).trim().toLowerCase();
  const initialDecision: "pending" | "approved" | "rejected" =
    rawInitialStatus === "approved"
      ? "approved"
      : rawInitialStatus === "rejected"
        ? "rejected"
        : "pending";
  const allowNote = node.props?.allow_note !== false && node.props?.allowNote !== false;

  const [decisionState, setDecisionState] = useState<"pending" | "approved" | "rejected">(
    initialDecision,
  );
  const [note, setNote] = useState("");
  const [busyAction, setBusyAction] = useState<"approve" | "reject" | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const canDecide = Boolean(runtime.onApprovalDecision);
  const disabledReason = runtime.isZh
    ? "当前预览未绑定审批回调"
    : "Approval handler is not bound in preview";
  const noteInputId = `${nodeKey}-note`.replace(/[^a-zA-Z0-9_-]/g, "-");

  const handleDecision = async (decision: "approve" | "reject") => {
    if (!runtime.onApprovalDecision || busyAction || decisionState !== "pending") return;
    setBusyAction(decision);
    setErrorMsg(null);
    try {
      await runtime.onApprovalDecision(decision, node, note.trim() || undefined);
      setDecisionState(decision === "approve" ? "approved" : "rejected");
    } catch (err) {
      setErrorMsg(humanizeToneBlockError(err, runtime.isZh));
    } finally {
      setBusyAction(null);
    }
  };

  const statusBadgeClass =
    decisionState === "approved"
      ? "rounded-[var(--tone-radius-sm)] border border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] px-2 py-0.5 text-xs font-medium text-[var(--tone-success-ink)]"
      : decisionState === "rejected"
        ? "rounded-[var(--tone-radius-sm)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-2 py-0.5 text-xs font-medium text-[var(--tone-danger-ink)]"
        : TONE_STYLES.pill;

  const statusLabel =
    decisionState === "approved"
      ? runtime.isZh
        ? "已批准"
        : "Approved"
      : decisionState === "rejected"
        ? runtime.isZh
          ? "已拒绝"
          : "Rejected"
        : runtime.isZh
          ? "待审批"
          : "Pending";

  return (
    <section
      data-tone-block="ApprovalActionCard"
      data-approval-status={decisionState}
      className={TONE_STYLES.elevatedCard}
    >
      <div className={TONE_STYLES.rowHeader}>
        <span className={TONE_STYLES.heading}>{heading}</span>
        <div className={TONE_STYLES.chipRow}>
          {node.riskLevel ? <span className={TONE_STYLES.pill}>{node.riskLevel}</span> : null}
          <span className={statusBadgeClass}>{statusLabel}</span>
        </div>
      </div>
      {scopeList.length > 0 ? (
        <div className={TONE_STYLES.chipRow}>
          {scopeList.map((sc, idx) => (
            <span key={`${nodeKey}.scope.${idx}`} className={TONE_STYLES.surfacePill}>
              {sc}
            </span>
          ))}
        </div>
      ) : null}
      {params.length > 0 ? (
        <dl className="grid gap-1 text-xs sm:grid-cols-2">
          {params.map((param, idx) => (
            <div key={`${nodeKey}.param.${idx}`} className="flex justify-between gap-2">
              <dt className={TONE_STYLES.metaText}>{asText(param.label ?? param.name)}</dt>
              <dd className="font-medium text-[var(--tone-ink)]">{asText(param.value)}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {decisionState === "pending" && allowNote ? (
        <div className="space-y-1 pt-1">
          <label htmlFor={noteInputId} className="sr-only">
            {runtime.isZh ? "审批备注" : "Approval note"}
          </label>
          <input
            id={noteInputId}
            type="text"
            value={note}
            disabled={Boolean(busyAction)}
            onChange={(e) => setNote(e.target.value)}
            placeholder={runtime.isZh ? "审批备注（可选）" : "Optional decision note"}
            className={TONE_STYLES.input}
          />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          data-approval-action="approve"
          disabled={!canDecide || decisionState !== "pending" || Boolean(busyAction)}
          aria-disabled={!canDecide || decisionState !== "pending"}
          title={!canDecide ? disabledReason : undefined}
          onClick={() => void handleDecision("approve")}
          className={TONE_STYLES.primaryButton}
        >
          {busyAction === "approve"
            ? runtime.isZh
              ? "处理中…"
              : "Approving…"
            : runtime.isZh
              ? "批准"
              : "Approve"}
        </button>
        <button
          type="button"
          data-approval-action="reject"
          disabled={!canDecide || decisionState !== "pending" || Boolean(busyAction)}
          aria-disabled={!canDecide || decisionState !== "pending"}
          title={!canDecide ? disabledReason : undefined}
          onClick={() => void handleDecision("reject")}
          className={TONE_STYLES.dangerButton}
        >
          {busyAction === "reject"
            ? runtime.isZh
              ? "处理中…"
              : "Rejecting…"
            : runtime.isZh
              ? "拒绝"
              : "Reject"}
        </button>
        {!canDecide && decisionState === "pending" ? (
          <span className={TONE_STYLES.mutedText}>{disabledReason}</span>
        ) : null}
      </div>
      {errorMsg ? (
        <div
          role="alert"
          className="text-[length:var(--tone-text-sm)] text-[var(--tone-danger-ink)]"
        >
          {errorMsg}
        </div>
      ) : null}
    </section>
  );
}

export function ToneActionButtonBlock({
  node,
  nodeKey,
  heading,
  actionType,
  runtime,
}: {
  node: ToneIRNode;
  nodeKey: string;
  heading: string;
  actionType: "export_doc" | "run_agent";
  runtime: ToneBlockRuntime;
}) {
  const [status, setStatus] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [feedback, setFeedback] = useState<string | null>(null);

  const canRun = Boolean(runtime.onAction);
  const disabledReason = runtime.isZh
    ? "预览模式暂未绑定执行动作"
    : "Action handler is not connected in preview";
  const paperSize = actionType === "export_doc" ? asText(node.action?.paper_size) : "";
  const format = actionType === "export_doc" ? asText(node.action?.format) : "";
  const contextFields = actionType === "run_agent" ? asStringList(node.action?.context_fields) : [];

  const handleClick = async () => {
    if (!runtime.onAction || status === "busy") return;
    setStatus("busy");
    setFeedback(null);
    try {
      await runtime.onAction(actionType, node);
      setStatus("done");
      setFeedback(runtime.isZh ? "已执行完成" : "Completed");
    } catch (err) {
      setStatus("error");
      setFeedback(humanizeToneBlockError(err, runtime.isZh));
    }
  };

  return (
    <section
      data-tone-block={actionType === "export_doc" ? "ExportDocButton" : "RunAgentButton"}
      className={TONE_STYLES.surfaceCard}
    >
      <div className={TONE_STYLES.rowHeader}>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-tone-action={actionType}
            disabled={!canRun || status === "busy"}
            aria-disabled={!canRun}
            aria-busy={status === "busy"}
            title={!canRun ? disabledReason : undefined}
            onClick={() => void handleClick()}
            className={canRun ? TONE_STYLES.primaryButton : TONE_STYLES.actionButton}
          >
            {status === "busy" ? (runtime.isZh ? "执行中…" : "Running…") : heading}
          </button>
          {!canRun ? <span className={TONE_STYLES.mutedText}>{disabledReason}</span> : null}
          {feedback ? (
            <span
              role={status === "error" ? "alert" : "status"}
              className={
                status === "error"
                  ? "text-xs text-[var(--tone-danger-ink)]"
                  : "text-xs text-[var(--tone-success-ink)]"
              }
            >
              {feedback}
            </span>
          ) : null}
        </div>
        {actionType === "export_doc" ? (
          <div className={TONE_STYLES.chipRow}>
            {paperSize ? <span className={TONE_STYLES.pill}>{paperSize}</span> : null}
            {format ? <span className={TONE_STYLES.pill}>{format}</span> : null}
          </div>
        ) : contextFields.length > 0 ? (
          <div className={TONE_STYLES.chipRow}>
            {contextFields.map((field, idx) => (
              <span key={`${nodeKey}.agent.${idx}`} className={TONE_STYLES.pill}>
                {field}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}

interface TableColumnSpec {
  key: string;
  label: string;
}

export function resolveDataGridModel(
  node: ToneIRNode,
  runtime: Pick<ToneBlockRuntime, "datasets" | "resolveDataset">,
): {
  columns: ReadonlyArray<TableColumnSpec>;
  rows: ReadonlyArray<ReadonlyArray<unknown>>;
} {
  const rawCols = Array.isArray(node.columns)
    ? node.columns
    : Array.isArray(node.binding?.columns)
      ? (node.binding.columns as Array<string | Record<string, unknown>>)
      : [];

  const liveRows = resolveNodeDataset(node, runtime);
  const rawNode = node as unknown as Record<string, unknown>;
  const inlineRecordRows = asRecordList(node.props?.data ?? node.props?.rows ?? rawNode.data);

  let columns: TableColumnSpec[] = rawCols.map((c, idx) => {
    if (typeof c === "string") return { key: c, label: c };
    const key = asText(c.field_key ?? c.key ?? c.name ?? c.label) || `col_${idx}`;
    const label = asText(c.label ?? c.title ?? c.field_key ?? c.key) || key;
    return { key, label };
  });

  const recordSource =
    liveRows && liveRows.length > 0
      ? liveRows
      : inlineRecordRows.length > 0
        ? inlineRecordRows
        : null;

  if (recordSource) {
    if (columns.length === 0) {
      const firstRec = recordSource[0]!;
      columns = Object.keys(firstRec).map((k) => ({ key: k, label: k }));
    }
    const rows = recordSource.map((rec) => columns.map((col) => rec[col.key] ?? rec[col.label]));
    return { columns, rows };
  }

  const inlineRows = Array.isArray(node.rows) ? node.rows : [];
  const tupleRows: Array<ReadonlyArray<unknown>> = [];
  for (const row of inlineRows) {
    if (Array.isArray(row)) {
      tupleRows.push(row);
    } else if (row && typeof row === "object") {
      const rec = row as Record<string, unknown>;
      if (columns.length === 0) {
        columns = Object.keys(rec).map((k) => ({ key: k, label: k }));
      }
      tupleRows.push(columns.map((col) => rec[col.key] ?? rec[col.label]));
    }
  }
  return { columns, rows: tupleRows };
}

export function ToneDataGridBlock({
  node,
  nodeKey,
  runtime,
}: {
  node: ToneIRNode;
  nodeKey: string;
  runtime: ToneBlockRuntime;
}) {
  const { columns, rows } = useMemo(() => resolveDataGridModel(node, runtime), [node, runtime]);
  const [filterText, setFilterText] = useState("");
  const [sortState, setSortState] = useState<{ colIndex: number; dir: "asc" | "desc" } | null>(
    null,
  );

  const visibleRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const filtered = q
      ? rows.filter((row) => row.some((cell) => asText(cell).toLowerCase().includes(q)))
      : rows;

    if (!sortState) return filtered;
    const { colIndex, dir } = sortState;
    const copy = [...filtered];
    copy.sort((a, b) => {
      const av = a[colIndex];
      const bv = b[colIndex];
      const an = asFiniteNumber(av);
      const bn = asFiniteNumber(bv);
      let cmp = 0;
      if (an !== null && bn !== null) {
        cmp = an - bn;
      } else {
        cmp = asText(av).localeCompare(asText(bv), undefined, { numeric: true });
      }
      return dir === "asc" ? cmp : -cmp;
    });
    return copy;
  }, [filterText, rows, sortState]);

  const toggleSort = (colIndex: number) => {
    setSortState((prev) => {
      if (!prev || prev.colIndex !== colIndex) return { colIndex, dir: "asc" };
      if (prev.dir === "asc") return { colIndex, dir: "desc" };
      return null;
    });
  };

  return (
    <section data-tone-block={node.type || "DataGridBlock"} className={TONE_STYLES.tableShell}>
      {node.title || rows.length > 0 ? (
        <div className={TONE_STYLES.tableHeader}>
          <span>{node.title || ""}</span>
          {rows.length > 0 ? (
            <input
              type="search"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder={runtime.isZh ? "筛选行…" : "Filter rows…"}
              aria-label={runtime.isZh ? "筛选表格行" : "Filter table rows"}
              className="tone-focus w-44 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-input)] px-2 py-1 text-base font-normal text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-muted)] focus:border-[var(--tone-accent)] sm:text-xs"
            />
          ) : null}
        </div>
      ) : null}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs">
          {columns.length > 0 ? (
            <thead>
              <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-elevated)]">
                {columns.map((col, idx) => {
                  const isSorted = sortState?.colIndex === idx;
                  const ariaSort = isSorted
                    ? sortState.dir === "asc"
                      ? "ascending"
                      : "descending"
                    : "none";
                  return (
                    <th
                      key={`${nodeKey}.col.${idx}`}
                      aria-sort={ariaSort}
                      className="px-3 py-2 font-medium text-[var(--tone-ink-secondary)]"
                    >
                      <button
                        type="button"
                        onClick={() => toggleSort(idx)}
                        className="tone-focus inline-flex cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] text-left font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                      >
                        <span>{col.label}</span>
                        {isSorted ? (
                          <span aria-hidden="true">{sortState.dir === "asc" ? "↑" : "↓"}</span>
                        ) : null}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
          ) : null}
          <tbody>
            {visibleRows.map((row, rIdx) => (
              <tr
                key={`${nodeKey}.row.${rIdx}`}
                className="border-b border-[var(--tone-border)] last:border-b-0"
              >
                {row.map((cell, cIdx) => (
                  <td
                    key={`${nodeKey}.cell.${rIdx}.${cIdx}`}
                    className="tone-tabular px-3 py-2 text-[var(--tone-ink)]"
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

function computeDatasetAggregate(
  rows: ReadonlyArray<Record<string, unknown>>,
  fieldKey: string,
  aggregate: string,
): string | null {
  const agg = aggregate.trim().toLowerCase();
  if (agg === "count") return String(rows.length);
  const nums: number[] = [];
  for (const row of rows) {
    const val = asFiniteNumber(row[fieldKey]);
    if (val !== null) nums.push(val);
  }
  if (nums.length === 0) return null;
  if (agg === "sum") {
    const total = nums.reduce((a, b) => a + b, 0);
    return Number.isInteger(total) ? String(total) : total.toFixed(2);
  }
  if (agg === "avg" || agg === "mean") {
    const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
    return avg.toFixed(1);
  }
  if (agg === "min") return String(Math.min(...nums));
  if (agg === "max") return String(Math.max(...nums));
  return null;
}

export function ToneMetricStrip({
  node,
  nodeKey,
  runtime,
}: {
  node: ToneIRNode;
  nodeKey: string;
  runtime: ToneBlockRuntime;
}) {
  const liveRows = resolveNodeDataset(node, runtime);
  const rawNode = node as unknown as Record<string, unknown>;
  const declaredItems = asRecordList(
    node.items ?? node.binding?.metrics ?? node.props?.metrics ?? node.props?.data ?? rawNode.data,
  );

  const cards: Array<{ label: string; value: string; delta: string }> = [];
  if (declaredItems.length > 0) {
    for (const item of declaredItems) {
      const fieldKey = asText(item.field_key ?? item.fieldKey);
      const aggregate = asText(item.aggregate);
      const computed =
        liveRows && fieldKey && aggregate
          ? computeDatasetAggregate(liveRows, fieldKey, aggregate)
          : null;
      cards.push({
        label: asText(item.label ?? item.title ?? fieldKey),
        value: computed ?? (asText(item.value ?? item.aggregate) || "—"),
        delta: asText(item.delta),
      });
    }
  } else if (liveRows && liveRows.length > 0) {
    const singleField = asText(node.binding?.value_field_key ?? node.props?.value_field_key);
    const singleAgg = asText(node.binding?.aggregate ?? node.props?.aggregate);
    if (singleField && singleAgg) {
      const computed = computeDatasetAggregate(liveRows, singleField, singleAgg);
      cards.push({
        label: node.title || node.label || singleField,
        value: computed ?? "—",
        delta: asText(node.props?.delta),
      });
    } else {
      for (const row of liveRows) {
        cards.push({
          label: asText(row.label ?? row.title ?? row.name),
          value: asText(row.value) || "—",
          delta: asText(row.delta),
        });
      }
    }
  } else if (node.props && ("value" in node.props || "metric" in node.props)) {
    cards.push({
      label: node.title || node.label || node.id || "",
      value: asText(node.props.value ?? node.props.metric) || "—",
      delta: asText(node.props.delta),
    });
  }

  return (
    <div data-tone-block={node.type || "MetricStrip"} className="space-y-2">
      {node.title ? <div className={TONE_STYLES.heading}>{node.title}</div> : null}
      <div className="grid gap-3 sm:grid-cols-3">
        {cards.map((item, idx) => (
          <div key={`${nodeKey}.metric.${idx}`} className={TONE_STYLES.metricCard}>
            <div className={TONE_STYLES.metaText}>{item.label}</div>
            <div className="tone-tabular mt-1 text-lg font-semibold text-[var(--tone-ink)]">
              {item.value}
            </div>
            {item.delta ? (
              <div className={`tone-tabular mt-0.5 ${TONE_STYLES.metaText}`}>{item.delta}</div>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
