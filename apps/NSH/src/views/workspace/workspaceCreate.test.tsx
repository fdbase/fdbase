/**
 * Behavioral unit & headless UI tests for unified `core.workspace` creation UX:
 * - `GET /api/v1/spaces/{space_id}/workspace/create-options` contract & graceful 404 fallback
 * - 4-template `EmptyPageStarter` (`meeting-notes`, `project-spec`, `weekly-review`, `decision-log`)
 * - Zero-friction instant table creation from `CreateNodeMenu` & `EmptyPageStarter`
 * - Hover `+` 1-click blank subpage vs row `...` typed sub-creation (disabled on `file` & memory)
 * - Extension plugin backend error surfacing (no fake local node) & `WorkspaceExtensionNodeView` canvas
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { localePreference } from "../../lib/i18n";
import {
  buildDefaultWorkspaceCreateOptions,
  createWorkspaceCreateApi,
  DEFAULT_WORKSPACE_PAGE_TEMPLATES,
  type WorkspaceCreateNodeOption,
  type WorkspaceCreateOptionsResponse,
} from "../../lib/workspaceCreateApi";
import { resolveEmptyPageTemplates } from "./editor/EmptyPageStarter";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

const WHITEBOARD_CREATE_OPTION: WorkspaceCreateNodeOption = {
  provider_plugin: "ext.whiteboard",
  node_kind: "whiteboard",
  group: "extension",
  create_mode: "plugin_resource",
  title_zh: "白板",
  title_en: "Whiteboard",
  description_zh: "自由画布与流程草图",
  description_en: "Infinite canvas and flow diagrams",
  icon: "palette",
  supports_children: true,
};

function baseCreateNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/plugins*": jsonResp({
      plugins: [
        { id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true },
        { id: "core.tables", module_id: "tables", name: "Tables", description: "", enabled: true },
        {
          id: "ext.whiteboard",
          module_id: "whiteboard",
          name: "白板",
          description: "自由画布与流程草图",
          category: "knowledge",
          enabled: true,
        },
      ],
    }),
    "GET */api/v1/kb/folders*": jsonResp([]),
    "GET */api/v1/kb/documents?space_id=*": jsonResp([
      {
        id: "doc-empty",
        space_id: "default",
        folder_id: null,
        title: "无标题文档",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "",
        updated_at: "2027-01-01T10:00:00.000Z",
      },
      {
        id: "doc-titled",
        space_id: "default",
        folder_id: null,
        title: "季度计划",
        kind: "markdown",
        mime_type: "text/markdown",
        content_md: "",
        updated_at: "2027-01-01T09:50:00.000Z",
      },
      {
        id: "file-1",
        space_id: "default",
        folder_id: null,
        title: "spec.md",
        kind: "file",
        mime_type: "text/markdown",
        content_md: "# Spec",
        updated_at: "2027-01-01T09:00:00.000Z",
      },
    ]),
    "GET */api/v1/kb/documents/doc-empty": jsonResp({
      id: "doc-empty",
      space_id: "default",
      folder_id: null,
      title: "无标题文档",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "",
      updated_at: "2027-01-01T10:00:00.000Z",
    }),
    "GET */api/v1/kb/documents/doc-titled": jsonResp({
      id: "doc-titled",
      space_id: "default",
      folder_id: null,
      title: "季度计划",
      kind: "markdown",
      mime_type: "text/markdown",
      content_md: "",
      updated_at: "2027-01-01T09:50:00.000Z",
    }),
    "GET */api/v1/kb/documents/file-1": jsonResp({
      id: "file-1",
      space_id: "default",
      folder_id: null,
      title: "spec.md",
      kind: "file",
      mime_type: "text/markdown",
      content_md: "# Spec",
      updated_at: "2027-01-01T09:00:00.000Z",
    }),
    "PATCH */api/v1/kb/documents/*": jsonResp({
      id: "doc-empty",
      space_id: "default",
      title: "决策记录",
      kind: "markdown",
      updated_at: "2027-01-01T10:05:00.000Z",
    }),
    "PATCH */api/v1/workspace/nodes/*": jsonResp({
      id: "wn-empty",
      space_id: "default",
      parent_id: null,
      position: 1000,
      provider_plugin: "core.workspace",
      node_kind: "page",
      target_uri: "fdb://default/page/doc-empty",
      title_cache: "决策记录",
      icon: null,
      is_pinned: false,
      updated_at: "2027-01-01T10:05:00.000Z",
    }),
    "DELETE */api/v1/workspace/nodes/*": jsonResp({ deleted: true }),
    "GET */api/v1/tables?space_id=*": jsonResp([]),
    "GET */api/v1/tables/*/records*": jsonResp({ records: [], total: 0 }),
  };
}

describe("workspaceCreateApi contract & 404 fallback", () => {
  test("parses backend create-options response and falls back cleanly on 404", async () => {
    const serverPayload: WorkspaceCreateOptionsResponse = {
      node_types: [
        {
          provider_plugin: "core.workspace",
          node_kind: "page",
          group: "core",
          create_mode: "instant_page",
          title_zh: "新建文档",
          title_en: "New Page",
          description_zh: "空白文档",
          description_en: "Blank page",
          icon: "file-text",
          supports_children: true,
        },
        WHITEBOARD_CREATE_OPTION,
      ],
      page_templates: [...DEFAULT_WORKSPACE_PAGE_TEMPLATES],
    };

    const okApi = createWorkspaceCreateApi(async (method, path) => {
      expect(method).toBe("GET");
      expect(path).toBe("/api/v1/spaces/sp-1/workspace/create-options");
      return serverPayload as never;
    });
    const okRes = await okApi.getWorkspaceCreateOptions("sp-1");
    expect(okRes.node_types.length).toBe(2);
    expect(okRes.node_types[1].provider_plugin).toBe("ext.whiteboard");
    expect(okRes.page_templates.map((tpl) => tpl.id)).toEqual([
      "meeting-notes",
      "project-spec",
      "weekly-review",
      "decision-log",
    ]);

    const fallbackApi = createWorkspaceCreateApi(async () => {
      throw new Error("404 Not Found");
    });
    const fbRes = await fallbackApi.getWorkspaceCreateOptions("sp-1", {
      plugins: [
        { id: "core.workspace", module_id: "workspace", name: "Workspace", description: "", enabled: true },
        { id: "core.tables", module_id: "tables", name: "Tables", description: "", enabled: false },
        {
          id: "ext.whiteboard",
          module_id: "whiteboard",
          name: "Whiteboard",
          description: "Canvas",
          category: "knowledge",
          enabled: true,
        },
      ],
    });
    expect(fbRes.node_types.some((n) => n.create_mode === "instant_page")).toBe(true);
    expect(fbRes.node_types.some((n) => n.create_mode === "instant_table")).toBe(false);
    expect(fbRes.node_types.some((n) => n.provider_plugin === "ext.whiteboard")).toBe(true);
    expect(fbRes.page_templates.map((tpl) => tpl.id)).toContain("decision-log");

    // Verify localized template resolution in zh-CN and en
    localePreference.set("en");
    const enTemplates = resolveEmptyPageTemplates();
    expect(enTemplates.map((tpl) => tpl.id)).toEqual([
      "meeting-notes",
      "project-spec",
      "weekly-review",
      "decision-log",
    ]);
    expect(enTemplates.find((tpl) => tpl.id === "decision-log")?.title).toBe("Decision Log");

    localePreference.set("zh-CN");
    const zhTemplates = resolveEmptyPageTemplates(buildDefaultWorkspaceCreateOptions().page_templates);
    expect(zhTemplates.find((tpl) => tpl.id === "decision-log")?.title).toBe("决策记录");
    localePreference.set("system");
  });
});

describe("core.workspace unified creation UX headless flows", () => {
  test("drives CreateNodeMenu & 4-template EmptyPageStarter (including decision-log) from create-options SSOT", async () => {
    const serverOptions: WorkspaceCreateOptionsResponse = {
      node_types: [
        ...buildDefaultWorkspaceCreateOptions().node_types,
        WHITEBOARD_CREATE_OPTION,
      ],
      page_templates: [...DEFAULT_WORKSPACE_PAGE_TEMPLATES],
    };

    const app = await open("./WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...baseCreateNetwork(),
        "GET */api/v1/spaces/default/workspace/create-options*": jsonResp(serverOptions),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-empty",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-empty",
              title_cache: "无标题文档",
              icon: null,
              is_pinned: false,
              updated_at: "2027-01-01T10:00:00.000Z",
            },
          ],
        }),
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-node-wn-empty");

    // 1. Header `+` menu shows core items, separator, and enabled extension plugin from create-options
    await app.press("id:workspace-create-menu-btn");
    await app.waitFor("id:workspace-create-node-menu");
    await app.waitFor("id:workspace-create-page");
    await app.waitFor("id:workspace-create-table");
    await app.waitFor("id:workspace-create-file");
    await app.waitFor("id:workspace-create-extension-separator");
    await app.waitFor("id:workspace-create-plugin-ext.whiteboard");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => app.accessibility("id:workspace-create-node-menu") === null);

    // 2. EmptyPageStarter lists all 4 templates including decision-log, applies it, and hides
    await app.waitFor("id:empty-page-starter");
    await app.press("id:empty-starter-templates");
    await app.waitFor("id:empty-starter-template-meeting-notes");
    await app.waitFor("id:empty-starter-template-project-spec");
    await app.waitFor("id:empty-starter-template-weekly-review");
    await app.waitFor("id:empty-starter-template-decision-log");
    await app.press("id:empty-starter-template-decision-log");
    await app.waitUntil(() => app.accessibility("id:empty-page-starter") === null);
    await app.waitFor("text:决策记录");
  });

  test("creates tables instantaneously with zero blocking modal from header + and EmptyPageStarter (404 fallback)", async () => {
    const createdTables: Array<Record<string, unknown>> = [];
    const createdTableNames: string[] = [];
    let tableSeq = 0;

    const app = await open("./WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...baseCreateNetwork(),
        "GET */api/v1/spaces/default/workspace/create-options*": jsonResp({ error: "not found" }, 404),
        "GET */api/v1/tables?space_id=*": () => jsonResp(createdTables),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-titled",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-titled",
              title_cache: "季度计划",
              icon: null,
              is_pinned: false,
              updated_at: "2027-01-01T09:50:00.000Z",
            },
          ],
        }),
        "POST */api/v1/tables": (req) => {
          const body = JSON.parse(req.body ?? "{}") as { name?: string };
          const id = `tbl-instant-${++tableSeq}`;
          const name = body.name ?? "未命名表格";
          createdTableNames.push(name);
          const summary = {
            id,
            space_id: "default",
            slug: id,
            name,
            record_count: 0,
            field_count: 1,
            updated_at: "2027-01-01T10:10:00.000Z",
          };
          createdTables.push(summary);
          return jsonResp({
            table: summary,
            fields: [{ id: "f-1", key: "title", name: "名称", field_type: "text", width_px: 220 }],
          });
        },
        "GET */api/v1/tables/tbl-instant-*": (req) => {
          const id = req.url.split("/").pop() ?? "tbl-instant-1";
          const idx = Number(id.replace("tbl-instant-", "")) - 1;
          return jsonResp({
            table: {
              id,
              space_id: "default",
              slug: id,
              name: createdTableNames[idx] ?? "未命名表格",
              record_count: 0,
              field_count: 1,
              updated_at: "2027-01-01T10:10:00.000Z",
            },
            fields: [{ id: "f-1", key: "title", name: "名称", field_type: "text", width_px: 220 }],
          });
        },
        "POST */api/v1/spaces/default/workspace/nodes": (req) => {
          const payload = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          return jsonResp({
            id: `wn-tbl-${tableSeq}`,
            space_id: "default",
            parent_id: payload.parent_id ?? null,
            position: 2000 + tableSeq,
            provider_plugin: "core.tables",
            node_kind: "table",
            target_uri: payload.target_uri,
            title_cache: payload.title_cache,
            icon: null,
            is_pinned: false,
            updated_at: "2027-01-01T10:10:00.000Z",
          });
        },
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-node-wn-titled");

    // 1. Header `+` -> "新建多维表" creates table immediately without opening modal
    await app.press("id:workspace-create-menu-btn");
    await app.waitFor("id:workspace-create-table");
    await app.press("id:workspace-create-table");
    await app.waitFor("id:workspace-node-wn-tbl-1");
    await app.waitFor("id:tables-grid-view");
    expect(app.accessibility("id:workspace-create-table-dialog")).toBeNull();
    expect(createdTableNames[0]).toBe("未命名表格");

    // 2. Convert empty titled page 「季度计划」 to table -> immediately creates table with page title
    await app.press("id:workspace-node-wn-titled");
    await app.waitFor("id:empty-starter-table");
    await app.press("id:empty-starter-table");
    await app.waitFor("id:workspace-node-wn-tbl-2");
    await app.waitFor("id:tables-grid-view");
    expect(app.accessibility("id:workspace-create-table-dialog")).toBeNull();
    expect(createdTableNames[1]).toBe("季度计划");
  });

  test("supports typed child creation in row menu (disabled on file), surfaces extension errors, and renders WorkspaceExtensionNodeView", async () => {
    const createdNodePayloads: Record<string, unknown>[] = [];
    let failExtensionCreate = true;
    let createdSeq = 0;

    const app = await open("./WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      platform: "macos",
      locale: "zh-Hans-CN",
      network: {
        ...baseCreateNetwork(),
        "GET */api/v1/spaces/default/workspace/create-options*": jsonResp({
          node_types: [
            ...buildDefaultWorkspaceCreateOptions().node_types,
            WHITEBOARD_CREATE_OPTION,
          ],
          page_templates: [...DEFAULT_WORKSPACE_PAGE_TEMPLATES],
        }),
        "GET */api/v1/spaces/default/workspace/nodes*": jsonResp({
          nodes: [
            {
              id: "wn-parent",
              space_id: "default",
              parent_id: null,
              position: 1000,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: "fdb://default/page/doc-empty",
              title_cache: "主文档",
              icon: null,
              is_pinned: false,
              updated_at: "2027-01-01T10:00:00.000Z",
            },
            {
              id: "wn-file",
              space_id: "default",
              parent_id: null,
              position: 2000,
              provider_plugin: "core.workspace",
              node_kind: "file",
              target_uri: "fdb://default/file/file-1",
              title_cache: "spec.md",
              icon: "paperclip",
              is_pinned: false,
              updated_at: "2027-01-01T09:00:00.000Z",
            },
          ],
        }),
        "POST */api/v1/tables": jsonResp({
          table: {
            id: "tbl-child-1",
            space_id: "default",
            slug: "tbl-child-1",
            name: "未命名表格",
            record_count: 0,
            field_count: 1,
            updated_at: "2027-01-01T10:20:00.000Z",
          },
          fields: [{ id: "f-1", key: "title", name: "名称", field_type: "text", width_px: 220 }],
        }),
        "GET */api/v1/tables/tbl-child-1": jsonResp({
          table: {
            id: "tbl-child-1",
            space_id: "default",
            slug: "tbl-child-1",
            name: "未命名表格",
            record_count: 0,
            field_count: 1,
            updated_at: "2027-01-01T10:20:00.000Z",
          },
          fields: [{ id: "f-1", key: "title", name: "名称", field_type: "text", width_px: 220 }],
        }),
        "POST */api/v1/spaces/default/workspace/nodes": (req) => {
          const payload = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          createdNodePayloads.push(payload);
          if (payload.provider_plugin === "ext.whiteboard" && failExtensionCreate) {
            return jsonResp({ error: "扩展插件未启用" }, 403);
          }
          createdSeq += 1;
          return jsonResp({
            id: `wn-created-${createdSeq}`,
            space_id: "default",
            parent_id: payload.parent_id ?? null,
            position: 3000 + createdSeq,
            provider_plugin: payload.provider_plugin,
            node_kind: payload.node_kind,
            target_uri: payload.target_uri,
            title_cache: payload.title_cache,
            icon: payload.icon ?? null,
            is_pinned: false,
            updated_at: "2027-01-01T10:20:00.000Z",
          });
        },
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:workspace-node-wn-parent");
    await app.waitFor("id:workspace-node-wn-file");

    // 1. File node has no hover `+` and no child-creation items in `...` menu
    expect(app.accessibility("id:workspace-node-add-wn-file")).toBeNull();
    await app.hover("id:workspace-node-row-wn-file");
    await app.press("id:workspace-node-more-wn-file");
    await app.waitFor("id:ctx-copy-link-wn-file");
    expect(app.accessibility("id:ctx-new-subpage-wn-file")).toBeNull();
    expect(app.accessibility("id:ctx-new-subtable-wn-file")).toBeNull();
    expect(app.accessibility("id:ctx-upload-subfile-wn-file")).toBeNull();
    expect(app.accessibility("id:ctx-new-subext-ext.whiteboard-wn-file")).toBeNull();
    await app.press("id:workspace-node-more-wn-file");

    // 2. Non-file node `...` menu exposes New Subpage, New Sub-Table, Upload Child File, and enabled extension node
    await app.hover("id:workspace-node-row-wn-parent");
    await app.press("id:workspace-node-more-wn-parent");
    await app.waitFor("id:ctx-new-subpage-wn-parent");
    await app.waitFor("id:ctx-new-subtable-wn-parent");
    await app.waitFor("id:ctx-upload-subfile-wn-parent");
    await app.waitFor("id:ctx-new-subext-ext.whiteboard-wn-parent");

    // Clicking New Sub-Table creates child table instantaneously under wn-parent
    await app.press("id:ctx-new-subtable-wn-parent");
    await app.waitFor("id:workspace-node-wn-created-1");
    expect(createdNodePayloads[0].parent_id).toBe("wn-parent");
    expect(createdNodePayloads[0].node_kind).toBe("table");

    // 3. Extension creation backend error (403) surfaces danger toast & does NOT fabricate fake local node
    await app.hover("id:workspace-node-row-wn-parent");
    await app.press("id:workspace-node-more-wn-parent");
    await app.waitFor("id:ctx-new-subext-ext.whiteboard-wn-parent");
    await app.press("id:ctx-new-subext-ext.whiteboard-wn-parent");
    await app.waitFor("text:扩展插件未启用");
    expect(app.accessibility("id:workspace-extension-node-view")).toBeNull();

    // 4. Successful extension creation opens WorkspaceExtensionNodeView fallback canvas with metadata & actions
    failExtensionCreate = false;
    await app.hover("id:workspace-node-row-wn-parent");
    await app.press("id:workspace-node-more-wn-parent");
    await app.waitFor("id:ctx-new-subext-ext.whiteboard-wn-parent");
    await app.press("id:ctx-new-subext-ext.whiteboard-wn-parent");
    await app.waitFor("id:workspace-node-wn-created-2");
    await app.waitFor("id:workspace-extension-node-view");
    await app.waitFor("id:extension-node-icon");
    await app.waitFor("id:extension-node-title");
    await app.waitFor("id:extension-node-provider");
    await app.waitFor("id:extension-node-kind");
    await app.waitFor("id:extension-node-target-uri");
    expect(app.texts()).toContain("ext.whiteboard");
    expect(app.texts()).toContain("whiteboard");
    expect(app.accessibility("id:page-editor-canvas")).toBeNull();
    expect(app.accessibility("id:workspace-empty-canvas")).toBeNull();

    // Copy link & Delete actions on WorkspaceExtensionNodeView
    await app.press("id:extension-node-copy-link-btn");
    await app.waitFor("text:已拷贝链接");
    await app.press("id:extension-node-delete-btn");
    await app.waitUntil(() => app.accessibility("id:workspace-node-wn-created-2") === null);
  });
});
