import type { WashPreviewResponse } from "@/lib/api-kb-living";
import type { TranslationKey } from "@/lib/locales/zh-CN";

type WashTranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

const CJK_RE = /[\u4e00-\u9fff]/;

export function resolveFieldTypeKey(fieldType: string): TranslationKey {
  switch ((fieldType ?? "").toLowerCase()) {
    case "number":
    case "int":
    case "integer":
    case "float":
    case "decimal":
      return "kbLiving.wash.fieldType.number";
    case "currency":
    case "money":
    case "amount":
      return "kbLiving.wash.fieldType.currency";
    case "percent":
    case "percentage":
      return "kbLiving.wash.fieldType.percent";
    case "date":
    case "datetime":
    case "timestamp":
      return "kbLiving.wash.fieldType.date";
    case "boolean":
    case "bool":
    case "checkbox":
      return "kbLiving.wash.fieldType.boolean";
    case "select":
    case "single_select":
      return "kbLiving.wash.fieldType.select";
    default:
      return "kbLiving.wash.fieldType.text";
  }
}

export function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export function formatWashRecommendationReason(
  raw: string | undefined,
  preview: Pick<WashPreviewResponse, "recommended_mode" | "table_plan">,
  t: WashTranslateFn,
  locale?: "zh" | "en",
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";

  if (/Restricted|精细权限|越权泄露|\bACL\b/i.test(trimmed)) {
    return t("kbLiving.wash.reasonRestrictedSummary");
  }
  if (/白盒\s*Markdown|\bMarkdown\b/i.test(trimmed)) {
    return preview.recommended_mode === "summary_card"
      ? t("kbLiving.wash.reasonSummaryCard")
      : t("kbLiving.wash.reasonHandbook");
  }
  if (/0\s*幻觉|强类型多维表/.test(trimmed)) {
    const rows = preview.table_plan?.total_rows_estimate ?? 0;
    const cols = preview.table_plan?.columns?.length ?? 0;
    if (rows > 0 && cols > 0) {
      return t("kbLiving.wash.reasonTable", { rows, cols });
    }
    return t("kbLiving.wash.reasonTableGeneric");
  }
  if (/异形表|异形报表/.test(trimmed)) {
    return t("kbLiving.wash.reasonSummaryCard");
  }
  if (/已按指定模式/.test(trimmed)) {
    return t("kbLiving.wash.reasonCustomMode");
  }

  if (locale === "en" && CJK_RE.test(trimmed)) {
    if (preview.recommended_mode === "table") {
      const rows = preview.table_plan?.total_rows_estimate ?? 0;
      const cols = preview.table_plan?.columns?.length ?? 0;
      return rows > 0 && cols > 0
        ? t("kbLiving.wash.reasonTable", { rows, cols })
        : t("kbLiving.wash.reasonTableGeneric");
    }
    if (preview.recommended_mode === "summary_card") {
      return t("kbLiving.wash.reasonSummaryCard");
    }
    return t("kbLiving.wash.reasonHandbook");
  }

  return trimmed;
}

export function formatWashIrregularReason(
  raw: string | undefined,
  mergedCellCount: number,
  t: WashTranslateFn,
  locale?: "zh" | "en",
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return mergedCellCount > 0
      ? t("kbLiving.wash.irregularMerged", { count: mergedCellCount })
      : "";
  }

  if (/Restricted|精细权限|越权泄露|\bACL\b/i.test(trimmed)) {
    return t("kbLiving.wash.reasonRestrictedSummary");
  }
  if (/工作表为空|有效二维数据行/.test(trimmed)) {
    return t("kbLiving.wash.irregularEmpty");
  }
  if (/单列非二维|\bMarkdown\b/i.test(trimmed)) {
    return t("kbLiving.wash.irregularSingleColumn");
  }
  const numMatch = trimmed.match(/(\d+)/);
  const count = mergedCellCount > 0 ? mergedCellCount : Number(numMatch?.[1] ?? 0);
  if (/行列稀疏不齐/.test(trimmed) && count > 0) {
    return t("kbLiving.wash.irregularMergedSparse", { count });
  }
  if (/脏多维表|异形表|异形报表/.test(trimmed) && count > 0) {
    return t("kbLiving.wash.irregularMerged", { count });
  }
  if (locale === "en" && CJK_RE.test(trimmed)) {
    return t("kbLiving.wash.irregularHint");
  }

  return trimmed;
}

/**
 * Derives an updated Markdown target path from a user-edited target title while keeping
 * the original suggested folder prefix intact.
 */
export function deriveWashTargetPath(title: string, baseSuggestedPath: string): string {
  const cleanTitle = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .trim();
  if (!cleanTitle) return baseSuggestedPath;

  const baseNorm = (baseSuggestedPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const lastSlash = baseNorm.lastIndexOf("/");
  const parentDir = lastSlash >= 0 ? baseNorm.slice(0, lastSlash) : "";
  const fileName = /\.md$/i.test(cleanTitle) ? cleanTitle : `${cleanTitle}.md`;
  return parentDir ? `${parentDir}/${fileName}` : fileName;
}
