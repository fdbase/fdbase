import type { ApprovalRiskTier, EnrichedApprovalItem } from "@/lib/api-gov-ops";

const FRIENDLY_KEY_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  customer: { zh: "客户", en: "Customer" },
  customer_name: { zh: "客户名称", en: "Customer" },
  supplier: { zh: "供应商", en: "Supplier" },
  vendor: { zh: "供应商", en: "Vendor" },
  recipients: { zh: "接收人", en: "Recipients" },
  recipient: { zh: "接收人", en: "Recipient" },
  margin: { zh: "毛利率", en: "Margin" },
  gross_margin: { zh: "毛利率", en: "Gross Margin" },
  margin_pct: { zh: "毛利率", en: "Margin %" },
  current_margin_pct: { zh: "当前毛利率", en: "Current Margin" },
  floor_price: { zh: "底价", en: "Floor Price" },
  historical_floor_price: { zh: "历史底价", en: "Historical Floor" },
  factory_cost: { zh: "出厂成本", en: "Factory Cost" },
  quote_price: { zh: "报价", en: "Quote Price" },
  amount: { zh: "涉及金额", en: "Amount" },
  amount_cny: { zh: "涉及金额 (CNY)", en: "Amount (CNY)" },
  amount_usd: { zh: "涉及金额 (USD)", en: "Amount (USD)" },
  impact_amount_usd: { zh: "影响金额 (USD)", en: "Impact (USD)" },
  total_amount: { zh: "总金额", en: "Total Amount" },
  currency: { zh: "币种", en: "Currency" },
  affected_rows: { zh: "影响行数", en: "Affected Rows" },
  rows_count: { zh: "记录行数", en: "Row Count" },
  reason: { zh: "触发原因", en: "Trigger Reason" },
  trigger_reason: { zh: "触发原因", en: "Trigger Reason" },
  summary: { zh: "事项摘要", en: "Summary" },
  description: { zh: "详细说明", en: "Description" },
  action: { zh: "执行动作", en: "Action" },
  step: { zh: "执行步骤", en: "Step" },
  step_index: { zh: "流程步骤", en: "Step Index" },
  step_name: { zh: "步骤名称", en: "Step Name" },
  target: { zh: "目标对象", en: "Target" },
  sku: { zh: "商品编码", en: "SKU" },
  delta: { zh: "变化幅度", en: "Delta" },
  tool: { zh: "调用工具", en: "Tool" },
  tool_name: { zh: "调用工具", en: "Tool" },
  branch: { zh: "代码分支", en: "Branch" },
  repo: { zh: "代码仓库", en: "Repository" },
  file_path: { zh: "文件路径", en: "File Path" },
  path: { zh: "路径", en: "Path" },
  table_name: { zh: "业务表", en: "Table" },
  workflow_name: { zh: "自动流程", en: "Workflow" },
  evidence_uri: { zh: "佐证来源", en: "Evidence" },
  channel: { zh: "通知通道", en: "Channel" },
  approval_id: { zh: "审批编号", en: "Approval ID" },
  run_id: { zh: "运行编号", en: "Run ID" },
};

const KIND_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  tool_l3: { zh: "高权限工具执行", en: "L3 Tool Action" },
  workflow_gate: { zh: "自动流程审批门", en: "Workflow Gate" },
  extract_import: { zh: "AI 提取入表", en: "Extract & Import" },
  dev_work_publish: { zh: "应用发布上线", en: "App Publish" },
  git_write: { zh: "代码仓写入", en: "Git Write" },
  "kb:doc_publish": { zh: "发布正式版手册", en: "Publish Handbook" },
  "kb:doc_deprecate": { zh: "归档下线手册", en: "Deprecate Handbook" },
  "kb:proposal_apply": { zh: "采纳知识更新建议", en: "Apply KB Update" },
};

export function formatApprovalKind(kind: string, isZh: boolean): string {
  const hit = KIND_LABELS[kind];
  if (hit) return isZh ? hit.zh : hit.en;
  return kind.replace(/_/g, " ");
}

export function formatContextKeyLabel(key: string, isZh: boolean): string {
  const norm = key.trim().toLowerCase().replace(/\s+/g, "_");
  const hit = FRIENDLY_KEY_LABELS[norm];
  if (hit) return isZh ? hit.zh : hit.en;
  return key.replace(/_/g, " ");
}

export function formatContextHumanValue(
  key: string,
  value: unknown,
  locale: string,
  isZh: boolean,
): string {
  if (value === null || value === undefined || value === "") return "—";
  const lower = key.toLowerCase();

  if (typeof value === "number") {
    if (lower.includes("margin") || lower.includes("pct") || lower.includes("rate")) {
      const pct = value > -1 && value < 1 && value !== 0 ? value * 100 : value;
      return `${pct.toFixed(1)}%`;
    }
    if (lower === "step_index" || lower === "step index") {
      return isZh ? `第 ${value + 1} 步` : `Step ${value + 1}`;
    }
    if (lower.includes("amount_cny")) {
      return `¥${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)}`;
    }
    if (lower.includes("amount_usd")) {
      return `$${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)}`;
    }
    if (
      lower.includes("amount") ||
      lower.includes("price") ||
      lower.includes("cost") ||
      lower.includes("budget")
    ) {
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
    }
    return new Intl.NumberFormat(locale).format(value);
  }

  if (typeof value === "boolean") {
    return value ? (isZh ? "是" : "Yes") : isZh ? "否" : "No";
  }

  if (Array.isArray(value)) {
    const formatted = value
      .slice(0, 4)
      .map((entry) =>
        entry && typeof entry === "object"
          ? formatCompactObject(entry as Record<string, unknown>, isZh)
          : String(entry ?? ""),
      )
      .filter(Boolean);
    const suffix = value.length > 4 ? ` (+${value.length - 4})` : "";
    return formatted.length > 0 ? `${formatted.join("、")}${suffix}` : "—";
  }

  if (typeof value === "object") {
    return formatCompactObject(value as Record<string, unknown>, isZh);
  }

  // Format numeric strings for amount fields with thousands separators
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (lower.includes("amount") || lower.includes("price") || lower.includes("cost")) &&
      /^-?\d+(\.\d+)?$/.test(trimmed)
    ) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        const prefix = lower.includes("cny") ? "¥" : lower.includes("usd") ? "$" : "";
        return `${prefix}${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(num)}`;
      }
    }
    return trimmed;
  }

  return String(value);
}

function formatCompactObject(record: Record<string, unknown>, isZh: boolean): string {
  if ("before" in record && "after" in record) {
    return `${String(record.before ?? "—")} → ${String(record.after ?? "—")}`;
  }
  if ("old" in record && "new" in record) {
    return `${String(record.old ?? "—")} → ${String(record.new ?? "—")}`;
  }
  const entries = Object.entries(record).filter(
    ([, v]) => v !== null && v !== undefined && v !== "",
  );
  if (entries.length === 0) return "—";
  return entries
    .slice(0, 3)
    .map(([k, v]) => {
      const val =
        typeof v === "boolean"
          ? v
            ? isZh
              ? "是"
              : "Yes"
            : isZh
              ? "否"
              : "No"
          : typeof v === "object"
            ? Array.isArray(v)
              ? `${v.length}`
              : "…"
            : String(v);
      return `${formatContextKeyLabel(k, isZh)}: ${val}`;
    })
    .join(" · ");
}

export function resolveApprovalRisk(item: EnrichedApprovalItem): ApprovalRiskTier {
  const raw = (item.risk_level || "").toLowerCase();
  if (raw === "low" || raw === "medium" || raw === "high" || raw === "critical") {
    return raw;
  }
  const ctxRisk = String(
    item.context_summary?.risk_level ?? item.context_summary?.risk ?? "",
  ).toLowerCase();
  if (ctxRisk === "low" || ctxRisk === "medium" || ctxRisk === "high" || ctxRisk === "critical") {
    return ctxRisk;
  }
  if (item.kind === "git_write" || item.kind === "dev_work_publish") return "high";
  if (item.kind === "extract_import") return "low";
  return "medium";
}

export function isHighRiskTier(risk: ApprovalRiskTier): boolean {
  return risk === "high" || risk === "critical";
}

export function isBatchSelectable(item: EnrichedApprovalItem, canDecide: boolean): boolean {
  if (!canDecide || item.status !== "pending") return false;
  if (item.can_decide === false) return false;
  return !isHighRiskTier(resolveApprovalRisk(item));
}

export function formatSLACountdown(
  item: EnrichedApprovalItem,
  isZh: boolean,
): { label: string; tone: "neutral" | "warning" | "destructive" } | null {
  if (item.status !== "pending" || !item.expires_at) return null;
  let sec = item.sla_remaining_sec;
  if (sec === null || sec === undefined) {
    const ms = new Date(item.expires_at).getTime() - Date.now();
    if (!Number.isFinite(ms)) return null;
    sec = Math.floor(ms / 1000);
  }
  if (sec <= 0) {
    return {
      label: isZh ? "已超时" : "Overdue",
      tone: "destructive",
    };
  }
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (hours < 1) {
    return {
      label: isZh ? `剩余 ${Math.max(1, mins)} 分钟` : `${Math.max(1, mins)}m left`,
      tone: "destructive",
    };
  }
  if (hours < 24) {
    return {
      label: isZh ? `剩余 ${hours} 小时` : `${hours}h left`,
      tone: "warning",
    };
  }
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return {
    label: isZh
      ? `剩余 ${days} 天${remH > 0 ? ` ${remH} 小时` : ""}`
      : `${days}d${remH > 0 ? ` ${remH}h` : ""} left`,
    tone: "neutral",
  };
}

export interface DiffEntry {
  field: string;
  before: string;
  after: string;
}

export function extractApprovalDiffEntries(item: EnrichedApprovalItem, isZh: boolean): DiffEntry[] {
  const out: DiffEntry[] = [];
  const seen = new Set<string>();

  const pushDiff = (field: string, beforeVal: unknown, afterVal: unknown) => {
    const key = field.trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({
      field: formatContextKeyLabel(key, isZh),
      before: stringifyDiffVal(beforeVal),
      after: stringifyDiffVal(afterVal),
    });
  };

  const inspectObject = (obj?: Record<string, unknown> | null) => {
    if (!obj || typeof obj !== "object") return;

    // Pattern 1: top-level { before: {...}, after: {...} } or { old: {...}, new: {...} }
    const beforeObj =
      (isPlainObj(obj.before) && obj.before) || (isPlainObj(obj.old) && obj.old) || null;
    const afterObj =
      (isPlainObj(obj.after) && obj.after) || (isPlainObj(obj.new) && obj.new) || null;
    if (beforeObj || afterObj) {
      const keys = new Set([...Object.keys(beforeObj ?? {}), ...Object.keys(afterObj ?? {})]);
      for (const k of keys) {
        pushDiff(k, beforeObj?.[k], afterObj?.[k]);
      }
    }

    // Pattern 2: changes / diff array or map
    const changes = obj.changes ?? obj.diff ?? obj.diffs;
    if (Array.isArray(changes)) {
      for (const entry of changes) {
        if (isPlainObj(entry)) {
          const fname = String(entry.field ?? entry.key ?? entry.column ?? entry.path ?? "");
          if (fname) {
            pushDiff(
              fname,
              entry.before ?? entry.old ?? entry.from,
              entry.after ?? entry.new ?? entry.to,
            );
          }
        }
      }
    } else if (isPlainObj(changes)) {
      for (const [k, v] of Object.entries(changes)) {
        if (isPlainObj(v) && ("before" in v || "after" in v || "old" in v || "new" in v)) {
          pushDiff(k, v.before ?? v.old, v.after ?? v.new);
        } else {
          pushDiff(k, "—", v);
        }
      }
    }

    // Pattern 3: individual field objects shaped { before, after } or { old, new }
    for (const [k, v] of Object.entries(obj)) {
      if (isPlainObj(v) && (("before" in v && "after" in v) || ("old" in v && "new" in v))) {
        pushDiff(k, v.before ?? v.old, v.after ?? v.new);
      }
    }
  };

  inspectObject(item.payload);
  inspectObject(item.context_summary);
  return out;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function stringifyDiffVal(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}
