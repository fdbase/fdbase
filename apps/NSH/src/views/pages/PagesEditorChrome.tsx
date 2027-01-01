/**
 * Notion page chrome + reading column shell (`WorkspacePageChrome` + `PagesEditorHeader` +
 * `PagesFindBar` + body children + `PagesInlineCards`) extracted from `PageEditorCanvas`.
 * Never snapshots or destructures `props`.
 */
import { type InputRef, type JSX, View } from "nsh";
import { t } from "../../lib/i18n";
import type { WorkspacePageTemplate } from "../../lib/workspaceCreateApi";
import {
  type ChromeBreadcrumb,
  WorkspacePageChrome,
} from "../workspace/chrome/WorkspacePageChrome";
import { chromeCopy } from "../workspace/chrome/chromeI18n";
import type { MarkdownImageDirective } from "../workspace/editor/editorHelpers";
import { editorCopy } from "../workspace/editor/editorI18n";
import type { EmbedFileData, EmbedTableData } from "../workspace/editor/EmbedNodeView";
import { PagesEditorHeader } from "./PagesEditorHeader";
import { PagesFindBar } from "./PagesFindBar";
import { PagesInlineCards } from "./PagesInlineCards";
import type { createPageChromeMeta } from "./pagesChromeMeta";
import type { createPageDocumentDerived } from "./pagesDocumentDerived";
import type { createPageFindAndKeymap } from "./pagesKeymapAndFind";
import type { createPageStarterAndActions } from "./pagesStarterAndActions";
import type { PageSaveStatus } from "./pagesTreeCrud";

export interface PagesEditorChromeProps {
  breadcrumbs: ChromeBreadcrumb[];
  chrome: ReturnType<typeof createPageChromeMeta>;
  derived: ReturnType<typeof createPageDocumentDerived>;
  find: ReturnType<typeof createPageFindAndKeymap>;
  actions: ReturnType<typeof createPageStarterAndActions>;
  saveStatus: PageSaveStatus;
  updatedAt: string | null;
  shareUri: string | null;
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onBreadcrumbPress: (id: string) => void;
  onOpenHistory: () => void;
  onOpenOutline: () => void;
  onDelete: () => void;
  onOpenRenameDoc: () => void;
  title: string;
  pageTemplates?: readonly WorkspacePageTemplate[];
  tablesEnabled?: boolean;
  filesEnabled?: boolean;
  onTitleRef: (ref: InputRef | null) => void;
  onTitleCompositionChange: (composing: boolean) => void;
  onTitleChange: (value: string) => void;
  onTitleSubmit: () => void;
  embedTableCache: Record<string, EmbedTableData>;
  embedFileCache: Record<string, EmbedFileData>;
  embedAuthFailed: Record<string, boolean>;
  onOpenEmbedUri?: (uri: string) => void;
  onOpenImage: (image: MarkdownImageDirective) => void;
  children?: JSX.Element | JSX.Element[];
}

export function PagesEditorChrome(props: PagesEditorChromeProps): JSX.Element {
  return (
    <WorkspacePageChrome
      breadcrumbs={props.breadcrumbs}
      breadcrumbsTestID="pages-breadcrumbs"
      outlineBtnTestID="pages-outline-btn"
      deleteBtnTestID="pages-delete-btn"
      contentMaxWidthClass={props.chrome.pageWidth() === "wide" ? "max-w-none" : "max-w-[760px]"}
      headerPaddingClass="px-8"
      headerInsetClass="pl-12 pr-2"
      icon={props.chrome.effectiveIcon()}
      coverUrl={props.chrome.effectiveCoverUrl()}
      coverPosition={props.chrome.effectiveCoverPosition()}
      isPinned={props.chrome.effectiveIsPinned()}
      saveStatus={props.saveStatus}
      updatedAt={props.updatedAt}
      shareUri={props.shareUri}
      pageWidth={props.chrome.pageWidth()}
      onChangePageWidth={(w) => props.chrome.handleChangePageWidth(w)}
      fontSize={props.chrome.fontSize()}
      onChangeFontSize={(s) => props.chrome.handleChangeFontSize(s)}
      onOpenHistory={() => props.onOpenHistory()}
      canNavigateBack={props.canNavigateBack}
      canNavigateForward={props.canNavigateForward}
      onNavigateBack={props.onNavigateBack}
      onNavigateForward={props.onNavigateForward}
      onBreadcrumbPress={(id) => props.onBreadcrumbPress(id)}
      onChangeIcon={(icon) => props.chrome.updatePageChromeMeta({ icon })}
      onChangeCover={(url, pos) =>
        props.chrome.updatePageChromeMeta({
          cover_url: url,
          ...(pos !== undefined ? { cover_position: pos } : {}),
        })
      }
      onTogglePin={() =>
        props.chrome.updatePageChromeMeta({ is_pinned: !props.chrome.effectiveIsPinned() })
      }
      onOpenOutline={() => props.onOpenOutline()}
      onDuplicate={() => void props.actions.handleDuplicateCurrentPage()}
      onDelete={() => props.onDelete()}
      extraMoreActions={[
        {
          id: "find-in-page",
          label: t("pages.search"),
          icon: "search",
          testID: "pages-find-btn",
          onPress: () => props.find.findBarOpen.set(true),
        },
        {
          id: "rename",
          label: editorCopy().renameDocBtn,
          icon: "pencil",
          testID: "pages-rename-doc-btn",
          onPress: () => props.onOpenRenameDoc(),
        },
        {
          id: "export-md",
          label: chromeCopy().exportMarkdown,
          icon: "copy",
          testID: "pages-export-md-btn",
          onPress: () => void props.actions.handleExportCurrentMarkdown(),
        },
      ]}
      headerSlot={
        <PagesEditorHeader
          title={props.title}
          fontSize={props.chrome.fontSize()}
          isEmptyPage={props.derived.isEmptyPage()}
          pageTemplates={props.pageTemplates}
          tablesEnabled={props.tablesEnabled}
          filesEnabled={props.filesEnabled}
          onTitleRef={(ref) => props.onTitleRef(ref)}
          onTitleCompositionChange={(c) => props.onTitleCompositionChange(c)}
          onTitleChange={(v) => props.onTitleChange(v)}
          onTitleSubmit={() => props.onTitleSubmit()}
          onConvertToTable={() => void props.actions.handleStarterConvertToTable()}
          onUploadFile={() => void props.actions.handleStarterUploadFile()}
          onApplyTemplate={(tpl) => props.actions.handleApplyStarterTemplate(tpl)}
        />
      }
    >
      <View
        class={`flex-1 px-8 pb-2 w-full self-center flex-col overflow-hidden ${
          props.chrome.pageWidth() === "wide" ? "max-w-none" : "max-w-[760px]"
        }`}
      >
        <If when={props.find.findBarOpen()}>
          <PagesFindBar
            findQuery={props.find.findQueryRaw()}
            replaceQuery={props.find.replaceQueryRaw()}
            replaceRowOpen={props.find.replaceRowOpen()}
            onFindQueryChange={(v) => props.find.findQueryRaw.set(v)}
            onReplaceQueryChange={(v) => props.find.replaceQueryRaw.set(v)}
            onApplyQuery={(f, r) => props.find.applyEditorSearchQuery(f, r)}
            onFindNext={() => props.find.handleFindNext()}
            onFindPrev={() => props.find.handleFindPrev()}
            onReplaceNext={() => props.find.handleReplaceNext()}
            onReplaceAll={() => props.find.handleReplaceAll()}
            onToggleReplaceRow={() => props.find.replaceRowOpen.update((v) => !v)}
            onClose={() => props.find.closeFindBar()}
          />
        </If>
        {props.children}
        <PagesInlineCards
          embedBlocks={props.derived.parsedEmbedBlocks()}
          mermaidBlocks={props.derived.mermaidBlocks()}
          mathBlocks={props.derived.mathBlocks()}
          imageDirectives={props.derived.imageDirectives()}
          embedTableCache={props.embedTableCache}
          embedFileCache={props.embedFileCache}
          embedAuthFailed={props.embedAuthFailed}
          onOpenEmbedUri={props.onOpenEmbedUri}
          onOpenImage={(img) => props.onOpenImage(img)}
        />
      </View>
    </WorkspacePageChrome>
  );
}
