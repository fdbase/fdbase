import assert from "node:assert/strict";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createServer, type ViteDevServer } from "vite";

import { devstudioApi } from "../api/devstudio.ts";
import { hubApi } from "../api/hub.ts";
import { kbApi } from "../api/kb.ts";
import { meetingsApi } from "../api/meetings.ts";
import { projectsApi } from "../api/projects.ts";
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

describe("Layer 3 projectsApi characterization contract (web/src/api/projects.ts)", () => {
  it("covers projects CRUD, members, links, context pack normalization, memories workflow, and collab mutations", async () => {
    const calls = mockFetch((url, init) => {
      if (url.includes("/projects?") && !init?.method) {
        return jsonResponse({ items: [{ id: "p-1", slug: "q4", name: "Q4 Launch" }] });
      }
      if (url.endsWith("/projects") && init?.method === "POST") {
        return jsonResponse({ project: { id: "p-2", slug: "ops", name: "Ops" } });
      }
      if (url === "/api/v1/projects/p-2" && !init?.method) {
        return jsonResponse({ id: "p-2", slug: "ops", name: "Ops" });
      }
      if (url === "/api/v1/projects/p-2" && init?.method === "PATCH") {
        return jsonResponse({ project: { id: "p-2", slug: "ops", name: "Ops v2" } });
      }
      if (url === "/api/v1/projects/p-2" && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/members") && !init?.method) {
        return jsonResponse({ items: [{ user_id: "u-1", role: "owner" }] });
      }
      if (url.endsWith("/members") && init?.method === "POST") {
        return jsonResponse({ user_id: "u-2", role: "editor" });
      }
      if (url.includes("/members/") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/links") && !init?.method) {
        return jsonResponse([{ id: "l-1", target_uri: "fdb://sales/vfs/file/a.md" }]);
      }
      if (url.endsWith("/links") && init?.method === "POST") {
        return jsonResponse({ link: { id: "l-2", target_uri: "fdb://sales/vfs/file/b.md" } });
      }
      if (url.includes("/links/") && init?.method === "PATCH") {
        return jsonResponse({ id: "l-2", relation: "deliverable" });
      }
      if (url.includes("/links/") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/context/pack")) {
        return jsonResponse({
          manifest: { used_tokens: 1400, pack_hash: "abc123" },
          sections: [{ key: "brief", tokens: 400, allocated_tokens: 1000 }],
        });
      }
      if (url.includes("/memories?") && !init?.method) {
        return jsonResponse({ items: [{ id: "m-1", kind: "decision", content_md: "Use PG17" }] });
      }
      if (url.endsWith("/memories") && init?.method === "POST") {
        return jsonResponse({ memory: { id: "m-2", kind: "fact", status: "proposed" } });
      }
      if (url.endsWith("/approve") || url.endsWith("/reject") || url.endsWith("/archive")) {
        return jsonResponse({ memory: { id: "m-2", status: "updated" } });
      }
      if (url.endsWith("/backlinks") && init?.method === "POST") {
        return jsonResponse({ backlink: { id: "bl-1", from_uri: "a", to_uri: "b" } });
      }
      if (url.endsWith("/comments") && init?.method === "POST") {
        return jsonResponse({ comment: { id: "cm-1", body_md: "Looks good" } });
      }
      if (url.endsWith("/resolve")) {
        return jsonResponse({ id: "cm-1", resolved: true });
      }
      return jsonResponse({});
    });

    const projects = await projectsApi.listProjects("sales", {
      status: " active ",
      visibility: "space",
      q: "Q4",
    });
    assert.equal(calls[0].url, "/api/v1/spaces/sales/projects?status=active&visibility=space&q=Q4");
    assert.equal(projects[0]?.brief_md, "");
    assert.equal(projects[0]?.visibility, "space");
    assert.equal(projects[0]?.status, "active");
    assert.equal(projects[0]?.memory_version, 0);

    const created = await projectsApi.createProject("sales", { slug: "ops", name: "Ops" });
    assert.equal(created.id, "p-2");
    const fetched = await projectsApi.getProject("p-2");
    assert.equal(fetched.memory_version, 0);
    const updated = await projectsApi.updateProject("p-2", { name: "Ops v2" });
    assert.equal(updated.name, "Ops v2");
    await projectsApi.deleteProject("p-2");

    const members = await projectsApi.listProjectMembers("p-1");
    assert.equal(members.length, 1);
    await projectsApi.upsertProjectMember("p-1", { user_id: "u-2", role: "editor" });
    await projectsApi.removeProjectMember("p-1", "u-2");

    const links = await projectsApi.listProjectLinks("p-1");
    assert.equal(links.length, 1);
    const addedLink = await projectsApi.addProjectLink("p-1", {
      target_uri: "fdb://sales/vfs/file/b.md",
      relation: "source",
    });
    assert.equal(addedLink.id, "l-2");
    await projectsApi.updateProjectLink("p-1", "l-2", { relation: "deliverable" });
    await projectsApi.deleteProjectLink("p-1", "l-2");

    const pack = await projectsApi.packProjectContext("p-1", {
      query: "margin rules",
      l1_invariants: ["PG17 only"],
    });
    assert.equal(pack.manifest.project_id, "p-1");
    assert.equal(pack.manifest.budget_tokens, 32000);
    assert.equal(pack.total_tokens, 1400);
    assert.equal(pack.sections[0]?.name, "brief");
    assert.equal(pack.sections[0]?.used_tokens, 400);
    assert.equal(pack.sections[0]?.budget_tokens, 1000);
    assert.deepEqual(pack.sections[0]?.items, []);

    const memories = await projectsApi.listProjectMemories("p-1", {
      status: "active",
      kind: "decision",
      staleOnly: true,
      q: "PG17",
    });
    assert.equal(
      calls[13].url,
      "/api/v1/projects/p-1/memories?status=active&kind=decision&stale_only=true&q=PG17",
    );
    assert.deepEqual(memories[0]?.source_links, []);
    assert.equal(memories[0]?.stale, false);
    assert.equal(memories[0]?.version, 1);

    await projectsApi.proposeProjectMemory("p-1", {
      kind: "fact",
      title: "Base",
      content_md: "Fact",
    });
    await projectsApi.approveProjectMemory("p-1", "m-2");
    await projectsApi.rejectProjectMemory("p-1", "m-2");
    await projectsApi.archiveProjectMemory("p-1", "m-2");

    const bl = await projectsApi.createBacklink("sales", {
      from_uri: "fdb://sales/vfs/file/a.md",
      to_uri: "fdb://sales/vfs/file/b.md",
    });
    assert.equal(bl.id, "bl-1");
    const cm = await projectsApi.createComment("sales", {
      target_uri: "fdb://sales/vfs/file/a.md",
      body: "Looks good",
    });
    assert.deepEqual(cm.mentions, []);
    const resolved = await projectsApi.resolveComment("cm-1");
    assert.deepEqual(resolved.mentions, []);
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

describe("Layer 3 hubApi characterization contract (web/src/api/hub.ts)", () => {
  it("covers conversations, room turns, agent profiles, import, sessions, resource resolve, and all globalSearch response shapes", async () => {
    let searchMode = 0;
    const calls = mockFetch((url, init) => {
      if (url.startsWith("/api/v1/search?")) {
        searchMode += 1;
        if (searchMode === 1) {
          return jsonResponse([
            { source_uri: "fdb://sales/vfs/file/a.md", name: "a.md", content: "snippet a" },
          ]);
        }
        if (searchMode === 2) {
          return jsonResponse({
            results: [
              { id: "2", kind: "table", title: "Quotes", uri: "fdb://sales/tables/table/t1" },
            ],
            total: 10,
          });
        }
        if (searchMode === 3) {
          return jsonResponse({
            groups: [
              {
                kind: "meeting",
                items: [{ title: "Weekly", source_uri: "fdb://sales/meetings/meeting/m1" }],
              },
            ],
          });
        }
        return jsonResponse({
          groups: {
            project: [{ name: "Q4", uri: "fdb://sales/projects/project/p1" }],
            invalid: "skip-me",
          },
        });
      }
      if (url.startsWith("/api/v1/conversations?")) {
        return jsonResponse({ items: [{ id: "c-1", title: "Hello" }] });
      }
      if (url === "/api/v1/conversations" && init?.method === "POST") {
        return jsonResponse({ id: "c-2", title: "New" });
      }
      if (url.includes("/messages") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ items: [{ id: "msg-1", role: "user", content: "hi" }] });
      }
      if (url.endsWith("/runs")) {
        return jsonResponse({ items: [{ id: "run-1", status: "completed" }] });
      }
      if (url.endsWith("/room-turn")) {
        return jsonResponse({ turn_id: "rt-1" });
      }
      if (url === "/api/v1/agent-profiles" && init?.method === "POST") {
        return jsonResponse({ profile: { id: "ap-1", name: "Analyst" } });
      }
      if (url.includes("/agent-profiles/") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url === "/api/v1/conversations/c-2" && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ ok: true, id: "ok-1", items: [] });
    });

    const convs = await hubApi.listConversations({
      spaceId: "sp-1",
      spaceSlug: "sales",
      projectId: "p-1",
    });
    assert.equal(
      calls[0].url,
      "/api/v1/conversations?space_id=sp-1&space_slug=sales&project_id=p-1",
    );
    assert.equal(convs.length, 1);

    await hubApi.createConversation({ space_slug: "sales", title: "New" });
    await hubApi.getConversation("c-2");
    await hubApi.listConversationMessages("c-2", 5);
    assert.equal(calls[3].url, "/api/v1/conversations/c-2/messages?after_seq=5");

    await hubApi.sendConversationMessage("c-2", {
      content: "Check margins",
      model_alias: " fast ",
      engine: " pi ",
      temperature: 0.2,
      streaming_behavior: "steer",
    });
    const sentBody = JSON.parse(String(calls[4].init?.body)) as Record<string, unknown>;
    assert.equal(sentBody.content, "Check margins");
    assert.equal(sentBody.message, "Check margins");
    assert.equal(sentBody.model_alias, "fast");
    assert.equal(sentBody.engine, "pi");
    assert.equal(sentBody.temperature, 0.2);

    await hubApi.listConversationRuns("c-2");
    await hubApi.abortConversation("c-2");
    await hubApi.updateConversation("c-2", { title: "Updated" });
    await hubApi.renameConversation("c-2", "Renamed");
    await hubApi.compactConversation("c-2");
    await hubApi.updateConversationMemory("c-2", "Remember X");
    await hubApi.promoteConversationToKB("c-2", { seqs: [1, 2] });
    await hubApi.stopRoomTurn("c-2");
    const roomTurn = await hubApi.runConversationRoomTurn("c-2", {
      content: "@analyst review",
      mode: "parallel_synthesis",
      mentions: ["analyst"],
    });
    assert.deepEqual(roomTurn.replies, []);
    assert.deepEqual(roomTurn.messages, []);
    await hubApi.deleteConversation("c-2");

    const profile = await hubApi.createAgentProfile({
      name: "Analyst",
      slug: "analyst",
      kind: "specialist",
    });
    assert.equal(profile.id, "ap-1");
    await hubApi.updateAgentProfile("ap-1", { name: "Senior Analyst" });
    await hubApi.deleteAgentProfile("ap-1");
    await hubApi.importConversationHistory("sales", {
      format: "slack_json",
      title: "Imported",
      raw_text: "{}",
    });

    // Global search across all 4 backend payload shapes
    const s1 = await hubApi.globalSearch("margin", { types: ["file", "table"], limit: 5 });
    assert.equal(s1.items[0]?.title, "a.md");
    assert.equal(s1.items[0]?.snippet, "snippet a");
    const s2 = await hubApi.globalSearch("quotes");
    assert.equal(s2.total, 10);
    assert.equal(s2.items[0]?.type, "table");
    const s3 = await hubApi.globalSearch("weekly");
    assert.equal(s3.items[0]?.type, "meeting");
    const s4 = await hubApi.globalSearch("q4");
    assert.equal(s4.items[0]?.type, "project");
    assert.equal(s4.items[0]?.title, "Q4");

    await hubApi.resolveResourceUri("fdb://sales/vfs/file/a.md");
    await hubApi.listSessions("sales");
    await hubApi.createSession({ space_slug: "sales", mode: "execute" });
    await hubApi.getSession("sess-1");
    await hubApi.sendMessage("sess-1", "hi", "followUp");
    await hubApi.abortSession("sess-1");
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

  it("covers kbApi VFS CRUD, multipart upload, sheet preview, GitKB, and CloudAssets contracts", async () => {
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
    vite = await createServer({
      root: WEB_ROOT,
      logLevel: "error",
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: "custom",
    });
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
