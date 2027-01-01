/**
 * W18 in-page Find/Replace controller and global editor keymap bindings (`mod+s`, `mod+f`,
 * `escape`) extracted from `PageEditorCanvas`.
 */
import { keymap, signal } from "nsh";
import {
  exitSuggestion,
  findNext,
  findPrev,
  replaceAll,
  replaceNext,
  type RichEditorSession,
  setSearchState,
} from "nsh/base";
import { animateLayout } from "../../ui";
import { SLASH_SUGGESTION_KEY } from "./pagesEditorHelpers";

export interface PageFindAndKeymapOptions {
  editorSession: RichEditorSession;
  hasSelectedPage: () => boolean;
  isSlashActive: () => boolean;
  hasWikiTrigger: () => boolean;
  isSearchOpen: () => boolean;
  closeSidebarSearch: () => void;
  closeSlashMenu: () => void;
  dismissWikiPopup: () => void;
  refreshDocMirrors: () => void;
  scheduleAutoSave: () => void;
  saveCurrentPage: () => Promise<void>;
  focusEditor: () => void;
}

export function createPageFindAndKeymap(opts: PageFindAndKeymapOptions) {
  const findBarOpen = signal<boolean>(false);
  const findQueryRaw = signal<string>("");
  const replaceQueryRaw = signal<string>("");
  const replaceRowOpen = signal<boolean>(false);

  const applyEditorSearchQuery = (q: string, rep: string) => {
    try {
      opts.editorSession.run(setSearchState({ search: q, replace: rep, literal: true }));
    } catch {
      // ignore if session disposed
    }
  };

  const closeFindBar = () => {
    findBarOpen.set(false);
    findQueryRaw.set("");
    replaceQueryRaw.set("");
    replaceRowOpen.set(false);
    applyEditorSearchQuery("", "");
    opts.focusEditor();
  };

  const handleFindNext = () => {
    opts.editorSession.run(findNext());
  };

  const handleFindPrev = () => {
    opts.editorSession.run(findPrev());
  };

  const handleReplaceNext = () => {
    opts.editorSession.run(replaceNext());
    opts.refreshDocMirrors();
    opts.scheduleAutoSave();
  };

  const handleReplaceAll = () => {
    opts.editorSession.run(replaceAll());
    opts.refreshDocMirrors();
    opts.scheduleAutoSave();
  };

  keymap.bind("mod+s", () => void opts.saveCurrentPage(), { when: "always" });
  keymap.bind(
    "mod+f",
    () => {
      if (!opts.hasSelectedPage()) return;
      findBarOpen.set(true);
    },
    { when: "always" },
  );
  keymap.bind(
    "escape",
    () => {
      if (findBarOpen()) {
        closeFindBar();
        return;
      }
      if (opts.isSlashActive()) {
        opts.closeSlashMenu();
        opts.editorSession.run(exitSuggestion(SLASH_SUGGESTION_KEY));
        return;
      }
      if (opts.hasWikiTrigger()) {
        opts.dismissWikiPopup();
        return;
      }
      if (opts.isSearchOpen()) {
        animateLayout(180);
        opts.closeSidebarSearch();
      }
    },
    { when: "always" },
  );

  return {
    findBarOpen,
    findQueryRaw,
    replaceQueryRaw,
    replaceRowOpen,
    applyEditorSearchQuery,
    closeFindBar,
    handleFindNext,
    handleFindPrev,
    handleReplaceNext,
    handleReplaceAll,
  };
}
