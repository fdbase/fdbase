/**
 * Unit tests for Wave 2 Slice 2 `PagesView` modules (`pagesChromeMeta`, `pagesEmbedHydration`).
 */
import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";
import { createPageChromeMeta } from "./pagesChromeMeta";
import { buildEmbedFileData, buildEmbedTableData } from "./pagesEmbedHydration";

describe("PagesView Slice 2 extracted modules", () => {
  test("createPageChromeMeta prefers external nodeMeta over local fallback and forwards patches", () => {
    const externalMeta = signal<{ icon?: string | null; isPinned?: boolean } | null>({
      icon: "rocket",
      isPinned: true,
    });
    const patches: unknown[] = [];
    const chrome = createPageChromeMeta({
      getNodeMeta: () => externalMeta(),
      getSelectedPageId: () => "doc-1",
      getOnUpdateNodeMeta: () => (patch) => patches.push(patch),
    });

    expect(chrome.effectiveIcon()).toBe("rocket");
    expect(chrome.effectiveIsPinned()).toBe(true);

    chrome.handleChangePageWidth("wide");
    chrome.handleChangeFontSize("large");
    expect(chrome.pageWidth()).toBe("wide");
    expect(chrome.fontSize()).toBe("large");

    chrome.updatePageChromeMeta({ icon: "star", is_pinned: false });
    expect(patches).toEqual([{ icon: "star", is_pinned: false }]);

    // When external meta is absent, local fallback reflects the update.
    externalMeta.set(null);
    expect(chrome.effectiveIcon()).toBe("star");
    expect(chrome.effectiveIsPinned()).toBe(false);
  });

  test("buildEmbedTableData maps schema columns, views, checkbox state, and formatted cell values", () => {
    const schema = {
      name: "Roadmap",
      fields: [
        { key: "title", name: "Title", type: "text" },
        { key: "done", name: "Done", type: "boolean" },
        { key: "owner", name: "Owner", type: "text" },
        { key: "due", name: "Due", type: "date" },
      ],
      views: [{ id: "v-board", name: "Board", viewMode: "kanban" }],
    } as Parameters<typeof buildEmbedTableData>[0];
    const records = {
      records: [
        {
          id: "r-1",
          cells: {
            title: "Ship Wave 2",
            done: true,
            owner: { display_name: "Alice" },
            due: "2026-06-01 | remind:1d",
          },
        },
      ],
    } as unknown as Parameters<typeof buildEmbedTableData>[1];

    const data = buildEmbedTableData(schema, records, undefined);
    expect(data.title).toBe("Roadmap");
    expect(data.activeViewId).toBe("v-board");
    expect(data.columns.map((c) => c.fieldType)).toEqual(["checkbox", "text", "date"]);
    expect(data.rows[0].title).toBe("Ship Wave 2");
    expect(data.rows[0].checked).toBe(true);
    expect(data.rows[0].cells.owner).toBe("Alice");
    expect(data.rows[0].cells.due).toBe("2026-06-01");
  });

  test("buildEmbedFileData trims markdown excerpt to 280 chars", () => {
    const node = {
      id: "file-9",
      title: "spec.md",
      mime_type: "text/markdown",
      size_bytes: 512,
      content_markdown: "   " + "a".repeat(320),
      updated_at: "2026-05-01T00:00:00Z",
    } as Parameters<typeof buildEmbedFileData>[0];

    const file = buildEmbedFileData(node);
    expect(file.name).toBe("spec.md");
    expect(file.previewText?.length).toBe(280);
    expect(file.previewUrl).toContain("file-9");
  });
});
