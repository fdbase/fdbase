/**
 * Outline drawer, Create/Rename dialogs, Image Lightbox modal, and Version History modal
 * grouped into one presentational overlay host extracted from `PageEditorCanvas`.
 * Never snapshots or destructures `props`.
 */
import { type JSX } from "nsh";
import { activeSpaceId } from "../../lib/store";
import type {
  DocHeadingPosition,
  MarkdownImageDirective,
} from "../workspace/editor/editorHelpers";
import {
  type ImageAlignment,
  ImageLightboxModal,
  type ImageLightboxValue,
  type ImageWidthPreset,
} from "../workspace/editor/ImageLightboxModal";
import {
  type PageVersionDetail,
  PageVersionHistoryModal,
} from "../workspace/editor/PageVersionHistoryModal";
import { PagesNodeDialogs } from "./PagesNodeDialogs";
import { PagesOutlineDrawer } from "./PagesOutlineDrawer";
import type { createPageDocumentDerived } from "./pagesDocumentDerived";

export interface PagesCanvasModalsProps {
  outlineOpen: boolean;
  pageId: string;
  pageTitle: string;
  pageSubtitle: string;
  markdownContent: string;
  derived: ReturnType<typeof createPageDocumentDerived>;
  onCloseOutline: () => void;
  onJumpToHeading: (heading: DocHeadingPosition) => void;
  onOpenEmbed: (uri: string) => void;
  onOpenWikiLink: (link: string) => void;
  onSelectBacklink: (pageId: string) => void;
  createOpen: boolean;
  createName: string;
  createError: string | null;
  creating: boolean;
  parentFolderTitle: string | null;
  onCreateNameChange: (value: string) => void;
  onCreateConfirm: () => void;
  onCreateClose: () => void;
  renameOpen: boolean;
  renameIsFolder: boolean;
  renameName: string;
  renameError: string | null;
  renaming: boolean;
  onRenameNameChange: (value: string) => void;
  onRenameConfirm: () => void;
  onRenameClose: () => void;
  lightboxImage: MarkdownImageDirective | null;
  onApplyImageLightbox: (next: ImageLightboxValue) => void;
  onCloseLightbox: () => void;
  versionHistoryOpen: boolean;
  onRestorePageVersion: (ver: PageVersionDetail) => void | Promise<void>;
  onCloseVersionHistory: () => void;
}

export function PagesCanvasModals(props: PagesCanvasModalsProps): JSX.Element {
  return (
    <>
      <PagesOutlineDrawer
        open={props.outlineOpen}
        pageTitle={props.pageSubtitle}
        headings={props.derived.headings()}
        activeHeadingIndex={props.derived.activeHeadingIndex()}
        fdbEmbeds={props.derived.fdbEmbeds()}
        wikiLinks={props.derived.wikiLinks()}
        backlinks={props.derived.backlinks()}
        onClose={() => props.onCloseOutline()}
        onJumpToHeading={(h) => props.onJumpToHeading(h)}
        onOpenEmbed={(uri) => props.onOpenEmbed(uri)}
        onOpenWikiLink={(link) => props.onOpenWikiLink(link)}
        onSelectBacklink={(pageId) => props.onSelectBacklink(pageId)}
      />

      <PagesNodeDialogs
        createOpen={props.createOpen}
        createName={props.createName}
        createError={props.createError}
        creating={props.creating}
        parentFolderTitle={props.parentFolderTitle}
        onCreateNameChange={(v) => props.onCreateNameChange(v)}
        onCreateConfirm={() => props.onCreateConfirm()}
        onCreateClose={() => props.onCreateClose()}
        renameOpen={props.renameOpen}
        renameIsFolder={props.renameIsFolder}
        renameName={props.renameName}
        renameError={props.renameError}
        renaming={props.renaming}
        onRenameNameChange={(v) => props.onRenameNameChange(v)}
        onRenameConfirm={() => props.onRenameConfirm()}
        onRenameClose={() => props.onRenameClose()}
      />

      <ImageLightboxModal
        open={Boolean(props.lightboxImage)}
        src={props.lightboxImage?.url ?? ""}
        caption={props.lightboxImage?.caption ?? ""}
        align={(props.lightboxImage?.align ?? "center") as ImageAlignment}
        widthPercent={
          (props.lightboxImage?.widthPercent === 50 ||
          props.lightboxImage?.widthPercent === 75 ||
          props.lightboxImage?.widthPercent === 100
            ? props.lightboxImage.widthPercent
            : 100) as ImageWidthPreset
        }
        onApply={(next) => props.onApplyImageLightbox(next)}
        onClose={() => props.onCloseLightbox()}
      />

      <PageVersionHistoryModal
        open={props.versionHistoryOpen}
        spaceId={activeSpaceId()}
        pageId={props.pageId}
        pageTitle={props.pageTitle}
        currentContent={props.markdownContent}
        onRestoreVersion={(ver) => props.onRestorePageVersion(ver)}
        onClose={() => props.onCloseVersionHistory()}
      />
    </>
  );
}
