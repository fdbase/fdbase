import {
  ChevronDown,
  Download,
  ExternalLink,
  FolderInput,
  GitBranch,
  History,
  Link2,
  MessageSquarePlus,
  FileCheck2,
  MoreHorizontal,
  RefreshCw,
  Save,
} from "lucide-react";
import { useMemo } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneBreadcrumb, type ToneBreadcrumbItem } from "@/components/ui/breadcrumb";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { type FileIconStatus, FileTypeIcon } from "@/components/ui/file-type-icon";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import type { KBReindexRequest } from "@/lib/api-kb";
import { useI18n } from "@/lib/i18n";
import type { FileEntry } from "@/types";
import { isTabularSourceFile, isWashableSourceFile } from "./living-kb-p1-utils";
import type { ActiveFilePreview, PreviewViewTab } from "./SpacesFilePreview";

export interface SpacesFileHeaderProps {
  preview: ActiveFilePreview;
  fileName: string;
  relPath: string;
  mimeType: string;
  isGitBlob: boolean;
  isMd: boolean;
  isDirty: boolean;
  saving: boolean;
  viewTab: PreviewViewTab;
  onChangeViewTab: (tab: PreviewViewTab) => void;
  pluginPreviewTabs?: ReadonlyArray<{ id: string; label: string }>;
  mdMode: "preview" | "edit";
  onChangeMdMode: (mode: "preview" | "edit") => void;
  iconStatus: FileIconStatus | null;
  refineryEnabled: boolean;
  ragChunksEnabled: boolean;
  collabEnabled: boolean;
  reindexing: boolean;
  canNativeOpen: boolean;
  nativeOpening: boolean;
  downloadUrl: string;
  fdbUri: string;
  onSaveTextFile: () => Promise<void>;
  onNativeOpen: () => Promise<void>;
  onReindexWithTier: (tier: KBReindexRequest["tier"], ocr?: boolean) => Promise<void>;
  onLoadSheetPage: (entry: FileEntry, sheet?: string, offset?: number) => Promise<void>;
  onOpenCollab: (uri: string, title: string) => void;
  onOpenRenameMove: (relPath: string) => void;
  onOpenVersions: (relPath: string) => void;
  onAskAiAboutFile: (relPath: string) => void;
  onWashFile?: (relPath: string) => void;
  onRevealPath?: (dirPath: string) => void;
  onOpenGitRepo?: (repoId: string) => void;
}

export function SpacesFileHeader({
  preview,
  fileName,
  relPath,
  mimeType,
  isGitBlob,
  isMd,
  isDirty,
  saving,
  viewTab,
  onChangeViewTab,
  pluginPreviewTabs,
  mdMode,
  onChangeMdMode,
  iconStatus,
  refineryEnabled,
  collabEnabled,
  reindexing,
  canNativeOpen,
  nativeOpening,
  downloadUrl,
  fdbUri,
  onSaveTextFile,
  onNativeOpen,
  onReindexWithTier,
  onLoadSheetPage,
  onOpenCollab,
  onOpenRenameMove,
  onOpenVersions,
  onAskAiAboutFile,
  onWashFile,
  onRevealPath,
  onOpenGitRepo,
}: SpacesFileHeaderProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";
  const friendlyFileName =
    !isGitBlob && fileName.toLowerCase() === "readme.md" ? t("kbLiving.topicHome") : fileName;
  const canWash = !isGitBlob && Boolean(onWashFile) && isWashableSourceFile(relPath, mimeType);
  const washLabel = isTabularSourceFile(relPath, mimeType)
    ? t("kbLiving.wash.actionTable")
    : t("kbLiving.wash.actionHandbook");

  const previewModeOptions = useMemo(() => {
    const originalLabel = t("kbLiving.previewOriginal");
    const summaryLabel = t("kbLiving.previewAiSummary");
    const opts: Array<{ value: PreviewViewTab; label: string }> = [
      {
        value: "original",
        label:
          originalLabel === "kbLiving.previewOriginal"
            ? isZh
              ? "原件"
              : "Original"
            : originalLabel,
      },
    ];
    if (pluginPreviewTabs && pluginPreviewTabs.length > 0) {
      for (const tab of pluginPreviewTabs) {
        opts.push({ value: `slot:${tab.id}`, label: tab.label });
      }
    }
    if (refineryEnabled) {
      opts.push({
        value: "parsed",
        label:
          summaryLabel === "kbLiving.previewAiSummary"
            ? isZh
              ? "AI 提要"
              : "AI Summary"
            : summaryLabel,
      });
    }
    return opts;
  }, [isZh, pluginPreviewTabs, refineryEnabled, t]);

  const sheetOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    if (preview.kind !== "sheet") return [];
    return preview.data.sheets.map((name) => ({ value: name, label: name }));
  }, [preview]);

  const breadcrumbItems = useMemo<ReadonlyArray<ToneBreadcrumbItem>>(() => {
    if (!relPath) return [];
    const segs = relPath.split("/").filter(Boolean);
    return segs.map((seg, idx) => {
      const isLast = idx === segs.length - 1;
      const dirPath = segs.slice(0, idx + 1).join("/");
      const label =
        isLast && !isGitBlob && seg.toLowerCase() === "readme.md" ? t("kbLiving.topicHome") : seg;
      return {
        label,
        onClick: !isLast && !isGitBlob && onRevealPath ? () => onRevealPath(dirPath) : undefined,
      };
    });
  }, [isGitBlob, onRevealPath, relPath, t]);

  const showBreadcrumb =
    breadcrumbItems.length > 1 ||
    (breadcrumbItems.length === 1 && breadcrumbItems[0]?.label !== friendlyFileName);

  const reindexMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "tier-auto",
        label: isZh ? "自动识别（推荐）" : "Automatic (Recommended)",
        onSelect: () => void onReindexWithTier("auto"),
      },
      {
        id: "tier-builtin",
        label: isZh ? "快速文本提取" : "Fast text extraction",
        onSelect: () => void onReindexWithTier("tier0_builtin"),
      },
      {
        id: "tier-sidecar",
        label: isZh ? "高精度扫描件识别" : "High-precision scan recognition",
        onSelect: () => void onReindexWithTier("tier1_sidecar", true),
      },
      {
        id: "tier-vlm",
        label: isZh ? "深度图文识别" : "Deep visual document recognition",
        onSelect: () => void onReindexWithTier("tier2_vlm", true),
      },
    ],
    [isZh, onReindexWithTier],
  );

  const actionMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(() => {
    if (!relPath || isGitBlob) return [];
    const items: ToneDropdownMenuItem[] = [
      {
        id: "ask-ai",
        label: t("vault.ext.askAiFile"),
        icon: (
          <MessageSquarePlus
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        ),
        onSelect: () => onAskAiAboutFile(relPath),
      },
    ];
    if (collabEnabled) {
      items.push({
        id: "collab",
        label: t("vault.collabBtn"),
        icon: <Link2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: () => onOpenCollab(fdbUri, fileName),
      });
    }
    items.push(
      { type: "separator" },
      {
        id: "rename-move",
        label: t("vault.ext.renameMove"),
        icon: (
          <FolderInput className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => onOpenRenameMove(relPath),
      },
      {
        id: "versions",
        label: t("vault.ext.versions"),
        icon: (
          <History className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => onOpenVersions(relPath),
      },
    );
    if (refineryEnabled) {
      items.push({
        id: "reindex",
        label: t("vault.ext.reindex"),
        icon: (
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => void onReindexWithTier("auto"),
      });
    }
    items.push(
      { type: "separator" },
      {
        id: "download",
        label: t("vault.download"),
        icon: (
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => {
          const a = document.createElement("a");
          a.href = downloadUrl;
          a.download = fileName;
          a.click();
        },
      },
    );
    return items;
  }, [
    collabEnabled,
    downloadUrl,
    fdbUri,
    fileName,
    isGitBlob,
    onAskAiAboutFile,
    onOpenCollab,
    onOpenRenameMove,
    onOpenVersions,
    onReindexWithTier,
    refineryEnabled,
    relPath,
    t,
  ]);

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--tone-border)] pb-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <FileTypeIcon
          fileName={fileName}
          mimeType={mimeType}
          size="lg"
          status={iconStatus}
          showIndexedBadge={refineryEnabled}
        />
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <span
              className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]"
              title={friendlyFileName}
            >
              {friendlyFileName}
            </span>
            {preview.kind === "sheet" && (
              <ToneBadge tone="neutral" className="tone-tabular shrink-0">
                {t("vault.sheetRowsTotal", { total: preview.data.total_rows })}
              </ToneBadge>
            )}
            {preview.kind === "git-blob" && (
              <ToneBadge tone="info" className="shrink-0">
                <GitBranch
                  className="mr-1 h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {preview.repo.name}@{preview.blob.ref || preview.repo.default_ref || "main"}
              </ToneBadge>
            )}
          </div>
          {showBreadcrumb && <ToneBreadcrumb items={breadcrumbItems} locale={toneLocale} />}
        </div>
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
        {!isGitBlob && previewModeOptions.length > 1 && (
          <div className="max-w-full overflow-x-auto">
            <ToneSegmentedControl
              size="sm"
              aria-label={isZh ? "预览视图模式" : "Preview mode"}
              value={viewTab}
              onChange={onChangeViewTab}
              options={previewModeOptions}
            />
          </div>
        )}

        {viewTab === "original" && preview.kind === "text" && isMd && (
          <ToneSegmentedControl
            size="sm"
            aria-label={fileName}
            value={mdMode}
            onChange={onChangeMdMode}
            options={[
              { value: "preview", label: t("vault.ext.previewMode") },
              { value: "edit", label: t("vault.ext.editMode") },
            ]}
          />
        )}

        {viewTab === "original" && preview.kind === "sheet" && sheetOptions.length > 1 && (
          <div className="w-36">
            <ToneSelect
              size="sm"
              value={preview.data.active_sheet}
              options={sheetOptions}
              aria-label={t("vault.sheetPreview")}
              onValueChange={(nextSheet) => void onLoadSheetPage(preview.entry, nextSheet, 0)}
            />
          </div>
        )}

        {viewTab === "original" && preview.kind === "text" && (!isMd || mdMode === "edit") && (
          <ToneButton
            variant={isDirty ? "primary" : "secondary"}
            size="sm"
            loading={saving}
            disabled={!isDirty}
            onClick={() => void onSaveTextFile()}
          >
            <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("vault.saveChanges")}
          </ToneButton>
        )}

        {canWash && (
          <ToneButton variant="secondary" size="sm" onClick={() => onWashFile?.(relPath)}>
            <FileCheck2
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {washLabel}
          </ToneButton>
        )}

        {canNativeOpen && (
          <ToneButton
            variant="secondary"
            size="sm"
            loading={nativeOpening}
            onClick={() => void onNativeOpen()}
          >
            <ExternalLink
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {isZh ? "本机应用打开" : "Open in Native App"}
          </ToneButton>
        )}

        {!isGitBlob && refineryEnabled && (
          <ToneDropdownMenu
            items={reindexMenuItems}
            locale={toneLocale}
            align="end"
            trigger={
              <ToneButton variant="secondary" size="sm" loading={reindexing}>
                <RefreshCw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {isZh ? "重新解析" : "Reindex"}
                <ChevronDown
                  className="h-3 w-3 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            }
          />
        )}

        {preview.kind === "git-blob" && onOpenGitRepo && (
          <ToneButton variant="secondary" size="sm" onClick={() => onOpenGitRepo(preview.repo.id)}>
            <GitBranch className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("kbLiving.manageExternalSources")}
          </ToneButton>
        )}

        {fdbUri && (
          <ToneCopyButton
            value={fdbUri}
            label={t("vault.ext.copyUri")}
            variant="ghost"
            size="xs"
            locale={toneLocale}
            onCopied={() => toneToast.success(t("vault.ext.copiedUri"))}
          />
        )}

        {!isGitBlob && collabEnabled && (
          <ToneButton variant="secondary" size="sm" onClick={() => onOpenCollab(fdbUri, fileName)}>
            <Link2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("vault.collabBtn")}
          </ToneButton>
        )}

        {!isGitBlob && (
          <ToneDropdownMenu
            items={actionMenuItems}
            locale={toneLocale}
            align="end"
            trigger={
              <ToneButton
                variant="ghost"
                size="icon-sm"
                aria-label={t("vault.ext.moreActions")}
                className="tone-touch-target"
              >
                <MoreHorizontal
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            }
          />
        )}
      </div>
    </div>
  );
}
