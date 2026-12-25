import assert from "node:assert/strict";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

import { devstudioApi } from "../api/devstudio.ts";
import { kbApi } from "../api/kb.ts";
import { meetingsApi } from "../api/meetings.ts";
import { tablesApi } from "../api/tables.ts";
import { ApiError } from "../lib/http.ts";

interface CapturedCall {
  url: string;
  init?: RequestInit;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const originalFetch = globalThis.fetch;

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): CapturedCall[] {
  const calls: CapturedCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return calls;
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Layer 3 tablesApi characterization contract (web/src/api/tables.ts)", () => {
  it("covers CRUD, fields, record queries with filter/sort/expectedVersion, batches, exports, and sample kits", async () => {
    const calls = mockFetch((url, init) => {
      if (url.endsWith("/tables") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ items: [{ id: "t-1", slug: "quotes", name: "Quotes" }] });
      }
      if (url.endsWith("/tables") && init?.method === "POST") {
        return jsonResponse({ table: { id: "t-2", slug: "orders", name: "Orders" } });
      }
      if (url === "/api/v1/tables/t%2F1" && (!init?.method || init.method === "GET")) {
        return jsonResponse({ table: { id: "t/1", slug: "quotes", name: "Quotes" } });
      }
      if (url.endsWith("/fields") && init?.method === "POST") {
        return jsonResponse({
          field: { id: "f-1", field_key: "amount", name: "Amount", type: "currency" },
        });
      }
      if (url.includes("/fields/") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/records/query")) {
        return jsonResponse({
          items: [{ id: "r-1", data: { amount: 100 } }],
        });
      }
      if (url.endsWith("/records") && init?.method === "POST") {
        return jsonResponse({ record: { id: "r-2", data: { amount: 200 } } });
      }
      if (url.includes("/records/") && init?.method === "PATCH") {
        return jsonResponse({ id: "r-2", data: { amount: 250 }, data_version: 2 });
      }
      if (url.endsWith("/batches/propose")) {
        return jsonResponse({ batch_id: "b-1", diffs: [], requires_approval: false });
      }
      if (url.endsWith("/batches/commit")) {
        return jsonResponse({ batch_id: "b-1", applied: 1 });
      }
      if (url.endsWith("/undo")) {
        return jsonResponse({ batch_id: "b-1", undone: 1 });
      }
      if (url === "/api/v1/samples") {
        return jsonResponse([{ key: "trade-quote", name: "Trade Quote" }]);
      }
      if (url.endsWith("/install")) {
        return jsonResponse({ installed: true, tables_created: 1 });
      }
      return jsonResponse({});
    });

    const listed = await tablesApi.listTables("sales space");
    assert.equal(calls[0].url, "/api/v1/spaces/sales%20space/tables");
    assert.equal(listed.length, 1);

    const created = await tablesApi.createTable("sales", {
      slug: "orders",
      name: "Orders",
      description: "Order ledger",
    });
    assert.equal(created.id, "t-2");

    const detail = await tablesApi.getTable("t/1");
    assert.equal(detail.table.id, "t/1");
    assert.deepEqual(detail.fields, []);
    assert.deepEqual(detail.views, []);

    const field = await tablesApi.createTableField("t-1", {
      field_key: "amount",
      name: "Amount",
      type: "currency",
      sensitive: true,
    });
    assert.equal(field.field_key, "amount");
    await tablesApi.deleteTableField("t-1", "f/1");
    assert.equal(calls[4].url, "/api/v1/tables/t-1/fields/f%2F1");
    assert.equal(calls[4].init?.method, "DELETE");

    const queried = await tablesApi.queryTableRecords("t-1", {
      limit: 25,
      offset: 50,
      filter: { status: "open" },
      sort: [{ field: "amount", dir: "desc" }],
    });
    assert.equal(queried.items.length, 1);
    assert.equal(queried.total, 1);
    const queryBody = JSON.parse(String(calls[5].init?.body)) as Record<string, unknown>;
    assert.equal(queryBody.limit, 25);
    assert.equal(queryBody.offset, 50);
    assert.deepEqual(queryBody.filter, { status: "open" });

    const rec = await tablesApi.createTableRecord("t-1", { amount: 200 });
    assert.equal(rec.id, "r-2");
    assert.deepEqual(JSON.parse(String(calls[6].init?.body)), { data: { amount: 200 } });

    const updated = await tablesApi.updateTableRecord("t-1", "r-2", { amount: 250 }, 1);
    assert.equal(updated.id, "r-2");
    assert.deepEqual(JSON.parse(String(calls[7].init?.body)), {
      data: { amount: 250 },
      expected_version: 1,
    });

    await tablesApi.proposeTableBatch("t-1", { operations: [{ data: { amount: 300 } }] });
    await tablesApi.commitTableBatch("t-1", { batch_id: "b-1" });
    await tablesApi.undoTableBatch("t-1", "b/1");
    assert.equal(calls[10].url, "/api/v1/tables/t-1/batches/b%2F1/undo");

    assert.equal(tablesApi.getTableExportUrl("tbl/9"), "/api/v1/tables/tbl%2F9/export.xlsx");

    const samples = await tablesApi.listSamples();
    assert.equal(samples.length, 1);
    await tablesApi.installSampleKit("sales", "trade-quote");
    assert.equal(calls[12].url, "/api/v1/spaces/sales/samples/trade-quote/install");
  });
});

describe("Layer 3 meetingsApi characterization contract (web/src/api/meetings.ts)", () => {
  it("covers audio/export URLs, list/CRUD, audio upload error handling, enhance variants, speakers, segments, attachments, action items, and rules", async () => {
    assert.equal(meetingsApi.getMeetingAudioUrl("m/1"), "/api/v1/meetings/m%2F1/audio");
    assert.equal(
      meetingsApi.getMeetingExportUrl("m/1", "srt"),
      "/api/v1/meetings/m%2F1/export?format=srt",
    );

    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/meetings/asr/status") {
        return jsonResponse({ configured: true, provider: "whisper" });
      }
      if (url.includes("/meetings?") && !init?.method) {
        return jsonResponse({ items: [{ id: "m-1", title: "Weekly Sync" }] });
      }
      if (url.endsWith("/meetings") && init?.method === "POST") {
        return jsonResponse({ meeting: { id: "m-2", title: "Kickoff" } });
      }
      if (url === "/api/v1/meetings/m-2" && !init?.method) {
        return jsonResponse({ meeting: { id: "m-2", title: "Kickoff" } });
      }
      if (url === "/api/v1/meetings/m-2" && init?.method === "PATCH") {
        return jsonResponse({ id: "m-2", title: "Kickoff v2" });
      }
      if (url === "/api/v1/meetings/m-2" && init?.method === "DELETE") {
        return jsonResponse({ deleted: "m-2" });
      }
      if (url === "/api/v1/meetings/m-err/audio") {
        return jsonResponse({ detail: "unsupported codec" }, 415);
      }
      if (url === "/api/v1/meetings/m-2/audio") {
        return jsonResponse({ meeting: { id: "m-2", status: "uploaded" } });
      }
      if (url.endsWith("/speakers") && !init?.method) {
        return jsonResponse({ items: [{ speaker: "S1", segment_count: 3, duration_ms: 12000 }] });
      }
      if (url.endsWith("/attachments") && !init?.method) {
        return jsonResponse({ items: [{ id: "att-1", filename: "slides.pdf" }] });
      }
      if (url === "/api/v1/meetings/m-err/attachments" && init?.method === "POST") {
        return jsonResponse({ detail: "too large" }, 413);
      }
      if (url === "/api/v1/meetings/m-2/attachments" && init?.method === "POST") {
        return jsonResponse({ attachment: { id: "att-2", filename: "notes.png" } });
      }
      if (url.includes("/attachments/") && init?.method === "DELETE") {
        return jsonResponse({ deleted: "att-2" });
      }
      if (url.endsWith("/push")) {
        return jsonResponse({ pushed: true, target_uri: "fdb://sales/tables/record/t1/r1" });
      }
      if (url.endsWith("/meeting-rules") && !init?.method) {
        return jsonResponse({ items: [{ id: "rule-1", name: "Auto Push" }] });
      }
      if (url.endsWith("/meeting-rules") && init?.method === "POST") {
        return jsonResponse({ rule: { id: "rule-2", name: "Sync CRM" } });
      }
      return jsonResponse({ meeting: { id: "m-2" } });
    });

    const asr = await meetingsApi.getMeetingASRStatus();
    assert.equal(asr.configured, true);

    const list = await meetingsApi.listMeetings("sales", {
      q: "sync",
      status: "ready",
      speaker: "Alice",
    });
    assert.equal(calls[1].url, "/api/v1/spaces/sales/meetings?q=sync&status=ready&speaker=Alice");
    assert.deepEqual(list[0]?.action_items, []);
    assert.equal(list[0]?.retention_policy, "keep");

    const created = await meetingsApi.createMeeting("sales", {
      title: "Kickoff",
      source: "upload",
      transcript_raw: "Speaker 1: Welcome",
      format: "plain",
      consent_ack: true,
      retention_policy: "keep",
    });
    assert.equal(created.id, "m-2");
    await meetingsApi.getMeeting("m-2");
    const patched = await meetingsApi.updateMeeting("m-2", { title: "Kickoff v2" });
    assert.equal(patched.title, "Kickoff v2");
    await meetingsApi.deleteMeeting("m-2");

    const fd = new FormData();
    fd.append("file", new Blob(["abc"]), "a.wav");
    await assert.rejects(
      () => meetingsApi.uploadMeetingAudio("m-err", fd),
      (err: unknown) => err instanceof ApiError && err.status === 415,
    );
    const uploaded = await meetingsApi.uploadMeetingAudio("m-2", fd);
    assert.equal(uploaded.status, "uploaded");

    await meetingsApi.retryMeetingTranscribe("m-2", { language: "zh" });
    await meetingsApi.updateMeetingNotes("m-2", "## Notes");
    await meetingsApi.enhanceMeeting("m-2", "tpl-exec");
    assert.deepEqual(JSON.parse(String(calls[calls.length - 1].init?.body)), {
      template_id: "tpl-exec",
    });
    await meetingsApi.enhanceMeeting("m-2", {
      template_key: "sales_call",
      include_attachments: true,
    });
    assert.deepEqual(JSON.parse(String(calls[calls.length - 1].init?.body)), {
      template_key: "sales_call",
      include_attachments: true,
    });

    const speakers = await meetingsApi.getMeetingSpeakers("m-2");
    assert.equal(speakers.length, 1);
    await meetingsApi.renameMeetingSpeaker("m-2", { from: "S1", to: "Alice" });
    await meetingsApi.updateMeetingSegment("m-2", "seg-1", { text: "Corrected text" });

    const atts = await meetingsApi.listMeetingAttachments("m-2");
    assert.equal(atts.length, 1);
    await assert.rejects(
      () => meetingsApi.uploadMeetingAttachment("m-err", fd),
      (err: unknown) => err instanceof ApiError && err.status === 413,
    );
    const attUp = await meetingsApi.uploadMeetingAttachment("m-2", fd);
    assert.equal(attUp.attachment.id, "att-2");
    await meetingsApi.deleteMeetingAttachment("m-2", "att-2");

    await meetingsApi.createMeetingActionItem("m-2", { title: "Send deck" });
    await meetingsApi.updateMeetingActionItem("m-2", "ai-1", { status: "done" });
    await meetingsApi.deleteMeetingActionItem("m-2", "ai-1");
    await meetingsApi.pushMeetingActionItem("m-2", "ai-1", {
      target_kind: "table",
      target_id: "t-1",
    });

    const rules = await meetingsApi.listMeetingRules("sales");
    assert.equal(rules.length, 1);
    const newRule = await meetingsApi.createMeetingRule("sales", {
      kind: "recipe",
      name: "Sync CRM",
      prompt_template: "Extract deals",
    });
    assert.equal(newRule.id, "rule-2");
  });
});

describe("Layer 3 devstudioApi & kbApi characterization contract", () => {
  it("covers devstudio workflows, skills, MCP servers, ERP connectors, catalog, and compute nodes", async () => {
    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/extensions/catalog") {
        return jsonResponse({ items: [{ slug: "ext-vfs" }], modules: [{ slug: "mod-projects" }] });
      }
      if (url === "/api/v1/apps" && init?.method === "POST") {
        return jsonResponse({ app: { id: "a-1", slug: "crm" } });
      }
      if (url.endsWith("/publish")) {
        return jsonResponse({ app: { id: "a-1", slug: "crm" } });
      }
      if (url === "/api/v1/erp-connectors" && init?.method === "POST") {
        return jsonResponse({ connector: { id: "erp-1", name: "SAP" } });
      }
      if (url.endsWith("/workflows") && init?.method === "POST") {
        return jsonResponse({ workflow: { id: "wf-1", name: "Nightly" } });
      }
      if (url.endsWith("/toggle")) {
        return jsonResponse({ workflow: { id: "wf-1", enabled: false } });
      }
      if (url.endsWith("/trigger")) {
        return jsonResponse({ run: { id: "run-9", status: "running" } });
      }
      if (url.endsWith("/runs")) {
        return jsonResponse({ items: [{ id: "run-9", status: "done" }] });
      }
      return jsonResponse({ items: [], ok: true });
    });

    await devstudioApi.validateExtensionManifest('{"id":"demo"}');
    const cat = await devstudioApi.getExtensionsCatalog();
    assert.equal(cat.items.length, 1);
    assert.equal(cat.modules?.length, 1);

    const app = await devstudioApi.createApp({ slug: "crm", name: "CRM", kind: "static_microapp" });
    assert.equal(app.current_version, "v0.1.0");
    const pub = await devstudioApi.publishApp("a-1", { version: "v1.2.0" });
    assert.equal(pub.current_version, "v1.2.0");

    await devstudioApi.listSkills({ spaceId: "sp-1", enabledOnly: true });
    assert.equal(calls[4].url, "/api/v1/skills?space_id=sp-1&enabled_only=true");
    await devstudioApi.scanSkill("# Skill");
    await devstudioApi.createSkill({ slug: "sk1", name: "SK1", content_md: "# Skill" });
    await devstudioApi.listMCPServers();
    await devstudioApi.createMCPServer({
      slug: "m1",
      name: "M1",
      transport: "stdio",
      endpoint_url: "stdio://m1",
      exposure: "deferred",
    });
    const erp = await devstudioApi.createERPConnector({
      slug: "sap",
      name: "SAP",
      driver: "postgres",
      dsn: "postgres://ro",
      allowed_tables: ["orders"],
    });
    assert.deepEqual(erp.allowed_tables, []);
    await devstudioApi.listComputeNodes();

    const wf = await devstudioApi.createWorkflow("sales", {
      name: "Nightly",
      trigger_type: "manual",
      steps: [],
    });
    assert.equal(wf.run_as_service_principal, true);
    assert.deepEqual(wf.steps, []);
    await devstudioApi.toggleWorkflow("wf-1", false);
    const run = await devstudioApi.triggerWorkflow("wf-1");
    assert.equal(run.id, "run-9");
    const runs = await devstudioApi.listWorkflowRuns("wf-1");
    assert.deepEqual(runs[0]?.nodes, []);
    await devstudioApi.checkHoliday("CN", "2026-10-01");
    await devstudioApi.previewWorkflowSchedule({ cron_expr: "0 9 * * 1-5", count: 5 });
  });

  it("covers kbApi VFS CRUD, multipart upload, sheet preview, and GitKB contracts", async () => {
    const calls = mockFetch((url, init) => {
      if (url.includes("/uploads/u-err/parts/1")) {
        return jsonResponse({ detail: "part checksum mismatch" }, 400);
      }
      if (url.includes("/uploads/u-1/parts/1")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/preview/sheet?")) {
        return jsonResponse({ active_sheet: "Summary" });
      }
      if (url.endsWith("/git/repositories") && !init?.method) {
        return jsonResponse({
          items: [
            { id: "repo-1", name: "core", tracked_refs: ["main"], last_synced_commit: "abc" },
          ],
        });
      }
      if (url.endsWith("/git/repositories") && init?.method === "POST") {
        return jsonResponse({ repository: { id: "repo-2", name: "web" } });
      }
      if (url.endsWith("/git/repositories/repo-1/sync")) {
        return jsonResponse({
          run: { id: "gs-1", stats: { files_indexed: 7, chunks_written: 21 } },
        });
      }
      if (url.endsWith("/issues")) {
        return jsonResponse({
          items: [{ id: "iss-1", title: "Fix bug", body_md: "Details", url: "https://git/1" }],
        });
      }
      if (init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ items: [], path: "docs", deleted: "a.md", upload_id: "u-1" });
    });

    await kbApi.getSpace("sales");
    await kbApi.updateSpace("sales", { name: "Sales Updated" });
    await kbApi.deleteSpace("sales");
    await kbApi.deleteSpaceGrant("sales", "u-1", "department");
    assert.equal(
      calls[3].url,
      "/api/v1/spaces/sales/grants?subject_type=department&subject_id=u-1",
    );

    await kbApi.listSpaceFiles("sales", "docs/q4");
    await kbApi.createFolder("sales", "docs/q4");
    await kbApi.readFile("sales", "docs/q4/plan.md");
    await kbApi.writeFile("sales", "docs/q4/plan.md", "# Plan");
    await kbApi.deleteEntry("sales", "docs/q4/plan.md");

    await kbApi.initUpload("sales", { path: "big.pdf", size_bytes: 1024 });
    await kbApi.uploadPart("sales", "u-1", 1, new Blob(["hello"]));
    await assert.rejects(
      () => kbApi.uploadPart("sales", "u-err", 1, new Blob(["bad"])),
      (err: unknown) => err instanceof ApiError && err.status === 400,
    );
    await kbApi.completeUpload("sales", "u-1");
    assert.equal(
      kbApi.getDownloadUrl("sales", "docs/a b.pdf"),
      "/api/v1/spaces/sales/download?path=docs%2Fa%20b.pdf",
    );

    const sheet = await kbApi.previewSheet("sales", "q4.xlsx", { sheet: "Summary", offset: 10 });
    assert.deepEqual(sheet.sheets, []);
    assert.deepEqual(sheet.headers, []);
    assert.deepEqual(sheet.rows, []);
    assert.equal(sheet.total_rows, 0);

    await kbApi.searchSpaceKB("sales", "margin", 5);
    const repos = await kbApi.listGitRepositories("sales");
    assert.equal(repos[0]?.default_ref, "main");
    assert.equal(repos[0]?.last_commit_sha, "abc");
    const bound = await kbApi.bindGitRepository("sales", {
      name: "web",
      provider: "github",
      remote_url: "https://example.com/web.git",
    });
    assert.deepEqual(bound.tracked_refs, []);
    const syncRun = await kbApi.syncGitRepository("repo-1");
    assert.equal(syncRun.files_indexed, 7);
    assert.equal(syncRun.chunks_written, 21);
    assert.equal(syncRun.files_skipped, 0);
    await kbApi.deleteGitRepository("repo-1");
    const issues = await kbApi.listGitRepositoryIssues("repo-1");
    assert.equal(issues[0]?.body, "Details");
    assert.equal(issues[0]?.html_url, "https://git/1");
    assert.deepEqual(issues[0]?.labels, []);
  });
});

describe("Layer 3 extended API modules via Vite SSR loader (api-data, api-workflows-studio, api-settings-ops)", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
  });

  after(async () => {
    await vite?.close();
  });

  it("sanitizes cell sources & batch operations cleanly and covers apiWorkflowsStudio & apiSettingsOps contracts", async () => {
    const [apiDataMod, wsMod, opsMod] = await Promise.all([
      vite.ssrLoadModule("/src/lib/api-data.ts") as Promise<typeof import("../lib/api-data.ts")>,
      vite.ssrLoadModule("/src/lib/api-workflows-studio.ts") as Promise<
        typeof import("../lib/api-workflows-studio.ts")
      >,
      vite.ssrLoadModule("/src/lib/api-settings-ops.ts") as Promise<
        typeof import("../lib/api-settings-ops.ts")
      >,
    ]);

    // Pure server payload sanitizers in api-data.ts
    const cleanedSrc = apiDataMod.sanitizeCellSourceForServer({
      source_uri: "  fdb://sales/vfs/file/q4.pdf  ",
      file_id: " f-1 ",
      page: 2.8,
      bbox: [10, Number.NaN, 20, 30, 40],
      confidence: 0.94,
      snippet: "  Margin 24%  ",
      title: "  Q4 Report.pdf  ",
    });
    assert.deepEqual(cleanedSrc, {
      uri: "fdb://sales/vfs/file/q4.pdf",
      file_id: "f-1",
      page: 2,
      bbox: [10, 20, 30, 40],
      confidence: 0.94,
      anchor: "Margin 24%",
      source_title: "Q4 Report.pdf",
    });

    const cleanedOp = apiDataMod.sanitizeBatchOperationForServer({
      record_id: "  rec-1  ",
      expected_data_version: 3,
      data: { margin: 0.24 },
      cell_sources: {
        margin: { source_uri: "fdb://sales/vfs/file/q4.pdf", page: 0 },
        empty: {},
      },
    });
    assert.equal(cleanedOp.record_id, "rec-1");
    assert.equal(cleanedOp.expected_data_version, 3);
    assert.deepEqual(cleanedOp.cell_sources, {
      margin: { uri: "fdb://sales/vfs/file/q4.pdf" },
    });

    // apiWorkflowsStudio & apiSettingsOps fetch contracts
    const calls = mockFetch((url) => {
      if (url === "/api/v1/auth/api-tokens/scopes") {
        return jsonResponse({ detail: "not implemented" }, 404);
      }
      if (url === "/api/v1/mcp") {
        return jsonResponse({ jsonrpc: "2.0", result: { tools: [] } });
      }
      if (url === "/api/v1/ops/jobs?queue=refinery&state=running&limit=20") {
        return jsonResponse({
          worker_id: "w-1",
          connected: true,
          queues: { refinery: { pending: 2, running: 1 } },
          total: { pending: 2, running: 1 },
          jobs: [{ id: "j-1", queue: "refinery", state: "running" }],
        });
      }
      if (url.startsWith("/api/v1/ops/audit-logs/export?")) {
        return new Response("id,action\n1,login\n", {
          status: 200,
          headers: { "Content-Disposition": 'attachment; filename="audit-2026.csv"' },
        });
      }
      return jsonResponse({ items: [], ok: true });
    });

    const fallbackScopes = await wsMod.apiWorkflowsStudio.listApiTokenScopes();
    assert.equal(fallbackScopes.length, wsMod.FALLBACK_API_TOKEN_SCOPES.length);

    const mcpRes = await wsMod.apiWorkflowsStudio.callBuiltinMCP("tools/list", {});
    assert.equal(typeof mcpRes.latency_ms, "number");
    assert.equal(mcpRes.raw.jsonrpc, "2.0");

    await wsMod.apiWorkflowsStudio.dryRunWorkflow("wf-1", { trigger_event: { x: 1 } });
    await wsMod.apiWorkflowsStudio.dryRunWorkflowDraft("sales", {
      name: "Draft",
      trigger_type: "manual",
      steps: [],
      trigger_event: {},
    });
    await wsMod.apiWorkflowsStudio.retryWorkflowRun("run-1");
    await wsMod.apiWorkflowsStudio.rotateWorkflowWebhook("wf-1");
    await wsMod.apiWorkflowsStudio.listWebhookDeliveries({
      endpoint_id: "wh-1",
      direction: "outbound",
      status: "failed",
      limit: 10,
    });
    assert.ok(
      calls.some((c) =>
        c.url.includes(
          "/api/v1/devstudio/webhook-deliveries?endpoint_id=wh-1&direction=outbound&status=failed&limit=10",
        ),
      ),
    );

    const jobsSnap = await opsMod.apiSettingsOps.listOpsJobsNormalized({
      queue: "refinery",
      state: "running",
      limit: 20,
    });
    assert.equal(jobsSnap.connected, true);
    assert.equal(jobsSnap.queues.refinery?.running, 1);
    assert.equal(jobsSnap.jobs.length, 1);

    const exported = await opsMod.apiSettingsOps.exportAuditLogs("csv", { action: "login" });
    assert.equal(exported.filename, "audit-2026.csv");

    assert.equal(opsMod.formatRoleLabel("owner", true), "所有者");
    assert.equal(opsMod.formatRoleLabel("fde", false), "FDE");
    assert.equal(opsMod.formatStatusLabel("healthy", true), "健康");
    assert.equal(opsMod.formatStatusLabel("unhealthy", false), "Critical");
  });
});
