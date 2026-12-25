import { ArrowLeft } from "lucide-react";
import { Suspense, lazy, useMemo, useState } from "react";

import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import type { KBReindexRequest } from "@/lib/api-kb";
import type { ACLTargetKind } from "@/lib/api-kb-governance";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import {
  type ShellSlotEntry,
  shellPluginRegistry,
  useVisibleShellSlots,
} from "@/shell/plugin-registry";
import { useOptionalShellAuth } from "@/shell/shell-hooks";
import { resolveLocalizedSlotTitle } from "@/shell/slot-helpers";
import { hasToneIRPayload, validateToneIRProps } from "@/shell/tone-ir";
import type { FileEntry, SpaceSummary } from "@/types";
import { DocGovernanceHeader } from "./DocGovernanceHeader";
import type { OpenProposalsOptions } from "./SpacesLivingOverlays";
import { parseSpaceCollabFileUri, type RightPanelMode } from "./spaces-view-helpers";
import { type ActiveFilePreview, SpacesFilePreview } from "./SpacesFilePreview";
import type { SaveConflictState } from "./useSpacesFilePreview";

const SpacesGitTab = lazy(() =>
  import("./SpacesGitTab").then((m) => ({ default: m.SpacesGitTab })),
);
const LazyL1ToneBlockView = lazy(() =>
  import("@/shell/L1ToneBlockView").then((m) => ({ default: m.L1ToneBlockView })),
);
const DocAclDialog = lazy(() =>
  import("./DocAclDialog").then((m) => ({ default: m.DocAclDialog })),
);
const LazyFolderStorefrontView = lazy(() =>
  import("./FolderStorefrontView").then((m) => ({ default: m.FolderStorefrontView })),
);

export interface SpaceRightPanelPayload {
  space: SpaceSummary;
  preview: ActiveFilePreview | null;
  isZh: boolean;
  onNavigateUri?: FdbNavigateHandler;
  onCountChange?: () => void;
  onOpenConflictFile?: (relPath: string) => void;
}

export interface SpacesRightCanvasProps {
  space: SpaceSummary;
  currentUserId?: string;
  isPersonalMode?: boolean;
  isZh: boolean;
  effectiveRightPanel: RightPanelMode;
  activeFolderPath?: string;
  storefrontTick?: number;
  preview: ActiveFilePreview | null;
  loadingPreview: boolean;
  draftContent: string;
  saving: boolean;
  autoEditPath: string | null;
  conflictState?: SaveConflictState | null;
  onAcceptServerConflict?: () => void;
  onOverwriteLocalConflict?: () => Promise<void>;
  onSaveMergedConflict?: (merged: string) => Promise<void>;
  onSaveConflictAsSuggestion?: () => Promise<void>;
  onDismissConflict?: () => void;
  onSetRightPanel: (panel: RightPanelMode) => void;
  onSourcesCountChange: () => void;
  onChangeDraft: (next: string) => void;
  onSaveTextFile: () => Promise<void>;
  onLoadSheetPage: (entry: FileEntry, sheet?: string, offset?: number) => Promise<void>;
  onOpenByRelPath: (
    rawRelPath: string,
    opts?: { enterEdit?: boolean; skipDirtyCheck?: boolean; page?: number; sheet?: string },
  ) => Promise<void>;
  onOpenRenameMove: (relPath: string) => void;
  onOpenVersions: (relPath: string) => void;
  onReindexFile: (relPath: string, tier?: KBReindexRequest["tier"]) => void;
  onAskAiAboutFile: (relPath: string) => void;
  onRevealPath: (dirPath: string) => void;
  onSelectFolder?: (folderPath: string, opts?: { expand?: boolean }) => void;
  onUploadToFolder?: (folderPath: string) => void;
  onCreateHandbookInFolder?: (folderPath: string) => void;
  onCreateStorefront?: (folderPath: string, defaultTitle: string) => Promise<void>;
  onFolderMetaUpdated?: () => void;
  onWashFile?: (relPath: string) => void;
  onOpenProposals?: (opts?: OpenProposalsOptions) => void;
  onProposalsCreated?: (count: number) => void;
  onNavigateUri?: FdbNavigateHandler;
}

function SpaceRightPanelSlotBody({
  slot,
  payload,
}: {
  slot: ShellSlotEntry<SpaceRightPanelPayload>;
  payload: SpaceRightPanelPayload;
}) {
  const title = resolveLocalizedSlotTitle(slot, payload.isZh);
  if (typeof slot.render === "function") {
    return <>{slot.render(payload)}</>;
  }
  if (slot.lazyComponent) {
    const LazySlotComponent = slot.lazyComponent;
    return (
      <LazySlotComponent
        spaceSlug={payload.space.slug}
        isLocalOnlySpace={payload.space.model_policy === "local_only"}
        onCountChange={payload.onCountChange}
        onOpenConflictFile={payload.onOpenConflictFile}
      />
    );
  }
  if (slot.component) {
    const SlotComponent = slot.component;
    return <SlotComponent />;
  }
  if (slot.renderTier === "l1_block" || hasToneIRPayload(slot.meta)) {
    const validated = validateToneIRProps(slot.meta);
    if (validated.ok && validated.doc) {
      return (
        <Suspense
          fallback={
            <div className="py-4">
              <ToneSkeleton variant="text" lines={3} />
            </div>
          }
        >
          <LazyL1ToneBlockView
            doc={validated.doc}
            title={title}
            locale={payload.isZh ? "zh-CN" : "en"}
          />
        </Suspense>
      );
    }
    return (
      <div
        role="alert"
        className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-3 py-2 text-[length:var(--tone-text-sm)] text-[var(--tone-danger-ink)]"
      >
        {payload.isZh ? "扩展面板声明无效，无法渲染。" : "Invalid extension panel definition."}
      </div>
    );
  }

  const description =
    (payload.isZh
      ? typeof slot.meta?.descriptionZh === "string"
        ? slot.meta.descriptionZh
        : undefined
      : typeof slot.meta?.description === "string"
        ? slot.meta.description
        : undefined) ?? (typeof slot.meta?.description === "string" ? slot.meta.description : "");
  const targetUri =
    typeof slot.meta?.uri === "string"
      ? slot.meta.uri
      : slot.uriPattern &&
          (slot.uriPattern.startsWith("fdb://") || slot.uriPattern.startsWith("#/"))
        ? slot.uriPattern
        : slot.path
          ? slot.path.startsWith("#")
            ? slot.path
            : `#${slot.path.startsWith("/") ? slot.path : `/${slot.path}`}`
          : "";

  return (
    <div className="space-y-2">
      {description ? (
        <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
          {description}
        </p>
      ) : null}
      {targetUri && payload.onNavigateUri ? (
        <ToneButton
          variant="secondary"
          size="xs"
          onClick={() => payload.onNavigateUri?.(targetUri)}
        >
          {payload.isZh ? "打开扩展视图" : "Open extension"}
        </ToneButton>
      ) : null}
    </div>
  );
}

export function SpacesRightCanvas({
  space,
  currentUserId,
  isPersonalMode,
  isZh,
  effectiveRightPanel,
  activeFolderPath = "",
  storefrontTick = 0,
  preview,
  loadingPreview,
  draftContent,
  saving,
  autoEditPath,
  conflictState,
  onAcceptServerConflict,
  onOverwriteLocalConflict,
  onSaveMergedConflict,
  onSaveConflictAsSuggestion,
  onDismissConflict,
  onSetRightPanel,
  onSourcesCountChange,
  onChangeDraft,
  onSaveTextFile,
  onLoadSheetPage,
  onOpenByRelPath,
  onOpenRenameMove,
  onOpenVersions,
  onReindexFile,
  onAskAiAboutFile,
  onRevealPath,
  onSelectFolder,
  onUploadToFolder,
  onCreateHandbookInFolder,
  onCreateStorefront,
  onFolderMetaUpdated,
  onWashFile,
  onOpenProposals,
  onProposalsCreated,
  onNavigateUri,
}: SpacesRightCanvasProps) {
  const { t } = useI18n();
  const shellAuth = useOptionalShellAuth();
  const isPersonal = isPersonalMode ?? shellAuth?.isPersonalMode ?? false;
  const registeredRightPanels = useVisibleShellSlots<SpaceRightPanelPayload>("space.rightPanel");
  const cloudPanelSlot = useMemo(
    () => registeredRightPanels.find((slot) => slot.id === "space.panel.cloud"),
    [registeredRightPanels],
  );
  const connectorsPanelSlot = useMemo(
    () => registeredRightPanels.find((slot) => slot.id === "spaces.kb-connectors"),
    [registeredRightPanels],
  );
  const pluginPanels = useMemo(
    () =>
      registeredRightPanels.filter(
        (slot) =>
          slot.id !== "space.panel.git" &&
          slot.id !== "space.panel.cloud" &&
          slot.id !== "spaces.kb-connectors",
      ),
    [registeredRightPanels],
  );
  const [selectedPluginIdx, setSelectedPluginIdx] = useState(0);
  const safePluginIdx =
    pluginPanels.length > 0 ? Math.min(selectedPluginIdx, pluginPanels.length - 1) : 0;
  const activePluginPanel = pluginPanels[safePluginIdx];
  const [aclTarget, setAclTarget] = useState<{ kind: ACLTargetKind; path: string } | null>(null);
  const [govRefreshTick, setGovRefreshTick] = useState(0);
  const activeRelPath =
    !preview || preview.kind === "git-blob"
      ? null
      : preview.kind === "text"
        ? preview.file.rel_path
        : preview.entry.rel_path;

  return (
    <ToneTransitionPanel
      activeKey={effectiveRightPanel}
      direction={effectiveRightPanel === "preview" ? -1 : 1}
      className="h-full"
    >
      {effectiveRightPanel === "git" ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between border-b border-[var(--tone-border)] pb-2.5">
            <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {t("kbLiving.externalSources")}
            </span>
            <ToneButton variant="ghost" size="xs" onClick={() => onSetRightPanel("preview")}>
              <ArrowLeft
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("kbLiving.backToSpace")}
            </ToneButton>
          </div>
          <Suspense
            fallback={
              <div className="py-6">
                <ToneSkeleton variant="text" lines={4} />
              </div>
            }
          >
            <SpacesGitTab
              spaceSlug={space.slug}
              onCountChange={onSourcesCountChange}
              onNavigateUri={onNavigateUri}
            />
          </Suspense>
        </div>
      ) : effectiveRightPanel === "cloud" ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between border-b border-[var(--tone-border)] pb-2.5">
            <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {isZh ? "外部云盘与同步冲突" : "Cloud Drives & Sync Conflicts"}
            </span>
            <ToneButton variant="ghost" size="xs" onClick={() => onSetRightPanel("preview")}>
              <ArrowLeft
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "返回文件预览" : "Back to Preview"}
            </ToneButton>
          </div>
          <Suspense
            fallback={
              <div className="py-6">
                <ToneSkeleton variant="text" lines={4} />
              </div>
            }
          >
            {cloudPanelSlot ? (
              <SpaceRightPanelSlotBody
                slot={cloudPanelSlot}
                payload={{
                  space,
                  preview,
                  isZh,
                  onNavigateUri,
                  onCountChange: onSourcesCountChange,
                  onOpenConflictFile: (relPath) => {
                    onSetRightPanel("preview");
                    void onOpenByRelPath(relPath);
                  },
                }}
              />
            ) : null}
          </Suspense>
        </div>
      ) : effectiveRightPanel === "connectors" ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between border-b border-[var(--tone-border)] pb-2.5">
            <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {isZh ? "外部企业知识库连接器" : "External Enterprise KB Connectors"}
            </span>
            <ToneButton variant="ghost" size="xs" onClick={() => onSetRightPanel("preview")}>
              <ArrowLeft
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "返回文件预览" : "Back to Preview"}
            </ToneButton>
          </div>
          <Suspense
            fallback={
              <div className="py-6">
                <ToneSkeleton variant="text" lines={4} />
              </div>
            }
          >
            {connectorsPanelSlot ? (
              <SpaceRightPanelSlotBody
                slot={connectorsPanelSlot}
                payload={{
                  space,
                  preview,
                  isZh,
                  onNavigateUri,
                  onCountChange: onSourcesCountChange,
                }}
              />
            ) : null}
          </Suspense>
        </div>
      ) : (
        <div className="space-y-4">
          {activeRelPath && (
            <DocGovernanceHeader
              key={`${space.slug}:${activeRelPath}:${govRefreshTick}`}
              spaceSlug={space.slug}
              relPath={activeRelPath}
              isZh={isZh}
              onOpenAcl={
                isPersonal
                  ? undefined
                  : (kind, targetPath) => setAclTarget({ kind, path: targetPath })
              }
              onOpenVersions={onOpenVersions}
            />
          )}
          {!preview &&
          !loadingPreview &&
          onSelectFolder &&
          onUploadToFolder &&
          onCreateHandbookInFolder &&
          onCreateStorefront ? (
            <Suspense
              fallback={
                <div className="space-y-3 py-4">
                  <ToneSkeleton className="h-7 w-2/5" />
                  <ToneSkeleton variant="text" lines={5} />
                </div>
              }
            >
              <LazyFolderStorefrontView
                spaceSlug={space.slug}
                spaceName={space.name}
                folderPath={activeFolderPath}
                refreshTick={storefrontTick}
                onOpenFolder={onSelectFolder}
                onOpenFile={(relPath, opts) => void onOpenByRelPath(relPath, opts)}
                onUploadToFolder={onUploadToFolder}
                onCreateHandbook={onCreateHandbookInFolder}
                onCreateStorefront={onCreateStorefront}
                onFolderMetaUpdated={onFolderMetaUpdated}
                onWashFile={onWashFile}
                onOpenProposals={isPersonal ? undefined : onOpenProposals}
                onProposalsCreated={isPersonal ? undefined : onProposalsCreated}
                onNavigateUri={onNavigateUri}
              />
            </Suspense>
          ) : (
            <SpacesFilePreview
              spaceSlug={space.slug}
              preview={preview}
              loading={loadingPreview}
              draftContent={draftContent}
              saving={saving}
              autoEditPath={autoEditPath}
              conflictState={conflictState}
              onAcceptServerConflict={onAcceptServerConflict}
              onOverwriteLocalConflict={onOverwriteLocalConflict}
              onSaveMergedConflict={onSaveMergedConflict}
              onSaveConflictAsSuggestion={onSaveConflictAsSuggestion}
              onDismissConflict={onDismissConflict}
              onChangeDraft={onChangeDraft}
              onSaveTextFile={onSaveTextFile}
              onLoadSheetPage={(entry, sheet, offset) => onLoadSheetPage(entry, sheet, offset)}
              onOpenCollab={(uri, title) =>
                shellPluginRegistry.openResourceDrawer({
                  spaceSlug: space.slug,
                  uri,
                  title,
                  currentUserId,
                  onNavigateUri,
                  onOpenUri: (targetUri) => {
                    const relPath = parseSpaceCollabFileUri(space.slug, targetUri);
                    if (relPath !== null) {
                      shellPluginRegistry.closeResourceDrawer();
                      onSetRightPanel("preview");
                      void onOpenByRelPath(relPath);
                    } else if (onNavigateUri) {
                      shellPluginRegistry.closeResourceDrawer();
                      onNavigateUri(targetUri);
                    }
                  },
                })
              }
              onOpenRenameMove={onOpenRenameMove}
              onOpenVersions={onOpenVersions}
              onReindexFile={onReindexFile}
              onAskAiAboutFile={onAskAiAboutFile}
              onWashFile={onWashFile}
              onRevealPath={onRevealPath}
              onOpenGitRepo={() => onSetRightPanel("git")}
              onNavigateUri={onNavigateUri}
            />
          )}
          {activePluginPanel ? (
            <section
              data-shell-slot="space.rightPanel"
              data-slot-id={activePluginPanel.id}
              aria-label={isZh ? "空间扩展面板" : "Space extension panels"}
              className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2">
                <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  {resolveLocalizedSlotTitle(activePluginPanel, isZh)}
                </span>
                {pluginPanels.length > 1 ? (
                  <div
                    role="tablist"
                    aria-label={isZh ? "切换扩展面板" : "Switch extension panels"}
                    className="flex flex-wrap gap-1.5"
                  >
                    {pluginPanels.map((panel, idx) => {
                      const isSelected = idx === safePluginIdx;
                      return (
                        <button
                          key={panel.id}
                          type="button"
                          role="tab"
                          aria-selected={isSelected}
                          onClick={() => setSelectedPluginIdx(idx)}
                          className={
                            isSelected
                              ? "tone-focus inline-flex cursor-pointer items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-accent)] bg-[var(--tone-accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--tone-accent-ink)] transition-colors duration-150"
                              : "tone-focus inline-flex cursor-pointer items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-2 py-0.5 text-xs font-medium text-[var(--tone-ink-secondary)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
                          }
                        >
                          {resolveLocalizedSlotTitle(panel, isZh)}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
              <SpaceRightPanelSlotBody
                slot={activePluginPanel}
                payload={{ space, preview, isZh, onNavigateUri }}
              />
            </section>
          ) : null}
          {!isPersonal && aclTarget && (
            <Suspense fallback={null}>
              <DocAclDialog
                open={true}
                spaceSlug={space.slug}
                targetKind={aclTarget.kind}
                targetPath={aclTarget.path}
                isZh={isZh}
                onClose={() => setAclTarget(null)}
                onSaved={() => setGovRefreshTick((n) => n + 1)}
              />
            </Suspense>
          )}
        </div>
      )}
    </ToneTransitionPanel>
  );
}
