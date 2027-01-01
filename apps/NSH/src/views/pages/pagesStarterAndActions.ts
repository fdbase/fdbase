/**
 * EmptyPageStarter actions (W4), ImageLightbox apply (W17), VersionHistory restore (W18),
 * SelectionBubbleBar Ask AI transforms (W27), pasted-file uploads, duplicate & Markdown export
 * extracted from `PageEditorCanvas`. Props callbacks are read lazily via getters.
 */
import { Clipboard } from "nsh";
import { insertContentAt, type RichEditorPastedFiles, type RichEditorSession, type RichRange } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import { DEFAULT_WORKSPACE_PAGE_TEMPLATES } from "../../lib/workspaceCreateApi";
import type { KbNode } from "../../lib/types";
import { animateLayout } from "../../ui";
import { chromeCopy } from "../workspace/chrome/chromeI18n";
import {
  buildPastedFileMarkdown, formatImageDirective, getSessionMarkdown,
  getStarterTemplateMarkdown, isImageMime, type MarkdownImageDirective, parseLocalFileUri,
} from "../workspace/editor/editorHelpers";
import { editorCopy, formatEditorText } from "../workspace/editor/editorI18n";
import type { PageTemplateDef, StarterTemplateId } from "../workspace/editor/EmptyPageStarter";
import type { ImageLightboxValue } from "../workspace/editor/ImageLightboxModal";
import type { PageVersionDetail } from "../workspace/editor/PageVersionHistoryModal";
import type { SelectionAiAction } from "../workspace/editor/SelectionBubbleBar";

/** Deterministic local text transform for W27 SelectionBubbleBar Ask AI (no ghost server route). */
export function runLocalSelectionAiTransform(action: SelectionAiAction, text: string): string {
  const cleaned = text.trim();
  if (action === "extract_tasks") {
    const lines = cleaned
      .split(/[。\n；;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return lines.map((s) => `- [ ] ${s}`).join("\n");
  }
  if (action === "shorten") {
    return cleaned.length > 60 ? `${cleaned.slice(0, 56)}…` : cleaned;
  }
  return cleaned;
}

export interface PageStarterAndActionsOptions {
  editorSession: RichEditorSession;
  getSelectedPage: () => KbNode | null;
  getSelectedFolderId: () => string | null;
  getPageTitle: () => string;
  setPageTitle: (next: string) => void;
  getLightboxImage: () => MarkdownImageDirective | null;
  setLightboxImage: (next: MarkdownImageDirective | null) => void;
  getSelectedRange: () => RichRange | null;
  appendNode: (created: KbNode) => void;
  selectPageById: (pageId: string, opts?: { notifyParent?: boolean }) => void;
  syncLiveTitleToWorkspace: (nextTitle: string) => void;
  refreshDocMirrors: () => void;
  syncActiveBlockHandle: (preferredPos?: number | null) => void;
  scheduleAutoSave: () => void;
  saveCurrentPageSilent: () => Promise<void>;
  runBubbleCommand: (fn: () => void) => void;
  focusEditor: () => void;
  getOnConvertToTable: () => (() => void | Promise<void>) | undefined;
  getOnConvertPageToTable: () => ((pageId: string) => void | Promise<void>) | undefined;
  getOnUploadFile: () => (() => void | Promise<void>) | undefined;
  getOnOpenEmbedUri: () => ((uri: string) => void) | undefined;
  getOnDuplicatePage: () => (() => void) | undefined;
}

export function createPageStarterAndActions(opts: PageStarterAndActionsOptions) {
  // W4: EmptyPageStarter handlers
  const handleStarterConvertToTable = async () => {
    const current = opts.getSelectedPage();
    if (!current) return;
    const onConvert = opts.getOnConvertToTable();
    if (onConvert) {
      await onConvert();
      return;
    }
    const onConvertPage = opts.getOnConvertPageToTable();
    if (onConvertPage) {
      await onConvertPage(current.id);
      return;
    }
    try {
      const created = await apiClient.createTable(activeSpaceId(), {
        name: opts.getPageTitle().trim() || current.title || editorCopy().untitledDoc,
      });
      pushToast({ title: created.name, severity: "success", timeout: 2200 });
      opts.getOnOpenEmbedUri()?.(`fdb://${activeSpaceId()}/table/${created.id}`);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.createFailed"),
        severity: "danger",
      });
    }
  };

  const handleStarterUploadFile = async () => {
    const onUpload = opts.getOnUploadFile();
    if (onUpload) {
      await onUpload();
      return;
    }
    try {
      const picked = await FileDialog.openFile();
      if (!picked) return;
      const filename = picked.split("/").pop() ?? "file";
      const uploaded = await apiClient.uploadKbLocalFile(
        activeSpaceId(),
        picked,
        opts.getSelectedFolderId(),
        { filename },
      );
      const url = apiClient.getKbDownloadUrl(uploaded.id);
      opts.editorSession.setContent(
        buildPastedFileMarkdown(filename, url, uploaded.mime_type),
        "markdown",
      );
      opts.refreshDocMirrors();
      opts.scheduleAutoSave();
      pushToast({
        title: formatEditorText(editorCopy().pasteUploaded, { name: filename }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : editorCopy().pasteFailed,
        severity: "danger",
      });
    }
  };

  const handleApplyStarterTemplate = (tpl: PageTemplateDef | StarterTemplateId) => {
    const isZh = editorCopy().untitledDoc === "未命名文档";
    const resolved =
      typeof tpl === "string"
        ? (() => {
            if (tpl === "decision") {
              const dec = DEFAULT_WORKSPACE_PAGE_TEMPLATES.find((t) => t.id === "decision-log");
              return {
                suggestedTitle: (isZh ? dec?.suggested_title_zh : dec?.suggested_title_en) || "决策记录",
                markdown: dec?.content_markdown ?? "",
              };
            }
            const generated = getStarterTemplateMarkdown(tpl, isZh);
            return { suggestedTitle: generated.title, markdown: generated.content };
          })()
        : { suggestedTitle: tpl.suggestedTitle, markdown: tpl.markdown };
    const currentTitle = opts.getPageTitle().trim();
    if (
      !currentTitle ||
      currentTitle === editorCopy().untitledDoc ||
      currentTitle === t("pages.untitled")
    ) {
      opts.setPageTitle(resolved.suggestedTitle);
      opts.syncLiveTitleToWorkspace(resolved.suggestedTitle);
    }
    opts.editorSession.setContent(resolved.markdown, "markdown");
    opts.refreshDocMirrors();
    opts.syncActiveBlockHandle(null);
    opts.scheduleAutoSave();
    opts.focusEditor();
  };

  // W17: Apply image lightbox alignment / width / caption back to Markdown
  const handleApplyImageLightbox = (next: ImageLightboxValue) => {
    const target = opts.getLightboxImage();
    if (!target) return;
    const currentMd = getSessionMarkdown(opts.editorSession);
    const replacement = formatImageDirective({
      url: next.url,
      caption: next.caption,
      widthPercent: next.widthPercent,
      align: next.align,
    });
    if (currentMd.includes(target.raw)) {
      opts.editorSession.setContent(currentMd.replace(target.raw, replacement), "markdown");
      opts.refreshDocMirrors();
      opts.scheduleAutoSave();
    }
    opts.setLightboxImage(null);
  };

  // W18: Restore document version from PageVersionHistoryModal (strictly via apiClient; never overwrite on error)
  const handleRestorePageVersion = async (ver: PageVersionDetail) => {
    const current = opts.getSelectedPage();
    if (!current) return;
    try {
      await apiClient.restorePageVersion(activeSpaceId(), current.id, ver.id);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : editorCopy().versionHistoryError,
        severity: "danger",
        timeout: 3000,
      });
      return;
    }
    const nextTitle = ver.title?.trim() || opts.getPageTitle();
    opts.setPageTitle(nextTitle);
    opts.syncLiveTitleToWorkspace(nextTitle);
    opts.editorSession.setContent(ver.content_md, "markdown");
    opts.refreshDocMirrors();
    await opts.saveCurrentPageSilent();
    pushToast({
      title: `${editorCopy().versionHistoryRestore} (v${ver.version_num})`,
      severity: "success",
      timeout: 2400,
    });
  };

  // W27: SelectionBubbleBar Ask AI deterministic local text transform (no ghost server route)
  const handleSelectionAskAi = async function* (
    action: SelectionAiAction,
    text: string,
  ): AsyncIterable<string> {
    yield runLocalSelectionAiTransform(action, text);
  };

  const handleAiReplaceSelection = (nextText: string) => {
    const range = opts.getSelectedRange();
    if (!range) return;
    opts.runBubbleCommand(() => {
      opts.editorSession.run(insertContentAt(range, nextText));
    });
  };

  const handleAiInsertBelowSelection = (nextText: string) => {
    const range = opts.getSelectedRange();
    const insertPos = range ? range.to : Math.max(1, opts.editorSession.selection.anchor ?? 1);
    opts.runBubbleCommand(() => {
      opts.editorSession.run(
        insertContentAt(
          { from: insertPos, to: insertPos },
          [{ type: "paragraph", content: [{ type: "text", text: nextText }] }],
        ),
      );
    });
  };

  const handlePasteFiles = async (paste: RichEditorPastedFiles) => {
    if (paste.tooLarge.length > 0) {
      const names = paste.tooLarge.map((f) => f.name).join(", ");
      pushToast({
        title: formatEditorText(editorCopy().pasteTooLarge, { names }),
        severity: "warning",
      });
    }

    const spaceId = activeSpaceId();
    const folderId = opts.getSelectedFolderId();

    const insertUploadedNode = (name: string, uploadedId: string, mime?: string | null) => {
      const url = apiClient.getKbDownloadUrl(uploadedId);
      if (isImageMime(mime, name)) {
        opts.editorSession.insertContent({
          type: "image",
          attrs: { src: url, alt: name },
        });
      } else {
        opts.editorSession.insertContent(buildPastedFileMarkdown(name, url, mime), "markdown");
      }
      opts.refreshDocMirrors();
      opts.scheduleAutoSave();
      pushToast({
        title: formatEditorText(editorCopy().pasteUploaded, { name }),
        severity: "success",
      });
    };

    if (paste.files.length > 0) {
      for (const file of paste.files) {
        try {
          const blobPart = new Uint8Array(file.data);
          const uploadObj = new File([blobPart], file.name, {
            type: file.mime || "application/octet-stream",
          });
          const uploaded = await apiClient.uploadKbFile(spaceId, uploadObj, folderId);
          insertUploadedNode(file.name, uploaded.id, file.mime);
        } catch (err) {
          pushToast({
            title: err instanceof Error ? err.message : editorCopy().pasteFailed,
            severity: "danger",
          });
        }
      }
      return;
    }

    for (const uri of paste.uris) {
      const localPath = parseLocalFileUri(uri);
      if (!localPath) continue;
      const filename = localPath.split("/").pop() ?? "file";
      try {
        const uploaded = await apiClient.uploadKbLocalFile(spaceId, localPath, folderId, {
          filename,
        });
        insertUploadedNode(filename, uploaded.id, uploaded.mime_type);
      } catch (err) {
        pushToast({
          title: err instanceof Error ? err.message : editorCopy().pasteFailed,
          severity: "danger",
        });
      }
    }
  };

  const handleDuplicateCurrentPage = async () => {
    const onDup = opts.getOnDuplicatePage();
    if (onDup) {
      onDup();
      return;
    }
    const current = opts.getSelectedPage();
    if (!current) return;
    const nextTitle = `${opts.getPageTitle().trim() || current.title} (副本)`;
    const nextMd = getSessionMarkdown(opts.editorSession);
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title: nextTitle,
        kind: "page",
        parent_id: current.parent_id ?? current.folder_id ?? null,
        content_markdown: nextMd,
      });
      animateLayout(160);
      opts.appendNode(created);
      opts.selectPageById(created.id, { notifyParent: true });
      pushToast({ title: chromeCopy().duplicate, severity: "success", timeout: 2200 });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : editorCopy().createDocFailed,
        severity: "danger",
      });
    }
  };

  const handleExportCurrentMarkdown = async () => {
    const title = opts.getPageTitle().trim() || opts.getSelectedPage()?.title || editorCopy().untitledDoc;
    const md = `# ${title}\n\n${getSessionMarkdown(opts.editorSession)}`;
    try {
      await Clipboard.writeText(md);
      pushToast({ title: chromeCopy().exportMarkdown, severity: "success", timeout: 2200 });
    } catch {
      pushToast({ title: chromeCopy().copyLinkFailed, severity: "danger" });
    }
  };

  return {
    handleStarterConvertToTable, handleStarterUploadFile, handleApplyStarterTemplate,
    handleApplyImageLightbox, handleRestorePageVersion, handleSelectionAskAi,
    handleAiReplaceSelection, handleAiInsertBelowSelection, handlePasteFiles,
    handleDuplicateCurrentPage, handleExportCurrentMarkdown,
  };
}
