/**
 * TableGalleryView.tsx — Notion-grade Gallery card grid with markdown excerpt / tonal preview header,
 * strong-typed cell formatting, and Load More pagination support.
 */
import { Image, type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { TableRecord, TableSchema } from "../../lib/types";
import { G2, MOTION, ToneButton, ToneIcon } from "../../ui";
import { galleryCardBackdropForId } from "../workspace/chrome/coverPresets";
import { getRecordTitle, stripMarkdownSummary } from "../workspace/workspaceData";
import {
  type ExtendedFieldMeta,
  extractRecordCoverAttachmentUrl,
  formatStrongCellValue,
  type SpaceMemberOption,
} from "./tableContract";
import type { ComputedCellCacheEntry } from "./tableFormulaEngine";

export interface TableGalleryViewProps {
  table: TableSchema;
  records: readonly TableRecord[];
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>;
  relatedRecordsByTable: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers: readonly SpaceMemberOption[];
  computedCellMap: ReadonlyMap<string, ComputedCellCacheEntry>;
  coverFieldKey?: string | null;
  hasMoreRecords: boolean;
  totalRecords: number;
  loadedRecordCount: number;
  loadingMore: boolean;
  onOpenRow: (rec: TableRecord) => void;
  onLoadMoreRecords: () => void;
}

export function TableGalleryView(props: TableGalleryViewProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";

  return (
    <Scroll class="flex-1" contentClass="p-6 gap-4" testID="tables-gallery-view">
      <View class="flex-row flex-wrap gap-4">
        <Each of={[...props.records]} key={(r) => r.id}>
          {(rec) => (
            <Button
              testID={`tables-gallery-card-${rec().id}`}
              accessibilityLabel={t("tables.openRecordA11y", {
                title: getRecordTitle(rec(), props.table.fields),
              })}
              style={{ ...G2, ...MOTION.press }}
              class="rounded-[12px] bg-panel border border-border overflow-hidden w-[272px] flex-col items-start hover:border-outline active:scale-[0.985] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => props.onOpenRow(rec())}
            >
              {/* Soft Notion / Feishu Gallery Preview Header (Attachment Image Cover -> Markdown -> Backdrop) */}
              <If
                when={Boolean(
                  extractRecordCoverAttachmentUrl(
                    rec(),
                    props.table.fields,
                    props.fieldMetaByKey,
                    props.coverFieldKey,
                  ),
                )}
                else={
                  <If
                    when={Boolean(rec().body_markdown?.trim())}
                    else={
                      <View
                        testID={`tables-gallery-preview-${rec().id}`}
                        style={{ backgroundImage: galleryCardBackdropForId(rec().id) }}
                        class="w-full h-[108px] border-b border-border items-center justify-center"
                      >
                        <ToneIcon name="file-text" size={20} class="tint-ink-tertiary" />
                      </View>
                    }
                  >
                    <View
                      testID={`tables-gallery-preview-${rec().id}`}
                      class="w-full h-[108px] bg-surface border-b border-border p-3.5 justify-start overflow-hidden"
                    >
                      <Text class="text-sm text-ink-secondary line-clamp-4">
                        {stripMarkdownSummary(rec().body_markdown, 140)}
                      </Text>
                    </View>
                  </If>
                }
              >
                <View
                  testID={`tables-gallery-cover-${rec().id}`}
                  class="w-full h-[108px] bg-surface border-b border-border overflow-hidden"
                >
                  <Image
                    src={
                      extractRecordCoverAttachmentUrl(
                        rec(),
                        props.table.fields,
                        props.fieldMetaByKey,
                        props.coverFieldKey,
                      ) ?? ""
                    }
                    class="w-full h-full object-cover"
                  />
                </View>
              </If>

              {/* Card Title + Property Rows */}
              <View class="w-full px-3.5 py-3 gap-2">
                <Text class="text-base font-semibold text-foreground truncate">
                  {getRecordTitle(rec(), props.table.fields)}
                </Text>
                <View class="gap-1 w-full">
                  <Each of={props.table.fields.slice(1, 4)} key={(f) => f.key}>
                    {(field) => {
                      const displayVal = () => {
                        const cached = props.computedCellMap.get(`${rec().id}:${field().key}`);
                        if (cached) return cached.display;
                        return (
                          formatStrongCellValue(field(), rec().cells[field().key], {
                            meta: props.fieldMetaByKey[field().key],
                            spaceMembers: props.spaceMembers,
                            relatedRecordsByTable: props.relatedRecordsByTable,
                          }) || "—"
                        );
                      };
                      return (
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="text-sm text-ink-tertiary truncate">{field().name}</Text>
                          <Text class="text-sm text-foreground tabular-nums truncate">
                            {displayVal()}
                          </Text>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </Button>
          )}
        </Each>
      </View>

      <If when={props.hasMoreRecords}>
        <View class="items-center pt-2">
          <ToneButton
            label={
              zh()
                ? `加载更多 (${props.totalRecords - props.loadedRecordCount})`
                : `Load more (${props.totalRecords - props.loadedRecordCount})`
            }
            variant="secondary"
            size="sm"
            busy={props.loadingMore}
            onPress={props.onLoadMoreRecords}
          />
        </View>
      </If>
    </Scroll>
  );
}
