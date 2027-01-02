/**
 * Unit tests for Wave 2 Slice 3 `PagesView` modules (`pagesEditorTheme`, `pagesStarterAndActions`,
 * `pagesOverlays`).
 */
import { describe, expect, test } from "nsh/test";
import { buildPageEditorClasses, buildPageEditorStyles } from "./pagesEditorTheme";
import { createPageRichSession } from "./pagesEditorHelpers";
import { createPageOverlays } from "./pagesOverlays";
import { runLocalSelectionAiTransform } from "./pagesStarterAndActions";

describe("PagesView Slice 3 extracted modules", () => {
  test("buildPageEditorClasses and buildPageEditorStyles adapt to fontSize presets", () => {
    expect(buildPageEditorClasses("small").nodes.paragraph).toContain("text-sm");
    expect(buildPageEditorClasses("default").nodes.paragraph).toContain("text-base");
    expect(buildPageEditorClasses("large").nodes.paragraph).toContain("text-lg");

    const large = buildPageEditorStyles("large", {
      uiFontSize: 14,
      uiFontWeight: 400,
      headingFontWeight: 600,
      codeFontSize: 13,
      monoFamily: "system",
    });
    expect(large.root.fontSize).toBe(17);
    expect(large.root.lineHeight).toBe(30);
    expect(large.nodes["heading[level=1]"].fontWeight).toBe(600);
    expect(large.nodes.codeBlock.fontSize).toBe(13);

    const scaled = buildPageEditorStyles("default", {
      uiFontSize: 18,
      uiFontWeight: 400,
      headingFontWeight: 600,
      codeFontSize: 13,
      monoFamily: "system",
    });
    expect(scaled.root.fontSize).toBe(19);
    expect(scaled.root.lineHeight).toBe(30);
  });

  test("runLocalSelectionAiTransform extracts checklist tasks and shortens long text", () => {
    expect(runLocalSelectionAiTransform("extract_tasks", "整理文档；补齐单测。回归验绿")).toBe(
      "- [ ] 整理文档\n- [ ] 补齐单测\n- [ ] 回归验绿",
    );
    const long = "a".repeat(80);
    const shortened = runLocalSelectionAiTransform("shorten", long);
    expect(shortened.endsWith("…")).toBe(true);
    expect(shortened.length).toBe(57);
  });

  test("createPageOverlays opens and closes slash menu cleanly without leaking state", () => {
    const session = createPageRichSession("Hello world");
    const overlays = createPageOverlays({
      getSession: () => session,
      getAllNodes: () => [],
      getSelectedPageId: () => "doc-1",
      hasSelectedPage: () => true,
      isComposing: () => false,
      isDisposed: () => false,
      isSessionSyncSuppressed: () => false,
      getScrollY: () => 0,
      getViewportHeight: () => 600,
      refreshDocMirrors: () => {},
      syncActiveBlockHandle: () => {},
      scheduleAutoSave: () => {},
      focusEditor: () => {},
    });

    overlays.openSlashAtRange({ from: 1, to: 2 });
    expect(overlays.slashActive()).toBe(true);
    expect(overlays.slashCommands().length > 0).toBe(true);

    overlays.closeSlashMenu();
    expect(overlays.slashActive()).toBe(false);
    overlays.wikiKeyPlugin.dispose();
    session.dispose();
  });
});
