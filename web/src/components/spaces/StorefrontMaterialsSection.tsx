import { ArrowRight, BookOpen, FileCheck2, FilePlus2, Lock, Search } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import type { StorefrontItem, StorefrontSubfolder } from "@/lib/api-kb-living";
import { useI18n } from "@/lib/i18n";
import { isWashableSourceFile } from "./living-kb-p1-utils";
import { formatBytes } from "./space-utils";

const INITIAL_VISIBLE_COUNT = 24;
const EXPAND_STEP = 48;

export interface StorefrontMaterialsSectionProps {
  folderPath: string;
  canEdit: boolean;
  subfolders: StorefrontSubfolder[];
  handbooks: StorefrontItem[];
  sourceFiles: StorefrontItem[];
  onOpenFolder: (folderPath: string) => void;
  onOpenFile: (relPath: string, opts?: { enterEdit?: boolean }) => void;
  onCreateHandbook: (folderPath: string) => void;
  onWashFile?: (relPath: string) => void;
}

function formatHandbookDisplayName(name: string): string {
  return name.replace(/\.(md|markdown)$/i, "") || name;
}

export function StorefrontMaterialsSection({
  folderPath,
  canEdit,
  subfolders,
  handbooks,
  sourceFiles,
  onOpenFolder,
  onOpenFile,
  onCreateHandbook,
  onWashFile,
}: StorefrontMaterialsSectionProps) {
  const { t } = useI18n();
  const [filterQuery, setFilterQuery] = useState("");
  const [subfoldersLimit, setSubfoldersLimit] = useState(INITIAL_VISIBLE_COUNT);
  const [handbooksLimit, setHandbooksLimit] = useState(INITIAL_VISIBLE_COUNT);
  const [sourcesLimit, setSourcesLimit] = useState(INITIAL_VISIBLE_COUNT);

  const [prevFolderPath, setPrevFolderPath] = useState(folderPath);
  if (prevFolderPath !== folderPath) {
    setPrevFolderPath(folderPath);
    setFilterQuery("");
    setSubfoldersLimit(INITIAL_VISIBLE_COUNT);
    setHandbooksLimit(INITIAL_VISIBLE_COUNT);
    setSourcesLimit(INITIAL_VISIBLE_COUNT);
  }

  const totalMaterials = subfolders.length + handbooks.length + sourceFiles.length;
  const normalizedQuery = filterQuery.trim().toLowerCase();

  const filteredSubfolders = useMemo(() => {
    if (!normalizedQuery) return subfolders;
    return subfolders.filter(
      (sub) =>
        (sub.display_title || "").toLowerCase().includes(normalizedQuery) ||
        sub.name.toLowerCase().includes(normalizedQuery) ||
        (sub.summary || "").toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, subfolders]);

  const filteredHandbooks = useMemo(() => {
    if (!normalizedQuery) return handbooks;
    return handbooks.filter(
      (item) =>
        formatHandbookDisplayName(item.name).toLowerCase().includes(normalizedQuery) ||
        item.rel_path.toLowerCase().includes(normalizedQuery),
    );
  }, [handbooks, normalizedQuery]);

  const filteredSources = useMemo(() => {
    if (!normalizedQuery) return sourceFiles;
    return sourceFiles.filter(
      (item) =>
        item.name.toLowerCase().includes(normalizedQuery) ||
        item.rel_path.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, sourceFiles]);

  const filteredTotal =
    filteredSubfolders.length + filteredHandbooks.length + filteredSources.length;

  const visibleSubfolders = filteredSubfolders.slice(0, subfoldersLimit);
  const visibleHandbooks = filteredHandbooks.slice(0, handbooksLimit);
  const visibleSources = filteredSources.slice(0, sourcesLimit);

  const renderSubfolderCard = (sub: StorefrontSubfolder) => (
    <button
      key={sub.rel_path}
      type="button"
      onClick={() => onOpenFolder(sub.rel_path)}
      className="tone-focus group flex min-w-0 cursor-pointer items-center justify-between gap-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <FileTypeIcon fileName={sub.name} isDir folderVariant="closed" size="sm" />
        <div className="min-w-0">
          <div className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
            {sub.display_title || sub.name}
          </div>
          <div className="truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {sub.summary || t("kbLiving.storefront.itemCount", { count: sub.child_count })}
          </div>
        </div>
      </div>
      <ArrowRight
        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)] transition-colors duration-150 group-hover:text-[var(--tone-ink)]"
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
      />
    </button>
  );

  const renderItemCard = (item: StorefrontItem) => {
    const isHandbook = item.item_kind === "handbook";
    const displayName = isHandbook ? formatHandbookDisplayName(item.name) : item.name;
    const canWash =
      !isHandbook && Boolean(onWashFile) && isWashableSourceFile(item.name, item.mime_type);
    return (
      <div
        key={item.rel_path}
        className="group flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-2.5 transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
      >
        <button
          type="button"
          onClick={() => onOpenFile(item.rel_path)}
          className="tone-focus flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
        >
          {isHandbook ? (
            <BookOpen
              className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          ) : (
            <FileTypeIcon fileName={item.name} mimeType={item.mime_type} size="sm" />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                {displayName}
              </span>
              {item.acl_restricted && (
                <Lock
                  className="h-3 w-3 shrink-0 text-[var(--tone-warning)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              )}
            </div>
            <div className="flex items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              <span>{isHandbook ? t("kbLiving.handbookPage") : t("kbLiving.sourceFile")}</span>
              {!isHandbook && item.size_bytes > 0 && (
                <span className="tone-tabular">{formatBytes(item.size_bytes)}</span>
              )}
            </div>
          </div>
        </button>
        {canWash ? (
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0"
            onClick={() => onWashFile?.(item.rel_path)}
          >
            <FileCheck2
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("kbLiving.wash.action")}
          </ToneButton>
        ) : (
          <ArrowRight
            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)] transition-colors duration-150 group-hover:text-[var(--tone-ink)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        )}
      </div>
    );
  };

  return (
    <section className="space-y-4 border-t border-[var(--tone-border-subtle)] pt-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
            {t("kbLiving.storefront.itemsTitle")}
          </h3>
          {totalMaterials > 1 && (
            <ToneBadge tone="neutral" size="sm" className="tone-tabular">
              {normalizedQuery ? `${filteredTotal} / ${totalMaterials}` : totalMaterials}
            </ToneBadge>
          )}
        </div>
        {canEdit && (
          <div className="flex items-center gap-1.5">
            <ToneButton variant="ghost" size="xs" onClick={() => onCreateHandbook(folderPath)}>
              <FilePlus2
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("kbLiving.storefront.newHandbook")}
            </ToneButton>
          </div>
        )}
      </div>

      {totalMaterials >= 6 && (
        <div className="relative max-w-sm" data-slot="storefront-filter">
          <ToneInput
            size="sm"
            value={filterQuery}
            placeholder={t("kbLiving.storefront.filterPlaceholder")}
            aria-label={t("kbLiving.storefront.filterPlaceholder")}
            leadingIcon={
              <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
            onChange={(e) => {
              setFilterQuery(e.target.value);
              setSubfoldersLimit(INITIAL_VISIBLE_COUNT);
              setHandbooksLimit(INITIAL_VISIBLE_COUNT);
              setSourcesLimit(INITIAL_VISIBLE_COUNT);
            }}
          />
        </div>
      )}

      {totalMaterials === 0 ? (
        <ToneEmptyState compact title={t("kbLiving.storefront.emptyItems")} />
      ) : filteredTotal === 0 ? (
        <ToneEmptyState compact title={t("kbLiving.storefront.filterEmpty")} />
      ) : (
        <div className="space-y-4">
          {visibleSubfolders.length > 0 && (
            <div className="space-y-2" data-slot="storefront-subfolders-list">
              <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("kbLiving.storefront.subfoldersTitle")}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {visibleSubfolders.map(renderSubfolderCard)}
              </div>
              {filteredSubfolders.length > visibleSubfolders.length && (
                <ToneButton
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-slot="storefront-show-more-subfolders"
                  onClick={() => setSubfoldersLimit((n) => n + EXPAND_STEP)}
                >
                  {t("kbLiving.storefront.showMore", {
                    count: filteredSubfolders.length - visibleSubfolders.length,
                  })}
                </ToneButton>
              )}
            </div>
          )}

          {visibleHandbooks.length > 0 && (
            <div className="space-y-2" data-slot="storefront-handbooks-list">
              <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("kbLiving.storefront.handbooksTitle")}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {visibleHandbooks.map(renderItemCard)}
              </div>
              {filteredHandbooks.length > visibleHandbooks.length && (
                <ToneButton
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-slot="storefront-show-more-handbooks"
                  onClick={() => setHandbooksLimit((n) => n + EXPAND_STEP)}
                >
                  {t("kbLiving.storefront.showMore", {
                    count: filteredHandbooks.length - visibleHandbooks.length,
                  })}
                </ToneButton>
              )}
            </div>
          )}

          {visibleSources.length > 0 && (
            <div className="space-y-2" data-slot="storefront-sources-list">
              <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("kbLiving.storefront.sourcesTitle")}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">{visibleSources.map(renderItemCard)}</div>
              {filteredSources.length > visibleSources.length && (
                <ToneButton
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-slot="storefront-show-more-sources"
                  onClick={() => setSourcesLimit((n) => n + EXPAND_STEP)}
                >
                  {t("kbLiving.storefront.showMore", {
                    count: filteredSources.length - visibleSources.length,
                  })}
                </ToneButton>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
