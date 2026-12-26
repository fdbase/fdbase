import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  memo,
  useMemo,
  useRef,
  useState,
} from "react";

import type { ToneIRNode } from "@/shell/tone-ir";
import {
  TONE_STYLES,
  type ToneBlockRuntime,
  asFiniteNumber,
  asRecordList,
  asStringList,
  asText,
  filterDataGridRows,
  hasActivePageFilter,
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
  const k = asText(raw).trim().toLowerCase();
  if (/^(?:number|integer|float|currency)$/.test(k)) return "number";
  if (/^(?:select|enum|choice)$/.test(k)) return "select";
  if (/^(?:textarea|multiline|long_text)$/.test(k)) return "textarea";
  if (/^(?:checkbox|boolean|bool|toggle)$/.test(k)) return "checkbox";
  if (/^(?:date|datetime)$/.test(k)) return "date";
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
  const raw = asRecordList(
    node.binding?.form_fields ?? node.items ?? node.parameters ?? node.props?.fields,
  );
  return raw.map((f, idx) => {
    const key = asText(f.field_key ?? f.name ?? f.id) || `field_${idx}`;
    const label = asText(f.label ?? f.title ?? f.field_key ?? f.name) || key;
    const options = parseFieldOptions(f.options ?? f.choices ?? f.enum);
    const kind =
      options.length > 0 && !f.type
        ? "select"
        : normalizeFieldKind(f.type ?? f.input_type ?? f.kind);
    const defaultValue =
      f.value ?? f.defaultValue ?? f.default ?? (kind === "checkbox" ? false : "");
    return {
      key,
      label,
      kind,
      required: Boolean(f.required),
      placeholder: asText(f.placeholder),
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
  const rawInit = asFiniteNumber(node.props?.defaultActiveTab ?? node.props?.activeTab);
  const initIdx =
    rawInit !== null && Number.isInteger(rawInit) && rawInit >= 0 && rawInit < tabChildren.length
      ? rawInit
      : 0;
  const [activeIndex, setActiveIndex] = useState(initIdx);
  const safeIndex =
    tabChildren.length > 0 ? Math.min(Math.max(activeIndex, 0), tabChildren.length - 1) : 0;
  const activeChild = tabChildren[safeIndex];
  const baseId = `tone-tabs-${nodeKey.replace(/[^a-zA-Z0-9_-]/g, "-")}`;

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const len = tabChildren.length;
    if (len <= 1) return;
    const keyMap: Record<string, number> = {
      ArrowRight: (idx + 1) % len,
      ArrowLeft: (idx - 1 + len) % len,
      Home: 0,
      End: len - 1,
    };
    const next = keyMap[event.key];
    if (next !== undefined) {
      event.preventDefault();
      setActiveIndex(next);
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
              return (
                <button
                  key={`${nodeKey}.tab.${ch.id ?? idx}`}
                  type="button"
                  role="tab"
                  id={`${baseId}-tab-${idx}`}
                  aria-selected={isSelected}
                  aria-controls={`${baseId}-panel-${idx}`}
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => setActiveIndex(idx)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  className={`${TONE_STYLES.tabButton} ${isSelected ? TONE_STYLES.tabActive : TONE_STYLES.tabInactive}`}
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

interface BaseBlockProps {
  node: ToneIRNode;
  nodeKey: string;
  heading: string;
  runtime: ToneBlockRuntime;
}

interface NodeRuntimeProps {
  node: ToneIRNode;
  nodeKey: string;
  runtime: ToneBlockRuntime;
}

function StatusFeedback({ isError, text }: { isError: boolean; text: string | null }) {
  if (!text) return null;
  return (
    <span
      role={isError ? "alert" : "status"}
      className={
        isError ? "text-xs text-[var(--tone-danger-ink)]" : "text-xs text-[var(--tone-success-ink)]"
      }
    >
      {text}
    </span>
  );
}

export function ToneFormBlock({ node, nodeKey, heading, runtime }: BaseBlockProps) {
  const msg = (zh: string, en: string) => (runtime.isZh ? zh : en);
  const fields = useMemo(() => normalizeFormFields(node), [node]);
  const formId = node.id || asText(node.props?.form_id ?? node.props?.formId) || heading;
  const submitLabel =
    asText(node.action?.submit_label ?? node.props?.submitLabel) || msg("提交表单", "Submit Form");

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
          nextErrors[field.key] = msg(`请勾选「${field.label}」`, `${field.label} is required`);
        }
        normalizedValues[field.key] = checked;
        continue;
      }

      const strVal = asText(rawVal).trim();
      if (field.required && !strVal) {
        nextErrors[field.key] = msg(`请填写「${field.label}」`, `${field.label} is required`);
        continue;
      }

      if (field.kind === "number") {
        const parsed = strVal === "" ? null : Number(strVal);
        if (parsed !== null && !Number.isFinite(parsed)) {
          nextErrors[field.key] = msg(
            `「${field.label}」须为有效数字`,
            `${field.label} must be a valid number`,
          );
        } else {
          normalizedValues[field.key] = parsed;
        }
      } else {
        normalizedValues[field.key] = strVal;
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      setStatus("error");
      setFeedback(msg("请先完善必填或格式有误的字段。", "Please fix the highlighted fields."));
      return;
    }

    if (!runtime.onSubmitForm) {
      setStatus("error");
      setFeedback(
        msg(
          "当前预览未绑定表单提交处理程序。",
          "Form submission handler is unavailable in preview.",
        ),
      );
      return;
    }

    setFieldErrors({});
    setStatus("submitting");
    setFeedback(null);
    try {
      await runtime.onSubmitForm(formId, normalizedValues, node);
      setStatus("success");
      setFeedback(msg("提交成功。", "Submitted successfully."));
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

              const errEl = errMsg ? (
                <span role="alert" className="block text-xs text-[var(--tone-danger-ink)]">
                  {errMsg}
                </span>
              ) : null;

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
                    {errEl}
                  </div>
                );
              }

              const commonInputProps = {
                id: inputId,
                name: field.key,
                required: field.required,
                "aria-invalid": Boolean(errMsg),
                value: asText(currentValue),
                className: TONE_STYLES.input,
              };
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
                      {...commonInputProps}
                      rows={3}
                      placeholder={field.placeholder}
                      onChange={(e) => updateField(field.key, e.target.value)}
                    />
                  ) : field.kind === "select" ? (
                    <select
                      {...commonInputProps}
                      onChange={(e) => updateField(field.key, e.target.value)}
                    >
                      <option value="">
                        {field.placeholder || msg("请选择", "Select an option")}
                      </option>
                      {field.options.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      {...commonInputProps}
                      type={field.kind}
                      placeholder={field.placeholder}
                      onChange={(e) => updateField(field.key, e.target.value)}
                    />
                  )}
                  {errEl}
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
          <StatusFeedback isError={status === "error"} text={feedback} />
        </div>
      </form>
    </section>
  );
}

export function ToneApprovalActionCard({ node, nodeKey, heading, runtime }: BaseBlockProps) {
  const scopeList = asStringList(node.scope);
  const params = asRecordList(node.parameters);
  const rawStatus = asText(node.props?.status).trim().toLowerCase();
  const [decisionState, setDecisionState] = useState<"pending" | "approved" | "rejected">(
    rawStatus === "approved" || rawStatus === "rejected" ? rawStatus : "pending",
  );
  const allowNote = node.props?.allow_note !== false && node.props?.allowNote !== false;
  const [note, setNote] = useState("");
  const [busyAction, setBusyAction] = useState<"approve" | "reject" | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const canDecide = Boolean(runtime.onApprovalDecision);
  const msg = (zh: string, en: string) => (runtime.isZh ? zh : en);
  const disabledReason = msg("当前预览未绑定审批回调", "Approval handler is not bound in preview");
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

  const statusMeta = {
    approved: {
      label: msg("已批准", "Approved"),
      cls: "rounded-[var(--tone-radius-sm)] border border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] px-2 py-0.5 text-xs font-medium text-[var(--tone-success-ink)]",
    },
    rejected: {
      label: msg("已拒绝", "Rejected"),
      cls: "rounded-[var(--tone-radius-sm)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-2 py-0.5 text-xs font-medium text-[var(--tone-danger-ink)]",
    },
    pending: { label: msg("待审批", "Pending"), cls: TONE_STYLES.pill },
  }[decisionState];

  const decisionButtons = [
    ["approve", TONE_STYLES.primaryButton, msg("批准", "Approve"), msg("处理中…", "Approving…")],
    ["reject", TONE_STYLES.dangerButton, msg("拒绝", "Reject"), msg("处理中…", "Rejecting…")],
  ] as const;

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
          <span className={statusMeta.cls}>{statusMeta.label}</span>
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
            {msg("审批备注", "Approval note")}
          </label>
          <input
            id={noteInputId}
            type="text"
            value={note}
            disabled={Boolean(busyAction)}
            onChange={(e) => setNote(e.target.value)}
            placeholder={msg("审批备注（可选）", "Optional decision note")}
            className={TONE_STYLES.input}
          />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {decisionButtons.map(([action, cls, idle, busy]) => (
          <button
            key={action}
            type="button"
            data-approval-action={action}
            disabled={!canDecide || decisionState !== "pending" || Boolean(busyAction)}
            aria-disabled={!canDecide || decisionState !== "pending"}
            title={!canDecide ? disabledReason : undefined}
            onClick={() => void handleDecision(action)}
            className={cls}
          >
            {busyAction === action ? busy : idle}
          </button>
        ))}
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
}: BaseBlockProps & { actionType: "export_doc" | "run_agent" }) {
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
          <StatusFeedback isError={status === "error"} text={feedback} />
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

const VIRTUAL_ROW_THRESHOLD = 50;
const VIRTUAL_ROW_HEIGHT = 36;
const VIRTUAL_VIEWPORT_HEIGHT = 432;
const VIRTUAL_OVERSCAN = 6;
const VISIBLE_ROW_COUNT = Math.ceil(VIRTUAL_VIEWPORT_HEIGHT / VIRTUAL_ROW_HEIGHT);

function renderVirtualSpacer(pos: "top" | "bottom", colSpan: number, height: number) {
  if (height <= 0) return null;
  return (
    <tr aria-hidden="true" role="presentation" data-virtual-spacer={pos}>
      <td colSpan={colSpan} style={{ height, padding: 0, border: 0 }} />
    </tr>
  );
}

export const ToneDataGridBlock = memo(function ToneDataGridBlock({
  node,
  nodeKey,
  runtime,
}: NodeRuntimeProps) {
  const { datasets, resolveDataset } = runtime;
  const { columns, rows } = useMemo(
    () => resolveDataGridModel(node, { datasets, resolveDataset }),
    [datasets, node, resolveDataset],
  );
  const [filterText, setFilterText] = useState("");
  const [sortState, setSortState] = useState<{ colIndex: number; dir: "asc" | "desc" } | null>(
    null,
  );
  const [scrollTop, setScrollTop] = useState(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const pageFilter = runtime.pageFilter;
  const visibleRows = useMemo(() => {
    const filtered = filterDataGridRows(rows, columns, filterText, pageFilter);
    if (!sortState) return filtered;
    const { colIndex, dir } = sortState;
    return [...filtered].sort((a, b) => {
      const an = asFiniteNumber(a[colIndex]);
      const bn = asFiniteNumber(b[colIndex]);
      const cmp =
        an !== null && bn !== null
          ? an - bn
          : asText(a[colIndex]).localeCompare(asText(b[colIndex]), undefined, { numeric: true });
      return dir === "asc" ? cmp : -cmp;
    });
  }, [columns, filterText, pageFilter, rows, sortState]);

  const pageFiltered = hasActivePageFilter(pageFilter);

  const resetScroll = () => {
    setScrollTop(0);
    if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
  };
  const toggleSort = (colIndex: number) => {
    resetScroll();
    setSortState((prev) =>
      !prev || prev.colIndex !== colIndex
        ? { colIndex, dir: "asc" }
        : prev.dir === "asc"
          ? { colIndex, dir: "desc" }
          : null,
    );
  };

  const totalRows = visibleRows.length;
  const isVirtualized = totalRows > VIRTUAL_ROW_THRESHOLD;
  const maxScroll = Math.max(0, totalRows * VIRTUAL_ROW_HEIGHT - VIRTUAL_VIEWPORT_HEIGHT);
  const firstVisible = isVirtualized
    ? Math.floor(Math.min(Math.max(0, scrollTop), maxScroll) / VIRTUAL_ROW_HEIGHT)
    : 0;
  const startIndex = isVirtualized ? Math.max(0, firstVisible - VIRTUAL_OVERSCAN) : 0;
  const endIndex = isVirtualized
    ? Math.min(totalRows, firstVisible + VISIBLE_ROW_COUNT + VIRTUAL_OVERSCAN)
    : totalRows;
  const renderedRows = isVirtualized ? visibleRows.slice(startIndex, endIndex) : visibleRows;
  const spacerColSpan = Math.max(columns.length, renderedRows[0]?.length ?? 1, 1);

  return (
    <section
      data-tone-block={node.type || "DataGridBlock"}
      data-page-filtered={pageFiltered ? "true" : undefined}
      className={TONE_STYLES.tableShell}
    >
      {node.title || rows.length > 0 ? (
        <div className={TONE_STYLES.tableHeader}>
          <span>{node.title || ""}</span>
          {rows.length > 0 ? (
            <input
              type="search"
              value={filterText}
              onChange={(e) => {
                setFilterText(e.target.value);
                resetScroll();
              }}
              placeholder={runtime.isZh ? "筛选行…" : "Filter rows…"}
              aria-label={runtime.isZh ? "筛选表格行" : "Filter table rows"}
              className="tone-focus w-44 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-input)] px-2 py-1 text-base font-normal text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-muted)] focus:border-[var(--tone-accent)] sm:text-xs"
            />
          ) : null}
        </div>
      ) : null}
      <div
        ref={scrollContainerRef}
        data-virtual-scroll-container={isVirtualized ? "true" : undefined}
        onScroll={isVirtualized ? (e) => setScrollTop(e.currentTarget.scrollTop) : undefined}
        style={isVirtualized ? { maxHeight: VIRTUAL_VIEWPORT_HEIGHT } : undefined}
        className={isVirtualized ? "overflow-x-auto overflow-y-auto" : "overflow-x-auto"}
      >
        <table
          data-virtualized={isVirtualized ? "true" : undefined}
          aria-rowcount={isVirtualized ? totalRows + (columns.length > 0 ? 1 : 0) : undefined}
          className="w-full border-collapse text-left text-xs"
        >
          {columns.length > 0 ? (
            <thead className={isVirtualized ? "sticky top-0 z-10" : undefined}>
              <tr
                aria-rowindex={isVirtualized ? 1 : undefined}
                className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-elevated)]"
              >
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
            {renderVirtualSpacer(
              "top",
              spacerColSpan,
              isVirtualized ? startIndex * VIRTUAL_ROW_HEIGHT : 0,
            )}
            {renderedRows.map((row, idx) => {
              const rIdx = startIndex + idx;
              return (
                <tr
                  key={`${nodeKey}.row.${rIdx}`}
                  aria-rowindex={isVirtualized ? rIdx + (columns.length > 0 ? 2 : 1) : undefined}
                  style={isVirtualized ? { height: VIRTUAL_ROW_HEIGHT } : undefined}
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
              );
            })}
            {renderVirtualSpacer(
              "bottom",
              spacerColSpan,
              isVirtualized ? (totalRows - endIndex) * VIRTUAL_ROW_HEIGHT : 0,
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
});

function computeDatasetAggregate(
  rows: ReadonlyArray<Record<string, unknown>>,
  fieldKey: string,
  aggregate: string,
): string | null {
  const agg = aggregate.trim().toLowerCase();
  if (agg === "count") return String(rows.length);
  let count = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const row of rows) {
    const val = asFiniteNumber(row[fieldKey]);
    if (val === null) continue;
    count += 1;
    sum += val;
    if (val < min) min = val;
    if (val > max) max = val;
  }
  if (count === 0) return null;
  if (agg === "sum") return Number.isInteger(sum) ? String(sum) : sum.toFixed(2);
  if (agg === "avg" || agg === "mean") return (sum / count).toFixed(1);
  if (agg === "min") return String(min);
  if (agg === "max") return String(max);
  return null;
}

export const ToneMetricStrip = memo(function ToneMetricStrip({
  node,
  nodeKey,
  runtime,
}: NodeRuntimeProps) {
  const { datasets, resolveDataset } = runtime;
  const cards = useMemo(() => {
    const liveRows = resolveNodeDataset(node, { datasets, resolveDataset });
    const rawNode = node as unknown as Record<string, unknown>;
    const declared = asRecordList(
      node.items ??
        node.binding?.metrics ??
        node.props?.metrics ??
        node.props?.data ??
        rawNode.data,
    );
    if (declared.length > 0) {
      return declared.map((item) => {
        const fieldKey = asText(item.field_key ?? item.fieldKey);
        const aggregate = asText(item.aggregate);
        const computed =
          liveRows && fieldKey && aggregate
            ? computeDatasetAggregate(liveRows, fieldKey, aggregate)
            : null;
        return {
          label: asText(item.label ?? item.title ?? fieldKey),
          value: computed ?? (asText(item.value ?? item.aggregate) || "—"),
          delta: asText(item.delta),
        };
      });
    }
    if (liveRows && liveRows.length > 0) {
      const singleField = asText(node.binding?.value_field_key ?? node.props?.value_field_key);
      const singleAgg = asText(node.binding?.aggregate ?? node.props?.aggregate);
      if (singleField && singleAgg) {
        return [
          {
            label: node.title || node.label || singleField,
            value: computeDatasetAggregate(liveRows, singleField, singleAgg) ?? "—",
            delta: asText(node.props?.delta),
          },
        ];
      }
      return liveRows.map((row) => ({
        label: asText(row.label ?? row.title ?? row.name),
        value: asText(row.value) || "—",
        delta: asText(row.delta),
      }));
    }
    if (node.props && ("value" in node.props || "metric" in node.props)) {
      return [
        {
          label: node.title || node.label || node.id || "",
          value: asText(node.props.value ?? node.props.metric) || "—",
          delta: asText(node.props.delta),
        },
      ];
    }
    return [];
  }, [datasets, node, resolveDataset]);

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
});
