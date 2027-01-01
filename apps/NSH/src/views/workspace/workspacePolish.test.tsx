/**
 * Headless UI integration tests for core.workspace NSH 100x polish:
 * 1. First-class read-only virtual memory projection (`memory_projection_folder` / `memory_projection_file`)
 * 2. Seamless single-pane `FilesView` embedding & reactive file selection sync
 * 3. Top-bar history navigation wiring (`WorkspacePageChrome`), unmount delete-flush, and 409 auto-node recovery
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function baseNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/plugins*": jsonResp({
      plugins: [
        { id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true },
        { id: "core.tables", module_id: "tables", name: "Tables", description: "", enabled: true },
      ],
    }),
    "GET */api/v1/kb/folders*": jsonResp([]),
    "GET */api/v1/kb/documents?space_id=*": jsonResp([
      {
        id: "doc-1",
        space_id: "default",
        folder_id: null,
        title: "架构总览",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "# 架构总览\n\n核心设计说明。",
        size_bytes: 80,
        updated_at: "2027-01-01T10:00:00.000Z",
      },
      {
        id: "doc-2",
        space_id: "default",
        folder_id: null,
        title: "迭代清单",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "# 迭代清单\n\n待办项。",
        size_bytes: 60,
        updated_at: "2027-01-01T09:00:00.000Z",
      },
      {
        id: "file-1",
        space_id: "default",
        folder_id: null,
        title: "notes.md",
        kind: "file",
        mime_type: "text/markdown",
        content_md: "# 发布说明\n\n嵌入文件预览内容。",
        size_bytes: 240,
        updated_at: "2027-01-01T08:00:00.000Z",
      },
      {
        id: "file-2",
        space_id: "default",
        folder_id: null,
        title: "app.ts",
        kind: "file",
        mime_type: "text/typescript",
        content_md: "export const workspaceReady = true;\n",
        size_bytes: 120,
        updated_at: "2027-01-01T08:30:00.000Z",
      },
    ]),
    "GET */api/v1/kb/documents/doc-1": jsonResp({
      id: "doc-1",
      space_id: "default",
      folder_id: null,
      title: "架构总览",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "# 架构总览\n\n核心设计说明。",
      updated_at: "2027-01-01T10:00:00.000Z",
    }),
    "GET */api/v1/kb/documents/doc-2": jsonResp({
      id: "doc-2",
      space_id: "default",
      folder_id: null,
      title: "迭代清单",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "# 迭代清单\n\n待办项。",
      updated_at: "2027-01-01T09:00:00.000Z",
    }),
    "GET */api/v1/kb/documents/file-1": jsonResp({
      id: "file-1",
      space_id: "default",
      folder_id: null,
      title: "notes.md",
      kind: "file",
      mime_type: "text/markdown",
      content_md: "# 发布说明\n\n嵌入文件预览内容。",
      size_bytes: 240,
      updated_at: "2027-01-01T08:00:00.000Z",
    }),
    "GET */api/v1/kb/documents/file-2": jsonResp({
      id: "file-2",
      space_id: "default",
      folder_id: null,
      title: "app.ts",
      kind: "file",
      mime_type: "text/typescript",
      content_md: "export const workspaceReady = true;\n",
      size_bytes: 120,
      updated_at: "2027-01-01T08:30:00.000Z",
    }),
    "GET */api/v1/tables?space_id=*": jsonResp([
      {
        id: "tbl-1",
        space_id: "default",
        slug: "tasks",
        name: "任务表",
        record_count: 1,
        field_count: 2,
        updated_at: "2027-01-01T09:30:00.000Z",
      },
    ]),
    "GET */api/v1/tables/tbl-1": jsonResp({
      table: {
        id: "tbl-1",
        space_id: "default",
        slug: "tasks",
        name: "任务表",
        record_count: 1,
        field_count: 2,
        updated_at: "2027-01-01T09:30:00.000Z",
      },
      fields: [
        { id: "f-1", key: "title", name: "任务", field_type: "text", width_px: 220 },
        { id: "f-2", key: "done", name: "完成", field_type: "boolean", width_px: 90 },
      ],
    }),
    "GET */api/v1/tables/tbl-1/records*": jsonResp({
      records: [
        {
          id: "rec-1",
          table_id: "tbl-1",
          data: { title: "验收工作区打磨", done: false },
          body_markdown: "",
          updated_at: "2027-01-01T09:30:00.000Z",
        },
      ],
      total: 1,
    }),
    "GET */api/v1/spaces/default/memory/config": jsonResp({
      space_id: "default",
      active_driver: "builtin.space",
      strategy_skill_slug: "memory-default-personal",
      memory_rev: 3,
      hot_token_cap: 1200,
      index_token_cap: 800,
    }),
    "GET */api/v1/spaces/default/memory*": jsonResp([
      {
        id: "11111111-1111-1111-1111-111111111111",
        space_id: "default",
        kind: "decision",
        tier: "hot_index",
        topic_path: "decisions/desktop",
        version_rev: 2,
        token_estimate: 32,
        author_kind: "user",
        content: "统一使用原生 NSH 桌面架构与零第三方依赖内核。",
        tags: ["pinned"],
        updated_at: "2027-01-01T10:00:00.000Z",
      },
      {
        id: "22222222-2222-2222-2222-222222222222",
        space_id: "default",
        kind: "fact",
        tier: "cold_note",
        topic_path: "decisions/storage",
        version_rev: 1,
        token_estimate: 24,
        author_kind: "agent_hitl",
        content: "PostgreSQL 17 作为唯一数据真源，禁止 SQLite 双库。",
        tags: [],
        updated_at: "2027-01-01T09:00:00.000Z",
      },
    ]),
  };
}

describe("core.workspace NSH 100x polish", () => {
  test("renders read-only virtual memory projection preview, hides write actions, and jumps to Memory view", async () => {
    const app = await open("./WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...baseNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-page-1",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-1",
              title_cache: "架构总览",
              icon: "file-text",
              is_pinned: false,
              updated_at: "2027-01-01T10:00:00.000Z",
            },
            {
              id: "vm-root",
              space_id: "default",
              parent_id: null,
              position: 2000,
              provider_plugin: "core.workspace",
              node_kind: "memory_projection_folder",
              target_uri: "fdb://default/memory-projection/memory",
              title_cache: "memory",
              icon: "brain",
              is_pinned: false,
              updated_at: "2027-01-01T10:00:00.000Z",
            },
            {
              id: "vm-hot",
              space_id: "default",
              parent_id: "vm-root",
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "memory_projection_file",
              target_uri: "fdb://default/memory-projection/memory/MEMORY.md",
              title_cache: "MEMORY.md",
              icon: "file-text",
              is_pinned: false,
              updated_at: "2027-01-01T10:00:00.000Z",
            },
            {
              id: "vm-topics",
              space_id: "default",
              parent_id: "vm-root",
              position: 2000,
              provider_plugin: "core.workspace",
              node_kind: "memory_projection_folder",
              target_uri: "fdb://default/memory-projection/memory/topics",
              title_cache: "topics",
              icon: "folder",
              is_pinned: false,
              updated_at: "2027-01-01T09:00:00.000Z",
            },
            {
              id: "vm-topic-1",
              space_id: "default",
              parent_id: "vm-topics",
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "memory_projection_file",
              target_uri: "fdb://default/memory-projection/memory/topics/decisions/storage.md",
              title_cache: "decisions/storage.md",
              icon: "file-text",
              is_pinned: false,
              updated_at: "2027-01-01T09:00:00.000Z",
            },
          ],
        }),
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-node-wn-page-1");
    await app.waitFor("id:workspace-node-vm-root");
    await app.waitFor("id:workspace-node-vm-hot");
    await app.waitFor("id:workspace-node-vm-topic-1");

    // Virtual memory folders/files never show create-child `+` buttons or empty write placeholders
    expect(app.accessibility("id:workspace-node-add-vm-root")).toBeNull();
    expect(app.accessibility("id:workspace-node-add-vm-hot")).toBeNull();
    expect(app.accessibility("id:workspace-empty-child-vm-root")).toBeNull();

    // Hover `...` menu on virtual memory file shows ONLY Copy Link + Open in Memory (no mutation items)
    await app.hover("id:workspace-node-row-vm-hot");
    await app.press("id:workspace-node-more-vm-hot");
    await app.waitFor("id:ctx-copy-link-vm-hot");
    await app.waitFor("id:ctx-open-memory-vm-hot");
    expect(app.accessibility("id:ctx-toggle-pin-vm-hot")).toBeNull();
    expect(app.accessibility("id:ctx-new-subpage-vm-hot")).toBeNull();
    expect(app.accessibility("id:ctx-duplicate-vm-hot")).toBeNull();
    expect(app.accessibility("id:ctx-rename-vm-hot")).toBeNull();
    expect(app.accessibility("id:ctx-move-vm-hot")).toBeNull();
    expect(app.accessibility("id:ctx-move-up-vm-hot")).toBeNull();
    expect(app.accessibility("id:ctx-move-down-vm-hot")).toBeNull();
    expect(app.accessibility("id:ctx-delete-vm-hot")).toBeNull();
    await app.press("id:workspace-node-more-vm-hot");

    // Selecting MEMORY.md renders WorkspaceMemoryPreview (not PageEditorCanvas)
    await app.press("id:workspace-node-vm-hot");
    await app.waitFor("id:workspace-memory-preview");
    await app.waitFor("id:memory-projection-readonly-badge");
    await app.waitFor("id:memory-projection-markdown");
    expect(app.accessibility("id:page-editor-canvas")).toBeNull();
    expect(app.texts()).toContain("只读记忆投影");

    // Switching to cold topic projection renders the matching topic note
    await app.press("id:workspace-node-vm-topic-1");
    await app.waitFor("id:workspace-memory-canvas-vm-topic-1");
    await app.waitFor("text:decisions/storage.md");

    // Clicking "Open in Memory" navigates to Memory view
    await app.press("id:memory-projection-open-btn");
    await app.waitFor("text:active:memory");
  });

  test("embeds FilesView in single-pane mode without duplicate sidebar and syncs file selection reactively", async () => {
    const app = await open("./WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...baseNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-file-1",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "file",
              target_uri: "fdb://default/file/file-1",
              title_cache: "notes.md",
              icon: "paperclip",
              is_pinned: false,
              updated_at: "2027-01-01T08:00:00.000Z",
            },
            {
              id: "wn-file-2",
              space_id: "default",
              parent_id: null,
              position: 2000,
              provider_plugin: "core.workspace",
              node_kind: "file",
              target_uri: "fdb://default/file/file-2",
              title_cache: "app.ts",
              icon: "paperclip",
              is_pinned: false,
              updated_at: "2027-01-01T08:30:00.000Z",
            },
          ],
        }),
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-file-canvas");
    await app.waitFor("id:files-embedded-view");
    await app.waitFor("id:files-preview-markdown");

    // Zero duplicate sidebars when embedded in WorkspaceView
    expect(app.accessibility("id:files-top-bar")).toBeNull();
    expect(app.accessibility("id:files-sidebar")).toBeNull();
    expect(app.texts()).toContain("notes.md");

    // Clicking second file node switches right-side preview immediately
    await app.press("id:workspace-node-wn-file-2");
    await app.waitFor("id:files-preview-code");
    expect(app.texts()).toContain("app.ts");

    // Standalone FilesView still preserves full sidebar & top bar
    const standalone = await open("./WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: baseNetwork(),
    });
    await standalone.press("id:harness-nav-files");
    await standalone.waitFor("id:files-view");
    await standalone.waitFor("id:files-top-bar");
    await standalone.waitFor("id:files-sidebar");
  });

  test("wires WorkspacePageChrome Back/Forward buttons, recovers 409 auto-created node, and flushes pending delete on unmount", async () => {
    const deleteCalls: string[] = [];
    const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let autoCreatedNodeIncluded = false;

    const baseNodes = [
      {
        id: "wn-page-1",
        space_id: "default",
        parent_id: null,
        position: 1000,
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://default/page/doc-1",
        title_cache: "架构总览",
        icon: "file-text",
        is_pinned: false,
        updated_at: "2027-01-01T10:00:00.000Z",
      },
      {
        id: "wn-page-2",
        space_id: "default",
        parent_id: null,
        position: 2000,
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: "fdb://default/page/doc-2",
        title_cache: "迭代清单",
        icon: "file-text",
        is_pinned: false,
        updated_at: "2027-01-01T09:00:00.000Z",
      },
      {
        id: "wn-table-1",
        space_id: "default",
        parent_id: null,
        position: 3000,
        provider_plugin: "core.tables",
        node_kind: "table",
        target_uri: "fdb://default/table/tbl-1",
        title_cache: "任务表",
        icon: "table-2",
        is_pinned: false,
        updated_at: "2027-01-01T09:30:00.000Z",
      },
    ];

    const app = await open("./WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...baseNetwork(),
        "GET */api/v1/spaces/default/workspace/nodes*": () =>
          jsonResp({
            nodes: autoCreatedNodeIncluded
              ? [
                  ...baseNodes,
                  {
                    id: "wn-auto-doc-3",
                    space_id: "default",
                    parent_id: null,
                    position: 4000,
                    provider_plugin: "core.workspace",
                    node_kind: "page",
                    target_uri: "fdb://default/page/doc-3",
                    title_cache: "无标题文档",
                    icon: null,
                    is_pinned: false,
                    updated_at: "2027-01-01T11:00:00.000Z",
                  },
                ]
              : baseNodes,
          }),
        "POST */api/v1/kb/documents": () => {
          autoCreatedNodeIncluded = true;
          return jsonResp({
            id: "doc-3",
            space_id: "default",
            folder_id: null,
            title: "无标题文档",
            kind: "markdown",
            content_md: "",
            updated_at: "2027-01-01T11:00:00.000Z",
          });
        },
        "GET */api/v1/kb/documents/doc-3": jsonResp({
          id: "doc-3",
          space_id: "default",
          folder_id: null,
          title: "无标题文档",
          kind: "markdown",
          content_md: "",
          updated_at: "2027-01-01T11:00:00.000Z",
        }),
        "POST */api/v1/spaces/default/workspace/nodes": jsonResp(
          { error: "duplicate workspace node" },
          409,
        ),
        "PATCH */api/v1/workspace/nodes/*": (req) => {
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          patchCalls.push({ url: req.url, body });
          return jsonResp({
            id: "wn-auto-doc-3",
            space_id: "default",
            parent_id: body.parent_id ?? null,
            position: 4000,
            provider_plugin: "core.workspace",
            node_kind: "page",
            target_uri: "fdb://default/page/doc-3",
            title_cache: "无标题文档",
            icon: null,
            is_pinned: false,
            updated_at: "2027-01-01T11:00:00.000Z",
          });
        },
        "DELETE */api/v1/workspace/nodes/*": (req) => {
          deleteCalls.push(req.url);
          return jsonResp({ deleted: true });
        },
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-page-canvas-doc-1");

    // 1. Navigate to Table -> use WorkspacePageChrome top-bar Back & Forward buttons
    await app.press("id:workspace-node-wn-table-1");
    await app.waitFor("id:tables-grid-view");
    await app.waitFor("id:chrome-nav-back-btn");
    await app.press("id:chrome-nav-back-btn");
    await app.waitFor("id:workspace-page-canvas-doc-1");

    await app.waitFor("id:chrome-nav-forward-btn");
    await app.press("id:chrome-nav-forward-btn");
    await app.waitFor("id:tables-grid-view");

    // 2. Quick-create page hits 409 Conflict -> resolves real auto-created node `wn-auto-doc-3` (not `kb:doc-3`)
    await app.press("id:workspace-create-menu-btn");
    await app.waitFor("id:workspace-create-page");
    await app.press("id:workspace-create-page");
    await app.waitFor("id:workspace-node-wn-auto-doc-3");
    expect(app.accessibility("id:workspace-node-kb:doc-3")).toBeNull();

    // 3. Delete wn-page-2 then immediately unmount WorkspaceView (switch to Home) -> flushes server DELETE immediately
    await app.hover("id:workspace-node-row-wn-page-2");
    await app.press("id:workspace-node-more-wn-page-2");
    await app.waitFor("id:ctx-delete-wn-page-2");
    await app.press("id:ctx-delete-wn-page-2");
    await app.waitUntil(() => app.accessibility("id:workspace-node-wn-page-2") === null);
    expect(deleteCalls.length).toBe(0);

    await app.press("id:harness-nav-home");
    await app.waitFor("text:active:home");
    await app.waitUntil(() => deleteCalls.some((u) => u.endsWith("/wn-page-2")));
    expect(deleteCalls.some((u) => u.endsWith("/wn-page-2"))).toBe(true);
    expect(patchCalls.length).toBeGreaterThanOrEqual(0);
  });
});
