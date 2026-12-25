import {
  ArrowRight,
  BookOpen,
  FileCheck2,
  FilePlus2,
  Lock,
  Pencil,
  ScanSearch,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneBreadcrumb, type ToneBreadcrumbItem } from "@/components/ui/breadcrumb";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import {
  apiKbLiving,
  type FolderStorefrontResponse,
  type StorefrontItem,
  type StorefrontSubfolder,
} from "@/lib/api-kb-living";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isWashableSourceFile } from "./living-kb-p1-utils";
import { formatBytes } from "./space-utils";

export interface FolderStorefrontViewProps {
  spaceSlug: string;
  spaceName: string;
  folderPath: string;
  refreshTick?: number;
  onOpenFolder: (folderPath: string) => void;
  onOpenFile: (relPath: string, opts?: { enterEdit?: boolean }) => void;
  onUploadToFolder: (folderPath: string) => void;
  onCreateHandbook: (folderPath: string) => void;
  onCreateStorefront: (folderPath: string, defaultTitle: string) => Promise<void>;
  onFolderMetaUpdated?: () => void;
  onWashFile?: (relPath: string) => void;
  onOpenProposals?: () => void;
  onProposalsCreated?: (count: number) => void;
  onNavigateUri?: FdbNavigateHandler;
}

function formatHandbookDisplayName(name: string): string {
  return name.replace(/\.(md|markdown)$/i, "") || name;
}

export function FolderStorefrontView({
  spaceSlug,
  spaceName,
  folderPath,
  refreshTick = 0,
  onOpenFolder,
  onOpenFile,
  onUploadToFolder,
  onCreateHandbook,
  onCreateStorefront,
  onFolderMetaUpdated,
  onWashFile,
  onOpenProposals,
  onProposalsCreated,
  onNavigateUri,
}: FolderStorefrontViewProps) {
  const { t, toneLocale } = useI18n();
  const [fetchState, setFetchState] = useState<{
    key: string;
    data: FolderStorefrontResponse | null;
    error: string | null;
  }>({ key: "", data: null, error: null });
  const [reloadTick, setReloadTick] = useState(0);
  const [creatingHome, setCreatingHome] = useState(false);
  const [scanningGardener, setScanningGardener] = useState(false);

  const [metaDialogOpen, setMetaDialogOpen] = useState(false);
  const [metaTitle, setMetaTitle] = useState("");
  const [metaSummary, setMetaSummary] = useState("");
  const [savingMeta, setSavingMeta] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);

  const requestKey = `${spaceSlug}:${folderPath}:${refreshTick}:${reloadTick}`;
  const isSameTarget = fetchState.key.startsWith(`${spaceSlug}:${folderPath}:`);
  const data = isSameTarget ? fetchState.data : null;
  const loading = fetchState.key !== requestKey;
  const error = fetchState.key === requestKey ? fetchState.error : null;

  useEffect(() => {
    let active = true;
    const ctrl = new AbortController();
    apiKbLiving
      .getFolderStorefront(spaceSlug, { path: folderPath }, { signal: ctrl.signal })
      .then((res) => {
        if (!active) return;
        setFetchState({ key: requestKey, data: res, error: null });
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setFetchState((prev) => ({
          key: requestKey,
          data: prev.key.startsWith(`${spaceSlug}:${folderPath}:`) ? prev.data : null,
          error: formatHumanError(err, t, "kbLiving.storefront.loadFailed").message,
        }));
      });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [folderPath, requestKey, spaceSlug, t]);

  const currentDisplayTitle = data?.display_title ?? "";
  const breadcrumbItems = useMemo<ReadonlyArray<ToneBreadcrumbItem>>(() => {
    const clean = folderPath.replace(/^\/+|\/+$/g, "");
    if (!clean) return [];
    const segs = clean.split("/").filter(Boolean);
    return [
      {
        label: spaceName || t("kbLiving.storefront.rootHome"),
        onClick: () => onOpenFolder(""),
      },
      ...segs.map((seg, idx) => {
        const isLast = idx === segs.length - 1;
        const target = segs.slice(0, idx + 1).join("/");
        return {
          label: isLast && currentDisplayTitle ? currentDisplayTitle : seg,
          onClick: isLast ? undefined : () => onOpenFolder(target),
        };
      }),
    ];
  }, [currentDisplayTitle, folderPath, onOpenFolder, spaceName, t]);

  const openMetaEditor = () => {
    if (!data || data.is_root) return;
    setMetaTitle(data.display_title || data.folder_name);
    setMetaSummary(data.summary || "");
    setMetaError(null);
    setMetaDialogOpen(true);
  };

  const handleSaveMeta = async () => {
    if (!data || data.is_root || savingMeta) return;
    setSavingMeta(true);
    setMetaError(null);
    try {
      const updated = await apiKbLiving.patchFolderMeta(spaceSlug, {
        path: data.folder_path,
        display_title: metaTitle.trim(),
        summary: metaSummary.trim(),
      });
      setFetchState((prev) =>
        prev.data
          ? {
              ...prev,
              data: {
                ...prev.data,
                display_title: updated.display_title || prev.data.folder_name,
                summary: updated.summary,
              },
            }
          : prev,
      );
      setMetaDialogOpen(false);
      toneToast.success(t("kbLiving.storefront.metaSaved"));
      onFolderMetaUpdated?.();
    } catch (err) {
      setMetaError(formatHumanError(err, t, "kbLiving.storefront.metaSaveFailed").message);
    } finally {
      setSavingMeta(false);
    }
  };

  const handleCreateHomeClick = async () => {
    if (creatingHome) return;
    setCreatingHome(true);
    try {
      const heading = data?.display_title || spaceName || t("kbLiving.topicHome");
      await onCreateStorefront(folderPath, heading);
    } finally {
      setCreatingHome(false);
    }
  };

  const handleImmediateScan = async () => {
    if (scanningGardener) return;
    setScanningGardener(true);
    try {
      const res = await apiKbLiving.scanGardener(spaceSlug, { folder_path: folderPath });
      const created = res.created_proposals.length;
      if (created > 0) {
        onProposalsCreated?.(created);
        toneToast.success(
          t("kbLiving.gardener.scanSuccess", {
            sources: res.scanned_sources,
            count: created,
          }),
          onOpenProposals
            ? {
                action: {
                  label: t("kbLiving.gardener.viewProposals"),
                  onClick: onOpenProposals,
                },
              }
            : undefined,
        );
      } else {
        toneToast.info(t("kbLiving.gardener.scanNoChanges", { sources: res.scanned_sources }));
      }
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "kbLiving.gardener.scanFailed").message);
    } finally {
      setScanningGardener(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="space-y-4 py-2" data-slot="folder-storefront-loading">
        <ToneSkeleton className="h-7 w-2/5" />
        <ToneSkeleton variant="text" lines={5} />
        <div className="grid gap-2.5 sm:grid-cols-2">
          <ToneSkeleton className="h-16 w-full" rounded="md" />
          <ToneSkeleton className="h-16 w-full" rounded="md" />
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <ToneAlert
        tone="destructive"
        title={t("kbLiving.storefront.loadFailed")}
        action={
          <ToneButton variant="secondary" size="xs" onClick={() => setReloadTick((n) => n + 1)}>
            {t("common.refresh")}
          </ToneButton>
        }
      >
        {error}
      </ToneAlert>
    );
  }

  if (!data) return null;

  const heading = data.display_title || data.folder_name || spaceName || t("kbLiving.topicHome");
  const hasMarkdownBody = Boolean(data.has_storefront && data.content_md.trim());
  const totalMaterials = data.subfolders.length + data.handbooks.length + data.source_files.length;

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
    <div data-slot="folder-storefront-view" className="min-w-0 space-y-6">
      <div className="space-y-2 border-b border-[var(--tone-border)] pb-4">
        {breadcrumbItems.length > 0 && (
          <ToneBreadcrumb items={breadcrumbItems} locale={toneLocale} />
        )}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h2 className="truncate text-[length:var(--tone-text-xl)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
              {heading}
            </h2>
            {data.summary && (
              <p className="text-[length:var(--tone-text-sm)] leading-relaxed text-[var(--tone-ink-secondary)]">
                {data.summary}
              </p>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {data.can_edit && !data.is_root && (
              <ToneButton variant="ghost" size="sm" onClick={openMetaEditor}>
                {t("kbLiving.storefront.editMeta")}
              </ToneButton>
            )}
            {data.can_edit &&
              (data.has_storefront && data.storefront_file ? (
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => onOpenFile(data.storefront_file!.rel_path, { enterEdit: true })}
                >
                  <Pencil
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("kbLiving.storefront.editHome")}
                </ToneButton>
              ) : (
                <ToneButton
                  variant="secondary"
                  size="sm"
                  loading={creatingHome}
                  onClick={() => void handleCreateHomeClick()}
                >
                  <FilePlus2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("kbLiving.storefront.createHome")}
                </ToneButton>
              ))}
            {data.can_edit && (
              <ToneButton
                variant="ghost"
                size="sm"
                loading={scanningGardener}
                onClick={() => void handleImmediateScan()}
              >
                <ScanSearch
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("kbLiving.gardener.scanButton")}
              </ToneButton>
            )}
            <ToneButton variant="ghost" size="sm" onClick={() => onUploadToFolder(folderPath)}>
              <Upload className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("kbLiving.storefront.uploadSource")}
            </ToneButton>
          </div>
        </div>
      </div>

      {hasMarkdownBody ? (
        <article
          data-slot="storefront-markdown"
          className="min-w-0 max-w-[72ch] [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto"
        >
          <SafeMarkdown content={data.content_md} onNavigateUri={onNavigateUri} />
        </article>
      ) : (
        <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                {t("kbLiving.storefront.emptyGuideTitle")}
              </div>
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("kbLiving.storefront.emptyGuideDesc")}
              </p>
            </div>
            {data.can_edit && (
              <ToneButton
                variant="secondary"
                size="sm"
                loading={creatingHome}
                onClick={() => void handleCreateHomeClick()}
              >
                <FilePlus2
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("kbLiving.storefront.createHome")}
              </ToneButton>
            )}
          </div>
        </div>
      )}

      <section className="space-y-4 border-t border-[var(--tone-border-subtle)] pt-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {t("kbLiving.storefront.itemsTitle")}
            </h3>
            {totalMaterials > 1 && (
              <ToneBadge tone="neutral" size="sm" className="tone-tabular">
                {totalMaterials}
              </ToneBadge>
            )}
          </div>
          {data.can_edit && (
            <div className="flex items-center gap-1.5">
              <ToneButton variant="ghost" size="xs" onClick={() => onCreateHandbook(folderPath)}>
                <FilePlus2
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("kbLiving.storefront.newHandbook")}
              </ToneButton>
              <ToneButton variant="ghost" size="xs" onClick={() => onUploadToFolder(folderPath)}>
                <Upload
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("kbLiving.storefront.uploadSource")}
              </ToneButton>
            </div>
          )}
        </div>

        {totalMaterials === 0 ? (
          <ToneEmptyState compact title={t("kbLiving.storefront.emptyItems")} />
        ) : (
          <div className="space-y-4">
            {data.subfolders.length > 0 && (
              <div className="space-y-2">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("kbLiving.storefront.subfoldersTitle")}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {data.subfolders.map(renderSubfolderCard)}
                </div>
              </div>
            )}

            {data.handbooks.length > 0 && (
              <div className="space-y-2">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("kbLiving.storefront.handbooksTitle")}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {data.handbooks.map(renderItemCard)}
                </div>
              </div>
            )}

            {data.source_files.length > 0 && (
              <div className="space-y-2">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("kbLiving.storefront.sourcesTitle")}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {data.source_files.map(renderItemCard)}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      <ToneDialog
        open={metaDialogOpen}
        onClose={() => setMetaDialogOpen(false)}
        title={t("kbLiving.storefront.editMeta")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneDialogAction variant="ghost" onClick={() => setMetaDialogOpen(false)}>
              {t("common.cancel")}
            </ToneDialogAction>
            <ToneDialogAction
              variant="primary"
              loading={savingMeta}
              onClick={() => void handleSaveMeta()}
            >
              {t("kbLiving.storefront.saveMeta")}
            </ToneDialogAction>
          </>
        }
      >
        <div className="space-y-3">
          {metaError && (
            <ToneAlert tone="destructive" dismissible onDismiss={() => setMetaError(null)}>
              {metaError}
            </ToneAlert>
          )}
          <div className="space-y-1.5">
            <ToneLabel htmlFor="folder-meta-title">{t("kbLiving.storefront.titleLabel")}</ToneLabel>
            <ToneInput
              id="folder-meta-title"
              value={metaTitle}
              onChange={(e) => setMetaTitle(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <ToneLabel htmlFor="folder-meta-summary">
              {t("kbLiving.storefront.summaryLabel")}
            </ToneLabel>
            <ToneTextarea
              id="folder-meta-summary"
              rows={3}
              value={metaSummary}
              placeholder={t("kbLiving.storefront.summaryPlaceholder")}
              onChange={(e) => setMetaSummary(e.target.value)}
            />
          </div>
        </div>
      </ToneDialog>
    </div>
  );
}
