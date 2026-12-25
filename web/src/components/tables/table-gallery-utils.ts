/**
 * Pure field-selection and card-projection helpers for `TablesGalleryView`.
 *
 * Kept strictly free of `@/` path aliases so `node --test` can import it directly.
 */

import {
  classifyCellAnomaly,
  getRecordFieldValue,
  hasSourceAnchor,
  type AnomalyLevel,
  type GalleryViewConfig,
} from "../../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../../types.ts";
import {
  formatCellValue,
  isFormulaField,
  isSingleSelectField,
  normalizeCellSource,
  resolveSelectChoice,
  type SelectToneColor,
} from "./table-format.ts";
import {
  isAttachmentField,
  isImageAttachment,
  normalizeAttachmentFieldValues,
  resolveAttachmentDownloadUrl,
} from "./table-rich-fields.ts";

export interface ResolvedGalleryFields {
  coverField: TableField | null;
  titleField: TableField | null;
  statusField: TableField | null;
  summaryFields: TableField[];
}

export interface GalleryCardFieldItem {
  field: TableField;
  value: unknown;
  isCritical: boolean;
  isWarning: boolean;
}

export interface GalleryCardCover {
  url: string | null;
  name: string;
  isImage: boolean;
  totalCount: number;
}

export interface GalleryCardModel {
  record: TableRecord;
  title: string;
  cover: GalleryCardCover | null;
  statusChoice: {
    value: string;
    label: string;
    color: SelectToneColor;
  } | null;
  anomalyLevel: AnomalyLevel;
  anomalyCount: number;
  sourceCount: number;
  summaryItems: GalleryCardFieldItem[];
}

const MAX_GALLERY_SUMMARY_FIELDS = 5;

function isNonEmptyFieldValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * Selects canonical cover, title, primary status badge, and key summary fields for gallery cards.
 */
export function resolveGalleryFields(
  allFields: ReadonlyArray<TableField>,
  visibleFields?: ReadonlyArray<TableField>,
  config?: GalleryViewConfig,
): ResolvedGalleryFields {
  const pool = visibleFields && visibleFields.length > 0 ? visibleFields : allFields;
  if (pool.length === 0) {
    return { coverField: null, titleField: null, statusField: null, summaryFields: [] };
  }

  let coverField: TableField | null = null;
  if (config?.cover_field === "__none__") {
    coverField = null;
  } else if (config?.cover_field) {
    coverField = allFields.find((f) => f.field_key === config.cover_field) ?? null;
  } else {
    coverField = pool.find((f) => isAttachmentField(f)) ?? null;
  }

  const titleField =
    (config?.title_field ? allFields.find((f) => f.field_key === config.title_field) : undefined) ??
    pool.find(
      (f) =>
        f.id !== coverField?.id &&
        !isFormulaField(f) &&
        f.type !== "auto_number" &&
        f.type !== "checkbox" &&
        !isSingleSelectField(f) &&
        !isAttachmentField(f),
    ) ??
    pool.find((f) => !isFormulaField(f) && f.type !== "auto_number") ??
    pool[0] ??
    null;

  const statusField = pool.find((f) => f.id !== titleField?.id && isSingleSelectField(f)) ?? null;

  const excludedIds = new Set(
    [coverField?.id, titleField?.id, statusField?.id].filter((id): id is string => Boolean(id)),
  );

  let summaryFields: TableField[];
  if (config?.card_fields && config.card_fields.length > 0) {
    const allowed = new Set(config.card_fields);
    summaryFields = allFields.filter((f) => !excludedIds.has(f.id) && allowed.has(f.field_key));
  } else {
    summaryFields = pool
      .filter((f) => !excludedIds.has(f.id) && f.type !== "auto_number")
      .slice(0, MAX_GALLERY_SUMMARY_FIELDS);
  }

  return { coverField, titleField, statusField, summaryFields };
}

/**
 * Projects a single table record into a structured, display-ready gallery card model.
 */
export function buildGalleryCardModel(
  record: TableRecord,
  allFields: ReadonlyArray<TableField>,
  resolved: ResolvedGalleryFields,
  locale: "zh-CN" | "en",
  spaceSlug?: string,
): GalleryCardModel {
  let title = "";
  if (resolved.titleField) {
    const rawTitle = getRecordFieldValue(record, resolved.titleField);
    if (isNonEmptyFieldValue(rawTitle)) {
      title = formatCellValue(resolved.titleField, rawTitle, record, locale);
    }
  }
  if (!title || title === "—") {
    title = `#${record.auto_number}`;
  }

  let cover: GalleryCardCover | null = null;
  if (resolved.coverField) {
    const rawCover = getRecordFieldValue(record, resolved.coverField);
    const attachments = normalizeAttachmentFieldValues(rawCover);
    if (attachments.length > 0) {
      const firstImage = attachments.find((a) => isImageAttachment(a)) ?? attachments[0]!;
      cover = {
        url: resolveAttachmentDownloadUrl(firstImage, spaceSlug),
        name: firstImage.name,
        isImage: isImageAttachment(firstImage),
        totalCount: attachments.length,
      };
    }
  }

  let statusChoice: GalleryCardModel["statusChoice"] = null;
  if (resolved.statusField) {
    const rawStatus = getRecordFieldValue(record, resolved.statusField);
    const choice = resolveSelectChoice(resolved.statusField, rawStatus, locale);
    if (choice) {
      statusChoice = {
        value: choice.value,
        label: choice.displayLabel,
        color: choice.color,
      };
    }
  }

  let anomalyLevel: AnomalyLevel = "none";
  let anomalyCount = 0;
  let sourceCount = 0;

  for (const field of allFields) {
    const val = getRecordFieldValue(record, field);
    const src = normalizeCellSource(record.cell_sources?.[field.field_key]);
    if (hasSourceAnchor(src)) {
      sourceCount += 1;
    }
    const info = classifyCellAnomaly(field, val, src, locale);
    if (info.isAnomaly) {
      anomalyCount += 1;
      if (info.level === "critical") {
        anomalyLevel = "critical";
      } else if (info.level === "warning" && anomalyLevel === "none") {
        anomalyLevel = "warning";
      }
    }
  }

  const summaryItems: GalleryCardFieldItem[] = [];
  for (const field of resolved.summaryFields) {
    const val = getRecordFieldValue(record, field);
    if (!isNonEmptyFieldValue(val)) continue;
    const src = normalizeCellSource(record.cell_sources?.[field.field_key]);
    const info = classifyCellAnomaly(field, val, src, locale);
    summaryItems.push({
      field,
      value: val,
      isCritical: info.level === "critical",
      isWarning: info.level === "warning",
    });
  }

  return {
    record,
    title,
    cover,
    statusChoice,
    anomalyLevel,
    anomalyCount,
    sourceCount,
    summaryItems,
  };
}
