import { FilePlus2, Globe, Pencil, ScanSearch, Upload } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBreadcrumb, type ToneBreadcrumbItem } from "@/components/ui/breadcrumb";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import {
  apiKbLiving,
  type FolderStorefrontResponse,
  type ProposalStatus,
} from "@/lib/api-kb-living";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown, stripLeadingDuplicateHeading } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { StorefrontMaterialsSection } from "./StorefrontMaterialsSection";
import { StorefrontMetaDialog } from "./StorefrontMetaDialog";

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
  onOpenProposals?: (opts?: { statusFilter?: ProposalStatus; proposalId?: string }) => void;
  onProposalsCreated?: (count: number) => void;
  onSharePortal?: (folderPath: string) => void;
  onNavigateUri?: FdbNavigateHandler;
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
  onSharePortal,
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
  const [metaPortalVisible, setMetaPortalVisible] = useState(true);
  const [metaStorefrontFilePath, setMetaStorefrontFilePath] = useState("");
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
    setMetaPortalVisible(Boolean(data.portal_visible));
    setMetaStorefrontFilePath(data.storefront_file_path || "");
    setMetaError(null);
    setMetaDialogOpen(true);
  };

  const handleSaveMeta = async () => {
    if (!data || data.is_root || savingMeta) return;
    setSavingMeta(true);
    setMetaError(null);
    try {
      const trimmedStorefrontPath = metaStorefrontFilePath.trim();
      const updated = await apiKbLiving.patchFolderMeta(spaceSlug, {
        path: data.folder_path,
        display_title: metaTitle.trim(),
        summary: metaSummary.trim(),
        portal_visible: metaPortalVisible,
        storefront_file_path: trimmedStorefrontPath,
      });
      setFetchState((prev) =>
        prev.data
          ? {
              ...prev,
              data: {
                ...prev.data,
                display_title: updated.display_title || prev.data.folder_name,
                summary: updated.summary,
                portal_visible: updated.portal_visible,
                storefront_file_path: updated.storefront_file_path,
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
      const quarantined =
        typeof res.quarantined_count === "number" && res.quarantined_count > 0
          ? res.quarantined_count
          : res.created_proposals.filter((p) => p.status === "quarantined").length;
      if (quarantined > 0) {
        onProposalsCreated?.(created || quarantined);
        const msg =
          created > quarantined
            ? t("kbLiving.gardener.scanPartialQuarantined", {
                sources: res.scanned_sources,
                count: created,
                quarantined,
              })
            : t("kbLiving.gardener.scanQuarantined", {
                sources: res.scanned_sources,
                quarantined,
              });
        toneToast.warning(
          msg,
          onOpenProposals
            ? {
                action: {
                  label: t("kbLiving.gardener.viewQuarantined"),
                  onClick: () => onOpenProposals({ statusFilter: "quarantined" }),
                },
              }
            : undefined,
        );
      } else if (created > 0) {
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
                  onClick: () => onOpenProposals({ statusFilter: "pending" }),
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
            {data.can_edit && data.has_storefront && data.storefront_file && (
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
            )}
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
            {data.can_edit && onSharePortal && (
              <ToneButton
                variant="ghost"
                size="sm"
                onClick={() => onSharePortal(folderPath)}
                data-slot="storefront-share-portal-trigger"
              >
                <Globe className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {data.is_root
                  ? t("kbLiving.portal.shareButton")
                  : t("kbLiving.portal.shareFolderButton")}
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
          <SafeMarkdown
            content={stripLeadingDuplicateHeading(data.content_md, heading)}
            onNavigateUri={onNavigateUri}
          />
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

      <StorefrontMaterialsSection
        folderPath={folderPath}
        canEdit={data.can_edit}
        subfolders={data.subfolders}
        handbooks={data.handbooks}
        sourceFiles={data.source_files}
        onOpenFolder={onOpenFolder}
        onOpenFile={onOpenFile}
        onCreateHandbook={onCreateHandbook}
        onWashFile={onWashFile}
      />

      <StorefrontMetaDialog
        open={metaDialogOpen}
        saving={savingMeta}
        error={metaError}
        title={metaTitle}
        summary={metaSummary}
        portalVisible={metaPortalVisible}
        storefrontFilePath={metaStorefrontFilePath}
        onClose={() => setMetaDialogOpen(false)}
        onDismissError={() => setMetaError(null)}
        onChangeTitle={setMetaTitle}
        onChangeSummary={setMetaSummary}
        onChangePortalVisible={setMetaPortalVisible}
        onChangeStorefrontFilePath={setMetaStorefrontFilePath}
        onSave={() => void handleSaveMeta()}
      />
    </div>
  );
}
