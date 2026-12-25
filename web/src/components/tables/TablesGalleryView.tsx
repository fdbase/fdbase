import {
  AlertTriangle,
  Copy,
  Eye,
  LayoutGrid,
  Link2,
  LocateFixed,
  Lock,
  MoreHorizontal,
  Plus,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import {
  ToneCard,
  ToneCardAction,
  ToneCardContent,
  ToneCardFooter,
  ToneCardHeader,
  ToneCardTitle,
} from "@/components/ui/card";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import { useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { TableField, TableRecord } from "@/types";

import { SelectChoicePill, TableCellDisplay } from "./table-cells";
import { buildGalleryCardModel, resolveGalleryFields } from "./table-gallery-utils";

export interface TablesGalleryViewProps {
  fields: TableField[];
  visibleFields?: TableField[];
  records: TableRecord[];
  hasActiveFilters?: boolean;
  relationLabels?: ReadonlyMap<string, string>;
  onOpenRecordDetail: (record: TableRecord) => void;
  onDuplicateRecord?: (record: TableRecord) => void;
  onCopyRecordRef?: (record: TableRecord) => void;
  onDeleteRecord?: (record: TableRecord) => void;
  onResetFilters?: () => void;
  onQuickAddRow?: () => Promise<void> | void;
}

export function TablesGalleryView({
  fields,
  visibleFields,
  records,
  hasActiveFilters = false,
  relationLabels,
  onOpenRecordDetail,
  onDuplicateRecord,
  onCopyRecordRef,
  onDeleteRecord,
  onResetFilters,
  onQuickAddRow,
}: TablesGalleryViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const td = useDataT();
  const [creating, setCreating] = useState(false);

  const resolved = useMemo(
    () => resolveGalleryFields(fields, visibleFields),
    [fields, visibleFields],
  );

  const cards = useMemo(
    () => records.map((rec) => buildGalleryCardModel(rec, fields, resolved, locale)),
    [fields, locale, records, resolved],
  );

  async function handleQuickCreate() {
    if (!onQuickAddRow || creating) return;
    setCreating(true);
    try {
      await onQuickAddRow();
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.recordCreateFailed").message);
    } finally {
      setCreating(false);
    }
  }

  if (cards.length === 0) {
    return (
      <ToneCard radius="lg" className="p-8">
        <ToneEmptyState
          icon={
            <LayoutGrid
              className="h-8 w-8 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
          title={
            hasActiveFilters
              ? t("tables.gallery.emptyFilteredTitle")
              : t("tables.gallery.emptyTitle")
          }
          description={
            hasActiveFilters ? t("tables.gallery.emptyFilteredDesc") : t("tables.gallery.emptyDesc")
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {hasActiveFilters && onResetFilters && (
                <ToneButton variant="secondary" size="sm" onClick={onResetFilters}>
                  {t("tables.showAllRows")}
                </ToneButton>
              )}
              {onQuickAddRow && (
                <ToneButton
                  variant={hasActiveFilters ? "secondary" : "primary"}
                  size="sm"
                  loading={creating}
                  onClick={() => void handleQuickCreate()}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.gallery.newCard")}
                </ToneButton>
              )}
            </div>
          }
        />
      </ToneCard>
    );
  }

  return (
    <div
      role="list"
      aria-label={t("tables.gallery.gridAria")}
      className="grid min-w-0 max-w-full grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
    >
      {cards.map((card) => {
        const { record } = card;
        const menuItems: ToneDropdownMenuItem[] = [
          {
            id: "open-detail",
            label: td("tables.ext.openDetails"),
            icon: (
              <Eye className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            ),
            onSelect: () => onOpenRecordDetail(record),
          },
          ...(onDuplicateRecord
            ? [
                {
                  id: "duplicate-row",
                  label: td("tables.ext.duplicateRow"),
                  icon: (
                    <Copy
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                  onSelect: () => onDuplicateRecord(record),
                },
              ]
            : []),
          ...(onCopyRecordRef
            ? [
                {
                  id: "copy-ref",
                  label: td("vault.ext.copyUri"),
                  icon: (
                    <Link2
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                  onSelect: () => onCopyRecordRef(record),
                },
              ]
            : []),
          ...(onDeleteRecord
            ? [
                { type: "separator" as const },
                {
                  id: "delete-row",
                  label: td("tables.ext.deleteRow"),
                  destructive: true,
                  disabled: Boolean(record.locked),
                  icon: (
                    <Trash2
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                  onSelect: () => onDeleteRecord(record),
                },
              ]
            : []),
        ];

        const hasBadges =
          Boolean(card.statusChoice) || card.anomalyLevel !== "none" || card.sourceCount > 0;

        return (
          <div key={record.id} role="listitem" className="min-w-0">
            <ToneCard
              radius="lg"
              density="compact"
              interactive
              data-gallery-card={record.id}
              aria-label={t("tables.gallery.cardAria", {
                title: card.title,
                num: record.auto_number,
              })}
              onClick={() => onOpenRecordDetail(record)}
              className={toneCn(
                "group flex h-full flex-col justify-between transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                card.anomalyLevel === "critical" && "border-[var(--tone-danger-border)]",
                card.anomalyLevel === "warning" && "border-[var(--tone-warning-border)]",
              )}
            >
              <div className="min-w-0">
                <ToneCardHeader className="items-start gap-2 pb-2">
                  <ToneCardTitle className="line-clamp-2 min-w-0 flex-1 text-[length:var(--tone-text-sm)] leading-snug">
                    {card.title}
                  </ToneCardTitle>

                  <ToneCardAction className="gap-1">
                    {record.locked && (
                      <Lock
                        aria-label={t("tables.lockedRow")}
                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    )}
                    <div
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <ToneDropdownMenu
                        items={menuItems}
                        locale={toneLocale}
                        align="end"
                        trigger={
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`${card.title} ${td("vault.ext.moreActions")}`}
                            className="h-6 w-6 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                          >
                            <MoreHorizontal
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        }
                      />
                    </div>
                  </ToneCardAction>
                </ToneCardHeader>

                <ToneCardContent className="space-y-2.5 pt-0">
                  {hasBadges && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {card.statusChoice && (
                        <SelectChoicePill
                          label={card.statusChoice.label}
                          color={card.statusChoice.color}
                          fallbackKey={card.statusChoice.value}
                          compact
                        />
                      )}
                      {card.anomalyLevel !== "none" && (
                        <ToneBadge
                          tone={card.anomalyLevel === "critical" ? "destructive" : "warning"}
                          size="sm"
                          icon={
                            <AlertTriangle
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          }
                        >
                          {card.anomalyLevel === "critical"
                            ? t("tables.gallery.criticalBadge", { count: card.anomalyCount })
                            : t("tables.gallery.warningBadge", { count: card.anomalyCount })}
                        </ToneBadge>
                      )}
                      {card.sourceCount > 0 && (
                        <ToneBadge
                          tone="info"
                          size="sm"
                          icon={
                            <LocateFixed
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          }
                        >
                          {t("tables.gallery.sourceCount", { count: card.sourceCount })}
                        </ToneBadge>
                      )}
                    </div>
                  )}

                  {card.summaryItems.length > 0 ? (
                    <dl className="space-y-1.5">
                      {card.summaryItems.map((item) => (
                        <div
                          key={item.field.id}
                          className="flex min-w-0 items-baseline justify-between gap-2 text-[length:var(--tone-text-xs)]"
                        >
                          <dt className="shrink-0 truncate text-[var(--tone-ink-muted)] max-w-[42%]">
                            {item.field.name}
                          </dt>
                          <dd className="min-w-0 flex-1 text-right">
                            <div className="inline-flex max-w-full justify-end">
                              <TableCellDisplay
                                field={item.field}
                                value={item.value}
                                record={record}
                                locale={locale}
                                isCritical={item.isCritical}
                                isWarning={item.isWarning}
                                compact
                                relationLabels={relationLabels}
                              />
                            </div>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : (
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {t("tables.gallery.noExtraFields")}
                    </p>
                  )}
                </ToneCardContent>
              </div>

              <ToneCardFooter
                bordered
                className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]"
              >
                <span className="tone-tabular font-medium">#{record.auto_number}</span>
                <span className="text-[var(--tone-ink-secondary)] opacity-0 transition-opacity duration-[var(--tone-dur-micro)] group-hover:opacity-100 group-focus-within:opacity-100">
                  {td("tables.ext.openDetails")}
                </span>
              </ToneCardFooter>
            </ToneCard>
          </div>
        );
      })}

      {onQuickAddRow && (
        <div role="listitem" className="min-w-0">
          <ToneCard
            variant="subtle"
            radius="lg"
            density="compact"
            interactive
            aria-label={t("tables.gallery.newCard")}
            onClick={() => void handleQuickCreate()}
            className="flex h-full min-h-[164px] flex-col items-center justify-center gap-2 border border-dashed border-[var(--tone-border-strong)] text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] hover:border-[var(--tone-ink)] hover:text-[var(--tone-ink)]"
          >
            {creating ? (
              <ToneSpinner size="sm" />
            ) : (
              <Plus className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            )}
            <span className="text-[length:var(--tone-text-sm)] font-medium">
              {t("tables.gallery.newCard")}
            </span>
          </ToneCard>
        </div>
      )}
    </div>
  );
}
