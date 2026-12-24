import { ArrowLeft } from "lucide-react";
import { Suspense, lazy } from "react";

import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import type { KBReindexRequest } from "@/lib/api-kb";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type { FileEntry, SpaceSummary } from "@/types";
import { parseSpaceCollabFileUri, type RightPanelMode } from "./spaces-view-helpers";
import { type ActiveFilePreview, SpacesFilePreview } from "./SpacesFilePreview";

const SpacesGitTab = lazy(() =>
  import("./SpacesGitTab").then((m) => ({ default: m.SpacesGitTab })),
);
const SpacesCloudTab = lazy(() =>
  import("./SpacesCloudTab").then((m) => ({ default: m.SpacesCloudTab })),
);

export interface SpacesRightCanvasProps {
  space: SpaceSummary;
  currentUserId?: string;
  isZh: boolean;
  effectiveRightPanel: RightPanelMode;
  preview: ActiveFilePreview | null;
  loadingPreview: boolean;
  draftContent: string;
  saving: boolean;
  autoEditPath: string | null;
  onSetRightPanel: (panel: RightPanelMode) => void;
  onSourcesCountChange: () => void;
  onChangeDraft: (next: string) => void;
  onSaveTextFile: () => Promise<void>;
  onLoadSheetPage: (entry: FileEntry, sheet?: string, offset?: number) => Promise<void>;
  onOpenByRelPath: (
    rawRelPath: string,
    opts?: { enterEdit?: boolean; skipDirtyCheck?: boolean },
  ) => Promise<void>;
  onOpenRenameMove: (relPath: string) => void;
  onOpenVersions: (relPath: string) => void;
  onReindexFile: (relPath: string, tier?: KBReindexRequest["tier"]) => void;
  onAskAiAboutFile: (relPath: string) => void;
  onRevealPath: (dirPath: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function SpacesRightCanvas({
  space,
  currentUserId,
  isZh,
  effectiveRightPanel,
  preview,
  loadingPreview,
  draftContent,
  saving,
  autoEditPath,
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
  onNavigateUri,
}: SpacesRightCanvasProps) {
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
              {isZh ? "Git 知识库管理" : "Git Knowledge Repositories"}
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
            <SpacesCloudTab
              spaceSlug={space.slug}
              isLocalOnlySpace={space.model_policy === "local_only"}
              onCountChange={onSourcesCountChange}
              onOpenConflictFile={(relPath) => {
                onSetRightPanel("preview");
                void onOpenByRelPath(relPath);
              }}
            />
          </Suspense>
        </div>
      ) : (
        <SpacesFilePreview
          spaceSlug={space.slug}
          preview={preview}
          loading={loadingPreview}
          draftContent={draftContent}
          saving={saving}
          autoEditPath={autoEditPath}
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
          onRevealPath={onRevealPath}
          onOpenGitRepo={() => onSetRightPanel("git")}
          onNavigateUri={onNavigateUri}
        />
      )}
    </ToneTransitionPanel>
  );
}
