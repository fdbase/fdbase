import {
  Virtualizer,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  type VirtualItem,
} from "@tanstack/react-virtual";
import {
  AlertTriangle,
  Copy,
  Eye,
  LayoutGrid,
  Link2,
  LocateFixed,
  Lock,
  MoreHorizontal,
  Paperclip,
  Plus,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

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
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLabel } from "@/components/ui/label";
import { TonePopover } from "@/components/ui/popover";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { GalleryViewConfig } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableField, TableRecord } from "@/types";

import { SelectChoicePill, TableCellDisplay } from "./table-cells";
import {
  buildGalleryCardModel,
  resolveGalleryFields,
  type GalleryCardModel,
} from "./table-gallery-utils";
import { isAttachmentField } from "./table-rich-fields";

export interface TablesGalleryViewProps {
  spaceSlug?: string;
  fields: TableField[];
  visibleFields?: TableField[];
  records: TableRecord[];
  hasActiveFilters?: boolean;
  relationLabels?: ReadonlyMap<string, string>;
  galleryConfig?: GalleryViewConfig;
  onChangeGalleryConfig?: (patch: Partial<GalleryViewConfig>) => void;
  onOpenRecordDetail: (record: TableRecord) => void;
  onDuplicateRecord?: (record: TableRecord) => void;
  onCopyRecordRef?: (record: TableRecord) => void;
  onDeleteRecord?: (record: TableRecord) => void;
  onResetFilters?: () => void;
  onQuickAddRow?: () => Promise<void> | void;
}

const GALLERY_VIRTUAL_THRESHOLD = 24;

function computeGalleryColumnsForWidth(width: number): number {
  if (width >= 1120) return 4;
  if (width >= 820) return 3;
  if (width >= 540) return 2;
  return 1;
}

export function TablesGalleryView({
  spaceSlug,
  fields,
  visibleFields,
  records,
  hasActiveFilters = false,
  relationLabels,
  galleryConfig = {},
  onChangeGalleryConfig,
  onOpenRecordDetail,
  onDuplicateRecord,
  onCopyRecordRef,
  onDeleteRecord,
  onResetFilters,
  onQuickAddRow,
}: TablesGalleryViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const [creating, setCreating] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const scrollParentRef = useRef<HTMLDivElement | null>(null);
  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, Element> | null>(null);
  const [virtualCols, setVirtualCols] = useState<number>(() =>
    typeof window !== "undefined" ? computeGalleryColumnsForWidth(window.innerWidth) : 4,
  );

  const resolved = useMemo(
    () => resolveGalleryFields(fields, visibleFields, galleryConfig),
    [fields, galleryConfig, visibleFields],
  );

  const cards = useMemo(
    () => records.map((rec) => buildGalleryCardModel(rec, fields, resolved, locale, spaceSlug)),
    [fields, locale, records, resolved, spaceSlug],
  );

  const attachmentFields = useMemo(() => fields.filter((f) => isAttachmentField(f)), [fields]);

  const coverFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__none__", label: t("tables.gallery.coverNone") },
      ...attachmentFields.map((f) => ({ value: f.field_key, label: f.name })),
    ],
    [attachmentFields, t],
  );

  const titleFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__auto__", label: t("tables.calendar.optionAuto") },
      ...fields.map((f) => ({ value: f.field_key, label: f.name })),
    ],
    [fields, t],
  );

  const shouldVirtualize = cards.length > GALLERY_VIRTUAL_THRESHOLD;

  useEffect(() => {
    if (!shouldVirtualize) return;
    const node = scrollParentRef.current;
    if (!node) return;
    const updateCols = (width: number) => {
      if (width > 0) {
        const nextCols = computeGalleryColumnsForWidth(width);
        setVirtualCols((prev) => (prev === nextCols ? prev : nextCols));
      }
    };
    updateCols(node.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? node.clientWidth;
      updateCols(width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [shouldVirtualize]);

  const virtualRows = useMemo(() => {
    if (!shouldVirtualize) return [] as GalleryCardModel[][];
    const cols = Math.max(1, virtualCols);
    const rows: GalleryCardModel[][] = [];
    for (let i = 0; i < cards.length; i += cols) {
      rows.push(cards.slice(i, i + cols));
    }
    return rows;
  }, [cards, shouldVirtualize, virtualCols]);

  const [virtualSnapshot, setVirtualSnapshot] = useState<{
    totalSize: number;
    items: VirtualItem[];
  }>({ totalSize: 0, items: [] });

  useEffect(() => {
    if (!shouldVirtualize) {
      virtualizerRef.current = null;
      return;
    }
    const rowEstimate = resolved.coverField ? 348 : 236;
    const instance = new Virtualizer<HTMLDivElement, Element>({
      count: virtualRows.length,
      getScrollElement: () => scrollParentRef.current,
      estimateSize: () => rowEstimate,
      scrollToFn: elementScroll,
      observeElementRect,
      observeElementOffset,
      overscan: 3,
      onChange: (v) => {
        setVirtualSnapshot({
          totalSize: v.getTotalSize(),
          items: v.getVirtualItems(),
        });
      },
    });
    virtualizerRef.current = instance;
    const cleanup = instance._didMount();
    instance._willUpdate();
    return () => {
      cleanup();
      if (virtualizerRef.current === instance) {
        virtualizerRef.current = null;
      }
    };
  }, [resolved.coverField, shouldVirtualize, virtualCols, virtualRows.length]);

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

  function renderGalleryCard(card: GalleryCardModel) {
    const { record } = card;
    const menuItems: ToneDropdownMenuItem[] = [
      {
        id: "open-detail",
        label: t("tables.ext.openDetails"),
        icon: <Eye className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: () => onOpenRecordDetail(record),
      },
      ...(onDuplicateRecord
        ? [
            {
              id: "duplicate-row",
              label: t("tables.ext.duplicateRow"),
              icon: (
                <Copy className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ),
              onSelect: () => onDuplicateRecord(record),
            },
          ]
        : []),
      ...(onCopyRecordRef
        ? [
            {
              id: "copy-ref",
              label: t("vault.ext.copyUri"),
              icon: (
                <Link2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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
              label: t("tables.ext.deleteRow"),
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
    const coverFitClass = galleryConfig.cover_fit === "contain" ? "object-contain" : "object-cover";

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
            "group flex h-full flex-col justify-between overflow-hidden transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
            card.anomalyLevel === "critical" && "border-[var(--tone-danger-border)]",
            card.anomalyLevel === "warning" && "border-[var(--tone-warning-border)]",
          )}
        >
          <div className="min-w-0">
            {card.cover && (
              <div className="relative aspect-[16/9] w-full overflow-hidden border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]">
                {card.cover.isImage && card.cover.url ? (
                  <img
                    src={card.cover.url}
                    alt={card.cover.name}
                    loading="lazy"
                    className={toneCn("h-full w-full", coverFitClass)}
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center gap-1.5 px-3 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <Paperclip
                      className="h-4 w-4 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span className="truncate">{card.cover.name}</span>
                  </div>
                )}
                {card.cover.totalCount > 1 && (
                  <span className="tone-glass-media tone-tabular absolute right-2 bottom-2 rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                    +{card.cover.totalCount - 1}
                  </span>
                )}
              </div>
            )}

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
                <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                  <ToneDropdownMenu
                    items={menuItems}
                    locale={toneLocale}
                    align="end"
                    trigger={
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`${card.title} ${t("vault.ext.moreActions")}`}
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
                      <dt className="max-w-[42%] shrink-0 truncate text-[var(--tone-ink-muted)]">
                        {item.field.name}
                      </dt>
                      <dd className="min-w-0 flex-1 text-right">
                        <div className="inline-flex max-w-full justify-end">
                          <TableCellDisplay
                            field={item.field}
                            value={item.value}
                            record={record}
                            locale={locale}
                            spaceSlug={spaceSlug}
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
              {t("tables.ext.openDetails")}
            </span>
          </ToneCardFooter>
        </ToneCard>
      </div>
    );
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

  const activeCardFieldKeys = new Set(
    galleryConfig.card_fields ?? resolved.summaryFields.map((f) => f.field_key),
  );

  return (
    <div className="min-w-0 max-w-full space-y-2.5">
      {(onChangeGalleryConfig || (shouldVirtualize && onQuickAddRow)) && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {shouldVirtualize && onQuickAddRow && (
            <ToneButton
              variant="secondary"
              size="xs"
              loading={creating}
              onClick={() => void handleQuickCreate()}
              className="gap-1.5"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>{t("tables.gallery.newCard")}</span>
            </ToneButton>
          )}
          {onChangeGalleryConfig && (
            <TonePopover
              open={configOpen}
              onOpenChange={setConfigOpen}
              locale={toneLocale}
              align="end"
              title={t("tables.gallery.configTitle")}
              showClose
              className="w-72 max-w-[calc(100vw-1.5rem)]"
              trigger={
                <ToneButton variant="secondary" size="xs" className="gap-1.5">
                  <SlidersHorizontal
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{t("tables.gallery.configTitle")}</span>
                </ToneButton>
              }
            >
              <div className="space-y-3">
                {attachmentFields.length > 0 && (
                  <div className="space-y-1.5">
                    <ToneLabel>{t("tables.gallery.coverField")}</ToneLabel>
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={resolved.coverField?.field_key ?? "__none__"}
                      options={coverFieldOptions}
                      onValueChange={(val) => onChangeGalleryConfig({ cover_field: val })}
                    />
                  </div>
                )}

                <div className="space-y-1.5">
                  <ToneLabel>{t("tables.gallery.titleField")}</ToneLabel>
                  <ToneSelect
                    size="sm"
                    locale={toneLocale}
                    value={galleryConfig.title_field ?? "__auto__"}
                    options={titleFieldOptions}
                    onValueChange={(val) =>
                      onChangeGalleryConfig({ title_field: val === "__auto__" ? undefined : val })
                    }
                  />
                </div>

                <div className="space-y-1.5 border-t border-[var(--tone-border-subtle)] pt-2">
                  <ToneLabel>{t("tables.gallery.cardFields")}</ToneLabel>
                  <div className="tone-scrollbar max-h-44 space-y-1 overflow-y-auto">
                    {fields
                      .filter((f) => f.id !== resolved.titleField?.id && f.type !== "auto_number")
                      .map((f) => {
                        const checked = activeCardFieldKeys.has(f.field_key);
                        return (
                          <ToneCheckbox
                            key={f.id}
                            size="sm"
                            checked={checked}
                            label={f.name}
                            onCheckedChange={(nextChecked) => {
                              const nextSet = new Set(activeCardFieldKeys);
                              if (nextChecked) nextSet.add(f.field_key);
                              else nextSet.delete(f.field_key);
                              onChangeGalleryConfig({ card_fields: Array.from(nextSet) });
                            }}
                          />
                        );
                      })}
                  </div>
                </div>
              </div>
            </TonePopover>
          )}
        </div>
      )}

      {shouldVirtualize ? (
        <div className="space-y-2.5">
          <div
            ref={scrollParentRef}
            role="list"
            aria-label={t("tables.gallery.gridAria")}
            className="tone-scrollbar max-h-[680px] min-w-0 max-w-full overflow-y-auto pr-1"
          >
            <div
              style={{
                height: `${virtualSnapshot.totalSize || virtualRows.length * (resolved.coverField ? 348 : 236)}px`,
              }}
              className="relative w-full"
            >
              {(virtualSnapshot.items.length > 0
                ? virtualSnapshot.items
                : virtualRows.slice(0, 6).map((_, idx) => ({
                    key: idx,
                    index: idx,
                    start: idx * (resolved.coverField ? 348 : 236),
                  }))
              ).map((vRow) => {
                const rowCards = virtualRows[vRow.index] ?? [];
                return (
                  <div
                    key={String(vRow.key)}
                    data-index={vRow.index}
                    ref={(el) => {
                      if (el) virtualizerRef.current?.measureElement(el);
                    }}
                    style={{
                      transform: `translateY(${vRow.start}px)`,
                      gridTemplateColumns: `repeat(${virtualCols}, minmax(0, 1fr))`,
                    }}
                    className="absolute top-0 left-0 grid w-full gap-3 pb-3"
                  >
                    {rowCards.map((card) => renderGalleryCard(card))}
                  </div>
                );
              })}
            </div>
          </div>
          {onQuickAddRow && (
            <div className="flex justify-center">
              <ToneButton
                variant="secondary"
                size="sm"
                loading={creating}
                onClick={() => void handleQuickCreate()}
                className="gap-1.5"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("tables.gallery.newCard")}
              </ToneButton>
            </div>
          )}
        </div>
      ) : (
        <div
          role="list"
          aria-label={t("tables.gallery.gridAria")}
          className="grid min-w-0 max-w-full grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
        >
          {cards.map((card) => renderGalleryCard(card))}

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
      )}
    </div>
  );
}
